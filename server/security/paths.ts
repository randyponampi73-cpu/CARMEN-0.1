import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_SANDBOX_BINARIES = new Set([
  'npm',
  'npx',
  'bun',
  'node',
  'ls',
  'cat',
  'pwd',
  'sqlite',
  'db:sync',
  'git',
]);

const MAX_CHAIN_SEGMENTS = 5;

const SHELL_OPERATOR_DENY_PATTERN = /[;`|<>]|\|\||\$\(/;

export const SANDBOX_SHELL_OPERATOR_BLOCKED_REASON =
  'Perintah diblokir oleh kebijakan keamanan sandbox CARMEN: operator gabungan/shell seperti ";", "||", "|", redirection ("<", ">"), atau subshell tidak diizinkan pada mode sandbox normal (rantai "&&" hanya diizinkan hingga 5 segmen jika setiap segmen memakai binari yang diizinkan tanpa operator terlarang). Jalankan satu perintah per panggilan, contoh: panggil run_command("ls -la") lalu run_command("cat package.json").';

export const SANDBOX_AND_CHAIN_BLOCKED_REASON =
  'Perintah diblokir oleh kebijakan keamanan sandbox CARMEN: penggunaan "&" tunggal atau rantai "&&" yang tidak valid (segmen kosong, tanda kutip tidak seimbang, atau melebihi 5 segmen) tidak diizinkan pada mode sandbox normal. Rantai "&&" hanya diizinkan hingga 5 segmen jika seluruh segmen valid dan memakai binari yang diizinkan. Jalankan satu perintah per panggilan, contoh: panggil run_command("ls -la") lalu run_command("npm test").';

const COMMAND_DENYLIST: RegExp[] = [
  /\brm\s+-[a-z]*r[a-z]*f?\s+\//i,
  /\bsudo\b/i,
  /\bsu\s+-/i,
  /\bchmod\s+777\b/i,
  /\bchown\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bshutdown\b|\breboot\b|\bhalt\b/i,
  /\b(xmrig|minerd|cpuminer|cgminer|ethminer)\b/i,
  /\b(curl|wget)\b.*\|\s*(sh|bash|zsh)\b/i,
  /\/etc\/|\/proc\/|\/sys\/|\/app\/|\/var\/run\/|docker\.sock|carmen\.db/i,
  /(?:^|[\s/'"])\.env(?!\.example\b)(?:\.[a-z0-9_-]+)?(?=$|[\s'"])/i,
  /\.\.\//,
  SHELL_OPERATOR_DENY_PATTERN,
  /^node\s+(?:.*\s)?(?:-(?:e|p|r)\b|--(?:eval|print|require|import|loader|experimental-loader|inspect|env-file)\b)/i,
];

/**
 * Splits a command string strictly on unquoted `&&` operators (outside single/double quotes).
 * Returns null if quotes are unbalanced, any segment is empty, or segment count exceeds MAX_CHAIN_SEGMENTS.
 * Never invokes a shell — callers must validate and execute each segment independently.
 */
export function splitSafeAndChain(cmd: string): string[] | null {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      const seg = current.trim();
      if (!seg) return null;
      segments.push(seg);
      current = '';
      i += 1;
      continue;
    }
    if (ch === '&') {
      // Single background `&` operator is not allowed
      return null;
    }
    current += ch;
  }
  if (quote) return null;
  const tail = current.trim();
  if (!tail) return null;
  segments.push(tail);
  if (segments.length > MAX_CHAIN_SEGMENTS) return null;
  return segments;
}

function tokenizeSafeSegment(segment: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote) return null;
  if (inToken) tokens.push(current);
  return tokens;
}

function validateSingleSegment(segment: string): { allowed: boolean; reason?: string } {
  for (const pattern of COMMAND_DENYLIST) {
    if (pattern.test(segment)) {
      return {
        allowed: false,
        reason:
          pattern === SHELL_OPERATOR_DENY_PATTERN
            ? SANDBOX_SHELL_OPERATOR_BLOCKED_REASON
            : 'Perintah diblokir oleh kebijakan keamanan sandbox CARMEN.',
      };
    }
  }
  const parts = tokenizeSafeSegment(segment);
  if (!parts || parts.length === 0) {
    return {
      allowed: false,
      reason: 'Sintaks tanda kutip atau argumen perintah tidak valid.',
    };
  }
  const firstToken = parts[0] || '';
  if (!ALLOWED_SANDBOX_BINARIES.has(firstToken)) {
    return {
      allowed: false,
      reason: `Perintah "${firstToken}" tidak termasuk dalam daftar binari sandbox yang diizinkan.`,
    };
  }
  if (firstToken === 'cat') {
    const args = parts.slice(1);
    if (args.length === 0) {
      return { allowed: false, reason: 'Perintah cat memerlukan minimal satu path file proyek.' };
    }
    for (const arg of args) {
      if (
        !arg ||
        arg.startsWith('-') ||
        arg.startsWith('/') ||
        arg.startsWith('~') ||
        arg.includes('..') ||
        isSensitiveHostResourcePath(arg)
      ) {
        return {
          allowed: false,
          reason: 'Argumen path pada cat ditolak oleh kebijakan keamanan sandbox.',
        };
      }
    }
  }
  if (firstToken === 'ls') {
    for (const arg of parts.slice(1)) {
      if (arg.startsWith('-')) {
        if (!/^-[la]+$/i.test(arg)) {
          return {
            allowed: false,
            reason: `Flag ls "${arg}" tidak didukung pada sandbox (gunakan -l, -a, atau -la).`,
          };
        }
        continue;
      }
      if (
        !arg ||
        arg.startsWith('/') ||
        arg.startsWith('~') ||
        arg.includes('..') ||
        isSensitiveHostResourcePath(arg)
      ) {
        return {
          allowed: false,
          reason: 'Argumen path pada ls ditolak oleh kebijakan keamanan sandbox.',
        };
      }
    }
  }
  return { allowed: true };
}

/**
 * Sandbox command validator (PRD 8.9): enforces binary allowlist, filters destructive commands,
 * shell injection operators, and attempts to escape project directory.
 * Permits safe `&&` chaining only when EVERY segment passes allowlist and denylist checks.
 */
export function validateSandboxCommand(cmd: string): { allowed: boolean; reason?: string } {
  const trimmed = cmd.trim();
  if (!trimmed) return { allowed: false, reason: 'Perintah kosong.' };
  if (trimmed.length > 500) return { allowed: false, reason: 'Perintah melebihi batas panjang.' };
  if (/[\r\n\0]/.test(trimmed)) {
    return { allowed: false, reason: 'Karakter kontrol atau baris baru tidak diizinkan pada perintah.' };
  }
  if (trimmed.includes('&')) {
    const segments = splitSafeAndChain(trimmed);
    if (!segments) {
      return {
        allowed: false,
        reason: SANDBOX_AND_CHAIN_BLOCKED_REASON,
      };
    }
    for (const seg of segments) {
      const check = validateSingleSegment(seg);
      if (!check.allowed) return check;
    }
    return { allowed: true };
  }
  return validateSingleSegment(trimmed);
}

const BIDI_OVERRIDE_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;

function hasControlOrBidiChars(value: string): boolean {
  if (BIDI_OVERRIDE_RE.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function normalizeProjectPath(filePath: string): string | null {
  if (typeof filePath !== 'string' || hasControlOrBidiChars(filePath)) {
    return null;
  }
  const cleaned = filePath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned || cleaned.startsWith('~') || hasControlOrBidiChars(cleaned)) {
    return null;
  }
  const segments = cleaned.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) {
    return null;
  }
  return segments.join('/');
}

/**
 * Checks whether a path references host-sensitive secrets, container sockets, system virtual filesystems,
 * or core platform database files that tenants must never access.
 */
export function isSensitiveHostResourcePath(candidatePath: string): boolean {
  const raw = String(candidatePath || '').trim().replace(/\\/g, '/');
  if (!raw || raw.includes('\0')) return true;
  const lower = raw.toLowerCase();
  const base = path.posix.basename(lower);

  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example')) {
    return true;
  }
  if (
    lower.includes('docker.sock') ||
    lower.startsWith('/var/run') ||
    lower.includes('/var/run/') ||
    lower.startsWith('/proc/') ||
    lower === '/proc' ||
    lower.startsWith('/sys/') ||
    lower === '/sys' ||
    lower.startsWith('/etc/') ||
    lower === '/etc' ||
    lower.includes('/etc/shadow') ||
    lower.includes('/etc/passwd') ||
    lower.includes('carmen.db') ||
    ((lower.startsWith('/app/data') || lower.includes('/app/data/')) && !lower.includes('/app/data/sandboxes/'))
  ) {
    return true;
  }
  const rawConfiguredDb = (process.env.CARMEN_DB_PATH || '').trim();
  if (rawConfiguredDb) {
    const configuredDb = path.resolve(rawConfiguredDb).replace(/\\/g, '/').toLowerCase();
    const dbDir = path.posix.dirname(configuredDb);
    const sandboxPrefix = `${dbDir}/sandboxes/`;
    if (lower === configuredDb || (lower.startsWith(`${dbDir}/`) && !lower.startsWith(sandboxPrefix))) {
      return true;
    }
  }
  return false;
}

/**
 * Enforces strict multi-tenant workspace path isolation:
 * - Rejects null bytes, host sensitive paths (.env, docker.sock, /etc, /proc, /sys, carmen.db)
 * - Resolves symlinks along existing prefixes to prevent symlink escapes into host or cross-tenant dirs
 * - Ensures resolved target stays strictly inside `workspaceDir` (and never enters sibling tenant dirs)
 */
export function validateTenantWorkspacePath(
  workspaceDir: string,
  candidatePath: string,
  sandboxesRoot?: string
): { valid: boolean; resolvedPath?: string; reason?: string } {
  if (!candidatePath || typeof candidatePath !== 'string' || hasControlOrBidiChars(candidatePath)) {
    return { valid: false, reason: 'Path tidak valid.' };
  }
  if (isSensitiveHostResourcePath(candidatePath)) {
    return {
      valid: false,
      reason: 'Akses ke file sensitif host (.env, docker.sock, /etc, /proc, /sys, carmen.db) ditolak.',
    };
  }

  let realWorkspace: string;
  try {
    realWorkspace = fs.realpathSync(workspaceDir);
  } catch {
    realWorkspace = path.resolve(workspaceDir);
  }

  const rawTrimmed = candidatePath.trim();
  const normalizedTarget = path.isAbsolute(rawTrimmed)
    ? path.resolve(rawTrimmed)
    : path.resolve(realWorkspace, rawTrimmed);

  if (normalizedTarget !== realWorkspace && !normalizedTarget.startsWith(realWorkspace + path.sep)) {
    return {
      valid: false,
      reason: 'Path keluar dari direktori workspace tenant dan ditolak.',
    };
  }

  if (sandboxesRoot) {
    let realSandboxesRoot: string;
    try {
      realSandboxesRoot = fs.realpathSync(sandboxesRoot);
    } catch {
      realSandboxesRoot = path.resolve(sandboxesRoot);
    }
    const workspaceInRoot =
      realWorkspace === realSandboxesRoot || realWorkspace.startsWith(realSandboxesRoot + path.sep);
    if (!workspaceInRoot) {
      return {
        valid: false,
        reason: 'Direktori workspace berada di luar batas root sandbox tenant dan ditolak.',
      };
    }
  }

  // Walk existing path segments from workspaceDir downward to block symlinks pointing outside workspaceDir
  const rel = path.relative(realWorkspace, normalizedTarget);
  if (rel && (rel.startsWith('..') || path.isAbsolute(rel))) {
    return { valid: false, reason: 'Path traversal lintas direktori ditolak.' };
  }

  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let probe = realWorkspace;
  let canonicalPath = realWorkspace;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    probe = path.join(probe, part);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(probe);
    } catch {
      // Remaining segments do not yet exist on disk; join them onto canonical existing prefix
      canonicalPath = path.resolve(canonicalPath, ...parts.slice(i));
      if (
        (canonicalPath !== realWorkspace && !canonicalPath.startsWith(realWorkspace + path.sep)) ||
        isSensitiveHostResourcePath(canonicalPath)
      ) {
        return { valid: false, reason: 'Path keluar dari direktori workspace tenant dan ditolak.' };
      }
      return { valid: true, resolvedPath: canonicalPath };
    }
    if (lstat.isSymbolicLink()) {
      let realLink: string;
      try {
        realLink = fs.realpathSync(probe);
      } catch {
        // Dangling or cyclic symlink: fail closed so subsequent writes cannot create files outside workspace
        return {
          valid: false,
          reason: 'Symlink tidak valid atau dangling di dalam workspace tenant diblokir.',
        };
      }
      if (
        (realLink !== realWorkspace && !realLink.startsWith(realWorkspace + path.sep)) ||
        isSensitiveHostResourcePath(realLink)
      ) {
        return {
          valid: false,
          reason: 'Symlink mengarah ke luar workspace tenant dan diblokir.',
        };
      }
      probe = realLink;
      canonicalPath = realLink;
    } else {
      canonicalPath = probe;
    }
  }

  return { valid: true, resolvedPath: canonicalPath };
}
