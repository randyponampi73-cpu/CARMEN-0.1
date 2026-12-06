import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import { isPrivateOrReservedIp } from '../security';

export const DEFAULT_ALLOWED_NPM_REGISTRY_HOSTS = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
] as const;

export function getAllowedNpmRegistryHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const hosts = new Set<string>(DEFAULT_ALLOWED_NPM_REGISTRY_HOSTS);
  const extra = (env.CARMEN_NPM_REGISTRY_ALLOWLIST || '').trim();
  if (extra) {
    for (const item of extra.split(',')) {
      const cleaned = item.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0]?.split(':')[0] || '';
      if (cleaned && /^[a-z0-9.-]+$/.test(cleaned) && !cleaned.endsWith('.local') && cleaned !== 'localhost') {
        hosts.add(cleaned);
      }
    }
  }
  return hosts;
}

export async function validateAndPinEgressTarget(
  rawHost: string,
  port: number,
  allowedHosts: Set<string>,
  lookupFn: (host: string) => Promise<Array<{ address: string; family: number }>> = (h) =>
    dns.lookup(h, { all: true, verbatim: true })
): Promise<{ ok: true; ip: string; family: number } | { ok: false; reason: string }> {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    return { ok: false, reason: 'Empty target host.' };
  }
  if (port !== 443) {
    return { ok: false, reason: `Port ${port} is not allowed for package registry egress (HTTPS 443 only).` };
  }
  if (net.isIP(host) !== 0) {
    return { ok: false, reason: `Direct IP target "${host}" is blocked for package registry egress.` };
  }
  if (!allowedHosts.has(host)) {
    return { ok: false, reason: `Host "${host}" is not in the package registry egress allowlist.` };
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await lookupFn(host);
  } catch (err) {
    return { ok: false, reason: `DNS resolution failed for "${host}": ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!resolved || resolved.length === 0) {
    return { ok: false, reason: `DNS returned no addresses for "${host}".` };
  }
  for (const entry of resolved) {
    if (isPrivateOrReservedIp(entry.address)) {
      return {
        ok: false,
        reason: `Host "${host}" resolved to private/loopback/link-local/metadata IP (${entry.address}) and was blocked.`,
      };
    }
  }
  const preferred = resolved.find((entry) => entry.family === 4) ?? resolved[0];
  return { ok: true, ip: preferred.address, family: preferred.family };
}

export interface RegistryEgressProxyHandle {
  url: string;
  bindHost: string;
  port: number;
  close: () => Promise<void>;
}

/**
 * Resolves a container-reachable bind host (preferring a local docker0/podman0 bridge IPv4
 * when present, otherwise `0.0.0.0` paired with a mandatory per-run Proxy-Authorization secret).
 */
export function resolveContainerEgressBindHost(driver?: 'docker' | 'podman'): string {
  const interfaces = os.networkInterfaces();
  const candidates =
    driver === 'podman' ? ['podman0', 'cni-podman0', 'docker0'] : ['docker0', 'podman0', 'cni-podman0'];
  for (const name of candidates) {
    const entries = interfaces[name];
    const ipv4 = entries?.find((e) => e.family === 'IPv4' && !e.internal);
    if (ipv4?.address) return ipv4.address;
  }
  return '0.0.0.0';
}

/**
 * Ephemeral HTTP CONNECT proxy used during sandboxed `npm install`.
 * Binds to `127.0.0.1:0` by default (host/namespace sandboxes) or a container-bridge host
 * with a per-run random `Proxy-Authorization` secret for Docker/Podman bridge sandboxes.
 * Enforces strict hostname allowlist (npm registry only), HTTPS port 443 only, and DNS-pinned
 * non-private IP checks blocking loopback, RFC1918, link-local, CGNAT, and cloud metadata IPs.
 */
export async function startRegistryEgressProxy(options?: {
  allowedHosts?: Set<string>;
  lookupFn?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  bindHost?: string;
  advertisedHost?: string;
  requireProxyAuth?: boolean;
}): Promise<RegistryEgressProxyHandle> {
  const allowedHosts = options?.allowedHosts ?? getAllowedNpmRegistryHosts();
  const lookupFn = options?.lookupFn;
  const bindHost = (options?.bindHost || '127.0.0.1').trim() || '127.0.0.1';
  const advertisedHost = (options?.advertisedHost || (bindHost === '0.0.0.0' ? 'host.docker.internal' : bindHost)).trim();
  const requireAuth = options?.requireProxyAuth ?? bindHost !== '127.0.0.1';
  const authPassword = requireAuth ? crypto.randomBytes(24).toString('hex') : null;
  const expectedAuthHeader = authPassword
    ? `Basic ${Buffer.from(`carmen:${authPassword}`, 'utf8').toString('base64')}`
    : null;
  const openSockets = new Set<Duplex>();

  const server = http.createServer((_req, res) => {
    // Plain HTTP proxying is denied; npm registry uses HTTPS CONNECT tunneling.
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden: only HTTPS CONNECT to allowlisted npm registry hosts is permitted.\n');
  });

  server.on('connect', (req, clientSocket, head) => {
    openSockets.add(clientSocket);
    clientSocket.once('close', () => openSockets.delete(clientSocket));
    clientSocket.on('error', () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
    });

    if (expectedAuthHeader) {
      const provided = String(req.headers['proxy-authorization'] || '').trim();
      const expectedBuf = Buffer.from(expectedAuthHeader, 'utf8');
      const providedBuf = Buffer.from(provided, 'utf8');
      const authOk =
        providedBuf.length === expectedBuf.length &&
        crypto.timingSafeEqual(providedBuf, expectedBuf);
      if (!authOk) {
        try {
          clientSocket.write(
            'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="carmen-egress"\r\nConnection: close\r\n\r\n'
          );
        } catch {
          // ignore
        }
        clientSocket.destroy();
        return;
      }
    }

    const authority = String(req.url || '').trim();
    const lastColon = authority.lastIndexOf(':');
    const host = lastColon > 0 ? authority.slice(0, lastColon) : authority;
    const port = lastColon > 0 ? Number(authority.slice(lastColon + 1)) : 443;

    void (async () => {
      const check = await validateAndPinEgressTarget(host, port, allowedHosts, lookupFn);
      if (clientSocket.destroyed) {
        return;
      }
      if (!check.ok) {
        try {
          clientSocket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${check.reason}\n`);
        } catch {
          // ignore broken pipe
        }
        clientSocket.destroy();
        return;
      }

      const upstream = net.connect({ host: check.ip, port, family: check.family });
      upstream.setTimeout(30_000, () => upstream.destroy());
      openSockets.add(upstream);
      upstream.once('close', () => {
        openSockets.delete(upstream);
        if (!clientSocket.destroyed) clientSocket.destroy();
      });

      let tunnelEstablished = false;
      upstream.once('connect', () => {
        if (clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        try {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          tunnelEstablished = true;
          if (head && head.length > 0) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        } catch {
          upstream.destroy();
          clientSocket.destroy();
        }
      });

      upstream.once('error', () => {
        if (!tunnelEstablished) {
          try {
            if (!clientSocket.destroyed) {
              clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
            }
          } catch {
            // ignore
          }
        }
        clientSocket.destroy();
      });

      clientSocket.once('error', () => {
        upstream.destroy();
      });
      clientSocket.once('close', () => {
        if (!upstream.destroyed) upstream.destroy();
      });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, bindHost, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const authPrefix = authPassword ? `carmen:${authPassword}@` : '';

  return {
    bindHost,
    port,
    url: `http://${authPrefix}${advertisedHost}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of openSockets) {
          try {
            s.destroy();
          } catch {
            // ignore
          }
        }
        openSockets.clear();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
