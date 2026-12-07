import { asyncDb, db } from '../db';
import { backendRuntimeManager } from '../runtime/backendRuntime';
import { projectRuntime } from '../runtime/sandbox';
import { normalizeProjectPath, sha256 } from '../security';
import { MAX_PRETURN_CHECKPOINTS, PRETURN_CHECKPOINT_TTL_MS } from './orchestratorPolicy';

export interface ActiveSessionRecord {
  sessionId: string;
  controller: AbortController;
  startedAt: number;
  settled: Promise<void>;
}

export interface PreTurnCheckpointEntry {
  files: Record<string, string>;
  createdAt: number;
}

export const activeSessions = new Map<string, ActiveSessionRecord>();
export const preTurnCheckpoints = new Map<string, PreTurnCheckpointEntry>();

function evictStalePreTurnCheckpoints(nowMs = Date.now()): void {
  for (const [pid, entry] of preTurnCheckpoints.entries()) {
    if (nowMs - entry.createdAt > PRETURN_CHECKPOINT_TTL_MS) {
      preTurnCheckpoints.delete(pid);
    }
  }
  while (preTurnCheckpoints.size > MAX_PRETURN_CHECKPOINTS) {
    const oldestKey = preTurnCheckpoints.keys().next().value;
    if (oldestKey === undefined) break;
    preTurnCheckpoints.delete(oldestKey);
  }
}

export function setPreTurnCheckpoint(projectId: string, files: Record<string, string>): PreTurnCheckpointEntry {
  const nowMs = Date.now();
  evictStalePreTurnCheckpoints(nowMs);
  preTurnCheckpoints.delete(projectId); // refresh insertion order for LRU
  const entry: PreTurnCheckpointEntry = { files, createdAt: nowMs };
  preTurnCheckpoints.set(projectId, entry);
  evictStalePreTurnCheckpoints(nowMs);
  return entry;
}

export function getPreTurnCheckpoint(projectId: string): Record<string, string> | null {
  const entry = preTurnCheckpoints.get(projectId);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > PRETURN_CHECKPOINT_TTL_MS) {
    preTurnCheckpoints.delete(projectId);
    return null;
  }
  return entry.files;
}

export function getActiveSessionCount(): number {
  return activeSessions.size;
}

export function getActiveSessionId(projectId: string): string | null {
  return activeSessions.get(projectId)?.sessionId ?? null;
}

export function hasActiveSession(projectId: string): boolean {
  return activeSessions.has(projectId);
}

export function clearProjectCheckpoint(projectId: string): void {
  preTurnCheckpoints.delete(projectId);
}

/**
 * Safely aborts an active agent session.
 * If expectedSessionId is provided, an older session's cleanup or disconnect handler
 * will NEVER accidentally abort or delete a newer session.
 */
export function stopAgentSession(projectId: string, expectedSessionId?: string): boolean {
  const existing = activeSessions.get(projectId);
  if (!existing) {
    if (!expectedSessionId) {
      projectRuntime.stopRunningProcess(projectId);
    }
    return false;
  }
  if (expectedSessionId && existing.sessionId !== expectedSessionId) {
    return false;
  }
  projectRuntime.stopRunningProcess(projectId);
  existing.controller.abort();
  activeSessions.delete(projectId);
  return true;
}

export function stopAllAgentSessions(): number {
  let count = 0;
  for (const [projectId, rec] of Array.from(activeSessions.entries())) {
    try {
      rec.controller.abort();
    } catch {
      // Best effort
    }
    activeSessions.delete(projectId);
    projectRuntime.stopRunningProcess(projectId);
    count += 1;
  }
  return count;
}

export function captureWorkspaceSnapshotMap(projectId: string): Record<string, string> {
  const rows = db
    .prepare('SELECT path, content FROM project_files WHERE project_id = ? ORDER BY path')
    .all(projectId) as Array<{ path: string; content: string }>;
  const map: Record<string, string> = {};
  for (const r of rows) map[r.path] = r.content;
  return map;
}

export async function captureWorkspaceSnapshotMapAsync(projectId: string): Promise<Record<string, string>> {
  const rows = await asyncDb.all<{ path: string; content: string }>(
    'SELECT path, content FROM project_files WHERE project_id = ? ORDER BY path',
    projectId
  );
  const map: Record<string, string> = {};
  for (const r of rows) map[r.path] = r.content;
  return map;
}

export async function restoreWorkspaceSnapshotMapAsync(projectId: string, snapshot: Record<string, string>): Promise<void> {
  await asyncDb.transaction(async (tx) => {
    await tx.run('DELETE FROM project_files WHERE project_id = ?', projectId);
    for (const [filePath, content] of Object.entries(snapshot)) {
      const norm = normalizeProjectPath(filePath);
      if (!norm) continue;
      await tx.run(
        `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        projectId,
        norm,
        content,
        sha256(content)
      );
    }
    await tx.run(`UPDATE projects SET updated_at = datetime('now') WHERE id = ?`, projectId);
  });
  backendRuntimeManager.stopBackend(projectId);
  await projectRuntime.ensureReadyAsync(projectId);
}
