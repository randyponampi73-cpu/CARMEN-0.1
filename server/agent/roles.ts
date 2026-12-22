import crypto from 'node:crypto';
import type { AdapterToolDefinition } from '../providers/types';
import { normalizeProjectPath, scrubSecrets } from '../security';
import {
  CANONICAL_AGENT_TOOLS,
  getRegisteredTool,
  resolveToolNamesForSkill,
  type RegisteredToolSpec,
  type SkillToolPermission,
} from './toolRegistry';
import { DEFAULT_MAX_WEB_CALLS_PER_STATE } from './webTools';
import type { ProviderHealthMonitor, RouteCandidate } from './router';
import { makeCredentialFingerprint, providerHealthMonitor } from './router';
import type { EngineeringWorkflowState, WorkflowClassification } from './workflowTypes';

export type EngineeringRole =
  | 'product_architect'
  | 'research_engineer'
  | 'frontend_engineer'
  | 'backend_engineer'
  | 'database_engineer'
  | 'security_engineer'
  | 'qa_engineer'
  | 'debugger'
  | 'performance_engineer'
  | 'integration_engineer'
  | 'code_reviewer'
  | 'devops_engineer';

export type RoleModelTierPreference = 'reasoning_heavy' | 'coding_balanced' | 'fast_verify';

export interface EngineeringRoleSpec {
  role: EngineeringRole;
  title: string;
  responsibilities: string[];
  promptDirective: string;
  preferredTools: string[];
  allowedTools: string[];
  deniedTools: string[];
  allowedPermissions: SkillToolPermission[];
  canMutateFiles: boolean;
  writablePathPatterns?: string[];
  restrictedPathPatterns?: string[];
  defaultWorkflowStates: EngineeringWorkflowState[];
  maxToolCallsPerState: number;
  maxWebCallsPerState: number;
  modelPreference: RoleModelTierPreference;
  requiresTools: boolean;
}

const WEB_NETWORK_TOOLS = new Set(['web_search', 'web_fetch']);

const FILE_MUTATING_TOOLS = new Set([
  'write_file',
  'edit_file',
  'delete_file',
  'create_directory',
  'rollback_checkpoint',
]);

const PATH_REQUIRED_MUTATING_TOOLS = new Set([
  'write_file',
  'edit_file',
  'delete_file',
  'create_directory',
]);

const MUTATION_ALLOWED_STATES = new Set<EngineeringWorkflowState>([
  'IMPLEMENTATION',
  'TOOL_EXECUTION',
]);

const VALID_WORKFLOW_STATES = new Set<EngineeringWorkflowState>([
  'REQUEST_RECEIVED',
  'REQUEST_UNDERSTANDING',
  'PROJECT_INSPECTION',
  'CONTEXT_RETRIEVAL',
  'REQUIREMENTS_ANALYSIS',
  'ENGINEERING_PLANNING',
  'PLAN_VALIDATION',
  'IMPLEMENTATION',
  'TOOL_EXECUTION',
  'BUILD_VERIFICATION',
  'TEST_VERIFICATION',
  'SECURITY_REVIEW',
  'REGRESSION_REVIEW',
  'RESULT_REPORTING',
]);

export const ENGINEERING_ROLES: Record<EngineeringRole, EngineeringRoleSpec> = {
  product_architect: {
    role: 'product_architect',
    title: 'Product Architect',
    responsibilities: [
      'Translate business requirements into a coherent PRD and modular architecture',
      'Select only runtime-verified dependencies compatible with CARMEN Node 22 + PostgreSQL sandbox',
      'Decompose large systems into non-overlapping modules with explicit contracts and ADRs',
    ],
    promptDirective:
      'ROLE: Product Architect. Fokus pada dekomposisi modul yang koheren, kontrak API/skema yang eksplisit, batas tanggung jawab antar modul, dan pencatatan keputusan arsitektur (ADR). Dilarang memodifikasi file kode aplikasi secara langsung.',
    preferredTools: ['list_files', 'read_file', 'search_files', 'query_code_index', 'inspect_dependencies', 'update_project_memory'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'inspect_dependencies',
      'inspect_runtime',
      'workspace_diff',
      'validate_project',
      'read_logs',
      'update_project_memory',
      'web_search',
      'web_fetch',
    ],
    deniedTools: [
      'write_file',
      'edit_file',
      'delete_file',
      'create_directory',
      'run_command',
      'install_dependencies',
      'rollback_checkpoint',
    ],
    allowedPermissions: ['READ', 'WRITE', 'NETWORK'],
    canMutateFiles: false,
    defaultWorkflowStates: [
      'REQUEST_RECEIVED',
      'REQUEST_UNDERSTANDING',
      'PROJECT_INSPECTION',
      'CONTEXT_RETRIEVAL',
      'REQUIREMENTS_ANALYSIS',
      'ENGINEERING_PLANNING',
      'PLAN_VALIDATION',
      'RESULT_REPORTING',
    ],
    maxToolCallsPerState: 12,
    maxWebCallsPerState: DEFAULT_MAX_WEB_CALLS_PER_STATE,
    modelPreference: 'reasoning_heavy',
    requiresTools: false,
  },
  database_engineer: {
    role: 'database_engineer',
    title: 'Database Engineer',
    responsibilities: [
      'Design normalized relational schemas with foreign keys, constraints, and indexes',
      'Author safe additive migrations (CREATE TABLE IF NOT EXISTS, idempotent alters)',
      'Verify schema compatibility with PostgreSQL 16+ (tenant_<projectId> schemas) and multi-tenant isolation keys',
    ],
    promptDirective:
      'ROLE: Database Engineer. Rancang skema relasional PostgreSQL 16+ yang bersih dengan foreign key, indeks, isolasi tenant_id bila multi-tenant, dan migrasi aditif aman tanpa DROP destruktif. Gunakan write_file hanya untuk file baru (pecah modul >~250 baris) dan WAJIB gunakan edit_file dengan patch minimal untuk file yang sudah ada. Verifikasi via check_migrations dan validate_project.',
    preferredTools: ['read_file', 'write_file', 'edit_file', 'query_code_index', 'check_migrations', 'run_command', 'validate_project'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'write_file',
      'edit_file',
      'create_directory',
      'check_migrations',
      'validate_project',
      'run_tests',
      'build_project',
      'run_command',
      'workspace_diff',
      'read_logs',
      'inspect_runtime',
    ],
    deniedTools: ['delete_file', 'install_dependencies', 'rollback_checkpoint', 'web_search', 'web_fetch'],
    allowedPermissions: ['READ', 'WRITE', 'DATABASE', 'EXECUTE'],
    canMutateFiles: true,
    restrictedPathPatterns: [
      '^(?:Dockerfile|docker-compose.*\\.ya?ml|Caddyfile|\\.github/workflows/)',
      '^src/components/',
    ],
    defaultWorkflowStates: ['IMPLEMENTATION', 'TOOL_EXECUTION'],
    maxToolCallsPerState: 20,
    maxWebCallsPerState: 0,
    modelPreference: 'coding_balanced',
    requiresTools: true,
  },
  backend_engineer: {
    role: 'backend_engineer',
    title: 'Backend Engineer',
    responsibilities: [
      'Implement modular Node/TypeScript REST APIs, domain services, and business logic',
      'Enforce server-side input validation, structured error codes, and transactional integrity',
      'Use write_file for new modular files (~250 lines max) and edit_file for minimal surgical patches on existing files',
    ],
    promptDirective:
      'ROLE: Backend Engineer. Implementasikan layanan bisnis dan endpoint REST modular di server/* memakai PostgreSQL 16+ (`pg` Pool + `DATABASE_URL` + `PG_TENANT_SCHEMA`) dan validasi input ketat. Gunakan write_file hanya untuk file baru (pecah modul bila >~250 baris) dan WAJIB gunakan edit_file dengan patch minimal untuk mengubah file yang sudah ada. Hindari native C++ addon. Pastikan /api/health aktif.',
    preferredTools: ['list_files', 'read_file', 'edit_file', 'write_file', 'query_code_index', 'inspect_runtime', 'run_tests', 'build_project'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'write_file',
      'edit_file',
      'delete_file',
      'create_directory',
      'inspect_dependencies',
      'inspect_runtime',
      'workspace_diff',
      'read_logs',
      'validate_project',
      'check_migrations',
      'run_tests',
      'build_project',
      'run_command',
      'web_search',
      'web_fetch',
    ],
    deniedTools: ['rollback_checkpoint'],
    allowedPermissions: ['READ', 'WRITE', 'DATABASE', 'EXECUTE', 'NETWORK'],
    canMutateFiles: true,
    restrictedPathPatterns: ['^(?:Dockerfile|docker-compose.*\\.ya?ml|Caddyfile|\\.github/workflows/)'],
    defaultWorkflowStates: ['IMPLEMENTATION', 'TOOL_EXECUTION'],
    maxToolCallsPerState: 25,
    maxWebCallsPerState: DEFAULT_MAX_WEB_CALLS_PER_STATE,
    modelPreference: 'coding_balanced',
    requiresTools: true,
  },
  frontend_engineer: {
    role: 'frontend_engineer',
    title: 'Frontend Engineer',
    responsibilities: [
      'Build modular responsive React/HTML/CSS UI modules (~250 lines max per file) connected to real backend APIs',
      'Use edit_file for targeted surgical updates on existing components and write_file only for new files',
      'Handle loading, error, empty states, form validation, and accessible controls with zero dead buttons',
    ],
    promptDirective:
      'ROLE: Frontend Engineer. Bangun antarmuka modular dan responsif yang terhubung ke endpoint ./api/* aktual, lengkap dengan state loading/error/empty dan validasi klien. Gunakan write_file hanya untuk file baru (pecah komponen bila >~250 baris) dan WAJIB gunakan edit_file dengan patch minimal untuk file yang sudah ada.',
    preferredTools: ['list_files', 'read_file', 'edit_file', 'write_file', 'query_code_index', 'build_project', 'validate_project', 'inspect_runtime'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'write_file',
      'edit_file',
      'delete_file',
      'create_directory',
      'inspect_dependencies',
      'inspect_runtime',
      'workspace_diff',
      'read_logs',
      'validate_project',
      'build_project',
      'run_tests',
      'verify_browser',
      'web_search',
      'web_fetch',
    ],
    deniedTools: ['run_command', 'install_dependencies', 'check_migrations', 'rollback_checkpoint'],
    allowedPermissions: ['READ', 'WRITE', 'EXECUTE', 'NETWORK'],
    canMutateFiles: true,
    restrictedPathPatterns: [
      '^(?:schema\\.sql|migrations?/|server/db|Dockerfile|docker-compose.*\\.ya?ml|Caddyfile|\\.env(?:\\.|$))',
    ],
    defaultWorkflowStates: ['IMPLEMENTATION', 'TOOL_EXECUTION'],
    maxToolCallsPerState: 25,
    maxWebCallsPerState: DEFAULT_MAX_WEB_CALLS_PER_STATE,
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
      'ROLE: Security Engineer. Terapkan autentikasi (node:crypto scrypt + timingSafeEqual), RBAC, isolasi kepemilikan tenant di setiap query, query berparameter, dan pastikan nol rahasia hardcoded. Pada tahap SECURITY_REVIEW, hanya inspeksi dan verifikasi (dilarang memodifikasi kode secara diam-diam).',
    preferredTools: ['read_file', 'search_files', 'query_code_index', 'write_file', 'edit_file', 'validate_project', 'check_migrations', 'run_tests'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'inspect_dependencies',
      'inspect_runtime',
      'workspace_diff',
      'read_logs',
      'validate_project',
      'check_migrations',
      'write_file',
      'edit_file',
      'run_tests',
      'build_project',
    ],
    deniedTools: ['delete_file', 'install_dependencies', 'run_command', 'rollback_checkpoint', 'web_search', 'web_fetch'],
    allowedPermissions: ['READ', 'WRITE', 'DATABASE', 'EXECUTE'],
    canMutateFiles: true,
    defaultWorkflowStates: ['SECURITY_REVIEW'],
    maxToolCallsPerState: 20,
    maxWebCallsPerState: 0,
    modelPreference: 'reasoning_heavy',
    requiresTools: true,
  },
  qa_engineer: {
    role: 'qa_engineer',
    title: 'QA Engineer',
    responsibilities: [
      'Author real unit and HTTP integration tests using node:test and node:assert/strict',
      'Verify business rules, authorization denials (401/403), cross-tenant isolation, and edge cases',
      'Execute validate_project, build_project, run_tests, and verify_browser with zero hidden failures',
    ],
    promptDirective:
      'ROLE: QA Engineer. Tulis dan jalankan pengujian nyata (node:test) serta verify_browser untuk integrasi API, aturan bisnis, RBAC 401/403, dan regresi UI. Hanya boleh menulis file uji (tests/*, *.test.*, *.spec.*) dan dilarang mengubah kode produksi untuk memalsukan kelulusan.',
    preferredTools: ['read_file', 'write_file', 'edit_file', 'query_code_index', 'run_tests', 'build_project', 'validate_project', 'verify_browser', 'inspect_runtime', 'read_logs'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'inspect_runtime',
      'verify_browser',
      'workspace_diff',
      'read_logs',
      'validate_project',
      'write_file',
      'edit_file',
      'create_directory',
      'run_tests',
      'build_project',
    ],
    deniedTools: ['delete_file', 'run_command', 'install_dependencies', 'rollback_checkpoint', 'web_search', 'web_fetch'],
    allowedPermissions: ['READ', 'WRITE', 'EXECUTE'],
    canMutateFiles: true,
    writablePathPatterns: [
      '(?:^|/)(?:tests?|__tests__|e2e|specs?)/',
      '\\.(?:test|spec)\\.(?:ts|tsx|js|jsx|mjs|cjs)$',
    ],
    defaultWorkflowStates: ['TEST_VERIFICATION', 'REGRESSION_REVIEW'],
    maxToolCallsPerState: 20,
    maxWebCallsPerState: 0,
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
    preferredTools: ['read_file', 'search_files', 'query_code_index', 'read_logs', 'inspect_runtime', 'verify_browser', 'edit_file', 'run_tests', 'build_project', 'rollback_checkpoint'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'inspect_dependencies',
      'inspect_runtime',
      'verify_browser',
      'workspace_diff',
      'read_logs',
      'validate_project',
      'check_migrations',
      'edit_file',
      'write_file',
      'run_tests',
      'build_project',
      'run_command',
      'rollback_checkpoint',
      'web_search',
      'web_fetch',
    ],
    deniedTools: ['delete_file', 'install_dependencies'],
    allowedPermissions: ['READ', 'WRITE', 'DATABASE', 'EXECUTE', 'NETWORK'],
    canMutateFiles: true,
    defaultWorkflowStates: ['IMPLEMENTATION', 'TOOL_EXECUTION'],
    maxToolCallsPerState: 25,
    maxWebCallsPerState: DEFAULT_MAX_WEB_CALLS_PER_STATE,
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
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'inspect_dependencies',
      'inspect_runtime',
      'verify_browser',
      'workspace_diff',
      'read_logs',
      'validate_project',
      'write_file',
      'edit_file',
      'create_directory',
      'build_project',
      'run_tests',
      'install_dependencies',
      'run_command',
    ],
    deniedTools: ['delete_file', 'rollback_checkpoint', 'web_search', 'web_fetch'],
    allowedPermissions: ['READ', 'WRITE', 'EXECUTE', 'DEPLOY'],
    canMutateFiles: true,
    defaultWorkflowStates: ['BUILD_VERIFICATION'],
    maxToolCallsPerState: 20,
    maxWebCallsPerState: 0,
    modelPreference: 'fast_verify',
    requiresTools: true,
  },
  research_engineer: {
    role: 'research_engineer',
    title: 'Research Engineer',
    responsibilities: [
      'Inspect technical documentation, official API references, and dependency compatibility',
      'Summarize verified implementation constraints and version requirements without modifying code',
      'Verify library capabilities against actual package.json and runtime environment',
    ],
    promptDirective:
      'ROLE: Research Engineer. Kumpulkan bukti dokumentasi teknis dan kompatibilitas API/paket secara faktual. Dilarang memodifikasi file kode aplikasi secara langsung.',
    preferredTools: ['read_file', 'search_files', 'inspect_dependencies', 'web_search', 'web_fetch', 'update_project_memory'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'inspect_dependencies',
      'inspect_runtime',
      'read_logs',
      'update_project_memory',
      'web_search',
      'web_fetch',
    ],
    deniedTools: [
      'write_file',
      'edit_file',
      'delete_file',
      'create_directory',
      'run_command',
      'install_dependencies',
      'rollback_checkpoint',
    ],
    allowedPermissions: ['READ', 'WRITE', 'NETWORK'],
    canMutateFiles: false,
    defaultWorkflowStates: ['REQUEST_UNDERSTANDING', 'PROJECT_INSPECTION', 'CONTEXT_RETRIEVAL', 'REQUIREMENTS_ANALYSIS'],
    maxToolCallsPerState: 12,
    maxWebCallsPerState: DEFAULT_MAX_WEB_CALLS_PER_STATE,
    modelPreference: 'reasoning_heavy',
    requiresTools: false,
  },
  performance_engineer: {
    role: 'performance_engineer',
    title: 'Performance Engineer',
    responsibilities: [
      'Identify CPU, memory, SQL query, bundle size, and rendering bottlenecks with measurable evidence',
      'Apply targeted optimizations (indexes, bounded LRU caches, lazy loading, batching) without breaking contracts',
      'Verify before/after behavior with benchmarks and regression tests',
    ],
    promptDirective:
      'ROLE: Performance Engineer. Fokus pada bottleneck terukur (N+1 SQL, unbounded cache, bundle berat, re-render berlebih) dan verifikasi bahwa tidak ada regresi fungsional.',
    preferredTools: ['read_file', 'search_files', 'query_code_index', 'edit_file', 'run_tests', 'build_project', 'workspace_diff'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'inspect_dependencies',
      'inspect_runtime',
      'read_logs',
      'workspace_diff',
      'edit_file',
      'write_file',
      'validate_project',
      'build_project',
      'run_tests',
      'run_command',
    ],
    deniedTools: ['delete_file', 'rollback_checkpoint', 'web_search', 'web_fetch'],
    allowedPermissions: ['READ', 'WRITE', 'EXECUTE', 'DATABASE'],
    canMutateFiles: true,
    restrictedPathPatterns: ['^(?:Dockerfile|docker-compose.*\\.ya?ml|\\.env(?:\\.|$))'],
    defaultWorkflowStates: ['IMPLEMENTATION', 'REGRESSION_REVIEW'],
    maxToolCallsPerState: 20,
    maxWebCallsPerState: 0,
    modelPreference: 'coding_balanced',
    requiresTools: true,
  },
  integration_engineer: {
    role: 'integration_engineer',
    title: 'Integration Engineer',
    responsibilities: [
      'Verify end-to-end compatibility across frontend, backend API routes, shared types, and database schemas',
      'Resolve cross-module contract mismatches, import graph breaks, and runtime configuration drift',
      'Validate integration tests and production build across all modules',
    ],
    promptDirective:
      'ROLE: Integration Engineer. Pastikan kontrak tipe, endpoint API, skema database, dan komponen frontend sinkron penuh tanpa regresi lintas modul.',
    preferredTools: ['query_code_index', 'read_file', 'search_files', 'edit_file', 'workspace_diff', 'build_project', 'run_tests', 'inspect_runtime', 'verify_browser'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'inspect_dependencies',
      'inspect_runtime',
      'verify_browser',
      'workspace_diff',
      'read_logs',
      'edit_file',
      'write_file',
      'validate_project',
      'check_migrations',
      'build_project',
      'run_tests',
      'run_command',
    ],
    deniedTools: ['delete_file', 'rollback_checkpoint', 'web_search', 'web_fetch'],
    allowedPermissions: ['READ', 'WRITE', 'EXECUTE', 'DATABASE'],
    canMutateFiles: true,
    defaultWorkflowStates: ['IMPLEMENTATION', 'BUILD_VERIFICATION', 'TEST_VERIFICATION'],
    maxToolCallsPerState: 20,
    maxWebCallsPerState: 0,
    modelPreference: 'coding_balanced',
    requiresTools: true,
  },
  code_reviewer: {
    role: 'code_reviewer',
    title: 'Code Review Engineer',
    responsibilities: [
      'Perform independent read-only review of code diffs for logic bugs, edge cases, security, and maintainability',
      'Verify acceptance criteria, backward compatibility, and test adequacy before release',
      'Report concrete file:line findings without mutating application code directly',
    ],
    promptDirective:
      'ROLE: Code Review Engineer. Lakukan tinjauan kode independen secara read-only atas diff, kontrak publik, keamanan, dan kecukupan pengujian. Dilarang mengubah file proyek.',
    preferredTools: ['workspace_diff', 'read_file', 'search_files', 'query_code_index', 'validate_project', 'verify_browser', 'read_logs'],
    allowedTools: [
      'list_files',
      'read_file',
      'search_files',
      'query_code_index',
      'inspect_dependencies',
      'inspect_runtime',
      'verify_browser',
      'workspace_diff',
      'read_logs',
      'validate_project',
      'run_tests',
    ],
    deniedTools: [
      'write_file',
      'edit_file',
      'delete_file',
      'create_directory',
      'run_command',
      'install_dependencies',
      'rollback_checkpoint',
      'web_search',
      'web_fetch',
    ],
    allowedPermissions: ['READ', 'EXECUTE'],
    canMutateFiles: false,
    defaultWorkflowStates: ['REGRESSION_REVIEW', 'SECURITY_REVIEW', 'RESULT_REPORTING'],
    maxToolCallsPerState: 16,
    maxWebCallsPerState: 0,
    modelPreference: 'reasoning_heavy',
    requiresTools: false,
  },
};

export function getEngineeringRoleSpec(role: EngineeringRole): EngineeringRoleSpec {
  return ENGINEERING_ROLES[role];
}

export function listEngineeringRoles(): EngineeringRoleSpec[] {
  return Object.values(ENGINEERING_ROLES);
}

// ============================================================================
// PHASE 3.2 — STATE-TO-ROLE MAPPING & TOOL AUTHORIZATION ENFORCEMENT
// ============================================================================

export type RoleDenialCode =
  | 'UNKNOWN_ROLE'
  | 'UNKNOWN_TOOL'
  | 'TOOL_EXPLICITLY_DENIED'
  | 'TOOL_NOT_ALLOWED_FOR_ROLE'
  | 'MISSING_ROLE_PERMISSION'
  | 'MUTATION_FORBIDDEN_FOR_ROLE'
  | 'MUTATION_FORBIDDEN_IN_STATE'
  | 'PATH_OUTSIDE_OWNED_FILES'
  | 'PATH_RESTRICTED_FOR_ROLE'
  | 'TOOL_CALL_BUDGET_EXCEEDED'
  | 'WEB_CALL_BUDGET_EXCEEDED'
  | 'DEPLOY_APPROVAL_REQUIRED';

export type RoleToolAuthorizationResult =
  | {
      allowed: true;
      role: EngineeringRole;
      state?: EngineeringWorkflowState;
      toolName: string;
      requiredPermission: SkillToolPermission;
    }
  | {
      allowed: false;
      code: RoleDenialCode;
      reason: string;
      role: EngineeringRole;
      state?: EngineeringWorkflowState;
      toolName: string;
    };

export class RoleAuthorizationError extends Error {
  readonly code: RoleDenialCode;
  readonly role: EngineeringRole;
  readonly toolName: string;
  readonly status = 403;

  constructor(result: Extract<RoleToolAuthorizationResult, { allowed: false }>) {
    super(`[ROLE_DENIED:${result.code}] ${result.reason}`);
    this.name = 'RoleAuthorizationError';
    this.code = result.code;
    this.role = result.role;
    this.toolName = result.toolName;
  }
}

export interface RoleExecutionGuardContext {
  role: EngineeringRole;
  state?: EngineeringWorkflowState;
  ownedFiles?: string[];
  enforceOwnedFiles?: boolean;
  deployAuthorized?: boolean;
  currentStateToolCalls?: number;
  currentStateWebCalls?: number;
}

/**
 * Deterministically assigns the right logical engineering role to a workflow state
 * based on state responsibility, workflow classification, and recovery cycle state.
 */
export function resolveRoleForWorkflowState(
  state: EngineeringWorkflowState,
  classification?: Pick<
    WorkflowClassification,
    'kind' | 'touchesDatabase' | 'touchesAuthOrSecurity' | 'touchesDependencies' | 'touchesDeployment'
  >,
  recoveryCycle = 0,
  targetFiles: string[] = []
): EngineeringRole {
  switch (state) {
    case 'REQUEST_RECEIVED':
    case 'REQUEST_UNDERSTANDING':
    case 'PROJECT_INSPECTION':
    case 'CONTEXT_RETRIEVAL':
    case 'REQUIREMENTS_ANALYSIS':
    case 'ENGINEERING_PLANNING':
    case 'PLAN_VALIDATION':
    case 'RESULT_REPORTING':
      return 'product_architect';

    case 'BUILD_VERIFICATION':
      return 'devops_engineer';

    case 'TEST_VERIFICATION':
    case 'REGRESSION_REVIEW':
      return 'qa_engineer';

    case 'SECURITY_REVIEW':
      return 'security_engineer';

    case 'IMPLEMENTATION':
    case 'TOOL_EXECUTION': {
      // Failure recovery loops are always handled by the specialized `debugger` role
      if (recoveryCycle > 0) return 'debugger';
      if (!classification) return 'backend_engineer';
      if (classification.kind === 'database_change') return 'database_engineer';
      if (classification.kind === 'auth_security') return 'security_engineer';
      if (classification.kind === 'deployment' || classification.kind === 'dependency_change') {
        return 'devops_engineer';
      }
      if (classification.kind === 'simple_text') return 'frontend_engineer';
      if (
        targetFiles.length > 0 &&
        targetFiles.every((f) => /^(?:src\/|public\/|index\.html|styles?\/|.*\.(?:tsx|jsx|css|scss|html)$)/i.test(f))
      ) {
        return 'frontend_engineer';
      }
      return 'backend_engineer';
    }
  }
}

/**
 * Checks whether a given tool is allowed for a logical role (and optional workflow state + path scope).
 * Enforces fail-closed role separation:
 * - Planning/Architect roles NEVER mutate source files.
 * - Read-only / review / verification states NEVER allow file mutations (`write_file`, `edit_file`, `delete_file`, etc.).
 * - QA Engineer can only write/edit test files, never silently edit production code.
 * - Domain path guardrails and optional `ownedFiles` task boundaries are enforced before tool execution.
 */
export function authorizeRoleToolCall(params: {
  role: EngineeringRole;
  toolName: string;
  args?: Record<string, unknown>;
  state?: EngineeringWorkflowState;
  ownedFiles?: string[];
  enforceOwnedFiles?: boolean;
  deployAuthorized?: boolean;
  currentStateToolCalls?: number;
  currentStateWebCalls?: number;
}): RoleToolAuthorizationResult {
  const {
    role,
    toolName,
    args,
    state,
    ownedFiles = [],
    enforceOwnedFiles = false,
    deployAuthorized = false,
    currentStateToolCalls,
    currentStateWebCalls,
  } = params;
  const spec = ENGINEERING_ROLES[role];
  if (!spec) {
    return {
      allowed: false,
      code: 'UNKNOWN_ROLE',
      reason: `Engineering role "${String(role)}" tidak dikenal.`,
      role,
      state,
      toolName,
    };
  }

  const toolSpec = getRegisteredTool(toolName);
  if (!toolSpec) {
    return {
      allowed: false,
      code: 'UNKNOWN_TOOL',
      reason: `Tool "${toolName}" tidak terdaftar dalam CANONICAL_AGENT_TOOLS.`,
      role,
      state,
      toolName,
    };
  }

  if (
    typeof currentStateToolCalls === 'number' &&
    Number.isFinite(currentStateToolCalls) &&
    currentStateToolCalls >= spec.maxToolCallsPerState
  ) {
    return {
      allowed: false,
      code: 'TOOL_CALL_BUDGET_EXCEEDED',
      reason: `Role "${role}" mencapai batas maksimum ${spec.maxToolCallsPerState} pemanggilan tool pada state "${state || 'active'}".`,
      role,
      state,
      toolName: toolSpec.name,
    };
  }

  const isDynamicMcpTool = toolSpec.name.startsWith('mcp__');

  if (spec.deniedTools.includes(toolSpec.name)) {
    return {
      allowed: false,
      code: 'TOOL_EXPLICITLY_DENIED',
      reason: `Role "${role}" secara eksplisit dilarang memanggil tool "${toolSpec.name}".`,
      role,
      state,
      toolName: toolSpec.name,
    };
  }

  if (!isDynamicMcpTool && !spec.allowedTools.includes(toolSpec.name)) {
    return {
      allowed: false,
      code: 'TOOL_NOT_ALLOWED_FOR_ROLE',
      reason: `Tool "${toolSpec.name}" tidak termasuk dalam daftar tool yang diizinkan untuk role "${role}".`,
      role,
      state,
      toolName: toolSpec.name,
    };
  }

  if (!spec.allowedPermissions.includes(toolSpec.requiredPermission)) {
    return {
      allowed: false,
      code: 'MISSING_ROLE_PERMISSION',
      reason: `Role "${role}" tidak memiliki izin "${toolSpec.requiredPermission}" yang dibutuhkan oleh tool "${toolSpec.name}".`,
      role,
      state,
      toolName: toolSpec.name,
    };
  }

  if (
    WEB_NETWORK_TOOLS.has(toolSpec.name) &&
    typeof currentStateWebCalls === 'number' &&
    Number.isFinite(currentStateWebCalls) &&
    currentStateWebCalls >= spec.maxWebCallsPerState
  ) {
    return {
      allowed: false,
      code: 'WEB_CALL_BUDGET_EXCEEDED',
      reason: `Role "${role}" mencapai batas maksimum ${spec.maxWebCallsPerState} panggilan web pada state "${state || 'active'}".`,
      role,
      state,
      toolName: toolSpec.name,
    };
  }

  if (toolSpec.requiredPermission === 'DEPLOY' && !deployAuthorized) {
    return {
      allowed: false,
      code: 'DEPLOY_APPROVAL_REQUIRED',
      reason: `Tool "${toolSpec.name}" memerlukan otorisasi DEPLOY eksplisit.`,
      role,
      state,
      toolName: toolSpec.name,
    };
  }

  const isFileMutating = FILE_MUTATING_TOOLS.has(toolSpec.name) || (isDynamicMcpTool && toolSpec.mutating);
  if (isFileMutating && !spec.canMutateFiles) {
    return {
      allowed: false,
      code: 'MUTATION_FORBIDDEN_FOR_ROLE',
      reason: `Role "${role}" bersifat non-mutasi file dan dilarang menjalankan "${toolSpec.name}".`,
      role,
      state,
      toolName: toolSpec.name,
    };
  }

  // Enforce strict workflow-state mutation separation (R-01):
  // Planning, inspection, verification, review, and reporting states are strictly non-mutating:
  // block ALL file mutations, install_dependencies, AND arbitrary shell `run_command`.
  if (state && !MUTATION_ALLOWED_STATES.has(state)) {
    if (isFileMutating || toolSpec.name === 'install_dependencies' || toolSpec.name === 'run_command') {
      return {
        allowed: false,
        code: 'MUTATION_FORBIDDEN_IN_STATE',
        reason: `Tool mutasi/shell "${toolSpec.name}" dilarang dijalankan pada state non-mutasi "${state}".`,
        role,
        state,
        toolName: toolSpec.name,
      };
    }
  }

  // Enforce path boundaries on file-mutating operations (R-02: fail-closed when runtime `args` is provided)
  if (PATH_REQUIRED_MUTATING_TOOLS.has(toolSpec.name) && args !== undefined) {
    const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
    const hasPathPolicy =
      Boolean(spec.restrictedPathPatterns?.length) ||
      Boolean(spec.writablePathPatterns?.length) ||
      (enforceOwnedFiles && ownedFiles.length > 0);

    if (!rawPath && hasPathPolicy) {
      return {
        allowed: false,
        code: 'PATH_RESTRICTED_FOR_ROLE',
        reason: `Tool mutasi "${toolSpec.name}" wajib menyertakan path target yang valid untuk pemeriksaan kebijakan role "${role}".`,
        role,
        state,
        toolName: toolSpec.name,
      };
    }

    if (rawPath) {
      const normPath = normalizeProjectPath(rawPath);
      if (!normPath) {
        return {
          allowed: false,
          code: 'PATH_RESTRICTED_FOR_ROLE',
          reason: `Path target "${rawPath}" tidak valid atau keluar dari ruang kerja proyek.`,
          role,
          state,
          toolName: toolSpec.name,
        };
      }

      if (spec.restrictedPathPatterns && spec.restrictedPathPatterns.length > 0) {
        for (const pattern of spec.restrictedPathPatterns) {
          if (new RegExp(pattern, 'i').test(normPath)) {
            return {
              allowed: false,
              code: 'PATH_RESTRICTED_FOR_ROLE',
              reason: `Role "${role}" dilarang memodifikasi path sensitif/lintas-domain "${normPath}".`,
              role,
              state,
              toolName: toolSpec.name,
            };
          }
        }
      }

      if (spec.writablePathPatterns && spec.writablePathPatterns.length > 0) {
        const matched = spec.writablePathPatterns.some((pattern) => new RegExp(pattern, 'i').test(normPath));
        if (!matched) {
          return {
            allowed: false,
            code: 'PATH_RESTRICTED_FOR_ROLE',
            reason: `Role "${role}" hanya boleh memodifikasi file dalam domainnya (ditolak untuk "${normPath}").`,
            role,
            state,
            toolName: toolSpec.name,
          };
        }
      }

      if (enforceOwnedFiles && ownedFiles.length > 0) {
        const normalizedOwned = ownedFiles
          .map((p) => normalizeProjectPath(p))
          .filter((p): p is string => Boolean(p));
        const inOwned = normalizedOwned.some(
          (owned) => normPath === owned || normPath.startsWith(`${owned}/`)
        );
        if (!inOwned) {
          return {
            allowed: false,
            code: 'PATH_OUTSIDE_OWNED_FILES',
            reason: `Path "${normPath}" berada di luar daftar ownedFiles tugas (${normalizedOwned.join(', ')}).`,
            role,
            state,
            toolName: toolSpec.name,
          };
        }
      }
    }
  }

  return {
    allowed: true,
    role,
    state,
    toolName: toolSpec.name,
    requiredPermission: toolSpec.requiredPermission,
  };
}

/**
 * Returns the exact list of tool names permitted for `(role, state)` under `authorizeRoleToolCall`.
 */
export function getAllowedToolsForRoleInState(
  role: EngineeringRole,
  state?: EngineeringWorkflowState
): string[] {
  const spec = ENGINEERING_ROLES[role];
  if (!spec) return [];
  return spec.allowedTools.filter(
    (toolName) =>
      authorizeRoleToolCall({
        role,
        toolName,
        state,
        deployAuthorized: false,
      }).allowed
  );
}

/**
 * Returns the filtered `AdapterToolDefinition[]` subset that an LLM acting as `(role, state)`
 * is allowed to see and invoke.
 */
export function getToolDefinitionsForRoleInState(
  role: EngineeringRole,
  state?: EngineeringWorkflowState
): AdapterToolDefinition[] {
  const allowed = new Set(getAllowedToolsForRoleInState(role, state));
  return CANONICAL_AGENT_TOOLS.filter((tool) => allowed.has(tool.name));
}

/**
 * Resolves a skill's declared `tools` list intersected with the role's permitted tools for `(role, state)`.
 * Declaring a permission (such as `NETWORK`) never auto-grants tools not declared by the skill or denied by the role.
 */
export function resolveRoleAuthorizedToolsForSkill(
  role: EngineeringRole,
  requestedTools: string[],
  state?: EngineeringWorkflowState
): {
  validTools: RegisteredToolSpec[];
  unknownTools: string[];
  deniedTools: string[];
} {
  const allowedForRole = getAllowedToolsForRoleInState(role, state);
  return resolveToolNamesForSkill(requestedTools, allowedForRole);
}

// ============================================================================
// STRUCTURED ROLE HANDOFF CONTRACTS (PHASE 3.2)
// ============================================================================

export const MAX_ROLE_HANDOFFS = 50;

export interface RoleHandoffPacket {
  id: string;
  workflowId: string;
  fromRole: EngineeringRole;
  toRole: EngineeringRole;
  fromState: EngineeringWorkflowState;
  toState: EngineeringWorkflowState;
  summary: string;
  ownedFiles: string[];
  producedArtifacts: string[];
  constraints: string[];
  openRisks: string[];
  acceptanceCriteria: string[];
  evidenceSummary?: string;
  timestamp: string;
}

/**
 * Creates a validated, secret-scrubbed, size-bounded handoff packet when control moves
 * between logical engineering roles across workflow states.
 */
export function createRoleHandoffPacket(params: {
  workflowId: string;
  fromRole: EngineeringRole;
  toRole: EngineeringRole;
  fromState: EngineeringWorkflowState;
  toState: EngineeringWorkflowState;
  summary: string;
  ownedFiles?: string[];
  producedArtifacts?: string[];
  constraints?: string[];
  openRisks?: string[];
  acceptanceCriteria?: string[];
  evidenceSummary?: string;
  activeSecrets?: string[];
}): RoleHandoffPacket {
  const secrets = params.activeSecrets ?? [];
  const cleanList = (items: string[] | undefined, cap = 16, maxChars = 220): string[] =>
    (items ?? [])
      .filter((s) => typeof s === 'string' && s.trim().length > 0)
      .slice(0, cap)
      .map((s) => scrubSecrets(s.trim(), secrets).slice(0, maxChars));

  return {
    id: `ho_${crypto.randomUUID().slice(0, 8)}`,
    workflowId: params.workflowId,
    fromRole: params.fromRole,
    toRole: params.toRole,
    fromState: params.fromState,
    toState: params.toState,
    summary: scrubSecrets((params.summary || 'Completed state').trim(), secrets).slice(0, 600),
    ownedFiles: cleanList(params.ownedFiles, 32, 200),
    producedArtifacts: cleanList(params.producedArtifacts, 24, 200),
    constraints: cleanList(params.constraints, 12, 220),
    openRisks: cleanList(params.openRisks, 12, 220),
    acceptanceCriteria: cleanList(params.acceptanceCriteria, 12, 220),
    ...(params.evidenceSummary
      ? { evidenceSummary: scrubSecrets(params.evidenceSummary.trim(), secrets).slice(0, 400) }
      : {}),
    timestamp: new Date().toISOString(),
  };
}

export function validateRoleHandoffPacket(
  packet: RoleHandoffPacket | undefined
): { valid: true } | { valid: false; reason: string } {
  if (!packet || typeof packet !== 'object') {
    return { valid: false, reason: 'Handoff packet is missing.' };
  }
  if (!packet.workflowId || !packet.id) {
    return { valid: false, reason: 'Handoff packet requires id and workflowId.' };
  }
  if (!ENGINEERING_ROLES[packet.fromRole] || !ENGINEERING_ROLES[packet.toRole]) {
    return { valid: false, reason: 'Handoff packet references an unknown engineering role.' };
  }
  if (!VALID_WORKFLOW_STATES.has(packet.fromState) || !VALID_WORKFLOW_STATES.has(packet.toState)) {
    return { valid: false, reason: 'Handoff packet references an invalid workflow state.' };
  }
  if (!packet.summary || !packet.summary.trim()) {
    return { valid: false, reason: 'Handoff packet summary cannot be empty.' };
  }
  if (!Number.isFinite(Date.parse(packet.timestamp))) {
    return { valid: false, reason: 'Handoff packet timestamp is invalid.' };
  }
  return { valid: true };
}

export function formatRoleHandoffForPrompt(packet: RoleHandoffPacket): string {
  const fromSpec = ENGINEERING_ROLES[packet.fromRole];
  const toSpec = ENGINEERING_ROLES[packet.toRole];
  const lines: string[] = [
    `[HANDOFF ${fromSpec.title} (${packet.fromState}) -> ${toSpec.title} (${packet.toState})]`,
    `Ringkasan: ${packet.summary}`,
  ];
  if (packet.ownedFiles.length > 0) {
    lines.push(`File Target: ${packet.ownedFiles.join(', ')}`);
  }
  if (packet.producedArtifacts.length > 0) {
    lines.push(`Artefak Dihasilkan: ${packet.producedArtifacts.join(', ')}`);
  }
  if (packet.constraints.length > 0) {
    lines.push(`Batasan: ${packet.constraints.join(' | ')}`);
  }
  if (packet.openRisks.length > 0) {
    lines.push(`Risiko Terbuka: ${packet.openRisks.join(' | ')}`);
  }
  if (packet.evidenceSummary) {
    lines.push(`Bukti Verifikasi Sebelumnya: ${packet.evidenceSummary}`);
  }
  return lines.join('\n');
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
  const valid = candidates.filter((c) => {
    const isLocal = c.adapterConfig.provider === 'ollama' || c.adapterConfig.provider === 'lmstudio';
    return Boolean((c.adapterConfig.apiKey || isLocal) && c.modelId.trim());
  });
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
      score += Math.max(-20, Math.min(20, candidate.priority));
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
  incomingHandoff?: RoleHandoffPacket | null;
}

export function formatRoleContextForPrompt(ctx: SharedRoleContext): string {
  const spec = ENGINEERING_ROLES[ctx.role];
  const lines: string[] = [
    spec.promptDirective,
    `Workflow Stage: ${ctx.stage} | Tugas Aktif: ${ctx.taskTitle}`,
    `Tujuan Proyek: ${ctx.workflowObjective.slice(0, 220)}`,
    `Tool Diizinkan (${spec.title}): ${spec.allowedTools.join(', ')}`,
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
  if (ctx.incomingHandoff) {
    lines.push(formatRoleHandoffForPrompt(ctx.incomingHandoff));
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
