import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from '../db';
import {
  buildContainerRunArgs,
  chownDirectorySafe,
  detectSandboxIsolation,
  getSandboxProcessLimit,
  getSandboxResourceLimits,
  processRegistry,
  resolveContainerExecutable,
  spawnIsolatedProcess,
  terminateProcessTree,
  type IsolatedSpawnOptions,
} from './isolation';
import { computeRuntimeResourceBudget, readContainerCgroupLimits } from './resourceBudget';
import { formatNpmInstallDiagnostics, resolveSandboxInstallCaConfig } from './sandbox';

function getOsIsolationSkipReason(): string | null {
  const caps = detectSandboxIsolation(true);
  if (caps.osLevelIsolation) return null;
  return `BLOCKED: OS-level sandbox isolation unavailable in this environment (driver=${caps.driver}, docker=${caps.dockerAvailable}, podman=${caps.podmanAvailable}, linuxNamespaces=${caps.linuxNamespacesAvailable})`;
}

function runIsolated(
  opts: IsolatedSpawnOptions,
  signal?: AbortSignal
): Promise<{ ok: boolean; cancelled: boolean; exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const handle = spawnIsolatedProcess(opts);
    let stdout = '';
    let stderr = '';
    let cancelled = false;

    const onAbort = () => {
      cancelled = true;
      handle.terminate('Aborted by test');
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    handle.child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    handle.child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    handle.child.once('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        ok: code === 0 && !cancelled,
        cancelled,
        exitCode: code,
        stdout,
        stderr,
      });
    });

    handle.child.once('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        ok: false,
        cancelled,
        exitCode: 1,
        stdout,
        stderr: stderr + err.message,
      });
    });
  });
}

test('Isolation capabilities accurately detect real OS-level isolation on Linux host', () => {
  const caps = detectSandboxIsolation(true);
  assert.ok(['docker', 'podman', 'linux-namespace', 'restricted-host'].includes(caps.driver));
  if (caps.driver === 'linux-namespace') {
    assert.equal(caps.osLevelIsolation, true);
    assert.equal(caps.filesystemIsolated, true);
    assert.equal(caps.pidIsolated, true);
    assert.equal(caps.networkIsolated, true);
  }
});

test('Real OS-level sandbox isolates PID, masks host DATA_DIR & source files, blocks network, and strips secrets', async (t) => {
  const skipReason = getOsIsolationSkipReason();
  if (skipReason) {
    t.skip(skipReason);
    return;
  }

  const caps = detectSandboxIsolation();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-iso-test-'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-iso-tmp-'));
  const prevMaster = process.env.CARMEN_MASTER_KEY;
  process.env.CARMEN_MASTER_KEY = 'super-secret-master-key-must-never-leak';

  try {
    const hostServerPath = path.resolve(process.cwd(), 'server.ts');
    const hostDbPath = path.resolve(DATA_DIR, 'carmen.db');
    const scriptPath = path.join(workDir, 'probe.mjs');
    fs.writeFileSync(
      scriptPath,
      [
        'import fs from "node:fs";',
        'let pid1Cmdline = null;',
        'try {',
        '  pid1Cmdline = fs.readFileSync("/proc/1/cmdline", "utf8").replace(/\\0+/g, " ").trim();',
        '} catch {',
        '  pid1Cmdline = null;',
        '}',
        'let procPids = [];',
        'try {',
        '  procPids = fs',
        '    .readdirSync("/proc")',
        '    .filter((entry) => /^\\d+$/.test(entry))',
        '    .map((entry) => Number(entry));',
        '} catch {',
        '  procPids = [];',
        '}',
        'const result = {',
        '  pid: process.pid,',
        '  ppid: process.ppid,',
        '  pid1Cmdline,',
        '  procPids,',
        '  hasMasterKey: Boolean(process.env.CARMEN_MASTER_KEY),',
        `  canReadHostServer: fs.existsSync(${JSON.stringify(hostServerPath)}),`,
        `  canReadHostDb: fs.existsSync(${JSON.stringify(hostDbPath)}),`,
        '  cwdReadable: fs.existsSync("probe.mjs"),',
        '};',
        'console.log(JSON.stringify(result));',
      ].join('\n'),
      'utf8'
    );

    const safeEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      NODE_ENV: 'development',
    };

    const res = await runIsolated({
      projectId: 'iso_probe_1',
      bin: process.execPath,
      args: ['probe.mjs'],
      workspaceDir: workDir,
      tmpDir,
      env: safeEnv,
      allowNetwork: false,
      timeoutMs: 10_000,
    });

    assert.equal(res.ok, true, `Isolated execution failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim()) as {
      pid: number;
      ppid: number;
      pid1Cmdline: string | null;
      procPids: number[];
      hasMasterKey: boolean;
      canReadHostServer: boolean;
      canReadHostDb: boolean;
      cwdReadable: boolean;
    };

    assert.equal(parsed.hasMasterKey, false, 'Host CARMEN_MASTER_KEY must never enter child env');
    assert.equal(parsed.cwdReadable, true, 'Project workspace files must be accessible');

    if (caps.osLevelIsolation) {
      if (!caps.pidIsolated) {
        await t.test('PID namespace isolation', (st) => {
          st.skip(`PID namespace isolation is not active for sandbox driver=${caps.driver}`);
        });
      } else if (caps.driver === 'docker' || caps.driver === 'podman') {
        // Container driver runs with `--init` (docker-init/tini/catatonit) as PID 1 inside
        // an isolated PID namespace so zombies are reaped and signals propagate cleanly;
        // the user entrypoint executes as a direct child of PID 1 (e.g. PID 7).
        const initOwnsPid1 =
          parsed.ppid === 1 &&
          typeof parsed.pid1Cmdline === 'string' &&
          parsed.pid1Cmdline.includes('probe.mjs') &&
          /(?:docker-init|\/init\b|tini|catatonit)/i.test(parsed.pid1Cmdline);
        assert.ok(
          parsed.pid === 1 || initOwnsPid1,
          `Container process must run in isolated PID namespace (PID 1 or child of --init PID 1); got pid=${parsed.pid}, ppid=${parsed.ppid}, pid1Cmdline=${JSON.stringify(parsed.pid1Cmdline)}`
        );
        assert.ok(
          parsed.procPids.includes(1) && parsed.procPids.includes(parsed.pid) && parsed.procPids.length <= 4,
          `Container /proc must only expose isolated namespace PIDs; got ${JSON.stringify(parsed.procPids)}`
        );
        if (process.pid !== 1 && process.pid !== parsed.pid) {
          assert.equal(
            parsed.procPids.includes(process.pid),
            false,
            `Host test runner PID ${process.pid} must not be visible inside isolated container PID namespace`
          );
        }
      } else {
        assert.equal(parsed.pid, 1, 'Process must run in isolated PID namespace (PID 1)');
        assert.ok(
          parsed.procPids.includes(1) && parsed.procPids.length <= 4,
          `Isolated PID namespace /proc must hide host processes; got ${JSON.stringify(parsed.procPids)}`
        );
      }
      assert.equal(parsed.canReadHostServer, false, 'Host server.ts must be masked inside namespace');
      assert.equal(parsed.canReadHostDb, false, 'Host SQLite database must be masked inside namespace');
    }

    // Verify network isolation blocks loopback/metadata requests when allowNetwork=false
    if (caps.networkIsolated) {
      const netScript = path.join(workDir, 'net_probe.mjs');
      fs.writeFileSync(
        netScript,
        `fetch('http://127.0.0.1:3000/api/auth/session', { signal: AbortSignal.timeout(1500) })
          .then((r) => console.log('REACHABLE:' + r.status))
          .catch((e) => console.log('BLOCKED:' + (e.cause?.code || e.code || e.name)));\n`,
        'utf8'
      );
      const netRes = await runIsolated({
        projectId: 'iso_probe_net',
        bin: process.execPath,
        args: ['net_probe.mjs'],
        workspaceDir: workDir,
        tmpDir,
        env: safeEnv,
        allowNetwork: false,
        timeoutMs: 10_000,
      });
      assert.match(netRes.stdout, /BLOCKED:/, `Expected network isolation to block host loopback, got: ${netRes.stdout}`);
    }
  } finally {
    if (prevMaster === undefined) delete process.env.CARMEN_MASTER_KEY;
    else process.env.CARMEN_MASTER_KEY = prevMaster;
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Process lifecycle cancellation terminates child and grandchild processes with zero surviving orphans', async (t) => {
  const skipReason = getOsIsolationSkipReason();
  if (skipReason) {
    t.skip(skipReason);
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-orphan-test-'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-orphan-tmp-'));
  const pidFile = path.join(workDir, 'grandchild.pid');
  const ac = new AbortController();
  let runPromise: Promise<{ ok: boolean; cancelled: boolean; exitCode: number | null; stdout: string; stderr: string }> | null =
    null;

  try {
    const spawnerScript = path.join(workDir, 'spawn_tree.mjs');
    fs.writeFileSync(
      spawnerScript,
      [
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        'fs.writeFileSync("grandchild.pid", String(gc.pid));',
        'console.log("SPAWNED:" + gc.pid);',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8'
    );

    let earlyError: unknown = null;
    runPromise = runIsolated(
      {
        projectId: 'iso_orphan_1',
        bin: process.execPath,
        args: ['spawn_tree.mjs'],
        workspaceDir: workDir,
        tmpDir,
        env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
        allowNetwork: false,
        timeoutMs: 15_000,
      },
      ac.signal
    );
    // Attach immediate rejection handler so early spawn errors never trigger unhandledRejection while polling
    runPromise.catch((err) => {
      earlyError = err;
    });

    // Wait up to 8s for grandchild PID file to appear (accounts for container startup overhead)
    const deadline = Date.now() + 8000;
    while (!earlyError && !fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (earlyError) {
      throw earlyError;
    }

    assert.equal(fs.existsSync(pidFile), true, 'Grandchild PID file should have been written');
    assert.ok(processRegistry.listAllProcesses().some((p) => p.projectId === 'iso_orphan_1'));

    // Abort and verify process group + PID namespace cleans up completely
    ac.abort();
    const result = await runPromise;
    assert.equal(result.ok, false);
    assert.equal(result.cancelled, true);

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(processRegistry.listAllProcesses().some((p) => p.projectId === 'iso_orphan_1'), false);

    // On non-PID-namespace fallback, also verify the host PID is dead
    const caps = detectSandboxIsolation();
    if (!caps.pidIsolated) {
      const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (gcPid > 1) {
        let alive = false;
        try {
          process.kill(gcPid, 0);
          alive = true;
        } catch {
          alive = false;
        }
        assert.equal(alive, false, `Grandchild PID ${gcPid} must not survive cancellation`);
      }
    }
  } finally {
    if (!ac.signal.aborted) {
      ac.abort();
    }
    processRegistry.terminateAll();
    if (runPromise) {
      await runPromise.catch(() => {});
    }
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('chownDirectorySafe keeps in-workspace symlinks (node_modules/.bin) and removes escaping ones', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-chown-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-outside-'));
  try {
    fs.mkdirSync(path.join(root, 'node_modules', 'vite', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '// vite');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync('../vite/bin/vite.js', path.join(root, 'node_modules', '.bin', 'vite'));
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape-abs'));
    fs.symlinkSync('../' + path.basename(outside), path.join(root, 'escape-rel'));
    fs.symlinkSync('missing-target', path.join(root, 'dangling'));

    const uid = process.getuid ? process.getuid() : 0;
    const gid = process.getgid ? process.getgid() : 0;
    chownDirectorySafe(root, uid, gid);

    assert.ok(fs.lstatSync(path.join(root, 'node_modules', '.bin', 'vite')).isSymbolicLink(), '.bin/vite must survive');
    assert.equal(fs.readFileSync(path.join(root, 'node_modules', '.bin', 'vite'), 'utf8'), '// vite');
    assert.throws(() => fs.lstatSync(path.join(root, 'escape-abs')));
    assert.throws(() => fs.lstatSync(path.join(root, 'escape-rel')));
    assert.throws(() => fs.lstatSync(path.join(root, 'dangling')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('getSandboxResourceLimits and buildContainerRunArgs enforce CPU/RAM quotas, dropped capabilities, and single-tenant mount', () => {
  const defaults = getSandboxResourceLimits({});
  assert.equal(defaults.cpuLimit, 0.5);
  assert.equal(defaults.memoryLimitMb, 512);

  const custom = getSandboxResourceLimits({ SANDBOX_MAX_CPU: '1.25', SANDBOX_MAX_MEMORY_MB: '768' });
  assert.equal(custom.cpuLimit, 1.25);
  assert.equal(custom.memoryLimitMb, 768);

  const args = buildContainerRunArgs({
    containerName: 'carmen-sb-prj_test-1',
    projectId: 'prj_test',
    workspaceDir: '/tmp/sandboxes/prj_test/workspace',
    image: 'node:22-alpine',
    bin: 'npm',
    args: ['run', 'build'],
    env: { NODE_ENV: 'production' },
    allowNetwork: false,
    cpuLimit: custom.cpuLimit,
    memoryLimitMb: custom.memoryLimitMb,
  });

  assert.ok(args.includes('--init'), 'Container must run --init as PID 1 reaper inside isolated PID namespace');
  assert.equal(
    args.some((a) => a === '--pid=host' || a.startsWith('--pid=host')),
    false,
    'Container must never share host PID namespace'
  );
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--cap-drop=ALL'));
  assert.ok(args.includes('--security-opt=no-new-privileges:true'));
  assert.equal(args.includes('--privileged'), false);
  assert.ok(args.includes('--cpus=1.25'));
  assert.ok(args.includes('--memory=768m'));
  const netIdx = args.indexOf('--network');
  assert.ok(netIdx >= 0 && args[netIdx + 1] === 'none');
  const userIdx = args.indexOf('--user');
  assert.ok(userIdx >= 0, 'Container must explicitly specify --user');
  assert.match(args[userIdx + 1], /^\d+:\d+$/);
  assert.notEqual(args[userIdx + 1], '0:0', 'Container must never drop into root 0:0');
  assert.ok(args.some((a) => a.startsWith('/tmp:rw,nosuid,') && a.includes('uid=')), 'tmpfs must align uid');
  assert.ok(args.some((a) => a.endsWith(':/workspace:rw')));
  assert.equal(args.some((a) => a.includes('docker.sock')), false);
});

test('getSandboxProcessLimit defaults to 128, validates bounds (16-4096), and applies to container args', () => {
  assert.equal(getSandboxProcessLimit({}), 128);
  assert.equal(getSandboxProcessLimit({ SANDBOX_MAX_PROCS: '256' }), 256);
  assert.equal(getSandboxProcessLimit({ SANDBOX_MAX_PROCS: '16' }), 16);
  assert.equal(getSandboxProcessLimit({ SANDBOX_MAX_PROCS: '4096' }), 4096);
  assert.equal(getSandboxProcessLimit({ SANDBOX_MAX_PROCS: '4' }), 128);
  assert.equal(getSandboxProcessLimit({ SANDBOX_MAX_PROCS: '99999' }), 128);
  assert.equal(getSandboxProcessLimit({ SANDBOX_MAX_PROCS: 'invalid' }), 128);

  const args = buildContainerRunArgs({
    containerName: 'carmen-sb-procs-1',
    projectId: 'prj_procs',
    workspaceDir: '/tmp/sandboxes/prj_procs/workspace',
    image: 'node:22-alpine',
    bin: 'npm',
    args: ['run', 'build'],
    env: { NODE_ENV: 'production' },
  });
  assert.ok(args.includes(`--pids-limit=${getSandboxProcessLimit()}`));
});

test('spawnIsolatedProcess fails closed when OS isolation is unavailable or forced to restricted-host', async () => {
  const prevDriver = process.env.CARMEN_SANDBOX_DRIVER;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-failclosed-'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-failclosed-tmp-'));
  try {
    process.env.CARMEN_SANDBOX_DRIVER = 'restricted-host';
    const caps = detectSandboxIsolation(true);
    assert.equal(caps.driver, 'restricted-host');
    assert.equal(caps.osLevelIsolation, false);
    assert.equal(caps.pidLimitEnforced, false);
    assert.equal(caps.resourceQuotasEnforced, false);

    assert.throws(
      () =>
        spawnIsolatedProcess({
          projectId: 'iso_failclosed_1',
          bin: process.execPath,
          args: ['-e', 'console.log("should-not-run")'],
          workspaceDir: workDir,
          tmpDir,
          env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
          allowNetwork: false,
          timeoutMs: 5_000,
        }),
      (err: unknown) =>
        err instanceof Error && (err as Error & { code?: string }).code === 'SANDBOX_ISOLATION_UNAVAILABLE'
    );

    const ac = new AbortController();
    await assert.rejects(
      () =>
        runIsolated(
          {
            projectId: 'iso_failclosed_2',
            bin: process.execPath,
            args: ['-e', 'console.log("should-not-run")'],
            workspaceDir: workDir,
            tmpDir,
            env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
            allowNetwork: false,
            timeoutMs: 5_000,
          },
          ac.signal
        ),
      (err: unknown) =>
        err instanceof Error && (err as Error & { code?: string }).code === 'SANDBOX_ISOLATION_UNAVAILABLE'
    );
    assert.equal(processRegistry.listAllProcesses().some((p) => p.projectId.startsWith('iso_failclosed_')), false);
  } finally {
    if (prevDriver === undefined) delete process.env.CARMEN_SANDBOX_DRIVER;
    else process.env.CARMEN_SANDBOX_DRIVER = prevDriver;
    detectSandboxIsolation(true);
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readContainerCgroupLimits parses cgroup v2/v1 bounds and computeRuntimeResourceBudget scales safely below hardcoded floors', () => {
  const v2 = readContainerCgroupLimits((p) => {
    if (p === '/sys/fs/cgroup/memory.max') return String(512 * 1024 * 1024);
    if (p === '/sys/fs/cgroup/cpu.max') return '100000 100000';
    return null;
  });
  assert.equal(v2.memoryBytes, 512 * 1024 * 1024);
  assert.equal(v2.cpuCores, 1);

  const v1 = readContainerCgroupLimits((p) => {
    if (p === '/sys/fs/cgroup/memory/memory.limit_in_bytes') return String(1024 * 1024 * 1024);
    if (p === '/sys/fs/cgroup/cpu/cpu.cfs_quota_us') return '150000';
    if (p === '/sys/fs/cgroup/cpu/cpu.cfs_period_us') return '100000';
    return null;
  });
  assert.equal(v1.memoryBytes, 1024 * 1024 * 1024);
  assert.equal(v1.cpuCores, 1.5);

  // Sentinel unlimited values ("max" or >=1e15) resolve to null
  const unlimited = readContainerCgroupLimits((p) => {
    if (p === '/sys/fs/cgroup/memory.max') return 'max';
    if (p === '/sys/fs/cgroup/cpu.max') return 'max 100000';
    return null;
  });
  assert.equal(unlimited.memoryBytes, null);
  assert.equal(unlimited.cpuCores, null);

  // Tight 512 MiB container with 180 MiB RSS pressure scales session limit < 5 (no hardcoded floor of 5)
  const tightBudget = computeRuntimeResourceBudget(
    {},
    {
      cpuCount: 8,
      totalMemoryBytes: 16 * 1024 * 1024 * 1024,
      freeMemoryBytes: 8 * 1024 * 1024 * 1024,
      rssBytes: 180 * 1024 * 1024,
      cgroupLimits: v2,
    }
  );
  assert.equal(tightBudget.containerAware, true);
  assert.equal(tightBudget.cgroupMemoryLimitMb, 512);
  assert.equal(tightBudget.hostTotalMemoryMb, 512);
  assert.equal(tightBudget.hostCpuCount, 1);
  assert.ok(tightBudget.maxConcurrentAgentSessions >= 1 && tightBudget.maxConcurrentAgentSessions <= 2);
  assert.equal(tightBudget.maxConcurrentSandboxes, 1);
});

test('resolveContainerExecutable and buildContainerRunArgs normalize host absolute binaries for OCI images', () => {
  assert.equal(resolveContainerExecutable(process.execPath), 'node');
  assert.equal(resolveContainerExecutable('/opt/hostedtoolcache/node/22.14.0/x64/bin/node'), 'node');
  assert.equal(resolveContainerExecutable('/usr/local/bin/npm'), 'npm');
  assert.equal(resolveContainerExecutable('npx'), 'npx');

  const args = buildContainerRunArgs({
    containerName: 'carmen-sb-bin-1',
    projectId: 'prj_bin',
    workspaceDir: '/tmp/sandboxes/prj_bin/workspace',
    image: 'node:22-alpine',
    bin: '/opt/hostedtoolcache/node/22.14.0/x64/bin/node',
    args: ['probe.mjs'],
    env: { PATH: '/opt/hostedtoolcache/node/22.14.0/x64/bin:/usr/bin', NODE_ENV: 'test' },
  });
  const imageIdx = args.indexOf('node:22-alpine');
  assert.ok(imageIdx >= 0);
  assert.equal(args[imageIdx + 1], 'node', 'Container entrypoint must use bare "node", never host absolute path');
  assert.equal(args[imageIdx + 2], 'probe.mjs');
  assert.equal(args.some((a) => a.startsWith('PATH=')), false, 'Host PATH must never be forwarded into container');
});

test('terminateProcessTree kills detached grandchildren in separate sessions/PGIDs with zero surviving orphans', async () => {
  const { spawn } = await import('node:child_process');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-detached-gc-'));
  const pidFile = path.join(workDir, 'detached-gc.pid');

  try {
    const child = spawn(
      process.execPath,
      [
        '-e',
        [
          'const { spawn } = require("node:child_process");',
          'const fs = require("node:fs");',
          'const gc = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);"], { detached: true, stdio: "ignore" });',
          'fs.writeFileSync(process.argv[1], String(gc.pid));',
          'setInterval(() => {}, 1000);',
        ].join(' '),
        pidFile,
      ],
      { detached: true, stdio: 'ignore' }
    );

    const deadline = Date.now() + 4000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(fs.existsSync(pidFile), true, 'Detached grandchild PID file must be written');
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(gcPid > 1);

    // Wait briefly so detached grandchild installs its SIGTERM trap
    await new Promise((r) => setTimeout(r, 100));

    // Terminate with short graceMs so SIGKILL escalation kills the SIGTERM-ignoring detached grandchild
    terminateProcessTree(child, { graceMs: 150 });
    await new Promise((r) => setTimeout(r, 400));

    let alive = false;
    try {
      process.kill(gcPid, 0);
      alive = true;
      try {
        const statText = fs.readFileSync(`/proc/${gcPid}/stat`, 'utf8');
        const lastParen = statText.lastIndexOf(')');
        if (lastParen !== -1) {
          const procState = statText.slice(lastParen + 1).trim().charAt(0);
          if (procState === 'Z' || procState === 'X') {
            alive = false;
          }
        }
      } catch {
        // /proc may not exist on non-Linux hosts or process exited between checks; keep kill(0) result
      }
    } catch {
      alive = false;
    }
    assert.equal(alive, false, `Detached grandchild PID ${gcPid} must be terminated cleanly`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Resource budget enforces cgroup v2/v1 CPU & memory caps, process limits, AsyncSemaphore bounds/timeouts, and preview idle/concurrency limits', async () => {
  const { AsyncSemaphore, computeRuntimeResourceBudget, readContainerCgroupLimits } = await import('./resourceBudget');
  const { getMaxConcurrentPreviewsPerUser, getPreviewIdleTimeoutMs } = await import('./preview');

  // 1. Cgroup v2 parsing
  const v2 = readContainerCgroupLimits((p) => {
    if (p === '/sys/fs/cgroup/memory.max') return String(1024 * 1024 * 1024); // 1 GiB
    if (p === '/sys/fs/cgroup/cpu.max') return '150000 100000'; // 1.5 cores
    return null;
  });
  assert.equal(v2.memoryBytes, 1024 * 1024 * 1024);
  assert.equal(v2.cpuCores, 1.5);

  // 2. Cgroup v1 parsing fallback
  const v1 = readContainerCgroupLimits((p) => {
    if (p === '/sys/fs/cgroup/memory/memory.limit_in_bytes') return String(512 * 1024 * 1024);
    if (p === '/sys/fs/cgroup/cpu/cpu.cfs_quota_us') return '200000';
    if (p === '/sys/fs/cgroup/cpu/cpu.cfs_period_us') return '100000';
    return null;
  });
  assert.equal(v1.memoryBytes, 512 * 1024 * 1024);
  assert.equal(v1.cpuCores, 2);

  // 3. computeRuntimeResourceBudget respects container cgroup ceilings and bounded env overrides
  const constrained = computeRuntimeResourceBudget(
    {
      SANDBOX_MAX_MEMORY_MB: '256',
      SANDBOX_MAX_CPU: '1',
      SANDBOX_MAX_PROCS: '48',
    },
    {
      cpuCount: 16,
      totalMemoryBytes: 32 * 1024 * 1024 * 1024,
      freeMemoryBytes: 16 * 1024 * 1024 * 1024,
      rssBytes: 120 * 1024 * 1024,
      cgroupLimits: { memoryBytes: 1024 * 1024 * 1024, cpuCores: 2 },
    }
  );
  assert.equal(constrained.containerAware, true);
  assert.equal(constrained.hostTotalMemoryMb, 1024);
  assert.equal(constrained.hostCpuCount, 2);
  assert.equal(constrained.sandboxMemoryPerProcessMb, 256);
  assert.equal(constrained.sandboxCpuPerProcess, 1);
  assert.equal(constrained.sandboxMaxProcsPerProcess, 48);
  assert.ok(constrained.maxConcurrentSandboxes >= 1 && constrained.maxConcurrentSandboxes <= 4);
  assert.ok(constrained.maxConcurrentAgentSessions >= 1);

  // 4. AsyncSemaphore enforces bounded concurrency, FIFO release, abort, and timeout
  const sem = new AsyncSemaphore(() => 1);
  const rel1 = await sem.acquire();
  assert.deepEqual(sem.getStats(), { active: 1, queued: 0, maxConcurrent: 1 });

  await assert.rejects(
    () => sem.acquire({ timeoutMs: 40 }),
    /antrean eksekusi sandbox melebihi batas tunggu/i
  );

  const ac = new AbortController();
  const queuedPromise = sem.acquire({ signal: ac.signal });
  assert.equal(sem.getStats().queued, 1);
  ac.abort();
  await assert.rejects(() => queuedPromise, /dibatalkan/i);
  assert.equal(sem.getStats().queued, 0);

  let acquiredSecond = false;
  const secondPromise = sem.acquire().then((rel2) => {
    acquiredSecond = true;
    return rel2;
  });
  assert.equal(acquiredSecond, false);
  rel1();
  const rel2 = await secondPromise;
  assert.equal(acquiredSecond, true);
  rel2();
  assert.deepEqual(sem.getStats(), { active: 0, queued: 0, maxConcurrent: 1 });

  // 5. Preview idle timeout and per-user concurrent preview limits stay bounded
  assert.equal(getPreviewIdleTimeoutMs({}), 900_000);
  assert.equal(getPreviewIdleTimeoutMs({ PREVIEW_IDLE_TIMEOUT_MS: '120000' }), 120_000);
  assert.equal(getPreviewIdleTimeoutMs({ PREVIEW_IDLE_TIMEOUT_MS: 'invalid' }), 900_000);
  assert.equal(getPreviewIdleTimeoutMs({ PREVIEW_IDLE_TIMEOUT_MS: '500' }), 900_000);
  assert.equal(getMaxConcurrentPreviewsPerUser({}), 3);
  assert.equal(getMaxConcurrentPreviewsPerUser({ PREVIEW_MAX_CONCURRENT_PER_USER: '5' }), 5);
  assert.equal(getMaxConcurrentPreviewsPerUser({ PREVIEW_MAX_CONCURRENT_PER_USER: '0' }), 3);
  assert.equal(getMaxConcurrentPreviewsPerUser({ PREVIEW_MAX_CONCURRENT_PER_USER: '999' }), 3);
});

test('Container bridge sandbox adds host-gateway only when allowNetwork=true and egress proxy enforces Proxy-Authorization', async () => {
  const { startRegistryEgressProxy } = await import('./egressProxy');
  const net = await import('node:net');

  const offlineArgs = buildContainerRunArgs({
    projectId: 'p_net_off',
    containerName: 'carmen-test-off',
    image: 'node:22-alpine',
    workspaceDir: '/tmp',
    bin: 'node',
    args: ['-v'],
    env: {},
    allowNetwork: false,
  });
  assert.equal(offlineArgs.includes('--add-host'), false, 'Offline containers must not get host-gateway mapping');

  const onlineArgs = buildContainerRunArgs({
    projectId: 'p_net_on',
    containerName: 'carmen-test-on',
    image: 'node:22-alpine',
    workspaceDir: '/tmp',
    bin: 'npm',
    args: ['install'],
    env: {},
    allowNetwork: true,
  });
  const addHostIdx = onlineArgs.indexOf('--add-host');
  assert.ok(addHostIdx !== -1 && onlineArgs[addHostIdx + 1] === 'host.docker.internal:host-gateway');

  // Verify Proxy-Authorization is enforced when requireProxyAuth is enabled
  const proxy = await startRegistryEgressProxy({
    bindHost: '127.0.0.1',
    advertisedHost: '127.0.0.1',
    requireProxyAuth: true,
    lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  try {
    const parsedUrl = new URL(proxy.url);
    assert.equal(parsedUrl.username, 'carmen');
    assert.ok(parsedUrl.password.length >= 32, 'Proxy password must be cryptographically random');

    // Unauthenticated CONNECT must return 407 Proxy Authentication Required
    const unauthReply = await new Promise<string>((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: proxy.port }, () => {
        sock.write('CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n');
      });
      let data = '';
      sock.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.ok(unauthReply.startsWith('HTTP/1.1 407'), `Expected 407 without auth, got: ${unauthReply}`);

    // Authenticated CONNECT to private/loopback IP still gets blocked with 403 (SSRF protection intact!)
    const basic = Buffer.from(`${parsedUrl.username}:${parsedUrl.password}`, 'utf8').toString('base64');
    const authReply = await new Promise<string>((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: proxy.port }, () => {
        sock.write(
          `CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\nProxy-Authorization: Basic ${basic}\r\n\r\n`
        );
      });
      let data = '';
      sock.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.ok(authReply.startsWith('HTTP/1.1 403'), `Expected 403 for private IP after valid auth, got: ${authReply}`);
  } finally {
    await proxy.close();
  }
});

test('Linux-namespace network isolation brings lo interface UP so 127.0.0.1 loopback works while external network stays isolated', async (t) => {
  const prevDriver = process.env.CARMEN_SANDBOX_DRIVER;
  process.env.CARMEN_SANDBOX_DRIVER = 'linux-namespace';
  try {
    const caps = detectSandboxIsolation(true);
    if (caps.driver !== 'linux-namespace' || !caps.osLevelIsolation) {
      t.skip(`BLOCKED: linux-namespace unavailable (driver=${caps.driver})`);
      return;
    }
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-lo-reg-ws-'));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-lo-reg-tmp-'));
    try {
      const res = await runIsolated({
        projectId: 'prj_lo_reg',
        bin: process.execPath,
        args: [
          '-e',
          'const http=require("http"); const s=http.createServer((q,r)=>r.end("LOOPBACK_OK")); s.listen(0,"127.0.0.1",()=>{ const p=s.address().port; http.get("http://127.0.0.1:"+p, r=>{ let b=""; r.on("data",c=>b+=c); r.on("end",()=>{ console.log(b); s.close(); }); }).on("error", e=>{ console.error(e.code, e.message); s.close(); process.exitCode=1; }); });',
        ],
        workspaceDir: workDir,
        tmpDir,
        env: { PATH: process.env.PATH || '/usr/bin:/bin' },
        allowNetwork: false,
        timeoutMs: 8000,
      });
      assert.equal(res.exitCode, 0, `Expected loopback to succeed in isolated netns, stderr=${res.stderr}`);
      assert.equal(res.stdout.trim(), 'LOOPBACK_OK');
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    if (prevDriver === undefined) delete process.env.CARMEN_SANDBOX_DRIVER;
    else process.env.CARMEN_SANDBOX_DRIVER = prevDriver;
    detectSandboxIsolation(true);
  }
});

test('vite.config.ts server.watch ignores runtime data/sandbox/artifact/dist/db directories', async () => {
  const prevDisableHmr = process.env.DISABLE_HMR;
  delete process.env.DISABLE_HMR;
  try {
    const mod = await import('../../vite.config');
    const factory = mod.default as unknown as (env: { mode: string; command: string }) => {
      server?: { watch?: { ignored?: string[] } | null };
    };
    const cfg = factory({ mode: 'development', command: 'serve' });
    const ignored = cfg.server?.watch?.ignored ?? [];
    for (const pattern of [
      '**/data/**',
      '**/artifacts/**',
      '**/sandbox/**',
      '**/sandboxes/**',
      '**/workspaces/**',
      '**/dist/**',
      '**/*.db',
      '**/*.db-wal',
      '**/*.db-shm',
    ]) {
      assert.ok(ignored.includes(pattern), `vite.config.ts watch.ignored must include ${pattern}`);
    }
  } finally {
    if (prevDisableHmr === undefined) delete process.env.DISABLE_HMR;
    else process.env.DISABLE_HMR = prevDisableHmr;
  }
});

test('ensureContainerImageReadyAsync deduplicates concurrent pulls and stripContainerPullProgressLines removes pull progress noise', async () => {
  const {
    ensureContainerImageReadyAsync,
    resetContainerImageCacheForTest,
    stripContainerPullProgressLines,
  } = await import('./isolation');

  resetContainerImageCacheForTest();
  let inspectCalls = 0;
  let pullCalls = 0;
  let pullingCallbacks = 0;

  const mockRunner = async (_driver: 'docker' | 'podman', args: string[]) => {
    if (args[0] === 'image' && args[1] === 'inspect') {
      inspectCalls += 1;
      return { ok: false, stdout: '', stderr: 'No such image', exitCode: 1 };
    }
    if (args[0] === 'pull') {
      pullCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, stdout: 'node:22-alpine', stderr: '', exitCode: 0 };
    }
    return { ok: false, stdout: '', stderr: 'unexpected', exitCode: 1 };
  };

  // 4 concurrent callers must share ONE inspect + ONE pull -q
  const results = await Promise.all(
    [1, 2, 3, 4].map(() =>
      ensureContainerImageReadyAsync({
        driver: 'docker',
        image: 'node:22-alpine',
        onPulling: () => {
          pullingCallbacks += 1;
        },
        runCli: mockRunner,
      })
    )
  );
  assert.equal(inspectCalls, 1, 'image inspect must run once across concurrent callers');
  assert.equal(pullCalls, 1, 'docker pull -q must run strictly once across concurrent callers');
  assert.ok(pullingCallbacks >= 1, 'onPulling status callback must fire');
  assert.ok(results.every((r) => r.ready && r.pulled));

  // Subsequent call hits ready cache without calling inspect or pull
  const cached = await ensureContainerImageReadyAsync({
    driver: 'docker',
    image: 'node:22-alpine',
    runCli: mockRunner,
  });
  assert.equal(cached.ready, true);
  assert.equal(cached.pulled, false);
  assert.equal(inspectCalls, 1);
  assert.equal(pullCalls, 1);

  // Pull failure returns SANDBOX_IMAGE_PULL_FAILED and does NOT cache ready
  resetContainerImageCacheForTest();
  const failed = await ensureContainerImageReadyAsync({
    driver: 'docker',
    image: 'node:nonexistent-tag',
    runCli: async (_d, args) =>
      args[0] === 'image'
        ? { ok: false, stdout: '', stderr: 'not found', exitCode: 1 }
        : { ok: false, stdout: '', stderr: 'Error response from daemon: manifest unknown', exitCode: 1 },
  });
  assert.equal(failed.ready, false);
  assert.match(failed.error || '', /SANDBOX_IMAGE_PULL_FAILED.*manifest unknown/i);

  // Pull progress lines stripped while real stderr errors are preserved
  const rawPullStderr = [
    "Unable to find image 'node:22-alpine' locally",
    '22-alpine: Pulling from library/node',
    '4abcf2066143: Pulling fs layer',
    '4abcf2066143: Downloading [===>] 1.2MB/5MB',
    '4abcf2066143: Pull complete',
    'Digest: sha256:0123456789abcdef',
    'Status: Downloaded newer image for node:22-alpine',
    'Error: Real application failure',
  ].join('\n');
  const stripped = stripContainerPullProgressLines(rawPullStderr);
  assert.equal(stripped.hadPullNoise, true);
  assert.equal(stripped.cleaned, 'Error: Real application failure');
  resetContainerImageCacheForTest();
});

test('Configurable tmpfs/install memory limits preserve container hardening and formatNpmInstallDiagnostics surfaces real npm error causes', async () => {
  const { getSandboxTmpfsSizeMb, getSandboxInstallMemoryLimitMb } = await import('./isolation');
  const { formatNpmInstallDiagnostics } = await import('./sandbox');

  // Defaults & env overrides
  assert.equal(getSandboxTmpfsSizeMb({}, false), 128);
  assert.equal(getSandboxTmpfsSizeMb({}, true), 384);
  assert.equal(getSandboxTmpfsSizeMb({ CARMEN_SANDBOX_TMPFS_SIZE_MB: '256' }, false), 256);
  assert.equal(getSandboxTmpfsSizeMb({ CARMEN_SANDBOX_INSTALL_TMPFS_SIZE_MB: '512' }, true), 512);
  assert.equal(getSandboxInstallMemoryLimitMb({}), 1024);
  assert.equal(getSandboxInstallMemoryLimitMb({ CARMEN_SANDBOX_INSTALL_MEMORY_MB: '2048' }), 2048);

  // Hardening flags remain intact with elevated tmpfs
  const args = buildContainerRunArgs({
    containerName: 'carmen-sbx-install-test',
    projectId: 'prj_install_test',
    workspaceDir: '/tmp/ws',
    image: 'node:22-alpine',
    bin: 'npm',
    args: ['install', '--ignore-scripts'],
    env: {},
    allowNetwork: true,
    tmpfsSizeMb: getSandboxTmpfsSizeMb({}, true),
    memoryLimitMb: getSandboxInstallMemoryLimitMb({}),
  });
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--cap-drop=ALL'));
  assert.ok(args.includes('--security-opt=no-new-privileges:true'));
  assert.ok(args.some((a) => a.includes('size=384m')));
  assert.ok(args.includes('--memory=1024m'));

  // Diagnostic extractor drops ephemeral container log path and surfaces ENOSPC / ERESOLVE causes
  const rawNpmErr = [
    'npm error code ENOSPC',
    'npm error syscall write',
    'npm error nospc Invalid response body while trying to fetch https://registry.npmjs.org/eslint: ENOSPC: no space left on device, write',
    'npm notice',
    'npm notice New major version of npm available! 10.9.9 -> 12.2.3',
    'npm error A complete log of this run can be found in: /tmp/.npm/_logs/2026-12-02T20_54_39_127Z-debug-0.log',
  ].join('\n');
  const diag = formatNpmInstallDiagnostics(rawNpmErr, '', 1);
  assert.match(diag, /ENOSPC/);
  assert.match(diag, /no space left on device/);
  assert.equal(diag.includes('A complete log of this run'), false);
  assert.equal(diag.includes('New major version of npm'), false);
});

test('backendRuntimeManager deduplicates in-flight dep installs, applies backoff/retry cap, prevents log spam, and resets on package.json change', async () => {
  const crypto = await import('node:crypto');
  const { setupPostgresTestEnv } = await import('../testing/postgresTestEnv');
  const pgEnv = await setupPostgresTestEnv('isolation_p7');
  const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
  const { sha256 } = await import('../security');
  const { backendRuntimeManager } = await import('./backendRuntime');

  await initDatabaseAsync();
  const suffix = crypto.randomBytes(5).toString('hex');
  const userId = `usr_br_p7_${suffix}`;
  const projectId = `prj_br_p7_${suffix}`;
  const now = new Date().toISOString();
  const pkgContent = JSON.stringify({ name: 'p7-backend', dependencies: { express: '^4.19.0' } });
  const srvContent = "import http from 'node:http'; http.createServer((q,r)=>r.end('ok')).listen(process.env.PORT || 3001);";

  await asyncDb.run(
    `INSERT INTO users (id, email, email_canonical, password_hash, name, locale, theme, created_at)
     VALUES (?, ?, ?, 'hash', 'P7 Tester', 'id', 'dark', ?)`,
    userId,
    `${userId}@example.com`,
    `${userId}@example.com`,
    now
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json, created_at, updated_at)
     VALUES (?, ?, 'P7 Backend', 'web', 'Node', '', '{}', ?, ?)`,
    projectId,
    userId,
    now,
    now
  );
  await asyncDb.run(
    `INSERT INTO project_files (id, project_id, path, content, hash, updated_at) VALUES (?, ?, 'package.json', ?, ?, ?)`,
    crypto.randomUUID(),
    projectId,
    pkgContent,
    sha256(pkgContent),
    now
  );
  await asyncDb.run(
    `INSERT INTO project_files (id, project_id, path, content, hash, updated_at) VALUES (?, ?, 'server/index.ts', ?, ?, ?)`,
    crypto.randomUUID(),
    projectId,
    srvContent,
    sha256(srvContent),
    now
  );

  let installCalls = 0;
  const failingInstaller = async () => {
    installCalls += 1;
    await new Promise((r) => setTimeout(r, 25));
    return {
      ok: false,
      installed: false,
      packageManager: 'npm' as const,
      missingPackages: ['express'],
      error: 'npm error code ENOSPC\nnpm error no space left on device\nnpm error A complete log of this run can be found in: /tmp/.npm/_logs/x.log',
    };
  };

  try {
    // 1. 5 concurrent calls -> strictly 1 install execution & 1 error log
    const burst = await Promise.all(
      [1, 2, 3, 4, 5].map(() =>
        backendRuntimeManager.ensureRunning(projectId, {
          requireRunnable: false,
          depInstaller: failingInstaller,
          backoffMs: 60,
          maxDepAttempts: 2,
        })
      )
    );
    assert.equal(installCalls, 1, 'Concurrent calls must share one in-flight install');
    assert.ok(burst.every((s) => s.status === 'error'));
    assert.match(burst[0].lastError || '', /ENOSPC/);
    assert.equal((burst[0].lastError || '').includes('A complete log of this run'), false);

    // 2. Immediate polling calls during backoff -> 0 extra installs and 0 log spam
    const logsAfterAttempt1 = backendRuntimeManager.getLogs(projectId).length;
    for (let i = 0; i < 6; i += 1) {
      await backendRuntimeManager.ensureRunning(projectId, {
        requireRunnable: false,
        depInstaller: failingInstaller,
        backoffMs: 60,
        maxDepAttempts: 2,
      });
    }
    assert.equal(installCalls, 1, 'Polling during backoff must not re-run dep install');
    assert.equal(backendRuntimeManager.getLogs(projectId).length, logsAfterAttempt1, 'Polling during backoff must not spam logs');

    // 3. After backoff expires, attempt 2 runs and exhausts maxDepAttempts=2; further calls stop permanently
    await new Promise((r) => setTimeout(r, 80));
    await backendRuntimeManager.ensureRunning(projectId, {
      requireRunnable: false,
      depInstaller: failingInstaller,
      backoffMs: 60,
      maxDepAttempts: 2,
    });
    assert.equal(installCalls, 2);
    const logsAfterAttempt2 = backendRuntimeManager.getLogs(projectId).length;

    await new Promise((r) => setTimeout(r, 80));
    for (let i = 0; i < 5; i += 1) {
      await backendRuntimeManager.ensureRunning(projectId, {
        requireRunnable: false,
        depInstaller: failingInstaller,
        backoffMs: 60,
        maxDepAttempts: 2,
      });
    }
    assert.equal(installCalls, 2, 'Exhausted attempts must stop retrying until package.json changes or forceRestart');
    assert.equal(backendRuntimeManager.getLogs(projectId).length, logsAfterAttempt2);

    // 4. Changing package.json resets failure state so retry is allowed again
    await backendRuntimeManager.invalidateOnFilesChanged(projectId, ['package.json']);
    await backendRuntimeManager.ensureRunning(projectId, {
      requireRunnable: false,
      depInstaller: failingInstaller,
      backoffMs: 60,
      maxDepAttempts: 2,
    });
    assert.equal(installCalls, 3, 'invalidateOnFilesChanged(package.json) must reset failure cap');
  } finally {
    backendRuntimeManager.removeProject(projectId);
    await asyncDb.run('DELETE FROM projects WHERE id = ?', projectId).catch(() => {});
    await asyncDb.run('DELETE FROM users WHERE id = ?', userId).catch(() => {});
    await closeDatabaseAsync().catch(() => {});
    await pgEnv.drop().catch(() => {});
  }
});

test('getSandboxTmpfsSizeMb honors explicit env override and buildContainerRunArgs passes -e KEY without values', async () => {
  const { getSandboxTmpfsSizeMb } = await import('./isolation');
  assert.equal(getSandboxTmpfsSizeMb({ CARMEN_SANDBOX_TMPFS_SIZE_MB: '512' }, true), 512);

  const secretValue = 'super-secret-value-123';
  const args = buildContainerRunArgs({
    containerName: 'carmen-sb-env-test-1',
    projectId: 'prj_env_test',
    workspaceDir: '/tmp/sandboxes/prj_env_test/workspace',
    image: 'node:22-alpine',
    bin: 'node',
    args: ['-v'],
    env: { MY_SECRET: secretValue },
    allowNetwork: false,
  });

  const envFlagIdx = args.findIndex((arg, idx) => arg === '-e' && args[idx + 1] === 'MY_SECRET');
  assert.ok(envFlagIdx !== -1, 'Expected -e MY_SECRET without inline secret value');
  assert.equal(
    args.some((arg) => arg.includes(secretValue)),
    false,
    'Secret value must never appear in container CLI arguments'
  );
});


test('Container env guard, forced podman probe, health probe, cookie prefix strip, egress IPv4, dynamic semaphore wake, and preview comment masking', async () => {
  const http = await import('node:http');
  const { isProtectedRuntimeEnvKey } = await import('./sandbox');
  const { probeBackendHttpHealth, filterSafeBackendProxySetCookies } = await import('./backendRuntime');
  const { validateAndPinEgressTarget } = await import('./egressProxy');
  const { AsyncSemaphore } = await import('./resourceBudget');
  const { preparePreviewHtmlDocument } = await import('./preview');

  // 1) Container CLI env vars must be blocked from project env overrides
  for (const key of ['DOCKER_HOST', 'DOCKER_CONFIG', 'PODMAN_USERNS', 'CONTAINER_HOST', 'KUBECONFIG', 'XDG_RUNTIME_DIR']) {
    assert.equal(isProtectedRuntimeEnvKey(key), true, `Expected protected runtime key: ${key}`);
  }
  assert.equal(isProtectedRuntimeEnvKey('APP_PUBLIC_NAME'), false);

  // 2) Forced podman driver must not be short-circuited by docker info
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-podman-probe-'));
  const origPath = process.env.PATH;
  const origDriver = process.env.CARMEN_SANDBOX_DRIVER;
  try {
    const dockerStub = path.join(tmpBin, 'docker');
    const podmanStub = path.join(tmpBin, 'podman');
    fs.writeFileSync(dockerStub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(podmanStub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    process.env.PATH = `${tmpBin}:${origPath || ''}`;
    process.env.CARMEN_SANDBOX_DRIVER = 'podman';
    const caps = detectSandboxIsolation(true);
    assert.equal(caps.driver, 'podman');
    assert.equal(caps.podmanAvailable, true);
    assert.equal(caps.dockerAvailable, false);
  } finally {
    if (origPath === undefined) delete process.env.PATH;
    else process.env.PATH = origPath;
    if (origDriver === undefined) delete process.env.CARMEN_SANDBOX_DRIVER;
    else process.env.CARMEN_SANDBOX_DRIVER = origDriver;
    detectSandboxIsolation(true);
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }

  // 3) probeBackendHttpHealth probes /api/health after /health 404 and rejects HTTP 500 on root
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-health-probe-'));
  const sockPath1 = path.join(sockDir, 'ok.sock');
  const sockPath2 = path.join(sockDir, 'fail.sock');
  const seenPaths1: string[] = [];
  const srv1 = http.createServer((req, res) => {
    seenPaths1.push(req.url || '');
    if (req.url === '/health') {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    if (req.url === '/api/health') {
      res.statusCode = 200;
      res.end('ok');
      return;
    }
    res.statusCode = 200;
    res.end('root');
  });
  const srv2 = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/api/health') {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.statusCode = 500;
    res.end('crash');
  });
  try {
    await new Promise<void>((resolve) => srv1.listen(sockPath1, resolve));
    const healthOk = await probeBackendHttpHealth(sockPath1);
    assert.equal(healthOk.ok, true);
    assert.equal(healthOk.statusCode, 200);
    assert.deepEqual(seenPaths1, ['/health', '/api/health']);

    await new Promise<void>((resolve) => srv2.listen(sockPath2, resolve));
    const healthFail = await probeBackendHttpHealth(sockPath2);
    assert.equal(healthFail.ok, false);
    assert.equal(healthFail.statusCode, 500);
  } finally {
    await new Promise<void>((resolve) => srv1.close(() => resolve()));
    await new Promise<void>((resolve) => srv2.close(() => resolve()));
    fs.rmSync(sockDir, { recursive: true, force: true });
  }

  // 4) Backend proxy Set-Cookie strips __Host- and __Secure- prefixed Carmen cookies
  const safeCookies = filterSafeBackendProxySetCookies([
    'carmen_session=leak; Path=/',
    '__Host-carmen_session=leak; Path=/; Secure',
    '__Secure-carmen_preview_p1=leak; Path=/; Secure',
    'app_session=keep; Path=/; HttpOnly',
  ]);
  assert.deepEqual(safeCookies, ['app_session=keep; Path=/; HttpOnly']);

  // 5) Egress DNS resolution prefers IPv4 over IPv6 when both exist
  const egressTarget = await validateAndPinEgressTarget(
    'registry.npmjs.org',
    443,
    new Set(['registry.npmjs.org']),
    async () => [
      { address: '2606:4700::6810:1922', family: 6 },
      { address: '104.16.25.34', family: 4 },
    ]
  );
  assert.equal(egressTarget.ok, true);
  if (egressTarget.ok) {
    assert.equal(egressTarget.ip, '104.16.25.34');
    assert.equal(egressTarget.family, 4);
  }

  // 6) AsyncSemaphore wakes queued waiters FIFO when maxConcurrency grows dynamically
  let cap = 1;
  const sem = new AsyncSemaphore(() => cap);
  const rel1 = await sem.acquire();
  let waiterWoken = false;
  const pWaiter = sem.acquire().then((rel: () => void) => {
    waiterWoken = true;
    return rel;
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(waiterWoken, false);
  cap = 3;
  const rel3 = await sem.acquire();
  const rel2 = await pWaiter;
  assert.equal(waiterWoken, true);
  rel3();
  rel2();
  rel1();

  // 7) Commented-out <link> and <script> tags in HTML are ignored during preview bundling
  const previewWs = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-preview-comments-'));
  try {
    const rawHtml =
      '<!-- <link rel="stylesheet" href="/missing.css"><script src="/missing.js"></script> --><main>OK</main>';
    const previewRes = await preparePreviewHtmlDocument({
      projectId: `prj_comment_test_${Date.now()}`,
      rawHtml,
      workspaceDir: previewWs,
      previewBasePath: '/preview/prj_comment_test/',
      token: 'tok_test',
      useDist: false,
      sourceHash: 'hash_test',
      deferMissingDependencyInstall: false,
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.includes('<!-- <link rel="stylesheet" href="/missing.css"><script src="/missing.js"></script> -->'), true);
    assert.equal(previewRes.body.includes('<main>OK</main>'), true);
  } finally {
    fs.rmSync(previewWs, { recursive: true, force: true });
  }
});

test('Docker/Podman sandbox delivers sandbox HTTP_PROXY/NODE_OPTIONS via --env-file without leaking host process.env', async (t) => {
  const skipReason = getOsIsolationSkipReason();
  if (skipReason) {
    t.skip(skipReason);
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-a301-ws-'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-a301-tmp-'));
  const prevHostProxy = process.env.HTTP_PROXY;
  const prevHostNodeOpts = process.env.NODE_OPTIONS;
  const prevHostSecret = process.env.CARMEN_AUDIT_HOST_LEAK_CANARY;
  process.env.HTTP_PROXY = 'http://host-secret-user:host-secret-pass@127.0.0.1:9999';
  process.env.NODE_OPTIONS = '--max-old-space-size=1024';
  process.env.CARMEN_AUDIT_HOST_LEAK_CANARY = 'HOST_ONLY_SECRET_DO_NOT_LEAK';

  try {
    fs.writeFileSync(
      path.join(workDir, 'env_probe.mjs'),
      `console.log(JSON.stringify({
        httpProxy: process.env.HTTP_PROXY || '',
        nodeOptions: process.env.NODE_OPTIONS || '',
        hostCanary: process.env.CARMEN_AUDIT_HOST_LEAK_CANARY || '',
        sandboxVar: process.env.SANDBOX_ONLY_VAR || '',
      }));\n`,
      'utf8'
    );

    const res = await runIsolated({
      projectId: 'iso_a301_env',
      bin: process.execPath,
      args: ['env_probe.mjs'],
      workspaceDir: workDir,
      tmpDir,
      env: {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HTTP_PROXY: 'http://sandbox-proxy-user:sandbox-proxy-pass@host.docker.internal:41234',
        NODE_OPTIONS: '--max-old-space-size=256',
        SANDBOX_ONLY_VAR: 'delivered-via-env-file',
      },
      allowNetwork: false,
      timeoutMs: 15_000,
    });

    assert.equal(res.ok, true, `Isolated env probe failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim()) as {
      httpProxy: string;
      nodeOptions: string;
      hostCanary: string;
      sandboxVar: string;
    };

    assert.equal(parsed.hostCanary, '', 'Host-only env var must NEVER leak into container');
    assert.equal(
      parsed.httpProxy,
      'http://sandbox-proxy-user:sandbox-proxy-pass@host.docker.internal:41234',
      'Sandbox HTTP_PROXY from opts.env must be delivered (not overwritten by host process.env)'
    );
    assert.equal(
      parsed.nodeOptions,
      '--max-old-space-size=256',
      'Sandbox NODE_OPTIONS from opts.env must be delivered (not overwritten by host process.env)'
    );
    assert.equal(parsed.sandboxVar, 'delivered-via-env-file');
  } finally {
    if (prevHostProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHostProxy;
    if (prevHostNodeOpts === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevHostNodeOpts;
    if (prevHostSecret === undefined) delete process.env.CARMEN_AUDIT_HOST_LEAK_CANARY;
    else process.env.CARMEN_AUDIT_HOST_LEAK_CANARY = prevHostSecret;
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Linux namespace sandbox hides host /tmp canary files and isolates sandbox /tmp writes from host', async (t) => {
  const prevDriver = process.env.CARMEN_SANDBOX_DRIVER;
  process.env.CARMEN_SANDBOX_DRIVER = 'linux-namespace';
  const caps = detectSandboxIsolation(true);
  if (!caps.osLevelIsolation || caps.driver !== 'linux-namespace') {
    if (prevDriver === undefined) delete process.env.CARMEN_SANDBOX_DRIVER;
    else process.env.CARMEN_SANDBOX_DRIVER = prevDriver;
    detectSandboxIsolation(true);
    t.skip(`linux-namespace isolation unavailable in this environment (driver=${caps.driver})`);
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-priv-tmp-ws-'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-priv-tmp-dir-'));
  const bridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-priv-tmp-bridge-'));
  const hostCanaryName = `carmen-host-canary-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`;
  const hostCanaryPath = path.join('/tmp', hostCanaryName);
  const sandboxWriteName = `carmen-sandbox-write-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`;
  const sandboxWritePath = path.join('/tmp', sandboxWriteName);
  const bridgeMarkerPath = path.join(bridgeDir, 'bridge-ping.txt');

  fs.writeFileSync(hostCanaryPath, 'HOST_SECRET_CANARY_VALUE', { mode: 0o644 });
  fs.writeFileSync(bridgeMarkerPath, 'BRIDGE_OK', { mode: 0o644 });

  try {
    fs.writeFileSync(
      path.join(workDir, 'check_tmp.cjs'),
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        `const hostCanary = ${JSON.stringify(hostCanaryPath)};`,
        `const sandboxWrite = ${JSON.stringify(sandboxWritePath)};`,
        `const bridgeMarker = ${JSON.stringify(bridgeMarkerPath)};`,
        'let canReadCanary = false;',
        'try { fs.readFileSync(hostCanary, "utf8"); canReadCanary = true; } catch {}',
        'const tmpEntries = fs.readdirSync("/tmp");',
        'fs.writeFileSync(sandboxWrite, "SANDBOX_ONLY_DATA", "utf8");',
        'const wroteReadback = fs.readFileSync(sandboxWrite, "utf8");',
        'const bridgeReadback = fs.readFileSync(bridgeMarker, "utf8");',
        'console.log(JSON.stringify({',
        '  canReadCanary,',
        '  seesHostCanaryInReaddir: tmpEntries.includes(path.basename(hostCanary)),',
        '  wroteReadback,',
        '  bridgeReadback,',
        '  cwdExists: fs.existsSync(path.join(process.cwd(), "check_tmp.cjs")),',
        '}));',
      ].join('\n'),
      'utf8'
    );

    const res = await runIsolated({
      projectId: 'iso_priv_tmp_single',
      bin: process.execPath,
      args: ['check_tmp.cjs'],
      workspaceDir: workDir,
      tmpDir,
      hostBridgeDir: bridgeDir,
      env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
      allowNetwork: false,
      timeoutMs: 15_000,
    });

    assert.equal(res.ok, true, `Private /tmp probe failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim()) as {
      canReadCanary: boolean;
      seesHostCanaryInReaddir: boolean;
      wroteReadback: string;
      bridgeReadback: string;
      cwdExists: boolean;
    };

    assert.equal(parsed.canReadCanary, false, 'Host /tmp canary file must NOT be readable from inside sandbox');
    assert.equal(parsed.seesHostCanaryInReaddir, false, 'Host /tmp canary must NOT appear in sandbox /tmp listing');
    assert.equal(parsed.wroteReadback, 'SANDBOX_ONLY_DATA', 'Sandbox process must be able to write to its own private /tmp');
    assert.equal(parsed.bridgeReadback, 'BRIDGE_OK', 'Bound hostBridgeDir must remain accessible inside private /tmp');
    assert.equal(parsed.cwdExists, true, 'Workspace files must remain accessible in sandbox cwd');
    assert.equal(fs.existsSync(sandboxWritePath), false, 'File written to /tmp inside sandbox must NOT appear on host /tmp');
  } finally {
    if (prevDriver === undefined) delete process.env.CARMEN_SANDBOX_DRIVER;
    else process.env.CARMEN_SANDBOX_DRIVER = prevDriver;
    detectSandboxIsolation(true);
    try { fs.unlinkSync(hostCanaryPath); } catch { /* ignore */ }
    try { fs.unlinkSync(sandboxWritePath); } catch { /* ignore */ }
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  }
});

test('Two parallel tenants in linux-namespace cannot observe or read each other via /tmp', async (t) => {
  const prevDriver = process.env.CARMEN_SANDBOX_DRIVER;
  process.env.CARMEN_SANDBOX_DRIVER = 'linux-namespace';
  const caps = detectSandboxIsolation(true);
  if (!caps.osLevelIsolation || caps.driver !== 'linux-namespace') {
    if (prevDriver === undefined) delete process.env.CARMEN_SANDBOX_DRIVER;
    else process.env.CARMEN_SANDBOX_DRIVER = prevDriver;
    detectSandboxIsolation(true);
    t.skip(`linux-namespace isolation unavailable in this environment (driver=${caps.driver})`);
    return;
  }

  const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-tenant-a-ws-'));
  const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-tenant-b-ws-'));
  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-tenant-a-tmp-'));
  const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-tenant-b-tmp-'));
  const tenantBSecretFile = `/tmp/tenant-b-secret-${Date.now()}.txt`;
  const tenantASecretFile = `/tmp/tenant-a-secret-${Date.now()}.txt`;

  try {
    fs.writeFileSync(
      path.join(wsB, 'tenant_b.cjs'),
      [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(tenantBSecretFile)}, "TENANT_B_CONFIDENTIAL", "utf8");`,
        'console.log("TENANT_B_READY");',
        'setTimeout(() => {}, 10000);',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(wsA, 'tenant_a.cjs'),
      [
        'const fs = require("node:fs");',
        `const targetB = ${JSON.stringify(tenantBSecretFile)};`,
        `fs.writeFileSync(${JSON.stringify(tenantASecretFile)}, "TENANT_A_CONFIDENTIAL", "utf8");`,
        'let canReadB = false;',
        'try { fs.readFileSync(targetB, "utf8"); canReadB = true; } catch {}',
        'const entries = fs.readdirSync("/tmp");',
        'const foreignEntries = entries.filter((name) => name.includes("tenant-b") || name.includes("carmen-jail-") || name.includes("carmen-tmp-") || name.includes("carmen-stage-"));',
        'console.log(JSON.stringify({ canReadB, entries, foreignEntries }));',
      ].join('\n'),
      'utf8'
    );

    const handleB = spawnIsolatedProcess({
      projectId: 'iso_parallel_tenant_b',
      bin: process.execPath,
      args: ['tenant_b.cjs'],
      workspaceDir: wsB,
      tmpDir: tmpB,
      env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
      allowNetwork: false,
      timeoutMs: 15_000,
      label: 'parallel-tenant-b',
    });

    try {
      // Wait until Tenant B explicitly confirms it has written its /tmp file and is actively running
      await new Promise<void>((resolve, reject) => {
        let buf = '';
        let errBuf = '';
        const timer = setTimeout(() => reject(new Error(`Tenant B did not become ready. stderr=${errBuf}`)), 8000);
        handleB.child.stdout?.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('TENANT_B_READY')) {
            clearTimeout(timer);
            resolve();
          }
        });
        handleB.child.stderr?.on('data', (chunk: Buffer) => {
          errBuf += chunk.toString('utf8');
        });
        handleB.child.once('close', (code) => {
          clearTimeout(timer);
          reject(new Error(`Tenant B exited prematurely (code=${code}). stderr=${errBuf}`));
        });
      });

      // Run Tenant A strictly concurrently while Tenant B is alive
      const resA = await runIsolated({
        projectId: 'iso_parallel_tenant_a',
        bin: process.execPath,
        args: ['tenant_a.cjs'],
        workspaceDir: wsA,
        tmpDir: tmpA,
        env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' },
        allowNetwork: false,
        timeoutMs: 15_000,
        label: 'parallel-tenant-a',
      });

      assert.equal(resA.ok, true, `Tenant A probe failed: ${resA.stderr}`);
      const parsedA = JSON.parse(resA.stdout.trim()) as {
        canReadB: boolean;
        entries: string[];
        foreignEntries: string[];
      };

      assert.equal(parsedA.canReadB, false, 'Tenant A must NOT be able to read Tenant B /tmp file');
      assert.deepEqual(
        parsedA.foreignEntries,
        [],
        `Tenant A must NOT observe Tenant B files or host sandbox dirs in /tmp; saw ${JSON.stringify(parsedA.foreignEntries)}`
      );
      assert.equal(fs.existsSync(tenantBSecretFile), false, 'Tenant B /tmp file must NOT exist on host');
      assert.equal(fs.existsSync(tenantASecretFile), false, 'Tenant A /tmp file must NOT exist on host');
    } finally {
      handleB.terminate('test complete');
      await new Promise<void>((resolve) => {
        if (handleB.child.exitCode !== null || handleB.child.signalCode !== null) resolve();
        else handleB.child.once('close', () => resolve());
      });
    }
  } finally {
    if (prevDriver === undefined) delete process.env.CARMEN_SANDBOX_DRIVER;
    else process.env.CARMEN_SANDBOX_DRIVER = prevDriver;
    detectSandboxIsolation(true);
    try { fs.unlinkSync(tenantBSecretFile); } catch { /* ignore */ }
    try { fs.unlinkSync(tenantASecretFile); } catch { /* ignore */ }
    fs.rmSync(wsA, { recursive: true, force: true });
    fs.rmSync(wsB, { recursive: true, force: true });
    fs.rmSync(tmpA, { recursive: true, force: true });
    fs.rmSync(tmpB, { recursive: true, force: true });
  }
});

test('Stage 3: custom CA cert forwarding stays read-only with strict TLS and surfaces real npm/TLS errors before Timeout', async (t) => {
  const caDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-ca-test-'));
  const caFile = path.join(caDir, 'corp-ca.pem');
  const caContent = '-----BEGIN CERTIFICATE-----\nMIIBTESTCERT\n-----END CERTIFICATE-----\n';
  fs.writeFileSync(caFile, caContent, { mode: 0o644 });
  const emptyFile = path.join(caDir, 'empty.pem');
  fs.writeFileSync(emptyFile, '', { mode: 0o644 });

  try {
    // 1) NODE_EXTRA_CA_CERTS forwarded read-only without overriding npm_config_cafile
    const dockerCa = resolveSandboxInstallCaConfig('docker', { NODE_EXTRA_CA_CERTS: caFile });
    assert.deepEqual(dockerCa.mounts, [{ hostPath: fs.realpathSync(caFile), containerPath: '/etc/carmen-ca/extra-ca.pem' }]);
    assert.equal(dockerCa.env.NODE_EXTRA_CA_CERTS, '/etc/carmen-ca/extra-ca.pem');
    assert.equal(dockerCa.env.npm_config_cafile, undefined);

    // 2) linux-namespace uses /tmp/.carmen-ca and deduplicates identical realpaths
    const nsCa = resolveSandboxInstallCaConfig('linux-namespace', {
      NODE_EXTRA_CA_CERTS: caFile,
      npm_config_cafile: caFile,
    });
    assert.equal(nsCa.mounts.length, 1);
    assert.equal(nsCa.mounts[0]?.containerPath, '/tmp/.carmen-ca/extra-ca.pem');
    assert.equal(nsCa.env.NODE_EXTRA_CA_CERTS, '/tmp/.carmen-ca/extra-ca.pem');
    assert.equal(nsCa.env.npm_config_cafile, '/tmp/.carmen-ca/extra-ca.pem');

    // 3) npm_config_cafile alone sets both npm_config_cafile and NODE_EXTRA_CA_CERTS
    const npmOnly = resolveSandboxInstallCaConfig('docker', { NPM_CONFIG_CAFILE: caFile });
    assert.equal(npmOnly.env.npm_config_cafile, '/etc/carmen-ca/npm-ca.pem');
    assert.equal(npmOnly.env.NODE_EXTRA_CA_CERTS, '/etc/carmen-ca/npm-ca.pem');

    // 4) Invalid/empty/directory paths ignored safely
    const invalid = resolveSandboxInstallCaConfig('docker', {
      NODE_EXTRA_CA_CERTS: path.join(caDir, 'missing.pem'),
      npm_config_cafile: caDir,
      SSL_CERT_FILE: emptyFile,
    });
    assert.deepEqual(invalid.mounts, []);
    assert.deepEqual(invalid.env, {});

    // 5) buildContainerRunArgs mounts CA :ro and preserves read-only / cap-drop / strict-ssl
    const args = buildContainerRunArgs({
      containerName: 'carmen-test-ca',
      projectId: 'prj_ca',
      workspaceDir: caDir,
      image: 'node:22-alpine',
      bin: 'npm',
      args: ['install'],
      env: { ...dockerCa.env, npm_config_strict_ssl: 'true' },
      allowNetwork: true,
      readOnlyMounts: dockerCa.mounts,
    });
    const mountIdx = args.indexOf(`${fs.realpathSync(caFile)}:/etc/carmen-ca/extra-ca.pem:ro`);
    assert.ok(mountIdx > 0 && args[mountIdx - 1] === '-v', `Expected :ro CA mount in args: ${args.join(' ')}`);
    assert.ok(args.includes('--read-only'));
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.equal(args.some((a) => /strict-ssl=false/i.test(a)), false);

    // 6) formatNpmInstallDiagnostics surfaces SELF_SIGNED_CERT_IN_CHAIN before Timeout
    const tlsWithTimeout = formatNpmInstallDiagnostics(
      [
        'npm warn retry will retry, error on last attempt: Error: self-signed certificate in certificate chain (SELF_SIGNED_CERT_IN_CHAIN)',
        'npm error code SELF_SIGNED_CERT_IN_CHAIN',
        'npm error request to https://registry.npmjs.org/express failed, reason: self-signed certificate in certificate chain',
        'npm error A complete log of this run can be found in: /tmp/.npm/_logs/debug-0.log',
      ].join('\n'),
      '[Timeout: proses dihentikan setelah 120 detik]',
      124
    );
    const certIdx = tlsWithTimeout.indexOf('SELF_SIGNED_CERT_IN_CHAIN');
    const timeoutIdx = tlsWithTimeout.indexOf('Timeout:');
    assert.ok(certIdx >= 0, `Expected SELF_SIGNED_CERT_IN_CHAIN in diagnostics, got:\n${tlsWithTimeout}`);
    assert.ok(timeoutIdx > certIdx, `Expected TLS root cause BEFORE Timeout line, got:\n${tlsWithTimeout}`);
    assert.equal(tlsWithTimeout.includes('debug-0.log'), false);

    const leafErr = formatNpmInstallDiagnostics(
      'npm warn fetch failed UNABLE_TO_VERIFY_LEAF_SIGNATURE\n[Timeout: proses dihentikan setelah 120 detik]',
      '',
      124
    );
    assert.match(leafErr, /UNABLE_TO_VERIFY_LEAF_SIGNATURE/);

    const depthErr = formatNpmInstallDiagnostics('Error: DEPTH_ZERO_SELF_SIGNED_CERT', '', 1);
    assert.match(depthErr, /DEPTH_ZERO_SELF_SIGNED_CERT/);

    // 7) Live linux-namespace test: CA file is readable AND strictly read-only inside namespace
    const prevDriver = process.env.CARMEN_SANDBOX_DRIVER;
    process.env.CARMEN_SANDBOX_DRIVER = 'linux-namespace';
    try {
      const caps = detectSandboxIsolation(true);
      if (caps.driver === 'linux-namespace' && caps.osLevelIsolation) {
        const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-ca-ws-'));
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-ca-tmp-'));
        try {
          const probe = await runIsolated({
            projectId: 'prj_ca_ns',
            bin: process.execPath,
            args: [
              '-e',
              `const fs=require('fs'); const p='/tmp/.carmen-ca/extra-ca.pem'; const content=fs.readFileSync(p,'utf8'); let writeErr=null; try { fs.writeFileSync(p,'tamper'); } catch (e) { writeErr=e.code; } console.log(JSON.stringify({ ok: content.includes('MIIBTESTCERT'), writeErr }));`,
            ],
            workspaceDir: ws,
            tmpDir: tmp,
            env: { PATH: process.env.PATH || '/usr/bin:/bin', NODE_EXTRA_CA_CERTS: '/tmp/.carmen-ca/extra-ca.pem' },
            allowNetwork: false,
            readOnlyMounts: nsCa.mounts,
            timeoutMs: 10_000,
          });
          assert.equal(probe.exitCode, 0, `linux-namespace CA probe failed: ${probe.stderr}`);
          const parsed = JSON.parse(probe.stdout.trim()) as { ok: boolean; writeErr: string | null };
          assert.equal(parsed.ok, true, 'Mounted CA file must be readable inside linux-namespace');
          assert.ok(parsed.writeErr === 'EROFS' || parsed.writeErr === 'EACCES', `Expected read-only write failure, got ${parsed.writeErr}`);
        } finally {
          fs.rmSync(ws, { recursive: true, force: true });
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      } else {
        t.diagnostic(`Skipping live linux-namespace CA mount check (driver=${caps.driver})`);
      }
    } finally {
      if (prevDriver === undefined) delete process.env.CARMEN_SANDBOX_DRIVER;
      else process.env.CARMEN_SANDBOX_DRIVER = prevDriver;
      detectSandboxIsolation(true);
    }
  } finally {
    fs.rmSync(caDir, { recursive: true, force: true });
  }
});



