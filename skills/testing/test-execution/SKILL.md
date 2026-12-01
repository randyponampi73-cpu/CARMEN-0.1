---
name: test-execution
description: Menjalankan test suite proyek di lingkungan sandbox terisolasi, mengumpulkan metrik lulus/gagal, dan melaporkan bukti hasil uji.
category: testing
version: 1.0.0
tags: [test, run-tests, verification, sandbox, report]
tools: [list_files, read_file, run_tests, run_command, read_logs, validate_project]
permissions: [READ, EXECUTE]
triggers: [jalankan test, run test, uji proyek, cek test, test suite]
dependencies: []
conflicts: []
execution_mode: parallel-safe
verification: [run_tests]
---

## Purpose
Menjalankan suite pengujian proyek secara jujur dan deterministik di sandbox, melaporkan jumlah lulus/gagal aktual serta penyebab bila ada skrip yang belum tersedia.

## When to use
Gunakan ketika pengguna meminta menjalankan pengujian, memverifikasi hasil perubahan kode, atau memeriksa kesehatan test suite saat ini.

## Required context
- `package.json` untuk melihat definisi skrip `"test"`, dan daftar file test di workspace.

## Workflow
1. Periksa `package.json` dan cari berkas uji (`list_files` / `read_file`) untuk memastikan suite uji tersedia.
2. Jalankan `run_tests` (atau `run_command` spesifik seperti `node --test ...` jika dibutuhkan).
3. Jika test gagal, kumpulkan rincian kegagalan dan log melalui `read_logs` tanpa menyembunyikan error.
4. Jalankan `validate_project` dan laporkan ringkasan jujur jumlah test lulus, gagal, atau tidak terverifikasi.

## Tool mapping
- `read_file`: Memeriksa skrip uji pada `package.json`.
- `run_tests`: Mengeksekusi `npm test` di sandbox terisolasi.
- `run_command`: Menjalankan berkas uji spesifik saat debugging.
- `read_logs`: Mengambil detail keluaran eksekusi.

## Verification
- Hasil status akhir didasarkan pada exit code dan output aktual dari `run_tests`.

## Failure handling
- Jika `package.json` tidak memiliki skrip `test`, laporkan status NOT VERIFIED dan rekomendasikan pembuatan test via `test-generation`.

## Safety constraints
- Jangan pernah mengeklaim pengujian lulus tanpa bukti eksekusi nyata.

## When NOT to use
- Jangan gunakan untuk menulis skenario test baru dari nol (gunakan `/test-generation` atau `/e2e-testing`).
- Jangan gunakan untuk merancang arsitektur aplikasi (gunakan `/system-design`).

## Best Practices
- Jalankan skrip pengujian resmi proyek (`typecheck`, `lint`, `test`, `test:e2e`, `build`) di lingkungan terisolasi dan laporkan jumlah lulus/gagal serta output ringkas secara jujur.
- Jika ada kegagalan, sertakan nama test, pesan error eksak, dan file/baris terkait.

## Anti-Patterns
- Mengklaim pengujian lulus tanpa benar-benar mengeksekusinya, atau melewatkan suite yang gagal tanpa melaporkan.
- Mengubah kode test semata-mata agar hasil terlihat hijau.

## Performance Considerations
- Jalankan suite terfokus saat iterasi perbaikan cepat, lalu jalankan seluruh suite pengujian penuh untuk verifikasi akhir.

## Checklist
- [ ] Seluruh perintah uji aktual dijalankan dan exit code dicatat.
- [ ] Hasil lulus, gagal, dan skipped dilaporkan secara transparan tanpa fabrikasi.
- [ ] Tidak ada file sementara atau proses background uji yang tertinggal.

## Examples
- "/test-execution Jalankan seluruh unit test proyek dan tampilkan ringkasan hasilnya"
