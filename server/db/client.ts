import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, type PoolConfig, type QueryResult } from 'pg';
import { translateSqliteToPostgres } from './dialect';
import {
  buildTenantSchemaDropSql,
  buildTenantSchemaProvisionSql,
  getRequestedDbDriver,
  getTenantSchemaName,
  isTenantDbRoleRequired,
  parsePostgresConfig,
  resolveTenantDbRole,
  validateTenantQuerySql,
  type PostgresPoolConfig,
} from './postgres';

export type DbDialect = 'postgres';

export interface DbRunResult {
  changes: number;
  lastInsertRowid?: number | bigint;
}

export interface DbExecutor {
  readonly dialect: DbDialect;
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<DbRunResult>;
  exec(sql: string): Promise<void>;
}

export interface AsyncDbClient extends DbExecutor {
  transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  ensureTenantSchema(projectId: string): Promise<string>;
  dropTenantSchema(projectId: string): Promise<void>;
  queryTenant<T = Record<string, unknown>>(
    projectId: string,
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount: number; tenantSchema: string }>;
  execTenantSql(projectId: string, sql: string): Promise<{ tenantSchema: string }>;
  healthCheck(): Promise<{ ok: boolean; dialect: DbDialect; detail: string; latencyMs?: number }>;
  close(): Promise<void>;
}

export interface PgPoolLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<Pick<QueryResult<R>, 'rows' | 'rowCount'>>;
  connect(): Promise<PgPoolClientLike>;
  end(): Promise<void>;
}

export interface PgPoolClientLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<Pick<QueryResult<R>, 'rows' | 'rowCount'>>;
  release(err?: Error | boolean): void;
}

function toPostgresParam(val: unknown): unknown {
  if (val === undefined) return null;
  return val;
}

export function buildPgPoolConfig(
  cfg: PostgresPoolConfig,
  options?: { useDirectUrl?: boolean }
): PoolConfig {
  const rawConnectionString =
    options?.useDirectUrl && cfg.directConnectionString ? cfg.directConnectionString : cfg.connectionString;
  let connectionString = rawConnectionString;
  try {
    const u = new URL(rawConnectionString);
    for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) {
      u.searchParams.delete(key);
    }
    connectionString = u.toString();
  } catch {
    // Keep original connectionString if URL parsing fails
  }

  let ssl: PoolConfig['ssl'];
  if (cfg.sslMode === 'disable') {
    ssl = false;
  } else {
    const sslObj: {
      rejectUnauthorized: boolean;
      ca?: string;
      checkServerIdentity?: () => undefined;
    } = {
      rejectUnauthorized: cfg.sslRejectUnauthorized,
    };
    if (cfg.sslRootCertPem) {
      sslObj.ca = cfg.sslRootCertPem;
    }
    if (cfg.sslMode === 'verify-ca') {
      // PostgreSQL verify-ca validates CA chain (`rejectUnauthorized: true`) while allowing non-matching hostnames
      sslObj.checkServerIdentity = () => undefined;
    }
    ssl = sslObj;
  }

  const usingPgBouncer = Boolean(cfg.pgBouncer && !options?.useDirectUrl);

  return {
    connectionString,
    max: options?.useDirectUrl ? Math.min(cfg.maxConnections, 4) : cfg.maxConnections,
    idleTimeoutMillis: cfg.idleTimeoutMs,
    connectionTimeoutMillis: cfg.connectionTimeoutMs,
    ...(usingPgBouncer ? {} : { statement_timeout: cfg.statementTimeoutMs }),
    query_timeout: cfg.queryTimeoutMs,
    ssl,
  };
}

class PostgresTxExecutor implements DbExecutor {
  readonly dialect: DbDialect = 'postgres';

  constructor(private readonly client: PgPoolClientLike) {}

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    const pgSql = translateSqliteToPostgres(sql);
    const res = await this.client.query<Record<string, unknown>>(pgSql, params.map(toPostgresParam));
    return res.rows[0] as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    const pgSql = translateSqliteToPostgres(sql);
    const res = await this.client.query<Record<string, unknown>>(pgSql, params.map(toPostgresParam));
    return res.rows as T[];
  }

  async run(sql: string, ...params: unknown[]): Promise<DbRunResult> {
    const pgSql = translateSqliteToPostgres(sql);
    const res = await this.client.query(pgSql, params.map(toPostgresParam));
    return { changes: Number(res.rowCount || 0) };
  }

  async exec(sql: string): Promise<void> {
    await this.client.query(sql);
  }
}

export class PostgresAsyncDbClient implements AsyncDbClient {
  readonly dialect: DbDialect = 'postgres';
  readonly pool: PgPoolLike;
  readonly config: PostgresPoolConfig;

  constructor(
    config: PostgresPoolConfig,
    options?: { poolFactory?: (poolCfg: PoolConfig) => PgPoolLike; useDirectUrl?: boolean }
  ) {
    this.config = config;
    const poolCfg = buildPgPoolConfig(config, { useDirectUrl: options?.useDirectUrl });
    if (options?.poolFactory) {
      this.pool = options.poolFactory(poolCfg);
    } else {
      const realPool = new Pool(poolCfg);
      realPool.on('error', (err) => {
        console.error('[carmen:pg] Idle PostgreSQL pool client error:', err.message);
      });
      this.pool = realPool as unknown as PgPoolLike;
    }
  }

  private readonly txStorage = new AsyncLocalStorage<PgPoolClientLike>();

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    const pgSql = translateSqliteToPostgres(sql);
    const activeClient = this.txStorage.getStore();
    const res = activeClient
      ? await activeClient.query<Record<string, unknown>>(pgSql, params.map(toPostgresParam))
      : await this.pool.query<Record<string, unknown>>(pgSql, params.map(toPostgresParam));
    return res.rows[0] as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    const pgSql = translateSqliteToPostgres(sql);
    const activeClient = this.txStorage.getStore();
    const res = activeClient
      ? await activeClient.query<Record<string, unknown>>(pgSql, params.map(toPostgresParam))
      : await this.pool.query<Record<string, unknown>>(pgSql, params.map(toPostgresParam));
    return res.rows as T[];
  }

  async run(sql: string, ...params: unknown[]): Promise<DbRunResult> {
    const pgSql = translateSqliteToPostgres(sql);
    const activeClient = this.txStorage.getStore();
    const res = activeClient
      ? await activeClient.query(pgSql, params.map(toPostgresParam))
      : await this.pool.query(pgSql, params.map(toPostgresParam));
    return { changes: Number(res.rowCount || 0) };
  }

  async exec(sql: string): Promise<void> {
    const activeClient = this.txStorage.getStore();
    if (activeClient) {
      await activeClient.query(sql);
      return;
    }
    await this.pool.query(sql);
  }

  private savepointSeq = 0;

  async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
    const existingClient = this.txStorage.getStore();
    if (existingClient) {
      const sp = `sp_${++this.savepointSeq}`;
      await existingClient.query(`SAVEPOINT ${sp}`);
      try {
        const result = await fn(new PostgresTxExecutor(existingClient));
        await existingClient.query(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        try {
          await existingClient.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          await existingClient.query(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // Propagate original error
        }
        throw err;
      }
    }

    const client = await this.pool.connect();
    let destroyConnection = false;
    try {
      await client.query('BEGIN');
      const result = await this.txStorage.run(client, () => fn(new PostgresTxExecutor(client)));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Destroy connection only if ROLLBACK fails and leaves session state uncertain
        destroyConnection = true;
      }
      throw err;
    } finally {
      client.release(destroyConnection);
    }
  }

  /**
   * Provisions an isolated per-project PostgreSQL schema (`tenant_<project>`) separate from core platform tables.
   */
  async ensureTenantSchema(projectId: string): Promise<string> {
    const schema = getTenantSchemaName(projectId);
    const ddl = buildTenantSchemaProvisionSql(projectId);
    await this.transaction(async (tx) => {
      await tx.exec(ddl);
    });
    return schema;
  }

  /**
   * Drops a project's isolated PostgreSQL tenant schema (`tenant_<project>`) when the project is deleted.
   */
  async dropTenantSchema(projectId: string): Promise<void> {
    const ddl = buildTenantSchemaDropSql(projectId);
    await this.transaction(async (tx) => {
      await tx.exec(ddl);
    });
  }

  /**
   * Executes validated SQL strictly scoped to a project's `tenant_<project>` schema using `SET LOCAL search_path`
   * (safe under PgBouncer transaction pooling) with bounded statement and lock timeouts.
   */
  async queryTenant<T = Record<string, unknown>>(
    projectId: string,
    sql: string,
    params: unknown[] = []
  ): Promise<{ rows: T[]; rowCount: number; tenantSchema: string }> {
    const check = validateTenantQuerySql(sql, projectId);
    if (!check.safe) {
      throw new Error(check.reason || 'Query tenant ditolak oleh kebijakan isolasi skema.');
    }
    const tenantRole = resolveTenantDbRole();
    if (!tenantRole && isTenantDbRoleRequired()) {
      throw new Error(
        'CARMEN_PG_REQUIRE_TENANT_ROLE=1 aktif tetapi CARMEN_PG_TENANT_ROLE belum diatur; eksekusi SQL tenant ditolak (fail-closed).'
      );
    }
    return await this.transaction(async (tx) => {
      await tx.exec(`SET LOCAL statement_timeout = '10000'`);
      await tx.exec(`SET LOCAL lock_timeout = '5000'`);
      await tx.exec(`SET LOCAL search_path TO "${check.tenantSchema}"`);
      if (tenantRole) {
        await tx.exec(`SET LOCAL ROLE "${tenantRole}"`);
      }
      const rows = await tx.all<T>(sql, ...params);
      return { rows, rowCount: rows.length, tenantSchema: check.tenantSchema };
    });
  }

  /**
   * Executes validated multi-statement DDL/DML strictly inside a project's `tenant_<project>` schema.
   */
  async execTenantSql(projectId: string, sql: string): Promise<{ tenantSchema: string }> {
    const check = validateTenantQuerySql(sql, projectId);
    if (!check.safe) {
      throw new Error(check.reason || 'Skema SQL tenant ditolak oleh kebijakan isolasi skema.');
    }
    const tenantRole = resolveTenantDbRole();
    if (!tenantRole && isTenantDbRoleRequired()) {
      throw new Error(
        'CARMEN_PG_REQUIRE_TENANT_ROLE=1 aktif tetapi CARMEN_PG_TENANT_ROLE belum diatur; eksekusi SQL tenant ditolak (fail-closed).'
      );
    }
    await this.transaction(async (tx) => {
      await tx.exec(`SET LOCAL statement_timeout = '15000'`);
      await tx.exec(`SET LOCAL lock_timeout = '5000'`);
      await tx.exec(`SET LOCAL search_path TO "${check.tenantSchema}"`);
      if (tenantRole) {
        await tx.exec(`SET LOCAL ROLE "${tenantRole}"`);
      }
      await tx.exec(sql);
    });
    return { tenantSchema: check.tenantSchema };
  }

  async healthCheck(): Promise<{ ok: boolean; dialect: DbDialect; detail: string; latencyMs?: number }> {
    const start = Date.now();
    try {
      const activeClient = this.txStorage.getStore();
      if (activeClient) {
        await activeClient.query('SELECT 1 AS ok');
      } else {
        await this.pool.query('SELECT 1 AS ok');
      }
      return {
        ok: true,
        dialect: 'postgres',
        detail: `PostgreSQL connected (${this.config.pgBouncer ? 'PgBouncer' : 'direct'}, max=${this.config.maxConnections})`,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        ok: false,
        dialect: 'postgres',
        detail: err instanceof Error ? err.message : String(err),
        latencyMs: Date.now() - start,
      };
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * Lazy PostgreSQL client wrapper that defers pool creation until the first DB call or init,
 * while failing closed immediately if DATABASE_URL is missing or CARMEN_DB_DRIVER is invalid.
 */
export class LazyPostgresAsyncDbClient implements AsyncDbClient {
  readonly dialect: DbDialect = 'postgres';
  private inner: PostgresAsyncDbClient | null = null;
  private boundUrl: string | null = null;

  constructor(private readonly envProvider: () => NodeJS.ProcessEnv = () => process.env) {}

  private ensureClient(): PostgresAsyncDbClient {
    const env = this.envProvider();
    getRequestedDbDriver(env);
    const rawUrl = (env.DATABASE_URL || '').trim();
    if (!rawUrl) {
      throw new Error(
        'PostgreSQL adalah satu-satunya database resmi CARMEN, tetapi DATABASE_URL belum dikonfigurasi. ' +
          'Atur DATABASE_URL=postgresql://user:pass@host:5432/carmen.'
      );
    }
    if (this.inner && this.boundUrl === rawUrl) {
      return this.inner;
    }
    const pgCfg = parsePostgresConfig(env);
    if (!pgCfg) {
      throw new Error(
        'PostgreSQL adalah satu-satunya database resmi CARMEN, tetapi DATABASE_URL belum dikonfigurasi. ' +
          'Atur DATABASE_URL=postgresql://user:pass@host:5432/carmen.'
      );
    }
    if (this.inner) {
      void this.inner.close().catch(() => {});
    }
    this.inner = new PostgresAsyncDbClient(pgCfg);
    this.boundUrl = rawUrl;
    return this.inner;
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    return await this.ensureClient().get<T>(sql, ...params);
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    return await this.ensureClient().all<T>(sql, ...params);
  }

  async run(sql: string, ...params: unknown[]): Promise<DbRunResult> {
    return await this.ensureClient().run(sql, ...params);
  }

  async exec(sql: string): Promise<void> {
    return await this.ensureClient().exec(sql);
  }

  async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
    return await this.ensureClient().transaction(fn);
  }

  async ensureTenantSchema(projectId: string): Promise<string> {
    return await this.ensureClient().ensureTenantSchema(projectId);
  }

  async dropTenantSchema(projectId: string): Promise<void> {
    return await this.ensureClient().dropTenantSchema(projectId);
  }

  async queryTenant<T = Record<string, unknown>>(
    projectId: string,
    sql: string,
    params: unknown[] = []
  ): Promise<{ rows: T[]; rowCount: number; tenantSchema: string }> {
    return await this.ensureClient().queryTenant<T>(projectId, sql, params);
  }

  async execTenantSql(projectId: string, sql: string): Promise<{ tenantSchema: string }> {
    return await this.ensureClient().execTenantSql(projectId, sql);
  }

  async healthCheck(): Promise<{ ok: boolean; dialect: DbDialect; detail: string; latencyMs?: number }> {
    try {
      return await this.ensureClient().healthCheck();
    } catch (err) {
      return {
        ok: false,
        dialect: 'postgres',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async close(): Promise<void> {
    const current = this.inner;
    this.inner = null;
    this.boundUrl = null;
    if (current) {
      await current.close();
    }
  }
}

export function createAsyncDbClient(options: {
  env?: NodeJS.ProcessEnv;
  poolFactory?: (poolCfg: PoolConfig) => PgPoolLike;
} = {}): AsyncDbClient {
  const env = options.env || process.env;
  getRequestedDbDriver(env);
  const pgCfg = parsePostgresConfig(env);
  if (!pgCfg) {
    throw new Error(
      'PostgreSQL wajib dikonfigurasi sebagai satu-satunya database platform CARMEN, tetapi DATABASE_URL belum diatur.'
    );
  }
  return new PostgresAsyncDbClient(pgCfg, { poolFactory: options.poolFactory });
}

export async function testPostgresConnection(
  env: NodeJS.ProcessEnv = process.env,
  options?: { poolFactory?: (poolCfg: PoolConfig) => PgPoolLike }
): Promise<{ ok: boolean; configured: boolean; latencyMs?: number; detail: string }> {
  let cfg: PostgresPoolConfig | null;
  try {
    cfg = parsePostgresConfig(env);
  } catch (err) {
    return {
      ok: false,
      configured: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  if (!cfg) {
    return {
      ok: false,
      configured: false,
      detail: 'DATABASE_URL tidak dikonfigurasi.',
    };
  }
  const client = new PostgresAsyncDbClient(cfg, { poolFactory: options?.poolFactory });
  try {
    const res = await client.healthCheck();
    return {
      ok: res.ok,
      configured: true,
      latencyMs: res.latencyMs,
      detail: res.detail,
    };
  } finally {
    await client.close().catch(() => {});
  }
}
