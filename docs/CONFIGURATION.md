# CARMEN — Configuration & Environment Guide

CARMEN dirancang dengan prinsip **zero-config by default, zero-feature-regression, dan fail-closed security**. Anda tidak perlu mengisi puluhan environment variables secara manual untuk menjalankan CARMEN di lingkungan lokal, Preview (termasuk Google AI Studio), maupun single-instance self-hosted.

Seluruh validasi startup dilakukan oleh [`validateEnvironmentConfig`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts#L165-L434) tanpa pernah mencetak nilai secret ke log.

---

## 1. Profil Runtime Otomatis (`CARMEN_PROFILE`)

Jika `CARMEN_PROFILE` dibiarkan kosong, CARMEN mendeteksi profil secara otomatis berdasarkan marker runtime aktual di [`detectRuntimeProfile`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts#L116-L151):

| Profil | Deteksi Otomatis | Database Default | Redis Default | Vault / Secret |
| :--- | :--- | :--- | :--- | :--- |
| **`development`** | Default lokal saat tidak ada marker lain | SQLite (`./data/carmen.db`) | In-memory (single-instance) | Opsional (Local-Only browser vault tetap aktif jika `ENCRYPTION_SECRET` kosong) |
| **`preview`** | `APPLET_ID`, `K_SERVICE`, `DISABLE_HMR=true`, atau `CARMEN_EMBEDDED=1` | SQLite (`./data/carmen.db`) | In-memory (single-instance) | Opsional (Local-Only browser vault aktif; cookie embedded `SameSite=None` + bearer fallback otomatis) |
| **`self-hosted`** | `NODE_ENV=production` atau di dalam container (`/.dockerenv`) tanpa domain publik | SQLite (`./data/carmen.db`) | In-memory (opsional `--profile redis`) | Sangat disarankan mengisi `ENCRYPTION_SECRET` & `SESSION_SECRET` (`>= 32` karakter acak) |
| **`production`** | `NODE_ENV=production` + domain publik non-localhost (`CARMEN_DOMAIN`, `APP_URL`, atau `PREVIEW_ORIGIN`) | SQLite (single-node) atau PostgreSQL (`CARMEN_DB_DRIVER=postgres`) | Disarankan `REDIS_URL` jika multi-instance | Wajib mengisi `ENCRYPTION_SECRET` & `SESSION_SECRET` (`>= 32` karakter acak) |

> [!NOTE]
> **Keterbatasan Host Google AI Studio / Preview:**
> CARMEN melakukan deteksi kapabilitas host secara nyata melalui [`detectSandboxIsolation`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/isolation.ts#L425). Jika lingkungan Preview/Cloud Run tidak menyediakan Docker, Podman, maupun Linux user namespaces, CARMEN **tidak** mematikan isolasi secara diam-diam—eksekusi perintah sandbox tetap **fail-closed** sesuai kebijakan keamanan, sementara UI, editor, Agent planning, Local-Only vault, dan seluruh fitur non-OS-sandbox tetap berfungsi normal.

---

## 2. Skenario Konfigurasi Cepat

### A. Minimum Zero-Config (Development & Preview)

Tidak ada environment variable wajib. Jalankan langsung:

```bash
npm install
npm run dev
```

Perilaku bawaan saat semua variabel opsional kosong:
- **Database:** SQLite di `./data/carmen.db` (otomatis dibuat beserta direktori `./data/sandboxes` dan `./data/artifacts`).
- **Rate Limiting:** Fallback in-memory yang aman untuk single-instance (tanpa memerlukan Redis).
- **Concurrency Sandbox & Agent:** Dihitung otomatis dari CPU & RAM host/cgroup melalui [`computeRuntimeResourceBudget`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/resourceBudget.ts).
- **AI Providers:** Pengguna dapat langsung memasukkan BYOK key melalui UI Settings (mode **Local-Only WebCrypto vault** berjalan di browser bahkan ketika `ENCRYPTION_SECRET` belum diatur di server).
- **Akun Demo:** Nonaktif secara default (`CARMEN_ENABLE_DEMO=0`).

### B. Self-Hosted (Docker Compose — SQLite Default)

Cukup buat dua secret kriptografis:

```bash
cat <<EOF > .env
ENCRYPTION_SECRET=$(openssl rand -hex 32)
SESSION_SECRET=$(openssl rand -hex 32)
EOF
docker compose up -d
```

- PostgreSQL dan PgBouncer **tidak** dinyalakan kecuali Anda menambahkan `--profile postgres`.
- Redis **tidak** dinyalakan kecuali Anda menambahkan `--profile redis`.

### C. Production Publik (Skala Penuh / Multi-Instance)

```bash
# 1. Generate secret acak kuat (JANGAN gunakan nilai contoh statis)
ENCRYPTION_SECRET=$(openssl rand -hex 32)
SESSION_SECRET=$(openssl rand -hex 32)
PREVIEW_TOKEN_SECRET=$(openssl rand -hex 32)

# 2. Domain & isolasi origin preview terpisah
CARMEN_DOMAIN=app.example.com
PREVIEW_DOMAIN=preview.example.com
PREVIEW_ORIGIN=https://preview.example.com
CARMEN_TRUST_PROXY=1

# 3. Database PostgreSQL (opsional jika migrasi dari SQLite)
CARMEN_DB_DRIVER=postgres
DATABASE_URL=postgresql://user:pass@pgbouncer:6432/carmen?sslmode=verify-full
DIRECT_URL=postgresql://user:pass@postgres-primary:5432/carmen?sslmode=verify-full
PGBOUNCER_ENABLED=1
PGBOUNCER_POOL_MODE=transaction
PGSSLMODE=verify-full
PGSSLROOTCERT=/etc/ssl/certs/pg-ca.crt

# 4. Redis untuk rate limiting & shared-key quota lintas-instance
REDIS_URL=rediss://default:strong-pass@redis.example.com:6379
```

---

## 3. Manajemen Secret & Rotasi Master Key (Zero-Downtime)

CARMEN mendukung enkripsi BYOK berbasis AES-256-GCM berversi (`v3:<kid>:<iv>:<tag>:<ciphertext>`) di [`server/security.ts`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts#L13-L65).

**Aturan Keamanan Ketat:**
1. Selalu buat secret menggunakan CSPRNG (`openssl rand -hex 32` atau `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
2. **Jangan** pernah mengganti `ENCRYPTION_SECRET` begitu saja tanpa memindahkan kunci lama ke `ENCRYPTION_SECRET_PREVIOUS`—ciphertext lama tidak akan bisa didekripsi.
3. CARMEN **tidak** pernah merotasi master key secara otomatis dan **tidak** pernah mencetak secret ke log.

**Prosedur Rotasi Zero-Downtime:**
1. Pindahkan nilai `ENCRYPTION_SECRET` lama ke `ENCRYPTION_SECRET_PREVIOUS` (mendukung daftar dipisahkan koma untuk beberapa generasi kunci).
2. Isi `ENCRYPTION_SECRET` dengan kunci baru (`openssl rand -hex 32`).
3. Restart server. Seluruh key baru terenkripsi dengan kunci baru, sementara key lama tetap dapat didekripsi menggunakan `ENCRYPTION_SECRET_PREVIOUS`.
4. Setelah seluruh row key lama diperbarui/re-encrypted dan diverifikasi dapat didekripsi dengan kunci baru, barulah `ENCRYPTION_SECRET_PREVIOUS` dapat dikosongkan.

---

## 4. Audit Lengkap Seluruh Environment Variables (53 Variabel)

Klasifikasi:
- **`REQUIRED`**: Wajib untuk mengaktifkan fungsionalitas inti tertentu (terutama di produksi/server-side BYOK).
- **`OPTIONAL`**: Boleh dikosongkan karena memiliki default aman bawaan.
- **`CONDITIONAL`**: Hanya diperlukan saat mengaktifkan fitur/arsitektur tertentu (mis. PostgreSQL, PgBouncer, rotasi key, demo, local LLM).
- **`AUTO-CONFIGURABLE`**: Ditentukan otomatis dari lingkungan/host/cgroup jika kosong.
- **`SECRET`**: Menyimpan nilai rahasia kriptografis (tidak boleh statis, tidak boleh masuk repo/log).
- **`INFRASTRUCTURE-DEPENDENT`**: Bergantung pada layanan/infrastruktur eksternal (PostgreSQL, PgBouncer, Redis, domain TLS, image container).

### 4.1 Database (SQLite Utama & PostgreSQL Opsional)

| Variabel | Klasifikasi | Fungsi Sebenarnya | File & Baris | Default Aktual | Jika Kosong | Dampak Fitur | Risiko Keamanan | Rekomendasi |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `CARMEN_DB_DRIVER` | `OPTIONAL` | Memilih driver database platform (`sqlite` atau `postgres`). | [`server/db/postgres.ts:262`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L262), [`server/db.ts:44`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db.ts#L44) | `sqlite` | Menggunakan SQLite secara default; variabel PG diabaikan. | Memilih backend penyimpanan platform. | Nilai tidak valid gagal startup secara aman (fail-fast). | Biarkan kosong (`sqlite`) untuk single-node; set `postgres` hanya jika memakai PostgreSQL. |
| `CARMEN_DB_PATH` | `OPTIONAL` | Lokasi file database SQLite platform CARMEN. | [`server/db.ts:14`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db.ts#L14), [`server/security.ts:1531`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts#L1531) | `./data/carmen.db` | Menggunakan `./data/carmen.db` (otomatis membuat folder). | Menentukan lokasi persistence SQLite & base `DATA_DIR`. | Jangan arahkan ke direktori publik web. | Biarkan kosong kecuali ingin volume khusus (mis. `/app/data/carmen.db`). |
| `SQLITE_DB_PATH` | `OPTIONAL` | Path file SQLite di dalam **aplikasi backend buatan pengguna** (BUKAN DB platform CARMEN). | [`server/runtime/backendRuntime.ts:825`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/backendRuntime.ts#L825), [`server/templates/starterFiles.ts:616`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/templates/starterFiles.ts#L616) | `./data/app.db` (di dalam sandbox proyek) | Backend proyek yang digenerate CARMEN memakai `./data/app.db`. | Hanya memengaruhi proyek full-stack yang dibangun pengguna. | Jangan samakan dengan `CARMEN_DB_PATH` agar tidak menimpa DB platform. | Biarkan kosong di host CARMEN. |
| `DATABASE_URL` | `CONDITIONAL`, `SECRET`, `INFRASTRUCTURE-DEPENDENT` | Connection string PostgreSQL utama (runtime/pooled). | [`server/db/postgres.ts:172-180`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L172-L180), [`server/db/client.ts:473`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/client.ts#L473) | `""` | Diabaikan saat SQLite; error startup jika `CARMEN_DB_DRIVER=postgres`. | Wajib hanya untuk mode PostgreSQL. | Mengandung kredensial DB (di-scrub otomatis dari error/sandbox). | Kosongkan saat SQLite; isi URL PostgreSQL dengan TLS saat mode `postgres`. |
| `DIRECT_URL` | `CONDITIONAL`, `SECRET`, `INFRASTRUCTURE-DEPENDENT` | Connection string PostgreSQL langsung (non-PgBouncer) untuk migrasi DDL. | [`server/db/postgres.ts:183-185`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L183-L185), [`server/db/postgres.ts:307`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L307) | Fallback ke `DATABASE_URL` | Migrasi memakai `DATABASE_URL`. | Diperlukan agar migrasi DDL aman saat PgBouncer transaction-mode aktif. | Mengandung kredensial DB (di-scrub otomatis). | Isi hanya saat memakai `postgres` + PgBouncer. |
| `PGBOUNCER_ENABLED` | `CONDITIONAL`, `AUTO-CONFIGURABLE`, `INFRASTRUCTURE-DEPENDENT` | Mengaktifkan mode PgBouncer (nonaktifkan prepared statements ber-nama). | [`server/db/postgres.ts:230-237`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L230-L237) | Auto-detect (`port=6432`, host `pgbouncer`, atau `?pgbouncer=true`); fallback `false` | Auto-deteksi dari `DATABASE_URL`. | Mencegah error prepared statement di PgBouncer. | Risiko rendah (fungsionalitas koneksi). | Biarkan kosong agar auto-detect, atau set `1` jika memakai PgBouncer di port non-standar. |
| `PGBOUNCER_POOL_MODE` | `CONDITIONAL`, `INFRASTRUCTURE-DEPENDENT` | Mode pool PgBouncer (`transaction` / `session` / `direct`). | [`server/db/postgres.ts:238`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L238) | `transaction` (jika PgBouncer aktif) atau `direct` | Mengikuti default sesuai status PgBouncer. | Mengatur perilaku pooler PostgreSQL. | Risiko rendah. | Biarkan kosong (default `transaction` saat PgBouncer aktif). |
| `PGSSLMODE` | `CONDITIONAL`, `INFRASTRUCTURE-DEPENDENT` | Mode TLS koneksi PostgreSQL (`disable`/`allow`/`prefer`/`require`/`verify-ca`/`verify-full`). | [`server/db/postgres.ts:203-222`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L203-L222) | `verify-full` | Menggunakan `verify-full` (aman secara default). | Enkripsi & verifikasi sertifikat koneksi PG. | Menurunkan ke `disable`/`require` membuka risiko MITM. | Pertahankan `verify-full` di produksi. |
| `PGSSLROOTCERT` | `CONDITIONAL`, `INFRASTRUCTURE-DEPENDENT` | Path file CA certificate untuk verifikasi TLS PostgreSQL. | [`server/db/postgres.ts:157-162`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L157-L162) | `""` | Menggunakan trust store CA sistem (atau `PGSSLROOTCERT_PEM`). | Diperlukan untuk CA privat/managed PG dengan `verify-ca`/`verify-full`. | Path salah menyebabkan koneksi TLS gagal aman. | Isi hanya jika PG memakai custom CA certificate file. |
| `PGSSLROOTCERT_PEM` | `CONDITIONAL`, `INFRASTRUCTURE-DEPENDENT` | Isi PEM CA certificate langsung di env var (mendukung `\n`). | [`server/db/postgres.ts:148-155`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L148-L155) | `""` | Fallback ke `PGSSLROOTCERT` atau CA sistem. | Alternatif CA certificate di platform PaaS tanpa mount file. | Jangan masukkan private key; hanya public CA cert. | Gunakan di PaaS jika file mount tidak tersedia. |
| `PGSSL_ALLOW_INSECURE_IN_PROD` | `CONDITIONAL` | Break-glass untuk melonggarkan penolakan TLS tidak terverifikasi di produksi. | [`server/db/postgres.ts:202,223`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L202-L223), [`server/config/envConfig.ts:206`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts#L206) | Tidak aktif (`0`/kosong) | Produksi menolak `PGSSLMODE` di bawah `verify-ca`. | Hanya untuk debugging darurat TLS PG. | **TINGGI**: menonaktifkan proteksi MITM di produksi (memicu warning startup). | Selalu biarkan kosong / `0`. |
| `PG_IDLE_TIMEOUT_MS` | `OPTIONAL`, `CONDITIONAL` | Timeout koneksi idle pada pool PostgreSQL (ms). | [`server/db/postgres.ts:190`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L190) | `30000` (batas `1000..600000`) | Menggunakan 30 detik. | Tuning koneksi PG. | Risiko rendah. | Biarkan kosong kecuali tuning khusus beban tinggi. |
| `PG_POOL_MAX` | `OPTIONAL`, `CONDITIONAL` | Jumlah koneksi maksimum di pool PostgreSQL (juga mendukung alias lama `PGPOOL_MAX`). | [`server/db/postgres.ts:188`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db/postgres.ts#L188) | `20` (batas `1..200`) | Menggunakan 20 koneksi. | Skalabilitas koneksi PG. | Nilai terlalu tinggi dapat menghabiskan `max_connections` DB. | Biarkan kosong (default `20`), sesuaikan dengan batas PgBouncer/PG. |

### 4.2 Secrets, Enkripsi & Autentikasi

| Variabel | Klasifikasi | Fungsi Sebenarnya | File & Baris | Default Aktual | Jika Kosong | Dampak Fitur | Risiko Keamanan | Rekomendasi |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `ENCRYPTION_SECRET` | `REQUIRED` (server BYOK / prod), `SECRET` | Master key utama (`>=32` karakter) untuk AES-256-GCM BYOK vault (prioritas lebih tinggi dari `CARMEN_MASTER_KEY`). | [`server/security.ts:13,44`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts#L13-L46), [`server/config/envConfig.ts:243`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts#L243) | Tidak ada (wajib untuk server BYOK) | Penyimpanan BYOK di server mengembalikan `503`; Local-Only browser vault & startup tetap berjalan. | Penyimpanan API key terenkripsi lintas perangkat di server. | **KRITIS**: nilai lemah/statis membahayakan semua BYOK key tersimpan. | Wajib di produksi/self-hosted: `openssl rand -hex 32`. |
| `CARMEN_MASTER_KEY` | `CONDITIONAL`, `SECRET` | Alias legacy dari `ENCRYPTION_SECRET` (dipakai jika `ENCRYPTION_SECRET` kosong). | [`server/security.ts:13,46`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts#L13-L46) | Tidak ada | Fallback kosong jika `ENCRYPTION_SECRET` juga kosong. | Sama dengan `ENCRYPTION_SECRET`. | **KRITIS**: sama dengan `ENCRYPTION_SECRET`. | Gunakan `ENCRYPTION_SECRET` untuk instalasi baru; pertahankan alias demi kompatibilitas mundur. |
| `ENCRYPTION_SECRET_PREVIOUS` | `CONDITIONAL`, `SECRET` | Daftar (koma) master key sebelumnya (`>=32` karakter) untuk dekripsi ciphertext lama saat rotasi. | [`server/security.ts:51`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts#L51), [`server/config/envConfig.ts:244`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts#L244) | `""` | Hanya mencoba dekripsi dengan kunci utama aktif. | Zero-downtime rotation key BYOK. | **TINGGI**: tetap merupakan kunci dekripsi valid; lindungi seperti secret utama. | Isi hanya selama jendela rotasi master key. |
| `CARMEN_MASTER_KEY_PREVIOUS` | `CONDITIONAL`, `SECRET` | Alias legacy/tambahan untuk daftar master key sebelumnya (digabung dengan `ENCRYPTION_SECRET_PREVIOUS`). | [`server/security.ts:51`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts#L51) | `""` | Tidak ada kunci rotasi tambahan. | Kompatibilitas rotasi dengan penamaan lama. | **TINGGI**: lindungi seperti secret utama. | Gunakan `ENCRYPTION_SECRET_PREVIOUS` untuk rotasi baru. |
| `SESSION_SECRET` | `REQUIRED` (prod), `SECRET` | Fallback secret penandatanganan HMAC token preview jika `PREVIEW_TOKEN_SECRET` kosong (`>=16` karakter, disarankan `>=32`). | [`server/security.ts:1687,1693`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts#L1687-L1695), [`server/config/envConfig.ts:284`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts#L284) | Ephemeral CSPRNG random 32-byte per restart | Token preview tetap aman dengan kunci acak sementara, namun invalid saat server restart. | Persistensi signed preview URL lintas restart/replica. | **TINGGI**: secret lemah memungkinkan pemalsuan token preview. | Wajib diisi di produksi/self-hosted (`openssl rand -hex 32`). |
| `PREVIEW_TOKEN_SECRET` | `CONDITIONAL`, `SECRET` | Secret khusus penandatanganan HMAC token preview (prioritas di atas `SESSION_SECRET`). | [`server/security.ts:1687,1692`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts#L1687-L1695) | Fallback ke `SESSION_SECRET` lalu CSPRNG ephemeral | Menggunakan `SESSION_SECRET` atau kunci acak per restart. | Memisahkan domain kriptografi preview dari session secret. | **TINGGI**: secret lemah membuka pemalsuan akses preview. | Opsional jika `SESSION_SECRET` sudah kuat; disarankan dipisah di produksi. |
| `CARMEN_ENABLE_DEMO` | `OPTIONAL` | Mengaktifkan endpoint login demo (`1` = aktif, lainnya = nonaktif). | [`server.ts:1166`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server.ts#L1166), [`server/config/envConfig.ts:302`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts#L302) | `0` (nonaktif) | Akun demo dinonaktifkan secara aman. | Login instan untuk showcase/demo. | **SEDANG-TINGGI**: akses akun bersama jika aktif di produksi publik. | Selalu `0` di produksi. |
| `CARMEN_DEMO_PASSWORD` | `CONDITIONAL`, `SECRET` | Password kustom untuk akun demo saat seed DB (`>=6` karakter). | [`server/db.ts:341-343`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db.ts#L341-L343), [`server/config/envConfig.ts:303`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts#L303) | 48-hex-char CSPRNG acak (`crypto.randomBytes(24).toString('hex')`) | Membuat password acak kuat otomatis setiap seed. | Password akun demo saat `CARMEN_ENABLE_DEMO=1`. | **TINGGI** jika diisi password lemah & demo aktif. | Biarkan kosong kecuali demo aktif, lalu pakai password acak kuat (`>=12` karakter). |

### 4.3 Redis & Rate Limiting

| Variabel | Klasifikasi | Fungsi Sebenarnya | File & Baris | Default Aktual | Jika Kosong | Dampak Fitur | Risiko Keamanan | Rekomendasi |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `REDIS_URL` | `CONDITIONAL`, `SECRET`, `INFRASTRUCTURE-DEPENDENT` | URL Redis (`redis://` / `rediss://`) untuk rate limiting & shared-key quota lintas-instance. | [`server/runtime/redisConfig.ts:17`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/redisConfig.ts#L17), [`server.ts:299,399`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server.ts#L299) | `""` | Menggunakan fallback in-memory yang aman untuk single-instance (tidak sinkron lintas multi-instance). | Sinkronisasi rate limit & quota di deployment multi-replica. | **SEDANG**: tanpa Redis pada multi-replica, rate limit per-node bisa terbagi; gunakan `rediss://` di jaringan eksternal. | Kosongkan pada single-instance; wajib di multi-instance production. |
| `CARMEN_API_RATE_LIMIT_PER_MIN` | `OPTIONAL` | Batas request API umum per menit per IP/user. | [`server.ts:533`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server.ts#L533) | `600` (batas `60..10000`) | 600 req/menit. | Proteksi DoS/abuse endpoint API. | Terlalu tinggi mengurangi proteksi brute-force/DoS. | Biarkan kosong (default aman). |
| `CARMEN_AUTH_RATE_LIMIT_PER_15M` | `OPTIONAL` | Batas percobaan autentikasi per 15 menit. | [`server.ts:541`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server.ts#L541) | `25` (batas `5..500`) | 25 percobaan / 15 menit. | Proteksi credential stuffing & brute-force login. | Nilai tinggi melemahkan proteksi login. | Biarkan kosong (default `25`). |
| `CARMEN_CHAT_RATE_LIMIT_PER_MIN` | `OPTIONAL` | Batas request chat/agent per menit. | [`server.ts:558`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server.ts#L558) | `40` (batas `5..1000`) | 40 req/menit. | Mencegah lonjakan biaya token & beban CPU agent. | Nilai tinggi memperbesar risiko abuse biaya LLM. | Biarkan kosong (default `40`). |
| `CARMEN_IMPORT_RATE_LIMIT_PER_5M` | `OPTIONAL` | Batas import proyek (ZIP/Git) per 5 menit. | [`server.ts:566`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server.ts#L566) | `20` (batas `1..500`) | 20 import / 5 menit. | Mencegah disk/CPU exhaustion dari ekstraksi arsip. | Nilai tinggi memperbesar risiko disk flood. | Biarkan kosong (default `20`). |

### 4.4 Domain, Embedded & Preview Runtime

| Variabel | Klasifikasi | Fungsi Sebenarnya | File & Baris | Default Aktual | Jika Kosong | Dampak Fitur | Risiko Keamanan | Rekomendasi |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `CARMEN_PROFILE` | `OPTIONAL`, `AUTO-CONFIGURABLE` | Override eksplisit profil runtime (`development`/`preview`/`self-hosted`/`production`). | [`server/config/envConfig.ts:120`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts#L120) | Auto-detected | Deteksi otomatis dari marker runtime nyata. | Menentukan tingkat diagnostik & peringatan startup. | Risiko rendah (tidak melemahkan kontrol keamanan). | Biarkan kosong agar otomatis. |
| `CARMEN_DOMAIN` | `CONDITIONAL`, `INFRASTRUCTURE-DEPENDENT` | Hostname publik aplikasi CARMEN untuk Caddyfile, Vite `allowedHosts`, CSRF trusted origins, & deteksi profil produksi. | [`Caddyfile:6`](file:///home/antigravity/randyponampi73-cpu/Carmen1/Caddyfile#L6), [`vite.config.ts:46`](file:///home/antigravity/randyponampi73-cpu/Carmen1/vite.config.ts#L46), [`server/security.ts`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts), [`server/config/envConfig.ts:137`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts#L137) | `localhost` | Menggunakan `localhost`. | TLS otomatis Caddy, Vite dev, & validasi CSRF domain kustom. | Salah host dapat menolak request sah atau membuka host salah di Caddy. | Isi domain publik Anda saat self-hosted/production. |
| `CARMEN_TRUSTED_ORIGINS` | `OPTIONAL`, `CONDITIONAL` | Daftar eksplisit origin aplikasi (pisahkan koma, mis. `https://carmen.example.com`) yang diizinkan oleh `csrfOriginCheck` & Vite `allowedHosts`. Wildcard `*` selalu ditolak. | [`server/security.ts`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts), [`server.ts`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server.ts), [`vite.config.ts`](file:///home/antigravity/randyponampi73-cpu/Carmen1/vite.config.ts), [`server/config/envConfig.ts`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/config/envConfig.ts) | `""` | Menggunakan `APP_URL`, `CARMEN_DOMAIN`, direct `Host`, dan deteksi aman reverse proxy (Codespaces, AI Studio, Cloud Run, Vercel, Netlify). | Memungkinkan beberapa custom domain atau staging origin di balik reverse proxy. | **TINGGI jika salah isi**: hanya cantumkan origin milik sendiri; wildcard `*` otomatis diabaikan. | Isi jika memakai custom domain ganda atau reverse proxy kustom tanpa `APP_URL`/`CARMEN_DOMAIN`. |
| `PREVIEW_DOMAIN` | `CONDITIONAL`, `INFRASTRUCTURE-DEPENDENT` | Domain terpisah di Caddyfile untuk reverse-proxy preview proyek. | [`Caddyfile:43-44`](file:///home/antigravity/randyponampi73-cpu/Carmen1/Caddyfile#L43-L44), [`docker-compose.yml:121`](file:///home/antigravity/randyponampi73-cpu/Carmen1/docker-compose.yml#L121) | `:8443` | Caddy melayani preview di `:8443`. | Isolasi origin preview di balik reverse proxy. | Tanpa domain terpisah, preview bergantung pada CSP ketat same-origin. | Isi domain khusus preview di produksi publik. |
| `PREVIEW_ORIGIN` | `CONDITIONAL`, `INFRASTRUCTURE-DEPENDENT` | Origin publik terpisah untuk URL preview aplikasi yang dibangun pengguna. | [`server.ts:2953,4978,5169`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server.ts#L2953), [`vite.config.ts:32`](file:///home/antigravity/randyponampi73-cpu/Carmen1/vite.config.ts#L32) | `""` | Preview berjalan same-origin dengan sandbox CSP ketat. | Isolasi penuh cookie/storage preview dari aplikasi utama CARMEN. | **SEDANG**: origin terpisah memitigasi risiko XSS lintas-proyek pada produksi multi-tenant publik. | Biarkan kosong di lokal/preview; sangat disarankan di produksi multi-tenant. |
| `CARMEN_PREVIEW_CONNECT_ALLOWLIST` | `OPTIONAL`, `CONDITIONAL` | Daftar origin (koma) tambahan yang diizinkan pada directive `connect-src` CSP preview. | [`server.ts:5101`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server.ts#L5101) | `""` | Hanya mengizinkan `connect-src` default preview (`'self'`, ws/wss preview). | Mengizinkan aplikasi preview memanggil API eksternal tertentu. | **SEDANG**: origin wildcard/tidak tepercaya dapat membuka exfiltrasi data dari preview. | Biarkan kosong kecuali proyek preview membutuhkan API domain tertentu. |
| `PREVIEW_IDLE_TIMEOUT_MS` | `OPTIONAL` | Durasi idle (ms) sebelum server preview proyek dihentikan otomatis. | [`server/runtime/preview.ts:252`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/preview.ts#L252) | `900000` (15 menit, min `30000`) | Server preview berhenti setelah 15 menit idle. | Efisiensi RAM & port server. | Nilai sangat besar berisiko menahan proses preview terlalu lama. | Biarkan kosong (default 15 menit). |
| `PREVIEW_MAX_CONCURRENT_PER_USER` | `OPTIONAL` | Batas maksimal server preview aktif bersamaan per user. | [`server/runtime/preview.ts:260`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/preview.ts#L260) | `3` (batas `1..10`) | Maksimal 3 preview aktif per user (LRU eviction). | Mencegah satu user menghabiskan port & RAM preview. | Nilai terlalu tinggi membuka resource exhaustion per tenant. | Biarkan kosong (default `3`). |
| `CARMEN_EMBEDDED` | `AUTO-CONFIGURABLE`, `OPTIONAL` | Mengatur mode cookie/auth embedded iframe (`1`=paksa aktif, `0`=nonaktif, kosong=auto-detect). | [`server.ts:692-715`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server.ts#L692-L715) | Auto-detect (HTTPS iframe/AI Studio host / header `X-Carmen-Embedded: 1`) | Otomatis beradaptasi untuk Google AI Studio & iframe HTTPS tanpa konfigurasi manual. | Memastikan login & sesi bekerja di dalam iframe Google AI Studio. | Cookie `SameSite=None` hanya diberikan saat HTTPS + mode embedded valid. | Biarkan kosong (auto-detect). |

### 4.5 Sandbox, Isolasi & Resource Budget

| Variabel | Klasifikasi | Fungsi Sebenarnya | File & Baris | Default Aktual | Jika Kosong | Dampak Fitur | Risiko Keamanan | Rekomendasi |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `CARMEN_SANDBOX_IMAGE` | `OPTIONAL`, `INFRASTRUCTURE-DEPENDENT` | Image container Docker/Podman untuk eksekusi sandbox. | [`server/runtime/isolation.ts:808`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/isolation.ts#L808), [`server/runtime/sandbox.ts:1857`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/sandbox.ts#L1857) | `node:22-alpine` | Memakai `node:22-alpine`. | Runtime build/test proyek di container sandbox. | Gunakan hanya image tepercaya & minimal. | Biarkan kosong atau pin digest image Node 22 internal. |
| `CARMEN_SANDBOX_ROOT` | `OPTIONAL` | Direktori root penyimpanan workspace sandbox proyek. *(Diperbaiki pada audit ini: sebelumnya tidak dibaca runtime!)* | [`server/db.ts:16-18`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/db.ts#L16-L18) | `<DATA_DIR>/sandboxes` | Memakai `<dirname(CARMEN_DB_PATH)>/sandboxes`. | Mengisolasi disk sandbox pada mount/volume terpisah. | Pastikan izin direktori terbatas pada user proses CARMEN. | Biarkan kosong kecuali ingin mount disk terpisah khusus sandbox. |
| `CARMEN_SANDBOX_OFFLINE_ONLY` | `OPTIONAL` | Memblokir seluruh egress instalasi paket npm dari sandbox (`1` = offline penuh). | [`server/runtime/sandbox.ts:1352-1353`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/sandbox.ts#L1352-L1353) | Tidak aktif (allowlisted npm proxy hanya saat `npm install`) | `npm install` diizinkan melalui egress proxy ter-allowlist; eksekusi lain tetap tanpa jaringan. | Mengontrol apakah agent dapat menginstal paket npm baru. | Mengaktifkan (`1`) meminimalkan risiko egress di lingkungan air-gapped. | Biarkan kosong agar instalasi dependency proyek bekerja; set `1` untuk air-gapped. |
| `CARMEN_SANDBOX_ALLOW_NPM_SCRIPTS` | `OPTIONAL` | Mengizinkan npm lifecycle scripts (`preinstall`/`postinstall`) di dalam sandbox (`1` = izinkan). | [`server/runtime/sandbox.ts:1315,1361`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/sandbox.ts#L1315) | Tidak aktif (`--ignore-scripts` ditegakkan) | `npm install --ignore-scripts` ditegakkan secara default. | Beberapa paket native membutuhkan postinstall script. | **TINGGI**: mengaktifkan `1` memungkinkan kode arbitrary paket berjalan saat install (memicu warning startup). | Pertahankan kosong (`0`). |
| `CARMEN_NPM_REGISTRY_ALLOWLIST` | `OPTIONAL`, `CONDITIONAL` | Daftar host (koma) registry npm tambahan selain default `registry.npmjs.org` dll. | [`server/runtime/egressProxy.ts:14`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/egressProxy.ts#L14) | Default registry npmjs bawaan | Hanya host npm resmi yang diizinkan di egress proxy. | Mendukung private npm registry (Verdaccio/Artifactory/GitHub Packages). | **SEDANG**: host terlalu luas dapat disalahgunakan untuk egress saat install. | Isi hanya jika organisasi memakai private npm registry. |
| `CARMEN_BACKEND_MAX_CPU_SECONDS` | `OPTIONAL` | Batas `ulimit -t` CPU detik untuk proses backend buatan pengguna. | [`server/runtime/backendRuntime.ts:146`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/backendRuntime.ts#L146) | `180` detik (batas `15..3600`) | 180 detik CPU per proses backend. | Mencegah infinite loop CPU pada backend proyek pengguna. | Nilai terlalu tinggi membuka risiko CPU exhaustion. | Biarkan kosong (default `180`). |
| `SANDBOX_MAX_CPU` | `OPTIONAL` | Batas core CPU per eksekusi sandbox. | [`server/runtime/isolation.ts:84`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/isolation.ts#L84) | `0.5` core (batas `0.1..8`) | 0.5 core CPU per sandbox. | Keadilan CPU lintas tenant. | Nilai terlalu besar memungkinkan satu sandbox mendominasi host. | Biarkan kosong (default `0.5`); naikkan ke `1` jika host besar. |
| `SANDBOX_MAX_MEMORY_MB` | `OPTIONAL` | Batas memori RAM (MB) per eksekusi sandbox. | [`server/runtime/isolation.ts:86`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/isolation.ts#L86) | `512` MB (batas `64..8192`) | 512 MB per sandbox. | Mencegah OOM host dari build proyek berat. | Nilai terlalu tinggi membuka risiko OOM host. | Biarkan kosong (`512`) atau `1024` untuk proyek Next/Vite besar. |
| `SANDBOX_MAX_PROCS` | `OPTIONAL` | Batas maksimum proses/PID (`--pids-limit` / `RLIMIT_NPROC`) per sandbox. | [`server/runtime/isolation.ts:97`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/isolation.ts#L97) | `128` (batas `16..4096`) | 128 proses per sandbox. | Proteksi fork-bomb di sandbox. | Nilai sangat tinggi mengurangi proteksi fork-bomb. | Biarkan kosong (default `128`). |
| `CARMEN_MAX_CONCURRENT_SANDBOXES` | `AUTO-CONFIGURABLE`, `OPTIONAL` | Batas jumlah sandbox berjalan bersamaan. | [`server/runtime/resourceBudget.ts:149`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/resourceBudget.ts#L149) | Dihitung otomatis dari CPU & RAM host/cgroup (batas `1..32`) | Auto-tuning aman sesuai kapasitas mesin/container. | Menjaga stabilitas host saat banyak build serentak. | Override melebihi kapasitas mesin dapat menyebabkan thrashing/OOM. | Biarkan kosong (auto-tuned). |
| `CARMEN_MAX_CONCURRENT_AGENT_SESSIONS` | `AUTO-CONFIGURABLE`, `OPTIONAL` | Batas jumlah sesi agent AI berjalan bersamaan. | [`server/runtime/resourceBudget.ts:159`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/resourceBudget.ts#L159) | Dihitung otomatis dari RAM tersedia / 300 MB (batas `1..100`) | Auto-tuning aman sesuai kapasitas RAM. | Mencegah overload memori dari streaming & context agent bersamaan. | Override terlalu tinggi membuka risiko OOM. | Biarkan kosong (auto-tuned). |

### 4.6 Agent, Skills, Streaming & Local Providers

| Variabel | Klasifikasi | Fungsi Sebenarnya | File & Baris | Default Aktual | Jika Kosong | Dampak Fitur | Risiko Keamanan | Rekomendasi |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `CARMEN_BUILTIN_SKILLS_DIR` | `OPTIONAL` | Direktori sumber built-in Agent Skills. | [`server/skills/registry.ts:27`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/skills/registry.ts#L27) | `<cwd>/skills` | Memuat built-in skills dari `./skills`. | Menyediakan katalog skill bawaan untuk Agent. | Pastikan hanya direktori read-only tepercaya. | Biarkan kosong. |
| `CARMEN_SKILL_REGISTRY_URL` | `OPTIONAL`, `CONDITIONAL`, `INFRASTRUCTURE-DEPENDENT` | URL HTTPS katalog remote Agent Skills Marketplace. | [`server/skills/marketplace.ts:71`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/skills/marketplace.ts#L71) | `""` | Menggunakan katalog skill lokal bawaan tanpa request eksternal. | Mengambil skill tambahan dari registry remote. | **SEDANG**: gunakan hanya HTTPS tepercaya (SSRF & validator skill tetap aktif). | Biarkan kosong kecuali punya registry skill internal. |
| `CARMEN_MAX_AGENT_STEPS` | `OPTIONAL` | Maksimum iterasi tool/model dalam satu turn agent (untuk provider cloud; Ollama lokal tanpa batas artifisial). | [`server/agent/orchestrator.ts:160-235`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/agent/orchestrator.ts#L160-L235) | `100` cloud (batas `5..200`); `∞` Ollama lokal | 100 langkah per turn untuk provider cloud; Ollama lokal mengikuti hardware & pembatalan pengguna. | Mengontrol kedalaman eksekusi agent & batas biaya token cloud. | Nilai besar meningkatkan konsumsi token cloud saat loop. | Biarkan kosong (default `100` cloud / unrestricted Ollama). |
| `CARMEN_MAX_AUTO_FIX_CYCLES` | `OPTIONAL` | Maksimum siklus otomatis perbaiki error build/test/typecheck (untuk provider cloud; Ollama lokal tanpa batas artifisial). | [`server/agent/orchestrator.ts:158-235`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/agent/orchestrator.ts#L158-L235) | `5` cloud (batas `1..10`); `∞` Ollama lokal | Maksimal 5 siklus auto-fix cloud; Ollama lokal tetap terlindungi detektor loop gagal identik. | Keandalan auto-fix full-stack builder. | Risiko rendah (tetap dibatasi `CARMEN_MAX_TURN_TOKENS` di cloud). | Biarkan kosong (default `5` cloud). |
| `CARMEN_MAX_FILE_BYTES` | `OPTIONAL` | Ukuran maksimum satu file workspace (bytes). | [`server/agent/orchestrator.ts:153-154`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/agent/orchestrator.ts#L153-L154), [`server/runtime/sandbox.ts:1560`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/sandbox.ts#L1560) | `524288` (512 KB, batas `16384..5242880`) | Maksimal 512 KB per file. | Menjaga performa parser, diff, dan context window LLM. | Nilai besar memperbesar konsumsi memori & disk. | Biarkan kosong (default 512 KB). |
| `CARMEN_MAX_PROJECT_FILES` | `OPTIONAL` | Jumlah file maksimum dalam satu proyek. | [`server/agent/orchestrator.ts:155`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/agent/orchestrator.ts#L155), [`server/runtime/sandbox.ts:1592`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/runtime/sandbox.ts#L1592) | `500` (batas `20..5000`) | Maksimal 500 file per proyek. | Membatasi ukuran proyek & indexing code memory. | Nilai terlalu tinggi membuka inode/disk exhaustion. | Biarkan kosong (default `500`). |
| `CARMEN_STREAM_IDLE_TIMEOUT_MS` | `OPTIONAL` | Timeout idle antar chunk streaming AI untuk seluruh provider adapter. | [`server/providers/types.ts:195-208`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/providers/types.ts#L195-L208) | `90000` ms (cloud) / `300000` ms (LM Studio) / `0` (tanpa batas timeout artifisial untuk Ollama lokal); batas eksplisit `50..600000` | Provider cloud tetap memakai `90s`; Ollama lokal tanpa timeout idle artifisial kecuali diisi eksplisit. | Mencegah stream cloud menggantung sambil memberi ruang penuh bagi model Ollama lokal berukuran besar/lambat. | Timeout cloud terlalu panjang menahan slot sesi agent. | Biarkan kosong (cloud `90s`, Ollama lokal unrestricted). |
| `CARMEN_LOCAL_PROVIDER_ALLOWLIST` | `CONDITIONAL` | Daftar `host:port` (koma) yang diizinkan untuk akses server-side provider LLM lokal (Ollama, LM Studio). | [`server/security.ts:603-675`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/security.ts#L603-L675), [`server/providers/localProviders.ts`](file:///home/antigravity/randyponampi73-cpu/Carmen1/server/providers/localProviders.ts) | `""` (NONAKTIF / default off) | Akses server-side ke endpoint LLM lokal diblokir (proteksi SSRF); mode Browser-Direct tetap tersedia untuk pengguna remote dengan `OLLAMA_ORIGINS`. | Mengaktifkan Ollama / LM Studio server-side secara aman lengkap dengan `/api/show`, `/api/chat`, dan tools workspace. | **TINGGI**: jangan masukkan IP metadata cloud (`169.254.169.254`) atau layanan internal sensitif; Custom Provider tetap tidak bisa memakai allowlist ini. | Kosongkan di produksi publik; isi mis. `localhost:11434` atau `host.docker.internal:11434` saat memakai Ollama lokal. |
