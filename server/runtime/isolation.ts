import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR, SANDBOX_DIR } from '../db';

export type SandboxIsolationDriver = 'docker' | 'podman' | 'linux-namespace' | 'restricted-host';
export type SandboxQuotaExceededReason = 'process-limit' | 'memory-limit' | null;

export interface SandboxIsolationCapabilities {
  driver: SandboxIsolationDriver;
  osLevelIsolation: boolean;
  filesystemIsolated: boolean;
  pidIsolated: boolean;
  pidLimitEnforced: boolean;
  privilegeDropped: boolean;
  networkIsolated: boolean;
  resourceQuotasEnforced: boolean;
  details: string;
  dockerAvailable: boolean;
  podmanAvailable: boolean;
  linuxNamespacesAvailable: boolean;
  linuxNamespaceMaskProc?: boolean;
  prlimitAvailable: boolean;
  setprivAvailable: boolean;
}

export interface TrackedProcessInfo {
  runId: string;
  projectId: string;
  pid: number;
  pgid: number;
  command: string;
  driver: SandboxIsolationDriver;
  containerName?: string;
  sandboxUid?: number;
  startedAt: number;
  timeoutMs: number;
}

export interface SandboxReadOnlyMount {
  hostPath: string;
  containerPath: string;
}

export interface IsolatedSpawnOptions {
  projectId: string;
  bin: string;
  args: string[];
  workspaceDir: string;
  tmpDir: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  cpuLimitSeconds?: number;
  hostBridgeDir?: string;
  allowNetwork?: boolean;
  memoryLimitMb?: number;
  maxProcs?: number;
  maxFileSizeBytes?: number;
  maxOpenFiles?: number;
  additionalMaskedPaths?: string[];
  readOnlyMounts?: SandboxReadOnlyMount[];
  containerImage?: string;
  tmpfsSizeMb?: number;
  stdinPipe?: boolean;
  label?: string;
}

export interface IsolatedSpawnHandle {
  child: ChildProcess;
  runId: string;
  driver: SandboxIsolationDriver;
  containerName?: string;
  sandboxUid?: number;
  cleanup: () => void;
  terminate: (reason?: string) => void;
  getQuotaExceededReason: () => SandboxQuotaExceededReason;
}

export interface SandboxResourceLimits {
  cpuLimit: number;
  memoryLimitMb: number;
}

/**
 * Reads container/sandbox CPU and RAM resource limits from environment variables
 * (SANDBOX_MAX_CPU default 0.5 vCPU, SANDBOX_MAX_MEMORY_MB default 512 MB).
 */
export function getSandboxResourceLimits(env: NodeJS.ProcessEnv = process.env): SandboxResourceLimits {
  const rawCpu = Number(env.SANDBOX_MAX_CPU || 0.5);
  const cpuLimit = Number.isFinite(rawCpu) && rawCpu >= 0.1 && rawCpu <= 8 ? Number(rawCpu.toFixed(2)) : 0.5;
  const rawMem = Number(env.SANDBOX_MAX_MEMORY_MB || 512);
  const memoryLimitMb = Number.isFinite(rawMem) && rawMem >= 128 && rawMem <= 8192 ? Math.floor(rawMem) : 512;
  return { cpuLimit, memoryLimitMb };
}

/**
 * Max processes/threads the sandboxed command may use (RLIMIT_NPROC / --pids-limit).
 * Native build tools (Vite 8 / rolldown, esbuild, swc) spawn many threads and abort with exit 134
 * when this is too low. Configure with SANDBOX_MAX_PROCS (16-4096, default 128).
 */
export function getSandboxProcessLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SANDBOX_MAX_PROCS || 128);
  return Number.isFinite(raw) && raw >= 16 && raw <= 4096 ? Math.floor(raw) : 128;
}

export function getDefaultSandboxImage(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.CARMEN_SANDBOX_IMAGE || '').trim();
  return configured || 'node:22-alpine';
}

/**
 * Configurable `/tmp` tmpfs size for OCI sandbox containers.
 * Package installs store npm cache under `/tmp/.npm` and easily exhaust 64 MB (ENOSPC),
 * so install runs use a higher configurable limit (`CARMEN_SANDBOX_INSTALL_TMPFS_SIZE_MB`,
 * default 384 MB) while keeping `--read-only`, `--cap-drop=ALL`, and `--no-new-privileges` intact.
 */
export function getSandboxTmpfsSizeMb(env: NodeJS.ProcessEnv = process.env, isInstall = false): number {
  const rawNormal = Number(env.CARMEN_SANDBOX_TMPFS_SIZE_MB || 128);
  const normal = Number.isFinite(rawNormal) && rawNormal >= 32 && rawNormal <= 1024 ? Math.floor(rawNormal) : 128;
  if (isInstall) {
    if (env.CARMEN_SANDBOX_INSTALL_TMPFS_SIZE_MB) {
      const rawInstall = Number(env.CARMEN_SANDBOX_INSTALL_TMPFS_SIZE_MB);
      return Number.isFinite(rawInstall) && rawInstall >= 128 && rawInstall <= 1024 ? Math.floor(rawInstall) : 384;
    }
    return Math.max(384, normal);
  }
  return normal;
}

/**
 * Memory limit for OCI package-install containers (`CARMEN_SANDBOX_INSTALL_MEMORY_MB`, default 1024 MB).
 * Because Linux cgroup v2 counts `/tmp` tmpfs usage against `memory.max`, install runs need headroom
 * above the regular 512 MB runtime cap so npm cache + Node heap do not OOM-kill.
 */
export function getSandboxInstallMemoryLimitMb(env: NodeJS.ProcessEnv = process.env): number {
  const baseMem = getSandboxResourceLimits(env).memoryLimitMb;
  const raw = Number(env.CARMEN_SANDBOX_INSTALL_MEMORY_MB || Math.max(1024, baseMem));
  if (Number.isFinite(raw) && raw >= baseMem && raw <= 8192) {
    return Math.floor(raw);
  }
  return Math.max(1024, baseMem);
}

const CONTAINER_PULL_PROGRESS_LINE_PATTERNS: RegExp[] = [
  /^Unable to find image ['"][^'"]+['"] locally$/i,
  /^[^:\s]+:\s*Pulling from\s+\S+$/i,
  /^[0-9a-f]{6,}:\s*(?:Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)\b/i,
  /^Digest:\s*sha256:[0-9a-f]+$/i,
  /^Status:\s*Downloaded newer image for\s+/i,
  /^Status:\s*Image is up to date for\s+/i,
  /^Trying to pull\s+/i,
  /^Getting image source signatures$/i,
  /^Copying (?:blob|config)\s+/i,
  /^Writing manifest to image destination$/i,
  /^Storing signatures$/i,
];

/**
 * Strips Docker/Podman image-pull progress lines from stderr so automatic image pulls
 * are never surfaced to users as project build/runtime errors.
 */
export function stripContainerPullProgressLines(rawStderr: string): { cleaned: string; hadPullNoise: boolean } {
  const lines = String(rawStderr || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const kept: string[] = [];
  let hadPullNoise = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && CONTAINER_PULL_PROGRESS_LINE_PATTERNS.some((re) => re.test(trimmed))) {
      hadPullNoise = true;
      continue;
    }
    kept.push(line);
  }
  return {
    cleaned: kept.join('\n').trim(),
    hadPullNoise,
  };
}

export interface ContainerCliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type ContainerCliRunner = (
  driver: 'docker' | 'podman',
  args: string[],
  timeoutMs: number
) => Promise<ContainerCliResult>;

export interface EnsureContainerImageResult {
  ready: boolean;
  pulled: boolean;
  image: string;
  driver: SandboxIsolationDriver;
  error?: string;
}

const readyContainerImages = new Set<string>();
const inflightContainerImagePulls = new Map<string, Promise<EnsureContainerImageResult>>();

export function resetContainerImageCacheForTest(): void {
  readyContainerImages.clear();
  inflightContainerImagePulls.clear();
}

function defaultContainerCliRunner(
  driver: 'docker' | 'podman',
  args: string[],
  timeoutMs: number
): Promise<ContainerCliResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(driver, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      resolve({
        ok: false,
        stdout: stdout.trim(),
        stderr: `${stderr.trim()}\nTimeout setelah ${Math.round(timeoutMs / 1000)} detik`.trim(),
        exitCode: 124,
      });
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < 32_768) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 32_768) stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout: stdout.trim(), stderr: err.message, exitCode: 127 });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const exitCode = typeof code === 'number' ? code : 1;
      resolve({ ok: exitCode === 0, stdout: stdout.trim(), stderr: stderr.trim(), exitCode });
    });
  });
}

/**
 * Ensures the OCI sandbox image exists locally before running containers:
 * 1. Fast-paths when cached ready or when driver is not Docker/Podman.
 * 2. Deduplicates concurrent requests via a single shared in-flight Promise per `(driver, image)`.
 * 3. Runs `<driver> image inspect <image>`; if missing, pulls once with `<driver> pull -q <image>`.
 */
export async function ensureContainerImageReadyAsync(options?: {
  driver?: SandboxIsolationDriver;
  image?: string;
  timeoutMs?: number;
  onPulling?: (image: string) => void;
  runCli?: ContainerCliRunner;
}): Promise<EnsureContainerImageResult> {
  const driver = options?.driver ?? detectSandboxIsolation().driver;
  const image = (options?.image || getDefaultSandboxImage()).trim();
  if (driver !== 'docker' && driver !== 'podman') {
    return { ready: true, pulled: false, image, driver };
  }

  const cacheKey = `${driver}:${image}`;
  if (readyContainerImages.has(cacheKey)) {
    return { ready: true, pulled: false, image, driver };
  }

  const existingInflight = inflightContainerImagePulls.get(cacheKey);
  if (existingInflight) {
    options?.onPulling?.(image);
    return existingInflight;
  }

  const runner = options?.runCli ?? defaultContainerCliRunner;
  const pullTimeoutRaw = Number(process.env.CARMEN_SANDBOX_PULL_TIMEOUT_MS || 180_000);
  const pullTimeoutMs =
    options?.timeoutMs ??
    (Number.isFinite(pullTimeoutRaw) && pullTimeoutRaw >= 15_000 ? Math.min(600_000, pullTimeoutRaw) : 180_000);

  const work = (async (): Promise<EnsureContainerImageResult> => {
    const inspect = await runner(driver, ['image', 'inspect', image], 10_000);
    if (inspect.ok) {
      readyContainerImages.add(cacheKey);
      return { ready: true, pulled: false, image, driver };
    }

    options?.onPulling?.(image);
    const pull = await runner(driver, ['pull', '-q', image], pullTimeoutMs);
    if (pull.ok) {
      readyContainerImages.add(cacheKey);
      return { ready: true, pulled: true, image, driver };
    }

    const detail = stripContainerPullProgressLines(pull.stderr || pull.stdout).cleaned || pull.stderr || `exit ${pull.exitCode}`;
    return {
      ready: false,
      pulled: false,
      image,
      driver,
      error: `SANDBOX_IMAGE_PULL_FAILED: Gagal mengunduh image sandbox "${image}" (${driver}): ${detail}`,
    };
  })().finally(() => {
    if (inflightContainerImagePulls.get(cacheKey) === work) {
      inflightContainerImagePulls.delete(cacheKey);
    }
  });

  inflightContainerImagePulls.set(cacheKey, work);
  return work;
}

export interface ContainerRunArgsOptions {
  containerName: string;
  projectId: string;
  workspaceDir: string;
  image: string;
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  envFilePath?: string;
  allowNetwork?: boolean;
  additionalMaskedPaths?: string[];
  readOnlyMounts?: SandboxReadOnlyMount[];
  hostBridgeDir?: string;
  cpuLimit?: number;
  memoryLimitMb?: number;
  maxProcs?: number;
  tmpfsSizeMb?: number;
  stdinPipe?: boolean;
  user?: string;
}

function isValidReadOnlyMount(mount: SandboxReadOnlyMount): boolean {
  if (!mount || typeof mount.hostPath !== 'string' || typeof mount.containerPath !== 'string') {
    return false;
  }
  const host = mount.hostPath.trim();
  const target = mount.containerPath.trim();
  if (!host || !target) return false;
  if (/[\0\r\n]/.test(host) || /[\0\r\n]/.test(target)) return false;
  if (!path.isAbsolute(host) || !path.isAbsolute(target)) return false;
  if (host.split(/[\\/]+/).includes('..') || target.split(/[\\/]+/).includes('..')) return false;
  if (target === '/' || target.includes(':')) return false;
  return true;
}

function resolveNonRootContainerUser(requestedUser?: string): { userSpec: string; uid?: number; gid?: number } {
  const trimmed = requestedUser?.trim();
  if (trimmed && !/^0(?::0)?$/.test(trimmed) && !/^root(?::root)?$/i.test(trimmed)) {
    const m = /^(\d+):(\d+)$/.exec(trimmed);
    return m ? { userSpec: trimmed, uid: Number(m[1]), gid: Number(m[2]) } : { userSpec: trimmed };
  }
  const hostUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const hostGid = typeof process.getgid === 'function' ? process.getgid() : 1000;
  if (hostUid > 0) {
    const gid = hostGid > 0 ? hostGid : hostUid;
    return { userSpec: `${hostUid}:${gid}`, uid: hostUid, gid };
  }
  return { userSpec: '1000:1000', uid: 1000, gid: 1000 };
}

/**
 * Constructs hardened Docker/Podman `run` arguments enforcing:
 * - explicit non-root --user UID:GID (never root) with writable /tmp tmpfs matching UID/GID
 * - read-only root filesystem, --cap-drop=ALL, --security-opt=no-new-privileges:true (never --privileged)
 * - strict CPU (--cpus) and RAM (--memory) limits from SANDBOX_MAX_CPU / SANDBOX_MAX_MEMORY_MB
 * - single-tenant workspace bind mount (`resolvedWorkspace:/workspace:rw`)
 */
export function buildContainerRunArgs(opts: ContainerRunArgsOptions): string[] {
  const limits = getSandboxResourceLimits();
  const cpuLimit = opts.cpuLimit ?? limits.cpuLimit;
  const memoryLimitMb = opts.memoryLimitMb ?? limits.memoryLimitMb;
  const maxProcs = opts.maxProcs ?? getSandboxProcessLimit();
  const tmpfsSizeMb = opts.tmpfsSizeMb ?? getSandboxTmpfsSizeMb();
  const resolvedWorkspace = path.resolve(opts.workspaceDir);
  const { userSpec, uid, gid } = resolveNonRootContainerUser(opts.user);
  const tmpfsOpts =
    typeof uid === 'number' && typeof gid === 'number'
      ? `/tmp:rw,nosuid,uid=${uid},gid=${gid},size=${tmpfsSizeMb}m`
      : `/tmp:rw,nosuid,size=${tmpfsSizeMb}m`;

  const readOnlyMountArgs: string[] = [];
  for (const mount of opts.readOnlyMounts || []) {
    if (!isValidReadOnlyMount(mount)) continue;
    readOnlyMountArgs.push('-v', `${path.resolve(mount.hostPath)}:${mount.containerPath.trim()}:ro`);
  }

  const containerArgs: string[] = [
    'run',
    ...(opts.stdinPipe ? ['-i'] : []),
    '--rm',
    '--init',
    '--name',
    opts.containerName,
    '--label',
    `carmen.project=${opts.projectId}`,
    '--user',
    userSpec,
    '--network',
    opts.allowNetwork ? 'bridge' : 'none',
    ...(opts.allowNetwork ? ['--add-host', 'host.docker.internal:host-gateway'] : []),
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--pids-limit=${maxProcs}`,
    `--memory=${memoryLimitMb}m`,
    `--cpus=${cpuLimit}`,
    '--tmpfs',
    tmpfsOpts,
    ...readOnlyMountArgs,
    ...(opts.hostBridgeDir ? ['-v', `${path.resolve(opts.hostBridgeDir)}:/run/carmen:rw`] : []),
    '-v',
    `${resolvedWorkspace}:/workspace:rw`,
    '-w',
    '/workspace',
  ];

  if (opts.envFilePath) {
    containerArgs.push('--env-file', opts.envFilePath);
  } else {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) continue;
      if (!k || k.includes('=') || k.includes('\0')) continue;
      if (
        k === 'HOME' ||
        k === 'TMPDIR' ||
        k === 'TEMP' ||
        k === 'TMP' ||
        k === 'PATH' ||
        k === 'npm_config_cache'
      ) {
        continue;
      }
      containerArgs.push('-e', k);
    }
  }
  containerArgs.push(
    '-e',
    'HOME=/tmp',
    '-e',
    'TMPDIR=/tmp',
    '-e',
    'npm_config_cache=/tmp/.npm'
  );
  containerArgs.push(opts.image, resolveContainerExecutable(opts.bin), ...opts.args);
  return containerArgs;
}

const CONTAINER_BARE_EXECUTABLES = new Set([
  'node',
  'npm',
  'npx',
  'bun',
  'git',
  'python3',
  'python',
  'sh',
  'bash',
]);

/**
 * Normalizes host-specific absolute executable paths (such as `process.execPath` like
 * `/opt/hostedtoolcache/node/22.x/x64/bin/node`) to container-safe executable names
 * so OCI images (e.g. `node:22-alpine`) resolve the binary from container PATH.
 */
export function resolveContainerExecutable(bin: string): string {
  const trimmed = bin.trim();
  if (!trimmed) return trimmed;
  if (trimmed === process.execPath) return 'node';
  if (path.isAbsolute(trimmed)) {
    const base = path.basename(trimmed);
    if (CONTAINER_BARE_EXECUTABLES.has(base)) {
      return base;
    }
  }
  return trimmed;
}

let cachedCapabilities: SandboxIsolationCapabilities | null = null;

function testCommandOk(cmd: string, args: string[], timeout = 3000): boolean {
  try {
    const res = spawnSync(cmd, args, {
      timeout,
      stdio: 'ignore',
      encoding: 'utf8',
    });
    return res.status === 0 && !res.error;
  } catch {
    return false;
  }
}

/**
 * Recursively updates ownership of an isolated per-project directory to an ephemeral unprivileged sandbox UID.
 * Never follows symlinks. Symlinks that stay inside the workspace (e.g. node_modules/.bin/vite) are kept;
 * symlinks that escape the workspace, dangle, or cannot be resolved are removed.
 */
export function chownDirectorySafe(dirPath: string, uid: number, gid: number, rootReal?: string): void {
  let root = rootReal;
  if (!root) {
    try {
      root = fs.realpathSync(dirPath);
    } catch {
      return;
    }
  }
  let entries: fs.Dirent[];
  try {
    fs.chownSync(dirPath, uid, gid);
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    try {
      if (ent.isSymbolicLink()) {
        let keep = false;
        try {
          const real = fs.realpathSync(full);
          keep = real === root || real.startsWith(root + path.sep);
        } catch {
          keep = false;
        }
        if (keep) {
          try {
            fs.lchownSync(full, uid, gid);
          } catch {
            // Best-effort
          }
        } else {
          fs.unlinkSync(full);
        }
      } else if (ent.isDirectory()) {
        chownDirectorySafe(full, uid, gid, root);
      } else {
        fs.chownSync(full, uid, gid);
      }
    } catch {
      // Best-effort
    }
  }
}

/**
 * Recursively removes symlinks inside a workspace directory that escape the workspace root,
 * dangle, or cannot be resolved, without requiring root privileges (no chown).
 * Safe intra-workspace symlinks (e.g. node_modules/.bin/vite) are preserved.
 */
export function stripEscapingSymlinks(dirPath: string, rootReal?: string): void {
  let root = rootReal;
  if (!root) {
    try {
      root = fs.realpathSync(dirPath);
    } catch {
      return;
    }
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    try {
      if (ent.isSymbolicLink()) {
        let keep = false;
        try {
          const real = fs.realpathSync(full);
          keep = real === root || real.startsWith(root + path.sep);
        } catch {
          keep = false;
        }
        if (!keep) {
          fs.unlinkSync(full);
        }
      } else if (ent.isDirectory()) {
        stripEscapingSymlinks(full, root);
      }
    } catch {
      // Best-effort
    }
  }
}

/**
 * Walks /proc on Linux to count descendant processes and sum resident memory (VmRSS in KB)
 * belonging to a detached process tree (by PPID lineage and PGID).
 */
export function inspectLinuxProcessTree(rootPid: number): {
  processCount: number;
  totalRssKb: number;
  pids: number[];
} {
  if (process.platform !== 'linux' || !rootPid || rootPid <= 1) {
    return { processCount: 0, totalRssKb: 0, pids: [] };
  }
  let pidEntries: string[];
  try {
    pidEntries = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  } catch {
    return { processCount: 0, totalRssKb: 0, pids: [] };
  }

  const childrenByPpid = new Map<number, number[]>();
  const pgidMembers: number[] = [];

  for (const pidStr of pidEntries) {
    const pid = Number(pidStr);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen === -1) continue;
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
      // fields[0] = state, fields[1] = ppid, fields[2] = pgrp
      const ppid = Number(fields[1]);
      const pgrp = Number(fields[2]);
      if (Number.isFinite(ppid)) {
        const list = childrenByPpid.get(ppid) || [];
        list.push(pid);
        childrenByPpid.set(ppid, list);
      }
      if (pgrp === rootPid) {
        pgidMembers.push(pid);
      }
    } catch {
      // Process exited between readdir and readFile
    }
  }

  const visited = new Set<number>();
  const queue: number[] = [rootPid, ...pgidMembers];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const kids = childrenByPpid.get(cur);
    if (kids) {
      for (const k of kids) {
        if (!visited.has(k)) queue.push(k);
      }
    }
  }

  let totalRssKb = 0;
  for (const pid of visited) {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
      if (m) totalRssKb += Number(m[1]);
    } catch {
      // Exited
    }
  }

  return { processCount: visited.size, totalRssKb, pids: Array.from(visited) };
}

/**
 * Probes the real host environment to determine the strongest genuine OS-level isolation available.
 * Never fabricates container availability or describes a plain directory as an OS container.
 */
export function detectSandboxIsolation(forceRefresh = false): SandboxIsolationCapabilities {
  if (cachedCapabilities && !forceRefresh) {
    return cachedCapabilities;
  }

  const forcedDriver = (process.env.CARMEN_SANDBOX_DRIVER || '').trim().toLowerCase();
  const dockerAvailable = forcedDriver === 'podman' ? false : testCommandOk('docker', ['info'], 2500);
  const podmanAvailable = (forcedDriver === 'podman' || !dockerAvailable) && testCommandOk('podman', ['info'], 2500);

  const isLinux = process.platform === 'linux';
  const runningAsRoot = isLinux && typeof process.getuid === 'function' && process.getuid() === 0;

  // Test privileged mount+net+pid namespace + kernel RLIMIT_NPROC + unprivileged UID drop via setpriv
  const setprivAvailable =
    runningAsRoot &&
    testCommandOk(
      'unshare',
      [
        '-mnpf',
        '--mount-proc',
        '--kill-child',
        'bash',
        '-c',
        'prlimit --pid=$$ --nproc=16 --cpu=5 && exec setpriv --reuid=61000 --regid=61000 --clear-groups --no-new-privs -- true',
      ],
      3000
    );

  // Test unprivileged user+mount+net+pid namespace fallback (when running as non-root).
  // Requires setpriv to permanently drop all capabilities (including CAP_SYS_ADMIN inside userns)
  // so untrusted sandbox code cannot call umount2() to unmask host directories.
  const unprivNamespacesWithMountProcAvailable =
    isLinux &&
    testCommandOk(
      'unshare',
      [
        '-Urnm',
        '-pf',
        '--mount-proc',
        '--kill-child',
        'setpriv',
        '--bounding-set=-all',
        '--inh-caps=-all',
        '--ambient-caps=-all',
        '--no-new-privs',
        '--',
        'true',
      ],
      3000
    );

  // Inside hardened Docker/OCI containers (USER node, cap_drop ALL, default MaskedPaths),
  // Linux kernel fs_fully_visible() rejects nested `mount -t proc` (--mount-proc) with EPERM.
  // Selectively overmount every foreign /proc/<pid> directory (keeping /proc/self, /dev/fd,
  // /proc/cpuinfo, and /proc/meminfo intact) and drop all capabilities via setpriv.
  const unprivNamespacesMaskedProcAvailable =
    isLinux &&
    !setprivAvailable &&
    !unprivNamespacesWithMountProcAvailable &&
    testCommandOk(
      'unshare',
      [
        '-Urnm',
        '-pf',
        '--kill-child',
        'sh',
        '-c',
        'mount -n --make-rprivate / && self_pid="" && while IFS= read -r _line; do case "$_line" in Pid:*) self_pid=${_line#Pid:}; self_pid=${self_pid#"${self_pid%%[! 	]*}"}; break ;; esac; done < /proc/self/status && for p in /proc/[0-9]*; do bn=${p#/proc/}; if [ "$bn" != "$self_pid" ] && [ -d "$p" ]; then mount -n -t tmpfs -o size=64k,mode=000,nosuid,nodev,noexec tmpfs "$p" 2>/dev/null || true; fi; done && test ! -e /proc/1/cmdline && test -r /proc/self/status && exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs -- true',
      ],
      3000
    );

  const linuxNamespacesAvailable =
    setprivAvailable || unprivNamespacesWithMountProcAvailable || unprivNamespacesMaskedProcAvailable;
  const linuxNamespaceMaskProc =
    !setprivAvailable && !unprivNamespacesWithMountProcAvailable && unprivNamespacesMaskedProcAvailable;
  const prlimitAvailable =
    isLinux && testCommandOk('prlimit', ['--cpu=5', '--nofile=256', 'true'], 2000);

  let driver: SandboxIsolationDriver;

  if (forcedDriver === 'docker') {
    driver = dockerAvailable ? 'docker' : 'restricted-host';
  } else if (forcedDriver === 'podman') {
    driver = podmanAvailable ? 'podman' : 'restricted-host';
  } else if (forcedDriver === 'linux-namespace') {
    driver = linuxNamespacesAvailable ? 'linux-namespace' : 'restricted-host';
  } else if (forcedDriver === 'restricted-host') {
    driver = 'restricted-host';
  } else if (dockerAvailable) {
    driver = 'docker';
  } else if (podmanAvailable) {
    driver = 'podman';
  } else if (linuxNamespacesAvailable) {
    driver = 'linux-namespace';
  } else {
    driver = 'restricted-host';
  }

  if (driver === 'docker' || driver === 'podman') {
    cachedCapabilities = {
      driver,
      osLevelIsolation: true,
      filesystemIsolated: true,
      pidIsolated: true,
      pidLimitEnforced: true,
      privilegeDropped: true,
      networkIsolated: true,
      resourceQuotasEnforced: true,
      details: `Kontainer OCI terisolasi (${driver}) aktif: read-only rootfs, cap-drop ALL, network=none, cgroups CPU/RAM/PIDs.`,
      dockerAvailable,
      podmanAvailable,
      linuxNamespacesAvailable,
      linuxNamespaceMaskProc,
      prlimitAvailable,
      setprivAvailable,
    };
  } else if (driver === 'linux-namespace') {
    const modeDetail = setprivAvailable
      ? 'Isolasi Linux Namespace (mount+pid+net + unprivileged UID/no-new-privs + kernel RLIMIT_NPROC/CPU/FSIZE/NOFILE + RSS/PID watchdog) aktif.'
      : `Isolasi Linux Namespace (user+mount+pid+net${linuxNamespaceMaskProc ? ' + masked /proc' : ''}${prlimitAvailable ? ' + prlimit CPU/FSIZE/NOFILE' : ''} + aktif /proc PID/RSS watchdog) aktif.`;
    cachedCapabilities = {
      driver,
      osLevelIsolation: true,
      filesystemIsolated: true,
      pidIsolated: true,
      pidLimitEnforced: true,
      privilegeDropped: setprivAvailable,
      networkIsolated: true,
      resourceQuotasEnforced: true,
      details: modeDetail,
      dockerAvailable,
      podmanAvailable,
      linuxNamespacesAvailable,
      linuxNamespaceMaskProc,
      prlimitAvailable,
      setprivAvailable,
    };
  } else {
    cachedCapabilities = {
      driver: 'restricted-host',
      osLevelIsolation: false,
      filesystemIsolated: false,
      pidIsolated: false,
      pidLimitEnforced: false,
      privilegeDropped: false,
      networkIsolated: false,
      resourceQuotasEnforced: false,
      details:
        'Isolasi OS sandbox tidak tersedia (Docker, Podman, dan Linux namespace tidak aktif). Eksekusi proses tidak tepercaya diblokir secara fail-closed.',
      dockerAvailable,
      podmanAvailable,
      linuxNamespacesAvailable,
      linuxNamespaceMaskProc: false,
      prlimitAvailable,
      setprivAvailable,
    };
  }

  return cachedCapabilities;
}

/**
 * Tracks active child processes and process groups per project so timeouts, cancellations,
 * project deletions, and server shutdowns terminate all descendants cleanly without orphans.
 */
class ProcessLifecycleRegistry {
  private readonly activeByProject = new Map<string, Map<string, { info: TrackedProcessInfo; terminate: (reason?: string) => void }>>();

  register(info: TrackedProcessInfo, terminate: (reason?: string) => void): void {
    let projMap = this.activeByProject.get(info.projectId);
    if (!projMap) {
      projMap = new Map();
      this.activeByProject.set(info.projectId, projMap);
    }
    projMap.set(info.runId, { info, terminate });
  }

  unregister(projectId: string, runId: string): void {
    const projMap = this.activeByProject.get(projectId);
    if (!projMap) return;
    projMap.delete(runId);
    if (projMap.size === 0) {
      this.activeByProject.delete(projectId);
    }
  }

  listProjectProcesses(projectId: string): TrackedProcessInfo[] {
    const projMap = this.activeByProject.get(projectId);
    if (!projMap) return [];
    return Array.from(projMap.values()).map((entry) => entry.info);
  }

  listAllProcesses(): TrackedProcessInfo[] {
    const out: TrackedProcessInfo[] = [];
    for (const projMap of this.activeByProject.values()) {
      for (const entry of projMap.values()) {
        out.push(entry.info);
      }
    }
    return out;
  }

  terminateProject(projectId: string, reason = 'Dihentikan oleh pengguna'): number {
    const projMap = this.activeByProject.get(projectId);
    if (!projMap || projMap.size === 0) return 0;
    const entries = Array.from(projMap.values());
    for (const entry of entries) {
      try {
        entry.terminate(reason);
      } catch {
        // Best effort termination
      }
    }
    this.activeByProject.delete(projectId);
    return entries.length;
  }

  terminateAll(reason = 'Server shutdown'): number {
    let count = 0;
    for (const projectId of Array.from(this.activeByProject.keys())) {
      count += this.terminateProject(projectId, reason);
    }
    return count;
  }
}

export const processRegistry = new ProcessLifecycleRegistry();

const LOOPBACK_UP_COMMAND =
  '( ip link set lo up || ifconfig lo up || ' +
  "python3 -c \"import socket,fcntl,struct;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);" +
  "f=struct.unpack('16xH',fcntl.ioctl(s,0x8913,struct.pack('16sH22x',b'lo',0))[:18])[0];" +
  "fcntl.ioctl(s,0x8914,struct.pack('16sH22x',b'lo',f|1))\" ) >/dev/null 2>&1 || true";

function loopbackUpCommands(allowNetwork: boolean | undefined): string {
  return allowNetwork ? '' : LOOPBACK_UP_COMMAND;
}

/**
 * Terminates a detached process group (including all child and grandchild processes)
 * using SIGTERM followed by SIGKILL escalation, and removes any OCI container if applicable.
 */
export function terminateProcessTree(
  child: ChildProcess,
  options: { driver?: SandboxIsolationDriver; containerName?: string; graceMs?: number } = {}
): void {
  const { driver, containerName, graceMs = 1500 } = options;

  if ((driver === 'docker' || driver === 'podman') && containerName) {
    try {
      spawnSync(driver, ['rm', '-f', containerName], { timeout: 4000, stdio: 'ignore' });
    } catch {
      // Ignore
    }
  }

  const pid = child.pid;
  if (!pid) {
    return;
  }

  // Snapshot all descendants via /proc BEFORE signaling so detached grandchildren
  // (setsid / detached: true in a different PGID) are captured before the parent exits.
  const trackedDescendants = new Set<number>();
  const captureDescendants = () => {
    for (const p of inspectLinuxProcessTree(pid).pids) {
      if (p > 1 && p !== process.pid && p !== pid) {
        trackedDescendants.add(p);
      }
    }
  };
  captureDescendants();

  if (child.exitCode !== null || child.signalCode !== null) {
    // Parent already exited, still ensure any captured detached descendants are cleaned up
    for (const descPid of trackedDescendants) {
      try {
        process.kill(descPid, 'SIGKILL');
      } catch {
        // Already exited
      }
    }
    return;
  }

  const signalTree = (sig: NodeJS.Signals) => {
    captureDescendants();
    try {
      // Negative PID targets the entire detached process group on POSIX
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // Process already exited
      }
    }
    for (const descPid of trackedDescendants) {
      try {
        process.kill(descPid, sig);
      } catch {
        // Already exited
      }
    }
  };

  if (graceMs <= 0) {
    signalTree('SIGKILL');
    return;
  }

  signalTree('SIGTERM');

  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      signalTree('SIGKILL');
    } else if (trackedDescendants.size > 0) {
      for (const descPid of trackedDescendants) {
        try {
          process.kill(descPid, 'SIGKILL');
        } catch {
          // Already exited
        }
      }
    }
  }, graceMs);
  killTimer.unref();
}

/**
 * Stops all active sandbox processes and any matching OCI containers for a project
 * (used on idle preview sleep, user stop, or workspace cleanup without removing source files).
 */
export function stopProjectContainers(projectId: string): number {
  const killedCount = processRegistry.terminateProject(
    projectId,
    'Container/sandbox dihentikan (idle sleep atau stop pengguna).'
  );
  const caps = detectSandboxIsolation();
  if (caps.driver === 'docker' || caps.driver === 'podman') {
    try {
      const listed = spawnSync(
        caps.driver,
        ['ps', '-aq', '--filter', `label=carmen.project=${projectId}`],
        { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const ids = (listed.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length > 0) {
        spawnSync(caps.driver, ['rm', '-f', ...ids], { timeout: 4000, stdio: 'ignore' });
        return Math.max(killedCount, ids.length);
      }
    } catch {
      // Ignore container lookup cleanup errors
    }
  }
  return killedCount;
}

/**
 * Spawns a process inside the strongest verified OS-level isolation available on this host:
 * 1. Docker / Podman OCI container (when daemon is available)
 * 2. Linux kernel namespaces:
 *    - When host runs as root + setpriv is available: mount + PID + optional net namespace,
 *      ephemeral unprivileged UID/GID (--clear-groups --no-new-privs), kernel RLIMIT_NPROC/CPU/FSIZE/NOFILE,
 *      plus active /proc process-tree & RSS watchdog.
 *    - When host runs as non-root: user + mount + PID + optional net namespace + prlimit CPU/FSIZE/NOFILE
 *      + active /proc process-tree & RSS watchdog.
 *
 * Fail-closed: rejects execution if neither OCI containers nor Linux namespaces are available.
 * Arguments are passed strictly via argv (never string-interpolated into a shell).
 */
export function spawnIsolatedProcess(opts: IsolatedSpawnOptions): IsolatedSpawnHandle {
  const caps = detectSandboxIsolation();
  if (
    !caps.osLevelIsolation ||
    (caps.driver !== 'docker' && caps.driver !== 'podman' && caps.driver !== 'linux-namespace')
  ) {
    const err = new Error(
      'SANDBOX_ISOLATION_UNAVAILABLE: Isolasi OS sandbox (Docker, Podman, atau Linux namespace) tidak tersedia. Eksekusi perintah ditolak demi keamanan.'
    ) as Error & { code?: string };
    err.code = 'SANDBOX_ISOLATION_UNAVAILABLE';
    throw err;
  }

  const runId = crypto.randomBytes(6).toString('hex');
  const safeProject = opts.projectId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'proj';
  const limits = getSandboxResourceLimits();
  const cpuSeconds =
    opts.cpuLimitSeconds ?? Math.max(2, Math.ceil((opts.timeoutMs || 60_000) / 1000) + 2);
  const memoryLimitMb = opts.memoryLimitMb ?? limits.memoryLimitMb;
  const maxProcs = opts.maxProcs ?? getSandboxProcessLimit();
  const maxFileSizeBytes = opts.maxFileSizeBytes ?? 64 * 1024 * 1024;
  const maxOpenFiles = opts.maxOpenFiles ?? 256;

  let child: ChildProcess;
  let containerName: string | undefined;
  let sandboxUid: number | undefined;
  let jailDir: string | undefined;
  let envFilePath: string | undefined;
  let watchdogTimer: NodeJS.Timeout | undefined;
  let quotaExceededReason: SandboxQuotaExceededReason = null;
  let cleanedUp = false;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = undefined;
    }
    processRegistry.unregister(opts.projectId, runId);
    if (envFilePath) {
      try {
        fs.rmSync(envFilePath, { force: true });
      } catch {
        // Ignore
      }
      envFilePath = undefined;
    }
    if (jailDir) {
      try {
        fs.rmSync(jailDir, { recursive: true, force: true });
      } catch {
        // Ignore
      }
    }
  };

  try {
    if (caps.driver === 'docker' || caps.driver === 'podman') {
      containerName = `carmen-sbx-${safeProject}-${runId}`;
      const image = opts.containerImage || getDefaultSandboxImage();
      const { userSpec, uid, gid } = resolveNonRootContainerUser();
      sandboxUid = uid;
      if (opts.hostBridgeDir) {
        fs.mkdirSync(opts.hostBridgeDir, { recursive: true });
      }
      if (typeof process.getuid === 'function' && process.getuid() === 0 && typeof uid === 'number' && typeof gid === 'number') {
        chownDirectorySafe(opts.workspaceDir, uid, gid);
        if (opts.hostBridgeDir) {
          chownDirectorySafe(opts.hostBridgeDir, uid, gid);
        }
      } else {
        stripEscapingSymlinks(opts.workspaceDir);
        if (opts.hostBridgeDir) {
          stripEscapingSymlinks(opts.hostBridgeDir);
        }
      }

      // Serialize ONLY opts.env into a 0o600 --env-file so neither host process.env leaks into the container
      // nor sandbox secrets appear in container CLI argv (`ps` / `docker inspect`).
      const envFileLines: string[] = [];
      for (const [k, v] of Object.entries(opts.env)) {
        if (v === undefined) continue;
        if (!k || k.includes('=') || k.includes('\0') || k.includes('\r') || k.includes('\n')) continue;
        if (
          k === 'HOME' ||
          k === 'TMPDIR' ||
          k === 'TEMP' ||
          k === 'TMP' ||
          k === 'PATH' ||
          k === 'npm_config_cache'
        ) {
          continue;
        }
        const safeVal = String(v).replace(/[\0\r\n]/g, '');
        envFileLines.push(`${k}=${safeVal}`);
      }
      envFilePath = path.join(os.tmpdir(), `carmen-env-${safeProject}-${runId}.env`);
      fs.writeFileSync(envFilePath, `${envFileLines.join('\n')}${envFileLines.length > 0 ? '\n' : ''}`, {
        encoding: 'utf8',
        mode: 0o600,
      });

      const containerArgs = buildContainerRunArgs({
        containerName,
        projectId: opts.projectId,
        workspaceDir: opts.workspaceDir,
        image,
        bin: opts.bin,
        args: opts.args,
        env: opts.env,
        envFilePath,
        allowNetwork: opts.allowNetwork,
        readOnlyMounts: opts.readOnlyMounts,
        hostBridgeDir: opts.hostBridgeDir,
        cpuLimit: limits.cpuLimit,
        memoryLimitMb,
        maxProcs,
        tmpfsSizeMb: opts.tmpfsSizeMb ?? getSandboxTmpfsSizeMb(),
        stdinPipe: opts.stdinPipe,
        user: userSpec,
      });

      // Strict minimal allowlist for Docker/Podman host CLI only — never inherit full host process.env.
      const ALLOWED_CONTAINER_CLI_ENV = [
        'PATH',
        'HOME',
        'TMPDIR',
        'TEMP',
        'TMP',
        'USER',
        'LOGNAME',
        'DOCKER_HOST',
        'DOCKER_CONFIG',
        'DOCKER_CERT_PATH',
        'DOCKER_TLS_VERIFY',
        'DOCKER_CONTEXT',
        'CONTAINER_HOST',
        'XDG_RUNTIME_DIR',
        'PODMAN_USERNS',
        'PODMAN_IGNORE_CGROUPSV1_WARNING',
      ];
      const containerCliEnv: NodeJS.ProcessEnv = {};
      for (const key of ALLOWED_CONTAINER_CLI_ENV) {
        const hostVal = process.env[key];
        if (hostVal !== undefined) {
          containerCliEnv[key] = hostVal;
        }
      }
      if (!containerCliEnv.PATH) {
        containerCliEnv.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
      }

      child = spawn(caps.driver, containerArgs, {
        shell: false,
        detached: true,
        env: containerCliEnv,
        stdio: [opts.stdinPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } else {
      const tmpfsSizeMb = opts.tmpfsSizeMb ?? getSandboxTmpfsSizeMb();
      const hostTmpBase = fs.existsSync('/tmp') ? '/tmp' : path.resolve(os.tmpdir());
      const stageDir = fs.mkdtempSync(path.join(hostTmpBase, `carmen-stage-${safeProject}-`));
      jailDir = stageDir;

      const resolvedWorkspace = path.resolve(opts.workspaceDir);
      const resolvedDataDir = path.resolve(DATA_DIR);
      const resolvedSandboxDir = path.resolve(SANDBOX_DIR);
      const resolvedHostAppDir = path.resolve(process.cwd());
      const resolvedBridgeDir = opts.hostBridgeDir ? path.resolve(opts.hostBridgeDir) : null;
      const isUnderHostTmp = (p: string) => p === '/tmp' || p.startsWith('/tmp/');
      const coreSensitiveDirs = [resolvedDataDir, resolvedSandboxDir, resolvedHostAppDir];

      // Build list of sensitive host directories outside /tmp to overmount with empty read-only tmpfs.
      // Any sensitive host directory inside /tmp is automatically hidden when the private tmpfs moves onto /tmp.
      const rawMaskedCandidates = new Set<string>();
      const candidateMasks = [
        resolvedDataDir,
        resolvedSandboxDir,
        resolvedHostAppDir,
        ...(opts.additionalMaskedPaths || []).map((p) => path.resolve(p)),
      ];
      for (const maskPath of candidateMasks) {
        if (!maskPath || maskPath === '/' || maskPath === '/usr' || isUnderHostTmp(maskPath)) continue;
        // Never allow hostBridgeDir (e.g., via misconfigured TMPDIR) to disable masking of core sensitive host directories.
        const isCoreSensitive = coreSensitiveDirs.includes(maskPath);
        if (
          !isCoreSensitive &&
          resolvedBridgeDir &&
          !isUnderHostTmp(resolvedBridgeDir) &&
          (resolvedBridgeDir === maskPath || resolvedBridgeDir.startsWith(maskPath + path.sep))
        ) {
          continue;
        }
        if (fs.existsSync(maskPath)) {
          rawMaskedCandidates.add(maskPath);
        }
      }

      // Deduplicate nested paths (e.g. /app/data inside /app) so mounting the outer ancestor covers inner dirs
      // without failing ENOENT on already-hidden child mountpoints.
      const sortedCandidates = Array.from(rawMaskedCandidates).sort((a, b) => a.length - b.length);
      const pathsToMask: string[] = [];
      for (const candidate of sortedCandidates) {
        if (pathsToMask.some((parent) => candidate === parent || candidate.startsWith(parent + path.sep))) {
          continue;
        }
        pathsToMask.push(candidate);
      }

      // Ensure host canary files exist before spawn so the namespace setup script verifies masking & /tmp isolation.
      const canaryChecks: Array<{ dir: string; canaryPath: string }> = isUnderHostTmp(stageDir)
        ? [
            // After moving the private tmpfs onto /tmp, the host staging dir path must no longer exist inside /tmp.
            { dir: '/tmp', canaryPath: stageDir },
          ]
        : [];
      const dataCanaryPath = path.join(resolvedDataDir, '.carmen-mask-canary');
      if (rawMaskedCandidates.has(resolvedDataDir) || isUnderHostTmp(resolvedDataDir)) {
        try {
          if (!fs.existsSync(dataCanaryPath)) {
            fs.writeFileSync(dataCanaryPath, 'carmen-sandbox-mask-canary\n', { mode: 0o600 });
          }
          canaryChecks.push({ dir: resolvedDataDir, canaryPath: dataCanaryPath });
        } catch {
          // Fallback: check any existing entry inside resolvedDataDir
          try {
            const firstEntry = fs.readdirSync(resolvedDataDir)[0];
            if (firstEntry) {
              canaryChecks.push({ dir: resolvedDataDir, canaryPath: path.join(resolvedDataDir, firstEntry) });
            }
          } catch {
            // ignore unreadable dir
          }
        }
      }
      if (rawMaskedCandidates.has(resolvedHostAppDir)) {
        const hostPkgCanary = path.join(resolvedHostAppDir, 'package.json');
        if (fs.existsSync(hostPkgCanary)) {
          canaryChecks.push({ dir: resolvedHostAppDir, canaryPath: hostPkgCanary });
        }
      }

      const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

      // Bind-mount optional Unix socket bridge directory into the private tmpfs at its exact /tmp/... path
      // so backendRuntime's hostSockPath continues working without exposing any other host /tmp entries.
      const bridgeMountCommands: string[] = [];
      if (resolvedBridgeDir && resolvedBridgeDir.startsWith('/tmp/')) {
        const relBridge = path.relative('/tmp', resolvedBridgeDir);
        if (relBridge && !relBridge.startsWith('..') && !path.isAbsolute(relBridge)) {
          const stagedBridgeDir = path.join(stageDir, relBridge);
          bridgeMountCommands.push(
            `mkdir -p ${sq(stagedBridgeDir)}`,
            `mount -n --bind ${sq(resolvedBridgeDir)} ${sq(stagedBridgeDir)}`
          );
        }
      }

      // Strict masking (NO "|| true"): any failed mount aborts setupScript via `set -e`.
      const maskCommands = pathsToMask
        .map((p) => `mount -n -t tmpfs -o size=1m,ro tmpfs ${sq(p)}`)
        .join('\n');
      const canaryVerifyCommands = canaryChecks
        .map(
          ({ dir, canaryPath }) =>
            `if [ -e ${sq(canaryPath)} ]; then echo ${sq(`SANDBOX_MASK_VERIFICATION_FAILED: host path still visible (${dir})`)} >&2; exit 97; fi`
        )
        .join('\n');

      const privateWorkspaceDir = '/tmp/workspace';
      const privateHomeDir = '/tmp/home';
      const privateNpmCacheDir = '/tmp/home/npm-cache';

      const childEnv: NodeJS.ProcessEnv = {
        ...opts.env,
        HOME: privateHomeDir,
        PWD: privateWorkspaceDir,
        TMPDIR: privateHomeDir,
        TEMP: privateHomeDir,
        TMP: privateHomeDir,
        npm_config_cache: privateNpmCacheDir,
      };

      const stdioConfig: ['pipe' | 'ignore', 'pipe', 'pipe'] = [opts.stdinPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'];

      const readOnlyMountCommands: string[] = [];
      const caMounts = (opts.readOnlyMounts || []).filter((m) => {
        if (!isValidReadOnlyMount(m)) return false;
        const target = m.containerPath.trim();
        if (!target.startsWith('/tmp/.carmen-ca/')) return false;
        const rel = target.slice('/tmp/.carmen-ca/'.length);
        return Boolean(rel && !rel.includes('/') && !rel.includes('\\') && rel !== '.' && rel !== '..');
      });
      if (caMounts.length > 0) {
        const caStageDir = path.join(stageDir, '.carmen-ca');
        readOnlyMountCommands.push(
          `mkdir -p ${sq(caStageDir)}`,
          `mount -n -t tmpfs -o size=1m,nosuid,nodev,noexec tmpfs ${sq(caStageDir)}`
        );
        for (const m of caMounts) {
          const base = m.containerPath.trim().slice('/tmp/.carmen-ca/'.length);
          const dest = path.join(caStageDir, base);
          readOnlyMountCommands.push(
            `cp ${sq(path.resolve(m.hostPath))} ${sq(dest)}`,
            `chmod 0444 ${sq(dest)}`
          );
        }
        readOnlyMountCommands.push(`mount -n -o remount,ro,bind,nosuid,nodev,noexec ${sq(caStageDir)}`);
      }

      const buildPrivateTmpMountCommands = (ownerUid?: number): string[] => [
        'mount -n --make-rprivate /',
        `mount -n -t tmpfs -o size=${tmpfsSizeMb}m,mode=1777,nosuid,nodev tmpfs ${sq(stageDir)}`,
        `mkdir -p ${sq(path.join(stageDir, 'workspace'))} ${sq(path.join(stageDir, 'home', 'npm-cache'))}`,
        ...(typeof ownerUid === 'number'
          ? [`chown -R ${ownerUid}:${ownerUid} ${sq(path.join(stageDir, 'home'))}`]
          : []),
        `mount -n --bind ${sq(resolvedWorkspace)} ${sq(path.join(stageDir, 'workspace'))}`,
        ...readOnlyMountCommands,
        ...bridgeMountCommands,
        `mount -n --move ${sq(stageDir)} /tmp`,
      ];

      if (caps.setprivAvailable) {
        // Ephemeral unprivileged UID/GID in range 60000..64999 (decoupled from host UID 0, appuser 1000, nobody 65534
        // and unused by any currently active project sandbox) so Linux kernel RLIMIT_NPROC and POSIX permissions strictly isolate each run.
        const usedUids = new Set(
          processRegistry
            .listAllProcesses()
            .map((p) => p.sandboxUid)
            .filter((u): u is number => typeof u === 'number')
        );
        let candidateUid = 60000 + crypto.randomInt(0, 5000);
        for (let attempt = 0; attempt < 25 && usedUids.has(candidateUid); attempt += 1) {
          candidateUid = 60000 + crypto.randomInt(0, 5000);
        }
        sandboxUid = candidateUid;
        chownDirectorySafe(resolvedWorkspace, sandboxUid, sandboxUid);
        if (resolvedBridgeDir) {
          fs.mkdirSync(resolvedBridgeDir, { recursive: true });
          fs.chmodSync(resolvedBridgeDir, 0o700);
          chownDirectorySafe(resolvedBridgeDir, sandboxUid, sandboxUid);
        }

        const unshareFlags = opts.allowNetwork
          ? ['-mpf', '--mount-proc', '--kill-child']
          : ['-mnpf', '--mount-proc', '--kill-child'];

        const setupScript = [
          'set -e',
          ...buildPrivateTmpMountCommands(sandboxUid),
          maskCommands,
          canaryVerifyCommands,
          loopbackUpCommands(opts.allowNetwork),
          `cd ${sq(privateWorkspaceDir)}`,
          `prlimit --pid=$$ --nproc=${maxProcs} --cpu=${cpuSeconds} --fsize=${maxFileSizeBytes} --nofile=${maxOpenFiles}`,
          `exec setpriv --reuid=${sandboxUid} --regid=${sandboxUid} --clear-groups --no-new-privs -- "$@"`,
        ]
          .filter(Boolean)
          .join('\n');

        child = spawn('unshare', [...unshareFlags, 'bash', '-c', setupScript, '--', opts.bin, ...opts.args], {
          cwd: jailDir,
          env: childEnv,
          shell: false,
          detached: true,
          stdio: stdioConfig,
        });
      } else {
        // Unprivileged user-namespace fallback (when server itself runs as non-root)
        stripEscapingSymlinks(resolvedWorkspace);
        if (resolvedBridgeDir) {
          fs.mkdirSync(resolvedBridgeDir, { recursive: true });
          stripEscapingSymlinks(resolvedBridgeDir);
        }
        const procMaskCommands = caps.linuxNamespaceMaskProc
          ? [
              'self_pid=""',
              'while IFS= read -r _line; do case "$_line" in Pid:*) self_pid=${_line#Pid:}; self_pid=${self_pid#"${self_pid%%[! \t]*}"}; break ;; esac; done < /proc/self/status',
              'for p in /proc/[0-9]*; do bn=${p#/proc/}; if [ "$bn" != "$self_pid" ] && [ -d "$p" ]; then mount -n -t tmpfs -o size=64k,mode=000,nosuid,nodev,noexec tmpfs "$p" 2>/dev/null || true; fi; done',
              "if [ -e /proc/1/cmdline ]; then echo 'SANDBOX_MASK_VERIFICATION_FAILED: /proc/1 still exposed' >&2; exit 97; fi",
            ]
          : [];
        const execLine =
          'exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs -- "$@"';
        const setupScript = [
          'set -e',
          ...buildPrivateTmpMountCommands(),
          maskCommands,
          ...procMaskCommands,
          canaryVerifyCommands,
          loopbackUpCommands(opts.allowNetwork),
          `cd ${sq(privateWorkspaceDir)}`,
          execLine,
        ]
          .filter(Boolean)
          .join('\n');

        const unshareFlags = caps.linuxNamespaceMaskProc
          ? (opts.allowNetwork ? ['-Urm', '-pf', '--kill-child'] : ['-Urnm', '-pf', '--kill-child'])
          : (opts.allowNetwork
              ? ['-Urm', '-pf', '--mount-proc', '--kill-child']
              : ['-Urnm', '-pf', '--mount-proc', '--kill-child']);

      if (caps.prlimitAvailable) {
        const prlimitArgs = [
          `--cpu=${cpuSeconds}`,
          `--fsize=${maxFileSizeBytes}`,
          `--nofile=${maxOpenFiles}`,
          'unshare',
          ...unshareFlags,
          'bash',
          '-c',
          setupScript,
          '--',
          opts.bin,
          ...opts.args,
        ];
        child = spawn('prlimit', prlimitArgs, {
          cwd: jailDir,
          env: childEnv,
          shell: false,
          detached: true,
          stdio: stdioConfig,
        });
      } else {
        const unshareArgs = [
          ...unshareFlags,
          'bash',
          '-c',
          setupScript,
          '--',
          opts.bin,
          ...opts.args,
        ];
        child = spawn('unshare', unshareArgs, {
          cwd: jailDir,
          env: childEnv,
          shell: false,
          detached: true,
          stdio: stdioConfig,
        });
      }
    }
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  const terminate = (_reason?: string) => {
    terminateProcessTree(child, { driver: caps.driver, containerName });
  };

  if (child.pid) {
    processRegistry.register(
      {
        runId,
        projectId: opts.projectId,
        pid: child.pid,
        pgid: child.pid,
        command: opts.label || `${opts.bin} ${opts.args.join(' ')}`.trim(),
        driver: caps.driver,
        containerName,
        sandboxUid,
        startedAt: Date.now(),
        timeoutMs: opts.timeoutMs,
      },
      terminate
    );

    // Active /proc process-tree & RSS watchdog for Linux namespaces and host fallback
    // (defense-in-depth on top of kernel RLIMIT_NPROC and essential when running non-root).
    if (process.platform === 'linux' && caps.driver !== 'docker' && caps.driver !== 'podman') {
      const rootPid = child.pid;
      const rssCapKb = memoryLimitMb * 1024;
      // Account for 1 wrapper PID (unshare) + maxProcs processes
      const procCap = maxProcs + 2;
      watchdogTimer = setInterval(() => {
        if (child.exitCode !== null || child.signalCode !== null) {
          if (watchdogTimer) clearInterval(watchdogTimer);
          return;
        }
        const { processCount, totalRssKb } = inspectLinuxProcessTree(rootPid);
        if (processCount > procCap) {
          quotaExceededReason = 'process-limit';
          terminateProcessTree(child, { driver: caps.driver, containerName, graceMs: 0 });
        } else if (totalRssKb > rssCapKb) {
          quotaExceededReason = 'memory-limit';
          terminateProcessTree(child, { driver: caps.driver, containerName, graceMs: 0 });
        }
      }, 75);
      watchdogTimer.unref();
    }
  }

  child.once('close', cleanup);
  child.once('error', cleanup);

  return {
    child,
    runId,
    driver: caps.driver,
    containerName,
    sandboxUid,
    cleanup,
    terminate,
    getQuotaExceededReason: () => quotaExceededReason,
  };
}
