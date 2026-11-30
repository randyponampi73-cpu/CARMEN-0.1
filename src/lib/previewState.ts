export type PreviewLifecycleStage =
  | 'empty'
  | 'installing'
  | 'loading_html'
  | 'mounting_iframe'
  | 'ready'
  | 'error';

export type PreviewResponseClassification =
  | {
      kind: 'installing';
      status: number;
      packageManager?: 'npm' | 'bun';
      missingPackages?: string[];
    }
  | {
      kind: 'auth_failed';
      status: number;
      code: string;
      message: string;
    }
  | {
      kind: 'proxy_redirect';
      status: number;
      message: string;
    }
  | {
      kind: 'non_html_error';
      status: number;
      message: string;
    }
  | {
      kind: 'html_error';
      status: number;
      html: string;
      fallbackMessage: string;
    }
  | {
      kind: 'html_ok';
      status: number;
      html: string;
    };

export interface PreviewDiagnosticEvent {
  projectId: string;
  previewRequestId: string;
  stage: PreviewLifecycleStage;
  event: string;
  status?: number;
  durationMs?: number;
  lifecycleState?: string;
  installStatus?: string;
  reason?: string;
}

export function createPreviewRequestId(): string {
  const bytes = new Uint8Array(6);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return `prv_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function scrubClientPreviewMessage(text: string): string {
  return String(text || '')
    .replace(/(\/preview\/[^/\s?#]+\/t\/)[A-Za-z0-9._-]+/gi, '$1[REDACTED_TOKEN]')
    .replace(/([?&]pt=)[A-Za-z0-9._-]+/gi, '$1[REDACTED_TOKEN]')
    .replace(/(carmen_preview_[A-Za-z0-9_-]+=)[^;\s]+/gi, '$1[REDACTED_COOKIE]')
    .replace(/(carmen_session=)[^;\s]+/gi, '$1[REDACTED_SESSION]')
    .replace(/(X-Carmen-Preview-Token\s*[:=]\s*)[A-Za-z0-9._-]+/gi, '$1[REDACTED_TOKEN]')
    .replace(/(Authorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED_TOKEN]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})\b/g, '[REDACTED_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_TOKEN]');
}

/**
 * Determine fetch credentials policy for preview requests:
 * - Same-origin preview (default, including authenticated HTTPS reverse proxies such as AI Studio / Cloud Run):
 *   use 'include' so proxy session cookies pass through to Express alongside X-Carmen-Preview-Token.
 * - Cross-origin sandbox domain (explicit PREVIEW_ORIGIN !== window.location.origin):
 *   use 'omit' so main app session cookies are never transmitted cross-origin; auth uses X-Carmen-Preview-Token.
 */
export function resolvePreviewFetchCredentials(
  normalizedPreviewOrigin: string,
  currentWindowOrigin: string
): RequestCredentials {
  if (!normalizedPreviewOrigin) return 'include';
  if (currentWindowOrigin && normalizedPreviewOrigin === currentWindowOrigin) return 'include';
  return 'omit';
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractMessageFromBody(body: string, contentType: string): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  if (contentType.includes('application/json') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        return scrubClientPreviewMessage(parsed.error.trim()).slice(0, 400);
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return scrubClientPreviewMessage(parsed.message.trim()).slice(0, 400);
      }
    } catch {
      // Fall through to text extraction
    }
  }
  const pMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(trimmed);
  if (pMatch) {
    const plain = decodeBasicHtmlEntities(pMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (plain) return scrubClientPreviewMessage(plain).slice(0, 400);
  }
  const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(trimmed);
  if (h1Match) {
    const plain = decodeBasicHtmlEntities(h1Match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (plain) return scrubClientPreviewMessage(plain).slice(0, 400);
  }
  const stripped = decodeBasicHtmlEntities(trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  return scrubClientPreviewMessage(stripped).slice(0, 300);
}

export function classifyPreviewHttpResponse(opts: {
  status: number;
  redirected: boolean;
  url: string;
  contentType: string;
  body: string;
  installingHeader: string | null;
  previewBasePath: string;
}): PreviewResponseClassification {
  const ct = (opts.contentType || '').toLowerCase();
  const body = opts.body || '';

  // 1. Non-blocking dependency installation response (HTTP 202 or X-Carmen-Preview-Installing: 1)
  if (opts.status === 202 || opts.installingHeader === '1') {
    let packageManager: 'npm' | 'bun' | undefined;
    let missingPackages: string[] | undefined;
    try {
      const parsed = JSON.parse(body) as {
        packageManager?: unknown;
        missingPackages?: unknown;
      };
      if (parsed.packageManager === 'npm' || parsed.packageManager === 'bun') {
        packageManager = parsed.packageManager;
      }
      if (Array.isArray(parsed.missingPackages)) {
        missingPackages = parsed.missingPackages.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      // Optional metadata
    }
    return { kind: 'installing', status: opts.status, packageManager, missingPackages };
  }

  // 2. Proxy redirect outside /preview/ (e.g. upstream auth gateway redirect to external login page)
  if (opts.redirected && opts.url && !opts.url.includes('/preview/')) {
    return {
      kind: 'proxy_redirect',
      status: opts.status,
      message: 'Preview request was redirected by an upstream proxy. Reload the page or sign in again.',
    };
  }

  // 3. Authentication / authorization failure (401 / 403)
  if (opts.status === 401 || opts.status === 403) {
    const extracted = extractMessageFromBody(body, ct);
    let code = opts.status === 401 ? 'UNAUTHORIZED' : 'INVALID_TOKEN';
    if (ct.includes('application/json') || body.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(body) as { code?: unknown };
        if (typeof parsed.code === 'string' && parsed.code) code = parsed.code;
      } catch {
        // Keep default code
      }
    } else if (body.includes('"URL_TOKEN_FORBIDDEN"')) {
      code = 'URL_TOKEN_FORBIDDEN';
    }
    return {
      kind: 'auth_failed',
      status: opts.status,
      code,
      message: extracted || `Preview authorization failed (HTTP ${opts.status}).`,
    };
  }

  // 4. Other non-2xx responses (404, 429, 500, 502, 503, etc.)
  if (opts.status < 200 || opts.status >= 300) {
    const extracted = extractMessageFromBody(body, ct);
    const isHtml = ct.includes('text/html');
    const hasCarmenErrorBridge = body.includes('carmen-preview-error');
    if (isHtml && hasCarmenErrorBridge) {
      return {
        kind: 'html_error',
        status: opts.status,
        html: body,
        fallbackMessage: extracted || `Preview failed with HTTP ${opts.status}.`,
      };
    }
    return {
      kind: 'non_html_error',
      status: opts.status,
      message: extracted || `Preview server returned HTTP ${opts.status}.`,
    };
  }

  // 5. 2xx response must be non-empty HTML
  if (!body.trim()) {
    return {
      kind: 'non_html_error',
      status: opts.status,
      message: 'Preview server returned an empty document.',
    };
  }

  if (ct && !ct.includes('text/html') && !ct.includes('application/xhtml+xml')) {
    return {
      kind: 'non_html_error',
      status: opts.status,
      message: `Unexpected preview content type: ${scrubClientPreviewMessage(ct)}`,
    };
  }

  return {
    kind: 'html_ok',
    status: opts.status,
    html: body,
  };
}

export function logPreviewDiagnostic(event: PreviewDiagnosticEvent): void {
  if (typeof console === 'undefined' || typeof console.info !== 'function') return;
  const payload: Record<string, unknown> = {
    projectId: event.projectId,
    previewRequestId: event.previewRequestId,
    stage: event.stage,
    event: event.event,
  };
  if (typeof event.status === 'number') payload.status = event.status;
  if (typeof event.durationMs === 'number') payload.durationMs = Math.round(event.durationMs);
  if (event.lifecycleState) payload.lifecycleState = event.lifecycleState;
  if (event.installStatus) payload.installStatus = event.installStatus;
  if (event.reason) payload.reason = scrubClientPreviewMessage(event.reason).slice(0, 240);
  console.info('[CARMEN Preview]', payload);
}

export const PREVIEW_CAPTURE_MAX_WIDTH = 1280;
export const PREVIEW_CAPTURE_MAX_BYTES = 1_572_864; // 1.5 MB
const ALLOWED_CAPTURE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const SAFE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export type PreviewCaptureValidationResult =
  | {
      ok: true;
      reqId: string;
      imageBase64: string;
      imageMimeType: 'image/png' | 'image/jpeg' | 'image/webp';
      width: number;
      height: number;
      byteLength: number;
    }
  | {
      ok: false;
      reason:
        | 'invalid_origin'
        | 'invalid_payload'
        | 'invalid_project'
        | 'missing_or_invalid_nonce'
        | 'invalid_req_id'
        | 'capture_failed'
        | 'invalid_mime'
        | 'oversized_dimensions'
        | 'oversized_payload';
      error: string;
    };

/**
 * Strictly validates a `carmen-preview-capture-result` postMessage from the sandboxed preview iframe.
 * Rejects forged messages missing/mismatching `bridgeNonce`, wrong origin, wrong projectId,
 * mismatched reqId, non-image MIME types, or dimensions/bytes exceeding safe limits.
 */
export function validatePreviewCaptureResultMessage(params: {
  eventOrigin: string;
  allowedOrigins: ReadonlySet<string>;
  expectedProjectId: string;
  expectedNonce: string;
  expectedReqId?: string | null;
  data: unknown;
}): PreviewCaptureValidationResult {
  const { eventOrigin, allowedOrigins, expectedProjectId, expectedNonce, expectedReqId, data } = params;

  if (!eventOrigin || !allowedOrigins.has(eventOrigin)) {
    return { ok: false, reason: 'invalid_origin', error: 'Origin pesan screenshot tidak diizinkan.' };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, reason: 'invalid_payload', error: 'Payload pesan screenshot tidak valid.' };
  }

  const msg = data as Record<string, unknown>;
  if (msg.type !== 'carmen-preview-capture-result') {
    return { ok: false, reason: 'invalid_payload', error: 'Tipe pesan bukan hasil tangkapan pratinjau.' };
  }

  if (typeof msg.projectId !== 'string' || !expectedProjectId || msg.projectId !== expectedProjectId) {
    return { ok: false, reason: 'invalid_project', error: 'projectId pesan screenshot tidak cocok.' };
  }

  // Nonce is strictly required (fail-closed if missing or mismatched)
  if (!expectedNonce || typeof msg.bridgeNonce !== 'string' || msg.bridgeNonce !== expectedNonce) {
    return { ok: false, reason: 'missing_or_invalid_nonce', error: 'Nonce keamanan bridge tidak valid atau hilang.' };
  }

  const reqId = typeof msg.reqId === 'string' ? msg.reqId.trim() : '';
  if (!reqId || (expectedReqId && reqId !== expectedReqId)) {
    return { ok: false, reason: 'invalid_req_id', error: 'reqId tangkapan tidak cocok.' };
  }

  if (msg.ok !== true) {
    const errText =
      typeof msg.error === 'string' && msg.error.trim()
        ? scrubClientPreviewMessage(msg.error.trim()).slice(0, 240)
        : 'Gagal menangkap pratinjau.';
    return { ok: false, reason: 'capture_failed', error: errText };
  }

  const mime = typeof msg.imageMimeType === 'string' ? msg.imageMimeType.trim().toLowerCase() : '';
  if (!ALLOWED_CAPTURE_MIME_TYPES.has(mime)) {
    return { ok: false, reason: 'invalid_mime', error: 'Format gambar screenshot tidak didukung.' };
  }

  const width = Number(msg.width);
  const height = Number(msg.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > PREVIEW_CAPTURE_MAX_WIDTH || height > 2400) {
    return {
      ok: false,
      reason: 'oversized_dimensions',
      error: `Dimensi screenshot melebihi batas maksimum (${PREVIEW_CAPTURE_MAX_WIDTH}px).`,
    };
  }

  const imageBase64 = typeof msg.imageBase64 === 'string' ? msg.imageBase64.trim() : '';
  if (!imageBase64 || imageBase64.length % 4 !== 0 || !SAFE_BASE64_RE.test(imageBase64)) {
    return { ok: false, reason: 'invalid_payload', error: 'Data gambar base64 tidak valid.' };
  }

  const padding = imageBase64.endsWith('==') ? 2 : imageBase64.endsWith('=') ? 1 : 0;
  const decodedBytes = Math.floor((imageBase64.length * 3) / 4) - padding;
  if (decodedBytes <= 0 || decodedBytes > PREVIEW_CAPTURE_MAX_BYTES) {
    return {
      ok: false,
      reason: 'oversized_payload',
      error: `Ukuran screenshot melebihi batas maksimum (${Math.round(PREVIEW_CAPTURE_MAX_BYTES / 1024)} KB).`,
    };
  }

  return {
    ok: true,
    reqId,
    imageBase64,
    imageMimeType: mime as 'image/png' | 'image/jpeg' | 'image/webp',
    width: Math.round(width),
    height: Math.round(height),
    byteLength: decodedBytes,
  };
}
