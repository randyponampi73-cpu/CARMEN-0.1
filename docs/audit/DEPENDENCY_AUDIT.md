# CARMEN — Dependency & Build System Audit (`docs/audit/DEPENDENCY_AUDIT.md`)

## 1. Package Manager & Toolchain `[FACT]`

- **Manager**: `npm` (`package-lock.json` present; CI uses `npm ci --ignore-scripts`).
- **Runtime**: Node.js `v22.23.5`, npm `12.2.2`, TypeScript `6.0.3`, Vite `8.3.0`, ESLint `10.15.0`.
- **Direct Dependencies (22)** & **DevDependencies (13)**: Audited all imports across `src/`, `server/`, `shared/`, `scripts/`, `server.ts`, and `vite.config.ts`.

## 2. Vulnerability Audit (`npm audit`) `[FACT]`

- **Total Vulnerabilities**: `2 low`, `0 moderate`, `0 high`, `0 critical`.
- **Affected Transitive Package**: `dompurify <=3.4.16` pulled transitively via `monaco-editor@0.57.0` (`isDirect: false`).
- **Fix Availability**: `monaco-editor@0.58.0` (`isSemVerMajor: true`).
- **Decision**: Not upgraded during this audit to avoid unverified major-version editor regressions without browser E2E verification; tracked in `REMAINING_ISSUES.md`.

## 3. Dependency Usage & Preservation Verification `[FACT]`

- **Important Preservation Finding (`motion@^12.23.24`)**: Shows `0` static imports inside CARMEN's own `src/`/`server/` UI code, **HOWEVER** `server/runtime/preview.ts:77-90,891` and `server/runtime/sandbox.ts:1863` actively resolve and prebundle `motion`, `motion/react`, `motion-dom`, and `motion-utils` from `node_modules` for **AI-generated user preview apps**. Preserved intentionally.
- **`autoprefixer@^10.4.21` (`devDependencies`)**: `0` direct imports in CARMEN source (Tailwind CSS v4 uses `@tailwindcss/vite`). Preserved conservatively to avoid breaking any external PostCSS tooling expectations.
- **`@types/cookie-parser` & `@types/pg`**: Listed under `dependencies` rather than `devDependencies` (harmless because `server.ts` runs via `tsx` and Dockerfile installs prod deps; kept intact to preserve `tsx` / Docker compatibility).
- **CI Supply-Chain Hardening**: `.github/workflows/ci.yml` executes `npm ci --ignore-scripts`, preventing postinstall script execution in CI.
