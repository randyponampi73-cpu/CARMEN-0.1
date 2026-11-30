# CARMEN — AI Provider & Model Engine Audit (`docs/audit/AI_PROVIDER_AUDIT.md`)

## 1. Provider Preservation Matrix `[FACT]`

All **9 canonical providers** are preserved intact (verified by `server/providers/modelIdentity.test.ts` and `server/api.integration.test.ts`):

| Provider | Adapter File | Auth | Discovery | Streaming | Tool Calling | Vision | Pricing/Usage | Live API Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Groq** *(mandatory)* | `server/providers/openaiCompatible.ts` | Bearer key | `GET /openai/v1/models` + catalog fallback | SSE (`chat/completions`) | Native + unindexed fix + atomic validation | Catalog-driven | `stream_options.include_usage` + catalog | Offline/mock verified; Live **UNVERIFIED** (no API key in VM) |
| **OpenRouter** *(mandatory)* | `server/providers/openaiCompatible.ts` | Bearer + `HTTP-Referer` + `X-Title` | `GET /api/v1/models` + pricing parsing | SSE (`chat/completions`) | Native + unindexed fix + atomic validation | Catalog/metadata | `stream_options.include_usage` + API pricing | Offline/mock verified; Live **UNVERIFIED** |
| **Gemini** *(mandatory)* | `server/providers/gemini.ts` | Google API key (`@google/genai`) | `GET /v1beta/models` + catalog merge | `generateContentStream` + idle watchdog | Native `functionDeclarations` + `thoughtSignature` | Inline base64 | `promptTokenCount` + `candidatesTokenCount` + `thoughtsTokenCount` | Offline/mock verified; Live **UNVERIFIED** |
| **Coarena** *(mandatory, first-class)* | `server/providers/coarena.ts` | Bearer key (`coa_...`) | `GET /api/v1/models` + `GET /api/v1/limits` key auth check | SSE (`POST /api/v1/chat/completions`) + `x-should-retry` | Native + **unindexed fix + atomic validation** (repaired) | `capabilities.vision` | `stream_options.include_usage` + API pricing | Offline/mock verified; Live **UNVERIFIED** |
| **Anthropic** | `server/providers/anthropic.ts` | `x-api-key` + `anthropic-version` | `GET /v1/models` | SSE (`POST /v1/messages`) + prompt caching | Native `tool_use` + `TOOL_ARGS_TRUNCATED` | Base64 image blocks | `input_tokens` + `cache_read/creation_input_tokens` + learned `max_tokens` | Offline/mock verified; Live **UNVERIFIED** |
| **OpenAI** | `server/providers/openaiCompatible.ts` | Bearer key | `GET /v1/models` | SSE (`max_completion_tokens` for reasoning/gpt-5) | Native + unindexed fix + atomic validation | Image URL base64 | `stream_options.include_usage` + catalog | Offline/mock verified; Live **UNVERIFIED** |
| **Ollama** | `server/providers/localProviders.ts` + `src/lib/browserLocalOllama.ts` | Keyless (sentinel stripped) | `GET /api/tags` + `/v1/models` | SSE + Browser-Direct fallback | **Full OpenAI `tool_calls` streaming** (repaired) | User/config tri-state | `$0` / tier `free` | Offline/mock verified; Live daemon **UNVERIFIED** (`ollama` not installed) |
| **LM Studio** | `server/providers/localProviders.ts` + `src/lib/browserLocalOllama.ts` | Keyless (sentinel stripped) | `GET /v1/models` | SSE + Browser-Direct fallback | **Full OpenAI `tool_calls` streaming** (repaired) | User/config tri-state | `$0` / tier `free` | Offline/mock verified; Live daemon **UNVERIFIED** |
| **Custom** | `server/providers/openaiCompatible.ts` | Custom header or Bearer | `GET /models` or manual `customModels` | SSE (custom `chatPath`, HTTPS:443 policy) | Configurable (`yes`/`no`/`unknown`) | Configurable | `stream_options.include_usage` | Offline/mock verified; Live **UNVERIFIED** |

## 2. Coarena First-Class Deep Audit & Repairs `[FACT]`

Verified against `server/providers/coarena.ts`:
- **Strengths**: Dedicated adapter honoring Coarena OpenAPI (`/api/v1/models` public discovery, `/api/v1/limits` authenticated verification, `x-should-retry` + `retry-after-ms` retry handling, HTML gateway detection, capability caching, pricing extraction, secret scrubbing).
- **Defects Found & Fixed**:
  1. **Unindexed `tool_calls` collision** (`coarena.ts:568`): `tc.index ?? 0` merged multiple tool calls without explicit `index` into index `0`. Fixed to assign distinct slots by `tc.id` / monotonic index.
  2. **Partial tool-call emission before validation** (`coarena.ts:624-652`): Previously yielded `tool_call` #1 before detecting `TOOL_ARGS_TRUNCATED` on `tool_call` #2. Fixed to validate all pending calls atomically before yielding any.
  3. **Unbounded `discoveredCapabilities` map** (`coarena.ts:232`): Bounded to 2,000 entries to prevent unbounded memory growth.
  4. **Redundant `capabilities()` call** (`coarena.ts:424`): Reused already-resolved `caps` in `chatStream`.
- **Regression Test Added**: `server/masterAudit.regression.test.ts` (`Audit: CoarenaAdapter separates unindexed tool_calls and validates all pending tool calls atomically before yielding`).

## 3. Routing, Failover & Continuity `[FACT]`

- Multi-provider failover (`server/agent/router.ts`, `server/agent/orchestrator.ts`) preserves task context, rolls back partial assistant text via `text_reset`, tracks per-route health circuits (`providerHealthMonitor`), and accumulates cost per actual serving route (`totalCostUsd`).
- Parallelized `GET /api/providers/models` (`server.ts`) via `Promise.all` so an offline provider (e.g., stopped Ollama) never stalls cloud model discovery.
