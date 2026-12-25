import crypto from 'node:crypto';
import type {
  AdminAuditLogEntry,
  AdminPlatformKeyStatus,
  AdminSettings,
  AdminUserSummary,
  BuiltInProviderId,
  UserRole,
} from '../../src/types';
import { asyncDb } from '../db';
import { toIsoTimestamp } from '../db/dialect';
import { canonicalEmailKey, findUserByAuthEmail, normalizeAuthEmail } from '../middleware/auth';
import {
  clearPlatformDbKeyOverride,
  getPlatformEnvFallbackKey,
  PLATFORM_ENV_KEY_MAP,
  resetPlatformDbKeyOverrides,
  setPlatformDbKeyOverride,
} from '../providers';
import {
  decryptSecret,
  encryptSecret,
  getMasterKeyConfigurationError,
  hashPasswordAsync,
  maskSecretLast4,
} from '../security';

export const ADMIN_MANAGED_PROVIDERS: BuiltInProviderId[] = [
  'coarena',
  'gemini',
  'openai',
  'anthropic',
  'openrouter',
  'groq',
];

const SETTING_PUBLIC_REGISTRATION = 'public_registration_enabled';

export function isAdminManagedProvider(provider: string): provider is BuiltInProviderId {
  return (ADMIN_MANAGED_PROVIDERS as string[]).includes(provider);
}

/**
 * Ensures the initial admin account specified by ADMIN_EMAIL and ADMIN_PASSWORD exists.
 * Idempotent across repeated restarts and never creates duplicate accounts.
 */
export async function ensureBootstrapAdminAsync(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const cleanEmail = normalizeAuthEmail(env.ADMIN_EMAIL);
  const rawPassword = typeof env.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD.trim() : '';
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || rawPassword.length < 8) {
    return false;
  }

  const displayName =
    (typeof env.ADMIN_NAME === 'string' ? env.ADMIN_NAME.trim().slice(0, 80) : '') || 'Administrator';
  const emailCanonical = canonicalEmailKey(cleanEmail);
  const existing = await findUserByAuthEmail(cleanEmail);

  if (existing) {
    const id = String(existing.id);
    const wasAdmin = String(existing.role || '').toLowerCase() === 'admin';
    if (!wasAdmin) {
      const passwordHash = await hashPasswordAsync(rawPassword);
      const nowIso = new Date().toISOString();
      await asyncDb.transaction(async (tx) => {
        await tx.run(
          `UPDATE users
           SET role = 'admin', is_active = TRUE, password_hash = ?, sessions_revoked_at = ?, email_canonical = COALESCE(email_canonical, ?)
           WHERE id = ?`,
          passwordHash,
          nowIso,
          emailCanonical,
          id
        );
        await tx.run('DELETE FROM sessions WHERE user_id = ?', id);
        await tx.run('DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL', id);
      });
      await recordAdminAuditLogAsync({
        actorUserId: null,
        actorEmail: 'system:bootstrap',
        action: 'admin.bootstrap_promoted',
        targetType: 'user',
        targetId: id,
        details: { email: cleanEmail, sessionsRevoked: true, passwordSynced: true },
      }).catch(() => {});
    } else {
      await asyncDb.run(
        `UPDATE users SET role = 'admin', is_active = TRUE, email_canonical = COALESCE(email_canonical, ?) WHERE id = ?`,
        emailCanonical,
        id
      );
    }
    return true;
  }

  const userId = `usr_admin_${crypto.randomUUID().slice(0, 10)}`;
  const passwordHash = await hashPasswordAsync(rawPassword);
  await asyncDb.run(
    `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active, locale, theme)
     VALUES (?, ?, ?, ?, ?, 'admin', TRUE, 'id', 'dark')
     ON CONFLICT (email) DO UPDATE SET role = 'admin', is_active = TRUE`,
    userId,
    cleanEmail,
    emailCanonical,
    passwordHash,
    displayName
  );
  const { hostSandboxManager } = await import('../runtime/hostSandbox');
  await hostSandboxManager.onUserCreatedAsync();
  return true;
}

let lastPlatformKeyCacheRefreshAt = 0;
let platformKeyRefreshInFlight: Promise<void> | null = null;

/**
 * Loads encrypted platform provider keys from PostgreSQL into the in-memory resolver cache.
 */
export async function refreshPlatformDbKeyCacheAsync(): Promise<void> {
  if (platformKeyRefreshInFlight) {
    return platformKeyRefreshInFlight;
  }
  const run = (async () => {
    resetPlatformDbKeyOverrides();
    if (getMasterKeyConfigurationError()) {
      lastPlatformKeyCacheRefreshAt = Date.now();
      return;
    }
    const rows = await asyncDb.all<{ provider: string; encrypted_key: string }>(
      'SELECT provider, encrypted_key FROM platform_provider_keys'
    );
    for (const row of rows) {
      if (!isAdminManagedProvider(row.provider)) continue;
      try {
        const decrypted = decryptSecret(row.encrypted_key);
        if (decrypted.trim()) {
          setPlatformDbKeyOverride(row.provider, decrypted.trim());
        }
      } catch {
        // Skip undecryptable entry rather than crashing server startup
      }
    }
    lastPlatformKeyCacheRefreshAt = Date.now();
  })().finally(() => {
    if (platformKeyRefreshInFlight === run) {
      platformKeyRefreshInFlight = null;
    }
  });
  platformKeyRefreshInFlight = run;
  return run;
}

export async function refreshPlatformDbKeyCacheIfStaleAsync(ttlMs = 30_000): Promise<void> {
  if (Date.now() - lastPlatformKeyCacheRefreshAt < ttlMs) return;
  await refreshPlatformDbKeyCacheAsync();
}

export async function listAdminPlatformKeysAsync(
  env: NodeJS.ProcessEnv = process.env
): Promise<AdminPlatformKeyStatus[]> {
  const rows = await asyncDb.all<{ provider: string; key_last4: string; updated_at: unknown }>(
    'SELECT provider, key_last4, updated_at FROM platform_provider_keys'
  );
  const byProvider = new Map(rows.map((r) => [r.provider, r]));

  return ADMIN_MANAGED_PROVIDERS.map((provider) => {
    const dbRow = byProvider.get(provider);
    if (dbRow) {
      return {
        provider,
        configured: true,
        source: 'db' as const,
        keyLast4: dbRow.key_last4,
        updatedAt: toIsoTimestamp(dbRow.updated_at),
      };
    }
    const envKey = getPlatformEnvFallbackKey(provider, env);
    if (envKey) {
      return {
        provider,
        configured: true,
        source: 'env' as const,
        keyLast4: maskSecretLast4(envKey),
        updatedAt: null,
      };
    }
    return {
      provider,
      configured: false,
      source: 'none' as const,
      keyLast4: null,
      updatedAt: null,
    };
  });
}

export async function setPlatformProviderKeyAsync(params: {
  provider: BuiltInProviderId;
  apiKey: string;
  actorUserId: string;
  actorEmail: string;
}): Promise<AdminPlatformKeyStatus> {
  const cleanKey = params.apiKey.trim();
  if (cleanKey.length < 4 || cleanKey.length > 512) {
    throw new Error('API key harus terdiri dari 4 hingga 512 karakter.');
  }
  const masterErr = getMasterKeyConfigurationError();
  if (masterErr) {
    const err = new Error(masterErr) as Error & { statusCode?: number; code?: string };
    err.statusCode = 503;
    err.code = 'MASTER_KEY_MISSING';
    throw err;
  }

  const encrypted = encryptSecret(cleanKey);
  const keyLast4 = maskSecretLast4(cleanKey);
  const nowIso = new Date().toISOString();

  await asyncDb.run(
    `INSERT INTO platform_provider_keys (provider, encrypted_key, key_last4, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (provider) DO UPDATE SET
       encrypted_key = EXCLUDED.encrypted_key,
       key_last4 = EXCLUDED.key_last4,
       updated_by = EXCLUDED.updated_by,
       updated_at = EXCLUDED.updated_at`,
    params.provider,
    encrypted,
    keyLast4,
    params.actorUserId,
    nowIso
  );

  setPlatformDbKeyOverride(params.provider, cleanKey);

  await recordAdminAuditLogAsync({
    actorUserId: params.actorUserId,
    actorEmail: params.actorEmail,
    action: 'platform_key.upsert',
    targetType: 'platform_provider_key',
    targetId: params.provider,
    details: { provider: params.provider, keyLast4 },
  });

  return {
    provider: params.provider,
    configured: true,
    source: 'db',
    keyLast4,
    updatedAt: nowIso,
  };
}

export async function deletePlatformProviderKeyAsync(params: {
  provider: BuiltInProviderId;
  actorUserId: string;
  actorEmail: string;
}): Promise<AdminPlatformKeyStatus> {
  await asyncDb.run('DELETE FROM platform_provider_keys WHERE provider = ?', params.provider);
  clearPlatformDbKeyOverride(params.provider);

  await recordAdminAuditLogAsync({
    actorUserId: params.actorUserId,
    actorEmail: params.actorEmail,
    action: 'platform_key.delete',
    targetType: 'platform_provider_key',
    targetId: params.provider,
    details: { provider: params.provider, envFallbackPresent: Boolean(PLATFORM_ENV_KEY_MAP[params.provider] && getPlatformEnvFallbackKey(params.provider)) },
  });

  const envKey = getPlatformEnvFallbackKey(params.provider);
  return {
    provider: params.provider,
    configured: Boolean(envKey),
    source: envKey ? 'env' : 'none',
    keyLast4: envKey ? maskSecretLast4(envKey) : null,
    updatedAt: null,
  };
}

export async function isPublicRegistrationEnabledAsync(): Promise<boolean> {
  const row = await asyncDb.get<{ value_json: string }>(
    'SELECT value_json FROM platform_settings WHERE key = ?',
    SETTING_PUBLIC_REGISTRATION
  );
  if (!row) return true;
  try {
    const parsed = JSON.parse(row.value_json);
    return parsed !== false;
  } catch {
    return true;
  }
}

export async function getAdminSettingsAsync(): Promise<AdminSettings> {
  return {
    publicRegistrationEnabled: await isPublicRegistrationEnabledAsync(),
  };
}

export async function setPublicRegistrationEnabledAsync(params: {
  enabled: boolean;
  actorUserId: string;
  actorEmail: string;
}): Promise<AdminSettings> {
  const nowIso = new Date().toISOString();
  await asyncDb.run(
    `INSERT INTO platform_settings (key, value_json, updated_by, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET
       value_json = EXCLUDED.value_json,
       updated_by = EXCLUDED.updated_by,
       updated_at = EXCLUDED.updated_at`,
    SETTING_PUBLIC_REGISTRATION,
    JSON.stringify(Boolean(params.enabled)),
    params.actorUserId,
    nowIso
  );

  await recordAdminAuditLogAsync({
    actorUserId: params.actorUserId,
    actorEmail: params.actorEmail,
    action: 'settings.registration_updated',
    targetType: 'platform_setting',
    targetId: SETTING_PUBLIC_REGISTRATION,
    details: { publicRegistrationEnabled: Boolean(params.enabled) },
  });

  return { publicRegistrationEnabled: Boolean(params.enabled) };
}

export async function listAdminUsersAsync(): Promise<AdminUserSummary[]> {
  const rows = await asyncDb.all<Record<string, unknown>>(
    `SELECT u.id, u.email, u.name, u.role, u.is_active, u.created_at,
            COUNT(p.id)::int AS projects_count
     FROM users u
     LEFT JOIN projects p ON p.user_id = u.id
     GROUP BY u.id
     ORDER BY u.created_at DESC`
  );
  return rows.map((row) => ({
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    role: (row.role === 'admin' ? 'admin' : 'user') as UserRole,
    isActive: row.is_active !== false && row.is_active !== 0,
    projectsCount: Number(row.projects_count || 0),
    createdAt: toIsoTimestamp(row.created_at),
  }));
}

export async function setUserActiveStatusAsync(params: {
  targetUserId: string;
  isActive: boolean;
  actorUserId: string;
  actorEmail: string;
}): Promise<AdminUserSummary | null> {
  const target = await asyncDb.get<Record<string, unknown>>(
    'SELECT id, email, name, role, is_active, created_at FROM users WHERE id = ?',
    params.targetUserId
  );
  if (!target) return null;

  const nowIso = new Date().toISOString();
  await asyncDb.transaction(async (tx) => {
    await tx.run('UPDATE users SET is_active = ? WHERE id = ?', params.isActive, params.targetUserId);
    if (!params.isActive) {
      await tx.run('UPDATE users SET sessions_revoked_at = ? WHERE id = ?', nowIso, params.targetUserId);
      await tx.run('DELETE FROM sessions WHERE user_id = ?', params.targetUserId);
      await tx.run('DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL', params.targetUserId);
    }
  });

  await recordAdminAuditLogAsync({
    actorUserId: params.actorUserId,
    actorEmail: params.actorEmail,
    action: 'user.status_updated',
    targetType: 'user',
    targetId: params.targetUserId,
    details: { targetEmail: String(target.email), isActive: params.isActive },
  });

  const projRow = await asyncDb.get<{ cnt: number }>(
    'SELECT COUNT(*)::int AS cnt FROM projects WHERE user_id = ?',
    params.targetUserId
  );

  return {
    id: String(target.id),
    email: String(target.email),
    name: String(target.name),
    role: (target.role === 'admin' ? 'admin' : 'user') as UserRole,
    isActive: params.isActive,
    projectsCount: Number(projRow?.cnt || 0),
    createdAt: toIsoTimestamp(target.created_at),
  };
}

export async function adminResetUserPasswordAsync(params: {
  targetUserId: string;
  newPassword: string;
  actorUserId: string;
  actorEmail: string;
}): Promise<{ ok: boolean; targetEmail?: string }> {
  if (params.newPassword.length < 8 || params.newPassword.length > 256) {
    throw new Error('Kata sandi baru harus terdiri dari 8 hingga 256 karakter.');
  }
  const target = await asyncDb.get<{ id: string; email: string }>(
    'SELECT id, email FROM users WHERE id = ?',
    params.targetUserId
  );
  if (!target) return { ok: false };

  const passwordHash = await hashPasswordAsync(params.newPassword);
  const nowIso = new Date().toISOString();

  await asyncDb.transaction(async (tx) => {
    await tx.run(
      'UPDATE users SET password_hash = ?, sessions_revoked_at = ? WHERE id = ?',
      passwordHash,
      nowIso,
      params.targetUserId
    );
    await tx.run('DELETE FROM sessions WHERE user_id = ?', params.targetUserId);
    await tx.run('DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL', params.targetUserId);
  });

  await recordAdminAuditLogAsync({
    actorUserId: params.actorUserId,
    actorEmail: params.actorEmail,
    action: 'user.password_reset',
    targetType: 'user',
    targetId: params.targetUserId,
    details: { targetEmail: target.email, sessionsRevoked: true },
  });

  return { ok: true, targetEmail: target.email };
}

export async function recordAdminAuditLogAsync(params: {
  actorUserId: string | null;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  details?: Record<string, unknown>;
}): Promise<void> {
  const id = `aud_${crypto.randomUUID().slice(0, 12)}`;
  await asyncDb.run(
    `INSERT INTO admin_audit_logs (id, actor_user_id, actor_email, action, target_type, target_id, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id,
    params.actorUserId,
    params.actorEmail,
    params.action,
    params.targetType,
    params.targetId ?? null,
    JSON.stringify(params.details || {})
  );
}

export async function listAdminAuditLogsAsync(limit = 100): Promise<AdminAuditLogEntry[]> {
  const safeLimit = Math.max(1, Math.min(250, Math.floor(limit)));
  const rows = await asyncDb.all<Record<string, unknown>>(
    'SELECT id, actor_user_id, actor_email, action, target_type, target_id, details_json, created_at FROM admin_audit_logs ORDER BY created_at DESC LIMIT ?',
    safeLimit
  );
  return rows.map((row) => {
    let details: Record<string, unknown>;
    try {
      details = JSON.parse(String(row.details_json || '{}')) as Record<string, unknown>;
    } catch {
      details = {};
    }
    return {
      id: String(row.id),
      actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
      actorEmail: String(row.actor_email),
      action: String(row.action),
      targetType: String(row.target_type),
      targetId: row.target_id ? String(row.target_id) : null,
      details,
      createdAt: toIsoTimestamp(row.created_at),
    };
  });
}
