---
name: data-integrity-audit
description: Mengaudit konsistensi relasi data, constraint NOT NULL/UNIQUE/FOREIGN KEY, isolasi tenant, serta transaksi atomik database.
category: database
version: 1.0.0
tags: [integrity, constraints, foreign-key, transaction, audit, database]
tools: [list_files, search_files, read_file, validate_project, run_tests]
permissions: [READ, DATABASE, EXECUTE]
triggers: [integritas data, data integrity, foreign key, orphan, constraint, transaksi]
dependencies: []
conflicts: []
execution_mode: parallel-safe
verification: [validate_project]
---

## Purpose
Menemukan celah integritas data seperti operasi tulis multi-tabel tanpa transaksi atomik, ketiadaan foreign key, potensi orphan records, atau bocornya isolasi tenant di query database.

## When to use
Gunakan saat melakukan peninjauan keamanan/keandalan lapisan database atau menyelidiki data tidak konsisten antar tabel.

## Required context
- Skema database (`schema.sql`) dan seluruh modul repositori/akses database.

## Workflow
1. Baca skema tabel dan seluruh constraint menggunakan `read_file`.
2. Cari semua blok mutasi multi-langkah dengan `search_files` untuk memeriksa penggunaan transaksi (`BEGIN`/`COMMIT` atau `asyncDb.transaction`).
3. Verifikasi setiap query tenant memfilter `user_id` / `project_id` dengan benar.
4. Jalankan `validate_project` dan `run_tests` (jika ada) lalu laporkan temuan integritas beserta saran perbaikan skema.

## Tool mapping
- `read_file`: Memeriksa constraint dan relasi skema.
- `search_files`: Menemukan operasi `INSERT`/`UPDATE`/`DELETE` tanpa transaksi atau filter kepemilikan.
- `validate_project`: Memvalidasi skema terhadap PostgreSQL 16+ tenant schema.

## Verification
- Laporan memuat temuan berbasis file:baris dan rekomendasi transaksi atau constraint yang terukur.

## Failure handling
- Jika pengujian database eksternal tidak tersedia di lingkungan, tandai integrasi live tersebut sebagai NOT VERIFIED.

## Safety constraints
- Audit dilakukan secara read-only; jangan mengubah atau menghapus data pengguna.

## When NOT to use
- Jangan gunakan untuk merancang tabel baru dari awal (gunakan `/database-design`).
- Jangan gunakan untuk optimasi kecepatan query tanpa indikasi anomali integritas data (gunakan `/sql-optimization`).

## Best Practices
- Periksa konsistensi foreign key, constraint `NOT NULL`/`UNIQUE`/`CHECK`, transaksi atomik pada operasi multi-tabel, serta potensi orphan record.
- Verifikasi penanganan konkurensi (race condition / lost update) pada counter, saldo, kuota, dan status transisi.

## Anti-Patterns
- Menjalankan query perbaikan data destruktif (`DELETE`/`UPDATE` massal) tanpa transaksi atau tanpa verifikasi kondisi `WHERE` yang presisi.
- Mengandalkan validasi sisi klien saja untuk menjaga integritas relasional.

## Performance Considerations
- Pastikan indeks tersedia pada kolom foreign key dan kolom join yang dipakai saat audit agar pemeriksaan integritas tidak memicu full table scan berat.

## Checklist
- [ ] Relasi foreign key, constraint unik, dan aturan bisnis diverifikasi di level skema & query.
- [ ] Operasi multi-langkah kritis dibungkus transaksi atomik.
- [ ] Tidak ada celah race condition atau orphan record pada alur utama.

## Examples
- "/data-integrity-audit Periksa transaksi transfer saldo dan foreign key di seluruh endpoint API"
