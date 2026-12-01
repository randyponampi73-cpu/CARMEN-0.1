import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPreviewHttpResponse,
  createPreviewRequestId,
  resolvePreviewFetchCredentials,
  scrubClientPreviewMessage,
} from './previewState';

test('resolvePreviewFetchCredentials uses include for same-origin and omit for cross-origin previewOrigin', () => {
  assert.equal(resolvePreviewFetchCredentials('', 'https://ais-dev-abc.run.app'), 'include');
  assert.equal(
    resolvePreviewFetchCredentials('https://ais-dev-abc.run.app', 'https://ais-dev-abc.run.app'),
    'include'
  );
  assert.equal(
    resolvePreviewFetchCredentials('https://preview-sandbox.example.com', 'https://app.example.com'),
    'omit'
  );
});

test('classifyPreviewHttpResponse distinguishes 202 installing, 401/403 auth, 429 JSON, proxy redirects, HTML errors, and 200 HTML', () => {
  const installing = classifyPreviewHttpResponse({
    status: 202,
    redirected: false,
    url: '/preview/p1/',
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ installing: true, packageManager: 'npm', missingPackages: ['zod', 'recharts'] }),
    installingHeader: '1',
    previewBasePath: '/preview/p1/',
  });
  assert.equal(installing.kind, 'installing');
  if (installing.kind === 'installing') {
    assert.equal(installing.packageManager, 'npm');
    assert.deepEqual(installing.missingPackages, ['zod', 'recharts']);
  }

  const rateLimited = classifyPreviewHttpResponse({
    status: 429,
    redirected: false,
    url: '/preview/p1/',
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ error: 'Terlalu banyak permintaan ke endpoint pratinjau.', code: 'RATE_LIMITED' }),
    installingHeader: null,
    previewBasePath: '/preview/p1/',
  });
  assert.equal(rateLimited.kind, 'non_html_error');
  if (rateLimited.kind === 'non_html_error') {
    assert.equal(rateLimited.status, 429);
    assert.match(rateLimited.message, /Terlalu banyak permintaan/);
  }

  const proxyRedirect = classifyPreviewHttpResponse({
    status: 200,
    redirected: true,
    url: 'https://accounts.google.com/v3/signin',
    contentType: 'text/html',
    body: '<html><body>Sign in</body></html>',
    installingHeader: null,
    previewBasePath: '/preview/p1/',
  });
  assert.equal(proxyRedirect.kind, 'proxy_redirect');

  const authFail = classifyPreviewHttpResponse({
    status: 403,
    redirected: false,
    url: '/preview/p1/',
    contentType: 'text/html; charset=utf-8',
    body: '<html><body><h1>Token invalid</h1><p>Token pratinjau kedaluwarsa</p></body></html>',
    installingHeader: null,
    previewBasePath: '/preview/p1/',
  });
  assert.equal(authFail.kind, 'auth_failed');
  if (authFail.kind === 'auth_failed') {
    assert.equal(authFail.status, 403);
    assert.match(authFail.message, /Token pratinjau kedaluwarsa/);
  }

  const htmlError = classifyPreviewHttpResponse({
    status: 500,
    redirected: false,
    url: '/preview/p1/',
    contentType: 'text/html; charset=utf-8',
    body: '<html><head><script>carmen-preview-error</script></head><body><p>Syntax error in App.tsx:12</p></body></html>',
    installingHeader: null,
    previewBasePath: '/preview/p1/',
  });
  assert.equal(htmlError.kind, 'html_error');
  if (htmlError.kind === 'html_error') {
    assert.match(htmlError.fallbackMessage, /Syntax error in App\.tsx:12/);
  }

  const okHtml = classifyPreviewHttpResponse({
    status: 200,
    redirected: false,
    url: '/preview/p1/',
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><html><body><div id="root"></div></body></html>',
    installingHeader: null,
    previewBasePath: '/preview/p1/',
  });
  assert.equal(okHtml.kind, 'html_ok');

  const emptyOk = classifyPreviewHttpResponse({
    status: 200,
    redirected: false,
    url: '/preview/p1/',
    contentType: 'text/html; charset=utf-8',
    body: '   ',
    installingHeader: null,
    previewBasePath: '/preview/p1/',
  });
  assert.equal(emptyOk.kind, 'non_html_error');
});

test('scrubClientPreviewMessage redacts tokens, cookies, and API keys while createPreviewRequestId returns safe short IDs', () => {
  const dirty =
    'GET /preview/p1/t/abc.def?pt=tok123 Cookie: carmen_session=secret123; carmen_preview_p1=pv123 X-Carmen-Preview-Token: tok999 key=sk-1234567890abcdef';
  const clean = scrubClientPreviewMessage(dirty);
  assert.equal(clean.includes('tok123'), false);
  assert.equal(clean.includes('secret123'), false);
  assert.equal(clean.includes('pv123'), false);
  assert.equal(clean.includes('tok999'), false);
  assert.equal(clean.includes('sk-1234567890abcdef'), false);

  const reqId = createPreviewRequestId();
  assert.match(reqId, /^prv_[a-f0-9]{12}$/);

  const htmlErr = classifyPreviewHttpResponse({
    status: 500,
    redirected: false,
    url: '/preview/p1/',
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><html><body><p>Dependensi &quot;missing-pkg&quot; tidak ditemukan</p><script>postMessage({type:"carmen-preview-error"})</script></body></html>',
    installingHeader: null,
    previewBasePath: '/preview/p1/',
  });
  assert.equal(htmlErr.kind, 'html_error');
  if (htmlErr.kind === 'html_error') {
    assert.equal(htmlErr.fallbackMessage, 'Dependensi "missing-pkg" tidak ditemukan');
  }
});

test('validatePreviewCaptureResultMessage accepts valid bounded captures and rejects forged origin/nonce/project/oversized messages', async () => {
  const {
    PREVIEW_CAPTURE_MAX_BYTES,
    PREVIEW_CAPTURE_MAX_WIDTH,
    validatePreviewCaptureResultMessage,
  } = await import('./previewState');

  const allowedOrigins = new Set(['null', 'https://app.carmen.test']);
  const validBase64 = Buffer.from('fake-png-bytes-1234').toString('base64');
  const basePayload = {
    type: 'carmen-preview-capture-result',
    projectId: 'prj_123',
    bridgeNonce: 'nonce_abc123',
    reqId: 'cap_01',
    ok: true,
    imageBase64: validBase64,
    imageMimeType: 'image/png',
    width: 800,
    height: 600,
    byteLength: 19,
  };

  // Valid message accepted
  const ok = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'prj_123',
    expectedNonce: 'nonce_abc123',
    expectedReqId: 'cap_01',
    data: basePayload,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.imageMimeType, 'image/png');
    assert.equal(ok.width, 800);
    assert.equal(ok.imageBase64, validBase64);
  }

  // Missing nonce rejected
  const noNonce = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'prj_123',
    expectedNonce: 'nonce_abc123',
    expectedReqId: 'cap_01',
    data: { ...basePayload, bridgeNonce: undefined },
  });
  assert.equal(noNonce.ok, false);
  if (!noNonce.ok) assert.equal(noNonce.reason, 'missing_or_invalid_nonce');

  // Wrong nonce rejected
  const wrongNonce = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'prj_123',
    expectedNonce: 'nonce_abc123',
    expectedReqId: 'cap_01',
    data: { ...basePayload, bridgeNonce: 'forged_nonce' },
  });
  assert.equal(wrongNonce.ok, false);
  if (!wrongNonce.ok) assert.equal(wrongNonce.reason, 'missing_or_invalid_nonce');

  // Wrong origin rejected
  const wrongOrigin = validatePreviewCaptureResultMessage({
    eventOrigin: 'https://evil.attacker.example',
    allowedOrigins,
    expectedProjectId: 'prj_123',
    expectedNonce: 'nonce_abc123',
    expectedReqId: 'cap_01',
    data: basePayload,
  });
  assert.equal(wrongOrigin.ok, false);
  if (!wrongOrigin.ok) assert.equal(wrongOrigin.reason, 'invalid_origin');

  // Wrong projectId & reqId rejected
  const wrongProject = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'prj_123',
    expectedNonce: 'nonce_abc123',
    expectedReqId: 'cap_01',
    data: { ...basePayload, projectId: 'prj_other' },
  });
  assert.equal(wrongProject.ok, false);
  if (!wrongProject.ok) assert.equal(wrongProject.reason, 'invalid_project');

  const wrongReqId = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'prj_123',
    expectedNonce: 'nonce_abc123',
    expectedReqId: 'cap_01',
    data: { ...basePayload, reqId: 'cap_stale' },
  });
  assert.equal(wrongReqId.ok, false);
  if (!wrongReqId.ok) assert.equal(wrongReqId.reason, 'invalid_req_id');

  // Disallowed MIME (e.g. image/svg+xml) rejected
  const badMime = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'prj_123',
    expectedNonce: 'nonce_abc123',
    expectedReqId: 'cap_01',
    data: { ...basePayload, imageMimeType: 'image/svg+xml' },
  });
  assert.equal(badMime.ok, false);
  if (!badMime.ok) assert.equal(badMime.reason, 'invalid_mime');

  // Oversized width & oversized payload rejected
  const wide = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'prj_123',
    expectedNonce: 'nonce_abc123',
    expectedReqId: 'cap_01',
    data: { ...basePayload, width: PREVIEW_CAPTURE_MAX_WIDTH + 1 },
  });
  assert.equal(wide.ok, false);
  if (!wide.ok) assert.equal(wide.reason, 'oversized_dimensions');

  const hugeBase64 = Buffer.alloc(PREVIEW_CAPTURE_MAX_BYTES + 128, 1).toString('base64');
  const huge = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'prj_123',
    expectedNonce: 'nonce_abc123',
    expectedReqId: 'cap_01',
    data: { ...basePayload, imageBase64: hugeBase64 },
  });
  assert.equal(huge.ok, false);
  if (!huge.ok) assert.equal(huge.reason, 'oversized_payload');
});

test('P0 Preview API bridge rejects all literal/encoded path traversal, double-encoding, smuggling, and origin escape vectors', async () => {
  const {
    resolvePreviewBridgeCredentials,
    validatePreviewBridgeApiPath,
    validatePreviewBridgeAssetPath,
  } = await import('./previewState');

  // Bridge fetches MUST NEVER send parent app cookies
  assert.equal(resolvePreviewBridgeCredentials(), 'omit');

  const baseOrigins = [
    { previewBasePath: '/preview/prj_demo123/', currentWindowOrigin: 'https://app.carmen.test' },
    { previewBasePath: 'https://preview.carmen.test/preview/prj_demo123/', currentWindowOrigin: 'https://app.carmen.test' },
  ];

  const adversarialApiPayloads = [
    'api/../../../api/auth/me',
    'api/%2e%2e/%2e%2e/%2e%2e/api/auth/me',
    'api/%2E%2E/%2E%2E/%2E%2E/api/providers/keys',
    'api/%252e%252e/%252e%252e/%252e%252e/api/auth/me',
    'api/%2e%2E/%2E%2e/api/projects',
    'api/..%2f..%2fapi/auth/me',
    'api/items/%2f..%2f..%2fapi/auth/me',
    'api/items%2F..%2F..%2Fapi/auth/me',
    'api/items/%5c..%5c..%5capi/auth/me',
    'api/items%5C..%5Capi/auth/me',
    'api/items\\..\\..\\api/auth/me',
    'api//items',
    'api/items//1',
    '/api/auth/me',
    '//evil.attacker.example/api/items',
    'https://evil.attacker.example/api/items',
    'http://app.carmen.test/api/auth/me',
    'api/.',
    'api/..',
    'api/items/.',
    'api/items/%2e',
    'api/items/%2e.',
    'api/items/.%2e',
    'api/items%00/x',
    'api/items?pt=leaked_token',
    'api/items?a=1?b=2',
    'api/items#fragment',
    'api/items\r\nX-Injected: 1',
    'api/user@evil.example/items',
    'api/%ZZinvalid',
    'api/',
    '',
  ];

  for (const ctx of baseOrigins) {
    for (const payload of adversarialApiPayloads) {
      const res = validatePreviewBridgeApiPath({
        rawApiPath: payload,
        previewBasePath: ctx.previewBasePath,
        currentWindowOrigin: ctx.currentWindowOrigin,
      });
      assert.equal(res.ok, false, `Expected adversarial apiPath "${payload}" to be rejected for base "${ctx.previewBasePath}"`);
    }

    // Legitimate preview API paths MUST still work cleanly
    const valid1 = validatePreviewBridgeApiPath({
      rawApiPath: 'api/tasks',
      previewBasePath: ctx.previewBasePath,
      currentWindowOrigin: ctx.currentWindowOrigin,
    });
    assert.equal(valid1.ok, true);
    if (valid1.ok) {
      assert.ok(valid1.targetUrl.endsWith('/preview/prj_demo123/api/tasks'));
    }

    const valid2 = validatePreviewBridgeApiPath({
      rawApiPath: 'api/v1/tasks/42?status=open&q=hello%20world',
      previewBasePath: ctx.previewBasePath,
      currentWindowOrigin: ctx.currentWindowOrigin,
    });
    assert.equal(valid2.ok, true);
    if (valid2.ok) {
      assert.ok(valid2.targetUrl.endsWith('/preview/prj_demo123/api/v1/tasks/42?status=open&q=hello%20world'));
    }
  }

  // Adversarial asset paths rejected
  const adversarialAssetPayloads = [
    '../api/auth/me',
    '%2e%2e/secret.png',
    '%252e%252e/secret.png',
    'assets/%2e%2e/secret.png',
    'assets\\..\\secret.png',
    'api/tasks',
    '//evil.example/logo.png',
    'https://evil.example/logo.png',
    'assets//logo.png',
    'assets/./logo.png',
    'assets/logo.png?pt=secret',
    'assets/logo.png#hash',
    'user@evil.example/logo.png',
  ];
  for (const payload of adversarialAssetPayloads) {
    const res = validatePreviewBridgeAssetPath({
      rawAssetPath: payload,
      previewBasePath: '/preview/prj_demo123/',
      currentWindowOrigin: 'https://app.carmen.test',
    });
    assert.equal(res.ok, false, `Expected adversarial assetPath "${payload}" to be rejected`);
  }

  const validAsset = validatePreviewBridgeAssetPath({
    rawAssetPath: 'assets/images/logo-v2.png',
    previewBasePath: '/preview/prj_demo123/',
    currentWindowOrigin: 'https://app.carmen.test',
  });
  assert.equal(validAsset.ok, true);
  if (validAsset.ok) {
    assert.equal(validAsset.targetUrl, '/preview/prj_demo123/assets/images/logo-v2.png');
  }
});

