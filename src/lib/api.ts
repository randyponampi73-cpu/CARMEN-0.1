import type {
  ActivityLogEntry,
  BackendRuntimeStatus,
  BrowserVerificationReport,
  ChatMessage,
  DashboardActivityItem,
  DatabaseIsolationInfo,
  DatabaseTableInfo,
  DeploymentRecord,
  DeploymentTarget,
  EnvVarItem,
  GitCommitSummary,
  GitHubConnectionStatus,
  MarketplaceCatalogData,
  ModelTier,
  PreviewHealthReport,
  ProjectFile,
  ProjectGitRemote,
  ProjectGitStatus,
  ProjectSummary,
  ProjectType,
  ProjectVersion,
  ProviderKeyRecord,
  ProviderModel,
  ProviderType,
  RegisteredAgentToolInfo,
  SandboxIsolationStatus,
  SkillAnalyticsSummary,
  SkillCategory,
  SkillInstallHistoryItem,
  SkillMetadataItem,
  SkillPackageDetail,
  SkillPermission,
  SkillVersionItem,
  TerminalLogEntry,
  TriState,
  UserProfile,
} from '../types';
import {
  deleteEncryptedVaultItems,
  isEncryptedIndexedDbVaultSupported,
  LEGACY_LOCAL_KEYS_STORAGE,
  readEncryptedVaultItems,
  writeEncryptedVaultItems,
} from './localKeyVault';

let inMemorySessionToken: string | null = null;
let unauthorizedHandler: ((message: string) => void) | null = null;
let defaultUnauthorizedMessage = 'Sesi tidak ditemukan. Silakan masuk terlebih dahulu.';

export function setSessionToken(token: string | null): void {
  inMemorySessionToken = token && token.trim() ? token.trim() : null;
}

export function getSessionToken(): string | null {
  return inMemorySessionToken;
}

function isRunningInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function getAuthHeaders(): Record<string, string> {
  return inMemorySessionToken ? { Authorization: `Bearer ${inMemorySessionToken}` } : {};
}

export function setUnauthorizedHandler(handler: ((message: string) => void) | null): void {
  unauthorizedHandler = handler;
}

export function setDefaultUnauthorizedMessage(message: string): void {
  defaultUnauthorizedMessage = message || defaultUnauthorizedMessage;
}

export function notifyUnauthorized(message?: string): void {
  inMemorySessionToken = null;
  if (unauthorizedHandler) {
    unauthorizedHandler(message || defaultUnauthorizedMessage);
  }
}

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const embeddedHeaders: Record<string, string> = isRunningInIframe() ? { 'X-Carmen-Embedded': '1' } : {};
  const res = await fetch(url, {
    credentials: 'include',
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...embeddedHeaders,
      ...getAuthHeaders(),
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const errPayload = data as { error?: string; message?: string; code?: string };
    const errMsg = errPayload?.error || errPayload?.message || `HTTP ${res.status}`;
    const isAuthAttempt =
      url.startsWith('/api/auth/login') ||
      url.startsWith('/api/auth/register') ||
      url.startsWith('/api/auth/magic-link') ||
      url.startsWith('/api/auth/forgot-password') ||
      url.startsWith('/api/auth/reset-password');
    if (res.status === 401 && !isAuthAttempt) {
      notifyUnauthorized(errMsg);
    }
    throw new ApiError(errMsg, res.status, typeof errPayload?.code === 'string' ? errPayload.code : undefined);
  }
  return data as T;
}

export interface WorkspacePayload {
  project: ProjectSummary;
  previewToken?: string;
  previewOrigin?: string;
  runtimeStatus: 'running' | 'error';
  runtimeError: string | null;
  agentActive?: boolean;
  files: ProjectFile[];
  messages: ChatMessage[];
  versions: ProjectVersion[];
  envVars: EnvVarItem[];
  logs: TerminalLogEntry[];
  deployments?: DeploymentRecord[];
}

export const api = {
  // Auth
  session: async () => {
    const res = await request<{
      user: UserProfile | null;
      sessionToken?: string | null;
      demoEnabled?: boolean;
      emailEnabled?: boolean;
      passwordResetEmailEnabled?: boolean;
    }>('/api/auth/session');
    if (res.sessionToken) setSessionToken(res.sessionToken);
    else if (!res.user) setSessionToken(null);
    return res;
  },
  me: () => request<{ user: UserProfile }>('/api/auth/me'),
  login: async (email: string, password: string) => {
    const res = await request<{ user: UserProfile; sessionToken?: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    if (res.sessionToken) setSessionToken(res.sessionToken);
    return res;
  },
  register: async (email: string, password: string, name: string) => {
    const res = await request<{ user: UserProfile; sessionToken?: string; isNewUser: boolean }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password, name }),
    });
    if (res.sessionToken) setSessionToken(res.sessionToken);
    return res;
  },
  forgotPassword: async (email: string) => {
    return await request<{ ok: boolean; message: string }>('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  },
  resetPassword: async (token: string, newPassword: string) => {
    return await request<{ ok: boolean }>('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, newPassword }),
    });
  },
  magicLink: async (email: string) => {
    return await request<{ ok: boolean; requiresVerification: boolean; message: string }>('/api/auth/magic-link', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  },
  verifyMagicLink: async (token: string) => {
    const res = await request<{ user: UserProfile; sessionToken?: string; isNewUser: boolean }>(
      '/api/auth/magic-link/verify',
      {
        method: 'POST',
        body: JSON.stringify({ token }),
      }
    );
    if (res.sessionToken) setSessionToken(res.sessionToken);
    return res;
  },
  loginDemo: async () => {
    const res = await request<{ user: UserProfile; sessionToken?: string }>('/api/auth/demo', { method: 'POST' });
    if (res.sessionToken) setSessionToken(res.sessionToken);
    return res;
  },
  logout: async () => {
    try {
      return await request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
    } finally {
      setSessionToken(null);
    }
  },
  logoutAll: async () => {
    try {
      return await request<{ ok: boolean; revokedAt: string }>('/api/auth/logout-all', { method: 'POST' });
    } finally {
      setSessionToken(null);
    }
  },
  changePassword: async (currentPassword: string, newPassword: string) => {
    const res = await request<{ ok: boolean; sessionToken?: string }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    if (res.sessionToken) setSessionToken(res.sessionToken);
    return res;
  },
  updateProfile: (patch: Partial<UserProfile>) =>
    request<{ user: UserProfile }>('/api/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteAccount: async (password: string) => {
    const res = await request<{ ok: boolean }>('/api/auth/account', {
      method: 'DELETE',
      body: JSON.stringify({ password }),
    });
    setSessionToken(null);
    return res;
  },

  // Providers & Keys
  listKeys: () =>
    request<{
      keys: ProviderKeyRecord[];
      masterKeyConfigured?: boolean;
      undecryptableKeyIds?: string[];
      decryptionWarning?: string | null;
    }>('/api/providers/keys'),
  downloadProjectZip: async (projectId: string) => {
    const res = await fetch(`/api/projects/${projectId}/export.zip`, {
      credentials: 'include',
      headers: { ...getAuthHeaders() },
    });
    if (res.status === 401) {
      notifyUnauthorized();
      throw new Error(defaultUnauthorizedMessage);
    }
    if (!res.ok) {
      throw new Error(`Gagal mengekspor ZIP (HTTP ${res.status}).`);
    }
    const blob = await res.blob();
    const disp = res.headers.get('content-disposition') || '';
    const match = disp.match(/filename="([^"]+)"/);
    const filename = match?.[1] || `${projectId}.zip`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  addKey: (body: {
    provider: ProviderType;
    label: string;
    apiKey?: string; // optional for ollama/lmstudio
    tierDeclared: ModelTier;
    baseUrl?: string;
    authHeader?: string;
    chatPath?: string;
    customModels?: string[];
    extraHeaders?: Record<string, string>;
    supportsTools?: TriState;
    supportsVision?: TriState;
    ollamaOptions?: import('../types').OllamaModelOptions | null;
  }) => request<{ key: ProviderKeyRecord }>('/api/providers/keys', { method: 'POST', body: JSON.stringify(body) }),
  updateKey: (
    id: string,
    body: Partial<{
      label: string;
      apiKey: string;
      tierDeclared: ModelTier;
      baseUrl: string;
      authHeader: string;
      chatPath: string;
      customModels: string[];
      extraHeaders: Record<string, string> | null;
      supportsTools: TriState;
      supportsVision: TriState;
      ollamaOptions: import('../types').OllamaModelOptions | null;
    }>
  ) => request<{ key: ProviderKeyRecord }>(`/api/providers/keys/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteKey: (id: string) => request<{ ok: boolean }>(`/api/providers/keys/${id}`, { method: 'DELETE' }),
  testKey: (id: string) =>
    request<{ ok: boolean; message: string; errorCode?: string }>(`/api/providers/keys/${id}/test`, {
      method: 'POST',
    }),
  testEphemeralKey: (body: {
    provider: ProviderType;
    label?: string;
    apiKey?: string; // optional for ollama/lmstudio
    tierDeclared?: ModelTier;
    baseUrl?: string;
    authHeader?: string;
    chatPath?: string;
    customModels?: string[];
    extraHeaders?: Record<string, string>;
  }) =>
    request<{ ok: boolean; message: string; errorCode?: string }>('/api/providers/test-ephemeral', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listModels: (refresh = false) =>
    request<{ models: ProviderModel[]; warnings: string[] }>(`/api/providers/models${refresh ? '?refresh=1' : ''}`),
  listEphemeralModels: (body: {
    keyId?: string;
    provider: ProviderType;
    label?: string;
    apiKey?: string; // optional for ollama/lmstudio
    tierDeclared?: ModelTier;
    baseUrl?: string;
    authHeader?: string;
    chatPath?: string;
    customModels?: string[];
    extraHeaders?: Record<string, string>;
    supportsTools?: TriState;
    supportsVision?: TriState;
  }) =>
    request<{ models: ProviderModel[]; warnings: string[] }>('/api/providers/models/ephemeral', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getLocalProviderHealth: (provider?: 'ollama' | 'lmstudio', baseUrl?: string) => {
    const qs = new URLSearchParams();
    if (provider) qs.set('provider', provider);
    if (baseUrl) qs.set('baseUrl', baseUrl);
    const q = qs.toString();
    return request<{
      enabled?: boolean;
      message?: string;
      providers?: Array<{ provider: string; status: string; baseUrl?: string; error?: string; availableModels?: string[] }>;
    }>(`/api/providers/local/health${q ? `?${q}` : ''}`);
  },
  showLocalProviderModel: (model: string, baseUrl?: string) =>
    request<{ metadata: import('../types').OllamaModelMetadata }>('/api/providers/local/show', {
      method: 'POST',
      body: JSON.stringify({ model, baseUrl }),
    }),
  getModelIdentityCatalog: () =>
    request<{
      creators: Array<{
        id: string;
        displayName: string;
        shortName: string;
        logoPath: string;
        monochrome: boolean;
        fallbackMonogram: string;
        accentColor: string;
      }>;
      providers: Array<{
        id: string;
        displayName: string;
        shortName: string;
        logoPath: string;
        monochrome: boolean;
        fallbackMonogram: string;
        accentColor: string;
      }>;
    }>('/api/models/identity'),

  // Projects & Templates
  listTemplates: () =>
    request<{
      templates: Array<{
        id: string;
        name: string;
        nameEn: string;
        description: string;
        descriptionEn: string;
        type: ProjectType;
        stack: string;
      }>;
    }>('/api/templates'),
  listProjects: () => request<{ projects: ProjectSummary[] }>('/api/projects'),
  createProject: (body: { name?: string; type?: ProjectType; templateId?: string; initialPrompt?: string }) =>
    request<{ project: ProjectSummary }>('/api/projects', { method: 'POST', body: JSON.stringify(body) }),
  importZipProject: (body: { name: string; type: ProjectType; zipBase64: string }) =>
    request<{
      projectId: string;
      fileCount: number;
      installingDependencies?: boolean;
      scrubbedFiles?: string[];
      warning?: string | null;
    }>('/api/projects/import-zip', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  importGitHubProject: (body: { repoUrl: string; branch?: string; name?: string }) =>
    request<{
      project: ProjectSummary;
      fileCount: number;
      branch: string;
      scrubbedFiles?: string[];
      warning?: string | null;
    }>('/api/projects/import-github', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateProject: (
    id: string,
    body: Partial<{
      name: string;
      archived: boolean;
      rules: string;
      lockedPaths: string[];
      sandboxNetworkEnabled: boolean;
      confirmedNetworkEnable: boolean;
      permissionMode: import('../types').StoredPermissionMode | 'default';
    }>
  ) =>
    request<{
      ok: boolean;
      sandboxNetworkEnabled?: boolean;
      permissionMode?: import('../types').StoredPermissionMode;
      effectivePermissionMode?: import('../types').AgentPermissionMode;
      containerReconfigured?: boolean;
    }>(`/api/projects/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  duplicateProject: (id: string) =>
    request<{ id: string; name: string }>(`/api/projects/${id}/duplicate`, { method: 'POST' }),
  deleteProject: (id: string) => request<{ ok: boolean }>(`/api/projects/${id}`, { method: 'DELETE' }),

  // Workspace & Activity
  getActivity: () =>
    request<{ recentActivity: DashboardActivityItem[]; activityLog: ActivityLogEntry[] }>('/api/activity'),
  getWorkspace: (id: string) => request<WorkspacePayload>(`/api/projects/${id}/workspace`),
  saveFile: (projectId: string, path: string, content: string) =>
    request<{ ok: boolean; path: string; runtimeStatus: 'running' | 'error'; runtimeError: string | null }>(
      `/api/projects/${projectId}/files`,
      { method: 'PUT', body: JSON.stringify({ path, content }) }
    ),
  deleteFile: (projectId: string, filePath: string) =>
    request<{ ok: boolean }>(`/api/projects/${projectId}/files?path=${encodeURIComponent(filePath)}`, {
      method: 'DELETE',
    }),
  stopChat: (projectId: string) => request<{ ok: boolean }>(`/api/projects/${projectId}/chat/stop`, { method: 'POST' }),
  getPendingChatApprovals: (projectId: string) =>
    request<{ approvals: import('../types').PermissionRequestEvent[] }>(
      `/api/projects/${projectId}/chat/approvals`
    ),
  respondChatApproval: (projectId: string, approvalId: string, decision: 'allow' | 'deny') =>
    request<{ ok: boolean; approvalId: string; decision: 'allow' | 'deny' }>(
      `/api/projects/${projectId}/chat/approval`,
      {
        method: 'POST',
        body: JSON.stringify({ approvalId, decision }),
      }
    ),
  restoreVersion: (projectId: string, versionId: string) =>
    request<{ ok: boolean }>(`/api/projects/${projectId}/versions/${versionId}/restore`, { method: 'POST' }),
  getVersionDiff: (projectId: string, versionId: string) =>
    request<{ label: string; diffs: Array<{ path: string; before: string; after: string; changed: boolean }> }>(
      `/api/projects/${projectId}/versions/${versionId}/diff`
    ),
  addEnvVar: (projectId: string, key: string, value: string) =>
    request<{ ok: boolean }>(`/api/projects/${projectId}/env`, {
      method: 'POST',
      body: JSON.stringify({ key, value }),
    }),
  deleteEnvVar: (projectId: string, envId: string) =>
    request<{ ok: boolean }>(`/api/projects/${projectId}/env/${envId}`, { method: 'DELETE' }),
  getPreviewToken: (projectId: string) =>
    request<{ token: string; previewOrigin: string; expiresInSeconds: number }>(`/api/projects/${projectId}/preview-token`),
  runTerminalCommand: (projectId: string, cmd: string) =>
    request<{
      ok: boolean;
      output: string;
      stdout?: string;
      stderr?: string;
      exitCode?: number;
      durationMs?: number;
      timedOut?: boolean;
      killed?: boolean;
      logs: TerminalLogEntry[];
    }>(`/api/projects/${projectId}/terminal/run`, {
      method: 'POST',
      body: JSON.stringify({ cmd }),
    }),
  stopTerminalProcess: (projectId: string) =>
    request<{ ok: boolean; stopped: boolean; logs: TerminalLogEntry[] }>(`/api/projects/${projectId}/terminal/stop`, {
      method: 'POST',
    }),
  resetTerminalSession: (projectId: string) =>
    request<{ ok: boolean; reset: boolean; logs: TerminalLogEntry[] }>(`/api/projects/${projectId}/terminal/reset`, {
      method: 'POST',
    }),
  subscribeTerminalStream: (
    projectId: string,
    callbacks: {
      onInit?: (logs: TerminalLogEntry[], running: boolean) => void;
      onLog?: (entry: TerminalLogEntry, running: boolean) => void;
    }
  ): (() => void) => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/terminal/stream`, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            ...getAuthHeaders(),
          },
          credentials: 'include',
          signal: controller.signal,
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            let eventName = 'message';
            let dataRaw = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith(':')) continue;
              if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataRaw += (dataRaw ? '\n' : '') + line.slice(5).trim();
              }
            }
            if (!dataRaw) continue;
            try {
              const payload = JSON.parse(dataRaw) as {
                logs?: TerminalLogEntry[];
                entry?: TerminalLogEntry;
                running?: boolean;
              };
              if (eventName === 'init' && Array.isArray(payload.logs)) {
                callbacks.onInit?.(payload.logs, Boolean(payload.running));
              } else if (eventName === 'log' && payload.entry) {
                callbacks.onLog?.(payload.entry, Boolean(payload.running));
              }
            } catch {
              // Ignore malformed SSE payload
            }
          }
        }
      } catch {
        // Ignore stream abort or transient disconnect
      }
    })();
    return () => {
      controller.abort();
    };
  },
  getBackendStatus: (projectId: string) =>
    request<{ backend: BackendRuntimeStatus; logs: TerminalLogEntry[] }>(`/api/projects/${projectId}/backend/status`),
  startBackend: (projectId: string) =>
    request<{ ok: boolean; backend: BackendRuntimeStatus; logs: TerminalLogEntry[] }>(
      `/api/projects/${projectId}/backend/start`,
      { method: 'POST' }
    ),
  restartBackend: (projectId: string) =>
    request<{ ok: boolean; backend: BackendRuntimeStatus; logs: TerminalLogEntry[] }>(
      `/api/projects/${projectId}/backend/restart`,
      { method: 'POST' }
    ),
  stopBackend: (projectId: string) =>
    request<{ ok: boolean; stopped: boolean; backend: BackendRuntimeStatus }>(
      `/api/projects/${projectId}/backend/stop`,
      { method: 'POST' }
    ),
  reportPreviewError: (projectId: string, message: string) =>
    request<{ ok: boolean }>(`/api/projects/${projectId}/preview-error`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),
  verifyProjectBrowser: (projectId: string, body?: { routePath?: string; captureScreenshot?: boolean }) =>
    request<{ report: BrowserVerificationReport }>(`/api/projects/${projectId}/verify-browser`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),
  getPreviewHealth: (projectId: string) =>
    request<{ health: PreviewHealthReport }>(`/api/projects/${projectId}/preview-health`),
  resetPreview: (projectId: string) =>
    request<{ ok: boolean }>(`/api/projects/${projectId}/preview-reset`, { method: 'POST' }),
  inspectDatabase: (projectId: string) =>
    request<{ tables: DatabaseTableInfo[]; isolation?: DatabaseIsolationInfo }>(`/api/projects/${projectId}/database`),

  // Production Deployments
  listDeployTokens: () =>
    request<{ tokens: import('../types').DeployTokenStatus[] }>('/api/deploy/tokens'),
  deleteDeployToken: (target: Exclude<DeploymentTarget, 'self-hosted'>) =>
    request<{ ok: boolean }>(`/api/deploy/tokens/${encodeURIComponent(target)}`, { method: 'DELETE' }),
  listDeployments: (projectId: string) =>
    request<{ deployments: DeploymentRecord[] }>(`/api/projects/${projectId}/deployments`),
  createDeployment: async (
    projectId: string,
    body: {
      target: DeploymentTarget;
      projectName?: string;
      apiToken?: string;
      siteId?: string;
      accountId?: string;
      serviceId?: string;
      clearCache?: boolean;
      teamId?: string;
      production?: boolean;
      saveToken?: boolean;
    }
  ): Promise<{ deployment: DeploymentRecord; artifacts?: Record<string, string>; error?: string }> => {
    const res = await fetch(`/api/projects/${projectId}/deployments`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let data: { deployment?: DeploymentRecord; artifacts?: Record<string, string>; error?: string };
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text };
    }
    if (res.status === 401) {
      notifyUnauthorized(data.error || defaultUnauthorizedMessage);
      throw new Error(data.error || defaultUnauthorizedMessage);
    }
    if (!data.deployment) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return { deployment: data.deployment, artifacts: data.artifacts, error: data.error };
  },

  // System Sandbox & Provider Health
  getProviderHealth: () =>
    request<{ health: Array<{ key: string; consecutiveFailures: number; cooldownUntil: number; lastErrorCode?: string }> }>(
      '/api/system/provider-health'
    ),
  getSandboxStatus: () =>
    request<{
      sandbox: SandboxIsolationStatus;
      freeSandbox?: import('../types').FreeSandboxStatusInfo;
      runtime?: import('../types').RuntimeOverviewSummary;
    }>('/api/system/sandbox-status'),

  // Dynamic Skill Intelligence System
  listSkills: (params?: {
    projectId?: string;
    category?: SkillCategory | 'all';
    search?: string;
    includeDisabled?: boolean;
  }) => {
    const q = new URLSearchParams();
    if (params?.projectId) q.set('projectId', params.projectId);
    if (params?.category && params.category !== 'all') q.set('category', params.category);
    if (params?.search?.trim()) q.set('search', params.search.trim());
    if (params?.includeDisabled === false) q.set('includeDisabled', '0');
    const qs = q.toString();
    return request<{
      skills: SkillMetadataItem[];
      tools: RegisteredAgentToolInfo[];
      analytics: SkillAnalyticsSummary;
    }>(`/api/skills${qs ? `?${qs}` : ''}`);
  },
  getSkillDetail: (id: string, projectId?: string) =>
    request<{
      skill: SkillPackageDetail;
      versions: SkillVersionItem[];
      effectivePermissions: SkillPermission[];
      validation: { valid: boolean; errors: string[]; warnings: string[] };
    }>(`/api/skills/${encodeURIComponent(id)}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  createSkill: (body: {
    name?: string;
    category?: SkillCategory;
    description?: string;
    tools?: string[];
    permissions?: SkillPermission[];
    triggers?: string[];
    workflowSteps?: string[];
    executionMode?: 'sequential' | 'parallel-safe';
    skillMd?: string;
  }) => request<{ skill: SkillPackageDetail; warnings?: string[] }>('/api/skills', { method: 'POST', body: JSON.stringify(body) }),
  updateSkill: (id: string, body: { skillMd: string; changelog?: string }) =>
    request<{ skill: SkillPackageDetail }>(`/api/skills/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  validateSkill: (id: string) =>
    request<{ valid: boolean; errors: string[]; warnings: string[] }>(`/api/skills/${encodeURIComponent(id)}/validate`, {
      method: 'POST',
    }),
  rollbackSkill: (id: string, versionId: string) =>
    request<{ skill: SkillPackageDetail }>(`/api/skills/${encodeURIComponent(id)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ versionId }),
    }),
  deleteSkill: (id: string) =>
    request<{ ok: boolean }>(`/api/skills/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  toggleUserSkill: (id: string, enabled: boolean) =>
    request<{ skill: SkillMetadataItem }>(`/api/skills/${encodeURIComponent(id)}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  toggleProjectSkill: (projectId: string, skillId: string, patch: { enabled?: boolean; approvedPermissions?: SkillPermission[] }) =>
    request<{ skill: SkillMetadataItem }>(
      `/api/projects/${encodeURIComponent(projectId)}/skills/${encodeURIComponent(skillId)}/toggle`,
      { method: 'POST', body: JSON.stringify(patch) }
    ),
  approveSkill: (id: string, body?: { permissions?: SkillPermission[]; projectId?: string; promoteTrust?: boolean }) =>
    request<{ skill: SkillMetadataItem }>(`/api/skills/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),
  importSkillZip: (zipBase64: string) =>
    request<{ skill: SkillPackageDetail; warnings?: string[] }>('/api/skills/import', {
      method: 'POST',
      body: JSON.stringify({ zipBase64 }),
    }),
  downloadSkillZip: async (id: string, slug: string) => {
    const res = await fetch(`/api/skills/${encodeURIComponent(id)}/export.zip`, {
      credentials: 'include',
      headers: { ...getAuthHeaders() },
    });
    if (res.status === 401) {
      notifyUnauthorized();
      throw new Error(defaultUnauthorizedMessage);
    }
    if (!res.ok) {
      throw new Error(`Gagal mengekspor skill ZIP (HTTP ${res.status}).`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug || 'skill'}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  getSkillMarketplace: (projectId?: string) =>
    request<MarketplaceCatalogData>(
      `/api/skills/marketplace${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`
    ),
  getSkillAnalytics: (projectId?: string) =>
    request<{ analytics: SkillAnalyticsSummary }>(
      `/api/skills/analytics${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`
    ),
  getSkillInstallHistory: (skillId?: string) =>
    request<{ history: SkillInstallHistoryItem[] }>(
      `/api/skills/history${skillId ? `?skillId=${encodeURIComponent(skillId)}` : ''}`
    ),

  // Git & GitHub Integration
  getGitHubConnection: () => request<{ connection: GitHubConnectionStatus }>('/api/github/connection'),
  saveGitHubToken: (token: string, skipVerify = false) =>
    request<{ connection: GitHubConnectionStatus }>('/api/github/connection', {
      method: 'PUT',
      body: JSON.stringify({ token, skipVerify }),
    }),
  deleteGitHubToken: () =>
    request<{ ok: boolean; connection: GitHubConnectionStatus }>('/api/github/connection', {
      method: 'DELETE',
    }),
  getGitStatus: (projectId: string) =>
    request<{ status: ProjectGitStatus }>(`/api/projects/${encodeURIComponent(projectId)}/git/status`),
  getGitDiff: (projectId: string, filePath?: string) =>
    request<{ diff: string; truncated: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/diff${filePath ? `?path=${encodeURIComponent(filePath)}` : ''}`
    ),
  getGitReview: (projectId: string) =>
    request<{
      branch: string;
      totalChangedFiles: number;
      changedFiles: { added: string[]; modified: string[]; untracked: string[]; deleted: string[]; conflicted: string[] };
      addedLines: number;
      deletedLines: number;
      mergeConflictFiles: string[];
      functionalSummary: string[];
      potentialRegressions: string[];
      securityImplications: string[];
      suggestedCommitMessage: string;
    }>(`/api/projects/${encodeURIComponent(projectId)}/git/review`),
  getGitLog: (projectId: string, limit = 30) =>
    request<{ commits: GitCommitSummary[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/log?limit=${Math.max(1, Math.min(100, limit))}`
    ),
  commitGit: (projectId: string, message: string) =>
    request<{ committed: boolean; commitHash: string | null; branch: string; summary: string; status: ProjectGitStatus }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/commit`,
      { method: 'POST', body: JSON.stringify({ message }) }
    ),
  switchGitBranch: (projectId: string, branch: string, createNew = false) =>
    request<{ branch: string; syncedFiles: number; status: ProjectGitStatus }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/branch`,
      { method: 'POST', body: JSON.stringify({ branch, createNew }) }
    ),
  rollbackGit: (projectId: string, commitHash: string) =>
    request<{ ok: boolean; commitHash: string; restoredFiles: number; status: ProjectGitStatus }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/rollback`,
      { method: 'POST', body: JSON.stringify({ commitHash }) }
    ),
  connectGitRemote: (projectId: string, repoUrl: string, defaultBranch = 'main') =>
    request<{ remote: ProjectGitRemote; status: ProjectGitStatus }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/remote`,
      { method: 'PUT', body: JSON.stringify({ repoUrl, defaultBranch }) }
    ),
  pullGit: (projectId: string, branch?: string) =>
    request<{ ok: boolean; branch: string; conflictedFiles: string[]; syncedFiles: number; message: string; status: ProjectGitStatus }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/pull`,
      { method: 'POST', body: JSON.stringify({ branch }) }
    ),
  pushGit: (projectId: string, branch?: string, confirmed = true) =>
    request<{ ok: boolean; branch: string; repoUrl: string; message: string; status: ProjectGitStatus }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/push`,
      { method: 'POST', body: JSON.stringify({ branch, confirmed }) }
    ),
  createGitPr: (projectId: string, body: { title: string; body?: string; head?: string; base?: string }) =>
    request<{ pullRequest: { number: number; url: string; title: string; state: string } }>(
      `/api/projects/${encodeURIComponent(projectId)}/git/pr`,
      { method: 'POST', body: JSON.stringify(body) }
    ),

  // Engineering Workflows & AST Memory
  listWorkflows: (projectId: string) =>
    request<{ workflows: Array<Record<string, unknown>>; roles: Array<Record<string, unknown>> }>(
      `/api/projects/${encodeURIComponent(projectId)}/workflows`
    ),
  createWorkflow: (projectId: string, prompt: string) =>
    request<{ workflow: Record<string, unknown> }>(
      `/api/projects/${encodeURIComponent(projectId)}/workflows`,
      { method: 'POST', body: JSON.stringify({ prompt }) }
    ),
  executeWorkflow: (projectId: string, workflowId: string, body?: { providerKeyId?: string; modelId?: string; maxTasksPerRun?: number }) =>
    request<{ workflow: Record<string, unknown> }>(
      `/api/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(workflowId)}/execute`,
      { method: 'POST', body: JSON.stringify(body || {}) }
    ),
  resumeWorkflow: (projectId: string, workflowId: string) =>
    request<{ workflow: Record<string, unknown> }>(
      `/api/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(workflowId)}/resume`,
      { method: 'POST' }
    ),
  cancelWorkflow: (projectId: string, workflowId: string, reason?: string) =>
    request<{ ok: boolean; workflow: Record<string, unknown> }>(
      `/api/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(workflowId)}/cancel`,
      { method: 'POST', body: JSON.stringify({ reason }) }
    ),
  rollbackWorkflow: (projectId: string, workflowId: string) =>
    request<{ ok: boolean; restoredFiles: number; workflow: Record<string, unknown> }>(
      `/api/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(workflowId)}/rollback`,
      { method: 'POST' }
    ),
  getEngineeringMemory: (projectId: string, refresh = false) =>
    request<{ memory: Record<string, unknown> }>(
      `/api/projects/${encodeURIComponent(projectId)}/engineering-memory${refresh ? '?refresh=1' : ''}`
    ),
  adminGetOverview: () =>
    request<{
      settings: import('../types').AdminSettings;
      platformKeys: import('../types').AdminPlatformKeyStatus[];
      usersCount: number;
      activeUsersCount: number;
    }>('/api/admin/overview'),
  adminSetPlatformKey: (provider: import('../types').BuiltInProviderId, apiKey: string) =>
    request<{ platformKey: import('../types').AdminPlatformKeyStatus }>(
      `/api/admin/platform-keys/${encodeURIComponent(provider)}`,
      { method: 'PUT', body: JSON.stringify({ apiKey }) }
    ),
  adminDeletePlatformKey: (provider: import('../types').BuiltInProviderId) =>
    request<{ platformKey: import('../types').AdminPlatformKeyStatus }>(
      `/api/admin/platform-keys/${encodeURIComponent(provider)}`,
      { method: 'DELETE' }
    ),
  adminListUsers: () =>
    request<{ users: import('../types').AdminUserSummary[] }>('/api/admin/users'),
  adminSetUserStatus: (userId: string, isActive: boolean) =>
    request<{ user: import('../types').AdminUserSummary }>(
      `/api/admin/users/${encodeURIComponent(userId)}/status`,
      { method: 'PATCH', body: JSON.stringify({ isActive }) }
    ),
  adminResetUserPassword: (userId: string, newPassword: string) =>
    request<{ ok: boolean }>(
      `/api/admin/users/${encodeURIComponent(userId)}/reset-password`,
      { method: 'POST', body: JSON.stringify({ newPassword }) }
    ),
  adminUpdateSettings: (publicRegistrationEnabled: boolean) =>
    request<{ settings: import('../types').AdminSettings }>(
      '/api/admin/settings',
      { method: 'PATCH', body: JSON.stringify({ publicRegistrationEnabled }) }
    ),
  adminListAuditLogs: (limit = 100) =>
    request<{ logs: import('../types').AdminAuditLogEntry[] }>(
      `/api/admin/audit-logs?limit=${encodeURIComponent(String(limit))}`
    ),
};

// Local-only key storage backed by WebCrypto AES-256-GCM encrypted IndexedDB
// (with non-extractable CryptoKey). Legacy plaintext localStorage keys are automatically
// migrated into the encrypted IndexedDB vault and purged from localStorage.
export interface LocalOnlyKey {
  id: string;
  provider: ProviderType;
  label: string;
  apiKey: string;
  keyLast4: string;
  tierDeclared: ModelTier;
  baseUrl?: string;
  authHeader?: string;
  chatPath?: string;
  customModels?: string[];
  extraHeaders?: Record<string, string>;
  supportsTools?: TriState;
  supportsVision?: TriState;
  ollamaOptions?: import('../types').OllamaModelOptions;
  lastTestStatus?: 'ok' | 'error' | null;
  lastTestMessage?: string | null;
  createdAt: string;
}

export interface LocalOnlyPersistResult {
  persisted: boolean;
  ephemeralOnly: boolean;
}

let localKeysMemoryCache: LocalOnlyKey[] = [];
let localKeysHydrated = false;
let localKeysHydrationPromise: Promise<LocalOnlyKey[]> | null = null;
let localKeysVaultPersistent = isEncryptedIndexedDbVaultSupported();
let localKeysPersistQueue: Promise<unknown> = Promise.resolve();
let activeLocalVaultScopeId: string | null = null;

function sanitizeLocalOnlyKeyList(raw: unknown): LocalOnlyKey[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is LocalOnlyKey =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as LocalOnlyKey).id === 'string' &&
      typeof (item as LocalOnlyKey).provider === 'string' &&
      typeof (item as LocalOnlyKey).apiKey === 'string'
  );
}

function readLegacyLocalStorageKeys(): LocalOnlyKey[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(LEGACY_LOCAL_KEYS_STORAGE);
    if (!raw) return [];
    return sanitizeLocalOnlyKeyList(JSON.parse(raw));
  } catch {
    return [];
  }
}

function purgeLegacyLocalStorageKeys(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(LEGACY_LOCAL_KEYS_STORAGE);
  } catch {
    // Non-fatal storage cleanup failure
  }
}

export function isLocalOnlyVaultPersistent(): boolean {
  return localKeysVaultPersistent && isEncryptedIndexedDbVaultSupported();
}

export function setLocalOnlyVaultScope(userId: string | null): void {
  const nextScope = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  if (nextScope === activeLocalVaultScopeId) return;
  activeLocalVaultScopeId = nextScope;
  localKeysMemoryCache = [];
  localKeysHydrated = false;
  localKeysHydrationPromise = null;
  localKeysVaultPersistent = isEncryptedIndexedDbVaultSupported();
}

export function clearLocalOnlyKeySession(): void {
  activeLocalVaultScopeId = null;
  localKeysMemoryCache = [];
  localKeysHydrated = false;
  localKeysHydrationPromise = null;
}

export async function purgeLocalOnlyVaultForUser(userId: string | null): Promise<void> {
  const scope = typeof userId === 'string' && userId.trim() ? userId.trim() : activeLocalVaultScopeId;
  clearLocalOnlyKeySession();
  try {
    await deleteEncryptedVaultItems(scope);
  } catch {
    // Non-fatal IndexedDB cleanup failure
  }
}

export function resetLocalOnlyKeyCacheForTest(): void {
  activeLocalVaultScopeId = null;
  localKeysMemoryCache = [];
  localKeysHydrated = false;
  localKeysHydrationPromise = null;
  localKeysVaultPersistent = isEncryptedIndexedDbVaultSupported();
  localKeysPersistQueue = Promise.resolve();
}

export async function hydrateLocalOnlyKeys(scopeOverride?: string | null): Promise<LocalOnlyKey[]> {
  if (scopeOverride !== undefined) {
    setLocalOnlyVaultScope(scopeOverride);
  }
  if (localKeysHydrated) return localKeysMemoryCache.slice();
  if (localKeysHydrationPromise) return localKeysHydrationPromise;

  const targetScope = activeLocalVaultScopeId;
  let hydrationTask: Promise<LocalOnlyKey[]> | null = null;
  hydrationTask = (async () => {
    try {
      const legacyItems = readLegacyLocalStorageKeys();
      const { items, supported } = await readEncryptedVaultItems<LocalOnlyKey>(targetScope);
      if (targetScope !== activeLocalVaultScopeId) {
        return localKeysMemoryCache.slice();
      }
      localKeysVaultPersistent = supported;

      const vaultItems = sanitizeLocalOnlyKeyList(items || []);
      // Merge any newly migrated legacy items without duplicating IDs
      const mergedMap = new Map<string, LocalOnlyKey>();
      for (const item of vaultItems) mergedMap.set(item.id, item);
      for (const item of legacyItems) {
        if (!mergedMap.has(item.id)) mergedMap.set(item.id, item);
      }
      // Also preserve any keys added in-memory before hydration finished
      for (const item of localKeysMemoryCache) {
        mergedMap.set(item.id, item);
      }

      const merged = Array.from(mergedMap.values());
      localKeysMemoryCache = merged;
      localKeysHydrated = true;

      if (legacyItems.length > 0) {
        if (supported) {
          const { persisted } = await writeEncryptedVaultItems(merged, targetScope);
          if (persisted && targetScope === activeLocalVaultScopeId) {
            purgeLegacyLocalStorageKeys();
          }
        } else {
          // Always purge plaintext legacy keys if browser vault is unavailable
          purgeLegacyLocalStorageKeys();
        }
      }
      return targetScope === activeLocalVaultScopeId ? merged.slice() : localKeysMemoryCache.slice();
    } catch {
      if (targetScope === activeLocalVaultScopeId) {
        localKeysVaultPersistent = false;
        localKeysHydrated = true;
      }
      return localKeysMemoryCache.slice();
    } finally {
      if (localKeysHydrationPromise === hydrationTask) {
        localKeysHydrationPromise = null;
      }
    }
  })();

  localKeysHydrationPromise = hydrationTask;
  return hydrationTask;
}

export function loadLocalOnlyKeys(): LocalOnlyKey[] {
  return localKeysMemoryCache.slice();
}

function enqueueLocalKeyMutation(
  computeNext: (current: LocalOnlyKey[]) => LocalOnlyKey[]
): Promise<LocalOnlyPersistResult> {
  const run = async (): Promise<LocalOnlyPersistResult> => {
    const targetScope = activeLocalVaultScopeId;
    await hydrateLocalOnlyKeys();
    if (targetScope !== activeLocalVaultScopeId) {
      return { persisted: false, ephemeralOnly: true };
    }
    const previous = localKeysMemoryCache.slice();
    const next = computeNext(previous);

    if (!isEncryptedIndexedDbVaultSupported()) {
      if (targetScope !== activeLocalVaultScopeId) {
        return { persisted: false, ephemeralOnly: true };
      }
      localKeysMemoryCache = next.slice();
      localKeysHydrated = true;
      localKeysVaultPersistent = false;
      return { persisted: false, ephemeralOnly: true };
    }

    try {
      const { persisted } = await writeEncryptedVaultItems(next, targetScope);
      if (targetScope !== activeLocalVaultScopeId) {
        return { persisted, ephemeralOnly: !persisted };
      }
      if (!persisted) {
        localKeysMemoryCache = next.slice();
        localKeysHydrated = true;
        localKeysVaultPersistent = false;
        return { persisted: false, ephemeralOnly: true };
      }
      localKeysMemoryCache = next.slice();
      localKeysHydrated = true;
      localKeysVaultPersistent = true;
      return { persisted: true, ephemeralOnly: false };
    } catch (err) {
      if (targetScope === activeLocalVaultScopeId) {
        localKeysMemoryCache = previous;
        localKeysVaultPersistent = false;
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to store API key in encrypted IndexedDB vault: ${reason}`, { cause: err });
    }
  };

  const chained = localKeysPersistQueue.then(run, run);
  // Keep queue settled so a single rejection never poisons subsequent mutations
  localKeysPersistQueue = chained.catch(() => undefined);
  return chained;
}

export async function saveLocalOnlyKey(item: LocalOnlyKey): Promise<LocalOnlyPersistResult> {
  return enqueueLocalKeyMutation((current) => [item, ...current.filter((k) => k.id !== item.id)]);
}

export async function updateLocalOnlyKey(
  id: string,
  patch: Partial<Omit<LocalOnlyKey, 'id' | 'createdAt'>>
): Promise<LocalOnlyPersistResult> {
  return enqueueLocalKeyMutation((current) =>
    current.map((k) => {
      if (k.id !== id) return k;
      const nextApiKey = typeof patch.apiKey === 'string' && patch.apiKey ? patch.apiKey : k.apiKey;
      return {
        ...k,
        ...patch,
        apiKey: nextApiKey,
        keyLast4: nextApiKey.slice(-4),
      };
    })
  );
}

export async function removeLocalOnlyKey(id: string): Promise<LocalOnlyPersistResult> {
  return enqueueLocalKeyMutation((current) => current.filter((k) => k.id !== id));
}
