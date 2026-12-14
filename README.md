# CARMEN — Full-Stack Web AI App Builder (BYOK)

CARMEN adalah platform pembuat **aplikasi web full-stack** (*web-only*) berbasis perintah bahasa alami (*prompt*) dengan arsitektur **BYOK (*Bring Your Own Key*)** multi-provider, 71 built-in Agent Skills (`skills/`), isolasi eksekusi tingkat OS, pratinjau *opaque-origin*, dan alur kerja AI agent terstruktur (*plan → inspect → execute → verify → repair*).

> **Cakupan Produk**: Repositori ini mendukung pembuatan, pratinjau, pengujian, ekspor ZIP, dan deployment **aplikasi web** (`type = 'web'`). Fitur Android APK builder tidak termasuk dalam rilis/repositori ini.

---

## Arsitektur Singkat

- **Frontend**: React 19 + Vite + Tailwind CSS + Monaco Editor (`src/`), lengkap dengan Workspace Command Palette (`Ctrl/Cmd+K`), multi-session Terminal, dan persistensi layout workspace.
- **Backend**: Express + TypeScript (`server.ts`, `server/`) + **PostgreSQL 16+** sebagai satu-satunya database resmi platform dan tenant proyek (`server/db/postgres.ts`, `server/db/client.ts`, `server/db/postgresMigrations.ts`). Setiap proyek menggunakan schema tenant PostgreSQL terisolasi (`tenant_<projectId>`) tanpa runtime SQLite aktif.
- **Built-in Agent Skills**: 71 paket skill terverifikasi di `skills/` dengan progressive disclosure (`DISCOVERY → ACTIVATION → EXECUTION`), validasi keamanan ketat, dan mode skill-opsional.
- **Secret Vault**: Enkripsi AES-256-GCM (`server/security.ts`) dengan `CARMEN_MASTER_KEY` (atau `ENCRYPTION_SECRET`) minimal 32 karakter serta dukungan rotasi kunci (`ENCRYPTION_SECRET_PREVIOUS`). Tersedia juga mode `KEY-8` penyimpanan key hanya di perangkat (terenkripsi WebCrypto AES-GCM pada IndexedDB) yang dikirim secara *ephemeral* ke `POST /api/providers/models/ephemeral` dan chat tanpa menulis kunci ke database server.
- **Runtime Engine & Isolasi Eksekusi (`server/runtime/runtimeAdapter.ts`, `remoteRunnerServer.ts`, `isolation.ts`, `sandbox.ts`)**:
  - Seluruh jalur eksekusi kode (Terminal, AI Agent tools, Workflow Engine, Deploy build, Backend runtime) disalurkan terpusat melalui **`RuntimeManager`** (`runtimeManager`) dan kontrak `RuntimeAdapter`.
  - **Adapter 1 (`isolated-sandbox`, default)**: Docker / Podman container (`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges:true --pids-limit --memory --cpus`) atau **Linux Namespaces** (`unshare -Urnm -pf --mount-proc --kill-child`) + **`prlimit`**.
  - **Adapter 2 (`remote-runner`, opt-in)**: `RemoteRuntimeAdapter` terhubung ke layanan HTTP terautentikasi `server/runtime/remoteRunnerServer.ts` (`npm run remote-runner`) dengan Bearer token timing-safe (`>=16` karakter), validasi payload, secret scrubbing, dan endpoint cancel/stop (`POST /v1/projects/:projectId/stop`).
  - Fail-closed: bila host tidak menyediakan container maupun Linux namespaces (`osLevelIsolation=false`), eksekusi perintah proyek ditolak secara eksplisit dan dilaporkan di log startup, `/api/health` (terautentikasi), serta ke agent/UI.
  - Manajemen siklus proses (`ProcessLifecycleRegistry`): menghentikan seluruh *process group* (`-pgid`) termasuk proses cucu saat pembatalan, *timeout*, atau *shutdown* server.
- **Proteksi SSRF & DNS Rebinding (`server/security.ts`)**:
  - `safeOutboundFetch()` melakukan resolusi DNS terlebih dahulu, menolak seluruh rentang IP privat/loopback/link-local/CGNAT/metadata IPv4 & IPv6, dan mengunci (pin) alamat IP tervalidasi ke soket untuk mencegah DNS rebinding.
  - Memvalidasi setiap *hop* redirect, memblokir penerusan body lintas-origin, dan menghapus header kredensial pada redirect lintas-origin.
- **Pratinjau Terisolasi & Health Check**: Iframe `sandbox="allow-scripts allow-forms allow-downloads"` tanpa `allow-same-origin`, token preview HMAC berumur pendek khusus proyek (menggunakan kunci penandatanganan terpisah dari vault master key), endpoint `GET /api/projects/:id/preview-health`, dan pelaporan error runtime kembali ke agent.
- **Autonomous AI Agent (`server/agent/planner.ts`, `router.ts`, `orchestrator.ts`)**:
  - Klasifikasi intent terstruktur, rencana eksekusi live (`event: plan`), *pre-turn workspace checkpoint* untuk `rollback_checkpoint`, gerbang verifikasi otomatis pasca-mutasi (`validate_project` + `build_project` + `run_tests`), dan fallback yang menghormati preferensi fallback pengguna.
- **Database PostgreSQL & Migrasi (`server/db/postgres-schema.sql`, `server/db/postgresMigrations.ts`, `scripts/migrate-sqlite-to-postgres.ts`)**:
  - PostgreSQL 16+ adalah satu-satunya database resmi platform CARMEN (server menolak start tanpa `DATABASE_URL` dan menolak `CARMEN_DB_DRIVER=sqlite` secara fail-closed). Tersedia skrip migrasi satu kali (`npm run db:migrate:sqlite`) dari legacy `carmen.db` ke PostgreSQL serta skrip operasional backup/restore (`scripts/pg-backup-restore.sh`).
- **Verifikasi Browser Terisolasi (`server/runtime/browserVerifier.ts`, tool `verify_browser`)**: Menjalankan aplikasi buatan pengguna di Headless Chromium tanpa cookie sesi CARMEN dan dengan pemblokiran jaringan eksternal (anti-SSRF) untuk memeriksa render HTTP, `console.error`, uncaught `pageerror`, blank root, gambar rusak, serta layout desktop/mobile (`PASS | FAIL | BLOCKED`).
- **Deployment (`server/deploy/adapters.ts`, `DeployModal.tsx`)**:
  - Mendukung **Vercel**, **Netlify**, **Cloudflare Pages** (membangun proyek di sandbox terlebih dahulu sebelum mengunggah output `dist/`, menolak target statis untuk proyek dengan backend kustom, dan polling status deployment hingga `READY`/`ERROR`), serta **Self-Hosted** (menyimpan `Dockerfile`, `docker-compose.yml`, dan `.dockerignore` langsung ke proyek + ZIP bersih).

---

## Matriks Kompatibilitas Provider (9 Provider)

| Provider | Adapter | Endpoint Default | Validasi Kunci | Penemuan Model | Streaming | Tool Calling | Vision | Usage |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Coarena AI** | Dedicated (`server/providers/coarena.ts`) | `https://coarena.ai/api/v1` (dapat dikonfigurasi) | `GET /api/v1/limits` (Bearer `coa_...`) | Dinamis via `GET /api/v1/models` | Ya (SSE) | Sesuai metadata model | Sesuai metadata model | Ya (`stream_options`) |
| **Gemini** | Native (`@google/genai`) | `generativelanguage.googleapis.com/v1beta` | `GET /v1beta/models?pageSize=1` (`x-goog-api-key`) | Dinamis via `GET /v1beta/models` | Ya | Ya (termasuk `thoughtSignature`) | Ya (`inlineData`) | Ya (`usageMetadata`) |
| **Anthropic** | Native (`server/providers/anthropic.ts`) | `https://api.anthropic.com/v1` | `GET /v1/models?limit=1` (`x-api-key`) | Dinamis via `GET /v1/models` | Ya (SSE) | Ya (`tool_use`) | Ya (`image` base64) | Ya (`message_start`/`delta`) |
| **OpenAI** | OpenAI-compatible | `https://api.openai.com/v1` | `GET /v1/models` (Bearer) | Dinamis via `GET /v1/models` | Ya (SSE) | Ya | Ya (`image_url`) | Ya (`stream_options`) |
| **OpenRouter** | OpenAI-compatible | `https://openrouter.ai/api/v1` | `GET /api/v1/key` (Bearer + `HTTP-Referer`, `X-Title`) | Dinamis + kalkulasi tier | Ya (SSE) | Sesuai `supported_parameters` | Sesuai katalog | Ya (`stream_options`) |
| **Groq** | OpenAI-compatible | `https://api.groq.com/openai/v1` | `GET /openai/v1/models` (Bearer) | Dinamis via `GET /openai/v1/models` | Ya (SSE) | Ya | Sesuai model | Ya (`stream_options`) |
| **Ollama (Lokal)** | Local Native + OpenAI-compat (`server/providers/localProviders.ts`) | `http://localhost:11434` (opt-in allowlist / browser-direct) | `GET /api/tags` | Dinamis (`/api/tags` + `/api/show`) | Ya (NDJSON / SSE) | Ya (native & `/v1`) | Sesuai model | Ya (`eval_count`) |
| **LM Studio (Lokal)** | Local OpenAI-compat (`server/providers/localProviders.ts`) | `http://localhost:1234/v1` (opt-in allowlist / browser-direct) | `GET /v1/models` | Dinamis via `GET /v1/models` | Ya (SSE) | Ya (`delta.tool_calls`) | Sesuai model | Ya |
| **Custom Provider** | OpenAI-compatible | Wajib HTTPS publik (pengguna) | `GET /models` (fallback `POST <chatPath>`) | Dinamis + daftar model manual opsional | Ya (SSE) | Konfigurasi pengguna | Konfigurasi pengguna | Ya (bila dikembalikan server) |

---

## Variabel Environment

Salin `.env.example` menjadi `.env` atau atur melalui panel **Secrets**:

| Variabel | Status | Keterangan |
| --- | --- | --- |
| `DATABASE_URL` | **Wajib** | Connection string PostgreSQL 16+ (satu-satunya database platform CARMEN; server gagal startup secara fail-closed bila kosong). |
| `CARMEN_DB_DRIVER`, `DIRECT_URL`, `CARMEN_PG_TENANT_ROLE`, `CARMEN_PG_REQUIRE_TENANT_ROLE` | Opsional / PostgreSQL | Driver resmi hanya `postgres` (`sqlite` ditolak fail-closed). `DIRECT_URL` untuk migrasi non-pooled, `PGSSLMODE=verify-full` default di produksi, serta role tenant opsional (`SET LOCAL ROLE`). |
| `CARMEN_MASTER_KEY` / `ENCRYPTION_SECRET` | **Wajib** (penyimpanan key di server) | Kunci rahasia (minimal 32 karakter acak) untuk enkripsi AES-256-GCM API key & env var proyek. |
| `ENCRYPTION_SECRET_PREVIOUS` | Opsional | Kunci vault lama untuk rotasi tanpa downtime (mendekripsi ciphertext lama, mengenkripsi ulang dengan kunci baru). |
| `SESSION_SECRET` | Direkomendasikan | Kunci rahasia terpisah untuk penandatanganan HMAC token pratinjau (terpisah dari vault master key). |
| `PORT`, `HOST` | Opsional | Port HTTP (default `3000` saat dijalankan langsung lewat `npm run dev`/`npm start` melalui `resolveServerListenOptions`, dapat di-override lewat env `PORT` atau flag `--port`; `Dockerfile` & `docker-compose.yml` menyetel `PORT=8080` di belakang `Caddyfile`). Default `HOST=0.0.0.0`. |
| `APP_URL` | Opsional | URL publik aplikasi (HTTPS) untuk header referer dan cookie `Secure`. |
| `CARMEN_EMBEDDED` | Opsional | Setel `1` **hanya** bila CARMEN di-embed di iframe lintas-situs (mengaktifkan `SameSite=None; Partitioned` dan token Bearer fallback; default mati → `SameSite=Lax`). |
| `CARMEN_TRUST_PROXY` | Opsional | Konfigurasi Express `trust proxy` untuk reverse proxy (default: `1`, atau `false`/`0` bila langsung terpapar tanpa proxy). |
| `CARMEN_DATA_DIR`, `CARMEN_DB_PATH`, `ARTIFACT_DIR` | Opsional | Root direktori data workspace sandbox & artefak (default: `./data`; `CARMEN_DB_PATH` dipertahankan hanya sebagai alias legacy untuk penentuan `DATA_DIR`), serta root direktori artefak proyek (`<DATA_DIR>/artifacts`, dibersihkan otomatis saat penghapusan proyek/akun). |
| `CARMEN_RUNTIME_ADAPTER`, `CARMEN_REMOTE_RUNTIME_URL`, `CARMEN_REMOTE_RUNTIME_TOKEN` | Opsional | Memilih runtime adapter aktif (`isolated-sandbox` default \| `remote-runner`) beserta endpoint HTTPS & Bearer token (`>=16` karakter) untuk `RemoteRunnerServer`. |
| `CARMEN_SANDBOX_DRIVER` | Opsional | Override driver isolasi: `auto` (default), `docker`, `podman`, `linux-namespace`, atau `restricted-host`. |
| `CARMEN_SANDBOX_IMAGE`, `CARMEN_SANDBOX_PULL_TIMEOUT_MS` | Opsional | Image OCI untuk mode Docker/Podman (default: `node:22-alpine`) dan timeout tarik image `docker pull`/`podman pull` dalam ms (default: `180000`, batas `15000..600000`). |
| `CARMEN_BROWSER_NO_SANDBOX`, `CARMEN_BROWSER_REQUIRE_SANDBOX` | Opsional | Kontrol sandbox Headless Chromium pada `verify_browser`: default mencoba native OS sandbox terlebih dahulu lalu fallback bila tidak didukung host; `CARMEN_BROWSER_NO_SANDBOX=1` langsung memakai `--no-sandbox` (kecuali di-override `CARMEN_BROWSER_REQUIRE_SANDBOX=1` yang fail-closed `BLOCKED` bila sandbox Chromium tidak tersedia). |
| `PREVIEW_ORIGIN` | Opsional | Origin terpisah untuk hosting preview produksi. |
| `CARMEN_ENABLE_DEMO` | Opsional | Setel `1` untuk mengaktifkan akun demo (`POST /api/auth/demo`, default: mati). |
| `CARMEN_SHARED_KEY_MAX_*_PER_DAY` & `CARMEN_SHARED_KEY_GLOBAL_MAX_*_PER_DAY` | Opsional | Batas harian per pengguna dan batas **global** untuk delegasi API key server bersama (`server/providers/sharedQuota.ts`). |
| `CARMEN_MAX_TURN_TOKENS`, `CARMEN_MAX_TURN_DURATION_MS` | Opsional | Batas anggaran token (default `1000000`) dan durasi (default `600000` ms) per giliran agent; hanya pengaman runaway. |
| `CARMEN_MAX_WEB_CALLS_PER_RUN`, `CARMEN_MAX_WEB_CALLS_PER_STATE` | Opsional | Batas maksimum pemanggilan tool `web_search`/`web_fetch` per run (default `8`) dan per state workflow (default `5`). |
| `CARMEN_ROLLBACK_ON_VERIFY_FAIL` | Opsional | Setel `1` untuk rollback otomatis ke pre-turn checkpoint bila verifikasi gagal (default: `0`). |
| `CARMEN_WRITE_FILE_GUARD_MODE`, `CARMEN_WORKFLOW_LEASE_TTL_MS` | Opsional | Guard tulis ulang penuh file besar via `write_file` (`enforce` default \| `warn`, batas baris `CARMEN_WRITE_FILE_OVERWRITE_LINE_LIMIT` default `300`) dan TTL lease eksekusi workflow berbasis DB dalam ms (default `30000`, batas `1000..300000`). |
| `CARMEN_DISABLE_AUTO_START` | Internal / Uji | Setel `1` untuk mencegah `server.ts` menyalakan HTTP listener otomatis saat diimpor oleh test/skrip (default: tidak disetel). |

---

## Docker, Seccomp & Sandbox

Image produksi berjalan sebagai user non-root (`USER node`). Profil seccomp bawaan Docker sering memblokir syscall `unshare(CLONE_NEWUSER)` yang dibutuhkan driver `linux-namespace`.

- `docker-compose.yml` menyalakan layanan `postgres` (`postgres:16-alpine`) secara default sebagai dependensi wajib `app` (`condition: service_healthy`), serta menyertakan profil seccomp khusus `./docker/seccomp-unshare.json` yang mempertahankan `no-new-privileges:true` sambil mengizinkan `unshare`/`mount`/`umount2` di dalam user namespace.
- Alternatif lain: jalankan dengan runtime container sandbox terpisah (`CARMEN_SANDBOX_DRIVER=docker` atau `podman`) atau delegasikan ke `RemoteRunnerServer` (`CARMEN_RUNTIME_ADAPTER=remote-runner`).
- Bila `osLevelIsolation=false`, server mencatat peringatan saat startup, menandainya pada `GET /api/health` (terautentikasi), dan menolak perintah `build_project` / `run_tests` / `run_command` dengan pesan eksplisit.

---

## Arsitektur Single-Instance & Batasan

Mode operasional saat ini dirancang untuk **single-instance** (`deploymentMode: "single-instance"` pada `/api/health` terautentikasi):

- Sesi agent aktif (`activeSessions`), proses preview backend (`backendRuntimeManager`), cache instalasi sandbox, cooldown provider, dan rate-limiter lokal (bila `REDIS_URL` tidak disetel) disimpan di memori proses tunggal.
- Menjalankan beberapa replika horizontal tanpa shared state eksternal tidak didukung untuk sesi agent atau preview backend aktif.

---

## Backup, Pemulihan & Migrasi Legacy SQLite

1. **PostgreSQL (`DATABASE_URL` — Database Platform Resmi)**:
   - Backup terverifikasi SHA-256: `DATABASE_URL=... npm run db:backup -- ./backups/carmen.dump`
   - Verifikasi dump: `bash scripts/pg-backup-restore.sh verify ./backups/carmen.dump`
   - Restore aman (eksplisit `--confirm`): `DATABASE_URL=... npm run db:restore -- ./backups/carmen.dump --confirm`
   - Simpan cadangan `CARMEN_MASTER_KEY` / `ENCRYPTION_SECRET` di secret manager terpisah—tanpa kunci ini, API key dan env var terenkripsi tidak dapat didekripsi.
2. **Migrasi Satu Kali dari Legacy SQLite (`carmen.db`) ke PostgreSQL**:
   - Dry-run: `DATABASE_URL=... npm run db:migrate:sqlite -- --sqlite ./data/carmen.db --dry-run`
   - Eksekusi transaksi idempoten: `DATABASE_URL=... npm run db:migrate:sqlite -- --sqlite ./data/carmen.db`
3. **Volume Sandbox & Artefak (`/app/data/sandboxes`, `/app/data/artifacts`)**:
   - Direktori sandbox proyek dapat dibangun ulang otomatis dari tabel `project_files` di PostgreSQL saat proyek dibuka; yang kritis untuk dicadangkan adalah PostgreSQL beserta kunci enkripsi vault.

---

## Perintah Pengembangan, Uji & Build

```bash
# 1. Pasang dependensi
npm install

# 2. Setup otomatis (membuat .env dengan secret acak tanpa menimpa .env lama,
#    menyalakan PostgreSQL via Docker bila tersedia, dan menyiapkan skema)
npm run setup

# 3. Jalankan server pengembangan (http://localhost:3000)
npm run dev

# 4. Pemeriksaan tipe & lint
npm run typecheck
npm run lint

# 5. Uji lengkap (nyalakan PostgreSQL 16 test via Docker, lalu jalankan test)
npm run db:test:up
npm test
npm run db:test:down

# 6. Build produksi & jalankan server produksi
npm run build
npm start
```

---

## Fitur Ekstensi Keamanan (MCP, Screenshot Preview & Provider Lokal)

- **MCP per proyek (`server/mcp/`)**: Endpoint `/api/projects/:id/mcp` mendukung server MCP `http`/`sse` (wajib via `safeOutboundFetch`) dan `stdio` (hanya berjalan di dalam sandbox terisolasi dengan allowlist biner ketat). Kredensial disimpan terenkripsi di vault, dan setiap server/tool `mcp__<server>__<tool>` wajib mendapat persetujuan pengguna sebelum dipakai.
- **Tangkapan Layar Pratinjau (Screenshot Preview)**: Tombol tangkap layar pada toolbar `PreviewPane` menggunakan bridge `carmen-preview-capture` / `carmen-preview-capture-result` ber-nonce dari dalam iframe sandbox (tanpa `allow-same-origin` dan tanpa CDN), membatasi ukuran hasil (maks. 1280px / 1.5 MB), dan hanya aktif jika model terpilih mendukung *vision* (`supportsVision`).
- **Provider Lokal (Ollama & LM Studio — Kemampuan Penuh Tanpa Batas Artifisial CARMEN untuk Ollama)**:
  - Demi proteksi SSRF, akses **server-side** ke provider `ollama` dan `lmstudio` **mati secara default**. Admin dapat mengaktifkannya dengan mengatur `CARMEN_LOCAL_PROVIDER_ALLOWLIST` berupa daftar `host:port` dipisahkan koma (mis. `CARMEN_LOCAL_PROVIDER_ALLOWLIST=localhost:11434,localhost:1234`).
  - **Tanpa Batas Artifisial CARMEN (Ollama Lokal)**: Ketika provider aktif adalah `ollama`, CARMEN menerapkan kebijakan agent khusus lokal (*unrestricted local policy*): tidak ada batas artifisial CARMEN untuk `MAX_TURN_TOKENS`, `MAX_TURN_DURATION_MS`, `DEFAULT_MAX_AGENT_STEPS`, `MODEL_REQUEST_TIMEOUT_MS`, `STREAM_IDLE_TIMEOUT_MS`, jumlah siklus auto-fix/lanjutan, silent compaction/truncation riwayat sebelum model memintanya (`CONTEXT_TOO_LONG`), maupun paksaan fallback otomatis karena respons lambat. Kapasitas dibatasi hanya oleh model, hardware lokal, dan pembatalan eksplisit pengguna.
  - **Dukungan Native Ollama API**: Menggunakan `/api/tags` (discovery), `/api/show` (inspeksi `context_length` nyata dan kapabilitas `tools`/`vision`/`thinking`), `/api/chat` native (streaming NDJSON & non-streaming, penerusan penuh `num_ctx`, `num_predict`, `temperature`, `top_p`, `top_k`, `repeat_penalty`, `seed`, `stop`, `think`, `format`, `keep_alive`, `tools`, dan `images` vision), serta `/api/embed`, dengan fallback kompatibel OpenAI `/v1/chat/completions` bila dibutuhkan.
  - Endpoint server-side tersedia di `GET /api/providers/local/health` dan `POST /api/providers/local/show`.
  - `Custom Provider` **tidak pernah** dapat diarahkan ke host lokal atau allowlist ini; alamat metadata cloud (`169.254.169.254`, `metadata.google.internal`) serta rentang privat non-loopback tetap diblokir.
  - **Mode Docker**: Di dalam container Docker, `localhost` menunjuk ke container CARMEN sendiri. Arahkan ke host dengan `host.docker.internal:11434` (`extra_hosts: ["host.docker.internal:host-gateway"]`) dan tambahkan `host.docker.internal:11434` ke `CARMEN_LOCAL_PROVIDER_ALLOWLIST`.
  - **Mode Codespaces / Remote CARMEN (Browser-Direct)**: Bila CARMEN berjalan remote sementara Ollama berjalan di laptop/desktop Anda, aktifkan mode **Key hanya di perangkat (Local-Only)** di Pengaturan > Provider dan jalankan Ollama dengan `OLLAMA_ORIGINS` disetel ke origin exact aplikasi CARMEN (mis. `OLLAMA_ORIGINS="https://your-carmen-origin"`). Hindari wildcard `OLLAMA_ORIGINS="*"` kecuali untuk pengujian lokal sementara.

---

## Batasan yang Diketahui

- Pengujian panggilan API *live* ke provider eksternal memerlukan API key valid milik pengguna; pengujian otomatis dalam repositori memverifikasi adapter secara deterministik.
- Login *magic link* dan pemulihan kata sandi lewat email (*forgot password*) belum memiliki transport email SMTP sehingga `/api/auth/magic-link` dan `/api/auth/magic-link/verify` mengembalikan `501` dan tab *Magic Link* disembunyikan (keputusan penyedia email/SMTP pemilik produk).
- Ganti kata sandi (`POST /api/auth/change-password`) dan keluar dari seluruh perangkat (`POST /api/auth/logout-all` dengan pencabutan token pratinjau) telah diimplementasikan pada backend serta tab Pengaturan > Akun.
- Mode `KEY-8` ("Key hanya di perangkat") tersimpan terenkripsi di browser lokal (IndexedDB + WebCrypto AES-GCM) sehingga tidak tersinkronisasi lintas perangkat.

