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
