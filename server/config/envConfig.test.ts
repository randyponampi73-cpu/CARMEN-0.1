import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  detectRuntimeProfile,
  formatEnvironmentStartupReport,
  isLikelyPlaceholderSecret,
  validateEnvironmentConfig,
} from './envConfig';
import { resolveStreamIdleTimeoutMs } from '../providers/types';
import type { SandboxIsolationCapabilities } from '../runtime/isolation';

const MOCK_DOCKER_ISO: SandboxIsolationCapabilities = {
  driver: 'docker',
  osLevelIsolation: true,
  filesystemIsolated: true,
  pidIsolated: true,
  pidLimitEnforced: true,
  privilegeDropped: true,
  networkIsolated: true,
  resourceQuotasEnforced: true,
  details: 'docker',
  dockerAvailable: true,
  podmanAvailable: false,
  linuxNamespacesAvailable: true,
  prlimitAvailable: true,
  setprivAvailable: true,
};

const MOCK_NO_ISO: SandboxIsolationCapabilities = {
  driver: 'restricted-host',
  osLevelIsolation: false,
  filesystemIsolated: false,
  pidIsolated: false,
  pidLimitEnforced: false,
  privilegeDropped: false,
  networkIsolated: false,
  resourceQuotasEnforced: false,
  details: 'restricted-host',
  dockerAvailable: false,
  podmanAvailable: false,
  linuxNamespacesAvailable: false,
  prlimitAvailable: false,
  setprivAvailable: false,
};

test('detectRuntimeProfile auto-detects development, preview (AI Studio), self-hosted, and production cleanly', () => {
  assert.deepEqual(
    detectRuntimeProfile({}, { isContainerEnv: () => false }),
    { profile: 'development', source: 'auto' }
  );
  assert.deepEqual(
    detectRuntimeProfile({ APPLET_ID: 'applet_123', DISABLE_HMR: 'true' }, { isContainerEnv: () => false }),
    { profile: 'preview', source: 'auto' }
  );
  assert.deepEqual(
    detectRuntimeProfile({ NODE_ENV: 'production' }, { isContainerEnv: () => true }),
    { profile: 'self-hosted', source: 'auto' }
  );
  assert.deepEqual(
    detectRuntimeProfile({ NODE_ENV: 'production', CARMEN_DOMAIN: 'carmen.example.com' }, { isContainerEnv: () => true }),
    { profile: 'production', source: 'auto' }
  );
  assert.deepEqual(
    detectRuntimeProfile({ CARMEN_PROFILE: 'preview' }, { isContainerEnv: () => false }),
    { profile: 'preview', source: 'explicit' }
  );
});

const VALID_PG_URL = 'postgresql://carmen:strong_pg_pass@localhost:5432/carmen';

test('Valid PostgreSQL DATABASE_URL startup succeeds with 0 fatal errors and never requires Redis', () => {
  const summary = validateEnvironmentConfig(
    { DATABASE_URL: VALID_PG_URL },
    {
      isolationCapabilities: MOCK_DOCKER_ISO,
      isContainerEnv: () => false,
      builtinSkillsDirExists: true,
    }
  );
  assert.equal(summary.profile, 'development');
  assert.equal(summary.database.driver, 'postgres');
  assert.equal(summary.database.postgresConfigured, true);
  assert.equal(summary.redis.mode, 'memory-single-instance');
  assert.equal(summary.secrets.demoEnabled, false);
  assert.equal(summary.fatalErrors.length, 0);
  assert.equal(summary.sandbox.osIsolationAvailable, true);
});

test('Missing DATABASE_URL or legacy CARMEN_DB_DRIVER=sqlite fails closed with actionable fatal error', () => {
  const missingUrl = validateEnvironmentConfig(
    {},
    { isolationCapabilities: MOCK_DOCKER_ISO, isContainerEnv: () => false, builtinSkillsDirExists: true }
  );
  assert.equal(missingUrl.database.driver, 'postgres');
  assert.ok(missingUrl.fatalErrors.some((e) => e.code === 'POSTGRES_CONFIG_INVALID'));

  const sqliteLegacy = validateEnvironmentConfig(
    {
      CARMEN_DB_DRIVER: 'sqlite',
      DATABASE_URL: VALID_PG_URL,
    },
    { isolationCapabilities: MOCK_DOCKER_ISO, isContainerEnv: () => false, builtinSkillsDirExists: true }
  );
  assert.ok(sqliteLegacy.fatalErrors.some((e) => e.code === 'DB_DRIVER_INVALID'));
});

test('Invalid DATABASE_URL or invalid REDIS_URL fails fast', () => {
  const pgBad = validateEnvironmentConfig(
    { CARMEN_DB_DRIVER: 'postgres', DATABASE_URL: 'not-a-valid-pg-url', PGSSLMODE: 'invalid-mode' },
    { isolationCapabilities: MOCK_DOCKER_ISO, isContainerEnv: () => false, builtinSkillsDirExists: true }
  );
  assert.ok(pgBad.fatalErrors.some((e) => e.code === 'POSTGRES_CONFIG_INVALID'));

  const badRedis = validateEnvironmentConfig(
    { DATABASE_URL: VALID_PG_URL, REDIS_URL: 'http://not-redis:6379' },
    { isolationCapabilities: MOCK_DOCKER_ISO, isContainerEnv: () => false, builtinSkillsDirExists: true }
  );
  assert.ok(badRedis.fatalErrors.some((e) => e.code === 'REDIS_URL_INVALID'));
});

test('Production profile detects placeholder secrets, missing Redis multi-instance caveat, rotation status, and NEVER logs secret values', () => {
  const strongSecret = '9f3c7e1a5b8d2046c4e8a1f7d3b95206a7c1e4f8b2d60935';
  const prevSecret = '4a8b2c6d0e1f3579b2d4f6a8c0e24680f1a3b5c7d9e12345';

  assert.equal(isLikelyPlaceholderSecret('change-me-please-make-it-32-chars-long'), true);
  assert.equal(isLikelyPlaceholderSecret('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), true);
  assert.equal(isLikelyPlaceholderSecret(strongSecret), false);

  const summary = validateEnvironmentConfig(
    {
      NODE_ENV: 'production',
      DATABASE_URL: VALID_PG_URL,
      CARMEN_DOMAIN: 'carmen.example.com',
      ENCRYPTION_SECRET: strongSecret,
      ENCRYPTION_SECRET_PREVIOUS: prevSecret,
      SESSION_SECRET: 'change-me-static-session-secret-value-1234',
      CARMEN_ENABLE_DEMO: '1',
      CARMEN_SANDBOX_ALLOW_NPM_SCRIPTS: '1',
    },
    { isolationCapabilities: MOCK_NO_ISO, isContainerEnv: () => true, builtinSkillsDirExists: true }
  );

  assert.equal(summary.profile, 'production');
  assert.equal(summary.secrets.masterKeyConfigured, true);
  assert.equal(summary.secrets.rotationConfigured, true);
  assert.ok(summary.warnings.some((w) => w.code === 'REDIS_SINGLE_INSTANCE_FALLBACK'));
  assert.ok(summary.warnings.some((w) => w.code === 'SESSION_SECRET_WEAK_PLACEHOLDER'));
  assert.ok(summary.warnings.some((w) => w.code === 'DEMO_ENABLED_IN_PROD'));
  assert.ok(summary.warnings.some((w) => w.code === 'SANDBOX_OS_ISOLATION_UNAVAILABLE'));
  assert.ok(summary.warnings.some((w) => w.code === 'SANDBOX_NPM_SCRIPTS_ENABLED'));

  const report = formatEnvironmentStartupReport(summary);
  assert.equal(report.includes(strongSecret), false, 'Startup report must NEVER contain raw secrets');
  assert.equal(report.includes(prevSecret), false, 'Startup report must NEVER contain previous secrets');
  assert.equal(report.includes('change-me-static-session-secret'), false, 'Startup report must NEVER contain session secret');
});

test('resolveStreamIdleTimeoutMs honors CARMEN_STREAM_IDLE_TIMEOUT_MS across bounds and preserves per-provider defaults', () => {
  assert.equal(resolveStreamIdleTimeoutMs(90_000, {}), 90_000);
  assert.equal(resolveStreamIdleTimeoutMs(120_000, {}), 120_000);
  assert.equal(resolveStreamIdleTimeoutMs(90_000, { CARMEN_STREAM_IDLE_TIMEOUT_MS: '45000' }), 45_000);
  assert.equal(resolveStreamIdleTimeoutMs(90_000, { CARMEN_STREAM_IDLE_TIMEOUT_MS: '10' }), 90_000);
  assert.equal(resolveStreamIdleTimeoutMs(90_000, { CARMEN_STREAM_IDLE_TIMEOUT_MS: '9999999' }), 90_000);
  assert.equal(resolveStreamIdleTimeoutMs(90_000, { CARMEN_STREAM_IDLE_TIMEOUT_MS: 'invalid' }), 90_000);
});

test('Group 2 regression: whitespace ENCRYPTION_SECRET falls back, restricted-host emits isolation warning, and invalid-only allowlist disables serverAllowlistEnabled', () => {
  const strongKey = '9f3c7e1a5b8d2046c4e8a1f7d3b95206a7c1e4f8b2d60935';
  const summary = validateEnvironmentConfig(
    {
      NODE_ENV: 'production',
      DATABASE_URL: VALID_PG_URL,
      CARMEN_DOMAIN: 'carmen.example.com',
      ENCRYPTION_SECRET: '   ',
      CARMEN_MASTER_KEY: strongKey,
      CARMEN_SANDBOX_DRIVER: 'restricted-host',
      CARMEN_LOCAL_PROVIDER_ALLOWLIST: 'not-a-valid-url-entry,,,   ',
      SESSION_SECRET: 'short-secret',
    },
    {
      isolationCapabilities: {
        ...MOCK_DOCKER_ISO,
        driver: 'restricted-host',
        osLevelIsolation: false,
      },
      isContainerEnv: () => false,
      builtinSkillsDirExists: true,
    }
  );

  assert.equal(summary.secrets.masterKeyConfigured, true);
  assert.equal(summary.sandbox.osIsolationAvailable, false);
  assert.ok(summary.warnings.some((w) => w.code === 'SANDBOX_OS_ISOLATION_UNAVAILABLE'));
  assert.ok(summary.warnings.some((w) => w.code === 'PREVIEW_SIGNING_SECRET_TOO_SHORT'));
  assert.equal(summary.localProviders.serverAllowlistEnabled, false);
});

test('Group 6 regression: all 8 newly audited env vars and PORT are documented cleanly without hardcoded file:/// links', () => {
  const root = process.cwd();
  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const configDoc = fs.readFileSync(path.join(root, 'docs/CONFIGURATION.md'), 'utf8');
  const gapDoc = fs.readFileSync(path.join(root, 'docs/ENGINEERING_GAP_ANALYSIS.md'), 'utf8');

  const requiredVars = [
    'CARMEN_WRITE_FILE_GUARD_MODE',
    'CARMEN_WORKFLOW_LEASE_TTL_MS',
    'CARMEN_PG_TENANT_ROLE',
    'CARMEN_BROWSER_NO_SANDBOX',
    'CARMEN_BROWSER_REQUIRE_SANDBOX',
    'CARMEN_SANDBOX_PULL_TIMEOUT_MS',
    'ARTIFACT_DIR',
    'CARMEN_DISABLE_AUTO_START',
    'PORT',
  ];

  for (const varName of requiredVars) {
    assert.ok(envExample.includes(varName), `.env.example must document ${varName}`);
    assert.ok(readme.includes(varName), `README.md must document ${varName}`);
    assert.ok(configDoc.includes(varName), `docs/CONFIGURATION.md must document ${varName}`);
  }

  assert.equal(configDoc.includes('file:///'), false, 'docs/CONFIGURATION.md must not contain local file:/// links');
  assert.equal(gapDoc.includes('file:///'), false, 'docs/ENGINEERING_GAP_ANALYSIS.md must not contain local file:/// links');
});

