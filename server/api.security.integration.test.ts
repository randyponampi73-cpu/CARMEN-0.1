import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { createApiIntegrationHarness } from './testing/apiIntegrationHarness';

const harness = await createApiIntegrationHarness('api_security');
const { apiJson, resetRateLimitsForTest, asyncDb } = harness;
let baseUrl = '';

test.before(async () => {
  baseUrl = await harness.start();
});

test.after(async () => {
  await harness.stop();
});

test('Ephemeral local-only models endpoint and shared-key daily request/token/cost quota metering', async () => {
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

test('Per-category rate limiter emits X-RateLimit-* + Retry-After headers and project ZIP import blocks compression bombs & deep paths', async () => {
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

test('/api/health exposes rateLimiter & DB TLS metadata to authed users, JSON null bodies return 400 cleanly, and removed Android routes return 404', async () => {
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

test('Password policy, login throttle, pre-auth body limits, magic-link/verify 501, requestId, undecryptable keys, scrubbedFiles, and global shared-key cap', async () => {
  resetRateLimitsForTest();

  // Reject password < 8 chars
  const shortPw = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'shortpw@example.com', password: 'short6', name: 'Short' },
  });
  assert.equal(shortPw.status, 400);

  // /api/auth/magic-link/verify consistently returns 501 EMAIL_TRANSPORT_UNAVAILABLE
  const magicVerify = await apiJson('/api/auth/magic-link/verify', {
    method: 'POST',
    body: { token: 'any-token' },
  });
  assert.equal(magicVerify.status, 501);
  assert.equal(magicVerify.json.code, 'EMAIL_TRANSPORT_UNAVAILABLE');

  // X-Request-Id header returned on responses and errors
  assert.ok(magicVerify.headers.get('x-request-id'));

  // Unauthenticated large payload to deferred route (/api/projects/import-zip) is rejected 401 BEFORE body parsing
  const unauthZip = await fetch(`${baseUrl}/api/projects/import-zip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Unauth', zipBase64: 'A'.repeat(2 * 1024 * 1024) }),
  });
  assert.equal(unauthZip.status, 401);

  // Per-account+IP failed login throttling returns 429 after 10 failures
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

  // Oversized prompt, invalid image MIME, and oversized env var value return 400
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

  // ZIP import reports scrubbedFiles when secret patterns are redacted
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

  // Undecryptable BYOK keys are explicitly reported in /api/providers/keys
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

  // Global shared-key daily cap blocks third user after global budget exhausted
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

test('Per-user project/storage quotas return 403/413 and preview bridge enforces header allowlist, safe query, and base64 binary responses', async () => {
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

test('Server-saved Ollama provider keys persist, return, update, and clear ollamaOptions cleanly', async () => {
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

test('Storage quota counts disk binary assets, enforces UTF-8 OCTET_LENGTH + copies binary assets on duplicate, reclaims quota on delete, and prevents concurrent quota bypass', async () => {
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

test('Auth register preserves locale/theme, skills/projects reject type confusion & array bodies, and resolveServerListenOptions clamps PORT > 65535', async () => {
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

test('/api/projects/:id/chat rejects forbidden or CRLF localProviderConfig.extraHeaders with HTTP 400', async () => {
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

test('Change-password, logout-all + preview token revocation, demo gate, demo CSRF, preview Origin mismatch & Permissions-Policy', async () => {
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

test('Cross-tenant sequence manipulation via schema.sql is rejected before backend/start and leaves victim sequence intact', async () => {
  const regA = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'seq-victim@example.com', password: 'Victim123!@#', name: 'Victim A' },
  });
  assert.equal(regA.status, 201);
  const tokenA = regA.cookieToken;
  assert.ok(tokenA);

  const regB = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'seq-attacker@example.com', password: 'Attacker123!@#', name: 'Attacker B' },
  });
  assert.equal(regB.status, 201);
  const tokenB = regB.cookieToken;
  assert.ok(tokenB);

  // Victim A creates a full-stack todo project whose schema creates a sequence (`todos_id_seq`)
  const projARes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenA,
    body: { name: 'Victim Todos', type: 'web', templateId: 'web-todo-postgres' },
  });
  assert.equal(projARes.status, 201);
  const projectAId = String((projARes.json.project as { id: string }).id);

  // Ensure Victim A's schema is initialized and read its initial sequence value
  const dbARes = await apiJson(`/api/projects/${projectAId}/database`, { token: tokenA });
  assert.equal(dbARes.status, 200);

  const { getTenantSchemaName } = await import('./db/postgres');
  const schemaA = getTenantSchemaName(projectAId);
  const seqBefore = await asyncDb.queryTenant<{ last_value: string | number }>(
    projectAId,
    'SELECT last_value FROM todos_id_seq'
  );
  const initialLastValue = Number(seqBefore.rows[0]?.last_value ?? 0);
  assert.ok(initialLastValue >= 1, `Expected victim sequence to exist with last_value >= 1, got ${initialLastValue}`);

  // Attacker B creates a full-stack project and tries nextval() + setval() against Victim A's sequence in schema.sql
  const projBRes = await apiJson('/api/projects', {
    method: 'POST',
    token: tokenB,
    body: { name: 'Attacker Project', type: 'web', templateId: 'web-todo-postgres' },
  });
  assert.equal(projBRes.status, 201);
  const projectBId = String((projBRes.json.project as { id: string }).id);

  const maliciousSchema = `
    CREATE TABLE IF NOT EXISTS notes (id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, body TEXT);
    SELECT nextval('${schemaA}.todos_id_seq');
    SELECT setval('${schemaA}.todos_id_seq', 1000);
  `;
  const writeSchemaRes = await apiJson(`/api/projects/${projectBId}/files`, {
    method: 'PUT',
    token: tokenB,
    body: { path: 'schema.sql', content: maliciousSchema },
  });
  assert.equal(writeSchemaRes.status, 200);
  assert.equal(writeSchemaRes.json.runtimeStatus, 'error');
  assert.match(String(writeSchemaRes.json.runtimeError || ''), /lintas skema|ditolak/i);

  // Calling backend/start must also fail before starting the backend process
  const startBRes = await apiJson(`/api/projects/${projectBId}/backend/start`, {
    method: 'POST',
    token: tokenB,
  });
  assert.equal(startBRes.status, 500);
  assert.equal(startBRes.json.ok, false);
  assert.equal((startBRes.json.backend as { status?: string })?.status, 'error');
  assert.match(String((startBRes.json.backend as { lastError?: string })?.lastError || ''), /lintas skema|ditolak/i);

  // Victim A's sequence must remain completely untouched
  const seqAfter = await asyncDb.queryTenant<{ last_value: string | number }>(
    projectAId,
    'SELECT last_value FROM todos_id_seq'
  );
  const afterLastValue = Number(seqAfter.rows[0]?.last_value ?? 0);
  assert.equal(afterLastValue, initialLastValue, 'Victim A sequence value must not change after cross-tenant attack');
});

test('Main UI routes send Content-Security-Policy and X-Frame-Options: DENY while /preview/* preserves its isolated CSP policy and Caddyfile enables conditional HSTS', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { buildMainUiCsp } = await import('../server');

  // 1) Non-preview routes (static UI assets & API) receive CSP + X-Frame-Options: DENY
  for (const routePath of ['/logos/coarena.svg', '/api/health']) {
    const res = await fetch(`${baseUrl}${routePath}`);
    assert.equal(res.status, 200, `Expected 200 for ${routePath}`);
    const csp = res.headers.get('content-security-policy') || '';
    const xfo = res.headers.get('x-frame-options') || '';
    assert.ok(csp.length > 0, `${routePath} must return Content-Security-Policy header`);
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(xfo, 'DENY');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }

  // Production CSP omits unsafe-eval and enforces frame-ancestors 'none'
  const prodCsp = buildMainUiCsp({ NODE_ENV: 'production' });
  assert.match(prodCsp, /default-src 'self'/);
  assert.match(prodCsp, /frame-ancestors 'none'/);
  assert.doesNotMatch(prodCsp, /'unsafe-eval'/);

  // 2) /preview/* keeps its dedicated per-project preview CSP policy and is NOT overridden with X-Frame-Options: DENY
  const reg = await apiJson('/api/auth/register', {
    method: 'POST',
    body: { email: 'csp-preview@example.com', password: 'Password123!@#', name: 'CSP Preview User' },
  });
  assert.equal(reg.status, 201);
  const token = reg.cookieToken;
  const projRes = await apiJson('/api/projects', {
    method: 'POST',
    token,
    body: { name: 'Preview CSP Check', type: 'web', templateId: 'web-static-html' },
  });
  assert.equal(projRes.status, 201);
  const projectId = String((projRes.json.project as { id: string }).id);
  const tokRes = await apiJson(`/api/projects/${projectId}/preview-token`, { token });
  assert.equal(tokRes.status, 200);
  const previewToken = String(tokRes.json.token);

  const previewRes = await fetch(`${baseUrl}/preview/${projectId}/`, {
    headers: { 'X-Carmen-Preview-Token': previewToken },
  });
  assert.equal(previewRes.status, 200);
  const previewCsp = previewRes.headers.get('content-security-policy') || '';
  assert.equal(previewRes.headers.get('x-frame-options'), null, '/preview/* must not set X-Frame-Options: DENY');
  assert.match(previewCsp, new RegExp(`/preview/${projectId}/`), '/preview/* must retain its per-project CSP scope');
  assert.doesNotMatch(previewCsp, /frame-ancestors 'none'/, '/preview/* must retain its existing frame-ancestors policy');

  // 3) Caddyfile enables Strict-Transport-Security conditionally for non-localhost HTTPS production traffic
  const caddyfile = fs.readFileSync(path.resolve(process.cwd(), 'Caddyfile'), 'utf8');
  assert.match(caddyfile, /@https_prod\s*\{[\s\S]*protocol https[\s\S]*not host localhost/);
  assert.match(caddyfile, /header @https_prod\s*\{[\s\S]*Strict-Transport-Security\s+"max-age=31536000; includeSubDomains"/);
  assert.doesNotMatch(caddyfile, /#\s*Strict-Transport-Security/, 'HSTS directive should be active, not commented out');
});


