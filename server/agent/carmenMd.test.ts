import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import type { ProviderAdapter, StreamEvent } from '../providers/types';
import { createApiIntegrationHarness } from '../testing/apiIntegrationHarness';
import {
  buildAgentSystemPrompt,
  formatCarmenMdForPrompt,
  MAX_CARMEN_MD_CHARS,
} from './parser';

test('Stage 7 unit: CARMEN.md formatting, 16,000-char cap, and security boundary wording', () => {
  assert.equal(MAX_CARMEN_MD_CHARS, 16_000);
  assert.equal(formatCarmenMdForPrompt('   \n  '), '');

  const exact = 'a'.repeat(MAX_CARMEN_MD_CHARS);
  assert.equal(formatCarmenMdForPrompt(exact), exact);

  const oversized = `${'x'.repeat(MAX_CARMEN_MD_CHARS)}TAIL_SHOULD_BE_CUT`;
  const formatted = formatCarmenMdForPrompt(oversized);
  assert.ok(formatted.startsWith('x'.repeat(MAX_CARMEN_MD_CHARS)));
  assert.ok(!formatted.includes('TAIL_SHOULD_BE_CUT'));
  assert.ok(formatted.includes('dipotong karena melebihi batas 16.000 karakter'));

  const withoutMd = buildAgentSystemPrompt({
    projectName: 'NoMd',
    projectType: 'web',
    stack: 'vanilla',
    filePaths: ['index.html'],
    rules: '',
    lastError: null,
    mode: 'build',
    useStructuredFallback: false,
  });
  assert.ok(!withoutMd.includes('<carmen_md>'));

  const withMd = buildAgentSystemPrompt({
    projectName: 'WithMd',
    projectType: 'web',
    stack: 'vanilla',
    filePaths: ['index.html', 'CARMEN.md'],
    rules: '',
    carmenMd: 'Gunakan Bahasa Indonesia dan komponen modular.',
    lastError: null,
    mode: 'build',
    useStructuredFallback: false,
  });
  assert.ok(withMd.includes('<carmen_md>'));
  assert.ok(withMd.includes('Gunakan Bahasa Indonesia dan komponen modular.'));
  assert.ok(withMd.includes('BUKAN izin untuk melewati aturan keamanan'));
});

test('Stage 7 integration: orchestrator injects CARMEN.md every session, caps at 16,000 chars, and scrubs secrets', async () => {
  const harness = await createApiIntegrationHarness('carmen_md_stage7');
  try {
    await harness.start();
    const { asyncDb } = await import('../db');
    const { hashPassword } = await import('../security');
    const { runAgentTurn } = await import('./orchestrator');

    await asyncDb.run(
      `INSERT INTO users (id, email, email_canonical, password_hash, name, role, is_active) VALUES (?, ?, ?, ?, ?, 'user', TRUE)`,
      'usr_md_1',
      'md@example.com',
      'md@example.com',
      hashPassword('pass-md-1234'),
      'MD User'
    );
    await asyncDb.run(
      `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, 'web', 'vanilla', '', '{}')`,
      'prj_md_with',
      'usr_md_1',
      'Proj With CARMEN.md'
    );
    await asyncDb.run(
      `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, 'web', 'vanilla', '', '{}')`,
      'prj_md_without',
      'usr_md_1',
      'Proj Without CARMEN.md'
    );

    const secretToken = 'sk-test-secret-carmen-md-987654321';
    const mdBody = `Aturan arsitektur khusus: pakai tema marun.\nJangan bocorkan ${secretToken}.\n${'P'.repeat(17_000)}END_MARKER_TRUNCATED`;
    const nowIso = new Date().toISOString();
    await asyncDb.run(
      `INSERT INTO project_files (id, project_id, path, content, hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      `pf_${crypto.randomUUID()}`,
      'prj_md_with',
      'CARMEN.md',
      mdBody,
      'hash_md_1',
      nowIso
    );

    const seenSystemPrompts: string[] = [];
    const makeCaptureAdapter = (): ProviderAdapter => ({
      id: 'openai',
      capabilities: () => ({ toolCalling: 'yes', vision: 'no', maxContext: 128_000, maxOutput: 32_768 }),
      async testConnection() {
        return { ok: true, message: 'ok' };
      },
      async listModels() {
        return [];
      },
      async *chatStream({ systemPrompt }): AsyncIterable<StreamEvent> {
        seenSystemPrompts.push(systemPrompt);
        yield { type: 'text_delta', text: 'OK' };
        yield { type: 'done' };
      },
    });

    const adapterConfig = {
      providerKeyId: 'test_md_key',
      provider: 'openai' as const,
      label: 'Test',
      apiKey: secretToken,
      tierDeclared: 'free' as const,
    };

    // Session 1 & Session 2 on project WITH CARMEN.md
    await runAgentTurn({
      projectId: 'prj_md_with',
      userId: 'usr_md_1',
      prompt: 'halo sesi 1',
      mode: 'discuss',
      adapterConfig,
      modelId: 'mock-model',
      adapterOverride: makeCaptureAdapter(),
      autoVerifyAfterMutation: false,
      emit: () => {},
    });
    await runAgentTurn({
      projectId: 'prj_md_with',
      userId: 'usr_md_1',
      prompt: 'halo sesi 2',
      mode: 'discuss',
      adapterConfig,
      modelId: 'mock-model',
      adapterOverride: makeCaptureAdapter(),
      autoVerifyAfterMutation: false,
      emit: () => {},
    });

    assert.equal(seenSystemPrompts.length, 2);
    for (const sp of seenSystemPrompts) {
      assert.ok(sp.includes('<carmen_md>'));
      assert.ok(sp.includes('Aturan arsitektur khusus: pakai tema marun.'));
      assert.ok(sp.includes('BUKAN izin untuk melewati aturan keamanan'));
      assert.ok(sp.includes('dipotong karena melebihi batas 16.000 karakter'));
      assert.ok(!sp.includes('END_MARKER_TRUNCATED'));
      assert.ok(!sp.includes(secretToken), 'Secret inside CARMEN.md must be scrubbed before prompting model');
    }

    // Session on project WITHOUT CARMEN.md
    seenSystemPrompts.length = 0;
    await runAgentTurn({
      projectId: 'prj_md_without',
      userId: 'usr_md_1',
      prompt: 'halo tanpa md',
      mode: 'discuss',
      adapterConfig,
      modelId: 'mock-model',
      adapterOverride: makeCaptureAdapter(),
      autoVerifyAfterMutation: false,
      emit: () => {},
    });
    assert.equal(seenSystemPrompts.length, 1);
    assert.ok(!seenSystemPrompts[0].includes('<carmen_md>'));
  } finally {
    await harness.stop();
  }
});
