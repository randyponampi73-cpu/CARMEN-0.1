import crypto from 'node:crypto';
import type { Express } from 'express';
import type { UserProfile } from '../../src/types';
import {
  clearProjectCheckpoint,
  pruneOrphanedVersionBlobsAsync,
  stopAgentSession,
} from '../agent/orchestrator';
import { asyncDb } from '../db';
import { isUniqueConstraintError } from '../db/dialect';
import {
  canonicalEmailKey,
  cleanupProjectArtifactsBestEffort,
  findUserByAuthEmail,
  isDemoLoginEnabled,
  mapUserRow,
  normalizeAuthEmail,
  SESSION_COOKIE,
  type AuthMiddleware,
  type AuthedRequest,
} from '../middleware/auth';
import { asyncHandler, type ProxyHelpers } from '../middleware/httpHelpers';
import {
  authRateLimiter,
  clearLoginFailuresAsync,
  isLoginThrottledAsync,
  passwordResetRateLimiter,
  recordLoginFailureAsync,
  registerRateLimiter,
} from '../middleware/rateLimiter';
import { buildPlatformFallbackAdapterConfig } from '../providers';
import { isPublicRegistrationEnabledAsync } from '../services/adminService';
import { isSmtpConfigured, sendPasswordResetEmail } from '../services/emailService';
import { backendRuntimeManager } from '../runtime/backendRuntime';
import { previewLifecycleManager } from '../runtime/preview';
import { projectRuntime } from '../runtime/sandbox';
import {
  evaluateCsrfOrigin,
  hashPasswordAsync,
  normalizeHttpOrigin,
  passwordNeedsRehash,
  resolveExplicitTrustedAppOrigins,
  verifyDummyPasswordAsync,
  verifyPasswordAsync,
} from '../security';

export interface AuthRoutesDeps {
  auth: AuthMiddleware;
  proxy: ProxyHelpers;
}

export function registerAuthRoutes(app: Express, deps: AuthRoutesDeps): void {
  const { auth, proxy } = deps;
  const { isEmbeddedMode, isServerVerifiedEmbeddedMode } = proxy;
  const {
    requireAuth,
    createSession,
    extractSessionToken,
    findSessionByRawToken,
    deleteSessionByRawToken,
    isSessionExpired,
    getSessionCookieOptions,
  } = auth;

  app.post('/api/auth/register', registerRateLimiter, authRateLimiter, asyncHandler(async (req, res) => {
    const registrationOpen = await isPublicRegistrationEnabledAsync();
    if (!registrationOpen) {
      return res.status(403).json({
        error: 'Pendaftaran akun publik sedang ditutup oleh administrator.',
        code: 'REGISTRATION_CLOSED',
      });
    }
    const { email, password, name, locale, theme } = req.body as {
      email?: unknown;
      password?: unknown;
      name?: unknown;
      locale?: unknown;
      theme?: unknown;
    };
    const cleanEmail = normalizeAuthEmail(email);
    if (!cleanEmail || cleanEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Alamat email tidak valid.' });
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
      return res.status(400).json({ error: 'Kata sandi harus terdiri dari 8 hingga 256 karakter.' });
    }
    if (locale !== undefined && locale !== 'id' && locale !== 'en') {
      return res.status(400).json({ error: 'Bahasa (locale) harus "id" atau "en".' });
    }
    if (theme !== undefined && theme !== 'dark' && theme !== 'light') {
      return res.status(400).json({ error: 'Tema (theme) harus "dark" atau "light".' });
    }
    const safeLocale = locale === 'en' ? 'en' : 'id';
    const safeTheme = theme === 'light' ? 'light' : 'dark';
    const existing = await findUserByAuthEmail(cleanEmail);
    if (existing) {
      return res.status(409).json({
        error: 'Email ini sudah terdaftar dan tidak dapat didaftarkan ulang. Silakan masuk menggunakan akun yang sudah ada.',
        code: 'EMAIL_EXISTS',
      });
    }
    const userId = `usr_${crypto.randomUUID().slice(0, 12)}`;
    const displayName = (typeof name === 'string' ? name : '').trim().slice(0, 80) || cleanEmail.split('@')[0];
    const emailCanonical = canonicalEmailKey(cleanEmail);
    const passwordHash = await hashPasswordAsync(password);
    try {
      await asyncDb.run(
        `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active, locale, theme) VALUES (?, ?, ?, ?, ?, 'user', TRUE, ?, ?)`,
        userId,
        cleanEmail,
        emailCanonical,
        passwordHash,
        displayName,
        safeLocale,
        safeTheme
      );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return res.status(409).json({
          error: 'Email ini sudah terdaftar dan tidak dapat didaftarkan ulang. Silakan masuk menggunakan akun yang sudah ada.',
          code: 'EMAIL_EXISTS',
        });
      }
      throw err;
    }
    const { hostSandboxManager } = await import('../runtime/hostSandbox');
    await hostSandboxManager.onUserCreatedAsync();
    const sessionToken = await createSession(userId, req, res);
    const userRow = await asyncDb.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', userId);
    const payload: Record<string, unknown> = { user: mapUserRow(userRow!), isNewUser: true };
    if (isEmbeddedMode(req)) payload.sessionToken = sessionToken;
    return res.status(201).json(payload);
  }));

  app.post('/api/auth/login', authRateLimiter, asyncHandler(async (req, res) => {
    const { email, password } = req.body as { email?: unknown; password?: unknown };
    const cleanEmail = normalizeAuthEmail(email);
    if (!cleanEmail || typeof password !== 'string' || !password || password.length > 256) {
      return res.status(400).json({ error: 'Email dan kata sandi wajib diisi.' });
    }
    const emailCanonical = canonicalEmailKey(cleanEmail);
    if (await isLoginThrottledAsync(req, emailCanonical)) {
      return res.status(429).json({
        error: 'Terlalu banyak percobaan login gagal untuk akun ini. Coba lagi dalam 15 menit.',
        code: 'LOGIN_THROTTLED',
      });
    }
    const row = await findUserByAuthEmail(cleanEmail);
    if (!row) {
      await verifyDummyPasswordAsync(password);
      await recordLoginFailureAsync(req, emailCanonical);
      return res.status(401).json({ error: 'Email atau kata sandi salah.' });
    }
    if (
      (String(row.id) === 'usr_demo_carmen' || normalizeAuthEmail(row.email) === 'dev@carmen.app') &&
      !isDemoLoginEnabled()
    ) {
      return res.status(403).json({
        error: 'Masuk dengan akun demo dinonaktifkan pada server ini.',
        code: 'DEMO_LOGIN_DISABLED',
      });
    }
    const storedHash = String(row.password_hash || '');
    const valid = await verifyPasswordAsync(password, storedHash);
    if (!valid) {
      await recordLoginFailureAsync(req, emailCanonical);
      return res.status(401).json({ error: 'Email atau kata sandi salah.' });
    }
    if (row.is_active === false || row.is_active === 0) {
      return res.status(403).json({
        error: 'Akun ini telah dinonaktifkan oleh administrator.',
        code: 'ACCOUNT_DISABLED',
      });
    }
    await clearLoginFailuresAsync(req, emailCanonical);
    if (passwordNeedsRehash(storedHash)) {
      try {
        const upgradedHash = await hashPasswordAsync(password);
        await asyncDb.run('UPDATE users SET password_hash = ?, email_canonical = COALESCE(email_canonical, ?) WHERE id = ?', upgradedHash, emailCanonical, String(row.id));
      } catch {
        // Best-effort transparent rehash
      }
    }
    const sessionToken = await createSession(String(row.id), req, res);
    const fresh = await asyncDb.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', String(row.id));
    const payload: Record<string, unknown> = { user: mapUserRow(fresh!) };
    if (isEmbeddedMode(req)) payload.sessionToken = sessionToken;
    return res.json(payload);
  }));

  /**
   * Magic Link request & verify — email transport is not implemented on this server.
   * Both endpoints consistently respond with HTTP 501 (H2).
   */
  app.post('/api/auth/magic-link', authRateLimiter, (_req, res) => {
    return res.status(501).json({
      code: 'EMAIL_TRANSPORT_UNAVAILABLE',
      error:
        'Pengiriman email Magic Link belum diimplementasikan pada server ini. Gunakan tab Masuk atau Daftar dengan kata sandi.',
    });
  });

  app.post('/api/auth/magic-link/verify', authRateLimiter, (_req, res) => {
    return res.status(501).json({
      code: 'EMAIL_TRANSPORT_UNAVAILABLE',
      error:
        'Verifikasi email Magic Link dinonaktifkan karena pengiriman email belum diimplementasikan pada server ini. Gunakan Masuk atau Daftar dengan kata sandi.',
    });
  });

  const clearSessionCookieAllVariants = (req: import('express').Request, res: import('express').Response) => {
    const opts = getSessionCookieOptions(req);
    res.clearCookie(SESSION_COOKIE, {
      path: '/',
      sameSite: opts.sameSite,
      secure: opts.secure,
      partitioned: opts.partitioned,
    });
    res.clearCookie(SESSION_COOKIE, {
      path: '/',
      sameSite: opts.sameSite === 'none' ? 'lax' : 'none',
      secure: opts.sameSite === 'none' ? opts.secure : true,
      partitioned: !opts.partitioned,
    });
  };

  app.post('/api/auth/demo', authRateLimiter, asyncHandler(async (req, res) => {
    if (!isDemoLoginEnabled()) {
      return res.status(403).json({
        error: 'Masuk dengan akun demo dinonaktifkan pada server ini.',
      });
    }
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const refererHeader = typeof req.headers.referer === 'string' ? req.headers.referer : '';
    const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'] : '';
    if (originHeader || refererHeader || secFetchSite) {
      const csrfRes = evaluateCsrfOrigin({
        originHeader,
        refererHeader,
        secFetchSite,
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
      if (!csrfRes.allowed) {
        return res.status(403).json({ error: csrfRes.message, code: csrfRes.code });
      }
    }
    const row = await asyncDb.get<Record<string, unknown>>('SELECT * FROM users WHERE email = ?', 'dev@carmen.app');
    if (!row) {
      return res.status(500).json({ error: 'Akun demo belum tersedia.' });
    }
    const sessionToken = await createSession(String(row.id), req, res);
    const fresh = await asyncDb.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', String(row.id));
    const payload: Record<string, unknown> = { user: mapUserRow(fresh!) };
    if (isEmbeddedMode(req)) payload.sessionToken = sessionToken;
    return res.json(payload);
  }));

  app.post('/api/auth/logout', asyncHandler(async (req, res) => {
    const token = extractSessionToken(req);
    if (token) {
      await deleteSessionByRawToken(token);
    }
    clearSessionCookieAllVariants(req, res);
    return res.json({ ok: true });
  }));

  app.post('/api/auth/logout-all', authRateLimiter, requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const u = req.user!;
    const revokedAt = new Date().toISOString();
    await asyncDb.transaction(async (tx) => {
      await tx.run('UPDATE users SET sessions_revoked_at = ? WHERE id = ?', revokedAt, u.id);
      await tx.run('DELETE FROM sessions WHERE user_id = ?', u.id);
    });
    clearSessionCookieAllVariants(req, res);
    return res.json({ ok: true, revokedAt });
  }));

  app.post('/api/auth/change-password', authRateLimiter, requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const u = req.user!;
    const { currentPassword, newPassword } = req.body as { currentPassword?: unknown; newPassword?: unknown };
    if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > 256) {
      return res.status(400).json({ error: 'Kata sandi saat ini wajib diisi.' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 256) {
      return res.status(400).json({ error: 'Kata sandi baru harus terdiri dari 8 hingga 256 karakter.' });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ error: 'Kata sandi baru harus berbeda dari kata sandi saat ini.' });
    }
    const userRow = await asyncDb.get<{ password_hash?: string }>('SELECT password_hash FROM users WHERE id = ?', u.id);
    if (!userRow || !(await verifyPasswordAsync(currentPassword, String(userRow.password_hash || '')))) {
      return res.status(403).json({
        error: 'Kata sandi saat ini salah.',
        code: 'INVALID_PASSWORD',
      });
    }
    const newHash = await hashPasswordAsync(newPassword);
    const revokedAt = new Date().toISOString();
    await asyncDb.transaction(async (tx) => {
      await tx.run(
        'UPDATE users SET password_hash = ?, sessions_revoked_at = ? WHERE id = ?',
        newHash,
        revokedAt,
        u.id
      );
      await tx.run('DELETE FROM sessions WHERE user_id = ?', u.id);
      await tx.run('DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL', u.id);
    });
    const sessionToken = await createSession(u.id, req, res);
    const payload: Record<string, unknown> = { ok: true, revokedAt };
    if (isEmbeddedMode(req)) payload.sessionToken = sessionToken;
    return res.json(payload);
  }));

  const FORGOT_PASSWORD_GENERIC_MESSAGE =
    'Jika alamat email terdaftar dan aktif, instruksi serta token pengaturan ulang kata sandi telah dikirim.';

  function resolveTrustedPasswordResetOrigin(req: Parameters<typeof proxy.isHttpsRequest>[0]): string {
    const appUrlOrigin = normalizeHttpOrigin(process.env.APP_URL || '');
    if (appUrlOrigin) return appUrlOrigin;

    const rawDomain = (process.env.CARMEN_DOMAIN || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    if (rawDomain && /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawDomain)) {
      const domainProto = /^(?:localhost|127\.0\.0\.1)(?::|$)/i.test(rawDomain) ? 'http' : 'https';
      const domainOrigin = normalizeHttpOrigin(`${domainProto}://${rawDomain}`);
      if (domainOrigin) return domainOrigin;
    }

    const explicitTrusted = Array.from(resolveExplicitTrustedAppOrigins(process.env));
    if (explicitTrusted.length > 0) return explicitTrusted[0];

    if (process.env.NODE_ENV !== 'production') {
      const rawHost = String(req.headers.host || '').trim();
      if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(rawHost)) {
        const localOrigin = normalizeHttpOrigin(`${proxy.isHttpsRequest(req) ? 'https' : 'http'}://${rawHost}`);
        if (localOrigin) return localOrigin;
      }
      const port = Number(process.env.PORT || 3000);
      return `http://localhost:${Number.isInteger(port) && port > 0 ? port : 3000}`;
    }

    console.warn(
      '[CARMEN][SMTP] APP_URL or CARMEN_DOMAIN is not configured in production; omitting reset URL from password reset email to prevent Host header poisoning.'
    );
    return '';
  }

  app.post('/api/auth/forgot-password', passwordResetRateLimiter, asyncHandler(async (req, res) => {
    if (!isSmtpConfigured()) {
      return res.status(501).json({
        code: 'EMAIL_TRANSPORT_UNAVAILABLE',
        error:
          'Pengiriman email reset kata sandi belum dikonfigurasi pada server ini. Hubungi administrator untuk mengatur ulang kata sandi.',
      });
    }
    const { email } = req.body as { email?: unknown };
    const cleanEmail = normalizeAuthEmail(email);
    if (!cleanEmail || cleanEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Alamat email tidak valid.' });
    }

    const row = await findUserByAuthEmail(cleanEmail);
    const isEligible =
      Boolean(row) &&
      String(row?.id || '') !== 'usr_demo_carmen' &&
      row?.is_active !== false &&
      row?.is_active !== 0;

    if (isEligible && row) {
      const userId = String(row.id);
      const rawToken = crypto.randomBytes(32).toString('base64url');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const rawTtlMin = Number(process.env.CARMEN_PASSWORD_RESET_TTL_MINUTES || 15);
      const ttlMinutes = Number.isFinite(rawTtlMin) ? Math.max(5, Math.min(60, Math.floor(rawTtlMin))) : 15;
      const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();

      await asyncDb.transaction(async (tx) => {
        await tx.run('DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL', userId);
        await tx.run(
          'INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
          tokenHash,
          userId,
          expiresAt
        );
      });

      const baseOrigin = resolveTrustedPasswordResetOrigin(req);
      const resetUrl = baseOrigin ? `${baseOrigin}/#reset_token=${encodeURIComponent(rawToken)}` : '';

      try {
        await sendPasswordResetEmail({
          to: String(row.email || cleanEmail),
          token: rawToken,
          resetUrl,
          expiresMinutes: ttlMinutes,
        });
      } catch (err) {
        console.error('[CARMEN][SMTP] Failed to send password reset email:', err instanceof Error ? err.message : String(err));
      }
    }

    return res.json({
      ok: true,
      message: FORGOT_PASSWORD_GENERIC_MESSAGE,
    });
  }));

  app.post('/api/auth/reset-password', passwordResetRateLimiter, asyncHandler(async (req, res) => {
    const { token, newPassword } = req.body as { token?: unknown; newPassword?: unknown };
    const rawToken = typeof token === 'string' ? token.trim() : '';
    if (!rawToken || rawToken.length < 20 || rawToken.length > 256) {
      return res.status(400).json({
        code: 'INVALID_OR_EXPIRED_RESET_TOKEN',
        error: 'Token pengaturan ulang kata sandi tidak valid atau sudah kedaluwarsa.',
      });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 256) {
      return res.status(400).json({ error: 'Kata sandi baru harus terdiri dari 8 hingga 256 karakter.' });
    }

    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const newHash = await hashPasswordAsync(newPassword);
    const nowIso = new Date().toISOString();

    const resetOutcome = await asyncDb.transaction(async (tx) => {
      const tokenRow = await tx.get<{ token_hash: string; user_id: string; expires_at: string; used_at: string | null }>(
        'SELECT token_hash, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ? FOR UPDATE',
        tokenHash
      );
      if (!tokenRow || tokenRow.used_at !== null) {
        return { ok: false as const };
      }
      const expiresMs = Date.parse(String(tokenRow.expires_at));
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
        return { ok: false as const };
      }
      const userRow = await tx.get<{ id: string; email: string; is_active: boolean | number }>(
        'SELECT id, email, is_active FROM users WHERE id = ?',
        tokenRow.user_id
      );
      if (!userRow || userRow.is_active === false || userRow.is_active === 0) {
        return { ok: false as const };
      }

      await tx.run('UPDATE password_reset_tokens SET used_at = ? WHERE token_hash = ?', nowIso, tokenHash);
      await tx.run(
        'DELETE FROM password_reset_tokens WHERE user_id = ? AND token_hash <> ? AND used_at IS NULL',
        userRow.id,
        tokenHash
      );
      await tx.run(
        'UPDATE users SET password_hash = ?, sessions_revoked_at = ? WHERE id = ?',
        newHash,
        nowIso,
        userRow.id
      );
      await tx.run('DELETE FROM sessions WHERE user_id = ?', userRow.id);
      return { ok: true as const, email: String(userRow.email) };
    });

    if (!resetOutcome.ok) {
      return res.status(400).json({
        code: 'INVALID_OR_EXPIRED_RESET_TOKEN',
        error: 'Token pengaturan ulang kata sandi tidak valid atau sudah kedaluwarsa.',
      });
    }

    await clearLoginFailuresAsync(req, canonicalEmailKey(resetOutcome.email));
    clearSessionCookieAllVariants(req, res);
    return res.json({ ok: true });
  }));

  app.get('/api/auth/session', asyncHandler(async (req, res) => {
    const demoEnabled = isDemoLoginEnabled();
    const emailEnabled = false;
    const passwordResetEmailEnabled = isSmtpConfigured();
    const embedded = isServerVerifiedEmbeddedMode(req);
    const token = extractSessionToken(req);
    if (!token) {
      return res.json(
        embedded
          ? { user: null, sessionToken: null, demoEnabled, emailEnabled, passwordResetEmailEnabled }
          : { user: null, demoEnabled, emailEnabled, passwordResetEmailEnabled }
      );
    }
    const session = await findSessionByRawToken(token);
    if (!session || isSessionExpired(session.expires_at)) {
      return res.json(
        embedded
          ? { user: null, sessionToken: null, demoEnabled, emailEnabled, passwordResetEmailEnabled }
          : { user: null, demoEnabled, emailEnabled, passwordResetEmailEnabled }
      );
    }
    const userRow = await asyncDb.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', session.user_id);
    if (!userRow || userRow.is_active === false || userRow.is_active === 0) {
      return res.json(
        embedded
          ? { user: null, sessionToken: null, demoEnabled, emailEnabled, passwordResetEmailEnabled }
          : { user: null, demoEnabled, emailEnabled, passwordResetEmailEnabled }
      );
    }
    const payload: Record<string, unknown> = {
      user: mapUserRow(userRow),
      demoEnabled,
      emailEnabled,
      passwordResetEmailEnabled,
    };
    if (embedded) payload.sessionToken = token;
    return res.json(payload);
  }));

  app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
    return res.json({ user: req.user });
  });

  app.patch('/api/auth/profile', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const { name, locale, theme, defaultProviderKeyId, defaultModelId, fallbackProviderKeyId, fallbackModelId } =
      req.body as Partial<UserProfile>;
    const u = req.user!;

    const safeDefaultKeyId =
      defaultProviderKeyId === undefined
        ? u.defaultProviderKeyId
        : typeof defaultProviderKeyId === 'string' && defaultProviderKeyId.trim()
          ? defaultProviderKeyId.trim()
          : null;
    const safeFallbackKeyId =
      fallbackProviderKeyId === undefined
        ? u.fallbackProviderKeyId
        : typeof fallbackProviderKeyId === 'string' && fallbackProviderKeyId.trim()
          ? fallbackProviderKeyId.trim()
          : null;

    // Verify ownership of referenced provider key IDs (or valid virtual platform fallback IDs)
    for (const candidateKeyId of [
      defaultProviderKeyId !== undefined ? safeDefaultKeyId : undefined,
      fallbackProviderKeyId !== undefined ? safeFallbackKeyId : undefined,
    ]) {
      if (candidateKeyId) {
        if (candidateKeyId.startsWith('key_platform_')) {
          const platId = candidateKeyId.slice('key_platform_'.length) as import('../../src/types').BuiltInProviderId;
          if (!buildPlatformFallbackAdapterConfig(platId)) {
            return res.status(403).json({ error: 'Key platform fallback tidak tersedia pada server ini.' });
          }
          continue;
        }
        const owned = await asyncDb.get<{ id: string }>(
          'SELECT id FROM provider_keys WHERE id = ? AND user_id = ?',
          candidateKeyId,
          u.id
        );
        if (!owned) {
          return res.status(403).json({ error: 'Provider key tidak ditemukan pada akun Anda.' });
        }
      }
    }

    const safeName = typeof name === 'string' ? name.trim().slice(0, 80) || u.name : u.name;
    const safeDefaultModelId =
      defaultModelId === undefined
        ? u.defaultModelId
        : typeof defaultModelId === 'string' && defaultModelId.trim()
          ? defaultModelId.trim().slice(0, 200)
          : null;
    const safeFallbackModelId =
      fallbackModelId === undefined
        ? u.fallbackModelId
        : typeof fallbackModelId === 'string' && fallbackModelId.trim()
          ? fallbackModelId.trim().slice(0, 200)
          : null;

    await asyncDb.run(
      `UPDATE users SET
        name = ?,
        locale = ?,
        theme = ?,
        default_provider_key_id = ?,
        default_model_id = ?,
        fallback_provider_key_id = ?,
        fallback_model_id = ?
       WHERE id = ?`,
      safeName,
      locale === 'en' || locale === 'id' ? locale : u.locale,
      theme === 'light' || theme === 'dark' ? theme : u.theme,
      safeDefaultKeyId,
      safeDefaultModelId,
      safeFallbackKeyId,
      safeFallbackModelId,
      u.id
    );
    const updatedRow = await asyncDb.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', u.id);
    return res.json({ user: mapUserRow(updatedRow!) });
  }));

  app.delete('/api/auth/account', authRateLimiter, requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const u = req.user!;
    const { password } = req.body as { password?: unknown };
    if (typeof password !== 'string' || !password) {
      return res.status(400).json({
        error: 'Kata sandi saat ini wajib diisi untuk mengonfirmasi penghapusan akun.',
        code: 'PASSWORD_CONFIRMATION_REQUIRED',
      });
    }
    const userRow = await asyncDb.get<{ password_hash?: string }>('SELECT password_hash FROM users WHERE id = ?', u.id);
    if (!userRow || !(await verifyPasswordAsync(password, String(userRow.password_hash || '')))) {
      return res.status(403).json({
        error: 'Kata sandi konfirmasi salah. Penghapusan akun dibatalkan.',
        code: 'INVALID_PASSWORD',
      });
    }
    const ownedProjects = await asyncDb.all<{ id: string }>('SELECT id FROM projects WHERE user_id = ?', u.id);
    for (const p of ownedProjects) {
      stopAgentSession(p.id);
      clearProjectCheckpoint(p.id);
      backendRuntimeManager.removeProject(p.id);
      previewLifecycleManager.removeProjectSession(p.id);
      projectRuntime.cleanupProjectSandbox(p.id);
      cleanupProjectArtifactsBestEffort(p.id);
      await asyncDb.dropTenantSchema(p.id).catch(() => {});
    }
    await asyncDb.run('DELETE FROM users WHERE id = ?', u.id);
    await pruneOrphanedVersionBlobsAsync().catch((err) => {
      console.warn('[CARMEN][CLEANUP] pruneOrphanedVersionBlobsAsync failed:', err instanceof Error ? err.message : String(err));
    });
    clearSessionCookieAllVariants(req, res);
    return res.json({ ok: true });
  }));

}
