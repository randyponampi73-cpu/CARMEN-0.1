import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApiIntegrationHarness } from '../testing/apiIntegrationHarness';
import { detectSandboxIsolation } from './isolation';
import { freeContainerManager } from './freeContainer';
import { HOST_SANDBOX_ACK_VALUE, hostSandboxManager } from './hostSandbox';

function isDockerAvailable(): boolean {
  const caps = detectSandboxIsolation(true);
  return caps.osLevelIsolation && (caps.driver === 'docker' || caps.driver === 'podman');
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

test('Stage 4D free file sync: host mode, container mode, locked files, warnings, background writes & normal-mode guard', async (t) => {
  const savedFree = process.env.CARMEN_SANDBOX_FREE;
  const savedAck = process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED;
  const savedDemo = process.env.CARMEN_ENABLE_DEMO;
  const savedOffline = process.env.CARMEN_SANDBOX_OFFLINE_ONLY;
  const savedImage = process.env.CARMEN_SANDBOX_IMAGE;
  const savedMaxBytes = process.env.CARMEN_MAX_FILE_BYTES;
  const savedMaxFiles = process.env.CARMEN_MAX_PROJECT_FILES;

  const runSuffix = crypto.randomBytes(4).toString('hex');
  const hostProjectId = `prj_4d_host_${runSuffix}`;
  const ctrProjectId = `prj_4d_ctr_${runSuffix}`;
  const createdRootDirs: string[] = [];

  const harness = await createApiIntegrationHarness('free_file_sync');
  try {
    await harness.start();
    const { asyncDb } = await import('../db');
    const { hashPassword } = await import('../security');
    const { getWorkspacePaths, projectRuntime } = await import('./sandbox');
    createdRootDirs.push(getWorkspacePaths(hostProjectId).rootDir, getWorkspacePaths(ctrProjectId).rootDir);

    await asyncDb.run(
      `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active) VALUES (?, ?, ?, ?, ?, 'user', TRUE)`,
      'usr_4d_solo',
      'u4d@example.com',
      'u4d@example.com',
      hashPassword('password-4d-123'),
      'Solo 4D'
    );
    await asyncDb.run(
      `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json, locked_paths_json)
       VALUES (?, ?, ?, 'web', 'node', '', '{}', ?)`,
      hostProjectId,
      'usr_4d_solo',
      'Proj 4D Host',
      JSON.stringify(['src/locked.ts'])
    );
    await asyncDb.run(
      `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      hostProjectId,
      'src/locked.ts',
      'export const SECRET = 1;',
      sha256Hex('export const SECRET = 1;')
    );

    const getDbFile = async (projectId: string, relPath: string) =>
      asyncDb.get<{ content: string; hash: string }>(
        'SELECT content, hash FROM project_files WHERE project_id = ? AND path = ?',
        projectId,
        relPath
      );

    // ============================================================
    // 1. Free HOST mode
    // ============================================================
    delete process.env.CARMEN_ENABLE_DEMO;
    delete process.env.CARMEN_SANDBOX_OFFLINE_ONLY;
    process.env.CARMEN_SANDBOX_FREE = 'host';
    process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED = HOST_SANDBOX_ACK_VALUE;
    hostSandboxManager.resetForTest();

    // Create file via compound command -> persists on 2nd command & appears in DB/editor
    const createRes = await projectRuntime.runCommandAsync(
      hostProjectId,
      'mkdir -p src && echo halo > src/tes.txt && ls src | head',
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(createRes.ok, true, createRes.output);
    assert.ok(createRes.syncedFiles?.includes('src/tes.txt'), `Expected src/tes.txt synced, got ${JSON.stringify(createRes.syncedFiles)}`);
    assert.equal((await getDbFile(hostProjectId, 'src/tes.txt'))?.content, 'halo\n');

    // Use absolute-independent read on 2nd command (remember persistent shell is still in workspace root)
    const read2nd = await projectRuntime.runCommandAsync(hostProjectId, 'cat src/tes.txt', {
      caller: 'agent',
      timeoutMs: 10_000,
    });
    assert.equal(read2nd.ok, true, read2nd.output);
    assert.equal(read2nd.stdout.trim(), 'halo');

    // Failed command still syncs created file
    const failRes = await projectRuntime.runCommandAsync(
      hostProjectId,
      'echo gagal > src/err.txt && exit 1',
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(failRes.ok, false);
    assert.equal((await getDbFile(hostProjectId, 'src/err.txt'))?.content, 'gagal\n');

    // Timed out / stopped command still syncs partial file
    const timeoutRes = await projectRuntime.runCommandAsync(
      hostProjectId,
      'echo parsial > src/timeout.txt && sleep 10',
      { caller: 'agent', timeoutMs: 350 }
    );
    assert.equal(timeoutRes.timedOut, true);
    assert.equal((await getDbFile(hostProjectId, 'src/timeout.txt'))?.content, 'parsial\n');

    // Exclusions: dotfile, dotdir, node_modules, dist, symlink are NOT synced to DB
    const exclRes = await projectRuntime.runCommandAsync(
      hostProjectId,
      'mkdir -p .hidden node_modules/pkg dist && echo s > .env.secret && echo h > .hidden/a.txt && echo n > node_modules/pkg/index.js && echo d > dist/bundle.js && ln -sf tes.txt src/link.txt',
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(exclRes.ok, true, exclRes.output);
    for (const excluded of ['.env.secret', '.hidden/a.txt', 'node_modules/pkg/index.js', 'dist/bundle.js', 'src/link.txt']) {
      assert.equal(await getDbFile(hostProjectId, excluded), undefined, `Excluded path ${excluded} must not sync to DB`);
    }

    // Rename (mv) & Delete (rm)
    const mvRes = await projectRuntime.runCommandAsync(
      hostProjectId,
      'mv src/tes.txt src/renamed.txt',
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(mvRes.ok, true, mvRes.output);
    assert.equal(await getDbFile(hostProjectId, 'src/tes.txt'), undefined);
    assert.equal((await getDbFile(hostProjectId, 'src/renamed.txt'))?.content, 'halo\n');
    assert.ok(mvRes.deletedFiles?.includes('src/tes.txt'));

    const rmRes = await projectRuntime.runCommandAsync(
      hostProjectId,
      'rm src/renamed.txt',
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(rmRes.ok, true, rmRes.output);
    assert.equal(await getDbFile(hostProjectId, 'src/renamed.txt'), undefined);
    assert.ok(rmRes.deletedFiles?.includes('src/renamed.txt'));

    // Binary & oversized files emit warnings, stay on disk, and are NOT treated as deleted
    process.env.CARMEN_MAX_FILE_BYTES = String(16 * 1024);
    const { workspaceDir: hostWsDir } = getWorkspacePaths(hostProjectId);
    const warnRes = await projectRuntime.runCommandAsync(
      hostProjectId,
      `node -e "const fs=require('fs'); fs.writeFileSync('src/img.bin', Buffer.from([1,0,2,3])); fs.writeFileSync('src/big.txt', 'x'.repeat(24*1024));"`,
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(warnRes.ok, true, warnRes.output);
    assert.ok(warnRes.syncWarnings?.some((w) => w.includes('src/img.bin') && /biner/i.test(w)));
    assert.ok(warnRes.syncWarnings?.some((w) => w.includes('src/big.txt') && /ukuran/i.test(w)));
    assert.equal(await getDbFile(hostProjectId, 'src/img.bin'), undefined);
    assert.equal(await getDbFile(hostProjectId, 'src/big.txt'), undefined);
    assert.ok(fs.existsSync(path.join(hostWsDir, 'src/img.bin')));
    assert.ok(fs.existsSync(path.join(hostWsDir, 'src/big.txt')));

    // Next syncWorkspaceToDiskAsync keeps binary/oversized files alive
    await projectRuntime.syncWorkspaceToDiskAsync(hostProjectId);
    assert.ok(fs.existsSync(path.join(hostWsDir, 'src/img.bin')));
    assert.ok(fs.existsSync(path.join(hostWsDir, 'src/big.txt')));
    delete process.env.CARMEN_MAX_FILE_BYTES;

    // File count limit warning (max 20)
    process.env.CARMEN_MAX_PROJECT_FILES = '20';
    const limitRes = await projectRuntime.runCommandAsync(
      hostProjectId,
      `mkdir -p many && node -e "const fs=require('fs'); for (let i=0;i<22;i++) fs.writeFileSync('many/f'+i+'.txt', 'v'+i);"`,
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(limitRes.ok, true, limitRes.output);
    assert.ok(
      limitRes.syncWarnings?.some((w) => /batas jumlah file/i.test(w)),
      `Expected file limit warning, got: ${JSON.stringify(limitRes.syncWarnings)}`
    );
    const totalDbRow = await asyncDb.get<{ c: number | string }>(
      'SELECT COUNT(*) as c FROM project_files WHERE project_id = ?',
      hostProjectId
    );
    assert.equal(Number(totalDbRow?.c ?? 0), 20);
    delete process.env.CARMEN_MAX_PROJECT_FILES;

    // Background process write preserved across next syncWorkspaceToDiskAsync
    const bgRes = await projectRuntime.runCommandAsync(
      hostProjectId,
      `(sleep 0.25 && echo from-bg > src/bg-written.txt) &`,
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(bgRes.ok, true, bgRes.output);
    await new Promise((r) => setTimeout(r, 450));
    await projectRuntime.syncWorkspaceToDiskAsync(hostProjectId);
    assert.equal((await getDbFile(hostProjectId, 'src/bg-written.txt'))?.content, 'from-bg\n');

    // Locked file cannot be overwritten or deleted; disk is restored from DB with warning
    const overwriteLock = await projectRuntime.runCommandAsync(
      hostProjectId,
      'echo HACKED > src/locked.ts',
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(overwriteLock.ok, true, overwriteLock.output);
    assert.equal((await getDbFile(hostProjectId, 'src/locked.ts'))?.content, 'export const SECRET = 1;');
    assert.equal(fs.readFileSync(path.join(hostWsDir, 'src/locked.ts'), 'utf8'), 'export const SECRET = 1;');
    assert.ok(overwriteLock.syncWarnings?.some((w) => w.includes('src/locked.ts') && /terkunci/i.test(w)));

    const deleteLock = await projectRuntime.runCommandAsync(
      hostProjectId,
      'rm -f src/locked.ts',
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(deleteLock.ok, true, deleteLock.output);
    assert.equal((await getDbFile(hostProjectId, 'src/locked.ts'))?.content, 'export const SECRET = 1;');
    assert.equal(fs.readFileSync(path.join(hostWsDir, 'src/locked.ts'), 'utf8'), 'export const SECRET = 1;');
    assert.ok(deleteLock.syncWarnings?.some((w) => w.includes('src/locked.ts') && /terkunci/i.test(w)));

    // Editor DB edit & delete are NOT clobbered by pre-sync
    await asyncDb.run(
      `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      hostProjectId,
      'src/editor.txt',
      'v1',
      sha256Hex('v1')
    );
    await projectRuntime.syncWorkspaceToDiskAsync(hostProjectId);
    await asyncDb.run(
      `UPDATE project_files SET content = ?, hash = ? WHERE project_id = ? AND path = ?`,
      'v2-from-editor',
      sha256Hex('v2-from-editor'),
      hostProjectId,
      'src/editor.txt'
    );
    await projectRuntime.syncWorkspaceToDiskAsync(hostProjectId);
    assert.equal(fs.readFileSync(path.join(hostWsDir, 'src/editor.txt'), 'utf8'), 'v2-from-editor');
    await asyncDb.run(
      `DELETE FROM project_files WHERE project_id = ? AND path = ?`,
      hostProjectId,
      'src/editor.txt'
    );
    await projectRuntime.syncWorkspaceToDiskAsync(hostProjectId);
    assert.equal(fs.existsSync(path.join(hostWsDir, 'src/editor.txt')), false);
    assert.equal(await getDbFile(hostProjectId, 'src/editor.txt'), undefined);

    hostSandboxManager.resetForTest();

    // ============================================================
    // 2. Free CONTAINER mode (Docker)
    // ============================================================
    if (isDockerAvailable()) {
      process.env.CARMEN_SANDBOX_FREE = '1';
      process.env.CARMEN_SANDBOX_IMAGE = 'node:22-bookworm-slim';
      delete process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED;

      await asyncDb.run(
        `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json, locked_paths_json)
         VALUES (?, ?, ?, 'web', 'node', '', '{}', ?)`,
        ctrProjectId,
        'usr_4d_solo',
        'Proj 4D Ctr',
        JSON.stringify(['src/locked.ts'])
      );
      await asyncDb.run(
        `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        ctrProjectId,
        'src/locked.ts',
        'export const CTR_LOCKED = true;',
        sha256Hex('export const CTR_LOCKED = true;')
      );

      const ctrCreate = await projectRuntime.runCommandAsync(
        ctrProjectId,
        'mkdir -p src && echo halo > src/tes.txt && ls src | head',
        { caller: 'agent', timeoutMs: 15_000 }
      );
      assert.equal(ctrCreate.ok, true, ctrCreate.output);
      assert.equal((await getDbFile(ctrProjectId, 'src/tes.txt'))?.content, 'halo\n');

      const ctrMv = await projectRuntime.runCommandAsync(ctrProjectId, 'mv src/tes.txt src/moved.txt', {
        caller: 'agent',
        timeoutMs: 15_000,
      });
      assert.equal(ctrMv.ok, true, ctrMv.output);
      assert.equal(await getDbFile(ctrProjectId, 'src/tes.txt'), undefined);
      assert.equal((await getDbFile(ctrProjectId, 'src/moved.txt'))?.content, 'halo\n');

      const ctrRm = await projectRuntime.runCommandAsync(ctrProjectId, 'rm src/moved.txt', {
        caller: 'agent',
        timeoutMs: 15_000,
      });
      assert.equal(ctrRm.ok, true, ctrRm.output);
      assert.equal(await getDbFile(ctrProjectId, 'src/moved.txt'), undefined);

      const ctrLock = await projectRuntime.runCommandAsync(ctrProjectId, 'echo BAD > src/locked.ts', {
        caller: 'agent',
        timeoutMs: 15_000,
      });
      assert.equal(ctrLock.ok, true, ctrLock.output);
      assert.equal((await getDbFile(ctrProjectId, 'src/locked.ts'))?.content, 'export const CTR_LOCKED = true;');
      const { workspaceDir: ctrWsDir } = getWorkspacePaths(ctrProjectId);
      assert.equal(fs.readFileSync(path.join(ctrWsDir, 'src/locked.ts'), 'utf8'), 'export const CTR_LOCKED = true;');
      assert.ok(ctrLock.syncWarnings?.some((w) => w.includes('src/locked.ts')));

      await freeContainerManager.stopAllContainersAsync();
    } else {
      t.diagnostic('Docker tidak tersedia; bagian tes mode kontainer dilewati.');
    }

    // ============================================================
    // 3. All switches OFF -> legacy normal mode policy unchanged
    // ============================================================
    delete process.env.CARMEN_SANDBOX_FREE;
    delete process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED;
    const normalRes = await projectRuntime.runCommandAsync(
      hostProjectId,
      'mkdir -p src && echo halo > src/tes.txt && ls src | head',
      { caller: 'agent', timeoutMs: 10_000 }
    );
    assert.equal(normalRes.ok, false);
    assert.equal(normalRes.exitCode, 126);
  } finally {
    hostSandboxManager.resetForTest();
    await freeContainerManager.stopAllContainersAsync();
    for (const dir of createdRootDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (savedFree === undefined) delete process.env.CARMEN_SANDBOX_FREE;
    else process.env.CARMEN_SANDBOX_FREE = savedFree;
    if (savedAck === undefined) delete process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED;
    else process.env.CARMEN_SANDBOX_FREE_HOST_ACKNOWLEDGED = savedAck;
    if (savedDemo === undefined) delete process.env.CARMEN_ENABLE_DEMO;
    else process.env.CARMEN_ENABLE_DEMO = savedDemo;
    if (savedOffline === undefined) delete process.env.CARMEN_SANDBOX_OFFLINE_ONLY;
    else process.env.CARMEN_SANDBOX_OFFLINE_ONLY = savedOffline;
    if (savedImage === undefined) delete process.env.CARMEN_SANDBOX_IMAGE;
    else process.env.CARMEN_SANDBOX_IMAGE = savedImage;
    if (savedMaxBytes === undefined) delete process.env.CARMEN_MAX_FILE_BYTES;
    else process.env.CARMEN_MAX_FILE_BYTES = savedMaxBytes;
    if (savedMaxFiles === undefined) delete process.env.CARMEN_MAX_PROJECT_FILES;
    else process.env.CARMEN_MAX_PROJECT_FILES = savedMaxFiles;
    await harness.stop();
  }
});
