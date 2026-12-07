# CARMEN — Dependency & Runtime License Audit

**Audit Date:** `2026-12-06`  
**Source:** `package.json`, `package-lock.json`, `THIRD_PARTY_NOTICES.md`, and official vendor licensing documentation.

---

## 1. Direct Runtime & Dev Dependencies (`package.json`)

`[FAKTA]` Seluruh dependency yang terpasang di CARMEN1 menggunakan lisensi open-source permisif (MIT / Apache-2.0 / BSD / ISC) yang ramah penggunaan komersial maupun self-hosted:

| Package | Version Spec (`package.json`) | License | Commercial Use Allowed? | Notes |
|---|---|---|---|---|
| `express` | `^4.21.2` | MIT | Yes | HTTP server framework |
| `react` / `react-dom` | `^19.0.1` | MIT | Yes | Frontend UI |
| `vite` | `^8.3.0` | MIT | Yes | Frontend bundler/dev server |
| `tailwindcss` / `@tailwindcss/vite` | `^4.3.3` | MIT | Yes | CSS utility & design tokens |
| `typescript` | `6.0.3` | Apache-2.0 | Yes | Type checking |
| `monaco-editor` | `0.58.0` | MIT | Yes | Code editor (note transitive `dompurify` advisory in `CARMEN_SECURITY_AUDIT.md`) |
| `@monaco-editor/react` | `^4.7.0` | MIT | Yes | React wrapper for Monaco |
| `@google/genai` | `^3.4.0` | Apache-2.0 | Yes | Official Gemini SDK |
| `pg` | `^8.23.1` | MIT | Yes | PostgreSQL client |
| `ioredis` | `^6.0.0` | MIT | Yes | Optional Redis client |
| `playwright-core` | `^1.65.1` | Apache-2.0 | Yes | Browser verifier & E2E tests |
| `esbuild` | `^0.28.0` | MIT | Yes | Fast preview bundler |
| `jszip` | `^3.10.2` | MIT OR GPL-3.0 (dual) | Yes (under MIT) | Project & skill ZIP import/export |
| `lucide-react` | `^0.546.0` | ISC | Yes | UI icon set |
| `motion` | `^12.23.24` | MIT | Yes | UI motion utilities |
| `recharts` | `^3.11.1` | MIT | Yes | Dashboard velocity chart |
| `cookie-parser`, `dotenv`, `tsx` | `^1.4.7`, `^17.2.3`, `^4.21.0` | MIT / BSD-2-Clause | Yes | Middleware, env, TS runner |

---

## 2. Evaluated External Runtimes & Cloud Services (Checked `2026-12-06`)

| Technology | License / Terms | Commercial Production Restriction | Impact on CARMEN Decision | Source URL |
|---|---|---|---|---|
| **StackBlitz WebContainer API (`@webcontainer/api`)** | Proprietary Commercial Terms (ToS §1.5c) | **YES — Commercial production license required** (paid agreement with StackBlitz) | **REJECTED as core runtime** to prevent commercial lock-in & licensing fees | `https://webcontainers.io/enterprise`, `https://stackblitz.com/terms-of-service` |
| **CodeSandbox Sandpack (UI)** | Apache-2.0 | Permissive for pure client bundler templates | Usable only for static client previews | `https://sandpack.codesandbox.io/docs/resources/faq` |
| **CodeSandbox Nodebox (Sandpack 2.0 Vite/Next/Node)** | Proprietary Nodebox License & EULA | **YES — Commercial use of `nextjs`, `vite`, `astro`, `node` templates explicitly excluded** | **REJECTED as core runtime** | `https://sandpack.codesandbox.io/docs/resources/faq` |
| **Docker / Podman / Linux `unshare`** | Apache-2.0 / GPLv2 (OS tools) | Open-source self-hosted execution | **RETAINED** via `IsolatedSandboxRuntimeAdapter` | Standard Linux / OCI tooling |
| **Cloudflare Pages / Workers / D1 (Free)** | Cloudflare Self-Serve Subscription Agreement | Free plan explicitly positioned for hobby/non-business-critical use; R2 requires payment method | Suitable for static SPA hosting; not for full-stack sandbox runtime | `https://www.cloudflare.com/plans/` |
| **Firebase Spark** | Google APIs / Firebase Terms | Free without card, but Cloud Functions & default Storage require Blaze (card) | Not suitable for full-stack Node sandbox execution | `https://firebase.google.com/docs/projects/billing/firebase-pricing-plans` |
