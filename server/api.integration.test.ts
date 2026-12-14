import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { createApiIntegrationHarness, extractSessionCookieToken } from './testing/apiIntegrationHarness';

const harness = await createApiIntegrationHarness('api_core');
const { apiJson, resetRateLimitsForTest, asyncDb, projectRuntime, hashSessionToken, hydrateVersionSnapshotAsync } = harness;
let baseUrl = '';

test.before(async () => {
  baseUrl = await harness.start();
});

test.after(async () => {
  await harness.stop();
});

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
