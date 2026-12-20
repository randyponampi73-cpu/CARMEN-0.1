import crypto from 'node:crypto';
import type express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import { asyncDb } from '../db';
import { toIsoTimestamp } from '../db/dialect';
import { SESSION_COOKIE, type AuthMiddleware } from '../middleware/auth';
import { asyncHandler, type ProxyHelpers } from '../middleware/httpHelpers';
import { previewRateLimiter } from '../middleware/rateLimiter';
import { backendRuntimeManager } from '../runtime/backendRuntime';
import {
  detectProjectArchitectureAsync,
  previewLifecycleManager,
  renderPreviewErrorHtml,
  servePreviewStaticAsset,
} from '../runtime/preview';
import { getDependencyInstallState, projectRuntime } from '../runtime/sandbox';
import {
  createPreviewToken,
  normalizeHostHeader,
  normalizeHttpOrigin,
  normalizeProjectPath,
  resolveExplicitTrustedAppOrigins,
  scrubSecrets,
  validateRawPreviewRequestUrl,
  verifyPreviewToken,
} from '../security';

export interface PreviewRoutesDeps {
  auth: AuthMiddleware;
  proxy: ProxyHelpers;
}

export function registerPreviewRoutes(app: Express, deps: PreviewRoutesDeps): void {
  const { getAuthenticatedUserFromRequest, extractSessionToken } = deps.auth;
  const { getTrustedForwardedHeader, isHttpsRequest } = deps.proxy;

  function getPreviewCookieName(projectId: string): string {
    const safe = projectId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'proj';
    return `carmen_preview_${safe}`;
  }

  function getPreviewOriginBase(req: Request): { proto: string; host: string; origin: string } {
    const proto: 'http' | 'https' = isHttpsRequest(req) ? 'https' : 'http';
    const forwardedHost = getTrustedForwardedHeader(req, 'x-forwarded-host');
    const rawHost = forwardedHost || String(req.headers.host || 'localhost:3000');
    const normalized = normalizeHostHeader(rawHost, proto);
    if (normalized) {
      // If a reverse proxy stripped the external port from X-Forwarded-Host (e.g. "localhost"
      // instead of "localhost:8080"), preserve the port from matching Host or APP_URL so
      // per-project preview CSP directives match the browser's actual non-default port origin.
      const hasExplicitPort = normalized.host.includes(':') && !normalized.host.endsWith(']');
      if (forwardedHost && !hasExplicitPort) {
        if (typeof req.headers.host === 'string') {
          const direct = normalizeHostHeader(req.headers.host, proto);
          if (direct && direct.hostname === normalized.hostname && direct.host.includes(':')) {
            return { proto, host: direct.host, origin: direct.origin };
          }
        }
        const appUrlRaw = (process.env.APP_URL || '').trim();
        if (appUrlRaw) {
          try {
            const parsed = new URL(appUrlRaw);
            if (parsed.protocol === `${proto}:` && parsed.hostname.toLowerCase() === normalized.hostname && parsed.port) {
              return { proto, host: parsed.host, origin: parsed.origin };
            }
          } catch {
            // Ignore malformed APP_URL
          }
        }
      }
      return { proto, host: normalized.host, origin: normalized.origin };
    }
    return { proto, host: 'localhost:3000', origin: `${proto}://localhost:3000` };
  }

  function isSafeHttpOrigin(candidate: string): boolean {
    if (!candidate || candidate.length > 256) return false;
    try {
      const u = new URL(candidate);
      if (u.origin !== candidate) return false;
      if (u.protocol === 'https:') return true;
      if (u.protocol === 'http:') {
        return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '0.0.0.0';
      }
      return false;
    } catch {
      return false;
    }
  }

  function getTrustedPreviewOrigins(req: Request): Set<string> {
    const origins = new Set<string>(resolveExplicitTrustedAppOrigins(process.env, req.socket?.localPort));
    const { origin, host } = getPreviewOriginBase(req);
    origins.add(origin);
    if (host && !host.startsWith('localhost') && !host.startsWith('127.0.0.1') && !host.startsWith('0.0.0.0')) {
      const httpsNorm = normalizeHostHeader(host, 'https');
      if (httpsNorm) origins.add(httpsNorm.origin);
    }
    if (typeof req.headers.host === 'string') {
      const proto: 'http' | 'https' = isHttpsRequest(req) ? 'https' : 'http';
      const directNorm = normalizeHostHeader(req.headers.host, proto);
      if (directNorm) {
        origins.add(directNorm.origin);
        if (directNorm.hostname !== 'localhost' && directNorm.hostname !== '127.0.0.1') {
          const directHttps = normalizeHostHeader(req.headers.host, 'https');
          if (directHttps) origins.add(directHttps.origin);
        }
      }
    }
    if (process.env.PREVIEW_ORIGIN) {
      try {
        const parsed = new URL(process.env.PREVIEW_ORIGIN);
        origins.add(parsed.origin.toLowerCase());
      } catch {
        // Ignore invalid PREVIEW_ORIGIN
      }
    }
    return origins;
  }

  function setPreviewCorsHeaders(req: Request, res: Response, allowCredentials = false): void {
    res.setHeader('Vary', 'Origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const reqOriginRaw = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const reqOrigin = normalizeHttpOrigin(reqOriginRaw);
    const trusted = getTrustedPreviewOrigins(req);
    if (reqOrigin && trusted.has(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      if (allowCredentials) {
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      }
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, X-Carmen-Preview-Token, X-Carmen-Preview-Bridge, X-Carmen-Preview-Bridge-Nonce, X-Carmen-Preview-Parent-Origin, X-Carmen-Preview-Request-Id'
    );
    res.setHeader('Access-Control-Expose-Headers', 'X-Carmen-Preview-State, X-Carmen-Preview-Installing, X-Carmen-Preview-Request-Id');
  }

  function getPreviewSessionCookieOptions(req: Request, projectId: string): express.CookieOptions {
    const https = isHttpsRequest(req);
    const safePathId = projectId.replace(/[^a-zA-Z0-9_-]/g, '');
    return {
      httpOnly: true,
      sameSite: https ? 'none' : 'lax',
      secure: https,
      partitioned: https,
      path: `/preview/${safePathId}/`,
      maxAge: 3600 * 1000,
    };
  }

  async function authorizePreviewRequest(
    req: Request,
    projectId: string
  ): Promise<{ ok: boolean; status: number; error?: string; code?: string; token?: string; userId?: string }> {
    // Never accept tokens in URL paths or query strings
    if (typeof req.query.pt === 'string' && req.query.pt.length > 0) {
      return {
        ok: false,
        status: 403,
        code: 'URL_TOKEN_FORBIDDEN',
        error: 'Token pratinjau tidak diizinkan pada URL atau query string.',
      };
    }

    const isPreviewBridgeRequest =
      typeof req.headers['x-carmen-preview-bridge'] === 'string' &&
      req.headers['x-carmen-preview-bridge'].trim().length > 0;

    const headerToken =
      typeof req.headers['x-carmen-preview-token'] === 'string'
        ? req.headers['x-carmen-preview-token'].trim()
        : '';
    const cookieToken =
      typeof req.cookies?.[getPreviewCookieName(projectId)] === 'string'
        ? req.cookies[getPreviewCookieName(projectId)].trim()
        : '';
    const candidateToken = isPreviewBridgeRequest ? headerToken : (headerToken || cookieToken);

    if (candidateToken) {
      const verified = verifyPreviewToken(candidateToken, projectId);
      if (!verified.valid || !verified.userId) {
        return {
          ok: false,
          status: 403,
          code: 'INVALID_TOKEN',
          error: 'Token pratinjau tidak valid, kedaluwarsa, atau bukan untuk proyek ini.',
        };
      }
      const owned = await asyncDb.get<{ id: string; is_active?: unknown; sessions_revoked_at?: unknown }>(
        'SELECT p.id, u.is_active, u.sessions_revoked_at FROM projects p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND p.user_id = ?',
        projectId,
        verified.userId
      );
      if (!owned) {
        return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Akses pratinjau proyek ditolak.' };
      }
      if (owned.is_active === false || owned.is_active === 0) {
        return {
          ok: false,
          status: 403,
          code: 'ACCOUNT_DISABLED',
          error: 'Akun pemilik proyek telah dinonaktifkan oleh administrator.',
        };
      }
      if (owned.sessions_revoked_at) {
        const revokedMs = new Date(toIsoTimestamp(owned.sessions_revoked_at)).getTime();
        const tokenIssuedMs =
          typeof verified.iatMs === 'number'
            ? verified.iatMs
            : typeof verified.iat === 'number'
              ? verified.iat * 1000
              : 0;
        if (Number.isFinite(revokedMs) && tokenIssuedMs <= revokedMs) {
          return {
            ok: false,
            status: 403,
            code: 'TOKEN_REVOKED',
            error: 'Token pratinjau telah dicabut setelah perubahan sesi/kata sandi. Muat ulang pratinjau.',
          };
        }
      }
      return { ok: true, status: 200, token: candidateToken, userId: verified.userId };
    }

    // Preview bridge requests from untrusted iframe code MUST authenticate via scoped X-Carmen-Preview-Token only
    if (isPreviewBridgeRequest) {
      return {
        ok: false,
        status: 401,
        code: 'PREVIEW_TOKEN_REQUIRED',
        error: 'Bridge pratinjau wajib menyertakan X-Carmen-Preview-Token yang valid.',
      };
    }

    // Fallback for direct owner browser session (main app HttpOnly cookie or Authorization header)
    const user = await getAuthenticatedUserFromRequest(req);
    if (!user) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Autentikasi diperlukan untuk mengakses pratinjau proyek.',
      };
    }
    const owned = await asyncDb.get<{ id: string }>(
      'SELECT id FROM projects WHERE id = ? AND user_id = ?',
      projectId,
      user.id
    );
    if (!owned) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: 'Anda tidak memiliki izin mengakses pratinjau proyek ini.',
      };
    }
    return { ok: true, status: 200, token: createPreviewToken(projectId, user.id, 3600), userId: user.id };
  }

  function getPreviewConnectAllowlist(): string[] {
    const raw = process.env.CARMEN_PREVIEW_CONNECT_ALLOWLIST || '';
    if (!raw.trim()) return [];
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^https:\/\/[a-zA-Z0-9._:-]+$/.test(s));
  }

  function buildPreviewCspDirectives(req: Request, projectId: string, effectiveOrigin?: string): string[] {
    const origin = effectiveOrigin || getPreviewOriginBase(req).origin;
    const previewBase = `${origin}/preview/${projectId}/`;
    const extraConnect = getPreviewConnectAllowlist();
    const connectSources = [previewBase, ...extraConnect].join(' ');
    return [
      `default-src ${previewBase} data: blob:`,
      `script-src ${previewBase} 'unsafe-inline' 'unsafe-eval' blob: https:`,
      `style-src ${previewBase} 'unsafe-inline' blob: https:`,
      `img-src ${previewBase} data: blob: https:`,
      `font-src ${previewBase} data: blob: https:`,
      `connect-src ${connectSources}`,
      `worker-src ${previewBase} blob:`,
      `form-action ${previewBase}`,
      `base-uri ${previewBase}`,
      `object-src 'none'`,
    ];
  }

  function buildPreviewCsp(req: Request, projectId: string, effectiveOrigin?: string): string {
    const directives = buildPreviewCspDirectives(req, projectId, effectiveOrigin);
    const trustedSet = getTrustedPreviewOrigins(req);
    if (effectiveOrigin && isSafeHttpOrigin(effectiveOrigin)) {
      trustedSet.add(effectiveOrigin);
    }
    const trusted = Array.from(trustedSet).join(' ');
    return [...directives, `frame-ancestors ${trusted || "'self'"}`].join('; ');
  }

  function buildPreviewMetaCsp(req: Request, projectId: string, effectiveOrigin?: string): string {
    // frame-ancestors is ignored/flagged inside <meta http-equiv="Content-Security-Policy">
    return buildPreviewCspDirectives(req, projectId, effectiveOrigin).join('; ');
  }

  function resolveValidatedBridgeOptions(req: Request, projectId: string): {
    bridgeNonce?: string;
    parentOrigin?: string;
    effectiveOrigin: string;
    cspMeta: string;
    baseTagHref: string;
  } {
    const { origin } = getPreviewOriginBase(req);
    const rawNonce =
      typeof req.headers['x-carmen-preview-bridge-nonce'] === 'string'
        ? req.headers['x-carmen-preview-bridge-nonce'].trim()
        : '';
    const bridgeNonce = /^[a-fA-F0-9]{16,64}$/.test(rawNonce) ? rawNonce : undefined;

    const rawParentOrigin =
      typeof req.headers['x-carmen-preview-parent-origin'] === 'string'
        ? req.headers['x-carmen-preview-parent-origin'].trim()
        : '';
    const trusted = getTrustedPreviewOrigins(req);
    // Sec-Fetch-Site: same-origin is a browser-enforced forbidden header guaranteeing
    // the caller's window.location.origin is the exact external origin of this server behind any reverse proxy.
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    const rawOriginHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const originHeaderMatchesParent = !rawOriginHeader || rawOriginHeader === rawParentOrigin;
    const isBrowserSameOrigin =
      secFetchSite === 'same-origin' && isSafeHttpOrigin(rawParentOrigin) && originHeaderMatchesParent;

    const parentOrigin =
      rawParentOrigin && (trusted.has(rawParentOrigin) || isBrowserSameOrigin) ? rawParentOrigin : origin;
    const effectiveOrigin = !process.env.PREVIEW_ORIGIN ? parentOrigin : origin;

    return {
      bridgeNonce,
      parentOrigin,
      effectiveOrigin,
      cspMeta: buildPreviewMetaCsp(req, projectId, effectiveOrigin),
      baseTagHref: `${effectiveOrigin}/preview/${projectId}/`,
    };
  }

  function logPreviewServerEvent(event: {
    projectId: string;
    previewRequestId: string;
    subPath: string;
    status: number;
    durationMs: number;
    lifecycleState?: string;
    installStatus?: string;
    reason?: string;
  }): void {
    if (process.env.NODE_ENV === 'test') return;
    const safeReason = event.reason ? scrubSecrets(event.reason).slice(0, 200) : undefined;
    console.info(
      '[CARMEN PreviewServer]',
      JSON.stringify({
        projectId: event.projectId,
        previewRequestId: event.previewRequestId,
        subPath: event.subPath,
        status: event.status,
        durationMs: Math.round(event.durationMs),
        lifecycleState: event.lifecycleState,
        installStatus: event.installStatus,
        ...(safeReason ? { reason: safeReason } : {}),
      })
    );
  }

  function rejectUrlTokenPreview(_req: Request, res: Response, projectId: string) {
    setPreviewCorsHeaders(_req, res, false);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    const errMsg = 'Token pratinjau tidak diizinkan pada URL. Gunakan sesi atau header otorisasi pratinjau.';
    if (String(_req.headers.accept || '').includes('text/html')) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(403).send(
        renderPreviewErrorHtml({
          projectId,
          status: 403,
          title: 'Token pada URL pratinjau ditolak',
          message: errMsg,
          code: 'URL_TOKEN_FORBIDDEN',
        })
      );
    }
    return res.status(403).json({ error: errMsg, code: 'URL_TOKEN_FORBIDDEN' });
  }

  function previewCsrfOriginCheck(req: Request, res: Response, next: NextFunction): void {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      next();
      return;
    }

    const hasExplicitPreviewToken =
      typeof req.headers['x-carmen-preview-token'] === 'string' &&
      req.headers['x-carmen-preview-token'].trim().length > 0;
    const hasBearer =
      typeof req.headers.authorization === 'string' && /^Bearer\s+\S+/i.test(req.headers.authorization.trim());
    if (hasExplicitPreviewToken || hasBearer) {
      next();
      return;
    }

    const hasAnyAuthCookie =
      (typeof req.cookies?.[SESSION_COOKIE] === 'string' && req.cookies[SESSION_COOKIE].trim().length > 0) ||
      Object.keys(req.cookies || {}).some(
        (k) => k.startsWith('carmen_preview_') && typeof req.cookies[k] === 'string' && req.cookies[k].trim().length > 0
      );
    if (!hasAnyAuthCookie) {
      next();
      return;
    }

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const refererHeader = typeof req.headers.referer === 'string' ? req.headers.referer.trim() : '';
    const sourceHeader = originHeader || refererHeader;
    if (!sourceHeader) {
      const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      if (fetchSite === 'cross-site') {
        res.status(403).json({ error: 'Permintaan pratinjau lintas situs ditolak (perlindungan CSRF).', code: 'CSRF_FORBIDDEN' });
        return;
      }
      next();
      return;
    }

    try {
      const sourceOrigin = new URL(sourceHeader).origin;
      const trusted = getTrustedPreviewOrigins(req);
      if (!trusted.has(sourceOrigin)) {
        res.status(403).json({ error: 'Permintaan pratinjau lintas origin ditolak (perlindungan CSRF).', code: 'CSRF_FORBIDDEN' });
        return;
      }
    } catch {
      res.status(403).json({ error: 'Header Origin/Referer pratinjau tidak valid (perlindungan CSRF).', code: 'CSRF_FORBIDDEN' });
      return;
    }

    next();
  }

  app.use('/preview', previewRateLimiter);
  app.use('/preview', previewCsrfOriginCheck);

  const SAFE_PREVIEW_PROJECT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
  app.use('/preview/:projectId', (req, res, next) => {
    const projectId = String(req.params.projectId || '');
    if (!SAFE_PREVIEW_PROJECT_ID_RE.test(projectId)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(400).json({ error: 'ID proyek preview tidak valid.', code: 'INVALID_PREVIEW_PROJECT_ID' });
      return;
    }
    next();
  });

  app.options(['/preview/:projectId/session', '/preview/:projectId/api{/*splat}'], (req, res) => {
    setPreviewCorsHeaders(req, res, true);
    return res.status(204).end();
  });

  // Mint a path-scoped HttpOnly preview cookie without putting the token in any URL
  app.post('/preview/:projectId/session', asyncHandler(async (req, res) => {
    const projectId = String(req.params.projectId || '');
    setPreviewCorsHeaders(req, res, true);
    res.setHeader('Cache-Control', 'no-store');
    const auth = await authorizePreviewRequest(req, projectId);
    if (!auth.ok || !auth.token || !auth.userId) {
      return res.status(auth.status).json({ error: auth.error || 'Otorisasi pratinjau ditolak.', code: auth.code });
    }
    previewLifecycleManager.touchPreviewSession(projectId, auth.userId);
    res.cookie(getPreviewCookieName(projectId), auth.token, getPreviewSessionCookieOptions(req, projectId));
    return res.json({ ok: true, expiresInSeconds: 3600 });
  }));

  // Reject ALL legacy token-in-URL routes so credentials can never leak via window.location, logs, or referrers
  app.all('/preview/:projectId/t/:token{/*splat}', (req, res) => {
    return rejectUrlTokenPreview(req, res, String(req.params.projectId || ''));
  });

  async function handlePreviewApiGet(req: Request, res: Response, projectId: string, table: string) {
    setPreviewCorsHeaders(req, res, true);
    const auth = await authorizePreviewRequest(req, projectId);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error, code: auth.code });
    if (auth.userId) previewLifecycleManager.touchPreviewSession(projectId, auth.userId);
    try {
      const rows = await projectRuntime.queryTableAsync(projectId, table);
      return res.json({ rows });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'Query gagal.' });
    }
  }

  async function handlePreviewApiPost(req: Request, res: Response, projectId: string, table: string) {
    setPreviewCorsHeaders(req, res, true);
    const auth = await authorizePreviewRequest(req, projectId);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error, code: auth.code });
    if (auth.userId) previewLifecycleManager.touchPreviewSession(projectId, auth.userId);
    try {
      const out = await projectRuntime.insertRowAsync(projectId, table, req.body || {});
      return res.status(201).json({ id: Number(out.id) });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'Insert gagal.' });
    }
  }

  async function handlePreviewApiPatch(
    req: Request,
    res: Response,
    projectId: string,
    table: string,
    rowId: string
  ) {
    setPreviewCorsHeaders(req, res, true);
    const auth = await authorizePreviewRequest(req, projectId);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error, code: auth.code });
    if (auth.userId) previewLifecycleManager.touchPreviewSession(projectId, auth.userId);
    try {
      await projectRuntime.updateRowAsync(projectId, table, rowId, req.body || {});
      return res.json({ ok: true });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'Update gagal.' });
    }
  }

  async function handlePreviewApiDelete(
    req: Request,
    res: Response,
    projectId: string,
    table: string,
    rowId: string
  ) {
    setPreviewCorsHeaders(req, res, true);
    const auth = await authorizePreviewRequest(req, projectId);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error, code: auth.code });
    if (auth.userId) previewLifecycleManager.touchPreviewSession(projectId, auth.userId);
    try {
      await projectRuntime.deleteRowAsync(projectId, table, rowId);
      return res.json({ ok: true });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'Delete gagal.' });
    }
  }

  async function handlePreviewStatic(req: Request, res: Response, projectId: string, rawSub: string) {
    const startedAt = Date.now();
    const rawReqId =
      typeof req.headers['x-carmen-preview-request-id'] === 'string'
        ? req.headers['x-carmen-preview-request-id'].trim()
        : '';
    const previewRequestId = /^[a-zA-Z0-9_-]{4,48}$/.test(rawReqId)
      ? rawReqId
      : `prv_${crypto.randomBytes(6).toString('hex')}`;
    res.setHeader('X-Carmen-Preview-Request-Id', previewRequestId);

    setPreviewCorsHeaders(req, res, true);
    const bridgeOptions = resolveValidatedBridgeOptions(req, projectId);
    const csp = buildPreviewCsp(req, projectId, bridgeOptions.effectiveOrigin);
    const auth = await authorizePreviewRequest(req, projectId);
    const isRootRequest = !rawSub || rawSub === '/' || rawSub === 'index.html';

    if (!auth.ok) {
      res.setHeader('Content-Security-Policy', csp);
      res.setHeader('Cache-Control', 'no-store');
      const errMsg = auth.error || 'Akses pratinjau ditolak.';
      logPreviewServerEvent({
        projectId,
        previewRequestId,
        subPath: isRootRequest ? 'index.html' : rawSub,
        status: auth.status,
        durationMs: Date.now() - startedAt,
        reason: `auth_failed:${auth.code || 'DENIED'}`,
      });
      if (isRootRequest) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(auth.status).send(
          renderPreviewErrorHtml({
            projectId,
            status: auth.status,
            title: auth.status === 401 ? 'Autentikasi pratinjau diperlukan' : 'Token pratinjau tidak valid atau kedaluwarsa',
            message: errMsg,
            code: auth.code || (auth.status === 403 ? 'INVALID_TOKEN' : 'UNAUTHORIZED'),
            bridgeNonce: bridgeOptions.bridgeNonce,
            parentOrigin: bridgeOptions.parentOrigin,
            cspMeta: bridgeOptions.cspMeta,
          })
        );
      }
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(auth.status).send(errMsg);
    }

    if (!rawSub && !req.path.endsWith('/')) {
      const queryIdx = req.originalUrl.indexOf('?');
      const qs = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : '';
      return res.redirect(302, `/preview/${projectId}/${qs}`);
    }

    let decodedSub = rawSub;
    if (decodedSub) {
      try {
        decodedSub = decodeURIComponent(decodedSub);
      } catch {
        decodedSub = rawSub;
      }
    }
    const cleanedSub = decodedSub && decodedSub !== '/' ? normalizeProjectPath(decodedSub) : 'index.html';
    if (!cleanedSub) {
      return res.status(400).send('Path file pratinjau tidak valid.');
    }

    const touch = auth.userId ? previewLifecycleManager.touchPreviewSession(projectId, auth.userId) : null;
    await projectRuntime.ensureReadyAsync(projectId);
    const previewBasePath = `/preview/${projectId}/`;

    const result = await servePreviewStaticAsset({
      projectId,
      cleanedSub,
      previewBasePath,
      token: '',
      bridgeOptions,
      deferMissingDependencyInstall: isRootRequest,
    });

    const lifecycleState = touch ? (touch.wokeFromSleep ? 'waking' : touch.state) : undefined;
    if (lifecycleState) {
      res.setHeader('X-Carmen-Preview-State', lifecycleState);
    }
    if (result.installing) {
      res.setHeader('X-Carmen-Preview-Installing', '1');
    }
    res.setHeader('Content-Type', result.contentType);
    const isSameOriginTopLevelHtml =
      !String(process.env.PREVIEW_ORIGIN || '').trim() &&
      result.contentType.toLowerCase().includes('text/html') &&
      String(req.headers['sec-fetch-dest'] || '').toLowerCase() === 'document';
    const effectiveCsp = isSameOriginTopLevelHtml
      ? `${csp}; sandbox allow-scripts allow-forms allow-downloads allow-popups`
      : csp;
    res.setHeader('Content-Security-Policy', effectiveCsp);
    res.setHeader('Cache-Control', 'no-store');

    if (isRootRequest || result.status >= 400 || result.installing) {
      const installState = getDependencyInstallState(projectId);
      logPreviewServerEvent({
        projectId,
        previewRequestId,
        subPath: cleanedSub,
        status: result.status,
        durationMs: Date.now() - startedAt,
        lifecycleState,
        installStatus: installState.status,
        reason: result.installing ? 'installing_deps' : result.errorReason,
      });
    }

    return res.status(result.status).send(result.body);
  }

  async function handlePreviewCustomBackendProxy(
    req: Request,
    res: Response,
    next: NextFunction,
    projectId: string
  ) {
    setPreviewCorsHeaders(req, res, true);
    const auth = await authorizePreviewRequest(req, projectId);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error, code: auth.code });
    if (auth.userId) previewLifecycleManager.touchPreviewSession(projectId, auth.userId);

    const architecture = await detectProjectArchitectureAsync(projectId);
    if (!architecture.hasCustomBackend || !(await backendRuntimeManager.hasRunnableBackend(projectId))) {
      return next();
    }

    const rawSplat = (req.params as Record<string, string | string[] | undefined>).splat;
    const sub = (Array.isArray(rawSplat) ? rawSplat.join('/') : typeof rawSplat === 'string' ? rawSplat : '').replace(/^\/+/, '');
    const subCheck = validateRawPreviewRequestUrl(`/preview/${projectId}/api/${sub}`);
    if (!subCheck.ok || sub.includes('..') || sub.includes('\\')) {
      return res.status(400).json({ error: 'Path API backend pratinjau tidak valid.', code: 'INVALID_PREVIEW_PATH' });
    }
    const apiPathname = sub ? `/api/${sub}` : '/api';
    const qsIdx = req.originalUrl.indexOf('?');
    const qs = qsIdx >= 0 ? req.originalUrl.slice(qsIdx) : '';
    await backendRuntimeManager.proxyHttpRequest(projectId, req, res, `${apiPathname}${qs}`, {
      carmenSessionToken: extractSessionToken(req),
    });
  }

  // Token-free preview routes (authorized via X-Carmen-Preview-Token header, path-scoped HttpOnly cookie, or owner session)
  app.all('/preview/:projectId/api{/*splat}', asyncHandler((req, res, next) =>
    handlePreviewCustomBackendProxy(req, res, next, String(req.params.projectId || ''))
  ));
  app.get('/preview/:projectId/api/:table', asyncHandler((req, res) =>
    handlePreviewApiGet(req, res, String(req.params.projectId || ''), String(req.params.table || ''))
  ));
  app.post('/preview/:projectId/api/:table', asyncHandler((req, res) =>
    handlePreviewApiPost(req, res, String(req.params.projectId || ''), String(req.params.table || ''))
  ));
  app.patch('/preview/:projectId/api/:table/:rowId', asyncHandler((req, res) =>
    handlePreviewApiPatch(
      req,
      res,
      String(req.params.projectId || ''),
      String(req.params.table || ''),
      String(req.params.rowId || '')
    )
  ));
  app.delete('/preview/:projectId/api/:table/:rowId', asyncHandler((req, res) =>
    handlePreviewApiDelete(
      req,
      res,
      String(req.params.projectId || ''),
      String(req.params.table || ''),
      String(req.params.rowId || '')
    )
  ));
  app.get('/preview/:projectId{/*splat}', asyncHandler((req, res) => {
    const splat = (req.params as Record<string, string | string[] | undefined>).splat;
    const rawSub = Array.isArray(splat) ? splat.join('/') : typeof splat === 'string' ? splat : '';
    return handlePreviewStatic(req, res, String(req.params.projectId || ''), rawSub);
  }));


}
