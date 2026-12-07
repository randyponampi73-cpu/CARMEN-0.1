import type { ProviderType, ToolActionEvent } from '../../src/types';
import { asyncDb, db } from '../db';
import { parseJsonColumn } from '../db/dialect';
import type { AdapterMessage } from '../providers';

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

export class StructuredActionStreamFilter {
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
