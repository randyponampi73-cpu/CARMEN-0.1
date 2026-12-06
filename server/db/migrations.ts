import type { DatabaseSync } from 'node:sqlite';

export interface DbMigration {
  version: string;
  name: string;
  upSql: string;
  downSql?: string;
  upFn?: (database: DatabaseSync) => void;
  downFn?: (database: DatabaseSync) => void;
}

function sqliteTableExists(database: DatabaseSync, tableName: string): boolean {
  const row = database
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function sqliteColumnExists(database: DatabaseSync, tableName: string, columnName: string): boolean {
  if (!sqliteTableExists(database, tableName)) return false;
  const cols = database.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  return cols.some((c) => c.name === columnName);
}

export const SQLITE_MIGRATIONS: DbMigration[] = [
  {
    version: '001_deployments_table',
    name: 'Add persistent deployments history table for Vercel, Netlify, Cloudflare Pages, and Self-Hosted targets',
    upSql: `
      CREATE TABLE IF NOT EXISTS deployments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        target TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        deployment_url TEXT,
        external_id TEXT,
        project_name TEXT NOT NULL,
        logs_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_deployments_project_id ON deployments(project_id);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_deployments_project_id;
      DROP TABLE IF EXISTS deployments;
    `,
  },
  {
    version: '002_messages_created_at_index',
    name: 'Add composite index on messages(project_id, created_at) for fast recent history queries',
    upSql: `
      CREATE INDEX IF NOT EXISTS idx_messages_project_created ON messages(project_id, created_at);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_messages_project_created;
    `,
  },
  {
    version: '003_project_handoff',
    name: 'Add deterministic project_handoff table for cross-provider and multi-turn continuity',
    upSql: `
      CREATE TABLE IF NOT EXISTS project_handoff (
        project_id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
    `,
    downSql: `
      DROP TABLE IF EXISTS project_handoff;
    `,
  },
  {
    version: '004_hash_session_tokens',
    name: 'Invalidate legacy plaintext session tokens before enforcing SHA-256 hashed session token storage',
    upSql: `
      DELETE FROM sessions;
    `,
    downSql: `
      SELECT 1;
    `,
  },
  {
    version: '005_shared_key_usage_metering',
    name: 'Add tokens_used and estimated_cost_usd metering columns to shared_key_usage',
    upSql: `
      CREATE TABLE IF NOT EXISTS shared_key_usage (
        user_id TEXT NOT NULL,
        usage_date TEXT NOT NULL,
        request_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, usage_date),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
    `,
    upFn: (database) => {
      if (sqliteTableExists(database, 'shared_key_usage')) {
        if (!sqliteColumnExists(database, 'shared_key_usage', 'tokens_used')) {
          database.exec(`ALTER TABLE shared_key_usage ADD COLUMN tokens_used INTEGER NOT NULL DEFAULT 0`);
        }
        if (!sqliteColumnExists(database, 'shared_key_usage', 'estimated_cost_usd')) {
          database.exec(`ALTER TABLE shared_key_usage ADD COLUMN estimated_cost_usd REAL NOT NULL DEFAULT 0`);
        }
      }
    },
    downSql: `
      ALTER TABLE shared_key_usage DROP COLUMN estimated_cost_usd;
      ALTER TABLE shared_key_usage DROP COLUMN tokens_used;
    `,
  },
  {
    version: '006_skills_system',
    name: 'Add CARMEN Skill Intelligence System tables (skills, skill_versions, project_skill_configs, user_skill_preferences, skill_executions)',
    upSql: `
      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL DEFAULT 'system',
        owner_user_id TEXT,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        description TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'builtin',
        trust_level TEXT NOT NULL DEFAULT 'BUILTIN',
        enabled INTEGER NOT NULL DEFAULT 1,
        current_version TEXT NOT NULL DEFAULT '1.0.0',
        manifest_json TEXT NOT NULL DEFAULT '{}',
        skill_md TEXT NOT NULL,
        references_json TEXT NOT NULL DEFAULT '{}',
        scripts_json TEXT NOT NULL DEFAULT '{}',
        assets_json TEXT NOT NULL DEFAULT '{}',
        checksum TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(scope_key, slug),
        FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS skill_versions (
        id TEXT PRIMARY KEY,
        skill_id TEXT NOT NULL,
        version TEXT NOT NULL,
        skill_md TEXT NOT NULL,
        manifest_json TEXT NOT NULL DEFAULT '{}',
        references_json TEXT NOT NULL DEFAULT '{}',
        scripts_json TEXT NOT NULL DEFAULT '{}',
        assets_json TEXT NOT NULL DEFAULT '{}',
        checksum TEXT NOT NULL,
        changelog TEXT NOT NULL DEFAULT '',
        created_by_user_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (skill_id) REFERENCES skills(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS project_skill_configs (
        project_id TEXT NOT NULL,
        skill_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        approved_permissions_json TEXT NOT NULL DEFAULT '[]',
        approved_by_user_id TEXT,
        approved_at TEXT,
        pinned_version TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (project_id, skill_id),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (skill_id) REFERENCES skills(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS user_skill_preferences (
        user_id TEXT NOT NULL,
        skill_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        approved_permissions_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, skill_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (skill_id) REFERENCES skills(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS skill_executions (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        user_id TEXT,
        skill_id TEXT,
        skill_name TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'auto',
        status TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        fallback_used INTEGER NOT NULL DEFAULT 0,
        tools_invoked_json TEXT NOT NULL DEFAULT '[]',
        error_summary TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_skills_owner ON skills(owner_user_id, category);
      CREATE INDEX IF NOT EXISTS idx_skills_slug ON skills(slug);
      CREATE INDEX IF NOT EXISTS idx_skill_versions_skill_id ON skill_versions(skill_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_skill_executions_project ON skill_executions(project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_skill_executions_user ON skill_executions(user_id, created_at);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_skill_executions_user;
      DROP INDEX IF EXISTS idx_skill_executions_project;
      DROP INDEX IF EXISTS idx_skill_versions_skill_id;
      DROP INDEX IF EXISTS idx_skills_slug;
      DROP INDEX IF EXISTS idx_skills_owner;
      DROP TABLE IF EXISTS skill_executions;
      DROP TABLE IF EXISTS user_skill_preferences;
      DROP TABLE IF EXISTS project_skill_configs;
      DROP TABLE IF EXISTS skill_versions;
      DROP TABLE IF EXISTS skills;
    `,
  },
  {
    version: '007_skill_install_history',
    name: 'Add skill_install_history table for transparent skill install/enable/disable/update/import audit history',
    upSql: `
      CREATE TABLE IF NOT EXISTS skill_install_history (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        skill_id TEXT NOT NULL,
        skill_slug TEXT NOT NULL,
        skill_name TEXT NOT NULL,
        action TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '1.0.0',
        source TEXT NOT NULL DEFAULT 'builtin',
        detail TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_skill_install_history_user ON skill_install_history(user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_skill_install_history_skill ON skill_install_history(skill_id, created_at);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_skill_install_history_skill;
      DROP INDEX IF EXISTS idx_skill_install_history_user;
      DROP TABLE IF EXISTS skill_install_history;
    `,
  },
  {
    version: '008_auth_email_canonical_and_indexes',
    name: 'Add indexed email_canonical column on users, missing provider_keys/sessions indexes, and version blob deduplication table',
    upSql: `
      CREATE TABLE IF NOT EXISTS project_version_blobs (
        hash TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `,
    upFn: (database: DatabaseSync) => {
      if (sqliteTableExists(database, 'users')) {
        if (!sqliteColumnExists(database, 'users', 'email_canonical')) {
          database.exec(`ALTER TABLE users ADD COLUMN email_canonical TEXT;`);
        }
        database.exec(`
          UPDATE users
          SET email_canonical = CASE
            WHEN lower(trim(email)) LIKE '%@gmail.com' THEN
              replace(substr(lower(trim(email)), 1, instr(lower(trim(email)), '@') - 1), '.', '') || '@gmail.com'
            WHEN lower(trim(email)) LIKE '%@googlemail.com' THEN
              replace(substr(lower(trim(email)), 1, instr(lower(trim(email)), '@') - 1), '.', '') || '@gmail.com'
            ELSE lower(trim(email))
          END
          WHERE email_canonical IS NULL;
          CREATE INDEX IF NOT EXISTS idx_users_email_canonical ON users(email_canonical);
        `);
      }
      if (sqliteTableExists(database, 'provider_keys')) {
        database.exec(`CREATE INDEX IF NOT EXISTS idx_provider_keys_user_id ON provider_keys(user_id);`);
      }
      if (sqliteTableExists(database, 'sessions')) {
        database.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);`);
      }
    },
    downSql: `
      DROP TABLE IF EXISTS project_version_blobs;
      DROP INDEX IF EXISTS idx_sessions_expires_at;
      DROP INDEX IF EXISTS idx_provider_keys_user_id;
      DROP INDEX IF EXISTS idx_users_email_canonical;
    `,
    downFn: (database: DatabaseSync) => {
      if (sqliteColumnExists(database, 'users', 'email_canonical')) {
        database.exec(`ALTER TABLE users DROP COLUMN email_canonical;`);
      }
    },
  },
  {
    version: '009_engineering_workflows_and_memory',
    name: 'Add persisted engineering workflows, DAG workflow tasks, and structured project architecture/code/error memory tables',
    upSql: `
      CREATE TABLE IF NOT EXISTS project_workflows (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT 'REQUIREMENTS',
        status TEXT NOT NULL DEFAULT 'planned',
        prd_json TEXT NOT NULL DEFAULT '{}',
        architecture_json TEXT NOT NULL DEFAULT '{}',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        checkpoint_version_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS project_workflow_tasks (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        stage TEXT NOT NULL DEFAULT 'IMPLEMENTATION',
        assigned_role TEXT NOT NULL DEFAULT 'backend_engineer',
        status TEXT NOT NULL DEFAULT 'pending',
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        owned_files_json TEXT NOT NULL DEFAULT '[]',
        acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
        milestone TEXT NOT NULL DEFAULT 'M1',
        complexity TEXT NOT NULL DEFAULT 'medium',
        risk TEXT NOT NULL DEFAULT 'medium',
        result_summary TEXT,
        error_message TEXT,
        checkpoint_version_id TEXT,
        started_at TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (workflow_id) REFERENCES project_workflows(id) ON DELETE CASCADE,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS project_architecture_memory (
        project_id TEXT PRIMARY KEY,
        architecture_json TEXT NOT NULL DEFAULT '{}',
        decisions_json TEXT NOT NULL DEFAULT '[]',
        error_fixes_json TEXT NOT NULL DEFAULT '[]',
        code_index_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_workflows_project ON project_workflows(project_id, updated_at);
      CREATE INDEX IF NOT EXISTS idx_project_workflow_tasks_workflow ON project_workflow_tasks(workflow_id, status);
      CREATE INDEX IF NOT EXISTS idx_project_workflow_tasks_project ON project_workflow_tasks(project_id);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_project_workflow_tasks_project;
      DROP INDEX IF EXISTS idx_project_workflow_tasks_workflow;
      DROP INDEX IF EXISTS idx_project_workflows_project;
      DROP TABLE IF EXISTS project_architecture_memory;
      DROP TABLE IF EXISTS project_workflow_tasks;
      DROP TABLE IF EXISTS project_workflows;
    `,
  },
  {
    version: '011_git_and_locked_paths',
    name: 'Add projects.locked_paths_json for AI file locking plus user_github_tokens and project_git_remotes tables',
    upSql: `
      CREATE TABLE IF NOT EXISTS user_github_tokens (
        user_id TEXT PRIMARY KEY,
        encrypted_token TEXT NOT NULL,
        token_last4 TEXT NOT NULL,
        github_username TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS project_git_remotes (
        project_id TEXT PRIMARY KEY,
        repo_url TEXT NOT NULL,
        owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main',
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
    `,
    upFn: (database) => {
      if (sqliteTableExists(database, 'projects') && !sqliteColumnExists(database, 'projects', 'locked_paths_json')) {
        database.exec(`ALTER TABLE projects ADD COLUMN locked_paths_json TEXT NOT NULL DEFAULT '[]'`);
      }
    },
    downSql: `
      DROP TABLE IF EXISTS project_git_remotes;
      DROP TABLE IF EXISTS user_github_tokens;
    `,
    downFn: (database) => {
      if (sqliteColumnExists(database, 'projects', 'locked_paths_json')) {
        database.exec(`ALTER TABLE projects DROP COLUMN locked_paths_json`);
      }
    },
  },
  {
    version: '012_project_mcp_servers',
    name: 'Add project_mcp_servers table and project index for persistent MCP server configs',
    upSql: `
      CREATE TABLE IF NOT EXISTS project_mcp_servers (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        transport TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        url TEXT,
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        encrypted_secrets TEXT,
        timeout_ms INTEGER NOT NULL DEFAULT 15000,
        approved INTEGER NOT NULL DEFAULT 0,
        approved_at TEXT,
        approved_tools_json TEXT NOT NULL DEFAULT '[]',
        discovered_tools_json TEXT NOT NULL DEFAULT '[]',
        last_status TEXT NOT NULL DEFAULT 'untested',
        last_error TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(project_id, name),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_project_mcp_servers_project ON project_mcp_servers(project_id);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_project_mcp_servers_project;
      DROP TABLE IF EXISTS project_mcp_servers;
    `,
  },
  {
    version: '013_provider_key_ollama_options',
    name: 'Add provider_keys.ollama_options_json column to persist Ollama model parameters for server-saved keys',
    upSql: '',
    upFn: (database) => {
      if (sqliteTableExists(database, 'provider_keys') && !sqliteColumnExists(database, 'provider_keys', 'ollama_options_json')) {
        database.exec(`ALTER TABLE provider_keys ADD COLUMN ollama_options_json TEXT`);
      }
    },
    downSql: '',
    downFn: (database) => {
      if (sqliteTableExists(database, 'provider_keys') && sqliteColumnExists(database, 'provider_keys', 'ollama_options_json')) {
        database.exec(`ALTER TABLE provider_keys DROP COLUMN ollama_options_json`);
      }
    },
  },
  {
    version: '014_workflow_execution_leases',
    name: 'Add workflow_execution_leases table for cross-instance distributed workflow lease coordination and stale-lease recovery',
    upSql: `
      CREATE TABLE IF NOT EXISTS workflow_execution_leases (
        workflow_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        lease_id TEXT NOT NULL,
        acquired_at_ms INTEGER NOT NULL,
        heartbeat_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        FOREIGN KEY (workflow_id) REFERENCES project_workflows(id) ON DELETE CASCADE,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_workflow_execution_leases_expires
        ON workflow_execution_leases(expires_at_ms);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_workflow_execution_leases_expires;
      DROP TABLE IF EXISTS workflow_execution_leases;
    `,
  },
];

export interface MigrationRunResult {
  applied: string[];
  alreadyApplied: string[];
  integrityOk: boolean;
}

export function runSqliteMigrations(database: DatabaseSync, migrations: DbMigration[] = SQLITE_MIGRATIONS): MigrationRunResult {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const appliedRows = database
    .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
    .all() as Array<{ version: string }>;
  const appliedSet = new Set(appliedRows.map((r) => r.version));

  const newlyApplied: string[] = [];
  const alreadyApplied: string[] = [];

  for (const mig of migrations) {
    if (appliedSet.has(mig.version)) {
      alreadyApplied.push(mig.version);
      continue;
    }

    database.exec('BEGIN IMMEDIATE');
    try {
      if (mig.upSql.trim()) database.exec(mig.upSql);
      if (mig.upFn) mig.upFn(database);
      database
        .prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)')
        .run(mig.version, mig.name);
      database.exec('COMMIT');
      newlyApplied.push(mig.version);
    } catch (err) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // Ignore secondary rollback error
      }
      throw err;
    }
  }

  const integrityRow = database.prepare('PRAGMA integrity_check(1)').get() as
    | { integrity_check?: string }
    | undefined;
  const integrityOk = integrityRow?.integrity_check === 'ok';

  return { applied: newlyApplied, alreadyApplied, integrityOk };
}

export function rollbackLastSqliteMigration(
  database: DatabaseSync,
  migrations: DbMigration[] = SQLITE_MIGRATIONS
): { rolledBack: string | null } {
  const latest = database
    .prepare('SELECT version FROM schema_migrations ORDER BY applied_at DESC, version DESC LIMIT 1')
    .get() as { version: string } | undefined;
  if (!latest) return { rolledBack: null };

  const mig = migrations.find((m) => m.version === latest.version);
  if (!mig || (!mig.downSql && !mig.downFn)) {
    throw new Error(`Migrasi ${latest.version} tidak memiliki definisi rollback (downSql/downFn).`);
  }

  database.exec('BEGIN IMMEDIATE');
  try {
    if (mig.downSql && mig.downSql.trim()) database.exec(mig.downSql);
    if (mig.downFn) mig.downFn(database);
    database.prepare('DELETE FROM schema_migrations WHERE version = ?').run(mig.version);
    database.exec('COMMIT');
    return { rolledBack: mig.version };
  } catch (err) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // Ignore rollback error
    }
    throw err;
  }
}

export function checkSqliteIntegrity(database: DatabaseSync): { ok: boolean; detail: string } {
  const row = database.prepare('PRAGMA integrity_check(1)').get() as
    | { integrity_check?: string }
    | undefined;
  const detail = row?.integrity_check || 'unknown';
  return { ok: detail === 'ok', detail };
}

export interface TenantDatabaseIsolationStatus {
  engine: 'sqlite-isolated-file' | 'postgres-tenant-schema';
  tenantSchema: string;
  isolated: boolean;
  coreTablesSeparated: boolean;
}

export function getSqliteTenantIsolationStatus(projectId: string): TenantDatabaseIsolationStatus {
  const safe = String(projectId || '').replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase() || 'default';
  return {
    engine: 'sqlite-isolated-file',
    tenantSchema: `tenant_${safe}`,
    isolated: true,
    coreTablesSeparated: true,
  };
}
