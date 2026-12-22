import type { EngineeringRole } from './roles';

export type ProjectScale = 'low' | 'medium' | 'high' | 'enterprise';
export type RiskLevel = 'low' | 'medium' | 'high';

export interface RequirementAnalysis {
  summary: string;
  scale: ProjectScale;
  risk: RiskLevel;
  detectedDomains: string[];
  entities: string[];
  userRoles: string[];
  needsDatabase: boolean;
  needsBackendApi: boolean;
  needsAuth: boolean;
  needsRbac: boolean;
  needsMultiTenant: boolean;
  needsFileStorage: boolean;
  needsBackgroundJobs: boolean;
  needsExternalIntegrations: boolean;
  needsAuditLogging: boolean;
  functionalRequirements: string[];
  nonFunctionalRequirements: string[];
}

export interface ProjectPrd {
  title: string;
  summary: string;
  scale: ProjectScale;
  goals: string[];
  userRoles: Array<{ role: string; permissions: string[] }>;
  domainEntities: Array<{ name: string; fields: string[]; relationships: string[] }>;
  functionalRequirements: Array<{ id: string; module: string; description: string; priority: 'P0' | 'P1' | 'P2' }>;
  nonFunctionalRequirements: string[];
  securityRequirements: string[];
  runtimeConstraints: string[];
}

export interface ArchitectureModule {
  id: string;
  name: string;
  layer: 'database' | 'shared' | 'security' | 'backend' | 'frontend' | 'qa' | 'devops';
  responsibilities: string[];
  files: string[];
  dependsOnModules: string[];
}

export interface ArchitecturePlan {
  stack: {
    runtime: string;
    backend: string;
    database: string;
    frontend: string;
    testing: string;
    deployment: string;
  };
  dependencies: string[];
  devDependencies: string[];
  modules: ArchitectureModule[];
  databaseTables: Array<{ name: string; purpose: string; tenantScoped: boolean }>;
  apiEndpoints: Array<{ method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; path: string; authRequired: boolean; roleScope?: string }>;
  risks: Array<{ area: string; level: RiskLevel; mitigation: string }>;
}

export type WorkflowStage =
  | 'REQUIREMENTS'
  | 'ARCHITECTURE'
  | 'TASK_DECOMPOSITION'
  | 'IMPLEMENTATION'
  | 'BUILD'
  | 'TEST'
  | 'DEBUG'
  | 'REGRESSION_TEST'
  | 'REVIEW'
  | 'RELEASE';

export const WORKFLOW_STAGE_ORDER: readonly WorkflowStage[] = [
  'REQUIREMENTS',
  'ARCHITECTURE',
  'TASK_DECOMPOSITION',
  'IMPLEMENTATION',
  'BUILD',
  'TEST',
  'DEBUG',
  'REGRESSION_TEST',
  'REVIEW',
  'RELEASE',
] as const;

export interface WorkflowTaskSpec {
  id: string;
  title: string;
  description: string;
  stage: WorkflowStage;
  assignedRole: EngineeringRole;
  dependsOn: string[];
  ownedFiles: string[];
  acceptanceCriteria: string[];
  milestone: string;
  complexity: 'low' | 'medium' | 'high';
  risk: RiskLevel;
}

export interface MilestoneProgress {
  milestone: string;
  total: number;
  completed: number;
  failed: number;
  running: number;
  pending: number;
  percentComplete: number;
}

const DOMAIN_ENTITY_CATALOG: Array<{ pattern: RegExp; entity: string; fields: string[]; rels: string[] }> = [
  { pattern: /\b(tenant|organization|org|workspace|company|perusahaan|multi-?tenant)\b/i, entity: 'tenants', fields: ['id', 'name', 'slug', 'plan', 'created_at'], rels: [] },
  { pattern: /\b(user|account|auth|login|register|pengguna|akun|karyawan|employee|staff|member)\b/i, entity: 'users', fields: ['id', 'tenant_id', 'email', 'password_hash', 'role', 'name', 'created_at'], rels: ['tenants.id'] },
  { pattern: /\b(product|catalog|item|sku|produk|barang|inventory|inventaris|stok|stock|warehouse|gudang)\b/i, entity: 'products', fields: ['id', 'tenant_id', 'sku', 'name', 'price_cents', 'stock_qty', 'updated_at'], rels: ['tenants.id'] },
  { pattern: /\b(order|pesanan|checkout|invoice|faktur|transaksi|transaction|cart|keranjang|pos|kasir)\b/i, entity: 'orders', fields: ['id', 'tenant_id', 'customer_id', 'status', 'total_cents', 'created_by', 'created_at'], rels: ['tenants.id', 'users.id'] },
  { pattern: /\b(order|pesanan|checkout|invoice|cart|keranjang|pos|kasir)\b/i, entity: 'order_items', fields: ['id', 'order_id', 'product_id', 'quantity', 'unit_price_cents'], rels: ['orders.id', 'products.id'] },
  { pattern: /\b(customer|client|pelanggan|crm|lead|contact)\b/i, entity: 'customers', fields: ['id', 'tenant_id', 'name', 'email', 'phone', 'status', 'created_at'], rels: ['tenants.id'] },
  { pattern: /\b(ticket|issue|support|helpdesk|task|tugas|project|proyek|kanban|sprint)\b/i, entity: 'tasks', fields: ['id', 'tenant_id', 'title', 'status', 'priority', 'assignee_id', 'created_at'], rels: ['tenants.id', 'users.id'] },
  { pattern: /\b(post|article|blog|cms|content|konten|page|halaman)\b/i, entity: 'posts', fields: ['id', 'tenant_id', 'slug', 'title', 'body', 'status', 'author_id', 'published_at'], rels: ['tenants.id', 'users.id'] },
  { pattern: /\b(booking|reservasi|appointment|jadwal|schedule|clinic|klinik|patient|pasien)\b/i, entity: 'bookings', fields: ['id', 'tenant_id', 'customer_name', 'starts_at', 'ends_at', 'status', 'notes'], rels: ['tenants.id'] },
  { pattern: /\b(audit|log|activity|aktivitas|history|riwayat|compliance)\b/i, entity: 'audit_logs', fields: ['id', 'tenant_id', 'actor_id', 'action', 'resource_type', 'resource_id', 'metadata_json', 'created_at'], rels: ['tenants.id', 'users.id'] },
  { pattern: /\b(file|upload|document|dokumen|attachment|lampiran|media|storage)\b/i, entity: 'attachments', fields: ['id', 'tenant_id', 'filename', 'mime_type', 'size_bytes', 'storage_path', 'uploaded_by', 'created_at'], rels: ['tenants.id', 'users.id'] },
  { pattern: /\b(job|queue|worker|scheduler|cron|webhook|notification|notifikasi|background)\b/i, entity: 'background_jobs', fields: ['id', 'tenant_id', 'job_type', 'payload_json', 'status', 'attempts', 'run_at', 'last_error'], rels: ['tenants.id'] },
];

function extractCleanRequirementClauses(prompt: string): string[] {
  const lines = prompt
    .split(/\n+/)
    .map((l) => l.replace(/^[-*•#\d.)\s]+/, '').trim())
    .filter((l) => l.length >= 8);
  if (lines.length >= 2) {
    return lines.slice(0, 12).map((l) => l.slice(0, 180));
  }
  const clauses = prompt
    .split(/(?:;|,|\.\s+|\bdengan\b|\bserta\b|\bdan\b|\bwith\b|\band\b|\bincluding\b)/i)
    .map((c) => c.trim())
    .filter((c) => c.length >= 8);
  return clauses.length > 0 ? clauses.slice(0, 10).map((c) => c.slice(0, 180)) : [prompt.trim().slice(0, 180)];
}

export function analyzeProjectRequirements(prompt: string, existingFiles: string[] = []): RequirementAnalysis {
  const text = prompt.trim();
  const needsAuth = /\b(auth|login|register|sign\s*in|sign\s*up|jwt|session|password|akun|autentikasi|rbac|role|permission)\b/i.test(text);
  const needsRbac = /\b(rbac|role|admin|manager|viewer|staff|operator|permission|hak\s*akses|otorisasi|authorization)\b/i.test(text);
  const needsMultiTenant = /\b(multi-?tenant|tenant|organization|workspace|perusahaan|saas)\b/i.test(text);
  const needsFileStorage = /\b(upload|file\s*storage|object\s*storage|document|dokumen|attachment|lampiran|media)\b/i.test(text);
  const needsBackgroundJobs = /\b(background\s*job|queue|worker|cron|scheduler|async\s*job|notifikasi\s*terjadwal)\b/i.test(text);
  const needsExternalIntegrations = /\b(webhook|stripe|midtrans|xendit|payment|email|smtp|slack|external\s*api|integrasi)\b/i.test(text);
  const needsAuditLogging = /\b(audit|logging|monitoring|activity\s*log|riwayat\s*aktivitas|enterprise)\b/i.test(text) || needsMultiTenant || needsRbac;

  const matchedEntities = DOMAIN_ENTITY_CATALOG.filter((e) => e.pattern.test(text));
  const entityNames = new Set(matchedEntities.map((e) => e.entity));
  if (needsMultiTenant) entityNames.add('tenants');
  if (needsAuth || needsRbac) entityNames.add('users');
  if (needsAuditLogging) entityNames.add('audit_logs');
  if (needsFileStorage) entityNames.add('attachments');
  if (needsBackgroundJobs) entityNames.add('background_jobs');

  const needsDatabase =
    entityNames.size > 0 ||
    /\b(database|sqlite|postgres|sql|crud|persist|simpan|data|dashboard|crm|erp|cms|inventory|order|toko|e-?commerce|saas|enterprise)\b/i.test(text);
  const needsBackendApi =
    needsDatabase ||
    needsAuth ||
    /\b(api|backend|server|express|endpoint|rest|microservice|module|modul)\b/i.test(text);

  const detectedDomains: string[] = [];
  if (needsMultiTenant) detectedDomains.push('multi-tenant');
  if (needsAuth) detectedDomains.push('authentication');
  if (needsRbac) detectedDomains.push('rbac-authorization');
  if (entityNames.has('products')) detectedDomains.push('inventory-catalog');
  if (entityNames.has('orders')) detectedDomains.push('orders-commerce');
  if (entityNames.has('customers')) detectedDomains.push('crm');
  if (entityNames.has('tasks')) detectedDomains.push('workflow-tasks');
  if (entityNames.has('posts')) detectedDomains.push('content-cms');
  if (entityNames.has('bookings')) detectedDomains.push('scheduling');
  if (needsFileStorage) detectedDomains.push('file-storage');
  if (needsBackgroundJobs) detectedDomains.push('background-jobs');
  if (needsAuditLogging) detectedDomains.push('audit-monitoring');
  if (detectedDomains.length === 0) detectedDomains.push('web-application');

  const userRoles = needsRbac
    ? ['admin', 'manager', 'viewer']
    : needsAuth
      ? ['admin', 'member']
      : ['user'];

  const complexitySignals =
    (needsDatabase ? 1 : 0) +
    (needsBackendApi ? 1 : 0) +
    (needsAuth ? 2 : 0) +
    (needsRbac ? 2 : 0) +
    (needsMultiTenant ? 2 : 0) +
    (needsFileStorage ? 1 : 0) +
    (needsBackgroundJobs ? 1 : 0) +
    (needsExternalIntegrations ? 1 : 0) +
    (entityNames.size >= 3 ? 2 : entityNames.size >= 1 ? 1 : 0) +
    (existingFiles.length >= 10 ? 1 : 0);

  const scale: ProjectScale =
    complexitySignals >= 7 ? 'enterprise' : complexitySignals >= 4 ? 'high' : complexitySignals >= 2 ? 'medium' : 'low';
  const risk: RiskLevel =
    needsAuth || needsMultiTenant || needsExternalIntegrations || scale === 'enterprise'
      ? 'high'
      : needsDatabase || scale === 'high'
        ? 'medium'
        : 'low';

  const functionalRequirements = extractCleanRequirementClauses(text);
  const nonFunctionalRequirements = [
    'Responsive web interface supporting desktop and mobile viewports',
    ...(needsBackendApi ? ['Structured JSON error responses with HTTP status codes and /api/health endpoint'] : []),
    ...(needsDatabase ? ['Additive, idempotent relational schema migrations without destructive data loss'] : []),
    ...(needsAuth ? ['Password hashing via node:crypto scrypt and constant-time signature verification'] : []),
    ...(needsMultiTenant ? ['Strict tenant_id isolation enforced on every server-side read and write query'] : []),
    'Automated verification via validate_project, build, and node:test integration suite',
  ];

  return {
    summary: text.replace(/\s+/g, ' ').slice(0, 220),
    scale,
    risk,
    detectedDomains,
    entities: Array.from(entityNames),
    userRoles,
    needsDatabase,
    needsBackendApi,
    needsAuth,
    needsRbac,
    needsMultiTenant,
    needsFileStorage,
    needsBackgroundJobs,
    needsExternalIntegrations,
    needsAuditLogging,
    functionalRequirements,
    nonFunctionalRequirements,
  };
}

export function generateProjectPrd(prompt: string, existingFiles: string[] = []): ProjectPrd {
  const analysis = analyzeProjectRequirements(prompt, existingFiles);
  const title =
    prompt
      .trim()
      .split(/\n|[.!?]/)[0]
      ?.replace(/^(?:buatkan|buat|bangun|create|build|generate)\s+/i, '')
      .trim()
      .slice(0, 80) || 'Enterprise Web Application';

  const domainEntities = analysis.entities.map((entityName) => {
    const template = DOMAIN_ENTITY_CATALOG.find((e) => e.entity === entityName);
    const fields = template
      ? template.fields.filter((f) => analysis.needsMultiTenant || f !== 'tenant_id')
      : ['id', ...(analysis.needsMultiTenant ? ['tenant_id'] : []), 'name', 'status', 'created_at'];
    return {
      name: entityName,
      fields,
      relationships: template ? template.rels.filter((r) => analysis.entities.includes(r.split('.')[0])) : [],
    };
  });

  const userRoles = analysis.userRoles.map((role) => {
    if (role === 'admin') return { role, permissions: ['manage_users', 'manage_settings', 'read_all', 'write_all', 'view_audit'] };
    if (role === 'manager') return { role, permissions: ['read_all', 'write_domain_records', 'approve_orders'] };
    if (role === 'viewer') return { role, permissions: ['read_domain_records'] };
    return { role, permissions: ['read_own', 'write_own'] };
  });

  const functionalRequirements: ProjectPrd['functionalRequirements'] = analysis.functionalRequirements.map((desc, idx) => ({
    id: `FR-${idx + 1}`,
    module: inferModuleFromRequirement(desc, analysis),
    description: desc,
    priority: idx < 4 ? 'P0' : idx < 8 ? 'P1' : 'P2',
  }));

  const securityRequirements = [
    'All SQL statements must use parameterized queries (zero string interpolation of user input)',
    'Zero hardcoded API keys, secrets, or credentials inside source files',
    ...(analysis.needsAuth ? ['Use node:crypto scrypt password hashing + HMAC-SHA256 signed session tokens'] : []),
    ...(analysis.needsRbac ? ['Enforce role-based authorization middleware on privileged routes (401/403)'] : []),
    ...(analysis.needsMultiTenant ? ['Scope all database queries and mutations strictly by authenticated tenant_id'] : []),
  ];

  const runtimeConstraints = [
    'Node.js v22 LTS sandbox with PostgreSQL 16+ isolated tenant schemas (pg Pool) — no native C/C++ npm addons',
    'Offline code execution sandbox (network egress restricted to npm registry during install only)',
    'Custom backend listens on 127.0.0.1:${process.env.PORT} and exposes GET /api/health',
  ];

  return {
    title,
    summary: analysis.summary,
    scale: analysis.scale,
    goals: [
      `Deliver a modular, verified ${analysis.scale}-scale full-stack web application`,
      ...(analysis.needsDatabase ? ['Persist all domain records cleanly in PostgreSQL 16+ with safe additive migrations'] : []),
      ...(analysis.needsAuth ? ['Protect routes with real authentication and role-based access control'] : []),
      'Pass automated build, integration tests, and clean deployment artifact generation',
    ],
    userRoles,
    domainEntities,
    functionalRequirements,
    nonFunctionalRequirements: analysis.nonFunctionalRequirements,
    securityRequirements,
    runtimeConstraints,
  };
}

function inferModuleFromRequirement(desc: string, analysis: RequirementAnalysis): string {
  if (/\b(auth|login|register|rbac|role|permission|tenant)\b/i.test(desc)) return 'auth-security';
  if (/\b(schema|database|sqlite|table|migration|tabel)\b/i.test(desc)) return 'database';
  if (/\b(product|inventory|stock|sku|catalog|gudang|barang)\b/i.test(desc)) return 'inventory';
  if (/\b(order|checkout|invoice|cart|pesanan|transaksi)\b/i.test(desc)) return 'orders';
  if (/\b(ui|frontend|dashboard|page|form|table|tampilan|halaman)\b/i.test(desc)) return 'frontend';
  if (/\b(test|qa|verify|deploy|docker|ci)\b/i.test(desc)) return 'qa-devops';
  return analysis.needsBackendApi ? 'core-api' : 'frontend';
}

export function generateArchitecturePlan(prd: ProjectPrd, existingFiles: string[] = []): ArchitecturePlan {
  const entitySet = new Set(prd.domainEntities.map((e) => e.name));
  const hasTenant = entitySet.has('tenants');
  const hasAuth = entitySet.has('users') || prd.userRoles.length > 1;
  const hasDb = prd.domainEntities.length > 0;
  const hasBackend = hasDb || hasAuth || prd.scale === 'high' || prd.scale === 'enterprise';

  const modules: ArchitectureModule[] = [];
  const apiEndpoints: ArchitecturePlan['apiEndpoints'] = [];
  const databaseTables: ArchitecturePlan['databaseTables'] = prd.domainEntities.map((e) => ({
    name: e.name,
    purpose: `Stores ${e.name} records (${e.fields.join(', ')})`,
    tenantScoped: hasTenant && e.name !== 'tenants',
  }));

  if (hasDb) {
    modules.push({
      id: 'mod_database',
      name: 'Database Schema & Migrations',
      layer: 'database',
      responsibilities: [
        'Define normalized PostgreSQL 16+ tables, foreign keys, and indexes in schema.sql',
        'Provide additive migration helper using PostgreSQL 16+ (pg Pool + PG_TENANT_SCHEMA)',
      ],
      files: ['schema.sql', 'server/db.ts'],
      dependsOnModules: [],
    });
  }

  modules.push({
    id: 'mod_shared',
    name: 'Shared Contracts & Validators',
    layer: 'shared',
    responsibilities: ['Shared domain types, DTO validation helpers, and status constants'],
    files: ['shared/types.ts'],
    dependsOnModules: [],
  });

  if (hasAuth) {
    modules.push({
      id: 'mod_auth',
      name: 'Authentication, RBAC & Tenant Security',
      layer: 'security',
      responsibilities: [
        'Password hashing with node:crypto scrypt and constant-time verification',
        'Signed session tokens, RBAC role guards, and tenant isolation middleware',
      ],
      files: ['server/auth.ts'],
      dependsOnModules: hasDb ? ['mod_database', 'mod_shared'] : ['mod_shared'],
    });
    apiEndpoints.push(
      { method: 'POST', path: '/api/auth/register', authRequired: false },
      { method: 'POST', path: '/api/auth/login', authRequired: false },
      { method: 'GET', path: '/api/auth/me', authRequired: true }
    );
  }

  if (hasBackend) {
    const domainModules: Array<{ id: string; name: string; file: string; entities: string[]; route: string }> = [];
    if (entitySet.has('products')) {
      domainModules.push({ id: 'mod_inventory', name: 'Inventory & Products Service', file: 'server/inventory.ts', entities: ['products'], route: '/api/products' });
    }
    if (entitySet.has('orders')) {
      domainModules.push({ id: 'mod_orders', name: 'Orders & Stock Workflow Service', file: 'server/orders.ts', entities: ['orders', 'order_items'], route: '/api/orders' });
    }
    if (entitySet.has('customers')) {
      domainModules.push({ id: 'mod_customers', name: 'CRM Customers Service', file: 'server/customers.ts', entities: ['customers'], route: '/api/customers' });
    }
    if (entitySet.has('tasks')) {
      domainModules.push({ id: 'mod_tasks', name: 'Tasks & Ticketing Service', file: 'server/tasks.ts', entities: ['tasks'], route: '/api/tasks' });
    }
    if (entitySet.has('audit_logs')) {
      domainModules.push({ id: 'mod_audit', name: 'Audit & Activity Logging Service', file: 'server/audit.ts', entities: ['audit_logs'], route: '/api/audit' });
    }
    if (domainModules.length === 0) {
      domainModules.push({ id: 'mod_core_service', name: 'Core Domain API Service', file: 'server/service.ts', entities: Array.from(entitySet), route: '/api/items' });
    }

    for (const dm of domainModules) {
      const deps = [
        ...(hasDb ? ['mod_database'] : []),
        'mod_shared',
        ...(hasAuth ? ['mod_auth'] : []),
        ...(dm.id === 'mod_orders' && domainModules.some((x) => x.id === 'mod_inventory') ? ['mod_inventory'] : []),
      ];
      modules.push({
        id: dm.id,
        name: dm.name,
        layer: 'backend',
        responsibilities: [`Business logic and parameterized persistence for ${dm.entities.join(', ')}`],
        files: [dm.file],
        dependsOnModules: deps,
      });
      apiEndpoints.push(
        { method: 'GET', path: dm.route, authRequired: hasAuth },
        { method: 'POST', path: dm.route, authRequired: hasAuth, roleScope: prd.userRoles.length > 2 ? 'admin|manager' : undefined }
      );
    }

    modules.push({
      id: 'mod_server_entry',
      name: 'HTTP Server & API Router',
      layer: 'backend',
      responsibilities: ['Wire Express/HTTP routes, /api/health, error handling, and graceful shutdown'],
      files: ['server/index.ts'],
      dependsOnModules: modules.filter((m) => m.layer === 'backend' || m.layer === 'security' || m.layer === 'database').map((m) => m.id),
    });
    apiEndpoints.unshift({ method: 'GET', path: '/api/health', authRequired: false });
  }

  modules.push({
    id: 'mod_frontend',
    name: 'Web Frontend Application',
    layer: 'frontend',
    responsibilities: ['Responsive UI shell, module navigation, forms, tables, and live ./api/* integration'],
    files: existingFiles.some((f) => f.startsWith('src/')) ? ['index.html', 'src/App.tsx'] : ['index.html', 'src/app.js'],
    dependsOnModules: hasBackend ? ['mod_shared', 'mod_server_entry'] : ['mod_shared'],
  });

  modules.push({
    id: 'mod_qa',
    name: 'Automated Integration & Regression Suite',
    layer: 'qa',
    responsibilities: ['Verify domain logic, auth/RBAC 401/403, multi-tenant isolation, and HTTP APIs via node:test'],
    files: ['tests/integration.test.mjs'],
    dependsOnModules: hasBackend ? ['mod_server_entry', 'mod_frontend'] : ['mod_frontend'],
  });

  modules.push({
    id: 'mod_devops',
    name: 'Build, Config & Release Readiness',
    layer: 'devops',
    responsibilities: ['Ensure package.json scripts, .env.example, and clean exportable deployment artifacts'],
    files: ['package.json', '.env.example'],
    dependsOnModules: ['mod_qa'],
  });

  const dependencies = hasBackend ? ['express'] : [];
  const devDependencies: string[] = [];

  const risks: ArchitecturePlan['risks'] = [
    ...(hasTenant
      ? [{ area: 'Multi-tenant isolation', level: 'high' as const, mitigation: 'Require tenant_id predicate on every SQL query and test cross-tenant rejection in integration tests.' }]
      : []),
    ...(hasAuth
      ? [{ area: 'Authentication & RBAC', level: 'high' as const, mitigation: 'Use node:crypto scrypt + HMAC tokens with timingSafeEqual and test 401/403 enforcement.' }]
      : []),
    ...(hasDb
      ? [{ area: 'Schema evolution', level: 'medium' as const, mitigation: 'Use additive CREATE TABLE IF NOT EXISTS migrations and verify via check_migrations.' }]
      : []),
    { area: 'Sandbox runtime constraints', level: 'medium', mitigation: 'Use Node 22 with PostgreSQL 16+ (pg Pool) and node:test with zero native C++ addons.' },
  ];

  return {
    stack: {
      runtime: 'Node.js 22 LTS (CARMEN isolated sandbox)',
      backend: hasBackend ? 'Node.js + Express / node:http REST API' : 'Static Web + Optional PostgreSQL 16+ Auto-API',
      database: hasDb ? 'PostgreSQL 16+ (isolated tenant schema via pg Pool)' : 'None required',
      frontend: 'HTML5 + Modern ES Modules / React + Tailwind CSS',
      testing: 'Node.js built-in test runner (node --test)',
      deployment: 'Self-Hosted Docker / Clean ZIP + Static Targets (when backend-free)',
    },
    dependencies,
    devDependencies,
    modules,
    databaseTables,
    apiEndpoints,
    risks,
  };
}

function roleForLayer(layer: ArchitectureModule['layer']): EngineeringRole {
  switch (layer) {
    case 'database':
      return 'database_engineer';
    case 'security':
      return 'security_engineer';
    case 'backend':
    case 'shared':
      return 'backend_engineer';
    case 'frontend':
      return 'frontend_engineer';
    case 'qa':
      return 'qa_engineer';
    case 'devops':
      return 'devops_engineer';
    default:
      return 'product_architect';
  }
}

function milestoneForLayer(layer: ArchitectureModule['layer']): string {
  switch (layer) {
    case 'database':
    case 'shared':
      return 'M1: Foundation & Schema';
    case 'security':
    case 'backend':
      return 'M2: Core Backend & Security';
    case 'frontend':
      return 'M3: Frontend Integration';
    case 'qa':
    case 'devops':
      return 'M4: Verification & Release';
  }
}

export function decomposeIntoTaskGraph(prd: ProjectPrd, architecture: ArchitecturePlan): WorkflowTaskSpec[] {
  const moduleToTaskId = new Map<string, string>();
  const tasks: WorkflowTaskSpec[] = [];

  // Assign stable task IDs first
  architecture.modules.forEach((mod, idx) => {
    moduleToTaskId.set(mod.id, `task_${idx + 1}_${mod.id.replace(/^mod_/, '')}`);
  });

  // Track file ownership across parallel siblings to guarantee disjoint ownedFiles per task
  const claimedFiles = new Set<string>();

  for (const mod of architecture.modules) {
    const taskId = moduleToTaskId.get(mod.id)!;
    const dependsOn = mod.dependsOnModules
      .map((depModId) => moduleToTaskId.get(depModId))
      .filter((id): id is string => Boolean(id && id !== taskId));

    const ownedFiles = mod.files.filter((f) => {
      if (claimedFiles.has(f)) return false;
      claimedFiles.add(f);
      return true;
    });

    const stage: WorkflowStage =
      mod.layer === 'qa'
        ? 'TEST'
        : mod.layer === 'devops'
          ? 'RELEASE'
          : 'IMPLEMENTATION';

    const complexity: 'low' | 'medium' | 'high' =
      mod.layer === 'security' || mod.layer === 'backend' || prd.scale === 'enterprise'
        ? 'high'
        : mod.layer === 'shared' || mod.layer === 'devops'
          ? 'low'
          : 'medium';

    const risk: RiskLevel =
      mod.layer === 'security' || mod.layer === 'database'
        ? 'high'
        : mod.layer === 'backend' || mod.layer === 'qa'
          ? 'medium'
          : 'low';

    const acceptanceCriteria: string[] = [
      ...mod.responsibilities.slice(0, 2).map((r) => `Satisfies: ${r}`),
      ...(ownedFiles.length > 0 ? [`Produces valid, secret-free files: ${ownedFiles.join(', ')}`] : []),
      ...(mod.layer === 'database' ? ['Additive PostgreSQL schema passes validate_project & check_migrations'] : []),
      ...(mod.layer === 'qa' ? ['All unit and HTTP integration tests pass via node --test'] : []),
      ...(mod.layer === 'devops' ? ['Build/validation succeeds and release artifact is clean'] : []),
    ];

    tasks.push({
      id: taskId,
      title: mod.name,
      description: mod.responsibilities.join('; '),
      stage,
      assignedRole: roleForLayer(mod.layer),
      dependsOn,
      ownedFiles,
      acceptanceCriteria,
      milestone: milestoneForLayer(mod.layer),
      complexity,
      risk,
    });
  }

  const dagCheck = validateTaskDag(tasks);
  if (!dagCheck.valid) {
    throw new Error(`Invalid generated task DAG: ${dagCheck.reason}`);
  }
  return tasks;
}

export function validateTaskDag(tasks: Array<{ id: string; dependsOn: string[] }>): {
  valid: boolean;
  topologicalOrder?: string[];
  reason?: string;
} {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const t of tasks) {
    inDegree.set(t.id, 0);
    dependents.set(t.id, []);
  }

  for (const t of tasks) {
    for (const dep of t.dependsOn) {
      if (!byId.has(dep)) {
        return { valid: false, reason: `Task "${t.id}" depends on unknown task "${dep}".` };
      }
      if (dep === t.id) {
        return { valid: false, reason: `Task "${t.id}" depends on itself.` };
      }
      inDegree.set(t.id, (inDegree.get(t.id) || 0) + 1);
      dependents.get(dep)!.push(t.id);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const next of dependents.get(cur) || []) {
      const nextDeg = (inDegree.get(next) || 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (order.length !== tasks.length) {
    return { valid: false, reason: 'Cycle detected in task dependency graph.' };
  }
  return { valid: true, topologicalOrder: order };
}

export function computeMilestoneProgress(
  tasks: Array<{ milestone: string; status: string }>
): {
  milestones: MilestoneProgress[];
  totalTasks: number;
  completedTasks: number;
  failedTasks: number;
  completionRate: number;
} {
  const grouped = new Map<string, MilestoneProgress>();
  for (const t of tasks) {
    const cur = grouped.get(t.milestone) ?? {
      milestone: t.milestone,
      total: 0,
      completed: 0,
      failed: 0,
      running: 0,
      pending: 0,
      percentComplete: 0,
    };
    cur.total += 1;
    if (t.status === 'completed') cur.completed += 1;
    else if (t.status === 'failed') cur.failed += 1;
    else if (t.status === 'running') cur.running += 1;
    else cur.pending += 1;
    cur.percentComplete = Math.round((cur.completed / cur.total) * 100);
    grouped.set(t.milestone, cur);
  }

  const milestones = Array.from(grouped.values()).sort((a, b) => a.milestone.localeCompare(b.milestone));
  const totalTasks = tasks.length;
  const completedTasks = tasks.filter((t) => t.status === 'completed').length;
  const failedTasks = tasks.filter((t) => t.status === 'failed').length;
  const completionRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) / 100 : 1;
  return { milestones, totalTasks, completedTasks, failedTasks, completionRate };
}
