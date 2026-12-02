# CARMEN — Current Verification Summary

**Verified Against:** Post-remediation working tree on `main` (baseline `85b841090b561bfead32910e18a8a8d76cc3e3df`)  
**Runtime:** Linux Ubuntu 24.04 VM, Node.js `v22.23.5`, PostgreSQL `16.15` (live local service), Docker Engine (production multi-stage `Dockerfile`), Playwright + Chromium (`/usr/bin/google-chrome` v158 & container `/usr/bin/chromium` v156)

---

## 1. Command Execution Matrix (Verbatim Captured Results)

| Check / Suite | Command | Result | Tests | Failed | Skipped | Duration |
|---|---|---|---:|---:|---:|---:|
| TypeScript | `npm run typecheck` (`tsc --noEmit`) | **PASS** | — | 0 | 0 | — |
| ESLint | `npm run lint` (`eslint .`) | **PASS** | — | 0 | 0 | — |
| Production Build | `npm run build` (`vite build`) | **PASS** | — | 0 | 0 | — |
| Unit Tests | `npm run test:unit` | **PASS** | 241 | 0 | 0 | 64.29s |
| Skills Tests | `npm run test:skills` | **PASS** | 19 | 0 | 0 | 17.08s |
| Adversarial Security | `npm run test:security` | **PASS** | 26 | 0 | 0 | 13.19s |
| Git Service | `npm run test:git` | **PASS** | 6 | 0 | 0 | 3.31s |
| Agent Benchmark | `npm run test:benchmark` | **PASS** | 2 | 0 | 0 | 11.44s |
| Competitive Harness | `npm run test:competitive` | **PASS** | 21 | 0 | 0 | 17.19s |
| Reliability | `npm run test:reliability` | **PASS** | 3 | 0 | 0 | 3.58s |
| Concurrency | `npm run test:concurrency` | **PASS** | 7 | 0 | 0 | 9.33s |
| HTTP Integration | `npm run test:integration` | **PASS** | 34 | 0 | 0 | 22.40s |
| Enterprise Acceptance | `npm run test:acceptance` | **PASS** | 2 | 0 | 0 | 21.63s |
| Live PostgreSQL 16.15 | `TEST_POSTGRES_URL=... PGSSLMODE=disable npm run test:postgres` | **PASS** | 16 *(6 live + 10 unit)* | 0 | 0 | 1.97s |
| Real Browser E2E | `CHROMIUM_PATH=/usr/bin/google-chrome npm run test:e2e` | **PASS** | 6 | 0 | 0 | 26.83s |
| Docker Prod + Default-Deny Seccomp | `docker build` + `docker run --cap-drop ALL --security-opt seccomp=./docker/seccomp-unshare.json` | **PASS** | — | 0 | 0 | Verified live (`UID=1000 node`, Node `v22.23.5`, `/usr/bin/chromium`, 71 skills, `/api/health` & `/api/ready` OK) |

**Totals:**
- `npm test` (10 suites): **361 / 361 PASS** (0 failed, 0 skipped)
- Unique verified tests (`npm test` 361 + live PG16 integration 6 + Chromium E2E 6): **373 / 373 PASS** (0 failed, 0 skipped)
- Total test executions across all 12 test commands: **383 / 383 PASS**

---

## 2. Explicitly Unverified Items (`[BELUM DAPAT DIVERIFIKASI]`)

- Live Redis server (`REDIS_URL` tidak tersedia di VM; mode fallback single-instance memory telah terverifikasi).
- Live external AI provider API calls (Gemini, Groq, OpenRouter, Coarena, OpenAI, Anthropic, Ollama, LM Studio — memerlukan API key live atau daemon lokal aktif).
- Live GitHub.com remote push/PR dan live cloud deployment tokens (Vercel, Netlify, Cloudflare Pages).
- Live public-domain Caddy ACME TLS certificate provisioning.
