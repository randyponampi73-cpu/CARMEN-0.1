# CARMEN — Git Change Summary

**Base Commit:** `c61040807a2d1e68b9a03785192a6c1361eadb42` (`main`)

---

## 1. Modified Production Source Files (8 Files)

| File | Phase | Summary of Changes |
|---|---|---|
| `src/lib/previewState.ts` | P0 | Added `resolvePreviewBridgeCredentials()` (`'omit'`), `validatePreviewBridgeApiPath()`, and `validatePreviewBridgeAssetPath()` with multi-pass decode checks and canonical `new URL()` origin + prefix verification. |
| `src/components/workspace/PreviewPane.tsx` | P0 | Replaced regex/substring bridge checks with canonical validators, enforced `credentials: 'omit'`, `redirect: 'manual'`, required `X-Carmen-Preview-Token`, and tagged bridge calls with `X-Carmen-Preview-Bridge: 1`. |
| `server/security.ts` | P0 | Exported `validateRawPreviewRequestUrl()` for pre-routing raw/encoded traversal rejection on `/preview/*`. |
| `server.ts` | P0 + P1 | Mounted early raw-URL `/preview/*` guard (`400`), `/api/*` preview bridge isolation guard (`403`), CORS header update, token-only bridge auth (`401`), custom backend proxy sub-path guard, unified workflow `/execute` (`signal`, `roleContext`, structured verification, `409` conflict mapping), and locked `/rollback` via `rollbackEngineeringWorkflowAsync`. |
| `server/agent/orchestrator.ts` | P1 | Added `signal?: AbortSignal` and `roleContext?: RoleExecutionGuardContext` to `RunAgentTurnParams`; linked external abort signal to turn `AbortController` (cleaned up in `finally`) and propagated `roleContext` to `executeTool(...)`. |
| `server/agent/workflowEngine.ts` | P1 | Unified `executeEngineeringWorkflowAsync` with `activeWorkflowExecutions` lease, `AbortController`, terminal-state guard, CAS revision tracking, no-completed-after-cancel invariant, structured `WorkflowTaskVerificationReport` + `evaluateTaskVerification`, atomic `running`+`pending` cancellation, and `rollbackEngineeringWorkflowAsync`. |
| `server/providers/sharedQuota.ts` | P2 | Added PostgreSQL transaction-scoped `pg_advisory_xact_lock` and atomic conditional `UPDATE ... WHERE` cap enforcement inside `checkAndReserveSharedKeyQuota`. |
| `server/templates/projectTemplates.ts` | P2 | Removed broken `"start": "node server/routes.ts"` script from `web-todo-sqlite` starter template. |

---

## 2. Modified Test Files (5 Files)

| File | Coverage Added |
|---|---|
| `src/lib/previewState.test.ts` | 30+ adversarial API/asset bridge traversal, double-encoding, smuggling, and cross-origin payloads. |
| `server/security.test.ts` | Unit tests for `validateRawPreviewRequestUrl`. |
| `server/api.integration.test.ts` | Raw TCP HTTP `400`, WHATWG `fetch()` `403`, `/api/*` isolation, token-only bridge auth `401`, and legitimate bridge CRUD round-trip. |
| `scripts/e2e.playwright.test.ts` | Real Chromium E2E Scenario 6 verifying 0 traversal network requests and 0 `carmen_session` cookies on preview bridge calls. |
| `server/agent/workflowStateMachine.test.ts` | Unified lease, real `POST /cancel` abort, no-completed-after-cancel, concurrent duplicate `409`, active-run rollback `409`, post-cancel rollback `200`, structured verification, and end-to-end backend `roleContext` + `AbortSignal` inside `runAgentTurn`. |

---

## 3. Audit & Engineering Reports Created (11 Files under `docs/audit/`)

- `docs/audit/CURRENT_AUDIT_REPORT.md`
- `docs/audit/CURRENT_FILE_INVENTORY.md`
- `docs/audit/CURRENT_FINDINGS.md`
- `docs/audit/CURRENT_VERIFICATION.md`
- `docs/audit/IMPLEMENTATION_REPORT.md`
- `docs/audit/SECURITY_REPORT.md`
- `docs/audit/WORKFLOW_RELIABILITY_REPORT.md`
- `docs/audit/ARCHITECTURE_EVOLUTION.md`
- `docs/audit/TEST_AND_VERIFICATION_REPORT.md`
- `docs/audit/REMAINING_WORK.md`
- `docs/audit/GIT_CHANGE_SUMMARY.md`
