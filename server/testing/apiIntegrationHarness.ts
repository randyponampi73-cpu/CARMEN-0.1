import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setupPostgresTestEnv } from './postgresTestEnv';

export function extractSessionCookieToken(headers: Headers): string {
  const raw = headers.get('set-cookie') || '';
  const m = raw.match(/(?:^|,\s*)carmen_session=([^;,\s]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

export async function createApiIntegrationHarness(dbLabel: string) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `carmen-${dbLabel}-test-`));
  const pgEnv = await setupPostgresTestEnv(dbLabel);
  process.env.CARMEN_DATA_DIR = tempDir;
  process.env.CARMEN_DISABLE_AUTO_START = '1';
  process.env.CARMEN_MASTER_KEY = 'integration-test-master-key-secret-value-1234';
  delete process.env.SMTP_HOST;

  const { app, resetRateLimitsForTest } = await import('../../server');
  const { asyncDb, closeDatabaseAsync, initDatabaseAsync } = await import('../db');
  const { projectRuntime } = await import('../runtime/sandbox');
  const { hashSessionToken } = await import('../security');
  const { hydrateVersionSnapshotAsync } = await import('../agent/orchestrator');

  let server: http.Server | null = null;
  let baseUrl = '';

  async function start(): Promise<string> {
    await initDatabaseAsync();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server?.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
    return baseUrl;
  }

  async function stop(): Promise<void> {
    projectRuntime.stopAllProcesses();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    await closeDatabaseAsync().catch(() => {});
    await pgEnv.drop().catch(() => {});
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  async function apiJson(
    urlPath: string,
    options: {
      method?: string;
      token?: string;
      previewToken?: string;
      cookie?: string;
      origin?: string;
      body?: unknown;
    } = {}
  ) {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
    if (options.previewToken) headers['X-Carmen-Preview-Token'] = options.previewToken;
    if (options.cookie) headers['Cookie'] = options.cookie;
    if (options.origin) headers['Origin'] = options.origin;

    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      redirect: 'manual',
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // raw text
    }
    return {
      status: res.status,
      headers: res.headers,
      text,
      json,
      cookieToken: extractSessionCookieToken(res.headers),
    };
  }

  return {
    app,
    asyncDb,
    projectRuntime,
    resetRateLimitsForTest,
    hashSessionToken,
    hydrateVersionSnapshotAsync,
    tempDir,
    start,
    stop,
    getBaseUrl: () => baseUrl,
    apiJson,
  };
}
