import crypto from 'node:crypto';
import { asyncDb } from '../db';
import { parseJsonColumn } from '../db/dialect';
import { scrubSecrets } from '../security';
import {
  getEngineeringMemoryAsync,
  recordArchitectureDecisionAsync,
  refreshProjectCodeIndexAsync,
  retrieveTaskContext,
  saveProjectArchitectureSnapshotAsync,
} from './codeMemory';
import {
  decomposeIntoTaskGraph,
  generateArchitecturePlan,
  generateProjectPrd,
  validateTaskDag,
  type WorkflowStage,
} from './projectIntelligence';
import {
  authorizeRoleToolCall,
  formatRoleContextForPrompt,
  resolveRoleForWorkflowState,
  type EngineeringRole,
  type RoleExecutionGuardContext,
} from './roles';
import {
  cancelWorkflowStateMachine,
  createWorkflowStateMachineSnapshot,
  executeVerifiedToolForWorkflowStateAsync,
  prepareStateMachineResume,
  runWorkflowStateMachineAsync,
  WorkflowStateConflictError,
  type EngineeringWorkflowState,
  type PersistedStateMachineSnapshot,
  type StateHandlerFn,
  type StateVerificationEvidence,
  type WorkflowRetryPolicy,
} from './workflowStateMachine';
import { executeTool } from './orchestrator';
import { runtimeManager } from '../runtime/runtimeAdapter';

export { WorkflowStateConflictError } from './workflowStateMachine';

import {
  acquireWorkflowExecutionLeaseAsync,
  activeWorkflowExecutions,
  getActiveWorkflowExecutionLeaseAsync,
  getWorkflowLeaseTtlMs,
  hasActiveWorkflowExecution,
  hasActiveWorkflowExecutionAsync,
  heartbeatWorkflowExecutionLeaseAsync,
  releaseWorkflowExecutionLeaseAsync,
  startWorkflowLeaseHeartbeat,
  WORKFLOW_INSTANCE_OWNER_ID,
  WorkflowConcurrencyError,
  workflowExecutionKey,
  type WorkflowExecutionLease,
} from './workflowLeases';
import {
  createInitialWorkflowMetrics,
  FileLockCoordinator,
  inferTargetFilesFromPrompt,
  loadProjectClassificationEvidenceAsync,
  mapStateMachineToLegacyStage,
  mapTaskRow,
  mapWorkflowRow,
  scrubUnknownDeep,
  selectReadyParallelBatch,
  serializeWorkflowMetricsJson,
  type PersistedTaskStatus,
  type PersistedWorkflow,
  type PersistedWorkflowStatus,
  type PersistedWorkflowTask,
  type StoredMetricsEnvelope,
  type WorkflowMetrics,
} from './workflowStore';
import {
  evaluateTaskVerification,
  summarizeVerificationGates,
  type VerificationGateCategory,
  type VerificationGateCheck,
  type VerificationGateStatus,
  type VerificationGateSummary,
  type WorkflowTaskExecutionInput,
  type WorkflowTaskExecutionOutput,
  type WorkflowTaskVerificationReport,
} from './workflowVerification';

export {
  acquireWorkflowExecutionLeaseAsync,
  createInitialWorkflowMetrics,
  evaluateTaskVerification,
  FileLockCoordinator,
  getActiveWorkflowExecutionLeaseAsync,
  getWorkflowLeaseTtlMs,
  hasActiveWorkflowExecution,
  hasActiveWorkflowExecutionAsync,
  heartbeatWorkflowExecutionLeaseAsync,
  releaseWorkflowExecutionLeaseAsync,
  selectReadyParallelBatch,
  summarizeVerificationGates,
  WORKFLOW_INSTANCE_OWNER_ID,
  WorkflowConcurrencyError,
  type PersistedTaskStatus,
  type PersistedWorkflow,
  type PersistedWorkflowStatus,
  type PersistedWorkflowTask,
  type VerificationGateCategory,
  type VerificationGateCheck,
  type VerificationGateStatus,
  type VerificationGateSummary,
  type WorkflowExecutionLease,
  type WorkflowMetrics,
  type WorkflowTaskExecutionInput,
  type WorkflowTaskExecutionOutput,
  type WorkflowTaskVerificationReport,
};

/**
 * Creates and persists a complete Phase 1 -> 5 engineering workflow:
 * REQUIREMENTS -> ARCHITECTURE -> TASK_DECOMPOSITION, saving PRD, architecture, DAG tasks,
 * initial checkpoint, and architectural decision records.
 */
export async function createEngineeringWorkflowAsync(params: {
  projectId: string;
  prompt: string;
  targetFiles?: string[];
  checkpointVersionId?: string | null;
  retryPolicy?: Partial<WorkflowRetryPolicy>;
  activeSecrets?: string[];
}): Promise<PersistedWorkflow> {
  const { projectId, prompt, checkpointVersionId = null, retryPolicy, activeSecrets = [] } = params;
  const { projectFiles, packageJsonContent } = await loadProjectClassificationEvidenceAsync(projectId);
  const inferredTargets =
    params.targetFiles && params.targetFiles.length > 0
      ? params.targetFiles
      : inferTargetFilesFromPrompt(prompt, projectFiles);

  const prd = generateProjectPrd(prompt, projectFiles);
  const architecture = generateArchitecturePlan(prd, projectFiles);
  const taskSpecs = decomposeIntoTaskGraph(prd, architecture);
  const dagValidation = validateTaskDag(taskSpecs);
  if (!dagValidation.valid) {
    throw new Error(dagValidation.reason || 'Task DAG validation failed');
  }

  const workflowId = `wf_${crypto.randomUUID().slice(0, 10)}`;
  const metrics = createInitialWorkflowMetrics();
  const stateMachine = createWorkflowStateMachineSnapshot({
    workflowId,
    prompt,
    targetFiles: inferredTargets,
    projectFiles,
    packageJsonContent,
    checkpointVersionId,
    retryPolicy,
  });
  const cleanObjective = scrubSecrets(prd.summary || prompt.slice(0, 200), activeSecrets);

  await asyncDb.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO project_workflows (
        id, project_id, objective, stage, status, prd_json, architecture_json, metrics_json, checkpoint_version_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      workflowId,
      projectId,
      cleanObjective,
      'TASK_DECOMPOSITION',
      'planned',
      scrubSecrets(JSON.stringify(prd), activeSecrets),
      scrubSecrets(JSON.stringify(architecture), activeSecrets),
      scrubSecrets(serializeWorkflowMetricsJson(metrics, stateMachine.revision, stateMachine), activeSecrets),
      checkpointVersionId
    );

    for (const task of taskSpecs) {
      await tx.run(
        `INSERT INTO project_workflow_tasks (
          id, workflow_id, project_id, title, description, stage, assigned_role, status,
          depends_on_json, owned_files_json, acceptance_criteria_json, milestone, complexity, risk
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
        `${workflowId}_${task.id}`,
        workflowId,
        projectId,
        task.title,
        task.description,
        task.stage,
        task.assignedRole,
        JSON.stringify(task.dependsOn.map((dep) => `${workflowId}_${dep}`)),
        JSON.stringify(task.ownedFiles),
        JSON.stringify(task.acceptanceCriteria),
        task.milestone,
        task.complexity,
        task.risk
      );
    }
  });

  await saveProjectArchitectureSnapshotAsync(
    projectId,
    {
      workflowId,
      title: prd.title,
      scale: prd.scale,
      stack: architecture.stack,
      modules: architecture.modules,
      databaseTables: architecture.databaseTables,
      apiEndpoints: architecture.apiEndpoints,
    },
    activeSecrets
  );
  await recordArchitectureDecisionAsync(
    projectId,
    {
      title: `Stack & Runtime Contract (${prd.title})`,
      decision: `${architecture.stack.runtime}; DB: ${architecture.stack.database}; Backend: ${architecture.stack.backend}`,
      rationale: 'Aligned with CARMEN isolated Node 22 sandbox (zero native C++ addons, additive PostgreSQL migrations, real node:test verification).',
    },
    activeSecrets
  );
  await refreshProjectCodeIndexAsync(projectId, activeSecrets).catch(() => {});

  const created = await getEngineeringWorkflowAsync(projectId, workflowId);
  if (!created) throw new Error('Failed to load created engineering workflow.');
  return created;
}

export async function getEngineeringWorkflowAsync(
  projectId: string,
  workflowId: string
): Promise<PersistedWorkflow | null> {
  const row = await asyncDb.get<Record<string, unknown>>(
    'SELECT * FROM project_workflows WHERE id = ? AND project_id = ?',
    workflowId,
    projectId
  );
  if (!row) return null;
  const taskRows = await asyncDb.all<Record<string, unknown>>(
    'SELECT * FROM project_workflow_tasks WHERE workflow_id = ? AND project_id = ? ORDER BY created_at ASC, id ASC',
    workflowId,
    projectId
  );
  return mapWorkflowRow(row, taskRows.map(mapTaskRow));
}

export async function listEngineeringWorkflowsAsync(projectId: string): Promise<PersistedWorkflow[]> {
  const rows = await asyncDb.all<Record<string, unknown>>(
    'SELECT * FROM project_workflows WHERE project_id = ? ORDER BY created_at DESC',
    projectId
  );
  const out: PersistedWorkflow[] = [];
  for (const row of rows) {
    const taskRows = await asyncDb.all<Record<string, unknown>>(
      'SELECT * FROM project_workflow_tasks WHERE workflow_id = ? AND project_id = ? ORDER BY created_at ASC, id ASC',
      String(row.id),
      projectId
    );
    out.push(mapWorkflowRow(row, taskRows.map(mapTaskRow)));
  }
  return out;
}

/**
 * Atomically updates a workflow row inside `asyncDb.transaction` with optimistic concurrency (CAS).
 * - Enforces `expectedRevision` when provided (throws `WorkflowConcurrencyError` on mismatch).
 * - Prevents resurrecting a `cancelled` workflow back into a non-cancelled status unless rolling back.
 * - Uses compare-and-swap on `(status, metrics_json)` so concurrent writers across processes cannot silently lose updates.
 */
export async function updateWorkflowStateAsync(params: {
  workflowId: string;
  projectId: string;
  stage?: WorkflowStage;
  status?: PersistedWorkflowStatus;
  metrics?: WorkflowMetrics;
  stateMachine?: PersistedStateMachineSnapshot;
  checkpointVersionId?: string | null;
  lastError?: string | null;
  expectedRevision?: number;
  allowOverwriteTerminal?: boolean;
  activeSecrets?: string[];
}): Promise<{ revision: number } | null> {
  return await asyncDb.transaction(async (tx) => {
    const row = await tx.get<Record<string, unknown>>(
      'SELECT * FROM project_workflows WHERE id = ? AND project_id = ?',
      params.workflowId,
      params.projectId
    );
    if (!row) return null;

    const currentStatus = (row.status as PersistedWorkflowStatus) || 'planned';
    const rawMetricsStr = typeof row.metrics_json === 'string' ? row.metrics_json : JSON.stringify(row.metrics_json ?? {});
    const rawMetrics = parseJsonColumn<StoredMetricsEnvelope>(row.metrics_json, {});
    const { __stateMachine, __revision, ...metricFields } = rawMetrics;
    const currentRevision =
      typeof __revision === 'number' && Number.isInteger(__revision) && __revision >= 1
        ? __revision
        : typeof __stateMachine?.revision === 'number' && __stateMachine.revision >= 1
          ? __stateMachine.revision
          : 1;

    if (params.expectedRevision !== undefined && currentRevision !== params.expectedRevision) {
      throw new WorkflowConcurrencyError(
        `Concurrent modification on workflow "${params.workflowId}": expected revision ${params.expectedRevision}, found ${currentRevision}.`
      );
    }

    const nextStatus = params.status ?? currentStatus;
    if (
      !params.allowOverwriteTerminal &&
      currentStatus === 'cancelled' &&
      nextStatus !== 'cancelled' &&
      nextStatus !== 'rolled_back'
    ) {
      throw new WorkflowStateConflictError(
        `Workflow "${params.workflowId}" is already cancelled and cannot transition to "${nextStatus}".`,
        'WORKFLOW_CANCELLED'
      );
    }

    const currentMetrics: WorkflowMetrics = {
      ...createInitialWorkflowMetrics(),
      ...metricFields,
    };
    const nextMetrics = params.metrics ?? currentMetrics;
    const nextRevision = currentRevision + 1;
    const nextStateMachine = params.stateMachine
      ? { ...params.stateMachine, revision: nextRevision }
      : __stateMachine
        ? { ...__stateMachine, revision: nextRevision }
        : undefined;

    const nextMetricsJson = serializeWorkflowMetricsJson(
      nextMetrics,
      nextRevision,
      nextStateMachine,
      params.activeSecrets ?? []
    );

    const res = await tx.run(
      `UPDATE project_workflows
       SET stage = ?, status = ?, metrics_json = ?, checkpoint_version_id = ?, last_error = ?, updated_at = datetime('now')
       WHERE id = ? AND project_id = ? AND status = ? AND metrics_json = ?`,
      params.stage ?? ((row.stage as WorkflowStage) || 'REQUIREMENTS'),
      nextStatus,
      nextMetricsJson,
      params.checkpointVersionId !== undefined
        ? params.checkpointVersionId
        : row.checkpoint_version_id
          ? String(row.checkpoint_version_id)
          : null,
      params.lastError !== undefined
        ? params.lastError === null
          ? null
          : scrubSecrets(params.lastError, params.activeSecrets ?? [])
        : row.last_error
          ? String(row.last_error)
          : null,
      params.workflowId,
      params.projectId,
      currentStatus,
      rawMetricsStr
    );

    if (res.changes !== 1) {
      throw new WorkflowConcurrencyError(
        `Atomic compare-and-swap failed for workflow "${params.workflowId}" (concurrent write detected).`
      );
    }

    return { revision: nextRevision };
  });
}

/**
 * Atomically resumes a paused, failed, or crash-interrupted workflow by preserving all completed
 * tasks and verified state machine records while resetting interrupted/failed entries cleanly.
 * Strictly rejects resuming terminal (`cancelled`, `completed`, `rolled_back`) or currently-running leased workflows.
 */
export async function resumeEngineeringWorkflowAsync(
  projectId: string,
  workflowId: string,
  activeSecrets: string[] = []
): Promise<PersistedWorkflow | null> {
  if (await hasActiveWorkflowExecutionAsync(projectId, workflowId)) {
    throw new WorkflowStateConflictError(
      `Workflow "${workflowId}" sedang berjalan aktif dan tidak dapat di-resume bersamaan.`,
      'WORKFLOW_ALREADY_RUNNING'
    );
  }

  const found = await asyncDb.transaction(async (tx) => {
    const row = await tx.get<Record<string, unknown>>(
      'SELECT * FROM project_workflows WHERE id = ? AND project_id = ?',
      workflowId,
      projectId
    );
    if (!row) return false;

    const currentStatus = (row.status as PersistedWorkflowStatus) || 'planned';
    if (currentStatus === 'cancelled' || currentStatus === 'completed' || currentStatus === 'rolled_back') {
      throw new WorkflowStateConflictError(
        `Workflow berstatus "${currentStatus}" tidak dapat di-resume kembali.`,
        'RESUME_TERMINAL_WORKFLOW'
      );
    }

    const rawMetricsStr = typeof row.metrics_json === 'string' ? row.metrics_json : JSON.stringify(row.metrics_json ?? {});
    const rawMetrics = parseJsonColumn<StoredMetricsEnvelope>(row.metrics_json, {});
    const { __stateMachine, __revision, ...metricFields } = rawMetrics;
    const currentRevision =
      typeof __revision === 'number' && Number.isInteger(__revision) && __revision >= 1
        ? __revision
        : typeof __stateMachine?.revision === 'number' && __stateMachine.revision >= 1
          ? __stateMachine.revision
          : 1;

    await tx.run(
      `UPDATE project_workflow_tasks
       SET status = 'pending', error_message = NULL, updated_at = datetime('now')
       WHERE workflow_id = ? AND project_id = ? AND status IN ('running', 'failed')`,
      workflowId,
      projectId
    );

    const nextMetrics: WorkflowMetrics = {
      ...createInitialWorkflowMetrics(),
      ...metricFields,
      resumedCount: (Number(metricFields.resumedCount) || 0) + 1,
    };
    const nextRevision = currentRevision + 1;
    const nextStateMachine = __stateMachine
      ? prepareStateMachineResume({
          ...__stateMachine,
          workflowId: __stateMachine.workflowId || workflowId,
          revision: currentRevision,
        })
      : undefined;
    if (nextStateMachine) {
      nextStateMachine.revision = nextRevision;
    }

    const nextStage = nextStateMachine
      ? mapStateMachineToLegacyStage(nextStateMachine.currentState)
      : ((row.stage as WorkflowStage) || 'REQUIREMENTS');
    const nextMetricsJson = scrubSecrets(
      serializeWorkflowMetricsJson(nextMetrics, nextRevision, nextStateMachine),
      activeSecrets
    );

    const res = await tx.run(
      `UPDATE project_workflows
       SET stage = ?, status = 'running', metrics_json = ?, last_error = NULL, updated_at = datetime('now')
       WHERE id = ? AND project_id = ? AND status = ? AND metrics_json = ?`,
      nextStage,
      nextMetricsJson,
      workflowId,
      projectId,
      currentStatus,
      rawMetricsStr
    );

    if (res.changes !== 1) {
      throw new WorkflowConcurrencyError(
        `Atomic resume failed for workflow "${workflowId}" due to concurrent modification.`
      );
    }
    return true;
  });

  if (!found) return null;
  return await getEngineeringWorkflowAsync(projectId, workflowId);
}

/**
 * Real-time & atomic workflow cancellation:
 * 1. Immediately aborts any active in-process `AbortController` (propagating to handlers, subprocesses, Docker sandboxes).
 * 2. Atomically transitions workflow & running tasks to `cancelled` in a single DB transaction with CAS.
 * 3. Idempotent when already `cancelled`; throws `WorkflowStateConflictError` (409) for `completed`/`rolled_back`.
 */
export async function cancelEngineeringWorkflowAsync(
  projectId: string,
  workflowId: string,
  reason = 'Cancelled by user',
  activeSecrets: string[] = []
): Promise<PersistedWorkflow | null> {
  const cleanReason = scrubSecrets(reason || 'Cancelled by user', activeSecrets).slice(0, 300);

  const found = await asyncDb.transaction(async (tx) => {
    const row = await tx.get<Record<string, unknown>>(
      'SELECT * FROM project_workflows WHERE id = ? AND project_id = ?',
      workflowId,
      projectId
    );
    if (!row) return false;

    const currentStatus = (row.status as PersistedWorkflowStatus) || 'planned';
    if (currentStatus === 'cancelled') {
      // Idempotent duplicate cancellation: preserve original cancelledAt, reason, and transition log
      return true;
    }
    if (currentStatus === 'completed' || currentStatus === 'rolled_back') {
      throw new WorkflowStateConflictError(
        `Workflow berstatus "${currentStatus}" tidak dapat dibatalkan.`,
        'CANCEL_TERMINAL_WORKFLOW'
      );
    }

    const rawMetricsStr = typeof row.metrics_json === 'string' ? row.metrics_json : JSON.stringify(row.metrics_json ?? {});
    const rawMetrics = parseJsonColumn<StoredMetricsEnvelope>(row.metrics_json, {});
    const { __stateMachine, __revision, ...metricFields } = rawMetrics;
    const currentRevision =
      typeof __revision === 'number' && Number.isInteger(__revision) && __revision >= 1
        ? __revision
        : typeof __stateMachine?.revision === 'number' && __stateMachine.revision >= 1
          ? __stateMachine.revision
          : 1;

    await tx.run(
      `UPDATE project_workflow_tasks
       SET status = 'cancelled', error_message = ?, updated_at = datetime('now')
       WHERE workflow_id = ? AND project_id = ? AND status IN ('running', 'pending')`,
      cleanReason,
      workflowId,
      projectId
    );

    const nextRevision = currentRevision + 1;
    const nextStateMachine = __stateMachine
      ? cancelWorkflowStateMachine(
          {
            ...__stateMachine,
            workflowId: __stateMachine.workflowId || workflowId,
            revision: currentRevision,
          },
          cleanReason,
          activeSecrets
        )
      : undefined;
    if (nextStateMachine) {
      nextStateMachine.revision = nextRevision;
    }

    const nextMetrics: WorkflowMetrics = {
      ...createInitialWorkflowMetrics(),
      ...metricFields,
    };
    const nextMetricsJson = serializeWorkflowMetricsJson(nextMetrics, nextRevision, nextStateMachine, activeSecrets);

    const res = await tx.run(
      `UPDATE project_workflows
       SET status = 'cancelled', metrics_json = ?, last_error = ?, updated_at = datetime('now')
       WHERE id = ? AND project_id = ? AND status = ? AND metrics_json = ?`,
      nextMetricsJson,
      cleanReason,
      workflowId,
      projectId,
      currentStatus,
      rawMetricsStr
    );

    if (res.changes !== 1) {
      throw new WorkflowConcurrencyError(
        `Atomic cancel failed for workflow "${workflowId}" due to concurrent modification.`
      );
    }
    return true;
  });

  if (!found) return null;

  // Abort any actively running in-process execution & child sandbox processes AFTER DB commit
  const activeEntry = activeWorkflowExecutions.get(workflowExecutionKey(projectId, workflowId));
  if (activeEntry && !activeEntry.controller.signal.aborted) {
    activeEntry.controller.abort(new Error(cleanReason));
  }

  return await getEngineeringWorkflowAsync(projectId, workflowId);
}

export interface WorkflowRollbackResult {
  workflow: PersistedWorkflow;
  checkpointVersionId: string;
  restoredFiles: number;
  rolledBackAt: string;
}

/**
 * Safely rolls back a project's workspace to the workflow's verified baseline checkpoint:
 * 1. Rejects rollback if the workflow is actively executing in-process (409 WORKFLOW_ACTIVE_EXECUTION).
 * 2. Validates checkpoint ownership strictly against `(checkpointVersionId, projectId)`.
 * 3. Acquires an exclusive in-process workflow lease during restoration so no concurrent run can interleave.
 * 4. Restores files atomically, transitions workflow to `rolled_back` (cancelling pending/running tasks),
 *    persists rollback metadata, and rebuilds the project code index.
 */
export async function rollbackEngineeringWorkflowAsync(params: {
  projectId: string;
  workflowId: string;
  hydrateSnapshot: (snapshotJson: unknown) => Promise<Record<string, string> | null>;
  restoreSnapshot: (snapshot: Record<string, string>) => Promise<void>;
  activeSecrets?: string[];
}): Promise<WorkflowRollbackResult | null> {
  const { projectId, workflowId, hydrateSnapshot, restoreSnapshot, activeSecrets = [] } = params;
  const execKey = workflowExecutionKey(projectId, workflowId);
  if (activeWorkflowExecutions.has(execKey)) {
    throw new WorkflowStateConflictError(
      `Workflow "${workflowId}" sedang berjalan aktif. Batalkan workflow terlebih dahulu sebelum rollback.`,
      'WORKFLOW_ACTIVE_EXECUTION'
    );
  }

  // Reserve exclusive rollback lease synchronously BEFORE any await to eliminate TOCTOU races
  const rollbackController = new AbortController();
  const leaseId = `rollback_${crypto.randomUUID().slice(0, 10)}`;
  activeWorkflowExecutions.set(execKey, {
    controller: rollbackController,
    leaseId,
    startedAt: Date.now(),
  });

  let dbLeaseAcquired = false;
  let stopHeartbeat: (() => void) | null = null;
  try {
    const wf = await getEngineeringWorkflowAsync(projectId, workflowId);
    if (!wf) return null;

    const leaseTtlMs = getWorkflowLeaseTtlMs();
    await acquireWorkflowExecutionLeaseAsync({
      projectId,
      workflowId,
      leaseId,
      ttlMs: leaseTtlMs,
      conflictErrorKind: 'active_execution',
    });
    dbLeaseAcquired = true;
    stopHeartbeat = startWorkflowLeaseHeartbeat({
      workflowId,
      leaseId,
      ttlMs: leaseTtlMs,
      controller: rollbackController,
    });

    if (!wf.checkpointVersionId) {
      throw new WorkflowStateConflictError(
        'Workflow tidak memiliki checkpoint versi untuk rollback.',
        'MISSING_CHECKPOINT'
      );
    }

    const verRow = await asyncDb.get<{ snapshot_json: unknown }>(
      'SELECT snapshot_json FROM project_versions WHERE id = ? AND project_id = ?',
      wf.checkpointVersionId,
      projectId
    );
    if (!verRow) {
      throw new WorkflowStateConflictError(
        'Snapshot checkpoint versi tidak ditemukan atau bukan milik proyek ini.',
        'CHECKPOINT_NOT_FOUND'
      );
    }

    const snapshot = await hydrateSnapshot(verRow.snapshot_json);
    if (!snapshot) {
      throw new Error('Gagal memulihkan isi snapshot checkpoint.');
    }

    if (rollbackController.signal.aborted) {
      throw new WorkflowConcurrencyError(
        `Rollback workflow "${workflowId}" dibatalkan karena lease eksekusi hilang.`
      );
    }
    const activeLease = await getActiveWorkflowExecutionLeaseAsync(projectId, workflowId);
    if (!activeLease || activeLease.leaseId !== leaseId) {
      throw new WorkflowConcurrencyError(
        `Lease rollback untuk workflow "${workflowId}" tidak lagi aktif sebelum pemulihan file.`
      );
    }

    const restoredFiles = Object.keys(snapshot).length;
    const rolledBackAt = new Date().toISOString();

    await asyncDb.transaction(async (tx) => {
      if (rollbackController.signal.aborted) {
        throw new WorkflowConcurrencyError(
          `Rollback workflow "${workflowId}" dibatalkan sebelum menyimpan status ke database.`
        );
      }
      const leaseRow = await tx.get<{ lease_id?: string; expires_at_ms?: number | string }>(
        'SELECT lease_id, expires_at_ms FROM workflow_execution_leases WHERE workflow_id = ?',
        workflowId
      );
      if (!leaseRow || String(leaseRow.lease_id || '') !== leaseId || Number(leaseRow.expires_at_ms || 0) <= Date.now()) {
        throw new WorkflowConcurrencyError(
          `Lease rollback untuk workflow "${workflowId}" tidak lagi dimiliki worker ini.`
        );
      }

      await tx.run(
        `UPDATE project_workflow_tasks
         SET status = 'cancelled', error_message = ?, updated_at = datetime('now')
         WHERE workflow_id = ? AND project_id = ? AND status IN ('running', 'pending')`,
        'Dibatalkan karena rollback ke checkpoint.',
        workflowId,
        projectId
      );

      const row = await tx.get<Record<string, unknown>>(
        'SELECT * FROM project_workflows WHERE id = ? AND project_id = ?',
        workflowId,
        projectId
      );
      if (!row) {
        throw new Error(`Workflow "${workflowId}" tidak ditemukan saat menyimpan status rollback.`);
      }
      const currentStatus = String(row.status || '');
      const rawMetricsStr = typeof row.metrics_json === 'string' ? row.metrics_json : JSON.stringify(row.metrics_json ?? {});
      const rawMetrics = parseJsonColumn<StoredMetricsEnvelope & { __rollback?: unknown }>(row.metrics_json, {});
      const { __stateMachine, __revision, ...metricFields } = rawMetrics;
      const currentRevision =
        typeof __revision === 'number' && Number.isInteger(__revision) && __revision >= 1
          ? __revision
          : 1;
      const nextRevision = currentRevision + 1;
      const nextMetrics: WorkflowMetrics = {
        ...createInitialWorkflowMetrics(),
        ...metricFields,
      };
      const payload = scrubUnknownDeep(
        {
          ...nextMetrics,
          __revision: nextRevision,
          ...(__stateMachine
            ? { __stateMachine: { ...__stateMachine, status: 'rolled_back' as const, revision: nextRevision } }
            : {}),
          __rollback: {
            checkpointVersionId: wf.checkpointVersionId,
            restoredFiles,
            rolledBackAt,
          },
        },
        activeSecrets
      );
      const res = await tx.run(
        `UPDATE project_workflows
         SET status = 'rolled_back', metrics_json = ?, updated_at = datetime('now')
         WHERE id = ? AND project_id = ? AND status = ? AND metrics_json = ?`,
        scrubSecrets(JSON.stringify(payload), activeSecrets),
        workflowId,
        projectId,
        currentStatus,
        rawMetricsStr
      );
      if (res.changes !== 1) {
        throw new WorkflowConcurrencyError(
          `Atomic rollback status update failed for workflow "${workflowId}" due to concurrent modification.`
        );
      }

      // Restore files only after lease ownership and atomic CAS status transition succeeded
      await restoreSnapshot(snapshot);
    });

    await refreshProjectCodeIndexAsync(projectId, activeSecrets).catch(() => {});
    const updated = await getEngineeringWorkflowAsync(projectId, workflowId);
    if (!updated) {
      throw new Error(`Workflow "${workflowId}" gagal dimuat ulang setelah rollback.`);
    }
    return {
      workflow: updated,
      checkpointVersionId: wf.checkpointVersionId,
      restoredFiles,
      rolledBackAt,
    };
  } finally {
    if (stopHeartbeat) stopHeartbeat();
    if (dbLeaseAcquired) {
      await releaseWorkflowExecutionLeaseAsync({ workflowId, leaseId }).catch((err) => {
        console.warn(`[CARMEN][WORKFLOW] releaseWorkflowExecutionLeaseAsync failed (${workflowId}):`, err instanceof Error ? err.message : String(err));
      });
    }
    const current = activeWorkflowExecutions.get(execKey);
    if (current?.leaseId === leaseId) {
      activeWorkflowExecutions.delete(execKey);
    }
  }
}

/**
 * Executes a REAL registered CARMEN agent tool or isolated sandbox command and returns
 * cryptographically attested `StateVerificationEvidence` bound to `(workflowId, state)`.
 * Enforces logical role authorization (`authorizeRoleToolCall`) when `role` is provided.
 * Denied or failed tool executions (`!ok` or `exitCode !== 0`) NEVER receive a valid attestation.
 */
export async function executeWorkflowToolWithEvidenceAsync(params: {
  projectId: string;
  workflowId: string;
  state: EngineeringWorkflowState;
  toolName: string;
  args?: Record<string, unknown>;
  role?: EngineeringRole;
  ownedFiles?: string[];
  enforceOwnedFiles?: boolean;
  deployAuthorized?: boolean;
  currentStateToolCalls?: number;
  currentStateWebCalls?: number;
  activeSecrets?: string[];
  signal?: AbortSignal;
}): Promise<{ ok: boolean; evidence: StateVerificationEvidence; rawOutput: string }> {
  const {
    projectId,
    workflowId,
    state,
    toolName,
    args = {},
    role,
    ownedFiles,
    enforceOwnedFiles = false,
    deployAuthorized = false,
    currentStateToolCalls,
    currentStateWebCalls,
    activeSecrets = [],
    signal,
  } = params;

  // Fail-closed: always enforce role & state authorization even when caller omits `role` (R-04)
  const effectiveRole: EngineeringRole = role ?? resolveRoleForWorkflowState(state);

  return await executeVerifiedToolForWorkflowStateAsync({
    workflowId,
    state,
    executedByRole: effectiveRole,
    toolName,
    signal,
    activeSecrets,
    runTool: async ({ signal: attemptSignal }) => {
      const authz = authorizeRoleToolCall({
        role: effectiveRole,
        toolName,
        args,
        state,
        ownedFiles,
        enforceOwnedFiles,
        deployAuthorized,
        currentStateToolCalls,
        currentStateWebCalls,
      });
      if (!authz.allowed) {
        return {
          ok: false,
          exitCode: 1,
          output: `[ROLE_DENIED:${authz.code}] ${authz.reason}`,
          summary: `[ROLE_DENIED:${authz.code}] ${toolName} blocked for ${effectiveRole}`,
        };
      }

      if (toolName === 'run_command' || toolName === 'build_project' || toolName === 'run_tests') {
        const cmd =
          toolName === 'build_project'
            ? 'npm run build'
            : toolName === 'run_tests'
              ? 'npm test'
              : String(args.cmd || args.command || '').trim();
        if (!cmd) {
          return { ok: false, exitCode: 1, output: 'Perintah tidak boleh kosong.', summary: 'Empty command' };
        }
        const res = await runtimeManager.runCommandAsync(projectId, cmd, {
          signal: attemptSignal,
          caller: 'agent',
        });
        return {
          ok: res.ok && res.exitCode === 0 && !res.killed && !res.timedOut,
          exitCode: res.exitCode,
          output: res.output,
          summary: `${toolName} (${cmd}) exited with code ${res.exitCode}`,
          artifacts: res.syncedFiles,
        };
      }

      const toolOut = await executeTool(projectId, toolName, args, activeSecrets, attemptSignal, {
        role: effectiveRole,
        state,
        ownedFiles,
        enforceOwnedFiles,
        deployAuthorized,
        currentStateToolCalls,
        currentStateWebCalls,
      });
      return {
        ok: toolOut.ok,
        exitCode: toolOut.ok ? 0 : 1,
        output: toolOut.result,
        summary: `${toolName} (${toolOut.target}): ${toolOut.ok ? 'ok' : 'failed'}`,
        artifacts: toolOut.target ? [toolOut.target] : undefined,
      };
    },
  });
}

/**
 * Executes the explicit 14-state engineering workflow state machine against a persisted workflow row:
 * - Acquires an exclusive in-process execution lease (rejects concurrent dual-worker runs with 409).
 * - Registers an active `AbortController` so `cancelEngineeringWorkflowAsync` / `POST /cancel` stops
 *   running tools/subprocesses immediately.
 * - Tracks `expectedRevision` on every CAS persistence step so external cancellation can NEVER be overwritten.
 */
export async function executePersistedStateMachineAsync(params: {
  projectId: string;
  workflowId: string;
  handlers?: Partial<Record<EngineeringWorkflowState, StateHandlerFn>>;
  defaultHandler?: StateHandlerFn;
  onCheckpoint?: (state: EngineeringWorkflowState, label: string) => Promise<string | null>;
  onCrashRecoveryRestore?: (state: EngineeringWorkflowState, checkpointVersionId: string) => Promise<void>;
  stopAfterState?: EngineeringWorkflowState;
  stateTimeouts?: Partial<Record<EngineeringWorkflowState, number>>;
  signal?: AbortSignal;
  activeSecrets?: string[];
}): Promise<PersistedWorkflow> {
  const execKey = workflowExecutionKey(params.projectId, params.workflowId);
  if (activeWorkflowExecutions.has(execKey)) {
    throw new WorkflowConcurrencyError(
      `Workflow "${params.workflowId}" sudah sedang dieksekusi oleh worker lain.`
    );
  }

  const execController = new AbortController();
  const onExternalAbort = () => {
    execController.abort(params.signal?.reason || new Error('Workflow execution cancelled via AbortSignal'));
  };
  if (params.signal?.aborted) {
    onExternalAbort();
  } else if (params.signal) {
    params.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  // Reserve execution lease synchronously BEFORE any await to eliminate TOCTOU dual-worker races
  const leaseId = `lease_${crypto.randomUUID().slice(0, 10)}`;
  activeWorkflowExecutions.set(execKey, {
    controller: execController,
    leaseId,
    startedAt: Date.now(),
  });

  let dbLeaseAcquired = false;
  let stopHeartbeat: (() => void) | null = null;
  try {
    const wf = await getEngineeringWorkflowAsync(params.projectId, params.workflowId);
    if (!wf) {
      throw new Error(`Workflow "${params.workflowId}" tidak ditemukan.`);
    }
    if (wf.status === 'cancelled' || wf.status === 'completed' || wf.status === 'rolled_back') {
      throw new WorkflowStateConflictError(
        `Workflow berstatus "${wf.status}" tidak dapat dieksekusi lagi.`,
        'EXECUTE_TERMINAL_WORKFLOW'
      );
    }

    const leaseTtlMs = getWorkflowLeaseTtlMs();
    await acquireWorkflowExecutionLeaseAsync({
      projectId: params.projectId,
      workflowId: params.workflowId,
      leaseId,
      ttlMs: leaseTtlMs,
    });
    dbLeaseAcquired = true;
    let leaseLost = false;
    stopHeartbeat = startWorkflowLeaseHeartbeat({
      workflowId: params.workflowId,
      leaseId,
      ttlMs: leaseTtlMs,
      controller: execController,
      onLeaseLost: () => {
        leaseLost = true;
      },
    });

    let snapshot: PersistedStateMachineSnapshot;
    if (wf.stateMachine) {
      snapshot = {
        ...wf.stateMachine,
        workflowId: wf.id,
        revision: wf.revision,
      };
    } else {
      // Legacy workflow hydration (F-16): inspect real project evidence before creating snapshot
      const { projectFiles, packageJsonContent } = await loadProjectClassificationEvidenceAsync(params.projectId);
      const inferredTargets = inferTargetFilesFromPrompt(wf.objective, projectFiles);
      snapshot = createWorkflowStateMachineSnapshot({
        workflowId: wf.id,
        prompt: wf.objective,
        targetFiles: inferredTargets,
        projectFiles,
        packageJsonContent,
        checkpointVersionId: wf.checkpointVersionId,
      });
      snapshot.revision = wf.revision;
    }

    let trackedRevision = wf.revision;

    const persistWithCas = async (snap: PersistedStateMachineSnapshot): Promise<void> => {
      if (leaseLost) {
        throw new WorkflowConcurrencyError(
          `Workflow execution lease lost for "${params.workflowId}"; skipping stale state persistence.`
        );
      }
      try {
        const res = await updateWorkflowStateAsync({
          workflowId: params.workflowId,
          projectId: params.projectId,
          stage: mapStateMachineToLegacyStage(snap.currentState),
          status: snap.status,
          stateMachine: snap,
          checkpointVersionId: snap.checkpointVersionId,
          lastError: snap.lastError,
          expectedRevision: trackedRevision,
          activeSecrets: params.activeSecrets,
        });
        if (res) {
          trackedRevision = res.revision;
          snap.revision = res.revision;
        }
      } catch (err) {
        if (leaseLost) {
          throw new WorkflowConcurrencyError(
            `Workflow execution lease lost for "${params.workflowId}"; aborting stale worker.`
          );
        }
        // If another request already cancelled the workflow in DB while our abort was propagating,
        // stop cleanly without overwriting the cancelled DB state.
        const latest = await getEngineeringWorkflowAsync(params.projectId, params.workflowId);
        if (latest?.status === 'cancelled') {
          if (!execController.signal.aborted) {
            execController.abort(new Error(latest.lastError || 'Workflow cancelled'));
          }
          if (snap.status === 'cancelled') {
            trackedRevision = latest.revision;
            return;
          }
          throw new WorkflowStateConflictError(
            `Workflow "${params.workflowId}" was cancelled concurrently.`,
            'WORKFLOW_CANCELLED'
          );
        }
        throw err;
      }
    };

    try {
      const updatedSnapshot = await runWorkflowStateMachineAsync({
        snapshot,
        handlers: params.handlers,
        defaultHandler: params.defaultHandler,
        onCheckpoint: params.onCheckpoint,
        onCrashRecoveryRestore: params.onCrashRecoveryRestore,
        stopAfterState: params.stopAfterState,
        stateTimeouts: params.stateTimeouts,
        signal: execController.signal,
        activeSecrets: params.activeSecrets,
        onPersist: persistWithCas,
      });

      if (leaseLost) {
        throw new WorkflowConcurrencyError(
          `Workflow execution lease expired or was reclaimed for "${params.workflowId}".`
        );
      }

      // Only persist final snapshot if not already persisted at latest revision or cancelled externally
      const latestAfter = await getEngineeringWorkflowAsync(params.projectId, params.workflowId);
      if (latestAfter && latestAfter.status !== 'cancelled' && updatedSnapshot.status !== latestAfter.status) {
        await persistWithCas(updatedSnapshot);
      }
    } catch (err) {
      // If execution stopped because external `cancelEngineeringWorkflowAsync` aborted & persisted cancellation,
      // return the cleanly persisted cancelled workflow instead of surfacing a race error.
      if (err instanceof WorkflowStateConflictError && err.code === 'WORKFLOW_CANCELLED') {
        const cancelledWf = await getEngineeringWorkflowAsync(params.projectId, params.workflowId);
        if (cancelledWf?.status === 'cancelled') {
          return cancelledWf;
        }
      }
      throw err;
    }

    return (await getEngineeringWorkflowAsync(params.projectId, params.workflowId))!;
  } finally {
    if (stopHeartbeat) stopHeartbeat();
    if (dbLeaseAcquired) {
      await releaseWorkflowExecutionLeaseAsync({ workflowId: params.workflowId, leaseId }).catch((err) => {
        console.warn(`[CARMEN][WORKFLOW] releaseWorkflowExecutionLeaseAsync failed (${params.workflowId}):`, err instanceof Error ? err.message : String(err));
      });
    }
    if (params.signal) {
      params.signal.removeEventListener('abort', onExternalAbort);
    }
    const current = activeWorkflowExecutions.get(execKey);
    if (current?.leaseId === leaseId) {
      activeWorkflowExecutions.delete(execKey);
    }
  }
}

function resolveOptionalReadOnlyStateForTask(task: PersistedWorkflowTask): EngineeringWorkflowState | undefined {
  if (task.ownedFiles.length > 0) return undefined;
  switch (task.stage) {
    case 'REQUIREMENTS':
      return 'REQUIREMENTS_ANALYSIS';
    case 'ARCHITECTURE':
      return 'ENGINEERING_PLANNING';
    case 'TASK_DECOMPOSITION':
      return 'PLAN_VALIDATION';
    case 'REVIEW':
      return 'SECURITY_REVIEW';
    case 'RELEASE':
      return 'RESULT_REPORTING';
    default:
      return undefined;
  }
}

/**
 * Executes a persisted engineering workflow with:
 * - Unified exclusive in-process execution lease & registered AbortController (shared with cancel/rollback/state-machine)
 * - Dependency-ordered DAG scheduling & safe parallel batches guarded by FileLockCoordinator
 * - Real-time AbortSignal propagation into taskExecutor (model streams, tool calls, child processes)
 * - Strict no-completed-after-cancel invariant + optimistic CAS revision tracking
 * - Optional structured verification enforcement (`requireStructuredVerification`)
 * - Clean interruption/resume support (`maxTasksPerRun` or external pause signal)
 */
export async function executeEngineeringWorkflowAsync(params: {
  projectId: string;
  workflowId: string;
  taskExecutor: (input: WorkflowTaskExecutionInput) => Promise<WorkflowTaskExecutionOutput>;
  onCheckpoint?: (label: string) => Promise<string | null>;
  projectLockedPaths?: string[];
  maxParallel?: number;
  maxTasksPerRun?: number;
  requireStructuredVerification?: boolean;
  signal?: AbortSignal;
  activeSecrets?: string[];
}): Promise<PersistedWorkflow> {
  const {
    projectId,
    workflowId,
    taskExecutor,
    onCheckpoint,
    projectLockedPaths = [],
    maxParallel = 3,
    maxTasksPerRun = Number.POSITIVE_INFINITY,
    requireStructuredVerification = false,
    signal,
    activeSecrets = [],
  } = params;

  const execKey = workflowExecutionKey(projectId, workflowId);
  if (activeWorkflowExecutions.has(execKey)) {
    throw new WorkflowConcurrencyError(
      `Workflow "${workflowId}" sudah sedang dieksekusi oleh worker lain.`
    );
  }

  const startedAt = Date.now();
  const execController = new AbortController();
  const abortReasonState: { kind: 'none' | 'external_pause' | 'lease_lost' | 'cancel' } = { kind: 'none' };
  const onExternalAbort = () => {
    if (abortReasonState.kind === 'none') {
      abortReasonState.kind = 'external_pause';
    }
    if (!execController.signal.aborted) {
      execController.abort(signal?.reason || new Error('Workflow execution paused via external AbortSignal'));
    }
  };
  if (signal?.aborted) {
    onExternalAbort();
  } else if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  // Reserve execution lease synchronously BEFORE any await to eliminate TOCTOU dual-worker races
  const leaseId = `lease_${crypto.randomUUID().slice(0, 10)}`;
  activeWorkflowExecutions.set(execKey, {
    controller: execController,
    leaseId,
    startedAt,
  });

  let dbLeaseAcquired = false;
  let stopHeartbeat: (() => void) | null = null;
  let wf: PersistedWorkflow | null;
  try {
    wf = await getEngineeringWorkflowAsync(projectId, workflowId);
    if (!wf) {
      throw new Error(`Workflow "${workflowId}" tidak ditemukan.`);
    }
    if (wf.status === 'cancelled' || wf.status === 'completed' || wf.status === 'rolled_back') {
      throw new WorkflowStateConflictError(
        `Workflow berstatus "${wf.status}" tidak dapat dieksekusi lagi.`,
        'EXECUTE_TERMINAL_WORKFLOW'
      );
    }

    const leaseTtlMs = getWorkflowLeaseTtlMs();
    await acquireWorkflowExecutionLeaseAsync({
      projectId,
      workflowId,
      leaseId,
      ttlMs: leaseTtlMs,
    });
    dbLeaseAcquired = true;
    stopHeartbeat = startWorkflowLeaseHeartbeat({
      workflowId,
      leaseId,
      ttlMs: leaseTtlMs,
      controller: execController,
      onLeaseLost: () => {
        if (abortReasonState.kind === 'none') {
          abortReasonState.kind = 'lease_lost';
        }
      },
    });
  } catch (preErr) {
    if (stopHeartbeat) stopHeartbeat();
    if (dbLeaseAcquired) {
      await releaseWorkflowExecutionLeaseAsync({ workflowId, leaseId }).catch((err) => {
        console.warn(`[CARMEN][WORKFLOW] releaseWorkflowExecutionLeaseAsync failed (${workflowId}):`, err instanceof Error ? err.message : String(err));
      });
    }
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    const currentLease = activeWorkflowExecutions.get(execKey);
    if (currentLease?.leaseId === leaseId) {
      activeWorkflowExecutions.delete(execKey);
    }
    throw preErr;
  }

  const lockCoordinator = new FileLockCoordinator();
  const metrics: WorkflowMetrics = { ...wf.metrics };
  let tasksExecutedThisRun = 0;
  let trackedRevision = wf.revision;

  const isWorkflowCancelledInDbAsync = async (): Promise<boolean> => {
    const latest = await getEngineeringWorkflowAsync(projectId, workflowId);
    return latest?.status === 'cancelled';
  };

  const safeUpdateWorkflowAsync = async (patch: {
    stage?: WorkflowStage;
    status?: PersistedWorkflowStatus;
    lastError?: string | null;
    metrics?: WorkflowMetrics;
  }): Promise<{ cancelled: boolean }> => {
    try {
      const res = await updateWorkflowStateAsync({
        workflowId,
        projectId,
        stage: patch.stage,
        status: patch.status,
        lastError: patch.lastError,
        metrics: patch.metrics ?? metrics,
        expectedRevision: trackedRevision,
        activeSecrets,
      });
      if (res) {
        trackedRevision = res.revision;
      }
      return { cancelled: false };
    } catch (err) {
      if (await isWorkflowCancelledInDbAsync()) {
        if (!execController.signal.aborted) {
          execController.abort(new Error('Workflow cancelled'));
        }
        return { cancelled: true };
      }
      throw err;
    }
  };

  try {
    const initUpdate = await safeUpdateWorkflowAsync({
      stage: 'IMPLEMENTATION',
      status: 'running',
      lastError: null,
      metrics,
    });
    if (initUpdate.cancelled) {
      return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
    }

    while (tasksExecutedThisRun < maxTasksPerRun) {
      if (execController.signal.aborted) {
        if (await isWorkflowCancelledInDbAsync()) {
          return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
        }
        if (abortReasonState.kind === 'lease_lost') {
          return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
        }
        metrics.durationMs += Date.now() - startedAt;
        metrics.peakRssMb = Math.max(metrics.peakRssMb, Math.round(process.memoryUsage().rss / (1024 * 1024)));
        const pauseRes = await safeUpdateWorkflowAsync({
          status: abortReasonState.kind === 'external_pause' ? 'paused' : 'cancelled',
          metrics,
        });
        if (pauseRes.cancelled) {
          return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
        }
        return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
      }

      wf = (await getEngineeringWorkflowAsync(projectId, workflowId))!;
      if (wf.status === 'cancelled') {
        if (!execController.signal.aborted) {
          execController.abort(new Error(wf.lastError || 'Workflow cancelled'));
        }
        return wf;
      }
      trackedRevision = wf.revision;

      const batch = selectReadyParallelBatch(wf.tasks, Math.min(maxParallel, Math.max(1, maxTasksPerRun - tasksExecutedThisRun)));
      if (batch.length === 0) break;

      const lockedBatch: PersistedWorkflowTask[] = [];
      for (const task of batch) {
        const lockRes = lockCoordinator.acquire(task.id, task.ownedFiles, projectLockedPaths);
        if (lockRes.ok) {
          lockedBatch.push(task);
        } else {
          const conflictDetail = lockRes.conflicts.map((c) => `${c.file} (${c.holder})`).join(', ');
          await asyncDb.run(
            `UPDATE project_workflow_tasks
             SET status = 'failed', error_message = ?, updated_at = datetime('now')
             WHERE id = ? AND project_id = ? AND status = 'pending'`,
            `Konflik kepemilikan/penguncian file: ${conflictDetail}`,
            task.id,
            projectId
          );
        }
      }

      if (lockedBatch.length === 0) break;

      if (lockedBatch.length > 1) {
        metrics.parallelBatchesExecuted += 1;
      }
      metrics.maxConcurrentTasks = Math.max(metrics.maxConcurrentTasks, lockedBatch.length);

      const activeStage = lockedBatch[0].stage;
      const stageUpdate = await safeUpdateWorkflowAsync({
        stage: activeStage,
        status: 'running',
        metrics,
      });
      if (stageUpdate.cancelled) {
        for (const task of lockedBatch) lockCoordinator.release(task.id);
        return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
      }

      const memory = await getEngineeringMemoryAsync(projectId);
      const completedSummaries = wf.tasks
        .filter((t) => t.status === 'completed')
        .map((t) => `${t.title}: ${t.resultSummary || 'selesai'}`);

      const batchResults = await Promise.all(
        lockedBatch.map(async (task) => {
          try {
            if (execController.signal.aborted) {
              return {
                task,
                outcome: {
                  ok: false,
                  summary: '',
                  error: 'Workflow dibatalkan sebelum tugas dimulai.',
                } as WorkflowTaskExecutionOutput,
                wasAborted: true,
              };
            }

            const markRunning = await asyncDb.run(
              `UPDATE project_workflow_tasks
               SET status = 'running', started_at = datetime('now'), updated_at = datetime('now')
               WHERE id = ? AND project_id = ? AND status = 'pending'`,
              task.id,
              projectId
            );
            if (markRunning.changes !== 1) {
              return {
                task,
                outcome: {
                  ok: false,
                  summary: '',
                  error: 'Tugas tidak lagi berstatus pending (kemungkinan dibatalkan).',
                } as WorkflowTaskExecutionOutput,
                wasAborted: true,
              };
            }

            const retrieved = retrieveTaskContext(memory, {
              query: `${task.title} ${task.description} ${task.ownedFiles.join(' ')}`,
              targetFiles: task.ownedFiles,
              maxChars: 2400,
            });
            const rolePromptContext = formatRoleContextForPrompt({
              role: task.assignedRole,
              workflowObjective: wf!.objective,
              stage: task.stage,
              taskTitle: task.title,
              taskDescription: task.description,
              ownedFiles: task.ownedFiles,
              acceptanceCriteria: task.acceptanceCriteria,
              completedTaskSummaries: completedSummaries,
              relevantContextMarkdown: retrieved,
            });

            const roleContext: RoleExecutionGuardContext = {
              role: task.assignedRole,
              state: resolveOptionalReadOnlyStateForTask(task),
              ownedFiles: task.ownedFiles,
              enforceOwnedFiles: task.ownedFiles.length > 0,
            };

            const outcome = await taskExecutor({
              workflow: wf!,
              task,
              rolePromptContext,
              roleContext,
              lockCoordinator,
              signal: execController.signal,
            });
            return { task, outcome, wasAborted: execController.signal.aborted };
          } catch (err) {
            return {
              task,
              outcome: {
                ok: false,
                summary: '',
                error: scrubSecrets(err instanceof Error ? err.message : String(err), activeSecrets),
              } as WorkflowTaskExecutionOutput,
              wasAborted: execController.signal.aborted,
            };
          } finally {
            lockCoordinator.release(task.id);
          }
        })
      );

      // CRITICAL INVARIANT: If cancelled while batch was running, NEVER mark any task completed!
      if (execController.signal.aborted || (await isWorkflowCancelledInDbAsync())) {
        const cancelledInDb = await isWorkflowCancelledInDbAsync();
        if (cancelledInDb) {
          await asyncDb.run(
            `UPDATE project_workflow_tasks
             SET status = 'cancelled', error_message = COALESCE(error_message, ?), updated_at = datetime('now')
             WHERE workflow_id = ? AND project_id = ? AND status IN ('running', 'pending')`,
            'Dibatalkan saat eksekusi berlangsung.',
            workflowId,
            projectId
          );
          return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
        }
        if (abortReasonState.kind === 'lease_lost') {
          return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
        }
        // External pause signal (not cancel): revert interrupted running tasks cleanly back to pending
        await asyncDb.run(
          `UPDATE project_workflow_tasks
           SET status = 'pending', updated_at = datetime('now')
           WHERE workflow_id = ? AND project_id = ? AND status = 'running'`,
          workflowId,
          projectId
        );
        metrics.durationMs += Date.now() - startedAt;
        metrics.peakRssMb = Math.max(metrics.peakRssMb, Math.round(process.memoryUsage().rss / (1024 * 1024)));
        await safeUpdateWorkflowAsync({ status: 'paused', metrics });
        return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
      }

      let batchHadFailure = false;
      let firstError: string | null = null;

      for (const { task, outcome, wasAborted } of batchResults) {
        if (wasAborted || execController.signal.aborted || (await isWorkflowCancelledInDbAsync())) {
          if (await isWorkflowCancelledInDbAsync()) {
            await asyncDb.run(
              `UPDATE project_workflow_tasks
               SET status = 'cancelled', error_message = COALESCE(error_message, ?), updated_at = datetime('now')
               WHERE workflow_id = ? AND project_id = ? AND status IN ('running', 'pending')`,
              'Dibatalkan saat eksekusi berlangsung.',
              workflowId,
              projectId
            );
            return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
          }
          if (abortReasonState.kind === 'lease_lost') {
            return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
          }
          await asyncDb.run(
            `UPDATE project_workflow_tasks
             SET status = 'pending', updated_at = datetime('now')
             WHERE workflow_id = ? AND project_id = ? AND status = 'running'`,
            workflowId,
            projectId
          );
          metrics.durationMs += Date.now() - startedAt;
          metrics.peakRssMb = Math.max(metrics.peakRssMb, Math.round(process.memoryUsage().rss / (1024 * 1024)));
          await safeUpdateWorkflowAsync({ status: 'paused', metrics });
          return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
        }

        tasksExecutedThisRun += 1;
        const buildExecuted = outcome.verification?.build.executed ?? Boolean(outcome.buildRan);
        const buildPassed = outcome.verification?.build.passed ?? Boolean(outcome.buildOk);
        const testExecuted = outcome.verification?.tests.executed ?? Boolean(outcome.testRan);
        const testPassed = outcome.verification?.tests.passed ?? Boolean(outcome.testOk);

        if (buildExecuted) {
          metrics.buildAttempts += 1;
          if (buildPassed) metrics.buildSuccesses += 1;
        }
        if (testExecuted) {
          metrics.testAttempts += 1;
          if (testPassed) metrics.testSuccesses += 1;
        }

        const evalRes = evaluateTaskVerification(task, outcome, requireStructuredVerification);

        if (evalRes.ok) {
          let taskCheckpoint = outcome.checkpointVersionId ?? null;
          if (!taskCheckpoint && onCheckpoint) {
            taskCheckpoint = await onCheckpoint(`Workflow task: ${task.title}`).catch(() => null);
          }
          // Re-check cancellation right before committing completed status
          if (execController.signal.aborted || (await isWorkflowCancelledInDbAsync())) {
            return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
          }
          const verificationTag = evalRes.report
            ? ` [verified: files=${evalRes.report.changedFiles.length}, build=${evalRes.report.build.executed ? (evalRes.report.build.passed ? 'pass' : 'fail') : 'skip'}, tests=${evalRes.report.tests.executed ? (evalRes.report.tests.passed ? 'pass' : 'fail') : 'skip'}]`
            : '';
          await asyncDb.run(
            `UPDATE project_workflow_tasks
             SET status = 'completed',
                 result_summary = ?,
                 error_message = NULL,
                 checkpoint_version_id = ?,
                 completed_at = datetime('now'),
                 updated_at = datetime('now')
             WHERE id = ? AND project_id = ? AND status = 'running'`,
            scrubSecrets(`${outcome.summary || 'Selesai'}${verificationTag}`, activeSecrets).slice(0, 1000),
            taskCheckpoint,
            task.id,
            projectId
          );
        } else {
          batchHadFailure = true;
          const errMsg = scrubSecrets(
            evalRes.failureReasons[0] || outcome.error || 'Tugas gagal diverifikasi.',
            activeSecrets
          ).slice(0, 1000);
          if (!firstError) firstError = errMsg;
          await asyncDb.run(
            `UPDATE project_workflow_tasks
             SET status = 'failed',
                 error_message = ?,
                 updated_at = datetime('now')
             WHERE id = ? AND project_id = ? AND status = 'running'`,
            errMsg,
            task.id,
            projectId
          );
        }
      }

      await refreshProjectCodeIndexAsync(projectId, activeSecrets).catch(() => {});

      metrics.peakRssMb = Math.max(metrics.peakRssMb, Math.round(process.memoryUsage().rss / (1024 * 1024)));
      metrics.buildSuccessRate = metrics.buildAttempts > 0 ? Math.round((metrics.buildSuccesses / metrics.buildAttempts) * 100) / 100 : 0;
      metrics.testSuccessRate = metrics.testAttempts > 0 ? Math.round((metrics.testSuccesses / metrics.testAttempts) * 100) / 100 : 0;

      if (batchHadFailure) {
        metrics.durationMs += Date.now() - startedAt;
        const failRes = await safeUpdateWorkflowAsync({
          stage: 'DEBUG',
          status: 'failed',
          lastError: firstError,
          metrics,
        });
        if (failRes.cancelled) {
          return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
        }
        return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
      }
    }

    wf = (await getEngineeringWorkflowAsync(projectId, workflowId))!;
    if (wf.status === 'cancelled') {
      return wf;
    }
    const allCompleted = wf.tasks.length > 0 && wf.tasks.every((t) => t.status === 'completed');
    const anyFailed = wf.tasks.some((t) => t.status === 'failed');
    const nextStatus: PersistedWorkflowStatus = anyFailed ? 'failed' : allCompleted ? 'completed' : 'paused';
    const nextStage: WorkflowStage = allCompleted ? 'RELEASE' : anyFailed ? 'DEBUG' : wf.stage;

    metrics.durationMs += Date.now() - startedAt;
    metrics.taskCompletionRate = wf.progress.completionRate;
    metrics.peakRssMb = Math.max(metrics.peakRssMb, Math.round(process.memoryUsage().rss / (1024 * 1024)));

    await safeUpdateWorkflowAsync({
      stage: nextStage,
      status: nextStatus,
      metrics,
    });

    return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
  } finally {
    if (stopHeartbeat) stopHeartbeat();
    if (dbLeaseAcquired) {
      await releaseWorkflowExecutionLeaseAsync({ workflowId, leaseId }).catch((err) => {
        console.warn(`[CARMEN][WORKFLOW] releaseWorkflowExecutionLeaseAsync failed (${workflowId}):`, err instanceof Error ? err.message : String(err));
      });
    }
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    const current = activeWorkflowExecutions.get(execKey);
    if (current?.leaseId === leaseId) {
      activeWorkflowExecutions.delete(execKey);
    }
  }
}
