import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const CONTAINER_NAME = process.env.CARMEN_TEST_PG_CONTAINER || 'carmen-test-postgres';
const IMAGE = process.env.CARMEN_TEST_PG_IMAGE || 'postgres:16-alpine';
const PG_USER = process.env.CARMEN_TEST_PG_USER || 'carmen';
const PG_PASSWORD = process.env.CARMEN_TEST_PG_PASSWORD || 'carmen';
const PG_DB = process.env.CARMEN_TEST_PG_DB || 'postgres';
const PG_PORT = Number(process.env.CARMEN_TEST_PG_PORT || 5432);
const ENV_FILE = path.resolve(process.cwd(), '.env.test.local');

function buildTestUrl(): string {
  const user = encodeURIComponent(PG_USER);
  const pass = encodeURIComponent(PG_PASSWORD);
  const db = encodeURIComponent(PG_DB);
  return `postgresql://${user}:${pass}@127.0.0.1:${PG_PORT}/${db}`;
}

function runDocker(args: string[], allowFail = false): { ok: boolean; stdout: string; stderr: string } {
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
    if (!allowFail) {
      throw new Error(`docker ${args.join(' ')} gagal: ${stderr}`, { cause: err });
    }
    return { ok: false, stdout, stderr };
  }
}

function assertDockerAvailable(): void {
  const check = runDocker(['info', '--format', '{{.ServerVersion}}'], true);
  if (!check.ok) {
    throw new Error(
      `Docker daemon tidak tersedia (${check.stderr}). Pastikan Docker berjalan sebelum menjalankan npm run db:test:up.`
    );
  }
}

async function waitForPostgres(connectionString: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'timeout';

  while (Date.now() < deadline) {
    const client = new pg.Client({
      connectionString,
      connectionTimeoutMillis: 1500,
    });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      await client.end().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }

  throw new Error(`PostgreSQL test container belum siap dalam ${timeoutMs}ms: ${lastError}`);
}

async function startTestDb(): Promise<void> {
  if (!Number.isInteger(PG_PORT) || PG_PORT < 1 || PG_PORT > 65535) {
    throw new Error(`Port PostgreSQL tidak valid: ${PG_PORT}`);
  }
  assertDockerAvailable();

  const inspect = runDocker(['inspect', '-f', '{{.State.Running}}', CONTAINER_NAME], true);
  if (inspect.ok) {
    if (inspect.stdout !== 'true') {
      runDocker(['start', CONTAINER_NAME]);
    }
  } else {
    const runRes = runDocker(
      [
        'run',
        '-d',
        '--name',
        CONTAINER_NAME,
        '-p',
        `127.0.0.1:${PG_PORT}:5432`,
        '-e',
        `POSTGRES_USER=${PG_USER}`,
        '-e',
        `POSTGRES_PASSWORD=${PG_PASSWORD}`,
        '-e',
        `POSTGRES_DB=${PG_DB}`,
        IMAGE,
      ],
      true
    );
    if (!runRes.ok) {
      if (/port is already allocated|address already in use|bind.*failed/i.test(runRes.stderr)) {
        throw new Error(
          `Port host ${PG_PORT} sudah digunakan layanan lain sehingga container test ${CONTAINER_NAME} tidak dapat dijalankan. ` +
            `Gunakan port kosong tanpa mengganggu database utama, contoh: CARMEN_TEST_PG_PORT=55432 npm run db:test:up\nDetail: ${runRes.stderr}`
        );
      }
      if (/pull rate limit|toomanyrequests/i.test(runRes.stderr)) {
        throw new Error(
          `Gagal menarik image "${IMAGE}" karena batas rate limit registry Docker Hub. ` +
            `Login ke Docker Hub atau gunakan mirror via CARMEN_TEST_PG_IMAGE (contoh: public.ecr.aws/docker/library/postgres:16-alpine).\nDetail: ${runRes.stderr}`
        );
      }
      throw new Error(`Gagal menjalankan container ${CONTAINER_NAME}: ${runRes.stderr}`);
    }
  }

  const testUrl = buildTestUrl();
  await waitForPostgres(testUrl);

  const envBody = [
    '# Generated automatically by npm run db:test:up (gitignored)',
    `TEST_POSTGRES_URL=${testUrl}`,
    'PGSSLMODE=disable',
    '',
  ].join('\n');
  fs.writeFileSync(ENV_FILE, envBody, { encoding: 'utf8', mode: 0o600 });

  console.log(`PostgreSQL test server siap (container: ${CONTAINER_NAME}, image: ${IMAGE}).`);
  console.log(`TEST_POSTGRES_URL=${testUrl}`);
  console.log(`Konfigurasi otomatis tersimpan di ${path.basename(ENV_FILE)}; Anda bisa langsung menjalankan: npm test`);
}

function stopTestDb(): void {
  const inspect = runDocker(['inspect', '-f', '{{.Id}}', CONTAINER_NAME], true);
  if (inspect.ok) {
    runDocker(['rm', '-f', CONTAINER_NAME]);
    console.log(`Container PostgreSQL test dihapus: ${CONTAINER_NAME}`);
  } else {
    console.log(`Container PostgreSQL test tidak ditemukan: ${CONTAINER_NAME}`);
  }

  if (fs.existsSync(ENV_FILE)) {
    fs.unlinkSync(ENV_FILE);
    console.log(`File sementara dihapus: ${path.basename(ENV_FILE)}`);
  }
}

const cmd = (process.argv[2] || '').trim().toLowerCase();
if (cmd === 'up') {
  startTestDb().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (cmd === 'down') {
  try {
    stopTestDb();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
} else {
  console.error('Penggunaan: tsx scripts/test-db.ts <up|down>');
  process.exit(1);
}
