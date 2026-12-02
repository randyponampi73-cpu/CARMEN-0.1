# CARMEN — Current Engineering Audit Report

**Repository:** `https://github.com/randyponampi73-cpu/Carmen1.git`  
**Branch:** `main`  
**Audit Baseline Commit:** `85b841090b561bfead32910e18a8a8d76cc3e3df`  
**Audit Scope:** Full forensic audit & remediation (322 baseline tracked files → 320 tracked files after verified safe cleanup of 2 non-runtime raw paste artifacts), verification & remediation of `C-01`..`C-10`, live PostgreSQL 16.15 integration verification, real Chromium E2E verification, and live production Docker + default-deny seccomp verification.

---

## 1. Executive Summary

`[FAKTA]` Audit forensik menyeluruh pada `HEAD = 85b841090b561bfead32910e18a8a8d76cc3e3df` memverifikasi, memperbaiki, dan menguji regresi seluruh 10 target wajib (`C-01`..`C-10`) serta membersihkan 2 file sampah non-runtime tanpa mengurangi fitur, provider, skill, tool, maupun data yang berfungsi:

| Priority | ID | Finding / Audit Target | Status After Remediation |
|---|---|---|---|
| **P1** | `C-01` | Headless Chromium di `server/runtime/browserVerifier.ts` mewarisi penuh `process.env` (secret platform, `DATABASE_URL`, provider keys) dan memaksa `--no-sandbox` | **FIXED & VERIFIED LIVE** (`buildIsolatedChromiumEnv` allowlist ketat, `buildHardenedChromiumArgs` tanpa `--no-sandbox` secara default + proxy blackhole `--proxy-server=http://127.0.0.1:1`, profile dir ephemeral `os.tmpdir()` dibersihkan di `finally`, sandbox native Chromium diverifikasi aktif + fallback terkontrol) |
| **P1** | `C-02` | Proxy backend browser verifier di `server/runtime/browserVerifier.ts` diam-diam memotong payload request `> 512 KB` dan response `> 2 MB` lalu mengembalikan JSON terpotong sebagai HTTP `200` | **FIXED & VERIFIED** (`proxyBackendApiRequestWithLimits`: fail-closed eksplisit `413 PAYLOAD_TOO_LARGE`, `502 UPSTREAM_RESPONSE_TOO_LARGE`, `504 UPSTREAM_TIMEOUT`, cleanup `req`/`proxyReq`/`up` saat abort) |
| **P1** | `C-03` | `checkUserStorageQuota()` di `server.ts` hanya menjumlahkan `project_files` di DB (mengabaikan aset biner di disk dari `import-zip`), `POST /api/projects/:id/duplicate` memakai `LENGTH(content)` (karakter bukan byte) & tidak menyalin aset biner, serta rentan TOCTOU pada penulisan konkuren | **FIXED & VERIFIED** (`measureBinaryAssetBytes` + `copyBinaryAssets` di `server/runtime/sandbox.ts`, `OCTET_LENGTH` + aset biner di `checkUserStorageQuota` & `duplicate`, `withUserStorageLock` serialisasi per-user di `projects`/`import-zip`/`duplicate`/`files`/`import-github`) |
| **P1** | `C-04` | Lease eksekusi workflow (`activeWorkflowExecutions` di `server/agent/workflowEngine.ts`) hanya in-memory — tidak terkoordinasi lintas-instance, tanpa heartbeat, TTL, atau recovery stale lease setelah crash | **FIXED & VERIFIED LIVE** (tabel DB `workflow_execution_leases` via migrasi `014_workflow_execution_leases` di SQLite & PostgreSQL 16, atomic `INSERT ... ON CONFLICT DO NOTHING`, heartbeat `.unref()`, owner-fenced release, auto-reclaim lease kadaluarsa) |
| **P1** | `C-05` | Pengecualian `host.docker.internal` di `server/security.ts` melewati pemeriksaan loopback tanpa membatasi IP tujuan (mengizinkan IP publik/CGNAT/`0.0.0.0`/IPv6 publik jika DNS dimanipulasi) | **FIXED & VERIFIED** (`isAllowedDockerHostGatewayIp`: hanya mengizinkan loopback, RFC1918 private gateway, atau pin eksplisit `CARMEN_DOCKER_HOST_GATEWAY_IP`; memblokir publik/CGNAT/metadata/`0.0.0.0`/multicast) |
| **P2** | `C-06` | `verifyProjectInBrowserAsync` tidak menampilkan check `WARN` eksplisit saat request eksternal diblokir oleh isolasi verifier dan belum memiliki interactive smoke check aman | **FIXED & VERIFIED LIVE** (check `external_dependencies` (`PASS`/`WARN`) + `interactive_smoke` terbatas pada tombol/input non-destruktif yang menangkap uncaught `pageerror` tanpa mengklaim full business E2E) |
| **P2** | `C-07` | Audit dependency & advisory (`npm audit --json`) | **VERIFIED** (`0` critical, `0` high, `0` moderate, `2` low transitive pada `dompurify <=3.4.16` via `monaco-editor@0.57.0` yang membutuhkan SemVer major `0.58.0` — dicatat eksplisit, tidak di-force upgrade tanpa uji kompatibilitas penuh; 0 unused runtime dependencies) |
| **P2** | `C-08` | Tenant schema PostgreSQL di `server/db/postgres.ts` & `postgres-schema.sql` belum mencabut privilege `PUBLIC` pada skema tenant, belum mengatur default privileges untuk `CARMEN_PG_TENANT_ROLE`, dan belum menyediakan mode fail-closed `CARMEN_PG_REQUIRE_TENANT_ROLE=1` | **FIXED & VERIFIED LIVE** (`REVOKE ALL ON SCHEMA "tenant_..." FROM PUBLIC` tanpa menyentuh `public`, `ALTER DEFAULT PRIVILEGES` untuk `CARMEN_PG_TENANT_ROLE`, fail-closed `CARMEN_PG_REQUIRE_TENANT_ROLE=1`, diverifikasi live di PostgreSQL 16.15) |
| **P2** | `C-09` | Konsistensi runtime Node.js 22 di `package.json`, `Dockerfile`, `.github/workflows/ci.yml`, dan verifikasi live container produksi | **VERIFIED LIVE** (Node `v22.23.5` konsisten di seluruh konfigurasi & image Docker; `docker build` + `--cap-drop ALL` + `seccomp=./docker/seccomp-unshare.json` PASS, `UID=1000 node`, 71 skills, Chromium terpasang, `/api/health` & `/api/ready` OK) |
| **P3** | `C-10` | Dokumen `docs/audit/CURRENT_AUDIT_REPORT.md`, `CURRENT_VERIFICATION.md`, dan `CURRENT_FILE_INVENTORY.md` masih merujuk commit lama `75d60b3` dan jumlah test lama (`221` unit / `337` total) | **FIXED & SYNCHRONIZED** (diselaraskan dengan HEAD `85b8410`, 320 file aktif setelah cleanup aman 2 file paste mentah, dan hasil aktual `373/373` unique tests PASS) |

---

## 2. Architecture & Runtime State (Verified Facts)

- **`[FAKTA]` Stack:** Express 4 (`server.ts` + `server/routes/*`), React 19 + Vite 8 + Tailwind CSS v4 + Monaco Editor 0.57 (`src/`), TypeScript 6 (`tsc --noEmit`), Node.js `v22.23.5` (`>=22.0.0`, `node:sqlite`, `pg`, `playwright-core`, optional `ioredis`).
- **`[FAKTA]` Dual Database Verified Live:** SQLite (`node:sqlite`, 14 migrasi berversi `001..014`) dan PostgreSQL 16.15 (`pg`, 14 migrasi berversi `001..014`, rollback, tenant schema `REVOKE PUBLIC` isolation, `CARMEN_PG_TENANT_ROLE`, `workflow_execution_leases`, dan `pg_advisory_xact_lock`) keduanya lulus verifikasi nyata.
- **`[FAKTA]` AI Providers Preserved:** Seluruh 9 provider tetap utuh (Gemini, Groq, OpenRouter, Coarena, OpenAI, Anthropic, Ollama, LM Studio, Custom OpenAI-compatible).
- **`[FAKTA]` Skills, MCP, Browser Verification & Sandbox:** 71 built-in skills (`skills/`), 23 canonical tools (termasuk `verify_browser`), MCP stdio/HTTP client, Docker + Linux namespace sandbox, dan default-deny seccomp profile (`docker/seccomp-unshare.json`).
- **`[FAKTA]` Safe Repository Cleanup:** Dihapus tepat 2 file paste mentah non-runtime tanpa ekstensi (`docs/aistudio/Paste_November_18__2026_-_8_58PM_d567f821` dan `docs/aistudio/Paste_November_26__2026_-_11_53PM_008546e2`, total `53,043` byte) dengan 0 referensi runtime/build/test. Seluruh PDF referensi (`PRD_CARMEN_bcc157dc.pdf`, `projectTemplates_d780dba2.pdf`), `metadata.json`, `public/logos/*`, `docs/archive/*`, dan seluruh fitur aktif dipertahankan 100%.

---

## 3. Verification Boundaries (Strict Honesty)

- **`[FAKTA]` Verified Live in VM:** `typecheck`, `lint`, `build`, seluruh 10 suite `npm test` (`361/361` PASS), `test:postgres` LIVE melawan PostgreSQL 16.15 (`16/16` PASS: 10 unit + 6 live integration, 0 skipped), `test:e2e` Playwright + Chromium (`6/6` PASS), serta live `docker build` + `docker run --cap-drop ALL --security-opt seccomp=./docker/seccomp-unshare.json` (`UID=1000 node`, Node `v22.23.5`, `/usr/bin/chromium`, 71 skills, `/api/health`, `/api/ready` PASS). Total: **373/373 unique verified tests PASS (0 failed, 0 skipped)**.
- **`[BELUM DAPAT DIVERIFIKASI]`:** Live Redis server (`REDIS_URL` tidak tersedia di VM), panggilan API live ke provider AI eksternal (memerlukan API key/daemon lokal live), live GitHub.com remote push/PR dari aplikasi, live token cloud deploy (Vercel/Netlify/Cloudflare Pages), dan live provisioning sertifikat Caddy ACME TLS di domain publik.
