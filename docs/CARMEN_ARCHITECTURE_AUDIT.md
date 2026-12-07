# CARMEN — Architecture Audit Report

**Repository:** `https://github.com/randyponampi73-cpu/Carmen1.git`  
**Branch:** `main`  
**Baseline HEAD Audited:** `ee01223` (`docs(config): document 8 missing env vars, align PORT/migration/docker-compose config, and replace hardcoded file links`)  
**Audit Date:** `2026-12-06`

---

## 1. Executive Summary

- `[FAKTA]` CARMEN1 adalah platform AI Full-Stack Web App Builder nyata berbasis **Node.js 22 + Express 4 + TypeScript 6 + React 19 + Vite 8 + Tailwind CSS v4 + Monaco Editor 0.58.0**, dengan dual-database (**SQLite `node:sqlite`** & **PostgreSQL `pg`**), **9 AI provider** (Gemini, Groq, OpenRouter, Coarena, OpenAI, Anthropic, Ollama, LM Studio, Custom OpenAI-compatible), **23 canonical agent tools**, **71 built-in skills**, **12 engineering workflow roles**, **MCP stdio/HTTP**, **OS-isolated sandbox**, **Live Preview + Visual Inspector**, **Isolated Headless Chromium Verifier**, **Git/GitHub CLI engine**, dan **4 Deployment Adapters**.
- `[FAKTA]` Pada baseline `ee01223`, seluruh baseline quality gate lulus: `typecheck` PASS, `lint` PASS, `build` PASS, `npm test` **388/388 PASS**, dan `test:e2e` **6/6 PASS**.
- `[ANALISIS]` Meskipun stabilitas fungsional dan keamanan sudah matang, audit struktural membuktikan **5 kelemahan arsitektur utama** yang menghambat maintainability, evolusi runtime, dan konsistensi UI/UX.

---

## 2. Verified Architectural Findings

### ARCH-01 — Monolithic Root `server.ts` (6,283 Lines / 245 KB)
- **Category:** Backend Architecture / Separation of Concerns
- **Severity:** **High (P1)**
- **File & Lines (Baseline):** `server.ts:1-6283`
- **Evidence:** `[FAKTA]` `wc -l server.ts` = `6283` baris. Berisi 120+ handler Express, seluruh middleware (trust proxy, Redis/memory rate limiter, login throttle, session/auth, CSRF, global error handler), provider key services, project quota locks, 9 domain route groups, preview proxy gateway, dan Vite/static bootstrap sekaligus — sementara hanya `systemRoutes.ts` (110 baris) dan `deploymentRoutes.ts` (107 baris) yang sempat diekstrak.
- **Impact:** Perubahan kecil pada satu domain (mis. Git atau Skills) memengaruhi satu file 6,283 baris dengan 180+ import, meningkatkan risiko merge conflict dan menyulitkan isolasi unit test.
- **Recommendation & Action Taken:** Dekomposisi penuh ke `server/middleware/{httpHelpers,rateLimiter,auth}.ts`, `server/services/{providerKeyService,projectQuotaService}.ts`, dan `server/routes/{authRoutes,providerRoutes,projectRoutes,workspaceRoutes,chatRoutes,workflowRoutes,gitRoutes,skillRoutes,previewRoutes}.ts`, menyisakan `server.ts` sebagai composition root tipis (383 baris, pengurangan **93.9%**).
- **Verification Status:** `[FAKTA]` **FIXED & VERIFIED** — `typecheck`, `lint`, `test:integration` (36/36), dan seluruh suite lulus.

### ARCH-02 — Two Circular Import Chains in `server/agent/`
- **Category:** Dependency Graph / Maintainability
- **Severity:** **Medium (P2)**
- **Files & Lines (Baseline):**
  1. `server/agent/codeMemory.ts:11` -> `server/agent/architectureMap.ts:3` (`import type { IndexedFileEntry } from './codeMemory'`)
  2. `server/agent/roles.ts:14` (`import type { EngineeringWorkflowState, WorkflowClassification } from './workflowStateMachine'`) -> `server/agent/workflowStateMachine.ts:11` (`from './roles'`)
- **Evidence:** `[FAKTA]` Pemindaian graf import statis pada 106 file non-test mendeteksi tepat 2 siklus import.
- **Impact:** Memicu potensi masalah inisialisasi modul saat refactoring atau bundler tree-shaking.
- **Recommendation & Action Taken:** Ekstraksi tipe bersama ke `server/agent/codeMemoryTypes.ts` dan `server/agent/workflowTypes.ts` disertai re-export dari file asal untuk 100% kompatibilitas mundur.
- **Verification Status:** `[FAKTA]` **FIXED & VERIFIED** — 0 circular dependencies di seluruh codebase.

### ARCH-03 — Concrete Singleton Coupling to Local Sandbox Runtime
- **Category:** Runtime & Cloud Evolvability
- **Severity:** **Medium (P2)**
- **Files & Lines (Baseline):** `server/runtime/sandbox.ts:230-271,2096` (`export const projectRuntime = new IsolatedSandboxRuntime()`)
- **Evidence:** `[FAKTA]` Modul backend mengimpor langsung singleton konkret `projectRuntime` tanpa registry adapter yang dapat diganti (`RuntimeAdapter`), sehingga evolusi ke runner eksternal/hybrid memerlukan perubahan di banyak pemanggil.
- **Impact:** Mengunci platform ke satu implementasi sandbox host tunggal tanpa kontrak kemampuan runtime terstandar.
- **Recommendation & Action Taken:** Diperkenalkan `server/runtime/runtimeAdapter.ts` (`RuntimeAdapter`, `IsolatedSandboxRuntimeAdapter`, `RemoteRuntimeAdapter` fail-closed + SSRF-safe, `RuntimeAdapterRegistry`) dan diekspos melalui `/api/system/sandbox-status` (`runtime` overview) tanpa memutus kontrak lama.
- **Verification Status:** `[FAKTA]` **FIXED & VERIFIED** (`server/runtime/runtimeAdapter.test.ts` 4/4 PASS).

### ARCH-04 — Monolithic Frontend Views & Lack of Shared UI Primitives
- **Category:** Frontend Architecture / UI Consistency
- **Severity:** **Medium (P2)**
- **Files & Lines (Baseline):**
  - `src/components/WorkspaceView.tsx` (`2,167` baris)
  - `src/components/SettingsView.tsx` (`1,839` baris)
  - `src/components/workspace/PreviewPane.tsx` (`1,528` baris)
  - `src/components/SkillsView.tsx` (`1,398` baris)
  - `src/components/workspace/CodePane.tsx` (`1,373` baris)
- **Evidence:** `[FAKTA]` Pencarian statis menemukan **995** pengulangan kelas arbitrary Tailwind (`rounded-[6px]`, `h-9 sm:h-8`, dll.) di `src/components/` tanpa direktori primitif `src/components/ui/`, serta belum adanya indikator status offline (`OfflineBanner`) di shell aplikasi.
- **Recommendation & Action Taken:** Dibangun `src/components/ui/{Button,Badge,Card,Alert,EmptyState,OfflineBanner,Skeleton,index}.ts` dan ditingkatkan design tokens di `src/index.css`. Pada Wave 1 & Wave 2, komponen monolitik utama dipecah secara terukur:
  - `src/components/SettingsView.tsx` (`1,839` -> `316` baris, `-82.8%`) -> diekstrak `src/components/settings/{ProvidersTab,ProviderKeyModal,ModelsTab,AppearanceTab,AccountTab}.tsx`.
  - `src/components/WorkspaceView.tsx` (`2,167` -> `1,358` baris, `-37.3%`) -> diekstrak `src/hooks/useWorkspaceChat.ts` (`700` baris), `src/components/workspace/WorkspaceHeader.tsx` (`301` baris), dan `src/components/workspace/WorkspaceMobileNav.tsx` (`59` baris).
  - `src/components/workspace/PreviewPane.tsx` (`1,528` -> `1,264` baris, `-17.3%`) -> diekstrak `src/components/workspace/{PreviewToolbar,BrowserVerifyPanel,VisualInspectorPanel}.tsx` sambil menjaga 100% logika keamanan iframe/bridge tetap utuh.
- **Verification Status:** `[FAKTA]` **FIXED & VERIFIED (Wave 1 + Wave 2)** — `typecheck`, `lint`, `build` (`3,460` modul), `0` siklus import (`142` file), `392/392` `npm test`, dan `7/7` Playwright Chromium E2E PASS.

### ARCH-05 — Deep Backend Engine Modularization (Wave 3 Completed for Security & Orchestrator)
- **Category:** Maintainability
- **Severity:** **Low-Medium (P3)**
- **Files (Post-Wave-3):**
  - `server/security.ts`: `2,406` -> **`17`** baris (`-99.3%`, re-export barrel kompatibel penuh) didukung 6 submodul tanpa siklus: `server/security/{vault,ssrf,redaction,paths,tokens,csrf}.ts`.
  - `server/agent/orchestrator.ts`: `4,160` -> **`2,047`** baris (`-50.8%`, re-export publik kompatibel penuh) didukung 5 submodul tanpa siklus: `server/agent/{orchestratorPolicy,sessionState,versionSnapshots,contextCompaction,toolExecutor}.ts`.
  - Sisa monolit terfokus berkohesi tinggi untuk evaluasi lanjutan opsional: `server/runtime/sandbox.ts` (`2,469`), `server/runtime/preview.ts` (`2,443`), `server/agent/workflowEngine.ts` (`2,377`).
- **Verification Status:** `[FAKTA]` **COMPLETED & VERIFIED (Wave 3)** — `typecheck`, `lint`, `build` (`3,460` modul), `0` siklus import (`153` file), `392/392` `npm test` (termasuk `27/27` `test:security`), dan `7/7` Playwright Chromium E2E PASS.

---

## 3. Feature Preservation Verification Matrix

| Capability | Actual Code Evidence | Status |
|---|---|---|
| **9 AI Providers** (Gemini, Groq, OpenRouter, Coarena, Anthropic, OpenAI, Ollama, LM Studio, Custom) | `server/providers/index.ts:10-20`, `server/providers/{gemini,anthropic,coarena,openaiCompatible,localProviders}.ts` | `[FAKTA]` Preserved & Tested |
| **Multi-Agent DAG & 12 Roles** | `server/agent/roles.ts:16-28`, `server/agent/workflowEngine.ts:2112` (`Promise.all` parallel batch execution of conflict-free locked tasks) | `[FAKTA]` Real parallel batch execution verified in `enterpriseWorkflow.acceptance.test.ts` (`parallelBatchesExecuted: 2`) |
| **23 Canonical Tools** | `server/agent/toolRegistry.ts:22-261` matched 1:1 with handlers in `server/agent/orchestrator.ts:519-1291` | `[FAKTA]` All 23 tools implemented & active |
| **71 Built-in Skills** | `skills/**/SKILL.md` (71 files, 0 empty/stub files `<100` chars) + `server/skills/*` | `[FAKTA]` Verified & Tested (20/20 skill tests) |
| **Dual Database (SQLite + PostgreSQL)** | `server/db/{client,dialect,migrations,postgresMigrations,postgres,repositories,sqlLexer}.ts` | `[FAKTA]` SQLite live-tested; PG dialect/mock tested (12/12); live PG server `[BELUM DIVERIFIKASI]` in this VM |
| **Monaco Editor + Preview + Browser Verifier** | `src/components/workspace/{CodePane,PreviewPane,TerminalPane}.tsx`, `server/runtime/{preview,browserVerifier}.ts` | `[FAKTA]` Preserved & E2E verified in Chromium |
| **Git/GitHub + Deploy + MCP** | `server/git/gitService.ts`, `server/deploy/adapters.ts`, `server/mcp/*` | `[FAKTA]` Preserved & Tested |
