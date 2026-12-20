import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = process.cwd();

test('monacoSetup registers only TypeScript, JavaScript, JSON, CSS, HTML, and Markdown languages', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'src/lib/monacoSetup.ts'), 'utf8');

  // Language services (TS/JS, JSON, CSS, HTML)
  const featureImports = Array.from(src.matchAll(/monaco-editor\/languages\/features\/([^/]+)\/register/g)).map(
    (m) => m[1]
  );
  assert.deepEqual(featureImports.sort(), ['css', 'html', 'json', 'typescript']);

  // Syntax grammar definitions (TS, JS, CSS, HTML, Markdown; JSON grammar comes from features/json)
  const definitionImports = Array.from(src.matchAll(/monaco-editor\/languages\/definitions\/([^/]+)\/register/g)).map(
    (m) => m[1]
  );
  assert.deepEqual(definitionImports.sort(), ['css', 'html', 'javascript', 'markdown', 'typescript']);
});

test('WorkspaceView lazy-loads CodePane only when the Code tab is opened and Vite build keeps Monaco out of initial bundle', () => {
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, 'src/components/WorkspaceView.tsx'), 'utf8');
  assert.match(workspaceSrc, /const CodePane = lazy\(\(\) =>/);
  assert.match(workspaceSrc, /const isCodeRendered = codeMounted \|\| isCodeTabActive;/);
  assert.match(workspaceSrc, /const codePaneElement = isCodeRendered \?/);

  const distIndexPath = path.join(repoRoot, 'dist/index.html');
  const distAssetsDir = path.join(repoRoot, 'dist/assets');
  if (!fs.existsSync(distIndexPath) || !fs.existsSync(distAssetsDir)) {
    return;
  }

  const distHtml = fs.readFileSync(distIndexPath, 'utf8');
  assert.doesNotMatch(distHtml, /vendor-monaco/, 'dist/index.html must not preload or load vendor-monaco on initial load');
  assert.doesNotMatch(distHtml, /\.worker-/, 'dist/index.html must not preload Monaco workers on initial load');

  const assets = fs.readdirSync(distAssetsDir);
  const monacoJs = assets.find((f) => /^vendor-monaco-.*\.js$/.test(f));
  const codePaneJs = assets.find((f) => /^CodePane-.*\.js$/.test(f));
  const indexJs = assets.find((f) => /^index-.*\.js$/.test(f));
  const workspaceJs = assets.find((f) => /^WorkspaceView-.*\.js$/.test(f));

  assert.ok(monacoJs, 'Expected separate vendor-monaco JS chunk');
  assert.ok(codePaneJs, 'Expected separate CodePane JS chunk');
  assert.ok(indexJs, 'Expected entry index JS chunk');
  assert.ok(workspaceJs, 'Expected WorkspaceView JS chunk');

  const indexContent = fs.readFileSync(path.join(distAssetsDir, indexJs), 'utf8');
  assert.doesNotMatch(indexContent, /vendor-monaco/, 'Initial entry bundle must not reference vendor-monaco');

  const workspaceContent = fs.readFileSync(path.join(distAssetsDir, workspaceJs), 'utf8');
  assert.doesNotMatch(
    workspaceContent,
    /import[^;]*vendor-monaco/,
    'WorkspaceView chunk must not statically import vendor-monaco before Code tab is opened'
  );

  const codePaneContent = fs.readFileSync(path.join(distAssetsDir, codePaneJs), 'utf8');
  assert.match(codePaneContent, /import[^;]*vendor-monaco/, 'CodePane lazy chunk should own the vendor-monaco import');
});
