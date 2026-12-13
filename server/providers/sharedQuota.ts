import IORedis from 'ioredis';
import { asyncDb, repositories } from '../db';
import { validateRedisConfiguration } from '../runtime/redisConfig';

export interface SharedKeyQuotaConfig {
  maxRequestsPerDay: number;
  maxTokensPerDay: number;
  maxCostUsdPerDay: number;
  globalMaxRequestsPerDay: number;
  globalMaxTokensPerDay: number;
  globalMaxCostUsdPerDay: number;
}

export interface SharedKeyUsageSummary {
  usageDate: string;
  requestCount: number;
  tokensUsed: number;
  estimatedCostUsd: number;
  limits: SharedKeyQuotaConfig;
  globalRequestCount?: number;
  globalTokensUsed?: number;
  globalEstimatedCostUsd?: number;
}

function readQuotaNumber(
  envKey: string,
  fallback: number,
  min: number,
  max: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env[envKey];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export function getSharedKeyQuotaConfig(env: NodeJS.ProcessEnv = process.env): SharedKeyQuotaConfig {
  return {
    maxRequestsPerDay: Math.floor(readQuotaNumber('CARMEN_SHARED_KEY_MAX_REQUESTS_PER_DAY', 100, 0, 1_000_000, env)),
    maxTokensPerDay: Math.floor(readQuotaNumber('CARMEN_SHARED_KEY_MAX_TOKENS_PER_DAY', 500_000, 0, 100_000_000, env)),
    maxCostUsdPerDay: readQuotaNumber('CARMEN_SHARED_KEY_MAX_COST_USD_PER_DAY', 5, 0, 10_000, env),
    globalMaxRequestsPerDay: Math.floor(
      readQuotaNumber('CARMEN_SHARED_KEY_GLOBAL_MAX_REQUESTS_PER_DAY', 1_000, 0, 10_000_000, env)
    ),
    globalMaxTokensPerDay: Math.floor(
      readQuotaNumber('CARMEN_SHARED_KEY_GLOBAL_MAX_TOKENS_PER_DAY', 5_000_000, 0, 1_000_000_000, env)
    ),
    globalMaxCostUsdPerDay: readQuotaNumber('CARMEN_SHARED_KEY_GLOBAL_MAX_COST_USD_PER_DAY', 50, 0, 100_000, env),
  };
}

export function getUtcUsageDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

let quotaRedisConn: IORedis | null = null;
let quotaRedisUrl = '';
let quotaRedisCooldownUntil = 0;

const QUOTA_INCR_LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
if c > tonumber(ARGV[2]) then
  redis.call('DECR', KEYS[1])
  return -1
end
return c
`;

const QUOTA_DECR_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local cur = tonumber(raw)
if not cur or cur <= 0 then
  redis.call('SET', KEYS[1], '0', 'EX', tonumber(ARGV[1]))
  return 0
end
return redis.call('DECR', KEYS[1])
`;

async function getReadyQuotaRedisConnection(
  env: NodeJS.ProcessEnv = process.env
): Promise<IORedis | null> {
  const redisCfg = validateRedisConfiguration(env);
  if (!redisCfg.configured || !redisCfg.url) return null;
  if (Date.now() < quotaRedisCooldownUntil) return null;

  if (!quotaRedisConn || quotaRedisUrl !== redisCfg.url || quotaRedisConn.status === 'end') {
    if (quotaRedisConn) {
      try {
        quotaRedisConn.disconnect();
      } catch {
        // Best-effort disconnect on stale handle
      }
    }
    quotaRedisUrl = redisCfg.url;
    const conn = new IORedis(redisCfg.url, {
      maxRetriesPerRequest: 1,
      connectTimeout: 800,
      enableOfflineQueue: false,
      lazyConnect: true,
    });
    conn.on('error', () => {
      quotaRedisCooldownUntil = Date.now() + 15_000;
    });
    quotaRedisConn = conn;
  }
  if (quotaRedisConn.status === 'wait') {
    await quotaRedisConn.connect();
  }
  return quotaRedisConn;
}

async function tryIncrementRedisDailyCounter(
  userId: string,
  usageDate: string,
  limits: SharedKeyQuotaConfig,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ checked: boolean; exceeded?: string; count?: number }> {
  try {
    const conn = await getReadyQuotaRedisConnection(env);
    if (!conn) return { checked: false };
    const key = `carmen:shared_quota:${usageDate}:${userId}:req`;
    const rawCount = await conn.eval(
      QUOTA_INCR_LUA,
      1,
      key,
      String(172_800),
      String(limits.maxRequestsPerDay)
    );
    const nextCount = Number(rawCount);
    if (nextCount < 0) {
      return {
        checked: true,
        exceeded: `Kuota harian key platform tercapai (${limits.maxRequestsPerDay} permintaan/hari). Hubungkan API key Anda sendiri (BYOK) di Pengaturan untuk akses tanpa kuota platform.`,
      };
    }
    return { checked: true, count: nextCount };
  } catch {
    quotaRedisCooldownUntil = Date.now() + 15_000;
    return { checked: false };
  }
}

export async function closeSharedQuotaRedis(): Promise<void> {
  if (!quotaRedisConn) return;
  try {
    await quotaRedisConn.quit();
  } catch {
    quotaRedisConn.disconnect();
  }
  quotaRedisConn = null;
  quotaRedisUrl = '';
  quotaRedisCooldownUntil = 0;
}

/**
 * Atomically checks and reserves 1 request against BOTH the global platform daily cap
 * and the user's per-account daily shared-key quota in DB (plus optional Redis counter sync).
 */
export async function checkAndReserveSharedKeyQuota(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
  dbClient: Pick<typeof asyncDb, 'transaction' | 'run'> = asyncDb
): Promise<{ ok: boolean; error?: string; summary: SharedKeyUsageSummary }> {
  const usageDate = getUtcUsageDate(now);
  const limits = getSharedKeyQuotaConfig(env);

  const txResult = await dbClient.transaction(async (tx) => {
    // Serialize concurrent daily quota reservations under PostgreSQL READ COMMITTED (safe with PgBouncer transaction pooling).
    // Fail-closed: NEVER swallow lock failures, because an error aborts the PG transaction (SQLSTATE 25P02) and
    // ignoring lock acquisition would disable serialization across concurrent requests.
    if (tx.dialect === 'postgres') {
      await tx.get(`SELECT pg_advisory_xact_lock(hashtext(?))`, `shared_quota:${usageDate}`);
    }

    const globalRow = await tx.get<{
      total_requests?: number | string | null;
      total_tokens?: number | string | null;
      total_cost_usd?: number | string | null;
    }>(
      `SELECT
         COALESCE(SUM(request_count), 0) AS total_requests,
         COALESCE(SUM(tokens_used), 0) AS total_tokens,
         COALESCE(SUM(estimated_cost_usd), 0) AS total_cost_usd
       FROM shared_key_usage
       WHERE usage_date = ?`,
      usageDate
    );
    const globalReq = Number(globalRow?.total_requests ?? 0);
    const globalTokens = Number(globalRow?.total_tokens ?? 0);
    const globalCost = Number(globalRow?.total_cost_usd ?? 0);

    const row = await tx.get<{
      request_count?: number | string;
      tokens_used?: number | string;
      estimated_cost_usd?: number | string;
    }>(
      'SELECT request_count, tokens_used, estimated_cost_usd FROM shared_key_usage WHERE user_id = ? AND usage_date = ?',
      userId,
      usageDate
    );
    const currentReq = Number(row?.request_count ?? 0);
    const currentTokens = Number(row?.tokens_used ?? 0);
    const currentCost = Number(row?.estimated_cost_usd ?? 0);

    const baseSummary: SharedKeyUsageSummary = {
      usageDate,
      requestCount: currentReq,
      tokensUsed: currentTokens,
      estimatedCostUsd: currentCost,
      limits,
      globalRequestCount: globalReq,
      globalTokensUsed: globalTokens,
      globalEstimatedCostUsd: globalCost,
    };

    if (globalReq >= limits.globalMaxRequestsPerDay) {
      return {
        ok: false,
        error: `Kuota harian global key platform tercapai (${globalReq}/${limits.globalMaxRequestsPerDay} permintaan/hari). Hubungkan API key Anda sendiri (BYOK) di Pengaturan untuk melanjutkan.`,
        summary: baseSummary,
      };
    }

    if (globalTokens >= limits.globalMaxTokensPerDay) {
      return {
        ok: false,
        error: `Batas token harian global key platform tercapai (${globalTokens}/${limits.globalMaxTokensPerDay} token/hari). Hubungkan API key Anda sendiri (BYOK) di Pengaturan untuk melanjutkan.`,
        summary: baseSummary,
      };
    }

    if (globalCost >= limits.globalMaxCostUsdPerDay) {
      return {
        ok: false,
        error: `Batas estimasi biaya harian global key platform tercapai ($${globalCost.toFixed(4)}/$${limits.globalMaxCostUsdPerDay.toFixed(2)}). Hubungkan API key Anda sendiri (BYOK) di Pengaturan untuk melanjutkan.`,
        summary: baseSummary,
      };
    }

    if (currentReq >= limits.maxRequestsPerDay) {
      return {
        ok: false,
        error: `Kuota harian key platform tercapai (${currentReq}/${limits.maxRequestsPerDay} permintaan/hari). Tambahkan API key Anda sendiri (BYOK) di Pengaturan untuk melanjutkan.`,
        summary: baseSummary,
      };
    }

    if (currentTokens >= limits.maxTokensPerDay) {
      return {
        ok: false,
        error: `Batas token harian key platform tercapai (${currentTokens}/${limits.maxTokensPerDay} token/hari). Tambahkan API key Anda sendiri (BYOK) di Pengaturan untuk melanjutkan.`,
        summary: baseSummary,
      };
    }

    if (currentCost >= limits.maxCostUsdPerDay) {
      return {
        ok: false,
        error: `Batas estimasi biaya harian key platform tercapai ($${currentCost.toFixed(4)}/$${limits.maxCostUsdPerDay.toFixed(2)}). Tambahkan API key Anda sendiri (BYOK) di Pengaturan untuk melanjutkan.`,
        summary: baseSummary,
      };
    }

    // Ensure row exists without incrementing, then perform atomic conditional increment guarded by per-user + global caps
    await tx.run(
      `INSERT INTO shared_key_usage (user_id, usage_date, request_count, tokens_used, estimated_cost_usd)
       VALUES (?, ?, 0, 0, 0)
       ON CONFLICT(user_id, usage_date) DO NOTHING`,
      userId,
      usageDate
    );

    const incRes = await tx.run(
      `UPDATE shared_key_usage
       SET request_count = request_count + 1
       WHERE user_id = ?
         AND usage_date = ?
         AND request_count < ?
         AND tokens_used < ?
         AND estimated_cost_usd < ?
         AND (SELECT COALESCE(SUM(request_count), 0) FROM shared_key_usage WHERE usage_date = ?) < ?
         AND (SELECT COALESCE(SUM(tokens_used), 0) FROM shared_key_usage WHERE usage_date = ?) < ?
         AND (SELECT COALESCE(SUM(estimated_cost_usd), 0) FROM shared_key_usage WHERE usage_date = ?) < ?`,
      userId,
      usageDate,
      limits.maxRequestsPerDay,
      limits.maxTokensPerDay,
      limits.maxCostUsdPerDay,
      usageDate,
      limits.globalMaxRequestsPerDay,
      usageDate,
      limits.globalMaxTokensPerDay,
      usageDate,
      limits.globalMaxCostUsdPerDay
    );

    if (incRes.changes !== 1) {
      return {
        ok: false,
        error: `Kuota harian key platform tercapai. Tambahkan API key Anda sendiri (BYOK) di Pengaturan untuk melanjutkan.`,
        summary: baseSummary,
      };
    }

    return {
      ok: true,
      summary: {
        usageDate,
        requestCount: currentReq + 1,
        tokensUsed: currentTokens,
        estimatedCostUsd: currentCost,
        limits,
        globalRequestCount: globalReq + 1,
        globalTokensUsed: globalTokens,
        globalEstimatedCostUsd: globalCost,
      },
    };
  });

  if (!txResult.ok) {
    return txResult;
  }

  const redisRes = await tryIncrementRedisDailyCounter(userId, usageDate, limits, env);
  if (redisRes.checked && redisRes.exceeded) {
    // Roll back DB request reservation atomically if another node already exhausted Redis daily counter
    await dbClient.transaction(async (tx) => {
      if (tx.dialect === 'postgres') {
        await tx.get(`SELECT pg_advisory_xact_lock(hashtext(?))`, `shared_quota:${usageDate}`);
      }
      await tx.run(
        `UPDATE shared_key_usage
         SET request_count = CASE WHEN request_count > 0 THEN request_count - 1 ELSE 0 END
         WHERE user_id = ? AND usage_date = ?`,
        userId,
        usageDate
      );
    });
    const rolledBackSummary: SharedKeyUsageSummary = {
      ...txResult.summary,
      requestCount: Math.max(0, txResult.summary.requestCount - 1),
      ...(txResult.summary.globalRequestCount !== undefined
        ? { globalRequestCount: Math.max(0, txResult.summary.globalRequestCount - 1) }
        : {}),
    };
    return { ok: false, error: redisRes.exceeded, summary: rolledBackSummary };
  }

  return txResult;
}

export async function releaseSharedKeyQuotaReservation(
  userId: string,
  now: Date = new Date(),
  dbClient: Pick<typeof asyncDb, 'transaction' | 'run'> = asyncDb,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const usageDate = getUtcUsageDate(now);
  await dbClient.transaction(async (tx) => {
    if (tx.dialect === 'postgres') {
      await tx.get(`SELECT pg_advisory_xact_lock(hashtext(?))`, `shared_quota:${usageDate}`);
    }
    await tx.run(
      `UPDATE shared_key_usage
       SET request_count = CASE WHEN request_count > 0 THEN request_count - 1 ELSE 0 END
       WHERE user_id = ? AND usage_date = ?`,
      userId,
      usageDate
    );
  });

  try {
    const conn = await getReadyQuotaRedisConnection(env);
    if (!conn) return;
    const key = `carmen:shared_quota:${usageDate}:${userId}:req`;
    await conn.eval(QUOTA_DECR_LUA, 1, key, String(172_800));
  } catch {
    quotaRedisCooldownUntil = Date.now() + 15_000;
  }
}

export async function recordSharedKeyCompletionUsage(
  userId: string,
  tokensDelta: number,
  costDeltaUsd: number,
  now: Date = new Date(),
  requestsDelta = 0
): Promise<void> {
  const safeRequests = Math.max(0, Math.floor(Number.isFinite(requestsDelta) ? requestsDelta : 0));
  const safeTokens = Math.max(0, Math.floor(Number.isFinite(tokensDelta) ? tokensDelta : 0));
  const safeCost = Math.max(0, Number.isFinite(costDeltaUsd) ? costDeltaUsd : 0);
  if (safeRequests === 0 && safeTokens === 0 && safeCost === 0) return;

  const usageDate = getUtcUsageDate(now);
  await repositories.sharedKeyUsage.recordUsage(userId, usageDate, {
    requests: safeRequests,
    tokens: safeTokens,
    costUsd: safeCost,
  });
}

export async function getSharedKeyQuotaStatus(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date()
): Promise<SharedKeyUsageSummary> {
  const usageDate = getUtcUsageDate(now);
  const limits = getSharedKeyQuotaConfig(env);
  const usage = await repositories.sharedKeyUsage.getDailyUsage(userId, usageDate);
  const globalRow = await asyncDb.get<{
    total_requests?: number | string | null;
    total_tokens?: number | string | null;
    total_cost_usd?: number | string | null;
  }>(
    `SELECT
       COALESCE(SUM(request_count), 0) AS total_requests,
       COALESCE(SUM(tokens_used), 0) AS total_tokens,
       COALESCE(SUM(estimated_cost_usd), 0) AS total_cost_usd
     FROM shared_key_usage
     WHERE usage_date = ?`,
    usageDate
  );
  return {
    usageDate,
    requestCount: usage.requestCount,
    tokensUsed: usage.tokensUsed,
    estimatedCostUsd: usage.estimatedCostUsd,
    limits,
    globalRequestCount: Number(globalRow?.total_requests ?? 0),
    globalTokensUsed: Number(globalRow?.total_tokens ?? 0),
    globalEstimatedCostUsd: Number(globalRow?.total_cost_usd ?? 0),
  };
}
