import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('index.html loads no remote Google Fonts stylesheets or preconnect links', () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.doesNotMatch(html, /fonts\.googleapis\.com/i, 'index.html must not reference fonts.googleapis.com');
  assert.doesNotMatch(html, /fonts\.gstatic\.com/i, 'index.html must not reference fonts.gstatic.com');
});

test('local font packages and OFL license notices are present for offline builds', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  ) as { dependencies?: Record<string, string> };
  assert.ok(pkg.dependencies?.['@fontsource/plus-jakarta-sans'], 'Plus Jakarta Sans must be bundled locally');
  assert.ok(pkg.dependencies?.['@fontsource/jetbrains-mono'], 'JetBrains Mono must be bundled locally');

  const notices = fs.readFileSync(path.resolve(process.cwd(), 'THIRD_PARTY_NOTICES.md'), 'utf8');
  assert.match(notices, /Plus Jakarta Sans/i);
  assert.match(notices, /JetBrains Mono/i);
  assert.match(notices, /OFL-1\.1/i);
});
