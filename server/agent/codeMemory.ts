import crypto from 'node:crypto';
import path from 'node:path';
import { asyncDb } from '../db';
import { parseJsonColumn } from '../db/dialect';
import { normalizeProjectPath, scrubSecrets, sha256 } from '../security';
import {
  analyzeChangeImpact,
  buildProjectArchitectureMap,
  type ImpactAnalysisReport,
  type ProjectArchitectureMap,
} from './architectureMap';
import {
  buildProjectAstGraph,
  resolveModuleSpecifier,
  type ProjectAstGraph,
} from './astGraph';
import {
  DEFAULT_MAX_AST_FILE_BYTES,
  parseFileAst,
  type AstCallSite,
  type AstFileAnalysis,
  type AstFrontendApiCallEvidence,
  type AstImportRecord,
  type AstParserStatus,
  type AstSymbolRecord,
  type AstSyntaxDiagnostic,
  type AstTypeReference,
} from './astIndexer';
import {
  detectMonorepoTopology,
  findOwningPackage,
  type MonorepoTopology,
} from './monorepo';

export interface IndexedSqlTable {
  name: string;
  columns: string[];
}

export interface IndexedApiRoute {
  method: string;
  path: string;
  line?: number;
}

export interface IndexedFileEntry {
  path: string;
  language: string;
  lineCount: number;
  hash: string;
  exports: string[];
  imports: string[];
  importedBy: string[];
  sqlTables: IndexedSqlTable[];
  apiRoutes: IndexedApiRoute[];
  // Phase 2 AST & architectural provenance fields (optional for backward compatibility with older rows)
  parserStatus?: AstParserStatus;
  indexedAt?: string;
  packageName?: string;
  symbols?: AstSymbolRecord[];
  astImports?: AstImportRecord[];
  callSites?: AstCallSite[];
  typeReferences?: AstTypeReference[];
  frontendApiCalls?: AstFrontendApiCallEvidence[];
  sqlTableRefs?: string[];
  syntaxErrors?: AstSyntaxDiagnostic[];
  localDeclarations?: string[];
}

export interface ProjectCodeIndex {
  indexedAt: string;
  fileCount: number;
  totalProjectFiles?: number;
  truncated?: boolean;
  reusedCount?: number;
  batchCount?: number;
  astParsedCount?: number;
  syntaxErrorFileCount?: number;
  files: Record<string, IndexedFileEntry>;
  monorepo?: MonorepoTopology;
  astGraph?: ProjectAstGraph;
  architectureMap?: ProjectArchitectureMap;
}

export interface IndexProjectFilesOptions {
  maxFiles?: number;
  batchSize?: number;
  maxFileBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  previousIndex?: ProjectCodeIndex | null;
  preferredPaths?: string[];
}

export interface ContextBudget {
  maxFiles?: number;
  maxSymbols?: number;
  maxTokensEstimated?: number;
  maxChars?: number;
  maxExcerptChars?: number;
  maxDependencyDepth?: number;
}

export interface IntelligentContextQuery {
  query: string;
  targetFiles?: string[];
  errorOutput?: string | null;
  changedFiles?: string[];
  budget?: ContextBudget;
  maxChars?: number;
  activeSecrets?: string[];
}

export interface RetrievedContextFile {
  file: string;
  score: number;
  reasons: string[];
  packageName?: string;
}

export interface RetrievedContextResult {
  text: string;
  selectedFiles: RetrievedContextFile[];
  impactedPackages: string[];
  relatedTestFiles: string[];
  estimatedTokens: number;
  isTokenCountEstimated: true;
  budgetEnforced: {
    maxFiles: number;
    maxSymbols: number;
    maxTokensEstimated: number;
    maxDependencyDepth: number;
  };
}

export interface ArchitectureDecisionRecord {
  id: string;
  title: string;
  decision: string;
  rationale: string;
  createdAt: string;
}

export interface ErrorFixRecord {
  id: string;
  errorSignature: string;
  category: string;
  failingFile: string | null;
  rootCause: string;
  fixSummary: string;
  verified: boolean;
  createdAt: string;
}

export interface ProjectEngineeringMemory {
  projectId: string;
  architecture: Record<string, unknown>;
  decisions: ArchitectureDecisionRecord[];
  errorFixes: ErrorFixRecord[];
  codeIndex: ProjectCodeIndex;
  updatedAt: string;
}

export type CodeIndexQueryKind =
  | 'all'
  | 'symbol'
  | 'route'
  | 'table'
  | 'dependency'
  | 'call'
  | 'type'
  | 'package'
  | 'impact';

const MAX_DECISIONS = 50;
const MAX_ERROR_FIXES = 80;
const DEFAULT_INDEX_BATCH_SIZE = 200;
const MIN_PROJECT_FILES_LIMIT = 20;
const DEFAULT_PROJECT_FILES_LIMIT = 500;
const MAX_PROJECT_FILES_LIMIT = 5000;
const MAX_INDEXED_FILES_CEILING = 10000;
const DEFAULT_INDEX_TIMEOUT_MS = 15_000;

export function resolveMaxProjectFilesLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.CARMEN_MAX_PROJECT_FILES);
  if (Number.isFinite(raw) && raw >= MIN_PROJECT_FILES_LIMIT && raw <= MAX_PROJECT_FILES_LIMIT) {
    return Math.floor(raw);
  }
  return DEFAULT_PROJECT_FILES_LIMIT;
}

export function resolveMaxIndexedFilesLimit(env: NodeJS.ProcessEnv = process.env): number {
  const explicit = Number(env.CARMEN_MAX_INDEXED_FILES);
  if (Number.isFinite(explicit) && explicit >= MIN_PROJECT_FILES_LIMIT && explicit <= MAX_INDEXED_FILES_CEILING) {
    return Math.floor(explicit);
  }
  return Math.max(resolveMaxProjectFilesLimit(env), MAX_PROJECT_FILES_LIMIT);
}

/**
 * Scores a project file path by architectural importance so large repositories
 * never lose entrypoints, schemas, configs, or core source modules when capped.
 */
export function computeFileIndexPriority(filePath: string, preferredSet?: Set<string>): number {
  const norm = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = norm.toLowerCase();
  const base = path.posix.basename(lower);
  const ext = path.posix.extname(lower);
  const depth = norm.split('/').length - 1;

  let score = Math.max(0, 20 - depth * 3);
  if (preferredSet?.has(norm)) score += 1000;

  if (
    base === 'package.json' ||
    base === 'tsconfig.json' ||
    base === 'schema.sql' ||
    base === 'dockerfile' ||
    base === 'docker-compose.yml' ||
    base === 'docker-compose.yaml' ||
    base === 'pnpm-workspace.yaml' ||
    base === 'turbo.json' ||
    base === 'index.html' ||
    /^vite\.config\./.test(base) ||
    /^next\.config\./.test(base) ||
    /^server\.(ts|js|mjs|cjs)$/.test(base) ||
    /(^|\/)(migrations?|schema|prisma)\//.test(lower)
  ) {
    score += 200;
  }

  if (/^(server|src|shared|api|lib|app|backend|frontend|apps\/[^/]+\/src|packages\/[^/]+\/src|services\/[^/]+\/src)\//.test(lower)) {
    score += 90;
  }

  if (/^(index|main|app|server|router|routes|db|database|auth|config|types|schema|client|middleware|store)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(base)) {
    score += 45;
  }

  if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.sql'].includes(ext)) {
    score += 60;
  } else if (['.html', '.htm', '.css', '.scss', '.json', '.yaml', '.yml'].includes(ext)) {
    score += 25;
  } else if (ext === '.md') {
    score += 15;
  }

  if (/\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(lower) || /^(tests?|__tests__)\//.test(lower)) {
    score += 30;
  }

  if (
    base === 'package-lock.json' ||
    base === 'yarn.lock' ||
    base === 'pnpm-lock.yaml' ||
    base === 'bun.lock'
  ) {
    score -= 90;
  }
  if (/(^|\/)(fixtures?|mocks?|__snapshots__|assets|static|vendor|generated|dist|build)\//.test(lower)) {
    score -= 70;
  }
  if (/\.min\.(js|css)$/.test(lower) || ext === '.map' || ext === '.txt' || ext === '.svg') {
    score -= 55;
  }

  return score;
}

export function extractSqlTablesFromContent(content: string): IndexedSqlTable[] {
  const tables: IndexedSqlTable[] = [];
  const createRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?\s*\(([\s\S]*?)\)\s*;/gi;
  let m: RegExpExecArray | null;
  while ((m = createRe.exec(content)) !== null) {
    const name = m[1];
    const body = m[2] || '';
    const columns: string[] = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim().replace(/,$/, '');
      if (!line || line.startsWith('--')) continue;
      if (/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\b/i.test(line)) continue;
      const colMatch = line.match(/^["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?\s+[A-Z]/i);
      if (colMatch?.[1]) columns.push(colMatch[1]);
    }
    tables.push({ name, columns: columns.slice(0, 24) });
  }
  return tables;
}

function extractSqlTableQueryRefs(content: string): string[] {
  const refs = new Set<string>();
  const queryRe = /\b(?:FROM|JOIN|INTO|UPDATE)\s+["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?/gi;
  let m: RegExpExecArray | null;
  while ((m = queryRe.exec(content)) !== null) {
    const name = m[1];
    if (name && name.length >= 2 && !/^(select|where|set|values|null|true|false|default)$/i.test(name)) {
      refs.add(name);
    }
  }
  return Array.from(refs).slice(0, 24);
}

function isWorkspaceManifestFile(filePath: string): boolean {
  const base = path.posix.basename(filePath).toLowerCase();
  return base === 'package.json' || filePath === 'pnpm-workspace.yaml';
}

function checkIndexingGuard(signal: AbortSignal | undefined, deadlineMs: number): void {
  if (signal?.aborted) {
    throw new Error('INDEXING_ABORTED: Indexing job was cancelled via AbortSignal');
  }
  if (Date.now() > deadlineMs) {
    throw new Error('INDEXING_TIMEOUT: Indexing exceeded configured time budget');
  }
}

function entryToAstFileAnalysis(entry: IndexedFileEntry): AstFileAnalysis {
  return {
    sourceFile: entry.path,
    language: entry.language,
    contentHash: entry.hash,
    indexedAt: entry.indexedAt || new Date(0).toISOString(),
    lineCount: entry.lineCount,
    parserStatus: entry.parserStatus || 'non_ast',
    symbols: entry.symbols || [],
    exports: entry.exports,
    imports: entry.astImports || [],
    callSites: entry.callSites || [],
    typeReferences: entry.typeReferences || [],
    apiRoutes: entry.apiRoutes.map((r) => ({ method: r.method, path: r.path, line: r.line ?? 1 })),
    frontendApiCalls: entry.frontendApiCalls || [],
    syntaxErrors: entry.syntaxErrors || [],
    localDeclarations: entry.localDeclarations || [],
  };
}

function buildIndexedFileEntry(
  file: { path: string; content: string; hash?: string },
  previousEntry: IndexedFileEntry | undefined,
  maxFileBytes: number,
  indexedAt: string
): { entry: IndexedFileEntry; reused: boolean } {
  const content = String(file.content || '');
  const hash = file.hash || sha256(content);

  // Incremental reuse ONLY when hash matches AND previous entry already holds Phase 2 AST metadata
  if (
    previousEntry &&
    previousEntry.hash === hash &&
    previousEntry.path === file.path &&
    previousEntry.parserStatus !== undefined
  ) {
    return {
      entry: {
        ...previousEntry,
        importedBy: [],
      },
      reused: true,
    };
  }

  const ast = parseFileAst(file.path, content, { hash, maxFileBytes, indexedAt });
  const isCode = ast.language === 'typescript' || ast.language === 'javascript';
  const sqlTables =
    ast.language === 'sql' || isCode ? extractSqlTablesFromContent(content) : [];
  const sqlTableRefs =
    isCode ? extractSqlTableQueryRefs(content) : [];
  const importSpecifiers = Array.from(new Set(ast.imports.map((i) => i.specifier)));

  const entry: IndexedFileEntry = {
    path: file.path,
    language: ast.language,
    lineCount: ast.lineCount,
    hash,
    exports: ast.exports,
    imports: importSpecifiers,
    importedBy: [],
    sqlTables,
    apiRoutes: ast.apiRoutes.map((r) => ({ method: r.method, path: r.path, line: r.line })),
    parserStatus: ast.parserStatus,
    indexedAt,
    ...(ast.symbols.length > 0 ? { symbols: ast.symbols } : {}),
    ...(ast.imports.length > 0 ? { astImports: ast.imports } : {}),
    ...(ast.callSites.length > 0 ? { callSites: ast.callSites } : {}),
    ...(ast.typeReferences.length > 0 ? { typeReferences: ast.typeReferences } : {}),
    ...(ast.frontendApiCalls.length > 0 ? { frontendApiCalls: ast.frontendApiCalls } : {}),
    ...(sqlTableRefs.length > 0 ? { sqlTableRefs } : {}),
    ...(ast.syntaxErrors.length > 0 ? { syntaxErrors: ast.syntaxErrors } : {}),
    ...(ast.localDeclarations.length > 0 ? { localDeclarations: ast.localDeclarations } : {}),
  };

  return { entry, reused: false };
}

function finalizeIndexedGraphAndMaps(
  entries: Record<string, IndexedFileEntry>,
  monorepo: MonorepoTopology,
  allFilePaths: Set<string>,
  meta: {
    indexedAt: string;
    totalProjectFiles: number;
    reusedCount: number;
    batchCount: number;
  }
): ProjectCodeIndex {
  const astAnalyses: AstFileAnalysis[] = [];
  let astParsedCount = 0;
  let syntaxErrorFileCount = 0;

  for (const entry of Object.values(entries)) {
    entry.importedBy = [];
    const ownerPkg = findOwningPackage(entry.path, monorepo);
    if (ownerPkg) {
      entry.packageName = ownerPkg.name;
    } else {
      delete entry.packageName;
    }

    if (entry.parserStatus === 'parsed' || entry.parserStatus === 'parsed_with_errors') {
      astParsedCount += 1;
      if (entry.parserStatus === 'parsed_with_errors') {
        syntaxErrorFileCount += 1;
      }
      astAnalyses.push(entryToAstFileAnalysis(entry));
    }
  }

  // Build cross-file AST graph (import edges, symbol refs, type edges, conservative call graph, cycles)
  const astGraph = buildProjectAstGraph(astAnalyses, allFilePaths, monorepo);

  // Populate reverse dependency graph (`importedBy`) from resolved internal + workspace edges
  for (const edge of astGraph.importEdges) {
    if (edge.targetFile && entries[edge.targetFile] && !entries[edge.targetFile].importedBy.includes(edge.sourceFile)) {
      entries[edge.targetFile].importedBy.push(edge.sourceFile);
    }
  }

  const architectureMap = buildProjectArchitectureMap(entries, astGraph, monorepo);
  const fileCount = Object.keys(entries).length;

  return {
    indexedAt: meta.indexedAt,
    fileCount,
    totalProjectFiles: meta.totalProjectFiles,
    truncated: fileCount < meta.totalProjectFiles,
    reusedCount: meta.reusedCount,
    batchCount: Math.max(1, meta.batchCount),
    astParsedCount,
    syntaxErrorFileCount,
    files: entries,
    monorepo,
    astGraph,
    architectureMap,
  };
}

/**
 * Deterministically indexes project files using the TypeScript Compiler API AST parser for TS/JS,
 * real monorepo topology detection, cross-file symbol/type/call-graph resolution, incremental hash reuse,
 * batch processing, priority ranking, dependency pull-in, and AbortSignal/timeout safeguards.
 */
export function indexProjectFiles(
  files: Array<{ path: string; content: string; hash?: string }>,
  options: IndexProjectFilesOptions = {}
): ProjectCodeIndex {
  const maxFiles = Math.max(
    MIN_PROJECT_FILES_LIMIT,
    Math.min(MAX_INDEXED_FILES_CEILING, Math.floor(options.maxFiles ?? resolveMaxIndexedFilesLimit()))
  );
  const batchSize = Math.max(10, Math.min(1000, Math.floor(options.batchSize ?? DEFAULT_INDEX_BATCH_SIZE)));
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_AST_FILE_BYTES;
  const deadlineMs = Date.now() + Math.max(500, options.timeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS);
  const preferredSet = options.preferredPaths?.length ? new Set(options.preferredPaths) : undefined;
  const previousFiles = options.previousIndex?.files ?? {};
  const indexedAt = new Date().toISOString();

  // Sanitize & validate paths (reject path traversal, null bytes, bidi overrides)
  const byPath = new Map<string, { path: string; content: string; hash?: string }>();
  for (const f of files) {
    const safePath = normalizeProjectPath(f.path);
    if (!safePath) continue;
    byPath.set(safePath, { ...f, path: safePath });
  }
  const allFilePaths = new Set(byPath.keys());
  const totalProjectFiles = byPath.size;

  checkIndexingGuard(options.signal, deadlineMs);

  // Detect real monorepo topology using all manifests & file path listing
  const manifestInputs = Array.from(byPath.values()).map((f) => ({
    path: f.path,
    content: isWorkspaceManifestFile(f.path) ? f.content : '',
  }));
  const monorepo = detectMonorepoTopology(manifestInputs);

  // Prioritize by architectural importance when repository exceeds maxFiles
  const ordered = Array.from(byPath.values());
  if (totalProjectFiles > maxFiles || preferredSet) {
    const scoreCache = new Map<string, number>();
    for (const f of ordered) {
      scoreCache.set(f.path, computeFileIndexPriority(f.path, preferredSet));
    }
    ordered.sort((a, b) => {
      const diff = (scoreCache.get(b.path) ?? 0) - (scoreCache.get(a.path) ?? 0);
      return diff !== 0 ? diff : a.path.localeCompare(b.path);
    });
  }

  const selected = ordered.slice(0, maxFiles);
  const entries: Record<string, IndexedFileEntry> = {};
  let reusedCount = 0;
  let batchCount = 0;

  for (let i = 0; i < selected.length; i += batchSize) {
    checkIndexingGuard(options.signal, deadlineMs);
    batchCount += 1;
    const batch = selected.slice(i, i + batchSize);
    for (const f of batch) {
      const { entry, reused } = buildIndexedFileEntry(f, previousFiles[f.path], maxFileBytes, indexedAt);
      entries[f.path] = entry;
      if (reused) reusedCount += 1;
    }
  }

  // Dependency pull-in: if a prioritized file imports a target outside the initial slice,
  // pull that dependency in (bounded up to 10% reserve, min 10, max 250) so active edges stay intact.
  if (totalProjectFiles > selected.length) {
    const depReserve = Math.min(250, Math.max(10, Math.floor(maxFiles * 0.1)));
    let pulled = 0;
    const queue = Object.values(entries);
    for (let qi = 0; qi < queue.length && pulled < depReserve; qi += 1) {
      if (qi % 50 === 0) checkIndexingGuard(options.signal, deadlineMs);
      const entry = queue[qi];
      for (const spec of entry.imports) {
        if (pulled >= depReserve) break;
        const mod = resolveModuleSpecifier(entry.path, spec, allFilePaths, monorepo);
        const target = mod.targetFile;
        if (!target || entries[target]) continue;
        const targetFile = byPath.get(target);
        if (!targetFile) continue;
        const { entry: depEntry, reused } = buildIndexedFileEntry(targetFile, previousFiles[target], maxFileBytes, indexedAt);
        entries[target] = depEntry;
        if (reused) reusedCount += 1;
        queue.push(depEntry);
        pulled += 1;
      }
    }
  }

  checkIndexingGuard(options.signal, deadlineMs);

  return finalizeIndexedGraphAndMaps(entries, monorepo, allFilePaths, {
    indexedAt,
    totalProjectFiles,
    reusedCount,
    batchCount,
  });
}

export function queryCodeIndex(
  codeIndex: ProjectCodeIndex,
  query: string,
  kind: CodeIndexQueryKind = 'all'
): Array<{ file: string; kind: string; match: string; detail: string }> {
  const q = query.trim().toLowerCase();
  const hits: Array<{ file: string; kind: string; match: string; detail: string }> = [];

  if (kind === 'impact') {
    const matchingFiles = Object.keys(codeIndex.files).filter((p) => !q || p.toLowerCase().includes(q));
    const impact = analyzeChangeImpact(matchingFiles.slice(0, 5), codeIndex.files, codeIndex.astGraph, codeIndex.monorepo);
    for (const dep of impact.transitiveDependents) {
      hits.push({
        file: dep,
        kind: 'impact',
        match: dep,
        detail: `Impacted dependent (${impact.directDependents.includes(dep) ? 'direct' : 'transitive'})`,
      });
    }
    for (const t of impact.relatedTestFiles) {
      hits.push({ file: t, kind: 'impact', match: t, detail: 'Related test file to execute' });
    }
    return hits.slice(0, 40);
  }

  if (kind === 'all' || kind === 'package') {
    for (const pkg of codeIndex.monorepo?.packages || []) {
      const hay = `${pkg.name} ${pkg.rootDir} ${pkg.role} ${pkg.frameworks.join(' ')}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          file: pkg.packageJsonPath,
          kind: 'package',
          match: pkg.name,
          detail: `Package ${pkg.name} (${pkg.role}, frameworks=[${pkg.frameworks.join(', ')}], deps=[${pkg.internalDependencies.join(', ')}], entries=[${pkg.entryPoints.join(', ')}])`,
        });
      }
    }
  }

  if (kind === 'all' || kind === 'call') {
    for (const edge of codeIndex.astGraph?.callGraph || []) {
      const label = `${edge.callerSymbol} -> ${edge.calleeSymbol}`;
      const hay = `${edge.callerFile} ${edge.calleeFile} ${label}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          file: edge.callerFile,
          kind: 'call',
          match: label,
          detail: `${edge.callerFile}:${edge.line} ${edge.callerSymbol} calls ${edge.calleeFile}::${edge.calleeSymbol} (${edge.resolutionKind})`,
        });
      }
    }
  }

  if (kind === 'all' || kind === 'type') {
    for (const rel of codeIndex.astGraph?.typeRelationships || []) {
      const label = `${rel.ownerSymbol} ${rel.relationship} ${rel.targetType}`;
      const hay = `${rel.sourceFile} ${rel.targetFile || ''} ${label}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          file: rel.sourceFile,
          kind: 'type',
          match: label,
          detail: `${rel.sourceFile}:${rel.line} ${label} -> ${rel.targetFile || 'unresolved'} [${rel.status}]`,
        });
      }
    }
  }

  for (const entry of Object.values(codeIndex.files)) {
    if (kind === 'all' || kind === 'symbol') {
      if (entry.symbols && entry.symbols.length > 0) {
        for (const sym of entry.symbols) {
          if (sym.parentSymbol && !q) continue;
          const display = sym.parentSymbol ? `${sym.parentSymbol}.${sym.name}` : sym.name;
          if (!q || display.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q)) {
            hits.push({
              file: entry.path,
              kind: 'symbol',
              match: display,
              detail: `${sym.exported ? 'export ' : ''}${sym.kind} ${display} @ ${entry.path}:${sym.location.line}${entry.importedBy.length ? ` (usedBy ${entry.importedBy.slice(0, 3).join(', ')})` : ''}`,
            });
          }
        }
      } else {
        for (const exp of entry.exports) {
          if (!q || exp.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q)) {
            hits.push({
              file: entry.path,
              kind: 'symbol',
              match: exp,
              detail: `export ${exp} (${entry.lineCount} lines${entry.importedBy.length ? `, imported by ${entry.importedBy.join(', ')}` : ''})`,
            });
          }
        }
      }
    }
    if (kind === 'all' || kind === 'route') {
      for (const r of entry.apiRoutes) {
        const label = `${r.method} ${r.path}`;
        if (!q || label.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q)) {
          hits.push({
            file: entry.path,
            kind: 'route',
            match: label,
            detail: `API route ${label}${r.line ? ` @ ${entry.path}:${r.line}` : ''}`,
          });
        }
      }
    }
    if (kind === 'all' || kind === 'table') {
      for (const t of entry.sqlTables) {
        if (!q || t.name.toLowerCase().includes(q) || t.columns.some((c) => c.toLowerCase().includes(q))) {
          hits.push({
            file: entry.path,
            kind: 'table',
            match: t.name,
            detail: `TABLE ${t.name} (${t.columns.join(', ')})`,
          });
        }
      }
    }
    if (kind === 'all' || kind === 'dependency') {
      for (const imp of entry.imports) {
        if (!q || imp.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q)) {
          hits.push({
            file: entry.path,
            kind: 'dependency',
            match: imp,
            detail: `${entry.path} imports "${imp}"`,
          });
        }
      }
    }
  }

  return hits.slice(0, 40);
}

function extractFilesFromErrorText(errorOutput: string | null | undefined, allFiles: Set<string>): string[] {
  if (!errorOutput) return [];
  const found = new Set<string>();
  const matches = errorOutput.matchAll(/([A-Za-z0-9_./-]+\.(?:ts|tsx|mts|js|jsx|mjs|cjs|sql|json|html|css))(?::\d+)?/g);
  for (const m of matches) {
    const raw = m[1].replace(/^\/+/, '');
    if (allFiles.has(raw)) {
      found.add(raw);
      continue;
    }
    for (const known of allFiles) {
      if (raw.endsWith(`/${known}`) || raw === known) {
        found.add(known);
        break;
      }
    }
  }
  return Array.from(found);
}

function estimateTokenCount(text: string): number {
  return text ? Math.ceil(text.length / 4) : 0;
}

/**
 * Intelligent, multi-factor, budgeted context retrieval backed by AST symbols,
 * verified cross-file call/dependency graphs, monorepo boundaries, architecture map,
 * error stack trace locations, ADRs, and verified error-fix history.
 */
export function retrieveIntelligentContext(
  memory: ProjectEngineeringMemory,
  params: IntelligentContextQuery
): RetrievedContextResult {
  const budget = params.budget ?? {};
  const maxFiles = Math.max(1, Math.min(30, budget.maxFiles ?? 10));
  const maxSymbols = Math.max(4, Math.min(120, budget.maxSymbols ?? 36));
  const maxDependencyDepth = Math.max(1, Math.min(4, budget.maxDependencyDepth ?? 2));
  const maxTokensEstimated = Math.max(120, Math.min(8000, budget.maxTokensEstimated ?? 900));
  const explicitMaxChars = budget.maxChars ?? params.maxChars;
  const effectiveMaxChars = Math.min(
    explicitMaxChars ?? maxTokensEstimated * 4,
    maxTokensEstimated * 4
  );
  const activeSecrets = params.activeSecrets ?? [];

  const filesMap = memory.codeIndex.files;
  const allFileSet = new Set(Object.keys(filesMap));
  const targetFiles = (params.targetFiles ?? []).filter((f) => allFileSet.has(f));
  const changedFiles = (params.changedFiles ?? []).filter((f) => allFileSet.has(f));
  const errorFiles = extractFilesFromErrorText(params.errorOutput, allFileSet);

  const tokens = Array.from(
    new Set(
      `${params.query} ${params.errorOutput || ''}`
        .toLowerCase()
        .split(/[^a-z0-9_/-]+/)
        .filter((t) => t.length >= 3)
    )
  );

  const targetSet = new Set(targetFiles);
  const changedSet = new Set(changedFiles);
  const errorSet = new Set(errorFiles);

  // Seed files for transitive dependency & call-graph expansion
  const seedFiles = Array.from(new Set([...targetFiles, ...errorFiles, ...changedFiles]));
  const targetPackages = new Set<string>();
  for (const sf of seedFiles) {
    const pkg = findOwningPackage(sf, memory.codeIndex.monorepo);
    if (pkg) targetPackages.add(pkg.name);
  }

  // BFS transitive dependency proximity (both reverse dependents and forward imports)
  const proximityDepth = new Map<string, number>();
  const bfsQueue: Array<{ file: string; depth: number }> = seedFiles.map((file) => ({ file, depth: 0 }));
  for (const sf of seedFiles) proximityDepth.set(sf, 0);

  const forwardEdges = new Map<string, string[]>();
  for (const edge of memory.codeIndex.astGraph?.importEdges || []) {
    if (!edge.targetFile) continue;
    const list = forwardEdges.get(edge.sourceFile) ?? [];
    if (!list.includes(edge.targetFile)) list.push(edge.targetFile);
    forwardEdges.set(edge.sourceFile, list);
  }

  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    if (cur.depth >= maxDependencyDepth) continue;
    const entry = filesMap[cur.file];
    if (!entry) continue;
    const neighbors = [...entry.importedBy, ...(forwardEdges.get(cur.file) || [])];
    for (const n of neighbors) {
      if (!filesMap[n]) continue;
      if (!proximityDepth.has(n)) {
        proximityDepth.set(n, cur.depth + 1);
        bfsQueue.push({ file: n, depth: cur.depth + 1 });
      }
    }
  }

  // Verified call-graph neighbors of seed files
  const callNeighbors = new Set<string>();
  for (const edge of memory.codeIndex.astGraph?.callGraph || []) {
    if (targetSet.has(edge.callerFile) || errorSet.has(edge.callerFile)) {
      callNeighbors.add(edge.calleeFile);
    }
    if (targetSet.has(edge.calleeFile) || errorSet.has(edge.calleeFile)) {
      callNeighbors.add(edge.callerFile);
    }
  }

  // Compute impact report for seed files (used for related tests & package scope)
  const impact: ImpactAnalysisReport = analyzeChangeImpact(
    seedFiles,
    filesMap,
    memory.codeIndex.astGraph,
    memory.codeIndex.monorepo,
    maxDependencyDepth
  );
  const relatedTestSet = new Set(impact.relatedTestFiles);

  // Score every candidate file deterministically across all 10 relevance signals
  const scored: Array<{ entry: IndexedFileEntry; score: number; reasons: string[] }> = [];
  for (const entry of Object.values(filesMap)) {
    let score = 0;
    const reasons: string[] = [];

    if (errorSet.has(entry.path)) {
      score += 35;
      reasons.push('error_stack');
    }
    if (targetSet.has(entry.path)) {
      score += 30;
      reasons.push('target_file');
    }
    if (changedSet.has(entry.path)) {
      score += 18;
      reasons.push('recently_changed');
    }
    if (callNeighbors.has(entry.path) && !targetSet.has(entry.path)) {
      score += 14;
      reasons.push('call_graph_neighbor');
    }
    const depDepth = proximityDepth.get(entry.path);
    if (depDepth !== undefined && depDepth > 0) {
      score += depDepth === 1 ? 12 : 6;
      reasons.push(`dep_depth_${depDepth}`);
    }
    if (relatedTestSet.has(entry.path)) {
      score += 9;
      reasons.push('related_test');
    }
    if (entry.packageName && targetPackages.has(entry.packageName) && score > 0) {
      score += 5;
      reasons.push(`pkg:${entry.packageName}`);
    }

    // AST symbol relevance
    let symMatches = 0;
    const symNames = entry.symbols?.length ? entry.symbols.map((s) => s.name) : entry.exports;
    for (const symName of symNames) {
      const lowerSym = symName.toLowerCase();
      for (const tok of tokens) {
        if (lowerSym === tok) {
          score += 12;
          symMatches += 1;
        } else if (lowerSym.includes(tok)) {
          score += 5;
          symMatches += 1;
        }
      }
    }
    if (symMatches > 0) reasons.push('symbol_match');

    // Route / SQL table / path lexical relevance
    const routeHay = entry.apiRoutes.map((r) => `${r.method} ${r.path}`).join(' ').toLowerCase();
    const tableHay = entry.sqlTables.map((t) => t.name).join(' ').toLowerCase();
    const pathLower = entry.path.toLowerCase();
    let lexHits = 0;
    for (const tok of tokens) {
      if (pathLower.includes(tok)) {
        score += 4;
        lexHits += 1;
      }
      if (routeHay.includes(tok) || tableHay.includes(tok)) {
        score += 6;
        lexHits += 1;
      }
    }
    if (lexHits > 0) reasons.push('lexical_match');

    if (score > 0) {
      scored.push({ entry, score, reasons });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));
  const topScored = scored.slice(0, maxFiles);
  const selectedFileSet = new Set(topScored.map((s) => s.entry.path));

  // Build deduplicated, budget-respecting prompt text
  const lines: string[] = [];
  const archMap = memory.codeIndex.architectureMap;

  if (memory.codeIndex.monorepo?.isMonorepo) {
    const pkgSummary = memory.codeIndex.monorepo.packages
      .slice(0, 8)
      .map((p) => `${p.name}(${p.role}${p.frameworks.length ? `:${p.frameworks.slice(0, 2).join('+')}` : ''})`)
      .join(', ');
    lines.push(`Monorepo (${memory.codeIndex.monorepo.workspaceKind}): ${pkgSummary}`);
  }

  let symbolsUsed = 0;
  if (topScored.length > 0) {
    lines.push('Indeks AST & Modul Relevan (budgeted context):');
    for (const { entry, reasons } of topScored) {
      const parts: string[] = [
        `- ${entry.path}${entry.packageName ? ` [${entry.packageName}]` : ''} (${entry.lineCount}L, ${reasons.slice(0, 2).join('+')})`,
      ];
      if (symbolsUsed < maxSymbols) {
        const remainingSyms = Math.min(8, maxSymbols - symbolsUsed);
        const symList = entry.symbols?.length
          ? entry.symbols
              .filter((s) => !s.parentSymbol)
              .slice(0, remainingSyms)
              .map((s) => `${s.kind}:${s.name}@L${s.location.line}`)
          : entry.exports.slice(0, remainingSyms);
        if (symList.length > 0) {
          symbolsUsed += symList.length;
          parts.push(`symbols=[${symList.join(', ')}]`);
        }
      }
      if (entry.apiRoutes.length > 0) {
        parts.push(`routes=[${entry.apiRoutes.slice(0, 5).map((r) => `${r.method} ${r.path}`).join(', ')}]`);
      }
      if (entry.sqlTables.length > 0) {
        parts.push(`tables=[${entry.sqlTables.slice(0, 5).map((t) => t.name).join(', ')}]`);
      }
      if (entry.importedBy.length > 0) {
        parts.push(`usedBy=[${entry.importedBy.slice(0, 4).join(', ')}]`);
      }
      if (entry.syntaxErrors && entry.syntaxErrors.length > 0) {
        parts.push(`syntaxErrors=${entry.syntaxErrors.length}`);
      }
      lines.push(parts.join(' | '));
    }
  }

  // Verified call graph edges touching selected files
  const relevantCalls = (memory.codeIndex.astGraph?.callGraph || [])
    .filter((e) => selectedFileSet.has(e.callerFile) || selectedFileSet.has(e.calleeFile))
    .slice(0, 8);
  if (relevantCalls.length > 0) {
    lines.push('Relasi Pemanggilan Terverifikasi (Call Graph):');
    for (const c of relevantCalls) {
      lines.push(`- ${c.callerFile}::${c.callerSymbol} -> ${c.calleeFile}::${c.calleeSymbol} (L${c.line})`);
    }
  }

  // Frontend-to-backend links & related tests from architecture map
  const relevantLinks = (archMap?.frontendBackendLinks || [])
    .filter((l) => selectedFileSet.has(l.frontendFile) || (l.matchedBackendFile && selectedFileSet.has(l.matchedBackendFile)))
    .slice(0, 4);
  if (relevantLinks.length > 0) {
    lines.push('Koneksi Frontend-Backend:');
    for (const l of relevantLinks) {
      lines.push(`- ${l.frontendFile}:${l.line} ${l.method} ${l.calledPath} -> ${l.matchedBackendFile || 'unmatched'}`);
    }
  }

  if (impact.relatedTestFiles.length > 0) {
    lines.push(`Test Terkait: ${impact.relatedTestFiles.slice(0, 6).join(', ')}`);
  }

  if (memory.decisions.length > 0) {
    lines.push('Keputusan Arsitektur (ADR):');
    for (const d of memory.decisions.slice(-4)) {
      lines.push(`- ${d.title}: ${d.decision}`);
    }
  }

  const relevantFixes = memory.errorFixes
    .filter((f) => {
      if (!f.verified) return false;
      if (f.failingFile && (targetSet.has(f.failingFile) || errorSet.has(f.failingFile))) return true;
      const hay = `${f.errorSignature} ${f.rootCause} ${f.failingFile || ''}`.toLowerCase();
      return tokens.some((tok) => hay.includes(tok));
    })
    .slice(-4);
  if (relevantFixes.length > 0) {
    lines.push('Riwayat Error & Perbaikan Terverifikasi:');
    for (const fix of relevantFixes) {
      lines.push(`- [${fix.category}] ${fix.failingFile || 'project'}: ${fix.rootCause} -> ${fix.fixSummary}`);
    }
  }

  const rawJoined = scrubSecrets(lines.join('\n'), activeSecrets);
  const text =
    rawJoined.length > effectiveMaxChars
      ? `${rawJoined.slice(0, Math.max(32, effectiveMaxChars - 16)).trimEnd()}\n...(ringkas)`
      : rawJoined;

  const impactedPackages = Array.from(
    new Set([
      ...impact.impactedPackages,
      ...topScored.map((s) => s.entry.packageName).filter((p): p is string => Boolean(p)),
    ])
  ).sort();

  return {
    text,
    selectedFiles: topScored.map((s) => ({
      file: s.entry.path,
      score: s.score,
      reasons: s.reasons,
      ...(s.entry.packageName ? { packageName: s.entry.packageName } : {}),
    })),
    impactedPackages,
    relatedTestFiles: impact.relatedTestFiles,
    estimatedTokens: estimateTokenCount(text),
    isTokenCountEstimated: true,
    budgetEnforced: {
      maxFiles,
      maxSymbols,
      maxTokensEstimated,
      maxDependencyDepth,
    },
  };
}

/**
 * Backward-compatible string context helper delegating to `retrieveIntelligentContext`.
 */
export function retrieveTaskContext(
  memory: ProjectEngineeringMemory,
  params: { query: string; targetFiles?: string[]; errorOutput?: string | null; maxChars?: number }
): string {
  return retrieveIntelligentContext(memory, {
    query: params.query,
    targetFiles: params.targetFiles,
    errorOutput: params.errorOutput,
    maxChars: params.maxChars ?? 2800,
    budget: {
      maxTokensEstimated: Math.ceil((params.maxChars ?? 2800) / 4),
      maxChars: params.maxChars ?? 2800,
    },
  }).text;
}

export async function getEngineeringMemoryAsync(projectId: string): Promise<ProjectEngineeringMemory> {
  const empty: ProjectEngineeringMemory = {
    projectId,
    architecture: {},
    decisions: [],
    errorFixes: [],
    codeIndex: { indexedAt: new Date(0).toISOString(), fileCount: 0, files: {} },
    updatedAt: new Date(0).toISOString(),
  };
  try {
    const row = await asyncDb.get<Record<string, unknown>>(
      'SELECT * FROM project_architecture_memory WHERE project_id = ?',
      projectId
    );
    if (!row) return empty;
    return {
      projectId,
      architecture: parseJsonColumn<Record<string, unknown>>(row.architecture_json, {}),
      decisions: parseJsonColumn<ArchitectureDecisionRecord[]>(row.decisions_json, []),
      errorFixes: parseJsonColumn<ErrorFixRecord[]>(row.error_fixes_json, []),
      codeIndex: parseJsonColumn<ProjectCodeIndex>(row.code_index_json, empty.codeIndex),
      updatedAt: String(row.updated_at || empty.updatedAt),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no such table|does not exist/i.test(msg)) {
      console.warn(`[CARMEN][MEMORY] getEngineeringMemoryAsync failed (${projectId}):`, msg);
    }
    return empty;
  }
}

async function fetchFileContentsBatchAsync(
  projectId: string,
  paths: string[],
  batchSize: number,
  signal: AbortSignal | undefined,
  deadlineMs: number
): Promise<{ rows: Array<{ path: string; content: string; hash: string }>; batches: number }> {
  const rows: Array<{ path: string; content: string; hash: string }> = [];
  let batches = 0;
  for (let i = 0; i < paths.length; i += batchSize) {
    checkIndexingGuard(signal, deadlineMs);
    const chunk = paths.slice(i, i + batchSize);
    if (chunk.length === 0) continue;
    batches += 1;
    const placeholders = chunk.map(() => '?').join(', ');
    const fetched = await asyncDb.all<{ path: string; content: string; hash: string }>(
      `SELECT path, content, hash FROM project_files WHERE project_id = ? AND path IN (${placeholders})`,
      projectId,
      ...chunk
    );
    rows.push(...fetched);
  }
  return { rows, batches };
}

/**
 * Incrementally refreshes a project's AST code index, monorepo map, and architecture map in staged memory
 * before atomically persisting to `project_architecture_memory`. If cancelled or an error occurs,
 * the previously persisted valid index remains untouched.
 */
export async function refreshProjectCodeIndexAsync(
  projectId: string,
  activeSecrets: string[] = [],
  options: Omit<IndexProjectFilesOptions, 'previousIndex'> = {}
): Promise<ProjectCodeIndex> {
  const mem = await getEngineeringMemoryAsync(projectId);
  const previousFiles = mem.codeIndex?.files ?? {};

  const maxFiles = Math.max(
    MIN_PROJECT_FILES_LIMIT,
    Math.min(MAX_INDEXED_FILES_CEILING, Math.floor(options.maxFiles ?? resolveMaxIndexedFilesLimit()))
  );
  const batchSize = Math.max(10, Math.min(500, Math.floor(options.batchSize ?? DEFAULT_INDEX_BATCH_SIZE)));
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_AST_FILE_BYTES;
  const deadlineMs = Date.now() + Math.max(500, options.timeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS);
  const preferredSet = options.preferredPaths?.length ? new Set(options.preferredPaths) : undefined;
  const indexedAt = new Date().toISOString();

  checkIndexingGuard(options.signal, deadlineMs);

  // Step 1: Fetch lightweight (path, hash) metadata only so unchanged files never load content into RAM.
  const rawMetaRows = await asyncDb.all<{ path: string; hash: string }>(
    'SELECT path, hash FROM project_files WHERE project_id = ? ORDER BY path ASC',
    projectId
  );
  const metaRows = rawMetaRows
    .map((r) => ({ path: normalizeProjectPath(r.path) || '', hash: r.hash }))
    .filter((r) => Boolean(r.path));

  const totalProjectFiles = metaRows.length;
  const allPathsSet = new Set(metaRows.map((r) => r.path));
  const hashByPath = new Map(metaRows.map((r) => [r.path, r.hash]));

  // Fast-path: if the workspace paths and content hashes are 100% identical to the persisted index, skip rebuild & DB write
  if (
    mem.codeIndex &&
    totalProjectFiles <= maxFiles &&
    mem.codeIndex.totalProjectFiles === totalProjectFiles &&
    Object.keys(previousFiles).length === totalProjectFiles &&
    metaRows.every((r) => {
      const prev = previousFiles[r.path];
      return Boolean(prev && prev.hash === r.hash && prev.path === r.path && prev.parserStatus !== undefined);
    })
  ) {
    return mem.codeIndex;
  }

  // Fetch workspace manifests (package.json, pnpm-workspace.yaml) so monorepo detection is always complete
  const manifestPaths = metaRows.filter((r) => isWorkspaceManifestFile(r.path)).map((r) => r.path);
  const fetchedManifests =
    manifestPaths.length > 0
      ? await fetchFileContentsBatchAsync(projectId, manifestPaths, batchSize, options.signal, deadlineMs)
      : { rows: [], batches: 0 };
  const manifestContentByPath = new Map(fetchedManifests.rows.map((r) => [r.path, r.content]));
  const monorepo = detectMonorepoTopology(
    metaRows.map((r) => ({ path: r.path, content: manifestContentByPath.get(r.path) || '' }))
  );

  // Step 2: Prioritize paths when project exceeds maxFiles or preferredPaths are provided.
  const orderedMeta = metaRows.slice();
  if (totalProjectFiles > maxFiles || preferredSet) {
    const scoreCache = new Map<string, number>();
    for (const row of orderedMeta) {
      scoreCache.set(row.path, computeFileIndexPriority(row.path, preferredSet));
    }
    orderedMeta.sort((a, b) => {
      const diff = (scoreCache.get(b.path) ?? 0) - (scoreCache.get(a.path) ?? 0);
      return diff !== 0 ? diff : a.path.localeCompare(b.path);
    });
  }

  const selectedMeta = orderedMeta.slice(0, maxFiles);
  const entries: Record<string, IndexedFileEntry> = {};
  const changedPaths: string[] = [];
  let reusedCount = 0;

  for (const row of selectedMeta) {
    const prev = previousFiles[row.path];
    if (prev && prev.hash === row.hash && prev.path === row.path && prev.parserStatus !== undefined) {
      entries[row.path] = { ...prev, importedBy: [] };
      reusedCount += 1;
    } else {
      changedPaths.push(row.path);
    }
  }

  // Step 3: Fetch content in paginated SQL batches ONLY for new or modified paths.
  const fetchedChanged = await fetchFileContentsBatchAsync(
    projectId,
    changedPaths,
    batchSize,
    options.signal,
    deadlineMs
  );
  let batchCount = fetchedChanged.batches;
  for (const row of fetchedChanged.rows) {
    checkIndexingGuard(options.signal, deadlineMs);
    const { entry } = buildIndexedFileEntry(row, previousFiles[row.path], maxFileBytes, indexedAt);
    entries[row.path] = entry;
  }

  // Step 4: Dependency pull-in for any relative or workspace imports pointing outside the initial slice.
  if (totalProjectFiles > selectedMeta.length) {
    const depReserve = Math.min(250, Math.max(10, Math.floor(maxFiles * 0.1)));
    const missingDepPaths: string[] = [];
    const seenMissing = new Set<string>();
    for (const entry of Object.values(entries)) {
      for (const spec of entry.imports) {
        if (missingDepPaths.length >= depReserve) break;
        const mod = resolveModuleSpecifier(entry.path, spec, allPathsSet, monorepo);
        const target = mod.targetFile;
        if (!target || entries[target] || seenMissing.has(target)) continue;
        seenMissing.add(target);
        const prev = previousFiles[target];
        const curHash = hashByPath.get(target);
        if (prev && curHash && prev.hash === curHash && prev.parserStatus !== undefined) {
          entries[target] = { ...prev, importedBy: [] };
          reusedCount += 1;
        } else {
          missingDepPaths.push(target);
        }
      }
    }
    if (missingDepPaths.length > 0) {
      const fetchedDeps = await fetchFileContentsBatchAsync(
        projectId,
        missingDepPaths,
        batchSize,
        options.signal,
        deadlineMs
      );
      batchCount += fetchedDeps.batches;
      for (const row of fetchedDeps.rows) {
        checkIndexingGuard(options.signal, deadlineMs);
        const { entry } = buildIndexedFileEntry(row, previousFiles[row.path], maxFileBytes, indexedAt);
        entries[row.path] = entry;
      }
    }
  }

  checkIndexingGuard(options.signal, deadlineMs);

  // Step 5: Build complete staged index before committing to DB (protects prior valid index on failure)
  const stagedIndex = finalizeIndexedGraphAndMaps(entries, monorepo, allPathsSet, {
    indexedAt,
    totalProjectFiles,
    reusedCount,
    batchCount,
  });

  await updateEngineeringMemoryColumnAsync(projectId, 'code_index_json', stagedIndex, activeSecrets);
  return stagedIndex;
}

function scrubUnknownDeep(value: unknown, activeSecrets: string[]): unknown {
  if (!activeSecrets || activeSecrets.length === 0) return value;
  if (typeof value === 'string') return scrubSecrets(value, activeSecrets);
  if (Array.isArray(value)) return value.map((item) => scrubUnknownDeep(item, activeSecrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknownDeep(v, activeSecrets);
    }
    return out;
  }
  return value;
}

async function updateEngineeringMemoryColumnAsync(
  projectId: string,
  column: 'architecture_json' | 'decisions_json' | 'error_fixes_json' | 'code_index_json',
  value: unknown,
  activeSecrets: string[] = [],
  executor: Pick<typeof asyncDb, 'run'> = asyncDb
): Promise<void> {
  const scrubbedValue = scrubUnknownDeep(value, activeSecrets);
  const serialized = scrubSecrets(JSON.stringify(scrubbedValue), activeSecrets);
  const defaults = {
    architecture_json: '{}',
    decisions_json: '[]',
    error_fixes_json: '[]',
    code_index_json: JSON.stringify({ indexedAt: new Date(0).toISOString(), fileCount: 0, files: {} }),
    [column]: serialized,
  };
  await executor.run(
    `INSERT INTO project_architecture_memory (project_id, architecture_json, decisions_json, error_fixes_json, code_index_json, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(project_id) DO UPDATE SET
       ${column} = excluded.${column},
       updated_at = datetime('now')`,
    projectId,
    defaults.architecture_json,
    defaults.decisions_json,
    defaults.error_fixes_json,
    defaults.code_index_json
  );
}

export async function saveProjectArchitectureSnapshotAsync(
  projectId: string,
  architecture: Record<string, unknown>,
  activeSecrets: string[] = []
): Promise<void> {
  await updateEngineeringMemoryColumnAsync(projectId, 'architecture_json', architecture, activeSecrets);
}

export async function recordArchitectureDecisionAsync(
  projectId: string,
  input: { title: string; decision: string; rationale: string },
  activeSecrets: string[] = []
): Promise<ArchitectureDecisionRecord> {
  return await asyncDb.transaction(async (tx) => {
    const row = await tx.get<Record<string, unknown>>(
      'SELECT * FROM project_architecture_memory WHERE project_id = ?',
      projectId
    );
    const existingDecisions = row ? parseJsonColumn<ArchitectureDecisionRecord[]>(row.decisions_json, []) : [];
    const rec: ArchitectureDecisionRecord = {
      id: `adr_${crypto.randomUUID().slice(0, 8)}`,
      title: scrubSecrets(input.title.trim().slice(0, 120), activeSecrets),
      decision: scrubSecrets(input.decision.trim().slice(0, 400), activeSecrets),
      rationale: scrubSecrets(input.rationale.trim().slice(0, 400), activeSecrets),
      createdAt: new Date().toISOString(),
    };
    const nextDecisions = [
      ...existingDecisions.filter((d) => d.title.toLowerCase() !== rec.title.toLowerCase()),
      rec,
    ].slice(-MAX_DECISIONS);
    await updateEngineeringMemoryColumnAsync(projectId, 'decisions_json', nextDecisions, activeSecrets, tx);
    return rec;
  });
}

export async function recordErrorFixAsync(
  projectId: string,
  input: Omit<ErrorFixRecord, 'id' | 'createdAt'>,
  activeSecrets: string[] = []
): Promise<ErrorFixRecord> {
  return await asyncDb.transaction(async (tx) => {
    const row = await tx.get<Record<string, unknown>>(
      'SELECT * FROM project_architecture_memory WHERE project_id = ?',
      projectId
    );
    const existingFixes = row ? parseJsonColumn<ErrorFixRecord[]>(row.error_fixes_json, []) : [];
    const rec: ErrorFixRecord = {
      id: `fix_${crypto.randomUUID().slice(0, 8)}`,
      errorSignature: scrubSecrets(input.errorSignature.trim().slice(0, 240), activeSecrets),
      category: input.category,
      failingFile: input.failingFile,
      rootCause: scrubSecrets(input.rootCause.trim().slice(0, 400), activeSecrets),
      fixSummary: scrubSecrets(input.fixSummary.trim().slice(0, 400), activeSecrets),
      verified: Boolean(input.verified),
      createdAt: new Date().toISOString(),
    };
    const nextFixes = [...existingFixes, rec].slice(-MAX_ERROR_FIXES);
    await updateEngineeringMemoryColumnAsync(projectId, 'error_fixes_json', nextFixes, activeSecrets, tx);
    return rec;
  });
}
