import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser, BrowserType } from 'playwright-core';
import { scrubSecrets } from '../security';
import { backendRuntimeManager } from './backendRuntime';
import { servePreviewStaticAsset } from './preview';
import { AsyncSemaphore } from './resourceBudget';
import { projectRuntime } from './sandbox';

const browserVerifySemaphore = new AsyncSemaphore(() => 2);
const MAX_PROXY_BODY_BYTES = 2 * 1024 * 1024;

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
        if (backendStatus.status === 'running' && (backendSocket || backendStatus.port)) {
          try {
            const method = (req.method || 'GET').toUpperCase();
            const chunks: Buffer[] = [];
            let reqBytes = 0;
            if (method !== 'GET' && method !== 'HEAD') {
              for await (const chunk of req) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                reqBytes += buf.byteLength;
                if (reqBytes > 512 * 1024) break;
                chunks.push(buf);
              }
            }
            const reqBody = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
            const upstream = await new Promise<{ status: number; contentType: string; body: Buffer }>((resolve, reject) => {
              const reqOpts: http.RequestOptions = backendSocket
                ? {
                    socketPath: backendSocket,
                    path: `/api/${apiRest}${parsed.search}`,
                    method,
                    headers: {
                      host: `127.0.0.1:${backendStatus.port || 3000}`,
                      accept: String(req.headers.accept || '*/*'),
                      ...(req.headers['content-type'] ? { 'content-type': String(req.headers['content-type']) } : {}),
                      ...(reqBody ? { 'content-length': String(reqBody.byteLength) } : {}),
                    },
                    timeout: 5_000,
                  }
                : {
                    hostname: '127.0.0.1',
                    port: backendStatus.port!,
                    path: `/api/${apiRest}${parsed.search}`,
                    method,
                    headers: {
                      accept: String(req.headers.accept || '*/*'),
                      ...(req.headers['content-type'] ? { 'content-type': String(req.headers['content-type']) } : {}),
                      ...(reqBody ? { 'content-length': String(reqBody.byteLength) } : {}),
                    },
                    timeout: 5_000,
                  };
              const proxyReq = http.request(reqOpts, (up) => {
                const bodyChunks: Buffer[] = [];
                let total = 0;
                up.on('data', (d: Buffer | string) => {
                  const b = Buffer.isBuffer(d) ? d : Buffer.from(d);
                  if (total + b.byteLength <= MAX_PROXY_BODY_BYTES) {
                    bodyChunks.push(b);
                    total += b.byteLength;
                  }
                });
                up.on('end', () => {
                  resolve({
                    status: up.statusCode || 502,
                    contentType: String(up.headers['content-type'] || 'application/json; charset=utf-8'),
                    body: Buffer.concat(bodyChunks),
                  });
                });
                up.on('error', reject);
              });
              proxyReq.on('timeout', () => proxyReq.destroy(new Error('Backend API proxy timeout')));
              proxyReq.on('error', reject);
              if (reqBody) proxyReq.write(reqBody);
              proxyReq.end();
            });
            res.writeHead(upstream.status, {
              'Content-Type': upstream.contentType,
              'Cache-Control': 'no-store',
            });
            res.end(upstream.body);
            return;
          } catch {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Project backend unreachable during browser verification.' }));
            return;
          }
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

      const cleanedSub = subPath || 'index.html';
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
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(scrubSecrets(err instanceof Error ? err.message : 'Preview verification error', activeSecrets));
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
 * - Zero `carmen_session` cookies, zero host credentials, zero host API keys.
 * - Strict route interception blocks all external/private/metadata network requests (SSRF-safe).
 * - Honest 3-state reporting (`PASS | FAIL | BLOCKED`) — never upgrades `BLOCKED` to `PASS`.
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
  const onAbort = () => {
    void browser?.close().catch(() => {});
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: Array<{ url: string; status: number }> = [];
  const blockedExternalRequests: string[] = [];

  try {
    await projectRuntime.ensureReadyAsync(projectId);
    const ephemeral = await startEphemeralPreviewServer(projectId, activeSecrets);
    server = ephemeral.server;
    const { origin, previewBasePath } = ephemeral;

    try {
      browser = await playwrightChromium.launch({
        executablePath,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
      });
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
        ? `PASS: Aplikasi ter-render bersih di Headless Chromium (HTTP ${httpStatus}, 0 pageerror, 0 console.error, desktop/mobile overflow ${desktopEval.desktopOverflowPx}px/${mobileOverflowPx}px)${warnNames.length > 0 ? ` — catatan: ${warnNames.join('; ')}` : ''}.`
        : `FAIL: Verifikasi browser menemukan ${failNames.length} kegagalan — ${failNames.join(' | ')}.`;

    return {
      status,
      projectId,
      checkedAt,
      durationMs: Date.now() - startedAt,
      httpStatus,
      title: desktopEval.title,
      routePath,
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
