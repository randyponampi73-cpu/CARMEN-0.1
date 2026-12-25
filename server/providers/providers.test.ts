import test from 'node:test';
import assert from 'node:assert/strict';
import { AnthropicAdapter } from './anthropic';
import { CoarenaAdapter, COARENA_DEFAULT_BASE_URL } from './coarena';
import { GeminiAdapter } from './gemini';
import { LMStudioAdapter, LocalProviderHealthMonitor, OllamaAdapter } from './localProviders';
import {
  getFallbackMaxOutputTokens,
  isMaxTokensOrCreditRejection,
  resolveMaxOutputTokens,
} from './maxTokens';
import { OpenAICompatibleAdapter } from './openaiCompatible';
import { getProviderAdapter } from './index';
import type { ProviderAdapterConfig, StreamEvent } from './types';

function makeSseResponse(chunks: string[], status = 200, headers: Record<string, string> = {}): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream', ...headers },
  });
}

function makeJsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

async function collectEvents(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

const SAMPLE_TOOLS = [
  {
    name: 'write_file',
    description: 'Write file',
    parameters: {
      type: 'object' as const,
      properties: { path: { type: 'string', description: 'path' }, content: { type: 'string', description: 'content' } },
      required: ['path', 'content'],
    },
  },
];

// ============================================================
// 1. DEDICATED COARENA AI PROVIDER ACCEPTANCE TESTS
// ============================================================
test('Coarena AI: registered as dedicated first-class adapter with verified default base URL', () => {
  const registered = getProviderAdapter('coarena');
  assert.equal(registered.id, 'coarena');
  assert.equal(COARENA_DEFAULT_BASE_URL, 'https://coarena.ai/api/v1');
});

test('Coarena AI: auth verification (/limits), model discovery (/models), capabilities, streaming, tools, vision, usage, retry, 401, 429, cancel', async () => {
  const captured: Array<{ url: string; headers: Record<string, string>; body?: Record<string, unknown> }> = [];
  let chatAttempt = 0;

  const adapter = new CoarenaAdapter(async (url, init) => {
    const hdrs = (init.headers || {}) as Record<string, string>;
    const parsedBody = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    captured.push({ url, headers: hdrs, body: parsedBody });

    if (url.endsWith('/limits')) {
      if (hdrs.Authorization === 'Bearer coa_valid_key_1234567890') {
        return makeJsonResponse({ dailyLimitUsd: 10, usedTodayUsd: 0.1 }, 200);
      }
      if (hdrs.Authorization === 'Bearer coa_rate_limited') {
        return makeJsonResponse({ error: { message: 'Too many requests' } }, 429, { 'retry-after': '12' });
      }
      return makeJsonResponse({ error: { message: 'Invalid API key' } }, 401);
    }

    if (url.endsWith('/models')) {
      return makeJsonResponse({
        object: 'list',
        data: [
          {
            id: 'coarena-smart-1',
            display_name: 'Coarena Smart 1',
            lifecycle: 'active',
            context_length: 128000,
            max_completion_tokens: 16384,
            pricing: { prompt: '0', completion: '0' },
            capabilities: { tools: true, vision: true },
          },
          {
            id: 'coarena-text-only',
            display_name: 'Coarena Text Only',
            lifecycle: 'active',
            max_input_tokens: 32000,
            max_tokens: 4096,
            pricing: { prompt: '0.000002', completion: '0.000004' },
            capabilities: { tools: false, vision: false },
          },
          {
            id: 'coarena-retired',
            display_name: 'Retired Model',
            lifecycle: 'deprecated',
            capabilities: { tools: true, vision: false },
          },
        ],
      });
    }

    if (url.endsWith('/chat/completions')) {
      if (init.signal?.aborted) throw new Error('Aborted');
      chatAttempt += 1;
      if (parsedBody?.model === 'trigger-retry-then-ok' && chatAttempt === 1) {
        return makeJsonResponse({ error: { message: 'Overloaded' } }, 503, { 'retry-after-ms': '20' });
      }
      if (parsedBody?.model === 'trigger-429-no-retry') {
        return makeJsonResponse({ error: { message: 'Rate limit exceeded' } }, 429, {
          'retry-after': '30',
          'x-should-retry': 'false',
        });
      }
      if (parsedBody?.model === 'trigger-network-err') {
        throw new Error('ECONNRESET upstream coa_valid_key_1234567890');
      }
      return makeSseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Halo ' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Coarena!' } }] })}\n\n`,
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: 'call_coa_1', function: { name: 'write_file', arguments: '{"path":"index.html",' } }],
              },
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"content":"<h1>OK</h1>"}' } }],
              },
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 42, completion_tokens: 18 } })}\n\n`,
        `data: [DONE]\n\n`,
      ]);
    }
    return makeJsonResponse({ error: 'unexpected' }, 500);
  });

  const validCfg: ProviderAdapterConfig = {
    providerKeyId: 'k_coa',
    provider: 'coarena',
    label: 'Coarena AI',
    apiKey: 'coa_valid_key_1234567890',
    tierDeclared: 'unknown',
  };

  // Auth valid vs invalid vs 429
  const okConn = await adapter.testConnection(validCfg);
  assert.equal(okConn.ok, true);

  const badConn = await adapter.testConnection({ ...validCfg, apiKey: 'coa_invalid_key' });
  assert.equal(badConn.ok, false);
  assert.equal(badConn.errorCode, 'AUTH_INVALID');

  const rlConn = await adapter.testConnection({ ...validCfg, apiKey: 'coa_rate_limited' });
  assert.equal(rlConn.ok, false);
  assert.equal(rlConn.errorCode, 'RATE_LIMIT');
  assert.match(rlConn.message, /12 detik/);

  // SSRF rejection on private custom Base URL override
  const ssrfConn = await adapter.testConnection({ ...validCfg, baseUrl: 'https://127.0.0.1/v1' });
  assert.equal(ssrfConn.ok, false);

  // Dynamic model discovery & exact capability mapping (no hardcoded model names!)
  const models = await adapter.listModels(validCfg);
  assert.equal(models.length, 2, 'Deprecated model must be filtered out');
  assert.equal(models[0].id, 'coarena-smart-1');
  assert.equal(models[0].provider, 'coarena');
  assert.equal(models[0].tier, 'free');
  assert.equal(models[0].toolCalling, 'yes');
  assert.equal(models[0].vision, 'yes');
  assert.equal(models[0].maxContext, 128000);
  assert.equal(models[0].maxOutput, 16384);

  assert.equal(models[1].id, 'coarena-text-only');
  assert.equal(models[1].tier, 'paid');
  assert.equal(models[1].toolCalling, 'no');
  assert.equal(models[1].vision, 'no');
  assert.equal(adapter.capabilities('coarena-text-only', validCfg).toolCalling, 'no');

  // Streaming + tool calling + vision + usage on capable model
  const events = await collectEvents(
    adapter.chatStream({
      config: validCfg,
      modelId: 'coarena-smart-1',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Build app', imageBase64: 'AAAA', imageMimeType: 'image/png' }],
      tools: SAMPLE_TOOLS,
    })
  );
  assert.equal(events.filter((e) => e.type === 'text_delta').map((e) => (e.type === 'text_delta' ? e.text : '')).join(''), 'Halo Coarena!');
  const tc = events.find((e) => e.type === 'tool_call');
  assert.ok(tc && tc.type === 'tool_call');
  assert.equal(tc.name, 'write_file');
  assert.equal(tc.arguments.path, 'index.html');
  const usage = events.find((e) => e.type === 'usage');
  assert.deepEqual(usage, { type: 'usage', tokensIn: 42, tokensOut: 18 });

  // Verify tools & vision omitted for model with capabilities.tools=false, vision=false
  await collectEvents(
    adapter.chatStream({
      config: validCfg,
      modelId: 'coarena-text-only',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hi', imageBase64: 'AAAA', imageMimeType: 'image/png' }],
      tools: SAMPLE_TOOLS,
    })
  );
  const textOnlyReq = captured.at(-1)!;
  assert.equal(textOnlyReq.body?.tools, undefined);
  assert.equal(typeof (textOnlyReq.body?.messages as Array<{ content: unknown }>)[1].content, 'string');

  // Transient 503 with small Retry-After-Ms retries automatically and succeeds
  chatAttempt = 0;
  const retryEvents = await collectEvents(
    adapter.chatStream({
      config: validCfg,
      modelId: 'trigger-retry-then-ok',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Retry test' }],
    })
  );
  assert.equal(chatAttempt, 2);
  assert.ok(retryEvents.some((e) => e.type === 'text_delta'));

  // 429 with x-should-retry: false surfaces RATE_LIMIT with Retry-After seconds
  const rateErrEvents = await collectEvents(
    adapter.chatStream({
      config: validCfg,
      modelId: 'trigger-429-no-retry',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Rate limit' }],
    })
  );
  const rlErr = rateErrEvents.find((e) => e.type === 'error');
  assert.ok(rlErr && rlErr.type === 'error');
  assert.equal(rlErr.code, 'RATE_LIMIT');
  assert.match(rlErr.message, /30 detik/);

  // Network error scrubs API key
  const netErrEvents = await collectEvents(
    adapter.chatStream({
      config: validCfg,
      modelId: 'trigger-network-err',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Net err' }],
    })
  );
  const netErr = netErrEvents.find((e) => e.type === 'error');
  assert.ok(netErr && netErr.type === 'error');
  assert.equal(netErr.code, 'PROVIDER_DOWN');
  assert.equal(netErr.message.includes('coa_valid_key'), false, 'API key must be scrubbed');

  // Cancellation via AbortSignal terminates cleanly with done (no error)
  const ac = new AbortController();
  ac.abort();
  const cancelEvents = await collectEvents(
    adapter.chatStream({
      config: validCfg,
      modelId: 'coarena-smart-1',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Cancel' }],
      signal: ac.signal,
    })
  );
  assert.deepEqual(cancelEvents, [{ type: 'done' }]);
});

// ============================================================
// 2. GEMINI PROVIDER ACCEPTANCE TESTS
// ============================================================
test('Gemini: auth, model discovery, streaming, tool calling with thoughtSignature, vision, usage, errors, cancel', async () => {
  const adapter = new GeminiAdapter({
    fetchFn: async (url, init) => {
      const hdrs = (init.headers || {}) as Record<string, string>;
      if (hdrs['x-goog-api-key'] !== 'AIzaValidKeyForTesting1234567890') {
        return makeJsonResponse({ error: { message: 'API key not valid' } }, 401);
      }
      if (url.includes('/v1beta/models')) {
        return makeJsonResponse({
          models: [
            {
              name: 'models/gemini-2.5-flash',
              displayName: 'Gemini 2.5 Flash',
              inputTokenLimit: 1048576,
              outputTokenLimit: 65536,
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/gemini-1.5-pro',
              displayName: 'Deprecated 1.5',
              supportedGenerationMethods: ['generateContent'],
            },
          ],
        });
      }
      return makeJsonResponse({}, 404);
    },
    clientFactory: () =>
      ({
        models: {
          generateContentStream: async (opts: { model: string; config?: { abortSignal?: AbortSignal } }) => {
            if (opts.config?.abortSignal?.aborted) throw new Error('Aborted');
            if (opts.model === 'rate-limit') throw new Error('429 Resource exhausted rate limit');
            return (async function* () {
              yield { text: 'Hello Gemini', candidates: [], usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 7 } };
              yield {
                text: '',
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          functionCall: { id: 'fc_1', name: 'write_file', args: { path: 'a.js', content: '1' } },
                          thoughtSignature: 'sig_verified_xyz',
                        },
                      ],
                    },
                  },
                ],
                usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 22 },
              };
            })();
          },
        },
      }) as unknown as ReturnType<ConstructorParameters<typeof GeminiAdapter>[0] extends { clientFactory?: infer F } ? NonNullable<F> : never>,
  });

  const cfg: ProviderAdapterConfig = {
    providerKeyId: 'k_gem',
    provider: 'gemini',
    label: 'Gemini',
    apiKey: 'AIzaValidKeyForTesting1234567890',
    tierDeclared: 'free',
  };

  assert.equal((await adapter.testConnection(cfg)).ok, true);
  assert.equal((await adapter.testConnection({ ...cfg, apiKey: 'AIzaBadKey' })).errorCode, 'AUTH_INVALID');

  const models = await adapter.listModels(cfg);
  assert.equal(models.some((m) => m.id === 'gemini-2.5-flash'), true);
  assert.equal(models.some((m) => m.id === 'gemini-1.5-pro'), false, 'Deprecated 1.5 skipped');

  const events = await collectEvents(
    adapter.chatStream({
      config: cfg,
      modelId: 'gemini-2.5-flash',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Build', imageBase64: 'AAAA', imageMimeType: 'image/png' }],
      tools: SAMPLE_TOOLS,
    })
  );
  const tc = events.find((e) => e.type === 'tool_call');
  assert.ok(tc && tc.type === 'tool_call');
  assert.equal(tc.thoughtSignature, 'sig_verified_xyz');
  assert.deepEqual(events.find((e) => e.type === 'usage'), { type: 'usage', tokensIn: 15, tokensOut: 22 });

  const rlEvents = await collectEvents(
    adapter.chatStream({ config: cfg, modelId: 'rate-limit', systemPrompt: 'S', messages: [{ role: 'user', content: 'x' }] })
  );
  assert.equal(rlEvents.find((e) => e.type === 'error')?.type, 'error');

  const ac = new AbortController();
  ac.abort();
  assert.deepEqual(
    await collectEvents(
      adapter.chatStream({ config: cfg, modelId: 'gemini-2.5-flash', systemPrompt: 'S', messages: [{ role: 'user', content: 'x' }], signal: ac.signal })
    ),
    [{ type: 'done' }]
  );
});

// ============================================================
// 3. ANTHROPIC PROVIDER ACCEPTANCE TESTS
// ============================================================
test('Anthropic: auth, model discovery, SSE text + tool_use streaming, vision, usage, 429 retry, 401, cancel', async () => {
  let msgAttempt = 0;
  const adapter = new AnthropicAdapter(async (url, init) => {
    const hdrs = (init.headers || {}) as Record<string, string>;
    if (hdrs['x-api-key'] !== 'sk-ant-valid-12345') {
      return makeJsonResponse({ error: { message: 'invalid x-api-key' } }, 401);
    }
    if (url.includes('/models')) {
      return makeJsonResponse({ data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }] });
    }
    if (url.endsWith('/messages')) {
      if (init.signal?.aborted) throw new Error('Aborted');
      msgAttempt += 1;
      if (msgAttempt === 1) {
        return makeJsonResponse({ error: { message: 'overloaded' } }, 529, { 'retry-after-ms': '15' });
      }
      return makeSseResponse([
        `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 55 } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Anthropic OK' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'toolu_1', name: 'write_file' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"path":"app.js","content":"ok"}' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_stop' })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 33 } })}\n\n`,
      ]);
    }
    return makeJsonResponse({}, 404);
  });

  const cfg: ProviderAdapterConfig = {
    providerKeyId: 'k_ant',
    provider: 'anthropic',
    label: 'Anthropic',
    apiKey: 'sk-ant-valid-12345',
    tierDeclared: 'paid',
  };

  assert.equal((await adapter.testConnection(cfg)).ok, true);
  assert.equal((await adapter.testConnection({ ...cfg, apiKey: 'bad' })).errorCode, 'AUTH_INVALID');

  const models = await adapter.listModels(cfg);
  assert.equal(models[0].id, 'claude-sonnet-4-5');
  assert.equal(models[0].tier, 'paid');

  const events = await collectEvents(
    adapter.chatStream({
      config: cfg,
      modelId: 'claude-sonnet-4-5',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Hi', imageBase64: 'AAAA', imageMimeType: 'image/png' }],
      tools: SAMPLE_TOOLS,
    })
  );
  assert.equal(msgAttempt, 2, 'Should retry transient 529 once');
  assert.ok(events.some((e) => e.type === 'text_delta' && e.text === 'Anthropic OK'));
  assert.ok(events.some((e) => e.type === 'tool_call' && e.name === 'write_file'));
  assert.deepEqual(events.find((e) => e.type === 'usage'), { type: 'usage', tokensIn: 55, tokensOut: 33 });
});

// ============================================================
// 4-7. GROQ, OPENROUTER, OPENAI, AND CUSTOM PROVIDER ACCEPTANCE TESTS
// ============================================================
for (const providerId of ['groq', 'openrouter', 'openai', 'custom'] as const) {
  test(`${providerId.toUpperCase()}: auth, discovery, streaming, tool calling, vision, usage, 429 retry, 401, cancel`, async () => {
    let attempts = 0;
    const seenHeaders: Record<string, string>[] = [];
    const seenUrls: string[] = [];

    const adapter = new OpenAICompatibleAdapter(providerId, async (url, init) => {
      const hdrs = (init.headers || {}) as Record<string, string>;
      seenHeaders.push(hdrs);
      seenUrls.push(url);
      const authVal = hdrs.Authorization || hdrs['X-Custom-Key'] || '';
      if (providerId === 'openrouter' && url.endsWith('/key')) {
        if (!authVal.includes('valid_secret_token')) {
          return makeJsonResponse({ error: { message: 'User not found.', code: 401 } }, 401);
        }
        return makeJsonResponse({ data: { label: 'test-key', usage: 0, is_free_tier: true } }, 200);
      }
      // Simulate OpenRouter's real public /models behavior (200 even without valid key)
      if (providerId !== 'openrouter' && !authVal.includes('valid_secret_token')) {
        return makeJsonResponse({ error: { message: 'Unauthorized key' } }, 401);
      }
      if (url.endsWith('/models')) {
        return makeJsonResponse({
          data: [
            {
              id: `${providerId}-model-free`,
              name: `${providerId} Free Model`,
              context_length: 64000,
              pricing: providerId === 'openrouter' ? { prompt: '0', completion: '0' } : undefined,
              supported_parameters: ['tools'],
            },
            {
              id: `${providerId}-model-paid`,
              name: `${providerId} Paid Model`,
              context_length: 128000,
              pricing: providerId === 'openrouter' ? { prompt: '0.000001', completion: '0.000002' } : undefined,
            },
          ],
        });
      }
      if (url.endsWith('/chat/completions') || url.endsWith('/v2/chat')) {
        if (init.signal?.aborted) throw new Error('Aborted');
        attempts += 1;
        if (attempts === 1) {
          return makeJsonResponse({ error: { message: 'rate limit' } }, 429, { 'retry-after-ms': '15' });
        }
        return makeSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: `OK:${providerId}` } }] })}\n\n`,
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: `tc_${providerId}`, function: { name: 'write_file', arguments: '{"path":"index.html","content":"hi"}' } }],
                },
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
          `data: [DONE]\n\n`,
        ]);
      }
      return makeJsonResponse({}, 404);
    });

    const cfg: ProviderAdapterConfig = {
      providerKeyId: `k_${providerId}`,
      provider: providerId,
      label: providerId.toUpperCase(),
      apiKey: 'valid_secret_token_9999',
      tierDeclared: providerId === 'groq' ? 'free' : 'unknown',
      ...(providerId === 'custom'
        ? {
            baseUrl: 'https://api.custom-example.test/v1',
            authHeader: 'X-Custom-Key',
            chatPath: '/v2/chat',
            customModels: ['manual-fallback-model'],
            supportsTools: 'yes',
            supportsVision: 'yes',
          }
        : {}),
    };

    assert.equal((await adapter.testConnection(cfg)).ok, true);
    assert.equal((await adapter.testConnection({ ...cfg, apiKey: 'invalid' })).errorCode, 'AUTH_INVALID');

    const models = await adapter.listModels(cfg);
    assert.ok(models.length >= 2);
    if (providerId === 'openrouter') {
      assert.equal(seenUrls[0].endsWith('/key'), true, 'OpenRouter testConnection must validate via /key');
      assert.equal(models.find((m) => m.id === 'openrouter-model-free')?.tier, 'free');
      assert.equal(models.find((m) => m.id === 'openrouter-model-paid')?.tier, 'paid');
      assert.ok(seenHeaders[0]['HTTP-Referer']);
      assert.equal(seenHeaders[0]['X-Title'], 'CARMEN');
    }
    if (providerId === 'custom') {
      assert.ok(models.some((m) => m.id === 'manual-fallback-model'));
      assert.equal(seenHeaders[0]['X-Custom-Key'], 'valid_secret_token_9999');
    }

    const events = await collectEvents(
      adapter.chatStream({
        config: cfg,
        modelId: models[0].id,
        systemPrompt: 'Sys',
        messages: [{ role: 'user', content: 'Build', imageBase64: 'AAAA', imageMimeType: 'image/png' }],
        tools: SAMPLE_TOOLS,
      })
    );
    assert.equal(attempts, 2, `${providerId} retries once on short 429`);
    assert.ok(events.some((e) => e.type === 'text_delta' && e.text === `OK:${providerId}`));
    assert.ok(events.some((e) => e.type === 'tool_call' && e.name === 'write_file'));
    assert.deepEqual(events.find((e) => e.type === 'usage'), { type: 'usage', tokensIn: 10, tokensOut: 5 });

    const ac = new AbortController();
    ac.abort();
    assert.deepEqual(
      await collectEvents(
        adapter.chatStream({ config: cfg, modelId: models[0].id, systemPrompt: 'S', messages: [{ role: 'user', content: 'x' }], signal: ac.signal })
      ),
      [{ type: 'done' }]
    );
  });
}

// ============================================================
// OUTPUT TOKEN LIMIT, TRUNCATION EVENTS & MALFORMED TOOL JSON
// ============================================================
test('Group B1 & B2: Anthropic raises max_tokens >= 16384, emits truncated on max_tokens/length/MAX_TOKENS, and surfaces JSON parse failures cleanly', async () => {
  let capturedAnthropicBody: Record<string, unknown> = {};
  const ant = new AnthropicAdapter(async (_url, init) => {
    capturedAnthropicBody = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
    if (capturedAnthropicBody.model === 'claude-bad-json') {
      return makeSseResponse([
        `data: ${JSON.stringify({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'toolu_bad', name: 'write_file' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"path":"index.html","content":' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_stop' })}\n\n`,
      ]);
    }
    return makeSseResponse([
      `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Potongan teks...' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 16384 } })}\n\n`,
    ]);
  });

  const antCfg: ProviderAdapterConfig = {
    providerKeyId: 'k_ant_b',
    provider: 'anthropic',
    label: 'Anthropic',
    apiKey: 'sk-ant-valid-12345',
    tierDeclared: 'paid',
  };

  const antEvents = await collectEvents(
    ant.chatStream({
      config: antCfg,
      modelId: 'claude-sonnet-4-5',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Build large app' }],
    })
  );
  assert.ok(Number(capturedAnthropicBody.max_tokens) >= 16384, 'Anthropic max_tokens must not be stuck at 4096');
  assert.ok(antEvents.some((e) => e.type === 'truncated' && e.reason === 'max_tokens'));

  const antBadJsonEvents = await collectEvents(
    ant.chatStream({
      config: antCfg,
      modelId: 'claude-bad-json',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Write file' }],
      tools: SAMPLE_TOOLS,
    })
  );
  assert.equal(antBadJsonEvents.some((e) => e.type === 'tool_call'), false, 'Malformed JSON must NOT emit empty {} tool_call');
  const antErr = antBadJsonEvents.find((e) => e.type === 'error');
  assert.ok(antErr && antErr.type === 'error');
  assert.equal(antErr.code, 'TOOL_ARGS_TRUNCATED');
  assert.match(antErr.message, /write_file.*rusak atau terpotong/i);

  // OpenAI-compatible & Coarena finish_reason === 'length' and invalid tool JSON
  for (const kind of ['groq', 'coarena'] as const) {
    const adapter =
      kind === 'coarena'
        ? new CoarenaAdapter(async (_url, init) => {
            const body = JSON.parse(String(init.body || '{}')) as { model?: string };
            if (body.model === 'bad-json') {
              return makeSseResponse([
                `data: ${JSON.stringify({
                  choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{broken' } }] } }],
                })}\n\n`,
                `data: [DONE]\n\n`,
              ]);
            }
            return makeSseResponse([
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial' }, finish_reason: 'length' }] })}\n\n`,
              `data: [DONE]\n\n`,
            ]);
          })
        : new OpenAICompatibleAdapter('groq', async (_url, init) => {
            const body = JSON.parse(String(init.body || '{}')) as { model?: string };
            if (body.model === 'bad-json') {
              return makeSseResponse([
                `data: ${JSON.stringify({
                  choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{broken' } }] } }],
                })}\n\n`,
                `data: [DONE]\n\n`,
              ]);
            }
            return makeSseResponse([
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial' }, finish_reason: 'length' }] })}\n\n`,
              `data: [DONE]\n\n`,
            ]);
          });

    const cfg: ProviderAdapterConfig = {
      providerKeyId: `k_${kind}`,
      provider: kind,
      label: kind,
      apiKey: 'valid_key_1234567890',
      tierDeclared: 'free',
    };

    const truncEvents = await collectEvents(
      adapter.chatStream({ config: cfg, modelId: 'ok-model', systemPrompt: 'S', messages: [{ role: 'user', content: 'Hi' }] })
    );
    assert.ok(truncEvents.some((e) => e.type === 'truncated' && e.reason === 'length'));

    const badEvents = await collectEvents(
      adapter.chatStream({ config: cfg, modelId: 'bad-json', systemPrompt: 'S', messages: [{ role: 'user', content: 'Hi' }] })
    );
    assert.equal(badEvents.some((e) => e.type === 'tool_call'), false);
    assert.equal(badEvents.some((e) => e.type === 'error'), true);
  }

  // Gemini MAX_TOKENS finishReason
  const gem = new GeminiAdapter({
    clientFactory: () =>
      ({
        models: {
          generateContentStream: async () =>
            (async function* () {
              yield { text: 'Cut off', candidates: [{ finishReason: 'MAX_TOKENS' }] };
            })(),
        },
      }) as unknown as ReturnType<ConstructorParameters<typeof GeminiAdapter>[0] extends { clientFactory?: infer F } ? NonNullable<F> : never>,
  });
  const gemEvents = await collectEvents(
    gem.chatStream({
      config: { providerKeyId: 'kg', provider: 'gemini', label: 'Gem', apiKey: 'AIzaTestKey12345678901234', tierDeclared: 'free' },
      modelId: 'gemini-2.5-flash',
      systemPrompt: 'S',
      messages: [{ role: 'user', content: 'Hi' }],
    })
  );
  assert.ok(gemEvents.some((e) => e.type === 'truncated' && e.reason === 'MAX_TOKENS'));
});

// ============================================================
// ERROR NORMALIZATION, MID-STREAM SSE ERRORS, UNIQUE TOOL IDS, PARAMETER TYPES & MODEL LIST CAP
// ============================================================
test('Error normalization, Gemini structured status & param types, mid-stream SSE errors, unique tool call IDs, and 250+ model cap', async () => {
  const { Type } = await import('@google/genai');
  const { normalizeProviderError } = await import('./types');

  // Tighten MODEL_NOT_FOUND so generic "resource/file not found" isn't misclassified, while expanding CONTEXT_TOO_LONG
  assert.equal(normalizeProviderError(400, 'Endpoint resource not found on gateway').code, 'UNKNOWN');
  assert.equal(normalizeProviderError(404, 'No such route').code, 'MODEL_NOT_FOUND');
  assert.equal(normalizeProviderError(400, 'Model claude-unknown does not exist').code, 'MODEL_NOT_FOUND');
  assert.equal(normalizeProviderError(400, 'Error: prompt is too long: 210000 tokens > 200000 maximum').code, 'CONTEXT_TOO_LONG');
  assert.equal(normalizeProviderError(400, 'context_length_exceeded: reduce the length of messages').code, 'CONTEXT_TOO_LONG');

  // D2 & D5: Gemini inspects err.status before regex fallback and maps integer/boolean/string schema types accurately
  let capturedDecls: Array<{ parameters?: { properties?: Record<string, { type?: unknown }> } }> | undefined;
  const gem = new GeminiAdapter({
    clientFactory: () =>
      ({
        models: {
          generateContentStream: async (opts: {
            model: string;
            config?: { tools?: Array<{ functionDeclarations?: typeof capturedDecls }> };
          }) => {
            capturedDecls = opts.config?.tools?.[0]?.functionDeclarations;
            if (opts.model === 'structured-429') {
              const err = new Error('Resource has been exhausted without numeric digits in message') as Error & { status?: number };
              err.status = 429;
              throw err;
            }
            return (async function* () {
              yield { text: 'OK' };
            })();
          },
        },
      }) as unknown as ReturnType<ConstructorParameters<typeof GeminiAdapter>[0] extends { clientFactory?: infer F } ? NonNullable<F> : never>,
  });

  const gemCfg: ProviderAdapterConfig = {
    providerKeyId: 'kg_d',
    provider: 'gemini',
    label: 'Gemini',
    apiKey: 'AIzaTestKey12345678901234',
    tierDeclared: 'free',
  };

  await collectEvents(
    gem.chatStream({
      config: gemCfg,
      modelId: 'gemini-2.5-flash',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Read lines 1..10' }],
      tools: [
        {
          name: 'read_file',
          description: 'Read file lines',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Path' },
              start_line: { type: 'integer', description: 'Start line' },
              exact: { type: 'boolean', description: 'Exact mode' },
            },
            required: ['path'],
          },
        },
      ],
    })
  );
  assert.equal(capturedDecls?.[0]?.parameters?.properties?.path?.type, Type.STRING);
  assert.equal(capturedDecls?.[0]?.parameters?.properties?.start_line?.type, Type.INTEGER);
  assert.equal(capturedDecls?.[0]?.parameters?.properties?.exact?.type, Type.BOOLEAN);

  const gemErrEvents = await collectEvents(
    gem.chatStream({
      config: gemCfg,
      modelId: 'structured-429',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
  );
  const gemRateErr = gemErrEvents.find((e) => e.type === 'error');
  assert.ok(gemRateErr && gemRateErr.type === 'error');
  assert.equal(gemRateErr.code, 'RATE_LIMIT');

  // Mid-stream SSE error events surface immediately instead of being silently ignored
  const antMidErr = new AnthropicAdapter(async () =>
    makeSseResponse([
      `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Awal ' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded upstream' } })}\n\n`,
    ])
  );
  const antMidEvents = await collectEvents(
    antMidErr.chatStream({
      config: { providerKeyId: 'ka_d', provider: 'anthropic', label: 'Anthropic', apiKey: 'sk-ant-123', tierDeclared: 'paid' },
      modelId: 'claude-sonnet-4-5',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
  );
  assert.equal(antMidEvents.some((e) => e.type === 'error' && e.code === 'PROVIDER_DOWN'), true);
  assert.equal(antMidEvents.some((e) => e.type === 'done'), false);

  for (const kind of ['openrouter', 'coarena'] as const) {
    const midStreamAdapter =
      kind === 'coarena'
        ? new CoarenaAdapter(async () =>
            makeSseResponse([
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'Start' } }] })}\n\n`,
              `data: ${JSON.stringify({ error: { code: 429, message: 'Rate limit mid-stream' } })}\n\n`,
            ])
          )
        : new OpenAICompatibleAdapter('openrouter', async () =>
            makeSseResponse([
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'Start' } }] })}\n\n`,
              `data: ${JSON.stringify({ error: { code: 429, message: 'Rate limit mid-stream' } })}\n\n`,
            ])
          );

    const evts = await collectEvents(
      midStreamAdapter.chatStream({
        config: { providerKeyId: `k_${kind}`, provider: kind, label: kind, apiKey: 'key_123', tierDeclared: 'free' },
        modelId: 'test-model',
        systemPrompt: 'Sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
    );
    const errEvt = evts.find((e) => e.type === 'error');
    assert.ok(errEvt && errEvt.type === 'error');
    assert.equal(errEvt.code, 'RATE_LIMIT');
    assert.equal(evts.some((e) => e.type === 'done'), false);
  }

  // D4: Fallback tool IDs (when provider omits tc.id) are unique across chatStream invocations
  const noIdOai = new OpenAICompatibleAdapter('groq', async () =>
    makeSseResponse([
      `data: ${JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'list_files', arguments: '{}' } }] } }],
      })}\n\n`,
      `data: [DONE]\n\n`,
    ])
  );
  const groqCfg: ProviderAdapterConfig = {
    providerKeyId: 'k_groq_d4',
    provider: 'groq',
    label: 'Groq',
    apiKey: 'gsk_test_12345',
    tierDeclared: 'free',
  };
  const evA = await collectEvents(noIdOai.chatStream({ config: groqCfg, modelId: 'llama-3.3-70b', systemPrompt: 'S', messages: [{ role: 'user', content: '1' }] }));
  const evB = await collectEvents(noIdOai.chatStream({ config: groqCfg, modelId: 'llama-3.3-70b', systemPrompt: 'S', messages: [{ role: 'user', content: '2' }] }));
  const tcA = evA.find((e) => e.type === 'tool_call');
  const tcB = evB.find((e) => e.type === 'tool_call');
  assert.ok(tcA && tcA.type === 'tool_call' && tcB && tcB.type === 'tool_call');
  assert.notEqual(tcA.id, tcB.id, 'Fallback tool call IDs must be unique across turns');

  // D6: listModels supports >200 models (up to 1000) without truncating OpenRouter/Coarena catalogs prematurely
  const bigList = Array.from({ length: 260 }, (_, i) => ({ id: `model-${i}:free`, name: `Model ${i}` }));
  const bigOr = new OpenAICompatibleAdapter('openrouter', async () => makeJsonResponse({ data: bigList }));
  const orModels = await bigOr.listModels({
    providerKeyId: 'k_or_d6',
    provider: 'openrouter',
    label: 'OpenRouter',
    apiKey: 'sk-or-test',
    tierDeclared: 'free',
  });
  assert.equal(orModels.length, 260);
});

test('Token/credit/limit errors normalize accurately, Anthropic lifts artificial max_tokens cap with 400 fallback, and choice.error streams surface cleanly', async () => {
  const { normalizeProviderError } = await import('./types');

  // 1) Quota / credit exhaustion & rate limits across providers
  assert.equal(
    normalizeProviderError(400, 'Your credit balance is too low to access the Anthropic API.').code,
    'QUOTA_EXCEEDED'
  );
  assert.equal(
    normalizeProviderError(402, 'This request requires more credits, or fewer max_tokens.').code,
    'QUOTA_EXCEEDED'
  );
  assert.equal(
    normalizeProviderError(429, 'Rate limit reached for tokens per day (TPD) on model').code,
    'QUOTA_EXCEEDED'
  );
  assert.equal(
    normalizeProviderError(429, 'Rate limit reached for tokens per minute (TPM)').code,
    'RATE_LIMIT'
  );
  assert.equal(
    normalizeProviderError(429, 'RESOURCE_EXHAUSTED: Quota exceeded for requests per min').code,
    'RATE_LIMIT'
  );

  // 2) Anthropic defaults to 64k max_tokens (no 32k clamp) and retries automatically if a legacy model has a lower ceiling
  const sentMaxTokens: number[] = [];
  const antCeilingAdapter = new AnthropicAdapter(async (_url, init) => {
    const body = JSON.parse(String(init.body || '{}')) as { max_tokens: number };
    sentMaxTokens.push(body.max_tokens);
    if (sentMaxTokens.length === 1) {
      return makeJsonResponse(
        { error: { type: 'invalid_request_error', message: 'max_tokens: 64000 > 8192, which is the maximum allowed for this model' } },
        400
      );
    }
    return makeSseResponse([
      `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Berhasil dengan batas model 8192.' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ]);
  });

  const antRetryEvents = await collectEvents(
    antCeilingAdapter.chatStream({
      config: { providerKeyId: 'ka_retry', provider: 'anthropic', label: 'Claude', apiKey: 'sk-ant-123', tierDeclared: 'paid' },
      modelId: 'claude-3-5-sonnet-20240620',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
  );
  assert.deepEqual(sentMaxTokens, [64000, 8192]);
  assert.equal(antRetryEvents.some((e) => e.type === 'text_delta' && e.text.includes('Berhasil')), true);
  assert.equal(antRetryEvents.some((e) => e.type === 'done'), true);

  // 3) OpenAI-compatible & Coarena catch choice.error / finish_reason === 'error'
  for (const kind of ['openrouter', 'coarena'] as const) {
    const sse = makeSseResponse([
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'error', error: { code: 402, message: 'More credits are required for this request' } }],
      })}\n\n`,
    ]);
    const adapter =
      kind === 'coarena'
        ? new CoarenaAdapter(async () => sse)
        : new OpenAICompatibleAdapter('openrouter', async () => sse);

    const events = await collectEvents(
      adapter.chatStream({
        config: { providerKeyId: `k_ce_${kind}`, provider: kind, label: kind, apiKey: 'sk-test-1234', tierDeclared: 'free' },
        modelId: 'model-test',
        systemPrompt: 'Sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
    );
    const errEvt = events.find((e) => e.type === 'error');
    assert.ok(errEvt && errEvt.type === 'error');
    assert.equal(errEvt.code, 'QUOTA_EXCEEDED');
  }
});

test('External model-catalog.json loads curated fallback models and estimates completion cost server-side', async () => {
  const {
    estimateModelCostUsd,
    findCatalogEntry,
    getModelCatalogMetadata,
    loadModelCatalog,
    reloadModelCatalog,
  } = await import('./catalog');

  const entries = reloadModelCatalog();
  assert.ok(entries.length >= 10, `Expected curated fallback catalog entries, got ${entries.length}`);

  const meta = getModelCatalogMetadata();
  assert.equal(meta.version, 1);
  assert.equal(meta.count, entries.length);
  assert.ok(meta.updatedAt);

  for (const prov of ['gemini', 'anthropic', 'openai', 'groq', 'openrouter', 'coarena'] as const) {
    assert.ok(
      entries.some((e) => e.provider === prov),
      `Catalog missing fallback entry for provider ${prov}`
    );
  }

  // Missing file path fails gracefully with empty list rather than crashing
  assert.deepEqual(loadModelCatalog('/tmp/definitely-missing-carmen-catalog-file.json'), []);

  const sonnet = findCatalogEntry('anthropic', 'claude-sonnet-4-5');
  assert.ok(sonnet);
  assert.equal(sonnet.toolCalling, 'yes');

  const cost = estimateModelCostUsd('anthropic', 'claude-sonnet-4-5', 1000, 2000);
  assert.ok(cost > 0 && cost < 1, `Unexpected estimated cost: ${cost}`);
  assert.equal(estimateModelCostUsd('anthropic', 'claude-sonnet-4-5', 0, 0), 0);
});

test('Gemini stream idle timeout watchdog aborts stalled streams and extraHeaders secrets are scrubbed', async () => {
  const prevIdle = process.env.CARMEN_STREAM_IDLE_TIMEOUT_MS;
  process.env.CARMEN_STREAM_IDLE_TIMEOUT_MS = '60';
  try {
    const stalledGemini = new GeminiAdapter({
      clientFactory: () =>
        ({
          models: {
            async generateContentStream(opts: { config?: { abortSignal?: AbortSignal } }) {
              return {
                async *[Symbol.asyncIterator]() {
                  yield { text: 'Halo' };
                  await new Promise((_resolve, reject) => {
                    opts.config?.abortSignal?.addEventListener(
                      'abort',
                      () => reject(new DOMException('Idle timeout', 'AbortError')),
                      { once: true }
                    );
                  });
                },
              };
            },
          },
        }) as never,
    });

    const events = await collectEvents(
      stalledGemini.chatStream({
        config: { providerKeyId: 'kg_idle', provider: 'gemini', label: 'Gemini', apiKey: 'AIzaTestIdleSecret99', tierDeclared: 'free' },
        modelId: 'gemini-2.5-flash',
        systemPrompt: 'Sys',
        messages: [{ role: 'user', content: 'hi' }],
      })
    );
    assert.ok(events.some((e) => e.type === 'text_delta' && e.text === 'Halo'));
    const err = events.find((e) => e.type === 'error');
    assert.ok(err && err.type === 'error');
    assert.equal(err.code, 'PROVIDER_DOWN');
    assert.match(err.message, /idle/i);
  } finally {
    if (prevIdle === undefined) delete process.env.CARMEN_STREAM_IDLE_TIMEOUT_MS;
    else process.env.CARMEN_STREAM_IDLE_TIMEOUT_MS = prevIdle;
  }

  const secretHdrValue = 'custom_header_token_secret_xyz_9988';
  const customWithExtraHeader = new OpenAICompatibleAdapter('custom', async () => {
    return makeJsonResponse({ error: { message: `Leaked ${secretHdrValue}` } }, 500);
  });
  const testRes = await customWithExtraHeader.testConnection({
    providerKeyId: 'k_extra_hdr',
    provider: 'custom',
    label: 'Custom Gateway',
    apiKey: 'primary_key_1234',
    tierDeclared: 'unknown',
    baseUrl: 'https://api.example.test/v1',
    extraHeaders: { 'X-Gateway-Token': secretHdrValue },
  });
  assert.equal(testRes.ok, false);
  assert.equal(testRes.message.includes(secretHdrValue), false);
});

test('AnthropicAdapter groups consecutive tool_result turns into one user message and enforces role alternation', async () => {
  const { buildAnthropicMessages } = await import('./anthropic');

  const mapped = buildAnthropicMessages([
    { role: 'user', content: 'Periksa dua file.' },
    {
      role: 'assistant',
      content: 'Membaca kedua file.',
      toolCalls: [
        { id: 'toolu_1', name: 'read_file', arguments: { path: 'a.ts' } },
        { id: 'toolu_2', name: 'read_file', arguments: { path: 'b.ts' } },
      ],
    },
    { role: 'tool', toolCallId: 'toolu_1', toolName: 'read_file', content: 'alpha' },
    { role: 'tool', toolCallId: 'toolu_2', toolName: 'read_file', content: 'beta' },
    { role: 'user', content: 'Lanjutkan analisis.' },
  ]);

  assert.equal(mapped.length, 3, 'Consecutive tool results + trailing user turn must collapse into a single alternating user turn');
  assert.equal(mapped[0].role, 'user');
  assert.equal(mapped[1].role, 'assistant');
  assert.equal(mapped[2].role, 'user');
  assert.ok(Array.isArray(mapped[2].content));
  const userBlocks = mapped[2].content as Array<Record<string, unknown>>;
  assert.equal(userBlocks.length, 3);
  assert.equal(userBlocks[0].type, 'tool_result');
  assert.equal(userBlocks[0].tool_use_id, 'toolu_1');
  assert.equal(userBlocks[1].type, 'tool_result');
  assert.equal(userBlocks[1].tool_use_id, 'toolu_2');
  assert.equal(userBlocks[2].type, 'text');

  // Verify the live HTTP body sent by AnthropicAdapter.chatStream preserves this exact grouping
  let capturedBody: { messages?: Array<{ role: string; content: unknown }> } | null = null;
  const adapter = new AnthropicAdapter(async (_url, init) => {
    capturedBody = JSON.parse(String(init.body || '{}')) as { messages?: Array<{ role: string; content: unknown }> };
    return makeSseResponse([
      `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'OK' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ]);
  });

  const events = await collectEvents(
    adapter.chatStream({
      config: {
        providerKeyId: 'ka_group',
        provider: 'anthropic',
        label: 'Anthropic',
        apiKey: 'sk-ant-group-test',
        tierDeclared: 'paid',
      },
      modelId: 'claude-sonnet-4-5',
      systemPrompt: 'Sys',
      messages: [
        { role: 'user', content: 'Baca 2 file' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'tu_a', name: 'read_file', arguments: { path: 'a.ts' } },
            { id: 'tu_b', name: 'read_file', arguments: { path: 'b.ts' } },
          ],
        },
        { role: 'tool', toolCallId: 'tu_a', toolName: 'read_file', content: 'one' },
        { role: 'tool', toolCallId: 'tu_b', toolName: 'read_file', content: 'two' },
      ],
    })
  );
  assert.equal(events.some((e) => e.type === 'text_delta' && e.text === 'OK'), true);
  assert.ok(capturedBody && Array.isArray((capturedBody as { messages: Array<{ role: string; content: unknown }> }).messages));
  const sentMsgs = (capturedBody as { messages: Array<{ role: string; content: unknown }> }).messages;
  assert.equal(sentMsgs.length, 3);
  for (let idx = 1; idx < sentMsgs.length; idx += 1) {
    assert.notEqual(sentMsgs[idx].role, sentMsgs[idx - 1].role, 'Anthropic messages must strictly alternate roles');
  }
  assert.ok(Array.isArray(sentMsgs[2].content));
  assert.equal((sentMsgs[2].content as Array<unknown>).length, 2);
});

test('Provider stream reliability: abort mid-tool-call returns clean done, EOF flushes trailing SSE line, and null/empty pricing is never coerced to $0 free', async () => {
  // 1) Null or empty pricing fields must NOT coerce to 0 ($0/M) or free tier
  const openRouterNullPrice = new OpenAICompatibleAdapter('openrouter', async () =>
    makeJsonResponse({
      data: [
        {
          id: 'mystery/null-price-model',
          name: 'Null Price Model',
          pricing: { prompt: null as unknown as string, completion: '' },
        },
      ],
    })
  );
  const orModels = await openRouterNullPrice.listModels({
    providerKeyId: 'k_or_null',
    provider: 'openrouter',
    label: 'OpenRouter',
    apiKey: 'sk-or-test-1234',
    tierDeclared: 'unknown',
  });
  assert.equal(orModels.length, 1);
  assert.equal(orModels[0].promptPricePerMillion, null);
  assert.equal(orModels[0].completionPricePerMillion, null);
  assert.equal(orModels[0].tier, 'unknown', 'Null/empty pricing must not be classified as free');

  const coarenaNullPrice = new CoarenaAdapter(async () =>
    makeJsonResponse({
      data: [
        {
          id: 'coarena/null-price',
          name: 'Coarena Null Price',
          pricing: { prompt: null as unknown as string, completion: '   ' },
        },
      ],
    })
  );
  const caModels = await coarenaNullPrice.listModels({
    providerKeyId: 'k_ca_null',
    provider: 'coarena',
    label: 'Coarena',
    apiKey: 'sk-ca-test-1234',
    tierDeclared: 'unknown',
  });
  assert.equal(caModels.length, 1);
  assert.equal(caModels[0].promptPricePerMillion, null);
  assert.equal(caModels[0].completionPricePerMillion, null);
  assert.equal(caModels[0].tier, 'unknown');

  // 2) Trailing SSE line without final newline must be flushed at EOF (OpenAI-compatible + Anthropic)
  const trailingOai = new OpenAICompatibleAdapter('openai', async () =>
    makeSseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'NoTrailingNewline' } }] })}`,
    ])
  );
  const trailingOaiEvents = await collectEvents(
    trailingOai.chatStream({
      config: {
        providerKeyId: 'k_oai_eof',
        provider: 'openai',
        label: 'OpenAI',
        apiKey: 'sk-test-eof-1234',
        tierDeclared: 'paid',
      },
      modelId: 'gpt-4o-mini',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
  );
  assert.equal(
    trailingOaiEvents.some((e) => e.type === 'text_delta' && e.text === 'NoTrailingNewline'),
    true,
    'OpenAI-compatible adapter must flush trailing SSE line without \\n at EOF'
  );

  const trailingAnt = new AnthropicAdapter(async () =>
    makeSseResponse([
      `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'AntNoNewline' } })}`,
    ])
  );
  const trailingAntEvents = await collectEvents(
    trailingAnt.chatStream({
      config: {
        providerKeyId: 'k_ant_eof',
        provider: 'anthropic',
        label: 'Anthropic',
        apiKey: 'sk-ant-eof-1234',
        tierDeclared: 'paid',
      },
      modelId: 'claude-sonnet-4-5',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
  );
  assert.equal(
    trailingAntEvents.some((e) => e.type === 'text_delta' && e.text === 'AntNoNewline'),
    true,
    'Anthropic adapter must flush trailing SSE line without \\n at EOF'
  );

  // 3) Aborting mid-tool-call stream must yield { type: 'done' } without spurious JSON parse error
  const ac = new AbortController();
  const abortingOai = new OpenAICompatibleAdapter('openai', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, id: 'call_abort_1', function: { name: 'write_file', arguments: '{"path":"index.html","content":' } }],
                  },
                },
              ],
            })}\n\n`
          )
        );
        ac.abort();
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const abortedEvents = await collectEvents(
    abortingOai.chatStream({
      config: {
        providerKeyId: 'k_oai_abort',
        provider: 'openai',
        label: 'OpenAI',
        apiKey: 'sk-test-abort-1234',
        tierDeclared: 'paid',
      },
      modelId: 'gpt-4o-mini',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Write' }],
      tools: SAMPLE_TOOLS,
      signal: ac.signal,
    })
  );
  assert.equal(abortedEvents.some((e) => e.type === 'error'), false, 'Aborted partial tool call must not emit spurious JSON error');
  assert.deepEqual(abortedEvents[abortedEvents.length - 1], { type: 'done' });
});

test('OpenAI-compatible and Coarena send max_tokens/max_completion_tokens and emit TOOL_ARGS_TRUNCATED on length-truncated tool JSON', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  const oai = new OpenAICompatibleAdapter('openai', async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    capturedBodies.push(body);
    return makeSseResponse([
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'call_trunc_1', function: { name: 'write_file', arguments: '{"path":"index.html","content":"<h1>cut off' } }],
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'length' }],
      })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  });

  const eventsStd = await collectEvents(
    oai.chatStream({
      config: {
        providerKeyId: 'k_a12_oai',
        provider: 'openai',
        label: 'OpenAI',
        apiKey: 'sk-test-a12-1234',
        tierDeclared: 'paid',
      },
      modelId: 'gpt-4o-mini',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Write app' }],
      tools: SAMPLE_TOOLS,
    })
  );
  assert.equal(typeof capturedBodies[0].max_tokens, 'number');
  assert.ok((capturedBodies[0].max_tokens as number) >= 4096);
  const truncErr = eventsStd.find((e) => e.type === 'error');
  assert.ok(truncErr && truncErr.type === 'error');
  assert.equal(truncErr.code, 'TOOL_ARGS_TRUNCATED', 'Length-truncated tool JSON must emit TOOL_ARGS_TRUNCATED');

  // Reasoning models (o3-mini) must send max_completion_tokens instead of max_tokens
  await collectEvents(
    oai.chatStream({
      config: {
        providerKeyId: 'k_a12_o3',
        provider: 'openai',
        label: 'OpenAI',
        apiKey: 'sk-test-a12-1234',
        tierDeclared: 'paid',
      },
      modelId: 'o3-mini',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Think' }],
    })
  );
  assert.equal(typeof capturedBodies[1].max_completion_tokens, 'number');
  assert.equal(capturedBodies[1].max_tokens, undefined);

  // Coarena adapter must also send max_tokens and emit TOOL_ARGS_TRUNCATED
  let coarenaBody: Record<string, unknown> = {};
  const coarena = new CoarenaAdapter(async (_url, init) => {
    coarenaBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    return makeSseResponse([
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'ca_trunc_1', function: { name: 'write_file', arguments: '{"path":"app.js","content":"unterminated' } }],
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  });
  const caEvents = await collectEvents(
    coarena.chatStream({
      config: {
        providerKeyId: 'k_a12_ca',
        provider: 'coarena',
        label: 'Coarena',
        apiKey: 'ca-test-123456',
        tierDeclared: 'paid',
      },
      modelId: 'coarena-coder',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Write' }],
      tools: SAMPLE_TOOLS,
    })
  );
  assert.equal(typeof coarenaBody.max_tokens, 'number');
  assert.ok((coarenaBody.max_tokens as number) >= 4096);
  const caErr = caEvents.find((e) => e.type === 'error');
  assert.ok(caErr && caErr.type === 'error');
  assert.equal(caErr.code, 'TOOL_ARGS_TRUNCATED');
});

// ============================================================
// 9. LOCAL PROVIDERS (OLLAMA & LM STUDIO) + HEALTH MONITOR
// ============================================================
test('Local providers: Ollama & LM Studio registry, model discovery, streaming chat, and health monitor (mocked transport)', async () => {
  assert.equal(getProviderAdapter('ollama').id, 'ollama');
  assert.equal(getProviderAdapter('lmstudio').id, 'lmstudio');

  const localEnv: NodeJS.ProcessEnv = {
    CARMEN_LOCAL_PROVIDER_ALLOWLIST: 'localhost:11434,localhost:1234',
  };
  const loopbackLookup = async () => [{ address: '127.0.0.1', family: 4 }];

  const ollama = new OllamaAdapter({
    env: localEnv,
    lookupFn: loopbackLookup,
    transportFn: async (ctx) => {
      assert.equal(ctx.pinnedAddress, '127.0.0.1');
      if (ctx.url.endsWith('/api/tags')) {
        return makeJsonResponse({
          models: [
            { name: 'qwen2.5-coder:7b', details: { parameter_size: '7B' } },
            { name: 'llava:latest', details: { parameter_size: '7B' } },
          ],
        });
      }
      if (ctx.url.endsWith('/v1/chat/completions')) {
        return makeSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Halo dari Ollama' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4 } })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      }
      return makeJsonResponse({}, 404);
    },
  });

  const ollamaCfg: ProviderAdapterConfig = {
    providerKeyId: 'k_ollama_1',
    provider: 'ollama',
    label: 'Ollama Local',
    apiKey: 'ollama-local',
    tierDeclared: 'free',
    baseUrl: 'http://localhost:11434',
  };

  const ollamaConn = await ollama.testConnection(ollamaCfg);
  assert.equal(ollamaConn.ok, true);
  assert.match(ollamaConn.message, /2 model/i);

  const ollamaModels = await ollama.listModels(ollamaCfg);
  assert.equal(ollamaModels.length, 2);
  assert.equal(ollamaModels[0].id, 'qwen2.5-coder:7b');
  assert.equal(ollamaModels[0].provider, 'ollama');
  assert.equal(ollamaModels[0].tier, 'free');
  assert.equal(ollamaModels[1].vision, 'yes', 'llava model should infer vision=yes');

  const ollamaEvents = await collectEvents(
    ollama.chatStream({
      config: ollamaCfg,
      modelId: 'qwen2.5-coder:7b',
      systemPrompt: 'Kamu asisten.',
      messages: [{ role: 'user', content: 'Halo' }],
    })
  );
  assert.deepEqual(
    ollamaEvents.filter((e) => e.type === 'text_delta').map((e) => e.text),
    ['Halo dari Ollama']
  );
  assert.equal(ollamaEvents.some((e) => e.type === 'done'), true);

  const lmStudio = new LMStudioAdapter({
    env: localEnv,
    lookupFn: loopbackLookup,
    transportFn: async (ctx) => {
      assert.equal(ctx.pinnedAddress, '127.0.0.1');
      if (ctx.url.endsWith('/v1/models')) {
        return makeJsonResponse({
          data: [{ id: 'meta-llama-3.1-8b-instruct' }, { id: 'qwen2.5-vl-7b-instruct' }],
        });
      }
      if (ctx.url.endsWith('/v1/chat/completions')) {
        return makeSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello from LM Studio' } }] })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      }
      return makeJsonResponse({}, 404);
    },
  });

  const lmCfg: ProviderAdapterConfig = {
    providerKeyId: 'k_lm_1',
    provider: 'lmstudio',
    label: 'LM Studio Local',
    apiKey: 'lmstudio-local',
    tierDeclared: 'free',
    baseUrl: 'http://localhost:1234',
  };

  const lmModels = await lmStudio.listModels(lmCfg);
  assert.equal(lmModels.length, 2);
  assert.equal(lmModels[0].id, 'meta-llama-3.1-8b-instruct');
  assert.equal(lmModels[0].provider, 'lmstudio');
  assert.equal(lmModels[1].vision, 'yes');

  const lmEvents = await collectEvents(
    lmStudio.chatStream({
      config: lmCfg,
      modelId: 'meta-llama-3.1-8b-instruct',
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hi' }],
    })
  );
  assert.deepEqual(
    lmEvents.filter((e) => e.type === 'text_delta').map((e) => e.text),
    ['Hello from LM Studio']
  );

  // Health monitor: healthy vs unhealthy (connection down)
  const monitor = new LocalProviderHealthMonitor({
    lookupFn: loopbackLookup,
    transportFn: async (ctx) => {
      if (ctx.url.includes(':11434')) {
        return makeJsonResponse({ models: [{ name: 'llama3.2:latest' }] });
      }
      throw new Error('ECONNREFUSED');
    },
  });

  const healthy = await monitor.checkHealth('ollama', 'http://localhost:11434', { env: localEnv });
  assert.equal(healthy.status, 'healthy');
  assert.deepEqual(healthy.availableModels, ['llama3.2:latest']);
  assert.equal(typeof healthy.responseTimeMs, 'number');

  const unhealthy = await monitor.checkHealth('lmstudio', 'http://localhost:1234', { env: localEnv });
  assert.equal(unhealthy.status, 'unhealthy');
  assert.match(unhealthy.error || '', /ECONNREFUSED/i);
  assert.equal(monitor.getAllStatuses().length, 2);
});


test('Types normalization, sharedQuota PG lock/release, Anthropic JSON/message_stop/max_tokens, Gemini image/SAFETY, OpenAI/Coarena JSON/[DONE]/chunked-name, and LocalProvider caps/abort', async () => {
  const { parseRetryAfterMs, normalizeProviderError } = await import('./types');
  const { checkAndReserveSharedKeyQuota, releaseSharedKeyQuotaReservation } = await import('./sharedQuota');
  const { buildGeminiContents } = await import('./gemini');

  // 1) parseRetryAfterMs whitespace guard & normalizeProviderError >240-char keyword classification
  assert.equal(parseRetryAfterMs({ 'retry-after-ms': '   ', 'retry-after': '   ' }), null);
  assert.equal(parseRetryAfterMs({ 'retry-after': ' 2 ' }), 2000);
  const longQuotaErr = normalizeProviderError(400, `${'A'.repeat(260)} insufficient_quota`);
  assert.equal(longQuotaErr.code, 'QUOTA_EXCEEDED');

  // 2) sharedQuota: PostgreSQL dialect acquires pg_advisory_xact_lock & releaseSharedKeyQuotaReservation decrements transactionally clamped at 0
  let mockReqCount = 1;
  const seenSql: string[] = [];
  const sqliteMockDb = {
    async transaction<T>(
      fn: (tx: {
        dialect: 'postgres';
        get: <R = Record<string, unknown>>(sql: string, ...params: unknown[]) => Promise<R | undefined>;
        all: <R = Record<string, unknown>>(sql: string, ...params: unknown[]) => Promise<R[]>;
        run: (sql: string, ...params: unknown[]) => Promise<{ changes: number }>;
        exec: (sql: string) => Promise<void>;
      }) => Promise<T>
    ): Promise<T> {
      return await fn({
        dialect: 'postgres',
        async get(sql) {
          seenSql.push(sql);
          if (sql.includes('SUM(request_count)')) {
            return { total_requests: mockReqCount, total_tokens: 0, total_cost_usd: 0 } as never;
          }
          return { request_count: mockReqCount, tokens_used: 0, estimated_cost_usd: 0 } as never;
        },
        async all() {
          return [];
        },
        async run(sql) {
          seenSql.push(sql);
          if (sql.includes('request_count = request_count + 1')) {
            mockReqCount += 1;
          } else if (sql.includes('request_count > 0 THEN request_count - 1 ELSE 0')) {
            mockReqCount = mockReqCount > 0 ? mockReqCount - 1 : 0;
          }
          return { changes: 1 };
        },
        async exec() {},
      });
    },
    async run(sql: string) {
      seenSql.push(sql);
      return { changes: 1 };
    },
  };

  const reserved = await checkAndReserveSharedKeyQuota(
    'usr_sq_pg',
    { CARMEN_SHARED_KEY_MAX_REQUESTS_PER_DAY: '10', CARMEN_SHARED_KEY_GLOBAL_MAX_REQUESTS_PER_DAY: '20' },
    new Date('2026-12-06T00:00:00Z'),
    sqliteMockDb
  );
  assert.equal(reserved.ok, true);
  assert.equal(mockReqCount, 2);
  assert.equal(seenSql.some((s) => s.includes('pg_advisory_xact_lock')), true);

  await releaseSharedKeyQuotaReservation('usr_sq_pg', new Date('2026-12-06T00:00:00Z'), sqliteMockDb, {});
  assert.equal(mockReqCount, 1);
  await releaseSharedKeyQuotaReservation('usr_sq_pg', new Date('2026-12-06T00:00:00Z'), sqliteMockDb, {});
  assert.equal(mockReqCount, 0);
  await releaseSharedKeyQuotaReservation('usr_sq_pg', new Date('2026-12-06T00:00:00Z'), sqliteMockDb, {});
  assert.equal(mockReqCount, 0);

  // 3) Anthropic: max_tokens regex avoids version digits & requested max, HTTP 200 JSON fallback, message_stop exit, and testConnection cancel
  const anthropicPayloads: Array<Record<string, unknown>> = [];
  let anthropicAttempt = 0;
  let testConnCancelled = false;
  let messageStopCancelled = false;
  const anthropicCfg: ProviderAdapterConfig = {
    providerKeyId: 'k_ant',
    provider: 'anthropic',
    label: 'Anthropic',
    apiKey: 'sk-ant-test-key',
    tierDeclared: 'paid',
  };
  const anthropicRetry = new AnthropicAdapter(async (_url, init) => {
    if (_url.includes('/v1/models')) {
      const okStream = new ReadableStream<Uint8Array>({
        cancel() {
          testConnCancelled = true;
        },
      });
      return new Response(okStream, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    anthropicAttempt += 1;
    anthropicPayloads.push(JSON.parse(String(init.body || '{}')) as Record<string, unknown>);
    if (anthropicAttempt === 1) {
      return makeJsonResponse(
        {
          error: {
            type: 'invalid_request_error',
            message: 'max_tokens: 16384 > 8192, which is the maximum number of output tokens for claude-3-5-sonnet-20241022',
          },
        },
        400
      );
    }
    if (anthropicAttempt === 2) {
      return makeJsonResponse({
        id: 'msg_json_1',
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'text', text: 'JSON hello' },
          { type: 'tool_use', id: 'toolu_json_1', name: 'write_file', input: { path: 'a.txt', content: 'hi' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 12, output_tokens: 8 },
      });
    }
    const encoder = new TextEncoder();
    const openStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'SSE OK' } })}\n\n` +
              `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`
          )
        );
      },
      cancel() {
        messageStopCancelled = true;
      },
    });
    return new Response(openStream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });

  const connRes = await anthropicRetry.testConnection(anthropicCfg);
  assert.equal(connRes.ok, true);
  assert.equal(testConnCancelled, true);

  const antJsonEvents = await collectEvents(
    anthropicRetry.chatStream({
      config: anthropicCfg,
      modelId: 'claude-3-5-sonnet-20241022',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: SAMPLE_TOOLS,
    })
  );
  assert.equal(anthropicPayloads[1]?.max_tokens, 8192);
  assert.ok(antJsonEvents.some((e) => e.type === 'text_delta' && e.text === 'JSON hello'));
  assert.ok(antJsonEvents.some((e) => e.type === 'tool_call' && e.name === 'write_file'));
  assert.equal(antJsonEvents[antJsonEvents.length - 1]?.type, 'done');

  const antStopEvents = await collectEvents(
    anthropicRetry.chatStream({
      config: anthropicCfg,
      modelId: 'claude-3-5-sonnet-20241022',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi2' }],
    })
  );
  assert.equal(messageStopCancelled, true);
  assert.ok(antStopEvents.some((e) => e.type === 'text_delta' && e.text === 'SSE OK'));
  assert.equal(antStopEvents[antStopEvents.length - 1]?.type, 'done');

  // 4) Gemini: image-only turn omits empty text part, and SAFETY without output yields error instead of done
  const gemContents = buildGeminiContents([
    { role: 'user', content: '', imageBase64: 'YWJj', imageMimeType: 'image/png' },
  ]);
  assert.deepEqual(gemContents, [
    { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'YWJj' } }] },
  ]);

  const geminiAdapter = new GeminiAdapter({
    clientFactory: () =>
      ({
        models: {
          generateContentStream: async () =>
            (async function* () {
              yield { candidates: [{ finishReason: 'SAFETY' }] };
            })(),
        },
      }) as never,
  });
  const gemSafetyEvents = await collectEvents(
    geminiAdapter.chatStream({
      config: {
        providerKeyId: 'k_gem',
        provider: 'gemini',
        label: 'Gemini',
        apiKey: 'AIzaTestKey123456',
        tierDeclared: 'paid',
      },
      modelId: 'gemini-2.5-flash',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hello' }],
    })
  );
  assert.equal(gemSafetyEvents[0]?.type, 'error');
  if (gemSafetyEvents[0]?.type === 'error') {
    assert.equal(gemSafetyEvents[0].code, 'UNKNOWN');
  }
  assert.equal(gemSafetyEvents.some((e) => e.type === 'done'), false);

  // 5) OpenAICompatible & Coarena: HTTP 200 JSON fallback, [DONE] immediate exit, chunked & repeated tool names
  for (const kind of ['openai', 'coarena'] as const) {
    let mode: 'json' | 'sse' = 'json';
    let sseCancelled = false;
    const mockFetch = async () => {
      if (mode === 'json') {
        return makeJsonResponse({
          choices: [
            {
              message: {
                content: 'Non-stream text',
                tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"p","content":"c"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 7 },
        });
      }
      const encoder = new TextEncoder();
      const stalledAfterDone = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        { index: 0, id: 'c0', function: { name: 'write_', arguments: '{"path":"a.ts",' } },
                        { index: 0, function: { name: 'file', arguments: '"content":"1"}' } },
                        { index: 1, id: 'c1', function: { name: 'write_file', arguments: '{"path":"b.ts",' } },
                        { index: 1, function: { name: 'write_file', arguments: '"content":"2"}' } },
                      ],
                    },
                  },
                ],
              })}\n\n` + 'data: [DONE]\n\n'
            )
          );
        },
        cancel() {
          sseCancelled = true;
        },
      });
      return new Response(stalledAfterDone, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const adapter =
      kind === 'openai' ? new OpenAICompatibleAdapter('openai', mockFetch) : new CoarenaAdapter(mockFetch);
    const cfg: ProviderAdapterConfig = {
      providerKeyId: `k_${kind}`,
      provider: kind,
      label: kind,
      apiKey: 'sk-test-key',
      tierDeclared: 'paid',
    };

    const jsonEvs = await collectEvents(
      adapter.chatStream({ config: cfg, modelId: 'gpt-4o-mini', systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] })
    );
    assert.ok(jsonEvs.some((e) => e.type === 'text_delta' && e.text === 'Non-stream text'));
    assert.ok(jsonEvs.some((e) => e.type === 'tool_call' && e.name === 'write_file'));
    assert.equal(jsonEvs[jsonEvs.length - 1]?.type, 'done');

    mode = 'sse';
    const sseEvs = await collectEvents(
      adapter.chatStream({ config: cfg, modelId: 'gpt-4o-mini', systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] })
    );
    assert.equal(sseCancelled, true);
    const toolEvs = sseEvs.filter((e) => e.type === 'tool_call');
    assert.equal(toolEvs.length, 2);
    if (toolEvs[0]?.type === 'tool_call' && toolEvs[1]?.type === 'tool_call') {
      assert.equal(toolEvs[0].name, 'write_file');
      assert.equal(toolEvs[1].name, 'write_file');
    }
    assert.equal(sseEvs[sseEvs.length - 1]?.type, 'done');
  }

  // 6) LocalProviders (Ollama & LM Studio): supportsTools:'no', supportsVision:'no', and abort yields done
  const localTestEnv: NodeJS.ProcessEnv = {
    CARMEN_LOCAL_PROVIDER_ALLOWLIST: 'localhost:11434,localhost:1234',
  };
  const loopbackLookup = async () => [{ address: '127.0.0.1', family: 4 }];
  const capturedBodies: Array<Record<string, unknown>> = [];
  const abortCtrl = new AbortController();

  const ollamaMock = new OllamaAdapter({
    env: localTestEnv,
    lookupFn: loopbackLookup,
    transportFn: async (ctx) => {
      capturedBodies.push(JSON.parse(ctx.body ? ctx.body.toString('utf8') : '{}') as Record<string, unknown>);
      const encoder = new TextEncoder();
      const slowStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`${JSON.stringify({ message: { content: 'hi' }, done: false })}\n`));
          abortCtrl.abort();
        },
      });
      return new Response(slowStream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
    },
  });

  const ollamaAbortEvents = await collectEvents(
    ollamaMock.chatStream({
      config: {
        providerKeyId: 'k_oll',
        provider: 'ollama',
        label: 'Ollama',
        apiKey: '',
        tierDeclared: 'free',
        baseUrl: 'http://localhost:11434',
        supportsTools: 'no',
        supportsVision: 'no',
      },
      modelId: 'llama3.2',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'look', imageBase64: 'YWJj', imageMimeType: 'image/png' }],
      tools: SAMPLE_TOOLS,
      signal: abortCtrl.signal,
    })
  );
  assert.equal(capturedBodies[0]?.tools, undefined);
  const firstUserMsg = (capturedBodies[0]?.messages as Array<Record<string, unknown>>)?.[1];
  assert.equal(firstUserMsg?.images, undefined);
  assert.equal(ollamaAbortEvents[ollamaAbortEvents.length - 1]?.type, 'done');

  const lmBodies: Array<Record<string, unknown>> = [];
  const lmMock = new LMStudioAdapter({
    env: localTestEnv,
    lookupFn: loopbackLookup,
    transportFn: async (ctx) => {
      lmBodies.push(JSON.parse(ctx.body ? ctx.body.toString('utf8') : '{}') as Record<string, unknown>);
      return makeSseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`,
        'data: [DONE]\n\n',
      ]);
    },
  });
  await collectEvents(
    lmMock.chatStream({
      config: {
        providerKeyId: 'k_lms',
        provider: 'lmstudio',
        label: 'LMStudio',
        apiKey: '',
        tierDeclared: 'free',
        baseUrl: 'http://localhost:1234',
        supportsTools: 'no',
        supportsVision: 'no',
      },
      modelId: 'local-model',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'look', imageBase64: 'YWJj', imageMimeType: 'image/png' }],
      tools: SAMPLE_TOOLS,
    })
  );
  assert.equal(lmBodies[0]?.tools, undefined);
  const lmUserMsg = (lmBodies[0]?.messages as Array<Record<string, unknown>>)?.[1];
  assert.equal(typeof lmUserMsg?.content, 'string');
});

test('OpenAI-compatible presets (DeepSeek, Mistral AI, xAI) run on custom adapter with verified base URLs, models, streaming, and Coarena key URL preserved', async () => {
  const { CUSTOM_PROVIDER_PRESETS, buildCustomPresetAdapterConfig } = await import('../../shared/customProviderPresets');
  const { PROVIDER_CATALOG_META } = await import('../../src/i18n');

  const coarenaMeta = PROVIDER_CATALOG_META.find((p) => p.id === 'coarena');
  assert.ok(coarenaMeta);
  assert.equal(coarenaMeta.keyUrl, 'https://coarena.ai/account/api/keys');
  assert.ok(PROVIDER_CATALOG_META.some((p) => p.id === 'ollama'));

  const expectedPresets = [
    { id: 'deepseek' as const, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
    { id: 'mistral' as const, baseUrl: 'https://api.mistral.ai/v1', model: 'mistral-large-4-0' },
    { id: 'xai' as const, baseUrl: 'https://api.x.ai/v1', model: 'grok-4.7' },
  ];

  for (const exp of expectedPresets) {
    const preset = CUSTOM_PROVIDER_PRESETS.find((p) => p.id === exp.id);
    assert.ok(preset, `Preset ${exp.id} must exist`);
    assert.equal(preset.baseUrl, exp.baseUrl);
    assert.ok(preset.models.includes(exp.model), `Preset ${exp.id} must include ${exp.model}`);

    const cfg = buildCustomPresetAdapterConfig(exp.id, `sk_${exp.id}_mock_123456`, {
      providerKeyId: `k_${exp.id}`,
    });
    assert.equal(cfg.provider, 'custom');
    assert.equal(cfg.baseUrl, exp.baseUrl);

    const visited: string[] = [];
    const adapter = new OpenAICompatibleAdapter('custom', async (url, init) => {
      visited.push(url);
      const headers = (init.headers || {}) as Record<string, string>;
      assert.equal(headers.Authorization, `Bearer sk_${exp.id}_mock_123456`);
      if (url === `${exp.baseUrl}/models`) {
        return makeJsonResponse({
          object: 'list',
          data: [{ id: exp.model, object: 'model' }],
        });
      }
      if (url === `${exp.baseUrl}/chat/completions`) {
        return makeSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: `Hello from ${exp.id}` } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 6 } })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      }
      return makeJsonResponse({ error: { message: 'Not Found' } }, 404);
    });

    const conn = await adapter.testConnection(cfg);
    assert.equal(conn.ok, true);

    const listed = await adapter.listModels(cfg);
    assert.ok(listed.some((m) => m.id === exp.model));

    const events = await collectEvents(
      adapter.chatStream({
        config: cfg,
        modelId: exp.model,
        systemPrompt: 'You are a helpful assistant.',
        messages: [{ role: 'user', content: 'Hi' }],
      })
    );
    const combinedText = events
      .filter((e): e is Extract<StreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    assert.equal(combinedText, `Hello from ${exp.id}`);
    assert.ok(visited.includes(`${exp.baseUrl}/models`));
    assert.ok(visited.includes(`${exp.baseUrl}/chat/completions`));
  }
});

test('maxTokens helper and OpenAI-compatible/Coarena single retry fallback to 8192 on 400/402/422', async () => {
  // 1) Pure helper checks
  assert.equal(resolveMaxOutputTokens('unknown'), 32_768);
  assert.equal(resolveMaxOutputTokens(null), 32_768);
  assert.equal(resolveMaxOutputTokens(undefined), 32_768);
  assert.equal(resolveMaxOutputTokens(0), 32_768);
  assert.equal(resolveMaxOutputTokens(512), 1_024);
  assert.equal(resolveMaxOutputTokens(16_384), 16_384);
  assert.equal(resolveMaxOutputTokens(64_000), 32_768);

  assert.equal(isMaxTokensOrCreditRejection(400, 'max_tokens exceeds model limit'), true);
  assert.equal(isMaxTokensOrCreditRejection(400, 'max_completion_tokens is too large'), true);
  assert.equal(isMaxTokensOrCreditRejection(402, 'Payment Required'), true);
  assert.equal(isMaxTokensOrCreditRejection(422, 'Output token limit exceeded; reduce max_output_tokens'), true);
  assert.equal(isMaxTokensOrCreditRejection(400, 'Insufficient credits for requested tokens'), true);
  assert.equal(isMaxTokensOrCreditRejection(400, 'tools are not supported by this model'), false);
  assert.equal(isMaxTokensOrCreditRejection(422, 'model not found'), false);
  assert.equal(isMaxTokensOrCreditRejection(400, 'prompt is too long'), false);
  assert.equal(isMaxTokensOrCreditRejection(500, 'max_tokens error'), false);

  assert.equal(
    getFallbackMaxOutputTokens({
      status: 402,
      bodyText: 'Need more credits',
      currentMaxTokens: 32_768,
      alreadyRetried: false,
    }),
    8_192
  );
  assert.equal(
    getFallbackMaxOutputTokens({
      status: 402,
      bodyText: 'Need more credits',
      currentMaxTokens: 32_768,
      alreadyRetried: true,
    }),
    null
  );
  assert.equal(
    getFallbackMaxOutputTokens({
      status: 400,
      bodyText: 'max_tokens too high',
      currentMaxTokens: 8_192,
      alreadyRetried: false,
    }),
    null
  );

  // 2) OpenAICompatibleAdapter: unknown metadata defaults to 32768, catalog values stay clamped
  const oaiSent: Array<Record<string, unknown>> = [];
  const oai = new OpenAICompatibleAdapter('openai', async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    oaiSent.push(body);
    return makeSseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  });
  await collectEvents(
    oai.chatStream({
      config: { providerKeyId: 'k_mt_u', provider: 'openai', label: 'OpenAI', apiKey: 'sk-test-mt-1234', tierDeclared: 'paid' },
      modelId: 'unknown-openai-model',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'hi' }],
    })
  );
  await collectEvents(
    oai.chatStream({
      config: { providerKeyId: 'k_mt_16k', provider: 'openai', label: 'OpenAI', apiKey: 'sk-test-mt-1234', tierDeclared: 'paid' },
      modelId: 'gpt-4o-mini',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'hi' }],
    })
  );
  assert.equal(oaiSent[0]?.max_tokens, 32_768, 'Unknown model metadata must default to 32768');
  assert.equal(oaiSent[1]?.max_tokens, 16_384, 'Catalog maxOutput 16384 must be preserved');

  // OpenRouter catalog model with maxOutput 64000 must clamp to 32768
  const orSent: Array<Record<string, unknown>> = [];
  const openrouter = new OpenAICompatibleAdapter('openrouter', async (_url, init) => {
    orSent.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
    if (orSent.length === 1) {
      return makeJsonResponse(
        { error: { message: 'This request requires more credits, or fewer max_tokens.' } },
        402
      );
    }
    return makeSseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'retried-ok' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  });
  const orEvents = await collectEvents(
    openrouter.chatStream({
      config: { providerKeyId: 'k_mt_or', provider: 'openrouter', label: 'OpenRouter', apiKey: 'sk-or-mt-1234', tierDeclared: 'paid' },
      modelId: 'anthropic/claude-sonnet-4.5',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'hi' }],
    })
  );
  assert.deepEqual(orSent.map((b) => b.max_tokens), [32_768, 8_192]);
  assert.ok(orEvents.some((e) => e.type === 'text_delta' && e.text === 'retried-ok'));

  // 3) OpenAI reasoning model (o3-mini) retries ONCE updating max_completion_tokens (never max_tokens)
  const o3Sent: Array<Record<string, unknown>> = [];
  const o3Adapter = new OpenAICompatibleAdapter('openai', async (_url, init) => {
    o3Sent.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
    if (o3Sent.length === 1) {
      return makeJsonResponse({ error: { message: 'max_completion_tokens exceeds limit' } }, 400);
    }
    return makeSseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'o3-ok' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  });
  const o3Events = await collectEvents(
    o3Adapter.chatStream({
      config: { providerKeyId: 'k_mt_o3', provider: 'openai', label: 'OpenAI', apiKey: 'sk-test-o3-1234', tierDeclared: 'paid' },
      modelId: 'o3-mini',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'think' }],
    })
  );
  assert.deepEqual(o3Sent.map((b) => b.max_completion_tokens), [32_768, 8_192]);
  assert.ok(o3Sent.every((b) => b.max_tokens === undefined));
  assert.ok(o3Events.some((e) => e.type === 'text_delta' && e.text === 'o3-ok'));

  // 4) Second rejection after retry to 8192 must NOT retry a third time
  const doubleFailSent: number[] = [];
  const doubleFailAdapter = new OpenAICompatibleAdapter('openai', async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}')) as { max_tokens: number };
    doubleFailSent.push(body.max_tokens);
    return makeJsonResponse({ error: { message: 'max_tokens still too high' } }, 422);
  });
  const doubleFailEvents = await collectEvents(
    doubleFailAdapter.chatStream({
      config: { providerKeyId: 'k_mt_df', provider: 'openai', label: 'OpenAI', apiKey: 'sk-test-df-1234', tierDeclared: 'paid' },
      modelId: 'unknown-df-model',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'hi' }],
    })
  );
  assert.deepEqual(doubleFailSent, [32_768, 8_192]);
  const dfErr = doubleFailEvents.find((e) => e.type === 'error');
  assert.ok(dfErr && dfErr.type === 'error');
  assert.match(dfErr.message, /max_tokens still too high/i);

  // 5) Groq model with maxOutput <= 8192 must NOT retry on 402
  const groqSent: number[] = [];
  const groq = new OpenAICompatibleAdapter('groq', async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}')) as { max_tokens: number };
    groqSent.push(body.max_tokens);
    return makeJsonResponse({ error: { message: 'More credits required' } }, 402);
  });
  const groqEvents = await collectEvents(
    groq.chatStream({
      config: { providerKeyId: 'k_mt_gq', provider: 'groq', label: 'Groq', apiKey: 'gsk-test-1234', tierDeclared: 'free' },
      modelId: 'llama-3.1-8b-instant',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'hi' }],
    })
  );
  assert.deepEqual(groqSent, [8_192]);
  const groqErr = groqEvents.find((e) => e.type === 'error');
  assert.ok(groqErr && groqErr.type === 'error' && groqErr.code === 'QUOTA_EXCEEDED');

  // 6) Unrelated HTTP 400 must NOT retry and must preserve the original error detail (no double-read empty body)
  let unrelatedCalls = 0;
  const unrelatedAdapter = new OpenAICompatibleAdapter('openai', async () => {
    unrelatedCalls += 1;
    return makeJsonResponse({ error: { message: 'tools are not supported by this model' } }, 400);
  });
  const unrelatedEvents = await collectEvents(
    unrelatedAdapter.chatStream({
      config: { providerKeyId: 'k_mt_un', provider: 'openai', label: 'OpenAI', apiKey: 'sk-test-un-1234', tierDeclared: 'paid' },
      modelId: 'unknown-un-model',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'hi' }],
    })
  );
  assert.equal(unrelatedCalls, 1);
  const unrelatedErr = unrelatedEvents.find((e) => e.type === 'error');
  assert.ok(unrelatedErr && unrelatedErr.type === 'error');
  assert.match(unrelatedErr.message, /tools are not supported by this model/i);

  // 7) CoarenaAdapter: unknown defaults to 32768, retries ONCE on 422 max_tokens/credit, no retry on unrelated 400
  const caSent: number[] = [];
  const coarena = new CoarenaAdapter(async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}')) as { max_tokens: number };
    caSent.push(body.max_tokens);
    if (caSent.length === 1) {
      return makeJsonResponse({ error: { message: 'max_tokens exceeds available credits' } }, 422);
    }
    return makeSseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'coarena-retried' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  });
  const caEvents = await collectEvents(
    coarena.chatStream({
      config: { providerKeyId: 'k_mt_ca', provider: 'coarena', label: 'Coarena', apiKey: 'coa-test-123456', tierDeclared: 'paid' },
      modelId: 'unknown-coarena-model',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'hi' }],
    })
  );
  assert.deepEqual(caSent, [32_768, 8_192]);
  assert.ok(caEvents.some((e) => e.type === 'text_delta' && e.text === 'coarena-retried'));

  let caUnrelatedCalls = 0;
  const coarenaUnrelated = new CoarenaAdapter(async () => {
    caUnrelatedCalls += 1;
    return makeJsonResponse({ error: { message: 'tools are not supported on this endpoint' } }, 400);
  });
  const caUnrelatedEvents = await collectEvents(
    coarenaUnrelated.chatStream({
      config: { providerKeyId: 'k_mt_cau', provider: 'coarena', label: 'Coarena', apiKey: 'coa-test-123456', tierDeclared: 'paid' },
      modelId: 'unknown-coarena-un',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'hi' }],
    })
  );
  assert.equal(caUnrelatedCalls, 1);
  const caUnrelatedErr = caUnrelatedEvents.find((e) => e.type === 'error');
  assert.ok(caUnrelatedErr && caUnrelatedErr.type === 'error');
  assert.match(caUnrelatedErr.message, /tools are not supported on this endpoint/i);
});


