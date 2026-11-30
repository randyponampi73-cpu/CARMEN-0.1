# CARMEN — Database Audit (`docs/audit/DATABASE_AUDIT.md`)

## 1. Dual-Engine Architecture (`server/db.ts`, `server/db/`) `[FACT]`

- **Supported Engines**:
  - **SQLite** (default, via Node 22 built-in `node:sqlite` `DatabaseSync` wrapped in `SqliteAsyncDbClient`).
  - **PostgreSQL** (`CARMEN_DB_DRIVER=postgres`, via `pg` Pool wrapped in `PostgresAsyncDbClient`, optional PgBouncer support in `docker-compose.yml`).
- **Migrations**: 11 versioned migrations (`001_deployments_table` through `011_git_and_locked_paths`) with parity between `server/db/migrations.ts` (SQLite) and `server/db/postgresMigrations.ts` (PostgreSQL), plus rollback verification in `server/db/postgres.test.ts`.
- **SQL Dialect Translation (`server/db/dialect.ts`)**: Translates SQLite placeholders (`?` -> `$1`), `datetime('now')`, and boolean flag columns (`enabled`, `approved`, `archived`, `is_server_env`, `fallback_used`) safely for PostgreSQL.

## 2. Verified Defects Repaired `[FACT]`

1. **PostgreSQL Transaction Propagation (`server/db/client.ts`)**:
   - *Root Cause*: `PostgresAsyncDbClient.transaction()` did not propagate the checked-out `PoolClient` to nested helper calls invoking `asyncDb.*`, risking partial writes or connection-pool deadlocks.
   - *Fix*: Added `AsyncLocalStorage<PgPoolClientLike>` transaction context propagation with nested `SAVEPOINT` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT` support.
2. **PostgreSQL Boolean Parity on `project_mcp_servers` (`server/db/postgres-schema.sql`, `server/mcp/manager.ts`)**:
   - *Root Cause*: `enabled` and `approved` used `INTEGER` and literal `= 1` in SQL, incompatible with strict PostgreSQL `BOOLEAN` columns.
   - *Fix*: Defined `BOOLEAN` in PostgreSQL schema with `ON DELETE CASCADE`, and parameterized queries via `dbBool(ACTIVE_DB_DRIVER, true)`.
3. **Missing Index on `project_mcp_servers(project_id)` (`server/mcp/manager.ts`, `server/db/postgres-schema.sql`)**:
   - *Root Cause*: `getDynamicMcpToolSpecsForProjectAsync` queries `WHERE project_id = ? AND enabled = ? AND approved = ?` on every agent turn without an index on `project_id`.
   - *Fix*: Added `CREATE INDEX IF NOT EXISTS idx_project_mcp_servers_project ON project_mcp_servers(project_id);` in both runtime DDL and `postgres-schema.sql` (now **22/22 indexes** in full SQLite/PostgreSQL parity).
4. **SQL Injection & Arbitrary File Write Hardening (`server/security.ts`, `server/db/postgres.ts`)**:
   - Blocked `VACUUM` unconditionally in `validateSqlSchemaSafe` (closing SQLite `VACUUM main INTO` file creation).
   - Hardened `validateTenantQuerySql` (21 `CORE_PLATFORM_TABLES`, dollar-quoted string stripping, quoted schema rejection, `SET`/`RESET search_path` & `set_config` block).

## 3. Verification Status

- **SQLite Engine, Migrations, Concurrency, Dialect & Rollback Unit Tests**: **PASS** (`server/db/postgres.test.ts`, `server/concurrency.test.ts`, `server/api.integration.test.ts`).
- **Live PostgreSQL Server Integration (`npm run test:postgres` against `TEST_POSTGRES_URL`)**: **UNVERIFIED — INSUFFICIENT EVIDENCE** in this VM (no local PostgreSQL daemon running; runs in CI Gate 8 with `postgres:16-alpine`).
