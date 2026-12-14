import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupPostgresTestEnv } from './testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-admin-test-'));
const pgEnv = await setupPostgresTestEnv('admin_rbac');

process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_DISABLE_AUTO_START = '1';
process.env.CARMEN_MASTER_KEY = 'admin-rbac-test-master-key-32-chars-minimum-01';
process.env.SESSION_SECRET = 'admin-rbac-test-session-secret-32-chars-01';
process.env.ADMIN_EMAIL = 'admin@carmen.local';
process.env.ADMIN_PASSWORD = 'AdminStrongPassword!2026';
process.env.GEMINI_API_KEY = 'env-gemini-fallback-key-9999';

const { app } = await import('../server');
const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('./db');
const { ensureBootstrapAdminAsync } = await import('./services/adminService');
const { getPlatformFallbackKey, resolveEffectiveProviderConfig } = await import('./providers');

let server: http.Server;
let baseUrl = '';

async function reqJson(
  method: string,
  urlPath: string,
  opts: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<{ status: number; json: Record<string, unknown>; setCookies: string[] }> {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const text = await res.text();
  let json: Record<string, unknown>;
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, setCookies };
}

function cookieHeader(setCookies: string[]): string {
  return setCookies.map((c) => c.split(';')[0]).join('; ');
}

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
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('Bootstrap admin from env is idempotent and public register never grants admin role', async () => {
  await ensureBootstrapAdminAsync();
  await ensureBootstrapAdminAsync();

  const admins = await asyncDb.all<{ id: string; email: string; role: string }>(
    'SELECT id, email, role FROM users WHERE lower(email) = ?',
    'admin@carmen.local'
  );
  assert.equal(admins.length, 1);
  assert.equal(admins[0].role, 'admin');

  const regRes = await reqJson('POST', '/api/auth/register', {
    body: {
      email: 'regular@carmen.local',
      password: 'UserPassword123!',
      name: 'Regular User',
      role: 'admin',
    },
  });
  assert.equal(regRes.status, 201);
  const user = regRes.json.user as { role?: string; isActive?: boolean };
  assert.equal(user.role, 'user');
  assert.equal(user.isActive, true);
});

test('Non-admin receives 403 on every /api/admin/* route and never sees platform secrets', async () => {
  const loginUser = await reqJson('POST', '/api/auth/login', {
    body: { email: 'regular@carmen.local', password: 'UserPassword123!' },
  });
  assert.equal(loginUser.status, 200);
  const userCookie = cookieHeader(loginUser.setCookies);

  const adminEndpoints: Array<[string, string, unknown?]> = [
    ['GET', '/api/admin/overview'],
    ['GET', '/api/admin/platform-keys'],
    ['PUT', '/api/admin/platform-keys/gemini', { apiKey: 'AIza-test-blocked-1234' }],
    ['DELETE', '/api/admin/platform-keys/gemini'],
    ['GET', '/api/admin/users'],
    ['PATCH', '/api/admin/users/usr_missing/status', { isActive: false }],
    ['POST', '/api/admin/users/usr_missing/reset-password', { newPassword: 'NewPassword123!' }],
    ['GET', '/api/admin/settings'],
    ['PATCH', '/api/admin/settings', { publicRegistrationEnabled: false }],
    ['GET', '/api/admin/audit-logs'],
  ];

  for (const [method, endpoint, body] of adminEndpoints) {
    const res = await reqJson(method, endpoint, { cookie: userCookie, body });
    assert.equal(res.status, 403, `Expected 403 for non-admin on ${method} ${endpoint}, got ${res.status}`);
  }

  // Non-admin provider listing must never contain plaintext platform keys
  const keysRes = await reqJson('GET', '/api/providers/keys', { cookie: userCookie });
  assert.equal(keysRes.status, 200);
  const serialized = JSON.stringify(keysRes.json);
  assert.equal(serialized.includes('env-gemini-fallback-key-9999'), false);
});

test('Admin manages encrypted platform keys with precedence (BYOK > DB > env), user lifecycle, registration switch, CSRF, and audit logs', async () => {
  const adminLogin = await reqJson('POST', '/api/auth/login', {
    body: { email: 'admin@carmen.local', password: 'AdminStrongPassword!2026' },
  });
  assert.equal(adminLogin.status, 200);
  assert.equal((adminLogin.json.user as { role?: string }).role, 'admin');
  const adminCookie = cookieHeader(adminLogin.setCookies);

  // CSRF check on cookie-authenticated admin mutation
  const csrfBlocked = await reqJson('PATCH', '/api/admin/settings', {
    cookie: adminCookie,
    headers: { Origin: 'https://evil.example' },
    body: { publicRegistrationEnabled: false },
  });
  assert.equal(csrfBlocked.status, 403);

  // 1) Platform API key encrypted storage & precedence (BYOK > DB > env)
  const dbSecret = 'AIza-platform-db-secret-7777';
  const putKey = await reqJson('PUT', '/api/admin/platform-keys/gemini', {
    cookie: adminCookie,
    body: { apiKey: dbSecret },
  });
  assert.equal(putKey.status, 200);
  assert.equal(JSON.stringify(putKey.json).includes(dbSecret), false, 'Admin API response must not echo plaintext key');

  const storedRow = await asyncDb.get<{ encrypted_key: string; key_last4: string }>(
    'SELECT encrypted_key, key_last4 FROM platform_provider_keys WHERE provider = ?',
    'gemini'
  );
  assert.ok(storedRow);
  assert.equal(storedRow.key_last4, '7777');
  assert.equal(storedRow.encrypted_key.includes(dbSecret), false, 'Stored key in DB must be encrypted');
  assert.match(storedRow.encrypted_key, /^v3:/);

  // DB platform key overrides env key when no BYOK key exists
  assert.equal(getPlatformFallbackKey('gemini'), dbSecret);
  const resolvedDb = resolveEffectiveProviderConfig({
    userByokConfigs: [],
    requestedProviderKeyId: 'key_platform_gemini',
  });
  assert.equal(resolvedDb?.apiKey, dbSecret);

  // User BYOK key overrides DB platform key
  const resolvedByok = resolveEffectiveProviderConfig({
    userByokConfigs: [
      {
        providerKeyId: 'key_user_byok_1',
        provider: 'gemini',
        label: 'My Gemini',
        apiKey: 'AIza-user-byok-1111',
        tierDeclared: 'paid',
        supportsTools: 'yes',
        supportsVision: 'yes',
      },
    ],
    requestedProviderKeyId: 'key_platform_gemini',
  });
  assert.equal(resolvedByok?.apiKey, 'AIza-user-byok-1111');

  // Non-admin provider keys list must never expose DB platform secret either
  const userLogin = await reqJson('POST', '/api/auth/login', {
    body: { email: 'regular@carmen.local', password: 'UserPassword123!' },
  });
  const userCookie = cookieHeader(userLogin.setCookies);
  const userId = String((userLogin.json.user as { id: string }).id);
  const nonAdminKeys = await reqJson('GET', '/api/providers/keys', { cookie: userCookie });
  assert.equal(JSON.stringify(nonAdminKeys.json).includes(dbSecret), false);

  // Deleting DB key restores env fallback
  const delKey = await reqJson('DELETE', '/api/admin/platform-keys/gemini', { cookie: adminCookie });
  assert.equal(delKey.status, 200);
  assert.equal(getPlatformFallbackKey('gemini'), 'env-gemini-fallback-key-9999');

  // 2) Deactivating user revokes active sessions and blocks login
  const disableRes = await reqJson('PATCH', `/api/admin/users/${userId}/status`, {
    cookie: adminCookie,
    body: { isActive: false },
  });
  assert.equal(disableRes.status, 200);

  const staleSession = await reqJson('GET', '/api/auth/session', { cookie: userCookie });
  assert.equal(staleSession.json.user, null);

  const blockedLogin = await reqJson('POST', '/api/auth/login', {
    body: { email: 'regular@carmen.local', password: 'UserPassword123!' },
  });
  assert.equal(blockedLogin.status, 403);

  // Re-activate & admin password reset
  const enableRes = await reqJson('PATCH', `/api/admin/users/${userId}/status`, {
    cookie: adminCookie,
    body: { isActive: true },
  });
  assert.equal(enableRes.status, 200);

  const resetSecret = 'ResetByAdmin#2026!';
  const resetRes = await reqJson('POST', `/api/admin/users/${userId}/reset-password`, {
    cookie: adminCookie,
    body: { newPassword: resetSecret },
  });
  assert.equal(resetRes.status, 200);

  const oldPwLogin = await reqJson('POST', '/api/auth/login', {
    body: { email: 'regular@carmen.local', password: 'UserPassword123!' },
  });
  assert.equal(oldPwLogin.status, 401);

  const newPwLogin = await reqJson('POST', '/api/auth/login', {
    body: { email: 'regular@carmen.local', password: resetSecret },
  });
  assert.equal(newPwLogin.status, 200);

  // 3) Public registration toggle
  const closeReg = await reqJson('PATCH', '/api/admin/settings', {
    cookie: adminCookie,
    body: { publicRegistrationEnabled: false },
  });
  assert.equal(closeReg.status, 200);

  const closedRegAttempt = await reqJson('POST', '/api/auth/register', {
    body: { email: 'blocked-new@carmen.local', password: 'Password123!' },
  });
  assert.equal(closedRegAttempt.status, 403);

  const reopenReg = await reqJson('PATCH', '/api/admin/settings', {
    cookie: adminCookie,
    body: { publicRegistrationEnabled: true },
  });
  assert.equal(reopenReg.status, 200);

  // 4) Audit logs recorded cleanly without leaking secret values
  const logsRes = await reqJson('GET', '/api/admin/audit-logs', { cookie: adminCookie });
  assert.equal(logsRes.status, 200);
  const logs = (logsRes.json.logs || []) as Array<{ action: string; actorEmail: string }>;
  assert.ok(logs.length >= 6);
  assert.ok(logs.some((l) => l.action === 'platform_key.upsert' && l.actorEmail === 'admin@carmen.local'));
  assert.ok(logs.some((l) => l.action === 'user.status_updated'));
  assert.ok(logs.some((l) => l.action === 'user.password_reset'));
  assert.ok(logs.some((l) => l.action === 'settings.registration_updated'));
  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes(dbSecret), false, 'Audit logs must never contain API keys');
  assert.equal(serializedLogs.includes(resetSecret), false, 'Audit logs must never contain passwords');
});
