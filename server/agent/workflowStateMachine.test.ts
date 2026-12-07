import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupPostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-p31-sm-test-'));
const pgEnv = await setupPostgresTestEnv('workflow_sm');
process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_DISABLE_AUTO_START = '1';
process.env.CARMEN_MASTER_KEY = 'p31-state-machine-test-master-key-12345678';

const { app } = await import('../../server');
const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
import type { StateVerificationEvidence } from './workflowStateMachine';

const {
  classifyWorkflowProfile,
  createWorkflowStateMachineSnapshot,
  ENGINEERING_WORKFLOW_STATES,
  executeVerifiedToolForWorkflowStateAsync,
  InvalidWorkflowTransitionError,
  MAX_STATE_OUTPUT_DATA_BYTES,
  MAX_STATE_TRANSITIONS,
  prepareStateMachineResume,
  reclassifyWorkflowSnapshot,
  runWorkflowStateMachineAsync,
  STATE_SPECS,
  transitionWorkflowState,
  validateStateTransition,
  verifyStateEvidence,
  WorkflowStateConflictError,
} = await import('./workflowStateMachine');
const {
  cancelEngineeringWorkflowAsync,
  createEngineeringWorkflowAsync,
  executePersistedStateMachineAsync,
  executeWorkflowToolWithEvidenceAsync,
  getEngineeringWorkflowAsync,
  resumeEngineeringWorkflowAsync,
  updateWorkflowStateAsync,
  WorkflowConcurrencyError,
} = await import('./workflowEngine');

let server: http.Server;
let baseUrl = '';
let ownerToken = '';
let otherToken = '';
let projectId = '';

async function registerUser(email: string, name: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'StrongPassword123!', name }),
  });
  assert.equal(res.status, 201);
  const setCookie = res.headers.get('set-cookie') || '';
  const m = setCookie.match(/(?:^|,\s*)carmen_session=([^;,\s]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

async function seedProjectFile(pId: string, filePath: string, content: string): Promise<void> {
  await asyncDb.run(
    `INSERT INTO project_files (id, project_id, path, content, hash)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, hash = excluded.hash`,
    `pf_${Math.random().toString(36).slice(2, 10)}`,
    pId,
    filePath,
    content,
    `hash_${content.length}`
  );
}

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

  ownerToken = await registerUser('sm-owner@carmen.test', 'SM Owner');
  otherToken = await registerUser('sm-other@carmen.test', 'SM Other');

  const createProjRes = await fetch(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ name: 'State Machine Hardened App', type: 'web', stack: 'Node 22 + TS' }),
  });
  assert.equal(createProjRes.status, 201);
  const { project } = (await createProjRes.json()) as { project: { id: string } };
  projectId = project.id;

  // Seed realistic multi-file project (including auth, db, package.json, valid index.html, schema.sql)
  await seedProjectFile(projectId, 'index.html', '<!doctype html><html><body><h1>Carmen App</h1></body></html>');
  await seedProjectFile(
    projectId,
    'package.json',
    JSON.stringify({ name: 'sm-app', scripts: { build: 'echo build-ok', test: 'echo test-ok' } })
  );
  await seedProjectFile(projectId, 'src/components/Hero.tsx', 'export const Hero = () => <h1>Hello</h1>;');
  await seedProjectFile(projectId, 'server/auth.ts', 'export function verifySession() { return true; }');
  await seedProjectFile(projectId, 'server/db.ts', 'export const db = {};');
  await seedProjectFile(
    projectId,
    'schema.sql',
    'CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, name TEXT NOT NULL);'
  );
});

test.after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

test('3.1 Conditional workflow classification uses project evidence, detects dependencies, separates projectFiles from targetFiles, and audits skipped states', async () => {
  assert.equal(ENGINEERING_WORKFLOW_STATES.length, 14);

  // 1) Simple text edit inside a repo that ALSO contains server/auth.ts, server/db.ts, and >=4 files
  // must stay simple_text when targetFiles only points to Hero.tsx (fixes F-08!)
  const simpleSnap = createWorkflowStateMachineSnapshot({
    workflowId: 'wf_simple_1',
    prompt: 'Fix typo in hero title label on src/components/Hero.tsx',
    targetFiles: ['src/components/Hero.tsx'],
    projectFiles: ['src/components/Hero.tsx', 'server/auth.ts', 'server/db.ts', 'Dockerfile', 'package.json'],
    packageJsonContent: JSON.stringify({ name: 'static-site', scripts: {} }),
  });
  assert.equal(simpleSnap.classification.kind, 'simple_text');
  assert.equal(simpleSnap.classification.complexity, 'low');
  assert.equal(simpleSnap.classification.projectEvidence?.hasBuildScript, false);
  assert.equal(simpleSnap.classification.projectEvidence?.hasTests, false);
  assert.equal(simpleSnap.classification.activeStates.includes('SECURITY_REVIEW'), false);
  assert.equal(simpleSnap.classification.activeStates.includes('REQUIREMENTS_ANALYSIS'), false);
  assert.equal(simpleSnap.classification.activeStates.includes('REGRESSION_REVIEW'), false);

  // Every skipped state MUST be recorded explicitly in both stateRecords AND transitions audit log (fixes F-13!)
  for (const skipped of simpleSnap.classification.skippedStates) {
    assert.equal(simpleSnap.stateRecords[skipped.state].status, 'skipped');
    assert.equal(simpleSnap.stateRecords[skipped.state].skipReason, skipped.reason);
    assert.ok(simpleSnap.stateRecords[skipped.state].completedAt);
    assert.ok(
      simpleSnap.transitions.some((tr) => tr.to === skipped.state && tr.status === 'skipped' && tr.reason.includes(skipped.reason)),
      `Expected explicit skipped transition audit entry for ${skipped.state}`
    );
  }

  // Reclassification promotes skipped states if inspection later discovers auth/DB files
  reclassifyWorkflowSnapshot(simpleSnap, {
    prompt: 'Fix typo in hero title label',
    discoveredTargetFiles: ['src/components/Hero.tsx', 'server/auth.ts'],
  });
  assert.equal(simpleSnap.classification.touchesAuthOrSecurity, true);
  assert.ok(simpleSnap.classification.activeStates.includes('SECURITY_REVIEW'));
  assert.equal(simpleSnap.stateRecords.SECURITY_REVIEW.status, 'pending');

  // 2) Dependency change MUST NEVER be classified as simple_text even with short prompt mentioning "title" (fixes F-10!)
  const depChange = classifyWorkflowProfile({
    prompt: 'Update title and bump dependency in package.json',
    targetFiles: ['package.json'],
    packageJsonContent: JSON.stringify({ name: 'app', scripts: { build: 'vite build', test: 'node --test' } }),
  });
  assert.equal(depChange.touchesDependencies, true);
  assert.notEqual(depChange.kind, 'simple_text');
  assert.ok(depChange.requiredReviews.includes('dependency_review'));
  assert.ok(depChange.activeStates.includes('SECURITY_REVIEW'));
  assert.ok(depChange.activeStates.includes('BUILD_VERIFICATION'));
  assert.ok(depChange.activeStates.includes('TEST_VERIFICATION'));

  // 3) Database, Auth, Cross-module Refactor, and Deployment mandatory gates
  const dbChange = classifyWorkflowProfile({
    prompt: 'Add invoices table and foreign key migration in schema.sql',
    targetFiles: ['schema.sql', 'server/db.ts'],
  });
  assert.equal(dbChange.touchesDatabase, true);
  assert.ok(dbChange.requiredReviews.includes('migration_review'));

  const authChange = classifyWorkflowProfile({
    prompt: 'Implement RBAC authorization guard and session cookie verification',
    targetFiles: ['server/auth.ts'],
  });
  assert.equal(authChange.touchesAuthOrSecurity, true);
  assert.ok(authChange.requiredReviews.includes('security_verification'));
  assert.ok(authChange.activeStates.includes('SECURITY_REVIEW'));

  const refactor = classifyWorkflowProfile({
    prompt: 'Refactor multi-module billing service across monorepo packages',
    targetFiles: ['packages/shared/index.ts', 'apps/api/billing.ts', 'apps/web/billing.tsx', 'apps/api/orders.ts'],
  });
  assert.equal(refactor.isCrossModuleRefactor, true);
  assert.ok(refactor.requiredReviews.includes('dependency_impact_review'));
  assert.ok(refactor.activeStates.includes('REGRESSION_REVIEW'));

  const deploy = classifyWorkflowProfile({
    prompt: 'Prepare Dockerfile and production deployment configuration',
    targetFiles: ['Dockerfile', 'docker-compose.yml'],
  });
  assert.equal(deploy.touchesDeployment, true);
  assert.ok(deploy.requiredReviews.includes('deployment_validation'));
  assert.ok(deploy.activeStates.includes('SECURITY_REVIEW'));

  // 4) Integration check via createEngineeringWorkflowAsync on real multi-file project (fixes F-08 end-to-end!)
  const persistedSimple = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Fix typo in hero title on src/components/Hero.tsx',
  });
  assert.equal(persistedSimple.stateMachine?.classification.kind, 'simple_text');
  assert.equal(persistedSimple.stateMachine?.classification.projectEvidence?.hasBuildScript, true);
  assert.equal(persistedSimple.stateMachine?.classification.projectEvidence?.hasTests, true);
});

test('3.1 Evidence Gate rejects spoofed verifiedByTool, cross-workflow replay, unknown tools, and failed tools; accepts ONLY real attested tool execution', async () => {
  const snap = createWorkflowStateMachineSnapshot({
    workflowId: 'wf_ev_test',
    prompt: 'Implement authentication RBAC middleware and session security checks',
  });

  // 1) Illegal forward jump & uncompleted source
  const jumpCheck = validateStateTransition(snap, 'REQUEST_RECEIVED', 'RESULT_REPORTING');
  assert.equal(jumpCheck.valid, false);
  if (!jumpCheck.valid) assert.equal(jumpCheck.code, 'SKIPPED_MANDATORY_STATE');
  assert.throws(
    () => transitionWorkflowState(snap, 'RESULT_REPORTING', 'Illegal jump'),
    InvalidWorkflowTransitionError
  );
  const uncompletedCheck = validateStateTransition(snap, 'REQUEST_RECEIVED', 'REQUEST_UNDERSTANDING');
  assert.equal(uncompletedCheck.valid, false);
  if (!uncompletedCheck.valid) assert.equal(uncompletedCheck.code, 'SOURCE_NOT_COMPLETED');

  // 2) Spoofed plain-object evidence `{ verifiedByTool: true }` MUST be rejected (fixes F-01!)
  const spoofedEvidence: StateVerificationEvidence = {
    verifiedByTool: true,
    executionId: 'exec_fake12345678',
    workflowId: 'wf_spoof_run',
    state: 'TOOL_EXECUTION',
    toolName: 'validate_project',
    exitCode: 0,
    executedAt: new Date().toISOString(),
    summary: 'Model fabricated verifiedByTool=true without running tool',
    outputHash: 'a'.repeat(64),
    attestation: 'b'.repeat(64),
  };
  const spoofCheck = verifyStateEvidence(spoofedEvidence, {
    workflowId: 'wf_spoof_run',
    state: 'TOOL_EXECUTION',
  });
  assert.equal(spoofCheck.valid, false);
  if (!spoofCheck.valid) assert.equal(spoofCheck.code, 'FAKE_OR_UNSIGNED_EVIDENCE');

  const spoofRun = await runWorkflowStateMachineAsync({
    snapshot: createWorkflowStateMachineSnapshot({
      workflowId: 'wf_spoof_run',
      prompt: 'Fix typo in heading label',
      hasTests: false,
      hasBuildScript: true,
      retryPolicy: { maxRetries: 0, maxRecoveryCycles: 0 },
    }),
    defaultHandler: async ({ state }) => ({
      ok: true,
      summary: `Model claims ${state} succeeded`,
      ...(STATE_SPECS[state].requiresToolEvidence ? { evidence: { ...spoofedEvidence, state } } : {}),
    }),
  });
  assert.equal(spoofRun.status, 'failed');
  assert.equal(spoofRun.currentState, 'TOOL_EXECUTION');
  assert.match(spoofRun.lastError || '', /FAKE_OR_UNSIGNED_EVIDENCE/);

  // 3) Failed REAL tool execution MUST NOT produce a verified evidence state (fixes F-02!)
  const failedRealTool = await executeWorkflowToolWithEvidenceAsync({
    projectId,
    workflowId: 'wf_failed_tool',
    state: 'TOOL_EXECUTION',
    role: 'frontend_engineer',
    toolName: 'read_file',
    args: { path: 'does/not/exist.ts' },
  });
  assert.equal(failedRealTool.ok, false);
  assert.equal(failedRealTool.evidence.verifiedByTool, false);
  assert.equal(failedRealTool.evidence.exitCode, 1);
  assert.equal(failedRealTool.evidence.attestation, '');

  // Even if a buggy/malicious handler tries to flip ok=true with that failed evidence, gate MUST reject it!
  const failedToolRun = await runWorkflowStateMachineAsync({
    snapshot: createWorkflowStateMachineSnapshot({
      workflowId: 'wf_failed_tool',
      prompt: 'Fix typo in heading label',
      hasTests: false,
      hasBuildScript: false,
      retryPolicy: { maxRetries: 0, maxRecoveryCycles: 0 },
    }),
    handlers: {
      TOOL_EXECUTION: async () => ({
        ok: true,
        summary: 'Attempted to pass failed tool as ok',
        evidence: { ...failedRealTool.evidence, verifiedByTool: true },
      }),
    },
    defaultHandler: async ({ state }) => ({ ok: true, summary: `${state} ok` }),
  });
  assert.equal(failedToolRun.status, 'failed');
  assert.equal(failedToolRun.currentState, 'TOOL_EXECUTION');
  assert.match(failedToolRun.lastError || '', /TOOL_EXECUTION_FAILED|FAKE_OR_UNSIGNED_EVIDENCE/);

  // 4) Real CARMEN tool execution produces cryptographically attested evidence & cross-workflow/state replay is rejected!
  const realToolRes = await executeWorkflowToolWithEvidenceAsync({
    projectId,
    workflowId: 'wf_real_tool_ok',
    state: 'TOOL_EXECUTION',
    toolName: 'validate_project',
  });
  assert.equal(realToolRes.ok, true);
  assert.equal(realToolRes.evidence.verifiedByTool, true);
  assert.equal(realToolRes.evidence.exitCode, 0);
  assert.equal(verifyStateEvidence(realToolRes.evidence, { workflowId: 'wf_real_tool_ok', state: 'TOOL_EXECUTION' }).valid, true);

  // Replay on different workflowId -> REJECTED
  const replayWf = verifyStateEvidence(realToolRes.evidence, { workflowId: 'wf_other', state: 'TOOL_EXECUTION' });
  assert.equal(replayWf.valid, false);
  if (!replayWf.valid) assert.equal(replayWf.code, 'EVIDENCE_WORKFLOW_MISMATCH');

  // Replay on different state -> REJECTED
  const replaySt = verifyStateEvidence(realToolRes.evidence, { workflowId: 'wf_real_tool_ok', state: 'SECURITY_REVIEW' });
  assert.equal(replaySt.valid, false);
  if (!replaySt.valid) assert.equal(replaySt.code, 'EVIDENCE_STATE_MISMATCH');

  // Unknown tool identity -> REJECTED
  await assert.rejects(
    () =>
      executeVerifiedToolForWorkflowStateAsync({
        workflowId: 'wf_real_tool_ok',
        state: 'TOOL_EXECUTION',
        toolName: 'unregistered_fake_tool',
        runTool: async () => ({ ok: true, exitCode: 0, output: 'ok' }),
      }),
    /INVALID_TOOL_IDENTITY/
  );
});

test('3.1 Retry policy, abort-aware per-state timeout, bounded recovery loop, secret scrubbing, and payload/transition caps', async () => {
  let contextAttempts = 0;
  let buildAttempts = 0;
  let testAttempts = 0;
  const secretToken = 'sk-live-secret-workflow-token-99998888';

  const snap = createWorkflowStateMachineSnapshot({
    workflowId: 'wf_retry_recover',
    prompt: 'Build authenticated REST endpoint with database migration',
    retryPolicy: { maxRetries: 2, retryDelayMs: 5, maxRecoveryCycles: 2, defaultStateTimeoutMs: 5000 },
  });

  const makeRealEvidence = async (
    state: (typeof ENGINEERING_WORKFLOW_STATES)[number],
    role: Parameters<typeof executeWorkflowToolWithEvidenceAsync>[0]['role'],
    toolName = 'validate_project'
  ) => {
    const res = await executeWorkflowToolWithEvidenceAsync({
      projectId,
      workflowId: snap.workflowId,
      state,
      role,
      toolName,
      activeSecrets: [secretToken],
    });
    return res.evidence;
  };

  const result = await runWorkflowStateMachineAsync({
    snapshot: snap,
    activeSecrets: [secretToken],
    handlers: {
      CONTEXT_RETRIEVAL: async ({ attempt }) => {
        contextAttempts = attempt;
        if (attempt === 1) {
          return { ok: false, summary: 'Transient index lock', error: 'SQLITE_BUSY', retryable: true };
        }
        return {
          ok: true,
          summary: `Context retrieved with secret ${secretToken}`,
          data: {
            leakedKey: secretToken,
            oversizedBlob: 'X'.repeat(MAX_STATE_OUTPUT_DATA_BYTES * 2),
          },
        };
      },
      BUILD_VERIFICATION: async ({ role }) => {
        buildAttempts += 1;
        return {
          ok: true,
          summary: 'Build verified via real tool',
          evidence: await makeRealEvidence('BUILD_VERIFICATION', role, 'validate_project'),
        };
      },
      TEST_VERIFICATION: async ({ recoveryCycle, role }) => {
        testAttempts += 1;
        if (recoveryCycle === 0) {
          const failRes = await executeWorkflowToolWithEvidenceAsync({
            projectId,
            workflowId: snap.workflowId,
            state: 'TEST_VERIFICATION',
            role,
            toolName: 'read_file',
            args: { path: 'missing-test-file.ts' },
          });
          return {
            ok: false,
            summary: 'Test failed before fix',
            error: 'AssertionError: expected 200 got 500 in auth.test.ts:14',
            evidence: failRes.evidence,
          };
        }
        return {
          ok: true,
          summary: 'All tests passed after recovery',
          evidence: await makeRealEvidence('TEST_VERIFICATION', role, 'validate_project'),
        };
      },
    },
    defaultHandler: async ({ state, role }) => ({
      ok: true,
      summary: `${state} completed`,
      ...(STATE_SPECS[state].requiresToolEvidence
        ? { evidence: await makeRealEvidence(state, role, state === 'SECURITY_REVIEW' ? 'check_migrations' : 'list_files') }
        : {}),
    }),
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.currentState, 'RESULT_REPORTING');
  assert.equal(contextAttempts, 2);
  assert.equal(result.recoveryCycles, 1);
  assert.equal(buildAttempts, 2);
  assert.equal(testAttempts, 2);
  assert.ok(result.transitions.length <= MAX_STATE_TRANSITIONS);

  // Verify deep secret scrubbing AND outputData byte cap (fixes F-09!)
  const serializedSnap = JSON.stringify(result);
  assert.equal(serializedSnap.includes(secretToken), false, 'Secret token must never leak into persisted stateMachine snapshot');
  const ctxDataBytes = Buffer.byteLength(JSON.stringify(result.stateRecords.CONTEXT_RETRIEVAL.outputData || {}), 'utf8');
  assert.ok(ctxDataBytes <= MAX_STATE_OUTPUT_DATA_BYTES + 200, 'Oversized outputData must be capped');

  // Verify per-state timeout actually aborts the handler's AbortSignal (fixes F-04!)
  let handlerObservedAbort = false;
  const timeoutSnap = createWorkflowStateMachineSnapshot({
    workflowId: 'wf_timeout_abort',
    prompt: 'Fix typo in heading label',
    hasTests: false,
    hasBuildScript: false,
    retryPolicy: { maxRetries: 0, retryDelayMs: 1, maxRecoveryCycles: 0, defaultStateTimeoutMs: 5000 },
  });
  const timedOut = await runWorkflowStateMachineAsync({
    snapshot: timeoutSnap,
    stateTimeouts: { PROJECT_INSPECTION: 35 },
    handlers: {
      PROJECT_INSPECTION: async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              handlerObservedAbort = true;
              resolve();
            },
            { once: true }
          );
          setTimeout(resolve, 400);
        });
        return { ok: true, summary: 'Too late' };
      },
    },
    defaultHandler: async ({ state }) => ({ ok: true, summary: `${state} ok` }),
  });
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.currentState, 'PROJECT_INSPECTION');
  assert.match(timedOut.lastError || '', /STATE_TIMEOUT/);
  assert.equal(handlerObservedAbort, true, 'Per-state timeout MUST abort the attempt AbortSignal passed to handler');
});

test('3.1 Real-time cancellation stops actively running tools, prevents resurrection, enforces idempotent duplicate cancel, and rejects cancelling completed workflows', async () => {
  // 1) Cancel while tool is ACTIVELY running via HTTP POST /cancel (fixes F-03 & F-04!)
  const activeWf = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Implement RBAC authentication middleware and SQLite schema migration',
  });

  let toolStartedResolve!: () => void;
  const toolStarted = new Promise<void>((r) => {
    toolStartedResolve = r;
  });
  let runningToolObservedAbort = false;
  let runningToolCompletedWork = false;

  const execPromise = executePersistedStateMachineAsync({
    projectId,
    workflowId: activeWf.id,
    handlers: {
      PROJECT_INSPECTION: async ({ signal }) => {
        toolStartedResolve();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            runningToolObservedAbort = true;
            resolve();
            return;
          }
          const t = setTimeout(() => {
            runningToolCompletedWork = true;
            resolve();
          }, 5000);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              runningToolObservedAbort = true;
              resolve();
            },
            { once: true }
          );
        });
        return { ok: true, summary: 'Should never be recorded as completed after cancel' };
      },
    },
    defaultHandler: async ({ state }) => ({ ok: true, summary: `${state} ok` }),
  });

  await toolStarted;

  // Trigger real HTTP cancel while PROJECT_INSPECTION is actively running
  const cancelRes = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${activeWf.id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ reason: 'Stopped mid-execution by user' }),
  });
  assert.equal(cancelRes.status, 200);
  const cancelBody = (await cancelRes.json()) as {
    ok: boolean;
    workflow: { status: string; lastError: string; stateMachine: { cancelledAt: string; transitions: unknown[] } };
  };
  assert.equal(cancelBody.ok, true);
  assert.equal(cancelBody.workflow.status, 'cancelled');

  const settledWf = await execPromise;
  assert.equal(runningToolObservedAbort, true, 'Active tool handler MUST receive AbortSignal immediately on POST /cancel');
  assert.equal(runningToolCompletedWork, false, 'Aborted tool handler MUST NOT run to completion');
  assert.equal(settledWf.status, 'cancelled', 'Settled workflow MUST remain cancelled (never overwritten back to running/completed)');

  const reloadedAfterAbort = await getEngineeringWorkflowAsync(projectId, activeWf.id);
  assert.equal(reloadedAfterAbort?.status, 'cancelled');
  assert.notEqual(reloadedAfterAbort?.stateMachine?.stateRecords.PROJECT_INSPECTION.status, 'completed');

  // 2) Duplicate cancellation MUST be idempotent (fixes F-11!)
  const cancelledAtFirst = reloadedAfterAbort?.stateMachine?.cancelledAt;
  const transitionsCountFirst = reloadedAfterAbort?.stateMachine?.transitions.length;
  const dupCancelRes = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${activeWf.id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ reason: 'Second duplicate cancel attempt' }),
  });
  assert.equal(dupCancelRes.status, 200);
  const dupBody = (await dupCancelRes.json()) as {
    workflow: { status: string; lastError: string; stateMachine: { cancelledAt: string; transitions: unknown[] } };
  };
  assert.equal(dupBody.workflow.status, 'cancelled');
  assert.equal(dupBody.workflow.stateMachine.cancelledAt, cancelledAtFirst);
  assert.equal(dupBody.workflow.stateMachine.transitions.length, transitionsCountFirst);
  assert.equal(dupBody.workflow.lastError, 'Stopped mid-execution by user');

  // 3) Cancelled workflow MUST NOT return to running via POST /resume or direct execution (fixes F-07!)
  const resumeCancelledRes = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${activeWf.id}/resume`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(resumeCancelledRes.status, 409);

  await assert.rejects(
    () => resumeEngineeringWorkflowAsync(projectId, activeWf.id),
    WorkflowStateConflictError
  );

  await assert.rejects(
    () => executePersistedStateMachineAsync({ projectId, workflowId: activeWf.id, defaultHandler: async () => ({ ok: true, summary: 'nope' }) }),
    WorkflowStateConflictError
  );

  // 4) Cancel while idle (`planned`) works cleanly
  const idleWf = await createEngineeringWorkflowAsync({ projectId, prompt: 'Refactor backend services' });
  const idleCancel = await cancelEngineeringWorkflowAsync(projectId, idleWf.id, 'Idle cancel');
  assert.equal(idleCancel?.status, 'cancelled');
  assert.equal(await cancelEngineeringWorkflowAsync(projectId, 'wf_nonexistent'), null);
});

test('3.1 Pause/resume, crash recovery, checkpoint restore hook, evidence re-verification on resume, and terminal cancel rejection', async () => {
  const wf = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Implement RBAC authentication middleware and SQLite schema migration',
    checkpointVersionId: 'ver_baseline_1',
  });

  const makeRealHandler = (executedLog: string[]) => async ({
    state,
    role,
    snapshot,
  }: {
    state: (typeof ENGINEERING_WORKFLOW_STATES)[number];
    role: Parameters<typeof executeWorkflowToolWithEvidenceAsync>[0]['role'];
    snapshot: { workflowId: string };
  }) => {
    executedLog.push(state);
    if (STATE_SPECS[state].requiresToolEvidence) {
      const toolName =
        state === 'SECURITY_REVIEW'
          ? 'check_migrations'
          : state === 'TOOL_EXECUTION'
            ? 'validate_project'
            : 'list_files';
      const ev = await executeWorkflowToolWithEvidenceAsync({
        projectId,
        workflowId: snapshot.workflowId,
        state,
        role,
        toolName,
      });
      return { ok: ev.ok, summary: `Verified ${state} via ${toolName}`, evidence: ev.evidence };
    }
    return { ok: true, summary: `Executed ${state}` };
  };

  // 1) Pause after IMPLEMENTATION
  const executedStates: string[] = [];
  const pausedWf = await executePersistedStateMachineAsync({
    projectId,
    workflowId: wf.id,
    stopAfterState: 'IMPLEMENTATION',
    onCheckpoint: async (st) => `cp_${st}`,
    defaultHandler: makeRealHandler(executedStates),
  });
  assert.equal(pausedWf.status, 'paused');
  assert.equal(pausedWf.stateMachine?.currentState, 'TOOL_EXECUTION');
  assert.equal(pausedWf.stateMachine?.stateRecords.IMPLEMENTATION.checkpointVersionId, 'cp_IMPLEMENTATION');

  // 2) Simulate server crash mid-TOOL_EXECUTION directly in DB (state left `running`, no active worker lease)
  const crashedSnap = structuredClone(pausedWf.stateMachine!);
  crashedSnap.status = 'running';
  crashedSnap.currentState = 'TOOL_EXECUTION';
  crashedSnap.stateRecords.TOOL_EXECUTION.status = 'running';
  crashedSnap.stateRecords.TOOL_EXECUTION.startedAt = new Date().toISOString();
  await updateWorkflowStateAsync({
    workflowId: wf.id,
    projectId,
    status: 'running',
    stateMachine: crashedSnap,
  });

  // Resume after simulated crash via HTTP POST /resume
  const resumeRes = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wf.id}/resume`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(resumeRes.status, 200);
  const resumedJson = (await resumeRes.json()) as {
    workflow: {
      stateMachine: {
        currentState: string;
        resumedCount: number;
        stateRecords: Record<string, { status: string; recoveredFromCrash?: boolean }>;
        transitions: Array<{ from: string | null; to: string; reason: string }>;
      };
    };
  };
  assert.equal(resumedJson.workflow.stateMachine.currentState, 'TOOL_EXECUTION');
  assert.equal(resumedJson.workflow.stateMachine.stateRecords.TOOL_EXECUTION.status, 'pending');
  assert.equal(resumedJson.workflow.stateMachine.stateRecords.TOOL_EXECUTION.recoveredFromCrash, true);
  const lastTr = resumedJson.workflow.stateMachine.transitions[resumedJson.workflow.stateMachine.transitions.length - 1];
  assert.match(lastTr.reason, /Recovered crash-interrupted running state TOOL_EXECUTION/);

  // Execute resumed workflow and verify crash-recovery checkpoint restore hook fires & completed states are NOT re-run!
  const restoredCheckpoints: Array<{ state: string; cp: string }> = [];
  let sawCrashFlagInHandler = false;
  const completedWf = await executePersistedStateMachineAsync({
    projectId,
    workflowId: wf.id,
    onCrashRecoveryRestore: async (st, cpId) => {
      restoredCheckpoints.push({ state: st, cp: cpId });
    },
    handlers: {
      TOOL_EXECUTION: async (ctx) => {
        sawCrashFlagInHandler = ctx.recoveredFromCrash;
        return await makeRealHandler(executedStates)(ctx);
      },
    },
    defaultHandler: makeRealHandler(executedStates),
  });
  assert.equal(completedWf.status, 'completed');
  assert.equal(completedWf.stateMachine?.currentState, 'RESULT_REPORTING');
  assert.equal(sawCrashFlagInHandler, true);
  assert.equal(restoredCheckpoints.length, 1);
  assert.equal(restoredCheckpoints[0].state, 'TOOL_EXECUTION');
  assert.equal(new Set(executedStates).size, executedStates.length, 'Resumed workflow must NEVER re-run completed states');

  // 3) Completed workflow MUST reject both POST /cancel and POST /resume with 409 Conflict (fixes F-07 & F-11!)
  const cancelCompleted = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wf.id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ reason: 'Too late' }),
  });
  assert.equal(cancelCompleted.status, 409);

  const resumeCompleted = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wf.id}/resume`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(resumeCompleted.status, 409);

  // 4) prepareStateMachineResume fixes `from` transition audit bug (F-06) & catches tampered unverified completed state (F-12)
  const tampered = createWorkflowStateMachineSnapshot({
    workflowId: 'wf_tamper',
    prompt: 'Fix typo in heading label',
    hasTests: false,
    hasBuildScript: false,
  });
  tampered.status = 'paused';
  tampered.stateRecords.REQUEST_RECEIVED.status = 'completed';
  tampered.stateRecords.REQUEST_UNDERSTANDING.status = 'completed';
  tampered.stateRecords.PROJECT_INSPECTION.status = 'completed';
  tampered.stateRecords.CONTEXT_RETRIEVAL.status = 'completed';
  tampered.stateRecords.IMPLEMENTATION.status = 'completed';
  // Tamper: mark TOOL_EXECUTION completed WITHOUT valid attested evidence, and move currentState to RESULT_REPORTING
  tampered.stateRecords.TOOL_EXECUTION.status = 'completed';
  tampered.currentState = 'RESULT_REPORTING';

  prepareStateMachineResume(tampered);
  assert.equal(tampered.currentState, 'TOOL_EXECUTION', 'Resume must rewind to unverified completed state');
  assert.equal(tampered.stateRecords.TOOL_EXECUTION.status, 'pending');
  const resumeTr = tampered.transitions[tampered.transitions.length - 1];
  assert.equal(resumeTr.from, 'RESULT_REPORTING', 'Resume transition `from` must record previous currentState, not overwritten `to`');
  assert.equal(resumeTr.to, 'TOOL_EXECUTION');
});

test('3.1 Concurrency and atomicity: dual workers and simultaneous CAS transitions reject conflicts cleanly without lost updates', async () => {
  // 1) Two workers invoking executePersistedStateMachineAsync simultaneously -> exactly 1 wins, 1 gets WorkflowConcurrencyError
  const wf = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Fix typo in hero title on src/components/Hero.tsx',
  });
  const executions: string[] = [];
  const runWorker = (workerName: string) =>
    executePersistedStateMachineAsync({
      projectId,
      workflowId: wf.id,
      defaultHandler: async ({ state, role, snapshot }) => {
        executions.push(`${workerName}:${state}`);
        await new Promise((r) => setTimeout(r, 15));
        if (STATE_SPECS[state].requiresToolEvidence) {
          const ev = await executeWorkflowToolWithEvidenceAsync({
            projectId,
            workflowId: snapshot.workflowId,
            state,
            role,
            toolName: 'validate_project',
          });
          return { ok: ev.ok, summary: `${state} verified`, evidence: ev.evidence };
        }
        return { ok: true, summary: `${state} ok` };
      },
    });

  const [r1, r2] = await Promise.allSettled([runWorker('W1'), runWorker('W2')]);
  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
  assert.equal(fulfilled.length, 1, 'Exactly one worker must execute the workflow');
  assert.equal(rejected.length, 1, 'Concurrent second worker must be rejected');
  assert.ok(rejected[0].reason instanceof WorkflowConcurrencyError);
  // Ensure every executed state belonged to the winning worker only (zero duplicate execution)
  const workersUsed = new Set(executions.map((e) => e.split(':')[0]));
  assert.equal(workersUsed.size, 1);

  // 2) Two simultaneous DB CAS updates using the same `expectedRevision` -> exactly 1 commits, 1 gets WorkflowConcurrencyError (zero lost update!)
  const wfCas = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Add invoices table in schema.sql',
  });
  const initialRev = wfCas.revision;

  const [u1, u2] = await Promise.allSettled([
    updateWorkflowStateAsync({
      workflowId: wfCas.id,
      projectId,
      stage: 'IMPLEMENTATION',
      status: 'running',
      expectedRevision: initialRev,
    }),
    updateWorkflowStateAsync({
      workflowId: wfCas.id,
      projectId,
      stage: 'BUILD',
      status: 'paused',
      expectedRevision: initialRev,
    }),
  ]);
  const uFulfilled = [u1, u2].filter((r) => r.status === 'fulfilled');
  const uRejected = [u1, u2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
  assert.equal(uFulfilled.length, 1, 'Exactly one concurrent CAS transition must commit');
  assert.equal(uRejected.length, 1, 'Stale concurrent CAS transition must fail');
  assert.ok(uRejected[0].reason instanceof WorkflowConcurrencyError);

  const afterCas = await getEngineeringWorkflowAsync(projectId, wfCas.id);
  assert.equal(afterCas?.revision, initialRev + 1);
});

test('3.1 Legacy workflows without stateMachine remain backward-compatible and ALL new workflow endpoints enforce auth & tenant isolation', async () => {
  // 1) Insert a true legacy workflow row (`metrics_json = '{}'`, no `__stateMachine`, no `__revision`)
  const legacyId = 'wf_legacy_compat_1';
  await asyncDb.run(
    `INSERT INTO project_workflows (id, project_id, objective, stage, status, prd_json, architecture_json, metrics_json)
     VALUES (?, ?, ?, 'TASK_DECOMPOSITION', 'planned', '{}', '{}', '{}')`,
    legacyId,
    projectId,
    'Fix typo in hero title on src/components/Hero.tsx'
  );

  // GET /:workflowId works cleanly for legacy workflow
  const legacyGet = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${legacyId}`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(legacyGet.status, 200);
  const legacyJson = (await legacyGet.json()) as { workflow: { id: string; revision: number; stateMachine?: unknown } };
  assert.equal(legacyJson.workflow.id, legacyId);
  assert.equal(legacyJson.workflow.revision, 1);
  assert.equal(legacyJson.workflow.stateMachine, undefined);

  // Execute legacy workflow via state machine -> hydrates real project evidence (fixes F-16!)
  const ranLegacy = await executePersistedStateMachineAsync({
    projectId,
    workflowId: legacyId,
    defaultHandler: async ({ state, role, snapshot }) => {
      if (STATE_SPECS[state].requiresToolEvidence) {
        const ev = await executeWorkflowToolWithEvidenceAsync({
          projectId,
          workflowId: snapshot.workflowId,
          state,
          role,
          toolName: 'validate_project',
        });
        return { ok: ev.ok, summary: `${state} ok`, evidence: ev.evidence };
      }
      return { ok: true, summary: `${state} ok` };
    },
  });
  assert.equal(ranLegacy.status, 'completed');
  assert.equal(ranLegacy.stateMachine?.classification.kind, 'simple_text');
  assert.equal(ranLegacy.stateMachine?.classification.projectEvidence?.hasBuildScript, true);

  // Legacy row can also be cancelled cleanly without stateMachine
  const legacyId2 = 'wf_legacy_compat_2';
  await asyncDb.run(
    `INSERT INTO project_workflows (id, project_id, objective, stage, status, prd_json, architecture_json, metrics_json)
     VALUES (?, ?, ?, 'IMPLEMENTATION', 'paused', '{}', '{}', '{}')`,
    legacyId2,
    projectId,
    'Legacy paused workflow'
  );
  const legacyCancel = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${legacyId2}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ reason: 'Cancel legacy row' }),
  });
  assert.equal(legacyCancel.status, 200);

  // 2) Full auth (401) & cross-tenant isolation (404) across GET, POST /cancel, and POST /resume!
  const isoWf = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Build billing dashboard module',
  });

  // Unauthenticated -> 401 on ALL workflow endpoints
  assert.equal((await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${isoWf.id}`)).status, 401);
  assert.equal(
    (
      await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${isoWf.id}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'unauth' }),
      })
    ).status,
    401
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${isoWf.id}/resume`, {
        method: 'POST',
      })
    ).status,
    401
  );

  // Cross-tenant user (otherToken) -> 404 on ALL workflow endpoints & workflow remains untouched!
  const otherGet = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${isoWf.id}`, {
    headers: { Authorization: `Bearer ${otherToken}` },
  });
  assert.equal(otherGet.status, 404);

  const otherCancel = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${isoWf.id}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherToken}` },
    body: JSON.stringify({ reason: 'cross-tenant attack' }),
  });
  assert.equal(otherCancel.status, 404);

  const otherResume = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${isoWf.id}/resume`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${otherToken}` },
  });
  assert.equal(otherResume.status, 404);

  // Confirm workflow state was NOT altered by cross-tenant attacks
  const intact = await getEngineeringWorkflowAsync(projectId, isoWf.id);
  assert.equal(intact?.status, 'planned');
});

test('P1 Workflow Correctness: unified lease, real AbortSignal cancel on executeEngineeringWorkflowAsync, no-completed-after-cancel, rollback guard, and structured verification', async () => {
  const {
    executeEngineeringWorkflowAsync,
    rollbackEngineeringWorkflowAsync,
    evaluateTaskVerification,
    hasActiveWorkflowExecution,
    WorkflowConcurrencyError,
  } = await import('./workflowEngine');

  // 1) Create workflow via real HTTP POST /workflows (captures baseline checkpointVersionId)
  const createRes = await fetch(`${baseUrl}/api/projects/${projectId}/workflows`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ prompt: 'Build multi-file REST API with auth middleware, SQLite migrations, and automated tests' }),
  });
  assert.equal(createRes.status, 201);
  const createdJson = (await createRes.json()) as { workflow: { id: string; checkpointVersionId: string | null } };
  const wfId = createdJson.workflow.id;
  assert.ok(wfId);
  assert.ok(createdJson.workflow.checkpointVersionId);

  let taskEntered!: () => void;
  const enteredPromise = new Promise<void>((r) => {
    taskEntered = r;
  });
  let observedAbortSignal = false;
  let releaseLateTask!: () => void;
  const lateGate = new Promise<void>((r) => {
    releaseLateTask = r;
  });

  // Start active DAG execution with parallel tasks
  const execPromise = executeEngineeringWorkflowAsync({
    projectId,
    workflowId: wfId,
    maxParallel: 3,
    taskExecutor: async ({ task, signal }) => {
      taskEntered();
      signal.addEventListener(
        'abort',
        () => {
          observedAbortSignal = true;
        },
        { once: true }
      );
      await lateGate;
      // Deliberately simulate a buggy/late worker returning ok:true AFTER cancellation!
      return {
        ok: true,
        summary: `Late finish for ${task.title}`,
      };
    },
  });

  await enteredPromise;
  assert.equal(hasActiveWorkflowExecution(projectId, wfId), true, 'executeEngineeringWorkflowAsync MUST register in activeWorkflowExecutions');

  // 2) Concurrent duplicate execution on same workflow MUST fail with WorkflowConcurrencyError (409)
  await assert.rejects(
    () =>
      executeEngineeringWorkflowAsync({
        projectId,
        workflowId: wfId,
        taskExecutor: async () => ({ ok: true, summary: 'duplicate' }),
      }),
    WorkflowConcurrencyError
  );

  // 3) Rollback during active execution MUST fail with HTTP 409 WORKFLOW_ACTIVE_EXECUTION (both API and engine!)
  const activeRollbackHttp = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wfId}/rollback`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(activeRollbackHttp.status, 409);
  const activeRollbackBody = (await activeRollbackHttp.json()) as { code?: string };
  assert.equal(activeRollbackBody.code, 'WORKFLOW_ACTIVE_EXECUTION');

  await assert.rejects(
    () =>
      rollbackEngineeringWorkflowAsync({
        projectId,
        workflowId: wfId,
        hydrateSnapshot: async () => ({}),
        restoreSnapshot: async () => {},
      }),
    WorkflowStateConflictError
  );

  // 4) Real HTTP POST /cancel MUST immediately abort active taskExecutor signal AND mark running+pending tasks cancelled!
  const cancelRes = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wfId}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ reason: 'User aborted DAG run' }),
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(observedAbortSignal, true, 'POST /cancel MUST immediately abort active executeEngineeringWorkflowAsync signal');

  // Release the late worker AFTER cancellation and verify NO task is ever marked completed!
  releaseLateTask();
  const settled = await execPromise;
  assert.equal(settled.status, 'cancelled', 'Settled workflow MUST remain cancelled');
  assert.equal(hasActiveWorkflowExecution(projectId, wfId), false, 'Execution lease MUST be released on settle');
  assert.equal(
    settled.tasks.some((t) => t.status === 'completed'),
    false,
    'No cancelled/late task may EVER be marked completed after cancellation'
  );
  assert.equal(
    settled.tasks.some((t) => t.status === 'pending' || t.status === 'running'),
    false,
    'All running and pending tasks MUST transition to cancelled'
  );

  // 5) Resuming a cancelled workflow MUST fail 409
  const resumeAfterCancel = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wfId}/resume`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(resumeAfterCancel.status, 409);

  // 6) Rollback AFTER cancellation succeeds cleanly (200) and marks workflow rolled_back
  const rollbackAfterCancel = await fetch(`${baseUrl}/api/projects/${projectId}/workflows/${wfId}/rollback`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(rollbackAfterCancel.status, 200);
  const rbBody = (await rollbackAfterCancel.json()) as { ok: boolean; workflow: { status: string }; checkpointVersionId: string };
  assert.equal(rbBody.ok, true);
  assert.equal(rbBody.workflow.status, 'rolled_back');
  assert.equal(rbBody.checkpointVersionId, createdJson.workflow.checkpointVersionId);

  // 7) Structured task verification rejects silent no-op code tasks and accepts verified tasks
  const wfVerify = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Implement backend API endpoint and unit tests',
  });
  const codeTask = wfVerify.tasks.find((t) => t.stage === 'IMPLEMENTATION') || wfVerify.tasks[0];
  assert.ok(codeTask);

  const noopEval = evaluateTaskVerification(
    codeTask,
    {
      ok: true,
      summary: 'Claimed done without edits or checks',
      verification: {
        changedFiles: [],
        build: { executed: false, passed: false },
        tests: { executed: false, passed: false },
        acceptanceCriteria: [],
        verificationEvidence: [],
        failureReasons: [],
      },
    },
    true
  );
  assert.equal(noopEval.ok, false, 'Structured verification MUST reject code task with zero edits and zero verification');
  assert.ok(noopEval.failureReasons.length > 0);

  const unverifiedEditEval = evaluateTaskVerification(
    codeTask,
    {
      ok: true,
      summary: 'Edited file without verification',
      verification: {
        changedFiles: ['server/index.mjs'],
        build: { executed: false, passed: false },
        tests: { executed: false, passed: false },
        acceptanceCriteria: [],
        verificationEvidence: [],
        failureReasons: [],
      },
    },
    true
  );
  assert.equal(unverifiedEditEval.ok, false, 'Structured verification MUST reject mutated code task with zero verification evidence');

  const verifiedEval = evaluateTaskVerification(
    codeTask,
    {
      ok: true,
      summary: 'Implemented and verified',
      buildRan: true,
      buildOk: true,
      verification: {
        changedFiles: ['server/index.mjs'],
        build: { executed: true, passed: true },
        tests: { executed: true, passed: true },
        acceptanceCriteria: [{ criterion: 'API responds 200', met: true, evidence: 'run_tests:success' }],
        verificationEvidence: ['build_project:success', 'run_tests:success'],
        failureReasons: [],
      },
    },
    true
  );
  assert.equal(verifiedEval.ok, true);

  // Docs-only task does NOT force build execution
  const docsTask = { ...codeTask, stage: 'IMPLEMENTATION' as const, ownedFiles: ['docs/GUIDE.md'] };
  const docsEval = evaluateTaskVerification(
    docsTask,
    {
      ok: true,
      summary: 'Updated docs',
      verification: {
        changedFiles: ['docs/GUIDE.md'],
        build: { executed: false, passed: false },
        tests: { executed: false, passed: false },
        acceptanceCriteria: [],
        verificationEvidence: [],
        failureReasons: [],
      },
    },
    true
  );
  assert.equal(docsEval.ok, true, 'Docs-only task should not require build execution');
});

test('P1 Role Authorization & Cancellation End-to-End inside runAgentTurn', async () => {
  const { runAgentTurn } = await import('./orchestrator');
  const { asyncDb } = await import('../db');

  // 1) Backend roleContext blocks unauthorized write_file inside runAgentTurn even when model emits write_file tool call!
  let modelStep = 0;
  const toolOutcomes: Array<{ tool?: string; status?: string; result?: string }> = [];
  const roleBlockAdapter = {
    id: 'openai' as const,
    capabilities() {
      return { toolCalling: 'yes' as const, vision: 'no' as const, maxContext: 128_000, maxOutput: 8192 };
    },
    async testConnection() {
      return { ok: true, message: 'ok' };
    },
    async listModels() {
      return [];
    },
    async *chatStream() {
      modelStep += 1;
      if (modelStep === 1) {
        yield {
          type: 'tool_call' as const,
          id: 'tc_role_forbidden_1',
          name: 'write_file',
          arguments: { path: 'server/unauthorized.ts', content: 'export const hacked = true;' },
        };
      } else {
        yield { type: 'text' as const, delta: 'Role policy blocked write_file as expected.' };
      }
      yield { type: 'done' as const, usage: { inputTokens: 10, outputTokens: 10 } };
    },
  };

  await runAgentTurn({
    projectId,
    prompt: 'Review security of the project',
    mode: 'build',
    adapterConfig: {
      providerKeyId: 'key_test_role',
      provider: 'openai',
      label: 'Test OpenAI Role',
      tierDeclared: 'paid',
      apiKey: 'sk-test-role-1234567890',
    },
    modelId: 'gpt-4o-mini',
    maxSteps: 3,
    forceEmptySkills: true,
    roleContext: {
      role: 'security_engineer',
      state: 'SECURITY_REVIEW',
      ownedFiles: [],
      enforceOwnedFiles: false,
    },
    adapterOverride: roleBlockAdapter as unknown as Parameters<typeof runAgentTurn>[0]['adapterOverride'],
    emit: (event, payload) => {
      if (event === 'tool_event' && payload && typeof payload === 'object') {
        toolOutcomes.push({ ...(payload as { tool?: string; status?: string; result?: string }) });
      }
    },
  });

  const forbiddenWriteRow = await asyncDb.get<{ path: string }>(
    'SELECT path FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'server/unauthorized.ts'
  );
  assert.equal(forbiddenWriteRow, undefined, 'security_engineer roleContext MUST block write_file in backend executeTool');
  assert.ok(
    toolOutcomes.some((e) => e.tool === 'write_file' && e.status === 'error'),
    `Expected write_file tool_event to record error status when blocked by roleContext (got ${JSON.stringify(toolOutcomes)})`
  );

  // 2) External AbortSignal immediately aborts active model stream inside runAgentTurn
  const turnAbort = new AbortController();
  let streamSawAbort = false;
  const slowStreamAdapter = {
    id: 'openai' as const,
    capabilities() {
      return { toolCalling: 'yes' as const, vision: 'no' as const, maxContext: 128_000, maxOutput: 8192 };
    },
    async testConnection() {
      return { ok: true, message: 'ok' };
    },
    async listModels() {
      return [];
    },
    async *chatStream(req: { signal?: AbortSignal }) {
      await new Promise<void>((_resolve, reject) => {
        if (req.signal?.aborted) {
          streamSawAbort = true;
          reject(new Error('Aborted'));
          return;
        }
        req.signal?.addEventListener(
          'abort',
          () => {
            streamSawAbort = true;
            reject(new Error('Aborted by workflow cancel'));
          },
          { once: true }
        );
        // Trigger abort after stream starts
        setTimeout(() => turnAbort.abort(new Error('Workflow cancelled mid-stream')), 25);
      });
      yield { type: 'done' as const };
    },
  };

  await runAgentTurn({
    projectId,
    prompt: 'Long running generation',
    mode: 'build',
    adapterConfig: {
      providerKeyId: 'key_test_abort',
      provider: 'openai',
      label: 'Test OpenAI Abort',
      tierDeclared: 'paid',
      apiKey: 'sk-test-abort-1234567890',
    },
    modelId: 'gpt-4o-mini',
    maxSteps: 3,
    forceEmptySkills: true,
    signal: turnAbort.signal,
    adapterOverride: slowStreamAdapter as unknown as Parameters<typeof runAgentTurn>[0]['adapterOverride'],
    emit: () => {},
  });
  assert.equal(streamSawAbort, true, 'External AbortSignal MUST propagate directly to active model stream inside runAgentTurn');
});

test('Group 3 regression: selfHealing infra short-circuit & verifier throw rollback, state-machine reclassification, and lease-loss fencing', async () => {
  const { classifyFailureCategory, executeSelfHealingCycle } = await import('./selfHealing');
  const { executeEngineeringWorkflowAsync } = await import('./workflowEngine');

  // 1) Scoped npm package is NOT classified as lint, whereas ESLint plugin rules are
  assert.notEqual(classifyFailureCategory('Cannot resolve declaration for @types/node export'), 'lint');
  assert.equal(classifyFailureCategory('error @typescript-eslint/no-unused-vars in App.tsx'), 'lint');

  // 2) Infrastructure failure short-circuits before applyMinimalFix
  let fixCalled = false;
  const infraRes = await executeSelfHealingCycle({
    projectId,
    errorOutput: 'SANDBOX_IMAGE_PULL_FAILED: dial tcp 127.0.0.1:2375: ECONNREFUSED',
    captureSnapshot: async () => ({ 'index.html': '<h1>ok</h1>' }),
    restoreSnapshot: async () => {},
    applyMinimalFix: async () => {
      fixCalled = true;
      return { applied: true, rootCause: 'x', fixSummary: 'y' };
    },
    runTargetedVerification: async () => ({ ok: true, output: '' }),
    runRegressionVerification: async () => ({ ok: true, output: '' }),
  });
  assert.equal(fixCalled, false);
  assert.equal(infraRes.healed, false);
  assert.equal(infraRes.diagnosis.category, 'infrastructure');

  // 3) Throwing verifier restores preFixSnapshot
  let restoredSnap: Record<string, string> | null = null;
  const throwVerifyRes = await executeSelfHealingCycle({
    projectId,
    errorOutput: 'ReferenceError: foo is not defined at src/app.ts:1',
    captureSnapshot: async () => ({ 'src/app.ts': 'const original = 1;' }),
    restoreSnapshot: async (snap) => {
      restoredSnap = snap;
    },
    applyMinimalFix: async () => ({ applied: true, rootCause: 'missing import', fixSummary: 'added foo' }),
    runTargetedVerification: async () => {
      throw new Error('Test runner crashed unexpectedly');
    },
    runRegressionVerification: async () => ({ ok: true, output: '' }),
  });
  assert.equal(throwVerifyRes.rolledBack, true);
  assert.deepEqual(restoredSnap, { 'src/app.ts': 'const original = 1;' });

  // 4) State machine reclassification during active execution must not crash or fail transition
  const reclassSnap = createWorkflowStateMachineSnapshot({
    workflowId: 'wf_reclass_reg',
    prompt: 'Update CSS button color',
    targetFiles: ['src/styles.css'],
    projectFiles: ['index.html', 'src/styles.css'],
  });
  let promotedOnce = false;
  const settledSnap = await runWorkflowStateMachineAsync({
    snapshot: reclassSnap,
    defaultHandler: async ({ state, role }) => {
      if (state === 'PROJECT_INSPECTION' && !promotedOnce) {
        promotedOnce = true;
        reclassifyWorkflowSnapshot(reclassSnap, {
          prompt: 'Update CSS button color and add auth check',
          discoveredTargetFiles: ['src/auth.ts', 'server/db/schema.sql'],
          projectFiles: ['index.html', 'src/styles.css', 'src/auth.ts', 'server/db/schema.sql'],
        });
      }
      const verified = await executeVerifiedToolForWorkflowStateAsync({
        workflowId: reclassSnap.workflowId,
        state,
        executedByRole: role,
        toolName: 'validate_project',
        runTool: async () => ({ ok: true, exitCode: 0, output: `Verified ${state}` }),
      });
      return {
        ok: true,
        summary: `Done ${state}`,
        evidence: verified.evidence,
      };
    },
  });
  assert.equal(settledSnap.status, 'completed');
  assert.ok(settledSnap.classification.activeStates.includes('SECURITY_REVIEW'));

  // 5) Lease loss aborts worker without reverting task to pending or overwriting workflow status to paused
  const prevTtl = process.env.CARMEN_WORKFLOW_LEASE_TTL_MS;
  process.env.CARMEN_WORKFLOW_LEASE_TTL_MS = '1000';
  const wf = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Build small module with API route and tests',
    targetFiles: ['index.html'],
  });
  let reclaimed = false;
  try {
    const outWf = await executeEngineeringWorkflowAsync({
      projectId,
      workflowId: wf.id,
      maxParallel: 1,
      taskExecutor: async ({ signal }) => {
        if (!reclaimed) {
          reclaimed = true;
          await asyncDb.run(
            'UPDATE workflow_execution_leases SET lease_id = ? WHERE workflow_id = ?',
            'other_worker_lease',
            wf.id
          );
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { ok: false, summary: '', error: 'lease lost' };
      },
    });
    assert.notEqual(outWf.status, 'paused', 'Evicted lease worker must NOT force workflow to paused');
    assert.notEqual(outWf.status, 'cancelled', 'Evicted lease worker must NOT mark workflow cancelled');
    assert.equal(outWf.tasks.some((t) => t.status === 'running'), true, 'Evicted worker must not clobber task status');
  } finally {
    await asyncDb.run('DELETE FROM workflow_execution_leases WHERE workflow_id = ?', wf.id).catch(() => {});
    if (prevTtl === undefined) delete process.env.CARMEN_WORKFLOW_LEASE_TTL_MS;
    else process.env.CARMEN_WORKFLOW_LEASE_TTL_MS = prevTtl;
  }
});

