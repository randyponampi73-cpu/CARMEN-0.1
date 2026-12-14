# Third-Party Notices

Proyek CARMEN mengadaptasi sebagian pola dan desain dari proyek sumber terbuka berikut:

## bolt.diy

- **Sumber**: https://github.com/stackblitz-labs/bolt.diy
- **Lisensi**: MIT License
- **Hak Cipta**: Copyright (c) StackBlitz
- **Bagian yang diadaptasi**:
  - Pola pencarian web DuckDuckGo HTML dan ekstraksi teks halaman web terbatas pada `server/agent/webTools.ts` (diadaptasi dari `app/lib/services/webTools.server.ts` agar berjalan melalui `safeOutboundFetch` ber-DNS pinning, pembatasan kuota, pencegahan eksfiltrasi rahasia, dan pembingkaian data tidak tepercaya milik CARMEN).
  - Pola pemilih template starter berbasis kata kunci dan katalog template lokal pada `server/templates/selectStarterTemplate.ts` & `server/templates/projectTemplates.ts` (diadaptasi dari `app/utils/selectStarterTemplate.ts` dan `app/utils/constants.ts`, tanpa unduhan GitHub runtime dan dengan fallback proyek kosong milik CARMEN).
  - Pola konfigurasi & registrasi tool MCP per proyek pada `server/mcp/` (diadaptasi dari `app/lib/services/mcpService.ts` dan `app/lib/runtime/projectMcp.ts`, ditulis ulang agar stdio berjalan eksklusif di sandbox terisolasi, HTTP/SSE lewat `safeOutboundFetch`, rahasia terenkripsi di vault, serta gerbang persetujuan eksplisit pengguna).
  - Pola alur UX tangkap pratinjau ke lampiran chat pada `server/runtime/preview.ts`, `src/lib/previewState.ts`, dan `src/components/workspace/PreviewPane.tsx` (terinspirasi dari `app/components/workbench/ScreenshotSelector.tsx`, diimplementasikan melalui bridge `carmen-preview-capture` ber-nonce tanpa izin tangkap layar OS dan tanpa CDN eksternal).
  - Pola adapter provider lokal (Ollama & LM Studio) dan pemantauan kesehatan model lokal pada `server/providers/localProviders.ts` (diadaptasi dari `app/lib/modules/llm/providers/ollama.ts`, `lmstudio.ts`, dan `app/lib/services/localModelHealthMonitor.ts`, dengan proteksi SSRF default-off berbasis `CARMEN_LOCAL_PROVIDER_ALLOWLIST`).

```text
MIT License

Copyright (c) StackBlitz

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Plus Jakarta Sans

- **Sumber**: https://github.com/tokotype/PlusJakartaSans (paket `@fontsource/plus-jakarta-sans`)
- **Lisensi**: SIL Open Font License 1.1 (`OFL-1.1`)
- **Hak Cipta**: Copyright (c) The Plus Jakarta Sans Project Authors (Tokotype Foundry)
- **Penggunaan**: Tipografi utama antarmuka pengguna CARMEN (subset `latin` & `latin-ext`, bobot 400, 500, 600, 700, `font-display: swap`), di-bundle lokal agar berfungsi penuh tanpa koneksi internet.

## JetBrains Mono

- **Sumber**: https://github.com/JetBrains/JetBrainsMono (paket `@fontsource/jetbrains-mono`)
- **Lisensi**: SIL Open Font License 1.1 (`OFL-1.1`)
- **Hak Cipta**: Copyright (c) JetBrains s.r.o.
- **Penggunaan**: Tipografi monospace pada editor kode, terminal, dan tampilan log CARMEN (subset `latin` & `latin-ext`, bobot 400, 500, 600, `font-display: swap`), di-bundle lokal agar berfungsi penuh tanpa koneksi internet.

