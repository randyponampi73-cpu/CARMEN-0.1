import { projectRuntime } from './sandbox';

export type PreviewLifecycleState = 'active' | 'sleeping' | 'waking';

export interface PreviewSessionRecord {
  projectId: string;
  userId: string;
  state: PreviewLifecycleState;
  lastActivityAt: number;
  sleepAt?: number;
  wakeCount: number;
}

export interface PreviewTouchResult {
  state: PreviewLifecycleState;
  wokeFromSleep: boolean;
  lastActivityAt: number;
  idleTimeoutMs: number;
  evictedProjectIds: string[];
}

export function getPreviewIdleTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.PREVIEW_IDLE_TIMEOUT_MS || 900_000);
  if (Number.isFinite(raw) && raw >= 1_000 && raw <= 86_400_000) {
    return Math.floor(raw);
  }
  return 900_000;
}

export function getMaxConcurrentPreviewsPerUser(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.PREVIEW_MAX_CONCURRENT_PER_USER || 3);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 50) {
    return Math.floor(raw);
  }
  return 3;
}

class PreviewLifecycleManager {
  private readonly sessions = new Map<string, PreviewSessionRecord>();
  private reaperTimer: NodeJS.Timeout | null = null;
  private cacheInvalidator: ((projectId: string) => void) | null = null;

  registerCacheInvalidator(fn: (projectId: string) => void): void {
    this.cacheInvalidator = fn;
  }

  getSession(projectId: string): PreviewSessionRecord | null {
    return this.sessions.get(projectId) ?? null;
  }

  listSessions(): PreviewSessionRecord[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Records preview activity, enforces PREVIEW_MAX_CONCURRENT_PER_USER by sleeping the oldest active
   * sibling preview for that user if needed, and seamlessly wakes sleeping previews without losing files.
   */
  touchPreviewSession(
    projectId: string,
    userId: string,
    nowMs = Date.now(),
    maxConcurrent = getMaxConcurrentPreviewsPerUser()
  ): PreviewTouchResult {
    const idleTimeoutMs = getPreviewIdleTimeoutMs();
    const existing = this.sessions.get(projectId);
    const wokeFromSleep = existing?.state === 'sleeping';

    const evictedProjectIds: string[] = [];
    if (!existing || existing.state !== 'active') {
      const otherActive = Array.from(this.sessions.values())
        .filter((s) => s.userId === userId && s.projectId !== projectId && s.state === 'active')
        .sort((a, b) => a.lastActivityAt - b.lastActivityAt);

      const excessCount = otherActive.length - Math.max(0, maxConcurrent - 1);
      for (let i = 0; i < excessCount; i += 1) {
        const victim = otherActive[i];
        if (victim) {
          this.sleepPreviewSession(victim.projectId, nowMs);
          evictedProjectIds.push(victim.projectId);
        }
      }
    }

    const updated: PreviewSessionRecord = {
      projectId,
      userId,
      state: 'active',
      lastActivityAt: nowMs,
      wakeCount: (existing?.wakeCount ?? 0) + (wokeFromSleep ? 1 : 0),
    };
    this.sessions.set(projectId, updated);

    return {
      state: updated.state,
      wokeFromSleep,
      lastActivityAt: updated.lastActivityAt,
      idleTimeoutMs,
      evictedProjectIds,
    };
  }

  /**
   * Puts an idle or evicted preview into sleep mode: stops active sandbox processes/containers
   * and frees bundle/CSS memory caches while keeping all project source files intact.
   */
  sleepPreviewSession(projectId: string, nowMs = Date.now()): boolean {
    const existing = this.sessions.get(projectId);
    if (!existing) {
      return false;
    }
    if (existing.state !== 'sleeping') {
      existing.state = 'sleeping';
      existing.sleepAt = nowMs;
      this.cacheInvalidator?.(projectId);
      projectRuntime.stopRunningProcess(projectId);
      return true;
    }
    return false;
  }

  /**
   * Sweeps active preview sessions and sleeps any whose lastActivityAt exceeds idleTimeoutMs.
   */
  reapIdlePreviews(nowMs = Date.now(), idleTimeoutMs = getPreviewIdleTimeoutMs()): string[] {
    const slept: string[] = [];
    for (const session of this.sessions.values()) {
      if (session.state === 'active' && nowMs - session.lastActivityAt >= idleTimeoutMs) {
        if (this.sleepPreviewSession(session.projectId, nowMs)) {
          slept.push(session.projectId);
        }
      }
    }
    return slept;
  }

  removeProjectSession(projectId: string): void {
    this.sessions.delete(projectId);
  }

  startReaper(intervalMs = 60_000): void {
    if (this.reaperTimer) return;
    this.reaperTimer = setInterval(() => {
      this.reapIdlePreviews();
    }, intervalMs);
    this.reaperTimer.unref();
  }

  stopReaper(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  resetForTest(): void {
    this.stopReaper();
    this.sessions.clear();
  }
}

export const previewLifecycleManager = new PreviewLifecycleManager();
