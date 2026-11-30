# CARMEN — Architecture Audit (`docs/audit/ARCHITECTURE_AUDIT.md`)

## 1. Frontend Architecture `[FACT]`

- **Framework**: React `19.0.1`, Vite `8.3.0`, Tailwind CSS `v4.3.3` (`@tailwindcss/vite`), TypeScript `6.0.3` (`strict` via `tsc --noEmit`).
- **Route & View Structure**: Single-page application managed in `src/App.tsx` with lazy-loaded heavy routes (`WorkspaceView`, `ProjectsView`, `SkillsView`, `SettingsView`) and lazy-loaded Monaco (`CodePane`) and Recharts (`HomeVelocityChart`).
- **State & API Communication**: Typed fetch wrapper in `src/lib/api.ts` (cookie + bearer auth, CSRF origin alignment, centralized `notifyUnauthorized` 401 handler), encrypted client-side IndexedDB vault (`src/lib/localKeyVault.ts` WebCrypto AES-256-GCM non-extractable keys), and browser-direct local Ollama/LM Studio module (`src/lib/browserLocalOllama.ts`).
- **Streaming Interface**: Manual `ReadableStream` SSE parser in `src/components/WorkspaceView.tsx` with idle watchdog (120s), monotonic `activeStreamIdRef` race guard, multi-line `data:` buffering, blank-line event reset, and live `usage` counter updates.
- **Verified Architectural Repairs Applied**:
  1. **Added React Error Boundaries** (`src/components/ErrorBoundary.tsx`): Previously **zero** ErrorBoundaries existed across `src/`. Now wraps root `<App />` (`src/main.tsx`) and `<WorkspaceView>` (`src/App.tsx`, reset-keyed by `activeProjectId`), preventing render exceptions from white-screening CARMEN.
  2. **Lazy-Split Recharts Analytics** (`src/components/HomeVelocityChart.tsx`): Removed eager static `recharts` import from `HomeView.tsx` so the initial SPA entry chunk no longer bundles `recharts` + `d3-*` synchronously.
  3. **Auth/Session Teardown Consistency** (`src/App.tsx`): Reset `selectedModelKey`, `modelWarnings`, `keysDecryptionWarning`, and `pendingPrompt` on 401, logout, and account deletion.

## 2. Backend Architecture `[FACT]`

- **Entrypoint (`server.ts`, ~5,730 lines)**: Handles Express middleware, security headers, per-category rate limiting (in-memory or Redis), auth/session routes, project CRUD, chat SSE, workflows, skills, git, deploy, MCP route registration (`server/mcp/routes.ts`), preview serving, and graceful shutdown (`SIGINT`/`SIGTERM` with `backendsClosing` idempotency guard).
- **Modular Subsystems**: Clean domain separation under `server/agent/`, `server/providers/`, `server/runtime/`, `server/skills/`, `server/db/`, `server/git/`, `server/mcp/`, `server/deploy/`, `server/export/`, `server/templates/`.
- **Circular Dependency Analysis `[FACT]`**:
  - **Before repair**: 1 runtime value circular import (`server/runtime/sandbox.ts -> server/runtime/preview.ts -> server/runtime/sandbox.ts`) plus 2 type-only cycles (`architectureMap.ts <-> codeMemory.ts`, `roles.ts <-> workflowStateMachine.ts`).
  - **Repair applied**: Replaced `import { invalidatePreviewCache } from './preview'` in `server/runtime/sandbox.ts` with `registerPreviewCacheInvalidator()` hook registered by `server/runtime/preview.ts` on module load (matching existing `registerBackendLifecycleHooks`).
  - **After repair**: **0 runtime value circular dependencies** across the entire codebase.

## 3. Architectural Debt & Recommendations `[ANALYSIS]`

- `server.ts` remains monolithic (~5,730 lines). While all core business logic lives in dedicated modules under `server/`, future incremental extraction of route groups (auth, projects, providers, workflows, preview) into Express `Router` modules will improve maintainability without altering any API contract.
- Two type-only circular references (`architectureMap.ts <-> codeMemory.ts` and `roles.ts <-> workflowStateMachine.ts`) have zero runtime impact in TypeScript ESM compilation, though extracting shared types into a leaf `types.ts` module would further simplify the dependency graph.
