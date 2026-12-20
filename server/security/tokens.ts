import crypto from 'node:crypto';
import { tokenizeSqlForValidation } from '../db/sqlLexer';

export function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Full 256-bit SHA-256 digest (64 hex chars) for session token storage.
 */
export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Legacy 64-bit truncated session token hash (16 hex chars) kept strictly for
 * backwards-compatible read/logout transition of pre-existing sessions.
 */
export function legacySessionTokenHash(token: string): string {
  return sha256(token);
}

/**
 * Validates project schema.sql before execution on the per-project SQLite database.
 * Blocks dangerous SQLite directives (ATTACH, DETACH, LOAD_EXTENSION, PRAGMA) that could
 * escape the project DB and read/corrupt host databases.
 */
export function validateSqlSchemaSafe(sql: string): { safe: boolean; reason?: string } {
  const lex = tokenizeSqlForValidation(sql);
  if (!lex.ok) {
    return { safe: false, reason: lex.error };
  }
  const { tokens } = lex;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type === 'word') {
      if (tok.upper === 'ATTACH' || tok.upper === 'DETACH') {
        return { safe: false, reason: 'Perintah SQL ATTACH/DETACH diblokir demi isolasi database proyek.' };
      }
      if (tok.upper === 'PRAGMA') {
        return { safe: false, reason: 'Perintah PRAGMA tidak diizinkan pada schema.sql proyek.' };
      }
      if (tok.upper === 'VACUUM') {
        return { safe: false, reason: 'Perintah VACUUM tidak diizinkan dalam schema.sql proyek (perlindungan keamanan).' };
      }
    }
    if (
      (tok.type === 'word' || tok.type === 'quoted_ident') &&
      tok.lower === 'load_extension' &&
      tokens[i + 1]?.type === 'symbol' &&
      tokens[i + 1]?.value === '('
    ) {
      return { safe: false, reason: 'Fungsi SQL load_extension diblokir oleh kebijakan keamanan.' };
    }
  }
  return { safe: true };
}

/**
 * Sanitizes filenames used in Content-Disposition headers to prevent header injection.
 */
export function sanitizeDownloadFilename(name: string, fallback = 'download.zip'): string {
  const cleaned = name.replace(/["\\\r\n\0/]/g, '_').replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned.length > 0 && cleaned.length <= 120 ? cleaned : fallback;
}

// Ephemeral fallback signing key for short-lived preview tokens when PREVIEW_TOKEN_SECRET / SESSION_SECRET is unset
const EPHEMERAL_PREVIEW_SECRET = crypto.randomBytes(32).toString('hex');

function getPreviewSigningKey(): Buffer {
  const base =
    process.env.PREVIEW_TOKEN_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim() ||
    EPHEMERAL_PREVIEW_SECRET;
  return crypto.createHash('sha256').update(`carmen-preview-v1:${base}`, 'utf8').digest();
}

/**
 * Mints a short-lived HMAC-SHA256 preview access token scoped strictly to (projectId, userId, exp).
 * Used to authorize sandboxed opaque-origin iframe preview loads and ./api/:table calls
 * without requiring allow-same-origin or exposing main app cookies.
 */
export function createPreviewToken(projectId: string, userId: string, ttlSeconds = 3600): string {
  const iatMs = Date.now();
  const iat = Math.floor(iatMs / 1000);
  const exp = iat + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ pid: projectId, uid: userId, iat, iatMs, exp }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getPreviewSigningKey()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyPreviewToken(
  token: string | undefined | null,
  expectedProjectId: string
): { valid: boolean; userId?: string; projectId?: string; iat?: number; iatMs?: number } {
  if (!token || typeof token !== 'string') return { valid: false };
  const parts = token.trim().split('.');
  if (parts.length !== 2) return { valid: false };
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return { valid: false };

  const expectedSig = crypto.createHmac('sha256', getPreviewSigningKey()).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sigB64, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false };
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      pid?: string;
      uid?: string;
      iat?: number;
      iatMs?: number;
      exp?: number;
    };
    if (!decoded.pid || !decoded.uid || typeof decoded.exp !== 'number') return { valid: false };
    if (decoded.pid !== expectedProjectId) return { valid: false };
    if (decoded.exp < Math.floor(Date.now() / 1000)) return { valid: false };
    const iatMs =
      typeof decoded.iatMs === 'number'
        ? decoded.iatMs
        : typeof decoded.iat === 'number'
          ? decoded.iat * 1000
          : undefined;
    return {
      valid: true,
      userId: decoded.uid,
      projectId: decoded.pid,
      iat: typeof decoded.iat === 'number' ? decoded.iat : undefined,
      iatMs,
    };
  } catch {
    return { valid: false };
  }
}

const RAW_PREVIEW_DANGEROUS_PERCENT_RE = /%(?:2e|2f|5c|00|25|0d|0a)/i;
const RAW_PREVIEW_INVALID_PERCENT_RE = /%(?![0-9a-fA-F]{2})/;

/**
 * Backend defense-in-depth validator inspecting raw `req.originalUrl` BEFORE Express route matching.
 * Rejects literal `..`, repeated slashes `//`, backslashes `\`, NUL/control characters,
 * malformed percent-encoding, and encoded traversal (`%2e`, `%2f`, `%5c`, `%00`, `%25`, `%0d`, `%0a`)
 * on any request targeting `/preview/` (or attempting to escape `/preview/`).
 */
export function validateRawPreviewRequestUrl(rawOriginalUrl: string): { ok: true } | { ok: false; reason: string } {
  const raw = String(rawOriginalUrl || '');
  const qIdx = raw.indexOf('?');
  const rawPath = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const lowerPath = rawPath.toLowerCase();

  let probeDecoded = lowerPath;
  try {
    probeDecoded = decodeURIComponent(rawPath).toLowerCase();
  } catch {
    if (lowerPath.includes('preview') || /%70|%50/i.test(rawPath)) {
      probeDecoded = '/preview/';
    }
  }

  // Only inspect requests that touch the /preview namespace (including percent-encoded forms like /%70review/)
  if (
    !lowerPath.startsWith('/preview/') &&
    lowerPath !== '/preview' &&
    !lowerPath.includes('/preview/') &&
    !probeDecoded.startsWith('/preview/') &&
    probeDecoded !== '/preview' &&
    !probeDecoded.includes('/preview/')
  ) {
    return { ok: true };
  }

  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code < 32 || code === 127 || code === 92 /* '\\' */) {
      return { ok: false, reason: 'control_or_backslash' };
    }
  }
  if (rawPath.includes('//') || rawPath.includes('..') || rawPath.includes('#')) {
    return { ok: false, reason: 'literal_traversal_or_double_slash' };
  }
  if (RAW_PREVIEW_INVALID_PERCENT_RE.test(rawPath)) {
    return { ok: false, reason: 'invalid_percent_encoding' };
  }
  if (RAW_PREVIEW_DANGEROUS_PERCENT_RE.test(rawPath)) {
    return { ok: false, reason: 'encoded_traversal' };
  }

  let decoded = rawPath;
  for (let pass = 0; pass < 3; pass++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return { ok: false, reason: 'decode_failed' };
    }
    if (next === decoded) break;
    if (RAW_PREVIEW_DANGEROUS_PERCENT_RE.test(next) || RAW_PREVIEW_INVALID_PERCENT_RE.test(next)) {
      return { ok: false, reason: 'multi_encoded_traversal' };
    }
    decoded = next;
  }

  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code < 32 || code === 127 || code === 92) {
      return { ok: false, reason: 'decoded_control_char' };
    }
  }
  if (decoded.includes('..') || decoded.includes('\\') || decoded.includes('//')) {
    return { ok: false, reason: 'decoded_traversal' };
  }
  const segments = decoded.split('/');
  if (segments.some((s) => s === '.' || s === '..')) {
    return { ok: false, reason: 'dot_segment' };
  }
  if (!decoded.toLowerCase().startsWith('/preview/') && decoded.toLowerCase() !== '/preview') {
    return { ok: false, reason: 'preview_prefix_escape' };
  }
  return { ok: true };
}
