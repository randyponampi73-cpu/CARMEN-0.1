# CARMEN — Implementation Progress Tracker

- **Start Baseline**: `main` @ `5eb8ab1` (`232/232` tests passing across 12 gates)
- **Current Verified State**: `248/248` tests passing across **14/14 verification gates** (`0` failed, `0` skipped, `typecheck` + `lint` + `build` + 11 test suites green)

| Track | Deliverable | Status | Verification Evidence |
|---|---|---|---|
| Phase 0 | `docs/ENGINEERING_GAP_ANALYSIS.md`, `docs/IMPLEMENTATION_ROADMAP.md` | **COMPLETED** | Verified against live codebase; caught false `WS-13` doc claim |
| GAP-1 | Migration `011_git_and_locked_paths` (SQLite + PostgreSQL) + Orchestrator `FILE_LOCKED` enforcement + `PATCH /api/projects/:id` `lockedPaths` + `CodePane.tsx` Lock/Unlock UI | **COMPLETED** | `npm run test:git` (5/5), `npm run test:unit` (155/155), `npm run test:competitive` Scenario 9 |
| GAP-2 | Orchestrator Rollback-on-Regression (`preRepairSnapshot`) + `POST /api/projects/:id/workflows/:workflowId/execute` + `WorkflowModal.tsx` (Workflows + AST Memory UI) | **COMPLETED** | `npm run typecheck`, `npm run lint`, `npm run build`, `npm run test:acceptance` (2/2) |
| GAP-3 | `.github/workflows/ci.yml` Gate 6 adding `test:git`, `test:competitive`, and `test:acceptance` | **COMPLETED** | `.github/workflows/ci.yml:100-108` + local execution of all 3 suites PASS |
| GAP-4 | `server/git/gitService.ts` + `/api/github/connection`, `/api/projects/import-github`, `/api/projects/:id/git/*` + `GitModal.tsx` + `ProjectsView.tsx` Import GitHub + `server/git/gitService.test.ts` | **COMPLETED** | `npm run test:git` (5/5), `npm run typecheck`, `npm run lint`, `npm run build` |
| GAP-5 | Nonce-authenticated Visual Element Inspector bridge (`server/runtime/preview.ts`) + `PreviewPane.tsx` Inspect toolbar & Inspector Bar + `WorkspaceView.tsx` source-synced direct edit & AI handoff | **COMPLETED** | `npm run test:git` Test 5, `npm run test:competitive` Scenario 1, `npm run test:e2e` (5/5) |
| GAP-6 | Global Find-and-Replace (skipping locked paths) + File Lock badges/context menu in `CodePane.tsx` | **COMPLETED** | `npm run typecheck`, `npm run lint`, `npm run build`, `npm run test:e2e` (5/5) |
| GAP-7 | 10-Scenario Competitive Benchmark (`server/agent/competitiveBenchmark.test.ts` + `docs/COMPETITIVE_BENCHMARK.md`) | **COMPLETED** | `npm run test:competitive` (11/11 PASS, 10/10 scenarios verified) |
| Docs | `docs/ARCHITECTURE.md`, `docs/SECURITY_REVIEW.md`, `docs/COMPETITIVE_BENCHMARK.md`, `docs/AUDIT.md` sync | **COMPLETED** | All living docs aligned with verified code & test evidence |
