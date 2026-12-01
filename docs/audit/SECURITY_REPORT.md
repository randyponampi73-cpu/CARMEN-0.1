# CARMEN — Security Remediation & Boundary Report

## 1. P0 Vulnerability Remediated: Preview API Bridge Path Traversal & Session Boundary

### Threat Model
CARMEN renders untrusted AI-generated web applications inside a sandboxed opaque-origin `srcdoc` iframe (`src/components/workspace/PreviewPane.tsx`). To support generated apps calling relative `/api/*` endpoints and project images, `PreviewPane.tsx` bridges `postMessage` events (`carmen-preview-fetch`, `carmen-preview-asset`) to backend `/preview/<projectId>/*` routes.

### Root Cause (Confirmed Live on `c610408`)
1. **[FACT]** `PreviewPane.tsx:554-562` validated `apiPath` with `!apiPath.includes('..')` and a regex permitting `%` inside path segments (`[a-zA-Z0-9._~%-]+`).
2. **[FACT]** Encoded traversal payloads such as `api/%2e%2e/%2e%2e/%2e%2e/api/auth/me` bypassed both checks.
3. **[FACT]** WHATWG `fetch()` normalized `%2e%2e` into `..`, collapsing the URL to `/api/auth/me` on the wire — proven directly during integration testing when `fetch()` collapsed the path before Express received it.
4. **[FACT]** Because same-origin preview fetches sent `credentials: 'include'`, the parent user's HttpOnly `carmen_session` cookie was transmitted to `/api/*` and the authenticated platform response was returned to the untrusted iframe.

### Defense-in-Depth Remediation (4 Independent Layers)

| Layer | Location | Enforcement |
|---|---|---|
| **Layer 1: Client Canonicalizer** | `src/lib/previewState.ts` (`validatePreviewBridgeApiPath`, `validatePreviewBridgeAssetPath`) | Rejects `..`, `.`, `%2e`, `%2f`, `%5c`, `%00`, `%25`, invalid `%XX`, multi-pass decode traversal, `//`, `\`, `@`, `#`, `?pt=`, control chars, absolute URLs; verifies `new URL(candidate, base)` matches exact `base.origin` and `/preview/<projectId>/api/` prefix. |
| **Layer 2: Client Credential & Redirect Isolation** | `src/components/workspace/PreviewPane.tsx`, `src/lib/previewState.ts` (`resolvePreviewBridgeCredentials`) | Forces `credentials: 'omit'` (never transmits `carmen_session`), `redirect: 'manual'` (rejects 3xx/opaque redirects), requires valid `X-Carmen-Preview-Token`, and tags every bridge call with `X-Carmen-Preview-Bridge: 1`. |
| **Layer 3: Early Backend Raw-URL Guard** | `server/security.ts` (`validateRawPreviewRequestUrl`), `server.ts:248-257` | Inspects raw `req.originalUrl` BEFORE Express routing/normalization; returns HTTP `400 INVALID_PREVIEW_PATH` for any raw/encoded traversal on `/preview/*`. Also re-validated inside `handlePreviewCustomBackendProxy`. |
| **Layer 4: Platform `/api/*` Isolation & Token-Only Bridge Auth** | `server.ts:610-625`, `server.ts:5087-5124` | Hard-rejects ANY request to `/api/*` carrying `X-Carmen-Preview-Bridge` or `X-Carmen-Preview-Token` with HTTP `403 PREVIEW_BRIDGE_FORBIDDEN` (even with valid parent `carmen_session` cookie). Rejects bridge calls to `/preview/*` lacking `X-Carmen-Preview-Token` with HTTP `401 PREVIEW_TOKEN_REQUIRED` (zero fallback to `carmen_session`). |

---

## 2. Adversarial Matrix Verified

| Attack Vector | Client Bridge (`previewState.test.ts`) | Raw HTTP Wire (`api.integration.test.ts`) | Real Chromium E2E (`e2e.playwright.test.ts`) |
|---|---|---|---|
| `api/../../../api/auth/me` | Blocked (`false`) | Blocked (`400`) | Blocked before network |
| `api/%2e%2e/%2e%2e/%2e%2e/api/auth/me` | Blocked (`false`) | Raw `400` / WHATWG `403` | Blocked before network |
| `api/%2E%2E/%2E%2E/%2E%2E/api/providers/keys` | Blocked (`false`) | Raw `400` | Blocked before network |
| `api/%252e%252e/%252e%252e/%252e%252e/api/auth/me` | Blocked (`false`) | Raw `400` | Blocked before network |
| `api/items%2f..%2f..%2fapi/auth/me` | Blocked (`false`) | Raw `400` | Blocked before network |
| `api/items%5c..%5capi/auth/me` | Blocked (`false`) | Raw `400` | Blocked before network |
| `api/%2e%2E/%2E%2e/api/projects` | Blocked (`false`) | Blocked (`validateRawPreviewRequestUrl`) | Covered |
| `api//items`, `api/items//1` | Blocked (`false`) | Raw `400` | Blocked before network |
| `/api/auth/me`, `//evil.example/api/x`, `https://evil.example/api/x` | Blocked (`false`) | N/A (caught before fetch) | Covered |
| `api/items?pt=leaked_token`, `api/items#frag`, `api/items%00` | Blocked (`false`) | Raw `400` | Covered |
| Cross-origin `PREVIEW_ORIGIN` base path | Blocked (`false`) | CORS `Access-Control-Allow-Headers` updated | Covered |
| Parent `carmen_session` cookie on legitimate bridge call | `resolvePreviewBridgeCredentials() === 'omit'` | `401 PREVIEW_TOKEN_REQUIRED` without token; `200` with token only | **Verified in Chromium network listener: 0 `carmen_session` cookies sent** |

---

## 3. Additional Security Controls Verified Intact

- **[FACT]** Backend role authorization (`authorizeRoleToolCall`) is now enforced inside `runAgentTurn` -> `executeTool` (`server/agent/orchestrator.ts:2642-2656`).
- **[FACT]** Existing SSRF DNS-pinning + 128-bit IPv6/RFC 4291 blocking (`server/security.ts`), host Git confinement (`server/git/gitService.ts`), PG tenant SQL `DO $$` blocking, AES-256-GCM vault + WebCrypto local key vault, and secret scrubbing all remain green across `npm run test:security`.
