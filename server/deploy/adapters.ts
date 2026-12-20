import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import type { BuildLogEntry, DeploymentRecord, DeploymentTarget, DeployTokenStatus, ProjectArchitectureInfo } from '../../src/types';
import { asyncDb } from '../db';
import { parseJsonColumn, toIsoTimestamp } from '../db/dialect';
import {
  collectProjectFilesForDistribution,
  isSensitiveExportFilename,
  type CollectedProjectFile,
} from '../export/zipExporter';
import { detectProjectArchitectureAsync } from '../runtime/preview';
import { runtimeManager } from '../runtime/runtimeAdapter';
import { ensureProjectDependenciesInstalled, getWorkspacePaths } from '../runtime/sandbox';
import {
  decryptSecret,
  encryptSecret,
  normalizeProjectPath,
  readResponseTextWithLimit,
  safeOutboundFetch,
  scrubSecrets,
  sha256,
  validateCustomBaseUrl,
} from '../security';

export type RemoteDeploymentTarget = Exclude<DeploymentTarget, 'self-hosted'>;

export const REMOTE_DEPLOYMENT_TARGETS: readonly RemoteDeploymentTarget[] = [
  'vercel',
  'netlify',
  'cloudflare-pages',
  'render',
] as const;

export interface DeployRequest {
  projectId: string;
  target: DeploymentTarget;
  projectName: string;
  apiToken?: string;
  siteId?: string; // Required for Netlify
  accountId?: string; // Required for Cloudflare Pages
  serviceId?: string; // Required for Render
  clearCache?: boolean; // Optional for Render
  teamId?: string; // Optional for Vercel
  production?: boolean;
}

export type DeployFetchFn = (
  url: string,
  init: RequestInit,
  options: { timeoutMs: number; maxRedirects: number; enforceCustomUrlPolicy: boolean }
) => Promise<Response>;

function makeLog(level: BuildLogEntry['level'], message: string): BuildLogEntry {
  return { timestamp: new Date().toISOString(), level, message };
}

function safeParseDeployLogsJson(raw: unknown): BuildLogEntry[] {
  const parsed = parseJsonColumn<unknown>(raw, []);
  return Array.isArray(parsed) ? (parsed as BuildLogEntry[]) : [];
}

export function sanitizeDeploySlug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'carmen-app';
}

export function generateSelfHostedArtifacts(
  projectName: string,
  hasPackageJson: boolean,
  architecture?: Partial<Pick<ProjectArchitectureInfo, 'hasCustomBackend' | 'backendEntry' | 'frontendEntry'>>,
  options?: { packageJsonContent?: string | null }
): Record<string, string> {
  const slug = sanitizeDeploySlug(projectName);
  const rawEntry = architecture?.hasCustomBackend ? architecture.backendEntry || 'server.ts' : null;
  const normalizedEntry = rawEntry ? normalizeProjectPath(rawEntry) : null;
  if (rawEntry && (!normalizedEntry || !/^[a-zA-Z0-9._/-]+$/.test(normalizedEntry))) {
    throw new Error(
      `INVALID_BACKEND_ENTRY: Nama file entry backend "${rawEntry}" mengandung karakter tidak aman untuk build Dockerfile.`
    );
  }
  const backendEntry = normalizedEntry;

  let pkgParsed: { type?: string; scripts?: Record<string, unknown> } | null = null;
  if (options?.packageJsonContent) {
    try {
      pkgParsed = JSON.parse(options.packageJsonContent) as { type?: string; scripts?: Record<string, unknown> };
    } catch {
      pkgParsed = null;
    }
  }

  const hasBuildScript = pkgParsed
    ? Boolean(pkgParsed.scripts && typeof pkgParsed.scripts.build === 'string' && pkgParsed.scripts.build.trim())
    : hasPackageJson;
  const frontendOutDir =
    architecture?.frontendEntry && architecture.frontendEntry.startsWith('client/') ? 'client/dist' : 'dist';

  let dockerfile: string;
  if (backendEntry) {
    // Strategy C: Full-Stack / Custom Node.js Backend (multi-stage build, non-root USER node, ZERO runtime npx)
    const isTsEntry = /\.(?:ts|tsx|mts|cts)$/i.test(backendEntry);
    const outExt = pkgParsed?.type === 'module' || /\.mts$/i.test(backendEntry) ? 'mjs' : 'cjs';
    const compiledRel = `dist-server/server.${outExt}`;
    const formatFlag = outExt === 'mjs' ? '--format=esm' : '--format=cjs';
    const runtimeEntry = isTsEntry ? compiledRel : backendEntry;
    const shellSafeEntry = `'${backendEntry}'`;

    dockerfile = [
      'FROM node:22-alpine AS builder',
      'WORKDIR /app',
      ...(hasPackageJson
        ? [
            'COPY package*.json ./',
            'RUN if [ -f package-lock.json ]; then npm ci --ignore-scripts; else npm install --ignore-scripts; fi',
          ]
        : []),
      'COPY . .',
      'RUN rm -f .env .env.local .env.*.local || true',
      hasBuildScript ? 'RUN npm run build' : 'RUN echo "No frontend build script; keeping static assets"',
      isTsEntry
        ? `RUN if [ -x ./node_modules/.bin/esbuild ]; then ESB=./node_modules/.bin/esbuild; else npm install --no-save --ignore-scripts esbuild && ESB=./node_modules/.bin/esbuild; fi && "$ESB" ${shellSafeEntry} --bundle --platform=node --target=node22 --packages=external ${formatFlag} --outfile=${compiledRel}`
        : `RUN test -f ${shellSafeEntry}`,
      '',
      'FROM node:22-alpine AS runtime',
      'ENV NODE_ENV=production PORT=8080',
      'WORKDIR /app',
      ...(hasPackageJson
        ? [
            'COPY package*.json ./',
            'RUN if [ -f package-lock.json ]; then npm ci --omit=dev --ignore-scripts; else npm install --omit=dev --ignore-scripts; fi',
          ]
        : []),
      'COPY . .',
      'RUN rm -f .env .env.local .env.*.local || true',
      ...(isTsEntry ? [`COPY --from=builder /app/${compiledRel} ./${compiledRel}`] : []),
      ...(hasBuildScript ? [`COPY --from=builder /app/${frontendOutDir} ./${frontendOutDir}`] : []),
      'RUN mkdir -p /app/data && chown -R node:node /app',
      'USER node',
      'EXPOSE 8080',
      'HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch(\'http://127.0.0.1:8080/\').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"',
      `CMD ["node", ${JSON.stringify(runtimeEntry)}]`,
    ].join('\n');
  } else if (hasPackageJson && hasBuildScript) {
    // Strategy B: React / Vite Modular SPA (build production dist/, serve via non-root Nginx, NEVER raw source or npx)
    dockerfile = [
      'FROM node:22-alpine AS builder',
      'WORKDIR /app',
      'COPY package*.json ./',
      'RUN if [ -f package-lock.json ]; then npm ci --ignore-scripts; else npm install --ignore-scripts; fi',
      'COPY . .',
      'RUN rm -f .env .env.local .env.*.local || true',
      'RUN npm run build',
      '',
      'FROM nginxinc/nginx-unprivileged:1.27-alpine',
      'RUN printf "server { listen 8080; root /usr/share/nginx/html; index index.html; location / { try_files \\$uri \\$uri/ /index.html; } }\\n" > /etc/nginx/conf.d/default.conf',
      `COPY --from=builder --chown=nginx:nginx /app/${frontendOutDir} /usr/share/nginx/html`,
      'USER 101',
      'EXPOSE 8080',
      'HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:8080/ >/dev/null 2>&1 || exit 1',
      'CMD ["nginx", "-g", "daemon off;"]',
    ].join('\n');
  } else {
    // Strategy A: Pure Static HTML/CSS/JS served cleanly via unprivileged non-root Nginx
    dockerfile = [
      'FROM nginxinc/nginx-unprivileged:1.27-alpine',
      'COPY --chown=nginx:nginx . /usr/share/nginx/html',
      'RUN rm -rf /usr/share/nginx/html/.env /usr/share/nginx/html/.env.* /usr/share/nginx/html/package*.json /usr/share/nginx/html/Dockerfile /usr/share/nginx/html/docker-compose.yml /usr/share/nginx/html/docker-compose.yaml /usr/share/nginx/html/.dockerignore /usr/share/nginx/html/.gitignore /usr/share/nginx/html/.npmrc /usr/share/nginx/html/.git || true',
      'USER 101',
      'EXPOSE 8080',
      'HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:8080/ >/dev/null 2>&1 || exit 1',
      'CMD ["nginx", "-g", "daemon off;"]',
    ].join('\n');
  }

  const composeLines = [
    'services:',
    `  ${slug}:`,
    '    build: .',
    '    ports:',
    '      - "8080:8080"',
    '    security_opt:',
    '      - "no-new-privileges:true"',
  ];
  if (backendEntry) {
    composeLines.push(
      '    environment:',
      '      NODE_ENV: production',
      '      HOST: 0.0.0.0',
      '      PORT: 8080',
      `      DATABASE_URL: \${DATABASE_URL:-postgresql://\${POSTGRES_USER:-app}:\${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD}@postgres:5432/${slug.replace(/-/g, '_')}}`,
      '    depends_on:',
      '      postgres:',
      '        condition: service_healthy',
      '    volumes:',
      `      - ${slug}_data:/app/data`,
      '    restart: unless-stopped',
      '',
      '  postgres:',
      '    image: postgres:16-alpine',
      '    environment:',
      '      POSTGRES_USER: ${POSTGRES_USER:-app}',
      '      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD}',
      `      POSTGRES_DB: \${POSTGRES_DB:-${slug.replace(/-/g, '_')}}`,
      '    volumes:',
      `      - ${slug}_pgdata:/var/lib/postgresql/data`,
      '    healthcheck:',
      '      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER:-app}"]',
      '      interval: 10s',
      '      timeout: 5s',
      '      retries: 5',
      '    restart: unless-stopped',
      '',
      'volumes:',
      `  ${slug}_data:`,
      `  ${slug}_pgdata:`
    );
  } else {
    composeLines.push('    restart: unless-stopped');
  }
  const compose = composeLines.join('\n');

  return {
    Dockerfile: `${dockerfile}\n`,
    'docker-compose.yml': `${compose}\n`,
    '.dockerignore': 'node_modules\n.git\n.env\n.env.*\ndata\n*.db\n*.sqlite\n',
  };
}

type RawDeploymentRow = {
  id: string;
  project_id: string;
  target: DeploymentTarget;
  status: DeploymentRecord['status'];
  deployment_url: string | null;
  external_id: string | null;
  project_name: string;
  logs_json: unknown;
  created_at: unknown;
};

function mapDeploymentRow(r: RawDeploymentRow): DeploymentRecord {
  return {
    id: r.id,
    projectId: r.project_id,
    target: r.target,
    status: r.status,
    deploymentUrl: r.deployment_url,
    externalId: r.external_id,
    projectName: r.project_name,
    logs: safeParseDeployLogsJson(r.logs_json),
    createdAt: toIsoTimestamp(r.created_at),
  };
}

export async function listProjectDeploymentsAsync(projectId: string): Promise<DeploymentRecord[]> {
  const rows = await asyncDb.all<RawDeploymentRow>(
    `SELECT id, project_id, target, status, deployment_url, external_id, project_name, logs_json, created_at
     FROM deployments
     WHERE project_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT 30`,
    projectId
  );
  return rows.map(mapDeploymentRow);
}

export async function saveUserDeployTokenAsync(
  userId: string,
  target: RemoteDeploymentTarget,
  rawToken: string
): Promise<DeployTokenStatus> {
  const clean = rawToken.trim();
  if (!clean) {
    throw new Error('Token deployment tidak boleh kosong.');
  }
  const encrypted = encryptSecret(clean);
  const last4 = clean.slice(-4);
  const nowIso = new Date().toISOString();
  await asyncDb.run(
    `INSERT INTO user_deploy_tokens (user_id, target, encrypted_token, token_last4, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, target)
     DO UPDATE SET encrypted_token = EXCLUDED.encrypted_token, token_last4 = EXCLUDED.token_last4, updated_at = EXCLUDED.updated_at`,
    userId,
    target,
    encrypted,
    last4,
    nowIso
  );
  return {
    target,
    configured: true,
    maskedToken: `••••${last4}`,
    updatedAt: nowIso,
  };
}

export async function getUserDeployTokenAsync(
  userId: string,
  target: RemoteDeploymentTarget
): Promise<string | null> {
  const row = await asyncDb.get<{ encrypted_token?: string }>(
    'SELECT encrypted_token FROM user_deploy_tokens WHERE user_id = ? AND target = ?',
    userId,
    target
  );
  if (!row?.encrypted_token) return null;
  try {
    return decryptSecret(row.encrypted_token);
  } catch {
    return null;
  }
}

export async function listUserDeployTokensAsync(userId: string): Promise<DeployTokenStatus[]> {
  const rows = await asyncDb.all<{ target: string; token_last4: string; updated_at: unknown }>(
    'SELECT target, token_last4, updated_at FROM user_deploy_tokens WHERE user_id = ?',
    userId
  );
  const byTarget = new Map<string, { last4: string; updatedAt: string }>();
  for (const r of rows) {
    byTarget.set(String(r.target), {
      last4: String(r.token_last4 || ''),
      updatedAt: toIsoTimestamp(r.updated_at),
    });
  }
  return REMOTE_DEPLOYMENT_TARGETS.map((target) => {
    const saved = byTarget.get(target);
    return {
      target,
      configured: Boolean(saved),
      maskedToken: saved ? `••••${saved.last4}` : null,
      updatedAt: saved ? saved.updatedAt : null,
    };
  });
}

export async function deleteUserDeployTokenAsync(
  userId: string,
  target: RemoteDeploymentTarget
): Promise<void> {
  await asyncDb.run(
    'DELETE FROM user_deploy_tokens WHERE user_id = ? AND target = ?',
    userId,
    target
  );
}

export async function getDeploymentByIdAsync(deployId: string): Promise<DeploymentRecord | null> {
  const row = await asyncDb.get<RawDeploymentRow>(
    `SELECT id, project_id, target, status, deployment_url, external_id, project_name, logs_json, created_at
     FROM deployments WHERE id = ?`,
    deployId
  );
  return row ? mapDeploymentRow(row) : null;
}

async function saveDeploymentRecordAsync(record: DeploymentRecord): Promise<void> {
  await asyncDb.run(
    `INSERT INTO deployments (id, project_id, target, status, deployment_url, external_id, project_name, logs_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    record.id,
    record.projectId,
    record.target,
    record.status,
    record.deploymentUrl,
    record.externalId,
    record.projectName,
    JSON.stringify(record.logs),
    record.createdAt
  );
}

export interface DeployExecutionOptions {
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  buildProjectFn?: (projectId: string) => Promise<{ ok: boolean; output: string; builtDir?: string }>;
}

const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_POLL_TIMEOUT_MS = 90_000;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function projectRequiresBuild(packageJsonContent: string | null): boolean {
  if (!packageJsonContent) return false;
  try {
    const parsed = JSON.parse(packageJsonContent) as { scripts?: Record<string, unknown> };
    return Boolean(parsed.scripts && typeof parsed.scripts.build === 'string' && parsed.scripts.build.trim().length > 0);
  } catch {
    return false;
  }
}

export function normalizeSafeDeploymentUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  const check = validateCustomBaseUrl(candidate);
  if (!check.valid || !check.normalized) return null;
  return check.normalized;
}

function isFatalPollStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

function collectBuiltOutputFiles(
  workspaceDir: string,
  preferredOutDirs: string[],
  secretList: string[]
): { outDir: string; files: CollectedProjectFile[] } | null {
  let realWorkspace: string;
  try {
    realWorkspace = fs.realpathSync(workspaceDir);
  } catch {
    realWorkspace = path.resolve(workspaceDir);
  }

  for (const relDir of preferredOutDirs) {
    const absDir = path.resolve(realWorkspace, relDir);
    if (!absDir.startsWith(realWorkspace + path.sep)) continue;
    let dirStat: fs.Stats;
    let realDir: string;
    try {
      dirStat = fs.lstatSync(absDir);
      realDir = fs.realpathSync(absDir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
    if (realDir !== absDir && !realDir.startsWith(realWorkspace + path.sep)) continue;

    const files: CollectedProjectFile[] = [];
    let totalBytes = 0;
    const walk = (curAbs: string, relPrefix: string, depth = 0) => {
      if (depth > 20) return;
      const entries = fs.readdirSync(curAbs, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const entryRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const entryAbs = path.join(curAbs, entry.name);
        if (entry.isDirectory()) {
          walk(entryAbs, entryRel, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const base = entry.name.toLowerCase();
        if (isSensitiveExportFilename(base)) {
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(entryAbs);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 10 * 1024 * 1024) continue;
        if (files.length >= 2000 || totalBytes + stat.size > 64 * 1024 * 1024) continue;
        const buf = fs.readFileSync(entryAbs);
        totalBytes += buf.byteLength;
        const isBinary =
          /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|pdf|zip|gz|br|wasm|exe|dll|so|dylib)$/i.test(
            base
          ) || buf.includes(0);
        if (isBinary) {
          files.push({ path: entryRel, buffer: buf, isBinary: true });
        } else {
          const cleanText = scrubSecrets(buf.toString('utf8'), secretList);
          files.push({
            path: entryRel,
            buffer: Buffer.from(cleanText, 'utf8'),
            isBinary: false,
            textContent: cleanText,
          });
        }
      }
    };
    walk(realDir, '', 0);
    if (files.length > 0) {
      return { outDir: relDir, files };
    }
  }
  return null;
}

/**
 * Executes a real deployment through the selected adapter (Vercel, Netlify, Cloudflare Pages, or Self-Hosted).
 * NEVER fabricates a successful deployment URL if credentials are missing or the remote provider rejects the request.
 * For static cloud targets, rejects custom Node.js backends, builds projects requiring a build inside the sandbox
 * to upload dist/ output, and polls provider deployment status until READY/ERROR (or timeout).
 */
export async function executeDeployment(
  req: DeployRequest,
  fetchFn: DeployFetchFn = (url, init, opts) => safeOutboundFetch(url, init, opts),
  options?: DeployExecutionOptions
): Promise<DeploymentRecord> {
  const deployId = `dep_${crypto.randomUUID().slice(0, 10)}`;
  const createdAt = new Date().toISOString();
  const slug = sanitizeDeploySlug(req.projectName);
  const logs: BuildLogEntry[] = [makeLog('info', `Memulai deployment target=${req.target} untuk "${slug}".`)];
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pollTimeoutMs = options?.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;

  const secretList = req.apiToken ? [req.apiToken] : [];
  let distribution: Awaited<ReturnType<typeof collectProjectFilesForDistribution>>;
  try {
    distribution = await collectProjectFilesForDistribution(req.projectId, secretList);
  } catch {
    distribution = { project: { name: slug, type: 'web', stack: 'Static' }, files: [], hasPackageJson: false, packageJsonContent: null };
  }

  const collectedFiles = distribution.files;
  if (collectedFiles.length === 0) {
    logs.push(makeLog('error', 'Proyek tidak memiliki file aman untuk di-deploy.'));
    const failed: DeploymentRecord = {
      id: deployId,
      projectId: req.projectId,
      target: req.target,
      status: 'failed',
      deploymentUrl: null,
      externalId: null,
      projectName: slug,
      logs,
      createdAt,
    };
    await saveDeploymentRecordAsync(failed);
    return failed;
  }

  try {
    const architecture = await detectProjectArchitectureAsync(req.projectId);

    // 1. SELF-HOSTED DOCKER DEPLOYMENT CONFIG
    if (req.target === 'self-hosted') {
      const artifacts = generateSelfHostedArtifacts(slug, distribution.hasPackageJson, architecture, {
        packageJsonContent: distribution.packageJsonContent,
      });
      const persistedFiles: string[] = [];
      await asyncDb.transaction(async (tx) => {
        for (const [artifactPath, artifactContent] of Object.entries(artifacts)) {
          const existing = await tx.get<{ id: string }>(
            'SELECT id FROM project_files WHERE project_id = ? AND path = ?',
            req.projectId,
            artifactPath
          );
          if (existing) {
            await tx.run(
              'UPDATE project_files SET content = ?, hash = ?, updated_at = ? WHERE id = ?',
              artifactContent,
              sha256(artifactContent),
              createdAt,
              existing.id
            );
          } else {
            await tx.run(
              'INSERT INTO project_files (id, project_id, path, content, hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
              crypto.randomUUID(),
              req.projectId,
              artifactPath,
              artifactContent,
              sha256(artifactContent),
              createdAt
            );
          }
          persistedFiles.push(artifactPath);
        }
      });
      try {
        await runtimeManager.ensureReadyAsync(req.projectId);
      } catch {
        // Non-fatal if sandbox workspace is not yet initialized
      }
      logs.push(
        makeLog('info', `Memvalidasi ${collectedFiles.length} file proyek bersih (tanpa secret/env, arsitektur=${architecture.stackKind}).`),
        makeLog('success', `Konfigurasi self-hosted (${persistedFiles.join(', ')}) siap dan disimpan ke proyek. Unduh ZIP proyek lalu jalankan: docker compose up --build -d`)
      );
      const record: DeploymentRecord = {
        id: deployId,
        projectId: req.projectId,
        target: 'self-hosted',
        status: 'ready',
        deploymentUrl: null,
        externalId: `self-hosted:${slug}`,
        projectName: slug,
        logs,
        createdAt,
      };
      await saveDeploymentRecordAsync(record);
      return record;
    }

    // Reject custom-backend projects on static-only targets (Vercel/Netlify/Cloudflare Pages)
    if (architecture.hasCustomBackend && req.target !== 'render') {
      logs.push(
        makeLog(
          'error',
          `Proyek ini memiliki backend Node.js kustom (${architecture.backendEntry || 'server'}) sehingga tidak dapat di-deploy ke target statis "${req.target}". Gunakan target "Self-Hosted (Docker)" atau "Render" agar backend dan database berjalan penuh.`
        )
      );
      const failed: DeploymentRecord = {
        id: deployId,
        projectId: req.projectId,
        target: req.target,
        status: 'failed',
        deploymentUrl: null,
        externalId: null,
        projectName: slug,
        logs,
        createdAt,
      };
      await saveDeploymentRecordAsync(failed);
      return failed;
    }

    const token = (req.apiToken || '').trim();
    if (!token) {
      logs.push(makeLog('error', `Token API ${req.target} wajib diisi untuk deployment nyata.`));
      const failed: DeploymentRecord = {
        id: deployId,
        projectId: req.projectId,
        target: req.target,
        status: 'failed',
        deploymentUrl: null,
        externalId: null,
        projectName: slug,
        logs,
        createdAt,
      };
      await saveDeploymentRecordAsync(failed);
      return failed;
    }

    // Build inside isolated sandbox when package.json declares a build script (for static upload targets)
    let filesToUpload: CollectedProjectFile[] = collectedFiles;
    if (req.target !== 'render' && distribution.hasPackageJson && projectRequiresBuild(distribution.packageJsonContent)) {
      logs.push(makeLog('info', 'Proyek memerlukan tahap build (scripts.build ditemukan). Menjalankan build di sandbox terisolasi...'));
      let buildResult: { ok: boolean; output: string; builtDir?: string };
      if (options?.buildProjectFn) {
        buildResult = await options.buildProjectFn(req.projectId);
      } else {
        await ensureProjectDependenciesInstalled(req.projectId, {
          includeHostProvided: true,
          includeDevDependencies: true,
        }).catch((depErr) => {
          const msg = scrubSecrets(depErr instanceof Error ? depErr.message : String(depErr), secretList);
          logs.push(makeLog('warn', `Peringatan pra-build instalasi dependensi: ${msg}`));
        });
        const cmdRes = await runtimeManager.runCommandAsync(req.projectId, 'npm run build', { caller: 'deploy' });
        buildResult = { ok: cmdRes.ok, output: cmdRes.output };
      }
      if (!buildResult.ok) {
        const errOut = scrubSecrets(buildResult.output || 'Build gagal tanpa output.', secretList).slice(0, 800);
        logs.push(makeLog('error', `Build proyek di sandbox gagal sebelum unggah: ${errOut}`));
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: req.target,
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      const { workspaceDir } = getWorkspacePaths(req.projectId);
      const preferredOutDirs = buildResult.builtDir
        ? [buildResult.builtDir]
        : architecture.frontendEntry && architecture.frontendEntry.startsWith('client/')
          ? ['client/dist', 'dist', 'build']
          : ['dist', 'build', 'client/dist'];
      const built = collectBuiltOutputFiles(workspaceDir, preferredOutDirs, secretList);
      if (!built || built.files.length === 0) {
        logs.push(
          makeLog(
            'error',
            `Build selesai tetapi direktori output (${preferredOutDirs.join(', ')}) kosong atau tidak ditemukan. Deployment dibatalkan agar tidak mengunggah source mentah.`
          )
        );
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: req.target,
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      filesToUpload = built.files;
      logs.push(makeLog('success', `Build sukses. Mengunggah ${filesToUpload.length} file hasil kompilasi dari "${built.outDir}/".`));
    }
    // 2. VERCEL REAL API (POST /v13/deployments + status polling until READY/ERROR)
    if (req.target === 'vercel') {
      const qs = req.teamId?.trim() ? `?teamId=${encodeURIComponent(req.teamId.trim())}` : '';
      const url = `https://api.vercel.com/v13/deployments${qs}`;
      logs.push(makeLog('info', `Mengunggah ${filesToUpload.length} file ke Vercel API (v13/deployments)...`));

      const res = await fetchFn(
        url,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: slug,
            target: req.production === false ? 'preview' : 'production',
            files: filesToUpload.map((f) => ({
              file: f.path,
              data: f.isBinary ? f.buffer.toString('base64') : f.textContent ?? f.buffer.toString('utf8'),
              encoding: f.isBinary ? 'base64' : 'utf-8',
            })),
            projectSettings: {
              framework: null,
            },
          }),
        },
        { timeoutMs: 30_000, maxRedirects: 2, enforceCustomUrlPolicy: false }
      );

      const text = scrubSecrets(await readResponseTextWithLimit(res, 512 * 1024), secretList);
      if (!res.ok) {
        let detail = text.slice(0, 300);
        try {
          const j = JSON.parse(text) as { error?: { message?: string } };
          if (j.error?.message) detail = j.error.message;
        } catch {
          // keep text
        }
        logs.push(makeLog('error', `Vercel API menolak deployment (HTTP ${res.status}): ${detail}`));
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: 'vercel',
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      const json = JSON.parse(text) as { id?: string; url?: string; readyState?: string };
      let rawDeployUrl: string | null = json.url || null;
      let deployUrl = normalizeSafeDeploymentUrl(rawDeployUrl);
      let readyState = (json.readyState || '').toUpperCase();
      const vercelDeployId = json.id || null;
      let pollFatalError: string | null = null;

      // Poll Vercel deployment status whenever state is non-terminal (QUEUED/INITIALIZING/BUILDING)
      if (vercelDeployId && readyState && readyState !== 'READY' && readyState !== 'ERROR' && readyState !== 'CANCELED') {
        logs.push(makeLog('info', `Deployment Vercel id=${vercelDeployId} berstatus ${readyState}; menunggu hingga READY/ERROR...`));
        const deadline = Date.now() + pollTimeoutMs;
        while (Date.now() < deadline) {
          await sleep(pollIntervalMs);
          try {
            const pollUrl = `https://api.vercel.com/v13/deployments/${encodeURIComponent(vercelDeployId)}${qs}`;
            const pollRes = await fetchFn(
              pollUrl,
              { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
              { timeoutMs: 15_000, maxRedirects: 2, enforceCustomUrlPolicy: false }
            );
            if (!pollRes.ok) {
              await pollRes.body?.cancel().catch(() => {});
              if (isFatalPollStatus(pollRes.status)) {
                pollFatalError = `Vercel polling gagal permanen (HTTP ${pollRes.status}).`;
                break;
              }
              continue;
            }
            const pollText = scrubSecrets(await readResponseTextWithLimit(pollRes, 256 * 1024), secretList);
            const pollJson = JSON.parse(pollText) as { url?: string; readyState?: string; errorMessage?: string };
            if (pollJson.url) {
              rawDeployUrl = pollJson.url;
              deployUrl = normalizeSafeDeploymentUrl(pollJson.url);
            }
            if (pollJson.readyState) {
              readyState = pollJson.readyState.toUpperCase();
            }
            if (readyState === 'READY' || readyState === 'ERROR' || readyState === 'CANCELED') {
              if (pollJson.errorMessage && readyState !== 'READY') {
                logs.push(makeLog('error', `Vercel melaporkan error: ${scrubSecrets(pollJson.errorMessage, secretList)}`));
              }
              break;
            }
          } catch {
            // continue polling
          }
        }
      }

      let finalStatus: DeploymentRecord['status'];
      if (pollFatalError) {
        finalStatus = 'failed';
        logs.push(makeLog('error', pollFatalError));
      } else if (rawDeployUrl && !deployUrl) {
        finalStatus = 'failed';
        logs.push(makeLog('error', 'URL deployment yang dikembalikan Vercel tidak memenuhi kebijakan keamanan HTTPS publik.'));
      } else if (readyState === 'ERROR' || readyState === 'CANCELED') {
        finalStatus = 'failed';
        logs.push(makeLog('error', `Deployment Vercel berakhir dengan status ${readyState}.`));
      } else if (readyState && readyState !== 'READY') {
        finalStatus = 'pending';
        logs.push(
          makeLog(
            'error',
            `Timeout menunggu Vercel READY (status terakhir: ${readyState}). Deployment belum dikonfirmasi siap.`
          )
        );
      } else {
        finalStatus = deployUrl ? 'ready' : 'pending';
        logs.push(makeLog('success', `Vercel mengonfirmasi deployment id=${vercelDeployId || 'unknown'} (${readyState || 'READY'}).`));
      }

      const record: DeploymentRecord = {
        id: deployId,
        projectId: req.projectId,
        target: 'vercel',
        status: finalStatus,
        deploymentUrl: finalStatus === 'failed' ? null : deployUrl,
        externalId: vercelDeployId,
        projectName: slug,
        logs,
        createdAt,
      };
      await saveDeploymentRecordAsync(record);
      return record;
    }

    // 3. NETLIFY REAL API (POST /api/v1/sites/{siteId}/deploys with application/zip + status polling)
    if (req.target === 'netlify') {
      const siteId = (req.siteId || '').trim();
      if (!siteId || siteId === '.' || siteId === '..' || siteId.includes('..') || !/^[a-zA-Z0-9._-]+$/.test(siteId)) {
        logs.push(makeLog('error', 'Netlify Site ID wajib diisi dengan format valid.'));
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: 'netlify',
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      const zip = new JSZip();
      for (const f of filesToUpload) zip.file(f.path, f.buffer);
      const zipBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      logs.push(makeLog('info', `Mengunggah arsip ZIP (${zipBuf.length} byte, ${filesToUpload.length} file) ke Netlify site ${siteId}...`));

      const res = await fetchFn(
        `https://api.netlify.com/api/v1/sites/${encodeURIComponent(siteId)}/deploys`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/zip',
          },
          body: new Uint8Array(zipBuf),
        },
        { timeoutMs: 30_000, maxRedirects: 2, enforceCustomUrlPolicy: false }
      );

      const text = scrubSecrets(await readResponseTextWithLimit(res, 512 * 1024), secretList);
      if (!res.ok) {
        logs.push(makeLog('error', `Netlify API menolak deployment (HTTP ${res.status}): ${text.slice(0, 300)}`));
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: 'netlify',
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      const json = JSON.parse(text) as { id?: string; state?: string; ssl_url?: string; deploy_ssl_url?: string; url?: string; error_message?: string };
      let rawDeployUrl: string | null = json.ssl_url || json.deploy_ssl_url || json.url || null;
      let deployUrl = normalizeSafeDeploymentUrl(rawDeployUrl);
      let state = (json.state || '').toLowerCase();
      const nfDeployId = json.id || null;
      let pollFatalError: string | null = null;

      if (nfDeployId && state && state !== 'ready' && state !== 'error' && state !== 'failed') {
        logs.push(makeLog('info', `Deployment Netlify id=${nfDeployId} berstatus "${state}"; menunggu hingga ready/error...`));
        const deadline = Date.now() + pollTimeoutMs;
        while (Date.now() < deadline) {
          await sleep(pollIntervalMs);
          try {
            const pollRes = await fetchFn(
              `https://api.netlify.com/api/v1/sites/${encodeURIComponent(siteId)}/deploys/${encodeURIComponent(nfDeployId)}`,
              { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
              { timeoutMs: 15_000, maxRedirects: 2, enforceCustomUrlPolicy: false }
            );
            if (!pollRes.ok) {
              await pollRes.body?.cancel().catch(() => {});
              if (isFatalPollStatus(pollRes.status)) {
                pollFatalError = `Netlify polling gagal permanen (HTTP ${pollRes.status}).`;
                break;
              }
              continue;
            }
            const pollText = scrubSecrets(await readResponseTextWithLimit(pollRes, 256 * 1024), secretList);
            const pollJson = JSON.parse(pollText) as { state?: string; ssl_url?: string; deploy_ssl_url?: string; url?: string; error_message?: string };
            const polledRaw = pollJson.ssl_url || pollJson.deploy_ssl_url || pollJson.url || null;
            if (polledRaw) {
              rawDeployUrl = polledRaw;
              deployUrl = normalizeSafeDeploymentUrl(polledRaw);
            }
            if (pollJson.state) state = pollJson.state.toLowerCase();
            if (state === 'ready' || state === 'error' || state === 'failed') {
              if (pollJson.error_message && state !== 'ready') {
                logs.push(makeLog('error', `Netlify melaporkan error: ${scrubSecrets(pollJson.error_message, secretList)}`));
              }
              break;
            }
          } catch {
            // continue polling
          }
        }
      }

      let finalStatus: DeploymentRecord['status'];
      if (pollFatalError) {
        finalStatus = 'failed';
        logs.push(makeLog('error', pollFatalError));
      } else if (rawDeployUrl && !deployUrl) {
        finalStatus = 'failed';
        logs.push(makeLog('error', 'URL deployment yang dikembalikan Netlify tidak memenuhi kebijakan keamanan HTTPS publik.'));
      } else if (state === 'error' || state === 'failed') {
        finalStatus = 'failed';
        logs.push(makeLog('error', `Deployment Netlify gagal (state=${state}).`));
      } else if (state && state !== 'ready') {
        finalStatus = 'pending';
        logs.push(makeLog('error', `Timeout menunggu Netlify ready (status terakhir: ${state}).`));
      } else {
        finalStatus = deployUrl ? 'ready' : 'pending';
        logs.push(makeLog('success', `Netlify mengonfirmasi deploy id=${nfDeployId || 'unknown'} (${state || 'ready'}).`));
      }

      const record: DeploymentRecord = {
        id: deployId,
        projectId: req.projectId,
        target: 'netlify',
        status: finalStatus,
        deploymentUrl: finalStatus === 'failed' ? null : deployUrl,
        externalId: nfDeployId,
        projectName: slug,
        logs,
        createdAt,
      };
      await saveDeploymentRecordAsync(record);
      return record;
    }

    // 4. CLOUDFLARE PAGES REAL API (Verify project + Direct Upload + status polling)
    if (req.target === 'cloudflare-pages') {
      const accountId = (req.accountId || '').trim();
      if (!accountId || !/^[a-fA-F0-9]{16,64}$/.test(accountId)) {
        logs.push(makeLog('error', 'Cloudflare Account ID (hex) wajib diisi.'));
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: 'cloudflare-pages',
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      logs.push(makeLog('info', `Memverifikasi proyek Cloudflare Pages "${slug}" pada akun ${accountId.slice(0, 8)}...`));
      const checkRes = await fetchFn(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(slug)}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
        },
        { timeoutMs: 25_000, maxRedirects: 2, enforceCustomUrlPolicy: false }
      );
      const checkText = scrubSecrets(await readResponseTextWithLimit(checkRes, 512 * 1024), secretList);
      if (!checkRes.ok) {
        logs.push(
          makeLog(
            'error',
            `Cloudflare Pages API menolak permintaan (HTTP ${checkRes.status}): ${checkText.slice(0, 300)}`
          )
        );
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: 'cloudflare-pages',
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      const manifest: Record<string, string> = {};
      const seenHashes = new Set<string>();
      const form = new FormData();
      for (const f of filesToUpload) {
        const hash = crypto.createHash('sha256').update(f.buffer).digest('hex').slice(0, 32);
        manifest[`/${f.path.replace(/^\/+/, '')}`] = hash;
        if (!seenHashes.has(hash)) {
          seenHashes.add(hash);
          form.append(hash, new Blob([new Uint8Array(f.buffer)], { type: 'application/octet-stream' }), f.path);
        }
      }
      form.append('manifest', JSON.stringify(manifest));

      const deployRes = await fetchFn(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(slug)}/deployments`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: form,
        },
        { timeoutMs: 30_000, maxRedirects: 2, enforceCustomUrlPolicy: false }
      );

      const deployText = scrubSecrets(await readResponseTextWithLimit(deployRes, 512 * 1024), secretList);
      if (!deployRes.ok) {
        logs.push(
          makeLog('error', `Cloudflare Pages gagal mengunggah deployment (HTTP ${deployRes.status}): ${deployText.slice(0, 300)}`)
        );
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: 'cloudflare-pages',
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      const json = JSON.parse(deployText) as {
        success?: boolean;
        errors?: Array<{ message?: string }>;
        result?: { id?: string; url?: string; latest_stage?: { name?: string; status?: string } };
      };
      let rawDeployUrl: string | null = json.result?.url || null;
      let deployUrl = normalizeSafeDeploymentUrl(rawDeployUrl);
      const cfDeployId = json.result?.id || null;
      let stageName = (json.result?.latest_stage?.name || '').toLowerCase();
      let stageStatus = (json.result?.latest_stage?.status || '').toLowerCase();
      let pollFatalError: string | null =
        json.success === false
          ? `Cloudflare Pages API melaporkan kegagalan: ${scrubSecrets(json.errors?.[0]?.message || 'success=false', secretList)}`
          : null;

      const isCfDone = () =>
        stageStatus === 'failure' ||
        stageStatus === 'canceled' ||
        (stageStatus === 'success' && (!stageName || stageName === 'deploy'));

      if (!pollFatalError && cfDeployId && stageStatus && !isCfDone()) {
        logs.push(
          makeLog('info', `Deployment Cloudflare id=${cfDeployId} pada tahap ${stageName || 'queued'}:${stageStatus}; menunggu...`)
        );
        const deadline = Date.now() + pollTimeoutMs;
        while (Date.now() < deadline) {
          await sleep(pollIntervalMs);
          try {
            const pollRes = await fetchFn(
              `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(slug)}/deployments/${encodeURIComponent(cfDeployId)}`,
              { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
              { timeoutMs: 15_000, maxRedirects: 2, enforceCustomUrlPolicy: false }
            );
            if (!pollRes.ok) {
              await pollRes.body?.cancel().catch(() => {});
              if (isFatalPollStatus(pollRes.status)) {
                pollFatalError = `Cloudflare Pages polling gagal permanen (HTTP ${pollRes.status}).`;
                break;
              }
              continue;
            }
            const pollText = scrubSecrets(await readResponseTextWithLimit(pollRes, 256 * 1024), secretList);
            const pollJson = JSON.parse(pollText) as {
              success?: boolean;
              result?: { url?: string; latest_stage?: { name?: string; status?: string } };
            };
            if (pollJson.success === false) {
              pollFatalError = 'Cloudflare Pages polling melaporkan success=false.';
              break;
            }
            if (pollJson.result?.url) {
              rawDeployUrl = pollJson.result.url;
              deployUrl = normalizeSafeDeploymentUrl(pollJson.result.url);
            }
            if (pollJson.result?.latest_stage) {
              stageName = (pollJson.result.latest_stage.name || '').toLowerCase();
              stageStatus = (pollJson.result.latest_stage.status || '').toLowerCase();
            }
            if (isCfDone()) break;
          } catch {
            // continue polling
          }
        }
      }

      let finalStatus: DeploymentRecord['status'];
      if (pollFatalError) {
        finalStatus = 'failed';
        logs.push(makeLog('error', pollFatalError));
      } else if (rawDeployUrl && !deployUrl) {
        finalStatus = 'failed';
        logs.push(makeLog('error', 'URL deployment yang dikembalikan Cloudflare Pages tidak memenuhi kebijakan keamanan HTTPS publik.'));
      } else if (stageStatus === 'failure' || stageStatus === 'canceled') {
        finalStatus = 'failed';
        logs.push(makeLog('error', `Deployment Cloudflare Pages gagal (stage=${stageName || 'unknown'}, status=${stageStatus}).`));
      } else if (stageStatus && !isCfDone()) {
        finalStatus = 'pending';
        logs.push(makeLog('error', `Timeout menunggu Cloudflare Pages selesai (tahap terakhir: ${stageName}:${stageStatus}).`));
      } else {
        finalStatus = deployUrl ? 'ready' : 'pending';
        logs.push(makeLog('success', `Cloudflare Pages mengonfirmasi deployment id=${cfDeployId || 'unknown'}.`));
      }

      const record: DeploymentRecord = {
        id: deployId,
        projectId: req.projectId,
        target: 'cloudflare-pages',
        status: finalStatus,
        deploymentUrl: finalStatus === 'failed' ? null : deployUrl,
        externalId: cfDeployId,
        projectName: slug,
        logs,
        createdAt,
      };
      await saveDeploymentRecordAsync(record);
      return record;
    }

    // 5. RENDER REAL API v1 (GET /v1/services/{serviceId} + POST /v1/services/{serviceId}/deploys + status polling)
    // Docs: https://api-docs.render.com/reference/retrieve-service, /create-deploy, /retrieve-deploy
    if (req.target === 'render') {
      const serviceId = (req.serviceId || '').trim();
      if (!serviceId || serviceId.includes('..') || !/^[a-zA-Z0-9_-]{3,80}$/.test(serviceId)) {
        logs.push(makeLog('error', 'Render Service ID wajib diisi dengan format valid (contoh: srv-xxxxxxxx).'));
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: 'render',
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      logs.push(makeLog('info', `Memverifikasi layanan Render "${serviceId}" melalui Render API v1...`));
      const svcRes = await fetchFn(
        `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
        },
        { timeoutMs: 25_000, maxRedirects: 2, enforceCustomUrlPolicy: false }
      );
      const svcText = scrubSecrets(await readResponseTextWithLimit(svcRes, 512 * 1024), secretList);
      if (!svcRes.ok) {
        logs.push(makeLog('error', `Render API menolak verifikasi layanan (HTTP ${svcRes.status}): ${svcText.slice(0, 300)}`));
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: 'render',
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      const svcJson = JSON.parse(svcText) as {
        id?: string;
        name?: string;
        type?: string;
        dashboardUrl?: string;
        serviceDetails?: { url?: string };
      };
      const rawServiceUrl = svcJson.serviceDetails?.url || svcJson.dashboardUrl || null;
      const serviceUrl = normalizeSafeDeploymentUrl(rawServiceUrl);

      logs.push(
        makeLog(
          'info',
          `Layanan Render terverifikasi (${svcJson.name || serviceId}, type=${svcJson.type || 'unknown'}). Memicu deployment baru...`
        )
      );
      const triggerRes = await fetchFn(
        `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/deploys`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            clearCache: req.clearCache ? 'clear' : 'do_not_clear',
            deployMode: 'build_and_deploy',
          }),
        },
        { timeoutMs: 30_000, maxRedirects: 2, enforceCustomUrlPolicy: false }
      );
      const triggerText = scrubSecrets(await readResponseTextWithLimit(triggerRes, 512 * 1024), secretList);
      if (!triggerRes.ok) {
        logs.push(makeLog('error', `Render API gagal memicu deployment (HTTP ${triggerRes.status}): ${triggerText.slice(0, 300)}`));
        const failed: DeploymentRecord = {
          id: deployId,
          projectId: req.projectId,
          target: 'render',
          status: 'failed',
          deploymentUrl: null,
          externalId: null,
          projectName: slug,
          logs,
          createdAt,
        };
        await saveDeploymentRecordAsync(failed);
        return failed;
      }

      const triggerJson = JSON.parse(triggerText) as { id?: string; status?: string };
      const renderDeployId = triggerJson.id || null;
      let renderStatus = (triggerJson.status || '').toLowerCase();
      let pollFatalError: string | null = null;

      const isRenderFailed = (s: string) =>
        s === 'build_failed' || s === 'update_failed' || s === 'pre_deploy_failed' || s === 'canceled' || s === 'deactivated';
      const isRenderTerminal = (s: string) => s === 'live' || isRenderFailed(s);

      if (renderDeployId && renderStatus && !isRenderTerminal(renderStatus)) {
        logs.push(makeLog('info', `Deployment Render id=${renderDeployId} berstatus "${renderStatus}"; memantau hingga live/gagal...`));
        const deadline = Date.now() + pollTimeoutMs;
        while (Date.now() < deadline) {
          await sleep(pollIntervalMs);
          try {
            const pollRes = await fetchFn(
              `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/deploys/${encodeURIComponent(renderDeployId)}`,
              {
                method: 'GET',
                headers: {
                  Authorization: `Bearer ${token}`,
                  Accept: 'application/json',
                },
              },
              { timeoutMs: 15_000, maxRedirects: 2, enforceCustomUrlPolicy: false }
            );
            if (!pollRes.ok) {
              await pollRes.body?.cancel().catch(() => {});
              if (isFatalPollStatus(pollRes.status)) {
                pollFatalError = `Render polling gagal permanen (HTTP ${pollRes.status}).`;
                break;
              }
              continue;
            }
            const pollText = scrubSecrets(await readResponseTextWithLimit(pollRes, 256 * 1024), secretList);
            const pollJson = JSON.parse(pollText) as { status?: string };
            if (pollJson.status) renderStatus = pollJson.status.toLowerCase();
            if (isRenderTerminal(renderStatus)) break;
          } catch {
            // transient poll error; retry until deadline
          }
        }
      }

      let finalStatus: DeploymentRecord['status'];
      if (pollFatalError) {
        finalStatus = 'failed';
        logs.push(makeLog('error', pollFatalError));
      } else if (rawServiceUrl && !serviceUrl) {
        finalStatus = 'failed';
        logs.push(makeLog('error', 'URL layanan yang dikembalikan Render tidak memenuhi kebijakan keamanan HTTPS publik.'));
      } else if (isRenderFailed(renderStatus)) {
        finalStatus = 'failed';
        logs.push(makeLog('error', `Deployment Render gagal (status=${renderStatus}).`));
      } else if (renderStatus && renderStatus !== 'live') {
        finalStatus = 'pending';
        logs.push(makeLog('error', `Timeout menunggu Render live (status terakhir: ${renderStatus}).`));
      } else {
        finalStatus = serviceUrl ? 'ready' : 'pending';
        logs.push(makeLog('success', `Render mengonfirmasi deploy id=${renderDeployId || 'unknown'} (status=${renderStatus || 'live'}).`));
      }

      const record: DeploymentRecord = {
        id: deployId,
        projectId: req.projectId,
        target: 'render',
        status: finalStatus,
        deploymentUrl: finalStatus === 'failed' ? null : serviceUrl,
        externalId: renderDeployId,
        projectName: slug,
        logs,
        createdAt,
      };
      await saveDeploymentRecordAsync(record);
      return record;
    }

    throw new Error(`Target deployment tidak dikenal: ${String(req.target)}`);
  } catch (err) {
    const msg = scrubSecrets(err instanceof Error ? err.message : String(err), secretList);
    logs.push(makeLog('error', `Gagal menghubungi layanan deployment: ${msg}`));
    const failed: DeploymentRecord = {
      id: deployId,
      projectId: req.projectId,
      target: req.target,
      status: 'failed',
      deploymentUrl: null,
      externalId: null,
      projectName: slug,
      logs,
      createdAt,
    };
    await saveDeploymentRecordAsync(failed);
    return failed;
  }
}
