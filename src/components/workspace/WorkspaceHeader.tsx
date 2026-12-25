import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  Circle,
  Cpu,
  Download,
  FileText,
  GitBranch,
  History,
  KeyRound,
  Loader2,
  PanelLeft,
  Rocket,
  Search,
} from 'lucide-react';
import type { MutableRefObject, RefObject } from 'react';
import { COPY, formatDateTime } from '../../i18n';
import type { Locale, ProjectVersion } from '../../types';

export type WorkspaceModalKind = 'none' | 'env' | 'rules' | 'deploy' | 'git' | 'workflow';

export interface WorkspaceHeaderProps {
  locale: Locale;
  isMobile: boolean;
  projectName: string;
  versions: ProjectVersion[];
  envVarsCount: number;
  effectiveStatus: 'error' | 'empty' | 'installing' | 'running';
  runtimeLabel: string;
  editingName: boolean;
  nameDraft: string;
  renameSubmittingRef: MutableRefObject<boolean>;
  versionsOpen: boolean;
  projectMenuOpen: boolean;
  versionsMenuRef: RefObject<HTMLDivElement | null>;
  projectMenuRef: RefObject<HTMLDivElement | null>;
  onBackClick: () => void;
  onToggleChatPane: () => void;
  onStartRename: () => void;
  onNameDraftChange: (val: string) => void;
  onCancelRename: () => void;
  onSaveRename: () => Promise<void>;
  onToggleVersionsMenu: () => void;
  onToggleProjectMenu: () => void;
  onRequestRestoreVersion: (versionId: string) => void;
  onExportZip: () => Promise<void>;
  onOpenModal: (modal: WorkspaceModalKind) => void;
  onOpenCommandPalette?: () => void;
  freeSandboxActive?: boolean;
  freeSandboxNetworkEnabled?: boolean;
  freeSandboxOfflineOnly?: boolean;
}

export function WorkspaceHeader({
  locale,
  isMobile,
  projectName,
  versions,
  envVarsCount,
  effectiveStatus,
  runtimeLabel,
  editingName,
  nameDraft,
  renameSubmittingRef,
  versionsOpen,
  projectMenuOpen,
  versionsMenuRef,
  projectMenuRef,
  onBackClick,
  onToggleChatPane,
  onStartRename,
  onNameDraftChange,
  onCancelRename,
  onSaveRename,
  onToggleVersionsMenu,
  onToggleProjectMenu,
  onRequestRestoreVersion,
  onExportZip,
  onOpenModal,
  onOpenCommandPalette,
  freeSandboxActive = false,
  freeSandboxNetworkEnabled = false,
  freeSandboxOfflineOnly = false,
}: WorkspaceHeaderProps) {
  const t = COPY[locale];
  const effectiveNetworkEnabled = !freeSandboxOfflineOnly && freeSandboxNetworkEnabled;

  return (
    <header className="relative z-30 min-h-11 pt-safe px-2 sm:px-3 border-b border-[var(--border)] carmen-glass-bar flex items-center justify-between gap-1.5 sm:gap-3 shrink-0">
      <div className="flex items-center gap-1 sm:gap-2 min-w-0">
        <button
          type="button"
          onClick={onBackClick}
          aria-label={t.backToProjectsAria}
          className="h-8 w-8 sm:h-7 sm:w-7 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-2)] flex items-center justify-center shrink-0 cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" strokeWidth={1.6} />
        </button>

        {!isMobile && (
          <button
            type="button"
            onClick={onToggleChatPane}
            title={t.toggleChatAria}
            aria-label={t.toggleChatAria}
            className="h-7 w-7 rounded-[var(--radius-sm)] border border-[var(--border-strong)] carmen-glass-silver text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] flex items-center justify-center shrink-0 cursor-pointer"
          >
            <PanelLeft className="w-4 h-4" strokeWidth={1.6} />
          </button>
        )}

        {editingName ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void onSaveRename();
            }}
          >
            <input
              autoFocus
              value={nameDraft}
              onChange={(e) => onNameDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  onCancelRename();
                }
              }}
              onBlur={() => {
                if (!renameSubmittingRef.current) {
                  void onSaveRename();
                }
              }}
              aria-label={t.editProjectNameAria}
              className="h-7 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2 text-[13px] font-medium text-[var(--text)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
            />
          </form>
        ) : (
          <button
            type="button"
            onClick={onStartRename}
            title={t.clickToRenameProject}
            className="text-[13px] font-semibold text-[var(--text)] hover:underline truncate max-w-[84px] min-[360px]:max-w-[116px] min-[412px]:max-w-[148px] sm:max-w-[240px] cursor-pointer"
          >
            {projectName}
          </button>
        )}

        {/* Version History Dropdown (accessible on mobile + desktop) */}
        <div className="relative shrink-0" ref={versionsMenuRef}>
          <button
            type="button"
            onClick={onToggleVersionsMenu}
            aria-expanded={versionsOpen}
            aria-haspopup="menu"
            aria-label={t.versionsButtonAria}
            className="h-8 sm:h-7 px-1.5 sm:px-2 rounded-[var(--radius-sm)] border border-[var(--border-strong)] carmen-glass-silver hover:bg-[var(--surface-hover)] text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] flex items-center gap-1 whitespace-nowrap cursor-pointer"
          >
            <History className="w-3.5 h-3.5" strokeWidth={1.55} />
            <span className="font-mono tabular-nums">v{versions.length}</span>
            <ChevronDown className="w-3 h-3 hidden min-[375px]:inline" strokeWidth={1.55} />
          </button>

          {versionsOpen && (
            <div
              role="menu"
              aria-label={t.versions}
              className="fixed left-3 right-3 top-12 sm:absolute sm:left-0 sm:right-auto sm:top-9 sm:w-[300px] z-40 rounded-[var(--radius-md)] border border-[var(--border-strong)] carmen-glass p-1.5 space-y-0.5"
              style={{ boxShadow: 'var(--shadow-float)' }}
            >
              <div className="px-2 py-1 text-[12px] font-medium text-[var(--text-muted)]">{t.versions}</div>
              <div className="max-h-60 overflow-y-auto">
                {versions.map((ver) => (
                  <div
                    key={ver.id}
                    className="px-2 py-1.5 rounded-[var(--radius-sm)] hover:bg-[var(--surface-2)] flex items-center justify-between gap-2 text-[12px]"
                  >
                    <div className="min-w-0">
                      <div className="text-[var(--text)] truncate">{ver.label}</div>
                      <div className="text-[12px] font-mono text-[var(--text-muted)] tabular-nums">
                        {formatDateTime(ver.createdAt, locale)} · {ver.fileCount} file
                      </div>
                    </div>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => onRequestRestoreVersion(ver.id)}
                      className="h-7 px-2 rounded-[var(--radius-sm)] border border-[var(--border-strong)] carmen-glass-silver text-[12px] text-[var(--text)] shrink-0 cursor-pointer"
                    >
                      {t.restoreConfirmButton}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Runtime status indicator */}
        <div className="hidden md:flex items-center gap-1.5 text-[12px] pl-1 shrink-0">
          {effectiveStatus === 'installing' ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-text)]" strokeWidth={1.6} />
          ) : effectiveStatus === 'error' ? (
            <AlertCircle className="w-3.5 h-3.5 text-[var(--error-text)]" strokeWidth={1.6} />
          ) : effectiveStatus === 'empty' ? (
            <Circle className="w-3.5 h-3.5 text-[var(--text-muted)]" strokeWidth={1.6} />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 text-[var(--success-text)]" strokeWidth={1.6} />
          )}
          <span className={effectiveStatus === 'error' ? 'text-[var(--error-text)]' : 'text-[var(--text-muted)]'}>
            {runtimeLabel}
          </span>
        </div>

        {freeSandboxActive && (
          <button
            type="button"
            onClick={() => onOpenModal('rules')}
            title={t.sandboxNetworkTitle}
            className="flex items-center gap-1 h-6 px-2 rounded-full border border-[var(--border-strong)] bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-[11px] font-medium whitespace-nowrap cursor-pointer shrink-0"
          >
            <span className="text-[var(--accent-text)]">{t.sandboxFreeContainerBadge}</span>
            <span className="text-[var(--text-muted)]">·</span>
            <span
              className={
                effectiveNetworkEnabled ? 'text-[var(--warning-text)]' : 'text-[var(--text-muted)]'
              }
            >
              {effectiveNetworkEnabled ? t.sandboxNetworkOnBadge : t.sandboxNetworkOffBadge}
            </span>
          </button>
        )}
      </div>

      {/* Right Actions */}
      <div className="flex items-center gap-1 sm:gap-2 shrink-0">
        {onOpenCommandPalette && (
          <button
            type="button"
            onClick={onOpenCommandPalette}
            title={locale === 'id' ? 'Palet Perintah (Ctrl+K / ⌘K)' : 'Command Palette (Ctrl+K / ⌘K)'}
            aria-label={locale === 'id' ? 'Buka palet perintah' : 'Open command palette'}
            className="h-8 sm:h-7 px-2 rounded-[var(--radius-sm)] border border-[var(--border-strong)] carmen-glass-silver hover:bg-[var(--surface-hover)] text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <Search className="w-3.5 h-3.5" strokeWidth={1.6} />
            <span className="hidden md:inline font-mono text-[11px]">⌘K</span>
          </button>
        )}
        <div className="relative" ref={projectMenuRef}>
          <button
            type="button"
            onClick={onToggleProjectMenu}
            aria-expanded={projectMenuOpen}
            aria-haspopup="menu"
            className="h-8 sm:h-7 px-2 sm:px-2.5 rounded-[var(--radius-sm)] border border-[var(--border-strong)] carmen-glass-silver hover:bg-[var(--surface-hover)] text-[12px] font-medium text-[var(--text)] flex items-center gap-1 whitespace-nowrap cursor-pointer"
          >
            <span>{t.projectMenu}</span>
            <ChevronDown className="w-3.5 h-3.5 text-[var(--text-muted)]" strokeWidth={1.55} />
          </button>

          {projectMenuOpen && (
            <div
              role="menu"
              aria-label={t.projectMenu}
              className="absolute right-0 top-9 z-40 w-[min(220px,calc(100vw-24px))] rounded-[var(--radius-md)] border border-[var(--border-strong)] carmen-glass p-1 space-y-0.5 text-[12px]"
              style={{ boxShadow: 'var(--shadow-float)' }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => void onExportZip()}
                className="w-full px-2.5 h-8 rounded-[var(--radius-sm)] hover:bg-[var(--surface-2)] text-[var(--text)] flex items-center gap-2 text-left cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[var(--text-muted)]" strokeWidth={1.55} />
                <span>{t.exportZip}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => onOpenModal('env')}
                className="w-full px-2.5 h-8 rounded-[var(--radius-sm)] hover:bg-[var(--surface-2)] text-[var(--text)] flex items-center gap-2 text-left cursor-pointer"
              >
                <KeyRound className="w-3.5 h-3.5 text-[var(--text-muted)]" strokeWidth={1.55} />
                <span>
                  {t.envVars} ({envVarsCount})
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => onOpenModal('git')}
                className="w-full px-2.5 h-8 rounded-[var(--radius-sm)] hover:bg-[var(--surface-2)] text-[var(--text)] flex items-center gap-2 text-left cursor-pointer"
              >
                <GitBranch className="w-3.5 h-3.5 text-[var(--text-muted)]" strokeWidth={1.55} />
                <span>Git &amp; GitHub</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => onOpenModal('workflow')}
                className="w-full px-2.5 h-8 rounded-[var(--radius-sm)] hover:bg-[var(--surface-2)] text-[var(--text)] flex items-center gap-2 text-left cursor-pointer"
              >
                <Cpu className="w-3.5 h-3.5 text-[var(--text-muted)]" strokeWidth={1.55} />
                <span>Workflows &amp; AST</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => onOpenModal('rules')}
                className="w-full px-2.5 h-8 rounded-[var(--radius-sm)] hover:bg-[var(--surface-2)] text-[var(--text)] flex items-center gap-2 text-left cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5 text-[var(--text-muted)]" strokeWidth={1.55} />
                <span>{t.projectRules}</span>
              </button>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => onOpenModal('git')}
          title="Git & GitHub"
          className="hidden sm:flex h-7 px-2 rounded-[var(--radius-sm)] border border-[var(--border-strong)] carmen-glass-silver hover:bg-[var(--surface-hover)] text-[12px] font-medium text-[var(--text)] items-center gap-1 whitespace-nowrap cursor-pointer"
        >
          <GitBranch className="w-3.5 h-3.5 text-[var(--text-muted)]" strokeWidth={1.55} />
          <span>Git</span>
        </button>

        <button
          type="button"
          onClick={() => onOpenModal('deploy')}
          className="h-8 sm:h-7 px-2 sm:px-3 rounded-[var(--radius-sm)] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium flex items-center gap-1 sm:gap-1.5 whitespace-nowrap cursor-pointer shadow-[var(--shadow-xs)]"
        >
          <Rocket className="w-3.5 h-3.5" strokeWidth={1.55} />
          <span>{t.deploy}</span>
        </button>
      </div>
    </header>
  );
}
