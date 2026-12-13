import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ChatStreamRequest, ProviderAdapter, ProviderAdapterConfig, StreamEvent } from '../providers/types';

const execFileAsync = promisify(execFile);

import { setupPostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-git-test-'));
const pgEnv = await setupPostgresTestEnv('git_service');
process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_MASTER_KEY = 'carmen-git-service-master-key-32b';

const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
const {
  parseGitHubRepoUrl,
  validateGitBranchName,
  validateGitCommitHash,
  saveUserGitHubTokenAsync,
  getUserGitHubConnectionAsync,
  getUserGitHubSecretsForScrubAsync,
  deleteUserGitHubTokenAsync,
  ensureProjectGitRepoAsync,
  getProjectGitStatusAsync,
  getProjectGitDiffAsync,
  getProjectGitLogAsync,
  commitProjectChangesAsync,
  createOrSwitchGitBranchAsync,
  rollbackProjectToCommitAsync,
  connectProjectGitHubRemoteAsync,
} = await import('./gitService');
const { runAgentTurn } = await import('../agent/orchestrator');
const { injectPreviewRuntimeBridge } = await import('../runtime/preview');
const { scrubSecrets, sha256 } = await import('../security');

await initDatabaseAsync();

test.after(async () => {
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

async function createUserAndProject(name: string, lockedPaths: string[] = []): Promise<{ userId: string; projectId: string }> {
  const suffix = crypto.randomBytes(5).toString('hex');
  const userId = `usr_git_${suffix}`;
  const projectId = `prj_git_${suffix}`;
  const now = new Date().toISOString();
  await asyncDb.run(
    `INSERT INTO users (id, email, password_hash, name, locale, theme, created_at)
     VALUES (?, ?, 'hash', 'Git Tester', 'id', 'dark', ?)`,
    userId,
    `${userId}@example.com`,
    now
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json, locked_paths_json, created_at, updated_at)
     VALUES (?, ?, ?, 'web', 'React + Vite', '', '{}', ?, ?, ?)`,
    projectId,
    userId,
    name,
    JSON.stringify(lockedPaths),
    now,
    now
  );
  return { userId, projectId };
}

async function seedFile(projectId: string, filePath: string, content: string): Promise<void> {
  await asyncDb.run(
    `INSERT INTO project_files (id, project_id, path, content, hash)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, hash = excluded.hash, updated_at = NOW()`,
    crypto.randomUUID(),
    projectId,
    filePath,
    content,
    sha256(content)
  );
}

function makeScriptedAdapter(turns: Array<Array<StreamEvent>>): ProviderAdapter {
  let idx = 0;
  return {
    id: 'coarena',
    capabilities: () => ({ toolCalling: 'yes', vision: 'no', maxContext: 64000, maxOutput: 8192 }),
    async testConnection() {
      return { ok: true, message: 'OK', latencyMs: 1 };
    },
    async listModels() {
      return [];
    },
    async *chatStream(_req: ChatStreamRequest) {
      const events = turns[idx] || [{ type: 'text_delta', text: 'Done.' }, { type: 'done' }];
      idx += 1;
      for (const ev of events) yield ev;
    },
  };
}

const dummyAdapterCfg: ProviderAdapterConfig = {
  providerKeyId: 'k_git_test',
  provider: 'coarena',
  label: 'Git Test Adapter',
  apiKey: 'coa_git_test_dummy',
  baseUrl: 'https://coarena.ai/api/v1',
  tierDeclared: 'free',
};

test('Git URL, branch, and commit hash validators block injection and non-GitHub protocols', () => {
  assert.deepEqual(parseGitHubRepoUrl('https://github.com/randyponampi73-cpu/Carmen1'), {
    owner: 'randyponampi73-cpu',
    repoName: 'Carmen1',
    normalizedUrl: 'https://github.com/randyponampi73-cpu/Carmen1.git',
  });
  assert.deepEqual(parseGitHubRepoUrl('octocat/hello-world.git'), {
    owner: 'octocat',
    repoName: 'hello-world',
    normalizedUrl: 'https://github.com/octocat/hello-world.git',
  });
  // Block SSRF, file://, credentials in URL, non-github hosts, traversal
  assert.equal(parseGitHubRepoUrl('file:///etc/passwd'), null);
  assert.equal(parseGitHubRepoUrl('http://github.com/a/b'), null);
  assert.equal(parseGitHubRepoUrl('https://user:secret@github.com/a/b'), null);
  assert.equal(parseGitHubRepoUrl('https://127.0.0.1/a/b'), null);
  assert.equal(parseGitHubRepoUrl('https://evil.example/a/b'), null);
  assert.equal(parseGitHubRepoUrl('../etc/passwd'), null);

  // Branch validation blocks git flag injection
  assert.equal(validateGitBranchName('feat/auth-rbac'), 'feat/auth-rbac');
  assert.equal(validateGitBranchName('--upload-pack=evil'), null);
  assert.equal(validateGitBranchName('main..evil'), null);
  assert.equal(validateGitBranchName('bad;whoami'), null);
  assert.equal(validateGitBranchName('branch@{1}'), null);

  // Commit hash validation
  assert.equal(validateGitCommitHash('a1b2c3d'), 'a1b2c3d');
  assert.equal(validateGitCommitHash('not-a-hash'), null);
  assert.equal(validateGitCommitHash('--all'), null);
});

test('GitHub PAT vault encrypts token at rest, never exposes plaintext, and scrubs Base64 Basic digest', async () => {
  const { userId } = await createUserAndProject('PAT Vault Test');
  const rawToken = 'ghp_SuperSecretTokenValue1234567890ABCD';
  const base64Basic = Buffer.from(`x-access-token:${rawToken}`, 'utf8').toString('base64');

  const saved = await saveUserGitHubTokenAsync(userId, rawToken, { verifyWithGitHub: false });
  assert.equal(saved.connected, true);
  assert.equal(saved.tokenLast4, 'ABCD');
  assert.equal(JSON.stringify(saved).includes(rawToken), false);

  const row = await asyncDb.get<{ encrypted_token: string }>(
    'SELECT encrypted_token FROM user_github_tokens WHERE user_id = ?',
    userId
  );
  assert.ok(row?.encrypted_token);
  assert.equal(row.encrypted_token.includes(rawToken), false, 'Encrypted column must not contain plaintext PAT');

  // Regression HIGH-1: scrub helper must include raw Base64 Basic auth digest
  const scrubList = await getUserGitHubSecretsForScrubAsync(userId);
  const scrubbedLog = scrubSecrets(`fatal: AUTHORIZATION: basic ${base64Basic} rejected`, scrubList);
  assert.equal(scrubbedLog.includes(base64Basic), false, 'Base64 Basic credential must be scrubbed from logs');
  assert.equal(scrubbedLog.includes(rawToken), false, 'Raw PAT must be scrubbed from logs');

  const fetched = await getUserGitHubConnectionAsync(userId);
  assert.equal(fetched.connected, true);
  assert.equal(fetched.tokenLast4, 'ABCD');
  assert.equal(JSON.stringify(fetched).includes(rawToken), false);

  await deleteUserGitHubTokenAsync(userId);
  const afterDelete = await getUserGitHubConnectionAsync(userId);
  assert.equal(afterDelete.connected, false);
});

test('Workspace Git lifecycle: init, .env exclusion, commit, diff, branch DB sync, exact rollback, symlink block & MERGE_HEAD conflict preservation', async () => {
  const { projectId } = await createUserAndProject('Real Git Lifecycle');
  await seedFile(projectId, 'index.html', '<!doctype html><html><body><h1>V1</h1></body></html>');
  await seedFile(projectId, 'src/app.ts', 'export const version = 1;\n');

  const workspaceDir = await ensureProjectGitRepoAsync(projectId);
  // Create sensitive .env, private key, and sqlite files on disk to verify commit excludes them automatically
  fs.writeFileSync(path.join(workspaceDir, '.env'), 'DATABASE_URL=postgres://secret\nAPI_KEY=sk-secret\n', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'server.pem'), '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'tls.key'), 'PRIVATE-KEY-MATERIAL', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'local.sqlite3'), 'SQLite format 3', 'utf8');

  const statusInitial = await getProjectGitStatusAsync(projectId);
  assert.equal(statusInitial.initialized, true);
  assert.equal(statusInitial.branch, 'main');
  assert.equal(statusInitial.untracked.includes('.env'), false, '.env must never appear in git status');
  assert.equal(statusInitial.untracked.includes('server.pem'), false, '.pem must never appear in git status');
  assert.equal(statusInitial.untracked.includes('tls.key'), false, '.key must never appear in git status');
  assert.equal(statusInitial.untracked.includes('local.sqlite3'), false, '.sqlite3 must never appear in git status');
  assert.equal(statusInitial.untracked.includes('index.html'), true);

  // First commit (only index.html + src/app.ts)
  const c1 = await commitProjectChangesAsync({
    projectId,
    message: 'feat: initial v1',
    authorName: '--safe-author-test',
    authorEmail: 'tester@example.com',
  });
  assert.equal(c1.committed, true);
  assert.ok(c1.commitHash);

  // Verify .env, .pem, .key, and .sqlite3 were NOT committed to git tree
  const treeFiles = await execFileAsync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: workspaceDir });
  assert.equal(treeFiles.stdout.includes('.env\n') || treeFiles.stdout.trim() === '.env', false, '.env must not be committed');
  assert.equal(treeFiles.stdout.includes('server.pem'), false, '.pem must not be committed');
  assert.equal(treeFiles.stdout.includes('tls.key'), false, '.key must not be committed');
  assert.equal(treeFiles.stdout.includes('local.sqlite3'), false, '.sqlite3 must not be committed');
  assert.equal(treeFiles.stdout.includes('src/app.ts'), true);

  // Create feature branch and commit v2 + a new file src/added-in-v2.ts
  const brCreate = await createOrSwitchGitBranchAsync({ projectId, branchName: 'feat/v2', createNew: true });
  assert.equal(brCreate.branch, 'feat/v2');

  await seedFile(projectId, 'src/app.ts', 'export const version = 2;\nexport const feature = true;\n');
  await seedFile(projectId, 'src/added-in-v2.ts', 'export const extra = "only-in-v2";\n');
  const diffBeforeCommit = await getProjectGitDiffAsync(projectId, 'src/app.ts');
  assert.ok(diffBeforeCommit.diff.includes('+export const version = 2;'));

  const c2 = await commitProjectChangesAsync({ projectId, message: 'feat: v2 upgrade' });
  assert.equal(c2.committed, true);
  assert.ok(c2.commitHash);

  const log = await getProjectGitLogAsync(projectId, 10);
  assert.equal(log.length, 2);
  assert.equal(log[0].message, 'feat: v2 upgrade');
  assert.equal(log[1].message, 'feat: initial v1');

  // Switch back to main -> DB project_files MUST sync back to v1 and drop src/added-in-v2.ts!
  const brBack = await createOrSwitchGitBranchAsync({ projectId, branchName: 'main', createNew: false });
  assert.equal(brBack.branch, 'main');
  const dbFileOnMain = await asyncDb.get<{ content: string }>(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'src/app.ts'
  );
  assert.equal(dbFileOnMain?.content, 'export const version = 1;\n');

  // Switch back to feat/v2, plant a symlink pointing outside workspace, and rollback to c1:
  // 1) src/added-in-v2.ts MUST be removed from DB (Regression HIGH-4 exact tree rollback)
  // 2) symlink to /etc/passwd MUST NOT be synced into DB (Regression HIGH-3 symlink guard)
  await createOrSwitchGitBranchAsync({ projectId, branchName: 'feat/v2', createNew: false });
  try {
    fs.symlinkSync('/etc/passwd', path.join(workspaceDir, 'leak.txt'));
  } catch {
    // Ignore if symlink creation unsupported
  }
  const rb = await rollbackProjectToCommitAsync({ projectId, commitHash: c1.commitHash! });
  assert.ok(rb.restoredFiles >= 2);
  const dbFileAfterRollback = await asyncDb.get<{ content: string }>(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'src/app.ts'
  );
  assert.equal(dbFileAfterRollback?.content, 'export const version = 1;\n');
  const extraAfterRollback = await asyncDb.get(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'src/added-in-v2.ts'
  );
  assert.equal(extraAfterRollback, undefined, 'Files added after target commit must be removed by rollback');
  const leakRow = await asyncDb.get(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'leak.txt'
  );
  assert.equal(leakRow, undefined, 'Symlink target outside workspace must never be synced into DB');

  // Connect GitHub remote (validates HTTPS GitHub URL and sets git origin cleanly without credentials)
  const remote = await connectProjectGitHubRemoteAsync(projectId, 'randyponampi73-cpu/Carmen1', 'main');
  assert.equal(remote.owner, 'randyponampi73-cpu');
  assert.equal(remote.repoUrl, 'https://github.com/randyponampi73-cpu/Carmen1.git');

  // Regression HIGH-4: create a genuine Git merge conflict (MERGE_HEAD present) and verify
  // getProjectGitStatusAsync() preserves conflict markers and reports conflicted: ['src/app.ts']!
  await execFileAsync('git', ['checkout', '-f', 'main'], { cwd: workspaceDir });
  fs.writeFileSync(path.join(workspaceDir, 'src/app.ts'), 'export const version = 100;\n', 'utf8');
  await execFileAsync('git', ['add', 'src/app.ts'], { cwd: workspaceDir });
  await execFileAsync('git', ['commit', '-m', 'main conflict change'], { cwd: workspaceDir });
  let mergeFailed = false;
  try {
    await execFileAsync('git', ['merge', 'feat/v2'], { cwd: workspaceDir });
  } catch {
    mergeFailed = true;
  }
  assert.equal(mergeFailed, true, 'Expected real git merge conflict');
  const conflictStatus = await getProjectGitStatusAsync(projectId);
  assert.ok(
    conflictStatus.conflicted.includes('src/app.ts'),
    `getProjectGitStatusAsync must preserve MERGE_HEAD and report conflicted src/app.ts, got: ${JSON.stringify(conflictStatus.conflicted)}`
  );
  const diskContentDuringConflict = fs.readFileSync(path.join(workspaceDir, 'src/app.ts'), 'utf8');
  assert.ok(diskContentDuringConflict.includes('<<<<<<<'), 'Conflict markers on disk must not be overwritten');
  await execFileAsync('git', ['merge', '--abort'], { cwd: workspaceDir });
});

test('Orchestrator enforces persisted projects.locked_paths_json on write_file, edit_file, and delete_file', async () => {
  const { userId, projectId } = await createUserAndProject('Locked Paths Guard', ['src/protected.ts', 'config']);
  await seedFile(projectId, 'src/protected.ts', 'export const SECRET_GUARD = "DO_NOT_TOUCH";\n');
  await seedFile(projectId, 'config/settings.json', '{"env":"prod"}\n');
  await seedFile(projectId, 'src/open.ts', 'export const count = 1;\n');

  const toolResults: Array<{ name: string; status: string; detail: string }> = [];
  const adapter = makeScriptedAdapter([
    [
      {
        type: 'tool_call',
        id: 'open_1',
        name: 'write_file',
        arguments: { path: 'src/open.ts', content: 'export const count = 2;\n' },
      },
      {
        type: 'tool_call',
        id: 'lock_1',
        name: 'write_file',
        arguments: { path: 'src/protected.ts', content: 'export const HACKED = true;\n' },
      },
      {
        type: 'tool_call',
        id: 'lock_2',
        name: 'edit_file',
        arguments: { path: 'config/settings.json', search: '"prod"', replace: '"hacked"' },
      },
      {
        type: 'tool_call',
        id: 'lock_3',
        name: 'delete_file',
        arguments: { path: 'src/protected.ts' },
      },
      { type: 'done' },
    ],
    [{ type: 'text_delta', text: 'Updated unlocked file only.' }, { type: 'done' }],
  ]);

  await runAgentTurn({
    projectId,
    userId,
    prompt: 'Update project files',
    mode: 'build',
    adapterConfig: dummyAdapterCfg,
    modelId: 'test-model',
    adapterOverride: adapter,
    autoVerifyAfterMutation: false,
    forceEmptySkills: true,
    emit: (event, payload) => {
      if (event === 'tool_event' && payload && typeof payload === 'object') {
        const p = payload as { tool?: string; status?: string; detail?: string };
        if (p.status === 'success' || p.status === 'error') {
          toolResults.push({
            name: String(p.tool || ''),
            status: String(p.status || ''),
            detail: String(p.detail || ''),
          });
        }
      }
    },
  });

  // Verify unlocked write succeeded first
  assert.equal(toolResults[0]?.status, 'success');

  // Verify locked mutations (write_file, edit_file, delete_file) were all blocked with FILE_LOCKED
  assert.equal(toolResults[1]?.status, 'error');
  assert.ok(toolResults[1]?.detail.includes('FILE_LOCKED'), `Expected FILE_LOCKED, got: ${toolResults[1]?.detail}`);
  assert.equal(toolResults[2]?.status, 'error');
  assert.ok(toolResults[2]?.detail.includes('FILE_LOCKED'), `Expected FILE_LOCKED, got: ${toolResults[2]?.detail}`);
  assert.equal(toolResults[3]?.status, 'error');
  assert.ok(toolResults[3]?.detail.includes('FILE_LOCKED'), `Expected FILE_LOCKED, got: ${toolResults[3]?.detail}`);

  // Verify DB contents prove locked files remained untouched while unlocked file updated
  const protectedRow = await asyncDb.get<{ content: string }>(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'src/protected.ts'
  );
  assert.equal(protectedRow?.content, 'export const SECRET_GUARD = "DO_NOT_TOUCH";\n');

  const configRow = await asyncDb.get<{ content: string }>(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'config/settings.json'
  );
  assert.equal(configRow?.content, '{"env":"prod"}\n');

  const openRow = await asyncDb.get<{ content: string }>(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'src/open.ts'
  );
  assert.equal(openRow?.content, 'export const count = 2;\n');
});

test('Preview runtime bridge injects nonce-authenticated Visual Element Inspector', () => {
  const html = '<!doctype html><html><head><title>App</title></head><body><h1>Hello</h1></body></html>';
  const injected = injectPreviewRuntimeBridge(html, 'prj_vis_1', '', '/preview/prj_vis_1/', {
    bridgeNonce: 'nonce_abc123def456',
    parentOrigin: 'http://localhost:3000',
  });
  assert.ok(injected.includes('carmen-preview-inspect-mode'), 'Must include visual inspect mode listener');
  assert.ok(injected.includes('carmen-preview-element-selected'), 'Must post selected element payload');
  assert.ok(injected.includes('nonce_abc123def456'), 'Must bind inspector messages to bridgeNonce');
});

test('Pre-commit reviewProjectGitChangesAsync reports diff stats, conflict markers, regression importers, and security alerts', async () => {
  const { reviewProjectGitChangesAsync } = await import('./gitService');
  const { projectId } = await createUserAndProject('git_review_unit');
  await seedFile(projectId, 'src/utils.ts', 'export const fmt = (n: number) => String(n);\n');
  await seedFile(projectId, 'src/index.ts', 'import { fmt } from "./utils";\nconsole.log(fmt(1));\n');
  await ensureProjectGitRepoAsync(projectId);
  await commitProjectChangesAsync({ projectId, message: 'base commit' });

  await seedFile(projectId, 'src/utils.ts', 'export const fmt = (n: number) => `$${n}`;\n');
  await seedFile(projectId, 'src/unsafe.ts', 'const html = el.innerHTML = userInput;\n');
  const review = await reviewProjectGitChangesAsync(projectId);

  assert.equal(review.totalChangedFiles, 2);
  assert.ok(review.addedLines >= 1);
  assert.ok(review.potentialRegressions.some((r) => r.includes('src/index.ts')));
  assert.ok(review.securityImplications.some((s) => /XSS|innerHTML/i.test(s)));
  assert.equal(review.mergeConflictFiles.length, 0);
  assert.ok(review.suggestedCommitMessage.startsWith('feat'));
});

test('Group 1 regression: parseGitHubRepoUrl rejects owner/.git and git status/commit refuse symlinked .git directory', async () => {
  assert.equal(parseGitHubRepoUrl('https://github.com/owner/.git'), null);

  const { userId, projectId } = await createUserAndProject('Symlink Git Guard');
  await seedFile(projectId, 'README.md', '# Hello\n');
  const outsideGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-git-symlink-out-'));
  let workspaceDir = '';
  try {
    workspaceDir = await ensureProjectGitRepoAsync(projectId);
    fs.rmSync(path.join(workspaceDir, '.git'), { recursive: true, force: true });
    fs.symlinkSync(outsideGitDir, path.join(workspaceDir, '.git'));

    await assert.rejects(() => getProjectGitStatusAsync(projectId), /symlink|\.git|AMAN|UNSAFE/i);
    await assert.rejects(
      () => commitProjectChangesAsync({ projectId, message: 'test symlink block' }),
      /symlink|\.git|AMAN|UNSAFE/i
    );
  } finally {
    fs.rmSync(outsideGitDir, { recursive: true, force: true });
    if (workspaceDir) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
    await asyncDb.run('DELETE FROM project_files WHERE project_id = ?', projectId);
    await asyncDb.run('DELETE FROM projects WHERE id = ?', projectId);
    await asyncDb.run('DELETE FROM users WHERE id = ?', userId);
  }
});

test('A5-01 regression: blocks inline [core] worktree, extensions.worktreeConfig, config.worktree, alternates, nested .git symlinks, and malicious .gitattributes', async () => {
  const { userId, projectId } = await createUserAndProject('Git Config Hardening');
  await seedFile(projectId, 'README.md', '# Hello\n');
  let workspaceDir = '';
  try {
    workspaceDir = await ensureProjectGitRepoAsync(projectId);
    const gitDir = path.join(workspaceDir, '.git');
    const cfgPath = path.join(gitDir, 'config');
    const originalCfg = fs.readFileSync(cfgPath, 'utf8');

    // 1. Inline [core] worktree = /etc on same line
    fs.writeFileSync(cfgPath, `${originalCfg}\n[core] worktree = /etc\n`, 'utf8');
    await assert.rejects(() => getProjectGitStatusAsync(projectId), /berbahaya|diblokir|tidak diizinkan|unsafe/i);

    // 2. [extensions] worktreeConfig = true
    fs.writeFileSync(cfgPath, `${originalCfg}\n[extensions]\n\tworktreeConfig = true\n`, 'utf8');
    await assert.rejects(() => getProjectGitStatusAsync(projectId), /berbahaya|diblokir|tidak diizinkan|unsafe/i);

    // 3. Inline [remote "origin"] uploadpack = /bin/sh
    fs.writeFileSync(cfgPath, `${originalCfg}\n[remote "origin"] uploadpack = /bin/sh\n`, 'utf8');
    await assert.rejects(() => getProjectGitStatusAsync(projectId), /berbahaya|diblokir|tidak diizinkan|unsafe/i);

    // Restore clean config
    fs.writeFileSync(cfgPath, originalCfg, 'utf8');

    // 4. .git/config.worktree
    fs.writeFileSync(path.join(gitDir, 'config.worktree'), '[core]\n\tworktree = /etc\n', 'utf8');
    await assert.rejects(() => getProjectGitStatusAsync(projectId), /config\.worktree|berbahaya|diblokir/i);
    fs.rmSync(path.join(gitDir, 'config.worktree'), { force: true });

    // 5. .git/objects/info/alternates
    fs.mkdirSync(path.join(gitDir, 'objects', 'info'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'objects', 'info', 'alternates'), '/etc\n', 'utf8');
    await assert.rejects(() => getProjectGitStatusAsync(projectId), /alternates|berbahaya|diblokir/i);
    fs.rmSync(path.join(gitDir, 'objects', 'info', 'alternates'), { force: true });

    // 6. Nested symlink inside .git/
    fs.mkdirSync(path.join(gitDir, 'hooks'), { recursive: true });
    fs.symlinkSync('/etc/passwd', path.join(gitDir, 'hooks', 'evil-link'));
    await assert.rejects(() => getProjectGitStatusAsync(projectId), /symlink/i);
    fs.rmSync(path.join(gitDir, 'hooks', 'evil-link'), { force: true });

    // 7. Malicious .gitattributes filter directive
    await seedFile(projectId, '.gitattributes', '* filter=pwn\n');
    await assert.rejects(() => getProjectGitStatusAsync(projectId), /gitattributes|filter|berbahaya|diblokir/i);
    await asyncDb.run('DELETE FROM project_files WHERE project_id = ? AND path = ?', projectId, '.gitattributes');
    fs.rmSync(path.join(workspaceDir, '.gitattributes'), { force: true });

    // Clean repo works again
    const okStatus = await getProjectGitStatusAsync(projectId);
    assert.equal(okStatus.initialized, true);
  } finally {
    if (workspaceDir) fs.rmSync(workspaceDir, { recursive: true, force: true });
    await asyncDb.run('DELETE FROM project_files WHERE project_id = ?', projectId);
    await asyncDb.run('DELETE FROM projects WHERE id = ?', projectId);
    await asyncDb.run('DELETE FROM users WHERE id = ?', userId);
  }
});

test('A5-18 regression: strips .gitignore negation bypass for .env/.pem and blocks staging symlinks', async () => {
  const { userId, projectId } = await createUserAndProject('Gitignore Negation & Symlink Staging');
  await seedFile(projectId, 'src/index.ts', 'export const ok = true;\n');
  await seedFile(projectId, '.gitignore', '.env\n!.env\n!*.pem\n!.env.example\n');
  let workspaceDir = '';
  try {
    workspaceDir = await ensureProjectGitRepoAsync(projectId);
    fs.writeFileSync(path.join(workspaceDir, '.env'), 'SECRET=topsecret\n', 'utf8');
    fs.writeFileSync(path.join(workspaceDir, 'cert.pem'), 'PRIVATE-KEY\n', 'utf8');
    fs.writeFileSync(path.join(workspaceDir, '.env.example'), 'SECRET=changeme\n', 'utf8');

    const c = await commitProjectChangesAsync({ projectId, message: 'chore: verify negation stripped' });
    assert.equal(c.committed, true);

    const gitignoreText = fs.readFileSync(path.join(workspaceDir, '.gitignore'), 'utf8');
    assert.equal(gitignoreText.split(/\r?\n/).some((l) => l.trim() === '!.env'), false, '!.env negation must be stripped');
    assert.equal(gitignoreText.split(/\r?\n/).some((l) => l.trim() === '!*.pem'), false, '!*.pem negation must be stripped');
    assert.equal(gitignoreText.split(/\r?\n/).some((l) => l.trim() === '!.env.example'), true, '!.env.example must be preserved');

    const tree = await execFileAsync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: workspaceDir });
    assert.equal(tree.stdout.split('\n').includes('.env'), false, '.env must never be committed');
    assert.equal(tree.stdout.split('\n').includes('cert.pem'), false, 'cert.pem must never be committed');
  } finally {
    if (workspaceDir) fs.rmSync(workspaceDir, { recursive: true, force: true });
    await asyncDb.run('DELETE FROM project_files WHERE project_id = ?', projectId);
    await asyncDb.run('DELETE FROM projects WHERE id = ?', projectId);
    await asyncDb.run('DELETE FROM users WHERE id = ?', userId);
  }
});

test('A5-08 regression: merge conflict can be aborted or resolved from DB and committed cleanly', async () => {
  const { abortProjectGitMergeAsync } = await import('./gitService');
  const { userId, projectId } = await createUserAndProject('Git Merge Recovery');
  await seedFile(projectId, 'src/app.ts', 'export const v = "base";\n');
  let workspaceDir = '';
  try {
    workspaceDir = await ensureProjectGitRepoAsync(projectId);
    await commitProjectChangesAsync({ projectId, message: 'base' });
    await createOrSwitchGitBranchAsync({ projectId, branchName: 'feat/other', createNew: true });
    await seedFile(projectId, 'src/app.ts', 'export const v = "other";\n');
    await commitProjectChangesAsync({ projectId, message: 'other change' });
    await createOrSwitchGitBranchAsync({ projectId, branchName: 'main', createNew: false });
    await seedFile(projectId, 'src/app.ts', 'export const v = "main";\n');
    await commitProjectChangesAsync({ projectId, message: 'main change' });

    // Trigger real merge conflict
    await assert.rejects(() => execFileAsync('git', ['merge', 'feat/other'], { cwd: workspaceDir }));
    assert.equal(fs.existsSync(path.join(workspaceDir, '.git', 'MERGE_HEAD')), true);

    // 1. Commit MUST fail while conflict unresolved
    await assert.rejects(() => commitProjectChangesAsync({ projectId, message: 'premature merge commit' }), /konflik|MERGE_HEAD/i);

    // 2. Abort merge works cleanly and clears MERGE_HEAD
    const aborted = await abortProjectGitMergeAsync(projectId);
    assert.equal(aborted.aborted, true);
    assert.equal(fs.existsSync(path.join(workspaceDir, '.git', 'MERGE_HEAD')), false);

    // 3. Re-trigger merge conflict, sync conflicted content to DB, resolve in DB, and commit merge!
    await assert.rejects(() => execFileAsync('git', ['merge', 'feat/other'], { cwd: workspaceDir }));
    const conflictedDisk = fs.readFileSync(path.join(workspaceDir, 'src/app.ts'), 'utf8');
    await seedFile(projectId, 'src/app.ts', conflictedDisk);

    // Still refuses while DB has conflict markers
    await assert.rejects(() => commitProjectChangesAsync({ projectId, message: 'still conflicted' }), /konflik|MERGE_HEAD/i);

    // Wait 20ms so DB updated_at is strictly after MERGE_HEAD mtime, then save resolved content in DB
    await new Promise((r) => setTimeout(r, 25));
    await seedFile(projectId, 'src/app.ts', 'export const v = "merged-clean";\n');

    const mergeCommit = await commitProjectChangesAsync({ projectId, message: 'merge: resolve src/app.ts conflict' });
    assert.equal(mergeCommit.committed, true);
    assert.equal(fs.existsSync(path.join(workspaceDir, '.git', 'MERGE_HEAD')), false);
    const finalStatus = await getProjectGitStatusAsync(projectId);
    assert.equal(finalStatus.conflicted.length, 0);
    assert.equal(finalStatus.clean, true);
  } finally {
    if (workspaceDir) fs.rmSync(workspaceDir, { recursive: true, force: true });
    await asyncDb.run('DELETE FROM project_files WHERE project_id = ?', projectId);
    await asyncDb.run('DELETE FROM projects WHERE id = ?', projectId);
    await asyncDb.run('DELETE FROM users WHERE id = ?', userId);
  }
});

