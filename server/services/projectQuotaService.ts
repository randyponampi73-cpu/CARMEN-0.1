import { formatByteLimitLabel } from '../agent/orchestrator';
import { asyncDb } from '../db';
import { projectRuntime } from '../runtime/sandbox';
import { normalizeProjectPath } from '../security';

export function parseActivityTimeMs(ts: string): number {
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function getMaxProjectsPerUser(): number {
  const raw = Number(process.env.CARMEN_MAX_PROJECTS_PER_USER);
  return Number.isFinite(raw) && raw >= 1 && raw <= 1000 ? Math.floor(raw) : 50;
}

export function getMaxUserStorageBytes(): number {
  const raw = Number(process.env.CARMEN_MAX_USER_STORAGE_BYTES);
  return Number.isFinite(raw) && raw >= 1024 && raw <= 10 * 1024 * 1024 * 1024
    ? Math.floor(raw)
    : 256 * 1024 * 1024;
}

const userStorageLocks = new Map<string, Promise<void>>();

/**
 * Serializes quota-checked storage writes per user to eliminate TOCTOU race conditions
 * where concurrent project creations, imports, duplications, or file writes bypass limits.
 */
export async function withUserStorageLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = userStorageLocks.get(userId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => next, () => next);
  userStorageLocks.set(userId, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (userStorageLocks.get(userId) === tail) {
      userStorageLocks.delete(userId);
    }
  }
}

export async function checkUserProjectCountQuota(userId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const limit = getMaxProjectsPerUser();
  const row = await asyncDb.get<{ c: number | string }>(
    'SELECT COUNT(*) as c FROM projects WHERE user_id = ?',
    userId
  );
  if (Number(row?.c ?? 0) >= limit) {
    return {
      ok: false,
      error: `Batas maksimal ${limit} proyek per akun tercapai. Hapus proyek yang tidak dipakai sebelum membuat proyek baru.`,
    };
  }
  return { ok: true };
}

export async function checkUserStorageQuota(
  userId: string,
  additionalBytes: number
): Promise<{ ok: true } | { ok: false; error: string }> {
  const limit = getMaxUserStorageBytes();
  const projects = await asyncDb.all<{ id: string }>(
    'SELECT id FROM projects WHERE user_id = ?',
    userId
  );
  const fileRows = await asyncDb.all<{ project_id: string; path: string; byte_len: number | string | null }>(
    `SELECT pf.project_id, pf.path, OCTET_LENGTH(pf.content) as byte_len
     FROM project_files pf
     INNER JOIN projects p ON p.id = pf.project_id
     WHERE p.user_id = ?`,
    userId
  );

  let dbBytes = 0;
  const knownTextPathsByProject = new Map<string, Set<string>>();
  for (const row of fileRows) {
    dbBytes += Number(row.byte_len ?? 0);
    let set = knownTextPathsByProject.get(row.project_id);
    if (!set) {
      set = new Set<string>();
      knownTextPathsByProject.set(row.project_id, set);
    }
    const norm = normalizeProjectPath(row.path);
    if (norm) set.add(norm);
  }

  let binaryAssetBytes = 0;
  for (const proj of projects) {
    binaryAssetBytes += projectRuntime.measureBinaryAssetBytes(
      proj.id,
      knownTextPathsByProject.get(proj.id)
    );
  }

  const currentBytes = dbBytes + binaryAssetBytes;
  if (currentBytes + Math.max(0, additionalBytes) > limit) {
    return {
      ok: false,
      error: `Kuota penyimpanan akun (${formatByteLimitLabel(limit)}) terlampaui. Hapus file atau proyek lama untuk mengosongkan ruang.`,
    };
  }
  return { ok: true };
}

export const ZIP_KNOWN_ROOT_SEGMENTS = new Set([
  'src',
  'public',
  'server',
  'api',
  'app',
  'pages',
  'components',
  'lib',
  'utils',
  'assets',
  'styles',
  'scripts',
  'prisma',
  'migrations',
  'db',
  'client',
  'shared',
  'tests',
  'test',
  '__tests__',
  'dist',
  'build',
  'docs',
]);

export function isZipSystemJunkPath(rawPath: string): boolean {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  if (segments.some((s) => s.toLowerCase() === '__macosx')) return true;
  const base = (segments[segments.length - 1] || '').toLowerCase();
  return base === '.ds_store' || base === 'thumbs.db';
}
