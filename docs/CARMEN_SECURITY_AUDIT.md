# CARMEN — Security Audit Report

**Audit Date:** `2026-12-06`  
**Scope:** Full verification of existing security controls before & after structural refactoring + `npm audit` dependency scan + runtime adapter & local AI threat review.

---

## 1. Security Control Preservation Matrix

`[FAKTA]` Tidak ada satu pun kontrol keamanan yang dihapus atau dilemahkan selama refactoring backend (`server.ts` -> `server/middleware/*`, `server/services/*`, `server/routes/*`, `server/security/*`, `server/agent/*`) maupun redesign frontend:

| Security Control | Primary Implementation | Verification Evidence | Status |
|---|---|---|---|
| **SSRF, DNS Rebinding & Redirect Pinning** | `server/security/ssrf.ts` (re-exported via `server/security.ts`: `validateCustomBaseUrl`, `validateLocalProviderUrl`, `validatePublicWebUrl`, `resolveAndValidateOutboundUrl`, `safeOutboundFetch`, `isAllowedDockerHostGatewayIp`) | `server/security.test.ts`, `server/security.adversarial.test.ts`, `server/agent/webTools.adversarial.test.ts`, `server/runtime/runtimeAdapter.test.ts` | `[FAKTA]` PASS |
| **Path Traversal & Workspace Confinement** | `server/security/paths.ts` & `server/security/tokens.ts` (`normalizeProjectPath`, `validateTenantWorkspacePath`, `isSensitiveHostResourcePath`, `validateRawPreviewRequestUrl`) | `server/security.test.ts`, `server/api.integration.test.ts` (raw TCP & fetch traversal checks) | `[FAKTA]` PASS |
| **Preview Bridge Isolation (P0)** | `server.ts:66-74,97-111`, `server/routes/previewRoutes.ts`, `server/security/tokens.ts`, `src/lib/previewState.ts`, `src/components/workspace/PreviewPane.tsx` | `src/lib/previewState.test.ts`, `src/lib/previewCapture.adversarial.test.ts`, `server/api.integration.test.ts` (Test 31), Chromium E2E Scenario 6 | `[FAKTA]` PASS |
| **BYOK Vault & Secret Redaction** | `server/security/vault.ts` (AES-256-GCM + key rotation), `server/security/redaction.ts` (`scrubSecrets`), `src/lib/localKeyVault.ts` (WebCrypto AES-256-GCM + IndexedDB, zero plaintext `localStorage`) | `src/lib/localKeyVault.test.ts`, `server/security.test.ts`, Chromium E2E Scenarios 2, 3, 4 | `[FAKTA]` PASS |
| **Authentication, Sessions & CSRF** | `server/middleware/auth.ts` (`requireAuth`, `requireProjectOwner`, `csrfOriginCheck`), `server/security/vault.ts` (`hashPasswordAsync` scrypt), `server/security/csrf.ts` (`evaluateCsrfOrigin`), `server/middleware/rateLimiter.ts` (login failure throttle, category limits) | `server/api.integration.test.ts` (Tests 27, 29, 32 — all 12 reverse-proxy & attack CSRF scenarios), `server/concurrency.test.ts` | `[FAKTA]` PASS |
| **OS-Level Sandbox & Browser Verifier Isolation** | `server/runtime/isolation.ts`, `server/runtime/sandbox.ts`, `server/runtime/browserVerifier.ts` (`buildIsolatedChromiumEnv`, `buildHardenedChromiumArgs`, `proxyBackendApiRequestWithLimits`), `docker/seccomp-unshare.json` | `server/runtime/isolation.test.ts`, `server/runtime/browserVerifier.test.ts` | `[FAKTA]` PASS |
| **SQL Injection & Tenant DB Isolation** | Parameterized SQL across `server/db/*`, `server/db/postgres.ts` (`validateTenantQuerySql`, `REVOKE ALL ON SCHEMA ... FROM PUBLIC`, `CARMEN_PG_TENANT_ROLE`), `server/security/tokens.ts` (`validateSqlSchemaSafe`) | `server/db/postgres.test.ts` (12/12 PASS), `server/security.adversarial.test.ts` | `[FAKTA]` Unit/Adversarial PASS; live PG server `[BELUM DIVERIFIKASI]` |
| **Remote Runtime Adapter SSRF Guard (New)** | `server/runtime/runtimeAdapter.ts` (`RemoteRuntimeAdapter` validates HTTPS via `validateCustomBaseUrl`, calls `safeOutboundFetch`, scrubs auth tokens on error, fails closed when unconfigured) | `server/runtime/runtimeAdapter.test.ts` (4/4 PASS) | `[FAKTA]` PASS |
| **MCP Stdio & Git CLI Confinement** | `server/mcp/client.ts`, `server/git/gitService.ts` (`execFile` zero shell interpolation, `core.hooksPath=/dev/null`, `protocol.file.allow=never`, `.env*` excluded from commits) | `server/mcp/mcp.test.ts`, `server/mcp/mcp.adversarial.test.ts`, `server/git/gitService.test.ts` | `[FAKTA]` PASS |

---

## 2. Active Dependency Advisories (`npm audit`, Checked `2026-12-06`)

### SEC-DEP-01 — Transitive `dompurify <=3.4.18` Advisory via `monaco-editor@0.58.0`
- **Severity:** High / Moderate (2 transitive advisories: `GHSA-qm7q-q8h9-jg8q`, `GHSA-hrxw-jjj6-2g2j`)
- **File:** `package.json:47` (`"monaco-editor": "0.58.0"`), `package-lock.json`
- **Evidence:** `[FAKTA]` Output aktual `npm audit --omit=dev`: `dompurify <=3.4.18` (SAFE_FOR_TEMPLATES bypass on nested `<form>` reparsing), ditarik secara transitif oleh `monaco-editor >=0.54.0-dev-20250909`. `npm audit fix --force` akan menurunkan versi ke `monaco-editor@0.53.0` (breaking downgrade).
- **Impact:** `[ANALISIS]` Risiko terbatas pada rendering hover/markdown internal Monaco Editor dengan `SAFE_FOR_TEMPLATES`; tidak memengaruhi preview sandbox CARMEN atau backend API. Tidak dilakukan downgrade paksa (`--force`) karena akan memutus kompatibilitas Monaco 0.58.
- **Recommendation:** Pantau rilis upstream `monaco-editor` berikutnya yang menaikkan `dompurify >= 3.4.19` atau gunakan `overrides` hanya setelah uji kompatibilitas E2E penuh.
- **Status:** `[FAKTA]` **OPEN / UPSTREAM TRACKED**

### SEC-DEP-02 — Dev-Only Transitive `minimatch 11.0.6 - 11.0.9` Advisory
- **Severity:** Low (`GHSA-3924-r96c-gp9w`)
- **Evidence:** `[FAKTA]` Output aktual `npm audit` (tidak muncul di `npm audit --omit=dev`; hanya devDependency lint/tooling).
- **Recommendation:** Perbarui lockfile devDependency secara terpisah (`npm audit fix`) pada pemeliharaan rutin.
- **Status:** `[FAKTA]` **OPEN / LOW (DEV-ONLY)**

---

## 3. Unverified Security Boundaries (`[BELUM DIVERIFIKASI]`)

- `[BELUM DIVERIFIKASI]` Live PostgreSQL 16 role privilege enforcement (`CARMEN_PG_TENANT_ROLE` & `CARMEN_PG_REQUIRE_TENANT_ROLE=1`) di VM ini karena tidak tersedia instance PostgreSQL aktif (6 live integration tests skipped; 12 unit/SQL-validator tests PASS).
- `[BELUM DIVERIFIKASI]` Live Redis TLS & distributed multi-instance rate limiting (`REDIS_URL` tidak tersedia di VM).
- `[BELUM DIVERIFIKASI]` Live Docker production container smoke check dengan `--cap-drop ALL` dan `docker/seccomp-unshare.json` pada turn ini (dikonfigurasi dan diuji pada CI Gate 10).
- `[BELUM DIVERIFIKASI]` Live browser-to-localhost HTTPS->Ollama CORS & Private Network Access di Safari/macOS dan perangkat fisik mobile.
