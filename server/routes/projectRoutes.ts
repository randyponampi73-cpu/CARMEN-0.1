import crypto from 'node:crypto';
import path from 'node:path';
import type { Express } from 'express';
import JSZip from 'jszip';
import type {
  ActivityLogEntry,
  DashboardActivityItem,
  DeploymentTarget,
  ProjectType,
} from '../../src/types';
import {
  clearProjectCheckpoint,
  createVersionSnapshotAsync,
  pruneOrphanedVersionBlobsAsync,
  stopAgentSession,
} from '../agent/orchestrator';
import {
  normalizeStoredPermissionMode,
  resolveEffectivePermissionMode,
  type SandboxModeKind,
} from '../agent/permissionPolicy';
import { asyncDb } from '../db';
import { dbBool, parseJsonColumn, toBooleanFlag, toIsoTimestamp } from '../db/dialect';
import { exportProjectZip, isExcludedFromExport } from '../export/zipExporter';
import {
  cleanupProjectArtifactsBestEffort,
  type AuthMiddleware,
  type AuthedRequest,
} from '../middleware/auth';
import { asyncHandler, importZipJsonParser, normalizeJsonBody } from '../middleware/httpHelpers';
import {
  freeContainerManager,
  resolveEffectiveFreeSandboxStatusAsync,
} from '../runtime/freeContainer';
import { importRateLimiter } from '../middleware/rateLimiter';
import { backendRuntimeManager } from '../runtime/backendRuntime';
import { previewLifecycleManager } from '../runtime/preview';
import {
  projectRuntime,
  triggerProjectDependenciesInstallIfNeededAsync,
} from '../runtime/sandbox';
import {
  normalizeProjectPath,
  sanitizeDownloadFilename,
  scrubSecrets,
  sha256,
} from '../security';
import {
  checkUserProjectCountQuota,
  checkUserStorageQuota,
  isZipSystemJunkPath,
  parseActivityTimeMs,
  withUserStorageLock,
} from '../services/projectQuotaService';
import { getAllUserSecrets } from '../services/providerKeyService';
import { buildBlankProjectFiles, PROJECT_TEMPLATES } from '../templates/projectTemplates';
import { resolveProjectTemplateForCreation } from '../templates/selectStarterTemplate';

export interface ProjectRoutesDeps {
  auth: AuthMiddleware;
}

export function registerProjectRoutes(app: Express, deps: ProjectRoutesDeps): void {
  const { requireAuth, requireProjectOwner } = deps.auth;

  app.get('/api/templates', (_req, res) => {
    return res.json({
      templates: PROJECT_TEMPLATES.map((t) => ({
        id: t.id,
        name: t.name,
        nameEn: t.nameEn,
        description: t.description,
        descriptionEn: t.descriptionEn,
        type: t.type,
        stack: t.stack,
      })),
    });
  });

  app.get('/api/projects', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const rows = await asyncDb.all<Record<string, unknown>>(
      `SELECT p.*,
        (SELECT COUNT(*) FROM project_files f WHERE f.project_id = p.id) as file_count,
        (SELECT COUNT(*) FROM project_versions v WHERE v.project_id = p.id) as version_count
       FROM projects p
       WHERE p.user_id = ?
       ORDER BY p.updated_at DESC`,
      req.user!.id
    );

    const freeSandboxCfg = await resolveEffectiveFreeSandboxStatusAsync();
    const sandboxMode: SandboxModeKind =
      freeSandboxCfg.active && freeSandboxCfg.mode === 'host'
        ? 'host'
        : freeSandboxCfg.active && freeSandboxCfg.mode === 'container'
          ? 'container'
          : 'normal';

    const projects = rows.map((r) => {
      const permissionMode = normalizeStoredPermissionMode(r.permission_mode);
      return {
        id: String(r.id),
        name: String(r.name),
        type: 'web' as ProjectType,
        stack: String(r.stack),
        archived: toBooleanFlag(r.archived),
        rules: String(r.rules || ''),
        fileCount: Number(r.file_count || 0),
        versionCount: Number(r.version_count || 0),
        sandboxNetworkEnabled: toBooleanFlag(r.sandbox_network_enabled),
        permissionMode,
        effectivePermissionMode: resolveEffectivePermissionMode(permissionMode, sandboxMode),
        createdAt: toIsoTimestamp(r.created_at),
        updatedAt: toIsoTimestamp(r.updated_at),
      };
    });
    return res.json({ projects });
  }));


  app.get('/api/activity', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const userId = req.user!.id;

    const projectRows = await asyncDb.all<{
      id: string;
      name: string;
      type: string;
      stack: string;
      created_at: string;
    }>(
      `SELECT id, name, type, stack, created_at
       FROM projects
       WHERE user_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 30`,
      userId
    );

    const editRows = await asyncDb.all<{
      id: string;
      project_id: string;
      label: string;
      created_at: string;
      project_name: string;
    }>(
      `SELECT v.id, v.project_id, v.label, v.created_at, p.name AS project_name
       FROM project_versions v
       INNER JOIN projects p ON p.id = v.project_id
       WHERE p.user_id = ?
       ORDER BY v.created_at DESC, v.rowid DESC
       LIMIT 30`,
      userId
    );

    const deployRows = await asyncDb.all<{
      id: string;
      project_id: string;
      target: DeploymentTarget;
      status: 'pending' | 'ready' | 'failed';
      deployment_url: string | null;
      created_at: string;
      project_name: string;
    }>(
      `SELECT d.id, d.project_id, d.target, d.status, d.deployment_url, d.created_at, p.name AS project_name
       FROM deployments d
       INNER JOIN projects p ON p.id = d.project_id
       WHERE p.user_id = ?
       ORDER BY d.created_at DESC, d.rowid DESC
       LIMIT 30`,
      userId
    );

    const recentActivity: DashboardActivityItem[] = [
      ...editRows.map((row) => ({
        id: `edit_${row.id}`,
        kind: 'edit' as const,
        projectId: String(row.project_id),
        projectName: String(row.project_name),
        projectType: 'web' as ProjectType,
        title: String(row.label || 'Workspace edit'),
        detail: String(row.label || 'Snapshot'),
        status: 'info' as const,
        createdAt: toIsoTimestamp(row.created_at),
      })),
      ...deployRows.map((row) => ({
        id: `deploy_${row.id}`,
        kind: 'deployment' as const,
        projectId: String(row.project_id),
        projectName: String(row.project_name),
        projectType: 'web' as ProjectType,
        title: `Deploy · ${row.target}`,
        detail: row.deployment_url ? `${row.target} (${row.deployment_url})` : `${row.target} · ${row.status}`,
        status:
          row.status === 'ready'
            ? ('success' as const)
            : row.status === 'failed'
              ? ('failed' as const)
              : ('running' as const),
        createdAt: toIsoTimestamp(row.created_at),
      })),
    ]
      .sort((a, b) => parseActivityTimeMs(b.createdAt) - parseActivityTimeMs(a.createdAt))
      .slice(0, 30);

    const activityLog: ActivityLogEntry[] = [
      ...projectRows.map((row) => ({
        id: `prj_${row.id}`,
        kind: 'project' as const,
        projectId: String(row.id),
        projectName: String(row.name),
        projectType: 'web' as ProjectType,
        detail: String(row.stack || 'web'),
        status: 'info' as const,
        createdAt: toIsoTimestamp(row.created_at),
      })),
    ]
      .sort((a, b) => parseActivityTimeMs(b.createdAt) - parseActivityTimeMs(a.createdAt))
      .slice(0, 40);

    return res.json({ recentActivity, activityLog });
  }));

  app.post('/api/projects', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const { name, templateId, initialPrompt } = req.body as {
      name?: string;
      type?: ProjectType;
      templateId?: string;
      initialPrompt?: string;
    };

    const safeInitialPrompt = typeof initialPrompt === 'string' ? initialPrompt : undefined;
    const tpl = resolveProjectTemplateForCreation({
      templateId: typeof templateId === 'string' ? templateId : undefined,
      initialPrompt: safeInitialPrompt,
    });
    const projectType: ProjectType = 'web';
    const cleanName =
      (typeof name === 'string' ? name : '').trim().slice(0, 80) ||
      tpl?.name ||
      (safeInitialPrompt ? safeInitialPrompt.trim().slice(0, 42) : 'Proyek Web Baru');

    const stack = tpl?.stack || 'React + Vite + Tailwind + Node API + PostgreSQL';

    const projectId = `prj_${crypto.randomUUID().slice(0, 10)}`;
    const files = tpl ? tpl.files : buildBlankProjectFiles(cleanName, projectType, safeInitialPrompt);
    const newBytes = Object.values(files).reduce((sum, c) => sum + Buffer.byteLength(c, 'utf8'), 0);

    const creationResult = await withUserStorageLock(req.user!.id, async () => {
      const countQuota = await checkUserProjectCountQuota(req.user!.id);
      if (!countQuota.ok) {
        return { status: 403 as const, body: { error: countQuota.error, code: 'PROJECT_QUOTA_EXCEEDED' } };
      }
      const storageQuota = await checkUserStorageQuota(req.user!.id, newBytes);
      if (!storageQuota.ok) {
        return { status: 413 as const, body: { error: storageQuota.error, code: 'STORAGE_QUOTA_EXCEEDED' } };
      }

      await asyncDb.transaction(async (tx) => {
        await tx.run(
          `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          projectId,
          req.user!.id,
          cleanName,
          projectType,
          stack,
          tpl?.defaultRules || '',
          '{}'
        );

        for (const [filePath, content] of Object.entries(files)) {
          await tx.run(
            `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
            crypto.randomUUID(),
            projectId,
            filePath,
            content,
            sha256(content)
          );
        }
      });
      return { status: 201 as const, body: null };
    });

    if (creationResult.status !== 201) {
      return res.status(creationResult.status).json(creationResult.body);
    }

    await createVersionSnapshotAsync(projectId, null, 'Inisialisasi proyek');
    await projectRuntime.ensureReadyAsync(projectId);

    return res.status(201).json({
      project: {
        id: projectId,
        name: cleanName,
        type: projectType,
        stack,
        archived: false,
        rules: tpl?.defaultRules || '',
        fileCount: Object.keys(files).length,
        versionCount: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
  }));

  const BINARY_ZIP_IMPORT_EXTS = new Set([
    '.woff2',
    '.woff',
    '.ttf',
    '.otf',
    '.eot',
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.webp',
    '.avif',
    '.ico',
    '.pdf',
    '.wasm',
    '.svgz',
    '.mp3',
    '.mp4',
    '.wav',
    '.ogg',
    '.webm',
    '.bin',
  ]);

  const NON_WRAPPER_ROOT_DIRS = new Set([
    'src',
    'public',
    'assets',
    'app',
    'pages',
    'components',
    'lib',
    'utils',
    'styles',
    'server',
    'client',
    'shared',
    'tests',
    'test',
    '__tests__',
    'dist',
    'build',
    'docs',
  ]);

  app.post('/api/projects/import-zip', requireAuth, importRateLimiter, importZipJsonParser, normalizeJsonBody, asyncHandler(async (req: AuthedRequest, res) => {
    const countQuota = await checkUserProjectCountQuota(req.user!.id);
    if (!countQuota.ok) {
      return res.status(403).json({ error: countQuota.error, code: 'PROJECT_QUOTA_EXCEEDED' });
    }
    const { name, zipBase64 } = req.body as {
      name?: string;
      type?: ProjectType;
      zipBase64?: string;
    };
    if (typeof zipBase64 !== 'string' || !zipBase64) return res.status(400).json({ error: 'File ZIP wajib dilampirkan.' });

    try {
      const buffer = Buffer.from(zipBase64, 'base64');
      if (buffer.length > 50 * 1024 * 1024) {
        return res.status(400).json({ error: 'Ukuran arsip ZIP melebihi batas maksimal 50 MB.' });
      }
      const hasZipSignature =
        buffer.length >= 4 &&
        buffer[0] === 0x50 &&
        buffer[1] === 0x4b &&
        ((buffer[2] === 0x03 && buffer[3] === 0x04) || (buffer[2] === 0x05 && buffer[3] === 0x06));
      if (!hasZipSignature) {
        return res.status(400).json({ error: 'Berkas bukan arsip ZIP yang valid.' });
      }
      const zip = await JSZip.loadAsync(buffer);
      const projectName = (typeof name === 'string' && name.trim() ? name.trim() : 'Proyek Impor ZIP').slice(0, 80);
      const projectType: ProjectType = 'web';
      const projectId = `prj_${crypto.randomUUID().slice(0, 10)}`;

      const MAX_IMPORT_FILES = 2000;
      const MAX_IMPORT_DIR_DEPTH = 16;
      const MAX_IMPORT_COMPRESSION_RATIO = 100;
      const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
      const MAX_BINARY_FILE_BYTES = 15 * 1024 * 1024;
      const MAX_TOTAL_DECOMPRESSED_BYTES = 100 * 1024 * 1024;

      const rawEntries: Array<{ norm: string; entry: JSZip.JSZipObject }> = [];
      for (const entry of Object.values(zip.files)) {
        const unixPerm = (entry as { unixPermissions?: unknown }).unixPermissions;
        if (typeof unixPerm === 'number' && unixPerm !== 0) {
          const modeLo = unixPerm & 0o170000;
          const modeHi = (unixPerm >>> 16) & 0o170000;
          const fileType = modeHi || modeLo;
          if (fileType && fileType !== 0o100000 && fileType !== 0o040000) {
            return res.status(400).json({ error: `Arsip ZIP mengandung entri khusus/symlink yang tidak diizinkan: ${entry.name}` });
          }
        }
        const dosPerm = (entry as { dosPermissions?: unknown }).dosPermissions;
        if (typeof dosPerm === 'number' && (dosPerm & 0x08) !== 0) {
          return res.status(400).json({ error: `Arsip ZIP mengandung label volume DOS yang tidak diizinkan: ${entry.name}` });
        }
        if (entry.dir) continue;
        if (isZipSystemJunkPath(entry.name)) continue;
        const norm = normalizeProjectPath(entry.name);
        if (!norm) continue;
        if (norm.split('/').length > MAX_IMPORT_DIR_DEPTH) {
          return res.status(400).json({ error: `Kedalaman direktori melebihi batas maksimal ${MAX_IMPORT_DIR_DEPTH} tingkat: ${norm}` });
        }
        rawEntries.push({ norm, entry });
      }

      // Strip a single common wrapper folder (e.g., "my-app/src/..." -> "src/...") only if ALL entries share it
      let commonWrapperPrefix = '';
      if (rawEntries.length > 0 && rawEntries.every((item) => item.norm.includes('/'))) {
        const firstSeg = rawEntries[0].norm.split('/')[0];
        if (
          firstSeg &&
          !firstSeg.startsWith('.') &&
          !NON_WRAPPER_ROOT_DIRS.has(firstSeg.toLowerCase()) &&
          rawEntries.every((item) => item.norm.startsWith(`${firstSeg}/`))
        ) {
          commonWrapperPrefix = `${firstSeg}/`;
        }
      }

      const filteredEntries: Array<{ finalPath: string; entry: JSZip.JSZipObject }> = [];
      const seenPaths = new Set<string>();
      for (const item of rawEntries) {
        const stripped = commonWrapperPrefix ? item.norm.slice(commonWrapperPrefix.length) : item.norm;
        const finalPath = normalizeProjectPath(stripped);
        if (!finalPath || isExcludedFromExport(finalPath) || seenPaths.has(finalPath)) continue;
        seenPaths.add(finalPath);
        filteredEntries.push({ finalPath, entry: item.entry });
        if (filteredEntries.length > MAX_IMPORT_FILES) {
          return res.status(400).json({
            error: `Jumlah file dalam arsip ZIP melebihi batas maksimal ${MAX_IMPORT_FILES} file.`,
          });
        }
      }

      const readZipEntryWithLimit = async (
        entry: JSZip.JSZipObject,
        maxEntryBytes: number,
        remainingTotalBytes: number
      ): Promise<Buffer> => {
        const dataMeta = (entry as { _data?: { uncompressedSize?: number; compressedSize?: number } })._data;
        const declaredSize = dataMeta?.uncompressedSize;
        const compressedSize = typeof dataMeta?.compressedSize === 'number' && dataMeta.compressedSize > 0
          ? dataMeta.compressedSize
          : 0;
        if (typeof declaredSize === 'number' && Number.isFinite(declaredSize) && declaredSize >= 0) {
          if (declaredSize > maxEntryBytes) {
            throw new Error(`Ukuran file "${entry.name}" melebihi batas maksimal.`);
          }
          if (declaredSize > remainingTotalBytes) {
            throw new Error('Total ukuran file hasil dekompresi ZIP melebihi batas 100 MB.');
          }
        }

        return await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          let entryBytes = 0;
          let settled = false;
          const stream = entry.nodeStream();

          const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            const s = stream as { destroy?: () => void };
            if (typeof s.destroy === 'function') s.destroy();
            reject(err);
          };

          stream.on('data', (chunk: Buffer | Uint8Array | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            entryBytes += buf.length;
            if (entryBytes > maxEntryBytes) {
              fail(new Error(`Ukuran file "${entry.name}" melebihi batas maksimal.`));
              return;
            }
            if (entryBytes > remainingTotalBytes) {
              fail(new Error('Total ukuran file hasil dekompresi ZIP melebihi batas 100 MB.'));
              return;
            }
            if (compressedSize > 0 && entryBytes > 128 * 1024 && entryBytes / compressedSize > MAX_IMPORT_COMPRESSION_RATIO) {
              fail(new Error(`Rasio kompresi file "${entry.name}" mencurigakan (potensi ZIP bomb).`));
              return;
            }
            chunks.push(buf);
          });

          stream.on('end', () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks, entryBytes));
          });

          stream.on('error', (err: unknown) => {
            fail(err instanceof Error ? err : new Error(String(err)));
          });
        });
      };

      const textFiles: Array<{ path: string; content: string }> = [];
      const binaryFiles: Array<{ path: string; buffer: Buffer }> = [];
      const scrubbedFiles: string[] = [];
      let totalDecompressedBytes = 0;

      for (const item of filteredEntries) {
        const ext = path.posix.extname(item.finalPath).toLowerCase();
        const hasBinaryExt = BINARY_ZIP_IMPORT_EXTS.has(ext);
        const remainingTotal = MAX_TOTAL_DECOMPRESSED_BYTES - totalDecompressedBytes;
        const entryBuf = await readZipEntryWithLimit(item.entry, MAX_BINARY_FILE_BYTES, remainingTotal);
        totalDecompressedBytes += entryBuf.length;

        const isBinary = hasBinaryExt || entryBuf.includes(0);
        if (isBinary) {
          if (entryBuf.length > MAX_BINARY_FILE_BYTES) {
            return res.status(400).json({ error: `Ukuran file biner "${item.finalPath}" melebihi batas 15 MB.` });
          }
          binaryFiles.push({ path: item.finalPath, buffer: entryBuf });
        } else {
          if (entryBuf.length > MAX_TEXT_FILE_BYTES) {
            return res.status(400).json({ error: `Ukuran file teks "${item.finalPath}" melebihi batas 2 MB.` });
          }
          const decoded = entryBuf.toString('utf8');
          const scrubbed = scrubSecrets(decoded);
          if (scrubbed !== decoded) {
            scrubbedFiles.push(item.finalPath);
          }
          textFiles.push({ path: item.finalPath, content: scrubbed });
        }
      }

      if (textFiles.length === 0 && binaryFiles.length === 0) {
        return res.status(400).json({ error: 'ZIP tidak berisi file proyek yang valid.' });
      }

      const importBytes =
        textFiles.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0) +
        binaryFiles.reduce((sum, f) => sum + f.buffer.length, 0);

      const importPersistResult = await withUserStorageLock(req.user!.id, async () => {
        const lockedCountQuota = await checkUserProjectCountQuota(req.user!.id);
        if (!lockedCountQuota.ok) {
          return { status: 403 as const, body: { error: lockedCountQuota.error, code: 'PROJECT_QUOTA_EXCEEDED' } };
        }
        const storageQuota = await checkUserStorageQuota(req.user!.id, importBytes);
        if (!storageQuota.ok) {
          return { status: 413 as const, body: { error: storageQuota.error, code: 'STORAGE_QUOTA_EXCEEDED' } };
        }

        let projectCreatedInDb = false;
        try {
          await asyncDb.transaction(async (tx) => {
            await tx.run(
              `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, ?, ?, '', ?)`,
              projectId,
              req.user!.id,
              projectName,
              projectType,
              'Imported ZIP Project',
              '{}'
            );

            for (const file of textFiles) {
              await tx.run(
                `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
                crypto.randomUUID(),
                projectId,
                file.path,
                file.content,
                sha256(file.content)
              );
            }
          });
          projectCreatedInDb = true;

          await createVersionSnapshotAsync(projectId, null, 'Impor dari ZIP');
          await projectRuntime.ensureReadyAsync(projectId);
          for (const binFile of binaryFiles) {
            projectRuntime.writeBinaryFile(projectId, binFile.path, binFile.buffer);
          }
          return { status: 201 as const, body: null };
        } catch (persistErr) {
          if (projectCreatedInDb) {
            try {
              await asyncDb.run('DELETE FROM projects WHERE id = ? AND user_id = ?', projectId, req.user!.id);
            } catch {
              // Best effort rollback cleanup
            }
          }
          try {
            projectRuntime.cleanupProjectSandbox(projectId);
          } catch {
            // Best effort sandbox cleanup
          }
          throw persistErr;
        }
      });

      if (importPersistResult.status !== 201) {
        return res.status(importPersistResult.status).json(importPersistResult.body);
      }

      let installingDependencies = false;
      if (textFiles.some((f) => f.path === 'package.json')) {
        const depTrigger = await triggerProjectDependenciesInstallIfNeededAsync(projectId);
        installingDependencies = depTrigger.started || depTrigger.state.status === 'installing';
      }

      return res.status(201).json({
        projectId,
        fileCount: textFiles.length + binaryFiles.length,
        installingDependencies,
        scrubbedFiles,
        warning:
          scrubbedFiles.length > 0
            ? `Terdeteksi pola kredensial/secret pada ${scrubbedFiles.length} file (${scrubbedFiles.slice(0, 5).join(', ')}). Nilai sensitif telah disensor otomatis; simpan secret di tab Env Vars.`
            : null,
      });
    } catch (err) {
      const safeMsg = scrubSecrets(err instanceof Error ? err.message : String(err), await getAllUserSecrets(req.user!.id));
      return res.status(400).json({ error: `Gagal membaca arsip ZIP: ${safeMsg}` });
    }
  }));

  app.patch('/api/projects/:id', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const existing = req.project!;
    const {
      name,
      archived,
      rules,
      lockedPaths,
      sandboxNetworkEnabled,
      confirmedNetworkEnable,
      permissionMode,
    } = req.body as {
      name?: string;
      archived?: unknown;
      rules?: unknown;
      lockedPaths?: unknown;
      sandboxNetworkEnabled?: unknown;
      confirmedNetworkEnable?: unknown;
      permissionMode?: unknown;
    };
    if (archived !== undefined && typeof archived !== 'boolean') {
      return res.status(400).json({ error: 'Field archived wajib berupa boolean (true/false).' });
    }
    if (rules !== undefined && typeof rules !== 'string') {
      return res.status(400).json({ error: 'Field rules wajib berupa teks.' });
    }
    if (sandboxNetworkEnabled !== undefined && typeof sandboxNetworkEnabled !== 'boolean') {
      return res.status(400).json({ error: 'Field sandboxNetworkEnabled wajib berupa boolean (true/false).' });
    }
    if (
      permissionMode !== undefined &&
      permissionMode !== null &&
      permissionMode !== 'ask' &&
      permissionMode !== 'auto' &&
      permissionMode !== 'default'
    ) {
      return res.status(400).json({ error: 'Field permissionMode wajib berupa "ask", "auto", "default", atau null.' });
    }

    const prevNetworkEnabled = toBooleanFlag(existing.sandbox_network_enabled);
    const nextNetworkEnabled =
      sandboxNetworkEnabled !== undefined ? sandboxNetworkEnabled : prevNetworkEnabled;

    if (sandboxNetworkEnabled === true && !prevNetworkEnabled && confirmedNetworkEnable !== true) {
      return res.status(400).json({
        error:
          'Mengaktifkan Akses Jaringan dari Nonaktif ke Aktif selalu memerlukan konfirmasi eksplisit (confirmedNetworkEnable: true), berapa pun mode izin proyek.',
        code: 'NETWORK_ENABLE_CONFIRMATION_REQUIRED',
      });
    }

    const prevPermissionMode = normalizeStoredPermissionMode(existing.permission_mode);
    const nextPermissionMode =
      permissionMode === undefined
        ? prevPermissionMode
        : permissionMode === null || permissionMode === 'default'
          ? null
          : permissionMode;

    let nextLockedJson = String(existing.locked_paths_json || '[]');
    if (Array.isArray(lockedPaths)) {
      const cleaned = Array.from(
        new Set(
          lockedPaths
            .filter((v): v is string => typeof v === 'string')
            .map((p) => normalizeProjectPath(p.replace(/\/+$/, '')))
            .filter((p): p is string => Boolean(p))
        )
      ).slice(0, 100);
      nextLockedJson = JSON.stringify(cleaned);
    }

    await asyncDb.run(
      `UPDATE projects SET
        name = ?,
        archived = ?,
        rules = ?,
        locked_paths_json = ?,
        sandbox_network_enabled = ?,
        permission_mode = ?,
        updated_at = datetime('now')
       WHERE id = ? AND user_id = ?`,
      typeof name === 'string' ? name.trim().slice(0, 80) || String(existing.name) : String(existing.name),
      dbBool(asyncDb.dialect, archived !== undefined ? archived : toBooleanFlag(existing.archived)),
      rules !== undefined ? rules.slice(0, 10_000) : String(existing.rules || ''),
      nextLockedJson,
      dbBool(asyncDb.dialect, nextNetworkEnabled),
      nextPermissionMode,
      req.params.id,
      req.user!.id
    );

    let containerReconfigured = false;
    if (sandboxNetworkEnabled !== undefined && nextNetworkEnabled !== prevNetworkEnabled) {
      try {
        const reconf = await freeContainerManager.reconfigureProjectNetworkAsync(
          req.params.id,
          nextNetworkEnabled
        );
        containerReconfigured = reconf.restarted;
      } catch (err) {
        console.warn(
          `[sandbox] Gagal me-restart kontainer proyek ${req.params.id} saat toggle jaringan berubah:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    const freeSandboxCfg = await resolveEffectiveFreeSandboxStatusAsync();
    const sandboxMode: SandboxModeKind =
      freeSandboxCfg.active && freeSandboxCfg.mode === 'host'
        ? 'host'
        : freeSandboxCfg.active && freeSandboxCfg.mode === 'container'
          ? 'container'
          : 'normal';

    return res.json({
      ok: true,
      lockedPaths: parseJsonColumn<string[]>(nextLockedJson, []),
      sandboxNetworkEnabled: nextNetworkEnabled,
      permissionMode: nextPermissionMode,
      effectivePermissionMode: resolveEffectivePermissionMode(nextPermissionMode, sandboxMode),
      containerReconfigured,
    });
  }));

  app.post('/api/projects/:id/duplicate', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const orig = req.project!;
    const newId = `prj_${crypto.randomUUID().slice(0, 10)}`;
    const newName = `${String(orig.name)} (Salinan)`.slice(0, 80);

    const dupResult = await withUserStorageLock(req.user!.id, async () => {
      const countQuota = await checkUserProjectCountQuota(req.user!.id);
      if (!countQuota.ok) {
        return { status: 403 as const, body: { error: countQuota.error, code: 'PROJECT_QUOTA_EXCEEDED' } };
      }

      const origFileRows = await asyncDb.all<{ path: string; byte_len: number | string | null }>(
        'SELECT path, OCTET_LENGTH(content) as byte_len FROM project_files WHERE project_id = ?',
        req.params.id
      );
      const origTextBytes = origFileRows.reduce((sum, r) => sum + Number(r.byte_len ?? 0), 0);
      const origTextPaths = new Set<string>();
      for (const r of origFileRows) {
        const norm = normalizeProjectPath(r.path);
        if (norm) origTextPaths.add(norm);
      }
      const origBinaryBytes = projectRuntime.measureBinaryAssetBytes(req.params.id, origTextPaths);

      const storageQuota = await checkUserStorageQuota(req.user!.id, origTextBytes + origBinaryBytes);
      if (!storageQuota.ok) {
        return { status: 413 as const, body: { error: storageQuota.error, code: 'STORAGE_QUOTA_EXCEEDED' } };
      }

      let projectCreatedInDb = false;
      try {
        await asyncDb.transaction(async (tx) => {
          await tx.run(
            `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            newId,
            req.user!.id,
            newName,
            'web',
            String(orig.stack),
            String(orig.rules || ''),
            '{}'
          );

          const files = await tx.all<{ path: string; content: string; hash: string }>(
            'SELECT path, content, hash FROM project_files WHERE project_id = ?',
            req.params.id
          );
          for (const f of files) {
            await tx.run(
              `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
              crypto.randomUUID(),
              newId,
              f.path,
              f.content,
              f.hash
            );
          }

          const memRow = await tx.get<{ content: string }>(
            'SELECT content FROM project_memory WHERE project_id = ?',
            req.params.id
          );
          if (memRow?.content) {
            await tx.run(`INSERT INTO project_memory (project_id, content) VALUES (?, ?)`, newId, memRow.content);
          }

          const handoffRow = await tx.get<{ content: string }>(
            'SELECT content FROM project_handoff WHERE project_id = ?',
            req.params.id
          );
          if (handoffRow?.content) {
            await tx.run(`INSERT INTO project_handoff (project_id, content) VALUES (?, ?)`, newId, handoffRow.content);
          }
        });
        projectCreatedInDb = true;

        if (origBinaryBytes > 0) {
          await projectRuntime.ensureReadyAsync(newId);
          projectRuntime.copyBinaryAssets(req.params.id, newId, origTextPaths);
        }
        return { status: 201 as const, body: null };
      } catch (dupErr) {
        if (projectCreatedInDb) {
          try {
            await asyncDb.run('DELETE FROM projects WHERE id = ? AND user_id = ?', newId, req.user!.id);
          } catch {
            // Best effort rollback cleanup
          }
        }
        try {
          projectRuntime.cleanupProjectSandbox(newId);
        } catch {
          // Best effort sandbox cleanup
        }
        throw dupErr;
      }
    });

    if (dupResult.status !== 201) {
      return res.status(dupResult.status).json(dupResult.body);
    }

    await createVersionSnapshotAsync(newId, null, 'Duplikasi proyek');
    return res.status(201).json({ id: newId, name: newName });
  }));

  app.delete('/api/projects/:id', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    stopAgentSession(req.params.id);
    clearProjectCheckpoint(req.params.id);
    backendRuntimeManager.removeProject(req.params.id);
    previewLifecycleManager.removeProjectSession(req.params.id);
    projectRuntime.cleanupProjectSandbox(req.params.id);
    cleanupProjectArtifactsBestEffort(req.params.id);
    await asyncDb.dropTenantSchema(req.params.id).catch(() => {});
    await asyncDb.run('DELETE FROM projects WHERE id = ? AND user_id = ?', req.params.id, req.user!.id);
    await pruneOrphanedVersionBlobsAsync().catch((err) => {
      console.warn('[CARMEN][CLEANUP] pruneOrphanedVersionBlobsAsync failed:', err instanceof Error ? err.message : String(err));
    });
    return res.json({ ok: true });
  }));

  app.get('/api/projects/:id/export.zip', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    try {
      const { buffer, filename } = await exportProjectZip(req.params.id, await getAllUserSecrets(req.user!.id));
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${sanitizeDownloadFilename(filename)}"`);
      return res.send(buffer);
    } catch (err) {
      const safeErr = scrubSecrets(err instanceof Error ? err.message : 'Gagal mengekspor ZIP.', await getAllUserSecrets(req.user!.id));
      return res.status(500).json({ error: safeErr });
    }
  }));

}
