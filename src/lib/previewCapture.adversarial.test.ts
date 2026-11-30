import assert from 'node:assert/strict';
import test from 'node:test';
import { injectPreviewRuntimeBridge } from '../../server/runtime/preview.ts';
import {
  PREVIEW_CAPTURE_MAX_BYTES,
  PREVIEW_CAPTURE_MAX_WIDTH,
  validatePreviewCaptureResultMessage,
} from './previewState.ts';

const TINY_PNG_B64 = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');

test('adversarial preview capture: forged postMessage without nonce or with spoofed origin is rejected', () => {
  const allowedOrigins = new Set(['https://app.carmen.local', 'null']);
  const expectedNonce = '0123456789abcdef0123456789abcdef';

  const valid = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'proj-sec-1',
    expectedNonce,
    expectedReqId: 'cap_valid_1',
    data: {
      type: 'carmen-preview-capture-result',
      projectId: 'proj-sec-1',
      bridgeNonce: expectedNonce,
      reqId: 'cap_valid_1',
      ok: true,
      imageBase64: TINY_PNG_B64,
      imageMimeType: 'image/png',
      width: 800,
      height: 600,
    },
  });
  assert.equal(valid.ok, true);

  // 1. Missing nonce
  const missingNonce = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'proj-sec-1',
    expectedNonce,
    expectedReqId: 'cap_valid_1',
    data: {
      type: 'carmen-preview-capture-result',
      projectId: 'proj-sec-1',
      reqId: 'cap_valid_1',
      ok: true,
      imageBase64: TINY_PNG_B64,
      imageMimeType: 'image/png',
      width: 800,
      height: 600,
    },
  });
  assert.equal(missingNonce.ok, false);
  if (!missingNonce.ok) assert.equal(missingNonce.reason, 'missing_or_invalid_nonce');

  // 2. Spoofed origin
  const badOrigin = validatePreviewCaptureResultMessage({
    eventOrigin: 'https://evil.example',
    allowedOrigins,
    expectedProjectId: 'proj-sec-1',
    expectedNonce,
    expectedReqId: 'cap_valid_1',
    data: {
      type: 'carmen-preview-capture-result',
      projectId: 'proj-sec-1',
      bridgeNonce: expectedNonce,
      reqId: 'cap_valid_1',
      ok: true,
      imageBase64: TINY_PNG_B64,
      imageMimeType: 'image/png',
      width: 800,
      height: 600,
    },
  });
  assert.equal(badOrigin.ok, false);
  if (!badOrigin.ok) assert.equal(badOrigin.reason, 'invalid_origin');

  // 3. Cross-project replay
  const wrongProject = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'proj-sec-1',
    expectedNonce,
    expectedReqId: 'cap_valid_1',
    data: {
      type: 'carmen-preview-capture-result',
      projectId: 'proj-other',
      bridgeNonce: expectedNonce,
      reqId: 'cap_valid_1',
      ok: true,
      imageBase64: TINY_PNG_B64,
      imageMimeType: 'image/png',
      width: 800,
      height: 600,
    },
  });
  assert.equal(wrongProject.ok, false);
  if (!wrongProject.ok) assert.equal(wrongProject.reason, 'invalid_project');

  // 4. SVG / HTML MIME smuggling attempt
  const svgMime = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'proj-sec-1',
    expectedNonce,
    expectedReqId: 'cap_valid_1',
    data: {
      type: 'carmen-preview-capture-result',
      projectId: 'proj-sec-1',
      bridgeNonce: expectedNonce,
      reqId: 'cap_valid_1',
      ok: true,
      imageBase64: Buffer.from('<svg onload=alert(1)></svg>').toString('base64'),
      imageMimeType: 'image/svg+xml',
      width: 800,
      height: 600,
    },
  });
  assert.equal(svgMime.ok, false);
  if (!svgMime.ok) assert.equal(svgMime.reason, 'invalid_mime');

  // 5. Oversized width / oversized byte payload
  const wide = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'proj-sec-1',
    expectedNonce,
    expectedReqId: 'cap_valid_1',
    data: {
      type: 'carmen-preview-capture-result',
      projectId: 'proj-sec-1',
      bridgeNonce: expectedNonce,
      reqId: 'cap_valid_1',
      ok: true,
      imageBase64: TINY_PNG_B64,
      imageMimeType: 'image/png',
      width: PREVIEW_CAPTURE_MAX_WIDTH + 1,
      height: 600,
    },
  });
  assert.equal(wide.ok, false);
  if (!wide.ok) assert.equal(wide.reason, 'oversized_dimensions');

  const huge = validatePreviewCaptureResultMessage({
    eventOrigin: 'null',
    allowedOrigins,
    expectedProjectId: 'proj-sec-1',
    expectedNonce,
    expectedReqId: 'cap_valid_1',
    data: {
      type: 'carmen-preview-capture-result',
      projectId: 'proj-sec-1',
      bridgeNonce: expectedNonce,
      reqId: 'cap_valid_1',
      ok: true,
      imageBase64: Buffer.alloc(PREVIEW_CAPTURE_MAX_BYTES + 256, 0x41).toString('base64'),
      imageMimeType: 'image/png',
      width: 640,
      height: 480,
    },
  });
  assert.equal(huge.ok, false);
  if (!huge.ok) assert.equal(huge.reason, 'oversized_payload');
});

test('adversarial preview capture: injected iframe bridge enforces parent source, origin, projectId, and nonce with zero external CDN', () => {
  const html = injectPreviewRuntimeBridge(
    '<!doctype html><html><head></head><body><h1>Hi</h1></body></html>',
    'proj-bridge-1',
    'tok-1',
    '/preview/proj-bridge-1/',
    {
      bridgeNonce: 'nonce-abc-123',
      parentOrigin: 'https://carmen.example',
    }
  );

  assert.match(html, /carmen-preview-capture/);
  assert.match(html, /carmen-preview-capture-result/);
  assert.match(html, /ev\.source!==window\.parent/);
  assert.match(html, /PARENT_ORIGIN&&ev\.origin!==PARENT_ORIGIN/);
  assert.match(html, /d\.projectId!==PID/);
  assert.match(html, /NONCE&&d\.bridgeNonce!==NONCE/);
  // Must not load external CDN scripts (html2canvas CDN, etc.)
  assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|jsdelivr|cdnjs)/i);
});
