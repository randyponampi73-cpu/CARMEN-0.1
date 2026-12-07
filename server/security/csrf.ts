// ============================================================
// CSRF Origin Validation & Reverse Proxy Normalization Helpers
// ============================================================

const VALID_HOSTNAME_RE = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)$/;
const VALID_CODESPACE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/;

const MANAGED_HTTPS_PROXY_HOST_PATTERNS: RegExp[] = [
  // GitHub Codespaces forwarded preview ports
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?-\d+\.(?:app\.github\.dev|githubpreview\.dev)$/i,
  // Google AI Studio & Cloud Run managed HTTPS proxy hosts
  /^ais-(?:dev|pre)-[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app$/i,
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.run\.app$/i,
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.scf\.usercontent\.com$/i,
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.usercontent\.goog$/i,
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.aistudio\.google\.com$/i,
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.cloudworkstations\.dev$/i,
  // Vercel & Netlify managed HTTPS deployments
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.vercel\.app$/i,
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.netlify\.app$/i,
];

/**
 * Normalizes an HTTP/HTTPS URL or Origin header into a canonical lowercase origin
 * (`scheme://hostname` or `scheme://hostname:non-default-port`), stripping default ports (`:443`/`:80`).
 * Rejects wildcards, `null`, userinfo credentials, and non-HTTP(S) schemes.
 */
export function normalizeHttpOrigin(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'null' || trimmed.length > 512) {
    return null;
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname) return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Safely validates and normalizes a `Host` or `X-Forwarded-Host` value against the effective scheme,
 * stripping default ports (`:443` for https, `:80` for http) and rejecting header-injection characters.
 */
export function normalizeHostHeader(
  rawHost: string | undefined | null,
  proto: 'http' | 'https'
): { host: string; hostname: string; origin: string } | null {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim().replace(/^["']|["']$/g, '').trim();
  if (!trimmed || trimmed.length > 255) return null;
  if (/[\s/\\@#?,\r\n]/.test(trimmed) || trimmed.includes('..')) return null;

  let hostnamePart = trimmed;
  let portPart = '';
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx < 2) return null;
    hostnamePart = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest) {
      if (!rest.startsWith(':')) return null;
      portPart = rest.slice(1);
    }
  } else {
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      if (trimmed.indexOf(':', colonIdx + 1) !== -1) return null;
      hostnamePart = trimmed.slice(0, colonIdx);
      portPart = trimmed.slice(colonIdx + 1);
    }
  }

  if (!hostnamePart || !VALID_HOSTNAME_RE.test(hostnamePart)) return null;
  if (portPart) {
    if (!/^\d{1,5}$/.test(portPart)) return null;
    const portNum = Number(portPart);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }

  try {
    const parsed = new URL(`${proto}://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/') return null;
    return {
      host: parsed.host.toLowerCase(),
      hostname: parsed.hostname.toLowerCase(),
      origin: parsed.origin.toLowerCase(),
    };
  } catch {
    return null;
  }
}

/**
 * Extracts a proxy-added entry from a comma-separated forwarded header chain using the trusted hop count
 * from the right-hand (proxy-appended) side rather than blindly reading client-controlled index `0`.
 */
export function extractTrustedProxyHeaderHop(rawHeader: string | undefined | null, hopCount = 1): string {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) return '';
  const parts = rawHeader
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';
  const safeHops = Number.isInteger(hopCount) && hopCount >= 1 ? hopCount : 1;
  const idx = Math.max(0, parts.length - safeHops);
  return parts[idx] || '';
}

/**
 * Safely parses RFC 7239 `Forwarded: for=...;proto=https;host=...` (rightmost trusted hop).
 */
export function parseForwardedHeader(
  forwardedRaw: string | undefined | null,
  hopCount = 1
): { host?: string; proto?: 'http' | 'https' } {
  const hop = extractTrustedProxyHeaderHop(forwardedRaw, hopCount);
  if (!hop) return {};
  const out: { host?: string; proto?: 'http' | 'https' } = {};
  for (const segment of hop.split(';')) {
    const eqIdx = segment.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = segment.slice(0, eqIdx).trim().toLowerCase();
    const val = segment.slice(eqIdx + 1).trim().replace(/^"|"$/g, '').trim();
    if (!val) continue;
    if (key === 'host' && !out.host) {
      out.host = val;
    } else if (key === 'proto' && !out.proto) {
      const lower = val.toLowerCase();
      if (lower === 'http' || lower === 'https') out.proto = lower;
    }
  }
  return out;
}

export function isManagedHttpsProxyHostname(hostname: string): boolean {
  const clean = String(hostname || '').trim().toLowerCase();
  if (!clean || clean.includes('..') || clean.startsWith('.') || clean.endsWith('.')) return false;
  return MANAGED_HTTPS_PROXY_HOST_PATTERNS.some((re) => re.test(clean));
}

function isLocalHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase();
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '0.0.0.0' || clean === '::1' || clean === '[::1]';
}

function addAiStudioPairedOrigin(origins: Set<string>, origin: string): void {
  try {
    const parsed = new URL(origin);
    if (/^ais-(dev|pre)-[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app$/i.test(parsed.hostname)) {
      const pairedHost = parsed.hostname.startsWith('ais-dev-')
        ? parsed.hostname.replace(/^ais-dev-/i, 'ais-pre-')
        : parsed.hostname.replace(/^ais-pre-/i, 'ais-dev-');
      origins.add(`${parsed.protocol}//${pairedHost}`.toLowerCase());
    }
  } catch {
    // ignore
  }
}

/**
 * Resolves explicit and platform-injected trusted application origins from environment variables:
 * - `CARMEN_TRUSTED_ORIGINS` (comma-separated explicit http(s) origins; wildcards `*` strictly ignored)
 * - `APP_URL` (fallback trusted application origin + AI Studio ais-dev/ais-pre pairing)
 * - `CARMEN_DOMAIN` (custom public domain -> https://<domain>)
 * - Platform runtime env vars: GitHub Codespaces (`CODESPACE_NAME` + `GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN`),
 *   Vercel (`VERCEL_URL`, `VERCEL_BRANCH_URL`, `VERCEL_PROJECT_PRODUCTION_URL`),
 *   Netlify (`URL`, `DEPLOY_PRIME_URL`, `DEPLOY_URL`), Railway/Render.
 */
export function resolveExplicitTrustedAppOrigins(
  env: NodeJS.ProcessEnv = process.env,
  localPort?: number | string
): Set<string> {
  const origins = new Set<string>();

  const addOriginCandidate = (raw: string | undefined | null, defaultHttpsIfBareHost = false) => {
    if (!raw || typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '*') return;
    let normalized = normalizeHttpOrigin(trimmed);
    if (!normalized && defaultHttpsIfBareHost && !trimmed.includes('://')) {
      const bare = normalizeHostHeader(trimmed, 'https');
      if (bare) normalized = bare.origin;
    }
    if (normalized) {
      origins.add(normalized);
      addAiStudioPairedOrigin(origins, normalized);
    }
  };

  // 1. Explicit CARMEN_TRUSTED_ORIGINS (comma-separated)
  if (env.CARMEN_TRUSTED_ORIGINS) {
    for (const entry of env.CARMEN_TRUSTED_ORIGINS.split(',')) {
      addOriginCandidate(entry, false);
    }
  }

  // 2. APP_URL fallback
  addOriginCandidate(env.APP_URL, false);

  // 3. CARMEN_DOMAIN custom domain
  if (env.CARMEN_DOMAIN && env.CARMEN_DOMAIN.trim() && env.CARMEN_DOMAIN.trim() !== '*') {
    const rawDom = env.CARMEN_DOMAIN.trim();
    if (/^https?:\/\//i.test(rawDom)) {
      addOriginCandidate(rawDom, false);
    } else {
      const httpsNorm = normalizeHostHeader(rawDom, 'https');
      if (httpsNorm) {
        origins.add(httpsNorm.origin);
        addAiStudioPairedOrigin(origins, httpsNorm.origin);
        if (isLocalHostname(httpsNorm.hostname)) {
          const httpNorm = normalizeHostHeader(rawDom, 'http');
          if (httpNorm) origins.add(httpNorm.origin);
        }
      }
    }
  }

  // 4. GitHub Codespaces runtime env vars (CODESPACE_NAME + GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN)
  const codespaceName = (env.CODESPACE_NAME || '').trim().toLowerCase();
  if (codespaceName && VALID_CODESPACE_NAME_RE.test(codespaceName)) {
    const csDomain = (env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev').trim().toLowerCase();
    if (VALID_HOSTNAME_RE.test(csDomain)) {
      const ports = new Set<string>();
      const envPort = (env.PORT || '3000').trim();
      if (/^\d{1,5}$/.test(envPort)) ports.add(envPort);
      if (localPort !== undefined && /^\d{1,5}$/.test(String(localPort))) {
        ports.add(String(localPort));
      }
      for (const port of ports) {
        addOriginCandidate(`https://${codespaceName}-${port}.${csDomain}`, false);
      }
    }
  }

  // 5. Vercel / Netlify / Railway / Render runtime env vars
  addOriginCandidate(env.VERCEL_URL, true);
  addOriginCandidate(env.VERCEL_BRANCH_URL, true);
  addOriginCandidate(env.VERCEL_PROJECT_PRODUCTION_URL, true);
  addOriginCandidate(env.URL, false);
  addOriginCandidate(env.DEPLOY_PRIME_URL, false);
  addOriginCandidate(env.DEPLOY_URL, false);
  addOriginCandidate(env.RAILWAY_PUBLIC_DOMAIN, true);
  addOriginCandidate(env.RENDER_EXTERNAL_URL, false);

  return origins;
}

export interface CsrfOriginEvaluationInput {
  originHeader?: string | null;
  refererHeader?: string | null;
  secFetchSite?: string | null;
  hostHeader?: string | null;
  forwardedHostHeader?: string | null;
  forwardedProtoHeader?: string | null;
  forwardedHeader?: string | null;
  isHttps: boolean;
  trustProxyEnabled: boolean;
  trustProxyHops: number;
  peerIsTrustedProxy: boolean;
  localPort?: number | string;
  env?: NodeJS.ProcessEnv;
}

export type CsrfOriginEvaluationResult =
  | {
      allowed: true;
      reason: string;
      matchedOrigin?: string;
    }
  | {
      allowed: false;
      code: 'CSRF_FORBIDDEN';
      reason: string;
      message: string;
      diagnostic: {
        reason: string;
        sourceOrigin: string;
        requestHost: string;
        forwardedHostAccepted: string;
        trustProxyEnabled: boolean;
        peerIsTrustedProxy: boolean;
      };
    };

/**
 * Evaluates CSRF origin compatibility across direct access, reverse proxies, GitHub Codespaces,
 * Google AI Studio, Cloud Run, Vercel, Netlify, and explicit custom domains without trusting
 * client-spoofed `X-Forwarded-Host` headers or wildcard origins.
 */
export function evaluateCsrfOrigin(input: CsrfOriginEvaluationInput): CsrfOriginEvaluationResult {
  const env = input.env ?? process.env;
  const originHeader = typeof input.originHeader === 'string' ? input.originHeader.trim() : '';
  const refererHeader = typeof input.refererHeader === 'string' ? input.refererHeader.trim() : '';

  // Reject explicit `Origin: null` (sandboxed iframes / data: / cross-site opaque redirects)
  if (originHeader.toLowerCase() === 'null') {
    return {
      allowed: false,
      code: 'CSRF_FORBIDDEN',
      reason: 'null_origin',
      message: 'Permintaan lintas origin ditolak (perlindungan CSRF).',
      diagnostic: {
        reason: 'null_origin',
        sourceOrigin: 'null',
        requestHost: String(input.hostHeader || '').slice(0, 128),
        forwardedHostAccepted: 'none',
        trustProxyEnabled: input.trustProxyEnabled,
        peerIsTrustedProxy: input.peerIsTrustedProxy,
      },
    };
  }

  const sourceHeader = originHeader || refererHeader;
  if (!sourceHeader) {
    const fetchSite = String(input.secFetchSite || '').trim().toLowerCase();
    if (fetchSite === 'cross-site') {
      return {
        allowed: false,
        code: 'CSRF_FORBIDDEN',
        reason: 'missing_origin_cross_site',
        message: 'Permintaan lintas situs ditolak (perlindungan CSRF).',
        diagnostic: {
          reason: 'missing_origin_cross_site',
          sourceOrigin: 'missing',
          requestHost: String(input.hostHeader || '').slice(0, 128),
          forwardedHostAccepted: 'none',
          trustProxyEnabled: input.trustProxyEnabled,
          peerIsTrustedProxy: input.peerIsTrustedProxy,
        },
      };
    }
    return { allowed: true, reason: 'no_source_header_non_cross_site' };
  }

  const sourceOrigin = normalizeHttpOrigin(sourceHeader);
  if (!sourceOrigin) {
    return {
      allowed: false,
      code: 'CSRF_FORBIDDEN',
      reason: 'invalid_source_header',
      message: 'Header Origin/Referer tidak valid (perlindungan CSRF).',
      diagnostic: {
        reason: 'invalid_source_header',
        sourceOrigin: 'invalid',
        requestHost: String(input.hostHeader || '').slice(0, 128),
        forwardedHostAccepted: 'none',
        trustProxyEnabled: input.trustProxyEnabled,
        peerIsTrustedProxy: input.peerIsTrustedProxy,
      },
    };
  }

  const explicitOrigins = resolveExplicitTrustedAppOrigins(env, input.localPort);
  const allowedOrigins = new Set<string>(explicitOrigins);

  // Determine whether explicit non-local public domain/origin configuration is pinned
  const hasExplicitNonLocalConfig = Array.from(explicitOrigins).some((orig) => {
    try {
      return !isLocalHostname(new URL(orig).hostname);
    } catch {
      return false;
    }
  });

  // Direct Host header (normalized with effective protocol; prevents http:// downgrade when server is HTTPS)
  const effectiveProto: 'http' | 'https' = input.isHttps ? 'https' : 'http';
  const normalizedDirectHost = normalizeHostHeader(input.hostHeader, effectiveProto);
  if (normalizedDirectHost) {
    allowedOrigins.add(normalizedDirectHost.origin);
    // Allow http://localhost:<port> for local dev even if behind TLS termination hint on loopback
    if (isLocalHostname(normalizedDirectHost.hostname) && effectiveProto === 'https') {
      const localHttp = normalizeHostHeader(input.hostHeader, 'http');
      if (localHttp) allowedOrigins.add(localHttp.origin);
    }
  }

  // Trusted reverse proxy forwarded host (strict anti-spoofing!)
  let forwardedHostAccepted = 'none';
  if (input.trustProxyEnabled && input.peerIsTrustedProxy) {
    const rfc7239 = parseForwardedHeader(input.forwardedHeader, input.trustProxyHops);
    const rawFwdHost =
      extractTrustedProxyHeaderHop(input.forwardedHostHeader, input.trustProxyHops) || rfc7239.host || '';
    const rawFwdProto = (
      extractTrustedProxyHeaderHop(input.forwardedProtoHeader, input.trustProxyHops) ||
      rfc7239.proto ||
      ''
    ).toLowerCase();
    const fwdProto: 'http' | 'https' =
      rawFwdProto === 'https' ? 'https' : rawFwdProto === 'http' ? 'http' : effectiveProto;

    const normalizedFwdHost = normalizeHostHeader(rawFwdHost, fwdProto);
    if (normalizedFwdHost) {
      const codespaceEnvName = (env.CODESPACE_NAME || '').trim().toLowerCase();
      const isCodespaceHost = /\.(?:app\.github\.dev|githubpreview\.dev)$/i.test(normalizedFwdHost.hostname);
      const matchesPinnedCodespace =
        !codespaceEnvName ||
        !isCodespaceHost ||
        normalizedFwdHost.hostname.startsWith(`${codespaceEnvName}-`);

      const matchesExplicitOrigin = explicitOrigins.has(normalizedFwdHost.origin);
      const matchesDirectHost =
        Boolean(normalizedDirectHost) && normalizedFwdHost.hostname === normalizedDirectHost!.hostname;
      const isTrustedManagedHttpsProxy =
        fwdProto === 'https' &&
        isManagedHttpsProxyHostname(normalizedFwdHost.hostname) &&
        matchesPinnedCodespace &&
        (!hasExplicitNonLocalConfig || matchesExplicitOrigin);

      if (matchesExplicitOrigin || matchesDirectHost || isTrustedManagedHttpsProxy) {
        allowedOrigins.add(normalizedFwdHost.origin);
        addAiStudioPairedOrigin(allowedOrigins, normalizedFwdHost.origin);
        forwardedHostAccepted = normalizedFwdHost.origin;
      } else {
        forwardedHostAccepted = 'rejected_untrusted_forwarded_host';
      }
    }
  }

  if (allowedOrigins.has(sourceOrigin)) {
    return { allowed: true, reason: 'matched_trusted_origin', matchedOrigin: sourceOrigin };
  }

  return {
    allowed: false,
    code: 'CSRF_FORBIDDEN',
    reason: 'origin_mismatch',
    message: 'Permintaan lintas origin ditolak (perlindungan CSRF).',
    diagnostic: {
      reason: 'origin_mismatch',
      sourceOrigin,
      requestHost: normalizedDirectHost?.origin || String(input.hostHeader || '').slice(0, 128),
      forwardedHostAccepted,
      trustProxyEnabled: input.trustProxyEnabled,
      peerIsTrustedProxy: input.peerIsTrustedProxy,
    },
  };
}


