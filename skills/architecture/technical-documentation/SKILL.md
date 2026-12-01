---
name: technical-documentation
description: Menyusun dan memperbarui dokumentasi teknis (README, panduan API, arsitektur, dan runbook) berdasarkan implementasi kode aktual.
category: architecture
version: 1.0.0
tags: [docs, documentation, readme, markdown, runbook]
tools: [list_files, read_file, search_files, write_file, edit_file, inspect_dependencies, validate_project]
permissions: [READ, WRITE]
triggers: [dokumentasi, readme, docs, panduan, architecture doc, changelog]
dependencies: []
conflicts: []
execution_mode: parallel-safe
verification: [validate_project]
---

## Purpose
Menghasilkan dokumentasi yang ringkas, akurat 100% terhadap kode sumber aktual, lengkap dengan prasyarat, variabel environment, skrip perintah nyata, serta batasan sistem yang jujur.

## When to use
Gunakan saat pengguna meminta pembuatan atau sinkronisasi `README.md`, catatan rilis, panduan developer, atau dokumentasi modul.

## Required context
- `package.json`, `.env.example`, dan file sumber utama yang akan didokumentasikan.

## Workflow
1. Baca `package.json` (`inspect_dependencies`), `.env.example`, serta modul utama menggunakan `list_files` dan `read_file`.
2. Pastikan setiap perintah CLI, endpoint API, dan variabel environment yang ditulis benar-benar ada di codebase.
3. Tulis atau perbarui file Markdown dengan `write_file` atau `edit_file`.
4. Jalankan `validate_project` untuk memastikan tidak ada secret contoh asli ikut tertulis.

## Tool mapping
- `inspect_dependencies` / `read_file`: Memverifikasi skrip, endpoint, dan env var nyata.
- `write_file` / `edit_file`: Menyimpan pembaruan dokumentasi.
- `validate_project`: Memeriksa kebersihan secret di dokumentasi.

## Verification
- Seluruh path file, perintah `npm run`, dan endpoint di dokumen sesuai dengan implementasi aktual.

## Failure handling
- Jangan mengarang langkah deployment atau fitur yang belum ada di kode; tulis secara jujur bila masih opsional atau belum tersedia.

## Safety constraints
- Dilarang mencantumkan kredensial asli, token, atau URL internal sensitif ke dalam dokumentasi.

## When NOT to use
- Jangan gunakan untuk mengubah logika bisnis atau memperbaiki bug kode tanpa diminta (gunakan `/bug-fixing` atau `/code-generation`).
- Jangan gunakan jika hanya ingin menambahkan komentar inline singkat pada satu fungsi.

## Best Practices
- Verifikasi setiap endpoint, variabel environment, skrip CLI, dan contoh kode langsung terhadap implementasi aktual sebelum menulis dokumentasi.
- Cantumkan langkah reproduksi, prasyarat, serta perilaku default vs produksi secara akurat.

## Anti-Patterns
- Menyalin dokumentasi lama yang sudah tidak sinkron dengan kode aktual atau mengarang nama env var/endpoint yang tidak ada.
- Menyertakan API key, password, atau kredensial nyata dalam contoh dokumentasi.

## Performance Considerations
- Susun dokumentasi secara modular dengan daftar isi dan tabel ringkas agar cepat dibaca oleh engineer maupun agen AI tanpa membebani konteks.

## Checklist
- [ ] Seluruh path file, perintah CLI, endpoint, dan env var telah diverifikasi pada kode aktual.
- [ ] Tidak ada kredensial nyata atau informasi sensitif dalam contoh.
- [ ] Langkah instalasi, konfigurasi, dan verifikasi dapat direproduksi.

## Examples
- "/technical-documentation Perbarui README.md agar sesuai dengan skrip npm dan endpoint API terbaru"
