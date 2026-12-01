# CARMEN — Workflow Engine Reliability Report

## 1. Execution Unification & Concurrency Guarantees

[FACT] Previously, CARMEN had two separate workflow execution implementations with diverging guarantees:
- `executePersistedStateMachineAsync` (`server/agent/workflowEngine.ts:997`) held an `activeWorkflowExecutions` lease, `AbortController`, and CAS revision checks.
- `executeEngineeringWorkflowAsync` (`server/agent/workflowEngine.ts:1177`) — invoked by the production route `POST /api/projects/:id/workflows/:workflowId/execute` — held **no** lease, **no** `AbortController`, **no** terminal-state guard for `completed`, and **no** CAS revision guard.

[FACT] Both paths now share the single authoritative `activeWorkflowExecutions` registry (`Map<string, ActiveWorkflowExecutionEntry>`):
- Duplicate concurrent execution of the same `(projectId, workflowId)` is immediately rejected with `WorkflowConcurrencyError` (HTTP `409 CONCURRENT_MODIFICATION`).
- Executing any terminal workflow (`cancelled`, `completed`, `rolled_back`) is immediately rejected with `WorkflowStateConflictError` (HTTP `409 EXECUTE_TERMINAL_WORKFLOW`).
- Every workflow state update carries `expectedRevision: trackedRevision` through atomic compare-and-swap inside `updateWorkflowStateAsync`.

---

## 2. Real-Time Cancellation Lifecycle

When `POST /api/projects/:id/workflows/:workflowId/cancel` is invoked during active execution:
1. **[FACT]** `cancelEngineeringWorkflowAsync` looks up `activeWorkflowExecutions.get(key)` and immediately calls `controller.abort(new Error(cleanReason))`.
2. **[FACT]** The `AbortSignal` propagates through `executeEngineeringWorkflowAsync` -> `taskExecutor({ signal })` -> `runAgentTurn({ signal })` -> active model provider `chatStream({ signal })` / `executeTool(..., signal)` / sandbox child processes.
3. **[FACT]** Inside a single DB transaction with CAS, `cancelEngineeringWorkflowAsync` marks `project_workflows.status = 'cancelled'` AND transitions ALL `status IN ('running', 'pending')` rows in `project_workflow_tasks` to `'cancelled'`.
4. **[FACT]** Even if a slow or buggy worker ignores `signal` and returns `{ ok: true }` after cancellation, `executeEngineeringWorkflowAsync` re-checks `execController.signal.aborted` and DB `status === 'cancelled'` AND scopes its SQL update with `WHERE id = ? AND project_id = ? AND status = 'running'` — guaranteeing **zero tasks are ever marked `completed` after cancellation**.
5. **[FACT]** Duplicate cancellation is idempotent (preserves original `cancelledAt`, reason, and transitions); resuming a cancelled workflow returns HTTP `409 RESUME_TERMINAL_WORKFLOW`.

---

## 3. Safe Checkpoint Rollback Lifecycle

`rollbackEngineeringWorkflowAsync` + `POST /api/projects/:id/workflows/:workflowId/rollback`:
1. **[FACT]** Rejects rollback while any agent session, project admission lock, or active workflow execution is running (`409 WORKFLOW_ACTIVE_EXECUTION`).
2. **[FACT]** Acquires `chatAdmittingProjects` + an exclusive in-process rollback lease (`rollback_<uuid>`) so no concurrent writes can interleave during file restoration.
3. **[FACT]** Verifies snapshot ownership strictly against `WHERE id = ? AND project_id = ?` in `project_versions`.
4. **[FACT]** Restores workspace files atomically via `restoreWorkspaceSnapshotMapAsync`, transitions workflow to `rolled_back` (cancelling pending/running tasks), persists `__rollback` metadata (`checkpointVersionId`, `restoredFiles`, `rolledBackAt`), and refreshes the AST code index via `refreshProjectCodeIndexAsync`.

---

## 4. Structured Verification & Backend Role Authorization

- **[FACT]** **Structured Verification (`evaluateTaskVerification`):** Production workflow runs enable `requireStructuredVerification: true` and collect `WorkflowTaskVerificationReport` (`changedFiles`, `build: { executed, passed }`, `tests: { executed, passed }`, `acceptanceCriteria`, `verificationEvidence`, `failureReasons`).
  - Code implementation tasks with zero file changes and zero verification evidence fail verification.
  - Code mutations without build/test/validation evidence fail verification.
  - QA/test tasks require passing test/verification evidence.
  - Docs/planning-only tasks do not force build execution.
- **[FACT]** **Backend Role Enforcement:** `Workflow Engine -> taskExecutor({ roleContext }) -> runAgentTurn({ roleContext }) -> executeTool(..., effectiveRoleContext) -> authorizeRoleToolCall(...)` enforces role tool allowlists/denylists, non-mutating role/state restrictions, and `ownedFiles` boundaries in backend code (not prompt-only).
