import type { Express } from 'express';
import type { AuthMiddleware, AuthedRequest } from '../middleware/auth';
import { asyncHandler } from '../middleware/httpHelpers';
import { adminRateLimiter } from '../middleware/rateLimiter';
import {
  adminResetUserPasswordAsync,
  deletePlatformProviderKeyAsync,
  getAdminSettingsAsync,
  isAdminManagedProvider,
  listAdminAuditLogsAsync,
  listAdminPlatformKeysAsync,
  listAdminUsersAsync,
  setPlatformProviderKeyAsync,
  setPublicRegistrationEnabledAsync,
  setUserActiveStatusAsync,
} from '../services/adminService';

export interface AdminRoutesDeps {
  auth: AuthMiddleware;
}

export function registerAdminRoutes(app: Express, deps: AdminRoutesDeps): void {
  const { requireAdmin } = deps.auth;
  app.use('/api/admin', requireAdmin, adminRateLimiter);

  app.get('/api/admin/overview', requireAdmin, asyncHandler(async (_req: AuthedRequest, res) => {
    const [settings, platformKeys, users] = await Promise.all([
      getAdminSettingsAsync(),
      listAdminPlatformKeysAsync(),
      listAdminUsersAsync(),
    ]);
    return res.json({
      settings,
      platformKeys,
      usersCount: users.length,
      activeUsersCount: users.filter((u) => u.isActive).length,
    });
  }));

  app.get('/api/admin/platform-keys', requireAdmin, asyncHandler(async (_req: AuthedRequest, res) => {
    const platformKeys = await listAdminPlatformKeysAsync();
    return res.json({ platformKeys });
  }));

  app.put('/api/admin/platform-keys/:provider', requireAdmin, asyncHandler(async (req: AuthedRequest, res) => {
    const provider = String(req.params.provider || '').trim().toLowerCase();
    if (!isAdminManagedProvider(provider)) {
      return res.status(400).json({ error: 'Provider platform tidak valid.' });
    }
    const { apiKey } = req.body as { apiKey?: unknown };
    if (typeof apiKey !== 'string' || apiKey.trim().length < 4 || apiKey.trim().length > 512) {
      return res.status(400).json({ error: 'API key harus terdiri dari 4 hingga 512 karakter.' });
    }
    try {
      const status = await setPlatformProviderKeyAsync({
        provider,
        apiKey,
        actorUserId: req.user!.id,
        actorEmail: req.user!.email,
      });
      return res.json({ platformKey: status });
    } catch (err) {
      const statusCode = (err as { statusCode?: number }).statusCode || 400;
      const code = (err as { code?: string }).code;
      return res.status(statusCode).json({
        error: err instanceof Error ? err.message : 'Gagal menyimpan API key platform.',
        ...(code ? { code } : {}),
      });
    }
  }));

  app.delete('/api/admin/platform-keys/:provider', requireAdmin, asyncHandler(async (req: AuthedRequest, res) => {
    const provider = String(req.params.provider || '').trim().toLowerCase();
    if (!isAdminManagedProvider(provider)) {
      return res.status(400).json({ error: 'Provider platform tidak valid.' });
    }
    const status = await deletePlatformProviderKeyAsync({
      provider,
      actorUserId: req.user!.id,
      actorEmail: req.user!.email,
    });
    return res.json({ platformKey: status });
  }));

  app.get('/api/admin/users', requireAdmin, asyncHandler(async (_req: AuthedRequest, res) => {
    const users = await listAdminUsersAsync();
    return res.json({ users });
  }));

  app.patch('/api/admin/users/:userId/status', requireAdmin, asyncHandler(async (req: AuthedRequest, res) => {
    const targetUserId = String(req.params.userId || '').trim();
    const { isActive } = req.body as { isActive?: unknown };
    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ error: 'Nilai isActive harus berupa boolean.' });
    }
    if (targetUserId === req.user!.id && !isActive) {
      return res.status(400).json({ error: 'Admin tidak dapat menonaktifkan akunnya sendiri.' });
    }
    const updated = await setUserActiveStatusAsync({
      targetUserId,
      isActive,
      actorUserId: req.user!.id,
      actorEmail: req.user!.email,
    });
    if (!updated) {
      return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });
    }
    return res.json({ user: updated });
  }));

  app.post('/api/admin/users/:userId/reset-password', requireAdmin, asyncHandler(async (req: AuthedRequest, res) => {
    const targetUserId = String(req.params.userId || '').trim();
    const { newPassword } = req.body as { newPassword?: unknown };
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 256) {
      return res.status(400).json({ error: 'Kata sandi baru harus terdiri dari 8 hingga 256 karakter.' });
    }
    const result = await adminResetUserPasswordAsync({
      targetUserId,
      newPassword,
      actorUserId: req.user!.id,
      actorEmail: req.user!.email,
    });
    if (!result.ok) {
      return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });
    }
    return res.json({ ok: true });
  }));

  app.get('/api/admin/settings', requireAdmin, asyncHandler(async (_req: AuthedRequest, res) => {
    const settings = await getAdminSettingsAsync();
    return res.json({ settings });
  }));

  app.patch('/api/admin/settings', requireAdmin, asyncHandler(async (req: AuthedRequest, res) => {
    const { publicRegistrationEnabled } = req.body as { publicRegistrationEnabled?: unknown };
    if (typeof publicRegistrationEnabled !== 'boolean') {
      return res.status(400).json({ error: 'Nilai publicRegistrationEnabled harus berupa boolean.' });
    }
    const settings = await setPublicRegistrationEnabledAsync({
      enabled: publicRegistrationEnabled,
      actorUserId: req.user!.id,
      actorEmail: req.user!.email,
    });
    return res.json({ settings });
  }));

  app.get('/api/admin/audit-logs', requireAdmin, asyncHandler(async (req: AuthedRequest, res) => {
    const limitRaw = Number(req.query.limit || 100);
    const logs = await listAdminAuditLogsAsync(Number.isFinite(limitRaw) ? limitRaw : 100);
    return res.json({ logs });
  }));
}
