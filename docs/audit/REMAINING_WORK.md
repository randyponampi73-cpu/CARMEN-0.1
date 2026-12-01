# CARMEN — Remaining Work & Unverified Environments

This document records all remaining P2/P3 improvements and explicitly lists every capability that could NOT be verified in this offline/sandboxed VM.

---

## 1. Remaining Engineering Backlog (Non-Blocking P2 / P3)

| Priority | Item | Location | Notes |
|---|---|---|---|
| **P2** | Binary asset byte accounting in per-user storage quota (`B-11`) | `server.ts:2441-2461` (`checkUserStorageQuota`) | Currently sums `LENGTH(pf.content)` in `project_files`; disk-only binary assets imported via ZIP are bounded by ZIP import limits (`CARMEN_MAX_FILE_BYTES`) but not summed into `checkUserStorageQuota`. |
| **P2** | Multi-instance distributed workflow lease | `server/agent/workflowEngine.ts:65` (`activeWorkflowExecutions`) | Currently enforces exclusive in-process leasing + cross-process DB CAS revision checks. Adding a DB/Redis heartbeat lease would prevent two separate Node processes from starting the same workflow simultaneously before the first CAS commit. |
| **P3** | Real-time SSE progress stream for workflow runs | `server.ts`, `src/components/WorkspaceView.tsx` | Production `POST /execute` currently responds upon run completion; adding SSE streaming would surface live task verification reports and cancel feedback in the UI. |
| **P3** | Bundle chunk size optimization (`CodePane` Monaco chunk ~4 MB raw / 1 MB gzip) | `vite.config.ts`, `src/components/workspace/CodePane.tsx` | Already lazy-loaded; Vite warns on chunks > 500 kB due to Monaco language workers. |
| **P3** | Live reproducible benchmark suite against real LLMs | `server/agent/competitiveBenchmark.test.ts` | Current benchmark suites verify deterministic harnesses locally; live model accuracy/latency evaluation requires external API keys. |

---

## 2. Explicitly Unverified Items (`[NOT VERIFIED — insufficient evidence]`)

1. **Live PostgreSQL Server Execution:** `TEST_POSTGRES_URL` is not provisioned in this VM (`server/db/postgres.integration.test.ts` requires a running PostgreSQL server; unit/mock PG tests in `server/db/postgres.test.ts` DID pass).
2. **Live Redis Cluster / Failover:** `REDIS_URL` is not provisioned in this VM (Redis config validation and Lua script structure were inspected; live multi-node rate-limit/quota failover was not executed).
3. **Live Cloud Run / Reverse Proxy IAP Deployment:** Google AI Studio / Cloud Run HTTPS reverse proxy behavior and Caddy ACME TLS certificate provisioning were not tested against a live public domain.
4. **Live External AI Provider Calls:** Live outbound calls to OpenAI, Anthropic, Gemini, OpenRouter, Groq, DeepSeek, Coarena, or local Ollama daemon were not run due to offline sandbox constraints and no live credentials.
5. **Offline `npm` Registry Constraints:** VM environment returns `EALLOWREMOTE` for remote npm tarball fetches; no packages were added or upgraded (`npm audit` against remote advisory DB cannot execute offline).
6. **Live Competitor Benchmarks (Bolt.new / v0.app):** Not executed; no external comparison scores claimed.
