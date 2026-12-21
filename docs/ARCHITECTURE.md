# CARMEN — Production Web AI App Builder Architecture

> **Product Scope**: Full-Stack Web AI Application Builder (React/Vite/TypeScript/Tailwind + Node.js/Express Backend + PostgreSQL 16+). Android APK Builder is explicitly out of scope and excluded.

---

## 1. High-Level System Architecture

```mermaid
flowchart TD
  UI["React 19 + Vite Workspace UI<br/>ChatPanel · Monaco CodePane · PreviewPane + Visual Inspector · Terminal · Database · GitModal · WorkflowModal · DeployModal"]
  API["Express API Server (server.ts + server/middleware/* + server/routes/*)<br/>Auth · Change-Password & Logout-All · Rate Limiter · CSRF · Quotas · 12 Domain Route Modules · SSE Streaming"]
  ORCH["AI Agent Orchestrator (server/agent/orchestrator.ts + policy/session/snapshot/compaction/toolExecutor)<br/>Plan/Build Modes · 23 Canonical Tools · Locked-Paths Guard · Oscillation Breaker · Auto-Verify & Rollback-on-Regression"]
  WF["Engineering Workflow Engine (server/agent/workflowEngine.ts)<br/>DAG Scheduler · CAS State Machine · 12 Roles · Checkpoints · Cancellation"]
  AST["AST Project Intelligence (server/agent/codeMemory.ts, astIndexer.ts, astGraph.ts)<br/>TS Compiler API · Symbols · Imports · Routes · PostgreSQL DDL Tables · Budgeted Context"]
  PROV["Multi-Provider Adapter & Router (server/providers/*, router.ts)<br/>9 Providers (incl. Coarena & Local Ollama/LM Studio) · BYOK Vault · Fallback Circuit Breaker"]
  MCP["Project MCP Subsystem (server/mcp/*)<br/>Streamable HTTP/SSE + OS-Sandboxed Stdio · Hash-Pinned Approval Gates · Encrypted Vault"]
  SAND["Pluggable Runtime & Sandbox (server/runtime/runtimeAdapter.ts, sandbox.ts, backendRuntime.ts)<br/>IsolatedSandbox (Docker/Podman/Namespace) · RemoteRunner · PostgreSQL 16+ Tenant Schemas"]
  PREV["Sandboxed Live Preview & Browser Verifier (server/runtime/preview.ts, browserVerifier.ts)<br/>Opaque-Origin iframe · Nonce Bridge · Revocable Tokens · Visual Inspector · Isolated Headless Chromium Verify"]
  GIT["Workspace Git & GitHub Engine (server/git/gitService.ts)<br/>Confined git CLI · Pre-Commit Review · Encrypted PAT Vault · Branch/Diff/Commit/Rollback/PR"]
  DEP["Deployment Adapters (server/deploy/adapters.ts)<br/>Vercel · Netlify · Cloudflare Pages · Render · Self-Hosted Docker (PostgreSQL 16 Compose)"]
  DB[("PostgreSQL 16+ Only (Platform + Per-Project Tenant Schemas)<br/>Migrations 001–018 · Content-Addressed Blobs")]

  UI <--> API
  API --> ORCH
  API --> WF
  API --> GIT
  API --> DEP
  API --> MCP
  ORCH <--> AST
  ORCH <--> PROV
  ORCH <--> SAND
  ORCH <--> MCP
  WF <--> ORCH
  WF <--> AST
  SAND <--> PREV
  API <--> DB
  ORCH <--> DB
  WF <--> DB
  GIT <--> DB
  MCP <--> DB
```

---

## 2. Core Engineering Subsystems

### 2.1 AI Agent Orchestrator & Security Core (`server/agent/*`, `server/security/*`)
- **Modular Agent Core**: `orchestrator.ts` coordinates the turn loop while delegating cleanly to `orchestratorPolicy.ts`, `sessionState.ts`, `versionSnapshots.ts`, `contextCompaction.ts`, `contextPreflight.ts`, `turnFinalization.ts`, and `toolExecutor.ts` (0 circular dependencies). Security primitives are organized into `server/security/{vault,ssrf,redaction,paths,tokens,csrf}.ts` behind the `server/security.ts` barrel.
- **Modes**: `build` (full tool calling + structured fallback parser) and `discuss` (read-only analysis).
- **23 Canonical Tools (`server/agent/toolRegistry.ts`)**: `list_files`, `read_file`, `search_files`, `write_file`, `edit_file`, `delete_file`, `create_directory`, `update_project_memory`, `inspect_dependencies`, `workspace_diff`, `validate_project`, `build_project`, `run_tests`, `read_logs`, `run_command`, `install_dependencies`, `rollback_checkpoint`, `query_code_index`, `inspect_runtime`, `verify_browser`, `check_migrations`, `web_search`, `web_fetch` (plus approved hash-pinned dynamic `mcp__<server>__<tool>` tools).
- **Persisted File Lock Guard**: `checkProjectPathLockedAsync()` enforces `projects.locked_paths_json` on `write_file`, `edit_file`, and `delete_file`, returning `FILE_LOCKED` on exact or parent-directory lock matches.
- **Auto-Verification & Rollback-on-Regression**: After file mutations, runs build/typecheck/test verification. Before repair cycles, captures `preRepairSnapshot`; if a repair attempt increases the verification failure count (`nextFailureCount > lastVerificationFailureCount`), restores `preRepairSnapshot` automatically (`[ROLLBACK_ON_REGRESSION]`) and warns the model to retry safely.
- **Loop & Budget Guards**: Enforces per-turn token budget (`MAX_TURN_TOKENS`), wall-clock timeout (`MAX_TURN_DURATION_MS`), identical failing tool call breaker (`MAX_IDENTICAL_FAILING_CALLS = 3`), cross-mutation oscillation circuit breaker (period 2/3 repeating cycles), and per-file/per-project storage quotas (with unrestricted local policy for Ollama).

### 2.2 Multi-Stage Engineering Workflow Engine (`server/agent/workflowEngine.ts`)
- **12 Engineering Roles (`server/agent/roles.ts`)**: `product_architect`, `database_engineer`, `backend_engineer`, `frontend_engineer`, `security_engineer`, `qa_engineer`, `debugger`, `devops_engineer`, `research_engineer`, `performance_engineer`, `integration_engineer`, `code_reviewer` — enforced fail-closed at tool execution time.
- **State Machine**: Deterministic state transitions with optimistic Compare-And-Swap (`__revision`), HMAC-attested tool verification evidence, crash-recovery resume (`prepareStateMachineResume`), real-time `AbortController` cancellation (`cancelEngineeringWorkflowAsync`), and checkpoint rollback (`POST /api/projects/:id/workflows/:workflowId/rollback`).
- **DAG Execution**: `POST /api/projects/:id/workflows/:workflowId/execute` resolves the user's configured provider/model (never fabricating mock runs), enforces per-task shared-key quota accounting, loads `projects.locked_paths_json`, and executes ready task batches in parallel (with file-lock conflict avoidance) via `runAgentTurn` with role-scoped prompts and automatic checkpoints.
- **Frontend UI**: [`WorkflowModal.tsx`](../src/components/workspace/WorkflowModal.tsx) exposes plan creation, execution, resume, cancel, rollback, telemetry metrics, verified tool gate badges, and live AST Code Memory inspection.

### 2.3 AST-Based Project Intelligence (`server/agent/codeMemory.ts`, `astIndexer.ts`, `astGraph.ts`)
- Parses TypeScript/JavaScript via the TypeScript Compiler API (`ts.createSourceFile`) with incremental hash-based reuse (including `export default <Identifier>` `ExportAssignment` support).
- Indexes file-level symbols (functions, classes, interfaces, types, enums), imports/exports, cross-file dependency graphs, Express/API route definitions, and PostgreSQL DDL table definitions.
- `retrieveIntelligentContext()` ranks and packs relevant files/symbols within strict token/character budgets for orchestrator and workflow task prompts.

### 2.4 Isolated Runtime, Live Preview, Browser Verifier & Visual Element Inspector (`server/runtime/*`)
- **Sandbox Execution**: Docker/Podman/Linux-namespace OS-level isolation (`osLevelIsolation: true`) with workspace path confinement, command allowlist/denylist validation, and resource limits.
- **Backend Server Lifecycle (`server/runtime/backendRuntime.ts`)**: Managed per-project Node/Express server controls (`Start` / `Restart` / `Stop`) surfaced directly in `TerminalPane.tsx`.
- **Per-Project PostgreSQL 16+ Tenant Schema**: Each generated app gets an isolated PostgreSQL schema (`tenant_<projectId>`) with `REVOKE ALL ON SCHEMA ... FROM PUBLIC`, `SET LOCAL search_path`, `SET LOCAL statement_timeout`, `SET LOCAL lock_timeout`, and strict SQL validation (`validateTenantQuerySql`). Legacy SQLite DDL syntax in user `schema.sql` is translated safely by `normalizeLegacyProjectSchemaSql`.
- **Live Preview Engine (`server/runtime/preview.ts`)**:
  - Serves projects inside opaque-origin sandboxed iframes (`sandbox="allow-scripts allow-forms allow-downloads"`) authenticated via HMAC-signed revocable tokens (`X-Carmen-Preview-Token` with `iat` checked against `users.sessions_revoked_at`) and HttpOnly path-scoped session cookies.
  - Nonce-authenticated `postMessage` bridge proxies `/api/*` requests and image assets safely.
  - **Visual Element Inspector**: Injected nonce-bound script handles `carmen-preview-inspect-mode`, highlights hovered elements, surfaces computed style chips (`color`, `bg`, `font`, `padding`), and supports both direct source-code sync and enriched "Edit with AI" handoff.
- **Autonomous Isolated Headless Browser Verifier (`server/runtime/browserVerifier.ts`)**: Runs generated apps in isolated Headless Chromium (zero `carmen_session` cookies, strict external/SSRF network blocking) via `verify_browser` agent tool and `POST /api/projects/:id/verify-browser` ("Verify App" button in `PreviewPane.tsx`), returning honest `PASS | FAIL | BLOCKED` diagnostics.

### 2.5 Workspace Git & GitHub Engine (`server/git/gitService.ts`)
- Executes real `git` CLI via `execFile('git', ...)` (zero shell interpolation) with strict workspace confinement (`GIT_CEILING_DIRECTORIES`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `-c core.hooksPath=/dev/null -c core.symlinks=false -c protocol.file.allow=never`).
- Stores user GitHub Personal Access Tokens encrypted at rest in `user_github_tokens` (AES-256-GCM vault); tokens are never returned to the frontend and are passed only via ephemeral `http.https://github.com/.extraheader` on network operations.
- Supports repository import (`POST /api/projects/import-github`), status, diff, automated Pre-Commit Review (`GET /api/projects/:id/git/review` wired into `GitModal.tsx`), commit (explicitly excluding `.env*`), branch create/checkout, commit rollback, remote connect, pull (with real `UU` merge conflict reporting), push (requiring explicit `confirmed: true`), and GitHub PR creation via SSRF-protected `safeOutboundFetch`.

### 2.6 Database & Migrations (`server/db/*`)
- **PostgreSQL 16+ Only**: Both CARMEN platform tables (`public`) and per-project tenant sandboxes (`tenant_<projectId>`) run strictly on PostgreSQL (`pg`) via `DATABASE_URL` (fail-closed if unset; zero active SQLite runtime). A read-only legacy importer ([`scripts/migrate-sqlite-to-postgres.ts`](../scripts/migrate-sqlite-to-postgres.ts)) is retained exclusively for one-shot migration from legacy `carmen.db` files.
- Idempotent, reversible numbered PostgreSQL migrations `001` through `018_user_deploy_tokens` in [`server/db/postgresMigrations.ts`](../server/db/postgresMigrations.ts) and canonical schema [`server/db/postgres-schema.sql`](../server/db/postgres-schema.sql).
- Version snapshots use content-addressed blob deduplication (`project_version_blobs`) serialized per project with `pg_advisory_xact_lock`.

### 2.7 Deployment Adapters (`server/deploy/adapters.ts`)
- Supports **Vercel**, **Netlify**, **Cloudflare Pages**, **Render** (REST API v1 deploy trigger & status polling), and **Self-Hosted Docker** (persists `Dockerfile`, PostgreSQL 16 `docker-compose.yml`, and `.dockerignore` into `project_files` for immediate ZIP export).
- Automatically runs `npm run build` in the sandbox when `scripts.build` is present, rejects custom Node.js backends on static-only hosting targets, strips secrets/dev artifacts, validates cloud deployment URLs, and polls remote deployment status until terminal `READY`/`ERROR` (with fast-fail on HTTP 401/403/404).

### Audit Notes (Master Engineering Audit)
- **Token efficiency**: Anthropic prompt caching (`cache_control: ephemeral` on system prompt & last tool, per-model learned `max_tokens`), word-boundary skill trigger matching with a 6,000-char aggregate skill prompt cap, atomic tool-group dropping in `compactLoopMessages`, and unchanged-index short-circuit in `refreshProjectCodeIndexAsync`.
- **Verification gate**: auto-verification only skips when every applicable check (`validate_project`, `build_project`, `run_tests`) passed after the last mutation; generic `run_command` no longer counts. Repair cycles count once per verification pass.
- **Local providers**: Ollama / LM Studio work keyless (sentinel key never forwarded), stream OpenAI-compatible and native Ollama NDJSON `tool_calls` (with immediate stream termination on `[DONE]`/`done:true`), and are priced at \$0. When CARMEN is hosted remotely, the browser can talk to the user's own Ollama directly (`src/lib/browserLocalOllama.ts`); Ollama must allow the CARMEN origin via `OLLAMA_ORIGINS`.
