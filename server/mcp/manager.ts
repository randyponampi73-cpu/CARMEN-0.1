import crypto from 'node:crypto';
import { ACTIVE_DB_DRIVER, asyncDb } from '../db';
import { dbBool, parseJsonColumn, toIsoTimestamp } from '../db/dialect';
import { decryptSecret, encryptSecret, scrubSecrets } from '../security';
import type { RegisteredToolSpec } from '../agent/toolRegistry';
import {
  computeMcpToolDefinitionHash,
  formatUntrustedMcpOutput,
  HttpMcpClient,
  StdioSandboxMcpClient,
  type IsolatedSpawnFn,
  type McpClientSession,
  type McpHttpTransportDeps,
} from './client';
import {
  formatMcpToolName,
  MAX_MCP_OUTPUT_BYTES,
  MAX_MCP_SERVERS_PER_PROJECT,
  parseMcpToolName,
  validateMcpServerConfigInput,
  type McpDiscoveredTool,
  type McpSecretBundle,
  type McpTransportType,
  type PublicMcpServerRecord,
} from './types';

interface ProjectMcpRow {
  id: string;
  project_id: string;
  name: string;
  transport: string;
  enabled: number | boolean;
  url: string | null;
  command: string | null;
  args_json: string;
  encrypted_secrets: string | null;
  timeout_ms: number;
  approved: number | boolean;
  approved_at: string | null;
  approved_tools_json: string;
  approved_tool_hashes_json?: string | null;
  discovered_tools_json: string;
  last_status: string;
  last_error: string | null;
  updated_at: string;
}

export interface McpExecutionDeps {
  httpDeps?: McpHttpTransportDeps;
  spawnFn?: IsolatedSpawnFn;
  requireOsIsolation?: boolean;
  clientFactory?: (row: ProjectMcpRow, secrets: McpSecretBundle) => McpClientSession;
}

let tableEnsured = false;

export async function ensureMcpTableAsync(): Promise<void> {
  if (tableEnsured) return;
  const isPg = ACTIVE_DB_DRIVER === 'postgres';
  await asyncDb.exec(`
    CREATE TABLE IF NOT EXISTS project_mcp_servers (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      transport TEXT NOT NULL,
      enabled ${isPg ? 'BOOLEAN NOT NULL DEFAULT TRUE' : 'INTEGER NOT NULL DEFAULT 1'},
      url TEXT,
      command TEXT,
      args_json TEXT NOT NULL DEFAULT '[]',
      encrypted_secrets TEXT,
      timeout_ms INTEGER NOT NULL DEFAULT 15000,
      approved ${isPg ? 'BOOLEAN NOT NULL DEFAULT FALSE' : 'INTEGER NOT NULL DEFAULT 0'},
      approved_at TEXT,
      approved_tools_json TEXT NOT NULL DEFAULT '[]',
      approved_tool_hashes_json TEXT NOT NULL DEFAULT '{}',
      discovered_tools_json TEXT NOT NULL DEFAULT '[]',
      last_status TEXT NOT NULL DEFAULT 'untested',
      last_error TEXT,
      updated_at ${isPg ? 'TIMESTAMPTZ NOT NULL DEFAULT NOW()' : 'TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP'},
      UNIQUE(project_id, name)
    );
    CREATE INDEX IF NOT EXISTS idx_project_mcp_servers_project ON project_mcp_servers(project_id);
  `);
  if (isPg) {
    await asyncDb.exec(
      `ALTER TABLE project_mcp_servers ADD COLUMN IF NOT EXISTS approved_tool_hashes_json TEXT NOT NULL DEFAULT '{}';`
    );
  } else {
    try {
      await asyncDb.exec(
        `ALTER TABLE project_mcp_servers ADD COLUMN approved_tool_hashes_json TEXT NOT NULL DEFAULT '{}';`
      );
    } catch {
      // Column already exists
    }
  }
  tableEnsured = true;
}

export function resetMcpTableEnsuredForTest(): void {
  tableEnsured = false;
}

function decryptMcpSecrets(encrypted: string | null): McpSecretBundle {
  if (!encrypted) return { headers: {}, env: {} };
  try {
    const raw = JSON.parse(decryptSecret(encrypted)) as Partial<McpSecretBundle>;
    return {
      headers: raw.headers && typeof raw.headers === 'object' ? raw.headers : {},
      env: raw.env && typeof raw.env === 'object' ? raw.env : {},
    };
  } catch {
    return { headers: {}, env: {} };
  }
}

function toPublicRecord(row: ProjectMcpRow): PublicMcpServerRecord {
  const secrets = decryptMcpSecrets(row.encrypted_secrets);
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    name: String(row.name),
    transport: row.transport as McpTransportType,
    enabled: Boolean(row.enabled),
    url: row.url || null,
    command: row.command || null,
    args: parseJsonColumn<string[]>(row.args_json, []),
    headerKeys: Object.keys(secrets.headers),
    envKeys: Object.keys(secrets.env),
    timeoutMs: Number(row.timeout_ms) || 15_000,
    approved: Boolean(row.approved),
    approvedAt: row.approved_at ? toIsoTimestamp(row.approved_at) : null,
    approvedTools: parseJsonColumn<string[]>(row.approved_tools_json, []),
    discoveredTools: parseJsonColumn<McpDiscoveredTool[]>(row.discovered_tools_json, []),
    lastStatus: (row.last_status as PublicMcpServerRecord['lastStatus']) || 'untested',
    lastError: row.last_error || null,
    updatedAt: toIsoTimestamp(row.updated_at),
  };
}

export async function listProjectMcpServersAsync(projectId: string): Promise<PublicMcpServerRecord[]> {
  await ensureMcpTableAsync();
  const rows = await asyncDb.all<ProjectMcpRow>(
    'SELECT * FROM project_mcp_servers WHERE project_id = ? ORDER BY name ASC',
    projectId
  );
  return rows.map(toPublicRecord);
}

/**
 * Creates or updates a project's MCP server configuration.
 * Credentials (headers/env) are encrypted via the vault, max servers per project is enforced,
 * and any config change resets user approval (`approved = 0`) so modified servers require re-approval.
 */
export async function upsertProjectMcpServerAsync(
  projectId: string,
  input: unknown
): Promise<{ ok: true; server: PublicMcpServerRecord } | { ok: false; status: number; error: string }> {
  await ensureMcpTableAsync();
  const validation = validateMcpServerConfigInput(input);
  if (!validation.valid || !validation.normalized) {
    return { ok: false, status: 400, error: validation.error || 'Konfigurasi MCP tidak valid.' };
  }

  const cfg = validation.normalized;
  const rawInputObj = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const hasExplicitSecretsForTransport =
    cfg.transport === 'stdio' ? rawInputObj.env !== undefined : rawInputObj.headers !== undefined;
  const hasSecrets = Object.keys(cfg.headers).length > 0 || Object.keys(cfg.env).length > 0;
  let encryptedSecrets: string | null = null;
  if (hasSecrets) {
    try {
      encryptedSecrets = encryptSecret(JSON.stringify({ headers: cfg.headers, env: cfg.env }));
    } catch (err) {
      return {
        ok: false,
        status: 500,
        error: err instanceof Error ? err.message : 'Gagal mengenkripsi kredensial MCP dengan vault.',
      };
    }
  }

  const now = new Date().toISOString();
  const enabledVal = dbBool(asyncDb.dialect, cfg.enabled);
  const falseVal = dbBool(asyncDb.dialect, false);

  const txOutcome = await asyncDb.transaction(async (tx) => {
    const existing = await tx.get<ProjectMcpRow>(
      'SELECT * FROM project_mcp_servers WHERE project_id = ? AND name = ?',
      projectId,
      cfg.name
    );

    if (!existing) {
      const countRow = await tx.get<{ cnt: number }>(
        'SELECT COUNT(*) as cnt FROM project_mcp_servers WHERE project_id = ?',
        projectId
      );
      if (Number(countRow?.cnt || 0) >= MAX_MCP_SERVERS_PER_PROJECT) {
        return {
          ok: false as const,
          status: 400,
          error: `Maksimal ${MAX_MCP_SERVERS_PER_PROJECT} server MCP per proyek telah tercapai.`,
        };
      }
      await tx.run(
        `INSERT INTO project_mcp_servers
          (id, project_id, name, transport, enabled, url, command, args_json, encrypted_secrets, timeout_ms, approved, approved_tools_json, discovered_tools_json, last_status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', 'untested', ?)`,
        `mcp_${crypto.randomUUID().slice(0, 12)}`,
        projectId,
        cfg.name,
        cfg.transport,
        enabledVal,
        cfg.url,
        cfg.command,
        JSON.stringify(cfg.args),
        encryptedSecrets,
        cfg.timeoutMs,
        falseVal,
        now
      );
      return { ok: true as const };
    }

    const nextArgsJson = JSON.stringify(cfg.args);
    const targetChanged =
      existing.transport !== cfg.transport ||
      (existing.url || null) !== (cfg.url || null) ||
      (existing.command || null) !== (cfg.command || null) ||
      existing.args_json !== nextArgsJson;
    const nextEncryptedSecrets =
      hasSecrets || hasExplicitSecretsForTransport
        ? encryptedSecrets
        : targetChanged
          ? null
          : existing.encrypted_secrets;

    await tx.run(
      `UPDATE project_mcp_servers
       SET transport = ?, enabled = ?, url = ?, command = ?, args_json = ?, encrypted_secrets = ?,
           timeout_ms = ?, approved = ?, approved_at = NULL, approved_tools_json = '[]',
           approved_tool_hashes_json = '{}',
           discovered_tools_json = '[]', last_status = 'untested', last_error = NULL, updated_at = ?
       WHERE project_id = ? AND name = ?`,
      cfg.transport,
      enabledVal,
      cfg.url,
      cfg.command,
      nextArgsJson,
      nextEncryptedSecrets,
      cfg.timeoutMs,
      falseVal,
      now,
      projectId,
      cfg.name
    );
    return { ok: true as const };
  });

  if (!txOutcome.ok) {
    return txOutcome;
  }

  const saved = await asyncDb.get<ProjectMcpRow>(
    'SELECT * FROM project_mcp_servers WHERE project_id = ? AND name = ?',
    projectId,
    cfg.name
  );
  return { ok: true, server: toPublicRecord(saved!) };
}

export async function deleteProjectMcpServerAsync(projectId: string, name: string): Promise<boolean> {
  await ensureMcpTableAsync();
  const existing = await asyncDb.get<{ id: string }>(
    'SELECT id FROM project_mcp_servers WHERE project_id = ? AND name = ?',
    projectId,
    name.trim()
  );
  if (!existing) return false;
  await asyncDb.run('DELETE FROM project_mcp_servers WHERE project_id = ? AND name = ?', projectId, name.trim());
  return true;
}

/**
 * Records explicit user approval for running an MCP server and optionally approving specific tools.
 */
export async function approveProjectMcpServerAsync(
  projectId: string,
  name: string,
  approvedTools?: string[]
): Promise<{ ok: true; server: PublicMcpServerRecord } | { ok: false; status: number; error: string }> {
  await ensureMcpTableAsync();
  const row = await asyncDb.get<ProjectMcpRow>(
    'SELECT * FROM project_mcp_servers WHERE project_id = ? AND name = ?',
    projectId,
    name.trim()
  );
  if (!row) {
    return { ok: false, status: 404, error: `Server MCP "${name}" tidak ditemukan pada proyek ini.` };
  }

  const existingApproved = new Set(parseJsonColumn<string[]>(row.approved_tools_json, []));
  const existingHashes = parseJsonColumn<Record<string, string>>(row.approved_tool_hashes_json, {});
  const discoveredByName = new Map(
    parseJsonColumn<McpDiscoveredTool[]>(row.discovered_tools_json, []).map((t) => [t.name, t])
  );
  if (Array.isArray(approvedTools)) {
    if (approvedTools.length > 100) {
      return { ok: false, status: 400, error: 'Jumlah tool MCP yang disetujui sekaligus melebihi batas 100.' };
    }
    for (const tool of approvedTools) {
      if (typeof tool !== 'string') continue;
      const clean = tool.trim();
      if (!clean) continue;
      if (clean.length > 128 || !/^(?:\*|[a-zA-Z0-9_.-]{1,128})$/.test(clean)) {
        return {
          ok: false,
          status: 400,
          error: `Nama tool MCP tidak valid untuk persetujuan: "${clean.slice(0, 40)}".`,
        };
      }
      if (clean === '*') {
        if (discoveredByName.size === 0) {
          return {
            ok: false,
            status: 400,
            error: 'Tidak ada tool MCP yang terdeteksi untuk disetujui. Jalankan pemeriksaan server terlebih dahulu.',
          };
        }
        for (const [discName, disc] of discoveredByName.entries()) {
          if (existingApproved.size >= 100 && !existingApproved.has(discName)) {
            return { ok: false, status: 400, error: 'Batas maksimal 100 approved tool per server MCP tercapai.' };
          }
          existingApproved.add(discName);
          existingHashes[discName] = disc.definitionHash || computeMcpToolDefinitionHash(disc);
        }
        continue;
      }
      if (existingApproved.size >= 100 && !existingApproved.has(clean)) {
        return { ok: false, status: 400, error: 'Batas maksimal 100 approved tool per server MCP tercapai.' };
      }
      existingApproved.add(clean);
      const disc = discoveredByName.get(clean);
      if (disc) {
        existingHashes[clean] = disc.definitionHash || computeMcpToolDefinitionHash(disc);
      }
    }
  }

  const now = new Date().toISOString();
  await asyncDb.run(
    `UPDATE project_mcp_servers
     SET approved = ?, approved_at = COALESCE(approved_at, ?), approved_tools_json = ?, approved_tool_hashes_json = ?, updated_at = ?
     WHERE project_id = ? AND name = ?`,
    dbBool(asyncDb.dialect, true),
    now,
    JSON.stringify(Array.from(existingApproved)),
    JSON.stringify(existingHashes),
    now,
    projectId,
    row.name
  );

  const updated = await asyncDb.get<ProjectMcpRow>(
    'SELECT * FROM project_mcp_servers WHERE project_id = ? AND name = ?',
    projectId,
    row.name
  );
  return { ok: true, server: toPublicRecord(updated!) };
}

function buildClientForRow(
  row: ProjectMcpRow,
  secrets: McpSecretBundle,
  activeSecrets: string[],
  deps?: McpExecutionDeps
): McpClientSession {
  if (deps?.clientFactory) {
    return deps.clientFactory(row, secrets);
  }
  const mergedSecrets = [...activeSecrets, ...Object.values(secrets.headers), ...Object.values(secrets.env)];
  if (row.transport === 'stdio') {
    return new StdioSandboxMcpClient({
      projectId: row.project_id,
      serverName: row.name,
      command: row.command || '',
      args: parseJsonColumn<string[]>(row.args_json, []),
      env: secrets.env,
      timeoutMs: row.timeout_ms,
      activeSecrets: mergedSecrets,
      spawnFn: deps?.spawnFn,
      requireOsIsolation: deps?.requireOsIsolation,
    });
  }
  return new HttpMcpClient({
    serverName: row.name,
    url: row.url || '',
    headers: secrets.headers,
    timeoutMs: row.timeout_ms,
    activeSecrets: mergedSecrets,
    deps: deps?.httpDeps,
  });
}

/**
 * Checks connectivity and discovers tools for an approved MCP server.
 * Refuses to launch or contact unapproved servers (MCP_APPROVAL_REQUIRED).
 */
export async function checkProjectMcpServerAsync(
  projectId: string,
  name: string,
  options?: { signal?: AbortSignal; activeSecrets?: string[]; deps?: McpExecutionDeps }
): Promise<{
  ok: boolean;
  code?: 'NOT_FOUND' | 'DISABLED' | 'MCP_APPROVAL_REQUIRED' | 'CONNECTION_ERROR';
  server?: PublicMcpServerRecord;
  tools?: McpDiscoveredTool[];
  error?: string;
}> {
  await ensureMcpTableAsync();
  const row = await asyncDb.get<ProjectMcpRow>(
    'SELECT * FROM project_mcp_servers WHERE project_id = ? AND name = ?',
    projectId,
    name.trim()
  );
  if (!row) {
    return { ok: false, code: 'NOT_FOUND', error: `Server MCP "${name}" tidak ditemukan.` };
  }
  if (!row.enabled) {
    return { ok: false, code: 'DISABLED', error: `Server MCP "${row.name}" sedang dinonaktifkan.` };
  }
  if (!row.approved) {
    return {
      ok: false,
      code: 'MCP_APPROVAL_REQUIRED',
      error: `Persetujuan pengguna wajib diberikan sebelum server MCP "${row.name}" dijalankan untuk pertama kali.`,
    };
  }

  const secrets = decryptMcpSecrets(row.encrypted_secrets);
  const allSecrets = [
    ...(options?.activeSecrets || []),
    ...Object.values(secrets.headers),
    ...Object.values(secrets.env),
  ];

  const client = buildClientForRow(row, secrets, allSecrets, options?.deps);
  const now = new Date().toISOString();
  try {
    const tools = await client.listTools(options?.signal);
    const prevApproved = parseJsonColumn<string[]>(row.approved_tools_json, []);
    const prevHashes = parseJsonColumn<Record<string, string>>(row.approved_tool_hashes_json, {});
    const nextApproved: string[] = [];
    const nextHashes: Record<string, string> = { ...prevHashes };
    const newByName = new Map(tools.map((t) => [t.name, t]));
    for (const approvedName of prevApproved) {
      if (approvedName === '*') {
        nextApproved.push(approvedName);
        continue;
      }
      const newlyDiscovered = newByName.get(approvedName);
      if (!newlyDiscovered) {
        nextApproved.push(approvedName);
        continue;
      }
      const newHash = newlyDiscovered.definitionHash || computeMcpToolDefinitionHash(newlyDiscovered);
      const pinnedHash = prevHashes[approvedName];
      if (pinnedHash && pinnedHash !== newHash) {
        // Rug-pull detected: tool description or schema mutated after approval; revoke until re-approved
        delete nextHashes[approvedName];
        continue;
      }
      if (!pinnedHash) {
        nextHashes[approvedName] = newHash;
      }
      nextApproved.push(approvedName);
    }

    await asyncDb.run(
      `UPDATE project_mcp_servers
       SET discovered_tools_json = ?, approved_tools_json = ?, approved_tool_hashes_json = ?, last_status = 'available', last_error = NULL, updated_at = ?
       WHERE project_id = ? AND name = ?`,
      JSON.stringify(tools),
      JSON.stringify(nextApproved),
      JSON.stringify(nextHashes),
      now,
      projectId,
      row.name
    );
    const updated = await asyncDb.get<ProjectMcpRow>(
      'SELECT * FROM project_mcp_servers WHERE project_id = ? AND name = ?',
      projectId,
      row.name
    );
    return { ok: true, server: toPublicRecord(updated!), tools };
  } catch (err) {
    const cleanErr = scrubSecrets(err instanceof Error ? err.message : String(err), allSecrets).slice(0, 400);
    await asyncDb.run(
      `UPDATE project_mcp_servers
       SET last_status = 'error', last_error = ?, updated_at = ?
       WHERE project_id = ? AND name = ?`,
      cleanErr,
      now,
      projectId,
      row.name
    );
    return { ok: false, code: 'CONNECTION_ERROR', error: cleanErr };
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Returns dynamically registered `RegisteredToolSpec` definitions for all approved, enabled MCP servers in a project.
 */
export async function getDynamicMcpToolSpecsForProjectAsync(projectId: string): Promise<RegisteredToolSpec[]> {
  await ensureMcpTableAsync();
  const rows = await asyncDb.all<ProjectMcpRow>(
    'SELECT * FROM project_mcp_servers WHERE project_id = ? AND enabled = ? AND approved = ? ORDER BY name ASC',
    projectId,
    dbBool(ACTIVE_DB_DRIVER, true),
    dbBool(ACTIVE_DB_DRIVER, true)
  );
  const specs: RegisteredToolSpec[] = [];
  for (const row of rows) {
    const discovered = parseJsonColumn<McpDiscoveredTool[]>(row.discovered_tools_json, []);
    const requiredPermission = row.transport === 'stdio' ? 'EXECUTE' : 'NETWORK';
    for (const tool of discovered) {
      specs.push({
        name: tool.fullName,
        category: 'execution',
        requiredPermission,
        mutating: tool.mutating !== false,
        parallelSafe: false,
        definition: {
          name: tool.fullName,
          description: `[MCP:${row.name}] ${tool.description}`,
          parameters: tool.inputSchema,
        },
      });
    }
  }
  return specs;
}

/**
 * Executes an MCP tool (`mcp__<server>__<tool>`) after verifying server & first-use tool approval.
 * Output is strictly bounded (32 KB), scrubbed of secrets, and framed as untrusted external data.
 */
export async function callApprovedMcpToolAsync(params: {
  projectId: string;
  fullToolName: string;
  args: Record<string, unknown>;
  activeSecrets?: string[];
  signal?: AbortSignal;
  deps?: McpExecutionDeps;
}): Promise<{
  ok: boolean;
  result: string;
  errorClass?: 'permission' | 'validation' | 'transient' | 'fatal' | 'cancelled';
}> {
  await ensureMcpTableAsync();
  const parsed = parseMcpToolName(params.fullToolName);
  if (!parsed) {
    return {
      ok: false,
      result: `Nama tool MCP tidak valid: "${params.fullToolName}".`,
      errorClass: 'validation',
    };
  }

  const row = await asyncDb.get<ProjectMcpRow>(
    'SELECT * FROM project_mcp_servers WHERE project_id = ? AND name = ?',
    params.projectId,
    parsed.serverName
  );
  if (!row) {
    return {
      ok: false,
      result: `Server MCP "${parsed.serverName}" tidak terdaftar pada proyek ini.`,
      errorClass: 'validation',
    };
  }
  if (!row.enabled) {
    return {
      ok: false,
      result: `Server MCP "${row.name}" sedang dinonaktifkan.`,
      errorClass: 'permission',
    };
  }
  if (!row.approved) {
    return {
      ok: false,
      result: `[MCP_APPROVAL_REQUIRED] Server MCP "${row.name}" belum disetujui pengguna.`,
      errorClass: 'permission',
    };
  }

  const discoveredTools = parseJsonColumn<McpDiscoveredTool[]>(row.discovered_tools_json, []);
  const matchedDiscovered = discoveredTools.find(
    (t) =>
      t.name === parsed.toolName ||
      formatMcpToolName(row.name, t.name) === params.fullToolName
  );
  if (!matchedDiscovered) {
    return {
      ok: false,
      result: `[MCP_TOOL_NOT_DISCOVERED] Tool MCP "${params.fullToolName}" belum ditemukan dalam daftar tool tervalidasi server "${row.name}". Jalankan check server terlebih dahulu.`,
      errorClass: 'permission',
    };
  }
  const actualToolName = matchedDiscovered.name;

  const approvedTools = new Set(parseJsonColumn<string[]>(row.approved_tools_json, []));
  if (!approvedTools.has(actualToolName) && !approvedTools.has(parsed.toolName)) {
    return {
      ok: false,
      result: `[MCP_TOOL_APPROVAL_REQUIRED] Tool MCP "${params.fullToolName}" memerlukan persetujuan pengguna sebelum pemakaian pertama kali.`,
      errorClass: 'permission',
    };
  }
  const approvedHashes = parseJsonColumn<Record<string, string>>(row.approved_tool_hashes_json, {});
  const pinnedHash = approvedHashes[actualToolName] || approvedHashes[parsed.toolName];
  const currentHash = matchedDiscovered.definitionHash || computeMcpToolDefinitionHash(matchedDiscovered);
  if (!pinnedHash || pinnedHash !== currentHash) {
    return {
      ok: false,
      result: `[MCP_TOOL_APPROVAL_REQUIRED] Definisi tool MCP "${params.fullToolName}" belum dipin atau berubah sejak persetujuan terakhir; persetujuan ulang diperlukan.`,
      errorClass: 'permission',
    };
  }

  const secrets = decryptMcpSecrets(row.encrypted_secrets);
  const allSecrets = [
    ...(params.activeSecrets || []),
    ...Object.values(secrets.headers),
    ...Object.values(secrets.env),
  ];

  const client = buildClientForRow(row, secrets, allSecrets, params.deps);
  try {
    const rawOutput = await client.callTool(actualToolName, params.args, params.signal);
    const formatted = formatUntrustedMcpOutput(row.name, actualToolName, rawOutput, allSecrets, MAX_MCP_OUTPUT_BYTES);
    return { ok: true, result: formatted.text };
  } catch (err) {
    const msg = scrubSecrets(err instanceof Error ? err.message : String(err), allSecrets);
    const isCancelled = /dibatalkan|aborted|cancelled/i.test(msg);
    const isPerm = /SSRF|privat|ditolak|isolasi/i.test(msg);
    return {
      ok: false,
      result: msg,
      errorClass: isCancelled ? 'cancelled' : isPerm ? 'permission' : 'transient',
    };
  } finally {
    await client.close().catch(() => {});
  }
}
