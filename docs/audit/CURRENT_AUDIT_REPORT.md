# CARMEN — Current Engineering Audit Report

**Repository:** `https://github.com/randyponampi73-cpu/Carmen1.git`  
**Branch:** `main`  
**Audit Baseline Commit:** `75d60b327aacbe4bf391f8e15864e62bbd238d01`  
**Audit Scope:** Full forensic re-audit (318 baseline tracked files + 4 new modules = 322 files), verification & remediation of F-001..F-008, live PostgreSQL 16 integration verification, and live production Docker + default-deny seccomp + Chromium runtime verification.

---

## 1. Executive Summary

`[FAKTA]` Audit forensik menyeluruh pada `HEAD = 75d60b327aacbe4bf391f8e15864e62bbd238d01` mengonfirmasi dan memperbaiki seluruh 8 target prioritas (`F-001`..`F-008`) beserta temuan tambahan pada SQLite `validateSqlSchemaSafe` dan `localProviders` cache:

| Priority | ID | Finding | Status After Remediation |
|---|---|---|---|
| **P0** | `F-001` | `playwright-core` berada di `devDependencies` sementara `Dockerfile` menjalankan `npm ci --omit=dev` dan `browserVerifier.ts` mengimpor statis `playwright-core` (startup crash di Docker production) + belum ada binary `chromium` di runner image | **FIXED & VERIFIED LIVE** (`playwright-core` -> `dependencies`, lazy dynamic import, `chromium` + `CHROMIUM_PATH=/usr/bin/chromium` di `Dockerfile`, live `docker build` + `/api/health` + `verify-browser` PASS) |
| **P0** | `F-002` | Regex comment-stripping sebelum string-literal tokenization pada `validateTenantQuerySql` (PG) dan `validateSqlSchemaSafe` (SQLite) dapat dilewati payload `SELECT '--' AS marker FROM public.users;` & `SELECT '--'; ATTACH DATABASE ...` | **FIXED & VERIFIED LIVE** (single-pass `server/db/sqlLexer.ts` + token-stream validator + optional `CARMEN_PG_TENANT_ROLE` `SET LOCAL ROLE`, verified live di PostgreSQL 16) |
| **P1** | `F-003` | `pg_advisory_xact_lock` error ditelan oleh `try/catch` di `server/providers/sharedQuota.ts` (merusak transaksi PG `25P02` & membuka celah race condition global quota) | **FIXED & VERIFIED LIVE** (fail-closed tanpa menelan error lock + guard semua global caps di atomic `UPDATE`, verified live 20 concurrent calls -> tepat 5 grants di PostgreSQL 16) |
| **P2** | `F-004` | `docker/seccomp-unshare.json` menggunakan `defaultAction: SCMP_ACT_ALLOW` (denylist) | **FIXED & VERIFIED LIVE** (diupgrade ke least-privilege `defaultAction: SCMP_ACT_ERRNO` allowlist; diverifikasi live dengan `docker run --security-opt seccomp=./docker/seccomp-unshare.json --cap-drop ALL`) |
| **P2** | `F-005` | Cache `discoveredCapabilities` di `CoarenaAdapter` hanya di-key dengan `modelId` (mencampur capability antar `baseUrl`/`providerKeyId`) + fallback lintas-endpoint di `localProviders.ts` | **FIXED & VERIFIED** (scoped key `${baseUrl}::${providerKeyId}::${modelId}` + regression test multi-endpoint) |
| **P2** | `F-006` | `CodePane.tsx` mengimpor seluruh 81 grammar Monaco (`4,066 kB`), tidak mendispose cursor listener/model tab tertutup, re-render penuh saat kursor bergerak, dan `WorkspaceView` mengimpor modal berat secara eager (`191.6 kB`) | **FIXED & VERIFIED** (`src/lib/monacoSetup.ts` selektif + `CursorStatusBadge` + model/listener disposal + lazy `DeployModal`/`GitModal`/`WorkflowModal`; `WorkspaceView` `-25.4%`, `CodePane` `-11.6%` / `-472 kB`, 63 grammar tak terpakai dihilangkan) |
| **P2/P3** | `F-007` | `server.ts` berukuran 5,992 baris dengan 115 route | **IMPROVED INCREMENTALLY** (ekstraksi `server/routes/systemRoutes.ts` & `server/routes/deploymentRoutes.ts` dengan backward compatibility 100%) |
| **P3** | `F-008` | Dokumen audit `docs/audit/*` masih merujuk commit lama `c610408`, 75 skills, 201 unit tests, dan PostgreSQL belum terverifikasi | **FIXED & SYNCHRONIZED** |

---

## 2. Architecture & Runtime State (Verified Facts)

- **`[FAKTA]` Stack:** Express 4 (`server.ts` + `server/routes/*`), React 19 + Vite 8 + Tailwind CSS v4 + Monaco Editor 0.57 (`src/`), TypeScript 6 (`tsc --noEmit`), Node.js `>=22.0.0` (`node:sqlite` + `pg` + `playwright-core` + optional `ioredis`).
- **`[FAKTA]` Dual Database Verified Live:** SQLite (`node:sqlite`) default dan PostgreSQL 16 (`pg`, migrasi berversi, rollback, tenant schema isolation, `CARMEN_PG_TENANT_ROLE`, dan `pg_advisory_xact_lock` concurrency) keduanya lulus verifikasi nyata.
- **`[FAKTA]` AI Providers Preserved:** Seluruh 9 provider tetap utuh (Gemini, Groq, OpenRouter, Coarena, OpenAI, Anthropic, Ollama, LM Studio, Custom OpenAI-compatible).
- **`[FAKTA]` Skills, MCP, Browser Verification & Sandbox:** 71 built-in Grade-A skills (`skills/`), 23 canonical tools (termasuk `verify_browser`), MCP stdio/HTTP client, Docker + Linux namespace sandbox, dan default-deny seccomp profile (`docker/seccomp-unshare.json`).

---

## 3. Verification Boundaries (Strict Honesty)

- **`[FAKTA]` Verified Live in VM:** `typecheck`, `lint`, `build`, seluruh 10 suite `npm test` (337 tests), `test:postgres` LIVE melawan container `postgres:16-alpine` (11/11 PASS, 0 skipped), `test:e2e` Playwright + Chromium (6/6 PASS), serta live `docker build` + `docker run --cap-drop ALL --security-opt seccomp=./docker/seccomp-unshare.json` (`/api/health`, `/api/ready`, `git`, dan `verify-browser` Chromium PASS).
- **`[UNVERIFIED]`:** Live Redis server (`REDIS_URL`), live external AI provider API calls (memerlukan API key live), live GitHub.com push/PR, live cloud deploy tokens (Vercel/Netlify/Cloudflare), dan live Caddy ACME TLS di domain publik.
