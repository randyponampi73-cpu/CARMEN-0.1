import { KeyRound, LogOut, ShieldAlert, User } from 'lucide-react';
import { useState } from 'react';
import { COPY } from '../../i18n';
import { api } from '../../lib/api';
import type { UserProfile } from '../../types';
import { Alert, Button, Card } from '../ui';

export interface AccountTabProps {
  user: UserProfile;
  deleteConfirm: string;
  onDeleteConfirmChange: (val: string) => void;
  deletePassword: string;
  onDeletePasswordChange: (val: string) => void;
  deletingAccount: boolean;
  onRequestDeleteAccount: () => void;
  onUpdateProfile?: (patch: Partial<UserProfile>) => Promise<void>;
  onLoggedOutAll?: () => void;
}

export function AccountTab({
  user,
  deleteConfirm,
  onDeleteConfirmChange,
  deletePassword,
  onDeletePasswordChange,
  deletingAccount,
  onRequestDeleteAccount,
  onUpdateProfile,
  onLoggedOutAll,
}: AccountTabProps) {
  const locale = user.locale;
  const isId = locale === 'id';
  const t = COPY[locale];

  const [displayName, setDisplayName] = useState(user.name);
  const [savingName, setSavingName] = useState(false);
  const [nameFeedback, setNameFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordFeedback, setPasswordFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  const [loggingOutAll, setLoggingOutAll] = useState(false);
  const [logoutAllError, setLogoutAllError] = useState<string | null>(null);

  async function handleSaveName(e: React.FormEvent) {
    e.preventDefault();
    if (!onUpdateProfile || savingName) return;
    const clean = displayName.trim();
    if (!clean) return;
    setSavingName(true);
    setNameFeedback(null);
    try {
      await onUpdateProfile({ name: clean });
      setNameFeedback({
        type: 'success',
        msg: isId ? 'Nama tampilan berhasil diperbarui.' : 'Display name updated.',
      });
    } catch (err) {
      setNameFeedback({
        type: 'error',
        msg: err instanceof Error ? err.message : t.profileUpdateFail,
      });
    } finally {
      setSavingName(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    if (changingPassword) return;
    setPasswordFeedback(null);
    if (newPassword.length < 8) {
      setPasswordFeedback({
        type: 'error',
        msg: isId ? 'Kata sandi baru minimal 8 karakter.' : 'New password must be at least 8 characters.',
      });
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPasswordFeedback({
        type: 'error',
        msg: isId ? 'Konfirmasi kata sandi baru tidak cocok.' : 'New password confirmation does not match.',
      });
      return;
    }
    setChangingPassword(true);
    try {
      await api.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setPasswordFeedback({
        type: 'success',
        msg: isId
          ? 'Kata sandi berhasil diperbarui. Seluruh sesi lain telah dicabut.'
          : 'Password updated. All other active sessions have been revoked.',
      });
    } catch (err) {
      setPasswordFeedback({
        type: 'error',
        msg:
          err instanceof Error
            ? err.message
            : isId
              ? 'Gagal mengganti kata sandi.'
              : 'Failed to change password.',
      });
    } finally {
      setChangingPassword(false);
    }
  }

  async function handleLogoutAll() {
    if (loggingOutAll) return;
    setLoggingOutAll(true);
    setLogoutAllError(null);
    try {
      await api.logoutAll();
      onLoggedOutAll?.();
    } catch (err) {
      setLogoutAllError(
        err instanceof Error
          ? err.message
          : isId
            ? 'Gagal mencabut semua sesi.'
            : 'Failed to sign out all devices.'
      );
    } finally {
      setLoggingOutAll(false);
    }
  }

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
        {onUpdateProfile && (
          <form onSubmit={handleSaveName} className="space-y-2.5 pt-1">
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={80}
                aria-label={t.accountNameLabel}
                placeholder={t.accountNameLabel}
                className="h-10 sm:h-9 flex-1 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 text-[16px] sm:text-[13px] text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
              />
              <Button
                type="submit"
                variant="secondary"
                size="md"
                loading={savingName}
                disabled={savingName || !displayName.trim() || displayName.trim() === user.name}
              >
                {isId ? 'Simpan Nama' : 'Save Name'}
              </Button>
            </div>
            {nameFeedback && (
              <Alert tone={nameFeedback.type === 'error' ? 'error' : 'success'}>
                {nameFeedback.msg}
              </Alert>
            )}
          </form>
        )}
      </Card>

      <Card padding="lg" className="space-y-3.5">
        <div className="flex items-center gap-2">
          <KeyRound className="w-4 h-4 text-[var(--accent-text)]" strokeWidth={1.7} />
          <h2 className="text-[15px] font-semibold text-[var(--text)]">
            {isId ? 'Ganti Kata Sandi' : 'Change Password'}
          </h2>
        </div>
        <p className="text-[13px] text-[var(--text-muted)] leading-relaxed">
          {isId
            ? 'Mengganti kata sandi akan merotasi sesi Anda dan mencabut semua sesi serta token pratinjau di perangkat lain.'
            : 'Changing your password rotates your session and revokes all other sessions and preview tokens.'}
        </p>
        <form onSubmit={handleChangePassword} className="space-y-2.5">
          <input
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            placeholder={isId ? 'Kata sandi saat ini' : 'Current password'}
            aria-label={isId ? 'Kata sandi saat ini' : 'Current password'}
            className="h-10 sm:h-9 w-full rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 text-[16px] sm:text-[13px] text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <input
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder={isId ? 'Kata sandi baru (min. 8 karakter)' : 'New password (min. 8 chars)'}
              aria-label={isId ? 'Kata sandi baru' : 'New password'}
              className="h-10 sm:h-9 w-full rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 text-[16px] sm:text-[13px] text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
            />
            <input
              type="password"
              autoComplete="new-password"
              value={confirmNewPassword}
              onChange={(e) => setConfirmNewPassword(e.target.value)}
              placeholder={isId ? 'Konfirmasi kata sandi baru' : 'Confirm new password'}
              aria-label={isId ? 'Konfirmasi kata sandi baru' : 'Confirm new password'}
              className="h-10 sm:h-9 w-full rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-3 text-[16px] sm:text-[13px] text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
            />
          </div>
          {passwordFeedback && (
            <Alert tone={passwordFeedback.type === 'error' ? 'error' : 'success'}>
              {passwordFeedback.msg}
            </Alert>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button
              type="submit"
              variant="primary"
              size="md"
              loading={changingPassword}
              disabled={!currentPassword || !newPassword || !confirmNewPassword || changingPassword}
            >
              {isId ? 'Perbarui Kata Sandi' : 'Update Password'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="md"
              loading={loggingOutAll}
              disabled={loggingOutAll}
              onClick={() => void handleLogoutAll()}
            >
              <LogOut className="w-3.5 h-3.5" strokeWidth={1.7} />
              <span>{isId ? 'Keluar dari Semua Perangkat' : 'Sign Out All Devices'}</span>
            </Button>
          </div>
          {logoutAllError && <Alert tone="error">{logoutAllError}</Alert>}
        </form>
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
