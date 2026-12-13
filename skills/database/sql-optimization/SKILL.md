---
name: sql-optimization
description: Mengoptimalkan query SQL lambat, menghilangkan pola N+1, menambahkan indeks tepat sasaran, dan memastikan parameterized query.
category: database
version: 1.0.0
tags: [sql, index, optimization, query, performance]
tools: [search_files, read_file, edit_file, validate_project, run_tests]
permissions: [READ, WRITE, DATABASE, EXECUTE]
triggers: [query lambat, optimasi sql, indeks, index, n+1, sql optimization]
dependencies: []
conflicts: []
execution_mode: sequential
verification: [validate_project, run_tests]
---

## Purpose
Mempercepat eksekusi query baca/tulis pada SQLite maupun PostgreSQL melalui penambahan indeks selektif, penggabungan query N+1, dan proyeksi kolom spesifik tanpa `SELECT *` berlebihan.

## When to use
Gunakan saat endpoint daftar/laporan lambat, ditemukan query di dalam loop, atau diperlukan indeks komposit pada skema SQL.

## Required context
- `schema.sql` beserta kode pemanggil SQL di server/aplikasi.

## Workflow
1. Cari seluruh pernyataan SQL di workspace dengan `search_files` dan baca konteks eksekusinya via `read_file`.
2. Identifikasi query di dalam iterasi (N+1), full-table scan pada kolom filter/order, serta penggabungan string tidak aman.
3. Perbarui query menggunakan JOIN/IN/agregasi terparameterisasi dan tambahkan indeks ke `schema.sql` memakai `edit_file`.
4. Validasi skema dan hasil uji menggunakan `validate_project` dan `run_tests`.

## Tool mapping
- `search_files`: Melacak semua pemanggilan `SELECT`, `INSERT`, `UPDATE`, `DELETE`.
- `read_file`: Mengaudit struktur tabel dan rencana query.
- `edit_file`: Menambahkan indeks ke `schema.sql` dan menyederhanakan query.
- `validate_project` / `run_tests`: Membuktikan query dan skema bekerja benar.

## Verification
- Semua query tetap terparameterisasi dan `validate_project` / `run_tests` lulus.

## Failure handling
- Jika indeks gagal dibuat karena kolom belum ada, periksa skema tabel dan sesuaikan nama kolom.

## Safety constraints
- Jangan pernah mengganti placeholder parameterisasi (`?` / `$1`) dengan interpolasi string literal saat merapikan query.

## When NOT to use
- Jangan gunakan untuk perubahan arsitektur UI/frontend atau styling (gunakan `/frontend-design`).
- Jangan gunakan untuk audit kerentanan non-SQL seperti XSS atau CORS (gunakan `/security-audit`).

## Best Practices
- Eliminasi query N+1 dengan `JOIN`, agregasi SQL, atau batch query `IN (...)`, dan gunakan indeks komposit sesuai urutan kolom `WHERE`/`ORDER BY`.
- Pertahankan 100% parameterized query (`?` / `$1`) dan pilih hanya kolom yang dibutuhkan alih-alih `SELECT *`.

## Anti-Patterns
- Menambah indeks pada setiap kolom secara membabi buta yang memperlambat `INSERT`/`UPDATE` dan membengkakkan ukuran database.
- Mengorbankan parameterized query demi optimasi atau interpolasi string dinamis.

## Performance Considerations
- Gunakan `EXPLAIN QUERY PLAN` / `EXPLAIN ANALYZE` untuk memverifikasi indeks benar-benar dipakai dan terapkan `LIMIT`/`OFFSET` atau keyset pagination pada tabel besar.

## Checklist
- [ ] Pola N+1 dan full table scan yang tidak perlu telah diidentifikasi dan diperbaiki.
- [ ] Seluruh query tetap terparameterisasi dan aman dari SQL injection.
- [ ] Hasil query fungsional tetap identik dan lulus seluruh test.

## Examples
- "/sql-optimization Hilangkan query N+1 pada endpoint riwayat pesanan dan tambahkan indeks komposit"
