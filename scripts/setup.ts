import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';
import { PostgresAsyncDbClient } from '../server/db/client';
import { parsePostgresConfig } from '../server/db/postgres';
import { bootstrapPostgresDatabase } from '../server/db/postgresMigrations';

const DEV_PG_CONTAINER = process.env.CARMEN_DEV_PG_CONTAINER || 'carmen-postgres';
const DEV_PG_IMAGE = 'postgres:16-alpine';

export interface EnsureEnvResult {
  created: boolean;
  envPath: string;
  envVars: Record<string, string>;
}

export interface SetupOptions {
  cwd?: string;
  startDocker?: boolean;
  initSchema?: boolean;
  log?: (line: string) => void;
}

export interface SetupResult {
  envCreated: boolean;
  envPath: string;
  postgresStarted: boolean;
  postgresReachable: boolean;
  schemaInitialized: boolean;
  appliedMigrations: number;
  alreadyAppliedMigrations: number;
  appUrl: string;
}

function setEnvKey(template: string, key: string, value: string): string {
  const re = new RegExp(`^(${key}=).*$`, 'm');
  if (re.test(template)) {
    return template.replace(re, `$1${value}`);
  }
  return `${template.trimEnd()}\n${key}=${value}\n`;
}

export function ensureEnvFile(options: { cwd?: string; pgPort?: number; port?: number } = {}): EnsureEnvResult {
  const cwd = path.resolve(options.cwd || process.cwd());
  const envPath = path.join(cwd, '.env');

  if (fs.existsSync(envPath)) {
    const existing = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
    return { created: false, envPath, envVars: existing };
  }

  const templatePath = path.join(cwd, '.env.example');
  if (!fs.existsSync(templatePath)) {
    throw new Error(`Template .env.example tidak ditemukan di ${cwd}.`);
  }

  const pgPort = options.pgPort ?? 5432;
  const pgUser = 'carmen';
  const pgDb = 'carmen';
  const pgPassword = crypto.randomBytes(18).toString('hex');
  const encryptionSecret = crypto.randomBytes(32).toString('hex');
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const databaseUrl = `postgresql://${encodeURIComponent(pgUser)}:${encodeURIComponent(pgPassword)}@127.0.0.1:${pgPort}/${encodeURIComponent(pgDb)}`;

  let body = fs.readFileSync(templatePath, 'utf8');
  body = setEnvKey(body, 'ENCRYPTION_SECRET', encryptionSecret);
  body = setEnvKey(body, 'SESSION_SECRET', sessionSecret);
  body = setEnvKey(body, 'CARMEN_DB_DRIVER', 'postgres');
  body = setEnvKey(body, 'POSTGRES_DB', pgDb);
  body = setEnvKey(body, 'POSTGRES_USER', pgUser);
  body = setEnvKey(body, 'POSTGRES_PASSWORD', pgPassword);
  body = setEnvKey(body, 'DATABASE_URL', databaseUrl);
  body = setEnvKey(body, 'PGSSLMODE', 'disable');
  if (options.port) {
    body = setEnvKey(body, 'PORT', String(options.port));
  }

  fs.writeFileSync(envPath, body, { encoding: 'utf8', mode: 0o600 });
  return {
    created: true,
    envPath,
    envVars: dotenv.parse(body),
  };
}

function runDocker(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('docker', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const stdout = typeof e.stdout === 'string' ? e.stdout.trim() : e.stdout?.toString('utf8').trim() || '';
    const stderr =
      typeof e.stderr === 'string'
        ? e.stderr.trim()
        : e.stderr?.toString('utf8').trim() || e.message || 'docker command failed';
    return { ok: false, stdout, stderr };
  }
}

async function canConnectPostgres(connectionString: string, sslDisabled: boolean): Promise<boolean> {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 1500,
    ssl: sslDisabled ? false : undefined,
  });
  try {
    await client.connect();
    await client.query('SELECT 1');
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => {});
    return false;
  }
}

async function waitForPostgres(connectionString: string, sslDisabled: boolean, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await canConnectPostgres(connectionString, sslDisabled)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

function parseLocalPostgresTarget(databaseUrl: string): {
  isLocal: boolean;
  port: number;
  user: string;
  password: string;
  database: string;
} | null {
  try {
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const port = parsed.port ? Number(parsed.port) : 5432;
    const user = decodeURIComponent(parsed.username || 'carmen');
    const password = decodeURIComponent(parsed.password || '');
    const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, '') || 'carmen');
    return { isLocal, port, user, password, database };
  } catch {
    return null;
  }
}

async function tryStartLocalDockerPostgres(
  databaseUrl: string,
  envVars: Record<string, string>,
  sslDisabled: boolean,
  log: (line: string) => void
): Promise<boolean> {
  const target = parseLocalPostgresTarget(databaseUrl);
  if (!target || !target.isLocal) {
    return false;
  }

  const dockerCheck = runDocker(['info', '--format', '{{.ServerVersion}}']);
  if (!dockerCheck.ok) {
    log('Docker daemon tidak terdeteksi; melewati start otomatis PostgreSQL.');
    return false;
  }

  const inspect = runDocker(['inspect', '-f', '{{.State.Running}}', DEV_PG_CONTAINER]);
  if (inspect.ok) {
    if (inspect.stdout !== 'true') {
      const started = runDocker(['start', DEV_PG_CONTAINER]);
      if (!started.ok) {
        log(`Gagal menjalankan container ${DEV_PG_CONTAINER}: ${started.stderr}`);
        return false;
      }
      log(`Container PostgreSQL ${DEV_PG_CONTAINER} dinyalakan.`);
    }
  } else {
    const password = target.password || envVars.POSTGRES_PASSWORD || '';
    if (!password) {
      log('POSTGRES_PASSWORD kosong; tidak dapat membuat container PostgreSQL baru.');
      return false;
    }
    const created = runDocker([
      'run',
      '-d',
      '--name',
      DEV_PG_CONTAINER,
      '-p',
      `127.0.0.1:${target.port}:5432`,
      '-e',
      `POSTGRES_USER=${target.user}`,
      '-e',
      `POSTGRES_PASSWORD=${password}`,
      '-e',
      `POSTGRES_DB=${target.database}`,
      DEV_PG_IMAGE,
    ]);
    if (!created.ok) {
      log(`Gagal membuat container PostgreSQL (${DEV_PG_CONTAINER}): ${created.stderr}`);
      return false;
    }
    log(`Container PostgreSQL ${DEV_PG_CONTAINER} (${DEV_PG_IMAGE}) dibuat pada port ${target.port}.`);
  }

  return await waitForPostgres(databaseUrl, sslDisabled);
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const cwd = path.resolve(options.cwd || process.cwd());
  const log = options.log ?? ((line: string) => console.log(line));
  const shouldStartDocker = options.startDocker ?? true;
  const shouldInitSchema = options.initSchema ?? true;

  const envResult = ensureEnvFile({ cwd });
  const mergedEnv: NodeJS.ProcessEnv = {
    ...envResult.envVars,
    ...process.env,
    DATABASE_URL: envResult.envVars.DATABASE_URL || process.env.DATABASE_URL || '',
    PGSSLMODE: envResult.envVars.PGSSLMODE || process.env.PGSSLMODE || 'disable',
  };

  if (envResult.created) {
    log('File .env dibuat dari .env.example dengan secret acak baru (nilai secret tidak ditampilkan).');
  } else {
    log('File .env sudah ada; konfigurasi eksisting dipertahankan tanpa ditimpa.');
  }

  const port = Number(envResult.envVars.PORT || process.env.PORT || 3000);
  const appUrl = `http://localhost:${Number.isFinite(port) && port > 0 ? port : 3000}`;
  const databaseUrl = (mergedEnv.DATABASE_URL || '').trim();
  const sslDisabled = (mergedEnv.PGSSLMODE || '').trim().toLowerCase() === 'disable';

  let postgresStarted = false;
  let postgresReachable = false;
  let schemaInitialized = false;
  let appliedMigrations = 0;
  let alreadyAppliedMigrations = 0;

  if (shouldStartDocker || shouldInitSchema) {
    if (!databaseUrl) {
      throw new Error('DATABASE_URL kosong pada .env. Isi DATABASE_URL PostgreSQL sebelum menjalankan setup.');
    }

    postgresReachable = await canConnectPostgres(databaseUrl, sslDisabled);
    if (!postgresReachable && shouldStartDocker) {
      postgresStarted = await tryStartLocalDockerPostgres(databaseUrl, envResult.envVars, sslDisabled, log);
      postgresReachable = postgresStarted || (await canConnectPostgres(databaseUrl, sslDisabled));
    }

    if (shouldInitSchema) {
      if (!postgresReachable) {
        throw new Error(
          'PostgreSQL belum dapat dijangkau. Nyalakan PostgreSQL (atau Docker daemon) lalu jalankan ulang npm run setup.'
        );
      }

      const pgCfg = parsePostgresConfig(mergedEnv);
      if (!pgCfg) {
        throw new Error('Konfigurasi DATABASE_URL pada .env tidak valid untuk PostgreSQL.');
      }
      const client = new PostgresAsyncDbClient(pgCfg);
      try {
        const result = await bootstrapPostgresDatabase(client);
        schemaInitialized = true;
        appliedMigrations = result.applied.length;
        alreadyAppliedMigrations = result.alreadyApplied.length;
        log(
          `Skema PostgreSQL siap (${result.applied.length} migrasi baru, ${result.alreadyApplied.length} sudah terpasang).`
        );
      } finally {
        await client.close().catch(() => {});
      }
    }
  }

  log(`Setup selesai. Jalankan "npm run dev" lalu buka: ${appUrl}`);

  return {
    envCreated: envResult.created,
    envPath: envResult.envPath,
    postgresStarted,
    postgresReachable,
    schemaInitialized,
    appliedMigrations,
    alreadyAppliedMigrations,
    appUrl,
  };
}

const isDirectEntry =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  runSetup().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
