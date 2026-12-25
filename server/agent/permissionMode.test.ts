import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import type { PermissionRequestEvent } from '../../src/types';
import type { ProviderAdapter, StreamEvent } from '../providers/types';
import { createApiIntegrationHarness } from '../testing/apiIntegrationHarness';
import {
  evaluateToolPermissionRequirement,
  getDefaultPermissionModeForSandbox,
  normalizeStoredPermissionMode,
  resolveEffectivePermissionMode,
} from './permissionPolicy';
import {
  cancelPendingApprovalsForProject,
  listPendingApprovalsForProject,
  requestToolApproval,
  resolveToolApproval,
} from './permissionGate';

test('Stage 5 unit: permissionPolicy defaults, overrides, and risk classification', () => {
  // Defaults differ per sandbox mode
  assert.equal(getDefaultPermissionModeForSandbox('normal'), 'ask');
  assert.equal(getDefaultPermissionModeForSandbox('container'), 'auto');
  assert.equal(getDefaultPermissionModeForSandbox('host'), 'auto');

  // Stored normalization & precedence
  assert.equal(normalizeStoredPermissionMode(null), null);
  assert.equal(normalizeStoredPermissionMode('default'), null);
  assert.equal(normalizeStoredPermissionMode('invalid'), null);
  assert.equal(normalizeStoredPermissionMode('ask'), 'ask');
  assert.equal(normalizeStoredPermissionMode('auto'), 'auto');

  assert.equal(resolveEffectivePermissionMode(null, 'normal'), 'ask');
  assert.equal(resolveEffectivePermissionMode(null, 'container'), 'auto');
  assert.equal(resolveEffectivePermissionMode(null, 'host'), 'auto');
  assert.equal(resolveEffectivePermissionMode('auto', 'normal'), 'auto');
  assert.equal(resolveEffectivePermissionMode('ask', 'container'), 'ask');
  assert.equal(resolveEffectivePermissionMode('ask', 'host'), 'ask');

  // Normal mode + 'ask': safe commands do not require approval
  for (const safeCmd of ['ls -la', 'pwd', 'cat index.html', 'node -v', 'npm test', 'npm run build']) {
    const res = evaluateToolPermissionRequirement({
      toolName: 'run_command',
      args: { cmd: safeCmd },
      effectiveMode: 'ask',
      sandboxMode: 'normal',
    });
    assert.equal(res.requiresApproval, false, `Expected safe command "${safeCmd}" not to require approval`);
  }

  // Normal mode + 'ask': risky commands/tools require approval with expected categories
  const riskyCases: Array<{ tool: string; args: Record<string, unknown>; expected: string }> = [
    { tool: 'delete_file', args: { path: 'src/old.ts' }, expected: 'delete' },
    { tool: 'install_dependencies', args: { packages: 'lodash' }, expected: 'network' },
    { tool: 'web_fetch', args: { url: 'https://example.com' }, expected: 'network' },
    { tool: 'web_search', args: { query: 'vite docs' }, expected: 'network' },
    { tool: 'run_command', args: { cmd: 'rm -rf src/tmp' }, expected: 'delete' },
    { tool: 'run_command', args: { cmd: 'cat ../secret.txt' }, expected: 'outside_project' },
    { tool: 'run_command', args: { cmd: 'curl https://example.com' }, expected: 'network' },
    { tool: 'run_command', args: { cmd: 'git push origin main' }, expected: 'git_push' },
    { tool: 'run_command', args: { cmd: 'npm install express' }, expected: 'network' },
  ];
  for (const c of riskyCases) {
    const res = evaluateToolPermissionRequirement({
      toolName: c.tool,
      args: c.args,
      effectiveMode: 'ask',
      sandboxMode: 'normal',
    });
    assert.equal(res.requiresApproval, true, `Expected ${c.tool}(${JSON.stringify(c.args)}) to require approval`);
    assert.ok(
      res.riskCategories.includes(c.expected as never),
      `Expected category ${c.expected} in ${JSON.stringify(res.riskCategories)}`
    );
  }

  // Free container & host mode + manual 'ask': ALL run_command require approval
  for (const freeMode of ['container', 'host'] as const) {
    for (const cmd of ['echo halo', 'ls', 'node script.js']) {
      const res = evaluateToolPermissionRequirement({
        toolName: 'run_command',
        args: { cmd },
        effectiveMode: 'ask',
        sandboxMode: freeMode,
      });
      assert.equal(res.requiresApproval, true, `Expected ${freeMode} manual ask to prompt for "${cmd}"`);
      assert.ok(res.riskCategories.includes('free_sandbox_command'));
    }
  }

  // 'auto' mode allows normal work commands without interruption
  const autoDel = evaluateToolPermissionRequirement({
    toolName: 'delete_file',
    args: { path: 'src/old.ts' },
    effectiveMode: 'auto',
    sandboxMode: 'normal',
  });
  assert.equal(autoDel.requiresApproval, false);
  const autoCmd = evaluateToolPermissionRequirement({
    toolName: 'run_command',
    args: { cmd: 'rm -rf dist && curl https://example.com' },
    effectiveMode: 'auto',
    sandboxMode: 'container',
  });
  assert.equal(autoCmd.requiresApproval, false);
});

test('Stage 5 unit: permissionGate enforces ownership, single-use, timeout, and cancel', async () => {
  let created: PermissionRequestEvent | null = null;
  const pending = requestToolApproval({
    projectId: 'prj_gate_a',
    userId: 'usr_a',
    tool: 'delete_file',
    target: 'foo.txt',
    reason: 'hapus',
    riskCategories: ['delete'],
    sandboxMode: 'normal',
    timeoutMs: 5_000,
    onCreated: (ev) => {
      created = ev;
    },
  });
  assert.ok(created);
  const ev = created as PermissionRequestEvent;
  assert.equal(listPendingApprovalsForProject('prj_gate_a', 'usr_a').length, 1);
  assert.equal(listPendingApprovalsForProject('prj_gate_a', 'usr_b').length, 0);

  // Wrong user & wrong project rejected
  const wrongUser = resolveToolApproval({
    approvalId: ev.approvalId,
    projectId: 'prj_gate_a',
    userId: 'usr_b',
    decision: 'allow',
  });
  assert.equal(wrongUser.ok, false);
  assert.equal(wrongUser.code, 'APPROVAL_FORBIDDEN');

  const wrongProj = resolveToolApproval({
    approvalId: ev.approvalId,
    projectId: 'prj_gate_b',
    userId: 'usr_a',
    decision: 'allow',
  });
  assert.equal(wrongProj.ok, false);
  assert.equal(wrongProj.code, 'APPROVAL_FORBIDDEN');

  // Correct owner resolves once
  const ok = resolveToolApproval({
    approvalId: ev.approvalId,
    projectId: 'prj_gate_a',
    userId: 'usr_a',
    decision: 'allow',
  });
  assert.equal(ok.ok, true);
  assert.equal((await pending).decision, 'allow');

  // Replay fails
  const replay = resolveToolApproval({
    approvalId: ev.approvalId,
    projectId: 'prj_gate_a',
    userId: 'usr_a',
    decision: 'allow',
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'APPROVAL_NOT_FOUND');

  // Timeout works
  const timedOut = await requestToolApproval({
    projectId: 'prj_gate_t',
    userId: 'usr_a',
    tool: 'run_command',
    target: 'rm a',
    reason: 'hapus',
    riskCategories: ['delete'],
    sandboxMode: 'normal',
    timeoutMs: 80,
  });
  assert.equal(timedOut.decision, 'timeout');

  // Project cancellation works
  const toCancel = requestToolApproval({
    projectId: 'prj_gate_c',
    userId: 'usr_a',
    tool: 'run_command',
    target: 'rm b',
    reason: 'hapus',
    riskCategories: ['delete'],
    sandboxMode: 'normal',
    timeoutMs: 5_000,
  });
  assert.equal(cancelPendingApprovalsForProject('prj_gate_c'), 1);
  assert.equal((await toCancel).decision, 'cancelled');
});

test('Stage 5 integration: server-verified approval flow, free-mode manual ask, and mandatory confirmation exceptions', async () => {
  const prevFree = process.env.CARMEN_SANDBOX_FREE;
  const prevAck = process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED;
  delete process.env.CARMEN_SANDBOX_FREE;
  delete process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED;

  const harness = await createApiIntegrationHarness('permission_mode_stage5');
  try {
    await harness.start();
    const { asyncDb } = await import('../db');
    const { hashPassword } = await import('../security');
    const { runAgentTurn } = await import('./orchestrator');
    const { resolveEffectiveFreeSandboxStatusAsync } = await import('../runtime/freeContainer');

    // Create two users and a project owned by user 1
    await asyncDb.run(
      `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active) VALUES (?, ?, ?, ?, ?, 'user', TRUE)`,
      'usr_perm_1',
      'perm1@example.com',
      'perm1@example.com',
      hashPassword('pass-perm-123'),
      'Perm User 1'
    );
    await asyncDb.run(
      `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active) VALUES (?, ?, ?, ?, ?, 'user', TRUE)`,
      'usr_perm_2',
      'perm2@example.com',
      'perm2@example.com',
      hashPassword('pass-perm-456'),
      'Perm User 2'
    );
    await asyncDb.run(
      `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, 'web', 'vanilla', '', '{}')`,
      'prj_perm_1',
      'usr_perm_1',
      'Perm Proj 1'
    );
    const nowIso = new Date().toISOString();
    await asyncDb.run(
      `INSERT INTO project_files (id, project_id, path, content, hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      `pf_${crypto.randomUUID()}`,
      'prj_perm_1',
      'victim.txt',
      'keep me safe',
      'hash_victim',
      nowIso
    );

    const login1 = await harness.apiJson('/api/auth/login', {
      method: 'POST',
      body: { email: 'perm1@example.com', password: 'pass-perm-123' },
    });
    assert.equal(login1.status, 200);
    const cookie1 = `carmen_session=${login1.cookieToken}`;

    const login2 = await harness.apiJson('/api/auth/login', {
      method: 'POST',
      body: { email: 'perm2@example.com', password: 'pass-perm-456' },
    });
    assert.equal(login2.status, 200);
    const cookie2 = `carmen_session=${login2.cookieToken}`;

    // 1. Default in normal mode is 'ask'
    const wsRes = await harness.apiJson('/api/projects/prj_perm_1/workspace', { cookie: cookie1 });
    assert.equal(wsRes.status, 200);
    const proj = wsRes.json.project as { permissionMode?: unknown; effectivePermissionMode?: string };
    assert.equal(proj.permissionMode, null);
    assert.equal(proj.effectivePermissionMode, 'ask');

    const listRes = await harness.apiJson('/api/projects', { cookie: cookie1 });
    assert.equal(listRes.status, 200);
    const firstProj = (listRes.json.projects as Array<{ effectivePermissionMode?: string }>)[0];
    assert.equal(firstProj.effectivePermissionMode, 'ask');

    const makeSingleToolAdapter = (toolName: string, args: Record<string, unknown>): ProviderAdapter => {
      let step = 0;
      return {
        id: 'openai',
        capabilities: () => ({ toolCalling: 'yes', vision: 'no', maxContext: 128_000, maxOutput: 32_768 }),
        async testConnection() {
          return { ok: true, message: 'ok' };
        },
        async listModels() {
          return [];
        },
        async *chatStream(): AsyncIterable<StreamEvent> {
          step += 1;
          if (step === 1) {
            yield {
              type: 'tool_call',
              id: `tc_${crypto.randomUUID().slice(0, 8)}`,
              name: toolName,
              arguments: args,
            };
            yield { type: 'done' };
            return;
          }
          yield { type: 'text_delta', text: 'Selesai.' };
          yield { type: 'done' };
        },
      };
    };

    const dummyConfig = {
      providerKeyId: 'test_key',
      provider: 'openai' as const,
      label: 'Test',
      apiKey: 'sk-test-dummy-123456',
      tierDeclared: 'free' as const,
    };

    // 2. Normal mode (default 'ask'): delete_file triggers approval; DENY blocks deletion & rejects wrong user + replay
    let capturedDenyReq: PermissionRequestEvent | null = null;
    let denyEventReady!: () => void;
    const denyReadyPromise = new Promise<void>((r) => {
      denyEventReady = r;
    });
    const denyTurn = runAgentTurn({
      projectId: 'prj_perm_1',
      userId: 'usr_perm_1',
      prompt: 'hapus victim.txt',
      mode: 'build',
      adapterConfig: dummyConfig,
      modelId: 'mock-model',
      adapterOverride: makeSingleToolAdapter('delete_file', { path: 'victim.txt' }),
      autoVerifyAfterMutation: false,
      emit: (event, payload) => {
        if (event === 'permission_request') {
          capturedDenyReq = payload as PermissionRequestEvent;
          denyEventReady();
        }
      },
    });
    await denyReadyPromise;
    assert.ok(capturedDenyReq);
    const denyReq = capturedDenyReq as PermissionRequestEvent;
    assert.equal(denyReq.tool, 'delete_file');
    assert.ok(denyReq.riskCategories.includes('delete'));

    // File must still exist while awaiting approval
    const beforeDeny = await asyncDb.get<{ path: string }>(
      'SELECT path FROM project_files WHERE project_id = ? AND path = ?',
      'prj_perm_1',
      'victim.txt'
    );
    assert.ok(beforeDeny, 'File must not be deleted before user approval');

    // Wrong user cannot approve via API
    const hijack = await harness.apiJson('/api/projects/prj_perm_1/chat/approval', {
      method: 'POST',
      cookie: cookie2,
      body: { approvalId: denyReq.approvalId, decision: 'allow' },
    });
    assert.ok(hijack.status === 403 || hijack.status === 404, `Expected 403/404 for wrong user, got ${hijack.status}`);

    // Owner denies via API
    const denyRes = await harness.apiJson('/api/projects/prj_perm_1/chat/approval', {
      method: 'POST',
      cookie: cookie1,
      body: { approvalId: denyReq.approvalId, decision: 'deny' },
    });
    assert.equal(denyRes.status, 200);
    await denyTurn;

    // Replay must fail (single-use)
    const replayRes = await harness.apiJson('/api/projects/prj_perm_1/chat/approval', {
      method: 'POST',
      cookie: cookie1,
      body: { approvalId: denyReq.approvalId, decision: 'allow' },
    });
    assert.equal(replayRes.status, 404);

    // File must still exist after DENY
    const afterDeny = await asyncDb.get<{ path: string }>(
      'SELECT path FROM project_files WHERE project_id = ? AND path = ?',
      'prj_perm_1',
      'victim.txt'
    );
    assert.ok(afterDeny, 'File must remain untouched after deny');

    // 3. Owner ALLOW lets delete_file execute
    let capturedAllowReq: PermissionRequestEvent | null = null;
    let allowEventReady!: () => void;
    const allowReadyPromise = new Promise<void>((r) => {
      allowEventReady = r;
    });
    const allowTurn = runAgentTurn({
      projectId: 'prj_perm_1',
      userId: 'usr_perm_1',
      prompt: 'hapus victim.txt lagi',
      mode: 'build',
      adapterConfig: dummyConfig,
      modelId: 'mock-model',
      adapterOverride: makeSingleToolAdapter('delete_file', { path: 'victim.txt' }),
      autoVerifyAfterMutation: false,
      emit: (event, payload) => {
        if (event === 'permission_request') {
          capturedAllowReq = payload as PermissionRequestEvent;
          allowEventReady();
        }
      },
    });
    await allowReadyPromise;
    assert.ok(capturedAllowReq);
    const allowReq = capturedAllowReq as PermissionRequestEvent;
    const allowApi = await harness.apiJson('/api/projects/prj_perm_1/chat/approval', {
      method: 'POST',
      cookie: cookie1,
      body: { approvalId: allowReq.approvalId, decision: 'allow' },
    });
    assert.equal(allowApi.status, 200);
    await allowTurn;

    const afterAllow = await asyncDb.get<{ path: string }>(
      'SELECT path FROM project_files WHERE project_id = ? AND path = ?',
      'prj_perm_1',
      'victim.txt'
    );
    assert.equal(afterAllow, undefined, 'File should be deleted after explicit allow');

    // 4. Mandatory confirmation exceptions even when permissionMode === 'auto'
    const patchAuto = await harness.apiJson('/api/projects/prj_perm_1', {
      method: 'PATCH',
      cookie: cookie1,
      body: { permissionMode: 'auto' },
    });
    assert.equal(patchAuto.status, 200);
    assert.equal(patchAuto.json.permissionMode, 'auto');
    assert.equal(patchAuto.json.effectivePermissionMode, 'auto');

    // Attempting Off -> On without confirmedNetworkEnable: true MUST be rejected by server
    const unconfirmedNet = await harness.apiJson('/api/projects/prj_perm_1', {
      method: 'PATCH',
      cookie: cookie1,
      body: { sandboxNetworkEnabled: true },
    });
    assert.equal(unconfirmedNet.status, 400);
    assert.equal(unconfirmedNet.json.code, 'NETWORK_ENABLE_CONFIRMATION_REQUIRED');

    const dbNetStillOff = await asyncDb.get<{ sandbox_network_enabled: unknown }>(
      'SELECT sandbox_network_enabled FROM projects WHERE id = ?',
      'prj_perm_1'
    );
    assert.equal(Boolean(dbNetStillOff?.sandbox_network_enabled), false);

    // Explicit confirmedNetworkEnable: true succeeds
    const confirmedNet = await harness.apiJson('/api/projects/prj_perm_1', {
      method: 'PATCH',
      cookie: cookie1,
      body: { sandboxNetworkEnabled: true, confirmedNetworkEnable: true },
    });
    assert.equal(confirmedNet.status, 200);
    assert.equal(confirmedNet.json.sandboxNetworkEnabled, true);

    // Turning network OFF requires no confirmation flag
    const disableNet = await harness.apiJson('/api/projects/prj_perm_1', {
      method: 'PATCH',
      cookie: cookie1,
      body: { sandboxNetworkEnabled: false },
    });
    assert.equal(disableNet.status, 200);
    assert.equal(disableNet.json.sandboxNetworkEnabled, false);

    // Enabling host mode without exact acknowledgment remains rejected regardless of project permission mode
    process.env.CARMEN_SANDBOX_FREE = 'host';
    delete process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED;
    const hostStatus = await resolveEffectiveFreeSandboxStatusAsync();
    assert.equal(hostStatus.active, false);
    assert.equal(hostStatus.mode, 'normal');
    delete process.env.CARMEN_SANDBOX_FREE;

    // 5. Free container mode: default is 'auto', manual 'ask' prompts even for benign echo
    process.env.CARMEN_SANDBOX_FREE = '1';
    const freeCheck = await resolveEffectiveFreeSandboxStatusAsync();
    if (freeCheck.active && freeCheck.mode === 'container') {
      await harness.apiJson('/api/projects/prj_perm_1', {
        method: 'PATCH',
        cookie: cookie1,
        body: { permissionMode: 'default' },
      });
      const freeWs = await harness.apiJson('/api/projects/prj_perm_1/workspace', { cookie: cookie1 });
      const freeProj = freeWs.json.project as { effectivePermissionMode?: string };
      assert.equal(freeProj.effectivePermissionMode, 'auto');

      // Benign echo runs without approval when default 'auto' is active
      let autoSawPrompt = false;
      await runAgentTurn({
        projectId: 'prj_perm_1',
        userId: 'usr_perm_1',
        prompt: 'jalankan echo auto',
        mode: 'build',
        adapterConfig: dummyConfig,
        modelId: 'mock-model',
        adapterOverride: makeSingleToolAdapter('run_command', { cmd: 'echo auto_ok' }),
        autoVerifyAfterMutation: false,
        emit: (event) => {
          if (event === 'permission_request') autoSawPrompt = true;
        },
      });
      assert.equal(autoSawPrompt, false, 'Free container default auto must not pause for benign echo');

      // Switch manually to 'ask' -> EVEN benign echo MUST prompt!
      const setAsk = await harness.apiJson('/api/projects/prj_perm_1', {
        method: 'PATCH',
        cookie: cookie1,
        body: { permissionMode: 'ask' },
      });
      assert.equal(setAsk.status, 200);
      assert.equal(setAsk.json.effectivePermissionMode, 'ask');

      let freeAskReq: PermissionRequestEvent | null = null;
      let freeAskReady!: () => void;
      const freeAskPromise = new Promise<void>((r) => {
        freeAskReady = r;
      });
      const freeAskTurn = runAgentTurn({
        projectId: 'prj_perm_1',
        userId: 'usr_perm_1',
        prompt: 'jalankan echo ask',
        mode: 'build',
        adapterConfig: dummyConfig,
        modelId: 'mock-model',
        adapterOverride: makeSingleToolAdapter('run_command', { cmd: 'echo ask_ok' }),
        autoVerifyAfterMutation: false,
        emit: (event, payload) => {
          if (event === 'permission_request') {
            freeAskReq = payload as PermissionRequestEvent;
            freeAskReady();
          }
        },
      });
      await freeAskPromise;
      assert.ok(freeAskReq);
      const reqObj = freeAskReq as PermissionRequestEvent;
      assert.ok(reqObj.riskCategories.includes('free_sandbox_command'));
      const approveFree = await harness.apiJson('/api/projects/prj_perm_1/chat/approval', {
        method: 'POST',
        cookie: cookie1,
        body: { approvalId: reqObj.approvalId, decision: 'allow' },
      });
      assert.equal(approveFree.status, 200);
      await freeAskTurn;

      const { freeContainerManager } = await import('../runtime/freeContainer');
      await freeContainerManager.stopAllContainersAsync();
    }
  } finally {
    if (prevFree === undefined) delete process.env.CARMEN_SANDBOX_FREE;
    else process.env.CARMEN_SANDBOX_FREE = prevFree;
    if (prevAck === undefined) delete process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED;
    else process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED = prevAck;
    await harness.stop();
  }
});
