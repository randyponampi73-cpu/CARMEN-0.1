# CARMEN — Implementation Roadmap

- **Baseline**: `main` @ `5eb8ab1`
- **Scope**: Web Full-Stack AI App Builder (**Android APK Builder permanently out of scope**)

## P0 — Critical Foundation & Verification Integrity
1. **GAP-1 (`locked_paths` End-to-End)**:
   - SQLite & PostgreSQL migration `010_git_and_locked_paths` (`projects.locked_paths_json`, `user_github_tokens`).
   - Enforce `locked_paths` in `server/agent/orchestrator.ts` (`write_file`, `edit_file`, `delete_file`) and `server/agent/workflowEngine.ts`.
   - Expose `lockedPaths` in `GET /api/projects/:id/workspace` and `PATCH /api/projects/:id`.
2. **GAP-2 (Agent Rollback-on-Regression & Executable Persisted Workflows)**:
   - Strengthen `orchestrator.ts` post-mutation verification & rollback-on-regression when repair fails or worsens verification errors.
   - Add `POST /api/projects/:id/workflows/:workflowId/execute` in `server.ts` invoking real `executeEngineeringWorkflowAsync` with live persisted state-machine evidence.
   - Add `WorkflowModal` in `WorkspaceView.tsx` to inspect, create, resume, cancel, and rollback persisted engineering workflows + view AST code memory metrics.
3. **GAP-3 (CI Gate Completeness)**:
   - Add `test:acceptance`, `test:git`, and `test:competitive` to `.github/workflows/ci.yml` and `package.json`.

## P1 — Core Product Capabilities (Bolt.new / v0.app Parity Track)
4. **GAP-4 (Real Git & GitHub Workflow Engine)**:
   - `server/git/gitService.ts`: confined `execFile('git', ...)` engine with `GIT_CEILING_DIRECTORIES`, `core.hooksPath=/dev/null`, branch/commit/diff/log/rollback/conflict detection, encrypted server-side GitHub PAT storage, SSRF-safe GitHub import (`clone`), push/pull, and PR creation (`POST /repos/:owner/:repo/pulls`).
   - API routes under `/api/github/connection`, `/api/projects/import-github`, `/api/projects/:id/git/*`.
   - `src/components/workspace/GitModal.tsx` + GitHub import modal in `ProjectsView.tsx`.
   - `server/git/gitService.test.ts` testing real git operations, security boundaries, and HTTP routes.
5. **GAP-5 (Visual Element Inspector & Source-Synced Visual Editing)**:
   - Nonce-verified element selection mode inside `server/runtime/preview.ts` runtime bridge.
   - Visual Edit toolbar & source-patching inspector bar in `PreviewPane.tsx` + `WorkspaceView.tsx` (direct persistent source edit + targeted AI edit handoff).
6. **GAP-6 (Workspace Editor Global Find-and-Replace & Lock Controls)**:
   - Global Find-and-Replace panel in `CodePane.tsx` search sidebar.
   - File lock/unlock toggle in `CodePane.tsx` explorer connected to `projects.locked_paths_json`.
7. **GAP-7 (10-Scenario Competitive Benchmark Framework)**:
   - `server/agent/competitiveBenchmark.test.ts` covering all 10 scenarios with real SQLite/preview/sandbox/AST checks.
   - `docs/COMPETITIVE_BENCHMARK.md` documenting factual CARMEN scores vs `NOT TESTED` external competitors.

## P2 — Future Infrastructure Scale (Post-Single-Instance)
8. Remote sandbox worker pool (gVisor/Firecracker/Docker VM) for Cloud Run `max-instances > 1`.
9. External object storage (GCS/S3) for binary workspace assets + Redis Pub/Sub for distributed agent session cancellation.
10. Unix-socket bridging for `egressProxy` inside `--network bridge` containers.
11. Live external LLM benchmark evaluation harness once API credentials are configured in CI/staging.
