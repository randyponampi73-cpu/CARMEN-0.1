import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AppHeader, MobileBottomNav, type MainRoute } from './components/AppHeader';
import { AuthView, OnboardingConnectView } from './components/AuthView';
import { isModelNonChat } from './components/CustomSelect';
import { ErrorBoundary } from './components/ErrorBoundary';
import { HomeView } from './components/HomeView';
import { ToastContainer } from './components/ToastContainer';
import { OfflineBanner, Skeleton } from './components/ui';
import { COPY } from './i18n';
import { useViewportBreakpoints } from './hooks/useMediaQuery';
import {
  api,
  clearLocalOnlyKeySession,
  hydrateLocalOnlyKeys,
  purgeLocalOnlyVaultForUser,
  setDefaultUnauthorizedMessage,
  setLocalOnlyVaultScope,
  setUnauthorizedHandler,
} from './lib/api';
import { listBrowserLocalModels, showBrowserLocalModel } from './lib/browserLocalOllama';
import { applyAccentCssVariables, getStoredAccentId, saveStoredAccentId } from './lib/theme';
import type {
  AccentColorId,
  ActivityLogEntry,
  DashboardActivityItem,
  FreeSandboxStatusInfo,
  Locale,
  ProjectSummary,
  ProjectType,
  ProviderKeyRecord,
  ProviderModel,
  ThemeMode,
  ToastNotification,
  UserProfile,
} from './types';

const WorkspaceView = lazy(() =>
  import('./components/WorkspaceView').then((m) => ({ default: m.WorkspaceView }))
);
const ProjectsView = lazy(() =>
  import('./components/ProjectsView').then((m) => ({ default: m.ProjectsView }))
);
const SkillsView = lazy(() =>
  import('./components/SkillsView').then((m) => ({ default: m.SkillsView }))
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const AdminView = lazy(() =>
  import('./components/AdminView').then((m) => ({ default: m.AdminView }))
);

interface TemplateItem {
  id: string;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  type: ProjectType;
  stack: string;
}

function getInitialGuestTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem('carmen_theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage access restrictions
  }
  return 'dark';
}

function getInitialGuestLocale(): Locale {
  try {
    const saved = localStorage.getItem('carmen_locale');
    if (saved === 'id' || saved === 'en') return saved;
    if (typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('id')) {
      return 'id';
    }
  } catch {
    // Ignore storage access restrictions
  }
  return 'en';
}

export default function App() {
  const { isMobile } = useViewportBreakpoints();
  const [booting, setBooting] = useState(true);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [demoEnabled, setDemoEnabled] = useState(false);
  const [emailEnabled, setEmailEnabled] = useState(false);
  const [passwordResetEmailEnabled, setPasswordResetEmailEnabled] = useState(false);
  const [guestTheme, setGuestTheme] = useState<ThemeMode>(getInitialGuestTheme);
  const [guestLocale, setGuestLocale] = useState<Locale>(getInitialGuestLocale);
  const [accentColor, setAccentColor] = useState<AccentColorId>(getStoredAccentId);

  const [route, setRoute] = useState<MainRoute>('home');
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<{
    prompt: string;
    imageBase64?: string;
    imageMimeType?: string;
  } | null>(null);

  const [keys, setKeys] = useState<ProviderKeyRecord[]>([]);
  const [masterKeyConfigured, setMasterKeyConfigured] = useState<boolean>(true);
  const [keysDecryptionWarning, setKeysDecryptionWarning] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [models, setModels] = useState<ProviderModel[]>([]);
  const [modelWarnings, setModelWarnings] = useState<string[]>([]);
  const [selectedModelKey, setSelectedModelKey] = useState<string>('');
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [recentActivity, setRecentActivity] = useState<DashboardActivityItem[]>([]);
  const [activityLog, setActivityLog] = useState<ActivityLogEntry[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);
  const [templates, setTemplates] = useState<TemplateItem[]>([]);
  const [toasts, setToasts] = useState<ToastNotification[]>([]);
  const [freeSandboxStatus, setFreeSandboxStatus] = useState<FreeSandboxStatusInfo | null>(null);

  const userRef = useRef<UserProfile | null>(null);
  const toastTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const effectiveTheme: ThemeMode = user?.theme ?? guestTheme;
  const effectiveLocale: Locale = user?.locale ?? guestLocale;

  // Apply dark/light theme class + lang attribute and persist theme for pre-paint script
  useEffect(() => {
    document.documentElement.classList.toggle('dark', effectiveTheme === 'dark');
    document.documentElement.lang = effectiveLocale;
    try {
      localStorage.setItem('carmen_theme', effectiveTheme);
      localStorage.setItem('carmen_locale', effectiveLocale);
    } catch {
      // Ignore storage access restrictions
    }
  }, [effectiveTheme, effectiveLocale]);

  // Apply dynamic --accent CSS variables whenever accent preset or theme mode changes
  useEffect(() => {
    applyAccentCssVariables(accentColor, effectiveTheme);
    saveStoredAccentId(accentColor);
  }, [accentColor, effectiveTheme]);

  const clearAllToasts = useCallback(() => {
    for (const timerId of toastTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    toastTimersRef.current.clear();
    setToasts([]);
  }, []);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timerId of timers.values()) {
        window.clearTimeout(timerId);
      }
      timers.clear();
    };
  }, []);

  const clearAuthenticatedClientState = useCallback(() => {
    clearLocalOnlyKeySession();
    setUser(null);
    userRef.current = null;
    setRoute('home');
    setActiveProjectId(null);
    setShowOnboarding(false);
    setKeys([]);
    setModels([]);
    setSelectedModelKey('');
    setModelWarnings([]);
    setKeysDecryptionWarning(null);
    setPendingPrompt(null);
    setProjects([]);
    setRecentActivity([]);
    setActivityLog([]);
    setFreeSandboxStatus(null);
    clearAllToasts();
  }, [clearAllToasts]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    api
      .getSandboxStatus()
      .then((res) => {
        if (!cancelled && res.freeSandbox) {
          setFreeSandboxStatus(res.freeSandbox);
        }
      })
      .catch(() => {
        // Non-blocking status check
      });
    return () => {
      cancelled = true;
    };
  }, [user, route]);

  // Keep unauthorized messages aligned with active locale
  useEffect(() => {
    const t = COPY[effectiveLocale];
    setDefaultUnauthorizedMessage(t.sessionMissing);
    setUnauthorizedHandler((msg) => {
      clearAuthenticatedClientState();
      setAuthNotice(msg || t.sessionExpired);
    });
    return () => setUnauthorizedHandler(null);
  }, [effectiveLocale, clearAuthenticatedClientState]);

  // Dynamic document title across top-level routes (WorkspaceView manages its own title)
  useEffect(() => {
    if (activeProjectId) return;
    const t = COPY[effectiveLocale];
    if (!user) {
      document.title = t.titleAuth;
    } else if (route === 'projects') {
      document.title = t.titleProjects;
    } else if (route === 'skills') {
      document.title = t.titleSkills;
    } else if (route === 'settings') {
      document.title = t.titleSettings;
    } else if (route === 'admin') {
      document.title = effectiveLocale === 'id' ? 'Admin — CARMEN' : 'Admin — CARMEN';
    } else {
      document.title = t.titleHome;
    }
  }, [user, route, activeProjectId, effectiveLocale]);

  const dismissToast = useCallback((id: string) => {
    const prevTimer = toastTimersRef.current.get(id);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback(
    (toast: ToastNotification) => {
      const prevTimer = toastTimersRef.current.get(toast.id);
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
      }
      setToasts((prev) => [toast, ...prev.filter((x) => x.id !== toast.id)].slice(0, 4));
      const timerId = window.setTimeout(() => {
        toastTimersRef.current.delete(toast.id);
        setToasts((prev) => prev.filter((item) => item.id !== toast.id));
      }, 9000);
      toastTimersRef.current.set(toast.id, timerId);
    },
    []
  );

  const keysReqSeqRef = useRef(0);
  const projectsReqSeqRef = useRef(0);
  const activityReqSeqRef = useRef(0);

  const loadKeysAndModels = useCallback(
    async (forceRefresh = false, profileOverride?: UserProfile) => {
      const seq = ++keysReqSeqRef.current;
      const activeUserId = profileOverride?.id ?? userRef.current?.id ?? null;
      const localKeys = activeUserId ? await hydrateLocalOnlyKeys(activeUserId) : [];
      if (keysReqSeqRef.current !== seq) return;
      if (activeUserId && userRef.current && userRef.current.id !== activeUserId) return;
      const [keysRes, modelsRes, ephemeralResults] = await Promise.all([
        api.listKeys(),
        api.listModels(forceRefresh),
        localKeys.length > 0
          ? Promise.allSettled(
              localKeys.map((lk) =>
                api.listEphemeralModels({
                  keyId: lk.id,
                  provider: lk.provider,
                  label: lk.label,
                  apiKey: lk.apiKey,
                  tierDeclared: lk.tierDeclared,
                  baseUrl: lk.baseUrl,
                  authHeader: lk.authHeader,
                  chatPath: lk.chatPath,
                  customModels: lk.customModels,
                  ...(lk.extraHeaders ? { extraHeaders: lk.extraHeaders } : {}),
                  supportsTools: lk.supportsTools ?? 'unknown',
                  supportsVision: lk.supportsVision ?? 'unknown',
                })
              )
            )
          : Promise.resolve([]),
      ]);
      if (keysReqSeqRef.current !== seq) return;
      if (activeUserId && userRef.current?.id !== activeUserId) return;

      const localKeyRecords: ProviderKeyRecord[] = localKeys.map((lk) => ({
        id: lk.id,
        provider: lk.provider,
        label: lk.label,
        keyLast4: lk.keyLast4 || lk.apiKey.slice(-4),
        tierDeclared: lk.tierDeclared,
        baseUrl: lk.baseUrl ?? null,
        authHeader: lk.authHeader ?? null,
        chatPath: lk.chatPath ?? null,
        customModels: lk.customModels,
        supportsTools: lk.supportsTools ?? 'unknown',
        supportsVision: lk.supportsVision ?? 'unknown',
        ...(lk.ollamaOptions ? { ollamaOptions: lk.ollamaOptions } : {}),
        localOnly: true,
        lastTestStatus: lk.lastTestStatus ?? null,
        lastTestMessage: lk.lastTestMessage ?? null,
        createdAt: lk.createdAt,
      }));

      const mergedModels: ProviderModel[] = [...modelsRes.models];
      const mergedWarnings: string[] = [...(modelsRes.warnings || [])];
      const seenModelKeys = new Set(mergedModels.map((m) => `${m.providerKeyId}::${m.id}`));

      for (let idx = 0; idx < ephemeralResults.length; idx += 1) {
        const result = ephemeralResults[idx];
        const lk = localKeys[idx];
        if (result.status === 'fulfilled') {
          for (const model of result.value.models) {
            const composite = `${model.providerKeyId}::${model.id}`;
            if (!seenModelKeys.has(composite)) {
              seenModelKeys.add(composite);
              mergedModels.push(model);
            }
          }
          if (result.value.warnings?.length) {
            mergedWarnings.push(...result.value.warnings);
          }
        } else if (lk) {
          // If server has local providers disabled (remote CARMEN), try browser-direct discovery on the user's machine
          if (lk.provider === 'ollama' || lk.provider === 'lmstudio') {
            const localBase =
              (lk.baseUrl || '').trim() ||
              (lk.provider === 'ollama' ? 'http://localhost:11434' : 'http://localhost:1234');
            try {
              const directNames = await listBrowserLocalModels(localBase);
              if (keysReqSeqRef.current !== seq) return;
              if (activeUserId && userRef.current?.id !== activeUserId) return;
              if (directNames.length > 0) {
                const today = new Date().toISOString().slice(0, 10);
                const metaMap = new Map<string, Awaited<ReturnType<typeof showBrowserLocalModel>>>();
                if (lk.provider === 'ollama') {
                  const inspectIds = directNames.slice(0, 16);
                  const inspected = await Promise.all(
                    inspectIds.map((id) => showBrowserLocalModel(localBase, id))
                  );
                  if (keysReqSeqRef.current !== seq) return;
                  if (activeUserId && userRef.current?.id !== activeUserId) return;
                  inspectIds.forEach((id, mIdx) => {
                    if (inspected[mIdx]) metaMap.set(id, inspected[mIdx]);
                  });
                }
                for (const id of directNames) {
                  const composite = `${lk.id}::${id}`;
                  if (seenModelKeys.has(composite)) continue;
                  seenModelKeys.add(composite);
                  const meta = metaMap.get(id) ?? null;
                  const inferredTools =
                    lk.supportsTools && lk.supportsTools !== 'unknown'
                      ? lk.supportsTools
                      : meta?.capabilities?.includes('tools')
                        ? 'yes'
                        : 'unknown';
                  const inferredVision =
                    lk.supportsVision && lk.supportsVision !== 'unknown'
                      ? lk.supportsVision
                      : meta?.capabilities?.includes('vision')
                        ? 'yes'
                        : 'unknown';
                  const inferredThinking = meta?.capabilities?.includes('thinking') ? 'yes' : 'unknown';
                  mergedModels.push({
                    id,
                    name: meta?.parameterSize ? `${id} (${meta.parameterSize})` : id,
                    provider: lk.provider,
                    providerKeyId: lk.id,
                    providerLabel: lk.label,
                    tier: 'free',
                    tierNote: lk.provider === 'ollama' ? 'Browser-Direct (Ollama)' : 'Browser-Direct (LM Studio)',
                    toolCalling: inferredTools,
                    vision: inferredVision,
                    thinking: inferredThinking,
                    streaming: true,
                    structuredOutput: lk.provider === 'ollama' ? 'yes' : 'unknown',
                    maxContext: meta?.contextLength && meta.contextLength > 0 ? meta.contextLength : 'unknown',
                    maxOutput: 'unknown',
                    source: 'browser-direct',
                    lastVerified: today,
                    ...(meta ? { ollamaMetadata: meta } : {}),
                  });
                }
                continue;
              }
            } catch {
              // Fall through to warning
            }
          }
          mergedWarnings.push(
            `${lk.label}: ${result.reason instanceof Error ? result.reason.message : 'Failed to load models'}`
          );
        }
      }

      if (keysReqSeqRef.current !== seq) return;
      if (activeUserId && userRef.current?.id !== activeUserId) return;

      setKeys([...localKeyRecords, ...keysRes.keys]);
      if (typeof keysRes.masterKeyConfigured === 'boolean') {
        setMasterKeyConfigured(keysRes.masterKeyConfigured);
      }
      setKeysDecryptionWarning(keysRes.decryptionWarning ?? null);
      setModels(mergedModels);
      setModelWarnings(mergedWarnings);

      const activeUser = profileOverride ?? userRef.current;
      const preferredModel = mergedModels.find((m) => !isModelNonChat(m)) ?? mergedModels[0];
      setSelectedModelKey((prev) => {
        if (prev && mergedModels.some((m) => `${m.providerKeyId}::${m.id}` === prev)) {
          return prev;
        }
        if (activeUser?.defaultProviderKeyId && activeUser?.defaultModelId) {
          const defKey = `${activeUser.defaultProviderKeyId}::${activeUser.defaultModelId}`;
          if (mergedModels.some((m) => `${m.providerKeyId}::${m.id}` === defKey)) return defKey;
        }
        return preferredModel ? `${preferredModel.providerKeyId}::${preferredModel.id}` : '';
      });
    },
    []
  );

  const loadProjects = useCallback(async () => {
    const seq = ++projectsReqSeqRef.current;
    const activeUserId = userRef.current?.id ?? null;
    setProjectsLoading(true);
    try {
      const res = await api.listProjects();
      if (projectsReqSeqRef.current !== seq) return;
      if (activeUserId && userRef.current?.id !== activeUserId) return;
      setProjects(res.projects);
    } finally {
      if (projectsReqSeqRef.current === seq) {
        setProjectsLoading(false);
      }
    }
  }, []);

  const loadActivity = useCallback(async () => {
    const seq = ++activityReqSeqRef.current;
    const activeUserId = userRef.current?.id ?? null;
    setActivityLoading(true);
    try {
      const res = await api.getActivity();
      if (activityReqSeqRef.current !== seq) return;
      if (activeUserId && userRef.current?.id !== activeUserId) return;
      setRecentActivity(res.recentActivity || []);
      setActivityLog(res.activityLog || []);
    } catch {
      // Non-fatal dashboard feed refresh failure
    } finally {
      if (activityReqSeqRef.current === seq) {
        setActivityLoading(false);
      }
    }
  }, []);

  const hydrateAuthed = useCallback(
    async (u: UserProfile) => {
      setLocalOnlyVaultScope(u.id);
      setUser(u);
      userRef.current = u;
      const [tplRes] = await Promise.all([
        api.listTemplates().catch(() => ({ templates: [] })),
        loadKeysAndModels(false, u),
        loadProjects(),
        loadActivity(),
      ]);
      if (userRef.current?.id !== u.id) return;
      setTemplates(tplRes.templates);
    },
    [loadKeysAndModels, loadProjects, loadActivity]
  );

  // Initial session check (supports ?autostart=1 only when server enables demo mode)
  useEffect(() => {
    let cancelled = false;
    async function boot() {
      const params = new URLSearchParams(window.location.search);
      try {
        const res = await api.session();
        if (cancelled) return;
        const isDemoEnabled = res.demoEnabled === true;
        setDemoEnabled(isDemoEnabled);
        setEmailEnabled(res.emailEnabled === true);
        setPasswordResetEmailEnabled(res.passwordResetEmailEnabled === true);
        if (res.user) {
          await hydrateAuthed(res.user);
        } else if (params.get('autostart') === '1' && isDemoEnabled) {
          const demo = await api.loginDemo();
          if (!cancelled) await hydrateAuthed(demo.user);
        }
      } catch {
        // Fall back to login screen
      } finally {
        if (!cancelled) setBooting(false);
      }
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, [hydrateAuthed]);

  async function handleUpdateProfile(patch: Partial<UserProfile>) {
    const res = await api.updateProfile(patch);
    setUser(res.user);
  }

  async function handleLogout() {
    try {
      await api.logout();
    } catch {
      // Token is already cleared client-side; always complete local sign-out even if server is unreachable
    }
    clearAuthenticatedClientState();
  }

  async function handleDeleteAccount(password: string) {
    const deletingUserId = userRef.current?.id ?? null;
    await api.deleteAccount(password);
    await purgeLocalOnlyVaultForUser(deletingUserId);
    try {
      localStorage.removeItem('carmen_last_email');
    } catch {
      // Ignore storage access restrictions
    }
    clearAuthenticatedClientState();
  }

  const toastPortal = (
    <ToastContainer
      toasts={toasts}
      closeLabel={COPY[effectiveLocale].close}
      onDismiss={dismissToast}
      onOpenProject={(pid) => setActiveProjectId(pid)}
    />
  );

  if (booting) {
    return (
      <div className="h-dvh w-full bg-[var(--bg)] flex items-center justify-center text-[13px] text-[var(--text-muted)]">
        {COPY[effectiveLocale].loadingApp}
      </div>
    );
  }

  if (!user) {
    return (
      <AuthView
        locale={guestLocale}
        theme={guestTheme}
        demoEnabled={demoEnabled}
        emailEnabled={emailEnabled}
        passwordResetEmailEnabled={passwordResetEmailEnabled}
        initialNotice={authNotice}
        onToggleLocale={() => setGuestLocale((l) => (l === 'id' ? 'en' : 'id'))}
        onToggleTheme={() => setGuestTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onAuthenticated={async (u, isNew) => {
          setAuthNotice(null);
          await hydrateAuthed(u);
          setShowOnboarding(isNew);
        }}
      />
    );
  }

  if (showOnboarding) {
    return (
      <OnboardingConnectView
        locale={user.locale}
        onComplete={async () => {
          await loadKeysAndModels(true);
          setShowOnboarding(false);
        }}
        onSkip={() => setShowOnboarding(false)}
        onLogout={handleLogout}
      />
    );
  }

  if (activeProjectId) {
    return (
      <>
        <Suspense
          fallback={
            <div className="h-dvh w-full bg-[var(--bg)] flex flex-col">
              <div className="h-11 border-b border-[var(--border)] bg-[var(--surface)] px-4 flex items-center gap-3 animate-pulse">
                <div className="h-4 w-36 rounded bg-[var(--surface-2)]" />
                <div className="h-4 w-20 rounded bg-[var(--surface-2)]" />
              </div>
              <div className="flex-1 flex min-h-0">
                <div className="hidden sm:block w-[30%] border-r border-[var(--border)] bg-[var(--surface)] p-4 space-y-3 animate-pulse">
                  <div className="h-16 rounded bg-[var(--surface-2)]" />
                  <div className="h-24 rounded bg-[var(--surface-2)]" />
                </div>
                <div className="flex-1 bg-[var(--bg)] p-4 sm:p-6 animate-pulse">
                  <div className="h-full rounded-[8px] border border-[var(--border)] bg-[var(--surface)]" />
                </div>
              </div>
            </div>
          }
        >
          <ErrorBoundary
            locale={user.locale}
            resetKey={activeProjectId}
            onReset={() => setActiveProjectId(null)}
          >
            <WorkspaceView
              key={activeProjectId}
              projectId={activeProjectId}
              locale={user.locale}
              theme={user.theme}
              models={models}
              selectedModelKey={selectedModelKey}
              onSelectModelKey={setSelectedModelKey}
              initialPromptToRun={pendingPrompt}
              onConsumedInitialPrompt={() => setPendingPrompt(null)}
              onBack={() => {
                setActiveProjectId(null);
                void loadProjects().catch(() => {});
                void loadActivity();
              }}
              onOpenSettings={() => {
                setActiveProjectId(null);
                setRoute('settings');
              }}
            />
          </ErrorBoundary>
        </Suspense>
        {toastPortal}
      </>
    );
  }

  return (
    <div className="min-h-dvh flex flex-col bg-transparent text-[var(--text)] pb-[62px] sm:pb-0">
      <AppHeader
        user={user}
        route={route}
        onNavigate={(next) => setRoute(next)}
        onToggleTheme={() => {
          void handleUpdateProfile({ theme: user.theme === 'dark' ? 'light' : 'dark' }).catch((err) => {
            pushToast({
              id: 'toast_theme_err',
              type: 'error',
              title: COPY[effectiveLocale].appearanceThemeLabel,
              message: err instanceof Error ? err.message : COPY[effectiveLocale].profileUpdateFail,
            });
          });
        }}
        onToggleLocale={() => {
          void handleUpdateProfile({ locale: user.locale === 'id' ? 'en' : 'id' }).catch((err) => {
            pushToast({
              id: 'toast_locale_err',
              type: 'error',
              title: COPY[effectiveLocale].appearanceLangLabel,
              message: err instanceof Error ? err.message : COPY[effectiveLocale].profileUpdateFail,
            });
          });
        }}
        onLogout={() => void handleLogout()}
      />

      <OfflineBanner locale={user.locale} />

      {route === 'home' && (
        <HomeView
          locale={user.locale}
          keys={keys}
          models={models}
          projects={projects}
          projectsLoading={projectsLoading}
          recentActivity={recentActivity}
          activityLog={activityLog}
          activityLoading={activityLoading}
          templates={templates}
          selectedModelKey={selectedModelKey}
          onSelectModelKey={setSelectedModelKey}
          onStartFromPrompt={async ({ prompt, type, imageBase64, imageMimeType }) => {
            const created = await api.createProject({ type, initialPrompt: prompt });
            await Promise.all([loadProjects(), loadActivity()]).catch(() => {});
            setPendingPrompt({ prompt, imageBase64, imageMimeType });
            setActiveProjectId(created.project.id);
          }}
          onCreateFromTemplate={async (templateId) => {
            const created = await api.createProject({ templateId });
            await Promise.all([loadProjects(), loadActivity()]).catch(() => {});
            setActiveProjectId(created.project.id);
          }}
          onOpenProject={(id) => setActiveProjectId(id)}
          onOpenProjects={() => setRoute('projects')}
          onOpenSettings={() => setRoute('settings')}
        />
      )}

      {route === 'projects' && (
        <ErrorBoundary locale={user.locale} resetKey="projects" onReset={() => setRoute('home')}>
          <Suspense
            fallback={
              <div className="flex-1 mx-auto w-full max-w-[1120px] p-6 space-y-4">
                <Skeleton className="h-8 w-48" />
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <Skeleton className="h-32" />
                  <Skeleton className="h-32" />
                  <Skeleton className="h-32" />
                </div>
              </div>
            }
          >
            <ProjectsView
              locale={user.locale}
              projects={projects}
              loading={projectsLoading}
              onRefresh={async () => {
                await Promise.all([loadProjects(), loadActivity()]);
              }}
              onOpenProject={(id) => setActiveProjectId(id)}
              onImportWarning={(warning) =>
                pushToast({
                  id: `zip_scrub_${Date.now()}`,
                  type: 'error',
                  title: user.locale === 'id' ? 'Peringatan Impor ZIP' : 'ZIP Import Warning',
                  message: warning,
                })
              }
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {route === 'skills' && (
        <ErrorBoundary locale={user.locale} resetKey="skills" onReset={() => setRoute('home')}>
          <Suspense
            fallback={
              <div className="flex-1 mx-auto w-full max-w-[1120px] p-6 space-y-4">
                <Skeleton className="h-8 w-56" />
                <Skeleton className="h-44 w-full" />
              </div>
            }
          >
            <SkillsView locale={user.locale} />
          </Suspense>
        </ErrorBoundary>
      )}

      {route === 'settings' && (
        <ErrorBoundary locale={user.locale} resetKey="settings" onReset={() => setRoute('home')}>
          <Suspense
            fallback={
              <div className="flex-1 mx-auto w-full max-w-[1040px] p-6 space-y-4">
                <Skeleton className="h-8 w-44" />
                <Skeleton className="h-56 w-full" />
              </div>
            }
          >
            <SettingsView
              user={user}
              keys={keys}
              masterKeyConfigured={masterKeyConfigured}
              decryptionWarning={keysDecryptionWarning}
              models={models}
              modelWarnings={modelWarnings}
              accentColor={accentColor}
              freeSandboxStatus={freeSandboxStatus}
              onSelectAccentColor={setAccentColor}
              onRefreshKeysAndModels={(refresh) => loadKeysAndModels(refresh)}
              onUpdateProfile={handleUpdateProfile}
              onDeleteAccount={handleDeleteAccount}
              onLoggedOutAll={clearAuthenticatedClientState}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {route === 'admin' && user.role === 'admin' && (
        <ErrorBoundary locale={user.locale} resetKey="admin" onReset={() => setRoute('home')}>
          <Suspense
            fallback={
              <div className="flex-1 mx-auto w-full max-w-[1120px] p-6 space-y-4">
                <Skeleton className="h-8 w-52" />
                <Skeleton className="h-56 w-full" />
              </div>
            }
          >
            <AdminView
              user={user}
              freeSandboxStatus={freeSandboxStatus}
              onPlatformKeysChanged={() => void loadKeysAndModels(true)}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {isMobile && (
        <MobileBottomNav
          locale={user.locale}
          route={route}
          isAdmin={user.role === 'admin'}
          onNavigate={(next) => setRoute(next)}
        />
      )}
      {toastPortal}
    </div>
  );
}
