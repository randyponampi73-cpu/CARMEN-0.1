import { AlertCircle } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { resolveModelIdentity } from '../../shared/modelIdentity';
import { COPY } from '../i18n';
import { api, removeLocalOnlyKey } from '../lib/api';
import type {
  AccentColorId,
  FreeSandboxStatusInfo,
  ProviderKeyRecord,
  ProviderModel,
  UserProfile,
} from '../types';
import { ConfirmDialog } from './ConfirmDialog';
import { isModelNonChat } from './CustomSelect';
import { HostSandboxBanner } from './HostSandboxBanner';
import { AccountTab } from './settings/AccountTab';
import { AppearanceTab } from './settings/AppearanceTab';
import { ModelsTab } from './settings/ModelsTab';
import { ProviderKeyModal, type ProviderModalSpec } from './settings/ProviderKeyModal';
import { ProvidersTab } from './settings/ProvidersTab';
import { Alert } from './ui';

interface SettingsViewProps {
  user: UserProfile;
  keys: ProviderKeyRecord[];
  masterKeyConfigured?: boolean;
  decryptionWarning?: string | null;
  models: ProviderModel[];
  modelWarnings: string[];
  accentColor?: AccentColorId;
  freeSandboxStatus?: FreeSandboxStatusInfo | null;
  onSelectAccentColor?: (id: AccentColorId) => void;
  onRefreshKeysAndModels: (forceRefresh?: boolean) => Promise<void>;
  onUpdateProfile: (patch: Partial<UserProfile>) => Promise<void>;
  onDeleteAccount: (password: string) => Promise<void>;
  onLoggedOutAll?: () => void;
}

type SettingsTab = 'providers' | 'models' | 'appearance' | 'account';

export function SettingsView({
  user,
  keys,
  masterKeyConfigured = true,
  decryptionWarning = null,
  models,
  modelWarnings,
  accentColor = 'crimson',
  freeSandboxStatus,
  onSelectAccentColor,
  onRefreshKeysAndModels,
  onUpdateProfile,
  onDeleteAccount,
  onLoggedOutAll,
}: SettingsViewProps) {
  const t = COPY[user.locale];
  const tabBaseId = useId();

  const [tab, setTab] = useState<SettingsTab>('providers');
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null);

  const [modalSpec, setModalSpec] = useState<ProviderModalSpec | null>(null);

  // Confirmations
  const [deleteKeyTarget, setDeleteKeyTarget] = useState<ProviderKeyRecord | null>(null);
  const [deleteKeyError, setDeleteKeyError] = useState<string | null>(null);
  const [confirmDeleteAccountOpen, setConfirmDeleteAccountOpen] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [deleteAccountError, setDeleteAccountError] = useState<string | null>(null);

  // Model catalog filter (KEY-5)
  const [modelFilter, setModelFilter] = useState<'all' | 'free' | 'paid' | 'tools'>('all');
  const [modelSearch, setModelSearch] = useState('');
  const [showAllCatalogModels, setShowAllCatalogModels] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deletePassword, setDeletePassword] = useState('');

  const { filteredModels, hiddenNonChatCount } = useMemo(() => {
    let hidden = 0;
    const out: ProviderModel[] = [];
    const q = modelSearch.trim().toLowerCase();
    for (const m of models) {
      if (isModelNonChat(m) && !showAllCatalogModels) {
        hidden += 1;
        continue;
      }
      if (modelFilter === 'free' && m.tier !== 'free') continue;
      if (modelFilter === 'paid' && m.tier !== 'paid') continue;
      if (modelFilter === 'tools' && m.toolCalling !== 'yes') continue;
      if (q) {
        const identity =
          m.identity ??
          resolveModelIdentity({
            provider: m.provider,
            modelId: m.id,
            modelName: m.name,
          });
        const haystack = `${m.name} ${m.id} ${m.providerLabel} ${m.provider} ${identity.modelCreatorName} ${identity.modelFamily}`.toLowerCase();
        if (!haystack.includes(q)) continue;
      }
      out.push(m);
    }
    return { filteredModels: out, hiddenNonChatCount: hidden };
  }, [models, modelFilter, modelSearch, showAllCatalogModels]);

  async function handleConfirmDeleteKey() {
    if (!deleteKeyTarget || busyKeyId) return;
    setDeleteKeyError(null);
    setBusyKeyId(deleteKeyTarget.id);
    try {
      if (deleteKeyTarget.localOnly) {
        await removeLocalOnlyKey(deleteKeyTarget.id);
      } else {
        await api.deleteKey(deleteKeyTarget.id);
      }
      await onRefreshKeysAndModels(true);
      setDeleteKeyTarget(null);
    } catch (err) {
      setDeleteKeyError(err instanceof Error ? err.message : t.providerDeleteFail);
    } finally {
      setBusyKeyId(null);
    }
  }

  async function handleConfirmDeleteAccount() {
    if (deletingAccount) return;
    setDeleteAccountError(null);
    setDeletingAccount(true);
    try {
      await onDeleteAccount(deletePassword);
      setConfirmDeleteAccountOpen(false);
      setDeletePassword('');
    } catch (err) {
      setDeleteAccountError(err instanceof Error ? err.message : t.accountDeleteFail);
    } finally {
      setDeletingAccount(false);
    }
  }

  const tabs: Array<[SettingsTab, string]> = [
    ['providers', t.tabProviders],
    ['models', t.tabModels],
    ['appearance', t.tabAppearance],
    ['account', t.tabAccount],
  ];

  function handleTabKeyDown(e: React.KeyboardEvent, idx: number) {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const delta = e.key === 'ArrowRight' ? 1 : -1;
      const next = tabs[(idx + delta + tabs.length) % tabs.length];
      setTab(next[0]);
      setSettingsError(null);
      document.getElementById(`${tabBaseId}-tab-${next[0]}`)?.focus();
    }
  }

  return (
    <main className="flex-1 overflow-y-auto carmen-hero-glow px-4 sm:px-8 pt-6 pb-24 sm:py-8">
      <div className="mx-auto max-w-[1080px] space-y-6 carmen-fade-in">
        <HostSandboxBanner freeSandbox={freeSandboxStatus} />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text)]">{t.settingsTitle}</h1>
          <div
            role="tablist"
            aria-label={t.settingsTabsAria}
            className="flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border-strong)] carmen-glass-silver p-1 shadow-[var(--shadow-xs)] overflow-x-auto max-w-full"
          >
            {tabs.map(([id, label], idx) => (
              <button
                key={id}
                id={`${tabBaseId}-tab-${id}`}
                role="tab"
                type="button"
                aria-selected={tab === id}
                aria-controls={`${tabBaseId}-panel`}
                tabIndex={tab === id ? 0 : -1}
                onClick={() => {
                  setTab(id);
                  setSettingsError(null);
                }}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={`h-7 px-3 rounded-[var(--radius-sm)] text-[12px] font-medium whitespace-nowrap cursor-pointer ${
                  tab === id
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)] border border-transparent'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {settingsError && <Alert tone="error">{settingsError}</Alert>}

        {settingsNotice && (
          <div
            role="status"
            data-testid="settings-vault-notice"
            className="flex items-start gap-2 rounded-[var(--radius-md)] border border-[var(--warning)]/40 bg-[var(--warning-soft)] px-3.5 py-2.5 text-[13px] text-[var(--warning-text)]"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.6} />
            <span>{settingsNotice}</span>
          </div>
        )}

        <div id={`${tabBaseId}-panel`} role="tabpanel" aria-labelledby={`${tabBaseId}-tab-${tab}`}>
          {tab === 'providers' && (
            <ProvidersTab
              user={user}
              keys={keys}
              masterKeyConfigured={masterKeyConfigured}
              decryptionWarning={decryptionWarning}
              busyKeyId={busyKeyId}
              onBusyKeyIdChange={setBusyKeyId}
              onError={setSettingsError}
              onRefreshKeysAndModels={onRefreshKeysAndModels}
              onOpenBuiltInModal={(provider) => setModalSpec({ mode: 'builtin', provider })}
              onOpenCustomModal={(presetId) => setModalSpec({ mode: 'custom', presetId })}
              onOpenRotateModal={(keyRecord) => setModalSpec({ mode: 'rotate', editingKey: keyRecord })}
              onRequestDeleteKey={(keyRecord) => {
                setDeleteKeyError(null);
                setDeleteKeyTarget(keyRecord);
              }}
            />
          )}

          {tab === 'models' && (
            <ModelsTab
              user={user}
              models={models}
              filteredModels={filteredModels}
              hiddenNonChatCount={hiddenNonChatCount}
              modelWarnings={modelWarnings}
              modelSearch={modelSearch}
              onModelSearchChange={setModelSearch}
              modelFilter={modelFilter}
              onModelFilterChange={setModelFilter}
              showAllCatalogModels={showAllCatalogModels}
              onShowAllCatalogModelsChange={setShowAllCatalogModels}
              onRefreshKeysAndModels={onRefreshKeysAndModels}
              onUpdateProfile={onUpdateProfile}
              onError={setSettingsError}
            />
          )}

          {tab === 'appearance' && (
            <AppearanceTab
              user={user}
              accentColor={accentColor}
              onSelectAccentColor={onSelectAccentColor}
              onUpdateProfile={onUpdateProfile}
              onError={setSettingsError}
            />
          )}

          {tab === 'account' && (
            <AccountTab
              user={user}
              deleteConfirm={deleteConfirm}
              onDeleteConfirmChange={setDeleteConfirm}
              deletePassword={deletePassword}
              onDeletePasswordChange={setDeletePassword}
              deletingAccount={deletingAccount}
              onRequestDeleteAccount={() => {
                setDeleteAccountError(null);
                setConfirmDeleteAccountOpen(true);
              }}
              onUpdateProfile={onUpdateProfile}
              onLoggedOutAll={onLoggedOutAll}
            />
          )}
        </div>
      </div>

      <ProviderKeyModal
        spec={modalSpec}
        locale={user.locale}
        onClose={() => setModalSpec(null)}
        onSaved={(notice) => {
          setSettingsNotice(notice);
          setModalSpec(null);
        }}
        onRefreshKeysAndModels={onRefreshKeysAndModels}
      />

      {/* Delete Key Confirmation */}
      <ConfirmDialog
        open={Boolean(deleteKeyTarget)}
        locale={user.locale}
        title={t.confirmDeleteKeyTitle}
        description={t.confirmDeleteKeyBody.replace('{name}', deleteKeyTarget?.label || '')}
        confirmLabel={t.confirmDeleteKeyButton}
        danger
        busy={Boolean(deleteKeyTarget && busyKeyId === deleteKeyTarget.id)}
        error={deleteKeyError}
        onConfirm={() => void handleConfirmDeleteKey()}
        onClose={() => {
          setDeleteKeyError(null);
          setDeleteKeyTarget(null);
        }}
      />

      {/* Delete Account Final Confirmation */}
      <ConfirmDialog
        open={confirmDeleteAccountOpen}
        locale={user.locale}
        title={t.confirmDeleteAccountTitle}
        description={t.confirmDeleteAccountBody.replace('{email}', user.email)}
        confirmLabel={t.deleteAccountButton}
        danger
        busy={deletingAccount}
        error={deleteAccountError}
        onConfirm={() => void handleConfirmDeleteAccount()}
        onClose={() => {
          setDeleteAccountError(null);
          setConfirmDeleteAccountOpen(false);
        }}
      />
    </main>
  );
}
