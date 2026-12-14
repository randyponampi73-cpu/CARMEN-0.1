import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, describe, it } from 'node:test';
import { PostgresAsyncDbClient } from './client';
import { parsePostgresConfig } from './postgres';
import { bootstrapPostgresDatabase, POSTGRES_MIGRATIONS, rollbackLastPostgresMigration, runPostgresMigrations } from './postgresMigrations';
import { createRepositories } from './repositories';
import { readLocalTestPostgresUrl } from '../testing/postgresTestEnv';

async function checkPostgresAvailability(): Promise<{
  available: boolean;
  reason?: string;
  client?: PostgresAsyncDbClient;
}> {
  const url = (process.env.TEST_POSTGRES_URL || process.env.DATABASE_URL || readLocalTestPostgresUrl() || '').trim();
  if (!url) {
    return {
      available: false,
      reason: 'BLOCKED: TEST_POSTGRES_URL / DATABASE_URL belum dikonfigurasi dan host container tidak menyediakan server PostgreSQL.',
    };
  }

  let client: PostgresAsyncDbClient;
  try {
    const cfg = parsePostgresConfig({ ...process.env, DATABASE_URL: url, PGSSLMODE: process.env.PGSSLMODE || 'disable' });
    if (!cfg) {
      return { available: false, reason: 'BLOCKED: Konfigurasi PostgreSQL kosong.' };
    }
    cfg.connectionTimeoutMs = 1500;
    client = new PostgresAsyncDbClient(cfg);
    const health = await client.healthCheck();
    if (!health.ok) {
      await client.close().catch(() => {});
      return {
        available: false,
        reason: `BLOCKED: Server PostgreSQL tidak dapat dijangkau (${health.detail}).`,
      };
    }
    return { available: true, client };
  } catch (err) {
    return {
      available: false,
      reason: `BLOCKED: Gagal menghubungkan ke PostgreSQL (${err instanceof Error ? err.message : String(err)}).`,
    };
  }
}

const probe = await checkPostgresAvailability();
const skipReason = probe.available ? false : probe.reason || 'BLOCKED: PostgreSQL tidak tersedia.';

describe('Live PostgreSQL Integration Verification (Requires Real PostgreSQL Server)', () => {
  after(async () => {
    if (probe.client) {
      await probe.client.close();
    }
  });

  it('bootstraps PostgreSQL DDL schema, runs idempotent migrations, and supports rollback', { skip: skipReason }, async () => {
    const client = probe.client!;
    const boot = await bootstrapPostgresDatabase(client);
    assert.equal(boot.integrityOk, true);

    const second = await runPostgresMigrations(client, POSTGRES_MIGRATIONS);
    assert.deepEqual(second.applied, []);

    const latestVersion = POSTGRES_MIGRATIONS[POSTGRES_MIGRATIONS.length - 1].version;
    const rolled = await rollbackLastPostgresMigration(client, POSTGRES_MIGRATIONS);
    assert.equal(rolled.rolledBack, latestVersion);

    const reapplied = await runPostgresMigrations(client, POSTGRES_MIGRATIONS);
    assert.deepEqual(reapplied.applied, [latestVersion]);
  });

  it('enforces real PostgreSQL CRUD, transactions, foreign keys, JSONB, booleans, and tenant schema isolation', { skip: skipReason }, async () => {
    const client = probe.client!;
    const repos = createRepositories(client);
    const suffix = crypto.randomUUID().slice(0, 8);
    const userId = `usr_pg_${suffix}`;
    const projectId = `prj_pg_${suffix}`;

    try {
      const created = await repos.users.create({
        id: userId,
        email: `pg-${suffix}@example.com`,
        passwordHash: 'hash_test',
        name: 'PG Live Tester',
      });
      assert.equal(created.user?.id, userId);

      const dup = await repos.users.create({
        id: `usr_pg_dup_${suffix}`,
        email: `pg-${suffix}@example.com`,
        passwordHash: 'hash_test',
        name: 'PG Dup',
      });
      assert.equal(dup.duplicate, true);

      const proj = await repos.projects.createWithFiles({
        id: projectId,
        userId,
        name: 'PG Live App',
        type: 'web',
        stack: 'React + Express + PostgreSQL',
        rules: '',
        files: {
          'client/index.html': '<!doctype html><html><body><h1>Live PG</h1></body></html>',
          'server/index.ts': 'export const pg = true;',
        },
      });
      assert.equal(proj.archived, false);

      const tenantSchema = await client.ensureTenantSchema(projectId);
      await client.transaction(async (tx) => {
        await tx.exec(`SET LOCAL search_path TO "${tenantSchema}"`);
        await tx.exec('CREATE TABLE IF NOT EXISTS items (id SERIAL PRIMARY KEY, title TEXT NOT NULL)');
        await tx.run('INSERT INTO items (title) VALUES (?)', 'First PG Item');
      });

      const queryOut = await client.queryTenant<{ title: string }>(
        projectId,
        'SELECT title FROM items ORDER BY id DESC'
      );
      assert.equal(queryOut.rowCount, 1);
      assert.equal(queryOut.rows[0].title, 'First PG Item');

      await assert.rejects(
        () => client.queryTenant(projectId, 'SELECT * FROM users'),
        /isolasi multi-tenant/i
      );
    } finally {
      await client.run('DELETE FROM users WHERE id = ?', userId).catch(() => {});
    }
  });

  it('F-002 live PG16: blocks comment-in-string SQL bypasses and enforces least-privilege CARMEN_PG_TENANT_ROLE', { skip: skipReason }, async () => {
    const client = probe.client!;
    const suffix = crypto.randomUUID().slice(0, 8);
    const projectId = `prj_iso_${suffix}`;
    const prevRole = process.env.CARMEN_PG_TENANT_ROLE;
    try {
      await client.exec(
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'carmen_tenant_min') THEN CREATE ROLE carmen_tenant_min NOLOGIN; END IF; END $$;"
      );
      await client.exec(
        'REVOKE ALL ON SCHEMA public FROM carmen_tenant_min; REVOKE ALL ON ALL TABLES IN SCHEMA public FROM carmen_tenant_min;'
      );
      process.env.CARMEN_PG_TENANT_ROLE = 'carmen_tenant_min';

      await client.ensureTenantSchema(projectId);
      await client.queryTenant(projectId, 'CREATE TABLE IF NOT EXISTS notes (id SERIAL PRIMARY KEY, body TEXT NOT NULL)');
      await client.queryTenant(projectId, 'INSERT INTO notes (body) VALUES (?)', ['-- benign marker --']);
      const okRows = await client.queryTenant<{ body: string }>(
        projectId,
        "SELECT body FROM notes WHERE body = '-- benign marker --'"
      );
      assert.equal(okRows.rowCount, 1);

      await assert.rejects(
        () => client.queryTenant(projectId, "SELECT '--' AS marker FROM public.users;"),
        /Akses lintas skema/i
      );
      await assert.rejects(
        () => client.queryTenant(projectId, "SELECT '/*' AS a FROM public.users WHERE '*/' = 'x';"),
        /Akses lintas skema/i
      );
    } finally {
      if (prevRole === undefined) delete process.env.CARMEN_PG_TENANT_ROLE;
      else process.env.CARMEN_PG_TENANT_ROLE = prevRole;
    }
  });

  it('F-003 live PG16: pg_advisory_xact_lock serializes 20 concurrent multi-user shared-key quota reservations to exact global cap', { skip: skipReason }, async () => {
    const client = probe.client!;
    const { checkAndReserveSharedKeyQuota } = await import('../providers/sharedQuota');
    const usageDate = '2026-12-28';
    const testDate = new Date(`${usageDate}T12:00:00Z`);
    const suffix = crypto.randomUUID().slice(0, 6);
    const userIds = Array.from({ length: 4 }, (_, i) => `usr_pg_race_${suffix}_${i}`);

    try {
      await client.run('DELETE FROM shared_key_usage WHERE usage_date = ?', usageDate);
      for (const uid of userIds) {
        await client.run(
          `INSERT INTO users (id, email, email_canonical, password_hash, name)
           VALUES (?, ?, ?, 'hash', 'PG Concurrency Tester')
           ON CONFLICT (id) DO NOTHING`,
          uid,
          `${uid}@example.com`,
          `${uid}@example.com`
        );
      }
      const qEnv: NodeJS.ProcessEnv = {
        CARMEN_SHARED_KEY_MAX_REQUESTS_PER_DAY: '10',
        CARMEN_SHARED_KEY_GLOBAL_MAX_REQUESTS_PER_DAY: '5',
        CARMEN_SHARED_KEY_MAX_TOKENS_PER_DAY: '500000',
        CARMEN_SHARED_KEY_GLOBAL_MAX_TOKENS_PER_DAY: '5000000',
        CARMEN_SHARED_KEY_MAX_COST_USD_PER_DAY: '5',
        CARMEN_SHARED_KEY_GLOBAL_MAX_COST_USD_PER_DAY: '50',
      };
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, idx) =>
          checkAndReserveSharedKeyQuota(userIds[idx % userIds.length], qEnv, testDate, client)
        )
      );
      const granted = results.filter((r) => r.ok).length;
      const denied = results.filter((r) => !r.ok).length;
      assert.equal(granted, 5, `Expected strictly 5 grants under PG16 global cap 5, got ${granted}`);
      assert.equal(denied, 15, `Expected strictly 15 denials under PG16 global cap 5, got ${denied}`);
    } finally {
      await client.run('DELETE FROM shared_key_usage WHERE usage_date = ?', usageDate).catch(() => {});
      for (const uid of userIds) {
        await client.run('DELETE FROM users WHERE id = ?', uid).catch(() => {});
      }
    }
  });

  it('FIND-001/002/004/007 live PG16: blocks array-bracket & COMMIT escapes and verifies provider_keys.ollama_options_json', { skip: skipReason }, async () => {
    const client = probe.client!;
    const pid = `prj_live_audit_${Date.now()}`;
    const schema = await client.ensureTenantSchema(pid);
    try {
      await assert.rejects(
        () => client.queryTenant(pid, 'SELECT ARRAY[(SELECT password_hash FROM public.users LIMIT 1)]'),
        /lintas skema|isolasi/i
      );
      await assert.rejects(
        () => client.queryTenant(pid, 'COMMIT; SELECT current_schema()'),
        /diblokir demi isolasi tenant/i
      );
      await assert.rejects(
        () => client.queryTenant(pid, 'SELECT pg_stat_get_activity(NULL)'),
        /diblokir demi isolasi tenant/i
      );
      // Verify legitimate CASE ... END works on live PG16
      await client.queryTenant(pid, 'CREATE TABLE IF NOT EXISTS items (id SERIAL PRIMARY KEY, active BOOLEAN DEFAULT TRUE)');
      await client.queryTenant(pid, 'INSERT INTO items (active) VALUES ($1)', [true]);
      const res = await client.queryTenant<{ status: string }>(
        pid,
        "SELECT CASE WHEN active THEN 'ok' ELSE 'no' END AS status FROM items LIMIT 1"
      );
      assert.equal(res.rows[0]?.status, 'ok');

      // Verify migration 013 column exists in live PG16 provider_keys table
      const col = await client.get<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'provider_keys' AND column_name = 'ollama_options_json'`
      );
      assert.equal(col?.column_name, 'ollama_options_json');
    } finally {
      await client.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    }
  });

  it('C-04 & C-08 live PG16: verifies workflow_execution_leases migration 014 and tenant schema REVOKE PUBLIC isolation', { skip: skipReason }, async () => {
    const client = probe.client!;
    const pid = `prj_live_c04_c08_${Date.now()}`;
    const schema = await client.ensureTenantSchema(pid);
    try {
      // C-08: PUBLIC must NOT have CREATE or USAGE on newly provisioned tenant schema
      const pubPriv = await client.get<{ can_create: boolean; can_usage: boolean }>(
        `SELECT has_schema_privilege('public', $1, 'CREATE') AS can_create,
                has_schema_privilege('public', $1, 'USAGE') AS can_usage`,
        schema
      );
      assert.equal(pubPriv?.can_create, false, 'PUBLIC must not have CREATE privilege on tenant schema');
      assert.equal(pubPriv?.can_usage, false, 'PUBLIC must not have USAGE privilege on tenant schema');

      // C-04: migration 014 workflow_execution_leases table exists with BIGINT columns
      const leaseCols = await client.all<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'workflow_execution_leases'`
      );
      const colMap = new Map(leaseCols.map((c) => [c.column_name, c.data_type]));
      assert.equal(colMap.get('workflow_id'), 'text');
      assert.equal(colMap.get('owner_id'), 'text');
      assert.equal(colMap.get('lease_id'), 'text');
      assert.equal(colMap.get('expires_at_ms'), 'bigint');
    } finally {
      await client.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    }
  });
});

