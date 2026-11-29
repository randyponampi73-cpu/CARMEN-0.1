import type { SkillToolPermission } from './toolRegistry';
import type { ProviderHealthMonitor, RouteCandidate } from './router';
import { makeCredentialFingerprint, providerHealthMonitor } from './router';

export type EngineeringRole =
  | 'product_architect'
  | 'frontend_engineer'
  | 'backend_engineer'
  | 'database_engineer'
  | 'security_engineer'
  | 'qa_engineer'
  | 'debugger'
  | 'devops_engineer';

export type RoleModelTierPreference = 'reasoning_heavy' | 'coding_balanced' | 'fast_verify';

export interface EngineeringRoleSpec {
  role: EngineeringRole;
  title: string;
  responsibilities: string[];
  promptDirective: string;
  preferredTools: string[];
  allowedPermissions: SkillToolPermission[];
  modelPreference: RoleModelTierPreference;
  requiresTools: boolean;
}

export const ENGINEERING_ROLES: Record<EngineeringRole, EngineeringRoleSpec> = {
  product_architect: {
    role: 'product_architect',
    title: 'Product Architect',
    responsibilities: [
      'Translate business requirements into a coherent PRD and modular architecture',
      'Select only runtime-verified dependencies compatible with CARMEN Node 22 + SQLite sandbox',
      'Decompose large systems into non-overlapping modules with explicit contracts and ADRs',
    ],
    promptDirective:
      'ROLE: Product Architect. Fokus pada dekomposisi modul yang koheren, kontrak API/skema yang eksplisit, batas tanggung jawab antar modul, dan pencatatan keputusan arsitektur (ADR).',
    preferredTools: ['list_files', 'read_file', 'search_files', 'query_code_index', 'inspect_dependencies', 'update_project_memory'],
    allowedPermissions: ['READ', 'WRITE'],
    modelPreference: 'reasoning_heavy',
    requiresTools: false,
  },
  database_engineer: {
    role: 'database_engineer',
    title: 'Database Engineer',
    responsibilities: [
      'Design normalized relational schemas with foreign keys, constraints, and indexes',
      'Author safe additive migrations (CREATE TABLE IF NOT EXISTS, idempotent alters)',
      'Verify schema compatibility with node:sqlite and multi-tenant isolation keys',
    ],
    promptDirective:
      'ROLE: Database Engineer. Rancang skema relasional yang bersih dengan foreign key, indeks, isolasi tenant_id bila multi-tenant, dan migrasi aditif aman tanpa DROP destruktif. Verifikasi via check_migrations dan validate_project.',
    preferredTools: ['read_file', 'write_file', 'edit_file', 'query_code_index', 'check_migrations', 'run_command', 'validate_project'],
    allowedPermissions: ['READ', 'WRITE', 'DATABASE', 'EXECUTE'],
    modelPreference: 'coding_balanced',
    requiresTools: true,
  },
  backend_engineer: {
    role: 'backend_engineer',
    title: 'Backend Engineer',
    responsibilities: [
      'Implement modular Node/TypeScript REST APIs, domain services, and business logic',
      'Enforce server-side input validation, structured error codes, and transactional integrity',
      'Expose /api/health and keep files focused (~300 lines per module)',
    ],
    promptDirective:
      'ROLE: Backend Engineer. Implementasikan layanan bisnis dan endpoint REST modular di server/* memakai node:sqlite dan validasi input ketat. Hindari native C++ addon. Pastikan /api/health aktif.',
    preferredTools: ['list_files', 'read_file', 'write_file', 'edit_file', 'query_code_index', 'inspect_runtime', 'run_tests', 'build_project'],
    allowedPermissions: ['READ', 'WRITE', 'DATABASE', 'EXECUTE'],
    modelPreference: 'coding_balanced',
    requiresTools: true,
  },
  frontend_engineer: {
    role: 'frontend_engineer',
    title: 'Frontend Engineer',
    responsibilities: [
      'Build modular responsive React/HTML/CSS UI modules connected to real backend APIs',
      'Handle loading, error, empty states, form validation, and role-based UI views',
      'Ensure accessible controls and zero dead buttons',
    ],
    promptDirective:
      'ROLE: Frontend Engineer. Bangun antarmuka modular dan responsif yang terhubung ke endpoint ./api/* aktual, lengkap dengan state loading/error/empty dan validasi klien.',
    preferredTools: ['list_files', 'read_file', 'write_file', 'edit_file', 'query_code_index', 'build_project', 'validate_project', 'inspect_runtime'],
    allowedPermissions: ['READ', 'WRITE', 'EXECUTE'],
    modelPreference: 'coding_balanced',
    requiresTools: true,
  },
  security_engineer: {
    role: 'security_engineer',
    title: 'Security Engineer',
    responsibilities: [
      'Implement scrypt password hashing (node:crypto), HMAC/HttpOnly auth, and RBAC guards',
      'Audit tenant ownership boundaries, SQL parameterization, and secret scrubbing',
      'Eliminate injection, broken access control, and privilege escalation paths',
    ],
    promptDirective:
      'ROLE: Security Engineer. Terapkan autentikasi (node:crypto scrypt + timingSafeEqual), RBAC, isolasi kepemilikan tenant di setiap query, query berparameter, dan pastikan nol rahasia hardcoded.',
    preferredTools: ['read_file', 'search_files', 'query_code_index', 'write_file', 'edit_file', 'validate_project', 'run_tests'],
    allowedPermissions: ['READ', 'WRITE', 'EXECUTE'],
    modelPreference: 'reasoning_heavy',
    requiresTools: true,
  },
  qa_engineer: {
    role: 'qa_engineer',
    title: 'QA Engineer',
    responsibilities: [
      'Author real unit and HTTP integration tests using node:test and node:assert/strict',
      'Verify business rules, authorization denials (401/403), cross-tenant isolation, and edge cases',
      'Execute validate_project, build_project, and run_tests with zero hidden failures',
    ],
    promptDirective:
      'ROLE: QA Engineer. Tulis dan jalankan pengujian nyata (node:test) untuk integrasi API, aturan bisnis, RBAC 401/403, dan regresi. Jangan pernah memalsukan PASS atau menyembunyikan kegagalan.',
    preferredTools: ['read_file', 'write_file', 'edit_file', 'query_code_index', 'run_tests', 'build_project', 'validate_project', 'inspect_runtime', 'read_logs'],
    allowedPermissions: ['READ', 'WRITE', 'EXECUTE'],
    modelPreference: 'fast_verify',
    requiresTools: true,
  },
  debugger: {
    role: 'debugger',
    title: 'Debugger',
    responsibilities: [
      'Inspect failing stack traces, compiler diagnostics, and runtime logs to find root cause',
      'Apply minimal surgical patches without blind whole-file rewrites',
      'Verify targeted test and full regression suite before preserving any fix',
    ],
    promptDirective:
      'ROLE: Debugger. Inspeksi stack trace, log, dan baris kode sumber yang gagal untuk menentukan akar masalah. Terapkan patch minimal dengan edit_file lalu verifikasi ulang dengan uji target dan regresi.',
    preferredTools: ['read_file', 'search_files', 'query_code_index', 'read_logs', 'inspect_runtime', 'edit_file', 'run_tests', 'build_project', 'rollback_checkpoint'],
    allowedPermissions: ['READ', 'WRITE', 'EXECUTE'],
    modelPreference: 'reasoning_heavy',
    requiresTools: true,
  },
  devops_engineer: {
    role: 'devops_engineer',
    title: 'DevOps Engineer',
    responsibilities: [
      'Verify build reproducibility, package.json scripts, healthchecks, and environment templates',
      'Validate clean exportable artifacts (ZIP / Dockerfile / docker-compose) without secret leaks',
      'Enforce explicit authorization before any external deployment',
    ],
    promptDirective:
      'ROLE: DevOps Engineer. Pastikan build produksi lulus, .env.example lengkap tanpa nilai rahasia, endpoint /api/health valid, dan artefak rilis bersih. Jangan pernah melakukan deploy eksternal tanpa kredensial dan otorisasi eksplisit.',
    preferredTools: ['read_file', 'write_file', 'edit_file', 'inspect_dependencies', 'build_project', 'validate_project', 'inspect_runtime', 'workspace_diff'],
    allowedPermissions: ['READ', 'WRITE', 'EXECUTE', 'DEPLOY'],
    modelPreference: 'fast_verify',
    requiresTools: true,
  },
};

export function getEngineeringRoleSpec(role: EngineeringRole): EngineeringRoleSpec {
  return ENGINEERING_ROLES[role];
}

export function listEngineeringRoles(): EngineeringRoleSpec[] {
  return Object.values(ENGINEERING_ROLES);
}

/**
 * Selects the strongest available model route for a specialized engineering role using
 * only actually configured/available candidates and real provider health cooldowns.
 */
export function selectModelRouteForRole(params: {
  role: EngineeringRole;
  candidates: RouteCandidate[];
  health?: ProviderHealthMonitor;
  nowMs?: number;
}): RouteCandidate | null {
  const { role, candidates, health = providerHealthMonitor, nowMs = Date.now() } = params;
  const spec = ENGINEERING_ROLES[role];
  const valid = candidates.filter((c) => Boolean(c.adapterConfig.apiKey && c.modelId.trim()));
  if (valid.length === 0) return null;

  const scored = valid.map((candidate, index) => {
    const fp = makeCredentialFingerprint(candidate.adapterConfig);
    const inCooldown = health.isInCooldown(candidate.adapterConfig.provider, candidate.modelId, nowMs, fp);
    const entry = health.getEntry(candidate.adapterConfig.provider, candidate.modelId, fp);
    const ctx = typeof candidate.maxContext === 'number' ? candidate.maxContext : 64_000;
    const lowerModel = candidate.modelId.toLowerCase();

    let score = 0;
    if (inCooldown) score -= 200;
    if (spec.requiresTools && candidate.supportsTools === false) score -= 120;
    if (spec.requiresTools && candidate.supportsTools === true) score += 25;

    if (spec.modelPreference === 'reasoning_heavy') {
      if (ctx >= 128_000) score += 30;
      else if (ctx >= 64_000) score += 15;
      if (/(opus|sonnet|gpt-4\.1|gpt-5|o1|o3|o4|gemini-2\.5-pro|gemini-3|deepseek-r1|r1)/i.test(lowerModel)) {
        score += 20;
      }
    } else if (spec.modelPreference === 'coding_balanced') {
      if (ctx >= 64_000) score += 20;
      if (/(sonnet|coder|codex|gpt-4|gpt-5|gemini-2\.5|flash|qwen)/i.test(lowerModel)) {
        score += 12;
      }
    } else {
      // fast_verify: prefer low-latency healthy models
      if (entry && entry.avgLatencyMs > 0 && entry.avgLatencyMs < 4000) score += 15;
      if (/(flash|mini|haiku|small|fast|instant)/i.test(lowerModel)) score += 10;
    }

    if (entry && entry.consecutiveFailures > 0) {
      score -= Math.min(40, entry.consecutiveFailures * 12);
    }
    if (typeof candidate.priority === 'number') {
      score += Math.max(-20, Math.min(20, 10 - candidate.priority));
    }
    // Gentle tie-breaker preserving caller's primary ordering when scores tie
    score -= index * 0.5;
    return { candidate, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.candidate ?? valid[0];
}

export interface SharedRoleContext {
  role: EngineeringRole;
  workflowObjective: string;
  stage: string;
  taskTitle: string;
  taskDescription: string;
  ownedFiles: string[];
  acceptanceCriteria: string[];
  completedTaskSummaries: string[];
  relevantContextMarkdown?: string;
}

export function formatRoleContextForPrompt(ctx: SharedRoleContext): string {
  const spec = ENGINEERING_ROLES[ctx.role];
  const lines: string[] = [
    spec.promptDirective,
    `Workflow Stage: ${ctx.stage} | Tugas Aktif: ${ctx.taskTitle}`,
    `Tujuan Proyek: ${ctx.workflowObjective.slice(0, 220)}`,
  ];
  if (ctx.taskDescription.trim()) {
    lines.push(`Detail Tugas: ${ctx.taskDescription.slice(0, 500)}`);
  }
  if (ctx.ownedFiles.length > 0) {
    lines.push(`File Milik Tugas Ini (fokuskan modifikasi pada daftar ini): ${ctx.ownedFiles.join(', ')}`);
  }
  if (ctx.acceptanceCriteria.length > 0) {
    lines.push('Kriteria Penerimaan Tugas:');
    for (const ac of ctx.acceptanceCriteria.slice(0, 6)) {
      lines.push(`- ${ac}`);
    }
  }
  if (ctx.completedTaskSummaries.length > 0) {
    lines.push('Konteks Tugas Sebelumnya yang Selesai:');
    for (const s of ctx.completedTaskSummaries.slice(-6)) {
      lines.push(`- ${s}`);
    }
  }
  if (ctx.relevantContextMarkdown && ctx.relevantContextMarkdown.trim()) {
    lines.push(ctx.relevantContextMarkdown.trim());
  }
  return lines.join('\n');
}
