import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';
import type { Request, Response } from 'express';
import type { BackendRuntimeStatus } from '../../src/types';
import { asyncDb, SANDBOX_DIR } from '../db';
import { normalizeProjectPath, scrubSecrets, validateTenantWorkspacePath } from '../security';
import {
  detectSandboxIsolation,
  ensureContainerImageReadyAsync,
  getSandboxProcessLimit,
  getSandboxResourceLimits,
  spawnIsolatedProcess,
  stripContainerPullProgressLines,
  type IsolatedSpawnHandle,
  type SandboxIsolationDriver,
} from './isolation';
import { runtimeManager } from './runtimeAdapter';
import {
  buildSanitizedChildEnvAsync,
  ensureProjectDependenciesInstalled,
  formatNpmInstallDiagnostics,
  getWorkspacePaths,
  projectRuntime,
  registerBackendLifecycleHooks,
  type DependencyInstallResult,
} from './sandbox';

const BACKEND_ENTRY_CANDIDATES = [
  'server.ts',
  'server/index.ts',
  'server/server.ts',
  'server/app.ts',
  'server/index.js',
  'server.js',
  'server/index.mjs',
  'server.mjs',
  'server/index.cjs',
  'server.cjs',
  'src/server.ts',
  'src/server.js',
  'api/index.ts',
  'api/index.js',
];

const RUNTIME_DIR_NAME = '.carmen-runtime';
const BACKEND_STARTUP_TIMEOUT_MS = 15_000;
const BACKEND_HEALTH_PROBE_TIMEOUT_MS = 2_000;
const BACKEND_PROXY_TIMEOUT_MS = 30_000;
const MAX_BACKEND_LOGS = 200;
export const MAX_BACKEND_DEP_INSTALL_ATTEMPTS = 2;
export const BACKEND_DEP_INSTALL_BACKOFF_MS = 5_000;

interface BackendDepInstallFailureState {
  attempts: number;
  lastAttemptAt: number;
  nextRetryAt: number;
  lastError: string;
  packageHash: string | null;
}

export interface InternalBackendRecord {
  projectId: string;
  status: BackendRuntimeStatus['status'];
  pid: number | null;
  pgid: number | null;
  runId: string | null;
  driver: SandboxIsolationDriver | null;
  port: number | null;
  socketPath: string | null;
  bridgeDir: string | null;
  entryPoint: string | null;
  builtEntry: string | null;
  startedAt: string | null;
  lastHealthCheckAt: string | null;
  healthy: boolean;
  lastError: string | null;
  restartCount: number;
  sourceHash: string | null;
  logs: string[];
  handle: IsolatedSpawnHandle | null;
  secretValues: string[];
  stopping: boolean;
  stopReason: 'user' | 'timeout' | null;
}

const activeBackends = new Map<string, InternalBackendRecord>();
const inflightStarts = new Map<string, Promise<BackendRuntimeStatus>>();
const backendDepFailureStates = new Map<string, BackendDepInstallFailureState>();

function toPublicStatus(rec: InternalBackendRecord): BackendRuntimeStatus {
  return {
    projectId: rec.projectId,
    status: rec.status,
    pid: rec.pid,
    port: rec.port,
    entryPoint: rec.entryPoint,
    healthy: rec.healthy,
    driver: rec.driver,
    startedAt: rec.startedAt,
    lastHealthCheckAt: rec.lastHealthCheckAt,
    restartCount: rec.restartCount,
    lastError: rec.lastError,
  };
}

function appendBackendLog(rec: InternalBackendRecord, level: 'info' | 'warn' | 'error' | 'success', rawLine: string): void {
  const cleaned = scrubSecrets(rawLine, rec.secretValues).trim();
  if (!cleaned) return;
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    rec.logs.push(trimmed);
    if (rec.logs.length > MAX_BACKEND_LOGS) {
      rec.logs.splice(0, rec.logs.length - MAX_BACKEND_LOGS);
    }
    projectRuntime.appendLog(rec.projectId, 'dev', level, `[backend] ${trimmed}`);
  }
}

export function identifyBackendEntryFromFiles(paths: string[], packageJsonContent?: string): string | null {
  const pathSet = new Set(paths);

  if (packageJsonContent) {
    try {
      const pkg = JSON.parse(packageJsonContent) as { main?: unknown };
      if (typeof pkg.main === 'string') {
        const normMain = normalizeProjectPath(pkg.main.trim());
        if (
          normMain &&
          pathSet.has(normMain) &&
          /\.(ts|mts|cts|js|mjs|cjs)$/i.test(normMain) &&
          !/^(src|client)\/(main|App|index)\./i.test(normMain)
        ) {
          return normMain;
        }
      }
    } catch {
      // Invalid package.json is handled cleanly during validation
    }
  }

  for (const cand of BACKEND_ENTRY_CANDIDATES) {
    if (pathSet.has(cand)) return cand;
  }

  return (
    paths.find((p) => /^(?:server|api)\/.+\.(?:ts|js|mjs|cjs|mts)$/i.test(p) && !/\.test\.|\.spec\./i.test(p)) || null
  );
}

export function isBackendSourceRunnableServer(entryContent: string): boolean {
  return /\b(listen\s*\(|createServer\s*\(|express\s*\(|fastify\s*\(|new\s+Hono\b|@hono\/node-server|Bun\.serve\s*\(|Deno\.serve\s*\(|serve\s*\()/i.test(
    entryContent
  );
}

function getCpuLimitSeconds(): number {
  const raw = Number(process.env.CARMEN_BACKEND_MAX_CPU_SECONDS || 180);
  if (Number.isFinite(raw) && raw >= 10 && raw <= 3600) {
    return Math.floor(raw);
  }
  return 180;
}

async function isLocalPortAvailable(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const tester = net.createServer();
    tester.unref();
    tester.once('error', () => resolve(false));
    tester.listen(port, '127.0.0.1', () => {
      tester.close(() => resolve(true));
    });
  });
}

async function allocateUniqueBackendPort(projectId: string): Promise<number> {
  const usedPorts = new Set<number>();
  for (const rec of activeBackends.values()) {
    if (rec.projectId !== projectId && rec.port && rec.status !== 'stopped') {
      usedPorts.add(rec.port);
    }
  }

  const hash = crypto.createHash('sha256').update(projectId).digest().readUInt16BE(0);
  const startPort = 41000 + (hash % 8000);

  for (let offset = 0; offset < 500; offset += 1) {
    const candidate = 41000 + ((startPort - 41000 + offset) % 9000);
    if (usedPorts.has(candidate)) continue;
    if (await isLocalPortAvailable(candidate)) {
      return candidate;
    }
  }

  // Fallback ephemeral probe
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 49500;
      srv.close(() => resolve(port));
    });
  });
}

function resolveInsideWorkspaceNode(realWorkspaceDir: string, importerDir: string, specifier: string): string | null {
  const baseDir = specifier.startsWith('/') ? realWorkspaceDir : importerDir;
  const rawSpec = specifier.startsWith('/') ? specifier.slice(1) : specifier;
  const cleanSpec = rawSpec.split(/[?#]/)[0];
  const candidateBase = path.resolve(baseDir, cleanSpec);
  if (!candidateBase.startsWith(realWorkspaceDir + path.sep) && candidateBase !== realWorkspaceDir) {
    return null;
  }

  const probes = [
    candidateBase,
    `${candidateBase}.ts`,
    `${candidateBase}.tsx`,
    `${candidateBase}.mts`,
    `${candidateBase}.cts`,
    `${candidateBase}.js`,
    `${candidateBase}.mjs`,
    `${candidateBase}.cjs`,
    `${candidateBase}.json`,
    path.join(candidateBase, 'index.ts'),
    path.join(candidateBase, 'index.js'),
    path.join(candidateBase, 'index.mjs'),
    path.join(candidateBase, 'index.cjs'),
  ];

  for (const probe of probes) {
    try {
      const st = fs.lstatSync(probe);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const real = fs.realpathSync(probe);
      if (!real.startsWith(realWorkspaceDir + path.sep)) continue;
      return real;
    } catch {
      // Probe next extension
    }
  }
  return null;
}

async function prepareExecutableEntry(
  projectId: string,
  workspaceDir: string,
  entryRel: string,
  pkgJson: { type?: string; scripts?: Record<string, string> } | null
): Promise<{ ok: boolean; executableRel?: string; error?: string }> {
  const realWorkspaceDir = fs.realpathSync(workspaceDir);
  const runtimeDir = path.join(realWorkspaceDir, RUNTIME_DIR_NAME);
  fs.mkdirSync(runtimeDir, { recursive: true });

  const entryCheck = validateTenantWorkspacePath(realWorkspaceDir, entryRel, SANDBOX_DIR);
  if (!entryCheck.valid || !entryCheck.resolvedPath) {
    return { ok: false, error: entryCheck.reason || `Entrypoint backend tidak valid: ${entryRel}` };
  }

  // Optional custom backend build script (e.g. build:server)
  if (pkgJson?.scripts && typeof pkgJson.scripts['build:server'] === 'string' && pkgJson.scripts['build:server'].trim()) {
    const buildRes = await runtimeManager.runCommandAsync(projectId, 'npm run build:server', { timeoutMs: 60_000, caller: 'deploy' });
    if (!buildRes.ok) {
      return {
        ok: false,
        error: `Build backend ("npm run build:server") gagal: ${buildRes.stderr || buildRes.output}`,
      };
    }
  }

  const ext = path.extname(entryRel).toLowerCase();
  const isTypeScript = ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts';

  let rawSource: string;
  try {
    rawSource = fs.readFileSync(entryCheck.resolvedPath, 'utf8');
  } catch (err) {
    return { ok: false, error: `Gagal membaca entrypoint backend: ${err instanceof Error ? err.message : String(err)}` };
  }

  const hasCjsSyntax = /\b(require\s*\(|module\.exports\b|exports\.[A-Za-z_$])/.test(rawSource);
  const hasEsmSyntax = /(^|\n)\s*(import|export)\s+/.test(rawSource) || /\bimport\.meta\b/.test(rawSource);
  const needsJsCompile =
    ext === '.js' &&
    ((pkgJson?.type === 'module' && hasCjsSyntax && !hasEsmSyntax) ||
      (pkgJson?.type !== 'module' && hasEsmSyntax && !hasCjsSyntax));

  if (isTypeScript || needsJsCompile) {
    const usesEsm =
      (ext === '.mts' || pkgJson?.type === 'module' || /\bimport\.meta\b/.test(rawSource)) &&
      !(hasCjsSyntax && !hasEsmSyntax);
    const outFormat: 'esm' | 'cjs' = usesEsm ? 'esm' : 'cjs';
    const outFileName = usesEsm ? 'server.mjs' : 'server.cjs';
    const outAbs = path.join(runtimeDir, outFileName);

    const confinedWorkspacePlugin: esbuild.Plugin = {
      name: 'carmen-confined-backend-resolver',
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          const spec = args.path;
          if (!spec) return null;
          if (spec.startsWith('node:')) {
            return { path: spec, external: true };
          }
          if (args.kind === 'entry-point' || path.isAbsolute(spec)) {
            const candidate = path.resolve(spec);
            if (candidate.startsWith(realWorkspaceDir + path.sep)) {
              try {
                const st = fs.lstatSync(candidate);
                if (!st.isFile() || st.isSymbolicLink()) {
                  return { errors: [{ text: `Entrypoint/import symlink "${spec}" ditolak.` }] };
                }
                const real = fs.realpathSync(candidate);
                if (!real.startsWith(realWorkspaceDir + path.sep)) {
                  return { errors: [{ text: `Path di luar workspace proyek ditolak.` }] };
                }
                return { path: real };
              } catch {
                return { errors: [{ text: `File backend tidak ditemukan: ${spec}` }] };
              }
            }
            // Fall through if '/' was used as workspace-relative import (e.g. '/shared/contract')
            if (args.kind === 'entry-point') {
              return { errors: [{ text: `Entrypoint "${spec}" berada di luar workspace proyek.` }] };
            }
          }
          if (spec.startsWith('.') || spec.startsWith('/')) {
            const importerDir = args.resolveDir || realWorkspaceDir;
            const resolved = resolveInsideWorkspaceNode(realWorkspaceDir, importerDir, spec);
            if (!resolved) {
              return { errors: [{ text: `Import lokal "${spec}" di luar workspace proyek ditolak.` }] };
            }
            return { path: resolved };
          }
          return { path: spec, external: true };
        });
      },
    };

    const runtimeDirAbs = path.join(realWorkspaceDir, RUNTIME_DIR_NAME);
    ensureConfinedRuntimeDir(realWorkspaceDir, runtimeDirAbs);
    unlinkIfSymlink(outAbs);

    try {
      await esbuild.build({
        entryPoints: [entryCheck.resolvedPath],
        bundle: true,
        platform: 'node',
        target: ['node22'],
        format: outFormat,
        outfile: outAbs,
        plugins: [confinedWorkspacePlugin],
        logLevel: 'silent',
      });
    } catch (err) {
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err)).split(realWorkspaceDir).join('');
      return { ok: false, error: `Kompilasi backend TypeScript gagal: ${msg}` };
    }

    return { ok: true, executableRel: `${RUNTIME_DIR_NAME}/${outFileName}` };
  }

  return { ok: true, executableRel: entryRel };
}

function unlinkIfSymlink(targetPath: string): void {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(targetPath);
    }
  } catch {
    // Does not exist yet
  }
}

function ensureConfinedRuntimeDir(workspaceDir: string, runtimeDir: string): void {
  const realWorkspace = fs.realpathSync(workspaceDir);
  unlinkIfSymlink(runtimeDir);
  fs.mkdirSync(runtimeDir, { recursive: true });
  const realRuntime = fs.realpathSync(runtimeDir);
  if (realRuntime !== realWorkspace && !realRuntime.startsWith(realWorkspace + path.sep)) {
    throw new Error('Direktori runtime backend mengarah ke luar workspace proyek dan diblokir.');
  }
}

function writeBackendLauncherScript(workspaceDir: string): string {
  const runtimeDir = path.join(workspaceDir, RUNTIME_DIR_NAME);
  ensureConfinedRuntimeDir(workspaceDir, runtimeDir);
  const launcherPath = path.join(runtimeDir, 'launcher.mjs');
  unlinkIfSymlink(launcherPath);
  const script = `import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const targetPort = Number(process.argv[2]);
const sockPath = process.argv[3];
const entryRel = process.argv[4];
const entryAbs = path.resolve(process.cwd(), entryRel);

try { fs.unlinkSync(sockPath); } catch (err) { if (err?.code !== 'ENOENT') console.error('[carmen-launcher] unlink stale socket failed:', err?.message || err); }
try { fs.mkdirSync(path.resolve(process.cwd(), 'data'), { recursive: true }); } catch (err) { console.error('[carmen-launcher] mkdir data failed:', err?.message || err); }

const bridge = net.createServer((client) => {
  const connectTcp = (host, canFallback) => {
    const upstream = net.connect({ port: targetPort, host });
    let connected = false;
    upstream.once('connect', () => {
      connected = true;
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('error', () => {
      if (!connected && canFallback) {
        connectTcp('::1', false);
        return;
      }
      client.destroy();
    });
    upstream.on('close', () => {
      if (connected) {
        client.destroy();
      }
    });
    client.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
  };
  connectTcp('127.0.0.1', true);
});
bridge.on('error', (err) => {
  console.error('[carmen-launcher] bridge error:', err?.message || err);
});
bridge.unref();
bridge.listen(sockPath);

const shutdown = () => {
  try { bridge.close(); } catch (err) { console.error('[carmen-launcher] bridge close failed:', err?.message || err); }
  try { fs.unlinkSync(sockPath); } catch (err) { if (err?.code !== 'ENOENT') console.error('[carmen-launcher] unlink socket failed:', err?.message || err); }
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

const imported = await import(pathToFileURL(entryAbs).href);
const defaultExport = imported?.default;
if (typeof defaultExport === 'function') {
  const isPortListening = () =>
    new Promise((resolve) => {
      const probe = net.connect({ port: targetPort, host: '127.0.0.1' });
      probe.once('connect', () => {
        probe.destroy();
        resolve(true);
      });
      probe.once('error', () => {
        probe.destroy();
        resolve(false);
      });
    });
  await new Promise((r) => setTimeout(r, 80));
  if (!(await isPortListening())) {
    const { default: http } = await import('node:http');
    const host = process.env.HOST || '127.0.0.1';
    const fallbackServer = http.createServer((req, res) => {
      if (req.method === 'GET' && (req.url === '/api/health' || req.url === '/health')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      defaultExport(req, res, (err) => {
        if (res.headersSent) return;
        res.writeHead(err ? 500 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err ? err.message || 'Internal Server Error' : 'Not Found' }));
      });
    });
    fallbackServer.listen(targetPort, host);
  }
}
`;
  fs.writeFileSync(launcherPath, script, 'utf8');
  return `${RUNTIME_DIR_NAME}/launcher.mjs`;
}

async function probeUnixHttp(
  socketPath: string,
  probePath: string,
  timeoutMs = BACKEND_HEALTH_PROBE_TIMEOUT_MS
): Promise<{ reachable: boolean; statusCode?: number; error?: string }> {
  return await new Promise((resolve) => {
    let settled = false;
    const done = (result: { reachable: boolean; statusCode?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request(
      {
        socketPath,
        path: probePath,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        done({ reachable: true, statusCode: res.statusCode ?? 200 });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Health check timeout'));
      done({ reachable: false, error: 'Health check timeout' });
    });
    req.on('error', (err) => {
      done({ reachable: false, error: err.message });
    });
    req.end();
  });
}

export async function probeBackendHttpHealth(socketPath: string): Promise<{ ok: boolean; statusCode?: number; error?: string }> {
  let lastError: string | undefined;
  let lastStatusCode: number | undefined;
  for (const candidatePath of ['/health', '/api/health', '/']) {
    const res = await probeUnixHttp(socketPath, candidatePath);
    if (res.reachable) {
      const code = res.statusCode ?? 500;
      lastStatusCode = code;
      if (candidatePath !== '/' && code === 404) {
        continue;
      }
      if (code < 500) {
        return { ok: true, statusCode: code };
      }
      lastError = `Endpoint ${candidatePath} mengembalikan HTTP ${code}.`;
    } else if (res.error) {
      lastError = res.error;
    }
  }
  return {
    ok: false,
    ...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
    error: lastError || 'Server backend tidak merespons health check HTTP.',
  };
}

function cleanupBridgeDir(bridgeDir: string | null): void {
  if (!bridgeDir) return;
  try {
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
}

export function filterSafeBackendProxySetCookies(cookies: string[]): string[] {
  return cookies.filter((cookieStr) => {
    const rawName = cookieStr.split('=')[0]?.trim().toLowerCase() || '';
    const normalizedName = rawName.replace(/^__(?:host|secure)-/, '');
    return normalizedName !== 'carmen_session' && !normalizedName.startsWith('carmen_preview_');
  });
}

function truncateAtWordBoundary(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  const budget = Math.max(16, maxChars - 3);
  const slice = line.slice(0, budget);
  const lastSpace = slice.search(/\s+\S*$/);
  if (lastSpace > Math.floor(budget * 0.4)) {
    return `${slice.slice(0, lastSpace).trimEnd()}...`;
  }
  return `${slice.trimEnd()}...`;
}

/**
 * Formats backend exit stderr cleanly on line/word boundaries (preserving the leading error
 * headline and stack frame rather than slicing raw characters mid-token).
 */
export function formatBackendExitError(
  rawStderr: string,
  exitCodeOrSignal: number | string | null | undefined,
  secretValues: string[] = [],
  maxChars = 600
): string {
  const exitLabel = exitCodeOrSignal ?? 'unknown';
  const cleaned = scrubSecrets(rawStderr.replace(/\r\n?/g, '\n').trim(), secretValues);
  if (!cleaned) {
    return `Backend berhenti secara tak terduga (exit ${exitLabel}).`;
  }

  const lines = cleaned
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) {
    return `Backend berhenti secara tak terduga (exit ${exitLabel}).`;
  }

  const kept: string[] = [];
  let usedChars = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const separatorLen = kept.length > 0 ? 1 : 0;
    if (kept.length === 0 && line.length > maxChars) {
      kept.push(truncateAtWordBoundary(line, maxChars));
      break;
    }
    if (usedChars + separatorLen + line.length > maxChars) {
      break;
    }
    kept.push(line);
    usedChars += separatorLen + line.length;
  }

  const omittedCount = Math.max(0, lines.length - kept.length);
  const body =
    omittedCount > 0
      ? `${kept.join('\n')}\n...dan ${omittedCount} baris lainnya`
      : kept.join('\n');

  return `Backend berhenti (exit ${exitLabel}): ${body}`;
}

export class BackendRuntimeManager {
  getStatus(projectId: string): BackendRuntimeStatus {
    const rec = activeBackends.get(projectId);
    if (!rec) {
      return {
        projectId,
        status: 'stopped',
        pid: null,
        port: null,
        entryPoint: null,
        healthy: false,
        driver: null,
        startedAt: null,
        lastHealthCheckAt: null,
        restartCount: 0,
        lastError: null,
      };
    }
    return toPublicStatus(rec);
  }

  getLogs(projectId: string): string[] {
    return [...(activeBackends.get(projectId)?.logs ?? [])];
  }

  async hasRunnableBackend(projectId: string): Promise<boolean> {
    const existing = activeBackends.get(projectId);
    if (existing && (existing.status === 'running' || existing.status === 'starting')) {
      return true;
    }
    const files = await asyncDb.all<{ path: string; content: string }>(
      'SELECT path, content FROM project_files WHERE project_id = ? ORDER BY path ASC',
      projectId
    );
    const paths = files.map((f) => f.path);
    const pkgRow = files.find((f) => f.path === 'package.json');
    const entryRel = identifyBackendEntryFromFiles(paths, pkgRow?.content);
    if (!entryRel) return false;
    const entryRow = files.find((f) => f.path === entryRel);
    return Boolean(entryRow && entryRow.content.trim() && isBackendSourceRunnableServer(entryRow.content));
  }

  async checkHealth(projectId: string): Promise<BackendRuntimeStatus> {
    const rec = activeBackends.get(projectId);
    if (!rec || rec.status !== 'running' || !rec.socketPath) {
      return this.getStatus(projectId);
    }

    const childAlive =
      rec.handle && rec.handle.child.exitCode === null && rec.handle.child.signalCode === null;
    if (!childAlive) {
      rec.status = 'error';
      rec.healthy = false;
      rec.pid = null;
      rec.lastError = rec.lastError || 'Proses backend berhenti secara tidak terduga.';
      return toPublicStatus(rec);
    }

    const probe = await probeBackendHttpHealth(rec.socketPath);
    rec.lastHealthCheckAt = new Date().toISOString();
    if (!probe.ok) {
      rec.healthy = false;
      rec.status = 'error';
      rec.lastError = probe.error || 'Health check HTTP backend gagal.';
    } else {
      rec.healthy = true;
      rec.lastError = null;
    }
    return toPublicStatus(rec);
  }

  stopBackend(projectId: string): boolean {
    const rec = activeBackends.get(projectId);
    if (!rec) return false;

    const wasRunning = rec.status === 'running' || rec.status === 'starting';
    rec.stopping = true;
    rec.stopReason = 'user';
    if (rec.handle) {
      try {
        rec.handle.terminate('Backend stopped');
      } catch {
        // Best effort
      }
      const exitedAlready =
        rec.handle.child.exitCode !== null || rec.handle.child.signalCode !== null;
      if (exitedAlready) {
        try {
          rec.handle.cleanup();
        } catch {
          // Best effort
        }
        rec.handle = null;
      }
    }
    cleanupBridgeDir(rec.bridgeDir);
    rec.bridgeDir = null;
    rec.socketPath = null;
    rec.pid = null;
    rec.pgid = null;
    rec.port = null;
    rec.healthy = false;
    rec.status = 'stopped';
    if (wasRunning) {
      appendBackendLog(rec, 'warn', 'Backend proyek dihentikan.');
    }
    return wasRunning;
  }

  stopAllBackends(): void {
    for (const projectId of Array.from(activeBackends.keys())) {
      this.stopBackend(projectId);
    }
  }

  removeProject(projectId: string): void {
    this.stopBackend(projectId);
    activeBackends.delete(projectId);
    inflightStarts.delete(projectId);
    backendDepFailureStates.delete(projectId);
  }

  async invalidateOnFilesChanged(projectId: string, changedPaths: string[]): Promise<void> {
    const touchesDeps = changedPaths.some(
      (p) => p === 'package.json' || p === 'package-lock.json' || p === 'bun.lock' || p === 'bun.lockb'
    );
    if (touchesDeps) {
      backendDepFailureStates.delete(projectId);
    }
    const rec = activeBackends.get(projectId);
    if (!rec || rec.status === 'stopped') return;
    const touchesBackend = changedPaths.some(
      (p) =>
        p === 'package.json' ||
        p === 'schema.sql' ||
        p === rec.entryPoint ||
        p.startsWith('server/') ||
        p.startsWith('server.') ||
        p.startsWith('shared/') ||
        p.startsWith('api/')
    );
    if (touchesBackend) {
      this.stopBackend(projectId);
    }
  }

  getRunningSocketPath(projectId: string): string | null {
    const rec = activeBackends.get(projectId);
    if (
      rec &&
      rec.status === 'running' &&
      rec.socketPath &&
      rec.handle &&
      rec.handle.child.exitCode === null &&
      rec.handle.child.signalCode === null
    ) {
      return rec.socketPath;
    }
    return null;
  }

  async ensureRunning(
    projectId: string,
    options: {
      requireRunnable?: boolean;
      forceRestart?: boolean;
      depInstaller?: (id: string, opts?: { forceRetry?: boolean }) => Promise<DependencyInstallResult>;
      backoffMs?: number;
      maxDepAttempts?: number;
    } = {}
  ): Promise<BackendRuntimeStatus> {
    if (options.forceRestart) {
      backendDepFailureStates.delete(projectId);
      const priorInflight = inflightStarts.get(projectId);
      this.stopBackend(projectId);
      if (priorInflight) {
        await priorInflight.catch(() => {});
        this.stopBackend(projectId);
      }
    }

    const existing = activeBackends.get(projectId);
    if (
      !options.forceRestart &&
      existing &&
      existing.status === 'running' &&
      existing.socketPath &&
      existing.handle &&
      existing.handle.child.exitCode === null &&
      existing.handle.child.signalCode === null
    ) {
      return toPublicStatus(existing);
    }

    // Deduplicate in-flight startup per project
    const inflight = inflightStarts.get(projectId);
    if (inflight) {
      return inflight;
    }

    // Prevent endless repeated backend dependency install retries & log spam on polling/proxy hits
    if (!options.forceRestart && existing && existing.status === 'error') {
      const failState = backendDepFailureStates.get(projectId);
      const maxAttempts = options.maxDepAttempts ?? MAX_BACKEND_DEP_INSTALL_ATTEMPTS;
      if (failState && (failState.attempts >= maxAttempts || Date.now() < failState.nextRetryAt)) {
        return toPublicStatus(existing);
      }
    }

    const promise = this.startBackendInternal(projectId, options).finally(() => {
      if (inflightStarts.get(projectId) === promise) {
        inflightStarts.delete(projectId);
      }
    });
    inflightStarts.set(projectId, promise);
    return promise;
  }

  private async startBackendInternal(
    projectId: string,
    options: {
      requireRunnable?: boolean;
      depInstaller?: (id: string, opts?: { forceRetry?: boolean }) => Promise<DependencyInstallResult>;
      backoffMs?: number;
      maxDepAttempts?: number;
    } = {}
  ): Promise<BackendRuntimeStatus> {
    const prevRec = activeBackends.get(projectId);
    const prevRestarts = prevRec?.restartCount ?? 0;
    if (prevRec && (prevRec.status === 'running' || prevRec.status === 'starting')) {
      this.stopBackend(projectId);
    }

    const files = await asyncDb.all<{ path: string; content: string; hash: string }>(
      'SELECT path, content, hash FROM project_files WHERE project_id = ? ORDER BY path ASC',
      projectId
    );
    const paths = files.map((f) => f.path);
    const pkgRow = files.find((f) => f.path === 'package.json');
    const entryRel = identifyBackendEntryFromFiles(paths, pkgRow?.content);

    if (!entryRel) {
      const err = 'Entrypoint backend tidak ditemukan pada proyek.';
      return {
        projectId,
        status: 'stopped',
        pid: null,
        port: null,
        entryPoint: null,
        healthy: false,
        driver: null,
        startedAt: null,
        lastHealthCheckAt: null,
        restartCount: prevRestarts,
        lastError: options.requireRunnable ? err : null,
      };
    }

    const entryRow = files.find((f) => f.path === entryRel);
    if (!entryRow || !entryRow.content.trim()) {
      const err = `File backend "${entryRel}" kosong atau tidak ditemukan.`;
      return {
        projectId,
        status: 'error',
        pid: null,
        port: null,
        entryPoint: entryRel,
        healthy: false,
        driver: null,
        startedAt: null,
        lastHealthCheckAt: null,
        restartCount: prevRestarts,
        lastError: err,
      };
    }

    if (options.requireRunnable === false && !isBackendSourceRunnableServer(entryRow.content)) {
      return {
        projectId,
        status: 'stopped',
        pid: null,
        port: null,
        entryPoint: entryRel,
        healthy: false,
        driver: null,
        startedAt: null,
        lastHealthCheckAt: null,
        restartCount: prevRestarts,
        lastError: null,
      };
    }

    let pkgParsed: { type?: string; scripts?: Record<string, string> } | null = null;
    if (pkgRow) {
      try {
        pkgParsed = JSON.parse(pkgRow.content) as { type?: string; scripts?: Record<string, string> };
      } catch (err) {
        const msg = `package.json tidak valid JSON: ${err instanceof Error ? err.message : String(err)}`;
        return {
          projectId,
          status: 'error',
          pid: null,
          port: null,
          entryPoint: entryRel,
          healthy: false,
          driver: null,
          startedAt: null,
          lastHealthCheckAt: null,
          restartCount: prevRestarts,
          lastError: msg,
        };
      }
    }

    const rec: InternalBackendRecord = {
      projectId,
      status: 'starting',
      pid: null,
      pgid: null,
      runId: null,
      driver: null,
      port: null,
      socketPath: null,
      bridgeDir: null,
      entryPoint: entryRel,
      builtEntry: null,
      startedAt: prevRec?.startedAt ?? null,
      lastHealthCheckAt: null,
      healthy: false,
      lastError: null,
      restartCount: prevRec ? prevRestarts + (prevRec.startedAt ? 1 : 0) : 0,
      sourceHash: null,
      logs: prevRec?.logs ?? [],
      handle: null,
      secretValues: [],
      stopping: false,
      stopReason: null,
    };
    activeBackends.set(projectId, rec);

    // 1. Sync workspace to disk and validate/sync tenant schema.sql before starting backend
    const workspaceDir = await projectRuntime.syncWorkspaceToDiskAsync(projectId);
    const schemaSync = await projectRuntime.syncSchemaAsync(projectId);
    if (!schemaSync.ok) {
      const errMsg = schemaSync.error || 'Skema SQL ditolak oleh kebijakan isolasi skema PostgreSQL.';
      rec.status = 'error';
      rec.lastError = errMsg;
      appendBackendLog(rec, 'error', errMsg);
      return toPublicStatus(rec);
    }

    // 2. Install isolated dependencies when package.json declares missing runtime packages
    const pkgHash = pkgRow?.hash ?? null;
    const prevFail = backendDepFailureStates.get(projectId);
    const maxAttempts = options.maxDepAttempts ?? MAX_BACKEND_DEP_INSTALL_ATTEMPTS;
    const baseBackoffMs = options.backoffMs ?? BACKEND_DEP_INSTALL_BACKOFF_MS;
    const isRetryAfterBackoff = Boolean(prevFail && prevFail.packageHash === pkgHash && prevFail.attempts < maxAttempts);

    const runDepInstall =
      options.depInstaller ??
      ((id: string, opts?: { forceRetry?: boolean }) =>
        ensureProjectDependenciesInstalled(id, {
          ...opts,
          includeHostProvided: true,
          onProgress: (msg) => appendBackendLog(rec, 'info', msg),
        }));
    const depInstall = await runDepInstall(projectId, isRetryAfterBackoff ? { forceRetry: true } : undefined);
    if (!depInstall.ok) {
      const nextAttempts =
        prevFail && prevFail.packageHash === pkgHash ? prevFail.attempts + 1 : 1;
      const now = Date.now();
      const backoffMs = baseBackoffMs * Math.pow(2, Math.max(0, nextAttempts - 1));
      const cleanCause =
        formatNpmInstallDiagnostics(depInstall.error || '', '', undefined) ||
        depInstall.error ||
        'unknown error';
      const exhaustedNote =
        nextAttempts >= maxAttempts
          ? ` (dihentikan setelah ${nextAttempts}/${maxAttempts} percobaan; ubah package.json atau klik Restart setelah kendala diperbaiki)`
          : ` (percobaan ${nextAttempts}/${maxAttempts}; coba ulang otomatis tertunda ${Math.round(backoffMs / 1000)} dtk)`;
      const formattedErr = `Instalasi dependensi backend gagal: ${cleanCause}${exhaustedNote}`;

      backendDepFailureStates.set(projectId, {
        attempts: nextAttempts,
        lastAttemptAt: now,
        nextRetryAt: nextAttempts >= maxAttempts ? Number.POSITIVE_INFINITY : now + backoffMs,
        lastError: formattedErr,
        packageHash: pkgHash,
      });

      rec.status = 'error';
      rec.lastError = formattedErr;
      if (prevRec?.lastError !== formattedErr) {
        appendBackendLog(rec, 'error', formattedErr);
      }
      return toPublicStatus(rec);
    }
    backendDepFailureStates.delete(projectId);

    // 3. Build backend (npm run build:server or confined TypeScript esbuild)
    const buildOut = await prepareExecutableEntry(projectId, workspaceDir, entryRel, pkgParsed);
    if (!buildOut.ok || !buildOut.executableRel) {
      rec.status = 'error';
      rec.lastError = buildOut.error || 'Gagal menyiapkan entrypoint backend.';
      appendBackendLog(rec, 'error', rec.lastError);
      return toPublicStatus(rec);
    }
    rec.builtEntry = buildOut.executableRel;

    const launcherRel = writeBackendLauncherScript(workspaceDir);

    // 4. Allocate unique internal port & isolated Unix domain bridge dir
    const port = await allocateUniqueBackendPort(projectId);
    const bridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), `carmen-run-${projectId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16)}-`));
    const hostSockPath = path.join(bridgeDir, 'backend.sock');
    const caps = detectSandboxIsolation();
    const containerSockPath =
      caps.driver === 'docker' || caps.driver === 'podman' ? '/run/carmen/backend.sock' : hostSockPath;

    if (caps.driver === 'docker' || caps.driver === 'podman') {
      const imageReady = await ensureContainerImageReadyAsync({
        driver: caps.driver,
        onPulling: (img) => {
          appendBackendLog(rec, 'info', `Menyiapkan sandbox (mengunduh image ${img})...`);
        },
      });
      if (!imageReady.ready) {
        cleanupBridgeDir(bridgeDir);
        rec.status = 'error';
        rec.lastError =
          imageReady.error ||
          `SANDBOX_IMAGE_PULL_FAILED: Image sandbox "${imageReady.image}" tidak siap (${caps.driver}).`;
        appendBackendLog(rec, 'error', rec.lastError);
        return toPublicStatus(rec);
      }
    }

    const { tmpDir, npmCacheDir } = getWorkspacePaths(projectId);
    let baseEnv: NodeJS.ProcessEnv;
    let secretValues: string[];
    try {
      const built = await buildSanitizedChildEnvAsync(projectId, workspaceDir, tmpDir, npmCacheDir);
      baseEnv = built.env;
      secretValues = built.secretValues;
    } catch (envErr) {
      cleanupBridgeDir(bridgeDir);
      rec.bridgeDir = null;
      rec.socketPath = null;
      rec.port = null;
      rec.status = 'error';
      rec.healthy = false;
      rec.lastError = envErr instanceof Error ? envErr.message : String(envErr);
      appendBackendLog(rec, 'error', rec.lastError);
      throw envErr;
    }
    rec.secretValues = secretValues;

    const childEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      PORT: String(port),
      HOST: '127.0.0.1',
      PG_TENANT_SCHEMA: `tenant_${projectId.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 48)}`,
    };

    rec.port = port;
    rec.bridgeDir = bridgeDir;
    rec.socketPath = hostSockPath;

    if (rec.stopping || activeBackends.get(projectId) !== rec) {
      cleanupBridgeDir(bridgeDir);
      rec.bridgeDir = null;
      rec.socketPath = null;
      rec.port = null;
      rec.status = 'stopped';
      return toPublicStatus(rec);
    }

    const limits = getSandboxResourceLimits();
    const maxProcs = getSandboxProcessLimit();

    let handle: IsolatedSpawnHandle;
    try {
      handle = spawnIsolatedProcess({
        projectId,
        bin: 'node',
        args: [launcherRel, String(port), containerSockPath, buildOut.executableRel],
        workspaceDir,
        tmpDir,
        env: childEnv,
        timeoutMs: 0,
        cpuLimitSeconds: getCpuLimitSeconds(),
        allowNetwork: false,
        memoryLimitMb: limits.memoryLimitMb,
        maxProcs,
        hostBridgeDir: bridgeDir,
        label: `backend:${entryRel}`,
      });
    } catch (err) {
      cleanupBridgeDir(bridgeDir);
      rec.bridgeDir = null;
      rec.socketPath = null;
      rec.port = null;
      rec.status = 'error';
      rec.lastError = err instanceof Error ? err.message : 'Gagal menjalankan proses backend terisolasi.';
      appendBackendLog(rec, 'error', rec.lastError);
      return toPublicStatus(rec);
    }

    rec.handle = handle;
    rec.driver = handle.driver;
    rec.runId = handle.runId;
    rec.pid = handle.child.pid ?? null;
    rec.pgid = handle.child.pid ?? null;
    rec.startedAt = new Date().toISOString();

    appendBackendLog(rec, 'info', `Menjalankan backend ${entryRel} pada port internal ${port} (${handle.driver})...`);

    let stderrBuffer = '';
    const MAX_STDERR_CAPTURE_BYTES = 32_768;
    handle.child.stdout?.on('data', (chunk: Buffer) => {
      appendBackendLog(rec, 'info', chunk.toString('utf8'));
    });
    handle.child.stderr?.on('data', (chunk: Buffer) => {
      const rawTxt = chunk.toString('utf8');
      const filtered = stripContainerPullProgressLines(rawTxt).cleaned;
      if (!filtered) return;
      if (stderrBuffer.length < MAX_STDERR_CAPTURE_BYTES) {
        const remaining = MAX_STDERR_CAPTURE_BYTES - stderrBuffer.length;
        stderrBuffer += `${filtered}\n`.slice(0, remaining);
      }
      appendBackendLog(rec, 'error', filtered);
    });

    let exitedEarly: { code: number | null; signal: string | null } | null = null;
    handle.child.once('close', (code, signal) => {
      exitedEarly = { code, signal };
      const quota = handle.getQuotaExceededReason();
      try {
        handle.cleanup();
      } catch {
        // Best effort
      }
      if (rec.handle !== null && rec.handle !== handle) {
        return;
      }
      cleanupBridgeDir(rec.bridgeDir);
      rec.bridgeDir = null;
      rec.socketPath = null;
      rec.handle = null;
      rec.pid = null;
      rec.pgid = null;
      rec.port = null;
      rec.healthy = false;
      if (rec.stopping) {
        rec.status = rec.stopReason === 'timeout' ? 'error' : 'stopped';
        return;
      }
      rec.status = 'error';
      if (quota === 'memory-limit') {
        rec.lastError = `Backend melebihi kuota memori (${limits.memoryLimitMb} MB) dan dihentikan.`;
      } else if (quota === 'process-limit') {
        rec.lastError = `Backend melebihi batas jumlah proses (${maxProcs}) dan dihentikan.`;
      } else {
        rec.lastError = formatBackendExitError(stderrBuffer, code ?? signal ?? 'unknown', rec.secretValues);
      }
    });

    // Wait for real HTTP listener readiness over the project-private Unix socket bridge
    const deadline = Date.now() + BACKEND_STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (exitedEarly !== null || rec.stopping) {
        break;
      }
      if (fs.existsSync(hostSockPath)) {
        const health = await probeBackendHttpHealth(hostSockPath);
        if (exitedEarly !== null || rec.stopping || activeBackends.get(projectId) !== rec) {
          break;
        }
        if (health.ok) {
          rec.status = 'running';
          rec.healthy = true;
          rec.lastError = null;
          rec.lastHealthCheckAt = new Date().toISOString();
          appendBackendLog(rec, 'success', `Backend siap dan lolos HTTP health check (HTTP ${health.statusCode}).`);
          return toPublicStatus(rec);
        }
      }
      await new Promise((r) => setTimeout(r, 60));
    }

    if (exitedEarly === null && !rec.stopping) {
      rec.lastError = `Timeout (${Math.round(BACKEND_STARTUP_TIMEOUT_MS / 1000)}s) menunggu backend mendengarkan HTTP di port ${port}.`;
      rec.stopReason = 'timeout';
      rec.stopping = true;
      try {
        handle.terminate('Startup health check timeout');
      } catch {
        // Best effort
      }
      const exitedAlready = handle.child.exitCode !== null || handle.child.signalCode !== null;
      if (exitedAlready) {
        try {
          handle.cleanup();
        } catch {
          // Best effort
        }
        rec.handle = null;
      }
      cleanupBridgeDir(rec.bridgeDir);
      rec.bridgeDir = null;
      rec.socketPath = null;
      rec.pid = null;
      rec.pgid = null;
      rec.port = null;
      rec.status = 'error';
      rec.healthy = false;
      appendBackendLog(rec, 'error', rec.lastError);
    }

    return toPublicStatus(rec);
  }

  buildSafeProxyForwardHeaders(
    req: Request,
    targetPort: number,
    carmenSessionToken?: string | null
  ): http.OutgoingHttpHeaders {
    const forwardHeaders: http.OutgoingHttpHeaders = {};
    const normalizedCarmenToken = typeof carmenSessionToken === 'string' ? carmenSessionToken.trim() : '';

    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue;
      const lower = key.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'connection' ||
        lower === 'content-length' ||
        lower === 'transfer-encoding' ||
        lower === 'keep-alive' ||
        lower === 'upgrade' ||
        lower === 'proxy-authorization' ||
        lower === 'proxy-connection' ||
        lower === 'te' ||
        lower === 'trailer' ||
        lower.startsWith('x-carmen-')
      ) {
        continue;
      }
      if (lower === 'cookie') {
        const rawCookie = Array.isArray(val) ? val.join('; ') : String(val);
        const filtered = rawCookie
          .split(';')
          .map((c) => c.trim())
          .filter((c) => {
            if (!c) return false;
            const eqIdx = c.indexOf('=');
            const rawName = (eqIdx >= 0 ? c.slice(0, eqIdx) : c).trim().toLowerCase();
            const normalizedName = rawName.replace(/^__(?:host|secure)-/, '');
            if (normalizedName === 'carmen_session' || normalizedName.startsWith('carmen_preview_')) {
              return false;
            }
            return true;
          })
          .join('; ');
        if (filtered) forwardHeaders.cookie = filtered;
        continue;
      }
      if (lower === 'authorization' && normalizedCarmenToken) {
        const rawAuth = Array.isArray(val) ? val[0] : String(val);
        const match = rawAuth.trim().match(/^Bearer\s+(.+)$/i);
        if (match && match[1].trim() === normalizedCarmenToken) {
          continue;
        }
      }
      forwardHeaders[lower] = val;
    }
    forwardHeaders.host = `127.0.0.1:${targetPort || 3000}`;
    return forwardHeaders;
  }

  async proxyHttpRequest(
    projectId: string,
    req: Request,
    res: Response,
    targetApiPathWithQuery: string,
    options?: { carmenSessionToken?: string | null }
  ): Promise<void> {
    const state = await this.ensureRunning(projectId, { requireRunnable: true });
    const rec = activeBackends.get(projectId);

    if (state.status !== 'running' || !rec?.socketPath) {
      res.status(502).json({
        error: state.lastError || 'Server backend proyek tidak aktif.',
        backendStatus: state.status,
      });
      return;
    }

    const forwardHeaders = this.buildSafeProxyForwardHeaders(
      req,
      rec.port || 3000,
      options?.carmenSessionToken
    );

    let bodyPayload: Buffer | null = null;
    const reqWithRaw = req as Request & { rawBody?: Buffer };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (Buffer.isBuffer(reqWithRaw.rawBody)) {
        bodyPayload = reqWithRaw.rawBody;
      } else if (req.readableEnded && req.body !== undefined) {
        if (Buffer.isBuffer(req.body)) {
          bodyPayload = req.body;
        } else if (typeof req.body === 'string') {
          bodyPayload = Buffer.from(req.body, 'utf8');
        } else if (
          req.body !== null &&
          typeof req.body === 'object' &&
          (Array.isArray(req.body) ||
            Object.keys(req.body as Record<string, unknown>).length > 0 ||
            String(forwardHeaders['content-type'] || '').toLowerCase().includes('application/json'))
        ) {
          bodyPayload = Buffer.from(JSON.stringify(req.body), 'utf8');
          if (!forwardHeaders['content-type']) {
            forwardHeaders['content-type'] = 'application/json';
          }
        }
      }
    }

    if (bodyPayload !== null) {
      forwardHeaders['content-length'] = String(bodyPayload.length);
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        res.off('close', onClientClose);
        resolve();
      };

      const proxyReq = http.request(
        {
          socketPath: rec.socketPath!,
          path: targetApiPathWithQuery,
          method: req.method,
          headers: forwardHeaders,
          timeout: BACKEND_PROXY_TIMEOUT_MS,
        },
        (proxyRes) => {
          if (!res.headersSent) {
            res.status(proxyRes.statusCode || 200);
            for (const [hk, hv] of Object.entries(proxyRes.headers)) {
              if (hv === undefined) continue;
              const lower = hk.toLowerCase();
              if (
                lower === 'transfer-encoding' ||
                lower === 'connection' ||
                lower === 'keep-alive' ||
                lower === 'upgrade' ||
                lower === 'content-security-policy' ||
                lower === 'content-security-policy-report-only' ||
                lower.startsWith('access-control-allow-') ||
                lower === 'access-control-expose-headers'
              ) {
                continue;
              }
              if (lower === 'set-cookie') {
                const safeCookies = filterSafeBackendProxySetCookies(Array.isArray(hv) ? hv : [String(hv)]);
                if (safeCookies.length > 0) {
                  res.setHeader(hk, safeCookies);
                }
                continue;
              }
              res.setHeader(hk, hv);
            }
          }
          proxyRes.pipe(res);
          proxyRes.once('end', done);
          proxyRes.once('error', () => {
            if (!res.headersSent) {
              res.status(502).json({ error: 'Stream respons backend terputus.' });
            } else if (!res.writableEnded) {
              res.destroy();
            }
            done();
          });
        }
      );

      const onClientClose = () => {
        if (!res.writableEnded) {
          proxyReq.destroy();
          done();
        }
      };
      res.once('close', onClientClose);

      proxyReq.once('timeout', () => {
        proxyReq.destroy(new Error('Proxy request timeout'));
        if (!res.headersSent) {
          res.status(504).json({ error: 'Timeout menunggu respons backend proyek.' });
        } else if (!res.writableEnded) {
          res.destroy();
        }
        done();
      });

      proxyReq.once('error', (err) => {
        if (!res.headersSent) {
          res.status(502).json({
            error: `Gagal menghubungi backend proyek: ${scrubSecrets(err.message, rec.secretValues)}`,
          });
        } else if (!res.writableEnded) {
          res.destroy();
        }
        done();
      });

      if (bodyPayload !== null) {
        proxyReq.end(bodyPayload);
      } else if (req.method !== 'GET' && req.method !== 'HEAD' && req.readable && !req.readableEnded) {
        req.pipe(proxyReq);
      } else {
        proxyReq.end();
      }
    });
  }
}

export const backendRuntimeManager = new BackendRuntimeManager();

registerBackendLifecycleHooks({
  stopProject: (projectId: string) => backendRuntimeManager.stopBackend(projectId),
  stopAll: () => backendRuntimeManager.stopAllBackends(),
});
