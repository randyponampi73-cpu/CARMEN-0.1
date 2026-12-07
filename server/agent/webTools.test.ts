import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SearchProvider } from './webTools';

import { setupPostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-web-tools-unit-'));
const pgEnv = await setupPostgresTestEnv('web_tools');
process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_DISABLE_AUTO_START = '1';
process.env.CARMEN_MASTER_KEY = 'web-tools-unit-master-key-1234567890';

const { closeDatabaseAsync, initDatabaseAsync } = await import('../db');
const { formatActionVerb } = await import('../../src/i18n');
const {
  getRegisteredTool,
  getRequiredPermissionsForTools,
  isParallelReadOnlyTool,
  resolveToolNamesForSkill,
  validateToolArguments,
} = await import('./toolRegistry');
const {
  authorizeRoleToolCall,
  ENGINEERING_ROLES,
  getAllowedToolsForRoleInState,
  getToolDefinitionsForRoleInState,
  resolveRoleAuthorizedToolsForSkill,
} = await import('./roles');
const { executeTool } = await import('./orchestrator');
const {
  createWebCallBudget,
  DuckDuckGoHtmlSearchProvider,
  getDefaultSearchProvider,
  resetDefaultSearchProvider,
  setDefaultSearchProvider,
  webFetch,
  webSearch,
} = await import('./webTools');
const { checkSkillExecutionPermissions } = await import('../skills/permissions');
const { safeOutboundFetch, validateCustomBaseUrl } = await import('../security');
const { OpenAICompatibleAdapter } = await import('../providers/openaiCompatible');

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

test.before(async () => {
  await initDatabaseAsync();
});

test.after(async () => {
  resetDefaultSearchProvider();
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

test('web_search and web_fetch are registered with expected metadata, validation, and bilingual UI labels', () => {
  for (const toolName of ['web_search', 'web_fetch'] as const) {
    const spec = getRegisteredTool(toolName);
    assert.ok(spec, `${toolName} must be registered in CANONICAL_AGENT_TOOLS`);
    assert.equal(spec.category, 'analysis');
    assert.equal(spec.requiredPermission, 'NETWORK');
    assert.equal(spec.mutating, false);
    assert.equal(spec.parallelSafe, true);
    assert.equal(isParallelReadOnlyTool(toolName), true);
  }

  assert.equal(validateToolArguments('web_search', {}).valid, false);
  assert.equal(validateToolArguments('web_search', { query: '   ' }).valid, false);
  assert.equal(validateToolArguments('web_search', { query: 'x'.repeat(501) }).valid, false);
  assert.equal(validateToolArguments('web_search', { query: 'vite docs', max_results: 0 }).valid, false);
  assert.equal(validateToolArguments('web_search', { query: 'vite docs', max_results: 11 }).valid, false);
  const validSearch = validateToolArguments('web_search', { query: '  node sqlite  ', max_results: 4.9 });
  assert.equal(validSearch.valid, true);
  assert.equal(validSearch.normalizedArgs.query, 'node sqlite');
  assert.equal(validSearch.normalizedArgs.max_results, 4);

  assert.equal(validateToolArguments('web_fetch', {}).valid, false);
  assert.equal(validateToolArguments('web_fetch', { url: 'file:///etc/passwd' }).valid, false);
  assert.equal(validateToolArguments('web_fetch', { url: 'ftp://example.com/a' }).valid, false);
  assert.equal(validateToolArguments('web_fetch', { url: 'not-a-url' }).valid, false);
  assert.equal(validateToolArguments('web_fetch', { url: 'https://example.com', max_chars: 100 }).valid, false);
  assert.equal(validateToolArguments('web_fetch', { url: 'https://example.com', max_chars: 50000 }).valid, false);
  const validFetch = validateToolArguments('web_fetch', { url: 'https://example.com/docs', max_chars: 4000 });
  assert.equal(validFetch.valid, true);
  assert.equal(validFetch.normalizedArgs.max_chars, 4000);

  // Bilingual UI labels (id and en)
  assert.equal(formatActionVerb('web_search', 'id'), 'Mencari di web');
  assert.equal(formatActionVerb('web_search', 'en'), 'Search web');
  assert.equal(formatActionVerb('web_fetch', 'id'), 'Membaca halaman web');
  assert.equal(formatActionVerb('web_fetch', 'en'), 'Fetch web page');
});

test('DuckDuckGoHtmlSearchProvider parses results via mocked safeOutboundFetch, filters private URLs, and handles errors cleanly', async () => {
  const sampleHtml = `
    <html><body>
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.org%2Fguide">Example <b>Guide</b> &amp; Docs</a>
        <a class="result__snippet">Complete &quot;Node 22&quot; reference guide.</a>
      </div>
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=http%3A%2F%2F127.0.0.1%2Fadmin">Localhost Should Be Dropped</a>
        <div class="result__snippet">Private target</div>
      </div>
      <div class="result">
        <a class="result__a" href="https://api.example.org/reference">API Reference</a>
        <div class="result__snippet">REST endpoints &amp; examples</div>
      </div>
    </body></html>
  `;

  let capturedMethod = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Buffer | null = null;

  const provider = new DuckDuckGoHtmlSearchProvider();
  const results = await provider.search('node 22 sqlite', {
    maxResults: 5,
    lookupFn: PUBLIC_DNS,
    transportFn: async (ctx) => {
      capturedMethod = ctx.method;
      capturedHeaders = ctx.headers;
      capturedBody = ctx.body;
      return new Response(sampleHtml, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  });

  assert.equal(capturedMethod, 'GET');
  assert.equal(capturedBody, null);
  assert.equal(capturedHeaders['cookie'] || capturedHeaders['Cookie'], undefined);
  assert.equal(capturedHeaders['authorization'] || capturedHeaders['Authorization'], undefined);
  assert.equal(results.length, 2, 'Private 127.0.0.1 result must be filtered out');
  assert.equal(results[0].title, 'Example Guide & Docs');
  assert.equal(results[0].url, 'https://docs.example.org/guide');
  assert.equal(results[0].snippet, 'Complete "Node 22" reference guide.');
  assert.equal(results[1].url, 'https://api.example.org/reference');

  // Explicit no-results page returns empty array cleanly
  const emptyResults = await provider.search('xyzzy-no-match', {
    maxResults: 5,
    lookupFn: PUBLIC_DNS,
    transportFn: async () =>
      new Response('<div class="no-results">No results found</div>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
  });
  assert.deepEqual(emptyResults, []);

  // HTTP 429 error message is clear
  await assert.rejects(
    () =>
      provider.search('rate limited query', {
        maxResults: 3,
        lookupFn: PUBLIC_DNS,
        transportFn: async () => new Response('Too Many Requests', { status: 429 }),
      }),
    /429|laju/i
  );

  // CAPTCHA / challenge detection
  await assert.rejects(
    () =>
      provider.search('blocked query', {
        maxResults: 3,
        lookupFn: PUBLIC_DNS,
        transportFn: async () =>
          new Response('<form class="challenge-form">Please solve captcha</form>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      }),
    /CAPTCHA|tantangan/i
  );

  // Redirect off duckduckgo.com host is rejected
  await assert.rejects(
    () =>
      provider.search('redirected query', {
        maxResults: 3,
        lookupFn: PUBLIC_DNS,
        transportFn: async (ctx) => {
          if (new URL(ctx.url).hostname === 'html.duckduckgo.com') {
            return new Response('', {
              status: 302,
              headers: { location: 'https://evil-search.example/phish' },
            });
          }
          return new Response('<html><body>Fake</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        },
      }),
    /tidak didukung/i
  );
});

test('SearchProvider interface can be swapped cleanly without changing webSearch callers', async () => {
  const customProvider: SearchProvider = {
    name: 'mock-custom-search',
    async search(query, opts) {
      return [
        {
          title: `Result for ${query}`,
          url: 'https://custom-provider.example/doc',
          snippet: `max=${opts.maxResults}`,
        },
      ];
    },
  };

  setDefaultSearchProvider(customProvider);
  try {
    assert.equal(getDefaultSearchProvider().name, 'mock-custom-search');
    const res = await webSearch('typescript 6', { maxResults: 3 });
    assert.equal(res.length, 1);
    assert.equal(res[0].url, 'https://custom-provider.example/doc');
    assert.equal(res[0].snippet, 'max=3');
  } finally {
    resetDefaultSearchProvider();
  }
  assert.equal(getDefaultSearchProvider().name, 'duckduckgo-html');
});

test('webFetch supports public http/https GET-only, strips script/style, truncates to maxChars, and rejects binary content', async () => {
  const seenRequests: Array<{ method: string; url: string; body: Buffer | null; headers: Record<string, string> }> = [];
  const htmlPage = `
    <!doctype html>
    <html>
      <head>
        <title>Carmen Web Docs</title>
        <meta name="description" content="Official guide for web tools." />
        <style>body { color: red; }</style>
        <script>window.evil = 'should-not-appear';</script>
      </head>
      <body>
        <nav>Skip Nav Menu</nav>
        <main>
          <h1>Hello World</h1>
          <p>This is clean documentation text &amp; examples.</p>
          <!-- secret comment should be stripped -->
          <p>${'Documentation paragraph. '.repeat(25)}</p>
        </main>
        <footer>Footer links</footer>
      </body>
    </html>
  `;

  // Works for http:// and paths like /docs/login (unlike Custom Provider)
  const fetched = await webFetch('http://docs.example.org/docs/login', {
    maxChars: 240,
    lookupFn: PUBLIC_DNS,
    transportFn: async (ctx) => {
      seenRequests.push({ method: ctx.method, url: ctx.url, body: ctx.body, headers: ctx.headers });
      return new Response(htmlPage, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  });

  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0].method, 'GET');
  assert.equal(seenRequests[0].body, null);
  assert.equal(seenRequests[0].headers['cookie'] || seenRequests[0].headers['Cookie'], undefined);
  assert.equal(seenRequests[0].headers['authorization'] || seenRequests[0].headers['Authorization'], undefined);
  assert.equal(fetched.title, 'Carmen Web Docs');
  assert.equal(fetched.description, 'Official guide for web tools.');
  assert.equal(fetched.content.includes('should-not-appear'), false);
  assert.equal(fetched.content.includes('color: red'), false);
  assert.equal(fetched.content.includes('secret comment'), false);
  assert.equal(fetched.content.includes('Hello World'), true);
  assert.equal(fetched.truncated, true);
  assert.ok(fetched.content.length <= 243, `Expected content clipped to ~240 chars, got ${fetched.content.length}`);

  // Rejects binary content types
  await assert.rejects(
    () =>
      webFetch('https://docs.example.org/archive.pdf', {
        lookupFn: PUBLIC_DNS,
        transportFn: async () =>
          new Response('%PDF-1.7 binary', {
            status: 200,
            headers: { 'content-type': 'application/pdf' },
          }),
      }),
    /tidak didukung/i
  );
});

test('Role authorization allows web tools only for selected roles and enforces per-state & per-run web budgets', async () => {
  const allowedRoles = ['product_architect', 'backend_engineer', 'frontend_engineer', 'debugger'] as const;
  const deniedRoles = ['database_engineer', 'security_engineer', 'qa_engineer', 'devops_engineer'] as const;

  for (const role of allowedRoles) {
    assert.equal(authorizeRoleToolCall({ role, toolName: 'web_search', state: 'ENGINEERING_PLANNING' }).allowed, true);
    assert.equal(authorizeRoleToolCall({ role, toolName: 'web_fetch', state: 'TOOL_EXECUTION' }).allowed, true);
    const defs = getToolDefinitionsForRoleInState(role, 'TOOL_EXECUTION').map((d) => d.name);
    assert.equal(defs.includes('web_search'), true, `${role} should see web_search`);
    assert.equal(defs.includes('web_fetch'), true, `${role} should see web_fetch`);
  }

  for (const role of deniedRoles) {
    const searchAuth = authorizeRoleToolCall({ role, toolName: 'web_search', state: 'TOOL_EXECUTION' });
    const fetchAuth = authorizeRoleToolCall({ role, toolName: 'web_fetch', state: 'SECURITY_REVIEW' });
    assert.equal(searchAuth.allowed, false, `${role} must be denied web_search`);
    assert.equal(fetchAuth.allowed, false, `${role} must be denied web_fetch`);
    assert.equal(ENGINEERING_ROLES[role].allowedPermissions.includes('NETWORK'), false);
    const allowedList = getAllowedToolsForRoleInState(role, 'TOOL_EXECUTION');
    assert.equal(allowedList.includes('web_search'), false);
    assert.equal(allowedList.includes('web_fetch'), false);
  }

  // Per-state web call budget enforcement
  const stateLimit = ENGINEERING_ROLES.product_architect.maxWebCallsPerState;
  assert.ok(stateLimit >= 1);
  const overStateBudget = authorizeRoleToolCall({
    role: 'product_architect',
    toolName: 'web_fetch',
    state: 'ENGINEERING_PLANNING',
    currentStateWebCalls: stateLimit,
  });
  assert.equal(overStateBudget.allowed, false);
  if (!overStateBudget.allowed) {
    assert.equal(overStateBudget.code, 'WEB_CALL_BUDGET_EXCEEDED');
  }

  // Per-run web call budget enforced atomically across concurrent parallel tool calls
  const budget = createWebCallBudget(2);
  let transportCalls = 0;
  const mockNet = {
    lookupFn: PUBLIC_DNS,
    transportFn: async () => {
      transportCalls += 1;
      return new Response('<html><body><p>OK page</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    },
  };

  const parallelResults = await Promise.all([
    executeTool('prj_budget', 'web_fetch', { url: 'https://example.org/1' }, [], undefined, undefined, { budget, network: mockNet }),
    executeTool('prj_budget', 'web_fetch', { url: 'https://example.org/2' }, [], undefined, undefined, { budget, network: mockNet }),
    executeTool('prj_budget', 'web_fetch', { url: 'https://example.org/3' }, [], undefined, undefined, { budget, network: mockNet }),
  ]);

  assert.equal(parallelResults.filter((r) => r.ok).length, 2);
  assert.equal(parallelResults.filter((r) => !r.ok).length, 1);
  assert.equal(transportCalls, 2, 'Budget exceeded call must never reach network transport');
  const rejected = parallelResults.find((r) => !r.ok)!;
  assert.match(rejected.result, /Batas panggilan web per run/i);
});

test('Skill NETWORK permission does not auto-grant web_search/web_fetch or bypass role rules', async () => {
  // 1) A skill declaring permissions: ['NETWORK'] but only tools: ['read_file'] NEVER gets web_search/web_fetch
  const resolvedWithoutWebTools = resolveToolNamesForSkill(['read_file']);
  assert.deepEqual(
    resolvedWithoutWebTools.validTools.map((t) => t.name),
    ['read_file']
  );
  assert.equal(resolvedWithoutWebTools.validTools.some((t) => t.name === 'web_search' || t.name === 'web_fetch'), false);

  // 2) getRequiredPermissionsForTools derives NETWORK for web_search/web_fetch and requires approval on custom skills
  assert.deepEqual(getRequiredPermissionsForTools(['web_search', 'web_fetch']), ['NETWORK']);
  const unapprovedSkillCheck = checkSkillExecutionPermissions({
    skill: {
      id: 'sk_net_custom',
      slug: 'custom-web-doc',
      name: 'Custom Web Doc',
      category: 'api',
      description: 'Reads web docs',
      source: 'created',
      trustLevel: 'APPROVED',
      enabled: true,
      approvedPermissions: ['READ'],
      currentVersion: '1.0.0',
      checksum: 'abc',
      ownerUserId: 'usr_test',
      referencePaths: [],
      scriptPaths: [],
      assetPaths: [],
      manifest: {
        category: 'api',
        version: '1.0.0',
        tags: ['docs'],
        triggers: ['docs'],
        tools: ['read_file', 'web_search', 'web_fetch'],
        permissions: ['READ'],
        dependencies: [],
        conflicts: [],
        executionMode: 'sequential',
        verification: [],
        examples: [],
        hasReferences: false,
        hasScripts: false,
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  });
  assert.equal(unapprovedSkillCheck.allowed, false);
  assert.equal(unapprovedSkillCheck.needsApproval, true);
  assert.deepEqual(unapprovedSkillCheck.missingPermissions, ['NETWORK']);

  // 3) Even when a skill explicitly lists web_search/web_fetch + NETWORK, disallowed roles NEVER receive them
  const secRoleResolved = resolveRoleAuthorizedToolsForSkill(
    'security_engineer',
    ['read_file', 'web_search', 'web_fetch'],
    'SECURITY_REVIEW'
  );
  assert.deepEqual(
    secRoleResolved.validTools.map((t) => t.name),
    ['read_file']
  );
  assert.deepEqual(secRoleResolved.deniedTools, ['web_search', 'web_fetch']);

  const qaRoleResolved = resolveRoleAuthorizedToolsForSkill(
    'qa_engineer',
    ['read_file', 'web_search', 'web_fetch'],
    'TEST_VERIFICATION'
  );
  assert.deepEqual(
    qaRoleResolved.validTools.map((t) => t.name),
    ['read_file']
  );
  assert.deepEqual(qaRoleResolved.deniedTools, ['web_search', 'web_fetch']);

  // 4) executeTool enforces role denial even if called with web_search/web_fetch
  let called = false;
  const deniedExec = await executeTool(
    'prj_skill_role',
    'web_fetch',
    { url: 'https://example.org/docs' },
    [],
    undefined,
    { role: 'security_engineer', state: 'SECURITY_REVIEW' },
    {
      network: {
        lookupFn: PUBLIC_DNS,
        transportFn: async () => {
          called = true;
          return new Response('should not run', { status: 200 });
        },
      },
    }
  );
  assert.equal(deniedExec.ok, false);
  assert.equal(deniedExec.errorClass, 'permission');
  assert.match(deniedExec.result, /\[ROLE_DENIED:/);
  assert.equal(called, false);
});

test('Regression: validateCustomBaseUrl, default safeOutboundFetch, and Custom Provider remain unchanged (HTTPS port 443 only, web UI paths rejected)', async () => {
  // validateCustomBaseUrl strict checks
  assert.equal(validateCustomBaseUrl('http://api.example.com/v1').valid, false);
  assert.equal(validateCustomBaseUrl('https://api.example.com:8443/v1').valid, false);
  assert.equal(validateCustomBaseUrl('https://api.example.com:80/v1').valid, false);
  assert.equal(validateCustomBaseUrl('https://api.example.com/login').valid, false);
  assert.equal(validateCustomBaseUrl('https://api.example.com/account/settings').valid, false);
  assert.equal(validateCustomBaseUrl('https://api.example.com/dashboard/keys').valid, false);
  assert.equal(validateCustomBaseUrl('https://api.example.com/v1').valid, true);

  // Default safeOutboundFetch (without urlPolicy: 'public_web') keeps custom_provider policy
  let transportCalled = false;
  const guardTransport = async () => {
    transportCalled = true;
    return new Response('ok', { status: 200 });
  };
  for (const rejectedUrl of [
    'http://api.example.com/v1',
    'https://api.example.com:8443/v1',
    'https://api.example.com/login',
    'https://api.example.com/account',
    'https://api.example.com/dashboard',
  ]) {
    await assert.rejects(
      () =>
        safeOutboundFetch(
          rejectedUrl,
          {},
          {
            lookupFn: PUBLIC_DNS,
            transportFn: guardTransport,
          }
        ),
      /HTTPS|port|halaman web/i
    );
  }
  assert.equal(transportCalled, false);

  // Custom Provider adapter rejects non-HTTPS, non-443, and /login /account /dashboard base URLs
  const adapter = new OpenAICompatibleAdapter('custom', async () => {
    throw new Error('Transport must not be called for invalid Custom Provider baseUrl');
  });
  for (const badBaseUrl of [
    'http://api.example.com/v1',
    'https://api.example.com:8443/v1',
    'https://api.example.com/login',
    'https://api.example.com/account',
    'https://api.example.com/dashboard',
  ]) {
    const testRes = await adapter.testConnection({
      provider: 'custom',
      providerKeyId: 'pk_test',
      label: 'Custom Regression',
      tierDeclared: 'unknown',
      apiKey: 'test-key-12345678',
      baseUrl: badBaseUrl,
    });
    assert.equal(testRes.ok, false, `Custom provider must reject ${badBaseUrl}`);
  }
});

test('Group 3 regression: DuckDuckGoHtmlSearchProvider does not misclassify results mentioning captcha as SEARCH_CHALLENGE', async () => {
  const htmlWithCaptchaTopic = `
    <html><body>
      <div class="result">
        <a class="result__a" href="https://example.org/captcha-docs">Understanding CAPTCHA Verification Flows</a>
        <div class="result__snippet">How to integrate CAPTCHA challenges without blocking legitimate users.</div>
      </div>
    </body></html>
  `;
  const provider = new DuckDuckGoHtmlSearchProvider();
  const res = await provider.search('captcha integration docs', {
    maxResults: 3,
    lookupFn: PUBLIC_DNS,
    transportFn: async () =>
      new Response(htmlWithCaptchaTopic, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
  });
  assert.equal(res.length, 1);
  assert.equal(res[0].url, 'https://example.org/captcha-docs');
});
