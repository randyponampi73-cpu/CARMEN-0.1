import type { BuiltInProviderId, ModelTier, ProviderKeyRecord, ProviderType, TriState } from '../../src/types';
import { asyncDb } from '../db';
import { parseJsonColumn, toBooleanFlag, toIsoTimestamp } from '../db/dialect';
import { getUserGitHubSecretsForScrubAsync } from '../git/gitService';
import {
  buildPlatformFallbackAdapterConfig,
  listAvailablePlatformFallbackProviders,
  type ProviderAdapterConfig,
} from '../providers';
import { getSecretsToScrub, sanitizeOllamaModelOptions } from '../providers/types';
import { decryptSecret } from '../security';

export function safeParseStringArrayJson(raw: unknown): string[] {
  const parsed = parseJsonColumn<unknown>(raw, []);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}

export function parseStoredOllamaOptions(raw: unknown): ReturnType<typeof sanitizeOllamaModelOptions> {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    return sanitizeOllamaModelOptions(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function mapProviderKeyRow(row: Record<string, unknown>): ProviderKeyRecord {
  let extraHeaderKeys: string[] = [];
  if (row.extra_headers_enc) {
    try {
      const parsed = JSON.parse(decryptSecret(String(row.extra_headers_enc))) as Record<string, string>;
      extraHeaderKeys = Object.keys(parsed);
    } catch {
      extraHeaderKeys = [];
    }
  }
  const provider = String(row.provider) as ProviderType;
  const ollamaOptions = provider === 'ollama' ? parseStoredOllamaOptions(row.ollama_options_json) : undefined;
  return {
    id: String(row.id),
    provider,
    label: String(row.label),
    keyLast4: String(row.key_last4),
    tierDeclared: String(row.tier_declared || 'unknown') as ModelTier,
    baseUrl: (row.base_url as string | null) ?? null,
    authHeader: (row.auth_header as string | null) ?? null,
    chatPath: (row.chat_path as string | null) ?? null,
    customModels: safeParseStringArrayJson(row.custom_models_json),
    supportsTools: String(row.supports_tools || 'unknown') as TriState,
    supportsVision: String(row.supports_vision || 'unknown') as TriState,
    extraHeaderKeys,
    ...(ollamaOptions ? { ollamaOptions } : {}),
    isServerEnv: toBooleanFlag(row.is_server_env),
    lastTestStatus: (row.last_test_status as 'ok' | 'error' | null) ?? null,
    lastTestMessage: (row.last_test_message as string | null) ?? null,
    createdAt: toIsoTimestamp(row.created_at),
  };
}

export function resolveAdapterConfigFromRow(row: Record<string, unknown>): ProviderAdapterConfig {
  const isServerEnv = toBooleanFlag(row.is_server_env);
  const provider = String(row.provider) as ProviderType;
  const apiKey = isServerEnv
    ? buildPlatformFallbackAdapterConfig(provider as BuiltInProviderId)?.apiKey || ''
    : decryptSecret(String(row.encrypted_key));
  let extraHeaders: Record<string, string> | undefined;
  if (row.extra_headers_enc) {
    try {
      extraHeaders = JSON.parse(decryptSecret(String(row.extra_headers_enc))) as Record<string, string>;
    } catch {
      extraHeaders = undefined;
    }
  }
  const ollamaOptions = provider === 'ollama' ? parseStoredOllamaOptions(row.ollama_options_json) : undefined;
  return {
    providerKeyId: String(row.id),
    provider,
    label: String(row.label),
    apiKey,
    tierDeclared: String(row.tier_declared || 'unknown') as ModelTier,
    baseUrl: (row.base_url as string | null) ?? null,
    authHeader: (row.auth_header as string | null) ?? null,
    chatPath: (row.chat_path as string | null) ?? null,
    customModels: safeParseStringArrayJson(row.custom_models_json),
    extraHeaders,
    supportsTools: String(row.supports_tools || 'unknown') as TriState,
    supportsVision: String(row.supports_vision || 'unknown') as TriState,
    ...(ollamaOptions ? { ollamaOptions } : {}),
  };
}

export async function getUserByokAdapterConfigs(userId: string): Promise<ProviderAdapterConfig[]> {
  const { refreshPlatformDbKeyCacheIfStaleAsync } = await import('./adminService');
  await refreshPlatformDbKeyCacheIfStaleAsync().catch(() => {});
  const rows = await asyncDb.all<Record<string, unknown>>(
    'SELECT * FROM provider_keys WHERE user_id = ? AND is_server_env = 0 ORDER BY created_at DESC',
    userId
  );
  const configs: ProviderAdapterConfig[] = [];
  for (const row of rows) {
    try {
      configs.push(resolveAdapterConfigFromRow(row));
    } catch {
      console.warn(
        `[CARMEN][VAULT] Provider key ${String(row.id)} for user ${userId} could not be decrypted with the current or previous master key.`
      );
    }
  }
  return configs;
}

export async function getAllUserSecrets(userId: string): Promise<string[]> {
  const { refreshPlatformDbKeyCacheIfStaleAsync } = await import('./adminService');
  await refreshPlatformDbKeyCacheIfStaleAsync().catch(() => {});
  const rows = await asyncDb.all<{ encrypted_key: string; extra_headers_enc: string | null; is_server_env: unknown }>(
    'SELECT encrypted_key, extra_headers_enc, is_server_env FROM provider_keys WHERE user_id = ?',
    userId
  );
  const secrets: string[] = [];
  for (const r of rows) {
    if (toBooleanFlag(r.is_server_env)) continue;
    try {
      secrets.push(decryptSecret(r.encrypted_key));
    } catch {
      // Ignore
    }
    if (r.extra_headers_enc) {
      try {
        const parsed = JSON.parse(decryptSecret(r.extra_headers_enc)) as Record<string, unknown>;
        for (const v of Object.values(parsed || {})) {
          if (typeof v === 'string' && v.trim().length >= 8) {
            secrets.push(v.trim());
          }
        }
      } catch {
        // Ignore malformed encrypted headers
      }
    }
  }
  const ghSecrets = await getUserGitHubSecretsForScrubAsync(userId);
  if (ghSecrets.length > 0) secrets.push(...ghSecrets);
  for (const p of listAvailablePlatformFallbackProviders()) {
    const cfg = buildPlatformFallbackAdapterConfig(p.provider);
    if (cfg) secrets.push(...getSecretsToScrub(cfg));
  }
  return secrets;
}
