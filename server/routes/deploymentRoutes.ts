import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import type { DeploymentTarget } from '../../src/types';
import { asyncDb } from '../db';
import {
  executeDeployment,
  generateSelfHostedArtifacts,
  getDeploymentByIdAsync,
  listProjectDeploymentsAsync,
} from '../deploy/adapters';
import { deployRateLimiter } from '../middleware/rateLimiter';
import { detectProjectArchitectureAsync } from '../runtime/preview';

export interface DeploymentAuthedRequest extends Request {
  user?: { id: string };
  project?: { name?: string };
}

export interface DeploymentRoutesDeps {
  requireAuth: RequestHandler;
  requireProjectOwner: RequestHandler;
  asyncHandler: (fn: (req: DeploymentAuthedRequest, res: Response, next: NextFunction) => Promise<unknown>) => RequestHandler;
}

/**
 * Registers production deployment routes (Vercel, Netlify, Cloudflare Pages, Self-Hosted Docker).
 */
export function registerDeploymentRoutes(app: Express, deps: DeploymentRoutesDeps): void {
  const { requireAuth, requireProjectOwner, asyncHandler } = deps;

  app.get('/api/projects/:id/deployments', requireAuth, requireProjectOwner, asyncHandler(async (req, res) => {
    return res.json({ deployments: await listProjectDeploymentsAsync(req.params.id) });
  }));

  app.post('/api/projects/:id/deployments', requireAuth, requireProjectOwner, deployRateLimiter, asyncHandler(async (req, res) => {
    const { target, projectName, apiToken, siteId, accountId, teamId, production } = req.body as {
      target?: DeploymentTarget;
      projectName?: string;
      apiToken?: string;
      siteId?: string;
      accountId?: string;
      teamId?: string;
      production?: boolean;
    };

    if (!target || !['vercel', 'netlify', 'cloudflare-pages', 'self-hosted'].includes(target)) {
      return res.status(400).json({ error: 'Target deployment tidak valid. Pilih vercel, netlify, cloudflare-pages, atau self-hosted.' });
    }

    const resolvedName = (
      typeof projectName === 'string' && projectName.trim()
        ? projectName.trim()
        : String(req.project?.name || 'carmen-app').trim()
    ) || 'carmen-app';

    const deployment = await executeDeployment({
      projectId: req.params.id,
      target,
      projectName: resolvedName,
      apiToken: typeof apiToken === 'string' ? apiToken.trim() : undefined,
      siteId: typeof siteId === 'string' ? siteId.trim() : undefined,
      accountId: typeof accountId === 'string' ? accountId.trim() : undefined,
      teamId: typeof teamId === 'string' ? teamId.trim() : undefined,
      production: Boolean(production),
    });

    let selfHostedArtifacts: Record<string, string> | undefined;
    if (target === 'self-hosted' && deployment.status !== 'failed') {
      const pkgRow = await asyncDb.get<{ content: string }>(
        'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
        req.params.id,
        'package.json'
      );
      try {
        selfHostedArtifacts = generateSelfHostedArtifacts(
          resolvedName,
          Boolean(pkgRow),
          await detectProjectArchitectureAsync(req.params.id),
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
    const deployment = await getDeploymentByIdAsync(req.params.deployId);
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
