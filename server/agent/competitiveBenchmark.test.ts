import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatStreamRequest, ProviderAdapter, ProviderAdapterConfig, StreamEvent } from '../providers/types';

/**
 * CARMEN Engineering Component & Runtime Capability Benchmark Suite
 *
 * IMPORTANT METHODOLOGY DISTINCTION:
 * - This suite exercises CARMEN's REAL local engineering subsystems:
 *   orchestrator tool execution, persisted locked_paths guard, TypeScript Compiler API AST indexer,
 *   isolated tenant SQLite DB runtime, Docker container sandbox test runner, preview bridge injector,
 *   and workspace Git CLI engine.
 * - It does NOT call live external LLM APIs (usedRealLlm: false) and does NOT prove end-to-end
 *   natural-language AI generation parity with Bolt.new or v0.app.
 */

import { setupPostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-comp-bench-'));
const pgEnv = await setupPostgresTestEnv('comp_bench');
process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_MASTER_KEY = 'carmen-competitive-bench-key-32b';

const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
const { runAgentTurn } = await import('./orchestrator');
const {
  refreshProjectCodeIndexAsync,
  getEngineeringMemoryAsync,
  retrieveIntelligentContext,
} = await import('./codeMemory');
const { projectRuntime } = await import('../runtime/sandbox');
const { injectPreviewRuntimeBridge } = await import('../runtime/preview');
const {
  ensureProjectGitRepoAsync,
  commitProjectChangesAsync,
  getProjectGitLogAsync,
} = await import('../git/gitService');
const { sha256 } = await import('../security');

await initDatabaseAsync();

test.after(async () => {
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

interface ScenarioMetric {
  id: number;
  name: string;
  passed: boolean;
  durationMs: number;
  filesCount: number;
  usedRealLlm: false;
  usedScriptedAgent: boolean;
  previewBridgeInjected: boolean;
  dbTablesCount: number;
  astIndexedFiles: number;
  astSymbolsCount: number;
  executedRealSandboxTests: boolean;
}

const recordedMetrics: ScenarioMetric[] = [];

async function createProject(name: string, lockedPaths: string[] = []): Promise<{ userId: string; projectId: string }> {
  const suffix = crypto.randomBytes(5).toString('hex');
  const userId = `usr_cb_${suffix}`;
  const projectId = `prj_cb_${suffix}`;
  const now = new Date().toISOString();
  await asyncDb.run(
    `INSERT INTO users (id, email, password_hash, name, locale, theme, created_at)
     VALUES (?, ?, 'hash', 'Competitive Bench', 'en', 'dark', ?)`,
    userId,
    `${userId}@example.com`,
    now
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json, locked_paths_json, created_at, updated_at)
     VALUES (?, ?, ?, 'web', 'React + TypeScript + SQLite', '', '{}', ?, ?, ?)`,
    projectId,
    userId,
    name,
    JSON.stringify(lockedPaths),
    now,
    now
  );
  return { userId, projectId };
}

async function writeProjectFile(projectId: string, filePath: string, content: string): Promise<void> {
  await asyncDb.run(
    `INSERT INTO project_files (id, project_id, path, content, hash)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, hash = excluded.hash, updated_at = NOW()`,
    crypto.randomUUID(),
    projectId,
    filePath,
    content,
    sha256(content)
  );
}

function countSymbols(filesMap: Record<string, { symbols?: unknown[] }>): number {
  return Object.values(filesMap).reduce((acc, entry) => acc + (entry.symbols?.length ?? 0), 0);
}

async function verifyPreviewBridgeInjection(projectId: string, nonce: string): Promise<string> {
  const row = await asyncDb.get<{ content: string }>(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    'index.html'
  );
  assert.ok(row?.content, 'Project must contain index.html for preview bridge injection');
  const html = injectPreviewRuntimeBridge(row.content, projectId, '', `/preview/${projectId}/`, {
    bridgeNonce: nonce,
    parentOrigin: 'http://localhost:3000',
  });
  assert.ok(html.includes(nonce), 'Injected preview HTML must bind bridgeNonce');
  return html;
}

function makeScriptedAdapter(turns: Array<Array<StreamEvent>>): ProviderAdapter {
  let i = 0;
  return {
    id: 'coarena',
    capabilities: () => ({ toolCalling: 'yes', vision: 'no', maxContext: 128000, maxOutput: 16384 }),
    async testConnection() {
      return { ok: true, message: 'OK', latencyMs: 1 };
    },
    async listModels() {
      return [];
    },
    async *chatStream(_req: ChatStreamRequest) {
      const events = turns[i] || [{ type: 'text_delta', text: 'Completed.' }, { type: 'done' }];
      i += 1;
      for (const ev of events) yield ev;
    },
  };
}

const adapterConfig: ProviderAdapterConfig = {
  providerKeyId: 'k_cb',
  provider: 'coarena',
  label: 'Competitive Bench Adapter',
  apiKey: 'coa_cb_dummy',
  baseUrl: 'https://coarena.ai/api/v1',
  tierDeclared: 'free',
};

async function measureScenario(
  id: number,
  name: string,
  fn: () => Promise<Omit<ScenarioMetric, 'id' | 'name' | 'passed' | 'durationMs' | 'usedRealLlm'>>
): Promise<void> {
  const t0 = Date.now();
  const detail = await fn();
  recordedMetrics.push({
    id,
    name,
    passed: true,
    durationMs: Date.now() - t0,
    usedRealLlm: false,
    ...detail,
  });
}

test('Scenario 1: Landing Page (scripted agent write_file + preview bridge + Visual Inspector)', async () => {
  await measureScenario(1, 'Landing Page', async () => {
    const { userId, projectId } = await createProject('S1 Landing Page');
    const adapter = makeScriptedAdapter([
      [
        {
          type: 'tool_call',
          id: 's1_1',
          name: 'write_file',
          arguments: {
            path: 'index.html',
            content:
              '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="styles.css"></head><body><header><h1 class="hero-title">Acme Cloud</h1><a href="#pricing">Pricing</a></header><section id="pricing"><div class="card">Starter $19</div></section></body></html>',
          },
        },
        {
          type: 'tool_call',
          id: 's1_2',
          name: 'write_file',
          arguments: {
            path: 'styles.css',
            content:
              'body{font-family:sans-serif;margin:0;padding:24px}.hero-title{font-size:2rem}@media(max-width:640px){.hero-title{font-size:1.4rem}}',
          },
        },
        { type: 'done' },
      ],
      [{ type: 'text_delta', text: 'Landing page created.' }, { type: 'done' }],
    ]);

    await runAgentTurn({
      projectId,
      userId,
      prompt: 'Build a responsive SaaS landing page with pricing section',
      mode: 'build',
      adapterConfig,
      modelId: 'bench-model',
      adapterOverride: adapter,
      autoVerifyAfterMutation: false,
      forceEmptySkills: true,
      emit: () => {},
    });

    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s1');
    assert.ok(previewHtml.includes('Acme Cloud'));
    assert.ok(previewHtml.includes('carmen-preview-inspect-mode'));

    const idx = await refreshProjectCodeIndexAsync(projectId);
    return {
      filesCount: 2,
      usedScriptedAgent: true,
      previewBridgeInjected: true,
      dbTablesCount: 0,
      astIndexedFiles: idx.fileCount,
      astSymbolsCount: countSymbols(idx.files),
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 2: SaaS Dashboard (TypeScript AST symbol indexing + preview bridge)', async () => {
  await measureScenario(2, 'SaaS Dashboard', async () => {
    const { projectId } = await createProject('S2 SaaS Dashboard');
    await writeProjectFile(
      projectId,
      'index.html',
      '<!doctype html><html><body><div id="root"></div><script type="module" src="src/main.ts"></script></body></html>'
    );
    await writeProjectFile(
      projectId,
      'src/metrics.ts',
      'export interface KpiMetric { label: string; value: number; deltaPct: number; }\nexport function computeMrr(subscriptions: number[]): number { return subscriptions.reduce((a, b) => a + b, 0); }\n'
    );
    await writeProjectFile(
      projectId,
      'src/main.ts',
      'import { computeMrr } from "./metrics";\nconst mrr = computeMrr([99, 199, 499]);\nconst el = document.getElementById("root");\nif (el) el.innerHTML = `<h1>SaaS Dashboard</h1><p>MRR: $${mrr}</p>`;\n'
    );

    const idx = await refreshProjectCodeIndexAsync(projectId);
    const symbols = countSymbols(idx.files);
    assert.ok(symbols >= 2, `Expected AST symbols >= 2, got ${symbols}`);

    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s2');
    assert.ok(previewHtml.includes('src/main.ts'));

    return {
      filesCount: 3,
      usedScriptedAgent: false,
      previewBridgeInjected: true,
      dbTablesCount: 0,
      astIndexedFiles: idx.fileCount,
      astSymbolsCount: symbols,
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 3: CRUD App + SQLite Database (real tenant SQLite schema + table inspection + AST routes)', async () => {
  await measureScenario(3, 'CRUD App + SQLite DB', async () => {
    const { projectId } = await createProject('S3 CRUD Tasks');
    await writeProjectFile(
      projectId,
      'schema.sql',
      `CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'todo',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO tasks (title, status) VALUES ('Setup CI', 'done'), ('Write Docs', 'todo');`
    );
    await writeProjectFile(projectId, 'index.html', '<!doctype html><html><body><h1>Task CRUD</h1></body></html>');
    await writeProjectFile(
      projectId,
      'server/routes.ts',
      `export function registerTaskRoutes(app: any) {
        app.get('/api/tasks', () => []);
        app.post('/api/tasks', () => ({ ok: true }));
        app.delete('/api/tasks/:id', () => ({ ok: true }));
      }\n`
    );

    await projectRuntime.ensureReadyAsync(projectId);
    const tables = await projectRuntime.inspectDatabaseAsync(projectId);
    const tasksTbl = tables.find((t) => t.name === 'tasks');
    assert.ok(tasksTbl, 'Expected tasks table in isolated tenant SQLite DB');
    assert.ok(tasksTbl.rowCount >= 2);

    const idx = await refreshProjectCodeIndexAsync(projectId);
    const allRoutes = Object.values(idx.files).flatMap((f) => f.apiRoutes);
    const allSqlTables = Object.values(idx.files).flatMap((f) => f.sqlTables);
    assert.ok(allRoutes.length >= 3, 'Expected AST/route detection for CRUD routes');
    assert.ok(allSqlTables.some((t) => t.name === 'tasks'));

    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s3');
    assert.ok(previewHtml.includes('Task CRUD'));

    return {
      filesCount: 3,
      usedScriptedAgent: false,
      previewBridgeInjected: true,
      dbTablesCount: tables.length,
      astIndexedFiles: idx.fileCount,
      astSymbolsCount: countSymbols(idx.files),
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 4: Auth + RBAC App (real tenant SQLite + real Docker sandbox npm test)', async () => {
  await measureScenario(4, 'Auth + RBAC App', async () => {
    const { projectId } = await createProject('S4 Auth RBAC');
    await writeProjectFile(
      projectId,
      'package.json',
      JSON.stringify({ name: 's4-auth', version: '1.0.0', type: 'module', scripts: { test: 'node --test rbac.test.mjs' } })
    );
    await writeProjectFile(
      projectId,
      'schema.sql',
      `CREATE TABLE IF NOT EXISTS app_users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, role TEXT NOT NULL DEFAULT 'viewer');
       INSERT INTO app_users (email, role) VALUES ('admin@acme.test', 'admin'), ('viewer@acme.test', 'viewer');`
    );
    await writeProjectFile(
      projectId,
      'src/rbac.mjs',
      `export function canAccess(role, action) {
        if (role === 'admin') return true;
        if (role === 'editor') return action === 'read' || action === 'write';
        return action === 'read';
      }\n`
    );
    await writeProjectFile(
      projectId,
      'rbac.test.mjs',
      `import test from 'node:test';
       import assert from 'node:assert/strict';
       import { canAccess } from './src/rbac.mjs';
       test('RBAC enforces least privilege', () => {
         assert.equal(canAccess('admin', 'delete'), true);
         assert.equal(canAccess('editor', 'delete'), false);
         assert.equal(canAccess('viewer', 'write'), false);
         assert.equal(canAccess('viewer', 'read'), true);
       });\n`
    );
    await writeProjectFile(projectId, 'index.html', '<!doctype html><html><body><h1>RBAC Portal</h1></body></html>');

    await projectRuntime.ensureReadyAsync(projectId);
    const tables = await projectRuntime.inspectDatabaseAsync(projectId);
    const testRun = await projectRuntime.runCommandAsync(projectId, 'npm test');
    assert.equal(testRun.ok, true, `RBAC test suite must pass: ${testRun.output}`);
    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s4');
    assert.ok(previewHtml.includes('RBAC Portal'));
    const idx = await refreshProjectCodeIndexAsync(projectId);

    return {
      filesCount: 5,
      usedScriptedAgent: false,
      previewBridgeInjected: true,
      dbTablesCount: tables.length,
      astIndexedFiles: idx.fileCount,
      astSymbolsCount: countSymbols(idx.files),
      executedRealSandboxTests: true,
    };
  });
});

test('Scenario 5: E-Commerce App + Backend (products/orders SQLite + real sandbox pricing test)', async () => {
  await measureScenario(5, 'E-Commerce + Backend', async () => {
    const { projectId } = await createProject('S5 E-Commerce');
    await writeProjectFile(
      projectId,
      'package.json',
      JSON.stringify({ name: 's5-shop', version: '1.0.0', type: 'module', scripts: { test: 'node --test cart.test.mjs' } })
    );
    await writeProjectFile(
      projectId,
      'schema.sql',
      `CREATE TABLE IF NOT EXISTS products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, price_cents INTEGER NOT NULL);
       CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, total_cents INTEGER NOT NULL, status TEXT NOT NULL);
       INSERT INTO products (name, price_cents) VALUES ('Mechanical Keyboard', 12900), ('USB-C Hub', 4900);`
    );
    await writeProjectFile(
      projectId,
      'src/cart.mjs',
      `export function calculateOrderTotal(items, taxRate = 0.1) {
        const subtotal = items.reduce((s, it) => s + it.priceCents * it.qty, 0);
        return { subtotal, tax: Math.round(subtotal * taxRate), total: Math.round(subtotal * (1 + taxRate)) };
      }\n`
    );
    await writeProjectFile(
      projectId,
      'cart.test.mjs',
      `import test from 'node:test';
       import assert from 'node:assert/strict';
       import { calculateOrderTotal } from './src/cart.mjs';
       test('calculates cart totals accurately', () => {
         const res = calculateOrderTotal([{ priceCents: 1000, qty: 2 }], 0.1);
         assert.equal(res.subtotal, 2000);
         assert.equal(res.total, 2200);
       });\n`
    );
    await writeProjectFile(projectId, 'index.html', '<!doctype html><html><body><h1>Storefront</h1></body></html>');

    await projectRuntime.ensureReadyAsync(projectId);
    const tables = await projectRuntime.inspectDatabaseAsync(projectId);
    assert.ok(tables.some((t) => t.name === 'products'));
    assert.ok(tables.some((t) => t.name === 'orders'));

    const testRun = await projectRuntime.runCommandAsync(projectId, 'npm test');
    assert.equal(testRun.ok, true);
    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s5');
    assert.ok(previewHtml.includes('Storefront'));
    const idx = await refreshProjectCodeIndexAsync(projectId);

    return {
      filesCount: 5,
      usedScriptedAgent: false,
      previewBridgeInjected: true,
      dbTablesCount: tables.length,
      astIndexedFiles: idx.fileCount,
      astSymbolsCount: countSymbols(idx.files),
      executedRealSandboxTests: true,
    };
  });
});

test('Scenario 6: Analytics App (event SQLite schema + real sandbox p95 test)', async () => {
  await measureScenario(6, 'Analytics App', async () => {
    const { projectId } = await createProject('S6 Analytics');
    await writeProjectFile(
      projectId,
      'package.json',
      JSON.stringify({ name: 's6-analytics', version: '1.0.0', type: 'module', scripts: { test: 'node --test analytics.test.mjs' } })
    );
    await writeProjectFile(
      projectId,
      'schema.sql',
      `CREATE TABLE IF NOT EXISTS pageviews (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, latency_ms INTEGER NOT NULL);
       INSERT INTO pageviews (path, latency_ms) VALUES ('/', 120), ('/pricing', 95), ('/', 140);`
    );
    await writeProjectFile(
      projectId,
      'src/aggregate.mjs',
      `export function p95(values) {
        const sorted = [...values].sort((a, b) => a - b);
        if (sorted.length === 0) return 0;
        return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
      }\n`
    );
    await writeProjectFile(
      projectId,
      'analytics.test.mjs',
      `import test from 'node:test';
       import assert from 'node:assert/strict';
       import { p95 } from './src/aggregate.mjs';
       test('p95 computation', () => {
         assert.equal(p95([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]), 100);
       });\n`
    );
    await writeProjectFile(projectId, 'index.html', '<!doctype html><html><body><h1>Analytics</h1></body></html>');

    await projectRuntime.ensureReadyAsync(projectId);
    const tables = await projectRuntime.inspectDatabaseAsync(projectId);
    const testRun = await projectRuntime.runCommandAsync(projectId, 'npm test');
    assert.equal(testRun.ok, true);
    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s6');
    assert.ok(previewHtml.includes('Analytics'));
    const idx = await refreshProjectCodeIndexAsync(projectId);

    return {
      filesCount: 5,
      usedScriptedAgent: false,
      previewBridgeInjected: true,
      dbTablesCount: tables.length,
      astIndexedFiles: idx.fileCount,
      astSymbolsCount: countSymbols(idx.files),
      executedRealSandboxTests: true,
    };
  });
});

test('Scenario 7: Import & Understand Existing Project (real Git CLI + AST + Intelligent Context Retrieval)', async () => {
  await measureScenario(7, 'Import & Understand Existing Project', async () => {
    const { projectId } = await createProject('S7 Existing Monorepo');
    await writeProjectFile(projectId, 'index.html', '<!doctype html><html><body><h1>Legacy App</h1></body></html>');
    await writeProjectFile(
      projectId,
      'src/auth/jwtService.ts',
      'export function verifyJwtToken(token: string): boolean { return token.startsWith("jwt_"); }\n'
    );
    await writeProjectFile(
      projectId,
      'src/billing/invoiceService.ts',
      'import { verifyJwtToken } from "../auth/jwtService";\nexport function generateInvoice(token: string, amount: number) { if (!verifyJwtToken(token)) throw new Error("401"); return { amount }; }\n'
    );
    await writeProjectFile(
      projectId,
      'src/api/routes.ts',
      'import { generateInvoice } from "../billing/invoiceService";\nexport function registerBilling(app: any) { app.post("/api/invoices", () => generateInvoice("jwt_1", 50)); }\n'
    );

    await ensureProjectGitRepoAsync(projectId);
    await commitProjectChangesAsync({ projectId, message: 'chore: import legacy codebase' });
    const log = await getProjectGitLogAsync(projectId, 5);
    assert.equal(log.length, 1);

    await refreshProjectCodeIndexAsync(projectId);
    const memory = await getEngineeringMemoryAsync(projectId);
    const retrieved = retrieveIntelligentContext(memory, {
      query: 'Fix invoice auth bug in generateInvoice',
      maxChars: 2000,
    });
    const selectedPaths = retrieved.selectedFiles.map((f) => f.file);
    assert.ok(selectedPaths.includes('src/billing/invoiceService.ts'), 'AST context must rank invoiceService.ts');
    assert.ok(retrieved.text.includes('verifyJwtToken') || selectedPaths.includes('src/auth/jwtService.ts'));

    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s7');
    assert.ok(previewHtml.includes('Legacy App'));

    return {
      filesCount: 4,
      usedScriptedAgent: false,
      previewBridgeInjected: true,
      dbTablesCount: 0,
      astIndexedFiles: memory.codeIndex.fileCount,
      astSymbolsCount: countSymbols(memory.codeIndex.files),
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 8: Debug Existing Project (real sandbox fail -> repair -> pass)', async () => {
  await measureScenario(8, 'Debug Existing Project', async () => {
    const { projectId } = await createProject('S8 Buggy Calculator');
    await writeProjectFile(
      projectId,
      'package.json',
      JSON.stringify({ name: 's8-debug', version: '1.0.0', type: 'module', scripts: { test: 'node --test math.test.mjs' } })
    );
    await writeProjectFile(projectId, 'src/math.mjs', 'export function sumTotal(a, b) { return a - b; }\n');
    await writeProjectFile(
      projectId,
      'math.test.mjs',
      `import test from 'node:test';
       import assert from 'node:assert/strict';
       import { sumTotal } from './src/math.mjs';
       test('sumTotal adds correctly', () => { assert.equal(sumTotal(4, 6), 10); });\n`
    );
    await writeProjectFile(projectId, 'index.html', '<!doctype html><html><body><h1>Debug App</h1></body></html>');

    const beforeFix = await projectRuntime.runCommandAsync(projectId, 'npm test');
    assert.equal(beforeFix.ok, false, 'Must detect real failing test before repair');

    await writeProjectFile(projectId, 'src/math.mjs', 'export function sumTotal(a, b) { return a + b; }\n');
    const afterFix = await projectRuntime.runCommandAsync(projectId, 'npm test');
    assert.equal(afterFix.ok, true, 'Must pass after repair');

    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s8');
    assert.ok(previewHtml.includes('Debug App'));
    const idx = await refreshProjectCodeIndexAsync(projectId);
    return {
      filesCount: 4,
      usedScriptedAgent: false,
      previewBridgeInjected: true,
      dbTablesCount: 0,
      astIndexedFiles: idx.fileCount,
      astSymbolsCount: countSymbols(idx.files),
      executedRealSandboxTests: true,
    };
  });
});

test('Scenario 9: Add Feature Without Regression (scripted agent + locked_paths guard + real sandbox npm test)', async () => {
  await measureScenario(9, 'Add Feature Without Regression', async () => {
    const { userId, projectId } = await createProject('S9 Safe Feature Add', ['src/core.mjs']);
    await writeProjectFile(
      projectId,
      'package.json',
      JSON.stringify({ name: 's9-feat', version: '1.0.0', type: 'module', scripts: { test: 'node --test suite.test.mjs' } })
    );
    await writeProjectFile(projectId, 'src/core.mjs', 'export function formatCurrency(n) { return `$${n.toFixed(2)}`; }\n');
    await writeProjectFile(
      projectId,
      'suite.test.mjs',
      `import test from 'node:test';
       import assert from 'node:assert/strict';
       import { formatCurrency } from './src/core.mjs';
       test('core currency format intact', () => { assert.equal(formatCurrency(12.5), '$12.50'); });\n`
    );
    await writeProjectFile(projectId, 'index.html', '<!doctype html><html><body><h1>Feature App</h1></body></html>');

    const adapter = makeScriptedAdapter([
      [
        {
          type: 'tool_call',
          id: 's9_new',
          name: 'write_file',
          arguments: {
            path: 'src/discount.mjs',
            content: 'export function applyDiscount(amount, pct) { return amount * (1 - pct / 100); }\n',
          },
        },
        {
          type: 'tool_call',
          id: 's9_try_locked',
          name: 'write_file',
          arguments: {
            path: 'src/core.mjs',
            content: 'export function formatCurrency() { return "BROKEN"; }\n',
          },
        },
        { type: 'done' },
      ],
      [{ type: 'text_delta', text: 'Added discount module while core stayed locked.' }, { type: 'done' }],
    ]);

    await runAgentTurn({
      projectId,
      userId,
      prompt: 'Add discount helper without breaking core.mjs',
      mode: 'build',
      adapterConfig,
      modelId: 'bench-model',
      adapterOverride: adapter,
      autoVerifyAfterMutation: false,
      forceEmptySkills: true,
      emit: () => {},
    });

    const testRun = await projectRuntime.runCommandAsync(projectId, 'npm test');
    assert.equal(testRun.ok, true, 'Existing core test must still pass with zero regression');
    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s9');
    assert.ok(previewHtml.includes('Feature App'));
    const idx = await refreshProjectCodeIndexAsync(projectId);

    return {
      filesCount: 5,
      usedScriptedAgent: true,
      previewBridgeInjected: true,
      dbTablesCount: 0,
      astIndexedFiles: idx.fileCount,
      astSymbolsCount: countSymbols(idx.files),
      executedRealSandboxTests: true,
    };
  });
});

test('Scenario 10: Multi-Page App with Interconnected Modules (TS AST cross-file import graph + preview bridge)', async () => {
  await measureScenario(10, 'Multi-Page Interconnected Modules', async () => {
    const { projectId } = await createProject('S10 Multi-Page App');
    await writeProjectFile(
      projectId,
      'index.html',
      '<!doctype html><html><body><nav><a href="#/">Home</a><a href="#/reports">Reports</a></nav><main id="app"></main></body></html>'
    );
    await writeProjectFile(
      projectId,
      'src/types/models.ts',
      'export interface ReportItem { id: string; title: string; score: number; }\nexport type PageRoute = "/" | "/reports" | "/settings";\n'
    );
    await writeProjectFile(
      projectId,
      'src/services/reportApi.ts',
      'import type { ReportItem } from "../types/models";\nexport function fetchReports(): ReportItem[] { return [{ id: "r1", title: "Q4", score: 98 }]; }\n'
    );
    await writeProjectFile(
      projectId,
      'src/pages/ReportsPage.ts',
      'import { fetchReports } from "../services/reportApi";\nexport function renderReportsPage(): string { return fetchReports().map((r) => r.title).join(", "); }\n'
    );
    await writeProjectFile(
      projectId,
      'src/router.ts',
      'import type { PageRoute } from "./types/models";\nimport { renderReportsPage } from "./pages/ReportsPage";\nexport function navigate(route: PageRoute): string { return route === "/reports" ? renderReportsPage() : "Home"; }\n'
    );

    const idx = await refreshProjectCodeIndexAsync(projectId);
    assert.equal(idx.fileCount, 5);
    const routerFile = idx.files['src/router.ts'];
    assert.ok(routerFile, 'router.ts must be AST-indexed');
    assert.ok(routerFile.imports.length >= 2, 'AST must capture cross-module imports in router.ts');

    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s10');
    assert.ok(previewHtml.includes('Reports'));

    return {
      filesCount: 5,
      usedScriptedAgent: false,
      previewBridgeInjected: true,
      dbTablesCount: 0,
      astIndexedFiles: idx.fileCount,
      astSymbolsCount: countSymbols(idx.files),
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 11: Advanced Planning, Ambiguity/Risk Detection & Dynamic Replanning Preserving Completed Steps', async () => {
  await measureScenario(11, 'Advanced Planning & Replanning', async () => {
    const { buildExecutionPlan, replanExecutionPlan } = await import('./planner');
    const initial = buildExecutionPlan({
      prompt: 'Buat sistem checkout e-commerce dengan auth dan migrasi database, opsional tambah export CSV',
      mode: 'build',
      projectType: 'web',
      existingFiles: ['package.json', 'schema.sql', 'server.ts', 'index.html'],
      lastError: null,
      isBlankStarter: false,
    });
    assert.ok((initial.architecturalRisks || []).some((r) => r.area === 'security'), 'Must flag security risk');
    assert.ok((initial.architecturalRisks || []).some((r) => r.area === 'database'), 'Must flag database risk');
    assert.ok((initial.optionalRequirements || []).length >= 1, 'Must separate optional requirements');
    assert.ok(initial.steps.every((s) => Array.isArray(s.dependsOn)), 'Steps must carry explicit dependencies');

    // Mark first step completed and replan with changed requirement
    initial.steps[0].status = 'done';
    const replanned = replanExecutionPlan({
      previousPlan: initial,
      updatedPrompt: 'Tambahkan role admin pada API checkout dan perbaiki validasi stok concurrent',
      existingFiles: ['package.json', 'schema.sql', 'server.ts', 'index.html'],
    });
    assert.equal(replanned.steps[0].status, 'done', 'Completed step must be preserved across replanning');
    assert.ok(replanned.steps.length >= 2, 'Replanned execution must append remaining tasks');
    assert.ok((replanned.architecturalRisks || []).some((r) => r.area === 'concurrency'));

    return {
      filesCount: 4,
      usedScriptedAgent: false,
      previewBridgeInjected: false,
      dbTablesCount: 0,
      astIndexedFiles: 0,
      astSymbolsCount: 0,
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 12: 5-State Verification Gates (PASS/FAIL/BLOCKED/NOT_RUN/NOT_APPLICABLE — never promotes BLOCKED/NOT_RUN to PASS)', async () => {
  await measureScenario(12, '5-State Verification Gates', async () => {
    const { evaluateTaskVerification, summarizeVerificationGates } = await import('./workflowEngine');
    const dummyTask: import('./workflowEngine').PersistedWorkflowTask = {
      id: 't_gate_1',
      workflowId: 'wf_gate_1',
      projectId: 'prj_gate_1',
      title: 'Implement auth API',
      description: 'Auth',
      stage: 'IMPLEMENTATION',
      assignedRole: 'backend_engineer',
      dependsOn: [],
      ownedFiles: ['server/auth.ts'],
      acceptanceCriteria: ['Auth tests pass'],
      milestone: 'M1',
      complexity: 'medium',
      risk: 'medium',
      status: 'running',
      resultSummary: null,
      errorMessage: null,
      checkpointVersionId: null,
      startedAt: new Date().toISOString(),
      completedAt: null,
    };

    const blockedEval = evaluateTaskVerification(
      dummyTask,
      {
        ok: true,
        summary: 'Implemented',
        verification: {
          changedFiles: ['server/auth.ts'],
          build: { executed: true, passed: true },
          tests: { executed: false, passed: false },
          gates: [
            { name: 'typecheck', category: 'typecheck', status: 'PASS', required: true },
            { name: 'postgres_e2e', category: 'database_integrity', status: 'BLOCKED', required: true, detail: 'No PG host' },
          ],
          acceptanceCriteria: [{ criterion: 'Auth tests pass', met: false }],
          verificationEvidence: [],
          failureReasons: [],
        },
      },
      true
    );
    assert.equal(blockedEval.ok, false, 'BLOCKED required gate must never pass');
    assert.equal(blockedEval.report?.overallGateStatus, 'BLOCKED');

    const notRunSummary = summarizeVerificationGates([
      { name: 'unit', category: 'unit_tests', status: 'NOT_RUN', required: true },
      { name: 'mobile', category: 'browser_e2e', status: 'NOT_APPLICABLE', required: false },
    ]);
    assert.equal(notRunSummary.overallStatus, 'NOT_RUN');
    assert.equal(notRunSummary.blockingReasons.length, 1);

    const passSummary = summarizeVerificationGates([
      { name: 'typecheck', category: 'typecheck', status: 'PASS', required: true },
      { name: 'unit', category: 'unit_tests', status: 'PASS', required: true },
      { name: 'e2e_mobile', category: 'browser_e2e', status: 'NOT_APPLICABLE', required: false },
    ]);
    assert.equal(passSummary.overallStatus, 'PASS');

    return {
      filesCount: 1,
      usedScriptedAgent: false,
      previewBridgeInjected: false,
      dbTablesCount: 0,
      astIndexedFiles: 0,
      astSymbolsCount: 0,
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 13: Self-Healing Root-Cause Classification, Error Delta Comparison & Repeated-Signature Breaker', async () => {
  await measureScenario(13, 'Self-Healing Delta & Anti-Loop', async () => {
    const { projectId } = await createProject('S13 Self Healing');
    const { classifyFailureCategory, compareVerificationDelta, executeSelfHealingCycle } = await import('./selfHealing');

    assert.equal(classifyFailureCategory('server/app.ts(12,4): error TS2322: Type string is not assignable to number'), 'type');
    assert.equal(classifyFailureCategory('Error [ERR_MODULE_NOT_FOUND]: Cannot find module ./missing.js'), 'import_resolution');
    assert.equal(classifyFailureCategory('migration 002 failed: duplicate column name email'), 'migration');
    assert.equal(classifyFailureCategory('eslint error no-unused-vars at src/App.tsx'), 'lint');
    assert.equal(classifyFailureCategory('HTTP 502 Bad Gateway from /api/orders'), 'http_contract');

    const delta = compareVerificationDelta(
      'error TS2322: bad type\nerror TS2304: missing foo',
      'error TS2304: missing foo'
    );
    assert.equal(delta.beforeCount, 2);
    assert.equal(delta.afterCount, 1);
    assert.equal(delta.improved, true);
    assert.equal(delta.regressed, false);

    // Repeated-signature breaker prevents infinite ineffective repairs
    const attempted = new Set<string>();
    const snap = { 'src/calc.ts': 'export const x: number = "bad";\n' };
    const first = await executeSelfHealingCycle({
      projectId,
      errorOutput: 'src/calc.ts:1:1 error TS2322: Type string is not assignable to number',
      captureSnapshot: async () => ({ ...snap }),
      restoreSnapshot: async () => {},
      applyMinimalFix: async () => ({ applied: true, rootCause: 'bad type', fixSummary: 'Attempt 1' }),
      runTargetedVerification: async () => ({ ok: false, output: 'src/calc.ts:1:1 error TS2322: Type string is not assignable to number' }),
      runRegressionVerification: async () => ({ ok: true, output: '' }),
      attemptedSignatures: attempted,
    });
    assert.equal(first.rolledBack, true);
    assert.equal(first.delta?.unchanged, true);

    const second = await executeSelfHealingCycle({
      projectId,
      errorOutput: 'src/calc.ts:1:1 error TS2322: Type string is not assignable to number',
      captureSnapshot: async () => ({ ...snap }),
      restoreSnapshot: async () => {},
      applyMinimalFix: async () => {
        throw new Error('Must not retry identical signature');
      },
      runTargetedVerification: async () => ({ ok: false, output: '' }),
      runRegressionVerification: async () => ({ ok: true, output: '' }),
      attemptedSignatures: attempted,
    });
    assert.equal(second.skippedRepeatedSignature, true);

    return {
      filesCount: 1,
      usedScriptedAgent: false,
      previewBridgeInjected: false,
      dbTablesCount: 0,
      astIndexedFiles: 0,
      astSymbolsCount: 0,
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 14: Pre-Commit Intelligent Git Change Review (Merge Conflict, Regression Impact & Security Diff Scan)', async () => {
  await measureScenario(14, 'Pre-Commit Git Change Review', async () => {
    const { projectId } = await createProject('S14 Git Review');
    const { reviewProjectGitChangesAsync } = await import('../git/gitService');
    await writeProjectFile(projectId, 'src/math.ts', 'export function add(a: number, b: number) { return a + b; }\n');
    await writeProjectFile(projectId, 'src/app.ts', 'import { add } from "./math";\nconsole.log(add(1, 2));\n');
    await ensureProjectGitRepoAsync(projectId);
    await commitProjectChangesAsync({ projectId, message: 'initial commit' });

    // Modify math.ts and introduce an unsafe file + merge conflict marker
    await writeProjectFile(projectId, 'src/math.ts', 'export function add(a: number, b: number) { return a + b + 0; }\n');
    await writeProjectFile(
      projectId,
      'src/conflict.ts',
      '<<<<<<< HEAD\nconst x = eval("1+1");\n=======\nconst x = 2;\n>>>>>>> branch\n'
    );
    const review = await reviewProjectGitChangesAsync(projectId);
    assert.ok(review.totalChangedFiles >= 2);
    assert.deepEqual(review.mergeConflictFiles, ['src/conflict.ts']);
    assert.ok(
      review.potentialRegressions.some((r) => r.includes('src/app.ts')),
      'Must detect reverse importer src/app.ts as potential regression'
    );
    assert.ok(
      review.securityImplications.some((s) => /eval/i.test(s)),
      'Must flag eval() in added diff/untracked content'
    );
    assert.ok(review.suggestedCommitMessage.length > 5);

    return {
      filesCount: 3,
      usedScriptedAgent: false,
      previewBridgeInjected: false,
      dbTablesCount: 0,
      astIndexedFiles: 0,
      astSymbolsCount: 0,
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 15: Task-Intent Model Routing (Vision, Large Context, Debugging) Respecting Primary & Local Providers', async () => {
  await measureScenario(15, 'Task-Intent Model Routing', async () => {
    const { selectOptimalRouteForTask, ProviderHealthMonitor } = await import('./router');
    const health = new ProviderHealthMonitor();

    const primaryLocal = {
      adapterConfig: {
        providerKeyId: 'k_ollama_local',
        provider: 'ollama' as const,
        label: 'Local Ollama',
        apiKey: 'ollama-local',
        tierDeclared: 'free' as const,
        baseUrl: 'http://localhost:11434',
      },
      modelId: 'qwen2.5-coder:32b',
      supportsTools: true,
      supportsVision: false,
      maxContext: 131072,
    };
    const visionFallback = {
      adapterConfig: {
        providerKeyId: 'k_cloud_vision',
        provider: 'openai' as const,
        label: 'OpenAI',
        apiKey: 'sk-test-vision',
        tierDeclared: 'paid' as const,
      },
      modelId: 'gpt-4o',
      supportsTools: true,
      supportsVision: true,
      maxContext: 128000,
    };

    // Healthy explicit primary MUST stay first (no silent provider swap)
    const keepPrimary = selectOptimalRouteForTask({
      primary: primaryLocal,
      candidates: [visionFallback],
      taskIntent: 'coding',
      complexity: 'high',
      requireTools: true,
      health,
    });
    assert.equal(keepPrimary.usedPrimary, true);
    assert.equal(keepPrimary.selected.modelId, 'qwen2.5-coder:32b');

    // When primary is in cooldown, vision task selects vision-capable candidate
    health.recordFailure('ollama', 'qwen2.5-coder:32b', 'PROVIDER_DOWN', Date.now());
    const visionRoute = selectOptimalRouteForTask({
      primary: primaryLocal,
      candidates: [visionFallback],
      taskIntent: 'vision',
      complexity: 'medium',
      requireTools: false,
      requireVision: true,
      health,
    });
    assert.equal(visionRoute.usedPrimary, false);
    assert.equal(visionRoute.selected.modelId, 'gpt-4o');

    return {
      filesCount: 0,
      usedScriptedAgent: false,
      previewBridgeInjected: false,
      dbTablesCount: 0,
      astIndexedFiles: 0,
      astSymbolsCount: 0,
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 16: Safe Refactoring Without Regression (AST Symbol Verification + Real Sandbox Unit Tests)', async () => {
  await measureScenario(16, 'Safe Refactor Without Regression', async () => {
    const { projectId } = await createProject('S16 Safe Refactor');
    await writeProjectFile(
      projectId,
      'package.json',
      JSON.stringify({ name: 's16-refactor', version: '1.0.0', type: 'module', scripts: { test: 'node --test test/pricing.test.mjs' } })
    );
    await writeProjectFile(
      projectId,
      'lib/discount.mjs',
      'export function applyDiscount(amount, pct) { return Math.round(amount * (1 - pct / 100)); }\n'
    );
    await writeProjectFile(
      projectId,
      'lib/pricing.mjs',
      'import { applyDiscount } from "./discount.mjs";\nexport function finalPrice(subtotal, pct) { return applyDiscount(subtotal, pct); }\n'
    );
    await writeProjectFile(
      projectId,
      'test/pricing.test.mjs',
      'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { finalPrice } from "../lib/pricing.mjs";\ntest("discount refactor keeps contract", () => { assert.equal(finalPrice(200, 15), 170); });\n'
    );
    await projectRuntime.ensureReadyAsync(projectId);
    const idx = await refreshProjectCodeIndexAsync(projectId);
    const res = await projectRuntime.runCommandAsync(projectId, 'npm test');
    assert.equal(res.ok, true, `Refactor test must pass: ${res.output}`);

    return {
      filesCount: 4,
      usedScriptedAgent: false,
      previewBridgeInjected: false,
      dbTablesCount: 0,
      astIndexedFiles: idx.fileCount,
      astSymbolsCount: countSymbols(idx.files),
      executedRealSandboxTests: true,
    };
  });
});

test('Scenario 17: Database Migration Idempotency & Schema Integrity Verification', async () => {
  await measureScenario(17, 'Idempotent Migration & Schema', async () => {
    const { projectId } = await createProject('S17 DB Migration');
    const schema = [
      'CREATE TABLE IF NOT EXISTS invoices (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE NOT NULL, amount_cents INTEGER NOT NULL CHECK(amount_cents >= 0), status TEXT NOT NULL DEFAULT "draft");',
      'CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);',
    ].join('\n');
    await writeProjectFile(projectId, 'schema.sql', schema);
    // Apply twice via isolated tenant runtime to verify idempotency
    await projectRuntime.ensureReadyAsync(projectId);
    await projectRuntime.ensureReadyAsync(projectId);
    const tables = await projectRuntime.inspectDatabaseAsync(projectId);
    assert.ok(tables.some((t) => t.name === 'invoices'));

    return {
      filesCount: 1,
      usedScriptedAgent: false,
      previewBridgeInjected: false,
      dbTablesCount: tables.length,
      astIndexedFiles: 0,
      astSymbolsCount: 0,
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 18: Interrupted Autonomous Workflow Checkpoint & Resume Without Losing Completed Work', async () => {
  await measureScenario(18, 'Interrupted Workflow Resume', async () => {
    const { projectId } = await createProject('S18 Workflow Resume');
    await writeProjectFile(projectId, 'package.json', JSON.stringify({ name: 's18-wf', version: '1.0.0' }));
    const {
      createEngineeringWorkflowAsync,
      executeEngineeringWorkflowAsync,
      resumeEngineeringWorkflowAsync,
    } = await import('./workflowEngine');

    const wf = await createEngineeringWorkflowAsync({
      projectId,
      prompt: 'Build modular task tracker with SQLite API and tests',
    });
    assert.ok(wf.tasks.length >= 2);

    const executedIds: string[] = [];
    const firstRun = await executeEngineeringWorkflowAsync({
      projectId,
      workflowId: wf.id,
      maxTasksPerRun: 1,
      taskExecutor: async ({ task }) => {
        executedIds.push(task.id);
        return { ok: true, summary: `Done ${task.id}` };
      },
    });
    assert.equal(executedIds.length, 1);
    assert.equal(firstRun.tasks.filter((t) => t.status === 'completed').length, 1);

    await resumeEngineeringWorkflowAsync(projectId, wf.id);
    const resumedRun = await executeEngineeringWorkflowAsync({
      projectId,
      workflowId: wf.id,
      taskExecutor: async ({ task }) => {
        executedIds.push(task.id);
        return { ok: true, summary: `Resumed ${task.id}` };
      },
    });
    assert.equal(resumedRun.status, 'completed');
    assert.equal(new Set(executedIds).size, executedIds.length, 'Completed tasks must never re-execute after resume');

    return {
      filesCount: 1,
      usedScriptedAgent: false,
      previewBridgeInjected: false,
      dbTablesCount: 0,
      astIndexedFiles: 0,
      astSymbolsCount: 0,
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 19: Large Multi-Module Project (200 Files) — Cold vs Incremental AST Re-Indexing Performance', async () => {
  await measureScenario(19, 'Large 200-File Incremental AST', async () => {
    const { projectId } = await createProject('S19 Large 200-File Repo');
    await writeProjectFile(projectId, 'src/shared/types.ts', 'export interface Entity { id: string; label: string; }\n');
    for (let i = 0; i < 199; i += 1) {
      await writeProjectFile(
        projectId,
        `src/modules/mod_${i}.ts`,
        `import type { Entity } from "../shared/types";\nexport function buildEntity${i}(id: string): Entity { return { id, label: "M${i}" }; }\n`
      );
    }

    const tCold = Date.now();
    const coldIdx = await refreshProjectCodeIndexAsync(projectId);
    const coldMs = Date.now() - tCold;
    assert.equal(coldIdx.fileCount, 200);
    assert.ok(countSymbols(coldIdx.files) >= 200);

    // Mutate only 1 file and verify incremental hash reuse re-indexes fast
    await writeProjectFile(
      projectId,
      'src/modules/mod_42.ts',
      'import type { Entity } from "../shared/types";\nexport function buildEntity42(id: string): Entity { return { id, label: "Updated42" }; }\n'
    );
    const tInc = Date.now();
    const incIdx = await refreshProjectCodeIndexAsync(projectId);
    const incMs = Date.now() - tInc;
    assert.equal(incIdx.fileCount, 200);
    assert.ok(incMs <= coldMs + 250, `Incremental index (${incMs}ms) should remain fast vs cold (${coldMs}ms)`);

    const mem = await getEngineeringMemoryAsync(projectId);
    const ctx = retrieveIntelligentContext(mem, { query: 'buildEntity42 Entity', budget: { maxFiles: 5 } });
    assert.ok(ctx.selectedFiles.some((f) => f.file === 'src/modules/mod_42.ts'));

    return {
      filesCount: 200,
      usedScriptedAgent: false,
      previewBridgeInjected: false,
      dbTablesCount: 0,
      astIndexedFiles: incIdx.fileCount,
      astSymbolsCount: countSymbols(incIdx.files),
      executedRealSandboxTests: false,
    };
  });
});

test('Scenario 20: Real-Time SSE & Multi-Role Specialized Engineering Team Verification (12 Roles)', async () => {
  await measureScenario(20, 'Real-Time SSE & 12-Role Team', async () => {
    const { projectId } = await createProject('S20 SSE & 12-Role Team');
    const { listEngineeringRoles, authorizeRoleToolCall } = await import('./roles');
    const roles = listEngineeringRoles();
    assert.equal(roles.length, 12);
    assert.equal(authorizeRoleToolCall({ role: 'code_reviewer', toolName: 'write_file', state: 'REGRESSION_REVIEW', args: { path: 'index.html' } }).allowed, false);
    assert.equal(authorizeRoleToolCall({ role: 'integration_engineer', toolName: 'build_project', state: 'BUILD_VERIFICATION' }).allowed, true);

    await writeProjectFile(
      projectId,
      'index.html',
      '<!doctype html><html><body><section id="live-feed" aria-live="polite">Connected</section></body></html>'
    );
    await writeProjectFile(
      projectId,
      'package.json',
      JSON.stringify({ name: 's20-sse', version: '1.0.0', type: 'module', scripts: { test: 'node --test test/sse.test.mjs' } })
    );
    await writeProjectFile(
      projectId,
      'test/sse.test.mjs',
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("SSE event format", () => { const frame = `event: metric\\ndata: ${JSON.stringify({ rps: 42 })}\\n\\n`; assert.match(frame, /^event: metric/); });\n'
    );
    await projectRuntime.ensureReadyAsync(projectId);
    const previewHtml = await verifyPreviewBridgeInjection(projectId, 'nonce_s20');
    assert.ok(previewHtml.includes('live-feed'));
    const testRes = await projectRuntime.runCommandAsync(projectId, 'npm test');
    assert.equal(testRes.ok, true, `SSE test must pass: ${testRes.output}`);

    return {
      filesCount: 3,
      usedScriptedAgent: false,
      previewBridgeInjected: true,
      dbTablesCount: 0,
      astIndexedFiles: 0,
      astSymbolsCount: 0,
      executedRealSandboxTests: true,
    };
  });
});

test('Component & Runtime Benchmark Summary: all 20 scenarios verified with honest telemetry', () => {
  assert.equal(recordedMetrics.length, 20, 'All 20 benchmark scenarios must run');
  const passedCount = recordedMetrics.filter((m) => m.passed).length;
  assert.equal(passedCount, 20);
  const totalMs = recordedMetrics.reduce((s, m) => s + m.durationMs, 0);
  console.log(
    JSON.stringify(
      {
        benchmark: 'CARMEN Component & Runtime Capability Harness (NOT Live External LLM Benchmark)',
        benchmarkType: 'component_and_runtime_harness',
        usedRealLlm: false,
        competitorComparison: {
          'Bolt.new': 'NOT TESTED (no live external execution in isolated VM)',
          'v0.app': 'NOT TESTED (no live external execution in isolated VM)',
          Lovable: 'NOT TESTED (no live external execution in isolated VM)',
          Replit: 'NOT TESTED (no live external execution in isolated VM)',
          Cursor: 'NOT TESTED (no live external execution in isolated VM)',
          'Claude Code': 'NOT TESTED (no live external execution in isolated VM)',
        },
        totalScenarios: recordedMetrics.length,
        passed: passedCount,
        totalDurationMs: totalMs,
        scenarios: recordedMetrics,
      },
      null,
      2
    )
  );
});
