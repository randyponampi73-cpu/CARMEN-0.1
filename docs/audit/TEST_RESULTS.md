# CARMEN — Test & Verification Results (`docs/audit/TEST_RESULTS.md`)

All commands below were executed verbatim in `/home/antigravity/randyponampi73-cpu/Carmen1` (`Node v22.23.5`, `npm 12.2.2`) `[FACT]`.

## 1. Automated Verification Matrix

| Suite / Gate | Exact Command | Exit Code | Total | Passed | Failed | Skipped | Status / Notes |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| TypeScript Check | `npm run typecheck` (`tsc --noEmit`) | `0` | — | — | `0` | `0` | **PASS** |
| ESLint | `npm run lint` (`eslint .`) | `0` | — | — | `0` | `0` | **PASS** (0 errors, 0 warnings) |
| Production Build | `npm run build` (`vite build`) | `0` | — | — | `0` | `0` | **PASS** (`built in 9.22s`; `index-*.js` reduced `786 KB -> 386 KB`) |
| Runtime Cycle Check | Custom AST/ESM import graph check | `0` | — | — | `0` | `0` | **PASS** (`Value-only cycles: 0`) |
| Unit Tests | `npm run test:unit` | `0` | `182` | `182` | `0` | `0` | **PASS** (includes `browserLocalOllama.test.ts` + 14 `masterAudit.regression.test.ts` tests) |
| Skill Engine Tests | `npm run test:skills` | `0` | `19` | `19` | `0` | `0` | **PASS** |
| Security Adversarial | `npm run test:security` | `0` | `25` | `25` | `0` | `0` | **PASS** |
| Git Service Tests | `npm run test:git` | `0` | `5` | `5` | `0` | `0` | **PASS** |
| Agent Benchmark | `npm run test:benchmark` | `0` | `2` | `2` | `0` | `0` | **PASS** |
| Competitive Benchmark | `npm run test:competitive` | `0` | `11` | `11` | `0` | `0` | **PASS** |
| Reliability Suite | `npm run test:reliability` | `0` | `3` | `3` | `0` | `0` | **PASS** |
| Concurrency Suite | `npm run test:concurrency` | `0` | `6` | `6` | `0` | `0` | **PASS** *(Note: 1st run inside chained `npm test` saw transient 60s Docker container teardown timeout on test #5 after printing `CMD_OK_6`; immediate re-run passed `6/6`)* |
| API Integration Suite | `npm run test:integration` | `0` | `30` | `30` | `0` | `0` | **PASS** |
| Enterprise Acceptance | `npm run test:acceptance` | `0` | `2` | `2` | `0` | `0` | **PASS** (`docker` OS isolation, `10/10` tasks, `peakRssMb: 248`) |
| Live Prod Server Smoke | `NODE_ENV=production npx tsx server.ts` HTTP checks | `0` | `6` | `6` | `0` | `0` | **PASS** (`GET /` 200, `/api/health` ok, register 201, `/api/providers/local/health` 200, project 201, workspace 200) |
| **Total Automated Suites** | **10 `npm test` suites** | **`0`** | **`285`** | **`285`** | **`0`** | **`0`** | **ALL PASS** |

## 2. Unverified / Blocked Suites (Environment Limitations) `[FACT]`

| Suite / Check | Status | Exact Reason |
| :--- | :---: | :--- |
| `npm run test:e2e` (`scripts/e2e.playwright.test.ts`) | **BLOCKED / NOT RUN** | Playwright Chromium browser binary is not installed in VM cache (`ms-playwright` absent). Runs in GitHub Actions Gate 9. |
| `npm run test:postgres` (live PG server) | **UNVERIFIED** | No local PostgreSQL daemon running in VM (`TEST_POSTGRES_URL` unset). Unit/dialect/rollback tests (`server/db/postgres.test.ts`) pass inside `test:unit`; live PG runs in CI Gate 8. |
| Live Cloud Provider APIs (Groq, OpenRouter, Gemini, Coarena, Anthropic, OpenAI) | **UNVERIFIED** | No live third-party API credentials provisioned in VM. All adapters verified via deterministic mocked HTTP/SSE tests. |
| Live Local Ollama / LM Studio Daemon | **UNVERIFIED** | `ollama` binary is not installed in VM (`which ollama` -> not installed). Verified via mocked transport/fetch unit & adversarial tests. |
