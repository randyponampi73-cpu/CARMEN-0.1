import type { Express, Request, RequestHandler, Response } from 'express';
import {
  approveProjectMcpServerAsync,
  checkProjectMcpServerAsync,
  deleteProjectMcpServerAsync,
  listProjectMcpServersAsync,
  upsertProjectMcpServerAsync,
} from './manager';

export interface McpRouteDeps {
  requireAuth: RequestHandler;
  requireProjectOwner: RequestHandler;
  asyncHandler: (fn: (req: Request, res: Response) => Promise<unknown>) => RequestHandler;
  mcpRateLimiter?: RequestHandler;
}

export function registerMcpRoutes(app: Express, deps: McpRouteDeps): void {
  const { requireAuth, requireProjectOwner, asyncHandler } = deps;
  const rateLimit: RequestHandler = deps.mcpRateLimiter ?? ((_req, _res, next) => next());

  app.get(
    '/api/projects/:id/mcp',
    requireAuth,
    requireProjectOwner,
    asyncHandler(async (req, res) => {
      const projectId = String(req.params.id || '');
      const servers = await listProjectMcpServersAsync(projectId);
      return res.json({ servers });
    })
  );

  app.put(
    '/api/projects/:id/mcp/:name',
    requireAuth,
    requireProjectOwner,
    rateLimit,
    asyncHandler(async (req, res) => {
      const projectId = String(req.params.id || '');
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const result = await upsertProjectMcpServerAsync(projectId, {
        ...body,
        name: String(req.params.name || body.name || ''),
      });
      if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.json({ server: result.server });
    })
  );

  app.delete(
    '/api/projects/:id/mcp/:name',
    requireAuth,
    requireProjectOwner,
    rateLimit,
    asyncHandler(async (req, res) => {
      const projectId = String(req.params.id || '');
      const deleted = await deleteProjectMcpServerAsync(projectId, String(req.params.name || ''));
      if (!deleted) {
        return res.status(404).json({ error: 'Server MCP tidak ditemukan.' });
      }
      return res.json({ ok: true });
    })
  );

  app.post(
    '/api/projects/:id/mcp/:name/approve',
    requireAuth,
    requireProjectOwner,
    rateLimit,
    asyncHandler(async (req, res) => {
      const projectId = String(req.params.id || '');
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const approvedTools = Array.isArray(body.approvedTools)
        ? body.approvedTools.filter((t): t is string => typeof t === 'string')
        : undefined;
      const result = await approveProjectMcpServerAsync(projectId, String(req.params.name || ''), approvedTools);
      if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.json({ server: result.server });
    })
  );

  app.post(
    '/api/projects/:id/mcp/:name/check',
    requireAuth,
    requireProjectOwner,
    rateLimit,
    asyncHandler(async (req, res) => {
      const projectId = String(req.params.id || '');
      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          ac.abort();
        }
      };
      res.on('close', onClose);
      try {
        const result = await checkProjectMcpServerAsync(projectId, String(req.params.name || ''), {
          signal: ac.signal,
        });
        if (!result.ok) {
          const status =
            result.code === 'NOT_FOUND'
              ? 404
              : result.code === 'MCP_APPROVAL_REQUIRED'
                ? 403
                : result.code === 'CONNECTION_ERROR'
                  ? 502
                  : 400;
          return res.status(status).json({ error: result.error, code: result.code });
        }
        return res.json({ ok: true, server: result.server, tools: result.tools });
      } finally {
        res.off('close', onClose);
      }
    })
  );
}
