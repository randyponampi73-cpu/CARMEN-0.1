import { AlertCircle, CheckCircle2, ExternalLink, Loader2 } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import {
  CUSTOM_PROVIDER_PRESETS,
  getCustomProviderPreset,
  type CustomProviderPresetId,
} from '../../../shared/customProviderPresets';
import { COPY, PROVIDER_CATALOG_META, PROVIDER_KEY_PLACEHOLDERS } from '../../i18n';
import { api, saveLocalOnlyKey, updateLocalOnlyKey } from '../../lib/api';
import { testBrowserLocalConnection } from '../../lib/browserLocalOllama';
import { isEncryptedIndexedDbVaultSupported } from '../../lib/localKeyVault';
import type {
  Locale,
  ModelTier,
  OllamaModelOptions,
  ProviderKeyRecord,
  ProviderType,
  TriState,
} from '../../types';
import { ModalShell } from '../ConfirmDialog';
import { CustomSelect } from '../CustomSelect';

const LOCAL_DEFAULT_URL = { ollama: 'http://localhost:11434', lmstudio: 'http://localhost:1234' } as const;

function createLocalKeyId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `key_local_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  }
  return `key_local_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export type ProviderModalSpec =
  | { mode: 'builtin'; provider: ProviderType }
  | { mode: 'custom'; presetId?: CustomProviderPresetId }
  | { mode: 'rotate'; editingKey: ProviderKeyRecord };

export interface ProviderKeyModalProps {
  spec: ProviderModalSpec | null;
  locale: Locale;
  onClose: () => void;
  onSaved: (notice: string | null) => void;
  onRefreshKeysAndModels: (forceRefresh?: boolean) => Promise<void>;
}

function computeInitialModalState(spec: ProviderModalSpec) {
  if (spec.mode === 'builtin') {
    const provider = spec.provider;
    const meta = PROVIDER_CATALOG_META.find((p) => p.id === provider);
    return {
      provider,
      presetId: null as CustomProviderPresetId | null,
      label: meta?.name || provider,
      baseUrl:
        provider === 'coarena'
          ? 'https://coarena.ai/api/v1'
          : provider === 'ollama' || provider === 'lmstudio'
            ? LOCAL_DEFAULT_URL[provider]
            : '',
      authHeader: 'Authorization',
      chatPath: '/chat/completions',
      customModels: '',
      tier: (
        provider === 'ollama' || provider === 'lmstudio'
          ? 'free'
          : provider === 'groq' || provider === 'gemini' || provider === 'coarena'
            ? 'unknown'
            : 'paid'
      ) as ModelTier,
      tools: 'unknown' as TriState,
      vision: 'unknown' as TriState,
      localOnly: false,
      ollamaOptions: undefined as OllamaModelOptions | undefined,
    };
  }
  if (spec.mode === 'custom') {
    const preset = spec.presetId ? getCustomProviderPreset(spec.presetId) : null;
    return {
      provider: 'custom' as ProviderType,
      presetId: preset?.id ?? null,
      label: preset?.name ?? '',
      baseUrl: preset?.baseUrl ?? '',
      authHeader: preset?.authHeader ?? 'Authorization',
      chatPath: preset?.chatPath ?? '/chat/completions',
      customModels: preset ? preset.models.join(', ') : '',
      tier: (preset?.tier ?? 'unknown') as ModelTier,
      tools: (preset?.supportsTools ?? 'unknown') as TriState,
      vision: (preset?.supportsVision ?? 'unknown') as TriState,
      localOnly: false,
      ollamaOptions: undefined as OllamaModelOptions | undefined,
    };
  }
  const keyRecord = spec.editingKey;
  return {
    provider: keyRecord.provider,
    presetId: null as CustomProviderPresetId | null,
    label: keyRecord.label,
    baseUrl: keyRecord.baseUrl || '',
    authHeader: keyRecord.authHeader || 'Authorization',
    chatPath: keyRecord.chatPath || '/chat/completions',
    customModels: (keyRecord.customModels || []).join(', '),
    tier: keyRecord.tierDeclared,
    tools: keyRecord.supportsTools,
    vision: keyRecord.supportsVision,
    localOnly: Boolean(keyRecord.localOnly),
    ollamaOptions: keyRecord.ollamaOptions,
  };
}

export function ProviderKeyModal(props: ProviderKeyModalProps) {
  if (!props.spec) return null;
  const specKey =
    props.spec.mode === 'builtin'
      ? `builtin:${props.spec.provider}`
      : props.spec.mode === 'rotate'
        ? `rotate:${props.spec.editingKey.id}`
        : `custom:${props.spec.presetId ?? 'blank'}`;
  return <ProviderKeyModalContent key={specKey} {...props} spec={props.spec} />;
}

interface ProviderKeyModalContentProps extends Omit<ProviderKeyModalProps, 'spec'> {
  spec: ProviderModalSpec;
}

function ProviderKeyModalContent({
  spec,
  locale,
  onClose,
  onSaved,
  onRefreshKeysAndModels,
}: ProviderKeyModalContentProps) {
  const t = COPY[locale];
  const providerModalTitleId = useId();
  const localVaultSupported = isEncryptedIndexedDbVaultSupported();
  const initial = computeInitialModalState(spec);

  const modalMode = spec.mode;
  const editingKey = spec.mode === 'rotate' ? spec.editingKey : null;

  const [formProvider] = useState<ProviderType>(initial.provider);
  const [activePresetId, setActivePresetId] = useState<CustomProviderPresetId | null>(initial.presetId);
  const [formLabel, setFormLabel] = useState(initial.label);
  const [formApiKey, setFormApiKey] = useState('');
  const [formBaseUrl, setFormBaseUrl] = useState(initial.baseUrl);
  const [formAuthHeader, setFormAuthHeader] = useState(initial.authHeader);
  const [formChatPath, setFormChatPath] = useState(initial.chatPath);
  const [formCustomModels, setFormCustomModels] = useState(initial.customModels);
  const [formTier, setFormTier] = useState<ModelTier>(initial.tier);
  const [formTools, setFormTools] = useState<TriState>(initial.tools);
  const [formVision, setFormVision] = useState<TriState>(initial.vision);
  const [formExtraHeaderKey, setFormExtraHeaderKey] = useState('');
  const [formExtraHeaderVal, setFormExtraHeaderVal] = useState('');
  const [formLocalOnly, setFormLocalOnly] = useState(initial.localOnly);

  const activePreset = activePresetId ? getCustomProviderPreset(activePresetId) : null;

  function applyCustomPreset(presetId: CustomProviderPresetId | null) {
    setActivePresetId(presetId);
    setFormError(null);
    setFormTestResult(null);
    if (!presetId) {
      setFormLabel('');
      setFormBaseUrl('');
      setFormAuthHeader('Authorization');
      setFormChatPath('/chat/completions');
      setFormCustomModels('');
      setFormTier('unknown');
      setFormTools('unknown');
      setFormVision('unknown');
      return;
    }
    const preset = getCustomProviderPreset(presetId);
    setFormLabel(preset.name);
    setFormBaseUrl(preset.baseUrl);
    setFormAuthHeader(preset.authHeader);
    setFormChatPath(preset.chatPath);
    setFormCustomModels(preset.models.join(', '));
    setFormTier(preset.tier);
    setFormTools(preset.supportsTools);
    setFormVision(preset.supportsVision);
  }

  const opts = initial.ollamaOptions;
  const [formOllamaNumCtx, setFormOllamaNumCtx] = useState(opts?.num_ctx !== undefined ? String(opts.num_ctx) : '');
  const [formOllamaNumPredict, setFormOllamaNumPredict] = useState(opts?.num_predict !== undefined ? String(opts.num_predict) : '');
  const [formOllamaTemperature, setFormOllamaTemperature] = useState(opts?.temperature !== undefined ? String(opts.temperature) : '');
  const [formOllamaTopP, setFormOllamaTopP] = useState(opts?.top_p !== undefined ? String(opts.top_p) : '');
  const [formOllamaTopK, setFormOllamaTopK] = useState(opts?.top_k !== undefined ? String(opts.top_k) : '');
  const [formOllamaRepeatPenalty, setFormOllamaRepeatPenalty] = useState(opts?.repeat_penalty !== undefined ? String(opts.repeat_penalty) : '');
  const [formOllamaSeed, setFormOllamaSeed] = useState(opts?.seed !== undefined ? String(opts.seed) : '');
  const [formOllamaStop, setFormOllamaStop] = useState(Array.isArray(opts?.stop) ? opts.stop.join(', ') : '');
  const [formOllamaThink, setFormOllamaThink] = useState<'default' | 'on' | 'off'>(
    opts?.think === true ? 'on' : opts?.think === false ? 'off' : 'default'
  );
  const [formOllamaFormatJson, setFormOllamaFormatJson] = useState(opts?.format === 'json');

  const [formError, setFormError] = useState<string | null>(null);
  const [formTestResult, setFormTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [busyAction, setBusyAction] = useState<'form-test' | 'form-save' | null>(null);

  const buildOllamaOptionsFromForm = (): OllamaModelOptions | undefined => {
    if (formProvider !== 'ollama') return undefined;
    const out: OllamaModelOptions = {};
    const parseNum = (s: string): number | undefined => {
      const trimmed = s.trim();
      if (!trimmed) return undefined;
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : undefined;
    };
    const numCtx = parseNum(formOllamaNumCtx);
    if (numCtx !== undefined && numCtx >= 256) out.num_ctx = Math.floor(numCtx);
    const numPredict = parseNum(formOllamaNumPredict);
    if (numPredict !== undefined && (numPredict === -1 || numPredict === -2 || numPredict >= 1)) {
      out.num_predict = Math.floor(numPredict);
    }
    const temp = parseNum(formOllamaTemperature);
    if (temp !== undefined && temp >= 0 && temp <= 5) out.temperature = temp;
    const topP = parseNum(formOllamaTopP);
    if (topP !== undefined && topP > 0 && topP <= 1) out.top_p = topP;
    const topK = parseNum(formOllamaTopK);
    if (topK !== undefined && topK >= 0) out.top_k = Math.floor(topK);
    const rep = parseNum(formOllamaRepeatPenalty);
    if (rep !== undefined && rep >= 0 && rep <= 5) out.repeat_penalty = rep;
    const seed = parseNum(formOllamaSeed);
    if (seed !== undefined) out.seed = Math.floor(seed);
    const stops = formOllamaStop
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 16);
    if (stops.length > 0) out.stop = stops;
    if (formOllamaThink === 'on') out.think = true;
    else if (formOllamaThink === 'off') out.think = false;
    if (formOllamaFormatJson) out.format = 'json';
    return Object.keys(out).length > 0 ? out : undefined;
  };

  const isLocalProvider = formProvider === 'ollama' || formProvider === 'lmstudio';
  const effectiveApiKey = (): string => {
    const k = formApiKey.trim();
    return isLocalProvider && !k ? `${formProvider}-local` : k;
  };

  const [localHealth, setLocalHealth] = useState<{
    key: string;
    enabled: boolean;
    status: string;
    message?: string;
  } | null>(null);
  const localHealthKey = isLocalProvider ? `${formProvider}::${formBaseUrl.trim()}` : '';

  useEffect(() => {
    if (!localHealthKey) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .getLocalProviderHealth(formProvider as 'ollama' | 'lmstudio', formBaseUrl.trim() || undefined)
        .then((res) => {
          if (cancelled) return;
          const first = res.providers?.[0];
          setLocalHealth({
            key: localHealthKey,
            enabled: Boolean(res.enabled),
            status: first?.status || (res.enabled ? 'offline' : 'server_disabled'),
            message: first?.error,
          });
        })
        .catch(() => {
          if (!cancelled) {
            setLocalHealth({ key: localHealthKey, enabled: false, status: 'offline' });
          }
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [localHealthKey, formProvider, formBaseUrl]);

  const effectiveLocalHealth = !localHealthKey
    ? null
    : localHealth && localHealth.key === localHealthKey
      ? { loading: false, enabled: localHealth.enabled, status: localHealth.status, message: localHealth.message }
      : { loading: true, enabled: false, status: 'checking' };

  const selectedModalProviderMeta = useMemo(
    () => PROVIDER_CATALOG_META.find((p) => p.id === formProvider),
    [formProvider]
  );

  async function handleTestFormKey() {
    if (busyAction) return;
    setFormError(null);
    setFormTestResult(null);
    setBusyAction('form-test');
    try {
      const extraHeaders =
        formProvider === 'custom' && formExtraHeaderKey.trim() && formExtraHeaderVal.trim()
          ? { [formExtraHeaderKey.trim()]: formExtraHeaderVal.trim() }
          : undefined;
      const res = await api.testEphemeralKey({
        provider: formProvider,
        label: formLabel || formProvider,
        apiKey: effectiveApiKey(),
        tierDeclared: formTier,
        baseUrl:
          formProvider === 'custom' || formProvider === 'coarena' || isLocalProvider
            ? formBaseUrl.trim() || undefined
            : undefined,
        authHeader: formProvider === 'custom' ? formAuthHeader : undefined,
        chatPath: formProvider === 'custom' ? formChatPath : undefined,
        customModels:
          formProvider === 'custom'
            ? formCustomModels.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined,
        extraHeaders,
      });
      if (!res.ok && isLocalProvider) {
        const directUrl = formBaseUrl.trim() || LOCAL_DEFAULT_URL[formProvider as 'ollama' | 'lmstudio'];
        const direct = await testBrowserLocalConnection(directUrl);
        if (direct.ok) {
          setFormTestResult({
            ok: true,
            message:
              locale === 'id'
                ? `${direct.message.id} (Terhubung langsung dari browser — aktifkan mode Local-Only bila CARMEN berjalan remote.)`
                : `${direct.message.en} (Connected directly from browser — enable Local-Only mode when CARMEN is hosted remotely.)`,
          });
          return;
        }
        setFormTestResult({ ok: false, message: `${res.message} — ${direct.message[locale]}` });
        return;
      }
      setFormTestResult({ ok: res.ok, message: res.message });
    } catch (err) {
      if (isLocalProvider) {
        const directUrl = formBaseUrl.trim() || LOCAL_DEFAULT_URL[formProvider as 'ollama' | 'lmstudio'];
        const direct = await testBrowserLocalConnection(directUrl);
        if (direct.ok) {
          setFormTestResult({
            ok: true,
            message:
              locale === 'id'
                ? `${direct.message.id} (Mode Browser-Direct aktif.)`
                : `${direct.message.en} (Browser-Direct mode active.)`,
          });
          return;
        }
        setFormTestResult({ ok: false, message: direct.message[locale] });
        return;
      }
      setFormTestResult({ ok: false, message: err instanceof Error ? err.message : t.providerTestFail });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveFormKey(e: React.FormEvent) {
    e.preventDefault();
    if (busyAction) return;
    setFormError(null);
    setBusyAction('form-save');
    try {
      const extraHeaders =
        formExtraHeaderKey.trim() && formExtraHeaderVal.trim()
          ? { [formExtraHeaderKey.trim()]: formExtraHeaderVal.trim() }
          : undefined;
      const parsedCustomModels =
        formProvider === 'custom'
          ? formCustomModels.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
      const ollamaOptions = buildOllamaOptionsFromForm();
      const fallbackDefaultLabel =
        formProvider === 'coarena'
          ? 'Coarena AI'
          : formProvider === 'custom'
            ? 'Custom Provider'
            : selectedModalProviderMeta?.name || formProvider;

      let savedEphemeralOnly = false;
      if (modalMode === 'rotate' && editingKey) {
        const rotatedApiKey = formApiKey.trim();
        if (editingKey.localOnly) {
          const persistRes = await updateLocalOnlyKey(editingKey.id, {
            label: formLabel.trim() || editingKey.label,
            ...(rotatedApiKey ? { apiKey: rotatedApiKey } : {}),
            tierDeclared: formTier,
            baseUrl:
              formProvider === 'custom' || formProvider === 'coarena' || isLocalProvider
                ? formBaseUrl.trim() || undefined
                : undefined,
            authHeader: formProvider === 'custom' ? formAuthHeader.trim() : undefined,
            chatPath: formProvider === 'custom' ? formChatPath.trim() : undefined,
            customModels: parsedCustomModels,
            ...(extraHeaders ? { extraHeaders } : {}),
            supportsTools: formTools,
            supportsVision: formVision,
            ollamaOptions,
          });
          savedEphemeralOnly = persistRes.ephemeralOnly;
        } else {
          await api.updateKey(editingKey.id, {
            label: formLabel.trim() || editingKey.label,
            ...(rotatedApiKey ? { apiKey: rotatedApiKey } : {}),
            tierDeclared: formTier,
            baseUrl:
              formProvider === 'custom' || formProvider === 'coarena' || isLocalProvider
                ? formBaseUrl.trim() || undefined
                : undefined,
            authHeader: formProvider === 'custom' ? formAuthHeader.trim() : undefined,
            chatPath: formProvider === 'custom' ? formChatPath.trim() : undefined,
            customModels: parsedCustomModels,
            ...(extraHeaders ? { extraHeaders } : {}),
            supportsTools: formTools,
            supportsVision: formVision,
            ...(formProvider === 'ollama' ? { ollamaOptions: ollamaOptions ?? null } : {}),
          });
        }
      } else if (formLocalOnly) {
        const trimmedApiKey = effectiveApiKey();
        const localId = createLocalKeyId();
        const persistRes = await saveLocalOnlyKey({
          id: localId,
          provider: formProvider,
          label: formLabel.trim() || fallbackDefaultLabel,
          apiKey: trimmedApiKey,
          keyLast4: trimmedApiKey.slice(-4),
          tierDeclared: formTier,
          baseUrl:
            formProvider === 'custom' || formProvider === 'coarena' || isLocalProvider
              ? formBaseUrl.trim() || undefined
              : undefined,
          authHeader: formProvider === 'custom' ? formAuthHeader.trim() : undefined,
          chatPath: formProvider === 'custom' ? formChatPath.trim() : undefined,
          customModels: parsedCustomModels,
          ...(extraHeaders ? { extraHeaders } : {}),
          supportsTools: formTools,
          supportsVision: formVision,
          ollamaOptions,
          createdAt: new Date().toISOString(),
        });
        savedEphemeralOnly = persistRes.ephemeralOnly;
      } else {
        await api.addKey({
          provider: formProvider,
          label: formLabel.trim() || fallbackDefaultLabel,
          apiKey: effectiveApiKey(),
          tierDeclared: formTier,
          baseUrl:
            formProvider === 'custom' || formProvider === 'coarena' || isLocalProvider
              ? formBaseUrl.trim() || undefined
              : undefined,
          authHeader: formProvider === 'custom' ? formAuthHeader.trim() : undefined,
          chatPath: formProvider === 'custom' ? formChatPath.trim() : undefined,
          customModels: parsedCustomModels,
          extraHeaders,
          supportsTools: formTools,
          supportsVision: formVision,
          ...(formProvider === 'ollama' && ollamaOptions ? { ollamaOptions } : {}),
        });
      }
      await onRefreshKeysAndModels(true);
      onSaved(savedEphemeralOnly ? t.localOnlyEphemeralSavedNotice : null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t.providerSaveFail);
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <ModalShell
      open
      onClose={onClose}
      busy={busyAction !== null}
      ariaLabelledBy={providerModalTitleId}
      maxWidthClass="max-w-[540px]"
      className="p-5"
    >
      <div className="flex items-center justify-between gap-2 mb-4">
        <h2 id={providerModalTitleId} className="text-[16px] font-semibold text-[var(--text)]">
          {modalMode === 'rotate'
            ? `${t.rotateKeyTitle} · ${editingKey?.label || selectedModalProviderMeta?.name || formProvider}`
            : modalMode === 'custom'
              ? t.modalAddCustomTitle
              : `${t.addKey} · ${selectedModalProviderMeta?.name || formProvider}`}
        </h2>
        {formProvider === 'coarena' && (
          <a
            href="https://coarena.ai/developers"
            target="_blank"
            rel="noopener noreferrer"
            className="text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] inline-flex items-center gap-1"
          >
            <span>coarena.ai/developers</span>
            <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.5} />
          </a>
        )}
      </div>

      {modalMode === 'rotate' && (
        <div className="mb-4 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-muted)]">
          {t.rotateKeyHint}
        </div>
      )}

      {formProvider === 'coarena' && (
        <div className="mb-4 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-muted)] space-y-1">
          <div>{t.coarenaAdapterInfo}</div>
          <a
            href="https://coarena.ai/account/api/keys"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-[var(--accent-text)] hover:underline"
          >
            <span>coarena.ai/account/api/keys</span>
            <ExternalLink className="w-3 h-3" strokeWidth={1.5} />
          </a>
        </div>
      )}

      {formProvider === 'custom' && modalMode === 'custom' && (
        <div className="mb-4 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)] p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-[var(--text)]">
              {locale === 'id' ? 'Preset OpenAI-Compatible Populer' : 'Popular OpenAI-Compatible Presets'}
            </span>
            {activePreset && (
              <a
                href={activePreset.keyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] text-[var(--accent-text)] hover:underline inline-flex items-center gap-1"
              >
                <span>{t.getKeyLink}</span>
                <ExternalLink className="w-3 h-3" strokeWidth={1.5} />
              </a>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {CUSTOM_PROVIDER_PRESETS.map((preset) => {
              const selected = activePresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyCustomPreset(preset.id)}
                  className={`h-7 px-2.5 rounded-[var(--radius-sm)] border text-[12px] font-medium cursor-pointer ${
                    selected
                      ? 'border-[var(--accent)] bg-[var(--surface)] text-[var(--text)]'
                      : 'border-[var(--border-strong)] bg-[var(--surface)]/60 text-[var(--text-muted)] hover:text-[var(--text)]'
                  }`}
                >
                  {preset.name}
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => applyCustomPreset(null)}
              className={`h-7 px-2.5 rounded-[var(--radius-sm)] border text-[12px] font-medium cursor-pointer ${
                activePresetId === null
                  ? 'border-[var(--accent)] bg-[var(--surface)] text-[var(--text)]'
                  : 'border-[var(--border-strong)] bg-[var(--surface)]/60 text-[var(--text-muted)] hover:text-[var(--text)]'
              }`}
            >
              {locale === 'id' ? 'Kustom Lainnya' : 'Other Custom'}
            </button>
          </div>
          {activePreset && (
            <p className="text-[11px] text-[var(--text-muted)]">
              {locale === 'id' ? activePreset.noteId : activePreset.noteEn}
            </p>
          )}
        </div>
      )}

      <form onSubmit={handleSaveFormKey} className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="prov-label" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
              {t.displayNameLabel}
            </label>
            <input
              id="prov-label"
              required
              value={formLabel}
              onChange={(e) => setFormLabel(e.target.value)}
              placeholder={formProvider === 'coarena' ? 'Coarena AI' : 'Custom Provider'}
              className="w-full h-9 sm:h-8 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2.5 text-[13px] text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor="prov-tier" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
              {t.accountTierModalLabel}
            </label>
            <CustomSelect
              id="prov-tier"
              locale={locale}
              ariaLabel={t.accountTierModalLabel}
              value={formTier}
              onChange={(val) => setFormTier(val as ModelTier)}
              options={[
                { value: 'free', label: t.filterFree },
                { value: 'paid', label: t.filterPaid },
                { value: 'unknown', label: t.unknown },
              ]}
            />
          </div>
        </div>

        {formProvider === 'coarena' && (
          <div>
            <label htmlFor="prov-coarena-baseurl" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
              {t.coarenaBaseUrlLabel}
            </label>
            <input
              id="prov-coarena-baseurl"
              type="url"
              value={formBaseUrl}
              onChange={(e) => setFormBaseUrl(e.target.value)}
              placeholder="https://coarena.ai/api/v1"
              className="w-full h-9 sm:h-8 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2.5 text-[13px] font-mono text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
            />
          </div>
        )}

        {isLocalProvider && (
          <div>
            <div className="flex items-center justify-between gap-2 mb-1">
              <label htmlFor="prov-local-baseurl" className="block text-[12px] font-medium text-[var(--text-muted)]">
                {t.localBaseUrlLabel}
              </label>
              {effectiveLocalHealth && (
                <span
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] border text-[11px] font-medium ${
                    effectiveLocalHealth.loading
                      ? 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--text-muted)]'
                      : effectiveLocalHealth.status === 'healthy'
                        ? 'border-[var(--success)]/40 bg-[var(--success-soft)] text-[var(--success-text)]'
                        : effectiveLocalHealth.status === 'server_disabled'
                          ? 'border-[var(--warning)]/40 bg-[var(--warning-soft)] text-[var(--warning-text)]'
                          : 'border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--text-muted)]'
                  }`}
                >
                  {effectiveLocalHealth.loading
                    ? locale === 'id'
                      ? 'Memeriksa server...'
                      : 'Checking server...'
                    : effectiveLocalHealth.status === 'healthy'
                      ? locale === 'id'
                        ? 'Server: Terhubung'
                        : 'Server: Healthy'
                      : effectiveLocalHealth.status === 'server_disabled'
                        ? locale === 'id'
                          ? 'Server: Nonaktif (Mode Browser-Direct tersedia)'
                          : 'Server: Disabled (Browser-Direct available)'
                        : 'Server: Offline'}
                </span>
              )}
            </div>
            <input
              id="prov-local-baseurl"
              type="url"
              required
              value={formBaseUrl}
              onChange={(e) => setFormBaseUrl(e.target.value)}
              placeholder={LOCAL_DEFAULT_URL[formProvider as 'ollama' | 'lmstudio']}
              className="w-full h-9 sm:h-8 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2.5 text-[13px] font-mono text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-[var(--text-muted)]">{t.localCorsHint}</p>
            {formProvider === 'ollama' && (
              <details className="mt-3 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-2)]/60 px-3 py-2">
                <summary className="cursor-pointer text-[12px] font-medium text-[var(--text)] select-none">
                  {locale === 'id'
                    ? 'Parameter Model Ollama (Opsional — Tanpa Batas CARMEN)'
                    : 'Ollama Model Parameters (Optional — Unrestricted Local Mode)'}
                </summary>
                <p className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                  {locale === 'id'
                    ? 'Biarkan kosong untuk memakai kapasitas bawaan model & hardware lokal Anda. CARMEN tidak membatasi token, durasi, atau langkah agen untuk Ollama lokal.'
                    : 'Leave blank to use your local model and hardware defaults. CARMEN applies zero artificial token, duration, or step caps for local Ollama.'}
                </p>
                <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                  <div>
                    <label htmlFor="ollama-num-ctx" className="block text-[11px] text-[var(--text-muted)] mb-0.5">
                      num_ctx (Context)
                    </label>
                    <input
                      id="ollama-num-ctx"
                      type="number"
                      min={256}
                      value={formOllamaNumCtx}
                      onChange={(e) => setFormOllamaNumCtx(e.target.value)}
                      placeholder="e.g. 32768"
                      className="w-full h-7 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2 text-[12px] font-mono text-[var(--text)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ollama-num-predict" className="block text-[11px] text-[var(--text-muted)] mb-0.5">
                      num_predict (-1 = unlimited)
                    </label>
                    <input
                      id="ollama-num-predict"
                      type="number"
                      min={-2}
                      value={formOllamaNumPredict}
                      onChange={(e) => setFormOllamaNumPredict(e.target.value)}
                      placeholder="-1"
                      className="w-full h-7 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2 text-[12px] font-mono text-[var(--text)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ollama-temperature" className="block text-[11px] text-[var(--text-muted)] mb-0.5">
                      temperature
                    </label>
                    <input
                      id="ollama-temperature"
                      type="number"
                      step="0.05"
                      min={0}
                      max={5}
                      value={formOllamaTemperature}
                      onChange={(e) => setFormOllamaTemperature(e.target.value)}
                      placeholder="0.7"
                      className="w-full h-7 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2 text-[12px] font-mono text-[var(--text)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ollama-top-p" className="block text-[11px] text-[var(--text-muted)] mb-0.5">
                      top_p
                    </label>
                    <input
                      id="ollama-top-p"
                      type="number"
                      step="0.05"
                      min={0.01}
                      max={1}
                      value={formOllamaTopP}
                      onChange={(e) => setFormOllamaTopP(e.target.value)}
                      placeholder="0.9"
                      className="w-full h-7 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2 text-[12px] font-mono text-[var(--text)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ollama-top-k" className="block text-[11px] text-[var(--text-muted)] mb-0.5">
                      top_k
                    </label>
                    <input
                      id="ollama-top-k"
                      type="number"
                      min={0}
                      value={formOllamaTopK}
                      onChange={(e) => setFormOllamaTopK(e.target.value)}
                      placeholder="40"
                      className="w-full h-7 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2 text-[12px] font-mono text-[var(--text)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ollama-repeat-penalty" className="block text-[11px] text-[var(--text-muted)] mb-0.5">
                      repeat_penalty
                    </label>
                    <input
                      id="ollama-repeat-penalty"
                      type="number"
                      step="0.05"
                      min={0}
                      max={5}
                      value={formOllamaRepeatPenalty}
                      onChange={(e) => setFormOllamaRepeatPenalty(e.target.value)}
                      placeholder="1.1"
                      className="w-full h-7 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2 text-[12px] font-mono text-[var(--text)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ollama-seed" className="block text-[11px] text-[var(--text-muted)] mb-0.5">
                      seed
                    </label>
                    <input
                      id="ollama-seed"
                      type="number"
                      value={formOllamaSeed}
                      onChange={(e) => setFormOllamaSeed(e.target.value)}
                      placeholder="auto"
                      className="w-full h-7 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2 text-[12px] font-mono text-[var(--text)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="ollama-think" className="block text-[11px] text-[var(--text-muted)] mb-0.5">
                      think (Reasoning)
                    </label>
                    <select
                      id="ollama-think"
                      value={formOllamaThink}
                      onChange={(e) => setFormOllamaThink(e.target.value as 'default' | 'on' | 'off')}
                      className="w-full h-7 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2 text-[12px] text-[var(--text)]"
                    >
                      <option value="default">{locale === 'id' ? 'Default model' : 'Model default'}</option>
                      <option value="on">{locale === 'id' ? 'Aktif (true)' : 'Enabled (true)'}</option>
                      <option value="off">{locale === 'id' ? 'Nonaktif (false)' : 'Disabled (false)'}</option>
                    </select>
                  </div>
                </div>
                <div className="mt-2.5">
                  <label htmlFor="ollama-stop" className="block text-[11px] text-[var(--text-muted)] mb-0.5">
                    stop ({locale === 'id' ? 'pisahkan dengan koma' : 'comma-separated'})
                  </label>
                  <input
                    id="ollama-stop"
                    type="text"
                    value={formOllamaStop}
                    onChange={(e) => setFormOllamaStop(e.target.value)}
                    placeholder="</end>, ###"
                    className="w-full h-7 rounded-[5px] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2 text-[12px] font-mono text-[var(--text)]"
                  />
                </div>
                <label className="mt-2 flex items-center gap-2 text-[11px] text-[var(--text-muted)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formOllamaFormatJson}
                    onChange={(e) => setFormOllamaFormatJson(e.target.checked)}
                  />
                  <span>
                    {locale === 'id'
                      ? 'Paksa format output JSON terstruktur (format: "json")'
                      : 'Enforce structured JSON output (format: "json")'}
                  </span>
                </label>
              </details>
            )}
          </div>
        )}

        {formProvider === 'custom' && (
          <>
            <div>
              <label htmlFor="prov-baseurl" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
                {t.customBaseUrlLabel}
              </label>
              <input
                id="prov-baseurl"
                type="url"
                required
                value={formBaseUrl}
                onChange={(e) => setFormBaseUrl(e.target.value)}
                placeholder={t.onboardingBaseUrlPlaceholder}
                className="w-full h-9 sm:h-8 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2.5 text-[13px] font-mono text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="prov-auth-hdr" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
                  {t.authHeaderLabel}
                </label>
                <input
                  id="prov-auth-hdr"
                  value={formAuthHeader}
                  onChange={(e) => setFormAuthHeader(e.target.value)}
                  placeholder="Authorization"
                  className="w-full h-9 sm:h-8 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2.5 text-[13px] font-mono text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="prov-chat-path" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
                  {t.chatPathLabel}
                </label>
                <input
                  id="prov-chat-path"
                  value={formChatPath}
                  onChange={(e) => setFormChatPath(e.target.value)}
                  placeholder="/chat/completions"
                  className="w-full h-9 sm:h-8 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2.5 text-[13px] font-mono text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
                />
              </div>
            </div>
            <div>
              <label htmlFor="prov-models" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
                {t.onboardingManualModelsLabel}
              </label>
              <input
                id="prov-models"
                value={formCustomModels}
                onChange={(e) => setFormCustomModels(e.target.value)}
                placeholder={t.onboardingManualModelsPlaceholder}
                className="w-full h-9 sm:h-8 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2.5 text-[13px] font-mono text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="prov-tools" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
                  {t.supportsToolsLabel}
                </label>
                <CustomSelect
                  id="prov-tools"
                  locale={locale}
                  ariaLabel={t.supportsToolsLabel}
                  value={formTools}
                  onChange={(val) => setFormTools(val as TriState)}
                  options={[
                    { value: 'unknown', label: t.unknown },
                    { value: 'yes', label: t.yes },
                    { value: 'no', label: t.no },
                  ]}
                />
              </div>
              <div>
                <label htmlFor="prov-vision" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
                  {t.supportsVisionLabel}
                </label>
                <CustomSelect
                  id="prov-vision"
                  locale={locale}
                  ariaLabel={t.supportsVisionLabel}
                  value={formVision}
                  onChange={(val) => setFormVision(val as TriState)}
                  options={[
                    { value: 'unknown', label: t.unknown },
                    { value: 'yes', label: t.yes },
                    { value: 'no', label: t.no },
                  ]}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                value={formExtraHeaderKey}
                onChange={(e) => setFormExtraHeaderKey(e.target.value)}
                placeholder={t.extraHeaderNamePlaceholder}
                aria-label={t.extraHeaderNamePlaceholder}
                className="h-9 sm:h-8 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2.5 text-[12px] font-mono text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
              />
              <input
                type="password"
                autoComplete="off"
                value={formExtraHeaderVal}
                onChange={(e) => setFormExtraHeaderVal(e.target.value)}
                placeholder={t.extraHeaderValPlaceholder}
                aria-label={t.extraHeaderValPlaceholder}
                className="h-9 sm:h-8 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2.5 text-[12px] font-mono text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
              />
            </div>
          </>
        )}

        <div>
          <label htmlFor="prov-apikey" className="block text-[12px] font-medium text-[var(--text-muted)] mb-1">
            {isLocalProvider ? t.localApiKeyOptionalLabel : 'API Key'}
          </label>
          <input
            id="prov-apikey"
            type="password"
            required={!isLocalProvider}
            autoComplete="off"
            spellCheck={false}
            value={formApiKey}
            onChange={(e) => setFormApiKey(e.target.value)}
            placeholder={modalMode === 'rotate' ? t.rotationPlaceholder : PROVIDER_KEY_PLACEHOLDERS[formProvider]}
            className="w-full h-9 sm:h-8 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] px-2.5 text-[13px] font-mono text-[var(--text)] focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent)] focus:outline-none"
          />
        </div>

        {modalMode !== 'rotate' && (
          <div className="space-y-2 pt-1">
            <label className="flex items-center gap-2 text-[12px] text-[var(--text)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={formLocalOnly}
                onChange={(e) => setFormLocalOnly(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>{t.localOnlyToggleLabel}</span>
            </label>
            {formLocalOnly && (
              <div
                data-testid="local-only-vault-notice"
                className="rounded-[var(--radius-sm)] border border-[var(--warning)] bg-[var(--warning-soft)] px-3 py-2 text-[12px] text-[var(--warning-text)]"
              >
                {localVaultSupported ? t.localOnlyWarningNotice : t.localOnlyUnsupportedNotice}
              </div>
            )}
          </div>
        )}

        {formError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--error)] bg-[var(--error-soft)] px-3 py-2 text-[12px] text-[var(--error-text)]"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.6} />
            <span>{formError}</span>
          </div>
        )}

        {formTestResult && (
          <div
            role="status"
            className={`flex items-start gap-2 rounded-[var(--radius-sm)] border px-3 py-2 text-[12px] ${
              formTestResult.ok
                ? 'border-[var(--success)] bg-[var(--success-soft)] text-[var(--success-text)]'
                : 'border-[var(--error)] bg-[var(--error-soft)] text-[var(--error-text)]'
            }`}
          >
            {formTestResult.ok ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.6} />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.6} />
            )}
            <span>{formTestResult.message}</span>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={onClose}
            className="h-9 sm:h-8 px-3 rounded-[var(--radius-sm)] border border-[var(--border-strong)] text-[13px] text-[var(--text-muted)] hover:text-[var(--text)] disabled:opacity-50 cursor-pointer"
          >
            {t.cancel}
          </button>
          <button
            type="button"
            disabled={(!formApiKey.trim() && !isLocalProvider) || busyAction !== null}
            onClick={() => void handleTestFormKey()}
            className="h-9 sm:h-8 px-3 rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--surface-2)] hover:border-[var(--text-muted)] text-[13px] font-medium text-[var(--text)] disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
          >
            {busyAction === 'form-test' && <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.6} />}
            <span>{t.testConnection}</span>
          </button>
          <button
            type="submit"
            disabled={(!formApiKey.trim() && !isLocalProvider) || busyAction !== null}
            className="h-9 sm:h-8 px-4 rounded-[var(--radius-sm)] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-[13px] font-medium flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
          >
            {busyAction === 'form-save' && <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.6} />}
            <span>{t.save}</span>
          </button>
        </div>
      </form>
    </ModalShell>
  );
}
