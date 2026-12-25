import { AlertCircle, Loader2, Play, Plus, RotateCw, Server, Square, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { COPY } from '../../i18n';
import type {
  BackendRuntimeStatus,
  Locale,
  RuntimeOverviewSummary,
  SandboxIsolationStatus,
  TerminalLogEntry,
} from '../../types';

interface TerminalPaneProps {
  locale: Locale;
  logs: TerminalLogEntry[];
  sandboxStatus?: SandboxIsolationStatus | null;
  runtimeOverview?: RuntimeOverviewSummary | null;
  backendStatus?: BackendRuntimeStatus | null;
  hasCustomBackend?: boolean;
  missingPackages?: string[];
  onRunCommand: (cmd: string) => Promise<{ ok?: boolean; exitCode?: number; timedOut?: boolean; killed?: boolean } | void>;
  onStopProcess?: () => Promise<void>;
  onResetTerminal?: () => Promise<void>;
  sharedRunning?: boolean;
  freeSandboxActive?: boolean;
  onStartBackend?: () => Promise<void>;
  onRestartBackend?: () => Promise<void>;
  onStopBackend?: () => Promise<void>;
}

interface TerminalSessionState {
  id: string;
  label: string;
  procFilter: 'all' | 'dev' | 'install' | 'build';
  clearedCount: number;
  cmdHistory: string[];
  lastExitCode: number | null;
  lastStatus: 'ok' | 'timeout' | 'stopped' | 'error' | null;
}

const QUICK_COMMANDS = ['ls', 'db:sync', 'node -v', 'npm --version', 'npm run build', 'npm test'];

export function TerminalPane({
  locale,
  logs,
  sandboxStatus,
  runtimeOverview,
  backendStatus,
  hasCustomBackend = false,
  missingPackages = [],
  onRunCommand,
  onStopProcess,
  onResetTerminal,
  sharedRunning = false,
  freeSandboxActive = false,
  onStartBackend,
  onRestartBackend,
  onStopBackend,
}: TerminalPaneProps) {
  const t = COPY[locale];
  const isId = locale === 'id';
  const [sessions, setSessions] = useState<TerminalSessionState[]>([
    { id: 'shell-1', label: 'Shell 1', procFilter: 'all', clearedCount: 0, cmdHistory: [], lastExitCode: null, lastStatus: null },
  ]);
  const [activeSessionId, setActiveSessionId] = useState('shell-1');
  const sessionSeqRef = useRef(1);
  const [cmd, setCmd] = useState('');
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [running, setRunning] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [backendBusy, setBackendBusy] = useState<'start' | 'restart' | 'stop' | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const logsEndRef = useRef<HTMLDivElement>(null);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? sessions[0];
  const procFilter = activeSession.procFilter;
  const cmdHistory = activeSession.cmdHistory;
  const lastExitCode = activeSession.lastExitCode;
  const lastStatus = activeSession.lastStatus;
  const effectiveClearedCount = activeSession.clearedCount > logs.length ? 0 : activeSession.clearedCount;
  const slicedLogs = effectiveClearedCount > 0 ? logs.slice(effectiveClearedCount) : logs;
  const visible = procFilter === 'all' ? slicedLogs : slicedLogs.filter((l) => l.process === procFilter);

  function updateActiveSession(updater: (session: TerminalSessionState) => TerminalSessionState) {
    setSessions((prev) => prev.map((s) => (s.id === activeSession.id ? updater(s) : s)));
  }

  function handleAddSession() {
    if (sessions.length >= 4) return;
    const nextNum = ++sessionSeqRef.current;
    const nextId = `shell-${nextNum}`;
    setSessions((prev) => [
      ...prev,
      {
        id: nextId,
        label: `Shell ${nextNum}`,
        procFilter: 'all',
        clearedCount: logs.length,
        cmdHistory: [],
        lastExitCode: null,
        lastStatus: null,
      },
    ]);
    setActiveSessionId(nextId);
    setHistoryIdx(-1);
  }

  function handleCloseSession(id: string) {
    if (sessions.length <= 1) return;
    const remaining = sessions.filter((s) => s.id !== id);
    setSessions(remaining);
    if (activeSessionId === id) {
      setActiveSessionId(remaining[remaining.length - 1].id);
      setHistoryIdx(-1);
    }
  }

  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [visible.length]);

  async function execute(commandText: string, clearInput = false) {
    const clean = commandText.trim();
    if (!clean || running) return;
    setErrorMsg(null);
    setRunning(true);
    updateActiveSession((s) => ({
      ...s,
      cmdHistory: s.cmdHistory[0] === clean ? s.cmdHistory : [clean, ...s.cmdHistory].slice(0, 40),
    }));
    setHistoryIdx(-1);
    try {
      const res = await onRunCommand(clean);
      if (res && (typeof res.exitCode === 'number' || typeof res.ok === 'boolean')) {
        const exitCode = typeof res.exitCode === 'number' ? res.exitCode : res.ok ? 0 : 1;
        const status: TerminalSessionState['lastStatus'] = res.timedOut
          ? 'timeout'
          : res.killed
            ? 'stopped'
            : exitCode === 0 && res.ok !== false
              ? 'ok'
              : 'error';
        updateActiveSession((s) => ({ ...s, lastExitCode: exitCode, lastStatus: status }));
      }
      if (clearInput) {
        setCmd('');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t.terminalCmdFail);
    } finally {
      setRunning(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    await execute(cmd, true);
  }

  async function handleStop() {
    if (!onStopProcess) return;
    setErrorMsg(null);
    try {
      await onStopProcess();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t.terminalStopFail);
    }
  }

  async function handleResetTerminal() {
    if (!onResetTerminal || resetting) return;
    setErrorMsg(null);
    setResetting(true);
    try {
      await onResetTerminal();
      updateActiveSession((s) => ({ ...s, lastExitCode: null, lastStatus: null }));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t.terminalResetFail);
    } finally {
      setResetting(false);
    }
  }

  async function handleBackendAction(action: 'start' | 'restart' | 'stop') {
    const handler =
      action === 'start' ? onStartBackend : action === 'restart' ? onRestartBackend : onStopBackend;
    if (!handler || backendBusy) return;
    setErrorMsg(null);
    setBackendBusy(action);
    try {
      await handler();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : isId ? 'Aksi server backend gagal.' : 'Backend server action failed.');
    } finally {
      setBackendBusy(null);
    }
  }

  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (running || cmdHistory.length === 0) return;
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      const next = Math.min(cmdHistory.length - 1, historyIdx + 1);
      setHistoryIdx(next);
      setCmd(cmdHistory[next]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (historyIdx <= 0) {
        setHistoryIdx(-1);
        setCmd('');
      } else {
        const next = historyIdx - 1;
        setHistoryIdx(next);
        setCmd(cmdHistory[next]);
      }
    }
  }

  const sandboxLabel =
    sandboxStatus?.driver === 'docker'
      ? t.sandboxDocker
      : sandboxStatus?.driver === 'podman'
        ? t.sandboxPodman
        : sandboxStatus?.driver === 'linux-namespace'
          ? t.sandboxNamespace
          : t.sandboxRestrictedHost;

  const activeAdapterLabel = runtimeOverview?.activeAdapterId ?? null;
  const showBackendStrip = hasCustomBackend || Boolean(backendStatus && backendStatus.status !== 'stopped');

  return (
    <div className="h-full flex flex-col bg-[var(--bg)]">
      {/* Session tabs bar */}
      <div className="h-8 px-2 border-b border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-between gap-2 shrink-0 overflow-x-auto no-scrollbar">
        <div role="tablist" aria-label={isId ? 'Sesi terminal' : 'Terminal sessions'} className="flex items-center gap-1 shrink-0">
          {sessions.map((sess) => {
            const isActive = sess.id === activeSession.id;
            return (
              <div
                key={sess.id}
                className={`h-6 pl-2 pr-1 rounded-[5px] text-[11px] font-mono flex items-center gap-1 ${
                  isActive
                    ? 'bg-[var(--surface)] text-[var(--text)] border border-[var(--border-strong)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => {
                    setActiveSessionId(sess.id);
                    setHistoryIdx(-1);
                  }}
                  className="cursor-pointer pr-1"
                >
                  {sess.label}
                </button>
                {sessions.length > 1 && (
                  <button
                    type="button"
                    aria-label={isId ? `Tutup ${sess.label}` : `Close ${sess.label}`}
                    onClick={() => handleCloseSession(sess.id)}
                    className="h-4 w-4 rounded flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-2)] cursor-pointer"
                  >
                    <X className="w-2.5 h-2.5" strokeWidth={1.6} />
                  </button>
                )}
              </div>
            );
          })}
          {sessions.length < 4 && (
            <button
              type="button"
              onClick={handleAddSession}
              title={isId ? 'Sesi terminal baru' : 'New terminal session'}
              aria-label={isId ? 'Tambah sesi terminal' : 'Add terminal session'}
              className="h-6 w-6 rounded-[5px] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface)] flex items-center justify-center cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" strokeWidth={1.6} />
            </button>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {freeSandboxActive && (
            <span
              data-testid="terminal-shared-session-badge"
              className="px-1.5 py-0.5 rounded-[5px] border border-[var(--accent-border)] bg-[var(--accent-soft)] text-[11px] font-mono text-[var(--accent-text)]"
            >
              {t.terminalLiveBadge}
            </span>
          )}
          {activeAdapterLabel && (
            <span
              title={runtimeOverview?.capabilities?.displayName || activeAdapterLabel}
              className="px-1.5 py-0.5 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface)] text-[11px] font-mono text-[var(--text-muted)]"
            >
              {activeAdapterLabel}
            </span>
          )}
          {onResetTerminal && (
            <button
              type="button"
              data-testid="terminal-reset-btn"
              disabled={resetting}
              onClick={() => void handleResetTerminal()}
              title={t.terminalResetTitle}
              aria-label={t.terminalResetTitle}
              className="h-6 px-2 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--warning)] text-[11px] text-[var(--text-muted)] hover:text-[var(--warning-text)] flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <RotateCw className={`w-3 h-3 ${resetting ? 'animate-spin' : ''}`} strokeWidth={1.6} />
              <span className="hidden sm:inline">{t.terminalReset}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => updateActiveSession((s) => ({ ...s, clearedCount: logs.length }))}
            title={isId ? 'Bersihkan tampilan terminal' : 'Clear terminal display'}
            aria-label={isId ? 'Bersihkan tampilan terminal' : 'Clear terminal display'}
            className="h-6 px-2 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--text-muted)] text-[11px] text-[var(--text-muted)] hover:text-[var(--text)] flex items-center gap-1 cursor-pointer"
          >
            <Trash2 className="w-3 h-3" strokeWidth={1.6} />
            <span className="hidden sm:inline">{isId ? 'Bersihkan' : 'Clear'}</span>
          </button>
        </div>
      </div>

      <div className="h-9 px-3 border-b border-[var(--border)] bg-[var(--surface)] flex items-center justify-between gap-2 shrink-0 overflow-x-auto no-scrollbar">
        <div role="group" aria-label={t.terminalFilterAria} className="inline-flex items-center gap-1 shrink-0">
          {(['all', 'dev', 'install', 'build'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              aria-pressed={procFilter === tab}
              onClick={() => updateActiveSession((s) => ({ ...s, procFilter: tab }))}
              className={`h-7 px-2 rounded-[6px] text-[12px] font-mono cursor-pointer ${
                procFilter === tab
                  ? 'bg-[var(--surface-2)] text-[var(--text)] border border-[var(--border)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text)]'
              }`}
            >
              {tab === 'all' ? t.terminalAll : tab}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {lastExitCode !== null && (
            <span
              className={`px-1.5 py-0.5 rounded-[6px] border text-[12px] font-mono tabular-nums ${
                lastStatus === 'timeout' || lastStatus === 'stopped'
                  ? 'border-[var(--warning)] text-[var(--warning-text)]'
                  : lastExitCode === 0
                    ? 'border-[var(--success)] text-[var(--success-text)]'
                    : 'border-[var(--error)] text-[var(--error-text)]'
              }`}
            >
              {lastStatus === 'timeout'
                ? `timeout (${lastExitCode})`
                : lastStatus === 'stopped'
                  ? `stopped (${lastExitCode})`
                  : `exit ${lastExitCode}`}
            </span>
          )}
          {sandboxStatus && (
            <span
              title={sandboxStatus.details}
              className={`px-1.5 py-0.5 rounded-[6px] border text-[12px] font-mono ${
                sandboxStatus.osLevelIsolation
                  ? 'border-[var(--success)] text-[var(--success-text)]'
                  : 'border-[var(--warning)] text-[var(--warning-text)]'
              }`}
            >
              {sandboxLabel}
            </span>
          )}
          <span className="text-[12px] font-mono text-[var(--text-muted)] tabular-nums">
            {visible.length} {t.terminalLines}
          </span>
        </div>
      </div>

      <div className="sm:hidden px-3 py-1.5 border-b border-[var(--border)] bg-[var(--accent-soft)] text-[11px] text-[var(--text-muted)] flex items-center justify-between gap-2 shrink-0">
        <span>
          {isId
            ? 'Perintah berjalan langsung di sandbox server CARMEN (tidak memerlukan Docker/terminal lokal di HP).'
            : 'Commands run directly inside CARMEN’s isolated server sandbox (no local Docker or phone terminal required).'}
        </span>
      </div>

      {showBackendStrip && (
        <div className="px-3 py-1.5 border-b border-[var(--border)] bg-[var(--surface-2)] flex flex-wrap items-center justify-between gap-2 text-[12px] shrink-0">
          <div className="flex items-center gap-2 min-w-0 font-mono text-[11px]">
            <Server className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" strokeWidth={1.6} />
            <span className="text-[var(--text)] font-medium">Backend:</span>
            <span
              className={`px-1.5 py-0.5 rounded border ${
                backendStatus?.status === 'running'
                  ? 'border-[var(--success)] text-[var(--success-text)]'
                  : backendStatus?.status === 'error'
                    ? 'border-[var(--error)] text-[var(--error-text)]'
                    : 'border-[var(--border-strong)] text-[var(--text-muted)]'
              }`}
            >
              {backendStatus?.status ?? 'stopped'}
            </span>
            {backendStatus?.port && (
              <span className="text-[var(--text-muted)]">:{backendStatus.port}</span>
            )}
            {backendStatus?.entryPoint && (
              <span className="text-[var(--text-muted)] truncate">{backendStatus.entryPoint}</span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {onStartBackend && backendStatus?.status !== 'running' && (
              <button
                type="button"
                disabled={Boolean(backendBusy)}
                onClick={() => void handleBackendAction('start')}
                className="h-6 px-2 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface)] hover:text-[var(--text)] text-[11px] text-[var(--text)] flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                {backendBusy === 'start' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                <span>{isId ? 'Mulai' : 'Start'}</span>
              </button>
            )}
            {onRestartBackend && (
              <button
                type="button"
                disabled={Boolean(backendBusy)}
                onClick={() => void handleBackendAction('restart')}
                className="h-6 px-2 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface)] hover:text-[var(--text)] text-[11px] text-[var(--text-muted)] flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                {backendBusy === 'restart' ? <Loader2 className="w-3 h-3 animate-spin" /> : <RotateCw className="w-3 h-3" />}
                <span>Restart</span>
              </button>
            )}
            {onStopBackend && backendStatus?.status === 'running' && (
              <button
                type="button"
                disabled={Boolean(backendBusy)}
                onClick={() => void handleBackendAction('stop')}
                className="h-6 px-2 rounded-[5px] border border-[var(--error)] bg-[var(--surface)] text-[11px] text-[var(--error-text)] flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <Square className="w-2.5 h-2.5 fill-current" />
                <span>{t.stop}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {missingPackages.length > 0 && (
        <div className="px-3 py-1.5 border-b border-[var(--warning)] bg-[var(--surface-2)] flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
          <span className="text-[var(--warning-text)] font-mono truncate">
            {isId ? 'Paket belum terpasang:' : 'Missing packages:'} {missingPackages.slice(0, 6).join(', ')}
            {missingPackages.length > 6 ? ` (+${missingPackages.length - 6})` : ''}
          </span>
          <button
            type="button"
            disabled={running}
            onClick={() => void execute('npm install')}
            className="h-6 px-2 rounded-[5px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white font-mono text-[11px] cursor-pointer disabled:opacity-50 shrink-0"
          >
            $ npm install
          </button>
        </div>
      )}

      <div className="px-3 py-1.5 border-b border-[var(--border)] bg-[var(--surface)] flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0">
        {QUICK_COMMANDS.map((quick) => (
          <button
            key={quick}
            type="button"
            disabled={running}
            onClick={() => void execute(quick)}
            className="h-7 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] hover:border-[var(--text-muted)] font-mono text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] whitespace-nowrap disabled:opacity-40 cursor-pointer"
          >
            $ {quick}
          </button>
        ))}
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="px-3 py-1.5 border-b border-[var(--error)] bg-[var(--surface)] flex items-center gap-2 text-[12px] text-[var(--error-text)]"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-3 font-mono text-[12px] space-y-1">
        {visible.length === 0 ? (
          <div className="text-[var(--text-muted)]">{t.terminalEmpty}</div>
        ) : (
          visible.map((entry) => {
            const color =
              entry.level === 'error'
                ? 'text-[var(--error-text)]'
                : entry.level === 'warn'
                  ? 'text-[var(--warning-text)]'
                  : entry.level === 'success'
                    ? 'text-[var(--success-text)]'
                    : 'text-[var(--text)]';
            return (
              <div key={entry.id} className="flex items-start gap-2.5 leading-relaxed">
                <span className="text-[var(--text-muted)] tabular-nums shrink-0">{entry.timestamp}</span>
                <span className="text-[var(--text-muted)] shrink-0">[{entry.process}]</span>
                <span className={`${color} whitespace-pre-wrap break-all`}>{entry.message}</span>
              </div>
            );
          })
        )}
        <div ref={logsEndRef} />
      </div>

      <form
        onSubmit={handleSubmit}
        className="p-2 border-t border-[var(--border)] bg-[var(--surface)] flex items-center gap-2 shrink-0 focus-within:ring-2 focus-within:ring-inset focus-within:ring-[var(--accent)]"
      >
        <span className="font-mono text-[12px] text-[var(--text-muted)] pl-1">$</span>
        <input
          type="text"
          value={cmd}
          readOnly={running}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={handleInputKeyDown}
          placeholder={t.terminalInputPlaceholder}
          aria-label={t.terminalInputAria}
          className="flex-1 h-9 sm:h-7 bg-transparent font-mono text-[16px] sm:text-[12px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none read-only:opacity-55"
        />
        {(running || sharedRunning) && onStopProcess ? (
          <button
            type="button"
            onClick={() => void handleStop()}
            className="h-9 sm:h-7 px-2.5 rounded-[6px] border border-[var(--error)] text-[var(--error-text)] text-[12px] flex items-center gap-1 cursor-pointer"
          >
            <Square className="w-3 h-3 fill-current" />
            <span>{t.stop}</span>
          </button>
        ) : (
          <button
            type="submit"
            disabled={!cmd.trim() || running}
            className="h-9 sm:h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] hover:border-[var(--text-muted)] text-[12px] text-[var(--text)] flex items-center gap-1 disabled:opacity-40 cursor-pointer"
          >
            {running ? (
              <Loader2 className="w-3 h-3 animate-spin" strokeWidth={1.5} />
            ) : (
              <Play className="w-3 h-3" strokeWidth={1.5} />
            )}
            <span>{t.terminalRun}</span>
          </button>
        )}
      </form>
    </div>
  );
}
