/**
 * Scrubs known secrets and common API key token prefixes from logs or error messages
 * so keys never leak into logs, responses, or exported files (PRD 5.5 & 8.9).
 */
const RUNTIME_SECRET_ENV_KEYS = [
  'CARMEN_MASTER_KEY',
  'CARMEN_MASTER_KEY_PREVIOUS',
  'SESSION_SECRET',
  'PREVIEW_TOKEN_SECRET',
  'ENCRYPTION_SECRET',
  'ENCRYPTION_SECRET_PREVIOUS',
  'CARMEN_DEMO_PASSWORD',
  'DATABASE_URL',
  'DIRECT_URL',
  'REDIS_URL',
  'GEMINI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GROQ_API_KEY',
  'COARENA_API_KEY',
  'GITHUB_TOKEN',
  'VERCEL_TOKEN',
  'NETLIFY_AUTH_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
] as const;

function collectRuntimeEnvSecrets(): string[] {
  const out: string[] = [];
  for (const key of RUNTIME_SECRET_ENV_KEYS) {
    const val = process.env[key]?.trim();
    if (!val || val.length < 8) continue;
    out.push(val);
    if (key === 'DATABASE_URL' || key === 'DIRECT_URL' || key === 'REDIS_URL') {
      try {
        const parsed = new URL(val);
        if (parsed.password && parsed.password.length >= 8) {
          out.push(parsed.password);
          try {
            const decoded = decodeURIComponent(parsed.password);
            if (decoded.length >= 8) out.push(decoded);
          } catch {
            // Ignore malformed percent-encoding
          }
        }
      } catch {
        // Ignore unparseable URI
      }
    }
  }
  return out;
}

export function scrubSecrets(text: string, activeSecrets: string[] = []): string {
  let clean = text;
  const uniqueSecrets = new Set<string>([...activeSecrets, ...collectRuntimeEnvSecrets()]);
  for (const secret of uniqueSecrets) {
    if (secret && secret.length >= 8) {
      clean = clean.split(secret).join('[REDACTED_KEY]');
    }
  }
  clean = clean
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\bsk-or-v1-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\bgsk_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\bcoa_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_KEY]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_KEY]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_KEY]')
    .replace(/(Bearer\s+)[^\s,;'"<>]{12,}/gi, '$1[REDACTED_KEY]')
    .replace(/(Authorization\s*[:=]\s*Basic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1[REDACTED_KEY]')
    .replace(/((?:X-API-Key|X-Goog-API-Key)\s*[:=]\s*)[^\s,;'"<>]{6,}/gi, '$1[REDACTED_KEY]')
    .replace(/(postgres(?:ql)?:\/\/[^:@/\s]+:)([^@/\s]+)(@)/gi, '$1[REDACTED_KEY]$3')
    .replace(/(rediss?:\/\/[^:@/\s]*:)([^@/\s]+)(@)/gi, '$1[REDACTED_KEY]$3')
    .replace(
      /((?:https?|mysql|mariadb|mongodb(?:\+srv)?|amqps?|ftps?|sftp|ssh):\/\/[^:@/\s]+:)([^@/\s]+)(@)/gi,
      '$1[REDACTED_KEY]$3'
    )
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
      '[REDACTED_PRIVATE_KEY]'
    )
    .replace(/(carmen_session=)[^\s;,'"]+/gi, '$1[REDACTED_SESSION]')
    .replace(/(X-Carmen-Preview-Token\s*[:=]\s*)[A-Za-z0-9._-]+/gi, '$1[REDACTED_PREVIEW_TOKEN]')
    .replace(/(\/preview\/[^/\s?#]+\/t\/)[A-Za-z0-9._-]+/gi, '$1[REDACTED_PREVIEW_TOKEN]')
    .replace(/([?&]pt=)[A-Za-z0-9._-]+/gi, '$1[REDACTED_PREVIEW_TOKEN]')
    .replace(/(carmen_preview_[A-Za-z0-9_-]+=)[^\s;,'"]+/gi, '$1[REDACTED_PREVIEW_TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]*)?/g, '[REDACTED_PREVIEW_TOKEN]');
  return clean;
}
