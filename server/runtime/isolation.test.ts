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

test('F-15: readContainerCgroupLimits parses cgroup v2/v1 bounds and computeRuntimeResourceBudget scales safely below hardcoded floors', () => {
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
    } catch {
      alive = false;
    }
    assert.equal(alive, false, `Detached grandchild PID ${gcPid} must be terminated cleanly`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Phase 6 (G7): resource budget enforces cgroup v2/v1 CPU & memory caps, process limits, AsyncSemaphore bounds/timeouts, and preview idle/concurrency limits', async () => {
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

test('FIND-005: Container bridge sandbox adds host-gateway only when allowNetwork=true and egress proxy enforces Proxy-Authorization', async () => {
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

