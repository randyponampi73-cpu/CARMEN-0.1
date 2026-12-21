import {
  Archive,
  Check,
  Copy,
  Edit3,
  GitBranch,
  Globe,
  Loader2,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { COPY, formatDateTime } from '../i18n';
import { api } from '../lib/api';
import type { Locale, ProjectSummary } from '../types';
import { ConfirmDialog, ModalShell } from './ConfirmDialog';

interface ProjectsViewProps {
  locale: Locale;
  projects: ProjectSummary[];
  loading: boolean;
  onRefresh: () => Promise<void>;
  onOpenProject: (id: string) => void;
  onImportWarning?: (warning: string) => void;
}

export function ProjectsView({ locale, projects, loading, onRefresh, onOpenProject, onImportWarning }: ProjectsViewProps) {
  const t = COPY[locale];
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'archived'>('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);

  const [githubImportOpen, setGithubImportOpen] = useState(false);
  const [ghRepoUrl, setGhRepoUrl] = useState('');
  const [ghBranch, setGhBranch] = useState('');
  const [ghProjectName, setGhProjectName] = useState('');
  const [ghImportError, setGhImportError] = useState<string | null>(null);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const renameSubmittingRef = useRef(false);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProjectSummary | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const zipInputRef = useRef<HTMLInputElement>(null);
  const createTitleId = useId();
  const ghImportTitleId = useId();

  const activeProjectsCount = useMemo(() => projects.filter((p) => !p.archived).length, [projects]);
  const archivedProjectsCount = useMemo(() => projects.filter((p) => p.archived).length, [projects]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projects.filter((p) => {
      if (filter === 'archived' && !p.archived) return false;
      if (filter !== 'archived' && p.archived) return false;
      if (q && !p.name.toLowerCase().includes(q) && !p.stack.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [projects, search, filter]);

  const hasActiveFilter = search.trim().length > 0 || filter !== 'all';
  const baseBucketEmpty = filter === 'archived' ? archivedProjectsCount === 0 : activeProjectsCount === 0;

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim() || busyId === 'create') return;
    setCreateError(null);
    setBusyId('create');
    try {
      const res = await api.createProject({ name: newName.trim(), type: 'web' });
      setCreateOpen(false);
      setNewName('');
      await onRefresh();
      onOpenProject(res.project.id);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : t.createProjectFail);
    } finally {
      setBusyId(null);
    }
  }

  async function handleImportGitHub(e: React.FormEvent) {
    e.preventDefault();
    if (!ghRepoUrl.trim() || busyId === 'import-gh') return;
    setGhImportError(null);
    setBusyId('import-gh');
    try {
      const res = await api.importGitHubProject({
        repoUrl: ghRepoUrl.trim(),
        branch: ghBranch.trim() || undefined,
        name: ghProjectName.trim() || undefined,
      });
      if (res.warning) {
        onImportWarning?.(res.warning);
      }
      setGithubImportOpen(false);
      setGhRepoUrl('');
      setGhBranch('');
      setGhProjectName('');
      await onRefresh();
      onOpenProject(res.project.id);
    } catch (err) {
      setGhImportError(err instanceof Error ? err.message : 'Gagal mengimpor repositori GitHub.');
    } finally {
      setBusyId(null);
    }
  }

  async function handleImportZip(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 50 * 1024 * 1024) {
      setError(t.zipTooLarge);
      if (zipInputRef.current) zipInputRef.current.value = '';
      return;
    }
    setError(null);
    setBusyId('import');
    const reader = new FileReader();
    reader.onerror = () => {
      setError(t.importZipFail);
      setBusyId(null);
      if (zipInputRef.current) zipInputRef.current.value = '';
    };
    reader.onload = async () => {
      try {
        const dataUrl = String(reader.result || '');
        const base64 = dataUrl.split(',')[1] || '';
        const res = await api.importZipProject({
          name: file.name.replace(/\.zip$/i, ''),
          type: 'web',
          zipBase64: base64,
        });
        if (res.warning) {
          onImportWarning?.(res.warning);
        }
        await onRefresh();
        onOpenProject(res.projectId);
      } catch (err) {
        setError(err instanceof Error ? err.message : t.importZipFail);
      } finally {
        setBusyId(null);
        if (zipInputRef.current) zipInputRef.current.value = '';
      }
    };
    reader.readAsDataURL(file);
  }

  async function handleRenameSubmit(id: string) {
    if (renameSubmittingRef.current) return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenamingId(null);
      return;
    }
    renameSubmittingRef.current = true;
    setError(null);
    setBusyId(id);
    try {
      await api.updateProject(id, { name: trimmed });
      setRenamingId(null);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.renameProjectFail);
    } finally {
      setBusyId(null);
      renameSubmittingRef.current = false;
    }
  }

  async function handleDuplicate(proj: ProjectSummary) {
    if (busyId) return;
    setError(null);
    setBusyId(proj.id);
    try {
      await api.duplicateProject(proj.id);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.duplicateProjectFail);
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleArchive(proj: ProjectSummary) {
    if (busyId) return;
    setError(null);
    setBusyId(proj.id);
    try {
      await api.updateProject(proj.id, { archived: !proj.archived });
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.archiveProjectFail);
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || busyId) return;
    setDeleteError(null);
    setBusyId(deleteTarget.id);
    try {
      await api.deleteProject(deleteTarget.id);
      await onRefresh();
      setDeleteTarget(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : t.deleteProjectFail);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <main className="flex-1 overflow-y-auto carmen-hero-glow px-4 sm:px-8 pt-5 pb-24 sm:py-8">
      <div className="mx-auto max-w-[1160px] space-y-5 carmen-fade-in">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-[20px] font-semibold text-[var(--text)]">{t.projectsTitle}</h1>
            <p className="text-[13px] text-[var(--text-muted)] tabular-nums">
              {filter === 'archived'
                ? `${archivedProjectsCount} ${t.archivedProjectsCount}`
                : `${activeProjectsCount} ${t.savedProjectsCount}`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input ref={zipInputRef} type="file" accept=".zip" onChange={handleImportZip} className="hidden" />
            <button
              type="button"
              onClick={() => {
                setGhImportError(null);
                setGithubImportOpen(true);
              }}
              className="h-10 sm:h-8 px-3 rounded-[6px] border border-[var(--border-strong)] carmen-glass-silver hover:bg-[var(--surface-hover)] text-[13px] font-medium text-[var(--text)] flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <GitBranch className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>{locale === 'id' ? 'Impor GitHub' : 'Import GitHub'}</span>
            </button>
            <button
              type="button"
              onClick={() => zipInputRef.current?.click()}
              disabled={busyId === 'import'}
              className="h-10 sm:h-8 px-3 rounded-[6px] border border-[var(--border-strong)] carmen-glass-silver hover:bg-[var(--surface-hover)] text-[13px] font-medium text-[var(--text)] flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50 cursor-pointer"
            >
              {busyId === 'import' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.5} />
              ) : (
                <Upload className="w-3.5 h-3.5" strokeWidth={1.5} />
              )}
              <span>{t.importZip}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setCreateError(null);
                setNewName('');
                setCreateOpen(true);
              }}
              className="h-10 sm:h-8 px-3.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[13px] font-medium flex items-center gap-1.5 whitespace-nowrap cursor-pointer shadow-[var(--shadow-xs)]"
            >
              <Plus className="w-4 h-4" strokeWidth={1.5} />
              <span>{t.newProject}</span>
            </button>
          </div>
        </div>

        {/* Search & segmented filter bar */}
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-2.5 sm:gap-3">
          <div className="relative w-full sm:flex-1 sm:min-w-[220px] sm:max-w-[360px]">
            <Search
              className="w-4 h-4 text-[var(--text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              strokeWidth={1.5}
            />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t.searchProjects}
              aria-label={t.searchProjects}
              className="w-full h-10 sm:h-8 rounded-[6px] border border-[var(--border-strong)] carmen-glass-silver pl-9 pr-3 text-[16px] sm:text-[13px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
            />
          </div>

          <div
            role="group"
            aria-label={t.filterProjectsAria}
            className="inline-flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-strong)] carmen-glass-silver p-0.5 overflow-x-auto no-scrollbar max-w-full"
          >
            {(
              [
                ['all', t.filterAll],
                ['archived', t.filterArchived],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
                className={`h-8 sm:h-7 px-2.5 rounded-[5px] text-[12px] font-medium whitespace-nowrap cursor-pointer ${
                  filter === id
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)] border border-transparent'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {error && (
          <div role="alert" className="rounded-[var(--radius-md)] border border-[var(--error)] carmen-glass px-3 py-2 text-[13px] text-[var(--error-text)]">
            {error}
          </div>
        )}

        {loading ? (
          <div className="rounded-[var(--radius-xl)] border border-[var(--border)] carmen-glass divide-y divide-[var(--border)]">
            {[1, 2, 3].map((row) => (
              <div key={row} className="h-12 px-4 flex items-center justify-between animate-pulse">
                <div className="h-3.5 w-48 rounded-[6px] bg-[var(--surface-2)]" />
                <div className="h-3.5 w-24 rounded-[6px] bg-[var(--surface-2)]" />
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="rounded-[var(--radius-xl)] border border-[var(--border)] carmen-glass p-8 text-center">
            <p className="text-[13px] text-[var(--text-muted)] mb-3">
              {baseBucketEmpty && !search.trim() ? t.emptyProjects : t.emptyFilteredProjects}
            </p>
            {!baseBucketEmpty && hasActiveFilter ? (
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setFilter('all');
                }}
                className="h-8 px-3.5 rounded-[6px] border border-[var(--border-strong)] carmen-glass-silver text-[13px] font-medium text-[var(--text)] cursor-pointer"
              >
                {t.clearFilters}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setCreateError(null);
                  setCreateOpen(true);
                }}
                className="h-8 px-3.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[13px] font-medium cursor-pointer"
              >
                {t.newProject}
              </button>
            )}
          </div>
        ) : (
          <>
            {/* Mobile dedicated project cards — direct unobstructed actions (no overflow-clipped dropdowns) */}
            <div className="sm:hidden space-y-2.5" aria-label={t.projectsTableAria}>
              {filtered.map((proj) => {
                const rowBusy = busyId === proj.id;
                return (
                  <article
                    key={proj.id}
                    className="rounded-[var(--radius-lg)] border border-[var(--border)] carmen-glass p-3.5 space-y-3"
                  >
                    <div className="space-y-1.5">
                      {renamingId === proj.id ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleRenameSubmit(proj.id);
                          }}
                          className="flex items-center gap-1.5"
                        >
                          <input
                            autoFocus
                            value={renameValue}
                            aria-label={t.projectNameLabel}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                renameSubmittingRef.current = true;
                                setRenamingId(null);
                                requestAnimationFrame(() => {
                                  renameSubmittingRef.current = false;
                                });
                              }
                            }}
                            className="flex-1 min-w-0 h-9 rounded-[6px] border border-[var(--accent)] bg-[var(--bg)] px-2.5 text-[16px] text-[var(--text)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
                          />
                          <button
                            type="submit"
                            disabled={rowBusy || !renameValue.trim()}
                            aria-label={t.save}
                            className="h-9 w-9 rounded-[6px] bg-[var(--accent)] text-white flex items-center justify-center shrink-0 disabled:opacity-50 cursor-pointer"
                          >
                            <Check className="w-4 h-4" strokeWidth={1.75} />
                          </button>
                          <button
                            type="button"
                            aria-label={t.cancel}
                            onClick={() => {
                              renameSubmittingRef.current = true;
                              setRenamingId(null);
                              requestAnimationFrame(() => {
                                renameSubmittingRef.current = false;
                              });
                            }}
                            className="h-9 w-9 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text-muted)] flex items-center justify-center shrink-0 cursor-pointer"
                          >
                            <X className="w-4 h-4" strokeWidth={1.75} />
                          </button>
                        </form>
                      ) : (
                        <div className="flex items-start justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => onOpenProject(proj.id)}
                            className="text-[14px] font-semibold text-[var(--text)] hover:underline text-left truncate min-w-0 flex-1 cursor-pointer"
                          >
                            {proj.name}
                          </button>
                          <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums shrink-0 px-1.5 py-0.5 rounded-[4px] border border-[var(--border)] bg-[var(--surface-2)]">
                            v{proj.versionCount}
                          </span>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-[var(--text-muted)]">
                        <span className="inline-flex items-center gap-1">
                          <Globe className="w-3.5 h-3.5" strokeWidth={1.5} />
                          <span>{t.web}</span>
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">{formatDateTime(proj.updatedAt, locale)}</span>
                      </div>
                    </div>

                    <div className="pt-2.5 border-t border-[var(--border)] flex items-center justify-between gap-2">
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => onOpenProject(proj.id)}
                        className="h-9 px-3.5 rounded-[6px] border border-[var(--border-strong)] carmen-glass-silver hover:bg-[var(--surface-hover)] text-[13px] font-medium text-[var(--text)] disabled:opacity-50 cursor-pointer"
                      >
                        {t.open}
                      </button>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {rowBusy && (
                          <Loader2 className="w-4 h-4 animate-spin text-[var(--text-muted)] mr-0.5" strokeWidth={1.5} />
                        )}
                        <button
                          type="button"
                          disabled={rowBusy}
                          aria-label={`${t.rename} ${proj.name}`}
                          title={t.rename}
                          onClick={() => {
                            setRenamingId(proj.id);
                            setRenameValue(proj.name);
                          }}
                          className="h-9 w-9 rounded-[6px] border border-[var(--border)] carmen-glass-silver text-[var(--text-muted)] hover:text-[var(--text)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
                        >
                          <Edit3 className="w-4 h-4" strokeWidth={1.5} />
                        </button>
                        <button
                          type="button"
                          disabled={rowBusy}
                          aria-label={`${t.duplicate} ${proj.name}`}
                          title={t.duplicate}
                          onClick={() => void handleDuplicate(proj)}
                          className="h-9 w-9 rounded-[6px] border border-[var(--border)] carmen-glass-silver text-[var(--text-muted)] hover:text-[var(--text)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
                        >
                          <Copy className="w-4 h-4" strokeWidth={1.5} />
                        </button>
                        <button
                          type="button"
                          disabled={rowBusy}
                          aria-label={`${proj.archived ? t.unarchive : t.archive} ${proj.name}`}
                          title={proj.archived ? t.unarchive : t.archive}
                          onClick={() => void handleToggleArchive(proj)}
                          className="h-9 w-9 rounded-[6px] border border-[var(--border)] carmen-glass-silver text-[var(--text-muted)] hover:text-[var(--text)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
                        >
                          <Archive className="w-4 h-4" strokeWidth={1.5} />
                        </button>
                        <button
                          type="button"
                          disabled={rowBusy}
                          aria-label={`${t.delete} ${proj.name}`}
                          title={t.delete}
                          onClick={() => {
                            setDeleteError(null);
                            setDeleteTarget(proj);
                          }}
                          className="h-9 w-9 rounded-[6px] border border-[var(--error)]/40 carmen-glass-silver text-[var(--error-text)] hover:bg-[var(--error)]/10 disabled:opacity-50 flex items-center justify-center cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" strokeWidth={1.5} />
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            {/* Desktop & Tablet table */}
            <div className="hidden sm:block rounded-[var(--radius-xl)] border border-[var(--border)] carmen-glass overflow-x-auto">
              <table aria-label={t.projectsTableAria} className="w-full text-left border-collapse text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--border)] text-[12px] text-[var(--text-muted)]">
                    <th scope="col" className="py-2.5 px-4 font-medium">{t.colName}</th>
                    <th scope="col" className="py-2.5 px-3 font-medium">{t.colType}</th>
                    <th scope="col" className="py-2.5 px-3 font-medium hidden md:table-cell">{t.colStack}</th>
                    <th scope="col" className="py-2.5 px-3 font-medium text-right tabular-nums">{t.colVersions}</th>
                    <th scope="col" className="py-2.5 px-3 font-medium tabular-nums">{t.colUpdated}</th>
                    <th scope="col" className="py-2.5 px-4 font-medium text-right">{t.colActions}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {filtered.map((proj) => {
                    const rowBusy = busyId === proj.id;
                    return (
                      <tr key={proj.id} className="hover:bg-[var(--surface-hover)] group">
                        <td className="py-2.5 px-4 font-medium text-[var(--text)] max-w-[320px]">
                          {renamingId === proj.id ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleRenameSubmit(proj.id);
                              }}
                              className="flex items-center gap-1.5"
                            >
                              <input
                                autoFocus
                                value={renameValue}
                                aria-label={t.projectNameLabel}
                                onChange={(e) => setRenameValue(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Escape') {
                                    e.preventDefault();
                                    renameSubmittingRef.current = true;
                                    setRenamingId(null);
                                    requestAnimationFrame(() => {
                                      renameSubmittingRef.current = false;
                                    });
                                  }
                                }}
                                onBlur={() => void handleRenameSubmit(proj.id)}
                                className="h-7 w-full rounded-[6px] border border-[var(--accent)] bg-[var(--bg)] px-2 text-[13px] text-[var(--text)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
                              />
                            </form>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onOpenProject(proj.id)}
                              title={proj.name}
                              className="hover:underline text-left truncate max-w-full block cursor-pointer"
                            >
                              {proj.name}
                            </button>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-[var(--text-muted)] whitespace-nowrap">
                          <span className="inline-flex items-center gap-1.5">
                            <Globe className="w-3.5 h-3.5" strokeWidth={1.5} />
                            <span>{t.web}</span>
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-[var(--text-muted)] hidden md:table-cell truncate max-w-[260px]">
                          {proj.stack}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-[12px] text-[var(--text-muted)] tabular-nums">
                          v{proj.versionCount}
                        </td>
                        <td className="py-2.5 px-3 text-[12px] text-[var(--text-muted)] tabular-nums whitespace-nowrap">
                          {formatDateTime(proj.updatedAt, locale)}
                        </td>
                        <td className="py-2.5 px-4 text-right">
                          <div className="inline-flex items-center justify-end gap-1">
                            {rowBusy && <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--text-muted)] mr-1" strokeWidth={1.5} />}
                            <button
                              type="button"
                              disabled={rowBusy}
                              onClick={() => onOpenProject(proj.id)}
                              className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] carmen-glass-silver hover:bg-[var(--surface-hover)] text-[12px] font-medium text-[var(--text)] disabled:opacity-50 cursor-pointer"
                            >
                              {t.open}
                            </button>
                            <button
                              type="button"
                              disabled={rowBusy}
                              aria-label={`${t.rename} ${proj.name}`}
                              title={t.rename}
                              onClick={() => {
                                setRenamingId(proj.id);
                                setRenameValue(proj.name);
                              }}
                              className="h-8 w-8 rounded-[6px] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
                            >
                              <Edit3 className="w-3.5 h-3.5" strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              disabled={rowBusy}
                              aria-label={`${t.duplicate} ${proj.name}`}
                              title={t.duplicate}
                              onClick={() => void handleDuplicate(proj)}
                              className="h-8 w-8 rounded-[6px] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
                            >
                              <Copy className="w-3.5 h-3.5" strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              disabled={rowBusy}
                              aria-label={`${proj.archived ? t.unarchive : t.archive} ${proj.name}`}
                              title={proj.archived ? t.unarchive : t.archive}
                              onClick={() => void handleToggleArchive(proj)}
                              className="h-8 w-8 rounded-[6px] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
                            >
                              <Archive className="w-3.5 h-3.5" strokeWidth={1.5} />
                            </button>
                            <button
                              type="button"
                              disabled={rowBusy}
                              aria-label={`${t.delete} ${proj.name}`}
                              title={t.delete}
                              onClick={() => {
                                setDeleteError(null);
                                setDeleteTarget(proj);
                              }}
                              className="h-8 w-8 rounded-[6px] text-[var(--text-muted)] hover:text-[var(--error-text)] hover:bg-[var(--surface)] disabled:opacity-50 flex items-center justify-center cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Create Project Dialog */}
      <ModalShell
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        busy={busyId === 'create'}
        ariaLabelledBy={createTitleId}
        maxWidthClass="max-w-[440px]"
        className="p-5"
      >
        <h2 id={createTitleId} className="text-[16px] font-semibold text-[var(--text)] mb-4">
          {t.newProject}
        </h2>
        <form onSubmit={handleCreate} className="space-y-4">
          <div>
            <label htmlFor="new-proj-name" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
              {t.projectNameLabel}
            </label>
            <input
              id="new-proj-name"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={t.projectNamePlaceholder}
              className="w-full h-10 sm:h-9 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 text-[16px] sm:text-[13px] text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
            />
          </div>

          {createError && (
            <div
              role="alert"
              className="rounded-[6px] border border-[var(--error)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--error-text)]"
            >
              {createError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={busyId === 'create'}
              onClick={() => setCreateOpen(false)}
              className="h-10 sm:h-8 px-3 rounded-[6px] border border-[var(--border-strong)] text-[13px] text-[var(--text-muted)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer"
            >
              {t.cancel}
            </button>
            <button
              type="submit"
              disabled={busyId === 'create' || !newName.trim()}
              className="h-10 sm:h-8 px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[13px] font-medium flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              {busyId === 'create' && <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.5} />}
              <span>{t.newProject}</span>
            </button>
          </div>
        </form>
      </ModalShell>

      {/* Import GitHub Dialog */}
      <ModalShell
        open={githubImportOpen}
        onClose={() => setGithubImportOpen(false)}
        busy={busyId === 'import-gh'}
        ariaLabelledBy={ghImportTitleId}
        maxWidthClass="max-w-[460px]"
        className="p-5"
      >
        <h2 id={ghImportTitleId} className="text-[16px] font-semibold text-[var(--text)] mb-3">
          {locale === 'id' ? 'Impor Repositori GitHub' : 'Import GitHub Repository'}
        </h2>
        <form onSubmit={handleImportGitHub} className="space-y-3">
          <div>
            <label htmlFor="gh-repo-url" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
              GitHub Repository URL
            </label>
            <input
              id="gh-repo-url"
              required
              value={ghRepoUrl}
              onChange={(e) => setGhRepoUrl(e.target.value)}
              placeholder="https://github.com/owner/repo"
              className="w-full h-9 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 text-[13px] font-mono text-[var(--text)]"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="gh-branch" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
                Branch ({locale === 'id' ? 'opsional' : 'optional'})
              </label>
              <input
                id="gh-branch"
                value={ghBranch}
                onChange={(e) => setGhBranch(e.target.value)}
                placeholder="main"
                className="w-full h-9 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 text-[13px] font-mono text-[var(--text)]"
              />
            </div>
            <div>
              <label htmlFor="gh-name" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
                {locale === 'id' ? 'Nama proyek' : 'Project name'}
              </label>
              <input
                id="gh-name"
                value={ghProjectName}
                onChange={(e) => setGhProjectName(e.target.value)}
                placeholder="Auto"
                className="w-full h-9 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 text-[13px] text-[var(--text)]"
              />
            </div>
          </div>
          {ghImportError && (
            <div role="alert" className="rounded-[6px] border border-[var(--error)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--error-text)]">
              {ghImportError}
            </div>
          )}
          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={busyId === 'import-gh'}
              onClick={() => setGithubImportOpen(false)}
              className="h-8 px-3 rounded-[6px] border border-[var(--border-strong)] text-[13px] text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
            >
              {t.cancel}
            </button>
            <button
              type="submit"
              disabled={busyId === 'import-gh' || !ghRepoUrl.trim()}
              className="h-8 px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[13px] font-medium flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {busyId === 'import-gh' && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{locale === 'id' ? 'Impor' : 'Import'}</span>
            </button>
          </div>
        </form>
      </ModalShell>

      {/* Delete Project Confirmation */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        locale={locale}
        title={t.confirmDeleteProjectTitle}
        description={t.confirmDeleteProjectBody.replace('{name}', deleteTarget?.name || '')}
        confirmLabel={t.confirmDeleteProjectButton}
        danger
        busy={Boolean(deleteTarget && busyId === deleteTarget.id)}
        error={deleteError}
        onConfirm={() => void handleConfirmDelete()}
        onClose={() => {
          setDeleteError(null);
          setDeleteTarget(null);
        }}
      />
    </main>
  );
}
