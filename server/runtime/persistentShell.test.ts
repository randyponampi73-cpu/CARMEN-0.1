import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiIntegrationHarness } from '../testing/apiIntegrationHarness';
import { detectSandboxIsolation } from './isolation';
import { FreeContainerManager } from './freeContainer';
import { HOST_SANDBOX_ACK_VALUE, HostSandboxManager } from './hostSandbox';

function isDockerAvailable(): boolean {
  const caps = detectSandboxIsolation(true);
  return caps.osLevelIsolation && (caps.driver === 'docker' || caps.driver === 'podman');
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('Stage 4C host persistent bash: cd/export persistence, background server via curl, FIFO queue, timeout, reset & detached cleanup', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-4c-host-'));
  const wsDir = path.join(tmpRoot, 'workspace');
  const auditLogPath = path.join(tmpRoot, 'audit.log');
  fs.mkdirSync(wsDir, { recursive: true });

  const mgr = new HostSandboxManager();
  const hostEnv: NodeJS.ProcessEnv = {
    CARMEN_SANDBOX_FREE: 'host',
    CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED: HOST_SANDBOX_ACK_VALUE,
    CARMEN_SANDBOX_HOST_AUDIT_LOG: auditLogPath,
  };
  const baseChildEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: tmpRoot,
    TMPDIR: tmpRoot,
  };

  const runHost = (
    cmd: string,
    opts: { timeoutMs?: number; caller?: 'agent' | 'terminal'; onChunk?: (s: 'stdout' | 'stderr', t: string) => void } = {}
  ) =>
    mgr.execCommandAsync({
      projectId: 'prj_4c_host',
      cmd,
      workspaceDir: wsDir,
      env: baseChildEnv,
      secretValues: [],
      timeoutMs: opts.timeoutMs ?? 10_000,
      caller: opts.caller ?? 'agent',
      onChunk: opts.onChunk,
      envOverride: hostEnv,
      countUsersOverride: async () => 1,
      bashAvailableOverride: true,
      auditLogPathOverride: auditLogPath,
    });

  try {
    // 1. cd & export persistence across commands
    const mk = await runHost('mkdir -p src && cd src && export CARMEN_TEST_VAR=hello4c');
    assert.equal(mk.ok, true, mk.output);

    const checkState = await runHost('pwd && echo "VAR=$CARMEN_TEST_VAR"');
    assert.equal(checkState.ok, true, checkState.output);
    assert.match(checkState.stdout, /\/workspace\/src$/m);
    assert.match(checkState.stdout, /VAR=hello4c/);

    // 2. Background HTTP server persists across commands and responds to curl
    const startBg = await runHost(
      `node -e "require('http').createServer((q,s)=>s.end('BG_HOST_OK')).listen(0,'127.0.0.1',function(){console.log(this.address().port)})" > bg_port.txt 2>&1 &
       for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
         if [ -s bg_port.txt ]; then break; fi
         sleep 0.1
       done
       cat bg_port.txt`
    );
    assert.equal(startBg.ok, true, startBg.output);
    const port = Number(startBg.stdout.trim().split('\n').pop());
    assert.ok(Number.isInteger(port) && port > 0, `Expected valid port, got: ${startBg.stdout}`);

    const curlRes = await runHost(`curl -sS http://127.0.0.1:${port}`);
    assert.equal(curlRes.ok, true, curlRes.output);
    assert.equal(curlRes.stdout.trim(), 'BG_HOST_OK');

    // 3. Concurrent agent + terminal commands queue FIFO without interleaving
    const chunks: string[] = [];
    const p1 = runHost(
      'echo "A_START"; sleep 0.25; echo "A_END"',
      { caller: 'agent', onChunk: (_s, t) => chunks.push(t) }
    );
    const p2 = runHost(
      'echo "B_START"; echo "B_END"',
      { caller: 'terminal' }
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true, r1.output);
    assert.equal(r2.ok, true, r2.output);
    assert.equal(r1.stdout.trim(), 'A_START\nA_END');
    assert.equal(r2.stdout.trim(), 'B_START\nB_END');
    assert.ok(chunks.join('').includes('A_START'), 'Live onChunk should stream output');

    // 4. Detached-from-PGID process cleaned up on resetProjectSession
    const detachedFile = path.join(wsDir, 'src', 'detached.pid');
    const detachRes = await runHost(`setsid sh -c 'sleep 45 & echo $! > "${detachedFile}"'`);
    assert.equal(detachRes.ok, true, detachRes.output);
    const waitDeadline = Date.now() + 2_000;
    while (!fs.existsSync(detachedFile) && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const detachedPid = Number(fs.readFileSync(detachedFile, 'utf8').trim());
    assert.ok(Number.isInteger(detachedPid) && detachedPid > 1);
    assert.equal(isPidAlive(detachedPid), true, 'Detached process should be alive before reset');

    const didReset = mgr.resetProjectSession('prj_4c_host');
    assert.equal(didReset, true);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(detachedPid), false, `Detached PID ${detachedPid} must be killed on reset`);

    // State resets cleanly to workspace root and empty env var
    const afterReset = await runHost('pwd && echo "VAR=$CARMEN_TEST_VAR"');
    assert.equal(afterReset.ok, true, afterReset.output);
    assert.match(afterReset.stdout, /\/workspace$/m);
    assert.match(afterReset.stdout, /VAR=$/m);

    // 5. Idle sweep cleans up idle session & detached child
    const idleRes = await runHost(`setsid sh -c 'sleep 45 & echo $! > "${wsDir}/idle.pid"'`);
    assert.equal(idleRes.ok, true);
    await new Promise((r) => setTimeout(r, 250));
    const idlePid = Number(fs.readFileSync(path.join(wsDir, 'idle.pid'), 'utf8').trim());
    assert.equal(isPidAlive(idlePid), true);
    const swept = mgr.sweepIdleSessions(Date.now() + 5_000, { CARMEN_SANDBOX_SESSION_IDLE_MS: '200' });
    assert.deepEqual(swept, ['prj_4c_host']);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(idlePid), false, `Idle detached PID ${idlePid} must be killed on idle sweep`);

    // 6. Timeout kills foreground command cleanly
    const timeoutRes = await runHost('sleep 10', { timeoutMs: 300 });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.timedOut, true);
  } finally {
    mgr.resetForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Stage 4C container persistent bash (Docker): cd/export persistence, background server via fetch, FIFO queue & reset', async (t) => {
  if (!isDockerAvailable()) {
    t.skip('Docker/Podman tidak tersedia di host pengujian.');
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-4c-ctr-'));
  const wsDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  const mgr = new FreeContainerManager();
  const envOverride: NodeJS.ProcessEnv = {
    CARMEN_SANDBOX_FREE: '1',
    CARMEN_SANDBOX_IMAGE: 'node:22-bookworm-slim',
  };
  const childEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: '/tmp',
    TMPDIR: '/tmp',
  };

  const runCtr = (cmd: string, timeoutMs = 15_000) =>
    mgr.execCommandAsync({
      projectId: 'prj_4c_ctr',
      cmd,
      workspaceDir: wsDir,
      projectNetworkEnabled: false,
      env: childEnv,
      timeoutMs,
      envOverride,
    });

  try {
    // 1. cd & export persistence
    const rMk = await runCtr('mkdir -p src && cd src && export CARMEN_CONTAINER_VAR=persisted');
    assert.equal(rMk.ok, true, rMk.output);
    const firstContainerId = rMk.containerId;

    const rPwd = await runCtr('pwd && echo "VAR=$CARMEN_CONTAINER_VAR"');
    assert.equal(rPwd.ok, true, rPwd.output);
    assert.equal(rPwd.containerId, firstContainerId);
    assert.match(rPwd.stdout, /^\/workspace\/src$/m);
    assert.match(rPwd.stdout, /VAR=persisted/);

    // 2. Background HTTP server persists inside container (node:22-bookworm-slim has no curl, use node -e fetch)
    const rBg = await runCtr(
      `node -e "require('http').createServer((q,s)=>s.end('BG_CONTAINER_OK')).listen(0,'127.0.0.1',function(){console.log(this.address().port)})" > /tmp/bg_port.txt 2>&1 &
       for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
         if [ -s /tmp/bg_port.txt ]; then break; fi
         sleep 0.1
       done
       cat /tmp/bg_port.txt`
    );
    assert.equal(rBg.ok, true, rBg.output);
    const port = Number(rBg.stdout.trim().split('\n').pop());
    assert.ok(Number.isInteger(port) && port > 0, `Expected valid port, got: ${rBg.stdout}`);

    const rFetch = await runCtr(
      `node -e "fetch('http://127.0.0.1:${port}').then(r=>r.text()).then(t=>console.log(t))"`
    );
    assert.equal(rFetch.ok, true, rFetch.output);
    assert.equal(rFetch.stdout.trim(), 'BG_CONTAINER_OK');

    // 3. Concurrent commands queue FIFO without interleaving
    const [q1, q2] = await Promise.all([
      runCtr('echo "C1_START"; sleep 0.25; echo "C1_END"'),
      runCtr('echo "C2_START"; echo "C2_END"'),
    ]);
    assert.equal(q1.ok, true, q1.output);
    assert.equal(q2.ok, true, q2.output);
    assert.equal(q1.stdout.trim(), 'C1_START\nC1_END');
    assert.equal(q2.stdout.trim(), 'C2_START\nC2_END');

    // 4. Reset terminal destroys container and spawns fresh clean session
    const resetOk = await mgr.resetProjectSessionAsync('prj_4c_ctr');
    assert.equal(resetOk, true);
    const afterReset = await runCtr('pwd && echo "VAR=$CARMEN_CONTAINER_VAR"');
    assert.equal(afterReset.ok, true, afterReset.output);
    assert.notEqual(afterReset.containerId, firstContainerId);
    assert.match(afterReset.stdout, /^\/workspace$/m);
    assert.match(afterReset.stdout, /VAR=$/m);
  } finally {
    await mgr.stopAllContainersAsync();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Stage 4C API: POST /terminal/reset and GET /terminal/stream deliver live SSE logs', async () => {
  const harness = await createApiIntegrationHarness('persistent_shell_api');
  const sseAbort = new AbortController();
  try {
    const baseUrl = await harness.start();
    const { asyncDb } = await import('../db');
    const { hashPassword } = await import('../security');
    const { projectRuntime } = await import('./sandbox');

    await asyncDb.run(
      `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active) VALUES (?, ?, ?, ?, ?, 'user', TRUE)`,
      'usr_4c_api',
      'u4c@example.com',
      'u4c@example.com',
      hashPassword('password-4c-123'),
      'User 4C'
    );
    await asyncDb.run(
      `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, 'web', 'node', '', '{}')`,
      'prj_4c_api',
      'usr_4c_api',
      'Proj 4C API'
    );

    const login = await harness.apiJson('/api/auth/login', {
      method: 'POST',
      body: { email: 'u4c@example.com', password: 'password-4c-123' },
    });
    assert.equal(login.status, 200);
    const cookie = `carmen_session=${login.cookieToken}`;

    // Open SSE stream
    const sseRes = await fetch(`${baseUrl}/api/projects/prj_4c_api/terminal/stream`, {
      headers: { Cookie: cookie, Accept: 'text/event-stream' },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/i);

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    const readUntil = async (needle: string, timeoutMs = 3_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!collected.includes(needle) && Date.now() < deadline) {
        const chunkPromise = reader.read();
        const timerPromise = new Promise<{ value?: Uint8Array; done: boolean }>((r) =>
          setTimeout(() => r({ done: true }), Math.max(50, deadline - Date.now()))
        );
        const { value, done } = await Promise.race([chunkPromise, timerPromise]);
        if (value) collected += decoder.decode(value, { stream: true });
        if (done) break;
      }
    };

    await readUntil('event: init');
    assert.ok(collected.includes('event: init'), `Expected init SSE event, got: ${collected}`);

    // Emit a live log entry and verify SSE delivers it
    projectRuntime.appendLog('prj_4c_api', 'build', 'info', 'LIVE_SSE_MARKER_4C');
    await readUntil('LIVE_SSE_MARKER_4C');
    assert.ok(collected.includes('LIVE_SSE_MARKER_4C'), `Expected live log over SSE, got: ${collected}`);

    // Reset endpoint returns 200 and logs reset confirmation
    const resetRes = await harness.apiJson('/api/projects/prj_4c_api/terminal/reset', {
      method: 'POST',
      cookie,
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.ok, true);
    assert.equal(resetRes.json.reset, true);
    assert.ok(Array.isArray(resetRes.json.logs));
    const logs = resetRes.json.logs as Array<{ message: string }>;
    assert.ok(logs.some((l) => l.message.includes('direset')));
  } finally {
    sseAbort.abort();
    await harness.stop();
  }
});
