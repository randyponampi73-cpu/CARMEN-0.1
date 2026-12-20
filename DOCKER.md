# CARMEN Docker Architecture & Security Guide

This document explains how CARMEN's multi-container Docker Compose deployment preserves **100% of CARMEN's application capabilities** while enforcing least-privilege isolation.

---

## Service Architecture

```text
Browser / Client
       │
       │ HTTP/HTTPS (CARMEN_HTTP_PORT / CARMEN_HTTPS_PORT / PREVIEW_HTTPS_PORT)
       ▼
┌────────────────────────────┐
│  caddy (caddy:2-alpine)    │  Network: carmen_edge ONLY
│  Reverse proxy + TLS + SSE │  cap_drop: ALL, cap_add: NET_BIND_SERVICE
└─────────────┬──────────────┘
              │ http://app:8080
              ▼
┌────────────────────────────┐
│  app (Dockerfile / Node22) │  Networks: carmen_edge + carmen_internal
│  Express API + Vite SPA    │  USER node (UID 1000), cap_drop: ALL
│  71 Agent Skills + MCP     │  no-new-privileges, seccomp-unshare.json
│  Linux Namespace Sandbox   │  init: true, shm_size: 512m
│  Headless Chromium (512MB) │  extra_hosts: host.docker.internal
└──────┬──────────────┬──────┘
       │              │  Network: carmen_internal (internal: true, NO internet, NO host ports)
       ▼              ▼
┌──────────────┐ ┌───────────────────────────┐
│  postgres    │ │  Optional Profiles        │
│  PG 16 Alpine│ │  • redis (redis:7-alpine) │
│  Volume:     │ │  • pgbouncer              │
│  postgres_   │ │  • remote-runner          │
│  data        │ └───────────────────────────┘
└──────────────┘
```

---

## Network Isolation

`docker-compose.yml` defines two isolated Docker bridge networks:

1. **`carmen_edge`** — connects `caddy` and `app` (and gives `app` controlled outbound access for AI providers, GitHub, npm allowlist proxy during installs, and deployment targets).
2. **`carmen_internal` (`internal: true`)** — completely private internal network connecting `app` to `postgres`, `pgbouncer`, `redis`, and `remote-runner`.
   - `postgres`, `pgbouncer`, and `redis` publish **zero host ports** and have **zero public internet route**.
   - `caddy` is **not** attached to `carmen_internal` and cannot connect directly to PostgreSQL or Redis.

---

## Persistent Volumes

All user data survives container restarts, upgrades, and non-destructive uninstalls:

| Volume | Mounted At | Purpose |
|---|---|---|
| `postgres_data` | `/var/lib/postgresql/data` | PostgreSQL 16 platform tables & per-project `tenant_<id>` schemas |
| `carmen_data` | `/app/data` | Workspace sandboxes (`/app/data/sandboxes`) and build artifacts (`/app/data/artifacts`) |
| `redis_data` | `/data` | Optional Redis AOF persistence when `--with-redis` is enabled |
| `caddy_data` | `/data` | Automatic Let's Encrypt TLS certificates |
| `caddy_config` | `/config` | Caddy runtime configuration state |

---

## Multi-Stage Image (`Dockerfile`)

1. **`builder` (`node:22-bookworm-slim`)**: Installs full dependencies (`npm ci --ignore-scripts`) and compiles the production Vite SPA bundle (`dist/`).
2. **`prod-deps` (`node:22-bookworm-slim`)**: Installs production-only dependencies (`npm ci --omit=dev --ignore-scripts`), including `tsx` so the runtime entrypoint `./node_modules/.bin/tsx server.ts` is always present.
3. **`runner` (`node:22-bookworm-slim`)**:
   - Installs `ca-certificates`, `util-linux` (`unshare`, `setpriv`, `prlimit`), `git`, `chromium`, and `fonts-liberation`.
   - Strips test files (`*.test.ts`), verifies `./node_modules/.bin/tsx --version`, `server/db/runMigrations.ts`, and all 71 built-in `skills/`.
   - Runs strictly as non-root **`USER node`** (UID 1000).

---

## Sandbox & Browser Automation Security Inside Docker

CARMEN preserves full OS-level isolation **without** `privileged: true` and **without** mounting `/var/run/docker.sock`:

- **`app` container hardening**:
  - `USER node` (non-root)
  - `cap_drop: [ALL]` (`CapEff: 0000000000000000`)
  - `security_opt: [no-new-privileges:true, seccomp=./docker/seccomp-unshare.json]`
  - `init: true` (reaps child processes cleanly)
  - `stop_grace_period: 30s` (graceful shutdown of previews, sandboxes, and DB pools)
- **Workspace Sandbox (`linux-namespace`)**:
  - The custom seccomp profile (`docker/seccomp-unshare.json`) allows unprivileged `unshare`, `clone`, `mount`, `umount2`, and `prlimit64` while blocking dangerous syscalls.
  - Because Docker's default OCI `MaskedPaths` on `/proc` cause Linux kernels to reject nested `mount -t proc` (`--mount-proc`) with `EPERM`, CARMEN automatically runs inside full **user + mount + network + PID namespaces** (`unshare -Urnm -pf --kill-child`), mounts a private `/tmp` `tmpfs`, overmounts `/app` and `/app/data`, overmounts `/proc` with a read-only `tmpfs` (fail-closed verified with `test ! -e /proc/1`), applies `prlimit` CPU/FSIZE/NOFILE quotas, and drops all bounding/ambient capabilities via `setpriv --no-new-privs`.
- **Headless Chromium Browser Verification (`verify_browser`)**:
  - `shm_size: "512m"` prevents Chromium shared-memory crashes in Docker's default 64 MB `/dev/shm`.
  - Runs with native `chromium-sandbox` mode enabled inside the container and `fonts-liberation` for accurate rendering.

---

## Connecting Local AI (Ollama / LM Studio) from Docker

Inside a Docker container, `localhost` refers to the container itself—not your host machine.

`docker-compose.yml` configures `extra_hosts: ["host.docker.internal:host-gateway"]` on both Linux and Windows so CARMEN can reach host-local Ollama or LM Studio safely when you opt in:

1. In `.env`, add the allowlist entry (SSRF protection keeps local access disabled by default):
   ```env
   CARMEN_LOCAL_PROVIDER_ALLOWLIST=host.docker.internal:11434,host.docker.internal:1234
   ```
2. Restart CARMEN (`./carmen.sh restart` or `.\carmen.ps1 restart`).
3. In CARMEN **Settings → AI Providers**, set the Ollama Base URL to `http://host.docker.internal:11434` (or LM Studio to `http://host.docker.internal:1234/v1`).

---

## Optional Compose Profiles

| Profile | Enable Flag | Purpose |
|---|---|---|
| `redis` | `--with-redis` / `-WithRedis` | Distributed rate limiting & shared-key quotas across multiple replicas. Runs as non-root `user: redis` with `cap_drop: [ALL]`. |
| `pgbouncer` | `--with-pgbouncer` / `-WithPgBouncer` | Transaction-mode PostgreSQL connection pooling for high concurrency (`DIRECT_URL` retained for migrations). |
| `remote-runner` | `--with-remote-runner` / `-WithRemoteRunner` | Separate authenticated execution runner container (`server/runtime/remoteRunnerServer.ts`). |
