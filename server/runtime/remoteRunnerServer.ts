import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import express, { type Request, type Response } from 'express';
import { scrubSecrets } from '../security';
import { IsolatedSandboxRuntimeAdapter, type RuntimeAdapter } from './runtimeAdapter';
import { projectRuntime } from './sandbox';

export interface RemoteRunnerServerOptions {
  authToken: string;
  adapter?: RuntimeAdapter;
  maxBodyBytes?: number;
}

const SAFE_PROJECT_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

function timingSafeBearerEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Creates a hardened, runnable CARMEN Remote Execution Runner HTTP service.
 * Enforces:
 * - Mandatory Bearer token authentication (timing-safe comparison; fail-closed if token is short/empty)
 * - Strict projectId & command payload validation
 * - Delegation to an isolated OS-level RuntimeAdapter (Docker / Podman / Linux namespaces)
 * - Process stop/cancellation endpoint (`POST /v1/projects/:projectId/stop`)
 * - Secret scrubbing on all error outputs
 */
export function createRemoteRunnerApp(options: RemoteRunnerServerOptions): express.Express {
  const token = (options.authToken || '').trim();
  if (token.length < 16) {
    throw new Error('RemoteRunnerServer requires authToken with at least 16 characters (fail-closed).');
  }
  const adapter = options.adapter ?? new IsolatedSandboxRuntimeAdapter(projectRuntime);
  const activeProjects = new Set<string>();
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: options.maxBodyBytes ?? 256 * 1024 }));
  (app as unknown as { __carmenStopAll?: () => Promise<void> }).__carmenStopAll = async () => {
    await Promise.all(
      Array.from(activeProjects).map((pid) => adapter.stopRunningProcessAsync(pid).catch(() => false))
    );
    activeProjects.clear();
  };

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const requireRunnerAuth = (req: Request, res: Response, next: express.NextFunction) => {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing Bearer authentication token.' });
    }
    const provided = authHeader.slice('Bearer '.length).trim();
    if (!provided || !timingSafeBearerEqual(provided, token)) {
      return res.status(403).json({ error: 'Invalid remote runner authentication token.' });
    }
    return next();
  };

  app.get('/health', requireRunnerAuth, async (_req, res) => {
    const health = await adapter.healthCheck();
    return res.status(health.ok ? 200 : 503).json({
      ok: health.ok,
      service: 'carmen-remote-runner',
      adapterId: health.adapterId,
      detail: health.detail,
      capabilities: adapter.getCapabilities(),
    });
  });

  app.post('/v1/projects/:projectId/exec', requireRunnerAuth, async (req, res) => {
    const projectId = String(req.params.projectId || '').trim();
    if (!SAFE_PROJECT_ID_RE.test(projectId)) {
      return res.status(400).json({ error: 'Invalid projectId format.' });
    }
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const command = typeof body.command === 'string' ? body.command : '';
    if (!command.trim() || command.length > 4096) {
      return res.status(400).json({ error: 'Command must be a non-empty string (<= 4096 chars).' });
    }
    const callerRaw = typeof body.caller === 'string' ? body.caller : 'terminal';
    const caller: 'agent' | 'terminal' | 'deploy' | 'install' =
      callerRaw === 'agent' || callerRaw === 'deploy' || callerRaw === 'install' ? callerRaw : 'terminal';
    const rawTimeout = typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs) ? body.timeoutMs : 30_000;
    const timeoutMs = Math.max(1_000, Math.min(300_000, Math.floor(rawTimeout)));

    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    activeProjects.add(projectId);
    try {
      const result = await adapter.runCommandAsync(projectId, command, {
        signal: controller.signal,
        timeoutMs,
        caller,
      });
      if (!res.writableEnded) {
        return res.status(200).json({
          ...result,
          output: scrubSecrets(result.output, [token]),
          stdout: scrubSecrets(result.stdout, [token]),
          stderr: scrubSecrets(result.stderr, [token]),
        });
      }
    } catch (err) {
      if (!res.writableEnded) {
        const msg = scrubSecrets(err instanceof Error ? err.message : String(err), [token]);
        return res.status(500).json({ ok: false, error: msg });
      }
    } finally {
      activeProjects.delete(projectId);
    }
  });

  app.post('/v1/projects/:projectId/stop', requireRunnerAuth, async (req, res) => {
    const projectId = String(req.params.projectId || '').trim();
    if (!SAFE_PROJECT_ID_RE.test(projectId)) {
      return res.status(400).json({ error: 'Invalid projectId format.' });
    }
    const stopped = await adapter.stopRunningProcessAsync(projectId);
    activeProjects.delete(projectId);
    return res.status(200).json({ ok: true, stopped });
  });

  return app;
}

export async function startRemoteRunnerServer(
  options: RemoteRunnerServerOptions & { port?: number; host?: string }
): Promise<{ server: http.Server; url: string; close: () => Promise<void> }> {
  const app = createRemoteRunnerApp(options);
  const port = options.port ?? 0;
  const host = options.host ?? '127.0.0.1';
  const server = http.createServer(app);
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 60_000;
  server.requestTimeout = 315_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;
  const url = `http://${host}:${actualPort}`;
  return {
    server,
    url,
    close: async () => {
      const stopAll = (app as unknown as { __carmenStopAll?: () => Promise<void> }).__carmenStopAll;
      if (stopAll) await stopAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const authToken = (process.env.CARMEN_REMOTE_RUNTIME_TOKEN || '').trim();
  const port = Number(process.env.CARMEN_REMOTE_RUNNER_PORT || 8787);
  const host = (process.env.CARMEN_REMOTE_RUNNER_HOST || '127.0.0.1').trim();
  startRemoteRunnerServer({ authToken, port, host })
    .then(({ url, close }) => {
      console.log(`[CARMEN Remote Runner] Listening on ${url}`);
      const shutdown = () => {
        void close().finally(() => process.exit(0));
      };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
    })
    .catch((err) => {
      console.error('[CARMEN Remote Runner] Startup failed:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
