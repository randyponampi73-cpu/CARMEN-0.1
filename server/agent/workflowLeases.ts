import crypto from 'node:crypto';
import os from 'node:os';
import { asyncDb } from '../db';
import { WorkflowStateConflictError } from './workflowStateMachine';

export class WorkflowConcurrencyError extends Error {
  readonly code = 'CONCURRENT_MODIFICATION';
  readonly status = 409;

  constructor(message = 'Workflow dimodifikasi secara bersamaan oleh operasi lain. Silakan muat ulang dan coba lagi.') {
    super(message);
    this.name = 'WorkflowConcurrencyError';
  }
}

export interface ActiveWorkflowExecutionEntry {
  controller: AbortController;
  leaseId: string;
  startedAt: number;
}

export const activeWorkflowExecutions = new Map<string, ActiveWorkflowExecutionEntry>();

export function workflowExecutionKey(projectId: string, workflowId: string): string {
  return `${projectId}:${workflowId}`;
}

export function hasActiveWorkflowExecution(projectId: string, workflowId: string): boolean {
  return activeWorkflowExecutions.has(workflowExecutionKey(projectId, workflowId));
}

export const WORKFLOW_INSTANCE_OWNER_ID = `carmen-${os.hostname().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

export function getWorkflowLeaseTtlMs(): number {
  const parsed = Number.parseInt(process.env.CARMEN_WORKFLOW_LEASE_TTL_MS || '', 10);
  if (Number.isFinite(parsed) && parsed >= 1_000) {
    return Math.min(300_000, parsed);
  }
  return 30_000;
}

export interface WorkflowExecutionLease {
  workflowId: string;
  projectId: string;
  ownerId: string;
  leaseId: string;
  acquiredAtMs: number;
  heartbeatAtMs: number;
  expiresAtMs: number;
}

/**
 * Atomically acquires a persisted DB-backed execution lease for `(projectId, workflowId)`.
 * - Reclaims expired leases (`expires_at_ms <= nowMs`) so crashed workers never deadlock workflows.
 * - Uses `INSERT ... ON CONFLICT (workflow_id) DO NOTHING` inside a transaction for atomic mutual exclusion.
 */
export async function acquireWorkflowExecutionLeaseAsync(params: {
  projectId: string;
  workflowId: string;
  ownerId?: string;
  leaseId?: string;
  ttlMs?: number;
  nowMs?: number;
  conflictErrorKind?: 'concurrency' | 'active_execution';
}): Promise<WorkflowExecutionLease> {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = Math.max(10, params.ttlMs ?? getWorkflowLeaseTtlMs());
  const expiresAtMs = nowMs + ttlMs;
  const ownerId = params.ownerId || WORKFLOW_INSTANCE_OWNER_ID;
  const leaseId = params.leaseId || `lease_${crypto.randomUUID().slice(0, 12)}`;

  return await asyncDb.transaction(async (tx) => {
    await tx.run(
      `DELETE FROM workflow_execution_leases
       WHERE workflow_id = ? AND expires_at_ms <= ?`,
      params.workflowId,
      nowMs
    );

    const insertRes = await tx.run(
      `INSERT INTO workflow_execution_leases (
         workflow_id, project_id, owner_id, lease_id, acquired_at_ms, heartbeat_at_ms, expires_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workflow_id) DO NOTHING`,
      params.workflowId,
      params.projectId,
      ownerId,
      leaseId,
      nowMs,
      nowMs,
      expiresAtMs
    );

    if (insertRes.changes === 1) {
      return {
        workflowId: params.workflowId,
        projectId: params.projectId,
        ownerId,
        leaseId,
        acquiredAtMs: nowMs,
        heartbeatAtMs: nowMs,
        expiresAtMs,
      };
    }

    const holder = await tx.get<{ owner_id: string; lease_id: string; expires_at_ms: number | string }>(
      `SELECT owner_id, lease_id, expires_at_ms
       FROM workflow_execution_leases
       WHERE workflow_id = ?`,
      params.workflowId
    );
    const holderLabel = holder?.owner_id ? ` (owner=${holder.owner_id})` : '';
    if (params.conflictErrorKind === 'active_execution') {
      throw new WorkflowStateConflictError(
        `Workflow "${params.workflowId}" sedang berjalan aktif${holderLabel}. Batalkan workflow terlebih dahulu sebelum rollback.`,
        'WORKFLOW_ACTIVE_EXECUTION'
      );
    }
    throw new WorkflowConcurrencyError(
      `Workflow "${params.workflowId}" sudah sedang dieksekusi oleh worker lain${holderLabel}.`
    );
  });
}

/**
 * Extends a live workflow execution lease strictly fenced by `(workflow_id, lease_id)`.
 * Returns `false` if the lease was already released or reclaimed after expiry.
 */
export async function heartbeatWorkflowExecutionLeaseAsync(params: {
  workflowId: string;
  leaseId: string;
  ttlMs?: number;
  nowMs?: number;
}): Promise<boolean> {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = Math.max(10, params.ttlMs ?? getWorkflowLeaseTtlMs());
  const expiresAtMs = nowMs + ttlMs;
  const res = await asyncDb.run(
    `UPDATE workflow_execution_leases
     SET heartbeat_at_ms = ?, expires_at_ms = ?
     WHERE workflow_id = ? AND lease_id = ?`,
    nowMs,
    expiresAtMs,
    params.workflowId,
    params.leaseId
  );
  return res.changes === 1;
}

/**
 * Releases a workflow execution lease strictly fenced by `(workflow_id, lease_id)` so a slow or
 * stale worker can never release a newer worker's active lease.
 */
export async function releaseWorkflowExecutionLeaseAsync(params: {
  workflowId: string;
  leaseId: string;
}): Promise<boolean> {
  const res = await asyncDb.run(
    `DELETE FROM workflow_execution_leases
     WHERE workflow_id = ? AND lease_id = ?`,
    params.workflowId,
    params.leaseId
  );
  return res.changes === 1;
}

export async function getActiveWorkflowExecutionLeaseAsync(
  projectId: string,
  workflowId: string,
  nowMs = Date.now()
): Promise<WorkflowExecutionLease | null> {
  const row = await asyncDb.get<{
    workflow_id: string;
    project_id: string;
    owner_id: string;
    lease_id: string;
    acquired_at_ms: number | string;
    heartbeat_at_ms: number | string;
    expires_at_ms: number | string;
  }>(
    `SELECT workflow_id, project_id, owner_id, lease_id, acquired_at_ms, heartbeat_at_ms, expires_at_ms
     FROM workflow_execution_leases
     WHERE workflow_id = ? AND project_id = ? AND expires_at_ms > ?`,
    workflowId,
    projectId,
    nowMs
  );
  if (!row) return null;
  return {
    workflowId: row.workflow_id,
    projectId: row.project_id,
    ownerId: row.owner_id,
    leaseId: row.lease_id,
    acquiredAtMs: Number(row.acquired_at_ms),
    heartbeatAtMs: Number(row.heartbeat_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
  };
}

export async function hasActiveWorkflowExecutionAsync(projectId: string, workflowId: string): Promise<boolean> {
  if (activeWorkflowExecutions.has(workflowExecutionKey(projectId, workflowId))) {
    return true;
  }
  const activeDbLease = await getActiveWorkflowExecutionLeaseAsync(projectId, workflowId);
  return Boolean(activeDbLease);
}

export function startWorkflowLeaseHeartbeat(params: {
  workflowId: string;
  leaseId: string;
  ttlMs: number;
  controller: AbortController;
  onLeaseLost?: () => void;
}): () => void {
  const intervalMs = Math.max(250, Math.min(10_000, Math.floor(params.ttlMs / 3)));
  let lastConfirmedAt = Date.now();
  const timer = setInterval(() => {
    void heartbeatWorkflowExecutionLeaseAsync({
      workflowId: params.workflowId,
      leaseId: params.leaseId,
      ttlMs: params.ttlMs,
    })
      .then(async (stillOwned) => {
        if (stillOwned) {
          lastConfirmedAt = Date.now();
          const wfRow = await asyncDb
            .get<{ status?: string }>('SELECT status FROM project_workflows WHERE id = ?', params.workflowId)
            .catch(() => undefined);
          if (wfRow?.status === 'cancelled' && !params.controller.signal.aborted) {
            params.controller.abort(new Error('Workflow cancelled externally'));
          }
          return;
        }
        if (!params.controller.signal.aborted) {
          params.onLeaseLost?.();
          params.controller.abort(new Error('Workflow execution lease expired or reclaimed by another worker'));
        }
      })
      .catch((err) => {
        console.warn(
          `[CARMEN][WORKFLOW] lease heartbeat failed (${params.workflowId}):`,
          err instanceof Error ? err.message : String(err)
        );
        if (Date.now() - lastConfirmedAt >= params.ttlMs && !params.controller.signal.aborted) {
          params.onLeaseLost?.();
          params.controller.abort(new Error('Workflow execution lease heartbeat failed past TTL'));
        }
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
