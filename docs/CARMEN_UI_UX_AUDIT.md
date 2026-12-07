# CARMEN — UI/UX Audit Report

**Audit Date:** `2026-12-06`  
**Scope:** `src/index.css`, `src/lib/theme.ts`, `src/App.tsx`, `src/components/*`, `src/components/workspace/*`, `src/components/settings/*`, `src/components/ui/*`

---

## 1. Summary of Baseline UI/UX Findings

| ID | Area | Severity | File(s) | Proven Issue (`[FAKTA]` / `[ANALISIS]`) | Remediation Applied |
|---|---|---|---|---|---|
| `UI-01` | Design System Primitives | High | `src/components/**` | `[FAKTA]` 995 pengulangan kelas Tailwind arbitrary (`rounded-[6px]`, `h-9 sm:h-8`, `border-[var(--border)]`) tanpa pustaka komponen dasar reusable, menimbulkan inkonsistensi padding, radius, dan state tombol/alert antar halaman. | Dibangun `src/components/ui/{Button,Badge,Card,Alert,EmptyState,OfflineBanner,Skeleton,index}.ts` dan token semantik baru di `src/index.css`. |
| `UI-02` | Visual Hierarchy & Elevation | Medium | `src/index.css`, `src/components/HomeView.tsx`, `src/components/AppHeader.tsx` | `[ANALISIS]` Permukaan halaman terasa datar (tanpa token `--shadow-xs/sm/md`, tanpa `--accent-soft` untuk active states, dan Dashboard belum memiliki ringkasan telemetri cepat). | Ditambahkan skala elevasi, `--accent-soft`/`--accent-border`, status tints (`--success/warning/error/info-soft`), `.carmen-hero-glow`, KPI Telemetry Strip di `HomeView`, dan pill active nav di `AppHeader`. |
| `UI-03` | Offline State Handling | Medium | `src/App.tsx` | `[FAKTA]` Aplikasi belum memantau event browser `offline`/`online`, sehingga pengguna yang kehilangan koneksi tidak mendapat umpan balik proaktif sebelum request gagal. | Ditambahkan komponen `OfflineBanner` (`role="status"`, `aria-live="polite"`) pada shell utama `App.tsx`, terverifikasi E2E Chromium (Scenario 7). |
| `UI-04` | Loading Fallback Experience | Low | `src/App.tsx:708-755` | `[FAKTA]` Route lazy (`Projects`, `Skills`, `Settings`) sebelumnya hanya menampilkan teks polos `"Memuat..."` tanpa kerangka tata letak (layout shift saat selesai memuat). | Diganti dengan `Skeleton` layout placeholders yang konsisten. |
| `UI-05` | Settings Monolith & Visual Scannability | Medium | `src/components/SettingsView.tsx` (`1,839` -> `316` baris) | `[FAKTA]` Empat tab pengaturan (Providers, Models, Appearance, Account) beserta modal tambah/rotasi key sebelumnya digabung dalam satu komponen 1,839 baris. | Diekstrak seluruh 5 modul `ProvidersTab`, `ProviderKeyModal`, `ModelsTab`, `AppearanceTab`, dan `AccountTab` ke `src/components/settings/` dengan `Card`, `Badge`, `Button`, `Alert`, dan inisialisasi state modal bebas `setState`-in-`useEffect`. |
| `UI-06` | Mobile Terminal, Workspace & Preview Ergonomics | Medium | `src/components/workspace/{TerminalPane,PreviewPane,WorkspaceHeader,WorkspaceMobileNav}.tsx`, `src/components/WorkspaceView.tsx` | `[ANALISIS]` Pengguna HP di Terminal belum memiliki panduan server-sandbox, dan monolit `WorkspaceView` (2,167 baris) + `PreviewPane` (1,528 baris) mencampur streaming SSE, header, toolbar, visual inspector, dan report browser verify. | Diekstrak `WorkspaceMobileNav`, `WorkspaceHeader`, `useWorkspaceChat`, `PreviewToolbar`, `BrowserVerifyPanel`, dan `VisualInspectorPanel`; ditambahkan banner panduan server-sandbox khusus mobile (`sm:hidden`) di `TerminalPane.tsx`. |

---

## 2. Responsive & Accessibility Audit Matrix

| Screen / Flow | Desktop `1440×900` | Mobile `390×844` | Keyboard & ARIA | Verification Status |
|---|---|---|---|---|
| Auth & Onboarding (`AuthView`) | Elevated centered card, clear tabs (`[role="tab"]`), inline errors (`role="alert"`) | Zero overflow, `16px` inputs preventing iOS Safari zoom | Full form labels & keyboard submit | `[FAKTA]` Verified in Chromium E2E Scenario 1 |
| Dashboard (`HomeView`) | Hero glow, 4-card KPI strip, elevated prompt composer (`⌘↵` / `Ctrl↵`), recent projects, velocity chart, templates | 2×2 KPI grid, stacked composer controls, zero overflow | `tablist`/`tab`, `aria-label`, `Ctrl+Enter` | `[FAKTA]` Verified in Chromium E2E Scenarios 1 & 7 |
| Projects (`ProjectsView`) | Search + filter bar, ZIP/GitHub import, inline rename, modals | Zero overflow, accessible touch buttons | Focus-trapped `ModalShell`, Escape close | `[FAKTA]` Verified in Chromium E2E Scenario 7 |
| Skills (`SkillsView`) | Category filters, built-in/custom skill cards, validator | Zero overflow, scrollable filter rail | Accessible tabs & modals | `[FAKTA]` Verified in Chromium E2E Scenario 7 |
| Settings (`SettingsView` + 5 `settings/*` modules) | Providers, Add/Rotate Modal, Models table, Appearance cards, Account danger zone | Zero overflow across all 4 tabs; horizontal table scroll contained inside card | `role="tab"`, `aria-pressed`, `role="alert"` | `[FAKTA]` Verified in Chromium E2E Scenarios 2, 3, 4 & 7 |
| Workspace (`WorkspaceView` + modular panes) | Resizable Chat + Preview (`PreviewToolbar`, `BrowserVerifyPanel`, `VisualInspectorPanel`) + Code/Terminal/DB/Activity + Monaco | Dedicated `WorkspaceMobileNav` 5-tab bar + Code/Terminal subtabs + mobile server-sandbox info strip, zero overflow | Escape closes menus/modals, `beforeunload` unsaved draft guard | `[FAKTA]` Verified in Chromium E2E Scenarios 5 & 6 |
| Offline State (`OfflineBanner`) | Sticky warning strip under `AppHeader` | Compact wrapping warning strip | `role="status"`, `aria-live="polite"` | `[FAKTA]` Verified in Chromium E2E Scenario 7 |

---

## 3. Known Remaining UI/UX Improvement Opportunities

- `[ANALISIS]` **Further Editor & Skills View Decomposition (Optional)**: `src/components/SkillsView.tsx` (`1,398` baris) dan `src/components/workspace/CodePane.tsx` (`1,373` baris) masih dapat dimodularisasi bila diperlukan pada iterasi mendatang.
- `[ANALISIS]` **Touch-Device Physical Testing**: Pengujian responsif saat ini diverifikasi di real Headless Chromium pada viewport `1440×900` dan `390×844`; pengujian langsung pada perangkat fisik iOS Safari / Android Chrome (virtual keyboard resize, notch safe-area nyata) berstatus `[BELUM DIVERIFIKASI]`.
