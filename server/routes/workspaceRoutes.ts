import crypto from 'node:crypto';
import path from 'node:path';
import type { Express } from 'express';
import type { PreviewHealthReport, ProjectType } from '../../src/types';
import {
  countSnapshotFiles,
  createVersionSnapshotAsync,
  formatByteLimitLabel,
  hasActiveSession,
  hydrateVersionSnapshotAsync,
  MAX_PROJECT_FILE_BYTES,
  MAX_PROJECT_FILES,
} from '../agent/orchestrator';
import {
  normalizeStoredPermissionMode,
  resolveEffectivePermissionMode,
  type SandboxModeKind,
} from '../agent/permissionPolicy';
import { asyncDb } from '../db';
import { parseJsonColumn, toBooleanFlag, toIsoTimestamp } from '../db/dialect';
import { getTenantSchemaName } from '../db/postgres';
import { listProjectDeploymentsAsync } from '../deploy/adapters';
import { registerMcpRoutes } from '../mcp/routes';
import type { AuthMiddleware, AuthedRequest } from '../middleware/auth';
import { asyncHandler } from '../middleware/httpHelpers';
import { mcpRateLimiter } from '../middleware/rateLimiter';
import { backendRuntimeManager } from '../runtime/backendRuntime';
import { verifyProjectInBrowserAsync } from '../runtime/browserVerifier';
import { resolveEffectiveFreeSandboxStatusAsync } from '../runtime/freeContainer';
import {
  detectProjectArchitectureAsync,
  getPreviewIdleTimeoutMs,
  inspectPreviewEntryHealth,
  invalidatePreviewCache,
  previewLifecycleManager,
} from '../runtime/preview';
import { runtimeManager } from '../runtime/runtimeAdapter';
import {
  getDependencyInstallState,
  getSandboxDatabaseIsolationStatus,
  invalidateDependencyInstallState,
  isProtectedRuntimeEnvKey,
  projectRuntime,
} from '../runtime/sandbox';
import {
  createPreviewToken,
  encryptSecret,
  getMasterKeyConfigurationError,
  normalizeProjectPath,
  scrubSecrets,
  sha256,
} from '../security';
import {
  checkUserStorageQuota,
  withUserStorageLock,
} from '../services/projectQuotaService';
import { getAllUserSecrets } from '../services/providerKeyService';

export interface WorkspaceRoutesDeps {
  auth: AuthMiddleware;
  chatAdmittingProjects: Set<string>;
}

export function registerWorkspaceRoutes(app: Express, deps: WorkspaceRoutesDeps): void {
  const { requireAuth, requireProjectOwner } = deps.auth;
  const { chatAdmittingProjects } = deps;

  app.get('/api/projects/:id/preview-token', requireAuth, requireProjectOwner, (req: AuthedRequest, res) => {
    const token = createPreviewToken(req.params.id, req.user!.id, 3600);
    return res.json({
      token,
      previewOrigin: process.env.PREVIEW_ORIGIN || '',
      expiresInSeconds: 3600,
    });
  });

  app.get('/api/projects/:id/workspace', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const proj = req.project!;
    previewLifecycleManager.touchPreviewSession(req.params.id, req.user!.id);
    const runtimeState = await projectRuntime.ensureReadyAsync(req.params.id);
    const previewToken = createPreviewToken(req.params.id, req.user!.id, 3600);

    const files = await asyncDb.all<Record<string, unknown>>(
      'SELECT id, project_id, path, content, hash, updated_at FROM project_files WHERE project_id = ? ORDER BY path',
      req.params.id
    );

    const messages = await asyncDb.all<Record<string, unknown>>(
      'SELECT * FROM messages WHERE project_id = ? ORDER BY created_at ASC, rowid ASC',
      req.params.id
    );

    const versions = await asyncDb.all<Record<string, unknown>>(
      'SELECT id, project_id, message_id, label, snapshot_json, created_at FROM project_versions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC',
      req.params.id
    );

    const envVars = await asyncDb.all<{ id: string; key: string; updated_at: string }>(
      'SELECT id, key, updated_at FROM env_vars WHERE project_id = ? ORDER BY key',
      req.params.id
    );

    const freeSandboxCfg = await resolveEffectiveFreeSandboxStatusAsync();
    const sandboxMode: SandboxModeKind =
      freeSandboxCfg.active && freeSandboxCfg.mode === 'host'
        ? 'host'
        : freeSandboxCfg.active && freeSandboxCfg.mode === 'container'
          ? 'container'
          : 'normal';
    const storedPermissionMode = normalizeStoredPermissionMode(proj.permission_mode);

    return res.json({
      project: {
        id: String(proj.id),
        name: String(proj.name),
        type: 'web' as ProjectType,
        stack: String(proj.stack),
        archived: toBooleanFlag(proj.archived),
        rules: String(proj.rules || ''),
        fileCount: files.length,
        versionCount: versions.length,
        lockedPaths: parseJsonColumn<string[]>(proj.locked_paths_json, []),
        sandboxNetworkEnabled: toBooleanFlag(proj.sandbox_network_enabled),
        permissionMode: storedPermissionMode,
        effectivePermissionMode: resolveEffectivePermissionMode(storedPermissionMode, sandboxMode),
        createdAt: toIsoTimestamp(proj.created_at),
        updatedAt: toIsoTimestamp(proj.updated_at),
      },
      previewToken,
      previewOrigin: process.env.PREVIEW_ORIGIN || '',
      runtimeStatus: runtimeState.status,
      runtimeError: runtimeState.error ?? null,
      agentActive: hasActiveSession(req.params.id),
      files: files.map((f) => ({
        id: String(f.id),
        projectId: String(f.project_id),
        path: String(f.path),
        content: String(f.content),
        hash: String(f.hash),
        updatedAt: toIsoTimestamp(f.updated_at),
      })),
      messages: messages.map((m) => {
        const parsedToolEventsRaw = parseJsonColumn<unknown>(m.tool_events_json, []);
        const parsedToolEvents = Array.isArray(parsedToolEventsRaw) ? parsedToolEventsRaw : [];
        return {
          id: String(m.id),
          projectId: String(m.project_id),
          role: String(m.role) as 'user' | 'assistant',
          content: String(m.content),
          mode: String(m.mode || 'build') as 'build' | 'discuss',
          plan: (m.plan as string | null) ?? null,
          toolEvents: parsedToolEvents,
          provider: (m.provider as string | null) ?? null,
          model: (m.model as string | null) ?? null,
          tokensIn: m.tokens_in !== null ? Number(m.tokens_in) : null,
          tokensOut: m.tokens_out !== null ? Number(m.tokens_out) : null,
          estimatedCostUsd: m.estimated_cost_usd !== null ? Number(m.estimated_cost_usd) : null,
          versionId: (m.version_id as string | null) ?? null,
          createdAt: toIsoTimestamp(m.created_at),
        };
      }),
      versions: versions.map((v) => {
        const fileCount = countSnapshotFiles(v.snapshot_json);
        return {
          id: String(v.id),
          projectId: String(v.project_id),
          messageId: (v.message_id as string | null) ?? null,
          label: String(v.label),
          fileCount,
          createdAt: toIsoTimestamp(v.created_at),
        };
      }),
      envVars: envVars.map((e) => ({
        id: e.id,
        key: e.key,
        maskedValue: '••••••••',
        updatedAt: toIsoTimestamp(e.updated_at),
      })),
      logs: await projectRuntime.getLogsAsync(req.params.id),
      deployments: await listProjectDeploymentsAsync(req.params.id),
    });
  }));

  app.put('/api/projects/:id/files', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const { path: rawPath, content } = req.body as { path?: string; content?: string };
    const norm = normalizeProjectPath(rawPath || '');
    if (!norm) return res.status(400).json({ error: 'Path file tidak valid.' });
    const lowerSegments = norm.toLowerCase().split('/');
    if (lowerSegments.includes('.git') || lowerSegments.includes('.carmen-runtime')) {
      return res.status(400).json({
        error: 'Path internal (.git / .carmen-runtime) tidak diizinkan dimodifikasi langsung demi keamanan sandbox.',
        code: 'PROTECTED_INTERNAL_PATH',
      });
    }
    const baseName = path.posix.basename(norm).toLowerCase();
    if (
      (baseName === '.env' || baseName.startsWith('.env.')) &&
      baseName !== '.env.example' &&
      baseName !== '.env.sample' &&
      baseName !== '.env.template'
    ) {
      return res.status(400).json({
        error: 'File .env tidak diizinkan disimpan di kode proyek. Gunakan tab Env Vars untuk menyimpan secret secara terenkripsi.',
        code: 'ENV_FILE_FORBIDDEN',
      });
    }

    if (content !== undefined && typeof content !== 'string') {
      return res.status(400).json({ error: 'Konten file harus berupa teks.' });
    }
    const rawContent = content ?? '';
    if (Buffer.byteLength(rawContent, 'utf8') > MAX_PROJECT_FILE_BYTES) {
      return res.status(400).json({
        error: `Ukuran file melebihi batas maksimal ${formatByteLimitLabel(MAX_PROJECT_FILE_BYTES)}.`,
      });
    }

    const cleanContent = scrubSecrets(rawContent, await getAllUserSecrets(req.user!.id));
    const writeResult = await withUserStorageLock(req.user!.id, async () => {
      const existing = await asyncDb.get<{ id: string; content: string }>(
        'SELECT id, content FROM project_files WHERE project_id = ? AND path = ?',
        req.params.id,
        norm
      );
      const previousBytes = existing ? Buffer.byteLength(existing.content, 'utf8') : 0;
      const deltaBytes = Math.max(0, Buffer.byteLength(cleanContent, 'utf8') - previousBytes);
      if (deltaBytes > 0) {
        const storageQuota = await checkUserStorageQuota(req.user!.id, deltaBytes);
        if (!storageQuota.ok) {
          return { status: 413 as const, body: { error: storageQuota.error, code: 'STORAGE_QUOTA_EXCEEDED' } };
        }
      }

      if (existing) {
        await asyncDb.run(
          `UPDATE project_files SET content = ?, hash = ?, updated_at = datetime('now') WHERE id = ?`,
          cleanContent,
          sha256(cleanContent),
          existing.id
        );
      } else {
        const countRow = await asyncDb.get<{ c: number | string }>(
          'SELECT COUNT(*) as c FROM project_files WHERE project_id = ?',
          req.params.id
        );
        if (Number(countRow?.c ?? 0) >= MAX_PROJECT_FILES) {
          return {
            status: 400 as const,
            body: { error: `Batas maksimal ${MAX_PROJECT_FILES} file per proyek tercapai.` },
          };
        }
        await asyncDb.run(
          `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
          crypto.randomUUID(),
          req.params.id,
          norm,
          cleanContent,
          sha256(cleanContent)
        );
      }
      return { status: 200 as const, body: null };
    });

    if (writeResult.status !== 200) {
      return res.status(writeResult.status).json(writeResult.body);
    }

    await asyncDb.run(`UPDATE projects SET updated_at = datetime('now') WHERE id = ?`, req.params.id);
    if (
      norm === 'package.json' ||
      norm === 'package-lock.json' ||
      norm === 'yarn.lock' ||
      norm === 'pnpm-lock.yaml' ||
      norm === 'bun.lock' ||
      norm === 'bun.lockb'
    ) {
      invalidateDependencyInstallState(req.params.id);
    }
    await backendRuntimeManager.invalidateOnFilesChanged(req.params.id, [norm]);
    projectRuntime.clearError(req.params.id);
    const runtimeState = await projectRuntime.ensureReadyAsync(req.params.id);
    return res.json({
      ok: true,
      path: norm,
      runtimeStatus: runtimeState.status,
      runtimeError: runtimeState.error ?? null,
    });
  }));

  app.delete('/api/projects/:id/files', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const norm = normalizeProjectPath(String(req.query.path || ''));
    if (!norm) return res.status(400).json({ error: 'Path file tidak valid.' });
    await asyncDb.run('DELETE FROM project_files WHERE project_id = ? AND path = ?', req.params.id, norm);
    await asyncDb.run(`UPDATE projects SET updated_at = datetime('now') WHERE id = ?`, req.params.id);
    if (
      norm === 'package.json' ||
      norm === 'package-lock.json' ||
      norm === 'yarn.lock' ||
      norm === 'pnpm-lock.yaml' ||
      norm === 'bun.lock' ||
      norm === 'bun.lockb'
    ) {
      invalidateDependencyInstallState(req.params.id);
    }
    await backendRuntimeManager.invalidateOnFilesChanged(req.params.id, [norm]);
    projectRuntime.clearError(req.params.id);
    await projectRuntime.ensureReadyAsync(req.params.id);
    return res.json({ ok: true });
  }));

  app.post('/api/projects/:id/versions/:vid/restore', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    if (hasActiveSession(req.params.id) || chatAdmittingProjects.has(req.params.id)) {
      return res.status(409).json({
        error: 'Sesi AI sedang berjalan untuk proyek ini. Hentikan sesi terlebih dahulu sebelum memulihkan versi.',
        code: 'AGENT_SESSION_ACTIVE',
      });
    }
    chatAdmittingProjects.add(req.params.id);
    try {
      const ver = await asyncDb.get<{ id: string; label: string; snapshot_json: unknown }>(
        'SELECT id, label, snapshot_json FROM project_versions WHERE id = ? AND project_id = ?',
        req.params.vid,
        req.params.id
      );
      if (!ver) return res.status(404).json({ error: 'Versi tidak ditemukan.' });

      const snapshot = await hydrateVersionSnapshotAsync(req.params.id, ver.snapshot_json);
      if (!snapshot) {
        return res.status(500).json({ error: 'Data snapshot versi rusak atau tidak valid.' });
      }

      // Automatic backup snapshot of current files BEFORE overwriting
      const backupVersionId = await createVersionSnapshotAsync(req.params.id, null, `Sebelum pulihkan: ${ver.label}`);

      await asyncDb.transaction(async (tx) => {
        await tx.run('DELETE FROM project_files WHERE project_id = ?', req.params.id);
        for (const [filePath, content] of Object.entries(snapshot)) {
          const norm = normalizeProjectPath(filePath);
          if (!norm) continue;
          await tx.run(
            `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
            crypto.randomUUID(),
            req.params.id,
            norm,
            content,
            sha256(content)
          );
        }
        await tx.run(`UPDATE projects SET updated_at = datetime('now') WHERE id = ?`, req.params.id);
      });

      const restoredId = await createVersionSnapshotAsync(req.params.id, null, `Pulihkan: ${ver.label}`);
      backendRuntimeManager.stopBackend(req.params.id);
      invalidateDependencyInstallState(req.params.id);
      invalidatePreviewCache(req.params.id);
      projectRuntime.clearError(req.params.id);
      await projectRuntime.ensureReadyAsync(req.params.id);
      return res.json({ ok: true, backupVersionId, restoredVersionId: restoredId });
    } finally {
      chatAdmittingProjects.delete(req.params.id);
    }
  }));

  app.get('/api/projects/:id/versions/:vid/diff', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const ver = await asyncDb.get<{ label: string; snapshot_json: unknown }>(
      'SELECT label, snapshot_json FROM project_versions WHERE id = ? AND project_id = ?',
      req.params.vid,
      req.params.id
    );
    if (!ver) return res.status(404).json({ error: 'Versi tidak ditemukan.' });

    const snapshot = await hydrateVersionSnapshotAsync(req.params.id, ver.snapshot_json);
    if (!snapshot) {
      return res.status(500).json({ error: 'Data snapshot versi rusak atau gagal dibaca.' });
    }
    const currentRows = await asyncDb.all<{ path: string; content: string }>(
      'SELECT path, content FROM project_files WHERE project_id = ?',
      req.params.id
    );
    const currentMap = Object.fromEntries(currentRows.map((r) => [r.path, r.content]));

    const allPaths = Array.from(new Set([...Object.keys(snapshot), ...Object.keys(currentMap)])).sort();
    const diffs = allPaths.map((filePath) => ({
      path: filePath,
      before: snapshot[filePath] ?? '',
      after: currentMap[filePath] ?? '',
      changed: (snapshot[filePath] ?? '') !== (currentMap[filePath] ?? ''),
    }));
    return res.json({ label: ver.label, diffs });
  }));

  // Env Vars (WEB-5)
  app.post('/api/projects/:id/env', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const { key, value } = req.body as { key?: string; value?: string };
    const cleanKey = (typeof key === 'string' ? key : '').trim().toUpperCase();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(cleanKey)) {
      return res
        .status(400)
        .json({ error: 'Nama variabel harus huruf kapital, angka, atau garis bawah (mis. API_ENDPOINT).' });
    }
    if (isProtectedRuntimeEnvKey(cleanKey)) {
      return res
        .status(400)
        .json({ error: `Variabel "${cleanKey}" dilindungi sistem demi keamanan sandbox dan tidak dapat ditimpa.` });
    }
    if (typeof value !== 'string' || !value) return res.status(400).json({ error: 'Nilai variabel wajib diisi.' });
    if (value.length > 32_768) {
      return res.status(400).json({ error: 'Nilai variabel melebihi batas maksimal 32 KB.' });
    }
    const keyConfigErr = getMasterKeyConfigurationError();
    if (keyConfigErr) {
      return res.status(503).json({ error: keyConfigErr });
    }

    const enc = encryptSecret(value);
    await asyncDb.run(
      `INSERT INTO env_vars (id, project_id, key, encrypted_value)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id, key)
       DO UPDATE SET encrypted_value = excluded.encrypted_value, updated_at = datetime('now')`,
      crypto.randomUUID(),
      req.params.id,
      cleanKey,
      enc
    );
    return res.status(201).json({ ok: true });
  }));

  app.delete('/api/projects/:id/env/:envId', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    await asyncDb.run('DELETE FROM env_vars WHERE id = ? AND project_id = ?', req.params.envId, req.params.id);
    return res.json({ ok: true });
  }));

  // Project-scoped MCP server configuration & approval routes (Phase 3)
  registerMcpRoutes(app, { requireAuth, requireProjectOwner, asyncHandler, mcpRateLimiter });

  // Terminal & Database Inspector (WS-4 & Database Tab) — ISOLATED PROCESS EXECUTION
  app.post('/api/projects/:id/terminal/run', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const { cmd } = req.body as { cmd?: string };
    const controller = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    res.once('close', onDisconnect);
    try {
      const result = await runtimeManager.runCommandAsync(req.params.id, typeof cmd === 'string' ? cmd : '', {
        signal: controller.signal,
        caller: 'terminal',
      });
      res.off('close', onDisconnect);
      if (!res.writableEnded) {
        return res.json({
          ...result,
          runtimeAdapterId: runtimeManager.getActiveAdapter().id,
          logs: await runtimeManager.getLogsAsync(req.params.id),
        });
      }
    } catch (err) {
      res.off('close', onDisconnect);
      if (!res.writableEnded) {
        const safeErr = scrubSecrets(err instanceof Error ? err.message : 'Gagal menjalankan perintah sandbox.', await getAllUserSecrets(req.user!.id));
        return res.status(500).json({ error: safeErr });
      }
    }
  }));

  app.post('/api/projects/:id/terminal/stop', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const stopped = await runtimeManager.stopRunningProcessAsync(req.params.id);
    return res.json({
      ok: true,
      stopped,
      runtimeAdapterId: runtimeManager.getActiveAdapter().id,
      logs: await runtimeManager.getLogsAsync(req.params.id),
    });
  }));

  app.post('/api/projects/:id/terminal/reset', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const stopped = await runtimeManager.resetTerminalSessionAsync(req.params.id);
    return res.json({
      ok: true,
      reset: true,
      stopped,
      runtimeAdapterId: runtimeManager.getActiveAdapter().id,
      logs: await runtimeManager.getLogsAsync(req.params.id),
    });
  }));

  app.get('/api/projects/:id/terminal/stream', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const projectId = req.params.id;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const initialLogs = await runtimeManager.getLogsAsync(projectId);
    writeEvent('init', {
      logs: initialLogs,
      running: projectRuntime.isCommandRunning(projectId),
    });

    const unsubscribe = projectRuntime.subscribeLogs(projectId, (entry) => {
      writeEvent('log', {
        entry,
        running: projectRuntime.isCommandRunning(projectId),
      });
    });

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(': ping\n\n');
    }, 20_000);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      if (!res.writableEnded) {
        res.end();
      }
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
  }));

  app.get('/api/projects/:id/backend/status', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const cur = backendRuntimeManager.getStatus(req.params.id);
    const backend = cur.status === 'running' ? await backendRuntimeManager.checkHealth(req.params.id) : cur;
    return res.json({ backend, logs: backendRuntimeManager.getLogs(req.params.id) });
  }));

  app.post('/api/projects/:id/backend/start', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    previewLifecycleManager.touchPreviewSession(req.params.id, req.user!.id);
    const backend = await backendRuntimeManager.ensureRunning(req.params.id, { requireRunnable: true });
    return res.status(backend.status === 'error' ? 500 : 200).json({
      ok: backend.status === 'running',
      backend,
      logs: backendRuntimeManager.getLogs(req.params.id),
    });
  }));

  app.post('/api/projects/:id/backend/restart', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    previewLifecycleManager.touchPreviewSession(req.params.id, req.user!.id);
    const backend = await backendRuntimeManager.ensureRunning(req.params.id, {
      requireRunnable: true,
      forceRestart: true,
    });
    return res.status(backend.status === 'error' ? 500 : 200).json({
      ok: backend.status === 'running',
      backend,
      logs: backendRuntimeManager.getLogs(req.params.id),
    });
  }));

  app.post('/api/projects/:id/backend/stop', requireAuth, requireProjectOwner, (req: AuthedRequest, res) => {
    const stopped = backendRuntimeManager.stopBackend(req.params.id);
    return res.json({
      ok: true,
      stopped,
      backend: backendRuntimeManager.getStatus(req.params.id),
    });
  });

  app.post('/api/projects/:id/preview-error', requireAuth, requireProjectOwner, (req: AuthedRequest, res) => {
    const { message } = req.body as { message?: unknown };
    if (typeof message !== 'string') {
      return res.status(400).json({ error: 'Pesan error preview harus berupa teks.' });
    }
    const cleanMsg = message.trim().slice(0, 1000);
    if (!cleanMsg) {
      return res.status(400).json({ error: 'Pesan error preview wajib diisi.' });
    }
    projectRuntime.recordPreviewError(req.params.id, cleanMsg);
    return res.json({ ok: true });
  });

  app.post('/api/projects/:id/verify-browser', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const projectId = req.params.id;
    const body = req.body && typeof req.body === 'object' ? (req.body as { routePath?: unknown; captureScreenshot?: unknown }) : {};
    const routePath = typeof body.routePath === 'string' ? body.routePath.trim().slice(0, 200) : '/';
    const captureScreenshot = body.captureScreenshot === true;
    previewLifecycleManager.touchPreviewSession(projectId, req.user!.id);
    const report = await verifyProjectInBrowserAsync(projectId, {
      routePath,
      captureScreenshot,
    });
    return res.json({ report });
  }));

  app.get('/api/projects/:id/preview-health', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const projectId = req.params.id;
    const runtimeState = await projectRuntime.ensureReadyAsync(projectId);
    const architecture = await detectProjectArchitectureAsync(projectId);
    const frontendPath = architecture.frontendEntry || 'index.html';
    const indexRow = await asyncDb.get<{ content: string }>(
      'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      frontendPath
    );
    const schemaRow = await asyncDb.get<{ id: string }>(
      'SELECT id FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      'schema.sql'
    );

    let tableCount = 0;
    let dbError: string | null = null;
    try {
      tableCount = (await projectRuntime.inspectDatabaseAsync(projectId)).length;
    } catch (err) {
      dbError = err instanceof Error ? err.message : 'Gagal membaca database proyek.';
    }

    const hasIndexHtml = Boolean(indexRow && indexRow.content.trim().length > 0);
    const isStarterTemplate = Boolean(indexRow && indexRow.content.includes('<!-- carmen:blank-starter -->'));

    let entryError: string | null = null;
    let installingDependencies: boolean;
    let installPackageManager: 'npm' | 'bun' | undefined;
    let missingPackages: string[] | undefined;

    if (hasIndexHtml && !isStarterTemplate && !dbError) {
      const entryCheck = await inspectPreviewEntryHealth(projectId);
      const installState = getDependencyInstallState(projectId);
      installingDependencies = Boolean(entryCheck.installing || installState.status === 'installing');
      installPackageManager = entryCheck.packageManager ?? installState.packageManager;
      missingPackages = entryCheck.missingPackages ?? installState.missingPackages;
      if (!installingDependencies && !entryCheck.ok && entryCheck.error) {
        entryError = entryCheck.error;
      }
    } else {
      const installState = getDependencyInstallState(projectId);
      installingDependencies = installState.status === 'installing';
      installPackageManager = installState.packageManager;
      missingPackages = installState.missingPackages;
    }

    let backendStatus = architecture.hasCustomBackend ? backendRuntimeManager.getStatus(projectId) : null;
    if (hasIndexHtml && !isStarterTemplate && !dbError && architecture.hasCustomBackend) {
      if (backendStatus?.status === 'running') {
        backendStatus = await backendRuntimeManager.checkHealth(projectId);
      } else {
        backendStatus = await backendRuntimeManager.ensureRunning(projectId, { requireRunnable: false });
      }
    }
    const backendError = backendStatus?.status === 'error' ? backendStatus.lastError : null;

    const installState = getDependencyInstallState(projectId);
    const installError = installState.status === 'error' ? installState.error || null : null;

    const lastError =
      installingDependencies && !dbError
        ? null
        : runtimeState.error || dbError || entryError || installError || backendError || null;

    const status: PreviewHealthReport['status'] =
      installingDependencies && !dbError
        ? 'installing'
        : lastError
          ? 'error'
          : !hasIndexHtml || isStarterTemplate
            ? 'empty'
            : 'running';

    const sessionRecord = previewLifecycleManager.getSession(projectId);
    const report: PreviewHealthReport = {
      healthy: status === 'running',
      status,
      hasIndexHtml,
      isStarterTemplate,
      schemaSynced: !dbError && (schemaRow ? tableCount > 0 : true),
      tableCount,
      lastError,
      checkedAt: new Date().toISOString(),
      lifecycleState: sessionRecord?.state ?? 'active',
      lastActivityAt: sessionRecord ? new Date(sessionRecord.lastActivityAt).toISOString() : undefined,
      idleTimeoutMs: getPreviewIdleTimeoutMs(),
      installingDependencies,
      installStatus: installState.status,
      installPackageManager,
      missingPackages,
      architecture,
      backend: backendStatus,
    };
    return res.json({ health: report });
  }));

  app.post('/api/projects/:id/preview-reset', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const projectId = req.params.id;
    invalidatePreviewCache(projectId);
    invalidateDependencyInstallState(projectId);
    const backendStatus = backendRuntimeManager.getStatus(projectId);
    if (backendStatus && backendStatus.status === 'error') {
      await backendRuntimeManager.stopBackend(projectId);
    }
    await projectRuntime.ensureReadyAsync(projectId);
    return res.json({ ok: true });
  }));

  app.get('/api/projects/:id/database', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    try {
      const tables = await projectRuntime.inspectDatabaseAsync(req.params.id);
      const sandboxIsolation = getSandboxDatabaseIsolationStatus(req.params.id);
      const isolation = {
        ...sandboxIsolation,
        platformDatabase: 'postgres' as const,
        tenantSchemaReserved: getTenantSchemaName(req.params.id),
      };
      return res.json({ tables, isolation });
    } catch (err) {
      const userSecrets = await getAllUserSecrets(req.user!.id).catch(() => []);
      return res.status(500).json({
        error: scrubSecrets(err instanceof Error ? err.message : 'Gagal membaca database proyek.', userSecrets),
      });
    }
  }));


}
