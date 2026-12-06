import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChatMessage, ProjectType, ProviderErrorCode, ProviderType, ToolActionEvent } from '../../src/types';
import { asyncDb, db, runInTransaction } from '../db';
import { parseJsonColumn } from '../db/dialect';
import {
  estimateModelCostUsd,
  getProviderAdapter,
  getSecretsToScrub,
  type AdapterMessage,
  type AdapterToolDefinition,
  type ProviderAdapterConfig,
} from '../providers';
import { backendRuntimeManager } from '../runtime/backendRuntime';
import { formatBrowserVerificationReportForAgent, verifyProjectInBrowserAsync } from '../runtime/browserVerifier';
import { inspectPreviewEntryHealth } from '../runtime/preview';
import { getWorkspacePaths, inspectMissingDependencies, projectRuntime } from '../runtime/sandbox';
import { normalizeProjectPath, scrubSecrets, sha256, validateSqlSchemaSafe } from '../security';
import {
  classifyInfrastructureError,
  isFixWithAiPrompt,
  stripFixWithAiPrefix,
} from '../../shared/infraErrors';
import {
  extractSqlTablesFromContent,
  getEngineeringMemoryAsync,
  queryCodeIndex,
  refreshProjectCodeIndexAsync,
  resolveMaxProjectFilesLimit,
  retrieveIntelligentContext,
  type CodeIndexQueryKind,
} from './codeMemory';
import { buildAgentSystemPrompt, parseStructuredActions } from './parser';
import { advancePlanForTool, buildExecutionPlan, formatPlanMarkdown, type AgentExecutionPlan } from './planner';
import {
  buildDeterministicHandoff,
  getProjectHandoffAsync,
  getProjectMemoryAsync,
  setProjectHandoffAsync,
  setProjectMemoryAsync,
  type HandoffTurnStatus,
} from './projectMemory';
import { authorizeRoleToolCall, type RoleExecutionGuardContext } from './roles';
import {
  buildOrderedFallbackChain,
  makeCredentialFingerprint,
  providerHealthMonitor,
  selectNextFallbackRoute,
  type ProviderHealthMonitor,
  type RouteCandidate,
} from './router';
import { diagnoseFailure, formatDiagnosisForPrompt } from './selfHealing';
import { CANONICAL_AGENT_TOOLS, isParallelReadOnlyTool, validateToolArguments } from './toolRegistry';
import {
  createWebCallBudget,
  DEFAULT_MAX_WEB_CALLS_PER_RUN,
  formatWebFetchToolOutput,
  formatWebSearchToolOutput,
  webFetch,
  webSearch,
  WebToolError,
  type SearchProvider,
  type WebCallBudget,
  type WebNetworkOptions,
} from './webTools';
import { callApprovedMcpToolAsync, type McpExecutionDeps } from '../mcp/manager';
import {
  prepareSkillsForAgentTurn,
  recordSkillExecutionResult,
  type SkillInvocationMode,
  type SkillPackageRecord,
  type SkillPermission,
  type SkillPreflightOutcome,
} from '../skills';

export type AgentTaskState =
  | 'idle'
  | 'planning'
  | 'executing'
  | 'verifying'
  | 'repairing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type AgentErrorClass = 'transient' | 'validation' | 'permission' | 'fatal' | 'cancelled';

export function classifyAgentToolError(resultText: string): AgentErrorClass {
  const lower = String(resultText || '').toLowerCase();
  if (/dibatalkan|aborted|cancelled/.test(lower)) return 'cancelled';
  if (/ditolak|izin|permission|admin|traversal|tidak diizinkan|terlarang/.test(lower)) return 'permission';
  if (/argumen wajib|tidak valid|tidak dikenal|format|ambigu|tidak ditemukan di/.test(lower)) return 'validation';
  if (/timeout|econn|enotfound|rate limit|temporarily|sibuk/.test(lower)) return 'transient';
  return 'fatal';
}

export const READ_FILE_MAX_CHARS = 16000;

/**
 * Returns file content for read_file. Without a range, small files are returned intact and large
 * files are clipped to READ_FILE_MAX_CHARS with a clear truncation notice. With startLine/endLine
 * (1-based inclusive), returns only that line slice (also capped at READ_FILE_MAX_CHARS).
 */
export function formatFileSlice(content: string, startLine?: unknown, endLine?: unknown): string {
  const hasStart = startLine !== undefined && startLine !== null && startLine !== '';
  const hasEnd = endLine !== undefined && endLine !== null && endLine !== '';

  if (!hasStart && !hasEnd) {
    if (content.length <= READ_FILE_MAX_CHARS) {
      return content;
    }
    const totalLines = content.split('\n').length;
    const clipped = content.slice(0, READ_FILE_MAX_CHARS);
    const shownLines = clipped.split('\n').length;
    return `${clipped}\n\n[TERPOTONG: menampilkan ${READ_FILE_MAX_CHARS} dari ${content.length} karakter (~baris 1-${shownLines} dari ${totalLines}). Gunakan start_line dan end_line untuk membaca bagian berikutnya.]`;
  }

  const lines = content.split('\n');
  const totalLines = lines.length;
  const parsedStart = hasStart ? Number(startLine) : 1;
  const start = Number.isFinite(parsedStart) && parsedStart >= 1 ? Math.floor(parsedStart) : 1;

  if (start > totalLines) {
    return `[Baris ${start} melebihi jumlah baris file (${totalLines} baris).]`;
  }

  const parsedEnd = hasEnd ? Number(endLine) : totalLines;
  let end = Number.isFinite(parsedEnd) ? Math.min(totalLines, Math.floor(parsedEnd)) : totalLines;
  if (end < start) {
    end = start;
  }

  const slice = lines.slice(start - 1, end).join('\n');
  if (slice.length <= READ_FILE_MAX_CHARS) {
    return `[Baris ${start}-${end} dari ${totalLines}]\n${slice}`;
  }

  const clipped = slice.slice(0, READ_FILE_MAX_CHARS);
  const clippedEnd = start + clipped.split('\n').length - 1;
  return `[Baris ${start}-${clippedEnd} dari ${totalLines}]\n${clipped}\n\n[TERPOTONG: rentang melebihi ${READ_FILE_MAX_CHARS} karakter. Perkecil rentang atau lanjutkan dari start_line=${clippedEnd + 1}.]`;
}

/**
 * Reads an integer limit from the environment. Falls back to `fallback` when the variable is unset, empty,
 * not a finite number, or outside [min, max] (so a typo can never disable or blow up a safety limit).
 */
export function readIntEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const rawText = env[name];
  if (rawText === undefined || rawText.trim() === '') return fallback;
  const raw = Number(rawText);
  return Number.isFinite(raw) && raw >= min && raw <= max ? Math.floor(raw) : fallback;
}

// Per-file size limit. Env: CARMEN_MAX_FILE_BYTES (16 KB - 5 MB, default 512 KB)
export const MAX_PROJECT_FILE_BYTES = readIntEnv('CARMEN_MAX_FILE_BYTES', 512 * 1024, 16 * 1024, 5 * 1024 * 1024);
// Files per project. Env: CARMEN_MAX_PROJECT_FILES (20 - 5000, default 500)
export const MAX_PROJECT_FILES = resolveMaxProjectFilesLimit();
export const MAX_PROJECT_VERSIONS = 50;
// Automatic build/test repair cycles per turn. Env: CARMEN_MAX_AUTO_FIX_CYCLES (1 - 10, default 5)
export const MAX_AUTO_FIX_CYCLES = readIntEnv('CARMEN_MAX_AUTO_FIX_CYCLES', 5, 1, 10);
// Agent tool-steps per turn. Env: CARMEN_MAX_AGENT_STEPS (5 - 200, default 100)
export const DEFAULT_MAX_AGENT_STEPS = readIntEnv('CARMEN_MAX_AGENT_STEPS', 100, 5, 200);
// Per-turn token & wall-clock budgets (A5)
export const MAX_TURN_TOKENS = readIntEnv('CARMEN_MAX_TURN_TOKENS', 1_000_000, 1_000, 2_000_000);
export const MAX_TURN_DURATION_MS = readIntEnv('CARMEN_MAX_TURN_DURATION_MS', 600_000, 10_000, 3_600_000);
export const MAX_IDENTICAL_FAILING_CALLS = 3;
export const MAX_TOOL_ARGS_TRUNCATED_RETRIES = 2;
export const MAX_TOOL_EVENT_DETAIL_CHARS = 1000;
export const MAX_PRETURN_CHECKPOINTS = 50;
export const PRETURN_CHECKPOINT_TTL_MS = 30 * 60 * 1000;

export interface ProviderAgentPolicy {
  isUnrestrictedLocal: boolean;
  maxSteps: number;
  maxTurnTokens: number;
  maxTurnDurationMs: number;
  requestTimeoutMs: number;
  maxAutoFixCycles: number;
  maxTruncationContinuations: number;
  preemptiveCompaction: boolean;
  allowSlowFallback: boolean;
  historyLimit: number;
  historyMaxCharsPerMessage: number;
  contextAppendixMaxChars: number;
}

/**
 * Resolves provider-aware agent execution policy.
 * Local Ollama runs on the user's own hardware and must NOT be restricted by artificial
 * CARMEN cloud caps (token/duration/step/timeout/auto-fix/preemptive-compaction/slow-fallback).
 * Explicit caller overrides (e.g., from unit tests) are still respected.
 */
export function resolveProviderAgentPolicy(
  provider: ProviderType,
  overrides?: {
    maxSteps?: number;
    maxTurnTokens?: number;
    maxTurnDurationMs?: number;
    requestTimeoutMs?: number;
    maxAutoFixCycles?: number;
  }
): ProviderAgentPolicy {
  const isUnrestrictedLocal = provider === 'ollama' || provider === 'lmstudio';
  if (isUnrestrictedLocal) {
    return {
      isUnrestrictedLocal: true,
      maxSteps: overrides?.maxSteps ?? Number.POSITIVE_INFINITY,
      maxTurnTokens: overrides?.maxTurnTokens ?? Number.POSITIVE_INFINITY,
      maxTurnDurationMs: overrides?.maxTurnDurationMs ?? Number.POSITIVE_INFINITY,
      requestTimeoutMs: overrides?.requestTimeoutMs ?? 0,
      maxAutoFixCycles: overrides?.maxAutoFixCycles ?? Number.POSITIVE_INFINITY,
      maxTruncationContinuations: Number.POSITIVE_INFINITY,
      preemptiveCompaction: false,
      allowSlowFallback: false,
      historyLimit: 64,
      historyMaxCharsPerMessage: Number.POSITIVE_INFINITY,
      contextAppendixMaxChars: 16_000,
    };
  }
  return {
    isUnrestrictedLocal: false,
    maxSteps: overrides?.maxSteps ?? DEFAULT_MAX_AGENT_STEPS,
    maxTurnTokens: overrides?.maxTurnTokens ?? MAX_TURN_TOKENS,
    maxTurnDurationMs: overrides?.maxTurnDurationMs ?? MAX_TURN_DURATION_MS,
    requestTimeoutMs: overrides?.requestTimeoutMs ?? MODEL_REQUEST_TIMEOUT_MS,
    maxAutoFixCycles: overrides?.maxAutoFixCycles ?? MAX_AUTO_FIX_CYCLES,
    maxTruncationContinuations: 32,
    preemptiveCompaction: true,
    allowSlowFallback: true,
    historyLimit: 16,
    historyMaxCharsPerMessage: 3000,
    contextAppendixMaxChars: 2400,
  };
}

export function formatByteLimitLabel(bytes: number): string {
  const kb = Math.round(bytes / 1024);
  if (kb >= 1024 && kb % 1024 === 0) {
    return `${kb / 1024} MB (${kb} KB)`;
  }
  return `${kb} KB`;
}

export const AGENT_TOOLS: AdapterToolDefinition[] = CANONICAL_AGENT_TOOLS;

interface ActiveSessionRecord {
  sessionId: string;
  controller: AbortController;
  startedAt: number;
  settled: Promise<void>;
}

interface PreTurnCheckpointEntry {
  files: Record<string, string>;
  createdAt: number;
}

const activeSessions = new Map<string, ActiveSessionRecord>();
const preTurnCheckpoints = new Map<string, PreTurnCheckpointEntry>();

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

function setPreTurnCheckpoint(projectId: string, files: Record<string, string>): PreTurnCheckpointEntry {
  const nowMs = Date.now();
  evictStalePreTurnCheckpoints(nowMs);
  preTurnCheckpoints.delete(projectId); // refresh insertion order for LRU
  const entry: PreTurnCheckpointEntry = { files, createdAt: nowMs };
  preTurnCheckpoints.set(projectId, entry);
  evictStalePreTurnCheckpoints(nowMs);
  return entry;
}

function getPreTurnCheckpoint(projectId: string): Record<string, string> | null {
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

function captureWorkspaceSnapshotMap(projectId: string): Record<string, string> {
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

export const DEFAULT_WRITE_FILE_OVERWRITE_LINE_LIMIT = 300;

export function getWriteFileOverwriteLineLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.CARMEN_WRITE_FILE_OVERWRITE_LINE_LIMIT || DEFAULT_WRITE_FILE_OVERWRITE_LINE_LIMIT);
  return Number.isFinite(raw) && raw >= 50 && raw <= 2000 ? Math.floor(raw) : DEFAULT_WRITE_FILE_OVERWRITE_LINE_LIMIT;
}

export function userPromptRequestsFullRewrite(prompt: string): boolean {
  const text = String(prompt || '');
  return /\b(?:tulis\s+ulang\s+(?:total|semua|seluruh|penuh|dari\s+awal)|rewrite\s+(?:the\s+)?(?:entire|whole|full)\s+file|replace\s+(?:the\s+)?(?:entire|whole)\s+file|from\s+scratch|bangun\s+ulang\s+penuh)\b/i.test(
    text
  );
}

export interface WriteFileGuardEvaluation {
  action: 'allow' | 'warn' | 'reject';
  existingLines: number;
  nextLines: number;
  lineLimit: number;
  message?: string;
}

/**
 * Evaluates whether a `write_file` call is attempting to blindly overwrite an existing large
 * file (>~300 lines) instead of applying surgical patches via `edit_file`.
 * Supports progressive rollout via `CARMEN_WRITE_FILE_GUARD_MODE=warn|enforce` (default `enforce`),
 * always logging a warning before rejecting and bypassing when `allowFullRewrite` is true.
 */
export function evaluateWriteFileOverwriteGuard(params: {
  path: string;
  existingContent: string | null;
  nextContent: string;
  allowFullRewrite?: boolean;
  lineLimit?: number;
  mode?: 'warn' | 'enforce';
}): WriteFileGuardEvaluation {
  const lineLimit = params.lineLimit ?? getWriteFileOverwriteLineLimit();
  const nextLines = params.nextContent ? params.nextContent.split(/\r?\n/).length : 0;
  if (params.existingContent === null) {
    return { action: 'allow', existingLines: 0, nextLines, lineLimit };
  }
  const existingLines = params.existingContent ? params.existingContent.split(/\r?\n/).length : 0;
  if (params.allowFullRewrite || Math.max(existingLines, nextLines) <= lineLimit) {
    return { action: 'allow', existingLines, nextLines, lineLimit };
  }
  const envMode = (process.env.CARMEN_WRITE_FILE_GUARD_MODE || '').trim().toLowerCase();
  const effectiveMode: 'warn' | 'enforce' =
    params.mode ?? (envMode === 'warn' ? 'warn' : 'enforce');
  const message =
    `WRITE_FILE_OVERWRITE_GUARD: File "${params.path}" sudah ada (${existingLines} baris) dan penulisan ulang penuh (${nextLines} baris) melebihi batas ~${lineLimit} baris. ` +
    `Gunakan \`edit_file\` untuk patch minimal yang terarah, atau pecah kode baru menjadi modul terpisah (<= ~250 baris) kecuali pengguna jelas meminta tulis ulang total.`;
  return {
    action: effectiveMode === 'warn' ? 'warn' : 'reject',
    existingLines,
    nextLines,
    lineLimit,
    message,
  };
}

export interface WebToolExecutionOptions {
  budget?: WebCallBudget;
  provider?: SearchProvider;
  network?: Pick<WebNetworkOptions, 'lookupFn' | 'transportFn' | 'timeoutMs' | 'maxRedirects'>;
  mcpDeps?: McpExecutionDeps;
  allowFullRewrite?: boolean;
  writeGuardMode?: 'warn' | 'enforce';
}

export async function executeTool(
  projectId: string,
  name: string,
  args: Record<string, unknown>,
  activeSecrets: string[],
  signal?: AbortSignal,
  roleContext?: RoleExecutionGuardContext,
  webOptions?: WebToolExecutionOptions
): Promise<{
  ok: boolean;
  target: string;
  result: string;
  mutated: boolean;
  isVerificationCmd?: boolean;
  errorClass?: AgentErrorClass;
}> {
  if (signal?.aborted) {
    return { ok: false, target: name, result: 'Eksekusi tool dibatalkan oleh pengguna.', mutated: false, errorClass: 'cancelled' };
  }
  const validation = validateToolArguments(name, args);
  if (!validation.valid) {
    const rawTarget = String((args && typeof args === 'object' ? args.path || args.cmd || args.url || args.query : '') || name);
    return {
      ok: false,
      target: scrubSecrets(rawTarget, activeSecrets),
      result: validation.error || `Argumen tool "${name}" tidak valid.`,
      mutated: false,
      errorClass: 'validation',
    };
  }
  const safeArgs = validation.normalizedArgs;

  if (roleContext) {
    const authz = authorizeRoleToolCall({
      role: roleContext.role,
      toolName: name,
      args: safeArgs,
      state: roleContext.state,
      ownedFiles: roleContext.ownedFiles,
      enforceOwnedFiles: roleContext.enforceOwnedFiles,
      deployAuthorized: roleContext.deployAuthorized,
      currentStateToolCalls: roleContext.currentStateToolCalls,
      currentStateWebCalls: roleContext.currentStateWebCalls,
    });
    if (!authz.allowed) {
      const rawTarget = String((safeArgs.path || safeArgs.cmd || safeArgs.url || safeArgs.query || name) ?? name);
      return {
        ok: false,
        target: scrubSecrets(rawTarget, activeSecrets),
        result: `[ROLE_DENIED:${authz.code}] ${authz.reason}`,
        mutated: false,
        errorClass: 'permission',
      };
    }
  }

  if (name === 'list_files') {
    const rawDir = String(safeArgs.dir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
    const normDir = rawDir ? normalizeProjectPath(rawDir) : '';
    if (rawDir && !normDir) {
      return { ok: false, target: rawDir, result: 'Path direktori tidak valid.', mutated: false };
    }
    const rows = await asyncDb.all<{ path: string }>(
      'SELECT path FROM project_files WHERE project_id = ? ORDER BY path',
      projectId
    );
    const filtered = normDir
      ? rows.filter((r) => r.path === normDir || r.path.startsWith(`${normDir}/`))
      : rows;
    const LIST_CAP = 500;
    const shown = filtered.slice(0, LIST_CAP).map((f) => f.path);
    if (filtered.length > LIST_CAP) {
      shown.push(`... (+${filtered.length - LIST_CAP} file lainnya; gunakan parameter dir untuk mempersempit)`);
    }
    return {
      ok: true,
      target: normDir || '/',
      result: shown.join('\n') || '(kosong)',
      mutated: false,
    };
  }

  if (name === 'search_files') {
    const query = String(safeArgs.query || '').trim();
    const rawDir = String(safeArgs.dir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
    const normDir = rawDir ? normalizeProjectPath(rawDir) : '';
    if (rawDir && !normDir) {
      return { ok: false, target: rawDir, result: 'Path direktori pencarian tidak valid.', mutated: false };
    }
    if (!query || query.length > 200) {
      return { ok: false, target: query || '(kosong)', result: 'Query pencarian harus 1–200 karakter.', mutated: false };
    }
    const rows = await asyncDb.all<{ path: string; content: string }>(
      'SELECT path, content FROM project_files WHERE project_id = ? ORDER BY path',
      projectId
    );
    const needle = query.toLowerCase();
    const matches: string[] = [];
    for (const row of rows) {
      if (normDir && row.path !== normDir && !row.path.startsWith(`${normDir}/`)) continue;
      const lines = row.content.split('\n');
      for (let idx = 0; idx < lines.length; idx += 1) {
        if (lines[idx].toLowerCase().includes(needle)) {
          matches.push(`${row.path}:${idx + 1}: ${lines[idx].trim().slice(0, 160)}`);
          if (matches.length >= 50) break;
        }
      }
      if (matches.length >= 50) break;
    }
    return {
      ok: true,
      target: query,
      result: matches.length > 0 ? matches.join('\n') : `Tidak ditemukan kecocokan untuk "${query}".`,
      mutated: false,
    };
  }

  const checkProjectPathLockedAsync = async (targetPath: string): Promise<string | null> => {
    const row = await asyncDb.get<{ locked_paths_json?: unknown }>(
      'SELECT locked_paths_json FROM projects WHERE id = ?',
      projectId
    );
    const raw = row?.locked_paths_json;
    let locked: string[] = [];
    if (Array.isArray(raw)) {
      locked = raw.filter((v): v is string => typeof v === 'string');
    } else if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          locked = parsed.filter((v): v is string => typeof v === 'string');
        }
      } catch {
        locked = [];
      }
    }
    for (const lp of locked) {
      const clean = lp.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
      if (!clean) continue;
      if (targetPath === clean || targetPath.startsWith(`${clean}/`)) {
        return clean;
      }
    }
    return null;
  };

  if (name === 'create_directory') {
    const norm = normalizeProjectPath(String(safeArgs.path || '').replace(/\/+$/, ''));
    if (!norm) {
      return { ok: false, target: String(safeArgs.path || ''), result: 'Path direktori tidak valid.', mutated: false };
    }
    const matchedLock = await checkProjectPathLockedAsync(norm);
    if (matchedLock) {
      return {
        ok: false,
        target: norm,
        result: `FILE_LOCKED: Path "${norm}" dilindungi oleh kunci pengguna ("${matchedLock}") dan tidak boleh dimodifikasi oleh AI.`,
        mutated: false,
      };
    }
    const keepPath = `${norm}/.gitkeep`;
    const existing = await asyncDb.get<{ id: string }>(
      'SELECT id FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      keepPath
    );
    if (!existing) {
      const countRow = await asyncDb.get<{ c: number | string }>(
        'SELECT COUNT(*) as c FROM project_files WHERE project_id = ?',
        projectId
      );
      if (Number(countRow?.c ?? 0) >= MAX_PROJECT_FILES) {
        return { ok: false, target: norm, result: `Batas maksimal ${MAX_PROJECT_FILES} file per proyek tercapai.`, mutated: false };
      }
      await asyncDb.run(
        `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, '', ?)`,
        crypto.randomUUID(),
        projectId,
        keepPath,
        sha256('')
      );
    }
    await projectRuntime.syncWorkspaceToDiskAsync(projectId);
    return { ok: true, target: norm, result: `Direktori ${norm} berhasil dibuat.`, mutated: true };
  }

  if (name === 'update_project_memory') {
    const res = await setProjectMemoryAsync(projectId, String(safeArgs.content ?? ''), activeSecrets);
    return { ok: res.ok, target: 'catatan proyek', result: res.result, mutated: false };
  }

  if (name === 'read_file') {
    const norm = normalizeProjectPath(String(safeArgs.path || ''));
    if (!norm) return { ok: false, target: String(safeArgs.path || ''), result: 'Path file tidak valid.', mutated: false };
    const row = await asyncDb.get<{ content: string }>(
      'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      norm
    );
    if (!row) return { ok: false, target: norm, result: `File ${norm} tidak ditemukan.`, mutated: false };
    return {
      ok: true,
      target: norm,
      result: formatFileSlice(row.content, safeArgs.start_line, safeArgs.end_line),
      mutated: false,
    };
  }

  if (name === 'write_file') {
    const norm = normalizeProjectPath(String(safeArgs.path || ''));
    if (!norm) return { ok: false, target: String(safeArgs.path || ''), result: 'Path file tidak valid.', mutated: false };
    const matchedLock = await checkProjectPathLockedAsync(norm);
    if (matchedLock) {
      return {
        ok: false,
        target: norm,
        result: `FILE_LOCKED: Path "${norm}" dilindungi oleh kunci pengguna ("${matchedLock}") dan tidak boleh ditulis oleh AI.`,
        mutated: false,
      };
    }
    if (safeArgs.content === undefined || safeArgs.content === null) {
      return { ok: false, target: norm, result: 'Argumen content wajib diisi untuk write_file.', mutated: false };
    }
    const rawContent = String(safeArgs.content);
    if (Buffer.byteLength(rawContent, 'utf8') > MAX_PROJECT_FILE_BYTES) {
      return {
        ok: false,
        target: norm,
        result: `Ukuran file melebihi batas maksimal ${formatByteLimitLabel(MAX_PROJECT_FILE_BYTES)}.`,
        mutated: false,
      };
    }
    const content = scrubSecrets(rawContent, activeSecrets);
    const wasRedacted = content !== rawContent;
    const existing = await asyncDb.get<{ id: string; content: string }>(
      'SELECT id, content FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      norm
    );
    const guard = evaluateWriteFileOverwriteGuard({
      path: norm,
      existingContent: existing ? existing.content : null,
      nextContent: content,
      allowFullRewrite: webOptions?.allowFullRewrite,
      mode: webOptions?.writeGuardMode,
    });
    if (guard.action === 'warn' || guard.action === 'reject') {
      projectRuntime.appendLog(
        projectId,
        'dev',
        'warn',
        `[write_file_guard] ${guard.message || `Overwrite file besar "${norm}" terdeteksi.`}`
      );
      if (guard.action === 'reject') {
        return {
          ok: false,
          target: norm,
          result: guard.message || `Gunakan edit_file untuk mengubah file "${norm}".`,
          mutated: false,
          errorClass: 'validation',
        };
      }
    }
    if (existing) {
      await asyncDb.run(
        `UPDATE project_files SET content = ?, hash = ?, updated_at = datetime('now') WHERE id = ?`,
        content,
        sha256(content),
        existing.id
      );
    } else {
      const countRow = await asyncDb.get<{ c: number | string }>(
        'SELECT COUNT(*) as c FROM project_files WHERE project_id = ?',
        projectId
      );
      if (Number(countRow?.c ?? 0) >= MAX_PROJECT_FILES) {
        return { ok: false, target: norm, result: `Batas maksimal ${MAX_PROJECT_FILES} file per proyek tercapai.`, mutated: false };
      }
      await asyncDb.run(
        `INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        projectId,
        norm,
        content,
        sha256(content)
      );
    }
    await asyncDb.run(`UPDATE projects SET updated_at = datetime('now') WHERE id = ?`, projectId);
    if (norm === 'schema.sql') {
      const sync = await projectRuntime.syncSchemaAsync(projectId);
      if (!sync.ok) {
        return { ok: false, target: norm, result: `File ${norm} ditulis, tetapi schema SQL gagal: ${sync.error}`, mutated: true };
      }
    }
    const redactionNote = wasRedacted
      ? ' Peringatan: pola rahasia/API key terdeteksi dan otomatis disamarkan menjadi [REDACTED_KEY].'
      : '';
    const guardWarnNote = guard.action === 'warn' && guard.message ? ` ${guard.message}` : '';
    return {
      ok: true,
      target: norm,
      result: `File ${norm} berhasil ditulis (${content.length} karakter).${redactionNote}${guardWarnNote}`,
      mutated: true,
    };
  }

  if (name === 'edit_file') {
    const norm = normalizeProjectPath(String(safeArgs.path || ''));
    if (!norm) return { ok: false, target: String(safeArgs.path || ''), result: 'Path file tidak valid.', mutated: false };
    const matchedLock = await checkProjectPathLockedAsync(norm);
    if (matchedLock) {
      return {
        ok: false,
        target: norm,
        result: `FILE_LOCKED: Path "${norm}" dilindungi oleh kunci pengguna ("${matchedLock}") dan tidak boleh diedit oleh AI.`,
        mutated: false,
      };
    }
    const row = await asyncDb.get<{ id: string; content: string }>(
      'SELECT id, content FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      norm
    );
    if (!row) return { ok: false, target: norm, result: `File ${norm} tidak ditemukan.`, mutated: false };
    const rawSearch = String(safeArgs.search || safeArgs.find || '');
    const rawReplace = String(safeArgs.replace ?? '');
    const replace = scrubSecrets(rawReplace, activeSecrets);
    const wasRedacted = replace !== rawReplace;

    let search = rawSearch;
    let effectiveReplace = replace;
    if (search && !row.content.includes(search) && row.content.includes('\r\n') && !search.includes('\r\n')) {
      const crlfSearch = search.replace(/\n/g, '\r\n');
      if (row.content.includes(crlfSearch)) {
        search = crlfSearch;
        effectiveReplace = replace.replace(/\r?\n/g, '\r\n');
      }
    }

    const firstIdx = search ? row.content.indexOf(search) : -1;
    if (firstIdx === -1) {
      return { ok: false, target: norm, result: `Teks target tidak ditemukan di ${norm}.`, mutated: false };
    }
    const secondIdx = row.content.indexOf(search, firstIdx + search.length);
    if (secondIdx !== -1) {
      return {
        ok: false,
        target: norm,
        result: `Teks target ditemukan lebih dari satu kali di ${norm} sehingga ambigu. Sertakan baris konteks di sekitarnya agar unik.`,
        mutated: false,
      };
    }

    const nextContent =
      row.content.slice(0, firstIdx) + effectiveReplace + row.content.slice(firstIdx + search.length);
    if (Buffer.byteLength(nextContent, 'utf8') > MAX_PROJECT_FILE_BYTES) {
      return {
        ok: false,
        target: norm,
        result: `Ukuran file hasil edit melebihi batas maksimal ${formatByteLimitLabel(MAX_PROJECT_FILE_BYTES)}.`,
        mutated: false,
      };
    }
    await asyncDb.run(
      `UPDATE project_files SET content = ?, hash = ?, updated_at = datetime('now') WHERE id = ?`,
      nextContent,
      sha256(nextContent),
      row.id
    );
    await asyncDb.run(`UPDATE projects SET updated_at = datetime('now') WHERE id = ?`, projectId);
    if (norm === 'schema.sql') {
      const sync = await projectRuntime.syncSchemaAsync(projectId);
      if (!sync.ok) {
        return { ok: false, target: norm, result: `File ${norm} diperbarui, tetapi schema SQL gagal: ${sync.error}`, mutated: true };
      }
    }
    const redactionNote = wasRedacted
      ? ' Peringatan: pola rahasia/API key terdeteksi dan otomatis disamarkan menjadi [REDACTED_KEY].'
      : '';
    return { ok: true, target: norm, result: `File ${norm} berhasil diperbarui.${redactionNote}`, mutated: true };
  }

  if (name === 'delete_file') {
    const norm = normalizeProjectPath(String(safeArgs.path || ''));
    if (!norm) return { ok: false, target: String(safeArgs.path || ''), result: 'Path file tidak valid.', mutated: false };
    const matchedLock = await checkProjectPathLockedAsync(norm);
    if (matchedLock) {
      return {
        ok: false,
        target: norm,
        result: `FILE_LOCKED: Path "${norm}" dilindungi oleh kunci pengguna ("${matchedLock}") dan tidak boleh dihapus oleh AI.`,
        mutated: false,
      };
    }
    const info = await asyncDb.run('DELETE FROM project_files WHERE project_id = ? AND path = ?', projectId, norm);
    if (!info.changes) {
      return { ok: false, target: norm, result: `File ${norm} tidak ditemukan.`, mutated: false };
    }
    await asyncDb.run(`UPDATE projects SET updated_at = datetime('now') WHERE id = ?`, projectId);
    if (norm === 'schema.sql') {
      await projectRuntime.syncSchemaAsync(projectId);
    }
    await projectRuntime.syncWorkspaceToDiskAsync(projectId);
    return { ok: true, target: norm, result: `File ${norm} dihapus.`, mutated: true };
  }

  const formatSandboxIsolationNotice = (cmdLabel: string, rawOutput: string, driver?: string): string => {
    if (
      driver === 'restricted-host' ||
      rawOutput.includes('SANDBOX_ISOLATION_UNAVAILABLE') ||
      !projectRuntime.getIsolationCapabilities().osLevelIsolation
    ) {
      return (
        `[SANDBOX_ISOLATION_UNAVAILABLE] Perintah "${cmdLabel}" tidak dapat dieksekusi karena isolasi sandbox tingkat OS (Docker/Podman atau Linux namespaces) tidak aktif di host ini. ` +
        `Aktifkan profil seccomp user-namespace (docker/seccomp-unshare.json) atau driver sandbox container agar build/test dapat berjalan.\n` +
        rawOutput
      );
    }
    return rawOutput;
  };

  if (name === 'run_command') {
    const cmd = String(safeArgs.cmd || safeArgs.command || '').trim();
    if (!cmd) return { ok: false, target: '(kosong)', result: 'Perintah tidak boleh kosong.', mutated: false };
    const res = await projectRuntime.runCommandAsync(projectId, cmd, { signal });
    const syncedNote =
      res.syncedFiles && res.syncedFiles.length > 0
        ? `\n[File disinkronkan ke proyek: ${res.syncedFiles.join(', ')}]`
        : '';
    const formatted = formatSandboxIsolationNotice(cmd, scrubSecrets(res.output, activeSecrets), res.isolationDriver);
    return {
      ok: res.ok,
      target: cmd,
      result: `${formatted.slice(0, 7800)}${syncedNote}`,
      mutated: Boolean(res.syncedFiles && res.syncedFiles.length > 0),
      isVerificationCmd: true,
    };
  }

  if (name === 'install_dependencies') {
    const rawPkgs = String(safeArgs.packages || '').trim();
    const pkgTokens = rawPkgs
      ? rawPkgs.split(/\s+/).filter((p) => /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(@[a-z0-9._^~-]+)?$/i.test(p))
      : [];
    if (rawPkgs && pkgTokens.length === 0) {
      return { ok: false, target: rawPkgs, result: 'Format nama paket npm tidak valid.', mutated: false };
    }
    const cmd = pkgTokens.length > 0 ? `npm install ${pkgTokens.join(' ')}` : 'npm install';
    const res = await projectRuntime.runCommandAsync(projectId, cmd, { signal });
    const syncedNote =
      res.syncedFiles && res.syncedFiles.length > 0
        ? `\n[File disinkronkan ke proyek: ${res.syncedFiles.join(', ')}]`
        : '';
    const formatted = formatSandboxIsolationNotice(cmd, scrubSecrets(res.output, activeSecrets), res.isolationDriver);
    return {
      ok: res.ok,
      target: cmd,
      result: `${formatted.slice(0, 7800)}${syncedNote}`,
      mutated: Boolean(res.syncedFiles && res.syncedFiles.length > 0),
      isVerificationCmd: true,
    };
  }

  if (name === 'run_tests') {
    const res = await projectRuntime.runCommandAsync(projectId, 'npm test', { signal });
    const formatted = formatSandboxIsolationNotice('npm test', scrubSecrets(res.output, activeSecrets), res.isolationDriver);
    return {
      ok: res.ok,
      target: 'npm test',
      result: formatted.slice(0, 8000),
      mutated: false,
      isVerificationCmd: true,
    };
  }

  if (name === 'build_project') {
    const res = await projectRuntime.runCommandAsync(projectId, 'npm run build', { signal });
    const formatted = formatSandboxIsolationNotice('npm run build', scrubSecrets(res.output, activeSecrets), res.isolationDriver);
    return {
      ok: res.ok,
      target: 'npm run build',
      result: formatted.slice(0, 8000),
      mutated: false,
      isVerificationCmd: true,
    };
  }

  if (name === 'validate_project') {
    const files = await asyncDb.all<{ path: string; content: string }>(
      'SELECT path, content FROM project_files WHERE project_id = ? ORDER BY path',
      projectId
    );
    const issues: string[] = [];
    const checks: string[] = [];

    const indexFile =
      files.find((f) => f.path === 'index.html') ||
      files.find((f) =>
        /^(?:client|frontend|web|public|apps\/[^/]+|packages\/[^/]+)\/index\.html$/i.test(f.path)
      );
    const hasBackendEntry = files.some((f) =>
      /^(?:server|api|backend)\/(?:index|app|server|main)\.[tj]s$/i.test(f.path)
    );
    if (!indexFile && !hasBackendEntry) {
      issues.push('Entry point index.html (atau client/index.html / server entrypoint) tidak ditemukan.');
    } else if (indexFile && indexFile.content.includes('<!-- carmen:blank-starter -->')) {
      issues.push(`${indexFile.path} masih berupa template kosong.`);
    } else if (indexFile) {
      checks.push(`${indexFile.path} OK (${indexFile.content.length} byte)`);
    } else {
      checks.push('Backend-only entrypoint terdeteksi');
    }

    const pkgFile = files.find((f) => f.path === 'package.json');
    if (pkgFile) {
      try {
        const parsedPkg = JSON.parse(pkgFile.content) as { name?: string; scripts?: Record<string, string> };
        checks.push(`package.json valid (scripts: ${Object.keys(parsedPkg.scripts || {}).join(', ') || 'none'})`);
      } catch (err) {
        issues.push(`package.json tidak valid: ${err instanceof Error ? err.message : 'JSON parse error'}`);
      }
    }

    const schemaFile = files.find((f) => f.path === 'schema.sql');
    if (schemaFile) {
      const sync = await projectRuntime.syncSchemaAsync(projectId);
      if (!sync.ok) {
        issues.push(`schema.sql error: ${sync.error || 'gagal sinkronisasi SQLite'}`);
      } else {
        checks.push('schema.sql sinkron dengan SQLite');
      }
    }

    // Check for accidental plaintext secret patterns in generated project files
    const secretPattern = /\b(sk-ant-[a-zA-Z0-9_-]{16,}|sk-or-v1-[a-zA-Z0-9]{16,}|AIza[0-9A-Za-z_-]{25,}|gsk_[a-zA-Z0-9]{20,}|coa_[a-f0-9]{24,})\b/;
    for (const f of files) {
      if (secretPattern.test(f.content)) {
        issues.push(`Terdeteksi potensi API key plaintext di ${f.path} — segera hapus.`);
      }
    }

    const lastErr = projectRuntime.getLastError(projectId);
    if (lastErr) {
      issues.push(`Error runtime/preview terakhir: ${lastErr}`);
    }

    const ok = issues.length === 0;
    const summary = [
      ok ? 'VALIDASI PROYEK LULUS.' : `VALIDASI PROYEK MENEMUKAN ${issues.length} MASALAH:`,
      ...issues.map((i) => `- [ERROR] ${i}`),
      ...checks.map((c) => `- [OK] ${c}`),
    ].join('\n');

    return {
      ok,
      target: 'project',
      result: summary,
      mutated: false,
      isVerificationCmd: true,
    };
  }

  if (name === 'inspect_dependencies') {
    const pkgRow = await asyncDb.get<{ content: string }>(
      'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      'package.json'
    );
    if (!pkgRow) {
      return {
        ok: true,
        target: 'package.json',
        result: 'Proyek ini belum memiliki package.json (aplikasi web statis / vanilla).',
        mutated: false,
      };
    }
    try {
      const parsed = JSON.parse(pkgRow.content) as {
        name?: string;
        version?: string;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const scripts = parsed.scripts || {};
      const deps = Object.entries(parsed.dependencies || {}).map(([k, v]) => `${k}@${v}`);
      const devDeps = Object.entries(parsed.devDependencies || {}).map(([k, v]) => `${k}@${v}`);
      const riskyHooks: string[] = [];
      for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
        const val = scripts[hook];
        if (val && /(curl|wget|bash|sh\s+-c|powershell|nc\s|rm\s+-rf)/i.test(val)) {
          riskyHooks.push(`${hook}: ${val}`);
        }
      }
      const report = [
        `Paket: ${parsed.name || '(tanpa nama)'}@${parsed.version || '0.0.0'}`,
        `Scripts: ${Object.keys(scripts).join(', ') || '(tidak ada)'}`,
        `Dependencies (${deps.length}): ${deps.join(', ') || '(kosong)'}`,
        `DevDependencies (${devDeps.length}): ${devDeps.join(', ') || '(kosong)'}`,
        riskyHooks.length > 0
          ? `PERINGATAN KEAMANAN lifecycle script: ${riskyHooks.join('; ')}`
          : 'Audit lifecycle script: aman.',
      ].join('\n');
      return { ok: riskyHooks.length === 0, target: 'package.json', result: report, mutated: false };
    } catch (err) {
      return {
        ok: false,
        target: 'package.json',
        result: `package.json tidak valid: ${err instanceof Error ? err.message : 'JSON parse error'}`,
        mutated: false,
      };
    }
  }

  if (name === 'workspace_diff') {
    const current = await captureWorkspaceSnapshotMapAsync(projectId);
    const latestVer = await asyncDb.get<{ label: string; snapshot_json: unknown }>(
      'SELECT label, snapshot_json FROM project_versions WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      projectId
    );
    const base: Record<string, string> = latestVer
      ? (await hydrateVersionSnapshotAsync(projectId, latestVer.snapshot_json)) || {}
      : {};
    const allPaths = Array.from(new Set([...Object.keys(base), ...Object.keys(current)])).sort();
    const lines: string[] = [];
    for (const p of allPaths) {
      if (!(p in base)) lines.push(`A  ${p} (+${current[p].length} chars)`);
      else if (!(p in current)) lines.push(`D  ${p}`);
      else if (base[p] !== current[p]) {
        const delta = current[p].length - base[p].length;
        lines.push(`M  ${p} (${delta >= 0 ? '+' : ''}${delta} chars)`);
      }
    }
    return {
      ok: true,
      target: latestVer?.label || 'baseline',
      result: lines.length > 0 ? lines.join('\n') : 'Tidak ada perubahan dibandingkan snapshot terakhir.',
      mutated: false,
    };
  }

  if (name === 'rollback_checkpoint') {
    const checkpoint = getPreTurnCheckpoint(projectId);
    if (!checkpoint) {
      return {
        ok: false,
        target: 'checkpoint',
        result: 'Tidak ada checkpoint pra-giliran yang tersedia untuk dipulihkan.',
        mutated: false,
      };
    }
    await restoreWorkspaceSnapshotMapAsync(projectId, checkpoint);
    return {
      ok: true,
      target: 'checkpoint',
      result: `Workspace dipulihkan ke checkpoint pra-giliran (${Object.keys(checkpoint).length} file).`,
      mutated: true,
    };
  }

  if (name === 'read_logs') {
    const logs = (await projectRuntime.getLogsAsync(projectId)).slice(-30);
    const out = logs.map((l) => `[${l.timestamp}] [${l.process}:${l.level}] ${l.message}`).join('\n');
    return { ok: true, target: 'terminal', result: out || '(tidak ada log)', mutated: false };
  }

  if (name === 'query_code_index') {
    const query = typeof safeArgs.query === 'string' ? safeArgs.query.trim() : '';
    const rawKind = typeof safeArgs.kind === 'string' ? safeArgs.kind.trim().toLowerCase() : 'all';
    const allowedKinds = new Set<CodeIndexQueryKind>([
      'all', 'symbol', 'route', 'table', 'dependency', 'call', 'type', 'package', 'impact',
    ]);
    const kind: CodeIndexQueryKind = allowedKinds.has(rawKind as CodeIndexQueryKind)
      ? (rawKind as CodeIndexQueryKind)
      : 'all';
    let codeIndex;
    try {
      codeIndex = await refreshProjectCodeIndexAsync(projectId, activeSecrets, { signal, timeoutMs: 8000 });
    } catch {
      // Fallback safely to previously persisted index if incremental refresh failed or timed out
      codeIndex = (await getEngineeringMemoryAsync(projectId)).codeIndex;
    }
    const hits = queryCodeIndex(codeIndex, query, kind);
    const summary =
      hits.length > 0
        ? hits.map((h) => `[${h.kind}] ${h.file} -> ${h.detail}`).join('\n')
        : `Tidak ada kecocokan untuk "${query}" (${kind}) pada ${codeIndex.fileCount} file terindeks.`;
    return { ok: true, target: query || kind, result: summary, mutated: false };
  }

  if (name === 'inspect_runtime') {
    await projectRuntime.ensureReadyAsync(projectId);
    const entryHealth = await inspectPreviewEntryHealth(projectId).catch((err) => ({
      ok: false,
      installing: false,
      error: err instanceof Error ? err.message : 'Preview health check failed',
    }));
    const hasBackend = await backendRuntimeManager.hasRunnableBackend(projectId);
    const curBackend = backendRuntimeManager.getStatus(projectId);
    const backendStatus =
      hasBackend && curBackend.status === 'running'
        ? await backendRuntimeManager.checkHealth(projectId)
        : curBackend;
    const tables = await projectRuntime.inspectDatabaseAsync(projectId).catch(() => []);
    const lastError = projectRuntime.getLastError(projectId);
    const previewDetail = entryHealth.ok
      ? 'OK'
      : `ERROR (${entryHealth.error || (entryHealth.installing ? 'installing dependencies' : 'unhealthy')})`;
    const report = [
      `Preview entry: ${previewDetail}`,
      `Backend kustom: ${hasBackend ? `${backendStatus.status} (healthy=${backendStatus.healthy}, entry=${backendStatus.entryPoint || 'n/a'})` : 'tidak ada'}`,
      `Tabel SQLite aktif (${tables.length}): ${tables.length > 0 ? tables.map((t) => `${t.name}(${t.rows.length})`).join(', ') : '(kosong)'}`,
      `Error runtime terakhir: ${lastError ? scrubSecrets(lastError, activeSecrets) : 'tidak ada'}`,
    ].join('\n');
    return { ok: Boolean(entryHealth.ok && !lastError), target: 'runtime', result: report, mutated: false };
  }

  if (name === 'verify_browser') {
    const routePath = typeof safeArgs.route_path === 'string' ? safeArgs.route_path.trim() : '/';
    const captureScreenshot = safeArgs.capture_screenshot === true;
    const report = await verifyProjectInBrowserAsync(projectId, {
      routePath,
      captureScreenshot,
      activeSecrets,
      signal,
    });
    const formatted = formatBrowserVerificationReportForAgent(report);
    return {
      ok: report.status === 'PASS',
      target: report.routePath || '/',
      result: formatted,
      mutated: false,
      isVerificationCmd: true,
    };
  }

  if (name === 'check_migrations') {
    const schemaRow = await asyncDb.get<{ content: string }>(
      'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      'schema.sql'
    );
    if (!schemaRow?.content?.trim()) {
      return {
        ok: true,
        target: 'schema.sql',
        result: 'Tidak ada file schema.sql pada proyek ini.',
        mutated: false,
      };
    }
    const safety = validateSqlSchemaSafe(schemaRow.content);
    if (!safety.safe) {
      return {
        ok: false,
        target: 'schema.sql',
        result: `schema.sql ditolak oleh kebijakan keamanan: ${safety.reason}`,
        mutated: false,
        errorClass: 'permission',
      };
    }
    const destructiveMatch = schemaRow.content.match(/\b(DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE\s+TABLE)\b/i);
    const declaredTables = extractSqlTablesFromContent(schemaRow.content);
    const liveTables = await projectRuntime.inspectDatabaseAsync(projectId).catch(() => []);
    const liveNames = new Set(liveTables.map((t) => t.name.toLowerCase()));
    const pendingTables = declaredTables.filter((t) => !liveNames.has(t.name.toLowerCase())).map((t) => t.name);
    const lines = [
      `Keamanan schema.sql: AMAN`,
      `DDL destruktif: ${destructiveMatch ? `TERDETEKSI (${destructiveMatch[1]}) — gunakan migrasi aditif tanpa DROP destruktif` : 'tidak ada (aditif aman)'}`,
      `Tabel dideklarasikan (${declaredTables.length}): ${declaredTables.map((t) => `${t.name}[${t.columns.length} kolom]`).join(', ') || '(tidak ada)'}`,
      `Tabel aktif di SQLite (${liveTables.length}): ${liveTables.map((t) => `${t.name}(${t.rows.length} baris)`).join(', ') || '(belum tersinkron)'}`,
      ...(pendingTables.length > 0 ? [`Tabel belum tersinkron: ${pendingTables.join(', ')} (jalankan db:sync)`] : ['Sinkronisasi tabel: sesuai']),
    ];
    return {
      ok: !destructiveMatch,
      target: 'schema.sql',
      result: lines.join('\n'),
      mutated: false,
    };
  }

  if (name === 'web_search') {
    const query = String(safeArgs.query || '').trim();
    const safeTarget = scrubSecrets(query, activeSecrets);
    const maxResults = typeof safeArgs.max_results === 'number' ? safeArgs.max_results : undefined;

    if (webOptions?.budget) {
      const slot = webOptions.budget.tryConsume('web_search');
      if (!slot.ok) {
        return {
          ok: false,
          target: safeTarget,
          result: slot.error,
          mutated: false,
          errorClass: 'permission',
        };
      }
    }

    try {
      const results = await webSearch(query, {
        maxResults,
        provider: webOptions?.provider,
        signal,
        activeSecrets,
        lookupFn: webOptions?.network?.lookupFn,
        transportFn: webOptions?.network?.transportFn,
        timeoutMs: webOptions?.network?.timeoutMs,
        maxRedirects: webOptions?.network?.maxRedirects,
      });
      return {
        ok: true,
        target: safeTarget,
        result: formatWebSearchToolOutput(query, results, activeSecrets),
        mutated: false,
      };
    } catch (err) {
      const message = scrubSecrets(err instanceof Error ? err.message : String(err), activeSecrets);
      const errorClass: AgentErrorClass = err instanceof WebToolError ? err.errorClass : 'transient';
      return {
        ok: false,
        target: safeTarget,
        result: message,
        mutated: false,
        errorClass,
      };
    }
  }

  if (name === 'web_fetch') {
    const rawUrl = String(safeArgs.url || '').trim();
    const safeTarget = scrubSecrets(rawUrl, activeSecrets);
    const maxChars = typeof safeArgs.max_chars === 'number' ? safeArgs.max_chars : undefined;

    if (webOptions?.budget) {
      const slot = webOptions.budget.tryConsume('web_fetch');
      if (!slot.ok) {
        return {
          ok: false,
          target: safeTarget,
          result: slot.error,
          mutated: false,
          errorClass: 'permission',
        };
      }
    }

    try {
      const fetched = await webFetch(rawUrl, {
        maxChars,
        signal,
        activeSecrets,
        lookupFn: webOptions?.network?.lookupFn,
        transportFn: webOptions?.network?.transportFn,
        timeoutMs: webOptions?.network?.timeoutMs,
        maxRedirects: webOptions?.network?.maxRedirects,
      });
      return {
        ok: true,
        target: scrubSecrets(fetched.finalUrl, activeSecrets),
        result: formatWebFetchToolOutput(fetched, activeSecrets),
        mutated: false,
      };
    } catch (err) {
      const message = scrubSecrets(err instanceof Error ? err.message : String(err), activeSecrets);
      const errorClass: AgentErrorClass = err instanceof WebToolError ? err.errorClass : 'transient';
      return {
        ok: false,
        target: safeTarget,
        result: message,
        mutated: false,
        errorClass,
      };
    }
  }

  if (name.startsWith('mcp__')) {
    const mcpRes = await callApprovedMcpToolAsync({
      projectId,
      fullToolName: name,
      args: safeArgs,
      activeSecrets,
      signal,
      deps: webOptions?.mcpDeps,
    });
    return {
      ok: mcpRes.ok,
      target: name,
      result: mcpRes.result,
      mutated: false,
      ...(mcpRes.errorClass ? { errorClass: mcpRes.errorClass } : {}),
    };
  }

  return { ok: false, target: name, result: `Tool tidak dikenal: ${name}`, mutated: false };
}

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

export const MODEL_REQUEST_TIMEOUT_MS = 120_000;
export const NO_WRITE_RETRY_PROMPT =
  'Kamu belum menulis file apa pun. Panggil write_file sekarang untuk membuat aplikasi yang diminta.';
export const NO_CHANGE_WARNING_TEXT =
  'AI tidak menghasilkan perubahan. Coba model lain atau ulangi perintah.';

const SYSTEM_NOISE_PATTERNS =
  /^(?:\[HTTP \d+\]|Key ditolak oleh provider|Kuota (?:atau saldo kredit|akun) provider|Batas permintaan \(rate limit\) provider|Model tidak ditemukan pada provider|Layanan provider sedang tidak tersedia|Permintaan ke model melebihi batas waktu|Konteks percakapan melebihi kapasitas model)/i;

export function truncateSafeForPrompt(text: string, maxChars = 3000): string {
  const input = String(text || '');
  if (input.length <= maxChars) return input;
  let cut = input.slice(0, maxChars).trimEnd();
  const fenceCount = (cut.match(/```/g) || []).length;
  if (fenceCount % 2 === 1) {
    cut += '\n```';
  }
  return `${cut}\n...[riwayat dipotong]`;
}

function buildRecentHistoryFromRows(
  rows: Array<{ id: string; role: string; content: string; tool_events_json?: unknown }>,
  maxCharsPerMessage = 3000
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const out: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const h of rows.reverse()) {
    const role: 'user' | 'assistant' = h.role === 'assistant' ? 'assistant' : 'user';
    const rawContent = String(h.content || '').trim();
    const parsedRaw = parseJsonColumn<unknown>(h.tool_events_json, []);
    const parsedEvents: ToolActionEvent[] = Array.isArray(parsedRaw) ? (parsedRaw as ToolActionEvent[]) : [];

    const hasSuccessfulTool = parsedEvents.some((e) => e.status === 'success');
    if (role === 'assistant' && !hasSuccessfulTool) {
      if (
        !rawContent ||
        rawContent === NO_CHANGE_WARNING_TEXT ||
        rawContent === 'Generasi dihentikan oleh pengguna.' ||
        rawContent === 'Tidak ada respons teks dari model.' ||
        SYSTEM_NOISE_PATTERNS.test(rawContent)
      ) {
        continue;
      }
    }

    let combined = rawContent;
    if (role === 'assistant' && parsedEvents.length > 0) {
      const compactSummary = parsedEvents
        .slice(0, 8)
        .map((e) => `${e.tool}(${String(e.target || '').slice(0, 40)}):${e.status}`)
        .join(', ');
      const extra = parsedEvents.length > 8 ? `, +${parsedEvents.length - 8} lagi` : '';
      const actionLine = `[Aksi sebelumnya: ${compactSummary}${extra}]`;
      combined = combined ? `${combined}\n${actionLine}` : actionLine;
    }

    if (!combined) continue;
    out.push({
      role,
      content: Number.isFinite(maxCharsPerMessage)
        ? truncateSafeForPrompt(combined, maxCharsPerMessage)
        : combined,
    });
  }
  return out;
}

export function getRecentHistoryForPrompt(
  projectId: string,
  excludeMessageId: string,
  limit = 16,
  maxCharsPerMessage = 3000
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const rows = db
    .prepare(
      'SELECT id, role, content, tool_events_json FROM messages WHERE project_id = ? AND id != ? ORDER BY created_at DESC, rowid DESC LIMIT ?'
    )
    .all(projectId, excludeMessageId, limit) as Array<{
    id: string;
    role: string;
    content: string;
    tool_events_json?: unknown;
  }>;
  return buildRecentHistoryFromRows(rows, maxCharsPerMessage);
}

export async function getRecentHistoryForPromptAsync(
  projectId: string,
  excludeMessageId: string,
  limit = 16,
  maxCharsPerMessage = 3000
): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
  const rows = await asyncDb.all<{
    id: string;
    role: string;
    content: string;
    tool_events_json?: unknown;
  }>(
    'SELECT id, role, content, tool_events_json FROM messages WHERE project_id = ? AND id != ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
    projectId,
    excludeMessageId,
    limit
  );
  return buildRecentHistoryFromRows(rows, maxCharsPerMessage);
}

function sanitizeToolCallId(rawId: string | undefined, idx: number): string {
  const cleaned = String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return cleaned || `tc_${idx}`;
}

function flattenAssistantToolCallsText(m: AdapterMessage): string {
  const calls = m.toolCalls || [];
  const callSummary = calls
    .map((tc) => `${tc.name}(${JSON.stringify(tc.arguments || {}).slice(0, 140)})`)
    .join('; ');
  const prefix = m.content?.trim() ? `${m.content.trim()}\n` : '';
  return `${prefix}[Memanggil tool: ${callSummary}]`;
}

/**
 * Normalizes conversation messages for a specific target provider route:
 * - Preserves native toolCalls/tool responses only when target supports tools AND provider matches.
 * - Converts foreign/unsupported tool exchanges into readable user/assistant text so Gemini doesn't fail
 *   on missing thoughtSignature and OpenAI/Anthropic don't fail on mismatched tool_call_id.
 * - Sanitizes toolCall IDs, strips leading non-user messages, drops empties, and enforces clean role grouping.
 */
export function normalizeMessagesForRoute(params: {
  messages: AdapterMessage[];
  targetProvider: ProviderType;
  targetModel?: string;
  supportsTools: boolean;
}): AdapterMessage[] {
  const { messages, targetProvider, targetModel, supportsTools } = params;
  const intermediate: AdapterMessage[] = [];
  let activeToolIdMap = new Map<string, string>();
  const usedCleanIds = new Set<string>();
  let fallbackCounter = 0;

  for (const m of messages) {
    if (m.role === 'system') continue;

    if (m.role === 'assistant') {
      if (m.toolCalls && m.toolCalls.length > 0) {
        const providerMatches = m.toolCalls.every((tc) => !tc.provider || tc.provider === targetProvider);
        const modelMatches = !targetModel || m.toolCalls.every((tc) => !tc.model || tc.model === targetModel);
        const canKeepNative = supportsTools && providerMatches && modelMatches;

        if (canKeepNative) {
          activeToolIdMap = new Map<string, string>();
          const sanitizedCalls = m.toolCalls.map((tc) => {
            fallbackCounter += 1;
            const origKey = tc.id || `__idx_${fallbackCounter}`;
            let cleanId = sanitizeToolCallId(tc.id, fallbackCounter);
            if (usedCleanIds.has(cleanId)) {
              const suffix = `_${fallbackCounter}`;
              cleanId = `${cleanId.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
            }
            usedCleanIds.add(cleanId);
            activeToolIdMap.set(origKey, cleanId);
            return {
              ...tc,
              id: cleanId,
            };
          });
          intermediate.push({
            role: 'assistant',
            content: m.content || '',
            toolCalls: sanitizedCalls,
          });
        } else {
          activeToolIdMap.clear();
          intermediate.push({
            role: 'assistant',
            content: flattenAssistantToolCallsText(m),
          });
        }
      } else {
        activeToolIdMap.clear();
        if (m.content && m.content.trim()) {
          intermediate.push({ role: 'assistant', content: m.content });
        }
      }
      continue;
    }

    if (m.role === 'tool') {
      const providerMatches = !m.toolProvider || m.toolProvider === targetProvider;
      const modelMatches = !targetModel || !m.toolModel || m.toolModel === targetModel;
      const mappedId = m.toolCallId ? activeToolIdMap.get(m.toolCallId) : undefined;
      if (supportsTools && providerMatches && modelMatches && mappedId) {
        intermediate.push({
          role: 'tool',
          toolCallId: mappedId,
          toolName: m.toolName,
          toolProvider: m.toolProvider,
          toolModel: m.toolModel,
          content: m.content || '(kosong)',
        });
      } else {
        const label = m.toolName || 'tool';
        intermediate.push({
          role: 'user',
          content: `[Hasil tool ${label}: ${m.content || '(kosong)'}]`,
        });
      }
      continue;
    }

    // User message
    activeToolIdMap.clear();
    if ((m.content && m.content.trim()) || (m.imageBase64 && m.imageMimeType)) {
      intermediate.push({
        role: 'user',
        content: m.content || '',
        ...(m.imageBase64 && m.imageMimeType ? { imageBase64: m.imageBase64, imageMimeType: m.imageMimeType } : {}),
      });
    }
  }

  // Ensure every kept assistant toolCalls block has matching tool responses for EVERY tool call ID directly after it;
  // otherwise flatten its toolCalls into plain text and convert trailing partial tool messages into text blocks.
  for (let i = 0; i < intermediate.length; i += 1) {
    const cur = intermediate[i];
    if (cur.role === 'assistant' && cur.toolCalls && cur.toolCalls.length > 0) {
      const expectedIds = new Set(cur.toolCalls.map((tc) => tc.id));
      const matchedIds = new Set<string>();
      let j = i + 1;
      while (j < intermediate.length && intermediate[j].role === 'tool') {
        const tid = intermediate[j].toolCallId;
        if (tid && expectedIds.has(tid)) {
          matchedIds.add(tid);
        }
        j += 1;
      }
      if (matchedIds.size < expectedIds.size) {
        intermediate[i] = {
          role: 'assistant',
          content: flattenAssistantToolCallsText(cur),
        };
        for (let k = i + 1; k < j; k += 1) {
          const tm = intermediate[k];
          const label = tm.toolName || 'tool';
          intermediate[k] = {
            role: 'user',
            content: `[Hasil tool ${label}: ${tm.content || '(kosong)'}]`,
          };
        }
      }
    }
  }

  // Strip leading non-user messages so the first turn is always user
  while (intermediate.length > 0 && intermediate[0].role !== 'user') {
    intermediate.shift();
  }

  // Merge consecutive user or plain assistant messages so strict alternating providers (Anthropic/Gemini) accept history cleanly
  const merged: AdapterMessage[] = [];
  for (const m of intermediate) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === 'user' && m.role === 'user') {
      prev.content = [prev.content, m.content].filter((s) => Boolean(s && s.trim())).join('\n\n');
      if (!prev.imageBase64 && m.imageBase64 && m.imageMimeType) {
        prev.imageBase64 = m.imageBase64;
        prev.imageMimeType = m.imageMimeType;
      }
      continue;
    }
    if (
      prev &&
      prev.role === 'assistant' &&
      m.role === 'assistant' &&
      (!prev.toolCalls || prev.toolCalls.length === 0) &&
      (!m.toolCalls || m.toolCalls.length === 0)
    ) {
      prev.content = [prev.content, m.content].filter((s) => Boolean(s && s.trim())).join('\n\n');
      continue;
    }
    merged.push({ ...m });
  }

  return merged;
}

export function estimateMessagesChars(systemPrompt: string, messages: AdapterMessage[]): number {
  let total = systemPrompt.length;
  for (const m of messages) {
    total += (m.content || '').length;
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        total += tc.name.length + JSON.stringify(tc.arguments || {}).length;
      }
    }
  }
  return total;
}

/**
 * Lossless token optimizer for multi-step agent loop history:
 * 1) Folds older `read_file(path)` outputs once a newer `read_file`/`write_file`/`edit_file` touched the same path.
 * 2) Folds large `write_file` content payloads (>2 KB) in assistant tool calls older than the 2 most recent tool turns
 *    (the file is already saved on disk and can be re-read via `read_file` if needed).
 * 3) Folds superseded verification failure outputs once a newer call to the same verification tool succeeded.
 */
export function optimizeLoopMessagesForTokens(messages: AdapterMessage[]): AdapterMessage[] {
  if (messages.length < 4) return messages;

  // Map toolCallId -> { name, path } and find latest index touching each path + latest passing verification index
  const callMetaById = new Map<string, { name: string; path: string; msgIdx: number }>();
  const latestTouchByPath = new Map<string, number>();
  const latestPassByVerifyTool = new Map<string, number>();
  const assistantToolTurnIndices: number[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      assistantToolTurnIndices.push(i);
      for (const tc of m.toolCalls) {
        const pathArg = typeof tc.arguments?.path === 'string' ? tc.arguments.path.trim() : '';
        callMetaById.set(tc.id, { name: tc.name, path: pathArg, msgIdx: i });
        if (pathArg && (tc.name === 'read_file' || tc.name === 'write_file' || tc.name === 'edit_file')) {
          latestTouchByPath.set(pathArg, i);
        }
      }
    } else if (
      m.role === 'tool' &&
      (m.toolName === 'validate_project' || m.toolName === 'build_project' || m.toolName === 'run_tests') &&
      !/gagal|failed|error|\bnot ok \d+\b|\bFAIL\b|exit code [1-9]/i.test(m.content || '')
    ) {
      latestPassByVerifyTool.set(m.toolName, i);
    }
  }

  const recentAssistantCutoffIdx =
    assistantToolTurnIndices.length > 2
      ? assistantToolTurnIndices[assistantToolTurnIndices.length - 2]
      : -1;

  return messages.map((m, idx) => {
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0 && idx < recentAssistantCutoffIdx) {
      let changed = false;
      const foldedCalls = m.toolCalls.map((tc) => {
        if (tc.name === 'write_file' && typeof tc.arguments?.content === 'string' && tc.arguments.content.length > 2000) {
          changed = true;
          const filePath = typeof tc.arguments.path === 'string' ? tc.arguments.path : 'file';
          return {
            ...tc,
            arguments: {
              ...tc.arguments,
              content: `[Konten ${tc.arguments.content.length} karakter sudah ditulis ke ${filePath}; gunakan read_file bila perlu memeriksa ulang]`,
            },
          };
        }
        return tc;
      });
      return changed ? { ...m, toolCalls: foldedCalls } : m;
    }

    if (m.role === 'tool' && m.toolCallId) {
      const meta = callMetaById.get(m.toolCallId);
      if (meta && meta.name === 'read_file' && meta.path && (m.content || '').length > 400) {
        const latestIdx = latestTouchByPath.get(meta.path);
        if (latestIdx !== undefined && latestIdx > meta.msgIdx) {
          return {
            ...m,
            content: `[Hasil read_file(${meta.path}) lama (${m.content.length} chars) telah digantikan oleh pembacaan/edit terbaru di konteks.]`,
          };
        }
      }
      if (
        (m.toolName === 'validate_project' || m.toolName === 'build_project' || m.toolName === 'run_tests') &&
        (m.content || '').length > 500
      ) {
        const passIdx = latestPassByVerifyTool.get(m.toolName);
        if (passIdx !== undefined && passIdx > idx) {
          return {
            ...m,
            content: `[Log ${m.toolName} sebelumnya (${m.content.length} chars) sudah teratasi oleh verifikasi terbaru yang lulus.]`,
          };
        }
      }
    }

    return m;
  });
}

export function compactLoopMessages(messages: AdapterMessage[], maxContentChars = 140_000): AdapterMessage[] {
  const cloned = messages.map((m) => ({ ...m }));
  const preserveTailCount = 4;
  const compactLimit = Math.max(0, cloned.length - preserveTailCount);

  const countAll = (arr: AdapterMessage[]) =>
    arr.reduce((sum, m) => sum + (m.content || '').length + (m.toolCalls ? JSON.stringify(m.toolCalls).length : 0), 0);

  if (countAll(cloned) <= maxContentChars) return cloned;

  // Collect structured context before compacting/dropping older turns (A6)
  const firstUserGoal = cloned.find((m) => m.role === 'user')?.content?.trim().slice(0, 320) || '';
  const touchedFiles = new Set<string>();
  const toolSummarySet = new Set<string>();
  let lastErrorSnippet = '';
  for (const m of cloned) {
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        const pathArg = typeof tc.arguments?.path === 'string' ? tc.arguments.path : '';
        if (pathArg) touchedFiles.add(pathArg);
        toolSummarySet.add(pathArg ? `${tc.name}(${pathArg})` : tc.name);
      }
    }
    if (
      (m.role === 'tool' || (m.role === 'user' && /^\[Hasil /i.test(m.content || ''))) &&
      /\b(error|gagal|failed|exception|syntaxerror|typeerror)\b/i.test(m.content || '')
    ) {
      lastErrorSnippet = (m.content || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    }
  }

  // Pass 1: compact older tool results & structured tool-result user blocks
  for (let i = 0; i < compactLimit; i += 1) {
    const m = cloned[i];
    if (m.role === 'tool' && m.content.length > 420) {
      m.content = `[Ringkasan hasil ${m.toolName || 'tool'} (${m.content.length} chars): ${m.content.slice(0, 260)}...]`;
    } else if (m.role === 'user' && m.content.length > 700 && /^\[Hasil /i.test(m.content)) {
      m.content = `[Ringkasan hasil aksi (${m.content.length} chars): ${m.content.slice(0, 320)}...]`;
    } else if (m.role === 'assistant' && m.content.length > 1500) {
      m.content = truncateSafeForPrompt(m.content, 1200);
    }
  }

  if (countAll(cloned) <= maxContentChars) return cloned;

  // Pass 2: trim remaining tool contents (except the very last message)
  for (let i = 0; i < cloned.length - 1; i += 1) {
    const m = cloned[i];
    if (m.role === 'tool' && m.content.length > 220) {
      m.content = `[Hasil ${m.toolName || 'tool'} dipadatkan: ${m.content.slice(0, 160)}...]`;
    } else if (m.role === 'user' && m.content.length > 1200 && i > 0) {
      m.content = truncateSafeForPrompt(m.content, 900);
    }
  }

  // Pass 3: drop oldest middle messages while injecting a single structured summary preserving goal, files, & last error
  let droppedCount = 0;
  while (cloned.length > 3 && countAll(cloned) > maxContentChars) {
    const head = cloned[1];
    let removeCount = 1;
    if (head.role === 'assistant' && head.toolCalls && head.toolCalls.length > 0) {
      // Drop the assistant tool-call message together with all its matching tool results atomically
      while (cloned[1 + removeCount] && cloned[1 + removeCount].role === 'tool') removeCount += 1;
    }
    if (removeCount < 1 || cloned.length - removeCount < 2) break;
    cloned.splice(1, removeCount);
    droppedCount += removeCount;
    // Never leave an orphan tool result at index 1
    while (cloned.length > 2 && cloned[1]?.role === 'tool') {
      cloned.splice(1, 1);
      droppedCount += 1;
    }
  }

  if (droppedCount > 0) {
    const summaryLines = ['[Ringkasan Konteks Terpadatkan]'];
    if (firstUserGoal) summaryLines.push(`Tujuan awal: ${firstUserGoal}`);
    if (touchedFiles.size > 0) summaryLines.push(`File disentuh: ${Array.from(touchedFiles).slice(0, 25).join(', ')}`);
    if (toolSummarySet.size > 0) summaryLines.push(`Aksi sebelumnya (${droppedCount} pesan dipadatkan): ${Array.from(toolSummarySet).slice(0, 16).join(', ')}`);
    if (lastErrorSnippet) summaryLines.push(`Error terakhir: ${lastErrorSnippet}`);
    const summaryMsg: AdapterMessage = {
      role: 'user',
      content: summaryLines.join('\n'),
    };
    if (cloned.length >= 1) {
      cloned.splice(1, 0, summaryMsg);
    } else {
      cloned.push(summaryMsg);
    }
  }

  return cloned;
}

class StructuredActionStreamFilter {
  private buffer = '';
  private state: 'normal' | 'in_open_tag' | 'in_body' = 'normal';

  push(chunk: string): string {
    if (!chunk) return '';
    this.buffer += chunk;
    let out = '';

    while (this.buffer.length > 0) {
      if (this.state === 'normal') {
        const lower = this.buffer.toLowerCase();
        const idx = lower.indexOf('<carmen_action');
        if (idx === -1) {
          // Hold back trailing potential prefix of '<carmen_action'
          const lastLt = this.buffer.lastIndexOf('<');
          if (lastLt !== -1 && '<carmen_action'.startsWith(lower.slice(lastLt))) {
            out += this.buffer.slice(0, lastLt);
            this.buffer = this.buffer.slice(lastLt);
          } else {
            out += this.buffer;
            this.buffer = '';
          }
          break;
        }
        out += this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx);
        this.state = 'in_open_tag';
        continue;
      }

      if (this.state === 'in_open_tag') {
        let quoteChar: '"' | "'" | null = null;
        let gtIdx = -1;
        for (let k = 0; k < this.buffer.length; k += 1) {
          const ch = this.buffer[k];
          if (quoteChar) {
            if (ch === quoteChar) quoteChar = null;
            continue;
          }
          if (ch === '"' || ch === "'") {
            quoteChar = ch;
            continue;
          }
          if (ch === '>') {
            gtIdx = k;
            break;
          }
        }
        if (gtIdx === -1) break;
        const isSelfClosing = gtIdx > 0 && this.buffer[gtIdx - 1] === '/';
        this.buffer = this.buffer.slice(gtIdx + 1);
        this.state = isSelfClosing ? 'normal' : 'in_body';
        continue;
      }

      // state === 'in_body'
      const lower = this.buffer.toLowerCase();
      const closeTag = '</carmen_action>';
      const closeIdx = lower.indexOf(closeTag);
      if (closeIdx === -1) {
        if (this.buffer.length > closeTag.length) {
          this.buffer = this.buffer.slice(this.buffer.length - closeTag.length);
        }
        break;
      }
      this.buffer = this.buffer.slice(closeIdx + closeTag.length);
      this.state = 'normal';
    }

    return out;
  }

  flush(): string {
    if (this.state === 'normal') {
      const rest = this.buffer;
      this.buffer = '';
      return rest;
    }
    this.buffer = '';
    return '';
  }
}

export interface RunAgentTurnParams {
  projectId: string;
  userId?: string;
  prompt: string;
  mode: 'build' | 'discuss';
  imageBase64?: string;
  imageMimeType?: string;
  adapterConfig: ProviderAdapterConfig;
  modelId: string;
  fallbackCandidates?: RouteCandidate[];
  sessionId?: string;
  maxSteps?: number;
  maxTurnTokens?: number;
  maxTurnDurationMs?: number;
  autoVerifyAfterMutation?: boolean;
  requestTimeoutMs?: number;
  skillMode?: SkillInvocationMode;
  requestedSkillNames?: string[];
  disableAllSkills?: boolean;
  approvedSkillPermissions?: Record<string, SkillPermission[]>;
  forceEmptySkills?: boolean;
  loadSkillOverride?: (slug: string) => Promise<SkillPackageRecord | null>;
  skillPreflightOverride?: () => Promise<SkillPreflightOutcome>;
  adapterOverride?: ReturnType<typeof getProviderAdapter>;
  adapterResolver?: (provider: ProviderAdapterConfig['provider']) => ReturnType<typeof getProviderAdapter>;
  healthMonitor?: ProviderHealthMonitor;
  signal?: AbortSignal;
  roleContext?: RoleExecutionGuardContext;
  emit: (event: string, payload: unknown) => void;
}

/**
 * Builds the budgeted Project Intelligence context appendix for the orchestrator prompt.
 * Automatically attempts a bounded incremental AST index refresh when cold, and falls back
 * gracefully to existing memory or empty context if indexing fails, cancels, or times out.
 */
export async function buildOrchestratorContextAppendixAsync(params: {
  projectId: string;
  query: string;
  targetFiles?: string[];
  errorOutput?: string | null;
  fileCountHint?: number;
  activeSecrets?: string[];
  maxChars?: number;
  signal?: AbortSignal;
  cachedMemory?: Awaited<ReturnType<typeof getEngineeringMemoryAsync>> | null;
}): Promise<{
  appendix: string;
  usedFallback: boolean;
  selectedFiles: string[];
  impactedPackages: string[];
  relatedTestFiles: string[];
  estimatedTokens: number;
  memory: Awaited<ReturnType<typeof getEngineeringMemoryAsync>>;
}> {
  const {
    projectId,
    query,
    targetFiles = [],
    errorOutput = null,
    fileCountHint = 0,
    activeSecrets = [],
    maxChars = 2400,
    signal,
    cachedMemory,
  } = params;

  let engMemory = cachedMemory ?? (await getEngineeringMemoryAsync(projectId));
  let usedFallback = false;

  if (engMemory.codeIndex.fileCount === 0 && fileCountHint > 0) {
    try {
      const refreshed = await refreshProjectCodeIndexAsync(projectId, activeSecrets, {
        signal,
        timeoutMs: 3000,
        preferredPaths: targetFiles,
      });
      engMemory = { ...engMemory, codeIndex: refreshed };
    } catch {
      usedFallback = true;
    }
  }

  if (
    engMemory.codeIndex.fileCount === 0 &&
    engMemory.decisions.length === 0 &&
    engMemory.errorFixes.length === 0
  ) {
    return {
      appendix: '',
      usedFallback: usedFallback || fileCountHint > 0,
      selectedFiles: [],
      impactedPackages: [],
      relatedTestFiles: [],
      estimatedTokens: 0,
      memory: engMemory,
    };
  }

  const retrieved = retrieveIntelligentContext(engMemory, {
    query,
    targetFiles,
    errorOutput,
    activeSecrets,
    maxChars,
    budget: {
      maxFiles: 10,
      maxSymbols: 36,
      maxTokensEstimated: Math.ceil(maxChars / 4),
      maxChars,
      maxDependencyDepth: 2,
    },
  });

  return {
    appendix: retrieved.text,
    usedFallback,
    selectedFiles: retrieved.selectedFiles.map((f) => f.file),
    impactedPackages: retrieved.impactedPackages,
    relatedTestFiles: retrieved.relatedTestFiles,
    estimatedTokens: retrieved.estimatedTokens,
    memory: engMemory,
  };
}

export async function runAgentTurn(params: RunAgentTurnParams): Promise<ChatMessage> {
  const {
    projectId,
    userId,
    prompt,
    mode,
    imageBase64,
    imageMimeType,
    adapterConfig,
    modelId,
    fallbackCandidates = [],
    sessionId = `sess_${crypto.randomUUID().slice(0, 12)}`,
    maxSteps: explicitMaxSteps,
    maxTurnTokens: explicitMaxTurnTokens,
    maxTurnDurationMs: explicitMaxTurnDurationMs,
    autoVerifyAfterMutation = true,
    requestTimeoutMs: explicitRequestTimeoutMs,
    skillMode = 'auto',
    requestedSkillNames,
    disableAllSkills = false,
    approvedSkillPermissions,
    forceEmptySkills = false,
    loadSkillOverride,
    skillPreflightOverride,
    adapterOverride,
    adapterResolver,
    healthMonitor = providerHealthMonitor,
    signal: externalSignal,
    roleContext,
    emit,
  } = params;

  const explicitPolicyOverrides = {
    ...(explicitMaxSteps !== undefined ? { maxSteps: explicitMaxSteps } : {}),
    ...(explicitMaxTurnTokens !== undefined ? { maxTurnTokens: explicitMaxTurnTokens } : {}),
    ...(explicitMaxTurnDurationMs !== undefined ? { maxTurnDurationMs: explicitMaxTurnDurationMs } : {}),
    ...(explicitRequestTimeoutMs !== undefined ? { requestTimeoutMs: explicitRequestTimeoutMs } : {}),
  };

  const project = await asyncDb.get<{ id: string; user_id: string; name: string; type: ProjectType; stack: string; rules: string }>(
    'SELECT id, user_id, name, type, stack, rules FROM projects WHERE id = ?',
    projectId
  );

  if (!project) {
    throw new Error('Proyek tidak ditemukan.');
  }
  if (userId && userId !== project.user_id) {
    throw new Error('Akses ditolak: pengguna tidak memiliki proyek ini.');
  }
  const effectiveUserId = userId || project.user_id;

  // Persist user message immediately
  const userMessageId = `msg_${crypto.randomUUID().slice(0, 10)}`;
  await asyncDb.run(
    `INSERT INTO messages (id, project_id, role, content, mode) VALUES (?, ?, 'user', ?, ?)`,
    userMessageId,
    projectId,
    prompt,
    mode
  );

  // Fase 1 Poin 5: Never spend AI tokens or mutate project code for sandbox/Docker/network/disk infrastructure errors
  // or for an imported project whose dependencies have not yet been installed.
  if (isFixWithAiPrompt(prompt)) {
    const errorPayload = stripFixWithAiPrefix(prompt);
    const infraClass = classifyInfrastructureError(errorPayload);
    let blockReason: string | null = null;
    if (infraClass.isInfrastructure) {
      blockReason =
        `[ERROR INFRASTRUKTUR: ${infraClass.code}] ${infraClass.userMessageId}\n\n` +
        `Kode proyek tidak diubah karena kegagalan berasal dari infrastruktur sandbox, bukan bug pada source code.`;
    } else {
      const isImportedProject =
        project.stack === 'Imported ZIP Project' ||
        project.stack === 'Imported GitHub Repository' ||
        Boolean(
          await asyncDb.get<{ project_id: string }>(
            'SELECT project_id FROM project_git_remotes WHERE project_id = ?',
            projectId
          )
        );
      if (isImportedProject) {
        const priorAssistantCount = await asyncDb.get<{ c: number | string }>(
          `SELECT COUNT(*) as c FROM messages WHERE project_id = ? AND role = 'assistant'`,
          projectId
        );
        const isUntouchedImport = Number(priorAssistantCount?.c ?? 0) === 0;
        const looksLikeMissingInstall =
          /\b(?:vite|tsc|tsx|next|nuxt|esbuild):\s*not found\b|exit\s+127|DEP_INSTALL_FAILED|Paket belum terpasang|Instalasi dependensi/i.test(
            errorPayload
          );
        if (isUntouchedImport && looksLikeMissingInstall) {
          const wsDir = getWorkspacePaths(projectId).workspaceDir;
          const depCheck = inspectMissingDependencies(wsDir);
          const missingAny =
            depCheck.missingPackages.length > 0
              ? depCheck.missingPackages
              : depCheck.allPackages.length > 0 && !fs.existsSync(path.join(wsDir, 'node_modules'))
                ? depCheck.allPackages
                : [];
          if (depCheck.hasPackageJson && missingAny.length > 0) {
            blockReason =
              `Proyek ini merupakan hasil impor yang dependensinya belum terpasang (${missingAny.slice(0, 6).join(', ')}` +
              `${missingAny.length > 6 ? `, +${missingAny.length - 6} lainnya` : ''}).\n\n` +
              `Auto-fix AI tidak dijalankan sebelum \`npm install\` + \`npm run build\` selesai tanpa kendala infrastruktur. ` +
              `Jalankan instalasi paket di tab Terminal lalu coba build kembali.`;
          }
        }
      }
    }

    if (blockReason) {
      const assistantMessageId = `msg_${crypto.randomUUID().slice(0, 10)}`;
      const createdAt = new Date().toISOString();
      await asyncDb.run(
        `INSERT INTO messages (id, project_id, role, content, mode, provider, model, tokens_in, tokens_out, estimated_cost_usd)
         VALUES (?, ?, 'assistant', ?, ?, ?, ?, 0, 0, 0)`,
        assistantMessageId,
        projectId,
        blockReason,
        mode,
        adapterConfig.provider,
        modelId
      );
      emit('status', { warning: blockReason.split('\n')[0] });
      emit('text_delta', { text: blockReason });
      const msg: ChatMessage = {
        id: assistantMessageId,
        projectId,
        role: 'assistant',
        content: blockReason,
        mode,
        plan: null,
        toolEvents: [],
        provider: adapterConfig.provider,
        model: modelId,
        tokensIn: 0,
        tokensOut: 0,
        estimatedCostUsd: 0,
        versionId: null,
        createdAt,
      };
      emit('done', { message: msg });
      return msg;
    }
  }

  // Race-free session registration: abort any previous session, wait briefly for teardown, and bind a unique sessionId
  const previousSession = activeSessions.get(projectId);
  stopAgentSession(projectId);
  if (previousSession) {
    await Promise.race([previousSession.settled, new Promise<void>((r) => setTimeout(r, 1500))]);
  }
  const turnStartedAtMs = Date.now();
  const abortController = new AbortController();
  let resolveSettled!: () => void;
  const settled = new Promise<void>((r) => {
    resolveSettled = r;
  });
  const onExternalAbort = () => {
    if (!abortController.signal.aborted) {
      abortController.abort(externalSignal?.reason || new Error('Sesi agen dibatalkan.'));
    }
  };
  if (externalSignal?.aborted) {
    onExternalAbort();
  } else if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  activeSessions.set(projectId, {
    sessionId,
    controller: abortController,
    startedAt: turnStartedAtMs,
    settled,
  });

  // Capture pre-turn workspace checkpoint for safe rollback in build mode (bounded LRU + TTL)
  let turnCheckpointEntry: PreTurnCheckpointEntry | null = null;
  let turnCheckpoint: Record<string, string> | null = null;

  try {
    if (mode === 'build') {
      turnCheckpoint = await captureWorkspaceSnapshotMapAsync(projectId);
      turnCheckpointEntry = setPreTurnCheckpoint(projectId, turnCheckpoint);
    }

  const fileRows = await asyncDb.all<{ path: string; content: string }>(
    'SELECT path, content FROM project_files WHERE project_id = ? ORDER BY path',
    projectId
  );
  const initialFilePaths = fileRows.map((f) => f.path);
  const indexContent = fileRows.find((f) => f.path === 'index.html')?.content || '';
  const isBlankStarter = !indexContent || indexContent.includes('<!-- carmen:blank-starter -->');
  const initialRuntimeError = projectRuntime.getLastError(projectId);
  const initialHandoff = await getProjectHandoffAsync(projectId);

  // Optional Dynamic Skill Intelligence Layer: discovery -> on-demand activation -> permission check -> composition.
  // Built-in Agent Core MUST proceed cleanly even if the skill system has 0 skills, is disabled, or throws.
  const skillTurnStartMs = Date.now();
  let skillPreflight: SkillPreflightOutcome;
  try {
    skillPreflight = skillPreflightOverride
      ? await skillPreflightOverride()
      : await prepareSkillsForAgentTurn({
          ctx: {
            prompt,
            mode,
            projectId,
            userId: effectiveUserId,
            projectType: project.type,
            stack: project.stack,
            existingFiles: initialFilePaths,
            lastError: initialRuntimeError,
            skillMode,
            requestedSkillNames,
            disableAllSkills,
          },
          forceEmptySkills,
          approvedPermissionsOverride: approvedSkillPermissions,
          loadSkillOverride,
        });
  } catch (skillErr) {
    const errMsg = skillErr instanceof Error ? skillErr.message : String(skillErr);
    skillPreflight = {
      skillSystemAvailable: false,
      mode: skillMode,
      disabled: disableAllSkills,
      discoveredCount: 0,
      selectedMatches: [],
      loadedSkills: [],
      composition: { steps: [], skippedConflicts: [], missingDependencies: [], hasCycle: false },
      deniedSkills: [],
      loadFailures: [{ skillName: 'skill-system', error: errMsg }],
      promptInstructions: '',
      warnings: [`Sistem Skill mengalami gangguan (${errMsg}); melanjutkan dengan Agent Core bawaan.`],
    };
  }

  const activeSkillSlugs = skillPreflight.loadedSkills.map((s) => s.slug);

  emit('skill_discovery', {
    available: skillPreflight.skillSystemAvailable,
    disabled: skillPreflight.disabled,
    mode: skillPreflight.mode,
    discoveredCount: skillPreflight.discoveredCount,
    selectedCount: skillPreflight.loadedSkills.length,
    warnings: skillPreflight.warnings,
  });

  for (const match of skillPreflight.selectedMatches) {
    if (!activeSkillSlugs.includes(match.skill.slug)) continue;
    emit('skill_selected', {
      skillId: match.skill.id,
      skillName: match.skill.slug,
      category: match.skill.category,
      confidence: match.confidence,
      reason: match.reason,
      explicit: match.explicit,
    });
    emit('skill_execution', {
      skillId: match.skill.id,
      skillName: match.skill.slug,
      mode: skillPreflight.mode,
      status: 'running',
      reason: match.reason,
      fallbackUsed: false,
    });
  }

  for (const denied of skillPreflight.deniedSkills) {
    emit('skill_permission_required', denied);
    emit('skill_execution', {
      skillName: denied.skillName,
      mode: skillPreflight.mode,
      status: 'denied',
      reason: denied.reason,
      fallbackUsed: true,
      missingPermissions: denied.missingPermissions,
    });
    await recordSkillExecutionResult({
      projectId,
      userId: effectiveUserId,
      attempt: {
        skillId: '',
        skillName: denied.skillName,
        mode: skillPreflight.mode,
        status: 'denied',
        confidence: 0,
        reason: denied.reason,
        fallbackUsed: true,
        toolsInvoked: [],
        errorSummary: denied.reason,
        durationMs: 0,
        missingPermissions: denied.missingPermissions,
      },
    });
  }

  for (const failure of skillPreflight.loadFailures) {
    emit('skill_execution', {
      skillName: failure.skillName,
      mode: skillPreflight.mode,
      status: 'fallback',
      reason: failure.error,
      fallbackUsed: true,
    });
    await recordSkillExecutionResult({
      projectId,
      userId: effectiveUserId,
      attempt: {
        skillId: '',
        skillName: failure.skillName,
        mode: skillPreflight.mode,
        status: 'fallback',
        confidence: 0,
        reason: 'Skill gagal dimuat; beralih aman ke kemampuan bawaan CARMEN.',
        fallbackUsed: true,
        toolsInvoked: [],
        errorSummary: failure.error,
        durationMs: 0,
      },
    });
  }

  // Structured intent classification & execution planning (with continuation handoff inheritance)
  let executionPlan: AgentExecutionPlan = buildExecutionPlan({
    prompt,
    mode,
    projectType: project.type,
    existingFiles: initialFilePaths,
    lastError: initialRuntimeError,
    isBlankStarter,
    projectHandoff: initialHandoff,
  });
  if (activeSkillSlugs.length > 0) {
    executionPlan = { ...executionPlan, activeSkills: activeSkillSlugs };
  }

  const resolveAdapter = (provider: ProviderAdapterConfig['provider']) => {
    if (adapterResolver) return adapterResolver(provider);
    if (adapterOverride) return adapterOverride;
    return getProviderAdapter(provider);
  };

  // Enrich fallback candidates with real adapter capabilities (supportsTools / maxContext)
  const enrichedFallbackCandidates: RouteCandidate[] = fallbackCandidates.map((cand) => {
    const adp = resolveAdapter(cand.adapterConfig.provider);
    const caps = adp.capabilities(cand.modelId, cand.adapterConfig);
    return {
      ...cand,
      supportsTools: cand.supportsTools ?? caps.toolCalling !== 'no',
      maxContext: cand.maxContext ?? caps.maxContext,
    };
  });

  // Build ordered intelligent routing & fallback chain
  const primaryAdapter = resolveAdapter(adapterConfig.provider);
  const primaryCaps = primaryAdapter.capabilities(modelId, adapterConfig);
  const primaryCandidate: RouteCandidate = {
    adapterConfig,
    modelId,
    priority: 100,
    supportsTools: primaryCaps.toolCalling !== 'no',
    maxContext: primaryCaps.maxContext,
  };
  const orderedChain = buildOrderedFallbackChain({
    primary: primaryCandidate,
    candidates: enrichedFallbackCandidates,
    complexity: executionPlan.complexity,
    requireTools: mode === 'build',
    health: healthMonitor,
  });

  let activeRoute: RouteCandidate = orderedChain[0] ?? primaryCandidate;
  const getActivePolicy = () =>
    resolveProviderAgentPolicy(activeRoute.adapterConfig.provider, explicitPolicyOverrides);
  const attemptedRoutes = new Set<string>([`${activeRoute.adapterConfig.providerKeyId}::${activeRoute.modelId}`]);
  const activeSecrets = new Set<string>([
    ...getSecretsToScrub(adapterConfig),
    ...enrichedFallbackCandidates.flatMap((c) => getSecretsToScrub(c.adapterConfig)),
  ]);
  const forcedStructuredRoutes = new Set<string>();
  const compactedRoutes = new Set<string>();
  let cachedEngMemory: Awaited<ReturnType<typeof getEngineeringMemoryAsync>> | null = null;
  let cachedEngMemoryMutationIdx = -2;
  let cachedSystemPromptSig = '';
  let cachedSystemPromptResult: {
    systemPrompt: string;
    useStructuredFallback: boolean;
    toolCallingCapability: 'yes' | 'no' | 'unknown';
    maxContext: number | 'unknown';
  } | null = null;

  const getActiveSystemPrompt = async (route: RouteCandidate): Promise<{
    systemPrompt: string;
    useStructuredFallback: boolean;
    toolCallingCapability: 'yes' | 'no' | 'unknown';
    maxContext: number | 'unknown';
  }> => {
    const adp = resolveAdapter(route.adapterConfig.provider);
    const routePolicy = resolveProviderAgentPolicy(route.adapterConfig.provider, explicitPolicyOverrides);
    const caps = adp.capabilities(route.modelId, route.adapterConfig);
    const effectiveToolCalling: 'yes' | 'no' | 'unknown' =
      route.supportsTools === false
        ? 'no'
        : route.supportsTools === true && caps.toolCalling === 'no'
          ? 'yes'
          : caps.toolCalling;
    const effectiveMaxContext: number | 'unknown' =
      typeof route.maxContext === 'number' && route.maxContext > 0 ? route.maxContext : caps.maxContext;
    const routeKey = `${route.adapterConfig.providerKeyId}::${route.modelId}`;
    const useStructuredFallback =
      mode === 'build' && (effectiveToolCalling === 'no' || forcedStructuredRoutes.has(routeKey));
    const currentLastError = projectRuntime.getLastError(projectId);
    const planStepsSig = executionPlan.requiresHeavyPlanning
      ? executionPlan.steps.map((s) => `${s.id}:${s.status}`).join('|')
      : '';
    const promptCacheSig = `${routeKey}::${effectiveToolCalling}::${effectiveMaxContext}::${useStructuredFallback ? 1 : 0}::${lastMutationEventIdx}::${currentLastError || ''}::${planStepsSig}`;
    if (cachedSystemPromptResult && cachedSystemPromptSig === promptCacheSig) {
      return cachedSystemPromptResult;
    }
    const currentFilePaths = (
      await asyncDb.all<{ path: string }>('SELECT path FROM project_files WHERE project_id = ? ORDER BY path', projectId)
    ).map((r) => r.path);
    const basePrompt = buildAgentSystemPrompt({
      projectName: project.name,
      projectType: project.type,
      stack: project.stack,
      filePaths: currentFilePaths,
      rules: project.rules || '',
      lastError: currentLastError,
      mode,
      useStructuredFallback,
      projectMemory: await getProjectMemoryAsync(projectId),
      projectHandoff: await getProjectHandoffAsync(projectId),
      skillInstructions: skillPreflight.promptInstructions,
      maxAutoFixCycles: Number.isFinite(routePolicy.maxAutoFixCycles) ? routePolicy.maxAutoFixCycles : undefined,
    });
    const memoryIsFresh = cachedEngMemory !== null && cachedEngMemoryMutationIdx === lastMutationEventIdx;
    const contextResult = await buildOrchestratorContextAppendixAsync({
      projectId,
      query: `${prompt} ${executionPlan.objective}`,
      targetFiles: executionPlan.relevantFiles,
      errorOutput: currentLastError,
      fileCountHint: currentFilePaths.length,
      activeSecrets: Array.from(activeSecrets),
      maxChars: routePolicy.contextAppendixMaxChars,
      signal: abortController.signal,
      cachedMemory: memoryIsFresh ? cachedEngMemory : null,
    });
    cachedEngMemory = contextResult.memory;
    cachedEngMemoryMutationIdx = lastMutationEventIdx;
    const memoryAppendix = contextResult.appendix ? `\n\n${contextResult.appendix}` : '';
    const planAppendix = executionPlan.requiresHeavyPlanning
      ? `\n\nRencana Eksekusi Terstruktur:\n${formatPlanMarkdown(executionPlan)}`
      : '';
    cachedSystemPromptSig = promptCacheSig;
    cachedSystemPromptResult = {
      systemPrompt: `${basePrompt}${memoryAppendix}${planAppendix}`,
      useStructuredFallback,
      toolCallingCapability: effectiveToolCalling,
      maxContext: effectiveMaxContext,
    };
    return cachedSystemPromptResult;
  };

  // Load LATEST messages in chronological order without duplicating the new user message
  const initialPolicy = getActivePolicy();
  let loopMessages: AdapterMessage[] = await getRecentHistoryForPromptAsync(
    projectId,
    userMessageId,
    initialPolicy.historyLimit,
    initialPolicy.historyMaxCharsPerMessage
  );
  loopMessages.push({
    role: 'user',
    content: prompt,
    imageBase64,
    imageMimeType,
  });

  const toolEvents: ToolActionEvent[] = [];
  let fullAssistantText = '';
  let tokensIn = 0;
  let tokensOut = 0;
  let filesMutated = false;
  let hasSuccessfulWriteOrEdit = false;
  let retriedNoWrite = false;
  let timedOut = false;
  let lastStreamError: { code: ProviderErrorCode; message: string } | null = null;
  let stepCount = 0;
  let failedVerificationCycles = 0;
  let toolArgsTruncatedRetries = 0;
  const failedCallCounts = new Map<string, number>();
  let loopBrokenReason: string | null = null;
  let lastStepHadToolCalls = false;
  let lastStepRequestedRetry = false;
  let truncationContinuations = 0;
  let lastStepTruncated = false;
  let lastMutationEventIdx = -1;
  let taskState: AgentTaskState = 'idle';
  let totalCostUsd = 0;
  let cacheReadTokensTotal = 0;
  let cacheCreationTokensTotal = 0;
  let modelCallCount = 0;
  let toolCallCount = 0;
  let currentStateWebCalls = 0;
  let readCacheHits = 0;
  // Per-turn read cache for pure read-only workspace tools. A hit is only honoured while no mutation happened
  // since the cached call and the earlier result is still recent in the loop context.
  const READ_CACHEABLE_TOOLS = new Set(['read_file', 'list_files', 'search_files', 'inspect_dependencies']);
  const READ_CACHE_MAX_STEP_DISTANCE = 3;
  const readCache = new Map<string, { step: number; mutationIdx: number }>();
  const repeatedReadCounts = new Map<string, number>();
  let consecutiveStagnantTruncations = 0;

  const setTaskState = (next: AgentTaskState, detail?: string) => {
    if (taskState === next && !detail) return;
    taskState = next;
    emit('task_state', {
      state: next,
      sessionId,
      stepCount,
      ...(detail ? { detail } : {}),
      timestamp: Date.now(),
    });
  };

  setTaskState('planning');

  emit('plan', {
    intent: executionPlan.intent,
    complexity: executionPlan.complexity,
    objective: executionPlan.objective,
    requiresHeavyPlanning: executionPlan.requiresHeavyPlanning,
    steps: executionPlan.steps,
    ...(executionPlan.ambiguities && executionPlan.ambiguities.length > 0
      ? { ambiguities: executionPlan.ambiguities }
      : {}),
    ...(executionPlan.missingTechnicalInfo && executionPlan.missingTechnicalInfo.length > 0
      ? { missingTechnicalInfo: executionPlan.missingTechnicalInfo }
      : {}),
    ...(executionPlan.architecturalRisks && executionPlan.architecturalRisks.length > 0
      ? { architecturalRisks: executionPlan.architecturalRisks }
      : {}),
  });

  emit('status', { stage: 'thinking', sessionId });

  type ExecutedToolResult = {
    ok: boolean;
    target: string;
    result: string;
    mutated: boolean;
    isVerificationCmd?: boolean;
    errorClass?: AgentErrorClass;
  };

  interface UnifiedToolCallSpec {
    id?: string;
    name: string;
    arguments: Record<string, unknown>;
  }

  const VERIFICATION_TOOL_NAMES = new Set(['validate_project', 'build_project', 'run_tests', 'verify_browser']);
  const runWebBudget = createWebCallBudget(DEFAULT_MAX_WEB_CALLS_PER_RUN);

  // Shared tool execution & outcome recording helper used by native tool-calls, structured fallback, and auto-verification (A7)
  const prepareAndExecuteToolCall = async (
    tc: UnifiedToolCallSpec,
    secretList: string[]
  ): Promise<{ tc: UnifiedToolCallSpec; targetLabel: string; actionEvent: ToolActionEvent; execRes: ExecutedToolResult }> => {
    const rawTargetLabel = String(
      tc.arguments.path ||
        tc.arguments.cmd ||
        tc.arguments.command ||
        tc.arguments.url ||
        tc.arguments.query ||
        tc.arguments.dir ||
        tc.arguments.packages ||
        tc.name
    );
    const targetLabel = scrubSecrets(rawTargetLabel, secretList);

    if (
      tc.name === 'list_files' ||
      tc.name === 'read_file' ||
      tc.name === 'search_files' ||
      tc.name === 'inspect_dependencies' ||
      tc.name === 'workspace_diff' ||
      tc.name === 'web_search' ||
      tc.name === 'web_fetch'
    ) {
      setTaskState('executing', targetLabel);
      emit('status', { stage: 'inspecting', target: targetLabel });
    } else if (
      tc.name === 'write_file' ||
      tc.name === 'edit_file' ||
      tc.name === 'delete_file' ||
      tc.name === 'create_directory' ||
      tc.name === 'rollback_checkpoint'
    ) {
      const isRepair = failedVerificationCycles > 0 || tc.name === 'rollback_checkpoint';
      setTaskState(isRepair ? 'repairing' : 'executing', targetLabel);
      emit('status', {
        stage: isRepair ? 'repairing' : 'executing',
        target: targetLabel,
      });
    } else if (
      tc.name === 'validate_project' ||
      tc.name === 'build_project' ||
      tc.name === 'run_tests' ||
      tc.name === 'read_logs' ||
      tc.name === 'run_command'
    ) {
      setTaskState('verifying', targetLabel);
      emit('status', { stage: 'verifying', target: targetLabel });
    }

    executionPlan = advancePlanForTool(executionPlan, tc.name, 'running');
    emit('plan', {
      intent: executionPlan.intent,
      complexity: executionPlan.complexity,
      objective: executionPlan.objective,
      requiresHeavyPlanning: executionPlan.requiresHeavyPlanning,
      steps: executionPlan.steps,
    });

    const actionEvent: ToolActionEvent = {
      id: tc.id || `act_${crypto.randomUUID().slice(0, 6)}`,
      tool: tc.name as ToolActionEvent['tool'],
      target: targetLabel,
      status: 'running',
    };
    toolEvents.push(actionEvent);
    emit('tool_event', actionEvent);

    let execRes: ExecutedToolResult;
    toolCallCount += 1;
    const readCacheKey = READ_CACHEABLE_TOOLS.has(tc.name) ? `${tc.name}:${JSON.stringify(tc.arguments)}` : null;
    const cachedRead = readCacheKey ? readCache.get(readCacheKey) : undefined;
    if (
      readCacheKey &&
      cachedRead &&
      cachedRead.mutationIdx === lastMutationEventIdx &&
      stepCount - cachedRead.step <= READ_CACHE_MAX_STEP_DISTANCE &&
      stepCount > cachedRead.step
    ) {
      readCacheHits += 1;
      return {
        tc,
        targetLabel,
        actionEvent,
        execRes: {
          ok: true,
          target: targetLabel,
          result: `[CACHE HIT: ${tc.name}(${targetLabel}) sudah dibaca pada langkah ${cachedRead.step} dan belum berubah sejak itu; gunakan hasil sebelumnya di konteks.]`,
          mutated: false,
        },
      };
    }
    try {
      const effectiveRoleContext: RoleExecutionGuardContext | undefined = roleContext
        ? {
            ...roleContext,
            currentStateToolCalls: Math.max(0, toolCallCount - 1),
            currentStateWebCalls,
          }
        : undefined;
      if (tc.name === 'web_search' || tc.name === 'web_fetch' || tc.name === 'fetch_url') {
        currentStateWebCalls += 1;
      }
      execRes = await executeTool(
        projectId,
        tc.name,
        tc.arguments,
        secretList,
        abortController.signal,
        effectiveRoleContext,
        { budget: runWebBudget, allowFullRewrite: userPromptRequestsFullRewrite(prompt) }
      );
    } catch (toolErr) {
      execRes = {
        ok: false,
        target: targetLabel,
        result: scrubSecrets(
          `Tool ${tc.name} error: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`,
          secretList
        ),
        mutated: false,
      };
    }
    if (readCacheKey && execRes.ok && !execRes.mutated) {
      if (readCache.size >= 200) readCache.clear();
      readCache.set(readCacheKey, { step: stepCount, mutationIdx: lastMutationEventIdx });
    }
    return { tc, targetLabel, actionEvent, execRes };
  };

  const recordUnifiedToolOutcome = (
    outcome: { tc: UnifiedToolCallSpec; targetLabel: string; actionEvent: ToolActionEvent; execRes: ExecutedToolResult },
    options?: { appendNativeToolMessage?: boolean; skipCycleCount?: boolean }
  ): boolean => {
    const { tc, actionEvent, execRes } = outcome;
    actionEvent.status = execRes.ok ? 'success' : 'error';
    actionEvent.detail = execRes.result;
    if (execRes.mutated) {
      filesMutated = true;
      lastMutationEventIdx = toolEvents.indexOf(actionEvent);
      readCache.clear();
      repeatedReadCounts.clear();
      failedCallCounts.clear();
    }
    if (execRes.ok && (tc.name === 'write_file' || tc.name === 'edit_file')) {
      hasSuccessfulWriteOrEdit = true;
    }
    executionPlan = advancePlanForTool(executionPlan, tc.name, actionEvent.status);
    emit('plan', {
      intent: executionPlan.intent,
      complexity: executionPlan.complexity,
      objective: executionPlan.objective,
      requiresHeavyPlanning: executionPlan.requiresHeavyPlanning,
      steps: executionPlan.steps,
    });
    emit('tool_event', actionEvent);

    if (options?.appendNativeToolMessage) {
      loopMessages.push({
        role: 'tool',
        toolCallId: tc.id,
        toolName: tc.name,
        toolProvider: activeRoute.adapterConfig.provider,
        toolModel: activeRoute.modelId,
        content: execRes.result,
      });
    }

    if (!execRes.ok) {
      const errClass = execRes.errorClass || classifyAgentToolError(execRes.result);
      const sig = `${tc.name}:${JSON.stringify(tc.arguments)}`;
      const nextFailCount = (failedCallCounts.get(sig) || 0) + 1;
      failedCallCounts.set(sig, nextFailCount);
      if (errClass === 'permission' && nextFailCount >= 2) {
        loopBrokenReason = `Eksekusi tool "${tc.name}" dihentikan karena penolakan izin/keamanan berulang (${execRes.result.slice(0, 120)}).`;
        emit('status', { warning: loopBrokenReason });
        return false;
      }
      if (nextFailCount >= MAX_IDENTICAL_FAILING_CALLS) {
        loopBrokenReason = `Loop dihentikan otomatis karena pemanggilan tool "${tc.name}" gagal berulang (${MAX_IDENTICAL_FAILING_CALLS}x) dengan argumen identik.`;
        emit('status', { warning: loopBrokenReason });
        return false;
      }
      if (execRes.isVerificationCmd && !options?.skipCycleCount) {
        failedVerificationCycles += 1;
        setTaskState('repairing', tc.name);
        const curMaxAutoFix = getActivePolicy().maxAutoFixCycles;
        if (Number.isFinite(curMaxAutoFix) && failedVerificationCycles > curMaxAutoFix) {
          loopBrokenReason = `Batas maksimal perbaikan otomatis (${curMaxAutoFix} siklus build/test) tercapai. Periksa log error di tab Terminal.`;
          emit('status', { warning: loopBrokenReason });
          return false;
        }
      }
    }
    if (execRes.ok && READ_CACHEABLE_TOOLS.has(tc.name)) {
      const readSig = `${tc.name}:${JSON.stringify(tc.arguments)}`;
      const nextReadCount = (repeatedReadCounts.get(readSig) || 0) + 1;
      repeatedReadCounts.set(readSig, nextReadCount);
      if (nextReadCount >= 5) {
        loopBrokenReason = `Loop dihentikan otomatis karena pemanggilan baca "${tc.name}" diulang ${nextReadCount}x berturut-turut tanpa perubahan file.`;
        emit('status', { warning: loopBrokenReason });
        return false;
      }
    }
    return true;
  };

  // A1: Automatic post-mutation verification & repair loop with rollback-on-regression protection
  let lastVerificationFailureCount: number | null = null;
  let preRepairSnapshot: Record<string, string> | null = null;

  const runAutoPostMutationVerification = async (
    secretList: string[],
    assistantStepSummary: string
  ): Promise<'done' | 'retry'> => {
    if (
      mode !== 'build' ||
      !autoVerifyAfterMutation ||
      !filesMutated ||
      abortController.signal.aborted ||
      lastStreamError ||
      loopBrokenReason
    ) {
      return 'done';
    }
    const checksToRun: UnifiedToolCallSpec[] = [{ name: 'validate_project', arguments: {} }];
    const pkgRow = await asyncDb.get<{ content: string }>(
      'SELECT content FROM project_files WHERE project_id = ? AND path = ?',
      projectId,
      'package.json'
    );
    if (pkgRow?.content) {
      try {
        const parsedPkg = JSON.parse(pkgRow.content) as { scripts?: Record<string, unknown> };
        const scripts = parsedPkg?.scripts && typeof parsedPkg.scripts === 'object' ? parsedPkg.scripts : {};
        if (typeof scripts.build === 'string' && scripts.build.trim()) {
          checksToRun.push({ name: 'build_project', arguments: {} });
        }
        if (
          typeof scripts.test === 'string' &&
          scripts.test.trim() &&
          !/no test specified/i.test(scripts.test)
        ) {
          checksToRun.push({ name: 'run_tests', arguments: {} });
        }
      } catch {
        // Invalid package.json will be caught by validate_project
      }
    }

    // Already verified only if EVERY applicable check has its latest post-mutation outcome = success
    // (generic run_command is not an explicit verification and never satisfies this gate).
    const latestPostMutation = new Map<string, 'success' | 'error' | 'running'>();
    for (const ev of toolEvents.slice(Math.max(0, lastMutationEventIdx + 1))) {
      if (ev.tool === 'validate_project' || ev.tool === 'build_project' || ev.tool === 'run_tests') {
        latestPostMutation.set(ev.tool, ev.status as 'success' | 'error' | 'running');
      }
    }
    const pendingChecks = checksToRun.filter((c) => latestPostMutation.get(c.name) !== 'success');
    if (pendingChecks.length === 0) {
      return 'done';
    }

    const failedReports: string[] = [];
    for (const check of pendingChecks) {
      if (abortController.signal.aborted) break;
      const out = await prepareAndExecuteToolCall(check, secretList);
      const keepGoing = recordUnifiedToolOutcome(out, { appendNativeToolMessage: false, skipCycleCount: true });
      if (!out.execRes.ok) {
        failedReports.push(`[${check.name} GAGAL]:\n${out.execRes.result}`);
      }
      if (!keepGoing || loopBrokenReason) {
        return 'done';
      }
    }

    const verifyPolicy = getActivePolicy();
    if (failedReports.length > 0) {
      // Fase 1 Poin 5: Do NOT dispatch infrastructure errors (Docker pull, sandbox unavailable, OOM/timeout, ENOSPC)
      // to the AI as code-repair cycles.
      const allInfraFailures = failedReports.every((rep) => classifyInfrastructureError(rep).isInfrastructure);
      if (allInfraFailures) {
        const infraSummary = classifyInfrastructureError(failedReports.join('\n\n'));
        loopBrokenReason = `[ERROR INFRASTRUKTUR: ${infraSummary.code}] ${infraSummary.userMessageId}`;
        emit('status', { warning: loopBrokenReason });
        return 'done';
      }

      // One repair cycle per verification pass, regardless of how many checks failed in it
      failedVerificationCycles += 1;
      setTaskState('repairing', 'verification');
      if (Number.isFinite(verifyPolicy.maxAutoFixCycles) && failedVerificationCycles > verifyPolicy.maxAutoFixCycles) {
        loopBrokenReason = `Batas maksimal perbaikan otomatis (${verifyPolicy.maxAutoFixCycles} siklus build/test) tercapai. Periksa log error di tab Terminal.`;
        emit('status', { warning: loopBrokenReason });
        return 'done';
      }
    }

    if (failedReports.length === 0) {
      lastVerificationFailureCount = 0;
      preRepairSnapshot = null;
      return 'done';
    }

    // Rollback-on-regression: if a repair attempt worsened failure count, restore pre-repair snapshot cleanly
    let regressionNotice = '';
    if (
      lastVerificationFailureCount !== null &&
      failedReports.length > lastVerificationFailureCount &&
      preRepairSnapshot
    ) {
      await restoreWorkspaceSnapshotMapAsync(projectId, preRepairSnapshot);
      readCache.clear();
      regressionNotice =
        `[ROLLBACK_ON_REGRESSION] Perbaikan terakhir meningkatkan jumlah kegagalan (${lastVerificationFailureCount} -> ${failedReports.length}); ` +
        `workspace dipulihkan ke checkpoint pra-perbaikan agar tidak menimbulkan regresi.\n\n`;
      emit('status', {
        stage: 'repairing',
        warning: `Regresi terdeteksi saat self-repair (${lastVerificationFailureCount} -> ${failedReports.length}); dipulihkan ke checkpoint pra-perbaikan.`,
      });
    } else {
      lastVerificationFailureCount = failedReports.length;
      preRepairSnapshot = await captureWorkspaceSnapshotMapAsync(projectId);
    }

    if (failedReports.length > 0 && stepCount < verifyPolicy.maxSteps && !abortController.signal.aborted) {
      const currentSnapshot = preRepairSnapshot ?? (await captureWorkspaceSnapshotMapAsync(projectId));
      const diagnosis = diagnoseFailure(failedReports.join('\n\n'), currentSnapshot);
      const formattedDiag = formatDiagnosisForPrompt(diagnosis);
      const cycleBudgetLabel = Number.isFinite(verifyPolicy.maxAutoFixCycles)
        ? `${failedVerificationCycles}/${verifyPolicy.maxAutoFixCycles}`
        : `${failedVerificationCycles}`;
      emit('status', {
        stage: 'repairing',
        warning: `Verifikasi otomatis pasca-perubahan mendeteksi kegagalan (${failedReports.length}, kategori=${diagnosis.category}); meminta model memperbaiki (siklus ${cycleBudgetLabel}).`,
      });
      if (assistantStepSummary.trim()) {
        loopMessages.push({ role: 'assistant', content: assistantStepSummary.trim() });
      }
      loopMessages.push({
        role: 'user',
        content:
          `${regressionNotice}Verifikasi otomatis setelah perubahan terakhirmu GAGAL:\n\n${formattedDiag}\n\nDetail output:\n${failedReports.join('\n\n')}\n\n` +
          `Perbaiki akar masalahnya secara minimal dan terarah (jangan menimpa file membabi buta), lalu verifikasi ulang sampai seluruh pengujian lulus.`,
      });
      return 'retry';
    }

    return 'done';
  };

  while (stepCount < getActivePolicy().maxSteps && !abortController.signal.aborted) {
    const stepPolicy = getActivePolicy();
    // A5: Enforce per-turn token & wall-clock duration budgets dynamically per active provider
    if (Number.isFinite(stepPolicy.maxTurnTokens) && tokensIn + tokensOut >= stepPolicy.maxTurnTokens) {
      loopBrokenReason = `Batas anggaran token per giliran (${stepPolicy.maxTurnTokens.toLocaleString('en-US')} token) tercapai. Kirim "lanjutkan" untuk meneruskan dari checkpoint ini.`;
      emit('status', { warning: loopBrokenReason });
      break;
    }
    if (Number.isFinite(stepPolicy.maxTurnDurationMs) && Date.now() - turnStartedAtMs >= stepPolicy.maxTurnDurationMs) {
      const secs = Math.max(1, Math.round(stepPolicy.maxTurnDurationMs / 1000));
      loopBrokenReason = `Batas durasi maksimal per giliran (${secs} detik) tercapai. Kirim "lanjutkan" untuk meneruskan dari checkpoint ini.`;
      emit('status', { warning: loopBrokenReason });
      break;
    }

    stepCount += 1;
    lastStepHadToolCalls = false;
    lastStepRequestedRetry = false;
    const routeKey = `${activeRoute.adapterConfig.providerKeyId}::${activeRoute.modelId}`;
    const currentAdapter = resolveAdapter(activeRoute.adapterConfig.provider);
    const { systemPrompt, useStructuredFallback, toolCallingCapability, maxContext } = await getActiveSystemPrompt(activeRoute);

    if (stepCount === 1 && useStructuredFallback) {
      emit('status', {
        warning: 'Model tidak mendukung tool-calling asli; menggunakan mode format teks terstruktur.',
      });
    }

    const routeMaxContentChars =
      typeof maxContext === 'number' && maxContext > 0
        ? Math.max(16_000, Math.floor(maxContext * 3) - systemPrompt.length)
        : 120_000;

    const optimizedLoopMessages = stepPolicy.preemptiveCompaction
      ? optimizeLoopMessagesForTokens(loopMessages)
      : loopMessages;
    const compactedForBudget =
      stepPolicy.preemptiveCompaction &&
      estimateMessagesChars(systemPrompt, optimizedLoopMessages) > systemPrompt.length + routeMaxContentChars
        ? compactLoopMessages(optimizedLoopMessages, routeMaxContentChars)
        : optimizedLoopMessages;
    if (compactedForBudget.length < optimizedLoopMessages.length) {
      readCache.clear();
    }
    const preparedMessages = normalizeMessagesForRoute({
      messages: compactedForBudget,
      targetProvider: activeRoute.adapterConfig.provider,
      targetModel: activeRoute.modelId,
      supportsTools: mode === 'build' && !useStructuredFallback,
    });

    const assistantTextBeforeStep = fullAssistantText;
    const structuredFilter = mode === 'build' && useStructuredFallback ? new StructuredActionStreamFilter() : null;
    let stepText = '';
    const stepToolCalls: Array<{
      id: string;
      name: string;
      arguments: Record<string, unknown>;
      thoughtSignature?: string;
      provider?: ProviderType;
      model?: string;
    }> = [];
    let streamError: { code: ProviderErrorCode; message: string } | null = null;
    let stepTruncated = false;

    // Per-step idle watchdog (resets on stream progress) plus hard upper ceiling & independent turn duration ceiling.
    const stepAbort = new AbortController();
    let stepIdleTimedOut = false;
    let turnDurationExceeded = false;
    const onParentAbort = () => stepAbort.abort();
    abortController.signal.addEventListener('abort', onParentAbort, { once: true });
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const effectiveStepTimeoutMs = stepPolicy.requestTimeoutMs;
    const hasStepTimeout = Number.isFinite(effectiveStepTimeoutMs) && effectiveStepTimeoutMs > 0;
    const armIdleWatchdog = () => {
      if (!hasStepTimeout) return;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      timeoutHandle = setTimeout(() => {
        stepIdleTimedOut = true;
        stepAbort.abort();
      }, effectiveStepTimeoutMs);
    };
    let hardCeilingHandle: ReturnType<typeof setTimeout> | null = null;
    if (hasStepTimeout) {
      const hardCeilingMs = Math.max(effectiveStepTimeoutMs * 4, 600_000);
      hardCeilingHandle = setTimeout(() => {
        stepIdleTimedOut = true;
        stepAbort.abort();
      }, hardCeilingMs);
      armIdleWatchdog();
    }
    let turnDurationHandle: ReturnType<typeof setTimeout> | null = null;
    if (Number.isFinite(stepPolicy.maxTurnDurationMs)) {
      const remainingTurnMs = Math.max(50, stepPolicy.maxTurnDurationMs - (Date.now() - turnStartedAtMs));
      turnDurationHandle = setTimeout(() => {
        turnDurationExceeded = true;
        stepAbort.abort();
      }, remainingTurnMs);
    }
    const stepStartMs = Date.now();
    modelCallCount += 1;

    try {
      for await (const evt of currentAdapter.chatStream({
        config: activeRoute.adapterConfig,
        modelId: activeRoute.modelId,
        systemPrompt,
        messages: preparedMessages,
        tools: mode === 'build' && !useStructuredFallback ? AGENT_TOOLS : undefined,
        ollamaOptions: activeRoute.adapterConfig.ollamaOptions,
        signal: stepAbort.signal,
      })) {
        if (abortController.signal.aborted || stepIdleTimedOut || turnDurationExceeded) break;
        armIdleWatchdog();
        if (evt.type === 'thinking_delta') {
          emit('thinking_delta', { text: evt.text });
        } else if (evt.type === 'text_delta') {
          stepText += evt.text;
          if (structuredFilter) {
            const visibleText = structuredFilter.push(evt.text);
            if (visibleText) {
              fullAssistantText += visibleText;
              emit('text_delta', { text: visibleText });
            }
          } else {
            fullAssistantText += evt.text;
            emit('text_delta', { text: evt.text });
          }
        } else if (evt.type === 'tool_call') {
          stepToolCalls.push({
            id: evt.id,
            name: evt.name,
            arguments: evt.arguments,
            provider: activeRoute.adapterConfig.provider,
            model: activeRoute.modelId,
            ...(evt.thoughtSignature ? { thoughtSignature: evt.thoughtSignature } : {}),
          });
        } else if (evt.type === 'usage') {
          tokensIn += evt.tokensIn;
          tokensOut += evt.tokensOut;
          cacheReadTokensTotal += evt.cacheReadTokens || 0;
          cacheCreationTokensTotal += evt.cacheCreationTokens || 0;
          // Cost is accumulated per route so failovers are priced with the model that actually served each step
          totalCostUsd += estimateModelCostUsd(
            activeRoute.adapterConfig.provider,
            activeRoute.modelId,
            evt.tokensIn,
            evt.tokensOut
          );
          emit('usage', {
            tokensIn,
            tokensOut,
            estimatedCostUsd: totalCostUsd,
            modelCalls: modelCallCount,
            toolCalls: toolCallCount,
            cacheHits: readCacheHits,
          });
        } else if (evt.type === 'truncated') {
          stepTruncated = true;
          lastStepTruncated = true;
        } else if (evt.type === 'error') {
          streamError = { code: evt.code, message: evt.message };
          lastStreamError = streamError;
          break;
        }
      }
      if (structuredFilter && !streamError && !abortController.signal.aborted && !stepIdleTimedOut && !turnDurationExceeded) {
        const tailVisible = structuredFilter.flush();
        if (tailVisible) {
          fullAssistantText += tailVisible;
          emit('text_delta', { text: tailVisible });
        }
      }
    } catch (err) {
      if (!stepIdleTimedOut && !turnDurationExceeded && !abortController.signal.aborted) {
        const msg = err instanceof Error ? err.message : 'Gagal membaca stream dari model AI.';
        streamError = { code: 'PROVIDER_DOWN', message: msg };
        lastStreamError = streamError;
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (hardCeilingHandle) clearTimeout(hardCeilingHandle);
      if (turnDurationHandle) clearTimeout(turnDurationHandle);
      abortController.signal.removeEventListener('abort', onParentAbort);
    }

    if (turnDurationExceeded && !abortController.signal.aborted) {
      const secs = Math.max(1, Math.round(stepPolicy.maxTurnDurationMs / 1000));
      fullAssistantText = assistantTextBeforeStep || fullAssistantText;
      emit('text_reset', { reason: 'turn_duration_limit', text: fullAssistantText });
      loopBrokenReason = `Batas durasi maksimal per giliran (${secs} detik) tercapai. Kirim "lanjutkan" untuk meneruskan dari checkpoint ini.`;
      emit('status', { warning: loopBrokenReason });
      break;
    }

    if (stepIdleTimedOut) {
      timedOut = true;
      const secs = Math.max(1, Math.round(effectiveStepTimeoutMs / 1000));
      streamError = {
        code: 'PROVIDER_DOWN',
        message: `Permintaan ke model melebihi batas waktu (${secs} detik). Silakan coba lagi atau pilih model lain.`,
      };
      lastStreamError = streamError;
    }

    // Recover gracefully when an unknown-capability model rejects native `tools` (HTTP 400 / UNKNOWN)
    if (
      streamError &&
      !abortController.signal.aborted &&
      mode === 'build' &&
      !useStructuredFallback &&
      toolCallingCapability === 'unknown' &&
      streamError.code === 'UNKNOWN' &&
      !forcedStructuredRoutes.has(routeKey) &&
      /\b(tools?|tool_choice|function(?:_call|s)?|not\s+support|unsupported)\b/i.test(streamError.message)
    ) {
      forcedStructuredRoutes.add(routeKey);
      fullAssistantText = assistantTextBeforeStep;
      emit('text_reset', { reason: 'structured_fallback', text: assistantTextBeforeStep });
      lastStreamError = null;
      stepCount = Math.max(0, stepCount - 1);
      emit('status', {
        warning: 'Model menolak parameter tool-calling asli; beralih otomatis ke mode format teks terstruktur.',
      });
      continue;
    }

    // Recover from CONTEXT_TOO_LONG by compacting loopMessages once before failing over to another route
    if (
      streamError &&
      !abortController.signal.aborted &&
      streamError.code === 'CONTEXT_TOO_LONG' &&
      !compactedRoutes.has(routeKey)
    ) {
      compactedRoutes.add(routeKey);
      fullAssistantText = assistantTextBeforeStep;
      emit('text_reset', { reason: 'context_compaction', text: assistantTextBeforeStep });
      loopMessages = compactLoopMessages(loopMessages, 24_000);
      readCache.clear();
      lastStreamError = null;
      stepCount = Math.max(0, stepCount - 1);
      emit('status', {
        warning: 'Konteks melebihi kapasitas model; memadatkan riwayat tool dan mencoba ulang.',
      });
      continue;
    }

    // A12: Recover from TOOL_ARGS_TRUNCATED on the SAME route without switching models by instructing chunked writes/edits
    if (
      streamError &&
      !abortController.signal.aborted &&
      streamError.code === 'TOOL_ARGS_TRUNCATED' &&
      toolArgsTruncatedRetries < MAX_TOOL_ARGS_TRUNCATED_RETRIES
    ) {
      toolArgsTruncatedRetries += 1;
      fullAssistantText = assistantTextBeforeStep;
      emit('text_reset', { reason: 'tool_args_truncated', text: assistantTextBeforeStep });
      const errDetail = streamError.message;
      lastStreamError = null;
      loopMessages.push({
        role: 'user',
        content:
          `Pemanggilan tool sebelumnya gagal karena argumen JSON terpotong oleh batas output token (${errDetail}). ` +
          `Jangan tulis file raksasa dalam satu panggilan. Pecah perubahan menjadi beberapa file modular yang lebih kecil (~150-300 baris) atau gunakan edit_file secara bertahap.`,
      });
      emit('status', {
        warning: `Argumen tool terpotong; meminta model memecah perubahan menjadi bagian lebih kecil (percobaan ${toolArgsTruncatedRetries}/${MAX_TOOL_ARGS_TRUNCATED_RETRIES}).`,
      });
      lastStepRequestedRetry = true;
      continue;
    }

    // Automatic multi-provider / multi-model fallback while preserving task context & plan.
    // Never force fallback away from local Ollama solely due to slow response/timeout.
    if (streamError && !abortController.signal.aborted) {
      const suppressSlowLocalFallback =
        !stepPolicy.allowSlowFallback &&
        (stepIdleTimedOut || /\b(timeout|batas waktu|timed out|aborted)\b/i.test(streamError.message));
      healthMonitor.recordFailure(
        activeRoute.adapterConfig.provider,
        activeRoute.modelId,
        streamError.code,
        Date.now(),
        makeCredentialFingerprint(activeRoute.adapterConfig)
      );
      const { next, decision } = suppressSlowLocalFallback
        ? { next: null, decision: { reason: 'Local Ollama slow-response fallback suppressed by policy.' } }
        : selectNextFallbackRoute({
            chain: orderedChain,
            attemptedIds: attemptedRoutes,
            failedCandidate: activeRoute,
            errorCode: streamError.code,
            health: healthMonitor,
          });

      if (next) {
        const previous = activeRoute;
        activeRoute = next;
        attemptedRoutes.add(`${next.adapterConfig.providerKeyId}::${next.modelId}`);
        timedOut = false;
        lastStreamError = null;
        // Roll back partial text emitted before the failed stream errored
        fullAssistantText = assistantTextBeforeStep;
        emit('text_reset', { reason: 'fallback', text: assistantTextBeforeStep });
        // Do not consume a full agent step on transparent failover
        stepCount = Math.max(0, stepCount - 1);
        emit('fallback', {
          fromProvider: previous.adapterConfig.provider,
          fromModel: previous.modelId,
          toProvider: next.adapterConfig.provider,
          toModel: next.modelId,
          errorCode: streamError.code,
          reason: decision.reason,
        });
        emit('status', {
          stage: 'thinking',
          warning: `Beralih otomatis dari ${previous.adapterConfig.provider}/${previous.modelId} ke ${next.adapterConfig.provider}/${next.modelId} (${streamError.code}).`,
        });
        continue;
      }

      // Preserve any non-mutated rollback before terminating on fatal stream error
      fullAssistantText = assistantTextBeforeStep || fullAssistantText;
      emit('error', streamError);
      break;
    }

    if (abortController.signal.aborted) {
      break;
    }

    healthMonitor.recordSuccess(
      activeRoute.adapterConfig.provider,
      activeRoute.modelId,
      Date.now() - stepStartMs,
      makeCredentialFingerprint(activeRoute.adapterConfig)
    );

    const secretList = Array.from(activeSecrets);

    // Multi-step structured fallback parsing for non-tool-calling models (Section 7.4)
    if (mode === 'build' && useStructuredFallback && stepToolCalls.length === 0) {
      const parsed = parseStructuredActions(stepText);
      // Ensure persisted text contains only clean narrative (never raw <carmen_action> blocks)
      const separator = assistantTextBeforeStep.trim() && parsed.cleanText ? '\n' : '';
      fullAssistantText = `${assistantTextBeforeStep.trimEnd()}${separator}${parsed.cleanText}`;

      if (parsed.actions.length > 0) {
        const actionResultLines: string[] = [];
        lastStepHadToolCalls = true;

        for (const act of parsed.actions) {
          if (abortController.signal.aborted) break;
          const out = await prepareAndExecuteToolCall(
            { name: act.tool, arguments: act.args },
            secretList
          );
          const keepGoing = recordUnifiedToolOutcome(out, { appendNativeToolMessage: false });
          actionResultLines.push(`[Hasil ${act.tool} (${out.targetLabel}) — ${out.execRes.ok ? 'OK' : 'GAGAL'}]:\n${out.execRes.result}`);
          if (!keepGoing) break;
        }

        loopMessages.push({
          role: 'assistant',
          content:
            parsed.cleanText ||
            `[Menjalankan aksi terstruktur: ${parsed.actions.map((a) => a.tool).join(', ')}]`,
        });
        if (actionResultLines.length > 0) {
          loopMessages.push({
            role: 'user',
            content: `${actionResultLines.join('\n\n')}\n\nLanjutkan langkah berikutnya atau berikan ringkasan akhir tanpa blok <carmen_action> jika semua sudah selesai.`,
          });
        }

        if (loopBrokenReason) break;
        continue;
      }

      if (stepTruncated && truncationContinuations < stepPolicy.maxTruncationContinuations && stepCount < stepPolicy.maxSteps) {
        if (!parsed.cleanText.trim()) {
          consecutiveStagnantTruncations += 1;
          if (consecutiveStagnantTruncations >= 2) {
            loopBrokenReason = 'Respons terpotong berulang tanpa konten baru. Kirim "lanjutkan" untuk meneruskan.';
            emit('status', { warning: loopBrokenReason });
            break;
          }
        } else {
          consecutiveStagnantTruncations = 0;
        }
        truncationContinuations += 1;
        emit('status', {
          warning: 'Respons model terpotong oleh batas output token. Meminta lanjutan otomatis...',
        });
        loopMessages.push({
          role: 'assistant',
          content: parsed.cleanText || '[Respons terpotong karena batas output token]',
        });
        loopMessages.push({
          role: 'user',
          content:
            'Respons sebelumnya terpotong oleh batas output token. Lanjutkan blok aksi atau bagian yang terpotong tanpa mengulang yang sudah selesai.',
        });
        continue;
      }

      const structuredPromiseOnly =
        toolEvents.length > 0 &&
        !filesMutated &&
        !fullAssistantText.trim().endsWith('?') &&
        /(?:akan\s+(?:membuat|menulis|mengubah|memperbaiki)|let me\s+(?:create|write|update|implement)|i(?:'ll| will)\s+(?:create|write|implement|fix)|langkah selanjutnya)/i.test(
          fullAssistantText
        );
      if (!hasSuccessfulWriteOrEdit && (!fullAssistantText.trim() || structuredPromiseOnly) && !retriedNoWrite) {
        retriedNoWrite = true;
        emit('status', { warning: 'AI belum menulis file. Mencoba ulang otomatis...' });
        loopMessages.push({ role: 'user', content: NO_WRITE_RETRY_PROMPT });
        lastStepRequestedRetry = true;
        continue;
      }
      lastStepTruncated = stepTruncated;
      if (!stepTruncated) {
        const autoCheck = await runAutoPostMutationVerification(secretList, parsed.cleanText);
        if (autoCheck === 'retry') continue;
      }
      break;
    }

    if (stepToolCalls.length === 0) {
      if (stepTruncated && truncationContinuations < stepPolicy.maxTruncationContinuations && stepCount < stepPolicy.maxSteps) {
        if (!stepText.trim()) {
          consecutiveStagnantTruncations += 1;
          if (consecutiveStagnantTruncations >= 2) {
            loopBrokenReason = 'Respons terpotong berulang tanpa konten baru. Kirim "lanjutkan" untuk meneruskan.';
            emit('status', { warning: loopBrokenReason });
            break;
          }
        } else {
          consecutiveStagnantTruncations = 0;
        }
        truncationContinuations += 1;
        emit('status', {
          warning: 'Respons model terpotong oleh batas output token. Meminta lanjutan otomatis...',
        });
        loopMessages.push({
          role: 'assistant',
          content: stepText || '[Respons terpotong karena batas output token]',
        });
        loopMessages.push({
          role: 'user',
          content:
            'Respons sebelumnya terpotong oleh batas output token. Lanjutkan bagian yang belum selesai tanpa mengulang yang sudah selesai.',
        });
        continue;
      }
      const nativePromiseOnly =
        toolEvents.length > 0 &&
        !filesMutated &&
        !fullAssistantText.trim().endsWith('?') &&
        /(?:akan\s+(?:membuat|menulis|mengubah|memperbaiki)|let me\s+(?:create|write|update|implement)|i(?:'ll| will)\s+(?:create|write|implement|fix)|langkah selanjutnya)/i.test(
          fullAssistantText
        );
      if (mode === 'build' && !hasSuccessfulWriteOrEdit && (!fullAssistantText.trim() || nativePromiseOnly) && !retriedNoWrite) {
        retriedNoWrite = true;
        emit('status', { warning: 'AI belum menulis file. Mencoba ulang otomatis...' });
        loopMessages.push({ role: 'user', content: NO_WRITE_RETRY_PROMPT });
        lastStepRequestedRetry = true;
        continue;
      }
      lastStepTruncated = stepTruncated;
      if (!stepTruncated) {
        const autoCheck = await runAutoPostMutationVerification(secretList, stepText);
        if (autoCheck === 'retry') continue;
      }
      break;
    }
    lastStepTruncated = stepTruncated;

    loopMessages.push({
      role: 'assistant',
      content: stepText,
      toolCalls: stepToolCalls,
    });

    lastStepHadToolCalls = true;

    // Execute consecutive pure read-only tool calls in parallel while keeping verification, memory & mutating tools serialized
    const isReadOnlyBatchCandidate = (tc: (typeof stepToolCalls)[number]) => isParallelReadOnlyTool(tc.name);

    let tcIdx = 0;
    while (tcIdx < stepToolCalls.length && !abortController.signal.aborted) {
      if (isReadOnlyBatchCandidate(stepToolCalls[tcIdx])) {
        const readBatch: Array<(typeof stepToolCalls)[number]> = [];
        while (tcIdx < stepToolCalls.length && isReadOnlyBatchCandidate(stepToolCalls[tcIdx])) {
          readBatch.push(stepToolCalls[tcIdx]);
          tcIdx += 1;
        }
        const batchOutcomes = await Promise.all(
          readBatch.map((tc) => prepareAndExecuteToolCall(tc, secretList))
        );
        for (const out of batchOutcomes) {
          recordUnifiedToolOutcome(out, { appendNativeToolMessage: true });
        }
        if (loopBrokenReason) break;
        continue;
      }

      const out = await prepareAndExecuteToolCall(stepToolCalls[tcIdx], secretList);
      tcIdx += 1;
      if (!recordUnifiedToolOutcome(out, { appendNativeToolMessage: true })) break;
    }

    if (loopBrokenReason) {
      break;
    }
  }

  // The loop ended only because the per-turn step budget ran out while the model was still calling tools:
  // tell the user the work may be unfinished instead of reporting a false "done".
  const finalMaxSteps = getActivePolicy().maxSteps;
  const hitStepLimit =
    !loopBrokenReason &&
    !abortController.signal.aborted &&
    stepCount >= finalMaxSteps &&
    (lastStepHadToolCalls || lastStepRequestedRetry);
  if (hitStepLimit) {
    loopBrokenReason = `Batas ${finalMaxSteps} langkah per giliran tercapai, jadi pekerjaan mungkin belum selesai. Kirim "lanjutkan" untuk meneruskan dari titik ini.`;
    emit('status', { warning: loopBrokenReason });
  }

  const isStillSessionOwner = () => activeSessions.get(projectId)?.sessionId === sessionId;

  if (filesMutated && isStillSessionOwner()) {
    backendRuntimeManager.stopBackend(projectId);
    projectRuntime.clearError(projectId);
    await projectRuntime.ensureReadyAsync(projectId);
    await refreshProjectCodeIndexAsync(projectId, Array.from(activeSecrets)).catch(() => {});
  }

  // Tool-Evidence Verification Gate: track latest post-mutation outcome per check so any failing check blocks verified_pass
  const postMutationVerifications = toolEvents
    .slice(Math.max(0, lastMutationEventIdx + 1))
    .filter((ev) => VERIFICATION_TOOL_NAMES.has(ev.tool));
  const latestCheckStatus = new Map<string, 'success' | 'error'>();
  for (const ev of postMutationVerifications) {
    if (ev.status === 'success' || ev.status === 'error') {
      latestCheckStatus.set(`${ev.tool}(${ev.target})`, ev.status);
    }
  }
  const passedChecks = Array.from(latestCheckStatus.entries())
    .filter(([, status]) => status === 'success')
    .map(([key]) => key);
  const failedChecks = Array.from(latestCheckStatus.entries())
    .filter(([, status]) => status === 'error')
    .map(([key]) => key);

  const verificationGateStatus: 'verified_pass' | 'verified_fail' | 'not_verified' | 'not_required' =
    mode !== 'build' || !filesMutated
      ? 'not_required'
      : failedChecks.length > 0
        ? 'verified_fail'
        : passedChecks.length > 0
          ? 'verified_pass'
          : 'not_verified';

  // A2: Opt-in automatic rollback on verified_fail when CARMEN_ROLLBACK_ON_VERIFY_FAIL=1
  let rolledBackOnVerifyFail = false;
  if (
    verificationGateStatus === 'verified_fail' &&
    process.env.CARMEN_ROLLBACK_ON_VERIFY_FAIL === '1' &&
    turnCheckpoint &&
    isStillSessionOwner()
  ) {
    await restoreWorkspaceSnapshotMapAsync(projectId, turnCheckpoint);
    backendRuntimeManager.stopBackend(projectId);
    projectRuntime.clearError(projectId);
    await projectRuntime.ensureReadyAsync(projectId);
    rolledBackOnVerifyFail = true;
    emit('status', {
      warning: 'Verifikasi gagal dan CARMEN_ROLLBACK_ON_VERIFY_FAIL=1 aktif: workspace dipulihkan ke checkpoint pra-giliran.',
    });
  }

  // A2: Compute previewRunning from real preview entry health + backend health (not just !getLastError)
  let previewRunning = false;
  if (filesMutated && isStillSessionOwner()) {
    try {
      const entryHealth = await inspectPreviewEntryHealth(projectId);
      const hasBackend = await backendRuntimeManager.hasRunnableBackend(projectId);
      let backendHealthy = true;
      if (hasBackend) {
        const backendStatus = await backendRuntimeManager.checkHealth(projectId);
        backendHealthy = backendStatus.status === 'running' && backendStatus.healthy;
      }
      previewRunning = Boolean(entryHealth.ok && backendHealthy && !projectRuntime.getLastError(projectId));
    } catch {
      previewRunning = false;
    }
  }

  const compiledPassed = passedChecks.some((c) => c.startsWith('build_project(') || c.startsWith('validate_project('));
  const testsPassed = passedChecks.some((c) => c.startsWith('run_tests('));
  const runtimeVerified = verificationGateStatus === 'verified_pass' && (compiledPassed || testsPassed);

  emit('verification_gate', {
    status: verificationGateStatus,
    passedChecks,
    failedChecks,
    stages: {
      codeWritten: filesMutated,
      compiled: compiledPassed,
      testsPassed,
      previewRunning,
      runtimeVerified,
      deployed: false,
    },
  });

  const assistantMessageId = `msg_${crypto.randomUUID().slice(0, 10)}`;
  let versionId: string | null = null;
  if (filesMutated && !rolledBackOnVerifyFail && isStillSessionOwner()) {
    const versionLabel =
      verificationGateStatus === 'verified_fail' ? `[VERIFY FAILED] ${prompt}` : prompt;
    versionId = await createVersionSnapshotIfChangedAsync(projectId, assistantMessageId, versionLabel);
    if (versionId) {
      emit('version', { versionId });
    }
  }

  let finalText = fullAssistantText.trim();
  if (!finalText) {
    if (abortController.signal.aborted) {
      finalText = 'Generasi dihentikan oleh pengguna.';
    } else if (loopBrokenReason) {
      finalText = loopBrokenReason;
    } else if (timedOut && lastStreamError) {
      finalText = lastStreamError.message;
    } else if (lastStreamError) {
      finalText = lastStreamError.message;
    } else if (mode === 'build' && !hasSuccessfulWriteOrEdit) {
      finalText = NO_CHANGE_WARNING_TEXT;
      emit('status', { warning: NO_CHANGE_WARNING_TEXT });
    } else if (filesMutated) {
      finalText = 'Perubahan file selesai diterapkan dan pratinjau telah diperbarui.';
    } else {
      finalText = 'Tidak ada respons teks dari model.';
    }
  } else if (loopBrokenReason && !finalText.includes(loopBrokenReason)) {
    finalText = `${finalText}\n\n${loopBrokenReason}`;
  }
  if (lastStreamError && !abortController.signal.aborted && !finalText.includes(lastStreamError.message)) {
    finalText = `${finalText}\n\n${lastStreamError.message}`;
  }

  if (lastStepTruncated && !abortController.signal.aborted && !lastStreamError) {
    const truncNote =
      'Peringatan: Respons terakhir model mencapai batas output token (terpotong). Periksa hasil atau kirim "lanjutkan" bila masih ada bagian yang belum lengkap.';
    emit('status', { warning: truncNote });
    if (!finalText.includes(truncNote)) {
      finalText = `${finalText}\n\n${truncNote}`;
    }
  }

  if (!abortController.signal.aborted && !lastStreamError) {
    if (verificationGateStatus === 'verified_fail') {
      const failNote = rolledBackOnVerifyFail
        ? `[VERIFY FAILED — ROLLBACK DITERAPKAN]: Tool verifikasi gagal (${failedChecks.join(', ')}). Workspace dikembalikan ke checkpoint pra-giliran.`
        : `[VERIFY FAILED]: Tool verifikasi gagal setelah perubahan terakhir (${failedChecks.join(', ')}).`;
      if (!finalText.includes('[VERIFY FAILED')) {
        finalText = `${finalText}\n\n${failNote}`;
      }
    } else if (
      verificationGateStatus === 'not_verified' &&
      /\b(?:build\s+lulus|tests?\s+(?:passed|lulus)|semua\s+(?:test|uji|verifikasi)\s+lulus|verified\s+pass)\b/i.test(
        finalText
      )
    ) {
      finalText = `${finalText}\n\n[NOT VERIFIED: Belum ada eksekusi validate_project/build_project/run_tests yang lulus setelah mutasi file terakhir.]`;
    }
  }

  if (abortController.signal.aborted) {
    setTaskState('cancelled');
  } else if (lastStreamError || loopBrokenReason || verificationGateStatus === 'verified_fail') {
    setTaskState('failed', lastStreamError?.message || loopBrokenReason || 'Verification failed');
  } else {
    setTaskState('completed');
  }

  const planText = executionPlan.requiresHeavyPlanning ? formatPlanMarkdown(executionPlan) : null;
  const secretListForScrub = Array.from(activeSecrets);
  const scrubbedFinalText = scrubSecrets(finalText, secretListForScrub);

  // Deterministic cross-provider handoff saved on EVERY build turn (success, error, abort, step-limit, failover)
  if (mode === 'build' && isStillSessionOwner()) {
    const handoffStatus: HandoffTurnStatus = abortController.signal.aborted
      ? 'aborted'
      : lastStreamError
        ? 'error'
        : hitStepLimit
          ? 'step_limit'
          : loopBrokenReason
            ? 'loop_broken'
            : !filesMutated && !hasSuccessfulWriteOrEdit && finalText === NO_CHANGE_WARNING_TEXT
              ? 'no_change'
              : 'completed';

    const modifiedFiles = Array.from(
      new Set(
        toolEvents
          .filter(
            (e) =>
              e.status === 'success' &&
              (e.tool === 'write_file' || e.tool === 'edit_file' || e.tool === 'delete_file') &&
              e.target
          )
          .map((e) => String(e.target))
      )
    );
    const completedActions = toolEvents
      .filter((e) => e.status === 'success')
      .map((e) => `${e.tool}(${e.target})`);
    const failedActions = toolEvents
      .filter((e) => e.status === 'error')
      .map((e) => `${e.tool}(${e.target}): ${String(e.detail || '').slice(0, 80)}`);
    const remainingSteps = executionPlan.steps
      .filter((s) => s.status !== 'done')
      .map((s) => s.title);

    const handoffText = buildDeterministicHandoff({
      objective: executionPlan.objective,
      lastPrompt: prompt,
      provider: activeRoute.adapterConfig.provider,
      model: activeRoute.modelId,
      status: handoffStatus,
      completedActions,
      failedActions,
      modifiedFiles,
      remainingSteps,
      lastError: lastStreamError?.message || projectRuntime.getLastError(projectId),
      summaryNote: scrubbedFinalText.slice(0, 300),
    });
    await setProjectHandoffAsync(projectId, handoffText, secretListForScrub);
  }

  const estimatedCostUsd =
    totalCostUsd > 0
      ? totalCostUsd
      : estimateModelCostUsd(activeRoute.adapterConfig.provider, activeRoute.modelId, tokensIn, tokensOut);

  const persistedToolEvents = sanitizeToolEventsForStorage(toolEvents);

  await asyncDb.run(
    `INSERT INTO messages (id, project_id, role, content, mode, plan, tool_events_json, provider, model, tokens_in, tokens_out, estimated_cost_usd, version_id)
     VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    assistantMessageId,
    projectId,
    scrubbedFinalText,
    mode,
    planText,
    JSON.stringify(persistedToolEvents),
    activeRoute.adapterConfig.provider,
    activeRoute.modelId,
    tokensIn || null,
    tokensOut || null,
    estimatedCostUsd > 0 ? estimatedCostUsd : null,
    versionId
  );

  const saved: ChatMessage = {
    id: assistantMessageId,
    projectId,
    role: 'assistant',
    content: scrubbedFinalText,
    mode,
    plan: planText,
    toolEvents: persistedToolEvents,
    provider: activeRoute.adapterConfig.provider,
    model: activeRoute.modelId,
    tokensIn: tokensIn || null,
    tokensOut: tokensOut || null,
    estimatedCostUsd: estimatedCostUsd > 0 ? estimatedCostUsd : null,
    versionId,
    createdAt: new Date().toISOString(),
  };

  if (skillPreflight.loadedSkills.length > 0) {
    const skillDurationMs = Date.now() - skillTurnStartMs;
    const toolsInvoked = Array.from(new Set(toolEvents.map((e) => e.tool)));
    const turnSucceeded =
      !abortController.signal.aborted &&
      !lastStreamError &&
      !loopBrokenReason &&
      (mode === 'discuss' || hasSuccessfulWriteOrEdit || filesMutated || Boolean(scrubbedFinalText));
    const hadToolRecovery = toolEvents.some((e) => e.status === 'error') && turnSucceeded;

    for (const pkg of skillPreflight.loadedSkills) {
      const match = skillPreflight.selectedMatches.find((m) => m.skill.slug === pkg.slug);
      const status = turnSucceeded ? (hadToolRecovery ? 'fallback' : 'success') : 'failed';
      const reason = match?.reason || 'Skill dijalankan bersama CARMEN Agent Core.';
      const errSummary = !turnSucceeded
        ? lastStreamError?.message || loopBrokenReason || 'Giliran selesai tanpa mutasi/respons sukses.'
        : hadToolRecovery
          ? 'Sebagian langkah tool gagal lalu dipulihkan oleh kemampuan agen bawaan.'
          : null;

      emit('skill_execution', {
        skillId: pkg.id,
        skillName: pkg.slug,
        mode: skillPreflight.mode,
        status,
        reason,
        fallbackUsed: status === 'fallback' || status === 'failed',
        durationMs: skillDurationMs,
        toolsInvoked,
        errorSummary: errSummary,
      });

      await recordSkillExecutionResult({
        projectId,
        userId: effectiveUserId,
        attempt: {
          skillId: pkg.id,
          skillName: pkg.slug,
          mode: skillPreflight.mode,
          status,
          confidence: match?.confidence ?? 0.5,
          reason,
          fallbackUsed: status !== 'success',
          toolsInvoked,
          errorSummary: errSummary,
          durationMs: skillDurationMs,
        },
        activeSecrets: secretListForScrub,
      });
    }
  }

    const incomplete = Boolean(
      !abortController.signal.aborted && (loopBrokenReason || lastStepTruncated || verificationGateStatus === 'verified_fail')
    );
    emit('done', {
      message: saved,
      filesMutated,
      usedProviderKeyId: activeRoute.adapterConfig.providerKeyId,
      incomplete,
      canContinue: incomplete && !lastStreamError,
      stopReason: abortController.signal.aborted
        ? 'aborted'
        : lastStreamError
          ? 'error'
          : hitStepLimit
            ? 'step_limit'
            : loopBrokenReason
              ? 'loop_broken'
              : lastStepTruncated
                ? 'truncated'
                : verificationGateStatus === 'verified_fail'
                  ? 'verify_failed'
                  : 'completed',
      usageSummary: {
        tokensIn,
        tokensOut,
        estimatedCostUsd,
        modelCalls: modelCallCount,
        toolCalls: toolCallCount,
        readCacheHits,
        cacheReadTokens: cacheReadTokensTotal,
        cacheCreationTokens: cacheCreationTokensTotal,
      },
    });
    return saved;
  } finally {
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    // A4: Race-free session release ONLY after post-turn runtime sync, snapshot, and persistence finish
    if (activeSessions.get(projectId)?.sessionId === sessionId) {
      activeSessions.delete(projectId);
    }
    if (turnCheckpointEntry && preTurnCheckpoints.get(projectId) === turnCheckpointEntry) {
      preTurnCheckpoints.delete(projectId);
    }
    resolveSettled();
  }
}
