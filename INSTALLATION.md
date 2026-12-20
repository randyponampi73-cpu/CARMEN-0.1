# Installing CARMEN with Docker

This guide walks you through installing and running **CARMEN** using Docker and Docker Compose—no programming, database administration, or Node.js setup required on your computer.

Docker automatically installs and runs everything CARMEN needs: the web application, PostgreSQL 16 database, Caddy reverse proxy, isolated execution sandbox, and Headless Chromium browser verifier.

---

## System Requirements

| Resource | Minimum | Recommended |
|---|---|---|
| **Operating System** | Windows 10/11 (64-bit) or Linux/Ubuntu 20.04+ | Windows 11 (WSL 2) or Ubuntu 22.04/24.04 LTS |
| **RAM** | 1 GB (hard installer floor; 2 GB+ for smooth builds) | 4 GB or more (for Chromium & workspace sandboxes) |
| **Free Disk Space** | 2 GB (hard installer floor) | 5–10 GB or more |
| **Software** | Docker + Docker Compose v2 | Latest Docker Desktop (Windows) or Docker Engine (Linux) |

---

## Option A: Windows 10 / 11 Installation

### Step 1 — Install Docker Desktop

1. Download **Docker Desktop for Windows** from [https://docs.docker.com/desktop/install/windows-install/](https://docs.docker.com/desktop/install/windows-install/).
2. Run the installer and keep **Use WSL 2 instead of Hyper-V** checked.
3. Restart Windows if prompted, then open **Docker Desktop** from the Start Menu.
4. Wait until the bottom-left status bar shows **Engine running** (green).

### Step 2 — Download CARMEN

Open **PowerShell** (Start Menu → type `PowerShell` → open **Windows PowerShell**) and run:

```powershell
git clone https://github.com/randyponampi73-cpu/CARMEN-0.1.git
cd CARMEN-0.1
```

> **No Git installed?** Click **Code → Download ZIP** on GitHub, extract the folder, open PowerShell, and run `cd path\to\CARMEN-0.1`.

### Step 3 — Run the Automated Installer

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

*(If your PowerShell execution policy already allows local scripts, you can run `.\install.ps1` directly.)*

### Step 4 — Wait for Automatic Setup

The installer automatically:
1. Verifies Docker Desktop, Docker Compose, available RAM, disk space, and network connectivity.
2. Checks for port conflicts on ports `80`, `443`, and `8443` (automatically selecting a free fallback port like `8080` if port `80` is occupied).
3. Creates `.env` with cryptographically strong random secrets and restricts permissions to your Windows user account.
4. Pulls base images (`postgres:16-alpine`, `caddy:2-alpine`) and builds the CARMEN container image.
5. Starts PostgreSQL 16, waits until it is healthy, and applies all database schemas and migrations.
6. Starts CARMEN and Caddy, runs a live `/api/health` check, and prints your browser URL.

### Step 5 — Open CARMEN

When you see:

```text
======================================================================
  CARMEN installation complete!
======================================================================
  Access URL : http://localhost
```

Open that URL in your browser (for example, `http://localhost` or `http://localhost:8080`), create your account, and add an AI provider key in **Settings** (or connect local Ollama/LM Studio).

---

## Option B: Linux / Ubuntu Installation

### Step 1 — Install Docker Engine & Compose Plugin

If Docker is not yet installed on Ubuntu/Debian:

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"
```

Log out and log back in (or run `newgrp docker`) so your user can run `docker` without `sudo`.

Verify Docker works:

```bash
docker --version
docker compose version
```

### Step 2 — Download CARMEN

```bash
git clone https://github.com/randyponampi73-cpu/CARMEN-0.1.git
cd CARMEN-0.1
```

### Step 3 — Run the Automated Installer

```bash
./install.sh
```

Wait for the 6 automated stages to finish. When installation completes, open the printed **Access URL** (for example `http://localhost` or `http://localhost:8080`) in your browser.

---

## Optional Installation Modes

### Enable Redis (Multi-Replica / Distributed Rate Limiting)

- **Linux:** `./install.sh --with-redis`
- **Windows:** `.\install.ps1 -WithRedis`

### Custom Public Domain with Automatic HTTPS (Let's Encrypt)

Point your domain's DNS `A`/`AAAA` record to your server's public IP with ports `80` and `443` reachable, then run:

- **Linux:** `./install.sh --domain carmen.example.com`
- **Windows:** `.\install.ps1 -Domain carmen.example.com`

Caddy automatically obtains and renews TLS certificates and enables `Strict-Transport-Security` (HSTS) on HTTPS production domains.

### Custom Host Ports

If ports `80`, `443`, or `8443` are already used on your host:

- **Linux:** `./install.sh --http-port 8080 --https-port 8444 --preview-port 8445`
- **Windows:** `.\install.ps1 -HttpPort 8080 -HttpsPort 8444 -PreviewPort 8445`

---

## Safe Re-Runs (Idempotency)

Running `./install.sh` or `.\install.ps1` again is completely safe:

- Existing `.env` settings and user API keys are **never overwritten**.
- Existing cryptographic secrets (`ENCRYPTION_SECRET`, `SESSION_SECRET`, `POSTGRES_PASSWORD`) are **never rotated**.
- Database migrations are idempotent and will **never delete or duplicate data**.

---

## Everyday Operations Reference

| Action | Linux / macOS | Windows (PowerShell) |
|---|---|---|
| Install / repair | `./install.sh` | `.\install.ps1` |
| Start CARMEN | `./carmen.sh start` | `.\carmen.ps1 start` |
| Stop safely | `./carmen.sh stop` | `.\carmen.ps1 stop` |
| Restart safely | `./carmen.sh restart` | `.\carmen.ps1 restart` |
| Check health & URL | `./carmen.sh status` | `.\carmen.ps1 status` |
| Follow live logs | `./carmen.sh logs -f` | `.\carmen.ps1 logs -Follow` |
| Create backup | `./carmen.sh backup` | `.\carmen.ps1 backup` |
| Restore backup | `./carmen.sh restore <dir> --confirm` | `.\carmen.ps1 restore <dir> -ConfirmAction` |
| Safe update | `./carmen.sh update` | `.\carmen.ps1 update` |
| Uninstall (keep data) | `./carmen.sh uninstall` | `.\carmen.ps1 uninstall` |

---

## Related Guides

- [DOCKER.md](DOCKER.md) — Docker Compose architecture, networking, volumes, and security model
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md) — Full environment variable reference
- [BACKUP_AND_RESTORE.md](BACKUP_AND_RESTORE.md) — Verified backups and disaster recovery
- [UPDATE.md](UPDATE.md) — Safe upgrade and rollback procedures
- [TROUBLESHOOTING.md](TROUBLESHOOTING.md) — Common errors and recovery steps
