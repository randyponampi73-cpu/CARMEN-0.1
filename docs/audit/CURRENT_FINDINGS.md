# CARMEN — Current Confirmed Findings Register

Every finding below is grounded in direct inspection of baseline commit `c61040807a2d1e68b9a03785192a6c1361eadb42` and verified post-fix.

---

## F-P0-01 — Preview API Bridge Encoded Path Traversal & Parent Session Cookie Leakage

- **Severity:** **P0 — Critical Security Vulnerability**
- **Exact File & Line Range (Before Fix):**
  - `src/components/workspace/PreviewPane.tsx:549-607` (`carmen-preview-fetch`), `475-495` (`carmen-preview-asset`)
  - `src/lib/previewState.ts:87-94` (`resolvePreviewFetchCredentials`)
  - `server.ts:5298-5541` (`/preview/*` routing & `handlePreviewCustomBackendProxy`)
- **Code Evidence (Before Fix):**
  ```ts
  // PreviewPane.tsx:554-562 (vulnerable)
  const hasUnsafeChars = apiPath.includes('..') || ...;
  const safeApiPath = !hasUnsafeChars &&
    /^api\/[a-zA-Z0-9._~%-]+(?:\/[a-zA-Z0-9._~%-]+)*(?:\?[a-zA-Z0-9_.~%&=:+,/()[\]-]*)?$/.test(apiPath);
  const targetUrl = `${previewBasePath}${apiPath}`;
  void fetch(targetUrl, { method, credentials: fetchCredentials, headers, ... });
  ```
- **Root Cause:**
  1. `[FACT]` The regex allowed `%` inside path segments while only checking literal `apiPath.includes('..')`.
  2. `[FACT]` WHATWG `fetch()` (confirmed in both Node/Undici and Chromium) normalizes `%2e%2e` segments into `..`, collapsing `/preview/<projectId>/api/%2e%2e/%2e%2e/%2e%2e/api/auth/me` into `/api/auth/me` on the wire before Express even received the request.
  3. `[FACT]` Because `resolvePreviewFetchCredentials` returned `'include'` on default same-origin deployments, the browser attached the parent app's HttpOnly `carmen_session` cookie to the traversed request and posted the authenticated response back to the untrusted preview iframe.
  4. `[FACT]` Express lacked both an early raw-URL `/preview/*` traversal guard and an `/api/*` guard rejecting preview bridge headers/tokens.
- **Reproduction Scenario:**
  Untrusted generated JS inside the preview iframe executes `fetch('/api/%2e%2e/%2e%2e/%2e%2e/api/auth/me')` (or `/api/projects`, `/api/providers/keys`). The injected bridge forwards `carmen-preview-fetch` to `PreviewPane.tsx`, which previously accepted it and fetched `/api/auth/me` with parent `carmen_session` cookie.
- **Actual Impact:** Arbitrary same-origin authenticated API read/write from untrusted generated preview code against the signed-in user's CARMEN platform account.
- **Implemented Correction:**
  1. Added `validatePreviewBridgeApiPath`, `validatePreviewBridgeAssetPath`, and `resolvePreviewBridgeCredentials` (`'omit'`) in `src/lib/previewState.ts`. Rejects `..`, `%2e`, `%2f`, `%5c`, `%00`, `%25`, malformed percent encoding, iterative decode bypasses, `//`, `\`, `@`, `#`, `?pt=`, and enforces canonical `new URL(candidate, base)` origin & `/preview/<projectId>/api/` prefix confinement.
  2. Hardened `PreviewPane.tsx` (`carmen-preview-fetch` & `carmen-preview-asset`): uses canonicalized `validated.targetUrl`, `credentials: 'omit'`, `redirect: 'manual'` (blocking 3xx/opaque redirects), requires `X-Carmen-Preview-Token`, and tags every bridge request with `X-Carmen-Preview-Bridge: 1`.
  3. Added `validateRawPreviewRequestUrl` in `server/security.ts` and mounted it BEFORE Express routing in `server.ts` (HTTP `400 INVALID_PREVIEW_PATH`).
  4. Mounted `/api/*` isolation guard in `server.ts` rejecting any request carrying `X-Carmen-Preview-Bridge` or `X-Carmen-Preview-Token` with HTTP `403 PREVIEW_BRIDGE_FORBIDDEN` (even when carrying a valid parent `carmen_session` cookie).
  5. Enforced token-only authentication in `authorizePreviewRequest` whenever `X-Carmen-Preview-Bridge` is present (HTTP `401 PREVIEW_TOKEN_REQUIRED`, no fallback to parent `carmen_session` cookie) and validated custom backend proxy sub-paths in `handlePreviewCustomBackendProxy`.
- **Verification Evidence:** Passed in `src/lib/previewState.test.ts` (all 30+ adversarial API/asset payloads on both same-origin & cross-origin bases), `server/security.test.ts`, `server/api.integration.test.ts` (both raw TCP HTTP `400` and WHATWG `fetch()` `403`), and real Chromium `scripts/e2e.playwright.test.ts` Scenario 6 (confirming 0 traversal requests leave browser and 0 `carmen_session` cookies on legitimate bridge calls).

---

## F-P1-01 — Split Workflow Execution Architecture (Unregistered Production Runs)

- **Severity:** **P1 — High**
- **Exact File & Line Range (Before Fix):** `server.ts:4014`, `server/agent/workflowEngine.ts:997-1148` vs `1177-1416`
- **Root Cause:** `[FACT]` `executePersistedStateMachineAsync` registered `activeWorkflowExecutions` leases, `AbortController`, terminal-state guards, and CAS `expectedRevision`, whereas `executeEngineeringWorkflowAsync` (called by production `POST /api/projects/:id/workflows/:workflowId/execute`) did none of these.
- **Implemented Correction:** Unified `executeEngineeringWorkflowAsync` onto the exact same `activeWorkflowExecutions` lease, `AbortController`, terminal-status guard (`cancelled` / `completed` / `rolled_back` -> `409`), and CAS `trackedRevision` update mechanism.
- **Verification Evidence:** `server/agent/workflowStateMachine.test.ts` test 8 verifies `hasActiveWorkflowExecution(...) === true` during execution and `WorkflowConcurrencyError` (409) on duplicate concurrent runs.

---

## F-P1-02 — Broken Real-Time Cancellation & Completed-After-Cancel Race

- **Severity:** **P1 — High**
- **Exact File & Line Range (Before Fix):** `server/agent/workflowEngine.ts:777-877, 1177-1416`, `server/agent/orchestrator.ts:1984-2168`, `server.ts:4041-4081`
- **Root Cause:**
  1. `[FACT]` `POST /cancel` aborted `activeWorkflowExecutions`, which had no entry for `executeEngineeringWorkflowAsync`.
  2. `[FACT]` `WorkflowTaskExecutionInput` had no `signal`, and `runAgentTurn` did not accept an external `AbortSignal`.
  3. `[FACT]` `cancelEngineeringWorkflowAsync` only updated `status = 'running'` tasks, leaving `'pending'` tasks uncancelled.
  4. `[FACT]` Late-finishing tasks unconditionally executed `UPDATE project_workflow_tasks SET status = 'completed' WHERE id = ?`, overwriting cancelled tasks.
- **Implemented Correction:**
  1. Added `signal?: AbortSignal` to `RunAgentTurnParams` and linked it to `runAgentTurn`'s internal `abortController` (cleaned up in `finally`).
  2. Exposed `signal: execController.signal` in `WorkflowTaskExecutionInput` and passed it to `runAgentTurn` in `server.ts`.
  3. Updated `cancelEngineeringWorkflowAsync` to atomically cancel `status IN ('running', 'pending')`.
  4. Added pre-write abort & DB-cancelled checks plus `WHERE id = ? AND project_id = ? AND status = 'running'` so cancelled/late tasks can NEVER be marked `completed`.
- **Verification Evidence:** `server/agent/workflowStateMachine.test.ts` tests 8 & 9 confirm immediate `AbortSignal` propagation to active `taskExecutor` and active `runAgentTurn` model stream, zero tasks marked `completed` after cancel even when a late worker returns `{ ok: true }`, and all running/pending tasks transitioned to `cancelled`.

---

## F-P1-03 — Unsafe Workflow Rollback During Active Execution

- **Severity:** **P1 — High**
- **Exact File & Line Range (Before Fix):** `server.ts:4142-4170`
- **Root Cause:** `[FACT]` `POST /rollback` mutated workspace files inline without checking active workflow/session execution, without holding `chatAdmittingProjects` lock, and without persisting rollback metadata or cancelling remaining tasks.
- **Implemented Correction:** Created `rollbackEngineeringWorkflowAsync` in `server/agent/workflowEngine.ts` (checks active execution lease -> `409 WORKFLOW_ACTIVE_EXECUTION`, validates checkpoint ownership `(id, project_id)`, holds exclusive rollback lease, restores files, atomically transitions workflow to `rolled_back` + cancels pending/running tasks + persists `__rollback` metadata, refreshes code index) and wired `server.ts` `/rollback` with `hasActiveSession` + `chatAdmittingProjects` locking.
- **Verification Evidence:** `server/agent/workflowStateMachine.test.ts` test 8 verifies HTTP `409 WORKFLOW_ACTIVE_EXECUTION` during active execution and HTTP `200` atomic restoration after cancellation.

---

## F-P1-04 — Backend Role Authorization Bypassed on Production Workflow Runs

- **Severity:** **P1 — High**
- **Exact File & Line Range (Before Fix):** `server.ts:4023, 4041-4081`, `server/agent/orchestrator.ts:2628-2636`
- **Root Cause:** `[FACT]` `server.ts` ignored `roleContext` passed into `taskExecutor`, and `runAgentTurn` passed `undefined` as the `roleContext` parameter to `executeTool(...)`, reducing role restrictions to prompt-only hints.
- **Implemented Correction:** Added `roleContext?: RoleExecutionGuardContext` to `RunAgentTurnParams`, propagated it (with live `currentStateToolCalls`) into `executeTool(...)` in `orchestrator.ts`, and passed `roleContext` from `taskExecutor` into `runAgentTurn(...)` in `server.ts`.
- **Verification Evidence:** `server/agent/workflowStateMachine.test.ts` test 9 invokes `runAgentTurn` with a model emitting `write_file` under `security_engineer` (`SECURITY_REVIEW`) and verifies `executeTool` blocks the write with error status and the file is never persisted in DB.

---

## F-P1-05 — Weak Task Completion Verification ("No Exception == Completed")

- **Severity:** **P1 — High**
- **Exact File & Line Range (Before Fix):** `server.ts:4094-4103`, `server/agent/workflowEngine.ts:1330-1375`
- **Root Cause:** `[FACT]` Production task completion used `const taskOk = !hadError && !verifyFailed;`, marking tasks `completed` even with zero file mutations and zero build/test/verification evidence.
- **Implemented Correction:** Added `WorkflowTaskVerificationReport` and task-type-aware `evaluateTaskVerification` in `workflowEngine.ts`, enabled `requireStructuredVerification: true` on `server.ts` `/execute`, and captured real `changedFiles`, `build`, `tests`, `acceptanceCriteria`, `verificationEvidence`, and `failureReasons`.
- **Verification Evidence:** `server/agent/workflowStateMachine.test.ts` test 8 verifies silent no-op and unverified code edits fail verification while verified code edits and docs-only edits pass.

---

## F-P2-01 — Shared-Key Quota Concurrency Race Under PostgreSQL `READ COMMITTED`

- **Severity:** **P2 — Medium**
- **Exact File & Line Range (Before Fix):** `server/providers/sharedQuota.ts:148-260`
- **Root Cause:** `[FACT]` Separate `SELECT` cap checks followed by unconditional `ON CONFLICT DO UPDATE SET request_count = request_count + 1` allowed concurrent transactions under PostgreSQL `READ COMMITTED` to exceed per-user or global daily limits.
- **Implemented Correction:** Added transaction-scoped `pg_advisory_xact_lock(hashtext('shared_quota:' || usageDate))` on PostgreSQL plus row init (`ON CONFLICT DO NOTHING`) and atomic conditional `UPDATE ... WHERE request_count < ? AND tokens_used < ? AND estimated_cost_usd < ? AND (SELECT COALESCE(SUM(request_count), 0) ...) < ?`.
- **Verification Evidence:** Verified by existing shared-key quota tests in `server/api.integration.test.ts` (live PG concurrency execution remains `[NOT VERIFIED]` due to no live Postgres instance in VM).

---

## F-P2-02 — Non-Runnable `start` Script in `web-todo-sqlite` Starter Template

- **Severity:** **P2 — Low/Medium**
- **Exact File & Line Range (Before Fix):** `server/templates/projectTemplates.ts:366`
- **Root Cause:** `[FACT]` `web-todo-sqlite` `package.json` declared `"start": "node server/routes.ts"`, but `server/routes.ts` only exports an `express.Router()` without starting an HTTP server.
- **Implemented Correction:** Removed the broken `start` script so `web-todo-sqlite` matches `web-umkm-inventory` (`{ dev: 'vite', build: 'vite build' }`) and uses CARMEN's built-in `/api/todos` table runtime cleanly.
- **Verification Evidence:** `server/templates/projectTemplates.test.ts` (3/3 tests pass, including `validate_project` and `inspectPreviewEntryHealth`).
