# Contributing to CARMEN

Thank you for your interest in contributing to **CARMEN**! This guide covers local development setup, running the test suites, and commit/PR conventions.

---

## 1. Development Environment Setup

### Prerequisites
- **Node.js 22+** (`>=22.0.0`, see [`package.json`](package.json))
- **PostgreSQL 16+** (required for both the platform database and per-project tenant schemas)
- **OS-level sandbox isolation**: Docker, Podman, or Linux user namespaces (`unshare`)
- **Optional**: Chromium / Google Chrome (`CHROMIUM_PATH`) for headless browser verification (`verify_browser`) and Playwright E2E tests

For full Docker or self-hosted installation details, refer to [`INSTALLATION.md`](INSTALLATION.md) and [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md).

### Quick Local Dev Setup
```bash
git clone https://github.com/randyponampi73-cpu/CARMEN.git
cd CARMEN
npm install
npm run setup   # Generates .env with random secrets, bootstraps PostgreSQL, applies migrations
npm run dev     # Starts CARMEN in development mode at http://localhost:3000
```

Never commit real `.env` files, API keys, private keys (`*.key`, `*.pem`), or database dumps.

---

## 2. Running Tests & Quality Checks

CARMEN's test suites run against a live PostgreSQL 16 database. You can spin up an isolated Docker PostgreSQL container automatically with `npm run db:test:up` (which saves `TEST_POSTGRES_URL` into gitignored `.env.test.local`; supports optional `CARMEN_TEST_PG_PORT` default `5432` and `CARMEN_TEST_PG_IMAGE` default `postgres:16-alpine` overrides for port conflicts or registry mirrors):

```bash
# 1. Start local PostgreSQL 16 test database
npm run db:test:up

# 2. Static checks & production build
npm run typecheck
npm run lint
npm run build

# 3. Run individual test suites
npm run test:unit          # Core unit tests (security, agent, runtime, providers, templates, theme WCAG)
npm run test:skills        # Built-in skills & optional-skills tests
npm run test:runtime       # RuntimeManager & RemoteRunner conformance tests
npm run test:security      # Adversarial security tests (SSRF, preview bridge, MCP, local providers)
npm run test:git           # Confined Git CLI & GitHub integration tests
npm run test:benchmark     # Agent benchmark suite
npm run test:competitive   # 20-scenario component & runtime capability harness
npm run test:reliability   # Reliability & recovery tests
npm run test:concurrency   # Concurrency & lease/quota race tests
npm run test:integration   # Express API, preview, security, admin & password-reset suites
npm run test:acceptance    # Enterprise multi-stage workflow acceptance tests
npm run test:postgres      # PostgreSQL integration & legacy SQLite importer tests
npm run test:e2e           # Full-stack Playwright Chromium E2E tests

# Or run the full verification suite:
npm test                   # All suites except test:postgres & test:e2e
npm run test:all           # Everything including test:postgres & test:e2e

# 4. Stop and clean up the test database container when done
npm run db:test:down
```

---

## 3. Commit Convention

CARMEN follows **[Conventional Commits](https://www.conventionalcommits.org/)** (`<type>(<optional-scope>): <short description>`):

- `feat(scope): ...` — New user-facing feature or capability
- `fix(scope): ...` — Bug fix or security hardening
- `docs(scope): ...` — Documentation updates only
- `refactor(scope): ...` — Code restructuring without behavior changes
- `perf(scope): ...` — Performance improvements
- `test(scope): ...` — Adding or updating tests
- `chore(scope): ...` — Build, dependencies, CI, or repository maintenance

Examples:
- `feat(providers): add streaming retry diagnostics for local Ollama`
- `fix(sandbox): enforce bounded /tmp tmpfs size on namespace runs`
- `docs(readme): update quick start and architecture links`

---

## 4. Pull Request Guidelines

1. Branch off `main` with a descriptive branch name (e.g., `fix/preview-csp` or `docs/setup-guide`).
2. Keep pull requests focused on a single concern and avoid unrelated formatting churn.
3. Run `npm run typecheck`, `npm run lint`, `npm run build`, and relevant `npm run test:*` suites before opening a PR.
4. For UI changes, verify dark mode, light mode, and responsive behavior (desktop, tablet, mobile) and ensure `src/lib/theme.test.ts` WCAG AA checks pass.
5. Do not include secrets, personal credentials, or live API tokens in commits, tests, or screenshots.

---

## 5. Security Issues

If you discover a security vulnerability (sandbox escape, SSRF, secret leakage, tenant isolation bypass, or XSS/CSRF issue), please avoid disclosing exploit details publicly before a fix is ready. Report it privately via GitHub Security Advisories or contact the repository maintainer directly.
