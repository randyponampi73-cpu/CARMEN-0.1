# CARMEN Docker Troubleshooting Guide

This guide covers the most common installation, startup, networking, and runtime issues on Windows 10/11 and Linux/Ubuntu, along with verified recovery steps.

---

## 1. Docker Is Not Installed or Daemon Is Not Running

**Symptom:** `Docker daemon is not running` or `permission denied while trying to connect to the Docker daemon socket`.

- **Windows 10/11:**
  1. Open **Docker Desktop** from the Start Menu.
  2. Wait until the bottom-left indicator turns green (**Engine running**).
  3. Confirm WSL 2 is enabled (`wsl --status` in PowerShell).
  4. Re-run `.\install.ps1`.
- **Linux / Ubuntu:**
  ```bash
  sudo systemctl enable --now docker
  sudo usermod -aG docker "$USER"
  newgrp docker
  ./install.sh
  ```

---

## 2. Windows PowerShell Execution Policy Error

**Symptom:** `install.ps1 cannot be loaded because running scripts is disabled on this system`.

**Fix:** Run with a one-time process bypass (does not weaken your system-wide policy):

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

---

## 3. Port 80, 443, or 8443 Already in Use

**Symptom:** `Port 80 (CARMEN_HTTP_PORT) is already in use by another process` (common on Windows when IIS/World Wide Web Publishing Service or another local server binds port 80, or on Linux with Apache/Nginx).

**Fix:**
- On a **fresh local install**, the installer automatically selects a free fallback port (such as `8080`).
- On an **existing install**, edit `.env` to change `CARMEN_HTTP_PORT`, `CARMEN_HTTPS_PORT`, or `PREVIEW_HTTPS_PORT` (and `APP_URL` to match), or pass explicit ports:
  - Linux: `./carmen.sh install --http-port 8080 --https-port 8444 --preview-port 8445`
  - Windows: `.\carmen.ps1 install -HttpPort 8080 -HttpsPort 8444 -PreviewPort 8445`

---

## 4. Application Container Fails Health Check

**Diagnose:**
- Linux: `./carmen.sh status` and `./carmen.sh logs app --tail 100`
- Windows: `.\carmen.ps1 status` and `.\carmen.ps1 logs app -Tail 100`

**Common causes:**
- **Weak or placeholder secrets in `.env`:** Ensure `ENCRYPTION_SECRET` and `SESSION_SECRET` are at least 32 cryptographically random characters and do not contain words like `change-me` or `password`.
- **PostgreSQL password mismatch:** If you edited `POSTGRES_PASSWORD` in `.env` *after* the `postgres_data` volume was already initialized, PostgreSQL keeps the original password stored inside the volume. Either restore the original password in `.env` or update the password inside PostgreSQL via `ALTER USER`.
- **Low RAM:** Ensure Docker Desktop has at least 4 GB RAM allocated (Settings → Resources on Windows/macOS).

---

## 5. Sandbox Execution Reports `restricted-host`

**Diagnose:** Check `/api/system/sandbox-status` (or the Settings UI) while logged in.

- CARMEN requires Linux user/mount/net/PID namespaces (`unshare`) inside the `app` container, enabled via `security_opt: [seccomp=./docker/seccomp-unshare.json]`.
- On **Ubuntu 24.04+** hosts with strict AppArmor unprivileged userns restrictions, if `unshare -U` is blocked by the host kernel, check:
  ```bash
  cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns
  ```
  Ensure Docker's AppArmor/seccomp configuration permits `docker/seccomp-unshare.json`, or run an isolated RemoteRunner (`--with-remote-runner`) on a host that permits user namespaces. Never run CARMEN with `privileged: true`.

---

## 6. Headless Chromium Browser Verification Fails

- `docker-compose.yml` allocates `shm_size: "512m"` and the image installs `chromium` + `fonts-liberation`.
- If a low-memory host blocks Chromium's native OS sandbox, you can inspect the error via `./carmen.sh logs app`. As an explicit opt-in fallback inside an already-isolated container (only if native Chromium sandbox is blocked by host kernel policy), set `CARMEN_BROWSER_NO_SANDBOX=1` in `.env` and restart.

---

## 7. Cannot Connect to Local Ollama / LM Studio from Docker

Inside Docker, `localhost` points to the container—not your host PC.

1. Make sure Ollama/LM Studio is listening on your host (e.g. `OLLAMA_HOST=0.0.0.0:11434`).
2. Add the allowlist in `.env`:
   ```env
   CARMEN_LOCAL_PROVIDER_ALLOWLIST=host.docker.internal:11434,host.docker.internal:1234
   ```
3. Restart CARMEN (`./carmen.sh restart` / `.\carmen.ps1 restart`).
4. Use `http://host.docker.internal:11434` in CARMEN **Settings → AI Providers**.

---

## 8. HTTPS / Let's Encrypt Certificate Errors on a Public Server

- Verify your domain's DNS `A`/`AAAA` record resolves to your server's public IP.
- Verify firewall/security groups allow inbound TCP `80` and TCP/UDP `443`.
- Verify `CARMEN_DOMAIN=your.domain.com` and `APP_URL=https://your.domain.com` are set in `.env`.
- Inspect Caddy logs: `./carmen.sh logs caddy --tail 100`.

---

## 9. Backup / Restore Errors

- **Checksum mismatch on restore:** Do not bypass `SHA256SUMS` verification—the backup archive was modified or truncated. Use another verified backup.
- **Cannot decrypt saved API keys after moving servers:** Ensure you copied the original `ENCRYPTION_SECRET` from your previous `.env` (or added the old key to `ENCRYPTION_SECRET_PREVIOUS` for key rotation).
