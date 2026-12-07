import path from 'node:path';
import type { ProjectAstGraph } from './astGraph';
import type { IndexedFileEntry } from './codeMemoryTypes';
import { findOwningPackage, type MonorepoTopology, type PackageRole } from './monorepo';

export interface DirectorySummary {
  dir: string;
  fileCount: number;
  languages: string[];
  responsibility: string;
  keyFiles: string[];
}

export interface ApiRouteMapEntry {
  method: string;
  path: string;
  sourceFile: string;
  line?: number;
  packageName?: string;
}

export interface DatabaseAccessEntry {
  table: string;
  columns: string[];
  definedIn: string[];
  accessedBy: string[];
}

export interface FrontendBackendLink {
  frontendFile: string;
  line: number;
  method: string;
  calledPath: string;
  matchedBackendFile: string | null;
  matchedBackendRoute: string | null;
}

export interface CriticalModuleEntry {
  file: string;
  packageName?: string;
  fanIn: number;
  callInDegree: number;
  exportedSymbolCount: number;
  isEntryPoint: boolean;
}

export interface ProjectArchitectureMap {
  generatedAt: string;
  isMonorepo: boolean;
  workspaceKind: MonorepoTopology['workspaceKind'];
  directories: DirectorySummary[];
  packages: Array<{
    name: string;
    rootDir: string;
    role: PackageRole;
    frameworks: string[];
    entryPoints: string[];
    internalDependencies: string[];
    fileCount: number;
  }>;
  apiRoutes: ApiRouteMapEntry[];
  databaseAccess: DatabaseAccessEntry[];
  frontendBackendLinks: FrontendBackendLink[];
  externalIntegrations: Array<{ packageName: string; usedByFiles: string[] }>;
  entryPoints: string[];
  criticalModules: CriticalModuleEntry[];
  unresolvedImportCount: number;
  circularDependencyCount: number;
}

export interface ImpactAnalysisReport {
  targetFiles: string[];
  impactedPackages: string[];
  directDependents: string[];
  transitiveDependents: string[];
  impactedCallers: Array<{ callerFile: string; callerSymbol: string; calleeFile: string; calleeSymbol: string }>;
  relatedTestFiles: string[];
  impactedApiRoutes: ApiRouteMapEntry[];
}

function inferDirectoryResponsibility(dir: string, files: IndexedFileEntry[]): string {
  const lower = dir.toLowerCase();
  const hasRoutes = files.some((f) => f.apiRoutes.length > 0);
  const hasSql = files.some((f) => f.sqlTables.length > 0);
  const hasUiCalls = files.some((f) => (f.frontendApiCalls?.length || 0) > 0);
  const hasTests = files.some((f) => /\.(test|spec)\./i.test(f.path));

  if (hasTests && files.every((f) => /\.(test|spec)\./i.test(f.path))) return 'automated tests';
  if (/(^|\/)(db|database|migrations|prisma)/.test(lower) || (hasSql && !hasRoutes)) return 'database schema & persistence';
  if (/(^|\/)(components|pages|views|ui|frontend|web)/.test(lower) || hasUiCalls) return 'frontend UI & client communication';
  if (/(^|\/)(routes|controllers|api|server|backend|services)/.test(lower) || hasRoutes) return 'backend services & API routes';
  if (/(^|\/)(shared|common|types|utils|lib|packages)/.test(lower)) return 'shared libraries & domain utilities';
  if (dir === '.') return 'project root & configuration';
  return 'application modules';
}

function normalizeRouteForMatching(routePath: string): string {
  return routePath
    .replace(/^\.\//, '/')
    .replace(/\?.*$/, '')
    .replace(/\/+$/, '')
    .replace(/\/:[A-Za-z0-9_]+/g, '/:param')
    .replace(/\/\{[^}]+\}/g, '/:param');
}

function isTestFilePath(filePath: string): boolean {
  return /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(filePath) || /(^|\/)(tests?|__tests__)\//i.test(filePath);
}

/**
 * Builds an evidence-based Project Architecture Map purely from indexed AST entries,
 * cross-file graph edges, and detected monorepo topology. Every item links back to real files.
 */
export function buildProjectArchitectureMap(
  entries: Record<string, IndexedFileEntry>,
  graph: ProjectAstGraph | undefined,
  monorepo: MonorepoTopology | undefined
): ProjectArchitectureMap {
  const allEntries = Object.values(entries);

  // 1) Directory responsibilities (grouped by first 2 path segments for monorepos, or first 1 for single apps)
  const dirGroups = new Map<string, IndexedFileEntry[]>();
  for (const entry of allEntries) {
    const parts = entry.path.split('/');
    let bucket = '.';
    if (parts.length === 2) {
      bucket = parts[0];
    } else if (parts.length >= 3) {
      bucket = monorepo?.isMonorepo ? `${parts[0]}/${parts[1]}` : parts[0];
    }
    const list = dirGroups.get(bucket) ?? [];
    list.push(entry);
    dirGroups.set(bucket, list);
  }

  const directories: DirectorySummary[] = Array.from(dirGroups.entries())
    .map(([dir, list]) => ({
      dir,
      fileCount: list.length,
      languages: Array.from(new Set(list.map((f) => f.language))).sort(),
      responsibility: inferDirectoryResponsibility(dir, list),
      keyFiles: list
        .slice()
        .sort((a, b) => b.importedBy.length - a.importedBy.length || a.path.localeCompare(b.path))
        .slice(0, 4)
        .map((f) => f.path),
    }))
    .sort((a, b) => b.fileCount - a.fileCount || a.dir.localeCompare(b.dir))
    .slice(0, 40);

  // 2) API Routes
  const apiRoutes: ApiRouteMapEntry[] = [];
  for (const entry of allEntries) {
    const pkg = findOwningPackage(entry.path, monorepo);
    for (const r of entry.apiRoutes) {
      apiRoutes.push({
        method: r.method,
        path: r.path,
        sourceFile: entry.path,
        ...(r.line ? { line: r.line } : {}),
        ...(pkg ? { packageName: pkg.name } : {}),
      });
    }
  }

  // 3) Database Access (tables defined in SQL/code + files referencing those table names)
  const tableMap = new Map<string, { columns: Set<string>; definedIn: Set<string>; accessedBy: Set<string> }>();
  for (const entry of allEntries) {
    for (const t of entry.sqlTables) {
      const rec = tableMap.get(t.name) ?? {
        columns: new Set<string>(),
        definedIn: new Set<string>(),
        accessedBy: new Set<string>(),
      };
      for (const c of t.columns) rec.columns.add(c);
      rec.definedIn.add(entry.path);
      tableMap.set(t.name, rec);
    }
  }
  for (const entry of allEntries) {
    if (entry.sqlTableRefs?.length) {
      for (const refTable of entry.sqlTableRefs) {
        const rec = tableMap.get(refTable);
        if (rec) rec.accessedBy.add(entry.path);
      }
    }
  }
  const databaseAccess: DatabaseAccessEntry[] = Array.from(tableMap.entries())
    .map(([table, info]) => ({
      table,
      columns: Array.from(info.columns),
      definedIn: Array.from(info.definedIn).sort(),
      accessedBy: Array.from(info.accessedBy).sort(),
    }))
    .sort((a, b) => a.table.localeCompare(b.table));

  // 4) Frontend-to-Backend API Communication Links
  const normalizedRoutes = apiRoutes.map((r) => ({
    raw: r,
    norm: normalizeRouteForMatching(r.path),
  }));
  const frontendBackendLinks: FrontendBackendLink[] = [];
  for (const entry of allEntries) {
    for (const call of entry.frontendApiCalls || []) {
      const normCall = normalizeRouteForMatching(call.path);
      const match = normalizedRoutes.find(
        (nr) =>
          (nr.norm === normCall || normCall.startsWith(`${nr.norm}/`) || nr.norm.startsWith(`${normCall}/`)) &&
          (nr.raw.method === 'HTTP' || nr.raw.method === 'ALL' || nr.raw.method === call.method)
      );
      frontendBackendLinks.push({
        frontendFile: entry.path,
        line: call.line,
        method: call.method,
        calledPath: call.path,
        matchedBackendFile: match?.raw.sourceFile ?? null,
        matchedBackendRoute: match ? `${match.raw.method} ${match.raw.path}` : null,
      });
    }
  }

  // 5) External Integrations (from resolved external_package import edges)
  const extMap = new Map<string, Set<string>>();
  for (const edge of graph?.importEdges || []) {
    if (edge.kind !== 'external_package' || !edge.targetPackage) continue;
    const basePkg = edge.targetPackage.startsWith('@')
      ? edge.targetPackage.split('/').slice(0, 2).join('/')
      : edge.targetPackage.split('/')[0];
    if (basePkg.startsWith('node:')) continue;
    const set = extMap.get(basePkg) ?? new Set<string>();
    set.add(edge.sourceFile);
    extMap.set(basePkg, set);
  }
  const externalIntegrations = Array.from(extMap.entries())
    .map(([packageName, files]) => ({ packageName, usedByFiles: Array.from(files).sort().slice(0, 12) }))
    .sort((a, b) => b.usedByFiles.length - a.usedByFiles.length || a.packageName.localeCompare(b.packageName))
    .slice(0, 40);

  // 6) Entry Points & Critical Modules
  const entryPointSet = new Set<string>();
  for (const pkg of monorepo?.packages || []) {
    for (const ep of pkg.entryPoints) entryPointSet.add(ep);
  }
  for (const entry of allEntries) {
    const base = path.posix.basename(entry.path).toLowerCase();
    if (base === 'index.html' || /^server\.(ts|js|mjs)$/.test(base) || base === 'schema.sql') {
      entryPointSet.add(entry.path);
    }
  }

  const callInDegree = new Map<string, number>();
  for (const edge of graph?.callGraph || []) {
    callInDegree.set(edge.calleeFile, (callInDegree.get(edge.calleeFile) ?? 0) + 1);
  }

  const criticalModules: CriticalModuleEntry[] = allEntries
    .map((e) => {
      const pkg = findOwningPackage(e.path, monorepo);
      return {
        file: e.path,
        ...(pkg ? { packageName: pkg.name } : {}),
        fanIn: e.importedBy.length,
        callInDegree: callInDegree.get(e.path) ?? 0,
        exportedSymbolCount: e.exports.length,
        isEntryPoint: entryPointSet.has(e.path),
      };
    })
    .filter((m) => m.fanIn > 0 || m.callInDegree > 0 || m.isEntryPoint)
    .sort(
      (a, b) =>
        b.fanIn * 3 + b.callInDegree * 2 + (b.isEntryPoint ? 4 : 0) -
        (a.fanIn * 3 + a.callInDegree * 2 + (a.isEntryPoint ? 4 : 0))
    )
    .slice(0, 20);

  return {
    generatedAt: new Date().toISOString(),
    isMonorepo: Boolean(monorepo?.isMonorepo),
    workspaceKind: monorepo?.workspaceKind ?? 'single',
    directories,
    packages: (monorepo?.packages || []).map((p) => ({
      name: p.name,
      rootDir: p.rootDir,
      role: p.role,
      frameworks: p.frameworks,
      entryPoints: p.entryPoints,
      internalDependencies: p.internalDependencies,
      fileCount: p.fileCount,
    })),
    apiRoutes,
    databaseAccess,
    frontendBackendLinks,
    externalIntegrations,
    entryPoints: Array.from(entryPointSet).sort(),
    criticalModules,
    unresolvedImportCount: (graph?.importEdges || []).filter((e) => e.kind === 'unresolved').length,
    circularDependencyCount: graph?.circularDependencies.length ?? 0,
  };
}

/**
 * Answers impact analysis questions for a set of target files:
 * - Which files depend directly or transitively on them?
 * - Which verified callers call symbols inside them?
 * - Which packages, API routes, and test files are affected?
 */
export function analyzeChangeImpact(
  targetFiles: string[],
  entries: Record<string, IndexedFileEntry>,
  graph: ProjectAstGraph | undefined,
  monorepo: MonorepoTopology | undefined,
  maxDepth = 3
): ImpactAnalysisReport {
  const targets = Array.from(new Set(targetFiles.filter((f) => Boolean(entries[f]))));
  const targetSet = new Set(targets);

  const directDependents = new Set<string>();
  const transitiveDependents = new Set<string>();
  const queue: Array<{ file: string; depth: number }> = targets.map((file) => ({ file, depth: 0 }));
  const visited = new Set<string>(targets);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.depth >= maxDepth) continue;
    const entry = entries[cur.file];
    if (!entry) continue;
    for (const dep of entry.importedBy) {
      if (cur.depth === 0 && !targetSet.has(dep)) directDependents.add(dep);
      if (!visited.has(dep)) {
        visited.add(dep);
        transitiveDependents.add(dep);
        queue.push({ file: dep, depth: cur.depth + 1 });
      }
    }
  }

  const impactedSet = new Set<string>([...targets, ...transitiveDependents]);
  const impactedPackages = new Set<string>();
  for (const f of impactedSet) {
    const pkg = findOwningPackage(f, monorepo);
    if (pkg) impactedPackages.add(pkg.name);
  }

  const impactedCallers = (graph?.callGraph || [])
    .filter((edge) => targetSet.has(edge.calleeFile) && !targetSet.has(edge.callerFile))
    .slice(0, 30)
    .map((edge) => ({
      callerFile: edge.callerFile,
      callerSymbol: edge.callerSymbol,
      calleeFile: edge.calleeFile,
      calleeSymbol: edge.calleeSymbol,
    }));

  // Related test files: any test file in impactedSet OR sharing basename stem / package with targets
  const targetStems = new Set(
    targets.map((f) => path.posix.basename(f).replace(/\.(ts|tsx|js|jsx|mjs|cjs)$/, '').toLowerCase())
  );
  const relatedTestFiles = new Set<string>();
  for (const f of Object.keys(entries)) {
    if (!isTestFilePath(f)) continue;
    if (impactedSet.has(f)) {
      relatedTestFiles.add(f);
      continue;
    }
    const lowerBase = path.posix.basename(f).toLowerCase();
    for (const stem of targetStems) {
      if (stem.length >= 3 && lowerBase.includes(stem)) {
        relatedTestFiles.add(f);
        break;
      }
    }
  }

  const impactedApiRoutes: ApiRouteMapEntry[] = [];
  for (const f of impactedSet) {
    const entry = entries[f];
    if (!entry) continue;
    const pkg = findOwningPackage(f, monorepo);
    for (const r of entry.apiRoutes) {
      impactedApiRoutes.push({
        method: r.method,
        path: r.path,
        sourceFile: f,
        ...(r.line ? { line: r.line } : {}),
        ...(pkg ? { packageName: pkg.name } : {}),
      });
    }
  }

  return {
    targetFiles: targets,
    impactedPackages: Array.from(impactedPackages).sort(),
    directDependents: Array.from(directDependents).sort(),
    transitiveDependents: Array.from(transitiveDependents).sort(),
    impactedCallers,
    relatedTestFiles: Array.from(relatedTestFiles).sort(),
    impactedApiRoutes,
  };
}
