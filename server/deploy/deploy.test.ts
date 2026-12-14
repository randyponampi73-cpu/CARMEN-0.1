import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import JSZip from 'jszip';
import {
  buildTenantSchemaProvisionSql,
  getDatabaseDriverStatus,
  getTenantSchemaName,
  parsePostgresConfig,
  validateTenantQuerySql,
} from '../db/postgres';
import { bootstrapPostgresDatabase } from '../db/postgresMigrations';
import { setupPostgresTestEnv, type PostgresTestEnv } from '../testing/postgresTestEnv';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'carmen-deploy-test-'));
process.env.CARMEN_DATA_DIR = tempDir;
process.env.CARMEN_SANDBOX_ROOT = path.join(tempDir, 'sandboxes');
process.env.CARMEN_MASTER_KEY = 'deploy-test-master-key-32-bytes-minimum!!';

let pgEnv: PostgresTestEnv;
let dbMod: typeof import('../db');
let deployMod: typeof import('./adapters');
let projectId = '';

describe('Database Migrations, Postgres Config & Real Deployment Adapters', () => {
  before(async () => {
    pgEnv = await setupPostgresTestEnv('deploy');
    dbMod = await import('../db');
    await dbMod.initDatabaseAsync();
    deployMod = await import('./adapters');

    const userId = `usr_${crypto.randomUUID().slice(0, 8)}`;
    projectId = `prj_${crypto.randomUUID().slice(0, 8)}`;
    await dbMod.asyncDb.run(
      'INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)',
      userId,
      `${userId}@example.com`,
      'Deploy User',
      'hash'
    );
    await dbMod.asyncDb.run(
      'INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      projectId,
      userId,
      'My Store App',
      'web',
      'HTML + SQLite',
      '',
      '{}'
    );
    await dbMod.asyncDb.run(
      'INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)',
      crypto.randomUUID(),
      projectId,
      'index.html',
      '<!doctype html><html><body><h1>Store</h1></body></html>',
      'h1'
    );
    await dbMod.asyncDb.run(
      'INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)',
      crypto.randomUUID(),
      projectId,
      '.env',
      'SECRET_KEY=must_be_excluded',
      'h2'
    );
  });

  after(async () => {
    await dbMod?.closeDatabaseAsync().catch(() => {});
    await pgEnv?.drop().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('runs idempotent PostgreSQL migrations and verifies live healthCheck()', async () => {
    const first = await bootstrapPostgresDatabase(dbMod.asyncDb);
    assert.ok(first.alreadyApplied.includes('001_deployments_table'));
    assert.ok(first.alreadyApplied.includes('014_workflow_execution_leases'));

    const health = await dbMod.asyncDb.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.dialect, 'postgres');

    const second = await bootstrapPostgresDatabase(dbMod.asyncDb);
    assert.equal(second.applied.length, 0);
  });

  it('validates PostgreSQL pool configuration, rejects legacy sqlite driver, and verifies schema readiness', () => {
    assert.equal(parsePostgresConfig({}), null);
    assert.throws(() => parsePostgresConfig({ DATABASE_URL: 'mysql://bad' }));

    const cfg = parsePostgresConfig({
      DATABASE_URL: 'postgresql://carmen:secret@pgbouncer:6432/carmen?pgbouncer=true',
      PG_POOL_MAX: '25',
      PG_IDLE_TIMEOUT_MS: '45000',
      PGSSLMODE: 'verify-full',
    });
    assert.ok(cfg);
    assert.equal(cfg.maxConnections, 25);
    assert.equal(cfg.idleTimeoutMs, 45000);
    assert.equal(cfg.pgBouncer, true);
    assert.equal(cfg.poolMode, 'transaction');
    assert.equal(cfg.statementCacheSize, 0);
    assert.equal(cfg.sslMode, 'verify-full');

    const status = getDatabaseDriverStatus({
      CARMEN_DB_DRIVER: 'postgres',
      DATABASE_URL: 'postgresql://carmen:secret@pgbouncer:6432/carmen',
      PG_POOL_MAX: '15',
      PG_IDLE_TIMEOUT_MS: '20000',
    });
    assert.equal(status.activeDriver, 'postgres');
    assert.equal(status.ready, true);
    assert.equal(status.schemaReady, true);
    assert.equal(status.pgBouncerEnabled, true);
    assert.equal(status.poolMax, 15);
    assert.equal(status.idleTimeoutMs, 20000);
    assert.match(status.notes, /PostgreSQL aktif/i);

    const defaultPgStatus = getDatabaseDriverStatus({
      DATABASE_URL: 'postgresql://carmen:secret@pgbouncer:6432/carmen',
    });
    assert.equal(defaultPgStatus.activeDriver, 'postgres');
    assert.equal(defaultPgStatus.ready, true);

    assert.throws(() => getDatabaseDriverStatus({ CARMEN_DB_DRIVER: 'sqlite' }), /sqlite tidak lagi didukung/i);
  });

  it('enforces PostgreSQL tenant schema naming and blocks queries targeting core platform tables or foreign schemas', () => {
    const schema = getTenantSchemaName('prj_abc-123');
    assert.equal(schema, 'tenant_prj_abc_123');
    const ddl = buildTenantSchemaProvisionSql('prj_abc-123');
    assert.match(ddl, /CREATE SCHEMA IF NOT EXISTS "tenant_prj_abc_123"/);
    assert.match(ddl, /SET LOCAL search_path TO "tenant_prj_abc_123"/);
    assert.equal(/REVOKE\s+ALL\s+ON\s+SCHEMA\s+public/i.test(ddl), false);

    assert.equal(validateTenantQuerySql('SELECT * FROM todos ORDER BY id DESC;', 'prj_abc-123').safe, true);
    assert.equal(validateTenantQuerySql('SELECT * FROM users;', 'prj_abc-123').safe, false);
    assert.equal(validateTenantQuerySql('SELECT * FROM public.api_keys;', 'prj_abc-123').safe, false);
    assert.equal(validateTenantQuerySql('SELECT * FROM tenant_other.secrets;', 'prj_abc-123').safe, false);
    assert.equal(validateTenantQuerySql("ATTACH DATABASE '/tmp/host.db' AS h;", 'prj_abc-123').safe, false);
  });

  it('generates distinct 3-strategy Self-Hosted Dockerfile & docker-compose.yml artifacts without runtime npx', async () => {
    // Strategy A: Pure Static HTML
    const staticArtifacts = deployMod.generateSelfHostedArtifacts('My Store App', false);
    assert.match(staticArtifacts.Dockerfile, /nginxinc\/nginx-unprivileged/);
    assert.match(staticArtifacts.Dockerfile, /USER 101/);
    assert.equal(staticArtifacts.Dockerfile.includes('npx'), false);
    assert.ok(staticArtifacts['docker-compose.yml'].includes('my-store-app'));

    // Strategy B: React/Vite modular SPA (multi-stage build -> dist/ on unprivileged nginx)
    const viteArtifacts = deployMod.generateSelfHostedArtifacts('My Vite App', true, undefined, {
      packageJsonContent: JSON.stringify({
        name: 'my-vite-app',
        scripts: { build: 'vite build' },
      }),
    });
    assert.match(viteArtifacts.Dockerfile, /RUN npm run build/);
    assert.match(viteArtifacts.Dockerfile, /COPY --from=builder.*\/app\/dist \/usr\/share\/nginx\/html/);
    assert.match(viteArtifacts.Dockerfile, /nginxinc\/nginx-unprivileged/);
    assert.match(viteArtifacts.Dockerfile, /USER 101/);
    assert.equal(viteArtifacts.Dockerfile.includes('npx'), false);

    // Strategy C: Full-stack TS backend (compiled at build-time -> non-root node runtime, persistent volume, zero npx)
    const fullstackTsArtifacts = deployMod.generateSelfHostedArtifacts(
      'My Fullstack App',
      true,
      { hasCustomBackend: true, backendEntry: 'server/index.ts' },
      { packageJsonContent: JSON.stringify({ name: 'fullstack-ts', scripts: { build: 'vite build' } }) }
    );
    assert.match(fullstackTsArtifacts.Dockerfile, /USER node/);
    assert.match(fullstackTsArtifacts.Dockerfile, /dist-server\/server\.cjs/);
    assert.match(fullstackTsArtifacts.Dockerfile, /"node", "dist-server\/server\.cjs"/);
    assert.equal(fullstackTsArtifacts.Dockerfile.includes('npx'), false);
    assert.match(fullstackTsArtifacts['docker-compose.yml'], /PORT: 8080/);
    assert.match(fullstackTsArtifacts['docker-compose.yml'], /\/app\/data/);

    // Strategy C (JS entry)
    const fullstackJsArtifacts = deployMod.generateSelfHostedArtifacts(
      'My JS Backend',
      true,
      { hasCustomBackend: true, backendEntry: 'server/index.js' },
      { packageJsonContent: JSON.stringify({ name: 'fullstack-js' }) }
    );
    assert.match(fullstackJsArtifacts.Dockerfile, /"node", "server\/index\.js"/);
    assert.equal(fullstackJsArtifacts.Dockerfile.includes('npx'), false);

    const composeRaw = fs.readFileSync(path.resolve(process.cwd(), 'docker-compose.yml'), 'utf8');
    assert.match(composeRaw, /profiles:\s*\["redis"\]/);

    const record = await deployMod.executeDeployment({
      projectId,
      target: 'self-hosted',
      projectName: 'My Store App',
    });

    assert.equal(record.status, 'ready');
    assert.equal(record.target, 'self-hosted');
    assert.equal(record.deploymentUrl, null); // Never fabricates a fake live URL for self-hosted!

    const listed = await deployMod.listProjectDeploymentsAsync(projectId);
    assert.ok(listed.some((d) => d.id === record.id));
    assert.equal((await deployMod.getDeploymentByIdAsync(record.id))?.id, record.id);
  });

  it('rejects missing tokens honestly for Vercel, Netlify, and Cloudflare Pages (never fakes success)', async () => {
    for (const target of ['vercel', 'netlify', 'cloudflare-pages'] as const) {
      const rec = await deployMod.executeDeployment({
        projectId,
        target,
        projectName: 'My Store App',
      });
      assert.equal(rec.status, 'failed');
      assert.equal(rec.deploymentUrl, null);
      assert.ok(rec.logs.some((l) => l.level === 'error'));
    }
  });

  it('sends real Vercel v13 payload excluding .env files and scrubs tokens from failure logs', async () => {
    let capturedUrl = '';
    let capturedPayload: { name?: string; files?: Array<{ file: string }> } = {};

    const okRecord = await deployMod.executeDeployment(
      {
        projectId,
        target: 'vercel',
        projectName: 'My Store App',
        apiToken: 'vercel_secret_tok_999',
        production: true,
      },
      async (url, init) => {
        capturedUrl = url;
        capturedPayload = JSON.parse(String(init.body || '{}'));
        return new Response(JSON.stringify({ id: 'dpl_123', url: 'my-store-app.vercel.app', readyState: 'READY' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    );

    assert.ok(capturedUrl.startsWith('https://api.vercel.com/v13/deployments'));
    assert.ok(capturedPayload.files?.some((f) => f.file === 'index.html'));
    assert.equal(capturedPayload.files?.some((f) => f.file === '.env'), false, '.env must never be deployed');
    assert.equal(okRecord.status, 'ready');
    assert.equal(okRecord.deploymentUrl, 'https://my-store-app.vercel.app');

    // Now test 401 failure scrubs secret token
    const failRecord = await deployMod.executeDeployment(
      {
        projectId,
        target: 'vercel',
        projectName: 'My Store App',
        apiToken: 'vercel_secret_tok_999',
      },
      async () => new Response('Unauthorized token vercel_secret_tok_999', { status: 401 })
    );
    assert.equal(failRecord.status, 'failed');
    assert.equal(failRecord.deploymentUrl, null);
    assert.equal(
      failRecord.logs.some((l) => l.message.includes('vercel_secret_tok_999')),
      false,
      'API token must be scrubbed from logs'
    );
  });

  it('scrubs inline API key patterns from uploaded project files across Vercel deployments', async () => {
    await dbMod.asyncDb.run(
      'INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)',
      crypto.randomUUID(),
      projectId,
      'config.js',
      'export const LEAK = "coa_test_secret_token_1234567890"; export const SK = "sk-live-secret-key-1234567890";',
      'h3'
    );

    let uploadedPayload = '';
    const rec = await deployMod.executeDeployment(
      {
        projectId,
        target: 'vercel',
        projectName: 'My Store App',
        apiToken: 'vercel_tok_clean',
      },
      async (_url, init) => {
        uploadedPayload = String(init.body || '');
        return new Response(JSON.stringify({ id: 'dpl_scrub', url: 'scrubbed.vercel.app' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    );
    assert.equal(rec.status, 'ready');
    assert.equal(uploadedPayload.includes('coa_test_secret_token_1234567890'), false);
    assert.equal(uploadedPayload.includes('sk-live-secret-key-1234567890'), false);
    assert.ok(uploadedPayload.includes('[REDACTED_KEY]'));
  });

  it('preserves disk binary assets identically across ZIP export and Vercel/Netlify/Cloudflare deployments while skipping symlinks & secrets (F-11)', async () => {
    const zipMod = await import('../export/zipExporter');
    const wsDir = path.join(process.env.CARMEN_SANDBOX_ROOT!, projectId, 'workspace');
    fs.mkdirSync(path.join(wsDir, 'public', 'fonts'), { recursive: true });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xaa, 0x7f]);
    const woff2Bytes = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    fs.writeFileSync(path.join(wsDir, 'public', 'logo.png'), pngBytes);
    fs.writeFileSync(path.join(wsDir, 'public', 'fonts', 'inter.woff2'), woff2Bytes);
    fs.writeFileSync(path.join(wsDir, '.env'), 'SECRET_DISK=blocked');
    const outsideTarget = path.join(tempDir, 'outside-secret.txt');
    fs.writeFileSync(outsideTarget, 'OUTSIDE_SECRET_DATA');
    try {
      fs.symlinkSync(outsideTarget, path.join(wsDir, 'public', 'escape.png'));
    } catch {
      // Symlinks may require privileges on some platforms
    }

    // 1. ZIP Export preserves exact binary bytes
    const exported = await zipMod.exportProjectZip(projectId);
    const loadedZip = await JSZip.loadAsync(exported.buffer);
    assert.deepEqual(await loadedZip.file('public/logo.png')?.async('nodebuffer'), pngBytes);
    assert.deepEqual(await loadedZip.file('public/fonts/inter.woff2')?.async('nodebuffer'), woff2Bytes);
    assert.equal(loadedZip.file('.env'), null);
    assert.equal(loadedZip.file('public/escape.png'), null);

    // 2. Vercel uses base64 encoding for binary assets
    let vercelFiles: Array<{ file: string; data: string; encoding: string }> = [];
    const vercelRes = await deployMod.executeDeployment(
      { projectId, target: 'vercel', projectName: 'My Store App', apiToken: 'vercel_bin_tok' },
      async (_url, init) => {
        const body = JSON.parse(String(init.body || '{}')) as { files: typeof vercelFiles };
        vercelFiles = body.files;
        return new Response(JSON.stringify({ id: 'dpl_bin', url: 'bin.vercel.app' }), { status: 200 });
      }
    );
    assert.equal(vercelRes.status, 'ready');
    const vercelPng = vercelFiles.find((f) => f.file === 'public/logo.png');
    assert.ok(vercelPng);
    assert.equal(vercelPng.encoding, 'base64');
    assert.deepEqual(Buffer.from(vercelPng.data, 'base64'), pngBytes);
    assert.equal(vercelFiles.some((f) => f.file === 'public/escape.png'), false);

    // 3. Netlify ZIP upload preserves raw binary buffers
    let netlifyZipBuf: Buffer | null = null;
    const netlifyRes = await deployMod.executeDeployment(
      { projectId, target: 'netlify', projectName: 'My Store App', apiToken: 'nf_tok', siteId: 'site_123' },
      async (_url, init) => {
        netlifyZipBuf = Buffer.from(init.body as Uint8Array);
        return new Response(JSON.stringify({ id: 'nf_1', ssl_url: 'https://my-store.netlify.app' }), { status: 200 });
      }
    );
    assert.equal(netlifyRes.status, 'ready');
    assert.ok(netlifyZipBuf);
    const nfZip = await JSZip.loadAsync(netlifyZipBuf);
    assert.deepEqual(await nfZip.file('public/fonts/inter.woff2')?.async('nodebuffer'), woff2Bytes);

    // 4. Cloudflare Pages FormData preserves binary SHA-256 & payload
    let cfManifest: Record<string, string> = {};
    let cfForm: FormData | null = null;
    const cfRes = await deployMod.executeDeployment(
      {
        projectId,
        target: 'cloudflare-pages',
        projectName: 'My Store App',
        apiToken: 'cf_tok',
        accountId: '0123456789abcdef0123456789abcdef',
      },
      async (url, init) => {
        if (init.method === 'GET') {
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        assert.match(url, /\/deployments$/);
        cfForm = init.body as FormData;
        cfManifest = JSON.parse(String(cfForm.get('manifest') || '{}'));
        return new Response(JSON.stringify({ result: { id: 'cf_1', url: 'https://store.pages.dev' } }), { status: 200 });
      }
    );
    assert.equal(cfRes.status, 'ready');
    const expectedHash = crypto.createHash('sha256').update(pngBytes).digest('hex').slice(0, 32);
    assert.equal(cfManifest['/public/logo.png'], expectedHash);
    const cfBlob = cfForm!.get(expectedHash) as File;
    assert.deepEqual(Buffer.from(await cfBlob.arrayBuffer()), pngBytes);
  });

  it('D1/D2: Dockerfile copies shared/ in builder & runner, and docker-compose wires seccomp-unshare.json', () => {
    const dockerfileRaw = fs.readFileSync(path.resolve(process.cwd(), 'Dockerfile'), 'utf8');
    const copySharedMatches = dockerfileRaw.match(/COPY\s+shared\s+\.\/shared/g) || [];
    assert.ok(copySharedMatches.length >= 2, 'Dockerfile must COPY shared/ into both builder and runner stages');

    const composeRaw = fs.readFileSync(path.resolve(process.cwd(), 'docker-compose.yml'), 'utf8');
    assert.match(composeRaw, /seccomp=\.\/docker\/seccomp-unshare\.json/);

    const seccompPath = path.resolve(process.cwd(), 'docker/seccomp-unshare.json');
    assert.equal(fs.existsSync(seccompPath), true);
    const seccompJson = JSON.parse(fs.readFileSync(seccompPath, 'utf8')) as { defaultAction?: string; syscalls?: unknown[] };
    assert.ok(seccompJson.defaultAction);
    assert.ok(Array.isArray(seccompJson.syscalls) && seccompJson.syscalls.length > 0);
  });

  it('D3: rejects custom Node.js backend projects on static targets (Vercel/Netlify/Cloudflare) and recommends self-hosted', async () => {
    const userRow = (await dbMod.asyncDb.get<{ id: string }>('SELECT id FROM users LIMIT 1'))!;
    const backendProjectId = `prj_${crypto.randomUUID().slice(0, 8)}`;
    await dbMod.asyncDb.run(
      'INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      backendProjectId,
      userRow.id,
      'API Backend App',
      'web',
      'Node + Express',
      '',
      '{}'
    );
    await dbMod.asyncDb.run(
      'INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)',
      crypto.randomUUID(),
      backendProjectId,
      'server/index.ts',
      'import http from "node:http"; http.createServer().listen(3000);',
      'hb1'
    );
    await dbMod.asyncDb.run(
      'INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)',
      crypto.randomUUID(),
      backendProjectId,
      'index.html',
      '<!doctype html><html><body>API UI</body></html>',
      'hb2'
    );

    let fetchCalled = false;
    for (const target of ['vercel', 'netlify', 'cloudflare-pages'] as const) {
      const rec = await deployMod.executeDeployment(
        {
          projectId: backendProjectId,
          target,
          projectName: 'API Backend App',
          apiToken: 'valid_token_xyz',
          siteId: 'site_1',
          accountId: '0123456789abcdef0123456789abcdef',
        },
        async () => {
          fetchCalled = true;
          return new Response('{}', { status: 200 });
        }
      );
      assert.equal(rec.status, 'failed');
      assert.equal(rec.deploymentUrl, null);
      assert.ok(rec.logs.some((l) => /Self-Hosted/i.test(l.message)));
    }
    assert.equal(fetchCalled, false, 'Static targets must be rejected before calling external deploy APIs');
  });

  it('D3: builds projects with scripts.build before upload and uploads only compiled dist/ assets', async () => {
    const userRow = (await dbMod.asyncDb.get<{ id: string }>('SELECT id FROM users LIMIT 1'))!;
    const viteProjectId = `prj_${crypto.randomUUID().slice(0, 8)}`;
    await dbMod.asyncDb.run(
      'INSERT INTO projects (id, user_id, name, type, stack, rules, apk_config_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      viteProjectId,
      userRow.id,
      'Vite SPA',
      'web',
      'React + Vite',
      '',
      '{}'
    );
    await dbMod.asyncDb.run(
      'INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)',
      crypto.randomUUID(),
      viteProjectId,
      'package.json',
      JSON.stringify({ name: 'vite-spa', scripts: { build: 'vite build' } }),
      'hv1'
    );
    await dbMod.asyncDb.run(
      'INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)',
      crypto.randomUUID(),
      viteProjectId,
      'src/main.tsx',
      'console.log("raw tsx source");',
      'hv2'
    );
    await dbMod.asyncDb.run(
      'INSERT INTO project_files (id, project_id, path, content, hash) VALUES (?, ?, ?, ?, ?)',
      crypto.randomUUID(),
      viteProjectId,
      'index.html',
      '<!doctype html><html><body><script type="module" src="/src/main.tsx"></script></body></html>',
      'hv3'
    );

    let uploadedFiles: Array<{ file: string; data: string }> = [];
    const rec = await deployMod.executeDeployment(
      { projectId: viteProjectId, target: 'vercel', projectName: 'Vite SPA', apiToken: 'vc_tok_build' },
      async (_url, init) => {
        const body = JSON.parse(String(init.body || '{}')) as { files: typeof uploadedFiles };
        uploadedFiles = body.files;
        return new Response(JSON.stringify({ id: 'dpl_built', url: 'vite-spa.vercel.app', readyState: 'READY' }), {
          status: 200,
        });
      },
      {
        pollIntervalMs: 1,
        pollTimeoutMs: 50,
        buildProjectFn: async (pid) => {
          const distDir = path.join(process.env.CARMEN_SANDBOX_ROOT!, pid, 'workspace', 'dist');
          fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
          fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body><script src="/assets/app.js"></script></body></html>');
          fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log("compiled bundle");');
          return { ok: true, output: 'vite build succeeded' };
        },
      }
    );

    assert.equal(rec.status, 'ready');
    assert.ok(uploadedFiles.some((f) => f.file === 'index.html' && f.data.includes('/assets/app.js')));
    assert.ok(uploadedFiles.some((f) => f.file === 'assets/app.js'));
    assert.equal(uploadedFiles.some((f) => f.file === 'src/main.tsx'), false, 'Raw TSX source must not be uploaded');

    // Failed build must fail deployment without calling Vercel
    let calledOnBuildFail = false;
    const failedRec = await deployMod.executeDeployment(
      { projectId: viteProjectId, target: 'vercel', projectName: 'Vite SPA', apiToken: 'vc_tok_build' },
      async () => {
        calledOnBuildFail = true;
        return new Response('{}', { status: 200 });
      },
      {
        buildProjectFn: async () => ({ ok: false, output: 'TS2304: Cannot find name Foo' }),
      }
    );
    assert.equal(failedRec.status, 'failed');
    assert.equal(calledOnBuildFail, false);
  });

  it('D3: polls Vercel readyState until READY/ERROR and never reports ready while QUEUED on timeout', async () => {
    // 1) QUEUED -> BUILDING -> READY
    let pollCalls = 0;
    const readyRec = await deployMod.executeDeployment(
      { projectId, target: 'vercel', projectName: 'My Store App', apiToken: 'vc_poll_tok' },
      async (url, init) => {
        if (init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'dpl_q1', url: 'q1.vercel.app', readyState: 'QUEUED' }), { status: 200 });
        }
        assert.match(url, /\/v13\/deployments\/dpl_q1$/);
        pollCalls += 1;
        const state = pollCalls === 1 ? 'BUILDING' : 'READY';
        return new Response(JSON.stringify({ id: 'dpl_q1', url: 'q1.vercel.app', readyState: state }), { status: 200 });
      },
      { pollIntervalMs: 1, pollTimeoutMs: 500 }
    );
    assert.equal(pollCalls, 2);
    assert.equal(readyRec.status, 'ready');
    assert.equal(readyRec.deploymentUrl, 'https://q1.vercel.app');

    // 2) QUEUED -> ERROR
    const errRec = await deployMod.executeDeployment(
      { projectId, target: 'vercel', projectName: 'My Store App', apiToken: 'vc_poll_tok' },
      async (_url, init) => {
        if (init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'dpl_q2', url: 'q2.vercel.app', readyState: 'QUEUED' }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 'dpl_q2', readyState: 'ERROR', errorMessage: 'Build crashed' }), { status: 200 });
      },
      { pollIntervalMs: 1, pollTimeoutMs: 500 }
    );
    assert.equal(errRec.status, 'failed');
    assert.equal(errRec.deploymentUrl, null);

    // 3) Stuck in QUEUED -> times out as pending (never falsely ready)
    const timeoutRec = await deployMod.executeDeployment(
      { projectId, target: 'vercel', projectName: 'My Store App', apiToken: 'vc_poll_tok' },
      async (_url, init) => {
        if (init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'dpl_q3', url: 'q3.vercel.app', readyState: 'QUEUED' }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 'dpl_q3', url: 'q3.vercel.app', readyState: 'QUEUED' }), { status: 200 });
      },
      { pollIntervalMs: 5, pollTimeoutMs: 15 }
    );
    assert.equal(timeoutRec.status, 'pending');
    assert.notEqual(timeoutRec.status, 'ready');
  });

  it('Group 1 regression: Netlify rejects .. siteId, Strategy C omits package*.json without package.json, and Vercel poll retries after transient error', async () => {
    const netlifyFailed = await deployMod.executeDeployment({
      projectId,
      target: 'netlify',
      projectName: 'My Store App',
      siteId: '..',
      apiToken: 'nf_tok',
    });
    assert.equal(netlifyFailed.status, 'failed');

    const artifacts = deployMod.generateSelfHostedArtifacts('Raw Node', false, {
      hasCustomBackend: true,
      backendEntry: 'server.mjs',
    });
    assert.equal(artifacts.Dockerfile.includes('COPY package*.json'), false);

    let pollAttempt = 0;
    const recoveredRec = await deployMod.executeDeployment(
      { projectId, target: 'vercel', projectName: 'My Store App', apiToken: 'vc_retry_tok' },
      async (_url, init) => {
        if (init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'dpl_retry', url: 'ok.vercel.app', readyState: 'QUEUED' }), { status: 200 });
        }
        pollAttempt += 1;
        if (pollAttempt === 1) {
          throw new Error('transient ECONNRESET');
        }
        return new Response(JSON.stringify({ id: 'dpl_retry', url: 'ok.vercel.app', readyState: 'READY' }), { status: 200 });
      },
      { pollIntervalMs: 1, pollTimeoutMs: 500 }
    );
    assert.equal(pollAttempt, 2);
    assert.equal(recoveredRec.status, 'ready');
    assert.equal(recoveredRec.deploymentUrl, 'https://ok.vercel.app');
  });

  it('Batch 1.3 regression: A5-10 unsafe URL & 401 fast-fail poll, A5-16 Nginx strips Docker/dotfiles, A5-17 export excludes credentials/.npmrc/SSH keys', async () => {
    const zipMod = await import('../export/zipExporter');

    // A5-16: Strategy A strips Dockerfile, docker-compose.yml, .dockerignore, .npmrc
    const staticArtifacts = deployMod.generateSelfHostedArtifacts('Static Site', false, { hasCustomBackend: false });
    assert.match(staticArtifacts.Dockerfile, /\/usr\/share\/nginx\/html\/Dockerfile/);
    assert.match(staticArtifacts.Dockerfile, /\/usr\/share\/nginx\/html\/docker-compose\.yml/);
    assert.match(staticArtifacts.Dockerfile, /\/usr\/share\/nginx\/html\/\.npmrc/);

    // A5-17: Sensitive filenames excluded from ZIP export
    for (const sensitivePath of [
      '.npmrc',
      '.netrc',
      'id_rsa',
      'keys/id_ed25519',
      'credentials.json',
      'gcp-service-account-prod.json',
      'server/data/local.json',
    ]) {
      assert.equal(zipMod.isExcludedFromExport(sensitivePath), true, `${sensitivePath} must be excluded from export`);
    }
    assert.equal(zipMod.isExcludedFromExport('src/data/products.ts'), false, 'Legitimate frontend src/data/ module stays included');

    // A5-10: Reject javascript:/private deploymentUrl from provider
    const badUrlRec = await deployMod.executeDeployment(
      { projectId, target: 'vercel', projectName: 'My Store App', apiToken: 'vc_badurl_tok' },
      async () =>
        new Response(JSON.stringify({ id: 'dpl_xss', url: 'javascript:alert(1)', readyState: 'READY' }), {
          status: 200,
        })
    );
    assert.equal(badUrlRec.status, 'failed');
    assert.equal(badUrlRec.deploymentUrl, null);

    // A5-10: Fast-fail polling on HTTP 401 without looping until timeout
    let pollCalls = 0;
    const authFailRec = await deployMod.executeDeployment(
      { projectId, target: 'vercel', projectName: 'My Store App', apiToken: 'vc_401_tok' },
      async (_url, init) => {
        if (init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'dpl_401', url: 'ok.vercel.app', readyState: 'QUEUED' }), { status: 200 });
        }
        pollCalls += 1;
        return new Response('Unauthorized', { status: 401 });
      },
      { pollIntervalMs: 5, pollTimeoutMs: 5_000 }
    );
    assert.equal(authFailRec.status, 'failed');
    assert.equal(pollCalls, 1, 'Polling must fail fast on 401 instead of spinning until timeout');
  });

  it('deploys to Render via REST API v1 (verify service, trigger deploy, poll until live) and handles failure states cleanly', async () => {
    const calls: Array<{ method: string; url: string; auth?: string | null; body?: string }> = [];
    let pollStep = 0;
    const renderToken = 'rnd_secret_token_value_123456';

    const okRec = await deployMod.executeDeployment(
      {
        projectId,
        target: 'render',
        projectName: 'My Store App',
        apiToken: renderToken,
        serviceId: 'srv-carmen123456',
      },
      async (url, init) => {
        const headers = new Headers(init.headers);
        calls.push({
          method: init.method || 'GET',
          url,
          auth: headers.get('Authorization'),
          body: typeof init.body === 'string' ? init.body : undefined,
        });
        if (url === 'https://api.render.com/v1/services/srv-carmen123456' && (init.method || 'GET') === 'GET') {
          return new Response(
            JSON.stringify({
              id: 'srv-carmen123456',
              name: 'my-store-app',
              type: 'web_service',
              dashboardUrl: 'https://dashboard.render.com/web/srv-carmen123456',
              serviceDetails: { url: 'https://my-store-app.onrender.com' },
            }),
            { status: 200 }
          );
        }
        if (url === 'https://api.render.com/v1/services/srv-carmen123456/deploys' && init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'dep-render-001', status: 'queued' }), { status: 201 });
        }
        if (url === 'https://api.render.com/v1/services/srv-carmen123456/deploys/dep-render-001' && (init.method || 'GET') === 'GET') {
          pollStep += 1;
          return new Response(
            JSON.stringify({
              id: 'dep-render-001',
              status: pollStep === 1 ? 'build_in_progress' : 'live',
            }),
            { status: 200 }
          );
        }
        return new Response('Not Found', { status: 404 });
      },
      { pollIntervalMs: 1, pollTimeoutMs: 500 }
    );

    assert.equal(okRec.status, 'ready');
    assert.equal(okRec.target, 'render');
    assert.equal(okRec.externalId, 'dep-render-001');
    assert.equal(okRec.deploymentUrl, 'https://my-store-app.onrender.com');
    assert.equal(pollStep, 2);
    assert.equal(calls.length, 4);
    assert.ok(calls.every((c) => c.auth === `Bearer ${renderToken}`));
    assert.equal(JSON.stringify(okRec.logs).includes(renderToken), false, 'Render API token must never leak into logs');

    // Missing serviceId fails cleanly without calling remote API
    const missingIdRec = await deployMod.executeDeployment(
      { projectId, target: 'render', projectName: 'My Store App', apiToken: renderToken },
      async () => {
        throw new Error('Should not be called when serviceId is missing');
      }
    );
    assert.equal(missingIdRec.status, 'failed');

    // Render build_failed terminal status maps to failed and scrubs token from error bodies
    const failedRec = await deployMod.executeDeployment(
      {
        projectId,
        target: 'render',
        projectName: 'My Store App',
        apiToken: renderToken,
        serviceId: 'srv-carmen-fail',
      },
      async (url, init) => {
        if (url.endsWith('/services/srv-carmen-fail')) {
          return new Response(
            JSON.stringify({
              id: 'srv-carmen-fail',
              type: 'static_site',
              serviceDetails: { url: 'https://fail-app.onrender.com' },
            }),
            { status: 200 }
          );
        }
        if (init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'dep-fail-01', status: 'created' }), { status: 201 });
        }
        return new Response(JSON.stringify({ id: 'dep-fail-01', status: 'build_failed' }), { status: 200 });
      },
      { pollIntervalMs: 1, pollTimeoutMs: 500 }
    );
    assert.equal(failedRec.status, 'failed');
    assert.equal(failedRec.deploymentUrl, null);
  });

  it('stores and retrieves Render and other deploy tokens encrypted via AES-256-GCM vault', async () => {
    const ownerRow = await dbMod.asyncDb.get<{ user_id: string }>('SELECT user_id FROM projects WHERE id = ?', projectId);
    assert.ok(ownerRow?.user_id);
    const uid = ownerRow.user_id;
    const rawRenderToken = 'rnd_vault_encrypted_secret_987654321';

    await deployMod.saveUserDeployTokenAsync(uid, 'render', rawRenderToken);
    const dbRow = await dbMod.asyncDb.get<{ encrypted_token: string; token_last4: string }>(
      'SELECT encrypted_token, token_last4 FROM user_deploy_tokens WHERE user_id = ? AND target = ?',
      uid,
      'render'
    );
    assert.ok(dbRow);
    assert.ok(dbRow.encrypted_token.startsWith('v3:'));
    assert.equal(dbRow.encrypted_token.includes(rawRenderToken), false);
    assert.equal(dbRow.token_last4, '4321');

    const decrypted = await deployMod.getUserDeployTokenAsync(uid, 'render');
    assert.equal(decrypted, rawRenderToken);

    const listed = await deployMod.listUserDeployTokensAsync(uid);
    const renderEntry = listed.find((entry) => entry.target === 'render');
    assert.ok(renderEntry);
    assert.equal(renderEntry.configured, true);
    assert.equal(renderEntry.maskedToken, '••••4321');
    assert.equal(JSON.stringify(listed).includes(rawRenderToken), false);

    await deployMod.deleteUserDeployTokenAsync(uid, 'render');
    assert.equal(await deployMod.getUserDeployTokenAsync(uid, 'render'), null);
  });
});


