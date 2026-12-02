# CARMEN — Remaining Work & Unverified Environments

This document records remaining non-blocking engineering backlog items and explicitly lists external environments that remain `[UNVERIFIED]`.

---

## 1. Remaining Engineering Backlog

| Priority | Item | Location | Notes |
|---|---|---|---|
| **P1** | Session token hash upgrade (64-bit -> 256-bit SHA-256) | `server/security.ts` (`sha256`) | Requires dual-lookup migration window so active sessions are not invalidated abruptly. |
| **P2** | Continue incremental route extraction from `server.ts` | `server.ts`, `server/routes/` | `systemRoutes.ts` & `deploymentRoutes.ts` extracted cleanly; auth, projects, workflows, git, skills, and preview routes can follow the same zero-breaking-change registrar pattern. |
| **P2** | Legacy MCP `sse` transport support | `server/mcp/client.ts` | Streamable HTTP (`Mcp-Session-Id`) and stdio transports are implemented; legacy SSE (`event: endpoint` -> POST) remains backlog. |
| **P2** | Wire remaining 4/12 engineering roles into workflow router | `server/agent/roles.ts`, `server/agent/workflowEngine.ts` | `research_engineer`, `performance_engineer`, `integration_engineer`, `code_reviewer` policies exist but are not yet dynamically routed in `resolveRoleForWorkflowState`. |
| **P2** | Multi-instance distributed workflow lease | `server/agent/workflowEngine.ts` | In-process lease + DB CAS revision checks exist; Redis/DB heartbeat lease needed for multi-replica concurrent starts. |
| **P2** | Binary asset byte accounting in per-user storage quota | `server.ts` (`checkUserStorageQuota`) | Disk-only ZIP binary assets are bounded by `CARMEN_MAX_FILE_BYTES`, not yet summed into DB text-byte quota. |
| **P3** | Live LLM benchmark suite & URL routing / OAuth / CRDT | `server/agent/competitiveBenchmark.test.ts`, `src/App.tsx` | Live model evaluation requires live API keys; single-owner SPA model currently in place. |

---

## 2. Explicitly Unverified Environments (`[UNVERIFIED]`)

1. **Live Redis Cluster / Failover:** `REDIS_URL` is not provisioned in this VM.
2. **Live External AI Provider Calls:** Live outbound calls to Gemini, Groq, OpenRouter, Coarena, OpenAI, Anthropic, Ollama, and LM Studio were not executed due to absence of live credentials/daemons.
3. **Live Cloud Deployment & Public TLS:** Live Vercel/Netlify/Cloudflare token deploys, GitHub.com remote push/PR, and public-domain Caddy ACME TLS were not executed.
4. **Live Competitor Benchmarks:** Replit Agent, Google AI Studio, Bolt.new, v0, and Lovable were not benchmarked live.
