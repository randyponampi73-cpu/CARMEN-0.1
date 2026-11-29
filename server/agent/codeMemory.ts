import crypto from 'node:crypto';
import path from 'node:path';
import { asyncDb } from '../db';
import { parseJsonColumn } from '../db/dialect';
import { scrubSecrets, sha256 } from '../security';

export interface IndexedSqlTable {
  name: string;
  columns: string[];
}

export interface IndexedApiRoute {
  method: string;
  path: string;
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
}

export interface ProjectCodeIndex {
  indexedAt: string;
  fileCount: number;
  totalProjectFiles?: number;
  truncated?: boolean;
  reusedCount?: number;
  batchCount?: number;
  files: Record<string, IndexedFileEntry>;
}

export interface IndexProjectFilesOptions {
  maxFiles?: number;
  batchSize?: number;
  previousIndex?: ProjectCodeIndex | null;
  preferredPaths?: string[];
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

const MAX_DECISIONS = 50;
const MAX_ERROR_FIXES = 80;
const DEFAULT_INDEX_BATCH_SIZE = 200;
const MIN_PROJECT_FILES_LIMIT = 20;
const DEFAULT_PROJECT_FILES_LIMIT = 500;
const MAX_PROJECT_FILES_LIMIT = 5000;
const MAX_INDEXED_FILES_CEILING = 10000;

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

  if (/^(server|src|shared|api|lib|app|backend|frontend|packages\/[^/]+\/src)\//.test(lower)) {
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

function detectLanguage(filePath: string): string {
  const ext = path.posix.extname(filePath).toLowerCase();
  switch (ext) {
    case '.ts':
    case '.tsx':
      return 'typescript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.sql':
      return 'sql';
    case '.html':
    case '.htm':
      return 'html';
    case '.css':
      return 'css';
    case '.json':
      return 'json';
    case '.md':
      return 'markdown';
    default:
      return ext.slice(1) || 'text';
  }
}

function extractExports(content: string): string[] {
  const out = new Set<string>();
  const patterns: RegExp[] = [
    /\bexport\s+(?:async\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\bexport\s+default\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\bexport\s*\{([^}]+)\}/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(content))) {
      if (re.source.includes('\\{')) {
        for (const item of m[1].split(',')) {
          const name = item.trim().split(/\s+as\s+/i).pop()?.trim();
          if (name && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) out.add(name);
        }
      } else if (m[1]) {
        out.add(m[1]);
      }
      if (out.size >= 60) break;
    }
  }
  return Array.from(out);
}

function extractImports(content: string): string[] {
  const out = new Set<string>();
  const patterns: RegExp[] = [
    /\bimport\s+(?:[^'"]+?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+[^'"]+?\s+from\s+['"]([^'"]+)['"]/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(content))) {
      const spec = m[1]?.trim();
      if (spec) out.add(spec);
      if (out.size >= 60) break;
    }
  }
  return Array.from(out);
}

export function extractSqlTablesFromContent(content: string): IndexedSqlTable[] {
  const tables: IndexedSqlTable[] = [];
  const createRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?\s*\(([\s\S]*?)\)\s*;/gi;
  let m: RegExpExecArray | null;
  while ((m = createRe.exec(content))) {
    const tableName = m[1];
    const body = m[2] || '';
    const columns: string[] = [];
    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim().replace(/--.*$/, '').trim();
      if (!line || /^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT|\))/i.test(line)) continue;
      const colMatch = line.match(/^[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?\s+/);
      if (colMatch) columns.push(colMatch[1]);
    }
    tables.push({ name: tableName, columns });
  }
  return tables;
}

function extractApiRoutes(content: string): IndexedApiRoute[] {
  const routes: IndexedApiRoute[] = [];
  const seen = new Set<string>();
  const routeRe = /\b(?:app|router)\.(get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)['"`]/gi;
  let m: RegExpExecArray | null;
  while ((m = routeRe.exec(content))) {
    const method = m[1].toUpperCase();
    const routePath = m[2].trim();
    const key = `${method} ${routePath}`;
    if (!seen.has(key)) {
      seen.add(key);
      routes.push({ method, path: routePath });
    }
    if (routes.length >= 60) break;
  }
  return routes;
}

function resolveRelativeImportPath(importerPath: string, spec: string, allFilePaths: Set<string>): string | null {
  if (!spec.startsWith('.')) return null;
  const dir = path.posix.dirname(importerPath);
  const rawJoined = path.posix.normalize(path.posix.join(dir, spec));
  const candidates = [
    rawJoined,
    `${rawJoined}.ts`,
    `${rawJoined}.tsx`,
    `${rawJoined}.js`,
    `${rawJoined}.mjs`,
    `${rawJoined}/index.ts`,
    `${rawJoined}/index.tsx`,
    `${rawJoined}/index.js`,
  ];
  for (const c of candidates) {
    if (allFilePaths.has(c)) return c;
  }
  // Handle TS ESM imports written as `.js` pointing to `.ts`
  if (rawJoined.endsWith('.js')) {
    const tsCand = rawJoined.slice(0, -3) + '.ts';
    if (allFilePaths.has(tsCand)) return tsCand;
    const tsxCand = rawJoined.slice(0, -3) + '.tsx';
    if (allFilePaths.has(tsxCand)) return tsxCand;
  }
  return null;
}

function buildIndexedFileEntry(
  file: { path: string; content: string; hash?: string },
  previousEntry?: IndexedFileEntry
): { entry: IndexedFileEntry; reused: boolean } {
  const content = String(file.content || '');
  const hash = file.hash || sha256(content);
  if (previousEntry && previousEntry.hash === hash && previousEntry.path === file.path) {
    return {
      entry: {
        ...previousEntry,
        importedBy: [],
      },
      reused: true,
    };
  }
  const language = detectLanguage(file.path);
  const isCode = language === 'typescript' || language === 'javascript';
  return {
    entry: {
      path: file.path,
      language,
      lineCount: content ? content.split('\n').length : 0,
      hash,
      exports: isCode ? extractExports(content) : [],
      imports: isCode ? extractImports(content) : [],
      importedBy: [],
      sqlTables: language === 'sql' || isCode ? extractSqlTablesFromContent(content) : [],
      apiRoutes: isCode ? extractApiRoutes(content) : [],
    },
    reused: false,
  };
}

function populateReverseDependencies(entries: Record<string, IndexedFileEntry>): void {
  const indexedPaths = new Set(Object.keys(entries));
  for (const entry of Object.values(entries)) {
    entry.importedBy = [];
  }
  for (const entry of Object.values(entries)) {
    for (const spec of entry.imports) {
      const target = resolveRelativeImportPath(entry.path, spec, indexedPaths);
      if (target && entries[target] && !entries[target].importedBy.includes(entry.path)) {
        entries[target].importedBy.push(entry.path);
      }
    }
  }
}

/**
 * Deterministically indexes project files into symbols, module dependencies, SQL tables, and API routes.
 * Supports incremental hash reuse, batch processing, priority ranking, and dependency pull-in for large repos.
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
  const preferredSet = options.preferredPaths?.length ? new Set(options.preferredPaths) : undefined;
  const previousFiles = options.previousIndex?.files ?? {};

  const byPath = new Map<string, { path: string; content: string; hash?: string }>();
  for (const f of files) {
    byPath.set(f.path, f);
  }
  const allFilePaths = new Set(byPath.keys());
  const totalProjectFiles = byPath.size;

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
    batchCount += 1;
    const batch = selected.slice(i, i + batchSize);
    for (const f of batch) {
      const { entry, reused } = buildIndexedFileEntry(f, previousFiles[f.path]);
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
      const entry = queue[qi];
      for (const spec of entry.imports) {
        if (pulled >= depReserve) break;
        const target = resolveRelativeImportPath(entry.path, spec, allFilePaths);
        if (!target || entries[target]) continue;
        const targetFile = byPath.get(target);
        if (!targetFile) continue;
        const { entry: depEntry, reused } = buildIndexedFileEntry(targetFile, previousFiles[target]);
        entries[target] = depEntry;
        if (reused) reusedCount += 1;
        queue.push(depEntry);
        pulled += 1;
      }
    }
  }

  populateReverseDependencies(entries);

  const fileCount = Object.keys(entries).length;
  return {
    indexedAt: new Date().toISOString(),
    fileCount,
    totalProjectFiles,
    truncated: fileCount < totalProjectFiles,
    reusedCount,
    batchCount: Math.max(1, batchCount),
    files: entries,
  };
}

export function queryCodeIndex(
  codeIndex: ProjectCodeIndex,
  query: string,
  kind: 'all' | 'symbol' | 'route' | 'table' | 'dependency' = 'all'
): Array<{ file: string; kind: string; match: string; detail: string }> {
  const q = query.trim().toLowerCase();
  const hits: Array<{ file: string; kind: string; match: string; detail: string }> = [];

  for (const entry of Object.values(codeIndex.files)) {
    if (kind === 'all' || kind === 'symbol') {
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
    if (kind === 'all' || kind === 'route') {
      for (const r of entry.apiRoutes) {
        const label = `${r.method} ${r.path}`;
        if (!q || label.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q)) {
          hits.push({ file: entry.path, kind: 'route', match: label, detail: `API route ${label}` });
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

/**
 * Retrieves concise, task-relevant architectural context (symbols, dependency neighbors, SQL tables,
 * API routes, ADRs, and matching past error fixes) without sending the entire repository to the LLM.
 */
export function retrieveTaskContext(
  memory: ProjectEngineeringMemory,
  params: { query: string; targetFiles?: string[]; maxChars?: number }
): string {
  const { query, targetFiles = [], maxChars = 2800 } = params;
  const tokens = Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9_/-]+/)
        .filter((t) => t.length >= 3)
    )
  );
  const targetSet = new Set(targetFiles);
  const scoredFiles: Array<{ entry: IndexedFileEntry; score: number }> = [];

  for (const entry of Object.values(memory.codeIndex.files)) {
    let score = 0;
    if (targetSet.has(entry.path)) score += 20;
    if (entry.importedBy.some((p) => targetSet.has(p))) score += 10;
    if (entry.imports.some((imp) => targetFiles.some((tf) => tf.includes(imp.replace(/^\.\//, ''))))) score += 6;
    const hay = `${entry.path} ${entry.exports.join(' ')} ${entry.apiRoutes.map((r) => r.path).join(' ')} ${entry.sqlTables.map((t) => t.name).join(' ')}`.toLowerCase();
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 3;
    }
    if (score > 0) scoredFiles.push({ entry, score });
  }

  scoredFiles.sort((a, b) => b.score - a.score);
  const topFiles = scoredFiles.slice(0, 10);

  const lines: string[] = [];
  if (topFiles.length > 0) {
    lines.push('Indeks Modul & Simbol Relevan (retrieved context):');
    for (const { entry } of topFiles) {
      const parts: string[] = [`- ${entry.path} (${entry.lineCount}L)`];
      if (entry.exports.length > 0) parts.push(`exports=[${entry.exports.slice(0, 8).join(', ')}]`);
      if (entry.apiRoutes.length > 0) parts.push(`routes=[${entry.apiRoutes.slice(0, 6).map((r) => `${r.method} ${r.path}`).join(', ')}]`);
      if (entry.sqlTables.length > 0) parts.push(`tables=[${entry.sqlTables.map((t) => t.name).join(', ')}]`);
      if (entry.importedBy.length > 0) parts.push(`usedBy=[${entry.importedBy.slice(0, 4).join(', ')}]`);
      lines.push(parts.join(' | '));
    }
  }

  if (memory.decisions.length > 0) {
    lines.push('Keputusan Arsitektur (ADR):');
    for (const d of memory.decisions.slice(-5)) {
      lines.push(`- ${d.title}: ${d.decision}`);
    }
  }

  const relevantFixes = memory.errorFixes
    .filter((f) => {
      if (!f.verified) return false;
      if (f.failingFile && targetSet.has(f.failingFile)) return true;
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

  const joined = lines.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 16).trimEnd()}\n...(ringkas)` : joined;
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
  } catch {
    return empty;
  }
}

async function saveEngineeringMemoryAsync(
  memory: ProjectEngineeringMemory,
  activeSecrets: string[] = []
): Promise<void> {
  const archJson = scrubSecrets(JSON.stringify(memory.architecture), activeSecrets);
  const decisionsJson = scrubSecrets(JSON.stringify(memory.decisions.slice(-MAX_DECISIONS)), activeSecrets);
  const fixesJson = scrubSecrets(JSON.stringify(memory.errorFixes.slice(-MAX_ERROR_FIXES)), activeSecrets);
  const indexJson = scrubSecrets(JSON.stringify(memory.codeIndex), activeSecrets);

  await asyncDb.run(
    `INSERT INTO project_architecture_memory (project_id, architecture_json, decisions_json, error_fixes_json, code_index_json, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(project_id) DO UPDATE SET
       architecture_json = excluded.architecture_json,
       decisions_json = excluded.decisions_json,
       error_fixes_json = excluded.error_fixes_json,
       code_index_json = excluded.code_index_json,
       updated_at = datetime('now')`,
    memory.projectId,
    archJson,
    decisionsJson,
    fixesJson,
    indexJson
  );
}

async function fetchFileContentsBatchAsync(
  projectId: string,
  paths: string[],
  batchSize: number
): Promise<{ rows: Array<{ path: string; content: string; hash: string }>; batches: number }> {
  const rows: Array<{ path: string; content: string; hash: string }> = [];
  let batches = 0;
  for (let i = 0; i < paths.length; i += batchSize) {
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
  const preferredSet = options.preferredPaths?.length ? new Set(options.preferredPaths) : undefined;

  // Step 1: Fetch lightweight (path, hash) metadata only so unchanged files never load content into RAM.
  const metaRows = await asyncDb.all<{ path: string; hash: string }>(
    'SELECT path, hash FROM project_files WHERE project_id = ? ORDER BY path ASC',
    projectId
  );
  const totalProjectFiles = metaRows.length;
  const allPathsSet = new Set(metaRows.map((r) => r.path));
  const hashByPath = new Map(metaRows.map((r) => [r.path, r.hash]));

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
    if (prev && prev.hash === row.hash && prev.path === row.path) {
      entries[row.path] = { ...prev, importedBy: [] };
      reusedCount += 1;
    } else {
      changedPaths.push(row.path);
    }
  }

  // Step 3: Fetch content in paginated SQL batches ONLY for new or modified paths.
  const fetchedChanged = await fetchFileContentsBatchAsync(projectId, changedPaths, batchSize);
  let batchCount = fetchedChanged.batches;
  for (const row of fetchedChanged.rows) {
    const { entry } = buildIndexedFileEntry(row, previousFiles[row.path]);
    entries[row.path] = entry;
  }

  // Step 4: Dependency pull-in for any relative imports pointing outside the initial slice.
  if (totalProjectFiles > selectedMeta.length) {
    const depReserve = Math.min(250, Math.max(10, Math.floor(maxFiles * 0.1)));
    const missingDepPaths: string[] = [];
    const seenMissing = new Set<string>();
    for (const entry of Object.values(entries)) {
      for (const spec of entry.imports) {
        if (missingDepPaths.length >= depReserve) break;
        const target = resolveRelativeImportPath(entry.path, spec, allPathsSet);
        if (!target || entries[target] || seenMissing.has(target)) continue;
        seenMissing.add(target);
        const prev = previousFiles[target];
        const curHash = hashByPath.get(target);
        if (prev && curHash && prev.hash === curHash) {
          entries[target] = { ...prev, importedBy: [] };
          reusedCount += 1;
        } else {
          missingDepPaths.push(target);
        }
      }
    }
    if (missingDepPaths.length > 0) {
      const fetchedDeps = await fetchFileContentsBatchAsync(projectId, missingDepPaths, batchSize);
      batchCount += fetchedDeps.batches;
      for (const row of fetchedDeps.rows) {
        const { entry } = buildIndexedFileEntry(row, previousFiles[row.path]);
        entries[row.path] = entry;
      }
    }
  }

  populateReverseDependencies(entries);

  const fileCount = Object.keys(entries).length;
  const codeIndex: ProjectCodeIndex = {
    indexedAt: new Date().toISOString(),
    fileCount,
    totalProjectFiles,
    truncated: fileCount < totalProjectFiles,
    reusedCount,
    batchCount: Math.max(1, batchCount),
    files: entries,
  };

  mem.codeIndex = codeIndex;
  await saveEngineeringMemoryAsync(mem, activeSecrets);
  return codeIndex;
}

export async function saveProjectArchitectureSnapshotAsync(
  projectId: string,
  architecture: Record<string, unknown>,
  activeSecrets: string[] = []
): Promise<void> {
  const mem = await getEngineeringMemoryAsync(projectId);
  mem.architecture = architecture;
  await saveEngineeringMemoryAsync(mem, activeSecrets);
}

export async function recordArchitectureDecisionAsync(
  projectId: string,
  input: { title: string; decision: string; rationale: string },
  activeSecrets: string[] = []
): Promise<ArchitectureDecisionRecord> {
  const mem = await getEngineeringMemoryAsync(projectId);
  const rec: ArchitectureDecisionRecord = {
    id: `adr_${crypto.randomUUID().slice(0, 8)}`,
    title: scrubSecrets(input.title.trim().slice(0, 120), activeSecrets),
    decision: scrubSecrets(input.decision.trim().slice(0, 400), activeSecrets),
    rationale: scrubSecrets(input.rationale.trim().slice(0, 400), activeSecrets),
    createdAt: new Date().toISOString(),
  };
  mem.decisions = [...mem.decisions.filter((d) => d.title.toLowerCase() !== rec.title.toLowerCase()), rec].slice(
    -MAX_DECISIONS
  );
  await saveEngineeringMemoryAsync(mem, activeSecrets);
  return rec;
}

export async function recordErrorFixAsync(
  projectId: string,
  input: Omit<ErrorFixRecord, 'id' | 'createdAt'>,
  activeSecrets: string[] = []
): Promise<ErrorFixRecord> {
  const mem = await getEngineeringMemoryAsync(projectId);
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
  mem.errorFixes = [...mem.errorFixes, rec].slice(-MAX_ERROR_FIXES);
  await saveEngineeringMemoryAsync(mem, activeSecrets);
  return rec;
}
