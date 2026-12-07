import {
  Activity,
  Code2,
  Columns2,
  Cpu,
  Database,
  Download,
  Eye,
  FileCode,
  FileText,
  GitBranch,
  KeyRound,
  Maximize2,
  PanelLeft,
  Rocket,
  Search,
  Settings,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Locale, ProjectFile } from '../../types';

export type CommandPaletteActionId =
  | 'tab:preview'
  | 'tab:code'
  | 'tab:terminal'
  | 'tab:database'
  | 'tab:activity'
  | 'layout:split'
  | 'layout:wide-chat'
  | 'layout:focus-workspace'
  | 'toggle:chat'
  | 'modal:env'
  | 'modal:rules'
  | 'modal:git'
  | 'modal:workflow'
  | 'modal:deploy'
  | 'action:export-zip'
  | 'action:settings';

interface CommandPaletteProps {
  open: boolean;
  locale: Locale;
  files: ProjectFile[];
  onClose: () => void;
  onSelectFile: (filePath: string) => void;
  onSelectAction: (action: CommandPaletteActionId) => void;
}

interface PaletteItem {
  id: string;
  group: 'action' | 'file';
  label: string;
  subtitle?: string;
  shortcut?: string;
  keywords: string;
  icon: typeof Search;
  onRun: () => void;
}

export function CommandPalette(props: CommandPaletteProps) {
  if (!props.open) return null;
  return <CommandPaletteDialog {...props} />;
}

function CommandPaletteDialog({
  locale,
  files,
  onClose,
  onSelectFile,
  onSelectAction,
}: CommandPaletteProps) {
  const isId = locale === 'id';
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const allItems = useMemo<PaletteItem[]>(() => {
    const runAction = (id: CommandPaletteActionId) => {
      onClose();
      onSelectAction(id);
    };

    const actions: PaletteItem[] = [
      {
        id: 'act-preview',
        group: 'action',
        label: isId ? 'Buka Tab Pratinjau' : 'Switch to Preview Tab',
        subtitle: isId ? 'Tampilan live aplikasi' : 'Live application preview',
        keywords: 'preview pratinjau live tab',
        icon: Eye,
        onRun: () => runAction('tab:preview'),
      },
      {
        id: 'act-code',
        group: 'action',
        label: isId ? 'Buka Tab Kode (Editor)' : 'Switch to Code Editor',
        subtitle: isId ? 'Editor Monaco & Explorer file' : 'Monaco editor & file explorer',
        keywords: 'code kode editor monaco files',
        icon: Code2,
        onRun: () => runAction('tab:code'),
      },
      {
        id: 'act-terminal',
        group: 'action',
        label: isId ? 'Buka Tab Terminal' : 'Switch to Terminal',
        subtitle: isId ? 'Jalankan perintah & kelola backend' : 'Run commands & manage backend',
        keywords: 'terminal shell console command npm',
        icon: TerminalIcon,
        onRun: () => runAction('tab:terminal'),
      },
      {
        id: 'act-database',
        group: 'action',
        label: isId ? 'Buka Inspektor Database' : 'Switch to Database Inspector',
        subtitle: isId ? 'Lihat tabel & status isolasi DB' : 'Inspect tables & DB isolation status',
        keywords: 'database sql postgres sqlite tables',
        icon: Database,
        onRun: () => runAction('tab:database'),
      },
      {
        id: 'act-activity',
        group: 'action',
        label: isId ? 'Buka Tab Aktivitas' : 'Switch to Activity Log',
        subtitle: isId ? 'Riwayat versi & deployment' : 'Version & deployment history',
        keywords: 'activity log history versions',
        icon: Activity,
        onRun: () => runAction('tab:activity'),
      },
      {
        id: 'act-layout-split',
        group: 'action',
        label: isId ? 'Layout: Split Seimbang (30 / 70)' : 'Layout: Balanced Split (30 / 70)',
        subtitle: isId ? 'Chat AI 30% & Workspace 70%' : 'AI Chat 30% & Workspace 70%',
        keywords: 'layout split balanced default reset',
        icon: Columns2,
        onRun: () => runAction('layout:split'),
      },
      {
        id: 'act-layout-wide',
        group: 'action',
        label: isId ? 'Layout: Chat Lebar (42 / 58)' : 'Layout: Wide AI Chat (42 / 58)',
        subtitle: isId ? 'Perlebar panel chat AI' : 'Expand AI chat workspace',
        keywords: 'layout wide chat ai split',
        icon: PanelLeft,
        onRun: () => runAction('layout:wide-chat'),
      },
      {
        id: 'act-layout-focus',
        group: 'action',
        label: isId ? 'Layout: Fokus Penuh Workspace' : 'Layout: Focus Full Workspace',
        subtitle: isId ? 'Sembunyikan panel chat AI' : 'Hide AI chat sidebar for full width',
        keywords: 'layout focus full zen maximize hide chat',
        icon: Maximize2,
        onRun: () => runAction('layout:focus-workspace'),
      },
      {
        id: 'act-toggle-chat',
        group: 'action',
        label: isId ? 'Tampilkan / Sembunyikan Panel Chat AI' : 'Toggle AI Chat Panel',
        keywords: 'toggle chat sidebar panel ai',
        icon: PanelLeft,
        onRun: () => runAction('toggle:chat'),
      },
      {
        id: 'act-git',
        group: 'action',
        label: isId ? 'Buka Git & Version Control' : 'Open Git & Version Control',
        keywords: 'git commit branch diff github push',
        icon: GitBranch,
        onRun: () => runAction('modal:git'),
      },
      {
        id: 'act-workflow',
        group: 'action',
        label: isId ? 'Buka Engineering Workflow' : 'Open Engineering Workflows',
        keywords: 'workflow pipeline tasks plan autonomous',
        icon: Cpu,
        onRun: () => runAction('modal:workflow'),
      },
      {
        id: 'act-deploy',
        group: 'action',
        label: isId ? 'Deploy Proyek' : 'Deploy Project',
        keywords: 'deploy publish vercel netlify cloudflare',
        icon: Rocket,
        onRun: () => runAction('modal:deploy'),
      },
      {
        id: 'act-env',
        group: 'action',
        label: isId ? 'Kelola Environment Variables' : 'Manage Environment Variables',
        keywords: 'env environment secrets variables keys',
        icon: KeyRound,
        onRun: () => runAction('modal:env'),
      },
      {
        id: 'act-rules',
        group: 'action',
        label: isId ? 'Aturan Proyek (Project Rules)' : 'Edit Project Rules',
        keywords: 'rules prompt instructions guidelines',
        icon: FileText,
        onRun: () => runAction('modal:rules'),
      },
      {
        id: 'act-export',
        group: 'action',
        label: isId ? 'Ekspor Proyek ke ZIP' : 'Export Project as ZIP',
        keywords: 'export download zip archive',
        icon: Download,
        onRun: () => runAction('action:export-zip'),
      },
      {
        id: 'act-settings',
        group: 'action',
        label: isId ? 'Pengaturan Provider & Model AI' : 'AI Provider & Model Settings',
        keywords: 'settings provider api key ollama model',
        icon: Settings,
        onRun: () => runAction('action:settings'),
      },
    ];

    const fileItems: PaletteItem[] = files.map((file) => ({
      id: `file:${file.path}`,
      group: 'file',
      label: file.path,
      subtitle: isId ? 'Buka di Editor Kode' : 'Open in Code Editor',
      keywords: `file ${file.path.toLowerCase()}`,
      icon: FileCode,
      onRun: () => {
        onClose();
        onSelectFile(file.path);
      },
    }));

    return [...actions, ...fileItems];
  }, [files, isId, onClose, onSelectAction, onSelectFile]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      // Show top actions + first 12 files by default
      const actions = allItems.filter((item) => item.group === 'action');
      const topFiles = allItems.filter((item) => item.group === 'file').slice(0, 12);
      return [...actions, ...topFiles];
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    return allItems
      .filter((item) => {
        const haystack = `${item.label} ${item.subtitle ?? ''} ${item.keywords}`.toLowerCase();
        return tokens.every((tok) => haystack.includes(tok));
      })
      .slice(0, 40);
  }, [allItems, query]);

  const boundedIndex = filtered.length === 0 ? 0 : Math.min(selectedIndex, filtered.length - 1);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isId ? 'Palet Perintah Workspace' : 'Workspace Command Palette'}
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] px-3 bg-black/55 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-[560px] rounded-[var(--radius-md)] border border-[var(--border-strong)] bg-[var(--surface)] overflow-hidden flex flex-col max-h-[70vh]"
        style={{ boxShadow: 'var(--shadow-float)' }}
      >
        <div className="px-3 h-11 border-b border-[var(--border)] flex items-center gap-2.5 shrink-0">
          <Search className="w-4 h-4 text-[var(--text-muted)] shrink-0" strokeWidth={1.6} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (filtered.length > 0) setSelectedIndex((i) => (i + 1) % filtered.length);
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (filtered.length > 0) setSelectedIndex((i) => (i - 1 + filtered.length) % filtered.length);
              } else if (e.key === 'Enter') {
                e.preventDefault();
                const target = filtered[boundedIndex];
                if (target) target.onRun();
              }
            }}
            placeholder={
              isId
                ? 'Cari file atau jalankan perintah (ketik nama file, layout, git, deploy...)'
                : 'Jump to file or run a command (type filename, layout, git, deploy...)'
            }
            aria-label={isId ? 'Cari perintah atau file' : 'Search commands or files'}
            className="flex-1 bg-transparent text-[13px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label={isId ? 'Tutup palet perintah' : 'Close command palette'}
            className="h-7 w-7 rounded-[6px] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-2)] flex items-center justify-center cursor-pointer"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.6} />
          </button>
        </div>

        <div
          role="listbox"
          aria-label={isId ? 'Hasil palet perintah' : 'Command palette results'}
          className="flex-1 overflow-y-auto p-1.5 space-y-0.5"
        >
          {filtered.length === 0 ? (
            <div className="px-3 py-8 text-center text-[13px] text-[var(--text-muted)]">
              {isId ? 'Tidak ada file atau perintah yang cocok.' : 'No matching files or commands.'}
            </div>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const isSelected = idx === boundedIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={item.onRun}
                  className={`w-full px-2.5 py-2 rounded-[var(--radius-sm)] flex items-center justify-between gap-2 text-left cursor-pointer ${
                    isSelected
                      ? 'bg-[var(--surface-2)] text-[var(--text)]'
                      : 'text-[var(--text-muted)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Icon className="w-4 h-4 shrink-0 text-[var(--text-muted)]" strokeWidth={1.6} />
                    <span className="min-w-0">
                      <span className={`block text-[13px] truncate ${item.group === 'file' ? 'font-mono' : 'font-medium'} text-[var(--text)]`}>
                        {item.label}
                      </span>
                      {item.subtitle && (
                        <span className="block text-[11px] text-[var(--text-muted)] truncate">{item.subtitle}</span>
                      )}
                    </span>
                  </span>
                  <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded border border-[var(--border)] text-[var(--text-muted)] shrink-0">
                    {item.group === 'file' ? (isId ? 'File' : 'File') : isId ? 'Aksi' : 'Action'}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="px-3 py-1.5 border-t border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-between text-[11px] text-[var(--text-muted)] shrink-0">
          <span>↑↓ {isId ? 'Navigasi' : 'Navigate'} · ↵ {isId ? 'Pilih' : 'Select'} · Esc {isId ? 'Tutup' : 'Close'}</span>
          <span className="font-mono">⌘K / Ctrl+K</span>
        </div>
      </div>
    </div>
  );
}
