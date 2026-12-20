import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  PostgresAsyncDbClient,
  testPostgresConnection,
  type PgPoolClientLike,
  type PgPoolLike,
} from './client';
import {
  isForeignKeyError,
  isUniqueConstraintError,
  parseJsonColumn,
  toBooleanFlag,
  toIsoTimestamp,
  translateSqliteToPostgres,
} from './dialect';
import {
  buildTenantSchemaProvisionSql,
  getDatabaseDriverStatus,
  parsePostgresConfig,
  validateTenantQuerySql,
} from './postgres';
import {
  POSTGRES_MIGRATIONS,
  rollbackLastPostgresMigration,
  runPostgresMigrations,
} from './postgresMigrations';
import { createRepositories } from './repositories';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-pg-compat-'));

/**
 * In-memory stateful PostgreSQL pool double verifying real `$1..$n` parameter binding,
 * dedicated PoolClient checkout, BEGIN/COMMIT/ROLLBACK, JSONB objects, boolean columns,
 * `SET LOCAL search_path`, and PostgreSQL SQLSTATE error codes (23505 / 23503).
 */
function createStatefulMockPgPool() {
  const executedSql: string[] = [];
  const appliedMigrations = new Map<string, { version: string; name: string; applied_at: Date }>();
  const users = new Map<string, Record<string, unknown>>();
  const sessions = new Map<string, Record<string, unknown>>();
  const projects = new Map<string, Record<string, unknown>>();
  const projectFiles = new Map<string, Record<string, unknown>>();
  const handoffs = new Map<string, Record<string, unknown>>();
  const deployments = new Map<string, Record<string, unknown>>();
  const txLogs: string[] = [];

  async function runQuery(text: string, values: unknown[] = []) {
    const trimmed = text.trim();
    executedSql.push(trimmed);

    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(trimmed)) {
      txLogs.push(trimmed.toUpperCase());
      return { rows: [], rowCount: 0 };
    }
    if (/^SELECT\s+1\s+AS\s+ok/i.test(trimmed)) {
      return { rows: [{ ok: 1 }], rowCount: 1 };
    }
    if (/^CREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS|^SET\s+LOCAL\s+search_path/i.test(trimmed)) {
      return { rows: [], rowCount: 0 };
    }
    if (/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+schema_migrations/i.test(trimmed)) {
      return { rows: [], rowCount: 0 };
    }
    if (/^SELECT\s+version\s+FROM\s+schema_migrations\s+ORDER\s+BY\s+version\s+ASC/i.test(trimmed)) {
      const rows = Array.from(appliedMigrations.values())
        .sort((a, b) => a.version.localeCompare(b.version))
        .map((m) => ({ version: m.version }));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT\s+version\s+FROM\s+schema_migrations\s+ORDER\s+BY\s+applied_at\s+DESC/i.test(trimmed)) {
      const rows = Array.from(appliedMigrations.values()).sort((a, b) => b.version.localeCompare(a.version));
      return { rows: rows.length > 0 ? [{ version: rows[0].version }] : [], rowCount: rows.length > 0 ? 1 : 0 };
    }
    if (/^INSERT\s+INTO\s+schema_migrations/i.test(trimmed)) {
      const [version, name] = values as [string, string];
      appliedMigrations.set(version, { version, name, applied_at: new Date() });
      return { rows: [], rowCount: 1 };
    }
    if (/^DELETE\s+FROM\s+schema_migrations\s+WHERE\s+version\s*=\s*\$1/i.test(trimmed)) {
      const version = String(values[0]);
      const deleted = appliedMigrations.delete(version);
      return { rows: [], rowCount: deleted ? 1 : 0 };
    }
    if (/^INSERT\s+INTO\s+users/i.test(trimmed)) {
      const [id, email, passwordHash, name] = values as [string, string, string, string];
      const normEmail = email.trim().toLowerCase();
      for (const u of users.values()) {
        if (String(u.email).toLowerCase() === normEmail) {
          const err = new Error('duplicate key value violates unique constraint "users_email_key"') as Error & {
            code?: string;
          };
          err.code = '23505';
          throw err;
        }
      }
      const row = {
        id,
        email: normEmail,
        password_hash: passwordHash,
        name,
        locale: 'id',
        theme: 'dark',
        default_provider_key_id: null,
        default_model_id: null,
        fallback_provider_key_id: null,
        fallback_model_id: null,
        created_at: new Date('2026-01-01T00:00:00.000Z'),
      };
      users.set(id, row);
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT\s+\*\s+FROM\s+users\s+WHERE\s+id\s*=\s*\$1/i.test(trimmed)) {
      const row = users.get(String(values[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/^SELECT\s+\*\s+FROM\s+users\s+WHERE\s+lower\(trim\(email\)\)\s*=\s*\$1/i.test(trimmed)) {
      const clean = String(values[0]).trim().toLowerCase();
      const row = Array.from(users.values()).find((u) => String(u.email).toLowerCase() === clean);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/^INSERT\s+INTO\s+sessions/i.test(trimmed)) {
      const [token, userId, expiresAt] = values as [string, string, string];
      if (!users.has(userId)) {
        const err = new Error('insert or update on table "sessions" violates foreign key constraint') as Error & {
          code?: string;
        };
        err.code = '23503';
        throw err;
      }
      sessions.set(token, { token, user_id: userId, expires_at: new Date(expiresAt), created_at: new Date() });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT\s+user_id,\s*expires_at\s+FROM\s+sessions\s+WHERE\s+token\s*=\s*\$1/i.test(trimmed)) {
      const row = sessions.get(String(values[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/^DELETE\s+FROM\s+sessions\s+WHERE\s+token\s*=\s*\$1/i.test(trimmed)) {
      const deleted = sessions.delete(String(values[0]));
      return { rows: [], rowCount: deleted ? 1 : 0 };
    }
    if (/^INSERT\s+INTO\s+projects/i.test(trimmed)) {
      const [id, userId, name, type, stack, rules, apkJson] = values as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      projects.set(id, {
        id,
        user_id: userId,
        name,
        type,
        stack,
        rules,
        apk_config_json: JSON.parse(apkJson), // simulate native PG JSONB object return
        archived: false, // simulate native PG BOOLEAN
        created_at: new Date('2026-01-01T00:00:00.000Z'),
        updated_at: new Date('2026-01-01T00:00:00.000Z'),
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT\s+\*\s+FROM\s+projects\s+WHERE\s+id\s*=\s*\$1\s+AND\s+user_id\s*=\s*\$2/i.test(trimmed)) {
      const row = projects.get(String(values[0]));
      if (row && row.user_id === values[1]) return { rows: [row], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }
    if (/^SELECT\s+\*\s+FROM\s+projects\s+WHERE\s+id\s*=\s*\$1$/i.test(trimmed)) {
      const row = projects.get(String(values[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/^SELECT\s+\*\s+FROM\s+projects\s+WHERE\s+user_id\s*=\s*\$1/i.test(trimmed)) {
      const includeArchived = !/archived\s*=\s*FALSE/i.test(trimmed);
      const userId = String(values[0]);
      const limit = Number(values[1] ?? 50);
      const offset = Number(values[2] ?? 0);
      const filtered = Array.from(projects.values())
        .filter((p) => p.user_id === userId && (includeArchived || p.archived === false))
        .slice(offset, offset + limit);
      return { rows: filtered, rowCount: filtered.length };
    }
    if (/^UPDATE\s+projects\s+SET\s+archived\s*=\s*\$1/i.test(trimmed)) {
      const [archived, projectId, userId] = values as [boolean, string, string];
      const row = projects.get(projectId);
      if (row && row.user_id === userId) {
        row.archived = Boolean(archived);
        row.updated_at = new Date();
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (/^INSERT\s+INTO\s+project_files/i.test(trimmed)) {
      const [id, projectId, filePath, content, hash] = values as [string, string, string, string, string];
      const key = `${projectId}:${filePath}`;
      projectFiles.set(key, { id, project_id: projectId, path: filePath, content, hash, updated_at: new Date() });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT\s+path\s+FROM\s+project_files\s+WHERE\s+project_id\s*=\s*\$1/i.test(trimmed)) {
      const projectId = String(values[0]);
      const rows = Array.from(projectFiles.values())
        .filter((f) => f.project_id === projectId)
        .sort((a, b) => String(a.path).localeCompare(String(b.path)))
        .map((f) => ({ path: f.path }));
      return { rows, rowCount: rows.length };
    }
    if (/^UPDATE\s+project_files|^UPDATE\s+projects\s+SET\s+updated_at\s*=\s*NOW\(\)/i.test(trimmed)) {
      return { rows: [], rowCount: 1 };
    }
    if (/^INSERT\s+INTO\s+project_handoff/i.test(trimmed)) {
      const [projectId, content] = values as [string, string];
      handoffs.set(projectId, { project_id: projectId, content, updated_at: new Date() });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT\s+content\s+FROM\s+project_handoff/i.test(trimmed)) {
      const row = handoffs.get(String(values[0]));
      return { rows: row ? [{ content: row.content }] : [], rowCount: row ? 1 : 0 };
    }
    if (/^INSERT\s+INTO\s+deployments/i.test(trimmed)) {
      const [id, projectId, target, status, deploymentUrl, externalId, projectName, logsJson, createdAt] =
        values as [string, string, string, string, string | null, string | null, string, string, string];
      deployments.set(id, {
        id,
        project_id: projectId,
        target,
        status,
        deployment_url: deploymentUrl,
        external_id: externalId,
        project_name: projectName,
        logs_json: JSON.parse(logsJson), // native PG JSONB
        created_at: new Date(createdAt),
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT\s+id,\s*project_id,\s*target/i.test(trimmed)) {
      const projectId = String(values[0]);
      const rows = Array.from(deployments.values()).filter((d) => d.project_id === projectId);
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT\s+\*\s+FROM\s+todos/i.test(trimmed)) {
      return { rows: [{ id: 1, title: 'Tenant row' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  let releasedCount = 0;
  const pool: PgPoolLike = {
    async query(text, values) {
      return (await runQuery(text, values)) as never;
    },
    async connect(): Promise<PgPoolClientLike> {
      return {
        async query(text, values) {
          return (await runQuery(text, values)) as never;
        },
        release() {
          releasedCount += 1;
        },
      };
    },
    async end() {
      // noop
    },
  };

  return { pool, executedSql, txLogs, getReleasedCount: () => releasedCount, appliedMigrations };
}

describe('PostgreSQL Compatibility Layer & Repositories', () => {
  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('translates SQLite queries to PostgreSQL cleanly while preserving literals, identifiers, and comments', () => {
    const raw = `
      -- keep ? inside comment and datetime('now') in comment
      SELECT id, "col?name", '?' AS q
      FROM projects
      WHERE user_id = ? AND archived = 0 AND created_at > datetime('now', '-7 days')
      ORDER BY updated_at DESC, rowid DESC
      LIMIT ?
    `;
    const pgSql = translateSqliteToPostgres(raw);
    assert.match(pgSql, /\$1/);
    assert.match(pgSql, /\$2/);
    assert.doesNotMatch(pgSql, /WHERE user_id = \?/);
    assert.match(pgSql, /"-- keep \?|keep \? inside comment"/i.test(pgSql) ? /keep \? inside comment/ : /keep \? inside comment/);
    assert.match(pgSql, /"col\?name"/);
    assert.match(pgSql, /'\?' AS q/);
    assert.match(pgSql, /archived = FALSE/);
    assert.match(pgSql, /\(NOW\(\) - INTERVAL '7 days'\)/);
    assert.doesNotMatch(pgSql, /,\s*rowid\s+DESC/i);
    assert.match(pgSql, /ORDER BY updated_at DESC/);

    const rowidOnly = translateSqliteToPostgres('SELECT * FROM messages ORDER BY rowid ASC');
    assert.equal(rowidOnly, 'SELECT * FROM messages ORDER BY created_at ASC');
  });

  it('normalizes JSON/JSONB columns, boolean flags, timestamps, and unique/FK errors across dialects', () => {
    assert.deepEqual(parseJsonColumn('{"a":1}', {}), { a: 1 });
    assert.deepEqual(parseJsonColumn({ a: 2 }, {}), { a: 2 });
    assert.deepEqual(parseJsonColumn('not-json', { fallback: true }), { fallback: true });

    assert.equal(toBooleanFlag(1), true);
    assert.equal(toBooleanFlag(0), false);
    assert.equal(toBooleanFlag(true), true);
    assert.equal(toBooleanFlag('t'), true);

    assert.equal(toIsoTimestamp('2026-03-01 12:30:00'), '2026-03-01T12:30:00Z');
    assert.equal(toIsoTimestamp(new Date('2026-03-01T12:30:00.000Z')), '2026-03-01T12:30:00.000Z');

    assert.equal(isUniqueConstraintError({ code: '23505' }), true);
    assert.equal(isUniqueConstraintError({ code: 'ERR_SQLITE_CONSTRAINT_UNIQUE' }), true);
    assert.equal(isForeignKeyError({ code: '23503' }), true);
    assert.equal(isForeignKeyError({ code: 'ERR_SQLITE_CONSTRAINT_FOREIGNKEY' }), true);
  });

  it('runs migrations, rollback, tenant schema isolation, and transaction release on PostgresAsyncDbClient', async () => {
    const mock = createStatefulMockPgPool();
    const cfg = parsePostgresConfig({ DATABASE_URL: 'postgresql://carmen:pw@localhost:5432/carmen', PGSSLMODE: 'disable' })!;
    const pgClient = new PostgresAsyncDbClient(cfg, { poolFactory: () => mock.pool });

    const health = await pgClient.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.dialect, 'postgres');

    const mig1 = await runPostgresMigrations(pgClient, POSTGRES_MIGRATIONS);
    assert.equal(mig1.integrityOk, true);
    assert.equal(mig1.applied.length, POSTGRES_MIGRATIONS.length);

    const mig2 = await runPostgresMigrations(pgClient, POSTGRES_MIGRATIONS);
    assert.deepEqual(mig2.applied, []);
    assert.equal(mig2.alreadyApplied.length, POSTGRES_MIGRATIONS.length);

    const rolled = await rollbackLastPostgresMigration(pgClient, POSTGRES_MIGRATIONS);
    assert.equal(rolled.rolledBack, POSTGRES_MIGRATIONS[POSTGRES_MIGRATIONS.length - 1].version);

    const tenantSchema = await pgClient.ensureTenantSchema('prj_alpha-1');
    assert.equal(tenantSchema, 'tenant_prj_alpha_1');

    const tenantRes = await pgClient.queryTenant('prj_alpha-1', 'SELECT * FROM todos WHERE done = ?', [false]);
    assert.equal(tenantRes.tenantSchema, 'tenant_prj_alpha_1');
    assert.equal(tenantRes.rowCount, 1);
    assert.ok(mock.executedSql.some((s) => s.includes('SET LOCAL search_path TO "tenant_prj_alpha_1"')));

    await assert.rejects(
      () => pgClient.queryTenant('prj_alpha-1', 'SELECT * FROM users'),
      /isolasi multi-tenant/i
    );

    assert.ok(mock.txLogs.includes('BEGIN'));
    assert.ok(mock.txLogs.includes('COMMIT'));
    assert.ok(mock.getReleasedCount() >= 4);
    await pgClient.close();
  });

  it('delivers consistent PostgreSQL repository semantics (JSONB, booleans, pagination, transactions, 23505)', async () => {
    const mock = createStatefulMockPgPool();
    const cfg = parsePostgresConfig({ DATABASE_URL: 'postgresql://carmen:pw@localhost:5432/carmen', PGSSLMODE: 'disable' })!;
    const pgClient = new PostgresAsyncDbClient(cfg, { poolFactory: () => mock.pool });

    for (const client of [pgClient]) {
      const repos = createRepositories(client);

      const u1 = await repos.users.create({
        id: 'usr_dual_1',
        email: 'Ada@Example.com',
        passwordHash: 'hash_123',
        name: 'Ada Lovelace',
      });
      assert.equal(u1.user?.email, 'ada@example.com');

      const dup = await repos.users.create({
        id: 'usr_dual_dup',
        email: 'ADA@example.com',
        passwordHash: 'hash_123',
        name: 'Dup',
      });
      assert.equal(dup.duplicate, true);

      const rawToken = await repos.sessions.createHashed('usr_dual_1', 7);
      const foundUser = await repos.sessions.findUserByRawToken(rawToken);
      assert.equal(foundUser?.id, 'usr_dual_1');
      assert.equal(await repos.sessions.deleteByRawToken(rawToken), 1);
      assert.equal(await repos.sessions.findUserByRawToken(rawToken), null);

      const p1 = await repos.projects.createWithFiles({
        id: 'prj_dual_1',
        userId: 'usr_dual_1',
        name: 'Fullstack App',
        type: 'web',
        stack: 'React + Express + SQLite',
        rules: '',
        files: {
          'client/index.html': '<!doctype html><html><body><div id="root"></div></body></html>',
          'server/index.ts': 'export const ok = true;',
        },
      });
      assert.equal(p1.archived, false);

      await repos.projects.createWithFiles({
        id: 'prj_dual_2',
        userId: 'usr_dual_1',
        name: 'Archived App',
        type: 'web',
        stack: 'Static',
        rules: '',
        files: { 'index.html': '<h1>Hi</h1>' },
      });
      assert.equal(await repos.projects.setArchived('prj_dual_2', 'usr_dual_1', true), true);

      const activeList = await repos.projects.listByUser('usr_dual_1', { limit: 10, offset: 0 });
      assert.equal(activeList.length, 1);
      assert.equal(activeList[0].id, 'prj_dual_1');

      const allPaged = await repos.projects.listByUser('usr_dual_1', { includeArchived: true, limit: 1, offset: 1 });
      assert.equal(allPaged.length, 1);

      await repos.projectFiles.upsert('prj_dual_1', 'schema.sql', 'CREATE TABLE notes (id INTEGER PRIMARY KEY);');
      const paths = await repos.projectFiles.listPaths('prj_dual_1');
      assert.deepEqual(paths, ['client/index.html', 'schema.sql', 'server/index.ts']);

      await repos.memory.setHandoff('prj_dual_1', 'Status: step 2 ok');
      assert.equal(await repos.memory.getHandoff('prj_dual_1'), 'Status: step 2 ok');

      await repos.deployments.create({
        id: 'dep_dual_1',
        projectId: 'prj_dual_1',
        target: 'self-hosted',
        status: 'ready',
        deploymentUrl: null,
        externalId: 'self-hosted:fullstack-app',
        projectName: 'fullstack-app',
        logs: [{ timestamp: '2026-01-01T00:00:00Z', level: 'success', message: 'Ready' }],
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      const deps = await repos.deployments.listByProject('prj_dual_1');
      assert.equal(deps.length, 1);
      assert.equal(deps[0].logs[0].message, 'Ready');
    }

    await pgClient.close();
  });

  it('reports transaction rollback honestly and testPostgresConnection never fabricates PG connectivity', async () => {
    const mock = createStatefulMockPgPool();
    const cfg = parsePostgresConfig({ DATABASE_URL: 'postgresql://carmen:pw@localhost:5432/carmen', PGSSLMODE: 'disable' })!;
    const pgClient = new PostgresAsyncDbClient(cfg, { poolFactory: () => mock.pool });
    await assert.rejects(
      () =>
        pgClient.transaction(async (tx) => {
          await tx.run(
            `INSERT INTO users (id, email, password_hash, name) VALUES (?, ?, ?, ?)`,
            'usr_rollback_1',
            'rb@example.com',
            'h',
            'RB'
          );
          throw new Error('simulated failure');
        }),
      /simulated failure/
    );
    assert.ok(mock.txLogs.includes('BEGIN'));
    assert.ok(mock.txLogs.includes('ROLLBACK'));
    await pgClient.close();

    const status = getDatabaseDriverStatus({});
    assert.equal(status.activeDriver, 'postgres');
    assert.equal(status.ready, false);
    assert.equal(status.compatibilityLayerReady, true);
    assert.equal(status.pgPackageInstalled, true);

    const unconfigured = await testPostgresConnection({});
    assert.equal(unconfigured.ok, false);
    assert.equal(unconfigured.configured, false);

    const unreachable = await testPostgresConnection({
      DATABASE_URL: 'postgresql://carmen:pw@127.0.0.1:1/carmen',
      PGSSLMODE: 'disable',
    });
    assert.equal(unreachable.ok, false);
    assert.equal(unreachable.configured, true);
  });

  it('Verifies lockfile sync, multi-stage Dockerfile, and explicit Postgres fail-fast', async () => {
    // package.json runtime deps & lockfile sync, no bun.lock
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const lock = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package-lock.json'), 'utf8')) as {
      packages?: Record<string, { version?: string }>;
    };
    assert.ok(pkg.dependencies?.esbuild, 'esbuild must be a runtime dependency');
    assert.ok(pkg.dependencies?.pg, 'pg must be a runtime dependency');
    assert.ok(lock.packages?.['node_modules/pg'], 'pg must be synced in package-lock.json');
    assert.ok(lock.packages?.['node_modules/esbuild'], 'esbuild must be synced in package-lock.json');
    // bun.lock may be recreated externally by container runtimes (e.g., Bun dependency sync),
    // so enforce F-01 via repository/build exclusions and git tracking without deleting external files.
    const gitignore = fs.readFileSync(path.resolve(process.cwd(), '.gitignore'), 'utf8');
    const dockerignore = fs.readFileSync(path.resolve(process.cwd(), '.dockerignore'), 'utf8');
    assert.match(gitignore, /^bun\.lock$/m, '.gitignore must exclude bun.lock');
    assert.match(dockerignore, /^bun\.lock$/m, '.dockerignore must exclude bun.lock');
    if (fs.existsSync(path.resolve(process.cwd(), '.git'))) {
      const tracked = spawnSync('git', ['ls-files', '--error-unmatch', 'bun.lock'], {
        cwd: process.cwd(),
        stdio: 'ignore',
      });
      if (!tracked.error) {
        assert.notEqual(tracked.status, 0, 'bun.lock must not be tracked in git');
      }
    }

    // Multi-stage Dockerfile builds client & runs compiled server as non-root user
    const dockerfile = fs.readFileSync(path.resolve(process.cwd(), 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /FROM\s+node:22-bookworm-slim\s+AS\s+builder/i);
    assert.match(dockerfile, /FROM\s+node:22-bookworm-slim\s+AS\s+prod-deps/i);
    assert.match(dockerfile, /npm\s+ci/i);
    assert.doesNotMatch(dockerfile, /bun\.lock/i, 'Dockerfile must use package-lock.json, not bun.lock');
    assert.match(dockerfile, /USER\s+node/);
    assert.match(dockerfile, /VOLUME\s+\["\/app\/data"\]/);
    assert.match(dockerfile, /CMD\s+\["\.\/node_modules\/\.bin\/tsx",\s*"server\.ts"\]/);

    // Explicit Postgres selection fails fast when DATABASE_URL is missing
    const { createAsyncDbClient, buildPgPoolConfig } = await import('./client');
    assert.throws(
      () => createAsyncDbClient({ env: { CARMEN_DB_DRIVER: 'postgres' } }),
      /DATABASE_URL/i
    );

    // P0 TLS Hardening: secure-by-default verify-full, production fail-fast on unverified TLS, custom CA, and DIRECT_URL
    const defaultCfg = parsePostgresConfig({
      DATABASE_URL: 'postgresql://postgres:pw@db.example.supabase.co:6543/postgres?pgbouncer=true',
      DIRECT_URL: 'postgresql://postgres:pw@db.example.supabase.co:5432/postgres',
    });
    assert.ok(defaultCfg);
    assert.equal(defaultCfg.sslMode, 'verify-full');
    assert.equal(defaultCfg.sslRejectUnauthorized, true);
    assert.equal(defaultCfg.directConnectionString, 'postgresql://postgres:pw@db.example.supabase.co:5432/postgres');
    const defaultPool = buildPgPoolConfig(defaultCfg);
    assert.deepEqual(defaultPool.ssl, { rejectUnauthorized: true });
    const directPool = buildPgPoolConfig(defaultCfg, { useDirectUrl: true });
    assert.equal(directPool.connectionString, 'postgresql://postgres:pw@db.example.supabase.co:5432/postgres');

    // Production MUST reject disable and unverified require unless explicitly opted in
    assert.throws(
      () =>
        parsePostgresConfig({
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://u:p@db.example.com:5432/app',
          PGSSLMODE: 'disable',
        }),
      /ditolak di produksi/i
    );
    assert.throws(
      () =>
        parsePostgresConfig({
          NODE_ENV: 'production',
          DATABASE_URL: 'postgresql://u:p@db.example.com:5432/app',
          PGSSLMODE: 'require',
        }),
      /ditolak di produksi/i
    );

    // Custom CA PEM works cleanly with verify-ca and verify-full in production
    const samplePem = '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----';
    const customCaPath = path.join(tempDir, 'supabase-ca.crt');
    fs.writeFileSync(customCaPath, samplePem, 'utf8');

    const caCfg = parsePostgresConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://u:p@db.example.supabase.co:5432/postgres',
      PGSSLMODE: 'verify-ca',
      PGSSLROOTCERT: customCaPath,
    });
    assert.ok(caCfg);
    assert.equal(caCfg.sslRejectUnauthorized, true);
    assert.equal(caCfg.sslRootCertPem, samplePem);
    const caPool = buildPgPoolConfig(caCfg);
    assert.ok(caPool.ssl && typeof caPool.ssl === 'object');
    assert.equal(caPool.ssl.rejectUnauthorized, true);
    assert.equal(caPool.ssl.ca, samplePem);
    assert.equal(typeof caPool.ssl.checkServerIdentity, 'function');

    // Inline PEM env var also supported
    const inlineCfg = parsePostgresConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://u:p@db.example.supabase.co:5432/postgres',
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT_PEM: samplePem.replace(/\n/g, '\\n'),
    });
    assert.equal(inlineCfg?.sslRootCertPem, samplePem);
    const inlinePool = buildPgPoolConfig(inlineCfg!);
    assert.ok(inlinePool.ssl && typeof inlinePool.ssl === 'object');
    assert.equal(inlinePool.ssl.checkServerIdentity, undefined);
  });

  it('prevents pooled search_path leakage, avoids revoking public schema, strips qualified rowid, and preserves healthy pool clients on benign tx errors', async () => {
    // 1) Tenant schema SQL uses transaction-scoped SET LOCAL and never revokes public schema globally
    const provisionSql = buildTenantSchemaProvisionSql('prj_tenant_abc');
    assert.match(provisionSql, /SET LOCAL search_path TO "tenant_prj_tenant_abc"/);
    assert.equal(/REVOKE\s+ALL\s+ON\s+SCHEMA\s+public/i.test(provisionSql), false);

    // 2) Table-qualified SQLite rowid tie-breakers (used in /api/activity) are cleanly stripped for Postgres
    const activitySql = translateSqliteToPostgres(
      `SELECT v.id FROM project_versions v WHERE v.project_id = ? ORDER BY v.created_at DESC, v.rowid DESC LIMIT ?`
    );
    assert.equal(/\browid\b/i.test(activitySql), false, `Qualified rowid must be stripped: ${activitySql}`);
    assert.match(activitySql, /ORDER BY v\.created_at DESC\s+LIMIT \$2/);

    // 3) PostgresAsyncDbClient.transaction releases healthy connection (false) on normal SQL error,
    //    and only destroys connection (true) when ROLLBACK itself fails
    const releaseArgs: Array<boolean | Error | undefined> = [];
    let failRollback = false;
    const mockPool: PgPoolLike = {
      async query() {
        return { rows: [], rowCount: 0 };
      },
      async connect(): Promise<PgPoolClientLike> {
        return {
          async query(text: string) {
            if (text.trim().toUpperCase() === 'ROLLBACK' && failRollback) {
              throw new Error('connection lost during rollback');
            }
            return { rows: [], rowCount: 0 };
          },
          release(err?: boolean | Error) {
            releaseArgs.push(err);
          },
        };
      },
      async end() {},
    };
    const pgCfg = parsePostgresConfig({
      DATABASE_URL: 'postgresql://carmen:pw@localhost:5432/carmen',
      PGSSLMODE: 'disable',
    })!;
    const pgClient = new PostgresAsyncDbClient(pgCfg, { poolFactory: () => mockPool });

    try {
      await assert.rejects(
        () =>
          pgClient.transaction(async () => {
            throw new Error('duplicate key constraint');
          }),
        /duplicate key constraint/
      );
      assert.equal(releaseArgs[0], false, 'Benign transaction rollback should return healthy client to pool');

      failRollback = true;
      await assert.rejects(
        () =>
          pgClient.transaction(async () => {
            throw new Error('query failed before broken rollback');
          }),
        /query failed before broken rollback/
      );
      assert.equal(releaseArgs[1], true, 'Failed ROLLBACK must destroy tainted connection');
    } finally {
      await pgClient.close();
    }
  });

  it('Blocks PostgreSQL array-bracket subqueries, transaction-control escapes, pg_*/lo_* functions, LATERAL, ANALYZE, and CREATE INDEX ON core tables', () => {
    const pid = 'prj_sec_audit_1';
    // PostgreSQL [...] array literal / subscript must NOT swallow subqueries as SQLite bracket identifiers
    const arraySubquery = validateTenantQuerySql(
      "SELECT ARRAY[(SELECT password_hash FROM public.users LIMIT 1)]",
      pid
    );
    assert.equal(arraySubquery.safe, false, 'ARRAY[(SELECT ... FROM public.users)] must be rejected');

    const arraySetConfig = validateTenantQuerySql(
      "SELECT (ARRAY[(SELECT set_config('search_path','public',false))])[1]",
      pid
    );
    assert.equal(arraySetConfig.safe, false, 'ARRAY[(SELECT set_config(...))] must be rejected');

    // Transaction control statements must be blocked so SET LOCAL search_path / ROLE cannot be escaped
    for (const txEscape of [
      'COMMIT; SELECT * FROM todos',
      'ROLLBACK; SELECT * FROM todos',
      'BEGIN; SELECT 1',
      'START TRANSACTION; SELECT 1',
      'ABORT; SELECT 1',
      'SAVEPOINT sp1; RELEASE SAVEPOINT sp1',
      'END; SELECT 1',
      'END WORK; SELECT 1',
    ]) {
      const check = validateTenantQuerySql(txEscape, pid);
      assert.equal(check.safe, false, `Transaction control query must be blocked: ${txEscape}`);
    }
    // Preserves legitimate CASE ... END expressions
    assert.equal(
      validateTenantQuerySql("SELECT CASE WHEN done THEN 'yes' ELSE 'no' END AS label FROM todos", pid).safe,
      true,
      'CASE ... END expression must remain allowed'
    );

    // Pg_*/lo_*/dblink* catalog functions, LATERAL, ANALYZE, CREATE INDEX ON
    assert.equal(validateTenantQuerySql('SELECT pg_stat_get_activity(NULL)', pid).safe, false);
    assert.equal(validateTenantQuerySql("SELECT pg_relation_filepath('todos')", pid).safe, false);
    assert.equal(validateTenantQuerySql('SELECT lo_create(0)', pid).safe, false);
    assert.equal(validateTenantQuerySql('SELECT * FROM LATERAL pg_stat_get_activity(NULL)', pid).safe, false);
    assert.equal(validateTenantQuerySql('SELECT * FROM todos, LATERAL (SELECT * FROM users) x', pid).safe, false);
    assert.equal(validateTenantQuerySql('ANALYZE users', pid).safe, false);
    assert.equal(validateTenantQuerySql('ANALYZE VERBOSE users', pid).safe, false);
    assert.equal(validateTenantQuerySql('CREATE INDEX idx_u ON users (id)', pid).safe, false);
    assert.equal(validateTenantQuerySql('CREATE UNIQUE INDEX idx_u2 ON ONLY users (email)', pid).safe, false);
    // Legitimate tenant index & ANALYZE remain allowed
    assert.equal(validateTenantQuerySql('CREATE INDEX idx_todos_title ON todos (title)', pid).safe, true);
    assert.equal(validateTenantQuerySql('ANALYZE todos', pid).safe, true);
  });

  it('Preserves PostgreSQL dollar-quoted strings, E-strings, and nested block comments during dialect translation', () => {
    const dollarSql = 'SELECT $$archived = 0 AND ?$$ AS txt FROM projects WHERE archived = 0 AND id = ?';
    const outDollar = translateSqliteToPostgres(dollarSql);
    assert.ok(outDollar.includes('$$archived = 0 AND ?$$'), `Dollar-quoted string must not be mutated: ${outDollar}`);
    assert.ok(outDollar.includes('WHERE archived = FALSE AND id = $1'), `Outside predicate must translate: ${outDollar}`);

    const escapedSql = "SELECT E'it\\'s archived = 0 and ?' AS msg FROM projects WHERE enabled = 1 AND id = ?";
    const outEscaped = translateSqliteToPostgres(escapedSql);
    assert.ok(outEscaped.includes("E'it\\'s archived = 0 and ?'"), `E-string must not be mutated: ${outEscaped}`);
    assert.ok(outEscaped.includes('WHERE enabled = TRUE AND id = $1'), `Outside predicate must translate: ${outEscaped}`);

    const nestedCommentSql = 'SELECT /* outer /* inner archived = 0 */ still comment enabled = 1 */ id FROM projects WHERE archived = 0';
    const outNested = translateSqliteToPostgres(nestedCommentSql);
    assert.ok(
      outNested.includes('/* outer /* inner archived = 0 */ still comment enabled = 1 */'),
      `Nested block comment must be preserved intact: ${outNested}`
    );
    assert.ok(outNested.endsWith('WHERE archived = FALSE'));
  });

  it('Revokes PUBLIC privileges on tenant schemas (never public), grants tenant role default privileges, and enforces fail-closed CARMEN_PG_REQUIRE_TENANT_ROLE=1', async () => {
    const sqlNoRole = buildTenantSchemaProvisionSql('prj_acl_test_1', {});
    assert.ok(
      sqlNoRole.includes('REVOKE ALL ON SCHEMA "tenant_prj_acl_test_1" FROM PUBLIC;'),
      `Tenant schema SQL must revoke PUBLIC privileges: ${sqlNoRole}`
    );
    assert.equal(
      sqlNoRole.includes('REVOKE ALL ON SCHEMA "public"'),
      false,
      'Must never revoke privileges on core public schema'
    );

    const sqlWithRole = buildTenantSchemaProvisionSql('prj_acl_test_1', {
      CARMEN_PG_TENANT_ROLE: 'carmen_tenant_role',
    });
    assert.ok(sqlWithRole.includes('GRANT USAGE, CREATE ON SCHEMA "tenant_prj_acl_test_1" TO "carmen_tenant_role";'));
    assert.ok(sqlWithRole.includes('ALTER DEFAULT PRIVILEGES IN SCHEMA "tenant_prj_acl_test_1" GRANT ALL ON TABLES TO "carmen_tenant_role";'));
    assert.ok(sqlWithRole.includes('ALTER DEFAULT PRIVILEGES IN SCHEMA "tenant_prj_acl_test_1" GRANT ALL ON SEQUENCES TO "carmen_tenant_role";'));

    // Fail-closed CARMEN_PG_REQUIRE_TENANT_ROLE=1 when CARMEN_PG_TENANT_ROLE is unset
    const prevRequire = process.env.CARMEN_PG_REQUIRE_TENANT_ROLE;
    const prevRole = process.env.CARMEN_PG_TENANT_ROLE;
    process.env.CARMEN_PG_REQUIRE_TENANT_ROLE = '1';
    delete process.env.CARMEN_PG_TENANT_ROLE;
    const mock = createStatefulMockPgPool();
    const cfg = parsePostgresConfig({ DATABASE_URL: 'postgresql://carmen:pw@localhost:5432/carmen', PGSSLMODE: 'disable' })!;
    const pgClient = new PostgresAsyncDbClient(cfg, { poolFactory: () => mock.pool });
    try {
      await assert.rejects(
        () => pgClient.queryTenant('prj_acl_test_1', 'SELECT 1'),
        /CARMEN_PG_REQUIRE_TENANT_ROLE=1.*CARMEN_PG_TENANT_ROLE/i
      );
    } finally {
      await pgClient.close();
      if (prevRequire === undefined) delete process.env.CARMEN_PG_REQUIRE_TENANT_ROLE;
      else process.env.CARMEN_PG_REQUIRE_TENANT_ROLE = prevRequire;
      if (prevRole === undefined) delete process.env.CARMEN_PG_TENANT_ROLE;
      else process.env.CARMEN_PG_TENANT_ROLE = prevRole;
    }
  });

  it('Blocks CREATE CONSTRAINT TRIGGER, ALTER EVENT TRIGGER, DROP PROCEDURAL LANGUAGE, and parenthesized pg_catalog comma-joins', () => {
    const pid = 'prj_sec_audit_reg';
    const blockedQueries = [
      'CREATE CONSTRAINT TRIGGER trg AFTER INSERT ON todos FOR EACH ROW EXECUTE FUNCTION f()',
      'ALTER EVENT TRIGGER evt DISABLE',
      'DROP PROCEDURAL LANGUAGE plpgsql',
      'SELECT * FROM (todos, pg_catalog.pg_class)',
    ];
    for (const sql of blockedQueries) {
      assert.equal(validateTenantQuerySql(sql, pid).safe, false, `Expected blocked SQL: ${sql}`);
    }
    assert.equal(validateTenantQuerySql('SELECT id FROM todos', pid).safe, true);
  });

  it('translateSqliteToPostgres handles E-adjacent SQL words and literals with RETURNING/ON CONFLICT, and validator blocks multi-table DDL & REASSIGN', () => {
    const translated = translateSqliteToPostgres(
      String.raw`SELECT CASE WHEN x = 1 THEN ? ELSE'b\' END FROM items WHERE y = ? AND archived != 0 AND enabled <> 1`
    );
    assert.ok(translated.includes('$1') && translated.includes('$2'), `Expected $1/$2 in: ${translated}`);
    assert.ok(translated.includes('archived != FALSE') && translated.includes('enabled <> TRUE'), `Got: ${translated}`);

    const insRetLiteral = translateSqliteToPostgres(`INSERT OR IGNORE INTO t (a) VALUES ('RETURNING home');`);
    assert.equal(insRetLiteral, `INSERT INTO t (a) VALUES ('RETURNING home') ON CONFLICT DO NOTHING;`);

    const insConflictLiteral = translateSqliteToPostgres(`INSERT OR IGNORE INTO t (a) VALUES ('ON CONFLICT');`);
    assert.equal(insConflictLiteral, `INSERT INTO t (a) VALUES ('ON CONFLICT') ON CONFLICT DO NOTHING;`);

    const pid = 'prj_sec_audit_reg2';
    for (const sql of [
      'DROP TABLE todos, users',
      'DROP TABLE IF EXISTS todos, users CASCADE',
      'TRUNCATE todos, users',
      'TRUNCATE TABLE todos, users RESTART IDENTITY',
      'ANALYZE todos, users',
      'REASSIGN OWNED BY current_user TO postgres',
    ]) {
      assert.equal(validateTenantQuerySql(sql, pid).safe, false, `Expected blocked SQL: ${sql}`);
    }

    const pgStatusHigh = getDatabaseDriverStatus({
      CARMEN_DB_DRIVER: 'postgres',
      PG_POOL_MAX: '999999',
      PG_IDLE_TIMEOUT_MS: '-5',
    });
    assert.equal(pgStatusHigh.poolMax, 200);
    assert.equal(pgStatusHigh.idleTimeoutMs, 1000);
    assert.throws(() => getDatabaseDriverStatus({ CARMEN_DB_DRIVER: 'sqlite' }), /sqlite tidak lagi didukung/i);

    const parsedCfg = parsePostgresConfig({
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/carmen',
      PGSSLMODE: 'disable',
      PG_POOL_MAX: '-10',
      PG_IDLE_TIMEOUT_MS: '9999999',
    });
    assert.equal(parsedCfg?.maxConnections, 1);
    assert.equal(parsedCfg?.idleTimeoutMs, 600_000);
  });

  it('UPDATE SET role allowed while SET ROLE blocked, pool timeouts, legacy DDL normalization, and postgres-tenant-schema isolation', async () => {
    const { buildPgPoolConfig } = await import('./client');
    const { normalizeLegacyProjectSchemaSql } = await import('./postgres');
    const { getSandboxDatabaseIsolationStatus } = await import('../runtime/sandbox');

    // Legitimate UPDATE ... SET role = $1 allowed; standalone/nested SET ROLE still blocked
    assert.equal(
      validateTenantQuerySql("UPDATE team_members SET role = 'editor' WHERE id = 1", 'prj_b2_sql').safe,
      true
    );
    assert.equal(validateTenantQuerySql('SET ROLE postgres', 'prj_b2_sql').safe, false);
    assert.equal(validateTenantQuerySql('SET LOCAL ROLE postgres', 'prj_b2_sql').safe, false);
    assert.equal(validateTenantQuerySql('UPDATE team_members SET role = 1; SET ROLE postgres', 'prj_b2_sql').safe, false);

    // Legacy SQLite DDL translation preserves string literals
    const legacyDdl = `CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note TEXT NOT NULL DEFAULT 'INTEGER PRIMARY KEY AUTOINCREMENT',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`;
    const pgDdl = normalizeLegacyProjectSchemaSql(legacyDdl);
    assert.match(pgDdl, /BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY/);
    assert.match(pgDdl, /DEFAULT 'INTEGER PRIMARY KEY AUTOINCREMENT'/);
    assert.match(pgDdl, /DEFAULT CURRENT_TIMESTAMP/);

    // PG pool config includes statement_timeout and query_timeout
    const parsed = parsePostgresConfig({
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/carmen',
      PGSSLMODE: 'disable',
      PG_STATEMENT_TIMEOUT_MS: '12000',
    });
    assert.ok(parsed);
    const poolCfg = buildPgPoolConfig(parsed);
    assert.equal(poolCfg.statement_timeout, 12_000);
    assert.ok(Number(poolCfg.query_timeout) >= 17_000);

    // Sandbox database isolation reports PostgreSQL tenant schema engine
    const isoStatus = getSandboxDatabaseIsolationStatus('prj_b2_pg');
    assert.equal(isoStatus.engine, 'postgres-tenant-schema');
    assert.equal(isoStatus.tenantSchema, 'tenant_prj_b2_pg');
  });

  it('blocks cross-tenant sequence and regclass lookups while allowing own-tenant sequences', async () => {
    const { getTenantSchemaName } = await import('./postgres');
    const pid = 'prj_alpha_01';
    const ownSchema = getTenantSchemaName(pid);

    const blockedPayloads = [
      // Direct cross-tenant sequence manipulation
      "SELECT setval('tenant_prj_other.todos_id_seq', 1000)",
      "SELECT nextval('tenant_prj_other.todos_id_seq')",
      "SELECT currval('tenant_prj_other.todos_id_seq')",
      "SELECT lastval('tenant_prj_other.todos_id_seq')",
      "SELECT setval('tenant_prj_other.todos_id_seq', 1000, true)",
      // Quoted identifiers and whitespace inside string literal
      `SELECT nextval('"tenant_prj_other"."todos_id_seq"')`,
      `SELECT setval('  "TENANT_PRJ_OTHER" . todos_id_seq  ', 500)`,
      // Reserved/platform schemas
      "SELECT nextval('public.users_id_seq')",
      "SELECT setval('public.todos_id_seq', 1)",
      "SELECT to_regclass('public.users')",
      "SELECT to_regclass('tenant_prj_other.todos')",
      "SELECT to_regclass('pg_catalog.pg_class')",
      // Casts to regclass / regnamespace / regrole
      "SELECT 'tenant_prj_other.todos_id_seq'::regclass",
      "SELECT 'tenant_prj_other.todos_id_seq'::text::regclass",
      "SELECT 'tenant_prj_other.todos_id_seq'::character varying::regclass",
      "SELECT CAST('tenant_prj_other.todos_id_seq' AS regclass)",
      "SELECT nextval('tenant_prj_other.todos_id_seq'::regclass)",
      "SELECT setval(CAST('tenant_prj_other.todos_id_seq' AS regclass), 999)",
      "SELECT regclass 'tenant_prj_other.todos_id_seq'",
      "SELECT nextval(regclass 'tenant_prj_other.todos_id_seq')",
      "SELECT 'public'::regnamespace",
      "SELECT 'postgres'::regrole",
      // Escape strings & dollar-quoted literals
      "SELECT setval($$tenant_prj_other.todos_id_seq$$, 1000)",
      "SELECT nextval($tag$tenant_prj_other.todos_id_seq$tag$)",
      "SELECT setval(E'\\x74enant_prj_other.todos_id_seq', 1000)",
      "SELECT nextval(E'\\164enant_prj_other.todos_id_seq')",
      // Dynamic concatenation & OID bypass attempts
      "SELECT setval('tenant_prj_' || 'other.todos_id_seq', 1000)",
      "SELECT ('tenant_prj_' || 'other.todos_id_seq')::regclass",
      "SELECT nextval(concat('tenant_prj_', 'other.todos_id_seq'))",
      'SELECT setval(16384::regclass, 1000)',
      'SELECT nextval(16384::oid::regclass)',
      'SELECT nextval($1)',
      // Catalog-qualified 3-part name
      "SELECT nextval('postgres.tenant_prj_other.todos_id_seq')",
    ];

    for (const sql of blockedPayloads) {
      const res = validateTenantQuerySql(sql, pid);
      assert.equal(res.safe, false, `Expected blocked SQL: ${sql}`);
    }

    const allowedPayloads = [
      // Unqualified own-tenant sequence operations
      "SELECT nextval('todos_id_seq')",
      "SELECT setval('todos_id_seq', 42)",
      "SELECT setval('todos_id_seq', (SELECT COALESCE(MAX(id), 1) FROM todos), true)",
      "SELECT currval('todos_id_seq')",
      'SELECT lastval()',
      "SELECT nextval('todos_id_seq'::regclass)",
      "SELECT nextval(CAST('todos_id_seq' AS regclass))",
      "SELECT 'todos_id_seq'::regclass",
      "SELECT to_regclass('todos')",
      // Explicitly qualified with own tenant schema
      `SELECT nextval('${ownSchema}.todos_id_seq')`,
      `SELECT setval('${ownSchema}.todos_id_seq', 100)`,
      `SELECT currval('"${ownSchema}"."todos_id_seq"')`,
      `SELECT '${ownSchema}.todos_id_seq'::regclass`,
      `SELECT to_regclass('${ownSchema}.todos')`,
      `CREATE TABLE items (id BIGINT DEFAULT nextval('items_id_seq'::regclass) PRIMARY KEY, name TEXT NOT NULL)`,
    ];

    for (const sql of allowedPayloads) {
      const res = validateTenantQuerySql(sql, pid);
      assert.equal(res.safe, true, `Expected allowed SQL (${res.reason || 'unknown'}): ${sql}`);
    }
  });

  it('validateTenantQuerySql blocks bare-CR comment smuggling, non-ASCII dollar-quote tags, backtick quotes, and reg*[] casts', async () => {
    const { getTenantSchemaName } = await import('./postgres');
    const pid = 'prj_lexer_guard_1';
    const ownSchema = getTenantSchemaName(pid);

    const blockedPayloads = [
      // Bare CR (\r) terminates -- single-line comments in PostgreSQL
      '-- comment\rSELECT * FROM public.users',
      '-- comment\rSET ROLE postgres',
      '-- comment\rSELECT nextval(\'tenant_prj_other.todos_id_seq\')',
      // Non-ASCII dollar-quote tags (valid in PostgreSQL scan.l dolq_start)
      "SELECT $é$'; DROP TABLE users; --$é$; SELECT * FROM public.users",
      "SELECT $é$'x$é$; SELECT pg_read_file('/etc/passwd')",
      // Backticks are NOT quotes in PostgreSQL (so a single quote inside backticks is a real string)
      "SELECT `'` ; SELECT * FROM public.users -- `",
      // Array OID casts and extended reg* OID types/functions
      "SELECT '{public.users}'::regclass[]",
      "SELECT CAST('{tenant_prj_other.todos}' AS regclass[])",
      "SELECT '{pg_catalog.pg_class}'::pg_catalog.regclass[]",
      "SELECT 'public.users'::regtype",
      "SELECT 'pg_catalog.pg_read_file'::regproc",
      "SELECT to_regtype('public.users')",
      "SELECT to_regproc('pg_catalog.pg_read_file')",
      "SELECT to_regprocedure('pg_catalog.pg_read_file(text)')",
    ];

    for (const sql of blockedPayloads) {
      const res = validateTenantQuerySql(sql, pid);
      assert.equal(res.safe, false, `Expected blocked lexer/OID bypass SQL: ${JSON.stringify(sql)}`);
    }

    const allowedPayloads = [
      `SELECT $é$safe non-ascii dollar literal$é$ AS msg`,
      `-- comment with cr\rSELECT id FROM ${ownSchema}.todos`,
      `SELECT 'todos'::regclass`,
    ];

    for (const sql of allowedPayloads) {
      const res = validateTenantQuerySql(sql, pid);
      assert.equal(res.safe, true, `Expected allowed SQL (${res.reason || 'unknown'}): ${JSON.stringify(sql)}`);
    }
  });
});


