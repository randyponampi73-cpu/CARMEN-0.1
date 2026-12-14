import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
export const LOCAL_TEST_ENV_PATH = path.resolve(process.cwd(), '.env.test.local');

export interface PostgresTestEnv {
  databaseName: string;
  databaseUrl: string;
  /** Drops the throw-away database. Call after the app pool has been closed. */
  drop(): Promise<void>;
}

export function readLocalTestPostgresUrl(envFilePath: string = LOCAL_TEST_ENV_PATH): string | null {
  try {
    if (!fs.existsSync(envFilePath)) return null;
    const raw = fs.readFileSync(envFilePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (key !== 'TEST_POSTGRES_URL') continue;
      const val = trimmed.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2').trim();
      if (val) return val;
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveTestPostgresUrl(
  env: NodeJS.ProcessEnv = process.env,
  options?: { envFilePath?: string }
): string {
  const fromEnv = (env.TEST_POSTGRES_URL || '').trim();
  if (fromEnv) return fromEnv;

  const fromLocalFile = readLocalTestPostgresUrl(options?.envFilePath ?? LOCAL_TEST_ENV_PATH);
  if (fromLocalFile) return fromLocalFile;

  throw new Error(
    'TEST_POSTGRES_URL belum diatur. Suite ini membutuhkan server PostgreSQL nyata ' +
      '(contoh: TEST_POSTGRES_URL=postgresql://carmen:carmen@127.0.0.1:5432/postgres). ' +
      'Jalankan `npm run db:test:up` untuk menyalakan PostgreSQL lokal via Docker.'
  );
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
