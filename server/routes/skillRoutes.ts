import type { Express } from 'express';
import { listRegisteredTools } from '../agent/toolRegistry';
import { asyncDb } from '../db';
import type { AuthMiddleware, AuthedRequest } from '../middleware/auth';
import { asyncHandler, normalizeJsonBody, skillImportJsonParser } from '../middleware/httpHelpers';
import { importRateLimiter, skillWriteRateLimiter } from '../middleware/rateLimiter';
import { sanitizeDownloadFilename } from '../security';
import {
  approveSkillPermissions,
  createSkillDraft,
  deleteUserSkill,
  exportSkillPackageZip,
  getSkillAnalytics,
  getSkillMarketplaceCatalog,
  getSkillPackage,
  getSkillPermissionSummary,
  inspectAndImportSkillZip,
  listSkillInstallHistory,
  listSkillsForContext,
  listSkillVersions,
  MAX_SKILL_IMPORT_ZIP_BYTES,
  recordSkillInstallHistory,
  rollbackSkillVersion,
  saveUserSkillPackage,
  setProjectSkillConfig,
  setUserSkillEnabled,
  SKILL_CATEGORIES,
  SkillApprovalRequiredError,
  syncBuiltinSkillsAsync,
  validateSkillPackage,
  type SkillCategory,
  type SkillPermission,
} from '../skills';

let builtinSkillsSyncPromise: Promise<void> | null = null;

export async function ensureBuiltinSkillsSyncedAsync(force = false): Promise<void> {
  if (!builtinSkillsSyncPromise || force) {
    const syncRun = syncBuiltinSkillsAsync()
      .then(() => undefined)
      .catch((err) => {
        if (builtinSkillsSyncPromise === syncRun) {
          builtinSkillsSyncPromise = null;
        }
        console.warn('[CARMEN] Skill sync warning:', err instanceof Error ? err.message : String(err));
      });
    builtinSkillsSyncPromise = syncRun;
  }
  await builtinSkillsSyncPromise;
}

export interface SkillRoutesDeps {
  auth: AuthMiddleware;
}

export function registerSkillRoutes(app: Express, deps: SkillRoutesDeps): void {
  const { requireAuth, requireProjectOwner } = deps.auth;

  async function assertOptionalOwnedProjectId(userId: string, rawProjectId: unknown): Promise<string | undefined | null> {
    if (typeof rawProjectId !== 'string' || !rawProjectId.trim()) return undefined;
    const projectId = rawProjectId.trim();
    const row = await asyncDb.get<{ id: string }>(
      'SELECT id FROM projects WHERE id = ? AND user_id = ?',
      projectId,
      userId
    );
    return row ? projectId : null;
  }

  app.get('/api/skills', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const forceSync = req.query.sync === '1';
    await ensureBuiltinSkillsSyncedAsync(forceSync);

    const projectId = await assertOptionalOwnedProjectId(req.user!.id, req.query.projectId);
    if (projectId === null) {
      return res.status(404).json({ error: 'Proyek tidak ditemukan.' });
    }

    const rawCategory = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : 'all';
    const category =
      rawCategory === 'all' || (SKILL_CATEGORIES as readonly string[]).includes(rawCategory)
        ? (rawCategory as SkillCategory | 'all')
        : 'all';
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const includeDisabled = req.query.includeDisabled !== '0';

    const [skills, analytics] = await Promise.all([
      listSkillsForContext({
        userId: req.user!.id,
        projectId,
        includeDisabled,
        category,
        search,
      }),
      getSkillAnalytics({ userId: req.user!.id, projectId }),
    ]);

    const tools = listRegisteredTools().map((t) => ({
      name: t.name,
      category: t.category,
      requiredPermission: t.requiredPermission,
      mutating: t.mutating,
      description: t.definition.description,
    }));

    return res.json({ skills, tools, analytics });
  }));

  app.get('/api/skills/marketplace', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    await ensureBuiltinSkillsSyncedAsync();
    const projectId = await assertOptionalOwnedProjectId(req.user!.id, req.query.projectId);
    if (projectId === null) {
      return res.status(404).json({ error: 'Proyek tidak ditemukan.' });
    }
    const catalog = await getSkillMarketplaceCatalog({ userId: req.user!.id, projectId });
    return res.json(catalog);
  }));

  app.get('/api/skills/analytics', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const projectId = await assertOptionalOwnedProjectId(req.user!.id, req.query.projectId);
    if (projectId === null) {
      return res.status(404).json({ error: 'Proyek tidak ditemukan.' });
    }
    const analytics = await getSkillAnalytics({ userId: req.user!.id, projectId });
    return res.json({ analytics });
  }));

  app.get('/api/skills/history', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const skillId = typeof req.query.skillId === 'string' && req.query.skillId.trim() ? req.query.skillId.trim() : undefined;
    const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 40;
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.round(rawLimit))) : 40;
    const history = await listSkillInstallHistory({
      userId: req.user!.id,
      skillId,
      limit,
    });
    return res.json({ history });
  }));

  app.post('/api/skills/import', requireAuth, importRateLimiter, skillImportJsonParser, normalizeJsonBody, asyncHandler(async (req: AuthedRequest, res) => {
    const { zipBase64 } = req.body as { zipBase64?: string };
    if (typeof zipBase64 !== 'string' || !zipBase64.trim()) {
      return res.status(400).json({ error: 'Data ZIP base64 wajib diisi.' });
    }
    const normalizedBase64 = zipBase64.replace(/^data:application\/[a-z0-9.+-]+;base64,/i, '').trim();
    if (normalizedBase64.length > MAX_SKILL_IMPORT_ZIP_BYTES * 1.5) {
      return res.status(400).json({ error: 'Ukuran paket ZIP skill melebihi batas aman 2 MB.' });
    }
    const zipBuffer = Buffer.from(normalizedBase64, 'base64');
    const imported = await inspectAndImportSkillZip({
      userId: req.user!.id,
      zipBuffer,
    });
    if (!imported.ok || !imported.skill) {
      return res.status(400).json({ error: imported.error || 'Gagal mengimpor paket skill.', warnings: imported.warnings || [] });
    }
    await recordSkillInstallHistory({
      userId: req.user!.id,
      skillId: imported.skill.id,
      skillSlug: imported.skill.slug,
      skillName: imported.skill.name,
      action: 'import',
      version: imported.skill.currentVersion,
      source: imported.skill.source,
      detail: 'Diimpor dari arsip ZIP (status karantina UNTRUSTED hingga disetujui)',
    });
    return res.status(201).json({ skill: imported.skill, warnings: imported.warnings || [] });
  }));

  app.post('/api/skills', requireAuth, skillWriteRateLimiter, asyncHandler(async (req: AuthedRequest, res) => {
    const body = req.body as {
      skillMd?: string;
      references?: Record<string, string>;
      name?: string;
      category?: SkillCategory;
      description?: string;
      tags?: string[];
      tools?: string[];
      permissions?: SkillPermission[];
      triggers?: string[];
      executionMode?: 'sequential' | 'parallel-safe';
      purpose?: string;
      whenToUse?: string;
      requiredContext?: string;
      workflowSteps?: string[];
      verificationCriteria?: string[];
      failureHandling?: string;
      safetyConstraints?: string;
      examples?: string[];
    };

    if (Array.isArray(body.permissions) && (body.permissions as string[]).some((p) => String(p).toUpperCase() === 'ADMIN')) {
      return res.status(400).json({ error: 'Izin ADMIN dilarang mutlak untuk seluruh Skill.' });
    }

    if (body.references !== undefined && (!body.references || typeof body.references !== 'object' || Array.isArray(body.references))) {
      return res.status(400).json({ error: 'Field references harus berupa objek key-value path dan konten.' });
    }

    if (typeof body.skillMd === 'string' && body.skillMd.trim()) {
      const saved = await saveUserSkillPackage({
        userId: req.user!.id,
        skillMd: body.skillMd,
        references:
          body.references && typeof body.references === 'object' && !Array.isArray(body.references)
            ? body.references
            : {},
        source: 'created',
        trustLevel: 'DRAFT',
        enabled: false,
        changelog: 'Draft skill dibuat',
      });
      if (!saved.ok || !saved.skill) {
        return res.status(400).json({ error: saved.error || 'Skill tidak valid.' });
      }
      return res.status(201).json({ skill: saved.skill });
    }

    if (
      typeof body.name !== 'string' ||
      !body.name.trim() ||
      typeof body.category !== 'string' ||
      typeof body.description !== 'string' ||
      !body.description.trim()
    ) {
      return res.status(400).json({ error: 'Nama (kebab-case), kategori, dan deskripsi skill wajib diisi.' });
    }
    if (!(SKILL_CATEGORIES as readonly string[]).includes(body.category)) {
      return res.status(400).json({ error: 'Kategori skill tidak valid.' });
    }
    for (const optText of [
      body.purpose,
      body.whenToUse,
      body.requiredContext,
      body.failureHandling,
      body.safetyConstraints,
    ]) {
      if (optText !== undefined && typeof optText !== 'string') {
        return res.status(400).json({ error: 'Field teks opsional skill harus berupa string.' });
      }
    }

    const created = await createSkillDraft({
      userId: req.user!.id,
      name: body.name,
      category: body.category,
      description: body.description,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
      tools: Array.isArray(body.tools) ? body.tools.map(String) : undefined,
      permissions: Array.isArray(body.permissions) ? body.permissions : undefined,
      triggers: Array.isArray(body.triggers) ? body.triggers.map(String) : undefined,
      executionMode: body.executionMode === 'parallel-safe' ? 'parallel-safe' : 'sequential',
      purpose: body.purpose,
      whenToUse: body.whenToUse,
      requiredContext: body.requiredContext,
      workflowSteps: Array.isArray(body.workflowSteps) ? body.workflowSteps.map(String) : undefined,
      verificationCriteria: Array.isArray(body.verificationCriteria) ? body.verificationCriteria.map(String) : undefined,
      failureHandling: body.failureHandling,
      safetyConstraints: body.safetyConstraints,
      examples: Array.isArray(body.examples) ? body.examples.map(String) : undefined,
      references:
        body.references && typeof body.references === 'object' && !Array.isArray(body.references)
          ? body.references
          : undefined,
    });

    if (!created.ok || !created.skill) {
      return res.status(400).json({ error: created.error || 'Gagal membuat draft skill.', warnings: created.warnings || [] });
    }
    return res.status(201).json({ skill: created.skill, warnings: created.warnings || [] });
  }));

  app.get('/api/skills/:id', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    await ensureBuiltinSkillsSyncedAsync();
    const projectId = await assertOptionalOwnedProjectId(req.user!.id, req.query.projectId);
    if (projectId === null) {
      return res.status(404).json({ error: 'Proyek tidak ditemukan.' });
    }
    const skill = await getSkillPackage(req.params.id, { userId: req.user!.id, projectId });
    if (!skill) {
      return res.status(404).json({ error: 'Skill tidak ditemukan.' });
    }
    const [versions] = await Promise.all([listSkillVersions(skill.id, req.user!.id)]);
    const validation = validateSkillPackage({
      expectedFolderName: skill.slug,
      skillMd: skill.skillMd,
      references: skill.references,
      scripts: skill.scripts,
      assets: skill.assets,
    });
    return res.json({
      skill,
      versions,
      effectivePermissions: getSkillPermissionSummary(skill),
      validation: {
        valid: validation.valid,
        errors: validation.errors,
        warnings: validation.warnings,
      },
    });
  }));

  app.put('/api/skills/:id', requireAuth, skillWriteRateLimiter, asyncHandler(async (req: AuthedRequest, res) => {
    const { skillMd, references, changelog } = req.body as {
      skillMd?: string;
      references?: Record<string, string>;
      changelog?: string;
    };
    if (typeof skillMd !== 'string' || !skillMd.trim()) {
      return res.status(400).json({ error: 'Konten SKILL.md wajib diisi.' });
    }
    if (references !== undefined && (!references || typeof references !== 'object' || Array.isArray(references))) {
      return res.status(400).json({ error: 'Field references harus berupa objek key-value path dan konten.' });
    }
    const existing = await getSkillPackage(req.params.id, { userId: req.user!.id });
    if (!existing) {
      return res.status(404).json({ error: 'Skill tidak ditemukan.' });
    }
    if (existing.source === 'builtin' || existing.ownerUserId !== req.user!.id) {
      return res.status(403).json({ error: 'Skill bawaan atau milik pengguna lain tidak dapat diedit.' });
    }
    const updated = await saveUserSkillPackage({
      userId: req.user!.id,
      skillId: existing.id,
      skillMd,
      references:
        references && typeof references === 'object' && !Array.isArray(references)
          ? references
          : existing.references,
      scripts: existing.scripts,
      assets: existing.assets,
      source: existing.source,
      trustLevel: existing.trustLevel,
      enabled: existing.enabled,
      changelog: typeof changelog === 'string' && changelog.trim() ? changelog.trim() : 'Pembaruan SKILL.md',
    });
    if (!updated.ok || !updated.skill) {
      return res.status(400).json({ error: updated.error || 'Gagal memperbarui skill.' });
    }
    return res.json({ skill: updated.skill });
  }));

  app.post('/api/skills/:id/validate', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const skill = await getSkillPackage(req.params.id, { userId: req.user!.id });
    if (!skill) {
      return res.status(404).json({ error: 'Skill tidak ditemukan.' });
    }
    const validation = validateSkillPackage({
      expectedFolderName: skill.slug,
      skillMd: skill.skillMd,
      references: skill.references,
      scripts: skill.scripts,
      assets: skill.assets,
    });
    return res.json({
      valid: validation.valid,
      errors: validation.errors,
      warnings: validation.warnings,
      manifest: validation.parsed?.manifest ?? skill.manifest,
    });
  }));

  app.post('/api/skills/:id/rollback', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const { versionId } = req.body as { versionId?: string };
    if (typeof versionId !== 'string' || !versionId.trim()) {
      return res.status(400).json({ error: 'versionId wajib diisi.' });
    }
    const result = await rollbackSkillVersion(req.params.id, req.user!.id, versionId.trim());
    if (!result.ok || !result.skill) {
      return res.status(400).json({ error: result.error || 'Gagal melakukan rollback versi skill.' });
    }
    return res.json({ skill: result.skill });
  }));

  app.delete('/api/skills/:id', requireAuth, skillWriteRateLimiter, asyncHandler(async (req: AuthedRequest, res) => {
    const result = await deleteUserSkill(req.params.id, req.user!.id);
    if (!result.ok) {
      const status = result.error?.includes('tidak ditemukan') ? 404 : result.error?.includes('ditolak') ? 403 : 400;
      return res.status(status).json({ error: result.error || 'Gagal menghapus skill.' });
    }
    return res.json({ ok: true });
  }));

  app.post('/api/skills/:id/toggle', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const { enabled } = req.body as { enabled?: unknown };
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'Status enabled wajib berupa boolean (true atau false).' });
    }
    try {
      const updated = await setUserSkillEnabled(req.params.id, req.user!.id, enabled);
      if (!updated) {
        return res.status(404).json({ error: 'Skill tidak ditemukan.' });
      }
      return res.json({ skill: updated });
    } catch (err) {
      if (err instanceof SkillApprovalRequiredError) {
        return res.status(403).json({
          error: err.message,
          code: 'SKILL_APPROVAL_REQUIRED',
        });
      }
      throw err;
    }
  }));

  app.post('/api/projects/:id/skills/:skillId/toggle', requireAuth, requireProjectOwner, asyncHandler(async (req: AuthedRequest, res) => {
    const { enabled, approvedPermissions } = req.body as {
      enabled?: boolean;
      approvedPermissions?: SkillPermission[];
    };
    if (
      Array.isArray(approvedPermissions) &&
      (approvedPermissions as string[]).some((p) => String(p).toUpperCase() === 'ADMIN')
    ) {
      return res.status(400).json({ error: 'Izin ADMIN dilarang mutlak untuk seluruh Skill.' });
    }
    try {
      const updated = await setProjectSkillConfig(req.params.id, req.params.skillId, req.user!.id, {
        enabled: typeof enabled === 'boolean' ? enabled : undefined,
        approvedPermissions: Array.isArray(approvedPermissions) ? approvedPermissions : undefined,
      });
      if (!updated) {
        return res.status(404).json({ error: 'Skill atau proyek tidak ditemukan.' });
      }
      return res.json({ skill: updated });
    } catch (err) {
      if (err instanceof SkillApprovalRequiredError) {
        return res.status(403).json({
          error: err.message,
          code: 'SKILL_APPROVAL_REQUIRED',
        });
      }
      throw err;
    }
  }));

  app.post('/api/skills/:id/approve', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const { permissions, projectId: rawProjectId, promoteTrust } = req.body as {
      permissions?: SkillPermission[];
      projectId?: string;
      promoteTrust?: boolean;
    };
    if (permissions !== undefined && !Array.isArray(permissions)) {
      return res.status(400).json({ error: 'Daftar permissions harus berupa array.' });
    }
    const projectId = await assertOptionalOwnedProjectId(req.user!.id, rawProjectId);
    if (projectId === null) {
      return res.status(404).json({ error: 'Proyek tidak ditemukan.' });
    }
    const existing = await getSkillPackage(req.params.id, { userId: req.user!.id, projectId });
    if (!existing) {
      return res.status(404).json({ error: 'Skill tidak ditemukan.' });
    }
    const requestedPerms = Array.isArray(permissions) ? permissions : existing.manifest.permissions;
    const approved = await approveSkillPermissions({
      skillId: existing.id,
      userId: req.user!.id,
      permissions: requestedPerms,
      projectId,
      promoteTrust: promoteTrust !== false,
    });
    if (!approved.ok || !approved.skill) {
      return res.status(400).json({ error: approved.error || 'Gagal menyetujui permission skill.' });
    }
    return res.json({ skill: approved.skill });
  }));

  app.get('/api/skills/:id/export.zip', requireAuth, asyncHandler(async (req: AuthedRequest, res) => {
    const skill = await getSkillPackage(req.params.id, { userId: req.user!.id });
    if (!skill) {
      return res.status(404).json({ error: 'Skill tidak ditemukan.' });
    }
    const buf = await exportSkillPackageZip(skill);
    const safeName = sanitizeDownloadFilename(skill.slug || 'skill', 'skill');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.zip"`);
    return res.send(buf);
  }));


}
