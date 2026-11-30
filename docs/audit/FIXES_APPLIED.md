# CARMEN — Fixes Applied (`docs/audit/FIXES_APPLIED.md`)

## Phase A Repairs (Committed in `f3822d2221db817f7cbafeab33c834a5ba84c8de`)

1. **Security & Isolation Hardening**:
   - `server/security.ts`: Blocked `VACUUM` in `validateSqlSchemaSafe`; extended `isPrivateOrReservedIp` for IPv6 translated/compatible/`fec0::/10`; added secret keys to `RUNTIME_SECRET_ENV_KEYS`.
   - `server/git/gitService.ts`: Added `assertSafeWorkspaceGitConfig`, confined `-c` flags, `--no-ext-diff --no-textconv` on `git diff`, symlink unlink in `ensureSafeGitignore`, raised `MAX_IMPORT_FILES` to `1000`.
   - `server/runtime/isolation.ts`, `server/mcp/client.ts`, `Dockerfile`, `docker-compose.yml`: Added `setpriv` cap-drop in non-root fallback, `stdinPipe` for sandboxed MCP stdio, read-only `/app` with `node`-owned `/app/data`, `cap_drop: [ALL]`, installed `git`.
   - `server/runtime/sandbox.ts`, `server/runtime/backendRuntime.ts`, `server/runtime/preview.ts`: Blocked aliased URL & unscoped `owner/repo` npm specs; synchronous command slot reservation; symlink checks before esbuild/launcher writes; fixed HTTP 204/205/304 bridge response & HTML comment injection.
   - `server/db/postgres.ts`, `server/db/client.ts`, `server/db/postgres-schema.sql`, `server/mcp/manager.ts`: Hardened `validateTenantQuerySql` (21 core tables), added `AsyncLocalStorage` transaction propagation + `SAVEPOINT` in Postgres client, aligned `project_mcp_servers` booleans via `dbBool`.
   - `server/skills/*`: Word-boundary single-word triggers, `MAX_TOTAL_SKILL_PROMPT_CHARS = 6_000`, added `DATABASE` to `ELEVATED_PERMISSIONS`, fixed `setUserSkillEnabled`, `setProjectSkillConfig`, `rollbackSkillVersion`, `revokeSkillTrust`, YAML scalar sanitization, macOS ZIP metadata filtering.
2. **Providers, Token Optimization, Agent Lifecycle & Ollama**:
   - `server/providers/localProviders.ts`, `catalog.ts`, `src/lib/browserLocalOllama.ts`, `SettingsView.tsx`, `AuthView.tsx`, `App.tsx`, `WorkspaceView.tsx`, `ChatPanel.tsx`: Full OpenAI-compatible `tool_calls` streaming for Ollama/LM Studio, keyless sentinel skipping, `$0`/free pricing, live `/api/providers/local/health`, Browser-Direct fallback for remote CARMEN, live streaming token counter & per-message token/cost display.
   - `server/providers/anthropic.ts`, `gemini.ts`, `openaiCompatible.ts`: Anthropic prompt caching & learned `max_tokens`, Gemini `thoughtsTokenCount` & anchored status regex, OpenAI-compatible unindexed tool_call fix & atomic validation.
   - `server/agent/orchestrator.ts`, `workflowStateMachine.ts`, `codeMemory.ts`, `server.ts`: Lossless `optimizeLoopMessagesForTokens`, atomic `compactLoopMessages` before route normalization, system prompt & read-tool caches, `alreadyVerifiedPostMutation` full-check enforcement, single-cycle `failedVerificationCycles`, truncation stagnation & repeated-read loop guards, synchronous `/chat` admission lock, workflow shared-key metering & `verified_fail` failure propagation, parallel `/api/providers/models`, binary ZIP quota, `authRateLimiter` on account deletion, shutdown idempotency guard, `loginFailureBuckets` sweep.
   - Frontend bug fixes: fail-closed `PreviewPane` `bridgeNonce`, `WorkspaceView` `activeStreamIdRef` & multi-line SSE parser & `$`-safe visual edit replacer & non-vision image reset, `CodePane` dirty-tab confirm & case-insensitive Replace All, `CustomSelect` `nonInteractive` `TierBadge`, `HomeView` `hasValidKey`, `GitModal`/`WorkflowModal`/`ToastContainer` `busy` & URL scheme checks.

## Phase B Refinement Repairs (Uncommitted Workspace Modifications Pending Authorization)

1. **`server/providers/coarena.ts`** (`[P1]`):
   - *Root Cause*: `CoarenaAdapter.chatStream` still used `tc.index ?? 0` (colliding multiple unindexed tool calls) and yielded each `tool_call` before validating subsequent ones; `discoveredCapabilities` map was unbounded and `capabilities()` was called twice.
   - *Modification*: Added distinct unindexed tool-call slot allocation, atomic validation of all pending calls before yielding, 2,000-entry bound on `discoveredCapabilities`, and reused resolved `caps`.
   - *Regression Test*: Added test in `server/masterAudit.regression.test.ts` (verified PASS in `npm run test:unit`, `182/182`).
2. **`src/components/ErrorBoundary.tsx`, `src/main.tsx`, `src/App.tsx`** (`[P1]`):
   - *Root Cause*: Zero React ErrorBoundaries existed anywhere in `src/`, causing uncaught component exceptions to white-screen the app.
   - *Modification*: Added bilingual, accessible `ErrorBoundary` wrapping root `<App />` and route-scoped `<WorkspaceView>` (keyed by `activeProjectId`).
   - *Verification*: `npm run typecheck`, `npm run lint`, and `npm run build` PASS.
3. **`src/components/HomeVelocityChart.tsx`, `src/components/HomeView.tsx`** (`[P2]`):
   - *Root Cause*: Static `recharts` import in `HomeView.tsx` inflated the initial SPA entry chunk (`index-*.js`) to `786 KB`.
   - *Modification*: Extracted `HomeVelocityChart.tsx` and lazy-loaded via `React.lazy` + `Suspense`.
   - *Verification*: Measured `index-*.js` dropped from **`786 KB` to `386 KB` (`-50.9%`)** with `npm run build` PASS.
4. **`server/runtime/sandbox.ts`, `server/runtime/preview.ts`** (`[P2]`):
   - *Root Cause*: Direct runtime circular dependency `sandbox.ts <-> preview.ts` via `invalidatePreviewCache`.
   - *Modification*: Replaced static import with `registerPreviewCacheInvalidator()` hook registered by `preview.ts` on load.
   - *Verification*: Runtime value-only circular dependency check dropped from `1` to **`0`**; all `test:unit`, `test:integration`, `test:acceptance` PASS.
5. **`server/mcp/manager.ts`, `server/db/postgres-schema.sql`** (`[P2]`):
   - *Root Cause*: `project_mcp_servers` queried by `project_id` on every turn lacked an index.
   - *Modification*: Added `CREATE INDEX IF NOT EXISTS idx_project_mcp_servers_project ON project_mcp_servers(project_id);` in both runtime DDL and PostgreSQL schema.
   - *Verification*: `test:unit` (including `mcp.test.ts` & `postgres.test.ts`) and `test:security` PASS.
