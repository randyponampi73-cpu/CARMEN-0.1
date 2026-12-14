import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import dotenv from 'dotenv';
import { ensureEnvFile, runSetup } from './setup';

test('Setup generates .env from .env.example with random secrets, is idempotent, and never prints secrets', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-setup-test-'));
  try {
    const templateSrc = path.resolve(process.cwd(), '.env.example');
    fs.copyFileSync(templateSrc, path.join(tmpDir, '.env.example'));

    const logs: string[] = [];
    const first = await runSetup({
      cwd: tmpDir,
      startDocker: false,
      initSchema: false,
      log: (line) => logs.push(line),
    });

    assert.equal(first.envCreated, true);
    assert.equal(first.appUrl, 'http://localhost:3000');

    const envPath = path.join(tmpDir, '.env');
    assert.equal(fs.existsSync(envPath), true);
    const parsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'));

    assert.ok(parsed.ENCRYPTION_SECRET && parsed.ENCRYPTION_SECRET.length >= 64, 'ENCRYPTION_SECRET must be >= 64 hex chars');
    assert.ok(parsed.SESSION_SECRET && parsed.SESSION_SECRET.length >= 64, 'SESSION_SECRET must be >= 64 hex chars');
    assert.ok(parsed.POSTGRES_PASSWORD && parsed.POSTGRES_PASSWORD.length >= 32, 'POSTGRES_PASSWORD must be strong random');
    assert.notEqual(parsed.ENCRYPTION_SECRET, parsed.SESSION_SECRET, 'Vault and session secrets must be distinct');
    assert.equal(parsed.CARMEN_MASTER_KEY || '', '', 'Legacy alias CARMEN_MASTER_KEY should stay empty when ENCRYPTION_SECRET is set');
    assert.equal(parsed.PGSSLMODE, 'disable');
    assert.ok(parsed.DATABASE_URL.startsWith('postgresql://carmen:'), 'DATABASE_URL must be configured for local PostgreSQL');
    assert.ok(parsed.DATABASE_URL.includes(parsed.POSTGRES_PASSWORD), 'DATABASE_URL must use generated POSTGRES_PASSWORD');

    const combinedOutput = logs.join('\n');
    assert.equal(combinedOutput.includes(parsed.ENCRYPTION_SECRET), false, 'Output must never leak ENCRYPTION_SECRET');
    assert.equal(combinedOutput.includes(parsed.SESSION_SECRET), false, 'Output must never leak SESSION_SECRET');
    assert.equal(combinedOutput.includes(parsed.POSTGRES_PASSWORD), false, 'Output must never leak POSTGRES_PASSWORD');
    assert.ok(combinedOutput.includes('http://localhost:3000'), 'Output must print app URL');

    // Second run must be idempotent and never overwrite existing .env
    const sentinel = '# custom-user-comment-preserved\n';
    fs.appendFileSync(envPath, sentinel, 'utf8');
    const beforeContent = fs.readFileSync(envPath, 'utf8');

    const secondLogs: string[] = [];
    const second = ensureEnvFile({ cwd: tmpDir });
    const secondRun = await runSetup({
      cwd: tmpDir,
      startDocker: false,
      initSchema: false,
      log: (line) => secondLogs.push(line),
    });

    assert.equal(second.created, false);
    assert.equal(secondRun.envCreated, false);
    assert.equal(fs.readFileSync(envPath, 'utf8'), beforeContent, 'Existing .env must never be overwritten');
    assert.equal(secondLogs.join('\n').includes(parsed.ENCRYPTION_SECRET), false);
    assert.equal(secondLogs.join('\n').includes(parsed.POSTGRES_PASSWORD), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Setup initializes PostgreSQL schema idempotently against an existing .env without printing secrets', async () => {
  const { setupPostgresTestEnv } = await import('../server/testing/postgresTestEnv');
  const pgEnv = await setupPostgresTestEnv('setup_script');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-setup-pg-'));
  try {
    const secretVal = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    fs.writeFileSync(
      path.join(tmpDir, '.env'),
      [
        `DATABASE_URL=${pgEnv.databaseUrl}`,
        'PGSSLMODE=disable',
        `ENCRYPTION_SECRET=${secretVal}`,
        `SESSION_SECRET=${secretVal}`,
        'PORT=3123',
        '',
      ].join('\n'),
      'utf8'
    );

    const logs1: string[] = [];
    const run1 = await runSetup({
      cwd: tmpDir,
      startDocker: false,
      initSchema: true,
      log: (line) => logs1.push(line),
    });
    assert.equal(run1.envCreated, false);
    assert.equal(run1.postgresReachable, true);
    assert.equal(run1.schemaInitialized, true);
    assert.ok(
      run1.appliedMigrations + run1.alreadyAppliedMigrations > 0,
      'Setup must verify or apply PostgreSQL migrations'
    );
    assert.equal(run1.appUrl, 'http://localhost:3123');
    assert.equal(logs1.join('\n').includes(secretVal), false);

    // Second run on the same database should skip already-applied migrations cleanly
    const run2 = await runSetup({
      cwd: tmpDir,
      startDocker: false,
      initSchema: true,
      log: () => {},
    });
    assert.equal(run2.schemaInitialized, true);
    assert.equal(run2.appliedMigrations, 0, 'Second run should be idempotent with 0 newly applied migrations');
    assert.ok(run2.alreadyAppliedMigrations > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await pgEnv.drop();
  }
});
