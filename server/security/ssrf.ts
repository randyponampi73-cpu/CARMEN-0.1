import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';

/**
 * Checks whether an IPv4 or IPv6 address belongs to private, loopback, link-local,
 * CGNAT, multicast, reserved, or IPv4-mapped private ranges.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const ipType = net.isIP(ip);
  if (ipType === 4) {
    const octets = ip.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b, c] = octets;
    return (
      a === 0 || // 0.0.0.0/8
      a === 10 || // 10.0.0.0/8
      a === 127 || // 127.0.0.0/8 loopback
      (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
      (a === 169 && b === 254) || // 169.254.0.0/16 link-local & cloud metadata
      (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
      (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF protocol assignments
      (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 TEST-NET-1
      (a === 192 && b === 168) || // 192.168.0.0/16
      (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
      (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 TEST-NET-2
      (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 TEST-NET-3
      a >= 224 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
    );
  }

  if (ipType === 6) {
    const cleanV6 = ip.split('%')[0];
    const groups = parseIpv6Groups(cleanV6);
    if (!groups) return true;

    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    const isZeroPrefix5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

    // IPv4-mapped (::ffff:0:0/96) — covers ALL canonical & non-canonical forms like 0::ffff:127.0.0.1
    if (isZeroPrefix5 && g5 === 0xffff) {
      const v4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
      return isPrivateOrReservedIp(v4);
    }

    // RFC 4291 / IANA: the entire remaining 0000::/8 prefix is IETF-reserved
    // (covers ::, ::1, ::ffff:0:0:0/96, ::ffff:100:127.0.0.1, deprecated IPv4-compatible ::/96, etc.)
    if ((g0 & 0xff00) === 0) {
      return true;
    }

    // NAT64 (64:ff9b::/96, 64:ff9b:1::/48), 6to4 (2002::/16), Teredo (2001:0::/32)
    if (
      (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 1)) ||
      g0 === 0x2002 ||
      (g0 === 0x2001 && g1 === 0x0000)
    ) {
      return true;
    }

    // Unique local fc00::/7, link-local fe80::/10, deprecated site-local fec0::/10,
    // multicast ff00::/8, discard 100::/64, documentation 2001:db8::/32
    if (
      (g0 & 0xfe00) === 0xfc00 ||
      (g0 & 0xffc0) === 0xfe80 ||
      (g0 & 0xffc0) === 0xfec0 ||
      (g0 & 0xff00) === 0xff00 ||
      (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) ||
      (g0 === 0x2001 && g1 === 0x0db8)
    ) {
      return true;
    }

    return false;
  }

  return true;
}

/**
 * SSRF & endpoint validation for Custom Provider Base URL (PRD Section 5.6).
 * Only permits HTTPS URLs on default port 443 pointing to public hostnames (rejects private/loopback/link-local IPs
 * and web UI paths like /account, /dashboard, /login).
 */
export function validateCustomBaseUrl(rawUrl: string): { valid: boolean; normalized?: string; error?: string } {
  const input = rawUrl.trim();
  if (!input) {
    return { valid: false, error: 'Base URL wajib diisi dari dokumentasi resmi provider.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return { valid: false, error: 'Format Base URL tidak valid. Gunakan alamat HTTPS lengkap.' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Hanya protokol HTTPS yang diizinkan untuk Custom Provider.' };
  }

  if (parsed.port && parsed.port !== '443') {
    return { valid: false, error: 'Hanya port standar HTTPS (443) yang diizinkan untuk Custom Provider.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Base URL tidak boleh memuat kredensial di dalam URL.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === 'ip6-localhost' ||
    host === 'ip6-loopback' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.arpa') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    return { valid: false, error: 'Alamat jaringan lokal atau internal ditolak (perlindungan SSRF).' };
  }

  const ipType = net.isIP(host);
  if (ipType === 4 || ipType === 6) {
    if (isPrivateOrReservedIp(host)) {
      return { valid: false, error: 'Alamat IP privat, internal, atau loopback ditolak (perlindungan SSRF).' };
    }
  } else if (!host.includes('.')) {
    return { valid: false, error: 'Hostname internal tanpa domain publik ditolak (perlindungan SSRF).' };
  }

  const lowerPath = parsed.pathname.toLowerCase();
  if (/(?:^|\/)(?:account|dashboard|login)(?:\/|$)/i.test(lowerPath)) {
    return {
      valid: false,
      error:
        'Alamat ini mengarah ke halaman web (/account, /dashboard, atau /login), bukan API. Periksa Base URL di dokumentasi resmi penyedia.',
    };
  }

  const normalized = parsed.toString().replace(/\/+$/, '');
  return { valid: true, normalized };
}

export type OutboundUrlPolicy = 'custom_provider' | 'public_web' | 'local_provider';

const ALWAYS_BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

/**
 * Parses any valid IPv6 literal (including :: shorthand and trailing IPv4 dotted quad)
 * into 8 canonical 16-bit unsigned integer groups.
 */
function parseIpv6Groups(rawV6: string): number[] | null {
  let clean = rawV6.trim().toLowerCase().split('%')[0];
  if (!clean) return null;

  // Convert trailing embedded IPv4 (e.g. 0::ffff:127.0.0.1) into two 16-bit hex groups
  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
    const v4 = clean.slice(lastColon + 1);
    if (net.isIP(v4) !== 4) return null;
    const octets = v4.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    clean = `${clean.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblParts = clean.split('::');
  if (dblParts.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  if (dblParts.length === 1) {
    const groups = parsePart(dblParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parsePart(dblParts[0]);
  const right = parsePart(dblParts[1]);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function extractMappedIpv4(cleanV6: string): string | null {
  const groups = parseIpv6Groups(cleanV6);
  if (!groups) return null;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
  }
  return null;
}

export function isLoopbackIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const ipType = net.isIP(ip);
  if (ipType === 4) {
    const first = Number(ip.split('.')[0]);
    return first === 127;
  }
  if (ipType === 6) {
    if (ip === '::1') return true;
    const mapped = extractMappedIpv4(ip);
    if (mapped) return isLoopbackIp(mapped);
    const groups = parseIpv6Groups(ip);
    if (!groups) return false;
    return (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 1
    );
  }
  return false;
}

export function isCloudMetadataOrLinkLocalIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const ipType = net.isIP(ip);
  if (ipType === 4) {
    const octets = ip.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = octets;
    return a === 0 || (a === 169 && b === 254) || a >= 224 || ip === '100.100.100.200';
  }
  if (ipType === 6) {
    if (ip === '::') return true;
    const mapped = extractMappedIpv4(ip);
    if (mapped) return isCloudMetadataOrLinkLocalIp(mapped);
    const groups = parseIpv6Groups(ip);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    // All-zero unspecified address (::)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) {
      return true;
    }
    // NAT64 well-known prefix 64:ff9b::/96 — check embedded IPv4 target
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      const embeddedIpv4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
      return isCloudMetadataOrLinkLocalIp(embeddedIpv4);
    }
    // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
    // IPv6 ULA fc00::/7 (includes AWS IMDS IPv6 fd00:ec2::254)
    if ((g0 & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 or multicast ff00::/8
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) {
      return true;
    }
    return false;
  }
  return true;
}

function isRfc1918PrivateIpv4(ip: string): boolean {
  if (net.isIP(ip) !== 4) return false;
  const octets = ip.split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * Validates that an IP resolved for `host.docker.internal` is strictly a loopback address,
 * an RFC1918 private IPv4 Docker/Podman bridge gateway (`10.0.0.0/8`, `172.16.0.0/12`,
 * `192.168.0.0/16`), or an explicit admin-pinned `CARMEN_DOCKER_HOST_GATEWAY_IP`.
 * Strictly rejects public IPv4/IPv6, cloud metadata/link-local, CGNAT, 0.0.0.0, and multicast (C-05).
 */
export function isAllowedDockerHostGatewayIp(rawIp: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!ip || isCloudMetadataOrLinkLocalIp(ip)) return false;
  if (isLoopbackIp(ip)) return true;

  const pinned = (env.CARMEN_DOCKER_HOST_GATEWAY_IP || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (pinned && net.isIP(pinned) !== 0 && !isCloudMetadataOrLinkLocalIp(pinned)) {
    return ip === pinned;
  }

  const ipType = net.isIP(ip);
  if (ipType === 4) {
    return isRfc1918PrivateIpv4(ip);
  }
  if (ipType === 6) {
    // Allow IPv4-mapped RFC1918 addresses (e.g. ::ffff:172.17.0.1) only; reject public/ULA/arbitrary IPv6
    const mapped = extractMappedIpv4(ip);
    return mapped ? isLoopbackIp(mapped) || isRfc1918PrivateIpv4(mapped) : false;
  }
  return false;
}

function normalizeHostPortEntry(rawEntry: string): string | null {
  const trimmed = rawEntry.trim().toLowerCase();
  if (!trimmed) return null;
  let host: string;
  let portStr: string;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1 || trimmed[closeIdx + 1] !== ':') return null;
    host = trimmed.slice(1, closeIdx);
    portStr = trimmed.slice(closeIdx + 2);
  } else {
    const lastColon = trimmed.lastIndexOf(':');
    if (lastColon <= 0) return null;
    host = trimmed.slice(0, lastColon);
    portStr = trimmed.slice(lastColon + 1);
  }
  host = host.replace(/\.+$/, '');
  if (!host || !/^\d{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  // Never permit cloud metadata hostnames or metadata/non-loopback private IPs in the allowlist
  if (ALWAYS_BLOCKED_METADATA_HOSTS.has(host)) return null;
  const ipType = net.isIP(host);
  if (ipType === 4 || ipType === 6) {
    if (isCloudMetadataOrLinkLocalIp(host) || !isLoopbackIp(host)) {
      return null;
    }
    return ipType === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  }
  return `${host}:${port}`;
}

/**
 * Parses `CARMEN_LOCAL_PROVIDER_ALLOWLIST` (comma-separated `host:port`, e.g. `localhost:11434,127.0.0.1:1234`).
 * Default OFF (empty set) when unset. Cloud metadata and non-loopback private IPs are unconditionally dropped.
 */
export function parseLocalProviderAllowlist(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const raw = String(env.CARMEN_LOCAL_PROVIDER_ALLOWLIST || '').trim();
  const allowed = new Set<string>();
  if (!raw) return allowed;
  for (const part of raw.split(',')) {
    const normalized = normalizeHostPortEntry(part);
    if (normalized) allowed.add(normalized);
  }
  return allowed;
}

/**
 * Validates a local LLM provider Base URL (Ollama / LM Studio) against the admin-configured
 * `CARMEN_LOCAL_PROVIDER_ALLOWLIST`. Default OFF when the env var is empty.
 * Never used for Custom Provider (`validateCustomBaseUrl`).
 */
export function validateLocalProviderUrl(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env
): { valid: boolean; normalized?: string; hostPort?: string; error?: string } {
  const allowlist = parseLocalProviderAllowlist(env);
  if (allowlist.size === 0) {
    return {
      valid: false,
      error:
        'Provider lokal dinonaktifkan secara default. Admin harus mengatur env CARMEN_LOCAL_PROVIDER_ALLOWLIST (contoh: localhost:11434,localhost:1234).',
    };
  }

  const input = rawUrl.trim();
  if (!input) {
    return { valid: false, error: 'Base URL provider lokal wajib diisi.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return { valid: false, error: 'Format Base URL provider lokal tidak valid.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Provider lokal hanya mendukung protokol HTTP atau HTTPS.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Base URL provider lokal tidak boleh memuat kredensial di dalam URL.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  if (!host || ALWAYS_BLOCKED_METADATA_HOSTS.has(host)) {
    return { valid: false, error: 'Host metadata cloud selalu diblokir (perlindungan SSRF).' };
  }

  const ipType = net.isIP(host);
  if (ipType === 4 || ipType === 6) {
    if (isCloudMetadataOrLinkLocalIp(host)) {
      return { valid: false, error: 'Alamat IP metadata cloud / link-local selalu diblokir (perlindungan SSRF).' };
    }
    if (!isLoopbackIp(host)) {
      return { valid: false, error: 'Rentang IP privat non-loopback tetap diblokir untuk provider lokal.' };
    }
  }

  const hostPort = ipType === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  if (!allowlist.has(hostPort)) {
    return {
      valid: false,
      error: `Host "${hostPort}" tidak terdaftar di CARMEN_LOCAL_PROVIDER_ALLOWLIST.`,
    };
  }

  const normalized = parsed.toString().replace(/\/+$/, '');
  return { valid: true, normalized, hostPort };
}

/**
 * SSRF validation for public web fetching (`web_fetch` / `web_search`).
 * Permits only public HTTP (port 80) and HTTPS (port 443) URLs without embedded credentials
 * and blocks loopback, private, link-local, metadata, reserved, and single-label internal hosts.
 */
export function validatePublicWebUrl(rawUrl: string): { valid: boolean; normalized?: string; error?: string } {
  const input = rawUrl.trim();
  if (!input) {
    return { valid: false, error: 'URL web wajib diisi.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return { valid: false, error: 'Format URL tidak valid. Gunakan alamat HTTP atau HTTPS lengkap.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'Hanya protokol HTTP dan HTTPS yang diizinkan untuk akses web.' };
  }

  const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
  if (parsed.port && parsed.port !== defaultPort) {
    return { valid: false, error: 'Hanya port standar HTTP (80) dan HTTPS (443) yang diizinkan.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'URL tidak boleh memuat kredensial di dalam alamat.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === 'ip6-localhost' ||
    host === 'ip6-loopback' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.arpa') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    return { valid: false, error: 'Alamat jaringan lokal atau internal ditolak (perlindungan SSRF).' };
  }

  const ipType = net.isIP(host);
  if (ipType === 4 || ipType === 6) {
    if (isPrivateOrReservedIp(host)) {
      return { valid: false, error: 'Alamat IP privat, internal, atau loopback ditolak (perlindungan SSRF).' };
    }
  } else if (!host.includes('.')) {
    return { valid: false, error: 'Hostname internal tanpa domain publik ditolak (perlindungan SSRF).' };
  }

  return { valid: true, normalized: parsed.toString() };
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

export interface ResolvedOutboundTarget {
  valid: boolean;
  normalized?: string;
  resolvedAddress?: string;
  resolvedFamily?: 4 | 6;
  allAddresses?: Array<{ address: string; family: number }>;
  error?: string;
}

/**
 * Resolves DNS for an outbound URL ONCE and blocks any hostname that resolves to private/internal/reserved IPs.
 * Returns the validated IP address + family so the transport can pin the connection directly to that IP
 * without performing a second DNS lookup (eliminates DNS rebinding TOCTOU).
 */
export async function resolveAndValidateOutboundUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup,
  options?: { urlPolicy?: OutboundUrlPolicy; localAllowlistEnv?: NodeJS.ProcessEnv }
): Promise<ResolvedOutboundTarget> {
  const urlPolicy = options?.urlPolicy ?? 'custom_provider';
  const staticCheck =
    urlPolicy === 'public_web'
      ? validatePublicWebUrl(rawUrl)
      : urlPolicy === 'local_provider'
        ? validateLocalProviderUrl(rawUrl, options?.localAllowlistEnv)
        : validateCustomBaseUrl(rawUrl);
  if (!staticCheck.valid || !staticCheck.normalized) {
    return staticCheck;
  }

  const parsed = new URL(staticCheck.normalized);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

  const ipFamily = net.isIP(host);
  if (ipFamily === 4 || ipFamily === 6) {
    if (urlPolicy === 'local_provider') {
      if (isCloudMetadataOrLinkLocalIp(host) || !isLoopbackIp(host)) {
        return {
          valid: false,
          error: 'Alamat IP metadata cloud atau jaringan privat non-loopback diblokir untuk provider lokal.',
        };
      }
    } else if (isPrivateOrReservedIp(host)) {
      return { valid: false, error: 'Alamat IP tujuan termasuk rentang privat/internal (perlindungan SSRF).' };
    }
    return {
      ...staticCheck,
      resolvedAddress: host,
      resolvedFamily: ipFamily,
      allAddresses: [{ address: host, family: ipFamily }],
    };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(host);
  } catch {
    return { valid: false, error: `Host "${host}" tidak dapat diresolusi melalui DNS.` };
  }

  if (!records || records.length === 0) {
    return { valid: false, error: `Host "${host}" tidak memiliki alamat IP yang valid.` };
  }

  for (const rec of records) {
    if (urlPolicy === 'local_provider') {
      if (isCloudMetadataOrLinkLocalIp(rec.address)) {
        return {
          valid: false,
          error: `Host "${host}" mengarah ke alamat metadata cloud / link-local dan diblokir oleh perlindungan SSRF.`,
        };
      }
      // Only `host.docker.internal` may resolve to a non-loopback Docker bridge gateway (strictly
      // RFC1918 private IPv4 or admin-pinned CARMEN_DOCKER_HOST_GATEWAY_IP — NEVER public IPs,
      // CGNAT, multicast, 0.0.0.0, or arbitrary IPv6). All other allowlisted local hosts MUST be loopback.
      const allowDockerGateway = host === 'host.docker.internal';
      if (allowDockerGateway) {
        if (!isAllowedDockerHostGatewayIp(rec.address, options?.localAllowlistEnv)) {
          return {
            valid: false,
            error: `Host "${host}" mengarah ke alamat non-gateway Docker (${rec.address}) dan diblokir (perlindungan DNS rebinding & SSRF).`,
          };
        }
      } else if (!isLoopbackIp(rec.address)) {
        return {
          valid: false,
          error: `Host lokal "${host}" mengarah ke alamat non-loopback (${rec.address}) dan diblokir (perlindungan DNS rebinding & SSRF).`,
        };
      }
    } else if (isPrivateOrReservedIp(rec.address)) {
      return {
        valid: false,
        error: `Host "${host}" mengarah ke alamat jaringan privat/internal dan diblokir oleh perlindungan SSRF.`,
      };
    }
  }

  // Prefer validated IPv4 first if available for widest upstream compatibility, else validated IPv6
  const chosen = records.find((r) => net.isIP(r.address) === 4) || records[0];
  const chosenFamily = (net.isIP(chosen.address) === 6 ? 6 : 4) as 4 | 6;

  return {
    ...staticCheck,
    resolvedAddress: chosen.address,
    resolvedFamily: chosenFamily,
    allAddresses: records,
  };
}

export interface PinnedRequestContext {
  url: string;
  pinnedAddress: string;
  pinnedFamily: 4 | 6;
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
  signal: AbortSignal;
}

export type PinnedTransportFn = (ctx: PinnedRequestContext) => Promise<Response>;

const SAFE_CROSS_ORIGIN_REDIRECT_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-type',
  'user-agent',
  'if-none-match',
  'if-modified-since',
]);

const FORBIDDEN_PROVIDER_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'cookie',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
  'proxy-connection',
]);

export function validateProviderHeaderName(rawName: string): {
  valid: boolean;
  normalized?: string;
  error?: string;
} {
  const name = rawName.trim();
  if (!name) {
    return { valid: false, error: 'Nama header tidak boleh kosong.' };
  }
  if (/[\r\n\0]/.test(name) || name.length > 64 || !/^[A-Za-z0-9-]+$/.test(name)) {
    return { valid: false, error: `Nama header "${name.slice(0, 32)}" tidak valid (hanya huruf, angka, dan tanda hubung).` };
  }
  if (FORBIDDEN_PROVIDER_HEADERS.has(name.toLowerCase())) {
    return { valid: false, error: `Header transport "${name}" tidak diizinkan untuk konfigurasi provider.` };
  }
  return { valid: true, normalized: name };
}

export function validateProviderExtraHeaders(raw: unknown): {
  valid: boolean;
  normalized?: Record<string, string>;
  error?: string;
} {
  if (raw === undefined || raw === null) {
    return { valid: true, normalized: undefined };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, error: 'extraHeaders harus berupa objek key-value string.' };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 10) {
    return { valid: false, error: 'Maksimal 10 custom header tambahan per provider.' };
  }
  const normalized: Record<string, string> = {};
  for (const [rawKey, rawVal] of entries) {
    const keyCheck = validateProviderHeaderName(rawKey);
    if (!keyCheck.valid || !keyCheck.normalized) {
      return { valid: false, error: keyCheck.error || 'Nama custom header tidak valid.' };
    }
    if (typeof rawVal !== 'string') {
      return { valid: false, error: `Nilai header "${keyCheck.normalized}" harus berupa string.` };
    }
    if (/[\r\n\0]/.test(rawVal) || rawVal.length > 4096) {
      return { valid: false, error: `Nilai header "${keyCheck.normalized}" mengandung karakter terlarang atau terlalu panjang.` };
    }
    const trimmedVal = rawVal.trim();
    if (!trimmedVal) continue;
    normalized[keyCheck.normalized] = trimmedVal;
  }
  return { valid: true, normalized: Object.keys(normalized).length > 0 ? normalized : undefined };
}

export function validateProviderChatPath(rawPath: string): {
  valid: boolean;
  normalized?: string;
  error?: string;
} {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { valid: true, normalized: '/chat/completions' };
  }
  if (/[\r\n\0\s]/.test(trimmed) || trimmed.length > 256) {
    return { valid: false, error: 'Chat path mengandung karakter terlarang atau terlalu panjang.' };
  }
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('://') ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes('#') ||
    trimmed.includes('@') ||
    /%2e|%2f|%5c/i.test(trimmed)
  ) {
    return { valid: false, error: 'Chat path harus berupa path relatif yang diawali "/" tanpa traversal.' };
  }
  return { valid: true, normalized: trimmed };
}

function normalizeHeadersToRecord(input?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  const h = new Headers(input);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function normalizeBodyToBuffer(
  body?: BodyInit | null
): Promise<{ buffer: Buffer | null; inferredContentType?: string }> {
  if (body === undefined || body === null) return { buffer: null };
  if (typeof body === 'string') return { buffer: Buffer.from(body, 'utf8') };
  if (Buffer.isBuffer(body)) return { buffer: body };
  if (body instanceof Uint8Array) return { buffer: Buffer.from(body) };
  if (body instanceof ArrayBuffer) return { buffer: Buffer.from(body) };
  if (body instanceof URLSearchParams) {
    return {
      buffer: Buffer.from(body.toString(), 'utf8'),
      inferredContentType: 'application/x-www-form-urlencoded;charset=UTF-8',
    };
  }
  // Fallback for FormData / Blob / ReadableStream — preserve auto-generated multipart boundary Content-Type
  const resp = new Response(body);
  const inferredContentType = resp.headers.get('content-type') || undefined;
  const ab = await resp.arrayBuffer();
  return { buffer: Buffer.from(ab), inferredContentType };
}

/**
 * Executes an HTTP/HTTPS request using Node's native transport with a pinned DNS lookup callback.
 * The underlying TCP socket connects ONLY to `ctx.pinnedAddress` (never re-resolving DNS),
 * while TLS SNI and certificate hostname verification still validate against the original URL hostname.
 */
async function defaultPinnedTransport(ctx: PinnedRequestContext): Promise<Response> {
  const parsed = new URL(ctx.url);
  const isHttps = parsed.protocol === 'https:';
  const transportMod = isHttps ? https : http;

  const pinnedLookup = (
    _hostname: string,
    optsOrCb: unknown,
    maybeCb?: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void
  ) => {
    const cb = typeof optsOrCb === 'function'
      ? (optsOrCb as (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void)
      : maybeCb!;
    const opts = typeof optsOrCb === 'object' && optsOrCb !== null ? (optsOrCb as { all?: boolean }) : {};
    if (opts.all) {
      cb(null, [{ address: ctx.pinnedAddress, family: ctx.pinnedFamily }]);
    } else {
      cb(null, ctx.pinnedAddress, ctx.pinnedFamily);
    }
  };

  return await new Promise<Response>((resolve, reject) => {
    if (ctx.signal.aborted) {
      reject(ctx.signal.reason || new Error('Permintaan dibatalkan.'));
      return;
    }

    const reqHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(ctx.headers)) {
      if (k.toLowerCase() === 'host') continue;
      reqHeaders[k] = v;
    }
    reqHeaders.host = parsed.host;
    if (ctx.body && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['content-length'] = String(ctx.body.byteLength);
    }

    const cleanHostname = parsed.hostname.replace(/^\[|\]$/g, '');
    const reqOptions: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: cleanHostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: ctx.method,
      headers: reqHeaders,
      lookup: pinnedLookup as unknown as https.RequestOptions['lookup'],
      ...(isHttps
        ? {
            ...(net.isIP(cleanHostname) === 0 ? { servername: cleanHostname } : {}),
            rejectUnauthorized: true,
          }
        : {}),
    };

    const req = transportMod.request(reqOptions, (incoming) => {
      try {
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(incoming.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          } else {
            resHeaders.set(k, v);
          }
        }

        const status = incoming.statusCode || 502;
        const statusText = incoming.statusMessage || '';
        const hasNullBody = status === 204 || status === 205 || status === 304 || ctx.method === 'HEAD';
        if (hasNullBody) {
          incoming.resume();
        }
        const webBody = hasNullBody ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);

        resolve(
          new Response(webBody, {
            status,
            statusText,
            headers: resHeaders,
          })
        );
      } catch (err) {
        incoming.destroy();
        reject(err);
      }
    });

    const onAbort = () => {
      req.destroy(ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('Permintaan dibatalkan atau melebihi batas waktu.'));
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    req.on('error', (err) => {
      ctx.signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      ctx.signal.removeEventListener('abort', onAbort);
    });

    if (ctx.body) {
      req.write(ctx.body);
    }
    req.end();
  });
}

export interface SafeFetchOptions {
  timeoutMs?: number;
  streamIdleTimeoutMs?: number;
  maxRedirects?: number;
  enforceCustomUrlPolicy?: boolean;
  urlPolicy?: OutboundUrlPolicy;
  localAllowlistEnv?: NodeJS.ProcessEnv;
  onFinalUrl?: (url: string) => void;
  lookupFn?: DnsLookupFn;
  transportFn?: PinnedTransportFn;
}

function wrapBodyWithIdleTimeout(
  body: ReadableStream<Uint8Array>,
  idleTimeoutMs: number,
  userSignal?: AbortSignal
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  let finished = false;

  const cleanup = () => {
    finished = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (userSignal && onAbort) {
      userSignal.removeEventListener('abort', onAbort);
      onAbort = null;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (userSignal) {
        if (userSignal.aborted) {
          cleanup();
          const abortErr =
            userSignal.reason instanceof Error ? userSignal.reason : new Error('Permintaan dibatalkan.');
          reader.cancel(abortErr).catch(() => {});
          controller.error(abortErr);
          return;
        }
        onAbort = () => {
          if (finished) return;
          cleanup();
          const abortErr =
            userSignal.reason instanceof Error ? userSignal.reason : new Error('Permintaan dibatalkan.');
          reader.cancel(abortErr).catch(() => {});
          controller.error(abortErr);
        };
        userSignal.addEventListener('abort', onAbort, { once: true });
      }
    },
    async pull(controller) {
      if (finished) return;
      if (idleTimer) clearTimeout(idleTimer);
      const idleErr = new Error(
        `Koneksi stream ke provider terputus karena tidak ada data selama ${Math.max(1, Math.round(idleTimeoutMs / 1000))} detik.`
      );
      idleTimer = setTimeout(() => {
        if (finished) return;
        cleanup();
        reader.cancel(idleErr).catch(() => {});
        try {
          controller.error(idleErr);
        } catch {
          // Ignore if already closed/errored
        }
      }, idleTimeoutMs);

      try {
        const { value, done } = await reader.read();
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (finished) return;
        if (done) {
          cleanup();
          controller.close();
          return;
        }
        if (value) controller.enqueue(value);
      } catch (err) {
        cleanup();
        try {
          controller.error(err);
        } catch {
          // Ignore if already errored
        }
      }
    },
    async cancel(reason) {
      cleanup();
      await reader.cancel(reason).catch(() => {});
    },
  },
  { highWaterMark: 0 });
}

/**
 * Performs an outbound HTTP/HTTPS request with zero-TOCTOU DNS pinning, full SSRF validation
 * on initial target and every redirect hop, cross-origin credential header stripping, and enforced timeout.
 * When `streamIdleTimeoutMs` is specified, `timeoutMs` governs connecting/receiving headers while
 * `streamIdleTimeoutMs` enforces per-chunk inactivity timeout across long-lived SSE streams.
 */
export async function safeOutboundFetch(
  url: string,
  init: RequestInit = {},
  options: SafeFetchOptions = {}
): Promise<Response> {
  const {
    timeoutMs = 30_000,
    streamIdleTimeoutMs,
    maxRedirects = 3,
    urlPolicy = 'custom_provider',
    localAllowlistEnv,
    onFinalUrl,
    lookupFn = defaultDnsLookup,
    transportFn = defaultPinnedTransport,
  } = options;
  const effectiveMaxRedirects = urlPolicy === 'local_provider' ? 0 : maxRedirects;

  let currentUrl = url;
  let currentMethod = (init.method || 'GET').toUpperCase();
  let currentHeaders = normalizeHeadersToRecord(init.headers);
  const normalizedBody = await normalizeBodyToBuffer(init.body);
  let currentBody = normalizedBody.buffer;
  if (
    normalizedBody.inferredContentType &&
    !Object.keys(currentHeaders).some((k) => k.toLowerCase() === 'content-type')
  ) {
    currentHeaders['content-type'] = normalizedBody.inferredContentType;
  }

  const hasConnectTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
  const hasStreamIdleTimeout =
    typeof streamIdleTimeoutMs === 'number' && Number.isFinite(streamIdleTimeoutMs) && streamIdleTimeoutMs > 0;

  const connectAbortController = hasConnectTimeout && hasStreamIdleTimeout ? new AbortController() : null;
  const connectTimer = connectAbortController
    ? setTimeout(() => {
        connectAbortController.abort(new Error('Batas waktu koneksi awal ke endpoint tercapai.'));
      }, timeoutMs)
    : null;
  const timeoutSignal = connectAbortController
    ? connectAbortController.signal
    : hasConnectTimeout
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  const combinedSignal: AbortSignal =
    init.signal && timeoutSignal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : init.signal ?? timeoutSignal ?? new AbortController().signal;

  try {
    for (let hop = 0; hop <= effectiveMaxRedirects; hop += 1) {
      // Always validate URL + resolve DNS ONCE + pin IP on EVERY hop (initial and redirects)
      const check = await resolveAndValidateOutboundUrl(currentUrl, lookupFn, { urlPolicy, localAllowlistEnv });
      if (!check.valid || !check.resolvedAddress || !check.resolvedFamily) {
        throw new Error(check.error || 'URL tujuan ditolak oleh kebijakan SSRF.');
      }

      const resolvedUrl = check.normalized || currentUrl;
      const res = await transportFn({
        url: resolvedUrl,
        pinnedAddress: check.resolvedAddress,
        pinnedFamily: check.resolvedFamily,
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        signal: combinedSignal,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          if (connectTimer) clearTimeout(connectTimer);
          onFinalUrl?.(resolvedUrl);
          return res;
        }
        // Drain/cancel redirect body so underlying socket closes cleanly
        try {
          await res.body?.cancel();
        } catch {
          // Ignore
        }
        if (hop === effectiveMaxRedirects) {
          throw new Error('Terlalu banyak pengalihan (redirect) dari endpoint tujuan.');
        }

        const prevOrigin = new URL(currentUrl).origin;
        const nextUrlObj = new URL(location, currentUrl);
        currentUrl = nextUrlObj.toString();

        // RFC 9110: 303 See Other (and 301/302 on POST) converts to GET without body
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
          currentMethod = 'GET';
          currentBody = null;
        }

        // Cross-origin redirect hardening: block forwarding request bodies (e.g. 307/308) and allowlist safe headers only
        if (nextUrlObj.origin !== prevOrigin) {
          if (currentBody !== null) {
            throw new Error('Pengalihan lintas-origin dengan payload body ditolak oleh kebijakan keamanan.');
          }
          const cleaned: Record<string, string> = {};
          for (const [k, v] of Object.entries(currentHeaders)) {
            const lower = k.toLowerCase();
            if (SAFE_CROSS_ORIGIN_REDIRECT_HEADERS.has(lower) && (currentBody !== null || lower !== 'content-type')) {
              cleaned[k] = v;
            }
          }
          currentHeaders = cleaned;
        }
        continue;
      }

      if (connectTimer) clearTimeout(connectTimer);
      onFinalUrl?.(resolvedUrl);
      if (hasStreamIdleTimeout && res.body) {
        const wrappedBody = wrapBodyWithIdleTimeout(res.body, streamIdleTimeoutMs, init.signal ?? undefined);
        return new Response(wrappedBody, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
      }
      return res;
    }
  } catch (err) {
    if (connectTimer) clearTimeout(connectTimer);
    throw err;
  }

  if (connectTimer) clearTimeout(connectTimer);
  throw new Error('Gagal menyelesaikan permintaan keluar.');
}

/**
 * Reads a fetch Response body up to maxBytes to prevent memory exhaustion from oversized upstream payloads.
 */
export async function readResponseTextWithLimit(res: Response, maxBytes = 2 * 1024 * 1024): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('Ukuran respons dari provider melebihi batas aman.');
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('Ukuran respons dari provider melebihi batas aman.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}
