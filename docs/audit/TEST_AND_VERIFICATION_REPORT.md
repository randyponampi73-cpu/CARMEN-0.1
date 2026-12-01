# CARMEN — Test & Verification Report

## 1. Full Pipeline Execution Evidence

[FACT] Single-command end-to-end execution:
```bash
npm run typecheck && npm run lint && npm run build && npm test && npm run test:e2e
```
**Exit Code:** `0`  
**Total Automated Tests Executed:** **311** (`305` across all 10 `npm test` suites + `6` real Chromium Playwright E2E scenarios)  
**Pass / Fail / Skipped:** **311 passed / 0 failed / 0 skipped**

---

## 2. New Regression & Adversarial Tests Added in This Directive

### A. Phase 1 (P0 Preview API Bridge Security)
1. **`src/lib/previewState.test.ts`** (`P0 Preview API bridge rejects all literal/encoded path traversal, double-encoding, smuggling, and origin escape vectors`):
   - Verified `resolvePreviewBridgeCredentials() === 'omit'`.
   - Tested 32 adversarial `apiPath` payloads (`../`, `%2e%2e`, `%2E%2E`, `%252e%252e`, `%2e%2E`, `%2f`, `%5c`, `\\`, `//`, `/api/...`, `//evil...`, `https://...`, `.`, `%2e`, `%00`, `?pt=`, `#fragment`, CRLF, `@`, `%ZZ`) against both same-origin (`/preview/prj_demo123/`) and cross-origin (`https://preview.carmen.test/preview/prj_demo123/`) bases.
   - Tested 13 adversarial `assetPath` payloads plus valid API/asset canonicalization.
2. **`server/security.test.ts`** (`validateRawPreviewRequestUrl rejects all raw/encoded traversal on /preview/* while allowing valid preview and /api/* URLs`):
   - Verified backend raw URL guard blocks all 9 encoded/raw traversal patterns while permitting valid `/preview/*` and `/api/*` paths.
3. **`server/api.integration.test.ts`** (`P0 Security: Backend rejects encoded /preview/* traversal, isolates /api/* from preview bridge headers, and enforces token-only bridge auth`):
   - Sent un-normalized raw TCP HTTP requests (`node:http.request`) with `%2e%2e`, `%2E%2E`, `%252e%252e`, `%2f`, `%5c`, `//`, `%00` -> verified HTTP `400 INVALID_PREVIEW_PATH`.
   - Sent WHATWG `fetch()` request that collapses `%2e%2e` to `/api/auth/me` -> verified HTTP `403 PREVIEW_BRIDGE_FORBIDDEN`.
   - Sent direct `/api/auth/me` and `/api/projects` requests carrying `X-Carmen-Preview-Bridge: 1` or `X-Carmen-Preview-Token` alongside valid parent `carmen_session` cookie -> verified HTTP `403 PREVIEW_BRIDGE_FORBIDDEN`.
   - Sent `/preview/:id/api/items` carrying `X-Carmen-Preview-Bridge: 1` WITHOUT token (with valid `carmen_session` cookie) -> verified HTTP `401 PREVIEW_TOKEN_REQUIRED`.
   - Sent legitimate bridge `POST` + `GET` with `X-Carmen-Preview-Token` + `X-Carmen-Preview-Bridge: 1` and ZERO cookies -> verified HTTP `201` & `200`.
4. **`scripts/e2e.playwright.test.ts`** (`Scenario 6 (P0 Security): Preview iframe bridge blocks encoded traversal and never sends parent carmen_session cookie`):
   - Executed in real headless Google Chrome against production-built CARMEN server.
   - Dispatched 6 encoded traversal `fetch()` calls + 1 legitimate `fetch('/api/e2e_items')` from inside the sandboxed preview iframe.
   - Verified via Chromium network interception (`page.on('request')`): 0 traversal requests left the browser, legitimate bridge call succeeded (`bridge-verified`), carried `X-Carmen-Preview-Token` + `X-Carmen-Preview-Bridge: 1`, and transmitted **0 `carmen_session` cookies**.

### B. Phase 2 (P1 Workflow Engine Reliability & Backend Role Enforcement)
5. **`server/agent/workflowStateMachine.test.ts`** (Tests 8 & 9):
   - Verified `executeEngineeringWorkflowAsync` registers in `activeWorkflowExecutions`.
   - Verified duplicate concurrent execution throws `WorkflowConcurrencyError` (409).
   - Verified rollback during active execution fails with HTTP `409 WORKFLOW_ACTIVE_EXECUTION` (both HTTP API and engine).
   - Verified `POST /cancel` immediately aborts active `taskExecutor` `AbortSignal`, cancels both `running` and `pending` tasks, and never marks a late-resolving `{ ok: true }` task `completed`.
   - Verified resuming a cancelled workflow returns HTTP `409`, and post-cancel rollback succeeds (`200`, `status: 'rolled_back'`).
   - Verified `evaluateTaskVerification` rejects silent no-op and unverified code edits while accepting verified code tasks and docs-only tasks.
   - Verified inside real `runAgentTurn`: `security_engineer` `roleContext` blocks `write_file` in backend `executeTool` (zero DB mutation) AND external `AbortSignal` aborts an active `chatStream`.

### C. Phase 3 (P2 Hardening)
- `server/providers/sharedQuota.ts` atomic conditional update verified across `server/api.integration.test.ts` tests 22 & 29.
- `server/templates/projectTemplates.ts` `web-todo-sqlite` fix verified across `server/templates/projectTemplates.test.ts` (3/3 pass).

---

## 3. Enterprise Acceptance Metrics (Live Captured Run)

```json
{"workflowId":"wf_24b5d209-9","sandboxDriver":"docker","osLevelIsolation":true,"totalTasks":10,"completedTasks":10,"parallelBatchesExecuted":2,"resumedCount":1,"taskCompletionRate":1,"buildSuccessRate":1,"testSuccessRate":1,"integrationCorrectness":1,"regressionRate":0,"recoverySuccess":1,"peakRssMb":248,"durationMs":17815}
```
