import crypto from 'node:crypto';
import { asyncDb } from '../db';
import { parseJsonColumn } from '../db/dialect';
import { normalizeProjectPath, scrubSecrets } from '../security';
import {
  getEngineeringMemoryAsync,
  recordArchitectureDecisionAsync,
  refreshProjectCodeIndexAsync,
  retrieveTaskContext,
  saveProjectArchitectureSnapshotAsync,
} from './codeMemory';
import {
  computeMilestoneProgress,
  decomposeIntoTaskGraph,
  generateArchitecturePlan,
  generateProjectPrd,
  validateTaskDag,
  type ArchitecturePlan,
  type MilestoneProgress,
  type ProjectPrd,
  type WorkflowStage,
  type WorkflowTaskSpec,
} from './projectIntelligence';
import { formatRoleContextForPrompt, type EngineeringRole } from './roles';
import {
  cancelWorkflowStateMachine,
  createWorkflowStateMachineSnapshot,
  prepareStateMachineResume,
  runWorkflowStateMachineAsync,
  type EngineeringWorkflowState,
  type PersistedStateMachineSnapshot,
  type StateHandlerFn,
  type WorkflowRetryPolicy,
} from './workflowStateMachine';

export type PersistedWorkflowStatus =
  | 'planned'
  | 'running'
  | 'paused'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'rolled_back';
export type PersistedTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface WorkflowMetrics {
  taskCompletionRate: number;
  buildAttempts: number;
  buildSuccesses: number;
  buildSuccessRate: number;
  testAttempts: number;
  testSuccesses: number;
  testSuccessRate: number;
  regressionAttempts: number;
  regressionFailures: number;
  regressionRate: number;
  recoveryAttempts: number;
  recoverySuccesses: number;
  recoverySuccess: number;
  parallelBatchesExecuted: number;
  maxConcurrentTasks: number;
  resumedCount: number;
  peakRssMb: number;
  durationMs: number;
}

export interface PersistedWorkflowTask extends WorkflowTaskSpec {
  workflowId: string;
  projectId: string;
  status: PersistedTaskStatus;
  resultSummary: string | null;
  errorMessage: string | null;
  checkpointVersionId: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface PersistedWorkflow {
  id: string;
  projectId: string;
  objective: string;
  stage: WorkflowStage;
  status: PersistedWorkflowStatus;
  prd: ProjectPrd;
  architecture: ArchitecturePlan;
  metrics: WorkflowMetrics;
  stateMachine?: PersistedStateMachineSnapshot;
  checkpointVersionId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  tasks: PersistedWorkflowTask[];
  progress: {
    milestones: MilestoneProgress[];
    totalTasks: number;
    completedTasks: number;
    failedTasks: number;
    completionRate: number;
  };
}

/**
 * Prevents conflicting concurrent file modifications during parallel task execution.
 * Enforces both dynamic task file locks and persistent project locked_paths.
 */
export class FileLockCoordinator {
  private readonly locksByFile = new Map<string, string>();

  acquire(
    taskId: string,
    rawFiles: string[],
    projectLockedPaths: string[] = []
  ): { ok: true; acquired: string[] } | { ok: false; conflicts: Array<{ file: string; holder: string }> } {
    const normalized = Array.from(
      new Set(rawFiles.map((f) => normalizeProjectPath(f)).filter((f): f is string => Boolean(f)))
    );
    const lockedPrefixes = projectLockedPaths
      .map((p) => normalizeProjectPath(p))
      .filter((p): p is string => Boolean(p));

    const conflicts: Array<{ file: string; holder: string }> = [];
    for (const file of normalized) {
      const existingHolder = this.locksByFile.get(file);
      if (existingHolder && existingHolder !== taskId) {
        conflicts.push({ file, holder: existingHolder });
      }
      if (lockedPrefixes.some((lp) => file === lp || file.startsWith(`${lp}/`))) {
        conflicts.push({ file, holder: 'project_locked_path' });
      }
    }

    if (conflicts.length > 0) {
      return { ok: false, conflicts };
    }

    for (const file of normalized) {
      this.locksByFile.set(file, taskId);
    }
    return { ok: true, acquired: normalized };
  }

  release(taskId: string): void {
    for (const [file, holder] of Array.from(this.locksByFile.entries())) {
      if (holder === taskId) {
        this.locksByFile.delete(file);
      }
    }
  }

  getActiveLocks(): Record<string, string> {
    return Object.fromEntries(this.locksByFile.entries());
  }
}

export function createInitialWorkflowMetrics(): WorkflowMetrics {
  return {
    taskCompletionRate: 0,
    buildAttempts: 0,
    buildSuccesses: 0,
    buildSuccessRate: 0,
    testAttempts: 0,
    testSuccesses: 0,
    testSuccessRate: 0,
    regressionAttempts: 0,
    regressionFailures: 0,
    regressionRate: 0,
    recoveryAttempts: 0,
    recoverySuccesses: 0,
    recoverySuccess: 0,
    parallelBatchesExecuted: 0,
    maxConcurrentTasks: 0,
    resumedCount: 0,
    peakRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    durationMs: 0,
  };
}

function mapTaskRow(row: Record<string, unknown>): PersistedWorkflowTask {
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    projectId: String(row.project_id),
    title: String(row.title),
    description: String(row.description || ''),
    stage: (row.stage as WorkflowStage) || 'IMPLEMENTATION',
    assignedRole: (row.assigned_role as EngineeringRole) || 'backend_engineer',
    status: (row.status as PersistedTaskStatus) || 'pending',
    dependsOn: parseJsonColumn<string[]>(row.depends_on_json, []),
    ownedFiles: parseJsonColumn<string[]>(row.owned_files_json, []),
    acceptanceCriteria: parseJsonColumn<string[]>(row.acceptance_criteria_json, []),
    milestone: String(row.milestone || 'M1'),
    complexity: (row.complexity as 'low' | 'medium' | 'high') || 'medium',
    risk: (row.risk as 'low' | 'medium' | 'high') || 'medium',
    resultSummary: row.result_summary ? String(row.result_summary) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    checkpointVersionId: row.checkpoint_version_id ? String(row.checkpoint_version_id) : null,
    startedAt: row.started_at ? String(row.started_at) : null,
    completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}

type StoredMetricsEnvelope = Partial<WorkflowMetrics> & {
  __stateMachine?: PersistedStateMachineSnapshot;
};

function serializeWorkflowMetricsJson(
  metrics: WorkflowMetrics,
  stateMachine?: PersistedStateMachineSnapshot
): string {
  const payload: StoredMetricsEnvelope = stateMachine
    ? { ...metrics, __stateMachine: stateMachine }
    : { ...metrics };
  return JSON.stringify(payload);
}

function mapStateMachineToLegacyStage(state: EngineeringWorkflowState): WorkflowStage {
  switch (state) {
    case 'REQUEST_RECEIVED':
    case 'REQUEST_UNDERSTANDING':
    case 'PROJECT_INSPECTION':
    case 'CONTEXT_RETRIEVAL':
    case 'REQUIREMENTS_ANALYSIS':
      return 'REQUIREMENTS';
    case 'ENGINEERING_PLANNING':
      return 'ARCHITECTURE';
    case 'PLAN_VALIDATION':
      return 'TASK_DECOMPOSITION';
    case 'IMPLEMENTATION':
    case 'TOOL_EXECUTION':
      return 'IMPLEMENTATION';
    case 'BUILD_VERIFICATION':
      return 'BUILD';
    case 'TEST_VERIFICATION':
      return 'TEST';
    case 'SECURITY_REVIEW':
      return 'REVIEW';
    case 'REGRESSION_REVIEW':
      return 'REGRESSION_TEST';
    case 'RESULT_REPORTING':
      return 'RELEASE';
  }
}

function mapWorkflowRow(row: Record<string, unknown>, tasks: PersistedWorkflowTask[]): PersistedWorkflow {
  const progress = computeMilestoneProgress(tasks);
  const rawMetrics = parseJsonColumn<StoredMetricsEnvelope>(row.metrics_json, {});
  const { __stateMachine, ...metricFields } = rawMetrics;
  const metrics: WorkflowMetrics = {
    ...createInitialWorkflowMetrics(),
    ...metricFields,
    taskCompletionRate: progress.completionRate,
  };
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    objective: String(row.objective),
    stage: (row.stage as WorkflowStage) || 'REQUIREMENTS',
    status: (row.status as PersistedWorkflowStatus) || 'planned',
    prd: parseJsonColumn<ProjectPrd>(row.prd_json, {} as ProjectPrd),
    architecture: parseJsonColumn<ArchitecturePlan>(row.architecture_json, {} as ArchitecturePlan),
    metrics,
    ...(__stateMachine ? { stateMachine: __stateMachine } : {}),
    checkpointVersionId: row.checkpoint_version_id ? String(row.checkpoint_version_id) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    tasks,
    progress,
  };
}

/**
 * Selects a safe parallel batch of ready tasks whose dependencies are all completed
 * and whose owned files are mutually disjoint.
 */
export function selectReadyParallelBatch(
  tasks: PersistedWorkflowTask[],
  maxParallel = 3
): PersistedWorkflowTask[] {
  const completedIds = new Set(tasks.filter((t) => t.status === 'completed').map((t) => t.id));
  const ready = tasks.filter(
    (t) => t.status === 'pending' && t.dependsOn.every((depId) => completedIds.has(depId))
  );

  const selected: PersistedWorkflowTask[] = [];
  const claimedFiles = new Set<string>();
  const cap = Math.max(1, Math.min(8, maxParallel));

  for (const task of ready) {
    if (selected.length >= cap) break;
    // Tasks with no declared ownedFiles run solo to avoid unknown file collisions
    if (task.ownedFiles.length === 0) {
      if (selected.length === 0) {
        selected.push(task);
        break;
      }
      continue;
    }
    const normFiles = task.ownedFiles
      .map((f) => normalizeProjectPath(f))
      .filter((f): f is string => Boolean(f));
    const hasConflict = normFiles.some((f) => claimedFiles.has(f));
    if (hasConflict) continue;
    for (const f of normFiles) claimedFiles.add(f);
    selected.push(task);
  }

  return selected;
}

/**
 * Creates and persists a complete Phase 1 -> 5 engineering workflow:
 * REQUIREMENTS -> ARCHITECTURE -> TASK_DECOMPOSITION, saving PRD, architecture, DAG tasks,
 * initial checkpoint, and architectural decision records.
 */
export async function createEngineeringWorkflowAsync(params: {
  projectId: string;
  prompt: string;
  checkpointVersionId?: string | null;
  retryPolicy?: Partial<WorkflowRetryPolicy>;
  activeSecrets?: string[];
}): Promise<PersistedWorkflow> {
  const { projectId, prompt, checkpointVersionId = null, retryPolicy, activeSecrets = [] } = params;
  const fileRows = await asyncDb.all<{ path: string }>(
    'SELECT path FROM project_files WHERE project_id = ? ORDER BY path ASC',
    projectId
  );
  const existingFiles = fileRows.map((r) => r.path);

  const prd = generateProjectPrd(prompt, existingFiles);
  const architecture = generateArchitecturePlan(prd, existingFiles);
  const taskSpecs = decomposeIntoTaskGraph(prd, architecture);
  const dagValidation = validateTaskDag(taskSpecs);
  if (!dagValidation.valid) {
    throw new Error(dagValidation.reason || 'Task DAG validation failed');
  }

  const workflowId = `wf_${crypto.randomUUID().slice(0, 10)}`;
  const metrics = createInitialWorkflowMetrics();
  const stateMachine = createWorkflowStateMachineSnapshot({
    prompt,
    targetFiles: existingFiles,
    hasTests: existingFiles.some((p) => /\.(test|spec)\.(ts|tsx|js|mjs)$/i.test(p)),
    hasBuildScript: existingFiles.includes('package.json'),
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
      scrubSecrets(serializeWorkflowMetricsJson(metrics, stateMachine), activeSecrets),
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
      rationale: 'Aligned with CARMEN isolated Node 22 sandbox (zero native C++ addons, additive SQLite migrations, real node:test verification).',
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

export async function updateWorkflowStateAsync(params: {
  workflowId: string;
  projectId: string;
  stage?: WorkflowStage;
  status?: PersistedWorkflowStatus;
  metrics?: WorkflowMetrics;
  stateMachine?: PersistedStateMachineSnapshot;
  checkpointVersionId?: string | null;
  lastError?: string | null;
  activeSecrets?: string[];
}): Promise<void> {
  const current = await getEngineeringWorkflowAsync(params.projectId, params.workflowId);
  if (!current) return;
  const nextMetrics = params.metrics ?? current.metrics;
  const nextStateMachine = params.stateMachine ?? current.stateMachine;
  await asyncDb.run(
    `UPDATE project_workflows
     SET stage = ?, status = ?, metrics_json = ?, checkpoint_version_id = ?, last_error = ?, updated_at = datetime('now')
     WHERE id = ? AND project_id = ?`,
    params.stage ?? current.stage,
    params.status ?? current.status,
    scrubSecrets(serializeWorkflowMetricsJson(nextMetrics, nextStateMachine), params.activeSecrets ?? []),
    params.checkpointVersionId !== undefined ? params.checkpointVersionId : current.checkpointVersionId,
    params.lastError !== undefined ? params.lastError : current.lastError,
    params.workflowId,
    params.projectId
  );
}

/**
 * Resumes an interrupted, paused, failed, or cancelled workflow by preserving all completed
 * tasks and state machine records while resetting interrupted/failed entries cleanly.
 */
export async function resumeEngineeringWorkflowAsync(
  projectId: string,
  workflowId: string
): Promise<PersistedWorkflow | null> {
  const wf = await getEngineeringWorkflowAsync(projectId, workflowId);
  if (!wf) return null;

  await asyncDb.run(
    `UPDATE project_workflow_tasks
     SET status = 'pending', error_message = NULL, updated_at = datetime('now')
     WHERE workflow_id = ? AND project_id = ? AND status = 'running'`,
    workflowId,
    projectId
  );

  const nextMetrics: WorkflowMetrics = {
    ...wf.metrics,
    resumedCount: (wf.metrics.resumedCount || 0) + 1,
  };
  const nextStateMachine = wf.stateMachine ? prepareStateMachineResume(wf.stateMachine) : undefined;
  await updateWorkflowStateAsync({
    workflowId,
    projectId,
    stage: nextStateMachine ? mapStateMachineToLegacyStage(nextStateMachine.currentState) : wf.stage,
    status: 'running',
    lastError: null,
    metrics: nextMetrics,
    stateMachine: nextStateMachine,
  });

  return await getEngineeringWorkflowAsync(projectId, workflowId);
}

/**
 * Persistently cancels a workflow and marks any active state/task as cancelled while preserving
 * all previously completed work and transition history.
 */
export async function cancelEngineeringWorkflowAsync(
  projectId: string,
  workflowId: string,
  reason = 'Cancelled by user'
): Promise<PersistedWorkflow | null> {
  const wf = await getEngineeringWorkflowAsync(projectId, workflowId);
  if (!wf) return null;

  await asyncDb.run(
    `UPDATE project_workflow_tasks
     SET status = 'skipped', error_message = ?, updated_at = datetime('now')
     WHERE workflow_id = ? AND project_id = ? AND status = 'running'`,
    reason,
    workflowId,
    projectId
  );

  const nextStateMachine = wf.stateMachine ? cancelWorkflowStateMachine(wf.stateMachine, reason) : undefined;
  await updateWorkflowStateAsync({
    workflowId,
    projectId,
    status: 'cancelled',
    lastError: reason,
    stateMachine: nextStateMachine,
  });

  return await getEngineeringWorkflowAsync(projectId, workflowId);
}

/**
 * Executes the explicit 14-state engineering workflow state machine against a persisted workflow row,
 * persisting every state transition, checkpoint, retry, recovery cycle, and failure record into DB.
 */
export async function executePersistedStateMachineAsync(params: {
  projectId: string;
  workflowId: string;
  handlers?: Partial<Record<EngineeringWorkflowState, StateHandlerFn>>;
  defaultHandler?: StateHandlerFn;
  onCheckpoint?: (state: EngineeringWorkflowState, label: string) => Promise<string | null>;
  stopAfterState?: EngineeringWorkflowState;
  stateTimeouts?: Partial<Record<EngineeringWorkflowState, number>>;
  signal?: AbortSignal;
  activeSecrets?: string[];
}): Promise<PersistedWorkflow> {
  const wf = await getEngineeringWorkflowAsync(params.projectId, params.workflowId);
  if (!wf) {
    throw new Error(`Workflow "${params.workflowId}" tidak ditemukan.`);
  }

  const snapshot: PersistedStateMachineSnapshot =
    wf.stateMachine ??
    createWorkflowStateMachineSnapshot({
      prompt: wf.objective,
      checkpointVersionId: wf.checkpointVersionId,
    });

  const updatedSnapshot = await runWorkflowStateMachineAsync({
    snapshot,
    handlers: params.handlers,
    defaultHandler: params.defaultHandler,
    onCheckpoint: params.onCheckpoint,
    stopAfterState: params.stopAfterState,
    stateTimeouts: params.stateTimeouts,
    signal: params.signal,
    activeSecrets: params.activeSecrets,
    onPersist: async (snap) => {
      await updateWorkflowStateAsync({
        workflowId: params.workflowId,
        projectId: params.projectId,
        stage: mapStateMachineToLegacyStage(snap.currentState),
        status: snap.status,
        stateMachine: snap,
        checkpointVersionId: snap.checkpointVersionId,
        lastError: snap.lastError,
        activeSecrets: params.activeSecrets,
      });
    },
  });

  await updateWorkflowStateAsync({
    workflowId: params.workflowId,
    projectId: params.projectId,
    stage: mapStateMachineToLegacyStage(updatedSnapshot.currentState),
    status: updatedSnapshot.status,
    stateMachine: updatedSnapshot,
    checkpointVersionId: updatedSnapshot.checkpointVersionId,
    lastError: updatedSnapshot.lastError,
    activeSecrets: params.activeSecrets,
  });

  return (await getEngineeringWorkflowAsync(params.projectId, params.workflowId))!;
}

export interface WorkflowTaskExecutionInput {
  workflow: PersistedWorkflow;
  task: PersistedWorkflowTask;
  rolePromptContext: string;
  lockCoordinator: FileLockCoordinator;
}

export interface WorkflowTaskExecutionOutput {
  ok: boolean;
  summary: string;
  error?: string;
  buildRan?: boolean;
  buildOk?: boolean;
  testRan?: boolean;
  testOk?: boolean;
  checkpointVersionId?: string | null;
}

/**
 * Executes a persisted engineering workflow with:
 * - Dependency-ordered DAG scheduling
 * - Safe parallel batches guarded by FileLockCoordinator
 * - Per-task state persistence and checkpointing
 * - Clean interruption/resume support (signal or maxTasksPerRun)
 * - Real telemetry metrics (never fabricated)
 */
export async function executeEngineeringWorkflowAsync(params: {
  projectId: string;
  workflowId: string;
  taskExecutor: (input: WorkflowTaskExecutionInput) => Promise<WorkflowTaskExecutionOutput>;
  onCheckpoint?: (label: string) => Promise<string | null>;
  projectLockedPaths?: string[];
  maxParallel?: number;
  maxTasksPerRun?: number;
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
    signal,
    activeSecrets = [],
  } = params;

  const startedAt = Date.now();
  let wf = await getEngineeringWorkflowAsync(projectId, workflowId);
  if (!wf) {
    throw new Error(`Workflow "${workflowId}" tidak ditemukan.`);
  }

  const metrics: WorkflowMetrics = { ...wf.metrics };
  const lockCoordinator = new FileLockCoordinator();
  let tasksExecutedThisRun = 0;

  await updateWorkflowStateAsync({
    workflowId,
    projectId,
    stage: 'IMPLEMENTATION',
    status: 'running',
    lastError: null,
    metrics,
  });

  while (tasksExecutedThisRun < maxTasksPerRun) {
    if (signal?.aborted) {
      metrics.durationMs += Date.now() - startedAt;
      metrics.peakRssMb = Math.max(metrics.peakRssMb, Math.round(process.memoryUsage().rss / (1024 * 1024)));
      await updateWorkflowStateAsync({ workflowId, projectId, status: 'paused', metrics });
      return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
    }

    wf = (await getEngineeringWorkflowAsync(projectId, workflowId))!;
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
           WHERE id = ? AND project_id = ?`,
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
    await updateWorkflowStateAsync({
      workflowId,
      projectId,
      stage: activeStage,
      status: 'running',
      metrics,
    });

    const memory = await getEngineeringMemoryAsync(projectId);
    const completedSummaries = wf.tasks
      .filter((t) => t.status === 'completed')
      .map((t) => `${t.title}: ${t.resultSummary || 'selesai'}`);

    const batchResults = await Promise.all(
      lockedBatch.map(async (task) => {
        await asyncDb.run(
          `UPDATE project_workflow_tasks
           SET status = 'running', started_at = datetime('now'), updated_at = datetime('now')
           WHERE id = ? AND project_id = ?`,
          task.id,
          projectId
        );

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

        try {
          const outcome = await taskExecutor({
            workflow: wf!,
            task,
            rolePromptContext,
            lockCoordinator,
          });
          return { task, outcome };
        } catch (err) {
          return {
            task,
            outcome: {
              ok: false,
              summary: '',
              error: scrubSecrets(err instanceof Error ? err.message : String(err), activeSecrets),
            } as WorkflowTaskExecutionOutput,
          };
        } finally {
          lockCoordinator.release(task.id);
        }
      })
    );

    let batchHadFailure = false;
    let firstError: string | null = null;

    for (const { task, outcome } of batchResults) {
      tasksExecutedThisRun += 1;
      if (outcome.buildRan) {
        metrics.buildAttempts += 1;
        if (outcome.buildOk) metrics.buildSuccesses += 1;
      }
      if (outcome.testRan) {
        metrics.testAttempts += 1;
        if (outcome.testOk) metrics.testSuccesses += 1;
      }

      if (outcome.ok) {
        let taskCheckpoint = outcome.checkpointVersionId ?? null;
        if (!taskCheckpoint && onCheckpoint) {
          taskCheckpoint = await onCheckpoint(`Workflow task: ${task.title}`).catch(() => null);
        }
        await asyncDb.run(
          `UPDATE project_workflow_tasks
           SET status = 'completed',
               result_summary = ?,
               error_message = NULL,
               checkpoint_version_id = ?,
               completed_at = datetime('now'),
               updated_at = datetime('now')
           WHERE id = ? AND project_id = ?`,
          scrubSecrets(outcome.summary || 'Selesai', activeSecrets).slice(0, 1000),
          taskCheckpoint,
          task.id,
          projectId
        );
      } else {
        batchHadFailure = true;
        const errMsg = scrubSecrets(outcome.error || 'Tugas gagal dijalankan.', activeSecrets).slice(0, 1000);
        if (!firstError) firstError = errMsg;
        await asyncDb.run(
          `UPDATE project_workflow_tasks
           SET status = 'failed',
               error_message = ?,
               updated_at = datetime('now')
           WHERE id = ? AND project_id = ?`,
          errMsg,
          task.id,
          projectId
        );
      }
    }

    await refreshProjectCodeIndexAsync(projectId, activeSecrets).catch(() => {});

    metrics.peakRssMb = Math.max(metrics.peakRssMb, Math.round(process.memoryUsage().rss / (1024 * 1024)));
    metrics.buildSuccessRate = metrics.buildAttempts > 0 ? Math.round((metrics.buildSuccesses / metrics.buildAttempts) * 100) / 100 : 1;
    metrics.testSuccessRate = metrics.testAttempts > 0 ? Math.round((metrics.testSuccesses / metrics.testAttempts) * 100) / 100 : 1;

    if (batchHadFailure) {
      metrics.durationMs += Date.now() - startedAt;
      await updateWorkflowStateAsync({
        workflowId,
        projectId,
        stage: 'DEBUG',
        status: 'failed',
        lastError: firstError,
        metrics,
      });
      return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
    }
  }

  wf = (await getEngineeringWorkflowAsync(projectId, workflowId))!;
  const allCompleted = wf.tasks.length > 0 && wf.tasks.every((t) => t.status === 'completed');
  const anyFailed = wf.tasks.some((t) => t.status === 'failed');
  const nextStatus: PersistedWorkflowStatus = anyFailed ? 'failed' : allCompleted ? 'completed' : 'paused';
  const nextStage: WorkflowStage = allCompleted ? 'RELEASE' : anyFailed ? 'DEBUG' : wf.stage;

  metrics.durationMs += Date.now() - startedAt;
  metrics.taskCompletionRate = wf.progress.completionRate;
  metrics.peakRssMb = Math.max(metrics.peakRssMb, Math.round(process.memoryUsage().rss / (1024 * 1024)));

  await updateWorkflowStateAsync({
    workflowId,
    projectId,
    stage: nextStage,
    status: nextStatus,
    metrics,
  });

  return (await getEngineeringWorkflowAsync(projectId, workflowId))!;
}
