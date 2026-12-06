import type {
  ModelTier,
  OllamaModelOptions,
  ProviderErrorCode,
  ProviderModel,
  ProviderType,
  TriState,
} from '../../src/types';

export interface ProviderAdapterConfig {
  providerKeyId: string;
  provider: ProviderType;
  label: string;
  apiKey: string;
  tierDeclared: ModelTier;
  baseUrl?: string | null;
  authHeader?: string | null;
  chatPath?: string | null;
  customModels?: string[];
  extraHeaders?: Record<string, string>;
  supportsTools?: TriState;
  supportsVision?: TriState;
  ollamaOptions?: OllamaModelOptions;
}

export interface AdapterToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, { type: string; description: string }>;
    required: string[];
  };
}

export interface AdapterMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  imageBase64?: string;
  imageMimeType?: string;
  toolCallId?: string;
  toolName?: string;
  toolProvider?: ProviderType;
  toolModel?: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    thoughtSignature?: string;
    provider?: ProviderType;
    model?: string;
  }>;
}

export interface ChatStreamRequest {
  config: ProviderAdapterConfig;
  modelId: string;
  systemPrompt: string;
  messages: AdapterMessage[];
  tools?: AdapterToolDefinition[];
  ollamaOptions?: OllamaModelOptions;
  signal?: AbortSignal;
}

export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: Record<string, unknown>; thoughtSignature?: string }
  | { type: 'usage'; tokensIn: number; tokensOut: number; cacheReadTokens?: number; cacheCreationTokens?: number }
  | { type: 'truncated'; reason?: string }
  | { type: 'error'; code: ProviderErrorCode; message: string }
  | { type: 'done' };

export interface TestConnectionResult {
  ok: boolean;
  message: string;
  errorCode?: ProviderErrorCode;
}

export interface ModelCapabilities {
  toolCalling: TriState;
  vision: TriState;
  thinking?: TriState;
  maxContext: number | 'unknown';
  maxOutput: number | 'unknown';
}

export interface ProviderAdapter {
  readonly id: ProviderType;
  listModels(config: ProviderAdapterConfig): Promise<ProviderModel[]>;
  testConnection(config: ProviderAdapterConfig): Promise<TestConnectionResult>;
  chatStream(request: ChatStreamRequest): AsyncIterable<StreamEvent>;
  capabilities(modelId: string, config?: ProviderAdapterConfig): ModelCapabilities;
}

export function getSecretsToScrub(config: ProviderAdapterConfig): string[] {
  return [config.apiKey, ...Object.values(config.extraHeaders || {})]
    .map((v) => String(v || '').trim())
    .filter(Boolean);
}

/**
 * Validates and normalizes user-configured Ollama model parameters without imposing artificial
 * low ceilings on context length (num_ctx) or output length (num_predict, including -1 unlimited).
 */
export function sanitizeOllamaModelOptions(raw: unknown): OllamaModelOptions | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: OllamaModelOptions = {};
  let hasAny = false;

  const num = (v: unknown): number | undefined => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
      const parsed = Number(v.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
  };

  const numCtx = num(src.num_ctx);
  if (numCtx !== undefined && numCtx >= 256) {
    out.num_ctx = Math.floor(numCtx);
    hasAny = true;
  }

  const numPredict = num(src.num_predict);
  if (numPredict !== undefined && (numPredict === -1 || numPredict === -2 || numPredict >= 1)) {
    out.num_predict = Math.floor(numPredict);
    hasAny = true;
  }

  const temperature = num(src.temperature);
  if (temperature !== undefined && temperature >= 0 && temperature <= 5) {
    out.temperature = temperature;
    hasAny = true;
  }

  const topP = num(src.top_p);
  if (topP !== undefined && topP > 0 && topP <= 1) {
    out.top_p = topP;
    hasAny = true;
  }

  const topK = num(src.top_k);
  if (topK !== undefined && topK >= 0) {
    out.top_k = Math.floor(topK);
    hasAny = true;
  }

  const repeatPenalty = num(src.repeat_penalty);
  if (repeatPenalty !== undefined && repeatPenalty >= 0 && repeatPenalty <= 5) {
    out.repeat_penalty = repeatPenalty;
    hasAny = true;
  }

  const seed = num(src.seed);
  if (seed !== undefined) {
    out.seed = Math.floor(seed);
    hasAny = true;
  }

  if (Array.isArray(src.stop)) {
    const stops = src.stop
      .filter((s): s is string => typeof s === 'string')
      .map((s) => s.slice(0, 128))
      .filter((s) => s.length > 0)
      .slice(0, 16);
    if (stops.length > 0) {
      out.stop = stops;
      hasAny = true;
    }
  } else if (typeof src.stop === 'string' && src.stop.trim()) {
    const stops = src.stop
      .split(',')
      .map((s) => s.trim().slice(0, 128))
      .filter(Boolean)
      .slice(0, 16);
    if (stops.length > 0) {
      out.stop = stops;
      hasAny = true;
    }
  }

  if (typeof src.think === 'boolean') {
    out.think = src.think;
    hasAny = true;
  }

  if (src.format === 'json') {
    out.format = 'json';
    hasAny = true;
  } else if (src.format && typeof src.format === 'object' && !Array.isArray(src.format)) {
    out.format = src.format as Record<string, unknown>;
    hasAny = true;
  }

  if (typeof src.keep_alive === 'string' && src.keep_alive.trim()) {
    out.keep_alive = src.keep_alive.trim().slice(0, 32);
    hasAny = true;
  } else {
    const ka = num(src.keep_alive);
    if (ka !== undefined && ka >= -1) {
      out.keep_alive = Math.floor(ka);
      hasAny = true;
    }
  }

  return hasAny ? out : undefined;
}

/**
 * Resolves per-chunk stream idle timeout from CARMEN_STREAM_IDLE_TIMEOUT_MS (bounded 50 ms - 600,000 ms).
 * For unrestricted local Ollama streams where defaultMs is 0, returning 0 disables artificial idle timeouts
 * unless CARMEN_STREAM_IDLE_TIMEOUT_MS is explicitly set.
 */
export function resolveStreamIdleTimeoutMs(
  defaultMs = 90_000,
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.CARMEN_STREAM_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return defaultMs;
  const parsed = Number(raw);
  if (parsed === 0 && defaultMs === 0) return 0;
  return Number.isFinite(parsed) && parsed >= 50 && parsed <= 600_000 ? Math.floor(parsed) : defaultMs;
}

export function parseRetryAfterMs(headers: Headers | Record<string, string | undefined> | null | undefined): number | null {
  if (!headers) return null;
  const get = (name: string): string | null => {
    if (headers instanceof Headers) return headers.get(name);
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? (headers[key] ?? null) : null;
  };

  const retryMs = get('retry-after-ms');
  if (retryMs) {
    const trimmedMs = retryMs.trim();
    if (trimmedMs) {
      const parsed = Number(trimmedMs);
      if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
    }
  }

  const retryAfter = get('retry-after');
  if (!retryAfter) return null;
  const trimmedAfter = retryAfter.trim();
  if (!trimmedAfter) return null;
  const seconds = Number(trimmedAfter);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmedAfter);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

export function normalizeProviderError(
  status: number,
  rawMessage: string,
  retryAfterMs?: number | null
): {
  code: ProviderErrorCode;
  message: string;
} {
  const fullRaw = String(rawMessage || '').replace(/\s+/g, ' ').trim();
  const lower = fullRaw.toLowerCase();
  const cleanedRaw = fullRaw.slice(0, 240);
  const statusTag = status > 0 ? ` (HTTP ${status})` : '';
  const detailSuffix = cleanedRaw ? ` Detail: ${cleanedRaw}` : '';
  const retryHint =
    typeof retryAfterMs === 'number' && retryAfterMs > 0
      ? ` Coba lagi setelah ${Math.max(1, Math.ceil(retryAfterMs / 1000))} detik.`
      : '';

  const isExplicitInvalidAuth =
    status === 401 ||
    status === 403 ||
    lower.includes('invalid api key') ||
    lower.includes('incorrect api key') ||
    lower.includes('api key not valid') ||
    lower.includes('api_key_invalid') ||
    lower.includes('invalid_api_key') ||
    lower.includes('unauthorized') ||
    lower.includes('invalid x-api-key') ||
    lower.includes('invalid_token') ||
    lower.includes('authentication_error');

  if (isExplicitInvalidAuth && status !== 402 && status !== 429) {
    return {
      code: 'AUTH_INVALID',
      message: `Key ditolak oleh provider${statusTag}. Periksa key di Pengaturan > Provider.${detailSuffix}`,
    };
  }

  const isPerMinuteRateLimit =
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('too many requests') ||
    lower.includes('tokens per min') ||
    lower.includes('requests per min') ||
    /\b(?:tpm|rpm)\b/.test(lower);

  const isQuotaOrCreditExhausted =
    status === 402 ||
    lower.includes('insufficient_quota') ||
    lower.includes('insufficient_credits') ||
    lower.includes('payment required') ||
    lower.includes('credit balance is too low') ||
    lower.includes('more credits') ||
    lower.includes('out of credits') ||
    lower.includes('credits exhausted') ||
    lower.includes('billing hard limit') ||
    lower.includes('billing_error') ||
    lower.includes('exceeded your current quota') ||
    lower.includes('usage limit') ||
    lower.includes('daily limit') ||
    lower.includes('monthly limit') ||
    lower.includes('spend limit') ||
    lower.includes('tokens per day') ||
    lower.includes('requests per day') ||
    /\b(?:tpd|rpd)\b/.test(lower) ||
    (!isPerMinuteRateLimit &&
      lower.includes('quota') &&
      (lower.includes('billing') || lower.includes('credit') || lower.includes('exceeded')));

  if (isQuotaOrCreditExhausted) {
    return {
      code: 'QUOTA_EXCEEDED',
      message: `Kuota atau saldo token/kredit akun provider habis${statusTag}. Beralih ke model cadangan.${retryHint}${detailSuffix}`,
    };
  }

  const isRateLimited =
    status === 429 ||
    isPerMinuteRateLimit ||
    lower.includes('resource_exhausted') ||
    lower.includes('resource exhausted');

  if (isRateLimited) {
    return {
      code: 'RATE_LIMIT',
      message: `Batas permintaan atau token per menit (rate limit) provider tercapai${statusTag}.${retryHint}${detailSuffix}`,
    };
  }

  if (lower.includes('api key')) {
    return {
      code: 'AUTH_INVALID',
      message: `Key ditolak oleh provider${statusTag}. Periksa key di Pengaturan > Provider.${detailSuffix}`,
    };
  }

  if (
    status === 404 ||
    lower.includes('model_not_found') ||
    lower.includes('model not found') ||
    /\bmodel\b[^.]{0,60}\b(?:not found|does not exist)\b/i.test(cleanedRaw) ||
    (lower.includes('does not exist') && lower.includes('model'))
  ) {
    return {
      code: 'MODEL_NOT_FOUND',
      message: `Model tidak ditemukan pada provider ini${statusTag}. Segarkan daftar model di Pengaturan.${detailSuffix}`,
    };
  }

  if (
    status === 413 ||
    lower.includes('context_length_exceeded') ||
    lower.includes('context length') ||
    lower.includes('maximum context') ||
    lower.includes('too many tokens') ||
    lower.includes('prompt is too long') ||
    lower.includes('input is too long') ||
    lower.includes('exceeds the maximum number of tokens') ||
    lower.includes('token limit') ||
    lower.includes('reduce the length')
  ) {
    return {
      code: 'CONTEXT_TOO_LONG',
      message: `Konteks percakapan melebihi kapasitas model${statusTag}. Riwayat percakapan perlu dipadatkan atau beralih ke model dengan jendela konteks lebih besar.`,
    };
  }

  if (status >= 500 || lower.includes('overloaded') || lower.includes('unavailable') || lower.includes('fetch failed')) {
    return {
      code: 'PROVIDER_DOWN',
      message: `Layanan provider sedang tidak tersedia atau mengalami gangguan jaringan${statusTag}.${retryHint}${detailSuffix}`,
    };
  }
  return {
    code: 'UNKNOWN',
    message: cleanedRaw ? `${statusTag ? `[HTTP ${status}] ` : ''}${cleanedRaw}` : 'Terjadi kesalahan saat menghubungi provider.',
  };
}
