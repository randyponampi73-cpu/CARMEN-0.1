import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express, { type Request } from 'express';
import { createServer as createViteServer } from 'vite';
import { stopAllAgentSessions } from './server/agent/orchestrator';
import { formatEnvironmentStartupReport, validateEnvironmentConfig } from './server/config/envConfig';
import {
  closeDatabaseAsync,
  initDatabaseAsync,
} from './server/db';
import { createAuthMiddleware } from './server/middleware/auth';
import {
  asyncHandler,
  createProxyHelpers,
  defaultJsonParser,
  globalErrorHandler,
  isDeferredLargeBodyRoute,
  normalizeJsonBody,
  resolveTrustProxySetting,
} from './server/middleware/httpHelpers';
import {
  apiGlobalRateLimiter,
  closeRateLimiterRedis,
  getRateLimiterHealthStatus,
  resetRateLimitsForTest,
  stopRateLimiterCleanupTimer,
} from './server/middleware/rateLimiter';
import { closeSharedQuotaRedis } from './server/providers/sharedQuota';
import { registerAdminRoutes } from './server/routes/adminRoutes';
import { registerAuthRoutes } from './server/routes/authRoutes';
import { registerChatRoutes } from './server/routes/chatRoutes';
import { registerDeploymentRoutes } from './server/routes/deploymentRoutes';
import { registerGitRoutes } from './server/routes/gitRoutes';
import { registerPreviewRoutes } from './server/routes/previewRoutes';
import { registerProjectRoutes } from './server/routes/projectRoutes';
import { registerProviderRoutes } from './server/routes/providerRoutes';
import { ensureBuiltinSkillsSyncedAsync, registerSkillRoutes } from './server/routes/skillRoutes';
import { registerSystemRoutes } from './server/routes/systemRoutes';
import { registerWorkflowRoutes } from './server/routes/workflowRoutes';
import { registerWorkspaceRoutes } from './server/routes/workspaceRoutes';
import { hostSandboxManager } from './server/runtime/hostSandbox';
import { ensureContainerImageReadyAsync } from './server/runtime/isolation';
import { previewLifecycleManager } from './server/runtime/preview';
import { closeAllSandboxDbs, projectRuntime } from './server/runtime/sandbox';
import { scrubSecrets, validateRawPreviewRequestUrl } from './server/security';

export { resetRateLimitsForTest };

export const app = express();
app.set('trust proxy', resolveTrustProxySetting());
app.disable('x-powered-by');

// Request correlation ID on every request/response
app.use((req, res, next) => {
  const incoming = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : '';
  const requestId =
    incoming && /^[a-zA-Z0-9._-]{4,64}$/.test(incoming) ? incoming : `req_${crypto.randomUUID().slice(0, 12)}`;
  (req as Request & { requestId?: string }).requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
});

// Reject literal and percent-encoded path traversal on /preview/* BEFORE routing or normalization
app.use((req, res, next) => {
  const check = validateRawPreviewRequestUrl(req.originalUrl || req.url || '');
  if (!check.ok) {
    return res.status(400).json({
      error: 'Path pratinjau tidak valid atau mengandung pola traversal yang dilarang.',
      code: 'INVALID_PREVIEW_PATH',
    });
  }
  return next();
});

// Strict 1mb default JSON limit; large-payload routes parse only after requireAuth
app.use((req, res, next) => {
  if (isDeferredLargeBodyRoute(req)) {
    return next();
  }
  return defaultJsonParser(req, res, next);
});
app.use('/api', normalizeJsonBody);
app.use(cookieParser());

export function buildMainUiCsp(env: NodeJS.ProcessEnv = process.env): string {
  const frameSources = ["'self'", 'blob:', 'data:'];
  const rawPreviewOrigin = (env.PREVIEW_ORIGIN || '').trim();
  if (rawPreviewOrigin) {
    try {
      const parsed = new URL(rawPreviewOrigin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        frameSources.push(parsed.origin);
      }
    } catch {
      // Ignore malformed PREVIEW_ORIGIN
    }
  }
  const isDev = env.NODE_ENV !== 'production';
  const scriptSrc = isDev ? "'self' 'unsafe-inline' 'unsafe-eval' blob:" : "'self' 'unsafe-inline' blob:";
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    "connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:* wss://localhost:*",
    `frame-src ${frameSources.join(' ')}`,
  ].join('; ');
}

// Baseline security headers (keep /preview/* isolated CSP & frame policy untouched)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  const isPreviewRoute = req.path === '/preview' || req.path.startsWith('/preview/');
  if (!isPreviewRoute) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', buildMainUiCsp(process.env));
  }
  next();
});

const proxyHelpers = createProxyHelpers(app);
const auth = createAuthMiddleware(proxyHelpers);

// Preview bridge requests and scoped preview tokens must NEVER access platform /api/* endpoints
app.use('/api', (req, res, next) => {
  const hasPreviewBridge =
    typeof req.headers['x-carmen-preview-bridge'] === 'string' &&
    req.headers['x-carmen-preview-bridge'].trim().length > 0;
  const hasPreviewToken =
    typeof req.headers['x-carmen-preview-token'] === 'string' &&
    req.headers['x-carmen-preview-token'].trim().length > 0;
  if (hasPreviewBridge || hasPreviewToken) {
    return res.status(403).json({
      error: 'Permintaan bridge pratinjau tidak diizinkan mengakses endpoint API platform.',
      code: 'PREVIEW_BRIDGE_FORBIDDEN',
    });
  }
  return next();
});
app.use('/api', apiGlobalRateLimiter);
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use('/api', auth.csrfOriginCheck);

// Static local brand SVG logos with strong caching (available in both dev and production)
app.use(
  '/logos',
  express.static(path.resolve(process.cwd(), 'public/logos'), {
    maxAge: '1d',
    immutable: false,
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    },
  })
);

const SERVER_STARTED_AT = Date.now();
let isServerShuttingDown = false;

// Shared synchronous admission lock across chat, workspace version restore, and workflow execution/rollback
const chatAdmittingProjects = new Set<string>();

// ============================================================
// DOMAIN ROUTE MODULES
// ============================================================
registerAuthRoutes(app, { auth, proxy: proxyHelpers });
registerAdminRoutes(app, { auth });
registerSystemRoutes(app, {
  requireAuth: auth.requireAuth,
  asyncHandler,
  getAuthenticatedUserFromRequest: auth.getAuthenticatedUserFromRequest,
  getRateLimiterHealthStatus,
  isShuttingDown: () => isServerShuttingDown,
  serverStartedAt: SERVER_STARTED_AT,
});
registerProviderRoutes(app, { auth });
registerProjectRoutes(app, { auth });
registerWorkspaceRoutes(app, { auth, chatAdmittingProjects });
registerChatRoutes(app, { auth, chatAdmittingProjects });
registerWorkflowRoutes(app, { auth, chatAdmittingProjects });
registerGitRoutes(app, { auth });
registerDeploymentRoutes(app, {
  requireAuth: auth.requireAuth,
  requireProjectOwner: auth.requireProjectOwner,
  asyncHandler,
});
registerSkillRoutes(app, { auth });
registerPreviewRoutes(app, { auth, proxy: proxyHelpers });

// Return JSON 404 for unknown /api/* routes instead of falling through to SPA index.html
app.all('/api/{*splat}', (_req, res) => {
  res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
});

app.use(globalErrorHandler);

// ============================================================
// VITE DEV MIDDLEWARE / PRODUCTION STATIC & GRACEFUL SHUTDOWN
// ============================================================
export function resolveServerListenOptions(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): { port: number; host: string } {
  let cliPort: number | undefined;
  let cliHost: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        cliPort = parsed;
      }
      i += 1;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        cliPort = parsed;
      }
    } else if (arg === '--host' && argv[i + 1]) {
      cliHost = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--host=')) {
      cliHost = arg.slice('--host='.length);
    }
  }

  let port = cliPort;
  if (port === undefined) {
    const envPort = Number(env.PORT || 0);
    const defaultAppPort = Number(env.DEFAULT_APP_PORT || 3000);
    const nginxPort = Number(env.NGINX_PORT || 0);
    if (
      env.NODE_ENV !== 'production' &&
      nginxPort > 0 &&
      envPort === nginxPort &&
      Number.isInteger(defaultAppPort) &&
      defaultAppPort > 0 &&
      defaultAppPort <= 65535
    ) {
      port = defaultAppPort;
    } else {
      port = Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 3000;
    }
  }

  const host = (cliHost || env.HOST || '0.0.0.0').trim() || '0.0.0.0';
  return { port, host };
}

async function startServer() {
  const envSummary = validateEnvironmentConfig(process.env);
  console.log(formatEnvironmentStartupReport(envSummary));
  if (envSummary.fatalErrors.length > 0) {
    process.exit(1);
  }
  await initDatabaseAsync();
  hostSandboxManager.registerShutdownListener(() => {
    stopAllAgentSessions();
    projectRuntime.stopAllProcesses();
  });
  await hostSandboxManager.evaluateStartupGateAsync();
  await ensureBuiltinSkillsSyncedAsync();
  const { port: PORT, host: HOST } = resolveServerListenOptions();
  const httpServer = http.createServer(app);
  let viteServer: Awaited<ReturnType<typeof createViteServer>> | null = null;

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const disableHmr =
      process.env.ENABLE_HMR !== 'true' &&
      (process.env.DISABLE_HMR === 'true' || Boolean(process.env.APPLET_ID || process.env.K_SERVICE));
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: disableHmr ? false : { server: httpServer },
        watch: disableHmr ? null : undefined,
      },
      appType: 'spa',
    });
    viteServer = vite;
    if (disableHmr) {
      app.get('/@vite/client', (_req, res) => {
        res.type('application/javascript').send(`
export class ErrorOverlay {}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    dispose() {},
    prune() {},
    invalidate() {},
    decline() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url) {
  return url;
}
export function updateStyle(id, css) {
  if (typeof document === 'undefined') return;
  let style = document.querySelector(\`style[data-vite-dev-id="\${CSS.escape(id)}"]\`);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    document.head.appendChild(style);
  }
  style.textContent = css;
}
export function removeStyle(id) {
  if (typeof document === 'undefined') return;
  const style = document.querySelector(\`style[data-vite-dev-id="\${CSS.escape(id)}"]\`);
  if (style) style.remove();
}
`);
      });
    }
    app.use(vite.middlewares);
  }
  app.use(globalErrorHandler);

  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    console.error(`[CARMEN] Failed to bind http://${HOST}:${PORT}:`, err.message);
    process.exit(1);
  });

  const server = httpServer.listen(PORT, HOST, () => {
    console.log(`CARMEN server running on http://${HOST}:${PORT}`);
    const startupSandboxCaps = projectRuntime.getIsolationCapabilities();
    if (!startupSandboxCaps.osLevelIsolation) {
      console.warn(
        `[CARMEN][SANDBOX WARNING] OS-level sandbox isolation unavailable (driver=${startupSandboxCaps.driver}). ` +
          `build_project, run_tests, install_dependencies, and run_command will fail closed with SANDBOX_ISOLATION_UNAVAILABLE. ` +
          `In Docker, attach ./docker/seccomp-unshare.json (see docker-compose.yml) or configure CARMEN_SANDBOX_DRIVER=docker|podman.`
      );
    } else if (
      process.env.NODE_ENV !== 'test' &&
      (startupSandboxCaps.driver === 'docker' || startupSandboxCaps.driver === 'podman')
    ) {
      void ensureContainerImageReadyAsync({
        driver: startupSandboxCaps.driver,
        onPulling: (img) => {
          console.log(`[CARMEN] Menyiapkan sandbox (mengunduh image ${img} via ${startupSandboxCaps.driver})...`);
        },
      })
        .then((res) => {
          if (!res.ready) {
            console.warn(`[CARMEN][SANDBOX WARNING] ${res.error || `Gagal menyiapkan image ${res.image}`}`);
          } else if (res.pulled) {
            console.log(`[CARMEN] Image sandbox ${res.image} siap digunakan.`);
          }
        })
        .catch(() => {
          // Best-effort startup prewarm; runtime guard will handle on demand
        });
    }
    previewLifecycleManager.startReaper();
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    isServerShuttingDown = true;
    previewLifecycleManager.stopReaper();
    stopAllAgentSessions();
    projectRuntime.stopAllProcesses();
    closeAllSandboxDbs();
    void viteServer?.close().catch(() => {});
    stopRateLimiterCleanupTimer();
    server.closeIdleConnections?.();
    let backendsClosing = false;
    const closeBackendsAndExit = () => {
      if (backendsClosing) return;
      backendsClosing = true;
      const hardExitTimer = setTimeout(() => process.exit(0), 7_000);
      hardExitTimer.unref();
      void Promise.allSettled([
        closeSharedQuotaRedis(),
        closeRateLimiterRedis(),
        closeDatabaseAsync(),
      ]).finally(() => {
        clearTimeout(hardExitTimer);
        process.exit(0);
      });
    };
    const forceTimer = setTimeout(closeBackendsAndExit, 8000);
    forceTimer.unref();
    server.close(() => {
      clearTimeout(forceTimer);
      closeBackendsAndExit();
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.env.CARMEN_DISABLE_AUTO_START !== '1') {
  startServer().catch((err) => {
    console.error('[CARMEN] Fatal startup error:', scrubSecrets(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}
