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
  files: Record<string, IndexedFileEntry>;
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
const MAX_INDEXED_FILES = 500;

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

/**
 * Deterministically indexes project files into symbols, module dependencies, SQL tables, and API routes.
 */
export function indexProjectFiles(
  files: Array<{ path: string; content: string; hash?: string }>
): ProjectCodeIndex {
  const limited = files.slice(0, MAX_INDEXED_FILES);
  const allPathSet = new Set(limited.map((f) => f.path));
  const entries: Record<string, IndexedFileEntry> = {};

  for (const f of limited) {
    const content = String(f.content || '');
    const language = detectLanguage(f.path);
    const isCode = language === 'typescript' || language === 'javascript';
    entries[f.path] = {
      path: f.path,
      language,
      lineCount: content ? content.split('\n').length : 0,
      hash: f.hash || sha256(content),
      exports: isCode ? extractExports(content) : [],
      imports: isCode ? extractImports(content) : [],
      importedBy: [],
      sqlTables: language === 'sql' || isCode ? extractSqlTablesFromContent(content) : [],
      apiRoutes: isCode ? extractApiRoutes(content) : [],
    };
  }

  // Populate reverse dependency graph (importedBy)
  for (const entry of Object.values(entries)) {
    for (const spec of entry.imports) {
      const target = resolveRelativeImportPath(entry.path, spec, allPathSet);
      if (target && entries[target] && !entries[target].importedBy.includes(entry.path)) {
        entries[target].importedBy.push(entry.path);
      }
    }
  }

  return {
    indexedAt: new Date().toISOString(),
    fileCount: limited.length,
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

export async function refreshProjectCodeIndexAsync(
  projectId: string,
  activeSecrets: string[] = []
): Promise<ProjectCodeIndex> {
  const rows = await asyncDb.all<{ path: string; content: string; hash: string }>(
    'SELECT path, content, hash FROM project_files WHERE project_id = ? ORDER BY path ASC',
    projectId
  );
  const codeIndex = indexProjectFiles(rows);
  const mem = await getEngineeringMemoryAsync(projectId);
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
