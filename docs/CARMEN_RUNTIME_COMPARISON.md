# CARMEN — Runtime Comparison & Technical Evaluation

**Evaluation Date:** `2026-12-06`  
**Sources Checked:** Official documentation of StackBlitz WebContainers, CodeSandbox Sandpack/Nodebox, BrowserPod, Nodepod, Cloudflare Workers/Pages/D1/R2, Firebase Spark/Blaze, and CARMEN's actual `server/runtime/*` implementation.

---

## 1. Seven-Way Runtime Architecture Matrix

| Criterion | 1. WebContainer (StackBlitz) | 2. Sandpack / Nodebox (CodeSandbox) | 3. Open-Source Browser WASM (`BrowserPod`, `Nodepod`, `esbuild-wasm`) | 4. Managed Cloud Execution (E2B / Fly / Railway / Cloud Run) | 5. User-Owned Runtime (Self-Hosted Docker / Local Runner) | 6. Hybrid Browser + Cloud / Remote Runner (CARMEN Target) | 7. CARMEN Current Isolated Sandbox (`Docker` / `Podman` / `unshare`) |
|---|---|---|---|---|---|---|---|
| **Node.js Execution** | Yes (WASM virtualized Node) | Partial (Nodebox JS-compat, missing `async_hooks`/`vm`/`worker_threads`) | Early-stage / partial Node compatibility | Full native Node 22+ | Full native Node 22+ | Full (delegated via `RuntimeAdapter`) | `[FAKTA]` Full native Node 22 |
| **Package Manager (`npm`)** | Yes (in-browser virtual FS; no native addons) | Internal Sandpack CDN manager (no arbitrary native modules) | Partial / slow in browser | Full (`npm`, `pnpm`, `yarn`) | Full | Full | `[FAKTA]` Full `npm` with allowlist & offline option |
| **Real Terminal** | Virtual shell (`jsh`) | Limited / non-POSIX | Experimental | Full Linux shell | Full Linux shell | Real isolated server/runner shell | `[FAKTA]` Real command execution in OS sandbox |
| **Frontend Frameworks** | Vite, React, Next (JS-only) | React, Vue, Vite (via Nodebox) | Vite/React experimental | All | All | All | `[FAKTA]` Vite/React/Tailwind + esbuild preview |
| **Backend (Express, PostgreSQL, Sockets)** | HTTP only inside SW; **no raw TCP sockets, no native Postgres** | **No raw TCP sockets, no native DBs** | **No raw TCP sockets** | Full (Express, PG, Redis) | Full | Full | `[FAKTA]` Full Express + per-project PostgreSQL 16+ tenant schemas (`tenant_<projectId>`) |
| **Port Forwarding / Preview** | Service Worker virtual URL (requires COOP+COEP headers) | External `*.nodebox.codesandbox.io` domain | Service Worker | Real HTTPS proxy | Real reverse proxy (Caddy/Nginx) | Opaque-origin iframe + nonce bridge | `[FAKTA]` Implemented & P0-hardened |
| **Persistence & FS** | Ephemeral browser memory (sync required) | Ephemeral browser memory | Ephemeral browser memory / OPFS | Volume / DB backed | Local disk + DB | DB (`project_files`) + disk sync | `[FAKTA]` DB + content-addressed snapshots |
| **Security Isolation** | Browser sandbox; **forces COOP/COEP**, breaks third-party iframes/assets | Browser worker + external CodeSandbox CDN | Browser WASM sandbox | MicroVM / Container | Docker / Podman / Linux namespaces | Pluggable OS-level isolation | `[FAKTA]` Docker/Podman/Namespace + seccomp |
| **Browser Compatibility** | Chromium/Firefox/Safari with `SharedArrayBuffer` + COOP/COEP | Cross-browser (no SAB), fails when SW blocked (e.g. Brave strict) | Requires modern WASM/SAB | Any browser | Any browser | Any browser | `[FAKTA]` Any browser |
| **Mobile Compatibility** | **Poor on iOS/Android** (high RAM ~500MB+ tab crash on `npm install`/Vite) | Moderate for small SPAs; heavy on low-RAM phones | Poor on low-RAM mobile | **Excellent** (compute on server) | **Excellent** (phone is thin client) | **Excellent** (phone never runs Node/Docker) | `[FAKTA]` **Excellent** (tested 390×844) |
| **Commercial License** | **PROPRIETARY COMMERCIAL LICENSE REQUIRED** (`webcontainers.io/enterprise`, ToS §1.5c) | Sandpack UI = Apache 2.0, **Nodebox (Vite/Next/Node) = Proprietary EULA** (`sandpack.codesandbox.io/docs/resources/faq`) | MIT / Apache / mixed (verify per project) | Commercial SaaS usage pricing | **Open-Source / Self-Hosted (Rp0 license)** | **Open-Source / Zero Vendor Lock-in** | `[FAKTA]` **Zero proprietary runtime lock-in** |
| **Operational Cost & Credit Card** | Free for personal/OSS only; paid enterprise license for commercial SaaS | Free for personal only; paid commercial license for Nodebox | Rp0 license, limited full-stack capability | Paid / **almost all require credit card** | Rp0 on user's machine/server; VPS costs money if rented | Rp0 on local/user-owned runner; scalable to managed cloud | `[FAKTA]` Rp0 self-hosted on user machine; requires host for public cloud |

---

## 2. Why WebContainer and Sandpack/Nodebox Are NOT Adopted as CARMEN's Primary Runtime

1. **Commercial & Licensing Blocker (`[FAKTA]`, checked `2026-12-06`)**:
   - StackBlitz Terms of Service §1.5(c) (`https://stackblitz.com/terms-of-service`) and `https://webcontainers.io/enterprise` explicitly require a paid commercial license for production usage in a commercial/for-profit setting.
   - CodeSandbox Sandpack FAQ (`https://sandpack.codesandbox.io/docs/resources/faq`) explicitly excludes `nextjs`, any `vite` template, `astro`, `node`, and any Nodebox sandbox from free commercial usage under Apache 2.0 (governed by a restrictive Nodebox EULA).
2. **Full-Stack & Mobile Regression (`[ANALISIS]`)**:
   - CARMEN builds **real full-stack applications** (React/Vite + Express backend + PostgreSQL 16+ tenant schemas + Git CLI + Headless Chromium `verify_browser`). Browser runtimes cannot execute raw TCP database drivers, native binaries, real `git` SSH/HTTPS workflows, or headless Chromium verification.
   - WebContainer's mandatory `COOP: same-origin` + `COEP: require-corp` headers conflict with CARMEN's opaque-origin preview isolation, external OAuth/images, and embedded iframes.
   - Running `npm install` + Vite inside mobile browser tabs causes frequent OOM tab reloads on phones — violating CARMEN's mobile usability requirement.

---

## 3. Selected Architecture: Unified `RuntimeManager` & Pluggable `RuntimeAdapter` Boundary

`[FAKTA]` Instead of locking CARMEN to WebContainer or a single server engine, CARMEN enforces a unified runtime execution architecture in `server/runtime/runtimeAdapter.ts` and `server/runtime/remoteRunnerServer.ts`:
1. **`RuntimeManager` (`runtimeManager`)**: Centralizes all command execution and process stop/cancel paths across Terminal routes (`workspaceRoutes.ts`), AI Agent tools (`toolExecutor.ts`), Workflow verification (`workflowEngine.ts`), Deployment builds (`deploy/adapters.ts`), and custom Backend builds (`backendRuntime.ts`) — zero direct `projectRuntime.runCommandAsync()` bypasses remain.
2. **`IsolatedSandboxRuntimeAdapter` (`id: 'isolated-sandbox'`, Default & Active)**: Wraps CARMEN's proven OS-isolated Docker/Podman/Linux-namespace sandbox with full Node.js, `npm`, Express backend lifecycle, per-project PostgreSQL 16+ tenant schemas (`tenant_<projectId>`), real terminal, and isolated Chromium `verify_browser`.
3. **`RemoteRuntimeAdapter` (`id: 'remote-runner'`, Opt-in) + Real `RemoteRunnerServer` (`server/runtime/remoteRunnerServer.ts`)**: Delegates execution to a real, hardened HTTP runner (`npm run remote-runner`) exposing `GET /health`, `POST /v1/projects/:projectId/exec`, and `POST /v1/projects/:projectId/stop` with timing-safe Bearer authentication (`>=16` chars), strict `projectId`/command validation, secret scrubbing, SSRF-pinned `safeOutboundFetch`, and fail-closed `REMOTE_RUNTIME_NOT_CONFIGURED` behavior when unconfigured.
4. **Runtime Conformance Suite (`server/runtime/runtimeConformance.test.ts`, `npm run test:runtime`)**: Verifies both `IsolatedSandboxRuntimeAdapter` and live `RemoteRunnerServer` + `RemoteRuntimeAdapter` against the same contract (capabilities, healthCheck, workspace sync, command execution, destructive-command rejection, cancellation/stop, secret scrubbing, and `RuntimeManager` routing).
5. **Honest WebContainer Feasibility (`WEBCONTAINER_FEASIBILITY`)**: Exposed programmatically in `GET /api/system/sandbox-status` (`supported: false`, `status: 'not-integrated'`) with explicit commercial licensing, COOP/COEP cross-origin isolation conflict, and native workload rationale.
