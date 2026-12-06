# Design System: Keyleaf — Living AI Lecture Notebook

> **Runtime Single Source of Truth:** `web-canvas/src/styles/tokens.css` is the authoritative runtime token source (with `web-canvas/src/styles/editor.css` governing canvas prose and block choreography). This document and `docs/design/style-guide.json` mirror those exact values for designers, engineers, and AI agents. Whenever you add or update runtime tokens, sync `web-canvas/src/styles/tokens.css`, `docs/design/style-guide.json`, and this guide in the same PR.

---

## 1. Visual Theme & Atmosphere

Keyleaf embodies a calm, disciplined academic studio built for hands-free lecture capture and post-session study across bilingual (Vietnamese + English) Computer Science, Mathematics, and general university courses. Rather than decorating the interface with gradients, neon glows, or noisy chrome, it treats the central lecture sheet as an uninterrupted 120Hz living page framed by quiet architectural rails in cool slate neutrals.

Every surface follows a strict flat hierarchy: crisp `1px` hairline borders, tactile `44px` minimum hit targets, plain sentence-case user labels free of internal engineering jargon (enforced by `contracts/lexicon/ux-rules.json`), and verified WCAG AA contrast in both light paper and deep dark themes. Motion is strictly functional — live voice wave bars, subtle refinement indicators, and GPU-composited (`transform`/`opacity`) block diff transitions — and honors `@media (prefers-reduced-motion: reduce)`.

---

## 2. Color Palette & Roles (Synced to `web-canvas/src/styles/tokens.css`)

### Surfaces & Chrome

| Token | Light | Dark | Role |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#ffffff` | `#0b0d12` | Primary lecture canvas and root shell |
| `--bg-sidebar` | `#f8fafc` | `#10141c` | Top course strip, right studio rail, math cards |
| `--bg-elevated` | `#ffffff` | `#161920` | Cards, popovers, dialogs, code & table frames |
| `--bg-subtle` | `#f1f5f9` | `#1d222d` | Hover states, search input fill, inline code, neutral callouts |
| `--border-hairline` | `#e2e8f0` | `#232a38` | Structural `1px` dividers and card outlines |
| `--border-strong` | `#858f9f` | `#646e82` | High-visibility control and secondary button borders |
| `--scrim` | `rgba(15, 23, 42, 0.36)` | `rgba(0, 0, 0, 0.65)` | Modal and off-canvas drawer backdrop |

### Typography & Ink Hierarchy

| Token | Light | Dark | Role |
| :--- | :--- | :--- | :--- |
| `--text-primary` | `#0f172a` | `#f1f5f9` | Primary lecture prose, headings, active labels |
| `--text-secondary` | `#475569` | `#94a3b8` | Margin timestamps, metadata, secondary labels, icons |
| `--text-muted` | `#64748b` | `#848d9e` | Input placeholders and subtle strikethrough indicators |

### Accent & Functional States

| Token | Light | Dark | Role |
| :--- | :--- | :--- | :--- |
| `--accent` / `--accent-hover` | `#2563eb` / `#1d4ed8` | `#2563eb` / `#3b82f6` | Primary CTA fill (`Start Lecture`, `Resume`), progress bar |
| `--accent-text` / `--on-accent` | `#2563eb` / `#ffffff` | `#60a5fa` / `#ffffff` | Active tab ink, links, focus-visible ring, ink on accent fill |
| `--accent-soft` | `#eff6ff` | `#172554` | Active tab background, active playback/search block wash |
| `--record-dot` | `#dc2626` | `#f87171` | Live microphone recording status dot |
| `--danger` / `--danger-text` | `#dc2626` / `#b91c1c` | `#dc2626` / `#fca5a5` | Destructive buttons and delete actions |
| `--warning-bg` / `--warning-border` / `--warning-text` | `#fef3c7` / `#d97706` / `#92400e` | `#2a2110` / `#f59e0b` / `#fde68a` | Warning callouts, silenced mic alerts, permission banners |
| `--success` / `--success-text` | `#10b981` / `#047857` | `#10b981` / `#34d399` | Saved/ready indicator dot and verified connection text |

### Callouts, Semantic Highlights & Data Visualization

- **Callouts:**
  - Definition: `--callout-def-bg` `#f8fafc` (dark `#121a29`) / `--callout-def-border` `#2563eb` (dark `#60a5fa`)
  - Exam Tip: `--callout-tip-bg` `#f0fdf4` (dark `#0f221b`) / `--callout-tip-border` `#059669` (dark `#34d399`)
  - Note: `--callout-note-bg` `#f1f5f9` (dark `#1d222d`) / `--callout-note-border` `#475569` (dark `#94a3b8`)
- **Search & Inline Highlights:**
  - Search match wash: `--highlight-bg` `#dbeafe` (dark `#1e3a8a`)
  - Semantic swatches: Amber (`#fef3c7`/`#d97706`; dark `rgba(245, 158, 11, 0.22)`/`#fbbf24`), Blue (`#dbeafe`/`#2563eb`; dark `rgba(59, 130, 246, 0.24)`/`#60a5fa`), Green (`#dcfce7`/`#059669`; dark `rgba(16, 185, 129, 0.22)`/`#34d399`), Rose (`#ffe4e6`/`#e11d48`; dark `rgba(244, 63, 94, 0.24)`/`#fb7185`), Purple (`#f3e8ff`/`#7c3aed`; dark `rgba(168, 85, 247, 0.24)`/`#c084fc`).
- **Chart Series (`--chart-1` .. `--chart-6`):**
  - Light: `#2563eb`, `#0d9488`, `#d97706`, `#7c3aed`, `#db2777`, `#0284c7`
  - Dark: `#60a5fa`, `#2dd4bf`, `#fbbf24`, `#a78bfa`, `#f472b6`, `#38bdf8`

---

## 3. Typography Rules (Synced to `web-canvas/src/styles/editor.css`)

- **Primary Sans (`--font-sans`):** `"IBM Plex Sans", "Inter", system-ui, -apple-system, sans-serif` (weights `400`, `500`, `600`, full Vietnamese + Latin-Ext support).
  - **Lecture Title (`H1`):** `29px` (`1.8125rem`), SemiBold `600`, `-0.02em` tracking, `1.25` line-height, `text-wrap: balance`.
  - **Section Heading (`H2`):** `22px` (`1.375rem`), SemiBold `600`, `-0.015em` tracking, `1.3` line-height, `26px` top margin with hairline section separator.
  - **Subsection (`H3`):** `18px` (`1.125rem`), SemiBold `600`, `-0.01em` tracking, `1.35` line-height.
  - **Lecture Prose (`body`):** `16px` (`1rem`) on **both mobile and desktop**, Regular `400`, `1.66` line-height on compact viewports and `1.7` on tablet/desktop (`p` `1.65`, `text-wrap: pretty`).
  - **Mobile Input Guardrail:** On compact/coarse viewports (`<= 959px` or `pointer: coarse`), all `<input>` and `<textarea>` elements MUST stay `>= 16px` (`1rem`) to prevent iOS Safari/`WKWebView` focus auto-zoom without blocking pinch-zoom (verified by `web-canvas/e2e/webkit-guardrails.spec.ts`).
- **Technical Monospace (`--font-mono`):** `"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace` with `font-variant-numeric: tabular-nums` for `[mm:ss]` clickable margin timestamps (`12px`), recording elapsed timers, note counters, inline code (`0.875em`), and syntax-highlighted code blocks (`14px` / `0.875rem`, `1.55` line-height).
- **Mathematical Typesetting:** Inline and display formulas render seamlessly inside lecture blocks and Q&A citations.

---

## 4. Layout & Surface Architecture

### Desktop Studio (`>= 1280px`)
- **Top Navigation Strip (`web-canvas/src/workspace-views/TopCourseStrip.tsx`):** Full-width horizontal bar (`min-h-[52px]`, `--bg-sidebar`, bottom `--border-hairline`) housing `KeyleafLogo`, course tabs (`44px` minimum target with course color dot + active course popover), lecture switcher chevron, `+` new course button, debounced notes search input (`#sidebar-search` with floating popover results), Dark/Light toggle, and Settings button.
- **Studio Workspace Columns (below `TopCourseStrip`):**
  - **Primary Lecture Column:** `web-canvas/src/workspace-views/LectureHeader.tsx` (`min-h-[54px]`, `--bg-canvas`, course breadcrumb + lecture title + capture/mode/export actions) above the full-bleed scrolling lecture canvas (`.vn-canvas-scroll` with `overflow-anchor: auto`, `.vn-editor-prose` centered at `max-width: 820px` for `>= 1280px` and `max-width: 880px` for `>= 1536px`, padding `36px 40px 96px`).
  - **Right Inspector Rail (`web-canvas/src/workspace-views/DesktopStudioRail.tsx`):** Fixed `372px`-wide rail (`--bg-sidebar`, left `--border-hairline`, `14px` padding) containing:
    1. **Voice Monitor & Session Switcher Card (`rounded-[10px]`):** `FluidSoundVisualizer`, live status/timer, animated wave bars, lecture switcher button, Note style selector, and post-session `Polish Notes` / `Rebuild from Audio` actions.
    2. **Studio View Switcher:** `SegmentedControl` toggling **`Split` / `Outline` / `Ask`** alongside active note count.
    3. **Sections / Outline Card & Study Assistant Card (`rounded-[10px]`):** Displayed stacked in `Split` mode or full-height individually in `Outline` / `Ask` modes.

### Tablet (`960px–1279px`) & Compact Mobile (`< 960px`)
- **Wide Tablet (`960px–1279px`):** Single-column lecture canvas (`max-width: 800px`, padding `32px 36px 96px`) with desktop `LectureHeader` (`min-h-[54px]`) and an `Ask` drawer trigger when `DesktopStudioRail` is hidden.
- **Compact Mobile (`< 960px`):** Full-viewport shell sized to `var(--vn-viewport-height, 100dvh)` (synced to `window.visualViewport.height` via `web-canvas/src/shared/useVisualViewportHeight.ts`), compact `54px` `LectureHeader` with drawer trigger + 2px bottom scroll progress bar, single-column `72ch` canvas (`padding: 16px 20px 128px`), and an off-canvas course drawer.
- **Single Inset Seam:** Android `MainActivity` consumes system bar + IME insets natively; Web/iOS relies on CSS `env(safe-area-inset-*)` + `--vn-viewport-height`.

---

## 5. Component & Accessibility Guardrails

- **Layering (`z-index` tokens):** `--z-canvas: 0`, `--z-sticky: 10`, `--z-chrome: 20`, `--z-drawer: 30`, `--z-popover: 40`, `--z-modal: 50`.
- **Touch & Interaction:** Every interactive button, chip, tab, and slider maintains at least `44x44px` hit target (`touch-action: manipulation`), `2px solid var(--accent-text)` `:focus-visible` outline (`2px` offset), and custom primitives from `web-canvas/src/ui-primitives/` (never native `<select>`, `<input type="checkbox">`, `<input type="range">`, or `window.alert/confirm/prompt`).
- **Margin Timestamp Chip (`.vn-ts-chip`):** Always-visible `44x44px` right-margin `[mm:ss]` monospace button on every block for one-tap audio jump with zero hover-only dependency.
- **Copy Hygiene:** Plain, calm user-facing language with zero emojis and zero banned engineering terms (verified mechanically against `contracts/lexicon/ux-rules.json`).
