<div align="center">

# CARMEN

**Self-hosted AI full-stack web app builder untuk developer dan tim yang ingin membangun aplikasi web dari prompt sambil memegang kendali penuh atas kode, API key, dan infrastruktur sendiri.**

[![CI](https://github.com/randyponampi73-cpu/CARMEN-0.1/actions/workflows/ci.yml/badge.svg)](https://github.com/randyponampi73-cpu/CARMEN-0.1/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-8F1D36.svg)](LICENSE)
![Version 0.1.0](https://img.shields.io/badge/Version-0.1.0-1e293b)
![Node.js >=22](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white)
![PostgreSQL 16+](https://img.shields.io/badge/PostgreSQL-16%2B-4169E1?logo=postgresql&logoColor=white)

<br />

<img src="docs/assets/hero-workspace.png" alt="Workspace CARMEN menampilkan panel chat AI Agent berdampingan dengan preview live aplikasi web full-stack" width="100%" />

</div>

---

## Tampilan Aplikasi

| Dashboard Utama | Workspace & Preview Live |
| :---: | :---: |
| ![Dashboard CARMEN dengan tata letak Bento Grid, prompt composer, ringkasan metrik, proyek terakhir, dan template awal](docs/assets/dashboard.png) | ![Workspace CARMEN dengan panel chat AI, toolbar verifikasi browser, dan preview live aplikasi web](docs/assets/hero-workspace.png) |
| *Dashboard utama dengan prompt composer, ringkasan proyek, grafik aktivitas, dan template starter.* | *Workspace terintegrasi dengan AI chat, preview live terisolasi, dan kontrol viewport responsif.* |

| Editor Kode (Monaco) | Antarmuka Deploy |
| :---: | :---: |
| ![Editor kode Monaco terintegrasi di CARMEN dengan file explorer dan syntax highlighting TypeScript](docs/assets/code-editor.png) | ![Modal Deploy CARMEN untuk Vercel, Netlify, Cloudflare Pages, Render, dan Self-Hosted Docker](docs/assets/deployment-modal.png) |
| *Editor Monaco terintegrasi dengan pohon file proyek, pencarian global, dan kunci proteksi file.* | *Deploy langsung ke Vercel, Netlify, Cloudflare Pages, Render, atau paket Self-Hosted Docker.* |

---

## Mengapa CARMEN

- **Self-Hosted & Kendali Penuh atas Data** — Semua source code proyek, riwayat chat, dan API key provider LLM berjalan di server milik sendiri (dengan enkripsi AES-256-GCM di database atau opsi vault lokal browser WebCrypto/IndexedDB) tanpa dikirim ke layanan perantara pihak ketiga.
- **Isolasi Sandbox OS-Level Nyata** — Setiap proyek menjalankan build, test, dan proses backend di dalam sandbox terisolasi tingkat OS (Docker, Podman, atau Linux namespace + batas CPU/RAM/PID serta `/tmp` tmpfs terpisah), bukan sekadar pemisahan folder logis di level aplikasi.
- **Isolasi Database Multi-Tenant per Skema PostgreSQL** — Setiap aplikasi yang dibangun mendapatkan skema PostgreSQL 16+ tersendiri (`tenant_<projectId>`) dengan pembatasan hak akses (`REVOKE ALL ... FROM PUBLIC`), `SET LOCAL search_path`, serta batas waktu query dan lock.
- **Self-Healing yang Jujur dengan Rollback Otomatis** — Setelah agen mengubah kode, sistem memverifikasi ulang hasil perbaikan melalui build, test, dan pemeriksaan browser (Headless Chromium) sebelum menyatakan berhasil. Jika sebuah upaya perbaikan justru memperburuk jumlah error, sistem otomatis melakukan rollback ke snapshot sebelum perbaikan.
- **Workflow Engine yang Resumable & Paralel Tanpa Konflik File** — Tugas engineering bertahap disimpan dengan checkpoint sehingga dapat dilanjutkan (*resume*) apabila terhenti, dan mengeksekusi batch task independen secara paralel dengan koordinasi file-lock agar tidak saling menimpa.

---

## Quick Start

Prasyarat: **Docker + Docker Compose v2** (Docker Desktop di Windows/macOS atau Docker Engine di Linux).

1. **Clone repositori:**
   ```bash
   git clone https://github.com/randyponampi73-cpu/CARMEN-0.1.git
   cd CARMEN-0.1
   ```
2. **Jalankan installer otomatis:**
   - **Linux / macOS:** `./install.sh`
   - **Windows (PowerShell):** `powershell -ExecutionPolicy Bypass -File .\install.ps1`
3. **Buka browser** ke URL yang ditampilkan installer (default lokal: `http://localhost`).
4. **Masuk dan hubungkan API key provider LLM** (cloud BYOK atau Ollama/LM Studio lokal) melalui menu **Pengaturan → Provider**, lalu mulai bangun aplikasi dari prompt.

Untuk instalasi pengembangan lokal dari source (`npm run setup` + `npm run dev`), konfigurasi domain HTTPS, atau opsi Redis/PgBouncer, lihat panduan lengkap di **[INSTALLATION.md](INSTALLATION.md)**.

---

## Fitur

- **Multi-Provider LLM (BYOK & Lokal)** — Mendukung Google Gemini, Anthropic, OpenAI, OpenRouter, Groq, Coarena AI, Ollama, LM Studio, serta endpoint OpenAI-compatible kustom (termasuk preset DeepSeek, Mistral AI, dan xAI), dilengkapi pemilihan model dan failover otomatis.
- **Editor Kode Terintegrasi (Monaco)** — Pohon file proyek, edit multi-tab dengan syntax highlighting TypeScript/JavaScript/HTML/CSS/JSON, pencarian dan ganti global (*find & replace*), diff antar versi, serta *file lock* agar file penting tidak ditimpa AI.
- **Preview Live Interaktif & Verifikasi Browser** — Preview aplikasi di dalam sandbox iframe opaque-origin dengan pilihan viewport desktop/tablet/mobile, inspektor elemen visual, tangkapan layar untuk model vision, serta pemeriksaan otomatis di Headless Chromium.
- **Database Viewer PostgreSQL** — Inspeksi tabel, kolom, dan data pada skema PostgreSQL terisolasi milik proyek langsung dari workspace.
- **Terminal, Git & Workflow** — Terminal sandbox multi-sesi, kontrol server backend (`Start`/`Restart`/`Stop`), integrasi Git/GitHub (branch, diff, pre-commit review, commit, rollback, pull, push, PR), dan orkestrasi workflow bertahap dengan 71 built-in Agent Skills.
- **Export & Deploy** — Ekspor proyek sebagai arsip ZIP bersih (bebas secret/.env) serta adapter deploy untuk Vercel, Netlify, Cloudflare Pages, Render, dan konfigurasi Self-Hosted Docker.

---

## Stack Teknologi yang Didukung

Saat ini CARMEN berfokus khusus membangun **aplikasi web full-stack** dengan stack berikut:

| Lapisan | Teknologi yang Didukung |
| --- | --- |
| **Frontend Aplikasi** | React 19, TypeScript, Vite, Tailwind CSS, HTML/CSS/Vanilla JS |
| **Backend & API** | Node.js 22+ (TypeScript / JavaScript), Express |
| **Database** | PostgreSQL 16+ (platform & skema tenant per proyek `tenant_<projectId>`) |
| **Runtime & Infrastruktur** | Docker, Podman, Linux Namespaces, Caddy, Redis (opsional untuk rate limit multi-instance) |

> **Cakupan:** CARMEN saat ini hanya mendukung proyek web (`Node.js/TypeScript + React + PostgreSQL`). Bahasa backend lain (seperti Python, Go, PHP, Ruby) dan build aplikasi mobile/APK belum didukung.

---

## Dokumentasi

- **[INSTALLATION.md](INSTALLATION.md)** — Panduan instalasi lengkap (Docker & pengembangan lokal)
- **[TROUBLESHOOTING.md](TROUBLESHOOTING.md)** — Solusi kendala instalasi, Docker, dan runtime
- **[CONTRIBUTING.md](CONTRIBUTING.md)** — Setup development, daftar script test, dan konvensi commit
- **[DOCKER.md](DOCKER.md)** · **[BACKUP_AND_RESTORE.md](BACKUP_AND_RESTORE.md)** · **[UPDATE.md](UPDATE.md)** — Panduan operasional Docker, backup PostgreSQL, dan pembaruan versi
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** · **[docs/CONFIGURATION.md](docs/CONFIGURATION.md)** · **[docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md)** — Arsitektur sistem, referensi variabel lingkungan, dan tinjauan keamanan

<details>
<summary><strong>Referensi Singkat Variabel Lingkungan Utama</strong> (daftar lengkap di <a href="docs/CONFIGURATION.md">docs/CONFIGURATION.md</a> &amp; <a href=".env.example">.env.example</a>)</summary>

| Variabel | Keterangan |
| --- | --- |
| `DATABASE_URL` *(wajib)* | Connection string PostgreSQL 16+. |
| `ENCRYPTION_SECRET`, `SESSION_SECRET` | Kunci master AES-256-GCM (minimal 32 karakter acak) & secret HMAC token preview. |
| `PORT`, `HOST` | Port HTTP server (`3000` untuk lokal, `8080` di dalam Docker di belakang Caddy). |
| `CARMEN_SANDBOX_DRIVER`, `CARMEN_SANDBOX_PULL_TIMEOUT_MS`, `ARTIFACT_DIR` | Driver isolasi (`auto`\|`docker`\|`podman`\|`linux-namespace`), timeout pull image OCI, dan direktori artefak. |
| `CARMEN_PG_TENANT_ROLE`, `CARMEN_LOCAL_PROVIDER_ALLOWLIST` | Role PostgreSQL opsional untuk query tenant dan allowlist opt-in Ollama/LM Studio sisi server. |
| `CARMEN_BROWSER_NO_SANDBOX`, `CARMEN_BROWSER_REQUIRE_SANDBOX` | Kebijakan sandbox Headless Chromium untuk `verify_browser`. |
| `CARMEN_WRITE_FILE_GUARD_MODE`, `CARMEN_WORKFLOW_LEASE_TTL_MS`, `CARMEN_DISABLE_AUTO_START` | Guard overwrite file besar, TTL lease workflow di DB, dan flag nonaktifkan auto-start server saat test. |

</details>

---

## Lisensi

Proyek ini dirilis di bawah lisensi **MIT** — lihat file **[LICENSE](LICENSE)** untuk detail lengkap.

Atribusi dan pemberitahuan lisensi pihak ketiga (termasuk pola berlisensi MIT yang diadaptasi dari `bolt.diy` serta font SIL OFL 1.1 *Plus Jakarta Sans* dan *JetBrains Mono*) tercantum di **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**.
