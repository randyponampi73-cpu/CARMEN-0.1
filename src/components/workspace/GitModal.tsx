import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  GitCommit,
  GitPullRequest,
  History,
  KeyRound,
  Link2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  UploadCloud,
  DownloadCloud,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api } from '../../lib/api';
import type {
  GitCommitSummary,
  GitHubConnectionStatus,
  Locale,
  ProjectGitStatus,
} from '../../types';
import { ModalShell } from '../ConfirmDialog';

interface GitModalProps {
  projectId: string;
  locale: Locale;
  onWorkspaceChanged: () => Promise<void>;
  onClose: () => void;
}

type GitTab = 'changes' | 'history' | 'branches' | 'github';

export function GitModal({ projectId, locale, onWorkspaceChanged, onClose }: GitModalProps) {
  const isId = locale === 'id';
  const titleId = useId();
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const [tab, setTab] = useState<GitTab>('changes');
  const [status, setStatus] = useState<ProjectGitStatus | null>(null);
  const [commits, setCommits] = useState<GitCommitSummary[]>([]);
  const [diffText, setDiffText] = useState('');
  const [diffTruncated, setDiffTruncated] = useState(false);
  const [reviewSummary, setReviewSummary] = useState<{
    totalChangedFiles: number;
    addedLines: number;
    deletedLines: number;
    functionalSummary: string[];
    potentialRegressions: string[];
    securityImplications: string[];
    mergeConflictFiles: string[];
    suggestedCommitMessage: string;
  } | null>(null);
  const [ghConn, setGhConn] = useState<GitHubConnectionStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Forms
  const [commitMessage, setCommitMessage] = useState('');
  const [newBranchName, setNewBranchName] = useState('');
  const [ghTokenInput, setGhTokenInput] = useState('');
  const [remoteUrlInput, setRemoteUrlInput] = useState('');
  const [remoteBranchInput, setRemoteBranchInput] = useState('main');
  const [confirmPushArmed, setConfirmPushArmed] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [createdPrUrl, setCreatedPrUrl] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [stRes, diffRes, logRes, connRes, revRes] = await Promise.all([
        api.getGitStatus(projectId),
        api.getGitDiff(projectId),
        api.getGitLog(projectId, 30),
        api.getGitHubConnection(),
        api.getGitReview(projectId).catch(() => null),
      ]);
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setStatus(stRes.status);
      setDiffText(diffRes.diff || '');
      setDiffTruncated(Boolean(diffRes.truncated));
      setCommits(logRes.commits || []);
      setGhConn(connRes.connection);
      setReviewSummary(revRes);
      if (stRes.status.remote) {
        setRemoteUrlInput(stRes.status.remote.repoUrl);
        setRemoteBranchInput(stRes.status.remote.defaultBranch || 'main');
      }
    } catch (err) {
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : isId ? 'Gagal memuat status Git.' : 'Failed to load Git status.');
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [projectId, isId]);

  useEffect(() => {
    queueMicrotask(() => {
      if (mountedRef.current) {
        void loadAll();
      }
    });
  }, [loadAll]);

  async function handleCommit(e: React.FormEvent) {
    e.preventDefault();
    if (!commitMessage.trim() || busy) return;
    setBusy('commit');
    setError(null);
    setNotice(null);
    try {
      const res = await api.commitGit(projectId, commitMessage.trim());
      if (!mountedRef.current) return;
      setCommitMessage('');
      setNotice(res.summary);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Commit gagal.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleSwitchBranch(branch: string, createNew: boolean) {
    if (!branch.trim() || busy) return;
    setBusy('branch');
    setError(null);
    setNotice(null);
    try {
      const res = await api.switchGitBranch(projectId, branch.trim(), createNew);
      if (!mountedRef.current) return;
      setNewBranchName('');
      setNotice(
        isId
          ? `Berpindah ke branch "${res.branch}" (${res.syncedFiles} file disinkronkan).`
          : `Switched to branch "${res.branch}" (${res.syncedFiles} files synced).`
      );
      await onWorkspaceChanged();
      if (!mountedRef.current) return;
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Gagal berpindah branch.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleRollback(commitHash: string) {
    if (busy) return;
    setBusy(`rollback:${commitHash}`);
    setError(null);
    setNotice(null);
    try {
      const res = await api.rollbackGit(projectId, commitHash);
      if (!mountedRef.current) return;
      setNotice(
        isId
          ? `Workspace dipulihkan ke commit ${res.commitHash.slice(0, 7)} (${res.restoredFiles} file). Snapshot cadangan disimpan.`
          : `Restored workspace to ${res.commitHash.slice(0, 7)} (${res.restoredFiles} files). Pre-rollback snapshot saved.`
      );
      await onWorkspaceChanged();
      if (!mountedRef.current) return;
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Rollback gagal.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleSaveToken(e: React.FormEvent) {
    e.preventDefault();
    if (!ghTokenInput.trim() || busy) return;
    setBusy('token');
    setError(null);
    setNotice(null);
    try {
      const res = await api.saveGitHubToken(ghTokenInput.trim());
      if (!mountedRef.current) return;
      setGhConn(res.connection);
      setGhTokenInput('');
      setNotice(
        isId
          ? `Token GitHub terenkripsi tersimpan (${res.connection.username ? `@${res.connection.username}` : `****${res.connection.tokenLast4}`}).`
          : `Encrypted GitHub token saved (${res.connection.username ? `@${res.connection.username}` : `****${res.connection.tokenLast4}`}).`
      );
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Gagal menyimpan token GitHub.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleDeleteToken() {
    if (busy) return;
    setBusy('delete-token');
    setError(null);
    setNotice(null);
    try {
      const res = await api.deleteGitHubToken();
      if (!mountedRef.current) return;
      setGhConn(res.connection);
      setNotice(isId ? 'Token GitHub telah diputuskan.' : 'GitHub token disconnected.');
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Gagal menghapus token.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleConnectRemote(e: React.FormEvent) {
    e.preventDefault();
    if (!remoteUrlInput.trim() || busy) return;
    setBusy('remote');
    setError(null);
    setNotice(null);
    try {
      const res = await api.connectGitRemote(projectId, remoteUrlInput.trim(), remoteBranchInput.trim() || 'main');
      if (!mountedRef.current) return;
      setStatus(res.status);
      setNotice(
        isId
          ? `Terhubung ke remote ${res.remote.owner}/${res.remote.repoName}.`
          : `Connected remote ${res.remote.owner}/${res.remote.repoName}.`
      );
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Gagal menghubungkan remote.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handlePull() {
    if (busy) return;
    setBusy('pull');
    setError(null);
    setNotice(null);
    try {
      const res = await api.pullGit(projectId, status?.branch);
      if (!mountedRef.current) return;
      setNotice(res.message);
      await onWorkspaceChanged();
      if (!mountedRef.current) return;
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Pull gagal.');
      await loadAll();
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handlePush() {
    if (busy) return;
    if (!confirmPushArmed) {
      setConfirmPushArmed(true);
      return;
    }
    setBusy('push');
    setError(null);
    setNotice(null);
    try {
      const res = await api.pushGit(projectId, status?.branch, true);
      if (!mountedRef.current) return;
      setConfirmPushArmed(false);
      setNotice(res.message);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Push gagal.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleCreatePr(e: React.FormEvent) {
    e.preventDefault();
    if (!prTitle.trim() || busy) return;
    setBusy('pr');
    setError(null);
    setNotice(null);
    setCreatedPrUrl(null);
    try {
      const res = await api.createGitPr(projectId, {
        title: prTitle.trim(),
        body: prBody.trim(),
        head: status?.branch,
        base: status?.remote?.defaultBranch || 'main',
      });
      if (!mountedRef.current) return;
      setCreatedPrUrl(res.pullRequest.url);
      setPrTitle('');
      setPrBody('');
      setNotice(`Pull Request #${res.pullRequest.number} berhasil dibuat.`);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Gagal membuat Pull Request.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  const changedFilesCount = status
    ? status.modified.length + status.added.length + status.deleted.length + status.untracked.length + status.conflicted.length
    : 0;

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
            {isId ? 'Git & GitHub Workspace' : 'Workspace Git & GitHub'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={Boolean(busy)}
            aria-label={isId ? 'Tutup' : 'Close'}
            className="h-7 w-7 rounded-[6px] border border-[var(--border-strong)] text-[var(--text-muted)] hover:text-[var(--text)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.7} aria-hidden="true" />
          </button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2.5">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                ['changes', GitCommit, isId ? `Perubahan (${changedFilesCount})` : `Changes (${changedFilesCount})`],
                ['history', History, isId ? `Riwayat (${commits.length})` : `History (${commits.length})`],
                ['branches', GitBranch, isId ? `Branch (${status?.branches.length ?? 0})` : `Branches (${status?.branches.length ?? 0})`],
                ['github', GitPullRequest, 'GitHub Sync & PR'],
              ] as const
            ).map(([id, Icon, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setTab(id);
                  setConfirmPushArmed(false);
                }}
                className={`h-8 px-2.5 rounded-[6px] text-[12px] font-medium flex items-center gap-1.5 cursor-pointer ${
                  tab === id
                    ? 'bg-[var(--surface-2)] text-[var(--text)] border border-[var(--border-strong)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                }`}
              >
                <Icon className="w-3.5 h-3.5" strokeWidth={1.6} />
                <span>{label}</span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 text-[12px]">
            {status && (
              <span className="px-2 py-0.5 rounded-[4px] border border-[var(--border)] bg-[var(--surface-2)] font-mono text-[var(--text)]">
                {status.branch}
              </span>
            )}
            <button
              type="button"
              onClick={() => void loadAll()}
              disabled={loading || Boolean(busy)}
              aria-label={isId ? 'Muat ulang status Git' : 'Refresh Git status'}
              title={isId ? 'Muat ulang status Git' : 'Refresh Git status'}
              className="h-7 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text-muted)] hover:text-[var(--text)] flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.6} />
            </button>
          </div>
        </div>

        {error && (
          <div role="alert" className="rounded-[6px] border border-[var(--error)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--error-text)] flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.6} />
            <span className="break-words">{error}</span>
          </div>
        )}
        {notice && (
          <div className="rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--success-text)] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={1.6} />
              <span>{notice}</span>
            </div>
            {createdPrUrl && /^https?:\/\//i.test(createdPrUrl) && (
              <a
                href={createdPrUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="underline inline-flex items-center gap-1 text-[var(--accent-text)] shrink-0"
              >
                <span>Buka PR</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
        )}

        {loading && !status ? (
          <div className="py-10 flex items-center justify-center gap-2 text-[13px] text-[var(--text-muted)]">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{isId ? 'Memuat repositori Git...' : 'Loading Git repository...'}</span>
          </div>
        ) : tab === 'changes' && status ? (
          <div className="space-y-3">
            {status.conflicted.length > 0 && (
              <div className="rounded-[6px] border border-[var(--error)] p-3 text-[12px] text-[var(--error-text)] space-y-1">
                <div className="font-semibold">
                  {isId ? 'Konflik Merge Terdeteksi:' : 'Merge Conflicts Detected:'}
                </div>
                <div className="font-mono">{status.conflicted.join(', ')}</div>
              </div>
            )}

            <form onSubmit={handleCommit} className="flex gap-2">
              <input
                type="text"
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                placeholder={isId ? 'Pesan commit (mis. feat: tambah halaman dashboard)' : 'Commit message (e.g. feat: add dashboard page)'}
                className="flex-1 h-8 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[13px] text-[var(--text)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
              />
              <button
                type="submit"
                disabled={commitMessage.trim().length < 2 || Boolean(busy)}
                className="h-8 px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium flex items-center gap-1.5 disabled:opacity-50 cursor-pointer shrink-0"
              >
                {busy === 'commit' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <GitCommit className="w-3.5 h-3.5" />}
                <span>Commit</span>
              </button>
            </form>

            {reviewSummary && reviewSummary.totalChangedFiles > 0 && (
              <div className="rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] p-2.5 space-y-2 text-[12px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-mono text-[11px]">
                    <span className="font-semibold text-[var(--text)]">
                      {isId ? 'Tinjauan Pra-Commit' : 'Pre-Commit Review'}
                    </span>
                    <span className="text-[var(--success-text)]">+{reviewSummary.addedLines}</span>
                    <span className="text-[var(--error-text)]">-{reviewSummary.deletedLines}</span>
                  </div>
                  {reviewSummary.suggestedCommitMessage && (
                    <button
                      type="button"
                      onClick={() => setCommitMessage(reviewSummary.suggestedCommitMessage)}
                      className="h-6 px-2 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface)] hover:bg-[var(--bg)] text-[11px] font-mono text-[var(--text)] cursor-pointer"
                    >
                      {isId ? 'Pakai Pesan Saran' : 'Use Suggested Message'}
                    </button>
                  )}
                </div>
                {reviewSummary.functionalSummary.length > 0 && (
                  <div className="text-[11px] text-[var(--text-muted)]">
                    {reviewSummary.functionalSummary.join(' · ')}
                  </div>
                )}
                {reviewSummary.securityImplications.length > 0 && (
                  <div className="rounded-[5px] border border-[var(--error)] bg-[var(--bg)] px-2 py-1.5 text-[11px] text-[var(--error-text)] space-y-0.5">
                    <div className="font-semibold">
                      {isId ? 'Peringatan Keamanan Diff:' : 'Diff Security Alerts:'}
                    </div>
                    {reviewSummary.securityImplications.slice(0, 4).map((item, idx) => (
                      <div key={idx}>• {item}</div>
                    ))}
                  </div>
                )}
                {reviewSummary.potentialRegressions.length > 0 && (
                  <div className="rounded-[5px] border border-[var(--warning)] bg-[var(--bg)] px-2 py-1.5 text-[11px] text-[var(--warning-text)] space-y-0.5">
                    <div className="font-semibold">
                      {isId ? 'Potensi Regresi:' : 'Potential Regressions:'}
                    </div>
                    {reviewSummary.potentialRegressions.slice(0, 4).map((item, idx) => (
                      <div key={idx}>• {item}</div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] p-2.5 space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                {isId ? 'Status Working Tree (.env otomatis dikecualikan)' : 'Working Tree Status (.env automatically excluded)'}
              </div>
              {status.clean ? (
                <div className="text-[12px] text-[var(--text-muted)] py-1">
                  {isId ? 'Working tree bersih. Semua perubahan sudah di-commit.' : 'Working tree is clean.'}
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                  {status.modified.map((f) => (
                    <span key={`m:${f}`} className="px-2 py-0.5 rounded bg-[var(--surface-2)] font-mono text-[11px] text-[var(--warning)]">M {f}</span>
                  ))}
                  {status.added.map((f) => (
                    <span key={`a:${f}`} className="px-2 py-0.5 rounded bg-[var(--surface-2)] font-mono text-[11px] text-[var(--success-text)]">A {f}</span>
                  ))}
                  {status.untracked.map((f) => (
                    <span key={`u:${f}`} className="px-2 py-0.5 rounded bg-[var(--surface-2)] font-mono text-[11px] text-[var(--accent-text)]">? {f}</span>
                  ))}
                  {status.deleted.map((f) => (
                    <span key={`d:${f}`} className="px-2 py-0.5 rounded bg-[var(--surface-2)] font-mono text-[11px] text-[var(--error-text)]">D {f}</span>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] overflow-hidden">
              <div className="px-3 py-1.5 border-b border-[var(--border)] bg-[var(--surface-2)] text-[11px] font-mono text-[var(--text-muted)] flex items-center justify-between">
                <span>Git Diff</span>
                {diffTruncated && <span>(truncated at 128KB)</span>}
              </div>
              <pre className="p-3 text-[11px] font-mono text-[var(--text)] whitespace-pre-wrap break-words max-h-60 overflow-auto">
                {diffText || (isId ? '(Tidak ada diff)' : '(No diff)')}
              </pre>
            </div>
          </div>
        ) : tab === 'history' ? (
          <div className="space-y-2 max-h-96 overflow-y-auto">
            {commits.length === 0 ? (
              <div className="text-[13px] text-[var(--text-muted)] py-6 text-center">
                {isId ? 'Belum ada commit pada repositori proyek ini.' : 'No commits yet in this workspace.'}
              </div>
            ) : (
              commits.map((c) => (
                <div
                  key={c.hash}
                  className="rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text)] truncate">{c.message}</div>
                    <div className="text-[11px] font-mono text-[var(--text-muted)]">
                      {c.shortHash} · {c.author} · {c.date ? new Date(c.date).toLocaleString(locale === 'id' ? 'id-ID' : 'en-US') : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => void handleRollback(c.hash)}
                    className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] hover:bg-[var(--bg)] text-[12px] text-[var(--text)] flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {busy === `rollback:${c.hash}` ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RotateCcw className="w-3.5 h-3.5" />
                    )}
                    <span>Rollback</span>
                  </button>
                </div>
              ))
            )}
          </div>
        ) : tab === 'branches' && status ? (
          <div className="space-y-3">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSwitchBranch(newBranchName, true);
              }}
              className="flex gap-2"
            >
              <input
                type="text"
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                placeholder={isId ? 'Nama branch baru (mis. feat/auth-rbac)' : 'New branch name (e.g. feat/auth-rbac)'}
                className="flex-1 h-8 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[13px] font-mono text-[var(--text)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
              />
              <button
                type="submit"
                disabled={!newBranchName.trim() || Boolean(busy)}
                className="h-8 px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium cursor-pointer disabled:opacity-50"
              >
                {isId ? 'Buat Branch' : 'Create Branch'}
              </button>
            </form>
            <div className="space-y-1.5 max-h-72 overflow-y-auto">
              {status.branches.map((br) => {
                const isCurrent = br === status.branch;
                return (
                  <div
                    key={br}
                    className="rounded-[6px] border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 flex items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2 font-mono text-[12px] text-[var(--text)]">
                      <GitBranch className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                      <span>{br}</span>
                      {isCurrent && (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)] text-[10px] text-[var(--success-text)]">
                          active
                        </span>
                      )}
                    </div>
                    {!isCurrent && (
                      <button
                        type="button"
                        disabled={Boolean(busy)}
                        onClick={() => void handleSwitchBranch(br, false)}
                        className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[12px] text-[var(--text)] cursor-pointer disabled:opacity-50"
                      >
                        Checkout
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {/* GitHub PAT Vault */}
            <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--text)]">
                  <KeyRound className="w-4 h-4 text-[var(--accent-text)]" />
                  <span>{isId ? 'Koneksi Token GitHub (Terenkripsi Server-Side)' : 'GitHub Token Connection (Server-Side Encrypted)'}</span>
                </div>
                {ghConn?.connected && (
                  <button
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() => void handleDeleteToken()}
                    className="h-7 px-2 rounded-[6px] border border-[var(--border-strong)] text-[11px] text-[var(--error-text)] hover:bg-[var(--surface)] flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>{isId ? 'Putuskan' : 'Disconnect'}</span>
                  </button>
                )}
              </div>
              {ghConn?.connected ? (
                <div className="text-[12px] text-[var(--success-text)]">
                  {isId
                    ? `Terhubung sebagai ${ghConn.username ? `@${ghConn.username}` : 'GitHub User'} (token berakhir ****${ghConn.tokenLast4}). Token tidak pernah dikirim ke browser.`
                    : `Connected as ${ghConn.username ? `@${ghConn.username}` : 'GitHub User'} (token ending ****${ghConn.tokenLast4}). Token is never exposed to browser.`}
                </div>
              ) : (
                <form onSubmit={handleSaveToken} className="flex gap-2">
                  <input
                    type="password"
                    value={ghTokenInput}
                    onChange={(e) => setGhTokenInput(e.target.value)}
                    placeholder="ghp_... / github_pat_..."
                    autoComplete="off"
                    className="flex-1 h-8 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[12px] font-mono text-[var(--text)]"
                  />
                  <button
                    type="submit"
                    disabled={!ghTokenInput.trim() || Boolean(busy)}
                    className="h-8 px-3 rounded-[6px] bg-[var(--accent)] text-white text-[12px] font-medium cursor-pointer disabled:opacity-50"
                  >
                    {busy === 'token' ? '...' : isId ? 'Simpan Token' : 'Save Token'}
                  </button>
                </form>
              )}
            </div>

            {/* Remote Repo */}
            <form onSubmit={handleConnectRemote} className="rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-3 space-y-2.5">
              <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--text)]">
                <Link2 className="w-4 h-4 text-[var(--text-muted)]" />
                <span>{isId ? 'Repositori Remote GitHub' : 'GitHub Remote Repository'}</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="text"
                  value={remoteUrlInput}
                  onChange={(e) => setRemoteUrlInput(e.target.value)}
                  placeholder="https://github.com/owner/repo"
                  className="sm:col-span-2 h-8 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[12px] font-mono text-[var(--text)]"
                />
                <input
                  type="text"
                  value={remoteBranchInput}
                  onChange={(e) => setRemoteBranchInput(e.target.value)}
                  placeholder="main"
                  className="h-8 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[12px] font-mono text-[var(--text)]"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  disabled={!remoteUrlInput.trim() || Boolean(busy)}
                  className="h-8 px-3 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] hover:bg-[var(--bg)] text-[12px] font-medium text-[var(--text)] cursor-pointer disabled:opacity-50"
                >
                  {isId ? 'Simpan Remote' : 'Save Remote'}
                </button>
                {status?.remote && (
                  <>
                    <button
                      type="button"
                      disabled={Boolean(busy)}
                      onClick={() => void handlePull()}
                      className="h-8 px-3 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] hover:bg-[var(--bg)] text-[12px] text-[var(--text)] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {busy === 'pull' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <DownloadCloud className="w-3.5 h-3.5" />}
                      <span>Pull</span>
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(busy)}
                      onClick={() => void handlePush()}
                      className={`h-8 px-3 rounded-[6px] text-[12px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
                        confirmPushArmed
                          ? 'bg-[var(--error-fill)] text-white'
                          : 'bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white'
                      }`}
                    >
                      {busy === 'push' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UploadCloud className="w-3.5 h-3.5" />}
                      <span>
                        {confirmPushArmed
                          ? isId
                            ? `Konfirmasi Push ke ${status.branch}`
                            : `Confirm Push to ${status.branch}`
                          : `Push (${status.branch})`}
                      </span>
                    </button>
                  </>
                )}
              </div>
            </form>

            {/* Pull Request Creator */}
            {status?.remote && (
              <form onSubmit={handleCreatePr} className="rounded-[8px] border border-[var(--border)] bg-[var(--surface-2)] p-3 space-y-2">
                <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--text)]">
                  <GitPullRequest className="w-4 h-4 text-[var(--text-muted)]" />
                  <span>
                    {isId ? 'Buat Pull Request' : 'Create Pull Request'} ({status.branch} → {status.remote.defaultBranch})
                  </span>
                </div>
                <input
                  type="text"
                  value={prTitle}
                  onChange={(e) => setPrTitle(e.target.value)}
                  placeholder={isId ? 'Judul Pull Request' : 'Pull Request title'}
                  className="w-full h-8 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[12px] text-[var(--text)]"
                />
                <textarea
                  value={prBody}
                  onChange={(e) => setPrBody(e.target.value)}
                  rows={2}
                  placeholder={isId ? 'Ringkasan perubahan (opsional)' : 'Summary of changes (optional)'}
                  className="w-full p-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[12px] text-[var(--text)] resize-none"
                />
                <button
                  type="submit"
                  disabled={prTitle.trim().length < 3 || status.branch === status.remote.defaultBranch || Boolean(busy)}
                  className="h-8 px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium cursor-pointer disabled:opacity-50"
                >
                  {busy === 'pr' ? '...' : isId ? 'Buat Pull Request' : 'Create Pull Request'}
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </ModalShell>
  );
}
