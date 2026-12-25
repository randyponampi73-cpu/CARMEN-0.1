import type {
  AgentPermissionMode,
  PermissionRiskCategory,
  StoredPermissionMode,
} from '../../src/types';

export type SandboxModeKind = 'normal' | 'container' | 'host';

export function normalizeStoredPermissionMode(raw: unknown): StoredPermissionMode {
  if (raw === 'ask' || raw === 'auto') return raw;
  return null;
}

/**
 * Default permission mode differs per sandbox mode:
 * - normal (pattern-checked sandbox): "ask" ("Tanya dulu")
 * - container / host (free modes): "auto" ("Otomatis")
 */
export function getDefaultPermissionModeForSandbox(sandboxMode: SandboxModeKind): AgentPermissionMode {
  if (sandboxMode === 'container' || sandboxMode === 'host') {
    return 'auto';
  }
  return 'ask';
}

export function resolveEffectivePermissionMode(
  stored: StoredPermissionMode,
  sandboxMode: SandboxModeKind
): AgentPermissionMode {
  return stored ?? getDefaultPermissionModeForSandbox(sandboxMode);
}

const DELETE_CMD_PATTERNS: RegExp[] = [
  /\b(?:rm|unlink|rmdir|shred|del)\b/i,
  /\bfind\b.*\s-delete\b/i,
  /\bgit\s+clean\b/i,
  /\btruncate\b/i,
];

const OUTSIDE_PROJECT_PATTERNS: RegExp[] = [
  /(^|[\s"'=/:;])(\.\.\/|\.\.\\|\/\.\.)/,
  /(^|[\s"'=])(\/(?:etc|usr|var|root|home|opt|proc|sys|dev|boot|sbin|bin|tmp)\b|~\/)/i,
  /\bcd\s+\.\.(?:\/|\s|$)/i,
];

const NETWORK_CMD_PATTERNS: RegExp[] = [
  /\b(?:curl|wget|nc|ncat|netcat|telnet|ssh|scp|sftp|rsync|ftp|dig|nslookup|ping|nmap)\b/i,
  /https?:\/\//i,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|update|upgrade|publish|login|dlx|exec)\b/i,
  /\b(?:npx|bunx)\b/i,
  /\bgit\s+(?:clone|fetch|pull|remote)\b/i,
  /\b(?:pip|pip3|apt|apt-get|apk|brew)\s+install\b/i,
];

const GIT_PUSH_PATTERN = /\bgit\s+push\b/i;

const RISK_LABEL_ID: Record<PermissionRiskCategory, string> = {
  delete: 'hapus file',
  outside_project: 'akses di luar proyek',
  network: 'akses jaringan',
  git_push: 'git push',
  free_sandbox_command: 'perintah mode bebas',
};

export function detectRiskCategoriesInCommand(cmd: string): PermissionRiskCategory[] {
  const categories: PermissionRiskCategory[] = [];
  if (DELETE_CMD_PATTERNS.some((re) => re.test(cmd))) categories.push('delete');
  if (OUTSIDE_PROJECT_PATTERNS.some((re) => re.test(cmd))) categories.push('outside_project');
  if (NETWORK_CMD_PATTERNS.some((re) => re.test(cmd))) categories.push('network');
  if (GIT_PUSH_PATTERN.test(cmd)) categories.push('git_push');
  return categories;
}

export interface ToolPermissionEvaluation {
  requiresApproval: boolean;
  riskCategories: PermissionRiskCategory[];
  reason: string;
  command?: string;
}

/**
 * Evaluates whether a tool call requires explicit user approval under the active
 * permission mode and sandbox mode.
 *
 * Mandatory confirmation exceptions (turning network toggle Off -> On and enabling
 * CARMEN_SANDBOX_FREE=host) are enforced at their dedicated server boundaries and
 * are never bypassed even when effectiveMode === 'auto'.
 */
export function evaluateToolPermissionRequirement(params: {
  toolName: string;
  args: Record<string, unknown>;
  effectiveMode: AgentPermissionMode;
  sandboxMode: SandboxModeKind;
}): ToolPermissionEvaluation {
  const { toolName, args, effectiveMode, sandboxMode } = params;

  if (effectiveMode === 'auto') {
    return { requiresApproval: false, riskCategories: [], reason: '' };
  }

  if (toolName === 'delete_file') {
    const filePath = String(args.path || '').trim();
    return {
      requiresApproval: true,
      riskCategories: ['delete'],
      reason: `Menghapus file "${filePath || '(tanpa nama)'}" memerlukan izin pengguna.`,
    };
  }

  if (toolName === 'install_dependencies') {
    const pkgs = String(args.packages || '').trim();
    return {
      requiresApproval: true,
      riskCategories: ['network'],
      command: pkgs ? `npm install ${pkgs}` : 'npm install',
      reason: 'Menginstal dependensi mengakses jaringan dan memerlukan izin pengguna.',
    };
  }

  if (toolName === 'web_fetch' || toolName === 'web_search') {
    return {
      requiresApproval: true,
      riskCategories: ['network'],
      reason: 'Akses jaringan eksternal melalui tool web memerlukan izin pengguna.',
    };
  }

  if (toolName === 'run_command') {
    const cmd = String(args.cmd || args.command || '').trim();
    if (!cmd) {
      return { requiresApproval: false, riskCategories: [], reason: '' };
    }
    const detected = detectRiskCategoriesInCommand(cmd);

    // In free container/host mode, command text cannot reliably classify risk
    // (e.g., node script.js can do anything). Manual "Tanya dulu" applies to ALL run_command calls.
    if (sandboxMode === 'container' || sandboxMode === 'host') {
      const riskCategories: PermissionRiskCategory[] = ['free_sandbox_command', ...detected];
      const extraNote =
        detected.length > 0
          ? ` Terdeteksi indikasi: ${detected.map((c) => RISK_LABEL_ID[c]).join(', ')}.`
          : '';
      return {
        requiresApproval: true,
        riskCategories,
        command: cmd,
        reason: `Mode izin "Tanya dulu" aktif di mode sandbox bebas (${sandboxMode}), sehingga setiap perintah wajib mendapat persetujuan pengguna.${extraNote}`,
      };
    }

    if (detected.length > 0) {
      return {
        requiresApproval: true,
        riskCategories: detected,
        command: cmd,
        reason: `Perintah terdeteksi berisiko (${detected.map((c) => RISK_LABEL_ID[c]).join(', ')}) dan memerlukan izin pengguna.`,
      };
    }
  }

  return { requiresApproval: false, riskCategories: [], reason: '' };
}
