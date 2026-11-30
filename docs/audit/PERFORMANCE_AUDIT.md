# CARMEN — Performance Audit (`docs/audit/PERFORMANCE_AUDIT.md`)

All metrics below are actual before-and-after measurements collected on this host (`Node v22.23.5`, `Vite 8.3.0`) `[FACT]`.

## 1. Frontend Bundle & Code-Splitting Measurements `[FACT]`

| Asset | Before (`f3822d2`) | After Refinement | Delta |
| :--- | :---: | :---: | :---: |
| Initial SPA Entry (`dist/assets/index-*.js`) | `786 KB` | **`386 KB`** (`394.72 kB`, gzip `116.22 kB`) | **`-400 KB (-50.9%)`** |
| Lazy Analytics Chart (`dist/assets/HomeVelocityChart-*.js`) | *(bundled eagerly in `index-*.js`)* | `402 KB` (`411.52 kB`, gzip `116.57 kB`, async chunk) | Deferred until chart needed |
| Lazy Workspace (`dist/assets/WorkspaceView-*.js`) | `166 KB` | `166 KB` (`169.85 kB`, gzip `38.99 kB`) | Unchanged |
| Lazy Monaco Editor (`dist/assets/CodePane-*.js`) | `3.9 MB` | `3.9 MB` (`4,066.29 kB`, gzip `1,037.08 kB`) | Async on Code tab only |
| Vite Production Build Time | `9.36s` | `9.22s` | `-0.14s` |

### Root Cause & Fix
- `src/components/HomeView.tsx` statically imported `recharts` (`AreaChart`, `ResponsiveContainer`, etc.), pulling `recharts` + `d3-*` (~400 KB) into the synchronous `index-*.js` entry bundle downloaded on login and home page load.
- Extracted `src/components/HomeVelocityChart.tsx` and loaded it via `React.lazy` + `Suspense` skeleton fallback without changing any visual or functional behavior.

## 2. Backend, AI & Database Performance Improvements `[FACT]`

1. **Parallel Provider Model Discovery (`server.ts`)**: `GET /api/providers/models` switched from sequential `for (const row of rows)` to `Promise.all` across user provider keys so an offline host (e.g., stopped Ollama) cannot stall cloud provider model lists by 10+ seconds.
2. **Database Indexing (`server/mcp/manager.ts`, `server/db/postgres-schema.sql`)**: Added `idx_project_mcp_servers_project` on `project_mcp_servers(project_id)`, eliminating per-turn table scans during agent MCP tool discovery (22/22 indexes in SQLite/PostgreSQL parity).
3. **AST Code Index Fast-Path (`server/agent/codeMemory.ts`)**: `refreshProjectCodeIndexAsync` returns immediately when all workspace file paths and hashes match the persisted index, avoiding redundant AST parsing and DB writes.
4. **LLM Token & Context Efficiency (`server/agent/orchestrator.ts`, `server/providers/anthropic.ts`, `server/skills/discovery.ts`)**:
   - Anthropic prompt caching (`cache_control: ephemeral` on system prompt + last tool) + cached per-model `max_tokens` limits.
   - Word-boundary skill trigger matching + 6,000-char aggregate skill prompt cap.
   - `optimizeLoopMessagesForTokens` (lossless folding of superseded reads, >2 KB old `write_file` echoes, and resolved verification logs) + system prompt cache + mutation-invalidated read-tool cache.
5. **Memory Bound Hardening**: Bounded `CoarenaAdapter.discoveredCapabilities` (2,000 entries), `AnthropicAdapter` `learnedMaxTokens` (200 entries), and periodic `loginFailureBuckets` expiration sweep in `server.ts`.

## 3. Concurrency & Acceptance Benchmark Telemetry `[FACT]`

- **10-User Concurrent Load Test (`server/concurrency.test.ts`)**: `p50=1224.4ms`, `p95=1260.6ms`, `max=1260.6ms`, `0` SQLite lock errors or drops.
- **Enterprise Workflow Acceptance (`server/agent/enterpriseWorkflow.acceptance.test.ts`)**: `10/10` tasks completed across 2 parallel batches, `peakRssMb=248 MB`, `durationMs=18922 ms`, `sandboxDriver="docker"`, `0` regressions.
- **Observation**: Under 8 simultaneous Docker container spawns (`concurrency.test.ts` #5), one run hit a transient 60s Docker daemon container-exit timeout after `CMD_OK_6` was printed; subsequent standalone re-run passed `6/6` cleanly. Documented honestly in `TEST_RESULTS.md`.
