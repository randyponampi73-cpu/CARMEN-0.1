import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-browser-verify-'));
process.env.CARMEN_DB_PATH = path.join(tempDir, 'verify.db');
process.env.CARMEN_SANDBOX_ROOT = path.join(tempDir, 'sandboxes');
process.env.CARMEN_MASTER_KEY = 'browser-verifier-test-master-key-32-chars!!';
process.env.NODE_ENV = 'test';

const { db, initDatabase } = await import('../db');
initDatabase();

const { sha256 } = await import('../security');
const {
  formatBrowserVerificationReportForAgent,
  resolveHeadlessChromiumExecutable,
  verifyProjectInBrowserAsync,
} = await import('./browserVerifier');
const { executeTool } = await import('../agent/orchestrator');

function seedProject(name: string, files: Record<string, string>): string {
  const suffix = crypto.randomBytes(5).toString('hex');
  const userId = `usr_bv_${suffix}`;
  const projectId = `prj_bv_${suffix}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO users (id, email, email_canonical, password_hash, name, locale, theme, created_at)
     VALUES (?, ?, ?, 'hash', 'Browser Verifier', 'en', 'dark', ?)`
  ).run(userId, `${userId}@example.com`, `${userId}@example.com`, now);
  db.prepare(
    `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json, created_at, updated_at)
     VALUES (?, ?, ?, 'web', 'HTML/CSS/JS', '', '{}', ?, ?)`
  ).run(projectId, userId, name, now, now);
  for (const [filePath, content] of Object.entries(files)) {
    db.prepare(
      `INSERT INTO project_files (id, project_id, path, content, hash, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(crypto.randomUUID(), projectId, filePath, content, sha256(content), now);
  }
  return projectId;
}

test.after(() => {
  try {
    db.close();
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

test('verifyProjectInBrowserAsync returns honest BLOCKED (never PASS) when Chromium executable is unavailable', async () => {
  const projectId = seedProject('Blocked Test', {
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

const CHROMIUM_BIN = resolveHeadlessChromiumExecutable();

test(
  'verifyProjectInBrowserAsync verifies healthy generated app -> PASS, blocks external SSRF calls, and exposes zero carmen_session cookies',
  { skip: !CHROMIUM_BIN },
  async () => {
    const projectId = seedProject('Healthy App', {
      'index.html': `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Healthy Todo</title></head>
<body style="margin:0;padding:16px;font-family:sans-serif;max-width:100vw;overflow-x:hidden;">
  <main id="root">
    <h1>Healthy Todo App</h1>
    <p id="cookie-check"></p>
    <button type="button" id="add-btn">Add Item</button>
    <form><input type="text" placeholder="Task"></form>
  </main>
  <script>
    document.getElementById('cookie-check').textContent = document.cookie || 'NO_COOKIES';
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
      report.blockedExternalRequests.some((u) => u.includes('169.254.169.254')),
      'External/metadata SSRF request from generated app must be intercepted and recorded'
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
  'verifyProjectInBrowserAsync detects uncaught pageerror and blank root -> FAIL with structured diagnosis',
  { skip: !CHROMIUM_BIN },
  async () => {
    const brokenProjectId = seedProject('Broken JS App', {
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
