/**
 * Browser-direct access to a local Ollama / LM Studio server.
 * No credentials are sent; the user's server must allow this origin (OLLAMA_ORIGINS / CORS).
 * All network functions accept an injectable fetch for testing.
 */
import type { OllamaModelMetadata, OllamaModelOptions } from '../types';

export type BrowserLocalFetch = (input: string, init?: RequestInit) => Promise<Response>;
export type BrowserLocalApiStyle = 'ollama' | 'openai';

export interface BrowserLocalMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: string[];
  tool_name?: string;
}

export interface BrowserLocalMessageText {
  id: string;
  en: string;
}

export type BrowserLocalUrlResult =
  | { ok: true; url: string }
  | { ok: false; error: BrowserLocalMessageText };

export interface BrowserLocalConnectionResult {
  ok: boolean;
  message: BrowserLocalMessageText;
  models?: string[];
}

export interface BrowserLocalToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface BrowserLocalChunk {
  text: string;
  thinking?: string;
  toolCalls?: BrowserLocalToolCall[];
  done: boolean;
  doneReason?: string;
  tokensIn?: number;
  tokensOut?: number;
}

export interface BrowserLocalChatRequest {
  baseUrl: string;
  model: string;
  messages: BrowserLocalMessage[];
  options?: OllamaModelOptions;
  tools?: Array<Record<string, unknown>>;
  signal?: AbortSignal;
  fetchImpl?: BrowserLocalFetch;
}

export interface BrowserLocalChatResult {
  text: string;
  thinking?: string;
  toolCalls: BrowserLocalToolCall[];
  tokensIn: number;
  tokensOut: number;
  doneReason?: string;
}

function getActiveBrowserOrigin(): string {
  try {
    if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
      return window.location.origin;
    }
  } catch {
    // Ignore non-browser environments
  }
  return 'http://localhost:3000';
}

function buildCorsHint(origin = getActiveBrowserOrigin()): BrowserLocalMessageText {
  return {
    id: `Tidak dapat terhubung ke server lokal dari browser. Pastikan Ollama/LM Studio berjalan dan izinkan origin ini (${origin}). Di Windows 11 PowerShell: $env:OLLAMA_ORIGINS="${origin}"; ollama serve (atau setx OLLAMA_ORIGINS "${origin}" lalu restart Ollama). Hindari wildcard OLLAMA_ORIGINS="*" kecuali untuk pengujian lokal sementara. Jika localhost gagal di Windows, coba http://127.0.0.1:11434. LM Studio: aktifkan "Enable CORS".`,
    en: `Could not reach the local server from the browser. Make sure Ollama/LM Studio is running and allows this origin (${origin}). On Windows 11 PowerShell: $env:OLLAMA_ORIGINS="${origin}"; ollama serve (or setx OLLAMA_ORIGINS "${origin}" and restart Ollama). Avoid wildcard OLLAMA_ORIGINS="*" except for temporary local testing. If localhost fails on Windows, try http://127.0.0.1:11434. LM Studio: enable "Enable CORS".`,
  };
}

function bad(id: string, en: string): BrowserLocalUrlResult {
  return { ok: false, error: { id, en } };
}

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || a === 0;
}

export function validateBrowserLocalUrl(raw: string): BrowserLocalUrlResult {
  const input = (raw || '').trim();
  if (!input) return bad('Base URL wajib diisi.', 'Base URL is required.');
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return bad('Base URL tidak valid.', 'Base URL is not valid.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return bad('Hanya http:// atau https:// yang diizinkan.', 'Only http:// or https:// is allowed.');
  }
  if (u.username || u.password) {
    return bad('Kredensial di dalam URL tidak diizinkan.', 'Credentials in the URL are not allowed.');
  }
  const host = u.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (isPrivateIpv4(host)) {
    return bad('Alamat IP privat/link-local tidak diizinkan.', 'Private or link-local IP addresses are not allowed.');
  }
  if (isLoopback) {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return bad('Protokol tidak valid.', 'Invalid protocol.');
    if (!u.port) {
      return bad('Sertakan port, mis. http://localhost:11434.', 'Include a port, e.g. http://localhost:11434.');
    }
  } else {
    if (u.protocol !== 'https:') {
      return bad('Host non-lokal wajib memakai HTTPS.', 'Non-local hosts must use HTTPS.');
    }
    if (host.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(host) || !host.includes('.')) {
      return bad('Gunakan nama host publik, bukan IP/host internal.', 'Use a public hostname, not an IP or internal host.');
    }
  }
  return { ok: true, url: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}` };
}

function detectStyle(baseUrl: string): BrowserLocalApiStyle {
  return /\/v1$/i.test(baseUrl) ? 'openai' : 'ollama';
}

function root(baseUrl: string): string {
  return baseUrl.replace(/\/v1$/i, '').replace(/\/+$/, '');
}

function extractContextLength(modelInfo: unknown): number | null {
  if (!modelInfo || typeof modelInfo !== 'object') return null;
  for (const [k, v] of Object.entries(modelInfo as Record<string, unknown>)) {
    if (k.endsWith('.context_length') || k === 'context_length') {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
  }
  return null;
}

function buildNativeOptionsObject(opts?: OllamaModelOptions): Record<string, unknown> | undefined {
  if (!opts) return undefined;
  const out: Record<string, unknown> = {};
  if (typeof opts.num_ctx === 'number' && Number.isFinite(opts.num_ctx)) out.num_ctx = Math.floor(opts.num_ctx);
  if (typeof opts.num_predict === 'number' && Number.isFinite(opts.num_predict)) out.num_predict = Math.floor(opts.num_predict);
  if (typeof opts.temperature === 'number' && Number.isFinite(opts.temperature)) out.temperature = opts.temperature;
  if (typeof opts.top_p === 'number' && Number.isFinite(opts.top_p)) out.top_p = opts.top_p;
  if (typeof opts.top_k === 'number' && Number.isFinite(opts.top_k)) out.top_k = Math.floor(opts.top_k);
  if (typeof opts.repeat_penalty === 'number' && Number.isFinite(opts.repeat_penalty)) out.repeat_penalty = opts.repeat_penalty;
  if (typeof opts.seed === 'number' && Number.isFinite(opts.seed)) out.seed = Math.floor(opts.seed);
  if (Array.isArray(opts.stop) && opts.stop.length > 0) out.stop = opts.stop;
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildBrowserChatPayload(opts: BrowserLocalChatRequest, style: BrowserLocalApiStyle, stream: boolean): Record<string, unknown> {
  if (style === 'openai') {
    const payload: Record<string, unknown> = {
      model: opts.model,
      messages: opts.messages.map((m) => {
        if (Array.isArray(m.images) && m.images.length > 0 && m.role === 'user') {
          const parts: Array<Record<string, unknown>> = [];
          if (m.content) parts.push({ type: 'text', text: m.content });
          for (const img of m.images) {
            const url = img.startsWith('data:') ? img : `data:image/png;base64,${img}`;
            parts.push({ type: 'image_url', image_url: { url } });
          }
          return { role: m.role, content: parts };
        }
        return {
          role: m.role,
          content: m.content,
          ...(m.tool_name ? { name: m.tool_name } : {}),
        };
      }),
      stream,
    };
    if (typeof opts.options?.temperature === 'number') payload.temperature = opts.options.temperature;
    if (typeof opts.options?.top_p === 'number') payload.top_p = opts.options.top_p;
    if (typeof opts.options?.seed === 'number') payload.seed = opts.options.seed;
    if (typeof opts.options?.num_predict === 'number' && opts.options.num_predict > 0) {
      payload.max_tokens = opts.options.num_predict;
    }
    if (Array.isArray(opts.options?.stop) && opts.options.stop.length > 0) payload.stop = opts.options.stop;
    if (opts.options?.format === 'json') payload.response_format = { type: 'json_object' };
    if (opts.tools && opts.tools.length > 0) payload.tools = opts.tools;
    return payload;
  }

  const payload: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream,
  };
  const nativeOptions = buildNativeOptionsObject(opts.options);
  if (nativeOptions) payload.options = nativeOptions;
  if (typeof opts.options?.think === 'boolean') payload.think = opts.options.think;
  if (opts.options?.format !== undefined) payload.format = opts.options.format;
  if (opts.options?.keep_alive !== undefined) payload.keep_alive = opts.options.keep_alive;
  if (opts.tools && opts.tools.length > 0) payload.tools = opts.tools;
  return payload;
}

function parseOllamaToolCalls(rawCalls: unknown): BrowserLocalToolCall[] | undefined {
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return undefined;
  const out: BrowserLocalToolCall[] = [];
  rawCalls.forEach((tc: unknown, idx: number) => {
    const entry = tc as { id?: string; function?: { name?: string; arguments?: Record<string, unknown> | string } };
    const name = String(entry?.function?.name || '').trim();
    if (!name) return;
    let args: Record<string, unknown> = {};
    const rawArgs = entry?.function?.arguments;
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      args = rawArgs;
    } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        // Keep empty object if malformed
      }
    }
    out.push({
      id: entry?.id || `browser_ollama_tc_${idx}_${Date.now()}`,
      name,
      arguments: args,
    });
  });
  return out.length > 0 ? out : undefined;
}

async function formatHttpError(res: Response, model: string): Promise<string> {
  const body = await res.text().catch(() => '');
  let detail = body.trim();
  try {
    const j = JSON.parse(body) as { error?: string | { message?: string } };
    if (typeof j.error === 'string') detail = j.error;
    else if (j.error && typeof j.error.message === 'string') detail = j.error.message;
  } catch {
    // Keep raw text
  }
  if (res.status === 404 || /model\b[^.]{0,80}\bnot found/i.test(detail)) {
    return `HTTP 404: Model "${model}" tidak ditemukan di Ollama (${detail || 'not found'}). Jalankan "ollama pull ${model}".`;
  }
  return detail ? `HTTP ${res.status}: ${detail.slice(0, 300)}` : `HTTP ${res.status}`;
}

export async function listBrowserLocalModels(
  baseUrl: string,
  fetchImpl: BrowserLocalFetch = (i, init) => fetch(i, init),
  signal?: AbortSignal
): Promise<string[]> {
  const v = validateBrowserLocalUrl(baseUrl);
  if (!v.ok) throw new Error(v.error.en);
  const style = detectStyle(v.url);
  const url = style === 'openai' ? `${v.url}/models` : `${root(v.url)}/api/tags`;
  const res = await fetchImpl(url, { method: 'GET', signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { models?: Array<{ name?: string; model?: string }>; data?: Array<{ id?: string }> };
  const names = style === 'openai'
    ? (data.data || []).map((m) => m.id || '')
    : (data.models || []).map((m) => m.name || m.model || '');
  return names.filter(Boolean);
}

export async function showBrowserLocalModel(
  baseUrl: string,
  model: string,
  fetchImpl: BrowserLocalFetch = (i, init) => fetch(i, init),
  signal?: AbortSignal
): Promise<OllamaModelMetadata | null> {
  const v = validateBrowserLocalUrl(baseUrl);
  if (!v.ok || detectStyle(v.url) === 'openai') return null;
  const cleanModel = (model || '').trim();
  if (!cleanModel) return null;
  try {
    const res = await fetchImpl(`${root(v.url)}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: cleanModel }),
      signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      details?: { parameter_size?: string; family?: string; quantization_level?: string };
      model_info?: Record<string, unknown>;
      capabilities?: unknown;
      parameters?: string;
    };
    const capabilities = Array.isArray(data.capabilities)
      ? data.capabilities.filter((c): c is string => typeof c === 'string').map((c) => c.toLowerCase())
      : [];
    return {
      model: cleanModel,
      contextLength: extractContextLength(data.model_info),
      parameterSize: data.details?.parameter_size,
      quantization: data.details?.quantization_level,
      family: data.details?.family,
      capabilities,
      parameters: typeof data.parameters === 'string' ? data.parameters.slice(0, 2000) : undefined,
    };
  } catch {
    return null;
  }
}

export async function testBrowserLocalConnection(
  baseUrl: string,
  fetchImpl: BrowserLocalFetch = (i, init) => fetch(i, init),
  signal?: AbortSignal
): Promise<BrowserLocalConnectionResult> {
  const v = validateBrowserLocalUrl(baseUrl);
  if (!v.ok) return { ok: false, message: v.error };
  try {
    const models = await listBrowserLocalModels(v.url, fetchImpl, signal);
    return {
      ok: true,
      models,
      message: {
        id: `Terhubung. ${models.length} model ditemukan.`,
        en: `Connected. ${models.length} model(s) found.`,
      },
    };
  } catch (err) {
    const isAbort =
      (err instanceof Error && err.name === 'AbortError') ||
      Boolean(signal?.aborted);
    if (isAbort) {
      return {
        ok: false,
        message: {
          id: 'Koneksi ke server lokal melebihi batas waktu atau dibatalkan. Pastikan Ollama/LM Studio berjalan dan tidak sedang macet.',
          en: 'Connection to the local server timed out or was aborted. Ensure Ollama/LM Studio is running and responsive.',
        },
      };
    }
    const hint = buildCorsHint();
    const detail = err instanceof Error ? err.message : String(err);
    if (/^HTTP \d+/.test(detail)) {
      return {
        ok: false,
        message: { id: `Server lokal menjawab ${detail}. ${hint.id}`, en: `Local server replied ${detail}. ${hint.en}` },
      };
    }
    return { ok: false, message: hint };
  }
}

export async function chatBrowserLocal(opts: BrowserLocalChatRequest): Promise<BrowserLocalChatResult> {
  const v = validateBrowserLocalUrl(opts.baseUrl);
  if (!v.ok) throw new Error(v.error.en);
  const fetchImpl = opts.fetchImpl ?? ((i, init) => fetch(i, init));
  const style = detectStyle(v.url);
  const url = style === 'openai' ? `${v.url}/chat/completions` : `${root(v.url)}/api/chat`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildBrowserChatPayload(opts, style, false)),
    signal: opts.signal,
  });
  if (!res.ok) throw new Error(await formatHttpError(res, opts.model));
  const j = (await res.json()) as {
    error?: string;
    message?: { content?: string; thinking?: string; tool_calls?: unknown };
    choices?: Array<{ message?: { content?: string; tool_calls?: unknown }; finish_reason?: string }>;
    prompt_eval_count?: number;
    eval_count?: number;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
    done_reason?: string;
  };
  if (j.error) throw new Error(String(j.error));
  if (style === 'openai') {
    const choice = j.choices?.[0];
    return {
      text: choice?.message?.content ?? '',
      toolCalls: parseOllamaToolCalls(choice?.message?.tool_calls) || [],
      tokensIn: Number(j.usage?.prompt_tokens || 0),
      tokensOut: Number(j.usage?.completion_tokens || 0),
      doneReason: choice?.finish_reason,
    };
  }
  return {
    text: j.message?.content ?? '',
    ...(j.message?.thinking ? { thinking: j.message.thinking } : {}),
    toolCalls: parseOllamaToolCalls(j.message?.tool_calls) || [],
    tokensIn: Number(j.prompt_eval_count || 0),
    tokensOut: Number(j.eval_count || 0),
    ...(j.done_reason ? { doneReason: j.done_reason } : {}),
  };
}

export async function* streamBrowserLocalChat(
  opts: BrowserLocalChatRequest
): AsyncGenerator<BrowserLocalChunk, void, void> {
  const v = validateBrowserLocalUrl(opts.baseUrl);
  if (!v.ok) throw new Error(v.error.en);
  const fetchImpl = opts.fetchImpl ?? ((i, init) => fetch(i, init));
  const style = detectStyle(v.url);
  const url = style === 'openai' ? `${v.url}/chat/completions` : `${root(v.url)}/api/chat`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildBrowserChatPayload(opts, style, true)),
    signal: opts.signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(!res.ok ? await formatHttpError(res, opts.model) : `HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let finished = false;

  const openAiToolBuffers = new Map<number, { id: string; name: string; args: string }>();
  const flushOpenAiToolCalls = (): BrowserLocalToolCall[] | undefined => {
    if (openAiToolBuffers.size === 0) return undefined;
    const out: BrowserLocalToolCall[] = [];
    for (const idx of Array.from(openAiToolBuffers.keys()).sort((a, b) => a - b)) {
      const entry = openAiToolBuffers.get(idx);
      if (!entry || !entry.name) continue;
      let parsedArgs: Record<string, unknown> = {};
      if (entry.args.trim()) {
        try {
          const parsed = JSON.parse(entry.args);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedArgs = parsed as Record<string, unknown>;
          }
        } catch {
          // Keep empty object if streaming JSON was incomplete
        }
      }
      out.push({ id: entry.id || `call_${idx}`, name: entry.name, arguments: parsedArgs });
    }
    openAiToolBuffers.clear();
    return out.length > 0 ? out : undefined;
  };

  const parseLine = (raw: string): BrowserLocalChunk | null => {
    let line = raw.trim();
    if (!line) return null;
    if (style === 'openai') {
      if (!line.startsWith('data:')) return null;
      line = line.slice(5).trim();
      if (line === '[DONE]') {
        const flushed = flushOpenAiToolCalls();
        return { text: '', ...(flushed ? { toolCalls: flushed } : {}), done: true };
      }
    }
    let j: Record<string, any>;
    try {
      j = JSON.parse(line);
    } catch {
      return null;
    }
    if (j?.error) {
      const errMsg = typeof j.error === 'string' ? j.error : j.error?.message || JSON.stringify(j.error);
      throw new Error(String(errMsg));
    }
    if (style === 'openai') {
      const delta = j?.choices?.[0]?.delta;
      const text: string = delta?.content ?? '';
      const thinking: string | undefined = delta?.reasoning_content || undefined;
      if (Array.isArray(delta?.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc?.index === 'number' ? tc.index : 0;
          const prev = openAiToolBuffers.get(idx) || { id: '', name: '', args: '' };
          if (typeof tc?.id === 'string' && tc.id) {
            prev.id = tc.id;
          }
          if (typeof tc?.function?.name === 'string' && tc.function.name) {
            prev.name += tc.function.name;
          }
          if (typeof tc?.function?.arguments === 'string' && tc.function.arguments) {
            prev.args += tc.function.arguments;
          }
          openAiToolBuffers.set(idx, prev);
        }
      }
      const fin = Boolean(j?.choices?.[0]?.finish_reason);
      const toolCalls = fin ? flushOpenAiToolCalls() : undefined;
      return {
        text,
        ...(thinking ? { thinking } : {}),
        ...(toolCalls ? { toolCalls } : {}),
        done: false,
        doneReason: j?.choices?.[0]?.finish_reason || undefined,
        tokensIn: j?.usage?.prompt_tokens,
        tokensOut: j?.usage?.completion_tokens,
      };
    }
    const toolCalls = parseOllamaToolCalls(j?.message?.tool_calls);
    const thinking: string | undefined = typeof j?.message?.thinking === 'string' && j.message.thinking ? j.message.thinking : undefined;
    return {
      text: j?.message?.content ?? '',
      ...(thinking ? { thinking } : {}),
      ...(toolCalls ? { toolCalls } : {}),
      done: Boolean(j?.done),
      doneReason: typeof j?.done_reason === 'string' ? j.done_reason : undefined,
      tokensIn: j?.prompt_eval_count,
      tokensOut: j?.eval_count,
    };
  };

  try {
    while (!finished) {
      if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const l of lines) {
        if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const c = parseLine(l);
        if (c) {
          yield c;
          if (c.done) {
            finished = true;
            break;
          }
        }
      }
    }
    if (!finished) {
      buf += decoder.decode();
      if (buf.trim()) {
        const c = parseLine(buf);
        if (c) yield c;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
}
