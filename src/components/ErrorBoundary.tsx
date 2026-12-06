import { Component, type ErrorInfo, type ReactNode } from 'react';
import type { Locale } from '../types';

interface ErrorBoundaryProps {
  children: ReactNode;
  locale?: Locale;
  resetKey?: string | number | null;
  onReset?: () => void;
  fallbackTitle?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

/**
 * Top-level and view-level React ErrorBoundary preventing uncaught render exceptions
 * from white-screening CARMEN while providing accessible, bilingual recovery controls.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false, errorMessage: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    const raw = error instanceof Error ? error.message : String(error || 'Unexpected UI error');
    return {
      hasError: true,
      errorMessage: raw.slice(0, 240),
    };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[CARMEN UI ErrorBoundary]', error, info.componentStack);
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: '' });
    }
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, errorMessage: '' });
    this.props.onReset?.();
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const isId = this.props.locale
      ? this.props.locale === 'id'
      : typeof document !== 'undefined' && document.documentElement.lang === 'id';
    const title =
      this.props.fallbackTitle ||
      (isId ? 'Terjadi kesalahan pada tampilan antarmuka' : 'Something went wrong in this view');
    const description = isId
      ? 'Komponen mengalami galat tak terduga. Data proyek dan sesi Anda tetap aman di server.'
      : 'A component encountered an unexpected render error. Your project data and session remain safe.';

    return (
      <div
        role="alert"
        className="min-h-[240px] flex-1 flex items-center justify-center p-6 bg-[var(--bg)] text-[var(--text)]"
      >
        <div className="w-full max-w-md rounded-[8px] border border-[var(--border-strong)] bg-[var(--surface)] p-5 space-y-3">
          <h2 className="text-[15px] font-semibold text-[var(--text)]">{title}</h2>
          <p className="text-[13px] text-[var(--text-muted)] leading-relaxed">{description}</p>
          {this.state.errorMessage && (
            <pre className="rounded-[6px] border border-[var(--border)] bg-[var(--bg)] p-2.5 text-[11px] font-mono text-[var(--error-text)] whitespace-pre-wrap break-words overflow-x-auto">
              {this.state.errorMessage}
            </pre>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={this.handleRetry}
              className="h-8 px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[12px] font-medium cursor-pointer"
            >
              {isId ? 'Coba Lagi' : 'Try Again'}
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="h-8 px-3 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text)] text-[12px] font-medium hover:bg-[var(--surface)] cursor-pointer"
            >
              {isId ? 'Muat Ulang Halaman' : 'Reload Page'}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
