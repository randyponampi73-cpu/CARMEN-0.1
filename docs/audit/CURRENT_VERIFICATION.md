# CARMEN — Current Verification Summary

**Verified Against:** Post-remediation working tree on `main` (based on `75d60b327aacbe4bf391f8e15864e62bbd238d01`)  
**Runtime:** Linux Ubuntu 24.04 VM, Node.js 22, Docker Engine (`postgres:16-alpine` + production `Dockerfile`), Playwright + Chromium

---

## 1. Command Execution Matrix (Verbatim Captured Results)

| Check / Suite | Command | Result | Tests | Failed | Skipped | Duration |
|---|---|---|---:|---:|---:|---:|
| TypeScript | `npm run typecheck` (`tsc --noEmit`) | **PASS** | — | 0 | 0 | — |
| ESLint | `npm run lint` (`eslint .`) | **PASS** | — | 0 | 0 | — |
| Production Build | `npm run build` (`vite build`) | **PASS** | — | 0 | 0 | 9.36s |
| Unit Tests | `npm run test:unit` | **PASS** | 221 | 0 | 0 | 91.57s |
| Skills Tests | `npm run test:skills` | **PASS** | 19 | 0 | 0 | 47.67s |
| Adversarial Security | `npm run test:security` | **PASS** | 25 | 0 | 0 | 22.21s |
| Git Service | `npm run test:git` | **PASS** | 6 | 0 | 0 | 5.92s |
| Agent Benchmark | `npm run test:benchmark` | **PASS** | 2 | 0 | 0 | 16.88s |
| Competitive Harness | `npm run test:competitive` | **PASS** | 21 | 0 | 0 | 25.22s |
| Reliability | `npm run test:reliability` | **PASS** | 3 | 0 | 0 | 4.42s |
| Concurrency | `npm run test:concurrency` | **PASS** | 6 | 0 | 0 | ~9s |
| HTTP Integration | `npm run test:integration` | **PASS** | 32 | 0 | 0 | 24.10s |
| Enterprise Acceptance | `npm run test:acceptance` | **PASS** | 2 | 0 | 0 | 23.46s |
| Live PostgreSQL 16 | `TEST_POSTGRES_URL=... PGSSLMODE=disable npm run test:postgres` | **PASS** | 11 | 0 | 0 | 8.42s |
| Real Browser E2E | `npm run test:e2e` (Playwright + Chromium) | **PASS** | 6 | 0 | 0 | 28.46s |
| Docker Prod + Default-Deny Seccomp + Chromium | `docker build` + `docker run --cap-drop ALL --security-opt seccomp=./docker/seccomp-unshare.json` | **PASS** | — | 0 | 0 | Verified live |

---

## 2. Explicitly Unverified Items (`[UNVERIFIED]`)

- Live Redis server (`REDIS_URL` not provisioned).
- Live external AI provider inference calls (Gemini, Groq, OpenRouter, Coarena, OpenAI, Anthropic, Ollama, LM Studio — no live API keys/local daemon in VM).
- Live GitHub.com remote push/PR and live cloud deployment tokens (Vercel, Netlify, Cloudflare Pages).
- Live public-domain Caddy ACME TLS certificate provisioning.
