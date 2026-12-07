import type { HTMLAttributes } from 'react';

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'error' | 'info';

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  dot?: boolean;
  size?: 'xs' | 'sm';
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: 'bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]',
  accent: 'bg-[var(--accent-soft)] text-[var(--accent-text)] border-[var(--accent-border)]',
  success: 'bg-[var(--success-soft)] text-[var(--success-text)] border-[var(--success)]/25',
  warning: 'bg-[var(--warning-soft)] text-[var(--warning-text)] border-[var(--warning)]/25',
  error: 'bg-[var(--error-soft)] text-[var(--error-text)] border-[var(--error)]/25',
  info: 'bg-[var(--info-soft)] text-[var(--info-text)] border-[var(--info)]/25',
};

const DOT_CLASSES: Record<BadgeTone, string> = {
  neutral: 'bg-[var(--text-muted)]',
  accent: 'bg-[var(--accent)]',
  success: 'bg-[var(--success)]',
  warning: 'bg-[var(--warning)]',
  error: 'bg-[var(--error)]',
  info: 'bg-[var(--info)]',
};

export function Badge({
  tone = 'neutral',
  dot = false,
  size = 'sm',
  className = '',
  children,
  ...rest
}: BadgeProps) {
  const sizeClass =
    size === 'xs'
      ? 'px-1.5 py-0.5 text-[10px] leading-tight gap-1'
      : 'px-2 py-0.5 text-[11px] leading-tight gap-1.5';
  return (
    <span
      className={`inline-flex items-center font-medium rounded-full border whitespace-nowrap ${TONE_CLASSES[tone]} ${sizeClass} ${className}`}
      {...rest}
    >
      {dot && <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT_CLASSES[tone]}`} aria-hidden="true" />}
      {children}
    </span>
  );
}
