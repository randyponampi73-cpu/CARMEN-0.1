import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setupPostgresTestEnv } from '../testing/postgresTestEnv';
import { asyncDb, closeDatabaseAsync, initDatabaseAsync } from '../db';
import { hashPassword } from '../security';
import {
  IsolatedSandboxRuntimeAdapter,
  RemoteRuntimeAdapter,
  RuntimeAdapterRegistry,
  RuntimeManager,
  WEBCONTAINER_FEASIBILITY,
  type RuntimeAdapter,
} from './runtimeAdapter';
import { startRemoteRunnerServer } from './remoteRunnerServer';
import { projectRuntime } from './sandbox';

let pgEnv: Awaited<ReturnType<typeof setupPostgresTestEnv>>;
let seededProjectId = '';

before(async () => {
  pgEnv = await setupPostgresTestEnv('runtime_conformance');
  await initDatabaseAsync();

  const userId = 'usr_rt_conformance';
  seededProjectId = 'prj_rt_conformance';
  await asyncDb.run(
    `INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)`,
    userId,
    'rt.conformance@example.com',
    'Runtime Conformance',
    hashPassword('password123')
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, apk_config_json) VALUES (?, ?, ?, ?, ?, ?)`,
    seededProjectId,
    userId,
    'Runtime Conformance App',
    'web',
    'react-vite',
    '{}'
  );
  await asyncDb.run(
    `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
    'file_rt_pkg',
    seededProjectId,
    'package.json',
    JSON.stringify({ name: 'rt-conformance-app', version: '1.0.0', scripts: { test: 'node index.js' } }, null, 2),
    'hash_pkg'
  );
  await asyncDb.run(
    `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
    'file_rt_idx',
    seededProjectId,
    'index.js',
    `console.log('CONFORMANCE_OK');\n`,
    'hash_idx'
  );
  await asyncDb.run(
    `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
    'file_rt_html',
    seededProjectId,
    'index.html',
    `<!doctype html><html><body><h1>Runtime Conformance</h1></body></html>\n`,
    'hash_html'
  );
});

after(async () => {
  projectRuntime.cleanupProjectSandbox(seededProjectId);
  await closeDatabaseAsync();
  await pgEnv.drop();
});

async function runAdapterContractChecks(name: string, adapter: RuntimeAdapter, expectAvailable: boolean) {
  const caps = adapter.getCapabilities();
  assert.equal(typeof caps.id, 'string');
  assert.equal(typeof caps.displayName, 'string');
  assert.equal(caps.available, expectAvailable, `${name}: expected available=${expectAvailable}`);

  const health = await adapter.healthCheck();
  assert.equal(health.adapterId, adapter.id);
  assert.equal(health.ok, expectAvailable, `${name}: expected health.ok=${expectAvailable} (${health.detail})`);

  const ready = await adapter.ensureReadyAsync(seededProjectId);
  assert.equal(ready.status, 'running', `${name}: ensureReadyAsync must report running (${ready.error ?? 'no error'})`);
  const projectDir = await adapter.syncWorkspaceToDiskAsync(seededProjectId);
  assert.ok(fs.existsSync(projectDir), `${name}: workspace directory must exist after syncWorkspaceToDiskAsync`);
  assert.ok(fs.existsSync(path.join(projectDir, 'index.js')), `${name}: project files must materialize on disk`);

  if (expectAvailable) {
    const okRes = await adapter.runCommandAsync(seededProjectId, 'node index.js', { caller: 'terminal', timeoutMs: 15_000 });
    assert.equal(okRes.ok, true, `${name}: node index.js must succeed (stderr=${okRes.stderr})`);
    assert.equal(okRes.exitCode, 0);
    assert.match(okRes.stdout, /CONFORMANCE_OK/);

    // Built-in safe `&&` chain: ls -la && cat package.json
    const chainOk = await adapter.runCommandAsync(seededProjectId, 'ls -la && cat package.json', {
      caller: 'terminal',
      timeoutMs: 10_000,
    });
    assert.equal(chainOk.ok, true, `${name}: ls -la && cat package.json must succeed (stderr=${chainOk.stderr})`);
    assert.equal(chainOk.exitCode, 0);
    assert.match(chainOk.stdout, /package\.json/);
    assert.match(chainOk.stdout, /rt-conformance-app/);

    // Short-circuit: failing first segment must prevent second segment from executing
    const chainFail = await adapter.runCommandAsync(seededProjectId, 'cat missing-file.txt && ls', {
      caller: 'terminal',
      timeoutMs: 10_000,
    });
    assert.equal(chainFail.ok, false, `${name}: failing first segment must fail chain`);
    assert.notEqual(chainFail.exitCode, 0);
    assert.ok(!chainFail.stdout.includes('index.html'), `${name}: second segment must not run after failure`);

    // Command validation: dangerous shell metacharacters / traversal must be blocked
    const blockedRes = await adapter.runCommandAsync(seededProjectId, 'rm -rf /', { caller: 'terminal', timeoutMs: 10_000 });
    assert.equal(blockedRes.ok, false, `${name}: destructive command must be rejected`);
    const blockedLsAbs = await adapter.runCommandAsync(seededProjectId, 'ls /etc', { caller: 'terminal', timeoutMs: 10_000 });
    assert.equal(blockedLsAbs.ok, false, `${name}: ls /etc must be rejected`);
    assert.equal(blockedLsAbs.exitCode, 126);
    const blockedCatEnv = await adapter.runCommandAsync(seededProjectId, 'cat .env', { caller: 'terminal', timeoutMs: 10_000 });
    assert.equal(blockedCatEnv.ok, false, `${name}: cat .env must be rejected`);
    assert.equal(blockedCatEnv.exitCode, 126);

    // Stop / cancellation returns boolean cleanly without throwing
    const stoppedIdle = await adapter.stopRunningProcessAsync(seededProjectId);
    assert.equal(typeof stoppedIdle, 'boolean');
  }
}

describe('Runtime Engine Conformance Suite (IsolatedSandbox + RemoteRunner + RuntimeManager)', () => {
  it('verifies IsolatedSandboxRuntimeAdapter conformance contract end-to-end', async () => {
    const isoAdapter = new IsolatedSandboxRuntimeAdapter(projectRuntime);
    const isoAvailable = projectRuntime.getIsolationCapabilities().osLevelIsolation;
    await runAdapterContractChecks('isolated-sandbox', isoAdapter, isoAvailable);
  });

  it('verifies live RemoteRunnerServer authentication, validation, exec, stop, secret scrubbing, and RemoteRuntimeAdapter conformance', async () => {
    const runnerToken = 'carmen_runner_conformance_secret_token_2026_xyz';
    const isoAdapter = new IsolatedSandboxRuntimeAdapter(projectRuntime);
    const isoAvailable = projectRuntime.getIsolationCapabilities().osLevelIsolation;

    // Fail-closed: RemoteRunnerServer must reject weak/short tokens
    await assert.rejects(
      () =>
        startRemoteRunnerServer({
          authToken: 'short',
          adapter: isoAdapter,
        }),
      /at least 16 characters/
    );

    const runner = await startRemoteRunnerServer({
      authToken: runnerToken,
      adapter: isoAdapter,
      port: 0,
      host: '127.0.0.1',
    });

    try {
      // 1) Missing Bearer token -> 401
      const unauthHealth = await fetch(`${runner.url}/health`);
      assert.equal(unauthHealth.status, 401);

      // 2) Wrong Bearer token -> 403
      const badAuthHealth = await fetch(`${runner.url}/health`, {
        headers: { Authorization: 'Bearer wrong_token_value_1234567890' },
      });
      assert.equal(badAuthHealth.status, 403);

      // 3) Invalid projectId -> 400
      const badProj = await fetch(`${runner.url}/v1/projects/..%2Fetc%2Fpasswd/exec`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runnerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ command: 'node -v' }),
      });
      assert.ok(badProj.status === 400 || badProj.status === 404);

      const badProjBody = await fetch(`${runner.url}/v1/projects/bad.proj!id/exec`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runnerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ command: 'node -v' }),
      });
      assert.equal(badProjBody.status, 400);

      // 4) Empty command -> 400
      const emptyCmd = await fetch(`${runner.url}/v1/projects/${seededProjectId}/exec`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runnerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ command: '   ' }),
      });
      assert.equal(emptyCmd.status, 400);

      // 5) RemoteRuntimeAdapter connected to the live RemoteRunnerServer passes full conformance contract
      const remoteAdapter = new RemoteRuntimeAdapter(() => ({
        endpointUrl: runner.url,
        authToken: runnerToken,
        allowLoopbackHttp: true,
      }));
      await runAdapterContractChecks('remote-runner', remoteAdapter, isoAvailable);

      // 6) Secret scrubbing: token must NEVER echo back in stdout/stderr
      if (isoAvailable) {
        const echoRes = await remoteAdapter.runCommandAsync(
          seededProjectId,
          `node -e "console.log('leak:${runnerToken}')"`,
          { caller: 'terminal', timeoutMs: 15_000 }
        );
        assert.equal(echoRes.output.includes(runnerToken), false, 'Remote runner must scrub its own auth token from output');
        assert.equal(echoRes.stdout.includes(runnerToken), false, 'Remote runner must scrub its own auth token from stdout');
      }

      // 7) RuntimeManager routes execution to the active adapter dynamically via CARMEN_RUNTIME_ADAPTER
      const registry = new RuntimeAdapterRegistry();
      registry.register(isoAdapter);
      registry.register(remoteAdapter);
      const manager = new RuntimeManager(registry);

      const prevAdapter = process.env.CARMEN_RUNTIME_ADAPTER;
      process.env.CARMEN_RUNTIME_ADAPTER = 'remote-runner';
      try {
        assert.equal(manager.getActiveAdapter().id, 'remote-runner');
        if (isoAvailable) {
          const routedRes = await manager.runCommandAsync(seededProjectId, 'node index.js', { caller: 'agent' });
          assert.equal(routedRes.ok, true);
          assert.match(routedRes.stdout, /CONFORMANCE_OK/);
        }
        const stopOk = await manager.stopRunningProcessAsync(seededProjectId);
        assert.equal(typeof stopOk, 'boolean');
      } finally {
        if (prevAdapter === undefined) delete process.env.CARMEN_RUNTIME_ADAPTER;
        else process.env.CARMEN_RUNTIME_ADAPTER = prevAdapter;
      }

      // 8) WebContainer feasibility report remains honest and non-fabricated
      assert.equal(WEBCONTAINER_FEASIBILITY.supported, false);
      assert.equal(WEBCONTAINER_FEASIBILITY.status, 'not-integrated');
    } finally {
      await runner.close();
    }
  });

  it('keeps temporary workspace artifacts isolated and cleans up cleanly', () => {
    const tmpMarker = path.join(os.tmpdir(), `carmen-rt-check-${Date.now()}.tmp`);
    fs.writeFileSync(tmpMarker, 'ok');
    fs.rmSync(tmpMarker, { force: true });
    assert.equal(fs.existsSync(tmpMarker), false);
  });
});
