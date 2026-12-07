import { Sparkles, X } from 'lucide-react';
import { COPY } from '../../i18n';
import type { Locale, VisualSelectedElement } from '../../types';

interface VisualInspectorPanelProps {
  locale: Locale;
  selectedElement: VisualSelectedElement;
  editTextDraft: string;
  editClassDraft: string;
  applyingVisualEdit: boolean;
  visualEditFeedback: string | null;
  canApplyDirectEdit: boolean;
  onTextDraftChange: (value: string) => void;
  onClassDraftChange: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  onVisualEditWithAi?: (element: VisualSelectedElement) => void;
  onClose: () => void;
}

export function VisualInspectorPanel({
  locale,
  selectedElement,
  editTextDraft,
  editClassDraft,
  applyingVisualEdit,
  visualEditFeedback,
  canApplyDirectEdit,
  onTextDraftChange,
  onClassDraftChange,
  onSubmit,
  onVisualEditWithAi,
  onClose,
}: VisualInspectorPanelProps) {
  const t = COPY[locale];

  return (
    <form
      onSubmit={onSubmit}
      className="px-3 py-2 border-b border-[var(--border-strong)] bg-[var(--surface-2)] space-y-2 text-[12px] shrink-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="px-1.5 py-0.5 rounded bg-[var(--accent)] text-white font-mono text-[11px] shrink-0">
            &lt;{selectedElement.tagName}&gt;
          </span>
          <span className="font-mono text-[11px] text-[var(--text-muted)] truncate">
            {selectedElement.selector}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {onVisualEditWithAi && (
            <button
              type="button"
              onClick={() => onVisualEditWithAi(selectedElement)}
              className="h-7 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] hover:bg-[var(--bg)] text-[11px] font-medium text-[var(--text)] flex items-center gap-1 cursor-pointer"
            >
              <Sparkles className="w-3 h-3 text-[var(--accent-text)]" />
              <span>{locale === 'id' ? 'Edit dengan AI' : 'Edit with AI'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label={t.close}
            className="h-7 w-7 rounded-[6px] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {selectedElement.computedStyles && (
        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
          {selectedElement.computedStyles.color && (
            <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)]">
              color: {selectedElement.computedStyles.color}
            </span>
          )}
          {selectedElement.computedStyles.backgroundColor && (
            <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)]">
              bg: {selectedElement.computedStyles.backgroundColor}
            </span>
          )}
          {selectedElement.computedStyles.fontSize && (
            <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)]">
              font: {selectedElement.computedStyles.fontSize}
            </span>
          )}
          {selectedElement.computedStyles.padding && (
            <span className="px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--bg)]">
              pad: {selectedElement.computedStyles.padding}
            </span>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
        <input
          type="text"
          aria-label={locale === 'id' ? 'Teks elemen' : 'Element text'}
          value={editTextDraft}
          onChange={(e) => onTextDraftChange(e.target.value)}
          placeholder={locale === 'id' ? 'Teks elemen...' : 'Element text...'}
          className="sm:col-span-2 h-7 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[12px] text-[var(--text)]"
        />
        <input
          type="text"
          aria-label={locale === 'id' ? 'Kelas CSS / Tailwind' : 'CSS / Tailwind classes'}
          value={editClassDraft}
          onChange={(e) => onClassDraftChange(e.target.value)}
          placeholder="className / Tailwind classes..."
          className="sm:col-span-2 h-7 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg)] text-[12px] font-mono text-[var(--text)]"
        />
        <button
          type="submit"
          disabled={
            applyingVisualEdit ||
            !canApplyDirectEdit ||
            (editTextDraft === selectedElement.text && editClassDraft === selectedElement.className)
          }
          className="h-7 px-2.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium cursor-pointer disabled:opacity-40"
        >
          {applyingVisualEdit ? '...' : locale === 'id' ? 'Simpan ke Kode' : 'Sync to Code'}
        </button>
      </div>
      {visualEditFeedback && (
        <div className="text-[11px] text-[var(--text-muted)]">{visualEditFeedback}</div>
      )}
    </form>
  );
}
