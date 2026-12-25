import {
  ClipboardList,
  KeyRound,
  RefreshCw,
  Shield,
  Trash2,
  UserCheck,
  UserX,
  Users,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { formatDateTime } from '../i18n';
import type {
  AdminAuditLogEntry,
  AdminPlatformKeyStatus,
  AdminSettings,
  AdminUserSummary,
  BuiltInProviderId,
  FreeSandboxStatusInfo,
  UserProfile,
} from '../types';
import { HostSandboxBanner } from './HostSandboxBanner';
import { Alert, Badge, Button, Card } from './ui';

interface AdminViewProps {
  user: UserProfile;
  freeSandboxStatus?: FreeSandboxStatusInfo | null;
  onPlatformKeysChanged?: () => void;
}

const PROVIDER_LABELS: Record<BuiltInProviderId, string> = {
  coarena: 'Coarena AI',
  gemini: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter',
  groq: 'Groq',
};

export function AdminView({ user, freeSandboxStatus, onPlatformKeysChanged }: AdminViewProps) {
  const isId = user.locale === 'id';
  const isIdRef = useRef(isId);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  useEffect(() => {
    isIdRef.current = isId;
  }, [isId]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [settings, setSettings] = useState<AdminSettings>({ publicRegistrationEnabled: true });
  const [platformKeys, setPlatformKeys] = useState<AdminPlatformKeyStatus[]>([]);
  const [users, setUsers] = useState<AdminUserSummary[]>([]);
  const [auditLogs, setAuditLogs] = useState<AdminAuditLogEntry[]>([]);

  const [editingProvider, setEditingProvider] = useState<BuiltInProviderId | null>(null);
  const [keyDraft, setKeyDraft] = useState('');
  const [savingKey, setSavingKey] = useState(false);

  const [resetUserId, setResetUserId] = useState<string | null>(null);
  const [resetPasswordDraft, setResetPasswordDraft] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const fetchAdminSnapshot = useCallback(async (seq: number) => {
    try {
      const [overview, usersRes, logsRes] = await Promise.all([
        api.adminGetOverview(),
        api.adminListUsers(),
        api.adminListAuditLogs(100),
      ]);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setSettings(overview.settings);
      setPlatformKeys(overview.platformKeys);
      setUsers(usersRes.users);
      setAuditLogs(logsRes.logs);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : isIdRef.current ? 'Gagal memuat data admin.' : 'Failed to load admin data.');
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    await fetchAdminSnapshot(seq);
  }, [fetchAdminSnapshot]);

  useEffect(() => {
    const seq = ++loadSeqRef.current;
    void fetchAdminSnapshot(seq);
  }, [fetchAdminSnapshot]);

  async function handleSavePlatformKey(provider: BuiltInProviderId) {
    if (!keyDraft.trim()) return;
    setSavingKey(true);
    setError(null);
    setNotice(null);
    try {
      await api.adminSetPlatformKey(provider, keyDraft.trim());
      setKeyDraft('');
      setEditingProvider(null);
      setNotice(
        isId
          ? `API key platform ${PROVIDER_LABELS[provider]} tersimpan terenkripsi.`
          : `Platform API key for ${PROVIDER_LABELS[provider]} saved encrypted.`
      );
      await loadAll();
      onPlatformKeysChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save platform key');
    } finally {
      setSavingKey(false);
    }
  }

  async function handleDeletePlatformKey(provider: BuiltInProviderId) {
    const confirmMsg = isId
      ? `Hapus API key database untuk ${PROVIDER_LABELS[provider]}? Sistem akan kembali menggunakan .env jika tersedia.`
      : `Remove database API key for ${PROVIDER_LABELS[provider]}? The platform will fall back to .env if configured.`;
    if (typeof window !== 'undefined' && !window.confirm(confirmMsg)) {
      return;
    }
    setBusyAction(`del-key-${provider}`);
    setError(null);
    setNotice(null);
    try {
      await api.adminDeletePlatformKey(provider);
      setNotice(
        isId
          ? `API key database untuk ${PROVIDER_LABELS[provider]} dihapus.`
          : `Database platform key for ${PROVIDER_LABELS[provider]} removed.`
      );
      await loadAll();
      onPlatformKeysChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove platform key');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleToggleRegistration() {
    setBusyAction('toggle-reg');
    setError(null);
    setNotice(null);
    try {
      const next = !settings.publicRegistrationEnabled;
      const res = await api.adminUpdateSettings(next);
      setSettings(res.settings);
      setNotice(
        isId
          ? next
            ? 'Pendaftaran akun publik dibuka.'
            : 'Pendaftaran akun publik ditutup.'
          : next
            ? 'Public registration opened.'
            : 'Public registration closed.'
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update registration setting');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleToggleUserStatus(target: AdminUserSummary) {
    setBusyAction(`status-${target.id}`);
    setError(null);
    setNotice(null);
    try {
      await api.adminSetUserStatus(target.id, !target.isActive);
      setNotice(
        isId
          ? `Status akun ${target.email} diperbarui.`
          : `Account status for ${target.email} updated.`
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update user status');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleResetPassword(targetUserId: string) {
    if (resetPasswordDraft.length < 8) {
      setError(isId ? 'Kata sandi minimal 8 karakter.' : 'Password must be at least 8 characters.');
      return;
    }
    setBusyAction(`reset-${targetUserId}`);
    setError(null);
    setNotice(null);
    try {
      await api.adminResetUserPassword(targetUserId, resetPasswordDraft);
      setResetUserId(null);
      setResetPasswordDraft('');
      setNotice(
        isId
          ? 'Kata sandi pengguna direset dan semua sesi aktifnya dicabut.'
          : 'User password reset and all active sessions revoked.'
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset user password');
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <main className="flex-1 w-full carmen-hero-glow overflow-y-auto">
      <div className="mx-auto w-full max-w-[1160px] px-4 sm:px-6 py-6 pb-20 sm:pb-10 space-y-6 carmen-fade-in">
      <HostSandboxBanner freeSandbox={freeSandboxStatus} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Shield className="w-5 h-5 text-[var(--accent-text)]" strokeWidth={1.8} />
            <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text)]">
              {isId ? 'Panel Administrator' : 'Administrator Console'}
            </h1>
          </div>
          <p className="text-[13px] text-[var(--text-muted)] mt-1">
            {isId
              ? 'Kelola API key platform terenkripsi, akun pengguna, pendaftaran publik, dan log audit.'
              : 'Manage encrypted platform API keys, user accounts, public registration, and audit logs.'}
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => void loadAll()} disabled={loading}>
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>{isId ? 'Muat Ulang' : 'Refresh'}</span>
        </Button>
      </div>

      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}

      {/* Registration Switch */}
      <Card className="p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-[14px] font-semibold text-[var(--text)]">
              {isId ? 'Pendaftaran Akun Publik' : 'Public Account Registration'}
            </h2>
            <Badge tone={settings.publicRegistrationEnabled ? 'success' : 'warning'}>
              {settings.publicRegistrationEnabled
                ? isId ? 'Dibuka' : 'Open'
                : isId ? 'Ditutup' : 'Closed'}
            </Badge>
          </div>
          <p className="text-[12px] text-[var(--text-muted)] mt-1">
            {isId
              ? 'Saat ditutup, formulir pendaftaran publik menolak pembuatan akun baru dengan HTTP 403.'
              : 'When closed, public sign-up rejects new registrations with HTTP 403.'}
          </p>
        </div>
        <Button
          variant={settings.publicRegistrationEnabled ? 'secondary' : 'primary'}
          size="sm"
          disabled={busyAction === 'toggle-reg'}
          onClick={() => void handleToggleRegistration()}
        >
          {settings.publicRegistrationEnabled
            ? isId ? 'Tutup Pendaftaran' : 'Close Registration'
            : isId ? 'Buka Pendaftaran' : 'Open Registration'}
        </Button>
      </Card>

      {/* Platform API Keys */}
      <Card className="p-4 sm:p-5 space-y-4">
        <div className="flex items-center gap-2">
          <KeyRound className="w-4 h-4 text-[var(--accent-text)]" />
          <h2 className="text-[15px] font-semibold text-[var(--text)]">
            {isId ? 'API Key Platform (Terenkripsi)' : 'Platform API Keys (Encrypted Vault)'}
          </h2>
        </div>
        <p className="text-[12px] text-[var(--text-muted)]">
          {isId
            ? 'Urutan prioritas resolusi kunci: Kunci BYOK Pengguna > Kunci Platform di Database > Variabel .env.'
            : 'Key resolution order: User BYOK Key > Platform Database Vault Key > Environment (.env) Key.'}
        </p>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {platformKeys.map((item) => {
            const isEditing = editingProvider === item.provider;
            return (
              <div
                key={item.provider}
                className="rounded-[var(--radius-md)] border border-[var(--border-strong)] carmen-glass-silver p-3.5 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] font-semibold text-[var(--text)]">
                      {PROVIDER_LABELS[item.provider]}
                    </div>
                    <div className="text-[11px] font-mono text-[var(--text-muted)]">
                      {item.configured && item.keyLast4
                        ? `••••${item.keyLast4}`
                        : isId ? 'Belum dikonfigurasi' : 'Not configured'}
                    </div>
                  </div>
                  <Badge tone={item.source === 'db' ? 'success' : item.source === 'env' ? 'info' : 'neutral'}>
                    {item.source === 'db'
                      ? 'Vault DB'
                      : item.source === 'env'
                        ? '.env'
                        : isId ? 'Kosong' : 'Empty'}
                  </Badge>
                </div>

                {isEditing ? (
                  <div className="space-y-2">
                    <input
                      type="password"
                      value={keyDraft}
                      onChange={(e) => setKeyDraft(e.target.value)}
                      placeholder={isId ? 'Masukkan API key baru...' : 'Enter new API key...'}
                      aria-label={isId ? `API key platform ${PROVIDER_LABELS[item.provider]}` : `${PROVIDER_LABELS[item.provider]} platform API key`}
                      autoComplete="off"
                      className="w-full h-9 px-2.5 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[12px] font-mono text-[var(--text)]"
                    />
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        disabled={savingKey || keyDraft.trim().length < 4}
                        onClick={() => void handleSavePlatformKey(item.provider)}
                      >
                        {isId ? 'Simpan' : 'Save'}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setEditingProvider(null);
                          setKeyDraft('');
                        }}
                      >
                        {isId ? 'Batal' : 'Cancel'}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setEditingProvider(item.provider);
                        setKeyDraft('');
                      }}
                    >
                      {item.source === 'db'
                        ? isId ? 'Ganti Kunci' : 'Rotate Key'
                        : isId ? 'Atur Kunci DB' : 'Set DB Key'}
                    </Button>
                    {item.source === 'db' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyAction === `del-key-${item.provider}`}
                        onClick={() => void handleDeletePlatformKey(item.provider)}
                      >
                        <Trash2 className="w-3.5 h-3.5 text-[var(--error-text)]" />
                        <span className="text-[var(--error-text)]">{isId ? 'Hapus' : 'Remove'}</span>
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Card>

      {/* Users Management */}
      <Card className="p-4 sm:p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Users className="w-4 h-4 text-[var(--accent-text)]" />
          <h2 className="text-[15px] font-semibold text-[var(--text)]">
            {isId ? `Pengguna (${users.length})` : `Users (${users.length})`}
          </h2>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12px] border-collapse">
            <thead>
              <tr className="border-b border-[var(--border)] text-[var(--text-muted)]">
                <th className="py-2 pr-3 font-medium">{isId ? 'Pengguna' : 'User'}</th>
                <th className="py-2 pr-3 font-medium">{isId ? 'Peran' : 'Role'}</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                <th className="py-2 pr-3 font-medium">{isId ? 'Proyek' : 'Projects'}</th>
                <th className="py-2 font-medium text-right">{isId ? 'Aksi' : 'Actions'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {users.map((u) => {
                const isSelf = u.id === user.id;
                const isResetting = resetUserId === u.id;
                return (
                  <tr key={u.id}>
                    <td className="py-2.5 pr-3">
                      <div className="font-medium text-[var(--text)]">{u.name}</div>
                      <div className="font-mono text-[11px] text-[var(--text-muted)]">{u.email}</div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <Badge tone={u.role === 'admin' ? 'accent' : 'neutral'}>{u.role}</Badge>
                    </td>
                    <td className="py-2.5 pr-3">
                      <Badge tone={u.isActive ? 'success' : 'error'}>
                        {u.isActive ? (isId ? 'Aktif' : 'Active') : isId ? 'Nonaktif' : 'Disabled'}
                      </Badge>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[var(--text-muted)]">{u.projectsCount}</td>
                    <td className="py-2.5 text-right">
                      {isResetting ? (
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <input
                            type="password"
                            value={resetPasswordDraft}
                            onChange={(e) => setResetPasswordDraft(e.target.value)}
                            placeholder={isId ? 'Sandi baru (min 8)' : 'New password (8+)'}
                            aria-label={isId ? `Kata sandi baru untuk ${u.email}` : `New password for ${u.email}`}
                            className="h-8 w-40 px-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] text-[12px] text-[var(--text)]"
                          />
                          <Button
                            size="sm"
                            disabled={busyAction === `reset-${u.id}`}
                            onClick={() => void handleResetPassword(u.id)}
                          >
                            {isId ? 'Simpan' : 'Apply'}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setResetUserId(null);
                              setResetPasswordDraft('');
                            }}
                          >
                            {isId ? 'Batal' : 'Cancel'}
                          </Button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1.5">
                          {!isSelf && (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                setResetUserId(u.id);
                                setResetPasswordDraft('');
                              }}
                            >
                              {isId ? 'Reset Sandi' : 'Reset Password'}
                            </Button>
                          )}
                          {!isSelf && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busyAction === `status-${u.id}`}
                              onClick={() => void handleToggleUserStatus(u)}
                            >
                              {u.isActive ? (
                                <>
                                  <UserX className="w-3.5 h-3.5 text-[var(--error-text)]" />
                                  <span className="text-[var(--error-text)]">
                                    {isId ? 'Nonaktifkan' : 'Disable'}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <UserCheck className="w-3.5 h-3.5 text-[var(--success-text)]" />
                                  <span className="text-[var(--success-text)]">
                                    {isId ? 'Aktifkan' : 'Activate'}
                                  </span>
                                </>
                              )}
                            </Button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {/* Audit Logs */}
      <Card className="p-4 sm:p-5 space-y-4">
        <div className="flex items-center gap-2">
          <ClipboardList className="w-4 h-4 text-[var(--accent-text)]" />
          <h2 className="text-[15px] font-semibold text-[var(--text)]">
            {isId ? 'Log Audit Admin' : 'Admin Audit Log'}
          </h2>
        </div>

        {auditLogs.length === 0 ? (
          <p className="text-[12px] text-[var(--text-muted)]">
            {isId ? 'Belum ada aktivitas administratif tercatat.' : 'No administrative actions recorded yet.'}
          </p>
        ) : (
          <div className="overflow-x-auto max-h-80 overflow-y-auto">
            <table className="w-full text-left text-[12px] border-collapse">
              <thead>
                <tr className="border-b border-[var(--border)] text-[var(--text-muted)]">
                  <th className="py-2 pr-3 font-medium">{isId ? 'Waktu' : 'Time'}</th>
                  <th className="py-2 pr-3 font-medium">{isId ? 'Aktor' : 'Actor'}</th>
                  <th className="py-2 pr-3 font-medium">{isId ? 'Aksi' : 'Action'}</th>
                  <th className="py-2 font-medium">{isId ? 'Target / Detail' : 'Target / Details'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {auditLogs.map((entry) => (
                  <tr key={entry.id}>
                    <td className="py-2 pr-3 font-mono text-[11px] text-[var(--text-muted)] whitespace-nowrap">
                      {formatDateTime(entry.createdAt, user.locale)}
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px] text-[var(--text)]">{entry.actorEmail}</td>
                    <td className="py-2 pr-3 font-mono text-[11px] text-[var(--accent-text)]">{entry.action}</td>
                    <td className="py-2 font-mono text-[11px] text-[var(--text-muted)]">
                      {entry.targetId ? `${entry.targetType}:${entry.targetId}` : entry.targetType}{' '}
                      {Object.keys(entry.details).length > 0 ? JSON.stringify(entry.details) : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      </div>
    </main>
  );
}
