import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { setupPostgresTestEnv, type PostgresTestEnv } from '../server/testing/postgresTestEnv';

function resolveChromiumExecutable(): string {
  const candidates = [
    process.env.CHROMIUM_PATH,
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
    '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p && p.trim()));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return chromium.executablePath();
}

const CHROMIUM_EXECUTABLE = resolveChromiumExecutable();

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Failed to allocate ephemeral port')));
      }
    });
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`CARMEN server failed healthcheck within ${timeoutMs}ms: ${String(lastErr)}`);
}

async function openTrackedPage(
  browser: Browser,
  options: { initScript?: string; ignore401?: boolean } = {}
): Promise<{ context: BrowserContext; page: Page; pageErrors: string[]; fatalConsoleErrors: string[] }> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'dark',
  });
  if (options.initScript) {
    await context.addInitScript(options.initScript);
  }
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const fatalConsoleErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (options.ignore401 && text.includes('401')) return;
      fatalConsoleErrors.push(text);
    }
  });
  return { context, page, pageErrors, fatalConsoleErrors };
}

async function registerAndSkipOnboarding(page: Page, baseUrl: string, email: string, name: string): Promise<void> {
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.locator('[role="tab"]', { hasText: /Daftar|Register/i }).click();
  await page.fill('#auth-name', name);
  await page.fill('#auth-email', email);
  await page.fill('#auth-password', 'SecretPass123!');
  await page.click('button[type="submit"]');
  await page.getByRole('button', { name: /Lewati dulu|Skip for now/i }).click();
  await page.locator('h1').waitFor({ state: 'visible', timeout: 8000 });
}

describe('Playwright + Chromium Real Browser E2E Verification (F-21)', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-e2e-'));
  let pgEnv: PostgresTestEnv | null = null;
  let serverProc: ChildProcess | null = null;
  let browser: Browser | null = null;
  let baseUrl = '';

  before(async () => {
    assert.ok(
      fs.existsSync(CHROMIUM_EXECUTABLE),
      `Headless Chromium binary not found at ${CHROMIUM_EXECUTABLE}`
    );

    pgEnv = await setupPostgresTestEnv('e2e_playwright');

    const distIndex = path.resolve(process.cwd(), 'dist/index.html');
    if (!fs.existsSync(distIndex)) {
      execFileSync('npm', ['run', 'build'], { cwd: process.cwd(), stdio: 'pipe' });
    }

    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');

    serverProc = spawn(tsxBin, ['server.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        CARMEN_DB_DRIVER: 'postgres',
        DATABASE_URL: pgEnv.databaseUrl,
        PGSSLMODE: 'disable',
        PGSSL_ALLOW_INSECURE_IN_PROD: '1',
        CARMEN_DATA_DIR: tempDir,
        CARMEN_SANDBOX_ROOT: path.join(tempDir, 'sandboxes'),
        CARMEN_MASTER_KEY: 'carmen-e2e-master-key-32-bytes-min!!',
        CARMEN_ENABLE_DEMO: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Drain child stdout/stderr pipes continuously so the 64 KB OS pipe buffer never deadlocks
    const recentLogs: string[] = [];
    const recordLog = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      recentLogs.push(text);
      if (recentLogs.length > 80) recentLogs.shift();
    };
    serverProc.stdout?.on('data', recordLog);
    serverProc.stderr?.on('data', recordLog);

    try {
      await waitForHealth(baseUrl);
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}\nRecent server logs:\n${recentLogs.join('')}`, {
        cause: err,
      });
    }

    browser = await chromium.launch({
      executablePath: CHROMIUM_EXECUTABLE,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
  });

  after(async () => {
    await browser?.close().catch(() => {});
    if (serverProc && serverProc.exitCode === null && serverProc.signalCode === null) {
      serverProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 400));
      if (serverProc.exitCode === null && serverProc.signalCode === null) {
        serverProc.kill('SIGKILL');
      }
    }
    if (pgEnv) {
      await pgEnv.drop().catch(() => {});
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('Scenario 1: Auth fail-closed UI, design tokens, negative login handling, registration, and session reload persistence', async () => {
    assert.ok(browser);
    const { context, page, pageErrors, fatalConsoleErrors } = await openTrackedPage(browser, { ignore401: true });
    try {
      await page.goto(baseUrl, { waitUntil: 'networkidle' });

      // Obsidian + Crimson theme tokens & F-07 Magic Link tab hidden when emailEnabled === false
      const themeTokens = await page.evaluate(() => {
        const cs = getComputedStyle(document.documentElement);
        return {
          bg: cs.getPropertyValue('--bg').trim().toLowerCase(),
          accent: cs.getPropertyValue('--accent').trim().toLowerCase(),
          hasDarkClass: document.documentElement.classList.contains('dark'),
        };
      });
      assert.equal(themeTokens.hasDarkClass, true);
      assert.equal(themeTokens.bg, '#0e0f11');
      assert.equal(themeTokens.accent, '#c8324b');

      const tabTexts = await page.locator('[role="tab"]').allInnerTexts();
      assert.equal(tabTexts.some((t) => /magic/i.test(t)), false, 'Magic Link tab must be hidden when emailEnabled=false');

      // Negative login error handling
      await page.fill('#auth-email', 'nonexistent-e2e@example.com');
      await page.fill('#auth-password', 'wrongpass123');
      await page.click('button[type="submit"]');
      await page.locator('[role="alert"]').waitFor({ state: 'visible', timeout: 8000 });

      // Register new account & skip provider onboarding
      await page.locator('[role="tab"]', { hasText: /Daftar|Register/i }).click();
      await page.fill('#auth-name', 'E2E Auth Tester');
      await page.fill('#auth-email', 'e2e-auth@example.com');
      await page.fill('#auth-password', 'SecretPass123!');
      await page.click('button[type="submit"]');
      await page.getByRole('button', { name: /Lewati dulu|Skip for now/i }).click();
      await page.locator('h1').waitFor({ state: 'visible', timeout: 8000 });

      // Reload & verify session persists across browser reload
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('nav').waitFor({ state: 'visible', timeout: 8000 });

      assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
      assert.deepEqual(fatalConsoleErrors, [], `Unexpected console.error(s): ${fatalConsoleErrors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  it('Scenario 2: Encrypted local-only API key vault (WebCrypto AES-256-GCM + IndexedDB), zero plaintext localStorage, reload decryption, and deletion', async () => {
    assert.ok(browser);
    const { context, page, pageErrors, fatalConsoleErrors } = await openTrackedPage(browser);
    try {
      await registerAndSkipOnboarding(page, baseUrl, 'e2e-vault@example.com', 'E2E Vault Tester');

      await page.locator('nav button', { hasText: /Pengaturan|Settings/i }).first().click();
      await page.getByRole('button', { name: /Tambah Custom Provider|Add Custom Provider/i }).first().click();
      await page.fill('#prov-label', 'E2E Device Provider');
      await page.fill('#prov-baseurl', 'https://api.example.com/v1');
      await page.fill('#prov-models', 'e2e-custom-chat');
      await page.fill('#prov-apikey', 'sk-e2e-device-secret-9999');
      await page.getByLabel(/Simpan hanya di perangkat ini|Store on this device only/i).check();

      // Verify real WebCrypto/IndexedDB notice is displayed (not legacy localStorage copy)
      const noticeText = await page.locator('[data-testid="local-only-vault-notice"]').innerText();
      assert.match(noticeText, /WebCrypto|IndexedDB|AES-256-GCM/i);

      await page.locator('form button[type="submit"]').click();
      await page.locator('text=E2E Device Provider').first().waitFor({ state: 'visible', timeout: 8000 });
      await page.locator('text=/Hanya di perangkat|Device only/i').first().waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('text=••••9999').first().waitFor({ state: 'visible', timeout: 5000 });

      // 1) Zero plaintext in localStorage
      const legacyLocalStorageRaw = await page.evaluate(() => localStorage.getItem('carmen_local_only_keys_v1'));
      assert.equal(legacyLocalStorageRaw, null, 'Local-only key must NEVER be stored in plaintext localStorage');

      // 2) Inspect real IndexedDB vault: non-extractable CryptoKey + per-user scoped encrypted ciphertext without plaintext secret
      const idbInspection = await page.evaluate(async () => {
        return await new Promise<{
          keyExists: boolean;
          keyExtractable: boolean | null;
          scopedKeyFound: boolean;
          unscopedLegacyKeyExists: boolean;
          payloadVersion: number | null;
          ivLen: number;
          ctLen: number;
          containsPlaintextSecret: boolean;
        }>((resolve, reject) => {
          const req = indexedDB.open('carmen_local_key_vault_v1', 1);
          req.onerror = () => reject(req.error || new Error('open failed'));
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction(['crypto_keys', 'encrypted_payloads'], 'readonly');
            const keyReq = tx.objectStore('crypto_keys').get('device_aes_gcm_key');
            const allKeysReq = tx.objectStore('encrypted_payloads').getAllKeys();
            const allValuesReq = tx.objectStore('encrypted_payloads').getAll();
            tx.oncomplete = () => {
              const keyObj = keyReq.result as CryptoKey | undefined;
              const keys = (allKeysReq.result as string[]) || [];
              const values = (allValuesReq.result as Array<{ v?: number; ivB64?: string; ctB64?: string }>) || [];
              const scopedIdx = keys.findIndex((k) => typeof k === 'string' && k.startsWith('local_only_provider_keys:'));
              const payload = scopedIdx >= 0 ? values[scopedIdx] : undefined;
              const serialized = JSON.stringify(values);
              db.close();
              resolve({
                keyExists: Boolean(keyObj),
                keyExtractable: keyObj ? Boolean(keyObj.extractable) : null,
                scopedKeyFound: scopedIdx >= 0,
                unscopedLegacyKeyExists: keys.includes('local_only_provider_keys'),
                payloadVersion: typeof payload?.v === 'number' ? payload.v : null,
                ivLen: payload?.ivB64?.length ?? 0,
                ctLen: payload?.ctB64?.length ?? 0,
                containsPlaintextSecret: serialized.includes('sk-e2e-device-secret-9999'),
              });
            };
            tx.onerror = () => {
              db.close();
              reject(tx.error || new Error('tx failed'));
            };
          };
        });
      });

      assert.equal(idbInspection.keyExists, true, 'Non-extractable CryptoKey must be stored in IndexedDB');
      assert.equal(idbInspection.keyExtractable, false, 'Vault CryptoKey MUST be non-extractable');
      assert.equal(idbInspection.scopedKeyFound, true, 'Encrypted payload must be stored under a user-scoped vault key');
      assert.equal(idbInspection.unscopedLegacyKeyExists, false, 'Legacy unscoped global vault key must NOT be written');
      assert.equal(idbInspection.payloadVersion, 1);
      assert.ok(idbInspection.ivLen >= 16);
      assert.ok(idbInspection.ctLen > 20);
      assert.equal(idbInspection.containsPlaintextSecret, false, 'Ciphertext must never contain plaintext API key');

      // 3) Zero rows written to server DB
      const serverDbKeys = await page.evaluate(async () => {
        const r = await fetch('/api/providers/keys', { credentials: 'include' });
        return r.json();
      });
      assert.equal((serverDbKeys.keys as unknown[]).length, 0, 'Local-only key must NOT be written to server DB');

      // 4) Reload & confirm encrypted key is decrypted back into UI
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('nav button', { hasText: /Pengaturan|Settings/i }).first().click();
      await page.locator('text=E2E Device Provider').first().waitFor({ state: 'visible', timeout: 8000 });
      await page.locator('text=••••9999').first().waitFor({ state: 'visible', timeout: 5000 });

      // 5) Delete local-only key & confirm deletion persists across reload
      await page.getByRole('button', { name: /(Hapus|Delete) E2E Device Provider/i }).click();
      await page.getByRole('button', { name: /^(Hapus key|Delete key)$/i }).click();
      await page.getByText('E2E Device Provider', { exact: true }).waitFor({ state: 'hidden', timeout: 8000 });

      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('nav button', { hasText: /Pengaturan|Settings/i }).first().click();
      assert.equal(await page.getByText('E2E Device Provider', { exact: true }).count(), 0);

      assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
      assert.deepEqual(fatalConsoleErrors, [], `Unexpected console.error(s): ${fatalConsoleErrors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  it('Scenario 3: Unsupported browser without IndexedDB/WebCrypto falls back to ephemeral memory with clear warning and zero plaintext localStorage', async () => {
    assert.ok(browser);
    const disableVaultScript = `
      Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true, writable: true });
    `;
    const { context, page, pageErrors, fatalConsoleErrors } = await openTrackedPage(browser, {
      initScript: disableVaultScript,
    });
    try {
      await registerAndSkipOnboarding(page, baseUrl, 'e2e-unsupported@example.com', 'E2E Unsupported Tester');

      await page.locator('nav button', { hasText: /Pengaturan|Settings/i }).first().click();
      await page.getByRole('button', { name: /Tambah Custom Provider|Add Custom Provider/i }).first().click();
      await page.fill('#prov-label', 'Ephemeral Provider');
      await page.fill('#prov-baseurl', 'https://api.example.com/v1');
      await page.fill('#prov-models', 'ephemeral-chat');
      await page.fill('#prov-apikey', 'sk-ephemeral-only-8888');
      await page.getByLabel(/Simpan hanya di perangkat ini|Store on this device only/i).check();

      // Modal notice must explain browser lacks IndexedDB/WebCrypto and will use ephemeral tab memory
      const unsupportedNotice = await page.locator('[data-testid="local-only-vault-notice"]').innerText();
      assert.match(unsupportedNotice, /tidak mendukung|does not support/i);

      await page.locator('form button[type="submit"]').click();
      await page.locator('text=Ephemeral Provider').first().waitFor({ state: 'visible', timeout: 8000 });
      await page.locator('[data-testid="settings-vault-notice"]').waitFor({ state: 'visible', timeout: 5000 });

      // Must never fall back to plaintext localStorage
      const lsRaw = await page.evaluate(() => localStorage.getItem('carmen_local_only_keys_v1'));
      assert.equal(lsRaw, null, 'Unsupported browser must never persist plaintext API key in localStorage');

      // Reload clears ephemeral-only key cleanly
      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('nav button', { hasText: /Pengaturan|Settings/i }).first().click();
      assert.equal(await page.locator('text=Ephemeral Provider').count(), 0);

      assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
      assert.deepEqual(fatalConsoleErrors, [], `Unexpected console.error(s): ${fatalConsoleErrors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  it('Scenario 4: IndexedDB persistence failure surfaces error alert, keeps modal open, and prevents phantom saved key', async () => {
    assert.ok(browser);
    const injectWriteFailureScript = `
      const origPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this && this.name === 'encrypted_payloads') {
          throw new DOMException('Simulated QuotaExceededError', 'QuotaExceededError');
        }
        return origPut.apply(this, args);
      };
    `;
    const { context, page, pageErrors, fatalConsoleErrors } = await openTrackedPage(browser, {
      initScript: injectWriteFailureScript,
    });
    try {
      await registerAndSkipOnboarding(page, baseUrl, 'e2e-persist-fail@example.com', 'E2E Persist Fail');

      await page.locator('nav button', { hasText: /Pengaturan|Settings/i }).first().click();
      await page.getByRole('button', { name: /Tambah Custom Provider|Add Custom Provider/i }).first().click();
      await page.fill('#prov-label', 'Doomed Provider');
      await page.fill('#prov-baseurl', 'https://api.example.com/v1');
      await page.fill('#prov-models', 'doomed-chat');
      await page.fill('#prov-apikey', 'sk-doomed-7777');
      await page.getByLabel(/Simpan hanya di perangkat ini|Store on this device only/i).check();
      await page.locator('form button[type="submit"]').click();

      // Persistence failure MUST show visible error alert inside modal and keep form open
      const formAlert = page.locator('form [role="alert"]').first();
      await formAlert.waitFor({ state: 'visible', timeout: 8000 });
      const alertText = await formAlert.innerText();
      assert.match(alertText, /IndexedDB|QuotaExceededError|Gagal menyimpan/i);
      assert.equal(await page.locator('#prov-label').isVisible(), true, 'Modal must stay open when persistence fails');

      // Close modal and verify no phantom key was added to provider list
      await page.getByRole('button', { name: /Batal|Cancel/i }).first().click();
      assert.equal(await page.locator('text=Doomed Provider').count(), 0, 'Failed write must not leave phantom key in UI');

      assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
      assert.deepEqual(fatalConsoleErrors, [], `Unexpected console.error(s): ${fatalConsoleErrors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  it('Scenario 5: Workspace Monaco code edit, Save, Live Preview iframe DOM verification, Self-Hosted deploy, and Desktop/Mobile layout', async () => {
    assert.ok(browser);
    const { context, page, pageErrors, fatalConsoleErrors } = await openTrackedPage(browser);
    try {
      await registerAndSkipOnboarding(page, baseUrl, 'e2e-workspace@example.com', 'E2E Workspace Tester');

      await page.getByRole('button', { name: /Buat Proyek Pertama|Create First Project/i }).first().click();
      await page.locator('[role="tab"]', { hasText: /Kode|Code/i }).first().waitFor({ state: 'visible', timeout: 10_000 });
      await page.locator('[role="tab"]', { hasText: /Kode|Code/i }).first().click();
      await page.locator('[data-testid="vscode-code-pane"]').waitFor({ state: 'visible', timeout: 15_000 });

      const indexTreeBtn = page.locator('[data-testid="vscode-code-pane"] [role="tree"] button', { hasText: 'index.html' }).first();
      if (await indexTreeBtn.isVisible().catch(() => false)) {
        await indexTreeBtn.click();
      }
      const monacoSurface = page.locator('[data-testid="vscode-code-pane"] .monaco-editor').first();
      await monacoSurface.waitFor({ state: 'visible', timeout: 20_000 });
      await monacoSurface.locator('.view-lines').first().click();
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.insertText(
        '<!doctype html><html><head><title>E2E</title></head><body><h1 id="e2e-preview-ok">E2E Live Preview Verified</h1></body></html>'
      );

      const saveBtn = page.getByRole('button', { name: /^(Simpan|Save)$/i }).first();
      const saveRespPromise = page.waitForResponse(
        (resp) => resp.url().includes('/api/projects/') && resp.url().includes('/files') && resp.request().method() === 'PUT'
      );
      await saveBtn.click();
      const saveResp = await saveRespPromise;
      assert.equal(saveResp.ok(), true, `Saving index.html failed with HTTP ${saveResp.status()}`);
      await page.waitForFunction(
        () => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) =>
            /^(Simpan|Save)$/i.test((b.textContent || '').trim())
          );
          return btn?.disabled === true;
        },
        { timeout: 10_000 }
      );

      // Switch to Preview tab and assert iframe renders updated DOM
      await page.locator('[role="tab"]', { hasText: /Pratinjau|Preview/i }).first().click();
      const previewFrame = page.frameLocator('iframe').first();
      try {
        await previewFrame.locator('#e2e-preview-ok').waitFor({ state: 'visible', timeout: 15_000 });
      } catch (err) {
        const diag = await page.evaluate(() => ({
          empty: document.querySelector('[data-testid="preview-empty-state"]')?.textContent ?? null,
          installing: document.querySelector('[data-testid="preview-installing-state"]')?.textContent ?? null,
          errorStage: document.querySelector('[data-testid="preview-error-stage"]')?.textContent ?? null,
          iframeCount: document.querySelectorAll('iframe').length,
          iframeSrc: document.querySelector('iframe')?.getAttribute('src') ?? null,
        }));
        throw new Error(`Preview did not render #e2e-preview-ok (${JSON.stringify(diag)})`, { cause: err });
      }
      const headingText = await previewFrame.locator('#e2e-preview-ok').innerText();
      assert.equal(headingText.trim(), 'E2E Live Preview Verified');

      // Deploy modal -> generate Self-Hosted config
      await page.getByRole('button', { name: 'Deploy' }).first().click();
      await page.getByRole('button', { name: /Buat Konfigurasi Self-Hosted|Generate Self-Hosted Config/i }).click();
      await page.locator('text=Dockerfile').first().waitFor({ state: 'visible', timeout: 10_000 });
      await page.getByRole('button', { name: /Tutup|Close/i }).first().click();

      // Desktop & Mobile zero horizontal overflow check
      const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(desktopOverflow, false, 'Desktop 1440px viewport must not horizontally overflow');

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(250);
      const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      assert.equal(mobileOverflow, false, 'Mobile 390px viewport must not horizontally overflow');

      assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
      assert.deepEqual(fatalConsoleErrors, [], `Unexpected console.error(s): ${fatalConsoleErrors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  it('Scenario 6 (P0 Security): Preview iframe bridge blocks encoded traversal and never sends parent carmen_session cookie', async () => {
    assert.ok(browser);
    const { context, page, pageErrors, fatalConsoleErrors } = await openTrackedPage(browser);
    try {
      await registerAndSkipOnboarding(page, baseUrl, 'e2e-p0-bridge@example.com', 'E2E P0 Security Tester');
      await page.getByRole('button', { name: /Buat Proyek Pertama|Create First Project/i }).first().click();
      await page.locator('[role="tab"]', { hasText: /Kode|Code/i }).first().waitFor({ state: 'visible', timeout: 10_000 });

      // Extract active projectId via authenticated /api/projects fetch in browser context
      const projectId = await page.evaluate(async () => {
        const res = await fetch('/api/projects', { credentials: 'include' });
        const data = (await res.json()) as { projects?: Array<{ id: string }> };
        return data.projects?.[0]?.id || '';
      });
      assert.ok(projectId, 'Expected created projectId');

      // Seed a project table via schema.sql and a preview HTML page that tests both adversarial traversal & legitimate API bridge fetch
      const seedStatus = await page.evaluate(async (pid) => {
        const sqlRes = await fetch(`/api/projects/${pid}/files`, {
          method: 'PUT',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: 'schema.sql',
            content:
              "CREATE TABLE IF NOT EXISTS e2e_items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT);\nINSERT INTO e2e_items (title) VALUES ('bridge-verified');",
          }),
        });
        if (!sqlRes.ok) return sqlRes.status;

        const html = `<!doctype html><html><head><title>Bridge Security Probe</title></head><body>
          <div id="probe-status">running</div>
          <pre id="probe-results"></pre>
          <script>
            (async function () {
              const results = {};
              const attacks = [
                '/api/%2e%2e/%2e%2e/%2e%2e/api/auth/me',
                '/api/%2E%2E/%2E%2E/%2E%2E/api/projects',
                '/api/%252e%252e/%252e%252e/api/auth/me',
                '/api/items%2f..%2f..%2fapi/auth/me',
                '/api/items%5c..%5capi/auth/me',
                '/api//e2e_items',
              ];
              for (const url of attacks) {
                try {
                  const r = await fetch(url);
                  results[url] = { blocked: false, status: r.status };
                } catch (err) {
                  results[url] = { blocked: true, error: String(err && err.message || err) };
                }
              }
              try {
                const okResp = await fetch('/api/e2e_items');
                const okData = await okResp.json();
                results.legit = { ok: okResp.ok, status: okResp.status, firstTitle: okData.rows && okData.rows[0] && okData.rows[0].title };
              } catch (err) {
                results.legit = { ok: false, error: String(err && err.message || err) };
              }
              document.getElementById('probe-results').textContent = JSON.stringify(results);
              document.getElementById('probe-status').textContent = 'done';
            })();
          </script>
        </body></html>`;

        const fileRes = await fetch(`/api/projects/${pid}/files`, {
          method: 'PUT',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: 'index.html', content: html }),
        });
        return fileRes.status;
      }, projectId);
      assert.equal(seedStatus, 200);

      // Observe every outgoing network request from the browser page while preview runs
      const bridgeRequests: Array<{ url: string; headers: Record<string, string> }> = [];
      const suspiciousApiRequests: string[] = [];
      page.on('request', (req) => {
        const url = req.url();
        const hdrs = req.headers();
        if (hdrs['x-carmen-preview-bridge'] === '1') {
          bridgeRequests.push({ url, headers: hdrs });
          if (!url.includes(`/preview/${projectId}/api/`)) {
            suspiciousApiRequests.push(url);
          }
        }
        if (url.includes('%2e') || url.includes('%2E') || url.includes('%252e')) {
          suspiciousApiRequests.push(url);
        }
      });

      // Open Preview tab (trigger reload if already rendered)
      await page.locator('[role="tab"]', { hasText: /Pratinjau|Preview/i }).first().click();
      const refreshBtn = page.getByRole('button', { name: /Muat ulang|Refresh/i }).first();
      if (await refreshBtn.isVisible().catch(() => false)) {
        await refreshBtn.click();
      }

      const previewFrame = page.frameLocator('iframe').first();
      await previewFrame.locator('#probe-status', { hasText: 'done' }).waitFor({ state: 'visible', timeout: 15_000 });
      const rawResults = await previewFrame.locator('#probe-results').innerText();
      const results = JSON.parse(rawResults) as Record<string, { blocked?: boolean; ok?: boolean; status?: number; firstTitle?: string }>;

      // Every single encoded traversal attack MUST be blocked before leaving the bridge
      for (const [key, val] of Object.entries(results)) {
        if (key === 'legit') continue;
        assert.equal(val.blocked, true, `Adversarial bridge request "${key}" must be blocked, got: ${JSON.stringify(val)}`);
      }
      assert.deepEqual(suspiciousApiRequests, [], `No traversal or escaped bridge requests may ever leave browser: ${suspiciousApiRequests.join(', ')}`);

      // Legitimate preview API request MUST succeed via bridge with scoped token and ZERO carmen_session cookie
      assert.equal(results.legit?.ok, true, `Legitimate preview API request failed: ${JSON.stringify(results.legit)}`);
      assert.equal(results.legit?.firstTitle, 'bridge-verified');
      const legitReq = bridgeRequests.find((r) => r.url.includes(`/preview/${projectId}/api/e2e_items`));
      assert.ok(legitReq, 'Expected legitimate bridge request to /preview/<id>/api/e2e_items');
      assert.ok(legitReq.headers['x-carmen-preview-token'], 'Bridge request must carry X-Carmen-Preview-Token');
      assert.equal(legitReq.headers['x-carmen-preview-bridge'], '1');
      assert.equal(
        String(legitReq.headers['cookie'] || '').includes('carmen_session='),
        false,
        `Parent carmen_session cookie MUST NEVER be sent on preview bridge fetch (got Cookie: ${legitReq.headers['cookie']})`
      );

      assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
      assert.deepEqual(fatalConsoleErrors, [], `Unexpected console.error(s): ${fatalConsoleErrors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  it('Scenario 7 (UI/UX & Mobile Responsive): Verifies design tokens, Settings sub-tabs, Offline banner, and zero 390px overflow across Home/Projects/Skills/Settings/Workspace', async () => {
    assert.ok(browser);
    const { context, page, pageErrors, fatalConsoleErrors } = await openTrackedPage(browser);
    try {
      await registerAndSkipOnboarding(page, baseUrl, 'e2e-responsive@example.com', 'Responsive UI Tester');

      // Verify upgraded design system tokens exist in computed styles
      const tokens = await page.evaluate(() => {
        const st = getComputedStyle(document.documentElement);
        return {
          accentSoft: st.getPropertyValue('--accent-soft').trim(),
          radiusLg: st.getPropertyValue('--radius-lg').trim(),
          shadowSm: st.getPropertyValue('--shadow-sm').trim(),
        };
      });
      assert.ok(tokens.accentSoft.length > 0, 'Expected --accent-soft design token');
      assert.equal(tokens.radiusLg, '12px', 'Expected --radius-lg token = 12px');
      assert.ok(tokens.shadowSm.length > 0, 'Expected --shadow-sm design token');

      // Switch to mobile viewport 390x844 and verify zero horizontal overflow across all main routes
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);

      const assertNoOverflow = async (label: string) => {
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        assert.equal(overflow, false, `${label}: 390px mobile viewport must not horizontally overflow`);
      };

      await assertNoOverflow('Home');

      // Navigate via MobileBottomNav: Projects -> Skills -> Settings
      const bottomNav = page.locator('nav').last();
      await bottomNav.getByRole('button', { name: /Proyek|Projects/i }).click();
      await page.waitForTimeout(250);
      await assertNoOverflow('Projects');

      await bottomNav.getByRole('button', { name: /Skill/i }).click();
      await page.waitForTimeout(250);
      await assertNoOverflow('Skills');

      await bottomNav.getByRole('button', { name: /Pengaturan|Settings/i }).click();
      await page.waitForTimeout(250);
      await assertNoOverflow('Settings (Providers)');

      // Test modularized Settings tabs on mobile: Models, Appearance, Account
      for (const tabRegex of [/Model/i, /Tampilan|Appearance/i, /Akun|Account/i]) {
        await page.locator('[role="tab"]', { hasText: tabRegex }).first().click();
        await page.waitForTimeout(150);
        await assertNoOverflow(`Settings tab ${tabRegex.source}`);
      }

      // Verify OfflineBanner reacts to browser offline/online state
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await page.getByText(/Koneksi internet terputus|You appear to be offline/i).waitFor({ state: 'visible', timeout: 3000 });
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.getByText(/Koneksi internet terputus|You appear to be offline/i).waitFor({ state: 'hidden', timeout: 3000 });

      assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
      assert.deepEqual(fatalConsoleErrors, [], `Unexpected console.error(s): ${fatalConsoleErrors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });
});


