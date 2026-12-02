import assert from 'node:assert/strict';
import test from 'node:test';
import {
  listBrowserLocalModels,
  streamBrowserLocalChat,
  testBrowserLocalConnection,
  validateBrowserLocalUrl,
} from './browserLocalOllama';

function streamResponse(lines: string[]): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(c) {
        for (const l of lines) c.enqueue(enc.encode(l));
        c.close();
      },
    }),
    { status: 200 }
  );
}

test('validateBrowserLocalUrl accepts loopback and public https', () => {
  assert.equal(validateBrowserLocalUrl('http://localhost:11434').ok, true);
  assert.equal(validateBrowserLocalUrl('http://127.0.0.1:1234/v1').ok, true);
  assert.equal(validateBrowserLocalUrl('http://[::1]:11434').ok, true);
  assert.equal(validateBrowserLocalUrl('https://ollama.example.com').ok, true);
});

test('validateBrowserLocalUrl rejects unsafe urls', () => {
  for (const u of [
    'http://10.0.0.5:11434',
    'http://192.168.1.2:11434',
    'http://172.16.0.1:11434',
    'http://172.31.255.1:11434',
    'http://169.254.169.254',
    'http://user:pw@localhost:11434',
    'ftp://localhost:11434',
    'http://localhost',
    'http://example.com',
    '',
  ]) {
    assert.equal(validateBrowserLocalUrl(u).ok, false, u);
  }
});

test('testBrowserLocalConnection success and CORS failure message', async () => {
  let called = '';
  const ok = await testBrowserLocalConnection('http://localhost:11434', async (u) => {
    called = u;
    return new Response(JSON.stringify({ models: [{ name: 'llama3' }] }), { status: 200 });
  });
  assert.equal(called, 'http://localhost:11434/api/tags');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.models, ['llama3']);

  const fail = await testBrowserLocalConnection('http://localhost:11434', async () => {
    throw new TypeError('Failed to fetch');
  });
  assert.equal(fail.ok, false);
  assert.match(fail.message.en, /OLLAMA_ORIGINS/);
  assert.match(fail.message.id, /OLLAMA_ORIGINS/);
});

test('listBrowserLocalModels supports OpenAI style', async () => {
  const models = await listBrowserLocalModels('http://localhost:1234/v1', async (u) => {
    assert.equal(u, 'http://localhost:1234/v1/models');
    return new Response(JSON.stringify({ data: [{ id: 'qwen' }] }), { status: 200 });
  });
  assert.deepEqual(models, ['qwen']);
});

test('streamBrowserLocalChat parses ollama ndjson', async () => {
  const out: string[] = [];
  let usage = 0;
  for await (const c of streamBrowserLocalChat({
    baseUrl: 'http://localhost:11434',
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: async (u) => {
      assert.equal(u, 'http://localhost:11434/api/chat');
      return streamResponse([
        '{"message":{"content":"He"},"done":false}\n{"message":{"content":"llo"},"do',
        'ne":false}\n{"message":{"content":""},"done":true,"prompt_eval_count":3,"eval_count":2}\n',
      ]);
    },
  })) {
    out.push(c.text);
    if (c.tokensOut) usage = c.tokensOut;
  }
  assert.equal(out.join(''), 'Hello');
  assert.equal(usage, 2);
});

test('streamBrowserLocalChat parses openai sse and honors abort', async () => {
  const out: string[] = [];
  for await (const c of streamBrowserLocalChat({
    baseUrl: 'http://localhost:1234/v1',
    model: 'm',
    messages: [],
    fetchImpl: async (u) => {
      assert.equal(u, 'http://localhost:1234/v1/chat/completions');
      return streamResponse([
        'data: {"choices":[{"delta":{"content":"A"}}]}\n\ndata: {"choices":[{"delta":{"content":"B"}}]}\n\ndata: [DONE]\n\n',
      ]);
    },
  })) out.push(c.text);
  assert.equal(out.join(''), 'AB');

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(async () => {
    for await (const _ of streamBrowserLocalChat({
      baseUrl: 'http://localhost:11434',
      model: 'm',
      messages: [],
      signal: ac.signal,
      fetchImpl: async () => streamResponse(['{"message":{"content":"x"},"done":false}\n']),
    })) {
      /* drain */
    }
  });
});

test('showBrowserLocalModel inspects real context_length and capabilities from /api/show', async () => {
  const { showBrowserLocalModel } = await import('./browserLocalOllama');
  const meta = await showBrowserLocalModel('http://localhost:11434', 'qwen2.5-coder:32b', async (u, init) => {
    assert.equal(u, 'http://localhost:11434/api/show');
    assert.equal(init?.method, 'POST');
    return new Response(
      JSON.stringify({
        details: { parameter_size: '32.8B', family: 'qwen2', quantization_level: 'Q4_K_M' },
        model_info: { 'qwen2.context_length': 131072 },
        capabilities: ['completion', 'tools', 'thinking'],
      }),
      { status: 200 }
    );
  });
  assert.ok(meta);
  assert.equal(meta.contextLength, 131072);
  assert.deepEqual(meta.capabilities, ['completion', 'tools', 'thinking']);
  assert.equal(meta.parameterSize, '32.8B');
});

test('chatBrowserLocal and streamBrowserLocalChat forward Ollama options, format, think, images, and 404 pull hint', async () => {
  const { chatBrowserLocal } = await import('./browserLocalOllama');
  let capturedBody: Record<string, unknown> | null = null;
  const res = await chatBrowserLocal({
    baseUrl: 'http://localhost:11434',
    model: 'deepseek-r1:14b',
    messages: [{ role: 'user', content: 'Return JSON', images: ['AQID'] }],
    options: {
      num_ctx: 65536,
      num_predict: -1,
      temperature: 0.2,
      top_p: 0.9,
      top_k: 40,
      repeat_penalty: 1.1,
      seed: 7,
      stop: ['END'],
      think: true,
      format: 'json',
    },
    fetchImpl: async (_u, init) => {
      capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          message: { content: '{"ok":true}', thinking: 'checked' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 10,
          eval_count: 5,
        }),
        { status: 200 }
      );
    },
  });
  const body = capturedBody as Record<string, unknown> | null;
  assert.ok(body);
  assert.equal(res.text, '{"ok":true}');
  assert.equal(res.thinking, 'checked');
  assert.equal(body.stream, false);
  assert.equal(body.think, true);
  assert.equal(body.format, 'json');
  assert.deepEqual(body.options, {
    num_ctx: 65536,
    num_predict: -1,
    temperature: 0.2,
    top_p: 0.9,
    top_k: 40,
    repeat_penalty: 1.1,
    seed: 7,
    stop: ['END'],
  });

  await assert.rejects(
    () =>
      chatBrowserLocal({
        baseUrl: 'http://localhost:11434',
        model: 'missing:7b',
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: async () => new Response(JSON.stringify({ error: "model 'missing:7b' not found" }), { status: 404 }),
      }),
    /ollama pull missing:7b/i
  );
});

test('FIND-007: testBrowserLocalConnection distinguishes timeout/abort and provides explicit origin + Windows 11 PowerShell CORS guidance', async () => {
  const { testBrowserLocalConnection } = await import('./browserLocalOllama');

  // Timeout / AbortError yields specific timeout diagnostic rather than generic CORS hint
  const ac = new AbortController();
  ac.abort();
  const abortRes = await testBrowserLocalConnection(
    'http://localhost:11434',
    async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    },
    ac.signal
  );
  assert.equal(abortRes.ok, false);
  assert.match(abortRes.message.en, /timed out|aborted/i);
  assert.match(abortRes.message.id, /batas waktu|dibatalkan/i);

  // Network/CORS failure provides Windows 11 PowerShell explicit origin command and wildcard warning
  const corsRes = await testBrowserLocalConnection('http://localhost:11434', async () => {
    throw new TypeError('Failed to fetch');
  });
  assert.equal(corsRes.ok, false);
  assert.match(corsRes.message.en, /\$env:OLLAMA_ORIGINS=/);
  assert.match(corsRes.message.en, /127\.0\.0\.1:11434/);
  assert.match(corsRes.message.en, /Avoid wildcard/i);
});
