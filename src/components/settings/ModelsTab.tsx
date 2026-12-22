import { RefreshCw, Search } from 'lucide-react';
import { useState } from 'react';
import { resolveModelIdentity } from '../../../shared/modelIdentity';
import { COPY, formatCompactNumber } from '../../i18n';
import type { ProviderModel, UserProfile } from '../../types';
import { ModelSelect } from '../CustomSelect';
import { ModelCreatorLogo } from '../ModelIdentityBadge';
import { ProviderBadge, TierBadge } from '../ProviderBadge';
import { Alert, Badge, Button, Card } from '../ui';

export interface ModelsTabProps {
  user: UserProfile;
  models: ProviderModel[];
  filteredModels: ProviderModel[];
  hiddenNonChatCount: number;
  modelWarnings: string[];
  modelSearch: string;
  onModelSearchChange: (val: string) => void;
  modelFilter: 'all' | 'free' | 'paid' | 'tools';
  onModelFilterChange: (val: 'all' | 'free' | 'paid' | 'tools') => void;
  showAllCatalogModels: boolean;
  onShowAllCatalogModelsChange: (val: boolean) => void;
  onRefreshKeysAndModels: (forceRefresh?: boolean) => Promise<void>;
  onUpdateProfile: (patch: Partial<UserProfile>) => Promise<void>;
  onError: (msg: string | null) => void;
}

export function ModelsTab({
  user,
  models,
  filteredModels,
  hiddenNonChatCount,
  modelWarnings,
  modelSearch,
  onModelSearchChange,
  modelFilter,
  onModelFilterChange,
  showAllCatalogModels,
  onShowAllCatalogModelsChange,
  onRefreshKeysAndModels,
  onUpdateProfile,
  onError,
}: ModelsTabProps) {
  const locale = user.locale;
  const t = COPY[locale];
  const [refreshingModels, setRefreshingModels] = useState(false);

  const serverPersistableModels = models.filter((m) => !m.providerKeyId.startsWith('key_local_'));
  const hasLocalOnlyModels = serverPersistableModels.length < models.length;

  return (
    <div className="space-y-5 carmen-fade-in">
      <Card padding="md" className="space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label htmlFor="default-model-select" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1.5">
              {t.defaultModelLabel}
            </label>
            <ModelSelect
              id="default-model-select"
              ariaLabel={t.defaultModelLabel}
              locale={user.locale}
              models={serverPersistableModels}
              value={user.defaultProviderKeyId && user.defaultModelId ? `${user.defaultProviderKeyId}::${user.defaultModelId}` : ''}
              allowEmptyLabel={t.defaultModelEmpty}
              triggerClassName="h-10 sm:h-9"
              popoverClassName="w-full min-w-0 sm:min-w-[300px]"
              onChange={async (val) => {
                onError(null);
                const sepIdx = val.indexOf('::');
                const pkId = sepIdx >= 0 ? val.slice(0, sepIdx) : val;
                const mid = sepIdx >= 0 ? val.slice(sepIdx + 2) : '';
                try {
                  await onUpdateProfile({ defaultProviderKeyId: pkId || null, defaultModelId: mid || null });
                } catch (err) {
                  onError(err instanceof Error ? err.message : t.profileUpdateFail);
                }
              }}
            />
          </div>
          <div>
            <label htmlFor="fallback-model-select" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1.5">
              {t.fallbackModelLabel}
            </label>
            <ModelSelect
              id="fallback-model-select"
              ariaLabel={t.fallbackModelLabel}
              locale={user.locale}
              models={serverPersistableModels}
              value={user.fallbackProviderKeyId && user.fallbackModelId ? `${user.fallbackProviderKeyId}::${user.fallbackModelId}` : ''}
              allowEmptyLabel={t.fallbackModelEmpty}
              triggerClassName="h-10 sm:h-9"
              popoverClassName="w-full min-w-0 sm:min-w-[300px]"
              onChange={async (val) => {
                onError(null);
                const sepIdx = val.indexOf('::');
                const pkId = sepIdx >= 0 ? val.slice(0, sepIdx) : val;
                const mid = sepIdx >= 0 ? val.slice(sepIdx + 2) : '';
                try {
                  await onUpdateProfile({ fallbackProviderKeyId: pkId || null, fallbackModelId: mid || null });
                } catch (err) {
                  onError(err instanceof Error ? err.message : t.profileUpdateFail);
                }
              }}
            />
          </div>
        </div>
        {hasLocalOnlyModels && (
          <p className="text-[11.5px] text-[var(--text-muted)]">
            {locale === 'id'
              ? 'Model dari key Local-Only disimpan hanya di browser ini dan dapat dipilih langsung di pemilih model Home/Workspace (tidak disimpan ke profil server).'
              : 'Models from Local-Only keys stay strictly in this browser and can be chosen directly in the Home/Workspace model selector (not stored in server profile defaults).'}
          </p>
        )}
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex items-center">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 pointer-events-none" strokeWidth={1.6} />
            <input
              type="text"
              value={modelSearch}
              onChange={(e) => onModelSearchChange(e.target.value)}
              placeholder={t.searchModelsPlaceholder}
              aria-label={t.searchModelsPlaceholder}
              className="h-9 sm:h-8 w-52 sm:w-64 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface)] pl-8 pr-2.5 text-[12.5px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
          <div
            role="group"
            aria-label={t.filterModelsAria}
            className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] p-0.5 overflow-x-auto max-w-full"
          >
            {(
              [
                ['all', t.filterAll],
                ['free', t.filterFree],
                ['paid', t.filterPaid],
                ['tools', t.filterTools],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={modelFilter === id}
                onClick={() => onModelFilterChange(id)}
                className={`h-7 px-2.5 rounded-[5px] text-[12px] font-medium whitespace-nowrap cursor-pointer ${
                  modelFilter === id
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-border)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text)] border border-transparent'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-3">
          {(hiddenNonChatCount > 0 || showAllCatalogModels) && (
            <label className="flex items-center gap-1.5 text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showAllCatalogModels}
                onChange={(e) => onShowAllCatalogModelsChange(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>
                {t.showAllModels}
                {!showAllCatalogModels && hiddenNonChatCount > 0 ? ` (+${hiddenNonChatCount})` : ''}
              </span>
            </label>
          )}
          <Button
            variant="secondary"
            size="sm"
            disabled={refreshingModels}
            onClick={async () => {
              onError(null);
              setRefreshingModels(true);
              try {
                await onRefreshKeysAndModels(true);
              } catch (err) {
                onError(err instanceof Error ? err.message : t.modelsRefreshFail);
              } finally {
                setRefreshingModels(false);
              }
            }}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshingModels ? 'animate-spin' : ''}`} strokeWidth={1.6} />
            <span>{t.refreshModels}</span>
          </Button>
        </div>
      </div>

      {modelWarnings.length > 0 && (
        <Alert tone="warning">
          <div className="space-y-1">
            {modelWarnings.map((w, i) => (
              <div key={i}>{w}</div>
            ))}
          </div>
        </Alert>
      )}

      <Card padding="none" className="hidden sm:block overflow-x-auto">
        <table aria-label={t.modelCatalogAria} className="w-full text-left border-collapse text-[13px]">
          <thead>
            <tr className="border-b border-[var(--border)] bg-[var(--surface-2)]/50 text-[12px] text-[var(--text-muted)]">
              <th scope="col" className="py-2.5 px-4 font-medium">Model</th>
              <th scope="col" className="py-2.5 px-3 font-medium">Creator</th>
              <th scope="col" className="py-2.5 px-3 font-medium">Provider</th>
              <th scope="col" className="py-2.5 px-3 font-medium">Tier</th>
              <th scope="col" className="py-2.5 px-3 font-medium">Tool-calling</th>
              <th scope="col" className="py-2.5 px-3 font-medium">{t.colVision}</th>
              <th scope="col" className="py-2.5 px-4 font-medium text-right tabular-nums">{t.colContext}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border)]">
            {filteredModels.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-8 px-4 text-center text-[13px] text-[var(--text-muted)]">
                  {t.noModelsForFilter}
                </td>
              </tr>
            ) : (
              filteredModels.map((m) => {
                const identity =
                  m.identity ??
                  resolveModelIdentity({
                    provider: m.provider,
                    modelId: m.id,
                    modelName: m.name,
                  });
                return (
                  <tr key={`${m.providerKeyId}::${m.id}`} className="hover:bg-[var(--surface-2)]/70 transition-colors">
                    <td className="py-2.5 px-4">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="w-7 h-7 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                          <ModelCreatorLogo identity={identity} size={16} />
                        </span>
                        <div className="min-w-0">
                          <div className="font-medium text-[var(--text)] truncate">{m.name}</div>
                          <div className="text-[11px] font-mono text-[var(--text-muted)] truncate">{m.id}</div>
                        </div>
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-[12px] text-[var(--text-muted)] whitespace-nowrap">
                      <span className="text-[var(--text)]">{identity.modelCreatorName}</span>
                      {identity.modelFamily && identity.modelFamily !== identity.modelCreatorName && (
                        <span className="block text-[11px] text-[var(--text-muted)]">{identity.modelFamily}</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3">
                      <ProviderBadge provider={m.provider} label={m.providerLabel} />
                    </td>
                    <td className="py-2.5 px-3">
                      <TierBadge tier={m.tier} locale={user.locale} note={m.tierNote} />
                    </td>
                    <td className="py-2.5 px-3 text-[12px]">
                      <Badge tone={m.toolCalling === 'yes' ? 'success' : 'neutral'} size="xs">
                        {m.toolCalling === 'yes' ? t.yes : m.toolCalling === 'no' ? t.no : t.unknown}
                      </Badge>
                    </td>
                    <td className="py-2.5 px-3 text-[12px]">
                      <Badge tone={m.vision === 'yes' ? 'info' : 'neutral'} size="xs">
                        {m.vision === 'yes' ? t.yes : m.vision === 'no' ? t.no : t.unknown}
                      </Badge>
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-[12px] text-[var(--text-muted)] tabular-nums">
                      {m.maxContext === 'unknown' ? t.unknown : formatCompactNumber(m.maxContext, user.locale)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </Card>

      <div className="sm:hidden space-y-2.5" aria-label={t.modelCatalogAria}>
        {filteredModels.length === 0 ? (
          <Card className="py-8 px-4 text-center text-[13px] text-[var(--text-muted)]">
            {t.noModelsForFilter}
          </Card>
        ) : (
          filteredModels.map((m) => {
            const identity =
              m.identity ??
              resolveModelIdentity({
                provider: m.provider,
                modelId: m.id,
                modelName: m.name,
              });
            return (
              <Card key={`${m.providerKeyId}::${m.id}-card`} padding="none" className="p-3.5 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="w-7 h-7 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                      <ModelCreatorLogo identity={identity} size={16} />
                    </span>
                    <div className="min-w-0">
                      <div className="font-medium text-[13px] text-[var(--text)] truncate">{m.name}</div>
                      <div className="text-[11px] font-mono text-[var(--text-muted)] truncate">{m.id}</div>
                    </div>
                  </div>
                  <TierBadge tier={m.tier} locale={user.locale} note={m.tierNote} />
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <ProviderBadge provider={m.provider} label={m.providerLabel} />
                  <span className="text-[var(--text-muted)]">{identity.modelCreatorName}</span>
                  <span className="font-mono text-[var(--text-muted)] tabular-nums ml-auto">
                    {m.maxContext === 'unknown' ? t.unknown : `${formatCompactNumber(m.maxContext, user.locale)} ctx`}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <Badge tone={m.toolCalling === 'yes' ? 'success' : 'neutral'} size="xs">
                    Tools: {m.toolCalling === 'yes' ? t.yes : m.toolCalling === 'no' ? t.no : t.unknown}
                  </Badge>
                  <Badge tone={m.vision === 'yes' ? 'info' : 'neutral'} size="xs">
                    {t.colVision}: {m.vision === 'yes' ? t.yes : m.vision === 'no' ? t.no : t.unknown}
                  </Badge>
                </div>
              </Card>
            );
          })
        )}
      </div>
    </div>
  );
}
