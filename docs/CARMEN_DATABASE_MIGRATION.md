# CARMEN — Database & Migration Verification (PostgreSQL-Only Platform DB)

**Date:** `2026-12-07`  
**Platform Database Driver:** **PostgreSQL 16+ ONLY** (`pg`, `DATABASE_URL` required; fail-closed without fallback)  
**Generated User App Sandbox Exception:** Per-project isolated SQLite file (`data/sandboxes/<projectId>.db`) inside each project's execution sandbox, clearly reported as `sqlite-isolated-file` with `platformDatabase: "postgres"` on `GET /api/projects/:id/database`.

---

## 1. PostgreSQL-Only Platform Architecture

`[FAKTA]` Seluruh lapisan database platform CARMEN kini menggunakan **PostgreSQL secara eksklusif** (zero SQLite fallback untuk database platform; `server/db/migrations.ts` telah dihapus dan `CARMEN_DB_DRIVER=sqlite` ditolak fail-closed).

| Component | File | Verified Behavior |
|---|---|---|
| Driver & Fail-Closed Guard | `server/db/postgres.ts`, `server/config/envConfig.ts` | Mengunci `CarmenDbDriver = 'postgres'`; menolak `CARMEN_DB_DRIVER=sqlite` (`DB_DRIVER_INVALID`) dan menolak startup tanpa `DATABASE_URL` (`POSTGRES_CONFIG_INVALID`). |
| Async Client & Pooling | `server/db/client.ts` | `PostgresAsyncDbClient` dan `LazyPostgresAsyncDbClient` (O(1) bound pool reuse) dengan konfigurasi pool (`PG_POOL_MAX`, `PG_IDLE_TIMEOUT_MS`), PgBouncer transaction-mode support, validasi TLS `PGSSLMODE`, dan transaction savepoints/cleanup. |
| SQL Dialect & Lexer | `server/db/dialect.ts`, `server/db/sqlLexer.ts` | Translasi deterministik placeholder `?` -> `$1`, `datetime('now')`, `OCTET_LENGTH`, `ON CONFLICT`, dollar-quoted strings, E-strings, dan nested comments. |
| Repositories | `server/db/repositories.ts` | Lapisan repository async seragam berbasis `AsyncDbClient` di atas PostgreSQL. |
| PostgreSQL Migrations & Schema | `server/db/postgresMigrations.ts`, `server/db/postgres-schema.sql` | 14 migrasi bernomor (`001..014_workflow_execution_leases`) yang idempoten & transactional dengan `rollbackLastPostgresMigration` dan `bootstrapPostgresDatabase`. |
| Legacy SQLite One-Shot Importer | `scripts/migrate-sqlite-to-postgres.ts` | Migrasi read-only & transactional 28 tabel dalam urutan FK ketat, normalisasi boolean (`0/1 -> false/true`), fallback aman untuk JSONB rusak, `--dry-run`, dan idempoten (`ON CONFLICT DO NOTHING`). |
| Backup & Restore Runbook | `scripts/pg-backup-restore.sh` | Backup `pg_dump --format=custom`, checksum SHA-256 + verifikasi `pg_restore --list`, dan restore transactional berpagar `--confirm`. |
| Concurrency & Locking | `server/providers/sharedQuota.ts`, `server/agent/workflowEngine.ts`, `server/services/projectQuotaService.ts` | `pg_advisory_xact_lock` untuk shared quota; tabel `workflow_execution_leases` (migrasi `014`) dengan atomic `INSERT ... ON CONFLICT DO NOTHING` + heartbeat; `withUserStorageLock` untuk quota penyimpanan. |

---

## 2. Live PostgreSQL 16 Verification Results

- `[FAKTA]` **All Platform Test Suites Executed Against Live PostgreSQL 16** (`TEST_POSTGRES_URL` + isolated throw-away DB per test file via `server/testing/postgresTestEnv.ts`):
  - `test:unit`, `test:skills`, `test:runtime`, `test:security`, `test:git`, `test:benchmark`, `test:competitive`, `test:reliability`, `test:concurrency`, `test:integration`, `test:acceptance`, dan `test:postgres` seluruhnya berjalan terhadap server PostgreSQL 16 nyata.
- `[FAKTA]` **Legacy SQLite -> PostgreSQL Migration Test (`server/db/migrateSqliteToPostgres.test.ts`):** Memverifikasi `--dry-run`, migrasi 8 tabel end-to-end dengan konversi boolean/JSONB (termasuk normalisasi JSON rusak), dan idempotensi pada eksekusi ulang.
- `[FAKTA]` **Docker Compose & CI/CD:** `docker-compose.yml` menyalakan `postgres:16-alpine` secara default (`app.depends_on.postgres.condition: service_healthy`) dan `.github/workflows/ci.yml` menyertakan service `postgres:16-alpine` pada seluruh job CI termasuk Docker smoke test.
