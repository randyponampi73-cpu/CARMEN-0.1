import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupPostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-p32-roles-test-'));
const pgEnv = await setupPostgresTestEnv('roles');
process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_DISABLE_AUTO_START = '1';
process.env.CARMEN_MASTER_KEY = 'p32-roles-test-master-key-1234567890';

const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
const { isKnownAgentTool } = await import('./toolRegistry');
const {
  authorizeRoleToolCall,
  createRoleHandoffPacket,
  ENGINEERING_ROLES,
  formatRoleHandoffForPrompt,
  getAllowedToolsForRoleInState,
  getToolDefinitionsForRoleInState,
  listEngineeringRoles,
  resolveRoleForWorkflowState,
  validateRoleHandoffPacket,
} = await import('./roles');
const { executeTool } = await import('./orchestrator');
const { createWorkflowStateMachineSnapshot, runWorkflowStateMachineAsync, STATE_SPECS } = await import(
  './workflowStateMachine'
);
const { createEngineeringWorkflowAsync, executePersistedStateMachineAsync, executeWorkflowToolWithEvidenceAsync } =
  await import('./workflowEngine');

let projectId = '';

test.before(async () => {
  await initDatabaseAsync();
  const userId = 'usr_p32_roles';
  projectId = 'prj_p32_roles';
  await asyncDb.run(
    `INSERT INTO users (id, email, password_hash, name) VALUES (?, ?, ?, ?)`,
    userId,
    'roles@carmen.test',
    'hash',
    'Roles Tester'
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    projectId,
    userId,
    'Roles Test Project',
    'web',
    'Node 22 + TS',
    '',
    '{}'
  );
  await asyncDb.run(
    `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
    'pf_index',
    projectId,
    'index.html',
    '<!doctype html><html><body><h1>Roles App</h1></body></html>',
    'h1'
  );
  await asyncDb.run(
    `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
    'pf_schema',
    projectId,
    'schema.sql',
    'CREATE TABLE IF NOT EXISTS app_users (id TEXT PRIMARY KEY, email TEXT NOT NULL);',
    'h2'
  );
});

test.after(async () => {
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

test('3.2 Role catalog integrity: all allowed/denied tools are canonical, disjoint, and JSON-safe', () => {
  const roles = listEngineeringRoles();
  assert.equal(roles.length, 12);

  for (const spec of roles) {
    assert.ok(spec.allowedTools.length > 0, `${spec.role} must declare allowedTools`);
    for (const tool of spec.allowedTools) {
      assert.equal(isKnownAgentTool(tool), true, `${spec.role} allowedTool "${tool}" must be registered`);
      assert.equal(
        spec.deniedTools.includes(tool),
        false,
        `${spec.role} tool "${tool}" cannot be in both allowedTools and deniedTools`
      );
    }
    for (const denied of spec.deniedTools) {
      assert.equal(isKnownAgentTool(denied), true, `${spec.role} deniedTool "${denied}" must be registered`);
    }
  }

  // Ensure JSON serialization preserves string patterns (no `{}` RegExp artifacts)
  const serialized = JSON.stringify(roles);
  assert.equal(serialized.includes('{}'), false, 'Role specs must serialize cleanly without empty RegExp objects');
  assert.equal(ENGINEERING_ROLES.product_architect.canMutateFiles, false);
  assert.equal(ENGINEERING_ROLES.research_engineer.canMutateFiles, false);
  assert.equal(ENGINEERING_ROLES.code_reviewer.canMutateFiles, false);
  assert.equal(ENGINEERING_ROLES.performance_engineer.canMutateFiles, true);
  assert.equal(ENGINEERING_ROLES.integration_engineer.canMutateFiles, true);

  // Verify independent read-only enforcement on code_reviewer and research_engineer
  assert.equal(
    authorizeRoleToolCall({ role: 'code_reviewer', toolName: 'write_file', state: 'REGRESSION_REVIEW', args: { path: 'src/App.tsx' } }).allowed,
    false
  );
  assert.equal(
    authorizeRoleToolCall({ role: 'code_reviewer', toolName: 'workspace_diff', state: 'REGRESSION_REVIEW' }).allowed,
    true
  );
  assert.equal(
    authorizeRoleToolCall({ role: 'research_engineer', toolName: 'edit_file', state: 'CONTEXT_RETRIEVAL', args: { path: 'server.ts' } }).allowed,
    false
  );
  assert.equal(
    authorizeRoleToolCall({ role: 'research_engineer', toolName: 'web_search', state: 'CONTEXT_RETRIEVAL' }).allowed,
    true
  );
});

test('3.2 Fail-closed role authorization enforces tool allowlists, read-only states, domain path guardrails, and ownedFiles scope', () => {
  // 1) Product Architect is strictly non-mutating
  assert.equal(
    authorizeRoleToolCall({ role: 'product_architect', toolName: 'query_code_index', state: 'ENGINEERING_PLANNING' }).allowed,
    true
  );
  assert.equal(
    authorizeRoleToolCall({ role: 'product_architect', toolName: 'update_project_memory', state: 'ENGINEERING_PLANNING' }).allowed,
    true
  );
  const archWrite = authorizeRoleToolCall({
    role: 'product_architect',
    toolName: 'write_file',
    args: { path: 'server/index.ts', content: 'x' },
    state: 'ENGINEERING_PLANNING',
  });
  assert.equal(archWrite.allowed, false);
  if (!archWrite.allowed) assert.equal(archWrite.code, 'TOOL_EXPLICITLY_DENIED');

  // 2) QA Engineer can write test files in TOOL_EXECUTION, NOT production code, and NOT any file in TEST_VERIFICATION
  assert.equal(
    authorizeRoleToolCall({
      role: 'qa_engineer',
      toolName: 'write_file',
      args: { path: 'tests/orders.test.ts', content: 'test()' },
      state: 'TOOL_EXECUTION',
    }).allowed,
    true
  );
  const qaProdWrite = authorizeRoleToolCall({
    role: 'qa_engineer',
    toolName: 'edit_file',
    args: { path: 'server/auth.ts', search: 'a', replace: 'b' },
    state: 'TOOL_EXECUTION',
  });
  assert.equal(qaProdWrite.allowed, false);
  if (!qaProdWrite.allowed) assert.equal(qaProdWrite.code, 'PATH_RESTRICTED_FOR_ROLE');

  const qaVerifyMutate = authorizeRoleToolCall({
    role: 'qa_engineer',
    toolName: 'write_file',
    args: { path: 'tests/orders.test.ts', content: 'test()' },
    state: 'TEST_VERIFICATION',
  });
  assert.equal(qaVerifyMutate.allowed, false);
  if (!qaVerifyMutate.allowed) assert.equal(qaVerifyMutate.code, 'MUTATION_FORBIDDEN_IN_STATE');

  // 3) Security Engineer during SECURITY_REVIEW is strictly read-only + audit tools
  assert.equal(
    authorizeRoleToolCall({ role: 'security_engineer', toolName: 'check_migrations', state: 'SECURITY_REVIEW' }).allowed,
    true
  );
  const secReviewEdit = authorizeRoleToolCall({
    role: 'security_engineer',
    toolName: 'edit_file',
    args: { path: 'server/auth.ts', search: 'a', replace: 'b' },
    state: 'SECURITY_REVIEW',
  });
  assert.equal(secReviewEdit.allowed, false);
  if (!secReviewEdit.allowed) assert.equal(secReviewEdit.code, 'MUTATION_FORBIDDEN_IN_STATE');

  // 4) Frontend Engineer cannot mutate DB schemas, migrations, Dockerfile, or .env
  assert.equal(
    authorizeRoleToolCall({
      role: 'frontend_engineer',
      toolName: 'edit_file',
      args: { path: 'src/components/Hero.tsx', search: 'a', replace: 'b' },
      state: 'TOOL_EXECUTION',
    }).allowed,
    true
  );
  const feSchemaWrite = authorizeRoleToolCall({
    role: 'frontend_engineer',
    toolName: 'write_file',
    args: { path: 'schema.sql', content: 'DROP TABLE users;' },
    state: 'TOOL_EXECUTION',
  });
  assert.equal(feSchemaWrite.allowed, false);
  if (!feSchemaWrite.allowed) assert.equal(feSchemaWrite.code, 'PATH_RESTRICTED_FOR_ROLE');

  // 5) Database Engineer cannot mutate Dockerfile or UI components
  const dbDockerWrite = authorizeRoleToolCall({
    role: 'database_engineer',
    toolName: 'write_file',
    args: { path: 'Dockerfile', content: 'FROM node:22' },
    state: 'TOOL_EXECUTION',
  });
  assert.equal(dbDockerWrite.allowed, false);
  if (!dbDockerWrite.allowed) assert.equal(dbDockerWrite.code, 'PATH_RESTRICTED_FOR_ROLE');

  // 6) Strict ownedFiles task scoping
  const outsideOwned = authorizeRoleToolCall({
    role: 'backend_engineer',
    toolName: 'write_file',
    args: { path: 'server/unrelated.ts', content: 'x' },
    state: 'TOOL_EXECUTION',
    ownedFiles: ['server/billing.ts'],
    enforceOwnedFiles: true,
  });
  assert.equal(outsideOwned.allowed, false);
  if (!outsideOwned.allowed) assert.equal(outsideOwned.code, 'PATH_OUTSIDE_OWNED_FILES');

  const insideOwned = authorizeRoleToolCall({
    role: 'backend_engineer',
    toolName: 'write_file',
    args: { path: 'server/billing.ts', content: 'x' },
    state: 'TOOL_EXECUTION',
    ownedFiles: ['server/billing.ts'],
    enforceOwnedFiles: true,
  });
  assert.equal(insideOwned.allowed, true);

  // 7) Tool definitions exposed to LLM in read-only states contain ZERO file-mutating tools
  const secTools = getAllowedToolsForRoleInState('security_engineer', 'SECURITY_REVIEW');
  assert.equal(secTools.includes('write_file'), false);
  assert.equal(secTools.includes('edit_file'), false);
  assert.equal(secTools.includes('check_migrations'), true);
  const secDefs = getToolDefinitionsForRoleInState('security_engineer', 'SECURITY_REVIEW');
  assert.equal(secDefs.length, secTools.length);
});

test('3.2 State-to-role resolution maps planning, domain implementation, recovery debugger, verification, and reporting deterministically', () => {
  assert.equal(resolveRoleForWorkflowState('ENGINEERING_PLANNING'), 'product_architect');
  assert.equal(resolveRoleForWorkflowState('PLAN_VALIDATION'), 'product_architect');
  assert.equal(resolveRoleForWorkflowState('BUILD_VERIFICATION'), 'devops_engineer');
  assert.equal(resolveRoleForWorkflowState('TEST_VERIFICATION'), 'qa_engineer');
  assert.equal(resolveRoleForWorkflowState('SECURITY_REVIEW'), 'security_engineer');
  assert.equal(resolveRoleForWorkflowState('REGRESSION_REVIEW'), 'qa_engineer');
  assert.equal(resolveRoleForWorkflowState('RESULT_REPORTING'), 'product_architect');

  assert.equal(
    resolveRoleForWorkflowState('IMPLEMENTATION', {
      kind: 'database_change',
      touchesDatabase: true,
      touchesAuthOrSecurity: false,
      touchesDependencies: false,
      touchesDeployment: false,
    }),
    'database_engineer'
  );
  assert.equal(
    resolveRoleForWorkflowState('IMPLEMENTATION', {
      kind: 'auth_security',
      touchesDatabase: false,
      touchesAuthOrSecurity: true,
      touchesDependencies: false,
      touchesDeployment: false,
    }),
    'security_engineer'
  );
  assert.equal(
    resolveRoleForWorkflowState('IMPLEMENTATION', {
      kind: 'simple_text',
      touchesDatabase: false,
      touchesAuthOrSecurity: false,
      touchesDependencies: false,
      touchesDeployment: false,
    }),
    'frontend_engineer'
  );
  // Any recovery cycle routes IMPLEMENTATION/TOOL_EXECUTION to `debugger`
  assert.equal(
    resolveRoleForWorkflowState(
      'IMPLEMENTATION',
      {
        kind: 'database_change',
        touchesDatabase: true,
        touchesAuthOrSecurity: false,
        touchesDependencies: false,
        touchesDeployment: false,
      },
      1
    ),
    'debugger'
  );
});

test('3.2 Runtime enforcement in executeTool and executeWorkflowToolWithEvidenceAsync blocks unauthorized writes with zero DB mutation and zero verified evidence', async () => {
  // 1) Product Architect blocked from writing file via executeTool -> zero DB mutation
  const blockedArch = await executeTool(
    projectId,
    'write_file',
    { path: 'server/unauthorized.ts', content: 'export const bad = true;' },
    [],
    undefined,
    { role: 'product_architect', state: 'ENGINEERING_PLANNING' }
  );
  assert.equal(blockedArch.ok, false);
  assert.equal(blockedArch.mutated, false);
  assert.equal(blockedArch.errorClass, 'permission');
  assert.match(blockedArch.result, /\[ROLE_DENIED:TOOL_EXPLICITLY_DENIED\]/);

  const rowCheck = await asyncDb.get<{ path: string }>(
    'SELECT path FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'server/unauthorized.ts'
  );
  assert.equal(rowCheck, undefined, 'Denied tool call must NEVER mutate project_files in DB');

  // 2) QA Engineer blocked on production code, allowed on test file
  const blockedQaProd = await executeTool(
    projectId,
    'write_file',
    { path: 'server/prod.ts', content: 'export const x = 1;' },
    [],
    undefined,
    { role: 'qa_engineer', state: 'TOOL_EXECUTION' }
  );
  assert.equal(blockedQaProd.ok, false);
  assert.equal(blockedQaProd.errorClass, 'permission');
  assert.match(blockedQaProd.result, /\[ROLE_DENIED:PATH_RESTRICTED_FOR_ROLE\]/);

  const allowedQaTest = await executeTool(
    projectId,
    'write_file',
    { path: 'tests/health.test.ts', content: 'import assert from "node:assert/strict"; assert.ok(true);' },
    [],
    undefined,
    { role: 'qa_engineer', state: 'TOOL_EXECUTION' }
  );
  assert.equal(allowedQaTest.ok, true);
  assert.equal(allowedQaTest.mutated, true);

  // 3) executeWorkflowToolWithEvidenceAsync enforces role guard: denied write produces ZERO attestation, allowed audit produces verified evidence
  const deniedSecWrite = await executeWorkflowToolWithEvidenceAsync({
    projectId,
    workflowId: 'wf_role_ev_1',
    state: 'SECURITY_REVIEW',
    role: 'security_engineer',
    toolName: 'write_file',
    args: { path: 'server/auth.ts', content: 'hacked' },
  });
  assert.equal(deniedSecWrite.ok, false);
  assert.equal(deniedSecWrite.evidence.verifiedByTool, false);
  assert.equal(deniedSecWrite.evidence.attestation, '');
  assert.match(deniedSecWrite.rawOutput, /\[ROLE_DENIED:MUTATION_FORBIDDEN_IN_STATE\]/);

  const allowedSecAudit = await executeWorkflowToolWithEvidenceAsync({
    projectId,
    workflowId: 'wf_role_ev_1',
    state: 'SECURITY_REVIEW',
    role: 'security_engineer',
    toolName: 'check_migrations',
  });
  assert.equal(allowedSecAudit.ok, true);
  assert.equal(allowedSecAudit.evidence.verifiedByTool, true);
  assert.match(allowedSecAudit.evidence.attestation, /^[a-f0-9]{64}$/);
});

test('3.2 Workflow state machine tracks assignedRole per state, escalates recovery loops to debugger, and persists validated secret-scrubbed RoleHandoffPackets', async () => {
  const secretValue = 'sk-handoff-secret-9876543210';
  const handoffPacket = createRoleHandoffPacket({
    workflowId: 'wf_ho_unit',
    fromRole: 'product_architect',
    toRole: 'backend_engineer',
    fromState: 'PLAN_VALIDATION',
    toState: 'IMPLEMENTATION',
    summary: `Implement API without exposing ${secretValue}`,
    ownedFiles: ['server/orders.ts'],
    constraints: ['Use parameterized SQL'],
    activeSecrets: [secretValue],
  });
  assert.equal(validateRoleHandoffPacket(handoffPacket).valid, true);
  assert.equal(handoffPacket.summary.includes(secretValue), false);
  const formatted = formatRoleHandoffForPrompt(handoffPacket);
  assert.match(formatted, /Product Architect \(PLAN_VALIDATION\) -> Backend Engineer \(IMPLEMENTATION\)/);

  // End-to-end persisted multi-role state machine with 1 failure recovery escalation (qa_engineer -> debugger)
  const wf = await createEngineeringWorkflowAsync({
    projectId,
    prompt: 'Implement RBAC authentication middleware and SQLite schema migration',
    activeSecrets: [secretValue],
  });

  const observedRolesByState: Array<{ state: string; role: string; recoveryCycle: number; hasIncomingHandoff: boolean }> = [];
  let testAttempt = 0;

  const finished = await executePersistedStateMachineAsync({
    projectId,
    workflowId: wf.id,
    activeSecrets: [secretValue],
    handlers: {
      TEST_VERIFICATION: async ({ state, role, recoveryCycle, incomingHandoff, snapshot }) => {
        observedRolesByState.push({ state, role, recoveryCycle, hasIncomingHandoff: Boolean(incomingHandoff) });
        testAttempt += 1;
        if (testAttempt === 1) {
          return {
            ok: false,
            summary: `RBAC test failed with ${secretValue}`,
            error: `Expected 403 got 200 (token ${secretValue})`,
          };
        }
        const ev = await executeWorkflowToolWithEvidenceAsync({
          projectId,
          workflowId: snapshot.workflowId,
          state,
          role,
          toolName: 'validate_project',
        });
        return { ok: ev.ok, summary: 'All tests passed after debugger fix', evidence: ev.evidence };
      },
    },
    defaultHandler: async ({ state, role, allowedTools, recoveryCycle, incomingHandoff, snapshot }) => {
      observedRolesByState.push({ state, role, recoveryCycle, hasIncomingHandoff: Boolean(incomingHandoff) });
      assert.ok(allowedTools.length > 0, `Role ${role} in ${state} must have allowedTools`);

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
        return { ok: ev.ok, summary: `${role} verified ${state}`, evidence: ev.evidence };
      }
      return {
        ok: true,
        summary: `${role} completed ${state}`,
        handoff: state === 'PLAN_VALIDATION' ? { ownedFiles: ['server/auth.ts'], constraints: ['No hardcoded secrets'] } : undefined,
      };
    },
  });

  assert.equal(finished.status, 'completed');
  assert.equal(finished.stateMachine?.stateRecords.PLAN_VALIDATION.assignedRole, 'product_architect');
  assert.equal(finished.stateMachine?.stateRecords.BUILD_VERIFICATION.assignedRole, 'devops_engineer');
  assert.equal(finished.stateMachine?.stateRecords.TEST_VERIFICATION.assignedRole, 'qa_engineer');
  assert.equal(finished.stateMachine?.stateRecords.SECURITY_REVIEW.assignedRole, 'security_engineer');
  assert.equal(finished.stateMachine?.stateRecords.RESULT_REPORTING.assignedRole, 'product_architect');

  // Verify recovery cycle switched IMPLEMENTATION & TOOL_EXECUTION to `debugger`
  assert.ok(
    observedRolesByState.some((r) => r.state === 'IMPLEMENTATION' && r.recoveryCycle === 0 && r.role === 'backend_engineer'),
    'Initial enterprise_fullstack IMPLEMENTATION should be assigned to backend_engineer'
  );
  assert.ok(
    observedRolesByState.some((r) => r.state === 'IMPLEMENTATION' && r.recoveryCycle === 1 && r.role === 'debugger'),
    'Recovery cycle IMPLEMENTATION MUST escalate to debugger role'
  );

  // Verify structured handoffs were persisted & scrubbed
  const handoffs = finished.stateMachine?.roleHandoffs ?? [];
  assert.ok(handoffs.length >= 4, 'Multi-role workflow must persist structured role handoffs');
  assert.ok(
    handoffs.some((h) => h.fromRole === 'qa_engineer' && h.toRole === 'debugger' && h.toState === 'IMPLEMENTATION'),
    'Failed verification must record qa_engineer -> debugger escalation handoff'
  );
  assert.equal(JSON.stringify(handoffs).includes(secretValue), false, 'Persisted roleHandoffs must scrub secrets');

  // Sanity check standalone runWorkflowStateMachineAsync works cleanly with roles too
  const quick = await runWorkflowStateMachineAsync({
    snapshot: createWorkflowStateMachineSnapshot({
      workflowId: 'wf_quick_role',
      prompt: 'Fix typo in hero label',
      hasTests: false,
      hasBuildScript: false,
    }),
    defaultHandler: async ({ state, role, snapshot }) => {
      if (STATE_SPECS[state].requiresToolEvidence) {
        const ev = await executeWorkflowToolWithEvidenceAsync({
          projectId,
          workflowId: snapshot.workflowId,
          state,
          role,
          toolName: 'validate_project',
        });
        return { ok: ev.ok, summary: 'ok', evidence: ev.evidence };
      }
      return { ok: true, summary: 'ok' };
    },
  });
  assert.equal(quick.status, 'completed');
  assert.equal(quick.stateRecords.IMPLEMENTATION.assignedRole, 'frontend_engineer');
});

test('3.2 Review hardening (R-01..R-07): blocks run_command in verification states, enforces missing-path fail-closed, tool-call budget, default role guard, targetFiles routing, and HMAC role attestation', async () => {
  const { verifyStateEvidence } = await import('./workflowStateMachine');

  // R-01: `run_command` MUST be blocked in BUILD_VERIFICATION, TEST_VERIFICATION, REGRESSION_REVIEW, and SECURITY_REVIEW
  const devopsBuildShell = authorizeRoleToolCall({
    role: 'devops_engineer',
    toolName: 'run_command',
    args: { cmd: 'echo mutate' },
    state: 'BUILD_VERIFICATION',
  });
  assert.equal(devopsBuildShell.allowed, false);
  if (!devopsBuildShell.allowed) assert.equal(devopsBuildShell.code, 'MUTATION_FORBIDDEN_IN_STATE');
  assert.equal(
    getAllowedToolsForRoleInState('devops_engineer', 'BUILD_VERIFICATION').includes('run_command'),
    false,
    'BUILD_VERIFICATION schema exposed to LLM must NOT include run_command'
  );

  // R-02: Missing/empty `path` on path-mutating tool with runtime args MUST fail closed when path policy/ownedFiles is active
  const missingPathQa = authorizeRoleToolCall({
    role: 'qa_engineer',
    toolName: 'write_file',
    args: {},
    state: 'TOOL_EXECUTION',
  });
  assert.equal(missingPathQa.allowed, false);
  if (!missingPathQa.allowed) assert.equal(missingPathQa.code, 'PATH_RESTRICTED_FOR_ROLE');

  const missingPathOwned = authorizeRoleToolCall({
    role: 'backend_engineer',
    toolName: 'edit_file',
    args: { path: '' },
    state: 'TOOL_EXECUTION',
    ownedFiles: ['server/orders.ts'],
    enforceOwnedFiles: true,
  });
  assert.equal(missingPathOwned.allowed, false);
  if (!missingPathOwned.allowed) assert.equal(missingPathOwned.code, 'PATH_RESTRICTED_FOR_ROLE');

  // R-03: `maxToolCallsPerState` budget enforcement
  const overBudget = authorizeRoleToolCall({
    role: 'product_architect',
    toolName: 'read_file',
    args: { path: 'index.html' },
    state: 'ENGINEERING_PLANNING',
    currentStateToolCalls: ENGINEERING_ROLES.product_architect.maxToolCallsPerState,
  });
  assert.equal(overBudget.allowed, false);
  if (!overBudget.allowed) assert.equal(overBudget.code, 'TOOL_CALL_BUDGET_EXCEEDED');

  const budgetDeniedExec = await executeWorkflowToolWithEvidenceAsync({
    projectId,
    workflowId: 'wf_budget_1',
    state: 'SECURITY_REVIEW',
    role: 'security_engineer',
    toolName: 'check_migrations',
    currentStateToolCalls: ENGINEERING_ROLES.security_engineer.maxToolCallsPerState,
  });
  assert.equal(budgetDeniedExec.ok, false);
  assert.match(budgetDeniedExec.rawOutput, /\[ROLE_DENIED:TOOL_CALL_BUDGET_EXCEEDED\]/);

  // R-04: executeWorkflowToolWithEvidenceAsync enforces state+role fail-closed EVEN when caller omits `role`
  const omittedRoleBlocked = await executeWorkflowToolWithEvidenceAsync({
    projectId,
    workflowId: 'wf_default_role_1',
    state: 'BUILD_VERIFICATION',
    toolName: 'write_file',
    args: { path: 'src/hack.ts', content: 'x' },
  });
  assert.equal(omittedRoleBlocked.ok, false);
  assert.equal(omittedRoleBlocked.evidence.verifiedByTool, false);
  assert.equal(omittedRoleBlocked.evidence.executedByRole, 'devops_engineer');
  assert.match(omittedRoleBlocked.rawOutput, /\[ROLE_DENIED:MUTATION_FORBIDDEN_IN_STATE\]/);

  // R-06: Frontend-only standard_feature routes IMPLEMENTATION/TOOL_EXECUTION to `frontend_engineer` via classification.targetFiles
  const feFeatureSnap = createWorkflowStateMachineSnapshot({
    workflowId: 'wf_fe_routing',
    prompt: 'Add interactive filter drawer component on src/components/FilterDrawer.tsx',
    targetFiles: ['src/components/FilterDrawer.tsx'],
    hasTests: false,
    hasBuildScript: false,
  });
  assert.equal(feFeatureSnap.classification.kind, 'standard_feature');
  const ranFe = await runWorkflowStateMachineAsync({
    snapshot: feFeatureSnap,
    defaultHandler: async ({ state, role, snapshot }) => {
      if (STATE_SPECS[state].requiresToolEvidence) {
        const ev = await executeWorkflowToolWithEvidenceAsync({
          projectId,
          workflowId: snapshot.workflowId,
          state,
          role,
          toolName: 'validate_project',
        });
        return { ok: ev.ok, summary: `${role} ok`, evidence: ev.evidence };
      }
      return { ok: true, summary: `${role} ok` };
    },
  });
  assert.equal(ranFe.status, 'completed');
  assert.equal(ranFe.stateRecords.IMPLEMENTATION.assignedRole, 'frontend_engineer');
  assert.equal(ranFe.stateRecords.TOOL_EXECUTION.assignedRole, 'frontend_engineer');

  // R-07: Evidence HMAC binds `executedByRole` (tampering role breaks signature, wrong role rejected) + handoff rejects invalid state
  const secEv = await executeWorkflowToolWithEvidenceAsync({
    projectId,
    workflowId: 'wf_role_hmac',
    state: 'SECURITY_REVIEW',
    role: 'security_engineer',
    toolName: 'check_migrations',
  });
  assert.equal(secEv.ok, true);
  assert.equal(secEv.evidence.executedByRole, 'security_engineer');
  const wrongRoleVerify = verifyStateEvidence(secEv.evidence, {
    workflowId: 'wf_role_hmac',
    state: 'SECURITY_REVIEW',
    expectedRole: 'qa_engineer',
  });
  assert.equal(wrongRoleVerify.valid, false);
  if (!wrongRoleVerify.valid) assert.equal(wrongRoleVerify.code, 'EVIDENCE_ROLE_MISMATCH');

  const tamperedRoleVerify = verifyStateEvidence(
    { ...secEv.evidence, executedByRole: 'qa_engineer' },
    { workflowId: 'wf_role_hmac', state: 'SECURITY_REVIEW', expectedRole: 'qa_engineer' }
  );
  assert.equal(tamperedRoleVerify.valid, false);
  if (!tamperedRoleVerify.valid) assert.equal(tamperedRoleVerify.code, 'FAKE_OR_UNSIGNED_EVIDENCE');

  const badStateHandoff = validateRoleHandoffPacket({
    ...createRoleHandoffPacket({
      workflowId: 'wf_bad_ho',
      fromRole: 'product_architect',
      toRole: 'backend_engineer',
      fromState: 'PLAN_VALIDATION',
      toState: 'IMPLEMENTATION',
      summary: 'ok',
    }),
    toState: 'NON_EXISTENT_STATE' as never,
  });
  assert.equal(badStateHandoff.valid, false);
});

