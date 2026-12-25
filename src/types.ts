import type { ModelAvailability, ModelCreatorId, ModelIdentity } from '../shared/modelIdentity';

export type { ModelAvailability, ModelCreatorId, ModelIdentity };

export type Locale = 'id' | 'en';
export type ThemeMode = 'dark' | 'light';
export type AccentColorId = 'crimson' | 'cobalt' | 'emerald' | 'amber' | 'indigo';
export type ProjectType = 'web';

export type BuiltInProviderId = 'anthropic' | 'openai' | 'openrouter' | 'groq' | 'gemini' | 'coarena';
export type LocalProviderId = 'ollama' | 'lmstudio';
export type ProviderType = BuiltInProviderId | LocalProviderId | 'custom';

export type ModelTier = 'free' | 'paid' | 'unknown';
export type TriState = 'yes' | 'no' | 'unknown';

export type ProviderErrorCode =
  | 'AUTH_INVALID'
  | 'RATE_LIMIT'
  | 'QUOTA_EXCEEDED'
  | 'MODEL_NOT_FOUND'
  | 'CONTEXT_TOO_LONG'
  | 'TOOL_ARGS_TRUNCATED'
  | 'PROVIDER_DOWN'
  | 'UNKNOWN';

export type UserRole = 'user' | 'admin';

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  isActive: boolean;
  locale: Locale;
  theme: ThemeMode;
  defaultProviderKeyId: string | null;
  defaultModelId: string | null;
  fallbackProviderKeyId: string | null;
  fallbackModelId: string | null;
  createdAt: string;
}

export interface AdminPlatformKeyStatus {
  provider: BuiltInProviderId;
  configured: boolean;
  source: 'db' | 'env' | 'none';
  keyLast4: string | null;
  updatedAt: string | null;
}

export interface AdminUserSummary {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  isActive: boolean;
  projectsCount: number;
  createdAt: string;
}

export interface AdminAuditLogEntry {
  id: string;
  actorUserId: string | null;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface AdminSettings {
  publicRegistrationEnabled: boolean;
}

export interface OllamaModelOptions {
  num_ctx?: number;
  num_predict?: number;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  repeat_penalty?: number;
  seed?: number;
  stop?: string[];
  think?: boolean;
  format?: 'json' | Record<string, unknown>;
  keep_alive?: string | number;
}

export interface OllamaModelMetadata {
  model: string;
  contextLength: number | null;
  parameterSize?: string;
  quantization?: string;
  family?: string;
  capabilities: string[];
  parameters?: string;
}

export interface ProviderKeyRecord {
  id: string;
  provider: ProviderType;
  label: string;
  keyLast4: string;
  tierDeclared: ModelTier;
  baseUrl?: string | null;
  authHeader?: string | null;
  chatPath?: string | null;
  customModels?: string[];
  supportsTools: TriState;
  supportsVision: TriState;
  extraHeaderKeys?: string[];
  ollamaOptions?: OllamaModelOptions;
  isServerEnv?: boolean;
  localOnly?: boolean;
  lastTestStatus?: 'ok' | 'error' | null;
  lastTestMessage?: string | null;
  logoUrl?: string | null;
  createdAt: string;
}

export interface ProviderModel {
  id: string;
  name: string;
  provider: ProviderType;
  providerKeyId: string;
  providerLabel: string;
  tier: ModelTier;
  tierNote?: string;
  toolCalling: TriState;
  vision: TriState;
  thinking?: TriState;
  streaming?: boolean;
  structuredOutput?: TriState;
  availability?: ModelAvailability;
  maxContext: number | 'unknown';
  maxOutput: number | 'unknown';
  promptPricePerMillion?: number | null;
  completionPricePerMillion?: number | null;
  source: string;
  lastVerified: string;
  isNonChat?: boolean;
  identity?: ModelIdentity;
  ollamaMetadata?: OllamaModelMetadata;
}

export type AgentPermissionMode = 'ask' | 'auto';
export type StoredPermissionMode = AgentPermissionMode | null;
export type PermissionRiskCategory =
  | 'delete'
  | 'outside_project'
  | 'network'
  | 'git_push'
  | 'free_sandbox_command';

export interface PermissionRequestEvent {
  approvalId: string;
  projectId: string;
  tool: string;
  target: string;
  command?: string;
  reason: string;
  riskCategories: PermissionRiskCategory[];
  sandboxMode: 'normal' | 'container' | 'host';
  createdAt: string;
}

export interface PermissionResolvedEvent {
  approvalId: string;
  decision: 'allow' | 'deny' | 'timeout' | 'cancelled';
}

export interface ProjectSummary {
  id: string;
  name: string;
  type: ProjectType;
  stack: string;
  archived: boolean;
  rules: string;
  fileCount: number;
  versionCount: number;
  lockedPaths?: string[];
  sandboxNetworkEnabled?: boolean;
  permissionMode?: StoredPermissionMode;
  effectivePermissionMode?: AgentPermissionMode;
  createdAt: string;
  updatedAt: string;
}

export interface FreeSandboxStatusInfo {
  mode: 'normal' | 'container' | 'host';
  requested: string;
  active: boolean;
  offlineOnly: boolean;
  networkAllowlist: string[];
  image: string;
  reason: string | null;
  limits: {
    cpuLimit: number;
    memoryLimitMb: number;
    diskLimit: string;
    idleMinutes: number;
    idleTimeoutMs?: number;
  };
}

export interface GitHubConnectionStatus {
  connected: boolean;
  username: string | null;
  tokenLast4: string | null;
  updatedAt: string | null;
}

export interface ProjectGitRemote {
  repoUrl: string;
  owner: string;
  repoName: string;
  defaultBranch: string;
}

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  message: string;
}

export interface ProjectGitStatus {
  initialized: boolean;
  branch: string;
  branches: string[];
  clean: boolean;
  modified: string[];
  added: string[];
  deleted: string[];
  untracked: string[];
  conflicted: string[];
  ahead: number;
  behind: number;
  commitsCount: number;
  remote: ProjectGitRemote | null;
}

export interface VisualSelectedElement {
  tagName: string;
  id: string;
  className: string;
  text: string;
  selector: string;
  computedStyles?: {
    color?: string;
    backgroundColor?: string;
    fontSize?: string;
    padding?: string;
  };
}

export interface ProjectFile {
  id: string;
  projectId: string;
  path: string;
  content: string;
  hash: string;
  updatedAt: string;
}

export interface ProjectVersion {
  id: string;
  projectId: string;
  messageId: string | null;
  label: string;
  fileCount: number;
  createdAt: string;
}

export interface ToolActionEvent {
  id: string;
  tool:
    | 'write_file'
    | 'edit_file'
    | 'read_file'
    | 'delete_file'
    | 'list_files'
    | 'search_files'
    | 'google_search'
    | 'create_directory'
    | 'inspect_dependencies'
    | 'workspace_diff'
    | 'update_project_memory'
    | 'rollback_checkpoint'
    | 'run_command'
    | 'install_dependencies'
    | 'run_tests'
    | 'build_project'
    | 'validate_project'
    | 'read_logs'
    | 'query_code_index'
    | 'inspect_runtime'
    | 'verify_browser'
    | 'check_migrations'
    | 'web_search'
    | 'web_fetch';
  target: string;
  status: 'running' | 'success' | 'error';
  detail?: string;
}

export interface BrowserVerificationCheck {
  name: string;
  status: 'PASS' | 'FAIL' | 'WARN';
  detail: string;
}

export interface BrowserVerificationReport {
  status: 'PASS' | 'FAIL' | 'BLOCKED';
  projectId: string;
  checkedAt: string;
  durationMs: number;
  httpStatus: number;
  title: string;
  routePath: string;
  blockedReason?: string;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: Array<{ url: string; status: number }>;
  blockedExternalRequests: string[];
  brokenImages: string[];
  blankRoot: boolean;
  desktopOverflowPx: number;
  mobileOverflowPx: number;
  interactiveCounts: {
    buttons: number;
    links: number;
    inputs: number;
    forms: number;
  };
  checks: BrowserVerificationCheck[];
  summary: string;
  screenshotDataUrl?: string;
}

export interface AgentPlanStep {
  id: string;
  phase: 'inspect' | 'design' | 'implement' | 'verify' | 'repair';
  title: string;
  status: 'pending' | 'running' | 'done' | 'failed';
}

export interface AgentPlanRiskItem {
  area: 'security' | 'database' | 'architecture' | 'runtime' | 'performance';
  severity: 'low' | 'medium' | 'high';
  detail: string;
}

export interface AgentPlanSummary {
  intent: 'new_app' | 'fullstack_feature' | 'bug_repair' | 'simple_edit' | 'architecture_discuss';
  complexity: 'low' | 'medium' | 'high';
  objective: string;
  requiresHeavyPlanning: boolean;
  steps: AgentPlanStep[];
  ambiguities?: string[];
  missingTechnicalInfo?: string[];
  architecturalRisks?: AgentPlanRiskItem[];
}

export interface FallbackEvent {
  fromProvider: ProviderType;
  fromModel: string;
  toProvider: ProviderType;
  toModel: string;
  errorCode: ProviderErrorCode;
  reason: string;
}

export interface ChatMessage {
  id: string;
  projectId: string;
  role: 'user' | 'assistant';
  content: string;
  mode?: 'build' | 'discuss';
  plan?: string | null;
  toolEvents: ToolActionEvent[];
  provider?: string | null;
  model?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  estimatedCostUsd?: number | null;
  versionId?: string | null;
  createdAt: string;
}

export interface EnvVarItem {
  id: string;
  key: string;
  maskedValue: string;
  updatedAt: string;
}

export interface BuildLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
}

export interface SandboxIsolationStatus {
  driver: 'docker' | 'podman' | 'linux-namespace' | 'restricted-host';
  osLevelIsolation: boolean;
  filesystemIsolated: boolean;
  pidIsolated: boolean;
  pidLimitEnforced: boolean;
  privilegeDropped: boolean;
  networkIsolated: boolean;
  resourceQuotasEnforced: boolean;
  details: string;
}

export interface TerminalLogEntry {
  id: string;
  process: 'dev' | 'install' | 'build';
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
}

export interface DatabaseTableInfo {
  name: string;
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
}

export interface RuntimeOverviewSummary {
  activeAdapterId: string;
  capabilities?: {
    id: string;
    displayName: string;
    mode: string;
    available: boolean;
    reason?: string | null;
  };
}

export interface DatabaseIsolationInfo {
  engine: 'sqlite-isolated-file' | 'postgres-tenant-schema';
  platformDatabase?: 'postgres';
  tenantSchema: string;
  tenantSchemaReserved?: string;
  isolated: boolean;
  coreTablesSeparated: boolean;
  note?: string;
}

export interface ProjectArchitectureInfo {
  stackKind: 'static' | 'sqlite-crud' | 'modular-spa' | 'fullstack-custom-backend';
  hasFrontend: boolean;
  frontendEntry: string | null;
  hasSchemaSql: boolean;
  hasCustomBackend: boolean;
  backendEntry: string | null;
}

export interface BackendRuntimeStatus {
  projectId: string;
  status: 'stopped' | 'starting' | 'running' | 'error';
  pid: number | null;
  port: number | null;
  entryPoint: string | null;
  healthy: boolean;
  driver: string | null;
  startedAt: string | null;
  lastHealthCheckAt: string | null;
  restartCount: number;
  lastError: string | null;
}

export interface PreviewHealthReport {
  healthy: boolean;
  status: 'running' | 'empty' | 'error' | 'installing';
  hasIndexHtml: boolean;
  isStarterTemplate: boolean;
  schemaSynced: boolean;
  tableCount: number;
  lastError: string | null;
  checkedAt: string;
  lifecycleState?: 'active' | 'sleeping' | 'waking';
  lastActivityAt?: string;
  idleTimeoutMs?: number;
  installingDependencies?: boolean;
  installStatus?: 'idle' | 'installing' | 'ready' | 'error';
  installPackageManager?: 'npm' | 'bun';
  missingPackages?: string[];
  architecture?: ProjectArchitectureInfo;
  backend?: BackendRuntimeStatus | null;
}

export type DeploymentTarget = 'vercel' | 'netlify' | 'cloudflare-pages' | 'render' | 'self-hosted';

export interface DeployTokenStatus {
  target: Exclude<DeploymentTarget, 'self-hosted'>;
  configured: boolean;
  maskedToken: string | null;
  updatedAt: string | null;
}

export interface DeploymentRecord {
  id: string;
  projectId: string;
  target: DeploymentTarget;
  status: 'pending' | 'ready' | 'failed';
  deploymentUrl: string | null;
  externalId: string | null;
  logs: BuildLogEntry[];
  projectName: string;
  createdAt: string;
}

export interface ToastNotification {
  id: string;
  type: 'success' | 'error';
  title: string;
  message: string;
  projectId?: string;
  downloadUrl?: string;
  actionLabel?: string;
  openProjectLabel?: string;
}

export interface DashboardActivityItem {
  id: string;
  kind: 'edit' | 'deployment';
  projectId: string;
  projectName: string;
  projectType: ProjectType;
  title: string;
  detail: string;
  status: 'success' | 'failed' | 'running' | 'info';
  createdAt: string;
}

export interface ActivityLogEntry {
  id: string;
  kind: 'project';
  projectId: string;
  projectName: string;
  projectType: ProjectType;
  detail: string;
  status: 'success' | 'failed' | 'running' | 'info';
  createdAt: string;
}

export type SkillCategory =
  | 'frontend'
  | 'backend'
  | 'development'
  | 'architecture'
  | 'database'
  | 'api'
  | 'security'
  | 'testing'
  | 'debugging'
  | 'devops'
  | 'cloud'
  | 'mobile'
  | 'release'
  | 'ai-engineering'
  | 'agents';

export type SkillPermission = 'READ' | 'WRITE' | 'EXECUTE' | 'NETWORK' | 'DATABASE' | 'DEPLOY';
export type SkillTrustLevel = 'BUILTIN' | 'VERIFIED' | 'APPROVED' | 'DRAFT' | 'UNTRUSTED';
export type SkillSource = 'builtin' | 'created' | 'imported' | 'marketplace';
export type SkillInvocationMode = 'auto' | 'manual' | 'advanced';

export interface SkillProvenance {
  origin: 'carmen-builtin' | 'community-inspired' | 'user-created' | 'imported' | 'remote';
  sourceRepos?: string[];
  license?: string;
  researchedAt?: string;
}

export interface SkillQualitySummary {
  score: number;
  grade: 'A' | 'B' | 'C';
  checksPassed: number;
  checksTotal: number;
  missingRecommendedSections: string[];
}

export interface SkillInstallHistoryItem {
  id: string;
  skillId: string;
  skillSlug: string;
  skillName: string;
  action: 'install' | 'enable' | 'disable' | 'update' | 'import' | 'uninstall' | 'approve';
  version: string;
  source: string;
  detail: string | null;
  createdAt: string;
}

export interface SkillManifestSummary {
  category: SkillCategory;
  version: string;
  tags: string[];
  frameworks?: string[];
  tools: string[];
  permissions: SkillPermission[];
  triggers: string[];
  dependencies: string[];
  conflicts: string[];
  executionMode: 'sequential' | 'parallel-safe';
  verification: string[];
  examples: string[];
  hasReferences: boolean;
  hasScripts: boolean;
  provenance?: SkillProvenance;
  quality?: SkillQualitySummary;
}

export interface SkillMetadataItem {
  id: string;
  slug: string;
  name: string;
  category: SkillCategory;
  description: string;
  source: SkillSource;
  trustLevel: SkillTrustLevel;
  enabled: boolean;
  projectEnabled?: boolean;
  approvedPermissions: SkillPermission[];
  currentVersion: string;
  manifest: SkillManifestSummary;
  checksum: string;
  ownerUserId: string | null;
  referencePaths: string[];
  scriptPaths: string[];
  assetPaths: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SkillPackageDetail extends SkillMetadataItem {
  skillMd: string;
  references: Record<string, string>;
  scripts: Record<string, string>;
  assets: Record<string, string>;
}

export interface SkillVersionItem {
  id: string;
  skillId: string;
  version: string;
  skillMd: string;
  manifest: SkillManifestSummary;
  checksum: string;
  changelog: string;
  createdByUserId: string | null;
  createdAt: string;
}

export interface RegisteredAgentToolInfo {
  name: string;
  category: string;
  requiredPermission: SkillPermission;
  mutating: boolean;
  description: string;
}

export interface SkillAnalyticsSummary {
  totalExecutions: number;
  successCount: number;
  failedCount: number;
  fallbackCount: number;
  deniedCount: number;
  avgDurationMs: number;
  topSkills: Array<{
    skillName: string;
    total: number;
    successRate: number;
    avgDurationMs: number;
  }>;
  recentExecutions: Array<{
    id: string;
    projectId: string | null;
    skillName: string;
    mode: SkillInvocationMode;
    status: string;
    confidence: number;
    reason: string;
    fallbackUsed: boolean;
    errorSummary: string | null;
    durationMs: number;
    createdAt: string;
  }>;
}

export interface MarketplaceSkillItem {
  slug: string;
  name: string;
  category: SkillCategory;
  description: string;
  version: string;
  sourceType: 'curated-builtin' | 'remote';
  installed: boolean;
  enabled: boolean;
  trustBadge: string;
  permissions: SkillPermission[];
  tags?: string[];
  frameworks?: string[];
  dependencies?: string[];
  conflicts?: string[];
  quality?: SkillQualitySummary;
  provenance?: SkillProvenance;
}

export interface MarketplaceCatalogData {
  items: MarketplaceSkillItem[];
  remoteConfigured: boolean;
  remoteAvailable: boolean;
  remoteNotice: string;
  totalBuiltinCount?: number;
  categories?: SkillCategory[];
  frameworks?: string[];
}

export interface SkillTurnTraceItem {
  skillName: string;
  reason: string;
  confidence?: number;
  explicit?: boolean;
  status: 'selected' | 'running' | 'success' | 'fallback' | 'denied';
  fallbackUsed?: boolean;
  missingPermissions?: SkillPermission[];
}

export type AgentTaskState =
  | 'idle'
  | 'planning'
  | 'executing'
  | 'verifying'
  | 'repairing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface VerificationStages {
  codeWritten: boolean;
  compiled: boolean;
  testsPassed: boolean;
  previewRunning: boolean;
  runtimeVerified: boolean;
  deployed: boolean;
}

export interface VerificationGateSummary {
  status: 'verified_pass' | 'verified_fail' | 'not_verified' | 'not_required';
  passedChecks: string[];
  failedChecks: string[];
  stages?: VerificationStages;
}
