import {
  Camera,
  ExternalLink,
  Loader2,
  Monitor,
  MousePointerClick,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Tablet,
} from 'lucide-react';
import { COPY } from '../../i18n';
import type { PreviewLifecycleStage } from '../../lib/previewState';
import type { BrowserVerificationReport, Locale } from '../../types';

export type ViewportPreset = 'desktop' | 'tablet' | 'mobile';

interface PreviewToolbarProps {
  projectId: string;
  locale: Locale;
  previewBasePath: string;
  lifecycleState: 'active' | 'sleeping' | 'waking';
  stage: PreviewLifecycleStage;
  isEmptyApp: boolean;
  effectiveInstalling: boolean;
  verifyingBrowser: boolean;
  verifyReport: BrowserVerificationReport | null;
  canInspect: boolean;
  inspectMode: boolean;
  canCaptureScreenshot: boolean;
  supportsVision: boolean;
  capturingScreenshot: boolean;
  viewport: ViewportPreset;
  onRefresh: () => void;
  onVerifyBrowser: () => void;
  onToggleInspect: () => void;
  onCaptureScreenshot: () => void;
  onViewportChange: (viewport: ViewportPreset) => void;
  onOpenNewTab: () => void;
}

export function PreviewToolbar({
  projectId,
  locale,
  previewBasePath,
  lifecycleState,
  stage,
  isEmptyApp,
  effectiveInstalling,
  verifyingBrowser,
  verifyReport,
  canInspect,
  inspectMode,
  canCaptureScreenshot,
  supportsVision,
  capturingScreenshot,
  viewport,
  onRefresh,
  onVerifyBrowser,
  onToggleInspect,
  onCaptureScreenshot,
  onViewportChange,
  onOpenNewTab,
}: PreviewToolbarProps) {
  const t = COPY[locale];

  return (
    <div className="h-10 sm:h-9 px-2.5 sm:px-3 border-b border-[var(--border)] carmen-glass-bar flex items-center justify-between gap-2 shrink-0">
      <div className="flex items-center gap-1.5 min-w-0">
        <button
          type="button"
          onClick={onRefresh}
          aria-label={t.refreshPreviewAria}
          title={t.refreshPreviewTitle}
          className="h-8 w-8 sm:h-7 sm:w-7 rounded-[6px] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-2)] flex items-center justify-center shrink-0 cursor-pointer"
        >
          <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.5} />
        </button>
        <div
          title={t.previewIsolationTooltip}
          className="h-7 px-2 sm:px-2.5 rounded-[6px] border border-[var(--border-strong)] carmen-glass-silver text-[12px] font-mono text-[var(--text-muted)] flex items-center gap-1.5 truncate max-w-[200px] sm:max-w-[320px]"
        >
          <ShieldCheck className="w-3.5 h-3.5 text-[var(--success-text)] shrink-0" strokeWidth={1.5} />
          <span className="truncate">/preview/{projectId}/</span>
        </div>
        {lifecycleState === 'sleeping' && (
          <span className="hidden md:inline-flex h-6 px-2 items-center rounded-[4px] border border-[var(--border)] carmen-glass-silver text-[11px] text-[var(--text-muted)]">
            {t.previewSleepingBadge}
          </span>
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {!isEmptyApp && !effectiveInstalling && (
          <button
            type="button"
            disabled={verifyingBrowser}
            aria-label={locale === 'id' ? 'Uji Browser' : 'Verify App'}
            onClick={onVerifyBrowser}
            title={
              locale === 'id'
                ? 'Uji aplikasi secara terisolasi di Headless Chromium (console, pageerror, blank root, responsif)'
                : 'Verify app in isolated Headless Chromium (console, pageerror, blank root, responsive)'
            }
            className={`h-7 px-2 rounded-[6px] border text-[12px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
              verifyReport?.status === 'PASS'
                ? 'border-[var(--success)] carmen-glass-silver text-[var(--success-text)]'
                : verifyReport?.status === 'FAIL'
                  ? 'border-[var(--error)] carmen-glass-silver text-[var(--error-text)]'
                  : 'border-[var(--border-strong)] carmen-glass-silver text-[var(--text-muted)] hover:text-[var(--text)]'
            }`}
          >
            {verifyingBrowser ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.6} />
            ) : (
              <ShieldCheck className="w-3.5 h-3.5" strokeWidth={1.6} />
            )}
            <span className="hidden md:inline">
              {locale === 'id' ? 'Uji Browser' : 'Verify App'}
            </span>
          </button>
        )}
        {canInspect && stage === 'ready' && !isEmptyApp && (
          <button
            type="button"
            aria-pressed={inspectMode}
            aria-label={locale === 'id' ? 'Inspeksi elemen visual' : 'Inspect visual element'}
            onClick={onToggleInspect}
            title={locale === 'id' ? 'Pilih elemen di pratinjau untuk edit visual' : 'Select element in preview for visual editing'}
            className={`h-7 px-2 rounded-[6px] border text-[12px] font-medium flex items-center gap-1.5 cursor-pointer ${
              inspectMode
                ? 'border-[var(--accent)] bg-[var(--accent)] text-white'
                : 'border-[var(--border-strong)] carmen-glass-silver text-[var(--text-muted)] hover:text-[var(--text)]'
            }`}
          >
            <MousePointerClick className="w-3.5 h-3.5" strokeWidth={1.6} />
            <span className="hidden md:inline">{locale === 'id' ? 'Inspeksi' : 'Inspect'}</span>
          </button>
        )}
        {canCaptureScreenshot && stage === 'ready' && !isEmptyApp && (
          <button
            type="button"
            aria-disabled={!supportsVision}
            aria-label={t.capturePreviewLabel}
            disabled={capturingScreenshot}
            onClick={onCaptureScreenshot}
            title={supportsVision ? t.capturePreviewTitle : t.capturePreviewNoVision}
            className={`h-7 px-2 rounded-[6px] border text-[12px] font-medium flex items-center gap-1.5 ${
              supportsVision
                ? 'border-[var(--border-strong)] carmen-glass-silver text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer disabled:opacity-50'
                : 'border-[var(--border)] carmen-glass-silver text-[var(--text-muted)] opacity-55 cursor-not-allowed'
            }`}
          >
            {capturingScreenshot ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.6} />
            ) : (
              <Camera className="w-3.5 h-3.5" strokeWidth={1.6} />
            )}
            <span className="hidden md:inline">{t.capturePreviewLabel}</span>
          </button>
        )}
        <div
          role="group"
          aria-label={t.previewViewportAria}
          className="hidden sm:inline-flex items-center rounded-[6px] border border-[var(--border-strong)] carmen-glass-silver p-0.5"
        >
          {(
            [
              ['desktop', Monitor, 'Desktop'],
              ['tablet', Tablet, 'Tablet'],
              ['mobile', Smartphone, 'Mobile'],
            ] as const
          ).map(([id, Icon, label]) => (
            <button
              key={id}
              type="button"
              aria-label={label}
              title={label}
              aria-pressed={viewport === id}
              onClick={() => onViewportChange(id)}
              className={`h-7 w-7 rounded-[6px] flex items-center justify-center cursor-pointer ${
                viewport === id
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text)] border border-transparent'
              }`}
            >
              <Icon className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          ))}
        </div>

        <a
          href={previewBasePath}
          target="_blank"
          rel="noopener noreferrer"
          onClick={onOpenNewTab}
          aria-label={t.openPreviewNewTabAria}
          title={t.openPreviewNewTabTitle}
          className="h-8 w-8 sm:h-7 sm:w-7 rounded-[6px] text-[var(--text-muted)] hover:text-[var(--text)] hover:bg-[var(--surface-2)] flex items-center justify-center"
        >
          <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.5} />
        </a>
      </div>
    </div>
  );
}
