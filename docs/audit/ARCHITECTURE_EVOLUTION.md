# CARMEN — Architecture Evolution & Engineering Readiness

## 1. Strategic Direction (Evidence-Based Positioning)

[ANALYSIS] CARMEN's architecture differentiates itself from purely browser-bundled single-shot UI generators through:
1. **Isolated Full-Stack Server & Database Runtime:** Native Node 22 + per-project isolated SQLite (and PostgreSQL tenant schemas), custom backend execution (`server/runtime/backendRuntime.ts`), and OS/Docker sandbox execution (`server/runtime/sandbox.ts`).
2. **Multi-Stage Persistent Engineering Workflows:** PRD -> Architecture -> Task DAG -> Parallel File-Lock Execution -> Checkpointing -> Rollback (`server/agent/workflowEngine.ts`, `server/agent/workflowStateMachine.ts`) with persistent AST code memory (`server/agent/codeMemory.ts`).
3. **Defense-in-Depth Security Boundaries:** Multi-layer preview iframe isolation (canonical URL validation, token-only bridge auth, zero parent cookie leakage, `/api/*` isolation), backend role-based tool authorization, DNS-pinned SSRF protection, and encrypted credential vaults.
4. **Provider & Deployment Independence:** 9 AI providers (cloud + local Ollama/LM Studio/vLLM), 75 built-in skills, MCP integration, SQLite-first default with zero external infra required, and optional PostgreSQL + Redis scaling.

---

## 2. Architectural Improvements Delivered in This Cycle

1. **Preview Bridge Security Architecture:** Established a hard four-layer trust boundary separating untrusted preview iframe code from authenticated CARMEN platform APIs (`src/lib/previewState.ts`, `src/components/workspace/PreviewPane.tsx`, `server/security.ts`, `server.ts`).
2. **Unified Workflow Control Plane:** Consolidated execution leasing, `AbortController` cancellation, optimistic CAS revisioning, and locked checkpoint rollback across workflow engine and HTTP routes (`server/agent/workflowEngine.ts`, `server/agent/orchestrator.ts`, `server.ts`).
3. **Verification-Driven Task Completion:** Replaced boolean exception checks with structured task verification contracts (`WorkflowTaskVerificationReport`) and backend-enforced role policies (`roleContext`).
4. **Multi-Instance Quota Atomicity:** Upgraded `server/providers/sharedQuota.ts` with PostgreSQL transaction-scoped advisory locking and conditional SQL cap updates.

---

## 3. Honest Comparison & Benchmark Status

- **[FACT]** CARMEN includes an automated internal benchmark & competitive evaluation test harness (`server/agent/benchmark.test.ts`, `server/agent/competitiveBenchmark.test.ts`, `server/agent/enterpriseWorkflow.acceptance.test.ts`) measuring real task completion, build/test success, recovery, and AST context retrieval on local deterministic fixtures.
- **[NOT VERIFIED — insufficient evidence]** Live head-to-head benchmark runs comparing CARMEN against Bolt.new or v0.app on external real-world prompts have **NOT** been executed in this environment (no live external provider credentials or competitor API runners). No parity or superiority claims are fabricated.

---

## 4. Recommended Next Evolution Milestones (P3 Roadmap)

1. **Distributed Workflow Leasing (Multi-Instance):** Back `activeWorkflowExecutions` with an optional Redis/PostgreSQL lease table + heartbeat TTL when running multiple Express replicas behind a load balancer.
2. **Live Streaming SSE for Workflow Execution:** Add an SSE progress stream (`GET /api/projects/:id/workflows/:workflowId/stream`) so the workspace UI displays live per-task structured verification reports, file diffs, and real-time cancellation status.
3. **Binary Asset Quota Accounting:** Extend `checkUserStorageQuota` in `server.ts` to include binary workspace assets stored on disk (such as imported images/fonts) alongside `project_files` text content.
4. **Live PostgreSQL & Redis CI Matrix:** Add a GitHub Actions service container job (`postgres:16`, `redis:7`) running `npm run test:postgres` and multi-worker concurrency stress tests against real PG + Redis.
