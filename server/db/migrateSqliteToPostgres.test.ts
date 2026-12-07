import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { migrateSqliteToPostgres } from '../../scripts/migrate-sqlite-to-postgres';
import { setupPostgresTestEnv } from '../testing/postgresTestEnv';
import { asyncDb, closeDatabaseAsync } from '../db';

let pgEnv: Awaited<ReturnType<typeof setupPostgresTestEnv>>;
let tmpDir = '';
let sqliteFile = '';

before(async () => {
  pgEnv = await setupPostgresTestEnv('sqlite_to_pg_migration');
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-sqlite-mig-'));
  sqliteFile = path.join(tmpDir, 'legacy-carmen.db');

  // Construct a real legacy SQLite database matching pre-PostgreSQL CARMEN schema
  const sqlite = new DatabaseSync(sqliteFile);
  sqlite.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      locale TEXT NOT NULL DEFAULT 'id',
      theme TEXT NOT NULL DEFAULT 'dark',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE provider_keys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      label TEXT NOT NULL,
      encrypted_key TEXT NOT NULL,
      key_last4 TEXT NOT NULL,
      base_url TEXT,
      custom_models_json TEXT,
      is_server_env INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'web',
      stack TEXT NOT NULL DEFAULT 'react-vite',
      archived INTEGER NOT NULL DEFAULT 0,
      apk_config_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE project_files (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      path TEXT NOT NULL,
      content TEXT NOT NULL,
      hash TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_events_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE project_versions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      label TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE deployments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      target TEXT NOT NULL,
      status TEXT NOT NULL,
      project_name TEXT NOT NULL,
      logs_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE project_memory (
      project_id TEXT PRIMARY KEY,
      content TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  sqlite
    .prepare(`INSERT INTO users (id, email, name, password_hash, locale, theme) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('usr_mig_1', 'migrated@example.com', 'Migrated User', 'hashed_pw_1', 'id', 'dark');

  sqlite
    .prepare(
      `INSERT INTO provider_keys (id, user_id, provider, label, encrypted_key, key_last4, is_server_env) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run('pk_mig_1', 'usr_mig_1', 'openai', 'Legacy Key', 'enc_v1_payload', '9876', 1);

  sqlite
    .prepare(`INSERT INTO projects (id, user_id, name, type, stack, archived, apk_config_json) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run('prj_mig_1', 'usr_mig_1', 'Legacy Project', 'web', 'react-vite', 1, '{"appName":"Legacy"}');

  sqlite
    .prepare(`INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`)
    .run('pf_mig_1', 'prj_mig_1', 'index.html', '<h1>Hello Legacy</h1>', 'hash_html_1');

  sqlite
    .prepare(`INSERT INTO messages (id, project_id, role, content, tool_events_json) VALUES (?, ?, ?, ?, ?)`)
    .run('msg_mig_1', 'prj_mig_1', 'assistant', 'Done', '[{"tool":"write_file","status":"success"}]');

  sqlite
    .prepare(`INSERT INTO project_versions (id, project_id, label, snapshot_json) VALUES (?, ?, ?, ?)`)
    .run('ver_mig_1', 'prj_mig_1', 'v1', '{"index.html":"<h1>Hello Legacy</h1>"}');

  // Include a legacy corrupted JSON string in logs_json to verify safe JSONB fallback normalization
  sqlite
    .prepare(`INSERT INTO deployments (id, project_id, target, status, project_name, logs_json) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('dep_mig_1', 'prj_mig_1', 'local-bundle', 'success', 'Legacy Project', '{not-valid-json');

  sqlite
    .prepare(`INSERT INTO project_memory (project_id, content) VALUES (?, ?)`)
    .run('prj_mig_1', 'Legacy architecture notes');

  sqlite.close();
});

after(async () => {
  await closeDatabaseAsync();
  await pgEnv.drop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('One-Shot Legacy SQLite -> PostgreSQL Data Migration', () => {
  it('supports dry-run without inserting rows, migrates all tables transactionally, normalizes booleans/JSONB, and is idempotent on re-run', async () => {
    const migEnv = { ...process.env, DATABASE_URL: pgEnv.databaseUrl, PGSSLMODE: 'disable' };

    // 1) Dry-run inspects counts without mutating target PostgreSQL database
    const dryRes = await migrateSqliteToPostgres({
      sqlitePath: sqliteFile,
      env: migEnv,
      dryRun: true,
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.totalSourceRows, 8);
    assert.equal(dryRes.totalInsertedRows, 0);

    // 2) Real migration inserts all 8 rows across 8 tables in FK order
    const firstRun = await migrateSqliteToPostgres({
      sqlitePath: sqliteFile,
      env: migEnv,
      dryRun: false,
    });
    assert.equal(firstRun.dryRun, false);
    assert.equal(firstRun.totalSourceRows, 8);
    assert.equal(firstRun.totalInsertedRows, 8);

    // Verify migrated rows in live PostgreSQL (including boolean 1 -> true and JSONB normalization)
    const userRow = await asyncDb.get<{ email: string; name: string }>('SELECT email, name FROM users WHERE id = ?', 'usr_mig_1');
    assert.deepEqual(userRow, { email: 'migrated@example.com', name: 'Migrated User' });

    const pkRow = await asyncDb.get<{ is_server_env: boolean }>('SELECT is_server_env FROM provider_keys WHERE id = ?', 'pk_mig_1');
    assert.equal(pkRow?.is_server_env, true);

    const prjRow = await asyncDb.get<{ archived: boolean; apk_config_json: Record<string, unknown> }>(
      'SELECT archived, apk_config_json FROM projects WHERE id = ?',
      'prj_mig_1'
    );
    assert.equal(prjRow?.archived, true);
    assert.equal((prjRow?.apk_config_json as { appName?: string })?.appName, 'Legacy');

    const depRow = await asyncDb.get<{ logs_json: unknown }>('SELECT logs_json FROM deployments WHERE id = ?', 'dep_mig_1');
    assert.deepEqual(depRow?.logs_json, [], 'Corrupt legacy JSON must normalize safely to fallback [] in PostgreSQL JSONB');

    const memRow = await asyncDb.get<{ content: string }>('SELECT content FROM project_memory WHERE project_id = ?', 'prj_mig_1');
    assert.equal(memRow?.content, 'Legacy architecture notes');

    // 3) Idempotent second run skips all 8 rows cleanly with 0 duplicates and 0 errors
    const secondRun = await migrateSqliteToPostgres({
      sqlitePath: sqliteFile,
      env: migEnv,
      dryRun: false,
    });
    assert.equal(secondRun.totalSourceRows, 8);
    assert.equal(secondRun.totalInsertedRows, 0);
    assert.ok(secondRun.tables.every((t) => t.skippedRows === t.sourceRows && t.targetRowsAfter === t.sourceRows));
  });
});
