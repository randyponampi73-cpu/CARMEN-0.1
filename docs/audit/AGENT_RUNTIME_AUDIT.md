# CARMEN — AI Agent, Runtime & Sandbox Audit (`docs/audit/AGENT_RUNTIME_AUDIT.md`)

## 1. AI Agent Orchestration (`server/agent/`) `[FACT]`

- **Canonical Tools (22)**: Defined in `server/agent/toolRegistry.ts` (`CANONICAL_AGENT_TOOLS`) with explicit `category`, `requiredPermission`, `mutating`, `parallelSafe`, and strict argument validation (`validateToolArguments`), plus dynamic project-scoped approved MCP tools (`server/mcp/manager.ts`).
- **Execution Pipeline (`server/agent/orchestrator.ts`)**:
  - Pre-turn workspace checkpoint capture (bounded LRU + TTL) and persisted `locked_paths_json` enforcement (`FILE_LOCKED`).
  - Optional dynamic skill preflight (`server/skills/`): built-in Agent Core remains 100% functional if skills are disabled or fail (`skillOptional.test.ts`).
  - Parallel pure read-only tool batching (`isParallelReadOnlyTool`) with serialized mutation/verification execution.
  - **Token & Context Optimizations Applied**:
    - `optimizeLoopMessagesForTokens`: losslessly folds superseded `read_file` outputs, large (>2 KB) `write_file` payloads >2 assistant turns old, and resolved verification failures.
    - `compactLoopMessages`: drops atomic `(assistant[toolCalls] + matching tool*)` groups together and now executes **before** `normalizeMessagesForRoute`.
    - System prompt caching per `(routeKey, useStructuredFallback, lastMutationEventIdx, currentLastError, planStepsSig)`.
    - Mutation-invalidated per-turn read cache (`READ_CACHEABLE_TOOLS`) + repeated succeeding read-only loop breaker (`>= 5x`).
    - Truncation stagnation breaker (`>= 2` consecutive empty truncated continuations) & premature prose-promise retry in `build` mode.
  - **Verification Gate & Self-Healing**:
    - `alreadyVerifiedPostMutation` requires EVERY applicable check (`validate_project`, `build_project` if `scripts.build`, `run_tests` if `scripts.test`) to have its latest post-mutation status equal `'success'`; generic `run_command` no longer bypasses auto-verification.
    - `failedVerificationCycles` increments once per verification pass (not once per individual failing check).
    - Rollback-on-regression restores `preRepairSnapshot` if a repair attempt increases failure count.
    - Workflow state timeouts (`server/agent/workflowStateMachine.ts:1588`) now honor `spec.defaultTimeoutMs` (90s/120s) instead of clamping to 60s.
    - Workflow execution (`server.ts`) now meters shared-key usage (`recordSharedKeyCompletionUsage`) and treats `verification_gate === 'verified_fail'` as task failure.

## 2. Runtime, Preview & Sandbox Isolation (`server/runtime/`) `[FACT]`

- **Isolation Drivers (`server/runtime/isolation.ts`)**:
  - Supports Docker/Podman containers (`--cap-drop=ALL`, non-root user, memory/CPU/PID limits, `--network=none` or confined egress proxy, read-only rootfs options) and Linux namespace fallback (`unshare`).
  - Non-root namespace fallback hardened to drop all capabilities via `setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs`.
  - Added `stdinPipe?: boolean` (`-i` in Docker args + piped stdin) so sandboxed MCP `stdio` clients (`server/mcp/client.ts`) communicate over JSON-RPC cleanly without weakening isolation.
- **Sandbox Command & Dependency Controls (`server/runtime/sandbox.ts`)**:
  - `hasDisallowedPackageSource` blocks aliased URL/git/file specifiers (`evil@https://...`) and unscoped `owner/repo` shorthands while permitting scoped registry packages (`@scope/pkg`).
  - `activeProjectCommands` reserved synchronously before `await startRegistryEgressProxy()` with cleanup on early exit/error.
  - Eliminated runtime circular import with `server/runtime/preview.ts` via `registerPreviewCacheInvalidator()`.
- **Preview & Backend Runtime (`server/runtime/preview.ts`, `server/runtime/backendRuntime.ts`)**:
  - Sandboxed Tailwind v4 compilation blocks `@plugin` RCE and host `@import` reads.
  - Fixed HTTP `204`/`205`/`304` `new Response(null, ...)` handling in iframe fetch bridge and skipped HTML comments when injecting CSP/runtime bridge.
  - Added `unlinkIfSymlink` & `ensureConfinedRuntimeDir` before writing esbuild backend bundles and launcher scripts.
- **Acceptance Evidence `[FACT]`**: `test:acceptance` ran with `sandboxDriver: "docker"`, `osLevelIsolation: true`, `10/10` tasks completed, `0` regressions, `peakRssMb: 248`.
