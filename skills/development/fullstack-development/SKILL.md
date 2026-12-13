---
name: fullstack-development
description: Mengorkestrasi pengembangan end-to-end antara frontend UI, backend API, skema PostgreSQL 16+, dan validasi runtime dalam CARMEN.
category: development
version: 1.0.0
tags: [fullstack, postgresql, schema, api, ui, end-to-end]
tools: [list_files, read_file, write_file, edit_file, inspect_dependencies, validate_project, build_project, run_tests, read_logs]
permissions: [READ, WRITE, EXECUTE, DATABASE]
triggers: [fullstack, full-stack, aplikasi lengkap, crud, schema dan ui]
dependencies: []
conflicts: []
execution_mode: sequential
verification: [validate_project, build_project]
---

## Purpose
Memastikan integrasi sinkron antar-lapisan — tabel database (`schema.sql`), kontrak API (`./api/<tabel>` atau backend kustom), dan antarmuka pengguna — sehingga aplikasi langsung berfungsi di pratinjau CARMEN.

## When to use
Gunakan untuk membangun atau memperluas aplikasi bisnis penuh (POS, inventaris, CRM, reservasi, LMS, SaaS) yang memadukan UI interaktif dengan persistensi data.

## Required context
- Daftar file workspace (`list_files`), `schema.sql`, `package.json`, dan `index.html`.

## Workflow
1. Inspeksi struktur proyek dan dependensi dengan `list_files` dan `inspect_dependencies`.
2. Rancang dan tulis skema relasional beserta indeks pada `schema.sql` (menggunakan `write_file`) agar backend PostgreSQL 16+ tenant schema CARMEN otomatis menyinkronkannya.
3. Implementasikan backend API (jika memakai server kustom) dan antarmuka lengkap yang memanggil `./api/<nama_tabel>` dengan state loading, error, dan konfirmasi mutasi.
4. Uji skrip bisnis inti jika kompleks, lalu jalankan `validate_project`, `build_project`, dan `read_logs` untuk verifikasi menyeluruh.

## Tool mapping
- `inspect_dependencies`: Memastikan library yang direferensikan tersedia di `package.json`.
- `write_file` / `edit_file`: Menyelaraskan `schema.sql`, logika backend, dan komponen UI.
- `validate_project`: Memverifikasi sinkronisasi PostgreSQL 16+, `index.html`, dan kebersihan secret.
- `build_project` / `run_tests`: Memverifikasi kompilasi dan uji logika.
- `read_logs`: Memastikan preview backend bebas error runtime.

## Verification
- Nama tabel dan kolom di frontend/API identik 100% dengan `schema.sql`.
- `validate_project` lulus dan tidak ada error baru di `read_logs`.

## Failure handling
- Bila sinkronisasi skema atau fetch API gagal, periksa kesesuaian nama kolom PostgreSQL serta status log melalui `read_logs` dan perbaiki secara terkoordinasi.

## Safety constraints
- Gunakan `schema.sql` tanpa perintah lintas-schema/sistem berbahaya dan lindungi setiap input yang dirender ke DOM.

## When NOT to use
- Jangan gunakan untuk tugas audit pasif tanpa implementasi kode (gunakan `/architecture-review` atau `/code-review`).
- Jangan gunakan jika perubahan murni satu lapis sederhana (gunakan `/frontend-design` atau `/backend-development` agar lebih fokus).

## Best Practices
- Rancang kontrak data bersama dari database (`schema.sql`) -> backend API + validasi -> client API wrapper -> UI interaktif secara sinkron.
- Verifikasi alur penuh secara end-to-end: tulis data, muat ulang halaman, tangani error, dan uji kasus batas.

## Anti-Patterns
- Menyelesaikan tampilan frontend dengan data hardcoded sambil membiarkan endpoint backend atau persistensi database belum tersambung.
- Membiarkan perbedaan nama field/tipe antara respons API server dan tipe TypeScript frontend.

## Performance Considerations
- Hindari over-fetching payload besar, optimalkan query database pada endpoint daftar, dan debouncing/cancellation pada aksi pencarian atau streaming di frontend.

## Checklist
- [ ] Skema database, endpoint API, tipe TypeScript, dan komponen UI tersambung penuh end-to-end.
- [ ] Validasi input, autentikasi/otorisasi, dan penanganan error berjalan di kedua sisi.
- [ ] Typecheck, test, dan production build lulus.

## Examples
- "/fullstack-development Bangun aplikasi kasir & stok gudang dengan schema.sql tabel products dan transactions"
