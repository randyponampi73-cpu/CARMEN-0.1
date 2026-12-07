import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupPostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-browser-verify-'));
const pgEnv = await setupPostgresTestEnv('browser_verify');
process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_SANDBOX_ROOT = path.join(tempDir, 'sandboxes');
process.env.CARMEN_MASTER_KEY = 'browser-verifier-test-master-key-32-chars!!';
process.env.NODE_ENV = 'test';

const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
await initDatabaseAsync();

const { sha256 } = await import('../security');
const {
  buildHardenedChromiumArgs,
  buildIsolatedChromiumEnv,
  formatBrowserVerificationReportForAgent,
  MAX_PROXY_REQUEST_BYTES,
  MAX_PROXY_RESPONSE_BYTES,
  proxyBackendApiRequestWithLimits,
  resolveHeadlessChromiumExecutable,
  verifyProjectInBrowserAsync,
} = await import('./browserVerifier');
const { executeTool } = await import('../agent/orchestrator');

async function seedProject(name: string, files: Record<string, string>): Promise<string> {
  const suffix = crypto.randomBytes(5).toString('hex');
  const userId = `usr_bv_${suffix}`;
  const projectId = `prj_bv_${suffix}`;
  const now = new Date().toISOString();
  await asyncDb.run(
    `INSERT INTO users (id, email, email_canonical, password_hash, name, locale, theme, created_at)
     VALUES (?, ?, ?, 'hash', 'Browser Verifier', 'en', 'dark', ?)`,
    userId,
    `${userId}@example.com`,
    `${userId}@example.com`,
    now
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json, created_at, updated_at)
     VALUES (?, ?, ?, 'web', 'HTML/CSS/JS', '', '{}', ?, ?)`,
    projectId,
    userId,
    name,
    now,
    now
  );
  for (const [filePath, content] of Object.entries(files)) {
    await asyncDb.run(
      `INSERT INTO project_files (id, project_id, path, content, hash, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      projectId,
      filePath,
      content,
      sha256(content),
      now
    );
  }
  return projectId;
}

test.after(async () => {
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

test('verifyProjectInBrowserAsync returns honest BLOCKED (never PASS) when Chromium executable is unavailable', async () => {
  const projectId = await seedProject('Blocked Test', {
    'index.html': '<!doctype html><html><body><h1>Hello</h1></body></html>',
  });
  const report = await verifyProjectInBrowserAsync(projectId, {
    chromiumExecutablePath: '',
  });
  assert.equal(report.status, 'BLOCKED');
  assert.ok(report.blockedReason && report.blockedReason.length > 0);
  const formatted = formatBrowserVerificationReportForAgent(report);
  assert.match(formatted, /BLOCKED/);
});

test('C-01: buildIsolatedChromiumEnv strips platform secrets & DB URLs and buildHardenedChromiumArgs enables native sandbox + proxy blackhole by default', () => {
  const env = buildIsolatedChromiumEnv('/tmp/carmen-isolated-profile', {
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    CARMEN_MASTER_KEY: 'super-secret-master-key',
    ENCRYPTION_SECRET: 'super-secret-enc',
    SESSION_SECRET: 'super-secret-session',
    DATABASE_URL: 'postgresql://admin:pw@db.internal:5432/carmen',
    OPENAI_API_KEY: 'sk-live-secret',
    GEMINI_API_KEY: 'AIzaSecretKey',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
  });

  assert.equal(env.PATH, '/usr/bin:/bin');
  assert.equal(env.HOME, '/tmp/carmen-isolated-profile');
  assert.equal(env.CARMEN_MASTER_KEY, undefined);
  assert.equal(env.ENCRYPTION_SECRET, undefined);
  assert.equal(env.SESSION_SECRET, undefined);
  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);

  const defaultArgs = buildHardenedChromiumArgs({ disableSandbox: false });
  assert.equal(defaultArgs.includes('--no-sandbox'), false, 'Default launch must keep native Chromium sandbox enabled');
  assert.ok(defaultArgs.includes('--proxy-server=http://127.0.0.1:1'));
  assert.ok(defaultArgs.includes('--proxy-bypass-list=127.0.0.1'));
  assert.ok(defaultArgs.includes('--disable-background-networking'));
  assert.ok(defaultArgs.includes('--disable-extensions'));

  const fallbackArgs = buildHardenedChromiumArgs({ disableSandbox: true });
  assert.ok(fallbackArgs.includes('--no-sandbox'));
});

test('C-02: proxyBackendApiRequestWithLimits returns explicit 413 on oversized request, 502 on oversized response (no silent truncation), and 504 on timeout', async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/api/echo') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ receivedBytes: Buffer.concat(chunks).length }));
      });
      return;
    }
    if (req.url === '/api/huge') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const bigPayload = Buffer.alloc(MAX_PROXY_RESPONSE_BYTES + 1024, 0x61);
      res.end(bigPayload);
      return;
    }
    if (req.url === '/api/slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        }
      }, 500);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const proxy = http.createServer((req, res) => {
    void proxyBackendApiRequestWithLimits({
      req,
      res,
      target: { port: upstreamPort, path: req.url || '/' },
      maxRequestBytes: MAX_PROXY_REQUEST_BYTES,
      maxResponseBytes: MAX_PROXY_RESPONSE_BYTES,
      timeoutMs: 120,
    });
  });

  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = (proxy.address() as { port: number }).port;

  try {
    // 1. Valid request at exact boundary succeeds
    const exactReq = await fetch(`http://127.0.0.1:${proxyPort}/api/echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'x'.repeat(MAX_PROXY_REQUEST_BYTES),
    });
    assert.equal(exactReq.status, 200);
    const exactJson = (await exactReq.json()) as { receivedBytes: number };
    assert.equal(exactJson.receivedBytes, MAX_PROXY_REQUEST_BYTES);

    // 2. Oversized request (> 512 KB) returns explicit HTTP 413 PAYLOAD_TOO_LARGE
    const overReq = await fetch(`http://127.0.0.1:${proxyPort}/api/echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'x'.repeat(MAX_PROXY_REQUEST_BYTES + 1),
    });
    assert.equal(overReq.status, 413);
    const overReqJson = (await overReq.json()) as { code?: string };
    assert.equal(overReqJson.code, 'PAYLOAD_TOO_LARGE');

    // 3. Oversized upstream response (> 2 MB) returns explicit HTTP 502 UPSTREAM_RESPONSE_TOO_LARGE (never truncated 200)
    const overRes = await fetch(`http://127.0.0.1:${proxyPort}/api/huge`);
    assert.equal(overRes.status, 502);
    const overResJson = (await overRes.json()) as { code?: string };
    assert.equal(overResJson.code, 'UPSTREAM_RESPONSE_TOO_LARGE');

    // 4. Slow upstream triggers explicit HTTP 504 UPSTREAM_TIMEOUT
    const slowRes = await fetch(`http://127.0.0.1:${proxyPort}/api/slow`);
    assert.equal(slowRes.status, 504);
    const slowResJson = (await slowRes.json()) as { code?: string };
    assert.equal(slowResJson.code, 'UPSTREAM_TIMEOUT');
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

const CHROMIUM_BIN = resolveHeadlessChromiumExecutable();

test(
  'C-01/C-06: verifyProjectInBrowserAsync verifies healthy generated app with native Chromium sandbox, WARN on blocked external requests, interactive_smoke PASS, and zero carmen_session cookies',
  { skip: !CHROMIUM_BIN },
  async () => {
    const projectId = await seedProject('Healthy App', {
      'index.html': `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Healthy Todo</title></head>
<body style="margin:0;padding:16px;font-family:sans-serif;max-width:100vw;overflow-x:hidden;">
  <main id="root">
    <h1>Healthy Todo App</h1>
    <p id="cookie-check"></p>
    <p id="click-state">idle</p>
    <button type="button" id="add-btn">Add Item</button>
    <form><input type="text" placeholder="Task"></form>
  </main>
  <script>
    document.getElementById('cookie-check').textContent = document.cookie || 'NO_COOKIES';
    document.getElementById('add-btn').addEventListener('click', () => {
      document.getElementById('click-state').textContent = 'clicked';
    });
    // Attempt an external metadata SSRF fetch — must be blocked by verifier route isolation
    fetch('http://169.254.169.254/latest/meta-data/').catch(() => {});
  </script>
</body>
</html>`,
    });

    const report = await verifyProjectInBrowserAsync(projectId, {
      captureScreenshot: true,
    });
    assert.equal(report.status, 'PASS', report.summary);
    assert.equal(report.httpStatus, 200);
    assert.equal(report.title, 'Healthy Todo');
    assert.equal(report.blankRoot, false);
    assert.equal(report.pageErrors.length, 0);
    assert.equal(report.consoleErrors.length, 0);
    assert.ok(report.interactiveCounts.buttons >= 1);
    assert.ok(report.interactiveCounts.inputs >= 1);
    assert.ok(
      report.sandboxMode === 'chromium-sandbox' || report.sandboxMode === 'no-sandbox-fallback',
      `Unexpected sandboxMode: ${report.sandboxMode}`
    );
    assert.ok(
      report.blockedExternalRequests.some((u) => u.includes('169.254.169.254')),
      'External/metadata SSRF request from generated app must be intercepted and recorded'
    );
    // C-06: Blocked external request surfaces explicit WARN check, and interactive_smoke passes cleanly
    assert.ok(
      report.checks.some((c) => c.name === 'external_dependencies' && c.status === 'WARN'),
      'Blocked external request must surface external_dependencies WARN check'
    );
    assert.ok(
      report.checks.some((c) => c.name === 'interactive_smoke' && c.status === 'PASS'),
      'Safe button/input smoke interaction must surface interactive_smoke PASS check'
    );
    assert.ok(
      !report.summary.includes('carmen_session'),
      'Verifier must never expose CARMEN session cookies'
    );
    if (report.screenshotDataUrl) {
      assert.ok(report.screenshotDataUrl.startsWith('data:image/png;base64,'));
    }

    // Also verify canonical agent tool execution via orchestrator executeTool
    const toolRes = await executeTool(
      projectId,
      'verify_browser',
      { route_path: '/' },
      [],
      undefined,
      { role: 'qa_engineer', state: 'TEST_VERIFICATION' }
    );
    assert.equal(toolRes.ok, true, toolRes.result);
    assert.equal(toolRes.mutated, false);
    assert.match(toolRes.result, /Browser Verification Status: PASS/);
  }
);

test(
  'C-06: verifyProjectInBrowserAsync detects uncaught pageerror triggered during interactive_smoke click -> FAIL',
  { skip: !CHROMIUM_BIN },
  async () => {
    const clickCrashProjectId = await seedProject('Click Crash App', {
      'index.html': `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Click Crash</title></head>
<body>
  <main id="root">
    <h1>App With Broken Click Handler</h1>
    <button type="button" id="boom-btn">Trigger Action</button>
  </main>
  <script>
    document.getElementById('boom-btn').addEventListener('click', () => {
      throw new Error('BOOM_INTERACTIVE_CLICK_CRASH');
    });
  </script>
</body>
</html>`,
    });

    const report = await verifyProjectInBrowserAsync(clickCrashProjectId);
    assert.equal(report.status, 'FAIL');
    assert.ok(
      report.pageErrors.some((e) => e.includes('BOOM_INTERACTIVE_CLICK_CRASH')),
      'Interactive click exception must be captured in pageErrors'
    );
    assert.ok(
      report.checks.some((c) => c.name === 'interactive_smoke' && c.status === 'FAIL'),
      'Interactive click crash must mark interactive_smoke check as FAIL'
    );
  }
);

test(
  'verifyProjectInBrowserAsync detects uncaught pageerror and blank root -> FAIL with structured diagnosis',
  { skip: !CHROMIUM_BIN },
  async () => {
    const brokenProjectId = await seedProject('Broken JS App', {
      'index.html': `<!doctype html>
<html>
<head><title>Broken App</title></head>
<body>
  <div id="root"></div>
  <script>
    throw new Error('BOOM_UNCAUGHT_RUNTIME_CRASH');
  </script>
</body>
</html>`,
    });

    const report = await verifyProjectInBrowserAsync(brokenProjectId);
    assert.equal(report.status, 'FAIL');
    assert.equal(report.blankRoot, true);
    assert.ok(
      report.pageErrors.some((e) => e.includes('BOOM_UNCAUGHT_RUNTIME_CRASH')),
      'Uncaught runtime exception must be captured'
    );
    assert.ok(report.checks.some((c) => c.name === 'uncaught_exceptions' && c.status === 'FAIL'));
    assert.ok(report.checks.some((c) => c.name === 'dom_render' && c.status === 'FAIL'));
  }
);

test('Group 1 regression: buildHardenedChromiumArgs scopes --proxy-bypass-list when allowedLoopbackPort is given', () => {
  const scoped = buildHardenedChromiumArgs({ disableSandbox: false, allowedLoopbackPort: 45123 });
  assert.ok(scoped.includes('--proxy-bypass-list=127.0.0.1:45123'));

  const unscoped = buildHardenedChromiumArgs({ disableSandbox: false });
  assert.ok(unscoped.includes('--proxy-bypass-list=127.0.0.1'));
});
