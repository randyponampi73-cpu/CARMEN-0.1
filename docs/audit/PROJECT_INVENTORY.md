# CARMEN — Project Inventory (`docs/audit/PROJECT_INVENTORY.md`)

- **Audit Baseline Commit**: `f3822d2221db817f7cbafeab33c834a5ba84c8de` (branch `main`, audited starting from `9fef3e6` through refinement repairs)
- **Project Root**: `/home/antigravity/randyponampi73-cpu/Carmen1`
- **Package Name & Manager**: `carmen@0.0.0`, ESM (`"type": "module"`), `npm` (`package-lock.json`), Node `v22.23.5`, npm `12.2.2`
- **Tracked Project-Owned Files**: `287` tracked files at baseline (`+2` new source files `src/components/ErrorBoundary.tsx`, `src/components/HomeVelocityChart.tsx` plus `12` audit reports in `docs/audit/`)

## 1. Directory Structure Overview

```text
.
├── .github/workflows/ci.yml        # 10-gate GitHub Actions CI pipeline
├── Caddyfile                       # Reverse proxy & isolated preview origin config
├── Dockerfile                      # Multi-stage production container (non-root node, /app read-only)
├── docker-compose.yml              # App + PostgreSQL + Redis + optional PgBouncer + Caddy
├── docker/seccomp-unshare.json     # Custom seccomp profile enabling Linux user namespaces
├── docs/                           # Architecture, security, roadmap, archive, aistudio, audit/
├── public/                         # Favicon, local provider/creator SVGs (24), ATTRIBUTION.md
├── scripts/                        # Playwright E2E test & release ZIP exporter
├── server.ts                       # Express HTTP + Vite/static entrypoint & route registration
├── server/
│   ├── agent/                      # Orchestrator, planner, router, roles, AST code memory, workflows, webTools
│   ├── data/model-catalog.json     # Curated model metadata & pricing catalog
│   ├── db.ts & server/db/          # SQLite (node:sqlite) & PostgreSQL (pg) clients, dialect, migrations, repos
│   ├── deploy/adapters.ts          # Self-hosted / Vercel / Netlify / Cloudflare deployment generators
│   ├── export/zipExporter.ts       # Project ZIP exporter with secret scrubbing
│   ├── git/gitService.ts           # Confined workspace Git + GitHub PR service
│   ├── mcp/                        # Sandboxed MCP HTTP/stdio client, manager, routes, types
│   ├── providers/                  # Anthropic, OpenAI/OpenRouter/Groq/Custom, Gemini, Coarena, Ollama/LMStudio
│   ├── runtime/                    # Isolation (Docker/unshare), sandbox, preview server, backend runtime, egress proxy
│   ├── skills/                     # Skill parser, discovery, validator, permissions, registry, marketplace, import/export
│   └── templates/                  # Built-in starter templates & keyword selector
├── shared/modelIdentity.ts         # Shared creator/brand resolver for frontend & backend
├── skills/                         # 71 built-in verified SKILL.md packages + 3 references across 15 categories
└── src/                            # React 19 + Vite 8 + Tailwind v4 SPA (Home, Projects, Skills, Settings, Workspace)
```

## 2. Inspection Status Summary `[FACT]`

| Category | File Count | Inspected | Partially Inspected | Unread | Notes |
| :--- | :---: | :---: | :---: | :---: | :--- |
| Root configs, CI, Docker, Caddy, scripts | 16 | 16 | 0 | 0 | `package-lock.json` inspected structurally via `npm audit` & manifest checks (lockfile metadata) |
| `server.ts` & `server/**` (TS/SQL/JSON) | 89 | 89 | 0 | 0 | 100% read & audited including all unit, integration, adversarial, concurrency, acceptance tests |
| `shared/**` | 1 | 1 | 0 | 0 | `shared/modelIdentity.ts` |
| `src/**` (TS/TSX/CSS) | 39 | 39 | 0 | 0 | Includes newly added `ErrorBoundary.tsx`, `HomeVelocityChart.tsx`, `browserLocalOllama.ts` + tests |
| `skills/**` (SKILL.md & references) | 74 | 74 | 0 | 0 | 71 built-in `SKILL.md` packages + 3 reference docs |
| `public/**` (SVGs, attribution, assets) | 26 | 25 | 1 | 0 | `public/assets/aistudio/Paste_November_26__2026_-_11_53PM_008546e2` inspected header/type (non-runtime raw paste artifact) |
| `docs/**` (Markdown, archive, PDFs) | 42 | 40 | 2 | 0 | 2 binary PDFs (`docs/aistudio/*.pdf`) scanned structurally via text extraction; not runtime code |
| **Total Project-Owned Baseline + New Source** | **289** | **286** | **3** | **0** | **0 unread project-owned source/config files** |

## 3. Excluded Directories (Non-Project / Generated / Runtime Data)

- `node_modules/` — Third-party installed packages (audited via `package.json`, `package-lock.json`, and `npm audit`).
- `dist/` — Vite production build output (regenerated and measured via `npm run build`).
- `data/` — Local runtime SQLite/sandbox workspace storage (gitignored).
- `.git/` — Git object store (inspected via `git` CLI only).

## 4. Critical Entry Points & Main Execution Paths `[FACT]`

1. **HTTP / App Entrypoint**: `server.ts` (`startServer()` -> `initDatabaseAsync()` -> `ensureBuiltinSkillsSyncedAsync()` -> Express API + Preview routes + Vite middleware in dev / `dist/` static in production).
2. **Frontend Entrypoint**: `index.html` -> `src/main.tsx` (`ErrorBoundary` -> `App.tsx` -> lazy `WorkspaceView`, `ProjectsView`, `SkillsView`, `SettingsView`, lazy `HomeVelocityChart`).
3. **AI Agent Execution Path**: `POST /api/projects/:id/chat` (`server.ts`) -> synchronous admission lock -> `runAgentTurn()` (`server/agent/orchestrator.ts`) -> skill preflight -> provider routing/failover (`server/providers/*`) -> parallel read / serialized mutation tool execution (`server/agent/toolRegistry.ts`) -> post-mutation auto-verification & rollback-on-regression -> SSE streaming (`text_delta`, `tool_event`, `usage`, `verification_gate`, `done`).
4. **Preview & Sandbox Path**: `GET /preview/:projectId/*` (`server.ts`) -> `server/runtime/preview.ts` (in-memory esbuild TS/JSX + sandboxed Tailwind v4 + CSP/nonce runtime bridge) + `server/runtime/backendRuntime.ts` (isolated backend process) + `server/runtime/isolation.ts` (Docker/Podman or Linux namespace fallback).
5. **Database Layer**: `server/db.ts` -> `server/db/client.ts` (`SqliteAsyncDbClient` or `PostgresAsyncDbClient` with `AsyncLocalStorage` transaction propagation) -> `server/db/repositories.ts`.
