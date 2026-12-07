import { Wrench, X } from 'lucide-react';
import { COPY } from '../../i18n';
import type { BrowserVerificationReport, Locale } from '../../types';

interface BrowserVerifyPanelProps {
  locale: Locale;
  verifyReport: BrowserVerificationReport | null;
  verifyError: string | null;
  onFixWithAi: (details: string) => void;
  onClose: () => void;
}

export function BrowserVerifyPanel({
  locale,
  verifyReport,
  verifyError,
  onFixWithAi,
  onClose,
}: BrowserVerifyPanelProps) {
  const t = COPY[locale];

  if (!verifyReport && !verifyError) {
    return null;
  }

  return (
    <div
      role={verifyReport?.status === 'FAIL' || verifyError ? 'alert' : 'status'}
      className={`px-3 py-2 border-b text-[12px] shrink-0 space-y-1.5 ${
        verifyError || verifyReport?.status === 'FAIL'
          ? 'border-[var(--error)] bg-[var(--surface)]'
          : verifyReport?.status === 'BLOCKED'
            ? 'border-[var(--warning)] bg-[var(--surface-2)]'
            : 'border-[var(--success)] bg-[var(--surface-2)]'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-semibold border shrink-0 ${
              verifyError || verifyReport?.status === 'FAIL'
                ? 'border-[var(--error)] text-[var(--error-text)]'
                : verifyReport?.status === 'BLOCKED'
                  ? 'border-[var(--warning)] text-[var(--warning-text)]'
                  : 'border-[var(--success)] text-[var(--success-text)]'
            }`}
          >
            {verifyError ? 'ERROR' : verifyReport?.status}
          </span>
          <span className="text-[var(--text)] truncate">
            {verifyError || verifyReport?.summary}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {verifyReport?.status === 'FAIL' && (
            <button
              type="button"
              onClick={() => {
                const details = [
                  verifyReport.summary,
                  ...verifyReport.pageErrors.map((e) => `pageerror: ${e}`),
                  ...verifyReport.consoleErrors.map((e) => `console.error: ${e}`),
                  ...verifyReport.failedRequests.map((r) => `HTTP ${r.status} ${r.url}`),
                ].join('\n');
                onFixWithAi(details);
              }}
              className="h-6 px-2 rounded-[5px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer"
            >
              <Wrench className="w-3 h-3" strokeWidth={1.6} />
              <span>{t.fixWithAi}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label={t.close}
            className="h-6 w-6 rounded text-[var(--text-muted)] hover:text-[var(--text)] flex items-center justify-center cursor-pointer"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
        </div>
      </div>
      {verifyReport && verifyReport.checks.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
          {verifyReport.checks.map((c) => (
            <span
              key={c.name}
              title={c.detail}
              className={`px-1.5 py-0.5 rounded border ${
                c.status === 'PASS'
                  ? 'border-[var(--border)] text-[var(--success-text)] bg-[var(--bg)]'
                  : c.status === 'WARN'
                    ? 'border-[var(--warning)] text-[var(--warning-text)] bg-[var(--bg)]'
                    : 'border-[var(--error)] text-[var(--error-text)] bg-[var(--bg)]'
              }`}
            >
              {c.name}: {c.status}
            </span>
          ))}
          <span className="text-[var(--text-muted)]">{verifyReport.durationMs}ms</span>
        </div>
      )}
    </div>
  );
}
