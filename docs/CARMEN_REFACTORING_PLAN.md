# CARMEN — Incremental Refactoring Plan

**Date:** `2026-12-06`

---

## Phase Overview & Execution Status

| Phase | Scope | Concrete Deliverables | Risk Level | Status |
|---|---|---|---|---|
| **Tahap 1 — Repository Discovery & Baseline** | Full inventory, dependency/cycle analysis, `npm audit`, live baseline tests | Verified baseline at HEAD `ee01223`: `typecheck`, `lint`, `build`, `388/388` `npm test`, `6/6` E2E PASS; identified `server.ts` 6,283-line monolith, 2 circular imports, missing `RuntimeAdapter` registry, missing `src/components/ui/` | Low | `[FAKTA]` **COMPLETED** |
| **Tahap 2 — Architecture Design** | Target boundaries, dependency rules, compatibility contract | `CARMEN_ARCHITECTURE_AUDIT.md`, `CARMEN_CURRENT_STRUCTURE.md`, `CARMEN_TARGET_ARCHITECTURE.md` | Low | `[FAKTA]` **COMPLETED** |
| **Tahap 3 — Core Backend Refactoring** | Break circular deps; decompose `server.ts`, `server/security.ts`, and `server/agent/orchestrator.ts` into focused domain modules | `server/agent/{codeMemoryTypes,workflowTypes}.ts` (0 cycles); `server/middleware/*` (3); `server/services/*` (2); `server/routes/*` (12 domains); `server.ts` 6,283 -> 383 lines; `server/security.ts` 2,406 -> 17 barrel + 6 submodules; `server/agent/orchestrator.ts` 4,160 -> 2,047 + 5 submodules | Medium | `[FAKTA]` **COMPLETED & VERIFIED (Wave 1 + Wave 3)** |
| **Tahap 4 — Frontend Modularization** | Introduce reusable UI primitives; split giant settings, workspace, and preview components | `src/components/ui/*` (8 files); `src/components/settings/{ProvidersTab,ProviderKeyModal,ModelsTab,AppearanceTab,AccountTab}.tsx` (`SettingsView` 1,839 -> 316 lines); `src/hooks/useWorkspaceChat.ts` + `WorkspaceHeader.tsx` + `WorkspaceMobileNav.tsx` (`WorkspaceView` 2,167 -> 1,358 lines); `PreviewToolbar.tsx` + `BrowserVerifyPanel.tsx` + `VisualInspectorPanel.tsx` (`PreviewPane` 1,528 -> 1,264 lines) | Medium | `[FAKTA]` **COMPLETED & VERIFIED (Wave 1 + Wave 2)** |
| **Tahap 5 — UI/UX Redesign & Responsive Polish** | Upgrade CSS design tokens, add OfflineBanner, refine AppHeader/HomeView/Settings/Mobile Terminal guidance | Upgraded `src/index.css`, `App.tsx`, `AppHeader.tsx`, `HomeView.tsx`, `TerminalPane.tsx`, `SettingsView.tsx` + Scenario 7 Chromium 390px mobile E2E test | Medium | `[FAKTA]` **COMPLETED & VERIFIED** |
| **Tahap 6 — Runtime & Cloud Evaluation** | 7-option runtime comparison, Rp0/no-card cloud audit, license audit, pluggable `RuntimeAdapter` implementation | `server/runtime/runtimeAdapter.ts` + `runtimeAdapter.test.ts` (4/4 PASS), `CARMEN_RUNTIME_COMPARISON.md`, `CARMEN_CLOUD_ARCHITECTURE.md`, `CARMEN_LICENSE_AUDIT.md` | Low | `[FAKTA]` **COMPLETED & VERIFIED** |
| **Tahap 7 — Security & Database Verification** | Regression verify all security/adversarial/DB suites + Ollama CORS/mixed-content audit | `CARMEN_SECURITY_AUDIT.md`, `CARMEN_DATABASE_MIGRATION.md`, full security & DB suites | Low | `[FAKTA]` **COMPLETED & VERIFIED** |
| **Tahap 8 — Full Regression** | Run `typecheck`, `lint`, `build`, all 10 `npm test` suites, `test:postgres`, and 7 Playwright E2E scenarios | Recorded verbatim in `CARMEN_TEST_REPORT.md` (`392/392` `npm test`, `7/7` Chromium E2E, `0` cycles across `153` files) | Low | `[FAKTA]` **COMPLETED & VERIFIED (Post-Wave-3)** |
| **Tahap 9 — Documentation** | Produce all 13 synchronized documents under `docs/` | 13 `CARMEN_*.md` files matching actual post-Wave-3 code & test outputs | Low | `[FAKTA]` **COMPLETED** |

---

## Refactoring Waves Status & Optional Future Enhancements

1. **Wave 2 — Frontend Large-Component Splits (`[FAKTA]` COMPLETED & VERIFIED)**:
   - Extracted `src/hooks/useWorkspaceChat.ts` (`700` lines) and `src/components/workspace/WorkspaceHeader.tsx` (`301` lines) from `WorkspaceView.tsx` (`2,167` -> `1,358` lines, `-37.3%`).
   - Extracted `src/components/settings/ProvidersTab.tsx` (`315` lines) and `src/components/settings/ProviderKeyModal.tsx` (`931` lines) from `SettingsView.tsx` (`1,839` -> `316` lines, `-82.8%`).
   - Extracted `src/components/workspace/PreviewToolbar.tsx` (`206` lines), `BrowserVerifyPanel.tsx` (`105` lines), and `VisualInspectorPanel.tsx` (`131` lines) from `PreviewPane.tsx` (`1,528` -> `1,264` lines, `-17.3%`) without modifying any iframe sandboxing or nonce-bridge security logic.
2. **Wave 3 — Deep Backend Engine Modularization (`[FAKTA]` COMPLETED & VERIFIED)**:
   - Split `server/security.ts` (`2,406` -> `17`-line barrel, `-99.3%`) into 6 zero-cycle domain submodules: `server/security/{vault,ssrf,redaction,paths,tokens,csrf}.ts`.
   - Split `server/agent/orchestrator.ts` (`4,160` -> `2,047` lines, `-50.8%`) into 5 zero-cycle domain submodules: `server/agent/{orchestratorPolicy,sessionState,versionSnapshots,contextCompaction,toolExecutor}.ts` with full backward-compatible re-exports.
   - Deferred deliberately until an external runner endpoint exists for live integration testing: routing `orchestrator.ts` / `workspaceRoutes.ts` directly through `getActiveRuntimeAdapter()`.
3. **Wave 4 — Safe Cleanup Check**:
   - `[FAKTA]` Zero dead source files were deleted in Waves 1, 2, or 3 because every module under `server/`, `src/`, `shared/`, and `skills/` has verified active imports, route registrations, or test coverage. Future deletions must follow the 9-point reference check.
