import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LazyPostgresAsyncDbClient, PostgresAsyncDbClient, type AsyncDbClient } from './db/client';
import { getDatabaseDriverStatus, parsePostgresConfig, type CarmenDbDriver } from './db/postgres';
import { bootstrapPostgresDatabase } from './db/postgresMigrations';
import { createRepositories } from './db/repositories';
import { hashPassword, sha256 } from './security';
import { PROJECT_TEMPLATES } from './templates/projectTemplates';

const DEFAULT_DATA_DIR = path.resolve(process.cwd(), 'data');
export const DATA_DIR = process.env.CARMEN_DATA_DIR?.trim()
  ? path.resolve(process.env.CARMEN_DATA_DIR.trim())
  : process.env.CARMEN_DB_PATH?.trim()
    ? path.dirname(path.resolve(process.env.CARMEN_DB_PATH.trim()))
    : DEFAULT_DATA_DIR;
export const SANDBOX_DIR = process.env.CARMEN_SANDBOX_ROOT?.trim()
  ? path.resolve(process.env.CARMEN_SANDBOX_ROOT.trim())
  : path.join(DATA_DIR, 'sandboxes');
export const ARTIFACT_DIR = process.env.ARTIFACT_DIR?.trim()
  ? path.resolve(process.env.ARTIFACT_DIR.trim())
  : path.join(DATA_DIR, 'artifacts');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SANDBOX_DIR, { recursive: true });
fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

export const ACTIVE_DB_DRIVER: CarmenDbDriver = 'postgres';

export const asyncDb: AsyncDbClient = new LazyPostgresAsyncDbClient(() => process.env);

export const repositories = createRepositories(asyncDb);

export function getDatabaseCapabilities() {
  return getDatabaseDriverStatus(process.env);
}

export async function cleanupExpiredSessionsAsync(): Promise<number> {
  const nowIso = new Date().toISOString();
  const res = await asyncDb.run('DELETE FROM sessions WHERE expires_at < ?', nowIso);
  await asyncDb.run('DELETE FROM magic_link_tokens WHERE expires_at < ?', nowIso);
  return res.changes;
}

let dbInitPromise: Promise<void> | null = null;
let dbInitUrl: string | null = null;

export async function initDatabaseAsync(): Promise<void> {
  const currentUrl = (process.env.DATABASE_URL || '').trim();
  if (dbInitPromise && dbInitUrl === currentUrl) {
    return await dbInitPromise;
  }
  dbInitUrl = currentUrl;
  dbInitPromise = (async () => {
    const pgCfg = parsePostgresConfig(process.env);
    if (!pgCfg) {
      throw new Error(
        'PostgreSQL adalah satu-satunya database resmi CARMEN, tetapi DATABASE_URL belum dikonfigurasi. ' +
          'Atur DATABASE_URL=postgresql://user:pass@host:5432/carmen sebelum menjalankan server.'
      );
    }
    if (pgCfg.directConnectionString) {
      const directClient = new PostgresAsyncDbClient(pgCfg, { useDirectUrl: true });
      try {
        await bootstrapPostgresDatabase(directClient);
      } finally {
        await directClient.close().catch(() => {});
      }
    } else {
      await bootstrapPostgresDatabase(asyncDb);
    }
    await cleanupExpiredSessionsAsync();
    await seedDemoWorkspaceAsync();
  })().catch((err) => {
    dbInitPromise = null;
    dbInitUrl = null;
    throw err;
  });
  return await dbInitPromise;
}

export async function closeDatabaseAsync(): Promise<void> {
  dbInitPromise = null;
  dbInitUrl = null;
  await asyncDb.close();
}

function buildDemoSeedData() {
  const userId = 'usr_demo_carmen';
  const demoPassword =
    process.env.CARMEN_DEMO_PASSWORD && process.env.CARMEN_DEMO_PASSWORD.trim().length >= 6
      ? process.env.CARMEN_DEMO_PASSWORD.trim()
      : crypto.randomBytes(24).toString('hex');
  return { userId, passwordHash: hashPassword(demoPassword) };
}

export async function seedDemoWorkspaceAsync(): Promise<void> {
  const existing = await asyncDb.get<{ id: string }>('SELECT id FROM users WHERE email = ?', 'dev@carmen.app');
  if (existing) {
    ensureServerGeminiKey(existing.id);
    return;
  }

  const { userId, passwordHash } = buildDemoSeedData();

  await asyncDb.transaction(async (tx) => {
    const inside = await tx.get<{ id: string }>('SELECT id FROM users WHERE email = ?', 'dev@carmen.app');
    if (inside) return;

    const ins = await tx.run(
      `INSERT INTO users (id, email, email_canonical, password_hash, name, locale, theme) VALUES (?, ?, ?, ?, ?, 'id', 'dark') ON CONFLICT DO NOTHING`,
      userId,
      'dev@carmen.app',
      'dev@carmen.app',
      passwordHash,
      'Raka Pratama'
    );
    if (ins.changes === 0) return;

    ensureServerGeminiKey(userId);

    for (const tpl of PROJECT_TEMPLATES.slice(0, 1)) {
      const projectId = 'prj_todo_sqlite';
      await tx.run(
        `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        projectId,
        userId,
        tpl.name,
        tpl.type,
        tpl.stack,
        tpl.defaultRules,
        '{}'
      );

      const snapshot: Record<string, string> = {};
      for (const [filePath, content] of Object.entries(tpl.files)) {
        await tx.run(
          `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
          crypto.randomUUID(),
          projectId,
          filePath,
          content,
          sha256(content)
        );
        snapshot[filePath] = content;
      }

      const versionId = `ver_${projectId}_1`;
      const msgId = `msg_${projectId}_1`;

      await tx.run(
        `INSERT INTO project_versions (id, project_id, message_id, label, snapshot_json) VALUES (?, ?, ?, ?, ?)`,
        versionId,
        projectId,
        msgId,
        'Versi 1 — Inisialisasi proyek',
        JSON.stringify(snapshot)
      );

      const userPrompt = 'Buat aplikasi todo dengan database proyek dan filter prioritas.';

      await tx.run(
        `INSERT INTO messages (id, project_id, role, content, mode) VALUES (?, ?, 'user', ?, 'build')`,
        `msg_${projectId}_0`,
        projectId,
        userPrompt
      );

      const toolEvents = Object.keys(tpl.files).map((filePath, idx) => ({
        id: `act_${idx}`,
        tool: 'write_file',
        target: filePath,
        status: 'success',
        detail: `${tpl.files[filePath].length} karakter ditulis`,
      }));

      await tx.run(
        `INSERT INTO messages (id, project_id, role, content, mode, plan, tool_events_json, provider, model, tokens_in, tokens_out, version_id)
         VALUES (?, ?, 'assistant', ?, 'build', ?, ?, ?, ?, ?, ?, ?)`,
        msgId,
        projectId,
        'Proyek aplikasi Todo fullstack telah dibuat lengkap dengan frontend, API CRUD, dan skema tabel `todos`. Preview dan tab Database siap digunakan.',
        '1. Siapkan skema tabel todos\n2. Bangun antarmuka daftar tugas dengan filter prioritas\n3. Hubungkan operasi tambah, ubah status, dan hapus ke API',
        JSON.stringify(toolEvents),
        'gemini',
        'gemini-4-hydrogen',
        420,
        980,
        versionId
      );
    }
  });
}

export function isSharedGeminiEnabled(): boolean {
  const envKey = (process.env.GEMINI_API_KEY || '').trim();
  return Boolean(envKey && envKey !== 'MY_GEMINI_API_KEY');
}

export function ensureServerGeminiKey(_userId: string): void {
  // Platform .env keys (GEMINI_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, GROQ_API_KEY, COARENA_API_KEY)
  // are resolved dynamically by server/providers/index.ts with user BYOK keys always taking priority.
}
