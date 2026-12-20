import fs from 'node:fs';
import path from 'node:path';
import { tokenizeSqlForValidation, type SqlToken } from './sqlLexer';

export interface PostgresPoolConfig {
  connectionString: string;
  directConnectionString?: string;
  maxConnections: number;
  idleTimeoutMs: number;
  connectionTimeoutMs: number;
  statementTimeoutMs: number;
  queryTimeoutMs: number;
  sslMode: 'disable' | 'require' | 'verify-ca' | 'verify-full';
  sslRejectUnauthorized: boolean;
  sslRootCertPem?: string;
  pgBouncer: boolean;
  poolMode: 'transaction' | 'session' | 'direct';
  statementCacheSize: number;
}

export interface DatabaseDriverStatus {
  activeDriver: 'postgres';
  ready: boolean;
  postgresConfigured: boolean;
  directUrlConfigured: boolean;
  schemaFilePath: string;
  schemaReady: boolean;
  compatibilityLayerReady: boolean;
  pgPackageInstalled: boolean;
  pgBouncerEnabled: boolean;
  poolMax: number;
  idleTimeoutMs: number;
  sslMode?: PostgresPoolConfig['sslMode'];
  sslVerified?: boolean;
  tenantRoleConfigured?: boolean;
  tenantRoleRequired?: boolean;
  notes: string;
}

export const CORE_PLATFORM_TABLES = [
  'users',
  'sessions',
  'magic_link_tokens',
  'provider_keys',
  'api_keys',
  'projects',
  'project_files',
  'project_env_vars',
  'project_mcp_servers',
  'project_versions',
  'project_version_blobs',
  'project_memory',
  'project_handoff',
  'project_architecture_memory',
  'project_workflows',
  'project_workflow_tasks',
  'workflow_execution_leases',
  'project_git_remotes',
  'builds',
  'env_vars',
  'messages',
  'deployments',
  'skills',
  'skill_versions',
  'project_skill_configs',
  'user_skill_preferences',
  'skill_executions',
  'skill_install_history',
  'user_github_tokens',
  'shared_key_usage',
  'platform_provider_keys',
  'platform_settings',
  'admin_audit_logs',
  'password_reset_tokens',
  'user_deploy_tokens',
  'schema_migrations',
] as const;

const CORE_PLATFORM_TABLE_SET = new Set<string>(CORE_PLATFORM_TABLES);

/**
 * Computes a deterministic, SQL-safe PostgreSQL schema identifier for a tenant project
 * strictly isolated from CARMEN's core platform tables (`users`, `sessions`, `projects`, `api_keys`).
 */
export function getTenantSchemaName(projectId: string): string {
  const safe = String(projectId || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  if (!safe) {
    throw new Error('ID proyek tidak valid untuk skema tenant.');
  }
  return `tenant_${safe}`;
}

const SAFE_PG_ROLE_RE = /^[a-z_][a-z0-9_]{0,62}$/i;

/**
 * Returns an optional least-privilege PostgreSQL role name (`CARMEN_PG_TENANT_ROLE`)
 * used to execute tenant queries via `SET LOCAL ROLE` so tenant SQL cannot access core schemas even at DB privilege layer.
 */
export function resolveTenantDbRole(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env.CARMEN_PG_TENANT_ROLE || '').trim();
  if (!raw) return null;
  if (!SAFE_PG_ROLE_RE.test(raw)) {
    throw new Error(`CARMEN_PG_TENANT_ROLE="${raw}" tidak valid sebagai identifier role PostgreSQL.`);
  }
  return raw;
}

/**
 * Returns true when strict DB-level RBAC tenant role enforcement is required (`CARMEN_PG_REQUIRE_TENANT_ROLE=1`).
 */
export function isTenantDbRoleRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.CARMEN_PG_REQUIRE_TENANT_ROLE || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * Generates idempotent DDL SQL that creates a tenant's isolated PostgreSQL schema,
 * revokes PUBLIC privileges on that tenant schema (never revoking core `public` schema),
 * and configures search_path + optional least-privilege role grants.
 */
export function buildTenantSchemaProvisionSql(projectId: string, env: NodeJS.ProcessEnv = process.env): string {
  const schema = getTenantSchemaName(projectId);
  const role = resolveTenantDbRole(env);
  const lines = [
    `CREATE SCHEMA IF NOT EXISTS "${schema}";`,
    `REVOKE ALL ON SCHEMA "${schema}" FROM PUBLIC;`,
    `SET LOCAL search_path TO "${schema}";`,
  ];
  if (role) {
    lines.push(
      `GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${role}";`,
      `GRANT ALL ON ALL TABLES IN SCHEMA "${schema}" TO "${role}";`,
      `GRANT ALL ON ALL SEQUENCES IN SCHEMA "${schema}" TO "${role}";`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" GRANT ALL ON TABLES TO "${role}";`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" GRANT ALL ON SEQUENCES TO "${role}";`
    );
  }
  return lines.join('\n');
}

/**
 * Generates idempotent DDL SQL that removes a project's isolated PostgreSQL tenant schema on deletion.
 */
export function buildTenantSchemaDropSql(projectId: string): string {
  const schema = getTenantSchemaName(projectId);
  return `DROP SCHEMA IF EXISTS "${schema}" CASCADE;`;
}

/**
 * Translates legacy SQLite DDL constructs inside existing user `schema.sql` files
 * (such as `INTEGER PRIMARY KEY AUTOINCREMENT` and `datetime('now')`) into standard PostgreSQL 16 DDL
 * while leaving single-quoted string literals and comments untouched.
 */
export function normalizeLegacyProjectSchemaSql(rawSql: string): string {
  if (!rawSql || !rawSql.trim()) return rawSql;
  const out: string[] = [];
  let i = 0;
  const len = rawSql.length;

  const transformSegment = (seg: string): string =>
    seg
      .replace(
        /\bINTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/gi,
        'BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY'
      )
      .replace(/\bPRIMARY\s+KEY\s+AUTOINCREMENT\b/gi, 'PRIMARY KEY')
      .replace(/\bAUTOINCREMENT\b/gi, '')
      .replace(/\(\s*datetime\s*\(\s*'now'\s*\)\s*\)/gi, 'CURRENT_TIMESTAMP')
      .replace(/\bdatetime\s*\(\s*'now'\s*\)/gi, 'CURRENT_TIMESTAMP')
      .replace(/\bDEFAULT\s+"([^"\r\n]*)"/gi, (_m, val: string) => `DEFAULT '${val.replace(/'/g, "''")}'`)
      .replace(/\bBLOB\b/gi, 'BYTEA');

  let chunkStart = 0;
  while (i < len) {
    const ch = rawSql[i];
    const next = i + 1 < len ? rawSql[i + 1] : '';

    // Single-line comment -- (PostgreSQL terminates on either \n or \r)
    if (ch === '-' && next === '-') {
      out.push(transformSegment(rawSql.slice(chunkStart, i)));
      let end = i + 2;
      while (end < len && rawSql[end] !== '\n' && rawSql[end] !== '\r') {
        end += 1;
      }
      if (end < len) end += 1;
      out.push(rawSql.slice(i, end));
      i = end;
      chunkStart = i;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      out.push(transformSegment(rawSql.slice(chunkStart, i)));
      const close = rawSql.indexOf('*/', i + 2);
      const end = close === -1 ? len : close + 2;
      out.push(rawSql.slice(i, end));
      i = end;
      chunkStart = i;
      continue;
    }

    // Single-quoted string literal (preserve unless it is the `'now'` inside `datetime('now')`)
    if (ch === "'") {
      const before = rawSql.slice(chunkStart, i);
      if (/\bdatetime\s*\(\s*$/i.test(before) && rawSql.slice(i, i + 5).toLowerCase() === "'now'") {
        i += 5;
        continue;
      }
      out.push(transformSegment(before));
      let j = i + 1;
      while (j < len) {
        if (rawSql[j] === "'") {
          if (rawSql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out.push(rawSql.slice(i, j));
      i = j;
      chunkStart = i;
      continue;
    }

    i += 1;
  }

  if (chunkStart < len) {
    out.push(transformSegment(rawSql.slice(chunkStart)));
  }

  // Translate legacy `INSERT OR IGNORE INTO ...;` statements statement-by-statement to `INSERT INTO ... ON CONFLICT DO NOTHING;`
  const joined = out.join('');
  if (!/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(joined)) {
    return joined;
  }
  const statements: string[] = [];
  let stmtStart = 0;
  let inSingleQuote = false;
  for (let k = 0; k < joined.length; k += 1) {
    const c = joined[k];
    if (c === "'") {
      if (inSingleQuote && joined[k + 1] === "'") {
        k += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
    } else if (!inSingleQuote && c === ';') {
      statements.push(joined.slice(stmtStart, k + 1));
      stmtStart = k + 1;
    }
  }
  if (stmtStart < joined.length) {
    statements.push(joined.slice(stmtStart));
  }
  return statements
    .map((stmt) => {
      if (!/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(stmt)) return stmt;
      const rewritten = stmt.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO');
      if (/\bON\s+CONFLICT\b/i.test(rewritten)) return rewritten;
      const trimmedEnd = rewritten.trimEnd();
      if (trimmedEnd.endsWith(';')) {
        return `${trimmedEnd.slice(0, -1)} ON CONFLICT DO NOTHING;`;
      }
      return `${trimmedEnd} ON CONFLICT DO NOTHING`;
    })
    .join('');
}

const BLOCKED_TENANT_COMMANDS = new Set([
  'GRANT',
  'REVOKE',
  'DISCARD',
  'LISTEN',
  'NOTIFY',
  'UNLISTEN',
  'PREPARE',
  'DEALLOCATE',
  'ATTACH',
  'DETACH',
  'PRAGMA',
  'COPY',
  'VACUUM',
  'CLUSTER',
  'REINDEX',
  'LOAD',
  'IMPORT',
  'CHECKPOINT',
  'LOCK',
  'REASSIGN',
  // Transaction control must be blocked so multi-statement tenant SQL cannot end
  // the enclosing transaction and revert `SET LOCAL search_path` / `SET LOCAL ROLE`.
  'COMMIT',
  'ROLLBACK',
  'BEGIN',
  'START',
  'ABORT',
  'SAVEPOINT',
  'RELEASE',
]);

const BLOCKED_STATEMENT_START_COMMANDS = new Set([
  // Procedural anonymous code blocks (`DO $$ ... $$`) occur only at statement start;
  // blocking at statement start preserves standard `ON CONFLICT DO NOTHING / DO UPDATE`.
  'DO',
  'SET',
  'RESET',
  'EXECUTE',
  'CALL',
  'SHOW',
  // Standalone `END;` / `END WORK;` / `END TRANSACTION;` commits a PG transaction;
  // blocking only at statement start preserves `CASE ... END` expressions.
  'END',
]);

const BLOCKED_CREATE_OBJECTS = new Set([
  'FUNCTION',
  'PROCEDURE',
  'EXTENSION',
  'ROLE',
  'USER',
  'SCHEMA',
  'FOREIGN',
  'SERVER',
  'SUBSCRIPTION',
  'PUBLICATION',
  'TABLESPACE',
  'DATABASE',
  'AGGREGATE',
  'OPERATOR',
  'LANGUAGE',
  'RULE',
  'TRIGGER',
]);

const BLOCKED_ALTER_DROP_OBJECTS = new Set([
  'ROLE',
  'USER',
  'DATABASE',
  'SYSTEM',
  'SCHEMA',
  'EXTENSION',
  'FUNCTION',
  'PROCEDURE',
  'FOREIGN',
  'SERVER',
  'OWNED',
  'DEFAULT',
  'TABLESPACE',
  'SUBSCRIPTION',
  'PUBLICATION',
  'TRIGGER',
  'EVENT',
  'RULE',
  'LANGUAGE',
  'OPERATOR',
  'AGGREGATE',
]);

const BLOCKED_SYSTEM_FUNCTIONS = new Set([
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'pg_stat_file',
  'pg_ls_logdir',
  'pg_ls_waldir',
  'pg_ls_tmpdir',
  'lo_import',
  'lo_export',
  'lo_get',
  'lo_put',
  'lo_open',
  'lo_unlink',
  'dblink',
  'dblink_exec',
  'dblink_connect',
  'dblink_connect_u',
  'dblink_send_query',
  'query_to_xml',
  'query_to_xmlschema',
  'query_to_xml_and_xmlschema',
  'table_to_xml',
  'table_to_xmlschema',
  'table_to_xml_and_xmlschema',
  'schema_to_xml',
  'schema_to_xmlschema',
  'schema_to_xml_and_xmlschema',
  'database_to_xml',
  'database_to_xmlschema',
  'database_to_xml_and_xmlschema',
  'cursor_to_xml',
  'cursor_to_xmlschema',
  'cursor_to_xml_and_xmlschema',
  'set_config',
  'current_setting',
  'load_extension',
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_reload_conf',
  'pg_rotate_logfile',
  'pg_sleep',
  'pg_advisory_lock',
  'pg_advisory_xact_lock',
  'pg_try_advisory_lock',
  'pg_try_advisory_xact_lock',
]);

/**
 * Blocks the entire class of PostgreSQL internal catalog/admin, large-object, and
 * external-link functions (e.g. `pg_stat_get_activity`, `pg_relation_filepath`,
 * `lo_create`, `lo_from_bytea`, `dblink_*`) in tenant SQL.
 */
const BLOCKED_SYSTEM_FUNCTION_PREFIX_RE = /^(?:pg_|lo_|dblink|brin_|gin_|gist_)/;

const RESERVED_CROSS_SCHEMAS = new Set([
  'public',
  'pg_catalog',
  'pg_toast',
  'pg_temp',
  'information_schema',
]);

const TABLE_TARGET_KEYWORDS = new Set([
  'FROM',
  'JOIN',
  'INTO',
  'UPDATE',
  'TABLE',
  'TRUNCATE',
  'REFERENCES',
  'USING',
  'LIKE',
  'INHERITS',
  'ANALYZE',
]);

function isIdentToken(tok: SqlToken | undefined): tok is SqlToken {
  return Boolean(tok && (tok.type === 'word' || tok.type === 'quoted_ident'));
}

function isDisallowedSchemaName(schemaLower: string, tenantSchema: string): boolean {
  if (schemaLower === tenantSchema) return false;
  if (RESERVED_CROSS_SCHEMAS.has(schemaLower)) return true;
  if (schemaLower.startsWith('tenant_') || schemaLower.startsWith('pg_temp_') || schemaLower.startsWith('pg_toast_')) {
    return true;
  }
  return false;
}

const SEQUENCE_AND_REGCLASS_FUNCTIONS = new Set([
  'nextval',
  'setval',
  'currval',
  'lastval',
  'to_regclass',
  'to_regnamespace',
  'to_regrole',
  'to_regproc',
  'to_regprocedure',
  'to_regoper',
  'to_regoperator',
  'to_regtype',
  'to_regcollation',
]);

const REGCLASS_CAST_TYPES = new Set([
  'regclass',
  'regnamespace',
  'regrole',
  'regproc',
  'regprocedure',
  'regoper',
  'regoperator',
  'regtype',
  'regconfig',
  'regdictionary',
  'regcollation',
]);

const UNWRAPPABLE_STRING_CAST_TYPES = new Set([
  ...REGCLASS_CAST_TYPES,
  'text',
  'varchar',
  'name',
  'bpchar',
  'character',
]);

/**
 * Parses a PostgreSQL relation/sequence/schema name string (e.g. `todos_id_seq`,
 * `tenant_abc.todos_id_seq`, or `"tenant_abc"."todos_id_seq"`) into lowercase identifier parts.
 */
function parsePostgresQualifiedIdentLiteral(
  raw: string
): { ok: true; parts: string[] } | { ok: false; reason: string } {
  const input = raw.trim();
  if (!input) {
    return { ok: false, reason: 'Nama relasi/sequence tidak boleh kosong.' };
  }

  const parts: string[] = [];
  let idx = 0;
  const len = input.length;

  while (idx < len) {
    while (idx < len && /\s/.test(input[idx])) idx += 1;
    if (idx >= len) {
      return { ok: false, reason: 'Nama relasi/sequence tidak valid.' };
    }

    if (input[idx] === '"') {
      idx += 1;
      let ident = '';
      let closed = false;
      while (idx < len) {
        if (input[idx] === '"') {
          if (idx + 1 < len && input[idx + 1] === '"') {
            ident += '"';
            idx += 2;
            continue;
          }
          idx += 1;
          closed = true;
          break;
        }
        ident += input[idx];
        idx += 1;
      }
      if (!closed || !ident) {
        return { ok: false, reason: 'Quoted identifier dalam nama relasi/sequence tidak valid.' };
      }
      parts.push(ident.toLowerCase());
    } else if (/[A-Za-z_]/.test(input[idx])) {
      const start = idx;
      idx += 1;
      while (idx < len && /[A-Za-z0-9_$]/.test(input[idx])) idx += 1;
      parts.push(input.slice(start, idx).toLowerCase());
    } else {
      return { ok: false, reason: 'Format nama relasi/sequence tidak valid.' };
    }

    while (idx < len && /\s/.test(input[idx])) idx += 1;
    if (idx < len) {
      if (input[idx] !== '.') {
        return { ok: false, reason: 'Pemisah nama relasi/sequence tidak valid.' };
      }
      idx += 1;
      while (idx < len && /\s/.test(input[idx])) idx += 1;
      if (idx >= len) {
        return { ok: false, reason: 'Nama relasi/sequence tidak boleh diakhiri titik.' };
      }
    }
  }

  if (parts.length === 0 || parts.length > 2) {
    return { ok: false, reason: 'Nama relasi/sequence lintas katalog/database tidak diizinkan.' };
  }

  return { ok: true, parts };
}

function validateRegclassLiteral(
  rawLiteral: string,
  tenantSchema: string,
  contextLabel: string
): { safe: false; tenantSchema: string; reason: string } | null {
  const parsed = parsePostgresQualifiedIdentLiteral(rawLiteral);
  if (!parsed.ok) {
    return {
      safe: false,
      tenantSchema,
      reason: `Argumen ${contextLabel} ditolak demi isolasi tenant: ${parsed.reason}`,
    };
  }

  if (parsed.parts.length === 1) {
    const obj = parsed.parts[0];
    const normalizedCtx = contextLabel.toLowerCase();
    if (normalizedCtx.includes('regrole')) {
      return {
        safe: false,
        tenantSchema,
        reason: `Akses role PostgreSQL melalui ${contextLabel} ditolak demi isolasi tenant.`,
      };
    }
    if (normalizedCtx.includes('regnamespace')) {
      if (obj !== tenantSchema) {
        return {
          safe: false,
          tenantSchema,
          reason: `Akses namespace "${obj}" melalui ${contextLabel} ditolak; proyek dibatasi pada skema "${tenantSchema}".`,
        };
      }
      return null;
    }
    if (CORE_PLATFORM_TABLE_SET.has(obj) || obj.startsWith('pg_') || isDisallowedSchemaName(obj, tenantSchema)) {
      return {
        safe: false,
        tenantSchema,
        reason: `Akses objek inti/katalog "${obj}" melalui ${contextLabel} ditolak demi isolasi multi-tenant.`,
      };
    }
    return null;
  }

  const [schema, obj] = parsed.parts;
  if (schema !== tenantSchema) {
    return {
      safe: false,
      tenantSchema,
      reason: `Akses sequence/relasi lintas skema "${schema}" pada ${contextLabel} ditolak; proyek dibatasi pada skema "${tenantSchema}".`,
    };
  }
  if (CORE_PLATFORM_TABLE_SET.has(obj) || obj.startsWith('pg_')) {
    return {
      safe: false,
      tenantSchema,
      reason: `Akses objek inti/katalog "${obj}" melalui ${contextLabel} ditolak demi isolasi multi-tenant.`,
    };
  }
  return null;
}

function findMatchingCloseParen(tokens: SqlToken[], openIdx: number): number {
  let depth = 0;
  for (let idx = openIdx; idx < tokens.length; idx += 1) {
    if (tokens[idx].type === 'symbol' && tokens[idx].value === '(') {
      depth += 1;
    } else if (tokens[idx].type === 'symbol' && tokens[idx].value === ')') {
      depth -= 1;
      if (depth === 0) return idx;
    }
  }
  return -1;
}

function findMatchingOpenParen(tokens: SqlToken[], closeIdx: number): number {
  let depth = 0;
  for (let idx = closeIdx; idx >= 0; idx -= 1) {
    if (tokens[idx].type === 'symbol' && tokens[idx].value === ')') {
      depth += 1;
    } else if (tokens[idx].type === 'symbol' && tokens[idx].value === '(') {
      depth -= 1;
      if (depth === 0) return idx;
    }
  }
  return -1;
}

function unwrapRegclassExprTokens(input: SqlToken[]): SqlToken[] {
  let cur = input.slice();
  let changed = true;

  while (changed && cur.length > 0) {
    changed = false;

    // 1. Strip balanced outer parentheses: (`expr`)
    if (
      cur.length >= 2 &&
      cur[0].type === 'symbol' &&
      cur[0].value === '(' &&
      findMatchingCloseParen(cur, 0) === cur.length - 1
    ) {
      cur = cur.slice(1, -1);
      changed = true;
      continue;
    }

    // 2. Strip trailing `:: character varying` or `:: <string/regclass type>`
    if (
      cur.length >= 4 &&
      cur[cur.length - 4].type === 'symbol' &&
      cur[cur.length - 4].value === ':' &&
      cur[cur.length - 3].type === 'symbol' &&
      cur[cur.length - 3].value === ':' &&
      cur[cur.length - 2].type === 'word' &&
      cur[cur.length - 2].lower === 'character' &&
      cur[cur.length - 1].type === 'word' &&
      cur[cur.length - 1].lower === 'varying'
    ) {
      cur = cur.slice(0, -4);
      changed = true;
      continue;
    }

    if (
      cur.length >= 3 &&
      cur[cur.length - 3].type === 'symbol' &&
      cur[cur.length - 3].value === ':' &&
      cur[cur.length - 2].type === 'symbol' &&
      cur[cur.length - 2].value === ':' &&
      isIdentToken(cur[cur.length - 1]) &&
      UNWRAPPABLE_STRING_CAST_TYPES.has(cur[cur.length - 1].lower)
    ) {
      cur = cur.slice(0, -3);
      changed = true;
      continue;
    }

    // 3. Unwrap `CAST(expr AS <string/regclass type>)`
    if (
      cur.length >= 5 &&
      cur[0].type === 'word' &&
      cur[0].upper === 'CAST' &&
      cur[1].type === 'symbol' &&
      cur[1].value === '(' &&
      findMatchingCloseParen(cur, 1) === cur.length - 1
    ) {
      let depth = 0;
      let asIdx = -1;
      for (let k = 2; k < cur.length - 1; k += 1) {
        if (cur[k].type === 'symbol' && cur[k].value === '(') depth += 1;
        else if (cur[k].type === 'symbol' && cur[k].value === ')') depth -= 1;
        else if (depth === 0 && cur[k].type === 'word' && cur[k].upper === 'AS') {
          asIdx = k;
        }
      }
      if (asIdx > 2) {
        const typeToks = cur.slice(asIdx + 1, cur.length - 1);
        const isKnownCastType =
          (typeToks.length === 1 && isIdentToken(typeToks[0]) && UNWRAPPABLE_STRING_CAST_TYPES.has(typeToks[0].lower)) ||
          (typeToks.length === 2 &&
            typeToks[0].type === 'word' &&
            typeToks[0].lower === 'character' &&
            typeToks[1].type === 'word' &&
            typeToks[1].lower === 'varying');
        if (isKnownCastType) {
          cur = cur.slice(2, asIdx);
          changed = true;
          continue;
        }
      }
    }

    // 4. Unwrap PostgreSQL typed literal syntax: `regclass 'seq_name'` or `text 'seq_name'`
    if (
      cur.length === 2 &&
      isIdentToken(cur[0]) &&
      UNWRAPPABLE_STRING_CAST_TYPES.has(cur[0].lower) &&
      (cur[1].type === 'string' || cur[1].type === 'dollar_string')
    ) {
      cur = [cur[1]];
      changed = true;
      continue;
    }
  }

  return cur;
}

function validateRegclassExprTokens(
  exprTokens: SqlToken[],
  tenantSchema: string,
  contextLabel: string
): { safe: false; tenantSchema: string; reason: string } | null {
  const unwrapped = unwrapRegclassExprTokens(exprTokens);
  if (
    unwrapped.length === 1 &&
    (unwrapped[0].type === 'string' || unwrapped[0].type === 'dollar_string')
  ) {
    return validateRegclassLiteral(unwrapped[0].literalText ?? '', tenantSchema, contextLabel);
  }
  return {
    safe: false,
    tenantSchema,
    reason: `Argumen ${contextLabel} harus berupa string literal statis dalam skema "${tenantSchema}" demi isolasi tenant.`,
  };
}

/**
 * Validates SQL executed for a tenant project database using a single-pass lexical scanner
 * so string literals, dollar-quoted strings, nested comments, and quoted identifiers cannot
 * bypass schema isolation or access CARMEN core platform tables.
 */
export function validateTenantQuerySql(
  sql: string,
  projectId: string
): { safe: boolean; tenantSchema: string; reason?: string } {
  const tenantSchema = getTenantSchemaName(projectId);
  const lex = tokenizeSqlForValidation(sql, { dialect: 'postgres' });
  if (!lex.ok) {
    return {
      safe: false,
      tenantSchema,
      reason: lex.error,
    };
  }

  const { tokens } = lex;
  let atStatementStart = true;
  let inUpdateStatement = false;

  const checkTargetAt = (pos: number): { safe: false; tenantSchema: string; reason: string } | null => {
    const first = tokens[pos];
    if (!isIdentToken(first)) return null;
    if (tokens[pos + 1]?.type === 'symbol' && tokens[pos + 1]?.value === '.') {
      const schemaName = first.lower;
      if (schemaName !== tenantSchema) {
        return {
          safe: false,
          tenantSchema,
          reason: `Akses lintas skema "${schemaName}" ditolak; proyek dibatasi pada skema "${tenantSchema}".`,
        };
      }
      const tableTok = tokens[pos + 2];
      if (isIdentToken(tableTok) && (CORE_PLATFORM_TABLE_SET.has(tableTok.lower) || tableTok.lower.startsWith('pg_'))) {
        return {
          safe: false,
          tenantSchema,
          reason: `Akses ke tabel inti/katalog "${tableTok.lower}" ditolak demi isolasi multi-tenant.`,
        };
      }
      return null;
    }
    if (CORE_PLATFORM_TABLE_SET.has(first.lower) || first.lower.startsWith('pg_')) {
      return {
        safe: false,
        tenantSchema,
        reason: `Akses ke tabel inti/katalog "${first.lower}" ditolak demi isolasi multi-tenant.`,
      };
    }
    return null;
  };

  const SUBQUERY_START_KEYWORDS = new Set(['SELECT', 'VALUES', 'WITH', 'TABLE']);

  const checkTableExprAt = (pos: number): { safe: false; tenantSchema: string; reason: string } | null => {
    let p = pos;
    while (tokens[p]?.type === 'symbol' && tokens[p]?.value === '(') {
      p += 1;
    }
    if (tokens[p]?.type === 'word' && SUBQUERY_START_KEYWORDS.has(tokens[p].upper)) {
      return null;
    }
    return checkTargetAt(p);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];

    if (tok.type === 'symbol' && tok.value === ';') {
      atStatementStart = true;
      inUpdateStatement = false;
      continue;
    }

    if (tok.type === 'word' && tok.upper === 'UPDATE') {
      inUpdateStatement = true;
    }

    // 1. Statement-start session/role/execution commands (SET, RESET, EXECUTE, CALL, SHOW, END)
    if (atStatementStart && tok.type === 'word' && BLOCKED_STATEMENT_START_COMMANDS.has(tok.upper)) {
      return {
        safe: false,
        tenantSchema,
        reason: `Perintah SQL sesi/eksekusi (${tok.upper}) diblokir demi isolasi tenant.`,
      };
    }

    // 2. Globally blocked procedural/privilege/transaction/system SQL commands
    if (tok.type === 'word' && BLOCKED_TENANT_COMMANDS.has(tok.upper)) {
      return {
        safe: false,
        tenantSchema,
        reason: `Perintah SQL prosedural/sistem (${tok.upper}) diblokir demi isolasi tenant.`,
      };
    }

    // 3. Block SET/RESET session mutations even if nested after another token (e.g. CTE/substatement),
    //    while allowing legitimate DML column assignments like `UPDATE members SET role = $1` (A2-05).
    if (tok.type === 'word' && (tok.upper === 'SET' || tok.upper === 'RESET')) {
      const next = tokens[i + 1];
      const next2 = tokens[i + 2];
      const targetWord =
        next?.type === 'word' && (next.upper === 'LOCAL' || next.upper === 'SESSION') ? next2 : next;
      const isUpdateColumnAssignment =
        tok.upper === 'SET' &&
        inUpdateStatement &&
        !(next?.type === 'word' && (next.upper === 'LOCAL' || next.upper === 'SESSION')) &&
        tokens[i + 2]?.type === 'symbol' &&
        tokens[i + 2]?.value === '=';
      if (
        tok.upper === 'RESET' ||
        (!isUpdateColumnAssignment &&
          targetWord?.type === 'word' &&
          (targetWord.upper === 'SEARCH_PATH' ||
            targetWord.upper === 'ROLE' ||
            targetWord.upper === 'AUTHORIZATION' ||
            targetWord.upper === 'ALL'))
      ) {
        return {
          safe: false,
          tenantSchema,
          reason: 'Perintah SQL perubahan sesi/role (SET/RESET search_path/ROLE/ALL) diblokir demi isolasi tenant.',
        };
      }
    }

    // 4. Block CREATE/ALTER/DROP of privileged or executable database objects
    if (tok.type === 'word' && tok.upper === 'CREATE') {
      let j = i + 1;
      if (tokens[j]?.type === 'word' && tokens[j].upper === 'OR' && tokens[j + 1]?.type === 'word' && tokens[j + 1].upper === 'REPLACE') {
        j += 2;
      }
      while (
        tokens[j]?.type === 'word' &&
        (tokens[j].upper === 'TEMP' ||
          tokens[j].upper === 'TEMPORARY' ||
          tokens[j].upper === 'UNLOGGED' ||
          tokens[j].upper === 'UNIQUE' ||
          tokens[j].upper === 'CONSTRAINT' ||
          tokens[j].upper === 'TRUSTED' ||
          tokens[j].upper === 'PROCEDURAL' ||
          tokens[j].upper === 'GLOBAL' ||
          tokens[j].upper === 'LOCAL')
      ) {
        j += 1;
      }
      const obj = tokens[j];
      const obj2 = tokens[j + 1];
      if (
        obj?.type === 'word' &&
        (BLOCKED_CREATE_OBJECTS.has(obj.upper) || (obj.upper === 'EVENT' && obj2?.type === 'word' && obj2.upper === 'TRIGGER'))
      ) {
        return {
          safe: false,
          tenantSchema,
          reason: `Perintah CREATE ${obj.upper} diblokir demi isolasi tenant.`,
        };
      }
      // Inspect `CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] <name> ON [ONLY] <table>`
      if (obj?.type === 'word' && obj.upper === 'INDEX') {
        for (let k = j + 1; k < tokens.length; k += 1) {
          if (tokens[k].type === 'symbol' && tokens[k].value === ';') break;
          if (tokens[k].type === 'word' && tokens[k].upper === 'ON') {
            let targetPos = k + 1;
            if (tokens[targetPos]?.type === 'word' && tokens[targetPos].upper === 'ONLY') {
              targetPos += 1;
            }
            const idxErr = checkTargetAt(targetPos);
            if (idxErr) return idxErr;
            break;
          }
        }
      }
    }

    if (tok.type === 'word' && (tok.upper === 'ALTER' || tok.upper === 'DROP')) {
      const obj = tokens[i + 1];
      const obj2 = tokens[i + 2];
      if (
        obj?.type === 'word' &&
        (BLOCKED_ALTER_DROP_OBJECTS.has(obj.upper) ||
          (obj.upper === 'EVENT' && obj2?.type === 'word' && obj2.upper === 'TRIGGER') ||
          (obj.upper === 'PROCEDURAL' && obj2?.type === 'word' && obj2.upper === 'LANGUAGE'))
      ) {
        return {
          safe: false,
          tenantSchema,
          reason: `Perintah ${tok.upper} ${obj.upper} diblokir demi isolasi tenant.`,
        };
      }
    }

    if (tok.type === 'word' && tok.upper === 'SECURITY' && tokens[i + 1]?.type === 'word' && tokens[i + 1].upper === 'LABEL') {
      return {
        safe: false,
        tenantSchema,
        reason: 'Perintah SECURITY LABEL diblokir demi isolasi tenant.',
      };
    }

    // 5. Block dangerous system / file / catalog / network functions
    if (
      isIdentToken(tok) &&
      (BLOCKED_SYSTEM_FUNCTIONS.has(tok.lower) || BLOCKED_SYSTEM_FUNCTION_PREFIX_RE.test(tok.lower)) &&
      tokens[i + 1]?.type === 'symbol' &&
      tokens[i + 1]?.value === '('
    ) {
      return {
        safe: false,
        tenantSchema,
        reason: `Fungsi sistem "${tok.lower}()" diblokir demi isolasi tenant.`,
      };
    }

    // 5b. Validate sequence & regclass lookup functions (nextval/setval/currval/lastval/to_regclass)
    if (
      isIdentToken(tok) &&
      SEQUENCE_AND_REGCLASS_FUNCTIONS.has(tok.lower) &&
      tokens[i + 1]?.type === 'symbol' &&
      tokens[i + 1]?.value === '('
    ) {
      const closeIdx = findMatchingCloseParen(tokens, i + 1);
      if (closeIdx === -1) {
        return {
          safe: false,
          tenantSchema,
          reason: `Pemanggilan "${tok.lower}()" tidak memiliki tanda kurung penutup yang valid.`,
        };
      }
      let firstArgEnd = closeIdx;
      let depth = 0;
      for (let k = i + 2; k < closeIdx; k += 1) {
        if (tokens[k].type === 'symbol' && tokens[k].value === '(') depth += 1;
        else if (tokens[k].type === 'symbol' && tokens[k].value === ')') depth -= 1;
        else if (depth === 0 && tokens[k].type === 'symbol' && tokens[k].value === ',') {
          firstArgEnd = k;
          break;
        }
      }
      const firstArg = tokens.slice(i + 2, firstArgEnd);
      if (!(tok.lower === 'lastval' && firstArg.length === 0)) {
        const regErr = validateRegclassExprTokens(firstArg, tenantSchema, `${tok.lower}()`);
        if (regErr) return regErr;
      }
    }

    // 5c. Validate PostgreSQL `::regclass` / `::regnamespace` / `::regrole` casts
    if (
      tok.type === 'symbol' &&
      tok.value === ':' &&
      tokens[i + 1]?.type === 'symbol' &&
      tokens[i + 1]?.value === ':' &&
      isIdentToken(tokens[i + 2]) &&
      REGCLASS_CAST_TYPES.has(tokens[i + 2].lower)
    ) {
      let cur = i - 1;
      // Walk past chained casts like `'seq'::text::regclass`
      while (cur >= 2) {
        if (
          cur >= 3 &&
          tokens[cur].type === 'word' &&
          tokens[cur].lower === 'varying' &&
          tokens[cur - 1]?.type === 'word' &&
          tokens[cur - 1]?.lower === 'character' &&
          tokens[cur - 2]?.type === 'symbol' &&
          tokens[cur - 2]?.value === ':' &&
          tokens[cur - 3]?.type === 'symbol' &&
          tokens[cur - 3]?.value === ':'
        ) {
          cur -= 4;
          continue;
        }
        if (
          isIdentToken(tokens[cur]) &&
          tokens[cur - 1]?.type === 'symbol' &&
          tokens[cur - 1]?.value === ':' &&
          tokens[cur - 2]?.type === 'symbol' &&
          tokens[cur - 2]?.value === ':'
        ) {
          cur -= 3;
          continue;
        }
        break;
      }
      let startIdx = cur;
      if (cur >= 0 && tokens[cur].type === 'symbol' && tokens[cur].value === ')') {
        const openIdx = findMatchingOpenParen(tokens, cur);
        if (openIdx >= 0) {
          startIdx = openIdx;
          if (openIdx > 0 && isIdentToken(tokens[openIdx - 1])) {
            startIdx = openIdx - 1;
          }
        }
      } else if (
        cur >= 1 &&
        (tokens[cur].type === 'string' || tokens[cur].type === 'dollar_string') &&
        isIdentToken(tokens[cur - 1]) &&
        UNWRAPPABLE_STRING_CAST_TYPES.has(tokens[cur - 1].lower)
      ) {
        startIdx = cur - 1;
      }
      const castTypeTok = tokens[i + 2];
      if (tokens[i + 3]?.type === 'symbol' && tokens[i + 3]?.value === '[') {
        return {
          safe: false,
          tenantSchema,
          reason: `Cast array OID ::${castTypeTok.lower}[] ditolak demi isolasi skema "${tenantSchema}".`,
        };
      }
      const operandTokens = startIdx >= 0 ? tokens.slice(startIdx, i) : [];
      const regErr = validateRegclassExprTokens(operandTokens, tenantSchema, `::${castTypeTok.lower}`);
      if (regErr) return regErr;
    }

    // 5d. Validate ANSI `CAST(<expr> AS regclass|regnamespace|regrole|reg*...)` (including array variants)
    if (tok.type === 'word' && tok.upper === 'CAST' && tokens[i + 1]?.type === 'symbol' && tokens[i + 1]?.value === '(') {
      const closeIdx = findMatchingCloseParen(tokens, i + 1);
      if (closeIdx > i + 2) {
        let depth = 0;
        let asIdx = -1;
        for (let k = i + 2; k < closeIdx; k += 1) {
          if (tokens[k].type === 'symbol' && tokens[k].value === '(') depth += 1;
          else if (tokens[k].type === 'symbol' && tokens[k].value === ')') depth -= 1;
          else if (depth === 0 && tokens[k].type === 'word' && tokens[k].upper === 'AS') {
            asIdx = k;
          }
        }
        if (asIdx > i + 2) {
          const typeToks = tokens.slice(asIdx + 1, closeIdx);
          const matchedRegTok = typeToks.find((t) => isIdentToken(t) && REGCLASS_CAST_TYPES.has(t.lower));
          if (matchedRegTok) {
            const isArrayCast =
              typeToks.length > 1 &&
              typeToks.some((t) => (t.type === 'symbol' && t.value === '[') || (t.type === 'word' && t.upper === 'ARRAY'));
            if (isArrayCast) {
              return {
                safe: false,
                tenantSchema,
                reason: `CAST array OID (${matchedRegTok.lower}[]) ditolak demi isolasi skema "${tenantSchema}".`,
              };
            }
            const regErr = validateRegclassExprTokens(
              tokens.slice(i + 2, asIdx),
              tenantSchema,
              `CAST(... AS ${matchedRegTok.lower})`
            );
            if (regErr) return regErr;
          }
        }
      }
    }

    // 5e. Validate PostgreSQL typed literal syntax: `regclass 'schema.seq'`
    if (
      isIdentToken(tok) &&
      REGCLASS_CAST_TYPES.has(tok.lower) &&
      (tokens[i + 1]?.type === 'string' || tokens[i + 1]?.type === 'dollar_string')
    ) {
      const regErr = validateRegclassLiteral(tokens[i + 1].literalText ?? '', tenantSchema, tok.lower);
      if (regErr) return regErr;
    }

    // 6. Block any reserved or foreign schema qualifier (`schema.ident`) anywhere in the query
    if (isIdentToken(tok) && tokens[i + 1]?.type === 'symbol' && tokens[i + 1]?.value === '.') {
      if (isDisallowedSchemaName(tok.lower, tenantSchema)) {
        return {
          safe: false,
          tenantSchema,
          reason: `Akses lintas skema "${tok.lower}" ditolak; proyek dibatasi pada skema "${tenantSchema}".`,
        };
      }
    }

    // 7. Inspect table targets after FROM / JOIN / INTO / UPDATE / TABLE / TRUNCATE / REFERENCES / ANALYZE (and comma-joins after FROM)
    if (tok.type === 'word' && TABLE_TARGET_KEYWORDS.has(tok.upper)) {
      const prevWord = tokens[i - 1]?.type === 'word' ? tokens[i - 1].upper : '';
      let idx = i + 1;
      while (
        tokens[idx]?.type === 'word' &&
        (tokens[idx].upper === 'ONLY' ||
          tokens[idx].upper === 'LATERAL' ||
          (tok.upper === 'ANALYZE' && tokens[idx].upper === 'VERBOSE') ||
          (tok.upper === 'TRUNCATE' && tokens[idx].upper === 'TABLE'))
      ) {
        idx += 1;
      }
      // Allow CREATE TABLE IF NOT EXISTS <target> / DROP TABLE IF EXISTS <target>
      if (
        tok.upper === 'TABLE' &&
        tokens[idx]?.type === 'word' &&
        tokens[idx].upper === 'IF'
      ) {
        idx += 1;
        if (tokens[idx]?.type === 'word' && tokens[idx].upper === 'NOT') idx += 1;
        if (tokens[idx]?.type === 'word' && tokens[idx].upper === 'EXISTS') idx += 1;
      }

      // Handle `INHERITS (tbl1, tbl2)` or `(LIKE tbl)` paren-wrapped table targets
      if (tok.upper === 'INHERITS' && tokens[idx]?.type === 'symbol' && tokens[idx].value === '(') {
        let p = idx + 1;
        while (p < tokens.length && !(tokens[p].type === 'symbol' && tokens[p].value === ')')) {
          const inhErr = checkTargetAt(p);
          if (inhErr) return inhErr;
          p += 1;
        }
      } else {
        const targetErr =
          tok.upper === 'FROM' || tok.upper === 'JOIN' || tok.upper === 'USING'
            ? checkTableExprAt(idx)
            : checkTargetAt(idx);
        if (targetErr) return targetErr;
      }

      const isFromUsing = tok.upper === 'FROM' || tok.upper === 'USING';
      const isMultiTableDdl =
        tok.upper === 'TRUNCATE' ||
        tok.upper === 'ANALYZE' ||
        (tok.upper === 'TABLE' && (prevWord === 'DROP' || prevWord === 'TRUNCATE'));

      // Also inspect comma-separated tables in FROM/USING/DROP TABLE/TRUNCATE/ANALYZE clauses
      if (isFromUsing || isMultiTableDdl) {
        const parenKindStack: Array<'table_expr' | 'other'> = [];
        let expectTableExprOnOpenParen = true;
        let scan = idx;
        while (scan < tokens.length) {
          const st = tokens[scan];
          const depth = parenKindStack.length;
          if (st.type === 'symbol' && st.value === '(') {
            if (isMultiTableDdl && depth === 0) break;
            const nextTok = tokens[scan + 1];
            const isSubquery = nextTok?.type === 'word' && SUBQUERY_START_KEYWORDS.has(nextTok.upper);
            const kind: 'table_expr' | 'other' =
              expectTableExprOnOpenParen && !isSubquery ? 'table_expr' : 'other';
            parenKindStack.push(kind);
            // Inside a table_expr paren, another leading `(` can still wrap a table_expr
            expectTableExprOnOpenParen = kind === 'table_expr';
          } else if (st.type === 'symbol' && st.value === ')') {
            if (depth === 0) break;
            parenKindStack.pop();
            expectTableExprOnOpenParen = false;
          } else if (depth === 0 && st.type === 'symbol' && st.value === ';') {
            break;
          } else if (
            depth === 0 &&
            st.type === 'word' &&
            (st.upper === 'WHERE' ||
              st.upper === 'GROUP' ||
              st.upper === 'ORDER' ||
              st.upper === 'HAVING' ||
              st.upper === 'LIMIT' ||
              st.upper === 'OFFSET' ||
              st.upper === 'UNION' ||
              st.upper === 'INTERSECT' ||
              st.upper === 'EXCEPT' ||
              st.upper === 'RETURNING' ||
              st.upper === 'CASCADE' ||
              st.upper === 'RESTRICT' ||
              st.upper === 'RESTART' ||
              st.upper === 'CONTINUE' ||
              st.upper === 'IDENTITY' ||
              (isMultiTableDdl && st.upper === 'WITH'))
          ) {
            break;
          } else if (
            st.type === 'symbol' &&
            st.value === ',' &&
            (depth === 0 || (!isMultiTableDdl && parenKindStack[depth - 1] === 'table_expr'))
          ) {
            let nextTargetPos = scan + 1;
            while (tokens[nextTargetPos]?.type === 'word' && (tokens[nextTargetPos].upper === 'ONLY' || tokens[nextTargetPos].upper === 'LATERAL')) {
              nextTargetPos += 1;
            }
            const commaErr = isFromUsing ? checkTableExprAt(nextTargetPos) : checkTargetAt(nextTargetPos);
            if (commaErr) return commaErr;
            expectTableExprOnOpenParen = true;
          } else if (st.type === 'word' && st.upper === 'JOIN') {
            expectTableExprOnOpenParen = true;
          } else {
            expectTableExprOnOpenParen = false;
          }
          scan += 1;
        }
      }
    }

    atStatementStart = false;
  }

  return { safe: true, tenantSchema };
}

function loadCustomPostgresRootCert(env: NodeJS.ProcessEnv): string | undefined {
  const inlinePem = (env.PGSSLROOTCERT_PEM || '').trim();
  if (inlinePem) {
    const normalized = inlinePem.includes('\\n') ? inlinePem.replace(/\\n/g, '\n') : inlinePem;
    if (!normalized.includes('BEGIN CERTIFICATE')) {
      throw new Error('PGSSLROOTCERT_PEM tidak valid: harus berisi sertifikat PEM (BEGIN CERTIFICATE).');
    }
    return normalized;
  }

  const certPath = (env.PGSSLROOTCERT || '').trim();
  if (!certPath) return undefined;
  const resolved = path.resolve(certPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`File CA PostgreSQL (PGSSLROOTCERT) tidak ditemukan: ${resolved}`);
  }
  const pem = fs.readFileSync(resolved, 'utf8').trim();
  if (!pem.includes('BEGIN CERTIFICATE')) {
    throw new Error(`Isi file CA PostgreSQL (${resolved}) bukan sertifikat PEM yang valid.`);
  }
  return pem;
}

/**
 * Validates and parses external PostgreSQL / Supabase / PgBouncer pool configuration from environment variables.
 * Supports DATABASE_URL, DIRECT_URL (non-pooled migrations), PG_POOL_MAX (with PGPOOL_MAX compatibility),
 * PG_IDLE_TIMEOUT_MS, PGSSLMODE (`disable|require|verify-ca|verify-full`), PGSSLROOTCERT / PGSSLROOTCERT_PEM,
 * PGSSL_ALLOW_INSECURE_IN_PROD, and PGBOUNCER_ENABLED / PGBOUNCER_POOL_MODE.
 */
function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const trimmed = (raw || '').trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export function parsePostgresConfig(env: NodeJS.ProcessEnv = process.env): PostgresPoolConfig | null {
  const url = (env.DATABASE_URL || '').trim();
  if (!url) return null;
  if (!/^postgres(?:ql)?:\/\//i.test(url)) {
    throw new Error('DATABASE_URL harus menggunakan skema postgresql:// atau postgres://.');
  }

  const directRaw = (env.DIRECT_URL || '').trim();
  if (directRaw && !/^postgres(?:ql)?:\/\//i.test(directRaw)) {
    throw new Error('DIRECT_URL harus menggunakan skema postgresql:// atau postgres://.');
  }

  const maxConnections = parseBoundedInt(env.PG_POOL_MAX?.trim() || env.PGPOOL_MAX?.trim(), 20, 1, 200);
  const idleTimeoutMs = parseBoundedInt(env.PG_IDLE_TIMEOUT_MS, 30_000, 1000, 600_000);
  const connectionTimeoutMs = parseBoundedInt(env.PG_CONNECT_TIMEOUT_MS, 10_000, 1000, 60_000);
  const statementTimeoutMs = parseBoundedInt(env.PG_STATEMENT_TIMEOUT_MS, 30_000, 1000, 300_000);
  const queryTimeoutMs = parseBoundedInt(env.PG_QUERY_TIMEOUT_MS, Math.max(statementTimeoutMs + 5_000, 35_000), 1000, 360_000);

  const parsedUrl = (() => {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  })();

  const isProd = (env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const allowInsecureInProd = (env.PGSSL_ALLOW_INSECURE_IN_PROD || '').trim() === '1';
  const sslRaw = (env.PGSSLMODE || parsedUrl?.searchParams.get('sslmode') || '').trim().toLowerCase();

  let sslMode: PostgresPoolConfig['sslMode'];
  if (!sslRaw) {
    // Secure-by-default: require full TLS certificate verification unless explicitly configured otherwise.
    sslMode = 'verify-full';
  } else if (sslRaw === 'disable' || sslRaw === 'require' || sslRaw === 'verify-ca' || sslRaw === 'verify-full') {
    sslMode = sslRaw;
  } else {
    throw new Error(
      `PGSSLMODE="${sslRaw}" tidak valid. Gunakan salah satu: disable, require, verify-ca, atau verify-full.`
    );
  }

  const sslRootCertPem = loadCustomPostgresRootCert(env);

  if (isProd && !allowInsecureInProd && (sslMode === 'disable' || (sslMode === 'require' && !sslRootCertPem))) {
    throw new Error(
      `PGSSLMODE="${sslMode}" tanpa verifikasi sertifikat ditolak di produksi (NODE_ENV=production). ` +
        'Gunakan PGSSLMODE=verify-full (atau verify-ca dengan PGSSLROOTCERT/PGSSLROOTCERT_PEM), ' +
        'atau atur PGSSL_ALLOW_INSECURE_IN_PROD=1 secara eksplisit untuk pengecualian terkelola.'
    );
  }

  const sslRejectUnauthorized =
    sslMode === 'verify-full' || sslMode === 'verify-ca' || (sslMode === 'require' && Boolean(sslRootCertPem));

  const pgBouncerEnv = (env.PGBOUNCER_ENABLED || '').trim().toLowerCase();
  const pgBouncer =
    pgBouncerEnv === '1' ||
    pgBouncerEnv === 'true' ||
    parsedUrl?.searchParams.get('pgbouncer') === 'true' ||
    parsedUrl?.hostname === 'pgbouncer' ||
    parsedUrl?.port === '6432';

  const rawPoolMode = (env.PGBOUNCER_POOL_MODE || (pgBouncer ? 'transaction' : 'direct')).trim().toLowerCase();
  const poolMode: PostgresPoolConfig['poolMode'] =
    rawPoolMode === 'session' ? 'session' : rawPoolMode === 'transaction' ? 'transaction' : 'direct';

  const statementCacheSize = poolMode === 'transaction' ? 0 : 100;

  return {
    connectionString: url,
    directConnectionString: directRaw || undefined,
    maxConnections,
    idleTimeoutMs,
    connectionTimeoutMs,
    statementTimeoutMs,
    queryTimeoutMs,
    sslMode,
    sslRejectUnauthorized,
    sslRootCertPem,
    pgBouncer,
    poolMode,
    statementCacheSize,
  };
}

export type CarmenDbDriver = 'postgres';

export function getRequestedDbDriver(env: NodeJS.ProcessEnv = process.env): CarmenDbDriver {
  const raw = (env.CARMEN_DB_DRIVER || 'postgres').trim().toLowerCase();
  if (!raw || raw === 'postgres' || raw === 'postgresql') return 'postgres';
  if (raw === 'sqlite') {
    throw new Error(
      'CARMEN_DB_DRIVER=sqlite tidak lagi didukung untuk database platform. PostgreSQL adalah satu-satunya database resmi CARMEN. ' +
        'Konfigurasikan DATABASE_URL (postgresql://...) dan gunakan `npx tsx scripts/migrate-sqlite-to-postgres.ts` untuk memigrasikan data carmen.db lama.'
    );
  }
  throw new Error(`Driver database CARMEN_DB_DRIVER="${raw}" tidak didukung. Gunakan "postgres".`);
}

export function getDatabaseDriverStatus(env: NodeJS.ProcessEnv = process.env): DatabaseDriverStatus {
  // Validate requested driver first (rejects sqlite and unknown drivers)
  getRequestedDbDriver(env);
  const schemaFilePath = path.resolve(process.cwd(), 'server/db/postgres-schema.sql');
  const schemaReady = fs.existsSync(schemaFilePath);
  const postgresConfigured = Boolean((env.DATABASE_URL || '').trim());
  const directUrlConfigured = Boolean((env.DIRECT_URL || '').trim());

  let parsedPool: PostgresPoolConfig | null;
  let configError: string | null = null;
  try {
    parsedPool = parsePostgresConfig(env);
  } catch (err) {
    parsedPool = null;
    configError = err instanceof Error ? err.message : String(err);
  }

  const poolMax =
    parsedPool?.maxConnections ?? parseBoundedInt(env.PG_POOL_MAX?.trim() || env.PGPOOL_MAX?.trim(), 20, 1, 200);
  const idleTimeoutMs = parsedPool?.idleTimeoutMs ?? parseBoundedInt(env.PG_IDLE_TIMEOUT_MS, 30_000, 1000, 600_000);
  const pgBouncerEnvNorm = (env.PGBOUNCER_ENABLED || '').trim().toLowerCase();
  const pgBouncerEnabled = parsedPool?.pgBouncer ?? (pgBouncerEnvNorm === '1' || pgBouncerEnvNorm === 'true');

  const pgPackageInstalled = fs.existsSync(path.resolve(process.cwd(), 'node_modules/pg/package.json'));
  const compatibilityLayerReady = schemaReady && pgPackageInstalled;
  let tenantRoleConfigured: boolean;
  try {
    tenantRoleConfigured = Boolean(resolveTenantDbRole(env));
  } catch {
    tenantRoleConfigured = false;
  }
  const tenantRoleRequired = isTenantDbRoleRequired(env);

  const validPostgres = Boolean(postgresConfigured && parsedPool && pgPackageInstalled);
  const missingReason =
    configError ||
    (!postgresConfigured
      ? 'DATABASE_URL belum dikonfigurasi'
      : !pgPackageInstalled
        ? 'paket driver "pg" belum terpasang'
        : 'konfigurasi PostgreSQL tidak valid');

  return {
    activeDriver: 'postgres',
    ready: validPostgres,
    postgresConfigured,
    directUrlConfigured,
    schemaFilePath,
    schemaReady,
    compatibilityLayerReady,
    pgPackageInstalled,
    pgBouncerEnabled,
    poolMax,
    idleTimeoutMs,
    sslMode: parsedPool?.sslMode,
    sslVerified: parsedPool?.sslRejectUnauthorized,
    tenantRoleConfigured,
    tenantRoleRequired,
    notes: validPostgres
      ? `Driver runtime PostgreSQL aktif (${pgBouncerEnabled ? 'PgBouncer transaction pooling' : 'direct pool'}, ssl=${parsedPool?.sslMode}, verified=${parsedPool?.sslRejectUnauthorized}, tenantRole=${tenantRoleConfigured ? 'configured' : 'unset'}, max=${poolMax}, idle=${idleTimeoutMs}ms${directUrlConfigured ? ', DIRECT_URL migrasi aktif' : ''}). Skema dikelola oleh bootstrapPostgresDatabase & server/db/postgres-schema.sql.`
      : `PostgreSQL wajib dikonfigurasi sebagai satu-satunya database platform CARMEN: ${missingReason}.`,
  };
}
