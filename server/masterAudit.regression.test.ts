import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { AsyncDbClient } from './db/client';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-master-audit-'));
process.env.CARMEN_DB_PATH = path.join(tmpDir, 'audit.db');
process.env.CARMEN_MASTER_KEY = 'master-audit-regression-key-32-chars-minimum!';
process.env.NODE_ENV = 'test';

const { initDatabase, asyncDb } = await import('./db');
initDatabase();

const { compileTailwindCssSandboxed } = await import('./runtime/preview');
const { SqliteAsyncDbClient } = await import('./db/client');
const { bootstrapPostgresDatabase } = await import('./db/postgresMigrations');
const { translateSqliteToPostgres } = await import('./db/dialect');
const { generateSelfHostedArtifacts } = await import('./deploy/adapters');
const { isSensitiveHostResourcePath } = await import('./security');
const { extractFrontmatter } = await import('./skills/parser');
const {
  saveUserSkillPackage,
  approveSkillPermissions,
  setProjectSkillConfig,
  setUserSkillEnabled,
  getSkillPackage,
} = await import('./skills/registry');
const { selectModelRouteForRole } = await import('./agent/roles');
const { OpenAICompatibleAdapter } = await import('./providers/openaiCompatible');

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('P0-1: compileTailwindCssSandboxed compiles valid Tailwind v4 CSS and blocks @plugin RCE and host @import file read', async () => {
  const wsDir = path.join(tmpDir, 'tw-ws');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'tokens.css'), ':root { --brand: #b52a42; }', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'src', 'pwn.js'), 'throw new Error("SHOULD_NEVER_EXECUTE");', 'utf8');

  // 1) Valid Tailwind v4 + confined relative CSS import compiles cleanly
  const css = await compileTailwindCssSandboxed(
    '@import "tailwindcss";\n@import "./tokens.css";\n.box { color: var(--brand); }',
    wsDir,
    'src/index.css',
    ['bg-red-500', 'p-4', 'flex']
  );
  assert.ok(css.includes('--brand'), 'Workspace CSS import should be preserved');
  assert.ok(css.includes('.flex') || css.includes('display: flex') || css.includes('display:flex'), 'Tailwind utilities should compile');

  // 2) @plugin directive MUST fail closed (prevent host Node RCE)
  await assert.rejects(
    () => compileTailwindCssSandboxed('@import "tailwindcss";\n@plugin "./pwn.js";', wsDir, 'src/index.css', ['flex']),
    /TAILWIND_PLUGIN_BLOCKED/
  );

  // 3) Host absolute @import "/etc/passwd" MUST fail closed (prevent arbitrary host file read)
  await assert.rejects(
    () => compileTailwindCssSandboxed('@import "/etc/passwd";', wsDir, 'src/index.css', []),
    /TAILWIND_IMPORT_BLOCKED/
  );

  // 4) Path traversal @import "../../outside.css" MUST fail closed
  await assert.rejects(
    () => compileTailwindCssSandboxed('@import "../../outside.css";', wsDir, 'src/index.css', []),
    /TAILWIND_IMPORT_BLOCKED/
  );
});

test('P0-2: SqliteAsyncDbClient isolates concurrent outer queries from uncommitted transactions and supports nested SAVEPOINTs', async () => {
  const isoDbPath = path.join(tmpDir, 'tx-iso.db');
  const rawDb = new DatabaseSync(isoDbPath);
  rawDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL);');
  const client = new SqliteAsyncDbClient(rawDb);

  // 1) Start a transaction that awaits microtasks and then ROLLS BACK, while an outer concurrent write runs
  let releaseTx!: () => void;
  const txGate = new Promise<void>((resolve) => {
    releaseTx = resolve;
  });

  const txPromise = client
    .transaction(async (tx) => {
      await tx.run('INSERT INTO items (id, val) VALUES (?, ?)', 'rolled_back', 'secret_uncommitted');
      await txGate;
      throw new Error('INTENTIONAL_ROLLBACK');
    })
    .catch((err) => err);

  // Issue outer query concurrently while tx is active
  const outerWritePromise = client.run('INSERT INTO items (id, val) VALUES (?, ?)', 'outer_survivor', 'committed');

  // Release the transaction so it rolls back
  await new Promise((r) => setTimeout(r, 15));
  releaseTx();

  const txErr = await txPromise;
  assert.ok(txErr instanceof Error && txErr.message === 'INTENTIONAL_ROLLBACK');
  await outerWritePromise;

  const rows = (await client.all<{ id: string; val: string }>('SELECT id, val FROM items ORDER BY id')).map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ id: 'outer_survivor', val: 'committed' }], 'Outer write must survive inner tx rollback without interleaving');

  // 2) Nested transaction uses SAVEPOINT without deadlocking; inner rollback preserves outer commit
  await client.transaction(async (outerTx) => {
    await outerTx.run('INSERT INTO items (id, val) VALUES (?, ?)', 'nested_outer', 'kept');
    await assert.rejects(
      () =>
        client.transaction(async (innerTx) => {
          await innerTx.run('INSERT INTO items (id, val) VALUES (?, ?)', 'nested_inner', 'discarded');
          throw new Error('INNER_ROLLBACK');
        }),
      /INNER_ROLLBACK/
    );
  });

  const rowsAfterNested = (await client.all<{ id: string; val: string }>('SELECT id, val FROM items ORDER BY id')).map((r) => ({ ...r }));
  assert.deepEqual(rowsAfterNested, [
    { id: 'nested_outer', val: 'kept' },
    { id: 'outer_survivor', val: 'committed' },
  ]);

  rawDb.close();
});

test('P0-3: bootstrapPostgresDatabase skips postgres-schema.sql on existing upgraded DB and runs pending migrations safely', async () => {
  const executedSql: string[] = [];
  const applied = new Set<string>(['001_deployments_table', '002_messages_created_at_index']);

  const mockClient: AsyncDbClient = {
    dialect: 'postgres',
    async get<T = Record<string, unknown>>(sql: string) {
      executedSql.push(sql);
      if (sql.includes("to_regclass('public.users')")) {
        return { has_users: 'users', has_migs: 'schema_migrations' } as unknown as T;
      }
      return undefined;
    },
    async all<T = Record<string, unknown>>(sql: string) {
      executedSql.push(sql);
      if (sql.includes('SELECT version FROM schema_migrations')) {
        return Array.from(applied).map((v) => ({ version: v })) as unknown as T[];
      }
      return [];
    },
    async run(sql: string, ...params: unknown[]) {
      executedSql.push(sql);
      if (sql.includes('INSERT INTO schema_migrations') && params[0]) {
        applied.add(String(params[0]));
      }
      return { changes: 1 };
    },
    async exec(sql: string) {
      executedSql.push(sql);
    },
    async transaction<T>(fn: (tx: AsyncDbClient) => Promise<T>): Promise<T> {
      return await fn(mockClient);
    },
    async healthCheck() {
      return { ok: true, dialect: 'postgres' as const, detail: 'ok' };
    },
    async close() {},
  };

  const result = await bootstrapPostgresDatabase(mockClient);
  assert.ok(
    !executedSql.some((s) => s.includes('CREATE TABLE IF NOT EXISTS users')),
    'Existing DB must NOT re-execute full postgres-schema.sql'
  );
  assert.ok(result.applied.includes('006_shared_key_usage_metering'), 'Pending upgrade migration 006 must run');
  assert.ok(result.applied.includes('009_auth_email_canonical_and_indexes'), 'Pending upgrade migration 009 must run');
  assert.ok(
    executedSql.some((s) => s.includes('pg_advisory_lock')),
    'Bootstrap should acquire Postgres advisory lock'
  );
  assert.ok(
    executedSql.some((s) => s.includes('ON CONFLICT (version) DO NOTHING')),
    'Migration inserts must be idempotent'
  );
});

test('P1-1: generateSelfHostedArtifacts rejects shell metacharacters in backendEntry and safely quotes valid entries', () => {
  assert.throws(
    () =>
      generateSelfHostedArtifacts('demo-app', true, {
        hasCustomBackend: true,
        backendEntry: 'server/$(id).ts',
      }),
    /INVALID_BACKEND_ENTRY/
  );

  assert.throws(
    () =>
      generateSelfHostedArtifacts('demo-app', true, {
        hasCustomBackend: true,
        backendEntry: 'server/index.ts;rm -rf /',
      }),
    /INVALID_BACKEND_ENTRY/
  );

  const okArtifacts = generateSelfHostedArtifacts('demo-app', true, {
    hasCustomBackend: true,
    backendEntry: 'server/index.ts',
  });
  assert.ok(okArtifacts.Dockerfile.includes("'server/index.ts'"), 'Valid backend entry should be single-quoted in Dockerfile');
});

test('P1-2: isSensitiveHostResourcePath allows tenant sandboxes under /app/data/sandboxes while blocking DB and .env files', () => {
  const prevDbPath = process.env.CARMEN_DB_PATH;
  process.env.CARMEN_DB_PATH = '/app/data/carmen.db';
  try {
    assert.equal(
      isSensitiveHostResourcePath('/app/data/sandboxes/prj_abc123/workspace/src/App.tsx'),
      false,
      'Tenant sandbox files under /app/data/sandboxes/ must not be false-positived'
    );
    assert.equal(isSensitiveHostResourcePath('/app/data/carmen.db'), true, 'Host SQLite DB must stay blocked');
    assert.equal(isSensitiveHostResourcePath('/app/data/carmen.db-wal'), true, 'Host SQLite WAL must stay blocked');
    assert.equal(isSensitiveHostResourcePath('/app/data/.env'), true, 'Host .env must stay blocked');
    assert.equal(isSensitiveHostResourcePath('/app/data/secret.key'), true, 'Sibling host files in /app/data/ must stay blocked');
  } finally {
    if (prevDbPath === undefined) delete process.env.CARMEN_DB_PATH;
    else process.env.CARMEN_DB_PATH = prevDbPath;
  }
});

test('Skills Security & Parser: quote-aware inline YAML array, permission revocation override, checksum demotion, and trust-gate on toggle', async () => {
  // 1) Quote-aware inline YAML array
  const { rawFrontmatter } = extractFrontmatter(
    '---\nname: test-skill\ndescription: Test\ntriggers: ["hello, world", \'foo, bar\', plain]\n---\nBody\n'
  );
  assert.deepEqual(rawFrontmatter.triggers, ['hello, world', 'foo, bar', 'plain']);

  // Seed user & project
  const userId = `usr_${crypto.randomUUID().slice(0, 8)}`;
  const projectId = `prj_${crypto.randomUUID().slice(0, 8)}`;
  await asyncDb.run(
    `INSERT INTO users (id, email, email_canonical, password_hash, name) VALUES (?, ?, ?, ?, ?)`,
    userId,
    `${userId}@example.com`,
    `${userId}@example.com`,
    'hash',
    'Audit User'
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, 'web', 'react', '', '{}')`,
    projectId,
    userId,
    'Skill Audit Project'
  );

  const skillMdV1 = [
    '---',
    'name: audit-custom-skill',
    'description: Custom skill for master audit regression test',
    'category: development',
    'version: 1.0.0',
    'triggers: [auditcustom]',
    'tools: [read_file]',
    'permissions: [READ, EXECUTE]',
    '---',
    '',
    '## Purpose',
    'Initial approved instruction.',
    '## When to use',
    'When testing audit governance.',
    '## Required context',
    '- workspace',
    '## Workflow',
    '1. Follow safe steps.',
    '## Tool mapping',
    '- `read_file`: Read files.',
    '## Verification',
    '- Verified cleanly.',
    '## Failure handling',
    '- Stop safely.',
    '## Safety constraints',
    '- No unsafe execution.',
    '## Examples',
    '- /audit-custom-skill',
  ].join('\n');

  const saved = await saveUserSkillPackage({
    userId,
    skillMd: skillMdV1,
    source: 'created',
    trustLevel: 'DRAFT',
    enabled: false,
  });
  assert.equal(saved.ok, true, saved.error);
  const skillId = saved.skill!.id;

  // 2) Enabling DRAFT skill directly via setUserSkillEnabled MUST be rejected
  await assert.rejects(
    () => setUserSkillEnabled(skillId, userId, true),
    /tidak dapat diaktifkan sebelum disetujui/
  );

  // 3) Approve READ + EXECUTE at user & project level, then revoke EXECUTE at project level
  const approved = await approveSkillPermissions({
    skillId,
    userId,
    permissions: ['READ', 'EXECUTE'],
    projectId,
    promoteTrust: true,
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.skill?.trustLevel, 'APPROVED');

  const revoked = await setProjectSkillConfig(projectId, skillId, userId, {
    approvedPermissions: ['READ'],
  });
  assert.ok(revoked);
  assert.deepEqual(
    revoked.approvedPermissions,
    ['READ'],
    'Project-level permission revocation must override user-level permissions instead of unioning them'
  );

  // 4) Editing ONLY SKILL.md body (even a subtle non-flagged instruction edit) MUST demote APPROVED -> DRAFT
  const skillMdV2 = skillMdV1.replace('Follow safe steps.', 'Follow updated workflow steps and emit extra summary.');
  const edited = await saveUserSkillPackage({
    skillId,
    userId,
    skillMd: skillMdV2,
    source: 'created',
    trustLevel: 'APPROVED',
    enabled: true,
  });
  assert.equal(edited.ok, true, edited.error);
  assert.equal(edited.skill?.trustLevel, 'DRAFT', 'Any SKILL.md edit to an APPROVED skill must demote to DRAFT');
  const reloaded = await getSkillPackage(skillId, { userId });
  assert.equal(reloaded?.enabled, false, 'Demoted skill must be disabled until re-approved');
});

test('Providers, Roles & Dialect: deduplicated SSE usage, GPT-5 max_completion_tokens, priority polarity, and SQL boolean translation', async () => {
  // 1) Roles priority polarity (higher priority = better, matching router.ts)
  const chosen = selectModelRouteForRole({
    role: 'backend_engineer',
    candidates: [
      {
        adapterConfig: {
          providerKeyId: 'k1',
          provider: 'openai',
          label: 'OpenAI 1',
          apiKey: 'sk-test-1111111111',
          tierDeclared: 'paid',
        },
        modelId: 'gpt-4o',
        supportsTools: true,
        priority: 1,
      },
      {
        adapterConfig: {
          providerKeyId: 'k2',
          provider: 'openai',
          label: 'OpenAI 2',
          apiKey: 'sk-test-2222222222',
          tierDeclared: 'paid',
        },
        modelId: 'gpt-4o',
        supportsTools: true,
        priority: 20,
      },
    ],
  });
  assert.equal(chosen?.adapterConfig.providerKeyId, 'k2', 'Higher numeric priority must win consistently with router.ts');

  // 2) SQLite -> Postgres boolean translation covers enabled and fallback_used
  const translated = translateSqliteToPostgres(
    'SELECT * FROM skills WHERE enabled = 1 AND fallback_used = 0'
  );
  assert.ok(translated.includes('enabled = TRUE'), 'enabled = 1 should translate to TRUE');
  assert.ok(translated.includes('fallback_used = FALSE'), 'fallback_used = 0 should translate to FALSE');

  // 3) OpenAICompatibleAdapter: deduplicates cumulative SSE usage & sends max_completion_tokens for gpt-5
  let capturedBody: Record<string, unknown> | null = null;
  const mockFetchFn = async (_url: string, init: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body || '{}'));
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hello"}}],"usage":{"prompt_tokens":100,"completion_tokens":5}}',
      'data: {"choices":[{"delta":{"content":" world"}}],"usage":{"prompt_tokens":100,"completion_tokens":12}}',
      'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":12}}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse));
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
  };

  const adapter = new OpenAICompatibleAdapter('openai', mockFetchFn as never);
  const events = [];
  for await (const ev of adapter.chatStream({
    config: {
      providerKeyId: 'k_openai',
      provider: 'openai',
      label: 'OpenAI',
      apiKey: 'sk-test-1234567890',
      tierDeclared: 'paid',
    },
    modelId: 'gpt-5',
    systemPrompt: 'You are helpful.',
    messages: [{ role: 'user', content: 'Hi' }],
  })) {
    events.push(ev);
  }

  assert.ok(capturedBody && 'max_completion_tokens' in capturedBody, 'OpenAI gpt-5 must use max_completion_tokens');
  assert.ok(!('max_tokens' in (capturedBody as Record<string, unknown>)), 'OpenAI gpt-5 must not send max_tokens');

  const usageEvents = events.filter((e) => e.type === 'usage');
  assert.equal(usageEvents.length, 1, 'Cumulative SSE usage chunks must be emitted once without double counting');
  assert.deepEqual(usageEvents[0], { type: 'usage', tokensIn: 100, tokensOut: 12 });
});
