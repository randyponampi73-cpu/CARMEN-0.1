# CARMEN — Final Pre-Commit Independent Code Audit

- **Repository**: `/home/antigravity/randyponampi73-cpu/Carmen1`
- **Verified Git Baseline (`HEAD`)**: `5eb8ab16eb84ddc2eca6c8299f3a460f687e46a3`
- **Audit Scope**: All uncommitted local modifications (17 tracked files) and untracked new files (11 files prior to this report) for Web Full-Stack AI App Builder. Android APK Builder remains excluded.
- **Git Mutation Policy**: No commit, push, merge, or deployment performed.
- **Final Audit Status**: **`READY_WITH_ACCEPTED_RISKS`**

---

## 1. Complete Inventory of Audited Files

### 1.1 Modified Tracked Files (17/17 Read & Audited)
1. `.github/workflows/ci.yml` — Gate 6 CI pipeline expansion (`test:git`, `test:competitive`, `test:acceptance`)
2. `docs/AUDIT.md` — Synced PRD rows `PRJ-5`, `WS-2`, `WS-3`, `WS-8`, `WS-9`, `WS-10`, `WS-13`, `WEB-3`, `WEB-7`
3. `package.json` — Added `test:git`, `test:competitive`, updated `npm test`
4. `server.ts` — Workflow execute endpoint, Git/GitHub API routes, `PATCH /api/projects/:id` (`lockedPaths`), workspace `lockedPaths`, rate limiters, secret scrubbing
5. `server/agent/orchestrator.ts` — `checkProjectPathLockedAsync()` enforcement (`write_file`, `edit_file`, `delete_file`) and `preRepairSnapshot` rollback-on-regression
6. `server/db/migrations.ts` — SQLite migration `011_git_and_locked_paths`
7. `server/db/postgres-schema.sql` — `projects.locked_paths_json`, `user_github_tokens`, `project_git_remotes`, `schema_migrations` seed
8. `server/db/postgres.test.ts` — Updated latest rollback migration assertion to `011_git_and_locked_paths`
9. `server/db/postgresMigrations.ts` — PostgreSQL migration `011_git_and_locked_paths`
10. `server/deploy/deploy.test.ts` — Updated latest SQLite rollback migration assertion to `011_git_and_locked_paths`
11. `server/runtime/preview.ts` — Nonce-authenticated Visual Element Inspector script injection
12. `src/components/ProjectsView.tsx` — Import GitHub button & modal
13. `src/components/WorkspaceView.tsx` — Visual edit direct sync & AI handoff, `lockedPaths` toggle, `GitModal` & `WorkflowModal` integration
14. `src/components/workspace/CodePane.tsx` — File Lock/Unlock UI + Global Find-and-Replace
15. `src/components/workspace/PreviewPane.tsx` — Inspect toggle toolbar, `postMessage` bridge, Visual Edit Inspector Bar
16. `src/lib/api.ts` — Typed API methods for Git/GitHub, Workflows, AST Memory, and `lockedPaths`
17. `src/types.ts` — `lockedPaths`, `GitHubConnectionStatus`, `ProjectGitRemote`, `GitCommitSummary`, `ProjectGitStatus`, `VisualSelectedElement`

### 1.2 Untracked New Files (11/11 Read & Audited)
1. `server/git/gitService.ts` — Confined Git CLI & GitHub PAT vault/API engine
2. `server/git/gitService.test.ts` — Git/security/locked-paths/Visual Inspector test suite
3. `server/agent/competitiveBenchmark.test.ts` — 10-scenario component & runtime capability benchmark harness
4. `src/components/workspace/GitModal.tsx` — Workspace Git & GitHub UI modal
5. `src/components/workspace/WorkflowModal.tsx` — Engineering Workflows & AST Code Memory UI modal
6. `docs/ARCHITECTURE.md`
7. `docs/COMPETITIVE_BENCHMARK.md`
8. `docs/ENGINEERING_GAP_ANALYSIS.md`
9. `docs/IMPLEMENTATION_PROGRESS.md`
10. `docs/IMPLEMENTATION_ROADMAP.md`
11. `docs/SECURITY_REVIEW.md`

### 1.3 Referenced Core Files Audited for Context
- `server/db.ts` (SQLite DDL vs migration `011`)
- `server/runtime/sandbox.ts` (`writeRowsToWorkspaceDisk` / `syncWorkspaceToDiskAsync` interaction with Git merge conflicts)
- `server/agent/workflowEngine.ts` (`executeEngineeringWorkflowAsync` & `cancelEngineeringWorkflowAsync`)
- `src/components/ConfirmDialog.tsx` (`ModalShell` props)

### 1.4 Files Failed to Read
- **None (0 files failed to read)**.

---

## 2. Audit Findings by Severity (All Remediated Pre-Commit)

> **Summary**: `0` Critical, `4` High (**all 4 FIXED**), `3` Medium (**all 3 FIXED**), `0` open Critical/High findings remaining.

### [HIGH-1] GitHub PAT Exposed in Subprocess Command Line (`argv`) & Incomplete Base64 Scrubbing — **FIXED**
- **File & Lines (Pre-Fix)**: `server/git/gitService.ts:119-166`, `server.ts:988`
- **Evidence**:
  - `execConfinedGit` originally injected `-c http.https://github.com/.extraheader=AUTHORIZATION: basic <base64>` directly into `git` CLI `argv`, making the Base64-encoded GitHub Personal Access Token readable via `/proc/<pid>/cmdline` and `ps aux` during `git clone`/`pull`/`push`.
  - `secretsToScrub` included the full `http.https://github.com/.extraheader=...` string rather than the standalone `<base64>` digest, so Git stderr containing `AUTHORIZATION: basic <base64>` could bypass redaction.
  - `getAllUserSecrets()` in `server.ts` did not include decrypted `user_github_tokens`.
- **Remediation**:
  - Moved auth header out of `argv` into process environment variables `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader`, `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64>` (`server/git/gitService.ts:107-123`, supported by Git ≥ 2.31; host runs Git `2.56.1`).
  - Added `getAuthSecretsToScrub()` scrubbing raw token, standalone Base64 digest, `AUTHORIZATION: basic <b64>`, and full config value (`server/git/gitService.ts:125-134`), exported `getUserGitHubSecretsForScrubAsync()` (`server/git/gitService.ts:398-405`), and wired it into `getAllUserSecrets()` (`server.ts:998-999`).
- **Regression Test**: `server/git/gitService.test.ts` Test 2 explicitly verifies `scrubSecrets` strips both raw PAT and standalone Base64 Basic digest.

### [HIGH-2] Shared-Key Quota Bypass, Missing Rate Limit, Missing Active Session Guard & Silent Error Capture in Workflow Execute — **FIXED**
- **File & Lines (Pre-Fix)**: `server.ts:3791-3927`
- **Evidence**:
  1. `POST /api/projects/:id/workflows/:workflowId/execute` lacked `chatRateLimiter`.
  2. Did not check `hasActiveSession(req.params.id)` or `runtimeBudget.maxConcurrentAgentSessions`, allowing concurrent project file mutations alongside an active chat turn.
  3. When `resolveEffectiveProviderConfig` fell back to a platform shared key (`key_platform_*`), `checkAndReserveSharedKeyQuota(req.user!.id)` was never invoked — bypassing daily shared-key quotas enforced in `/api/projects/:id/chat`.
  4. The `emit` error listener read `(payload as { error?: unknown }).error`, whereas `orchestrator.ts` emits `{ message: string }` on `'error'` events, dropping error details.
- **Remediation**:
  - Added `chatRateLimiter`, `hasActiveSession` (`409 AGENT_SESSION_ACTIVE`), `maxConcurrentAgentSessions` (`429 AGENT_CAPACITY_EXCEEDED`), and `checkAndReserveSharedKeyQuota` (`429 SHARED_KEY_QUOTA_EXCEEDED`) in `server.ts:3803-3836`.
  - Fixed error extraction to read `payload.message ?? payload.error` (`server.ts:3901-3903`).

### [HIGH-3] Storage Quota Bypass on GitHub Import & Unbounded Walk Depth / Symlink TOCTOU in Git Disk-to-DB Sync — **FIXED**
- **File & Lines (Pre-Fix)**: `server.ts:4026-4044`, `server/git/gitService.ts:209-258`, `server/git/gitService.ts:931-965`
- **Evidence**:
  - `POST /api/projects/import-github` checked `checkUserProjectCountQuota` but skipped `checkUserStorageQuota`, allowing repeated 15 MB imports to bypass per-user storage quotas.
  - `syncDiskWorkspaceBackToDbAsync` lacked `MAX_IMPORT_TOTAL_BYTES`, `MAX_WALK_DEPTH`, and `lstatSync` + `realpathSync` confinement checks.
- **Remediation**:
  - Added `GitStorageQuotaError` and `checkStorageQuota` callback in `importGitHubRepositoryAsync` enforced **before** DB transaction insert, returning HTTP `413 STORAGE_QUOTA_EXCEEDED` in `server.ts:4050,4072-4074`.
  - Added `MAX_WALK_DEPTH = 16`, `MAX_IMPORT_TOTAL_BYTES`, `fs.lstatSync`, and `fs.realpathSync` root-prefix containment checks in both `syncDiskWorkspaceBackToDbAsync` (`server/git/gitService.ts:219-268`) and `importGitHubRepositoryAsync` (`server/git/gitService.ts:990-1035`), plus `'--'` separator before `parsed.normalizedUrl`.
- **Regression Test**: `server/git/gitService.test.ts` Test 3 plants a symlink pointing to `/etc/passwd` inside the workspace and verifies it is never synced into `project_files`.

### [HIGH-4] Merge Conflict Corruption on Status Poll, Incomplete Git Rollback Tree Cleanup, Missing Session Lock on Mutating Git Routes, & `skipVerify` Trust — **FIXED**
- **File & Lines (Pre-Fix)**: `server/git/gitService.ts:429-452, 636-641, 707-723`, `server.ts:4010-4012, 4102-4210`
- **Evidence**:
  1. `ensureProjectGitRepoAsync` unconditionally invoked `projectRuntime.syncWorkspaceToDiskAsync(projectId)`. Immediately after a conflicted `git pull`, calling `getProjectGitStatusAsync` overwrote disk conflict markers (`<<<<<<<`) from DB and pruned newly pulled remote files!
  2. `rollbackProjectToCommitAsync` ran `git checkout <hash> -- .`, which restored modified files from `<hash>` **without removing tracked files added in commits after `<hash>`**, leaving stale files in disk and `project_files`.
  3. Mutating Git endpoints (`commit`, `branch`, `rollback`, `pull`) lacked `hasActiveSession(req.params.id)` conflict guards; network endpoints (`PUT /api/github/connection`, `pull`, `push`, `pr`) lacked a dedicated outbound rate limiter; `PUT /api/github/connection` accepted client-supplied `skipVerify: true` outside test mode.
  4. `commitProjectChangesAsync` passed `authorName`/`authorEmail` to `git config` without `--` separator or control-character stripping.
- **Remediation**:
  - `ensureProjectGitRepoAsync` now detects `.git/MERGE_HEAD` and skips `syncWorkspaceToDiskAsync` while a merge is in progress (`server/git/gitService.ts:461-466`).
  - `rollbackProjectToCommitAsync` now runs `git read-tree --reset -u <hash>` + `git reset --mixed HEAD` + safe `git clean -fd --exclude=.env --exclude=.env.* --exclude=node_modules --exclude=data` (`server/git/gitService.ts:765-777`), restoring the exact commit tree without losing branch history.
  - Added `gitNetworkRateLimiter` (`server.ts:561-567`), `hasActiveSession` `409 AGENT_SESSION_ACTIVE` checks on `commit`, `branch`, `rollback`, `pull`, restricted `skipVerify` strictly to `process.env.NODE_ENV === 'test'` (`server.ts:4018`), scrubbed all Git error responses with `getAllUserSecrets`, and sanitized `authorName`/`authorEmail` with `--` (`server/git/gitService.ts:683-695`).
- **Regression Tests**: `server/git/gitService.test.ts` Test 3 verifies (a) `--safe-author-test` commit succeeds cleanly, (b) rolling back from `c2` (which added `src/added-in-v2.ts`) to `c1` deletes `src/added-in-v2.ts` from `project_files`, and (c) `getProjectGitStatusAsync` during a real merge conflict preserves `<<<<<<<` markers on disk and returns `conflicted: ['src/app.ts']`.

### [MEDIUM-1] SQLite Migration `011` Missing `sqliteTableExists` Guard — **FIXED**
- **File & Lines (Pre-Fix)**: `server/db/migrations.ts:375-380`
- **Evidence**: `upFn` ran `ALTER TABLE projects ADD COLUMN locked_paths_json` without first checking `sqliteTableExists(database, 'projects')` (inconsistent with migration `008`).
- **Remediation**: Guarded with `if (sqliteTableExists(database, 'projects') && !sqliteColumnExists(database, 'projects', 'locked_paths_json'))` (`server/db/migrations.ts:376`).

### [MEDIUM-2] Visual Edit Direct Source-Sync Missed Parent-Folder Locks & Allowed Blind Substring/Attribute Corruption — **FIXED**
- **File & Lines (Pre-Fix)**: `src/components/WorkspaceView.tsx:1090-1125`
- **Evidence**:
  - `locked.has(file.path)` checked exact file paths only, bypassing folder locks (e.g., `lockedPaths: ['src']` did not block `src/App.tsx`).
  - `nextContent.replace(el.text, patch.newText)` replaced arbitrary first substring occurrences (risking corrupting tags/identifiers on short text), and `patch.newClassName` was interpolated without stripping quotes/angle-brackets.
- **Remediation**: Enforced parent-folder lock prefix matching, stripped `["'`<>\r\n]` from `safeNewClass`, and restricted literal text replacement to tag-wrapped (`>text<`) or quoted (`"text"`/`'text'`) contexts (`src/components/WorkspaceView.tsx:1093-1126`).

### [MEDIUM-3] Benchmark Metric Precision — Hardcoded `previewRendered: true` & Terminology Clarity — **FIXED**
- **File & Lines (Pre-Fix)**: `server/agent/competitiveBenchmark.test.ts`, `docs/COMPETITIVE_BENCHMARK.md`
- **Evidence**: Scenarios 4–9 returned `previewRendered: true` without invoking the preview bridge helper, and the field name `previewRendered` implied browser DOM rendering rather than `injectPreviewRuntimeBridge` HTML injection.
- **Remediation**: Renamed metric to `previewBridgeInjected`, executed `verifyPreviewBridgeInjection()` in all 10 scenarios, added explicit `benchmarkType: 'component_and_runtime_harness'`, `usedRealLlm: false`, `usedScriptedAgent`, and `executedRealSandboxTests` telemetry fields, and aligned `docs/COMPETITIVE_BENCHMARK.md`.

---

## 3. Independent Benchmark Audit (`server/agent/competitiveBenchmark.test.ts`)

| Audit Question | Honest Factual Answer |
| --- | --- |
| Does `competitiveBenchmark.test.ts` run the real agent? | **Partially (2/10 scenarios)**: Scenarios 1 & 9 invoke `runAgentTurn` with a deterministic scripted `ProviderAdapter`; Scenarios 2–8 & 10 seed project files directly into SQLite. |
| Does it call a real LLM? | **NO (`0/10` scenarios, `usedRealLlm: false`)**. No external LLM API keys exist in this VM. |
| Does it generate novel source code via AI? | **NO**. All code fixtures/tool calls are deterministic test inputs. |
| Does it actually execute generated apps/tests? | **Partially (`5/10` scenarios run real `npm test` inside Docker container sandbox)**: Scenarios 4, 5, 6, 8 (fail→fix→pass), and 9 execute real Node test runners in Docker (`1.9s–3.7s` each). Scenarios 3, 4, 5, 6 execute real `schema.sql` in isolated tenant SQLite DBs. It does **not** boot a live browser/HTTP server for these 10 scenarios (browser E2E is tested separately by Playwright in `npm run test:e2e`, 5/5 passing). |
| Does benchmark timing measure real work or local ops? | **Both, depending on scenario**: Scenarios 4, 5, 6, 8, 9 (`1.9s–3.7s` each) measure real Docker container startup + `npm test` execution; Scenarios 2, 3, 7, 10 (`7ms–170ms`) measure local TypeScript AST indexing, SQLite DDL execution, and local Git CLI commits. |
| Does this benchmark prove parity with Bolt.new or v0.app? | **NO**. It is strictly a **Component & Runtime Capability Harness**. End-to-end live AI application generation parity with Bolt.new / v0.app remains **`NOT TESTED`**. |

---

## 4. End-to-End Wiring Verification (UI → API → Backend → DB)

| New Feature | UI Entrypoint | API Route & Auth/Guards | Backend & DB Persistence | Verified Path |
| --- | --- | --- | --- | --- |
| **File Locking (`WS-13`)** | `CodePane.tsx` Lock badge & context menu → `WorkspaceView.handleToggleLockPath` | `PATCH /api/projects/:id` (`requireAuth`, `requireProjectOwner`, CSRF) | `projects.locked_paths_json` (Migration `011`) → `orchestrator.checkProjectPathLockedAsync` (`FILE_LOCKED` on `write_file`/`edit_file`/`delete_file`) | **VERIFIED** (`test:git` Test 4, `test:competitive` S9) |
| **Workspace Git & GitHub** | `WorkspaceView.tsx` Git button & menu → `GitModal.tsx`; `ProjectsView.tsx` Import GitHub modal | `/api/github/connection`, `/api/projects/import-github`, `/api/projects/:id/git/*` (`requireAuth`, `requireProjectOwner`, CSRF, `importRateLimiter`, `gitNetworkRateLimiter`, `hasActiveSession`, storage quota) | `user_github_tokens` (AES-256-GCM), `project_git_remotes`, confined `git` CLI (`GIT_CONFIG_*` env auth), `project_files` sync | **VERIFIED (Local Git + PAT Vault + Validators)** / **NOT TESTED (Live GitHub.com network)** |
| **Visual Element Inspector** | `PreviewPane.tsx` Inspect toolbar button + Inspector Bar → `WorkspaceView.handleApplyVisualEdit` / `handleVisualEditWithAi` | `PUT /api/projects/:id/files` (`requireAuth`, `requireProjectOwner`) | Nonce-authenticated `visualInspectorScript` in `server/runtime/preview.ts` → `project_files` update + preview reload | **VERIFIED (Bridge + UI build + E2E preview)** |
| **Workflow Execute & AST Memory** | `WorkspaceView.tsx` Project menu → `WorkflowModal.tsx` | `POST /api/projects/:id/workflows/:workflowId/execute`, `GET /api/projects/:id/engineering-memory` (`requireAuth`, `requireProjectOwner`, `chatRateLimiter`, `hasActiveSession`, shared-key quota) | `executeEngineeringWorkflowAsync` → `runAgentTurn` → `project_workflows` / `project_workflow_tasks` / `project_architecture_memory` | **VERIFIED (Engine + HTTP API + Acceptance)** / **NOT TESTED (Live LLM execution)** |
| **Global Find-and-Replace** | `CodePane.tsx` Search sidebar Replace input + All button | `PUT /api/projects/:id/files` per matched unlocked file | Updates `project_files` in DB & refreshes preview; skips locked paths | **VERIFIED (Build + Lint + Typecheck)** |

---

## 5. Post-Audit Re-Verification Results (All 14 Gates Executed After Fixes)

| # | Command | Exit Code | Tests | Passed | Failed | Skipped | Duration | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `npm run typecheck` | `0` | — | — | 0 | — | — | **PASS** |
| 2 | `npm run lint` | `0` | — | — | 0 | — | — | **PASS** |
| 3 | `npm run build` | `0` | — | — | 0 | — | — | **PASS** |
| 4 | `npm run test:unit` | `0` | 155 | 155 | 0 | 0 | 37.30s | **PASS** |
| 5 | `npm run test:skills` | `0` | 19 | 19 | 0 | 0 | 16.77s | **PASS** |
| 6 | `npm run test:security` | `0` | 10 | 10 | 0 | 0 | 10.75s | **PASS** |
| 7 | `npm run test:git` | `0` | 5 | 5 | 0 | 0 | 3.69s | **PASS** |
| 8 | `npm run test:benchmark` | `0` | 2 | 2 | 0 | 0 | 9.76s | **PASS** |
| 9 | `npm run test:competitive` | `0` | 11 | 11 | 0 | 0 | 14.48s | **PASS** |
| 10 | `npm run test:reliability` | `0` | 3 | 3 | 0 | 0 | 3.72s | **PASS** |
| 11 | `npm run test:concurrency` | `0` | 6 | 6 | 0 | 0 | 9.20s | **PASS** |
| 12 | `npm run test:integration` | `0` | 30 | 30 | 0 | 0 | 23.83s | **PASS** |
| 13 | `npm run test:acceptance` | `0` | 2 | 2 | 0 | 0 | 23.07s | **PASS** |
| 14 | `npm run test:e2e` | `0` | 5 | 5 | 0 | 0 | 26.92s | **PASS** |
| **TOTAL** | **14 / 14 Gates** | **`0`** | **248** | **248** | **0** | **0** | **~3m 00s** | **100% PASS** |

---

## 6. Remaining Accepted Risks & Untested External Services

### Untested Against Live External Services (No Credentials / External Servers in VM)
1. **Live PostgreSQL 16 Server (`npm run test:postgres`)**: `DATABASE_URL` is not configured in this VM; PostgreSQL migration `011` and dialect parity are unit-tested (`server/db/postgres.test.ts`) and will execute live in GitHub Actions Gate 8 after push.
2. **Live GitHub.com Network Operations**: `importGitHubRepositoryAsync`, `pullProjectFromGitHubAsync`, `pushProjectToGitHubAsync`, `createGitHubPullRequestAsync`, and `saveUserGitHubTokenAsync` live API verification against `github.com`/`api.github.com` require a real user PAT and test repository.
3. **Live External BYOK LLM Generation**: End-to-end natural-language generation quality across Claude/GPT/Gemini/Coarena requires real user API keys.
4. **Live Cloud Hosting Deployment**: Vercel, Netlify, and Cloudflare Pages network uploads require real platform tokens (Self-Hosted Docker & mocked adapter contract tests passed).

### Known Operational / Architectural Risks (Accepted for Current Single-Instance Release)
1. **Synchronous Workflow Execution Request**: `POST /api/projects/:id/workflows/:workflowId/execute` executes up to `maxTasksPerRun` (default 4, capped at 20) sequentially within the HTTP request lifecycle; long-running LLM workflows could exceed reverse-proxy request timeouts if `maxTasksPerRun` is set high (mitigable later with SSE or async background job queue).
2. **Single-Instance Stateful Runtime**: `activeSessions`, preview cache, and workspace `.git` directories live on local container disk; horizontal multi-replica scaling requires external object/workspace storage and distributed session coordination.
3. **Visual Direct-Edit Scope**: Deterministic source-code text/class editing works for literal JSX/HTML markup; dynamically rendered/interpolated elements intentionally fall back to the one-click "Edit with AI" prompt flow.

---

## 7. Final Recommendation

- **Status**: **`READY_WITH_ACCEPTED_RISKS`**
- **Rationale**: All **4 HIGH** and **3 MEDIUM** findings uncovered during independent pre-commit code auditing were remediated cleanly with regression coverage, zero Critical or High vulnerabilities remain open, zero Android APK artifacts were introduced, benchmark claims have been stripped of false-positive phrasing, and all **14/14 verification gates (`248/248` tests)** passed with exit code `0`.
- **Action Taken**: Repository remains uncommitted and unpushed per instructions. Safe to commit and push upon your explicit approval.
