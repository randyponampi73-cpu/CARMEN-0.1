<div align="center">

# CARMEN

**AI-Powered Full-Stack Web App Builder**

Build, preview, verify, and deploy full-stack web applications from natural-language prompts using a multi-provider BYOK architecture and OS-isolated runtime.

[![CI](https://github.com/randyponampi73-cpu/CARMEN-0.1/actions/workflows/ci.yml/badge.svg)](https://github.com/randyponampi73-cpu/CARMEN-0.1/actions/workflows/ci.yml)
![Node.js >=22](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white)
![PostgreSQL 16+](https://img.shields.io/badge/PostgreSQL-16%2B-4169E1?logo=postgresql&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TypeScript 6](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)
![Express 5](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)

<br />

<img src="docs/assets/hero-workspace.png" alt="CARMEN Workspace showing the AI Agent prompt pane alongside a live PostgreSQL-backed web app preview" width="100%" />

</div>

---

## About CARMEN

CARMEN is a self-hostable full-stack **web application** builder driven by an autonomous AI agent. Describe a feature or application in natural language and CARMEN plans the change, edits project files, runs builds and tests in an isolated sandbox, renders a live preview, and prepares production deployments.

It uses a **Bring Your Own Key (BYOK)** model across cloud and local LLM providers (with optional administrator-managed platform keys), keeping credentials and infrastructure under your control.

> **Scope:** CARMEN builds **web applications** (`type = 'web'`) only. Android APK generation is not supported.

---

## Key Features

- **Natural-Language App Generation** — Scaffolds and iterates on React, Vite, Tailwind CSS, Node.js API, and PostgreSQL web apps from prompts.
- **Multi-Provider BYOK Engine** — Adapters for Coarena AI, Google Gemini, Anthropic, OpenAI, OpenRouter, Groq, Ollama, LM Studio, and Custom OpenAI-compatible endpoints (with DeepSeek, Mistral AI, and xAI presets).
- **Autonomous AI Agent & Skills** — Structured `plan → inspect → execute → verify → repair` loop with pre-turn checkpoints, rollback, AST code memory, per-project MCP tools, and 71 built-in Agent Skills (`skills/`).
- **Integrated Workspace** — Monaco Editor, multi-session Terminal, PostgreSQL Database Inspector, Command Palette (`Ctrl/Cmd+K`), version snapshots, and Git/GitHub integration.
- **Live Isolated Preview** — Sandboxed opaque-origin iframe preview with responsive viewports, visual element inspection, preview capture for vision models, and runtime error feedback.
- **OS-Level Execution Isolation** — Centralized `RuntimeManager` running builds, tests, and user backends via Docker, Podman, Linux namespaces, or an optional `RemoteRunnerServer`.
- **Automated Verification** — Post-mutation build/test gates plus isolated Headless Chromium browser verification checking HTTP health, console/page errors, blank mounts, and layouts.
- **Export & Deployment** — Secret-scrubbed ZIP exports and verified deployments to Vercel, Netlify, Cloudflare Pages, Render, and Self-Hosted Docker.

---

## Application Screenshots

| Dashboard | AI Agent Engineering Workflow |
| :---: | :---: |
| ![CARMEN Home Dashboard showing project metrics, prompt composer, recent projects, and creation velocity](docs/assets/dashboard.png) | ![CARMEN Engineering Workflows and AST Code Memory modal displaying a 7-task decomposed plan with checkpoint controls](docs/assets/agent-workflow.png) |
| *Project overview, prompt composer, recent projects, and activity feed.* | *Multi-stage workflow planner with automatic checkpoints, role-assigned tasks, and AST code memory.* |

| Code Editor | Live Preview |
| :---: | :---: |
| ![CARMEN Monaco Code Editor with file explorer and syntax-highlighted TypeScript React source](docs/assets/code-editor.png) | ![CARMEN Live Preview rendering a full-stack PostgreSQL web app with verification and responsive toolbar controls](docs/assets/live-preview.png) |
| *Integrated Monaco Editor with project file tree and multi-tab editing.* | *Sandboxed live preview with browser verification, visual inspect, and responsive viewport toggles.* |

<div align="center">

**Deployment Interface**

![CARMEN Deploy Web Application modal supporting Vercel, Netlify, Cloudflare Pages, Render, and Self-Hosted Docker](docs/assets/deployment-modal.png)

*Deploy directly to Vercel, Netlify, Cloudflare Pages, Render, or generate self-hosted Docker configurations and secret-scrubbed ZIP exports.*

</div>

---

## Technology Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | React 19, TypeScript, Vite 8, Tailwind CSS 4, Monaco Editor, Motion, Recharts, Lucide Icons, self-hosted Plus Jakarta Sans & JetBrains Mono |
| **Backend** | Node.js 22+, Express 5, TypeScript (`tsx`), `esbuild`, `cookie-parser`, `jszip` |
| **Database** | PostgreSQL 16+ (`pg`) for platform storage and per-project `tenant_<projectId>` schemas; optional Redis (`ioredis`) |
| **AI Providers** | Coarena AI, Gemini (`@google/genai`), Anthropic, OpenAI, OpenRouter, Groq, Ollama, LM Studio, Custom OpenAI-compatible (DeepSeek, Mistral AI, xAI presets) |
| **Runtime & Infra** | Docker / Podman / Linux Namespaces + `prlimit`, optional `RemoteRunnerServer`, Headless Chromium (`playwright-core`), Docker Compose, Caddy |

---

## Getting Started

### Recommended: One-Command Docker Installation (No Node.js or PostgreSQL Setup Required)

Requires **Docker + Docker Compose v2** (Docker Desktop on Windows 10/11 or Docker Engine on Linux/Ubuntu).

**Linux / Ubuntu / macOS:**

```bash
git clone https://github.com/randyponampi73-cpu/CARMEN-0.1.git
cd CARMEN-0.1
./install.sh
```

**Windows 10 / 11 (PowerShell):**

```powershell
git clone https://github.com/randyponampi73-cpu/CARMEN-0.1.git
cd CARMEN-0.1
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The automated, idempotent installer checks Docker, RAM, disk, network, and ports; generates strong random secrets in `.env` (restrictive permissions, never printed); builds CARMEN; initializes PostgreSQL 16 and applies migrations; starts the hardened stack (`app`, `postgres`, `caddy`, plus optional `--with-redis` / `--with-pgbouncer` / `--with-remote-runner`); verifies `/api/health`; and prints your browser URL.

**Day-to-day management:** `./carmen.sh <start|stop|restart|status|logs|backup|restore|update|uninstall>` (Windows: `.\carmen.ps1 <command>`).

- Full guides: [INSTALLATION.md](INSTALLATION.md) · [DOCKER.md](DOCKER.md) · [BACKUP_AND_RESTORE.md](BACKUP_AND_RESTORE.md) · [UPDATE.md](UPDATE.md) · [TROUBLESHOOTING.md](TROUBLESHOOTING.md)

### Local Source Development

Requires **Node.js 22+**, **PostgreSQL 16+**, an OS isolation runtime (Docker, Podman, or Linux user namespaces), and optional Chromium (`CHROMIUM_PATH`):

```bash
npm install
npm run setup   # Creates .env with random secrets, starts Docker Postgres if available, applies schema
npm run dev     # Starts CARMEN at http://localhost:3000
```

### Development & Test Commands

```bash
npm run typecheck && npm run lint && npm run build
npm run db:test:up && npm test && npm run db:test:down   # Full unit/security/integration suite
npm run test:all                                         # Includes PostgreSQL integration & Playwright E2E
```

<details>
<summary><strong>Key Environment Variables</strong> (full reference: <a href="docs/CONFIGURATION.md">docs/CONFIGURATION.md</a> &amp; <a href=".env.example">.env.example</a>)</summary>

| Variable | Notes |
| --- | --- |
| `DATABASE_URL` *(required)* | PostgreSQL 16+ connection string. |
| `ENCRYPTION_SECRET` *(required for server vault)* | 32+ random chars for AES-256-GCM encryption (`ENCRYPTION_SECRET_PREVIOUS` for rotation). |
| `SESSION_SECRET`, `PORT`, `HOST` | Preview token HMAC secret (required in Compose) and HTTP listen address (`3000` local, `8080` Docker). |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `SMTP_HOST` | Idempotent startup admin bootstrap and optional SMTP password reset. |
| `CARMEN_SANDBOX_DRIVER`, `CARMEN_SANDBOX_PULL_TIMEOUT_MS`, `ARTIFACT_DIR` | Isolation driver (`auto`\|`docker`\|`podman`\|`linux-namespace`\|`restricted-host`), OCI pull timeout, artifact root. |
| `CARMEN_PG_TENANT_ROLE`, `CARMEN_LOCAL_PROVIDER_ALLOWLIST` | Optional `SET LOCAL ROLE` tenant DB role and opt-in local Ollama/LM Studio allowlist. |
| `CARMEN_BROWSER_NO_SANDBOX`, `CARMEN_BROWSER_REQUIRE_SANDBOX` | Headless Chromium sandbox policy for `verify_browser`. |
| `CARMEN_WRITE_FILE_GUARD_MODE`, `CARMEN_WORKFLOW_LEASE_TTL_MS`, `CARMEN_DISABLE_AUTO_START` | Large-file overwrite guard, DB workflow lease TTL, and test auto-start disable flag. |

</details>

---

## Architecture Overview

- **Frontend & API** — React 19 + Vite SPA (`src/`) talking over JSON and SSE to an Express 5 + TypeScript server (`server.ts`, `server/routes/`, `server/services/`).
- **PostgreSQL Storage** — Platform state and isolated per-project schemas (`tenant_<projectId>`) run exclusively on PostgreSQL 16+ (`server/db/`).
- **AI Provider Layer** — Streaming adapters (`server/providers/`) with credential priority `User BYOK → Admin Platform DB → Environment` and browser-direct local Ollama support.
- **Runtime Isolation** — `RuntimeManager` (`server/runtime/runtimeAdapter.ts`) dispatches all project execution through `isolated-sandbox` or `remote-runner` (`npm run remote-runner`) with process-group teardown.
- **Agent & Verification** — `server/agent/` manages planning, AST code memory, DB-leased workflows, and honest verification gates (`PASS`, `FAIL`, `BLOCKED`, `NOT_RUN`, `NOT_APPLICABLE`).

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/CARMEN_DATABASE_MIGRATION.md`](docs/CARMEN_DATABASE_MIGRATION.md) for full details.

---

## Security

- **Encrypted Vault** — Server-stored API keys, GitHub PATs, deploy tokens, and project env vars use AES-256-GCM (`ENCRYPTION_SECRET`) with key rotation; an optional browser-only WebCrypto + IndexedDB vault keeps keys entirely off the server.
- **Fail-Closed Execution** — Sandboxed runs execute non-root with dropped capabilities, CPU/memory/PID limits, private `/tmp` tmpfs mounts, and blocked network egress (outside an allowlisted npm install proxy). Execution fails closed if OS isolation is unavailable.
- **SSRF & DNS-Rebinding Defense** — `safeOutboundFetch()` resolves DNS upfront, blocks private/loopback/link-local/CGNAT/metadata IPv4 & IPv6 ranges, pins validated IPs, and strips credentials on cross-origin redirects.
- **Preview & Access Boundaries** — Previews run in opaque-origin sandbox iframes (no `allow-same-origin`) with scoped HMAC tokens and strict CSP. API routes enforce CSRF origin validation, rate limiting, and Admin RBAC with audit logs.

See [`docs/SECURITY_REVIEW.md`](docs/SECURITY_REVIEW.md) for the security review.

---

## Deployment

Verified deployment targets in [`server/deploy/adapters.ts`](server/deploy/adapters.ts) and the Workspace **Deploy** modal:

- **Static / SPA Targets** — **Vercel**, **Netlify**, and **Cloudflare Pages**. Projects are built inside the sandbox before uploading `dist/` and polled until ready. Projects with custom Node.js backends are rejected on static targets.
- **Full-Stack / Backend Targets** — **Render** (REST API v1 deploy trigger and status polling) and **Self-Hosted Docker** (`Dockerfile`, `docker-compose.yml`, `.dockerignore`, plus scrubbed ZIP export).

Remote deploy tokens can be stored encrypted per user and are scrubbed from deployment logs.

---

## Project Limitations

- **Web-Only** — Only web applications are supported; mobile/APK builds are out of scope.
- **Single-Instance Runtime** — Active agent sessions, preview backends, provider cooldowns, and in-memory rate limiters (without `REDIS_URL`) live in a single Node process.
- **Host Isolation Required** — Sandboxed build/test/terminal commands require Docker, Podman, Linux user namespaces, or `CARMEN_RUNTIME_ADAPTER=remote-runner`.
- **Email Flows** — Magic Link endpoints intentionally return HTTP `501` and the Magic Link tab is hidden. Self-service password reset activates only when `SMTP_HOST` is set; otherwise admins reset passwords from the Admin panel.
- **Browser-Local Vault** — Keys saved in local-only mode stay in that browser's IndexedDB and do not sync across devices.

---

## License & Credits

No standalone open-source `LICENSE` file is currently defined in this repository, and [`package.json`](package.json) sets `"private": true`. All rights remain reserved unless an explicit license is added.

Third-party attributions and notices (including MIT-licensed patterns adapted from `bolt.diy` and SIL OFL 1.1 fonts **Plus Jakarta Sans** and **JetBrains Mono**) are listed in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
