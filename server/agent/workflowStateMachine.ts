import crypto from 'node:crypto';
import { scrubSecrets } from '../security';
import { isKnownAgentTool } from './toolRegistry';
import {
  createRoleHandoffPacket,
  getAllowedToolsForRoleInState,
  MAX_ROLE_HANDOFFS,
  resolveRoleForWorkflowState,
  type EngineeringRole,
  type RoleHandoffPacket,
} from './roles';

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
  | 'dependency_change'
  | 'cross_module_refactor'
  | 'deployment'
  | 'enterprise_fullstack';

export interface WorkflowClassification {
  kind: WorkflowTaskKind;
  complexity: 'low' | 'medium' | 'high';
  touchesDatabase: boolean;
  touchesAuthOrSecurity: boolean;
  touchesDependencies: boolean;
  isCrossModuleRefactor: boolean;
  touchesDeployment: boolean;
  requiredReviews: string[];
  activeStates: EngineeringWorkflowState[];
  skippedStates: Array<{ state: EngineeringWorkflowState; reason: string }>;
  targetFiles?: string[];
  projectEvidence?: {
    projectFileCount: number;
    hasPackageJson: boolean;
    hasBuildScript: boolean;
    hasTests: boolean;
  };
}

export interface StateVerificationEvidence {
  verifiedByTool: boolean;
  executionId: string;
  workflowId: string;
  state: EngineeringWorkflowState;
  executedByRole?: EngineeringRole;
  toolName: string;
  exitCode: number;
  executedAt: string;
  summary: string;
  outputHash: string;
  attestation: string;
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
  handoff?: {
    ownedFiles?: string[];
    producedArtifacts?: string[];
    constraints?: string[];
    openRisks?: string[];
    acceptanceCriteria?: string[];
  };
}

export interface StateExecutionRecord {
  state: EngineeringWorkflowState;
  assignedRole?: EngineeringRole;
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
  recoveredFromCrash?: boolean;
}

export interface StateTransitionRecord {
  id: string;
  from: EngineeringWorkflowState | null;
  to: EngineeringWorkflowState;
  reason: string;
  timestamp: string;
  status: WorkflowLifecycleStatus | 'skipped';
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
  workflowId: string;
  revision: number;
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
  compactedTransitionsCount: number;
  roleHandoffs?: RoleHandoffPacket[];
  updatedAt: string;
}

export interface StateSpec {
  state: EngineeringWorkflowState;
  description: string;
  requiredInputs: string[];
  expectedOutputs: string[];
  requiresToolEvidence: boolean;
  isCheckpointBoundary: boolean;
  isMutationState: boolean;
  defaultTimeoutMs: number;
  defaultMaxRetries: number;
}

export const MAX_STATE_OUTPUT_DATA_BYTES = 4096;
export const MAX_STATE_SUMMARY_CHARS = 1000;
export const MAX_STATE_ARTIFACTS = 32;
export const MAX_STATE_TRANSITIONS = 200;

export const STATE_SPECS: Record<EngineeringWorkflowState, StateSpec> = {
  REQUEST_RECEIVED: {
    state: 'REQUEST_RECEIVED',
    description: 'Capture raw user request, project scope, and baseline checkpoint.',
    requiredInputs: ['prompt', 'projectId'],
    expectedOutputs: ['normalizedPrompt', 'checkpointVersionId'],
    requiresToolEvidence: false,
    isCheckpointBoundary: true,
    isMutationState: false,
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
    isMutationState: false,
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
    isMutationState: false,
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
    isMutationState: false,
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
    isMutationState: false,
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
    isMutationState: false,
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
    isMutationState: false,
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
    isMutationState: true,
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
    isMutationState: true,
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
    isMutationState: false,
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
    isMutationState: false,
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
    isMutationState: false,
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
    isMutationState: false,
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
    isMutationState: false,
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

const TERMINAL_STATUSES = new Set<WorkflowLifecycleStatus>(['cancelled', 'completed', 'rolled_back']);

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
  readonly status = 409;

  constructor(from: EngineeringWorkflowState, to: EngineeringWorkflowState, reason: string, code = 'INVALID_TRANSITION') {
    super(`Invalid workflow transition ${from} -> ${to}: ${reason}`);
    this.name = 'InvalidWorkflowTransitionError';
    this.from = from;
    this.to = to;
    this.code = code;
  }
}

export class WorkflowStateConflictError extends Error {
  readonly code: string;
  readonly status = 409;

  constructor(message: string, code = 'WORKFLOW_STATE_CONFLICT') {
    super(message);
    this.name = 'WorkflowStateConflictError';
    this.code = code;
  }
}

// ============================================================================
// CRYPTOGRAPHICALLY ATTESTED TOOL EXECUTION EVIDENCE (F-01, F-02)
// ============================================================================
const EPHEMERAL_EVIDENCE_SEED = crypto.randomBytes(32).toString('hex');

function getEvidenceSigningKey(): Buffer {
  const rootSecret =
    (process.env.CARMEN_MASTER_KEY || '').trim() ||
    (process.env.ENCRYPTION_SECRET || '').trim() ||
    EPHEMERAL_EVIDENCE_SEED;
  return crypto.createHmac('sha256', rootSecret).update('carmen:workflow-evidence:v1').digest();
}

function buildEvidenceSigningPayload(fields: {
  executionId: string;
  workflowId: string;
  state: EngineeringWorkflowState;
  executedByRole?: EngineeringRole;
  toolName: string;
  exitCode: number;
  executedAt: string;
  outputHash: string;
  checksPassed?: number;
  checksFailed?: number;
}): string {
  return [
    'v1',
    fields.executionId,
    fields.workflowId,
    fields.state,
    fields.executedByRole ?? '',
    fields.toolName,
    String(fields.exitCode),
    fields.executedAt,
    fields.outputHash,
    String(fields.checksPassed ?? ''),
    String(fields.checksFailed ?? ''),
  ].join('|');
}

function signEvidenceFields(fields: Parameters<typeof buildEvidenceSigningPayload>[0]): string {
  return crypto
    .createHmac('sha256', getEvidenceSigningKey())
    .update(buildEvidenceSigningPayload(fields))
    .digest('hex');
}

export interface RealToolExecutionResult {
  ok: boolean;
  exitCode: number;
  output: string;
  summary?: string;
  artifacts?: string[];
  checksPassed?: number;
  checksFailed?: number;
}

/**
 * Only sanctioned runtime bridge for producing attested `StateVerificationEvidence`.
 * Executes a real tool callback, inspects its actual exit code / pass counters, hashes
 * the raw output, binds workflowId + state + executedByRole + timestamp, and signs the attestation ONLY
 * if the tool genuinely succeeded (`ok === true && exitCode === 0 && (checksFailed ?? 0) === 0`).
 */
export async function executeVerifiedToolForWorkflowStateAsync(params: {
  workflowId: string;
  state: EngineeringWorkflowState;
  executedByRole?: EngineeringRole;
  toolName: string;
  runTool: (ctx: { signal?: AbortSignal }) => Promise<RealToolExecutionResult>;
  signal?: AbortSignal;
  activeSecrets?: string[];
}): Promise<{ ok: boolean; evidence: StateVerificationEvidence; rawOutput: string }> {
  const { workflowId, state, executedByRole, toolName, runTool, signal, activeSecrets = [] } = params;

  if (!workflowId || !workflowId.trim()) {
    throw new Error('INVALID_WORKFLOW_ID: workflowId is required to execute verified workflow tool.');
  }
  if (!isKnownAgentTool(toolName)) {
    throw new Error(`INVALID_TOOL_IDENTITY: Tool "${toolName}" is not registered in CANONICAL_AGENT_TOOLS.`);
  }

  const executionId = `exec_${crypto.randomUUID().slice(0, 12)}`;
  const executedAt = new Date().toISOString();

  let toolRes: RealToolExecutionResult;
  try {
    toolRes = await runTool({ signal });
  } catch (err) {
    const errMsg = scrubSecrets(err instanceof Error ? err.message : String(err), activeSecrets);
    const outputHash = crypto.createHash('sha256').update(errMsg).digest('hex');
    return {
      ok: false,
      rawOutput: errMsg,
      evidence: {
        verifiedByTool: false,
        executionId,
        workflowId,
        state,
        ...(executedByRole ? { executedByRole } : {}),
        toolName,
        exitCode: 1,
        executedAt,
        summary: errMsg.slice(0, MAX_STATE_SUMMARY_CHARS),
        outputHash,
        attestation: '',
      },
    };
  }

  const cleanOutput = scrubSecrets(String(toolRes.output ?? ''), activeSecrets);
  const outputHash = crypto.createHash('sha256').update(cleanOutput).digest('hex');
  const exitCode = Number.isFinite(toolRes.exitCode) ? Math.trunc(toolRes.exitCode) : toolRes.ok ? 0 : 1;
  const checksPassed = typeof toolRes.checksPassed === 'number' ? Math.max(0, Math.trunc(toolRes.checksPassed)) : undefined;
  const checksFailed = typeof toolRes.checksFailed === 'number' ? Math.max(0, Math.trunc(toolRes.checksFailed)) : undefined;
  const passed = toolRes.ok === true && exitCode === 0 && (checksFailed ?? 0) === 0;

  const summary = scrubSecrets(
    String(toolRes.summary || cleanOutput || (passed ? `${toolName} succeeded` : `${toolName} failed`)),
    activeSecrets
  ).slice(0, MAX_STATE_SUMMARY_CHARS);

  const artifacts = Array.isArray(toolRes.artifacts)
    ? toolRes.artifacts
        .slice(0, MAX_STATE_ARTIFACTS)
        .map((a) => scrubSecrets(String(a), activeSecrets).slice(0, 260))
    : undefined;

  const attestation = passed
    ? signEvidenceFields({
        executionId,
        workflowId,
        state,
        executedByRole,
        toolName,
        exitCode,
        executedAt,
        outputHash,
        checksPassed,
        checksFailed,
      })
    : '';

  return {
    ok: passed,
    rawOutput: cleanOutput,
    evidence: {
      verifiedByTool: passed,
      executionId,
      workflowId,
      state,
      ...(executedByRole ? { executedByRole } : {}),
      toolName,
      exitCode,
      executedAt,
      summary,
      outputHash,
      attestation,
      ...(artifacts ? { artifacts } : {}),
      ...(checksPassed !== undefined ? { checksPassed } : {}),
      ...(checksFailed !== undefined ? { checksFailed } : {}),
    },
  };
}

/**
 * Cryptographically and structurally verifies `StateVerificationEvidence`.
 * Rejects plain-boolean spoofing (`verifiedByTool: true` without valid HMAC attestation),
 * unknown tools, non-zero exit codes, failed checks, invalid timestamps, or cross-workflow/state/role replay.
 */
export function verifyStateEvidence(
  evidence: StateVerificationEvidence | undefined,
  expected: { workflowId: string; state: EngineeringWorkflowState; expectedRole?: EngineeringRole }
): { valid: true } | { valid: false; code: string; reason: string } {
  if (!evidence || typeof evidence !== 'object') {
    return {
      valid: false,
      code: 'UNVERIFIED_COMPLETION',
      reason: `State "${expected.state}" requires verified tool execution evidence.`,
    };
  }
  if (evidence.verifiedByTool !== true) {
    return {
      valid: false,
      code: 'UNVERIFIED_COMPLETION',
      reason: `State "${expected.state}" evidence is not marked verifiedByTool=true.`,
    };
  }
  if (typeof evidence.toolName !== 'string' || !evidence.toolName.trim() || !isKnownAgentTool(evidence.toolName)) {
    return {
      valid: false,
      code: 'INVALID_TOOL_IDENTITY',
      reason: `Evidence toolName "${String(evidence.toolName || '')}" is missing or not a registered tool.`,
    };
  }
  if (evidence.workflowId !== expected.workflowId) {
    return {
      valid: false,
      code: 'EVIDENCE_WORKFLOW_MISMATCH',
      reason: `Evidence workflowId "${String(evidence.workflowId || '')}" does not match "${expected.workflowId}".`,
    };
  }
  if (evidence.state !== expected.state) {
    return {
      valid: false,
      code: 'EVIDENCE_STATE_MISMATCH',
      reason: `Evidence state "${String(evidence.state || '')}" does not match "${expected.state}".`,
    };
  }
  if (typeof evidence.exitCode !== 'number' || evidence.exitCode !== 0) {
    return {
      valid: false,
      code: 'TOOL_EXECUTION_FAILED',
      reason: `Tool "${evidence.toolName}" exited with non-zero exitCode (${String(evidence.exitCode)}).`,
    };
  }
  if (typeof evidence.checksFailed === 'number' && evidence.checksFailed > 0) {
    return {
      valid: false,
      code: 'TOOL_EXECUTION_FAILED',
      reason: `Tool "${evidence.toolName}" reported ${evidence.checksFailed} failed check(s).`,
    };
  }
  const tsMs = Date.parse(String(evidence.executedAt || ''));
  if (!Number.isFinite(tsMs) || tsMs > Date.now() + 60_000) {
    return {
      valid: false,
      code: 'INVALID_EVIDENCE_TIMESTAMP',
      reason: `Evidence timestamp "${String(evidence.executedAt || '')}" is invalid or in the future.`,
    };
  }
  if (
    typeof evidence.executionId !== 'string' ||
    !evidence.executionId.startsWith('exec_') ||
    typeof evidence.outputHash !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(evidence.outputHash) ||
    typeof evidence.attestation !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(evidence.attestation)
  ) {
    return {
      valid: false,
      code: 'FAKE_OR_UNSIGNED_EVIDENCE',
      reason: `Evidence for "${expected.state}" is missing a valid runtime attestation signature.`,
    };
  }

  const expectedSig = signEvidenceFields({
    executionId: evidence.executionId,
    workflowId: evidence.workflowId,
    state: evidence.state,
    executedByRole: evidence.executedByRole,
    toolName: evidence.toolName,
    exitCode: evidence.exitCode,
    executedAt: evidence.executedAt,
    outputHash: evidence.outputHash,
    checksPassed: evidence.checksPassed,
    checksFailed: evidence.checksFailed,
  });

  const actualBuf = Buffer.from(evidence.attestation, 'hex');
  const expectedBuf = Buffer.from(expectedSig, 'hex');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return {
      valid: false,
      code: 'FAKE_OR_UNSIGNED_EVIDENCE',
      reason: `Evidence attestation signature verification failed for state "${expected.state}".`,
    };
  }

  if (expected.expectedRole && evidence.executedByRole !== expected.expectedRole) {
    return {
      valid: false,
      code: 'EVIDENCE_ROLE_MISMATCH',
      reason: `Evidence executedByRole "${String(evidence.executedByRole || 'missing')}" does not match expected role "${expected.expectedRole}".`,
    };
  }

  return { valid: true };
}

// ============================================================================
// DEEP SANITIZATION & BOUNDED PAYLOAD HYGIENE (F-09)
// ============================================================================
function deepScrubUnknown(value: unknown, activeSecrets: string[], depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') return scrubSecrets(value, activeSecrets);
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => deepScrubUnknown(item, activeSecrets, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      out[scrubSecrets(k, activeSecrets)] = deepScrubUnknown(v, activeSecrets, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function sanitizeAndCapOutputData(
  data: Record<string, unknown> | undefined,
  activeSecrets: string[] = [],
  maxBytes = MAX_STATE_OUTPUT_DATA_BYTES
): Record<string, unknown> | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const scrubbed = deepScrubUnknown(data, activeSecrets) as Record<string, unknown>;
  const serialized = JSON.stringify(scrubbed);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return scrubbed;
  }
  return {
    __truncated: true,
    originalBytes: Buffer.byteLength(serialized, 'utf8'),
    preview: serialized.slice(0, Math.max(128, maxBytes - 160)),
  };
}

function appendTransitionCapped(
  snapshot: PersistedStateMachineSnapshot,
  entry: Omit<StateTransitionRecord, 'id'>,
  activeSecrets: string[] = []
): void {
  snapshot.transitions.push({
    ...entry,
    id: `tr_${crypto.randomUUID().slice(0, 8)}`,
    reason: scrubSecrets(entry.reason, activeSecrets).slice(0, 400),
  });
  if (snapshot.transitions.length > MAX_STATE_TRANSITIONS) {
    // Preserve initial entry (index 0) and drop oldest intermediate entries
    const excess = snapshot.transitions.length - MAX_STATE_TRANSITIONS;
    snapshot.transitions.splice(1, excess);
    snapshot.compactedTransitionsCount = (snapshot.compactedTransitionsCount || 0) + excess;
  }
}

// ============================================================================
// CONDITIONAL WORKFLOW CLASSIFICATION WITH PROJECT EVIDENCE (F-08, F-10, F-13)
// ============================================================================
function inspectPackageJsonScripts(packageJsonContent?: string): {
  hasPackageJson: boolean;
  hasBuildScript: boolean;
  hasTestScript: boolean;
} {
  if (typeof packageJsonContent !== 'string' || !packageJsonContent.trim()) {
    return { hasPackageJson: false, hasBuildScript: false, hasTestScript: false };
  }
  try {
    const parsed = JSON.parse(packageJsonContent) as { scripts?: Record<string, unknown> };
    const scripts = parsed && typeof parsed.scripts === 'object' && parsed.scripts ? parsed.scripts : {};
    const hasBuildScript = Boolean(
      (typeof scripts.build === 'string' && scripts.build.trim()) ||
        (typeof scripts.typecheck === 'string' && scripts.typecheck.trim())
    );
    const hasTestScript = Boolean(
      typeof scripts.test === 'string' &&
        scripts.test.trim() &&
        !/no test specified/i.test(scripts.test)
    );
    return { hasPackageJson: true, hasBuildScript, hasTestScript };
  } catch {
    return { hasPackageJson: true, hasBuildScript: false, hasTestScript: false };
  }
}

/**
 * Classifies a request deterministically using BOTH prompt signals AND verified project evidence.
 * Separates `targetFiles` (files actually targeted by the change) from `projectFiles` (workspace inventory)
 * so existing auth/DB files elsewhere in a repo do not misclassify localized edits, while database,
 * auth/security, dependency, cross-module refactor, and deployment changes always trigger mandatory gates.
 */
export function classifyWorkflowProfile(params: {
  prompt: string;
  targetFiles?: string[];
  projectFiles?: string[];
  packageJsonContent?: string;
  hasTests?: boolean;
  hasBuildScript?: boolean;
}): WorkflowClassification {
  const prompt = String(params.prompt || '').trim();
  const lower = prompt.toLowerCase();
  const targetFiles = (params.targetFiles ?? []).filter((f) => typeof f === 'string' && f.trim().length > 0);
  const projectFiles = (params.projectFiles ?? []).filter((f) => typeof f === 'string' && f.trim().length > 0);
  const targetJoined = targetFiles.join(' ').toLowerCase();

  const pkgEvidence = inspectPackageJsonScripts(params.packageJsonContent);
  const inferredHasTests =
    params.hasTests ??
    (pkgEvidence.hasTestScript ||
      projectFiles.some((p) => /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(p)));
  const inferredHasBuild =
    params.hasBuildScript ??
    (pkgEvidence.hasPackageJson ? pkgEvidence.hasBuildScript : projectFiles.includes('package.json'));

  const touchesDatabase =
    /\b(database|schema\.sql|migration|migrate|sqlite|postgres|postgresql|table|column|foreign key|index|sql|prisma|drizzle)\b/i.test(
      lower
    ) || /(^|\/)(schema\.sql|migrations?\/|.*\/db\.(ts|js)|database\/|prisma\/)/i.test(targetJoined);

  const touchesAuthOrSecurity =
    /\b(auth|authentication|authorization|login|register|password|session|rbac|role|permission|jwt|hmac|csrf|xss|ssrf|secret|encrypt|vault|security|sandbox|cookie|oauth|token)\b/i.test(
      lower
    ) || /(^|\/)(auth|security|session|rbac|middleware\/auth|permissions?)/i.test(targetJoined);

  const touchesDependencies =
    /\b(dependenc(?:y|ies)|package\.json|package-lock|pnpm-lock|yarn\.lock|lockfile|npm install|pnpm add|yarn add|upgrade package|bump version|third-party package|library upgrade|devdependencies)\b/i.test(
      lower
    ) ||
    targetFiles.some((f) =>
      /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|requirements\.txt|pyproject\.toml|go\.mod|cargo\.toml)$/i.test(
        f
      )
    );

  const isCrossModuleRefactor =
    /\b(refactor|rename across|multi-module|multi-file|monorepo|restructure|architecture|split module|decouple)\b/i.test(
      lower
    ) || targetFiles.length >= 4;

  const touchesDeployment =
    /\b(deploy|deployment|docker|dockerfile|docker-compose|vercel|netlify|cloudflare|release|production build|ci\/cd|github actions|kubernetes|helm)\b/i.test(
      lower
    ) ||
    targetFiles.some((f) =>
      /(^|\/)(dockerfile|docker-compose.*\.ya?ml|caddyfile|vercel\.json|netlify\.toml|wrangler\.toml|\.github\/workflows\/|deploy)/i.test(
        f
      )
    );

  const isEnterpriseFullstack =
    /\b(multi-tenant|saas|enterprise|full-stack|fullstack|dashboard|admin panel|e-commerce|inventory|erp|crm)\b/i.test(
      lower
    ) || (touchesDatabase && touchesAuthOrSecurity);

  const isSimpleText =
    !touchesDatabase &&
    !touchesAuthOrSecurity &&
    !touchesDependencies &&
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
  } else if (touchesDependencies) {
    kind = 'dependency_change';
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
  if (touchesDependencies) requiredReviews.push('dependency_review');
  if (isCrossModuleRefactor) requiredReviews.push('dependency_impact_review');
  if (touchesDeployment) requiredReviews.push('deployment_validation');

  const skipReasons = new Map<EngineeringWorkflowState, string>();

  if (kind === 'simple_text') {
    skipReasons.set('REQUIREMENTS_ANALYSIS', 'Simple text/UI copy edit does not require full PRD analysis');
    skipReasons.set('ENGINEERING_PLANNING', 'Single-scope edit does not require multi-module DAG planning');
    skipReasons.set('PLAN_VALIDATION', 'Skipped because ENGINEERING_PLANNING was bypassed for simple text edit');
    skipReasons.set('SECURITY_REVIEW', 'No auth, database, dependency, security, or deployment surface modified');
    skipReasons.set('REGRESSION_REVIEW', 'Simple localized text edit with no cross-module impact');
    if (!inferredHasTests) {
      skipReasons.set('TEST_VERIFICATION', 'No test suite configured for simple text edit');
    }
    if (!inferredHasBuild) {
      skipReasons.set('BUILD_VERIFICATION', 'No build script configured for simple static text edit');
    }
  } else if (kind === 'standard_feature') {
    if (!touchesAuthOrSecurity && !touchesDeployment && !touchesDatabase && !touchesDependencies) {
      skipReasons.set('SECURITY_REVIEW', 'No authentication, security, database, dependency, or deployment surface modified');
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
    touchesDependencies,
    isCrossModuleRefactor,
    touchesDeployment,
    requiredReviews,
    activeStates,
    skippedStates,
    ...(targetFiles.length > 0 ? { targetFiles: targetFiles.slice(0, 64) } : {}),
    projectEvidence: {
      projectFileCount: projectFiles.length,
      hasPackageJson: pkgEvidence.hasPackageJson || projectFiles.includes('package.json'),
      hasBuildScript: inferredHasBuild,
      hasTests: inferredHasTests,
    },
  };
}

/**
 * Creates a fresh persisted state machine snapshot for a workflow request.
 * Explicitly records every skipped state in BOTH `stateRecords` AND `transitions` audit history.
 */
export function createWorkflowStateMachineSnapshot(params: {
  workflowId?: string;
  prompt: string;
  targetFiles?: string[];
  projectFiles?: string[];
  packageJsonContent?: string;
  hasTests?: boolean;
  hasBuildScript?: boolean;
  checkpointVersionId?: string | null;
  retryPolicy?: Partial<WorkflowRetryPolicy>;
}): PersistedStateMachineSnapshot {
  const now = new Date().toISOString();
  const workflowId = params.workflowId || `wf_${crypto.randomUUID().slice(0, 10)}`;
  const classification = classifyWorkflowProfile({
    prompt: params.prompt,
    targetFiles: params.targetFiles,
    projectFiles: params.projectFiles,
    packageJsonContent: params.packageJsonContent,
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
      completedAt: skipReason ? now : null,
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

  const transitions: StateTransitionRecord[] = [
    {
      id: `tr_${crypto.randomUUID().slice(0, 8)}`,
      from: null,
      to: 'REQUEST_RECEIVED',
      reason: `Initialized conditional workflow (${classification.kind}, ${classification.activeStates.length}/14 active states)`,
      timestamp: now,
      status: 'planned',
    },
  ];

  // Explicitly audit every skipped state and its rationale in transitions history
  for (const skipped of classification.skippedStates) {
    transitions.push({
      id: `tr_${crypto.randomUUID().slice(0, 8)}`,
      from: null,
      to: skipped.state,
      reason: `Skipped (${classification.kind}): ${skipped.reason}`,
      timestamp: now,
      status: 'skipped',
    });
  }

  return {
    version: 1,
    workflowId,
    revision: 1,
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
    transitions,
    compactedTransitionsCount: 0,
    updatedAt: now,
  };
}

/**
 * Promotes previously-skipped states to active/pending when project inspection discovers
 * sensitive targets (e.g. database, auth, dependencies, deployment) that were omitted from the prompt.
 */
export function reclassifyWorkflowSnapshot(
  snapshot: PersistedStateMachineSnapshot,
  params: {
    prompt: string;
    discoveredTargetFiles: string[];
    projectFiles?: string[];
    packageJsonContent?: string;
  }
): PersistedStateMachineSnapshot {
  const next = classifyWorkflowProfile({
    prompt: params.prompt,
    targetFiles: params.discoveredTargetFiles,
    projectFiles: params.projectFiles,
    packageJsonContent: params.packageJsonContent,
  });

  const now = new Date().toISOString();
  const prevActiveSet = new Set(snapshot.classification.activeStates);
  let promoted = 0;

  for (const st of next.activeStates) {
    if (!prevActiveSet.has(st)) {
      snapshot.stateRecords[st] = {
        ...snapshot.stateRecords[st],
        status: 'pending',
        completedAt: null,
        summary: null,
        skipReason: undefined,
      };
      appendTransitionCapped(snapshot, {
        from: snapshot.currentState,
        to: st,
        reason: `Promoted state ${st} after project inspection (${next.kind})`,
        timestamp: now,
        status: snapshot.status,
      });
      promoted += 1;
    }
  }

  if (promoted > 0) {
    // Keep any already-completed/active states unioned with newly required active states
    const unionActive = ENGINEERING_WORKFLOW_STATES.filter(
      (st) => prevActiveSet.has(st) || next.activeStates.includes(st)
    );
    const unionActiveSet = new Set(unionActive);
    snapshot.classification = {
      ...next,
      activeStates: unionActive,
      skippedStates: next.skippedStates.filter((s) => !unionActiveSet.has(s.state)),
    };
    snapshot.revision += 1;
    snapshot.updatedAt = now;
  }

  return snapshot;
}

/**
 * Validates whether transitioning from `from` to `to` is legal under the workflow's active state plan.
 * Enforces sequential progression, bounded recovery loops, and cryptographically verified tool evidence.
 */
export function validateStateTransition(
  snapshot: PersistedStateMachineSnapshot,
  from: EngineeringWorkflowState,
  to: EngineeringWorkflowState,
  options: { isRecoveryLoop?: boolean } = {}
): { valid: true } | { valid: false; reason: string; code: string } {
  if (TERMINAL_STATUSES.has(snapshot.status)) {
    return {
      valid: false,
      code: 'TERMINAL_STATUS',
      reason: `Workflow is in terminal status "${snapshot.status}" and cannot transition`,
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

  // Evidence-gated states MUST have cryptographically verified tool execution evidence
  if (STATE_SPECS[from].requiresToolEvidence) {
    const evCheck = verifyStateEvidence(fromRec.evidence, {
      workflowId: snapshot.workflowId,
      state: from,
    });
    if (!evCheck.valid) {
      return {
        valid: false,
        code: evCheck.code,
        reason: evCheck.reason,
      };
    }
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
  options: { isRecoveryLoop?: boolean; nextStatus?: WorkflowLifecycleStatus; activeSecrets?: string[] } = {}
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
    const implIdx = snapshot.classification.activeStates.indexOf('IMPLEMENTATION');
    for (let i = implIdx; i < snapshot.classification.activeStates.length; i += 1) {
      const st = snapshot.classification.activeStates[i];
      if (st === 'RESULT_REPORTING') continue;
      snapshot.stateRecords[st] = {
        ...snapshot.stateRecords[st],
        status: 'pending',
        error: null,
        recoveredFromCrash: false,
      };
    }
  }

  snapshot.currentState = to;
  snapshot.status = nextStatus;
  snapshot.revision += 1;
  snapshot.updatedAt = now;
  appendTransitionCapped(
    snapshot,
    {
      from,
      to,
      reason,
      timestamp: now,
      status: nextStatus,
    },
    options.activeSecrets
  );

  return snapshot;
}

/**
 * Cancels a state machine snapshot safely.
 * - Idempotent when already `cancelled` (no duplicate transitions or overwritten timestamp).
 * - Rejects cancellation on `completed` or `rolled_back` workflows with `WorkflowStateConflictError`.
 */
export function cancelWorkflowStateMachine(
  snapshot: PersistedStateMachineSnapshot,
  reason = 'Cancelled by user',
  activeSecrets: string[] = []
): PersistedStateMachineSnapshot {
  if (snapshot.status === 'cancelled') {
    return snapshot;
  }
  if (snapshot.status === 'completed' || snapshot.status === 'rolled_back') {
    throw new WorkflowStateConflictError(
      `Cannot cancel workflow in terminal status "${snapshot.status}".`,
      'CANCEL_TERMINAL_WORKFLOW'
    );
  }

  const now = new Date().toISOString();
  const cleanReason = scrubSecrets(reason, activeSecrets).slice(0, 300);
  const cur = snapshot.stateRecords[snapshot.currentState];
  if (cur && (cur.status === 'pending' || cur.status === 'running')) {
    cur.status = 'cancelled';
    cur.error = cleanReason;
    cur.completedAt = now;
  }
  snapshot.status = 'cancelled';
  snapshot.cancelledAt = now;
  snapshot.lastError = cleanReason;
  snapshot.revision += 1;
  snapshot.updatedAt = now;
  appendTransitionCapped(
    snapshot,
    {
      from: snapshot.currentState,
      to: snapshot.currentState,
      reason: cleanReason,
      timestamp: now,
      status: 'cancelled',
    },
    activeSecrets
  );
  return snapshot;
}

/**
 * Prepares a paused, failed, or crash-interrupted (`running`) workflow snapshot to resume cleanly
 * from the first non-completed or unverified active state without re-executing verified completed states.
 * Strictly forbids resuming terminal workflows (`cancelled`, `completed`, `rolled_back`).
 */
export function prepareStateMachineResume(snapshot: PersistedStateMachineSnapshot): PersistedStateMachineSnapshot {
  if (TERMINAL_STATUSES.has(snapshot.status)) {
    throw new WorkflowStateConflictError(
      `Cannot resume workflow in terminal status "${snapshot.status}".`,
      'RESUME_TERMINAL_WORKFLOW'
    );
  }

  const now = new Date().toISOString();
  const previousState = snapshot.currentState;
  const active = snapshot.classification.activeStates;

  // Find the earliest active state that is either not completed OR has invalid/missing required evidence
  let resumeState: EngineeringWorkflowState | null = null;
  let invalidEvidenceReason: string | null = null;

  for (const st of active) {
    const rec = snapshot.stateRecords[st];
    if (rec.status !== 'completed') {
      resumeState = st;
      break;
    }
    if (STATE_SPECS[st].requiresToolEvidence) {
      const evCheck = verifyStateEvidence(rec.evidence, { workflowId: snapshot.workflowId, state: st });
      if (!evCheck.valid) {
        resumeState = st;
        invalidEvidenceReason = evCheck.reason;
        break;
      }
    }
  }

  if (!resumeState) {
    throw new WorkflowStateConflictError(
      'All active workflow states are already completed with verified evidence.',
      'WORKFLOW_ALREADY_COMPLETED'
    );
  }

  const rec = snapshot.stateRecords[resumeState];
  const wasCrashInterrupted = rec.status === 'running';

  if (wasCrashInterrupted || rec.status === 'failed' || invalidEvidenceReason) {
    rec.status = 'pending';
    rec.error = null;
    rec.completedAt = null;
    if (wasCrashInterrupted) {
      rec.recoveredFromCrash = true;
    }
    if (invalidEvidenceReason) {
      rec.evidence = undefined;
    }
  }

  snapshot.currentState = resumeState;
  snapshot.status = 'running';
  snapshot.lastError = null;
  snapshot.resumedCount += 1;
  snapshot.revision += 1;
  snapshot.updatedAt = now;

  const reason = invalidEvidenceReason
    ? `Resumed from ${resumeState} to re-verify missing/invalid evidence (${invalidEvidenceReason})`
    : wasCrashInterrupted
      ? `Recovered crash-interrupted running state ${resumeState} (resume #${snapshot.resumedCount})`
      : `Resumed workflow from state ${resumeState} (resume #${snapshot.resumedCount})`;

  appendTransitionCapped(snapshot, {
    from: previousState,
    to: resumeState,
    reason,
    timestamp: now,
    status: 'running',
  });

  return snapshot;
}

export type StateHandlerFn = (ctx: {
  state: EngineeringWorkflowState;
  role: EngineeringRole;
  allowedTools: string[];
  incomingHandoff: RoleHandoffPacket | null;
  snapshot: PersistedStateMachineSnapshot;
  attempt: number;
  recoveryCycle: number;
  previousFailure: { state: EngineeringWorkflowState; error: string } | null;
  recoveredFromCrash: boolean;
  checkpointVersionId: string | null;
  signal: AbortSignal;
}) => Promise<StateExecutionOutput>;

function appendRoleHandoffCapped(snapshot: PersistedStateMachineSnapshot, packet: RoleHandoffPacket): void {
  if (!snapshot.roleHandoffs) snapshot.roleHandoffs = [];
  snapshot.roleHandoffs.push(packet);
  if (snapshot.roleHandoffs.length > MAX_ROLE_HANDOFFS) {
    snapshot.roleHandoffs.splice(0, snapshot.roleHandoffs.length - MAX_ROLE_HANDOFFS);
  }
}

class StateAbortError extends Error {
  readonly reasonText: string;
  constructor(reasonText: string) {
    super(reasonText);
    this.name = 'StateAbortError';
    this.reasonText = reasonText;
  }
}

function extractAbortReason(signal: AbortSignal): string {
  const reason = signal.reason;
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === 'string' && reason.trim()) return reason.trim();
  return 'Workflow execution cancelled via AbortSignal';
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new StateAbortError(extractAbortReason(signal));
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new StateAbortError(extractAbortReason(signal!)));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function executeWithTimeoutAndAbort<T>(
  fn: (attemptSignal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  state: EngineeringWorkflowState,
  parentSignal?: AbortSignal
): Promise<T> {
  if (parentSignal?.aborted) {
    throw new StateAbortError(extractAbortReason(parentSignal));
  }

  const attemptController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onParentAbort: (() => void) | null = null;

  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const finishResolve = (val: T) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      onParentAbort = () => {
        const reason = extractAbortReason(parentSignal!);
        attemptController.abort(new StateAbortError(reason));
        finishReject(new StateAbortError(reason));
      };
      parentSignal?.addEventListener('abort', onParentAbort, { once: true });

      timer = setTimeout(() => {
        const timeoutErr = new Error(`STATE_TIMEOUT: State "${state}" exceeded timeout of ${timeoutMs}ms`);
        attemptController.abort(timeoutErr);
        finishReject(timeoutErr);
      }, Math.max(20, timeoutMs));

      Promise.resolve()
        .then(() => fn(attemptController.signal))
        .then(finishResolve, finishReject);
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal && onParentAbort) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

/**
 * Runs the engineering workflow state machine from its current active state until completion,
 * pause (`stopAfterState`), real-time cancellation (`AbortSignal`), or unrecoverable failure.
 * Persists snapshot after every state transition, enforces attested tool evidence, assigns
 * logical roles per state, and records validated RoleHandoffPacket transfers.
 */
export async function runWorkflowStateMachineAsync(params: {
  snapshot: PersistedStateMachineSnapshot;
  handlers?: Partial<Record<EngineeringWorkflowState, StateHandlerFn>>;
  defaultHandler?: StateHandlerFn;
  onPersist?: (snapshot: PersistedStateMachineSnapshot) => Promise<void>;
  onCheckpoint?: (state: EngineeringWorkflowState, label: string) => Promise<string | null>;
  onCrashRecoveryRestore?: (state: EngineeringWorkflowState, checkpointVersionId: string) => Promise<void>;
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
    onCrashRecoveryRestore,
    stopAfterState,
    stateTimeouts = {},
    signal,
    activeSecrets = [],
  } = params;

  if (TERMINAL_STATUSES.has(snapshot.status)) {
    throw new WorkflowStateConflictError(
      `Cannot execute workflow in terminal status "${snapshot.status}".`,
      'EXECUTE_TERMINAL_WORKFLOW'
    );
  }

  const persist = async () => {
    snapshot.updatedAt = new Date().toISOString();
    if (onPersist) await onPersist(snapshot);
  };

  if (signal?.aborted) {
    cancelWorkflowStateMachine(snapshot, extractAbortReason(signal), activeSecrets);
    await persist();
    return snapshot;
  }

  if (snapshot.status === 'planned' || snapshot.status === 'paused') {
    snapshot.status = 'running';
    snapshot.lastError = null;
    snapshot.revision += 1;
    await persist();
  }

  let previousFailure: { state: EngineeringWorkflowState; error: string } | null = null;
  let lastHandoffMeta: StateExecutionOutput['handoff'] | undefined;

  while (true) {
    if (signal?.aborted) {
      cancelWorkflowStateMachine(snapshot, extractAbortReason(signal), activeSecrets);
      await persist();
      return snapshot;
    }

    const active = snapshot.classification.activeStates;
    const currentState = snapshot.currentState;
    const currentIdx = active.indexOf(currentState);
    if (currentIdx === -1) {
      snapshot.status = 'failed';
      snapshot.lastError = `Active state "${currentState}" not found in workflow plan`;
      snapshot.revision += 1;
      await persist();
      return snapshot;
    }

    const rec = snapshot.stateRecords[currentState];
    const spec = STATE_SPECS[currentState];
    const activeRole = resolveRoleForWorkflowState(
      currentState,
      snapshot.classification,
      snapshot.recoveryCycles,
      snapshot.classification.targetFiles ?? []
    );
    const allowedTools = getAllowedToolsForRoleInState(activeRole, currentState);
    const incomingHandoff =
      snapshot.roleHandoffs && snapshot.roleHandoffs.length > 0
        ? snapshot.roleHandoffs[snapshot.roleHandoffs.length - 1]
        : null;

    // If current state is already completed (with valid evidence if required), advance cleanly
    let alreadyCompletedValid = rec.status === 'completed';
    if (alreadyCompletedValid && spec.requiresToolEvidence) {
      const evCheck = verifyStateEvidence(rec.evidence, {
        workflowId: snapshot.workflowId,
        state: currentState,
        expectedRole: activeRole,
      });
      if (!evCheck.valid) {
        alreadyCompletedValid = false;
        rec.status = 'pending';
        rec.evidence = undefined;
      }
    }

    lastHandoffMeta = undefined;

    if (!alreadyCompletedValid) {
      const handler = handlers[currentState] ?? defaultHandler;
      if (!handler) {
        rec.assignedRole = activeRole;
        rec.status = 'failed';
        rec.error = `No handler registered for workflow state "${currentState}"`;
        snapshot.status = 'failed';
        snapshot.lastError = rec.error;
        snapshot.revision += 1;
        await persist();
        return snapshot;
      }

      // If recovering from crash on a mutation state and a checkpoint exists, invoke restore hook
      const restoreCheckpointId = rec.checkpointVersionId || snapshot.checkpointVersionId;
      if (rec.recoveredFromCrash && spec.isMutationState && restoreCheckpointId && onCrashRecoveryRestore) {
        await onCrashRecoveryRestore(currentState, restoreCheckpointId);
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
        spec.defaultTimeoutMs ??
        snapshot.retryPolicy.defaultStateTimeoutMs;

      let finalOutput: StateExecutionOutput | null = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (signal?.aborted) {
          cancelWorkflowStateMachine(snapshot, extractAbortReason(signal), activeSecrets);
          await persist();
          return snapshot;
        }

        const attemptStart = Date.now();
        rec.assignedRole = activeRole;
        rec.status = 'running';
        rec.attempts += 1;
        if (!rec.startedAt) rec.startedAt = new Date().toISOString();
        rec.error = null;
        snapshot.revision += 1;
        await persist();

        try {
          const out = await executeWithTimeoutAndAbort(
            (attemptSignal) =>
              handler({
                state: currentState,
                role: activeRole,
                allowedTools,
                incomingHandoff,
                snapshot,
                attempt,
                recoveryCycle: snapshot.recoveryCycles,
                previousFailure,
                recoveredFromCrash: Boolean(rec.recoveredFromCrash),
                checkpointVersionId: rec.checkpointVersionId || snapshot.checkpointVersionId,
                signal: attemptSignal,
              }),
            timeoutMs,
            currentState,
            signal
          );

          rec.durationMs += Date.now() - attemptStart;

          // If cancelled while handler was finishing, honor cancellation immediately (never mark completed)
          if (signal?.aborted) {
            cancelWorkflowStateMachine(snapshot, extractAbortReason(signal), activeSecrets);
            await persist();
            return snapshot;
          }

          // Reject fake, unsigned, failed-tool, or mismatched evidence on evidence-gated states
          if (out.ok && spec.requiresToolEvidence) {
            const evCheck = verifyStateEvidence(out.evidence, {
              workflowId: snapshot.workflowId,
              state: currentState,
              expectedRole: activeRole,
            });
            if (!evCheck.valid) {
              finalOutput = {
                ok: false,
                summary: out.summary,
                error: `${evCheck.code}: ${evCheck.reason}`,
                retryable: false,
              };
              break;
            }
          }

          finalOutput = out;
          if (out.ok || !out.retryable || attempt >= maxAttempts) {
            break;
          }
        } catch (err) {
          rec.durationMs += Date.now() - attemptStart;
          if (signal?.aborted || err instanceof StateAbortError) {
            const reason = err instanceof StateAbortError ? err.reasonText : extractAbortReason(signal!);
            cancelWorkflowStateMachine(snapshot, reason, activeSecrets);
            await persist();
            return snapshot;
          }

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
          try {
            await sleepWithAbort(snapshot.retryPolicy.retryDelayMs, signal);
          } catch (err) {
            const reason = err instanceof StateAbortError ? err.reasonText : extractAbortReason(signal!);
            cancelWorkflowStateMachine(snapshot, reason, activeSecrets);
            await persist();
            return snapshot;
          }
        }
      }

      if (signal?.aborted) {
        cancelWorkflowStateMachine(snapshot, extractAbortReason(signal), activeSecrets);
        await persist();
        return snapshot;
      }

      if (!finalOutput || !finalOutput.ok) {
        const cleanErr = scrubSecrets(finalOutput?.error || `State "${currentState}" failed`, activeSecrets).slice(
          0,
          MAX_STATE_SUMMARY_CHARS
        );
        rec.status = 'failed';
        rec.error = cleanErr;
        rec.summary = finalOutput?.summary
          ? scrubSecrets(finalOutput.summary, activeSecrets).slice(0, MAX_STATE_SUMMARY_CHARS)
          : rec.summary;
        rec.evidence = finalOutput?.evidence
          ? {
              ...finalOutput.evidence,
              summary: scrubSecrets(finalOutput.evidence.summary, activeSecrets).slice(0, MAX_STATE_SUMMARY_CHARS),
            }
          : undefined;
        rec.completedAt = new Date().toISOString();

        // Check if bounded failure recovery loop back to IMPLEMENTATION (handled by `debugger`) is allowed
        if (
          VERIFICATION_STATES.has(currentState) &&
          active.includes('IMPLEMENTATION') &&
          snapshot.recoveryCycles < snapshot.retryPolicy.maxRecoveryCycles
        ) {
          previousFailure = { state: currentState, error: cleanErr };
          const recoveryRole = resolveRoleForWorkflowState(
            'IMPLEMENTATION',
            snapshot.classification,
            snapshot.recoveryCycles + 1,
            snapshot.classification.targetFiles ?? []
          );
          appendRoleHandoffCapped(
            snapshot,
            createRoleHandoffPacket({
              workflowId: snapshot.workflowId,
              fromRole: activeRole,
              toRole: recoveryRole,
              fromState: currentState,
              toState: 'IMPLEMENTATION',
              summary: `Verification failed at ${currentState}; escalating to ${recoveryRole} for minimal surgical fix.`,
              openRisks: [cleanErr],
              evidenceSummary: finalOutput?.evidence?.summary,
              activeSecrets,
            })
          );
          transitionWorkflowState(
            snapshot,
            'IMPLEMENTATION',
            `Failure recovery cycle #${snapshot.recoveryCycles + 1} triggered by ${currentState}: ${cleanErr.slice(0, 140)}`,
            { isRecoveryLoop: true, nextStatus: 'running', activeSecrets }
          );
          await persist();
          continue;
        }

        snapshot.status = 'failed';
        snapshot.lastError = cleanErr;
        snapshot.revision += 1;
        await persist();
        return snapshot;
      }

      // State succeeded with valid & scrubbed evidence/data
      rec.assignedRole = activeRole;
      rec.status = 'completed';
      rec.summary = scrubSecrets(finalOutput.summary || 'Completed', activeSecrets).slice(0, MAX_STATE_SUMMARY_CHARS);
      rec.outputData = sanitizeAndCapOutputData(finalOutput.data, activeSecrets);
      rec.evidence = finalOutput.evidence
        ? {
            ...finalOutput.evidence,
            summary: scrubSecrets(finalOutput.evidence.summary, activeSecrets).slice(0, MAX_STATE_SUMMARY_CHARS),
            ...(finalOutput.evidence.artifacts
              ? {
                  artifacts: finalOutput.evidence.artifacts
                    .slice(0, MAX_STATE_ARTIFACTS)
                    .map((a) => scrubSecrets(a, activeSecrets).slice(0, 260)),
                }
              : {}),
          }
        : undefined;
      rec.error = null;
      rec.recoveredFromCrash = false;
      rec.completedAt = new Date().toISOString();
      if (finalOutput.checkpointVersionId) {
        rec.checkpointVersionId = finalOutput.checkpointVersionId;
      }
      lastHandoffMeta = finalOutput.handoff;
      previousFailure = null;
      snapshot.revision += 1;
      await persist();
    }

    if (signal?.aborted) {
      cancelWorkflowStateMachine(snapshot, extractAbortReason(signal), activeSecrets);
      await persist();
      return snapshot;
    }

    const latestActive = snapshot.classification.activeStates;
    const latestIdx = latestActive.indexOf(currentState);
    if (latestIdx === -1) {
      snapshot.status = 'failed';
      snapshot.lastError = `Active state "${currentState}" no longer present after workflow reclassification`;
      snapshot.revision += 1;
      await persist();
      return snapshot;
    }

    // Controlled pause point (e.g., simulating interruption or human review breakpoint)
    if (stopAfterState && currentState === stopAfterState) {
      if (latestIdx + 1 < latestActive.length) {
        const nextState = latestActive[latestIdx + 1];
        const nextRole = resolveRoleForWorkflowState(
          nextState,
          snapshot.classification,
          snapshot.recoveryCycles,
          snapshot.classification.targetFiles ?? []
        );
        if (nextRole !== activeRole || lastHandoffMeta) {
          appendRoleHandoffCapped(
            snapshot,
            createRoleHandoffPacket({
              workflowId: snapshot.workflowId,
              fromRole: activeRole,
              toRole: nextRole,
              fromState: currentState,
              toState: nextState,
              summary: rec.summary || `Completed ${currentState}`,
              ownedFiles: lastHandoffMeta?.ownedFiles,
              producedArtifacts: lastHandoffMeta?.producedArtifacts ?? rec.evidence?.artifacts,
              constraints: lastHandoffMeta?.constraints,
              openRisks: lastHandoffMeta?.openRisks,
              acceptanceCriteria: lastHandoffMeta?.acceptanceCriteria,
              evidenceSummary: rec.evidence?.summary,
              activeSecrets,
            })
          );
        }
        transitionWorkflowState(
          snapshot,
          nextState,
          `Paused after completing ${currentState}`,
          { nextStatus: 'paused', activeSecrets }
        );
      } else {
        snapshot.status = 'completed';
        snapshot.revision += 1;
      }
      await persist();
      return snapshot;
    }

    // Final state reached -> complete workflow
    if (latestIdx + 1 >= latestActive.length) {
      snapshot.status = 'completed';
      snapshot.lastError = null;
      snapshot.revision += 1;
      await persist();
      return snapshot;
    }

    // Advance to next active state with strict transition validation & structured role handoff
    const nextState = latestActive[latestIdx + 1];
    const nextRole = resolveRoleForWorkflowState(
      nextState,
      snapshot.classification,
      snapshot.recoveryCycles,
      snapshot.classification.targetFiles ?? []
    );
    if (nextRole !== activeRole || lastHandoffMeta) {
      appendRoleHandoffCapped(
        snapshot,
        createRoleHandoffPacket({
          workflowId: snapshot.workflowId,
          fromRole: activeRole,
          toRole: nextRole,
          fromState: currentState,
          toState: nextState,
          summary: rec.summary || `Completed ${currentState}`,
          ownedFiles: lastHandoffMeta?.ownedFiles,
          producedArtifacts: lastHandoffMeta?.producedArtifacts ?? rec.evidence?.artifacts,
          constraints: lastHandoffMeta?.constraints,
          openRisks: lastHandoffMeta?.openRisks,
          acceptanceCriteria: lastHandoffMeta?.acceptanceCriteria,
          evidenceSummary: rec.evidence?.summary,
          activeSecrets,
        })
      );
    }
    transitionWorkflowState(
      snapshot,
      nextState,
      `Completed ${currentState} (${activeRole}) -> entering ${nextState} (${nextRole})`,
      { nextStatus: 'running', activeSecrets }
    );
    await persist();
  }
}
