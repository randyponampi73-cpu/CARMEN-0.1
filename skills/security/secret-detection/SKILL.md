---
name: secret-detection
description: Mendeteksi kebocoran API key, token autentikasi, private key, atau password hardcoded di seluruh file workspace proyek.
category: security
version: 1.0.0
tags: [secrets, credentials, api-key, redaction, env]
tools: [list_files, search_files, read_file, edit_file, write_file, validate_project]
permissions: [READ, WRITE]
triggers: [secret, api key bocor, credential, token hardcoded, env example, leak]
dependencies: []
conflicts: []
execution_mode: sequential
verification: [validate_project]
---

## Purpose
Menemukan kredensial plaintext yang tidak sengaja ditulis di kode sumber atau file konfigurasi proyek, memindahkannya ke konfigurasi environment yang aman, dan mengganti placeholder di `.env.example`.

## When to use
Gunakan sebelum berbagi/mengekspor proyek, saat `validate_project` mendeteksi pola key plaintext, atau ketika pengguna meminta pembersihan rahasia di kode.

## Required context
- Daftar file proyek (`list_files`) dan hasil pemeriksaan `validate_project`.

## Workflow
1. Jalankan `validate_project` untuk pemeriksaan pola token otomatis di seluruh file workspace.
2. Telusuri kata kunci sensitif (`API_KEY`, `SECRET`, `PASSWORD`, `PRIVATE KEY`, `Bearer`) memakai `search_files`.
3. Periksa temuan melalui `read_file` tanpa menyalin ulang nilai rahasianya dalam ringkasan.
4. Ganti nilai hardcoded dengan pembacaan environment server-side (`process.env.<NAME>`) via `edit_file` dan dokumentasikan nama variabel tanpa nilai di `.env.example`.
5. Jalankan ulang `validate_project` untuk memastikan tidak ada kebocoran tersisa.

## Tool mapping
- `validate_project`: Deteksi bawaan kebocoran pola key.
- `search_files` / `read_file`: Pemeriksaan manual konfigurasi berisiko.
- `edit_file`: Penghapusan secret hardcoded dan pemindahan ke environment variable.

## Verification
- `validate_project` lulus tanpa peringatan kebocoran API key.

## Failure handling
- Jika file biner/aset tidak dapat dipindai teksnya, catat secara eksplisit pada laporan.

## Safety constraints
- Jangan pernah mencetak atau mengulang isi token sensitif di output chat, log, atau catatan project memory.

## When NOT to use
- Jangan gunakan untuk mengaudit kerentanan logika non-secret seperti CSRF, IDOR, atau SQLi (gunakan `/security-audit`).
- Jangan gunakan untuk mengelola dokumentasi env var umum tanpa investigasi kebocoran (gunakan `/environment-configuration`).

## Best Practices
- Pindai seluruh file kode, tes, konfigurasi, dan log untuk pola API key, bearer token, private key PEM, password hardcoded, dan connection string berkredensial.
- Pastikan seluruh log error, output tool, dan respons API selalu melewati fungsi redaksi/scrubbing secret.

## Anti-Patterns
- Hanya mengganti sebagian karakter secret di kode tanpa memindahkannya ke environment variable atau tanpa menyarankan rotasi kunci bila sempat terpapar.
- Mencetak isi `process.env` atau header `Authorization` ke console/log.

## Performance Considerations
- Kecualikan direktori biner, `node_modules`, dan build output besar saat pemindaian agar deteksi cepat dan minim false positive.

## Checklist
- [ ] Tidak ada API key, token, private key, atau password nyata hardcoded di workspace.
- [ ] Contoh di `.env.example` dan dokumentasi hanya menggunakan nilai dummy aman.
- [ ] Mekanisme scrubbing secret pada log dan pesan error terverifikasi.

## Examples
- "/secret-detection Pindai seluruh proyek dan pindahkan konfigurasi kunci API ke variabel lingkungan aman"
