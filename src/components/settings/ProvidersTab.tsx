import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Loader2,
  Plus,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { CUSTOM_PROVIDER_PRESETS } from '../../../shared/customProviderPresets';
import { COPY, PROVIDER_CATALOG_META } from '../../i18n';
import { api, loadLocalOnlyKeys, updateLocalOnlyKey } from '../../lib/api';
import { testBrowserLocalConnection } from '../../lib/browserLocalOllama';
import type { ModelTier, ProviderKeyRecord, ProviderType, UserProfile } from '../../types';
import { CustomSelect } from '../CustomSelect';
import { ProviderLogo } from '../ModelIdentityBadge';
import { Alert, Badge, Button, Card } from '../ui';

const LOCAL_DEFAULT_URL = { ollama: 'http://localhost:11434', lmstudio: 'http://localhost:1234' } as const;

export interface ProvidersTabProps {
  user: UserProfile;
  keys: ProviderKeyRecord[];
  masterKeyConfigured: boolean;
  decryptionWarning: string | null;
  busyKeyId: string | null;
  onBusyKeyIdChange: (id: string | null) => void;
  onError: (msg: string | null) => void;
  onRefreshKeysAndModels: (forceRefresh?: boolean) => Promise<void>;
  onOpenBuiltInModal: (provider: ProviderType) => void;
  onOpenCustomModal: (presetId?: import('../../../shared/customProviderPresets').CustomProviderPresetId) => void;
  onOpenRotateModal: (keyRecord: ProviderKeyRecord) => void;
  onRequestDeleteKey: (keyRecord: ProviderKeyRecord) => void;
}

export function ProvidersTab({
  user,
  keys,
  masterKeyConfigured,
  decryptionWarning,
  busyKeyId,
  onBusyKeyIdChange,
  onError,
  onRefreshKeysAndModels,
  onOpenBuiltInModal,
  onOpenCustomModal,
  onOpenRotateModal,
  onRequestDeleteKey,
}: ProvidersTabProps) {
  const locale = user.locale;
  const t = COPY[locale];

  async function handleTestSavedKey(k: ProviderKeyRecord) {
    onError(null);
    onBusyKeyIdChange(k.id);
    try {
      if (k.localOnly) {
        const rawLocal = loadLocalOnlyKeys().find((lk) => lk.id === k.id);
        if (!rawLocal) throw new Error(t.providerTestFail);
        const isLocalRuntime = rawLocal.provider === 'ollama' || rawLocal.provider === 'lmstudio';
        let finalOk = false;
        let finalMsg = '';
        try {
          const testRes = await api.testEphemeralKey({
            provider: rawLocal.provider,
            label: rawLocal.label,
            apiKey: rawLocal.apiKey,
            tierDeclared: rawLocal.tierDeclared,
            baseUrl: rawLocal.baseUrl,
            authHeader: rawLocal.authHeader,
            chatPath: rawLocal.chatPath,
            customModels: rawLocal.customModels,
            ...(rawLocal.extraHeaders ? { extraHeaders: rawLocal.extraHeaders } : {}),
          });
          finalOk = testRes.ok;
          finalMsg = testRes.message;
        } catch (serverErr) {
          finalOk = false;
          finalMsg = serverErr instanceof Error ? serverErr.message : t.providerTestFail;
        }
        if (!finalOk && isLocalRuntime) {
          const directUrl =
            rawLocal.baseUrl?.trim() || LOCAL_DEFAULT_URL[rawLocal.provider as 'ollama' | 'lmstudio'];
          const direct = await testBrowserLocalConnection(directUrl);
          if (direct.ok) {
            finalOk = true;
            finalMsg = `${direct.message[locale]} (Browser-Direct)`;
          } else {
            finalMsg = `${finalMsg} — ${direct.message[locale]}`;
          }
        }
        await updateLocalOnlyKey(k.id, {
          lastTestStatus: finalOk ? 'ok' : 'error',
          lastTestMessage: finalMsg,
        });
        if (!finalOk) {
          onError(finalMsg);
        }
      } else {
        await api.testKey(k.id);
      }
      await onRefreshKeysAndModels(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.providerTestFail;
      if (k.localOnly) {
        try {
          await updateLocalOnlyKey(k.id, {
            lastTestStatus: 'error',
            lastTestMessage: msg,
          });
        } catch {
          // Surface original test error while avoiding unhandled rejection
        }
        await onRefreshKeysAndModels(false);
      }
      onError(msg);
    } finally {
      onBusyKeyIdChange(null);
    }
  }

  return (
    <div className="space-y-5 carmen-fade-in">
      {!masterKeyConfigured && (
        <Alert tone="error" title={t.masterKeyTitle}>
          <div className="space-y-1.5">
            <div className="text-[12px] text-[var(--text-muted)]">{t.masterKeyHelp}</div>
            <details className="text-[12px] text-[var(--text-muted)]">
              <summary className="cursor-pointer hover:text-[var(--text)] select-none">
                {t.masterKeyDetailToggle}
              </summary>
              <p className="mt-1 font-mono text-[12px] text-[var(--text)]">{t.masterKeyDetailText}</p>
            </details>
          </div>
        </Alert>
      )}

      {decryptionWarning && <Alert tone="error">{decryptionWarning}</Alert>}

      <Card padding="md" className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-2.5 text-[13px] text-[var(--text-muted)] max-w-[65ch]">
          <ShieldCheck className="w-4 h-4 text-[var(--success-text)] shrink-0 mt-0.5" strokeWidth={1.65} />
          <span>{t.encryptionNotice}</span>
        </div>
        <Button variant="primary" size="sm" onClick={() => onOpenCustomModal()}>
          <Plus className="w-4 h-4" strokeWidth={1.6} />
          <span>{t.addCustomProvider}</span>
        </Button>
      </Card>

      {/* Provider Slots Grid (Anthropic, OpenAI, Coarena AI, OpenRouter, Groq, Gemini, Ollama, LM Studio, Custom) */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
        {PROVIDER_CATALOG_META.map((meta) => {
          const slotKeys = keys.filter((k) => k.provider === meta.id);
          return (
            <Card
              key={meta.id}
              interactive
              padding="md"
              className="flex flex-col justify-between gap-3"
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="w-8 h-8 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-center shrink-0">
                      <ProviderLogo provider={meta.id} size={17} />
                    </span>
                    <h2 className="text-[14px] font-semibold text-[var(--text)] truncate">{meta.name}</h2>
                  </div>
                  {meta.id !== 'custom' && (
                    <a
                      href={meta.keyUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] inline-flex items-center gap-1 whitespace-nowrap"
                    >
                      <span>{t.getKeyLink}</span>
                      <ExternalLink className="w-3 h-3" strokeWidth={1.5} />
                    </a>
                  )}
                </div>
                <p className="mt-1.5 text-[12px] text-[var(--text-muted)] leading-relaxed">
                  {user.locale === 'id' ? meta.noteId : meta.noteEn}
                </p>

                {meta.id === 'custom' && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    {CUSTOM_PROVIDER_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => onOpenCustomModal(preset.id)}
                        className="h-6 px-2 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] hover:border-[var(--accent)] text-[11px] font-medium text-[var(--text)] cursor-pointer"
                      >
                        + {preset.name}
                      </button>
                    ))}
                  </div>
                )}

                {slotKeys.length > 0 && (
                  <div className="mt-3 divide-y divide-[var(--border)] border border-[var(--border)] rounded-[var(--radius-md)] bg-[var(--surface-2)]/70">
                    {slotKeys.map((k) => (
                      <div key={k.id} className="p-2.5 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-[13px] font-medium text-[var(--text)] truncate">{k.label}</span>
                              {k.localOnly && (
                                <Badge tone="info" size="xs" className="shrink-0">
                                  {t.localOnlyBadge}
                                </Badge>
                              )}
                            </div>
                            <div className="text-[12px] text-[var(--text-muted)] font-mono tabular-nums truncate">
                              ••••{k.keyLast4}
                              {k.baseUrl ? ` · ${k.baseUrl}` : ''}
                            </div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={busyKeyId === k.id}
                              onClick={() => void handleTestSavedKey(k)}
                              className="h-7 px-2 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface)] hover:border-[var(--text-muted)] text-[12px] text-[var(--text)] flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                            >
                              {busyKeyId === k.id && <Loader2 className="w-3 h-3 animate-spin" strokeWidth={1.5} />}
                              <span>{t.testConnection}</span>
                            </button>
                            {!k.isServerEnv && (
                              <>
                                <button
                                  type="button"
                                  disabled={busyKeyId === k.id}
                                  aria-label={`${t.rotateKey} ${k.label}`}
                                  title={t.rotateKey}
                                  onClick={() => onOpenRotateModal(k)}
                                  className="h-7 px-2 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface)] hover:border-[var(--text-muted)] text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                                >
                                  <KeyRound className="w-3 h-3" strokeWidth={1.5} />
                                  <span className="hidden sm:inline">{t.rotateKey}</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={busyKeyId === k.id}
                                  aria-label={`${t.delete} ${k.label}`}
                                  onClick={() => onRequestDeleteKey(k)}
                                  className="h-7 w-7 rounded-[var(--radius-sm)] text-[var(--text-muted)] hover:text-[var(--error-text)] hover:bg-[var(--error-soft)] flex items-center justify-center disabled:opacity-50 cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" strokeWidth={1.5} />
                                </button>
                              </>
                            )}
                          </div>
                        </div>

                        {meta.supportsAccountTier && (
                          <div className="flex items-center justify-between gap-2 text-[12px]">
                            <span className="text-[var(--text-muted)]">{t.accountTierLabel}</span>
                            <div className="w-[150px]">
                              <CustomSelect
                                locale={user.locale}
                                ariaLabel={`${t.accountTierModalLabel} ${k.label}`}
                                value={k.tierDeclared}
                                onChange={async (val) => {
                                  onError(null);
                                  try {
                                    if (k.localOnly) {
                                      await updateLocalOnlyKey(k.id, { tierDeclared: val as ModelTier });
                                    } else {
                                      await api.updateKey(k.id, { tierDeclared: val as ModelTier });
                                    }
                                    await onRefreshKeysAndModels(true);
                                  } catch (err) {
                                    onError(err instanceof Error ? err.message : t.providerUpdateTierFail);
                                  }
                                }}
                                align="right"
                                triggerClassName="h-7 bg-[var(--surface)] text-[12px]"
                                options={[
                                  { value: 'free', label: t.filterFree },
                                  { value: 'paid', label: t.filterPaid },
                                  { value: 'unknown', label: t.unknown },
                                ]}
                              />
                            </div>
                          </div>
                        )}

                        {k.lastTestMessage && (
                          <div
                            className={`flex items-start gap-1.5 text-[12px] ${
                              k.lastTestStatus === 'ok'
                                ? 'text-[var(--success-text)]'
                                : 'text-[var(--error-text)]'
                            }`}
                          >
                            {k.lastTestStatus === 'ok' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" strokeWidth={1.6} />
                            ) : (
                              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" strokeWidth={1.6} />
                            )}
                            <span>{k.lastTestMessage}</span>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between pt-2 border-t border-[var(--border)]/60">
                <Badge tone={slotKeys.length > 0 ? 'success' : 'neutral'} dot size="xs">
                  {slotKeys.length > 0 ? `${slotKeys.length} ${t.connectedCount}` : t.notConnected}
                </Badge>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => (meta.id === 'custom' ? onOpenCustomModal() : onOpenBuiltInModal(meta.id))}
                >
                  {meta.id === 'custom' ? t.addCustomProvider : t.addKey}
                </Button>
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
