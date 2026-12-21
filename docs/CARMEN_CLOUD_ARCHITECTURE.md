# CARMEN — Cloud Architecture & Rp0/No-Credit-Card Feasibility Analysis

**Evaluation Date:** `2026-12-06`

---

## 1. Honest Assessment of Rp0/Month + No-Credit-Card Managed Cloud Hosting

> `[FAKTA]` **Kesimpulan Terbuka:** Menjalankan **seluruh** CARMEN — termasuk sandbox eksekusi Node.js + `npm install` + custom Express backend + Git CLI + Headless Chromium `verify_browser` — secara penuh di cloud publik dengan biaya **Rp0/bulan, tanpa kartu kredit, dan tanpa server/VPS** **TIDAK DAPAT DIPENUHI** oleh layanan serverless edge gratis (Cloudflare Workers Free, Cloudflare Pages, Firebase Spark) secara tunggal.

Setiap layanan managed cloud gratis berikut diverifikasi terhadap dokumentasi resmi per **`2026-12-06`**:

| Service | Free Tier Allowance | Credit Card Required? | Can Run CARMEN Full-Stack Sandbox (`npm`/`git`/Express/Chromium)? | Official Source (Checked `2026-12-06`) |
|---|---|---|---|---|
| **Cloudflare Pages (Free)** | Unlimited bandwidth, 500 builds/mo, 20,000 files/site, 25 MiB/file, 100 projects | **No** (free static hosting) | **No** — static CDN + Pages Functions (subject to Workers Free limits) | `https://developers.cloudflare.com/pages/platform/limits/` |
| **Cloudflare Workers (Free)** | 100,000 requests/day, **10 ms CPU time / invocation**, no persistent local FS, no OS child processes | **No** | **No** — cannot run Express monolith, `npm`, `tsc`, `git`, Docker, or Chromium; suitable only for lightweight Web-Standard edge API/proxy | `https://developers.cloudflare.com/workers/platform/pricing/` & `limits/` |
| **Cloudflare D1 (Free)** | 5 GB total storage, 5M rows read/day, 100k rows written/day, max 10 databases (500 MB each) | **No** | Metadata DB only (requires rewriting `pg` PostgreSQL driver & per-project tenant schemas to D1 HTTP/binding API) | `https://developers.cloudflare.com/d1/platform/pricing/` & `limits/` |
| **Cloudflare R2 (Free)** | 10 GB storage/mo, 1M Class A ops, 10M Class B ops, \$0 egress | **YES (Credit Card / PayPal required to activate)** | Object storage only — **fails no-credit-card constraint** | `https://developers.cloudflare.com/r2/pricing/` & `billing-policy/` |
| **Firebase Spark Plan** | Auth (50k MAU), Firestore (1 GiB, 50k reads/20k writes/day), Hosting (10 GB) | **No** for Spark; **YES (Blaze)** for Cloud Functions & default Cloud Storage buckets (post-Sept 2024 policy) | **No** — Cloud Functions disabled on Spark; cannot run persistent Node sandboxes or containers | `https://firebase.google.com/pricing` & `firebase-pricing-plans` |

---

## 2. Recommended Separated Architecture (Zero Lock-In)

CARMEN memisahkan 6 domain secara eksplisit agar setiap lapisan dapat di-host sesuai anggaran tanpa mengunci seluruh platform ke satu vendor:

1. **CARMEN Web Frontend (`dist/`)**: Static SPA React 19 + Vite 8 -> dapat di-host **Rp0 tanpa kartu kredit** di Cloudflare Pages / GitHub Pages / Netlify / Vercel (atau dilayani langsung oleh `server.ts`).
2. **CARMEN Control-Plane API (`server.ts` + `server/routes/*`)**: Express + TypeScript -> berjalan di mesin pengguna, Docker self-hosted, atau container cloud (Cloud Run / Fly / Railway / Render).
3. **Project Execution Runtime (`server/runtime/runtimeAdapter.ts`)**:
   - Mode Default: `IsolatedSandboxRuntimeAdapter` (Docker/Podman/Linux-namespace pada host CARMEN).
   - Mode Terpisah: `RemoteRuntimeAdapter` (`CARMEN_RUNTIME_ADAPTER=remote-runner`, `CARMEN_REMOTE_RUNTIME_URL`, `CARMEN_REMOTE_RUNTIME_TOKEN`) untuk mendelegasikan eksekusi ke runner terpisah milik pengguna (User-Owned Runtime) atau managed cloud runner.
   - Fail-closed jujur (`REMOTE_RUNTIME_NOT_CONFIGURED` / `SANDBOX_ISOLATION_UNAVAILABLE`) — tidak pernah membuat terminal palsu.
4. **Persistence (`server/db/*`)**: **PostgreSQL 16+ wajib** (`pg`, dengan dukungan opsional PgBouncer untuk pooling dan Redis untuk rate limit terdistribusi) baik untuk tabel platform maupun skema tenant per proyek (`tenant_<projectId>`).
5. **Cloud AI Providers (`server/providers/*`)**: BYOK (Gemini, Groq, OpenRouter, Coarena, Anthropic, OpenAI, Custom) -> kunci terenkripsi AES-256-GCM di DB atau Local-Only di IndexedDB WebCrypto browser.
6. **User-Owned Local AI (Ollama & LM Studio)**:

---

## 3. Ollama & LM Studio Browser-to-Local Architecture Audit (Section 10)

`[FAKTA]` CARMEN mendukung dua jalur integrasi Local AI (`src/lib/browserLocalOllama.ts` + `server/providers/localProviders.ts`):

| Concern | Actual Behavior in CARMEN | Security & Compatibility Analysis |
|---|---|---|
| **CORS & `OLLAMA_ORIGINS`** | `src/lib/browserLocalOllama.ts:79-84` menampilkan panduan origin spesifik (`$env:OLLAMA_ORIGINS="<exact-origin>"`) dan secara eksplisit **memperingatkan agar menghindari wildcard `OLLAMA_ORIGINS="*"`** kecuali untuk pengujian lokal sementara. | `[ANALISIS]` Wildcard `*` berbahaya karena situs web mana pun di tab lain dapat memanggil API Ollama lokal (exfiltrasi daftar model, DoS GPU/CPU, atau prompt injection ke model lokal). Origin pin eksplisit adalah standar aman yang tepat. |
| **HTTPS & Mixed Content** | Browser modern (Chromium/Firefox/Safari) mengizinkan fetch dari halaman `https://` ke `http://localhost:<port>` dan `http://127.0.0.1:<port>` sebagai *potentially trustworthy loopback origin* (W3C Secure Contexts), **tetapi** perilaku `localhost` vs `127.0.0.1` dan Private Network Access (PNA) dapat berbeda antar browser/OS (mis. IPv6 `::1` di Windows, Safari/iOS strict blocking, HP yang tidak menjalankan Ollama lokal). | `[FAKTA]` `validateBrowserLocalUrl()` (`src/lib/browserLocalOllama.ts:98-132`) mewajibkan port eksplisit pada loopback, memblokir IP privat RFC1918/link-local (`10.x`, `192.168.x`, `172.16-31.x`, `169.254.x`), dan mewajibkan `https://` untuk host non-lokal. `[BELUM DIVERIFIKASI]` Pengujian lintas-origin dari domain HTTPS publik ke daemon Ollama fisik di laptop Windows/macOS/Safari. |
| **Streaming, Discovery & Timeouts** | Mendukung native Ollama (`/api/tags`, `/api/show`, `/api/chat` NDJSON streaming + `think` + `tool_calls`) dan OpenAI-compatible (`/v1/models`, `/v1/chat/completions` SSE) dengan `AbortSignal`, timeout, dan fallback diagnostik error yang jelas. | `[FAKTA]` Terverifikasi unit test (`src/lib/browserLocalOllama.test.ts` & `server/providers/ollama.integration.test.ts` & `localProviders.adversarial.test.ts`). |
| **Authentication / Keyless** | Local provider bekerja tanpa API key (sentinel key tidak pernah dikirim keluar sebagai header `Authorization` jika tidak diisi pengguna). | `[FAKTA]` Diverifikasi di `server/providers/localProviders.ts`. |
