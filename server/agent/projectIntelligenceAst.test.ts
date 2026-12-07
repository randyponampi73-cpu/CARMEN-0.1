import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupPostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-p2-ast-test-'));
const pgEnv = await setupPostgresTestEnv('p2_ast');
process.env.CARMEN_DATA_DIR = tempDir;

const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
const { parseFileAst } = await import('./astIndexer');
const { detectMonorepoTopology } = await import('./monorepo');
const { analyzeChangeImpact } = await import('./architectureMap');
const {
  getEngineeringMemoryAsync,
  indexProjectFiles,
  queryCodeIndex,
  refreshProjectCodeIndexAsync,
  retrieveIntelligentContext,
} = await import('./codeMemory');
const { buildOrchestratorContextAppendixAsync, executeTool } = await import('./orchestrator');

test.after(async () => {
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

// ── 1 & 2 & 3 & 4: TypeScript & JavaScript AST Parsing, Provenance & Symbol Extraction ──
test('2.1 AST parsing extracts TS/JS functions, classes, methods, interfaces, types, enums, and provenance without executing code', () => {
  // Include side-effect code that would throw or mutate globals if ever executed
  const tsSource = `
    (globalThis as any).__SHOULD_NEVER_EXECUTE__ = true;
    import { BaseService } from './base';
    import type { EntityId } from './types';

    export interface Auditable {
      createdAt: string;
    }

    export interface OrderRecord extends Auditable {
      id: EntityId;
      total: number;
    }

    export type OrderStatus = 'pending' | 'paid' | 'cancelled';

    export enum CurrencyCode {
      USD = 'USD',
      IDR = 'IDR',
    }

    export class OrderService extends BaseService implements Auditable {
      createdAt = '';
      async submitOrder(rec: OrderRecord): Promise<OrderStatus> {
        return 'paid';
      }
    }

    export const calculateTax = (amount: number): number => amount * 0.11;
    export function formatOrder(order: OrderRecord): string {
      return String(calculateTax(order.total));
    }
  `;

  const tsAnalysis = parseFileAst('src/orders.ts', tsSource);
  assert.equal((globalThis as Record<string, unknown>).__SHOULD_NEVER_EXECUTE__, undefined, 'AST parser must NEVER execute source code');
  assert.equal(tsAnalysis.parserStatus, 'parsed');
  assert.equal(tsAnalysis.language, 'typescript');
  assert.equal(tsAnalysis.syntaxErrors.length, 0);

  const symByName = new Map(tsAnalysis.symbols.map((s) => [s.parentSymbol ? `${s.parentSymbol}.${s.name}` : s.name, s]));
  assert.equal(symByName.get('Auditable')?.kind, 'interface');
  assert.equal(symByName.get('OrderRecord')?.kind, 'interface');
  assert.equal(symByName.get('OrderStatus')?.kind, 'type');
  assert.equal(symByName.get('CurrencyCode')?.kind, 'enum');
  assert.equal(symByName.get('OrderService')?.kind, 'class');
  assert.equal(symByName.get('OrderService.submitOrder')?.kind, 'method');
  assert.equal(symByName.get('calculateTax')?.kind, 'function');
  assert.equal(symByName.get('formatOrder')?.kind, 'function');

  // Provenance verification (exact line numbers, sourceFile, contentHash, parserStatus)
  const orderSvc = symByName.get('OrderService')!;
  assert.equal(orderSvc.sourceFile, 'src/orders.ts');
  assert.ok(orderSvc.location.line >= 18 && orderSvc.location.endLine > orderSvc.location.line);
  assert.equal(orderSvc.parserStatus, 'parsed');
  assert.match(orderSvc.contentHash, /^[a-f0-9]{16,64}$/);

  // JavaScript + CommonJS AST parsing
  const jsSource = `
    const { helper } = require('./helper');
    function runJob(x) {
      return helper(x);
    }
    export default function mainEntry() {
      return runJob(42);
    }
  `;
  const jsAnalysis = parseFileAst('scripts/worker.mjs', jsSource);
  assert.equal(jsAnalysis.parserStatus, 'parsed');
  assert.equal(jsAnalysis.language, 'javascript');
  assert.ok(jsAnalysis.symbols.some((s) => s.name === 'runJob' && s.kind === 'function'));
  assert.ok(jsAnalysis.symbols.some((s) => s.name === 'mainEntry' && s.isDefaultExport));
  assert.ok(jsAnalysis.imports.some((i) => i.kind === 'require' && i.specifier === './helper'));

  // Non-TS/JS language honestly marked non_ast (no false AST claims)
  const pyAnalysis = parseFileAst('scripts/tool.py', 'def hello():\n  return 1\n');
  assert.equal(pyAnalysis.parserStatus, 'non_ast');
  assert.equal(pyAnalysis.symbols.length, 0);

  // Oversized file safely skipped without OOM
  const huge = 'export const x = 1;\n'.repeat(100);
  const skipped = parseFileAst('src/huge.ts', huge, { maxFileBytes: 64 });
  assert.equal(skipped.parserStatus, 'skipped_oversized');
});

// ── 5, 6, 7, 8: Cross-File Resolution, Barrel Re-exports, Type Relationships, Conservative Call Graph & Unresolved Symbols ──
test('2.2 Cross-file import/export, barrel re-exports, type relationships, unresolved symbols, and conservative call graph', () => {
  const smallFiles = [
    {
      path: 'src/domain/types.ts',
      content: `
        export interface BaseEntity { id: string; }
        export interface Product extends BaseEntity { sku: string; price: number; }
      `,
    },
    {
      path: 'src/domain/pricing.ts',
      content: `
        import type { Product } from './types';
        export function computeSubtotal(p: Product, qty: number): number {
          return p.price * qty;
        }
        export function applyDiscount(amount: number): number {
          return amount * 0.9;
        }
      `,
    },
    {
      // Unrelated module with a function sharing the exact same name `applyDiscount`
      // Conservative call graph MUST NOT link orders.ts -> unrelated.ts!
      path: 'src/unrelated/decoy.ts',
      content: `
        export function applyDiscount(n: number): number {
          return n * 0.5;
        }
      `,
    },
    {
      // Barrel re-export
      path: 'src/domain/index.ts',
      content: `
        export { computeSubtotal, applyDiscount } from './pricing';
        export type { Product, BaseEntity } from './types';
      `,
    },
    {
      path: 'src/services/orders.ts',
      content: `
        import { computeSubtotal as calcSub, missingExport } from '../domain';
        import * as pricingNs from '../domain/pricing';
        import { nope } from './does-not-exist';
        import type { Product } from '../domain';

        export class CheckoutService implements UnknownExternalInterface {
          checkout(p: Product, qty: number) {
            const sub = calcSub(p, qty);
            const disc = pricingNs.applyDiscount(sub);
            missingExport();
            nope();
            return disc;
          }
        }
      `,
    },
  ];

  const idx = indexProjectFiles(smallFiles);
  const graph = idx.astGraph!;
  assert.ok(graph);

  // Barrel re-export resolved `calcSub` -> `src/domain/pricing.ts::computeSubtotal`
  const calcRef = graph.crossFileReferences.find(
    (r) => r.sourceFile === 'src/services/orders.ts' && r.localName === 'calcSub'
  );
  assert.equal(calcRef?.status, 'resolved');
  assert.equal(calcRef?.targetFile, 'src/domain/pricing.ts');
  assert.equal(calcRef?.targetSymbol, 'computeSubtotal');

  // Missing export in valid module marked unresolved (never fabricated)
  const missingRef = graph.crossFileReferences.find(
    (r) => r.sourceFile === 'src/services/orders.ts' && r.importedName === 'missingExport'
  );
  assert.equal(missingRef?.status, 'unresolved');

  // Missing module specifier marked unresolved
  assert.ok(
    graph.importEdges.some(
      (e) => e.sourceFile === 'src/services/orders.ts' && e.specifier === './does-not-exist' && e.kind === 'unresolved'
    )
  );
  assert.ok(graph.unresolvedSymbols.some((u) => u.name === './does-not-exist' && u.kind === 'import_specifier'));

  // Type & interface relationships resolved across files + unresolved type flagged honestly
  assert.ok(
    graph.typeRelationships.some(
      (t) =>
        t.sourceFile === 'src/domain/types.ts' &&
        t.ownerSymbol === 'Product' &&
        t.relationship === 'extends' &&
        t.targetType === 'BaseEntity' &&
        t.status === 'resolved'
    )
  );
  assert.ok(
    graph.typeRelationships.some(
      (t) =>
        t.sourceFile === 'src/services/orders.ts' &&
        t.ownerSymbol === 'CheckoutService' &&
        t.relationship === 'implements' &&
        t.targetType === 'UnknownExternalInterface' &&
        t.status === 'unresolved'
    )
  );

  // Conservative Call Graph: verified edges ONLY — NEVER linked to src/unrelated/decoy.ts!
  assert.ok(
    graph.callGraph.some(
      (c) =>
        c.callerFile === 'src/services/orders.ts' &&
        c.callerSymbol === 'CheckoutService.checkout' &&
        c.calleeFile === 'src/domain/pricing.ts' &&
        c.calleeSymbol === 'computeSubtotal' &&
        c.resolutionKind === 'imported_binding'
    )
  );
  assert.ok(
    graph.callGraph.some(
      (c) =>
        c.callerFile === 'src/services/orders.ts' &&
        c.calleeFile === 'src/domain/pricing.ts' &&
        c.calleeSymbol === 'applyDiscount' &&
        c.resolutionKind === 'namespace_import'
    )
  );
  assert.equal(
    graph.callGraph.some((c) => c.calleeFile === 'src/unrelated/decoy.ts'),
    false,
    'Conservative call graph MUST NOT match unrelated decoy function by name coincidence'
  );
});

// ── Circular Imports + Syntax Error Resilience + Path Traversal Security ──
test('2.3 Handles circular imports, syntax errors without crashing, deleted file cleanup, AbortSignal cancellation, and path traversal rejection', async () => {
  await initDatabaseAsync();

  const trickyFiles = [
    { path: 'src/a.ts', content: `import { fnB } from './b';\nexport function fnA() { return fnB(); }\n` },
    { path: 'src/b.ts', content: `import { fnA } from './a';\nexport function fnB() { return fnA(); }\n` },
    { path: 'src/broken.ts', content: `export function stillRecoverable() { return 1; }\nexport function syntaxOops( { return ;;;` },
    { path: '../../etc/passwd', content: 'root:x:0:0' },
  ];

  const idx = indexProjectFiles(trickyFiles);
  assert.equal(idx.files['../../etc/passwd'], undefined, 'Path traversal entry must be rejected');
  assert.ok(idx.astGraph!.circularDependencies.length >= 1, 'Circular dependency a.ts <-> b.ts must be detected');
  assert.equal(idx.files['src/broken.ts'].parserStatus, 'parsed_with_errors');
  assert.ok((idx.files['src/broken.ts'].syntaxErrors?.length || 0) >= 1);
  assert.equal(idx.syntaxErrorFileCount, 1);
  assert.ok(idx.files['src/broken.ts'].exports.includes('stillRecoverable'), 'Valid symbols before syntax error still extracted');

  // Verify deleted file cleanup & transactional preservation on AbortSignal in real SQLite DB
  const userId = `usr_p2_${crypto.randomUUID().slice(0, 8)}`;
  const projectId = `prj_p2_${crypto.randomUUID().slice(0, 8)}`;
  await asyncDb.run(
    `INSERT INTO users (id, email, email_canonical, password_hash, name) VALUES (?, ?, ?, ?, ?)`,
    userId,
    `${userId}@carmen.test`,
    `${userId}@carmen.test`,
    'scrypt$32768$8$1$0000$0000',
    'P2 Tester'
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, apk_config_json) VALUES (?, ?, ?, 'web', 'TS', '{}')`,
    projectId,
    userId,
    'P2 Transactional Test'
  );

  for (const f of trickyFiles.slice(0, 2)) {
    await asyncDb.run(
      `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      projectId,
      f.path,
      f.content,
      crypto.createHash('sha256').update(f.content).digest('hex')
    );
  }

  const validIdx = await refreshProjectCodeIndexAsync(projectId);
  assert.equal(validIdx.fileCount, 2);

  // Aborted refresh MUST throw AND preserve the previously persisted valid index untouched!
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  await assert.rejects(
    () => refreshProjectCodeIndexAsync(projectId, [], { signal: abortCtrl.signal }),
    /INDEXING_ABORTED/
  );
  const afterAbortMem = await getEngineeringMemoryAsync(projectId);
  assert.equal(afterAbortMem.codeIndex.fileCount, 2, 'Aborted indexing must NEVER corrupt previously valid persisted index');

  // Delete src/b.ts and verify incremental refresh removes deleted file & updates broken import
  await asyncDb.run('DELETE FROM project_files WHERE project_id = ? AND path = ?', projectId, 'src/b.ts');
  const afterDeleteIdx = await refreshProjectCodeIndexAsync(projectId);
  assert.equal(afterDeleteIdx.fileCount, 1);
  assert.equal(afterDeleteIdx.files['src/b.ts'], undefined, 'Deleted file must be purged from code index');
  assert.equal(afterDeleteIdx.reusedCount, 1, 'Unchanged src/a.ts AST entry must be reused incrementally');
  assert.ok(
    afterDeleteIdx.astGraph!.importEdges.some((e) => e.sourceFile === 'src/a.ts' && e.kind === 'unresolved'),
    'Import edge to deleted file must become unresolved'
  );
});

// ── 13 & 14: Monorepo Detection (npm, pnpm, yarn) & Cross-Package Resolution + Architecture Map ──
test('2.4 Monorepo awareness detects pnpm/npm/yarn workspaces, multiple apps, shared packages, internal deps, and frontend-backend links', () => {
  const pnpmMonorepoFiles = [
    { path: 'pnpm-workspace.yaml', content: "packages:\n  - 'apps/*'\n  - 'packages/*'\n" },
    { path: 'package.json', content: JSON.stringify({ name: 'acme-monorepo', private: true }) },
    { path: 'tsconfig.base.json', content: JSON.stringify({ compilerOptions: { strict: true } }) },
    {
      path: 'packages/shared/package.json',
      content: JSON.stringify({ name: '@acme/shared', main: './src/index.ts', scripts: { test: 'node --test' } }),
    },
    {
      path: 'packages/shared/src/index.ts',
      content: `export interface InvoiceDto { id: string; totalCents: number; }\nexport function formatCents(c: number): string { return '$' + (c / 100).toFixed(2); }\n`,
    },
    {
      path: 'packages/db/package.json',
      content: JSON.stringify({ name: '@acme/db', dependencies: { pg: '^8.12.0' } }),
    },
    {
      path: 'packages/db/schema.sql',
      content: `CREATE TABLE invoices (id TEXT PRIMARY KEY, total_cents INTEGER NOT NULL);`,
    },
    {
      path: 'apps/api/package.json',
      content: JSON.stringify({
        name: '@acme/api',
        main: './src/server.ts',
        dependencies: { express: '^4.21.0', '@acme/shared': 'workspace:*', '@acme/db': 'workspace:*' },
        scripts: { build: 'tsc', test: 'node --test', dev: 'tsx src/server.ts' },
      }),
    },
    {
      path: 'apps/api/src/server.ts',
      content: `
        import express from 'express';
        import { formatCents, type InvoiceDto } from '@acme/shared';
        const app = express();
        export function listInvoices(items: InvoiceDto[]) {
          const sql = 'SELECT id, total_cents FROM invoices';
          return items.map((i) => ({ id: i.id, display: formatCents(i.totalCents), sql }));
        }
        app.get('/api/invoices', (_req, res) => res.json({ items: listInvoices([]) }));
      `,
    },
    {
      path: 'apps/api/src/server.test.ts',
      content: `import { listInvoices } from './server';\nexport const tested = listInvoices;\n`,
    },
    {
      path: 'apps/web/package.json',
      content: JSON.stringify({
        name: '@acme/web',
        dependencies: { react: '^19.0.0', vite: '^8.0.0', '@acme/shared': 'workspace:*' },
        scripts: { build: 'vite build', dev: 'vite' },
      }),
    },
    {
      path: 'apps/web/index.html',
      content: '<!doctype html><html><body><div id="root"></div></body></html>',
    },
    {
      path: 'apps/web/src/main.tsx',
      content: `
        import { formatCents } from '@acme/shared';
        export async function loadInvoices() {
          const res = await fetch('/api/invoices');
          const data = await res.json();
          return formatCents(data.total || 0);
        }
      `,
    },
  ];

  const idx = indexProjectFiles(pnpmMonorepoFiles);
  const mono = idx.monorepo!;
  assert.equal(mono.isMonorepo, true);
  assert.equal(mono.workspaceKind, 'pnpm');
  assert.equal(mono.packages.length, 4);
  assert.ok(mono.sharedConfigs.includes('pnpm-workspace.yaml'));
  assert.ok(mono.sharedConfigs.includes('tsconfig.base.json'));

  const byName = new Map(mono.packages.map((p) => [p.name, p]));
  assert.equal(byName.get('@acme/web')?.role, 'frontend');
  assert.ok(byName.get('@acme/web')?.frameworks.includes('react'));
  assert.ok(byName.get('@acme/web')?.frameworks.includes('vite'));
  assert.equal(byName.get('@acme/api')?.role, 'backend');
  assert.ok(byName.get('@acme/api')?.frameworks.includes('express'));
  assert.equal(byName.get('@acme/db')?.role, 'database');
  assert.equal(byName.get('@acme/shared')?.role, 'shared');
  assert.deepEqual(byName.get('@acme/api')?.internalDependencies, ['@acme/db', '@acme/shared']);

  // Cross-package workspace import resolved cleanly!
  assert.ok(
    idx.astGraph!.importEdges.some(
      (e) =>
        e.sourceFile === 'apps/api/src/server.ts' &&
        e.specifier === '@acme/shared' &&
        e.targetFile === 'packages/shared/src/index.ts' &&
        e.kind === 'workspace_package'
    )
  );
  assert.ok(idx.files['packages/shared/src/index.ts'].importedBy.includes('apps/api/src/server.ts'));
  assert.ok(idx.files['packages/shared/src/index.ts'].importedBy.includes('apps/web/src/main.tsx'));

  // Evidence-based Architecture Map links frontend fetch('/api/invoices') -> backend apps/api/src/server.ts
  const archMap = idx.architectureMap!;
  assert.ok(
    archMap.frontendBackendLinks.some(
      (l) =>
        l.frontendFile === 'apps/web/src/main.tsx' &&
        l.calledPath === '/api/invoices' &&
        l.matchedBackendFile === 'apps/api/src/server.ts'
    )
  );
  assert.ok(
    archMap.databaseAccess.some(
      (d) =>
        d.table === 'invoices' &&
        d.definedIn.includes('packages/db/schema.sql') &&
        d.accessedBy.includes('apps/api/src/server.ts')
    )
  );

  // Impact analysis when changing `@acme/shared` must surface BOTH `@acme/api`, `@acme/web`, and `server.test.ts`!
  const impact = analyzeChangeImpact(['packages/shared/src/index.ts'], idx.files, idx.astGraph, idx.monorepo);
  assert.ok(impact.impactedPackages.includes('@acme/api'));
  assert.ok(impact.impactedPackages.includes('@acme/web'));
  assert.ok(impact.relatedTestFiles.includes('apps/api/src/server.test.ts'));

  // Verify Yarn workspaces `{ packages: [...] }` and npm workspaces `[...]` detection too
  const yarnTopo = detectMonorepoTopology([
    { path: 'package.json', content: JSON.stringify({ name: 'y', workspaces: { packages: ['libs/*'] } }) },
    { path: 'libs/core/package.json', content: JSON.stringify({ name: '@y/core' }) },
  ]);
  assert.equal(yarnTopo.isMonorepo, true);
  assert.equal(yarnTopo.workspaceKind, 'yarn');

  const npmTopo = detectMonorepoTopology([
    { path: 'package.json', content: JSON.stringify({ name: 'n', workspaces: ['services/*'] }) },
    { path: 'services/auth/package.json', content: JSON.stringify({ name: '@n/auth', dependencies: { fastify: '^5.0.0' } }) },
  ]);
  assert.equal(npmTopo.isMonorepo, true);
  assert.equal(npmTopo.workspaceKind, 'npm');
  assert.ok(npmTopo.packages[0].frameworks.includes('fastify'));
});

// ── 15, 16, 17: Intelligent Context Retrieval, Budget Enforcement, Secret Scrubbing & Orchestrator Fallback ──
test('2.5 & 2.6 Context ranking, strict budget enforcement, secret scrubbing, query_code_index AST modes, and orchestrator integration + fallback', async () => {
  await initDatabaseAsync();
  const userId = `usr_p2ctx_${crypto.randomUUID().slice(0, 8)}`;
  const projectId = `prj_p2ctx_${crypto.randomUUID().slice(0, 8)}`;
  await asyncDb.run(
    `INSERT INTO users (id, email, email_canonical, password_hash, name) VALUES (?, ?, ?, ?, ?)`,
    userId,
    `${userId}@carmen.test`,
    `${userId}@carmen.test`,
    'scrypt$32768$8$1$0000$0000',
    'P2 Context Tester'
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, apk_config_json) VALUES (?, ?, ?, 'web', 'TS', '{}')`,
    projectId,
    userId,
    'P2 Context App'
  );

  const secretToken = 'sk-live-super-secret-leak-guard-9999';
  const files = [
    { path: 'package.json', content: JSON.stringify({ name: 'billing-app', dependencies: { express: '^4.21.0' } }) },
    { path: 'src/math.ts', content: `export function sumLineItems(a: number, b: number) { return a + b; }\n` },
    {
      path: 'src/billing.ts',
      content: `import { sumLineItems } from './math';\nexport function createBill() { return sumLineItems(10, 20); }\n`,
    },
    { path: 'src/billing.test.ts', content: `import { createBill } from './billing';\nexport const run = () => createBill();\n` },
    { path: 'src/unrelated.ts', content: `export function renderFooter() { return 'footer'; }\n` },
  ];

  for (const f of files) {
    await asyncDb.run(
      `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      projectId,
      f.path,
      f.content,
      crypto.createHash('sha256').update(f.content).digest('hex')
    );
  }

  // 1) Cold orchestrator context helper auto-builds AST index & ranks target + call/dep neighbors + related test
  const orchCtx = await buildOrchestratorContextAppendixAsync({
    projectId,
    query: `Fix sumLineItems billing calculation ${secretToken}`,
    targetFiles: ['src/billing.ts'],
    errorOutput: 'TypeError at src/math.ts:1:10',
    fileCountHint: files.length,
    activeSecrets: [secretToken],
    maxChars: 1200,
  });
  assert.equal(orchCtx.usedFallback, false);
  assert.ok(orchCtx.selectedFiles.includes('src/billing.ts'));
  assert.ok(orchCtx.selectedFiles.includes('src/math.ts'));
  assert.ok(orchCtx.relatedTestFiles.includes('src/billing.test.ts'));
  assert.equal(orchCtx.appendix.includes(secretToken), false, 'Secrets must be scrubbed from retrieved context');
  assert.ok(orchCtx.appendix.length <= 1200, 'Context maxChars budget must be strictly enforced');

  // 2) Explicit ContextBudget enforcement & honest token estimation flag
  const mem = await getEngineeringMemoryAsync(projectId);
  const tight = retrieveIntelligentContext(mem, {
    query: 'billing sumLineItems',
    targetFiles: ['src/billing.ts'],
    budget: { maxFiles: 2, maxSymbols: 4, maxTokensEstimated: 150, maxDependencyDepth: 1 },
  });
  assert.ok(tight.selectedFiles.length <= 2);
  assert.equal(tight.isTokenCountEstimated, true);
  assert.ok(tight.estimatedTokens <= 150);

  // 3) Orchestrator tool `query_code_index` supports Phase 2 `call` and `impact` kinds
  const callTool = await executeTool(projectId, 'query_code_index', { query: 'sumLineItems', kind: 'call' }, []);
  assert.equal(callTool.ok, true);
  assert.match(callTool.result, /src\/billing\.ts.*sumLineItems/);

  const impactTool = await executeTool(projectId, 'query_code_index', { query: 'src/math.ts', kind: 'impact' }, []);
  assert.equal(impactTool.ok, true);
  assert.match(impactTool.result, /src\/billing\.ts/);

  // 4) Graceful fallback when indexing is cancelled/unavailable on an unindexed project
  const emptyProjectId = `prj_p2fb_${crypto.randomUUID().slice(0, 8)}`;
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, apk_config_json) VALUES (?, ?, ?, 'web', 'TS', '{}')`,
    emptyProjectId,
    userId,
    'Fallback Project'
  );
  const aborted = new AbortController();
  aborted.abort();
  const fbRes = await buildOrchestratorContextAppendixAsync({
    projectId: emptyProjectId,
    query: 'anything',
    fileCountHint: 5,
    signal: aborted.signal,
  });
  assert.equal(fbRes.usedFallback, true, 'Cancelled cold indexing must fall back gracefully instead of throwing');
  assert.equal(fbRes.appendix, '');
});

// ── Benchmark: Real Measured AST Cold/Incremental Indexing, Memory, Query & Retrieval Latency ──
test('2.7 Real AST benchmark across medium (200 TS files) and large (1,000 TS files) repositories', () => {
  const buildTsRepo = (n: number) => {
    const out: Array<{ path: string; content: string; hash: string }> = [];
    for (let i = 0; i < n; i += 1) {
      const idx = String(i).padStart(4, '0');
      const prev = i > 0 ? String(i - 1).padStart(4, '0') : null;
      const imp = prev ? `import { compute_${prev}, type Payload_${prev} } from './mod_${prev}';\n` : '';
      const content = `${imp}export interface Payload_${idx} { id: string; step: number; }\nexport function compute_${idx}(p: Payload_${idx}): number {\n  return ${prev ? `compute_${prev}({ id: p.id, step: p.step - 1 }) + 1` : 'p.step'};\n}\n`;
      out.push({
        path: `src/modules/mod_${idx}.ts`,
        content,
        hash: crypto.createHash('sha256').update(content).digest('hex'),
      });
    }
    return out;
  };

  const results: Array<{
    files: number;
    coldMs: number;
    incr1FileMs: number;
    queryMs: number;
    retrieveMs: number;
    callEdges: number;
    reusedCount: number;
    heapDeltaMb: number;
  }> = [];

  for (const size of [200, 1000]) {
    const repo = buildTsRepo(size);
    const heapBefore = process.memoryUsage().heapUsed;
    const tCold0 = performance.now();
    const cold = indexProjectFiles(repo, { maxFiles: size, batchSize: 200 });
    const coldMs = performance.now() - tCold0;
    const heapAfter = process.memoryUsage().heapUsed;

    assert.equal(cold.astParsedCount, size);
    assert.ok((cold.astGraph?.callGraph.length || 0) >= size - 1);

    // Mutate 1 file for incremental benchmark
    const mutated = repo.map((f, i) =>
      i === size - 1
        ? {
            ...f,
            content: `${f.content}\nexport const benchVersion = 2;\n`,
            hash: crypto.createHash('sha256').update(`${f.hash}:v2`).digest('hex'),
          }
        : f
    );
    const tIncr0 = performance.now();
    const incr = indexProjectFiles(mutated, { maxFiles: size, batchSize: 200, previousIndex: cold });
    const incr1FileMs = performance.now() - tIncr0;
    assert.equal(incr.reusedCount, size - 1);

    const tQ0 = performance.now();
    const qHits = queryCodeIndex(incr, `compute_${String(size - 1).padStart(4, '0')}`, 'call');
    const queryMs = performance.now() - tQ0;
    assert.ok(qHits.length >= 1);

    const tRet0 = performance.now();
    const ret = retrieveIntelligentContext(
      {
        projectId: `bench_${size}`,
        architecture: {},
        decisions: [],
        errorFixes: [],
        codeIndex: incr,
        updatedAt: new Date().toISOString(),
      },
      {
        query: `compute_${String(size - 1).padStart(4, '0')} Payload`,
        targetFiles: [`src/modules/mod_${String(size - 1).padStart(4, '0')}.ts`],
        budget: { maxFiles: 8, maxSymbols: 24, maxTokensEstimated: 500, maxDependencyDepth: 2 },
      }
    );
    const retrieveMs = performance.now() - tRet0;
    assert.ok(ret.selectedFiles.length >= 2);
    assert.ok(ret.selectedFiles.length <= 8);

    results.push({
      files: size,
      coldMs: Math.round(coldMs * 10) / 10,
      incr1FileMs: Math.round(incr1FileMs * 10) / 10,
      queryMs: Math.round(queryMs * 10) / 10,
      retrieveMs: Math.round(retrieveMs * 10) / 10,
      callEdges: incr.astGraph?.callGraph.length || 0,
      reusedCount: incr.reusedCount || 0,
      heapDeltaMb: Math.round(((heapAfter - heapBefore) / (1024 * 1024)) * 10) / 10,
    });
  }

  console.log('[PHASE2_AST_BENCHMARK]', JSON.stringify(results));
});
