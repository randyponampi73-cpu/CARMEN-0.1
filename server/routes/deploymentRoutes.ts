import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import type { DeploymentTarget } from '../../src/types';
import { asyncDb } from '../db';
import {
  deleteUserDeployTokenAsync,
  executeDeployment,
  generateSelfHostedArtifacts,
  getDeploymentByIdAsync,
  getUserDeployTokenAsync,
  listProjectDeploymentsAsync,
  listUserDeployTokensAsync,
  REMOTE_DEPLOYMENT_TARGETS,
  saveUserDeployTokenAsync,
  type RemoteDeploymentTarget,
} from '../deploy/adapters';
import { deployRateLimiter } from '../middleware/rateLimiter';
import { detectProjectArchitectureAsync } from '../runtime/preview';
import { getMasterKeyConfigurationError } from '../security';

export interface DeploymentAuthedRequest extends Request {
  user?: { id: string };
  project?: { name?: string };
}

export interface DeploymentRoutesDeps {
  requireAuth: RequestHandler;
  requireProjectOwner: RequestHandler;
  asyncHandler: (fn: (req: DeploymentAuthedRequest, res: Response, next: NextFunction) => Promise<unknown>) => RequestHandler;
}

function isRemoteTarget(target: string): target is RemoteDeploymentTarget {
  return (REMOTE_DEPLOYMENT_TARGETS as readonly string[]).includes(target);
}

/**
 * Registers production deployment routes (Vercel, Netlify, Cloudflare Pages, Render, Self-Hosted Docker).
 */
export function registerDeploymentRoutes(app: Express, deps: DeploymentRoutesDeps): void {
  const { requireAuth, requireProjectOwner, asyncHandler } = deps;

  app.get('/api/deploy/tokens', requireAuth, asyncHandler(async (req, res) => {
    const tokens = await listUserDeployTokensAsync(req.user!.id);
    return res.json({ tokens });
  }));

  app.put('/api/deploy/tokens/:target', requireAuth, deployRateLimiter, asyncHandler(async (req, res) => {
    const target = String(req.params.target || '').trim();
    if (!isRemoteTarget(target)) {
      return res.status(400).json({ error: 'Target deployment tidak valid untuk penyimpanan token.' });
    }
    const masterErr = getMasterKeyConfigurationError();
    if (masterErr) {
      return res.status(503).json({ error: masterErr, code: 'MASTER_KEY_REQUIRED' });
    }
    const { apiToken } = req.body as { apiToken?: unknown };
    if (typeof apiToken !== 'string' || !apiToken.trim() || apiToken.trim().length > 2048) {
      return res.status(400).json({ error: 'Token API deployment wajib diisi.' });
    }
    const saved = await saveUserDeployTokenAsync(req.user!.id, target, apiToken.trim());
    return res.json({ token: saved });
  }));

  app.delete('/api/deploy/tokens/:target', requireAuth, deployRateLimiter, asyncHandler(async (req, res) => {
    const target = String(req.params.target || '').trim();
    if (!isRemoteTarget(target)) {
      return res.status(400).json({ error: 'Target deployment tidak valid.' });
    }
    await deleteUserDeployTokenAsync(req.user!.id, target);
    return res.json({ ok: true });
  }));

  app.get('/api/projects/:id/deployments', requireAuth, requireProjectOwner, asyncHandler(async (req, res) => {
    const projectId = String(req.params.id || '');
    return res.json({ deployments: await listProjectDeploymentsAsync(projectId) });
  }));

  app.post('/api/projects/:id/deployments', requireAuth, requireProjectOwner, deployRateLimiter, asyncHandler(async (req, res) => {
    const projectId = String(req.params.id || '');
    const { target, projectName, apiToken, siteId, accountId, serviceId, clearCache, teamId, production, saveToken } =
      req.body as {
        target?: DeploymentTarget;
        projectName?: string;
        apiToken?: string;
        siteId?: string;
        accountId?: string;
        serviceId?: string;
        clearCache?: boolean;
        teamId?: string;
        production?: boolean;
        saveToken?: boolean;
      };

    if (!target || !['vercel', 'netlify', 'cloudflare-pages', 'render', 'self-hosted'].includes(target)) {
      return res.status(400).json({
        error: 'Target deployment tidak valid. Pilih vercel, netlify, cloudflare-pages, render, atau self-hosted.',
      });
    }

    let resolvedToken = typeof apiToken === 'string' ? apiToken.trim() : '';
    if (isRemoteTarget(target)) {
      if (resolvedToken && saveToken) {
        if (!getMasterKeyConfigurationError()) {
          await saveUserDeployTokenAsync(req.user!.id, target, resolvedToken);
        }
      } else if (!resolvedToken) {
        const stored = await getUserDeployTokenAsync(req.user!.id, target);
        if (stored) resolvedToken = stored;
      }
    }

    const resolvedName = (
      typeof projectName === 'string' && projectName.trim()
        ? projectName.trim()
        : String(req.project?.name || 'carmen-app').trim()
    ) || 'carmen-app';

    const deployment = await executeDeployment({
      projectId,
      target,
      projectName: resolvedName,
      apiToken: resolvedToken || undefined,
      siteId: typeof siteId === 'string' ? siteId.trim() : undefined,
      accountId: typeof accountId === 'string' ? accountId.trim() : undefined,
      serviceId: typeof serviceId === 'string' ? serviceId.trim() : undefined,
      clearCache: Boolean(clearCache),
      teamId: typeof teamId === 'string' ? teamId.trim() : undefined,
      production: typeof production === 'boolean' ? production : undefined,
    });

    let selfHostedArtifacts: Record<string, string> | undefined;
    if (target === 'self-hosted' && deployment.status !== 'failed') {
      const pkgRow = await asyncDb.get<{ content: string }>(
        'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
        projectId,
        'package.json'
      );
      try {
        selfHostedArtifacts = generateSelfHostedArtifacts(
          resolvedName,
          Boolean(pkgRow),
          await detectProjectArchitectureAsync(projectId),
          { packageJsonContent: pkgRow?.content ?? null }
        );
      } catch (err) {
        return res.status(400).json({
          error: err instanceof Error ? err.message : 'Konfigurasi backend deployment tidak valid.',
        });
      }
    }

    return res.status(deployment.status === 'failed' ? 400 : 201).json({
      deployment,
      artifacts: selfHostedArtifacts,
    });
  }));

  app.get('/api/deployments/:deployId', requireAuth, asyncHandler(async (req, res) => {
    const deployment = await getDeploymentByIdAsync(String(req.params.deployId || ''));
    if (!deployment) {
      return res.status(404).json({ error: 'Riwayat deployment tidak ditemukan.' });
    }
    const owned = await asyncDb.get<{ id: string }>(
      'SELECT id FROM projects WHERE id = ? AND user_id = ?',
      deployment.projectId,
      req.user!.id
    );
    if (!owned) {
      return res.status(404).json({ error: 'Riwayat deployment tidak ditemukan.' });
    }
    return res.json({ deployment });
  }));
}
