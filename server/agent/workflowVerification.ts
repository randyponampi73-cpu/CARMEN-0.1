import type { RoleExecutionGuardContext } from './roles';
import type { FileLockCoordinator, PersistedWorkflow, PersistedWorkflowTask } from './workflowStore';

export type VerificationGateStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_RUN' | 'NOT_APPLICABLE';

export type VerificationGateCategory =
  | 'typecheck'
  | 'lint'
  | 'dependency'
  | 'syntax'
  | 'unit_tests'
  | 'integration_tests'
  | 'build'
  | 'runtime_health'
  | 'browser_e2e'
  | 'api_contract'
  | 'database_integrity'
  | 'security_regression';

export interface VerificationGateCheck {
  name: string;
  category: VerificationGateCategory;
  status: VerificationGateStatus;
  required?: boolean;
  command?: string;
  exitCode?: number | null;
  detail?: string;
}

export interface VerificationGateSummary {
  overallStatus: VerificationGateStatus;
  counts: Record<VerificationGateStatus, number>;
  blockingReasons: string[];
}

export function summarizeVerificationGates(gates: VerificationGateCheck[]): VerificationGateSummary {
  const counts: Record<VerificationGateStatus, number> = {
    PASS: 0,
    FAIL: 0,
    BLOCKED: 0,
    NOT_RUN: 0,
    NOT_APPLICABLE: 0,
  };
  const blockingReasons: string[] = [];

  for (const g of gates) {
    counts[g.status] = (counts[g.status] || 0) + 1;
    const isRequired = g.required !== false;
    if (g.status === 'FAIL') {
      blockingReasons.push(`Gate "${g.name}" (${g.category}) FAIL${g.detail ? `: ${g.detail}` : ''}`);
    } else if (g.status === 'BLOCKED' && isRequired) {
      blockingReasons.push(`Gate "${g.name}" (${g.category}) BLOCKED${g.detail ? `: ${g.detail}` : ''}`);
    } else if (g.status === 'NOT_RUN' && isRequired) {
      blockingReasons.push(`Gate wajib "${g.name}" (${g.category}) NOT_RUN (tidak boleh dianggap PASS).`);
    }
  }

  let overallStatus: VerificationGateStatus = 'NOT_APPLICABLE';
  if (counts.FAIL > 0) {
    overallStatus = 'FAIL';
  } else if (blockingReasons.some((r) => r.includes('BLOCKED'))) {
    overallStatus = 'BLOCKED';
  } else if (blockingReasons.some((r) => r.includes('NOT_RUN'))) {
    overallStatus = 'NOT_RUN';
  } else if (counts.PASS > 0) {
    overallStatus = 'PASS';
  } else if (counts.NOT_RUN > 0) {
    overallStatus = 'NOT_RUN';
  } else if (counts.BLOCKED > 0) {
    overallStatus = 'BLOCKED';
  }

  return { overallStatus, counts, blockingReasons };
}

export interface WorkflowTaskVerificationReport {
  changedFiles: string[];
  build: { executed: boolean; passed: boolean };
  tests: { executed: boolean; passed: boolean };
  gates?: VerificationGateCheck[];
  overallGateStatus?: VerificationGateStatus;
  acceptanceCriteria: Array<{ criterion: string; met: boolean; evidence?: string }>;
  verificationEvidence: string[];
  failureReasons: string[];
}

export interface WorkflowTaskExecutionInput {
  workflow: PersistedWorkflow;
  task: PersistedWorkflowTask;
  rolePromptContext: string;
  roleContext: RoleExecutionGuardContext;
  lockCoordinator: FileLockCoordinator;
  signal: AbortSignal;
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
  verification?: WorkflowTaskVerificationReport;
}

const DOCS_ONLY_FILE_RE = /\.(?:md|mdx|txt|rst|adoc|json)$/i;

function classifyWorkflowTaskKind(
  task: PersistedWorkflowTask
): 'docs_or_planning' | 'qa_or_test' | 'build_or_release' | 'code_implementation' {
  if (
    task.stage === 'REQUIREMENTS' ||
    task.stage === 'ARCHITECTURE' ||
    task.stage === 'TASK_DECOMPOSITION' ||
    task.stage === 'REVIEW'
  ) {
    return 'docs_or_planning';
  }
  if (task.stage === 'TEST' || task.stage === 'REGRESSION_TEST' || task.assignedRole === 'qa_engineer') {
    return 'qa_or_test';
  }
  if (task.stage === 'BUILD' || task.stage === 'RELEASE') {
    return 'build_or_release';
  }
  if (
    task.ownedFiles.length > 0 &&
    task.ownedFiles.every((f) => DOCS_ONLY_FILE_RE.test(f) && !f.endsWith('package.json') && !f.endsWith('tsconfig.json'))
  ) {
    return 'docs_or_planning';
  }
  return 'code_implementation';
}

/**
 * Evaluates structured verification evidence for a workflow task outcome so "no exception"
 * is never equated with verified completion on code/test/build tasks, and BLOCKED/NOT_RUN gates
 * are NEVER silently promoted to PASS.
 */
export function evaluateTaskVerification(
  task: PersistedWorkflowTask,
  outcome: WorkflowTaskExecutionOutput,
  requireStructuredVerification = false
): { ok: boolean; failureReasons: string[]; report?: WorkflowTaskVerificationReport } {
  const report = outcome.verification;
  if (!report && !requireStructuredVerification) {
    return { ok: outcome.ok, failureReasons: outcome.ok ? [] : [outcome.error || 'Tugas gagal dijalankan.'] };
  }

  const normalizedReport: WorkflowTaskVerificationReport = report ?? {
    changedFiles: [],
    build: { executed: Boolean(outcome.buildRan), passed: Boolean(outcome.buildOk) },
    tests: { executed: Boolean(outcome.testRan), passed: Boolean(outcome.testOk) },
    acceptanceCriteria: task.acceptanceCriteria.map((criterion) => ({ criterion, met: false })),
    verificationEvidence: [],
    failureReasons: outcome.ok ? [] : [outcome.error || 'Tugas gagal dijalankan.'],
  };

  const failureReasons = [...normalizedReport.failureReasons];
  if (!outcome.ok && outcome.error && !failureReasons.includes(outcome.error)) {
    failureReasons.push(outcome.error);
  }
  if (normalizedReport.build.executed && !normalizedReport.build.passed) {
    failureReasons.push('Verifikasi build gagal.');
  }
  if (normalizedReport.tests.executed && !normalizedReport.tests.passed) {
    failureReasons.push('Verifikasi pengujian gagal.');
  }

  const effectiveGates: VerificationGateCheck[] =
    Array.isArray(normalizedReport.gates) && normalizedReport.gates.length > 0
      ? normalizedReport.gates
      : [
          {
            name: 'build',
            category: 'build',
            status: normalizedReport.build.executed
              ? normalizedReport.build.passed
                ? 'PASS'
                : 'FAIL'
              : 'NOT_RUN',
            required: false,
          },
          {
            name: 'tests',
            category: 'unit_tests',
            status: normalizedReport.tests.executed
              ? normalizedReport.tests.passed
                ? 'PASS'
                : 'FAIL'
              : 'NOT_RUN',
            required: false,
          },
        ];

  const gateSummary = summarizeVerificationGates(effectiveGates);
  for (const reason of gateSummary.blockingReasons) {
    if (!failureReasons.includes(reason)) {
      failureReasons.push(reason);
    }
  }

  const kind = classifyWorkflowTaskKind(task);
  if (requireStructuredVerification && outcome.ok) {
    const hasExplicitGatePass =
      Array.isArray(normalizedReport.gates) && normalizedReport.gates.some((g) => g.status === 'PASS');
    const hasVerificationPass =
      (normalizedReport.build.executed && normalizedReport.build.passed) ||
      (normalizedReport.tests.executed && normalizedReport.tests.passed) ||
      hasExplicitGatePass ||
      normalizedReport.verificationEvidence.length > 0;

    if (kind === 'qa_or_test') {
      if (
        !(normalizedReport.tests.executed && normalizedReport.tests.passed) &&
        !hasExplicitGatePass &&
        normalizedReport.verificationEvidence.length === 0
      ) {
        failureReasons.push('Tugas pengujian/QA wajib menyertakan bukti eksekusi pengujian yang lolos.');
      }
    } else if (kind === 'build_or_release') {
      if (!hasVerificationPass) {
        failureReasons.push('Tugas build/rilis wajib menyertakan bukti build atau verifikasi proyek yang lolos.');
      }
    } else if (kind === 'code_implementation') {
      if (normalizedReport.changedFiles.length === 0 && !hasVerificationPass) {
        failureReasons.push('Tugas implementasi kode tidak mencatat perubahan file maupun bukti verifikasi.');
      } else if (normalizedReport.changedFiles.length > 0 && !hasVerificationPass) {
        failureReasons.push('Mutasi kode wajib diikuti verifikasi build, pengujian, atau validasi proyek.');
      }
    }
  }

  const finalReport: WorkflowTaskVerificationReport = {
    ...normalizedReport,
    gates: effectiveGates,
    overallGateStatus: gateSummary.overallStatus,
    failureReasons,
  };
  return {
    ok: outcome.ok && failureReasons.length === 0,
    failureReasons,
    report: finalReport,
  };
}
