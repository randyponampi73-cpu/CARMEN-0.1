/**
 * Browser-direct access to a local Ollama / LM Studio server.
 * No credentials are sent; the user's server must allow this origin (OLLAMA_ORIGINS / CORS).
 * All network functions accept an injectable fetch for testing.
 */

export type BrowserLocalFetch = (input: string, init?: RequestInit) => Promise<Response>;
export type BrowserLocalApiStyle = 'ollama' | 'openai';

export interface BrowserLocalMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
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

export interface BrowserLocalChunk {
  text: string;
  done: boolean;
  tokensIn?: number;
  tokensOut?: number;
}

const CORS_HINT: BrowserLocalMessageText = {
  id: 'Tidak dapat terhubung ke server lokal dari browser. Pastikan Ollama/LM Studio berjalan dan izinkan origin ini, mis. jalankan Ollama dengan OLLAMA_ORIGINS="*" (atau origin aplikasi ini), lalu restart. LM Studio: aktifkan "Enable CORS".',
  en: 'Could not reach the local server from the browser. Make sure Ollama/LM Studio is running and allows this origin, e.g. start Ollama with OLLAMA_ORIGINS="*" (or this app origin) and restart it. LM Studio: enable "Enable CORS".',
};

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
    const detail = err instanceof Error ? err.message : String(err);
    if (/^HTTP \d+/.test(detail)) {
      return {
        ok: false,
        message: { id: `Server lokal menjawab ${detail}. ${CORS_HINT.id}`, en: `Local server replied ${detail}. ${CORS_HINT.en}` },
      };
    }
    return { ok: false, message: CORS_HINT };
  }
}

export async function* streamBrowserLocalChat(opts: {
  baseUrl: string;
  model: string;
  messages: BrowserLocalMessage[];
  signal?: AbortSignal;
  fetchImpl?: BrowserLocalFetch;
}): AsyncGenerator<BrowserLocalChunk, void, void> {
  const v = validateBrowserLocalUrl(opts.baseUrl);
  if (!v.ok) throw new Error(v.error.en);
  const fetchImpl = opts.fetchImpl ?? ((i, init) => fetch(i, init));
  const style = detectStyle(v.url);
  const url = style === 'openai' ? `${v.url}/chat/completions` : `${root(v.url)}/api/chat`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: opts.model, messages: opts.messages, stream: true }),
    signal: opts.signal,
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let finished = false;

  const parseLine = (raw: string): BrowserLocalChunk | null => {
    let line = raw.trim();
    if (!line) return null;
    if (style === 'openai') {
      if (!line.startsWith('data:')) return null;
      line = line.slice(5).trim();
      if (line === '[DONE]') return { text: '', done: true };
    }
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      return null;
    }
    if (style === 'openai') {
      const text: string = j?.choices?.[0]?.delta?.content ?? '';
      const fin = Boolean(j?.choices?.[0]?.finish_reason);
      return {
        text,
        done: fin,
        tokensIn: j?.usage?.prompt_tokens,
        tokensOut: j?.usage?.completion_tokens,
      };
    }
    if (j?.error) throw new Error(String(j.error));
    return {
      text: j?.message?.content ?? '',
      done: Boolean(j?.done),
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
        const c = parseLine(l);
        if (c) {
          yield c;
          if (c.done) finished = true;
        }
      }
    }
    if (!finished && buf.trim()) {
      const c = parseLine(buf);
      if (c) yield c;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
}
