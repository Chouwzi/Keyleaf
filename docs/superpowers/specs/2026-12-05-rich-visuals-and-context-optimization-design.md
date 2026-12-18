# Rich Visual Notes (Tables, Charts, AI SVG, Inline Highlights) & Token/Request Optimization Design

**Date:** 2026-12-05  
**Scope:** Two tightly-coupled improvements to VoiceNote (`web-canvas`):
1. **Zero-Wire-Break Rich Note Content:** Inline highlights (with semantic colors), strikethrough, underline, bold, italic, responsive GFM Markdown tables (with inline math/highlights), deterministic SVG data charts (`chart` JSON), and safe AI-drawn SVG diagrams (`svg`) across `LivingEditor` and `LectureAssistantPanel`.
2. **Real-Time Pipeline Token & Request Optimization:** Cutting Pass 1 input tokens by ~60–70% and live request volume by ~2–3× without losing self-healing accuracy, bilingual Vietnamese/English fidelity, or Android wire compatibility.

---

## 1. Intent & Why

Real production telemetry from a 6-minute Vietnamese/English algorithm lecture (A* search) exposed two connected gaps:
1. **Visual & Formatting Ceiling:** Notes were limited to plain headings, lists, callouts, code, and KaTeX math. Complex traces (such as A* frontier tables, weighted graph paths, trees, flowcharts, comparisons, and quantitative charts) became walls of 1-line bullets, and key terms could not be highlighted (`==highlight==`).
2. **Context Bloat & Wasted Requests:** A 3.0-second clip (`CLIP_WINDOW_MS: 366656..369664`) that produced `"no_lecture_content": true, "ops": []` still burned **3,042 input tokens**, **183 reasoning tokens**, and **2.59s TTFT**:
   - `VadChunkSegmenter` (`pcAudioEngine.ts`) cut aggressively during continuous speech (`3.6s` natural pause, `0.52s` short-utterance flush on `780ms` pause) and `BrowserLiveAdapter` never coalesced queued WAV chunks while an API call was in flight.
   - `buildLiveSystemPrompt` (`pcPromptRecipes.ts`) sent ~1,200 tokens of verbose prose on every clip.
   - `buildLiveUserContext` (`pcAiPipeline.ts`) sent **20 full `RECENT_BLOCKS`** (mostly already `stable`) plus **5 `RECENT_TRANSCRIPTS`** duplicating those exact blocks, used 23-character `blk_...` IDs everywhere, and placed dynamic `CLIP_WINDOW_MS` on line 1 (invalidating implicit prefix caching).
   - `browserLiveAdapter.ts` (`lines 502–510`) appended raw `verbatimHeard` as a draft paragraph whenever word count ≥ 5 **even when the AI explicitly returned `no_lecture_content: true`**, leaking filler into the notebook and triggering wasted Pass 2 consolidation calls.

Crucially, adding rich visual generation instructions into Pass 1 would directly fight token/latency reduction. Separating concerns across the 3-pass architecture solves both: **Pass 1 stays ultra-lean** (text, math, code, inline formatting including highlights), while **Pass 2 (consolidation), Pass 3 (full-session master review), and Ask AI / Co-editor** synthesize rich tables, charts, and SVG diagrams once complete context exists.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Rich Inline Formatting (Pass 1, Pass 2, Pass 3, Ask AI, Edit Mode):**
  - Support `**bold**`, `*italic*`, `***bold italic***`, `==highlight==` (default `'amber'`), semantic colored highlights `==[amber|blue|green|rose|purple]text==` (plus graceful `<mark>...</mark>` parsing), `~~strikethrough~~`, `<u>underline</u>`, `` `inline code` ``, `$inline math$` / `$$math$$`, and `[label](url)` with strict $O(n)$ ReDoS-safe parsing and full round-trip TipTap serialization.
  - Provide a compact formatting toolbar in `LivingEditor` when `mode === 'edit'` so users can apply bold, italic, underline, strikethrough, and highlight colors manually.
- **Responsive GFM Markdown Tables:**
  - Render GFM pipe tables inside `LivingEditor` (`TableBlockNode`) and `LectureAssistantPanel` with column alignment (`left | center | right`), inline math/bold/italic/highlight/code inside cells, horizontal scroll on narrow screens, Copy Markdown, Copy CSV, and raw GFM editing with live preview in Edit mode.
- **Deterministic Data Charts + Freeform AI-Drawn SVG Diagrams:**
  - Support `codeLang: 'svg'` for AI-drawn SVG diagrams (weighted graphs, trees, flowcharts, mindmaps, timelines, architecture diagrams, coordinate geometry, etc.) sanitized via strict allowlist DOM/XML sanitization with per-block ID scoping.
  - Support `codeLang: 'chart'` for declarative JSON chart specs (`bar`, `horizontal_bar`, `line`, `area`, `pie`, `donut`, `scatter`, `radar`) rendered deterministically to responsive, theme-aware SVG so numeric axes and proportions never break.
  - Render both inside an interactive `VisualBlockNode` card with: Visual/Code toggle (Shiki source view), Zoom lightbox (`CustomDialog`), Download SVG, Download PNG, Copy Source, Light/Dark theme reactivity, and Edit Source popover with live preview in Edit mode.
  - Render fenced ```` ```svg ```` and ```` ```chart ```` blocks and Markdown tables inside `LectureAssistantPanel` Q&A answers as well, and allow Ask AI Co-editor to insert/edit tables, charts, and SVG diagrams directly into notes.
- **Zero Wire-Contract Breakage:**
  - Keep `web-canvas/src/bridge-client/types.ts` and Android `BlockModels.kt` `BlockType` enum unchanged (`11` types). Normalize AI aliases (`"table"` → `paragraph` containing GFM table; `"svg" | "diagram" | "visual"` → `code` with `codeLang: 'svg'`; `"chart"` → `code` with `codeLang: 'chart'`).
- **Pass 1 Context Compaction & Request Reduction:**
  - Fix the `no_lecture_content: true` filler-leak bug in `browserLiveAdapter.ts`.
  - Compact `buildLiveSystemPrompt` to ~450–520 tokens while preserving all mandatory behavioral and regression contracts.
  - Reorder `buildLiveUserContext` for implicit prefix caching (static/slow-changing `OUTLINE` first, volatile `CLIP_WINDOW_MS` / `open_construct` last), shrink `RECENT_BLOCKS` to a bounded window of at most `8` active blocks (up to `6` trailing `draft` + at most `2` preceding `stable`, stubbing large `svg`/`chart`/`code`/table blocks > 280 chars), map 23-char `blk_...` IDs to short local aliases (`b1..b8`) with bidirectional resolution, and eliminate duplicate `RECENT_TRANSCRIPTS` (keeping only `LAST_BOUNDARY_TAIL` + at most `1` uncaptured tail transcript when no recent block covers it).
  - Add WAV queue coalescing (`coalesceQueuedWavChunks`) in `BrowserLiveAdapter` so backlogged adjacent chunks during TTFT merge cleanly (stripping the duplicated `640ms` overlap PCM samples) up to `20s` into one API request.
  - Add configurable capture cadence (`balanced` default for live recording in `createRealBrowserAudioSession` vs `fast` responsive option in Studio preferences / Settings), reducing micro-chunking during continuous lectures by ~2–3× while keeping direct `VadChunkSegmenter` defaults backward-compatible with low-level DSP unit tests.
  - Reduce redundant Pass 2 consolidation frequency/bloat: enforce a `3`-draft floor for idle-silence Pass 2, add a `25s` cooldown on end-of-drain opportunistic Pass 2 when fewer than `8` new drafts exist, strip null/unused metadata fields from Pass 2/3 JSON payloads, and stub large stable `svg`/`chart` bodies in Pass 2 and Q&A context unless explicitly targeted.

### Non-Goals
- Modifying Android Kotlin source files (`android-app/`), Room database schema, or WebMessagePort wire-contract enums in `web-canvas/src/bridge-client/types.ts`.
- Adding heavy external diagram/charting runtime dependencies (`mermaid`, `chart.js`, `d3`, `recharts`, `echarts`).
- Multi-turn stateful chat history for live audio chunks (rejected: $O(N^2)$ audio token blowup).

### Anti-Goals
- Never execute scripts or allow XSS/SSRF/external network loads from AI-generated SVG (`<script>`, `<foreignObject>`, `on*`, `javascript:`, `<image href="https://...">`, `@import`, `url(http...)`).
- Never invent fabricated data points or decorative filler diagrams absent from spoken content.
- Never overwrite `user_locked` blocks during Pass 1, Pass 2, or Pass 3.
- Never violate `uxAudit.test.ts` (zero emojis, zero native `<select>`/`checkbox`/`range`, zero `window.alert/confirm/prompt`, zero banned technical jargon in UI strings, full `prefers-reduced-motion` compliance).
- Never exceed module line ceilings enforced in `liveStreamCoverage.test.ts` (`vite.config.ts < 160`, `pcAiClient.ts < 480`, `pcAiPipeline.ts < 640`, `pcCoverageLedger.ts < 260`, `pcLectureRefiner.ts < 380`, `browserLiveAdapter.ts < 645`, `liveStreamCoverage.test.ts < 500`).

---

## 3. Approaches Considered & Decision

1. **Approach 1 (Chosen): Zero-Wire-Break Rich Visuals (GFM Table + Declarative Chart JSON + Sanitized AI SVG + Semantic Inline Highlights) & Bounded Delta-Compacted Pipeline**
   - Encodes tables as GFM Markdown in `paragraph` blocks and visuals as `code` blocks with `codeLang: 'svg' | 'chart'`, while accepting `"table" | "svg" | "diagram" | "chart"` aliases from AI JSON.
   - Keeps Pass 1 lean (text + inline formatting + math + code only); enables rich visuals in Pass 2, Pass 3, and Ask AI.
   - Combines prefix-cache-ordered compact context, short block ID aliases (`b1..b8`), filler-leak bugfix, `balanced` VAD cadence, and WAV queue coalescing.
   - **Why chosen:** Unlocks unlimited visual expressiveness with zero heavy bundle bloat, zero Android schema migration risk, clean Markdown export, and ~60–70% per-request token reduction + ~2–3× request reduction.
2. **Approach 2 (Rejected): First-Class `BlockType` (`table`, `visual`) across Web + Android Kotlin**
   - Clean domain enum, but requires cross-repo Kotlin `BlockModels.kt` / `PatchApplier.kt` / `MarkdownExporter.kt` / Room / serialization test changes and APK rebuild synchronization.
3. **Approach 3 (Rejected): Pure AI-SVG Only + Aggressive 12–20s Batching Without Pass 2**
   - Maximizes request reduction (~4×), but slows live note display to 12–20s intervals and relies on LLMs hand-computing pixel coordinates for numeric bar/line/pie charts, which frequently produces misaligned axes and overlapping labels.
4. **Discarded Weak Alternatives:**
   - **Multi-turn audio conversation history:** Quadratic $O(N^2)$ token growth across a lecture.
   - **Bundling `mermaid.js`:** ~2.5MB WebView asset bloat, brittle syntax with Vietnamese/LaTeX labels, cannot draw arbitrary geometry/weighted graphs freely.

---

## 4. Technical Architecture & Decided Design

### 4.1 Rich Inline Formatting (Shared Across Editor & Q&A)

1. **TipTap Extension (`web-canvas/src/living-editor/extensions/HighlightMark.ts`):**
   - Custom TipTap `Mark` named `'highlight'` with attribute `color`: `'amber' | 'blue' | 'green' | 'rose' | 'purple'` (default `'amber'`).
   - Renders `<mark class="vn-hl" data-hl-color="amber">...</mark>`.
   - Theme tokens in `web-canvas/src/styles/tokens.css` (Light & Dark WCAG AA ≥ 4.5:1 contrast with `--text-primary`):
     - `--hl-amber-bg` / `--hl-blue-bg` / `--hl-green-bg` / `--hl-rose-bg` / `--hl-purple-bg` plus subtle bottom border/underline accents so highlights remain distinguishable even for color-vision deficiency.
2. **Inline Markdown Parser & Serializer (`web-canvas/src/living-editor/sync/blockMapper.ts` & shared helper):**
   - Extend `INLINE_SIMPLE_TOKEN_RE` and `pushSimpleToken` to parse (strictly linear $O(n)$, no catastrophic backtracking, max nesting depth 4):
     - `==[color]text==` and `==text==` → `{ type: 'highlight', attrs: { color } }`
     - `<mark>text</mark>` (HTML fallback from LLMs) → `{ type: 'highlight', attrs: { color: 'amber' } }`
     - `~~text~~` → `{ type: 'strike' }`
     - `<u>text</u>` → `{ type: 'underline' }`
     - Existing `***...***`, `**...**`, `*...*`, `` `...` ``, `$$...$$`, `$...$`, `[label](href)`.
   - Extend `serializeProseMirrorInline` to round-trip:
     - `highlight` → `==text==` (when `color === 'amber'`) or `==[color]text==` (for non-default colors)
     - `strike` → `~~text~~`
     - `underline` → `<u>text</u>`
     - preserving inner/outer nesting order (`code` → `bold` → `italic` → `strike` → `underline` → `highlight` → `link`).
3. **Edit Mode Formatting Toolbar (`LivingEditor.tsx`):**
   - When `mode === 'edit'`, show a compact sticky toolbar at the top of the editor canvas with accessible icon/text buttons: **Bold**, **Italic**, **Underline**, **Strike**, **Highlight** (with 5 color swatches + clear highlight) using `CustomButton` / `Popover` (zero emojis, zero banned jargon). Clicking toggles the TipTap mark on the active selection and syncs via existing `useBlockEditSync`.
4. **Markdown Export (`pcMediaAndExport.ts`):**
   - Standard Markdown preserves `**bold**`, `*italic*`, `~~strike~~`, `<u>underline</u>`, `==highlight==`, and strips `[color]` tag prefix cleanly (`==[blue]text==` → `==text==`) so Obsidian/Notion/Typora render it cleanly.

### 4.2 GFM Tables (`tableParser.ts` + `TableBlockNode.tsx`)

1. **Detection & Parsing (`web-canvas/src/living-editor/visual/tableParser.ts`):**
   - `isMarkdownTable(md: string): boolean` and `parseMarkdownTable(md: string): ParsedMarkdownTable | null`:
     - Recognizes optional leading caption/heading line (single non-pipe line? No — keep strict: block must consist of optional blank lines + header row with `|` + delimiter row matching `/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/` + ≥ 1 body rows; also tolerate 2-column tables without outer pipes).
     - Preserves escaped `\|` inside cells and avoids splitting `|` inside `$...$` math or `` `...` `` code spans.
     - Extracts column alignments (`'left' | 'center' | 'right'`), normalized cell grid (pads/trims uneven rows safely), and provides `tableToCsv(table)` (RFC-4180 escaped) and `tableToMarkdown(table)`.
2. **TipTap Node (`web-canvas/src/living-editor/extensions/TableBlockNode.tsx`):**
   - Registered as `'tableBlock'` in `BLOCK_SCHEMA_TYPES` (`blockSchema.ts`) and `buildLivingEditorExtensions` (`LivingEditor.tsx`).
   - `blockMapper.ts`:
     - `blockToTipTapNode`: when `block.type === 'paragraph'` and `isMarkdownTable(block.contentMd)` is true, emits `{ type: 'tableBlock', attrs: { ...metaAttrs, markdown: block.contentMd } }`.
     - `extractBlockContentMd`: for `'tableBlock'`, returns `{ type: 'paragraph', contentMd: String(node.attrs.markdown ?? ''), codeLang: null }`.
   - Renders inside `vn-block` wrapper with `vn-ts-chip` timestamp button, clean header bar (`Table` label + column/row count, **Copy CSV**, **Copy Markdown**, and **Edit** button when `editable`), horizontally scrollable `<table>` with sticky subtle header row, zebra striping, tabular numbers, and rich inline cell rendering (bold, italic, highlight, strike, underline, inline code, KaTeX inline math, links) via a shared React inline renderer (`web-canvas/src/living-editor/visual/RichInlineText.tsx`).
   - Edit popover (`Popover` + `CustomTextarea`) lets user edit raw GFM table Markdown with instant live table preview and saves via `opts.onEditBlock({ blockId, type: 'paragraph', contentMd: draft, codeLang: null })`.

### 4.3 AI-Drawn SVG Diagrams & Declarative Charts (`svgSanitizer.ts` + `chartRenderer.ts` + `VisualBlockNode.tsx`)

1. **AI Alias Normalization (`pcAiPipeline.ts`):**
   - Extend `BLOCK_TYPE_MAP`:
     - `table`, `markdown_table` → `'paragraph'`
     - `svg`, `diagram`, `visual`, `chart`, `flowchart`, `graph` → `'code'` (and preserve original hint to default `codeLang`: `'chart'` when raw type is `'chart'` or content parses as chart JSON; `'svg'` when raw type is `'svg' | 'diagram' | 'visual' | 'flowchart' | 'graph'` or content starts with `<svg`).
   - Extend `CODE_LANG_ALIASES`:
     - `'svg+xml'`, `'xml+svg'`, `'diagram'`, `'flowchart'` → `'svg'`
     - `'chart-json'`, `'chartjs'`, `'graph-json'` → `'chart'`
   - Guard `isOpenConstructBlock`: return `false` for `codeLang === 'svg'` once `</svg>` appears, and `false` for `codeLang === 'chart'` once valid JSON parses (never falsely treat SVG/chart blocks as unclosed code constructs).
2. **Strict SVG Sanitizer (`web-canvas/src/living-editor/visual/svgSanitizer.ts`):**
   - `sanitizeSvg(rawSvg: string, scopeId: string): { ok: true; svgHtml: string; title: string | null } | { ok: false; error: string }`:
     - Strips markdown fences (```` ```svg ````) if accidentally included; locates `<svg ...>...</svg>`.
     - Parses via `DOMParser` (`image/svg+xml`, falling back to `text/html` `<template>` only if `image/svg+xml` fails due to minor XML quirks like unescaped `&` — after escaping bare `&`!). Rejects if root is not `<svg>` or parsererror leaves no valid geometry.
     - **Element Allowlist:** `svg`, `g`, `defs`, `title`, `desc`, `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `text`, `tspan`, `marker`, `linearGradient`, `radialGradient`, `stop`, `clipPath`, `pattern`, `mask`, `symbol`, `use`. All other elements (`script`, `foreignObject`, `iframe`, `object`, `embed`, `style`, `image`, `a`, `animate*`, `set`, `audio`, `video`, `link`, `meta`) are stripped completely along with their subtrees (note: `<style>` is stripped to avoid CSS injection / global selector leakage across the page; inline presentation attributes like `fill`, `stroke`, `stroke-width`, `font-size`, `opacity`, `rx`, `stroke-dasharray` are allowed!).
     - **Attribute Allowlist & Value Validation:**
       - Strip every attribute starting with `on` (case-insensitive) and every `style` value containing `url(`, `@import`, `expression(`, or `javascript:`.
       - Allow `href` / `xlink:href` **ONLY** on `<use>` when the value strictly matches `/^#[A-Za-z_][\w-]*$/` (internal same-SVG fragment reference only).
       - Allow `marker-start`, `marker-mid`, `marker-end`, `fill`, `stroke`, `clip-path`, `mask` `url(...)` references **ONLY** when matching `/^url\(#([A-Za-z_][\w-]*)\)$/`.
     - **Per-Block ID Scoping:** Prefix every `id="X"` with `${safeScope}_` and rewrite matching `#X` / `url(#X)` references inside the same SVG so multiple AI diagrams (e.g., two graphs both defining `<marker id="arrow">`) never collide in the DOM!
     - **Responsive Viewport & Accessibility:** Ensure root `<svg>` has `viewBox` (if absent, derive `0 0 W H` from numeric `width`/`height` attrs or default `0 0 640 360`), set `width="100%"`, `height="auto"`, `preserveAspectRatio="xMidYMid meet"`, `role="img"`, and extract `<title>` text if present.
     - **Dark/Light Theme Adaptation:** Provide CSS helper class `.vn-svg-stage` where unthemed dark strokes/fills (`#000`, `#000000`, `black`) inside dark mode are normalized to `var(--text-primary)` during sanitization (or `currentColor`), and pure white backgrounds on a full-bleed root `<rect>` are made transparent so diagrams blend natively with both Light and Dark canvases!
3. **Deterministic SVG Chart Renderer (`web-canvas/src/living-editor/visual/chartRenderer.ts`):**
   - `renderChartSpecToSvg(rawJson: string, scopeId: string): { ok: true; svgHtml: string; title: string | null; chartType: string } | { ok: false; error: string }`.
   - Schema (`ChartSpec`):
     - `chartType`: `'bar' | 'horizontal_bar' | 'line' | 'area' | 'pie' | 'donut' | 'scatter' | 'radar'`
     - `title?: string`, `subtitle?: string`, `xLabel?: string`, `yLabel?: string`, `unit?: string`
     - `labels: string[]` (for categorical/axis charts; optional for `scatter`)
     - `series: Array<{ name: string; values?: number[]; points?: Array<{ x: number; y: number; label?: string }>; color?: string }>`
   - Generates clean, self-contained, responsive SVG (`viewBox="0 0 680 380"`) using theme CSS variables (`var(--text-primary)`, `var(--text-secondary)`, `var(--border-hairline)`, `var(--bg-canvas)`) and an accessible 6-color series palette (`#2563eb`, `#059669`, `#d97706`, `#dc2626`, `#7c3aed`, `#0891b2` in light; brighter AA variants via CSS vars in dark), nice rounded tick intervals, gridlines, value annotations, and top/bottom legend.
   - Safe against empty/NaN/negative/huge datasets; falls back cleanly to an informative error state with View Source option.
4. **TipTap Node (`web-canvas/src/living-editor/extensions/VisualBlockNode.tsx`):**
   - Registered as `'visualBlock'` in `BLOCK_SCHEMA_TYPES` and `buildLivingEditorExtensions`.
   - `blockMapper.ts`: routes `block.type === 'code'` when `block.codeLang === 'svg' || block.codeLang === 'chart'` to `{ type: 'visualBlock', attrs: { ...metaAttrs, kind: block.codeLang, source: block.contentMd } }`.
   - Card UI:
     - Header bar: clean badge (`Diagram` or `Chart`) + extracted title, right-side actions:
       - `Visual` / `Code` view toggle (in `Code` mode, displays Shiki-highlighted XML or JSON via `highlightCodeSync`).
       - `Expand` button → opens accessible `CustomDialog` lightbox with zoom controls (`100%`, `125%`, `150%`, `200%`) and Download SVG / Download PNG buttons.
       - `Download` button (downloads clean standalone `.svg` with resolved computed theme colors so the downloaded file looks right outside the app!).
       - `Copy` button (copies raw SVG/JSON source).
       - `Edit` button (visible only when `editable === true`): opens `Popover` with `CustomTextarea` + live visual preview, saving via `opts.onEditBlock({ blockId, type: 'code', contentMd: draft, codeLang: kind })`.
   - Export (`exportPcLectureMarkdown`): unchanged! `code` blocks export as standard ```` ```svg ```` / ```` ```chart ```` fenced blocks.
5. **Q&A Assistant Panel (`pcTutorChat.ts` + `LectureAssistantPanel.tsx`):**
   - Upgrade `parseFormattedInlines` to support `*italic*`, `==highlight==`, `==[color]text==`, `~~strike~~`, `<u>underline</u>` in addition to bold/code/math.
   - Upgrade `parseFormattedAnswerSegments` to recognize GFM pipe tables (`kind: 'table'`) and fenced ```` ```svg ```` / ```` ```chart ```` blocks (`kind: 'visual'`), rendering them directly inside Q&A responses using the same `svgSanitizer`, `chartRenderer`, and `RichInlineText` components.
   - Update `buildTutorMessages` system prompt so Ask AI knows it can draw SVG diagrams, declarative JSON charts, Markdown tables, and use `==highlight==` both in chat answers AND when editing notes via `ops`!
   - **Whole-note transform protection for visuals (User-decided):** When `isWholeNoteTransformRequest(question)` is true (e.g. `"Translate to Vietnamese"`, `"Make notes concise"`) and the user did **not** explicitly ask to edit/translate/update a diagram/chart/SVG:
     - Exclude all `svg`/`chart` blocks (`type === 'code' && (codeLang === 'svg' || codeLang === 'chart')`) from whole-note edit batches and serialize them as read-only stubs `[Visual (${block.codeLang}, read-only): ${title || 'diagram'}]` regardless of character length (not just `> 600` chars).
     - Track `readOnlyVisualIds: ReadonlySet<string>` and pass it into `applyExplicitAskOps` so any `update_block`, `append_lines`, or `retract_block` targeting a stubbed visual ID is deterministically rejected — preventing an LLM from ever overwriting a real diagram/chart with its stub string.
     - During normal Q&A (non-transform questions that don't ask to inspect/edit visuals), stub `svg`/`chart` blocks `> 600` chars similarly and enforce the same `readOnlyVisualIds` guard if `ops` are returned.
     - Only when the user explicitly asks to edit, translate, or redraw a diagram/chart/SVG are full visual bodies sent and eligible for mutation (with `sanitizeSvg` / `renderChartSpecToSvg` validation before committing so malformed outputs never corrupt an existing visual).
   - Add one helpful starter button in `LectureAssistantPanel` (e.g., `"Create visual summary"` asking to generate a comparison table or SVG diagram for the session).

---

### 4.4 Token & Request Optimization Architecture

#### A. Bug Fix & Policy: Trust `no_lecture_content: true` Unconditionally (`browserLiveAdapter.ts` + `liveBrowser.test.ts`)
- In `browserLiveAdapter.ts` (`runDrainLoop`, lines 497–510) **(User-decided)**:
  - **Before:** `else` branch ran whenever `parsed.noLectureContent === true` OR `parsed.ops.length === 0`, appending any `verbatimHeard` with ≥ 5 words as a raw `paragraph` draft block.
  - **After:** Change `else` to `else if (!parsed.noLectureContent)`. When `parsed.noLectureContent === true`, still update `LiveTranscript` and `lastChunkFinalTranscript` (for overlap stitching on the next chunk), emit **zero** draft blocks, and do **not** record filtered filler into `FactCoverageLedger` (preventing Pass 2 from trying to "recover" filtered filler as missed facts!).
  - **Legacy test alignment:** Update `web-canvas/src/bridge-client/live-browser/liveBrowser.test.ts:352-438` so it verifies both halves of this policy: `no_lecture_content: true` (even on ≥ 5-word filler) emits zero draft blocks, while `no_lecture_content: false` with empty `ops: []` on a substantive spoken sentence (≥ 5 words) still falls back cleanly to a draft paragraph block.

#### B. Smart Audio Chunking & WAV Queue Coalescing (`pcAudioEngine.ts` + `pcContextOptimizer.ts` + `browserLiveAdapter.ts`)
1. **Configurable Capture Cadence (`VadChunkSegmenter` + `useStudioPreferences`):**
   - Add `capturePace: 'balanced' | 'fast'` to `NoteCapturePreferences` (default `'balanced'`, persisted in `voicenote_studio_preferences_v1`, editable in Settings with jargon-free labels: `Balanced (fewer updates)` vs `Fast (more frequent)`).
   - `VadChunkSegmenterOptions` accepts `cadence?: 'responsive' | 'balanced'` (default `'responsive'` when instantiated directly with no option so all existing low-level DSP unit tests remain green; `createRealBrowserAudioSession` reads `capturePace` from stored preferences, defaulting to `'balanced'`).
   - Thresholds for `'balanced'` cadence:
     - Fast first chunk (only at start or after ≥ `6s` silence): `chunkDurationMs >= 3200 && voicedSpeechMs >= 1100 && trailingSilenceMs >= 450`.
     - Steady natural-pause cut: `chunkDurationMs >= 7500 && trailingSilenceMs >= (chunkDurationMs >= 14000 ? 320 : chunkDurationMs >= 11000 ? 420 : 560)`.
     - Short-utterance flush: `chunkDurationMs >= 1100 && voicedSpeechMs >= 380 && trailingSilenceMs >= 1400` (eliminates accidental 0.5–3s mid-pause micro-clips while still capturing isolated short Q&A utterances after a real 1.4s pause!).
     - Hard cut: `chunkDurationMs >= 18_000` (preserves `640ms` pre-roll overlap!).
   - Also keep `slicePcmIntoOverlappingSpeechChunks` (used in `Rebuild from Audio`) on `'balanced'` (up to 18s chunks!) so rebuilding a 30-minute lecture makes ~100 calls instead of ~250 calls! (Check `studioQuality.test.ts` line 77: 16s test PCM expects `>= 2` chunks -> wait: for 16s continuous PCM to still produce `>= 2` chunks in `slicePcmIntoOverlappingSpeechChunks`, set hard cut in `slicePcmIntoOverlappingSpeechChunks` or keep `15_000ms` hard cut for `balanced`! Let's make `balanced` hard cut **`15_000ms`** — 16s produces 2 chunks with 640ms overlap AND still cuts steady continuous-lecture calls cleanly!).
2. **Backlog WAV Queue Coalescing (`coalesceQueuedWavChunks` in `pcContextOptimizer.ts`):**
   - At the start of each iteration of `BrowserLiveAdapter.runDrainLoop`:
     - Inspect `this.chunkQueue`. If `chunkQueue.length >= 2` and consecutive front chunks belong to the same `lectureId`, have `retries === 0`, have valid 16kHz PCM16 RIFF headers, and combined span `(next.endMs - first.startMs) <= 20_000`:
       - Decode PCM16 payload bytes (skip 44-byte WAV header), compute overlap sample count `overlapSamples = Math.round(Math.max(0, prev.endMs - next.startMs) * 16)` clamped safely to `[0, nextSamples.length]`, concatenate non-overlapping PCM samples, re-encode a single valid 16kHz PCM16 WAV (`encodePcm16Wav`), and consume the merged entries as one queued chunk with `[first.startMs, last.endMs]`.
     - If any queued chunk is a synthetic/tiny mock byte array in unit tests (`byteLength <= 44` or invalid `'RIFF'` header), do NOT merge it — process as-is so all unit tests using `new Uint8Array([1, 2])` pass seamlessly!

#### C. Prefix-Cache-Ordered Context Compaction & Short Block ID Aliasing (`pcContextOptimizer.ts` + `pcPromptRecipes.ts` + `pcAiPipeline.ts`)
1. **Lean Pass 1 System Prompt (`buildLiveSystemPrompt` in `pcPromptRecipes.ts`):**
   - Tighten prose from ~1,200 tokens down to **~450–520 tokens** while keeping 100% of functional rules and existing regression keywords (`conversational`, `action item`, `decision`, `640`, `machine learning`, `update_block` + `RECENT_BLOCKS`, explicit no-phonetic-transliteration rule, style directive, glossary hint).
   - Explicitly allow `==highlight==`, `**bold**`, `*italic*`, `~~strike~~`, `<u>underline</u>`, `` `code` ``, `$math$` inline in Pass 1; explicitly keep tables/charts/SVG diagrams OUT of Pass 1 (handled in Pass 2 / Pass 3 / Ask AI).
   - Instruct Pass 1 to group closely related calculation steps into coherent bullet/paragraph blocks instead of emitting 1-sentence micro-bullets per clip, and to use the short block IDs (`b1`, `b2`...) shown in `RECENT_BLOCKS` when emitting `update_block`/`retract_block`/`append_lines`/`insert_after`.
2. **Prefix-Cache-Ordered Compact User Context (`buildLiveUserContext` delegating to `pcContextOptimizer.ts`):**
   - Return `{ userContext, openConstruct, openConstructTargetId, aliasToBlockId }`:
     - **Section 1 (Most Stable — Maximizes Implicit Prefix Cache Hits):** `OUTLINE:` up to `10` recent headings in compact form `h1: Title` / `h2: Title` (omits 23-char IDs from outline).
     - **Section 2 (Bounded Active Window):** `RECENT_BLOCKS:` at most **`8` active blocks**:
       - Collect trailing `draft` blocks (up to `6`) plus up to `2` immediately preceding `stable` blocks (or last `8` active blocks if fewer drafts). Always include `openConstructTargetId` if open.
       - Assign compact sequential aliases `b1`, `b2`, ..., `bN` (`aliasToBlockId.set('b1', block.id)`).
       - Format compactly: `[b3 bullet] ...` (omit `status=draft` since draft is the default; only print `stable` or `locked` when non-draft; include `lang=...` only for code).
       - Stub huge visual/code/table blocks (`> 280` chars, unless `openConstructTargetId`): e.g. `[b2 code lang=svg stable] <svg diagram: A* graph (omitted)>`.
     - **Section 3 (Deduplicated Boundary Continuity):**
       - Always include `LAST_BOUNDARY_TAIL: "..."` (last 90 chars of previous heard speech).
       - Omit `RECENT_TRANSCRIPTS:` completely when the last transcript is already reflected in `RECENT_BLOCKS`; otherwise include at most `1` short trailing transcript (`<= 220` chars) only when the latest heard speech produced no block (eliminating the triple duplication seen in the trace!).
     - **Section 4 (Volatile Per-Clip Metadata — Placed LAST so Prefix Stays Stable!):**
       - `ACOUSTIC_OVERLAP_MS: 640`
       - `CLIP_WINDOW_MS: start..end`
       - `open_construct: true|false` (+ `open_construct_target_id: bN` when true — using the alias in prompt text while returning real block ID in `ctx.openConstructTargetId`).
   - **Bidirectional Alias Resolution (`resolveAliasedOps`):**
     - Immediately after `parseAiPatchJson`, map `op.targetId` and `op.afterId` through `aliasToBlockId` (falling back to the raw string if AI happened to emit a real `blk_...` ID).
3. **Pass 2 & Pass 3 Consolidation Optimization (`pcLectureRefiner.ts` + `pcPromptRecipes.ts` + `browserLiveAdapter.ts`):**
   - **Prompts (`buildConsolidationSystemPrompt` & `buildMasterReviewSystemPrompt`):**
     - Add crisp Rich Visual Synthesis directives:
       - Use `==highlight==` (and optional semantic colors `==[amber|blue|green|rose]text==`) purposefully for key terms, exam traps, verified answers, and core decisions (never highlight whole paragraphs).
       - Synthesize multi-row comparisons, step-by-step algorithm trace tables (e.g., A* frontier iterations), pros/cons, and schedules into GFM Markdown tables (`type: "paragraph"` with pipe table syntax, or `type: "table"` alias).
       - When a concept genuinely benefits from a diagram (graph, tree, flowchart, timeline, architecture, geometry, state machine) or quantitative chart (bar/line/pie/area/scatter/radar from spoken numbers), emit `type: "code"` with `code_lang: "svg"` (prefer single quotes `'...'` for SVG attributes, explicit `viewBox='0 0 640 340'`, transparent background, legible `font-size='13'`, semantic stroke/fill colors `#2563eb`, `#059669`, `#d97706`, `#dc2626`, `#7c3aed`, `currentColor`) OR `code_lang: "chart"` with declarative JSON.
       - Pass 2 focuses on section cleanup, tables, and clear local visuals; Pass 3 (`FULL-SESSION MASTER REVIEW DIRECTIVE`) additionally checks whether the whole lecture merits a clean summary table or high-level overview SVG diagram.
   - **Payload Compaction (`pcLectureRefiner.ts`):**
     - Strip null `code_lang` / `callout_kind` and omit `audio_start_ms`/`audio_end_ms` from `draft_blocks` entries (timestamps remain preserved in `store` via `applySanitizedOpsToBlocks`).
     - In Pass 2 lookback (`stable` blocks only), stub huge existing `svg`/`chart` blocks (`> 450` chars) to a compact summary (`<visual preserved>`) and exclude those stubbed visual IDs from `expectedRevisions` mutation eligibility (so AI never accidentally overwrites a full SVG with its stub!).
     - Keep real block IDs in `draft_blocks` so CAS (`expectedRevisions`) and existing tests remain 100% compatible.
   - **Trigger Throttling (`browserLiveAdapter.ts`):**
     - Keep rolling Pass 2 firing at `draftCount - 1 >= 6` (preserves non-starving continuous stream guarantee & tests; with 8–15s balanced chunks and grouped Pass 1 output, 6 drafts now spans ~60–90s of lecture instead of ~18s!).
     - On `onIdleSilence`: require `minDrafts = 3` (instead of `2`), avoiding consolidation calls for 1–2 tiny drafts.
     - On end-of-drain opportunistic pass: track `lastConsolidationAtMs`; skip if consolidated `< 25_000ms` ago and fewer than `8` mutable drafts remain.

---

## 5. Module Map & Line-Budget Guardrails

New dedicated modules (keeping all existing guarded modules well under `liveStreamCoverage.test.ts` limits):
- `web-canvas/src/bridge-client/live-browser/pcContextOptimizer.ts` *(new, ~210 lines)*: compact prefix-cache-ordered live context builder, short alias map + op resolver, WAV queue coalescer, Pass 2/3 payload compactor.
- `web-canvas/src/living-editor/visual/svgSanitizer.ts` *(new, ~220 lines)*: allowlist SVG sanitizer, per-block ID scoper, dark/light theme color normalizer, PNG/SVG download serializer.
- `web-canvas/src/living-editor/visual/chartRenderer.ts` *(new, ~280 lines)*: deterministic SVG renderer for `bar`, `horizontal_bar`, `line`, `area`, `pie`, `donut`, `scatter`, `radar` JSON chart specs.
- `web-canvas/src/living-editor/visual/tableParser.ts` *(new, ~160 lines)*: O(n) GFM table detector/parser, CSV/Markdown serializer.
- `web-canvas/src/living-editor/visual/RichInlineText.tsx` *(new, ~110 lines)*: shared React inline renderer for `TableBlockNode` cells and `LectureAssistantPanel` (bold, italic, underline, strike, semantic highlight, inline code, KaTeX math, links).
- `web-canvas/src/living-editor/extensions/HighlightMark.ts` *(new, ~65 lines)*: TipTap `highlight` mark extension.
- `web-canvas/src/living-editor/extensions/TableBlockNode.tsx` *(new, ~190 lines)*: TipTap `tableBlock` atom NodeView with copy Markdown/CSV & edit popover.
- `web-canvas/src/living-editor/extensions/VisualBlockNode.tsx` *(new, ~260 lines)*: TipTap `visualBlock` atom NodeView with Visual/Code toggle, `CustomDialog` zoom lightbox, SVG/PNG download, copy, and edit popover.
- `web-canvas/src/living-editor/EditFormattingBar.tsx` *(new, ~120 lines)*: compact Edit-mode formatting bar (Bold, Italic, Underline, Strike, Highlight palette).

Modified existing modules (with line ceiling checks):
- `pcPromptRecipes.ts`: compact Pass 1 prompt, rich visual Pass 2/3 prompts, `capturePace` preference (`'balanced' | 'fast'`).
- `pcAiPipeline.ts` *(must stay < 640 lines)*: delegate `buildLiveUserContext` to `pcContextOptimizer.ts`, extend `BLOCK_TYPE_MAP` / `CODE_LANG_ALIASES` for `table`/`svg`/`diagram`/`chart`, update `isOpenConstructBlock` for `svg`/`chart`.
- `pcAudioEngine.ts`: add `cadence?: 'responsive' | 'balanced'` option to `VadChunkSegmenter`, read `capturePace` in `createRealBrowserAudioSession`.
- `pcAudioDsp.ts`: pass `cadence: 'balanced'` in `slicePcmIntoOverlappingSpeechChunks`.
- `browserLiveAdapter.ts` *(must stay < 645 lines)*: fix `no_lecture_content: true` filler leak, call `coalesceQueuedWavChunks` before each drain step, resolve block aliases via `resolveAliasedOps`, apply Pass 2 idle/cooldown throttling.
- `pcLectureRefiner.ts` *(must stay < 380 lines)*: use `pcContextOptimizer.ts` payload compactor (strip nulls/timestamps, stub stable visuals).
- `pcTutorChat.ts` & `LectureAssistantPanel.tsx`: support rich inline marks, GFM tables, and `svg`/`chart` visuals in Q&A prompts, chat rendering, and co-editor ops; stub large unrelated visuals in Q&A prompt context.
- `pcMediaAndExport.ts`: normalize `==[color]text==` → `==text==` in Markdown export.
- `blockMapper.ts`, `blockSchema.ts`, `LivingEditor.tsx`, `tokens.css`, `editor.css`, `Icon.tsx`, `useStudioPreferences.ts`, `SettingsDialog.tsx`: wire `HighlightMark`, `TableBlockNode`, `VisualBlockNode`, `EditFormattingBar`, theme tokens, icons (`table`, `bar-chart`, `maximize`, `download`, `code`, `highlighter`), and Capture Pace control.

---

## 6. What Is Left to the Builder

- Exact SVG coordinate math, typography spacing, tick-rounding heuristics, and responsive breakpoints inside `chartRenderer.ts`.
- Exact SVG-to-PNG canvas rasterization implementation details (e.g. resolving CSS custom properties from `getComputedStyle(document.documentElement)` into serialized SVG before drawing onto an offscreen `<canvas>` at 2× DPR for crisp retina PNG export).
- Exact keyboard shortcuts in `HighlightMark.ts` (e.g. `Mod-Shift-H`) and focus management inside `EditFormattingBar.tsx` and the `VisualBlockNode` zoom dialog.
- Comprehensive unit, DOM, security (XSS payloads), and token-budget regression tests verifying:
  - Pass 1 `userContext` + system prompt token count drops ≥ 55% on a 20-block A* lecture fixture compared to the prior structure.
  - WAV queue coalescing properly strips duplicated 640ms overlap PCM samples and reduces request count.
  - `no_lecture_content: true` with ≥ 5 words emits zero draft blocks and skips `FactCoverageLedger`, while `no_lecture_content: false` with empty `ops: []` still falls back to a draft paragraph (`liveBrowser.test.ts` updated).
  - Whole-note Ask AI transforms (`Translate to Vietnamese`, `Make notes concise`) preserve `svg`/`chart` blocks untouched and reject mutations against read-only stubbed visual IDs; targeted visual edit requests validate sanitized SVG / Chart JSON before committing.
  - All SVG XSS vectors (`<script>`, `<foreignObject>`, `onload=`, `javascript:`, `<image href="https://...">`, `@import`) are stripped and multi-SVG `#arrow` IDs are uniquely scoped.
  - All 8 chart types render valid `<svg>` and malformed chart JSON degrades gracefully.
  - Inline formatting (`==highlight==`, `==[blue]...==`, `~~strike~~`, `<u>u</u>`) round-trips through TipTap and stays strictly $O(n)$ (`< 20ms` on adversarial inputs).
  - Full existing test suite (`vitest run`), typecheck (`npm run typecheck`), and production build (`npm run build`) pass with zero warnings or `uxAudit` violations.

---

## 7. Engineering Calls Made in This Spec (For Review)

- **SVG Security Policy:** Strip `<style>` elements completely (allowing inline SVG presentation attributes) and restrict `href`/`xlink:href` to same-SVG `#id` references on `<use>` only, blocking `<image>` and external URLs to eliminate XSS/SSRF/CSS-leakage risks.
- **Per-Block SVG ID Scoping:** Namespace internal SVG `id` and `url(#id)` references by `blockId` so multiple diagrams on the same lecture page never collide on common IDs like `#arrow`.
- **Balanced Cadence Hard Cut (`15s`) + Direct `VadChunkSegmenter` Default:** Default `createRealBrowserAudioSession` (and `Rebuild from Audio`) to `'balanced'` cadence (`3.2s` first chunk, `7.5s` steady pause cut, `1.4s` short-utterance pause, `15s` hard cut) with a Settings toggle (`Balanced` / `Fast`), while keeping direct `new VadChunkSegmenter()` defaulting to `'responsive'` so existing low-level DSP unit tests stay intact.
- **Real Block IDs Kept in Pass 2/3 Payloads:** Short aliases (`b1..b8`) are used in high-frequency Pass 1 (`completeAudioChunk`), while Pass 2/3 (`consolidateDrafts`) keeps real block IDs (compacting instead by dropping null/timestamp fields and stubbing stable visuals) for 100% CAS and test compatibility.
- **Markdown Export Highlight Normalization:** Export `==[color]text==` as standard `==text==` so exported `.md` files render cleanly in Obsidian, Notion, and Typora.
