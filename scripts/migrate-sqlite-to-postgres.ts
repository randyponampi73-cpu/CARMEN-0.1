#!/usr/bin/env tsx
/**
 * CARMEN One-Shot Data Migration: Legacy SQLite (`carmen.db`) -> PostgreSQL
 *
 * Safely migrates all CARMEN platform tables in foreign-key dependency order from a
 * legacy SQLite database file into a PostgreSQL database.
 *
 * Usage:
 *   DATABASE_URL=postgresql://user:pass@host:5432/carmen \
 *     npx tsx scripts/migrate-sqlite-to-postgres.ts --sqlite ./data/carmen.db [--dry-run]
 *
 * Properties:
 *   - Strictly read-only on the source SQLite file (never modifies or deletes it).
 *   - Runs inside a single PostgreSQL transaction (atomic rollback on any error).
 *   - Idempotent (`ON CONFLICT DO NOTHING`) so re-runs safely skip already-migrated rows.
 *   - Normalizes SQLite integer booleans (0/1 -> false/true) and validates JSONB columns.
 *   - Verifies target row counts after migration.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { PostgresAsyncDbClient, type DbExecutor } from '../server/db/client';
import { parsePostgresConfig } from '../server/db/postgres';
import { bootstrapPostgresDatabase } from '../server/db/postgresMigrations';

export interface TableMigrationSpec {
  table: string;
  booleanColumns?: readonly string[];
  jsonbColumns?: readonly string[];
  jsonbFallbacks?: Record<string, string>;
}

/**
 * All CARMEN platform tables in strict parent-before-child foreign-key order.
 */
export const PLATFORM_TABLE_MIGRATION_ORDER: readonly TableMigrationSpec[] = [
  { table: 'users' },
  { table: 'sessions' },
  { table: 'magic_link_tokens' },
  { table: 'provider_keys', booleanColumns: ['is_server_env'] },
  { table: 'projects', booleanColumns: ['archived'], jsonbColumns: ['apk_config_json'], jsonbFallbacks: { apk_config_json: '{}' } },
  { table: 'project_files' },
  { table: 'project_version_blobs' },
  { table: 'project_versions', jsonbColumns: ['snapshot_json'], jsonbFallbacks: { snapshot_json: '{}' } },
  { table: 'messages', jsonbColumns: ['tool_events_json'], jsonbFallbacks: { tool_events_json: '[]' } },
  { table: 'env_vars' },
  { table: 'builds', jsonbColumns: ['config_json', 'logs_json'], jsonbFallbacks: { config_json: '{}', logs_json: '[]' } },
  { table: 'deployments', jsonbColumns: ['logs_json'], jsonbFallbacks: { logs_json: '[]' } },
  { table: 'shared_key_usage' },
  { table: 'project_memory' },
  { table: 'project_handoff' },
  {
    table: 'skills',
    booleanColumns: ['enabled'],
    jsonbColumns: ['manifest_json', 'references_json', 'scripts_json', 'assets_json'],
    jsonbFallbacks: { manifest_json: '{}', references_json: '{}', scripts_json: '{}', assets_json: '{}' },
  },
  {
    table: 'skill_versions',
    jsonbColumns: ['manifest_json', 'references_json', 'scripts_json', 'assets_json'],
    jsonbFallbacks: { manifest_json: '{}', references_json: '{}', scripts_json: '{}', assets_json: '{}' },
  },
  {
    table: 'project_skill_configs',
    booleanColumns: ['enabled'],
    jsonbColumns: ['approved_permissions_json'],
    jsonbFallbacks: { approved_permissions_json: '[]' },
  },
  {
    table: 'user_skill_preferences',
    booleanColumns: ['enabled'],
    jsonbColumns: ['approved_permissions_json'],
    jsonbFallbacks: { approved_permissions_json: '[]' },
  },
  {
    table: 'skill_executions',
    booleanColumns: ['fallback_used'],
    jsonbColumns: ['tools_invoked_json'],
    jsonbFallbacks: { tools_invoked_json: '[]' },
  },
  { table: 'skill_install_history' },
  { table: 'project_workflows' },
  { table: 'project_workflow_tasks' },
  { table: 'project_architecture_memory' },
  { table: 'user_github_tokens' },
  { table: 'project_git_remotes' },
  { table: 'project_mcp_servers', booleanColumns: ['enabled', 'approved'] },
  { table: 'workflow_execution_leases' },
];

export interface TableMigrationReport {
  table: string;
  sourceRows: number;
  insertedRows: number;
  skippedRows: number;
  targetRowsAfter: number;
}

export interface SqliteToPostgresMigrationResult {
  dryRun: boolean;
  sqlitePath: string;
  tables: TableMigrationReport[];
  totalSourceRows: number;
  totalInsertedRows: number;
}

function normalizeJsonbValue(raw: unknown, fallback: string): string {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      return fallback;
    }
  }
  try {
    return JSON.stringify(raw);
  } catch {
    return fallback;
  }
}

function normalizeCellValue(spec: TableMigrationSpec, col: string, value: unknown): unknown {
  if (value === undefined) return null;
  if (spec.booleanColumns?.includes(col)) {
    if (value === null) return false;
    return value === true || value === 1 || value === '1' || value === 'true';
  }
  if (spec.jsonbColumns?.includes(col)) {
    const fallback = spec.jsonbFallbacks?.[col] ?? '{}';
    return normalizeJsonbValue(value, fallback);
  }
  return value;
}

async function getPostgresColumns(tx: DbExecutor, table: string): Promise<Set<string>> {
  const rows = await tx.all<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ?`,
    table
  );
  return new Set(rows.map((r) => r.column_name));
}

function getSqliteTables(sqlite: DatabaseSync): Set<string> {
  const rows = sqlite
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getSqliteColumns(sqlite: DatabaseSync, table: string): string[] {
  const rows = sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

export async function migrateSqliteToPostgres(options: {
  sqlitePath: string;
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
}): Promise<SqliteToPostgresMigrationResult> {
  const resolvedSqlite = path.resolve(options.sqlitePath);
  if (!fs.existsSync(resolvedSqlite)) {
    throw new Error(`Source SQLite database not found: ${resolvedSqlite}`);
  }

  const env = options.env ?? process.env;
  const pgCfg = parsePostgresConfig(env);
  if (!pgCfg) {
    throw new Error('DATABASE_URL must be configured to migrate data into PostgreSQL.');
  }

  const sqlite = new DatabaseSync(resolvedSqlite, { readOnly: true });
  const pgClient = new PostgresAsyncDbClient(pgCfg, { useDirectUrl: Boolean(pgCfg.directConnectionString) });
  const dryRun = Boolean(options.dryRun);

  try {
    const sqliteTables = getSqliteTables(sqlite);
    const reports: TableMigrationReport[] = [];

    if (dryRun) {
      const existingPgTableRows = await pgClient.all<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
      );
      const existingPgTables = new Set(existingPgTableRows.map((r) => r.table_name));
      for (const spec of PLATFORM_TABLE_MIGRATION_ORDER) {
        if (!sqliteTables.has(spec.table)) continue;
        const cnt = sqlite.prepare(`SELECT COUNT(*) AS c FROM "${spec.table}"`).get() as { c: number };
        const pgCnt = existingPgTables.has(spec.table)
          ? await pgClient.get<{ c: string | number }>(`SELECT COUNT(*) AS c FROM "${spec.table}"`)
          : { c: 0 };
        reports.push({
          table: spec.table,
          sourceRows: Number(cnt?.c ?? 0),
          insertedRows: 0,
          skippedRows: 0,
          targetRowsAfter: Number(pgCnt?.c ?? 0),
        });
      }
      return {
        dryRun: true,
        sqlitePath: resolvedSqlite,
        tables: reports,
        totalSourceRows: reports.reduce((acc, r) => acc + r.sourceRows, 0),
        totalInsertedRows: 0,
      };
    }

    await bootstrapPostgresDatabase(pgClient);

    await pgClient.transaction(async (tx) => {
      for (const spec of PLATFORM_TABLE_MIGRATION_ORDER) {
        if (!sqliteTables.has(spec.table)) continue;
        const pgCols = await getPostgresColumns(tx, spec.table);
        const sqliteCols = getSqliteColumns(sqlite, spec.table).filter((c) => pgCols.has(c));
        if (sqliteCols.length === 0) continue;

        const rows = sqlite.prepare(`SELECT ${sqliteCols.map((c) => `"${c}"`).join(', ')} FROM "${spec.table}"`).all() as Array<
          Record<string, unknown>
        >;
        let inserted = 0;

        if (rows.length > 0) {
          const colList = sqliteCols.map((c) => `"${c}"`).join(', ');
          const placeholders = sqliteCols
            .map((c) => (spec.jsonbColumns?.includes(c) ? '?::jsonb' : '?'))
            .join(', ');
          const insertSql = `INSERT INTO "${spec.table}" (${colList}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`;

          for (const row of rows) {
            const values = sqliteCols.map((col) => normalizeCellValue(spec, col, row[col]));
            const res = await tx.run(insertSql, ...values);
            inserted += res.changes;
          }
        }

        const afterRow = await tx.get<{ c: string | number }>(`SELECT COUNT(*) AS c FROM "${spec.table}"`);
        reports.push({
          table: spec.table,
          sourceRows: rows.length,
          insertedRows: inserted,
          skippedRows: Math.max(0, rows.length - inserted),
          targetRowsAfter: Number(afterRow?.c ?? 0),
        });
      }
    });

    return {
      dryRun: false,
      sqlitePath: resolvedSqlite,
      tables: reports,
      totalSourceRows: reports.reduce((acc, r) => acc + r.sourceRows, 0),
      totalInsertedRows: reports.reduce((acc, r) => acc + r.insertedRows, 0),
    };
  } finally {
    try {
      sqlite.close();
    } catch {
      // ignore
    }
    await pgClient.close().catch(() => {});
  }
}

async function main() {
  const args = process.argv.slice(2);
  let sqlitePath = path.resolve(process.cwd(), 'data/carmen.db');
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === '--sqlite' || arg === '--sqlite-path') && args[i + 1]) {
      sqlitePath = args[++i];
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: DATABASE_URL=postgresql://... npx tsx scripts/migrate-sqlite-to-postgres.ts [--sqlite ./data/carmen.db] [--dry-run]'
      );
      process.exit(0);
    }
  }

  const result = await migrateSqliteToPostgres({ sqlitePath, dryRun });
  console.log(`[CARMEN] Migration ${result.dryRun ? '(DRY RUN) ' : ''}complete from ${result.sqlitePath}`);
  for (const t of result.tables) {
    if (t.sourceRows > 0 || t.insertedRows > 0) {
      console.log(
        `  - ${t.table}: source=${t.sourceRows}, inserted=${t.insertedRows}, skipped=${t.skippedRows}, targetTotal=${t.targetRowsAfter}`
      );
    }
  }
  console.log(`[CARMEN] Summary: sourceRows=${result.totalSourceRows}, insertedRows=${result.totalInsertedRows}`);
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  main().catch((err) => {
    console.error('[CARMEN] Migration failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
