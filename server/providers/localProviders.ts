import { enrichProviderModel } from '../../shared/modelIdentity';
import type { LocalProviderId, ProviderModel, TriState } from '../../src/types';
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

const METADATA_TIMEOUT_MS = 10_000;
const HEALTH_TIMEOUT_MS = 5_000;
const STREAM_CONNECT_TIMEOUT_MS = 30_000;
const STREAM_IDLE_TIMEOUT_MS = 120_000;
const METADATA_MAX_BYTES = 2 * 1024 * 1024;

const VISION_LOCAL_MODEL_RE =
  /(llava|bakllava|minicpm-v|llama-?3\.2-?vision|qwen2(?:\.5)?-?vl|gemma-?3|pixtral|moondream|internvl|vision)/i;

export interface LocalProviderAdapterOptions {
  env?: NodeJS.ProcessEnv;
  lookupFn?: DnsLookupFn;
  transportFn?: PinnedTransportFn;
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

function buildLocalHeaders(config: ProviderAdapterConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const key = (config.apiKey || '').trim();
  if (key && key !== 'local' && key !== 'ollama' && key !== 'lm-studio') {
    headers['Authorization'] = `Bearer ${key}`;
  }
  if (config.extraHeaders) {
    for (const [k, v] of Object.entries(config.extraHeaders)) {
      if (k && v) headers[k] = v;
    }
  }
  return headers;
}

function inferLocalVision(modelId: string, config?: ProviderAdapterConfig): TriState {
  if (config?.supportsVision && config.supportsVision !== 'unknown') {
    return config.supportsVision;
  }
  return VISION_LOCAL_MODEL_RE.test(modelId) ? 'yes' : 'unknown';
}

export class LocalProviderAdapter implements ProviderAdapter {
  readonly id: LocalProviderId;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly lookupFn?: DnsLookupFn;
  private readonly transportFn?: PinnedTransportFn;

  constructor(providerId: LocalProviderId, options?: LocalProviderAdapterOptions) {
    this.id = providerId;
    this.env = options?.env;
    this.lookupFn = options?.lookupFn;
    this.transportFn = options?.transportFn;
  }

  private getEnv(): NodeJS.ProcessEnv {
    return this.env ?? process.env;
  }

  private localFetch(
    url: string,
    init: RequestInit,
    timeoutMs = METADATA_TIMEOUT_MS,
    streamIdleTimeoutMs?: number
  ): Promise<Response> {
    return safeOutboundFetch(url, init, {
      timeoutMs,
      ...(streamIdleTimeoutMs ? { streamIdleTimeoutMs } : {}),
      maxRedirects: 0,
      urlPolicy: 'local_provider',
      localAllowlistEnv: this.getEnv(),
      ...(this.lookupFn ? { lookupFn: this.lookupFn } : {}),
      ...(this.transportFn ? { transportFn: this.transportFn } : {}),
    });
  }

  capabilities(modelId: string, config?: ProviderAdapterConfig): ModelCapabilities {
    return {
      toolCalling: config?.supportsTools ?? 'unknown',
      vision: inferLocalVision(modelId, config),
      maxContext: 'unknown',
      maxOutput: 'unknown',
    };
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
      const out: ProviderModel[] = [];
      for (const m of items) {
        const id = String(m.name || m.model || '').trim();
        if (!id) continue;
        const param = m.details?.parameter_size ? ` (${m.details.parameter_size})` : '';
        const model: ProviderModel = {
          id,
          name: `${id}${param}`,
          provider: 'ollama',
          providerKeyId: config.providerKeyId,
          providerLabel: config.label,
          tier: 'free',
          tierNote: 'Lokal (Ollama)',
          toolCalling: config.supportsTools ?? 'unknown',
          vision: inferLocalVision(id, config),
          maxContext: 'unknown',
          maxOutput: 'unknown',
          source: 'local-ollama',
          lastVerified: today,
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
        message: scrubSecrets(raw, getSecretsToScrub(config)),
      };
    }
  }

  async *chatStream(req: ChatStreamRequest): AsyncIterable<StreamEvent> {
    const secrets = getSecretsToScrub(req.config);
    let v1Base: string;
    try {
      const baseUrl = normalizeLocalBaseUrl(this.id, req.config.baseUrl, this.getEnv());
      v1Base = ensureV1Base(baseUrl);
    } catch (err) {
      yield {
        type: 'error',
        code: 'PROVIDER_DOWN',
        message: scrubSecrets(err instanceof Error ? err.message : String(err), secrets),
      };
      return;
    }

    const rawChatPath = (req.config.chatPath || '/chat/completions').trim();
    const chatPath = rawChatPath.startsWith('/') ? rawChatPath : `/${rawChatPath}`;
    const url = `${v1Base}${chatPath}`;
    const headers = buildLocalHeaders(req.config);

    const openAiMessages: Array<Record<string, unknown>> = [];
    if (req.systemPrompt.trim()) {
      openAiMessages.push({ role: 'system', content: req.systemPrompt });
    }
    for (const msg of req.messages) {
      if (msg.role === 'user' && msg.imageBase64) {
        const mime = msg.imageMimeType || 'image/png';
        openAiMessages.push({
          role: 'user',
          content: [
            { type: 'text', text: msg.content },
            { type: 'image_url', image_url: { url: `data:${mime};base64,${msg.imageBase64}` } },
          ],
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

    const payload: Record<string, unknown> = {
      model: req.modelId,
      messages: openAiMessages,
      stream: true,
    };

    if (req.tools && req.tools.length > 0) {
      payload.tools = req.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    let res: Response;
    try {
      res = await this.localFetch(
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: req.signal,
        },
        STREAM_CONNECT_TIMEOUT_MS,
        STREAM_IDLE_TIMEOUT_MS
      );
    } catch (err) {
      yield {
        type: 'error',
        code: 'PROVIDER_DOWN',
        message: scrubSecrets(err instanceof Error ? err.message : String(err), secrets),
      };
      return;
    }

    if (!res.ok) {
      const errBody = await readResponseTextWithLimit(res, 256 * 1024).catch(() => '');
      const norm = normalizeProviderError(res.status, errBody);
      yield {
        type: 'error',
        code: norm.code,
        message: scrubSecrets(norm.message, secrets),
      };
      return;
    }

    if (!res.body) {
      yield { type: 'done' };
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || !line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;
          let chunk: {
            choices?: Array<{
              delta?: {
                content?: string | null;
                tool_calls?: Array<{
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
            continue;
          }
          const choice = chunk.choices?.[0];
          const textDelta = choice?.delta?.content;
          if (typeof textDelta === 'string' && textDelta.length > 0) {
            yield { type: 'text_delta', text: textDelta };
          }
          if (chunk.usage && (chunk.usage.prompt_tokens || chunk.usage.completion_tokens)) {
            yield {
              type: 'usage',
              tokensIn: Number(chunk.usage.prompt_tokens || 0),
              tokensOut: Number(chunk.usage.completion_tokens || 0),
            };
          }
        }
      }
      yield { type: 'done' };
    } catch (err) {
      yield {
        type: 'error',
        code: 'PROVIDER_DOWN',
        message: scrubSecrets(err instanceof Error ? err.message : String(err), secrets),
      };
    } finally {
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
  private readonly statuses = new Map<string, LocalProviderHealthStatus>();
  private readonly lookupFn?: DnsLookupFn;
  private readonly transportFn?: PinnedTransportFn;

  constructor(options?: { lookupFn?: DnsLookupFn; transportFn?: PinnedTransportFn }) {
    this.lookupFn = options?.lookupFn;
    this.transportFn = options?.transportFn;
  }

  private cacheKey(provider: LocalProviderId, baseUrl: string): string {
    return `${provider}::${baseUrl}`;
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
      const disabled: LocalProviderHealthStatus = {
        provider,
        baseUrl,
        status: 'disabled',
        availableModels: [],
        error:
          'Provider lokal dinonaktifkan (CARMEN_LOCAL_PROVIDER_ALLOWLIST kosong).',
        checkedAt,
      };
      this.statuses.set(this.cacheKey(provider, baseUrl), disabled);
      return disabled;
    }

    const validation = validateLocalProviderUrl(baseUrl, env);
    if (!validation.valid || !validation.normalized) {
      const rejected: LocalProviderHealthStatus = {
        provider,
        baseUrl,
        status: 'unhealthy',
        availableModels: [],
        error: validation.error || 'Base URL provider lokal ditolak oleh allowlist.',
        checkedAt,
      };
      this.statuses.set(this.cacheKey(provider, baseUrl), rejected);
      return rejected;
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
        this.statuses.set(this.cacheKey(provider, validation.normalized), failed);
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
      this.statuses.set(this.cacheKey(provider, validation.normalized), healthy);
      return healthy;
    } catch (err) {
      const failed: LocalProviderHealthStatus = {
        provider,
        baseUrl: validation.normalized,
        status: 'unhealthy',
        responseTimeMs: Date.now() - start,
        availableModels: [],
        error: err instanceof Error ? err.message : String(err),
        checkedAt,
      };
      this.statuses.set(this.cacheKey(provider, validation.normalized), failed);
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
}
