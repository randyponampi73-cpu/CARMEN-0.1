import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiIntegrationHarness } from '../testing/apiIntegrationHarness';
import { buildAgentSystemPrompt } from '../agent/parser';
import { getAgentToolsForSandbox } from '../agent/toolRegistry';
import {
  DEMO_USER_EMAIL,
  DEMO_USER_ID,
  evaluateHostSandboxStaticConfig,
  formatHostUserCountRejection,
  HOST_SANDBOX_ACK_VALUE,
  HOST_SANDBOX_WARNING_BANNER,
  hostSandboxManager,
  redactHostAuditCommand,
} from './hostSandbox';
import { resolveEffectiveFreeSandboxStatusAsync } from './freeContainer';

async function clearNonDemoUsers(asyncDb: { run: (sql: string, ...params: unknown[]) => Promise<unknown> }) {
  await asyncDb.run('DELETE FROM users WHERE id <> ? AND lower(trim(email)) <> ?', DEMO_USER_ID, DEMO_USER_EMAIL);
}

async function seedDemoUser(asyncDb: { run: (sql: string, ...params: unknown[]) => Promise<unknown> }) {
  const { hashPassword } = await import('../security');
  await asyncDb.run(
    `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active, locale, theme)
     VALUES (?, ?, ?, ?, ?, 'user', TRUE, 'id', 'dark')
     ON CONFLICT (id) DO NOTHING`,
    DEMO_USER_ID,
    DEMO_USER_EMAIL,
    DEMO_USER_EMAIL,
    hashPassword('demo-secret-password-123'),
    'Demo User'
  );
}

test('Stage 4B static prerequisite validation & prompt/tool contracts', () => {
  // Missing confirmation
  const missingAck = evaluateHostSandboxStaticConfig({
    CARMEN_SANDBOX_FREE: 'host',
  });
  assert.equal(missingAck.requested, true);
  assert.equal(missingAck.eligible, false);
  assert.match(missingAck.reason || '', /yes-single-user-only/);

  // Wrong confirmation casing/value
  const wrongAck = evaluateHostSandboxStaticConfig({
    CARMEN_SANDBOX_FREE: 'host',
    CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED: 'YES-SINGLE-USER-ONLY',
  });
  assert.equal(wrongAck.requested, true);
  assert.equal(wrongAck.eligible, false);

  // Offline only rejects host mode
  const offline = evaluateHostSandboxStaticConfig({
    CARMEN_SANDBOX_FREE: 'host',
    CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED: HOST_SANDBOX_ACK_VALUE,
    CARMEN_SANDBOX_OFFLINE_ONLY: '1',
  });
  assert.equal(offline.requested, true);
  assert.equal(offline.eligible, false);
  assert.match(offline.reason || '', /OFFLINE_ONLY/i);

  // Demo enabled rejects host mode
  const demoOn = evaluateHostSandboxStaticConfig({
    CARMEN_SANDBOX_FREE: 'host',
    CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED: HOST_SANDBOX_ACK_VALUE,
    CARMEN_ENABLE_DEMO: '1',
  });
  assert.equal(demoOn.requested, true);
  assert.equal(demoOn.eligible, false);
  assert.match(demoOn.reason || '', /CARMEN_ENABLE_DEMO/i);

  // bash unavailable rejects host mode
  const noBash = evaluateHostSandboxStaticConfig(
    {
      CARMEN_SANDBOX_FREE: 'host',
      CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED: HOST_SANDBOX_ACK_VALUE,
    },
    false
  );
  assert.equal(noBash.requested, true);
  assert.equal(noBash.eligible, false);
  assert.match(noBash.reason || '', /bash/i);

  // All valid
  const ok = evaluateHostSandboxStaticConfig(
    {
      CARMEN_SANDBOX_FREE: 'host',
      CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED: HOST_SANDBOX_ACK_VALUE,
    },
    true
  );
  assert.equal(ok.requested, true);
  assert.equal(ok.eligible, true);
  assert.equal(ok.reason, null);

  // Secret redaction in audit command
  const redacted = redactHostAuditCommand(
    'OPENAI_API_KEY="sk-live-1234567890abcdef" TOKEN=mysecretval99 curl --password=topsecret https://example.com',
    ['my-project-secret-value']
  );
  assert.doesNotMatch(redacted, /sk-live-1234567890abcdef/);
  assert.doesNotMatch(redacted, /mysecretval99/);
  assert.doesNotMatch(redacted, /topsecret/);
  assert.match(redacted, /OPENAI_API_KEY=\[REDACTED\]/);
  assert.match(redacted, /TOKEN=\[REDACTED\]/);
  assert.match(redacted, /--password=\[REDACTED\]/);

  // Banner exact text
  assert.equal(
    HOST_SANDBOX_WARNING_BANNER,
    'PERINGATAN: Mode sandbox bebas (host) aktif. Agen AI punya akses PENUH ke sistem file dan proses di server ini, setara dengan akun yang menjalankan CARMEN. JANGAN gunakan untuk lebih dari satu pengguna.'
  );

  // Agent prompt & tool registry mention host mode
  const prompt = buildAgentSystemPrompt({
    projectName: 'HostDemo',
    projectType: 'web',
    stack: 'node',
    filePaths: ['package.json'],
    rules: '',
    lastError: null,
    mode: 'build',
    useStructuredFallback: false,
    sandboxMode: {
      freeContainer: false,
      freeHost: true,
      networkEnabled: true,
      offlineOnly: false,
    },
  });
  assert.match(prompt, /Mode sandbox bebas \(host\) AKTIF/i);
  const tools = getAgentToolsForSandbox({ freeHost: true });
  const runCmdTool = tools.find((t) => t.name === 'run_command');
  assert.ok(runCmdTool);
  assert.match(runCmdTool.description, /server host/i);
});

test('Stage 4B host mode user-count gate, execution, audit log, dynamic revocation & demo lock', async () => {
  const savedFree = process.env.CARMEN_SANDBOX_FREE;
  const savedAck = process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED;
  const savedDemo = process.env.CARMEN_ENABLE_DEMO;
  const savedOffline = process.env.CARMEN_SANDBOX_OFFLINE_ONLY;
  const savedAudit = process.env.CARMEN_SANDBOX_HOST_AUDIT_LOG;

  const tempAuditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-host-audit-'));
  const auditLogPath = path.join(tempAuditDir, 'host-audit.log');

  const harness = await createApiIntegrationHarness('host_sandbox');
  try {
    await harness.start();
    const { asyncDb, repositories } = await import('../db');
    const { hashPassword } = await import('../security');
    const { projectRuntime } = await import('./sandbox');

    // Configure clean host env vars
    delete process.env.CARMEN_ENABLE_DEMO;
    delete process.env.CARMEN_SANDBOX_OFFLINE_ONLY;
    process.env.CARMEN_SANDBOX_FREE = 'host';
    process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED = HOST_SANDBOX_ACK_VALUE;
    process.env.CARMEN_SANDBOX_HOST_AUDIT_LOG = auditLogPath;

    // 1. Demo account cannot login when demo is disabled
    await seedDemoUser(asyncDb);
    const demoLoginRes = await harness.apiJson('/api/auth/login', {
      method: 'POST',
      body: { email: DEMO_USER_EMAIL, password: 'demo-secret-password-123' },
    });
    assert.equal(demoLoginRes.status, 403);
    assert.equal(demoLoginRes.json.code, 'DEMO_LOGIN_DISABLED');

    // 2. Demo + 2 real users -> host mode REJECTED with exact message; server keeps running in normal sandbox
    await clearNonDemoUsers(asyncDb);
    await asyncDb.run(
      `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active) VALUES (?, ?, ?, ?, ?, 'user', TRUE)`,
      'usr_real_1',
      'user1@example.com',
      'user1@example.com',
      hashPassword('password-user-1'),
      'User One'
    );
    await asyncDb.run(
      `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active) VALUES (?, ?, ?, ?, ?, 'user', TRUE)`,
      'usr_real_2',
      'user2@example.com',
      'user2@example.com',
      hashPassword('password-user-2'),
      'User Two'
    );

    hostSandboxManager.resetForTest();
    const twoUserLogs: string[] = [];
    const gateTwoUsers = await hostSandboxManager.enforceHostModeUserGateAsync({
      trigger: 'startup',
      logger: (msg) => twoUserLogs.push(msg),
    });
    const expectedTwoUserMsg = formatHostUserCountRejection(2);
    assert.equal(expectedTwoUserMsg, 'CARMEN_SANDBOX_FREE=host ditolak: terdeteksi 2 akun pengguna di database. Mode ini hanya boleh aktif pada instalasi single-user.');
    assert.equal(gateTwoUsers.allowed, false);
    assert.equal(gateTwoUsers.reason, expectedTwoUserMsg);
    assert.ok(twoUserLogs.includes(expectedTwoUserMsg));

    const statusTwoUsers = await resolveEffectiveFreeSandboxStatusAsync();
    assert.equal(statusTwoUsers.active, false);
    assert.equal(statusTwoUsers.mode, 'normal');

    // Server health still returns ok
    const healthRes = await harness.apiJson('/api/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.ok, true);

    // 3. Missing/wrong confirmation var -> rejected even with 1 real user
    await clearNonDemoUsers(asyncDb);
    await asyncDb.run(
      `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active) VALUES (?, ?, ?, ?, ?, 'user', TRUE)`,
      'usr_real_only',
      'solo@example.com',
      'solo@example.com',
      hashPassword('password-solo-123'),
      'Solo User'
    );
    await asyncDb.run(
      `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, 'web', 'node', '', '{}')`,
      'prj_host_test',
      'usr_real_only',
      'Host Test'
    );

    hostSandboxManager.resetForTest();
    process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED = 'wrong-confirmation';
    const badAckStatus = await resolveEffectiveFreeSandboxStatusAsync();
    assert.equal(badAckStatus.active, false);
    assert.equal(badAckStatus.mode, 'normal');

    // 4. Demo + 1 real user + both env vars exact -> ACTIVE
    hostSandboxManager.resetForTest();
    process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED = HOST_SANDBOX_ACK_VALUE;
    const activeStatus = await resolveEffectiveFreeSandboxStatusAsync();
    assert.equal(activeStatus.active, true);
    assert.equal(activeStatus.mode, 'host');
    assert.equal(activeStatus.reason, null);

    // API /api/system/sandbox-status reflects active host mode
    const soloLogin = await harness.apiJson('/api/auth/login', {
      method: 'POST',
      body: { email: 'solo@example.com', password: 'password-solo-123' },
    });
    assert.equal(soloLogin.status, 200);
    const statusApi = await harness.apiJson('/api/system/sandbox-status', {
      token: soloLogin.cookieToken,
      cookie: `carmen_session=${soloLogin.cookieToken}`,
    });
    assert.equal(statusApi.status, 200);
    const freeSandboxPayload = statusApi.json.freeSandbox as { mode?: string; active?: boolean } | undefined;
    assert.equal(freeSandboxPayload?.mode, 'host');
    assert.equal(freeSandboxPayload?.active, true);

    // Compound bash command + sqlite prefix + env sanitization + secret redaction in audit log
    const cmdRes = await projectRuntime.runCommandAsync(
      'prj_host_test',
      'API_KEY="sk-test-secret-1234567890" echo "host-ok" && (sqlite3 --version 2>&1 || echo "sqlite-cmd-allowed") | head -n 1 && test -z "${CARMEN_MASTER_KEY:-}" && echo "master-stripped"',
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(cmdRes.ok, true, cmdRes.output);
    assert.match(cmdRes.stdout, /host-ok/);
    assert.match(cmdRes.stdout, /master-stripped/);

    // Terminal source also logged in separate audit log file
    const termRes = await projectRuntime.runCommandAsync(
      'prj_host_test',
      'echo "from-terminal"',
      { caller: 'terminal', timeoutMs: 10_000 }
    );
    assert.equal(termRes.ok, true);
    assert.ok(fs.existsSync(auditLogPath), 'Separate host audit log file must exist');
    const auditLines = fs
      .readFileSync(auditLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { timestamp: string; projectId: string; ownerId: string; ownerEmail: string; source: string; command: string });
    assert.equal(auditLines.length >= 2, true);
    const agentAudit = auditLines.find((e) => e.source === 'agent');
    const termAudit = auditLines.find((e) => e.source === 'terminal');
    assert.ok(agentAudit);
    assert.ok(termAudit);
    assert.equal(agentAudit.ownerId, 'usr_real_only');
    assert.equal(agentAudit.ownerEmail, 'solo@example.com');
    assert.ok(!Number.isNaN(Date.parse(agentAudit.timestamp)));
    assert.doesNotMatch(agentAudit.command, /sk-test-secret-1234567890/);
    assert.match(agentAudit.command, /API_KEY=\[REDACTED\]/);

    // Timeout kills process group cleanly
    const timeoutRes = await projectRuntime.runCommandAsync(
      'prj_host_test',
      'sleep 10 & child=$!; echo "CHILD_PID=$child"; wait "$child"',
      { caller: 'agent', timeoutMs: 350 }
    );
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.timedOut, true);
    const pidMatch = timeoutRes.stdout.match(/CHILD_PID=(\d+)/);
    if (pidMatch) {
      const childPid = Number(pidMatch[1]);
      await new Promise((r) => setTimeout(r, 250));
      let alive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `Child PID ${childPid} should be killed on timeout`);
    }

    // 5. Registering 2nd user while host mode is active immediately disables host mode and terminates running processes
    let shutdownHookCalled = false;
    const unregisterListener = hostSandboxManager.registerShutdownListener(() => {
      shutdownHookCalled = true;
    });
    const bgMarkerFile = path.join(tempAuditDir, 'bg-pid.txt');
    const bgPromise = projectRuntime.runCommandAsync(
      'prj_host_test',
      `sleep 30 & echo $! > "${bgMarkerFile}"; wait`,
      { caller: 'terminal', timeoutMs: 25_000 }
    );

    // Wait briefly until the host bash child has spawned
    const deadline = Date.now() + 3_000;
    while (!fs.existsSync(bgMarkerFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(bgMarkerFile), 'Background host process should have started');
    const bgChildPid = Number(fs.readFileSync(bgMarkerFile, 'utf8').trim());

    const errorLogs: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errorLogs.push(args.map(String).join(' '));
      origError(...args);
    };
    try {
      const secondUser = await repositories.users.create({
        id: 'usr_real_second',
        email: 'second@example.com',
        passwordHash: hashPassword('password-second-123'),
        name: 'Second User',
      });
      assert.ok(secondUser.user);
    } finally {
      console.error = origError;
    }

    const bgResult = await bgPromise;
    unregisterListener();
    assert.equal(bgResult.ok, false, 'Active host process must be terminated on 2nd user creation');
    assert.equal(shutdownHookCalled, true, 'Shutdown listener must be invoked on revocation');
    assert.equal(hostSandboxManager.isActiveSession(), false);
    assert.equal(hostSandboxManager.getRevokedReason(), expectedTwoUserMsg);
    assert.ok(
      errorLogs.some((line) => line.includes(expectedTwoUserMsg)),
      `Expected revocation log containing "${expectedTwoUserMsg}", got: ${errorLogs.join(' | ')}`
    );

    // Confirm background child process died
    await new Promise((r) => setTimeout(r, 250));
    let bgAlive = true;
    try {
      process.kill(bgChildPid, 0);
    } catch {
      bgAlive = false;
    }
    assert.equal(bgAlive, false, `Background PID ${bgChildPid} must be terminated when host mode shuts down`);

    // Status now reports normal mode
    const afterRevokeStatus = await resolveEffectiveFreeSandboxStatusAsync();
    assert.equal(afterRevokeStatus.active, false);
    assert.equal(afterRevokeStatus.mode, 'normal');
  } finally {
    hostSandboxManager.resetForTest();
    if (savedFree === undefined) delete process.env.CARMEN_SANDBOX_FREE;
    else process.env.CARMEN_SANDBOX_FREE = savedFree;
    if (savedAck === undefined) delete process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED;
    else process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED = savedAck;
    if (savedDemo === undefined) delete process.env.CARMEN_ENABLE_DEMO;
    else process.env.CARMEN_ENABLE_DEMO = savedDemo;
    if (savedOffline === undefined) delete process.env.CARMEN_SANDBOX_OFFLINE_ONLY;
    else process.env.CARMEN_SANDBOX_OFFLINE_ONLY = savedOffline;
    if (savedAudit === undefined) delete process.env.CARMEN_SANDBOX_HOST_AUDIT_LOG;
    else process.env.CARMEN_SANDBOX_HOST_AUDIT_LOG = savedAudit;
    await harness.stop();
    fs.rmSync(tempAuditDir, { recursive: true, force: true });
  }
});
