import type { ModelTier, TriState } from '../src/types';

export type CustomProviderPresetId = 'deepseek' | 'mistral' | 'xai';

export interface CustomProviderPreset {
  id: CustomProviderPresetId;
  name: string;
  baseUrl: string;
  chatPath: string;
  authHeader: string;
  models: string[];
  tier: ModelTier;
  supportsTools: TriState;
  supportsVision: TriState;
  keyUrl: string;
  docsUrl: string;
  keyPlaceholder: string;
  noteId: string;
  noteEn: string;
}

/**
 * Verified OpenAI-compatible presets layered on top of CARMEN's `custom` provider adapter.
 * Base URLs and model IDs verified against official vendor documentation (Dec 2026):
 * - DeepSeek: https://api-docs.deepseek.com/ & https://api-docs.deepseek.com/quick_start/pricing/
 * - Mistral AI: https://docs.mistral.ai/models & https://docs.mistral.ai/inference/conversations/function-calling
 * - xAI: https://docs.x.ai/developers/models & https://docs.x.ai/developers/pricing
 */
export const CUSTOM_PROVIDER_PRESETS: readonly CustomProviderPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    chatPath: '/chat/completions',
    authHeader: 'Authorization',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    tier: 'paid',
    supportsTools: 'yes',
    supportsVision: 'yes',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    docsUrl: 'https://api-docs.deepseek.com/',
    keyPlaceholder: 'sk-...',
    noteId: 'Preset OpenAI-compatible untuk DeepSeek (V4.1 Flash multimodal & V4 Pro).',
    noteEn: 'OpenAI-compatible preset for DeepSeek (multimodal V4.1 Flash & V4 Pro).',
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai/v1',
    chatPath: '/chat/completions',
    authHeader: 'Authorization',
    models: [
      'mistral-large-4-0',
      'mistral-small-latest',
      'codestral-latest',
      'ministral-14b-latest',
      'ministral-8b-latest',
    ],
    tier: 'paid',
    supportsTools: 'yes',
    supportsVision: 'yes',
    keyUrl: 'https://console.mistral.ai/api-keys',
    docsUrl: 'https://docs.mistral.ai/models',
    keyPlaceholder: 'Mistral API key...',
    noteId: 'Preset OpenAI-compatible untuk Mistral Large 4, Mistral Small 4, Codestral, dan Ministral 3.',
    noteEn: 'OpenAI-compatible preset for Mistral Large 4, Mistral Small 4, Codestral, and Ministral 3.',
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    baseUrl: 'https://api.x.ai/v1',
    chatPath: '/chat/completions',
    authHeader: 'Authorization',
    models: ['grok-4.7', 'grok-4.7-latest'],
    tier: 'paid',
    supportsTools: 'yes',
    supportsVision: 'yes',
    keyUrl: 'https://console.x.ai/',
    docsUrl: 'https://docs.x.ai/developers/models',
    keyPlaceholder: 'xai-...',
    noteId: 'Preset OpenAI-compatible untuk xAI Grok (Grok 4.7, konteks 500k, teks & gambar).',
    noteEn: 'OpenAI-compatible preset for xAI Grok (Grok 4.7, 500k context, text & image).',
  },
] as const;

export function getCustomProviderPreset(id: CustomProviderPresetId): CustomProviderPreset {
  const found = CUSTOM_PROVIDER_PRESETS.find((preset) => preset.id === id);
  if (!found) {
    throw new Error(`Unknown custom provider preset: ${id}`);
  }
  return found;
}

export function buildCustomPresetAdapterConfig(
  presetId: CustomProviderPresetId,
  apiKey: string,
  overrides: {
    providerKeyId?: string;
    label?: string;
    customModels?: string[];
  } = {}
) {
  const preset = getCustomProviderPreset(presetId);
  return {
    providerKeyId: overrides.providerKeyId || `key_preset_${preset.id}`,
    provider: 'custom' as const,
    label: overrides.label || preset.name,
    apiKey,
    tierDeclared: preset.tier,
    baseUrl: preset.baseUrl,
    authHeader: preset.authHeader,
    chatPath: preset.chatPath,
    customModels: overrides.customModels ?? [...preset.models],
    supportsTools: preset.supportsTools,
    supportsVision: preset.supportsVision,
  };
}
