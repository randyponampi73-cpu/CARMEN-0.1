import {
  AlertCircle,
  Brain,
  CheckCircle2,
  Cpu,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Square,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '../../lib/api';
import type { Locale } from '../../types';
import { ModalShell } from '../ConfirmDialog';

interface WorkflowModalProps {
  projectId: string;
  locale: Locale;
  selectedModelKey: string;
  onWorkspaceChanged: () => Promise<void>;
  onClose: () => void;
}

interface WorkflowTaskView {
  id: string;
  title: string;
  assignedRole: string;
  stage: string;
  status: string;
  ownedFiles?: string[];
  resultSummary?: string | null;
  errorMessage?: string | null;
}

interface WorkflowView {
  id: string;
  objective: string;
  stage: string;
  status: string;
  lastError?: string | null;
  checkpointVersionId?: string | null;
  tasks: WorkflowTaskView[];
  progress?: {
    total: number;
    completed: number;
    failed: number;
    running: number;
    pending: number;
    completionRate: number;
  };
  metrics?: {
    buildSuccessRate?: number;
    testSuccessRate?: number;
    durationMs?: number;
  };
  architecture?: {
    stack?: string;
    modules?: Array<{ name?: string; layer?: string }>;
  };
  stateMachine?: {
    currentState?: string;
    status?: string;
    recoveryCycles?: number;
    stateRecords?: Record<
      string,
      {
        state?: string;
        status?: string;
        assignedRole?: string;
        evidence?: { verifiedByTool?: boolean; toolName?: string };
      }
    >;
  };
}

interface IndexedFileView {
  path: string;
  language?: string;
  symbols?: Array<{ name: string; kind: string }>;
  apiRoutes?: Array<{ method: string; path: string }>;
  sqlTables?: Array<{ name: string }>;
}

interface MemoryView {
  codeIndex?: {
    fileCount?: number;
    indexedAt?: string;
    files?: Record<string, IndexedFileView>;
  };
  decisions?: Array<{ title?: string; rationale?: string }>;
  errorFixes?: Array<{ fingerprint?: string; fixSummary?: string }>;
}

export function WorkflowModal({
  projectId,
  locale,
  selectedModelKey,
  onWorkspaceChanged,
  onClose,
}: WorkflowModalProps) {
  const isId = locale === 'id';
  const titleId = useId();
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const [tab, setTab] = useState<'workflows' | 'memory'>('workflows');
  const [workflows, setWorkflows] = useState<WorkflowView[]>([]);
  const [memory, setMemory] = useState<MemoryView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [promptInput, setPromptInput] = useState('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const loadData = useCallback(
    async (refreshAst = false) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const [wfRes, memRes] = await Promise.all([
          api.listWorkflows(projectId),
          api.getEngineeringMemory(projectId, refreshAst),
        ]);
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setWorkflows((wfRes.workflows as unknown as WorkflowView[]) || []);
        setMemory((memRes.memory as unknown as MemoryView) || null);
      } catch (err) {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setError(err instanceof Error ? err.message : 'Gagal memuat data workflow.');
      } finally {
        if (mountedRef.current && loadSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [projectId]
  );

  useEffect(() => {
    queueMicrotask(() => {
      if (mountedRef.current) {
        void loadData(false);
      }
    });
  }, [loadData]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (promptInput.trim().length < 6 || busy) return;
    setBusy('create');
    setError(null);
    setNotice(null);
    try {
      await api.createWorkflow(projectId, promptInput.trim());
      if (!mountedRef.current) return;
      setPromptInput('');
      setNotice(isId ? 'Workflow engineering baru dibuat dengan checkpoint otomatis.' : 'New engineering workflow created with checkpoint.');
      await loadData(false);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Gagal membuat workflow.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleExecute(wfId: string) {
    if (busy) return;
    setBusy(`exec:${wfId}`);
    setError(null);
    setNotice(null);
    const sepIdx = selectedModelKey.indexOf('::');
    const providerKeyId = sepIdx > 0 ? selectedModelKey.slice(0, sepIdx) : undefined;
    const modelId = sepIdx > 0 ? selectedModelKey.slice(sepIdx + 2) : undefined;
    const isServerProviderKey = Boolean(
      providerKeyId && providerKeyId !== 'local_device' && !providerKeyId.startsWith('key_local_')
    );
    try {
      await api.executeWorkflow(projectId, wfId, {
        providerKeyId: isServerProviderKey ? providerKeyId : undefined,
        modelId: isServerProviderKey ? modelId : undefined,
        maxTasksPerRun: 3,
      });
      if (!mountedRef.current) return;
      setNotice(isId ? 'Batch eksekusi workflow selesai dijalankan.' : 'Workflow execution batch finished.');
      await onWorkspaceChanged();
      if (!mountedRef.current) return;
      await loadData(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Eksekusi workflow gagal.');
      await loadData(false);
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleResume(wfId: string) {
    if (busy) return;
    setBusy(`resume:${wfId}`);
    setError(null);
    try {
      await api.resumeWorkflow(projectId, wfId);
      if (!mountedRef.current) return;
      await loadData(false);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Gagal melanjutkan workflow.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleCancel(wfId: string) {
    if (busy) return;
    setBusy(`cancel:${wfId}`);
    setError(null);
    try {
      await api.cancelWorkflow(projectId, wfId, 'Dibatalkan oleh pengguna melalui panel Workflow.');
      if (!mountedRef.current) return;
      await loadData(false);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Gagal membatalkan workflow.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleRollback(wfId: string) {
    if (busy) return;
    setBusy(`rollback:${wfId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await api.rollbackWorkflow(projectId, wfId);
      if (!mountedRef.current) return;
      setNotice(
        isId
          ? `Rollback selesai (${res.restoredFiles} file dipulihkan ke checkpoint workflow).`
          : `Rollback completed (${res.restoredFiles} files restored to workflow checkpoint).`
      );
      await onWorkspaceChanged();
      if (!mountedRef.current) return;
      await loadData(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Rollback workflow gagal.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  const indexedFilesList: IndexedFileView[] = memory?.codeIndex?.files
    ? Object.values(memory.codeIndex.files)
    : [];
  const totalSymbols = indexedFilesList.reduce(
    (acc, f) => acc + (Array.isArray(f.symbols) ? f.symbols.length : 0),
    0
  );
  const detectedApiRoutes = indexedFilesList.flatMap((f) =>
    (f.apiRoutes || []).map((r) => ({ ...r, file: f.path }))
  );
  const detectedDbTables = indexedFilesList.flatMap((f) =>
    (f.sqlTables || []).map((t) => ({ name: t.name, file: f.path }))
  );

  return (
    <ModalShell
      open
      busy={Boolean(busy)}
      onClose={onClose}
      ariaLabelledBy={titleId}
      maxWidthClass="max-w-3xl"
      className="p-5 max-h-[88vh] overflow-y-auto"
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h2 id={titleId} className="text-[15px] font-semibold text-[var(--text)]">
            Engineering Workflows &amp; AST Code Memory
          </h2>
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={onClose}
            aria-label={isId ? 'Tutup' : 'Close'}
            className="h-7 w-7 rounded-[6px] border border-[var(--border-strong)] text-[var(--text-muted)] hover:text-[var(--text)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.7} aria-hidden="true" />
          </button>
        </div>
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] pb-2.5">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setTab('workflows')}
              className={`h-8 px-3 rounded-[6px] text-[12px] font-medium flex items-center gap-1.5 cursor-pointer ${
                tab === 'workflows'
                  ? 'bg-[var(--surface-2)] text-[var(--text)] border border-[var(--border-strong)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text)]'
              }`}
            >
              <Cpu className="w-3.5 h-3.5" />
              <span>Workflows ({workflows.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('memory')}
              className={`h-8 px-3 rounded-[6px] text-[12px] font-medium flex items-center gap-1.5 cursor-pointer ${
                tab === 'memory'
                  ? 'bg-[var(--surface-2)] text-[var(--text)] border border-[var(--border-strong)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text)]'
              }`}
            >
              <Brain className="w-3.5 h-3.5" />
              <span>AST Memory ({memory?.codeIndex?.fileCount ?? 0} files)</span>
            </button>
          </div>
          <button
            type="button"
            disabled={loading || Boolean(busy)}
            onClick={() => void loadData(tab === 'memory')}
            className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] text-[12px] text-[var(--text)] flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{tab === 'memory' ? (isId ? 'Re-index AST' : 'Re-index AST') : isId ? 'Segarkan' : 'Refresh'}</span>
          </button>
        </div>

        {error && (
          <div role="alert" className="rounded-[6px] border border-[var(--error)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--error-text)] flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div className="rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--success-text)] flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{notice}</span>
          </div>
        )}

        {tab === 'workflows' ? (
          <div className="space-y-3">
            <form onSubmit={handleCreate} className="flex gap-2">
              <input
                type="text"
                value={promptInput}
                onChange={(e) => setPromptInput(e.target.value)}
                placeholder={
                  isId
                    ? 'Jelaskan target fitur multi-tahap (mis. Tambah modul Auth RBAC + CRUD produk + test)...'
                    : 'Describe multi-stage engineering objective...'
                }
                className="flex-1 h-8 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[13px] text-[var(--text)]"
              />
              <button
                type="submit"
                disabled={promptInput.trim().length < 6 || Boolean(busy)}
                className="h-8 px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                {busy === 'create' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                <span>{isId ? 'Buat Plan' : 'Create Plan'}</span>
              </button>
            </form>

            {workflows.length === 0 ? (
              <div className="py-8 text-center text-[13px] text-[var(--text-muted)]">
                {isId ? 'Belum ada engineering workflow pada proyek ini.' : 'No engineering workflows yet.'}
              </div>
            ) : (
              <div className="space-y-3 max-h-[380px] overflow-y-auto pr-1">
                {workflows.map((wf) => (
                  <div key={wf.id} className="rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-3 space-y-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[13px] font-semibold text-[var(--text)]">{wf.objective}</div>
                        <div className="text-[11px] font-mono text-[var(--text-muted)] mt-0.5">
                          {wf.stage} · status: {wf.status} · {wf.progress?.completed ?? 0}/{wf.progress?.total ?? wf.tasks.length} tasks
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {(wf.status === 'planned' || wf.status === 'paused' || wf.status === 'failed') && (
                          <button
                            type="button"
                            disabled={Boolean(busy)}
                            onClick={() => void handleExecute(wf.id)}
                            className="h-7 px-2.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
                          >
                            {busy === `exec:${wf.id}` ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                            <span>{isId ? 'Jalankan' : 'Execute'}</span>
                          </button>
                        )}
                        {(wf.status === 'paused' || wf.status === 'failed') && (
                          <button
                            type="button"
                            disabled={Boolean(busy)}
                            onClick={() => void handleResume(wf.id)}
                            className="h-7 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[11px] text-[var(--text)] cursor-pointer disabled:opacity-50"
                          >
                            Resume
                          </button>
                        )}
                        {wf.status !== 'completed' && wf.status !== 'cancelled' && wf.status !== 'rolled_back' && (
                          <button
                            type="button"
                            disabled={Boolean(busy)}
                            onClick={() => void handleCancel(wf.id)}
                            className="h-7 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[11px] text-[var(--error-text)] flex items-center gap-1 cursor-pointer disabled:opacity-50"
                          >
                            <Square className="w-3 h-3" />
                            <span>Cancel</span>
                          </button>
                        )}
                        {wf.checkpointVersionId && (
                          <button
                            type="button"
                            disabled={Boolean(busy)}
                            onClick={() => void handleRollback(wf.id)}
                            className="h-7 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[11px] text-[var(--text)] flex items-center gap-1 cursor-pointer disabled:opacity-50"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Rollback</span>
                          </button>
                        )}
                      </div>
                    </div>
                    {wf.lastError && (
                      <div className="text-[11px] font-mono text-[var(--error-text)] bg-[var(--bg)] rounded p-2">
                        {wf.lastError}
                      </div>
                    )}
                    {(wf.metrics || wf.stateMachine || wf.architecture) && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
                        {wf.stateMachine?.currentState && (
                          <span className="px-1.5 py-0.5 rounded border border-[var(--border-strong)] bg-[var(--bg)] text-[var(--text)]">
                            SM: {wf.stateMachine.currentState}
                          </span>
                        )}
                        {wf.stateMachine?.stateRecords && (() => {
                          const records = Object.values(wf.stateMachine.stateRecords);
                          const attestedCount = records.filter((r) => r.evidence?.verifiedByTool).length;
                          return attestedCount > 0 ? (
                            <span className="px-1.5 py-0.5 rounded border border-[var(--success)] bg-[var(--bg)] text-[var(--success-text)]">
                              {attestedCount} verified tool gate{attestedCount > 1 ? 's' : ''}
                            </span>
                          ) : null;
                        })()}
                        {typeof wf.metrics?.buildSuccessRate === 'number' && (
                          <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)] text-[var(--text-muted)]">
                            build: {Math.round(wf.metrics.buildSuccessRate * 100)}%
                          </span>
                        )}
                        {typeof wf.metrics?.testSuccessRate === 'number' && (
                          <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)] text-[var(--text-muted)]">
                            test: {Math.round(wf.metrics.testSuccessRate * 100)}%
                          </span>
                        )}
                        {typeof wf.metrics?.durationMs === 'number' && wf.metrics.durationMs > 0 && (
                          <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)] text-[var(--text-muted)]">
                            {(wf.metrics.durationMs / 1000).toFixed(1)}s
                          </span>
                        )}
                        {wf.architecture?.modules && wf.architecture.modules.length > 0 && (
                          <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)] text-[var(--text-muted)]">
                            {wf.architecture.modules.length} modules
                          </span>
                        )}
                      </div>
                    )}
                    <div className="space-y-1">
                      {wf.tasks.map((task) => (
                        <div
                          key={task.id}
                          className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 flex items-center justify-between gap-2 text-[12px]"
                        >
                          <div className="min-w-0">
                            <span className="font-medium text-[var(--text)]">{task.title}</span>
                            <span className="ml-2 text-[11px] font-mono text-[var(--text-muted)]">[{task.assignedRole}]</span>
                          </div>
                          <span className="px-1.5 py-0.5 rounded bg-[var(--surface-2)] font-mono text-[10px] text-[var(--text-muted)] shrink-0">
                            {task.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3 max-h-[420px] overflow-y-auto">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] p-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">Indexed Files</div>
                <div className="text-[16px] font-semibold font-mono text-[var(--text)]">{memory?.codeIndex?.fileCount ?? 0}</div>
              </div>
              <div className="rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] p-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">AST Symbols</div>
                <div className="text-[16px] font-semibold font-mono text-[var(--text)]">{totalSymbols}</div>
              </div>
              <div className="rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] p-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">API Routes</div>
                <div className="text-[16px] font-semibold font-mono text-[var(--text)]">{detectedApiRoutes.length}</div>
              </div>
              <div className="rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] p-2.5">
                <div className="text-[11px] text-[var(--text-muted)]">DB Tables</div>
                <div className="text-[16px] font-semibold font-mono text-[var(--text)]">{detectedDbTables.length}</div>
              </div>
            </div>

            {detectedApiRoutes.length > 0 && (
              <div className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] p-2.5 space-y-1">
                <div className="text-[11px] font-semibold uppercase text-[var(--text-muted)]">Detected API Routes</div>
                {detectedApiRoutes.slice(0, 15).map((r, i) => (
                  <div key={`${r.method}:${r.path}:${i}`} className="text-[12px] font-mono text-[var(--text)]">
                    <span className="text-[var(--accent-text)]">{r.method}</span> {r.path}{' '}
                    <span className="text-[var(--text-muted)]">({r.file})</span>
                  </div>
                ))}
              </div>
            )}

            {detectedDbTables.length > 0 && (
              <div className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] p-2.5 space-y-1">
                <div className="text-[11px] font-semibold uppercase text-[var(--text-muted)]">Detected Database Tables</div>
                <div className="flex flex-wrap gap-1.5">
                  {detectedDbTables.map((tbl, i) => (
                    <span key={`${tbl.name}:${i}`} className="px-2 py-0.5 rounded bg-[var(--surface-2)] font-mono text-[11px] text-[var(--text)]">
                      {tbl.name}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {indexedFilesList.length > 0 && (
              <div className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] p-2.5 space-y-1">
                <div className="text-[11px] font-semibold uppercase text-[var(--text-muted)]">Indexed Files &amp; Symbols</div>
                {indexedFilesList.slice(0, 25).map((f) => (
                  <div key={f.path} className="text-[12px] font-mono flex items-center justify-between gap-2 text-[var(--text)]">
                    <span className="truncate">{f.path}</span>
                    <span className="text-[11px] text-[var(--text-muted)] shrink-0">
                      {f.symbols?.length ?? 0} symbols
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </ModalShell>
  );
}
