import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { scrubSecrets } from '../security';
import { terminateProcessTree } from './isolation';

const MAX_SHELL_OUTPUT_BYTES = 256 * 1024;
const ERR_MARKER_WAIT_MS = 150;

export interface PersistentCommandOptions {
  cmd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  secretValues?: string[];
  onChunk?: (stream: 'stdout' | 'stderr', text: string) => void;
  beforeRun?: () => void;
  afterRun?: (result: PersistentCommandResult) => void;
}

export interface PersistentCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  killed: boolean;
  outputTruncated: boolean;
  shellDied: boolean;
}

export type PersistentShellConfig =
  | {
      mode: 'host';
      projectId: string;
      workspaceDir: string;
      env: NodeJS.ProcessEnv;
      sessionId?: string;
    }
  | {
      mode: 'container';
      projectId: string;
      driver: 'docker' | 'podman';
      containerName: string;
      shellBin: 'bash' | 'sh';
      cliEnv: NodeJS.ProcessEnv;
      sessionId?: string;
    };

/**
 * Kills any process on the Linux host whose /proc/<pid>/environ contains
 * CARMEN_SHELL_SESSION_ID=<sessionId>, catching grandchildren that detached
 * from their original process group or session (setsid / double-fork).
 */
export function killProcessesBySessionEnv(sessionId: string): number {
  if (!sessionId) return 0;
  const target = `CARMEN_SHELL_SESSION_ID=${sessionId}`;
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return 0;
  }
  const killed: number[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid <= 1 || pid === process.pid) continue;
    try {
      const envRaw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
      const parts = envRaw.split('\0');
      if (parts.includes(target)) {
        try {
          process.kill(pid, 'SIGKILL');
          killed.push(pid);
        } catch {
          // Process already exited
        }
      }
    } catch {
      // Unreadable or exited between readdir and readFile
    }
  }
  return killed.length;
}

function killContainerSessionProcesses(
  driver: 'docker' | 'podman',
  containerName: string,
  sessionId: string,
  cliEnv: NodeJS.ProcessEnv
): void {
  if (!sessionId || !containerName) return;
  const script = [
    `target="CARMEN_SHELL_SESSION_ID=${sessionId}"`,
    'for d in /proc/[0-9]*; do',
    '  pid="${d#/proc/}"',
    '  [ "$pid" = "1" ] && continue',
    '  [ "$pid" = "$$" ] && continue',
    '  [ -r "$d/environ" ] || continue',
    '  if tr "\\0" "\\n" < "$d/environ" 2>/dev/null | grep -qx "$target"; then',
    '    kill -9 "$pid" 2>/dev/null || true',
    '  fi',
    'done',
  ].join('\n');
  try {
    spawnSync(driver, ['exec', containerName, 'sh', '-c', script], {
      env: cliEnv,
      timeout: 4_000,
      stdio: 'ignore',
    });
  } catch {
    // Container may already be stopped or removed
  }
}

interface ActiveCommandContext {
  cmdId: string;
  outMarker: string;
  errMarker: string;
  secretValues: string[];
  onChunk?: (stream: 'stdout' | 'stderr', text: string) => void;
  stdout: string;
  stderr: string;
  outRemainder: string;
  errRemainder: string;
  outPendingNl: boolean;
  errPendingNl: boolean;
  outDone: boolean;
  errDone: boolean;
  exitCode: number | null;
  totalBytes: number;
  outputTruncated: boolean;
  timedOut: boolean;
  killed: boolean;
  shellDied: boolean;
  settled: boolean;
  startMs: number;
  timer?: ReturnType<typeof setTimeout>;
  errWaitTimer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
  resolve: (res: PersistentCommandResult) => void;
  afterRun?: (result: PersistentCommandResult) => void;
}

function couldBeMarkerPrefix(fragment: string, marker: string): boolean {
  if (!fragment) return false;
  const checkLen = Math.min(fragment.length, marker.length);
  return fragment.slice(0, checkLen) === marker.slice(0, checkLen);
}

/**
 * A single persistent bash session per project supporting FIFO queueing,
 * live streaming output, marker-delimited command completion, cd/export persistence,
 * background processes, timeout, Stop, and full detached-process cleanup.
 */
export class PersistentBashSession {
  readonly sessionId: string;
  readonly mode: 'host' | 'container';
  readonly projectId: string;
  readonly createdAt: number;
  lastActivityAt: number;

  private readonly config: PersistentShellConfig;
  private child: ChildProcess | null = null;
  private closed = false;
  private running = false;
  private pendingCount = 0;
  private queueTail: Promise<void> = Promise.resolve();
  private active: ActiveCommandContext | null = null;

  constructor(config: PersistentShellConfig) {
    this.config = config;
    this.mode = config.mode;
    this.projectId = config.projectId;
    const safeProject = config.projectId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'proj';
    this.sessionId = config.sessionId || `carmen_sh_${safeProject}_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    this.createdAt = now;
    this.lastActivityAt = now;
    this.spawnShell();
  }

  isAlive(): boolean {
    return !this.closed && this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  isBusy(): boolean {
    return this.running || this.pendingCount > 0;
  }

  private spawnShell(): void {
    const child =
      this.config.mode === 'host'
        ? spawn('bash', ['--norc', '--noprofile'], {
            cwd: this.config.workspaceDir,
            env: {
              ...this.config.env,
              CARMEN_SHELL_SESSION_ID: this.sessionId,
            },
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: true,
          })
        : spawn(
            this.config.driver,
            [
              'exec',
              '-i',
              '-w',
              '/workspace',
              '-e',
              `CARMEN_SHELL_SESSION_ID=${this.sessionId}`,
              this.config.containerName,
              this.config.shellBin,
              ...(this.config.shellBin === 'bash' ? ['--norc', '--noprofile'] : []),
            ],
            {
              shell: false,
              env: this.config.cliEnv,
              stdio: ['pipe', 'pipe', 'pipe'],
            }
          );

    this.child = child;
    child.stdin?.on('error', () => {
      // Ignore EPIPE when shell terminates mid-write
    });
    child.stdout?.on('data', (chunk: Buffer) => this.handleStreamData('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.handleStreamData('stderr', chunk));
    child.once('error', (err) => {
      if (this.active) {
        this.appendOutput(this.active, 'stderr', `${err.message}\n`);
        this.active.shellDied = true;
        this.finishActive(127);
      }
      this.closed = true;
    });
    child.once('close', (code) => {
      this.closed = true;
      if (this.active && !this.active.settled) {
        this.active.shellDied = true;
        const exitCode =
          this.active.timedOut
            ? 124
            : this.active.killed
              ? 130
              : typeof code === 'number'
                ? code
                : 1;
        this.flushRemainders(this.active);
        this.finishActive(exitCode);
      }
    });
  }

  private appendOutput(ctx: ActiveCommandContext, stream: 'stdout' | 'stderr', text: string): void {
    if (!text) return;
    if (ctx.outputTruncated) return;
    const remaining = MAX_SHELL_OUTPUT_BYTES - ctx.totalBytes;
    if (remaining <= 0) {
      ctx.outputTruncated = true;
      return;
    }
    const slice = text.length > remaining ? text.slice(0, remaining) : text;
    ctx.totalBytes += slice.length;
    if (text.length > remaining) {
      ctx.outputTruncated = true;
    }
    if (stream === 'stdout') ctx.stdout += slice;
    else ctx.stderr += slice;
    if (ctx.onChunk) {
      try {
        ctx.onChunk(stream, scrubSecrets(slice, ctx.secretValues));
      } catch {
        // Never break shell execution on log listener errors
      }
    }
  }

  private flushRemainders(ctx: ActiveCommandContext): void {
    if (ctx.outRemainder) {
      const rem = ctx.outRemainder;
      ctx.outRemainder = '';
      if (!rem.startsWith(`${ctx.outMarker}:`)) {
        if (ctx.outPendingNl) {
          this.appendOutput(ctx, 'stdout', '\n');
          ctx.outPendingNl = false;
        }
        this.appendOutput(ctx, 'stdout', rem);
      }
    }
    if (ctx.errRemainder) {
      const rem = ctx.errRemainder;
      ctx.errRemainder = '';
      if (rem !== ctx.errMarker) {
        if (ctx.errPendingNl) {
          this.appendOutput(ctx, 'stderr', '\n');
          ctx.errPendingNl = false;
        }
        this.appendOutput(ctx, 'stderr', rem);
      }
    }
  }

  private handleStreamData(stream: 'stdout' | 'stderr', chunk: Buffer): void {
    const ctx = this.active;
    if (!ctx || ctx.settled) return;
    const text = chunk.toString('utf8');
    if (stream === 'stdout') {
      if (ctx.outDone) return;
      const combined = ctx.outRemainder + text;
      ctx.outRemainder = '';
      const lines = combined.split('\n');
      const tail = lines.pop() ?? '';

      for (const line of lines) {
        if (line.startsWith(`${ctx.outMarker}:`)) {
          const codeStr = line.slice(ctx.outMarker.length + 1).trim();
          const parsed = Number(codeStr);
          ctx.exitCode = Number.isFinite(parsed) ? parsed : 1;
          ctx.outDone = true;
          ctx.outPendingNl = false;
          this.maybeFinishAfterMarkers(ctx);
          return;
        }
        if (ctx.outPendingNl) {
          this.appendOutput(ctx, 'stdout', '\n');
          ctx.outPendingNl = false;
        }
        if (line.length > 0) {
          this.appendOutput(ctx, 'stdout', line);
        }
        ctx.outPendingNl = true;
      }

      if (tail) {
        if (couldBeMarkerPrefix(tail, ctx.outMarker)) {
          ctx.outRemainder = tail;
        } else {
          if (ctx.outPendingNl) {
            this.appendOutput(ctx, 'stdout', '\n');
            ctx.outPendingNl = false;
          }
          this.appendOutput(ctx, 'stdout', tail);
        }
      }
      return;
    }

    if (ctx.errDone) return;
    const combined = ctx.errRemainder + text;
    ctx.errRemainder = '';
    const lines = combined.split('\n');
    const tail = lines.pop() ?? '';

    for (const line of lines) {
      if (line === ctx.errMarker) {
        ctx.errDone = true;
        ctx.errPendingNl = false;
        this.maybeFinishAfterMarkers(ctx);
        return;
      }
      if (ctx.errPendingNl) {
        this.appendOutput(ctx, 'stderr', '\n');
        ctx.errPendingNl = false;
      }
      if (line.length > 0) {
        this.appendOutput(ctx, 'stderr', line);
      }
      ctx.errPendingNl = true;
    }

    if (tail) {
      if (couldBeMarkerPrefix(tail, ctx.errMarker)) {
        ctx.errRemainder = tail;
      } else {
        if (ctx.errPendingNl) {
          this.appendOutput(ctx, 'stderr', '\n');
          ctx.errPendingNl = false;
        }
        this.appendOutput(ctx, 'stderr', tail);
      }
    }
  }

  private maybeFinishAfterMarkers(ctx: ActiveCommandContext): void {
    if (ctx.settled) return;
    if (ctx.outDone && ctx.errDone) {
      this.finishActive(ctx.exitCode ?? 0);
      return;
    }
    if (ctx.outDone && !ctx.errWaitTimer) {
      ctx.errWaitTimer = setTimeout(() => {
        if (!ctx.settled) {
          this.flushRemainders(ctx);
          this.finishActive(ctx.exitCode ?? 0);
        }
      }, ERR_MARKER_WAIT_MS);
      ctx.errWaitTimer.unref?.();
    }
  }

  private finishActive(exitCode: number): void {
    const ctx = this.active;
    if (!ctx || ctx.settled) return;
    ctx.settled = true;
    if (ctx.timer) clearTimeout(ctx.timer);
    if (ctx.errWaitTimer) clearTimeout(ctx.errWaitTimer);
    if (ctx.signal && ctx.onAbort) {
      ctx.signal.removeEventListener('abort', ctx.onAbort);
    }
    this.active = null;
    this.lastActivityAt = Date.now();

    const cleanStdout = scrubSecrets(ctx.stdout, ctx.secretValues);
    const cleanStderr = scrubSecrets(ctx.stderr, ctx.secretValues);
    const result: PersistentCommandResult = {
      ok: exitCode === 0 && !ctx.timedOut && !ctx.killed,
      stdout: cleanStdout,
      stderr: cleanStderr,
      exitCode,
      durationMs: Date.now() - ctx.startMs,
      timedOut: ctx.timedOut,
      killed: ctx.killed,
      outputTruncated: ctx.outputTruncated,
      shellDied: ctx.shellDied,
    };
    try {
      ctx.afterRun?.(result);
    } catch {
      // Ignore observer errors
    }
    ctx.resolve(result);
  }

  private terminateSessionProcesses(): void {
    const child = this.child;
    if (this.config.mode === 'container') {
      killContainerSessionProcesses(
        this.config.driver,
        this.config.containerName,
        this.sessionId,
        this.config.cliEnv
      );
      if (child && child.exitCode === null && child.signalCode === null) {
        terminateProcessTree(child, { graceMs: 120 });
      }
      return;
    }

    if (child) {
      terminateProcessTree(child, { graceMs: 120 });
    }
    killProcessesBySessionEnv(this.sessionId);
  }

  stopActiveCommand(): boolean {
    if (!this.active && !this.isAlive()) {
      return false;
    }
    if (this.active && !this.active.settled) {
      this.active.killed = true;
    }
    this.closed = true;
    this.terminateSessionProcesses();
    if (this.active && !this.active.settled) {
      this.finishActive(130);
    }
    return true;
  }

  destroy(): boolean {
    const hadSession = !this.closed || this.active !== null || (this.child !== null && this.child.exitCode === null);
    this.closed = true;
    if (this.active && !this.active.settled) {
      this.active.killed = true;
    }
    this.terminateSessionProcesses();
    if (this.active && !this.active.settled) {
      this.finishActive(130);
    }
    try {
      this.child?.stdin?.destroy();
    } catch {
      // ignore
    }
    this.child = null;
    return hadSession;
  }

  async runCommand(opts: PersistentCommandOptions): Promise<PersistentCommandResult> {
    this.pendingCount += 1;
    let releaseQueue!: () => void;
    const prevQueue = this.queueTail;
    this.queueTail = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    await prevQueue;
    this.pendingCount = Math.max(0, this.pendingCount - 1);
    this.running = true;
    this.lastActivityAt = Date.now();

    try {
      if (opts.signal?.aborted) {
        return {
          ok: false,
          stdout: '',
          stderr: '[Proses dihentikan]',
          exitCode: 130,
          durationMs: 0,
          timedOut: false,
          killed: true,
          outputTruncated: false,
          shellDied: false,
        };
      }
      if (!this.isAlive()) {
        return {
          ok: false,
          stdout: '',
          stderr: 'Sesi bash sudah ditutup.',
          exitCode: 125,
          durationMs: 0,
          timedOut: false,
          killed: true,
          outputTruncated: false,
          shellDied: true,
        };
      }

      try {
        opts.beforeRun?.();
      } catch {
        // Ignore observer errors
      }

      const cmdId = crypto.randomBytes(8).toString('hex');
      const eofMarker = `__CARMEN_EOF_${cmdId}__`;
      const outMarker = `__CARMEN_OUT_END_${cmdId}__`;
      const errMarker = `__CARMEN_ERR_END_${cmdId}__`;
      const normalizedCmd = opts.cmd.endsWith('\n') ? opts.cmd : `${opts.cmd}\n`;
      const payload = [
        `__carmen_script="\${TMPDIR:-/tmp}/.carmen-cmd-${cmdId}.sh"`,
        `cat <<'${eofMarker}' > "$__carmen_script"`,
        `${normalizedCmd}${eofMarker}`,
        `. "$__carmen_script"`,
        `__carmen_ec=$?`,
        `rm -f "$__carmen_script"`,
        `printf '\\n%s\\n' '${errMarker}' >&2`,
        `printf '\\n%s:%d\\n' '${outMarker}' "$__carmen_ec"`,
        '',
      ].join('\n');

      return await new Promise<PersistentCommandResult>((resolve) => {
        const ctx: ActiveCommandContext = {
          cmdId,
          outMarker,
          errMarker,
          secretValues: opts.secretValues ?? [],
          onChunk: opts.onChunk,
          stdout: '',
          stderr: '',
          outRemainder: '',
          errRemainder: '',
          outPendingNl: false,
          errPendingNl: false,
          outDone: false,
          errDone: false,
          exitCode: null,
          totalBytes: 0,
          outputTruncated: false,
          timedOut: false,
          killed: false,
          shellDied: false,
          settled: false,
          startMs: Date.now(),
          signal: opts.signal,
          resolve,
          afterRun: opts.afterRun,
        };

        this.active = ctx;

        ctx.timer = setTimeout(() => {
          if (ctx.settled) return;
          ctx.timedOut = true;
          this.closed = true;
          this.terminateSessionProcesses();
          this.finishActive(124);
        }, Math.max(100, opts.timeoutMs));
        ctx.timer.unref?.();

        ctx.onAbort = () => {
          if (ctx.settled) return;
          ctx.killed = true;
          this.closed = true;
          this.terminateSessionProcesses();
          this.finishActive(130);
        };
        if (opts.signal) {
          opts.signal.addEventListener('abort', ctx.onAbort, { once: true });
        }

        try {
          this.child!.stdin!.write(payload, 'utf8');
        } catch (err) {
          this.appendOutput(ctx, 'stderr', `${err instanceof Error ? err.message : String(err)}\n`);
          ctx.shellDied = true;
          this.finishActive(125);
        }
      });
    } finally {
      this.running = false;
      this.lastActivityAt = Date.now();
      releaseQueue();
    }
  }
}
