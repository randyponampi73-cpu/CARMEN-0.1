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

/**
 * Determine fetch credentials policy for untrusted iframe-initiated bridge requests
 * (`carmen-preview-fetch` and `carmen-preview-asset`).
 * Never transmits parent `carmen_session` cookies; bridge requests authenticate strictly
 * via project-scoped `X-Carmen-Preview-Token` + `X-Carmen-Preview-Bridge: 1`.
 */
export function resolvePreviewBridgeCredentials(): RequestCredentials {
  return 'omit';
}

export type PreviewBridgePathValidationResult =
  | {
      ok: true;
      targetUrl: string;
      normalizedPath: string;
    }
  | {
      ok: false;
      reason:
        | 'invalid_input'
        | 'unsafe_chars'
        | 'encoded_traversal'
        | 'invalid_encoding'
        | 'invalid_prefix'
        | 'invalid_segment'
        | 'invalid_query'
        | 'origin_mismatch'
        | 'prefix_escape';
      error: string;
    };

const PREVIEW_BRIDGE_MAX_PATH_LENGTH = 2048;
const DANGEROUS_PERCENT_RE = /%(?:2e|2f|5c|00|25)/i;
const INVALID_PERCENT_RE = /%(?![0-9a-fA-F]{2})/;
const SAFE_API_SEGMENT_RE = /^[a-zA-Z0-9._~%-]+$/;
const SAFE_ASSET_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_QUERY_RE = /^[a-zA-Z0-9_.~%&=:+,/()[\]-]*$/;

function hasControlOrBackslash(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127 || code === 92 /* '\\' */) return true;
  }
  return false;
}

function iterativelyDecodePathComponent(raw: string): { ok: true; decoded: string } | { ok: false } {
  let current = raw;
  for (let pass = 0; pass < 3; pass++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return { ok: false };
    }
    if (next === current) {
      return { ok: true, decoded: next };
    }
    if (DANGEROUS_PERCENT_RE.test(next) || INVALID_PERCENT_RE.test(next)) {
      return { ok: false };
    }
    current = next;
  }
  // If still changing after 3 passes, reject multi-layered encoding
  try {
    if (decodeURIComponent(current) !== current) return { ok: false };
  } catch {
    return { ok: false };
  }
  return { ok: true, decoded: current };
}

function resolveCanonicalBaseUrl(previewBasePath: string, currentWindowOrigin: string): { baseUrl: URL; isAbsoluteBase: boolean } | null {
  const trimmedBase = String(previewBasePath || '').trim();
  if (!trimmedBase || !trimmedBase.endsWith('/')) return null;
  const isAbsoluteBase = /^https?:\/\//i.test(trimmedBase);
  try {
    const baseUrl = isAbsoluteBase
      ? new URL(trimmedBase)
      : new URL(trimmedBase, currentWindowOrigin || 'http://localhost');
    if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') return null;
    if (!baseUrl.pathname.endsWith('/')) return null;
    if (!/^\/preview\/[a-zA-Z0-9_-]+\/$/.test(baseUrl.pathname)) return null;
    return { baseUrl, isAbsoluteBase };
  } catch {
    return null;
  }
}

/**
 * Strictly validates and canonicalizes an iframe-requested `carmen-preview-fetch` path.
 * Blocks literal and encoded traversal (`../`, `%2e%2e`, `%2E%2E`, double-encoded `%252e%252e`,
 * `%2f`, `%5c`, mixed-case, repeated separators `//`, absolute URLs, query smuggling, fragments)
 * and verifies URL-normalized origin & `/preview/<projectId>/api/` prefix confinement.
 */
export function validatePreviewBridgeApiPath(params: {
  rawApiPath: string;
  previewBasePath: string;
  currentWindowOrigin: string;
}): PreviewBridgePathValidationResult {
  const { rawApiPath, previewBasePath, currentWindowOrigin } = params;
  if (typeof rawApiPath !== 'string') {
    return { ok: false, reason: 'invalid_input', error: 'Path API pratinjau tidak valid.' };
  }
  const trimmed = rawApiPath.trim();
  if (!trimmed || trimmed.length > PREVIEW_BRIDGE_MAX_PATH_LENGTH) {
    return { ok: false, reason: 'invalid_input', error: 'Path API pratinjau kosong atau terlalu panjang.' };
  }
  if (hasControlOrBackslash(trimmed) || trimmed.includes('#') || /\s/.test(trimmed)) {
    return { ok: false, reason: 'unsafe_chars', error: 'Path API pratinjau mengandung karakter terlarang.' };
  }

  const baseInfo = resolveCanonicalBaseUrl(previewBasePath, currentWindowOrigin);
  if (!baseInfo) {
    return { ok: false, reason: 'invalid_prefix', error: 'Base path pratinjau tidak valid.' };
  }

  const qIdx = trimmed.indexOf('?');
  const rawPathPart = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
  const rawQueryPart = qIdx >= 0 ? trimmed.slice(qIdx + 1) : '';

  if (
    rawPathPart.startsWith('/') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPathPart) ||
    !rawPathPart.startsWith('api/') ||
    rawPathPart.includes('//') ||
    rawPathPart.includes('..') ||
    rawPathPart.includes('@')
  ) {
    return { ok: false, reason: 'invalid_prefix', error: 'Path API pratinjau harus relatif di bawah api/.' };
  }

  if (INVALID_PERCENT_RE.test(rawPathPart)) {
    return { ok: false, reason: 'invalid_encoding', error: 'Encoding URL pada path API pratinjau tidak valid.' };
  }
  if (DANGEROUS_PERCENT_RE.test(rawPathPart)) {
    return { ok: false, reason: 'encoded_traversal', error: 'Path API pratinjau mengandung encoding traversal yang dilarang.' };
  }

  const segments = rawPathPart.split('/');
  if (segments.length < 2 || segments[0] !== 'api') {
    return { ok: false, reason: 'invalid_prefix', error: 'Path API pratinjau harus memiliki endpoint di bawah api/.' };
  }
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === '.' || seg === '..' || !SAFE_API_SEGMENT_RE.test(seg)) {
      return { ok: false, reason: 'invalid_segment', error: 'Segmen path API pratinjau tidak diizinkan.' };
    }
    const decodedSeg = iterativelyDecodePathComponent(seg);
    if (!decodedSeg.ok) {
      return { ok: false, reason: 'invalid_encoding', error: 'Segmen path API pratinjau gagal didekode dengan aman.' };
    }
    const dec = decodedSeg.decoded;
    if (
      !dec ||
      dec === '.' ||
      dec === '..' ||
      dec.includes('..') ||
      dec.includes('/') ||
      dec.includes('\\') ||
      dec.includes('?') ||
      dec.includes('#') ||
      dec.includes('@') ||
      hasControlOrBackslash(dec)
    ) {
      return { ok: false, reason: 'encoded_traversal', error: 'Segmen path API pratinjau terdeteksi traversal setelah dekode.' };
    }
  }

  if (qIdx >= 0) {
    if (!SAFE_QUERY_RE.test(rawQueryPart) || rawQueryPart.includes('?') || /%00/i.test(rawQueryPart) || INVALID_PERCENT_RE.test(rawQueryPart)) {
      return { ok: false, reason: 'invalid_query', error: 'Query string API pratinjau tidak diizinkan.' };
    }
    if (/(?:^|&)pt=/i.test(rawQueryPart)) {
      return { ok: false, reason: 'invalid_query', error: 'Parameter token pratinjau pada URL tidak diizinkan.' };
    }
  }

  let resolved: URL;
  try {
    resolved = new URL(trimmed, baseInfo.baseUrl);
  } catch {
    return { ok: false, reason: 'invalid_input', error: 'URL API pratinjau tidak dapat diparse.' };
  }

  const expectedApiPrefix = `${baseInfo.baseUrl.pathname}api/`;
  if (resolved.origin !== baseInfo.baseUrl.origin || resolved.username !== '' || resolved.password !== '' || resolved.hash !== '') {
    return { ok: false, reason: 'origin_mismatch', error: 'Target API pratinjau keluar dari origin pratinjau.' };
  }
  if (!resolved.pathname.startsWith(expectedApiPrefix) || resolved.pathname.length <= expectedApiPrefix.length) {
    return { ok: false, reason: 'prefix_escape', error: 'Target API pratinjau keluar dari ruang lingkup proyek.' };
  }
  if (DANGEROUS_PERCENT_RE.test(resolved.pathname) || resolved.pathname.includes('//')) {
    return { ok: false, reason: 'encoded_traversal', error: 'Path canonical API pratinjau mengandung pola terlarang.' };
  }
  const decodedFullPathname = iterativelyDecodePathComponent(resolved.pathname);
  if (
    !decodedFullPathname.ok ||
    !decodedFullPathname.decoded.startsWith(expectedApiPrefix) ||
    decodedFullPathname.decoded.includes('..') ||
    decodedFullPathname.decoded.includes('\\')
  ) {
    return { ok: false, reason: 'prefix_escape', error: 'Path terdekode API pratinjau keluar dari ruang lingkup proyek.' };
  }

  const targetUrl = baseInfo.isAbsoluteBase ? resolved.toString() : `${resolved.pathname}${resolved.search}`;
  const normalizedPath = `${resolved.pathname.slice(baseInfo.baseUrl.pathname.length)}${resolved.search}`;
  return { ok: true, targetUrl, normalizedPath };
}

/**
 * Strictly validates and canonicalizes an iframe-requested `carmen-preview-asset` path.
 * Confines fetches strictly inside `/preview/<projectId>/` and outside `/preview/<projectId>/api/`.
 */
export function validatePreviewBridgeAssetPath(params: {
  rawAssetPath: string;
  previewBasePath: string;
  currentWindowOrigin: string;
}): PreviewBridgePathValidationResult {
  const { rawAssetPath, previewBasePath, currentWindowOrigin } = params;
  if (typeof rawAssetPath !== 'string') {
    return { ok: false, reason: 'invalid_input', error: 'Path aset pratinjau tidak valid.' };
  }
  const trimmed = rawAssetPath.trim();
  if (!trimmed || trimmed.length > PREVIEW_BRIDGE_MAX_PATH_LENGTH) {
    return { ok: false, reason: 'invalid_input', error: 'Path aset pratinjau kosong atau terlalu panjang.' };
  }
  if (
    hasControlOrBackslash(trimmed) ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('@') ||
    trimmed.includes('%') ||
    trimmed.includes('..') ||
    /\s/.test(trimmed)
  ) {
    return { ok: false, reason: 'unsafe_chars', error: 'Path aset pratinjau mengandung karakter terlarang.' };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//')) {
    return { ok: false, reason: 'invalid_prefix', error: 'Path aset pratinjau tidak boleh berupa URL absolut.' };
  }
  const cleaned = trimmed.replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('//')) {
    return { ok: false, reason: 'invalid_segment', error: 'Path aset pratinjau tidak valid.' };
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || !SAFE_ASSET_SEGMENT_RE.test(seg)) {
      return { ok: false, reason: 'invalid_segment', error: 'Segmen path aset pratinjau tidak diizinkan.' };
    }
  }

  const baseInfo = resolveCanonicalBaseUrl(previewBasePath, currentWindowOrigin);
  if (!baseInfo) {
    return { ok: false, reason: 'invalid_prefix', error: 'Base path pratinjau tidak valid.' };
  }

  let resolved: URL;
  try {
    resolved = new URL(cleaned, baseInfo.baseUrl);
  } catch {
    return { ok: false, reason: 'invalid_input', error: 'URL aset pratinjau tidak dapat diparse.' };
  }

  if (resolved.origin !== baseInfo.baseUrl.origin || resolved.username !== '' || resolved.password !== '' || resolved.search !== '' || resolved.hash !== '') {
    return { ok: false, reason: 'origin_mismatch', error: 'Target aset pratinjau keluar dari origin pratinjau.' };
  }
  if (
    !resolved.pathname.startsWith(baseInfo.baseUrl.pathname) ||
    resolved.pathname.length <= baseInfo.baseUrl.pathname.length ||
    resolved.pathname.startsWith(`${baseInfo.baseUrl.pathname}api/`)
  ) {
    return { ok: false, reason: 'prefix_escape', error: 'Target aset pratinjau keluar dari direktori aset proyek.' };
  }

  const targetUrl = baseInfo.isAbsoluteBase ? resolved.toString() : resolved.pathname;
  const normalizedPath = resolved.pathname.slice(baseInfo.baseUrl.pathname.length);
  return { ok: true, targetUrl, normalizedPath };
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
