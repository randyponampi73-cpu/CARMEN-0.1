# CARMEN — Structural Refactoring & UI/UX Redesign Changelog

**Date:** `2026-12-06`  
**Base Commit:** `ee01223` (`main`)

---

## 1. Added Files

### Backend Architecture & Pluggable Runtime
- `server/agent/codeMemoryTypes.ts` — Shared code memory index types (eliminates `codeMemory.ts <-> architectureMap.ts` circular import).
- `server/agent/workflowTypes.ts` — Shared workflow state/classification types (eliminates `roles.ts <-> workflowStateMachine.ts` circular import).
- `server/middleware/httpHelpers.ts` — `asyncHandler`, route-scoped JSON parsers, `normalizeJsonBody`, proxy/HTTPS/embedded helpers, `globalErrorHandler`.
- `server/middleware/rateLimiter.ts` — Category rate limiters, Redis Lua sync + circuit-breaker, per-account/IP login failure throttle, cleanup timer.
- `server/middleware/auth.ts` — Session token helpers, `csrfOriginCheck`, `createSession`, `requireAuth`, `requireProjectOwner`, email canonicalization, artifact cleanup.
- `server/services/providerKeyService.ts` — Provider key row mapping, vault decryption, BYOK adapter resolution, secret scrubbing collection.
- `server/services/projectQuotaService.ts` — `withUserStorageLock`, project count & storage byte quota enforcement, ZIP path helpers.
- `server/routes/authRoutes.ts` — `/api/auth/*` endpoints.
- `server/routes/providerRoutes.ts` — `/api/providers/*` and `/api/models/identity` endpoints.
- `server/routes/projectRoutes.ts` — `/api/templates`, `/api/projects`, `/api/activity`, import-zip, duplicate, delete, export.zip endpoints.
- `server/routes/workspaceRoutes.ts` — Workspace payload, files, versions, env vars, terminal, backend runtime, preview health/reset, browser verify, database, MCP wiring.
- `server/routes/chatRoutes.ts` — `/api/projects/:id/chat` (SSE streaming) & `/api/projects/:id/chat/stop`.
- `server/routes/workflowRoutes.ts` — Engineering workflows & engineering memory endpoints.
- `server/routes/gitRoutes.ts` — GitHub PAT vault, GitHub import, and confined workspace Git CLI endpoints.
- `server/routes/skillRoutes.ts` — Skills CRUD, marketplace, analytics, history, import/export, validation, rollback, toggle, approval.
- `server/routes/previewRoutes.ts` — Isolated `/preview/:projectId*` session, token, API proxy, static assets, custom backend proxy, CSP/CORS.
- `server/runtime/runtimeAdapter.ts` — Pluggable `RuntimeAdapter` contract, `IsolatedSandboxRuntimeAdapter`, SSRF-safe fail-closed `RemoteRuntimeAdapter`, and `RuntimeAdapterRegistry`.
- `server/runtime/runtimeAdapter.test.ts` — Unit tests for `RuntimeAdapter` & `RuntimeAdapterRegistry`.
- `server/security/{vault,ssrf,redaction,paths,tokens,csrf}.ts` — 6 zero-cycle security domain submodules extracted from `server/security.ts` (Wave 3).
- `server/agent/{orchestratorPolicy,sessionState,versionSnapshots,contextCompaction,toolExecutor}.ts` — 5 zero-cycle agent orchestrator domain submodules extracted from `server/agent/orchestrator.ts` (Wave 3).

### Frontend Design System & Modular UI (Wave 1 + Wave 2)
- `src/components/ui/{Button,Badge,Card,Alert,EmptyState,OfflineBanner,Skeleton,index}.ts(x)` — Reusable CARMEN Design System primitives.
- `src/components/settings/{ProvidersTab,ProviderKeyModal,ModelsTab,AppearanceTab,AccountTab}.tsx` — Complete modular Settings sub-views & provider key modal extracted from `SettingsView.tsx`.
- `src/hooks/useWorkspaceChat.ts` — Dedicated workspace chat streaming hook (SSE, browser-direct Ollama/LM Studio fallback, tool events, skill trace, verification gate, debounced sync, cancel) extracted from `WorkspaceView.tsx`.
- `src/components/workspace/WorkspaceHeader.tsx` — Dedicated workspace topbar (rename, version history popover, runtime badge, project menu, Git & Deploy actions) extracted from `WorkspaceView.tsx`.
- `src/components/workspace/WorkspaceMobileNav.tsx` — Dedicated mobile workspace bottom navigation bar extracted from `WorkspaceView.tsx`.
- `src/components/workspace/{PreviewToolbar,BrowserVerifyPanel,VisualInspectorPanel}.tsx` — Modular preview toolbar, autonomous Chromium verification report panel, and source-synced visual element inspector extracted from `PreviewPane.tsx`.

### Documentation Suite (13 Required Documents)
- `docs/CARMEN_ARCHITECTURE_AUDIT.md`
- `docs/CARMEN_CURRENT_STRUCTURE.md`
- `docs/CARMEN_TARGET_ARCHITECTURE.md`
- `docs/CARMEN_REFACTORING_PLAN.md`
- `docs/CARMEN_UI_UX_AUDIT.md`
- `docs/CARMEN_DESIGN_SYSTEM.md`
- `docs/CARMEN_RUNTIME_COMPARISON.md`
- `docs/CARMEN_CLOUD_ARCHITECTURE.md`
- `docs/CARMEN_LICENSE_AUDIT.md`
- `docs/CARMEN_SECURITY_AUDIT.md`
- `docs/CARMEN_DATABASE_MIGRATION.md`
- `docs/CARMEN_TEST_REPORT.md`
- `docs/CARMEN_CHANGELOG.md`

---

## 2. Modified Files

- `server.ts` — Reduced from `6,283` lines to `383` lines (`-93.9%`; clean composition root preserving exact middleware order, all security boundaries, all exports, and Vite/static + graceful shutdown).
- `server/security.ts` — Reduced from `2,406` lines to `17`-line backward-compatible barrel (`-99.3%`) re-exporting `server/security/{vault,ssrf,redaction,paths,tokens,csrf}.ts`.
- `server/agent/orchestrator.ts` — Reduced from `4,160` lines to `2,047` lines (`-50.8%`) delegating to and re-exporting `server/agent/{orchestratorPolicy,sessionState,versionSnapshots,contextCompaction,toolExecutor}.ts`.
- `server/routes/systemRoutes.ts` — Added additive `runtime` overview from `runtimeAdapterRegistry` to `GET /api/system/sandbox-status`.
- `server/agent/codeMemory.ts`, `server/agent/architectureMap.ts`, `server/agent/roles.ts`, `server/agent/workflowStateMachine.ts` — Eliminated all circular dependencies while keeping full type re-exports.
- `src/index.css` — Upgraded design tokens (surfaces, `--accent-soft`/`--accent-border`, semantic status tints, radius scale, elevation shadows, `.carmen-hero-glow`, reduced-motion animations).
- `src/App.tsx` — Added `OfflineBanner` and `Skeleton` lazy-route fallbacks.
- `src/components/AppHeader.tsx` — Refined active pill & accent navigation indicators.
- `src/components/HomeView.tsx` — Added `.carmen-hero-glow`, 4-metric Workspace Telemetry Strip, elevated prompt composer, and refined status alerts.
- `src/components/SettingsView.tsx` — Reduced from `1,839` lines to `316` lines (`-82.8%`) composing all 5 modular `src/components/settings/*` sub-components.
- `src/components/WorkspaceView.tsx` — Reduced from `2,167` lines to `1,358` lines (`-37.3%`) wiring `useWorkspaceChat`, `WorkspaceHeader`, and `WorkspaceMobileNav`.
- `src/components/workspace/PreviewPane.tsx` — Reduced from `1,528` lines to `1,264` lines (`-17.3%`) composing `PreviewToolbar`, `BrowserVerifyPanel`, and `VisualInspectorPanel` while preserving 100% of iframe sandboxing and nonce-bridge security logic.
- `src/components/workspace/TerminalPane.tsx` — Added mobile-friendly server-sandbox execution guidance strip.
- `package.json` — Added `server/runtime/runtimeAdapter.test.ts` to `test:unit`.
- `scripts/e2e.playwright.test.ts` — Added Scenario 7 verifying design tokens, modular Settings tabs, `OfflineBanner`, and zero `390px` mobile horizontal overflow across all main routes.
- `docs/ARCHITECTURE.md` — Updated architecture diagram & subsystem summary to reflect modular `server/middleware/*`, 12 `server/routes/*`, `server/security/*`, `server/agent/*`, and pluggable `RuntimeAdapter`.

---

## 3. Deleted Files

- **None (0 files deleted).** `[FAKTA]` Seluruh file sumber, migrasi, konfigurasi, skill (71), dan test yang ada di `HEAD = ee01223` memiliki referensi aktif atau fungsi kompatibilitas yang terverifikasi. Tidak ada penghapusan berdasarkan dugaan.
