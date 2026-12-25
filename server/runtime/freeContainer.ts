import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FreeSandboxStatusInfo } from '../../src/types';
import { scrubSecrets } from '../security';
import {
  parseFreeSandboxNetworkAllowlist,
  resolveContainerEgressBindHost,
  startDomainAllowlistProxy,
  type RegistryEgressProxyHandle,
} from './egressProxy';
import {
  evaluateHostSandboxStaticConfig,
  hostSandboxManager,
} from './hostSandbox';
import {
  detectSandboxIsolation,
  ensureContainerImageReadyAsync,
  getSandboxProcessLimit,
  getSandboxTmpfsSizeMb,
  stripEscapingSymlinks,
  chownDirectorySafe,
  type SandboxIsolationCapabilities,
} from './isolation';
import { PersistentBashSession } from './persistentShell';

export const DEFAULT_FREE_CONTAINER_IMAGE = 'node:22-bookworm-slim';
export const DEFAULT_FREE_CONTAINER_CPU_LIMIT = 2;
export const DEFAULT_FREE_CONTAINER_MEMORY_MB = 2048;
export const DEFAULT_FREE_CONTAINER_DISK_LIMIT = '5g';
export const DEFAULT_FREE_CONTAINER_IDLE_MINUTES = 30;
const IDLE_SWEEP_INTERVAL_MS = 60_000;

export interface ResolvedFreeSandboxConfig extends FreeSandboxStatusInfo {
  idleTimeoutMs: number;
}

export type FreeContainerNetworkMode = 'none' | 'allowlist' | 'full';

export interface FreeContainerExecResult {
  ok: boolean;
  output: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  killed: boolean;
  oomKilled: boolean;
  containerId: string;
  containerName: string;
  networkMode: FreeContainerNetworkMode;
  driver: 'docker' | 'podman';
}

interface ActiveFreeContainer {
  projectId: string;
  driver: 'docker' | 'podman';
  containerName: string;
  containerId: string;
  image: string;
  workspaceDir: string;
  networkMode: FreeContainerNetworkMode;
  allowlistKey: string;
  internalNetworkName?: string;
  proxyHandle?: RegistryEgressProxyHandle;
  proxyUrl?: string;
  proxyPassword?: string;
  cpuLimit: number;
  memoryLimitMb: number;
  diskLimit: string;
  hasBash: boolean;
  shell?: PersistentBashSession;
  createdAt: number;
  lastActivityAt: number;
  lastEnv: NodeJS.ProcessEnv;
}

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

function buildMinimalCliEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_CONTAINER_CLI_ENV) {
    const val = process.env[key];
    if (val !== undefined) out[key] = val;
  }
  if (!out.PATH) {
    out.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  }
  return out;
}

function parseCpuLimit(raw?: string): number {
  const n = Number(String(raw || '').trim());
  if (!Number.isFinite(n) || n < 0.25 || n > 32) return DEFAULT_FREE_CONTAINER_CPU_LIMIT;
  return n;
}

export function parseMemoryLimitMb(raw?: string): number {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return DEFAULT_FREE_CONTAINER_MEMORY_MB;
  const m = /^(\d+(?:\.\d+)?)\s*(g|gb|m|mb)?$/.exec(s);
  if (!m) return DEFAULT_FREE_CONTAINER_MEMORY_MB;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_FREE_CONTAINER_MEMORY_MB;
  const unit = m[2] || 'm';
  const mb = unit.startsWith('g') ? Math.round(num * 1024) : Math.round(num);
  return Math.max(64, Math.min(65_536, mb));
}

function parseDiskLimit(raw?: string): string {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return DEFAULT_FREE_CONTAINER_DISK_LIMIT;
  if (/^\d+(?:\.\d+)?[kmg]$/.test(s)) return s;
  return DEFAULT_FREE_CONTAINER_DISK_LIMIT;
}

function parseIdleMinutes(raw?: string): number {
  const n = Number(String(raw || '').trim());
  if (!Number.isFinite(n) || n < 1 || n > 1440) return DEFAULT_FREE_CONTAINER_IDLE_MINUTES;
  return Math.floor(n);
}

function resolveNonRootUserSpec(): { userSpec: string; uid: number; gid: number } {
  const hostUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const hostGid = typeof process.getgid === 'function' ? process.getgid() : 1000;
  const uid = hostUid > 0 ? hostUid : 1000;
  const gid = hostGid > 0 ? hostGid : uid;
  return { userSpec: `${uid}:${gid}`, uid, gid };
}

export function resolveFreeSandboxConfig(
  env: NodeJS.ProcessEnv = process.env,
  caps: SandboxIsolationCapabilities = detectSandboxIsolation()
): ResolvedFreeSandboxConfig {
  const requested = (env.CARMEN_SANDBOX_FREE || '').trim().toLowerCase();
  const offlineOnly = env.CARMEN_SANDBOX_OFFLINE_ONLY === '1';
  const networkAllowlist = parseFreeSandboxNetworkAllowlist(env.CARMEN_SANDBOX_FREE_NETWORK);
  const cpuLimit = parseCpuLimit(env.CARMEN_SANDBOX_CONTAINER_CPU_LIMIT);
  const memoryLimitMb = parseMemoryLimitMb(env.CARMEN_SANDBOX_CONTAINER_MEM_LIMIT);
  const diskLimit = parseDiskLimit(env.CARMEN_SANDBOX_CONTAINER_DISK_LIMIT);
  const idleMinutes = parseIdleMinutes(env.CARMEN_SANDBOX_CONTAINER_IDLE_MINUTES);
  const rawIdleMs = Number(String(env.CARMEN_SANDBOX_CONTAINER_IDLE_MS || '').trim());
  const idleTimeoutMs = Number.isFinite(rawIdleMs) && rawIdleMs >= 200 ? Math.floor(rawIdleMs) : idleMinutes * 60_000;
  const image = (env.CARMEN_SANDBOX_IMAGE || '').trim() || DEFAULT_FREE_CONTAINER_IMAGE;

  const limits = { cpuLimit, memoryLimitMb, diskLimit, idleMinutes, idleTimeoutMs };

  if (requested === '1') {
    if (caps.osLevelIsolation && (caps.driver === 'docker' || caps.driver === 'podman')) {
      return {
        mode: 'container',
        requested,
        active: true,
        offlineOnly,
        networkAllowlist,
        image,
        reason: null,
        limits,
        idleTimeoutMs,
      };
    }
    return {
      mode: 'normal',
      requested,
      active: false,
      offlineOnly,
      networkAllowlist,
      image,
      reason:
        'CARMEN_SANDBOX_FREE=1 diabaikan karena isolasi Docker/Podman tidak tersedia; tetap menggunakan sandbox normal (tidak jatuh ke mode host).',
      limits,
      idleTimeoutMs,
    };
  }

  if (requested === 'host') {
    const staticCheck = evaluateHostSandboxStaticConfig(env);
    if (staticCheck.eligible) {
      return {
        mode: 'host',
        requested,
        active: true,
        offlineOnly,
        networkAllowlist: [],
        image,
        reason: null,
        limits,
        idleTimeoutMs,
      };
    }
    return {
      mode: 'normal',
      requested,
      active: false,
      offlineOnly,
      networkAllowlist: [],
      image,
      reason: staticCheck.reason,
      limits,
      idleTimeoutMs,
    };
  }

  return {
    mode: 'normal',
    requested,
    active: false,
    offlineOnly,
    networkAllowlist,
    image,
    reason: null,
    limits,
    idleTimeoutMs,
  };
}

export async function resolveEffectiveFreeSandboxStatusAsync(
  env: NodeJS.ProcessEnv = process.env,
  caps: SandboxIsolationCapabilities = detectSandboxIsolation(),
  options: {
    trigger?: 'startup' | 'command' | 'user_created' | 'status';
    countUsersOverride?: () => Promise<number>;
    bashAvailableOverride?: boolean;
    logger?: (msg: string) => void;
  } = {}
): Promise<ResolvedFreeSandboxConfig> {
  const base = resolveFreeSandboxConfig(env, caps);
  if (base.requested !== 'host') {
    return base;
  }
  const gate = await hostSandboxManager.enforceHostModeUserGateAsync({
    env,
    trigger: options.trigger ?? 'status',
    countUsersOverride: options.countUsersOverride,
    bashAvailableOverride: options.bashAvailableOverride,
    logger: options.logger,
  });
  if (gate.allowed) {
    return {
      ...base,
      mode: 'host',
      active: true,
      reason: null,
    };
  }
  return {
    ...base,
    mode: 'normal',
    active: false,
    reason: gate.reason,
  };
}

export function resolveEffectiveFreeNetworkMode(
  config: Pick<ResolvedFreeSandboxConfig, 'offlineOnly' | 'networkAllowlist'>,
  projectNetworkEnabled: boolean
): FreeContainerNetworkMode {
  if (config.offlineOnly || !projectNetworkEnabled) {
    return 'none';
  }
  if (config.networkAllowlist.length > 0) {
    return 'allowlist';
  }
  return 'full';
}

function writeTempEnvFile(prefix: string, env: NodeJS.ProcessEnv): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (!k || k.includes('=') || k.includes('\0') || k.includes('\r') || k.includes('\n')) continue;
    if (k === 'HOME' || k === 'TMPDIR' || k === 'TEMP' || k === 'TMP' || k === 'PATH' || k === 'npm_config_cache') {
      continue;
    }
    lines.push(`${k}=${String(v).replace(/[\0\r\n]/g, '')}`);
  }
  const filePath = path.join(os.tmpdir(), `carmen-free-env-${prefix}-${crypto.randomBytes(6).toString('hex')}.env`);
  fs.writeFileSync(filePath, `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`, { encoding: 'utf8', mode: 0o600 });
  return filePath;
}

function runCliSync(
  driver: 'docker' | 'podman',
  args: string[],
  timeoutMs = 15_000
): { ok: boolean; stdout: string; stderr: string; status: number } {
  const res = spawnSync(driver, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: buildMinimalCliEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: res.status === 0,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
    status: res.status ?? -1,
  };
}

function readOomKillCount(driver: 'docker' | 'podman', containerName: string): number {
  const res = runCliSync(
    driver,
    ['exec', containerName, 'sh', '-c', 'cat /sys/fs/cgroup/memory.events 2>/dev/null || true'],
    3_000
  );
  if (!res.ok || !res.stdout) return 0;
  const m = /\boom_kill\s+(\d+)/.exec(res.stdout);
  return m ? Number(m[1]) : 0;
}

function inspectContainerOomKilled(driver: 'docker' | 'podman', containerName: string): boolean {
  const res = runCliSync(driver, ['inspect', '-f', '{{.State.OOMKilled}}', containerName], 3_000);
  return res.ok && res.stdout.trim() === 'true';
}

function isContainerRunning(driver: 'docker' | 'podman', containerName: string): boolean {
  const res = runCliSync(driver, ['inspect', '-f', '{{.State.Running}}', containerName], 3_000);
  return res.ok && res.stdout.trim() === 'true';
}

function parseAllowlistKey(allowlist: string[]): string {
  return [...allowlist].sort().join(',');
}

/**
 * Manages long-lived per-project OCI containers for Stage 4A free container mode.
 * Security relies on 4 containment layers rather than command-text denylists:
 * 1. Network boundary (none / domain-allowlist proxy on --internal network / full bridge)
 * 2. Filesystem boundary (workspace-only bind mount, read-only rootfs, cap-drop=ALL)
 * 3. Resource boundary (CPU, memory + OOM kill detection, disk quota, PID limit)
 * 4. Periodic idle reset (automatic container teardown and clean recreation)
 */
export class FreeContainerManager {
  private readonly containers = new Map<string, ActiveFreeContainer>();
  private readonly lifecycleLocks = new Map<string, Promise<unknown>>();
  private sweeperTimer: NodeJS.Timeout | null = null;
  private warnedStorageOpt = false;
  private warnedFallbackNormal = false;

  constructor() {
    this.ensureSweeperRunning();
  }

  private ensureSweeperRunning(): void {
    if (this.sweeperTimer) return;
    this.sweeperTimer = setInterval(() => {
      void this.sweepIdleContainersAsync().catch(() => {});
    }, IDLE_SWEEP_INTERVAL_MS);
    this.sweeperTimer.unref();
  }

  private async withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleLocks.get(projectId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.lifecycleLocks.set(projectId, next);
    try {
      return await next;
    } finally {
      if (this.lifecycleLocks.get(projectId) === next) {
        this.lifecycleLocks.delete(projectId);
      }
    }
  }

  warnFallbackOnce(reason: string): void {
    if (this.warnedFallbackNormal) return;
    this.warnedFallbackNormal = true;
    console.warn(`[sandbox] ${reason}`);
  }

  getActiveContainerInfo(projectId: string): {
    containerId: string;
    containerName: string;
    networkMode: FreeContainerNetworkMode;
    image: string;
    lastActivityAt: number;
  } | null {
    const rec = this.containers.get(projectId);
    if (!rec) return null;
    return {
      containerId: rec.containerId,
      containerName: rec.containerName,
      networkMode: rec.networkMode,
      image: rec.image,
      lastActivityAt: rec.lastActivityAt,
    };
  }

  private async destroyContainerRecord(rec: ActiveFreeContainer): Promise<void> {
    if (rec.shell) {
      rec.shell.destroy();
      rec.shell = undefined;
    }
    runCliSync(rec.driver, ['rm', '-f', rec.containerName], 8_000);
    if (rec.proxyHandle) {
      await rec.proxyHandle.close().catch(() => {});
    }
    if (rec.internalNetworkName) {
      runCliSync(rec.driver, ['network', 'rm', rec.internalNetworkName], 5_000);
    }
  }

  stopActiveCommand(projectId: string): boolean {
    const rec = this.containers.get(projectId);
    if (!rec?.shell) return false;
    const stopped = rec.shell.stopActiveCommand();
    rec.shell = undefined;
    return stopped;
  }

  isSessionBusy(projectId: string): boolean {
    const rec = this.containers.get(projectId);
    return Boolean(rec?.shell && rec.shell.isBusy());
  }

  async resetProjectSessionAsync(projectId: string): Promise<boolean> {
    return this.stopProjectContainerAsync(projectId);
  }

  async stopProjectContainerAsync(projectId: string): Promise<boolean> {
    return this.withProjectLock(projectId, async () => {
      const rec = this.containers.get(projectId);
      if (!rec) return false;
      this.containers.delete(projectId);
      await this.destroyContainerRecord(rec);
      return true;
    });
  }

  async stopAllContainersAsync(): Promise<void> {
    const ids = Array.from(this.containers.keys());
    await Promise.all(ids.map((id) => this.stopProjectContainerAsync(id)));
  }

  async sweepIdleContainersAsync(nowMs = Date.now(), env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
    const cfg = resolveFreeSandboxConfig(env);
    const removed: string[] = [];
    for (const [projectId, rec] of Array.from(this.containers.entries())) {
      if (!rec.shell?.isBusy() && nowMs - rec.lastActivityAt >= cfg.idleTimeoutMs) {
        const stopped = await this.stopProjectContainerAsync(projectId);
        if (stopped) removed.push(projectId);
      }
    }
    return removed;
  }

  private async ensureContainerLocked(opts: {
    projectId: string;
    workspaceDir: string;
    projectNetworkEnabled: boolean;
    env: NodeJS.ProcessEnv;
    config: ResolvedFreeSandboxConfig;
    driver: 'docker' | 'podman';
    onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  }): Promise<ActiveFreeContainer> {
    const { projectId, workspaceDir, projectNetworkEnabled, env, config, driver, onLog } = opts;
    const resolvedWorkspace = path.resolve(workspaceDir);
    const networkMode = resolveEffectiveFreeNetworkMode(config, projectNetworkEnabled);
    const allowlistKey = networkMode === 'allowlist' ? parseAllowlistKey(config.networkAllowlist) : '';

    const existing = this.containers.get(projectId);
    if (existing) {
      const configMatches =
        existing.driver === driver &&
        existing.image === config.image &&
        existing.workspaceDir === resolvedWorkspace &&
        existing.networkMode === networkMode &&
        existing.allowlistKey === allowlistKey &&
        existing.cpuLimit === config.limits.cpuLimit &&
        existing.memoryLimitMb === config.limits.memoryLimitMb &&
        existing.diskLimit === config.limits.diskLimit;

      if (configMatches && isContainerRunning(driver, existing.containerName)) {
        existing.lastActivityAt = Date.now();
        existing.lastEnv = env;
        return existing;
      }
      this.containers.delete(projectId);
      await this.destroyContainerRecord(existing);
    }

    const imageReady = await ensureContainerImageReadyAsync({
      driver,
      image: config.image,
      onPulling: (img) => onLog?.('info', `Menyiapkan kontainer bebas (mengunduh image ${img})...`),
    });
    if (!imageReady.ready) {
      throw new Error(
        imageReady.error || `SANDBOX_IMAGE_PULL_FAILED: Image "${config.image}" tidak siap (${driver}).`
      );
    }

    const safeProject = projectId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'proj';
    const rand = crypto.randomBytes(4).toString('hex');
    const containerName = `carmen-free-${safeProject}-${rand}`;
    const { userSpec, uid, gid } = resolveNonRootUserSpec();
    const tmpfsSizeMb = getSandboxTmpfsSizeMb(env, false);
    const maxProcs = getSandboxProcessLimit(env);

    fs.mkdirSync(resolvedWorkspace, { recursive: true });
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      chownDirectorySafe(resolvedWorkspace, uid, gid);
    } else {
      stripEscapingSymlinks(resolvedWorkspace);
    }

    let internalNetworkName: string | undefined;
    let proxyHandle: RegistryEgressProxyHandle | undefined;
    let proxyPassword: string | undefined;
    const containerEnv: NodeJS.ProcessEnv = { ...env };
    let networkArg = 'none';

    if (networkMode === 'full') {
      networkArg = 'bridge';
    } else if (networkMode === 'allowlist') {
      const netName = `carmen-free-int-${safeProject}-${rand}`;
      const netCreate = runCliSync(
        driver,
        ['network', 'create', '--internal', '--label', `carmen.project=${projectId}`, '--label', 'carmen.mode=free', netName],
        10_000
      );
      if (!netCreate.ok) {
        throw new Error(`Gagal membuat jaringan internal kontainer bebas: ${netCreate.stderr || netCreate.stdout}`);
      }
      internalNetworkName = netName;
      networkArg = netName;

      const gwInspect = runCliSync(
        driver,
        ['network', 'inspect', '-f', '{{range .IPAM.Config}}{{.Gateway}}{{end}}', netName],
        5_000
      );
      const bindHost = (gwInspect.ok && gwInspect.stdout.trim()) || resolveContainerEgressBindHost(driver);
      try {
        proxyHandle = await startDomainAllowlistProxy({
          allowedDomains: config.networkAllowlist,
          bindHost,
          advertisedHost: bindHost,
          requireProxyAuth: true,
        });
      } catch (err) {
        runCliSync(driver, ['network', 'rm', netName], 5_000);
        throw err;
      }
      try {
        proxyPassword = new URL(proxyHandle.url).password || undefined;
      } catch {
        // ignore
      }
      containerEnv.HTTP_PROXY = proxyHandle.url;
      containerEnv.HTTPS_PROXY = proxyHandle.url;
      containerEnv.http_proxy = proxyHandle.url;
      containerEnv.https_proxy = proxyHandle.url;
      containerEnv.NO_PROXY = 'localhost,127.0.0.1';
      containerEnv.no_proxy = 'localhost,127.0.0.1';
      containerEnv.NODE_USE_ENV_PROXY = '1';
    }

    const envFilePath = writeTempEnvFile(safeProject, containerEnv);
    const runWithDiskOpt = (includeDiskOpt: boolean) => {
      const args: string[] = [
        'run',
        '-d',
        '--init',
        '--name',
        containerName,
        '--label',
        `carmen.project=${projectId}`,
        '--label',
        'carmen.mode=free',
        '--user',
        userSpec,
        '--network',
        networkArg,
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges:true',
        `--pids-limit=${maxProcs}`,
        `--memory=${config.limits.memoryLimitMb}m`,
        `--memory-swap=${config.limits.memoryLimitMb}m`,
        `--cpus=${config.limits.cpuLimit}`,
        ...(includeDiskOpt ? ['--storage-opt', `size=${config.limits.diskLimit}`] : []),
        '--tmpfs',
        `/tmp:rw,nosuid,uid=${uid},gid=${gid},size=${tmpfsSizeMb}m`,
        '-v',
        `${resolvedWorkspace}:/workspace:rw`,
        '-w',
        '/workspace',
        '--env-file',
        envFilePath,
        '-e',
        'HOME=/tmp',
        '-e',
        'TMPDIR=/tmp',
        '-e',
        'npm_config_cache=/tmp/.npm',
        config.image,
        'sleep',
        'infinity',
      ];
      return runCliSync(driver, args, 30_000);
    };

    try {
      let createRes = runWithDiskOpt(true);
      if (
        !createRes.ok &&
        /storage-opt|quota|not supported|requires overlay2/i.test(`${createRes.stderr}\n${createRes.stdout}`)
      ) {
        if (!this.warnedStorageOpt) {
          this.warnedStorageOpt = true;
          const warnMsg = `Driver penyimpanan ${driver} tidak mendukung --storage-opt size=${config.limits.diskLimit}; melanjutkan tanpa kuota disk tingkat driver.`;
          console.warn(`[sandbox] ${warnMsg}`);
          onLog?.('warn', warnMsg);
        }
        runCliSync(driver, ['rm', '-f', containerName], 5_000);
        createRes = runWithDiskOpt(false);
      }
      if (!createRes.ok) {
        throw new Error(`Gagal menjalankan kontainer bebas (${driver}): ${createRes.stderr || createRes.stdout}`);
      }
      const containerId = createRes.stdout.trim();
      const bashProbe = runCliSync(driver, ['exec', containerName, 'test', '-x', '/bin/bash'], 3_000);
      const now = Date.now();
      const rec: ActiveFreeContainer = {
        projectId,
        driver,
        containerName,
        containerId,
        image: config.image,
        workspaceDir: resolvedWorkspace,
        networkMode,
        allowlistKey,
        internalNetworkName,
        proxyHandle,
        proxyUrl: proxyHandle?.url,
        proxyPassword,
        cpuLimit: config.limits.cpuLimit,
        memoryLimitMb: config.limits.memoryLimitMb,
        diskLimit: config.limits.diskLimit,
        hasBash: bashProbe.ok,
        createdAt: now,
        lastActivityAt: now,
        lastEnv: env,
      };
      this.containers.set(projectId, rec);
      return rec;
    } catch (err) {
      if (proxyHandle) await proxyHandle.close().catch(() => {});
      if (internalNetworkName) runCliSync(driver, ['network', 'rm', internalNetworkName], 5_000);
      throw err;
    } finally {
      try {
        fs.rmSync(envFilePath, { force: true });
      } catch {
        // ignore
      }
    }
  }

  /**
   * Immediately recreates a running project container with the new network toggle setting
   * so toggling "Akses Jaringan" takes effect right away without waiting for the next session.
   */
  async reconfigureProjectNetworkAsync(
    projectId: string,
    projectNetworkEnabled: boolean,
    env: NodeJS.ProcessEnv = process.env
  ): Promise<{ restarted: boolean; networkMode: FreeContainerNetworkMode | null; containerId: string | null }> {
    return this.withProjectLock(projectId, async () => {
      const existing = this.containers.get(projectId);
      if (!existing) {
        return { restarted: false, networkMode: null, containerId: null };
      }
      const cfg = resolveFreeSandboxConfig(env);
      if (!cfg.active || cfg.mode !== 'container') {
        this.containers.delete(projectId);
        await this.destroyContainerRecord(existing);
        return { restarted: true, networkMode: null, containerId: null };
      }
      const driver = existing.driver;
      const wsDir = existing.workspaceDir;
      const lastEnv = existing.lastEnv;
      this.containers.delete(projectId);
      await this.destroyContainerRecord(existing);
      const next = await this.ensureContainerLocked({
        projectId,
        workspaceDir: wsDir,
        projectNetworkEnabled,
        env: lastEnv,
        config: cfg,
        driver,
      });
      return { restarted: true, networkMode: next.networkMode, containerId: next.containerId };
    });
  }

  async execCommandAsync(opts: {
    projectId: string;
    cmd: string;
    workspaceDir: string;
    projectNetworkEnabled: boolean;
    env: NodeJS.ProcessEnv;
    secretValues?: string[];
    timeoutMs: number;
    signal?: AbortSignal;
    onChunk?: (stream: 'stdout' | 'stderr', text: string) => void;
    beforeRun?: () => void;
    envOverride?: NodeJS.ProcessEnv;
    onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  }): Promise<FreeContainerExecResult> {
    const cfg = resolveFreeSandboxConfig(opts.envOverride ?? process.env);
    const caps = detectSandboxIsolation();
    if (!cfg.active || cfg.mode !== 'container' || (caps.driver !== 'docker' && caps.driver !== 'podman')) {
      throw new Error(cfg.reason || 'Mode kontainer bebas tidak aktif.');
    }
    const driver = caps.driver;

    const rec = await this.withProjectLock(opts.projectId, () =>
      this.ensureContainerLocked({
        projectId: opts.projectId,
        workspaceDir: opts.workspaceDir,
        projectNetworkEnabled: opts.projectNetworkEnabled,
        env: opts.env,
        config: cfg,
        driver,
        onLog: opts.onLog,
      })
    );

    if (!rec.shell || !rec.shell.isAlive()) {
      rec.shell?.destroy();
      rec.shell = new PersistentBashSession({
        mode: 'container',
        projectId: opts.projectId,
        driver,
        containerName: rec.containerName,
        shellBin: rec.hasBash ? 'bash' : 'sh',
        cliEnv: buildMinimalCliEnv(),
      });
    }
    const shell = rec.shell;

    const secrets = [...(opts.secretValues || [])];
    if (rec.proxyPassword) secrets.push(rec.proxyPassword);

    let oomBefore = 0;
    const res = await shell.runCommand({
      cmd: opts.cmd,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      secretValues: secrets,
      onChunk: opts.onChunk,
      beforeRun: () => {
        oomBefore = readOomKillCount(driver, rec.containerName);
        opts.beforeRun?.();
      },
    });

    rec.lastActivityAt = Date.now();
    const oomAfter = readOomKillCount(driver, rec.containerName);
    const containerOom = inspectContainerOomKilled(driver, rec.containerName);
    const oomKilled =
      !res.timedOut && !res.killed && (oomAfter > oomBefore || containerOom || res.exitCode === 137);

    if (oomKilled || res.shellDied || res.timedOut || res.killed) {
      if (rec.shell === shell) {
        rec.shell = undefined;
      }
      shell.destroy();
    }

    const cleanOut = scrubSecrets(res.stdout.trim(), secrets);
    const cleanErr = scrubSecrets(res.stderr.trim(), secrets);
    const parts: string[] = [];
    if (cleanOut) parts.push(cleanOut);
    if (cleanErr) parts.push(cleanErr);
    if (res.outputTruncated) parts.push('[Output dipotong karena melebihi batas 256 KB]');
    if (oomKilled) {
      parts.push(`[OOM: proses dihentikan otomatis karena melebihi batas memori (${rec.memoryLimitMb} MB)]`);
    } else if (res.timedOut) {
      parts.push(`[Timeout: proses dihentikan setelah ${Math.round(opts.timeoutMs / 1000)} detik]`);
    } else if (res.killed) {
      parts.push('[Proses dihentikan]');
    }

    const output = parts.join('\n') || `(selesai dengan kode keluar ${res.exitCode})`;
    return {
      ok: res.exitCode === 0 && !res.timedOut && !res.killed && !oomKilled,
      output,
      stdout: cleanOut,
      stderr: cleanErr,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      killed: res.killed,
      oomKilled,
      containerId: rec.containerId,
      containerName: rec.containerName,
      networkMode: rec.networkMode,
      driver,
    };
  }
}

export const freeContainerManager = new FreeContainerManager();
