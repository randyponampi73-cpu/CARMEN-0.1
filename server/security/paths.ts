import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_SANDBOX_BINARIES = new Set([
  'npm',
  'npx',
  'bun',
  'node',
  'ls',
  'pwd',
  'sqlite',
  'db:sync',
  'git',
  'tsc',
]);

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
  /[;`|<>]|&&|\|\||\$\(/,
  /^node\s+(?:.*\s)?(?:-(?:e|p|r)\b|--(?:eval|print|require|import|loader|experimental-loader|inspect|env-file)\b)/i,
];

/**
 * Sandbox command validator (PRD 8.9): enforces binary allowlist, filters destructive commands,
 * shell injection operators, and attempts to escape project directory.
 */
export function validateSandboxCommand(cmd: string): { allowed: boolean; reason?: string } {
  const trimmed = cmd.trim();
  if (!trimmed) return { allowed: false, reason: 'Perintah kosong.' };
  if (trimmed.length > 500) return { allowed: false, reason: 'Perintah melebihi batas panjang.' };
  if (/[\r\n\0]/.test(trimmed)) {
    return { allowed: false, reason: 'Karakter kontrol atau baris baru tidak diizinkan pada perintah.' };
  }
  for (const pattern of COMMAND_DENYLIST) {
    if (pattern.test(trimmed)) {
      return {
        allowed: false,
        reason: 'Perintah diblokir oleh kebijakan keamanan sandbox CARMEN.',
      };
    }
  }
  const firstToken = trimmed.split(/\s+/)[0] || '';
  if (!ALLOWED_SANDBOX_BINARIES.has(firstToken)) {
    return {
      allowed: false,
      reason: `Perintah "${firstToken}" tidak termasuk dalam daftar binari sandbox yang diizinkan.`,
    };
  }
  return { allowed: true };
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
