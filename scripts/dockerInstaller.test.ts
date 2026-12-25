import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setupPostgresTestEnv } from '../server/testing/postgresTestEnv';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

test('Dockerfile and package.json ensure production runtime tsx binary, migration runner, Chromium fonts, and non-root execution', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.ok(pkg.dependencies?.tsx, 'tsx must be in production dependencies for Dockerfile --omit=dev runner');

  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /fonts-liberation/);
  assert.match(dockerfile, /iproute2/);
  assert.match(dockerfile, /test -x \/app\/node_modules\/\.bin\/tsx/);
  assert.match(dockerfile, /test -f \/app\/server\/db\/runMigrations\.ts/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /CMD \["\.\/node_modules\/\.bin\/tsx", "server\.ts"\]/);
});

test('docker-compose.yml enforces network isolation, non-root services, Chromium shm_size, host-gateway, and validates with docker compose config', () => {
  const composeText = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(composeText, /carmen_internal:\s*\n\s*driver: bridge\s*\n\s*internal: true/);
  assert.match(composeText, /shm_size:\s*"512m"/);
  assert.match(composeText, /host\.docker\.internal:host-gateway/);
  assert.match(composeText, /init:\s*true/);
  assert.match(composeText, /seccomp=\.\/docker\/seccomp-unshare\.json/);
  assert.match(composeText, /profiles:\s*\["redis"\]\s*\n\s*user:\s*redis/);
  assert.match(composeText, /profiles:\s*\["pgbouncer"\]/);
  assert.match(composeText, /IGNORE_STARTUP_PARAMETERS:\s*extra_float_digits,statement_timeout/);
  assert.match(composeText, /profiles:\s*\["remote-runner"\]/);
  assert.match(composeText, /Authorization:'Bearer '\+t/);
  assert.match(composeText, /CARMEN_HTTP_PORT:-80/);

  // app service must not forcibly override external DB PGSSLMODE to disable
  const appBlock = composeText.split(/\n {2}app:/)[1].split(/\n {2}remote-runner:/)[0];
  assert.doesNotMatch(appBlock, /PGSSLMODE:\s*\$\{PGSSLMODE:-disable\}/, 'app must not force PGSSLMODE:-disable for external DBs');
  assert.doesNotMatch(appBlock, /PGSSL_ALLOW_INSECURE_IN_PROD:\s*\$\{PGSSL_ALLOW_INSECURE_IN_PROD:-1\}/, 'app must not force insecure PGSSL in prod');

  // Ensure Caddyfile does not clobber X-Forwarded-Host port via {host}
  const caddyfile = fs.readFileSync(path.join(REPO_ROOT, 'Caddyfile'), 'utf8');
  assert.doesNotMatch(caddyfile, /header_up\s+X-Forwarded-Host\s+\{host\}/, 'Caddyfile must not strip external port via {host}');

  // Ensure postgres and redis never publish host ports
  const postgresBlock = composeText.split(/\n {2}pgbouncer:/)[0];
  assert.doesNotMatch(postgresBlock, /\n\s+ports:/, 'postgres must not publish host ports');
  const redisBlock = composeText.split(/\n {2}redis:/)[1].split(/\n {2}app:/)[0];
  assert.doesNotMatch(redisBlock, /\n\s+ports:/, 'redis must not publish host ports');

  // Validate syntax via docker compose config when docker is installed
  const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
  if (probe.status === 0) {
    const check = spawnSync('docker', ['compose', 'config', '--quiet'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        POSTGRES_PASSWORD: 'test_pg_password_0123456789abcdef',
        ENCRYPTION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        SESSION_SECRET: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      },
    });
    assert.equal(check.status, 0, `docker compose config failed: ${check.stderr}`);
  }
});

test('buildPgPoolConfig omits statement_timeout startup parameter for PgBouncer pooled connections while preserving it for direct URLs', async () => {
  const { buildPgPoolConfig } = await import('../server/db/client');
  const { parsePostgresConfig } = await import('../server/db/postgres');
  const cfg = parsePostgresConfig({
    DATABASE_URL: 'postgresql://carmen:secret@pgbouncer:6432/carmen?pgbouncer=true',
    DIRECT_URL: 'postgresql://carmen:secret@postgres:5432/carmen',
    PGSSLMODE: 'disable',
  });
  assert.ok(cfg, 'parsePostgresConfig should return a valid PostgresPoolConfig');
  assert.equal(cfg.pgBouncer, true);
  const pooled = buildPgPoolConfig(cfg);
  assert.equal('statement_timeout' in pooled, false, 'PgBouncer pooled config must omit statement_timeout startup parameter');
  const direct = buildPgPoolConfig(cfg, { useDirectUrl: true });
  assert.equal(direct.statement_timeout, cfg.statementTimeoutMs, 'Direct connection config should keep statement_timeout');
});

test('carmen.sh and install.sh pass bash syntax validation and print help cleanly', () => {
  const carmenSh = path.join(REPO_ROOT, 'carmen.sh');
  const installSh = path.join(REPO_ROOT, 'install.sh');

  assert.equal(spawnSync('bash', ['-n', carmenSh], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('bash', ['-n', installSh], { encoding: 'utf8' }).status, 0);

  const helpRes = spawnSync('bash', [carmenSh, '--help'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  for (const cmd of ['install', 'start', 'stop', 'restart', 'update', 'status', 'logs', 'backup', 'restore', 'uninstall']) {
    assert.match(helpRes.stdout, new RegExp(`\\b${cmd}\\b`), `help output missing command '${cmd}'`);
  }
});

test('carmen.sh env preparation is idempotent, sets 0600 permissions, preserves user keys, rejects placeholders, and never prints secrets', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-installer-unit-'));
  const envPath = path.join(tmpDir, 'test.env');
  const carmenSh = path.join(REPO_ROOT, 'carmen.sh');

  try {
    // Source helper functions from carmen.sh without invoking main dispatch
    const driverScript = `
      set -euo pipefail
      source <(sed '/^# ── Argument parsing/,$d' "${carmenSh}")
      ENV_FILE="${envPath}"
      SCRIPT_DIR="${REPO_ROOT}"
      WITH_REDIS=0
      WITH_PGBOUNCER=0
      WITH_REMOTE_RUNNER=0
      CUSTOM_DOMAIN=""
      CUSTOM_HTTP_PORT="19080"
      CUSTOM_HTTPS_PORT="19443"
      CUSTOM_PREVIEW_PORT="19444"
      eval "$(sed -n '/^# ── Secret & \\.env Helpers/,/^# ── Health Wait Helpers/p' "${carmenSh}" | sed '$d')"
      prepare_env_file
      validate_env_file
    `;
    const first = spawnSync('bash', ['-c', driverScript], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(first.status, 0, `first prepare_env_file failed: ${first.stderr}\n${first.stdout}`);

    assert.ok(fs.existsSync(envPath), '.env file must be created');
    const mode = fs.statSync(envPath).mode & 0o777;
    assert.equal(mode, 0o600, `expected .env mode 0600, got ${mode.toString(8)}`);

    const content1 = fs.readFileSync(envPath, 'utf8');
    const getVal = (k: string) => {
      const m = content1.match(new RegExp(`^${k}=(.*)$`, 'm'));
      return m ? m[1].trim() : '';
    };
    const pgPass = getVal('POSTGRES_PASSWORD');
    const encSecret = getVal('ENCRYPTION_SECRET');
    const sessSecret = getVal('SESSION_SECRET');
    const prevSecret = getVal('PREVIEW_TOKEN_SECRET');

    assert.ok(pgPass.length >= 32, 'POSTGRES_PASSWORD should be strong random hex');
    assert.ok(encSecret.length >= 64, 'ENCRYPTION_SECRET should be 64 hex chars');
    assert.ok(sessSecret.length >= 64, 'SESSION_SECRET should be 64 hex chars');
    assert.ok(prevSecret.length >= 64, 'PREVIEW_TOKEN_SECRET should be 64 hex chars');
    assert.equal(getVal('APP_URL'), 'http://localhost:19080');
    assert.equal(getVal('CARMEN_DB_DRIVER'), 'postgres');
    assert.ok(getVal('DATABASE_URL').startsWith('postgresql://carmen:'));

    // Secrets must NEVER appear in stdout or stderr
    const combinedOutput = `${first.stdout}\n${first.stderr}`;
    assert.ok(!combinedOutput.includes(pgPass), 'POSTGRES_PASSWORD leaked to output');
    assert.ok(!combinedOutput.includes(encSecret), 'ENCRYPTION_SECRET leaked to output');
    assert.ok(!combinedOutput.includes(sessSecret), 'SESSION_SECRET leaked to output');

    // Add a custom user provider key and re-run prepare_env_file: verify full idempotency & preservation
    fs.writeFileSync(
      envPath,
      content1.replace(/^OPENAI_API_KEY=$/m, 'OPENAI_API_KEY=sk-user-preserved-custom-value'),
      { mode: 0o600 }
    );
    const second = spawnSync('bash', ['-c', driverScript], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(second.status, 0, `second prepare_env_file failed: ${second.stderr}`);
    const content2 = fs.readFileSync(envPath, 'utf8');
    assert.match(content2, /^OPENAI_API_KEY=sk-user-preserved-custom-value$/m, 'user API key must be preserved');
    assert.ok(content2.includes(`ENCRYPTION_SECRET=${encSecret}`), 'ENCRYPTION_SECRET must not rotate on reinstall');
    assert.ok(content2.includes(`SESSION_SECRET=${sessSecret}`), 'SESSION_SECRET must not rotate on reinstall');
    assert.ok(content2.includes(`POSTGRES_PASSWORD=${pgPass}`), 'POSTGRES_PASSWORD must not rotate on reinstall');

    // Placeholder secret must fail validation
    fs.writeFileSync(
      envPath,
      content2.replace(`ENCRYPTION_SECRET=${encSecret}`, 'ENCRYPTION_SECRET=change-me-in-production-please-123456'),
      { mode: 0o600 }
    );
    const bad = spawnSync('bash', ['-c', driverScript], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.notEqual(bad.status, 0, 'placeholder ENCRYPTION_SECRET must fail validation');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('carmen.sh refuses destructive restore and uninstall --purge-data without explicit confirmation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-guard-unit-'));
  const fakeBin = path.join(tmpDir, 'bin');
  const fakeDocker = path.join(fakeBin, 'docker');
  const envPath = path.join(tmpDir, 'test.env');
  const fakeBkp = path.join(tmpDir, 'bkp');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(
    fakeDocker,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'case "${1:-}" in',
      '  info) exit 0 ;;',
      '  --version) echo "Docker version 27.0.0-mock, build mock"; exit 0 ;;',
      '  compose)',
      '    if [ "${2:-}" = "version" ]; then',
      '      echo "Docker Compose version v2.29.0-mock"',
      '      exit 0',
      '    fi',
      '    echo "MOCK_DOCKER_UNEXPECTED_CALL: $*" >&2',
      '    exit 99',
      '    ;;',
      '  *)',
      '    echo "MOCK_DOCKER_UNEXPECTED_CALL: $*" >&2',
      '    exit 99',
      '    ;;',
      'esac',
    ].join('\n') + '\n',
    { mode: 0o755 }
  );
  const testEnv = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH || ''}`,
  };
  fs.mkdirSync(fakeBkp, { recursive: true });
  fs.writeFileSync(path.join(fakeBkp, 'postgres.dump'), 'stub');
  fs.writeFileSync(path.join(fakeBkp, 'carmen_data.tar.gz'), 'stub');
  fs.writeFileSync(
    envPath,
    [
      'CARMEN_DB_DRIVER=postgres',
      'POSTGRES_USER=carmen',
      'POSTGRES_DB=carmen',
      'POSTGRES_PASSWORD=a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
      'DATABASE_URL=postgresql://carmen:a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6@postgres:5432/carmen',
      'ENCRYPTION_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      'SESSION_SECRET=fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    ].join('\n') + '\n',
    { mode: 0o600 }
  );

  try {
    const restoreRes = spawnSync(
      'bash',
      [path.join(REPO_ROOT, 'carmen.sh'), 'restore', fakeBkp, '--env-file', envPath],
      { cwd: REPO_ROOT, encoding: 'utf8', env: testEnv }
    );
    const restoreCombined = `${restoreRes.stdout}\n${restoreRes.stderr}`;
    assert.notEqual(restoreRes.status, 0, 'restore without --confirm must fail');
    assert.notEqual(restoreRes.status, 99, 'restore without --confirm must not invoke destructive docker commands');
    assert.ok(!restoreCombined.includes('MOCK_DOCKER_UNEXPECTED_CALL'), restoreCombined);
    assert.match(restoreCombined, /--confirm/);

    const purgeRes = spawnSync(
      'bash',
      [path.join(REPO_ROOT, 'carmen.sh'), 'uninstall', '--purge-data', '--env-file', envPath],
      { cwd: REPO_ROOT, encoding: 'utf8', input: '', env: testEnv }
    );
    const purgeCombined = `${purgeRes.stdout}\n${purgeRes.stderr}`;
    assert.notEqual(purgeRes.status, 0, 'non-interactive uninstall --purge-data without --confirm-purge-data must fail');
    assert.notEqual(purgeRes.status, 99, 'uninstall --purge-data without confirmation must not invoke destructive docker commands');
    assert.ok(!purgeCombined.includes('MOCK_DOCKER_UNEXPECTED_CALL'), purgeCombined);
    assert.match(purgeCombined, /--confirm-purge-data/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows PowerShell installer scripts (install.ps1, carmen.ps1) implement full command parity and security controls', () => {
  const installPs1 = fs.readFileSync(path.join(REPO_ROOT, 'install.ps1'), 'utf8');
  const carmenPs1 = fs.readFileSync(path.join(REPO_ROOT, 'carmen.ps1'), 'utf8');

  assert.match(installPs1, /carmen\.ps1"\)\s+install/);
  for (const cmd of ['install', 'start', 'stop', 'restart', 'update', 'status', 'logs', 'backup', 'restore', 'uninstall']) {
    assert.match(carmenPs1, new RegExp(`"${cmd}"`), `carmen.ps1 missing command '${cmd}'`);
  }
  assert.match(carmenPs1, /RandomNumberGenerator\]::Create\(\)/, 'carmen.ps1 must use CSPRNG for secret generation');
  assert.match(carmenPs1, /UTF8Encoding\(\$false\)/, 'carmen.ps1 must write UTF-8 without BOM for Docker Compose .env compatibility');
  assert.match(carmenPs1, /icacls\.exe/, 'carmen.ps1 must harden .env and backup ACLs on Windows');
  assert.match(carmenPs1, /docker cp/, 'carmen.ps1 must use binary-safe docker cp for pg_dump/pg_restore');
  assert.match(carmenPs1, /SHA256/, 'carmen.ps1 must verify SHA-256 backup checksums');
  assert.match(carmenPs1, /ConfirmPurgeData/, 'carmen.ps1 must protect persistent volumes during uninstall');
});

test('server/db/runMigrations.ts bootstraps and migrates PostgreSQL idempotently', async () => {
  const pgEnv = await setupPostgresTestEnv('carmen_run_migrations_cli');
  try {
    const env = {
      ...process.env,
      DATABASE_URL: pgEnv.databaseUrl,
      DIRECT_URL: '',
      PGSSLMODE: 'disable',
    };
    const tsxBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const scriptPath = path.join(REPO_ROOT, 'server', 'db', 'runMigrations.ts');

    const run1 = execFileSync(tsxBin, [scriptPath], { cwd: REPO_ROOT, env, encoding: 'utf8' });
    assert.match(run1, /PostgreSQL schema and migrations ready/);

    const run2 = execFileSync(tsxBin, [scriptPath], { cwd: REPO_ROOT, env, encoding: 'utf8' });
    assert.match(run2, /\(0 applied,/);
  } finally {
    await pgEnv.drop();
  }
});
