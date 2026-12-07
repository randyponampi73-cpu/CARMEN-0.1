import crypto from 'node:crypto';
import type { ToolActionEvent } from '../../src/types';
import { asyncDb, db, runInTransaction } from '../db';
import { parseJsonColumn } from '../db/dialect';
import { sha256 } from '../security';
import { MAX_PROJECT_VERSIONS, MAX_TOOL_EVENT_DETAIL_CHARS } from './orchestratorPolicy';
import { captureWorkspaceSnapshotMap, captureWorkspaceSnapshotMapAsync } from './sessionState';

export const SNAPSHOT_BLOB_MANIFEST_KEY = '__blobManifestV1';

interface SnapshotBlobManifest {
  [SNAPSHOT_BLOB_MANIFEST_KEY]: true;
  files: Record<string, string>;
}

function isSnapshotBlobManifest(val: unknown): val is SnapshotBlobManifest {
  return Boolean(
    val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      (val as Record<string, unknown>)[SNAPSHOT_BLOB_MANIFEST_KEY] === true &&
      (val as Record<string, unknown>).files &&
      typeof (val as Record<string, unknown>).files === 'object' &&
      !Array.isArray((val as Record<string, unknown>).files)
  );
}

function buildSnapshotManifest(snapshot: Record<string, string>): SnapshotBlobManifest {
  const files: Record<string, string> = {};
  for (const key of Object.keys(snapshot).sort()) {
    files[key] = sha256(snapshot[key]);
  }
  return { [SNAPSHOT_BLOB_MANIFEST_KEY]: true, files };
}

export function countSnapshotFiles(rawSnapshotJson: unknown): number {
  const parsed = parseJsonColumn<unknown>(rawSnapshotJson, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
  if (isSnapshotBlobManifest(parsed)) {
    return Object.keys(parsed.files).length;
  }
  return Object.keys(parsed as Record<string, unknown>).length;
}

function normalizeSnapshotHashMap(rawSnapshotJson: unknown): Record<string, string> | null {
  const parsed = parseJsonColumn<unknown>(rawSnapshotJson, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (isSnapshotBlobManifest(parsed)) {
    const out: Record<string, string> = {};
    for (const k of Object.keys(parsed.files).sort()) {
      out[k] = String(parsed.files[k]);
    }
    return out;
  }
  const out: Record<string, string> = {};
  for (const k of Object.keys(parsed as Record<string, unknown>).sort()) {
    const val = (parsed as Record<string, unknown>)[k];
    out[k] = sha256(typeof val === 'string' ? val : String(val ?? ''));
  }
  return out;
}

export async function hydrateVersionSnapshotAsync(
  projectId: string,
  rawSnapshotJson: unknown
): Promise<Record<string, string> | null> {
  const parsed = parseJsonColumn<unknown>(rawSnapshotJson, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!isSnapshotBlobManifest(parsed)) {
    const legacy: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      legacy[k] = typeof v === 'string' ? v : String(v ?? '');
    }
    return legacy;
  }

  const manifestFiles = parsed.files;
  const neededHashes = Array.from(new Set(Object.values(manifestFiles).filter((h) => typeof h === 'string' && h.length > 0)));
  const blobMap = new Map<string, string>();
  if (neededHashes.length > 0) {
    const placeholders = neededHashes.map(() => '?').join(', ');
    const rows = await asyncDb.all<{ hash: string; content: string }>(
      `SELECT hash, content FROM project_version_blobs WHERE hash IN (${placeholders})`,
      ...neededHashes
    );
    for (const r of rows) {
      blobMap.set(r.hash, r.content);
    }
  }

  const hydrated: Record<string, string> = {};
  for (const [filePath, hash] of Object.entries(manifestFiles)) {
    const content = blobMap.get(hash);
    if (content === undefined) {
      return null;
    }
    hydrated[filePath] = content;
  }
  return hydrated;
}

export function sanitizeToolEventsForStorage(events: ToolActionEvent[]): ToolActionEvent[] {
  return events.map((ev) => {
    if (typeof ev.detail !== 'string' || ev.detail.length <= MAX_TOOL_EVENT_DETAIL_CHARS) {
      return ev;
    }
    const suffix = '\n...[dipotong]';
    return {
      ...ev,
      detail: `${ev.detail.slice(0, MAX_TOOL_EVENT_DETAIL_CHARS - suffix.length)}${suffix}`,
    };
  });
}

export function createVersionSnapshot(projectId: string, messageId: string | null, label: string): string {
  return runInTransaction(() => {
    const snapshot = captureWorkspaceSnapshotMap(projectId);
    const hasBlobTable = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_version_blobs'`).get()
    );
    let serialized: string;
    if (hasBlobTable) {
      const manifest = buildSnapshotManifest(snapshot);
      const insertBlob = db.prepare(
        `INSERT OR IGNORE INTO project_version_blobs (hash, content) VALUES (?, ?)`
      );
      for (const [filePath, content] of Object.entries(snapshot)) {
        insertBlob.run(manifest.files[filePath], content);
      }
      serialized = JSON.stringify(manifest);
    } else {
      serialized = JSON.stringify(snapshot);
    }

    const countRow = db
      .prepare('SELECT COUNT(*) as c FROM project_versions WHERE project_id = ?')
      .get(projectId) as { c: number };
    const versionId = `ver_${crypto.randomUUID().slice(0, 8)}`;
    const fullLabel = `Versi ${countRow.c + 1} — ${label.slice(0, 60)}`;

    db.prepare(
      `INSERT INTO project_versions (id, project_id, message_id, label, snapshot_json) VALUES (?, ?, ?, ?, ?)`
    ).run(versionId, projectId, messageId, fullLabel, serialized);

    // Enforce retention cap (keep latest MAX_PROJECT_VERSIONS per project)
    db.prepare(
      `DELETE FROM project_versions
       WHERE project_id = ?
         AND id NOT IN (
           SELECT id FROM project_versions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`
    ).run(projectId, projectId, MAX_PROJECT_VERSIONS);

    return versionId;
  });
}

export async function createVersionSnapshotAsync(
  projectId: string,
  messageId: string | null,
  label: string
): Promise<string> {
  return await asyncDb.transaction(async (tx) => {
    const fileRows = await tx.all<{ path: string; content: string }>(
      'SELECT path, content FROM project_files WHERE project_id = ? ORDER BY path',
      projectId
    );
    const snapshot: Record<string, string> = {};
    for (const r of fileRows) snapshot[r.path] = r.content;
    const manifest = buildSnapshotManifest(snapshot);
    let serialized: string;
    if (tx.dialect === 'postgres') {
      await tx.exec('SAVEPOINT sp_version_blobs');
    }
    try {
      const seenHashes = new Set<string>();
      for (const [filePath, content] of Object.entries(snapshot)) {
        const hash = manifest.files[filePath];
        if (seenHashes.has(hash)) continue;
        seenHashes.add(hash);
        await tx.run(
          `INSERT INTO project_version_blobs (hash, content) VALUES (?, ?) ON CONFLICT (hash) DO NOTHING`,
          hash,
          content
        );
      }
      if (tx.dialect === 'postgres') {
        await tx.exec('RELEASE SAVEPOINT sp_version_blobs');
      }
      serialized = JSON.stringify(manifest);
    } catch {
      if (tx.dialect === 'postgres') {
        await tx.exec('ROLLBACK TO SAVEPOINT sp_version_blobs').catch(() => {});
        await tx.exec('RELEASE SAVEPOINT sp_version_blobs').catch(() => {});
      }
      // Fallback for minimal test schemas without project_version_blobs
      serialized = JSON.stringify(snapshot);
    }

    const countRow = await tx.get<{ c: number | string }>(
      'SELECT COUNT(*) as c FROM project_versions WHERE project_id = ?',
      projectId
    );
    const versionId = `ver_${crypto.randomUUID().slice(0, 8)}`;
    const fullLabel = `Versi ${Number(countRow?.c ?? 0) + 1} — ${label.slice(0, 60)}`;

    await tx.run(
      `INSERT INTO project_versions (id, project_id, message_id, label, snapshot_json) VALUES (?, ?, ?, ?, ?)`,
      versionId,
      projectId,
      messageId,
      fullLabel,
      serialized
    );

    await tx.run(
      `DELETE FROM project_versions
       WHERE project_id = ?
         AND id NOT IN (
           SELECT id FROM project_versions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`,
      projectId,
      projectId,
      MAX_PROJECT_VERSIONS
    );

    return versionId;
  });
}

/**
 * Deletes unreferenced content-addressed rows from `project_version_blobs` so deleting projects
 * or user accounts does not leave historical source blobs retained in the database.
 */
export async function pruneOrphanedVersionBlobsAsync(): Promise<number> {
  try {
    const versionRows = await asyncDb.all<{ snapshot_json: string }>(
      'SELECT snapshot_json FROM project_versions'
    );
    const referenced = new Set<string>();
    for (const row of versionRows) {
      const parsed = parseJsonColumn<unknown>(row.snapshot_json, null);
      if (isSnapshotBlobManifest(parsed)) {
        for (const hash of Object.values(parsed.files)) {
          if (typeof hash === 'string' && hash) referenced.add(hash);
        }
      }
    }
    const allBlobs = await asyncDb.all<{ hash: string }>('SELECT hash FROM project_version_blobs');
    const orphanHashes = allBlobs.map((b) => b.hash).filter((h) => !referenced.has(h));
    if (orphanHashes.length === 0) return 0;

    let deleted = 0;
    const batchSize = 200;
    for (let i = 0; i < orphanHashes.length; i += batchSize) {
      const batch = orphanHashes.slice(i, i + batchSize);
      const placeholders = batch.map(() => '?').join(', ');
      const res = await asyncDb.run(
        `DELETE FROM project_version_blobs WHERE hash IN (${placeholders})`,
        ...batch
      );
      deleted += Number(res.changes || 0);
    }
    return deleted;
  } catch {
    // Graceful no-op on minimal test schemas without project_version_blobs
    return 0;
  }
}

/**
 * Creates a version snapshot only if the workspace differs from the latest saved snapshot,
 * preventing redundant duplicate snapshot rows when a turn leaves files identical.
 */
export function createVersionSnapshotIfChanged(
  projectId: string,
  messageId: string | null,
  label: string
): string | null {
  const snapshot = captureWorkspaceSnapshotMap(projectId);
  const currentHashes = buildSnapshotManifest(snapshot).files;
  const latest = db
    .prepare('SELECT snapshot_json FROM project_versions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(projectId) as { snapshot_json: unknown } | undefined;
  if (latest) {
    const latestHashes = normalizeSnapshotHashMap(latest.snapshot_json);
    if (latestHashes && JSON.stringify(latestHashes) === JSON.stringify(currentHashes)) {
      return null;
    }
  }
  return createVersionSnapshot(projectId, messageId, label);
}

export async function createVersionSnapshotIfChangedAsync(
  projectId: string,
  messageId: string | null,
  label: string
): Promise<string | null> {
  const snapshot = await captureWorkspaceSnapshotMapAsync(projectId);
  const currentHashes = buildSnapshotManifest(snapshot).files;
  const latest = await asyncDb.get<{ snapshot_json: unknown }>(
    'SELECT snapshot_json FROM project_versions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    projectId
  );
  if (latest) {
    const latestHashes = normalizeSnapshotHashMap(latest.snapshot_json);
    if (latestHashes && JSON.stringify(latestHashes) === JSON.stringify(currentHashes)) {
      return null;
    }
  }
  return await createVersionSnapshotAsync(projectId, messageId, label);
}
