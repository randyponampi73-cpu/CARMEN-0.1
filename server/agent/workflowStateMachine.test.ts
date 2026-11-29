import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-p31-sm-test-'));
process.env.CARMEN_DB_PATH = path.join(tempDir, 'p31-sm.db');
process.env.CARMEN_DISABLE_AUTO_START = '1';
process.env.CARMEN_MASTER_KEY = 'p31-state-machine-test-master-key-12345678';

const { app } = await import('../../server');
const { db, initDatabaseAsync } = await import('../db');
const {
  classifyWorkflowProfile,
  createWorkflowStateMachineSnapshot,
  ENGINEERING_WORKFLOW_STATES,
  InvalidWorkflowTransitionError,
  runWorkflowStateMachineAsync,
  STATE_SPECS,
  transitionWorkflowState,
  validateStateTransition,
} = await import('./workflowStateMachine');
const {
  cancelEngineeringWorkflowAsync,
  createEngineeringWorkflowAsync,
  executePersistedStateMachineAsync,
  getEngineeringWorkflowAsync,
  resumeEngineeringWorkflowAsync,
} = await import('./workflowEngine');

let server: http.Server;
let baseUrl = '';

test.before(async () => {
  await initDatabaseAsync();
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    db.close();
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

test('3.1 Conditional workflow classification adapts active/skipped states by task complexity and risk surface', () => {
  assert.equal(ENGINEERING_WORKFLOW_STATES.length, 14);

  // 1) Simple text edit skips heavyweight PRD/security/regression states
  const simple = classifyWorkflowProfile({
    prompt: 'Fix typo in hero title label on landing page',
    targetFiles: ['src/components/Hero.tsx'],
    hasTests: false,
    hasBuildScript: true,
  });
  assert.equal(simple.kind, 'simple_text');
  assert.equal(simple.complexity, 'low');
  assert.equal(simple.activeStates.includes('SECURITY_REVIEW'), false);
  assert.equal(simple.activeStates.includes('REQUIREMENTS_ANALYSIS'), false);
  assert.equal(simple.activeStates.includes('REGRESSION_REVIEW'), false);
  assert.ok(simple.skippedStates.some((s) => s.state === 'SECURITY_REVIEW' && s.reason.length > 5));

  // 2) Database change requires migration_review + verification
  const dbChange = classifyWorkflowProfile({
    prompt: 'Add invoices table and foreign key migration in schema.sql',
    targetFiles: ['schema.sql', 'server/db.ts'],
  });
  assert.equal(dbChange.touchesDatabase, true);
  assert.ok(dbChange.requiredReviews.includes('migration_review'));
  assert.ok(dbChange.activeStates.includes('BUILD_VERIFICATION'));
  assert.ok(dbChange.activeStates.includes('TEST_VERIFICATION'));
  assert.ok(dbChange.activeStates.includes('REGRESSION_REVIEW'));

  // 3) Auth change mandates SECURITY_REVIEW
  const authChange = classifyWorkflowProfile({
    prompt: 'Implement RBAC authorization guard and session cookie verification',
    targetFiles: ['server/auth.ts'],
  });
  assert.equal(authChange.touchesAuthOrSecurity, true);
  assert.ok(authChange.requiredReviews.includes('security_verification'));
  assert.ok(authChange.activeStates.includes('SECURITY_REVIEW'));

  // 4) Cross-module refactor mandates dependency_impact_review + REGRESSION_REVIEW
  const refactor = classifyWorkflowProfile({
    prompt: 'Refactor multi-module billing service across monorepo packages',
    targetFiles: ['packages/shared/index.ts', 'apps/api/billing.ts', 'apps/web/billing.tsx', 'apps/api/orders.ts'],
  });
  assert.equal(refactor.isCrossModuleRefactor, true);
  assert.ok(refactor.requiredReviews.includes('dependency_impact_review'));
  assert.ok(refactor.activeStates.includes('REGRESSION_REVIEW'));

  // 5) Deployment mandates deployment_validation + SECURITY_REVIEW
  const deploy = classifyWorkflowProfile({
    prompt: 'Prepare Dockerfile and production deployment configuration',
    targetFiles: ['Dockerfile', 'docker-compose.yml'],
  });
  assert.equal(deploy.touchesDeployment, true);
  assert.ok(deploy.requiredReviews.includes('deployment_validation'));
  assert.ok(deploy.activeStates.includes('SECURITY_REVIEW'));
});

test('3.1 Strict state transition validator rejects invalid jumps, uncompleted sources, and unverified tool states', async () => {
  const snap = createWorkflowStateMachineSnapshot({
    prompt: 'Implement authentication RBAC middleware and session security checks',
  });

  // 1) Cannot jump directly from REQUEST_RECEIVED to RESULT_REPORTING
  const jumpCheck = validateStateTransition(snap, 'REQUEST_RECEIVED', 'RESULT_REPORTING');
  assert.equal(jumpCheck.valid, false);
  if (!jumpCheck.valid) assert.equal(jumpCheck.code, 'SKIPPED_MANDATORY_STATE');
  assert.throws(
    () => transitionWorkflowState(snap, 'RESULT_REPORTING', 'Illegal jump'),
    InvalidWorkflowTransitionError
  );

  // 2) Cannot advance to REQUEST_UNDERSTANDING before REQUEST_RECEIVED is completed
  const uncompletedCheck = validateStateTransition(snap, 'REQUEST_RECEIVED', 'REQUEST_UNDERSTANDING');
  assert.equal(uncompletedCheck.valid, false);
  if (!uncompletedCheck.valid) assert.equal(uncompletedCheck.code, 'SOURCE_NOT_COMPLETED');

  // 3) Evidence-gated states MUST reject prose-only "ok: true" without verifiedByTool: true
  const unverifiedRun = await runWorkflowStateMachineAsync({
    snapshot: createWorkflowStateMachineSnapshot({
      prompt: 'Fix typo in heading label',
      hasTests: false,
      hasBuildScript: true,
      retryPolicy: { maxRetries: 0, maxRecoveryCycles: 0 },
    }),
    defaultHandler: async ({ state }) => ({
      ok: true,
      summary: `Model claims ${state} succeeded without running any tool`,
      // Deliberately omit `evidence` on TOOL_EXECUTION / BUILD_VERIFICATION!
    }),
  });
  assert.equal(unverifiedRun.status, 'failed');
  assert.equal(unverifiedRun.currentState, 'TOOL_EXECUTION');
  assert.match(unverifiedRun.lastError || '', /UNVERIFIED_COMPLETION/);
});

test('3.1 Retry policy, per-state timeout, and bounded verification failure recovery loop work deterministically', async () => {
  // 1) Retry succeeds on attempt #2 & verification failure recovers via IMPLEMENTATION loop
  let contextAttempts = 0;
  let buildAttempts = 0;
  let testAttempts = 0;

  const snap = createWorkflowStateMachineSnapshot({
    prompt: 'Build authenticated REST endpoint with database migration',
    retryPolicy: { maxRetries: 2, retryDelayMs: 5, maxRecoveryCycles: 2, defaultStateTimeoutMs: 5000 },
  });

  const result = await runWorkflowStateMachineAsync({
    snapshot: snap,
    handlers: {
      CONTEXT_RETRIEVAL: async ({ attempt }) => {
        contextAttempts = attempt;
        if (attempt === 1) {
          return { ok: false, summary: 'Transient index lock', error: 'SQLITE_BUSY', retryable: true };
        }
        return { ok: true, summary: 'Context retrieved on retry' };
      },
      BUILD_VERIFICATION: async () => {
        buildAttempts += 1;
        return {
          ok: true,
          summary: 'Build passed',
          evidence: { verifiedByTool: true, toolName: 'build_project', exitCode: 0, summary: 'tsc + vite ok' },
        };
      },
      TEST_VERIFICATION: async ({ recoveryCycle }) => {
        testAttempts += 1;
        if (recoveryCycle === 0) {
          return {
            ok: false,
            summary: 'Test failed before fix',
            error: 'AssertionError: expected 200 got 500 in auth.test.ts:14',
            evidence: { verifiedByTool: true, toolName: 'run_tests', exitCode: 1, summary: '1 failed' },
          };
        }
        return {
          ok: true,
          summary: 'All tests passed after recovery',
          evidence: { verifiedByTool: true, toolName: 'run_tests', exitCode: 0, summary: '12 passed', checksPassed: 12 },
        };
      },
    },
    defaultHandler: async ({ state }) => ({
      ok: true,
      summary: `${state} completed`,
      ...(STATE_SPECS[state].requiresToolEvidence
        ? { evidence: { verifiedByTool: true, toolName: 'verified_tool', exitCode: 0, summary: `${state} verified` } }
        : {}),
    }),
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.currentState, 'RESULT_REPORTING');
  assert.equal(contextAttempts, 2, 'Transient retryable failure must retry and succeed on attempt 2');
  assert.equal(result.recoveryCycles, 1, 'Failed TEST_VERIFICATION must trigger 1 recovery loop via IMPLEMENTATION');
  assert.equal(buildAttempts, 2, 'BUILD_VERIFICATION must re-run after recovery loop');
  assert.equal(testAttempts, 2, 'TEST_VERIFICATION must re-run after recovery loop');

  // 2) Per-state timeout aborts hung state cleanly
  const timeoutSnap = createWorkflowStateMachineSnapshot({
    prompt: 'Fix typo in heading label',
    hasTests: false,
    hasBuildScript: false,
    retryPolicy: { maxRetries: 0, retryDelayMs: 1, maxRecoveryCycles: 0, defaultStateTimeoutMs: 5000 },
  });
  const timedOut = await runWorkflowStateMachineAsync({
    snapshot: timeoutSnap,
    stateTimeouts: { PROJECT_INSPECTION: 30 },
    handlers: {
      PROJECT_INSPECTION: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return { ok: true, summary: 'Too late' };
      },
    },
    defaultHandler: async ({ state }) => ({
      ok: true,
      summary: `${state} ok`,
      ...(STATE_SPECS[state].requiresToolEvidence
        ? { evidence: { verifiedByTool: true, toolName: 'tool', exitCode: 0, summary: 'ok' } }
        : {}),
    }),
  });
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.currentState, 'PROJECT_INSPECTION');
  assert.match(timedOut.lastError || '', /STATE_TIMEOUT/);
});

test('3.1 Persisted SQLite state machine supports checkpointing, interruption/resume without re-running completed states, cancellation, and HTTP API isolation', async () => {
  const register = async (email: string, name: string) => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'StrongPassword123!', name }),
    });
    assert.equal(res.status, 201);
    const setCookie = res.headers.get('set-cookie') || '';
    const m = setCookie.match(/(?:^|,\s*)carmen_session=([^;,\s]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  };

  const ownerToken = await register('sm-owner@carmen.test', 'SM Owner');
  const otherToken = await register('sm-other@carmen.test', 'SM Other');

  const createProjRes = await fetch(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ name: 'State Machine App', type: 'web', stack: 'Node 22 + TS' }),
  });
  const { project } = (await createProjRes.json()) as { project: { id: string } };
  const projectId = project.id;

  const wf = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Implement RBAC authentication middleware and SQLite schema migration',
    checkpointVersionId: 'ver_baseline_1',
  });
  assert.ok(wf.stateMachine);
  assert.equal(wf.stateMachine.classification.touchesAuthOrSecurity, true);
  assert.equal(wf.stateMachine.classification.touchesDatabase, true);

  // 1) Run until IMPLEMENTATION, pause cleanly, and persist to DB
  const executedStates: string[] = [];
  const pausedWf = await executePersistedStateMachineAsync({
    projectId,
    workflowId: wf.id,
    stopAfterState: 'IMPLEMENTATION',
    onCheckpoint: async (st) => `cp_${st}`,
    defaultHandler: async ({ state }) => {
      executedStates.push(state);
      return {
        ok: true,
        summary: `Executed ${state}`,
        ...(STATE_SPECS[state].requiresToolEvidence
          ? { evidence: { verifiedByTool: true, toolName: 'sandbox_tool', exitCode: 0, summary: 'verified' } }
          : {}),
      };
    },
  });
  assert.equal(pausedWf.status, 'paused');
  assert.equal(pausedWf.stateMachine?.currentState, 'TOOL_EXECUTION');
  assert.equal(pausedWf.stateMachine?.stateRecords.IMPLEMENTATION.status, 'completed');
  assert.equal(pausedWf.stateMachine?.stateRecords.IMPLEMENTATION.checkpointVersionId, 'cp_IMPLEMENTATION');

  // 2) Resume persisted workflow from DB and verify completed states are NOT re-executed
  const resumed = await resumeEngineeringWorkflowAsync(projectId, wf.id);
  assert.equal(resumed?.stateMachine?.resumedCount, 1);

  const completedWf = await executePersistedStateMachineAsync({
    projectId,
    workflowId: wf.id,
    defaultHandler: async ({ state }) => {
      executedStates.push(state);
      return {
        ok: true,
        summary: `Executed ${state}`,
        ...(STATE_SPECS[state].requiresToolEvidence
          ? { evidence: { verifiedByTool: true, toolName: 'sandbox_tool', exitCode: 0, summary: 'verified' } }
          : {}),
      };
    },
  });
  assert.equal(completedWf.status, 'completed');
  assert.equal(completedWf.stateMachine?.currentState, 'RESULT_REPORTING');
  assert.equal(new Set(executedStates).size, executedStates.length, 'Resumed workflow must NEVER re-run completed states');
  assert.ok((completedWf.stateMachine?.transitions.length || 0) >= 14);

  // 3) Verify GET /:workflowId and POST /:workflowId/cancel endpoints + auth/tenant isolation
  const unauthGet = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wf.id}`);
  assert.equal(unauthGet.status, 401);

  const crossTenantGet = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wf.id}`, {
    headers: { Authorization: `Bearer ${otherToken}` },
  });
  assert.ok(crossTenantGet.status === 403 || crossTenantGet.status === 404);

  const ownerGet = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wf.id}`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(ownerGet.status, 200);
  const ownerGetJson = (await ownerGet.json()) as { workflow: { id: string; stateMachine: { currentState: string } } };
  assert.equal(ownerGetJson.workflow.id, wf.id);
  assert.equal(ownerGetJson.workflow.stateMachine.currentState, 'RESULT_REPORTING');

  // Create a second workflow and test AbortSignal + HTTP cancel endpoint
  const wf2 = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Refactor multi-module backend services',
  });
  const cancelRes = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wf2.id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ reason: 'User stopped task' }),
  });
  assert.equal(cancelRes.status, 200);
  const cancelJson = (await cancelRes.json()) as { ok: boolean; workflow: { status: string; lastError: string } };
  assert.equal(cancelJson.ok, true);
  assert.equal(cancelJson.workflow.status, 'cancelled');
  assert.equal(cancelJson.workflow.lastError, 'User stopped task');

  // Verify direct cancelEngineeringWorkflowAsync helper matches DB state
  const reloaded = await getEngineeringWorkflowAsync(projectId, wf2.id);
  assert.equal(reloaded?.status, 'cancelled');
  assert.equal(reloaded?.stateMachine?.status, 'cancelled');

  // Verify AbortSignal cancellation inside executePersistedStateMachineAsync
  const wf3 = await createEngineeringWorkflowAsync({ projectId, prompt: 'Fix typo in label' });
  const ac = new AbortController();
  ac.abort();
  const abortedWf = await executePersistedStateMachineAsync({
    projectId,
    workflowId: wf3.id,
    signal: ac.signal,
    defaultHandler: async () => ({ ok: true, summary: 'never runs' }),
  });
  assert.equal(abortedWf.status, 'cancelled');

  const directCancelNull = await cancelEngineeringWorkflowAsync(projectId, 'wf_nonexistent');
  assert.equal(directCancelNull, null);
});
