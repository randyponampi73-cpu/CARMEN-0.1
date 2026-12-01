# CARMEN — Current Engineering Audit Report

**Repository:** `https://github.com/randyponampi73-cpu/Carmen1.git`  
**Branch:** `main`  
**Audit Baseline Commit:** `c61040807a2d1e68b9a03785192a6c1361eadb42`  
**Audit Scope:** Full code re-audit, P0 security remediation, P1 workflow engine correctness, P2 concurrency hardening, and real-browser E2E verification.

---

## 1. Executive Summary

[FACT] A complete re-audit of the live CARMEN codebase at `HEAD = c61040807a2d1e68b9a03785192a6c1361eadb42` verified prior audit waves (env configuration profiles, SQLite/PostgreSQL dual driver, IPv6/SSRF protections, skill integrity, host Git confinement) and confirmed **one live P0 security vulnerability** and **five live P1 workflow correctness defects**, plus **two P2 concurrency/template defects**:

| Priority | ID | Finding | Status After Remediation |
|---|---|---|---|
| **P0** | `F-P0-01` | Preview API Bridge encoded path traversal (`%2e%2e`, `%2E%2E`, `%252e%252e`, `%2f`, `%5c`) + parent `carmen_session` cookie exposure on untrusted iframe bridge fetches | **FIXED & VERIFIED** (unit + raw HTTP + WHATWG fetch + real Chromium E2E) |
| **P1** | `F-P1-01` | Split workflow execution paths: production `POST /execute` called `executeEngineeringWorkflowAsync`, bypassing `activeWorkflowExecutions` lease, `AbortController`, and terminal-state checks | **FIXED & VERIFIED** |
| **P1** | `F-P1-02` | Workflow cancellation (`POST /cancel`) did not abort active `runAgentTurn` streams/tools/subprocesses, left `pending` tasks uncancelled, and allowed late tasks to mark `completed` after cancel | **FIXED & VERIFIED** |
| **P1** | `F-P1-03` | Workflow rollback (`POST /rollback`) lacked active-execution rejection, project write locking, and structured rollback metadata persistence | **FIXED & VERIFIED** |
| **P1** | `F-P1-04` | Backend role authorization (`roleContext`) was ignored in `server.ts` `/execute` and hardcoded `undefined` inside `runAgentTurn` -> `executeTool` (prompt-only enforcement) | **FIXED & VERIFIED** |
| **P1** | `F-P1-05` | Production workflow tasks equated "no exception" (`!hadError && !verifyFailed`) with completed work without structured verification evidence | **FIXED & VERIFIED** |
| **P2** | `F-P2-01` | Shared-key daily quota check-then-increment race under PostgreSQL `READ COMMITTED` | **FIXED & VERIFIED** (PG `pg_advisory_xact_lock` + atomic conditional `UPDATE ... WHERE`) |
| **P2** | `F-P2-02` | `web-todo-sqlite` template `package.json` contained non-runnable `"start": "node server/routes.ts"` pointing to an `express.Router()` module | **FIXED & VERIFIED** |

---

## 2. Architecture & Runtime State (Verified Facts)

- **[FACT]** **Stack:** Express 4 (`server.ts`), React 19 + Vite 8 + Tailwind CSS v4 + Monaco Editor (`src/`), TypeScript 6 (`tsc --noEmit`), Node.js `>=22.0.0` (`node:sqlite` + `pg` + optional `ioredis`).
- **[FACT]** **Database Default:** SQLite (`node:sqlite`) is the default primary database (`ACTIVE_DB_DRIVER = 'sqlite'`), with full PostgreSQL + PgBouncer adapter and 12 migrations (`001`–`012`) preserved intact.
- **[FACT]** **AI Providers Preserved:** All 9 integrated providers remain intact (OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, DeepSeek, Coarena, Custom OpenAI-compatible, Local Ollama/LM Studio/vLLM).
- **[FACT]** **Skills & MCP Preserved:** 75 built-in skill packages across `skills/`, dynamic skill discovery/permission enforcement, and MCP client/routes remain intact.
- **[FACT]** **Preview & Sandbox Isolation:** Sandboxed opaque-origin `srcdoc` iframe (`PreviewPane.tsx`), CSP meta/header injection (`server.ts`), per-project SQLite database isolation, Docker/OS sandbox runner (`server/runtime/sandbox.ts`), and scoped HMAC preview tokens (`X-Carmen-Preview-Token`).
- **[FACT]** **Real Browser Availability:** `/usr/bin/google-chrome` is installed in this VM; Playwright E2E (`scripts/e2e.playwright.test.ts`) executes against a live production-built CARMEN Express server.

---

## 3. Verification Boundaries (Strict Honesty)

- **[FACT]** Verified in this environment: `npm run typecheck`, `npm run lint`, `npm run build`, all 10 `npm test` suites (unit, skills, adversarial security, git, benchmark, competitive, reliability, concurrency, HTTP API integration, enterprise workflow acceptance), real Chromium browser E2E (`npm run test:e2e`), and `docker compose config`.
- **[NOT VERIFIED — insufficient evidence]** Live external PostgreSQL server (`TEST_POSTGRES_URL` not provisioned), live external Redis server (`REDIS_URL` not provisioned), live cloud deployment (Cloud Run / VPS TLS), live third-party AI provider billing/latency calls, and head-to-head live benchmark runs against Bolt.new or v0.app.
