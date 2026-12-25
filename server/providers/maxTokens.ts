export const MAX_OUTPUT_TOKENS_CEILING = 32_768;
export const DEFAULT_UNKNOWN_MAX_OUTPUT_TOKENS = 32_768;
export const FALLBACK_MAX_OUTPUT_TOKENS = 8_192;
export const MIN_OUTPUT_TOKENS_FLOOR = 1_024;

const OUTPUT_TOKEN_LIMIT_PATTERN =
  /\b(?:max_tokens|max_completion_tokens|max_output_tokens|output_tokens|completion_tokens|output\s+tokens?|completion\s+tokens?|max\s+output|fewer\s+max_tokens)\b/i;

const CREDIT_REJECTION_PATTERN =
  /\b(?:credits?|afford|insufficient_credits|insufficient_quota|payment\s+required|credit\s+balance)\b/i;

export function resolveMaxOutputTokens(maxOutput: number | 'unknown' | null | undefined): number {
  if (typeof maxOutput === 'number' && Number.isFinite(maxOutput) && maxOutput > 0) {
    return Math.max(MIN_OUTPUT_TOKENS_FLOOR, Math.min(MAX_OUTPUT_TOKENS_CEILING, Math.floor(maxOutput)));
  }
  return DEFAULT_UNKNOWN_MAX_OUTPUT_TOKENS;
}

export function isMaxTokensOrCreditRejection(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 402 && status !== 422) {
    return false;
  }
  if (status === 402) {
    return true;
  }
  const text = String(bodyText || '');
  return OUTPUT_TOKEN_LIMIT_PATTERN.test(text) || CREDIT_REJECTION_PATTERN.test(text);
}

export function getFallbackMaxOutputTokens(params: {
  status: number;
  bodyText: string;
  currentMaxTokens: number;
  alreadyRetried: boolean;
}): number | null {
  if (params.alreadyRetried || params.currentMaxTokens <= FALLBACK_MAX_OUTPUT_TOKENS) {
    return null;
  }
  if (!isMaxTokensOrCreditRejection(params.status, params.bodyText)) {
    return null;
  }
  return FALLBACK_MAX_OUTPUT_TOKENS;
}
