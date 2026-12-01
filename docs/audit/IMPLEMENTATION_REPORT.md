# CARMEN — Implementation Report

## 1. Phase-by-Phase Execution Summary

All remediation followed strict priority ordering (**P0 -> P1 -> P2**) with zero feature removal, zero new dependencies, and zero regression across existing providers, databases, skills, MCP, Git, Preview, or Sandbox capabilities.

---

### Phase 1 — P0 Security Remediation (Preview API Bridge & Session Boundary)

- **`src/lib/previewState.ts`**:
  - Added `resolvePreviewBridgeCredentials()` returning `'omit'` so untrusted preview bridge fetches never transmit parent `carmen_session` cookies.
  - Added `validatePreviewBridgeApiPath()` and `validatePreviewBridgeAssetPath()` implementing multi-pass percent-decoding checks, literal/encoded traversal blocking (`..`, `%2e`, `%2f`, `%5c`, `%00`, `%25`), query/fragment/userinfo sanitization, and authoritative `new URL(candidate, base)` origin + prefix verification.
- **`src/components/workspace/PreviewPane.tsx`**:
  - Replaced weak substring/regex checks in `carmen-preview-fetch` and `carmen-preview-asset` with `validatePreviewBridgeApiPath` and `validatePreviewBridgeAssetPath`.
  - Enforced `credentials: 'omit'`, `redirect: 'manual'` (rejecting opaque/3xx redirects), required project-scoped `X-Carmen-Preview-Token`, and attached `X-Carmen-Preview-Bridge: 1`.
- **`server/security.ts`**:
  - Exported `validateRawPreviewRequestUrl(rawOriginalUrl)` rejecting literal/encoded traversal on `/preview/*` prior to Express routing.
- **`server.ts`**:
  - Mounted early raw-URL preview traversal guard (`400 INVALID_PREVIEW_PATH`).
  - Mounted `/api/*` isolation middleware rejecting `X-Carmen-Preview-Bridge` and `X-Carmen-Preview-Token` (`403 PREVIEW_BRIDGE_FORBIDDEN`).
  - Added `X-Carmen-Preview-Bridge` to `Access-Control-Allow-Headers` in `setPreviewCorsHeaders`.
  - Enforced strict token-only auth in `authorizePreviewRequest` when `X-Carmen-Preview-Bridge` is present (`401 PREVIEW_TOKEN_REQUIRED`, no parent session fallback).
  - Hardened `handlePreviewCustomBackendProxy` sub-path validation prior to proxying.

---

### Phase 2 — P1 Workflow Engine Correctness

- **`server/agent/orchestrator.ts`**:
  - Extended `RunAgentTurnParams` with `signal?: AbortSignal` and `roleContext?: RoleExecutionGuardContext`.
  - Linked external `signal` to `runAgentTurn`'s internal `AbortController` (propagating immediately to active provider streams, tool calls, and sandbox subprocesses) with cleanup in `finally`.
  - Propagated `roleContext` (including live `currentStateToolCalls`) into `executeTool(...)` instead of hardcoded `undefined`.
- **`server/agent/workflowEngine.ts`**:
  - Unified `executeEngineeringWorkflowAsync` with `activeWorkflowExecutions` exclusive lease, `AbortController`, terminal-state guard (`cancelled` / `completed` / `rolled_back`), and CAS `trackedRevision`.
  - Updated `cancelEngineeringWorkflowAsync` to atomically cancel BOTH `'running'` and `'pending'` tasks while immediately aborting any active execution `AbortController`.
  - Enforced strict no-completed-after-cancel invariant (`WHERE id = ? AND project_id = ? AND status = 'running'` plus pre-commit abort and DB cancellation re-checks).
  - Added `WorkflowTaskVerificationReport` and task-type-aware `evaluateTaskVerification(...)`.
  - Added `rollbackEngineeringWorkflowAsync(...)` rejecting active executions (`409 WORKFLOW_ACTIVE_EXECUTION`), verifying checkpoint ownership `(id, project_id)`, holding an exclusive lease, restoring files atomically, cancelling pending/running tasks, recording `__rollback` metadata, and rebuilding the code index.
- **`server.ts`**:
  - Wired `signal`, `roleContext`, structured verification collection (`changedFiles`, `build`, `tests`, `acceptanceCriteria`, `verificationEvidence`, `failureReasons`), `requireStructuredVerification: true`, and `409` conflict mapping into `POST /api/projects/:id/workflows/:workflowId/execute`.
  - Wired `hasActiveSession`, `chatAdmittingProjects` locking, and `rollbackEngineeringWorkflowAsync` into `POST /api/projects/:id/workflows/:workflowId/rollback`.

---

### Phase 3 — P2 Concurrency & Starter Template Hardening

- **`server/providers/sharedQuota.ts`**:
  - Added PostgreSQL transaction-scoped `pg_advisory_xact_lock(hashtext('shared_quota:' || usageDate))` and atomic conditional `UPDATE ... WHERE request_count < ? AND tokens_used < ? AND estimated_cost_usd < ? AND (SELECT COALESCE(SUM(request_count), 0) ...) < ?` after `ON CONFLICT DO NOTHING` initialization.
- **`server/templates/projectTemplates.ts`**:
  - Removed non-runnable `"start": "node server/routes.ts"` script from `web-todo-sqlite` starter template.

---

### Regression & E2E Tests Added

- `src/lib/previewState.test.ts` — 30+ adversarial API/asset bridge payloads across same-origin and cross-origin bases.
- `server/security.test.ts` — `validateRawPreviewRequestUrl` unit coverage.
- `server/api.integration.test.ts` — Raw TCP HTTP `400`, WHATWG `fetch()` `403`, `/api/*` bridge isolation, token-only bridge auth, and legitimate bridge CRUD round-trip.
- `scripts/e2e.playwright.test.ts` — Real Chromium E2E Scenario 6 verifying 0 traversal requests leave the browser and 0 `carmen_session` cookies are transmitted on legitimate preview API bridge calls.
- `server/agent/workflowStateMachine.test.ts` — Unified lease, real `POST /cancel` abort propagation, no-completed-after-cancel, concurrent duplicate execution `409`, active-run rollback `409`, post-cancel rollback `200`, structured task verification, and end-to-end backend `roleContext` + `AbortSignal` inside `runAgentTurn`.
