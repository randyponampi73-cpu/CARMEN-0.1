import fs from 'node:fs';
import path from 'node:path';
import type { AsyncDbClient } from './client';

export interface DbMigration {
  version: string;
  name: string;
  upSql: string;
  downSql: string;
}

export interface MigrationRunResult {
  applied: string[];
  alreadyApplied: string[];
  integrityOk: boolean;
}

export const POSTGRES_MIGRATIONS: DbMigration[] = [
  {
    version: '001_deployments_table',
    name: 'Add persistent deployments history table for Vercel, Netlify, Cloudflare Pages, and Self-Hosted targets',
    upSql: `
      CREATE TABLE IF NOT EXISTS deployments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        target TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        deployment_url TEXT,
        external_id TEXT,
        project_name TEXT NOT NULL,
        logs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
    downSql: `
      DROP TABLE IF EXISTS project_handoff;
    `,
  },
  {
    version: '004_tenant_schema_isolation',
    name: 'Provision strict per-project tenant_<id> PostgreSQL schema isolation separate from core platform tables',
    upSql: `
      CREATE OR REPLACE FUNCTION carmen_provision_tenant_schema(p_project_id TEXT)
      RETURNS TEXT
      LANGUAGE plpgsql
      AS $$
      DECLARE
        v_safe TEXT;
        v_schema TEXT;
      BEGIN
        v_safe := regexp_replace(lower(coalesce(p_project_id, '')), '[^a-z0-9_]', '_', 'g');
        v_safe := trim(both '_' from left(v_safe, 48));
        IF v_safe = '' THEN
          RAISE EXCEPTION 'Invalid project id for tenant schema';
        END IF;
        v_schema := 'tenant_' || v_safe;
        EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', v_schema);
        EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', v_schema);
        EXECUTE format('COMMENT ON SCHEMA %I IS %L', v_schema, 'Isolated tenant application schema for CARMEN project ' || p_project_id);
        RETURN v_schema;
      END;
      $$;
    `,
    downSql: `
      DROP FUNCTION IF EXISTS carmen_provision_tenant_schema(TEXT);
    `,
  },
  {
    version: '005_hash_session_tokens',
    name: 'Invalidate legacy plaintext session tokens and enforce SHA-256 digest in sessions.token',
    upSql: `
      DELETE FROM sessions;
    `,
    downSql: `
      SELECT 1;
    `,
  },
  {
    version: '006_shared_key_usage_metering',
    name: 'Add tokens_used and estimated_cost_usd metering columns to shared_key_usage',
    upSql: `
      ALTER TABLE shared_key_usage ADD COLUMN IF NOT EXISTS tokens_used BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE shared_key_usage ADD COLUMN IF NOT EXISTS estimated_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
    `,
    downSql: `
      ALTER TABLE shared_key_usage DROP COLUMN IF EXISTS estimated_cost_usd;
      ALTER TABLE shared_key_usage DROP COLUMN IF EXISTS tokens_used;
    `,
  },
  {
    version: '007_skills_system',
    name: 'Add CARMEN Skill Intelligence System tables (skills, skill_versions, project_skill_configs, user_skill_preferences, skill_executions)',
    upSql: `
      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL DEFAULT 'system',
        owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        description TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'builtin',
        trust_level TEXT NOT NULL DEFAULT 'BUILTIN',
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        current_version TEXT NOT NULL DEFAULT '1.0.0',
        manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        skill_md TEXT NOT NULL,
        references_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        scripts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        assets_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        checksum TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(scope_key, slug)
      );

      CREATE TABLE IF NOT EXISTS skill_versions (
        id TEXT PRIMARY KEY,
        skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
        version TEXT NOT NULL,
        skill_md TEXT NOT NULL,
        manifest_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        references_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        scripts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        assets_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        checksum TEXT NOT NULL,
        changelog TEXT NOT NULL DEFAULT '',
        created_by_user_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS project_skill_configs (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        approved_permissions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        approved_by_user_id TEXT,
        approved_at TIMESTAMPTZ,
        pinned_version TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (project_id, skill_id)
      );

      CREATE TABLE IF NOT EXISTS user_skill_preferences (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        approved_permissions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, skill_id)
      );

      CREATE TABLE IF NOT EXISTS skill_executions (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        skill_id TEXT,
        skill_name TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'auto',
        status TEXT NOT NULL,
        confidence DOUBLE PRECISION NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
        tools_invoked_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        error_summary TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
    version: '008_skill_install_history',
    name: 'Add skill_install_history table for transparent skill install/enable/disable/update/import audit history',
    upSql: `
      CREATE TABLE IF NOT EXISTS skill_install_history (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        skill_id TEXT NOT NULL,
        skill_slug TEXT NOT NULL,
        skill_name TEXT NOT NULL,
        action TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '1.0.0',
        source TEXT NOT NULL DEFAULT 'builtin',
        detail TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
    version: '009_auth_email_canonical_and_indexes',
    name: 'Add indexed email_canonical column on users, missing provider_keys/sessions indexes, and version blob deduplication table',
    upSql: `
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_canonical TEXT;
      UPDATE users
      SET email_canonical = CASE
        WHEN lower(trim(email)) LIKE '%@gmail.com' OR lower(trim(email)) LIKE '%@googlemail.com' THEN
          replace(split_part(lower(trim(email)), '@', 1), '.', '') || '@gmail.com'
        ELSE lower(trim(email))
      END
      WHERE email_canonical IS NULL;
      CREATE INDEX IF NOT EXISTS idx_users_email_canonical ON users(email_canonical);
      CREATE INDEX IF NOT EXISTS idx_provider_keys_user_id ON provider_keys(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
      CREATE TABLE IF NOT EXISTS project_version_blobs (
        hash TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
    downSql: `
      DROP TABLE IF EXISTS project_version_blobs;
      DROP INDEX IF EXISTS idx_sessions_expires_at;
      DROP INDEX IF EXISTS idx_provider_keys_user_id;
      DROP INDEX IF EXISTS idx_users_email_canonical;
      ALTER TABLE users DROP COLUMN IF EXISTS email_canonical;
    `,
  },
  {
    version: '010_engineering_workflows_and_memory',
    name: 'Add persisted engineering workflows, DAG workflow tasks, and structured project architecture/code/error memory tables',
    upSql: `
      CREATE TABLE IF NOT EXISTS project_workflows (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        objective TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT 'REQUIREMENTS',
        status TEXT NOT NULL DEFAULT 'planned',
        prd_json TEXT NOT NULL DEFAULT '{}',
        architecture_json TEXT NOT NULL DEFAULT '{}',
        metrics_json TEXT NOT NULL DEFAULT '{}',
        checkpoint_version_id TEXT,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS project_workflow_tasks (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL REFERENCES project_workflows(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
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
        started_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS project_architecture_memory (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        architecture_json TEXT NOT NULL DEFAULT '{}',
        decisions_json TEXT NOT NULL DEFAULT '[]',
        error_fixes_json TEXT NOT NULL DEFAULT '[]',
        code_index_json TEXT NOT NULL DEFAULT '{}',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS locked_paths_json TEXT NOT NULL DEFAULT '[]';

      CREATE TABLE IF NOT EXISTS user_github_tokens (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        encrypted_token TEXT NOT NULL,
        token_last4 TEXT NOT NULL,
        github_username TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS project_git_remotes (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        repo_url TEXT NOT NULL,
        owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
    downSql: `
      DROP TABLE IF EXISTS project_git_remotes;
      DROP TABLE IF EXISTS user_github_tokens;
      ALTER TABLE projects DROP COLUMN IF EXISTS locked_paths_json;
    `,
  },
  {
    version: '012_project_mcp_servers',
    name: 'Add project_mcp_servers table and project index for persistent MCP server configs',
    upSql: `
      CREATE TABLE IF NOT EXISTS project_mcp_servers (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        transport TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        url TEXT,
        command TEXT,
        args_json TEXT NOT NULL DEFAULT '[]',
        encrypted_secrets TEXT,
        timeout_ms INTEGER NOT NULL DEFAULT 15000,
        approved BOOLEAN NOT NULL DEFAULT FALSE,
        approved_at TEXT,
        approved_tools_json TEXT NOT NULL DEFAULT '[]',
        discovered_tools_json TEXT NOT NULL DEFAULT '[]',
        last_status TEXT NOT NULL DEFAULT 'untested',
        last_error TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(project_id, name)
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
    upSql: `
      ALTER TABLE provider_keys ADD COLUMN IF NOT EXISTS ollama_options_json TEXT;
    `,
    downSql: `
      ALTER TABLE provider_keys DROP COLUMN IF EXISTS ollama_options_json;
    `,
  },
  {
    version: '014_workflow_execution_leases',
    name: 'Add workflow_execution_leases table for cross-instance distributed workflow lease coordination and stale-lease recovery',
    upSql: `
      CREATE TABLE IF NOT EXISTS workflow_execution_leases (
        workflow_id TEXT PRIMARY KEY REFERENCES project_workflows(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL,
        lease_id TEXT NOT NULL,
        acquired_at_ms BIGINT NOT NULL,
        heartbeat_at_ms BIGINT NOT NULL,
        expires_at_ms BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_workflow_execution_leases_expires
        ON workflow_execution_leases(expires_at_ms);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_workflow_execution_leases_expires;
      DROP TABLE IF EXISTS workflow_execution_leases;
    `,
  },
  {
    version: '015_security_and_session_hardening',
    name: 'Add users.sessions_revoked_at for global session/preview revocation, project_mcp_servers.approved_tool_hashes_json for MCP rug-pull defense, and deployments ordering index',
    upSql: `
      ALTER TABLE users ADD COLUMN IF NOT EXISTS sessions_revoked_at TIMESTAMPTZ;
      ALTER TABLE project_mcp_servers ADD COLUMN IF NOT EXISTS approved_tool_hashes_json TEXT NOT NULL DEFAULT '{}';
      CREATE INDEX IF NOT EXISTS idx_deployments_project_created ON deployments(project_id, created_at DESC);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_deployments_project_created;
      ALTER TABLE project_mcp_servers DROP COLUMN IF EXISTS approved_tool_hashes_json;
      ALTER TABLE users DROP COLUMN IF EXISTS sessions_revoked_at;
    `,
  },
  {
    version: '016_admin_rbac_and_platform_settings',
    name: 'Add users.role and users.is_active plus platform_provider_keys, platform_settings, and admin_audit_logs tables',
    upSql: `
      ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

      CREATE TABLE IF NOT EXISTS platform_provider_keys (
        provider TEXT PRIMARY KEY,
        encrypted_key TEXT NOT NULL,
        key_last4 TEXT NOT NULL,
        updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS platform_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS admin_audit_logs (
        id TEXT PRIMARY KEY,
        actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_email TEXT NOT NULL,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON admin_audit_logs(created_at DESC);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_admin_audit_logs_created;
      DROP TABLE IF EXISTS admin_audit_logs;
      DROP TABLE IF EXISTS platform_settings;
      DROP TABLE IF EXISTS platform_provider_keys;
      ALTER TABLE users DROP COLUMN IF EXISTS is_active;
      ALTER TABLE users DROP COLUMN IF EXISTS role;
    `,
  },
  {
    version: '017_password_reset_tokens',
    name: 'Add password_reset_tokens table storing SHA-256 hashed single-use password reset tokens',
    upSql: `
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id ON password_reset_tokens(user_id);
      CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expires ON password_reset_tokens(expires_at);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_password_reset_tokens_expires;
      DROP INDEX IF EXISTS idx_password_reset_tokens_user_id;
      DROP TABLE IF EXISTS password_reset_tokens;
    `,
  },
  {
    version: '018_user_deploy_tokens',
    name: 'Add user_deploy_tokens table storing AES-256-GCM encrypted per-user deployment provider tokens',
    upSql: `
      CREATE TABLE IF NOT EXISTS user_deploy_tokens (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target TEXT NOT NULL,
        encrypted_token TEXT NOT NULL,
        token_last4 TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, target)
      );
    `,
    downSql: `
      DROP TABLE IF EXISTS user_deploy_tokens;
    `,
  },
  {
    version: '019_sandbox_free_network',
    name: 'Add projects.sandbox_network_enabled toggle for free container mode network access',
    upSql: `
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS sandbox_network_enabled BOOLEAN NOT NULL DEFAULT FALSE;
    `,
    downSql: `
      ALTER TABLE projects DROP COLUMN IF EXISTS sandbox_network_enabled;
    `,
  },
  {
    version: '020_permission_mode',
    name: 'Add projects.permission_mode for per-project agent permission mode (ask/auto/default)',
    upSql: `
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS permission_mode TEXT NULL;
    `,
    downSql: `
      ALTER TABLE projects DROP COLUMN IF EXISTS permission_mode;
    `,
  },
];

export async function runPostgresMigrations(
  client: AsyncDbClient,
  migrations: DbMigration[] = POSTGRES_MIGRATIONS
): Promise<MigrationRunResult> {
  await client.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const appliedRows = await client.all<{ version: string }>(
    'SELECT version FROM schema_migrations ORDER BY version ASC'
  );
  const appliedSet = new Set(appliedRows.map((r) => r.version));

  const newlyApplied: string[] = [];
  const alreadyApplied: string[] = [];

  for (const mig of migrations) {
    if (appliedSet.has(mig.version)) {
      alreadyApplied.push(mig.version);
      continue;
    }

    await client.transaction(async (tx) => {
      await tx.exec(mig.upSql);
      await tx.run(
        'INSERT INTO schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
        mig.version,
        mig.name
      );
    });
    newlyApplied.push(mig.version);
  }

  const health = await client.healthCheck();
  return {
    applied: newlyApplied,
    alreadyApplied,
    integrityOk: health.ok,
  };
}

export async function rollbackLastPostgresMigration(
  client: AsyncDbClient,
  migrations: DbMigration[] = POSTGRES_MIGRATIONS
): Promise<{ rolledBack: string | null }> {
  const latest = await client.get<{ version: string }>(
    'SELECT version FROM schema_migrations ORDER BY applied_at DESC, version DESC LIMIT 1'
  );
  if (!latest) return { rolledBack: null };

  const mig = migrations.find((m) => m.version === latest.version);
  if (!mig || !mig.downSql) {
    throw new Error(`Migrasi PostgreSQL ${latest.version} tidak memiliki definisi rollback (downSql).`);
  }

  await client.transaction(async (tx) => {
    await tx.exec(mig.downSql!);
    await tx.run('DELETE FROM schema_migrations WHERE version = $1', mig.version);
  });

  return { rolledBack: mig.version };
}

const POSTGRES_BOOTSTRAP_LOCK_KEY = 42026001;

export async function bootstrapPostgresDatabase(
  client: AsyncDbClient,
  schemaFilePath = path.resolve(process.cwd(), 'server/db/postgres-schema.sql')
): Promise<MigrationRunResult> {
  if (!fs.existsSync(schemaFilePath)) {
    throw new Error(`File skema PostgreSQL tidak ditemukan: ${schemaFilePath}`);
  }

  // Execute bootstrap + migrations inside a single outer transaction pinned to one PoolClient
  // with transaction-scoped pg_advisory_xact_lock (auto-released on COMMIT/ROLLBACK and safe under PgBouncer).
  return await client.transaction(async (tx) => {
    try {
      await client.transaction(async (spTx) => {
        await spTx.get('SELECT pg_advisory_xact_lock($1)', POSTGRES_BOOTSTRAP_LOCK_KEY);
      });
    } catch {
      // Graceful fallback for lightweight mock clients without pg_advisory_xact_lock (rolled back to SAVEPOINT cleanly)
    }

    // Only apply fresh baseline postgres-schema.sql when `users` does not exist yet
    // (respecting the connection's search_path). If `schema_migrations` exists from a partial init
    // without `users`, we still need postgres-schema.sql so core tables exist before migrations run.
    let hasExistingSchema: boolean;
    try {
      hasExistingSchema = await client.transaction(async (spTx) => {
        const probe = await spTx.get<{ has_users?: unknown; has_public_users?: unknown }>(
          `SELECT to_regclass('users') AS has_users, CASE WHEN current_schema() = 'public' THEN to_regclass('public.users') ELSE NULL END AS has_public_users`
        );
        return Boolean(probe?.has_users || probe?.has_public_users);
      });
    } catch {
      hasExistingSchema = false;
    }

    if (!hasExistingSchema) {
      const schemaSql = fs.readFileSync(schemaFilePath, 'utf8');
      await tx.exec(schemaSql);
    }

    return await runPostgresMigrations(client, POSTGRES_MIGRATIONS);
  });
}
