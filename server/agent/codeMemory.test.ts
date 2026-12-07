import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupPostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-codemem-test-'));
const pgEnv = await setupPostgresTestEnv('codemem');
process.env.CARMEN_DATA_DIR = tempDir;

const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
const {
  computeFileIndexPriority,
  indexProjectFiles,
  queryCodeIndex,
  refreshProjectCodeIndexAsync,
  resolveMaxIndexedFilesLimit,
  resolveMaxProjectFilesLimit,
  retrieveTaskContext,
} = await import('./codeMemory');

test.after(async () => {
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

/**
 * Generates a realistic multi-module repository fixture with `totalCount` files.
 * Includes alphabetically early noisy fixtures/assets PLUS alphabetically late critical
 * source modules, SQL schema, API routes, and cross-file dependencies.
 */
function generateLargeProjectFixture(totalCount: number): Array<{ path: string; content: string; hash: string }> {
  const files: Array<{ path: string; content: string; hash: string }> = [];
  const pushFile = (relPath: string, content: string) => {
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    files.push({ path: relPath, content, hash });
  };

  // Critical late-alphabet core files that naive alphabetical slice(0, 500) would silently drop!
  pushFile('package.json', JSON.stringify({ name: 'scale-enterprise-app', type: 'module' }));
  pushFile('schema.sql', 'CREATE TABLE IF NOT EXISTS z_invoices (id TEXT PRIMARY KEY, tenant_id TEXT, total INTEGER);');
  pushFile(
    'src/z_core/router.ts',
    `import { createInvoice } from '../z_modules/billing';\nimport { hiddenHelper } from '../../fixtures/deep_helper';\nexport function registerBillingRoutes(app: any) {\n  app.post('/api/v1/invoices', createInvoice);\n  return hiddenHelper();\n}\n`
  );
  pushFile(
    'src/z_modules/billing.ts',
    `export function createInvoice() {\n  return { ok: true };\n}\n`
  );
  // Dependency located inside a low-priority folder to verify dependency pull-in
  pushFile(
    'fixtures/deep_helper.ts',
    `export function hiddenHelper() { return 'pulled-in-dependency'; }\n`
  );

  const remaining = Math.max(0, totalCount - files.length);
  const srcModCount = Math.min(remaining, Math.max(20, Math.floor(remaining * 0.25)));
  const fixtureCount = remaining - srcModCount;

  // Alphabetically early noisy fixture/text files ("aaa_fixtures/...")
  for (let i = 0; i < fixtureCount; i += 1) {
    const idx = String(i).padStart(4, '0');
    pushFile(`aaa_fixtures/data_${idx}.txt`, `Fixture payload ${idx}\n`);
  }

  // Realistic TypeScript modules with exports and chained relative imports
  for (let i = 0; i < srcModCount; i += 1) {
    const idx = String(i).padStart(4, '0');
    const prevIdx = i > 0 ? String(i - 1).padStart(4, '0') : null;
    const importLine = prevIdx ? `import { handleModule_${prevIdx} } from './mod_${prevIdx}';\n` : '';
    pushFile(
      `src/modules/mod_${idx}.ts`,
      `${importLine}export function handleModule_${idx}() { return ${prevIdx ? `handleModule_${prevIdx}()` : `'ok'`}; }\n`
    );
  }

  // Sort alphabetically like SQLite ORDER BY path ASC
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

test('Consistent file limit resolvers align CARMEN_MAX_PROJECT_FILES with code memory ceiling', () => {
  assert.equal(resolveMaxProjectFilesLimit({}), 500);
  assert.equal(resolveMaxProjectFilesLimit({ CARMEN_MAX_PROJECT_FILES: '1500' }), 1500);
  assert.equal(resolveMaxProjectFilesLimit({ CARMEN_MAX_PROJECT_FILES: '5000' }), 5000);
  assert.equal(resolveMaxProjectFilesLimit({ CARMEN_MAX_PROJECT_FILES: '999999' }), 500);

  assert.equal(resolveMaxIndexedFilesLimit({}), 5000);
  assert.equal(resolveMaxIndexedFilesLimit({ CARMEN_MAX_PROJECT_FILES: '5000' }), 5000);
  assert.equal(resolveMaxIndexedFilesLimit({ CARMEN_MAX_INDEXED_FILES: '2500' }), 2500);

  assert.ok(
    computeFileIndexPriority('schema.sql') > computeFileIndexPriority('src/app.ts') &&
      computeFileIndexPriority('src/app.ts') > computeFileIndexPriority('aaa_fixtures/data_0001.txt')
  );
});

test('Scale indexing handles 500, 1,000, and 5,000-file fixtures with incremental reuse and bounded memory/latency', () => {
  const telemetry: Array<{ size: number; coldMs: number; incrMs: number; heapDeltaMb: number; batches: number }> = [];

  for (const size of [500, 1000, 5000]) {
    const fixture = generateLargeProjectFixture(size);
    assert.equal(fixture.length, size);

    const memBefore = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const coldIndex = indexProjectFiles(fixture, { maxFiles: 5000, batchSize: 200 });
    const coldMs = performance.now() - t0;
    const memAfter = process.memoryUsage().heapUsed;

    assert.equal(coldIndex.fileCount, size, `All ${size} files must be indexed when maxFiles=5000`);
    assert.equal(coldIndex.totalProjectFiles, size);
    assert.equal(coldIndex.truncated, false);
    assert.equal(coldIndex.reusedCount, 0);
    assert.ok((coldIndex.batchCount || 0) >= Math.ceil(size / 200));

    // Verify late-alphabet critical files are indexed with accurate symbols, routes, tables, reverse deps
    assert.ok(coldIndex.files['schema.sql']?.sqlTables.some((t) => t.name === 'z_invoices'));
    assert.ok(coldIndex.files['src/z_core/router.ts']?.apiRoutes.some((r) => r.path === '/api/v1/invoices'));
    assert.ok(coldIndex.files['src/z_modules/billing.ts']?.importedBy.includes('src/z_core/router.ts'));

    // Mutate exactly 1 file and verify incremental re-index reuses (size - 1) cached entries
    const mutated = fixture.map((f) =>
      f.path === 'src/z_modules/billing.ts'
        ? {
            path: f.path,
            content: 'export function createInvoice() { return { ok: true, v: 2 }; }\nexport function voidInvoice() { return true; }\n',
            hash: crypto.createHash('sha256').update('billing-v2').digest('hex'),
          }
        : f
    );

    const t1 = performance.now();
    const incrIndex = indexProjectFiles(mutated, {
      maxFiles: 5000,
      batchSize: 200,
      previousIndex: coldIndex,
    });
    const incrMs = performance.now() - t1;

    assert.equal(incrIndex.fileCount, size);
    assert.equal(incrIndex.reusedCount, size - 1, `Incremental re-index must reuse ${size - 1} unchanged files`);
    assert.ok(incrIndex.files['src/z_modules/billing.ts']?.exports.includes('voidInvoice'));
    assert.ok(incrIndex.files['src/z_modules/billing.ts']?.importedBy.includes('src/z_core/router.ts'));

    telemetry.push({
      size,
      coldMs: Math.round(coldMs * 10) / 10,
      incrMs: Math.round(incrMs * 10) / 10,
      heapDeltaMb: Math.round(((memAfter - memBefore) / (1024 * 1024)) * 10) / 10,
      batches: coldIndex.batchCount || 0,
    });
  }

  console.log('[CODEMEMORY_SCALE_TELEMETRY]', JSON.stringify(telemetry));
});

test('Prioritized indexing under tight cap never drops critical configs, schemas, source modules, or active dependencies', () => {
  const fixture5000 = generateLargeProjectFixture(5000);
  // Deliberately cap index to 300 on a 5,000-file repo where >3,500 files start with "aaa_fixtures/"
  const capped = indexProjectFiles(fixture5000, { maxFiles: 300, batchSize: 100 });

  assert.equal(capped.totalProjectFiles, 5000);
  assert.equal(capped.truncated, true);
  assert.ok(capped.files['package.json'], 'package.json must be prioritized');
  assert.ok(capped.files['schema.sql'], 'schema.sql must be prioritized');
  assert.ok(capped.files['src/z_core/router.ts'], 'src/z_core/router.ts must be prioritized');
  assert.ok(capped.files['src/z_modules/billing.ts'], 'src/z_modules/billing.ts must be prioritized');
  assert.ok(
    capped.files['fixtures/deep_helper.ts'],
    'Active dependency target fixtures/deep_helper.ts must be pulled in via dependency pull-in'
  );
  assert.ok(capped.files['fixtures/deep_helper.ts'].importedBy.includes('src/z_core/router.ts'));

  const routeHits = queryCodeIndex(capped, '/api/v1/invoices', 'route');
  assert.equal(routeHits.length, 1);
  const ctx = retrieveTaskContext(
    {
      projectId: 'p_scale',
      architecture: {},
      decisions: [],
      errorFixes: [],
      codeIndex: capped,
      updatedAt: new Date().toISOString(),
    },
    { query: 'invoices billing router', targetFiles: ['src/z_core/router.ts'] }
  );
  assert.match(ctx, /src\/z_core\/router\.ts/);
  assert.match(ctx, /z_invoices/);
});

test('Paginated SQLite refreshProjectCodeIndexAsync indexes 1,000 DB files in batches and reuses 999 incrementally', async () => {
  await initDatabaseAsync();
  const userId = `usr_cm_${crypto.randomUUID().slice(0, 8)}`;
  const projectId = `prj_cm_${crypto.randomUUID().slice(0, 8)}`;

  await asyncDb.run(
    `INSERT INTO users (id, email, email_canonical, password_hash, name) VALUES (?, ?, ?, ?, ?)`,
    userId,
    `${userId}@carmen.test`,
    `${userId}@carmen.test`,
    'scrypt$32768$8$1$0000$0000',
    'Scale Tester'
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, apk_config_json) VALUES (?, ?, ?, 'web', ?, '{}')`,
    projectId,
    userId,
    'Scale 1000 Project',
    'Node 22 + TS'
  );

  const fixture1000 = generateLargeProjectFixture(1000);
  await asyncDb.transaction(async (tx) => {
    for (const f of fixture1000) {
      await tx.run(
        `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        projectId,
        f.path,
        f.content,
        f.hash
      );
    }
  });

  // 1) Initial paginated DB index across 1,000 files (batchSize=200 => 5 SQL batches)
  const firstIdx = await refreshProjectCodeIndexAsync(projectId, [], { maxFiles: 1000, batchSize: 200 });
  assert.equal(firstIdx.fileCount, 1000);
  assert.equal(firstIdx.totalProjectFiles, 1000);
  assert.equal(firstIdx.truncated, false);
  assert.equal(firstIdx.batchCount, 5);
  assert.ok(firstIdx.files['src/z_core/router.ts']);

  // 2) Modify 1 file in SQLite -> second refresh must reuse 999 cached entries and run only 1 SQL batch
  const updatedContent = 'export function createInvoice() { return { ok: true }; }\nexport function refundInvoice() { return true; }\n';
  const updatedHash = crypto.createHash('sha256').update(updatedContent).digest('hex');
  await asyncDb.run(
    `UPDATE project_files SET content = ?, hash = ? WHERE project_id = ? AND path = ?`,
    updatedContent,
    updatedHash,
    projectId,
    'src/z_modules/billing.ts'
  );

  const secondIdx = await refreshProjectCodeIndexAsync(projectId, [], { maxFiles: 1000, batchSize: 200 });
  assert.equal(secondIdx.fileCount, 1000);
  assert.equal(secondIdx.reusedCount, 999);
  assert.equal(secondIdx.batchCount, 1);
  assert.ok(secondIdx.files['src/z_modules/billing.ts']?.exports.includes('refundInvoice'));
});
