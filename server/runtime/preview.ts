import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as esbuild from 'esbuild';
import type { ProjectArchitectureInfo } from '../../src/types';
import { asyncDb, SANDBOX_DIR } from '../db';
import { normalizeProjectPath, scrubSecrets } from '../security';
import {
  ensureProjectDependenciesInstalled,
  getDependencyInstallState,
  inspectMissingDependencies,
  registerPreviewCacheInvalidator,
  triggerProjectDependenciesInstallIfNeededAsync,
} from './sandbox';

import {
  BLOCKED_NODE_BUILTINS,
  HOST_NODE_MODULES_DIR,
  installViteWorkerStub,
  realOrSame,
  resolveBareDependency,
  resolveInsideWorkspace,
} from './previewResolver';
import {
  getMaxConcurrentPreviewsPerUser,
  getPreviewIdleTimeoutMs,
  previewLifecycleManager,
  type PreviewLifecycleState,
  type PreviewSessionRecord,
  type PreviewTouchResult,
} from './previewLifecycle';
import {
  escapeHtml,
  escapeScriptBody,
  escapeStyleBody,
  extractLocalAssetsFromHtml,
  injectPreviewRuntimeBridge,
  renderPreviewErrorHtml,
  serializeJsForHtmlScript,
  type PreviewBridgeOptions,
  type PreviewStaticResult,
} from './previewHtmlBridge';

export {
  escapeScriptBody,
  escapeStyleBody,
  extractLocalAssetsFromHtml,
  getMaxConcurrentPreviewsPerUser,
  getPreviewIdleTimeoutMs,
  injectPreviewRuntimeBridge,
  previewLifecycleManager,
  renderPreviewErrorHtml,
  serializeJsForHtmlScript,
  type PreviewBridgeOptions,
  type PreviewLifecycleState,
  type PreviewSessionRecord,
  type PreviewStaticResult,
  type PreviewTouchResult,
};

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

const TEXT_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.mts',
  '.cts',
  '.json',
  '.webmanifest',
  '.svg',
  '.txt',
  '.md',
  '.xml',
  '.map',
]);

const SENSITIVE_PREVIEW_BASENAMES = new Set(['.env', '.env.local', '.env.production', '.env.development', '.npmrc']);

interface CachedBundle {
  ok: boolean;
  code?: string;
  error?: string;
}

const bundleCache = new Map<string, CachedBundle>();
const MAX_BUNDLE_CACHE = 48;

const cssCache = new Map<string, { ok: boolean; css?: string; error?: string }>();
const MAX_CSS_CACHE = 48;

export function getPreviewMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

export function invalidatePreviewCache(projectId: string): void {
  const prefix = `${projectId}:`;
  for (const key of bundleCache.keys()) {
    if (key.startsWith(prefix)) bundleCache.delete(key);
  }
  for (const key of cssCache.keys()) {
    if (key.startsWith(prefix)) cssCache.delete(key);
  }
}

registerPreviewCacheInvalidator(invalidatePreviewCache);
previewLifecycleManager.registerCacheInvalidator(invalidatePreviewCache);

function buildProjectArchitectureFromPaths(paths: string[]): ProjectArchitectureInfo {
  const pathSet = new Set(paths);

  const frontendEntry = pathSet.has('index.html')
    ? 'index.html'
    : pathSet.has('client/index.html')
      ? 'client/index.html'
      : null;

  const hasSchemaSql = pathSet.has('schema.sql') || paths.some((p) => p.toLowerCase().endsWith('.sql'));
  const backendCandidates = [
    'server.ts',
    'server/index.ts',
    'server/index.js',
    'server/server.ts',
    'server/app.ts',
    'server.js',
    'server.mjs',
    'server.cjs',
    'src/server.ts',
    'src/server.js',
    'api/index.ts',
    'api/index.js',
  ];
  const backendEntry =
    backendCandidates.find((c) => pathSet.has(c)) ||
    paths.find((p) => /^(?:server|api)\/.+\.(?:ts|js|mjs|mts)$/i.test(p) && !/\.test\.|\.spec\./i.test(p)) ||
    null;

  const hasCustomBackend = Boolean(backendEntry);
  const hasModularFrontend =
    pathSet.has('package.json') || paths.some((p) => p.startsWith('src/') || p.startsWith('client/'));

  const stackKind: ProjectArchitectureInfo['stackKind'] = hasCustomBackend
    ? 'fullstack-custom-backend'
    : hasSchemaSql
      ? 'sqlite-crud'
      : hasModularFrontend
        ? 'modular-spa'
        : 'static';

  return {
    stackKind,
    hasFrontend: Boolean(frontendEntry),
    frontendEntry,
    hasSchemaSql,
    hasCustomBackend,
    backendEntry,
  };
}

export async function detectProjectArchitectureAsync(projectId: string): Promise<ProjectArchitectureInfo> {
  const rows = await asyncDb.all<{ path: string }>(
    'SELECT path FROM project_files WHERE project_id = ? ORDER BY path ASC',
    projectId
  );
  return buildProjectArchitectureFromPaths(rows.map((r) => r.path));
}

export function getProjectWorkspaceDir(projectId: string): string {
  const safeId = projectId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) throw new Error('ID proyek tidak valid.');
  return path.join(SANDBOX_DIR, safeId, 'workspace');
}

function computeSourceHashFromRows(rows: Array<{ path: string; hash: string }>): string {
  const hasher = crypto.createHash('sha256');
  for (const row of rows) {
    hasher.update(row.path);
    hasher.update(':');
    hasher.update(row.hash);
    hasher.update('\n');
  }
  return hasher.digest('hex').slice(0, 16);
}

export async function computeProjectSourceHashAsync(projectId: string): Promise<string> {
  const rows = await asyncDb.all<{ path: string; hash: string }>(
    'SELECT path, hash FROM project_files WHERE project_id = ? ORDER BY path',
    projectId
  );
  return computeSourceHashFromRows(rows);
}

function isSensitivePreviewPath(normPath: string): boolean {
  const lower = normPath.toLowerCase();
  const base = path.posix.basename(lower);
  if (
    SENSITIVE_PREVIEW_BASENAMES.has(base) ||
    base.startsWith('.env.') ||
    base === '.npmrc' ||
    base === '.netrc' ||
    base === '.pypirc' ||
    base === '.htpasswd' ||
    base === '.yarnrc' ||
    base === '.yarnrc.yml' ||
    base === 'credentials.json' ||
    /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/.test(base) ||
    /service[-_]?account.*\.json$/.test(base) ||
    /\.(?:pem|key|p12|pfx|jks|keystore)$/.test(base)
  ) {
    return true;
  }
  const segments = lower.split('/');
  if (
    segments.some(
      (seg) =>
        seg === '.git' ||
        seg === 'node_modules' ||
        seg === '.carmen-runtime' ||
        seg === '.carmen-tmp' ||
        seg === '.carmen-home'
    )
  ) {
    return true;
  }
  if (/\.(?:db|sqlite\d*)(?:-(?:wal|shm|journal))?$/.test(lower)) return true;
  return false;
}

function readConfinedFile(baseDir: string, relPath: string): Buffer | null {
  let realBase: string;
  try {
    realBase = fs.realpathSync(baseDir);
  } catch {
    return null;
  }
  const target = path.resolve(realBase, relPath);
  if (!target.startsWith(realBase + path.sep)) return null;
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const realTarget = fs.realpathSync(target);
    if (!realTarget.startsWith(realBase + path.sep)) return null;
    return fs.readFileSync(realTarget);
  } catch {
    return null;
  }
}

function getLatestSourceMtimeMs(workspaceDir: string): number {
  let latest = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (
        ent.name === 'node_modules' ||
        ent.name === 'dist' ||
        ent.name === '.git' ||
        ent.name === '.carmen-runtime' ||
        ent.isSymbolicLink()
      ) {
        continue;
      }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs > latest) latest = st.mtimeMs;
        } catch {
          // Ignore transient stat failure
        }
      }
    }
  };
  walk(workspaceDir);
  return latest;
}

export function isFreshDistAvailable(workspaceDir: string): boolean {
  const candidates = [
    path.join(workspaceDir, 'dist', 'index.html'),
    path.join(workspaceDir, 'dist', 'client', 'index.html'),
    path.join(workspaceDir, 'client', 'dist', 'index.html'),
  ];
  const latestSource = getLatestSourceMtimeMs(workspaceDir);
  for (const distIndex of candidates) {
    try {
      const st = fs.statSync(distIndex);
      if (st.isFile() && st.size > 0 && st.mtimeMs >= latestSource) {
        return true;
      }
    } catch {
      // Probe next dist directory
    }
  }
  return false;
}

async function resolveFileBytesAsync(
  projectId: string,
  normPath: string,
  workspaceDir: string,
  useDist: boolean
): Promise<{ buffer: Buffer; source: 'dist' | 'db' | 'disk'; resolvedPath: string } | null> {
  if (isSensitivePreviewPath(normPath)) return null;

  if (useDist) {
    const distDir = path.join(workspaceDir, 'dist');
    const distBuf = readConfinedFile(distDir, normPath);
    if (distBuf !== null) {
      return { buffer: distBuf, source: 'dist', resolvedPath: `dist/${normPath}` };
    }
    if (!normPath.startsWith('client/')) {
      const distClientBuf = readConfinedFile(path.join(distDir, 'client'), normPath);
      if (distClientBuf !== null) {
        return { buffer: distClientBuf, source: 'dist', resolvedPath: `dist/client/${normPath}` };
      }
      const clientDistBuf = readConfinedFile(path.join(workspaceDir, 'client', 'dist'), normPath);
      if (clientDistBuf !== null) {
        return { buffer: clientDistBuf, source: 'dist', resolvedPath: `client/dist/${normPath}` };
      }
    }
  }

  const dbRow = await asyncDb.get<{ content: string }>(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    normPath
  );
  if (dbRow) {
    return {
      buffer: Buffer.from(dbRow.content, 'utf8'),
      source: 'db',
      resolvedPath: normPath,
    };
  }

  // Fallback check under public/<normPath> in DB (Vite convention for /favicon.svg, /logo.png, etc.)
  const publicNorm = `public/${normPath}`;
  const dbPublicRow = await asyncDb.get<{ content: string }>(
    'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
    projectId,
    publicNorm
  );
  if (dbPublicRow) {
    return {
      buffer: Buffer.from(dbPublicRow.content, 'utf8'),
      source: 'db',
      resolvedPath: publicNorm,
    };
  }

  // Binary or generated workspace assets on disk (public/* or root inside workspaceDir)
  const diskBuf = readConfinedFile(workspaceDir, normPath);
  if (diskBuf !== null) {
    return { buffer: diskBuf, source: 'disk', resolvedPath: normPath };
  }
  const diskPublicBuf = readConfinedFile(path.join(workspaceDir, 'public'), normPath);
  if (diskPublicBuf !== null) {
    return { buffer: diskPublicBuf, source: 'disk', resolvedPath: publicNorm };
  }

  // Full-stack monorepo fallback: client/<normPath> and client/public/<normPath>
  if (!normPath.startsWith('client/')) {
    const clientNorm = `client/${normPath}`;
    const dbClientRow = await asyncDb.get<{ content: string }>(
      'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      clientNorm
    );
    if (dbClientRow) {
      return {
        buffer: Buffer.from(dbClientRow.content, 'utf8'),
        source: 'db',
        resolvedPath: clientNorm,
      };
    }

    const clientPublicNorm = `client/public/${normPath}`;
    const dbClientPublicRow = await asyncDb.get<{ content: string }>(
      'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      clientPublicNorm
    );
    if (dbClientPublicRow) {
      return {
        buffer: Buffer.from(dbClientPublicRow.content, 'utf8'),
        source: 'db',
        resolvedPath: clientPublicNorm,
      };
    }

    const diskClientBuf = readConfinedFile(path.join(workspaceDir, 'client'), normPath);
    if (diskClientBuf !== null) {
      return { buffer: diskClientBuf, source: 'disk', resolvedPath: clientNorm };
    }
    const diskClientPublicBuf = readConfinedFile(path.join(workspaceDir, 'client', 'public'), normPath);
    if (diskClientPublicBuf !== null) {
      return { buffer: diskClientPublicBuf, source: 'disk', resolvedPath: clientPublicNorm };
    }
  }

  return null;
}

function rewriteRootRelativeUrlsInHtml(html: string, previewBasePath: string): string {
  // Rewrite root-relative src="/...", href="/...", poster="/...", action="/..." outside HTML comments (skip //protocol-relative & /preview/)
  const rewritten = html.replace(
    /<!--[\s\S]*?-->|\b(src|href|poster|action)=(["'])\/(?!\/|preview\/)([^"']*)\2/gi,
    (full, attr?: string, quote?: string, rest?: string) => {
      if (!attr || !quote || rest === undefined) return full;
      return `${attr}=${quote}${previewBasePath}${rest}${quote}`;
    }
  );
  // Also rewrite CSS url('/...') in inline <style> blocks (skipping HTML comments)
  return rewritten.replace(
    /<!--[\s\S]*?-->|url\(\s*(['"]?)\/(?!\/|preview\/)([^)'"]*)\1\s*\)/gi,
    (full, quote?: string, rest?: string) => {
      if (rest === undefined) return full;
      return `url(${quote || ''}${previewBasePath}${rest}${quote || ''})`;
    }
  );
}

function rewriteRootRelativeUrlsInCss(css: string, previewBasePath: string): string {
  return css.replace(
    /url\(\s*(['"]?)\/(?!\/|preview\/)([^)'"]*)\1\s*\)/gi,
    (_m, quote: string, rest: string) => `url(${quote}${previewBasePath}${rest}${quote})`
  );
}

function extractLocalSubPath(rawUrl: string, previewBasePath: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /^(https?:\/\/|\/\/|data:|blob:|mailto:|#)/i.test(trimmed)) {
    return null;
  }
  let rel = trimmed;
  if (rel.startsWith(previewBasePath)) {
    rel = rel.slice(previewBasePath.length);
  }
  rel = rel.replace(/^\.?\//, '').split(/[?#]/)[0];
  return normalizeProjectPath(rel);
}

async function inlineLocalUrlsInCssAsync(
  css: string,
  projectId: string,
  workspaceDir: string,
  previewBasePath: string,
  useDist: boolean
): Promise<string> {
  const regex = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi;
  const matches = Array.from(css.matchAll(regex));
  if (matches.length === 0) return css;

  const resolvedMap = new Map<string, { norm: string; dataUri: string }>();
  for (const m of matches) {
    const rawRef = m[2];
    const norm = extractLocalSubPath(rawRef, previewBasePath);
    if (!norm || resolvedMap.has(norm)) continue;
    const found = await resolveFileBytesAsync(projectId, norm, workspaceDir, useDist);
    if (!found || found.buffer.length > 512 * 1024) continue;
    const mime = getPreviewMimeType(norm);
    resolvedMap.set(norm, {
      norm,
      dataUri: `data:${mime};base64,${found.buffer.toString('base64')}`,
    });
  }

  return css.replace(regex, (full, quote: string, rawRef: string) => {
    const norm = extractLocalSubPath(rawRef, previewBasePath);
    if (!norm) return full;
    const hit = resolvedMap.get(norm);
    if (!hit) return full;
    return `url(${quote}${hit.dataUri}${quote})`;
  });
}

async function extractTailwindCandidatesAsync(projectId: string, workspaceDir: string): Promise<string[]> {
  const tokenSet = new Set<string>();
  const rows = await asyncDb.all<{ path: string; content: string }>(
    'SELECT path, content FROM project_files WHERE project_id = ?',
    projectId
  );

  const collectFromText = (text: string) => {
    const matches = text.match(/[A-Za-z0-9_:/.\-[\]()#%!]+/g);
    if (!matches) return;
    for (const m of matches) {
      if (m.length <= 80) tokenSet.add(m);
    }
  };

  for (const row of rows) {
    const ext = path.extname(row.path).toLowerCase();
    if (['.html', '.htm', '.tsx', '.ts', '.jsx', '.js', '.mjs'].includes(ext)) {
      collectFromText(row.content);
    }
  }

  if (tokenSet.size === 0 && fs.existsSync(workspaceDir)) {
    const indexBuf =
      readConfinedFile(workspaceDir, 'index.html') || readConfinedFile(workspaceDir, 'client/index.html');
    if (indexBuf) collectFromText(indexBuf.toString('utf8'));
  }

  return Array.from(tokenSet);
}

const HOST_TAILWIND_PKG_DIR = path.resolve(process.cwd(), 'node_modules/tailwindcss');

const ALLOWED_TAILWIND_SUBPATHS: Record<string, string> = {
  tailwindcss: 'index.css',
  'tailwindcss/index.css': 'index.css',
  'tailwindcss/preflight': 'preflight.css',
  'tailwindcss/preflight.css': 'preflight.css',
  'tailwindcss/theme': 'theme.css',
  'tailwindcss/theme.css': 'theme.css',
  'tailwindcss/utilities': 'utilities.css',
  'tailwindcss/utilities.css': 'utilities.css',
};

/**
 * Compiles untrusted project Tailwind CSS strictly inside a fail-closed sandbox:
 * - Blocks ALL `@plugin` / `@config` JS/TS module execution (prevents host RCE via jiti/import).
 * - Restricts `@import` stylesheets strictly to built-in `tailwindcss` package CSS files or
 *   `.css` files confined inside `workspaceDir` (prevents arbitrary host file read e.g. `/etc/passwd`).
 * - Strips `@source` directives that could reference host paths outside workspace.
 */
export async function compileTailwindCssSandboxed(
  tailwindInput: string,
  workspaceDir: string,
  cssPath = 'src/index.css',
  candidates: string[] = []
): Promise<string> {
  const realWorkspaceDir = fs.existsSync(workspaceDir)
    ? fs.realpathSync(workspaceDir)
    : path.resolve(workspaceDir);
  const cssAbsDir = path.dirname(path.resolve(realWorkspaceDir, cssPath));

  // Strip @source directives pointing outside workspace (we extract candidates safely via DB/confined reader)
  const safeInput = tailwindInput.replace(/@source\s+[^;]+;/gi, '');

  const { compile } = await import('tailwindcss');
  const compiler = await compile(safeInput, {
    base: cssAbsDir,
    loadModule: async (id, _base, resourceHint) => {
      throw new Error(
        `TAILWIND_PLUGIN_BLOCKED: Eksekusi modul ${resourceHint} ("${id}") dinonaktifkan pada sandbox preview demi keamanan host.`
      );
    },
    loadStylesheet: async (id, base) => {
      const trimmed = String(id || '').trim();
      const mapped = ALLOWED_TAILWIND_SUBPATHS[trimmed];
      if (mapped) {
        const target = path.join(HOST_TAILWIND_PKG_DIR, mapped);
        const content = fs.readFileSync(target, 'utf8');
        return { path: target, base: HOST_TAILWIND_PKG_DIR, content };
      }

      // Allow tailwindcss internal relative imports (e.g. ./theme.css, ./preflight.css, ./utilities.css)
      const normBase = path.resolve(base || '');
      if (
        normBase === HOST_TAILWIND_PKG_DIR &&
        /^\.\/(?:index|preflight|theme|utilities)\.css$/.test(trimmed)
      ) {
        const target = path.join(HOST_TAILWIND_PKG_DIR, trimmed.slice(2));
        const content = fs.readFileSync(target, 'utf8');
        return { path: target, base: HOST_TAILWIND_PKG_DIR, content };
      }

      // Allow ONLY relative or workspace-rooted `.css` imports strictly confined inside realWorkspaceDir
      if (trimmed.startsWith('.') || trimmed.startsWith('/')) {
        const importerDir = normBase.startsWith(realWorkspaceDir) ? normBase : realWorkspaceDir;
        const resolved = resolveInsideWorkspace(realWorkspaceDir, importerDir, trimmed);
        if (resolved && /\.css$/i.test(resolved) && fs.existsSync(resolved)) {
          const stat = fs.statSync(resolved);
          if (stat.isFile() && stat.size <= 512 * 1024) {
            const content = fs.readFileSync(resolved, 'utf8');
            return { path: resolved, base: path.dirname(resolved), content };
          }
        }
      }

      throw new Error(
        `TAILWIND_IMPORT_BLOCKED: Stylesheet "${trimmed}" di luar ruang kerja proyek ditolak demi keamanan host.`
      );
    },
  });

  return compiler.build(candidates);
}

async function compileCssForPreview(
  projectId: string,
  cssPath: string,
  rawCss: string,
  workspaceDir: string,
  previewBasePath: string,
  sourceHash: string
): Promise<{ ok: boolean; css?: string; error?: string }> {
  const cacheKey = `${projectId}:css:${cssPath}:${sourceHash}:${previewBasePath}`;
  const cached = cssCache.get(cacheKey);
  if (cached) return cached;

  let processed = rawCss;
  const usesTailwindV4 = /@import\s+["']tailwindcss["']/.test(rawCss);
  const usesTailwindV3 = /@tailwind\s+(base|components|utilities)\b/.test(rawCss);

  if (usesTailwindV4 || usesTailwindV3) {
    try {
      const normalizedCss = usesTailwindV3
        ? rawCss.replace(/@tailwind\s+(base|components|utilities)\s*;?/g, '')
        : rawCss;
      const tailwindInput = usesTailwindV3 ? `@import "tailwindcss";\n${normalizedCss}` : normalizedCss;
      const candidates = await extractTailwindCandidatesAsync(projectId, workspaceDir);
      processed = await compileTailwindCssSandboxed(tailwindInput, workspaceDir, cssPath, candidates);
    } catch (err) {
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err));
      const res = { ok: false, error: `Gagal mengompilasi CSS (${cssPath}): ${msg}` };
      if (cssCache.size >= MAX_CSS_CACHE) {
        const first = cssCache.keys().next().value;
        if (first) cssCache.delete(first);
      }
      cssCache.set(cacheKey, res);
      return res;
    }
  }

  processed = rewriteRootRelativeUrlsInCss(processed, previewBasePath);
  processed = await inlineLocalUrlsInCssAsync(processed, projectId, workspaceDir, previewBasePath, false);
  const out = { ok: true, css: processed };
  if (cssCache.size >= MAX_CSS_CACHE) {
    const first = cssCache.keys().next().value;
    if (first) cssCache.delete(first);
  }
  cssCache.set(cacheKey, out);
  return out;
}

export async function bundlePreviewEntry(
  projectId: string,
  entrySubPath: string,
  workspaceDir: string,
  previewBasePath: string,
  sourceHash: string
): Promise<CachedBundle> {
  let realWorkspaceDir: string;
  try {
    realWorkspaceDir = fs.realpathSync(workspaceDir);
  } catch {
    return { ok: false, error: 'Direktori workspace proyek belum siap.' };
  }

  // Ensure package.json dependencies are installed inside the isolated workspace before bundling
  let expectedSandboxWorkspace = '';
  try {
    expectedSandboxWorkspace = realOrSame(getProjectWorkspaceDir(projectId));
  } catch {
    // Allow temporary non-DB test workspaces cleanly
  }
  if (expectedSandboxWorkspace && realWorkspaceDir === expectedSandboxWorkspace) {
    const depCheck = inspectMissingDependencies(realWorkspaceDir);
    if (depCheck.hasPackageJson && depCheck.missingPackages.length > 0) {
      await ensureProjectDependenciesInstalled(projectId);
    }
  }

  const hasNodeModules = fs.existsSync(path.join(realWorkspaceDir, 'node_modules')) ? 'nm1' : 'nm0';
  const cacheKey = `${projectId}:entry:${entrySubPath}:${sourceHash}:${previewBasePath}:${hasNodeModules}`;
  const cached = bundleCache.get(cacheKey);
  if (cached) return cached;

  const resolvedEntry =
    resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./${entrySubPath}`) ||
    (!entrySubPath.startsWith('client/')
      ? resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./client/${entrySubPath}`)
      : null);
  if (!resolvedEntry) {
    return { ok: false, error: `Entrypoint pratinjau tidak ditemukan: ${entrySubPath}` };
  }

  const workspaceRequire = createRequire(path.join(realWorkspaceDir, 'package.json'));

  const sandboxPlugin: esbuild.Plugin = {
    name: 'carmen-preview-sandbox-resolver',
    setup(build) {
      installViteWorkerStub(build);
      build.onResolve({ filter: /.*/ }, (args) => {
        const spec = args.path;
        if (!spec) return null;

        if (args.kind === 'entry-point') {
          return { path: resolvedEntry };
        }

        // Allow external CDN, data/blob, or rewritten CARMEN preview asset URLs
        if (/^(https?:\/\/|data:|blob:)/i.test(spec) || spec.startsWith('/preview/')) {
          return { path: spec, external: true };
        }

        // Exclude CSS url(...) font/image/asset references from JS/TS module validation
        if (args.kind === 'url-token') {
          if (/^(#|\/\/)/i.test(spec)) {
            return { path: spec, external: true };
          }
          const importerDir = args.resolveDir ? realOrSame(path.resolve(args.resolveDir)) : realWorkspaceDir;
          if (spec.startsWith('.')) {
            const resolvedUrlAsset = resolveInsideWorkspace(realWorkspaceDir, importerDir, spec);
            if (resolvedUrlAsset) return { path: resolvedUrlAsset };
          } else if (spec.startsWith('/')) {
            const resolvedRootAsset =
              resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./${spec.slice(1)}`) ||
              resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./public/${spec.slice(1)}`) ||
              resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./client/${spec.slice(1)}`);
            if (resolvedRootAsset) return { path: resolvedRootAsset };
            return { path: `${previewBasePath}${spec.replace(/^\/+/, '')}`, external: true };
          }
          return { path: spec, external: true };
        }

        // Block raw Node built-in modules explicitly in browser preview
        const bareBuiltin = spec.startsWith('node:') ? spec.slice(5) : spec.split('/')[0];
        if (spec.startsWith('node:') || BLOCKED_NODE_BUILTINS.has(bareBuiltin)) {
          return {
            errors: [
              {
                text: `Modul Node.js "${spec}" tidak dapat dijalankan di kode browser (client preview). Pindahkan logika server ke API backend.`,
              },
            ],
          };
        }

        // Vite root alias "@/..." -> src/... or client/src/... or ./... inside workspace
        if (spec.startsWith('@/')) {
          const aliasRel = spec.slice(2);
          const resolvedAlias =
            resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./src/${aliasRel}`) ||
            resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./client/src/${aliasRel}`) ||
            resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./${aliasRel}`) ||
            resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./client/${aliasRel}`);
          if (!resolvedAlias) {
            return {
              errors: [{ text: `Modul lokal "${spec}" tidak ditemukan di dalam workspace proyek.` }],
            };
          }
          return { path: resolvedAlias };
        }

        // Local relative or project root-relative import
        if (spec.startsWith('.') || spec.startsWith('/')) {
          const importerDir = args.resolveDir ? path.resolve(args.resolveDir) : realWorkspaceDir;
          let realImporterDir = importerDir;
          try {
            realImporterDir = fs.realpathSync(importerDir);
          } catch {
            // Keep normalized path
          }

          // Internal relative files inside an already-allowlisted host UI package (e.g. react-dom/cjs/*)
          if (
            spec.startsWith('.') &&
            (realImporterDir === HOST_NODE_MODULES_DIR || realImporterDir.startsWith(HOST_NODE_MODULES_DIR + path.sep))
          ) {
            const resolvedHost = resolveInsideWorkspace(HOST_NODE_MODULES_DIR, realImporterDir, spec);
            if (resolvedHost) return { path: resolvedHost };
          }

          const resolved =
            resolveInsideWorkspace(realWorkspaceDir, importerDir, spec) ||
            (spec.startsWith('/') && !spec.startsWith('/client/')
              ? resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./client/${spec.slice(1)}`)
              : null);
          if (!resolved) {
            return {
              errors: [{ text: `Modul lokal "${spec}" tidak ditemukan di dalam workspace proyek.` }],
            };
          }
          return { path: resolved };
        }

        const bareResolved = resolveBareDependency(spec, args.resolveDir, realWorkspaceDir, workspaceRequire);
        if (bareResolved) return { path: bareResolved };
        return {
          errors: [
            {
              text: `Dependensi "${spec}" tidak ditemukan di sandbox proyek. Jalankan npm install atau periksa import/package.json.`,
            },
          ],
        };
      });

      // Compile imported CSS (including Tailwind v4/v3) cleanly during bundling
      build.onLoad({ filter: /\.css$/i }, async (args) => {
        const real = fs.realpathSync(args.path);
        const insideWorkspace = real.startsWith(realWorkspaceDir + path.sep);
        const insideHostNodeModules =
          real.startsWith(HOST_NODE_MODULES_DIR + path.sep) || real === HOST_NODE_MODULES_DIR;
        if (!insideWorkspace && !insideHostNodeModules) {
          return { errors: [{ text: `Akses file CSS di luar workspace ditolak: ${path.basename(args.path)}` }] };
        }
        const rawCss = fs.readFileSync(real, 'utf8');
        const relName = insideWorkspace ? path.relative(realWorkspaceDir, real).replace(/\\/g, '/') : path.basename(real);
        const compiled = await compileCssForPreview(
          projectId,
          relName,
          rawCss,
          workspaceDir,
          previewBasePath,
          sourceHash
        );
        if (!compiled.ok) {
          return { errors: [{ text: compiled.error || `Gagal memproses CSS ${relName}` }] };
        }
        return { contents: compiled.css || '', loader: 'css' };
      });
    },
  };

  let out: CachedBundle;
  try {
    const result = await esbuild.build({
      entryPoints: [resolvedEntry],
      bundle: true,
      write: false,
      outdir: 'carmen_bundle',
      format: 'esm',
      platform: 'browser',
      target: ['es2020'],
      jsx: 'automatic',
      sourcemap: 'inline',
      absWorkingDir: realWorkspaceDir,
      define: {
        'process.env.NODE_ENV': '"development"',
      },
      loader: {
        '.ts': 'ts',
        '.tsx': 'tsx',
        '.js': 'js',
        '.mjs': 'js',
        '.jsx': 'jsx',
        '.json': 'json',
        '.png': 'dataurl',
        '.jpg': 'dataurl',
        '.jpeg': 'dataurl',
        '.gif': 'dataurl',
        '.webp': 'dataurl',
        '.svg': 'dataurl',
        '.woff': 'dataurl',
        '.woff2': 'dataurl',
        '.ttf': 'dataurl',
        '.eot': 'dataurl',
        '.wasm': 'binary',
      },
      plugins: [sandboxPlugin],
      logLevel: 'silent',
    });

    const jsOutput = result.outputFiles.find((f) => f.path.endsWith('.js') || f.path.endsWith('.mjs'));
    const cssOutputs = result.outputFiles.filter((f) => f.path.endsWith('.css'));

    if (!jsOutput) {
      out = { ok: false, error: `Bundler tidak menghasilkan output JavaScript untuk ${entrySubPath}.` };
    } else {
      let combinedJs = jsOutput.text;
      if (cssOutputs.length > 0) {
        const mergedCss = cssOutputs.map((f) => f.text).join('\n');
        const injectCssSnippet = `(function(){try{var id='carmen-bundled-style';var prev=document.getElementById(id);if(prev)prev.remove();var s=document.createElement('style');s.id=id;s.textContent=${serializeJsForHtmlScript(mergedCss)};document.head.appendChild(s);}catch(_){}})();\n`;
        combinedJs = `${injectCssSnippet}${combinedJs}`;
      }
      out = { ok: true, code: combinedJs };
    }
  } catch (err) {
    let rawMsg: string;
    if (err && typeof err === 'object' && Array.isArray((err as { errors?: unknown[] }).errors)) {
      const errs = (err as { errors: Array<{ text?: string; location?: { file?: string; line?: number } }> }).errors;
      rawMsg = errs
        .slice(0, 3)
        .map((e) => {
          const loc = e.location?.file
            ? `${e.location.file.replace(realWorkspaceDir + path.sep, '')}${e.location.line ? `:${e.location.line}` : ''}: `
            : '';
          return `${loc}${e.text || 'Build error'}`;
        })
        .join('\n');
    } else {
      rawMsg = err instanceof Error ? err.message : String(err);
    }
    const sanitized = scrubSecrets(rawMsg).split(realWorkspaceDir).join('');
    out = { ok: false, error: sanitized || `Gagal mengompilasi ${entrySubPath}.` };
  }

  if (bundleCache.size >= MAX_BUNDLE_CACHE) {
    const firstKey = bundleCache.keys().next().value;
    if (firstKey) bundleCache.delete(firstKey);
  }
  bundleCache.set(cacheKey, out);
  return out;
}

async function bundleInlineModuleCode(
  projectId: string,
  inlineCode: string,
  workspaceDir: string,
  previewBasePath: string,
  sourceHash: string
): Promise<CachedBundle> {
  const inlineHash = crypto.createHash('sha256').update(inlineCode).digest('hex').slice(0, 12);
  const cacheKey = `${projectId}:inline:${inlineHash}:${sourceHash}:${previewBasePath}`;
  const cached = bundleCache.get(cacheKey);
  if (cached) return cached;

  let realWorkspaceDir: string;
  try {
    realWorkspaceDir = fs.realpathSync(workspaceDir);
  } catch {
    return { ok: false, error: 'Direktori workspace proyek belum siap.' };
  }

  const workspaceRequire = createRequire(path.join(realWorkspaceDir, 'package.json'));
  const sandboxPlugin: esbuild.Plugin = {
    name: 'carmen-preview-inline-resolver',
    setup(build) {
      installViteWorkerStub(build);
      build.onResolve({ filter: /.*/ }, (args) => {
        const spec = args.path;
        if (!spec || args.kind === 'entry-point') return null;
        if (/^(https?:\/\/|data:|blob:)/i.test(spec) || spec.startsWith('/preview/')) {
          return { path: spec, external: true };
        }
        if (args.kind === 'url-token') {
          if (/^(#|\/\/)/i.test(spec)) {
            return { path: spec, external: true };
          }
          const importerDir = args.resolveDir ? realOrSame(path.resolve(args.resolveDir)) : realWorkspaceDir;
          if (spec.startsWith('.')) {
            const resolvedUrlAsset = resolveInsideWorkspace(realWorkspaceDir, importerDir, spec);
            if (resolvedUrlAsset) return { path: resolvedUrlAsset };
          } else if (spec.startsWith('/')) {
            const resolvedRootAsset =
              resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./${spec.slice(1)}`) ||
              resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./public/${spec.slice(1)}`);
            if (resolvedRootAsset) return { path: resolvedRootAsset };
            return { path: `${previewBasePath}${spec.replace(/^\/+/, '')}`, external: true };
          }
          return { path: spec, external: true };
        }
        const bareBuiltin = spec.startsWith('node:') ? spec.slice(5) : spec.split('/')[0];
        if (spec.startsWith('node:') || BLOCKED_NODE_BUILTINS.has(bareBuiltin)) {
          return {
            errors: [{ text: `Modul Node.js "${spec}" tidak dapat dijalankan di kode browser.` }],
          };
        }
        if (spec.startsWith('@/')) {
          const aliasRel = spec.slice(2);
          const resolvedAlias =
            resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./src/${aliasRel}`) ||
            resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./client/src/${aliasRel}`) ||
            resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./${aliasRel}`) ||
            resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./client/${aliasRel}`);
          if (!resolvedAlias) return { errors: [{ text: `Modul lokal "${spec}" tidak ditemukan.` }] };
          return { path: resolvedAlias };
        }
        if (spec.startsWith('.') || spec.startsWith('/')) {
          const importerDir = args.resolveDir ? path.resolve(args.resolveDir) : realWorkspaceDir;
          let realImporterDir = importerDir;
          try {
            realImporterDir = fs.realpathSync(importerDir);
          } catch {
            // Keep normalized
          }
          if (
            spec.startsWith('.') &&
            (realImporterDir === HOST_NODE_MODULES_DIR || realImporterDir.startsWith(HOST_NODE_MODULES_DIR + path.sep))
          ) {
            const resolvedHost = resolveInsideWorkspace(HOST_NODE_MODULES_DIR, realImporterDir, spec);
            if (resolvedHost) return { path: resolvedHost };
          }
          const resolved =
            resolveInsideWorkspace(realWorkspaceDir, importerDir, spec) ||
            (spec.startsWith('/') && !spec.startsWith('/client/')
              ? resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./client/${spec.slice(1)}`)
              : null);
          if (!resolved) return { errors: [{ text: `Modul lokal "${spec}" tidak ditemukan.` }] };
          return { path: resolved };
        }
        const bareResolved = resolveBareDependency(spec, args.resolveDir, realWorkspaceDir, workspaceRequire);
        if (bareResolved) return { path: bareResolved };
        return {
          errors: [{ text: `Dependensi "${spec}" tidak ditemukan di sandbox proyek.` }],
        };
      });

      build.onLoad({ filter: /\.css$/i }, async (args) => {
        const real = fs.realpathSync(args.path);
        const insideWorkspace = real.startsWith(realWorkspaceDir + path.sep);
        const insideHostNodeModules =
          real.startsWith(HOST_NODE_MODULES_DIR + path.sep) || real === HOST_NODE_MODULES_DIR;
        if (!insideWorkspace && !insideHostNodeModules) {
          return { errors: [{ text: `Akses file CSS ditolak: ${path.basename(args.path)}` }] };
        }
        const rawCss = fs.readFileSync(real, 'utf8');
        const relName = insideWorkspace ? path.relative(realWorkspaceDir, real).replace(/\\/g, '/') : path.basename(real);
        const compiled = await compileCssForPreview(projectId, relName, rawCss, workspaceDir, previewBasePath, sourceHash);
        if (!compiled.ok) return { errors: [{ text: compiled.error || `Gagal memproses CSS ${relName}` }] };
        return { contents: compiled.css || '', loader: 'css' };
      });
    },
  };

  let out: CachedBundle;
  try {
    const result = await esbuild.build({
      stdin: { contents: inlineCode, resolveDir: realWorkspaceDir, sourcefile: 'inline-module.tsx', loader: 'tsx' },
      bundle: true,
      write: false,
      outdir: 'carmen_bundle',
      format: 'esm',
      platform: 'browser',
      target: ['es2020'],
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' },
      plugins: [sandboxPlugin],
      logLevel: 'silent',
    });
    const jsOutput = result.outputFiles.find((f) => f.path.endsWith('.js') || f.path.endsWith('.mjs'));
    const cssOutputs = result.outputFiles.filter((f) => f.path.endsWith('.css'));
    if (!jsOutput) {
      out = { ok: false, error: 'Bundler tidak menghasilkan output untuk script module inline.' };
    } else {
      let combinedJs = jsOutput.text;
      if (cssOutputs.length > 0) {
        const mergedCss = cssOutputs.map((f) => f.text).join('\n');
        combinedJs = `(function(){try{var id='carmen-bundled-style';var prev=document.getElementById(id);if(prev)prev.remove();var s=document.createElement('style');s.id=id;s.textContent=${serializeJsForHtmlScript(mergedCss)};document.head.appendChild(s);}catch(_){}})();\n${combinedJs}`;
      }
      out = { ok: true, code: combinedJs };
    }
  } catch (err) {
    const msg = scrubSecrets(err instanceof Error ? err.message : String(err)).split(realWorkspaceDir).join('');
    out = { ok: false, error: msg || 'Gagal mengompilasi inline module script.' };
  }
  if (bundleCache.size >= MAX_BUNDLE_CACHE) {
    const firstKey = bundleCache.keys().next().value;
    if (firstKey) bundleCache.delete(firstKey);
  }
  bundleCache.set(cacheKey, out);
  return out;
}

async function bundleDistModuleEntry(
  projectId: string,
  resolvedDistRelPath: string,
  workspaceDir: string,
  sourceHash: string
): Promise<CachedBundle> {
  const cacheKey = `${projectId}:dist:${resolvedDistRelPath}:${sourceHash}`;
  const cached = bundleCache.get(cacheKey);
  if (cached) return cached;

  let realWorkspaceDir: string;
  try {
    realWorkspaceDir = fs.realpathSync(workspaceDir);
  } catch {
    return { ok: false, error: 'Direktori workspace proyek belum siap.' };
  }

  const candidateEntry = path.resolve(realWorkspaceDir, resolvedDistRelPath);
  if (!candidateEntry.startsWith(realWorkspaceDir + path.sep)) {
    return { ok: false, error: 'Path bundle dist di luar workspace ditolak.' };
  }
  let realEntry: string;
  try {
    const lstat = fs.lstatSync(candidateEntry);
    if (!lstat.isFile() || lstat.isSymbolicLink()) {
      return { ok: false, error: `Bundle dist tidak ditemukan: ${resolvedDistRelPath}` };
    }
    realEntry = fs.realpathSync(candidateEntry);
    if (!realEntry.startsWith(realWorkspaceDir + path.sep)) {
      return { ok: false, error: 'Path bundle dist tidak valid.' };
    }
  } catch {
    return { ok: false, error: `Bundle dist tidak ditemukan: ${resolvedDistRelPath}` };
  }

  const distRootDir = path.dirname(realEntry);
  const distConfinementPlugin: esbuild.Plugin = {
    name: 'carmen-preview-dist-confinement',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'entry-point') return { path: realEntry };
        const spec = args.path;
        if (!spec || /^(https?:\/\/|data:|blob:)/i.test(spec) || spec.startsWith('/preview/')) {
          return { path: spec, external: true };
        }
        if (spec.startsWith('.') || spec.startsWith('/')) {
          const clean = (spec.startsWith('/') ? spec.slice(1) : spec).split(/[?#]/)[0];
          const resolved = spec.startsWith('/')
            ? resolveInsideWorkspace(realWorkspaceDir, distRootDir, `./${clean}`) ||
              resolveInsideWorkspace(realWorkspaceDir, realWorkspaceDir, `./${clean}`)
            : resolveInsideWorkspace(realWorkspaceDir, args.resolveDir || distRootDir, `./${clean}`);
          if (resolved) return { path: resolved };
          return { errors: [{ text: `Chunk dist "${spec}" tidak ditemukan di workspace.` }] };
        }
        return { path: spec, external: true };
      });
    },
  };

  let out: CachedBundle;
  try {
    const result = await esbuild.build({
      entryPoints: [realEntry],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: ['es2020'],
      plugins: [distConfinementPlugin],
      logLevel: 'silent',
    });
    const jsOut = result.outputFiles.find((f) => f.path.endsWith('.js') || f.path.endsWith('.mjs')) || result.outputFiles[0];
    out = jsOut
      ? { ok: true, code: jsOut.text }
      : { ok: false, error: `Gagal menggabungkan chunk dist untuk ${resolvedDistRelPath}.` };
  } catch (err) {
    const msg = scrubSecrets(err instanceof Error ? err.message : String(err)).split(realWorkspaceDir).join('');
    out = { ok: false, error: msg || `Gagal menggabungkan bundle dist ${resolvedDistRelPath}.` };
  }

  if (bundleCache.size >= MAX_BUNDLE_CACHE) {
    const firstKey = bundleCache.keys().next().value;
    if (firstKey) bundleCache.delete(firstKey);
  }
  bundleCache.set(cacheKey, out);
  return out;
}

export async function preparePreviewHtmlDocument(opts: {
  projectId: string;
  rawHtml: string;
  workspaceDir: string;
  previewBasePath: string;
  token: string;
  useDist: boolean;
  sourceHash: string;
  bridgeOptions?: PreviewBridgeOptions;
  deferMissingDependencyInstall?: boolean;
}): Promise<PreviewStaticResult> {
  const {
    projectId,
    rawHtml,
    workspaceDir,
    previewBasePath,
    token,
    useDist,
    sourceHash,
    bridgeOptions,
    deferMissingDependencyInstall = false,
  } = opts;

  if (rawHtml.includes('<!-- carmen:blank-starter -->')) {
    const html = injectPreviewRuntimeBridge(
      rewriteRootRelativeUrlsInHtml(rawHtml, previewBasePath),
      projectId,
      token,
      previewBasePath,
      bridgeOptions
    );
    return { status: 200, contentType: 'text/html; charset=utf-8', body: html };
  }

  // Non-blocking dependency install check for HTML preview requests so GET /preview/:id/ never stalls 120s
  if (!useDist && deferMissingDependencyInstall) {
    const extracted = extractLocalAssetsFromHtml(rawHtml);
    const hasInlineModuleImports = /<script\b[^>]*type=(["'])module\1[^>]*>[\s\S]*?(?:^|\n)\s*(?:import|export)\s+/i.test(rawHtml);
    let anyNeedsBundle = hasInlineModuleImports;
    if (!anyNeedsBundle) {
      for (const entry of extracted.moduleEntries) {
        const ext = path.extname(entry).toLowerCase();
        if (ext === '.ts' || ext === '.tsx' || ext === '.jsx' || ext === '.mts' || ext === '.cts') {
          anyNeedsBundle = true;
          break;
        }
        const f = await resolveFileBytesAsync(projectId, entry, workspaceDir, false);
        if (f && /(^|\n)\s*(import|export)\s+/.test(f.buffer.toString('utf8'))) {
          anyNeedsBundle = true;
          break;
        }
      }
    }
    if (anyNeedsBundle) {
      const depCheck = inspectMissingDependencies(workspaceDir);
      const curState = getDependencyInstallState(projectId);
      if (depCheck.hasPackageJson && depCheck.missingPackages.length > 0) {
        const triggered = await triggerProjectDependenciesInstallIfNeededAsync(projectId);
        const latestState = getDependencyInstallState(projectId);
        if (triggered.started || latestState.status === 'installing') {
          const pkgMgr = latestState.packageManager ?? depCheck.packageManager;
          const missing = latestState.missingPackages.length > 0 ? latestState.missingPackages : depCheck.missingPackages;
          return {
            status: 202,
            contentType: 'application/json; charset=utf-8',
            installing: true,
            packageManager: pkgMgr,
            missingPackages: missing,
            body: JSON.stringify({
              installing: true,
              installStatus: 'installing',
              packageManager: pkgMgr,
              missingPackages: missing,
            }),
          };
        }
        if (latestState.status === 'error' && latestState.error) {
          return {
            status: 500,
            contentType: 'text/html; charset=utf-8',
            errorReason: 'DEP_INSTALL_FAILED',
            body: renderPreviewErrorHtml({
              projectId,
              status: 500,
              title: 'Instalasi dependensi gagal',
              message: latestState.error,
              code: 'DEP_INSTALL_FAILED',
              bridgeNonce: bridgeOptions?.bridgeNonce,
              parentOrigin: bridgeOptions?.parentOrigin,
              cspMeta: bridgeOptions?.cspMeta,
            }),
          };
        }
      } else if (curState.status === 'installing') {
        return {
          status: 202,
          contentType: 'application/json; charset=utf-8',
          installing: true,
          packageManager: curState.packageManager,
          missingPackages: curState.missingPackages,
          body: JSON.stringify({
            installing: true,
            installStatus: 'installing',
            packageManager: curState.packageManager,
            missingPackages: curState.missingPackages,
          }),
        };
      }
    }
  }

  let html = rawHtml;

  const maskHtmlCommentsForScan = (input: string): string =>
    input.replace(
      /<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>|(<!--[\s\S]*?-->)/gi,
      (full, comment?: string) => (comment ? ' '.repeat(comment.length) : full)
    );

  // 0) Strip local <link rel="modulepreload" ...> tags outside comments/scripts so opaque-origin srcDoc iframes never fire credential-less CORS chunk preloads
  html = html.replace(
    /<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>|<!--[\s\S]*?-->|<link\b([^>]*)>/gi,
    (fullTag, attrs?: string) => {
      if (attrs === undefined) return fullTag;
      if (!/\brel=(["'])modulepreload\1/i.test(attrs)) return fullTag;
      const hrefMatch = /\bhref=(["'])([^"']+)\1/i.exec(attrs);
      if (!hrefMatch) return fullTag;
      const norm = extractLocalSubPath(hrefMatch[2], previewBasePath);
      return norm ? '' : fullTag;
    }
  );

  // 1) Resolve & inline local <link rel="stylesheet" href="..."> (from dist/ or compiled CSS), ignoring comments
  const maskedForLinks = html.replace(
    /<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>|(<!--[\s\S]*?-->)/gi,
    (full) => ' '.repeat(full.length)
  );
  const linkMatches = Array.from(maskedForLinks.matchAll(/<link\b([^>]*)>/gi));
  let linkOffsetDelta = 0;
  for (const match of linkMatches) {
    const fullTag = match[0];
    const attrs = match[1] || '';
    const matchIndex = (match.index ?? 0) + linkOffsetDelta;
    if (!/\brel=(["'])stylesheet\1/i.test(attrs)) continue;
    const hrefMatch = /\bhref=(["'])([^"']+)\1/i.exec(attrs);
    if (!hrefMatch) continue;
    const norm = extractLocalSubPath(hrefMatch[2], previewBasePath);
    if (!norm) continue; // External CDN stylesheet stays untouched

    const cssFile = await resolveFileBytesAsync(projectId, norm, workspaceDir, useDist);
    if (!cssFile) {
      return {
        status: 404,
        contentType: 'text/html; charset=utf-8',
        body: renderPreviewErrorHtml({
          projectId,
          status: 404,
          title: 'Stylesheet tidak ditemukan',
          message: `Stylesheet "${norm}" tidak ditemukan pada proyek.`,
          code: 'MISSING_ASSET',
          bridgeNonce: bridgeOptions?.bridgeNonce,
          parentOrigin: bridgeOptions?.parentOrigin,
          cspMeta: bridgeOptions?.cspMeta,
        }),
      };
    }

    let cssText = cssFile.buffer.toString('utf8');
    if (cssFile.source !== 'dist') {
      const compiledCss = await compileCssForPreview(
        projectId,
        norm,
        cssText,
        workspaceDir,
        previewBasePath,
        sourceHash
      );
      if (!compiledCss.ok) {
        return {
          status: 500,
          contentType: 'text/html; charset=utf-8',
          body: renderPreviewErrorHtml({
            projectId,
            status: 500,
            title: 'Gagal mengompilasi CSS pratinjau',
            message: compiledCss.error || `Gagal memproses CSS ${norm}.`,
            code: 'CSS_BUILD_ERROR',
            bridgeNonce: bridgeOptions?.bridgeNonce,
            parentOrigin: bridgeOptions?.parentOrigin,
            cspMeta: bridgeOptions?.cspMeta,
          }),
        };
      }
      cssText = compiledCss.css || '';
    } else {
      cssText = await inlineLocalUrlsInCssAsync(
        rewriteRootRelativeUrlsInCss(cssText, previewBasePath),
        projectId,
        workspaceDir,
        previewBasePath,
        true
      );
    }

    const replacement = `<style data-carmen-asset="${escapeHtml(previewBasePath + norm)}">${escapeStyleBody(cssText)}</style>`;
    html = html.slice(0, matchIndex) + replacement + html.slice(matchIndex + fullTag.length);
    linkOffsetDelta += replacement.length - fullTag.length;
  }

  // 2) Resolve, compile, and inline local <script src="..."> (both module & classic) + inline module scripts, ignoring comments
  const maskedForScripts = maskHtmlCommentsForScan(html);
  const scriptMatches = Array.from(maskedForScripts.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi));
  let scriptOffsetDelta = 0;
  for (const match of scriptMatches) {
    const fullTag = match[0];
    const attrs = match[1] || '';
    const innerCode = match[2] || '';
    const scriptIndex = (match.index ?? 0) + scriptOffsetDelta;
    const isModule = /\btype=(["'])module\1/i.test(attrs);
    const srcMatch = /\bsrc=(["'])([^"']+)\1/i.exec(attrs);

    if (srcMatch) {
      const norm = extractLocalSubPath(srcMatch[2], previewBasePath);
      if (!norm) continue; // External CDN script stays untouched

      const jsFile = await resolveFileBytesAsync(projectId, norm, workspaceDir, useDist);
      if (!jsFile) {
        return {
          status: 404,
          contentType: 'text/html; charset=utf-8',
          body: renderPreviewErrorHtml({
            projectId,
            status: 404,
            title: 'Script pratinjau tidak ditemukan',
            message: `Script "${norm}" tidak ditemukan pada proyek.`,
            code: 'MISSING_SCRIPT',
            bridgeNonce: bridgeOptions?.bridgeNonce,
            parentOrigin: bridgeOptions?.parentOrigin,
            cspMeta: bridgeOptions?.cspMeta,
          }),
        };
      }

      const ext = path.extname(norm).toLowerCase();
      const rawStr = TEXT_EXTENSIONS.has(ext) ? jsFile.buffer.toString('utf8') : '';
      const isTsOrJsx = ext === '.ts' || ext === '.tsx' || ext === '.jsx' || ext === '.mts' || ext === '.cts';
      const isEsmWithImports =
        (ext === '.js' || ext === '.mjs') && /(^|\n)\s*(import|export)\s+/.test(rawStr);

      let finalJs = rawStr;
      if (jsFile.source !== 'dist' && (isTsOrJsx || isEsmWithImports)) {
        const bundled = await bundlePreviewEntry(projectId, norm, workspaceDir, previewBasePath, sourceHash);
        if (!bundled.ok) {
          return {
            status: 500,
            contentType: 'text/html; charset=utf-8',
            body: renderPreviewErrorHtml({
              projectId,
              status: 500,
              title: 'Build pratinjau gagal',
              message: bundled.error || `Gagal mengompilasi modul ${norm}.`,
              code: 'JS_BUILD_ERROR',
              bridgeNonce: bridgeOptions?.bridgeNonce,
              parentOrigin: bridgeOptions?.parentOrigin,
              cspMeta: bridgeOptions?.cspMeta,
            }),
          };
        }
        finalJs = bundled.code || '';
      } else if (jsFile.source === 'dist') {
        const distJs = jsFile.buffer.toString('utf8');
        const hasRelativeChunkImports =
          isModule && /(?:^|[;{\n])\s*import\s+[\s\S]*?from\s*["']\.\/|import\s*\(\s*["']\.\//.test(distJs);
        if (hasRelativeChunkImports) {
          const bundledDist = await bundleDistModuleEntry(projectId, jsFile.resolvedPath, workspaceDir, sourceHash);
          if (!bundledDist.ok) {
            return {
              status: 500,
              contentType: 'text/html; charset=utf-8',
              errorReason: 'DIST_BUNDLE_ERROR',
              body: renderPreviewErrorHtml({
                projectId,
                status: 500,
                title: 'Gagal memuat bundle dist pratinjau',
                message: bundledDist.error || `Gagal menggabungkan chunk dist untuk ${norm}.`,
                code: 'DIST_BUNDLE_ERROR',
                bridgeNonce: bridgeOptions?.bridgeNonce,
                parentOrigin: bridgeOptions?.parentOrigin,
                cspMeta: bridgeOptions?.cspMeta,
              }),
            };
          }
          finalJs = bundledDist.code || '';
        } else {
          finalJs = distJs;
        }
      }

      const typeAttr = isModule ? ' type="module"' : '';
      const replacement = `<script${typeAttr} data-carmen-asset="${escapeHtml(previewBasePath + norm)}">${escapeScriptBody(finalJs)}</script>`;
      html = html.slice(0, scriptIndex) + replacement + html.slice(scriptIndex + fullTag.length);
      scriptOffsetDelta += replacement.length - fullTag.length;
      continue;
    }

    if (isModule && /(^|\n)\s*(import|export)\s+/.test(innerCode)) {
      const bundledInline = await bundleInlineModuleCode(
        projectId,
        innerCode,
        workspaceDir,
        previewBasePath,
        sourceHash
      );
      if (!bundledInline.ok) {
        return {
          status: 500,
          contentType: 'text/html; charset=utf-8',
          body: renderPreviewErrorHtml({
            projectId,
            status: 500,
            title: 'Build modul inline pratinjau gagal',
            message: bundledInline.error || 'Gagal mengompilasi script module inline.',
            code: 'JS_BUILD_ERROR',
            bridgeNonce: bridgeOptions?.bridgeNonce,
            parentOrigin: bridgeOptions?.parentOrigin,
            cspMeta: bridgeOptions?.cspMeta,
          }),
        };
      }
      const replacement = `<script type="module">${escapeScriptBody(bundledInline.code || '')}</script>`;
      html = html.slice(0, scriptIndex) + replacement + html.slice(scriptIndex + fullTag.length);
      scriptOffsetDelta += replacement.length - fullTag.length;
    }
  }

  // 3) Rewrite remaining root-relative URLs in HTML
  html = rewriteRootRelativeUrlsInHtml(html, previewBasePath);

  // 4) Inline small local <img> assets (<= 512 KB) so opaque-origin iframes behind auth proxies never lose images
  const imgRegex = /<img\b([^>]*?)\bsrc=(["'])([^"']+)\2([^>]*)>/gi;
  const imgMatches = Array.from(html.matchAll(imgRegex));
  const resolvedImages = new Map<string, string>();
  for (const m of imgMatches) {
    const norm = extractLocalSubPath(m[3], previewBasePath);
    if (!norm || resolvedImages.has(norm)) continue;
    const found = await resolveFileBytesAsync(projectId, norm, workspaceDir, useDist);
    if (!found || found.buffer.length > 512 * 1024) continue;
    const mime = getPreviewMimeType(norm);
    if (!mime.startsWith('image/')) continue;
    resolvedImages.set(norm, `data:${mime};base64,${found.buffer.toString('base64')}`);
  }
  html = html.replace(imgRegex, (full, pre, quote, srcVal, post) => {
    const norm = extractLocalSubPath(srcVal, previewBasePath);
    if (!norm) return full;
    const dataUri = resolvedImages.get(norm);
    if (!dataUri) return full;
    return `<img${pre}src=${quote}${dataUri}${quote} data-carmen-src=${quote}${escapeHtml(previewBasePath + norm)}${quote}${post}>`;
  });

  html = injectPreviewRuntimeBridge(html, projectId, token, previewBasePath, bridgeOptions);
  return {
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: html,
  };
}

export async function servePreviewStaticAsset(opts: {
  projectId: string;
  cleanedSub: string;
  previewBasePath: string;
  token: string;
  bridgeOptions?: PreviewBridgeOptions;
  deferMissingDependencyInstall?: boolean;
}): Promise<PreviewStaticResult> {
  const {
    projectId,
    cleanedSub: rawCleanedSub,
    previewBasePath,
    token,
    bridgeOptions,
    deferMissingDependencyInstall = false,
  } = opts;
  const cleanedSub = normalizeProjectPath(rawCleanedSub);
  if (!cleanedSub) {
    return {
      status: 400,
      contentType: 'text/plain; charset=utf-8',
      errorReason: 'INVALID_PATH',
      body: 'Path pratinjau tidak valid.',
    };
  }
  const workspaceDir = getProjectWorkspaceDir(projectId);
  const useDist = isFreshDistAvailable(workspaceDir);
  const sourceHash = await computeProjectSourceHashAsync(projectId);

  const found = await resolveFileBytesAsync(projectId, cleanedSub, workspaceDir, useDist);

  if (cleanedSub === 'index.html') {
    if (!found) {
      const msg = 'File index.html tidak ditemukan pada proyek.';
      return {
        status: 404,
        contentType: 'text/html; charset=utf-8',
        errorReason: 'MISSING_INDEX',
        body: renderPreviewErrorHtml({
          projectId,
          status: 404,
          title: 'Halaman pratinjau tidak ditemukan',
          message: msg,
          code: 'MISSING_INDEX',
          bridgeNonce: bridgeOptions?.bridgeNonce,
          parentOrigin: bridgeOptions?.parentOrigin,
          cspMeta: bridgeOptions?.cspMeta,
        }),
      };
    }
    return await preparePreviewHtmlDocument({
      projectId,
      rawHtml: found.buffer.toString('utf8'),
      workspaceDir,
      previewBasePath,
      token,
      useDist,
      sourceHash,
      bridgeOptions,
      deferMissingDependencyInstall,
    });
  }

  if (!found) {
    return {
      status: 404,
      contentType: 'text/plain; charset=utf-8',
      body: `File pratinjau tidak ditemukan: ${cleanedSub}`,
    };
  }

  const ext = path.extname(cleanedSub).toLowerCase();

  // Handle TypeScript / JSX / TSX or ESM module scripts (when not already built in dist/)
  if (found.source !== 'dist') {
    const isTsOrJsx = ext === '.ts' || ext === '.tsx' || ext === '.jsx' || ext === '.mts' || ext === '.cts';
    const rawStr = TEXT_EXTENSIONS.has(ext) ? found.buffer.toString('utf8') : '';
    const isEsmWithImports =
      (ext === '.js' || ext === '.mjs') &&
      /(^|\n)\s*(import|export)\s+/.test(rawStr);

    if (isTsOrJsx || isEsmWithImports) {
      const bundled = await bundlePreviewEntry(projectId, cleanedSub, workspaceDir, previewBasePath, sourceHash);
      if (!bundled.ok) {
        return {
          status: 500,
          contentType: 'text/plain; charset=utf-8',
          errorReason: 'JS_BUILD_ERROR',
          body: bundled.error || `Gagal mengompilasi modul ${cleanedSub}.`,
        };
      }
      return {
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        body: bundled.code || '',
      };
    }

    if (ext === '.css') {
      const compiledCss = await compileCssForPreview(
        projectId,
        cleanedSub,
        rawStr,
        workspaceDir,
        previewBasePath,
        sourceHash
      );
      if (!compiledCss.ok) {
        return {
          status: 500,
          contentType: 'text/plain; charset=utf-8',
          errorReason: 'CSS_BUILD_ERROR',
          body: compiledCss.error || `Gagal memproses CSS ${cleanedSub}.`,
        };
      }
      return {
        status: 200,
        contentType: 'text/css; charset=utf-8',
        body: compiledCss.css || '',
      };
    }
  }

  if (ext === '.html' || ext === '.htm') {
    return await preparePreviewHtmlDocument({
      projectId,
      rawHtml: found.buffer.toString('utf8'),
      workspaceDir,
      previewBasePath,
      token,
      useDist,
      sourceHash,
      bridgeOptions,
      deferMissingDependencyInstall,
    });
  }

  return {
    status: 200,
    contentType: getPreviewMimeType(cleanedSub),
    body: found.buffer,
  };
}

export async function inspectPreviewEntryHealth(projectId: string): Promise<{
  ok: boolean;
  error?: string;
  installing?: boolean;
  packageManager?: 'npm' | 'bun';
  missingPackages?: string[];
}> {
  const workspaceDir = getProjectWorkspaceDir(projectId);
  const useDist = isFreshDistAvailable(workspaceDir);
  const sourceHash = await computeProjectSourceHashAsync(projectId);

  const indexFile = await resolveFileBytesAsync(projectId, 'index.html', workspaceDir, useDist);
  if (!indexFile) {
    return { ok: false, error: 'File index.html tidak ditemukan pada proyek.' };
  }

  const html = indexFile.buffer.toString('utf8');
  if (html.includes('<!-- carmen:blank-starter -->') || useDist) {
    return { ok: true };
  }

  const { moduleEntries, classicScripts, stylesheets } = extractLocalAssetsFromHtml(html);

  let anyEntryNeedsBundle = /<script\b[^>]*type=(["'])module\1[^>]*>[\s\S]*?(?:^|\n)\s*(?:import|export)\s+/i.test(html);
  if (!anyEntryNeedsBundle) {
    for (const entry of moduleEntries) {
      const jsFile = await resolveFileBytesAsync(projectId, entry, workspaceDir, false);
      if (!jsFile) continue;
      const ext = path.extname(entry).toLowerCase();
      if (
        ext === '.ts' ||
        ext === '.tsx' ||
        ext === '.jsx' ||
        ext === '.mts' ||
        ext === '.cts' ||
        /(^|\n)\s*(import|export)\s+/.test(jsFile.buffer.toString('utf8'))
      ) {
        anyEntryNeedsBundle = true;
        break;
      }
    }
  }

  if (anyEntryNeedsBundle) {
    const depCheck = inspectMissingDependencies(workspaceDir);
    if (depCheck.hasPackageJson && depCheck.missingPackages.length > 0) {
      const triggered = await triggerProjectDependenciesInstallIfNeededAsync(projectId);
      const curState = getDependencyInstallState(projectId);
      if (triggered.started || curState.status === 'installing') {
        return {
          ok: false,
          installing: true,
          packageManager: curState.packageManager,
          missingPackages: curState.missingPackages.length > 0 ? curState.missingPackages : depCheck.missingPackages,
        };
      }
      if (curState.status === 'error' && curState.error) {
        return {
          ok: false,
          error: curState.error,
          packageManager: curState.packageManager,
          missingPackages: curState.missingPackages.length > 0 ? curState.missingPackages : depCheck.missingPackages,
        };
      }
    }
  }

  for (const cssPath of stylesheets) {
    const cssFile = await resolveFileBytesAsync(projectId, cssPath, workspaceDir, false);
    if (!cssFile) {
      return { ok: false, error: `Stylesheet tidak ditemukan: ${cssPath}` };
    }
    const compiled = await compileCssForPreview(
      projectId,
      cssPath,
      cssFile.buffer.toString('utf8'),
      workspaceDir,
      `/preview/${projectId}/`,
      sourceHash
    );
    if (!compiled.ok) {
      return { ok: false, error: compiled.error };
    }
  }

  for (const scriptPath of classicScripts) {
    const jsFile = await resolveFileBytesAsync(projectId, scriptPath, workspaceDir, false);
    if (!jsFile) {
      return { ok: false, error: `Script tidak ditemukan: ${scriptPath}` };
    }
  }

  for (const entry of moduleEntries) {
    const jsFile = await resolveFileBytesAsync(projectId, entry, workspaceDir, false);
    if (!jsFile) {
      return { ok: false, error: `Entrypoint module tidak ditemukan: ${entry}` };
    }
    const ext = path.extname(entry).toLowerCase();
    const needsBundle =
      ext === '.ts' ||
      ext === '.tsx' ||
      ext === '.jsx' ||
      ext === '.mts' ||
      ext === '.cts' ||
      /(^|\n)\s*(import|export)\s+/.test(jsFile.buffer.toString('utf8'));
    if (needsBundle) {
      const bundled = await bundlePreviewEntry(
        projectId,
        entry,
        workspaceDir,
        `/preview/${projectId}/`,
        sourceHash
      );
      if (!bundled.ok) {
        return { ok: false, error: bundled.error };
      }
    }
  }

  return { ok: true };
}
