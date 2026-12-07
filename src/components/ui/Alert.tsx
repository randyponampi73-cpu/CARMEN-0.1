import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import type { ReactNode } from 'react';

export type AlertTone = 'info' | 'success' | 'warning' | 'error';

export interface AlertProps {
  tone?: AlertTone;
  title?: string;
  children: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  className?: string;
}

const TONE_STYLES: Record<AlertTone, { box: string; icon: typeof Info; role: 'alert' | 'status' }> = {
  info: {
    box: 'border-[var(--info)]/35 bg-[var(--info-soft)] text-[var(--info-text)]',
    icon: Info,
    role: 'status',
  },
  success: {
    box: 'border-[var(--success)]/35 bg-[var(--success-soft)] text-[var(--success-text)]',
    icon: CheckCircle2,
    role: 'status',
  },
  warning: {
    box: 'border-[var(--warning)]/35 bg-[var(--warning-soft)] text-[var(--warning-text)]',
    icon: AlertTriangle,
    role: 'status',
  },
  error: {
    box: 'border-[var(--error)]/45 bg-[var(--error-soft)] text-[var(--error-text)]',
    icon: AlertCircle,
    role: 'alert',
  },
};

export function Alert({
  tone = 'info',
  title,
  children,
  action,
  onDismiss,
  className = '',
}: AlertProps) {
  const cfg = TONE_STYLES[tone];
  const Icon = cfg.icon;
  return (
    <div
      role={cfg.role}
      className={`flex items-start gap-2.5 rounded-[var(--radius-md)] border px-3.5 py-2.5 text-[12.5px] leading-relaxed ${cfg.box} ${className}`}
    >
      <Icon className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.7} aria-hidden="true" />
      <div className="flex-1 min-w-0 space-y-0.5">
        {title && <div className="font-semibold text-[var(--text)]">{title}</div>}
        <div>{children}</div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 shrink-0 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" strokeWidth={1.7} />
        </button>
      )}
    </div>
  );
}
