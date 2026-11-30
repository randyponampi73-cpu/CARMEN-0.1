# CARMEN — Production Web AI App Builder Architecture

> **Product Scope**: Full-Stack Web AI Application Builder (React/Vite/TypeScript/Tailwind + Node.js/Express Backend + SQLite/PostgreSQL). Android APK Builder is explicitly out of scope and excluded.

---

## 1. High-Level System Architecture

```mermaid
flowchart TD
  UI["React 19 + Vite Workspace UI<br/>ChatPanel · Monaco CodePane · PreviewPane + Visual Inspector · Terminal · Database · GitModal · WorkflowModal · DeployModal"]
  API["Express API Server (server.ts)<br/>Auth · Rate Limiter · CSRF · Quotas · SSE Streaming"]
  ORCH["AI Agent Orchestrator (server/agent/orchestrator.ts)<br/>Plan/Build Modes · Tool Loop · Locked-Paths Guard · Auto-Verify & Rollback-on-Regression"]
  WF["Engineering Workflow Engine (server/agent/workflowEngine.ts)<br/>DAG Scheduler · CAS State Machine · Roles · Checkpoints · Cancellation"]
  AST["AST Project Intelligence (server/agent/codeMemory.ts, astIndexer.ts, astGraph.ts)<br/>TS Compiler API · Symbols · Imports · Routes · SQL Tables · Budgeted Context"]
  PROV["Multi-Provider Adapter & Router (server/providers/*, router.ts)<br/>BYOK Encrypted Vault · Capability Routing · Fallback Circuit Breaker"]
  SAND["Isolated Sandbox & Runtime (server/runtime/sandbox.ts, backendRuntime.ts)<br/>Docker Container Driver + Process Fallback · Tenant SQLite DB"]
  PREV["Sandboxed Live Preview (server/runtime/preview.ts)<br/>Opaque-Origin iframe · HMAC Token · Nonce PostMessage Bridge · Visual Inspector"]
  GIT["Workspace Git & GitHub Engine (server/git/gitService.ts)<br/>Confined git CLI · Encrypted PAT Vault · Branch/Diff/Commit/Rollback/Pull/Push/PR"]
  DEP["Deployment Adapters (server/deploy/adapters.ts)<br/>Vercel · Netlify · Cloudflare Pages · Self-Hosted Docker"]
  DB[("SQLite (default) / PostgreSQL (dual-driver)<br/>Migrations 001–011 · Content-Addressed Blobs")]

  UI <--> API
  API --> ORCH
  API --> WF
  API --> GIT
  API --> DEP
  ORCH <--> AST
  ORCH <--> PROV
  ORCH <--> SAND
  WF <--> ORCH
  WF <--> AST
  SAND <--> PREV
  API <--> DB
  ORCH <--> DB
  WF <--> DB
  GIT <--> DB
```

---

## 2. Core Engineering Subsystems

### 2.1 AI Agent Orchestrator (`server/agent/orchestrator.ts`)
- **Modes**: `build` (full tool calling + structured fallback parser) and `discuss` (read-only analysis).
- **Tools**: `list_files`, `read_file`, `search_files`, `write_file`, `edit_file`, `delete_file`, `create_directory`, `inspect_dependencies`, `workspace_diff`, `validate_project`, `build_project`, `run_tests`, `read_logs`, `run_command`, `rollback_checkpoint`.
- **Persisted File Lock Guard**: `checkProjectPathLockedAsync()` enforces `projects.locked_paths_json` on `write_file`, `edit_file`, and `delete_file`, returning `FILE_LOCKED` on exact or parent-directory lock matches.
- **Auto-Verification & Rollback-on-Regression**: After file mutations, runs build/typecheck/test verification. Before repair cycles, captures `preRepairSnapshot`; if a repair attempt increases the verification failure count (`nextFailureCount > lastVerificationFailureCount`), restores `preRepairSnapshot` automatically (`[ROLLBACK_ON_REGRESSION]`) and warns the model to retry safely.
- **Loop & Budget Guards**: Enforces per-turn token budget (`MAX_TURN_TOKENS`), wall-clock timeout (`MAX_TURN_DURATION_MS`), identical failing tool call breaker (`MAX_IDENTICAL_FAILING_CALLS = 3`), and per-file/per-project storage quotas.

### 2.2 Multi-Stage Engineering Workflow Engine (`server/agent/workflowEngine.ts`)
- **State Machine**: Deterministic state transitions with optimistic Compare-And-Swap (`__revision`), crash-recovery resume (`prepareStateMachineResume`), real-time `AbortController` cancellation (`cancelEngineeringWorkflowAsync`), and checkpoint rollback (`POST /api/projects/:id/workflows/:workflowId/rollback`).
- **DAG Execution**: `POST /api/projects/:id/workflows/:workflowId/execute` resolves the user's configured provider/model (never fabricating mock runs), loads `projects.locked_paths_json`, and executes ready task batches via `runAgentTurn` with role-scoped prompts and automatic checkpoints.
- **Frontend UI**: [`WorkflowModal.tsx`](file:///home/antigravity/randyponampi73-cpu/Carmen1/src/components/workspace/WorkflowModal.tsx) exposes plan creation, execution, resume, cancel, rollback, and live AST Code Memory inspection.

### 2.3 AST-Based Project Intelligence (`server/agent/codeMemory.ts`, `astIndexer.ts`, `astGraph.ts`)
- Parses TypeScript/JavaScript via the TypeScript Compiler API (`ts.createSourceFile`) with incremental hash-based reuse.
- Indexes file-level symbols (functions, classes, interfaces, types, enums), imports/exports, cross-file dependency graphs, Express/API route definitions, and SQLite/PostgreSQL DDL table definitions.
- `retrieveIntelligentContext()` ranks and packs relevant files/symbols within strict token/character budgets for orchestrator and workflow task prompts.

### 2.4 Isolated Runtime, Live Preview & Visual Element Inspector (`server/runtime/*`)
- **Sandbox Execution**: Docker-based OS-level isolation (`osLevelIsolation: true` when Docker daemon is available) with workspace path confinement, command allowlist/denylist validation, and resource limits.
- **Per-Project Tenant SQLite**: Each generated app gets an isolated SQLite database validated against dangerous SQL directives (`ATTACH`, `PRAGMA`, `load_extension`).
- **Live Preview Engine (`server/runtime/preview.ts`)**:
  - Serves projects inside opaque-origin sandboxed iframes (`sandbox="allow-scripts allow-forms allow-downloads"`) authenticated via HMAC-signed tokens (`X-Carmen-Preview-Token`) and HttpOnly path-scoped session cookies.
  - Nonce-authenticated `postMessage` bridge proxies `/api/*` requests and image assets safely.
  - **Visual Element Inspector**: Injected nonce-bound script handles `carmen-preview-inspect-mode`, highlights hovered elements, and emits `carmen-preview-element-selected`. [`PreviewPane.tsx`](file:///home/antigravity/randyponampi73-cpu/Carmen1/src/components/workspace/PreviewPane.tsx) and [`WorkspaceView.tsx`](file:///home/antigravity/randyponampi73-cpu/Carmen1/src/components/WorkspaceView.tsx) support both deterministic direct source-code sync (`api.saveFile` + preview reload) and one-click "Edit with AI" prefill.

### 2.5 Workspace Git & GitHub Engine (`server/git/gitService.ts`)
- Executes real `git` CLI via `execFile('git', ...)` (zero shell interpolation) with strict workspace confinement (`GIT_CEILING_DIRECTORIES`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `-c core.hooksPath=/dev/null -c core.symlinks=false -c protocol.file.allow=never`).
- Stores user GitHub Personal Access Tokens encrypted at rest in `user_github_tokens` (AES-256-GCM vault); tokens are never returned to the frontend and are passed only via ephemeral `http.https://github.com/.extraheader` on network operations.
- Supports repository import (`POST /api/projects/import-github`), status, diff, commit (explicitly excluding `.env*`), branch create/checkout (synced back to `project_files`), commit rollback (with pre-rollback snapshot), remote connect, pull (with real `UU` merge conflict reporting), push (requiring explicit `confirmed: true`), and GitHub PR creation via SSRF-protected `safeOutboundFetch`.

### 2.6 Database & Migrations (`server/db/*`)
- Dual-driver architecture supporting SQLite (`node:sqlite`) by default and PostgreSQL (`pg`) via `DATABASE_URL`.
- Idempotent, reversible numbered migrations `001` through `011_git_and_locked_paths` across both [`server/db/migrations.ts`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/migrations.ts) and [`server/db/postgresMigrations.ts`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgresMigrations.ts).
- Version snapshots use content-addressed blob deduplication (`project_version_blobs`).

### 2.7 Deployment Adapters (`server/deploy/adapters.ts`)
- Supports **Vercel**, **Netlify**, **Cloudflare Pages**, and **Self-Hosted Docker**.
- Automatically runs `npm run build` in the sandbox when `scripts.build` is present, rejects custom Node.js backends on static-only hosting targets, strips secrets/dev artifacts, and polls remote deployment status until terminal `READY`/`ERROR`.

### Audit Notes (Master Engineering Audit)
- **Token efficiency**: Anthropic prompt caching (`cache_control: ephemeral` on system prompt & last tool, per-model learned `max_tokens`), word-boundary skill trigger matching with a 6,000-char aggregate skill prompt cap, atomic tool-group dropping in `compactLoopMessages`, and unchanged-index short-circuit in `refreshProjectCodeIndexAsync`.
- **Verification gate**: auto-verification only skips when every applicable check (`validate_project`, `build_project`, `run_tests`) passed after the last mutation; generic `run_command` no longer counts. Repair cycles count once per verification pass.
- **Local providers**: Ollama / LM Studio work keyless (sentinel key never forwarded), stream OpenAI-compatible `tool_calls`, and are priced at \$0. When CARMEN is hosted remotely, the browser can talk to the user's own Ollama directly (`src/lib/browserLocalOllama.ts`); Ollama must allow the CARMEN origin via `OLLAMA_ORIGINS`.
