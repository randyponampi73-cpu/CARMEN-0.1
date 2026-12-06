import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { tokenizeSqlForValidation } from './db/sqlLexer';

export const MIN_MASTER_KEY_LENGTH = 32;

export const MASTER_KEY_MISSING_ERROR =
  'ENCRYPTION_SECRET atau CARMEN_MASTER_KEY belum diatur. Atur minimal 32 karakter di Secrets sebelum menyimpan key.';

export const MASTER_KEY_TOO_SHORT_ERROR =
  'ENCRYPTION_SECRET atau CARMEN_MASTER_KEY terlalu pendek (minimal 32 karakter).';

const VAULT_V2_PREFIX = 'v2:';
const VAULT_V3_PREFIX = 'v3:';
const VAULT_SCRYPT_SALT = 'carmen-secret-vault-scrypt-v2';

interface DerivedVaultKey {
  raw: string;
  kid: string;
  scryptKey: Buffer;
  legacyShaKey: Buffer;
}

const derivedVaultKeyCache = new Map<string, DerivedVaultKey>();

function deriveVaultKeyMaterial(raw: string): DerivedVaultKey {
  const cached = derivedVaultKeyCache.get(raw);
  if (cached) return cached;
  const scryptKey = crypto.scryptSync(raw, VAULT_SCRYPT_SALT, 32, { N: 16384, r: 8, p: 1 });
  const legacyShaKey = crypto.createHash('sha256').update(raw, 'utf8').digest();
  const kid = crypto.createHash('sha256').update(scryptKey).digest('hex').slice(0, 8);
  const entry: DerivedVaultKey = { raw, kid, scryptKey, legacyShaKey };
  if (derivedVaultKeyCache.size > 16) derivedVaultKeyCache.clear();
  derivedVaultKeyCache.set(raw, entry);
  return entry;
}

function readEncryptionSecretRaw(): string | undefined {
  const enc = process.env.ENCRYPTION_SECRET?.trim();
  if (enc) return enc;
  const master = process.env.CARMEN_MASTER_KEY?.trim();
  return master || undefined;
}

function readPreviousEncryptionSecretsRaw(): string[] {
  const combined = [
    process.env.ENCRYPTION_SECRET_PREVIOUS || '',
    process.env.CARMEN_MASTER_KEY_PREVIOUS || '',
  ]
    .filter(Boolean)
    .join(',');
  if (!combined.trim()) return [];
  return Array.from(
    new Set(
      combined
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length >= MIN_MASTER_KEY_LENGTH)
    )
  );
}

export function getMasterKeyConfigurationError(): string | null {
  const raw = readEncryptionSecretRaw();
  if (!raw) return MASTER_KEY_MISSING_ERROR;
  if (raw.length < MIN_MASTER_KEY_LENGTH) return MASTER_KEY_TOO_SHORT_ERROR;
  return null;
}

export function isMasterKeyConfigured(): boolean {
  return getMasterKeyConfigurationError() === null;
}

function getValidatedSecretRaw(): string {
  const raw = readEncryptionSecretRaw();
  if (!raw) {
    throw new Error(MASTER_KEY_MISSING_ERROR);
  }
  if (raw.length < MIN_MASTER_KEY_LENGTH) {
    throw new Error(MASTER_KEY_TOO_SHORT_ERROR);
  }
  return raw;
}

function getAllVaultKeyMaterials(): DerivedVaultKey[] {
  const current = deriveVaultKeyMaterial(getValidatedSecretRaw());
  const all: DerivedVaultKey[] = [current];
  for (const prevRaw of readPreviousEncryptionSecretsRaw()) {
    if (prevRaw === current.raw) continue;
    all.push(deriveVaultKeyMaterial(prevRaw));
  }
  return all;
}

export function getCurrentVaultKeyId(): string {
  return deriveVaultKeyMaterial(getValidatedSecretRaw()).kid;
}

function decryptWithKey(raw: Buffer, key: Buffer): string {
  if (raw.length < 28) {
    throw new Error('Encrypted payload is corrupted');
  }
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/**
 * Encrypts sensitive strings (API keys, env secrets, custom headers) with AES-256-GCM.
 * Stored format: "v3:<kid>:" + base64(iv[12] + authTag[16] + ciphertext) using scrypt-derived key.
 */
export function encryptSecret(plaintext: string): string {
  const mat = deriveVaultKeyMaterial(getValidatedSecretRaw());
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', mat.scryptKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VAULT_V3_PREFIX}${mat.kid}:${Buffer.concat([iv, tag, encrypted]).toString('base64')}`;
}

export function decryptSecret(payload: string): string {
  const materials = getAllVaultKeyMaterials();

  if (payload.startsWith(VAULT_V3_PREFIX)) {
    const rest = payload.slice(VAULT_V3_PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) {
      throw new Error('Encrypted v3 payload missing key id');
    }
    const kid = rest.slice(0, sep);
    const raw = Buffer.from(rest.slice(sep + 1), 'base64');
    // Prioritize matching key id first, then fallback across configured rotation keys
    const ordered = [...materials.filter((m) => m.kid === kid), ...materials.filter((m) => m.kid !== kid)];
    let lastErr: unknown;
    for (const mat of ordered) {
      try {
        return decryptWithKey(raw, mat.scryptKey);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Failed to decrypt v3 payload');
  }

  if (payload.startsWith(VAULT_V2_PREFIX)) {
    const raw = Buffer.from(payload.slice(VAULT_V2_PREFIX.length), 'base64');
    let lastErr: unknown;
    for (const mat of materials) {
      try {
        return decryptWithKey(raw, mat.scryptKey);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Failed to decrypt v2 payload');
  }

  const raw = Buffer.from(payload, 'base64');
  let lastErr: unknown;
  for (const mat of materials) {
    try {
      return decryptWithKey(raw, mat.scryptKey);
    } catch {
      try {
        return decryptWithKey(raw, mat.legacyShaKey);
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Failed to decrypt legacy payload');
}

export function maskSecretLast4(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length <= 4) return '****';
  return trimmed.slice(-4);
}

const PASSWORD_SCRYPT_PREFIX = 'scrypt';
const PASSWORD_SCRYPT_N = 32768;
const PASSWORD_SCRYPT_R = 8;
const PASSWORD_SCRYPT_P = 1;
const PASSWORD_SCRYPT_KEYLEN = 64;
const PASSWORD_SCRYPT_MAXMEM = 64 * 1024 * 1024;
const DUMMY_PASSWORD_HASH = `${PASSWORD_SCRYPT_PREFIX}$${PASSWORD_SCRYPT_N}$${PASSWORD_SCRYPT_R}$${PASSWORD_SCRYPT_P}$${'0'.repeat(32)}$${'a'.repeat(128)}`;

function scryptAsync(
  password: string,
  salt: string,
  keylen: number,
  options?: crypto.ScryptOptions
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cb = (err: Error | null, derivedKey: Buffer) => {
      if (err) reject(err);
      else resolve(derivedKey);
    };
    if (options) {
      crypto.scrypt(password, salt, keylen, options, cb);
    } else {
      crypto.scrypt(password, salt, keylen, cb);
    }
  });
}

function parseScryptHash(stored: string): {
  format: 'v2' | 'legacy';
  N?: number;
  r?: number;
  p?: number;
  salt: string;
  hashHex: string;
} | null {
  if (!stored || typeof stored !== 'string') return null;
  if (stored.startsWith(`${PASSWORD_SCRYPT_PREFIX}$`)) {
    const parts = stored.split('$');
    if (parts.length !== 6) return null;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = parts[4];
    const hashHex = parts[5];
    if (!Number.isInteger(N) || N < 16384 || N > 131072) return null;
    if (!Number.isInteger(r) || r < 4 || r > 32) return null;
    if (!Number.isInteger(p) || p < 1 || p > 8) return null;
    if (!salt || !/^[0-9a-f]+$/i.test(hashHex) || hashHex.length % 2 !== 0) return null;
    return { format: 'v2', N, r, p, salt, hashHex };
  }
  const parts = stored.split(':');
  if (parts.length !== 2) return null;
  const [salt, hashHex] = parts;
  if (!salt || !/^[0-9a-f]+$/i.test(hashHex) || hashHex.length % 2 !== 0) return null;
  return { format: 'legacy', salt, hashHex };
}

/**
 * Non-blocking password hashing using async Node crypto.scrypt with stored N,r,p parameters.
 */
export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, PASSWORD_SCRYPT_KEYLEN, {
    N: PASSWORD_SCRYPT_N,
    r: PASSWORD_SCRYPT_R,
    p: PASSWORD_SCRYPT_P,
    maxmem: PASSWORD_SCRYPT_MAXMEM,
  });
  return `${PASSWORD_SCRYPT_PREFIX}$${PASSWORD_SCRYPT_N}$${PASSWORD_SCRYPT_R}$${PASSWORD_SCRYPT_P}$${salt}$${derived.toString('hex')}`;
}

export async function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const parsed = parseScryptHash(stored);
  if (!parsed) return false;
  const expected = Buffer.from(parsed.hashHex, 'hex');
  const derived =
    parsed.format === 'v2'
      ? await scryptAsync(password, parsed.salt, expected.length, {
          N: parsed.N!,
          r: parsed.r!,
          p: parsed.p!,
          maxmem: PASSWORD_SCRYPT_MAXMEM,
        })
      : await scryptAsync(password, parsed.salt, expected.length);
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

/**
 * Performs a dummy scrypt derivation when an account email is not found so login timing
 * does not leak account existence.
 */
export async function verifyDummyPasswordAsync(password: string): Promise<void> {
  await verifyPasswordAsync(password.slice(0, 256), DUMMY_PASSWORD_HASH).catch(() => {});
}

export function passwordNeedsRehash(stored: string): boolean {
  const parsed = parseScryptHash(stored);
  if (!parsed || parsed.format !== 'v2') return true;
  return parsed.N !== PASSWORD_SCRYPT_N || parsed.r !== PASSWORD_SCRYPT_R || parsed.p !== PASSWORD_SCRYPT_P;
}

/**
 * Synchronous password hashing retained for startup seed / backward-compatible unit tests.
 * Uses the same v2 parameterized scrypt format.
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto
    .scryptSync(password, salt, PASSWORD_SCRYPT_KEYLEN, {
      N: PASSWORD_SCRYPT_N,
      r: PASSWORD_SCRYPT_R,
      p: PASSWORD_SCRYPT_P,
      maxmem: PASSWORD_SCRYPT_MAXMEM,
    })
    .toString('hex');
  return `${PASSWORD_SCRYPT_PREFIX}$${PASSWORD_SCRYPT_N}$${PASSWORD_SCRYPT_R}$${PASSWORD_SCRYPT_P}$${salt}$${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parsed = parseScryptHash(stored);
  if (!parsed) return false;
  const expected = Buffer.from(parsed.hashHex, 'hex');
  const derived =
    parsed.format === 'v2'
      ? crypto.scryptSync(password, parsed.salt, expected.length, {
          N: parsed.N!,
          r: parsed.r!,
          p: parsed.p!,
          maxmem: PASSWORD_SCRYPT_MAXMEM,
        })
      : crypto.scryptSync(password, parsed.salt, expected.length);
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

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
    return a === 0 || (a === 169 && b === 254) || a >= 224;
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
  if (!trimmed.startsWith('/') || trimmed.includes('://') || trimmed.includes('..') || trimmed.includes('\\')) {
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

    const reqHeaders: Record<string, string> = { ...ctx.headers };
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'host')) {
      reqHeaders.host = parsed.host;
    }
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
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, '$1[REDACTED_KEY]')
    .replace(/(Authorization\s*[:=]\s*Basic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1[REDACTED_KEY]')
    .replace(/((?:X-API-Key|X-Goog-API-Key)\s*[:=]\s*)[^\s,;'"<>]{6,}/gi, '$1[REDACTED_KEY]')
    .replace(/(postgres(?:ql)?:\/\/[^:@/\s]+:)([^@/\s]+)(@)/gi, '$1[REDACTED_KEY]$3')
    .replace(/(rediss?:\/\/[^:@/\s]*:)([^@/\s]+)(@)/gi, '$1[REDACTED_KEY]$3')
    .replace(/(carmen_session=)[^\s;,'"]+/gi, '$1[REDACTED_SESSION]')
    .replace(/(X-Carmen-Preview-Token\s*[:=]\s*)[A-Za-z0-9._-]+/gi, '$1[REDACTED_PREVIEW_TOKEN]')
    .replace(/(\/preview\/[^/\s?#]+\/t\/)[A-Za-z0-9._-]+/gi, '$1[REDACTED_PREVIEW_TOKEN]')
    .replace(/([?&]pt=)[A-Za-z0-9._-]+/gi, '$1[REDACTED_PREVIEW_TOKEN]')
    .replace(/(carmen_preview_[A-Za-z0-9_-]+=)[^\s;,'"]+/gi, '$1[REDACTED_PREVIEW_TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_PREVIEW_TOKEN]');
  return clean;
}

const ALLOWED_SANDBOX_BINARIES = new Set([
  'npm',
  'npx',
  'bun',
  'node',
  'ls',
  'pwd',
  'sqlite',
  'db:sync',
  'git',
  'tsc',
]);

const COMMAND_DENYLIST: RegExp[] = [
  /\brm\s+-[a-z]*r[a-z]*f?\s+\//i,
  /\bsudo\b/i,
  /\bsu\s+-/i,
  /\bchmod\s+777\b/i,
  /\bchown\b/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bshutdown\b|\breboot\b|\bhalt\b/i,
  /\b(xmrig|minerd|cpuminer|cgminer|ethminer)\b/i,
  /\b(curl|wget)\b.*\|\s*(sh|bash|zsh)\b/i,
  /\/etc\/|\/proc\/|\/sys\/|\/app\/|\/var\/run\/|docker\.sock|carmen\.db/i,
  /(?:^|[\s/'"])\.env(?!\.example\b)(?:\.[a-z0-9_-]+)?(?=$|[\s'"])/i,
  /\.\.\//,
  /[;`]|&&|\|\||\$\(/,
];

/**
 * Sandbox command validator (PRD 8.9): enforces binary allowlist, filters destructive commands,
 * shell injection operators, and attempts to escape project directory.
 */
export function validateSandboxCommand(cmd: string): { allowed: boolean; reason?: string } {
  const trimmed = cmd.trim();
  if (!trimmed) return { allowed: false, reason: 'Perintah kosong.' };
  if (trimmed.length > 500) return { allowed: false, reason: 'Perintah melebihi batas panjang.' };
  if (/[\r\n\0]/.test(trimmed)) {
    return { allowed: false, reason: 'Karakter kontrol atau baris baru tidak diizinkan pada perintah.' };
  }
  for (const pattern of COMMAND_DENYLIST) {
    if (pattern.test(trimmed)) {
      return {
        allowed: false,
        reason: 'Perintah diblokir oleh kebijakan keamanan sandbox CARMEN.',
      };
    }
  }
  const firstToken = trimmed.split(/\s+/)[0] || '';
  if (!ALLOWED_SANDBOX_BINARIES.has(firstToken)) {
    return {
      allowed: false,
      reason: `Perintah "${firstToken}" tidak termasuk dalam daftar binari sandbox yang diizinkan.`,
    };
  }
  return { allowed: true };
}

const BIDI_OVERRIDE_RE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;

function hasControlOrBidiChars(value: string): boolean {
  if (BIDI_OVERRIDE_RE.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function normalizeProjectPath(filePath: string): string | null {
  if (typeof filePath !== 'string' || hasControlOrBidiChars(filePath)) {
    return null;
  }
  const cleaned = filePath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned || cleaned.startsWith('~') || hasControlOrBidiChars(cleaned)) {
    return null;
  }
  const segments = cleaned.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) {
    return null;
  }
  return segments.join('/');
}

/**
 * Checks whether a path references host-sensitive secrets, container sockets, system virtual filesystems,
 * or core platform database files that tenants must never access.
 */
export function isSensitiveHostResourcePath(candidatePath: string): boolean {
  const raw = String(candidatePath || '').trim().replace(/\\/g, '/');
  if (!raw || raw.includes('\0')) return true;
  const lower = raw.toLowerCase();
  const base = path.posix.basename(lower);

  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example')) {
    return true;
  }
  if (
    lower.includes('docker.sock') ||
    lower.startsWith('/var/run') ||
    lower.includes('/var/run/') ||
    lower.startsWith('/proc/') ||
    lower === '/proc' ||
    lower.startsWith('/sys/') ||
    lower === '/sys' ||
    lower.startsWith('/etc/') ||
    lower === '/etc' ||
    lower.includes('/etc/shadow') ||
    lower.includes('/etc/passwd') ||
    lower.includes('carmen.db') ||
    ((lower.startsWith('/app/data') || lower.includes('/app/data/')) && !lower.includes('/app/data/sandboxes/'))
  ) {
    return true;
  }
  const rawConfiguredDb = (process.env.CARMEN_DB_PATH || '').trim();
  if (rawConfiguredDb) {
    const configuredDb = path.resolve(rawConfiguredDb).replace(/\\/g, '/').toLowerCase();
    const dbDir = path.posix.dirname(configuredDb);
    const sandboxPrefix = `${dbDir}/sandboxes/`;
    if (lower === configuredDb || (lower.startsWith(`${dbDir}/`) && !lower.startsWith(sandboxPrefix))) {
      return true;
    }
  }
  return false;
}

/**
 * Enforces strict multi-tenant workspace path isolation:
 * - Rejects null bytes, host sensitive paths (.env, docker.sock, /etc, /proc, /sys, carmen.db)
 * - Resolves symlinks along existing prefixes to prevent symlink escapes into host or cross-tenant dirs
 * - Ensures resolved target stays strictly inside `workspaceDir` (and never enters sibling tenant dirs)
 */
export function validateTenantWorkspacePath(
  workspaceDir: string,
  candidatePath: string,
  sandboxesRoot?: string
): { valid: boolean; resolvedPath?: string; reason?: string } {
  if (!candidatePath || typeof candidatePath !== 'string' || candidatePath.includes('\0')) {
    return { valid: false, reason: 'Path tidak valid.' };
  }
  if (isSensitiveHostResourcePath(candidatePath)) {
    return {
      valid: false,
      reason: 'Akses ke file sensitif host (.env, docker.sock, /etc, /proc, /sys, carmen.db) ditolak.',
    };
  }

  let realWorkspace: string;
  try {
    realWorkspace = fs.realpathSync(workspaceDir);
  } catch {
    realWorkspace = path.resolve(workspaceDir);
  }

  const rawTrimmed = candidatePath.trim();
  const normalizedTarget = path.isAbsolute(rawTrimmed)
    ? path.resolve(rawTrimmed)
    : path.resolve(realWorkspace, rawTrimmed);

  if (normalizedTarget !== realWorkspace && !normalizedTarget.startsWith(realWorkspace + path.sep)) {
    return {
      valid: false,
      reason: 'Path keluar dari direktori workspace tenant dan ditolak.',
    };
  }

  if (sandboxesRoot) {
    let realSandboxesRoot: string;
    try {
      realSandboxesRoot = fs.realpathSync(sandboxesRoot);
    } catch {
      realSandboxesRoot = path.resolve(sandboxesRoot);
    }
    const workspaceInRoot =
      realWorkspace === realSandboxesRoot || realWorkspace.startsWith(realSandboxesRoot + path.sep);
    if (
      workspaceInRoot &&
      normalizedTarget !== realWorkspace &&
      !normalizedTarget.startsWith(realWorkspace + path.sep)
    ) {
      return {
        valid: false,
        reason: 'Akses lintas direktori workspace tenant lain ditolak.',
      };
    }
  }

  // Walk existing path segments from workspaceDir downward to block symlinks pointing outside workspaceDir
  const rel = path.relative(realWorkspace, normalizedTarget);
  if (rel && (rel.startsWith('..') || path.isAbsolute(rel))) {
    return { valid: false, reason: 'Path traversal lintas direktori ditolak.' };
  }

  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let probe = realWorkspace;
  for (const part of parts) {
    probe = path.join(probe, part);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(probe);
    } catch {
      // Segment does not yet exist on disk; lexical containment above guarantees it stays inside workspace
      break;
    }
    if (lstat.isSymbolicLink()) {
      let realLink: string;
      try {
        realLink = fs.realpathSync(probe);
      } catch {
        // Dangling or cyclic symlink: fail closed so subsequent writes cannot create files outside workspace
        return {
          valid: false,
          reason: 'Symlink tidak valid atau dangling di dalam workspace tenant diblokir.',
        };
      }
      if (
        (realLink !== realWorkspace && !realLink.startsWith(realWorkspace + path.sep)) ||
        isSensitiveHostResourcePath(realLink)
      ) {
        return {
          valid: false,
          reason: 'Symlink mengarah ke luar workspace tenant dan diblokir.',
        };
      }
      probe = realLink;
    }
  }

  return { valid: true, resolvedPath: normalizedTarget };
}

export function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Full 256-bit SHA-256 digest (64 hex chars) for session token storage.
 */
export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Legacy 64-bit truncated session token hash (16 hex chars) kept strictly for
 * backwards-compatible read/logout transition of pre-existing sessions.
 */
export function legacySessionTokenHash(token: string): string {
  return sha256(token);
}

/**
 * Validates project schema.sql before execution on the per-project SQLite database.
 * Blocks dangerous SQLite directives (ATTACH, DETACH, LOAD_EXTENSION, PRAGMA) that could
 * escape the project DB and read/corrupt host databases.
 */
export function validateSqlSchemaSafe(sql: string): { safe: boolean; reason?: string } {
  const lex = tokenizeSqlForValidation(sql);
  if (!lex.ok) {
    return { safe: false, reason: lex.error };
  }
  const { tokens } = lex;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type === 'word') {
      if (tok.upper === 'ATTACH' || tok.upper === 'DETACH') {
        return { safe: false, reason: 'Perintah SQL ATTACH/DETACH diblokir demi isolasi database proyek.' };
      }
      if (tok.upper === 'PRAGMA') {
        return { safe: false, reason: 'Perintah PRAGMA tidak diizinkan pada schema.sql proyek.' };
      }
      if (tok.upper === 'VACUUM') {
        return { safe: false, reason: 'Perintah VACUUM tidak diizinkan dalam schema.sql proyek (perlindungan keamanan).' };
      }
    }
    if (
      (tok.type === 'word' || tok.type === 'quoted_ident') &&
      tok.lower === 'load_extension' &&
      tokens[i + 1]?.type === 'symbol' &&
      tokens[i + 1]?.value === '('
    ) {
      return { safe: false, reason: 'Fungsi SQL load_extension diblokir oleh kebijakan keamanan.' };
    }
  }
  return { safe: true };
}

/**
 * Sanitizes filenames used in Content-Disposition headers to prevent header injection.
 */
export function sanitizeDownloadFilename(name: string, fallback = 'download.zip'): string {
  const cleaned = name.replace(/["\\\r\n\0/]/g, '_').replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned.length > 0 && cleaned.length <= 120 ? cleaned : fallback;
}

// Ephemeral fallback signing key for short-lived preview tokens when PREVIEW_TOKEN_SECRET / SESSION_SECRET is unset
const EPHEMERAL_PREVIEW_SECRET = crypto.randomBytes(32).toString('hex');

function getPreviewSigningKey(): Buffer {
  const base =
    process.env.PREVIEW_TOKEN_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim() ||
    EPHEMERAL_PREVIEW_SECRET;
  return crypto.createHash('sha256').update(`carmen-preview-v1:${base}`, 'utf8').digest();
}

/**
 * Mints a short-lived HMAC-SHA256 preview access token scoped strictly to (projectId, userId, exp).
 * Used to authorize sandboxed opaque-origin iframe preview loads and ./api/:table calls
 * without requiring allow-same-origin or exposing main app cookies.
 */
export function createPreviewToken(projectId: string, userId: string, ttlSeconds = 3600): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ pid: projectId, uid: userId, exp }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getPreviewSigningKey()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyPreviewToken(
  token: string | undefined | null,
  expectedProjectId: string
): { valid: boolean; userId?: string; projectId?: string } {
  if (!token || typeof token !== 'string') return { valid: false };
  const parts = token.trim().split('.');
  if (parts.length !== 2) return { valid: false };
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return { valid: false };

  const expectedSig = crypto.createHmac('sha256', getPreviewSigningKey()).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sigB64, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false };
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      pid?: string;
      uid?: string;
      exp?: number;
    };
    if (!decoded.pid || !decoded.uid || typeof decoded.exp !== 'number') return { valid: false };
    if (decoded.pid !== expectedProjectId) return { valid: false };
    if (decoded.exp < Math.floor(Date.now() / 1000)) return { valid: false };
    return { valid: true, userId: decoded.uid, projectId: decoded.pid };
  } catch {
    return { valid: false };
  }
}

const RAW_PREVIEW_DANGEROUS_PERCENT_RE = /%(?:2e|2f|5c|00|25|0d|0a)/i;
const RAW_PREVIEW_INVALID_PERCENT_RE = /%(?![0-9a-fA-F]{2})/;

/**
 * Backend defense-in-depth validator inspecting raw `req.originalUrl` BEFORE Express route matching.
 * Rejects literal `..`, repeated slashes `//`, backslashes `\`, NUL/control characters,
 * malformed percent-encoding, and encoded traversal (`%2e`, `%2f`, `%5c`, `%00`, `%25`, `%0d`, `%0a`)
 * on any request targeting `/preview/` (or attempting to escape `/preview/`).
 */
export function validateRawPreviewRequestUrl(rawOriginalUrl: string): { ok: true } | { ok: false; reason: string } {
  const raw = String(rawOriginalUrl || '');
  const qIdx = raw.indexOf('?');
  const rawPath = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const lowerPath = rawPath.toLowerCase();

  let probeDecoded = lowerPath;
  try {
    probeDecoded = decodeURIComponent(rawPath).toLowerCase();
  } catch {
    if (lowerPath.includes('preview') || /%70|%50/i.test(rawPath)) {
      probeDecoded = '/preview/';
    }
  }

  // Only inspect requests that touch the /preview namespace (including percent-encoded forms like /%70review/)
  if (
    !lowerPath.startsWith('/preview/') &&
    lowerPath !== '/preview' &&
    !lowerPath.includes('/preview/') &&
    !probeDecoded.startsWith('/preview/') &&
    probeDecoded !== '/preview' &&
    !probeDecoded.includes('/preview/')
  ) {
    return { ok: true };
  }

  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code < 32 || code === 127 || code === 92 /* '\\' */) {
      return { ok: false, reason: 'control_or_backslash' };
    }
  }
  if (rawPath.includes('//') || rawPath.includes('..') || rawPath.includes('#')) {
    return { ok: false, reason: 'literal_traversal_or_double_slash' };
  }
  if (RAW_PREVIEW_INVALID_PERCENT_RE.test(rawPath)) {
    return { ok: false, reason: 'invalid_percent_encoding' };
  }
  if (RAW_PREVIEW_DANGEROUS_PERCENT_RE.test(rawPath)) {
    return { ok: false, reason: 'encoded_traversal' };
  }

  let decoded = rawPath;
  for (let pass = 0; pass < 3; pass++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return { ok: false, reason: 'decode_failed' };
    }
    if (next === decoded) break;
    if (RAW_PREVIEW_DANGEROUS_PERCENT_RE.test(next) || RAW_PREVIEW_INVALID_PERCENT_RE.test(next)) {
      return { ok: false, reason: 'multi_encoded_traversal' };
    }
    decoded = next;
  }

  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code < 32 || code === 127 || code === 92) {
      return { ok: false, reason: 'decoded_control_char' };
    }
  }
  if (decoded.includes('..') || decoded.includes('\\') || decoded.includes('//')) {
    return { ok: false, reason: 'decoded_traversal' };
  }
  const segments = decoded.split('/');
  if (segments.some((s) => s === '.' || s === '..')) {
    return { ok: false, reason: 'dot_segment' };
  }
  if (!decoded.toLowerCase().startsWith('/preview/') && decoded.toLowerCase() !== '/preview') {
    return { ok: false, reason: 'preview_prefix_escape' };
  }
  return { ok: true };
}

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


