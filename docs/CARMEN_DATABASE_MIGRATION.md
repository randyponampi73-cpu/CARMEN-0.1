# CARMEN — Database & Migration Verification

**Date:** `2026-12-06`  
**Supported Drivers:** SQLite (`node:sqlite`, default) and PostgreSQL (`pg`, opt-in via `CARMEN_DB_DRIVER=postgres` + `DATABASE_URL`)

---

## 1. Dual-Database Architecture Audit

`[FAKTA]` Tidak ada perubahan skema destruktif, tidak ada penghapusan data pengguna, dan tidak ada reset database yang dilakukan selama refactoring ini.

| Component | File | Verified Behavior |
|---|---|---|
| Driver & Initialization | `server/db.ts` | Memilih `sqlite` (default) atau `postgres` secara fail-fast bila `CARMEN_DB_DRIVER=postgres` tanpa `DATABASE_URL`. |
| Async Abstraction & Pooling | `server/db/client.ts` | `SqliteAsyncDbClient` dan `PostgresAsyncDbClient` dengan pool config (`PG_POOL_MAX`, `PG_IDLE_TIMEOUT_MS`), PgBouncer transaction-mode support, `SSL`/`PGSSLMODE` validation, dan transaction cleanup. |
| SQL Dialect & Lexer | `server/db/dialect.ts`, `server/db/sqlLexer.ts` | Translasi deterministik query SQLite -> PostgreSQL (`?` -> `$1`, `datetime('now')`, `OCTET_LENGTH`, `ON CONFLICT`, dollar-quoted strings, E-strings, nested comments). |
| Repositories | `server/db/repositories.ts` | Pola akses data konsisten untuk SQLite & PostgreSQL. |
| SQLite Migrations | `server/db/migrations.ts` | 13 migrasi bernomor (`001..009`, `011..014_workflow_execution_leases`) yang idempoten, transactional, dan memiliki `rollbackLastSqliteMigration`. |
| PostgreSQL Migrations & Schema | `server/db/postgresMigrations.ts`, `server/db/postgres-schema.sql` | 14 migrasi bernomor (`001..014_workflow_execution_leases`) dengan `rollbackLastPostgresMigration` dan `bootstrapPostgresDatabase`. |
| Tenant Database Isolation | `server/db/postgres.ts`, `server/runtime/sandbox.ts` | SQLite: file DB terisolasi per proyek dalam direktori sandbox proyek; PostgreSQL: skema `tenant_<hash>` terisolasi dengan `REVOKE ALL ON SCHEMA ... FROM PUBLIC`, `CARMEN_PG_TENANT_ROLE`, dan validasi AST/lexer `validateTenantQuerySql`. |
| Concurrency & Locking | `server/providers/sharedQuota.ts`, `server/agent/workflowEngine.ts`, `server/services/projectQuotaService.ts` | `pg_advisory_xact_lock` pada PG untuk shared quota; tabel `workflow_execution_leases` (migrasi `014`) dengan atomic `INSERT ... ON CONFLICT DO NOTHING` + heartbeat; `withUserStorageLock` serialisasi per-user untuk quota penyimpanan. |

---

## 2. Migration & Backward-Compatibility Checklist

- `[FAKTA]` **Backward Compatibility:** 100% — Tidak ada tabel, kolom, atau constraint eksisting yang diubah/dihapus pada refactoring ini.
- `[FAKTA]` **SQLite Live Verification:** Diuji nyata di seluruh `test:unit`, `test:skills`, `test:concurrency`, `test:reliability`, `test:integration`, `test:acceptance`, dan `test:e2e`.
- `[FAKTA]` **PostgreSQL Dialect & Migration Unit Tests (`server/db/postgres.test.ts`):** **12/12 PASS** (mencakup migrasi, rollback, tenant schema SQL isolation, transaction rollback, JSONB/boolean parity, dan adversarial SQL injection checks).
- `[BELUM DIVERIFIKASI]` **Live PostgreSQL Server Execution (`server/db/postgres.integration.test.ts`):** 6/6 test berstatus `SKIP` di VM ini karena `TEST_POSTGRES_URL` / server PostgreSQL lokal tidak tersedia; diuji otomatis di CI Gate 8 (`.github/workflows/ci.yml:123-161`) melawan `postgres:16-alpine`.
