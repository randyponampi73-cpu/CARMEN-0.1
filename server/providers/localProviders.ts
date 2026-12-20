import { enrichProviderModel } from '../../shared/modelIdentity';
import type {
  LocalProviderId,
  OllamaModelMetadata,
  OllamaModelOptions,
  ProviderModel,
  TriState,
} from '../../src/types';
import {
  parseLocalProviderAllowlist,
  readResponseTextWithLimit,
  safeOutboundFetch,
  scrubSecrets,
  validateLocalProviderUrl,
  type DnsLookupFn,
  type PinnedTransportFn,
} from '../security';
import {
  getSecretsToScrub,
  normalizeProviderError,
  resolveStreamIdleTimeoutMs,
  sanitizeOllamaModelOptions,
  type ChatStreamRequest,
  type ModelCapabilities,
  type ProviderAdapter,
  type ProviderAdapterConfig,
  type StreamEvent,
  type TestConnectionResult,
} from './types';

export const DEFAULT_LOCAL_PROVIDER_URLS: Record<LocalProviderId, string> = {
  ollama: 'http://localhost:11434',
  lmstudio: 'http://localhost:1234',
};

const METADATA_TIMEOUT_MS = 15_000;
const HEALTH_TIMEOUT_MS = 5_000;
const LMSTUDIO_STREAM_CONNECT_TIMEOUT_MS = 60_000;
const LMSTUDIO_STREAM_IDLE_TIMEOUT_MS = 300_000;
const METADATA_MAX_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_MODEL_METADATA = 128;

const VISION_LOCAL_MODEL_RE =
  /(llava|bakllava|minicpm-v|llama-?3\.2-?vision|qwen2(?:\.5)?-?vl|qwen3-?vl|gemma-?3|pixtral|moondream|internvl|vision)/i;
const THINKING_LOCAL_MODEL_RE = /(deepseek-r1|qwq|qwen3|gpt-oss|magistral|thinking|reason)/i;

export interface LocalProviderAdapterOptions {
  env?: NodeJS.ProcessEnv;
  lookupFn?: DnsLookupFn;
  transportFn?: PinnedTransportFn;
}

export interface OllamaNonStreamingResult {
  content: string;
  thinking?: string;
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  tokensIn: number;
  tokensOut: number;
  doneReason?: string;
}

export interface OllamaEmbedResult {
  model: string;
  embeddings: number[][];
}

function normalizeLocalBaseUrl(provider: LocalProviderId, rawBaseUrl: string | null | undefined, env: NodeJS.ProcessEnv): string {
  const candidate = (rawBaseUrl || '').trim() || DEFAULT_LOCAL_PROVIDER_URLS[provider];
  const check = validateLocalProviderUrl(candidate, env);
  if (!check.valid || !check.normalized) {
    throw new Error(check.error || 'Base URL provider lokal tidak valid atau tidak ada dalam allowlist.');
  }
  return check.normalized;
}

function stripTrailingV1(url: string): string {
  return url.replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
}

function ensureV1Base(url: string): string {
  const cleaned = url.replace(/\/+$/, '');
  return /\/v1$/i.test(cleaned) ? cleaned : `${cleaned}/v1`;
}

const LOCAL_SENTINEL_KEYS = new Set(['local', 'ollama', 'lm-studio', 'ollama-local', 'lmstudio-local']);

function buildLocalHeaders(config: ProviderAdapterConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const key = (config.apiKey || '').trim();
  if (key && !LOCAL_SENTINEL_KEYS.has(key.toLowerCase())) {
    headers['Authorization'] = `Bearer ${key}`;
  }
  if (config.extraHeaders) {
    for (const [k, v] of Object.entries(config.extraHeaders)) {
      if (k && v) headers[k] = v;
    }
  }
  return headers;
}

function inferLocalVision(modelId: string, config?: ProviderAdapterConfig, metadata?: OllamaModelMetadata | null): TriState {
  if (config?.supportsVision && config.supportsVision !== 'unknown') {
    return config.supportsVision;
  }
  if (metadata?.capabilities?.includes('vision')) {
    return 'yes';
  }
  return VISION_LOCAL_MODEL_RE.test(modelId) ? 'yes' : 'unknown';
}

function inferLocalTools(config?: ProviderAdapterConfig, metadata?: OllamaModelMetadata | null): TriState {
  if (config?.supportsTools && config.supportsTools !== 'unknown') {
    return config.supportsTools;
  }
  if (metadata?.capabilities && metadata.capabilities.length > 0) {
    return metadata.capabilities.includes('tools') ? 'yes' : 'unknown';
  }
  return 'unknown';
}

function inferLocalThinking(modelId: string, metadata?: OllamaModelMetadata | null): TriState {
  if (metadata?.capabilities?.includes('thinking')) {
    return 'yes';
  }
  return THINKING_LOCAL_MODEL_RE.test(modelId) ? 'yes' : 'unknown';
}

export function extractOllamaContextLength(modelInfo: unknown): number | null {
  if (!modelInfo || typeof modelInfo !== 'object') return null;
  for (const [key, val] of Object.entries(modelInfo as Record<string, unknown>)) {
    if (key.endsWith('.context_length') || key === 'context_length') {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
  }
  return null;
}

function formatLocalConnectionError(provider: LocalProviderId, raw: string, baseUrl?: string | null): string {
  const label = provider === 'ollama' ? 'Ollama' : 'LM Studio';
  if (/ECONNREFUSED|connect\s+ECONNREFUSED|fetch failed|socket hang up/i.test(raw)) {
    const hint =
      provider === 'ollama'
        ? 'Pastikan daemon Ollama sedang berjalan (`ollama serve`) dan dapat dijangkau di '
        : 'Pastikan server lokal LM Studio sedang aktif di ';
    return `${label} lokal tidak merespons (${raw}). ${hint}${baseUrl || DEFAULT_LOCAL_PROVIDER_URLS[provider]}.`;
  }
  return raw;
}

function buildNativeOllamaOptions(opts?: OllamaModelOptions): Record<string, unknown> | undefined {
  if (!opts) return undefined;
  const native: Record<string, unknown> = {};
  if (typeof opts.num_ctx === 'number') native.num_ctx = opts.num_ctx;
  if (typeof opts.num_predict === 'number') native.num_predict = opts.num_predict;
  if (typeof opts.temperature === 'number') native.temperature = opts.temperature;
  if (typeof opts.top_p === 'number') native.top_p = opts.top_p;
  if (typeof opts.top_k === 'number') native.top_k = opts.top_k;
  if (typeof opts.repeat_penalty === 'number') native.repeat_penalty = opts.repeat_penalty;
  if (typeof opts.seed === 'number') native.seed = opts.seed;
  if (Array.isArray(opts.stop) && opts.stop.length > 0) native.stop = opts.stop;
  return Object.keys(native).length > 0 ? native : undefined;
}

function shouldForceOpenAiCompatPath(config: ProviderAdapterConfig): boolean {
  const rawBase = (config.baseUrl || '').trim();
  const rawPath = (config.chatPath || '').trim();
  if (/\/v1\/?$/i.test(rawBase)) return true;
  if (/^\/v1\//i.test(rawPath)) return true;
  return false;
}

function buildNativeOllamaMessages(req: ChatStreamRequest): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (req.systemPrompt.trim()) {
    messages.push({ role: 'system', content: req.systemPrompt });
  }
  for (const msg of req.messages) {
    if (msg.role === 'user' && msg.imageBase64 && req.config.supportsVision !== 'no') {
      messages.push({
        role: 'user',
        content: msg.content,
        images: [msg.imageBase64],
      });
    } else if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      messages.push({
        role: 'assistant',
        content: msg.content || '',
        tool_calls: msg.toolCalls.map((tc) => ({
          function: {
            name: tc.name,
            arguments: tc.arguments ?? {},
          },
        })),
      });
    } else if (msg.role === 'tool') {
      messages.push({
        role: 'tool',
        content: msg.content,
        ...(msg.toolName ? { tool_name: msg.toolName } : {}),
      });
    } else {
      messages.push({
        role: msg.role,
        content: msg.content,
      });
    }
  }
  return messages;
}

function buildOpenAiCompatMessages(req: ChatStreamRequest): Array<Record<string, unknown>> {
  const openAiMessages: Array<Record<string, unknown>> = [];
  if (req.systemPrompt.trim()) {
    openAiMessages.push({ role: 'system', content: req.systemPrompt });
  }
  for (const msg of req.messages) {
    if (msg.role === 'user' && msg.imageBase64 && req.config.supportsVision !== 'no') {
      const mime = msg.imageMimeType || 'image/png';
      openAiMessages.push({
        role: 'user',
        content: [
          { type: 'text', text: msg.content },
          { type: 'image_url', image_url: { url: `data:${mime};base64,${msg.imageBase64}` } },
        ],
      });
    } else if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      openAiMessages.push({
        role: 'assistant',
        content: msg.content || null,
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments ?? {}),
          },
        })),
      });
    } else if (msg.role === 'tool') {
      openAiMessages.push({
        role: 'tool',
        tool_call_id: msg.toolCallId || 'tool_call',
        content: msg.content,
      });
    } else {
      openAiMessages.push({
        role: msg.role,
        content: msg.content,
      });
    }
  }
  return openAiMessages;
}

export class LocalProviderAdapter implements ProviderAdapter {
  readonly id: LocalProviderId;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly lookupFn?: DnsLookupFn;
  private readonly transportFn?: PinnedTransportFn;
  private readonly metadataCache = new Map<string, OllamaModelMetadata>();

  constructor(providerId: LocalProviderId, options?: LocalProviderAdapterOptions) {
    this.id = providerId;
    this.env = options?.env;
    this.lookupFn = options?.lookupFn;
    this.transportFn = options?.transportFn;
  }

  private getEnv(): NodeJS.ProcessEnv {
    return this.env ?? process.env;
  }

  private getMetadataCacheKey(baseUrl: string | null | undefined, modelId: string): string {
    const root = stripTrailingV1((baseUrl || DEFAULT_LOCAL_PROVIDER_URLS[this.id]).trim()).toLowerCase();
    return `${root}::${modelId.trim()}`;
  }

  private setCachedMetadata(key: string, meta: OllamaModelMetadata): void {
    if (this.metadataCache.has(key)) {
      this.metadataCache.delete(key);
    } else if (this.metadataCache.size >= MAX_CACHED_MODEL_METADATA) {
      const oldest = this.metadataCache.keys().next().value;
      if (oldest !== undefined) this.metadataCache.delete(oldest);
    }
    this.metadataCache.set(key, meta);
  }

  private getCachedMetadata(modelId: string, config?: ProviderAdapterConfig): OllamaModelMetadata | null {
    const exact = this.metadataCache.get(this.getMetadataCacheKey(config?.baseUrl, modelId));
    if (exact) return exact;
    if (config?.baseUrl?.trim()) {
      return null;
    }
    const suffix = `::${modelId.trim()}`;
    for (const [k, v] of this.metadataCache.entries()) {
      if (k.endsWith(suffix)) return v;
    }
    return null;
  }

  protected localFetch(
    url: string,
    init: RequestInit,
    timeoutMs = METADATA_TIMEOUT_MS,
    streamIdleTimeoutMs?: number
  ): Promise<Response> {
    return safeOutboundFetch(url, init, {
      timeoutMs,
      ...(typeof streamIdleTimeoutMs === 'number' ? { streamIdleTimeoutMs } : {}),
      maxRedirects: 0,
      urlPolicy: 'local_provider',
      localAllowlistEnv: this.getEnv(),
      ...(this.lookupFn ? { lookupFn: this.lookupFn } : {}),
      ...(this.transportFn ? { transportFn: this.transportFn } : {}),
    });
  }

  capabilities(modelId: string, config?: ProviderAdapterConfig): ModelCapabilities {
    const cached = this.id === 'ollama' ? this.getCachedMetadata(modelId, config) : null;
    const configuredCtx = config?.ollamaOptions?.num_ctx;
    const maxContext: number | 'unknown' =
      typeof configuredCtx === 'number' && configuredCtx > 0
        ? configuredCtx
        : cached?.contextLength && cached.contextLength > 0
          ? cached.contextLength
          : 'unknown';
    return {
      toolCalling: inferLocalTools(config, cached),
      vision: inferLocalVision(modelId, config, cached),
      thinking: this.id === 'ollama' ? inferLocalThinking(modelId, cached) : 'unknown',
      maxContext,
      maxOutput: 'unknown',
    };
  }

  /**
   * Inspects an installed Ollama model via POST /api/show to obtain real context_length,
   * capabilities (tools, vision, thinking), quantization, and parameter configuration.
   */
  async showModel(
    config: ProviderAdapterConfig,
    modelId: string,
    signal?: AbortSignal
  ): Promise<OllamaModelMetadata | null> {
    if (this.id !== 'ollama') return null;
    const cleanModel = String(modelId || '').trim();
    if (!cleanModel) return null;

    const baseUrl = normalizeLocalBaseUrl(this.id, config.baseUrl, this.getEnv());
    const rootUrl = stripTrailingV1(baseUrl);
    const headers = buildLocalHeaders(config);

    try {
      const res = await this.localFetch(
        `${rootUrl}/api/show`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: cleanModel }),
          signal,
        },
        METADATA_TIMEOUT_MS
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const rawText = await readResponseTextWithLimit(res, METADATA_MAX_BYTES);
      const parsed = JSON.parse(rawText) as {
        details?: { parameter_size?: string; family?: string; quantization_level?: string };
        model_info?: Record<string, unknown>;
        capabilities?: unknown;
        parameters?: string;
      };
      const capabilities = Array.isArray(parsed.capabilities)
        ? parsed.capabilities.filter((c): c is string => typeof c === 'string').map((c) => c.toLowerCase())
        : [];
      const meta: OllamaModelMetadata = {
        model: cleanModel,
        contextLength: extractOllamaContextLength(parsed.model_info),
        parameterSize: parsed.details?.parameter_size,
        quantization: parsed.details?.quantization_level,
        family: parsed.details?.family,
        capabilities,
        parameters: typeof parsed.parameters === 'string' ? parsed.parameters.slice(0, 2000) : undefined,
      };
      this.setCachedMetadata(this.getMetadataCacheKey(rootUrl, cleanModel), meta);
      return meta;
    } catch {
      return null;
    }
  }

  async listModels(config: ProviderAdapterConfig): Promise<ProviderModel[]> {
    const baseUrl = normalizeLocalBaseUrl(this.id, config.baseUrl, this.getEnv());
    const headers = buildLocalHeaders(config);

    if (this.id === 'ollama') {
      const rootUrl = stripTrailingV1(baseUrl);
      const res = await this.localFetch(`${rootUrl}/api/tags`, { method: 'GET', headers }, METADATA_TIMEOUT_MS);
      const rawText = await readResponseTextWithLimit(res, METADATA_MAX_BYTES);
      if (!res.ok) {
        const norm = normalizeProviderError(res.status, rawText);
        throw new Error(scrubSecrets(norm.message, getSecretsToScrub(config)));
      }
      const parsed = JSON.parse(rawText) as {
        models?: Array<{
          name?: string;
          model?: string;
          details?: { parameter_size?: string; family?: string; quantization_level?: string };
        }>;
      };
      const today = new Date().toISOString().slice(0, 10);
      const items = Array.isArray(parsed.models) ? parsed.models : [];

      // Enrich up to 24 discovered models via /api/show in bounded parallel batches (best-effort)
      const metaById = new Map<string, OllamaModelMetadata>();
      const idsToInspect = items
        .map((m) => String(m.name || m.model || '').trim())
        .filter(Boolean)
        .slice(0, 24);
      const BATCH_SIZE = 6;
      for (let i = 0; i < idsToInspect.length; i += BATCH_SIZE) {
        const batch = idsToInspect.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(batch.map((id) => this.showModel(config, id)));
        for (let j = 0; j < batch.length; j += 1) {
          if (results[j]) metaById.set(batch[j], results[j]!);
        }
      }

      const out: ProviderModel[] = [];
      for (const m of items) {
        const id = String(m.name || m.model || '').trim();
        if (!id) continue;
        const meta = metaById.get(id) ?? null;
        const paramSize = meta?.parameterSize || m.details?.parameter_size;
        const param = paramSize ? ` (${paramSize})` : '';
        const model: ProviderModel = {
          id,
          name: `${id}${param}`,
          provider: 'ollama',
          providerKeyId: config.providerKeyId,
          providerLabel: config.label,
          tier: 'free',
          tierNote: 'Lokal (Ollama)',
          toolCalling: inferLocalTools(config, meta),
          vision: inferLocalVision(id, config, meta),
          thinking: inferLocalThinking(id, meta),
          streaming: true,
          structuredOutput: 'yes',
          maxContext: meta?.contextLength && meta.contextLength > 0 ? meta.contextLength : 'unknown',
          maxOutput: 'unknown',
          source: 'local-ollama',
          lastVerified: today,
          ...(meta ? { ollamaMetadata: meta } : {}),
        };
        out.push(enrichProviderModel(model));
      }
      return out;
    }

    // LM Studio (OpenAI-compatible /v1/models)
    const v1Base = ensureV1Base(baseUrl);
    const res = await this.localFetch(`${v1Base}/models`, { method: 'GET', headers }, METADATA_TIMEOUT_MS);
    const rawText = await readResponseTextWithLimit(res, METADATA_MAX_BYTES);
    if (!res.ok) {
      const norm = normalizeProviderError(res.status, rawText);
      throw new Error(scrubSecrets(norm.message, getSecretsToScrub(config)));
    }
    const parsed = JSON.parse(rawText) as {
      data?: Array<{ id?: string; object?: string }>;
    };
    const today = new Date().toISOString().slice(0, 10);
    const items = Array.isArray(parsed.data) ? parsed.data : [];
    const out: ProviderModel[] = [];
    for (const m of items) {
      const id = String(m.id || '').trim();
      if (!id) continue;
      const model: ProviderModel = {
        id,
        name: id,
        provider: 'lmstudio',
        providerKeyId: config.providerKeyId,
        providerLabel: config.label,
        tier: 'free',
        tierNote: 'Lokal (LM Studio)',
        toolCalling: config.supportsTools ?? 'unknown',
        vision: inferLocalVision(id, config),
        streaming: true,
        maxContext: 'unknown',
        maxOutput: 'unknown',
        source: 'local-lmstudio',
        lastVerified: today,
      };
      out.push(enrichProviderModel(model));
    }
    return out;
  }

  async testConnection(config: ProviderAdapterConfig): Promise<TestConnectionResult> {
    try {
      const models = await this.listModels(config);
      const label = this.id === 'ollama' ? 'Ollama' : 'LM Studio';
      return {
        ok: true,
        message: `${label} lokal terhubung (${models.length} model tersedia).`,
      };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        errorCode: 'PROVIDER_DOWN',
        message: scrubSecrets(formatLocalConnectionError(this.id, raw, config.baseUrl), getSecretsToScrub(config)),
      };
    }
  }

  /**
   * Non-streaming native Ollama chat helper (stream: false) with full options/tools/format/think support.
   */
  async chatOnce(req: ChatStreamRequest): Promise<OllamaNonStreamingResult> {
    if (this.id !== 'ollama') {
      throw new Error('chatOnce hanya didukung pada OllamaAdapter.');
    }
    const secrets = getSecretsToScrub(req.config);
    const baseUrl = normalizeLocalBaseUrl(this.id, req.config.baseUrl, this.getEnv());
    const rootUrl = stripTrailingV1(baseUrl);
    const headers = buildLocalHeaders(req.config);
    const effectiveOpts = sanitizeOllamaModelOptions({
      ...(req.config.ollamaOptions || {}),
      ...(req.ollamaOptions || {}),
    });

    const payload: Record<string, unknown> = {
      model: req.modelId,
      messages: buildNativeOllamaMessages(req),
      stream: false,
    };
    const nativeOptions = buildNativeOllamaOptions(effectiveOpts);
    if (nativeOptions) payload.options = nativeOptions;
    if (typeof effectiveOpts?.think === 'boolean') payload.think = effectiveOpts.think;
    if (effectiveOpts?.format !== undefined) payload.format = effectiveOpts.format;
    if (effectiveOpts?.keep_alive !== undefined) payload.keep_alive = effectiveOpts.keep_alive;
    if (req.tools && req.tools.length > 0 && req.config.supportsTools !== 'no') {
      payload.tools = req.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    const res = await this.localFetch(
      `${rootUrl}/api/chat`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: req.signal,
      },
      0, // Unrestricted local Ollama generation time
      0
    );
    const rawText = await readResponseTextWithLimit(res, 16 * 1024 * 1024);
    if (!res.ok) {
      const norm = normalizeProviderError(res.status, rawText);
      const hint =
        norm.code === 'MODEL_NOT_FOUND'
          ? ` Jalankan "ollama pull ${req.modelId}" untuk memasang model ini.`
          : '';
      throw new Error(scrubSecrets(`${norm.message}${hint}`, secrets));
    }

    const parsed = JSON.parse(rawText) as {
      error?: string;
      message?: {
        content?: string;
        thinking?: string;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: Record<string, unknown> | string };
        }>;
      };
      prompt_eval_count?: number;
      eval_count?: number;
      done_reason?: string;
    };
    if (parsed.error) {
      throw new Error(scrubSecrets(parsed.error, secrets));
    }

    const toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    if (Array.isArray(parsed.message?.tool_calls)) {
      parsed.message.tool_calls.forEach((tc, idx) => {
        const name = String(tc.function?.name || '').trim();
        if (!name) return;
        let args: Record<string, unknown> = {};
        if (tc.function?.arguments && typeof tc.function.arguments === 'object' && !Array.isArray(tc.function.arguments)) {
          args = tc.function.arguments;
        } else if (typeof tc.function?.arguments === 'string' && tc.function.arguments.trim()) {
          try {
            const parsedArgs = JSON.parse(tc.function.arguments);
            if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
              args = parsedArgs as Record<string, unknown>;
            }
          } catch {
            args = {};
          }
        }
        toolCalls.push({
          id: tc.id || `ollama_tc_${idx}_${Date.now()}`,
          name,
          arguments: args,
        });
      });
    }

    return {
      content: parsed.message?.content ?? '',
      ...(parsed.message?.thinking ? { thinking: parsed.message.thinking } : {}),
      toolCalls,
      tokensIn: Number(parsed.prompt_eval_count || 0),
      tokensOut: Number(parsed.eval_count || 0),
      ...(parsed.done_reason ? { doneReason: parsed.done_reason } : {}),
    };
  }

  /**
   * Generates embeddings via native Ollama POST /api/embed.
   */
  async embed(
    config: ProviderAdapterConfig,
    modelId: string,
    input: string | string[],
    signal?: AbortSignal
  ): Promise<OllamaEmbedResult> {
    if (this.id !== 'ollama') {
      throw new Error('embed hanya didukung pada OllamaAdapter.');
    }
    const secrets = getSecretsToScrub(config);
    const baseUrl = normalizeLocalBaseUrl(this.id, config.baseUrl, this.getEnv());
    const rootUrl = stripTrailingV1(baseUrl);
    const headers = buildLocalHeaders(config);

    const res = await this.localFetch(
      `${rootUrl}/api/embed`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: modelId, input }),
        signal,
      },
      0,
      0
    );
    const rawText = await readResponseTextWithLimit(res, 16 * 1024 * 1024);
    if (!res.ok) {
      const norm = normalizeProviderError(res.status, rawText);
      throw new Error(scrubSecrets(norm.message, secrets));
    }
    const parsed = JSON.parse(rawText) as { model?: string; embeddings?: number[][] };
    return {
      model: parsed.model || modelId,
      embeddings: Array.isArray(parsed.embeddings) ? parsed.embeddings : [],
    };
  }

  async *chatStream(req: ChatStreamRequest): AsyncIterable<StreamEvent> {
    const secrets = getSecretsToScrub(req.config);
    if (req.signal?.aborted) {
      yield { type: 'done' };
      return;
    }

    let normalizedBaseUrl: string;
    try {
      normalizedBaseUrl = normalizeLocalBaseUrl(this.id, req.config.baseUrl, this.getEnv());
    } catch (err) {
      yield {
        type: 'error',
        code: 'PROVIDER_DOWN',
        message: scrubSecrets(err instanceof Error ? err.message : String(err), secrets),
      };
      return;
    }

    const useNativeOllama = this.id === 'ollama' && !shouldForceOpenAiCompatPath(req.config);
    const headers = buildLocalHeaders(req.config);
    const effectiveOpts = sanitizeOllamaModelOptions({
      ...(req.config.ollamaOptions || {}),
      ...(req.ollamaOptions || {}),
    });

    // Local Ollama uses unrestricted timeouts (0 = disabled unless user explicitly configures CARMEN_STREAM_IDLE_TIMEOUT_MS)
    const connectTimeoutMs = this.id === 'ollama' ? 0 : LMSTUDIO_STREAM_CONNECT_TIMEOUT_MS;
    const idleTimeoutMs =
      this.id === 'ollama'
        ? resolveStreamIdleTimeoutMs(0, this.env)
        : resolveStreamIdleTimeoutMs(LMSTUDIO_STREAM_IDLE_TIMEOUT_MS, this.env);

    const openOpenAiCompatStream = async (): Promise<Response> => {
      const v1Base = ensureV1Base(normalizedBaseUrl);
      const rawChatPath = (req.config.chatPath || '/chat/completions').trim();
      const prefixed = rawChatPath.startsWith('/') ? rawChatPath : `/${rawChatPath}`;
      const chatPath = /^\/v1(\/|$)/i.test(prefixed) ? prefixed.replace(/^\/v1(?=\/|$)/i, '') || '/chat/completions' : prefixed;
      const url = `${v1Base}${chatPath}`;
      const payload: Record<string, unknown> = {
        model: req.modelId,
        messages: buildOpenAiCompatMessages(req),
        stream: true,
        stream_options: { include_usage: true },
      };
      if (typeof effectiveOpts?.temperature === 'number') payload.temperature = effectiveOpts.temperature;
      if (typeof effectiveOpts?.top_p === 'number') payload.top_p = effectiveOpts.top_p;
      if (typeof effectiveOpts?.seed === 'number') payload.seed = effectiveOpts.seed;
      if (typeof effectiveOpts?.num_predict === 'number' && effectiveOpts.num_predict > 0) {
        payload.max_tokens = effectiveOpts.num_predict;
      }
      if (Array.isArray(effectiveOpts?.stop) && effectiveOpts.stop.length > 0) {
        payload.stop = effectiveOpts.stop;
      }
      if (effectiveOpts?.format === 'json') {
        payload.response_format = { type: 'json_object' };
      }
      if (req.tools && req.tools.length > 0 && req.config.supportsTools !== 'no') {
        payload.tools = req.tools.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
        }));
      }
      return this.localFetch(
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: req.signal,
        },
        connectTimeoutMs,
        idleTimeoutMs
      );
    };

    let res: Response;
    let activeProtocol: 'ollama-native' | 'openai-sse' = useNativeOllama ? 'ollama-native' : 'openai-sse';

    try {
      if (useNativeOllama) {
        const rootUrl = stripTrailingV1(normalizedBaseUrl);
        const nativePayload: Record<string, unknown> = {
          model: req.modelId,
          messages: buildNativeOllamaMessages(req),
          stream: true,
        };
        const nativeOptions = buildNativeOllamaOptions(effectiveOpts);
        if (nativeOptions) nativePayload.options = nativeOptions;
        if (typeof effectiveOpts?.think === 'boolean') nativePayload.think = effectiveOpts.think;
        if (effectiveOpts?.format !== undefined) nativePayload.format = effectiveOpts.format;
        if (effectiveOpts?.keep_alive !== undefined) nativePayload.keep_alive = effectiveOpts.keep_alive;
        if (req.tools && req.tools.length > 0 && req.config.supportsTools !== 'no') {
          nativePayload.tools = req.tools.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }));
        }

        res = await this.localFetch(
          `${rootUrl}/api/chat`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify(nativePayload),
            signal: req.signal,
          },
          connectTimeoutMs,
          idleTimeoutMs
        );

        // Graceful compatibility fallback: if an OpenAI-only proxy returns 404 for /api/chat without saying model not found
        if (res.status === 404) {
          const bodyPreview = await readResponseTextWithLimit(res, 32 * 1024).catch(() => '');
          const looksLikeMissingModel = /model\b[^.]{0,80}\b(?:not found|does not exist)/i.test(bodyPreview);
          if (!looksLikeMissingModel) {
            activeProtocol = 'openai-sse';
            res = await openOpenAiCompatStream();
          } else {
            const norm = normalizeProviderError(404, bodyPreview);
            yield {
              type: 'error',
              code: 'MODEL_NOT_FOUND',
              message: scrubSecrets(
                `${norm.message} Jalankan "ollama pull ${req.modelId}" di mesin Ollama Anda.`,
                secrets
              ),
            };
            return;
          }
        }
      } else {
        res = await openOpenAiCompatStream();
      }
    } catch (err) {
      if (req.signal?.aborted) {
        yield { type: 'done' };
        return;
      }
      const raw = err instanceof Error ? err.message : String(err);
      yield {
        type: 'error',
        code: 'PROVIDER_DOWN',
        message: scrubSecrets(formatLocalConnectionError(this.id, raw, req.config.baseUrl), secrets),
      };
      return;
    }

    if (!res.ok) {
      const errBody = await readResponseTextWithLimit(res, 256 * 1024).catch(() => '');
      const norm = normalizeProviderError(res.status, errBody);
      const hint =
        this.id === 'ollama' && norm.code === 'MODEL_NOT_FOUND'
          ? ` Jalankan "ollama pull ${req.modelId}" di mesin Ollama Anda.`
          : '';
      yield {
        type: 'error',
        code: norm.code,
        message: scrubSecrets(`${norm.message}${hint}`, secrets),
      };
      return;
    }

    if (!res.body) {
      yield { type: 'done' };
      return;
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      activeProtocol = 'openai-sse';
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pendingTools = new Map<number, { id: string; name: string; args: string }>();
    const nativeToolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    let nextUnindexedSlot = 0;
    let sawTruncatedFinish = false;
    let receivedStreamEnd = false;
    let latestTokensIn = 0;
    let latestTokensOut = 0;

    const processOpenAiLine = (rawLine: string): StreamEvent[] => {
      const events: StreamEvent[] = [];
      const line = rawLine.trim();
      if (!line || !line.startsWith('data:')) return events;
      const dataStr = line.slice(5).trim();
      if (!dataStr) return events;
      if (dataStr === '[DONE]') {
        receivedStreamEnd = true;
        return events;
      }
      let chunk: {
        error?: { message?: string };
        choices?: Array<{
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
          finish_reason?: string | null;
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      try {
        chunk = JSON.parse(dataStr);
      } catch {
        return events;
      }
      if (chunk.error?.message) {
        const norm = normalizeProviderError(0, scrubSecrets(chunk.error.message, secrets));
        events.push({
          type: 'error',
          code: norm.code,
          message: norm.message,
        });
        return events;
      }
      const choice = chunk.choices?.[0];
      const thinkingDelta = choice?.delta?.reasoning_content;
      if (typeof thinkingDelta === 'string' && thinkingDelta.length > 0) {
        events.push({ type: 'thinking_delta', text: thinkingDelta });
      }
      const textDelta = choice?.delta?.content;
      if (typeof textDelta === 'string' && textDelta.length > 0) {
        events.push({ type: 'text_delta', text: textDelta });
      }
      if (Array.isArray(choice?.delta?.tool_calls)) {
        for (const tc of choice.delta.tool_calls) {
          let idx: number;
          if (typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0) {
            idx = tc.index;
            nextUnindexedSlot = Math.max(nextUnindexedSlot, idx + 1);
          } else {
            const existingById = tc.id
              ? Array.from(pendingTools.entries()).find(([, entry]) => entry.id === tc.id)?.[0]
              : undefined;
            if (existingById !== undefined) {
              idx = existingById;
            } else if (!tc.id && pendingTools.size > 0) {
              idx = nextUnindexedSlot - 1;
            } else {
              idx = nextUnindexedSlot++;
            }
          }
          const current = pendingTools.get(idx) ?? {
            id: tc.id || `local_tc_${idx}_${Date.now()}`,
            name: '',
            args: '',
          };
          if (tc.id) current.id = tc.id;
          if (tc.function?.name) {
            if (!current.name) {
              current.name = tc.function.name;
            } else if (tc.id || tc.function.name === current.name) {
              current.name = tc.function.name;
            } else {
              current.name = `${current.name}${tc.function.name}`;
            }
          }
          if (typeof tc.function?.arguments === 'string') {
            current.args += tc.function.arguments;
          }
          pendingTools.set(idx, current);
        }
      }
      if (choice?.finish_reason === 'length') {
        sawTruncatedFinish = true;
      }
      if (chunk.usage && (chunk.usage.prompt_tokens || chunk.usage.completion_tokens)) {
        latestTokensIn = Math.max(latestTokensIn, Number(chunk.usage.prompt_tokens || 0));
        latestTokensOut = Math.max(latestTokensOut, Number(chunk.usage.completion_tokens || 0));
      }
      return events;
    };

    const processNativeOllamaLine = (rawLine: string): StreamEvent[] => {
      const events: StreamEvent[] = [];
      const line = rawLine.trim();
      if (!line) return events;
      // Auto-detect SSE lines if a proxy answered with OpenAI SSE without content-type header
      if (line.startsWith('data:')) {
        return processOpenAiLine(line);
      }
      let chunk: {
        error?: string;
        message?: {
          role?: string;
          content?: string;
          thinking?: string;
          tool_calls?: Array<{
            id?: string;
            function?: {
              index?: number;
              name?: string;
              arguments?: Record<string, unknown> | string;
            };
          }>;
        };
        done?: boolean;
        done_reason?: string;
        prompt_eval_count?: number;
        eval_count?: number;
      };
      try {
        chunk = JSON.parse(line);
      } catch {
        return events;
      }
      if (chunk.error) {
        const norm = normalizeProviderError(0, scrubSecrets(String(chunk.error), secrets));
        events.push({
          type: 'error',
          code: norm.code,
          message: norm.message,
        });
        return events;
      }
      if (typeof chunk.message?.thinking === 'string' && chunk.message.thinking.length > 0) {
        events.push({ type: 'thinking_delta', text: chunk.message.thinking });
      }
      if (typeof chunk.message?.content === 'string' && chunk.message.content.length > 0) {
        events.push({ type: 'text_delta', text: chunk.message.content });
      }
      if (Array.isArray(chunk.message?.tool_calls)) {
        for (const tc of chunk.message.tool_calls) {
          const name = String(tc.function?.name || '').trim();
          if (!name) continue;
          let parsedArgs: Record<string, unknown> = {};
          const rawArgs = tc.function?.arguments;
          if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
            parsedArgs = rawArgs;
          } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
            try {
              const obj = JSON.parse(rawArgs);
              if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                parsedArgs = obj as Record<string, unknown>;
              } else {
                events.push({
                  type: 'error',
                  code: 'TOOL_ARGS_TRUNCATED',
                  message: `Argumen tool "${name}" bukan objek JSON valid.`,
                });
                return events;
              }
            } catch {
              events.push({
                type: 'error',
                code: 'TOOL_ARGS_TRUNCATED',
                message: `Argumen JSON tool "${name}" terpotong atau tidak valid pada Ollama.`,
              });
              return events;
            }
          }
          nativeToolCalls.push({
            id: tc.id || `ollama_tc_${nativeToolCalls.length}_${Date.now()}`,
            name,
            arguments: parsedArgs,
          });
        }
      }
      if (chunk.done_reason === 'length') {
        sawTruncatedFinish = true;
      }
      if (typeof chunk.prompt_eval_count === 'number' && chunk.prompt_eval_count > 0) {
        latestTokensIn = Math.max(latestTokensIn, chunk.prompt_eval_count);
      }
      if (typeof chunk.eval_count === 'number' && chunk.eval_count > 0) {
        latestTokensOut = Math.max(latestTokensOut, chunk.eval_count);
      }
      if (chunk.done === true) {
        receivedStreamEnd = true;
      }
      return events;
    };

    const processLine = (rawLine: string): StreamEvent[] =>
      activeProtocol === 'ollama-native' ? processNativeOllamaLine(rawLine) : processOpenAiLine(rawLine);

    try {
      while (true) {
        if (req.signal?.aborted) {
          yield { type: 'done' };
          return;
        }
        const { value, done } = await reader.read();
        if (done) break;
        if (req.signal?.aborted) {
          yield { type: 'done' };
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const rawLine of lines) {
          for (const evt of processLine(rawLine)) {
            yield evt;
            if (evt.type === 'error') return;
          }
          if (receivedStreamEnd) break;
        }
        if (receivedStreamEnd) break;
      }
      if (req.signal?.aborted) {
        yield { type: 'done' };
        return;
      }
      if (!receivedStreamEnd) {
        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const rawLine of buffer.split(/\r?\n/)) {
            for (const evt of processLine(rawLine)) {
              yield evt;
              if (evt.type === 'error') return;
            }
            if (receivedStreamEnd) break;
          }
        }
      }

      if (latestTokensIn > 0 || latestTokensOut > 0) {
        yield {
          type: 'usage',
          tokensIn: latestTokensIn,
          tokensOut: latestTokensOut,
        };
      }

      if (req.signal?.aborted) {
        yield { type: 'done' };
        return;
      }

      // Emit native Ollama tool calls atomically
      for (const call of nativeToolCalls) {
        yield { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments };
      }

      // Validate all accumulated OpenAI-compat tool calls atomically before yielding
      if (pendingTools.size > 0) {
        const parsedBatch: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
        for (const [, tc] of Array.from(pendingTools.entries()).sort(([a], [b]) => a - b)) {
          if (!tc.name) continue;
          const rawArgs = tc.args.trim();
          let parsedArgs: Record<string, unknown> = {};
          if (rawArgs) {
            try {
              const obj = JSON.parse(rawArgs);
              if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                parsedArgs = obj as Record<string, unknown>;
              } else {
                yield {
                  type: 'error',
                  code: 'TOOL_ARGS_TRUNCATED',
                  message: `Argumen tool "${tc.name}" bukan objek JSON valid.`,
                };
                return;
              }
            } catch {
              yield {
                type: 'error',
                code: 'TOOL_ARGS_TRUNCATED',
                message: `Argumen JSON tool "${tc.name}" terpotong atau tidak valid pada provider lokal.`,
              };
              return;
            }
          }
          parsedBatch.push({ id: tc.id, name: tc.name, arguments: parsedArgs });
        }
        for (const call of parsedBatch) {
          yield { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments };
        }
      }

      if (sawTruncatedFinish) {
        yield { type: 'truncated', reason: 'length' };
      }
      yield { type: 'done' };
    } catch (err) {
      if (req.signal?.aborted) {
        yield { type: 'done' };
        return;
      }
      const raw = err instanceof Error ? err.message : String(err);
      yield {
        type: 'error',
        code: 'PROVIDER_DOWN',
        message: scrubSecrets(formatLocalConnectionError(this.id, raw, req.config.baseUrl), secrets),
      };
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

export class OllamaAdapter extends LocalProviderAdapter {
  constructor(options?: LocalProviderAdapterOptions) {
    super('ollama', options);
  }
}

export class LMStudioAdapter extends LocalProviderAdapter {
  constructor(options?: LocalProviderAdapterOptions) {
    super('lmstudio', options);
  }
}

export type LocalProviderHealthState = 'healthy' | 'unhealthy' | 'disabled';

export interface LocalProviderHealthStatus {
  provider: LocalProviderId;
  baseUrl: string;
  status: LocalProviderHealthState;
  responseTimeMs?: number;
  availableModels: string[];
  error?: string;
  checkedAt: string;
}

/**
 * Health monitor for local LLM runtimes (Ollama & LM Studio), inspired by bolt.diy
 * `localModelHealthMonitor.ts`. Always fail-closed when `CARMEN_LOCAL_PROVIDER_ALLOWLIST` is empty.
 */
export class LocalProviderHealthMonitor {
  private static readonly MAX_CACHED_STATUSES = 64;
  private readonly statuses = new Map<string, LocalProviderHealthStatus>();
  private readonly lookupFn?: DnsLookupFn;
  private readonly transportFn?: PinnedTransportFn;

  constructor(options?: { lookupFn?: DnsLookupFn; transportFn?: PinnedTransportFn }) {
    this.lookupFn = options?.lookupFn;
    this.transportFn = options?.transportFn;
  }

  private cacheKey(provider: LocalProviderId, baseUrl: string): string {
    return `${provider}::${baseUrl.trim().replace(/\/+$/, '').toLowerCase()}`;
  }

  private setCachedStatus(key: string, value: LocalProviderHealthStatus): void {
    if (this.statuses.has(key)) {
      this.statuses.delete(key);
    } else if (this.statuses.size >= LocalProviderHealthMonitor.MAX_CACHED_STATUSES) {
      const oldestKey = this.statuses.keys().next().value;
      if (oldestKey !== undefined) {
        this.statuses.delete(oldestKey);
      }
    }
    this.statuses.set(key, value);
  }

  async checkHealth(
    provider: LocalProviderId,
    rawBaseUrl?: string | null,
    opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }
  ): Promise<LocalProviderHealthStatus> {
    const env = opts?.env ?? process.env;
    const baseUrl = (rawBaseUrl || '').trim() || DEFAULT_LOCAL_PROVIDER_URLS[provider];
    const checkedAt = new Date().toISOString();

    const allowlist = parseLocalProviderAllowlist(env);
    if (allowlist.size === 0) {
      return {
        provider,
        baseUrl,
        status: 'disabled',
        availableModels: [],
        error:
          'Provider lokal dinonaktifkan (CARMEN_LOCAL_PROVIDER_ALLOWLIST kosong).',
        checkedAt,
      };
    }

    const validation = validateLocalProviderUrl(baseUrl, env);
    if (!validation.valid || !validation.normalized) {
      return {
        provider,
        baseUrl,
        status: 'unhealthy',
        availableModels: [],
        error: validation.error || 'Base URL provider lokal ditolak oleh allowlist.',
        checkedAt,
      };
    }

    const start = Date.now();
    const endpoint =
      provider === 'ollama'
        ? `${stripTrailingV1(validation.normalized)}/api/tags`
        : `${ensureV1Base(validation.normalized)}/models`;

    try {
      const res = await safeOutboundFetch(
        endpoint,
        { method: 'GET', headers: { Accept: 'application/json' } },
        {
          timeoutMs: opts?.timeoutMs ?? HEALTH_TIMEOUT_MS,
          maxRedirects: 0,
          urlPolicy: 'local_provider',
          localAllowlistEnv: env,
          ...(this.lookupFn ? { lookupFn: this.lookupFn } : {}),
          ...(this.transportFn ? { transportFn: this.transportFn } : {}),
        }
      );
      const bodyText = await readResponseTextWithLimit(res, METADATA_MAX_BYTES);
      const responseTimeMs = Date.now() - start;

      if (!res.ok) {
        const failed: LocalProviderHealthStatus = {
          provider,
          baseUrl: validation.normalized,
          status: 'unhealthy',
          responseTimeMs,
          availableModels: [],
          error: `HTTP ${res.status}`,
          checkedAt,
        };
        this.setCachedStatus(this.cacheKey(provider, validation.normalized), failed);
        return failed;
      }

      const parsed = JSON.parse(bodyText) as {
        models?: Array<{ name?: string; model?: string }>;
        data?: Array<{ id?: string }>;
      };
      const availableModels =
        provider === 'ollama'
          ? (Array.isArray(parsed.models) ? parsed.models : [])
              .map((m) => String(m.name || m.model || '').trim())
              .filter(Boolean)
          : (Array.isArray(parsed.data) ? parsed.data : [])
              .map((m) => String(m.id || '').trim())
              .filter(Boolean);

      const healthy: LocalProviderHealthStatus = {
        provider,
        baseUrl: validation.normalized,
        status: 'healthy',
        responseTimeMs,
        availableModels,
        checkedAt,
      };
      this.setCachedStatus(this.cacheKey(provider, validation.normalized), healthy);
      return healthy;
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const failed: LocalProviderHealthStatus = {
        provider,
        baseUrl: validation.normalized,
        status: 'unhealthy',
        responseTimeMs: Date.now() - start,
        availableModels: [],
        error: formatLocalConnectionError(provider, raw, validation.normalized),
        checkedAt,
      };
      this.setCachedStatus(this.cacheKey(provider, validation.normalized), failed);
      return failed;
    }
  }

  getStatus(provider: LocalProviderId, rawBaseUrl?: string | null): LocalProviderHealthStatus | null {
    const baseUrl = (rawBaseUrl || '').trim() || DEFAULT_LOCAL_PROVIDER_URLS[provider];
    return this.statuses.get(this.cacheKey(provider, baseUrl)) ?? null;
  }

  getAllStatuses(): LocalProviderHealthStatus[] {
    return Array.from(this.statuses.values());
  }
}

export const localProviderHealthMonitor = new LocalProviderHealthMonitor();
const sharedOllamaInspector = new OllamaAdapter();

export function isLocalProviderId(provider: unknown): provider is LocalProviderId {
  return provider === 'ollama' || provider === 'lmstudio';
}

export function registerLocalProviderRoutes(
  app: import('express').Express,
  deps: {
    requireAuth: import('express').RequestHandler;
    asyncHandler: (
      fn: (req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) => Promise<unknown>
    ) => import('express').RequestHandler;
  }
): void {
  app.get(
    '/api/providers/local/health',
    deps.requireAuth,
    deps.asyncHandler(async (req, res) => {
      const allowlist = Array.from(parseLocalProviderAllowlist(process.env));
      const requestedProvider = typeof req.query.provider === 'string' ? req.query.provider.trim().toLowerCase() : '';
      const requestedBaseUrl = typeof req.query.baseUrl === 'string' ? req.query.baseUrl.trim() : undefined;

      if (requestedProvider && !isLocalProviderId(requestedProvider)) {
        return res.status(400).json({ error: 'Provider lokal harus ollama atau lmstudio.' });
      }

      const targets: Array<{ provider: LocalProviderId; baseUrl?: string }> = requestedProvider
        ? [{ provider: requestedProvider as LocalProviderId, baseUrl: requestedBaseUrl }]
        : [
            { provider: 'ollama', baseUrl: DEFAULT_LOCAL_PROVIDER_URLS.ollama },
            { provider: 'lmstudio', baseUrl: DEFAULT_LOCAL_PROVIDER_URLS.lmstudio },
          ];

      const results = await Promise.all(
        targets.map((t) => localProviderHealthMonitor.checkHealth(t.provider, t.baseUrl))
      );

      return res.json({
        enabled: allowlist.length > 0,
        allowlistCount: allowlist.length,
        providers: results,
      });
    })
  );

  app.post(
    '/api/providers/local/show',
    deps.requireAuth,
    deps.asyncHandler(async (req, res) => {
      const body = (req.body || {}) as { model?: unknown; baseUrl?: unknown };
      const model = typeof body.model === 'string' ? body.model.trim() : '';
      const baseUrl = typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : DEFAULT_LOCAL_PROVIDER_URLS.ollama;
      if (!model) {
        return res.status(400).json({ error: 'Nama model wajib diisi.' });
      }
      const allowlist = parseLocalProviderAllowlist(process.env);
      if (allowlist.size === 0) {
        return res.status(403).json({
          error: 'Provider lokal dinonaktifkan di server (CARMEN_LOCAL_PROVIDER_ALLOWLIST kosong).',
          code: 'LOCAL_PROVIDER_DISABLED',
        });
      }
      const check = validateLocalProviderUrl(baseUrl, process.env);
      if (!check.valid || !check.normalized) {
        return res.status(400).json({ error: check.error || 'Base URL Ollama tidak valid atau di luar allowlist.' });
      }
      const metadata = await sharedOllamaInspector.showModel(
        {
          providerKeyId: 'local_inspect',
          provider: 'ollama',
          label: 'Ollama',
          apiKey: 'ollama-local',
          tierDeclared: 'free',
          baseUrl: check.normalized,
        },
        model
      );
      if (!metadata) {
        return res.status(404).json({ error: `Metadata untuk model "${model}" tidak ditemukan di Ollama.` });
      }
      return res.json({ metadata });
    })
  );
}
