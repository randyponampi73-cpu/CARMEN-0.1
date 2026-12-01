import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { resolveProviderAgentPolicy } from '../agent/orchestrator';
import {
  LocalProviderHealthMonitor,
  OllamaAdapter,
  extractOllamaContextLength,
} from './localProviders';
import { sanitizeOllamaModelOptions, type ProviderAdapterConfig, type StreamEvent } from './types';

async function collectStream(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

let mockOllamaServer: http.Server;
let mockPort = 0;
let mockBaseUrl = '';
let lastChatPayload: Record<string, unknown> | null = null;
let lastEmbedPayload: Record<string, unknown> | null = null;
let slowChunkDelayMs = 0;

test.before(async () => {
  mockOllamaServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const urlPath = req.url || '/';

    if (req.method === 'GET' && urlPath === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            {
              name: 'qwen2.5-coder:32b',
              details: { parameter_size: '32.8B', family: 'qwen2', quantization_level: 'Q4_K_M' },
            },
            {
              name: 'deepseek-r1:14b',
              details: { parameter_size: '14.8B', family: 'qwen2', quantization_level: 'Q4_K_M' },
            },
            {
              name: 'qwen2.5-vl:7b',
              details: { parameter_size: '7.6B', family: 'qwen25vl', quantization_level: 'Q4_K_M' },
            },
          ],
        })
      );
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/show') {
      const parsed = rawBody ? (JSON.parse(rawBody) as { model?: string }) : {};
      if (parsed.model === 'qwen2.5-coder:32b') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            details: { parameter_size: '32.8B', family: 'qwen2', quantization_level: 'Q4_K_M' },
            model_info: { 'qwen2.context_length': 131072 },
            capabilities: ['completion', 'tools'],
            parameters: 'num_ctx 32768\ntemperature 0.7',
          })
        );
        return;
      }
      if (parsed.model === 'deepseek-r1:14b') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            details: { parameter_size: '14.8B', family: 'qwen2', quantization_level: 'Q4_K_M' },
            model_info: { 'qwen2.context_length': 65536 },
            capabilities: ['completion', 'thinking', 'tools'],
          })
        );
        return;
      }
      if (parsed.model === 'qwen2.5-vl:7b') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            details: { parameter_size: '7.6B', family: 'qwen25vl', quantization_level: 'Q4_K_M' },
            model_info: { 'qwen25vl.context_length': 32768 },
            capabilities: ['completion', 'vision'],
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `model '${parsed.model}' not found` }));
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/embed') {
      lastEmbedPayload = JSON.parse(rawBody) as Record<string, unknown>;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: lastEmbedPayload.model,
          embeddings: [[0.12, -0.34, 0.56]],
        })
      );
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chat') {
      const payload = JSON.parse(rawBody) as Record<string, unknown>;
      lastChatPayload = payload;
      const model = String(payload.model || '');

      if (model === 'missing-model:latest') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "model 'missing-model:latest' not found" }));
        return;
      }
      if (model === 'error-500:latest') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal runner crashed' }));
        return;
      }

      if (payload.stream === false) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model,
            message: {
              role: 'assistant',
              content:
                payload.format === 'json'
                  ? JSON.stringify({ status: 'ok', unlimited: true })
                  : 'Non-streaming reply from mock Ollama.',
              thinking: payload.think === true ? 'Reasoning step 1 -> step 2.' : undefined,
            },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 140,
            eval_count: 35,
          })
        );
        return;
      }

      // Streaming NDJSON response
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

      if (model === 'abort-test:latest') {
        res.write(`${JSON.stringify({ message: { role: 'assistant', content: 'Part 1 ' }, done: false })}\n`);
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.write(`${JSON.stringify({ message: { role: 'assistant', content: 'Part 2' }, done: true })}\n`);
            res.end();
          }
        }, 5000);
        req.on('close', () => clearTimeout(timer));
        return;
      }

      if (Array.isArray(payload.tools) && payload.tools.length > 0 && model === 'qwen2.5-coder:32b') {
        res.write(
          `${JSON.stringify({
            message: {
              role: 'assistant',
              content: 'Checking project files.',
              tool_calls: [{ function: { name: 'read_file', arguments: { path: 'package.json' } } }],
            },
            done: false,
          })}\n`
        );
        res.write(
          `${JSON.stringify({
            message: { role: 'assistant', content: '' },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 250,
            eval_count: 40,
          })}\n`
        );
        res.end();
        return;
      }

      const frames: string[] = [];
      if (payload.think === true) {
        frames.push(`${JSON.stringify({ message: { role: 'assistant', thinking: 'Analyzing architecture... ' }, done: false })}\n`);
      }
      // Deliberately split JSON frame across TCP chunks and include multi-byte UTF-8 characters
      const chunk1 = `${JSON.stringify({ message: { role: 'assistant', content: 'Halo 🚀 ' }, done: false })}\n`;
      const chunk2 = `${JSON.stringify({ message: { role: 'assistant', content: 'Ollama lokal tanpa batas!' }, done: false })}\n`;
      const chunk3 = `${JSON.stringify({
        message: { role: 'assistant', content: '' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 512,
        eval_count: 128,
      })}\n`;

      const rawCombined = [...frames, chunk1, chunk2, chunk3].join('');
      const mid = Math.floor(rawCombined.length / 2);
      res.write(rawCombined.slice(0, mid));
      if (slowChunkDelayMs > 0) {
        await new Promise((r) => setTimeout(r, slowChunkDelayMs));
      }
      res.write(rawCombined.slice(mid));
      res.end();
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'route not found' }));
  });

  await new Promise<void>((resolve) => {
    mockOllamaServer.listen(0, '127.0.0.1', () => {
      const addr = mockOllamaServer.address();
      if (addr && typeof addr === 'object') {
        mockPort = addr.port;
        mockBaseUrl = `http://127.0.0.1:${mockPort}`;
      }
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise<void>((resolve) => mockOllamaServer.close(() => resolve()));
});

function makeAdapter(): { adapter: OllamaAdapter; cfg: ProviderAdapterConfig; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = {
    CARMEN_LOCAL_PROVIDER_ALLOWLIST: `127.0.0.1:${mockPort}`,
  };
  const adapter = new OllamaAdapter({ env });
  const cfg: ProviderAdapterConfig = {
    providerKeyId: 'k_ollama_real_http',
    provider: 'ollama',
    label: 'Local Ollama',
    apiKey: 'ollama-local',
    tierDeclared: 'free',
    baseUrl: mockBaseUrl,
  };
  return { adapter, cfg, env };
}

test('Ollama integration: health check, /api/tags discovery, and /api/show metadata & large context inspection', async () => {
  const { adapter, cfg, env } = makeAdapter();
  const monitor = new LocalProviderHealthMonitor();
  const health = await monitor.checkHealth('ollama', mockBaseUrl, { env });
  assert.equal(health.status, 'healthy');
  assert.deepEqual(health.availableModels, ['qwen2.5-coder:32b', 'deepseek-r1:14b', 'qwen2.5-vl:7b']);

  const models = await adapter.listModels(cfg);
  assert.equal(models.length, 3);

  const coder = models.find((m) => m.id === 'qwen2.5-coder:32b');
  assert.ok(coder);
  assert.equal(coder.maxContext, 131072, 'Must read real 131072 context_length from /api/show');
  assert.equal(coder.toolCalling, 'yes', 'Must detect tools capability from /api/show');
  assert.equal(coder.structuredOutput, 'yes');
  assert.equal(coder.ollamaMetadata?.quantization, 'Q4_K_M');

  const r1 = models.find((m) => m.id === 'deepseek-r1:14b');
  assert.ok(r1);
  assert.equal(r1.thinking, 'yes', 'Must detect thinking capability from /api/show');
  assert.equal(r1.maxContext, 65536);

  const vl = models.find((m) => m.id === 'qwen2.5-vl:7b');
  assert.ok(vl);
  assert.equal(vl.vision, 'yes', 'Must detect vision capability from /api/show');

  // Cached capabilities() lookup must reflect /api/show real context and tools
  const caps = adapter.capabilities('qwen2.5-coder:32b', cfg);
  assert.equal(caps.maxContext, 131072);
  assert.equal(caps.toolCalling, 'yes');

  // Configured num_ctx overrides default maxContext cleanly
  const customCaps = adapter.capabilities('qwen2.5-coder:32b', {
    ...cfg,
    ollamaOptions: { num_ctx: 262144 },
  });
  assert.equal(customCaps.maxContext, 262144);
  assert.equal(extractOllamaContextLength({ 'llama.context_length': 131072 }), 131072);
});

test('Ollama integration: native streaming NDJSON, thinking_delta, parameter forwarding, vision images, and slow chunks', async () => {
  const { adapter, cfg } = makeAdapter();
  slowChunkDelayMs = 120;
  lastChatPayload = null;

  const events = await collectStream(
    adapter.chatStream({
      config: {
        ...cfg,
        ollamaOptions: {
          num_ctx: 131072,
          num_predict: -1,
          temperature: 0.35,
          top_p: 0.92,
          top_k: 50,
          repeat_penalty: 1.15,
          seed: 42,
          stop: ['</done>'],
          think: true,
          keep_alive: '30m',
        },
      },
      modelId: 'deepseek-r1:14b',
      systemPrompt: 'You are an expert architect.',
      messages: [
        {
          role: 'user',
          content: 'Inspect this diagram',
          imageBase64: 'iVBORw0KGgo=',
          imageMimeType: 'image/png',
        },
      ],
    })
  );
  slowChunkDelayMs = 0;

  const sentPayload = lastChatPayload as Record<string, unknown> | null;
  assert.ok(sentPayload, 'Native /api/chat must receive payload');
  assert.equal(sentPayload.stream, true);
  assert.equal(sentPayload.think, true);
  assert.equal(sentPayload.keep_alive, '30m');
  assert.deepEqual(sentPayload.options, {
    num_ctx: 131072,
    num_predict: -1,
    temperature: 0.35,
    top_p: 0.92,
    top_k: 50,
    repeat_penalty: 1.15,
    seed: 42,
    stop: ['</done>'],
  });
  const sentMsgs = sentPayload.messages as Array<{ role: string; images?: string[] }>;
  assert.deepEqual(sentMsgs[1].images, ['iVBORw0KGgo='], 'Vision image must be sent as native Ollama images[]');

  const thinkingText = events
    .filter((e): e is Extract<StreamEvent, { type: 'thinking_delta' }> => e.type === 'thinking_delta')
    .map((e) => e.text)
    .join('');
  const answerText = events
    .filter((e): e is Extract<StreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
    .map((e) => e.text)
    .join('');
  const usage = events.find((e): e is Extract<StreamEvent, { type: 'usage' }> => e.type === 'usage');

  assert.equal(thinkingText, 'Analyzing architecture... ');
  assert.equal(answerText, 'Halo 🚀 Ollama lokal tanpa batas!');
  assert.equal(usage?.tokensIn, 512);
  assert.equal(usage?.tokensOut, 128);
  assert.equal(events[events.length - 1]?.type, 'done');
});

test('Ollama integration: non-streaming chatOnce, structured JSON format, native tools, and /api/embed', async () => {
  const { adapter, cfg } = makeAdapter();

  const jsonRes = await adapter.chatOnce({
    config: cfg,
    modelId: 'qwen2.5-coder:32b',
    systemPrompt: 'Return JSON only.',
    messages: [{ role: 'user', content: 'Status?' }],
    ollamaOptions: { format: 'json', think: true, num_predict: -1 },
  });
  assert.deepEqual(JSON.parse(jsonRes.content), { status: 'ok', unlimited: true });
  assert.equal(jsonRes.thinking, 'Reasoning step 1 -> step 2.');
  assert.equal(jsonRes.tokensIn, 140);
  assert.equal(jsonRes.tokensOut, 35);

  const toolEvents = await collectStream(
    adapter.chatStream({
      config: cfg,
      modelId: 'qwen2.5-coder:32b',
      systemPrompt: 'Use tools.',
      messages: [{ role: 'user', content: 'Read package.json' }],
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string', description: 'path' } }, required: ['path'] },
        },
      ],
    })
  );
  const tc = toolEvents.find((e): e is Extract<StreamEvent, { type: 'tool_call' }> => e.type === 'tool_call');
  assert.ok(tc, 'Must emit native Ollama tool_call');
  assert.equal(tc.name, 'read_file');
  assert.deepEqual(tc.arguments, { path: 'package.json' });

  const embedRes = await adapter.embed(cfg, 'nomic-embed-text', ['hello world']);
  assert.equal(embedRes.model, 'nomic-embed-text');
  assert.deepEqual(embedRes.embeddings, [[0.12, -0.34, 0.56]]);
  assert.deepEqual(lastEmbedPayload, { model: 'nomic-embed-text', input: ['hello world'] });
});

test('Ollama integration: real AbortController cancellation and granular error recovery (404 pull hint, 500)', async () => {
  const { adapter, cfg } = makeAdapter();

  // 1. Clean stream abort mid-generation
  const ac = new AbortController();
  const received: StreamEvent[] = [];
  for await (const ev of adapter.chatStream({
    config: cfg,
    modelId: 'abort-test:latest',
    systemPrompt: 'Sys',
    messages: [{ role: 'user', content: 'Stream slowly' }],
    signal: ac.signal,
  })) {
    received.push(ev);
    if (ev.type === 'text_delta') {
      ac.abort();
    }
  }
  assert.equal(ac.signal.aborted, true);
  assert.equal(
    received.some((e) => e.type === 'error'),
    false,
    'User abort must not surface as a fatal provider error'
  );

  // 2. HTTP 404 missing model suggests ollama pull
  const notFoundEvents = await collectStream(
    adapter.chatStream({
      config: cfg,
      modelId: 'missing-model:latest',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
  );
  const notFoundErr = notFoundEvents.find((e): e is Extract<StreamEvent, { type: 'error' }> => e.type === 'error');
  assert.ok(notFoundErr);
  assert.equal(notFoundErr.code, 'MODEL_NOT_FOUND');
  assert.match(notFoundErr.message, /ollama pull missing-model:latest/i);

  // 3. HTTP 500 returns PROVIDER_DOWN cleanly
  const err500Events = await collectStream(
    adapter.chatStream({
      config: cfg,
      modelId: 'error-500:latest',
      systemPrompt: 'Sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
  );
  const err500 = err500Events.find((e): e is Extract<StreamEvent, { type: 'error' }> => e.type === 'error');
  assert.ok(err500);
  assert.equal(err500.code, 'PROVIDER_DOWN');
});

test('Ollama policy: resolveProviderAgentPolicy removes artificial CARMEN caps for local Ollama while preserving cloud caps', () => {
  const ollamaPolicy = resolveProviderAgentPolicy('ollama');
  assert.equal(ollamaPolicy.isUnrestrictedLocal, true);
  assert.equal(ollamaPolicy.maxSteps, Number.POSITIVE_INFINITY);
  assert.equal(ollamaPolicy.maxTurnTokens, Number.POSITIVE_INFINITY);
  assert.equal(ollamaPolicy.maxTurnDurationMs, Number.POSITIVE_INFINITY);
  assert.equal(ollamaPolicy.requestTimeoutMs, 0);
  assert.equal(ollamaPolicy.maxAutoFixCycles, Number.POSITIVE_INFINITY);
  assert.equal(ollamaPolicy.maxTruncationContinuations, Number.POSITIVE_INFINITY);
  assert.equal(ollamaPolicy.preemptiveCompaction, false);
  assert.equal(ollamaPolicy.allowSlowFallback, false);
  assert.equal(ollamaPolicy.historyMaxCharsPerMessage, Number.POSITIVE_INFINITY);

  // Cloud providers retain full safety budgets
  const openaiPolicy = resolveProviderAgentPolicy('openai');
  assert.equal(openaiPolicy.isUnrestrictedLocal, false);
  assert.ok(Number.isFinite(openaiPolicy.maxSteps) && openaiPolicy.maxSteps > 0);
  assert.ok(Number.isFinite(openaiPolicy.maxTurnTokens) && openaiPolicy.maxTurnTokens > 0);
  assert.ok(Number.isFinite(openaiPolicy.maxTurnDurationMs) && openaiPolicy.maxTurnDurationMs > 0);
  assert.ok(openaiPolicy.requestTimeoutMs > 0);
  assert.equal(openaiPolicy.preemptiveCompaction, true);
  assert.equal(openaiPolicy.allowSlowFallback, true);

  // sanitizeOllamaModelOptions preserves unrestricted high context & -1 unlimited output
  const sanitized = sanitizeOllamaModelOptions({
    num_ctx: 262144,
    num_predict: -1,
    temperature: 0.8,
    top_p: 0.95,
    top_k: 64,
    repeat_penalty: 1.05,
    seed: 1337,
    stop: '</end>, ###',
    think: true,
    format: 'json',
  });
  assert.deepEqual(sanitized, {
    num_ctx: 262144,
    num_predict: -1,
    temperature: 0.8,
    top_p: 0.95,
    top_k: 64,
    repeat_penalty: 1.05,
    seed: 1337,
    stop: ['</end>', '###'],
    think: true,
    format: 'json',
  });
});
