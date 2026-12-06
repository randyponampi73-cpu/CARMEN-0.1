# CARMEN — Engineering Gap Analysis (Phase 0 Baseline Audit)

- **Audited Baseline**: Branch `main`, commit `5eb8ab1` (`fix: master engineering audit P0/P1/P2 security, DB, runtime, skills & UX repairs`)
- **Product Scope**: Web Full-Stack AI App Builder (**Android APK Builder explicitly excluded**)
- **Audit Method**: Direct inspection of all 257 workspace files, `package.json`, `.github/workflows/ci.yml`, `Dockerfile`, `docker-compose.yml`, `server.ts`, `server/**`, `src/**`, `shared/**`, and `skills/**`.

---

## 1. Capability Classification Matrix (Actual Code State at `5eb8ab1`)

| Domain | Status | Evidence (Actual Code) | Key Gap / Impact | Priority |
|---|---|---|---|---|
| **Core Auth, Sessions, RBAC, IDOR, CSRF, Rate Limiting** | **WORKING** | [`server.ts:582-810`](../server.ts#L582-L810), [`server/security.ts`](../server/security.ts), `test:integration` (30/30), `test:security` (10/10) | Strong multi-tenant foundation. Minor: `server.ts` is ~5,090 LOC monolith. | P2 |
| **Database Layer (SQLite + Postgres Compat)** | **WORKING (SQLite) / PARTIAL (PG)** | [`server/db.ts`](../server/db.ts), [`server/db/client.ts:95-215`](../server/db/client.ts#L95-L215), [`server/db/postgresMigrations.ts:391-434`](../server/db/postgresMigrations.ts#L391-L434) | SQLite serialized tx + SAVEPOINT verified; Postgres upgrade guard unit-tested, live PG requires `DATABASE_URL` (tested in CI Gate 8). Missing `locked_paths_json` & `github_tokens` schema. | P0/P1 |
| **Runtime, Sandbox & Backend Execution** | **WORKING (Single-Node)** | [`server/runtime/isolation.ts`](../server/runtime/isolation.ts), [`sandbox.ts`](../server/runtime/sandbox.ts), [`backendRuntime.ts`](../server/runtime/backendRuntime.ts) | Real Docker/Podman/`unshare` isolation + Unix socket backend bridge verified. Architectural limits: single-instance stateful; egress proxy binds `127.0.0.1` (unreachable from Docker bridge). | P1 |
| **Live Preview Engine** | **WORKING** | [`server/runtime/preview.ts:729-820`](../server/runtime/preview.ts#L729-L820), [`src/components/workspace/PreviewPane.tsx`](../src/components/workspace/PreviewPane.tsx) | Sandboxed Tailwind v4, esbuild, strict CSP, no URL tokens, sleep/wake lifecycle. **Missing**: Visual Element Inspector & source-synced visual editing (Phase 5.2). | P1 |
| **AI Agent Orchestration & Workflows** | **PARTIAL** | [`server/agent/orchestrator.ts`](../server/agent/orchestrator.ts), [`workflowEngine.ts`](../server/agent/workflowEngine.ts), [`workflowStateMachine.ts`](../server/agent/workflowStateMachine.ts), [`roles.ts`](../server/agent/roles.ts), [`selfHealing.ts`](../server/agent/selfHealing.ts) | `workflowEngine` + `workflowStateMachine` + `roles` + `selfHealing` pass acceptance tests, but `POST /api/projects/:id/workflows` (`server.ts:3731`) only creates plan rows (no execute route or Workspace UI), and `orchestrator.ts` does not auto-rollback on verification regression when repair worsens errors. | P0 |
| **AST Code Intelligence & Project Memory** | **WORKING** | [`server/agent/codeMemory.ts`](../server/agent/codeMemory.ts), [`astIndexer.ts`](../server/agent/astIndexer.ts), [`astGraph.ts`](../server/agent/astGraph.ts), [`monorepo.ts`](../server/agent/monorepo.ts) | TypeScript Compiler API AST indexer, dependency/call/impact graphs, budgeted context retrieval, per-turn cache. | P2 |
| **LLM Provider Abstraction & Routing** | **WORKING** | [`server/providers/`](../server/providers), [`server/agent/router.ts`](../server/agent/router.ts) | 7 providers, SSRF-safe fetch, health cooldowns, fallback engine, GPT-5 `max_completion_tokens`, deduplicated SSE usage. Live external provider E2E `NOT VERIFIED` without API keys. | P2 |
| **Workspace Editor & File Controls** | **PARTIAL** | [`src/components/workspace/CodePane.tsx`](../src/components/workspace/CodePane.tsx) | Monaco editor, file explorer, create/rename/delete, global search, diff modal, terminal. **Missing**: (1) Global Find-and-Replace; (2) Real `locked_paths` persistence, orchestrator enforcement, and UI lock toggle (claimed in `docs/AUDIT.md` WS-13, NOT actually implemented in DB/orchestrator/UI!). | P1 |
| **GitHub & Version Control (Phase 7)** | **NOT IMPLEMENTED** | `rg` across `server.ts`, `server/`, `src/` confirms **zero** Git/GitHub module, routes, token vault, or UI. | Major parity gap vs Bolt.new/v0.app: no git init/status/diff/branch/commit/rollback, no GitHub import, no push/pull/conflict detection, no PR creation. | P1 |
| **Design Intelligence & Visual Editing (Phase 5)** | **PARTIAL / NOT IMPLEMENTED** | Preview bridge in `server/runtime/preview.ts:1560-1700` handles fetch/asset/error only. | No visual element picker in preview iframe and no source-synced visual edit workflow. | P1 |
| **Deployment Engine (Phase 8)** | **WORKING** | [`server/deploy/adapters.ts`](../server/deploy/adapters.ts), [`src/components/workspace/DeployModal.tsx`](../src/components/workspace/DeployModal.tsx) | Self-hosted Docker/compose/Caddy/systemd + Vercel/Netlify/Cloudflare Pages adapters, rejects custom backends on static targets (`L420`), polls platform status (`L584`). Can surface architecture compatibility clearly in `DeployModal` UI before submit. | P2 |
| **Dynamic Skills & Tool Registry (Phase 10)** | **WORKING** | [`server/skills/`](../server/skills) (71 validated built-in skills), [`server/agent/toolRegistry.ts`](../server/agent/toolRegistry.ts) | Progressive disclosure, DAG composition, checksum demotion, authoritative project permission revocation, streaming ZIP defense. | P2 |
| **CI/CD Workflow Coverage (Phase 12)** | **PARTIAL** | [`.github/workflows/ci.yml:100-106`](../.github/workflows/ci.yml#L100-L106) | CI runs typecheck, lint, security, skills, unit, concurrency, reliability, benchmark, integration, build, Postgres, E2E, Docker smoke — **MISSING `npm run test:acceptance`** (enterprise workflow acceptance suite is NOT run in CI!). | P0 |
| **Competitive Benchmark Suite (Phase 13)** | **PARTIAL** | [`server/agent/benchmark.test.ts`](../server/agent/benchmark.test.ts) | Only 2 tests (5 sub-scenarios); lacks the required 10-scenario structured benchmark framework and `docs/COMPETITIVE_BENCHMARK.md`. | P1 |
| **Required Engineering Documentation** | **PARTIAL** | Only `docs/AUDIT.md` exists (`ls docs/`). | Missing `ENGINEERING_GAP_ANALYSIS.md`, `IMPLEMENTATION_ROADMAP.md`, `IMPLEMENTATION_PROGRESS.md`, `ARCHITECTURE.md`, `SECURITY_REVIEW.md`, `COMPETITIVE_BENCHMARK.md`. | P1 |

---

## 2. False Claims Caught by Actual Code Inspection

1. **`WS-13 locked_paths` (`docs/AUDIT.md:139`)**: Previously documented as present in `projects.locked_paths` and enforced in `orchestrator.ts`. Actual `rg -n "locked" server/agent/orchestrator.ts server/db.ts server/db/migrations.ts server/db/postgres-schema.sql` returned **0 matches** (`locked_paths` only existed as an in-memory parameter inside `FileLockCoordinator` in `workflowEngine.ts:144`).
2. **CI Acceptance Gate**: `npm run test` includes `test:acceptance`, but `.github/workflows/ci.yml` executes individual scripts and omitted `npm run test:acceptance`.

---

## 3. Concrete Repair & Upgrade Plan + Acceptance Criteria

| Gap ID | Priority | Scope | Acceptance Criteria |
|---|---|---|---|
| GAP-1 | **P0** | Persistent `locked_paths` (DB + API + `orchestrator.ts` + `workflowEngine.ts` + `CodePane.tsx`) | Locking a path persists across reloads, blocks `write_file`/`edit_file`/`delete_file` in agent turns with clear error, and toggles cleanly in UI. |
| GAP-2 | **P0** | Agent Self-Repair Rollback-on-Regression & Persisted Workflow Execution UI/API | Failed repair that leaves verification broken respects `CARMEN_ROLLBACK_ON_VERIFY_FAIL`, never marks `NOT RUN`/`BLOCKED` checks as `PASS`; `POST /api/projects/:id/workflows/:workflowId/execute` runs real persisted workflow + Workspace Workflow Panel shows live tasks/states/resume/cancel/rollback. |
| GAP-3 | **P0** | CI Pipeline Completeness (`.github/workflows/ci.yml`) | CI executes `test:acceptance`, `test:git`, and `test:competitive` in addition to all existing gates. |
| GAP-4 | **P1** | Real Workspace Git & GitHub Engine (`server/git/gitService.ts` + API + `GitModal.tsx` + `ProjectsView` GitHub Import + tests) | Real `git` init/status/diff/branch/checkout/commit/log/rollback inside confined workspace; encrypted server-side GitHub PAT (never exposed to frontend); real GitHub import, push/pull/conflict detection, and PR creation; dedicated security & functional test suite passing 100%. |
| GAP-5 | **P1** | Visual Element Inspector & Source-Synced Visual Editing (`preview.ts` + `PreviewPane.tsx` + `WorkspaceView.tsx`) | Nonce-verified preview inspect mode selects real DOM elements, matches source file, supports persistent source text/class updates + "Edit with AI" prefill; unit + integration verified. |
| GAP-6 | **P1** | Workspace Global Find-and-Replace (`CodePane.tsx`) | Users can search and replace across workspace files with preview count and persisted saves. |
| GAP-7 | **P1** | 10-Scenario Competitive Benchmark Framework (`server/agent/competitiveBenchmark.test.ts` + `docs/COMPETITIVE_BENCHMARK.md`) | All 10 required scenarios execute deterministically with real SQLite/preview/sandbox/AST checks and quantitative metrics; external Bolt.new/v0.app runs honestly marked `NOT TESTED`. |
| GAP-8 | **P1** | Complete Living Documentation (`docs/*`) | All 6 required docs written strictly from verified code & test outputs. |
