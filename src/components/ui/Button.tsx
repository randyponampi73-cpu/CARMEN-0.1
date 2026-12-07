import { Loader2 } from 'lucide-react';
import { forwardRef, type ButtonHTMLAttributes } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  fullWidth?: boolean;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white border border-transparent shadow-[var(--shadow-xs)]',
  secondary:
    'bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-[var(--text)] border border-[var(--border)] hover:border-[var(--border-strong)]',
  outline:
    'bg-transparent hover:bg-[var(--surface-2)] text-[var(--text)] border border-[var(--border-strong)] hover:border-[var(--text-muted)]',
  ghost:
    'bg-transparent hover:bg-[var(--surface-2)] text-[var(--text-muted)] hover:text-[var(--text)] border border-transparent',
  danger:
    'bg-[var(--error-fill)] hover:opacity-90 text-white border border-transparent shadow-[var(--shadow-xs)]',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'h-7 px-2 text-[11px] rounded-[var(--radius-sm)] gap-1',
  sm: 'h-9 sm:h-8 px-3 text-[12px] rounded-[var(--radius-sm)] gap-1.5',
  md: 'h-10 sm:h-9 px-3.5 text-[13px] rounded-[var(--radius-md)] gap-2',
  lg: 'h-11 sm:h-10 px-4.5 text-[14px] rounded-[var(--radius-md)] gap-2',
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'secondary',
    size = 'md',
    loading = false,
    fullWidth = false,
    disabled,
    type = 'button',
    className = '',
    children,
    ...rest
  },
  ref
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={`inline-flex items-center justify-center font-medium whitespace-nowrap select-none cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${fullWidth ? 'w-full' : ''} ${className}`}
      {...rest}
    >
      {loading && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" strokeWidth={1.75} aria-hidden="true" />}
      {children}
    </button>
  );
});
