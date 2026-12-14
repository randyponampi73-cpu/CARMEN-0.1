import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { UserProfile } from '../../src/types';
import { ARTIFACT_DIR, asyncDb } from '../db';
import { toIsoTimestamp } from '../db/dialect';
import {
  evaluateCsrfOrigin,
  hashSessionToken,
  legacySessionTokenHash,
  scrubSecrets,
} from '../security';
import { asyncHandler, type ProxyHelpers } from './httpHelpers';

export const SESSION_COOKIE = 'carmen_session';

export interface AuthedRequest extends Request<Record<string, string>> {
  user?: UserProfile;
  project?: Record<string, unknown>;
}

export function mapUserRow(row: Record<string, unknown>): UserProfile {
  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    role: (row.role === 'admin' ? 'admin' : 'user') as UserProfile['role'],
    isActive: row.is_active !== false && row.is_active !== 0,
    locale: (row.locale === 'en' ? 'en' : 'id') as UserProfile['locale'],
    theme: (row.theme === 'light' ? 'light' : 'dark') as UserProfile['theme'],
    defaultProviderKeyId: (row.default_provider_key_id as string | null) ?? null,
    defaultModelId: (row.default_model_id as string | null) ?? null,
    fallbackProviderKeyId: (row.fallback_provider_key_id as string | null) ?? null,
    fallbackModelId: (row.fallback_model_id as string | null) ?? null,
    createdAt: toIsoTimestamp(row.created_at),
  };
}

export function normalizeAuthEmail(rawEmail: unknown): string {
  return typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
}

export function canonicalEmailKey(cleanEmail: string): string {
  const atIdx = cleanEmail.indexOf('@');
  if (atIdx <= 0) return cleanEmail;
  const local = cleanEmail.slice(0, atIdx);
  const domain = cleanEmail.slice(atIdx + 1);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    return `${local.replace(/\./g, '')}@gmail.com`;
  }
  return cleanEmail;
}

export async function findUserByAuthEmail(cleanEmail: string): Promise<Record<string, unknown> | undefined> {
  const targetCanonical = canonicalEmailKey(cleanEmail);
  const byCanonical = await asyncDb.get<Record<string, unknown>>(
    'SELECT * FROM users WHERE email_canonical = ?',
    targetCanonical
  );
  if (byCanonical) return byCanonical;

  const exact = await asyncDb.get<Record<string, unknown>>(
    'SELECT * FROM users WHERE lower(trim(email)) = ?',
    cleanEmail
  );
  if (exact) return exact;

  if (!targetCanonical.endsWith('@gmail.com')) return undefined;

  const gmailRows = await asyncDb.all<Record<string, unknown>>(
    `SELECT * FROM users WHERE email_canonical IS NULL AND (lower(email) LIKE '%@gmail.com' OR lower(email) LIKE '%@googlemail.com')`
  );
  return gmailRows.find((r) => canonicalEmailKey(normalizeAuthEmail(r.email)) === targetCanonical);
}

export function isDemoLoginEnabled(): boolean {
  const flag = (process.env.CARMEN_ENABLE_DEMO || '').trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

export function cleanupProjectArtifactsBestEffort(projectId: string): void {
  const artifactRoot = (process.env.ARTIFACT_DIR || '').trim() || ARTIFACT_DIR;
  if (!artifactRoot) return;
  const safeId = projectId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return;
  const resolvedRoot = path.resolve(artifactRoot);
  const candidate = path.resolve(resolvedRoot, safeId);
  if (candidate.startsWith(resolvedRoot + path.sep) && fs.existsSync(candidate)) {
    try {
      fs.rmSync(candidate, { recursive: true, force: true });
    } catch {
      // Best-effort artifact cleanup
    }
  }
}

export interface AuthMiddleware {
  getSessionCookieOptions: (req: Request) => {
    httpOnly: boolean;
    sameSite: 'none' | 'lax';
    secure: boolean;
    partitioned: boolean;
    path: string;
    maxAge: number;
  };
  extractSessionToken: (req: Request) => string | null;
  findSessionByRawToken: (rawToken: string) => Promise<{ user_id: string; expires_at: string } | undefined>;
  deleteSessionByRawToken: (rawToken: string) => Promise<void>;
  isSessionExpired: (expiresAt: unknown) => boolean;
  getAuthenticatedUserFromRequest: (req: Request) => Promise<UserProfile | null>;
  csrfOriginCheck: RequestHandler;
  createSession: (userId: string, req: Request, res: Response) => Promise<string>;
  requireAuth: RequestHandler;
  requireAdmin: RequestHandler;
  requireProjectOwner: RequestHandler;
}

export function createAuthMiddleware(proxy: ProxyHelpers): AuthMiddleware {
  function getSessionCookieOptions(req: Request) {
    const https = proxy.isHttpsRequest(req);
    const embedded = proxy.isEmbeddedMode(req);
    return {
      httpOnly: true,
      sameSite: (embedded && https ? 'none' : 'lax') as 'none' | 'lax',
      secure: https,
      partitioned: embedded && https,
      path: '/',
      maxAge: 30 * 24 * 60 * 60 * 1000,
    };
  }

  function extractSessionToken(req: Request): string | null {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    if (/^Bearer\s+/i.test(authHeader)) {
      const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
      return bearer || null;
    }
    const cookieToken = typeof req.cookies?.[SESSION_COOKIE] === 'string' ? req.cookies[SESSION_COOKIE].trim() : '';
    if (cookieToken) return cookieToken;
    return null;
  }

  async function findSessionByRawToken(rawToken: string): Promise<{ user_id: string; expires_at: string } | undefined> {
    const primary = await asyncDb.get<{ user_id: string; expires_at: string }>(
      'SELECT user_id, expires_at FROM sessions WHERE token = ?',
      hashSessionToken(rawToken)
    );
    if (primary) return primary;
    return await asyncDb.get<{ user_id: string; expires_at: string }>(
      'SELECT user_id, expires_at FROM sessions WHERE token = ?',
      legacySessionTokenHash(rawToken)
    );
  }

  async function deleteSessionByRawToken(rawToken: string): Promise<void> {
    const res = await asyncDb.run('DELETE FROM sessions WHERE token = ?', hashSessionToken(rawToken));
    if (res.changes === 0) {
      await asyncDb.run('DELETE FROM sessions WHERE token = ?', legacySessionTokenHash(rawToken));
    }
  }

  function isSessionExpired(expiresAt: unknown): boolean {
    const ms = new Date(toIsoTimestamp(expiresAt)).getTime();
    return !Number.isFinite(ms) || ms < Date.now();
  }

  async function getAuthenticatedUserFromRequest(req: Request): Promise<UserProfile | null> {
    const token = extractSessionToken(req);
    if (!token) return null;
    const session = await findSessionByRawToken(token);
    if (!session || isSessionExpired(session.expires_at)) {
      return null;
    }
    const userRow = await asyncDb.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', session.user_id);
    if (!userRow || userRow.is_active === false || userRow.is_active === 0) return null;
    return mapUserRow(userRow);
  }

  /**
   * CSRF Origin/Referer validation for cookie-authenticated state-changing requests.
   * Requests using explicit Authorization: Bearer headers are inherently protected against browser CSRF.
   */
  function csrfOriginCheck(req: Request, res: Response, next: NextFunction): void {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      next();
      return;
    }

    const hasBearer =
      typeof req.headers.authorization === 'string' && /^Bearer\s+\S+/i.test(req.headers.authorization.trim());
    const hasSessionCookie =
      typeof req.cookies?.[SESSION_COOKIE] === 'string' && req.cookies[SESSION_COOKIE].trim().length > 0;

    if (!hasSessionCookie || hasBearer) {
      next();
      return;
    }

    const result = evaluateCsrfOrigin({
      originHeader: typeof req.headers.origin === 'string' ? req.headers.origin : '',
      refererHeader: typeof req.headers.referer === 'string' ? req.headers.referer : '',
      secFetchSite: typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'] : '',
      hostHeader: typeof req.headers.host === 'string' ? req.headers.host : '',
      forwardedHostHeader: typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'] : '',
      forwardedProtoHeader: typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'] : '',
      forwardedHeader: typeof req.headers.forwarded === 'string' ? req.headers.forwarded : '',
      isHttps: proxy.isHttpsRequest(req),
      trustProxyEnabled: proxy.isTrustProxyEnabled(),
      trustProxyHops: proxy.getTrustProxyHops(),
      peerIsTrustedProxy: proxy.isSocketFromTrustedProxy(req),
      localPort: req.socket?.localPort,
      env: process.env,
    });

    if (!result.allowed) {
      if (process.env.NODE_ENV !== 'test') {
        const requestId = (req as Request & { requestId?: string }).requestId || 'unknown';
        console.warn(
          '[CARMEN CSRF]',
          JSON.stringify({
            requestId,
            method,
            path: req.path,
            reason: result.diagnostic.reason,
            sourceOrigin: scrubSecrets(result.diagnostic.sourceOrigin),
            requestHost: scrubSecrets(result.diagnostic.requestHost),
            forwardedHostAccepted: scrubSecrets(result.diagnostic.forwardedHostAccepted),
            trustProxyEnabled: result.diagnostic.trustProxyEnabled,
            peerIsTrustedProxy: result.diagnostic.peerIsTrustedProxy,
          })
        );
      }
      res.status(403).json({
        error: result.message,
        code: result.code,
      });
      return;
    }

    next();
  }

  async function createSession(userId: string, req: Request, res: Response): Promise<string> {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    await asyncDb.run(
      'INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)',
      hashSessionToken(token),
      userId,
      expiresAt
    );
    res.cookie(SESSION_COOKIE, token, getSessionCookieOptions(req));
    return token;
  }

  const requireAuth = asyncHandler(async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const token = extractSessionToken(req);
    if (!token) {
      res.status(401).json({ error: 'Sesi tidak ditemukan. Silakan masuk terlebih dahulu.' });
      return;
    }
    const session = await findSessionByRawToken(token);

    if (!session || isSessionExpired(session.expires_at)) {
      res.status(401).json({ error: 'Sesi kedaluwarsa. Silakan masuk kembali.' });
      return;
    }

    const userRow = await asyncDb.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', session.user_id);
    if (!userRow) {
      res.status(401).json({ error: 'Akun tidak ditemukan.' });
      return;
    }
    if (userRow.is_active === false || userRow.is_active === 0) {
      res.status(403).json({ error: 'Akun ini telah dinonaktifkan oleh administrator.', code: 'ACCOUNT_DISABLED' });
      return;
    }

    req.user = mapUserRow(userRow);
    next();
  });

  const requireAdmin = asyncHandler(async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const token = extractSessionToken(req);
    if (!token) {
      res.status(401).json({ error: 'Sesi tidak ditemukan. Silakan masuk terlebih dahulu.' });
      return;
    }
    const session = await findSessionByRawToken(token);
    if (!session || isSessionExpired(session.expires_at)) {
      res.status(401).json({ error: 'Sesi kedaluwarsa. Silakan masuk kembali.' });
      return;
    }
    const userRow = await asyncDb.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', session.user_id);
    if (!userRow) {
      res.status(401).json({ error: 'Akun tidak ditemukan.' });
      return;
    }
    if (userRow.is_active === false || userRow.is_active === 0) {
      res.status(403).json({ error: 'Akun ini telah dinonaktifkan oleh administrator.', code: 'ACCOUNT_DISABLED' });
      return;
    }
    const mapped = mapUserRow(userRow);
    if (mapped.role !== 'admin') {
      res.status(403).json({ error: 'Akses ditolak. Hanya administrator yang diizinkan.', code: 'ADMIN_REQUIRED' });
      return;
    }
    req.user = mapped;
    next();
  });

  /**
   * Centralized project ownership authorization middleware.
   */
  const requireProjectOwner = asyncHandler(async (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      res.status(401).json({ error: 'Sesi tidak ditemukan. Silakan masuk terlebih dahulu.' });
      return;
    }
    const projectId = req.params.id;
    const row = await asyncDb.get<Record<string, unknown>>(
      'SELECT * FROM projects WHERE id = ? AND user_id = ?',
      projectId,
      req.user.id
    );
    if (!row) {
      res.status(404).json({ error: 'Proyek tidak ditemukan.' });
      return;
    }
    req.project = row;
    next();
  });

  return {
    getSessionCookieOptions,
    extractSessionToken,
    findSessionByRawToken,
    deleteSessionByRawToken,
    isSessionExpired,
    getAuthenticatedUserFromRequest,
    csrfOriginCheck,
    createSession,
    requireAuth,
    requireAdmin,
    requireProjectOwner,
  };
}
