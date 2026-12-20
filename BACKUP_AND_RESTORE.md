# Backing Up and Restoring CARMEN

CARMEN stores your data in three places:
1. **PostgreSQL 16 (`postgres_data` volume)** — users, sessions, encrypted API keys, projects, files, workflows, audit logs, and per-project tenant databases.
2. **Application Data (`carmen_data` volume)** — workspace sandboxes and build/deployment artifacts.
3. **Configuration (`.env` file)** — contains `ENCRYPTION_SECRET`, which is required to decrypt stored BYOK provider keys, GitHub tokens, and deployment tokens.

> **Important:** Always keep an encrypted/offline copy of your `.env` file stored separately from database backups. Without the matching `ENCRYPTION_SECRET`, encrypted keys stored in PostgreSQL cannot be decrypted.

---

## Creating a Verified Backup

### Linux / macOS

```bash
./carmen.sh backup
```

### Windows (PowerShell)

```powershell
.\carmen.ps1 backup
```

Optional flags:
- Custom destination directory: `./carmen.sh backup --dir /mnt/backups` (Windows: `.\carmen.ps1 backup -BackupDir D:\carmen-backups`)
- Custom label: `./carmen.sh backup --label before-migration` (Windows: `.\carmen.ps1 backup -Label before-migration`)

### What Each Backup Contains

Each backup creates a timestamped folder with restrictive owner-only permissions (`0700` directory, `0600` files on Linux; owner-only `icacls` ACL on Windows):

```text
backups/carmen-backup-20261220-120000/
├── postgres.dump         # Compressed PostgreSQL custom-format dump (verified via pg_restore --list)
├── carmen_data.tar.gz    # Persistent /app/data volume archive
├── SHA256SUMS            # Cryptographic SHA-256 checksums for tamper/corruption detection
└── manifest.json         # Non-secret metadata (timestamp, commit, DB name, byte sizes)
```

No secrets from `.env` are written into `manifest.json` or terminal output.

---

## Restoring from a Backup

Restoring replaces the live PostgreSQL database and `carmen_data` volume with the contents of the backup.

### Safety Checks Performed Automatically Before Touching Live Data

1. Verifies `SHA256SUMS` checksums for `postgres.dump` and `carmen_data.tar.gz`.
2. Verifies `postgres.dump` archive readability via `pg_restore --list`.
3. Verifies `carmen_data.tar.gz` archive readability via `tar -tzf`.
4. Requires explicit confirmation (`--confirm` on Linux, `-ConfirmAction` on Windows).
5. Stops `app`, `caddy`, and optional `remote-runner` cleanly before restoring so no active writers corrupt the restore.
6. Recreates the target database cleanly, restores `postgres.dump`, restores `carmen_data`, runs idempotent migrations, restarts all services, and verifies `/api/health`.

### Linux / macOS

```bash
./carmen.sh restore ./backups/carmen-backup-20261220-120000 --confirm
```

### Windows (PowerShell)

```powershell
.\carmen.ps1 restore .\backups\carmen-backup-20261220-120000 -ConfirmAction
```

---

## Moving CARMEN to a New Machine

1. On the old machine, run `./carmen.sh backup` (or `.\carmen.ps1 backup`).
2. Securely copy the backup folder **and** your `.env` file to the new machine.
3. On the new machine, clone CARMEN, place your `.env` in the repository root, and run `./install.sh` (or `.\install.ps1`).
4. Run `./carmen.sh restore <backup-folder> --confirm` (or `.\carmen.ps1 restore <backup-folder> -ConfirmAction`).
5. Verify your projects, accounts, and provider keys load normally.

---

## Automated Scheduled Backups (Example)

### Linux (`cron`)

Back up daily at 03:00 UTC:

```cron
0 3 * * * cd /path/to/CARMEN-0.1 && ./carmen.sh backup --label daily >> /var/log/carmen-backup.log 2>&1
```

### Windows (Task Scheduler)

Create a daily Basic Task running:
- **Program:** `powershell.exe`
- **Arguments:** `-NoProfile -ExecutionPolicy Bypass -File "C:\path\to\CARMEN-0.1\carmen.ps1" backup -Label daily`
