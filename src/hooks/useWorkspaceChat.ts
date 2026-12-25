import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { COPY } from '../i18n';
import { api, getAuthHeaders, loadLocalOnlyKeys, notifyUnauthorized, type WorkspacePayload } from '../lib/api';
import { streamBrowserLocalChat } from '../lib/browserLocalOllama';
import type {
  AgentPlanSummary,
  AgentTaskState,
  FallbackEvent,
  Locale,
  PermissionRequestEvent,
  ProviderModel,
  SkillPermission,
  SkillTurnTraceItem,
  ToolActionEvent,
  VerificationGateSummary,
} from '../types';

export interface AttachedChatImage {
  base64: string;
  mimeType: string;
  previewUrl: string;
  label?: string;
}

export interface UseWorkspaceChatParams {
  projectId: string;
  locale: Locale;
  models: ProviderModel[];
  selectedModelKey: string;
  data: WorkspacePayload | null;
  setData: Dispatch<SetStateAction<WorkspacePayload | null>>;
  loading: boolean;
  isMountedRef: MutableRefObject<boolean>;
  previewTokenIssuedAtRef: MutableRefObject<number>;
  initialPromptToRun?: { prompt: string; imageBase64?: string; imageMimeType?: string } | null;
  onConsumedInitialPrompt?: () => void;
  loadWorkspace: () => Promise<void>;
  handleRefreshPreview: () => Promise<void>;
}

/**
 * Encapsulates workspace AI chat SSE streaming, browser-direct Ollama/LM Studio fallback,
 * tool action tracking, skill trace, verification gate updates, debounced file/preview sync,
 * cancellation, and auto-execution of initial Home prompts.
 */
export function useWorkspaceChat({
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
}: UseWorkspaceChatParams) {
  const t = COPY[locale];

  const [chatInput, setChatInput] = useState('');
  const [mode, setMode] = useState<'build' | 'discuss'>('build');
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [streamingActions, setStreamingActions] = useState<ToolActionEvent[]>([]);
  const [streamingPlan, setStreamingPlan] = useState<AgentPlanSummary | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<FallbackEvent | null>(null);
  const [streamWarning, setStreamWarning] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [lastPrompt, setLastPrompt] = useState<{
    prompt: string;
    imageBase64?: string;
    imageMimeType?: string;
  } | null>(null);
  const [attachedImage, setAttachedImage] = useState<AttachedChatImage | null>(null);
  const [skillModeOption, setSkillModeOption] = useState<'auto' | 'manual' | 'builtin'>('auto');
  const [streamingSkillTrace, setStreamingSkillTrace] = useState<SkillTurnTraceItem[]>([]);
  const [lastTurnSkillTrace, setLastTurnSkillTrace] = useState<SkillTurnTraceItem[]>([]);
  const [builtinOnlyTurnNotice, setBuiltinOnlyTurnNotice] = useState(false);
  const [streamingTaskState, setStreamingTaskState] = useState<AgentTaskState>('idle');
  const [streamingStageTarget, setStreamingStageTarget] = useState<string | null>(null);
  const [lastVerificationGate, setLastVerificationGate] = useState<VerificationGateSummary | null>(null);
  const [streamingUsage, setStreamingUsage] = useState<{
    tokensIn: number;
    tokensOut: number;
    estimatedCostUsd?: number;
  } | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<PermissionRequestEvent[]>([]);
  const [resolvingApprovalIds, setResolvingApprovalIds] = useState<Record<string, boolean>>({});

  const autoRanRef = useRef(false);
  const chatAbortRef = useRef<AbortController | null>(null);
  const activeStreamIdRef = useRef(0);
  const userStoppedRef = useRef(false);
  const fileSyncTimerRef = useRef<number | null>(null);
  const previewReloadTimerRef = useRef<number | null>(null);
  const pendingApprovalCountRef = useRef(0);

  const clearDebounceTimers = useCallback(() => {
    if (fileSyncTimerRef.current !== null) {
      window.clearTimeout(fileSyncTimerRef.current);
      fileSyncTimerRef.current = null;
    }
    if (previewReloadTimerRef.current !== null) {
      window.clearTimeout(previewReloadTimerRef.current);
      previewReloadTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      chatAbortRef.current?.abort();
      clearDebounceTimers();
    };
  }, [clearDebounceTimers]);

  const handleSendPrompt = useCallback(
    async (promptText: string, img?: { base64?: string; mimeType?: string }) => {
      const activeModel =
        models.find((m) => `${m.providerKeyId}::${m.id}` === selectedModelKey) ?? models[0] ?? null;

      if (!activeModel) {
        setStreamError(
          locale === 'id'
            ? 'Belum ada provider/model yang aktif. Tambahkan API key di Pengaturan > Provider.'
            : 'No active provider/model. Add an API key in Settings > Providers.'
        );
        return;
      }

      const myStreamId = activeStreamIdRef.current + 1;
      activeStreamIdRef.current = myStreamId;
      let usedBrowserDirectFallback = false;

      setLastPrompt({ prompt: promptText, imageBase64: img?.base64, imageMimeType: img?.mimeType });
      setStreaming(true);
      setStreamingText('');
      setStreamingActions([]);
      setStreamingPlan(null);
      setFallbackNotice(null);
      setStreamWarning(null);
      setStreamError(null);
      setStreamingUsage(null);
      setStreamingSkillTrace([]);
      setLastTurnSkillTrace([]);
      setBuiltinOnlyTurnNotice(false);
      setStreamingTaskState('planning');
      setStreamingStageTarget(null);
      setLastVerificationGate(null);
      pendingApprovalCountRef.current = 0;
      setPendingApprovals([]);
      setResolvingApprovalIds({});

      // Optimistically append user message
      setData((prev) =>
        prev
          ? {
              ...prev,
              messages: [
                ...prev.messages,
                {
                  id: `temp_${Date.now()}`,
                  projectId,
                  role: 'user',
                  content: promptText,
                  mode,
                  toolEvents: [],
                  createdAt: new Date().toISOString(),
                },
              ],
            }
          : prev
      );

      chatAbortRef.current?.abort();
      clearDebounceTimers();
      const abortController = new AbortController();
      chatAbortRef.current = abortController;
      userStoppedRef.current = false;

      let timedOut = false;
      let idleTimeoutId: number | null = null;
      let pendingFilesMutated = false;
      const isUnrestrictedLocalOllama = activeModel.provider === 'ollama';

      const resetIdleTimeout = () => {
        if (idleTimeoutId !== null) window.clearTimeout(idleTimeoutId);
        if (isUnrestrictedLocalOllama || pendingApprovalCountRef.current > 0) return;
        idleTimeoutId = window.setTimeout(() => {
          if (pendingApprovalCountRef.current > 0) return;
          timedOut = true;
          abortController.abort();
        }, 120_000);
      };

      const scheduleFilesSync = () => {
        if (fileSyncTimerRef.current !== null) return;
        fileSyncTimerRef.current = window.setTimeout(() => {
          fileSyncTimerRef.current = null;
          void api
            .getWorkspace(projectId)
            .then((ws) => {
              if (!isMountedRef.current) return;
              previewTokenIssuedAtRef.current = Date.now();
              setData((prev) =>
                prev
                  ? {
                      ...prev,
                      files: ws.files,
                      ...(ws.previewToken ? { previewToken: ws.previewToken } : {}),
                      ...(ws.previewOrigin ? { previewOrigin: ws.previewOrigin } : {}),
                    }
                  : ws
              );
            })
            .catch(() => {});
        }, 800);
      };

      const schedulePreviewReload = () => {
        if (previewReloadTimerRef.current !== null) {
          window.clearTimeout(previewReloadTimerRef.current);
        }
        previewReloadTimerRef.current = window.setTimeout(() => {
          previewReloadTimerRef.current = null;
          if (!isMountedRef.current) return;
          void handleRefreshPreview();
        }, 1500);
      };

      resetIdleTimeout();

      try {
        const localKey = loadLocalOnlyKeys().find((k) => k.id === activeModel.providerKeyId);
        const ollamaOptionsForTurn =
          activeModel.provider === 'ollama' ? localKey?.ollamaOptions : undefined;
        const res = await fetch(`/api/projects/${projectId}/chat`, {
          method: 'POST',
          credentials: 'include',
          signal: abortController.signal,
          headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
          body: JSON.stringify({
            prompt: promptText,
            mode,
            providerKeyId: activeModel.providerKeyId,
            modelId: activeModel.id,
            imageBase64: img?.base64,
            imageMimeType: img?.mimeType,
            skillMode: skillModeOption === 'manual' ? 'manual' : 'auto',
            disableAllSkills: skillModeOption === 'builtin',
            ...(ollamaOptionsForTurn ? { ollamaOptions: ollamaOptionsForTurn } : {}),
            ...(localKey
              ? {
                  localProviderConfig: {
                    provider: localKey.provider,
                    label: localKey.label,
                    apiKey: localKey.apiKey,
                    tierDeclared: localKey.tierDeclared,
                    baseUrl: localKey.baseUrl,
                    authHeader: localKey.authHeader,
                    chatPath: localKey.chatPath,
                    customModels: localKey.customModels,
                    ...(localKey.extraHeaders ? { extraHeaders: localKey.extraHeaders } : {}),
                    supportsTools: localKey.supportsTools,
                    supportsVision: localKey.supportsVision,
                    ...(localKey.ollamaOptions ? { ollamaOptions: localKey.ollamaOptions } : {}),
                  },
                }
              : {}),
          }),
        });

        resetIdleTimeout();

        if (!res.ok || !res.body) {
          const errText = await res.text();
          let msg = errText;
          let errCode = '';
          try {
            const parsedErr = JSON.parse(errText) as { error?: string; code?: string };
            msg = parsedErr.error || msg;
            errCode = parsedErr.code || '';
          } catch {
            // Keep raw text
          }
          // When CARMEN is hosted remotely and local providers are disabled on the server,
          // seamlessly fall back to Browser-Direct Ollama/LM Studio streaming from the user's machine.
          const isLocalDisabled =
            localKey &&
            (localKey.provider === 'ollama' || localKey.provider === 'lmstudio') &&
            (errCode === 'LOCAL_PROVIDER_DISABLED' ||
              /dinonaktifkan|disabled|enable_local_providers/i.test(msg));
          if (isLocalDisabled) {
            usedBrowserDirectFallback = true;
            const localBase =
              (localKey.baseUrl || '').trim() ||
              (localKey.provider === 'ollama' ? 'http://localhost:11434' : 'http://localhost:1234');
            setStreamWarning(
              locale === 'id'
                ? 'Mode Browser-Direct: streaming langsung dari Ollama/LM Studio lokal Anda (tanpa batas CARMEN; chat tanpa tool workspace server).'
                : 'Browser-Direct mode: streaming directly from your local Ollama/LM Studio (unrestricted local generation; plain chat without server workspace tools).'
            );
            setStreamingTaskState('executing');
            const priorMsgs = (data?.messages || []).map((m) => ({
              role: (m.role === 'assistant' ? 'assistant' : 'user') as 'assistant' | 'user',
              content: m.content,
            }));
            let directAcc = '';
            let directIn = 0;
            let directOut = 0;
            for await (const chunk of streamBrowserLocalChat({
              baseUrl: localBase,
              model: activeModel.id,
              messages: [
                ...priorMsgs,
                {
                  role: 'user',
                  content: promptText,
                  ...(img?.base64 ? { images: [img.base64] } : {}),
                },
              ],
              options: localKey.ollamaOptions,
              signal: abortController.signal,
            })) {
              resetIdleTimeout();
              if (chunk.thinking) {
                setStreamingTaskState('planning');
              }
              if (chunk.text) {
                setStreamingTaskState('executing');
                directAcc += chunk.text;
                setStreamingText(directAcc);
              }
              if (chunk.tokensIn || chunk.tokensOut) {
                directIn = chunk.tokensIn || directIn;
                directOut = chunk.tokensOut || directOut;
                setStreamingUsage({ tokensIn: directIn, tokensOut: directOut, estimatedCostUsd: 0 });
              }
            }
            if (isMountedRef.current && directAcc.trim()) {
              setData((prev) =>
                prev
                  ? {
                      ...prev,
                      messages: [
                        ...prev.messages,
                        {
                          id: `local_${Date.now()}`,
                          projectId,
                          role: 'assistant',
                          content: directAcc,
                          mode,
                          toolEvents: [],
                          provider: localKey.provider,
                          model: activeModel.id,
                          tokensIn: directIn || null,
                          tokensOut: directOut || null,
                          estimatedCostUsd: 0,
                          createdAt: new Date().toISOString(),
                        },
                      ],
                    }
                  : prev
              );
            }
            return;
          }
          if (res.status === 401) {
            notifyUnauthorized(msg || t.sessionMissing);
          }
          setStreamError(msg || (locale === 'id' ? 'Permintaan AI gagal.' : 'AI request failed.'));
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = '';
        let dataLines: string[] = [];
        let streamDone = false;

        const dispatchSsePayload = (eventName: string, payloadStr: string) => {
          if (!payloadStr) return;
          try {
            const payload = JSON.parse(payloadStr);
            if (eventName === 'thinking_delta' && payload.text) {
              setStreamingTaskState('planning');
            } else if (eventName === 'text_delta' && payload.text) {
              setStreamingText((prev) => prev + payload.text);
            } else if (eventName === 'text_reset') {
              setStreamingText(typeof payload.text === 'string' ? payload.text : '');
            } else if (eventName === 'plan' && payload.steps) {
              setStreamingPlan(payload as AgentPlanSummary);
            } else if (eventName === 'usage') {
              setStreamingUsage({
                tokensIn: Number(payload.tokensIn) || 0,
                tokensOut: Number(payload.tokensOut) || 0,
                estimatedCostUsd:
                  typeof payload.estimatedCostUsd === 'number' ? payload.estimatedCostUsd : undefined,
              });
            } else if (eventName === 'fallback' && payload.toModel) {
              setStreamingText('');
              setFallbackNotice(payload as FallbackEvent);
            } else if (eventName === 'tool_event') {
              const act = payload as ToolActionEvent;
              setStreamingActions((prev) => {
                const idx = prev.findIndex((x) => x.id === act.id);
                if (idx >= 0) {
                  const next = [...prev];
                  next[idx] = act;
                  return next;
                }
                return [...prev, act];
              });
              if (
                (act.tool === 'write_file' ||
                  act.tool === 'edit_file' ||
                  act.tool === 'delete_file' ||
                  act.tool === 'rollback_checkpoint') &&
                act.status === 'success'
              ) {
                pendingFilesMutated = true;
                scheduleFilesSync();
                schedulePreviewReload();
              }
            } else if (eventName === 'skill_discovery') {
              if (payload.disabled || payload.selectedCount === 0) {
                setBuiltinOnlyTurnNotice(true);
              }
            } else if (eventName === 'skill_selected' && payload.skillName) {
              const nextItem: SkillTurnTraceItem = {
                skillName: String(payload.skillName),
                reason: String(payload.reason || ''),
                confidence: typeof payload.confidence === 'number' ? payload.confidence : undefined,
                explicit: Boolean(payload.explicit),
                status: 'running',
              };
              setStreamingSkillTrace((prev) => {
                const exists = prev.some((x) => x.skillName === nextItem.skillName);
                return exists
                  ? prev.map((x) => (x.skillName === nextItem.skillName ? nextItem : x))
                  : [...prev, nextItem];
              });
            } else if (eventName === 'skill_permission_required' && payload.skillName) {
              const deniedItem: SkillTurnTraceItem = {
                skillName: String(payload.skillName),
                reason: String(payload.reason || ''),
                status: 'denied',
                missingPermissions: Array.isArray(payload.missingPermissions)
                  ? (payload.missingPermissions as SkillPermission[])
                  : [],
              };
              setStreamingSkillTrace((prev) => {
                const exists = prev.some((x) => x.skillName === deniedItem.skillName);
                return exists
                  ? prev.map((x) => (x.skillName === deniedItem.skillName ? deniedItem : x))
                  : [...prev, deniedItem];
              });
              setLastTurnSkillTrace((prev) => {
                const exists = prev.some((x) => x.skillName === deniedItem.skillName);
                return exists
                  ? prev.map((x) => (x.skillName === deniedItem.skillName ? deniedItem : x))
                  : [...prev, deniedItem];
              });
            } else if (eventName === 'skill_execution' && payload.skillName) {
              const status: SkillTurnTraceItem['status'] =
                payload.status === 'success'
                  ? 'success'
                  : payload.status === 'denied'
                    ? 'denied'
                    : payload.status === 'fallback' || payload.fallbackUsed
                      ? 'fallback'
                      : 'running';
              const execItem: SkillTurnTraceItem = {
                skillName: String(payload.skillName),
                reason: String(payload.reason || ''),
                status,
                fallbackUsed: Boolean(payload.fallbackUsed),
              };
              setStreamingSkillTrace((prev) => {
                const exists = prev.some((x) => x.skillName === execItem.skillName);
                return exists
                  ? prev.map((x) => (x.skillName === execItem.skillName ? { ...x, ...execItem } : x))
                  : [...prev, execItem];
              });
              setLastTurnSkillTrace((prev) => {
                const exists = prev.some((x) => x.skillName === execItem.skillName);
                return exists
                  ? prev.map((x) => (x.skillName === execItem.skillName ? { ...x, ...execItem } : x))
                  : [...prev, execItem];
              });
            } else if (eventName === 'task_state' && payload.state) {
              setStreamingTaskState(payload.state as AgentTaskState);
              if (typeof payload.detail === 'string' && payload.detail.trim()) {
                setStreamingStageTarget(payload.detail.trim());
              }
            } else if (eventName === 'verification_gate' && payload.status) {
              setLastVerificationGate({
                status: payload.status as VerificationGateSummary['status'],
                passedChecks: Array.isArray(payload.passedChecks) ? payload.passedChecks.map(String) : [],
                failedChecks: Array.isArray(payload.failedChecks) ? payload.failedChecks.map(String) : [],
                stages:
                  payload.stages && typeof payload.stages === 'object'
                    ? {
                        codeWritten: Boolean(payload.stages.codeWritten),
                        compiled: Boolean(payload.stages.compiled),
                        testsPassed: Boolean(payload.stages.testsPassed),
                        previewRunning: Boolean(payload.stages.previewRunning),
                        runtimeVerified: Boolean(payload.stages.runtimeVerified),
                        deployed: Boolean(payload.stages.deployed),
                      }
                    : undefined,
              });
            } else if (eventName === 'status') {
              if (payload.warning) {
                setStreamWarning(payload.warning);
              }
              if (typeof payload.stage === 'string' && payload.stage) {
                const stageMap: Record<string, AgentTaskState> = {
                  thinking: 'planning',
                  inspecting: 'planning',
                  planning: 'planning',
                  coding: 'executing',
                  executing: 'executing',
                  verifying: 'verifying',
                  repairing: 'repairing',
                  completed: 'completed',
                  failed: 'failed',
                  cancelled: 'cancelled',
                };
                const mappedStage = stageMap[payload.stage.toLowerCase()];
                if (mappedStage) {
                  setStreamingTaskState(mappedStage);
                }
              }
              if (typeof payload.target === 'string' && payload.target.trim()) {
                setStreamingStageTarget(payload.target.trim());
              }
            } else if (eventName === 'permission_request' && payload.approvalId) {
              const reqEv = payload as PermissionRequestEvent;
              setPendingApprovals((prev) => {
                if (prev.some((p) => p.approvalId === reqEv.approvalId)) return prev;
                const next = [...prev, reqEv];
                pendingApprovalCountRef.current = next.length;
                return next;
              });
              pendingApprovalCountRef.current = Math.max(1, pendingApprovalCountRef.current);
              if (idleTimeoutId !== null) {
                window.clearTimeout(idleTimeoutId);
                idleTimeoutId = null;
              }
            } else if (eventName === 'permission_resolved' && payload.approvalId) {
              const resolvedId = String(payload.approvalId);
              setPendingApprovals((prev) => {
                const next = prev.filter((p) => p.approvalId !== resolvedId);
                pendingApprovalCountRef.current = next.length;
                return next;
              });
              setResolvingApprovalIds((prev) => {
                if (!(resolvedId in prev)) return prev;
                const next = { ...prev };
                delete next[resolvedId];
                return next;
              });
              resetIdleTimeout();
            } else if (eventName === 'error' && payload.message) {
              setStreamError(payload.message);
            } else if (eventName === 'done') {
              if (payload.filesMutated) {
                pendingFilesMutated = true;
              }
            }
          } catch {
            // Ignore incomplete SSE chunks
          }
        };

        try {
          while (true) {
            const { value, done } = await reader.read();
            let lines: string[];
            if (done) {
              streamDone = true;
              buffer += decoder.decode();
              if (!buffer.trim()) break;
              lines = buffer.split('\n');
              buffer = '';
            } else {
              resetIdleTimeout();
              buffer += decoder.decode(value, { stream: true });
              lines = buffer.split('\n');
              buffer = lines.pop() ?? '';
            }

            for (const rawLine of lines) {
              const line = rawLine.trimEnd();
              if (line === '') {
                if (dataLines.length > 0) {
                  dispatchSsePayload(currentEvent, dataLines.join('\n'));
                  dataLines = [];
                }
                currentEvent = '';
              } else if (line.startsWith('event:')) {
                currentEvent = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
            if (done) {
              if (dataLines.length > 0) {
                dispatchSsePayload(currentEvent, dataLines.join('\n'));
                dataLines = [];
              }
              break;
            }
          }
        } finally {
          if (!streamDone) {
            await reader.cancel().catch(() => {});
          }
          reader.releaseLock();
        }
      } catch (err) {
        if (!isMountedRef.current || activeStreamIdRef.current !== myStreamId) return;
        if (timedOut) {
          setStreamError(
            locale === 'id'
              ? 'Tidak ada respons dari model AI selama 120 detik. Coba lagi atau ganti model.'
              : 'No response from AI model for 120 seconds. Try again or switch models.'
          );
        } else if (userStoppedRef.current || (err instanceof DOMException && err.name === 'AbortError')) {
          // User explicitly clicked Stop
        } else {
          setStreamError(
            err instanceof Error
              ? err.message
              : locale === 'id'
                ? 'Koneksi terputus saat streaming.'
                : 'Connection dropped while streaming.'
          );
        }
      } finally {
        if (idleTimeoutId !== null) window.clearTimeout(idleTimeoutId);
        if (chatAbortRef.current === abortController) {
          chatAbortRef.current = null;
        }
        if (isMountedRef.current && activeStreamIdRef.current === myStreamId) {
          clearDebounceTimers();
          if (!usedBrowserDirectFallback) {
            await loadWorkspace();
          }
          if (isMountedRef.current && activeStreamIdRef.current === myStreamId) {
            if (pendingFilesMutated) {
              void handleRefreshPreview();
            }
            setStreaming(false);
            setStreamingText('');
            setStreamingActions([]);
            setStreamingPlan(null);
            setStreamingUsage(null);
            setStreamingTaskState('idle');
            setStreamingStageTarget(null);
            pendingApprovalCountRef.current = 0;
            setPendingApprovals([]);
            setResolvingApprovalIds({});
          }
        }
      }
    },
    [
      models,
      selectedModelKey,
      projectId,
      mode,
      skillModeOption,
      locale,
      t.sessionMissing,
      data?.messages,
      setData,
      isMountedRef,
      previewTokenIssuedAtRef,
      clearDebounceTimers,
      handleRefreshPreview,
      loadWorkspace,
    ]
  );

  const handleRespondApproval = useCallback(
    (approvalId: string, decision: 'allow' | 'deny') => {
      setResolvingApprovalIds((prev) => ({ ...prev, [approvalId]: true }));
      void api
        .respondChatApproval(projectId, approvalId, decision)
        .then(() => {
          if (!isMountedRef.current) return;
          setPendingApprovals((prev) => {
            const next = prev.filter((p) => p.approvalId !== approvalId);
            pendingApprovalCountRef.current = next.length;
            return next;
          });
        })
        .catch((err) => {
          if (!isMountedRef.current) return;
          setStreamError(
            err instanceof Error
              ? err.message
              : locale === 'id'
                ? 'Gagal mengirim keputusan izin.'
                : 'Failed to submit permission decision.'
          );
        })
        .finally(() => {
          if (!isMountedRef.current) return;
          setResolvingApprovalIds((prev) => {
            if (!(approvalId in prev)) return prev;
            const next = { ...prev };
            delete next[approvalId];
            return next;
          });
        });
    },
    [projectId, isMountedRef, locale]
  );

  const handleStopStream = useCallback(() => {
    userStoppedRef.current = true;
    const hadActiveClientStream = Boolean(chatAbortRef.current);
    pendingApprovalCountRef.current = 0;
    setPendingApprovals([]);
    setResolvingApprovalIds({});
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    void api
      .stopChat(projectId)
      .catch(() => {})
      .finally(() => {
        if (!isMountedRef.current) return;
        if (!hadActiveClientStream) {
          void loadWorkspace();
          setStreaming(false);
        }
      });
  }, [projectId, isMountedRef, loadWorkspace]);

  // Recover pending permission approvals after reload/reconnect while an agent turn is still running
  useEffect(() => {
    if (streaming || !data?.agentActive) return;
    let cancelled = false;
    const syncApprovals = () => {
      void api
        .getPendingChatApprovals(projectId)
        .then((res) => {
          if (cancelled || !isMountedRef.current) return;
          const items = Array.isArray(res.approvals) ? res.approvals : [];
          pendingApprovalCountRef.current = items.length;
          setPendingApprovals(items);
        })
        .catch(() => {});
    };
    syncApprovals();
    const timer = window.setInterval(syncApprovals, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [data?.agentActive, streaming, projectId, isMountedRef]);

  // Auto-run prompt if navigated directly from Home prompt box
  useEffect(() => {
    if (!loading && data && initialPromptToRun && !autoRanRef.current) {
      autoRanRef.current = true;
      onConsumedInitialPrompt?.();
      void handleSendPrompt(initialPromptToRun.prompt, {
        base64: initialPromptToRun.imageBase64,
        mimeType: initialPromptToRun.imageMimeType,
      });
    }
  }, [loading, data, initialPromptToRun, onConsumedInitialPrompt, handleSendPrompt]);

  return {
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
    pendingApprovals: streaming || data?.agentActive ? pendingApprovals : [],
    resolvingApprovalIds,
    handleRespondApproval,
    handleSendPrompt,
    handleStopStream,
  };
}
