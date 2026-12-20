import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setupPostgresTestEnv } from './testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-pw-reset-test-'));
const pgEnv = await setupPostgresTestEnv('password_reset');

process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_DISABLE_AUTO_START = '1';
process.env.CARMEN_MASTER_KEY = 'pw-reset-test-master-key-32-chars-minimum-01';
process.env.SESSION_SECRET = 'pw-reset-test-session-secret-32-chars-01';

const { app } = await import('../server');
const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('./db');
const { resetRateLimitsForTest } = await import('./middleware/rateLimiter');

let server: http.Server;
let baseUrl = '';

interface CapturedEmail {
  mailFrom: string;
  rcptTo: string[];
  data: string;
}

function createMockSmtpServer(): Promise<{
  port: number;
  messages: CapturedEmail[];
  close: () => Promise<void>;
}> {
  const messages: CapturedEmail[] = [];
  return new Promise((resolve, reject) => {
    const srv = net.createServer((socket) => {
      let buffer = '';
      let inData = false;
      let current: CapturedEmail = { mailFrom: '', rcptTo: [], data: '' };

      socket.write('220 mock.carmen.local ESMTP Ready\r\n');
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        while (true) {
          if (inData) {
            const endIdx = buffer.indexOf('\r\n.\r\n');
            if (endIdx === -1) break;
            current.data = buffer.slice(0, endIdx);
            buffer = buffer.slice(endIdx + 5);
            messages.push(current);
            current = { mailFrom: '', rcptTo: [], data: '' };
            inData = false;
            socket.write('250 2.0.0 OK queued\r\n');
            continue;
          }
          const nlIdx = buffer.indexOf('\r\n');
          if (nlIdx === -1) break;
          const line = buffer.slice(0, nlIdx);
          buffer = buffer.slice(nlIdx + 2);
          const upper = line.toUpperCase();
          if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
            socket.write('250-mock.carmen.local\r\n250 OK\r\n');
          } else if (upper.startsWith('MAIL FROM:')) {
            current.mailFrom = line.slice(10).trim();
            socket.write('250 OK\r\n');
          } else if (upper.startsWith('RCPT TO:')) {
            current.rcptTo.push(line.slice(8).trim());
            socket.write('250 OK\r\n');
          } else if (upper === 'DATA') {
            inData = true;
            socket.write('354 Start mail input\r\n');
          } else if (upper === 'QUIT') {
            socket.write('221 Bye\r\n');
            socket.end();
          } else {
            socket.write('250 OK\r\n');
          }
        }
      });
    });

    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      resolve({
        port: addr.port,
        messages,
        close: () => new Promise<void>((res) => srv.close(() => res())),
      });
    });
  });
}

async function reqJson(
  method: string,
  urlPath: string,
  opts: { cookie?: string; body?: unknown } = {}
): Promise<{ status: number; json: Record<string, unknown>; setCookies: string[] }> {
  const headers: Record<string, string> = {};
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

function extractResetToken(emailBody: string): string {
  const match = emailBody.match(/reset_token=([A-Za-z0-9_-]{20,})/) || emailBody.match(/Token:\s*([A-Za-z0-9_-]{20,})/);
  assert.ok(match && match[1], `Expected reset token in email body, got:\n${emailBody}`);
  return match[1];
}

test.before(async () => {
  await initDatabaseAsync();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_FROM;
  delete process.env.SMTP_SECURE;
  delete process.env.CARMEN_PASSWORD_RESET_RATE_LIMIT_PER_15M;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('Password reset without SMTP stays disabled and returns HTTP 501 honestly', async () => {
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_FROM;
  resetRateLimitsForTest();

  const sessionRes = await reqJson('GET', '/api/auth/session');
  assert.equal(sessionRes.status, 200);
  assert.equal(sessionRes.json.emailEnabled, false);
  assert.equal(sessionRes.json.passwordResetEmailEnabled, false);

  const forgotRes = await reqJson('POST', '/api/auth/forgot-password', {
    body: { email: 'someone@example.com' },
  });
  assert.equal(forgotRes.status, 501);
  assert.equal(forgotRes.json.code, 'EMAIL_TRANSPORT_UNAVAILABLE');
});

test('SMTP password reset prevents account enumeration, hashes tokens, revokes sessions, rejects reuse and expiry, and enforces rate limits', async () => {
  const smtp = await createMockSmtpServer();
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_FROM = 'no-reply@carmen.local';
  process.env.SMTP_SECURE = 'false';
  process.env.CARMEN_PASSWORD_RESET_RATE_LIMIT_PER_15M = '10';
  resetRateLimitsForTest();

  try {
    const sessionRes = await reqJson('GET', '/api/auth/session');
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionRes.json.emailEnabled, false);
    assert.equal(sessionRes.json.passwordResetEmailEnabled, true);

    const uniqueEmail = `reset-user-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const reg = await reqJson('POST', '/api/auth/register', {
      body: { email: uniqueEmail, password: 'InitialPassword123!', name: 'Reset User' },
    });
    assert.equal(reg.status, 201);
    const oldSessionCookie = cookieHeader(reg.setCookies);

    // 1. Account enumeration check: identical response for registered vs unknown email
    const knownRes = await reqJson('POST', '/api/auth/forgot-password', {
      body: { email: uniqueEmail },
    });
    const unknownRes = await reqJson('POST', '/api/auth/forgot-password', {
      body: { email: `nonexistent-${crypto.randomUUID().slice(0, 8)}@example.com` },
    });
    assert.equal(knownRes.status, 200);
    assert.equal(unknownRes.status, 200);
    assert.equal(knownRes.json.message, unknownRes.json.message);
    assert.equal(knownRes.json.ok, true);
    assert.equal(unknownRes.json.ok, true);

    // Only the existing active user should have received an email
    assert.equal(smtp.messages.length, 1);
    assert.ok(smtp.messages[0].rcptTo.some((r) => r.includes(uniqueEmail)));
    assert.match(smtp.messages[0].data, /\/#reset_token=/, 'Reset link must pass token in URL fragment, not query string');
    assert.equal(smtp.messages[0].data.includes('/?reset_token='), false, 'Reset link must not leak token in query string');
    const rawToken = extractResetToken(smtp.messages[0].data);

    // 2. Database must store only the SHA-256 hash, never the raw token
    const expectedHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const storedByRaw = await asyncDb.get<{ token_hash: string }>(
      'SELECT token_hash FROM password_reset_tokens WHERE token_hash = ?',
      rawToken
    );
    assert.equal(storedByRaw, undefined);
    const storedByHash = await asyncDb.get<{ token_hash: string; used_at: string | null }>(
      'SELECT token_hash, used_at FROM password_reset_tokens WHERE token_hash = ?',
      expectedHash
    );
    assert.ok(storedByHash);
    assert.equal(storedByHash.used_at, null);

    // 3. Reset password using valid token -> revokes old session & allows new password
    const resetRes = await reqJson('POST', '/api/auth/reset-password', {
      body: { token: rawToken, newPassword: 'BrandNewPassword456!' },
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.ok, true);

    const oldMe = await reqJson('GET', '/api/auth/me', { cookie: oldSessionCookie });
    assert.equal(oldMe.status, 401);

    const oldLogin = await reqJson('POST', '/api/auth/login', {
      body: { email: uniqueEmail, password: 'InitialPassword123!' },
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await reqJson('POST', '/api/auth/login', {
      body: { email: uniqueEmail, password: 'BrandNewPassword456!' },
    });
    assert.equal(newLogin.status, 200);

    // 4. Token reuse must be rejected
    const reuseRes = await reqJson('POST', '/api/auth/reset-password', {
      body: { token: rawToken, newPassword: 'AnotherPassword789!' },
    });
    assert.equal(reuseRes.status, 400);
    assert.equal(reuseRes.json.code, 'INVALID_OR_EXPIRED_RESET_TOKEN');

    // 5. Expired token must be rejected
    const secondReq = await reqJson('POST', '/api/auth/forgot-password', {
      body: { email: uniqueEmail },
    });
    assert.equal(secondReq.status, 200);
    assert.equal(smtp.messages.length, 2);
    const secondToken = extractResetToken(smtp.messages[1].data);
    const secondHash = crypto.createHash('sha256').update(secondToken).digest('hex');

    await asyncDb.run(
      'UPDATE password_reset_tokens SET expires_at = ? WHERE token_hash = ?',
      new Date(Date.now() - 60_000).toISOString(),
      secondHash
    );
    const expiredRes = await reqJson('POST', '/api/auth/reset-password', {
      body: { token: secondToken, newPassword: 'ExpiredAttemptPassword999!' },
    });
    assert.equal(expiredRes.status, 400);
    assert.equal(expiredRes.json.code, 'INVALID_OR_EXPIRED_RESET_TOKEN');

    // 6. Rate limiting must trigger HTTP 429
    process.env.CARMEN_PASSWORD_RESET_RATE_LIMIT_PER_15M = '5';
    resetRateLimitsForTest();
    let hitRateLimit = false;
    for (let i = 0; i < 8; i++) {
      const r = await reqJson('POST', '/api/auth/forgot-password', {
        body: { email: `ratelimit-${i}@example.com` },
      });
      if (r.status === 429) {
        hitRateLimit = true;
        break;
      }
    }
    assert.equal(hitRateLimit, true, 'Expected forgot-password endpoint to enforce rate limit with HTTP 429');
  } finally {
    await smtp.close();
  }
});
