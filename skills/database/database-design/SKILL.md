---
name: database-design
description: Merancang skema relasional (schema.sql), tipe data, foreign key, constraint, dan indeks yang kompatibel untuk SQLite dan PostgreSQL.
category: database
version: 1.0.0
tags: [database, schema, sqlite, postgres, sql, modeling]
tools: [list_files, read_file, write_file, edit_file, validate_project, run_command]
permissions: [READ, WRITE, DATABASE]
triggers: [database, schema, schema.sql, desain tabel, relasi, rdbms, sqlite, postgres]
dependencies: []
conflicts: []
execution_mode: sequential
verification: [validate_project]
---

## Purpose
Menghasilkan skema database (`schema.sql`) yang ternormalisasi, bebas tipe inkonsisten, memiliki primary key, foreign key, constraint unik, serta indeks untuk pola query utama aplikasi.

## When to use
Gunakan ketika memulai proyek berfitur data persisten, menambah tabel baru, atau menata ulang relasi antar-entitas database.

## Required context
- File `schema.sql` jika sudah ada, serta daftar fitur CRUD dan laporan yang dibutuhkan aplikasi.

## Workflow
1. Periksa `schema.sql` dan file backend/frontend yang memanggil `./api/<tabel>` lewat `read_file` dan `search_files`.
2. Definisikan tabel dengan `CREATE TABLE IF NOT EXISTS`, tipe kolom standar, `PRIMARY KEY`, `FOREIGN KEY ... ON DELETE CASCADE/RESTRICT`, `NOT NULL`, serta `CHECK` seperlunya.
3. Tambahkan `CREATE INDEX IF NOT EXISTS` pada kolom filter, join, dan pengurutan utama.
4. Tulis pembaruan `schema.sql` via `write_file` atau `edit_file`, lalu jalankan `validate_project` agar CARMEN menyinkronkan database sandbox SQLite.

## Tool mapping
- `read_file`: Mengaudit struktur tabel yang sudah ada.
- `write_file` / `edit_file`: Memperbarui `schema.sql`.
- `validate_project`: Otomatis menyinkronkan dan memvalidasi `schema.sql` pada SQLite proyek.

## Verification
- `validate_project` menyatakan `schema.sql sinkron dengan SQLite` tanpa error sintaks atau directive terlarang.

## Failure handling
- Jika sinkronisasi SQLite gagal, baca pesan error SQL dan perbaiki urutan tabel (induk sebelum anak) atau tipe kolom.

## Safety constraints
- Dilarang menyertakan perintah `ATTACH`, `DETACH`, `PRAGMA`, atau `load_extension` di dalam `schema.sql`.

## When NOT to use
- Jangan gunakan untuk mengaudit data rusak pada tabel yang sudah berjalan (gunakan `/data-integrity-audit`).
- Jangan gunakan untuk tuning query lambat pada skema eksisting tanpa perubahan struktur tabel (gunakan `/sql-optimization`).

## Best Practices
- Definisikan primary key yang jelas, foreign key dengan kebijakan `ON DELETE`/`ON UPDATE` yang tepat, constraint `NOT NULL`/`UNIQUE`/`CHECK`, dan timestamp konsisten.
- Jaga kompatibilitas tipe data dan sintaks DDL untuk SQLite dan PostgreSQL bila proyek mendukung keduanya.

## Anti-Patterns
- Menyimpan relasi penting sebagai string dipisahkan koma tanpa normalisasi atau tanpa foreign key.
- Mengubah tipe kolom secara destruktif tanpa rencana migrasi data.

## Performance Considerations
- Rancang indeks sejak awal untuk pola query utama (filter tenant/user, sorting waktu, join foreign key) tanpa membuat indeks berlebihan yang memperlambat operasi tulis.

## Checklist
- [ ] Setiap tabel memiliki primary key, tipe data konsisten, dan constraint integritas.
- [ ] Indeks mencakup kolom filter, foreign key, dan pengurutan utama.
- [ ] `schema.sql` valid dan kompatibel dengan lapisan database proyek.

## Examples
- "/database-design Rancang schema.sql untuk sistem peminjaman buku dengan tabel members, books, dan loans"
