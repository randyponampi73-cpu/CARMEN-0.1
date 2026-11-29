import crypto from 'node:crypto';
import { scrubSecrets } from '../security';

export const ENGINEERING_WORKFLOW_STATES = [
  'REQUEST_RECEIVED',
  'REQUEST_UNDERSTANDING',
  'PROJECT_INSPECTION',
  'CONTEXT_RETRIEVAL',
  'REQUIREMENTS_ANALYSIS',
  'ENGINEERING_PLANNING',
  'PLAN_VALIDATION',
  'IMPLEMENTATION',
  'TOOL_EXECUTION',
  'BUILD_VERIFICATION',
  'TEST_VERIFICATION',
  'SECURITY_REVIEW',
  'REGRESSION_REVIEW',
  'RESULT_REPORTING',
] as const;

export type EngineeringWorkflowState = (typeof ENGINEERING_WORKFLOW_STATES)[number];

export type WorkflowLifecycleStatus =
  | 'planned'
  | 'running'
  | 'paused'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'rolled_back';

export type StateExecutionStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export type WorkflowTaskKind =
  | 'simple_text'
  | 'standard_feature'
  | 'database_change'
  | 'auth_security'
  | 'cross_module_refactor'
  | 'deployment'
  | 'enterprise_fullstack';

export interface WorkflowClassification {
  kind: WorkflowTaskKind;
  complexity: 'low' | 'medium' | 'high';
  touchesDatabase: boolean;
  touchesAuthOrSecurity: boolean;
  isCrossModuleRefactor: boolean;
  touchesDeployment: boolean;
  requiredReviews: string[];
  activeStates: EngineeringWorkflowState[];
  skippedStates: Array<{ state: EngineeringWorkflowState; reason: string }>;
}

export interface StateVerificationEvidence {
  verifiedByTool: boolean;
  toolName?: string;
  exitCode?: number;
  summary: string;
  artifacts?: string[];
  checksPassed?: number;
  checksFailed?: number;
}

export interface StateExecutionOutput {
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
  evidence?: StateVerificationEvidence;
  error?: string;
  retryable?: boolean;
  checkpointVersionId?: string | null;
}

export interface StateExecutionRecord {
  state: EngineeringWorkflowState;
  status: StateExecutionStatus;
  attempts: number;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number;
  summary: string | null;
  outputData?: Record<string, unknown>;
  evidence?: StateVerificationEvidence;
  error: string | null;
  checkpointVersionId: string | null;
  skipReason?: string;
}

export interface StateTransitionRecord {
  id: string;
  from: EngineeringWorkflowState | null;
  to: EngineeringWorkflowState;
  reason: string;
  timestamp: string;
  status: WorkflowLifecycleStatus;
  attempt?: number;
}

export interface WorkflowRetryPolicy {
  maxRetries: number;
  retryDelayMs: number;
  maxRecoveryCycles: number;
  defaultStateTimeoutMs: number;
}

export interface PersistedStateMachineSnapshot {
  version: 1;
  currentState: EngineeringWorkflowState;
  status: WorkflowLifecycleStatus;
  classification: WorkflowClassification;
  retryPolicy: WorkflowRetryPolicy;
  recoveryCycles: number;
  resumedCount: number;
  cancelledAt: string | null;
  lastError: string | null;
  checkpointVersionId: string | null;
  stateRecords: Record<EngineeringWorkflowState, StateExecutionRecord>;
  transitions: StateTransitionRecord[];
  updatedAt: string;
}

export interface StateSpec {
  state: EngineeringWorkflowState;
  description: string;
  requiredInputs: string[];
  expectedOutputs: string[];
  requiresToolEvidence: boolean;
  isCheckpointBoundary: boolean;
  defaultTimeoutMs: number;
  defaultMaxRetries: number;
}

export const STATE_SPECS: Record<EngineeringWorkflowState, StateSpec> = {
  REQUEST_RECEIVED: {
    state: 'REQUEST_RECEIVED',
    description: 'Capture raw user request, project scope, and baseline checkpoint.',
    requiredInputs: ['prompt', 'projectId'],
    expectedOutputs: ['normalizedPrompt', 'checkpointVersionId'],
    requiresToolEvidence: false,
    isCheckpointBoundary: true,
    defaultTimeoutMs: 5_000,
    defaultMaxRetries: 0,
  },
  REQUEST_UNDERSTANDING: {
    state: 'REQUEST_UNDERSTANDING',
    description: 'Classify task complexity, affected domains, and conditional workflow states.',
    requiredInputs: ['normalizedPrompt'],
    expectedOutputs: ['classification'],
    requiresToolEvidence: false,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 10_000,
    defaultMaxRetries: 1,
  },
  PROJECT_INSPECTION: {
    state: 'PROJECT_INSPECTION',
    description: 'Inspect project files, AST index, monorepo packages, and runtime health.',
    requiredInputs: ['projectId'],
    expectedOutputs: ['fileCount', 'packages', 'entryPoints'],
    requiresToolEvidence: false,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 20_000,
    defaultMaxRetries: 1,
  },
  CONTEXT_RETRIEVAL: {
    state: 'CONTEXT_RETRIEVAL',
    description: 'Retrieve budgeted AST symbols, dependency neighbors, and architecture context.',
    requiredInputs: ['normalizedPrompt', 'projectId'],
    expectedOutputs: ['selectedFiles', 'relatedTestFiles', 'estimatedTokens'],
    requiresToolEvidence: false,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 15_000,
    defaultMaxRetries: 1,
  },
  REQUIREMENTS_ANALYSIS: {
    state: 'REQUIREMENTS_ANALYSIS',
    description: 'Extract functional requirements, entities, constraints, and acceptance criteria.',
    requiredInputs: ['normalizedPrompt', 'classification'],
    expectedOutputs: ['prd', 'acceptanceCriteria'],
    requiresToolEvidence: false,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 20_000,
    defaultMaxRetries: 1,
  },
  ENGINEERING_PLANNING: {
    state: 'ENGINEERING_PLANNING',
    description: 'Produce modular architecture plan, file ownership, and dependency-ordered DAG tasks.',
    requiredInputs: ['prd', 'selectedFiles'],
    expectedOutputs: ['architecture', 'taskGraph'],
    requiresToolEvidence: false,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 20_000,
    defaultMaxRetries: 1,
  },
  PLAN_VALIDATION: {
    state: 'PLAN_VALIDATION',
    description: 'Validate acyclic task DAG, file lock safety, and runtime compatibility.',
    requiredInputs: ['taskGraph'],
    expectedOutputs: ['dagValid', 'risks'],
    requiresToolEvidence: false,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 10_000,
    defaultMaxRetries: 0,
  },
  IMPLEMENTATION: {
    state: 'IMPLEMENTATION',
    description: 'Prepare surgical code changes and create pre-mutation checkpoint.',
    requiredInputs: ['selectedFiles'],
    expectedOutputs: ['plannedChanges', 'checkpointVersionId'],
    requiresToolEvidence: false,
    isCheckpointBoundary: true,
    defaultTimeoutMs: 60_000,
    defaultMaxRetries: 1,
  },
  TOOL_EXECUTION: {
    state: 'TOOL_EXECUTION',
    description: 'Execute validated filesystem/database/runtime tools with real tool evidence.',
    requiredInputs: ['plannedChanges'],
    expectedOutputs: ['mutatedFiles', 'toolEvidence'],
    requiresToolEvidence: true,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 90_000,
    defaultMaxRetries: 1,
  },
  BUILD_VERIFICATION: {
    state: 'BUILD_VERIFICATION',
    description: 'Run real project build / typecheck / syntax check inside isolated sandbox.',
    requiredInputs: ['mutatedFiles'],
    expectedOutputs: ['buildOk', 'buildOutput'],
    requiresToolEvidence: true,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 90_000,
    defaultMaxRetries: 1,
  },
  TEST_VERIFICATION: {
    state: 'TEST_VERIFICATION',
    description: 'Execute targeted unit and integration tests and verify real pass/fail outcomes.',
    requiredInputs: ['mutatedFiles'],
    expectedOutputs: ['testsOk', 'testOutput'],
    requiresToolEvidence: true,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 120_000,
    defaultMaxRetries: 1,
  },
  SECURITY_REVIEW: {
    state: 'SECURITY_REVIEW',
    description: 'Verify auth/RBAC boundaries, migration safety, secret hygiene, and sandbox rules.',
    requiredInputs: ['mutatedFiles'],
    expectedOutputs: ['securityOk', 'findings'],
    requiresToolEvidence: true,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 45_000,
    defaultMaxRetries: 0,
  },
  REGRESSION_REVIEW: {
    state: 'REGRESSION_REVIEW',
    description: 'Verify impacted dependents and full regression suite pass without regressions.',
    requiredInputs: ['mutatedFiles', 'relatedTestFiles'],
    expectedOutputs: ['regressionOk', 'regressionOutput'],
    requiresToolEvidence: true,
    isCheckpointBoundary: true,
    defaultTimeoutMs: 120_000,
    defaultMaxRetries: 0,
  },
  RESULT_REPORTING: {
    state: 'RESULT_REPORTING',
    description: 'Compile evidence-backed final report summarizing verified state outcomes.',
    requiredInputs: ['stateRecords'],
    expectedOutputs: ['report'],
    requiresToolEvidence: false,
    isCheckpointBoundary: false,
    defaultTimeoutMs: 10_000,
    defaultMaxRetries: 0,
  },
};

const VERIFICATION_STATES = new Set<EngineeringWorkflowState>([
  'BUILD_VERIFICATION',
  'TEST_VERIFICATION',
  'SECURITY_REVIEW',
  'REGRESSION_REVIEW',
]);

export const DEFAULT_WORKFLOW_RETRY_POLICY: WorkflowRetryPolicy = {
  maxRetries: 1,
  retryDelayMs: 50,
  maxRecoveryCycles: 2,
  defaultStateTimeoutMs: 60_000,
};

export class InvalidWorkflowTransitionError extends Error {
  readonly from: EngineeringWorkflowState;
  readonly to: EngineeringWorkflowState;
  readonly code: string;

  constructor(from: EngineeringWorkflowState, to: EngineeringWorkflowState, reason: string, code = 'INVALID_TRANSITION') {
    super(`Invalid workflow transition ${from} -> ${to}: ${reason}`);
    this.name = 'InvalidWorkflowTransitionError';
    this.from = from;
    this.to = to;
    this.code = code;
  }
}

/**
 * Classifies a request deterministically to build a conditional workflow state plan.
 * Simple copy edits skip heavyweight security/regression/PRD states, while database, auth,
 * refactoring, deployment, and enterprise changes activate mandatory verification gates.
 */
export function classifyWorkflowProfile(params: {
  prompt: string;
  targetFiles?: string[];
  hasTests?: boolean;
  hasBuildScript?: boolean;
}): WorkflowClassification {
  const prompt = String(params.prompt || '').trim();
  const lower = prompt.toLowerCase();
  const targetFiles = params.targetFiles ?? [];
  const targetJoined = targetFiles.join(' ').toLowerCase();

  const touchesDatabase =
    /\b(database|schema\.sql|migration|migrate|sqlite|postgres|postgresql|table|column|foreign key|index|sql)\b/i.test(lower) ||
    /(schema\.sql|migrations?\/|\/db\.|database)/i.test(targetJoined);

  const touchesAuthOrSecurity =
    /\b(auth|authentication|authorization|login|register|password|session|rbac|role|permission|jwt|hmac|csrf|xss|ssrf|secret|encrypt|vault|security|sandbox)\b/i.test(
      lower
    ) || /(auth|security|session|rbac)/i.test(targetJoined);

  const isCrossModuleRefactor =
    /\b(refactor|rename across|multi-module|multi-file|monorepo|restructure|architecture|split module|decouple)\b/i.test(
      lower
    ) || targetFiles.length >= 4;

  const touchesDeployment =
    /\b(deploy|deployment|docker|dockerfile|docker-compose|vercel|netlify|cloudflare|release|production build|ci\/cd)\b/i.test(
      lower
    ) || /(dockerfile|docker-compose|caddyfile|deploy)/i.test(targetJoined);

  const isEnterpriseFullstack =
    /\b(multi-tenant|saas|enterprise|full-stack|fullstack|dashboard|admin panel|e-commerce|inventory|erp|crm)\b/i.test(
      lower
    ) || (touchesDatabase && touchesAuthOrSecurity);

  const isSimpleText =
    !touchesDatabase &&
    !touchesAuthOrSecurity &&
    !isCrossModuleRefactor &&
    !touchesDeployment &&
    !isEnterpriseFullstack &&
    prompt.length < 180 &&
    /\b(typo|copy|text|label|title|heading|subtitle|color|warna|tulisan|teks|ganti teks|ubah teks|rename label|readme|comment)\b/i.test(
      lower
    );

  let kind: WorkflowTaskKind = 'standard_feature';
  let complexity: 'low' | 'medium' | 'high' = 'medium';

  if (isSimpleText) {
    kind = 'simple_text';
    complexity = 'low';
  } else if (isEnterpriseFullstack) {
    kind = 'enterprise_fullstack';
    complexity = 'high';
  } else if (touchesAuthOrSecurity) {
    kind = 'auth_security';
    complexity = 'high';
  } else if (touchesDatabase) {
    kind = 'database_change';
    complexity = 'high';
  } else if (isCrossModuleRefactor) {
    kind = 'cross_module_refactor';
    complexity = 'high';
  } else if (touchesDeployment) {
    kind = 'deployment';
    complexity = 'high';
  }

  const requiredReviews: string[] = [];
  if (touchesDatabase) requiredReviews.push('migration_review');
  if (touchesAuthOrSecurity) requiredReviews.push('security_verification');
  if (isCrossModuleRefactor) requiredReviews.push('dependency_impact_review');
  if (touchesDeployment) requiredReviews.push('deployment_validation');

  const skipReasons = new Map<EngineeringWorkflowState, string>();

  if (kind === 'simple_text') {
    skipReasons.set('REQUIREMENTS_ANALYSIS', 'Simple text/UI copy edit does not require full PRD analysis');
    skipReasons.set('ENGINEERING_PLANNING', 'Single-scope edit does not require multi-module DAG planning');
    skipReasons.set('PLAN_VALIDATION', 'Skipped because ENGINEERING_PLANNING was bypassed for simple text edit');
    skipReasons.set('SECURITY_REVIEW', 'No auth, database, security, or deployment surface modified');
    skipReasons.set('REGRESSION_REVIEW', 'Simple localized text edit with no cross-module impact');
    if (params.hasTests === false) {
      skipReasons.set('TEST_VERIFICATION', 'No test suite configured for simple text edit');
    }
    if (params.hasBuildScript === false) {
      skipReasons.set('BUILD_VERIFICATION', 'No build script configured for simple static text edit');
    }
  } else if (kind === 'standard_feature') {
    if (!touchesAuthOrSecurity && !touchesDeployment && !touchesDatabase) {
      skipReasons.set('SECURITY_REVIEW', 'No authentication, security, database, or deployment surface modified');
    }
  }

  const activeStates: EngineeringWorkflowState[] = [];
  const skippedStates: Array<{ state: EngineeringWorkflowState; reason: string }> = [];

  for (const state of ENGINEERING_WORKFLOW_STATES) {
    const reason = skipReasons.get(state);
    if (reason) {
      skippedStates.push({ state, reason });
    } else {
      activeStates.push(state);
    }
  }

  return {
    kind,
    complexity,
    touchesDatabase,
    touchesAuthOrSecurity,
    isCrossModuleRefactor,
    touchesDeployment,
    requiredReviews,
    activeStates,
    skippedStates,
  };
}

/**
 * Creates a fresh persisted state machine snapshot for a workflow request.
 */
export function createWorkflowStateMachineSnapshot(params: {
  prompt: string;
  targetFiles?: string[];
  hasTests?: boolean;
  hasBuildScript?: boolean;
  checkpointVersionId?: string | null;
  retryPolicy?: Partial<WorkflowRetryPolicy>;
}): PersistedStateMachineSnapshot {
  const now = new Date().toISOString();
  const classification = classifyWorkflowProfile({
    prompt: params.prompt,
    targetFiles: params.targetFiles,
    hasTests: params.hasTests,
    hasBuildScript: params.hasBuildScript,
  });
  const skippedMap = new Map(classification.skippedStates.map((s) => [s.state, s.reason]));

  const stateRecords = {} as Record<EngineeringWorkflowState, StateExecutionRecord>;
  for (const state of ENGINEERING_WORKFLOW_STATES) {
    const skipReason = skippedMap.get(state);
    stateRecords[state] = {
      state,
      status: skipReason ? 'skipped' : 'pending',
      attempts: 0,
      startedAt: null,
      completedAt: null,
      durationMs: 0,
      summary: skipReason ? `Skipped: ${skipReason}` : null,
      error: null,
      checkpointVersionId: null,
      ...(skipReason ? { skipReason } : {}),
    };
  }

  const retryPolicy: WorkflowRetryPolicy = {
    ...DEFAULT_WORKFLOW_RETRY_POLICY,
    ...(params.retryPolicy || {}),
  };

  return {
    version: 1,
    currentState: 'REQUEST_RECEIVED',
    status: 'planned',
    classification,
    retryPolicy,
    recoveryCycles: 0,
    resumedCount: 0,
    cancelledAt: null,
    lastError: null,
    checkpointVersionId: params.checkpointVersionId ?? null,
    stateRecords,
    transitions: [
      {
        id: `tr_${crypto.randomUUID().slice(0, 8)}`,
        from: null,
        to: 'REQUEST_RECEIVED',
        reason: `Initialized conditional workflow (${classification.kind}, ${classification.activeStates.length}/14 active states)`,
        timestamp: now,
        status: 'planned',
      },
    ],
    updatedAt: now,
  };
}

/**
 * Validates whether transitioning from `from` to `to` is legal under the workflow's active state plan.
 * Prevents skipping mandatory states (e.g., jumping over BUILD/TEST/SECURITY verification to RESULT_REPORTING)
 * while allowing controlled recovery loops from failed verification back to IMPLEMENTATION.
 */
export function validateStateTransition(
  snapshot: PersistedStateMachineSnapshot,
  from: EngineeringWorkflowState,
  to: EngineeringWorkflowState,
  options: { isRecoveryLoop?: boolean } = {}
): { valid: true } | { valid: false; reason: string; code: string } {
  if (snapshot.status === 'cancelled' || snapshot.status === 'rolled_back') {
    return {
      valid: false,
      code: 'TERMINAL_STATUS',
      reason: `Workflow is in terminal status "${snapshot.status}" and cannot transition without explicit resume`,
    };
  }

  const active = snapshot.classification.activeStates;
  const fromIdx = active.indexOf(from);
  const toIdx = active.indexOf(to);

  if (fromIdx === -1) {
    return { valid: false, code: 'INACTIVE_SOURCE', reason: `Source state "${from}" is not active in this workflow` };
  }
  if (toIdx === -1) {
    return { valid: false, code: 'INACTIVE_TARGET', reason: `Target state "${to}" is skipped in this workflow profile` };
  }
  if (from === to) {
    return { valid: false, code: 'SELF_TRANSITION', reason: `Self-transition on "${from}" is not allowed; use retry policy` };
  }

  // Controlled recovery loop: failed verification state -> IMPLEMENTATION
  if (options.isRecoveryLoop) {
    if (!VERIFICATION_STATES.has(from) || to !== 'IMPLEMENTATION') {
      return {
        valid: false,
        code: 'INVALID_RECOVERY_LOOP',
        reason: `Recovery loop is only allowed from verification states back to IMPLEMENTATION`,
      };
    }
    if (snapshot.recoveryCycles >= snapshot.retryPolicy.maxRecoveryCycles) {
      return {
        valid: false,
        code: 'RECOVERY_LIMIT_EXCEEDED',
        reason: `Recovery cycle limit (${snapshot.retryPolicy.maxRecoveryCycles}) reached`,
      };
    }
    return { valid: true };
  }

  // Normal forward transition must be strictly to the next active state in sequence
  if (toIdx !== fromIdx + 1) {
    const skippedMandatory = active.slice(Math.min(fromIdx, toIdx) + 1, Math.max(fromIdx, toIdx));
    return {
      valid: false,
      code: toIdx < fromIdx ? 'BACKWARD_WITHOUT_RECOVERY' : 'SKIPPED_MANDATORY_STATE',
      reason:
        toIdx < fromIdx
          ? `Backward transition ${from} -> ${to} requires explicit recovery loop`
          : `Cannot jump from ${from} to ${to}; mandatory active state(s) pending: ${skippedMandatory.join(', ')}`,
    };
  }

  // Source state must be completed before advancing forward
  const fromRec = snapshot.stateRecords[from];
  if (fromRec.status !== 'completed') {
    return {
      valid: false,
      code: 'SOURCE_NOT_COMPLETED',
      reason: `Cannot advance from "${from}" while its status is "${fromRec.status}"`,
    };
  }

  // Evidence-gated states MUST have verified tool evidence (never accept model prose alone)
  if (STATE_SPECS[from].requiresToolEvidence && !fromRec.evidence?.verifiedByTool) {
    return {
      valid: false,
      code: 'UNVERIFIED_COMPLETION',
      reason: `State "${from}" requires verified tool execution evidence before transitioning to "${to}"`,
    };
  }

  return { valid: true };
}

/**
 * Transitions the snapshot safely after validating transition rules. Throws `InvalidWorkflowTransitionError` on violation.
 */
export function transitionWorkflowState(
  snapshot: PersistedStateMachineSnapshot,
  to: EngineeringWorkflowState,
  reason: string,
  options: { isRecoveryLoop?: boolean; nextStatus?: WorkflowLifecycleStatus } = {}
): PersistedStateMachineSnapshot {
  const from = snapshot.currentState;
  const check = validateStateTransition(snapshot, from, to, { isRecoveryLoop: options.isRecoveryLoop });
  if (!check.valid) {
    throw new InvalidWorkflowTransitionError(from, to, check.reason, check.code);
  }

  const now = new Date().toISOString();
  const nextStatus = options.nextStatus ?? snapshot.status;

  if (options.isRecoveryLoop) {
    snapshot.recoveryCycles += 1;
    // Reset states from IMPLEMENTATION onward to pending for the recovery cycle
    const implIdx = snapshot.classification.activeStates.indexOf('IMPLEMENTATION');
    for (let i = implIdx; i < snapshot.classification.activeStates.length; i += 1) {
      const st = snapshot.classification.activeStates[i];
      if (st === 'RESULT_REPORTING') continue;
      snapshot.stateRecords[st] = {
        ...snapshot.stateRecords[st],
        status: 'pending',
        error: null,
      };
    }
  }

  snapshot.currentState = to;
  snapshot.status = nextStatus;
  snapshot.updatedAt = now;
  snapshot.transitions.push({
    id: `tr_${crypto.randomUUID().slice(0, 8)}`,
    from,
    to,
    reason,
    timestamp: now,
    status: nextStatus,
  });

  return snapshot;
}

/**
 * Cancels a state machine snapshot safely while preserving completed state history.
 */
export function cancelWorkflowStateMachine(
  snapshot: PersistedStateMachineSnapshot,
  reason = 'Cancelled by user'
): PersistedStateMachineSnapshot {
  const now = new Date().toISOString();
  const cur = snapshot.stateRecords[snapshot.currentState];
  if (cur && (cur.status === 'pending' || cur.status === 'running')) {
    cur.status = 'cancelled';
    cur.error = reason;
    cur.completedAt = now;
  }
  snapshot.status = 'cancelled';
  snapshot.cancelledAt = now;
  snapshot.lastError = reason;
  snapshot.updatedAt = now;
  snapshot.transitions.push({
    id: `tr_${crypto.randomUUID().slice(0, 8)}`,
    from: snapshot.currentState,
    to: snapshot.currentState,
    reason,
    timestamp: now,
    status: 'cancelled',
  });
  return snapshot;
}

/**
 * Prepares a paused, failed, or cancelled workflow snapshot to resume cleanly from the first
 * non-completed active state without re-executing already completed states.
 */
export function prepareStateMachineResume(snapshot: PersistedStateMachineSnapshot): PersistedStateMachineSnapshot {
  const now = new Date().toISOString();
  const nextPending =
    snapshot.classification.activeStates.find((st) => snapshot.stateRecords[st].status !== 'completed') ??
    snapshot.classification.activeStates[snapshot.classification.activeStates.length - 1];

  const rec = snapshot.stateRecords[nextPending];
  if (rec.status === 'failed' || rec.status === 'cancelled' || rec.status === 'running') {
    rec.status = 'pending';
    rec.error = null;
  }

  snapshot.currentState = nextPending;
  snapshot.status = 'running';
  snapshot.cancelledAt = null;
  snapshot.lastError = null;
  snapshot.resumedCount += 1;
  snapshot.updatedAt = now;
  snapshot.transitions.push({
    id: `tr_${crypto.randomUUID().slice(0, 8)}`,
    from: snapshot.currentState,
    to: nextPending,
    reason: `Resumed workflow from state ${nextPending} (resume #${snapshot.resumedCount})`,
    timestamp: now,
    status: 'running',
  });
  return snapshot;
}

export type StateHandlerFn = (ctx: {
  state: EngineeringWorkflowState;
  snapshot: PersistedStateMachineSnapshot;
  attempt: number;
  recoveryCycle: number;
  previousFailure: { state: EngineeringWorkflowState; error: string } | null;
  signal?: AbortSignal;
}) => Promise<StateExecutionOutput>;

async function executeWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  state: EngineeringWorkflowState
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`STATE_TIMEOUT: State "${state}" exceeded timeout of ${timeoutMs}ms`));
        }, Math.max(20, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs the engineering workflow state machine from its current active state until completion,
 * pause (`stopAfterState`), cancellation (`AbortSignal`), or unrecoverable failure.
 * Persists snapshot after every state transition and enforces evidence verification & retry/recovery policies.
 */
export async function runWorkflowStateMachineAsync(params: {
  snapshot: PersistedStateMachineSnapshot;
  handlers?: Partial<Record<EngineeringWorkflowState, StateHandlerFn>>;
  defaultHandler?: StateHandlerFn;
  onPersist?: (snapshot: PersistedStateMachineSnapshot) => Promise<void>;
  onCheckpoint?: (state: EngineeringWorkflowState, label: string) => Promise<string | null>;
  stopAfterState?: EngineeringWorkflowState;
  stateTimeouts?: Partial<Record<EngineeringWorkflowState, number>>;
  signal?: AbortSignal;
  activeSecrets?: string[];
}): Promise<PersistedStateMachineSnapshot> {
  const {
    snapshot,
    handlers = {},
    defaultHandler,
    onPersist,
    onCheckpoint,
    stopAfterState,
    stateTimeouts = {},
    signal,
    activeSecrets = [],
  } = params;

  const persist = async () => {
    snapshot.updatedAt = new Date().toISOString();
    if (onPersist) await onPersist(snapshot);
  };

  if (snapshot.status === 'planned' || snapshot.status === 'paused') {
    snapshot.status = 'running';
    snapshot.lastError = null;
    await persist();
  }

  let previousFailure: { state: EngineeringWorkflowState; error: string } | null = null;
  const active = snapshot.classification.activeStates;

  while (true) {
    if (signal?.aborted) {
      cancelWorkflowStateMachine(snapshot, 'Workflow execution cancelled via AbortSignal');
      await persist();
      return snapshot;
    }

    const currentState = snapshot.currentState;
    const currentIdx = active.indexOf(currentState);
    if (currentIdx === -1) {
      snapshot.status = 'failed';
      snapshot.lastError = `Active state "${currentState}" not found in workflow plan`;
      await persist();
      return snapshot;
    }

    const rec = snapshot.stateRecords[currentState];
    const spec = STATE_SPECS[currentState];

    // If current state is already completed (e.g., resuming after a previous stop), advance cleanly
    if (rec.status !== 'completed') {
      const handler = handlers[currentState] ?? defaultHandler;
      if (!handler) {
        rec.status = 'failed';
        rec.error = `No handler registered for workflow state "${currentState}"`;
        snapshot.status = 'failed';
        snapshot.lastError = rec.error;
        await persist();
        return snapshot;
      }

      // Create checkpoint at checkpoint boundaries if requested
      if (spec.isCheckpointBoundary && onCheckpoint && !rec.checkpointVersionId) {
        const cpId = await onCheckpoint(currentState, `Pre-${currentState} checkpoint`).catch(() => null);
        if (cpId) {
          rec.checkpointVersionId = cpId;
          if (!snapshot.checkpointVersionId) snapshot.checkpointVersionId = cpId;
        }
      }

      const maxAttempts = 1 + Math.max(0, Math.min(5, snapshot.retryPolicy.maxRetries ?? spec.defaultMaxRetries));
      const timeoutMs =
        stateTimeouts[currentState] ??
        Math.min(snapshot.retryPolicy.defaultStateTimeoutMs, spec.defaultTimeoutMs);

      let finalOutput: StateExecutionOutput | null = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (signal?.aborted) {
          cancelWorkflowStateMachine(snapshot, 'Workflow execution cancelled via AbortSignal');
          await persist();
          return snapshot;
        }

        const attemptStart = Date.now();
        rec.status = 'running';
        rec.attempts += 1;
        if (!rec.startedAt) rec.startedAt = new Date().toISOString();
        rec.error = null;
        await persist();

        try {
          const out = await executeWithTimeout(
            () =>
              handler({
                state: currentState,
                snapshot,
                attempt,
                recoveryCycle: snapshot.recoveryCycles,
                previousFailure,
                signal,
              }),
            timeoutMs,
            currentState
          );

          rec.durationMs += Date.now() - attemptStart;

          // Reject unverified completion claims on evidence-gated states!
          if (out.ok && spec.requiresToolEvidence && !out.evidence?.verifiedByTool) {
            finalOutput = {
              ok: false,
              summary: out.summary,
              error: `UNVERIFIED_COMPLETION: State "${currentState}" cannot be marked completed without verified tool execution evidence.`,
              retryable: false,
            };
            break;
          }

          finalOutput = out;
          if (out.ok || !out.retryable || attempt >= maxAttempts) {
            break;
          }
        } catch (err) {
          rec.durationMs += Date.now() - attemptStart;
          const rawMsg = err instanceof Error ? err.message : String(err);
          const isTimeout = rawMsg.includes('STATE_TIMEOUT');
          finalOutput = {
            ok: false,
            summary: '',
            error: scrubSecrets(rawMsg, activeSecrets),
            retryable: isTimeout,
          };
          if (!isTimeout || attempt >= maxAttempts) {
            break;
          }
        }

        if (snapshot.retryPolicy.retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, snapshot.retryPolicy.retryDelayMs));
        }
      }

      if (!finalOutput || !finalOutput.ok) {
        const cleanErr = scrubSecrets(finalOutput?.error || `State "${currentState}" failed`, activeSecrets);
        rec.status = 'failed';
        rec.error = cleanErr;
        rec.summary = finalOutput?.summary ? scrubSecrets(finalOutput.summary, activeSecrets) : rec.summary;
        rec.evidence = finalOutput?.evidence;
        rec.completedAt = new Date().toISOString();

        // Check if failure recovery loop back to IMPLEMENTATION is allowed
        if (
          VERIFICATION_STATES.has(currentState) &&
          active.includes('IMPLEMENTATION') &&
          snapshot.recoveryCycles < snapshot.retryPolicy.maxRecoveryCycles
        ) {
          previousFailure = { state: currentState, error: cleanErr };
          transitionWorkflowState(
            snapshot,
            'IMPLEMENTATION',
            `Failure recovery cycle #${snapshot.recoveryCycles + 1} triggered by ${currentState}: ${cleanErr.slice(0, 140)}`,
            { isRecoveryLoop: true, nextStatus: 'running' }
          );
          await persist();
          continue;
        }

        snapshot.status = 'failed';
        snapshot.lastError = cleanErr;
        await persist();
        return snapshot;
      }

      // State succeeded with valid evidence
      rec.status = 'completed';
      rec.summary = scrubSecrets(finalOutput.summary || 'Completed', activeSecrets).slice(0, 1000);
      rec.outputData = finalOutput.data;
      rec.evidence = finalOutput.evidence;
      rec.error = null;
      rec.completedAt = new Date().toISOString();
      if (finalOutput.checkpointVersionId) {
        rec.checkpointVersionId = finalOutput.checkpointVersionId;
      }
      previousFailure = null;
      await persist();
    }

    // Controlled pause point (e.g., simulating interruption or human review breakpoint)
    if (stopAfterState && currentState === stopAfterState) {
      if (currentIdx + 1 < active.length) {
        transitionWorkflowState(
          snapshot,
          active[currentIdx + 1],
          `Paused after completing ${currentState}`,
          { nextStatus: 'paused' }
        );
      } else {
        snapshot.status = 'completed';
      }
      await persist();
      return snapshot;
    }

    // Final state reached -> complete workflow
    if (currentIdx + 1 >= active.length) {
      snapshot.status = 'completed';
      snapshot.lastError = null;
      await persist();
      return snapshot;
    }

    // Advance to next active state with strict transition validation
    const nextState = active[currentIdx + 1];
    transitionWorkflowState(
      snapshot,
      nextState,
      `Completed ${currentState} -> entering ${nextState}`,
      { nextStatus: 'running' }
    );
    await persist();
  }
}
