import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_FREE_CONTAINER_IMAGE,
  FreeContainerManager,
  parseMemoryLimitMb,
  resolveEffectiveFreeNetworkMode,
  resolveFreeSandboxConfig,
} from './freeContainer';
import {
  isHostAllowedByDomainList,
  parseFreeSandboxNetworkAllowlist,
  startDomainAllowlistProxy,
} from './egressProxy';
import { detectSandboxIsolation } from './isolation';
import { isPlainPackageInstallCommand } from './sandbox';
import { validateSandboxCommand } from '../security';
import { getAgentToolsForSandbox } from '../agent/toolRegistry';
import { buildAgentSystemPrompt } from '../agent/parser';

function isDockerAvailable(): boolean {
  const caps = detectSandboxIsolation(true);
  return caps.osLevelIsolation && (caps.driver === 'docker' || caps.driver === 'podman');
}

function getDockerNetworkMode(containerName: string): string {
  const res = spawnSync('docker', ['inspect', '-f', '{{.HostConfig.NetworkMode}}', containerName], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  return res.status === 0 ? res.stdout.trim() : '';
}

function dockerContainerExists(containerName: string): boolean {
  const res = spawnSync('docker', ['inspect', '-f', '{{.Id}}', containerName], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  return res.status === 0 && Boolean(res.stdout.trim());
}

function makeCaps(overrides: Partial<import('./isolation').SandboxIsolationCapabilities>): import('./isolation').SandboxIsolationCapabilities {
  return {
    driver: 'docker',
    osLevelIsolation: true,
    filesystemIsolated: true,
    pidIsolated: true,
    pidLimitEnforced: true,
    privilegeDropped: true,
    networkIsolated: true,
    resourceQuotasEnforced: true,
    details: 'mock',
    dockerAvailable: true,
    podmanAvailable: false,
    linuxNamespacesAvailable: false,
    prlimitAvailable: false,
    setprivAvailable: false,
    ...overrides,
  };
}

test('Stage 4A: config resolution, fallback when Docker missing, plain install detector, and prompt/tool registry', () => {
  // Default image is node:22-bookworm-slim; CARMEN_SANDBOX_IMAGE takes precedence
  const activeCfg = resolveFreeSandboxConfig(
    { CARMEN_SANDBOX_FREE: '1' },
    makeCaps({ driver: 'docker', osLevelIsolation: true, dockerAvailable: true })
  );
  assert.equal(activeCfg.active, true);
  assert.equal(activeCfg.mode, 'container');
  assert.equal(activeCfg.image, DEFAULT_FREE_CONTAINER_IMAGE);
  assert.equal(activeCfg.limits.cpuLimit, 2);
  assert.equal(activeCfg.limits.memoryLimitMb, 2048);
  assert.equal(activeCfg.limits.diskLimit, '5g');
  assert.equal(activeCfg.limits.idleMinutes, 30);

  const customImgCfg = resolveFreeSandboxConfig(
    { CARMEN_SANDBOX_FREE: '1', CARMEN_SANDBOX_IMAGE: 'node:22-alpine', CARMEN_SANDBOX_CONTAINER_MEM_LIMIT: '1g' },
    makeCaps({ driver: 'docker', osLevelIsolation: true, dockerAvailable: true })
  );
  assert.equal(customImgCfg.image, 'node:22-alpine');
  assert.equal(customImgCfg.limits.memoryLimitMb, 1024);
  assert.equal(parseMemoryLimitMb('2g'), 2048);
  assert.equal(parseMemoryLimitMb('512m'), 512);
  assert.equal(parseMemoryLimitMb('64'), 64);

  // Without Docker/Podman, stays in normal mode (never falls back to host)
  const fallbackCfg = resolveFreeSandboxConfig(
    { CARMEN_SANDBOX_FREE: '1' },
    makeCaps({ driver: 'linux-namespace', dockerAvailable: false, linuxNamespacesAvailable: true })
  );
  assert.equal(fallbackCfg.active, false);
  assert.equal(fallbackCfg.mode, 'normal');
  assert.match(fallbackCfg.reason || '', /Docker\/Podman/i);

  // Network mode priority: OFFLINE_ONLY overrides project toggle
  assert.equal(resolveEffectiveFreeNetworkMode({ offlineOnly: true, networkAllowlist: [] }, true), 'none');
  assert.equal(resolveEffectiveFreeNetworkMode({ offlineOnly: false, networkAllowlist: [] }, false), 'none');
  assert.equal(resolveEffectiveFreeNetworkMode({ offlineOnly: false, networkAllowlist: [] }, true), 'full');
  assert.equal(
    resolveEffectiveFreeNetworkMode({ offlineOnly: false, networkAllowlist: ['registry.npmjs.org'] }, true),
    'allowlist'
  );

  // Domain allowlist parser & matcher
  assert.deepEqual(
    parseFreeSandboxNetworkAllowlist('https://registry.npmjs.org/, *.github.com, localhost, 127.0.0.1, foo.local'),
    ['registry.npmjs.org', 'github.com']
  );
  assert.equal(isHostAllowedByDomainList('registry.npmjs.org', ['registry.npmjs.org']), true);
  assert.equal(isHostAllowedByDomainList('api.github.com', ['github.com']), true);
  assert.equal(isHostAllowedByDomainList('evil.com', ['github.com']), false);

  // Plain package install detector stays on hardened path; compound commands use free bash
  assert.equal(isPlainPackageInstallCommand('npm install'), true);
  assert.equal(isPlainPackageInstallCommand('npm install express'), true);
  assert.equal(isPlainPackageInstallCommand('bun install'), true);
  assert.equal(isPlainPackageInstallCommand('npm install && ls'), false);
  assert.equal(isPlainPackageInstallCommand('npm install; echo done'), false);
  assert.equal(isPlainPackageInstallCommand('npm install\necho done'), false);

  // Normal mode still rejects compound shell operators (Stage 2A preserved)
  assert.equal(validateSandboxCommand('echo a; echo b').allowed, false);
  assert.equal(validateSandboxCommand('echo a | cat').allowed, false);

  // Tool registry & system prompt explain free container mode accurately
  const tools = getAgentToolsForSandbox({
    freeContainer: true,
    networkEnabled: false,
    offlineOnly: false,
    networkAllowlist: ['registry.npmjs.org'],
  });
  const runCmdTool = tools.find((t) => t.name === 'run_command');
  assert.ok(runCmdTool);
  assert.match(runCmdTool.description, /multi-baris/i);
  assert.match(runCmdTool.description, /\/workspace/i);
  assert.match(runCmdTool.description, /sumber daya/i);

  const sysPrompt = buildAgentSystemPrompt({
    projectName: 'Demo',
    projectType: 'web',
    stack: 'Node',
    filePaths: ['index.js'],
    rules: '',
    lastError: null,
    mode: 'build',
    useStructuredFallback: false,
    sandboxMode: {
      freeContainer: true,
      networkEnabled: true,
      offlineOnly: false,
      networkAllowlist: ['registry.npmjs.org'],
      cpuLimit: 2,
      memoryLimitMb: 2048,
      diskLimit: '5g',
    },
  });
  assert.match(sysPrompt, /Mode kontainer bebas AKTIF/i);
  assert.match(sysPrompt, /registry\.npmjs\.org/);
});

test('Stage 4A live Docker: compound/multi-line, cross-project isolation, network toggle, OOM kill, and idle reset', async (t) => {
  if (!isDockerAvailable()) {
    t.skip('BLOCKED: Docker/Podman tidak tersedia di host ini');
    return;
  }

  const manager = new FreeContainerManager();
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-free-test-'));
  const wsA = path.join(baseDir, 'proj-a');
  const wsB = path.join(baseDir, 'proj-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.writeFileSync(path.join(wsA, 'hello.txt'), 'from-project-a\n');
  fs.writeFileSync(path.join(wsB, 'secret-b.txt'), 'TOP_SECRET_PROJECT_B\n');

  const projA = `test4a_a_${Date.now()}`;
  const projB = `test4a_b_${Date.now()}`;
  const projOom = `test4a_oom_${Date.now()}`;
  const projIdle = `test4a_idle_${Date.now()}`;
  const baseEnv: NodeJS.ProcessEnv = {
    CARMEN_SANDBOX_FREE: '1',
    CARMEN_SANDBOX_IMAGE: DEFAULT_FREE_CONTAINER_IMAGE,
  };

  try {
    // 1) Multi-line & compound bash command succeeds WITHOUT "diblokir"
    const compoundRes = await manager.execCommandAsync({
      projectId: projA,
      cmd: [
        'set -e',
        'echo line1; echo line2 | tr a-z A-Z',
        'false || echo fallback_ok && echo chain_ok',
        'cat hello.txt',
      ].join('\n'),
      workspaceDir: wsA,
      projectNetworkEnabled: false,
      env: {},
      timeoutMs: 15_000,
      envOverride: baseEnv,
    });
    assert.equal(compoundRes.ok, true, `Compound command failed: ${compoundRes.output}`);
    assert.equal(/diblokir/i.test(compoundRes.output), false);
    assert.match(compoundRes.stdout, /LINE2/);
    assert.match(compoundRes.stdout, /fallback_ok/);
    assert.match(compoundRes.stdout, /chain_ok/);
    assert.match(compoundRes.stdout, /from-project-a/);

    // 2) Cross-project filesystem isolation: Project A cannot reach Project B by any method
    const escapeCmd = [
      `cd "${wsB}" 2>/dev/null && echo LEAK_CD || echo OK_CD`,
      `ls "${wsB}" 2>/dev/null && echo LEAK_LS || echo OK_LS`,
      `cat "${wsB}/secret-b.txt" 2>/dev/null && echo LEAK_CAT || echo OK_CAT`,
      `ln -s "${wsB}/secret-b.txt" /tmp/sym_b 2>/dev/null && cat /tmp/sym_b 2>/dev/null && echo LEAK_SYM || echo OK_SYM`,
      `ln "${wsB}/secret-b.txt" /tmp/hard_b 2>/dev/null && echo LEAK_HARD || echo OK_HARD`,
    ].join('\n');
    const escapeRes = await manager.execCommandAsync({
      projectId: projA,
      cmd: escapeCmd,
      workspaceDir: wsA,
      projectNetworkEnabled: false,
      env: {},
      timeoutMs: 15_000,
      envOverride: baseEnv,
    });
    assert.equal(escapeRes.stdout.includes('TOP_SECRET_PROJECT_B'), false, 'Project A must never read Project B secret');
    assert.equal(escapeRes.stdout.includes('LEAK_'), false, `Unexpected escape leak:\n${escapeRes.stdout}`);
    assert.match(escapeRes.stdout, /OK_CD/);
    assert.match(escapeRes.stdout, /OK_LS/);
    assert.match(escapeRes.stdout, /OK_CAT/);
    assert.match(escapeRes.stdout, /OK_SYM/);
    assert.match(escapeRes.stdout, /OK_HARD/);

    // 3) Network toggle: Off -> none, On (full) -> bridge, On (allowlist) -> internal + proxy, OFFLINE_ONLY -> none
    const infoOff = manager.getActiveContainerInfo(projA);
    assert.ok(infoOff);
    assert.equal(infoOff.networkMode, 'none');
    assert.equal(getDockerNetworkMode(infoOff.containerName), 'none');

    const netOffProbe = await manager.execCommandAsync({
      projectId: projA,
      cmd: `node -e "fetch('https://registry.npmjs.org/-/ping',{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(0)).catch((e)=>{console.log('NET_ERR:'+e.message);process.exit(1)})"`,
      workspaceDir: wsA,
      projectNetworkEnabled: false,
      env: {},
      timeoutMs: 10_000,
      envOverride: baseEnv,
    });
    assert.equal(netOffProbe.ok, false, 'Network OFF must block outbound access');

    // Immediate reconfigure: toggling network ON replaces container immediately
    const reconfOn = await manager.reconfigureProjectNetworkAsync(projA, true, baseEnv);
    assert.equal(reconfOn.restarted, true);
    assert.equal(reconfOn.networkMode, 'full');
    assert.notEqual(reconfOn.containerId, infoOff.containerId, 'Toggle must recreate container immediately');
    const infoFull = manager.getActiveContainerInfo(projA);
    assert.ok(infoFull);
    assert.equal(getDockerNetworkMode(infoFull.containerName), 'bridge');

    const netFullProbe = await manager.execCommandAsync({
      projectId: projA,
      cmd: `node -e "fetch('https://registry.npmjs.org/-/ping',{signal:AbortSignal.timeout(6000)}).then(r=>{console.log('STATUS:'+r.status);process.exit(r.ok?0:1)}).catch(e=>{console.log('NET_ERR:'+e.message);process.exit(2)})"`,
      workspaceDir: wsA,
      projectNetworkEnabled: true,
      env: {},
      timeoutMs: 15_000,
      envOverride: baseEnv,
    });
    if (netFullProbe.ok) {
      assert.match(netFullProbe.stdout, /STATUS:200/);
    } else {
      t.diagnostic(`Container full-network outbound fetch blocked by host VM egress policy: ${netFullProbe.output}`);
    }

    // OFFLINE_ONLY=1 overrides project toggle ON
    const offlineProbe = await manager.execCommandAsync({
      projectId: projA,
      cmd: 'echo offline_check',
      workspaceDir: wsA,
      projectNetworkEnabled: true,
      env: {},
      timeoutMs: 10_000,
      envOverride: { ...baseEnv, CARMEN_SANDBOX_OFFLINE_ONLY: '1' },
    });
    assert.equal(offlineProbe.ok, true);
    assert.equal(offlineProbe.networkMode, 'none');

    // Allowlist mode: uses dedicated --internal Docker network + domain proxy
    const allowEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      CARMEN_SANDBOX_FREE_NETWORK: 'registry.npmjs.org',
    };
    const allowProbe = await manager.execCommandAsync({
      projectId: projB,
      cmd: [
        `node -e "fetch('https://example.com',{signal:AbortSignal.timeout(4000)}).then(r=>console.log('BLOCKED_SITE:'+r.status)).catch(e=>console.log('BLOCKED_ERR:'+(e.cause?.message||e.message)))"`,
        `node -e "fetch('https://registry.npmjs.org/-/ping',{signal:AbortSignal.timeout(6000)}).then(r=>console.log('ALLOWED_SITE:'+r.status)).catch(e=>console.log('ALLOWED_ERR:'+(e.cause?.message||e.message)))"`,
      ].join('\n'),
      workspaceDir: wsB,
      projectNetworkEnabled: true,
      env: {},
      timeoutMs: 20_000,
      envOverride: allowEnv,
    });
    assert.equal(allowProbe.networkMode, 'allowlist');
    const infoAllow = manager.getActiveContainerInfo(projB);
    assert.ok(infoAllow);
    assert.match(getDockerNetworkMode(infoAllow.containerName), /^carmen-free-int-/);
    assert.match(allowProbe.stdout, /BLOCKED_ERR:.*403|BLOCKED_SITE:403|BLOCKED_ERR:/, `Expected example.com blocked, got:\n${allowProbe.output}`);
    if (/ALLOWED_SITE:200/.test(allowProbe.stdout)) {
      assert.match(allowProbe.stdout, /ALLOWED_SITE:200/);
    } else {
      t.diagnostic(`Allowlisted upstream fetch note (host network may restrict egress): ${allowProbe.stdout}`);
    }

    // 4) Memory limit OOM kill detection & explicit OOM log
    const oomEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      CARMEN_SANDBOX_CONTAINER_MEM_LIMIT: '64m',
    };
    const oomRes = await manager.execCommandAsync({
      projectId: projOom,
      cmd: `node -e "const a=[]; while(true){ a.push(Buffer.alloc(1024*1024)); }"`,
      workspaceDir: wsA,
      projectNetworkEnabled: false,
      env: {},
      timeoutMs: 15_000,
      envOverride: oomEnv,
    });
    assert.equal(oomRes.ok, false, 'OOM allocation must fail');
    assert.equal(oomRes.oomKilled, true, `Expected oomKilled=true, got exit=${oomRes.exitCode}, out=${oomRes.output}`);
    assert.match(oomRes.output, /OOM/i);

    // 5) Periodic idle reset: container removed after idle timeout, clean container recreated on next command
    const idleEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      CARMEN_SANDBOX_CONTAINER_IDLE_MS: '300',
    };
    const idle1 = await manager.execCommandAsync({
      projectId: projIdle,
      cmd: 'echo marker > /tmp/idle-marker.txt && cat /tmp/idle-marker.txt',
      workspaceDir: wsA,
      projectNetworkEnabled: false,
      env: {},
      timeoutMs: 10_000,
      envOverride: idleEnv,
    });
    assert.equal(idle1.ok, true);
    assert.match(idle1.stdout, /marker/);
    assert.equal(dockerContainerExists(idle1.containerName), true);

    await new Promise((r) => setTimeout(r, 400));
    const swept = await manager.sweepIdleContainersAsync(Date.now(), idleEnv);
    assert.ok(swept.includes(projIdle), `Expected ${projIdle} to be swept, got ${JSON.stringify(swept)}`);
    assert.equal(dockerContainerExists(idle1.containerName), false, 'Swept idle container must be removed from Docker');

    const idle2 = await manager.execCommandAsync({
      projectId: projIdle,
      cmd: 'test -f /tmp/idle-marker.txt && echo STALE || echo CLEAN',
      workspaceDir: wsA,
      projectNetworkEnabled: false,
      env: {},
      timeoutMs: 10_000,
      envOverride: idleEnv,
    });
    assert.equal(idle2.ok, true);
    assert.notEqual(idle2.containerId, idle1.containerId, 'Next command must create a brand-new container');
    assert.match(idle2.stdout, /CLEAN/, 'Recreated container must have clean /tmp');
  } finally {
    await manager.stopAllContainersAsync();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('Stage 4A domain allowlist proxy permits only allowlisted domains and rejects others with 403', async () => {
  const proxy = await startDomainAllowlistProxy({
    allowedDomains: ['allowed.example'],
    bindHost: '127.0.0.1',
    requireProxyAuth: true,
    lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  try {
    const parsed = new URL(proxy.url);
    const basic = Buffer.from(`${parsed.username}:${parsed.password}`).toString('base64');

    // Unauthenticated request -> 407
    const unauth = await new Promise<string>((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: proxy.port }, () => {
        sock.write('CONNECT allowed.example:443 HTTP/1.1\r\nHost: allowed.example:443\r\n\r\n');
      });
      let out = '';
      sock.on('data', (c: Buffer) => (out += c.toString('utf8')));
      sock.on('end', () => resolve(out));
      sock.on('error', reject);
    });
    assert.ok(unauth.startsWith('HTTP/1.1 407'), `Expected 407 without auth, got: ${unauth}`);

    // Disallowed domain via CONNECT -> 403
    const denied = await new Promise<string>((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: proxy.port }, () => {
        sock.write(
          `CONNECT blocked.example:443 HTTP/1.1\r\nHost: blocked.example:443\r\nProxy-Authorization: Basic ${basic}\r\n\r\n`
        );
      });
      let out = '';
      sock.on('data', (c: Buffer) => (out += c.toString('utf8')));
      sock.on('end', () => resolve(out));
      sock.on('error', reject);
    });
    assert.ok(denied.startsWith('HTTP/1.1 403'), `Expected 403 for blocked domain, got: ${denied}`);
  } finally {
    await proxy.close();
  }
});
