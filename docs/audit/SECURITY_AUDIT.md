# CARMEN — Security Audit (`docs/audit/SECURITY_AUDIT.md`)

## 1. Threat Model & Controls Verified `[FACT]`

### Authentication & Session Security
- Passwords hashed with `scrypt` (`server/security.ts`), policy enforced, per-IP/email login throttling (`loginFailureBuckets`, now swept periodically in `cleanupTimer`), and `authRateLimiter` applied across `/api/auth/register`, `/api/auth/login`, `/api/auth/magic-link*`, and now `DELETE /api/auth/account`.
- Session tokens stored as SHA-256 hashes in DB (`sessions.token`), HttpOnly cookies with `SameSite=Lax` default (`SameSite=None; Partitioned` only when `CARMEN_EMBEDDED=1`).
- CSRF validation enforces Origin/Referer checks on cookie-authenticated mutations while respecting Bearer precedence.

### Authorization & Multi-Tenant Isolation
- Project ownership enforced via `requireProjectOwner` middleware across project, file, terminal, git, MCP, workflow, and preview endpoints.
- PostgreSQL tenant SQL validator (`validateTenantQuerySql` in `server/db/postgres.ts`) hardened to expand `CORE_PLATFORM_TABLES` to 21 tables, strip dollar-quoted strings, reject quoted schema prefixes (`"public"."..."`), and block `SET`/`RESET search_path`, `set_config`, and `VACUUM`.
- SQLite schema validator (`validateSqlSchemaSafe` in `server/security.ts`) now unconditionally blocks `VACUUM` (closing `VACUUM main INTO '/arbitrary/path'` file creation).

### SSRF, Network & Egress Security
- All cloud/web outbound requests route through `safeOutboundFetch` (`server/security.ts`) with DNS pinning, redirect hop caps, and private/reserved IP blocking.
- Hardened `isPrivateOrReservedIp` for IPv4-translated (`::ffff:0:*`), pure-hex IPv4-compatible (`::7f00:1`, `::a9fe:a9fe`), and deprecated site-local `fec0::/10`.
- Local providers (`ollama`, `lmstudio`) are opt-in and restricted to admin `CARMEN_LOCAL_PROVIDER_ALLOWLIST` (`server/providers/localProviders.ts`); Custom Provider remains strictly public HTTPS:443 with forbidden path protection.
- Browser-Direct local Ollama helper (`src/lib/browserLocalOllama.ts`) permits only loopback with explicit port (`localhost`, `127.0.0.1`, `[::1]`) or public HTTPS hostnames, rejecting `10.*`, `192.168.*`, `172.16-31.*`, `169.254.*`, and URL credentials.

### Sandbox, Runtime & Git Isolation
- **Docker / Linux Namespace Isolation** (`server/runtime/isolation.ts`): Supports Docker/Podman containers and Linux user-namespace fallback (`unshare`); non-root fallback now drops all capabilities via `setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs` when `setpriv` is available.
- **Container Hardening** (`Dockerfile`, `docker-compose.yml`): `/app` owned by `root:root` (read-only for runtime user `node`), only `/app/data` writable by `node:node`; `cap_drop: [ALL]` enabled on `app` service.
- **Package Manager Supply-Chain Defense** (`server/runtime/sandbox.ts`): `hasDisallowedPackageSource` hardened against aliased URL/git/file specifiers (`evil@https://...`) and unscoped `owner/repo` GitHub shorthands while preserving scoped registry packages (`@scope/pkg`).
- **Workspace Git Hardening** (`server/git/gitService.ts`): Added `assertSafeWorkspaceGitConfig` rejecting symlinked `.git`/`.git/config` and code-execution directives (`fsmonitor`, `sshCommand`, `insteadOf`, `credential`, `include`, `pager`, `clean`, `smudge`); enforced `--no-ext-diff --no-textconv` on `git diff`; `ensureSafeGitignore` checks `lstatSync` to prevent symlink traversal.
- **Backend Runtime Symlink Defense** (`server/runtime/backendRuntime.ts`): Added `unlinkIfSymlink` & `ensureConfinedRuntimeDir` before writing esbuild bundles and launcher scripts.

### Browser & Preview Security
- Preview iframe serves strict CSP without URL query tokens (uses path-scoped HttpOnly cookie or `X-Carmen-Preview-Token` header).
- Fixed fail-open `bridgeNonce` check in `src/components/workspace/PreviewPane.tsx:468` to fail-closed (`if (!activeNonce || data.bridgeNonce !== activeNonce) return;`).
- Validated external link schemes (`/^https?:\/\//i` / safe relative paths) in `GitModal.tsx` and `ToastContainer.tsx`.

### AI & Skill Security
- Added `'DATABASE'` to `ELEVATED_PERMISSIONS` (`server/skills/permissions.ts`).
- Enforced trust-gate checks on `setProjectSkillConfig`, restored `slug`/`name` on `rollbackSkillVersion`, and disabled active `user_skill_preferences` & `project_skill_configs` transactionally in `revokeSkillTrust` (`server/skills/registry.ts`).
- Web search/fetch tools strip secrets from queries/URLs before outbound requests and mark web output as untrusted data.

## 2. Residual Risks & Unverified Areas `[FACT]` / `[ANALYSIS]`

1. **Transitive `dompurify <=3.4.16` (2 low-severity advisories)** via `monaco-editor@0.57.0` (`npm audit --omit=dev`). Remediation requires breaking major bump `monaco-editor@0.58.0`; deferred to avoid unverified editor regressions.
2. **HSTS Header in `Caddyfile`**: `Strict-Transport-Security` is not globally enabled in `Caddyfile` to avoid breaking local dev TLS (`localhost`); operators deploying on public HTTPS domains should enable HSTS at their edge/domain block.
3. **Live Container Penetration / Multi-Node Redis Failover**: Docker/unshare isolation is verified by unit/adversarial/acceptance tests in this VM; external production multi-node network topology is **UNVERIFIED — INSUFFICIENT EVIDENCE**.
