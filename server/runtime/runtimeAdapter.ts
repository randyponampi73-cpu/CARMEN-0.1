import type { DatabaseTableInfo, TerminalLogEntry } from '../../src/types';
import { readResponseTextWithLimit, safeOutboundFetch, scrubSecrets, validateCustomBaseUrl } from '../security';
import type { SandboxIsolationCapabilities, TrackedProcessInfo } from './isolation';
import {
  projectRuntime,
  type CommandExecutionResult,
  type ProjectRuntime,
} from './sandbox';

export type RuntimeAdapterMode = 'server-isolated' | 'remote-runner';

export interface RuntimeAdapterCapabilities {
  id: string;
  displayName: string;
  mode: RuntimeAdapterMode;
  license: string;
  supportsNode: boolean;
  supportsNpm: boolean;
  supportsTerminal: boolean;
  supportsCustomBackend: boolean;
  supportsPersistentFs: boolean;
  supportsBrowserVerify: boolean;
  requiresServerHost: boolean;
  available: boolean;
  reason: string | null;
}

export interface RuntimeAdapterHealth {
  ok: boolean;
  adapterId: string;
  detail: string;
}

export interface WebContainerFeasibilityReport {
  supported: false;
  evaluatedPackage: '@webcontainer/api';
  status: 'not-integrated';
  reasons: readonly string[];
  recommendedAlternative: string;
}

/**
 * Factual architectural evaluation of WebContainer browser runtime integration.
 * Never claims WebContainer is integrated unless actually implemented and browser-tested.
 */
export const WEBCONTAINER_FEASIBILITY: WebContainerFeasibilityReport = Object.freeze({
  supported: false,
  evaluatedPackage: '@webcontainer/api',
  status: 'not-integrated',
  reasons: [
    'Commercial licensing requirement: StackBlitz WebContainer API requires a paid commercial license for hosted commercial / SaaS platforms beyond permitted open-source/personal usage.',
    'Cross-Origin Isolation conflict: WebContainer requires Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp (SharedArrayBuffer), which conflicts with cross-origin user preview iframes, third-party assets without CORP headers, and direct browser fetches to local Ollama/LM Studio endpoints.',
    'Workload limitations: WebContainer runs a browser-virtualized Node subset without native OS process/namespace isolation, Docker/Podman containers, native binaries (git/Chromium), or full backend TCP port exposure.',
  ],
  recommendedAlternative:
    'Use IsolatedSandboxRuntimeAdapter (Docker/Podman/Linux namespaces) or RemoteRuntimeAdapter (authenticated remote execution runner).',
});

/**
 * Pluggable project execution runtime boundary separating the CARMEN platform
 * from any specific execution engine (OS-isolated sandbox, user-owned remote runner, etc.).
 */
export interface RuntimeAdapter extends ProjectRuntime {
  readonly id: string;
  getCapabilities(): RuntimeAdapterCapabilities;
  healthCheck(): Promise<RuntimeAdapterHealth>;
  stopRunningProcessAsync(projectId: string): Promise<boolean>;
  resetTerminalSessionAsync?(projectId: string): Promise<boolean>;
}

/**
 * Production default adapter wrapping CARMEN's OS-isolated sandbox runtime
 * (Docker / Podman / Linux unshare namespace isolation).
 */
export class IsolatedSandboxRuntimeAdapter implements RuntimeAdapter {
  readonly id = 'isolated-sandbox';
  private readonly inner: ProjectRuntime;

  constructor(inner: ProjectRuntime = projectRuntime) {
    this.inner = inner;
  }

  getCapabilities(): RuntimeAdapterCapabilities {
    const iso = this.inner.getIsolationCapabilities();
    return {
      id: this.id,
      displayName: `Isolated Sandbox (${iso.driver})`,
      mode: 'server-isolated',
      license: 'Self-Hosted / Open-Source OS Isolation',
      supportsNode: true,
      supportsNpm: true,
      supportsTerminal: iso.osLevelIsolation,
      supportsCustomBackend: true,
      supportsPersistentFs: true,
      supportsBrowserVerify: true,
      requiresServerHost: true,
      available: iso.osLevelIsolation,
      reason: iso.osLevelIsolation
        ? null
        : 'OS-level sandbox isolation is unavailable on this host; untrusted command execution fails closed.',
    };
  }

  async healthCheck(): Promise<RuntimeAdapterHealth> {
    const iso = this.inner.getIsolationCapabilities();
    return {
      ok: iso.osLevelIsolation,
      adapterId: this.id,
      detail: iso.osLevelIsolation
        ? `OS-level isolation active via ${iso.driver}`
        : `Fail-closed: OS-level isolation unavailable (driver=${iso.driver})`,
    };
  }

  ensureReadyAsync(projectId: string) {
    return this.inner.ensureReadyAsync(projectId);
  }
  syncWorkspaceToDiskAsync(projectId: string) {
    return this.inner.syncWorkspaceToDiskAsync(projectId);
  }
  writeBinaryFile(projectId: string, relPath: string, buffer: Buffer) {
    return this.inner.writeBinaryFile(projectId, relPath, buffer);
  }
  measureBinaryAssetBytes(projectId: string, knownTextPaths?: ReadonlySet<string>) {
    return this.inner.measureBinaryAssetBytes(projectId, knownTextPaths);
  }
  copyBinaryAssets(sourceProjectId: string, targetProjectId: string, knownTextPaths?: ReadonlySet<string>) {
    return this.inner.copyBinaryAssets(sourceProjectId, targetProjectId, knownTextPaths);
  }
  syncSchemaAsync(projectId: string) {
    return this.inner.syncSchemaAsync(projectId);
  }
  runCommandAsync(
    projectId: string,
    cmd: string,
    options?: { signal?: AbortSignal; timeoutMs?: number; caller?: 'agent' | 'terminal' | 'deploy' | 'install' }
  ): Promise<CommandExecutionResult> {
    return this.inner.runCommandAsync(projectId, cmd, options);
  }
  stopRunningProcess(projectId: string) {
    return this.inner.stopRunningProcess(projectId);
  }
  async stopRunningProcessAsync(projectId: string): Promise<boolean> {
    return this.inner.stopRunningProcess(projectId);
  }
  async resetTerminalSessionAsync(projectId: string): Promise<boolean> {
    const maybeReset = (this.inner as { resetTerminalSessionAsync?: (id: string) => Promise<boolean> }).resetTerminalSessionAsync;
    if (typeof maybeReset === 'function') {
      return await maybeReset.call(this.inner, projectId);
    }
    return this.inner.stopRunningProcess(projectId);
  }
  stopAllProcesses() {
    this.inner.stopAllProcesses();
  }
  cleanupProjectSandbox(projectId: string) {
    this.inner.cleanupProjectSandbox(projectId);
  }
  getIsolationCapabilities(): SandboxIsolationCapabilities {
    return this.inner.getIsolationCapabilities();
  }
  getActiveProcesses(projectId: string): TrackedProcessInfo[] {
    return this.inner.getActiveProcesses(projectId);
  }
  getLogs(projectId: string): TerminalLogEntry[] {
    return this.inner.getLogs(projectId);
  }
  getLogsAsync(projectId: string): Promise<TerminalLogEntry[]> {
    return this.inner.getLogsAsync(projectId);
  }
  getLastError(projectId: string) {
    return this.inner.getLastError(projectId);
  }
  clearError(projectId: string) {
    this.inner.clearError(projectId);
  }
  appendLog(
    projectId: string,
    processName: 'dev' | 'install' | 'build',
    level: 'info' | 'warn' | 'error' | 'success',
    message: string
  ) {
    this.inner.appendLog(projectId, processName, level, message);
  }
  inspectDatabaseAsync(projectId: string): Promise<DatabaseTableInfo[]> {
    return this.inner.inspectDatabaseAsync(projectId);
  }
  queryTableAsync(projectId: string, table: string) {
    return this.inner.queryTableAsync(projectId, table);
  }
  insertRowAsync(projectId: string, table: string, body: Record<string, unknown>) {
    return this.inner.insertRowAsync(projectId, table, body);
  }
  updateRowAsync(projectId: string, table: string, id: string, body: Record<string, unknown>) {
    return this.inner.updateRowAsync(projectId, table, id, body);
  }
  deleteRowAsync(projectId: string, table: string, id: string) {
    return this.inner.deleteRowAsync(projectId, table, id);
  }
}

export interface RemoteRuntimeConfig {
  endpointUrl: string | null;
  authToken: string | null;
  timeoutMs?: number;
  /**
   * Explicitly allow local loopback HTTP runner endpoints (e.g., 127.0.0.1 in automated conformance tests
   * or dedicated local sidecar deployments). Defaults to false (strict SSRF-hardened HTTPS policy).
   */
  allowLoopbackHttp?: boolean;
  /**
   * Explicitly allow internal container-network HTTP runner endpoints (e.g., http://remote-runner:8787
   * on an isolated Docker Compose bridge network). Restricts HTTP to loopback or single-label internal
   * service hostnames (never IP literals or cloud metadata endpoints). Defaults to false.
   */
  allowInternalHttp?: boolean;
}

const SINGLE_LABEL_INTERNAL_HOST_RE = /^[a-z][a-z0-9-]{0,62}$/i;
const BLOCKED_INTERNAL_HOSTNAMES = new Set(['metadata', 'metadata-server', 'instance-data']);

/**
 * External user-owned or managed remote execution runner adapter.
 * Fails closed explicitly when unconfigured or unreachable — never simulates or fabricates execution.
 */
export class RemoteRuntimeAdapter implements RuntimeAdapter {
  readonly id = 'remote-runner';
  private readonly getConfig: () => RemoteRuntimeConfig;
  private readonly storageDelegate: ProjectRuntime;

  constructor(
    getConfig: () => RemoteRuntimeConfig = () => ({
      endpointUrl: (process.env.CARMEN_REMOTE_RUNTIME_URL || '').trim() || null,
      authToken: (process.env.CARMEN_REMOTE_RUNTIME_TOKEN || '').trim() || null,
      timeoutMs: 30_000,
      allowLoopbackHttp: process.env.CARMEN_REMOTE_RUNTIME_ALLOW_LOOPBACK === '1',
      allowInternalHttp: process.env.CARMEN_REMOTE_RUNTIME_ALLOW_INTERNAL_HTTP === '1',
    }),
    storageDelegate: ProjectRuntime = projectRuntime
  ) {
    this.getConfig = getConfig;
    this.storageDelegate = storageDelegate;
  }

  private resolveValidatedEndpoint():
    | { ok: true; url: string; token: string | null; timeoutMs: number; allowDirectInternalHttp: boolean }
    | { ok: false; reason: string } {
    const cfg = this.getConfig();
    if (!cfg.endpointUrl) {
      return {
        ok: false,
        reason: 'REMOTE_RUNTIME_NOT_CONFIGURED: Set CARMEN_REMOTE_RUNTIME_URL (HTTPS) to enable remote runner execution.',
      };
    }
    const allowLoopbackHttp = Boolean(cfg.allowLoopbackHttp);
    const allowInternalHttp = Boolean(cfg.allowInternalHttp);
    if (allowLoopbackHttp || allowInternalHttp) {
      try {
        const parsed = new URL(cfg.endpointUrl);
        if (parsed.username || parsed.password) {
          return {
            ok: false,
            reason: 'REMOTE_RUNTIME_INVALID_URL: Credentials in remote runtime URL are not allowed.',
          };
        }
        const hostLower = parsed.hostname.toLowerCase();
        const isLoopback = hostLower === '127.0.0.1' || hostLower === 'localhost' || hostLower === '::1';
        const isSingleLabelInternal =
          allowInternalHttp &&
          SINGLE_LABEL_INTERNAL_HOST_RE.test(hostLower) &&
          !BLOCKED_INTERNAL_HOSTNAMES.has(hostLower);
        if ((isLoopback || isSingleLabelInternal) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
          return {
            ok: true,
            url: parsed.toString().replace(/\/+$/, ''),
            token: cfg.authToken,
            timeoutMs: cfg.timeoutMs ?? 30_000,
            allowDirectInternalHttp: true,
          };
        }
      } catch {
        return {
          ok: false,
          reason: 'REMOTE_RUNTIME_INVALID_URL: Invalid remote runtime endpoint URL.',
        };
      }
    }

    const validation = validateCustomBaseUrl(cfg.endpointUrl);
    if (!validation.valid || !validation.normalized) {
      return {
        ok: false,
        reason: `REMOTE_RUNTIME_INVALID_URL: ${validation.error || 'Invalid remote runtime endpoint URL.'}`,
      };
    }
    return {
      ok: true,
      url: validation.normalized.replace(/\/+$/, ''),
      token: cfg.authToken,
      timeoutMs: cfg.timeoutMs ?? 30_000,
      allowDirectInternalHttp: false,
    };
  }

  private async remoteFetch(
    resolved: { url: string; token: string | null; timeoutMs: number; allowDirectInternalHttp: boolean },
    endpointPath: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<Response> {
    const fullUrl = `${resolved.url}${endpointPath}`;
    if (resolved.allowDirectInternalHttp) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const onOuterAbort = () => controller.abort();
      init.signal?.addEventListener('abort', onOuterAbort, { once: true });
      try {
        return await fetch(fullUrl, {
          ...init,
          signal: controller.signal,
          redirect: 'error',
        });
      } finally {
        clearTimeout(timer);
        init.signal?.removeEventListener('abort', onOuterAbort);
      }
    }
    return await safeOutboundFetch(fullUrl, init, {
      timeoutMs,
      urlPolicy: 'custom_provider',
    });
  }

  getCapabilities(): RuntimeAdapterCapabilities {
    const resolved = this.resolveValidatedEndpoint();
    return {
      id: this.id,
      displayName: 'Remote Execution Runner (HTTP API)',
      mode: 'remote-runner',
      license: 'Provider / User-Owned Infrastructure',
      supportsNode: true,
      supportsNpm: true,
      supportsTerminal: resolved.ok,
      supportsCustomBackend: true,
      supportsPersistentFs: true,
      supportsBrowserVerify: false,
      requiresServerHost: true,
      available: resolved.ok,
      reason: resolved.ok ? null : resolved.reason,
    };
  }

  async healthCheck(): Promise<RuntimeAdapterHealth> {
    const resolved = this.resolveValidatedEndpoint();
    if (!resolved.ok) {
      return { ok: false, adapterId: this.id, detail: resolved.reason };
    }
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (resolved.token) headers.Authorization = `Bearer ${resolved.token}`;
      const res = await this.remoteFetch(
        resolved,
        '/health',
        { method: 'GET', headers },
        Math.min(resolved.timeoutMs, 5_000)
      );
      if (!res.ok) {
        return { ok: false, adapterId: this.id, detail: `Remote runner health returned HTTP ${res.status}` };
      }
      return { ok: true, adapterId: this.id, detail: `Remote runner reachable at ${resolved.url}` };
    } catch (err) {
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err), resolved.token ? [resolved.token] : []);
      return { ok: false, adapterId: this.id, detail: `REMOTE_RUNTIME_UNREACHABLE: ${msg}` };
    }
  }

  async runCommandAsync(
    projectId: string,
    cmd: string,
    options?: { signal?: AbortSignal; timeoutMs?: number; caller?: 'agent' | 'terminal' | 'deploy' | 'install' }
  ): Promise<CommandExecutionResult> {
    const startedAt = Date.now();
    const resolved = this.resolveValidatedEndpoint();
    if (!resolved.ok) {
      return {
        ok: false,
        output: resolved.reason,
        stdout: '',
        stderr: resolved.reason,
        exitCode: 126,
        durationMs: Date.now() - startedAt,
        isolationDriver: 'restricted-host',
      };
    }

    const onAbortStopRemote = () => {
      void this.stopRunningProcessAsync(projectId).catch(() => {});
    };
    options?.signal?.addEventListener('abort', onAbortStopRemote, { once: true });

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (resolved.token) headers.Authorization = `Bearer ${resolved.token}`;
      const timeoutMs = options?.timeoutMs ?? resolved.timeoutMs;
      const res = await this.remoteFetch(
        resolved,
        `/v1/projects/${encodeURIComponent(projectId)}/exec`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            command: cmd,
            caller: options?.caller || 'terminal',
            timeoutMs,
          }),
          signal: options?.signal,
        },
        timeoutMs
      );
      const rawText = await readResponseTextWithLimit(res, 1024 * 1024);
      if (!res.ok) {
        const msg = scrubSecrets(
          `Remote runner HTTP ${res.status}: ${rawText.slice(0, 400)}`,
          resolved.token ? [resolved.token] : []
        );
        this.storageDelegate.appendLog(projectId, 'build', 'error', `$ ${cmd} -> ${msg}`);
        return {
          ok: false,
          output: msg,
          stdout: '',
          stderr: msg,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          isolationDriver: 'restricted-host',
        };
      }
      const parsed = JSON.parse(rawText) as Partial<CommandExecutionResult>;
      const stdout = typeof parsed.stdout === 'string' ? parsed.stdout : '';
      const stderr = typeof parsed.stderr === 'string' ? parsed.stderr : '';
      const exitCode = typeof parsed.exitCode === 'number' ? parsed.exitCode : parsed.ok ? 0 : 1;
      const output = typeof parsed.output === 'string' ? parsed.output : [stdout, stderr].filter(Boolean).join('\n');
      const ok = Boolean(parsed.ok && exitCode === 0);
      this.storageDelegate.appendLog(projectId, 'build', ok ? 'success' : 'error', `$ ${cmd} (remote exit=${exitCode})`);
      return {
        ok,
        output,
        stdout,
        stderr,
        exitCode,
        durationMs: Date.now() - startedAt,
        timedOut: Boolean(parsed.timedOut),
        killed: Boolean(parsed.killed),
        isolationDriver: parsed.isolationDriver || (ok ? 'linux-namespace' : 'restricted-host'),
        ...(Array.isArray(parsed.syncedFiles)
          ? { syncedFiles: parsed.syncedFiles.filter((f): f is string => typeof f === 'string') }
          : {}),
      };
    } catch (err) {
      const msg = scrubSecrets(
        `REMOTE_RUNTIME_ERROR: ${err instanceof Error ? err.message : String(err)}`,
        resolved.token ? [resolved.token] : []
      );
      return {
        ok: false,
        output: msg,
        stdout: '',
        stderr: msg,
        exitCode: options?.signal?.aborted ? 130 : 1,
        durationMs: Date.now() - startedAt,
        killed: Boolean(options?.signal?.aborted),
        isolationDriver: 'restricted-host',
      };
    } finally {
      options?.signal?.removeEventListener('abort', onAbortStopRemote);
    }
  }

  async stopRunningProcessAsync(projectId: string): Promise<boolean> {
    const resolved = this.resolveValidatedEndpoint();
    if (!resolved.ok) return false;
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (resolved.token) headers.Authorization = `Bearer ${resolved.token}`;
      const res = await this.remoteFetch(
        resolved,
        `/v1/projects/${encodeURIComponent(projectId)}/stop`,
        { method: 'POST', headers },
        5_000
      );
      if (!res.ok) return false;
      const data = (await res.json().catch(() => ({}))) as { stopped?: boolean };
      return Boolean(data.stopped);
    } catch {
      return false;
    }
  }

  async ensureReadyAsync(_projectId: string) {
    const health = await this.healthCheck();
    return health.ok ? { status: 'running' as const } : { status: 'error' as const, error: health.detail };
  }
  syncWorkspaceToDiskAsync(projectId: string) {
    return this.storageDelegate.syncWorkspaceToDiskAsync(projectId);
  }
  writeBinaryFile(projectId: string, relPath: string, buffer: Buffer) {
    return this.storageDelegate.writeBinaryFile(projectId, relPath, buffer);
  }
  measureBinaryAssetBytes(projectId: string, knownTextPaths?: ReadonlySet<string>) {
    return this.storageDelegate.measureBinaryAssetBytes(projectId, knownTextPaths);
  }
  copyBinaryAssets(sourceProjectId: string, targetProjectId: string, knownTextPaths?: ReadonlySet<string>) {
    return this.storageDelegate.copyBinaryAssets(sourceProjectId, targetProjectId, knownTextPaths);
  }
  syncSchemaAsync(projectId: string) {
    return this.storageDelegate.syncSchemaAsync(projectId);
  }
  stopRunningProcess(projectId: string) {
    void this.stopRunningProcessAsync(projectId).catch(() => {});
    return false;
  }
  stopAllProcesses() {
    // Managed by remote runner
  }
  cleanupProjectSandbox(projectId: string) {
    this.storageDelegate.cleanupProjectSandbox(projectId);
  }
  getIsolationCapabilities(): SandboxIsolationCapabilities {
    const resolved = this.resolveValidatedEndpoint();
    return {
      driver: resolved.ok ? 'linux-namespace' : 'restricted-host',
      osLevelIsolation: resolved.ok,
      filesystemIsolated: resolved.ok,
      pidIsolated: resolved.ok,
      pidLimitEnforced: resolved.ok,
      privilegeDropped: resolved.ok,
      networkIsolated: resolved.ok,
      resourceQuotasEnforced: resolved.ok,
      details: resolved.ok
        ? `Remote execution runner configured at ${resolved.url}`
        : resolved.reason,
      dockerAvailable: false,
      podmanAvailable: false,
      linuxNamespacesAvailable: resolved.ok,
      prlimitAvailable: resolved.ok,
      setprivAvailable: resolved.ok,
    };
  }
  getActiveProcesses(projectId: string): TrackedProcessInfo[] {
    return this.storageDelegate.getActiveProcesses(projectId);
  }
  getLogs(projectId: string): TerminalLogEntry[] {
    return this.storageDelegate.getLogs(projectId);
  }
  getLogsAsync(projectId: string): Promise<TerminalLogEntry[]> {
    return this.storageDelegate.getLogsAsync(projectId);
  }
  getLastError(projectId: string) {
    return this.storageDelegate.getLastError(projectId);
  }
  clearError(projectId: string) {
    this.storageDelegate.clearError(projectId);
  }
  appendLog(
    projectId: string,
    processName: 'dev' | 'install' | 'build',
    level: 'info' | 'warn' | 'error' | 'success',
    message: string
  ) {
    this.storageDelegate.appendLog(projectId, processName, level, message);
  }
  inspectDatabaseAsync(projectId: string): Promise<DatabaseTableInfo[]> {
    return this.storageDelegate.inspectDatabaseAsync(projectId);
  }
  queryTableAsync(projectId: string, table: string) {
    return this.storageDelegate.queryTableAsync(projectId, table);
  }
  insertRowAsync(projectId: string, table: string, body: Record<string, unknown>) {
    return this.storageDelegate.insertRowAsync(projectId, table, body);
  }
  updateRowAsync(projectId: string, table: string, id: string, body: Record<string, unknown>) {
    return this.storageDelegate.updateRowAsync(projectId, table, id, body);
  }
  deleteRowAsync(projectId: string, table: string, id: string) {
    return this.storageDelegate.deleteRowAsync(projectId, table, id);
  }
}

export class RuntimeAdapterRegistry {
  private readonly adapters = new Map<string, RuntimeAdapter>();
  private defaultAdapterId = 'isolated-sandbox';

  register(adapter: RuntimeAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): RuntimeAdapter | undefined {
    return this.adapters.get(id);
  }

  listCapabilities(): RuntimeAdapterCapabilities[] {
    return Array.from(this.adapters.values()).map((a) => a.getCapabilities());
  }

  resolveActive(env: NodeJS.ProcessEnv = process.env): RuntimeAdapter {
    const requested = (env.CARMEN_RUNTIME_ADAPTER || '').trim().toLowerCase();
    if (requested && this.adapters.has(requested)) {
      return this.adapters.get(requested)!;
    }
    return this.adapters.get(this.defaultAdapterId)!;
  }

  getOverview(env: NodeJS.ProcessEnv = process.env) {
    const active = this.resolveActive(env);
    return {
      activeAdapterId: active.id,
      capabilities: active.getCapabilities(),
      availableAdapters: this.listCapabilities(),
      webContainerFeasibility: WEBCONTAINER_FEASIBILITY,
    };
  }
}

/**
 * Unified Runtime Manager facade that routes ALL code execution paths
 * (Terminal, AI Agent, Workflow, Deploy, Backend build) through the active RuntimeAdapter
 * so no execution path bypasses runtime policy or isolation controls.
 */
export class RuntimeManager {
  constructor(private readonly registry: RuntimeAdapterRegistry) {}

  getActiveAdapter(env: NodeJS.ProcessEnv = process.env): RuntimeAdapter {
    return this.registry.resolveActive(env);
  }

  getOverview(env: NodeJS.ProcessEnv = process.env) {
    return this.registry.getOverview(env);
  }

  async healthCheck(env: NodeJS.ProcessEnv = process.env): Promise<RuntimeAdapterHealth> {
    return await this.getActiveAdapter(env).healthCheck();
  }

  async ensureReadyAsync(projectId: string, env: NodeJS.ProcessEnv = process.env) {
    return await this.getActiveAdapter(env).ensureReadyAsync(projectId);
  }

  async syncWorkspaceToDiskAsync(projectId: string, env: NodeJS.ProcessEnv = process.env) {
    return await this.getActiveAdapter(env).syncWorkspaceToDiskAsync(projectId);
  }

  async runCommandAsync(
    projectId: string,
    cmd: string,
    options?: { signal?: AbortSignal; timeoutMs?: number; caller?: 'agent' | 'terminal' | 'deploy' | 'install' },
    env: NodeJS.ProcessEnv = process.env
  ): Promise<CommandExecutionResult> {
    return await this.getActiveAdapter(env).runCommandAsync(projectId, cmd, options);
  }

  async stopRunningProcessAsync(projectId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    return await this.getActiveAdapter(env).stopRunningProcessAsync(projectId);
  }

  async resetTerminalSessionAsync(projectId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    const adapter = this.getActiveAdapter(env);
    if (typeof adapter.resetTerminalSessionAsync === 'function') {
      return await adapter.resetTerminalSessionAsync(projectId);
    }
    return await adapter.stopRunningProcessAsync(projectId);
  }

  async getLogsAsync(projectId: string, env: NodeJS.ProcessEnv = process.env): Promise<TerminalLogEntry[]> {
    return await this.getActiveAdapter(env).getLogsAsync(projectId);
  }

  cleanupProjectSandbox(projectId: string, env: NodeJS.ProcessEnv = process.env): void {
    this.getActiveAdapter(env).cleanupProjectSandbox(projectId);
  }
}

export const runtimeAdapterRegistry = new RuntimeAdapterRegistry();
runtimeAdapterRegistry.register(new IsolatedSandboxRuntimeAdapter(projectRuntime));
runtimeAdapterRegistry.register(new RemoteRuntimeAdapter());

export const runtimeManager = new RuntimeManager(runtimeAdapterRegistry);

export function getActiveRuntimeAdapter(env: NodeJS.ProcessEnv = process.env): RuntimeAdapter {
  return runtimeAdapterRegistry.resolveActive(env);
}
