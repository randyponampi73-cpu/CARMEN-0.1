import fs from 'node:fs';
import path from 'node:path';
import { getDatabaseDriverStatus, getRequestedDbDriver, type CarmenDbDriver } from '../db/postgres';
import { detectSandboxIsolation, type SandboxIsolationCapabilities, type SandboxIsolationDriver } from '../runtime/isolation';
import { validateRedisConfiguration } from '../runtime/redisConfig';
import { computeRuntimeResourceBudget } from '../runtime/resourceBudget';
import { getMasterKeyConfigurationError, MIN_MASTER_KEY_LENGTH, parseLocalProviderAllowlist } from '../security';
import { getBuiltinSkillsRoot } from '../skills/registry';

export type CarmenRuntimeProfile = 'development' | 'preview' | 'self-hosted' | 'production';

export interface EnvironmentDiagnostic {
  level: 'error' | 'warn' | 'info';
  code: string;
  variable?: string;
  message: string;
}

export interface EnvironmentConfigSummary {
  profile: CarmenRuntimeProfile;
  profileSource: 'explicit' | 'auto';
  database: {
    driver: CarmenDbDriver;
    postgresConfigured: boolean;
    directUrlConfigured: boolean;
    pgBouncerEnabled: boolean;
    sslMode?: string;
  };
  redis: {
    mode: 'redis' | 'memory-single-instance';
    configured: boolean;
    tls: boolean;
  };
  secrets: {
    masterKeyConfigured: boolean;
    rotationConfigured: boolean;
    previewSigningSecretConfigured: boolean;
    demoEnabled: boolean;
    demoCustomPasswordSet: boolean;
  };
  sandbox: {
    preferredDriver: SandboxIsolationDriver;
    dockerAvailable: boolean;
    podmanAvailable: boolean;
    linuxNamespaceAvailable: boolean;
    osIsolationAvailable: boolean;
    offlineOnly: boolean;
    allowNpmScripts: boolean;
    maxConcurrentSandboxes: number;
    maxConcurrentAgentSessions: number;
  };
  preview: {
    embeddedOverride: 'auto' | 'enabled' | 'disabled';
    separateOriginConfigured: boolean;
    domain: string;
  };
  skills: {
    builtinDir: string;
    builtinDirExists: boolean;
    remoteRegistryConfigured: boolean;
  };
  localProviders: {
    serverAllowlistEnabled: boolean;
  };
  fatalErrors: EnvironmentDiagnostic[];
  warnings: EnvironmentDiagnostic[];
  infos: EnvironmentDiagnostic[];
}

const PLACEHOLDER_SECRET_PATTERNS: RegExp[] = [
  /change[-_\s]?me/i,
  /replace[-_\s]?me/i,
  /your[-_\s]?(secret|key|password)/i,
  /ganti[-_\s]?dengan/i,
  /^example/i,
  /^(secret|password|test|dummy|default|123456)/i,
];

/**
 * Checks whether a configured secret value looks like a static placeholder or low-entropy pattern.
 * Never returns or logs the secret value itself.
 */
export function isLikelyPlaceholderSecret(raw: string | undefined): boolean {
  const val = (raw || '').trim();
  if (!val) return false;
  if (PLACEHOLDER_SECRET_PATTERNS.some((re) => re.test(val))) return true;
  // Detect single repeated character (e.g., "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
  if (new Set(val).size < 6) return true;
  return false;
}

function isLocalhostDomain(raw: string | undefined): boolean {
  const v = (raw || '').trim().toLowerCase();
  if (!v) return true;
  if (v === 'localhost' || v === '127.0.0.1' || v === '::1' || v.startsWith('localhost:')) return true;
  try {
    const parsed = new URL(v.includes('://') ? v : `https://${v}`);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  } catch {
    return false;
  }
}

function defaultIsContainerEnv(): boolean {
  try {
    return fs.existsSync('/.dockerenv');
  } catch {
    return false;
  }
}

/**
 * Resolves the active CARMEN runtime profile automatically from real runtime markers
 * (or honors an explicit CARMEN_PROFILE=development|preview|self-hosted|production override).
 */
export function detectRuntimeProfile(
  env: NodeJS.ProcessEnv = process.env,
  deps?: { isContainerEnv?: () => boolean }
): { profile: CarmenRuntimeProfile; source: 'explicit' | 'auto' } {
  const explicit = (env.CARMEN_PROFILE || '').trim().toLowerCase();
  if (explicit === 'development' || explicit === 'preview' || explicit === 'self-hosted' || explicit === 'production') {
    return { profile: explicit, source: 'explicit' };
  }

  // Google AI Studio / Cloud Run / embedded preview environments
  if (
    Boolean(env.APPLET_ID?.trim()) ||
    Boolean(env.K_SERVICE?.trim()) ||
    env.DISABLE_HMR === 'true' ||
    env.CARMEN_EMBEDDED === '1'
  ) {
    return { profile: 'preview', source: 'auto' };
  }

  const isProd = (env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const hasPublicDomain =
    (!isLocalhostDomain(env.CARMEN_DOMAIN) && Boolean(env.CARMEN_DOMAIN?.trim())) ||
    (!isLocalhostDomain(env.APP_URL) && Boolean(env.APP_URL?.trim())) ||
    Boolean(env.PREVIEW_ORIGIN?.trim());

  if (isProd && hasPublicDomain) {
    return { profile: 'production', source: 'auto' };
  }

  const inContainer = (deps?.isContainerEnv ?? defaultIsContainerEnv)();
  if (isProd || inContainer) {
    return { profile: 'self-hosted', source: 'auto' };
  }

  return { profile: 'development', source: 'auto' };
}

export interface ValidateEnvironmentOptions {
  isolationCapabilities?: SandboxIsolationCapabilities;
  isContainerEnv?: () => boolean;
  builtinSkillsDirExists?: boolean;
}

/**
 * Performs comprehensive, zero-secret environment configuration validation and capability detection.
 * - Preserves SQLite as default without requiring PostgreSQL, PgBouncer, or Redis.
 * - Never auto-enables dangerous flags or silently mutates user secrets.
 * - Produces actionable fatal errors only for genuinely broken explicit configurations.
 */
export function validateEnvironmentConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ValidateEnvironmentOptions = {}
): EnvironmentConfigSummary {
  const { profile, source: profileSource } = detectRuntimeProfile(env, {
    isContainerEnv: options.isContainerEnv,
  });

  const fatalErrors: EnvironmentDiagnostic[] = [];
  const warnings: EnvironmentDiagnostic[] = [];
  const infos: EnvironmentDiagnostic[] = [];

  // 1. Database (SQLite default; PostgreSQL optional and validated only when selected)
  let dbDriver: CarmenDbDriver = 'sqlite';
  let postgresConfigured = false;
  let directUrlConfigured = false;
  let pgBouncerEnabled = false;
  let sslMode: string | undefined;
  try {
    const dbStatus = getDatabaseDriverStatus(env);
    dbDriver = dbStatus.activeDriver;
    postgresConfigured = dbStatus.postgresConfigured;
    directUrlConfigured = dbStatus.directUrlConfigured;
    pgBouncerEnabled = dbStatus.pgBouncerEnabled;
    sslMode = dbStatus.sslMode;
    const requested = getRequestedDbDriver(env);
    if (requested === 'postgres' && dbStatus.activeDriver !== 'postgres') {
      fatalErrors.push({
        level: 'error',
        code: 'POSTGRES_CONFIG_INVALID',
        variable: 'DATABASE_URL',
        message: dbStatus.notes,
      });
    } else if (requested === 'sqlite' && postgresConfigured) {
      infos.push({
        level: 'info',
        code: 'SQLITE_ACTIVE_WITH_PG_URL',
        variable: 'CARMEN_DB_DRIVER',
        message: 'CARMEN_DB_DRIVER=sqlite aktif (default). DATABASE_URL diabaikan hingga CARMEN_DB_DRIVER=postgres diatur.',
      });
    }
    if (requested === 'postgres' && (env.PGSSL_ALLOW_INSECURE_IN_PROD || '').trim() === '1') {
      warnings.push({
        level: 'warn',
        code: 'PGSSL_INSECURE_OVERRIDE',
        variable: 'PGSSL_ALLOW_INSECURE_IN_PROD',
        message: 'PGSSL_ALLOW_INSECURE_IN_PROD=1 aktif: verifikasi sertifikat TLS PostgreSQL dilonggarkan.',
      });
    }
  } catch (err) {
    fatalErrors.push({
      level: 'error',
      code: 'DB_DRIVER_INVALID',
      variable: 'CARMEN_DB_DRIVER',
      message: err instanceof Error ? err.message : String(err),
    });
  }

  // 2. Redis (optional for single-instance; validated strictly if set)
  const redisCheck = validateRedisConfiguration(env);
  if (redisCheck.error) {
    fatalErrors.push({
      level: 'error',
      code: 'REDIS_URL_INVALID',
      variable: 'REDIS_URL',
      message: redisCheck.error,
    });
  } else if (!redisCheck.configured && profile === 'production') {
    warnings.push({
      level: 'warn',
      code: 'REDIS_SINGLE_INSTANCE_FALLBACK',
      variable: 'REDIS_URL',
      message:
        'REDIS_URL tidak diatur: rate limiting & shared-key quota menggunakan fallback in-memory (aman untuk single-instance, tetapi tidak sinkron lintas multi-instance).',
    });
  }

  // 3. Secrets & Vault (never print values; never auto-rotate)
  const encRaw = env.ENCRYPTION_SECRET?.trim() || env.CARMEN_MASTER_KEY?.trim() || '';
  const prevEncSecrets = [
    ...(env.ENCRYPTION_SECRET_PREVIOUS || '').split(','),
    ...(env.CARMEN_MASTER_KEY_PREVIOUS || '').split(','),
  ]
    .map((s) => s.trim())
    .filter(Boolean);
  const masterKeyErr =
    env === process.env
      ? getMasterKeyConfigurationError()
      : !encRaw
        ? 'ENCRYPTION_SECRET atau CARMEN_MASTER_KEY belum diatur (minimal 32 karakter acak).'
        : encRaw.length < MIN_MASTER_KEY_LENGTH
          ? 'ENCRYPTION_SECRET atau CARMEN_MASTER_KEY terlalu pendek (minimal 32 karakter).'
          : null;
  const masterKeyConfigured = masterKeyErr === null;
  const rotationConfigured = prevEncSecrets.some((s) => s.length >= MIN_MASTER_KEY_LENGTH);

  if (!masterKeyConfigured) {
    if (profile === 'production' || profile === 'self-hosted') {
      warnings.push({
        level: 'warn',
        code: 'MASTER_KEY_MISSING',
        variable: 'ENCRYPTION_SECRET',
        message: `${masterKeyErr} Penyimpanan BYOK terenkripsi di server akan mengembalikan 503 (mode Local-Only browser vault tetap dapat digunakan).`,
      });
    } else {
      infos.push({
        level: 'info',
        code: 'MASTER_KEY_DEV_FALLBACK',
        variable: 'ENCRYPTION_SECRET',
        message: 'ENCRYPTION_SECRET/CARMEN_MASTER_KEY belum diatur: gunakan mode Local-Only browser vault atau atur 32+ karakter acak untuk penyimpanan key di server.',
      });
    }
  } else if (isLikelyPlaceholderSecret(encRaw)) {
    warnings.push({
      level: 'warn',
      code: 'MASTER_KEY_WEAK_PLACEHOLDER',
      variable: 'ENCRYPTION_SECRET',
      message: 'ENCRYPTION_SECRET/CARMEN_MASTER_KEY terdeteksi menyerupai nilai contoh/entropi rendah. Gunakan hasil `openssl rand -hex 32`.',
    });
  }

  const previewSigningRaw = env.PREVIEW_TOKEN_SECRET?.trim() || env.SESSION_SECRET?.trim() || '';
  const previewSigningSecretConfigured = previewSigningRaw.length >= 16;
  if (!previewSigningSecretConfigured && (profile === 'production' || profile === 'self-hosted')) {
    warnings.push(
      previewSigningRaw.length > 0
        ? {
            level: 'warn',
            code: 'PREVIEW_SIGNING_SECRET_TOO_SHORT',
            variable: 'SESSION_SECRET',
            message: 'PREVIEW_TOKEN_SECRET/SESSION_SECRET lebih pendek dari 16 karakter; gunakan minimal 16+ karakter acak.',
          }
        : {
            level: 'warn',
            code: 'PREVIEW_SIGNING_SECRET_EPHEMERAL',
            variable: 'SESSION_SECRET',
            message: 'PREVIEW_TOKEN_SECRET/SESSION_SECRET belum diatur (min 16+ karakter acak): token pratinjau bertanda tangan menggunakan kunci acak sementara per restart.',
          }
    );
  } else if (previewSigningRaw && isLikelyPlaceholderSecret(previewSigningRaw)) {
    warnings.push({
      level: 'warn',
      code: 'SESSION_SECRET_WEAK_PLACEHOLDER',
      variable: 'SESSION_SECRET',
      message: 'SESSION_SECRET/PREVIEW_TOKEN_SECRET terdeteksi menyerupai nilai contoh/entropi rendah. Gunakan hasil `openssl rand -hex 32`.',
    });
  }

  const demoEnabled = env.CARMEN_ENABLE_DEMO === '1';
  const demoPassword = (env.CARMEN_DEMO_PASSWORD || '').trim();
  if (demoEnabled && profile === 'production') {
    warnings.push({
      level: 'warn',
      code: 'DEMO_ENABLED_IN_PROD',
      variable: 'CARMEN_ENABLE_DEMO',
      message: 'CARMEN_ENABLE_DEMO=1 aktif pada profil production. Nonaktifkan (0) kecuali memang ditujukan untuk demo publik.',
    });
  }
  if (demoEnabled && demoPassword && (demoPassword.length < 12 || isLikelyPlaceholderSecret(demoPassword))) {
    warnings.push({
      level: 'warn',
      code: 'DEMO_PASSWORD_WEAK',
      variable: 'CARMEN_DEMO_PASSWORD',
      message: 'CARMEN_DEMO_PASSWORD terlalu lemah/pendek. Gunakan kata sandi acak kuat atau kosongkan agar CARMEN membuat kata sandi acak otomatis.',
    });
  }

  // 4. Sandbox & Isolation Capabilities (verified from actual host, never assumed)
  const iso = options.isolationCapabilities ?? detectSandboxIsolation();
  const osIsolationAvailable = iso.osLevelIsolation;
  const budget = computeRuntimeResourceBudget(env);
  const offlineOnly = env.CARMEN_SANDBOX_OFFLINE_ONLY === '1';
  const allowNpmScripts = env.CARMEN_SANDBOX_ALLOW_NPM_SCRIPTS === '1';

  if (!osIsolationAvailable) {
    warnings.push({
      level: 'warn',
      code: 'SANDBOX_OS_ISOLATION_UNAVAILABLE',
      variable: 'CARMEN_SANDBOX_DRIVER',
      message:
        'Tidak terdeteksi Docker, Podman, maupun Linux user namespaces aktif di host ini. Eksekusi kode sandbox akan fail-closed sesuai kebijakan keamanan isolasi.',
    });
  }
  if (allowNpmScripts) {
    warnings.push({
      level: 'warn',
      code: 'SANDBOX_NPM_SCRIPTS_ENABLED',
      variable: 'CARMEN_SANDBOX_ALLOW_NPM_SCRIPTS',
      message: 'CARMEN_SANDBOX_ALLOW_NPM_SCRIPTS=1 aktif: lifecycle script npm (postinstall) diizinkan di dalam sandbox.',
    });
  }

  // 5. Preview & Embedded
  const embeddedOverride: 'auto' | 'enabled' | 'disabled' =
    env.CARMEN_EMBEDDED === '1' ? 'enabled' : env.CARMEN_EMBEDDED === '0' ? 'disabled' : 'auto';
  const separateOriginConfigured = Boolean((env.PREVIEW_ORIGIN || '').trim());
  if (profile === 'production' && !separateOriginConfigured) {
    infos.push({
      level: 'info',
      code: 'PREVIEW_SAME_ORIGIN',
      variable: 'PREVIEW_ORIGIN',
      message: 'PREVIEW_ORIGIN belum diatur: preview berjalan same-origin dengan CSP ketat. Untuk isolasi origin penuh di produksi publik, konfigurasikan PREVIEW_ORIGIN & PREVIEW_DOMAIN terpisah.',
    });
  }
  const rawTrustedOrigins = (env.CARMEN_TRUSTED_ORIGINS || '').trim();
  if (rawTrustedOrigins && rawTrustedOrigins.split(',').some((item) => item.trim() === '*')) {
    warnings.push({
      level: 'warn',
      code: 'CSRF_WILDCARD_ORIGIN_IGNORED',
      variable: 'CARMEN_TRUSTED_ORIGINS',
      message: 'Wildcard "*" pada CARMEN_TRUSTED_ORIGINS ditolak dan diabaikan demi perlindungan CSRF. Cantumkan origin eksplisit (https://domain.example).',
    });
  }

  // 6. Skills
  const builtinDir = env.CARMEN_BUILTIN_SKILLS_DIR?.trim()
    ? path.resolve(env.CARMEN_BUILTIN_SKILLS_DIR.trim())
    : getBuiltinSkillsRoot();
  const builtinDirExists = options.builtinSkillsDirExists ?? fs.existsSync(builtinDir);
  if (!builtinDirExists) {
    warnings.push({
      level: 'warn',
      code: 'BUILTIN_SKILLS_DIR_MISSING',
      variable: 'CARMEN_BUILTIN_SKILLS_DIR',
      message: `Direktori built-in skills tidak ditemukan (${builtinDir}). Agent Core tetap berjalan normal tanpa skills.`,
    });
  }

  // 7. Local providers
  const serverAllowlistEnabled = parseLocalProviderAllowlist(env).size > 0;
  if (serverAllowlistEnabled && profile === 'production') {
    warnings.push({
      level: 'warn',
      code: 'LOCAL_PROVIDER_ALLOWLIST_IN_PROD',
      variable: 'CARMEN_LOCAL_PROVIDER_ALLOWLIST',
      message: 'CARMEN_LOCAL_PROVIDER_ALLOWLIST aktif di production. Pastikan hanya berisi host:port tepercaya dan bukan layanan internal sensitif.',
    });
  }

  return {
    profile,
    profileSource,
    database: {
      driver: dbDriver,
      postgresConfigured,
      directUrlConfigured,
      pgBouncerEnabled,
      sslMode,
    },
    redis: {
      mode: redisCheck.configured ? 'redis' : 'memory-single-instance',
      configured: redisCheck.configured,
      tls: redisCheck.tls,
    },
    secrets: {
      masterKeyConfigured,
      rotationConfigured,
      previewSigningSecretConfigured,
      demoEnabled,
      demoCustomPasswordSet: Boolean(demoPassword),
    },
    sandbox: {
      preferredDriver: iso.driver,
      dockerAvailable: iso.dockerAvailable,
      podmanAvailable: iso.podmanAvailable,
      linuxNamespaceAvailable: iso.linuxNamespacesAvailable,
      osIsolationAvailable,
      offlineOnly,
      allowNpmScripts,
      maxConcurrentSandboxes: budget.maxConcurrentSandboxes,
      maxConcurrentAgentSessions: budget.maxConcurrentAgentSessions,
    },
    preview: {
      embeddedOverride,
      separateOriginConfigured,
      domain: (env.CARMEN_DOMAIN || 'localhost').trim() || 'localhost',
    },
    skills: {
      builtinDir,
      builtinDirExists,
      remoteRegistryConfigured: Boolean((env.CARMEN_SKILL_REGISTRY_URL || '').trim()),
    },
    localProviders: {
      serverAllowlistEnabled,
    },
    fatalErrors,
    warnings,
    infos,
  };
}

/**
 * Formats a concise, strictly secret-free startup configuration report for server logs.
 */
export function formatEnvironmentStartupReport(summary: EnvironmentConfigSummary): string {
  const lines = [
    `[CARMEN] Profile=${summary.profile} (${summary.profileSource}) | DB=${summary.database.driver} | Redis=${summary.redis.mode} | Sandbox=${summary.sandbox.preferredDriver} (maxSandboxes=${summary.sandbox.maxConcurrentSandboxes}, maxAgents=${summary.sandbox.maxConcurrentAgentSessions}) | Vault=${summary.secrets.masterKeyConfigured ? (summary.secrets.rotationConfigured ? 'configured+rotation' : 'configured') : 'local-only-fallback'} | BuiltinSkills=${summary.skills.builtinDirExists ? 'ok' : 'missing'}`,
  ];
  for (const err of summary.fatalErrors) {
    lines.push(`[CARMEN] FATAL [${err.code}]: ${err.message}`);
  }
  for (const warn of summary.warnings) {
    lines.push(`[CARMEN] WARNING [${warn.code}]: ${warn.message}`);
  }
  return lines.join('\n');
}
