import { isSensitiveHostResourcePath, validateCustomBaseUrl, validateProviderExtraHeaders } from '../security';

export const MAX_MCP_SERVERS_PER_PROJECT = 5;
export const DEFAULT_MCP_TIMEOUT_MS = 15_000;
export const MIN_MCP_TIMEOUT_MS = 1_000;
export const MAX_MCP_TIMEOUT_MS = 60_000;
export const MAX_MCP_OUTPUT_BYTES = 32 * 1024; // 32 KB
export const MAX_MCP_DISCOVERED_TOOLS = 40;
export const MCP_TOOL_PREFIX = 'mcp__';

export type McpTransportType = 'stdio' | 'sse' | 'streamable-http';

export interface McpServerConfigInput {
  name: string;
  transport: McpTransportType;
  enabled?: boolean;
  // For sse / streamable-http
  url?: string;
  headers?: Record<string, string>;
  // For stdio (executed strictly inside Carmen sandbox)
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface McpDiscoveredTool {
  name: string;
  fullName: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, { type: string; description: string }>;
    required: string[];
  };
  mutating: boolean;
  definitionHash?: string;
}

export interface PublicMcpServerRecord {
  id: string;
  projectId: string;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  url: string | null;
  command: string | null;
  args: string[];
  headerKeys: string[];
  envKeys: string[];
  timeoutMs: number;
  approved: boolean;
  approvedAt: string | null;
  approvedTools: string[];
  discoveredTools: McpDiscoveredTool[];
  lastStatus: 'untested' | 'available' | 'error';
  lastError: string | null;
  updatedAt: string;
}

export interface McpSecretBundle {
  headers: Record<string, string>;
  env: Record<string, string>;
}

const MCP_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

/**
 * Only safe runtimes allowed inside Carmen's isolated sandbox for MCP stdio servers.
 * Arbitrary shells, network tools, and host binaries are strictly forbidden.
 */
const ALLOWED_STDIO_COMMANDS = new Set(['node', 'npx', 'python3', 'python']);

const FORBIDDEN_STDIO_SHELL_CHARS = /[;&|`$<>()\r\n\0\\]/;

const FORBIDDEN_STDIO_ARG_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-r',
  '--require',
  '-m',
  '--import',
  '--loader',
  '--experimental-loader',
  '--experimental-policy',
  '--experimental-vm-modules',
  '--inspect',
  '--inspect-brk',
  '--inspect-port',
  '--inspect-wait',
  '--env-file',
  '--env-file-if-exists',
  '--openssl-config',
  '--icu-data-dir',
  '--redirect-warnings',
  '--diagnostic-dir',
  '--cpu-prof-dir',
  '--heap-prof-dir',
  '--watch',
  '--test-reporter',
  '--input-type',
  '--call',
  '-c',
  '--package',
  '--shell',
  '--run',
]);

const FORBIDDEN_STDIO_ENV_PREFIXES = [
  'LD_',
  'NODE_',
  'NPM_CONFIG_',
  'DYLD_',
  'PYTHON',
  'BASH_',
  'ENV',
  'SHELL',
  'IFS',
  'GIT_',
  'SSL_',
  'OPENSSL_',
  'XDG_',
];
const FORBIDDEN_STDIO_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'TMPDIR',
  'TMP',
  'TEMP',
  'GCONV_PATH',
  'OPENSSL_CONF',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'CARMEN_MASTER_KEY',
  'ENCRYPTION_SECRET',
  'SESSION_SECRET',
  'DATABASE_URL',
  'DIRECT_URL',
  'REDIS_URL',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
]);

export function isValidMcpIdentifier(name: string): boolean {
  const clean = name.trim();
  return MCP_IDENTIFIER_RE.test(clean) && !clean.includes('__') && !clean.endsWith('_');
}

export function formatMcpToolName(serverName: string, toolName: string): string {
  const safeServer = serverName.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeTool = toolName.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${MCP_TOOL_PREFIX}${safeServer}__${safeTool}`;
}

export function parseMcpToolName(fullName: string): { serverName: string; toolName: string } | null {
  const trimmed = fullName.trim();
  if (!trimmed.startsWith(MCP_TOOL_PREFIX)) return null;
  const rest = trimmed.slice(MCP_TOOL_PREFIX.length);
  const sep = rest.indexOf('__');
  if (sep <= 0 || sep + 2 >= rest.length) return null;
  const serverName = rest.slice(0, sep);
  const toolName = rest.slice(sep + 2);
  if (!isValidMcpIdentifier(serverName) || !/^[a-zA-Z0-9_.-]{1,64}$/.test(toolName)) return null;
  return { serverName, toolName };
}

export function clampMcpTimeoutMs(raw?: unknown): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_MCP_TIMEOUT_MS;
  return Math.max(MIN_MCP_TIMEOUT_MS, Math.min(MAX_MCP_TIMEOUT_MS, Math.floor(num)));
}

export function validateMcpStdioConfig(params: {
  command?: unknown;
  args?: unknown;
  env?: unknown;
}): {
  valid: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  error?: string;
} {
  const cmd = typeof params.command === 'string' ? params.command.trim() : '';
  if (!cmd) {
    return { valid: false, error: 'Perintah stdio MCP wajib diisi.' };
  }
  if (cmd.includes('/') || cmd.includes('\\') || FORBIDDEN_STDIO_SHELL_CHARS.test(cmd)) {
    return { valid: false, error: `Perintah stdio MCP "${cmd.slice(0, 40)}" mengandung path atau karakter shell terlarang.` };
  }
  if (!ALLOWED_STDIO_COMMANDS.has(cmd)) {
    return {
      valid: false,
      error: `Perintah stdio MCP "${cmd}" ditolak. Hanya runtime sandbox yang diizinkan: ${Array.from(ALLOWED_STDIO_COMMANDS).join(', ')}.`,
    };
  }

  const rawArgs = params.args === undefined ? [] : params.args;
  if (!Array.isArray(rawArgs) || rawArgs.length > 20) {
    return { valid: false, error: 'Argumen stdio MCP harus berupa array string (maks 20 argumen).' };
  }
  const cleanArgs: string[] = [];
  for (const item of rawArgs) {
    if (typeof item !== 'string') {
      return { valid: false, error: 'Setiap argumen stdio MCP harus berupa string.' };
    }
    const arg = item.trim();
    if (!arg || arg.length > 256) {
      return { valid: false, error: 'Argumen stdio MCP kosong atau terlalu panjang (maks 256 karakter).' };
    }
    if (FORBIDDEN_STDIO_SHELL_CHARS.test(arg)) {
      return { valid: false, error: `Argumen stdio MCP "${arg.slice(0, 40)}" mengandung karakter shell berbahaya.` };
    }
    const normSlashArg = arg.replace(/^\/+/, '/');
    const eqIdx = normSlashArg.indexOf('=');
    const rhsArg = eqIdx >= 0 ? normSlashArg.slice(eqIdx + 1).replace(/^\/+/, '/') : '';
    if (
      arg.includes('..') ||
      normSlashArg.startsWith('/') ||
      rhsArg.startsWith('/') ||
      /^\/(?:etc|proc|sys|dev|root|var\/run|home)\b/i.test(normSlashArg) ||
      isSensitiveHostResourcePath(normSlashArg) ||
      (rhsArg ? isSensitiveHostResourcePath(rhsArg) : false)
    ) {
      return { valid: false, error: `Argumen stdio MCP "${arg.slice(0, 40)}" ditolak karena mencoba mengakses path host sensitif atau path absolut.` };
    }
    const rawFlagHead = arg.split('=')[0];
    const flagHead = rawFlagHead.toLowerCase();
    const isForbiddenShortCluster = /^-[a-zA-Z]*[eprcmEPRCM]/.test(rawFlagHead);
    if (FORBIDDEN_STDIO_ARG_FLAGS.has(flagHead) || isForbiddenShortCluster) {
      return { valid: false, error: `Flag stdio MCP "${flagHead}" dilarang demi keamanan sandbox.` };
    }
    if (/^(?:https?|file|git|ssh|ftp):\/\//i.test(arg)) {
      return { valid: false, error: `Argumen URL eksternal "${arg.slice(0, 40)}" tidak diizinkan pada perintah stdio MCP.` };
    }
    cleanArgs.push(arg);
  }

  const cleanEnv: Record<string, string> = {};
  if (params.env !== undefined && params.env !== null) {
    if (typeof params.env !== 'object' || Array.isArray(params.env)) {
      return { valid: false, error: 'env MCP harus berupa objek key-value string.' };
    }
    const entries = Object.entries(params.env as Record<string, unknown>);
    if (entries.length > 16) {
      return { valid: false, error: 'Maksimal 16 variabel env per server MCP.' };
    }
    for (const [rawKey, rawVal] of entries) {
      const key = rawKey.trim();
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key)) {
        return { valid: false, error: `Nama variabel env MCP "${key.slice(0, 32)}" tidak valid.` };
      }
      if (
        FORBIDDEN_STDIO_ENV_KEYS.has(key) ||
        FORBIDDEN_STDIO_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
      ) {
        return { valid: false, error: `Variabel env terproteksi "${key}" ditolak untuk server MCP.` };
      }
      if (typeof rawVal !== 'string' || /[\r\n\0]/.test(rawVal) || rawVal.length > 4096) {
        return { valid: false, error: `Nilai env MCP untuk "${key}" tidak valid atau terlalu panjang.` };
      }
      cleanEnv[key] = rawVal;
    }
  }

  return { valid: true, command: cmd, args: cleanArgs, env: cleanEnv };
}

export function validateMcpServerConfigInput(input: unknown): {
  valid: boolean;
  normalized?: {
    name: string;
    transport: McpTransportType;
    enabled: boolean;
    url: string | null;
    command: string | null;
    args: string[];
    headers: Record<string, string>;
    env: Record<string, string>;
    timeoutMs: number;
  };
  error?: string;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, error: 'Konfigurasi server MCP harus berupa objek JSON.' };
  }
  const rec = input as Record<string, unknown>;
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  if (!isValidMcpIdentifier(name)) {
    return {
      valid: false,
      error: 'Nama server MCP harus 1–48 karakter alfanumerik, "_" atau "-" dan diawali huruf/angka.',
    };
  }

  const transport = rec.transport;
  if (transport !== 'stdio' && transport !== 'sse' && transport !== 'streamable-http') {
    return { valid: false, error: 'Transport MCP harus salah satu dari: stdio, sse, atau streamable-http.' };
  }

  const enabled = rec.enabled !== false;
  const timeoutMs = clampMcpTimeoutMs(rec.timeoutMs);

  if (transport === 'stdio') {
    const check = validateMcpStdioConfig({ command: rec.command, args: rec.args, env: rec.env });
    if (!check.valid || !check.command) {
      return { valid: false, error: check.error || 'Konfigurasi stdio MCP tidak valid.' };
    }
    return {
      valid: true,
      normalized: {
        name,
        transport,
        enabled,
        url: null,
        command: check.command,
        args: check.args || [],
        headers: {},
        env: check.env || {},
        timeoutMs,
      },
    };
  }

  // sse or streamable-http: strictly public HTTPS via validateCustomBaseUrl (SSRF-safe)
  const rawUrl = typeof rec.url === 'string' ? rec.url.trim() : '';
  const urlCheck = validateCustomBaseUrl(rawUrl);
  if (!urlCheck.valid || !urlCheck.normalized) {
    return { valid: false, error: urlCheck.error || 'URL server MCP ditolak oleh kebijakan SSRF.' };
  }

  const headerCheck = validateProviderExtraHeaders(rec.headers);
  if (!headerCheck.valid) {
    return { valid: false, error: headerCheck.error || 'Header MCP tidak valid.' };
  }

  return {
    valid: true,
    normalized: {
      name,
      transport,
      enabled,
      url: urlCheck.normalized,
      command: null,
      args: [],
      headers: headerCheck.normalized || {},
      env: {},
      timeoutMs,
    },
  };
}
