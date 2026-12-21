import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setupPostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-templates-test-'));
const pgEnv = await setupPostgresTestEnv('templates');
process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_DISABLE_AUTO_START = '1';
process.env.CARMEN_MASTER_KEY = 'templates-test-master-key-1234567890';
process.env.CARMEN_SANDBOX_ROOT = path.join(tempDir, 'sandboxes');

const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
const { executeTool } = await import('../agent/orchestrator');
const { normalizeProjectPath, sha256, validateSqlSchemaSafe } = await import('../security');
const { projectRuntime } = await import('../runtime/sandbox');
const { inspectPreviewEntryHealth } = await import('../runtime/preview');
const { identifyBackendEntryFromFiles, isBackendSourceRunnableServer } = await import('../runtime/backendRuntime');
const { buildBlankProjectFiles, findProjectTemplateById, PROJECT_TEMPLATES } = await import('./projectTemplates');
const { resolveProjectTemplateForCreation, selectStarterTemplate } = await import('./selectStarterTemplate');

const userId = 'usr_templates_test';

test.before(async () => {
  await initDatabaseAsync();
  await asyncDb.run(
    `INSERT INTO users (id, email, password_hash, name) VALUES (?, ?, ?, ?)`,
    userId,
    'templates@carmen.test',
    'hash',
    'Template Tester'
  );
});

test.after(async () => {
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

test('All local starter templates have valid metadata, safe paths/SQL, pass validate_project, and pass local preview/backend inspection', async () => {
  assert.ok(PROJECT_TEMPLATES.length >= 7, `Expected >= 7 local templates, got ${PROJECT_TEMPLATES.length}`);

  const seenIds = new Set<string>();
  for (const tpl of PROJECT_TEMPLATES) {
    assert.equal(seenIds.has(tpl.id), false, `Duplicate template id: ${tpl.id}`);
    seenIds.add(tpl.id);
    assert.ok(tpl.name.trim().length > 0);
    assert.ok(tpl.nameEn.trim().length > 0);
    assert.ok(tpl.description.trim().length > 0);
    assert.ok(tpl.descriptionEn.trim().length > 0);
    assert.ok(tpl.stack.trim().length > 0);
    assert.equal(findProjectTemplateById(tpl.id)?.id, tpl.id);

    const fileEntries = Object.entries(tpl.files);
    assert.ok(fileEntries.length > 0, `Template ${tpl.id} must have local files`);

    for (const [filePath, content] of fileEntries) {
      const normalized = normalizeProjectPath(filePath);
      assert.equal(normalized, filePath, `Template ${tpl.id} file path must be clean & normalized: ${filePath}`);
      assert.equal(
        content.includes('<!-- carmen:blank-starter -->'),
        false,
        `Template ${tpl.id} must not include blank-starter marker`
      );
      if (filePath === 'schema.sql') {
        const sqlCheck = validateSqlSchemaSafe(content);
        assert.equal(sqlCheck.safe, true, `Template ${tpl.id} schema.sql must be safe: ${sqlCheck.reason || ''}`);
      }
      if (filePath === 'package.json') {
        assert.doesNotThrow(() => JSON.parse(content), `Template ${tpl.id} package.json must be valid JSON`);
      }
    }

    // Persist into a real SQLite project and verify via validate_project + preview health
    const projectId = `prj_tpl_${tpl.id.replace(/[^a-z0-9]/gi, '_')}_${crypto.randomUUID().slice(0, 6)}`;
    await asyncDb.run(
      `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      projectId,
      userId,
      tpl.name,
      tpl.type,
      tpl.stack,
      tpl.defaultRules,
      '{}'
    );
    for (const [filePath, content] of fileEntries) {
      await asyncDb.run(
        `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        projectId,
        filePath,
        content,
        sha256(content)
      );
    }

    await projectRuntime.ensureReadyAsync(projectId);

    const validation = await executeTool(projectId, 'validate_project', {}, []);
    assert.equal(validation.ok, true, `Template "${tpl.id}" failed validate_project:\n${validation.result}`);

    // Verify local preview entry health (bundles TSX/TS/Tailwind locally without internet)
    const previewHealth = await inspectPreviewEntryHealth(projectId);
    assert.equal(
      previewHealth.ok,
      true,
      `Template "${tpl.id}" failed inspectPreviewEntryHealth: ${previewHealth.error || 'unknown error'}`
    );

    // Verify runnable backend entrypoint metadata for backend API templates
    if (tpl.id === 'web-node-api-postgres' || tpl.id === 'web-express-api-postgres') {
      const entry = identifyBackendEntryFromFiles(Object.keys(tpl.files), tpl.files['package.json']);
      assert.equal(entry, 'server/index.ts', `Backend template "${tpl.id}" must resolve server/index.ts`);
      assert.equal(
        isBackendSourceRunnableServer(tpl.files['server/index.ts']),
        true,
        `Backend template "${tpl.id}" must be recognized as a runnable server`
      );
      assert.equal(
        tpl.files['server/index.ts'].includes('/api/health'),
        true,
        `Backend template "${tpl.id}" must expose /api/health`
      );
    }
  }
});

test('selectStarterTemplate matches Indonesian (id) and English (en) keywords accurately', () => {
  const idCases: Array<[string, string]> = [
    ['Buatkan aplikasi React dengan Vite dan Tailwind untuk dashboard', 'web-react-vite-ts'],
    ['Buat website HTML statis dengan CSS dan JavaScript tanpa framework', 'web-static-html'],
    ['Buatkan landing page statis sederhana untuk portofolio', 'web-static-html'],
    ['Bangun starter Vanilla TypeScript Vite ringan', 'web-vanilla-vite-ts'],
    ['Buatkan backend REST API dengan Node dan PostgreSQL', 'web-node-api-postgres'],
    ['Buatkan server Express API untuk manajemen catatan', 'web-express-api-postgres'],
    ['Buat aplikasi kasir dan inventaris stok UMKM', 'web-umkm-inventory'],
    ['Buatkan aplikasi daftar tugas todo harian', 'web-todo-postgres'],
  ];

  for (const [prompt, expectedId] of idCases) {
    const sel = selectStarterTemplate({ prompt });
    assert.equal(sel.templateId, expectedId, `Indonesian prompt "${prompt}" should select ${expectedId}`);
    assert.equal(sel.reason, 'keyword_match');
  }

  const enCases: Array<[string, string]> = [
    ['Create a React Vite TypeScript app with Tailwind', 'web-react-vite-ts'],
    ['Build a static HTML/CSS/JS landing page without a framework', 'web-static-html'],
    ['Scaffold a vanilla TypeScript Vite web app', 'web-vanilla-vite-ts'],
    ['Create a Node REST API server with PostgreSQL', 'web-node-api-postgres'],
    ['Build an Express.js API backend with PostgreSQL persistence', 'web-express-api-postgres'],
    ['Create a point of sale inventory app for a coffee shop', 'web-umkm-inventory'],
    ['Build a task manager todo list web app', 'web-todo-postgres'],
  ];

  for (const [prompt, expectedId] of enCases) {
    const sel = selectStarterTemplate({ prompt });
    assert.equal(sel.templateId, expectedId, `English prompt "${prompt}" should select ${expectedId}`);
    assert.equal(sel.reason, 'keyword_match');
  }
});

test('selectStarterTemplate preserves blank-project default on no-match, info requests, and unsupported frameworks, and explicit choice ALWAYS wins', () => {
  // 1) Unmatched general prompts keep blank-project behavior
  for (const unmatched of [
    '',
    '   ',
    'Buatkan aplikasi pencatat keuangan keluarga',
    'Create a personal workout journal with charts',
    'Bangun portal booking ruang rapat kantor',
  ]) {
    const sel = selectStarterTemplate({ prompt: unmatched });
    assert.equal(sel.templateId, null, `Unmatched prompt "${unmatched}" must fall back to blank (null)`);
    assert.equal(sel.reason, 'no_match');
    assert.equal(resolveProjectTemplateForCreation({ initialPrompt: unmatched }), undefined);
  }

  // 2) Information-only requests never initialize a starter template
  for (const infoPrompt of [
    'Apa itu React hooks?',
    'Jelaskan cara kerja Express middleware',
    'Explain how Vite bundling works',
    'What is a REST API?',
  ]) {
    const sel = selectStarterTemplate({ prompt: infoPrompt });
    assert.equal(sel.templateId, null, `Info prompt "${infoPrompt}" must return null`);
    assert.equal(sel.reason, 'info_request');
  }

  // 3) Unsupported frameworks (Vue, Next.js, SvelteKit, Astro, etc.) never coerce to a wrong starter
  for (const unsupportedPrompt of [
    'Buatkan aplikasi Vue 3 + Vite',
    'Create a Next.js SaaS dashboard',
    'Build a SvelteKit blog',
    'Buat website pakai Astro',
  ]) {
    const sel = selectStarterTemplate({ prompt: unsupportedPrompt });
    assert.equal(sel.templateId, null, `Unsupported framework prompt "${unsupportedPrompt}" must return null`);
    assert.equal(sel.reason, 'unsupported_framework');
  }

  // 4) Explicit user choice ALWAYS wins over prompt keywords
  const explicitBlank = selectStarterTemplate({
    explicitTemplateId: 'blank',
    prompt: 'Buatkan aplikasi React + Vite + Express API',
  });
  assert.equal(explicitBlank.templateId, null);
  assert.equal(explicitBlank.reason, 'explicit_blank');
  assert.equal(
    resolveProjectTemplateForCreation({ templateId: 'blank', initialPrompt: 'Build a React app' }),
    undefined
  );

  const explicitOverride = selectStarterTemplate({
    explicitTemplateId: 'web-static-html',
    prompt: 'Buatkan server Express API dengan React',
  });
  assert.equal(explicitOverride.templateId, 'web-static-html');
  assert.equal(explicitOverride.reason, 'explicit');
  assert.equal(
    resolveProjectTemplateForCreation({
      templateId: 'web-static-html',
      initialPrompt: 'Build an Express API',
    })?.id,
    'web-static-html'
  );

  // Unknown explicit templateId keeps backward-compatible fallback to blank
  assert.equal(
    resolveProjectTemplateForCreation({
      templateId: 'web-static-landing',
      initialPrompt: 'Build a React app',
    }),
    undefined
  );

  // Blank project builder remains intact
  const blankFiles = buildBlankProjectFiles('Blank Check');
  assert.equal(blankFiles['index.html'].includes('<!-- carmen:blank-starter -->'), true);
});
