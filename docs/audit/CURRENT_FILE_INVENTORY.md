# CARMEN — File Audit Register (Complete)

**Repository:** `https://github.com/randyponampi73-cpu/Carmen1.git`  
**Branch:** `main`  
**Baseline HEAD:** `75d60b327aacbe4bf391f8e15864e62bbd238d01`  
**Total Files Registered:** **322** (318 baseline tracked + 4 new remediation modules)

## Summary Counts

| Status | Count |
|---|---:|
| `READ_AND_FIXED` | **23** |
| `READ_AND_AUDITED` | **254** |
| `READ_NOT_CHANGED` | **42** |
| `BINARY_INSPECTED` | **2** |
| `GENERATED_FILE` | **1** |
| `UNREADABLE` | **0** |
| `NOT_APPLICABLE` | **0** |

## Full File Register

| File | Status | Notes |
|---|---|---|
| `.dockerignore` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `.env.example` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `.github/workflows/ci.yml` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `.gitignore` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `Caddyfile` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `Dockerfile` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `README.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `THIRD_PARTY_NOTICES.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docker-compose.yml` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docker/seccomp-unshare.json` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `docs/ARCHITECTURE.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docs/AUDIT.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docs/COMPETITIVE_BENCHMARK.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docs/CONFIGURATION.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docs/ENGINEERING_GAP_ANALYSIS.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docs/FINAL_PRECOMMIT_AUDIT.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docs/IMPLEMENTATION_PROGRESS.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docs/IMPLEMENTATION_ROADMAP.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docs/SECURITY_REVIEW.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `docs/aistudio/PRD_CARMEN_bcc157dc.pdf` | `BINARY_INSPECTED` | Dokumen PDF biner (metadata & jenis file diperiksa) |
| `docs/aistudio/Paste_November_18__2026_-_8_58PM_d567f821` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/aistudio/Paste_November_26__2026_-_11_53PM_008546e2` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/aistudio/projectTemplates_d780dba2.pdf` | `BINARY_INSPECTED` | Dokumen PDF biner (metadata & jenis file diperiksa) |
| `docs/archive/AUDIT_ARCHITECTURE.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/AUDIT_BASELINE.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/AUDIT_FILE_INVENTORY.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/AUDIT_PROGRESS.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN1_COMPLETE_ENGINEERING_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN1_FINAL_AUDIT_REPORT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN1_PRODUCTION_READINESS.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN1_REPAIR_CHANGELOG.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN1_SECURITY_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN1_TEST_VERIFICATION.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_ENGINEERING_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_IMPLEMENTATION_PROGRESS.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_MASTER_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_MODEL_IDENTITY_REPORT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_PROGRESS.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_SECURITY_REPORT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_SKILL_INVENTORY.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_SKILL_RESEARCH_REPORT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_SKILL_SECURITY.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_SKILL_SYSTEM_SPEC.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/archive/CARMEN_TEST_VERIFICATION_REPORT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/AGENT_RUNTIME_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/AI_PROVIDER_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/ARCHITECTURE_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/ARCHITECTURE_EVOLUTION.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/CURRENT_AUDIT_REPORT.md` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `docs/audit/CURRENT_FILE_INVENTORY.md` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `docs/audit/CURRENT_FINDINGS.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/CURRENT_VERIFICATION.md` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `docs/audit/DATABASE_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/DEPENDENCY_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/FINAL_REPORT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/FIXES_APPLIED.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/GIT_CHANGE_SUMMARY.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/IMPLEMENTATION_REPORT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/PERFORMANCE_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/PROJECT_INVENTORY.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/REMAINING_ISSUES.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/REMAINING_WORK.md` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `docs/audit/SECURITY_AUDIT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/SECURITY_REPORT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/TEST_AND_VERIFICATION_REPORT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/TEST_RESULTS.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `docs/audit/WORKFLOW_RELIABILITY_REPORT.md` | `READ_NOT_CHANGED` | Dokumen arsip/historis diperiksa tanpa modifikasi |
| `eslint.config.mjs` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `index.html` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `metadata.json` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `package-lock.json` | `GENERATED_FILE` | Lockfile disinkronkan via npm install --package-lock-only --ignore-scripts (F-001) |
| `package.json` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `public/favicon.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/ATTRIBUTION.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/anthropic.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/claude-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/coarena.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/cohere-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/custom.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/deepseek-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/gemini-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/google-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/grok.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/groq.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/huggingface-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/lmstudio.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/meta-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/microsoft-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/mistral-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/nvidia-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/ollama.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/openai.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/openrouter.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/perplexity-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/qwen-color.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/unknown.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `public/logos/xai.svg` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `scripts/e2e.playwright.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `scripts/export-release-zip.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server.ts` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `server/agent/architectureMap.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/astGraph.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/astIndexer.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/benchmark.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/codeMemory.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/codeMemory.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/competitiveBenchmark.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/enterpriseWorkflow.acceptance.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/monorepo.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/orchestrator.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/orchestrator.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/parser.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/parser.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/planner.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/projectIntelligence.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/projectIntelligenceAst.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/projectMemory.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/roles.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/roles.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/router.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/router.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/selfHealing.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/skillOptional.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/toolRegistry.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/webTools.adversarial.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/webTools.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/webTools.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/workflowEngine.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/workflowStateMachine.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/agent/workflowStateMachine.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/api.integration.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/concurrency.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/config/envConfig.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/config/envConfig.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/data/model-catalog.json` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/db.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/db/client.ts` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `server/db/dialect.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/db/migrations.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/db/postgres-schema.sql` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/db/postgres.integration.test.ts` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `server/db/postgres.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/db/postgres.ts` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `server/db/postgresMigrations.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/db/repositories.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/db/sqlLexer.ts` | `READ_AND_FIXED` | Modul baru hasil remediasi forensik (F-002 / F-006 / F-007) |
| `server/deploy/adapters.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/deploy/deploy.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/export/zipExporter.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/git/gitService.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/git/gitService.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/masterAudit.regression.test.ts` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `server/mcp/client.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/mcp/manager.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/mcp/mcp.adversarial.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/mcp/mcp.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/mcp/routes.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/mcp/types.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/providers/anthropic.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/providers/catalog.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/providers/coarena.ts` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `server/providers/gemini.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/providers/index.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/providers/localProviders.adversarial.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/providers/localProviders.ts` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `server/providers/modelIdentity.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/providers/ollama.integration.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/providers/openaiCompatible.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/providers/providers.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/providers/sharedQuota.ts` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `server/providers/types.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/reliability.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/routes/deploymentRoutes.ts` | `READ_AND_FIXED` | Modul baru hasil remediasi forensik (F-002 / F-006 / F-007) |
| `server/routes/systemRoutes.ts` | `READ_AND_FIXED` | Modul baru hasil remediasi forensik (F-002 / F-006 / F-007) |
| `server/runtime/backendRuntime.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/runtime/browserVerifier.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/runtime/browserVerifier.ts` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `server/runtime/egressProxy.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/runtime/isolation.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/runtime/isolation.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/runtime/preview.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/runtime/redisConfig.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/runtime/resourceBudget.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/runtime/sandbox.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/security.adversarial.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/security.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/security.ts` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `server/skills/composer.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/creator.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/discovery.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/executor.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/importExport.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/index.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/marketplace.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/parser.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/permissions.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/registry.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/skills.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/types.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/skills/validator.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/templates/projectTemplates.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/templates/projectTemplates.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/templates/selectStarterTemplate.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `server/templates/starterFiles.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `shared/modelIdentity.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/agents/skill-creator/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/agents/skill-creator/references/skill-schema.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/agents/skill-validator/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/ai-engineering/agent-orchestration-prompt-injection-defense/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/ai-engineering/llm-multi-provider-tool-calling/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/ai-engineering/rag-embeddings-vector-context-memory/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/api/graphql-websocket-sse-engineering/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/api/rest-openapi-versioning/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/api/webhook-security-third-party-integrations/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/architecture/api-design/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/architecture/architecture-review/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/architecture/microservices-event-driven-ddd/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/architecture/modular-monolith-clean-architecture/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/architecture/multi-tenant-saas-architecture/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/architecture/system-design/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/architecture/technical-documentation/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/backend/background-jobs-queues-caching/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/backend/go-rust-java-backend-patterns/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/backend/nodejs-express-fastify-architecture/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/backend/python-fastapi-django-engineering/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/cloud/cloud-aws-gcp-azure-cloudflare/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/cloud/serverless-edge-object-storage/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/database/data-integrity-audit/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/database/database-design/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/database/database-design/references/sqlite-postgres-parity.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/database/migration-management/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/database/mongodb-nosql-modeling/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/database/postgresql-production-engineering/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/database/prisma-drizzle-orm-architecture/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/database/redis-caching-rate-limiting/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/database/sql-optimization/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/debugging/autonomous-root-cause-rollback/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/debugging/backend-database-network-diagnostics/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/debugging/bug-fixing/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/debugging/error-diagnosis/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/debugging/performance-debugging/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/debugging/regression-analysis/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/debugging/typescript-react-build-repair/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/development/backend-development/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/development/code-generation/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/development/code-review/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/development/frontend-design/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/development/fullstack-development/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/development/refactoring/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/devops/caddy-nginx-reverse-proxy-linux/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/devops/ci-cd-automation/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/devops/deployment-management/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/devops/docker-management/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/devops/environment-configuration/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/devops/kubernetes-iac-observability/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/frontend/nextjs-fullstack-architecture/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/frontend/react-typescript-engineering/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/frontend/tailwind-design-systems/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/frontend/vue-svelte-frontend-patterns/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/frontend/web-accessibility-performance/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/mobile/capacitor-mobile-security-performance/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/mobile/mobile-pwa-responsive-engineering/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/release/production-readiness-rollback-verification/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/release/vercel-netlify-cloudflare-pages-release/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/security/dependency-audit/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/security/oauth2-oidc-jwt-session-security/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/security/owasp-ssrf-csrf-xss-sqli-defense/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/security/secret-detection/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/security/security-audit/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/security/security-audit/references/owasp-checklist.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/security/threat-modeling-secure-uploads/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/security/vulnerability-analysis/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/testing/e2e-testing/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/testing/playwright-browser-regression-testing/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/testing/tdd-mocking-coverage-engineering/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/testing/test-execution/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/testing/test-failure-analysis/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/testing/test-generation/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `skills/testing/vitest-jest-unit-integration-testing/SKILL.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/App.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/AppHeader.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/AuthView.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/ConfirmDialog.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/CustomSelect.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/ErrorBoundary.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/HomeVelocityChart.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/HomeView.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/ModelIdentityBadge.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/ProjectsView.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/ProviderBadge.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/SettingsView.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/SkillsView.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/ToastContainer.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/WorkspaceView.tsx` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `src/components/workspace/ActivityPane.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/workspace/ChatPanel.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/workspace/CodePane.tsx` | `READ_AND_FIXED` | Diaudit & diperbaiki pada sesi forensik ini |
| `src/components/workspace/DatabasePane.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/workspace/DeployModal.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/workspace/GitModal.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/workspace/PreviewPane.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/workspace/TerminalPane.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/workspace/WorkflowModal.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/components/workspace/WorkspaceModals.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/hooks/useMediaQuery.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/i18n.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/index.css` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/lib/api.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/lib/browserLocalOllama.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/lib/browserLocalOllama.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/lib/localKeyVault.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/lib/localKeyVault.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/lib/monacoSetup.ts` | `READ_AND_FIXED` | Modul baru hasil remediasi forensik (F-002 / F-006 / F-007) |
| `src/lib/previewCapture.adversarial.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/lib/previewState.test.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/lib/previewState.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/lib/theme.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/main.tsx` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `src/types.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `tsconfig.json` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `vite.config.ts` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
| `walkthrough.md` | `READ_AND_AUDITED` | Diaudit penuh pada baseline & diverifikasi lewat quality gates |
