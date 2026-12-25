import type { ProviderModel, ProviderType } from '../../src/types';
import {
  readResponseTextWithLimit,
  safeOutboundFetch,
  scrubSecrets,
  validateCustomBaseUrl,
} from '../security';
import { findCatalogEntry, isNonChatModel, resolveModelTier } from './catalog';
import { getFallbackMaxOutputTokens, resolveMaxOutputTokens } from './maxTokens';
import {
  getSecretsToScrub,
  normalizeProviderError,
  parseRetryAfterMs,
  resolveStreamIdleTimeoutMs,
  type ChatStreamRequest,
  type ModelCapabilities,
  type ProviderAdapter,
  type ProviderAdapterConfig,
  type StreamEvent,
  type TestConnectionResult,
} from './types';

const DEFAULT_BASE_URLS: Partial<Record<ProviderType, string>> = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1',
};

const METADATA_TIMEOUT_MS = 20_000;
const STREAM_CONNECT_TIMEOUT_MS = 30_000;
const STREAM_IDLE_TIMEOUT_MS = 90_000;
const METADATA_MAX_BYTES = 4 * 1024 * 1024;

function resolveEndpoint(config: ProviderAdapterConfig): { baseUrl: string; chatPath: string } {
  if (config.provider === 'custom') {
    const check = validateCustomBaseUrl(config.baseUrl || '');
    if (!check.valid || !check.normalized) {
      throw new Error(check.error || 'Base URL tidak valid.');
    }
    const rawPath = (config.chatPath || '/chat/completions').trim();
    const chatPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    return { baseUrl: check.normalized, chatPath };
  }
  const baseUrl = DEFAULT_BASE_URLS[config.provider];
  if (!baseUrl) throw new Error(`Provider ${config.provider} belum memiliki Base URL.`);
  return { baseUrl, chatPath: '/chat/completions' };
}

function buildAuthHeaders(config: ProviderAdapterConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (config.provider === 'custom' && config.authHeader && config.authHeader.trim().toLowerCase() !== 'authorization') {
    headers[config.authHeader.trim()] = config.apiKey;
  } else {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }

  if (config.provider === 'openrouter') {
    headers['HTTP-Referer'] = process.env.APP_URL || 'http://localhost:3000';
    headers['X-Title'] = 'CARMEN';
  }

  if (config.extraHeaders) {
    for (const [k, v] of Object.entries(config.extraHeaders)) {
      if (k && v) headers[k] = v;
    }
  }

  return headers;
}

export type OutboundFetchFn = (
  url: string,
  init: RequestInit,
  options: { timeoutMs: number; streamIdleTimeoutMs?: number; maxRedirects: number; enforceCustomUrlPolicy: boolean }
) => Promise<Response>;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly id: ProviderType;
  private readonly fetchFn: OutboundFetchFn;

  constructor(providerId: 'openai' | 'openrouter' | 'groq' | 'custom', fetchFn?: OutboundFetchFn) {
    this.id = providerId;
    this.fetchFn = fetchFn ?? ((url, init, options) => safeOutboundFetch(url, init, options));
  }

  private providerFetch(
    provider: ProviderType,
    url: string,
    init: RequestInit,
    timeoutMs = METADATA_TIMEOUT_MS,
    streamIdleTimeoutMs?: number
  ): Promise<Response> {
    return this.fetchFn(url, init, {
      timeoutMs,
      ...(streamIdleTimeoutMs ? { streamIdleTimeoutMs } : {}),
      maxRedirects: 3,
      enforceCustomUrlPolicy: provider === 'custom',
    });
  }

  capabilities(modelId: string, config?: ProviderAdapterConfig): ModelCapabilities {
    if (this.id === 'custom') {
      return {
        toolCalling: config?.supportsTools ?? 'unknown',
        vision: config?.supportsVision ?? 'unknown',
        maxContext: 'unknown',
        maxOutput: 'unknown',
      };
    }
    const entry = findCatalogEntry(this.id, modelId);
    if (!entry) {
      return { toolCalling: 'unknown', vision: 'unknown', maxContext: 'unknown', maxOutput: 'unknown' };
    }
    return {
      toolCalling: entry.toolCalling,
      vision: entry.vision,
      maxContext: entry.maxContext,
      maxOutput: entry.maxOutput,
    };
  }

  async listModels(config: ProviderAdapterConfig): Promise<ProviderModel[]> {
    const { baseUrl } = resolveEndpoint(config);
    const headers = buildAuthHeaders(config);

    try {
      const res = await this.providerFetch(config.provider, `${baseUrl}/models`, { headers }, METADATA_TIMEOUT_MS);
      const rawText = await readResponseTextWithLimit(res, METADATA_MAX_BYTES);
      if (!res.ok) {
        if (config.provider === 'custom' && config.customModels && config.customModels.length > 0) {
          return this.buildManualCustomModels(config);
        }
        const retryMs = parseRetryAfterMs(res.headers);
        const body = scrubSecrets(rawText, getSecretsToScrub(config));
        const norm = normalizeProviderError(res.status, body, retryMs);
        throw new Error(`${norm.code}: ${norm.message}`);
      }

      const json = JSON.parse(rawText) as {
        data?: Array<{
          id: string;
          name?: string;
          context_length?: number;
          pricing?: { prompt?: string | number; completion?: string | number };
          supported_parameters?: string[];
        }>;
      };

      if (!Array.isArray(json.data)) {
        if (config.provider === 'custom' && config.customModels && config.customModels.length > 0) {
          return this.buildManualCustomModels(config);
        }
        throw new Error(
          'Format respons provider tidak sesuai OpenAI-compatible. Periksa Base URL dan path pada dokumentasi resmi provider.'
        );
      }

      const seen = new Set<string>();
      const fetched: ProviderModel[] = [];
      for (const item of json.data.slice(0, 1000)) {
        if (!item.id || seen.has(item.id)) continue;
        seen.add(item.id);
        const entry = findCatalogEntry(config.provider, item.id);
        const promptPrice = item.pricing?.prompt;
        const completionPrice = item.pricing?.completion;
        const { tier, tierNote } = resolveModelTier({
          provider: config.provider,
          tierDeclared: config.tierDeclared,
          catalogEntry: entry,
          openRouterPromptPrice: promptPrice,
          openRouterCompletionPrice: completionPrice,
        });

        const supportsTools =
          config.provider === 'custom'
            ? config.supportsTools ?? 'unknown'
            : Array.isArray(item.supported_parameters)
              ? item.supported_parameters.includes('tools')
                ? 'yes'
                : 'no'
              : entry?.toolCalling ?? 'unknown';

        const apiName = item.name || item.id;
        fetched.push({
          id: item.id,
          name: apiName,
          provider: config.provider,
          providerKeyId: config.providerKeyId,
          providerLabel: config.label,
          tier,
          tierNote,
          toolCalling: supportsTools,
          vision: config.provider === 'custom' ? config.supportsVision ?? 'unknown' : entry?.vision ?? 'unknown',
          maxContext: item.context_length ?? entry?.maxContext ?? 'unknown',
          maxOutput: entry?.maxOutput ?? 'unknown',
          promptPricePerMillion:
            promptPrice !== undefined && promptPrice !== null && String(promptPrice).trim() !== '' && Number.isFinite(Number(promptPrice))
              ? Number(promptPrice) * 1_000_000
              : entry?.promptPricePerMillion ?? null,
          completionPricePerMillion:
            completionPrice !== undefined && completionPrice !== null && String(completionPrice).trim() !== '' && Number.isFinite(Number(completionPrice))
              ? Number(completionPrice) * 1_000_000
              : entry?.completionPricePerMillion ?? null,
          source: `${baseUrl}/models`,
          lastVerified: new Date().toISOString().slice(0, 10),
          isNonChat: isNonChatModel(item.id, apiName),
        });
      }

      if (config.provider === 'custom' && config.customModels && config.customModels.length > 0) {
        const existingIds = new Set(fetched.map((m) => m.id));
        for (const manual of this.buildManualCustomModels(config)) {
          if (!existingIds.has(manual.id)) fetched.unshift(manual);
        }
      }

      return fetched;
    } catch (err) {
      if (config.provider === 'custom' && config.customModels && config.customModels.length > 0) {
        // Still fail if error was an SSRF policy block!
        const msg = err instanceof Error ? err.message : '';
        if (/SSRF|privat|lokal|internal|port standar/i.test(msg)) {
          throw err;
        }
        return this.buildManualCustomModels(config);
      }
      throw err;
    }
  }

  private buildManualCustomModels(config: ProviderAdapterConfig): ProviderModel[] {
    const { tier } = resolveModelTier({
      provider: 'custom',
      tierDeclared: config.tierDeclared,
    });
    return (config.customModels || [])
      .map((m) => m.trim())
      .filter(Boolean)
      .map((modelId) => ({
        id: modelId,
        name: modelId,
        provider: 'custom',
        providerKeyId: config.providerKeyId,
        providerLabel: config.label,
        tier,
        toolCalling: config.supportsTools ?? 'unknown',
        vision: config.supportsVision ?? 'unknown',
        maxContext: 'unknown',
        maxOutput: 'unknown',
        source: 'manual',
        lastVerified: new Date().toISOString().slice(0, 10),
      }));
  }

  async testConnection(config: ProviderAdapterConfig): Promise<TestConnectionResult> {
    let endpoint: { baseUrl: string; chatPath: string };
    try {
      endpoint = resolveEndpoint(config);
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : 'Konfigurasi endpoint tidak valid.',
        errorCode: 'UNKNOWN',
      };
    }

    const HTML_ERROR_MSG =
      'Alamat ini mengembalikan halaman web, bukan API. Periksa Base URL di dokumentasi resmi penyedia.';

    const isHtmlResponse = (res: Response, bodyText: string): boolean => {
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html') || ct.includes('application/xhtml')) return true;
      return /^\s*<(?:!doctype\s+html|html)\b/i.test(bodyText);
    };

    const formatProviderFailure = (
      status: number,
      bodyText: string,
      headers?: Headers
    ): { code: ReturnType<typeof normalizeProviderError>['code']; message: string } => {
      const scrubbed = scrubSecrets(bodyText, getSecretsToScrub(config)).trim();
      let detail = scrubbed;
      try {
        const parsed = JSON.parse(scrubbed) as {
          error?: string | { message?: string; code?: string };
          message?: string;
          detail?: string;
        };
        if (typeof parsed.error === 'string') detail = parsed.error;
        else if (parsed.error?.message) detail = parsed.error.message;
        else if (parsed.message) detail = parsed.message;
        else if (parsed.detail) detail = parsed.detail;
      } catch {
        // Keep scrubbed plain text
      }
      const shortDetail = detail.replace(/\s+/g, ' ').slice(0, 260);
      const retryMs = parseRetryAfterMs(headers);
      const norm = normalizeProviderError(status, scrubbed, retryMs);
      const message = shortDetail ? `HTTP ${status} — ${shortDetail}` : `HTTP ${status} — ${norm.message}`;
      return { code: norm.code, message };
    };

    const headers = buildAuthHeaders(config);
    // OpenRouter serves /models publicly (HTTP 200 even with invalid keys); /key enforces Bearer auth.
    const probePath = config.provider === 'openrouter' ? '/key' : '/models';
    try {
      const res = await this.providerFetch(config.provider, `${endpoint.baseUrl}${probePath}`, { headers }, METADATA_TIMEOUT_MS);
      const text = await readResponseTextWithLimit(res, METADATA_MAX_BYTES);

      if (isHtmlResponse(res, text)) {
        return { ok: false, message: HTML_ERROR_MSG, errorCode: 'UNKNOWN' };
      }

      if (res.ok) {
        try {
          const parsed = JSON.parse(text);
          if (config.provider === 'custom' && !parsed.data && !Array.isArray(parsed)) {
            return {
              ok: false,
              message:
                'Respons endpoint tidak sesuai format OpenAI-compatible. Periksa Base URL dan path pada dokumentasi resmi penyedia.',
              errorCode: 'UNKNOWN',
            };
          }
        } catch {
          return { ok: false, message: HTML_ERROR_MSG, errorCode: 'UNKNOWN' };
        }
        return { ok: true, message: `Koneksi ke ${config.label} berhasil diverifikasi (HTTP ${res.status}).` };
      }

      // If /models returned 404 on a custom provider with manual model ID, try a minimal chat request
      if (res.status === 404 && config.provider === 'custom' && config.customModels && config.customModels[0]) {
        const chatRes = await this.providerFetch(
          config.provider,
          `${endpoint.baseUrl}${endpoint.chatPath}`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: config.customModels[0],
              max_tokens: 1,
              messages: [{ role: 'user', content: 'ping' }],
            }),
          },
          METADATA_TIMEOUT_MS
        );
        const chatText = await readResponseTextWithLimit(chatRes, METADATA_MAX_BYTES);
        if (isHtmlResponse(chatRes, chatText)) {
          return { ok: false, message: HTML_ERROR_MSG, errorCode: 'UNKNOWN' };
        }
        if (chatRes.ok) {
          try {
            JSON.parse(chatText);
          } catch {
            return { ok: false, message: HTML_ERROR_MSG, errorCode: 'UNKNOWN' };
          }
          return {
            ok: true,
            message: `Koneksi ke ${config.label} berhasil lewat endpoint chat (HTTP ${chatRes.status}).`,
          };
        }
        const fail = formatProviderFailure(chatRes.status, chatText, chatRes.headers);
        return { ok: false, message: fail.message, errorCode: fail.code };
      }

      const fail = formatProviderFailure(res.status, text, res.headers);
      return { ok: false, message: fail.message, errorCode: fail.code };
    } catch (err) {
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err), getSecretsToScrub(config));
      return { ok: false, message: `Gagal terhubung ke ${config.label}: ${msg}`, errorCode: 'PROVIDER_DOWN' };
    }
  }

  async *chatStream(request: ChatStreamRequest): AsyncIterable<StreamEvent> {
    const { config, modelId, systemPrompt, messages, tools, signal } = request;
    let endpoint: { baseUrl: string; chatPath: string };
    try {
      endpoint = resolveEndpoint(config);
    } catch (err) {
      yield {
        type: 'error',
        code: 'UNKNOWN',
        message: err instanceof Error ? err.message : 'Base URL tidak valid.',
      };
      return;
    }

    const modelCaps = this.capabilities(modelId, config);
    const allowVision = modelCaps.vision !== 'no';
    const allowTools = modelCaps.toolCalling !== 'no';

    const mappedMessages: Array<Record<string, unknown>> = [
      { role: 'system', content: systemPrompt },
      ...messages.map((m) => {
        if (m.role === 'tool') {
          return {
            role: 'tool',
            tool_call_id: m.toolCallId || 'tool_0',
            content: m.content,
          };
        }
        if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: 'assistant',
            content: m.content || null,
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
            })),
          };
        }
        if (allowVision && m.imageBase64 && m.imageMimeType) {
          return {
            role: m.role,
            content: [
              { type: 'text', text: m.content },
              {
                type: 'image_url',
                image_url: { url: `data:${m.imageMimeType};base64,${m.imageBase64}` },
              },
            ],
          };
        }
        return { role: m.role, content: m.content };
      }),
    ];

    let currentMaxTokens = resolveMaxOutputTokens(modelCaps.maxOutput);
    const useMaxCompletionTokens = config.provider === 'openai' && /^(?:o[134]|gpt-5)(?:-|$)/i.test(modelId.trim());
    const maxTokensField = useMaxCompletionTokens ? 'max_completion_tokens' : 'max_tokens';

    const payload: Record<string, unknown> = {
      model: modelId,
      stream: true,
      [maxTokensField]: currentMaxTokens,
      ...(config.provider !== 'custom' ? { stream_options: { include_usage: true } } : {}),
      messages: mappedMessages,
    };

    if (allowTools && tools && tools.length > 0) {
      payload.tools = tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    let res: Response;
    let transientAttempt = 1;
    let maxTokensRetried = false;
    let prefetchedErrorBody: string | null = null;

    while (true) {
      try {
        res = await this.providerFetch(
          config.provider,
          `${endpoint.baseUrl}${endpoint.chatPath}`,
          {
            method: 'POST',
            headers: buildAuthHeaders(config),
            body: JSON.stringify(payload),
            signal,
          },
          STREAM_CONNECT_TIMEOUT_MS,
          resolveStreamIdleTimeoutMs(STREAM_IDLE_TIMEOUT_MS)
        );
      } catch (err) {
        if (signal?.aborted) {
          yield { type: 'done' };
          return;
        }
        const msg = scrubSecrets(err instanceof Error ? err.message : String(err), getSecretsToScrub(config));
        yield { type: 'error', code: 'PROVIDER_DOWN', message: msg };
        return;
      }

      if (transientAttempt < 3 && (res.status === 429 || res.status === 503)) {
        const retryMs = parseRetryAfterMs(res.headers);
        const waitMs = retryMs !== null ? retryMs : Math.min(3_000, 400 * Math.pow(2, transientAttempt - 1));
        if (waitMs <= 3_000) {
          await res.body?.cancel().catch(() => {});
          try {
            await sleepAbortable(waitMs, signal);
            transientAttempt += 1;
            continue;
          } catch {
            yield { type: 'done' };
            return;
          }
        }
      }

      if (!res.ok && !maxTokensRetried && (res.status === 400 || res.status === 402 || res.status === 422)) {
        const errBody = await readResponseTextWithLimit(res, 512 * 1024).catch(() => '');
        const fallbackMax = getFallbackMaxOutputTokens({
          status: res.status,
          bodyText: errBody,
          currentMaxTokens,
          alreadyRetried: maxTokensRetried,
        });
        if (fallbackMax !== null) {
          maxTokensRetried = true;
          currentMaxTokens = fallbackMax;
          payload[maxTokensField] = fallbackMax;
          continue;
        }
        prefetchedErrorBody = errBody;
      }
      break;
    }

    if (!res || !res.ok || !res.body) {
      const status = res?.status ?? 503;
      const retryMs = parseRetryAfterMs(res?.headers);
      const rawBody =
        prefetchedErrorBody !== null
          ? prefetchedErrorBody
          : res
            ? await readResponseTextWithLimit(res, 512 * 1024).catch(() => '')
            : '';
      const body = scrubSecrets(rawBody, getSecretsToScrub(config));
      const norm = normalizeProviderError(status, body, retryMs);
      yield { type: 'error', code: norm.code, message: norm.message };
      return;
    }

    const respContentType = (res.headers.get('content-type') || '').toLowerCase();
    if (respContentType.includes('application/json')) {
      const jsonText = await readResponseTextWithLimit(res, 2 * 1024 * 1024).catch(() => '');
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonText) as Record<string, unknown>;
      } catch (parseErr) {
        const msg = scrubSecrets(parseErr instanceof Error ? parseErr.message : String(parseErr), getSecretsToScrub(config));
        yield { type: 'error', code: 'PROVIDER_DOWN', message: `Respons JSON tidak valid dari provider: ${msg}` };
        return;
      }
      const choices = Array.isArray(parsed.choices) ? (parsed.choices as Array<Record<string, unknown>>) : [];
      const firstChoice = choices[0];
      const topErr = parsed.error || firstChoice?.error;
      if (topErr || firstChoice?.finish_reason === 'error') {
        const errObj = (topErr ?? { message: 'Provider error response' }) as Record<string, unknown> | string;
        const errStatus =
          typeof errObj === 'object' && typeof errObj.code === 'number' && errObj.code >= 400 && errObj.code <= 599
            ? errObj.code
            : typeof errObj === 'object' && typeof errObj.status === 'number' && errObj.status >= 400 && errObj.status <= 599
              ? errObj.status
              : 0;
        const errMsgRaw =
          typeof errObj === 'string'
            ? errObj
            : String(errObj.message || errObj.code || JSON.stringify(errObj));
        const norm = normalizeProviderError(errStatus, scrubSecrets(errMsgRaw, getSecretsToScrub(config)));
        yield { type: 'error', code: norm.code, message: norm.message };
        return;
      }
      const message = (firstChoice?.message as Record<string, unknown> | undefined) ?? undefined;
      if (typeof message?.content === 'string' && message.content.length > 0) {
        yield { type: 'text_delta', text: message.content };
      }
      if (firstChoice?.finish_reason === 'length') {
        yield { type: 'truncated', reason: 'length' };
      }
      const usage = parsed.usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
      if (usage) {
        yield {
          type: 'usage',
          tokensIn: Number(usage.prompt_tokens) || 0,
          tokensOut: Number(usage.completion_tokens) || 0,
        };
      }
      const rawToolCalls = Array.isArray(message?.tool_calls)
        ? (message!.tool_calls as Array<{ id?: string; function?: { name?: string; arguments?: unknown } }>)
        : [];
      const validatedNonStreamTools: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
      for (let idx = 0; idx < rawToolCalls.length; idx += 1) {
        const tc = rawToolCalls[idx];
        const toolName = typeof tc.function?.name === 'string' ? tc.function.name : '';
        if (!toolName) continue;
        const toolId = tc.id || `call_${Date.now().toString(36)}_${idx}`;
        const rawArgs = tc.function?.arguments;
        let parsedArgs: Record<string, unknown> = {};
        if (typeof rawArgs === 'string') {
          const trimmedArgs = rawArgs.trim();
          if (trimmedArgs) {
            let argObj: unknown;
            try {
              argObj = JSON.parse(trimmedArgs);
            } catch (parseErr) {
              const errMsg = parseErr instanceof Error ? parseErr.message : 'JSON tidak valid';
              yield {
                type: 'error',
                code: 'TOOL_ARGS_TRUNCATED',
                message: `Argumen JSON untuk tool "${toolName}" rusak atau terpotong (${errMsg}).`,
              };
              return;
            }
            if (typeof argObj !== 'object' || argObj === null || Array.isArray(argObj)) {
              yield {
                type: 'error',
                code: 'UNKNOWN',
                message: `Argumen JSON untuk tool "${toolName}" harus berupa objek JSON yang valid.`,
              };
              return;
            }
            parsedArgs = argObj as Record<string, unknown>;
          }
        } else if (typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)) {
          parsedArgs = rawArgs as Record<string, unknown>;
        }
        validatedNonStreamTools.push({ id: toolId, name: toolName, arguments: parsedArgs });
      }
      for (const call of validatedNonStreamTools) {
        yield { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments };
      }
      yield { type: 'done' };
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pendingTools = new Map<number, { id: string; name: string; args: string }>();
    const streamCallPrefix = `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    let readerExhausted = false;
    let receivedDoneSentinel = false;
    let hasUsage = false;
    let latestTokensIn = 0;
    let latestTokensOut = 0;

    try {
      while (true) {
        if (signal?.aborted) break;
        const { value, done } = await reader.read();
        let lines: string[];
        if (done) {
          readerExhausted = true;
          buffer += decoder.decode();
          if (!buffer.trim()) break;
          lines = buffer.split('\n');
          buffer = '';
        } else {
          buffer += decoder.decode(value, { stream: true });
          lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
        }

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr) continue;
          if (dataStr === '[DONE]') {
            receivedDoneSentinel = true;
            break;
          }
          try {
            const evt = JSON.parse(dataStr);
            const choice = evt.choices?.[0];
            const streamErr = evt.error || choice?.error;
            if (streamErr || choice?.finish_reason === 'error') {
              const errObj = streamErr ?? { message: 'Stream terminated with provider error' };
              const errStatus =
                typeof errObj === 'object' && typeof errObj.code === 'number' && errObj.code >= 400 && errObj.code <= 599
                  ? errObj.code
                  : typeof errObj === 'object' && typeof errObj.status === 'number' && errObj.status >= 400 && errObj.status <= 599
                    ? errObj.status
                    : 0;
              const errMsgRaw =
                typeof errObj === 'string'
                  ? errObj
                  : errObj.message || errObj.code || JSON.stringify(errObj);
              const norm = normalizeProviderError(errStatus, scrubSecrets(String(errMsgRaw), getSecretsToScrub(config)));
              yield { type: 'error', code: norm.code, message: norm.message };
              return;
            }
            const delta = choice?.delta;
            if (delta?.content) {
              yield { type: 'text_delta', text: delta.content };
            }
            if (Array.isArray(delta?.tool_calls)) {
              for (const tc of delta.tool_calls) {
                let idx: number;
                if (typeof tc.index === 'number' && Number.isFinite(tc.index)) {
                  idx = tc.index;
                } else if (tc.id) {
                  let existingIdx: number | undefined;
                  for (const [k, v] of pendingTools.entries()) {
                    if (v.id === tc.id) {
                      existingIdx = k;
                      break;
                    }
                  }
                  idx = existingIdx !== undefined ? existingIdx : pendingTools.size;
                } else {
                  idx = pendingTools.size > 0 ? pendingTools.size - 1 : 0;
                }
                const current = pendingTools.get(idx) ?? {
                  id: tc.id || `${streamCallPrefix}_${idx}`,
                  name: '',
                  args: '',
                };
                if (tc.id) current.id = tc.id;
                if (tc.function?.name) {
                  const incoming = tc.function.name;
                  if (!current.name) {
                    current.name = incoming;
                  } else if (incoming === current.name) {
                    // Provider repeated full tool name on subsequent chunk
                  } else if (incoming.startsWith(current.name)) {
                    current.name = incoming;
                  } else {
                    current.name += incoming;
                  }
                }
                if (tc.function?.arguments) current.args += tc.function.arguments;
                pendingTools.set(idx, current);
              }
            }
            if (choice?.finish_reason === 'length') {
              yield { type: 'truncated', reason: 'length' };
            }
            if (evt.usage) {
              hasUsage = true;
              latestTokensIn = Math.max(latestTokensIn, Number(evt.usage.prompt_tokens) || 0);
              latestTokensOut = Math.max(latestTokensOut, Number(evt.usage.completion_tokens) || 0);
            }
          } catch {
            // Ignore partial SSE comment lines
          }
        }
        if (done || receivedDoneSentinel) break;
      }
    } catch (err) {
      if (!signal?.aborted) {
        const msg = scrubSecrets(err instanceof Error ? err.message : String(err), getSecretsToScrub(config));
        yield { type: 'error', code: 'PROVIDER_DOWN', message: msg };
        return;
      }
    } finally {
      if (!readerExhausted) {
        await reader.cancel().catch(() => {});
      }
      reader.releaseLock();
    }

    if (hasUsage) {
      yield {
        type: 'usage',
        tokensIn: latestTokensIn,
        tokensOut: latestTokensOut,
      };
    }

    if (signal?.aborted) {
      yield { type: 'done' };
      return;
    }

    const orderedTools = Array.from(pendingTools.entries())
      .sort(([a], [b]) => a - b)
      .map(([, t]) => t);

    // Validate all pending tool calls atomically before yielding any of them
    const validatedCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    for (const tool of orderedTools) {
      if (!tool.name) continue;
      let parsedArgs: Record<string, unknown> = {};
      const trimmedArgs = tool.args.trim();
      if (trimmedArgs) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmedArgs);
        } catch (parseErr) {
          const errMsg = parseErr instanceof Error ? parseErr.message : 'JSON tidak valid';
          yield {
            type: 'error',
            code: 'TOOL_ARGS_TRUNCATED',
            message: `Argumen JSON untuk tool "${tool.name}" rusak atau terpotong (${errMsg}).`,
          };
          return;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          yield {
            type: 'error',
            code: 'UNKNOWN',
            message: `Argumen JSON untuk tool "${tool.name}" harus berupa objek JSON yang valid.`,
          };
          return;
        }
        parsedArgs = parsed as Record<string, unknown>;
      }
      validatedCalls.push({ id: tool.id, name: tool.name, arguments: parsedArgs });
    }

    for (const call of validatedCalls) {
      yield { type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments };
    }

    yield { type: 'done' };
  }
}
