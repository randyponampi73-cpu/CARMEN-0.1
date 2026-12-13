import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { asyncDb } from '../db';
import { toIsoTimestamp } from '../db/dialect';
import { projectRuntime, getWorkspacePaths } from '../runtime/sandbox';
import {
  decryptSecret,
  encryptSecret,
  normalizeProjectPath,
  readResponseTextWithLimit,
  safeOutboundFetch,
  scrubSecrets,
  sha256,
} from '../security';

const execFileAsync = promisify(execFile);

const MAX_GIT_DIFF_BYTES = 128 * 1024;
const MAX_IMPORT_FILES = 1000;
const MAX_IMPORT_FILE_BYTES = 512 * 1024;
const MAX_IMPORT_TOTAL_BYTES = 15 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
const GIT_NETWORK_TIMEOUT_MS = 60_000;

const projectGitLocks = new Map<string, Promise<void>>();

async function withProjectGitLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectGitLocks.get(projectId) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const next = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = prev.catch(() => {}).then(() => next);
  projectGitLocks.set(projectId, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (projectGitLocks.get(projectId) === chained) {
      projectGitLocks.delete(projectId);
    }
  }
}

export interface GitHubConnectionStatus {
  connected: boolean;
  username: string | null;
  tokenLast4: string | null;
  updatedAt: string | null;
}

export interface ProjectGitRemote {
  repoUrl: string;
  owner: string;
  repoName: string;
  defaultBranch: string;
}

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  message: string;
}

export interface ProjectGitStatus {
  initialized: boolean;
  branch: string;
  branches: string[];
  clean: boolean;
  modified: string[];
  added: string[];
  deleted: string[];
  untracked: string[];
  conflicted: string[];
  ahead: number;
  behind: number;
  commitsCount: number;
  remote: ProjectGitRemote | null;
}

export function parseGitHubRepoUrl(rawUrl: string): { owner: string; repoName: string; normalizedUrl: string } | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.length > 240) return null;
  // Support shorthand owner/repo or strict https://github.com/owner/repo(.git)
  const shorthand = trimmed.match(/^([a-zA-Z0-9_.-]{1,64})\/([a-zA-Z0-9_.-]{1,100})(?:\.git)?$/);
  if (shorthand) {
    const owner = shorthand[1];
    const repoName = shorthand[2].replace(/\.git$/i, '');
    if (!repoName || owner === '.' || owner === '..' || repoName === '.' || repoName === '..') return null;
    return { owner, repoName, normalizedUrl: `https://github.com/${owner}/${repoName}.git` };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') return null;
    if (parsed.username || parsed.password || parsed.port) return null;
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length !== 2) return null;
    const owner = parts[0];
    const repoName = parts[1].replace(/\.git$/i, '');
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(owner) || !/^[a-zA-Z0-9_.-]{1,100}$/.test(repoName)) return null;
    if (!repoName || owner === '.' || owner === '..' || repoName === '.' || repoName === '..') return null;
    return { owner, repoName, normalizedUrl: `https://github.com/${owner}/${repoName}.git` };
  } catch {
    return null;
  }
}

export function validateGitBranchName(rawBranch: string): string | null {
  const b = String(rawBranch || '').trim();
  if (!b || b.length > 80) return null;
  if (b.startsWith('-') || b.startsWith('/') || b.endsWith('/') || b.endsWith('.') || b.endsWith('.lock')) return null;
  if (b.includes('..') || b.includes('//') || b.includes('@{') || b.includes('\\')) return null;
  if (!/^[a-zA-Z0-9._/-]+$/.test(b)) return null;
  return b;
}

export function validateGitCommitHash(rawHash: string): string | null {
  const h = String(rawHash || '').trim();
  if (!/^[0-9a-f]{7,40}$/i.test(h)) return null;
  return h.toLowerCase();
}

function buildConfinedGitEnv(workspaceDir: string, authToken?: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: workspaceDir,
    GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(workspaceDir)),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    LANG: 'C.UTF-8',
  };
  if (authToken) {
    const basic = Buffer.from(`x-access-token:${authToken}`, 'utf8').toString('base64');
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
  }
  return env;
}

function getAuthSecretsToScrub(token?: string | null): string[] {
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
  return [
    token,
    basic,
    `AUTHORIZATION: basic ${basic}`,
    `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
  ];
}

const ALLOWED_GIT_CONFIG_KEYS: Record<string, Set<string>> = {
  core: new Set([
    'repositoryformatversion',
    'filemode',
    'bare',
    'logallrefupdates',
    'ignorecase',
    'precomposeunicode',
    'autocrlf',
    'safecrlf',
    'eol',
    'quotepath',
    'symlinks',
    'hidedotfiles',
  ]),
  init: new Set(['defaultbranch']),
  user: new Set(['name', 'email']),
  branch: new Set(['remote', 'merge', 'rebase', 'description', 'vscode-merge-base']),
  remote: new Set(['url', 'fetch', 'pushurl', 'tagopt', 'promisor', 'partialclonefilter']),
  extensions: new Set(['objectformat', 'partialclone']),
};

const FORBIDDEN_GIT_INTERNAL_RELPATHS = new Set([
  'config.worktree',
  'objects/info/alternates',
  'info/attributes',
  'info/grafts',
]);

const DANGEROUS_GITATTRIBUTES_RE = /(?:^|\s)(?:filter|diff|merge|textconv|clean|smudge)\s*=/i;

function lstatIfPresent(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return null;
    throw new Error(
      `Gagal memeriksa metadata Git "${path.basename(targetPath)}" (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    );
  }
}

function assertNoSymlinksOrForbiddenFilesInGitDir(gitDirPath: string): void {
  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 10) {
      throw new Error('Struktur direktori .git terlalu dalam dan diblokir demi keamanan host.');
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new Error(
        `Gagal membaca isi direktori .git (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const st = lstatIfPresent(full);
      if (!st) continue;
      if (ent.isSymbolicLink() || st.isSymbolicLink()) {
        throw new Error(`Symlink terdeteksi di dalam direktori .git ("${rel}") dan diblokir demi keamanan host.`);
      }
      if (FORBIDDEN_GIT_INTERNAL_RELPATHS.has(rel.toLowerCase())) {
        throw new Error(`File internal Git berbahaya (".git/${rel}") terdeteksi dan diblokir demi keamanan host.`);
      }
      if (st.isDirectory()) {
        walk(full, rel, depth + 1);
      }
    }
  };
  walk(gitDirPath, '', 0);
}

function stripGitConfigComment(line: string): string {
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === '#' || ch === ';')) {
      return line.slice(0, i);
    }
  }
  return line;
}

function validateGitConfigAllowlist(cfgText: string): void {
  const rawLines = cfgText.replace(/\r\n/g, '\n').split('\n');
  const logicalLines: string[] = [];
  let acc = '';
  for (const rawLine of rawLines) {
    if (rawLine.endsWith('\\') && !rawLine.endsWith('\\\\')) {
      acc += rawLine.slice(0, -1);
    } else {
      logicalLines.push(acc + rawLine);
      acc = '';
    }
  }
  if (acc) logicalLines.push(acc);

  let currentSection = '';

  const validateKeyValue = (section: string, rawKey: string, rawVal: string) => {
    const key = rawKey.trim().toLowerCase();
    const val = rawVal.trim().replace(/^"(.*)"$/, '$1').trim();
    if (!section || !ALLOWED_GIT_CONFIG_KEYS[section]) {
      throw new Error(`Konfigurasi .git/config mengandung section tidak diizinkan ("[${section || 'unknown'}]") dan diblokir.`);
    }
    if (!ALLOWED_GIT_CONFIG_KEYS[section].has(key)) {
      throw new Error(`Konfigurasi .git/config mengandung direktif eksekusi/proxy berbahaya ("${section}.${key}") dan diblokir.`);
    }
    if (section === 'core' && (key === 'bare' || key === 'symlinks')) {
      if (!/^(?:false|no|0)$/i.test(val)) {
        throw new Error(`Konfigurasi .git/config mengandung nilai berbahaya pada "core.${key}" dan diblokir.`);
      }
    }
    if (section === 'remote' && (key === 'url' || key === 'pushurl')) {
      if (!/^https:\/\/[a-zA-Z0-9.-]+(?:\/|$)/.test(val)) {
        throw new Error(`URL remote non-HTTPS pada .git/config ("remote.${key}") diblokir demi keamanan host.`);
      }
    }
    if (section === 'extensions') {
      if (key === 'objectformat' && !/^(?:sha1|sha256)$/i.test(val)) {
        throw new Error('Konfigurasi extensions.objectformat tidak valid dan diblokir.');
      }
      if (key === 'partialclone' && !/^[a-zA-Z0-9._-]+$/.test(val)) {
        throw new Error('Konfigurasi extensions.partialclone tidak valid dan diblokir.');
      }
    }
  };

  for (const line of logicalLines) {
    let rest = stripGitConfigComment(line).trim();
    while (rest.length > 0) {
      if (rest.startsWith('[')) {
        const closeIdx = rest.indexOf(']');
        if (closeIdx === -1) {
          throw new Error('Header section .git/config tidak valid dan diblokir.');
        }
        const headerBody = rest.slice(1, closeIdx).trim();
        const sectionMatch = headerBody.match(/^([a-zA-Z0-9-]+)(?:\s+"(?:[^"\\]|\\.)*"|\.[a-zA-Z0-9._-]+)?$/);
        if (!sectionMatch) {
          throw new Error(`Header section .git/config berbahaya ("[${headerBody}]") dan diblokir.`);
        }
        currentSection = sectionMatch[1].toLowerCase();
        if (!ALLOWED_GIT_CONFIG_KEYS[currentSection]) {
          throw new Error(`Konfigurasi .git/config mengandung section berbahaya ("[${currentSection}]") dan diblokir.`);
        }
        rest = rest.slice(closeIdx + 1).trim();
        continue;
      }
      const eqIdx = rest.indexOf('=');
      if (eqIdx === -1) {
        // Boolean shorthand key without '=' (e.g. `[core] bare`)
        validateKeyValue(currentSection, rest, 'true');
        break;
      }
      const key = rest.slice(0, eqIdx);
      const val = rest.slice(eqIdx + 1);
      validateKeyValue(currentSection, key, val);
      break;
    }
  }
}

function assertSafeWorkspaceGitAttributes(workspaceDir: string): void {
  const walk = (dir: string, depth: number) => {
    if (depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'dist') continue;
      const full = path.join(dir, ent.name);
      if (ent.name === '.gitattributes') {
        const st = lstatIfPresent(full);
        if (!st) continue;
        if (ent.isSymbolicLink() || st.isSymbolicLink() || !st.isFile()) {
          throw new Error('File .gitattributes berbentuk symlink atau tidak valid dan diblokir demi keamanan host.');
        }
        const text = fs.readFileSync(full, 'utf8');
        for (const rawLine of text.split(/\r?\n/)) {
          const trimmed = rawLine.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          if (DANGEROUS_GITATTRIBUTES_RE.test(trimmed)) {
            throw new Error('File .gitattributes mengandung direktif filter/diff/merge berbahaya dan diblokir demi keamanan host.');
          }
        }
      } else if (ent.isDirectory() && !ent.isSymbolicLink()) {
        walk(full, depth + 1);
      }
    }
  };
  walk(workspaceDir, 0);
}

function assertSafeWorkspaceGitConfig(workspaceDir: string): void {
  assertSafeWorkspaceGitAttributes(workspaceDir);

  const gitDirPath = path.join(workspaceDir, '.git');
  const gitStat = lstatIfPresent(gitDirPath);
  if (!gitStat) return;
  if (gitStat.isSymbolicLink() || !gitStat.isDirectory()) {
    throw new Error('Direktori .git harus berupa direktori nyata (bukan symlink atau file gitdir pointer) demi keamanan host.');
  }
  assertNoSymlinksOrForbiddenFilesInGitDir(gitDirPath);

  const cfgPath = path.join(gitDirPath, 'config');
  const cfgStat = lstatIfPresent(cfgPath);
  if (!cfgStat) return;
  if (cfgStat.isSymbolicLink() || !cfgStat.isFile()) {
    throw new Error('File .git/config tidak valid atau berupa symlink dan diblokir.');
  }
  const cfgText = fs.readFileSync(cfgPath, 'utf8');
  validateGitConfigAllowlist(cfgText);
}

async function execConfinedGit(
  workspaceDir: string,
  args: string[],
  options?: { timeoutMs?: number; authToken?: string | null; extraSecrets?: string[] }
): Promise<{ stdout: string; stderr: string }> {
  assertSafeWorkspaceGitConfig(workspaceDir);

  const subcommand = args[0] || '';
  const hasGitDir = fs.existsSync(path.join(workspaceDir, '.git'));
  const securityPrefixArgs = [
    ...(hasGitDir && subcommand !== 'clone' && subcommand !== 'init'
      ? ['-c', `core.worktree=${path.resolve(workspaceDir)}`]
      : []),
    '-c',
    'extensions.worktreeConfig=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.symlinks=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.quotePath=false',
    '-c',
    'core.pager=cat',
    '-c',
    'core.editor=false',
    '-c',
    'core.sshCommand=false',
    '-c',
    'core.askPass=',
    '-c',
    'core.bare=false',
    '-c',
    'core.gitProxy=false',
    '-c',
    'core.attributesFile=',
    '-c',
    'core.excludesFile=',
    '-c',
    'diff.external=',
    '-c',
    'merge.tool=false',
    '-c',
    'filter.lfs.smudge=',
    '-c',
    'filter.lfs.clean=',
    '-c',
    'commit.gpgSign=false',
    '-c',
    'tag.gpgSign=false',
    '-c',
    'gpg.program=false',
    '-c',
    'gpg.ssh.program=false',
    '-c',
    'credential.helper=',
    '-c',
    'http.proxy=',
    '-c',
    'https.proxy=',
    '-c',
    'protocol.allow=never',
    '-c',
    'protocol.https.allow=always',
    '-c',
    'protocol.file.allow=never',
    '-c',
    'protocol.ext.allow=never',
    '-c',
    'submodule.recurse=false',
  ];
  const secretsToScrub = [
    ...getAuthSecretsToScrub(options?.authToken),
    ...(options?.extraSecrets || []),
  ];

  try {
    const res = await execFileAsync('git', [...securityPrefixArgs, ...args], {
      cwd: workspaceDir,
      env: buildConfinedGitEnv(workspaceDir, options?.authToken),
      timeout: options?.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    return {
      stdout: scrubSecrets(String(res.stdout || ''), secretsToScrub),
      stderr: scrubSecrets(String(res.stderr || ''), secretsToScrub),
    };
  } catch (err) {
    const e = err as Error & { stdout?: string; stderr?: string; code?: number | string };
    const combined = scrubSecrets(
      [e.stderr, e.stdout, e.message].filter(Boolean).join('\n').trim(),
      secretsToScrub
    );
    const cleanErr = new Error(combined || 'Git command failed');
    (cleanErr as Error & { stdout?: string; stderr?: string }).stdout = scrubSecrets(String(e.stdout || ''), secretsToScrub);
    (cleanErr as Error & { stdout?: string; stderr?: string }).stderr = scrubSecrets(String(e.stderr || ''), secretsToScrub);
    throw cleanErr;
  }
}

const SENSITIVE_SECRET_EXTS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.db-wal',
  '.db-shm',
]);

function isSensitiveEnvFilename(relPath: string): boolean {
  const base = path.posix.basename(relPath).toLowerCase();
  if (
    (base === '.env' || base.startsWith('.env.')) &&
    base !== '.env.example' &&
    base !== '.env.sample' &&
    base !== '.env.template'
  ) {
    return true;
  }
  const ext = path.posix.extname(base);
  return SENSITIVE_SECRET_EXTS.has(ext);
}

function isTextFilePath(relPath: string): boolean {
  const ext = path.posix.extname(relPath).toLowerCase();
  const binaryExts = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp',
    '.woff', '.woff2', '.ttf', '.otf', '.eot',
    '.pdf', '.zip', '.tar', '.gz', '.7z', '.wasm', '.mp3', '.mp4', '.mov', '.avi',
    '.db', '.sqlite', '.sqlite3', '.exe', '.dll', '.so', '.dylib',
  ]);
  return !binaryExts.has(ext);
}

const ALLOWED_GITIGNORE_NEGATIONS = new Set([
  '!.env.example',
  '!.env.sample',
  '!.env.template',
]);

function isDangerousGitignoreNegation(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('!')) return false;
  const lower = trimmed.toLowerCase();
  if (ALLOWED_GITIGNORE_NEGATIONS.has(lower)) return false;
  const target = lower.slice(1).trim().replace(/^(\*\*\/|\.?\/)+/, '');
  if (!target) return false;
  if (target === '.env' || target.startsWith('.env.') || target.startsWith('.env*')) return true;
  if (target.startsWith('.carmen-')) return true;
  if (/\.(?:pem|key|p12|pfx|jks|keystore|db|db-wal|db-shm|sqlite|sqlite3)\*?$/.test(target)) return true;
  return false;
}

function ensureSafeGitignore(workspaceDir: string): void {
  const gitignorePath = path.join(workspaceDir, '.gitignore');
  const requiredEntries = [
    'node_modules/',
    'dist/',
    '.env',
    '.env.*',
    '!.env.example',
    '.env.local',
    '.env.*.local',
    '.carmen-*',
    '*.db',
    '*.db-wal',
    '*.db-shm',
    '*.sqlite',
    '*.sqlite3',
    '*.pem',
    '*.key',
    '*.p12',
    '*.pfx',
    '*.jks',
    '*.keystore',
  ];
  let current = '';
  try {
    const st = fs.lstatSync(gitignorePath);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(gitignorePath);
    } else if (st.isFile()) {
      current = fs.readFileSync(gitignorePath, 'utf8');
    }
  } catch {
    current = '';
  }
  const rawLines = current ? current.split(/\r?\n/) : [];
  let strippedAny = false;
  const sanitizedLines = rawLines.filter((l) => {
    if (isDangerousGitignoreNegation(l)) {
      strippedAny = true;
      return false;
    }
    return true;
  });
  const sanitizedText = sanitizedLines.join('\n');
  const existingLines = new Set(sanitizedLines.map((l) => l.trim()));
  const missing = requiredEntries.filter((e) => !existingLines.has(e));
  if (strippedAny || missing.length > 0) {
    const body = sanitizedText.trimEnd();
    const next = missing.length > 0
      ? `${body}${body ? '\n' : ''}${missing.join('\n')}\n`
      : `${body}${body ? '\n' : ''}`;
    fs.writeFileSync(gitignorePath, next, 'utf8');
  }
}

const MAX_WALK_DEPTH = 16;

async function syncDiskWorkspaceBackToDbAsync(projectId: string, workspaceDir: string, secretsToScrub: string[] = []): Promise<number> {
  const realRoot = fs.realpathSync(workspaceDir);
  const collected: Array<{ path: string; content: string }> = [];
  let totalBytes = 0;

  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_WALK_DEPTH || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === '.git' ||
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        entry.name.startsWith('.carmen-')
      ) {
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) continue;
      let realFull: string;
      try {
        realFull = fs.realpathSync(full);
      } catch {
        continue;
      }
      if (realFull !== realRoot && !realFull.startsWith(`${realRoot}${path.sep}`)) continue;

      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (lstat.isDirectory()) {
        walk(realFull, rel, depth + 1);
      } else if (lstat.isFile()) {
        if (collected.length >= MAX_IMPORT_FILES) continue;
        const norm = normalizeProjectPath(rel);
        if (!norm || isSensitiveEnvFilename(norm) || !isTextFilePath(norm)) continue;
        if (lstat.size > MAX_IMPORT_FILE_BYTES || totalBytes + lstat.size > MAX_IMPORT_TOTAL_BYTES) continue;
        const raw = fs.readFileSync(realFull);
        if (raw.includes(0)) continue;
        const clean = scrubSecrets(raw.toString('utf8'), secretsToScrub);
        const cleanBytes = Buffer.byteLength(clean, 'utf8');
        if (totalBytes + cleanBytes > MAX_IMPORT_TOTAL_BYTES) continue;
        totalBytes += cleanBytes;
        collected.push({ path: norm, content: clean });
      }
    }
  };
  walk(realRoot, '', 0);

  await asyncDb.transaction(async (tx) => {
    await tx.run('DELETE FROM project_files WHERE project_id = ?', projectId);
    for (const file of collected) {
      await tx.run(
        `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        projectId,
        file.path,
        file.content,
        sha256(file.content)
      );
    }
    await tx.run(`UPDATE projects SET updated_at = datetime('now') WHERE id = ?`, projectId);
  });

  return collected.length;
}

// ============================================================
// USER GITHUB TOKEN MANAGEMENT (Encrypted at rest, never returned to frontend)
// ============================================================
export async function saveUserGitHubTokenAsync(
  userId: string,
  rawToken: string,
  options?: { verifyWithGitHub?: boolean }
): Promise<GitHubConnectionStatus> {
  const token = String(rawToken || '').trim();
  if (token.length < 12 || token.length > 300 || /\s/.test(token)) {
    throw new Error('Format token GitHub tidak valid.');
  }

  let username: string | null = null;
  if (options?.verifyWithGitHub !== false) {
    try {
      const resp = await safeOutboundFetch(
        'https://api.github.com/user',
        {
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'User-Agent': 'CARMEN-App-Builder',
            'X-GitHub-Api-Version': '2022-11-28',
          },
        },
        { timeoutMs: 10_000, maxRedirects: 2 }
      );
      if (resp.status === 401 || resp.status === 403) {
        throw new Error('Token GitHub ditolak oleh API GitHub (401/403). Periksa scope token Anda.');
      }
      if (!resp.ok) {
        throw new Error(`API GitHub mengembalikan HTTP ${resp.status} saat memverifikasi token.`);
      }
      const rawBody = await readResponseTextWithLimit(resp, 128 * 1024);
      const data = JSON.parse(rawBody) as { login?: string };
      if (typeof data.login === 'string' && data.login.trim()) {
        username = data.login.trim().slice(0, 80);
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('401/403')) {
        throw err;
      }
      // If offline/unreachable in air-gapped dev mode, allow explicit skip only when verifyWithGitHub === false
      throw new Error(
        `Gagal memverifikasi token ke GitHub API: ${scrubSecrets(err instanceof Error ? err.message : String(err), [token])}`,
        { cause: err }
      );
    }
  }

  const encrypted = encryptSecret(token);
  const last4 = token.slice(-4);
  await asyncDb.run(
    `INSERT INTO user_github_tokens (user_id, encrypted_token, token_last4, github_username, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(user_id) DO UPDATE SET
       encrypted_token = excluded.encrypted_token,
       token_last4 = excluded.token_last4,
       github_username = excluded.github_username,
       updated_at = datetime('now')`,
    userId,
    encrypted,
    last4,
    username
  );

  return await getUserGitHubConnectionAsync(userId);
}

export async function getUserGitHubConnectionAsync(userId: string): Promise<GitHubConnectionStatus> {
  const row = await asyncDb.get<{
    token_last4: string;
    github_username: string | null;
    updated_at: string;
  }>(
    'SELECT token_last4, github_username, updated_at FROM user_github_tokens WHERE user_id = ?',
    userId
  );
  if (!row) {
    return { connected: false, username: null, tokenLast4: null, updatedAt: null };
  }
  return {
    connected: true,
    username: row.github_username ?? null,
    tokenLast4: row.token_last4,
    updatedAt: toIsoTimestamp(row.updated_at),
  };
}

export async function deleteUserGitHubTokenAsync(userId: string): Promise<void> {
  await asyncDb.run('DELETE FROM user_github_tokens WHERE user_id = ?', userId);
}

async function getDecryptedUserGitHubTokenAsync(userId: string): Promise<string | null> {
  const row = await asyncDb.get<{ encrypted_token: string }>(
    'SELECT encrypted_token FROM user_github_tokens WHERE user_id = ?',
    userId
  );
  if (!row?.encrypted_token) return null;
  try {
    return decryptSecret(row.encrypted_token);
  } catch {
    throw new Error('Token GitHub tersimpan tidak dapat didekripsi. Hubungkan ulang token GitHub Anda.');
  }
}

export async function getUserGitHubSecretsForScrubAsync(userId: string): Promise<string[]> {
  try {
    const token = await getDecryptedUserGitHubTokenAsync(userId);
    return getAuthSecretsToScrub(token);
  } catch {
    return [];
  }
}

// ============================================================
// WORKSPACE GIT ENGINE (Real git CLI, strictly workspace-confined)
// ============================================================
export async function getProjectGitRemoteAsync(projectId: string): Promise<ProjectGitRemote | null> {
  const row = await asyncDb.get<{
    repo_url: string;
    owner: string;
    repo_name: string;
    default_branch: string;
  }>(
    'SELECT repo_url, owner, repo_name, default_branch FROM project_git_remotes WHERE project_id = ?',
    projectId
  );
  if (!row) return null;
  return {
    repoUrl: row.repo_url,
    owner: row.owner,
    repoName: row.repo_name,
    defaultBranch: row.default_branch || 'main',
  };
}

export async function connectProjectGitHubRemoteAsync(
  projectId: string,
  rawRepoUrl: string,
  defaultBranch = 'main'
): Promise<ProjectGitRemote> {
  const parsed = parseGitHubRepoUrl(rawRepoUrl);
  if (!parsed) {
    throw new Error('URL repositori GitHub tidak valid. Gunakan format https://github.com/owner/repo atau owner/repo.');
  }
  const cleanBranch = validateGitBranchName(defaultBranch) || 'main';

  return await withProjectGitLock(projectId, async () => {
    await asyncDb.run(
      `INSERT INTO project_git_remotes (project_id, repo_url, owner, repo_name, default_branch, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(project_id) DO UPDATE SET
         repo_url = excluded.repo_url,
         owner = excluded.owner,
         repo_name = excluded.repo_name,
         default_branch = excluded.default_branch,
         updated_at = datetime('now')`,
      projectId,
      parsed.normalizedUrl,
      parsed.owner,
      parsed.repoName,
      cleanBranch
    );

    const workspaceDir = await ensureProjectGitRepoAsync(projectId);
    try {
      await execConfinedGit(workspaceDir, ['remote', 'set-url', 'origin', parsed.normalizedUrl]);
    } catch {
      await execConfinedGit(workspaceDir, ['remote', 'add', 'origin', parsed.normalizedUrl]);
    }

    return {
      repoUrl: parsed.normalizedUrl,
      owner: parsed.owner,
      repoName: parsed.repoName,
      defaultBranch: cleanBranch,
    };
  });
}

export async function ensureProjectGitRepoAsync(projectId: string): Promise<string> {
  const { workspaceDir: existingWorkspaceDir } = getWorkspacePaths(projectId);
  const mergeInProgress = fs.existsSync(path.join(existingWorkspaceDir, '.git', 'MERGE_HEAD'));
  const workspaceDir = mergeInProgress
    ? existingWorkspaceDir
    : await projectRuntime.syncWorkspaceToDiskAsync(projectId);
  const remote = await getProjectGitRemoteAsync(projectId);
  const initBranch = validateGitBranchName(remote?.defaultBranch || 'main') || 'main';
  const gitDir = path.join(workspaceDir, '.git');
  if (!fs.existsSync(gitDir)) {
    await execConfinedGit(workspaceDir, ['init', '-b', initBranch]);
    await execConfinedGit(workspaceDir, ['config', '--', 'user.name', 'CARMEN Developer']);
    await execConfinedGit(workspaceDir, ['config', '--', 'user.email', 'developer@carmen.local']);
    ensureSafeGitignore(workspaceDir);
  } else {
    ensureSafeGitignore(workspaceDir);
  }
  if (remote) {
    try {
      const existingOrigin = await execConfinedGit(workspaceDir, ['remote', 'get-url', 'origin']);
      if (existingOrigin.stdout.trim() !== remote.repoUrl) {
        await execConfinedGit(workspaceDir, ['remote', 'set-url', 'origin', remote.repoUrl]);
      }
    } catch {
      await execConfinedGit(workspaceDir, ['remote', 'add', 'origin', remote.repoUrl]).catch(() => {});
    }
  }
  return workspaceDir;
}

export async function getProjectGitStatusAsync(projectId: string): Promise<ProjectGitStatus> {
  const workspaceDir = await ensureProjectGitRepoAsync(projectId);
  const remote = await getProjectGitRemoteAsync(projectId);

  let branch = 'main';
  try {
    const br = await execConfinedGit(workspaceDir, ['symbolic-ref', '--short', 'HEAD']);
    if (br.stdout.trim()) branch = br.stdout.trim();
  } catch {
    try {
      const rev = await execConfinedGit(workspaceDir, ['rev-parse', '--short', 'HEAD']);
      if (rev.stdout.trim()) branch = `detached@${rev.stdout.trim()}`;
    } catch {
      branch = 'main';
    }
  }

  const branches: string[] = [];
  try {
    const brList = await execConfinedGit(workspaceDir, ['branch', '--format=%(refname:short)']);
    for (const line of brList.stdout.split(/\r?\n/)) {
      const b = line.trim();
      if (b) branches.push(b);
    }
  } catch {
    // Empty repo with no commits yet
  }
  if (!branches.includes(branch) && !branch.startsWith('detached@')) {
    branches.unshift(branch);
  }

  const modified: string[] = [];
  const added: string[] = [];
  const deleted: string[] = [];
  const untracked: string[] = [];
  const conflicted: string[] = [];

  const statusOut = await execConfinedGit(workspaceDir, ['status', '--porcelain=v1', '-uall', '-z']);
  const statusParts = statusOut.stdout.split('\0');
  for (let i = 0; i < statusParts.length; i += 1) {
    const rawEntry = statusParts[i];
    if (!rawEntry || rawEntry.length < 4) continue;
    const xy = rawEntry.slice(0, 2);
    const filePath = rawEntry.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') {
      i += 1; // Consume NUL-delimited original path
    }
    if (!filePath || isSensitiveEnvFilename(filePath)) continue;
    if (xy === 'UU' || xy === 'AA' || xy === 'DD' || xy === 'AU' || xy === 'UA' || xy === 'DU' || xy === 'UD') {
      conflicted.push(filePath);
    } else if (xy === '??') {
      untracked.push(filePath);
    } else if (xy.includes('D')) {
      deleted.push(filePath);
    } else if (xy.includes('A')) {
      added.push(filePath);
    } else {
      modified.push(filePath);
    }
  }

  let commitsCount: number;
  try {
    const cnt = await execConfinedGit(workspaceDir, ['rev-list', '--count', 'HEAD']);
    commitsCount = Number(cnt.stdout.trim()) || 0;
  } catch {
    commitsCount = 0;
  }

  let ahead = 0;
  let behind = 0;
  if (commitsCount > 0 && remote) {
    try {
      const ab = await execConfinedGit(workspaceDir, ['rev-list', '--left-right', '--count', `origin/${branch}...HEAD`]);
      const parts = ab.stdout.trim().split(/\s+/);
      if (parts.length === 2) {
        behind = Number(parts[0]) || 0;
        ahead = Number(parts[1]) || 0;
      }
    } catch {
      // Upstream tracking branch not fetched yet
    }
  }

  const clean =
    modified.length === 0 &&
    added.length === 0 &&
    deleted.length === 0 &&
    untracked.length === 0 &&
    conflicted.length === 0;

  return {
    initialized: true,
    branch,
    branches,
    clean,
    modified,
    added,
    deleted,
    untracked,
    conflicted,
    ahead,
    behind,
    commitsCount,
    remote,
  };
}

export async function getProjectGitDiffAsync(projectId: string, targetPath?: string): Promise<{ diff: string; truncated: boolean }> {
  const workspaceDir = await ensureProjectGitRepoAsync(projectId);
  const pathArgs: string[] = [];
  if (targetPath) {
    const norm = normalizeProjectPath(targetPath);
    if (!norm) throw new Error('Path file diff tidak valid.');
    pathArgs.push('--', norm);
  }

  let hasHead: boolean;
  try {
    await execConfinedGit(workspaceDir, ['rev-parse', '--verify', 'HEAD']);
    hasHead = true;
  } catch {
    hasHead = false;
  }

  let diffText: string;
  if (hasHead) {
    const res = await execConfinedGit(workspaceDir, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', ...pathArgs]);
    diffText = res.stdout;
  } else {
    const status = await getProjectGitStatusAsync(projectId);
    const previewLines = status.untracked.slice(0, 50).map((f) => `+++ b/${f} (new untracked file)`);
    diffText = previewLines.join('\n');
  }

  const truncated = Buffer.byteLength(diffText, 'utf8') > MAX_GIT_DIFF_BYTES;
  return {
    diff: truncated ? `${diffText.slice(0, MAX_GIT_DIFF_BYTES)}\n\n... [diff truncated at 128KB]` : diffText,
    truncated,
  };
}

export interface GitChangeReviewSummary {
  branch: string;
  totalChangedFiles: number;
  changedFiles: {
    added: string[];
    modified: string[];
    untracked: string[];
    deleted: string[];
    conflicted: string[];
  };
  addedLines: number;
  deletedLines: number;
  mergeConflictFiles: string[];
  functionalSummary: string[];
  potentialRegressions: string[];
  securityImplications: string[];
  suggestedCommitMessage: string;
}

const CONFLICT_MARKER_RE = /^(?:<<<<<<<\s|=======\s*$|>>>>>>>\s)/m;
const DIFF_SECURITY_CHECKS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'Potensi secret/API key hardcoded pada baris baru', pattern: /(?:sk-(?:ant|proj|live)-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|BEGIN (?:RSA|EC|OPENSSH) PRIVATE KEY)/ },
  { label: 'Penggunaan eval() atau new Function() terdeteksi pada diff', pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/ },
  { label: 'Sink HTML raw (dangerouslySetInnerHTML / innerHTML =) perlu sanitasi XSS', pattern: /(?:dangerouslySetInnerHTML|\.innerHTML\s*=)/ },
  { label: 'Potensi interpolasi SQL langsung di dalam query', pattern: /\.(?:prepare|exec|query)\s*\(\s*`[^`]*\$\{/ },
  { label: 'Wildcard CORS (Access-Control-Allow-Origin: *) terdeteksi', pattern: /Access-Control-Allow-Origin['"\s:,]+\*/i },
];

/**
 * Generates a deterministic pre-commit engineering change review summary:
 * files changed, line delta, merge conflict markers, AST reverse-dependency regression hints,
 * diff security implications, and a conventional commit message suggestion.
 */
export async function reviewProjectGitChangesAsync(projectId: string): Promise<GitChangeReviewSummary> {
  const status = await getProjectGitStatusAsync(projectId);
  const { diff } = await getProjectGitDiffAsync(projectId);
  const allChanged = Array.from(
    new Set([...status.added, ...status.modified, ...status.untracked, ...status.deleted, ...status.conflicted])
  );

  let addedLines = 0;
  let deletedLines = 0;
  const addedContentLines: string[] = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      addedLines += 1;
      addedContentLines.push(line.slice(1));
    } else if (line.startsWith('-')) {
      deletedLines += 1;
    }
  }

  // Inspect project files from DB for merge conflict markers & AST dependency impact
  const projectRows = await asyncDb.all<{ path: string; content: string }>(
    'SELECT path, content FROM project_files WHERE project_id = ?',
    projectId
  );
  const fileMap = new Map(projectRows.map((r) => [r.path, r.content]));
  const mergeConflictSet = new Set<string>(status.conflicted);
  for (const f of allChanged) {
    const content = fileMap.get(f);
    if (content && CONFLICT_MARKER_RE.test(content)) {
      mergeConflictSet.add(f);
    }
  }
  const mergeConflictFiles = Array.from(mergeConflictSet);

  // Categorize functional areas touched
  const areaCounts = {
    frontend: 0,
    backend: 0,
    database: 0,
    tests: 0,
    config: 0,
    docs: 0,
  };
  for (const f of allChanged) {
    const lower = f.toLowerCase();
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(lower)) areaCounts.tests += 1;
    else if (lower.endsWith('.sql') || lower.includes('migration') || lower.includes('schema')) areaCounts.database += 1;
    else if (lower.endsWith('.md')) areaCounts.docs += 1;
    else if (/^(?:package\.json|tsconfig\.json|\.env|dockerfile|docker-compose|vite\.config|eslint)/i.test(lower)) areaCounts.config += 1;
    else if (lower.startsWith('server/') || lower === 'server.ts' || lower === 'server.js' || lower.startsWith('api/')) areaCounts.backend += 1;
    else areaCounts.frontend += 1;
  }

  const functionalSummary: string[] = [];
  if (areaCounts.backend > 0) functionalSummary.push(`Backend/API (${areaCounts.backend} file)`);
  if (areaCounts.frontend > 0) functionalSummary.push(`Frontend/UI (${areaCounts.frontend} file)`);
  if (areaCounts.database > 0) functionalSummary.push(`Database/Schema (${areaCounts.database} file)`);
  if (areaCounts.tests > 0) functionalSummary.push(`Tests (${areaCounts.tests} file)`);
  if (areaCounts.config > 0) functionalSummary.push(`Konfigurasi/Build (${areaCounts.config} file)`);
  if (areaCounts.docs > 0) functionalSummary.push(`Dokumentasi (${areaCounts.docs} file)`);
  if (functionalSummary.length === 0) functionalSummary.push('Tidak ada perubahan belum di-commit.');

  // Detect potential regressions via reverse import references across project files
  const potentialRegressions: string[] = [];
  const changedSet = new Set(allChanged);
  for (const changedPath of allChanged) {
    if (!/\.[cm]?[jt]sx?$/.test(changedPath) || /\.(?:test|spec)\./.test(changedPath)) continue;
    const stem = changedPath.replace(/\.[^.]+$/, '').split('/').pop() || '';
    if (stem.length < 3) continue;
    const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const importRe = new RegExp(`from\\s+['"][^'"]*/${escapedStem}(?:\\.[cm]?[jt]sx?)?['"]`);
    const importers: string[] = [];
    for (const [otherPath, otherContent] of fileMap.entries()) {
      if (otherPath === changedPath || changedSet.has(otherPath)) continue;
      if (importRe.test(otherContent)) {
        importers.push(otherPath);
      }
    }
    if (importers.length > 0) {
      potentialRegressions.push(
        `Perubahan pada ${changedPath} dipakai oleh ${importers.length} file lain (${importers.slice(0, 4).join(', ')}). Jalankan uji regresi.`
      );
    }
  }
  if (areaCounts.database > 0) {
    potentialRegressions.push('Perubahan skema/migrasi database terdeteksi — verifikasi kompatibilitas data eksisting & idempotensi migrasi.');
  }
  if (mergeConflictFiles.length > 0) {
    potentialRegressions.unshift(`Konflik merge aktif terdeteksi pada: ${mergeConflictFiles.join(', ')}. Selesaikan sebelum commit.`);
  }

  // Scan added lines & untracked files for security implications
  const securityImplications: string[] = [];
  const addedBlob = addedContentLines.join('\n');
  const untrackedBlob = status.untracked
    .map((u) => fileMap.get(u) || '')
    .join('\n');
  const combinedInspect = `${addedBlob}\n${untrackedBlob}`;
  for (const check of DIFF_SECURITY_CHECKS) {
    if (check.pattern.test(combinedInspect)) {
      securityImplications.push(check.label);
    }
  }

  const scopes: string[] = [];
  if (areaCounts.backend > 0) scopes.push('backend');
  if (areaCounts.frontend > 0) scopes.push('ui');
  if (areaCounts.database > 0) scopes.push('db');
  if (areaCounts.tests > 0) scopes.push('test');
  if (areaCounts.config > 0) scopes.push('config');
  if (areaCounts.docs > 0 && scopes.length === 0) scopes.push('docs');
  const scopePart = scopes.length > 0 ? `(${scopes.slice(0, 3).join(',')})` : '';
  const commitPrefix = areaCounts.tests > 0 && scopes.length === 1 ? 'test' : areaCounts.docs > 0 && scopes.length === 1 ? 'docs' : 'feat';
  const suggestedCommitMessage =
    allChanged.length === 0
      ? 'chore: no pending changes'
      : `${commitPrefix}${scopePart}: update ${allChanged.slice(0, 3).join(', ')}${allChanged.length > 3 ? ` (+${allChanged.length - 3} files)` : ''}`;

  return {
    branch: status.branch,
    totalChangedFiles: allChanged.length,
    changedFiles: {
      added: status.added,
      modified: status.modified,
      untracked: status.untracked,
      deleted: status.deleted,
      conflicted: status.conflicted,
    },
    addedLines,
    deletedLines,
    mergeConflictFiles,
    functionalSummary,
    potentialRegressions,
    securityImplications,
    suggestedCommitMessage,
  };
}

export async function getProjectGitLogAsync(projectId: string, limit = 30): Promise<GitCommitSummary[]> {
  const workspaceDir = await ensureProjectGitRepoAsync(projectId);
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  try {
    const res = await execConfinedGit(workspaceDir, [
      'log',
      `-n${safeLimit}`,
      '--pretty=format:%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e',
    ]);
    return res.stdout
      .split('\x1e')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const [hash, shortHash, author, date, message] = entry.split('\x1f');
        return {
          hash: hash || '',
          shortHash: shortHash || '',
          author: author || 'CARMEN Developer',
          date: date || '',
          message: message || '',
        };
      })
      .filter((c) => Boolean(c.hash));
  } catch {
    return [];
  }
}

export async function abortProjectGitMergeAsync(projectId: string): Promise<{
  aborted: boolean;
  syncedFiles: number;
  message: string;
}> {
  return await withProjectGitLock(projectId, async () => {
    const { workspaceDir } = getWorkspacePaths(projectId);
    const mergeHeadPath = path.join(workspaceDir, '.git', 'MERGE_HEAD');
    if (!fs.existsSync(mergeHeadPath)) {
      return {
        aborted: false,
        syncedFiles: 0,
        message: 'Tidak ada proses merge aktif untuk dibatalkan.',
      };
    }
    await execConfinedGit(workspaceDir, ['merge', '--abort']);
    const syncedFiles = await syncDiskWorkspaceBackToDbAsync(projectId, workspaceDir);
    return {
      aborted: true,
      syncedFiles,
      message: `Merge dibatalkan dan ${syncedFiles} file disinkronkan ulang.`,
    };
  });
}

export async function commitProjectChangesAsync(params: {
  projectId: string;
  message: string;
  authorName?: string;
  authorEmail?: string;
}): Promise<{ committed: boolean; commitHash: string | null; branch: string; summary: string }> {
  const { projectId, message, authorName, authorEmail } = params;
  const cleanMsg = Array.from(String(message || ''))
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
    .join('')
    .trim()
    .slice(0, 300);
  if (cleanMsg.length < 2) {
    throw new Error('Pesan commit wajib diisi minimal 2 karakter.');
  }

  return await withProjectGitLock(projectId, async () => {
    const workspaceDir = await ensureProjectGitRepoAsync(projectId);
    const currentStatus = await getProjectGitStatusAsync(projectId);
    const mergeHeadPath = path.join(workspaceDir, '.git', 'MERGE_HEAD');
    const mergeHeadStat = lstatIfPresent(mergeHeadPath);
    const hasMergeInProgress = Boolean(mergeHeadStat);

    if (currentStatus.conflicted.length > 0 || hasMergeInProgress) {
      if (!hasMergeInProgress || currentStatus.conflicted.length === 0) {
        // Check if any tracked/unmerged file still has conflict markers
        const conflictPreview = currentStatus.conflicted.slice(0, 5).join(', ') || 'MERGE_HEAD';
        if (currentStatus.conflicted.length > 0) {
          throw new Error(
            `Tidak dapat commit saat masih terdapat konflik merge yang belum diselesaikan (${conflictPreview}).`
          );
        }
      } else {
        // Verify whether all conflicted files have been explicitly resolved and saved in DB after MERGE_HEAD creation
        const dbRows = await asyncDb.all<{ path: string; content: string; updated_at: string }>(
          'SELECT path, content, updated_at FROM project_files WHERE project_id = ?',
          projectId
        );
        const dbMap = new Map(dbRows.map((r) => [r.path, r]));
        const unresolved: string[] = [];
        const resolvedToWrite: Array<{ relPath: string; content: string }> = [];
        const resolvedBase = fs.realpathSync(workspaceDir);

        for (const conflictPath of currentStatus.conflicted) {
          const norm = normalizeProjectPath(conflictPath);
          const dbRow = norm ? dbMap.get(norm) : undefined;
          if (!norm || !dbRow) {
            unresolved.push(conflictPath);
            continue;
          }
          const updatedMs = Date.parse(toIsoTimestamp(dbRow.updated_at));
          if (
            CONFLICT_MARKER_RE.test(dbRow.content) ||
            !Number.isFinite(updatedMs) ||
            updatedMs <= mergeHeadStat!.mtimeMs
          ) {
            unresolved.push(conflictPath);
            continue;
          }
          resolvedToWrite.push({ relPath: norm, content: dbRow.content });
        }

        if (unresolved.length > 0) {
          throw new Error(
            `Tidak dapat commit saat masih terdapat konflik merge yang belum diselesaikan (${unresolved.slice(0, 5).join(', ') || 'MERGE_HEAD'}).`
          );
        }

        // Write resolved files back into workspace and mark them resolved in Git index
        for (const item of resolvedToWrite) {
          const target = path.resolve(resolvedBase, item.relPath);
          if (target !== resolvedBase && !target.startsWith(`${resolvedBase}${path.sep}`)) {
            throw new Error(`Path resolusi konflik tidak valid: ${item.relPath}`);
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, item.content, 'utf8');
          await execConfinedGit(workspaceDir, ['add', '--', item.relPath]);
        }

        const remainingConflicts = await execConfinedGit(workspaceDir, ['diff', '--name-only', '--diff-filter=U', '-z']);
        const stillUnmerged = remainingConflicts.stdout.split('\0').filter(Boolean);
        if (stillUnmerged.length > 0) {
          throw new Error(
            `Tidak dapat commit saat masih terdapat konflik merge yang belum diselesaikan (${stillUnmerged.slice(0, 5).join(', ')}).`
          );
        }
      }
    }

    const stripCtl = (v: string) =>
      Array.from(v)
        .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
        .join('')
        .trim();
    const safeAuthorName = authorName ? stripCtl(authorName).slice(0, 80) : '';
    const safeAuthorEmail = authorEmail ? stripCtl(authorEmail).slice(0, 120) : '';
    if (safeAuthorName) {
      await execConfinedGit(workspaceDir, ['config', '--', 'user.name', safeAuthorName]);
    }
    if (safeAuthorEmail) {
      await execConfinedGit(workspaceDir, ['config', '--', 'user.email', safeAuthorEmail]);
    }

    // Stage workspace files while explicitly unstaging any sensitive secret files or symlinks (mode 120000)
    await execConfinedGit(workspaceDir, ['add', '-A']);
    const parseIndexEntries = (raw: string): Array<{ mode: string; filePath: string }> => {
      const out: Array<{ mode: string; filePath: string }> = [];
      for (const entry of raw.split('\0')) {
        if (!entry) continue;
        const tabIdx = entry.indexOf('\t');
        if (tabIdx === -1) continue;
        const mode = entry.slice(0, tabIdx).split(/\s+/)[0] || '';
        const filePath = entry.slice(tabIdx + 1);
        if (filePath) out.push({ mode, filePath });
      }
      return out;
    };

    const indexBefore = parseIndexEntries((await execConfinedGit(workspaceDir, ['ls-files', '--stage', '-z'])).stdout);
    for (const item of indexBefore) {
      if (isSensitiveEnvFilename(item.filePath) || item.mode === '120000') {
        await execConfinedGit(workspaceDir, ['rm', '--cached', '--ignore-unmatch', '--', item.filePath]);
      }
    }

    // Fail-closed re-verification: refuse to commit if any sensitive file or symlink remains in the index
    const indexAfter = parseIndexEntries((await execConfinedGit(workspaceDir, ['ls-files', '--stage', '-z'])).stdout);
    for (const item of indexAfter) {
      if (item.mode === '120000') {
        throw new Error(`Symlink "${item.filePath}" masih berada di staging index dan diblokir demi keamanan.`);
      }
      if (isSensitiveEnvFilename(item.filePath)) {
        throw new Error(`File sensitif "${item.filePath}" masih berada di staging index dan diblokir demi keamanan.`);
      }
    }

    const stagedAfter = await execConfinedGit(workspaceDir, ['diff', '--cached', '--name-only', '-z']);
    if (!hasMergeInProgress && !stagedAfter.stdout.split('\0').some(Boolean)) {
      const st = await getProjectGitStatusAsync(projectId);
      return {
        committed: false,
        commitHash: null,
        branch: st.branch,
        summary: 'Tidak ada perubahan baru untuk di-commit.',
      };
    }

    await execConfinedGit(workspaceDir, ['commit', '-m', cleanMsg]);
    const rev = await execConfinedGit(workspaceDir, ['rev-parse', 'HEAD']);
    const st = await getProjectGitStatusAsync(projectId);
    return {
      committed: true,
      commitHash: rev.stdout.trim(),
      branch: st.branch,
      summary: `Commit ${rev.stdout.trim().slice(0, 7)} berhasil dibuat pada branch ${st.branch}.`,
    };
  });
}

export async function createOrSwitchGitBranchAsync(params: {
  projectId: string;
  branchName: string;
  createNew?: boolean;
}): Promise<{ branch: string; syncedFiles: number }> {
  const cleanBranch = validateGitBranchName(params.branchName);
  if (!cleanBranch) {
    throw new Error('Nama branch tidak valid. Gunakan huruf, angka, titik, strip, garis bawah, atau garis miring.');
  }

  return await withProjectGitLock(params.projectId, async () => {
    const workspaceDir = await ensureProjectGitRepoAsync(params.projectId);
    const status = await getProjectGitStatusAsync(params.projectId);

    if (status.commitsCount === 0) {
      await execConfinedGit(workspaceDir, ['checkout', '-B', cleanBranch]);
      return { branch: cleanBranch, syncedFiles: 0 };
    }

    if (params.createNew) {
      await execConfinedGit(workspaceDir, ['checkout', '-b', cleanBranch]);
    } else {
      await execConfinedGit(workspaceDir, ['checkout', cleanBranch]);
    }

    const syncedFiles = await syncDiskWorkspaceBackToDbAsync(params.projectId, workspaceDir);
    return { branch: cleanBranch, syncedFiles };
  });
}

export async function rollbackProjectToCommitAsync(params: {
  projectId: string;
  commitHash: string;
}): Promise<{ commitHash: string; restoredFiles: number }> {
  const cleanHash = validateGitCommitHash(params.commitHash);
  if (!cleanHash) {
    throw new Error('Hash commit tidak valid.');
  }

  return await withProjectGitLock(params.projectId, async () => {
    const workspaceDir = await ensureProjectGitRepoAsync(params.projectId);
    // Verify commit exists
    await execConfinedGit(workspaceDir, ['cat-file', '-e', `${cleanHash}^{commit}`]);
    // Restore exact working tree of target commit (including removing files added after cleanHash)
    // while keeping branch HEAD intact so rollback is non-destructive and auditable.
    await execConfinedGit(workspaceDir, ['read-tree', '--reset', '-u', cleanHash]);
    await execConfinedGit(workspaceDir, ['reset', '--mixed', 'HEAD']);
    await execConfinedGit(workspaceDir, [
      'clean',
      '-fd',
      '--exclude=.env',
      '--exclude=.env.*',
      '--exclude=node_modules',
      '--exclude=data',
    ]).catch(() => {});
    const restoredFiles = await syncDiskWorkspaceBackToDbAsync(params.projectId, workspaceDir);
    return { commitHash: cleanHash, restoredFiles };
  });
}

export async function pullProjectFromGitHubAsync(params: {
  projectId: string;
  userId: string;
  branch?: string;
}): Promise<{
  ok: boolean;
  branch: string;
  conflictedFiles: string[];
  syncedFiles: number;
  message: string;
}> {
  return await withProjectGitLock(params.projectId, async () => {
    const remote = await getProjectGitRemoteAsync(params.projectId);
    if (!remote) {
      throw new Error('Proyek belum terhubung ke repositori GitHub.');
    }
    const token = await getDecryptedUserGitHubTokenAsync(params.userId);
    const workspaceDir = await ensureProjectGitRepoAsync(params.projectId);
    const status = await getProjectGitStatusAsync(params.projectId);
    let targetBranch: string;
    if (params.branch !== undefined && params.branch.trim() !== '') {
      const validated = validateGitBranchName(params.branch);
      if (!validated) {
        throw new Error(`Nama branch tidak valid: "${params.branch}".`);
      }
      targetBranch = validated;
    } else {
      targetBranch = validateGitBranchName(status.branch) || validateGitBranchName(remote.defaultBranch) || 'main';
    }

    try {
      await execConfinedGit(workspaceDir, ['pull', '--no-rebase', 'origin', targetBranch], {
        timeoutMs: GIT_NETWORK_TIMEOUT_MS,
        authToken: token,
      });
      const syncedFiles = await syncDiskWorkspaceBackToDbAsync(params.projectId, workspaceDir, token ? [token] : []);
      return {
        ok: true,
        branch: targetBranch,
        conflictedFiles: [],
        syncedFiles,
        message: `Berhasil pull dari origin/${targetBranch} (${syncedFiles} file tersinkronisasi).`,
      };
    } catch (err) {
      // Check for real merge conflicts
      let conflictedFiles: string[];
      try {
        const conf = await execConfinedGit(workspaceDir, ['diff', '--name-only', '--diff-filter=U', '-z']);
        conflictedFiles = conf.stdout.split('\0').filter(Boolean);
      } catch {
        conflictedFiles = [];
      }
      if (conflictedFiles.length > 0) {
        const syncedFiles = await syncDiskWorkspaceBackToDbAsync(params.projectId, workspaceDir, token ? [token] : []);
        return {
          ok: false,
          branch: targetBranch,
          conflictedFiles,
          syncedFiles,
          message: `Konflik merge terdeteksi pada ${conflictedFiles.length} file: ${conflictedFiles.join(', ')}. Selesaikan konflik di editor lalu commit, atau batalkan merge.`,
        };
      }
      throw err;
    }
  });
}

export async function pushProjectToGitHubAsync(params: {
  projectId: string;
  userId: string;
  branch?: string;
}): Promise<{ ok: boolean; branch: string; repoUrl: string; message: string }> {
  return await withProjectGitLock(params.projectId, async () => {
    const remote = await getProjectGitRemoteAsync(params.projectId);
    if (!remote) {
      throw new Error('Proyek belum terhubung ke repositori GitHub.');
    }
    const token = await getDecryptedUserGitHubTokenAsync(params.userId);
    if (!token) {
      throw new Error('Token GitHub belum terhubung. Simpan Personal Access Token GitHub terlebih dahulu.');
    }
    const workspaceDir = await ensureProjectGitRepoAsync(params.projectId);
    const status = await getProjectGitStatusAsync(params.projectId);
    if (status.commitsCount === 0) {
      throw new Error('Belum ada commit untuk di-push. Buat commit terlebih dahulu.');
    }
    let targetBranch: string;
    if (params.branch !== undefined && params.branch.trim() !== '') {
      const validated = validateGitBranchName(params.branch);
      if (!validated) {
        throw new Error(`Nama branch tidak valid: "${params.branch}".`);
      }
      targetBranch = validated;
    } else {
      if (status.branch.startsWith('detached@')) {
        throw new Error('HEAD sedang dalam kondisi detached. Pindah ke branch aktif terlebih dahulu sebelum push.');
      }
      const validated = validateGitBranchName(status.branch);
      if (!validated) {
        throw new Error(`Branch aktif tidak valid untuk push: "${status.branch}".`);
      }
      targetBranch = validated;
    }

    await execConfinedGit(workspaceDir, ['push', '-u', 'origin', targetBranch], {
      timeoutMs: GIT_NETWORK_TIMEOUT_MS,
      authToken: token,
    });

    return {
      ok: true,
      branch: targetBranch,
      repoUrl: remote.repoUrl,
      message: `Berhasil push branch "${targetBranch}" ke ${remote.owner}/${remote.repoName}.`,
    };
  });
}

export async function createGitHubPullRequestAsync(params: {
  projectId: string;
  userId: string;
  title: string;
  body?: string;
  head?: string;
  base?: string;
}): Promise<{ number: number; url: string; title: string; state: string }> {
  const remote = await getProjectGitRemoteAsync(params.projectId);
  if (!remote) {
    throw new Error('Proyek belum terhubung ke repositori GitHub.');
  }
  const token = await getDecryptedUserGitHubTokenAsync(params.userId);
  if (!token) {
    throw new Error('Token GitHub belum terhubung.');
  }

  const status = await getProjectGitStatusAsync(params.projectId);
  const head = validateGitBranchName(params.head || status.branch);
  const base = validateGitBranchName(params.base || remote.defaultBranch);
  const title = String(params.title || '').trim().slice(0, 180);
  if (!head || !base) throw new Error('Branch head atau base tidak valid.');
  if (head === base) throw new Error('Branch head dan base harus berbeda untuk membuat Pull Request.');
  if (title.length < 3) throw new Error('Judul Pull Request minimal 3 karakter.');

  const resp = await safeOutboundFetch(
    `https://api.github.com/repos/${remote.owner}/${remote.repoName}/pulls`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'CARMEN-App-Builder',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({
        title,
        body: String(params.body || '').slice(0, 8000),
        head,
        base,
      }),
    },
    { timeoutMs: 20_000, maxRedirects: 2 }
  );

  let data: {
    number?: number;
    html_url?: string;
    title?: string;
    state?: string;
    message?: string;
  } = {};
  try {
    const rawBody = await readResponseTextWithLimit(resp, 256 * 1024);
    data = JSON.parse(rawBody) as typeof data;
  } catch {
    data = {};
  }
  if (!resp.ok || !data.html_url) {
    throw new Error(
      scrubSecrets(
        `GitHub API gagal membuat Pull Request (HTTP ${resp.status}): ${data.message || 'Unknown error'}`,
        [token]
      )
    );
  }

  return {
    number: Number(data.number || 0),
    url: data.html_url,
    title: data.title || title,
    state: data.state || 'open',
  };
}

export class GitStorageQuotaError extends Error {
  code = 'STORAGE_QUOTA_EXCEEDED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'GitStorageQuotaError';
  }
}

const MAX_GITHUB_IMPORT_REPO_KB = 51_200; // 50 MB pre-clone guard

export async function importGitHubRepositoryAsync(params: {
  userId: string;
  repoUrl: string;
  branch?: string;
  projectName?: string;
  useUserToken?: boolean;
  checkStorageQuota?: (bytes: number) => Promise<{ ok: boolean; error?: string }>;
}): Promise<{
  projectId: string;
  name: string;
  fileCount: number;
  branch: string;
  scrubbedFiles: string[];
  warning: string | null;
}> {
  const parsed = parseGitHubRepoUrl(params.repoUrl);
  if (!parsed) {
    throw new Error('URL repositori GitHub tidak valid. Gunakan https://github.com/owner/repo atau owner/repo.');
  }
  const cleanBranch = params.branch ? validateGitBranchName(params.branch) : null;
  if (params.branch && !cleanBranch) {
    throw new Error('Nama branch tidak valid.');
  }

  const token = params.useUserToken !== false ? await getDecryptedUserGitHubTokenAsync(params.userId).catch(() => null) : null;

  // Pre-clone GitHub API size guard to prevent multi-GB repository disk/bandwidth exhaustion
  try {
    const metaHeaders: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'CARMEN-App-Builder',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) metaHeaders.Authorization = `Bearer ${token}`;
    const metaResp = await safeOutboundFetch(
      `https://api.github.com/repos/${parsed.owner}/${parsed.repoName}`,
      { method: 'GET', headers: metaHeaders },
      { timeoutMs: 10_000, maxRedirects: 2 }
    );
    if (metaResp.ok) {
      const metaRaw = await readResponseTextWithLimit(metaResp, 128 * 1024);
      const meta = JSON.parse(metaRaw) as { size?: unknown };
      if (typeof meta.size === 'number' && meta.size > MAX_GITHUB_IMPORT_REPO_KB) {
        throw new Error(
          `Ukuran repositori GitHub (${Math.round(meta.size / 1024)} MB) melebihi batas impor aman 50 MB.`
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('melebihi batas impor aman')) {
      throw err;
    }
    // Continue to git clone if GitHub metadata API is unreachable/rate-limited; blob filter still bounds download
  }

  const cloneRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-gh-import-'));
  const cloneDir = path.join(cloneRoot, 'repo');

  try {
    const cloneArgs = ['clone', '--depth', '1', '--single-branch', '--filter=blob:limit=524288'];
    if (cleanBranch) cloneArgs.push('--branch', cleanBranch);
    cloneArgs.push('--', parsed.normalizedUrl, cloneDir);

    await execConfinedGit(cloneRoot, cloneArgs, {
      timeoutMs: GIT_NETWORK_TIMEOUT_MS,
      authToken: token,
    });

    const detectedBranchRes = await execConfinedGit(cloneDir, ['symbolic-ref', '--short', 'HEAD']).catch(() => ({
      stdout: cleanBranch || 'main',
      stderr: '',
    }));
    const activeBranch = validateGitBranchName(detectedBranchRes.stdout.trim()) || cleanBranch || 'main';

    const realCloneRoot = fs.realpathSync(cloneDir);
    const files: Array<{ path: string; content: string }> = [];
    const scrubbedFiles: string[] = [];
    const secretsToScrub = getAuthSecretsToScrub(token);
    let totalBytes = 0;

    const walk = (dir: string, prefix: string, depth: number) => {
      if (depth > MAX_WALK_DEPTH) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') continue;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (lstat.isSymbolicLink()) continue;
        let realFull: string;
        try {
          realFull = fs.realpathSync(full);
        } catch {
          continue;
        }
        if (realFull !== realCloneRoot && !realFull.startsWith(`${realCloneRoot}${path.sep}`)) continue;

        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (lstat.isDirectory()) {
          walk(realFull, rel, depth + 1);
        } else if (lstat.isFile()) {
          const norm = normalizeProjectPath(rel);
          if (!norm || isSensitiveEnvFilename(norm) || !isTextFilePath(norm)) continue;
          if (files.length >= MAX_IMPORT_FILES) continue;
          if (lstat.size > MAX_IMPORT_FILE_BYTES || totalBytes + lstat.size > MAX_IMPORT_TOTAL_BYTES) continue;
          const rawBuf = fs.readFileSync(realFull);
          if (rawBuf.includes(0)) continue;
          const rawText = rawBuf.toString('utf8');
          const cleanText = scrubSecrets(rawText, secretsToScrub);
          const cleanBytes = Buffer.byteLength(cleanText, 'utf8');
          if (totalBytes + cleanBytes > MAX_IMPORT_TOTAL_BYTES) continue;
          if (cleanText !== rawText) scrubbedFiles.push(norm);
          totalBytes += cleanBytes;
          files.push({ path: norm, content: cleanText });
        }
      }
    };
    walk(realCloneRoot, '', 0);

    if (files.length === 0) {
      throw new Error('Repositori GitHub tidak memiliki file kode teks yang valid untuk diimpor.');
    }

    if (params.checkStorageQuota) {
      const quota = await params.checkStorageQuota(totalBytes);
      if (!quota.ok) {
        throw new GitStorageQuotaError(quota.error || 'Kuota penyimpanan proyek pengguna tercapai.');
      }
    }

    const projectId = `prj_${crypto.randomUUID().slice(0, 10)}`;
    const projectName = (params.projectName?.trim() || parsed.repoName).slice(0, 80);
    const hasPkg = files.some((f) => f.path === 'package.json');
    const stack = hasPkg ? 'react-vite-ts' : 'html-css-js';

    await asyncDb.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json, locked_paths_json)
         VALUES (?, ?, ?, 'web', ?, '', '{}', '[]')`,
        projectId,
        params.userId,
        projectName,
        stack
      );
      for (const file of files) {
        await tx.run(
          `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
          crypto.randomUUID(),
          projectId,
          file.path,
          file.content,
          sha256(file.content)
        );
      }
      await tx.run(
        `INSERT INTO project_git_remotes (project_id, repo_url, owner, repo_name, default_branch)
         VALUES (?, ?, ?, ?, ?)`,
        projectId,
        parsed.normalizedUrl,
        parsed.owner,
        parsed.repoName,
        activeBranch
      );
    });

    // Sync to workspace and create initial git repo linked to origin without token embedded
    const { workspaceDir } = getWorkspacePaths(projectId);
    await ensureProjectGitRepoAsync(projectId);
    if (fs.existsSync(workspaceDir)) {
      await commitProjectChangesAsync({
        projectId,
        message: `Import from GitHub ${parsed.owner}/${parsed.repoName}@${activeBranch}`,
      }).catch(() => {});
    }

    return {
      projectId,
      name: projectName,
      fileCount: files.length,
      branch: activeBranch,
      scrubbedFiles,
      warning:
        scrubbedFiles.length > 0
          ? `Terdeteksi pola secret pada ${scrubbedFiles.length} file (${scrubbedFiles.slice(0, 5).join(', ')}); nilai sensitif telah disensor otomatis.`
          : null,
    };
  } finally {
    fs.rmSync(cloneRoot, { recursive: true, force: true });
  }
}
