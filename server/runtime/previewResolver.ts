import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type * as esbuild from 'esbuild';

export const SAFE_BROWSER_PACKAGES = new Set([
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'lucide-react',
  'motion',
  'motion/react',
  '@monaco-editor/react',
  '@monaco-editor/loader',
  'monaco-editor',
  'state-local',
]);

export const SAFE_TRANSITIVE_BROWSER_PACKAGES = new Set([
  'react',
  'react-dom',
  'scheduler',
  'motion-dom',
  'motion-utils',
  'tslib',
  'clsx',
  '@monaco-editor/loader',
  'state-local',
]);

export const HOST_NODE_MODULES_DIR = (() => {
  try {
    return fs.realpathSync(path.resolve(process.cwd(), 'node_modules'));
  } catch {
    return path.resolve(process.cwd(), 'node_modules');
  }
})();

export const BLOCKED_NODE_BUILTINS = new Set([
  'assert',
  'buffer',
  'child_process',
  'cluster',
  'crypto',
  'dgram',
  'dns',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'querystring',
  'readline',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
]);

const hostRequire = createRequire(import.meta.url);

export function isInsideDir(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

export function realOrSame(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export function topLevelPackageName(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

export function resolveInsideWorkspace(
  realWorkspaceDir: string,
  importerDir: string,
  specifier: string
): string | null {
  const baseDir = specifier.startsWith('/') ? realWorkspaceDir : importerDir;
  const rawSpec = specifier.startsWith('/') ? specifier.slice(1) : specifier;
  const cleanSpec = rawSpec.split(/[?#]/)[0];
  const candidateBase = path.resolve(baseDir, cleanSpec);
  if (!candidateBase.startsWith(realWorkspaceDir + path.sep) && candidateBase !== realWorkspaceDir) {
    return null;
  }

  const allowContainedSymlinks = realOrSame(importerDir).split(path.sep).includes('node_modules');

  const probes = [
    candidateBase,
    `${candidateBase}.tsx`,
    `${candidateBase}.ts`,
    `${candidateBase}.jsx`,
    `${candidateBase}.js`,
    `${candidateBase}.mjs`,
    `${candidateBase}.json`,
    `${candidateBase}.css`,
    path.join(candidateBase, 'index.tsx'),
    path.join(candidateBase, 'index.ts'),
    path.join(candidateBase, 'index.jsx'),
    path.join(candidateBase, 'index.js'),
    path.join(candidateBase, 'index.mjs'),
  ];

  for (const probe of probes) {
    try {
      const lstat = fs.lstatSync(probe);
      if (lstat.isSymbolicLink() && !allowContainedSymlinks) continue;
      const real = fs.realpathSync(probe);
      const stat = fs.statSync(real);
      if (!stat.isFile()) continue;
      if (real.startsWith(realWorkspaceDir + path.sep)) {
        return real;
      }
    } catch {
      // Probe next extension
    }
  }
  return null;
}

export function isAllowedSafeBrowserPackage(specifier: string): boolean {
  if (specifier.includes('..') || specifier.includes('\\')) return false;
  if (SAFE_BROWSER_PACKAGES.has(specifier)) return true;
  if (
    specifier.startsWith('react/') ||
    specifier.startsWith('react-dom/') ||
    specifier.startsWith('lucide-react/') ||
    specifier.startsWith('motion/') ||
    specifier.startsWith('monaco-editor/') ||
    specifier.startsWith('@monaco-editor/react/')
  ) {
    return true;
  }
  return false;
}

function extractConditionalExport(node: unknown): string | null {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = extractConditionalExport(item);
      if (hit) return hit;
    }
    return null;
  }
  if (node && typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    for (const key of ['browser', 'import', 'module', 'default', 'require', 'style']) {
      if (key in rec) {
        const hit = extractConditionalExport(rec[key]);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function resolvePackageSubpathFromDir(pkgDir: string, subPath: string, realWorkspaceDir: string): string | null {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const exportKey = subPath ? `./${subPath}` : '.';

  const verifyFile = (relOrAbs: string): string | null => {
    const candidate = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(pkgDir, relOrAbs);
    const probes = [
      candidate,
      `${candidate}.mjs`,
      `${candidate}.js`,
      `${candidate}.css`,
      path.join(candidate, 'index.mjs'),
      path.join(candidate, 'index.js'),
    ];
    for (const p of probes) {
      try {
        const real = fs.realpathSync(p);
        if (fs.statSync(real).isFile() && isInsideDir(real, realWorkspaceDir)) {
          return real;
        }
      } catch {
        // try next
      }
    }
    return null;
  };

  try {
    if (fs.existsSync(pkgJsonPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        exports?: unknown;
        browser?: unknown;
        module?: string;
        main?: string;
      };
      if (pkg.exports) {
        let target: string | null = null;
        if (typeof pkg.exports === 'string') {
          if (exportKey === '.') target = pkg.exports;
        } else if (typeof pkg.exports === 'object' && pkg.exports !== null) {
          const expObj = pkg.exports as Record<string, unknown>;
          if (exportKey in expObj) {
            target = extractConditionalExport(expObj[exportKey]);
          } else if (exportKey === '.' && !Object.keys(expObj).some((k) => k.startsWith('.'))) {
            target = extractConditionalExport(expObj);
          } else {
            for (const [pattern, val] of Object.entries(expObj)) {
              if (!pattern.includes('*')) continue;
              const [prefix, suffix] = pattern.split('*');
              if (exportKey.startsWith(prefix) && exportKey.endsWith(suffix)) {
                const wildcard = exportKey.slice(prefix.length, exportKey.length - suffix.length);
                const rawTarget = extractConditionalExport(val);
                if (rawTarget) {
                  target = rawTarget.replace(/\*/g, wildcard);
                  break;
                }
              }
            }
          }
        }
        if (target) {
          const hit = verifyFile(target);
          if (hit) return hit;
        }
      }

      if (exportKey === '.') {
        const candidates = [
          typeof pkg.browser === 'string' ? pkg.browser : null,
          typeof pkg.module === 'string' ? pkg.module : null,
          typeof pkg.main === 'string' ? pkg.main : null,
          'index.mjs',
          'index.js',
        ];
        for (const cand of candidates) {
          if (!cand) continue;
          const hit = verifyFile(cand);
          if (hit) return hit;
        }
      }
    }
  } catch {
    // Fallback to direct file probe
  }

  return verifyFile(subPath || 'index.js');
}

function resolveFromWorkspaceNodeModules(
  spec: string,
  importerDir: string,
  realWorkspaceDir: string
): string | null {
  if (!spec || spec.includes('..') || spec.includes('\\')) return null;
  const parts = spec.split('/');
  const pkgName = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  const subPath = spec.startsWith('@') ? parts.slice(2).join('/') : parts.slice(1).join('/');
  if (!pkgName) return null;

  let cursor = isInsideDir(importerDir, realWorkspaceDir) ? importerDir : realWorkspaceDir;
  while (isInsideDir(cursor, realWorkspaceDir)) {
    const candidatePkgDir = path.join(cursor, 'node_modules', ...pkgName.split('/'));
    if (fs.existsSync(candidatePkgDir)) {
      const resolved = resolvePackageSubpathFromDir(candidatePkgDir, subPath, realWorkspaceDir);
      if (resolved) return resolved;
    }
    if (cursor === realWorkspaceDir) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

export function resolveBareDependency(
  spec: string,
  resolveDir: string | undefined,
  realWorkspaceDir: string,
  workspaceRequire: NodeRequire
): string | null {
  const importerDir = resolveDir ? realOrSame(path.resolve(resolveDir)) : realWorkspaceDir;
  const importerInWorkspace = isInsideDir(importerDir, realWorkspaceDir);
  const importerInHost = isInsideDir(importerDir, HOST_NODE_MODULES_DIR);

  const esmFound = resolveFromWorkspaceNodeModules(spec, importerDir, realWorkspaceDir);
  if (esmFound) return esmFound;

  const workspaceResolvers: NodeRequire[] = [];
  if (importerInWorkspace) workspaceResolvers.push(createRequire(path.join(importerDir, 'noop.js')));
  workspaceResolvers.push(workspaceRequire);
  for (const req of workspaceResolvers) {
    try {
      const found = realOrSame(req.resolve(spec));
      if (found.startsWith(realWorkspaceDir + path.sep)) return found;
    } catch {
      // coba resolver berikutnya / allowlist host
    }
  }

  const importerInNodeModules =
    importerInHost || (importerInWorkspace && importerDir.split(path.sep).includes('node_modules'));
  if (
    isAllowedSafeBrowserPackage(spec) ||
    (importerInNodeModules && SAFE_TRANSITIVE_BROWSER_PACKAGES.has(topLevelPackageName(spec)))
  ) {
    const hostResolvers: NodeRequire[] = [];
    if (importerInHost) hostResolvers.push(createRequire(path.join(importerDir, 'noop.js')));
    hostResolvers.push(hostRequire);
    for (const req of hostResolvers) {
      try {
        const found = realOrSame(req.resolve(spec));
        if (found.startsWith(HOST_NODE_MODULES_DIR + path.sep)) return found;
      } catch {
        // lanjut ke error dependensi hilang
      }
    }
  }
  return null;
}

export function installViteWorkerStub(build: esbuild.PluginBuild): void {
  build.onResolve({ filter: /\?worker$/ }, (args) => ({ path: args.path, namespace: 'carmen-vite-worker-stub' }));
  build.onLoad({ filter: /.*/, namespace: 'carmen-vite-worker-stub' }, () => ({
    contents:
      'export default class PreviewWorkerStub { constructor() { throw new Error("Web Worker tidak tersedia di pratinjau sandbox."); } }',
    loader: 'js',
  }));
}
