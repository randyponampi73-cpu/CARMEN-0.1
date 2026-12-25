import type { ProviderType } from '../../src/types';
import type { AdapterToolDefinition } from '../providers';
import { resolveMaxProjectFilesLimit } from './codeMemory';
import { CANONICAL_AGENT_TOOLS } from './toolRegistry';

export const MODEL_REQUEST_TIMEOUT_MS = 120_000;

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
// Per-turn token & wall-clock budgets
export const MAX_TURN_TOKENS = readIntEnv('CARMEN_MAX_TURN_TOKENS', 1_000_000, 1_000, 2_000_000);
export const MAX_TURN_DURATION_MS = readIntEnv('CARMEN_MAX_TURN_DURATION_MS', 600_000, 10_000, 3_600_000);
export const MAX_IDENTICAL_FAILING_CALLS = 3;
export const MAX_CONSECUTIVE_INSPECTION_CALLS = 12;
export const INSPECTION_LIMIT_NUDGE =
  'Kamu sudah banyak melakukan inspeksi tanpa menulis kode. Mulai tulis kode aplikasi sekarang, jangan inspeksi tambahan kecuali benar-benar diperlukan.';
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
