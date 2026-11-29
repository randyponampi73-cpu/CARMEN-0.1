# CARMEN — Competitive Capability Benchmark Report

> **Testing Methodology & Honesty Policy**:
> - **Component & Runtime Capability Harness** (`npm run test:competitive` → [`server/agent/competitiveBenchmark.test.ts`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/agent/competitiveBenchmark.test.ts), `benchmarkType: 'component_and_runtime_harness'`, `usedRealLlm: false`) tests CARMEN's **real** local engineering subsystems: orchestrator tool execution + persisted `locked_paths` guard (Scenarios 1 & 9 with deterministic scripted tool calls), TypeScript Compiler API AST indexer & context ranking, isolated tenant SQLite runtime, Docker container sandbox test runner (`npm test` in Scenarios 4, 5, 6, 8, 9), preview bridge HTML injection + Visual Inspector nonce binding, and confined Git CLI.
> - **End-to-End Live LLM Application Generation** (receiving an arbitrary natural-language prompt and having a live external Claude/GPT/Gemini model design, write, debug, and verify an application) is **NOT TESTED** in this VM because external LLM API keys are not configured.
> - **Direct Bolt.new / v0.app Execution** is **NOT TESTED**; this benchmark does **NOT** claim functional or quality parity with Bolt.new or v0.app.

---

## 1. CARMEN 10-Scenario Component & Runtime Harness Results

Executed via `npm run test:competitive` (`tsx --test server/agent/competitiveBenchmark.test.ts`):
- **Benchmark Type**: `component_and_runtime_harness` (`usedRealLlm: false`)
- **Total Scenarios**: `10 / 10 PASSED` (`11 / 11` assertions including structured telemetry summary)
- **Exit Code**: `0`
- **Sandbox Driver**: Docker (`osLevelIsolation: true`)

| # | Scenario | Agent / LLM Used | Real Sandbox `npm test` | Preview Bridge Verified | Tenant DB Tables | AST Files / Symbols | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | **Landing Page** (HTML/CSS + Visual Inspector bridge) | Scripted Agent (`usedRealLlm: false`) | No | Yes (`injectPreviewRuntimeBridge`) | 0 | 2 / 0 | **PASS** |
| 2 | **SaaS Dashboard** (TS KPI module + AST indexing) | Direct File Seed | No | Yes | 0 | 3 / 2 | **PASS** |
| 3 | **CRUD App + SQLite DB** (`schema.sql` + tenant SQLite + AST routes) | Direct File Seed | No | Yes | 1 (`tasks`) | 3 / 1 | **PASS** |
| 4 | **Auth + RBAC App** (roles + least-privilege guards) | Direct File Seed | **Yes (Docker)** | Yes | 1 (`app_users`) | 5 / 1 | **PASS** |
| 5 | **E-Commerce + Backend** (`products`/`orders` + pricing test) | Direct File Seed | **Yes (Docker)** | Yes | 2 (`products`, `orders`) | 5 / 1 | **PASS** |
| 6 | **Analytics App** (`pageviews` + p95 aggregation test) | Direct File Seed | **Yes (Docker)** | Yes | 1 (`pageviews`) | 5 / 1 | **PASS** |
| 7 | **Import & Understand Existing Project** (Git + AST context ranking) | Direct File Seed | No | Yes | 0 | 4 / 3 | **PASS** |
| 8 | **Debug Existing Project** (fail → fix → pass in sandbox) | Direct File Seed | **Yes (Docker, fail→pass)** | Yes | 0 | 4 / 1 | **PASS** |
| 9 | **Add Feature Without Regression** (`locked_paths` + core test) | Scripted Agent (`usedRealLlm: false`) | **Yes (Docker)** | Yes | 0 | 5 / 2 | **PASS** |
| 10 | **Multi-Page Interconnected Modules** (TS AST import graph) | Direct File Seed | No | Yes | 0 | 5 / 5 | **PASS** |

### Additional Enterprise Workflow Acceptance Metrics (`npm run test:acceptance`)
- **Multi-Module 10-Task Enterprise Workflow**: `10 / 10` tasks completed, `2` parallel DAG batches executed, `1` crash-resume verified, `taskCompletionRate: 1.0`, `buildSuccessRate: 1.0`, `testSuccessRate: 1.0`, `regressionRate: 0`, `peakRssMb: 304 MB`, `durationMs: 19,946 ms`, Docker `osLevelIsolation: true`.

---

## 2. Capability Comparison Matrix (Factual & Non-Speculative)

| Capability Area | CARMEN Verified Status | Bolt.new / v0.app Live Comparison | Notes & Evidence |
| --- | --- | --- | --- |
| Full-Stack Web App Generation (React/Vite/TS/Express/SQLite) | **VERIFIED (Engine)** / **NOT TESTED (Live LLM)** | **NOT TESTED** | Orchestrator, tools, runtime, DB, preview, and 7 templates verified; actual natural-language output quality depends on user's BYOK LLM |
| AST Project Intelligence & Impact Context Retrieval | **VERIFIED** | **NOT TESTED** | TypeScript Compiler API AST indexer (`codeMemory.ts`, `astIndexer.ts`, `astGraph.ts`) |
| Multi-Stage Engineering Workflows + Checkpoints + Rollback | **VERIFIED** | **NOT TESTED** | DAG workflow engine + CAS state machine + `WorkflowModal.tsx` + `POST /workflows/:id/execute` |
| Auto-Verify + Auto-Repair + Rollback-on-Regression | **VERIFIED** | **NOT TESTED** | `orchestrator.ts` tracks failure counts and restores `preRepairSnapshot` on regression |
| Persisted File Locking (`locked_paths_json`) | **VERIFIED** | **NOT TESTED** | DB migration `011` + orchestrator enforcement (`FILE_LOCKED`) + `CodePane.tsx` Lock/Unlock UI |
| Real Workspace Git & GitHub (Import/Commit/Diff/Branch/Rollback/Pull/Push/PR) | **VERIFIED (Local Git + PAT Vault + Validators)** / **NOT TESTED (Live GitHub.com Push/PR)** | **NOT TESTED** | `gitService.ts` + `GitModal.tsx` + `ProjectsView` Import GitHub; live GitHub.com network push/PR requires user PAT & repo |
| Visual Element Inspector & Source-Synced Visual Edit | **VERIFIED (Bridge + UI + Sync)** | **NOT TESTED** | Nonce-authenticated `preview.ts` inspector + `PreviewPane.tsx` toolbar/inspector bar + `WorkspaceView.tsx` source sync & AI handoff |
| Monaco Editor + Global Find-and-Replace + Multi-File Explorer | **VERIFIED** | **NOT TESTED** | `CodePane.tsx` with Monaco, rename, delete, lock, search, and global replace skipping locked files |
| Isolated Live Preview (Desktop/Tablet/Mobile + Proxy) | **VERIFIED** | **NOT TESTED** | `PreviewPane.tsx` + `preview.ts` + Playwright E2E verified (`test:e2e` 5/5) |
| Production Deployment (Vercel / Netlify / Cloudflare Pages / Docker) | **VERIFIED (Adapters + Build + Static Guard + Self-Hosted)** / **NOT TESTED (Live Cloud Token)** | **NOT TESTED** | `server/deploy/adapters.ts` + `deploy.test.ts` (12/12) + `test:e2e` Self-Hosted deploy |
| Real-Time Multi-User Collaborative Editing (CRDT) | **UNAVAILABLE** | **NOT TESTED** | Single-owner workspace model; out of current release scope |
| Android APK Builder | **EXCLUDED (Out of Scope)** | **N/A** | Permanently excluded per product directive |
