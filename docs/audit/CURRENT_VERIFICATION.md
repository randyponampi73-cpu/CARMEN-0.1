# CARMEN — Current Verification Summary

**Verified Against:** Post-remediation working tree on `main` (based on `c61040807a2d1e68b9a03785192a6c1361eadb42`)  
**Runtime:** Linux Ubuntu 24.04 VM, Node.js 22, `/usr/bin/google-chrome` (Playwright Chromium E2E)

---

## 1. Command Execution Matrix (Verbatim Captured Results)

| Check / Suite | Command | Result | Tests | Failed | Skipped | Duration |
|---|---|---|---:|---:|---:|---:|
| TypeScript | `npm run typecheck` (`tsc --noEmit`) | **PASS** | — | 0 | — | — |
| ESLint | `npm run lint` (`eslint .`) | **PASS** | — | 0 | — | — |
| Production Build | `npm run build` (`vite build`) | **PASS** | — | 0 | — | ~9.7s |
| Unit Tests | `npm run test:unit` | **PASS** | 201 | 0 | 0 | 45.20s |
| Skills Tests | `npm run test:skills` | **PASS** | 19 | 0 | 0 | 18.22s |
| Adversarial Security | `npm run test:security` | **PASS** | 25 | 0 | 0 | 13.76s |
| Git Service | `npm run test:git` | **PASS** | 5 | 0 | 0 | 3.63s |
| Agent Benchmark | `npm run test:benchmark` | **PASS** | 2 | 0 | 0 | 11.72s |
| Competitive Harness | `npm run test:competitive` | **PASS** | 11 | 0 | 0 | 13.72s |
| Reliability | `npm run test:reliability` | **PASS** | 3 | 0 | 0 | 3.56s |
| Concurrency | `npm run test:concurrency` | **PASS** | 6 | 0 | 0 | 9.22s |
| HTTP Integration | `npm run test:integration` | **PASS** | 31 | 0 | 0 | 22.83s |
| Enterprise Acceptance | `npm run test:acceptance` | **PASS** | 2 | 0 | 0 | 21.92s |
| **Subtotal `npm test`** | **`npm test`** | **PASS** | **305** | **0** | **0** | **163.79s** |
| Real Browser E2E | `npm run test:e2e` (Chromium) | **PASS** | 6 | 0 | 0 | 28.47s |
| **Grand Total** | **All Automated Suites** | **PASS** | **311** | **0** | **0** | **192.26s** |
| Docker Compose Syntax | `ENCRYPTION_SECRET=... SESSION_SECRET=... docker compose config` | **PASS** | — | 0 | — | <1s |

---

## 2. Unverified Items (`NOT VERIFIED — insufficient evidence`)

- Live PostgreSQL server (`server/db/postgres.integration.test.ts` requires `TEST_POSTGRES_URL`).
- Live Redis instance (`REDIS_URL` not provisioned).
- Live Cloud Run / Caddy ACME TLS / Google AI Studio reverse-proxy deployment.
- Live external AI provider API calls and live competitor benchmarks (Bolt.new / v0.app).
