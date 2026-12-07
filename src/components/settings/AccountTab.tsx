import { ShieldAlert, User } from 'lucide-react';
import { COPY } from '../../i18n';
import type { UserProfile } from '../../types';
import { Button, Card } from '../ui';

export interface AccountTabProps {
  user: UserProfile;
  deleteConfirm: string;
  onDeleteConfirmChange: (val: string) => void;
  deletePassword: string;
  onDeletePasswordChange: (val: string) => void;
  deletingAccount: boolean;
  onRequestDeleteAccount: () => void;
}

export function AccountTab({
  user,
  deleteConfirm,
  onDeleteConfirmChange,
  deletePassword,
  onDeletePasswordChange,
  deletingAccount,
  onRequestDeleteAccount,
}: AccountTabProps) {
  const locale = user.locale;
  const t = COPY[locale];

  return (
    <div className="space-y-4 max-w-[580px] carmen-fade-in">
      <Card padding="lg" className="space-y-3.5">
        <div className="flex items-center gap-2">
          <User className="w-4 h-4 text-[var(--accent-text)]" strokeWidth={1.7} />
          <h2 className="text-[15px] font-semibold text-[var(--text)]">{t.accountInfoTitle}</h2>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[13px]">
          <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-2)]/60 px-3 py-2.5">
            <div className="text-[11px] font-medium uppercase tracking-wide text-[var(--text-muted)]">Email</div>
            <div className="mt-0.5 text-[var(--text)] font-mono truncate">{user.email}</div>
          </div>
          <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-2)]/60 px-3 py-2.5">
            <div className="text-[11px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
              {t.accountNameLabel}
            </div>
            <div className="mt-0.5 text-[var(--text)] font-medium truncate">{user.name}</div>
          </div>
        </div>
      </Card>

      <Card padding="lg" className="border-[var(--error)]/50 space-y-3.5">
        <div className="flex items-center gap-2 text-[var(--error-text)]">
          <ShieldAlert className="w-4 h-4 shrink-0" strokeWidth={1.7} />
          <h2 className="text-[15px] font-semibold">{t.deleteAccountTitle}</h2>
        </div>
        <p className="text-[13px] text-[var(--text-muted)] leading-relaxed">{t.deleteAccountDesc}</p>
        <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
          <input
            type="text"
            value={deleteConfirm}
            onChange={(e) => onDeleteConfirmChange(e.target.value)}
            placeholder={locale === 'id' ? 'HAPUS' : 'DELETE'}
            aria-label={t.deleteAccountAria}
            className="h-10 sm:h-9 flex-1 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 text-[16px] sm:text-[13px] font-mono text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
          />
          <input
            type="password"
            autoComplete="current-password"
            value={deletePassword}
            onChange={(e) => onDeletePasswordChange(e.target.value)}
            placeholder={t.authPasswordLabel}
            aria-label={t.authPasswordLabel}
            className="h-10 sm:h-9 flex-1 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 text-[16px] sm:text-[13px] text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
          />
          <Button
            variant="danger"
            size="md"
            loading={deletingAccount}
            disabled={(deleteConfirm !== 'HAPUS' && deleteConfirm !== 'DELETE') || !deletePassword || deletingAccount}
            onClick={onRequestDeleteAccount}
          >
            {t.deleteAccountButton}
          </Button>
        </div>
      </Card>
    </div>
  );
}
