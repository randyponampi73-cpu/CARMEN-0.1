import {
  Activity,
  AlertCircle,
  Code2,
  Database,
  Eye,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useViewportBreakpoints } from '../hooks/useMediaQuery';
import { useWorkspaceChat } from '../hooks/useWorkspaceChat';
import { COPY } from '../i18n';
import { api, type WorkspacePayload } from '../lib/api';
import { classifyInfrastructureError } from '../../shared/infraErrors';
import type {
  Locale,
  PreviewHealthReport,
  ProviderModel,
  RuntimeOverviewSummary,
  SandboxIsolationStatus,
  SkillMetadataItem,
  ThemeMode,
  VisualSelectedElement,
} from '../types';
import { ConfirmDialog } from './ConfirmDialog';
import { ActivityPane } from './workspace/ActivityPane';
import { ChatPanel } from './workspace/ChatPanel';
import { CommandPalette, type CommandPaletteActionId } from './workspace/CommandPalette';
import { DatabasePane } from './workspace/DatabasePane';
import { PreviewPane } from './workspace/PreviewPane';
import { TerminalPane } from './workspace/TerminalPane';
import { WorkspaceHeader, type WorkspaceModalKind } from './workspace/WorkspaceHeader';
import { WorkspaceMobileNav } from './workspace/WorkspaceMobileNav';
import { DiffModal, EnvVarsModal, ProjectRulesModal } from './workspace/WorkspaceModals';

const CodePane = lazy(() =>
  import('./workspace/CodePane').then((m) => ({ default: m.CodePane }))
);
const DeployModal = lazy(() =>
  import('./workspace/DeployModal').then((m) => ({ default: m.DeployModal }))
);
const GitModal = lazy(() =>
  import('./workspace/GitModal').then((m) => ({ default: m.GitModal }))
);
const WorkflowModal = lazy(() =>
  import('./workspace/WorkflowModal').then((m) => ({ default: m.WorkflowModal }))
);

interface WorkspaceViewProps {
  projectId: string;
  locale: Locale;
  theme: ThemeMode;
  models: ProviderModel[];
  selectedModelKey: string;
  onSelectModelKey: (k: string) => void;
  initialPromptToRun?: { prompt: string; imageBase64?: string; imageMimeType?: string } | null;
  onConsumedInitialPrompt?: () => void;
  onBack: () => void;
  onOpenSettings: () => void;
}

type MainTab = 'preview' | 'code' | 'terminal' | 'database' | 'activity';
type MobileTab = 'chat' | 'preview' | 'code' | 'database' | 'activity';

export function WorkspaceView({
  projectId,
  locale,
  theme,
  models,
  selectedModelKey,
  onSelectModelKey,
  initialPromptToRun,
  onConsumedInitialPrompt,
  onBack,
  onOpenSettings,
}: WorkspaceViewProps) {
  const t = COPY[locale];
  const { isMobile, isTablet } = useViewportBreakpoints();

  const [data, setData] = useState<WorkspacePayload | null>(null);
  const [sandboxStatus, setSandboxStatus] = useState<SandboxIsolationStatus | null>(null);
  const [freeSandboxStatus, setFreeSandboxStatus] = useState<import('../types').FreeSandboxStatusInfo | null>(null);
  const [sharedTerminalRunning, setSharedTerminalRunning] = useState(false);
  const [runtimeOverview, setRuntimeOverview] = useState<RuntimeOverviewSummary | null>(null);
  const [previewHealth, setPreviewHealth] = useState<PreviewHealthReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<MainTab>('preview');
  const [mobileTab, setMobileTab] = useState<MobileTab>('preview');
  const [mobileCodeSubtab, setMobileCodeSubtab] = useState<'code' | 'terminal'>('code');
  const [codeMounted, setCodeMounted] = useState(false);
  const [databaseMounted, setDatabaseMounted] = useState(false);

  const [tabletChatOpen, setTabletChatOpen] = useState(false);
  const [desktopChatOpen, setDesktopChatOpen] = useState<boolean>(() => {
    try {
      const raw = window.localStorage.getItem('carmen_ws_layout_v1');
      if (raw) {
        const parsed = JSON.parse(raw) as { desktopChatOpen?: unknown };
        if (typeof parsed.desktopChatOpen === 'boolean') return parsed.desktopChatOpen;
      }
    } catch {
      // Ignore storage access errors
    }
    return true;
  });
  const [chatWidthPct, setChatWidthPct] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem('carmen_ws_layout_v1');
      if (raw) {
        const parsed = JSON.parse(raw) as { chatWidthPct?: unknown };
        if (typeof parsed.chatWidthPct === 'number' && Number.isFinite(parsed.chatWidthPct)) {
          return Math.min(48, Math.max(22, parsed.chatWidthPct));
        }
      }
    } catch {
      // Ignore storage access errors
    }
    return 30;
  });
  const [isDraggingSplitter, setIsDraggingSplitter] = useState(false);
  const draggingRef = useRef(false);

  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [requestedCodeFile, setRequestedCodeFile] = useState<{ path: string; seq: number } | null>(null);
  const requestedCodeFileSeqRef = useRef(0);

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const renameSubmittingRef = useRef(false);

  const [versionsOpen, setVersionsOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const versionsMenuRef = useRef<HTMLDivElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);

  const [pendingRestoreVersionId, setPendingRestoreVersionId] = useState<string | null>(null);
  const [restoringVersion, setRestoringVersion] = useState(false);
  const [restoreVersionError, setRestoreVersionError] = useState<string | null>(null);

  const [hasUnsavedFiles, setHasUnsavedFiles] = useState(false);
  const [confirmExitOpen, setConfirmExitOpen] = useState(false);

  const [modal, setModal] = useState<WorkspaceModalKind>('none');
  const [diffVersionId, setDiffVersionId] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(1);

  const [availableSkills, setAvailableSkills] = useState<SkillMetadataItem[]>([]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        'carmen_ws_layout_v1',
        JSON.stringify({ desktopChatOpen, chatWidthPct: Math.round(chatWidthPct) })
      );
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }, [desktopChatOpen, chatWidthPct]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((open) => !open);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const isMountedRef = useRef(true);
  const previewTokenIssuedAtRef = useRef<number>(0);

  const activeSelectedModel =
    models.find((m) => `${m.providerKeyId}::${m.id}` === selectedModelKey) ?? models[0] ?? null;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const isCodeTabActive = isMobile
    ? mobileTab === 'code' && mobileCodeSubtab === 'code'
    : activeTab === 'code';
  const isCodeRendered = codeMounted || isCodeTabActive;
  const isDatabaseTabActive = isMobile ? mobileTab === 'database' : activeTab === 'database';
  const isDatabaseRendered = databaseMounted || isDatabaseTabActive;

  useEffect(() => {
    if (!isCodeTabActive || codeMounted) return;
    const frame = requestAnimationFrame(() => setCodeMounted(true));
    return () => cancelAnimationFrame(frame);
  }, [isCodeTabActive, codeMounted]);

  useEffect(() => {
    if (!isDatabaseTabActive || databaseMounted) return;
    const frame = requestAnimationFrame(() => setDatabaseMounted(true));
    return () => cancelAnimationFrame(frame);
  }, [isDatabaseTabActive, databaseMounted]);

  // Dynamic workspace page title
  useEffect(() => {
    if (data?.project?.name) {
      document.title = `${data.project.name} — CARMEN`;
    }
  }, [data?.project?.name]);

  // Warn browser tab close/reload if Monaco has unsaved drafts
  useEffect(() => {
    if (!hasUnsavedFiles) return;
    function onBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = '';
    }
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsavedFiles]);

  const workspaceSeqRef = useRef(0);
  const healthSeqRef = useRef(0);

  const loadWorkspace = useCallback(async () => {
    const seq = ++workspaceSeqRef.current;
    try {
      const ws = await api.getWorkspace(projectId);
      if (!isMountedRef.current || workspaceSeqRef.current !== seq) return;
      setData(ws);
      setNameDraft(ws.project.name);
      previewTokenIssuedAtRef.current = Date.now();
      setLoadError(null);
      const hSeq = ++healthSeqRef.current;
      api
        .getPreviewHealth(projectId)
        .then((res) => {
          if (isMountedRef.current && healthSeqRef.current === hSeq) {
            setPreviewHealth(res.health);
          }
        })
        .catch(() => {});
      api
        .listSkills({ projectId, includeDisabled: false })
        .then((res) => {
          if (isMountedRef.current && workspaceSeqRef.current === seq) {
            setAvailableSkills(res.skills);
          }
        })
        .catch(() => {});
    } catch (err) {
      if (!isMountedRef.current || workspaceSeqRef.current !== seq) return;
      setLoadError(err instanceof Error ? err.message : t.workspaceLoadFail);
    } finally {
      if (isMountedRef.current && workspaceSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [projectId, t.workspaceLoadFail]);

  const refreshPreviewTokenIfNeeded = useCallback(async (force = false): Promise<string | null> => {
    if (!force && Date.now() - previewTokenIssuedAtRef.current <= 55 * 60_000) return null;
    try {
      const tok = await api.getPreviewToken(projectId);
      if (!isMountedRef.current) return null;
      previewTokenIssuedAtRef.current = Date.now();
      setData((prev) =>
        prev
          ? {
              ...prev,
              previewToken: tok.token,
              previewOrigin: tok.previewOrigin,
            }
          : prev
      );
      return tok.token;
    } catch {
      // Non-fatal; caller handles error state or session handler handles 401
      return null;
    }
  }, [projectId]);

  const handleRefreshPreview = useCallback(
    async (forceToken = false, resetCache = false) => {
      if (resetCache) {
        await api.resetPreview(projectId).catch(() => {});
        if (!isMountedRef.current) return;
      }
      await refreshPreviewTokenIfNeeded(forceToken);
      if (!isMountedRef.current) return;
      const hSeq = ++healthSeqRef.current;
      api
        .getPreviewHealth(projectId)
        .then((res) => {
          if (isMountedRef.current && healthSeqRef.current === hSeq) {
            setPreviewHealth(res.health);
          }
        })
        .catch(() => {});
      setReloadKey((k) => k + 1);
    },
    [projectId, refreshPreviewTokenIfNeeded]
  );

  // Returns the freshly minted token inline without bumping reloadKey so PreviewPane can perform
  // a bounded single retry without entering an infinite reload loop.
  const handleTokenExpired = useCallback(async (): Promise<string | null> => {
    return await refreshPreviewTokenIfNeeded(true);
  }, [refreshPreviewTokenIfNeeded]);

  const handlePreviewStatusChange = useCallback(
    (status: 'ready' | 'error' | 'installing', errorMessage?: string) => {
      if (!isMountedRef.current) return;
      if (status === 'installing') {
        setPreviewHealth((prev) =>
          prev
            ? { ...prev, healthy: false, status: 'installing', installingDependencies: true, installStatus: 'installing' }
            : {
                healthy: false,
                status: 'installing',
                hasIndexHtml: true,
                isStarterTemplate: false,
                schemaSynced: true,
                tableCount: 0,
                lastError: null,
                checkedAt: new Date().toISOString(),
                installingDependencies: true,
                installStatus: 'installing',
              }
        );
        const hSeq = ++healthSeqRef.current;
        api
          .getPreviewHealth(projectId)
          .then((res) => {
            if (isMountedRef.current && healthSeqRef.current === hSeq) {
              setPreviewHealth(res.health);
            }
          })
          .catch(() => {});
      } else if (status === 'error' && errorMessage) {
        setPreviewHealth((prev) =>
          prev
            ? { ...prev, healthy: false, status: 'error', installingDependencies: false, lastError: errorMessage }
            : {
                healthy: false,
                status: 'error',
                hasIndexHtml: true,
                isStarterTemplate: false,
                schemaSynced: true,
                tableCount: 0,
                lastError: errorMessage,
                checkedAt: new Date().toISOString(),
              }
        );
      } else if (status === 'ready') {
        const hSeq = ++healthSeqRef.current;
        api
          .getPreviewHealth(projectId)
          .then((res) => {
            if (isMountedRef.current && healthSeqRef.current === hSeq) {
              setPreviewHealth(res.health);
            }
          })
          .catch(() => {});
      }
    },
    [projectId]
  );

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled) return;
      setLoading(true);
      void loadWorkspace();
      api
        .getSandboxStatus()
        .then((res) => {
          if (!cancelled) {
            setSandboxStatus(res.sandbox);
            if (res.freeSandbox) setFreeSandboxStatus(res.freeSandbox);
            if (res.runtime) setRuntimeOverview(res.runtime);
          }
        })
        .catch(() => {});
    });
    return () => {
      cancelled = true;
    };
  }, [loadWorkspace]);

  // Live shared terminal stream (agent + Terminal tab)
  useEffect(() => {
    const unsubscribe = api.subscribeTerminalStream(projectId, {
      onInit: (logs, running) => {
        setSharedTerminalRunning(running);
        setData((prev) => (prev ? { ...prev, logs } : prev));
      },
      onLog: (entry, running) => {
        setSharedTerminalRunning(running);
        setData((prev) => {
          if (!prev) return prev;
          if (prev.logs.some((l) => l.id === entry.id)) return prev;
          const nextLogs = [...prev.logs, entry];
          if (nextLogs.length > 300) nextLogs.splice(0, nextLogs.length - 300);
          return { ...prev, logs: nextLogs };
        });
      },
    });
    return () => {
      unsubscribe();
      setSharedTerminalRunning(false);
    };
  }, [projectId]);

  // Periodic background preview token renewal (every 10 minutes checks 55 min threshold)
  useEffect(() => {
    const timer = window.setInterval(() => {
      void refreshPreviewTokenIfNeeded();
    }, 10 * 60_000);
    return () => window.clearInterval(timer);
  }, [refreshPreviewTokenIfNeeded]);

  const isInstallingDeps = Boolean(
    previewHealth?.installingDependencies || previewHealth?.status === 'installing'
  );
  const wasInstallingDepsRef = useRef(false);

  // Poll preview health every 1.5s while automatic dependency installation is running, then reload preview on success
  useEffect(() => {
    if (!isInstallingDeps) {
      if (wasInstallingDepsRef.current) {
        wasInstallingDepsRef.current = false;
        if (previewHealth?.installStatus !== 'error') {
          const reloadTimer = window.setTimeout(() => {
            void handleRefreshPreview();
          }, 0);
          return () => window.clearTimeout(reloadTimer);
        }
      }
      return;
    }
    wasInstallingDepsRef.current = true;
    let cancelled = false;
    const timer = window.setInterval(() => {
      const hSeq = ++healthSeqRef.current;
      api
        .getPreviewHealth(projectId)
        .then((res) => {
          if (!cancelled && isMountedRef.current && healthSeqRef.current === hSeq) {
            setPreviewHealth(res.health);
          }
        })
        .catch(() => {});
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isInstallingDeps, previewHealth?.installStatus, projectId, handleRefreshPreview]);

  // Close topbar dropdown menus on outside click or Escape
  useEffect(() => {
    if (!versionsOpen && !projectMenuOpen) return;
    function onMouseDown(e: MouseEvent) {
      const target = e.target as Node;
      if (versionsOpen && versionsMenuRef.current && !versionsMenuRef.current.contains(target)) {
        setVersionsOpen(false);
      }
      if (projectMenuOpen && projectMenuRef.current && !projectMenuRef.current.contains(target)) {
        setProjectMenuOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setVersionsOpen(false);
        setProjectMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [versionsOpen, projectMenuOpen]);

  // Workspace keyboard shortcuts: Ctrl/Cmd+1..4 switch tabs, Ctrl/Cmd+B toggles chat panel
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const targetEl = e.target as HTMLElement | null;
      const inEditable =
        targetEl &&
        (targetEl.tagName === 'INPUT' || targetEl.tagName === 'TEXTAREA' || targetEl.isContentEditable);
      if (e.key === '1' && !inEditable) {
        e.preventDefault();
        setActiveTab('preview');
      } else if (e.key === '2' && !inEditable) {
        e.preventDefault();
        setActiveTab('code');
      } else if (e.key === '3' && !inEditable) {
        e.preventDefault();
        setActiveTab('terminal');
      } else if (e.key === '4' && !inEditable) {
        e.preventDefault();
        setActiveTab('database');
      } else if (e.key === '5' && !inEditable) {
        e.preventDefault();
        setActiveTab('activity');
      } else if (e.key.toLowerCase() === 'b' && !inEditable) {
        e.preventDefault();
        if (isMobile) {
          setMobileTab((tab) => (tab === 'chat' ? 'preview' : 'chat'));
        } else if (isTablet) {
          setTabletChatOpen((o) => !o);
        } else {
          setDesktopChatOpen((o) => !o);
        }
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMobile, isTablet]);

  // Resizable desktop divider pointer drag
  useEffect(() => {
    function onPointerMove(e: PointerEvent) {
      if (!draggingRef.current) return;
      const pct = (e.clientX / window.innerWidth) * 100;
      setChatWidthPct(Math.max(22, Math.min(48, pct)));
    }
    function onPointerUp() {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      setIsDraggingSplitter(false);
    }
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, []);

  const {
    chatInput,
    setChatInput,
    mode,
    setMode,
    streaming,
    streamingText,
    streamingActions,
    streamingPlan,
    fallbackNotice,
    streamWarning,
    streamError,
    setStreamError,
    lastPrompt,
    attachedImage,
    setAttachedImage,
    skillModeOption,
    setSkillModeOption,
    streamingSkillTrace,
    lastTurnSkillTrace,
    builtinOnlyTurnNotice,
    streamingTaskState,
    streamingStageTarget,
    lastVerificationGate,
    streamingUsage,
    pendingApprovals,
    resolvingApprovalIds,
    handleRespondApproval,
    handleSendPrompt,
    handleStopStream,
  } = useWorkspaceChat({
    projectId,
    locale,
    models,
    selectedModelKey,
    data,
    setData,
    loading,
    isMountedRef,
    previewTokenIssuedAtRef,
    initialPromptToRun,
    onConsumedInitialPrompt,
    loadWorkspace,
    handleRefreshPreview,
  });

  // If an agent turn is still running on the server after reload/reconnect, poll until it completes
  useEffect(() => {
    if (!data?.agentActive || streaming) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      const seq = ++workspaceSeqRef.current;
      void api
        .getWorkspace(projectId)
        .then((ws) => {
          if (cancelled || !isMountedRef.current || workspaceSeqRef.current !== seq) return;
          setData(ws);
          previewTokenIssuedAtRef.current = Date.now();
          if (!ws.agentActive) {
            setReloadKey((k) => k + 1);
            const hSeq = ++healthSeqRef.current;
            api
              .getPreviewHealth(projectId)
              .then((res) => {
                if (!cancelled && isMountedRef.current && healthSeqRef.current === hSeq) {
                  setPreviewHealth(res.health);
                }
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    }, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [data?.agentActive, streaming, projectId]);

  const effectiveAttachedImage = activeSelectedModel?.vision === 'no' ? null : attachedImage;

  async function handleRenameSave() {
    if (renameSubmittingRef.current) return;
    renameSubmittingRef.current = true;
    const trimmed = nameDraft.trim();
    setEditingName(false);
    try {
      if (!data || !trimmed || trimmed === data.project.name) {
        if (data) setNameDraft(data.project.name);
        return;
      }
      setActionError(null);
      await api.updateProject(projectId, { name: trimmed });
      await loadWorkspace();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t.renameWorkspaceFail);
      if (data) setNameDraft(data.project.name);
    } finally {
      renameSubmittingRef.current = false;
    }
  }

  async function confirmRestoreVersion() {
    if (!pendingRestoreVersionId || restoringVersion) return;
    setRestoringVersion(true);
    setRestoreVersionError(null);
    try {
      await api.restoreVersion(projectId, pendingRestoreVersionId);
      await loadWorkspace();
      await handleRefreshPreview();
      setPendingRestoreVersionId(null);
      setVersionsOpen(false);
    } catch (err) {
      setRestoreVersionError(err instanceof Error ? err.message : t.restoreVersionFail);
    } finally {
      setRestoringVersion(false);
    }
  }

  async function handleExportZip() {
    setProjectMenuOpen(false);
    setActionError(null);
    try {
      await api.downloadProjectZip(projectId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t.exportZipFail);
    }
  }

  function handleBackClick() {
    if (hasUnsavedFiles) {
      setConfirmExitOpen(true);
    } else {
      onBack();
    }
  }

  if (loading) {
    return (
      <div className="h-dvh w-full bg-[var(--bg)] flex flex-col">
        <div className="h-11 border-b border-[var(--border)] bg-[var(--surface)] px-4 flex items-center gap-3 animate-pulse">
          <div className="h-4 w-36 rounded bg-[var(--surface-2)]" />
          <div className="h-4 w-20 rounded bg-[var(--surface-2)]" />
        </div>
        <div className="flex-1 flex min-h-0">
          {!isMobile && (
            <div className="w-[30%] border-r border-[var(--border)] bg-[var(--surface)] p-4 space-y-3 animate-pulse">
              <div className="h-16 rounded bg-[var(--surface-2)]" />
              <div className="h-24 rounded bg-[var(--surface-2)]" />
            </div>
          )}
          <div className="flex-1 bg-[var(--bg)] p-4 sm:p-6 animate-pulse">
            <div className="h-full rounded-[8px] border border-[var(--border)] bg-[var(--surface)]" />
          </div>
        </div>
      </div>
    );
  }

  if (loadError || !data) {
    return (
      <div className="h-dvh bg-[var(--bg)] flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
          <div role="alert" className="text-[14px] font-semibold text-[var(--error-text)] flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.6} />
            <span>{loadError || t.projectNotFound}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setLoading(true);
                void loadWorkspace();
              }}
              className="h-8 px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[13px] font-medium cursor-pointer"
            >
              {t.retry}
            </button>
            <button
              type="button"
              onClick={onBack}
              className="h-8 px-3 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] text-[13px] text-[var(--text)] cursor-pointer"
            >
              {t.backToProjects}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const indexFile = data.files.find((f) => f.path === 'index.html' || f.path === 'client/index.html');
  const isEmptyApp = previewHealth
    ? previewHealth.isStarterTemplate || !previewHealth.hasIndexHtml
    : !indexFile || indexFile.content.includes('<!-- carmen:blank-starter -->');
  const effectiveStatus: 'error' | 'empty' | 'installing' | 'running' =
    isInstallingDeps
      ? 'installing'
      : data.runtimeStatus === 'error' || previewHealth?.status === 'error'
        ? 'error'
        : isEmptyApp
          ? 'empty'
          : 'running';
  const runtimeLabel =
    effectiveStatus === 'installing'
      ? t.runtimeInstalling
      : effectiveStatus === 'error'
        ? t.runtimeError
        : effectiveStatus === 'empty'
          ? t.runtimeReadyToBuild
          : t.runtimeRunning;

  const pendingVersion = data.versions.find((v) => v.id === pendingRestoreVersionId);

  const chatPanelElement = (
    <ChatPanel
      locale={locale}
      messages={data.messages}
      streaming={streaming}
      streamingText={streamingText}
      streamingActions={streamingActions}
      streamingPlan={streamingPlan}
      fallbackNotice={fallbackNotice}
      streamWarning={streamWarning}
      streamError={streamError}
      mode={mode}
      onModeChange={setMode}
      models={models}
      selectedModelKey={selectedModelKey}
      onSelectModelKey={onSelectModelKey}
      inputValue={chatInput}
      onInputChange={setChatInput}
      attachedImage={effectiveAttachedImage}
      onClearAttachedImage={() => setAttachedImage(null)}
      canRetry={Boolean(lastPrompt)}
      onRetry={() =>
        lastPrompt &&
        void handleSendPrompt(lastPrompt.prompt, {
          base64: lastPrompt.imageBase64,
          mimeType: lastPrompt.imageMimeType,
        })
      }
      onSend={(p) => {
        const imgPayload = effectiveAttachedImage
          ? { base64: effectiveAttachedImage.base64, mimeType: effectiveAttachedImage.mimeType }
          : undefined;
        setAttachedImage(null);
        void handleSendPrompt(p, imgPayload);
      }}
      onStop={handleStopStream}
      onRestoreVersion={(vid) => {
        setRestoreVersionError(null);
        setPendingRestoreVersionId(vid);
      }}
      onOpenDiff={(vid) => setDiffVersionId(vid)}
      onOpenSettings={onOpenSettings}
      availableSkills={availableSkills}
      skillModeOption={skillModeOption}
      onSkillModeOptionChange={setSkillModeOption}
      streamingSkillTrace={streamingSkillTrace}
      lastTurnSkillTrace={lastTurnSkillTrace}
      builtinOnlyTurnNotice={builtinOnlyTurnNotice}
      streamingTaskState={streamingTaskState}
      streamingStageTarget={streamingStageTarget}
      lastVerificationGate={lastVerificationGate}
      agentActive={Boolean(data.agentActive)}
      streamingUsage={streamingUsage}
      pendingApprovals={pendingApprovals}
      resolvingApprovalIds={resolvingApprovalIds}
      onRespondApproval={handleRespondApproval}
    />
  );

  const handleToggleLockPath = async (targetPath: string) => {
    if (!data) return;
    const current = Array.isArray(data.project.lockedPaths) ? data.project.lockedPaths : [];
    const exists = current.includes(targetPath);
    const next = exists ? current.filter((p) => p !== targetPath) : [...current, targetPath];
    try {
      await api.updateProject(projectId, { lockedPaths: next });
      await loadWorkspace();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Gagal memperbarui status kunci file.');
    }
  };

  const handleApplyVisualEdit = async (
    el: VisualSelectedElement,
    patch: { newText?: string; newClassName?: string }
  ): Promise<{ ok: boolean; filePath?: string; message: string }> => {
    if (!data) return { ok: false, message: 'Workspace belum dimuat.' };
    const lockedList = (data.project.lockedPaths || []).map((p) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''));
    const isFileLocked = (filePath: string) =>
      lockedList.some((lp) => lp && (filePath === lp || filePath.startsWith(`${lp}/`)));
    const candidates = data.files.filter((f) => /\.(tsx|jsx|html|htm|ts|js)$/i.test(f.path));

    const safeNewClass =
      patch.newClassName !== undefined
        ? patch.newClassName.replace(/["'`<>\r\n]/g, '').trim()
        : undefined;

    for (const file of candidates) {
      if (isFileLocked(file.path)) continue;
      let nextContent = file.content;
      let mutated = false;

      if (patch.newText !== undefined && el.text.trim().length > 0) {
        if (/[<>{}]/.test(patch.newText)) {
          return {
            ok: false,
            message:
              locale === 'id'
                ? 'Teks edit visual tidak boleh mengandung karakter <, >, {, atau }. Gunakan "Edit dengan AI" untuk perubahan markup/ekspresi.'
                : 'Visual text edits cannot contain <, >, {, or }. Use "Edit with AI" for markup or JSX expression changes.',
          };
        }
        const trimmedOld = el.text.trim();
        const tagWrapped = `>${trimmedOld}<`;
        const doubleQuoted = `"${trimmedOld}"`;
        const singleQuoted = `'${trimmedOld}'`;
        if (nextContent.includes(tagWrapped)) {
          nextContent = nextContent.replace(tagWrapped, () => `>${patch.newText}<`);
          mutated = true;
        } else if (nextContent.includes(doubleQuoted)) {
          nextContent = nextContent.replace(doubleQuoted, () => `"${patch.newText!.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
          mutated = true;
        } else if (nextContent.includes(singleQuoted)) {
          nextContent = nextContent.replace(singleQuoted, () => `'${patch.newText!.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`);
          mutated = true;
        }
      }
      if (
        safeNewClass !== undefined &&
        el.className.trim().length > 0 &&
        (nextContent.includes(`className="${el.className}"`) || nextContent.includes(`class="${el.className}"`))
      ) {
        nextContent = nextContent
          .replace(`className="${el.className}"`, () => `className="${safeNewClass}"`)
          .replace(`class="${el.className}"`, () => `class="${safeNewClass}"`);
        mutated = true;
      }

      if (mutated && nextContent !== file.content) {
        await api.saveFile(projectId, file.path, nextContent);
        await loadWorkspace();
        await handleRefreshPreview();
        return {
          ok: true,
          filePath: file.path,
          message:
            locale === 'id'
              ? `Perubahan visual tersimpan langsung ke ${file.path}.`
              : `Visual edit synced directly to ${file.path}.`,
        };
      }
    }

    return {
      ok: false,
      message:
        locale === 'id'
          ? 'Elemen ini dirender secara dinamis, terkunci, atau tidak cocok secara aman di kode sumber. Gunakan "Edit dengan AI" untuk memperbarui komponennya.'
          : 'Element is dynamically rendered, locked, or could not be matched safely in source. Use "Edit with AI" to update the component.',
    };
  };

  const openChatDrawer = () => {
    if (isMobile) {
      setMobileTab('chat');
    } else if (isTablet) {
      setTabletChatOpen(true);
    } else {
      setDesktopChatOpen(true);
    }
  };

  const handleVisualEditWithAi = (el: VisualSelectedElement) => {
    const matchedFile = data?.files.find(
      (f) =>
        /\.(tsx|jsx|html|htm)$/i.test(f.path) &&
        ((el.text.trim() && f.content.includes(el.text.trim())) ||
          (el.className.trim() && f.content.includes(el.className.trim())))
    );
    const styleParts = [
      el.computedStyles?.color ? `color=${el.computedStyles.color}` : '',
      el.computedStyles?.backgroundColor ? `bg=${el.computedStyles.backgroundColor}` : '',
      el.computedStyles?.fontSize ? `font=${el.computedStyles.fontSize}` : '',
      el.computedStyles?.padding ? `padding=${el.computedStyles.padding}` : '',
    ].filter(Boolean);
    const classHint = el.className.trim() ? ` class="${el.className.trim().slice(0, 100)}"` : '';
    const styleHint = styleParts.length > 0 ? ` [${styleParts.join(', ')}]` : '';
    const promptDraft =
      locale === 'id'
        ? `Ubah elemen <${el.tagName}> (${el.selector})${matchedFile ? ` pada file ${matchedFile.path}` : ''}${classHint}${styleHint}${el.text ? ` dengan teks "${el.text.slice(0, 80)}"` : ''}: `
        : `Update <${el.tagName}> (${el.selector})${matchedFile ? ` in ${matchedFile.path}` : ''}${classHint}${styleHint}${el.text ? ` with text "${el.text.slice(0, 80)}"` : ''}: `;
    setChatInput(promptDraft);
    openChatDrawer();
  };

  const activeModel =
    models.find((m) => `${m.providerKeyId}::${m.id}` === selectedModelKey) ?? models[0] ?? null;
  const activeModelSupportsVision = Boolean(activeModel && activeModel.vision === 'yes');

  const previewPaneElement = (
    <PreviewPane
      projectId={projectId}
      locale={locale}
      reloadKey={reloadKey}
      previewToken={data.previewToken}
      previewOrigin={data.previewOrigin}
      runtimeError={previewHealth?.lastError ?? data.runtimeError}
      isEmptyApp={isEmptyApp}
      isAiWorking={streaming || Boolean(data.agentActive)}
      installingDependencies={isInstallingDeps}
      installPackageManager={previewHealth?.installPackageManager}
      missingPackages={previewHealth?.missingPackages}
      lifecycleState={previewHealth?.lifecycleState}
      supportsVision={activeModelSupportsVision}
      onRefresh={() => void handleRefreshPreview(false, effectiveStatus === 'error')}
      onTokenExpired={handleTokenExpired}
      onPreviewStatusChange={handlePreviewStatusChange}
      onApplyVisualEdit={handleApplyVisualEdit}
      onVisualEditWithAi={handleVisualEditWithAi}
      onCaptureScreenshot={(cap) => {
        setAttachedImage({
          base64: cap.imageBase64,
          mimeType: cap.imageMimeType,
          previewUrl: `data:${cap.imageMimeType};base64,${cap.imageBase64}`,
          label: t.capturePreviewAttached,
        });
        openChatDrawer();
      }}
      onFixWithAi={(err) => {
        const infra = classifyInfrastructureError(err);
        if (infra.isInfrastructure) {
          setStreamError(locale === 'id' ? infra.userMessageId : infra.userMessageEn);
          openChatDrawer();
          return;
        }
        openChatDrawer();
        void handleSendPrompt(`${t.fixWithAiPromptPrefix}${err}`);
      }}
    />
  );

  const codePaneElement = isCodeRendered ? (
    <Suspense
      fallback={
        <div className="h-full w-full flex items-center justify-center text-[13px] text-[var(--text-muted)]">
          {t.editorLoading}
        </div>
      }
    >
      <CodePane
        projectId={projectId}
        locale={locale}
        theme={theme}
        files={data.files}
        lockedPaths={data.project.lockedPaths || []}
        onToggleLockPath={handleToggleLockPath}
        onSaveFile={async (filePath, content) => {
          await api.saveFile(projectId, filePath, content);
          await loadWorkspace();
          await handleRefreshPreview();
        }}
        onDeleteFile={async (filePath) => {
          await api.deleteFile(projectId, filePath);
          await loadWorkspace();
        }}
        onDirtyChange={setHasUnsavedFiles}
        onOpenMobileTerminal={isMobile ? () => setMobileCodeSubtab('terminal') : undefined}
        requestedFile={requestedCodeFile}
      />
    </Suspense>
  ) : null;

  const terminalPaneElement = (
    <TerminalPane
      locale={locale}
      logs={data.logs}
      sandboxStatus={sandboxStatus}
      runtimeOverview={runtimeOverview}
      backendStatus={previewHealth?.backend ?? null}
      hasCustomBackend={Boolean(previewHealth?.architecture?.hasCustomBackend)}
      missingPackages={previewHealth?.missingPackages || []}
      onRunCommand={async (cmd) => {
        const res = await api.runTerminalCommand(projectId, cmd);
        setData((prev) => (prev ? { ...prev, logs: res.logs } : prev));
        void loadWorkspace();
        void handleRefreshPreview();
        return { ok: res.ok, exitCode: res.exitCode, timedOut: res.timedOut, killed: res.killed };
      }}
      onStopProcess={async () => {
        const res = await api.stopTerminalProcess(projectId);
        setData((prev) => (prev ? { ...prev, logs: res.logs } : prev));
        setSharedTerminalRunning(false);
      }}
      onResetTerminal={async () => {
        const res = await api.resetTerminalSession(projectId);
        setData((prev) => (prev ? { ...prev, logs: res.logs } : prev));
        setSharedTerminalRunning(false);
      }}
      sharedRunning={sharedTerminalRunning}
      freeSandboxActive={Boolean(
        freeSandboxStatus?.active && (freeSandboxStatus.mode === 'container' || freeSandboxStatus.mode === 'host')
      )}
      onStartBackend={async () => {
        const res = await api.startBackend(projectId);
        setData((prev) => (prev ? { ...prev, logs: res.logs } : prev));
        setPreviewHealth((prev) => (prev ? { ...prev, backend: res.backend } : prev));
        void handleRefreshPreview();
      }}
      onRestartBackend={async () => {
        const res = await api.restartBackend(projectId);
        setData((prev) => (prev ? { ...prev, logs: res.logs } : prev));
        setPreviewHealth((prev) => (prev ? { ...prev, backend: res.backend } : prev));
        void handleRefreshPreview();
      }}
      onStopBackend={async () => {
        const res = await api.stopBackend(projectId);
        setPreviewHealth((prev) => (prev ? { ...prev, backend: res.backend } : prev));
      }}
    />
  );

  const handleCommandPaletteAction = (action: CommandPaletteActionId) => {
    switch (action) {
      case 'tab:preview':
        setActiveTab('preview');
        setMobileTab('preview');
        break;
      case 'tab:code':
        setActiveTab('code');
        setMobileTab('code');
        setMobileCodeSubtab('code');
        break;
      case 'tab:terminal':
        setActiveTab('terminal');
        setMobileTab('code');
        setMobileCodeSubtab('terminal');
        break;
      case 'tab:database':
        setActiveTab('database');
        setMobileTab('database');
        break;
      case 'tab:activity':
        setActiveTab('activity');
        setMobileTab('activity');
        break;
      case 'layout:split':
        setDesktopChatOpen(true);
        setChatWidthPct(30);
        break;
      case 'layout:wide-chat':
        setDesktopChatOpen(true);
        setChatWidthPct(42);
        break;
      case 'layout:focus-workspace':
        setDesktopChatOpen(false);
        setTabletChatOpen(false);
        break;
      case 'toggle:chat':
        setTabletChatOpen((o) => !o);
        setDesktopChatOpen((o) => !o);
        break;
      case 'modal:env':
        setModal('env');
        break;
      case 'modal:rules':
        setModal('rules');
        break;
      case 'modal:git':
        setModal('git');
        break;
      case 'modal:workflow':
        setModal('workflow');
        break;
      case 'modal:deploy':
        setModal('deploy');
        break;
      case 'action:export-zip':
        void handleExportZip();
        break;
      case 'action:settings':
        onOpenSettings();
        break;
    }
  };

  return (
    <div className="h-dvh w-full flex flex-col bg-transparent text-[var(--text)] overflow-hidden">
      <WorkspaceHeader
        locale={locale}
        isMobile={isMobile}
        projectName={data.project.name}
        versions={data.versions}
        envVarsCount={data.envVars.length}
        effectiveStatus={effectiveStatus}
        runtimeLabel={runtimeLabel}
        editingName={editingName}
        nameDraft={nameDraft}
        renameSubmittingRef={renameSubmittingRef}
        versionsOpen={versionsOpen}
        projectMenuOpen={projectMenuOpen}
        versionsMenuRef={versionsMenuRef}
        projectMenuRef={projectMenuRef}
        onBackClick={handleBackClick}
        onToggleChatPane={() => {
          setTabletChatOpen((o) => !o);
          setDesktopChatOpen((o) => !o);
        }}
        onStartRename={() => {
          setNameDraft(data.project.name);
          setEditingName(true);
        }}
        onNameDraftChange={setNameDraft}
        onCancelRename={() => {
          renameSubmittingRef.current = true;
          setNameDraft(data.project.name);
          setEditingName(false);
          window.setTimeout(() => {
            renameSubmittingRef.current = false;
          }, 0);
        }}
        onSaveRename={handleRenameSave}
        onToggleVersionsMenu={() => {
          setProjectMenuOpen(false);
          setVersionsOpen((o) => !o);
        }}
        onToggleProjectMenu={() => {
          setVersionsOpen(false);
          setProjectMenuOpen((o) => !o);
        }}
        onRequestRestoreVersion={(versionId) => {
          setVersionsOpen(false);
          setRestoreVersionError(null);
          setPendingRestoreVersionId(versionId);
        }}
        onExportZip={handleExportZip}
        onOpenModal={(nextModal) => {
          setProjectMenuOpen(false);
          setModal(nextModal);
        }}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        freeSandboxActive={Boolean(freeSandboxStatus?.active && freeSandboxStatus.mode === 'container')}
        freeSandboxNetworkEnabled={Boolean(data.project.sandboxNetworkEnabled)}
        freeSandboxOfflineOnly={Boolean(freeSandboxStatus?.offlineOnly)}
      />

      {actionError && (
        <div
          role="alert"
          className="px-3 py-2 border-b border-[var(--error)] bg-[var(--surface-2)] text-[12px] text-[var(--error-text)] flex items-center justify-between gap-2 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} />
            <span className="truncate">{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label={t.close}
            className="h-7 w-7 rounded-[6px] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.6} />
          </button>
        </div>
      )}

      {/* BODY: render strictly ONE viewport layout (Desktop/Tablet OR Mobile) */}
      {!isMobile ? (
        <div className="flex-1 flex min-h-0 relative overflow-hidden">
          {isDraggingSplitter && (
            <div className="fixed inset-0 z-20 cursor-col-resize select-none" aria-hidden="true" />
          )}

          {desktopChatOpen && (
            <>
              <div
                className="hidden lg:block h-full shrink-0 border-r border-[var(--border)]"
                style={{ width: `${chatWidthPct}%` }}
              >
                {chatPanelElement}
              </div>

              {/* 12px accessible splitter target over 1px visual divider */}
              <div
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label={t.splitterAria}
                aria-valuenow={Math.round(chatWidthPct)}
                aria-valuemin={22}
                aria-valuemax={48}
                onPointerDown={(e) => {
                  e.preventDefault();
                  draggingRef.current = true;
                  setIsDraggingSplitter(true);
                }}
                onDoubleClick={() => setChatWidthPct(30)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    setChatWidthPct((w) => Math.max(22, w - 2));
                  } else if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    setChatWidthPct((w) => Math.min(48, w + 2));
                  }
                }}
                className="hidden lg:flex items-center justify-center w-3 -ml-1.5 cursor-col-resize group z-10 shrink-0 focus:outline-none focus-visible:bg-[var(--accent)]/20"
              >
                <div className="w-px h-full bg-[var(--border)] group-hover:w-0.5 group-hover:bg-[var(--accent)] transition-colors" />
              </div>
            </>
          )}

          {tabletChatOpen && (
            <div className="lg:hidden absolute inset-y-0 left-0 z-30 w-[340px] max-w-[85vw] border-r border-[var(--border-strong)] carmen-glass">
              {chatPanelElement}
            </div>
          )}

          <div className="flex-1 flex flex-col min-w-0 min-h-0">
            <div
              role="tablist"
              aria-label={t.workspaceTabsAria}
              className="h-9 px-3 border-b border-[var(--border)] carmen-glass-bar flex items-center gap-1 shrink-0"
            >
              {(
                [
                  ['preview', Eye, t.preview],
                  ['code', Code2, t.code],
                  ['terminal', TerminalIcon, t.terminal],
                  ['database', Database, t.database],
                  ['activity', Activity, t.activity],
                ] as const
              ).map(([id, Icon, label]) => (
                <button
                  key={id}
                  role="tab"
                  type="button"
                  aria-selected={activeTab === id}
                  onClick={() => setActiveTab(id)}
                  className={`h-7 px-2.5 rounded-[6px] text-[12px] font-medium flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
                    activeTab === id
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text)] border border-transparent'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" strokeWidth={1.5} />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            <div className="flex-1 min-h-0 overflow-hidden relative">
              <div className={activeTab === 'preview' ? 'h-full' : 'hidden'} aria-hidden={activeTab !== 'preview'}>
                {previewPaneElement}
              </div>
              {isCodeRendered && (
                <div className={activeTab === 'code' ? 'h-full' : 'hidden'} aria-hidden={activeTab !== 'code'}>
                  {codePaneElement}
                </div>
              )}
              <div className={activeTab === 'terminal' ? 'h-full' : 'hidden'} aria-hidden={activeTab !== 'terminal'}>
                {terminalPaneElement}
              </div>
              {isDatabaseRendered && (
                <div className={activeTab === 'database' ? 'h-full' : 'hidden'} aria-hidden={activeTab !== 'database'}>
                  <DatabasePane projectId={projectId} locale={locale} reloadKey={reloadKey} />
                </div>
              )}
              <div className={activeTab === 'activity' ? 'h-full' : 'hidden'} aria-hidden={activeTab !== 'activity'}>
                <ActivityPane
                  locale={locale}
                  project={data.project}
                  files={data.files}
                  versions={data.versions}
                  messages={data.messages}
                  deployments={data.deployments ?? []}
                  onOpenDiff={(vid) => setDiffVersionId(vid)}
                  onOpenCodeTab={() => setActiveTab('code')}
                />
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          {mobileTab === 'code' && (
            <div
              role="tablist"
              aria-label={t.workspaceTabsAria}
              className="h-9 px-2.5 border-b border-[var(--border)] carmen-glass-bar flex items-center gap-1.5 shrink-0"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mobileCodeSubtab === 'code'}
                onClick={() => setMobileCodeSubtab('code')}
                className={`h-7 px-2.5 rounded-[6px] text-[12px] font-medium flex items-center gap-1.5 cursor-pointer ${
                  mobileCodeSubtab === 'code'
                    ? 'bg-[var(--surface-2)] text-[var(--text)] border border-[var(--border)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                }`}
              >
                <Code2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>{t.code}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mobileCodeSubtab === 'terminal'}
                onClick={() => setMobileCodeSubtab('terminal')}
                className={`h-7 px-2.5 rounded-[6px] text-[12px] font-medium flex items-center gap-1.5 cursor-pointer ${
                  mobileCodeSubtab === 'terminal'
                    ? 'bg-[var(--surface-2)] text-[var(--text)] border border-[var(--border)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                }`}
              >
                <TerminalIcon className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>{t.terminal}</span>
              </button>
            </div>
          )}

          <div className="flex-1 min-h-0 overflow-hidden relative">
            <div className={mobileTab === 'chat' ? 'h-full' : 'hidden'} aria-hidden={mobileTab !== 'chat'}>
              {chatPanelElement}
            </div>
            <div className={mobileTab === 'preview' ? 'h-full' : 'hidden'} aria-hidden={mobileTab !== 'preview'}>
              {previewPaneElement}
            </div>
            <div
              className={mobileTab === 'code' && mobileCodeSubtab === 'code' ? 'h-full' : 'hidden'}
              aria-hidden={!(mobileTab === 'code' && mobileCodeSubtab === 'code')}
            >
              {isCodeRendered && codePaneElement}
            </div>
            <div
              className={mobileTab === 'code' && mobileCodeSubtab === 'terminal' ? 'h-full' : 'hidden'}
              aria-hidden={!(mobileTab === 'code' && mobileCodeSubtab === 'terminal')}
            >
              {terminalPaneElement}
            </div>
            {isDatabaseRendered && (
              <div className={mobileTab === 'database' ? 'h-full' : 'hidden'} aria-hidden={mobileTab !== 'database'}>
                <DatabasePane projectId={projectId} locale={locale} reloadKey={reloadKey} />
              </div>
            )}
            <div className={mobileTab === 'activity' ? 'h-full' : 'hidden'} aria-hidden={mobileTab !== 'activity'}>
              <ActivityPane
                locale={locale}
                project={data.project}
                files={data.files}
                versions={data.versions}
                messages={data.messages}
                deployments={data.deployments ?? []}
                onOpenDiff={(vid) => setDiffVersionId(vid)}
                onOpenCodeTab={() => {
                  setMobileTab('code');
                  setMobileCodeSubtab('code');
                }}
              />
            </div>
          </div>

          <WorkspaceMobileNav locale={locale} activeTab={mobileTab} onSelectTab={setMobileTab} />
        </div>
      )}

      {/* MODALS */}
      {modal === 'env' && (
        <EnvVarsModal
          projectId={projectId}
          envVars={data.envVars}
          locale={locale}
          onRefresh={loadWorkspace}
          onClose={() => setModal('none')}
        />
      )}

      {modal === 'rules' && (
        <ProjectRulesModal
          projectId={projectId}
          initialRules={data.project.rules}
          initialNetworkEnabled={Boolean(data.project.sandboxNetworkEnabled)}
          initialPermissionMode={data.project.permissionMode ?? null}
          effectivePermissionMode={data.project.effectivePermissionMode}
          freeSandboxStatus={freeSandboxStatus}
          locale={locale}
          onSaved={loadWorkspace}
          onClose={() => setModal('none')}
        />
      )}

      {diffVersionId && (
        <DiffModal
          projectId={projectId}
          versionId={diffVersionId}
          locale={locale}
          onClose={() => setDiffVersionId(null)}
        />
      )}

      {modal === 'deploy' && (
        <Suspense fallback={null}>
          <DeployModal
            projectId={projectId}
            projectName={data.project.name}
            locale={locale}
            onClose={() => {
              setModal('none');
              void loadWorkspace();
            }}
          />
        </Suspense>
      )}

      {modal === 'git' && (
        <Suspense fallback={null}>
          <GitModal
            projectId={projectId}
            locale={locale}
            onWorkspaceChanged={async () => {
              await loadWorkspace();
              await handleRefreshPreview();
            }}
            onClose={() => setModal('none')}
          />
        </Suspense>
      )}

      {modal === 'workflow' && (
        <Suspense fallback={null}>
          <WorkflowModal
            projectId={projectId}
            locale={locale}
            selectedModelKey={selectedModelKey}
            onWorkspaceChanged={async () => {
              await loadWorkspace();
              await handleRefreshPreview();
            }}
            onClose={() => setModal('none')}
          />
        </Suspense>
      )}

      <ConfirmDialog
        open={Boolean(pendingRestoreVersionId)}
        locale={locale}
        title={t.restoreConfirmTitle}
        description={t.restoreConfirmBody.replace('{label}', pendingVersion?.label || pendingRestoreVersionId || '')}
        confirmLabel={t.restoreConfirmButton}
        busy={restoringVersion}
        error={restoreVersionError}
        onConfirm={() => void confirmRestoreVersion()}
        onClose={() => {
          if (!restoringVersion) {
            setPendingRestoreVersionId(null);
            setRestoreVersionError(null);
          }
        }}
      />

      <ConfirmDialog
        open={confirmExitOpen}
        locale={locale}
        title={t.unsavedExitTitle}
        description={t.unsavedExitBody}
        confirmLabel={t.unsavedExitButton}
        danger
        onConfirm={() => {
          setConfirmExitOpen(false);
          onBack();
        }}
        onClose={() => setConfirmExitOpen(false)}
      />
      <CommandPalette
        open={commandPaletteOpen}
        locale={locale}
        files={data.files}
        onClose={() => setCommandPaletteOpen(false)}
        onSelectFile={(filePath) => {
          setActiveTab('code');
          setMobileTab('code');
          setMobileCodeSubtab('code');
          setCodeMounted(true);
          setRequestedCodeFile({ path: filePath, seq: ++requestedCodeFileSeqRef.current });
        }}
        onSelectAction={handleCommandPaletteAction}
      />
    </div>
  );
}
