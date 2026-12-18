# Rich Visual Notes & Context Optimization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add rich visual note capabilities (semantic inline highlights/strikethrough/underline, responsive GFM tables, deterministic SVG charts, and allowlist-sanitized AI-drawn SVG diagrams) across `LivingEditor` and `LectureAssistantPanel` while cutting Pass 1 live input tokens by ~60–70% and live request volume by ~2–3× with zero wire-contract breakage.

**Architecture:** All visual blocks serialize inside the existing 11-type `NoteBlock` wire contract (GFM pipe tables inside `paragraph`; sanitized AI diagrams and declarative JSON charts inside `code` with `codeLang: 'svg' | 'chart'`), keeping `types.ts` and Android Kotlin untouched. Pass 1 stays ultra-lean using a prefix-cache-ordered compact context window, short local block ID aliases (`b1..b8`), balanced VAD cadence, WAV backlog queue coalescing, and strict `no_lecture_content: true` filtering; Pass 2, Pass 3, and Ask AI synthesize rich tables, charts, and SVG diagrams while guarding existing visuals from accidental stub overwrites.

**Architecture Diagram:**

```mermaid
graph TD
    subgraph "Audio & Pipeline Optimization (live-browser)"
        Audio["pcAudioEngine.ts (balanced/fast VAD)"] --> Queue["browserLiveAdapter.ts (coalesceQueuedWavChunks)"]
        Queue --> Opt["pcContextOptimizer.ts (prefix-cache context + b1..b8 aliases)"]
        Opt --> Prompts["pcPromptRecipes.ts (lean Pass 1, rich Pass 2/3)"]
        Prompts --> Pipe["pcAiPipeline.ts (alias + table/svg/chart normalization)"]
        Pipe --> Refiner["pcLectureRefiner.ts (compact Pass 2/3 + visual stub CAS)"]
        Pipe --> Tutor["pcTutorChat.ts (visual Q&A + readOnlyVisualIds guard)"]
    end

    subgraph "Rich Visual Editor & Q&A (living-editor + workspace-views)"
        San["svgSanitizer.ts (allowlist + ID scoping)"] --> VNode["VisualBlockNode.tsx (Preview/Code/Zoom/Download)"]
        Chart["chartRenderer.ts (8 SVG chart types)"] --> VNode
        TblP["tableParser.ts (O(n) GFM + CSV)"] --> TNode["TableBlockNode.tsx"]
        Inline["RichInlineText.tsx + HighlightMark.ts"] --> TNode
        Inline --> Mapper["blockMapper.ts (parse & serialize marks/blocks)"]
        Mapper --> Editor["LivingEditor.tsx + EditFormattingBar.tsx"]
        San & Chart & TblP & Inline --> QA["LectureAssistantPanel.tsx"]
    end

    Refiner --> Mapper
    Tutor --> QA
```

**Tech Stack:** TypeScript 5.9, React 19, TipTap 3.35 / ProseMirror, KaTeX 0.19, Shiki 4.6 (`xml` + `json` added), Vitest 5.1 (`happy-dom`), Tailwind CSS 4.

**Spec:** [2026-12-05-rich-visuals-and-context-optimization-design.md](file:///e:/Projects/VoiceNote/docs/superpowers/specs/2026-12-05-rich-visuals-and-context-optimization-design.md)

## Global Constraints

- Zero wire-contract edits: do NOT modify [types.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/types.ts) or anything under `android-app/`.
- Zero new runtime npm dependencies: implement SVG sanitization, chart SVG rendering, and GFM table parsing in pure TypeScript.
- Strict module line ceilings enforced by [liveStreamCoverage.test.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/liveStreamCoverage.test.ts#L479-L495): `vite.config.ts < 160`, `pcAiClient.ts < 480`, `pcAiPipeline.ts < 640`, `pcCoverageLedger.ts < 260`, `pcLectureRefiner.ts < 380`, `browserLiveAdapter.ts < 645`, `liveStreamCoverage.test.ts < 500`.
- Strict UX compliance enforced by [uxAudit.test.ts](file:///e:/Projects/VoiceNote/web-canvas/src/workspace-views/uxAudit.test.ts): zero emojis, zero native `<select>`/`checkbox`/`range`, zero `window.alert/confirm/prompt`, zero banned jargon words in UI strings (`VAD`, `System Prompt`, `Context Window`, `TipTap`, `ProseMirror`, `NodeView`, `Latency`, `Live Model`, `Consolidator Model`, etc.), and full `@media (prefers-reduced-motion: reduce)` support.
- Preserve all prompt regression terms tested in [selfHealingSynthesis.test.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/selfHealingSynthesis.test.ts#L84-L116), [bilingualRealtime.test.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/bilingualRealtime.test.ts#L271-L279), and [liveStreamCoverage.test.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/liveStreamCoverage.test.ts#L141-L156): Pass 1 keeps `conversational` (no `non-lecture chatter`), `action item`, `decision`, `640`, `machine learning`, `update_block` + `RECENT_BLOCKS`, explicit no-phonetic-transliteration wording; Pass 2 keeps `transcript_window`, `action item`, `Cornell`/`exam_tip`/`definition`, `machine learning`/`english`, `transliterat`/`phonetic`; Pass 3 keeps `FULL-SESSION MASTER REVIEW DIRECTIVE` and `global_session_overview`.
- All commands below run with working directory `e:\Projects\VoiceNote\web-canvas`.

## Review Focus

- **Unescaped `&` or fenced/malformed XML inside AI SVG:** `sanitizeSvg` strips markdown fences, escapes bare `&` entities outside XML entity refs, strips every disallowed tag/attr/URL, and fails safely to `{ ok: false, error }` without leaking partial HTML (pinned in Task 1 & Task 3).
- **Multiple SVG diagrams sharing `#arrow` or `#grad` IDs on one lecture page:** `sanitizeSvg` scopes every `id`, `url(#...)`, and `href="#..."` using `scopeId` so diagrams never collide or lose markers when another block retracts (pinned in Task 1 & Task 3).
- **Pipes inside inline math (`$|x - y|$`), code spans (`` `a | b` ``), or escaped `\|` in GFM tables:** `parseMarkdownTable` splits cells only on unescaped top-level pipes, preserving math absolute values and bitwise operators (pinned in Task 1).
- **Mixed real IDs (`blk_...`), short aliases (`b1..b8`), or invalid aliases (`b99`) returned by Pass 1:** `resolveAliasedOps` resolves valid aliases, preserves valid raw `blk_...` IDs, and lets unknown targets drop harmlessly in `sanitizeAiOps` (pinned in Task 4 & Task 5).
- **LLM attempting to overwrite a read-only stubbed `svg`/`chart` block during whole-note `"Translate to Vietnamese"` or Pass 2 consolidation:** both `applyExplicitAskOps` (`readOnlyVisualIds`) and `pcLectureRefiner` (`expectedRevisions` exclusion) deterministically reject the op so full visuals are never replaced by stub strings (pinned in Task 5 & Task 6).

---

### Task 1: Core Visual Engines — SVG Sanitizer, Declarative SVG Chart Renderer & GFM Table Parser

**Files:**
- Create: `web-canvas/src/living-editor/visual/svgSanitizer.ts`
- Create: `web-canvas/src/living-editor/visual/chartRenderer.ts`
- Create: `web-canvas/src/living-editor/visual/tableParser.ts`
- Test: `web-canvas/src/living-editor/visual/visualEngines.test.ts`

**Interfaces:**
- Consumes: `AppTheme` from `../../bridge-client/types`.
- Produces:
  - From `svgSanitizer.ts`:
    - `type SvgSanitizeResult = { ok: true; svgHtml: string; title: string | null } | { ok: false; error: string }`
    - `sanitizeSvg(rawSvg: string, scopeId: string, theme?: AppTheme): SvgSanitizeResult`
    - `buildStandaloneSvgExport(sanitizedSvgHtml: string, theme: AppTheme): string` (resolves `var(--...)` CSS vars to concrete hex colors for standalone `.svg` / PNG export)
  - From `chartRenderer.ts`:
    - `type ChartType = 'bar' | 'horizontal_bar' | 'line' | 'area' | 'pie' | 'donut' | 'scatter' | 'radar'`
    - `interface ChartSeries { name: string; values?: number[]; points?: Array<{ x: number; y: number; label?: string }>; color?: string }`
    - `interface ChartSpec { chartType: ChartType; title?: string; subtitle?: string; xLabel?: string; yLabel?: string; unit?: string; labels?: string[]; series: ChartSeries[] }`
    - `type ChartRenderResult = { ok: true; svgHtml: string; title: string | null; chartType: ChartType } | { ok: false; error: string }`
    - `renderChartSpecToSvg(rawJson: string, scopeId: string, theme?: AppTheme): ChartRenderResult`
    - `extractVisualTitle(kind: 'svg' | 'chart', source: string): string | null`
  - From `tableParser.ts`:
    - `type TableAlign = 'left' | 'center' | 'right'`
    - `interface ParsedMarkdownTable { headers: string[]; alignments: TableAlign[]; rows: string[][] }`
    - `isMarkdownTable(md: string): boolean`
    - `parseMarkdownTable(md: string): ParsedMarkdownTable | null`
    - `tableToCsv(table: ParsedMarkdownTable): string`
    - `tableToMarkdown(table: ParsedMarkdownTable): string`

- [ ] **Step 1: Write the failing unit test suite in `web-canvas/src/living-editor/visual/visualEngines.test.ts`**

Create `web-canvas/src/living-editor/visual/visualEngines.test.ts` with `// @vitest-environment happy-dom` covering:
1. `sanitizeSvg`: strips `<script>`, `<foreignObject>`, `<image href="https://evil.example/x.png">`, `<style>@import url(https://evil);</style>`, `onload="..."`, `onclick="..."`, `href="javascript:alert(1)"`, external `<use href="https://evil#x">`, and `style="background:url(https://evil)"`; keeps valid geometry (`<path>`, `<circle>`, `<rect>`, `<text>`, `<marker>`, `<linearGradient>`, internal `<use href="#node1">`).
2. `sanitizeSvg`: strips ```` ```svg ```` fences, escapes bare `&` (e.g. `<text>A & B</text>`), derives `viewBox="0 0 400 200"` from `width="400" height="200"` when `viewBox` is absent, sets `role="img"`, and extracts `<title>`.
3. `sanitizeSvg`: namespaces `id="arrow"`, `marker-end="url(#arrow)"`, and `<use href="#arrow">` uniquely per `scopeId` (`blk_1` vs `blk_2` produce non-colliding IDs).
4. `sanitizeSvg`: normalizes unthemed `#000`/`black` fills/strokes to `var(--text-primary)` and removes full-bleed `#fff`/`white` background `<rect>` so dark mode renders legibly; returns `{ ok: false }` on non-SVG/empty input.
5. `renderChartSpecToSvg`: renders valid `<svg` output for all 8 `chartType` values (`bar`, `horizontal_bar`, `line`, `area`, `pie`, `donut`, `scatter`, `radar`), supports Vietnamese titles/labels and negative values, and returns `{ ok: false }` cleanly on malformed JSON, empty `series`, or unsupported `chartType`.
6. `parseMarkdownTable` / `isMarkdownTable` / `tableToCsv`: parses alignments (`:---`, `:---:`, `---:`), preserves `$|x - y|$`, `` `a | b` ``, and escaped `\|` inside cells without splitting columns, normalizes jagged rows, handles 2-column borderless pipe tables, escapes quotes/commas/newlines in `tableToCsv`, returns `false` for plain prose containing `|`, and completes in `< 20ms` on a 20,000-char adversarial pipe string.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun run test src/living-editor/visual/visualEngines.test.ts`
Expected: FAIL with missing module import errors for `svgSanitizer`, `chartRenderer`, `tableParser`.

- [ ] **Step 3: Implement `web-canvas/src/living-editor/visual/svgSanitizer.ts`**

Implement `sanitizeSvg(rawSvg, scopeId, theme)` and `buildStandaloneSvgExport(sanitizedSvgHtml, theme)`:
- Strip optional fenced wrapper ```` ```svg ... ``` ```` and extract `<svg ...>...</svg>`.
- Escape bare `&` (not followed by `#\d+;`, `#x[0-9a-fA-F]+;`, or `[a-zA-Z][\w-]*;`) before parsing with `DOMParser` (`image/svg+xml`).
- Walk DOM recursively keeping only the strict element allowlist (`svg`, `g`, `defs`, `title`, `desc`, `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `text`, `tspan`, `marker`, `linearGradient`, `radialGradient`, `stop`, `clipPath`, `pattern`, `mask`, `symbol`, `use`) and removing disallowed subtrees (`script`, `foreignObject`, `style`, `image`, `iframe`, `object`, `embed`, `a`, `animate*`, `set`, `audio`, `video`, `link`, `meta`).
- Filter attributes: drop `on*`, drop `style` if it contains `url(`, `@import`, `expression(`, or `javascript:`; allow `href`/`xlink:href` only on `<use>` when strictly matching `/^#[A-Za-z_][\w-]*$/`; allow `url(...)` in `fill`/`stroke`/`marker-*`/`clip-path`/`mask` only when matching `/^url\(#([A-Za-z_][\w-]*)\)$/`.
- Rewrite every `id` and matching `#id` / `url(#id)` inside the SVG using a sanitized prefix `vn_${scopeSlug}_`.
- Normalize pure black (`#000`, `#000000`, `black`) strokes/fills to `var(--text-primary)` and strip full-canvas solid `#fff`/`#ffffff`/`white` background `<rect>` at index 0.
- Ensure `viewBox`, `width="100%"`, `height="auto"`, `preserveAspectRatio="xMidYMid meet"`, `role="img"`, and extract `<title>` text. Verify at least one drawable shape/text element exists.

- [ ] **Step 4: Implement `web-canvas/src/living-editor/visual/chartRenderer.ts`**

Implement `renderChartSpecToSvg(rawJson, scopeId, theme)` and `extractVisualTitle(kind, source)`:
- Strip optional ```` ```json ```` / ```` ```chart ```` fences and `JSON.parse`; validate `chartType` in the 8 allowed types and `series.length >= 1`.
- Provide clean XML text escaping (`escapeXml`), nice tick calculation (`computeNiceTicks(minVal, maxVal, 5)`), and theme-aware 6-color accessible palette (`var(--chart-1)` .. `var(--chart-6)` with concrete fallbacks).
- Render dedicated SVG layout functions for: grouped vertical `bar`, `horizontal_bar`, `line` & `area` (polyline + area fill + data dots), `pie` & `donut` (arc paths + legend percentages), `scatter` (x/y numeric grid + labeled dots), and `radar` (concentric polygon grid + series polygons).
- Use `scopeId` to prefix any internal clipPath/gradient IDs. Keep `<svg viewBox="0 0 680 380" width="100%" height="auto" role="img">`.

- [ ] **Step 5: Implement `web-canvas/src/living-editor/visual/tableParser.ts`**

Implement `isMarkdownTable`, `parseMarkdownTable`, `tableToCsv`, `tableToMarkdown`:
- Implement a single-pass linear `splitTableRow(line: string): string[]` that tracks escape `\\`, inline code `` `...` ``, and inline math `$...$` so pipes inside `$|x|$`, `` `a | b` ``, or `\|` do not split columns.
- Validate delimiter row (`/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/`), extract alignments, require header + delimiter + ≥ 1 body row, pad/trim rows to `headers.length`.
- Implement RFC-4180 `tableToCsv` (quote cells containing `,`, `"`, `\n`, `\r` and double inner quotes).

- [ ] **Step 6: Run tests and verify they pass**

Run: `bun run test src/living-editor/visual/visualEngines.test.ts`
Expected: PASS (all SVG security, ID scoping, 8 chart types, and O(n) table parser tests green).

- [ ] **Step 7: Commit**

```bash
git add web-canvas/src/living-editor/visual/svgSanitizer.ts web-canvas/src/living-editor/visual/chartRenderer.ts web-canvas/src/living-editor/visual/tableParser.ts web-canvas/src/living-editor/visual/visualEngines.test.ts
git commit -m "feat(visual): add strict SVG sanitizer, deterministic chart renderer, and GFM table parser"
```

---

### Task 2: Rich Inline Formatting — `HighlightMark`, Extended Parser/Serializer, `RichInlineText`, `EditFormattingBar`, Tokens & Export

**Files:**
- Create: `web-canvas/src/living-editor/extensions/HighlightMark.ts`
- Create: `web-canvas/src/living-editor/visual/RichInlineText.tsx`
- Create: `web-canvas/src/living-editor/EditFormattingBar.tsx`
- Modify: `web-canvas/src/living-editor/sync/blockMapper.ts:1-280,390-420`
- Modify: `web-canvas/src/living-editor/LivingEditor.tsx:1-140,800-884`
- Modify: `web-canvas/src/living-editor/index.ts`
- Modify: `web-canvas/src/styles/tokens.css`
- Modify: `web-canvas/src/styles/editor.css`
- Modify: `web-canvas/src/ui-primitives/Icon.tsx`
- Modify: `web-canvas/src/bridge-client/live-browser/pcMediaAndExport.ts:520-560`
- Test: `web-canvas/src/living-editor/richFormatting.dom.test.tsx`

**Interfaces:**
- Consumes: `renderKatexSafe` from `../math/katexGate`, `parseInlineMarkdown` from `../sync/blockMapper`, UI primitives (`CustomButton`, `Icon`, `Popover`) from `../../ui-primitives`.
- Produces:
  - From `HighlightMark.ts`:
    - `type HighlightColor = 'amber' | 'blue' | 'green' | 'rose' | 'purple'`
    - `HIGHLIGHT_COLORS: readonly HighlightColor[]`
    - `HighlightMark` TipTap Mark extension (`name: 'highlight'`, attrs `{ color: HighlightColor }`, commands `setHighlight`, `toggleHighlight`, `unsetHighlight`).
  - From `RichInlineText.tsx`:
    - `RichInlineText({ text, className }: { text: string; className?: string })`: renders `parseInlineMarkdown(text)` output into React spans with bold, italic, underline, strike, `<mark class="vn-hl" data-hl-color="...">`, inline `<code>`, KaTeX inline math, and safe `http(s)` links.
  - From `EditFormattingBar.tsx`:
    - `EditFormattingBar({ editor }: { editor: Editor | null })`: compact sticky Edit-mode toolbar toggling Bold, Italic, Underline, Strike, and Highlight color picker (zero emojis, zero banned jargon).
  - From `Icon.tsx`: adds `'table' | 'bar-chart' | 'maximize' | 'download' | 'code' | 'highlighter' | 'bold' | 'italic' | 'underline' | 'strikethrough'` to `IconName`.

- [ ] **Step 1: Write the failing tests in `web-canvas/src/living-editor/richFormatting.dom.test.tsx`**

Create `web-canvas/src/living-editor/richFormatting.dom.test.tsx` (`// @vitest-environment happy-dom`) verifying:
1. `parseInlineMarkdown` parses `==key term==` (`color: 'amber'`), `==[blue]important==`, `==[green]formula==`, `==[rose]trap==`, `==[purple]concept==`, `<mark>legacy mark</mark>` (`color: 'amber'`), `~~old~~` (`strike`), `<u>note</u>` (`underline`), and nested `==**bold highlight**==` cleanly.
2. `parseInlineMarkdown` runs in `< 20ms` on adversarial inputs (`'=='.repeat(10_000)` and `'~~'.repeat(10_000)`).
3. TipTap round-trip: `createLivingEditor` with a paragraph containing `**bold**`, `*italic*`, `==highlight==`, `==[blue]blue==`, `~~strike~~`, `<u>under</u>`, `` `code` ``, `$x^2$`, and `[Docs](https://example.com)` renders `<mark class="vn-hl" data-hl-color="amber">` and `<mark class="vn-hl" data-hl-color="blue">`, and `extractBlockContentMd` serializes back accurately preserving every mark!
4. `RichInlineText` renders `==[green]O(n)==`, `~~wrong~~`, `<u>key</u>`, `*em*`, `**strong**`, `$f(n)$`, and rejects `javascript:` links (renders plain text instead of `<a href="javascript:...">`).
5. `LivingEditor` renders `EditFormattingBar` when `mode="edit"` and hides it when `mode="live"`; clicking Highlight/Bold buttons toggles marks on selection without error.
6. `exportPcLectureMarkdown` normalizes `==[blue]term==` → `==term==` while keeping `==plain==`, `**bold**`, `~~strike~~`, `<u>u</u>` intact.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun run test src/living-editor/richFormatting.dom.test.tsx`
Expected: FAIL (missing `HighlightMark`, `RichInlineText`, `EditFormattingBar`, and unparsed `==...==`/`~~...~~`/`<u>...</u>`).

- [ ] **Step 3: Add semantic highlight & chart tokens to `tokens.css`, styles to `editor.css`, and icons to `Icon.tsx`**

- In [tokens.css](file:///e:/Projects/VoiceNote/web-canvas/src/styles/tokens.css): add light & dark `--hl-amber-bg`, `--hl-amber-border`, `--hl-blue-bg`, `--hl-blue-border`, `--hl-green-bg`, `--hl-green-border`, `--hl-rose-bg`, `--hl-rose-border`, `--hl-purple-bg`, `--hl-purple-border`, plus `--chart-1`..`--chart-6` accessible WCAG AA series colors.
- In [editor.css](file:///e:/Projects/VoiceNote/web-canvas/src/styles/editor.css): add `.vn-hl` (padding `1px 4px`, border-radius `4px`, bottom border accent per `data-hl-color`), `del`/`s` strikethrough, `u` underline styling, and `.vn-edit-toolbar` sticky toolbar styles.
- In [Icon.tsx](file:///e:/Projects/VoiceNote/web-canvas/src/ui-primitives/Icon.tsx): add stroke SVG paths for `'table' | 'bar-chart' | 'maximize' | 'download' | 'code' | 'highlighter' | 'bold' | 'italic' | 'underline' | 'strikethrough'`.

- [ ] **Step 4: Implement `HighlightMark.ts`, extend `blockMapper.ts`, implement `RichInlineText.tsx` and `EditFormattingBar.tsx`, wire into `LivingEditor.tsx` and `pcMediaAndExport.ts`**

- Create `HighlightMark.ts` (`name: 'highlight'`, parses `mark[data-hl-color]` and `mark`, renders `['mark', mergeAttributes({ class: 'vn-hl', 'data-hl-color': color }), 0]`, adds `Mod-Shift-h` shortcut).
- Update [blockMapper.ts](file:///e:/Projects/VoiceNote/web-canvas/src/living-editor/sync/blockMapper.ts):
  - Extend `INLINE_SIMPLE_TOKEN_RE` (linear non-backtracking branches) for `==(?:\[(amber|blue|green|rose|purple)\])?[^=\n]+==`, `<mark>[^<\n]+<\/mark>`, `~~[^~\n]+~~`, `<u>[^<\n]+<\/u>`.
  - Update `pushSimpleToken` and `serializeProseMirrorInline` to parse and round-trip `highlight` (`color`), `strike`, and `underline` marks.
- Create `RichInlineText.tsx` rendering `JSONContent[]` from `parseInlineMarkdown` safely (only `http://` and `https://` allowed on `<a href>`).
- Create `EditFormattingBar.tsx` using `CustomButton`, `Popover`, `Icon` (accessible labels: `"Bold"`, `"Italic"`, `"Underline"`, `"Strikethrough"`, `"Highlight"`).
- Wire `HighlightMark` into `buildLivingEditorExtensions` and mount `<EditFormattingBar editor={editor} />` inside `LivingEditor` when `mode === 'edit'`; export new helpers from [index.ts](file:///e:/Projects/VoiceNote/web-canvas/src/living-editor/index.ts).
- Update `exportPcLectureMarkdown` in [pcMediaAndExport.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/pcMediaAndExport.ts) to normalize `==\[(amber|blue|green|rose|purple)\]([^=\n]+)==` → `==$2==` on non-code/non-math blocks.

- [ ] **Step 5: Run tests (new + existing editor & UX audit tests)**

Run: `bun run test src/living-editor/richFormatting.dom.test.tsx src/living-editor/editorSchema.test.ts src/living-editor/livingEditor.dom.test.tsx src/workspace-views/uxAudit.test.ts`
Expected: PASS (0 failures, 0 console warnings).

- [ ] **Step 6: Commit**

```bash
git add web-canvas/src/living-editor/extensions/HighlightMark.ts web-canvas/src/living-editor/visual/RichInlineText.tsx web-canvas/src/living-editor/EditFormattingBar.tsx web-canvas/src/living-editor/sync/blockMapper.ts web-canvas/src/living-editor/LivingEditor.tsx web-canvas/src/living-editor/index.ts web-canvas/src/styles/tokens.css web-canvas/src/styles/editor.css web-canvas/src/ui-primitives/Icon.tsx web-canvas/src/bridge-client/live-browser/pcMediaAndExport.ts web-canvas/src/living-editor/richFormatting.dom.test.tsx
git commit -m "feat(editor): add semantic inline highlights, strikethrough, underline, and edit formatting bar"
```

---

### Task 3: Interactive `TableBlockNode` & `VisualBlockNode` (SVG/Chart Studio Card) in `LivingEditor`

**Files:**
- Create: `web-canvas/src/living-editor/extensions/TableBlockNode.tsx`
- Create: `web-canvas/src/living-editor/extensions/VisualBlockNode.tsx`
- Modify: `web-canvas/src/living-editor/code/shikiHighlighter.ts` (add `xml` and `json` Shiki grammars)
- Modify: `web-canvas/src/living-editor/extensions/blockSchema.ts:6-17` (add `'tableBlock'`, `'visualBlock'`)
- Modify: `web-canvas/src/living-editor/sync/blockMapper.ts:300-460` (route GFM tables & `svg`/`chart` blocks bidirectionally)
- Modify: `web-canvas/src/living-editor/LivingEditor.tsx:1-130` (register `TableBlockNode`, `VisualBlockNode`)
- Modify: `web-canvas/src/styles/editor.css` (table card, visual studio card, lightbox styles)
- Test: `web-canvas/src/living-editor/visualBlocks.dom.test.tsx`

**Interfaces:**
- Consumes: `parseMarkdownTable`, `isMarkdownTable`, `tableToCsv` (Task 1); `sanitizeSvg`, `buildStandaloneSvgExport` (Task 1); `renderChartSpecToSvg`, `extractVisualTitle` (Task 1); `RichInlineText` (Task 2); `highlightCodeSync` from `../code/shikiHighlighter`; `CustomButton`, `CustomDialog`, `CustomTextarea`, `Icon`, `Popover`, `SegmentedControl` from `../../ui-primitives`.
- Produces:
  - `TableBlockNode` (`name: 'tableBlock'`, atom block node, attrs `{ markdown: string }`, options `{ onSeekAudio, onEditBlock }`).
  - `VisualBlockNode` (`name: 'visualBlock'`, atom block node, attrs `{ kind: 'svg' | 'chart'; source: string }`, options `{ onSeekAudio, getTheme, onEditBlock }`).

- [ ] **Step 1: Write the failing DOM test suite in `web-canvas/src/living-editor/visualBlocks.dom.test.tsx`**

Create `web-canvas/src/living-editor/visualBlocks.dom.test.tsx` (`// @vitest-environment happy-dom`) testing:
1. A `paragraph` block with a GFM pipe table renders as `tableBlock` inside `LivingEditor` with `<thead>`/`<tbody>`, column alignments (`text-align: center/right`), KaTeX inline math (`$f(n)$`) and `<mark class="vn-hl">` inside cells, timestamp chip seek callback, Copy CSV button (copies RFC-4180 CSV), Copy Markdown button, and Edit popover updating via `onEditBlock({ blockId, type: 'paragraph', contentMd, codeLang: null })`.
2. A `code` block with `codeLang: 'svg'` renders as `visualBlock` showing sanitized SVG (XSS `<script>`/`onload` stripped), Visual/Code toggle switching to Shiki-highlighted XML source, Expand button opening `CustomDialog` lightbox with zoom controls (`100%`, `125%`, `150%`, `200%`), Copy button, Download SVG button, and Edit mode popover saving back as `type: 'code', codeLang: 'svg'`.
3. Two `svg` blocks in the same editor both defining `<marker id="arrow">` render distinct scoped IDs in the DOM without collision.
4. A `code` block with `codeLang: 'chart'` renders a deterministic bar/line chart SVG via `renderChartSpecToSvg`; malformed JSON or malformed SVG displays a clean fallback state with a button to inspect/edit source (no throw).
5. `extractBlockContentMd` round-trips `tableBlock` → `{ type: 'paragraph', codeLang: null }` and `visualBlock` → `{ type: 'code', codeLang: 'svg' | 'chart' }`, and plain non-table `paragraph` and `codeLang: 'python'` blocks are completely unaffected.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun run test src/living-editor/visualBlocks.dom.test.tsx`
Expected: FAIL (missing `TableBlockNode`, `VisualBlockNode`, and unrouted `blockMapper` types).

- [ ] **Step 3: Add `xml` and `json` to `shikiHighlighter.ts` and register `tableBlock` & `visualBlock` in `blockSchema.ts` + `blockMapper.ts`**

- In [shikiHighlighter.ts](file:///e:/Projects/VoiceNote/web-canvas/src/living-editor/code/shikiHighlighter.ts): import `json` (`shiki/langs/json.mjs`) and `xml` (`shiki/langs/xml.mjs`), register them in `highlighter` langs, add `'svg': 'xml'`, `'chart': 'json'`, `'xml': 'xml'`, `'json': 'json'` in highlighting lookup (keeping `SUPPORTED_CODE_LANGUAGES` focused or adding `xml`/`json` cleanly without breaking `editorSchema.test.ts`!).
- In [blockSchema.ts](file:///e:/Projects/VoiceNote/web-canvas/src/living-editor/extensions/blockSchema.ts): append `'tableBlock'`, `'visualBlock'` to `BLOCK_SCHEMA_TYPES`.
- In [blockMapper.ts](file:///e:/Projects/VoiceNote/web-canvas/src/living-editor/sync/blockMapper.ts):
  - In `blockToTipTapNode`: for `case 'paragraph'`, if `isMarkdownTable(block.contentMd)` return `{ type: 'tableBlock', attrs: { ...metaAttrs, markdown: block.contentMd } }`; for `case 'code'`, if `block.codeLang === 'svg' || block.codeLang === 'chart'` return `{ type: 'visualBlock', attrs: { ...metaAttrs, kind: block.codeLang, source: block.contentMd } }`.
  - In `extractBlockContentMd`: handle `case 'tableBlock'` and `case 'visualBlock'`.

- [ ] **Step 4: Implement `TableBlockNode.tsx`, `VisualBlockNode.tsx`, styles in `editor.css`, and register in `LivingEditor.tsx`**

- Build `TableBlockNode.tsx` using `createBlockIdGuardedNodeView` + `stopInteractiveNodeViewEvent`, `RichInlineText`, `Popover`, `CustomButton`, `CustomTextarea`, `Icon`.
- Build `VisualBlockNode.tsx` using `createBlockIdGuardedNodeView` + `stopInteractiveNodeViewEvent`, `useEditorTheme`, `useEditorEditable`, `sanitizeSvg`, `buildStandaloneSvgExport`, `renderChartSpecToSvg`, `extractVisualTitle`, `highlightCodeSync`, `CustomDialog` (zoom lightbox with `100%..200%` scale + Download SVG + Download PNG via offscreen canvas at 2× DPR), `SegmentedControl` (`Visual` / `Code`), and Edit `Popover` with live preview.
- Register both nodes in `buildLivingEditorExtensions` inside [LivingEditor.tsx](file:///e:/Projects/VoiceNote/web-canvas/src/living-editor/LivingEditor.tsx).
- Add clean responsive `.vn-table-card`, `.vn-table`, `.vn-visual-card`, `.vn-svg-stage`, and lightbox CSS in [editor.css](file:///e:/Projects/VoiceNote/web-canvas/src/styles/editor.css).

- [ ] **Step 5: Run tests and UX audit**

Run: `bun run test src/living-editor/visualBlocks.dom.test.tsx src/living-editor/editorSchema.test.ts src/living-editor/livingEditor.dom.test.tsx src/workspace-views/uxAudit.test.ts`
Expected: PASS (all green, zero UX violations).

- [ ] **Step 6: Commit**

```bash
git add web-canvas/src/living-editor/extensions/TableBlockNode.tsx web-canvas/src/living-editor/extensions/VisualBlockNode.tsx web-canvas/src/living-editor/code/shikiHighlighter.ts web-canvas/src/living-editor/extensions/blockSchema.ts web-canvas/src/living-editor/sync/blockMapper.ts web-canvas/src/living-editor/LivingEditor.tsx web-canvas/src/styles/editor.css web-canvas/src/living-editor/visualBlocks.dom.test.tsx
git commit -m "feat(editor): add interactive TableBlockNode and VisualBlockNode for SVG diagrams and charts"
```

---

### Task 4: Context Compaction, Block Aliasing, WAV Queue Coalescing & Balanced Capture Pace

**Files:**
- Create: `web-canvas/src/bridge-client/live-browser/pcContextOptimizer.ts`
- Modify: `web-canvas/src/bridge-client/live-browser/pcPromptRecipes.ts`
- Modify: `web-canvas/src/bridge-client/live-browser/pcAudioEngine.ts:120-260,355-375`
- Modify: `web-canvas/src/bridge-client/live-browser/pcAudioDsp.ts:607-628`
- Modify: `web-canvas/src/workspace-views/useStudioPreferences.ts`
- Modify: `web-canvas/src/workspace-views/SettingsDialog.tsx:113-166`
- Test: `web-canvas/src/bridge-client/live-browser/contextOptimization.test.ts`

**Interfaces:**
- Consumes: `NoteBlock`, `AppSettings` from `../types`; `ParsedAiOp` from `./pcAiPipeline`; `encodePcm16Wav` from `./pcAudioEngine`; `extractVisualTitle` from `../../living-editor/visual/chartRenderer`.
- Produces:
  - From `pcContextOptimizer.ts`:
    - `interface CompactLiveContextResult { userContext: string; openConstruct: boolean; openConstructTargetId: string | null; aliasToBlockId: Map<string, string> }`
    - `buildCompactLiveUserContext(blocks: NoteBlock[], recentTranscripts: string[], chunkStartMs: number, chunkEndMs: number, isOpenConstruct: (b: NoteBlock) => boolean, stitchOverlap: (prev: string, curr: string) => string): CompactLiveContextResult`
    - `resolveAliasedOps(ops: ParsedAiOp[], aliasToBlockId: ReadonlyMap<string, string>): ParsedAiOp[]`
    - `interface CoalescableWavChunk { lectureId: string; wavBytes: Uint8Array; startMs: number; endMs: number; retries: number }`
    - `coalesceQueuedWavChunks<T extends CoalescableWavChunk>(queue: T[], maxCombinedMs?: number): { merged: T; consumedCount: number }`
    - `buildCompactRefinerPayload(params: { slice: NoteBlock[]; sectionContext: Array<{ id: string; type: string; status: string; content_md: string }>; coverage?: { transcriptWindow: Array<{ start_ms: number; end_ms: number; verbatim_heard: string }>; potentiallyMissedFacts: string[] }; extraPayload?: Record<string, unknown>; stubStableVisuals?: boolean }): { payloadJson: string; stubbedIds: Set<string> }`
  - From `pcPromptRecipes.ts`:
    - `type CapturePace = 'balanced' | 'fast'` added to `NoteCapturePreferences` (default `'balanced'`).
  - From `pcAudioEngine.ts`:
    - `type VadCadence = 'responsive' | 'balanced'` added to `VadChunkSegmenterOptions` (`cadence?: VadCadence`, default `'responsive'` when called directly; `'balanced'` via `readStoredNotePreferences()` in `createRealBrowserAudioSession`).

- [ ] **Step 1: Write the failing unit tests in `web-canvas/src/bridge-client/live-browser/contextOptimization.test.ts`**

Create `web-canvas/src/bridge-client/live-browser/contextOptimization.test.ts` testing:
1. **Token reduction on the real 20-block A* lecture fixture:** compare `buildLiveSystemPrompt('') + buildCompactLiveUserContext(twentyBlocks, fiveTranscripts, 366656, 369664, ...)` character/estimated-token length against the prior baseline (~7,900 chars) → assert ≥ 55% reduction (combined prompt + user context ≤ 3,400 chars), assert `OUTLINE:` appears *before* `CLIP_WINDOW_MS:` (prefix-cache order), assert `RECENT_BLOCKS:` contains ≤ 8 blocks with `b1..b8` aliases, assert no raw `blk_1796...` ID appears in `userContext`, assert large `svg`/`chart` blocks (> 280 chars) are stubbed, and assert duplicate `RECENT_TRANSCRIPTS` are omitted when covered while `LAST_BOUNDARY_TAIL:` is preserved.
2. **`resolveAliasedOps`:** maps `targetId: 'b2'` → real `'blk_...'`, maps `afterId: 'b1'` → real `'blk_...'`, leaves valid raw `'blk_...'` IDs untouched, and leaves unknown `'b99'` safely unresolved without throwing.
3. **`coalesceQueuedWavChunks`:** given 3 valid 16kHz PCM16 WAV chunks for the same lecture spanning `[0..5000]`, `[4360..9500]`, `[8860..14000]` (640ms overlap each), returns `consumedCount: 3`, merged `[0..14000]`, valid RIFF WAV header, and exact non-duplicated PCM sample count (~14.0s * 16000 samples, NOT 15.28s!); stops merging before exceeding `maxCombinedMs = 20_000`; stops at a different `lectureId` or `retries > 0`; leaves synthetic test chunks (`wavBytes.byteLength <= 44`) unmerged (`consumedCount: 1`).
4. **`buildCompactRefinerPayload`:** strips null `code_lang`/`callout_kind` and omits `audio_start_ms`/`audio_end_ms`, stubs stable `svg`/`chart` blocks > 450 chars and returns their IDs in `stubbedIds`, while keeping `draft` visuals unstubbed and keeping real `id` strings for CAS compatibility.
5. **`VadChunkSegmenter` with `cadence: 'balanced'`:** does NOT cut at `3.6s` + `420ms` pause (unlike `'responsive'`), cuts cleanly at `>= 7.5s` + `560ms` pause, cuts short utterances (`1.2s`, `450ms` voiced) only after `1.4s` silence (not `780ms`), and hard-cuts at `15_000ms` with `600..640ms` overlap.
6. **Prompt contracts:** lean Pass 1 prompt stays ≤ 2,300 chars while passing every keyword check (`conversational`, no `non-lecture chatter`, `action item`, `decision`, `640`, `machine learning`, `update_block` + `RECENT_BLOCKS`, no-phonetic-transliteration, `==highlight==`, NO SVG/chart instructions); Pass 2 & Pass 3 prompts instruct GFM tables, `svg` (single-quote attributes, `viewBox`), `chart` JSON, and semantic `==highlight==`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun run test src/bridge-client/live-browser/contextOptimization.test.ts`
Expected: FAIL (missing `pcContextOptimizer.ts`, missing `cadence` option, oversized Pass 1 prompt).

- [ ] **Step 3: Implement `web-canvas/src/bridge-client/live-browser/pcContextOptimizer.ts`**

Implement `buildCompactLiveUserContext`, `resolveAliasedOps`, `coalesceQueuedWavChunks`, and `buildCompactRefinerPayload` matching the exact interfaces above:
- In `buildCompactLiveUserContext`:
  - Order sections strictly: `OUTLINE:` (last 10 headings, `h2: Title` without IDs) → `RECENT_BLOCKS:` (last ≤ 8 active blocks: trailing drafts up to 6 + up to 2 preceding stable blocks, always including `openConstructTargetId`, formatted `[bN type ...]` omitting default `draft`, stubbing visual/table/code blocks > 280 chars unless `openConstructTargetId`) → `LAST_BOUNDARY_TAIL: "..."` (last 90 chars) + optional `RECENT_TRANSCRIPTS:` (max 1 item ≤ 220 chars *only* if the last transcript is not already substantially represented in the last 2 recent blocks) → volatile tail (`ACOUSTIC_OVERLAP_MS: 640`, `CLIP_WINDOW_MS: start..end`, `open_construct: ...`, `open_construct_target_id: bN`).
- In `coalesceQueuedWavChunks`:
  - Verify valid 44-byte RIFF/WAVE 16kHz mono 16-bit PCM header before decoding `Int16Array` samples; trim `overlapSamples = Math.min(nextSamples.length, Math.round(Math.max(0, prev.endMs - next.startMs) * 16))` from each subsequent chunk, concatenate into `Float32Array`, and encode with `encodePcm16Wav`.

- [ ] **Step 4: Update `pcPromptRecipes.ts`, `pcAudioEngine.ts`, `pcAudioDsp.ts`, `useStudioPreferences.ts`, and `SettingsDialog.tsx`**

- In [pcPromptRecipes.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/pcPromptRecipes.ts):
  - Add `CapturePace = 'balanced' | 'fast'` to `NoteCapturePreferences` (`DEFAULT_NOTE_PREFERENCES.capturePace = 'balanced'`, read & validate in `readStoredNotePreferences`).
  - Tighten `buildLiveSystemPrompt` to ~1,750–2,050 chars (~460–520 tokens), adding inline `==highlight==`, `~~strike~~`, `<u>underline</u>`, short block alias ID instructions (`b1`, `b2`...), grouped coherent bullets, and keeping all regression terms intact.
  - Enhance `buildConsolidationSystemPrompt` and `buildMasterReviewSystemPrompt` with crisp Rich Visual Synthesis directives (GFM Markdown tables, `code_lang: "svg"` with single-quoted attrs + `viewBox` + semantic colors, `code_lang: "chart"` declarative JSON schema, purposeful `==highlight==`, strict no-fabricated-data rule).
- In [pcAudioEngine.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/pcAudioEngine.ts):
  - Add `cadence?: 'responsive' | 'balanced'` to `VadChunkSegmenterOptions` (default `'responsive'` for direct construction; `'balanced'` thresholds: fast-first `>= 3200ms / 1100ms voiced / 450ms pause / 6000ms re-arm`, steady `>= 7500ms` with `560/420/320ms` pauses, short utterance `>= 1100ms / 380ms voiced / 1400ms pause`, hard cut `15_000ms`).
  - Read `readStoredNotePreferences().capturePace` in `createRealBrowserAudioSession` (`capturePace === 'fast' ? 'responsive' : 'balanced'`).
- In [pcAudioDsp.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/pcAudioDsp.ts): pass `cadence: 'balanced'` to `new VadChunkSegmenter(...)` inside `slicePcmIntoOverlappingSpeechChunks`.
- In [useStudioPreferences.ts](file:///e:/Projects/VoiceNote/web-canvas/src/workspace-views/useStudioPreferences.ts) & [SettingsDialog.tsx](file:///e:/Projects/VoiceNote/web-canvas/src/workspace-views/SettingsDialog.tsx): persist `capturePace` (default `'balanced'`) and render a clean `SegmentedControl<CapturePace>` under Audio labeled **Capture pace** (`Balanced` / `Fast`) with helper `"Balanced reduces redundant updates during long talks"` (zero banned jargon!).

- [ ] **Step 5: Run tests (new + all existing audio/prompt/settings/UX tests)**

Run: `bun run test src/bridge-client/live-browser/contextOptimization.test.ts src/bridge-client/live-browser/selfHealingSynthesis.test.ts src/bridge-client/live-browser/bilingualRealtime.test.ts src/bridge-client/live-browser/studioQuality.test.ts src/workspace-views/noteStyleAndReviewUi.dom.test.tsx src/workspace-views/uxAudit.test.ts`
Expected: PASS (all green).

- [ ] **Step 6: Commit**

```bash
git add web-canvas/src/bridge-client/live-browser/pcContextOptimizer.ts web-canvas/src/bridge-client/live-browser/pcPromptRecipes.ts web-canvas/src/bridge-client/live-browser/pcAudioEngine.ts web-canvas/src/bridge-client/live-browser/pcAudioDsp.ts web-canvas/src/workspace-views/useStudioPreferences.ts web-canvas/src/workspace-views/SettingsDialog.tsx web-canvas/src/bridge-client/live-browser/contextOptimization.test.ts
git commit -m "feat(pipeline): add prefix-cache context compaction, block aliasing, WAV coalescing, and balanced capture pace"
```

---

### Task 5: Wire Pipeline Integration — `pcAiPipeline`, `browserLiveAdapter` Filler-Leak Fix & Coalescing, `pcLectureRefiner` Compaction

**Files:**
- Modify: `web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts:89-175,319-423` *(must stay < 640 lines)*
- Modify: `web-canvas/src/bridge-client/live-browser/browserLiveAdapter.ts:440-575` *(must stay < 645 lines)*
- Modify: `web-canvas/src/bridge-client/live-browser/pcLectureRefiner.ts:85-130,150-232` *(must stay < 380 lines)*
- Modify: `web-canvas/src/bridge-client/live-browser/liveBrowser.test.ts:352-438`
- Test: `web-canvas/src/bridge-client/live-browser/contextOptimization.test.ts` (append integration tests)

**Interfaces:**
- Consumes: `buildCompactLiveUserContext`, `resolveAliasedOps`, `coalesceQueuedWavChunks`, `buildCompactRefinerPayload` from `./pcContextOptimizer`.
- Produces:
  - `buildLiveUserContext(...)` in `pcAiPipeline.ts` now returns `{ userContext, openConstruct, openConstructTargetId, aliasToBlockId }`.
  - `parseAiPatchJson(...)` normalizes AI aliases: `type: "table" | "markdown_table"` → `'paragraph'`; `type: "svg" | "diagram" | "visual" | "flowchart" | "graph"` → `'code'` with default `codeLang: 'svg'` (or `'chart'` if content is chart JSON); `type: "chart"` → `'code'` with default `codeLang: 'chart'` (or `'svg'` if content starts with `<svg`).
  - `BrowserLiveAdapter` coalesces backlogged WAV chunks before each live API request, maps short aliases back to real block IDs, honors `no_lecture_content: true` strictly (zero draft blocks & zero `FactCoverageLedger` pollution), enforces `minDrafts = 3` idle silence Pass 2 floor, and applies a `25s` cooldown on end-of-drain opportunistic Pass 2.
  - `pcLectureRefiner` uses `buildCompactRefinerPayload` and excludes `stubbedIds` from `expectedRevisions` so Pass 2 never overwrites a full stable SVG/chart with its stub.

- [ ] **Step 1: Add failing pipeline integration tests to `contextOptimization.test.ts` and update `liveBrowser.test.ts:352-438`**

Append integration tests to `web-canvas/src/bridge-client/live-browser/contextOptimization.test.ts`:
1. `parseAiPatchJson` normalizes `"type": "table"` → `type: 'paragraph'`, `"type": "svg"` / `"diagram"` → `type: 'code', codeLang: 'svg'`, and `"type": "chart"` → `type: 'code', codeLang: 'chart'`; `isOpenConstructBlock` returns `false` for complete `<svg>...</svg>` and valid chart JSON.
2. `BrowserLiveAdapter` queue coalescing: enqueue 3 valid 16kHz PCM16 WAV chunks while chunk 1 is gated; verify chunks 2 & 3 merge into ONE `completeAudioChunk` call (2 total calls instead of 3!).
3. `BrowserLiveAdapter` alias round-trip: chunk 1 creates a draft block; chunk 2 receives `[b1 ...]` in `userContext` and returns `update_block` with `target_id: "b1"` → updates the real `blk_...` block in store!
4. `BrowserLiveAdapter` strict `no_lecture_content: true` policy: chunk returning `verbatim_heard: "Thì đấy là cái giải về thuật toán A*."`, `no_lecture_content: true`, `ops: []` (9 words) emits **0** `ApplyPatchOps` and **0** `FactCoverageLedger` entries, while `no_lecture_content: false, ops: []` with ≥ 5 words still creates a draft paragraph fallback.
5. `BrowserLiveAdapter` idle silence floor (`< 3` drafts skips idle Pass 2) and end-of-drain `25s` cooldown.
6. `runWindowedConsolidation` with a large `> 450`-char `stable` SVG block in lookback: stubs the SVG in the sent payload and rejects an AI `update_block` trying to overwrite that stubbed visual ID with stub text.

Update [liveBrowser.test.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/liveBrowser.test.ts#L352-L438) per user decision (§4.4 A): verify `no_lecture_content: true` emits 0 blocks (even for ≥ 5 words) while `no_lecture_content: false, ops: []` rescues a substantive spoken sentence into a draft paragraph.

- [ ] **Step 2: Run tests to verify the new integration assertions fail**

Run: `bun run test src/bridge-client/live-browser/contextOptimization.test.ts src/bridge-client/live-browser/liveBrowser.test.ts`
Expected: FAIL on alias mapping, WAV coalescing, `no_lecture_content: true` suppression, and visual stub CAS exclusion.

- [ ] **Step 3: Wire `pcAiPipeline.ts`, `browserLiveAdapter.ts`, and `pcLectureRefiner.ts` (strictly preserving line ceilings)**

- In [pcAiPipeline.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts):
  - Replace the body of `buildLiveUserContext` with a delegation call to `buildCompactLiveUserContext(...)` from `./pcContextOptimizer` (this shrinks `pcAiPipeline.ts` by ~40 lines!).
  - Re-export `resolveAliasedOps` from `./pcContextOptimizer`.
  - Extend `BLOCK_TYPE_MAP`, `CODE_LANG_ALIASES`, `parseAiPatchJson` (inferring `codeLang: 'svg' | 'chart'` from raw visual type alias or `<svg` / JSON content), and `isOpenConstructBlock` (return `false` for complete `svg` containing `</svg>` and valid `chart` JSON).
- In [browserLiveAdapter.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/browserLiveAdapter.ts):
  - Add `private lastConsolidationAtMs = 0;` field.
  - In `runDrainLoop`:
    - Call `const { merged: chunk, consumedCount } = coalesceQueuedWavChunks(this.chunkQueue);` at loop head and `this.chunkQueue.splice(0, consumedCount)` on success (and on 3rd retry failure).
    - Resolve aliases via `resolveAliasedOps(parsed.ops, ctx.aliasToBlockId)` before `sanitizeAiOps`.
    - Only call `this.coverageLedger.recordSegment(...)` when `!parsed.noLectureContent`.
    - Change fallback branch from `} else {` to `} else if (!parsed.noLectureContent) {`.
    - On `onIdleSilence` & deferred idle consolidation: pass `minDrafts = 3` instead of `2`.
    - On end-of-drain opportunistic Pass 2: skip if `Date.now() - this.lastConsolidationAtMs < 25_000` and draft count `< 8`. Update `this.lastConsolidationAtMs = Date.now()` whenever Pass 2 runs.
  - Ensure `browserLiveAdapter.ts` remains **strictly `< 645` lines**.
- In [pcLectureRefiner.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/pcLectureRefiner.ts):
  - Call `buildCompactRefinerPayload` inside `consolidateSlice` (passing `stubStableVisuals: !extraPayload?.global_session_overview`), and remove every ID in `stubbedIds` from `expectedRevisions` before `filterCasSafeOps`.
  - Also pass `resolveAliasedOps(parsed.ops, ctx.aliasToBlockId)` inside `rebuildLectureFromSavedAudio`.
  - Ensure `pcLectureRefiner.ts` remains **strictly `< 380` lines**.

- [ ] **Step 4: Run all `live-browser` tests including line-ceiling guard**

Run: `bun run test src/bridge-client/live-browser/`
Expected: PASS across ALL files (`contextOptimization.test.ts`, `liveBrowser.test.ts`, `liveStreamCoverage.test.ts`, `selfHealingSynthesis.test.ts`, `bilingualRealtime.test.ts`, `studioQuality.test.ts`), including line-ceiling checks!

- [ ] **Step 5: Commit**

```bash
git add web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts web-canvas/src/bridge-client/live-browser/browserLiveAdapter.ts web-canvas/src/bridge-client/live-browser/pcLectureRefiner.ts web-canvas/src/bridge-client/live-browser/liveBrowser.test.ts web-canvas/src/bridge-client/live-browser/contextOptimization.test.ts
git commit -m "feat(pipeline): wire context compaction, WAV queue coalescing, filler suppression, and visual stub CAS"
```

---

### Task 6: Ask AI Rich Rendering & Whole-Note Visual Guard + Full Project Verification

**Files:**
- Modify: `web-canvas/src/bridge-client/live-browser/pcTutorChat.ts`
- Modify: `web-canvas/src/workspace-views/LectureAssistantPanel.tsx`
- Test: `web-canvas/src/workspace-views/qaVisualsAndGuard.dom.test.tsx`

**Interfaces:**
- Consumes: `sanitizeSvg` (Task 1), `renderChartSpecToSvg`, `extractVisualTitle` (Task 1), `parseMarkdownTable` (Task 1), `RichInlineText` (Task 2).
- Produces:
  - Extended `FormattedAnswerSegment` in `pcTutorChat.ts` (backward-compatible with existing `inlines`/`items` fields): adds `rawText?: string` on `heading`/`paragraph`, `rawItems?: string[]` on `bullets`/`numbered`, `{ kind: 'table'; table: ParsedMarkdownTable }`, and `{ kind: 'visual'; visualKind: 'svg' | 'chart'; source: string }`.
  - `isVisualEditRequest(question: string): boolean` in `pcTutorChat.ts` (detects explicit requests mentioning diagram/chart/svg/sơ đồ/biểu đồ/hình vẽ).
  - `buildTutorRequest(ctx: TutorPromptContext): { messages: TutorChatMessage[]; readOnlyVisualIds: Set<string> }` (while keeping `buildTutorMessages(ctx): TutorChatMessage[]` returning `buildTutorRequest(ctx).messages` for backward compatibility).

- [ ] **Step 1: Write the failing tests in `web-canvas/src/workspace-views/qaVisualsAndGuard.dom.test.tsx`**

Create `web-canvas/src/workspace-views/qaVisualsAndGuard.dom.test.tsx` (`// @vitest-environment happy-dom`) verifying:
1. `parseFormattedAnswerSegments` parses GFM pipe tables into `kind: 'table'`, fenced ```` ```svg ```` into `kind: 'visual' (visualKind: 'svg')`, and fenced ```` ```chart ```` into `kind: 'visual' (visualKind: 'chart')`, while keeping regular ```` ```python ```` as `kind: 'code'`.
2. `LectureAssistantPanel` renders Q&A answers containing `==highlight==`, `*italic*`, `~~strike~~`, GFM tables with `$math$`, sanitized SVG diagrams (stripping `<script>`), and deterministic Chart JSON SVGs; also shows `"Create visual summary"` starter button.
3. **Whole-note transform visual protection (User-decided):** On `"Translate to Vietnamese"` (`isWholeNoteTransformRequest`), `runLiveLectureQaTurn`:
   - Excludes ALL `svg`/`chart` blocks (even small `< 200`-char ones!) from whole-note edit batches and serializes them as `[Visual (svg, read-only): ...]`.
   - Deterministically rejects any LLM `update_block` / `append_lines` / `retract_block` targeting a read-only visual ID so the full SVG/chart block stays 100% intact while text blocks translate cleanly.
4. **Targeted visual edit validation:** When the user explicitly asks `"Cập nhật sơ đồ SVG để thêm cạnh A->G"` (`isVisualEditRequest === true`), full SVG source IS sent to the LLM; a valid updated SVG commits cleanly, while a broken/malformed SVG (`"not valid svg"`) is rejected by `sanitizeSvg` validation before mutating the block!

- [ ] **Step 2: Run test to verify it fails**

Run: `bun run test src/workspace-views/qaVisualsAndGuard.dom.test.tsx`
Expected: FAIL (missing table/visual segments, missing `readOnlyVisualIds` guard, missing visual validation).

- [ ] **Step 3: Update `pcTutorChat.ts` and `LectureAssistantPanel.tsx`**

- In [pcTutorChat.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/live-browser/pcTutorChat.ts):
  - Add `isVisualEditRequest(question)` and `isVisualBlock(b)` (`b.type === 'code' && (b.codeLang === 'svg' || b.codeLang === 'chart')`).
  - Add `buildTutorRequest(ctx)` (and have `buildTutorMessages(ctx)` return `buildTutorRequest(ctx).messages`):
    - Include concise visual/table/highlight guidance in the system prompt (prefer single-quoted SVG attrs, valid `ChartSpec` JSON, GFM tables, `==highlight==`).
    - When `isWholeNoteTransformRequest(ctx.question)` and `!isVisualEditRequest(ctx.question)`: stub **every** visual block as `[Visual (${b.codeLang}, read-only): ${extractVisualTitle(...) || 'diagram'}]` and add its `id` to `readOnlyVisualIds`.
    - When normal Q&A and `!isVisualEditRequest(ctx.question)`: stub visual blocks `> 600` chars and add their IDs to `readOnlyVisualIds`.
  - In `runLiveLectureQaTurn`: exclude `isVisualBlock(b)` from `shouldBatchTransform` slices when `!isVisualEditRequest(cleanQuestion)`.
  - In `applyExplicitAskOps(..., readOnlyVisualIds?: ReadonlySet<string>)`:
    - Filter out any op targeting an ID in `readOnlyVisualIds` (`update_block`, `append_lines`, `retract_block`).
    - Before committing any `update_block`/`append_block`/`insert_after` whose effective type is `code` with `codeLang === 'svg'` or `'chart'`, validate with `sanitizeSvg(contentMd, 'qa_check').ok` or `renderChartSpecToSvg(contentMd, 'qa_check').ok`; reject malformed visual ops so existing visuals are never corrupted.
  - Extend `parseFormattedAnswerSegments` to detect fenced `svg`/`chart` blocks (`kind: 'visual'`) and consecutive GFM pipe table lines (`kind: 'table'`) and store raw paragraph/heading/bullet text cleanly (or use `RichInlineText` directly in `LectureAssistantPanel`).
- In [LectureAssistantPanel.tsx](file:///e:/Projects/VoiceNote/web-canvas/src/workspace-views/LectureAssistantPanel.tsx):
  - Render inline spans with `RichInlineText` (so bold, italic, underline, strike, semantic highlight, code, KaTeX math, and safe links all render identically in chat!).
  - Render `seg.kind === 'table'` as a styled compact scrollable `<table>` with `RichInlineText` cells.
  - Render `seg.kind === 'visual'` using `sanitizeSvg` / `renderChartSpecToSvg` inside a clean visual preview container with a Copy Source button.
  - Add starter `{ label: 'Create visual summary', questionValue: 'Tạo bảng so sánh hoặc sơ đồ SVG minh họa các ý chính và mối liên hệ trong buổi này rồi chèn vào cuối ghi chú.' }` to `STARTER_QUESTIONS`.

- [ ] **Step 4: Run full project verification suite**

Run:
1. `bun run test`
2. `bun run typecheck`
3. `bun run build`

Expected:
- All Vitest test suites PASS (0 failures, including `uxAudit.test.ts`, `types.test.ts`, `liveStreamCoverage.test.ts`, `editorSchema.test.ts`, `qaAssistant.dom.test.tsx`, `interactiveAskAndSeek.dom.test.tsx`, and all 4 new test files).
- `typecheck` exits 0 with zero TypeScript errors.
- `build` exits 0 cleanly and mirrors bundle to `android-app/app/src/main/assets/web` and `dist`.

- [ ] **Step 5: Commit**

```bash
git add web-canvas/src/bridge-client/live-browser/pcTutorChat.ts web-canvas/src/workspace-views/LectureAssistantPanel.tsx web-canvas/src/workspace-views/qaVisualsAndGuard.dom.test.tsx
git commit -m "feat(qa): render rich tables, SVG diagrams, charts, and highlights in Ask AI with visual mutation guards"
```
