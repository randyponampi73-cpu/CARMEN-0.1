import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { asyncDb, DATA_DIR } from '../db';
import { scrubSecrets } from '../security';
import { PersistentBashSession } from './persistentShell';

export const HOST_SANDBOX_ACK_VALUE = 'yes-single-user-only';
export const DEMO_USER_ID = 'usr_demo_carmen';
export const DEMO_USER_EMAIL = 'dev@carmen.app';
export const HOST_SANDBOX_WARNING_BANNER =
  'PERINGATAN: Mode sandbox bebas (host) aktif. Agen AI punya akses PENUH ke sistem file dan proses di server ini, setara dengan akun yang menjalankan CARMEN. JANGAN gunakan untuk lebih dari satu pengguna.';

const DEFAULT_HOST_IDLE_MINUTES = 30;
const IDLE_SWEEP_INTERVAL_MS = 60_000;
const INLINE_SECRET_ASSIGN_PATTERN =
  /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY|CLIENT_SECRET)[A-Za-z0-9_]*)=('[^']*'|"[^"]*"|[^\s;&|]+)/gi;
const FLAG_SECRET_VALUE_PATTERN =
  /(--?(?:password|passwd|token|api[-_]?key|secret|client[-_]?secret|access[-_]?key|auth[-_]?token)(?:=|\s+))('[^']*'|"[^"]*"|[^\s;&|]+)/gi;

let cachedBashAvailable: boolean | null = null;

function resolveHostIdleTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const rawMs = Number(String(env.CARMEN_SANDBOX_SESSION_IDLE_MS || '').trim());
  if (Number.isFinite(rawMs) && rawMs >= 100) {
    return Math.floor(rawMs);
  }
  const rawMin = Number(
    String(env.CARMEN_SANDBOX_SESSION_IDLE_MINUTES || env.CARMEN_SANDBOX_CONTAINER_IDLE_MINUTES || '').trim()
  );
  if (Number.isFinite(rawMin) && rawMin >= 1 && rawMin <= 1440) {
    return Math.floor(rawMin) * 60_000;
  }
  return DEFAULT_HOST_IDLE_MINUTES * 60_000;
}

export function formatHostUserCountRejection(count: number): string {
  return `CARMEN_SANDBOX_FREE=host ditolak: terdeteksi ${count} akun pengguna di database. Mode ini hanya boleh aktif pada instalasi single-user.`;
}

export function isBashAvailable(): boolean {
  if (cachedBashAvailable !== null) {
    return cachedBashAvailable;
  }
  try {
    const res = spawnSync('bash', ['--version'], {
      stdio: 'ignore',
      timeout: 3000,
    });
    cachedBashAvailable = !res.error && res.status === 0;
  } catch {
    cachedBashAvailable = false;
  }
  return cachedBashAvailable;
}

export interface HostSandboxStaticCheckResult {
  requested: boolean;
  eligible: boolean;
  reason: string | null;
}

export function evaluateHostSandboxStaticConfig(
  env: NodeJS.ProcessEnv = process.env,
  bashAvailableOverride?: boolean
): HostSandboxStaticCheckResult {
  const requestedRaw = (env.CARMEN_SANDBOX_FREE || '').trim().toLowerCase();
  if (requestedRaw !== 'host') {
    return { requested: false, eligible: false, reason: null };
  }

  // Exact, case-sensitive dual confirmation required
  if (env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED !== HOST_SANDBOX_ACK_VALUE) {
    return {
      requested: true,
      eligible: false,
      reason: `CARMEN_SANDBOX_FREE=host ditolak: CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED harus diisi persis "${HOST_SANDBOX_ACK_VALUE}". Tetap menggunakan sandbox normal.`,
    };
  }

  if (env.CARMEN_SANDBOX_OFFLINE_ONLY === '1') {
    return {
      requested: true,
      eligible: false,
      reason:
        'CARMEN_SANDBOX_FREE=host ditolak: CARMEN_SANDBOX_OFFLINE_ONLY=1 aktif (mode host tidak dapat memblokir akses jaringan). Tetap menggunakan sandbox normal.',
    };
  }

  const demoFlag = (env.CARMEN_ENABLE_DEMO || '').trim().toLowerCase();
  if (demoFlag === '1' || demoFlag === 'true') {
    return {
      requested: true,
      eligible: false,
      reason:
        'CARMEN_SANDBOX_FREE=host ditolak: CARMEN_ENABLE_DEMO aktif. Nonaktifkan akun demo terlebih dahulu.',
    };
  }

  const bashOk = bashAvailableOverride !== undefined ? bashAvailableOverride : isBashAvailable();
  if (!bashOk) {
    return {
      requested: true,
      eligible: false,
      reason:
        'CARMEN_SANDBOX_FREE=host ditolak: binary bash tidak tersedia di server. Tetap menggunakan sandbox normal.',
    };
  }

  return { requested: true, eligible: true, reason: null };
}

export function resolveHostAuditLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.CARMEN_SANDBOX_HOST_AUDIT_LOG || '').trim();
  if (override) {
    return path.resolve(override);
  }
  const baseDataDir = (env.CARMEN_DATA_DIR || '').trim()
    ? path.resolve((env.CARMEN_DATA_DIR || '').trim())
    : DATA_DIR;
  return path.join(baseDataDir, 'logs', 'host-sandbox-audit.log');
}

export function redactHostAuditCommand(cmd: string, secretValues: string[] = []): string {
  let clean = scrubSecrets(cmd, secretValues);
  clean = clean.replace(INLINE_SECRET_ASSIGN_PATTERN, '$1=[REDACTED]');
  clean = clean.replace(FLAG_SECRET_VALUE_PATTERN, '$1[REDACTED]');
  return clean;
}

export interface HostAuditLogEntry {
  timestamp: string;
  projectId: string;
  ownerId: string | null;
  ownerEmail: string | null;
  source: string;
  command: string;
}

export async function appendHostAuditLogEntryAsync(params: {
  projectId: string;
  cmd: string;
  source: 'agent' | 'terminal' | 'deploy' | 'install';
  secretValues?: string[];
  env?: NodeJS.ProcessEnv;
  auditLogPathOverride?: string;
}): Promise<string> {
  let ownerId: string | null = null;
  let ownerEmail: string | null = null;
  try {
    const row = await asyncDb.get<{ user_id?: unknown; email?: unknown }>(
      `SELECT p.user_id, u.email
       FROM projects p
       LEFT JOIN users u ON u.id = p.user_id
       WHERE p.id = ?`,
      params.projectId
    );
    if (row) {
      ownerId = row.user_id ? String(row.user_id) : null;
      ownerEmail = row.email ? String(row.email) : null;
    }
  } catch {
    // Best-effort owner lookup; still write audit entry
  }

  const logPath = params.auditLogPathOverride
    ? path.resolve(params.auditLogPathOverride)
    : resolveHostAuditLogPath(params.env ?? process.env);

  const entry: HostAuditLogEntry = {
    timestamp: new Date().toISOString(),
    projectId: params.projectId,
    ownerId,
    ownerEmail,
    source: params.source,
    command: redactHostAuditCommand(params.cmd, params.secretValues ?? []),
  };

  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.error(
      `[CARMEN][HOST SANDBOX AUDIT ERROR] Gagal menulis log audit ke ${logPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return logPath;
}

export interface HostUserGateResult {
  allowed: boolean;
  requested: boolean;
  reason: string | null;
  userCount: number | null;
}

export interface HostExecResult {
  rejectedByGate: boolean;
  rejectedReason?: string | null;
  ok: boolean;
  output: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  killed: boolean;
}

export class HostSandboxManager {
  private readonly sessions = new Map<string, PersistentBashSession>();
  private readonly shutdownListeners = new Set<() => void>();
  private readonly warnedMessages = new Set<string>();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private revokedReason: string | null = null;
  private hasBeenActive = false;

  private ensureIdleSweeper(): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      this.sweepIdleSessions();
    }, IDLE_SWEEP_INTERVAL_MS);
    this.idleTimer.unref?.();
  }

  private stopIdleSweeper(): void {
    if (!this.idleTimer) return;
    clearInterval(this.idleTimer);
    this.idleTimer = null;
  }

  sweepIdleSessions(nowMs = Date.now(), env: NodeJS.ProcessEnv = process.env): string[] {
    const idleTimeoutMs = resolveHostIdleTimeoutMs(env);
    const removed: string[] = [];
    for (const [projectId, session] of Array.from(this.sessions.entries())) {
      if (!session.isBusy() && nowMs - session.lastActivityAt >= idleTimeoutMs) {
        this.sessions.delete(projectId);
        session.destroy();
        removed.push(projectId);
      }
    }
    if (this.sessions.size === 0) {
      this.stopIdleSweeper();
    }
    return removed;
  }

  registerShutdownListener(listener: () => void): () => void {
    this.shutdownListeners.add(listener);
    return () => {
      this.shutdownListeners.delete(listener);
    };
  }

  warnRejectionOnce(message: string): void {
    if (this.warnedMessages.has(message)) return;
    this.warnedMessages.add(message);
    console.warn(`[CARMEN][HOST SANDBOX] ${message}`);
  }

  getRevokedReason(): string | null {
    return this.revokedReason;
  }

  isActiveSession(): boolean {
    return this.hasBeenActive && this.revokedReason === null;
  }

  isSessionBusy(projectId: string): boolean {
    const sess = this.sessions.get(projectId);
    return Boolean(sess && sess.isBusy());
  }

  private tripHostModeOff(reason: string, logger?: (msg: string) => void): void {
    const alreadyRevokedWithSameReason = this.revokedReason === reason;
    this.revokedReason = reason;
    this.hasBeenActive = false;
    if (logger) {
      logger(reason);
    } else if (!alreadyRevokedWithSameReason) {
      console.error(`[CARMEN][HOST SANDBOX] ${reason}`);
    }
    this.stopAllProcesses();
    for (const listener of this.shutdownListeners) {
      try {
        listener();
      } catch {
        // Best-effort shutdown hook
      }
    }
  }

  async countNonDemoUsersAsync(): Promise<
    { ok: true; count: number } | { ok: false; error: string }
  > {
    try {
      const row = await asyncDb.get<{ cnt?: unknown }>(
        'SELECT COUNT(*) AS cnt FROM users WHERE id <> ? AND lower(trim(email)) <> ?',
        DEMO_USER_ID,
        DEMO_USER_EMAIL
      );
      const count = Number(row?.cnt ?? NaN);
      if (!Number.isFinite(count) || count < 0) {
        return { ok: false, error: 'Hasil query jumlah pengguna tidak valid.' };
      }
      return { ok: true, count: Math.floor(count) };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async enforceHostModeUserGateAsync(options: {
    env?: NodeJS.ProcessEnv;
    trigger?: 'startup' | 'command' | 'user_created' | 'status';
    countUsersOverride?: () => Promise<number>;
    bashAvailableOverride?: boolean;
    logger?: (msg: string) => void;
  } = {}): Promise<HostUserGateResult> {
    const env = options.env ?? process.env;
    const trigger = options.trigger ?? 'status';
    const staticCheck = evaluateHostSandboxStaticConfig(env, options.bashAvailableOverride);

    if (!staticCheck.requested) {
      return { allowed: false, requested: false, reason: null, userCount: null };
    }

    if (!staticCheck.eligible) {
      const reason = staticCheck.reason || 'CARMEN_SANDBOX_FREE=host ditolak.';
      if (options.logger) {
        options.logger(reason);
      } else if (trigger === 'startup') {
        console.warn(`[CARMEN][HOST SANDBOX] ${reason}`);
      } else {
        this.warnRejectionOnce(reason);
      }
      return { allowed: false, requested: true, reason, userCount: null };
    }

    if (this.revokedReason && trigger !== 'user_created') {
      return { allowed: false, requested: true, reason: this.revokedReason, userCount: null };
    }

    let userCount: number;
    if (options.countUsersOverride) {
      try {
        const count = Number(await options.countUsersOverride());
        if (!Number.isFinite(count) || count < 0) {
          throw new Error('Hasil jumlah pengguna tidak valid.');
        }
        userCount = Math.floor(count);
      } catch (err) {
        const reason = `CARMEN_SANDBOX_FREE=host ditolak: gagal memeriksa jumlah akun pengguna di database (${err instanceof Error ? err.message : String(err)}). Mode host dimatikan demi keamanan.`;
        this.tripHostModeOff(reason, options.logger);
        return { allowed: false, requested: true, reason, userCount: null };
      }
    } else {
      const res = await this.countNonDemoUsersAsync();
      if (!res.ok) {
        const reason = `CARMEN_SANDBOX_FREE=host ditolak: gagal memeriksa jumlah akun pengguna di database (${res.error}). Mode host dimatikan demi keamanan.`;
        this.tripHostModeOff(reason, options.logger);
        return { allowed: false, requested: true, reason, userCount: null };
      }
      userCount = res.count;
    }

    if (userCount > 1) {
      const msg = formatHostUserCountRejection(userCount);
      this.tripHostModeOff(msg, options.logger);
      return { allowed: false, requested: true, reason: msg, userCount };
    }

    this.hasBeenActive = true;
    return { allowed: true, requested: true, reason: null, userCount };
  }

  async evaluateStartupGateAsync(env: NodeJS.ProcessEnv = process.env): Promise<HostUserGateResult> {
    const res = await this.enforceHostModeUserGateAsync({ env, trigger: 'startup' });
    if (res.allowed) {
      console.warn(`[CARMEN][HOST SANDBOX] ${HOST_SANDBOX_WARNING_BANNER}`);
    }
    return res;
  }

  async onUserCreatedAsync(env: NodeJS.ProcessEnv = process.env): Promise<HostUserGateResult> {
    return this.enforceHostModeUserGateAsync({ env, trigger: 'user_created' });
  }

  stopProjectProcesses(projectId: string): number {
    const session = this.sessions.get(projectId);
    if (!session) return 0;
    this.sessions.delete(projectId);
    const stopped = session.destroy();
    if (this.sessions.size === 0) {
      this.stopIdleSweeper();
    }
    return stopped ? 1 : 0;
  }

  resetProjectSession(projectId: string): boolean {
    return this.stopProjectProcesses(projectId) > 0;
  }

  stopAllProcesses(): number {
    let count = 0;
    for (const projectId of Array.from(this.sessions.keys())) {
      count += this.stopProjectProcesses(projectId);
    }
    this.stopIdleSweeper();
    return count;
  }

  private getOrCreateSession(projectId: string, workspaceDir: string, env: NodeJS.ProcessEnv): PersistentBashSession {
    const existing = this.sessions.get(projectId);
    if (existing && existing.isAlive()) {
      return existing;
    }
    if (existing) {
      this.sessions.delete(projectId);
      existing.destroy();
    }
    fs.mkdirSync(workspaceDir, { recursive: true });
    const session = new PersistentBashSession({
      mode: 'host',
      projectId,
      workspaceDir,
      env,
    });
    this.sessions.set(projectId, session);
    this.ensureIdleSweeper();
    return session;
  }

  async execCommandAsync(opts: {
    projectId: string;
    cmd: string;
    workspaceDir: string;
    env: NodeJS.ProcessEnv;
    secretValues: string[];
    timeoutMs: number;
    signal?: AbortSignal;
    caller?: 'agent' | 'terminal' | 'deploy' | 'install';
    onChunk?: (stream: 'stdout' | 'stderr', text: string) => void;
    beforeRun?: () => void;
    envOverride?: NodeJS.ProcessEnv;
    countUsersOverride?: () => Promise<number>;
    bashAvailableOverride?: boolean;
    auditLogPathOverride?: string;
    logger?: (msg: string) => void;
  }): Promise<HostExecResult> {
    const start = Date.now();
    const gate = await this.enforceHostModeUserGateAsync({
      env: opts.envOverride ?? process.env,
      trigger: 'command',
      countUsersOverride: opts.countUsersOverride,
      bashAvailableOverride: opts.bashAvailableOverride,
      logger: opts.logger,
    });
    if (!gate.allowed) {
      return {
        rejectedByGate: true,
        rejectedReason: gate.reason,
        ok: false,
        output: gate.reason || 'CARMEN_SANDBOX_FREE=host ditolak.',
        stdout: '',
        stderr: gate.reason || 'CARMEN_SANDBOX_FREE=host ditolak.',
        exitCode: 126,
        durationMs: Date.now() - start,
        timedOut: false,
        killed: false,
      };
    }

    await appendHostAuditLogEntryAsync({
      projectId: opts.projectId,
      cmd: opts.cmd,
      source: opts.caller ?? 'agent',
      secretValues: opts.secretValues,
      env: opts.envOverride ?? process.env,
      auditLogPathOverride: opts.auditLogPathOverride,
    });

    if (opts.signal?.aborted) {
      return {
        rejectedByGate: false,
        ok: false,
        output: '[Proses dihentikan]',
        stdout: '',
        stderr: '[Proses dihentikan]',
        exitCode: 130,
        durationMs: Date.now() - start,
        timedOut: false,
        killed: true,
      };
    }

    const session = this.getOrCreateSession(opts.projectId, opts.workspaceDir, opts.env);
    const res = await session.runCommand({
      cmd: opts.cmd,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      secretValues: opts.secretValues,
      onChunk: opts.onChunk,
      beforeRun: opts.beforeRun,
    });

    if (res.shellDied || res.timedOut || res.killed) {
      if (this.sessions.get(opts.projectId) === session) {
        this.sessions.delete(opts.projectId);
      }
      session.destroy();
      if (this.sessions.size === 0) {
        this.stopIdleSweeper();
      }
    }

    let cleanStderr = res.stderr;
    if (res.outputTruncated) {
      cleanStderr += `${cleanStderr ? '\n' : ''}[Output dipotong karena melebihi batas 256 KB]`;
    }
    if (res.timedOut) {
      cleanStderr += `${cleanStderr ? '\n' : ''}[Timeout: perintah dihentikan setelah ${opts.timeoutMs}ms]`;
    } else if (res.killed) {
      cleanStderr += `${cleanStderr ? '\n' : ''}[Proses dihentikan]`;
    }
    const cleanStdout = res.stdout.trimEnd();
    const trimmedStderr = cleanStderr.trimEnd();
    const combined = [cleanStdout, trimmedStderr].filter(Boolean).join(cleanStdout && trimmedStderr ? '\n' : '');

    return {
      rejectedByGate: false,
      ok: res.ok,
      output: combined,
      stdout: cleanStdout,
      stderr: trimmedStderr,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      killed: res.killed,
    };
  }

  resetForTest(): void {
    this.stopAllProcesses();
    this.revokedReason = null;
    this.hasBeenActive = false;
    this.warnedMessages.clear();
  }
}

export const hostSandboxManager = new HostSandboxManager();
