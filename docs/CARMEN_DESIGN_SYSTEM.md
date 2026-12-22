# CARMEN — Design System Specification

**Version:** `3.0`  
**Source of Truth:** `src/index.css`, `src/lib/theme.ts`, `src/lib/theme.test.ts`, `src/components/ui/*`

---

## 1. Design Philosophy

CARMEN mengadopsi estetika **Architectural Dark Glass, Metallic Silver Glass & Deep Maroon**: permukaan kaca transparan berlapis dengan blur terkendali (`8px`–`12px`), tekstur *grain* SVG halus di lapisan background (`.carmen-grain`), hierarki Bento Grid pada dashboard utama, angka tabular (`tabular-nums`), dukungan penuh **Dark Mode** (default), **Light Mode**, **5 Accent Color Presets**, `@supports not (backdrop-filter)` fallback, `forced-colors` safety, dan `prefers-reduced-motion`. Seluruh pasangan warna teks dan aksen diverifikasi memenuhi standar **WCAG 2.2 AA** (`>= 4.5:1`) lewat [`src/lib/theme.test.ts`](../src/lib/theme.test.ts).

---

## 2. Design Tokens (`src/index.css`)

### 2.1 Surface, Glass & Border Tokens

| Token | Light Mode (`:root`) | Dark Mode (`.dark`) | Usage |
|---|---|---|---|
| `--bg` | `#F4F5F8` | `#0A0B0F` | Application canvas background |
| `--surface` | `rgba(255, 255, 255, 0.86)` | `rgba(19, 21, 28, 0.78)` | Primary glass cards, workspace panels, modals (`.carmen-glass`) |
| `--surface-2` | `rgba(224, 230, 240, 0.62)` | `rgba(196, 206, 222, 0.09)` | Secondary interactive surfaces & subtle dividers |
| `--surface-elevated` | `rgba(255, 255, 255, 0.94)` | `rgba(24, 27, 36, 0.88)` | Sticky navigation, workspace bars, toolbars (`.carmen-glass-bar`) |
| `--surface-hover` | `rgba(212, 220, 234, 0.72)` | `rgba(206, 216, 234, 0.14)` | Interactive hover state over glass |
| `--glass-silver` | `rgba(218, 225, 238, 0.56)` | `rgba(208, 218, 234, 0.10)` | Metallic silver secondary cards, pills & controls (`.carmen-glass-silver`) |
| `--glass-highlight` | `rgba(255, 255, 255, 0.78)` | `rgba(235, 242, 255, 0.10)` | Specular top hairline inset reflection |
| `--glass-blur` / `--glass-blur-sm` | `12px` / `8px` | `12px` / `8px` | Performance-bounded backdrop blur radii |
| `--border` | `rgba(15, 23, 42, 0.11)` | `rgba(216, 224, 238, 0.12)` | Default structural hairline dividers |
| `--border-strong` | `rgba(15, 23, 42, 0.22)` | `rgba(216, 226, 240, 0.22)` | Input borders, silver glass controls, elevated cards |

### 2.2 Brand Maroon Tokens & Dynamic Accent Presets (`src/lib/theme.ts`)

| Token | Light Mode (`:root`) | Dark Mode (`.dark`) | Usage |
|---|---|---|---|
| `--color-maroon` | `#7F1A30` | `#8F1D36` | Primary architectural maroon brand color |
| `--color-maroon-dim` | `#681326` | `#73162B` | Dimmed maroon for hover/secondary emphasis |
| `--color-maroon-glow` | `rgba(127, 26, 48, 0.14)` | `rgba(143, 29, 54, 0.24)` | Ambient radial glow on hero headers & telemetry accents |

Seluruh 5 preset aksen (`crimson`, `cobalt`, `emerald`, `amber`, `indigo`) secara otomatis memutakhirkan `--accent`, `--accent-text`, dan `--accent-hover`, sementara `color-mix(in oklab, ...)` menurunkan `--accent-soft` dan `--accent-border`.

### 2.3 Surface & Texture Utilities

- `.carmen-glass` — Primary frosted glass container (`backdrop-filter: blur(var(--glass-blur)) saturate(125%)`).
- `.carmen-glass-bar` — Elevated sticky headers, tab bars, and toolbars.
- `.carmen-glass-silver` — Secondary metallic silver glass pills, controls, and template cards.
- `.carmen-grain` — Lightweight inline SVG `feTurbulence` noise overlay pinned strictly behind content (`z-index: -1` inside `isolation: isolate`), automatically disabled under `@media (forced-colors: active)`.
- `.carmen-bento-grid` — Asymmetric CSS Grid (`grid-template-areas`) for `HomeView` dashboard where `prompt` spans all 12 columns on desktop & tablet (`>= 768px`) without stat tiles, stacking cleanly to a single column on mobile (`< 768px`).
- **Portaled Overlays & Responsive Tables** — `CustomSelect` popovers render via React portal to `document.body` (`position: fixed`, viewport-clamped, auto-flip top/bottom) so `.carmen-glass*` stacking contexts and `overflow` containers never clip menus; dense data tables (`ModelsTab`, Home Activity Log) provide dedicated `sm:hidden` mobile card layouts.

### 2.4 Typography & Text Tokens

- **UI Sans:** Self-hosted `'Plus Jakarta Sans'` (`@fontsource/plus-jakarta-sans`, base `14px`, line-height `1.5`)
- **Code / Monospace:** Self-hosted `'JetBrains Mono'` (`@fontsource/jetbrains-mono`)
- `--text`: `#10131A` (light) / `#F2F4F8` (dark)
- `--text-muted`: `#4A5366` (light) / `#A4AEBF` (dark)

### 2.5 Semantic Status, Radius & Elevation Scale

- Semantic groups: `--success*`, `--warning*`, `--error*`, `--info*`
- Radius: `--radius-xs: 4px`, `--radius-sm: 6px`, `--radius-md: 8px`, `--radius-lg: 12px`, `--radius-xl: 16px`
- Elevation: `--shadow-xs`, `--shadow-sm`, `--shadow-md`, `--shadow-float` (with specular top inset highlight)

---

## 3. Shared UI Primitives (`src/components/ui/`)

| Component | File | Variants / Props | Accessibility Built-In |
|---|---|---|---|
| `Button` | `src/components/ui/Button.tsx` | `variant`: `primary \| secondary \| outline \| ghost \| danger`; `size`: `xs \| sm \| md \| lg`; `loading`, `fullWidth` | Default `type="button"`, `disabled` during loading, mobile touch height `>=36px–44px`, `:focus-visible` ring |
| `Badge` | `src/components/ui/Badge.tsx` | `tone`: `neutral \| accent \| success \| warning \| error \| info`; `dot`, `size`: `xs \| sm` | High-contrast text/soft background pairs |
| `Card` | `src/components/ui/Card.tsx` | `elevated`, `interactive`, `padding`: `none \| sm \| md \| lg` | Built on `.carmen-glass` with hairline border |
| `Alert` | `src/components/ui/Alert.tsx` | `tone`: `info \| success \| warning \| error`; `title`, `action`, `onDismiss` | Automatic `role="alert"` (error) / `role="status"` (info/success/warning) |
| `EmptyState` | `src/components/ui/EmptyState.tsx` | `icon`, `title`, `description`, `action`, `compact` | Clear visual hierarchy for zero-data screens |
| `Skeleton` | `src/components/ui/Skeleton.tsx` | `className` | `aria-hidden="true"`, respects `prefers-reduced-motion` |
| `OfflineBanner` | `src/components/ui/OfflineBanner.tsx` | `locale` | Listens to `window` `online`/`offline` events; `role="status"` + `aria-live="polite"` |
| `ModalShell` & `ConfirmDialog` | `src/components/ConfirmDialog.tsx` | `open`, `busy`, `danger`, `ariaLabelledBy`, `maxWidthClass` | Scroll lock, nested stack handling, focus trap, `Escape` close, focus restoration |

---

## 4. Responsive Breakpoints & Safe-Area Rules

- Breakpoints (`src/hooks/useMediaQuery.ts`):
  - Mobile (`< 640px`): single-column Bento stack, bottom navigation bars (`MobileBottomNav`, `WorkspaceMobileNav`), `min-h-[44px]` touch targets, `16px` inputs to avoid iOS zoom, `.pb-safe`/`.pt-safe`/`.px-safe` env insets.
  - Tablet (`640px – 1023px`): top horizontal navigation, 12-column responsive Bento layout, collapsible workspace chat drawer.
  - Desktop (`>= 1024px`): asymmetric 12-column Bento dashboard and full split-pane resizable workspace (`ChatPanel` + tabbed right workspace).
- Zero horizontal overflow enforced globally via `overflow-x: clip`.
