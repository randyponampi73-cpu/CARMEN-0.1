# CARMEN — Test & Verification Report

**Date:** `2026-12-06`  
**Node.js:** `v22.23.5` | **npm:** `12.2.2` | **Browser E2E:** `/usr/bin/google-chrome` (`playwright-core`)  
**Baseline Commit:** `ee01223` (`main`)

---

## 1. Baseline vs. Post-Refactoring Comparison

| Gate / Suite | Command | Baseline (`ee01223`) | Post-Refactoring | Status |
|---|---|---|---|---|
| **TypeScript Typecheck** | `npm run typecheck` | PASS (0 errors) | PASS (0 errors) | `[FAKTA]` PASS |
| **ESLint** | `npm run lint` | PASS (0 errors, 0 warnings) | PASS (0 errors, 0 warnings) | `[FAKTA]` PASS |
| **Production Frontend Build** | `npm run build` | PASS (`3,441` modules, `9.21s`) | PASS (`3,460` modules, `10.80s`) | `[FAKTA]` PASS |
| **Static Cycle Check** | Python import graph scan | `2` circular chains (`106` files) | **`0` circular chains** (`153` files) | `[FAKTA]` PASS |
| **Unit Suite** | `npm run test:unit` | `263/263` PASS | **`267/267` PASS** (+4 `runtimeAdapter.test.ts`) | `[FAKTA]` PASS |
| **Skills Suite** | `npm run test:skills` | `20/20` PASS | `20/20` PASS | `[FAKTA]` PASS |
| **Security Adversarial Suite** | `npm run test:security` | `27/27` PASS | `27/27` PASS | `[FAKTA]` PASS |
| **Git Suite** | `npm run test:git` | `7/7` PASS | `7/7` PASS | `[FAKTA]` PASS |
| **Benchmark Suite** | `npm run test:benchmark` | `2/2` PASS | `2/2` PASS | `[FAKTA]` PASS |
| **Competitive Suite** | `npm run test:competitive` | `21/21` PASS | `21/21` PASS | `[FAKTA]` PASS |
| **Reliability Suite** | `npm run test:reliability` | `3/3` PASS | `3/3` PASS | `[FAKTA]` PASS |
| **Concurrency Suite** | `npm run test:concurrency` | `7/7` PASS | `7/7` PASS | `[FAKTA]` PASS |
| **HTTP API Integration Suite** | `npm run test:integration` | `36/36` PASS | `36/36` PASS | `[FAKTA]` PASS |
| **Enterprise Acceptance Suite** | `npm run test:acceptance` | `2/2` PASS | `2/2` PASS | `[FAKTA]` PASS |
| **All `npm test` Combined** | `npm test` | `388/388` PASS (0 fail, 0 skip) | **`392/392` PASS** (0 fail, 0 skip) | `[FAKTA]` PASS |
| **PostgreSQL Suite** | `npm run test:postgres` | `12` PASS, `6` SKIP (no live PG) | `12` PASS, `6` SKIP (no live PG) | `[FAKTA]` PARTIAL (unit PASS / live PG `[BELUM DIVERIFIKASI]`) |
| **Playwright Chromium E2E** | `CHROMIUM_PATH=/usr/bin/google-chrome npm run test:e2e` | `6/6` PASS (`34.6s`) | **`7/7` PASS** (`43.1s`, +Scenario 7 Mobile 390px + Design System + OfflineBanner; post-Wave-3 re-verified) | `[FAKTA]` PASS |
| **Dependency Audit** | `npm audit` | 3 advisories (1 low `minimatch`, 1 mod + 1 high `dompurify` via `monaco-editor@0.58.0`) | 3 advisories (unchanged; upstream Monaco transitive — no `--force` downgrade) | `[FAKTA]` TRACKED |

> **Unique Verified Passing Tests (no double counting of `postgres.test.ts`):** `392` (`npm test`) + `7` (`test:e2e`) = **`399/399` PASS (0 failed)**.

---

## 2. E2E Scenarios Verified Live in Real Headless Chromium (Post-Wave-3 Run)

1. **Scenario 1:** Auth fail-closed UI, canonical Obsidian/Crimson design tokens (`--bg: #0e0f11`, `--accent: #c8324b`), negative login handling, registration, session reload persistence — **PASS (`4.5s`)**.
2. **Scenario 2:** Encrypted Local-Only API key vault (WebCrypto AES-256-GCM + IndexedDB), zero plaintext `localStorage`, reload decryption, deletion (verifying modular `ProvidersTab` + `ProviderKeyModal`) — **PASS (`7.6s`)**.
3. **Scenario 3:** Unsupported browser without IndexedDB/WebCrypto fallback to ephemeral memory with warning — **PASS (`5.0s`)**.
4. **Scenario 4:** IndexedDB persistence failure surfaces error alert, keeps modal open, prevents phantom key — **PASS (`4.3s`)**.
5. **Scenario 5:** Workspace Monaco code edit, Save, Live Preview iframe DOM verification, Self-Hosted Docker deploy artifacts, Desktop (`1440×900`) & Mobile (`390×844`) layout (verifying modular `WorkspaceHeader` + `useWorkspaceChat` + `PreviewPane`/`PreviewToolbar`) — **PASS (`6.8s`)**.
6. **Scenario 6 (P0 Security):** Preview iframe bridge blocks all encoded path traversal attacks (`%2e%2e`, `%252e%252e`, `%2f`, `%5c`, `//`) and never sends parent `carmen_session` cookie — **PASS (`4.5s`)**.
7. **Scenario 7 (New — UI/UX & Mobile Responsive):** Verifies upgraded design tokens (`--accent-soft`, `--radius-lg`, `--shadow-sm`), zero horizontal overflow at `390×844` across Home, Projects, Skills, Settings (Providers, Models, Appearance, Account tabs), and live `OfflineBanner` reaction to `offline`/`online` events — **PASS (`4.2s`)**.

---

## 3. Environment-Bounded Unverified Tests (`[BELUM DIVERIFIKASI]`)

- **Live PostgreSQL 16 server integration (`server/db/postgres.integration.test.ts` — 6 tests skipped):** No PostgreSQL server running in this VM (`TEST_POSTGRES_URL` unset). Covered by GitHub Actions CI Gate 8 (`.github/workflows/ci.yml:123-161`).
- **Live Redis server rate limiting & shared quota (`REDIS_URL` unset in VM):** Memory fallback & degraded circuit-breaker paths tested locally; live Redis server `[BELUM DIVERIFIKASI]`.
- **Live external AI provider API calls (Gemini/OpenAI/Anthropic/Groq/OpenRouter/Coarena/Ollama/LM Studio):** Tested via deterministic adapter unit/integration/adversarial suites with mocked transports; live external provider endpoints require user credentials/local daemon (`[BELUM DIVERIFIKASI]`).
- **Live Docker production container smoke check (`Dockerfile`) & Caddy ACME TLS:** Not re-executed during this turn (`[BELUM DIVERIFIKASI]`); covered by CI Gate 10.
- **Physical mobile device testing (iOS Safari / Android Chrome hardware):** Verified in Chromium `390×844` viewport; physical hardware keyboard/notch behavior `[BELUM DIVERIFIKASI]`.
