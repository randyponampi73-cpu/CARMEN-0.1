import { Activity, Code2, Database, Eye, MessageSquare } from 'lucide-react';
import { COPY } from '../../i18n';
import type { Locale } from '../../types';

export type WorkspaceMobileTab = 'chat' | 'preview' | 'code' | 'database' | 'activity';

interface WorkspaceMobileNavProps {
  locale: Locale;
  activeTab: WorkspaceMobileTab;
  onSelectTab: (tab: WorkspaceMobileTab) => void;
}

export function WorkspaceMobileNav({ locale, activeTab, onSelectTab }: WorkspaceMobileNavProps) {
  const t = COPY[locale];
  const items: Array<[WorkspaceMobileTab, typeof MessageSquare, string]> = [
    ['chat', MessageSquare, 'Chat'],
    ['preview', Eye, t.preview],
    ['code', Code2, t.code],
    ['database', Database, 'Data'],
    ['activity', Activity, t.activity],
  ];

  return (
    <nav
      aria-label={t.mobileNavAria}
      className="border-t border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur-sm grid grid-cols-5 shrink-0 pb-safe"
    >
      {items.map(([id, Icon, label]) => {
        const active = activeTab === id;
        return (
          <button
            key={id}
            type="button"
            onClick={() => onSelectTab(id)}
            aria-current={active ? 'page' : undefined}
            className={`relative min-h-[52px] px-1 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium cursor-pointer transition-colors ${
              active ? 'text-[var(--accent-text)] font-semibold' : 'text-[var(--text-muted)]'
            }`}
          >
            {active && (
              <span
                className="absolute top-0 inset-x-3 h-[2px] bg-[var(--accent)] rounded-b-full"
                aria-hidden="true"
              />
            )}
            <span
              className={`w-8 h-6 rounded-full flex items-center justify-center transition-colors ${
                active ? 'bg-[var(--accent-soft)]' : ''
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" strokeWidth={active ? 2 : 1.55} />
            </span>
            <span className="truncate max-w-full">{label}</span>
          </button>
        );
      })}
    </nav>
  );
}
