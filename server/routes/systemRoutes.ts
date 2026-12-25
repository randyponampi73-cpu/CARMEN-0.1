import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import { asyncDb, repositories } from '../db';
import { getDatabaseDriverStatus } from '../db/postgres';
import { validateEnvironmentConfig } from '../config/envConfig';
import { getActiveSessionCount } from '../agent/orchestrator';
import { providerHealthMonitor } from '../agent/router';
import { resolveEffectiveFreeSandboxStatusAsync } from '../runtime/freeContainer';
import { inspectRuntimeCapacitySnapshot } from '../runtime/resourceBudget';
import { runtimeAdapterRegistry } from '../runtime/runtimeAdapter';
import { projectRuntime } from '../runtime/sandbox';

export interface SystemRoutesDeps {
  requireAuth: RequestHandler;
  asyncHandler: (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) => RequestHandler;
  getAuthenticatedUserFromRequest: (req: Request) => Promise<unknown>;
  getRateLimiterHealthStatus: () => unknown;
  isShuttingDown: () => boolean;
  serverStartedAt: number;
}

/**
 * Registers system readiness, liveness/diagnostics health, provider health,
 * and sandbox isolation status endpoints.
 */
export function registerSystemRoutes(app: Express, deps: SystemRoutesDeps): void {
  const {
    requireAuth,
    asyncHandler,
    getAuthenticatedUserFromRequest,
    getRateLimiterHealthStatus,
    isShuttingDown,
    serverStartedAt,
  } = deps;

  app.get('/api/ready', asyncHandler(async (_req, res) => {
    if (isShuttingDown()) {
      return res.status(503).json({ ok: false, ready: false, shuttingDown: true });
    }
    const dbHealth = await asyncDb.healthCheck();
    const ready = dbHealth.ok;
    return res.status(ready ? 200 : 503).json({ ok: ready, ready });
  }));

  app.get('/api/health', asyncHandler(async (req, res) => {
    if (isShuttingDown()) {
      return res.status(503).json({ ok: false, shuttingDown: true });
    }
    const integrity = await asyncDb.healthCheck();
    const ok = integrity.ok;
    // Unauthenticated /api/health returns only minimal liveness boolean
    const authedUser = await getAuthenticatedUserFromRequest(req);
    if (!authedUser) {
      return res.status(ok ? 200 : 503).json({ ok });
    }
    const driverStatus = getDatabaseDriverStatus();
    const sandboxCaps = projectRuntime.getIsolationCapabilities();
    const activeAgentSessions = getActiveSessionCount();
    const resources = inspectRuntimeCapacitySnapshot(activeAgentSessions);
    const envSummary = validateEnvironmentConfig(process.env, { isolationCapabilities: sandboxCaps });
    return res.status(ok ? 200 : 503).json({
      ok,
      service: 'carmen',
      deploymentMode: envSummary.redis.configured ? 'multi-instance-capable' : 'single-instance',
      environment: {
        profile: envSummary.profile,
        profileSource: envSummary.profileSource,
        masterKeyConfigured: envSummary.secrets.masterKeyConfigured,
        rotationConfigured: envSummary.secrets.rotationConfigured,
        previewSigningSecretConfigured: envSummary.secrets.previewSigningSecretConfigured,
        demoEnabled: envSummary.secrets.demoEnabled,
        redisMode: envSummary.redis.mode,
        warningsCount: envSummary.warnings.length,
      },
      uptimeSeconds: Math.floor((Date.now() - serverStartedAt) / 1000),
      database: {
        driver: driverStatus.activeDriver,
        integrityOk: integrity.ok,
        postgresConfigured: driverStatus.postgresConfigured,
        directUrlConfigured: driverStatus.directUrlConfigured,
        postgresSchemaReady: driverStatus.schemaReady,
        postgresCompatibilityReady: driverStatus.compatibilityLayerReady,
        pgDriverInstalled: driverStatus.pgPackageInstalled,
        sslMode: driverStatus.sslMode,
        sslVerified: driverStatus.sslVerified,
        asyncLayerDialect: asyncDb.dialect,
        repositoryCount: Object.keys(repositories).length,
      },
      sandbox: {
        driver: sandboxCaps.driver,
        osLevelIsolation: sandboxCaps.osLevelIsolation,
        warning: sandboxCaps.osLevelIsolation
          ? null
          : 'OS-level sandbox isolation is unavailable on this host; untrusted command execution fails closed.',
      },
      rateLimiter: getRateLimiterHealthStatus(),
      resources,
      activeAgentSessions,
      timestamp: new Date().toISOString(),
    });
  }));

  app.get('/api/system/provider-health', requireAuth, (_req, res) => {
    return res.json({ health: providerHealthMonitor.snapshot() });
  });

  app.get('/api/system/sandbox-status', requireAuth, asyncHandler(async (_req, res) => {
    return res.json({
      sandbox: projectRuntime.getIsolationCapabilities(),
      freeSandbox: await resolveEffectiveFreeSandboxStatusAsync(),
      resources: inspectRuntimeCapacitySnapshot(getActiveSessionCount()),
      runtime: runtimeAdapterRegistry.getOverview(),
    });
  }));
}
