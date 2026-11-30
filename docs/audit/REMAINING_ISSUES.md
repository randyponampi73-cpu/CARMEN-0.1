# CARMEN — Remaining Issues & Limitations (`docs/audit/REMAINING_ISSUES.md`)

All items below are documented honestly without concealment `[FACT]`:

| ID | Severity | Area | Description | Reason Unresolved / Verification Limitation |
| :--- | :---: | :--- | :--- | :--- |
| REM-1 | **P2** | Dependencies / Security | 2 low-severity `dompurify <=3.4.16` advisories transitively inside `monaco-editor@0.57.0`. | Fix requires breaking major upgrade to `monaco-editor@0.58.0`; deferred until Playwright browser E2E verifies Monaco editor workers & themes. |
| REM-2 | **P2** | Testing / E2E | `npm run test:e2e` (`scripts/e2e.playwright.test.ts`) was **NOT RUN / BLOCKED** in this VM. | Playwright Chromium browser binary is not installed in VM cache (`ms-playwright` absent). Runs in GitHub Actions Gate 9 (`e2e-playwright`). |
| REM-3 | **P2** | Database / Testing | Live PostgreSQL integration (`npm run test:postgres` against `TEST_POSTGRES_URL`) is **UNVERIFIED — INSUFFICIENT EVIDENCE** in this VM. | No local PostgreSQL service is running in this VM. SQLite + PostgreSQL dialect/rollback unit tests (`server/db/postgres.test.ts`) pass; live Postgres runs in CI Gate 8. |
| REM-4 | **P2** | Local AI / Ollama | End-to-end live testing against a real Ollama / LM Studio daemon is **UNVERIFIED — INSUFFICIENT EVIDENCE**. | `ollama` binary is not installed in this VM (`ollama: not installed`). Adapter streaming (`tool_calls`, keyless, `$0`), adversarial SSRF/allowlist tests, and Browser-Direct unit tests all pass via mocks. |
| REM-5 | **P2** | Cloud AI Providers | Live API inference tests against Groq, OpenRouter, Gemini, Coarena, Anthropic, OpenAI are **UNVERIFIED — INSUFFICIENT EVIDENCE**. | No live third-party provider API keys are provisioned in this VM (correct security practice). All adapters verified offline via deterministic mocked HTTP/SSE tests. |
| REM-6 | **P3** | Maintainability | `server.ts` remains a single ~5,730-line route registration file. | Refactoring into multiple Express Router files was deferred to keep diffs surgical and zero-risk to route ordering & integration tests. |
| REM-7 | **P3** | Repo Hygiene | `public/assets/aistudio/Paste_November_26__2026_-_11_53PM_008546e2` is a raw non-runtime paste artifact inside `public/`. | Preserved untouched per strict zero-unauthorized-deletion rule; user approval recommended to remove or move to `docs/aistudio/`. |
| REM-8 | **P3** | Reverse Proxy | `Caddyfile` does not set `Strict-Transport-Security` (HSTS) by default. | Omitted to prevent HSTS lock-in on `localhost` dev deployments; recommended for production public HTTPS domains. |
