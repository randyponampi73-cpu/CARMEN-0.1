import crypto from 'node:crypto';
import pg from 'pg';

/**
 * Test-only helper: provisions an isolated, throw-away PostgreSQL database for one test file
 * on the server referenced by `TEST_POSTGRES_URL` and points CARMEN's platform DB env at it.
 *
 * MUST be awaited BEFORE importing `../db` / `../server` (those modules read env at import time).
 *
 * Fails loudly (no silent SQLite fallback) when `TEST_POSTGRES_URL` is not configured, because
 * PostgreSQL is CARMEN's only supported platform database.
 */
export interface PostgresTestEnv {
  databaseName: string;
  databaseUrl: string;
  /** Drops the throw-away database. Call after the app pool has been closed. */
  drop(): Promise<void>;
}

export function resolveTestPostgresUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = (env.TEST_POSTGRES_URL || '').trim();
  if (!url) {
    throw new Error(
      'TEST_POSTGRES_URL belum diatur. Suite ini membutuhkan server PostgreSQL nyata ' +
        '(contoh: TEST_POSTGRES_URL=postgresql://carmen:carmen@127.0.0.1:5432/postgres). ' +
        'Jalankan `npm run db:test:up` untuk menyalakan PostgreSQL lokal via Docker.'
    );
  }
  return url;
}

export async function setupPostgresTestEnv(label: string): Promise<PostgresTestEnv> {
  const adminUrl = resolveTestPostgresUrl();
  const safeLabel = label.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 24);
  const databaseName = `carmen_t_${safeLabel}_${crypto.randomBytes(4).toString('hex')}`;

  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await admin.end();
  }

  const u = new URL(adminUrl);
  u.pathname = `/${databaseName}`;
  const databaseUrl = u.toString();

  process.env.CARMEN_DB_DRIVER = 'postgres';
  process.env.DATABASE_URL = databaseUrl;
  delete process.env.DIRECT_URL;
  delete process.env.DATABASE_DIRECT_URL;
  if (!process.env.PGSSLMODE) process.env.PGSSLMODE = 'disable';

  return {
    databaseName,
    databaseUrl,
    async drop() {
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      try {
        await c.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      } finally {
        await c.end();
      }
    },
  };
}
