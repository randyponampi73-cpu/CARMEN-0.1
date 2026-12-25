-- CARMEN Authoritative PostgreSQL 16+ Schema (platform tables + per-project tenant_<id> schemas)
-- Apply baseline DDL with: psql "$DATABASE_URL" -f server/db/postgres-schema.sql

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  email_canonical TEXT,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'id',
  theme TEXT NOT NULL DEFAULT 'dark',
  default_provider_key_id TEXT,
  default_model_id TEXT,
  fallback_provider_key_id TEXT,
  fallback_model_id TEXT,
  role TEXT NOT NULL DEFAULT 'user',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sessions_revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, -- SHA-256 hex digest of raw session token
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS magic_link_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS provider_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  encrypted_key TEXT NOT NULL,
  key_last4 TEXT NOT NULL,
  tier_declared TEXT NOT NULL DEFAULT 'unknown',
  base_url TEXT,
  auth_header TEXT,
  chat_path TEXT,
  custom_models_json TEXT,
  extra_headers_enc TEXT,
  ollama_options_json TEXT,
  supports_tools TEXT NOT NULL DEFAULT 'unknown',
  supports_vision TEXT NOT NULL DEFAULT 'unknown',
  is_server_env BOOLEAN NOT NULL DEFAULT FALSE,
  last_test_status TEXT,
  last_test_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'web',
  stack TEXT NOT NULL,
  rules TEXT NOT NULL DEFAULT '',
  apk_config_json JSONB NOT NULL,
  locked_paths_json TEXT NOT NULL DEFAULT '[]',
  sandbox_network_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  permission_mode TEXT NULL,
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_files (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  hash TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(project_id, path)
);

CREATE TABLE IF NOT EXISTS project_versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  message_id TEXT,
  label TEXT NOT NULL,
  snapshot_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'build',
  plan TEXT,
  tool_events_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  provider TEXT,
  model TEXT,
  tokens_in INTEGER,
  tokens_out INTEGER,
  estimated_cost_usd DOUBLE PRECISION,
  version_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS env_vars (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(project_id, key)
);

CREATE TABLE IF NOT EXISTS builds (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'apk',
  status TEXT NOT NULL DEFAULT 'queued',
  config_json JSONB NOT NULL,
  logs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  artifact_path TEXT,
  download_token TEXT,
  artifact_size_bytes BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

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

CREATE TABLE IF NOT EXISTS shared_key_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage_date TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  tokens_used BIGINT NOT NULL DEFAULT 0,
  estimated_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, usage_date)
);

CREATE TABLE IF NOT EXISTS project_memory (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_handoff (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

CREATE TABLE IF NOT EXISTS project_version_blobs (
  hash TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

CREATE INDEX IF NOT EXISTS idx_users_email_canonical ON users(email_canonical);
CREATE INDEX IF NOT EXISTS idx_provider_keys_user_id ON provider_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);
CREATE INDEX IF NOT EXISTS idx_project_files_project_id ON project_files(project_id);
CREATE INDEX IF NOT EXISTS idx_project_versions_project_id ON project_versions(project_id);
CREATE INDEX IF NOT EXISTS idx_messages_project_id ON messages(project_id);
CREATE INDEX IF NOT EXISTS idx_messages_project_created ON messages(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_builds_project_id ON builds(project_id);
CREATE INDEX IF NOT EXISTS idx_deployments_project_id ON deployments(project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_skills_owner ON skills(owner_user_id, category);
CREATE INDEX IF NOT EXISTS idx_skills_slug ON skills(slug);
CREATE INDEX IF NOT EXISTS idx_skill_versions_skill_id ON skill_versions(skill_id, created_at);
CREATE INDEX IF NOT EXISTS idx_skill_executions_project ON skill_executions(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_skill_executions_user ON skill_executions(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_skill_install_history_user ON skill_install_history(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_skill_install_history_skill ON skill_install_history(skill_id, created_at);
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
  approved_tool_hashes_json TEXT NOT NULL DEFAULT '{}',
  discovered_tools_json TEXT NOT NULL DEFAULT '[]',
  last_status TEXT NOT NULL DEFAULT 'untested',
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(project_id, name)
);

CREATE TABLE IF NOT EXISTS workflow_execution_leases (
  workflow_id TEXT PRIMARY KEY REFERENCES project_workflows(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  acquired_at_ms BIGINT NOT NULL,
  heartbeat_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_project_workflows_project ON project_workflows(project_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_project_workflow_tasks_workflow ON project_workflow_tasks(workflow_id, status);
CREATE INDEX IF NOT EXISTS idx_project_workflow_tasks_project ON project_workflow_tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_project_mcp_servers_project ON project_mcp_servers(project_id);
CREATE INDEX IF NOT EXISTS idx_workflow_execution_leases_expires ON workflow_execution_leases(expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_deployments_project_created ON deployments(project_id, created_at DESC);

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

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id ON password_reset_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expires ON password_reset_tokens(expires_at);

CREATE TABLE IF NOT EXISTS user_deploy_tokens (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  encrypted_token TEXT NOT NULL,
  token_last4 TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, target)
);


INSERT INTO schema_migrations (version, name)
VALUES
  ('001_deployments_table', 'Add persistent deployments history table'),
  ('002_messages_created_at_index', 'Add composite index on messages(project_id, created_at)'),
  ('003_project_handoff', 'Add deterministic project_handoff table for cross-provider and multi-turn continuity'),
  ('004_tenant_schema_isolation', 'Provision strict per-project tenant_<id> PostgreSQL schema isolation separate from core platform tables'),
  ('005_hash_session_tokens', 'Store SHA-256 digest in sessions.token instead of plaintext tokens'),
  ('006_shared_key_usage_metering', 'Add tokens_used and estimated_cost_usd metering columns to shared_key_usage'),
  ('007_skills_system', 'Add CARMEN Skill Intelligence System tables'),
  ('008_skill_install_history', 'Add skill_install_history audit table'),
  ('009_auth_email_canonical_and_indexes', 'Add indexed email_canonical column on users, missing provider_keys/sessions indexes, and version blob deduplication table'),
  ('010_engineering_workflows_and_memory', 'Add persisted engineering workflows, DAG workflow tasks, and structured project architecture/code/error memory tables'),
  ('011_git_and_locked_paths', 'Add projects.locked_paths_json for AI file locking plus user_github_tokens and project_git_remotes tables'),
  ('012_project_mcp_servers', 'Add project_mcp_servers table and project index for persistent MCP server configs'),
  ('013_provider_key_ollama_options', 'Add provider_keys.ollama_options_json column to persist Ollama model parameters for server-saved keys'),
  ('014_workflow_execution_leases', 'Add workflow_execution_leases table for cross-instance distributed workflow lease coordination and stale-lease recovery'),
  ('015_security_and_session_hardening', 'Add users.sessions_revoked_at for global session/preview revocation, project_mcp_servers.approved_tool_hashes_json for MCP rug-pull defense, and deployments ordering index'),
  ('016_admin_rbac_and_platform_settings', 'Add users.role and users.is_active plus platform_provider_keys, platform_settings, and admin_audit_logs tables'),
  ('017_password_reset_tokens', 'Add password_reset_tokens table storing SHA-256 hashed single-use password reset tokens'),
  ('018_user_deploy_tokens', 'Add user_deploy_tokens table storing AES-256-GCM encrypted per-user deployment provider tokens')
ON CONFLICT (version) DO NOTHING;

-- Core platform tables remain strictly in the platform schema (`users`, `sessions`, `projects`, `provider_keys`).
-- Project-generated application databases are provisioned in isolated schemas named `tenant_<safe_project_id>`.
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
