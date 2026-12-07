# CARMEN — Target Architecture

**Date:** `2026-12-06`  
**Architecture Style:** Modular Monolith with Pluggable Runtime & Provider Adapter Boundaries (Express + TypeScript + React 19 SPA)

---

## 1. Architectural Principles

1. **Preserve Express + TypeScript + React 19 + Vite 8 + Dual SQLite/PostgreSQL**: `[ANALISIS]` Stack saat ini terbukti stabil, cepat (build ~9s, 392 unit/integration tests < 60s), dan tidak membutuhkan rewrite framework.
2. **Strict Unidirectional Dependency Boundaries**:
   - `Routes` -> `Middleware` & `Services` & `Domain Engines` -> `Database / Security / RuntimeAdapter`
   - Zero circular dependencies across `server/`, `shared/`, and `src/`.
3. **Decoupled Core Boundaries**:
   - **CARMEN Application (Control Plane)**: Auth, Projects, Quotas, UI, API, Skills, Git, Persistence.
   - **Project Execution Runtime (`RuntimeAdapter`)**: Swappable via `RuntimeAdapterRegistry` (`isolated-sandbox` default, `remote-runner` external HTTP runner, future adapters without touching API routes or orchestrator).
   - **AI Providers (`ProviderAdapter`)**: Pluggable 9-provider system + BYOK vault + shared quota + router circuit breaker.
   - **User-Owned Local AI**: Direct browser-to-localhost bridge (`browserLocalOllama.ts`) + server-side local provider adapter with strict SSRF/origin guards.
   - **Persistence (`AsyncDbClient` + `repositories`)**: SQLite default, PostgreSQL production-ready, numbered reversible migrations `001..014`.

---

## 2. Target System Topology

```mermaid
flowchart TD
  subgraph FE["Frontend Presentation Layer (src/)"]
    DS["Design System (src/index.css + src/components/ui/*)"]
    SHELL["App Shell (App.tsx, AppHeader, OfflineBanner, ErrorBoundary)"]
    VIEWS["Domain Views (Auth, Home, Projects, Skills, Settings/*, Workspace/*)"]
    CLIENT["Client Services (api.ts, localKeyVault.ts, previewState.ts)"]
    LOCALAI["Browser-Direct Local AI (browserLocalOllama.ts)"]
  end

  subgraph BE["Backend Control Plane (server.ts composition root)"]
    MW["Middleware (httpHelpers, rateLimiter, auth, CSRF, preview guard)"]
    ROUTES["12 Domain Route Modules (server/routes/* + mcp/routes.ts)"]
    SVC["Application Services (providerKeyService, projectQuotaService)"]
  end

  subgraph CORE["Domain Engines"]
    ORCH["Agent Orchestrator + 23 Tools"]
    WF["Workflow Engine + 12 Roles + CAS State Machine"]
    AST["AST Code Memory (0 cycles via codeMemoryTypes/workflowTypes)"]
    PROV["9 AI Provider Adapters + Router + Shared Quota"]
    SKILLS["71 Built-in Skills + MCP Client/Manager"]
    GIT["Git CLI & GitHub Engine + Deploy Adapters"]
  end

  subgraph RT["Pluggable Runtime Boundary (server/runtime/runtimeAdapter.ts)"]
    REG["RuntimeAdapterRegistry"]
    ISO["IsolatedSandboxRuntimeAdapter (Docker/Podman/Namespace)"]
    REM["RemoteRuntimeAdapter (SSRF-safe HTTP Runner)"]
    PREV["Preview Engine + Browser Verifier + Backend Runtime"]
  end

  subgraph DATA["Persistence & Security"]
    DB["AsyncDbClient (SQLite / PostgreSQL + Migrations 001-014)"]
    SEC["Security Core (AES-256-GCM Vault, SSRF Pinning, Scrubbing)"]
  end

  SHELL --> VIEWS
  VIEWS --> DS
  VIEWS --> CLIENT
  VIEWS --> LOCALAI
  CLIENT --> MW
  MW --> ROUTES
  ROUTES --> SVC
  ROUTES --> ORCH
  ROUTES --> WF
  ROUTES --> SKILLS
  ROUTES --> GIT
  ROUTES --> REG
  ORCH --> PROV
  ORCH --> AST
  ORCH --> REG
  WF --> ORCH
  REG --> ISO
  REG --> REM
  ISO --> PREV
  SVC --> DB
  ORCH --> DB
  WF --> DB
  PROV --> SEC
  REM --> SEC
  GIT --> SEC
```

---

## 3. Target Directory Boundaries & Status

| Layer | Directory / Module | Status (2026-12-06) |
|---|---|---|
| Composition Root | `server.ts` (383 lines) | `[FAKTA]` Implemented |
| HTTP / Auth / RateLimit Middleware | `server/middleware/{httpHelpers,rateLimiter,auth}.ts` | `[FAKTA]` Implemented |
| Application Services | `server/services/{providerKeyService,projectQuotaService}.ts` | `[FAKTA]` Implemented |
| Domain Route Modules | `server/routes/{auth,system,provider,project,workspace,chat,workflow,git,deployment,skill,preview}Routes.ts`, `server/mcp/routes.ts` | `[FAKTA]` Implemented (12/12 domains) |
| Shared Agent Domain Types & Submodules | `server/agent/{codeMemoryTypes,workflowTypes,orchestratorPolicy,sessionState,versionSnapshots,contextCompaction,toolExecutor}.ts` | `[FAKTA]` Implemented & Verified (0 cycles) |
| Modular Security Core | `server/security.ts` (17-line barrel) + `server/security/{vault,ssrf,redaction,paths,tokens,csrf}.ts` | `[FAKTA]` Implemented & Verified (27/27 adversarial PASS) |
| Pluggable Runtime Boundary | `server/runtime/runtimeAdapter.ts` | `[FAKTA]` Implemented + Unit Tested |
| Frontend Design System | `src/index.css` + `src/components/ui/*` | `[FAKTA]` Implemented + E2E Verified |
| Modular Settings Domain | `src/components/settings/{ProvidersTab,ProviderKeyModal,ModelsTab,AppearanceTab,AccountTab}.tsx` | `[FAKTA]` Implemented + E2E Verified |
| Modular Workspace & Preview Subcomponents | `src/hooks/useWorkspaceChat.ts`, `src/components/workspace/{WorkspaceHeader,WorkspaceMobileNav,PreviewToolbar,BrowserVerifyPanel,VisualInspectorPanel}.tsx` | `[FAKTA]` Implemented + E2E Verified |

---

## 4. Compatibility & Migration Strategy

- **Zero API Contract Breaking Changes**: `[FAKTA]` Seluruh 129 endpoint HTTP, status code, kode error (`AGENT_SESSION_ACTIVE`, `PREVIEW_BRIDGE_FORBIDDEN`, `INVALID_PREVIEW_PATH`, `RATE_LIMITED`, dll.), dan format respons dipertahankan 100%. Penambahan `runtime` pada `GET /api/system/sandbox-status` bersifat aditif (backward compatible).
- **Zero Destructive DB Changes**: `[FAKTA]` Schema dan migrasi `001..014` tidak diubah secara destruktif; seluruh data pengguna lama tetap kompatibel.
- **Test-First Verification**: Setiap ekstraksi modul diverifikasi dengan `tsc --noEmit`, `eslint .`, `vite build`, seluruh 10 suite `npm test`, dan Chromium Playwright E2E.
