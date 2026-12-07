import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';

import { setupPostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-mcp-unit-'));
const pgEnv = await setupPostgresTestEnv('mcp_unit');
process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_DISABLE_AUTO_START = '1';
process.env.CARMEN_MASTER_KEY = 'mcp-unit-test-master-key-1234567890';
process.env.CARMEN_SANDBOX_ROOT = path.join(tempDir, 'sandboxes');

const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
const { executeTool } = await import('../agent/orchestrator');
const { authorizeRoleToolCall } = await import('../agent/roles');
const { clearDynamicMcpTools, getRegisteredTool, registerDynamicMcpTool } = await import('../agent/toolRegistry');
const { UNTRUSTED_MCP_BANNER } = await import('./client');
const {
  approveProjectMcpServerAsync,
  checkProjectMcpServerAsync,
  deleteProjectMcpServerAsync,
  getDynamicMcpToolSpecsForProjectAsync,
  listProjectMcpServersAsync,
  resetMcpTableEnsuredForTest,
  upsertProjectMcpServerAsync,
} = await import('./manager');
const { MAX_MCP_SERVERS_PER_PROJECT } = await import('./types');

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const projectId = 'prj_mcp_unit';

test.before(async () => {
  await initDatabaseAsync();
  resetMcpTableEnsuredForTest();
  await asyncDb.run(
    `INSERT INTO users (id, email, password_hash, name) VALUES (?, ?, ?, ?)`,
    'usr_mcp_unit',
    'mcp-unit@carmen.test',
    'hash',
    'MCP Tester'
  );
  await asyncDb.run(
    `INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    projectId,
    'usr_mcp_unit',
    'MCP Unit Project',
    'web',
    'Node 22',
    '',
    '{}'
  );
});

test.after(async () => {
  clearDynamicMcpTools();
  await closeDatabaseAsync().catch(() => {});
  await pgEnv.drop().catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

test('MCP manager encrypts secrets via vault, enforces per-project limit, and requires explicit approval before check/call', async () => {
  const secretToken = 'mcp-secret-bearer-token-99887766';
  const saved = await upsertProjectMcpServerAsync(projectId, {
    name: 'docs_api',
    transport: 'streamable-http',
    url: 'https://mcp.example.org/rpc',
    headers: { Authorization: `Bearer ${secretToken}` },
  });
  assert.equal(saved.ok, true);
  if (!saved.ok) return;

  assert.equal(saved.server.approved, false);
  assert.deepEqual(saved.server.headerKeys, ['Authorization']);
  assert.equal(JSON.stringify(saved.server).includes(secretToken), false, 'Plaintext header secret must never appear in public record');

  // Verify raw DB column does not contain plaintext token
  const rawRow = await asyncDb.get<{ encrypted_secrets: string }>(
    'SELECT encrypted_secrets FROM project_mcp_servers WHERE project_id = ? AND name = ?',
    projectId,
    'docs_api'
  );
  assert.ok(rawRow?.encrypted_secrets?.startsWith('v3:'));
  assert.equal(rawRow?.encrypted_secrets?.includes(secretToken), false);

  // Unapproved server check is rejected without calling network
  let netCalled = false;
  const unapprovedCheck = await checkProjectMcpServerAsync(projectId, 'docs_api', {
    deps: {
      httpDeps: {
        lookupFn: PUBLIC_DNS,
        transportFn: async () => {
          netCalled = true;
          return new Response('{}', { status: 200 });
        },
      },
    },
  });
  assert.equal(unapprovedCheck.ok, false);
  assert.equal(unapprovedCheck.code, 'MCP_APPROVAL_REQUIRED');
  assert.equal(netCalled, false);

  // Approve server (without approving specific tool yet)
  const approved = await approveProjectMcpServerAsync(projectId, 'docs_api');
  assert.equal(approved.ok, true);

  // Mock HTTP MCP server responds to initialize + tools/list + tools/call
  const mockHttpDeps = {
    lookupFn: PUBLIC_DNS,
    transportFn: async (ctx: { body: Buffer | null; headers: Record<string, string> }) => {
      const req = JSON.parse(ctx.body?.toString('utf8') || '{}') as { id: number; method: string; params?: Record<string, unknown> };
      assert.equal(ctx.headers.authorization || ctx.headers.Authorization, `Bearer ${secretToken}`);
      if (req.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (req.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              tools: [
                {
                  name: 'lookup_doc',
                  description: 'Looks up technical documentation',
                  inputSchema: {
                    type: 'object',
                    properties: { topic: { type: 'string', description: 'Topic name' } },
                    required: ['topic'],
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (req.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              content: [{ type: 'text', text: `Docs result for ${String((req.params?.arguments as { topic?: string })?.topic || '')}` }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    },
  };

  const checkRes = await checkProjectMcpServerAsync(projectId, 'docs_api', { deps: { httpDeps: mockHttpDeps } });
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.tools?.length, 1);
  assert.equal(checkRes.tools?.[0].fullName, 'mcp__docs_api__lookup_doc');

  // Dynamic tool registration in toolRegistry
  const dynamicSpecs = await getDynamicMcpToolSpecsForProjectAsync(projectId);
  assert.equal(dynamicSpecs.length, 1);
  assert.equal(dynamicSpecs[0].requiredPermission, 'NETWORK');
  assert.equal(dynamicSpecs[0].mutating, true);
  registerDynamicMcpTool({
    name: dynamicSpecs[0].name,
    requiredPermission: 'NETWORK',
    mutating: dynamicSpecs[0].mutating,
    definition: dynamicSpecs[0].definition,
  });
  assert.ok(getRegisteredTool('mcp__docs_api__lookup_doc'));

  // Calling tool BEFORE first-use tool approval is denied
  const unapprovedToolCall = await executeTool(
    projectId,
    'mcp__docs_api__lookup_doc',
    { topic: 'sqlite' },
    [],
    undefined,
    { role: 'backend_engineer', state: 'TOOL_EXECUTION' },
    { mcpDeps: { httpDeps: mockHttpDeps } }
  );
  assert.equal(unapprovedToolCall.ok, false);
  assert.equal(unapprovedToolCall.errorClass, 'permission');
  assert.match(unapprovedToolCall.result, /MCP_TOOL_APPROVAL_REQUIRED/);

  // Role authorization blocks roles without NETWORK permission and non-mutating roles
  assert.equal(
    authorizeRoleToolCall({ role: 'security_engineer', toolName: 'mcp__docs_api__lookup_doc', state: 'TOOL_EXECUTION' }).allowed,
    false
  );
  assert.equal(
    authorizeRoleToolCall({ role: 'product_architect', toolName: 'mcp__docs_api__lookup_doc', state: 'ENGINEERING_PLANNING' }).allowed,
    false
  );
  assert.equal(
    authorizeRoleToolCall({ role: 'backend_engineer', toolName: 'mcp__docs_api__lookup_doc', state: 'TOOL_EXECUTION' }).allowed,
    true
  );

  // Approve tool and execute via executeTool
  await approveProjectMcpServerAsync(projectId, 'docs_api', ['lookup_doc']);
  const okCall = await executeTool(
    projectId,
    'mcp__docs_api__lookup_doc',
    { topic: 'sqlite' },
    [],
    undefined,
    { role: 'backend_engineer', state: 'TOOL_EXECUTION' },
    { mcpDeps: { httpDeps: mockHttpDeps } }
  );
  assert.equal(okCall.ok, true);
  assert.equal(okCall.result.includes(UNTRUSTED_MCP_BANNER), true);
  assert.equal(okCall.result.includes('Docs result for sqlite'), true);

  // Enforces MAX_MCP_SERVERS_PER_PROJECT
  for (let i = 2; i <= MAX_MCP_SERVERS_PER_PROJECT; i += 1) {
    const r = await upsertProjectMcpServerAsync(projectId, {
      name: `srv_${i}`,
      transport: 'sse',
      url: `https://mcp-${i}.example.org/sse`,
    });
    assert.equal(r.ok, true);
  }
  const overLimit = await upsertProjectMcpServerAsync(projectId, {
    name: 'srv_overflow',
    transport: 'sse',
    url: 'https://mcp-overflow.example.org/sse',
  });
  assert.equal(overLimit.ok, false);
  if (!overLimit.ok) assert.match(overLimit.error, /Maksimal 5 server MCP/);

  // Cleanup
  for (const s of await listProjectMcpServersAsync(projectId)) {
    await deleteProjectMcpServerAsync(projectId, s.name);
  }
  clearDynamicMcpTools();
});

test('MCP stdio client runs strictly through isolated sandbox spawnFn with allowNetwork=false and JSON-RPC framing', async () => {
  const saved = await upsertProjectMcpServerAsync(projectId, {
    name: 'local_tool',
    transport: 'stdio',
    command: 'node',
    args: ['mcp-server.mjs'],
    env: { CUSTOM_MODE: 'demo' },
  });
  assert.equal(saved.ok, true);
  await approveProjectMcpServerAsync(projectId, 'local_tool', ['ping']);

  let spawnedAllowNetwork: boolean | undefined;
  let spawnedBin = '';
  let terminated = false;

  const mockSpawnFn = ((opts: { bin: string; allowNetwork?: boolean }) => {
    spawnedBin = opts.bin;
    spawnedAllowNetwork = opts.allowNetwork;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = new EventEmitter() as unknown as ChildProcess;
    (child as unknown as { stdin: PassThrough; stdout: PassThrough }).stdin = stdin;
    (child as unknown as { stdin: PassThrough; stdout: PassThrough }).stdout = stdout;

    let buf = '';
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id: number; method: string };
        if (msg.method === 'initialize') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } })}\n`);
        } else if (msg.method === 'tools/list') {
          stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [{ name: 'ping', description: 'Ping sandbox server', inputSchema: { type: 'object', properties: {} } }],
              },
            })}\n`
          );
        } else if (msg.method === 'tools/call') {
          stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { content: [{ type: 'text', text: 'pong-from-sandbox' }] },
            })}\n`
          );
        }
      }
    });

    return {
      child,
      runId: 'mock_run_1',
      driver: 'linux-namespace' as const,
      cleanup: () => {},
      terminate: () => {
        terminated = true;
        child.emit('close', 0, null);
      },
      getQuotaExceededReason: () => null,
    };
  }) as unknown as Parameters<typeof checkProjectMcpServerAsync>[2] extends { deps?: { spawnFn?: infer T } } ? T : never;

  const checkRes = await checkProjectMcpServerAsync(projectId, 'local_tool', {
    deps: { spawnFn: mockSpawnFn, requireOsIsolation: false },
  });
  assert.equal(checkRes.ok, true);
  assert.equal(spawnedBin, 'node');
  assert.equal(spawnedAllowNetwork, false, 'MCP stdio sandbox must have allowNetwork=false');
  assert.equal(terminated, true);

  registerDynamicMcpTool({
    name: 'mcp__local_tool__ping',
    requiredPermission: 'EXECUTE',
    mutating: true,
    definition: checkRes.tools![0].inputSchema
      ? {
          name: 'mcp__local_tool__ping',
          description: 'Ping',
          parameters: checkRes.tools![0].inputSchema,
        }
      : { name: 'mcp__local_tool__ping', description: 'Ping', parameters: { type: 'object', properties: {}, required: [] } },
  });

  const callRes = await executeTool(
    projectId,
    'mcp__local_tool__ping',
    {},
    [],
    undefined,
    { role: 'backend_engineer', state: 'TOOL_EXECUTION' },
    { mcpDeps: { spawnFn: mockSpawnFn, requireOsIsolation: false } }
  );
  assert.equal(callRes.ok, true);
  assert.equal(callRes.result.includes('pong-from-sandbox'), true);
  assert.equal(callRes.result.includes(UNTRUSTED_MCP_BANNER), true);
  clearDynamicMcpTools();
});

test('FIND-010: MCP stdio validation rejects Node 22 --env-file, --env-file-if-exists, --inspect-wait, and --call flags', async () => {
  for (const badArg of ['--env-file=.env', '--env-file-if-exists=.env', '--inspect-wait', '--call=id']) {
    const res = await upsertProjectMcpServerAsync(projectId, {
      name: `bad_flag_${Math.random().toString(36).slice(2, 6)}`,
      transport: 'stdio',
      command: 'node',
      args: [badArg, 'server.js'],
    });
    assert.equal(res.ok, false, `MCP stdio arg "${badArg}" must be rejected`);
  }
});
