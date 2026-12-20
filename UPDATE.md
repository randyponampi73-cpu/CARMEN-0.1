# Updating CARMEN Safely

CARMEN includes a built-in safe update workflow designed to protect your `.env` configuration, persistent Docker volumes, and PostgreSQL data during every upgrade.

---

## Standard Update Command

### Linux / macOS

```bash
./carmen.sh update
```

### Windows (PowerShell)

```powershell
.\carmen.ps1 update
```

---

## What the Update Workflow Does Automatically

1. **Verifies installation & `.env`** — confirms Docker is running and required secrets/configuration are valid.
2. **Creates an automatic pre-update safety backup** — dumps PostgreSQL and archives `carmen_data` into `backups/carmen-backup-<timestamp>-pre-update` with SHA-256 verification before changing anything.
3. **Pulls the latest code** — runs `git pull --ff-only` if your repository is clean (skips pull safely if you have local edits or pass `--skip-pull` / `-SkipPull`).
4. **Preserves `.env` & secrets** — never overwrites your configuration or rotates `ENCRYPTION_SECRET` / `SESSION_SECRET` / `POSTGRES_PASSWORD`.
5. **Rebuilds the CARMEN application image** — updates frontend bundle, server runtime, and built-in skills cleanly.
6. **Applies database migrations idempotently** — waits for PostgreSQL health and executes `server/db/runMigrations.ts` inside the updated container.
7. **Restarts services & verifies health** — recreates updated containers with graceful shutdown, removes orphan containers, and verifies `/api/health`.

> **Data Safety Guarantee:** `update` **never** deletes Docker volumes (`postgres_data`, `carmen_data`, `redis_data`, `caddy_data`) and **never** overwrites `.env`.

---

## Useful Update Options

| Goal | Linux / macOS | Windows (PowerShell) |
|---|---|---|
| Rebuild local files without `git pull` | `./carmen.sh update --skip-pull` | `.\carmen.ps1 update -SkipPull` |
| Update with Redis profile active | `./carmen.sh update --with-redis` | `.\carmen.ps1 update -WithRedis` |
| Update without rebuilding app image | `./carmen.sh update --no-build` | `.\carmen.ps1 update -NoBuild` |

---

## Rolling Back a Failed Update

If an update fails or behaves unexpectedly:

1. Inspect the application logs:
   - Linux: `./carmen.sh logs app --tail 100`
   - Windows: `.\carmen.ps1 logs app -Tail 100`
2. If you pulled a new commit with Git, check out the previous commit recorded in `backups/carmen-backup-<timestamp>-pre-update/manifest.json`:
   ```bash
   git checkout <previous-git-commit>
   ```
3. Rebuild and restore from the automatic pre-update backup:
   - Linux:
     ```bash
     ./carmen.sh install --skip-network-check
     ./carmen.sh restore ./backups/carmen-backup-<timestamp>-pre-update --confirm
     ```
   - Windows:
     ```powershell
     .\carmen.ps1 install -SkipNetworkCheck
     .\carmen.ps1 restore .\backups\carmen-backup-<timestamp>-pre-update -ConfirmAction
     ```
