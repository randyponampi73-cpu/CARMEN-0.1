# CARMEN — Current File Inventory

[FACT] Generated directly from `git ls-files` on branch `main` (304 tracked files at baseline commit `c610408`, plus newly added audit reports in `docs/audit/`).

---

## 1. Directory & Module Breakdown

| Directory / Area | Tracked Files | Primary Responsibility |
|---|---:|---|
| `(root)` | 17 | `server.ts`, `package.json`, `tsconfig.json`, `vite.config.ts`, `eslint.config.js`, `Dockerfile`, `docker-compose.yml`, `Caddyfile`, `.env.example`, `README.md` |
| `server/agent/` | 30 | Agent orchestrator (`orchestrator.ts`), workflow engine (`workflowEngine.ts`), 14-state workflow machine (`workflowStateMachine.ts`), role authorization (`roles.ts`), AST code memory (`codeMemory.ts`), planner/parser/toolRegistry/selfHealing, tests |
| `server/providers/` | 12 | 9 AI provider adapters, model catalog/identity, local provider security, shared-key daily quota (`sharedQuota.ts`), tests |
| `server/runtime/` | 8 | Sandbox runner (`sandbox.ts`), preview compiler/bridge (`preview.ts`), custom backend runtime (`backendRuntime.ts`), preview lifecycle, Redis config, isolation tests |
| `server/db/` | 9 | SQLite/PostgreSQL unified client (`client.ts`), dialect helpers, migrations (`migrations.ts`, `postgresMigrations.ts`), repositories, Postgres tests |
| `server/skills/` | 13 | Built-in skill sync, discovery, permission governance, ZIP import/export, validator, tests |
| `server/mcp/` | 6 | MCP server registry, HTTP/SSE/stdio transport, SSRF/DNS validation, routes, adversarial tests |
| `server/templates/` | 4 | Starter project templates (`projectTemplates.ts`), intent selector (`selectStarterTemplate.ts`), tests |
| `server/config/` | 2 | Unified env audit & profile validator (`envConfig.ts`), unit tests |
| `server/git/` | 2 | Confined project Git service (`gitService.ts`), tests |
| `server/deploy/` | 2 | Self-hosted/Cloud Run config generator & deploy checks, tests |
| `server/export/` | 1 | Secret-scrubbed ZIP exporter |
| `server/` (root files) | 8 | `security.ts`, `db.ts`, `api.integration.test.ts`, `security.test.ts`, `security.adversarial.test.ts`, `reliability.test.ts`, `concurrency.test.ts`, `masterAudit.regression.test.ts` |
| `src/components/` | 24 | Workspace UI (`WorkspaceView.tsx`, `PreviewPane.tsx`, `CodePane.tsx`, `DatabasePane.tsx`, `ChatPane.tsx`), Settings, Skills, Auth, Modals |
| `src/lib/` | 9 | API client (`api.ts`), preview validation/state (`previewState.ts`), WebCrypto local key vault (`localKeyVault.ts`), browser local Ollama, tests |
| `src/` (root + hooks) | 6 | `App.tsx`, `main.tsx`, `index.css`, `i18n.ts`, `types.ts`, `src/hooks/` |
| `shared/` | 1 | `modelIdentity.ts` shared across client and server |
| `skills/` | 75 | Built-in skill packages across 14 categories (database, security, testing, debugging, architecture, devops, development, frontend, backend, api, ai-engineering, agents, release, mobile, cloud) |
| `scripts/` | 2 | `e2e.playwright.test.ts` (real Chromium E2E), `export-release-zip.ts` |
| `public/` | 25 | `favicon.svg`, 24 local provider/brand SVG logos |
| `docs/` | 33+ | Architecture, Configuration, AI Studio references (`docs/aistudio/`), archived audits, and `docs/audit/` deliverables |
| `docker/` & `.github/` | 2 | `docker/seccomp-unshare.json`, `.github/workflows/` CI pipeline |

---

## 2. Core Execution Paths Inspected During Re-Audit

1. **Preview Bridge & Auth Boundary:**
   - `src/components/workspace/PreviewPane.tsx` -> `src/lib/previewState.ts` -> `server/runtime/preview.ts` -> `server/security.ts` -> `server.ts` (`/preview/*` & `/api/*` middleware).
2. **Engineering Workflow Lifecycle:**
   - `server.ts` (`/api/projects/:id/workflows/*`) -> `server/agent/workflowEngine.ts` -> `server/agent/workflowStateMachine.ts` -> `server/agent/orchestrator.ts` (`runAgentTurn` & `executeTool`) -> `server/agent/roles.ts` (`authorizeRoleToolCall`) -> `server/runtime/sandbox.ts`.
3. **Shared-Key Quota & Multi-Tenant Persistence:**
   - `server/providers/sharedQuota.ts` -> `server/db/client.ts` -> `server/db/repositories.ts`.
4. **Starter Templates & Validation:**
   - `server/templates/projectTemplates.ts` -> `server/templates/projectTemplates.test.ts`.
