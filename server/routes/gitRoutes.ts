import type { Express } from 'express';
import type { ProjectType } from '../../src/types';
import { refreshProjectCodeIndexAsync } from '../agent/codeMemory';
import { createVersionSnapshotAsync, hasActiveSession } from '../agent/orchestrator';
import { asyncDb } from '../db';
import { toBooleanFlag, toIsoTimestamp } from '../db/dialect';
import {
  abortProjectGitMergeAsync,
  commitProjectChangesAsync,
  connectProjectGitHubRemoteAsync,
  createGitHubPullRequestAsync,
  createOrSwitchGitBranchAsync,
  deleteUserGitHubTokenAsync,
  getProjectGitDiffAsync,
  getProjectGitLogAsync,
  getProjectGitStatusAsync,
  getUserGitHubConnectionAsync,
  GitStorageQuotaError,
  importGitHubRepositoryAsync,
  pullProjectFromGitHubAsync,
  pushProjectToGitHubAsync,
  reviewProjectGitChangesAsync,
  rollbackProjectToCommitAsync,
  saveUserGitHubTokenAsync,
} from '../git/gitService';
import type { AuthMiddleware, AuthedRequest } from '../middleware/auth';
import { asyncHandler } from '../middleware/httpHelpers';
import { gitNetworkRateLimiter, importRateLimiter } from '../middleware/rateLimiter';
import { invalidatePreviewCache } from '../runtime/preview';
import { getMasterKeyConfigurationError, scrubSecrets } from '../security';
import {
  checkUserProjectCountQuota,
  checkUserStorageQuota,
  withUserStorageLock,
} from '../services/projectQuotaService';
import { getAllUserSecrets } from '../services/providerKeyService';

export interface GitRoutesDeps {
  auth: AuthMiddleware;
}

export function registerGitRoutes(app: Express, deps: GitRoutesDeps): void {
  const { requireAuth, requireProjectOwner } = deps.auth;

  app.get('/api/github/connection', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const connection = await getUserGitHubConnectionAsync(req.user!.id);
    return res.json({ connection });
  }));

  app.put('/api/github/connection', requireAuth, gitNetworkRateLimiter, asyncHandler(async (req: AuthedRequest, res) => {
    const body = req.body && typeof req.body === 'object'
      ? (req.body as { token?: unknown; skipVerify?: unknown })
      : {};
    if (typeof body.token !== 'string' || !body.token.trim()) {
      return res.status(400).json({ error: 'Personal Access Token GitHub wajib diisi.' });
    }
    const keyConfigErr = getMasterKeyConfigurationError();
    if (keyConfigErr) {
      return res.status(503).json({ error: keyConfigErr });
    }
    try {
      const allowSkipVerify = process.env.NODE_ENV === 'test' && body.skipVerify === true;
      const connection = await saveUserGitHubTokenAsync(req.user!.id, body.token, {
        verifyWithGitHub: !allowSkipVerify,
      });
      return res.json({ connection });
    } catch (err) {
      return res.status(400).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal menyimpan token GitHub.', [body.token]),
      });
    }
  }));

  app.delete('/api/github/connection', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    await deleteUserGitHubTokenAsync(req.user!.id);
    return res.json({ ok: true, connection: await getUserGitHubConnectionAsync(req.user!.id) });
  }));

  app.post('/api/projects/import-github', requireAuth, importRateLimiter, asyncHandler(async (req: AuthedRequest, res) => {
    const body = req.body && typeof req.body === 'object'
      ? (req.body as { repoUrl?: unknown; branch?: unknown; name?: unknown })
      : {};
    if (typeof body.repoUrl !== 'string' || !body.repoUrl.trim()) {
      return res.status(400).json({ error: 'URL repositori GitHub wajib diisi.' });
    }
    const repoUrl = body.repoUrl.trim();
    const branch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined;
    const projectName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
    try {
      const lockedImport = await withUserStorageLock(req.user!.id, async () => {
        const countQuota = await checkUserProjectCountQuota(req.user!.id);
        if (!countQuota.ok) {
          return { errorStatus: 403 as const, errorBody: { error: countQuota.error, code: 'PROJECT_QUOTA_EXCEEDED' } };
        }
        const imported = await importGitHubRepositoryAsync({
          userId: req.user!.id,
          repoUrl,
          branch,
          projectName,
          checkStorageQuota: (bytes) => checkUserStorageQuota(req.user!.id, bytes),
        });
        return { errorStatus: null, imported };
      });
      if (lockedImport.errorStatus !== null) {
        return res.status(lockedImport.errorStatus).json(lockedImport.errorBody);
      }
      const imported = lockedImport.imported;
      await refreshProjectCodeIndexAsync(imported.projectId).catch((err) => {
        console.warn(`[CARMEN][INDEX] refreshProjectCodeIndexAsync failed (${imported.projectId}):`, err instanceof Error ? err.message : String(err));
      });
      const proj = await asyncDb.get<Record<string, unknown>>(
        'SELECT * FROM projects WHERE id = ?',
        imported.projectId
      );
      return res.status(201).json({
        project: proj
          ? {
              id: String(proj.id),
              name: String(proj.name),
              type: 'web' as ProjectType,
              stack: String(proj.stack),
              archived: toBooleanFlag(proj.archived),
              rules: String(proj.rules || ''),
              fileCount: imported.fileCount,
              versionCount: 0,
              lockedPaths: [],
              createdAt: toIsoTimestamp(proj.created_at),
              updatedAt: toIsoTimestamp(proj.updated_at),
            }
          : { id: imported.projectId, name: imported.name },
        fileCount: imported.fileCount,
        branch: imported.branch,
        scrubbedFiles: imported.scrubbedFiles,
        warning: imported.warning,
      });
    } catch (err) {
      if (err instanceof GitStorageQuotaError) {
        return res.status(413).json({ error: err.message, code: 'STORAGE_QUOTA_EXCEEDED' });
      }
      return res.status(400).json({
        error: scrubSecrets(
          err instanceof Error ? err.message : 'Gagal mengimpor repositori GitHub.',
          await getAllUserSecrets(req.user!.id)
        ),
      });
    }
  }));

  app.get('/api/projects/:id/git/status', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    try {
      const status = await getProjectGitStatusAsync(req.params.id);
      return res.json({ status });
    } catch (err) {
      const userSecrets = await getAllUserSecrets(req.user!.id).catch(() => []);
      return res.status(500).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal membaca status Git.', userSecrets),
      });
    }
  }));

  app.get('/api/projects/:id/git/diff', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    try {
      const targetPath = typeof req.query.path === 'string' && req.query.path.trim() ? req.query.path.trim() : undefined;
      const result = await getProjectGitDiffAsync(req.params.id, targetPath);
      return res.json(result);
    } catch (err) {
      const userSecrets = await getAllUserSecrets(req.user!.id).catch(() => []);
      return res.status(400).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal membaca diff Git.', userSecrets),
      });
    }
  }));

  app.get('/api/projects/:id/git/review', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    try {
      const summary = await reviewProjectGitChangesAsync(req.params.id);
      return res.json(summary);
    } catch (err) {
      const userSecrets = await getAllUserSecrets(req.user!.id).catch(() => []);
      return res.status(500).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal membuat ringkasan tinjauan perubahan Git.', userSecrets),
      });
    }
  }));

  app.get('/api/projects/:id/git/log', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    try {
      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 30;
      const commits = await getProjectGitLogAsync(req.params.id, Number.isFinite(limit) ? limit : 30);
      return res.json({ commits });
    } catch (err) {
      const userSecrets = await getAllUserSecrets(req.user!.id).catch(() => []);
      return res.status(500).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal membaca riwayat commit.', userSecrets),
      });
    }
  }));

  app.post('/api/projects/:id/git/commit', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    if (hasActiveSession(req.params.id)) {
      return res.status(409).json({
        error: 'Sesi AI sedang berjalan untuk proyek ini. Tunggu hingga selesai sebelum membuat commit.',
        code: 'AGENT_SESSION_ACTIVE',
      });
    }
    const body = req.body && typeof req.body === 'object' ? (req.body as { message?: unknown }) : {};
    if (typeof body.message !== 'string' || body.message.trim().length < 2) {
      return res.status(400).json({ error: 'Pesan commit minimal 2 karakter.' });
    }
    try {
      const result = await commitProjectChangesAsync({
        projectId: req.params.id,
        message: body.message.trim(),
        authorName: req.user?.name || 'CARMEN Developer',
        authorEmail: req.user?.email || 'developer@carmen.local',
      });
      const status = await getProjectGitStatusAsync(req.params.id);
      return res.json({ ...result, status });
    } catch (err) {
      const userSecrets = await getAllUserSecrets(req.user!.id).catch(() => []);
      return res.status(400).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal membuat commit.', userSecrets),
      });
    }
  }));

  app.post('/api/projects/:id/git/merge/abort', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    if (hasActiveSession(req.params.id)) {
      return res.status(409).json({
        error: 'Sesi AI sedang berjalan untuk proyek ini. Tunggu hingga selesai sebelum membatalkan merge.',
        code: 'AGENT_SESSION_ACTIVE',
      });
    }
    try {
      const result = await abortProjectGitMergeAsync(req.params.id);
      if (result.aborted) {
        invalidatePreviewCache(req.params.id);
        await refreshProjectCodeIndexAsync(req.params.id).catch((err) => {
          console.warn(`[CARMEN][INDEX] refreshProjectCodeIndexAsync failed (${req.params.id}):`, err instanceof Error ? err.message : String(err));
        });
      }
      const status = await getProjectGitStatusAsync(req.params.id);
      return res.json({ ...result, status });
    } catch (err) {
      const userSecrets = await getAllUserSecrets(req.user!.id).catch(() => []);
      return res.status(400).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal membatalkan merge Git.', userSecrets),
      });
    }
  }));

  app.post('/api/projects/:id/git/branch', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    if (hasActiveSession(req.params.id)) {
      return res.status(409).json({
        error: 'Sesi AI sedang berjalan untuk proyek ini. Tunggu hingga selesai sebelum berpindah branch.',
        code: 'AGENT_SESSION_ACTIVE',
      });
    }
    const body = req.body && typeof req.body === 'object'
      ? (req.body as { branch?: unknown; createNew?: unknown })
      : {};
    if (typeof body.branch !== 'string' || !body.branch.trim()) {
      return res.status(400).json({ error: 'Nama branch wajib diisi.' });
    }
    try {
      const result = await createOrSwitchGitBranchAsync({
        projectId: req.params.id,
        branchName: body.branch.trim(),
        createNew: body.createNew === true,
      });
      invalidatePreviewCache(req.params.id);
      await refreshProjectCodeIndexAsync(req.params.id).catch((err) => {
        console.warn(`[CARMEN][INDEX] refreshProjectCodeIndexAsync failed (${req.params.id}):`, err instanceof Error ? err.message : String(err));
      });
      const status = await getProjectGitStatusAsync(req.params.id);
      return res.json({ ...result, status });
    } catch (err) {
      const userSecrets = await getAllUserSecrets(req.user!.id).catch(() => []);
      return res.status(400).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal berpindah branch.', userSecrets),
      });
    }
  }));

  app.post('/api/projects/:id/git/rollback', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    if (hasActiveSession(req.params.id)) {
      return res.status(409).json({
        error: 'Sesi AI sedang berjalan untuk proyek ini. Tunggu hingga selesai sebelum rollback Git.',
        code: 'AGENT_SESSION_ACTIVE',
      });
    }
    const body = req.body && typeof req.body === 'object' ? (req.body as { commitHash?: unknown }) : {};
    if (typeof body.commitHash !== 'string' || !body.commitHash.trim()) {
      return res.status(400).json({ error: 'Hash commit wajib diisi.' });
    }
    try {
      await createVersionSnapshotAsync(req.params.id, null, `Before Git rollback to ${body.commitHash.trim().slice(0, 7)}`);
      const result = await rollbackProjectToCommitAsync({
        projectId: req.params.id,
        commitHash: body.commitHash.trim(),
      });
      invalidatePreviewCache(req.params.id);
      await refreshProjectCodeIndexAsync(req.params.id).catch((err) => {
        console.warn(`[CARMEN][INDEX] refreshProjectCodeIndexAsync failed (${req.params.id}):`, err instanceof Error ? err.message : String(err));
      });
      const status = await getProjectGitStatusAsync(req.params.id);
      return res.json({ ok: true, ...result, status });
    } catch (err) {
      const userSecrets = await getAllUserSecrets(req.user!.id).catch(() => []);
      return res.status(400).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal rollback ke commit target.', userSecrets),
      });
    }
  }));

  app.put('/api/projects/:id/git/remote', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const body = req.body && typeof req.body === 'object'
      ? (req.body as { repoUrl?: unknown; defaultBranch?: unknown })
      : {};
    if (typeof body.repoUrl !== 'string' || !body.repoUrl.trim()) {
      return res.status(400).json({ error: 'URL repositori GitHub wajib diisi.' });
    }
    try {
      const remote = await connectProjectGitHubRemoteAsync(
        req.params.id,
        body.repoUrl.trim(),
        typeof body.defaultBranch === 'string' && body.defaultBranch.trim() ? body.defaultBranch.trim() : 'main'
      );
      const status = await getProjectGitStatusAsync(req.params.id);
      return res.json({ remote, status });
    } catch (err) {
      const userSecrets = await getAllUserSecrets(req.user!.id).catch(() => []);
      return res.status(400).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal menghubungkan remote GitHub.', userSecrets),
      });
    }
  }));

  app.post('/api/projects/:id/git/pull', requireAuth, requireProjectOwner, gitNetworkRateLimiter, asyncHandler(async (req: AuthedRequest, res) => {
    if (hasActiveSession(req.params.id)) {
      return res.status(409).json({
        error: 'Sesi AI sedang berjalan untuk proyek ini. Tunggu hingga selesai sebelum pull dari GitHub.',
        code: 'AGENT_SESSION_ACTIVE',
      });
    }
    const body = req.body && typeof req.body === 'object' ? (req.body as { branch?: unknown }) : {};
    try {
      const result = await pullProjectFromGitHubAsync({
        projectId: req.params.id,
        userId: req.user!.id,
        branch: typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined,
      });
      if (!result.ok && result.conflictedFiles.length > 0) {
        invalidatePreviewCache(req.params.id);
        const status = await getProjectGitStatusAsync(req.params.id);
        return res.status(409).json({ ...result, status });
      }
      invalidatePreviewCache(req.params.id);
      await refreshProjectCodeIndexAsync(req.params.id).catch((err) => {
        console.warn(`[CARMEN][INDEX] refreshProjectCodeIndexAsync failed (${req.params.id}):`, err instanceof Error ? err.message : String(err));
      });
      const status = await getProjectGitStatusAsync(req.params.id);
      return res.json({ ...result, status });
    } catch (err) {
      return res.status(400).json({
        error: scrubSecrets(
          err instanceof Error ? err.message : 'Gagal pull dari GitHub.',
          await getAllUserSecrets(req.user!.id)
        ),
      });
    }
  }));

  app.post('/api/projects/:id/git/push', requireAuth, requireProjectOwner, gitNetworkRateLimiter, asyncHandler(async (req: AuthedRequest, res) => {
    const body = req.body && typeof req.body === 'object'
      ? (req.body as { branch?: unknown; confirmed?: unknown })
      : {};
    if (body.confirmed !== true) {
      return res.status(400).json({ error: 'Konfirmasi eksplisit (confirmed: true) diperlukan sebelum push ke GitHub.' });
    }
    try {
      const result = await pushProjectToGitHubAsync({
        projectId: req.params.id,
        userId: req.user!.id,
        branch: typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined,
      });
      const status = await getProjectGitStatusAsync(req.params.id);
      return res.json({ ...result, status });
    } catch (err) {
      return res.status(400).json({
        error: scrubSecrets(
          err instanceof Error ? err.message : 'Gagal push ke GitHub.',
          await getAllUserSecrets(req.user!.id)
        ),
      });
    }
  }));

  app.post('/api/projects/:id/git/pr', requireAuth, requireProjectOwner, gitNetworkRateLimiter, asyncHandler(async (req: AuthedRequest, res) => {
    const body = req.body && typeof req.body === 'object'
      ? (req.body as { title?: unknown; body?: unknown; head?: unknown; base?: unknown })
      : {};
    if (typeof body.title !== 'string' || body.title.trim().length < 3) {
      return res.status(400).json({ error: 'Judul Pull Request wajib diisi minimal 3 karakter.' });
    }
    try {
      const pr = await createGitHubPullRequestAsync({
        projectId: req.params.id,
        userId: req.user!.id,
        title: body.title.trim(),
        body: typeof body.body === 'string' ? body.body : '',
        head: typeof body.head === 'string' && body.head.trim() ? body.head.trim() : undefined,
        base: typeof body.base === 'string' && body.base.trim() ? body.base.trim() : undefined,
      });
      return res.status(201).json({ pullRequest: pr });
    } catch (err) {
      return res.status(400).json({
        error: scrubSecrets(
          err instanceof Error ? err.message : 'Gagal membuat Pull Request.',
          await getAllUserSecrets(req.user!.id)
        ),
      });
    }
  }));

}
