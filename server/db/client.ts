import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { Pool, type PoolConfig, type QueryResult } from 'pg';
import { translateSqliteToPostgres } from './dialect';
import {
  buildTenantSchemaProvisionSql,
  getTenantSchemaName,
  isTenantDbRoleRequired,
  parsePostgresConfig,
  resolveTenantDbRole,
  validateTenantQuerySql,
  type PostgresPoolConfig,
} from './postgres';

export type DbDialect = 'sqlite' | 'postgres';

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

function toSqliteParam(val: unknown): SQLInputValue {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object' && !Buffer.isBuffer(val) && !(val instanceof Uint8Array)) {
    return JSON.stringify(val);
  }
  return val as SQLInputValue;
}

function toPostgresParam(val: unknown): unknown {
  if (val === undefined) return null;
  return val;
}

class SqliteTxExecutor implements DbExecutor {
  readonly dialect: DbDialect = 'sqlite';

  constructor(private readonly database: DatabaseSync) {}

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    const normalized = params.map(toSqliteParam);
    return this.database.prepare(sql).get(...normalized) as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    const normalized = params.map(toSqliteParam);
    return this.database.prepare(sql).all(...normalized) as T[];
  }

  async run(sql: string, ...params: unknown[]): Promise<DbRunResult> {
    const normalized = params.map(toSqliteParam);
    const info = this.database.prepare(sql).run(...normalized);
    return {
      changes: Number(info.changes || 0),
      lastInsertRowid: info.lastInsertRowid,
    };
  }

  async exec(sql: string): Promise<void> {
    this.database.exec(sql);
  }
}

export class SqliteAsyncDbClient implements AsyncDbClient {
  readonly dialect: DbDialect = 'sqlite';
  private opQueue: Promise<void> = Promise.resolve();
  private readonly txStorage = new AsyncLocalStorage<{ executor: SqliteTxExecutor; depth: number }>();
  private savepointSeq = 0;

  constructor(private readonly database: DatabaseSync) {}

  /**
   * Serializes all top-level SQLite operations (queries and transactions) through a single FIFO queue
   * so concurrent requests NEVER interleave queries inside an active uncommitted `BEGIN IMMEDIATE`
   * transaction on the shared `DatabaseSync` handle. Re-entrant calls within the active transaction's
   * AsyncLocalStorage context execute directly on the active `SqliteTxExecutor` without deadlocking.
   */
  private async runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.opQueue;
    let releaseQueue!: () => void;
    this.opQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    await prev;
    try {
      return await fn();
    } finally {
      releaseQueue();
    }
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return await activeTx.executor.get<T>(sql, ...params);
    }
    return await this.runSerialized(async () => {
      const normalized = params.map(toSqliteParam);
      return this.database.prepare(sql).get(...normalized) as T | undefined;
    });
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return await activeTx.executor.all<T>(sql, ...params);
    }
    return await this.runSerialized(async () => {
      const normalized = params.map(toSqliteParam);
      return this.database.prepare(sql).all(...normalized) as T[];
    });
  }

  async run(sql: string, ...params: unknown[]): Promise<DbRunResult> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return await activeTx.executor.run(sql, ...params);
    }
    return await this.runSerialized(async () => {
      const normalized = params.map(toSqliteParam);
      const info = this.database.prepare(sql).run(...normalized);
      return {
        changes: Number(info.changes || 0),
        lastInsertRowid: info.lastInsertRowid,
      };
    });
  }

  async exec(sql: string): Promise<void> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return await activeTx.executor.exec(sql);
    }
    return await this.runSerialized(async () => {
      this.database.exec(sql);
    });
  }

  async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      // Re-entrant nested transaction inside the same async context -> use SQLite SAVEPOINT (zero deadlock!)
      const spName = `carmen_sp_${++this.savepointSeq}`;
      this.database.exec(`SAVEPOINT ${spName}`);
      try {
        const result = await this.txStorage.run(
          { executor: activeTx.executor, depth: activeTx.depth + 1 },
          () => fn(activeTx.executor)
        );
        this.database.exec(`RELEASE SAVEPOINT ${spName}`);
        return result;
      } catch (err) {
        try {
          this.database.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
          this.database.exec(`RELEASE SAVEPOINT ${spName}`);
        } catch {
          // Ignore secondary rollback error
        }
        throw err;
      }
    }

    return await this.runSerialized(async () => {
      const txExecutor = new SqliteTxExecutor(this.database);
      this.database.exec('BEGIN IMMEDIATE');
      try {
        const result = await this.txStorage.run({ executor: txExecutor, depth: 1 }, () => fn(txExecutor));
        this.database.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.database.exec('ROLLBACK');
        } catch {
          // Ignore secondary rollback error
        }
        throw err;
      }
    });
  }

  async healthCheck(): Promise<{ ok: boolean; dialect: DbDialect; detail: string; latencyMs?: number }> {
    const start = Date.now();
    try {
      const row = this.database.prepare('PRAGMA integrity_check(1)').get() as
        | { integrity_check?: string }
        | undefined;
      const detail = row?.integrity_check || 'unknown';
      return {
        ok: detail === 'ok',
        dialect: 'sqlite',
        detail,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        ok: false,
        dialect: 'sqlite',
        detail: err instanceof Error ? err.message : String(err),
        latencyMs: Date.now() - start,
      };
    }
  }

  async close(): Promise<void> {
    this.database.close();
  }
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

  return {
    connectionString,
    max: options?.useDirectUrl ? Math.min(cfg.maxConnections, 4) : cfg.maxConnections,
    idleTimeoutMillis: cfg.idleTimeoutMs,
    connectionTimeoutMillis: cfg.connectionTimeoutMs,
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
   * Executes validated SQL strictly scoped to a project's `tenant_<project>` schema using `SET LOCAL search_path`
   * (safe under PgBouncer transaction pooling).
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
      await tx.exec(`SET LOCAL search_path TO "${check.tenantSchema}"`);
      if (tenantRole) {
        await tx.exec(`SET LOCAL ROLE "${tenantRole}"`);
      }
      const rows = await tx.all<T>(sql, ...params);
      return { rows, rowCount: rows.length, tenantSchema: check.tenantSchema };
    });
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

export function createAsyncDbClient(options: {
  sqliteDb?: DatabaseSync;
  env?: NodeJS.ProcessEnv;
  poolFactory?: (poolCfg: PoolConfig) => PgPoolLike;
}): AsyncDbClient {
  const env = options.env || process.env;
  const requested = (env.CARMEN_DB_DRIVER || 'sqlite').trim().toLowerCase();
  if (requested === 'postgres') {
    const pgCfg = parsePostgresConfig(env);
    if (!pgCfg) {
      throw new Error('CARMEN_DB_DRIVER=postgres diatur tetapi DATABASE_URL belum dikonfigurasi.');
    }
    return new PostgresAsyncDbClient(pgCfg, { poolFactory: options.poolFactory });
  }
  if (requested && requested !== 'sqlite') {
    throw new Error(`Driver database CARMEN_DB_DRIVER="${requested}" tidak didukung. Gunakan "sqlite" atau "postgres".`);
  }
  if (!options.sqliteDb) {
    throw new Error('sqliteDb wajib diberikan ketika driver SQLite aktif.');
  }
  return new SqliteAsyncDbClient(options.sqliteDb);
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
