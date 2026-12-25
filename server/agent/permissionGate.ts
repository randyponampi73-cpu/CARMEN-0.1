import crypto from 'node:crypto';
import type { PermissionRequestEvent, PermissionRiskCategory } from '../../src/types';
import type { SandboxModeKind } from './permissionPolicy';

export type PermissionDecision = 'allow' | 'deny' | 'timeout' | 'cancelled';

interface PendingApprovalEntry {
  event: PermissionRequestEvent;
  userId: string;
  resolve: (result: { decision: PermissionDecision; approvalId: string }) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
}

const pendingApprovals = new Map<string, PendingApprovalEntry>();

function resolveApprovalTimeoutMs(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.max(50, Math.min(30 * 60_000, Math.floor(override)));
  }
  const envMs = Number(process.env.CARMEN_PERMISSION_APPROVAL_TIMEOUT_MS);
  if (Number.isFinite(envMs) && envMs > 0) {
    return Math.max(50, Math.min(30 * 60_000, Math.floor(envMs)));
  }
  return 300_000;
}

function finalizeEntry(entry: PendingApprovalEntry, decision: PermissionDecision): void {
  if (entry.settled) return;
  entry.settled = true;
  pendingApprovals.delete(entry.event.approvalId);
  clearTimeout(entry.timer);
  if (entry.signal && entry.onAbort) {
    entry.signal.removeEventListener('abort', entry.onAbort);
  }
  entry.resolve({ decision, approvalId: entry.event.approvalId });
}

export function requestToolApproval(params: {
  projectId: string;
  userId: string;
  tool: string;
  target: string;
  command?: string;
  reason: string;
  riskCategories: PermissionRiskCategory[];
  sandboxMode: SandboxModeKind;
  signal?: AbortSignal;
  timeoutMs?: number;
  onCreated?: (event: PermissionRequestEvent) => void;
}): Promise<{ decision: PermissionDecision; approvalId: string }> {
  const approvalId = `apr_${crypto.randomUUID().slice(0, 12)}`;
  const event: PermissionRequestEvent = {
    approvalId,
    projectId: params.projectId,
    tool: params.tool,
    target: params.target,
    ...(params.command ? { command: params.command } : {}),
    reason: params.reason,
    riskCategories: params.riskCategories,
    sandboxMode: params.sandboxMode,
    createdAt: new Date().toISOString(),
  };

  if (params.signal?.aborted) {
    return Promise.resolve({ decision: 'cancelled', approvalId });
  }

  return new Promise<{ decision: PermissionDecision; approvalId: string }>((resolve) => {
    const timer = setTimeout(() => {
      finalizeEntry(entry, 'timeout');
    }, resolveApprovalTimeoutMs(params.timeoutMs));

    const entry: PendingApprovalEntry = {
      event,
      userId: params.userId,
      resolve,
      timer,
      signal: params.signal,
      settled: false,
    };

    if (params.signal) {
      entry.onAbort = () => finalizeEntry(entry, 'cancelled');
      params.signal.addEventListener('abort', entry.onAbort, { once: true });
    }

    pendingApprovals.set(approvalId, entry);
    params.onCreated?.(event);
  });
}

export function resolveToolApproval(params: {
  approvalId: string;
  projectId: string;
  userId: string;
  decision: 'allow' | 'deny';
}): { ok: boolean; error?: string; code?: string } {
  const entry = pendingApprovals.get(params.approvalId);
  if (!entry) {
    return {
      ok: false,
      code: 'APPROVAL_NOT_FOUND',
      error: 'Permintaan izin tidak ditemukan, sudah dijawab, atau kedaluwarsa.',
    };
  }
  if (entry.event.projectId !== params.projectId || entry.userId !== params.userId) {
    return {
      ok: false,
      code: 'APPROVAL_FORBIDDEN',
      error: 'Akses ditolak untuk permintaan izin ini.',
    };
  }
  finalizeEntry(entry, params.decision);
  return { ok: true };
}

export function listPendingApprovalsForProject(
  projectId: string,
  userId: string
): PermissionRequestEvent[] {
  const items: PermissionRequestEvent[] = [];
  for (const entry of pendingApprovals.values()) {
    if (!entry.settled && entry.event.projectId === projectId && entry.userId === userId) {
      items.push(entry.event);
    }
  }
  return items;
}

export function cancelPendingApprovalsForProject(projectId: string): number {
  const matches: PendingApprovalEntry[] = [];
  for (const entry of pendingApprovals.values()) {
    if (!entry.settled && entry.event.projectId === projectId) {
      matches.push(entry);
    }
  }
  for (const entry of matches) {
    finalizeEntry(entry, 'cancelled');
  }
  return matches.length;
}
