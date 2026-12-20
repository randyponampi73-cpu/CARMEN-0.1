import path from 'node:path';

export type WorkspaceToolingKind = 'single' | 'npm' | 'pnpm' | 'yarn' | 'multi-package';

export type PackageRole =
  | 'frontend'
  | 'backend'
  | 'fullstack'
  | 'shared'
  | 'database'
  | 'tooling'
  | 'unknown';

export interface WorkspacePackageInfo {
  name: string;
  rootDir: string;
  packageJsonPath: string;
  role: PackageRole;
  frameworks: string[];
  entryPoints: string[];
  buildScripts: Record<string, string>;
  testScripts: Record<string, string>;
  devScripts: Record<string, string>;
  internalDependencies: string[];
  externalDependencies: string[];
  fileCount: number;
}

export interface MonorepoTopology {
  isMonorepo: boolean;
  workspaceKind: WorkspaceToolingKind;
  workspaceRoot: string;
  workspaceGlobs: string[];
  sharedConfigs: string[];
  packages: WorkspacePackageInfo[];
  packageGraph: Array<{ fromPackage: string; toPackage: string; evidenceFile: string }>;
  packageEntryMap: Record<string, { rootDir: string; mainEntry: string | null }>;
}

interface ParsedPackageJson {
  name?: string;
  main?: string;
  module?: string;
  types?: string;
  exports?: unknown;
  workspaces?: string[] | { packages?: string[] };
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

function safeParsePackageJson(content: string): ParsedPackageJson | null {
  try {
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as ParsedPackageJson)
      : null;
  } catch {
    return null;
  }
}

/**
 * Safely parses `packages:` globs from `pnpm-workspace.yaml` without arbitrary YAML execution.
 */
export function parsePnpmWorkspaceGlobs(yamlText: string): string[] {
  const globs: string[] = [];
  const lines = yamlText.split(/\r?\n/);
  let inPackages = false;
  for (const rawLine of lines) {
    const stripped = rawLine.replace(/#.*$/, '');
    if (!stripped.trim()) continue;
    if (/^\s*packages\s*:\s*$/.test(stripped)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (/^[A-Za-z0-9_-]+\s*:/.test(stripped)) {
        inPackages = false;
        continue;
      }
      const itemMatch = stripped.match(/^\s*-\s*['"]?([^'"]+)['"]?\s*$/);
      if (itemMatch?.[1]) {
        const g = itemMatch[1].trim();
        if (g && !g.startsWith('!')) globs.push(g);
      }
    }
  }
  return globs;
}

function workspaceGlobMatchesDir(globPattern: string, dirPath: string): boolean {
  const normGlob = globPattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const normDir = dirPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normGlob || !normDir) return false;
  if (normGlob === normDir) return true;
  if (normGlob.endsWith('/*')) {
    const prefix = normGlob.slice(0, -2);
    if (!normDir.startsWith(`${prefix}/`)) return false;
    const rest = normDir.slice(prefix.length + 1);
    return rest.length > 0 && !rest.includes('/');
  }
  if (normGlob.endsWith('/**')) {
    const prefix = normGlob.slice(0, -3);
    return normDir === prefix || normDir.startsWith(`${prefix}/`);
  }
  const regexStr = `^${normGlob
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]+')}$`;
  return new RegExp(regexStr).test(normDir);
}

function resolvePackageEntryFile(
  rootDir: string,
  pkg: ParsedPackageJson,
  allFileSet: Set<string>
): { entryPoints: string[]; mainEntry: string | null } {
  const join = (rel: string) => {
    const clean = rel.replace(/^\.\//, '').replace(/^\/+/, '');
    return rootDir === '.' ? clean : path.posix.join(rootDir, clean);
  };

  const candidates: string[] = [];
  const pushIfString = (val: unknown) => {
    if (typeof val === 'string' && val.trim()) candidates.push(val.trim());
  };

  pushIfString(pkg.main);
  pushIfString(pkg.module);
  if (pkg.exports && typeof pkg.exports === 'object') {
    const expObj = pkg.exports as Record<string, unknown>;
    const dot = expObj['.'];
    if (typeof dot === 'string') {
      pushIfString(dot);
    } else if (dot && typeof dot === 'object') {
      const dotObj = dot as Record<string, unknown>;
      pushIfString(dotObj.import);
      pushIfString(dotObj.default);
      pushIfString(dotObj.require);
    }
  }

  candidates.push(
    'src/index.ts',
    'src/index.tsx',
    'src/main.tsx',
    'src/main.ts',
    'src/server.ts',
    'server/index.ts',
    'server/index.mjs',
    'server.ts',
    'index.ts',
    'index.js',
    'index.mjs',
    'index.html'
  );

  const found: string[] = [];
  for (const cand of candidates) {
    const full = join(cand);
    const probePaths = [
      full,
      full.replace(/\.js$/, '.ts'),
      full.replace(/\.js$/, '.tsx'),
      full.replace(/^dist\//, 'src/').replace(/\.js$/, '.ts'),
      rootDir !== '.' ? full.replace(`${rootDir}/dist/`, `${rootDir}/src/`).replace(/\.js$/, '.ts') : full,
    ];
    for (const p of probePaths) {
      if (allFileSet.has(p) && !found.includes(p)) {
        found.push(p);
        break;
      }
    }
  }

  const codeEntry =
    found.find((p) => /\.(ts|tsx|mts|js|jsx|mjs|cjs)$/.test(p)) ??
    found[0] ??
    null;

  return { entryPoints: found.slice(0, 6), mainEntry: codeEntry };
}

function detectFrameworksFromDeps(
  allDeps: Set<string>,
  pkgFiles: string[]
): string[] {
  const frameworks: string[] = [];
  const hasDep = (name: string) => allDeps.has(name);
  const hasFilePattern = (re: RegExp) => pkgFiles.some((f) => re.test(f));

  if (hasDep('next')) frameworks.push('nextjs');
  if (hasDep('react')) frameworks.push('react');
  if (hasDep('vue')) frameworks.push('vue');
  if (hasDep('svelte')) frameworks.push('svelte');
  if (hasDep('vite') || hasFilePattern(/(^|\/)vite\.config\./)) frameworks.push('vite');
  if (hasDep('tailwindcss') || hasDep('@tailwindcss/vite')) frameworks.push('tailwindcss');
  if (hasDep('express')) frameworks.push('express');
  if (hasDep('fastify')) frameworks.push('fastify');
  if (hasDep('hono')) frameworks.push('hono');
  if (hasDep('@nestjs/core')) frameworks.push('nestjs');
  if (hasDep('prisma') || hasDep('@prisma/client') || hasFilePattern(/schema\.prisma$/)) frameworks.push('prisma');
  if (hasDep('drizzle-orm')) frameworks.push('drizzle');
  const hasSqliteDriver = hasDep('better-sqlite3') || hasDep('sqlite3');
  if (hasDep('pg') || (hasFilePattern(/(^|\/)schema\.sql$/) && !hasSqliteDriver)) frameworks.push('postgresql');
  if (hasSqliteDriver) frameworks.push('sqlite');

  return frameworks;
}

function inferPackageRole(
  rootDir: string,
  frameworks: string[],
  pkgFiles: string[]
): PackageRole {
  const lowerDir = rootDir.toLowerCase();
  const hasFrontend =
    frameworks.some((f) => ['react', 'vue', 'svelte', 'nextjs', 'vite'].includes(f)) ||
    pkgFiles.some((f) => /(^|\/)index\.html$/.test(f));
  const hasBackend =
    frameworks.some((f) => ['express', 'fastify', 'hono', 'nestjs'].includes(f)) ||
    pkgFiles.some((f) => /(^|\/)(server|api)\/[^/]+\.(ts|js|mjs)$/.test(f) || /(^|\/)server\.(ts|js|mjs)$/.test(f));
  const hasDb =
    frameworks.some((f) => ['prisma', 'drizzle', 'postgresql', 'sqlite'].includes(f)) ||
    pkgFiles.some((f) => /\.sql$/i.test(f));

  if (/(^|\/)(db|database|prisma|schema)/.test(lowerDir) || (hasDb && !hasFrontend && !hasBackend)) {
    return 'database';
  }
  if (hasFrontend && hasBackend) return 'fullstack';
  if (hasFrontend) return 'frontend';
  if (hasBackend) return 'backend';
  if (/(^|\/)(packages|shared|libs|common|ui|types|sdk|core)\b/.test(lowerDir)) {
    return 'shared';
  }
  if (/(^|\/)(scripts|tools|config|eslint|tsconfig)/.test(lowerDir)) {
    return 'tooling';
  }
  return 'unknown';
}

/**
 * Deterministically detects monorepo topology, workspace boundaries, per-package frameworks,
 * scripts, entrypoints, and internal workspace dependency edges from real repository files.
 */
export function detectMonorepoTopology(
  files: Array<{ path: string; content: string }>
): MonorepoTopology {
  const byPath = new Map<string, string>();
  for (const f of files) {
    byPath.set(f.path, f.content);
  }
  const allPaths = Array.from(byPath.keys());
  const allFileSet = new Set(allPaths);

  const rootPkgRaw = byPath.get('package.json');
  const rootPkg = rootPkgRaw ? safeParsePackageJson(rootPkgRaw) : null;
  const pnpmYaml = byPath.get('pnpm-workspace.yaml');
  const hasYarnLock = allFileSet.has('yarn.lock') || allFileSet.has('.yarnrc.yml');
  const hasPnpmLock = allFileSet.has('pnpm-lock.yaml') || Boolean(pnpmYaml);

  let workspaceGlobs: string[] = [];
  let workspaceKind: WorkspaceToolingKind = 'single';

  if (pnpmYaml) {
    workspaceGlobs = parsePnpmWorkspaceGlobs(pnpmYaml);
    workspaceKind = 'pnpm';
  } else if (rootPkg?.workspaces) {
    if (Array.isArray(rootPkg.workspaces)) {
      workspaceGlobs = rootPkg.workspaces.filter((g): g is string => typeof g === 'string' && g.trim().length > 0);
      workspaceKind = hasYarnLock ? 'yarn' : hasPnpmLock ? 'pnpm' : 'npm';
    } else if (Array.isArray(rootPkg.workspaces.packages)) {
      workspaceGlobs = rootPkg.workspaces.packages.filter(
        (g): g is string => typeof g === 'string' && g.trim().length > 0
      );
      workspaceKind = 'yarn';
    }
  }

  const packageJsonPaths = allPaths
    .filter((p) => p === 'package.json' || p.endsWith('/package.json'))
    .filter((p) => !p.includes('node_modules/'))
    .sort();

  const nestedPackageJsons = packageJsonPaths.filter((p) => p !== 'package.json');
  if (workspaceKind === 'single' && nestedPackageJsons.length >= 1) {
    workspaceKind = 'multi-package';
  }

  const isMonorepo = workspaceKind !== 'single' && (workspaceGlobs.length > 0 || nestedPackageJsons.length >= 1);

  const sharedConfigs = allPaths
    .filter((p) =>
      /^(tsconfig(?:\.[^/]+)?\.json|eslint\.config\.[^/]+|turbo\.json|nx\.json|pnpm-workspace\.yaml|docker-compose\.ya?ml|Dockerfile|\.env\.example)$/.test(
        p
      )
    )
    .sort();

  // Select package.json files that represent workspace packages
  const targetPkgPaths = isMonorepo
    ? nestedPackageJsons.filter((p) => {
        if (workspaceGlobs.length === 0) return true;
        const dir = path.posix.dirname(p);
        return workspaceGlobs.some((g) => workspaceGlobMatchesDir(g, dir));
      })
    : packageJsonPaths;

  // Include any nested package.json outside globs if globs matched nothing
  const effectivePkgPaths =
    targetPkgPaths.length > 0 ? targetPkgPaths : nestedPackageJsons.length > 0 ? nestedPackageJsons : packageJsonPaths;

  const parsedEntries: Array<{
    pkgPath: string;
    rootDir: string;
    parsed: ParsedPackageJson;
    name: string;
  }> = [];

  for (const pkgPath of effectivePkgPaths) {
    const raw = byPath.get(pkgPath);
    const parsed = raw ? safeParsePackageJson(raw) : null;
    if (!parsed) continue;
    const rootDir = pkgPath === 'package.json' ? '.' : path.posix.dirname(pkgPath);
    const name = (parsed.name || '').trim() || (rootDir === '.' ? 'root' : rootDir);
    parsedEntries.push({ pkgPath, rootDir, parsed, name });
  }

  const internalNameSet = new Set(parsedEntries.map((e) => e.name));
  const packages: WorkspacePackageInfo[] = [];
  const packageGraph: Array<{ fromPackage: string; toPackage: string; evidenceFile: string }> = [];
  const packageEntryMap: Record<string, { rootDir: string; mainEntry: string | null }> = {};

  for (const item of parsedEntries) {
    const { pkgPath, rootDir, parsed, name } = item;
    const pkgFiles =
      rootDir === '.'
        ? allPaths
        : allPaths.filter((p) => p === rootDir || p.startsWith(`${rootDir}/`));

    const allDepsObj = {
      ...(parsed.dependencies || {}),
      ...(parsed.devDependencies || {}),
      ...(parsed.peerDependencies || {}),
    };
    const depNames = Object.keys(allDepsObj);
    const internalDependencies = depNames.filter((d) => internalNameSet.has(d) && d !== name).sort();
    const externalDependencies = depNames.filter((d) => !internalNameSet.has(d)).sort();

    for (const dep of internalDependencies) {
      packageGraph.push({ fromPackage: name, toPackage: dep, evidenceFile: pkgPath });
    }

    const scripts = parsed.scripts || {};
    const buildScripts: Record<string, string> = {};
    const testScripts: Record<string, string> = {};
    const devScripts: Record<string, string> = {};
    for (const [k, v] of Object.entries(scripts)) {
      if (typeof v !== 'string') continue;
      if (/build|compile|typecheck/i.test(k)) buildScripts[k] = v;
      if (/test|spec|e2e|lint/i.test(k)) testScripts[k] = v;
      if (/^(dev|start|serve|preview)$/i.test(k)) devScripts[k] = v;
    }

    const frameworks = detectFrameworksFromDeps(new Set(depNames), pkgFiles);
    const role = inferPackageRole(rootDir, frameworks, pkgFiles);
    const { entryPoints, mainEntry } = resolvePackageEntryFile(rootDir, parsed, allFileSet);

    packageEntryMap[name] = { rootDir, mainEntry };
    packages.push({
      name,
      rootDir,
      packageJsonPath: pkgPath,
      role,
      frameworks,
      entryPoints,
      buildScripts,
      testScripts,
      devScripts,
      internalDependencies,
      externalDependencies,
      fileCount: pkgFiles.length,
    });
  }

  return {
    isMonorepo,
    workspaceKind,
    workspaceRoot: '.',
    workspaceGlobs,
    sharedConfigs,
    packages,
    packageGraph,
    packageEntryMap,
  };
}

/**
 * Finds the most specific workspace package owning `filePath`.
 */
export function findOwningPackage(
  filePath: string,
  topology: MonorepoTopology | undefined
): WorkspacePackageInfo | null {
  if (!topology || topology.packages.length === 0) return null;
  let best: WorkspacePackageInfo | null = null;
  for (const pkg of topology.packages) {
    if (pkg.rootDir === '.') {
      if (!best) best = pkg;
      continue;
    }
    if (filePath === pkg.rootDir || filePath.startsWith(`${pkg.rootDir}/`)) {
      if (!best || pkg.rootDir.length > best.rootDir.length) {
        best = pkg;
      }
    }
  }
  return best;
}
