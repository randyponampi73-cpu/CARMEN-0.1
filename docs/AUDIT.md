# CARMEN — Consolidated Engineering Audit & Remediation Ledger

> Dokumen tunggal hasil audit dan perbaikan bertahap (Fase 0–6). Seluruh 21 berkas laporan lama (`AUDIT_*.md`, `CARMEN*_*.md`) telah dipindahkan ke `docs/archive/`.
>
> **Cakupan produk saat ini**: Web Full-Stack AI App Builder (*web-only*, `type = 'web'`, 71 built-in skills di `skills/`). Tidak ada APK builder, OAuth, email transport, atau billing di repositori ini.

---

## 1. Lingkungan & Baseline Verifikasi

| Pemeriksaan | Baseline (Sebelum Perbaikan) | Setelah Perbaikan | Catatan |
| --- | --- | --- | --- |
| `npm run typecheck` | PASS (exit 0) | **PASS** (exit 0) | Node v22.23.5, tanpa `any` / `@ts-ignore` baru |
| `npm run lint` | PASS (exit 0) | **PASS** (exit 0, 0 errors, 0 warnings) | ESLint flat config |
| `npm run test:unit` | **FAIL** (113/114 pass; 1 fail: `server/db/postgres.test.ts:557` ENOENT `package-lock.json`) | **PASS** (122/122, 0 fail, 0 cancelled) | +8 tes regresi baru (`D3`, `S1`, `A1`–`A12`, `G7`) |
| `npm run test:skills` | PASS (19/19) | **PASS** (19/19) | 71/71 built-in skills valid, 0 boilerplate `Tool mapping` |
| `npm run test:security` | PASS (8/8) | **PASS** (9/9) | +1 tes adversarial S1 (`.npmrc` & `package-lock.json` `resolved`) |
| `npm run test:benchmark` | PASS (2/2) | **PASS** (2/2) | Benchmark suite |
| `npm run test:reliability` | PASS (3/3) | **PASS** (3/3) | Reliability suite |
| `npm run test:concurrency` | PASS (6/6) | **PASS** (6/6) | Concurrency suite |
| `npm run test:integration` | PASS (28/28) | **PASS** (30/30) | +2 tes integrasi (`S2`/`S3`/`S5`/`G5`/`G6`/`G8`/`H2`, `A9`/`A11`) |
| `npm test` (total) | **FAIL** (179/180 pass, 1 fail) | **PASS** (191/191, 0 fail, 0 skipped) | +11 tes regresi baru, seluruh suite hijau |
| `npm run build` | PASS (exit 0, 6.15s) | **PASS** (exit 0) | Vite production bundle bersih (`index-*.js` ~1,045 kB / gzip ~299 kB; `CodePane-*.js` ~4,069 kB / gzip ~1,037 kB) |
| Verifikasi visual Chromium (`playwright-cli`) | Belum dijalankan | **PASS** | 1280×800, 768×1024, 390×844 (Auth, Home, Skills, Settings): 0 console error, 0 horizontal overflow |
| Live PostgreSQL (`test:postgres`) | **NOT RUN** | **NOT RUN** | `psql`/server PostgreSQL tidak tersedia di kontainer ini |
| Live Redis | **NOT RUN** | **NOT RUN** | `redis-cli`/server Redis tidak tersedia di kontainer ini |
| Live Docker build/run | **NOT RUN** | **NOT RUN** | Binary `docker` tidak tersedia di kontainer ini (dijalankan oleh CI job `docker-production-check`) |

---

## 2. Daftar Temuan Audit & Status Perbaikan

| ID | P | Lokasi (`file:line`) | Bukti | Dampak | Rencana / Perbaikan | Status |
| --- | --- | --- | --- | --- | --- | --- |
| P0-LOCK | P0 | `package-lock.json` (hilang), `bun.lock` (duplikat), `server/db/postgres.test.ts:557`, `Dockerfile:9` | `package-lock.json` tidak ada di root repo dan `bun.lock` tersisa; `postgres.test.ts:557` gagal `ENOENT` dan `Dockerfile` `npm ci` akan gagal. | Build Docker dan `npm test` gagal. | Buat `package-lock.json` via `npm install --package-lock-only`, hapus `bun.lock`, verifikasi 7/7 `postgres.test.ts` lulus. | FIXED |
| F0-DOCS | P1 | `Caddyfile:15-17`, `walkthrough.md:13-329`, `README.md`, 21 root `AUDIT_*`/`CARMEN*_*` | Dokumen lama merujuk APK builder, `/api/builds/*`, 27 skill, 158 file. | Ketidaksesuaian dokumentasi dengan kode aktual. | Pindahkan 21 laporan lama ke `docs/archive/`, hapus `/api/builds/*` dari `Caddyfile`, perbarui `README.md` & `walkthrough.md` agar jujur web-only (71 skills). | FIXED |
| D1 | P0 | `Dockerfile:12-15,46-50`, `.github/workflows/ci.yml:8-51,205-214`, `server/providers/index.ts:133`, `server/providers/catalog.ts:3` | `Dockerfile` tidak menyalin `shared/`; CI tidak menyertakan `shared/**` dan `docker-production-check` tidak menjalankan container + `curl /api/health`. | Image produksi crash saat startup (`ERR_MODULE_NOT_FOUND` `shared/modelIdentity`). | Tambah `COPY shared ./shared` di `builder` & `runner`, tambah `shared/**` & `docker/**` ke path filter CI, jalankan container nyata + `curl -sf http://127.0.0.1:8080/api/health` di CI (live Docker `NOT RUN` di kontainer ini karena binary `docker` absen). | FIXED |
| D2 | P0 | `docker-compose.yml:61-62`, `Dockerfile:60`, `docker/seccomp-unshare.json`, `server.ts:4443`, `server/agent/orchestrator.ts:545` | Default seccomp Docker memblokir `unshare(CLONE_NEWUSER)` untuk non-root `USER node`; bila `osLevelIsolation=false` tidak ada peringatan startup/health/UI eksplisit. | Sandbox fail-closed di container tanpa panduan seccomp dan agent mendapat status ambigu. | Tambah `docker/seccomp-unshare.json` & pasang di `docker-compose.yml`; tambah peringatan startup, status eksplisit di `/api/health` terautentikasi, dan pesan eksplisit `SANDBOX_ISOLATION_UNAVAILABLE` pada `build_project`/`run_tests`/`run_command`/`install_dependencies`. | FIXED |
| D3 | P0 | `server/deploy/adapters.ts:260-618`, `server/deploy/deploy.test.ts` | Vercel/Netlify/Cloudflare mengunggah source mentah (`framework: null`, ZIP mentah) tanpa build, tidak menolak proyek backend kustom pada target statis, dan langsung melaporkan sukses saat masih `QUEUED`. | Deploy proyek React/Vite/TS atau full-stack melaporkan sukses palsu tetapi rusak. | Jalankan build di sandbox & unggah `dist/`; tolak proyek backend kustom pada target statis (arahkan ke Self-Hosted Docker); polling status hingga `READY`/`ERROR` dengan timeout + 3 tes regresi lulus. | FIXED |
| S1 | P0 | `server/runtime/isolation.ts`, `server/runtime/sandbox.ts`, `server/runtime/egressProxy.ts` | Mount mask host memakai `|| true` tanpa verifikasi canary; `npm install` membuka jaringan host penuh tanpa filter loopback/RFC1918/metadata dan tidak memaksa registry mengalahkan `.npmrc` / memeriksa `package-lock.json` `resolved`. | Mask direktori host bisa gagal diam-diam; `npm install` dapat mengakses layanan internal/metadata atau menarik paket dari registry jahat. | Hapus `|| true` + verifikasi canary mask host; tambah `egressProxy.ts` allowlist registry (tolak loopback/RFC1918/link-local/metadata), paksa `--registry=https://registry.npmjs.org/ --userconfig=/dev/null --ignore-scripts`, validasi `.npmrc` & `package-lock.json` `resolved` + tes adversarial (19/19 lulus). | FIXED |
| S2 | P0 | `server/security.ts`, `server.ts`, `src/components/AuthView.tsx`, `src/components/SettingsView.tsx` | `scryptSync` memblokir event loop tanpa parameter tersimpan; panjang sandi min 6 tanpa batas atas; login tidak dummy-verify & tidak ada throttle per akun+IP; full table scan Gmail; hapus akun tanpa konfirmasi sandi; `/api/health` publik membocorkan detail infra. | DoS event loop, enumerasi timing/akun, brute force, hapus akun rentan session hijack, info disclosure. | Migrasi ke `crypto.scrypt` async (`scrypt$32768$8$1$`) + rehash transparan; min 8 max 256; dummy verify + throttle akun+IP (10 gagal/15m); indeks `email_canonical` (SQLite+Postgres); konfirmasi sandi hapus akun; `/api/health` publik hanya `{ ok }`. | FIXED |
| S3 | P1 | `server.ts:191-260` | Parser JSON global 15 MB / 75 MB + buffer `rawBody` berjalan sebelum `requireAuth`; beberapa field body tidak tervalidasi tipenya. | Amplifikasi memori pra-autentikasi dan potensi 500 dari input rusak. | Limit default `1mb` tanpa `rawBody` global; parser besar khusus (`import-zip` 75mb, `skills/import` 4mb, `chat` 15mb) berjalan setelah `requireAuth`; validasi ketat tipe/ukuran `prompt`, `imageBase64`, dan env var `value` (HTTP 400). | FIXED |
| S4 | P1 | `server.ts:515-545,867-995` | Cookie HTTPS selalu `SameSite=None; Partitioned` dan `sessionToken` dikembalikan di JSON auth pada mode non-embedded. | Memperluas permukaan CSRF lintas-situs dan paparan token JS. | Default `SameSite=Lax` tanpa `sessionToken` di JSON; `SameSite=None; Partitioned` & `sessionToken` hanya aktif bila `CARMEN_EMBEDDED=1`. | FIXED |
| S5 | P1 | `server/security.ts`, `server.ts` | Vault tidak menyimpan `kid` / mendukung `ENCRYPTION_SECRET_PREVIOUS`; token preview berbagi master key vault; key gagal dekripsi dilewati diam-diam. | Tidak bisa rotasi kunci tanpa downtime; kegagalan dekripsi tersembunyi. | Format vault `v3:<kid>:<b64>` dengan rotasi `ENCRYPTION_SECRET_PREVIOUS`/`CARMEN_MASTER_KEY_PREVIOUS`; pisahkan secret HMAC preview (`PREVIEW_TOKEN_SECRET`/`SESSION_SECRET`); `/api/providers/keys` mengembalikan `undecryptableKeyIds` & `decryptionWarning`. | FIXED |
| S6 | P1 | `server.ts` (`/api/projects/:id/chat`) | Chat otomatis fallback ke seluruh key pengguna lain + platform key dan memanggil `adapter.listModels()` di hot path chat. | Penggunaan key tanpa izin pengguna dan latensi/kegagalan ekstra di chat. | Fallback dibatasi hanya pada preferensi eksplisit pengguna (`fallbackProviderKeyId`/`fallbackModelId`) + model ter-cache dari key yang sama; `listModels()` dihapus dari hot path chat. | FIXED |
| S7 | P1 | `src/lib/localKeyVault.ts`, `src/lib/api.ts`, `src/App.tsx` | `localOnly` API key disimpan plaintext di `localStorage`. | Eksposur key plaintext di penyimpanan lokal browser. | Enkripsi WebCrypto AES-256-GCM di IndexedDB (non-extractable `CryptoKey`) dengan migrasi & pembersihan otomatis dari `localStorage`. | FIXED |
| A1 | P0 | `server/agent/orchestrator.ts:1652-2460`, `server/agent/parser.ts` | Bila model berhenti setelah mutasi file tanpa memanggil tool verifikasi, orchestrator tidak otomatis menjalankan verifikasi; konstanta `MAX_AUTO_FIX_CYCLES` berbeda antara orchestrator (5) dan parser (3). | Kode bermutasi tidak diverifikasi; kontrak auto-fix tidak konsisten. | Ditambahkan `runAutoPostMutationVerification` pasca-mutasi (`validate_project` + `build_project` + `run_tests` bila ada) + loop repair otomatis; konstanta `MAX_AUTO_FIX_CYCLES = 3` disatukan dan diuji di `orchestrator.test.ts`. | FIXED |
| A2 | P1 | `server/agent/orchestrator.ts:2318-2520` | Pada `verified_fail`, status tidak tercatat eksplisit pada pesan/versi; belum ada opsi rollback opt-in; `previewRunning` tidak menghitung kesehatan nyata. | Pengguna tidak tahu versi gagal verifikasi dan status preview tidak akurat. | Status `[VERIFY FAILED]` tercatat eksplisit pada pesan & label versi, opsi opt-in `CARMEN_ROLLBACK_ON_VERIFY_FAIL=1` ditambahkan, `previewRunning` dihitung dari kesehatan nyata `inspectPreviewEntryHealth` + backend runtime + tes regresi lulus. | FIXED |
| A3 | P1 | `server.ts:2899-2920`, `src/components/WorkspaceView.tsx` | `res.on('close')` memanggil `stopAgentSession()` sehingga disconnect jaringan/refresh mematikan agent di tengah jalan. | Giliran agent putus saat klien sementara terputus. | Server tidak lagi membatalkan sesi saat `res.on('close')` dan mengekspos `agentActive` di `/workspace`; klien `WorkspaceView.tsx` otomatis melakukan reconnect polling saat `agentActive === true`. | FIXED |
| A4 | P1 | `server.ts`, `server/agent/orchestrator.ts`, `server/runtime/sandbox.ts` | Chat paralel membatalkan giliran aktif; `activeSessions.delete` terjadi sebelum post-turn sync/snapshot; `preTurnCheckpoints` tanpa eviksi; `terminal/run` bisa membunuh proses agent. | Race condition file/snapshot & kebocoran memori checkpoint. | HTTP `409` bila sesi aktif, lock `terminal/run` vs agent aktif, pembersihan `activeSessions.delete` dipindahkan ke `finally` pasca-sync/snapshot, serta eviksi LRU/TTL `preTurnCheckpoints` + tes regresi lulus. | FIXED |
| A5 | P1 | `server/agent/orchestrator.ts` | Belum ada batas anggaran token (`CARMEN_MAX_TURN_TOKENS`) dan durasi maksimum (`CARMEN_MAX_TURN_DURATION_MS`) per giliran. | Potensi runaway cost / giliran macet berkepanjangan. | Enforcement `maxTurnTokens` (`CARMEN_MAX_TURN_TOKENS`) & `maxTurnDurationMs` (`CARMEN_MAX_TURN_DURATION_MS`) per giliran dengan handoff rapi + tes regresi lulus. | FIXED |
| A6 | P1 | `server/agent/orchestrator.ts`, `server/agent/parser.ts` | `compactLoopMessages` memotong mentah; `parser.ts` mendaftar 300 nama file; `messages.tool_events_json` dapat membengkak. | Kehilangan konteks penting & pembengkakan DB. | Ringkasan terstruktur pada compaction, peta file ringkas terkelompok (`(+N file lainnya; gunakan list_files atau search_files)`), dan `sanitizeToolEventsForStorage` (batas 1.000 karakter per detail) + tes regresi lulus. | FIXED |
| A7 | P2 | `server/agent/orchestrator.ts`, `server/db.ts` | Jalur structured-fallback dan native tool-call menduplikasi eksekusi/pencatatan tool; helper sync DB lama belum ditandai `@deprecated`. | Risiko divergensi perilaku antar jalur tool. | Diekstrak `prepareAndExecuteToolCall` & `recordUnifiedToolOutcome` untuk kedua jalur dengan tes paritas di `orchestrator.test.ts`; helper sync DB lama di `server/db.ts` ditandai `@deprecated`. | FIXED |
| A8 | P1 | `server/agent/parser.ts` | System prompt belum memuat kontrak runtime faktual lengkap, struktur modular, validasi server, isolasi user, migrasi skema, dan masih bias ke satu `index.html`. | Aplikasi hasil generasi rawan melanggar batasan runtime sandbox. | System prompt diperbarui dengan Runtime Contract faktual sandbox, panduan struktur modular multi-file, validasi server, isolasi user, dan migrasi skema (kompatibel penuh dengan `parser.test.ts`). | FIXED |
| A9 | P2 | `server/db/migrations.ts`, `server/db/postgresMigrations.ts`, `server.ts`, `server/agent/orchestrator.ts` | `project_versions` menyimpan snapshot penuh berulang; belum ada kuota jumlah proyek & total byte per pengguna. | Pertumbuhan penyimpanan cepat tanpa batas per pengguna. | Deduplikasi content-addressed via `project_version_blobs(hash, content)` + `__blobManifestV1` & `hydrateVersionSnapshotAsync` kompatibel mundur; kuota proyek/storage per user (HTTP `403`/`413`) + tes regresi lulus. | FIXED |
| A10 | P1 | `server/agent/orchestrator.ts`, `server.ts`, `src/components/WorkspaceView.tsx` | Retry compaction / structured fallback tidak mengirim event `text_reset` ke UI. | Teks streaming terduplikasi di UI saat retry. | Event SSE `text_reset` dikirim pada retry dan ditangani di `WorkspaceView.tsx` untuk mereset buffer `streamingText` + tes regresi lulus. | FIXED |
| A11 | P1 | `src/components/workspace/PreviewPane.tsx`, `server/runtime/preview.ts`, `server.ts` | Bridge preview tidak meneruskan header aplikasi allowlist (`Authorization`, `Accept`, `X-Requested-With`, `X-App-*`), tidak mendukung respons biner/base64, dan regex query terlalu ketat. | Aplikasi preview dengan auth header/binary download/query terenkode gagal. | Header aplikasi allowlist diteruskan (tanpa cookie/token Carmen), dukungan respons binary/base64 dengan batas ukuran, serta validasi query terenkode aman + tes integrasi lulus. | FIXED |
| A12 | P1 | `server/providers/openaiCompatible.ts`, `server/providers/coarena.ts`, `server/agent/orchestrator.ts`, `server/agent/router.ts`, `src/types.ts` | `max_tokens` tidak dikirim untuk OpenAI-compatible/Coarena; argumen JSON tool yang terpotong memicu pergantian model alih-alih umpan balik pemecahan file. | Output terpotong atau switch model yang tidak perlu saat menulis file besar. | Pengiriman `max_tokens`/`max_completion_tokens` dari katalog/default aman; deteksi `TOOL_ARGS_TRUNCATED` dan retry di rute yang sama dengan instruksi pemecahan perubahan + tes regresi lulus. | FIXED |
| H1 | P2 | `skills/*/*/SKILL.md` (39 berkas boilerplate) | 39 dari 71 skill memiliki blok `## Tool mapping` generik/boilerplate identik. | Panduan pemetaan tool kurang spesifik per domain. | Seluruh 39 bagian `## Tool mapping` diganti menjadi pemetaan spesifik domain menggunakan hanya 17 `AGENT_TOOLS` aktual (`0` boilerplate tersisa); `npm run test:skills` 19/19 lulus (71/71 skill valid). | FIXED |
| H2 | P2 | `server.ts` (`/api/auth/magic-link/verify`), tabel `builds` | `/api/auth/magic-link/verify` dead code; tabel `builds` tersisa tanpa rute aktif. | Kode mati membingungkan audit. | `/api/auth/magic-link/verify` kini mengembalikan HTTP 501 `EMAIL_TRANSPORT_UNAVAILABLE` secara konsisten; tabel `builds` dipertahankan non-destruktif untuk kompatibilitas mundur DB tanpa rute aktif. | FIXED |
| DB-IDX | P2 | `server/db/migrations.ts` (`008`), `server/db/postgresMigrations.ts` (`009`), `server/db/postgres-schema.sql` | Indeks hilang pada `provider_keys(user_id)`, `sessions(expires_at)`, dan `users(email_canonical)`. | Query login/key/pembersihan sesi melakukan full scan. | Ditambahkan migrasi aditif SQLite (`008`) & PostgreSQL (`009`) beserta `project_version_blobs` dan rollback aman (teruji 7/7 di `postgres.test.ts`). | FIXED |
| G2 | P1 | `server.ts` (`DELETE /api/auth/account`, `DELETE /api/projects/:id`) | `DELETE /api/auth/account` tidak menghentikan backend runtime proyek, tidak membersihkan `ARTIFACT_DIR`/preview/sandbox lengkap. | Proses yatim & artefak tertinggal setelah penghapusan akun. | Penghapusan akun & proyek kini menghentikan backend runtime dan membersihkan direktori sandbox/preview/artefak + cascade DB. | FIXED |
| G3 | P2 | `README.md`, `server.ts` (`/api/health`) | Batas single-instance in-memory belum dinyatakan di `/api/health`. | Operator bisa keliru men-scale horizontal tanpa awareness. | Didokumentasikan di `README.md` + diekspos `deploymentMode: 'single-instance'` pada `/api/health` terautentikasi. | FIXED |
| G4 | P2 | `.env.example`, `README.md`, `server.ts` | `CARMEN_TRUST_PROXY` ada di kode tetapi belum didokumentasikan di `.env.example`. | Operator reverse proxy bisa salah konfigurasi IP rate-limit. | Ditambahkan `CARMEN_TRUST_PROXY` serta seluruh variabel keamanan/kuota/rotasi/agent di `.env.example` dan `README.md`. | FIXED |
| G5 | P1 | `server/providers/sharedQuota.ts`, `server.ts` (`/api/auth/register`) | Kuota shared platform key hanya per-user tanpa batas **global** harian; registrasi terbuka dapat menguras key platform. | Penyalahgunaan pendaftaran berulang dapat menguras kuota key platform. | Ditambahkan batas harian global `CARMEN_SHARED_KEY_GLOBAL_MAX_*_PER_DAY` + `registerRateLimiter` (10/jam/IP) + tes regresi lulus. | FIXED |
| G6 | P2 | `server.ts` (middleware `X-Request-Id` & global error handler) | Respons error global belum menyertakan `requestId` (`X-Request-Id`) untuk korelasi log tanpa membocorkan stack/rahasia. | Sulit melacak error produksi secara aman. | Ditambahkan middleware `X-Request-Id` + `requestId` di global error handler tanpa membocorkan stack/rahasia + tes regresi lulus. | FIXED |
| G7 | P2 | `server/runtime/resourceBudget.ts`, `server/runtime/sandbox.ts`, `server/runtime/isolation.ts`, `server/runtime/preview.ts`, `server/runtime/isolation.test.ts` | `AsyncSemaphore.acquire` memanggil `timer.unref()` pada timeout sehingga event loop bisa keluar dini; batas resource belum memiliki tes regresi menyeluruh. | Risiko timeout semaphored gagal resolve saat idle & ketiadaan jaminan regresi untuk resource caps. | Dihapus `timer.unref()` pada `AsyncSemaphore.acquire` (`resourceBudget.ts:273`) dan ditambahkan tes regresi komprehensif (cgroup v2/v1, `SANDBOX_MAX_*`, `AsyncSemaphore` FIFO/abort/timeout, `PREVIEW_IDLE_TIMEOUT_MS`, `PREVIEW_MAX_CONCURRENT_PER_USER`) di `isolation.test.ts`. | FIXED |
| G8 | P1 | `server/security.ts`, `server.ts` (`/api/projects/import-zip`) | `normalizeProjectPath` belum menolak control chars & Unicode bidi override; `import-zip` men-scrub file diam-diam tanpa memberi tahu user. | Potensi path spoofing (bidi) dan modifikasi diam-diam saat impor ZIP. | `normalizeProjectPath` menolak control chars & Unicode bidi override; `import-zip` mengembalikan `scrubbedFiles` dan `warning` + tes regresi lulus. | FIXED |
| G9 | P2 | `src/components/*`, `src/i18n.ts`, `src/index.css` | Perlu audit kelengkapan ID/EN, zero emoji icons, zero multi-accent, serta verifikasi visual 1280px/768px/390px di Chromium. | Potensi cacat UI atau teks tidak diterjemahkan. | Terverifikasi `COPY.id` & `COPY.en` paritas tepat 480/480 key (0 kosong), 0 ikon emoji, aksen tunggal carmine (`#B52A42`/`#C8324B`), serta verifikasi Chromium nyata (`playwright-cli`) pada 1280×800, 768×1024, dan 390×844 dengan 0 console error dan 0 horizontal overflow (`scrollWidth === innerWidth`). | FIXED |
| G10 | P2 | `README.md` | Belum ada panduan backup & pemulihan SQLite, PostgreSQL, dan volume sandbox. | Risiko kehilangan data saat insiden operasional. | Ditambahkan bagian Backup & Pemulihan di `README.md`. | FIXED |
| G11 | P2 | `server.ts` (Auth) | Alur *forgot password* dan *change password* tidak ada. | Pengguna tidak dapat mereset kata sandi secara mandiri. | Dicatat sebagai keputusan pemilik produk (tidak diimplementasikan sesuai aturan keras tanpa fitur baru). | OPEN (Owner Decision) |

---

## 3. Matriks Kepatuhan PRD (G1)

Status jujur berdasarkan kode aktual (`docs/aistudio/PRD_CARMEN_bcc157dc.pdf`):
- **PASS**: Terimplementasi dan terverifikasi pada kode/tes saat ini.
- **PARTIAL**: Sebagian cakupan terimplementasi; rincian kesenjangan dicatat jujur.
- **N/A (Web-Only / Out of Scope)**: Di luar cakupan repositori web-only saat ini (aturan keras melarang penambahan fitur baru).
- **OPEN (Owner Decision)**: Membutuhkan keputusan/infrastruktur eksternal dari pemilik produk.

### 3.1 Autentikasi & Akun (`AUTH-*`)

| ID | Deskripsi PRD | Prioritas | Status | Bukti & Catatan Jujur |
| --- | --- | --- | --- | --- |
| AUTH-1 | Daftar/masuk dengan email + magic link atau password | P0 | PARTIAL | Email + password (`scrypt` async, throttle, dummy verify) berfungsi penuh (`server.ts`). Magic link mengembalikan HTTP 501 `EMAIL_TRANSPORT_UNAVAILABLE` karena transport email belum ada (tidak ditambah sesuai aturan keras). Forgot/change password dicatat sebagai `G11` (`OPEN`). |
| AUTH-2 | Login OAuth (Google, GitHub) | P1 | N/A (Out of Scope) | Tidak ada integrasi OAuth di repositori ini (dilarang ditambah pada tahap perbaikan). |
| AUTH-3 | Halaman profil, ganti bahasa, tema gelap/terang | P0 | PASS | Profil, toggle bahasa ID/EN (480/480 key), dan tema gelap/terang tersedia di `SettingsView.tsx` & `PATCH /api/auth/preferences`. |
| AUTH-4 | Hapus akun beserta seluruh data dan API key | P0 | PASS | `DELETE /api/auth/account` memverifikasi kata sandi (`S2`), menghentikan backend runtime, membersihkan direktori sandbox/preview/artefak (`G2`), dan menghapus cascade DB. |

### 3.2 Manajemen Provider & API Key (`KEY-*`)

| ID | Deskripsi PRD | Prioritas | Status | Bukti & Catatan Jujur |
| --- | --- | --- | --- | --- |
| KEY-1 | Tambah/ubah/hapus API key per provider | P0 | PASS | 6 slot PRD (Anthropic, OpenAI, Custom/Coarena, OpenRouter, Groq, Gemini) + Ollama tersedia di `/api/providers/keys` dengan AES-256-GCM Vault + rotasi `v3:<kid>` (`S5`). |
| KEY-2 | Tombol Uji Koneksi per key | P0 | PASS | `POST /api/providers/keys/:id/test` & `POST /api/providers/models/ephemeral` memverifikasi koneksi dan menampilkan pesan provider yang dinormalisasi. |
| KEY-3 | Pilih provider dan model aktif di prompt box | P0 | PASS | Pemilih provider/model aktif di `HomeView.tsx` & `ChatPanel.tsx`. |
| KEY-4 | Label Gratis / Berbayar / Tidak diketahui | P0 | PASS | Aturan katalog + tier OpenRouter/Groq/Gemini/Custom di `server/providers/catalog.ts` & `shared/modelIdentity.ts`. |
| KEY-5 | Filter daftar model (Semua / Gratis / Berbayar / Tool-calling) | P0 | PASS | Filter tersedia di pemilih model dan Settings. |
| KEY-6 | Fallback model pilihan pengguna | P1 | PASS | Diperketat (`S6`): fallback hanya menggunakan `fallbackProviderKeyId`/`fallbackModelId` eksplisit pengguna + model ter-cache dari key yang sama. |
| KEY-7 | Estimasi token dan biaya per sesi | P1 | PASS | Pencatatan `tokens_in`/`tokens_out` & estimasi biaya dari katalog di `orchestrator.ts` & `WorkspaceView.tsx`. |
| KEY-8 | Mode "Key hanya di perangkat" | P1 | PASS | Dikeraskan (`S7`): disimpan terenkripsi WebCrypto AES-256-GCM di IndexedDB (`src/lib/localKeyVault.ts`), dikirim per-request tanpa disimpan di DB server. |

### 3.3 Dashboard Proyek (`PRJ-*`)

| ID | Deskripsi PRD | Prioritas | Status | Bukti & Catatan Jujur |
| --- | --- | --- | --- | --- |
| PRJ-1 | Daftar proyek (nama, tipe, terakhir diubah, thumbnail) | P0 | PASS | `ProjectsView.tsx` & `HomeView.tsx` menampilkan kartu proyek (tipe saat ini web-only `type = 'web'`). |
| PRJ-2 | Buat proyek dari prompt atau template | P0 | PASS | Pembuatan dari prompt dan 7 template web (`server/templates/projectTemplates.ts`) berjalan penuh. |
| PRJ-3 | Ganti nama, duplikat, arsipkan, hapus proyek | P0 | PASS | Seluruh operasi CRUD + cleanup runtime/sandbox (`G2`) tersedia di `/api/projects/*`. |
| PRJ-4 | Pencarian dan filter proyek | P1 | PASS | Pencarian & filter status aktif/arsip tersedia di `ProjectsView.tsx`. |
| PRJ-5 | Impor proyek dari ZIP atau repository Git | P1 | PARTIAL | Impor ZIP terimplementasi lengkap dengan perlindungan ZIP Slip, control/bidi char, & notifikasi `scrubbedFiles` (`G8`). Impor langsung dari URL Git belum tersedia. |

### 3.4 Workspace (`WS-*`)

| ID | Deskripsi PRD | Prioritas | Status | Bukti & Catatan Jujur |
| --- | --- | --- | --- | --- |
| WS-1 | Panel Chat dengan AI (streaming SSE) | P0 | PASS | SSE streaming (`text_delta`, `text_reset`, `tool_event`, `status`, `error`, `done`) + reconnect polling (`A3`, `A10`). |
| WS-2 | Panel Kode: file tree + Monaco editor | P0 | PASS | `CodePane.tsx` dengan Monaco Editor, file tree, create/edit/delete, dan validasi path aman. |
| WS-3 | Panel Preview iframe + desktop/tablet/mobile | P0 | PASS | `PreviewPane.tsx` + `server/runtime/preview.ts` dengan origin terisolasi/token HMAC terpisah (`S5`), allowlist header, dan binary/base64 (`A11`). |
| WS-4 | Terminal log output & input perintah | P0 | PASS | `TerminalPane.tsx` & `/api/projects/:id/terminal/run` dengan lock terhadap agent aktif (`A4`) dan isolasi sandbox (`S1`). |
| WS-5 | Tampilan aksi AI dengan status | P0 | PASS | Kartu aksi per tool (`running`/`success`/`error`) di `ChatPanel.tsx`. |
| WS-6 | Tombol Stop menghentikan generasi | P0 | PASS | `POST /api/projects/:id/chat/stop` membatalkan sesi aktif dengan aman tanpa memicu abort saat sekadar disconnect SSE (`A3`). |
| WS-7 | Riwayat versi & Kembalikan ke versi ini | P0 | PASS | Snapshot dengan deduplikasi content-addressed blob (`A9`), label status verifikasi (`A2`), dan restore penuh. |
| WS-8 | Diff viewer sebelum/sesudah perubahan AI | P1 | PASS | `/api/projects/:id/versions/:vid/diff` & tampilan diff di workspace. |
| WS-9 | Auto-fix error build/runtime | P0 | PASS | Auto-verifikasi pasca-mutasi + loop perbaikan otomatis maksimal 3 siklus (`A1`) serta tombol Perbaiki dengan AI di preview/chat. |
| WS-10 | Mode Diskusi vs Mode Bangun | P1 | PASS | Mode `plan` (read-only) dan `build` (full tool) di `orchestrator.ts` & `ChatPanel.tsx`. |
| WS-11 | Lampirkan gambar ke prompt (model visi) | P1 | PASS | `imageBase64` divalidasi ukuran/tipenya (`S3`) dan diteruskan ke adapter visi. |
| WS-12 | File Aturan Proyek persisten | P1 | PASS | `project_rules` / project memory & custom rules terintegrasi di system prompt. |
| WS-13 | Penguncian file/folder agar tidak diubah AI | P2 | PASS | `locked_paths` diperiksa pada `write_file`/`edit_file`/`delete_file` di `orchestrator.ts`. |

### 3.5 Pembuatan Web Fullstack (`WEB-*`) & Template (`TPL-*`)

| ID | Deskripsi PRD | Prioritas | Status | Bukti & Catatan Jujur |
| --- | --- | --- | --- | --- |
| WEB-1 | Generate frontend (React + Vite + Tailwind) | P0 | PASS | Didukung penuh melalui template, system prompt modular (`A8`), dan preview/build sandbox. |
| WEB-2 | Generate backend (Node.js + API routes) | P0 | PASS | `server/runtime/backendRuntime.ts` menjalankan backend proyek terisolasi dan diproksi aman melalui preview bridge (`A11`). |
| WEB-3 | Database SQLite default; opsi Postgres eksternal | P0/P1 | PARTIAL | SQLite berjalan dan teruji penuh; skema & migrasi PostgreSQL (`009`) + tes unit paritas lulus, namun pengujian dengan server PostgreSQL nyata berstatus `NOT RUN` di kontainer ini. |
| WEB-4 | Autentikasi bawaan untuk aplikasi hasil generate | P1 | PASS | Didukung lewat prompt/template/skill auth dan panduan keamanan di Runtime Contract (`A8`). |
| WEB-5 | Manajemen environment variable proyek terenkripsi | P0 | PASS | `/api/projects/:id/env` mengenkripsi secret dengan AES-256-GCM Vault dan memvalidasi tipe input (`S3`, `S5`). |
| WEB-6 | Deploy satu klik ke hosting | P1 | PASS | `server/deploy/adapters.ts` (Vercel, Netlify, Cloudflare Pages, Self-Hosted Docker): build `dist/` di sandbox, menolak backend kustom pada target statis, dan polling hingga `READY`/`ERROR` (`D3`). |
| WEB-7 | Ekspor ZIP dan push ke GitHub | P0/P1 | PARTIAL | Ekspor ZIP (`GET /api/projects/:id/export.zip`) lulus & membersihkan rahasia; push langsung ke GitHub OAuth belum tersedia (`Out of Scope`). |
| APK-1–7 | Pembuatan Aplikasi Android (APK/AAB) | P0–P2 | N/A (Web-Only) | Tidak ada di repositori ini (`type` dikunci `'web'`, tidak ada rute `/api/builds/*` maupun worker Android). Dokumentasi & UI telah diselaraskan jujur (`F0-DOCS`). |
| TPL-1 | Template awal | P1 | PASS | 7 template web (SaaS Dashboard, Todo Fullstack, E-Commerce, Blog CMS, Landing Page, Portfolio, Chat App) di `server/templates/projectTemplates.ts`. |
| TPL-2 | Suggestion chips di halaman utama | P0 | PASS | Tersedia di `HomeView.tsx` dalam ID & EN. |

### 3.6 Kriteria Penerimaan MVP (`11.1`–`11.9`) & Kualitas Desain (`6.8.7`)

| Referensi PRD | Kriteria | Status | Bukti |
| --- | --- | --- | --- |
| MVP 11.1 | Registrasi, tambah key 6 slot provider, Uji Koneksi valid/tidak valid | PASS | Teruji di `api.integration.test.ts` & `providers.test.ts`. |
| MVP 11.2 | Daftar model dari API provider + label Gratis/Berbayar/Tidak diketahui | PASS | Teruji di `providers.test.ts` & `modelIdentity.test.ts`. |
| MVP 11.3 | Prompt aplikasi todo web berjalan di Preview (frontend + backend + SQLite) | PASS | Didukung oleh `backendRuntime.ts`, `preview.ts`, dan `orchestrator.ts` (kualitas generasi aktual tetap bergantung pada model LLM BYOK pengguna). |
| MVP 11.4 | Setiap perubahan AI membuat versi yang dapat dikembalikan | PASS | Teruji di `orchestrator.test.ts` & `api.integration.test.ts` termasuk deduplikasi blob (`A9`). |
| MVP 11.5 | Error build/runtime dapat dikirim ke AI lewat tombol Perbaiki + auto-fix | PASS | Auto-verifikasi + loop perbaikan otomatis 3 siklus (`A1`) & tombol Perbaiki di UI. |
| MVP 11.6 | Proyek Android dapat di-build menjadi APK debug | N/A (Web-Only) | Tidak termasuk cakupan repositori web-only saat ini. |
| MVP 11.7 | Ekspor ZIP dapat dijalankan lokal dan tidak mengandung API key | PASS | Teruji di `api.integration.test.ts` & `security.adversarial.test.ts`. |
| MVP 11.8 | Tidak ada API key di log server maupun respons API | PASS | Teruji di `security.test.ts` & `security.adversarial.test.ts` (9/9 PASS). |
| MVP 11.9 | Tata letak responsif + lolos uji desain `6.8.7` + preset Coarena AI | PASS | Preset Coarena tersedia di `SettingsView.tsx`; verifikasi visual Chromium pada 1280px, 768px, 390px lulus tanpa overflow/console error (`G9`). |
| Desain 6.8.7 (1–6) | Tanpa gradien/glow/emoji/radius >8px (kecuali avatar), token tunggal carmine `#C8324B`/`#B52A42`, state loading/empty/error/success, kontras AA, responsif 1280/768/390px | PASS | Audit statis (`src/index.css`, `src/i18n.ts`, `src/components/*`) + inspeksi Chromium nyata (`playwright-cli`) lulus (`G9`). |

