# CARMEN — Design System Specification

**Version:** `2.0` (`2026-12-06`)  
**Source of Truth:** `src/index.css`, `src/lib/theme.ts`, `src/components/ui/*`

---

## 1. Design Philosophy

CARMEN mengadopsi estetika **Refined Technical Engineering Workspace**: kontras tinggi, garis batas presisi (`1px` hairline borders), hierarki permukaan jelas, angka tabular (`tabular-nums`), dukungan penuh **Light Mode**, **Dark Mode**, **5 Accent Color Presets**, dan `prefers-reduced-motion`.

---

## 2. Design Tokens (`src/index.css`)

### 2.1 Surface & Border Tokens

| Token | Light Mode | Dark Mode | Usage |
|---|---|---|---|
| `--bg` | `#F8F9FB` | `#0E0F11` | Application canvas background |
| `--surface` | `#FFFFFF` | `#14161B` | Primary cards, header, modals, prompt composer |
| `--surface-2` | `#F0F2F6` | `#1B1E26` | Secondary controls, subtle table headers, inputs |
| `--surface-elevated` | `#FFFFFF` | `#1E222B` | Floating popovers & elevated surfaces |
| `--surface-hover` | `#E8ECF3` | `#242834` | Interactive hover surface |
| `--border` | `#E2E6EE` | `#252934` | Default structural hairline dividers |
| `--border-strong` | `#B8C1D1` | `#3C4355` | Input borders, interactive card hover borders |

### 2.2 Typography & Text Tokens

- **UI Sans:** `'Plus Jakarta Sans', system-ui, -apple-system, BlinkMacSystemFont, sans-serif` (base `14px`, line-height `1.5`)
- **Code / Monospace:** `'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`
- `--text`: `#0F131A` (light) / `#EFF1F6` (dark)
- `--text-muted`: `#555E6F` (light) / `#939BAE` (dark)

### 2.3 Brand Accent & Dynamic Presets (`src/lib/theme.ts`)

Seluruh 5 preset aksen (`crimson`, `cobalt`, `emerald`, `amber`, `indigo`) secara otomatis memutakhirkan `--accent`, `--accent-text`, dan `--accent-hover`, sementara CSS `color-mix()` secara dinamis menurunkan:
- `--accent-soft`: `color-mix(in srgb, var(--accent) 10% [light] / 16% [dark], transparent)` — active pills, badges, subtle highlights
- `--accent-border`: `color-mix(in srgb, var(--accent) 28% [light] / 36% [dark], transparent)` — active tab borders

### 2.4 Semantic Status Tokens

| Status | Base | Text | Soft Background |
|---|---|---|---|
| Success | `--success` | `--success-text` | `--success-soft` |
| Warning | `--warning` | `--warning-text` | `--warning-soft` |
| Error | `--error` / `--error-fill` | `--error-text` | `--error-soft` |
| Info | `--info` | `--info-text` | `--info-soft` |

### 2.5 Radius & Elevation Scale

- Radius: `--radius-xs: 4px`, `--radius-sm: 6px`, `--radius-md: 8px`, `--radius-lg: 12px`, `--radius-xl: 16px`
- Elevation: `--shadow-xs`, `--shadow-sm`, `--shadow-md`, `--shadow-float`

---

## 3. Shared UI Primitives (`src/components/ui/`)

| Component | File | Variants / Props | Accessibility Built-In |
|---|---|---|---|
| `Button` | `src/components/ui/Button.tsx` | `variant`: `primary \| secondary \| outline \| ghost \| danger`; `size`: `xs \| sm \| md \| lg`; `loading`, `fullWidth` | Default `type="button"`, `disabled` during loading, mobile touch height `>=36px–44px`, `:focus-visible` ring |
| `Badge` | `src/components/ui/Badge.tsx` | `tone`: `neutral \| accent \| success \| warning \| error \| info`; `dot`, `size`: `xs \| sm` | High-contrast text/soft background pairs |
| `Card` | `src/components/ui/Card.tsx` | `elevated`, `interactive`, `padding`: `none \| sm \| md \| lg` | Semantic surface & hairline border |
| `Alert` | `src/components/ui/Alert.tsx` | `tone`: `info \| success \| warning \| error`; `title`, `action`, `onDismiss` | Automatic `role="alert"` (error) / `role="status"` (info/success/warning) |
| `EmptyState` | `src/components/ui/EmptyState.tsx` | `icon`, `title`, `description`, `action`, `compact` | Clear visual hierarchy for zero-data screens |
| `Skeleton` | `src/components/ui/Skeleton.tsx` | `className` | `aria-hidden="true"`, respects `prefers-reduced-motion` |
| `OfflineBanner` | `src/components/ui/OfflineBanner.tsx` | `locale` | Listens to `window` `online`/`offline` events; `role="status"` + `aria-live="polite"` |
| `ModalShell` & `ConfirmDialog` | `src/components/ConfirmDialog.tsx` | `open`, `busy`, `danger`, `ariaLabelledBy`, `maxWidthClass` | Scroll lock, focus trap (`Tab`/`Shift+Tab`), `Escape` close, focus restoration |

---

## 4. Responsive Breakpoints & Safe-Area Rules

- Breakpoints (`src/hooks/useMediaQuery.ts`):
  - Mobile: `< 640px` — bottom navigation bars (`MobileBottomNav`, `WorkspaceMobileNav`), `min-h-[44px]` touch targets, `16px` inputs to avoid iOS zoom, `.pb-safe`/`.pt-safe`/`.px-safe` env insets.
  - Tablet: `640px – 1023px` — top horizontal navigation, collapsible workspace chat drawer.
  - Desktop: `>= 1024px` — full split-pane resizable workspace (`ChatPanel` + tabbed right workspace).
- Zero horizontal overflow enforced globally via `overflow-x: clip` and verified by automated Chromium test (`document.documentElement.scrollWidth <= window.innerWidth` at `390px` and `1440px`).
