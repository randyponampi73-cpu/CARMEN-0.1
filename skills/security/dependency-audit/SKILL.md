---
name: dependency-audit
description: Memeriksa package.json, versi paket, skrip lifecycle install berisiko, dan risiko keamanan rantai pasok dependensi.
category: security
version: 1.0.0
tags: [dependencies, npm, supply-chain, package-json, audit]
tools: [inspect_dependencies, read_file, search_files, edit_file, validate_project]
permissions: [READ, WRITE]
triggers: [dependensi, dependency audit, npm audit, package.json, lifecycle script]
dependencies: []
conflicts: []
execution_mode: parallel-safe
verification: [validate_project]
---

## Purpose
Mengidentifikasi risiko pada manifest dependensi proyek seperti skrip `preinstall`/`postinstall` berbahaya, paket tidak terpakai, pin versi tidak stabil, atau pola impor yang mencurigakan.

## When to use
Gunakan sebelum menjalankan instalasi paket baru, saat meninjau proyek impor pihak ketiga, atau ketika pengguna meminta audit dependensi.

## Required context
- File `package.json` dan daftar impor pada source proyek.

## Workflow
1. Jalankan `inspect_dependencies` untuk mengaudit daftar `dependencies`, `devDependencies`, dan skrip lifecycle (`preinstall`, `install`, `postinstall`, `prepare`).
2. Baca `package.json` lengkap lewat `read_file` dan verifikasi skrip `scripts` tidak mengeksekusi perintah unduhan eksternal atau shell obfuscated.
3. Cocokkan pemakaian paket aktual menggunakan `search_files`.
4. Bersihkan atau perbaiki entri `package.json` yang bermasalah melalui `edit_file`, lalu jalankan `validate_project`.

## Tool mapping
- `inspect_dependencies`: Audit otomatis manifest & lifecycle script di CARMEN.
- `read_file`: Verifikasi struktur lengkap `package.json`.
- `search_files`: Memeriksa apakah paket tertentu benar-benar digunakan.
- `edit_file`: Memperbarui versi atau menghapus paket mencurigakan.

## Verification
- `inspect_dependencies` melaporkan status audit lifecycle script aman dan `validate_project` lulus.

## Failure handling
- Jika proyek tidak memakai `package.json` (web statis murni), laporkan hasil apa adanya tanpa memaksakan file baru.

## Safety constraints
- Dilarang menjalankan instalasi paket yang mengandung lifecycle script eksekusi shell mencurigakan tanpa konfirmasi pengguna.

## When NOT to use
- Jangan gunakan untuk mengaudit logika bisnis atau kerentanan kode aplikasi sendiri seperti SQLi/XSS (gunakan `/security-audit` atau `/vulnerability-analysis`).
- Jangan gunakan untuk menulis fitur aplikasi baru.

## Best Practices
- Periksa `package.json` dan lockfile terhadap versi rentan, dependensi tidak terpakai, lifecycle script berbahaya (`preinstall`/`postinstall`), serta paket dengan izin/sumber tidak jelas.
- Utamakan upgrade minimal yang aman dan uji kembali seluruh test suite setelah setiap perubahan dependensi.

## Anti-Patterns
- Menambahkan paket baru sembarangan untuk utilitas kecil yang sudah tersedia di Node.js bawaan.
- Mengabaikan peringatan supply-chain atau mematikan verifikasi lockfile/integritas.

## Performance Considerations
- Hindari dependensi berat di bundle client frontend yang membengkakkan ukuran JavaScript dan waktu muat awal aplikasi.

## Checklist
- [ ] `package.json` dan dependensi utama diperiksa terhadap risiko supply-chain dan lifecycle script.
- [ ] Tidak ada paket mencurigakan atau dependensi duplikat yang tidak diperlukan.
- [ ] Build dan test tetap lulus setelah pembaruan dependensi.

## Examples
- "/dependency-audit Audit package.json proyek ini untuk lifecycle script berbahaya dan dependensi usang"
