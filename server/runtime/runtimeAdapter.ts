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

/**
 * Pluggable project execution runtime boundary separating the CARMEN platform
 * from any specific execution engine (OS-isolated sandbox, user-owned remote runner, etc.).
 */
export interface RuntimeAdapter extends ProjectRuntime {
  readonly id: string;
  getCapabilities(): RuntimeAdapterCapabilities;
  healthCheck(): Promise<RuntimeAdapterHealth>;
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

  ensureReady(projectId: string) {
    return this.inner.ensureReady(projectId);
  }
  ensureReadyAsync(projectId: string) {
    return this.inner.ensureReadyAsync(projectId);
  }
  syncWorkspaceToDisk(projectId: string) {
    return this.inner.syncWorkspaceToDisk(projectId);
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
  syncSchema(projectId: string) {
    return this.inner.syncSchema(projectId);
  }
  syncSchemaAsync(projectId: string) {
    return this.inner.syncSchemaAsync(projectId);
  }
  runCommand(projectId: string, cmd: string) {
    return this.inner.runCommand(projectId, cmd);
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
  inspectDatabase(projectId: string): DatabaseTableInfo[] {
    return this.inner.inspectDatabase(projectId);
  }
  inspectDatabaseAsync(projectId: string): Promise<DatabaseTableInfo[]> {
    return this.inner.inspectDatabaseAsync(projectId);
  }
  queryTable(projectId: string, table: string) {
    return this.inner.queryTable(projectId, table);
  }
  queryTableAsync(projectId: string, table: string) {
    return this.inner.queryTableAsync(projectId, table);
  }
  insertRow(projectId: string, table: string, body: Record<string, unknown>) {
    return this.inner.insertRow(projectId, table, body);
  }
  insertRowAsync(projectId: string, table: string, body: Record<string, unknown>) {
    return this.inner.insertRowAsync(projectId, table, body);
  }
  updateRow(projectId: string, table: string, id: string, body: Record<string, unknown>) {
    this.inner.updateRow(projectId, table, id, body);
  }
  updateRowAsync(projectId: string, table: string, id: string, body: Record<string, unknown>) {
    return this.inner.updateRowAsync(projectId, table, id, body);
  }
  deleteRow(projectId: string, table: string, id: string) {
    this.inner.deleteRow(projectId, table, id);
  }
  deleteRowAsync(projectId: string, table: string, id: string) {
    return this.inner.deleteRowAsync(projectId, table, id);
  }
}

export interface RemoteRuntimeConfig {
  endpointUrl: string | null;
  authToken: string | null;
  timeoutMs?: number;
}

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
    }),
    storageDelegate: ProjectRuntime = projectRuntime
  ) {
    this.getConfig = getConfig;
    this.storageDelegate = storageDelegate;
  }

  private resolveValidatedEndpoint(): { ok: true; url: string; token: string | null; timeoutMs: number } | { ok: false; reason: string } {
    const cfg = this.getConfig();
    if (!cfg.endpointUrl) {
      return {
        ok: false,
        reason: 'REMOTE_RUNTIME_NOT_CONFIGURED: Set CARMEN_REMOTE_RUNTIME_URL (HTTPS) to enable remote runner execution.',
      };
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
    };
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
      const res = await safeOutboundFetch(
        `${resolved.url}/health`,
        {
          method: 'GET',
          headers,
        },
        {
          timeoutMs: Math.min(resolved.timeoutMs, 5_000),
          urlPolicy: 'custom_provider',
        }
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

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (resolved.token) headers.Authorization = `Bearer ${resolved.token}`;
      const res = await safeOutboundFetch(
        `${resolved.url}/v1/projects/${encodeURIComponent(projectId)}/exec`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            command: cmd,
            caller: options?.caller || 'terminal',
            timeoutMs: options?.timeoutMs ?? resolved.timeoutMs,
          }),
          signal: options?.signal,
        },
        {
          timeoutMs: options?.timeoutMs ?? resolved.timeoutMs,
          urlPolicy: 'custom_provider',
        }
      );
      const rawText = await readResponseTextWithLimit(res, 1024 * 1024);
      if (!res.ok) {
        const msg = scrubSecrets(`Remote runner HTTP ${res.status}: ${rawText.slice(0, 400)}`, resolved.token ? [resolved.token] : []);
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
      return {
        ok: Boolean(parsed.ok && exitCode === 0),
        output: typeof parsed.output === 'string' ? parsed.output : [stdout, stderr].filter(Boolean).join('\n'),
        stdout,
        stderr,
        exitCode,
        durationMs: Date.now() - startedAt,
        timedOut: Boolean(parsed.timedOut),
        killed: Boolean(parsed.killed),
        isolationDriver: 'restricted-host',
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
        exitCode: 1,
        durationMs: Date.now() - startedAt,
        isolationDriver: 'restricted-host',
      };
    }
  }

  runCommand(_projectId: string, _cmd: string): { ok: boolean; output: string } {
    return {
      ok: false,
      output: 'RemoteRuntimeAdapter requires async execution via runCommandAsync().',
    };
  }

  ensureReady(_projectId: string) {
    const resolved = this.resolveValidatedEndpoint();
    return resolved.ok ? { status: 'running' as const } : { status: 'error' as const, error: resolved.reason };
  }
  async ensureReadyAsync(_projectId: string) {
    const health = await this.healthCheck();
    return health.ok ? { status: 'running' as const } : { status: 'error' as const, error: health.detail };
  }
  syncWorkspaceToDisk(projectId: string) {
    return this.storageDelegate.syncWorkspaceToDisk(projectId);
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
  syncSchema(projectId: string) {
    return this.storageDelegate.syncSchema(projectId);
  }
  syncSchemaAsync(projectId: string) {
    return this.storageDelegate.syncSchemaAsync(projectId);
  }
  stopRunningProcess(_projectId: string) {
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
      driver: 'restricted-host',
      osLevelIsolation: false,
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
      linuxNamespacesAvailable: false,
      prlimitAvailable: false,
      setprivAvailable: false,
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
  inspectDatabase(projectId: string): DatabaseTableInfo[] {
    return this.storageDelegate.inspectDatabase(projectId);
  }
  inspectDatabaseAsync(projectId: string): Promise<DatabaseTableInfo[]> {
    return this.storageDelegate.inspectDatabaseAsync(projectId);
  }
  queryTable(projectId: string, table: string) {
    return this.storageDelegate.queryTable(projectId, table);
  }
  queryTableAsync(projectId: string, table: string) {
    return this.storageDelegate.queryTableAsync(projectId, table);
  }
  insertRow(projectId: string, table: string, body: Record<string, unknown>) {
    return this.storageDelegate.insertRow(projectId, table, body);
  }
  insertRowAsync(projectId: string, table: string, body: Record<string, unknown>) {
    return this.storageDelegate.insertRowAsync(projectId, table, body);
  }
  updateRow(projectId: string, table: string, id: string, body: Record<string, unknown>) {
    this.storageDelegate.updateRow(projectId, table, id, body);
  }
  updateRowAsync(projectId: string, table: string, id: string, body: Record<string, unknown>) {
    return this.storageDelegate.updateRowAsync(projectId, table, id, body);
  }
  deleteRow(projectId: string, table: string, id: string) {
    this.storageDelegate.deleteRow(projectId, table, id);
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
    };
  }
}

export const runtimeAdapterRegistry = new RuntimeAdapterRegistry();
runtimeAdapterRegistry.register(new IsolatedSandboxRuntimeAdapter(projectRuntime));
runtimeAdapterRegistry.register(new RemoteRuntimeAdapter());

export function getActiveRuntimeAdapter(env: NodeJS.ProcessEnv = process.env): RuntimeAdapter {
  return runtimeAdapterRegistry.resolveActive(env);
}
