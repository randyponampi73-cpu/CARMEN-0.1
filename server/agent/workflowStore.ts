import { asyncDb } from '../db';
import { parseJsonColumn } from '../db/dialect';
import { normalizeProjectPath, scrubSecrets } from '../security';
import {
  computeMilestoneProgress,
  type ArchitecturePlan,
  type MilestoneProgress,
  type ProjectPrd,
  type WorkflowStage,
  type WorkflowTaskSpec,
} from './projectIntelligence';
import type { EngineeringRole } from './roles';
import type { EngineeringWorkflowState, PersistedStateMachineSnapshot } from './workflowStateMachine';

export type PersistedWorkflowStatus =
  | 'planned'
  | 'running'
  | 'paused'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'rolled_back';
export type PersistedTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped' | 'cancelled';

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
  revision: number;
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

export function mapTaskRow(row: Record<string, unknown>): PersistedWorkflowTask {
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

export type StoredMetricsEnvelope = Partial<WorkflowMetrics> & {
  __revision?: number;
  __stateMachine?: PersistedStateMachineSnapshot;
};

export function scrubUnknownDeep(value: unknown, activeSecrets: string[]): unknown {
  if (!activeSecrets || activeSecrets.length === 0) return value;
  if (typeof value === 'string') return scrubSecrets(value, activeSecrets);
  if (Array.isArray(value)) return value.map((item) => scrubUnknownDeep(item, activeSecrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknownDeep(v, activeSecrets);
    }
    return out;
  }
  return value;
}

export function serializeWorkflowMetricsJson(
  metrics: WorkflowMetrics,
  revision: number,
  stateMachine?: PersistedStateMachineSnapshot,
  activeSecrets: string[] = []
): string {
  const payload: StoredMetricsEnvelope = stateMachine
    ? { ...metrics, __revision: revision, __stateMachine: { ...stateMachine, revision } }
    : { ...metrics, __revision: revision };
  const scrubbedPayload = scrubUnknownDeep(payload, activeSecrets);
  return scrubSecrets(JSON.stringify(scrubbedPayload), activeSecrets);
}

export function mapStateMachineToLegacyStage(state: EngineeringWorkflowState): WorkflowStage {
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

export function mapWorkflowRow(row: Record<string, unknown>, tasks: PersistedWorkflowTask[]): PersistedWorkflow {
  const progress = computeMilestoneProgress(tasks);
  const rawMetrics = parseJsonColumn<StoredMetricsEnvelope>(row.metrics_json, {});
  const { __stateMachine, __revision, ...metricFields } = rawMetrics;
  const metrics: WorkflowMetrics = {
    ...createInitialWorkflowMetrics(),
    ...metricFields,
    taskCompletionRate: progress.completionRate,
  };
  const revision =
    typeof __revision === 'number' && Number.isInteger(__revision) && __revision >= 1
      ? __revision
      : typeof __stateMachine?.revision === 'number' && __stateMachine.revision >= 1
        ? __stateMachine.revision
        : 1;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    objective: String(row.objective),
    stage: (row.stage as WorkflowStage) || 'REQUIREMENTS',
    status: (row.status as PersistedWorkflowStatus) || 'planned',
    revision,
    prd: parseJsonColumn<ProjectPrd>(row.prd_json, {} as ProjectPrd),
    architecture: parseJsonColumn<ArchitecturePlan>(row.architecture_json, {} as ArchitecturePlan),
    metrics,
    ...(__stateMachine
      ? {
          stateMachine: {
            ...__stateMachine,
            workflowId: __stateMachine.workflowId || String(row.id),
            revision,
            compactedTransitionsCount: __stateMachine.compactedTransitionsCount ?? 0,
          },
        }
      : {}),
    checkpointVersionId: row.checkpoint_version_id ? String(row.checkpoint_version_id) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    tasks,
    progress,
  };
}

/**
 * Loads real project structural evidence (file list + package.json scripts) without treating
 * the entire repository file list as mutated `targetFiles`.
 */
export async function loadProjectClassificationEvidenceAsync(projectId: string): Promise<{
  projectFiles: string[];
  packageJsonContent?: string;
}> {
  const fileRows = await asyncDb.all<{ path: string }>(
    'SELECT path FROM project_files WHERE project_id = ? ORDER BY path ASC',
    projectId
  );
  const projectFiles = fileRows.map((r) => r.path);
  const pkgRow = await asyncDb.get<{ content: string }>(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'package.json'
  );
  return {
    projectFiles,
    packageJsonContent: pkgRow?.content,
  };
}

/**
 * Extracts target files explicitly referenced in the prompt (or matched against existing project files)
 * so localized edits are not falsely promoted to cross-module refactors just because a repo has >=4 files.
 */
export function inferTargetFilesFromPrompt(prompt: string, projectFiles: string[]): string[] {
  const targets = new Set<string>();
  const lowerPrompt = prompt.toLowerCase();

  const explicitPathRegex = /\b(?:[\w.-]+\/)*[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|json|sql|ya?ml|toml|css|scss|html|md|lock|env)\b|\b(?:Dockerfile|Caddyfile)\b/gi;
  for (const match of prompt.matchAll(explicitPathRegex)) {
    const norm = normalizeProjectPath(match[0]);
    if (norm) targets.add(norm);
  }

  for (const filePath of projectFiles) {
    if (lowerPrompt.includes(filePath.toLowerCase())) {
      targets.add(filePath);
    }
  }

  return Array.from(targets);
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
