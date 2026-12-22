import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Browser, BrowserType } from 'playwright-core';
import { normalizeProjectPath, scrubSecrets } from '../security';
import { backendRuntimeManager } from './backendRuntime';
import { servePreviewStaticAsset } from './preview';
import { AsyncSemaphore } from './resourceBudget';
import { projectRuntime } from './sandbox';

const browserVerifySemaphore = new AsyncSemaphore(() => 2);
export const MAX_PROXY_REQUEST_BYTES = 512 * 1024;
export const MAX_PROXY_RESPONSE_BYTES = 2 * 1024 * 1024;

let cachedChromiumLoader: Promise<BrowserType | null> | null = null;

async function loadPlaywrightChromium(): Promise<BrowserType | null> {
  if (!cachedChromiumLoader) {
    cachedChromiumLoader = import('playwright-core')
      .then((mod) => mod.chromium ?? null)
      .catch(() => null);
  }
  return await cachedChromiumLoader;
}

export type BrowserVerificationStatus = 'PASS' | 'FAIL' | 'BLOCKED';
export type BrowserSandboxMode = 'chromium-sandbox' | 'no-sandbox-fallback';

export interface BrowserVerificationCheck {
  name: string;
  status: 'PASS' | 'FAIL' | 'WARN';
  detail: string;
}

export interface BrowserVerificationReport {
  status: BrowserVerificationStatus;
  projectId: string;
  checkedAt: string;
  durationMs: number;
  httpStatus: number;
  title: string;
  routePath: string;
  sandboxMode?: BrowserSandboxMode;
  blockedReason?: string;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: Array<{ url: string; status: number }>;
  blockedExternalRequests: string[];
  brokenImages: string[];
  blankRoot: boolean;
  desktopOverflowPx: number;
  mobileOverflowPx: number;
  interactiveCounts: {
    buttons: number;
    links: number;
    inputs: number;
    forms: number;
  };
  checks: BrowserVerificationCheck[];
  summary: string;
  screenshotDataUrl?: string;
}

export interface VerifyProjectBrowserOptions {
  routePath?: string;
  timeoutMs?: number;
  captureScreenshot?: boolean;
  activeSecrets?: string[];
  chromiumExecutablePath?: string | null;
  signal?: AbortSignal;
}

const DEFAULT_VERIFY_TIMEOUT_MS = 18_000;
const MAX_VERIFY_TIMEOUT_MS = 35_000;
const MAX_CAPTURE_SCREENSHOT_BYTES = 300 * 1024;
const MAX_COLLECTED_ITEMS = 20;

const ALLOWED_CHROMIUM_ENV_KEYS = [
  'PATH',
  'LANG',
  'LC_ALL',
  'TZ',
  'DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'FONTCONFIG_PATH',
  'FONTCONFIG_FILE',
] as const;

/**
 * Builds a minimal allowlisted environment for the headless Chromium worker so host secrets
 * (`CARMEN_MASTER_KEY`, `ENCRYPTION_SECRET`, `SESSION_SECRET`, `DATABASE_URL`, provider API keys)
 * are never inherited by untrusted browser renderer processes (C-01).
 */
export function buildIsolatedChromiumEnv(
  profileDir: string,
  sourceEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const cleanEnv: Record<string, string> = {
    PATH: sourceEnv.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: profileDir,
    TMPDIR: profileDir,
    XDG_CONFIG_HOME: path.join(profileDir, '.config'),
    XDG_CACHE_HOME: path.join(profileDir, '.cache'),
  };
  for (const key of ALLOWED_CHROMIUM_ENV_KEYS) {
    const val = sourceEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      cleanEnv[key] = val;
    }
  }
  return cleanEnv;
}

/**
 * Constructs hardened Chromium flags with OS-level network egress blackholing (proxy to dead
 * loopback port 1, bypassing ONLY 127.0.0.1) and native Chromium sandbox enabled by default (C-01).
 */
export function buildHardenedChromiumArgs(options?: {
  disableSandbox?: boolean;
  allowedLoopbackPort?: number;
}): string[] {
  const bypassTarget =
    typeof options?.allowedLoopbackPort === 'number' &&
    Number.isInteger(options.allowedLoopbackPort) &&
    options.allowedLoopbackPort >= 1 &&
    options.allowedLoopbackPort <= 65535
      ? `127.0.0.1:${options.allowedLoopbackPort}`
      : '127.0.0.1';
  const args = [
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-component-update',
    '--no-first-run',
    '--mute-audio',
    '--disable-features=Translate',
    // Belt-and-suspenders OS-level egress restriction backing Playwright's context.route():
    // any non-loopback connection attempt from Chromium fails closed at dead loopback port 1.
    '--proxy-server=http://127.0.0.1:1',
    `--proxy-bypass-list=${bypassTarget}`,
  ];
  if (options?.disableSandbox) {
    args.unshift('--no-sandbox');
  }
  return args;
}

function isChromiumSandboxUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no usable sandbox|setuid|suid sandbox|clone_newuser|operation not permitted|running as root without --no-sandbox|namespace|seccomp/i.test(
    msg
  );
}

export function resolveHeadlessChromiumExecutable(
  overridePath?: string | null,
  playwrightChromium?: BrowserType | null
): string | null {
  if (overridePath === '') return null;
  if (typeof overridePath === 'string' && overridePath.trim()) {
    return fs.existsSync(overridePath.trim()) ? overridePath.trim() : null;
  }
  const candidates = [
    process.env.CHROMIUM_PATH,
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
    '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  if (playwrightChromium) {
    try {
      const playwrightPath = playwrightChromium.executablePath();
      if (playwrightPath && fs.existsSync(playwrightPath)) {
        return playwrightPath;
      }
    } catch {
      // Playwright executable lookup failed — return null so caller marks BLOCKED honestly
    }
  }
  return null;
}

function normalizeRoutePath(raw?: string): string {
  const cleaned = String(raw || '/')
    .trim()
    .replace(/\\+/g, '/');
  if (!cleaned || cleaned === '/') return '/';
  const withoutHash = cleaned.split('#')[0] || '/';
  const withLeadingSlash = withoutHash.startsWith('/') ? withoutHash : `/${withoutHash}`;
  if (withLeadingSlash.includes('..') || withLeadingSlash.includes('\0')) return '/';
  return withLeadingSlash.slice(0, 200);
}

export class ProxyPayloadLimitError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ProxyPayloadLimitError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Proxies an HTTP request to a project backend with strict fail-closed request (512 KB -> 413)
 * and response (2 MB -> 502) byte limits, timeout handling (504), and client-abort cleanup (C-02).
 * Never silently truncates payloads or returns partial JSON as HTTP 200.
 */
export async function proxyBackendApiRequestWithLimits(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  target: { socketPath?: string | null; port?: number | null; path: string };
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  timeoutMs?: number;
}): Promise<void> {
  const {
    req,
    res,
    target,
    maxRequestBytes = MAX_PROXY_REQUEST_BYTES,
    maxResponseBytes = MAX_PROXY_RESPONSE_BYTES,
    timeoutMs = 5_000,
  } = params;

  const method = (req.method || 'GET').toUpperCase();
  const declaredContentLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredContentLength) && declaredContentLength > maxRequestBytes) {
    req.resume();
    res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(
      JSON.stringify({
        error: `Request payload exceeds ${Math.round(maxRequestBytes / 1024)} KB proxy limit.`,
        code: 'PAYLOAD_TOO_LARGE',
      })
    );
    return;
  }

  let reqBody: Buffer | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks: Buffer[] = [];
    let reqBytes = 0;
    try {
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        reqBytes += buf.byteLength;
        if (reqBytes > maxRequestBytes) {
          req.resume();
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(
            JSON.stringify({
              error: `Request payload exceeds ${Math.round(maxRequestBytes / 1024)} KB proxy limit.`,
              code: 'PAYLOAD_TOO_LARGE',
            })
          );
          return;
        }
        chunks.push(buf);
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Malformed or aborted request stream.', code: 'BAD_REQUEST' }));
      }
      return;
    }
    if (chunks.length > 0) {
      reqBody = Buffer.concat(chunks);
    }
  }

  try {
    const upstream = await new Promise<{ status: number; contentType: string; body: Buffer }>((resolve, reject) => {
      let settled = false;
      const finish = (err: Error | null, result?: { status: number; contentType: string; body: Buffer }) => {
        if (settled) return;
        settled = true;
        res.off('close', onClientClose);
        if (err) reject(err);
        else resolve(result!);
      };

      const reqOpts: http.RequestOptions = target.socketPath
        ? {
            socketPath: target.socketPath,
            path: target.path,
            method,
            headers: {
              host: `127.0.0.1:${target.port || 3000}`,
              accept: String(req.headers.accept || '*/*'),
              ...(req.headers['content-type'] ? { 'content-type': String(req.headers['content-type']) } : {}),
              ...(reqBody ? { 'content-length': String(reqBody.byteLength) } : {}),
            },
            timeout: timeoutMs,
          }
        : {
            hostname: '127.0.0.1',
            port: target.port!,
            path: target.path,
            method,
            headers: {
              accept: String(req.headers.accept || '*/*'),
              ...(req.headers['content-type'] ? { 'content-type': String(req.headers['content-type']) } : {}),
              ...(reqBody ? { 'content-length': String(reqBody.byteLength) } : {}),
            },
            timeout: timeoutMs,
          };

      const proxyReq = http.request(reqOpts, (up) => {
        const declaredUpLen = Number(up.headers['content-length']);
        if (Number.isFinite(declaredUpLen) && declaredUpLen > maxResponseBytes) {
          finish(
            new ProxyPayloadLimitError(
              502,
              'UPSTREAM_RESPONSE_TOO_LARGE',
              `Upstream response exceeds ${Math.round(maxResponseBytes / (1024 * 1024))} MB proxy limit.`
            )
          );
          up.destroy();
          proxyReq.destroy();
          return;
        }
        const bodyChunks: Buffer[] = [];
        let total = 0;
        up.on('data', (d: Buffer | string) => {
          if (settled) return;
          const b = Buffer.isBuffer(d) ? d : Buffer.from(d);
          if (total + b.byteLength > maxResponseBytes) {
            finish(
              new ProxyPayloadLimitError(
                502,
                'UPSTREAM_RESPONSE_TOO_LARGE',
                `Upstream response exceeds ${Math.round(maxResponseBytes / (1024 * 1024))} MB proxy limit.`
              )
            );
            up.destroy();
            proxyReq.destroy();
            return;
          }
          bodyChunks.push(b);
          total += b.byteLength;
        });
        up.on('end', () => {
          finish(null, {
            status: up.statusCode || 502,
            contentType: String(up.headers['content-type'] || 'application/json; charset=utf-8'),
            body: Buffer.concat(bodyChunks),
          });
        });
        up.on('aborted', () => {
          finish(new ProxyPayloadLimitError(502, 'UPSTREAM_ABORTED', 'Upstream backend closed response prematurely.'));
        });
        up.on('error', (err) => finish(err));
      });

      const onClientClose = () => {
        if (!settled && !res.writableEnded) {
          finish(new ProxyPayloadLimitError(499, 'CLIENT_CLOSED', 'Client closed connection during proxy request.'));
          proxyReq.destroy();
        }
      };
      res.on('close', onClientClose);

      proxyReq.on('timeout', () => {
        finish(new ProxyPayloadLimitError(504, 'UPSTREAM_TIMEOUT', 'Project backend API timed out during browser verification.'));
        proxyReq.destroy();
      });
      proxyReq.on('error', (err) => finish(err));
      if (reqBody) proxyReq.write(reqBody);
      proxyReq.end();
    });

    if (!res.writableEnded) {
      res.writeHead(upstream.status, {
        'Content-Type': upstream.contentType,
        'Cache-Control': 'no-store',
      });
      res.end(upstream.body);
    }
  } catch (err) {
    if (res.writableEnded) return;
    if (err instanceof ProxyPayloadLimitError) {
      if (err.statusCode === 499) return;
      res.writeHead(err.statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: err.message, code: err.code }));
      return;
    }
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Project backend unreachable during browser verification.', code: 'UPSTREAM_UNREACHABLE' }));
  }
}

/**
 * Starts an ephemeral loopback-only (`127.0.0.1:0`) preview server dedicated to a single isolated
 * browser verification run. Never exposes CARMEN's main server, session cookies, or host secrets.
 */
async function startEphemeralPreviewServer(
  projectId: string,
  activeSecrets: string[]
): Promise<{ server: http.Server; origin: string; previewBasePath: string }> {
  const previewBasePath = `/preview/${encodeURIComponent(projectId)}/`;
  const bridgeNonce = crypto.randomBytes(12).toString('hex');

  const server = http.createServer(async (req, res) => {
    try {
      const rawUrl = req.url || '/';
      const parsed = new URL(rawUrl, 'http://127.0.0.1');
      const pathname = parsed.pathname;

      if (pathname === '/' || pathname === previewBasePath.slice(0, -1)) {
        res.writeHead(302, { Location: previewBasePath });
        res.end();
        return;
      }

      if (!pathname.startsWith(previewBasePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }

      const subPath = pathname.slice(previewBasePath.length).replace(/^\/+/, '');

      // Handle local project `./api/*` requests safely without touching CARMEN host APIs or cookies
      if (subPath === 'api' || subPath.startsWith('api/')) {
        const apiRest = subPath.slice(4);
        const backendStatus = backendRuntimeManager.getStatus(projectId);
        const backendSocket = backendRuntimeManager.getRunningSocketPath(projectId);
        if (backendStatus.status === 'running' && backendSocket) {
          await proxyBackendApiRequestWithLimits({
            req,
            res,
            target: {
              socketPath: backendSocket,
              port: backendStatus.port,
              path: `/api/${apiRest}${parsed.search}`,
            },
          });
          return;
        }

        if (apiRest === 'health') {
          const tables = await projectRuntime.inspectDatabaseAsync(projectId).catch(() => []);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: true, status: 'running', tables: tables.map((t) => t.name) }));
          return;
        }

        // Read-only SQLite table preview support for schema.sql CRUD apps
        if ((req.method || 'GET').toUpperCase() === 'GET' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(apiRest)) {
          const tables = await projectRuntime.inspectDatabaseAsync(projectId).catch(() => []);
          const foundTable = tables.find((t) => t.name.toLowerCase() === apiRest.toLowerCase());
          if (foundTable) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ rows: foundTable.rows, items: foundTable.rows, data: foundTable.rows }));
            return;
          }
        }

        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: `API endpoint /api/${apiRest} not available in static preview.` }));
        return;
      }

      let decodedSubPath = subPath;
      if (decodedSubPath) {
        try {
          decodedSubPath = decodeURIComponent(decodedSubPath);
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Path pratinjau tidak valid.');
          return;
        }
      }
      const cleanedSub = decodedSubPath ? normalizeProjectPath(decodedSubPath) : 'index.html';
      if (!cleanedSub) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Path pratinjau tidak valid.');
        return;
      }
      const served = await servePreviewStaticAsset({
        projectId,
        cleanedSub,
        previewBasePath,
        token: '',
        bridgeOptions: {
          bridgeNonce,
          parentOrigin: 'http://127.0.0.1',
        },
        deferMissingDependencyInstall: true,
      });

      const body =
        typeof served.body === 'string'
          ? Buffer.from(scrubSecrets(served.body, activeSecrets), 'utf8')
          : served.body;

      res.writeHead(served.status, {
        'Content-Type': served.contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(body);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(scrubSecrets(err instanceof Error ? err.message : 'Preview verification error', activeSecrets));
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    server,
    origin: `http://127.0.0.1:${addr.port}`,
    previewBasePath,
  };
}

/**
 * Verifies a generated CARMEN user project inside an isolated headless Chromium session.
 *
 * Security invariants:
 * - Sanitized environment allowlist (zero host DB credentials, master keys, or provider keys).
 * - Chromium native sandbox enabled by default with controlled fallback only on unsupported kernels.
 * - Zero `carmen_session` cookies, OS-level proxy blackhole + strict Playwright route interception.
 * - Honest 3-state reporting (`PASS | FAIL | BLOCKED`) + explicit `WARN` for blocked external deps.
 */
export async function verifyProjectInBrowserAsync(
  projectId: string,
  options: VerifyProjectBrowserOptions = {}
): Promise<BrowserVerificationReport> {
  const startedAt = Date.now();
  const checkedAt = new Date().toISOString();
  const routePath = normalizeRoutePath(options.routePath);
  const timeoutMs = Math.max(4_000, Math.min(MAX_VERIFY_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS));
  const activeSecrets = options.activeSecrets ?? [];

  const playwrightChromium = await loadPlaywrightChromium();
  if (!playwrightChromium) {
    return {
      status: 'BLOCKED',
      projectId,
      checkedAt,
      durationMs: Date.now() - startedAt,
      httpStatus: 0,
      title: '',
      routePath,
      blockedReason:
        'Paket playwright-core tidak tersedia di lingkungan runtime server. Pasang dependency playwright-core untuk menjalankan verify_browser.',
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      blockedExternalRequests: [],
      brokenImages: [],
      blankRoot: false,
      desktopOverflowPx: 0,
      mobileOverflowPx: 0,
      interactiveCounts: { buttons: 0, links: 0, inputs: 0, forms: 0 },
      checks: [
        {
          name: 'browser_runtime',
          status: 'FAIL',
          detail: 'BLOCKED: Paket playwright-core tidak tersedia.',
        },
      ],
      summary: 'BLOCKED: Verifikasi browser tidak dapat dijalankan karena paket playwright-core tidak terpasang.',
    };
  }

  const executablePath = resolveHeadlessChromiumExecutable(options.chromiumExecutablePath, playwrightChromium);
  if (!executablePath) {
    return {
      status: 'BLOCKED',
      projectId,
      checkedAt,
      durationMs: Date.now() - startedAt,
      httpStatus: 0,
      title: '',
      routePath,
      blockedReason:
        'Headless Chromium binary tidak tersedia di lingkungan server. Atur CHROMIUM_PATH atau pasang Playwright Chromium.',
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      blockedExternalRequests: [],
      brokenImages: [],
      blankRoot: false,
      desktopOverflowPx: 0,
      mobileOverflowPx: 0,
      interactiveCounts: { buttons: 0, links: 0, inputs: 0, forms: 0 },
      checks: [
        {
          name: 'browser_runtime',
          status: 'FAIL',
          detail: 'BLOCKED: Headless Chromium executable tidak ditemukan.',
        },
      ],
      summary: 'BLOCKED: Verifikasi browser tidak dapat dijalankan karena binary Chromium tidak tersedia.',
    };
  }

  if (options.signal?.aborted) {
    return {
      status: 'BLOCKED',
      projectId,
      checkedAt,
      durationMs: Date.now() - startedAt,
      httpStatus: 0,
      title: '',
      routePath,
      blockedReason: 'Verifikasi browser dibatalkan sebelum dimulai.',
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      blockedExternalRequests: [],
      brokenImages: [],
      blankRoot: false,
      desktopOverflowPx: 0,
      mobileOverflowPx: 0,
      interactiveCounts: { buttons: 0, links: 0, inputs: 0, forms: 0 },
      checks: [{ name: 'browser_runtime', status: 'FAIL', detail: 'BLOCKED: Verifikasi dibatalkan.' }],
      summary: 'BLOCKED: Verifikasi browser dibatalkan.',
    };
  }

  let releaseVerifySlot: () => void;
  try {
    releaseVerifySlot = await browserVerifySemaphore.acquire({
      timeoutMs: Math.min(20_000, timeoutMs),
      signal: options.signal,
    });
  } catch (semErr) {
    return {
      status: 'BLOCKED',
      projectId,
      checkedAt,
      durationMs: Date.now() - startedAt,
      httpStatus: 0,
      title: '',
      routePath,
      blockedReason: scrubSecrets(
        semErr instanceof Error ? semErr.message : 'Antrean verifikasi browser penuh.',
        activeSecrets
      ),
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      blockedExternalRequests: [],
      brokenImages: [],
      blankRoot: false,
      desktopOverflowPx: 0,
      mobileOverflowPx: 0,
      interactiveCounts: { buttons: 0, links: 0, inputs: 0, forms: 0 },
      checks: [{ name: 'browser_runtime', status: 'FAIL', detail: 'BLOCKED: Kapasitas verifikasi browser penuh.' }],
      summary: 'BLOCKED: Kapasitas verifikasi browser penuh atau dibatalkan.',
    };
  }

  let server: http.Server | null = null;
  let browser: Browser | null = null;
  let isolatedProfileDir: string | null = null;
  let sandboxMode: BrowserSandboxMode = 'chromium-sandbox';
  const onAbort = () => {
    void browser?.close().catch(() => {});
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: Array<{ url: string; status: number }> = [];
  const blockedExternalRequests: string[] = [];

  try {
    const readyState = await projectRuntime.ensureReadyAsync(projectId);
    if (readyState.status === 'error') {
      const prepError = scrubSecrets(
        readyState.error || 'Gagal menyiapkan workspace proyek sebelum verifikasi browser.',
        activeSecrets
      );
      return {
        status: 'FAIL',
        projectId,
        checkedAt,
        durationMs: Date.now() - startedAt,
        httpStatus: 0,
        title: '',
        routePath,
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        blockedExternalRequests: [],
        brokenImages: [],
        blankRoot: true,
        desktopOverflowPx: 0,
        mobileOverflowPx: 0,
        interactiveCounts: { buttons: 0, links: 0, inputs: 0, forms: 0 },
        checks: [
          {
            name: 'runtime_prepare',
            status: 'FAIL',
            detail: prepError,
          },
        ],
        summary: `FAIL: Persiapan runtime proyek gagal sebelum membuka browser — ${prepError}`,
      };
    }
    const ephemeral = await startEphemeralPreviewServer(projectId, activeSecrets);
    server = ephemeral.server;
    const { origin, previewBasePath } = ephemeral;
    const parsedOrigin = new URL(origin);
    const parsedPort = Number(parsedOrigin.port);
    const allowedLoopbackPort =
      Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
        ? parsedPort
        : undefined;
    const launchTimeoutMs = Math.min(15_000, timeoutMs);

    isolatedProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-browser-'));
    const isolatedEnv = buildIsolatedChromiumEnv(isolatedProfileDir);
    const forceNoSandbox = process.env.CARMEN_BROWSER_NO_SANDBOX === '1';
    const requireSandbox = process.env.CARMEN_BROWSER_REQUIRE_SANDBOX === '1';

    try {
      if (forceNoSandbox && !requireSandbox) {
        sandboxMode = 'no-sandbox-fallback';
        browser = await playwrightChromium.launch({
          executablePath,
          headless: true,
          timeout: launchTimeoutMs,
          env: isolatedEnv,
          args: buildHardenedChromiumArgs({ disableSandbox: true, allowedLoopbackPort }),
        });
      } else {
        try {
          sandboxMode = 'chromium-sandbox';
          browser = await playwrightChromium.launch({
            executablePath,
            headless: true,
            timeout: launchTimeoutMs,
            env: isolatedEnv,
            args: buildHardenedChromiumArgs({ disableSandbox: false, allowedLoopbackPort }),
          });
        } catch (sandboxErr) {
          if (requireSandbox || !isChromiumSandboxUnsupportedError(sandboxErr)) {
            throw sandboxErr;
          }
          sandboxMode = 'no-sandbox-fallback';
          browser = await playwrightChromium.launch({
            executablePath,
            headless: true,
            timeout: launchTimeoutMs,
            env: isolatedEnv,
            args: buildHardenedChromiumArgs({ disableSandbox: true, allowedLoopbackPort }),
          });
        }
      }
    } catch (launchErr) {
      return {
        status: 'BLOCKED',
        projectId,
        checkedAt,
        durationMs: Date.now() - startedAt,
        httpStatus: 0,
        title: '',
        routePath,
        blockedReason: scrubSecrets(
          `Gagal meluncurkan Headless Chromium: ${launchErr instanceof Error ? launchErr.message : String(launchErr)}`,
          activeSecrets
        ),
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        blockedExternalRequests: [],
        brokenImages: [],
        blankRoot: false,
        desktopOverflowPx: 0,
        mobileOverflowPx: 0,
        interactiveCounts: { buttons: 0, links: 0, inputs: 0, forms: 0 },
        checks: [
          {
            name: 'browser_runtime',
            status: 'FAIL',
            detail: 'BLOCKED: Headless Chromium gagal diluncurkan.',
          },
        ],
        summary: 'BLOCKED: Headless Chromium gagal diluncurkan di lingkungan ini.',
      };
    }

    if (options.signal?.aborted) {
      throw new Error('Verifikasi browser dibatalkan.');
    }

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      ignoreHTTPSErrors: false,
      javaScriptEnabled: true,
      serviceWorkers: 'block',
    });

    // Strict SSRF & egress isolation: allow ONLY the ephemeral loopback preview origin + data:/blob:
    await context.route('**/*', async (route) => {
      const reqUrl = route.request().url();
      if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
        await route.continue();
        return;
      }
      try {
        const parsed = new URL(reqUrl);
        if (parsed.origin === origin) {
          await route.continue();
          return;
        }
      } catch {
        // Malformed URL — block below
      }
      if (blockedExternalRequests.length < MAX_COLLECTED_ITEMS) {
        blockedExternalRequests.push(scrubSecrets(reqUrl.slice(0, 240), activeSecrets));
      }
      await route.abort('blockedbyclient');
    });

    if (typeof context.routeWebSocket === 'function') {
      await context.routeWebSocket(
        (wsUrl) =>
          !((wsUrl.protocol === 'ws:' || wsUrl.protocol === 'wss:') && wsUrl.host === parsedOrigin.host),
        async (ws) => {
          const wsUrl = ws.url();
          if (blockedExternalRequests.length < MAX_COLLECTED_ITEMS) {
            blockedExternalRequests.push(scrubSecrets(wsUrl.slice(0, 240), activeSecrets));
          }
          await ws.close({ code: 1008, reason: 'Blocked by browser isolation' });
        }
      );
    }

    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);

    page.on('console', (msg) => {
      if (msg.type() === 'error' && consoleErrors.length < MAX_COLLECTED_ITEMS) {
        const text = scrubSecrets(msg.text().trim(), activeSecrets).slice(0, 400);
        // Ignore Chromium's own ERR_BLOCKED_BY_CLIENT log caused by our intentional external network block
        if (text && !text.includes('ERR_BLOCKED_BY_CLIENT')) {
          consoleErrors.push(text);
        }
      }
    });

    page.on('pageerror', (err) => {
      if (pageErrors.length < MAX_COLLECTED_ITEMS) {
        pageErrors.push(scrubSecrets(err.message || String(err), activeSecrets).slice(0, 400));
      }
    });

    page.on('response', (resp) => {
      if (resp.status() >= 400 && failedRequests.length < MAX_COLLECTED_ITEMS) {
        const url = resp.url();
        if (url.startsWith(origin)) {
          failedRequests.push({
            url: scrubSecrets(url.slice(origin.length), activeSecrets).slice(0, 200),
            status: resp.status(),
          });
        }
      }
    });

    const targetSub = routePath === '/' ? '' : routePath.replace(/^\/+/, '');
    const targetUrl = `${origin}${previewBasePath}${targetSub}`;

    const navResponse = await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs,
    });
    const httpStatus = navResponse?.status() ?? 0;

    // Give SPA frameworks a brief settle window to mount and execute initial effects
    await page.waitForLoadState('networkidle', { timeout: Math.min(4_000, timeoutMs) }).catch(() => {});
    await page.waitForTimeout(250);

    const desktopEval = await page.evaluate(() => {
      const html = document.documentElement?.outerHTML || '';
      const isCarmenErrorPage =
        html.includes('MISSING_INDEX') ||
        html.includes('JS_BUILD_ERROR') ||
        html.includes('CSS_BUILD_ERROR') ||
        html.includes('DIST_BUNDLE_ERROR') ||
        html.includes('data-carmen-preview-error');

      const bodyText = (document.body?.innerText || '').trim();
      const rootEl = document.getElementById('root') || document.getElementById('app');
      const hasVisibleMediaOrControls = Boolean(
        document.querySelector('svg, canvas, img, button, input, form, table, main, section, article, h1, h2')
      );
      const rootEmpty = Boolean(rootEl && rootEl.children.length === 0 && (rootEl.textContent || '').trim().length === 0);
      const blankRoot = rootEmpty || (bodyText.length === 0 && !hasVisibleMediaOrControls);

      const brokenImages: string[] = [];
      for (const img of Array.from(document.querySelectorAll('img'))) {
        const src = img.getAttribute('src') || img.getAttribute('data-carmen-src') || '(no src)';
        if (img.complete && img.naturalWidth === 0 && !src.startsWith('http://') && !src.startsWith('https://')) {
          brokenImages.push(src.slice(0, 160));
        }
      }

      const desktopOverflowPx = Math.max(
        0,
        Math.round((document.documentElement?.scrollWidth || 0) - window.innerWidth)
      );

      const interactiveCounts = {
        buttons: document.querySelectorAll('button, [role="button"], input[type="submit"]').length,
        links: document.querySelectorAll('a[href]').length,
        inputs: document.querySelectorAll('input, textarea, select').length,
        forms: document.querySelectorAll('form').length,
      };

      return {
        title: (document.title || '').trim(),
        isCarmenErrorPage,
        blankRoot,
        brokenImages: brokenImages.slice(0, 20),
        desktopOverflowPx,
        interactiveCounts,
      };
    });

    // Safe, bounded interactive smoke-check (C-06): exercise up to 1 non-destructive input/button
    // without leaving the preview origin, and detect uncaught exceptions triggered by interaction.
    let interactiveSmokeStatus: 'PASS' | 'WARN' | 'FAIL' = 'PASS';
    let interactiveSmokeDetail = 'Tidak ada kontrol interaktif untuk uji klik (hanya verifikasi render DOM)';
    if (!desktopEval.blankRoot && !desktopEval.isCarmenErrorPage) {
      const errorsBeforeInteraction = pageErrors.length;
      const interacted: string[] = [];
      try {
        const firstTextInput = page.locator('input:not([disabled]):not([type="hidden"]):not([type="file"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea:not([disabled])').first();
        if ((await firstTextInput.count()) > 0 && (await firstTextInput.isVisible().catch(() => false))) {
          await firstTextInput.fill('smoke-test', { timeout: 1_500 }).catch(() => {});
          interacted.push('input');
        }
        const safeBtn = page
          .locator('button:not([disabled]):not([type="submit"])')
          .filter({ hasNotText: /delete|hapus|remove|reset|logout|sign out|destroy/i })
          .first();
        if ((await safeBtn.count()) > 0 && (await safeBtn.isVisible().catch(() => false))) {
          await safeBtn.click({ timeout: 1_500 }).catch(() => {});
          interacted.push('button');
        }
        if (interacted.length > 0) {
          await page.waitForTimeout(120);
        }
      } catch {
        // Non-fatal interaction probe timeout
      }
      const newPageErrors = pageErrors.length - errorsBeforeInteraction;
      if (newPageErrors > 0) {
        interactiveSmokeStatus = 'FAIL';
        interactiveSmokeDetail = `Interaksi (${interacted.join('+')}) memicu ${newPageErrors} uncaught pageerror: ${pageErrors[errorsBeforeInteraction]}`;
      } else if (interacted.length > 0) {
        interactiveSmokeStatus = 'PASS';
        interactiveSmokeDetail = `Uji interaksi dasar (${interacted.join(' + ')}) lulus tanpa uncaught error (bukan E2E alur bisnis penuh)`;
      } else if (desktopEval.interactiveCounts.buttons + desktopEval.interactiveCounts.inputs + desktopEval.interactiveCounts.forms > 0) {
        interactiveSmokeStatus = 'WARN';
        interactiveSmokeDetail = 'Kontrol interaktif terdeteksi tetapi tidak ada tombol/input non-destruktif yang dapat diklik otomatis (hanya render DOM terverifikasi)';
      }
    }

    let screenshotDataUrl: string | undefined;
    if (options.captureScreenshot) {
      try {
        const buf = await page.screenshot({ type: 'png', fullPage: false, timeout: 5_000 });
        if (buf.byteLength <= MAX_CAPTURE_SCREENSHOT_BYTES) {
          screenshotDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
        }
      } catch {
        // Non-fatal if screenshot capture fails
      }
    }

    // Mobile responsive layout check (390x844)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(120);
    const mobileOverflowPx = await page.evaluate(() =>
      Math.max(0, Math.round((document.documentElement?.scrollWidth || 0) - window.innerWidth))
    );

    await context.close();

    const checks: BrowserVerificationCheck[] = [
      {
        name: 'http_render',
        status: httpStatus === 200 && !desktopEval.isCarmenErrorPage ? 'PASS' : 'FAIL',
        detail:
          httpStatus === 200 && !desktopEval.isCarmenErrorPage
            ? `HTTP 200 OK (${desktopEval.title || 'tanpa judul'})`
            : `HTTP ${httpStatus}${desktopEval.isCarmenErrorPage ? ' (halaman error build/pratinjau)' : ''}`,
      },
      {
        name: 'uncaught_exceptions',
        status: pageErrors.length === 0 ? 'PASS' : 'FAIL',
        detail: pageErrors.length === 0 ? '0 uncaught pageerror' : `${pageErrors.length} uncaught error: ${pageErrors[0]}`,
      },
      {
        name: 'console_errors',
        status: consoleErrors.length === 0 ? 'PASS' : 'FAIL',
        detail:
          consoleErrors.length === 0
            ? '0 console.error'
            : `${consoleErrors.length} console.error: ${consoleErrors[0]}`,
      },
      {
        name: 'local_requests',
        status: failedRequests.length === 0 ? 'PASS' : 'FAIL',
        detail:
          failedRequests.length === 0
            ? 'Semua request lokal sukses'
            : `${failedRequests.length} request gagal (${failedRequests[0].status} ${failedRequests[0].url})`,
      },
      {
        name: 'dom_render',
        status: !desktopEval.blankRoot ? 'PASS' : 'FAIL',
        detail: !desktopEval.blankRoot
          ? `DOM ter-render (${desktopEval.interactiveCounts.buttons} tombol, ${desktopEval.interactiveCounts.links} tautan, ${desktopEval.interactiveCounts.inputs} input)`
          : 'Root aplikasi kosong (blank screen terdeteksi)',
      },
      {
        name: 'interactive_smoke',
        status: interactiveSmokeStatus,
        detail: interactiveSmokeDetail,
      },
      {
        name: 'external_dependencies',
        status: blockedExternalRequests.length === 0 ? 'PASS' : 'WARN',
        detail:
          blockedExternalRequests.length === 0
            ? '0 permintaan eksternal (aplikasi mandiri tanpa dependensi jaringan luar)'
            : `${blockedExternalRequests.length} permintaan eksternal diblokir oleh isolasi verifikasi (bukan otomatis kegagalan/serangan; mis. CDN/font/API luar): ${blockedExternalRequests.slice(0, 3).join(', ')}`,
      },
      {
        name: 'broken_images',
        status: desktopEval.brokenImages.length === 0 ? 'PASS' : 'WARN',
        detail:
          desktopEval.brokenImages.length === 0
            ? '0 gambar lokal rusak'
            : `${desktopEval.brokenImages.length} gambar gagal dimuat: ${desktopEval.brokenImages[0]}`,
      },
      {
        name: 'responsive_layout',
        status: desktopEval.desktopOverflowPx <= 4 && mobileOverflowPx <= 4 ? 'PASS' : 'WARN',
        detail: `Overflow horizontal: desktop=${desktopEval.desktopOverflowPx}px, mobile=${mobileOverflowPx}px`,
      },
    ];

    const hasHardFailure = checks.some((c) => c.status === 'FAIL');
    const status: BrowserVerificationStatus = hasHardFailure ? 'FAIL' : 'PASS';
    const failNames = checks.filter((c) => c.status === 'FAIL').map((c) => `${c.name}: ${c.detail}`);
    const warnNames = checks.filter((c) => c.status === 'WARN').map((c) => `${c.name}: ${c.detail}`);

    const summary =
      status === 'PASS'
        ? `PASS: Render, layout & uji interaksi dasar lulus di Headless Chromium (${sandboxMode}, HTTP ${httpStatus}, 0 pageerror, 0 console.error, overflow ${desktopEval.desktopOverflowPx}px/${mobileOverflowPx}px)${warnNames.length > 0 ? ` — peringatan: ${warnNames.join('; ')}` : ''}.`
        : `FAIL: Verifikasi browser menemukan ${failNames.length} kegagalan — ${failNames.join(' | ')}.`;

    return {
      status,
      projectId,
      checkedAt,
      durationMs: Date.now() - startedAt,
      httpStatus,
      title: desktopEval.title,
      routePath,
      sandboxMode,
      consoleErrors,
      pageErrors,
      failedRequests,
      blockedExternalRequests,
      brokenImages: desktopEval.brokenImages,
      blankRoot: desktopEval.blankRoot,
      desktopOverflowPx: desktopEval.desktopOverflowPx,
      mobileOverflowPx,
      interactiveCounts: desktopEval.interactiveCounts,
      checks,
      summary,
      ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
    };
  } catch (navErr) {
    const errText = scrubSecrets(
      navErr instanceof Error ? navErr.message : String(navErr),
      activeSecrets
    ).slice(0, 280);
    const wasAborted = Boolean(options.signal?.aborted);
    return {
      status: wasAborted ? 'BLOCKED' : 'FAIL',
      projectId,
      checkedAt,
      durationMs: Date.now() - startedAt,
      httpStatus: 0,
      title: '',
      routePath,
      sandboxMode,
      ...(wasAborted ? { blockedReason: 'Verifikasi browser dibatalkan saat berjalan.' } : {}),
      consoleErrors,
      pageErrors: wasAborted ? pageErrors : [...pageErrors, errText].slice(0, MAX_COLLECTED_ITEMS),
      failedRequests,
      blockedExternalRequests,
      brokenImages: [],
      blankRoot: false,
      desktopOverflowPx: 0,
      mobileOverflowPx: 0,
      interactiveCounts: { buttons: 0, links: 0, inputs: 0, forms: 0 },
      checks: [
        {
          name: 'browser_navigation',
          status: 'FAIL',
          detail: wasAborted ? 'BLOCKED: Dibatalkan.' : `Navigasi/evaluasi browser gagal: ${errText}`,
        },
      ],
      summary: wasAborted
        ? 'BLOCKED: Verifikasi browser dibatalkan.'
        : `FAIL: Navigasi/evaluasi Headless Chromium gagal — ${errText}`,
    };
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    await browser?.close().catch(() => {});
    if (isolatedProfileDir) {
      try {
        fs.rmSync(isolatedProfileDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp profile cleanup
      }
    }
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
      });
    }
    releaseVerifySlot?.();
  }
}

export function formatBrowserVerificationReportForAgent(report: BrowserVerificationReport): string {
  const lines: string[] = [
    `Browser Verification Status: ${report.status} (${report.durationMs}ms, route=${report.routePath})`,
    report.summary,
  ];
  if (report.blockedReason) {
    lines.push(`Alasan BLOCKED: ${report.blockedReason}`);
  }
  for (const check of report.checks) {
    lines.push(`- [${check.status}] ${check.name}: ${check.detail}`);
  }
  if (report.pageErrors.length > 0) {
    lines.push(`Uncaught pageerror (${report.pageErrors.length}):\n${report.pageErrors.map((e) => `  • ${e}`).join('\n')}`);
  }
  if (report.consoleErrors.length > 0) {
    lines.push(`Console errors (${report.consoleErrors.length}):\n${report.consoleErrors.map((e) => `  • ${e}`).join('\n')}`);
  }
  if (report.failedRequests.length > 0) {
    lines.push(
      `Failed local requests (${report.failedRequests.length}): ${report.failedRequests.map((r) => `${r.status} ${r.url}`).join(', ')}`
    );
  }
  if (report.blockedExternalRequests.length > 0) {
    lines.push(
      `Permintaan eksternal diblokir oleh isolasi verifikasi (${report.blockedExternalRequests.length}): ${report.blockedExternalRequests.slice(0, 5).join(', ')}`
    );
  }
  return lines.join('\n');
}
