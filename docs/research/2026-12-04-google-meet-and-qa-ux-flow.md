# Google Meet Integration & Live/Post-Session Q&A UX Specification

**Date:** 2026-12-04  
**Scope:** Flow A (In-Session & Post-Session Study/Meeting Q&A), Flow B (Dual-Source `Microphone` vs `Online meeting` Audio Capture), and Flow C (`chrome-extension/` Manifest V3 Google Meet Side Panel Companion)  
**Target Codebases:** `web-canvas/` and `chrome-extension/` (Read-Only on `types.ts` and `android-app/`)

---

## 1. Competitive Research Synthesis

### 1.1 How Leading Tools Integrate with Google Meet (`meet.google.com`)

| Product | Audio & Transcript Capture Mechanism | In-Call & Post-Call UX Pattern | Key Takeaway for VoiceNote |
| :--- | :--- | :--- | :--- |
| **Granola** | **Bot-free dual-stream local capture**: records system/speaker output (remote meeting participants) + local microphone (the user) on-device without injecting a visible "Recorder Bot" participant into Google Meet. | Quiet human-first notepad during the call, paired with **Granola Chat** (live & post-meeting Q&A with 1-click starter prompts and timestamped citations back to spoken context). | Use browser-native `getDisplayMedia` (tab audio) + `getUserMedia` (local mic) mixed in WebAudio so VoiceNote records both remote speakers and the user **with zero call bots**. |
| **Claude in Chrome / Claude Meetings** | **Chrome Manifest V3 `chrome.sidePanel`** (`openPanelOnActionClick: true`) living quietly alongside the active `meet.google.com` tab so video tiles and shared slides are never occluded by modal overlays. | Persistent right-hand side panel (`360px–420px` wide) synced with the local workspace, allowing users to ask follow-up questions, verify formulas/decisions, or extract action items mid-call. | Host `http://127.0.0.1:5173/?live=1&meet=1` inside a responsive MV3 Side Panel (`< 1280px` compact layout) where `LectureHeader` exposes a 1-click `Ask` dialog and pre-selects `Online meeting` audio. |
| **Tactiq** | **Content script on `https://meet.google.com/*`** + `MutationObserver` watching Google Meet's live closed-caption DOM region for speaker-attributed lines. | Compact, non-intrusive docked companion pill on the Meet page (`Take Notes`) that opens the side panel on click and streams live speaker names + captions when Meet captions are enabled. | Inject a Minimalist Modern Flat `>= 44px` pill on active Meet calls to open the Side Panel via background service worker, plus an optional throttled caption observer for live speaker attribution. |

### 1.2 Browser-Native Dual-Stream Capture Findings (`getDisplayMedia` + `getUserMedia`)

1. **`video: true` is mandatory in `getDisplayMedia`**: Browsers throw a `TypeError` if `getDisplayMedia({ video: false, audio: true })` is called. Always request `video: true` alongside `audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, systemAudio: 'include' }` (with Chromium hints `selfBrowserSurface: 'exclude'` and `surfaceSwitching: 'include'`).
2. **Checking `"Share tab audio"`**: If the user shares a window/tab without checking *"Also share tab audio"*, `displayStream.getAudioTracks()` returns `[]`. Detect `displayStream.getAudioTracks().length === 0` immediately, stop all acquired video tracks, and surface a plain-English direction: `"Share a browser tab with audio enabled to capture your meeting."`
3. **Video track lifecycle**: Keeping the `displayStream` tracks alive until `session.stop()` (or stopping only unused video processing while stopping all tracks in `stop()`) keeps Chrome's native *"Sharing this tab"* indicator bar predictable and ensures users can stop sharing at any time. Attach an `ended` listener on the primary tab audio track so clicking Chrome's native *"Stop sharing"* button cleanly pauses/flushes the audio session instead of silently recording zeros.
4. **Acoustic echo prevention when mixing local mic**: Disable browser DSP on the clean digital tab stream (`echoCancellation: false, noiseSuppression: false`), while **enabling** `echoCancellation: true, noiseSuppression: true, autoGainControl: true` on the companion `getUserMedia` microphone stream so speaker bleed from laptop speakers into the user's mic does not echo. Mix both into `AudioContext` via unity/balanced `GainNode`s (`tabGain = 1.0`, `micGain = 0.95`) before feeding `buildStudioVoiceGraph`. If `getUserMedia` fails or no mic hardware is attached (e.g., desktop PC listening to an online lecture), continue recording cleanly with the tab audio stream alone.

---

## 2. Non-Negotiable UX, Visual & Zero-Jargon Contract

Every file in `web-canvas/src/{ui-primitives,living-editor,workspace-views}` and `chrome-extension/` is audited by static AST/regex tests (`uxAudit.test.ts`, `extension.test.mjs`) and Playwright runtime assertions (`assertPageZeroJargon`, `assertPageZeroEmojis`, `assertCustomControlsOnly`, `assertTouchTargets`, `assertLightDarkContrast`, `assertZeroLayoutAnimations`).

### 2.1 CRITICAL Jargon Traps (`tests/e2e/fixtures/lexicon/ux-rules.ts`)

Every pattern in `BANNED_JARGON_RULES` fails E2E if it appears in **any** visible chrome element (`header`, `aside`, `nav`, `button`, `label`, `[role="dialog"]`, `[role="status"]`, `[role="alert"]`) or **any** `aria-label`, `aria-valuetext`, `placeholder`, `title`, or `alt` attribute:

| Banned Word / Pattern in `ux-rules.ts` | Why Authors Accidentally Use It | MANDATORY Plain-English Replacement |
| :--- | :--- | :--- |
| **`Room`** (`/\bRoom\b/i` — line 35!) | Writing `"Room mic"` or `"Meeting room"` | **`"Microphone"`** (NEVER write `"Room"` anywhere in UI chrome!) |
| **`Bridge`** (`/\bBridge\b/i` — line 78!) | Writing `"Captions Bridge"` or `"Meet Bridge"` in extension UI | **`"Live captions"`** or **`"Google Meet Companion"`** |
| **`Draft` / `Drafts`** (`/\bDrafts?\b/i` — line 81!) | Starter prompt `"Draft summary"` or `"Draft follow-up"` | **`"Write follow-up"`** or **`"Summarize key points"`** |
| **`Stable`** (`/\bStable\b/i` — line 82!) | Connection badge `"Stable connection"` | **`"Connected"`** |
| **`Segment` / `Segments`** (`/\bSegments?\b/i` — line 39!) | `"Audio segment"` or `"Transcript segment"` | **`"Audio clip"`** or **`"Spoken line"`** |
| **`Chunk` / `Chunks`** (`/\bChunks?\b/i` — line 38!) | `"Processing chunks"` | **`"Syncing notes"`** |
| **`Buffer` / `Queue`** (`/\bBuffers?\b/i`, `/\bQueues?\b/i`) | `"Queued question"` or `"Buffering audio"` | **`"Waiting"`** or **`"Preparing audio"`** |
| **`Model` / `Token` / `Prompt` / `Context Window`** | `"Ask AI model"`, `"Quick prompts"`, `"Context window"` | **`"Ask"`**, **`"Suggested questions"`**, **`"Session notes"`** |
| **`Markdown` / `MD` / `KaTeX` / `LaTeX` / `Raw TeX`** | `"Supports Markdown and LaTeX math"` | **`"Supports formatted notes and math formulas"`** |
| **`Endpoint` / `Base URL` / `API Key` / `Latency` / `Timeout`** | Error messages like `"Request timeout"` or `"Check API Key"` | **`"Server took too long to respond."`** / **`"Check your access key."`** |
| **`JSON` / `Schema` / `Payload` / `Exception` / `401` / `HTTP 500`** | Raw error strings | Pass errors through `sanitizePlainError(...)` or fixed plain strings |

> **Isolation Rule for User/Lecture Content (`data-lecture-content="true"`)**:  
> In `LectureAssistantPanel.tsx`, attach `data-lecture-content="true"` on the wrapper around every rendered user question, assistant answer body, and citation snippet. `assertPageZeroJargon` explicitly strips `[data-lecture-content]` before scanning DOM chrome so computer science lecture terms inside answers (e.g., *"SQLite WAL"*, *"AST"*, *"Room"*) never trigger false-positive jargon failures.

### 2.2 Visual Token, Contrast & Control Rules

1. **Minimalist Modern Flat Design**:
   - **Zero CSS gradients**: Never use `linear-gradient(...)`, `radial-gradient(...)`, or `conic-gradient(...)` anywhere in JSX `style`, Tailwind classes (`bg-gradient-*`), `meet-content.css`, or `sidepanel.css`.
   - **Zero emojis**: Never use Unicode emojis or dingbats (`▶`, `🎙`, `🔴`, `✅`, `⚠️`, `⚡`, `✨`, `💬` are all banned by `BANNED_EMOJI_REGEX`). Use `<Icon name="..." />` stroke-1.5 SVG vectors exclusively.
   - **Sentence case & restrained typography**: No `UPPERCASE` tracked-out eyebrows, no `'WORD — fragment'` headers, and no `'→'` arrows appended to button labels.
2. **Verified Light & Dark Contrast (`>= 4.5:1` WCAG AA)**:
   - Use semantic CSS variables from `src/styles/tokens.css` (`var(--bg-canvas)`, `var(--bg-sidebar)`, `var(--bg-elevated)`, `var(--bg-subtle)`, `var(--text-primary)`, `var(--text-secondary)`, `var(--accent)`, `var(--accent-text)`, `var(--on-accent)`, `var(--accent-soft)`).
   - **CRITICAL CONTRAST RULE**: Never apply `color: var(--text-muted)` to direct text nodes placed on `var(--bg-subtle)` or `var(--bg-sidebar)` (`#6b7280` on `#f1f3f7` is `4.34:1`, which fails `assertLightDarkContrast`'s `4.5:1` threshold!). Use `var(--text-secondary)` (`#4b5563` in light = `6.79:1`, `#a1a9b8` in dark = `6.72:1`) or `var(--text-primary)` for all visible labels, helper text, timestamps, and empty states. Reserve `--text-muted` strictly for `placeholder:text-[var(--text-muted)]` on `<input>`/`<textarea>`.
3. **100% Custom Controls & Touch Targets (`>= 44x44px`, `>= 8px` Gap)**:
   - Zero native `<select>`, `<input type="checkbox">`, `<input type="range">`, or `window.alert/confirm/prompt`.
   - Every interactive `<button>`, `<input>`, `<textarea>`, `[role="radio"]`, and `[role="button"]` must render at `>= 44px` width and `>= 44px` height (`min-h-[44px] min-w-[44px]`).
   - Icon-only buttons must use `<CustomButton variant="icon" aria-label="...">` (`size-11 min-h-[44px] min-w-[44px]`).
   - Maintain `gap-2` (`8px`) or `gap-3` (`12px`) between adjacent buttons (especially around `Pause`/`Resume` and `End` in `LectureHeader`).
4. **Layout-Safe Motion**:
   - Never use `transition-all` or animate `width`, `height`, `top`, `left`, `margin`, or `padding` (`assertZeroLayoutAnimations` fails on any non-zero transition duration for layout properties). Use `transition-colors`, `transition-opacity`, or `transition-transform` (`duration-150 ease-out`) only.

---

## 3. Deep-Module Architecture & Seam Placement (`codebase-design`)

### 3.1 Preserving the `types.ts` Wire Seam

`web-canvas/src/bridge-client/types.ts` defines the strict Android Kotlin WebMessagePort wire contract (8 `KotlinToWeb` + 23 `WebToKotlin` messages verified by `contract.spec.ts`) and **must not be edited**.

Following the existing `polishLecture` / `rebuildLectureFromAudio` pattern in `web-canvas/src/bridge-client/transport.ts`, place Q&A and Meeting Capture behind optional methods on the **`TransportPort` seam**:

```ts
// web-canvas/src/bridge-client/transport.ts
import type { KotlinToWebMessage, WebToKotlinMessage } from './types';

export type AudioCaptureMode = 'mic' | 'meeting';

export interface QaCitation {
  label: string;          // e.g. "01:35"
  blockId?: string | null;
  audioStartMs?: number | null;
}

export interface QaTurn {
  id: string;
  lectureId: string;
  role: 'user' | 'assistant';
  contentMd: string;
  createdAt: number;
  citations?: readonly QaCitation[];
}

export interface TransportPort {
  send(message: WebToKotlinMessage): void;
  subscribe(listener: (message: KotlinToWebMessage) => void): () => void;
  start?(): void;
  dispose?(): void;
  polishLecture?(lectureId: string): Promise<boolean>;
  rebuildLectureFromAudio?(lectureId: string): Promise<boolean>;

  // Flow A: In-Session & Post-Session Q&A Seam
  supportsLectureQa?(): boolean;
  getLectureQaTurns?(lectureId: string): QaTurn[];
  askLectureQuestion?(lectureId: string, question: string): Promise<QaTurn[]>;
  clearLectureQa?(lectureId: string): void;

  // Flow B: Dual-Source Capture Mode Seam ('mic' | 'meeting')
  supportsMeetingAudio?(): boolean;
  getCaptureMode?(): AudioCaptureMode;
  setCaptureMode?(mode: AudioCaptureMode): void;
}
```

### 3.2 `NativeBridge` State & Methods (`nativeBridge.ts`)

Extend `BridgeState` in `nativeBridge.ts` with:
- `captureMode: AudioCaptureMode` (initialized from `transport.getCaptureMode?.() ?? 'mic'`)
- `qaTurns: QaTurn[]` (automatically refreshed from `transport.getLectureQaTurns?.(activeLectureId) ?? []` whenever `activeLectureId` changes on `HydrateState`, `SelectLecture`, `DeleteLecture`, `askLectureQuestion`, or `clearLectureQa`)

Expose thin delegators on `NativeBridge`:
- `supportsLectureQa(): boolean` -> `Boolean(this.transport.supportsLectureQa?.())`
- `askLectureQuestion(lectureId: string, question: string): Promise<QaTurn[]>` -> calls `this.transport.askLectureQuestion`, updates `this.state.qaTurns` when `lectureId === this.state.activeLectureId`, and returns updated turns (or throws plain-English `Error` on failure).
- `clearLectureQa(lectureId: string): void` -> calls `this.transport.clearLectureQa?.(lectureId)` and clears `this.state.qaTurns`.
- `supportsMeetingAudio(): boolean` -> `Boolean(this.transport.supportsMeetingAudio?.())`
- `setCaptureMode(mode: AudioCaptureMode): void` -> calls `this.transport.setCaptureMode?.(mode)` and updates `this.setState({ captureMode: mode })`.

### 3.3 Deep Modules Behind the Seam

1. **`pcTutorChat.ts` (`web-canvas/src/bridge-client/live-browser/pcTutorChat.ts`, < 350 lines)**:
   - **Small Interface**:
     - `buildTutorMessages(context: TutorPromptContext): Array<{ role: 'system' | 'user' | 'assistant'; content: string }>`
     - `extractAnswerCitations(answerMd: string, blocks: readonly NoteBlock[]): QaCitation[]`
     - `parseFormattedAnswerSegments(contentMd: string)` (clean block + inline parser supporting headings, paragraphs, bullet/numbered lists, fenced code blocks, inline `` `code` ``, `**bold**`, `*italic*`, display `$$...$$` math, and inline `$...$` math rendered via `renderKatexSafe` from `../../living-editor`).
   - **Deep Implementation**:
     - Builds a grounded study/meeting assistant prompt incorporating:
       1. Course title & terminology hints (`course.glossaryHint`).
       2. Lecture title & live status (`RECORDING` / `PAUSED` / `COMPLETED`).
       3. Current non-retracted `NoteBlock`s prefixed with `[mm:ss]` timestamps (`formatTimestampMs(block.audioStartMs)`).
       4. Recent spoken transcript lines (`recentTranscripts` from `BrowserLiveAdapter`) so **even if the lecturer said something 4 seconds ago that hasn't been consolidated yet, live Q&A can already answer questions about it!**
       5. Up to the last 6 prior `QaTurn`s for multi-turn follow-up continuity.
     - Instructs the AI to reply in the **same language as the user's question** (supporting both Vietnamese and English naturally), format math cleanly with `$...$` / `$$...$$`, cite relevant `[mm:ss]` timestamps when grounded in lecture notes, and stay concise and accurate.
2. **`PcAiClient.askLectureQuestion` (`pcAiClient.ts`)**:
   - Uses `settings.consolidatorModel.trim() || settings.liveModel.trim()` via `postJsonViaProxyOrDirect` (`/__ai_proxy`) with `temperature: 0.25` and plain text output (no `json_object` constraint needed, avoiding JSON escaping issues around backslashes in math formulas!).
   - Maps any HTTP/network error to a 100% jargon-free plain-English message (`mapStatusToPlainError` / `'Could not reach server. Make sure your AI service is running.'`).
3. **Non-Blocking Live Concurrency in `BrowserLiveAdapter` (`browserLiveAdapter.ts`)**:
   - `askLectureQuestion` runs on an independent Promise and **never** acquires `this.drainingQueue` or `this.consolidating` locks, and **never** pauses `this.activeSession`. Audio recording, `FluidSoundVisualizer`, `LiveTranscript`, and `ApplyPatchOps` continue at 60fps while Q&A requests are in flight.
   - `PcNotebookStore` (`pcStorage.ts`) persists `qaByLecture: Record<string, QaTurn[]>` in `localStorage` (cleaned up automatically in `deleteLecture` and `deleteCourse`).
4. **Deterministic `BrowserMockAdapter` Adapter (`browserMockAdapter.ts`)**:
   - Implements `supportsLectureQa() => true`, `supportsMeetingAudio() => true`, `getCaptureMode()`, `setCaptureMode()`, `getLectureQaTurns()`, `askLectureQuestion()`, and `clearLectureQa()`.
   - Synthesizes a realistic, deterministic answer grounded in the active lecture's actual `NoteBlock`s (including inline math like `$O(\log n)$`, bullet points, and `[01:08]` timestamp citation to `blk_4`) so `/?demo=1` and Playwright E2E tests work deterministically with zero external network dependency.

---

## 4. Flow A: In-Session & Post-Session Q&A UX Contract

### 4.1 Responsive Placement & Wireframes

#### Desktop Studio (`>= 1280px`, e.g., `1920x1080`) — `DesktopStudioRail.tsx`
- Keep `<aside aria-label="Lecture overview" className="flex h-full w-[316px] shrink-0 flex-col overflow-hidden">` so existing `T5-06` selectors (`aside[aria-label="Lecture overview"]`) remain 100% intact.
- Keep the top `FluidSoundVisualizer` voice monitor card (`Listening live` / `Voice monitor ready` + elapsed timer + `Polish Notes` / `Rebuild from Audio` when idle).
- Directly below the voice monitor border, render a full-width `SegmentedControl<'outline' | 'ask'>`:
  - `ariaLabel="Studio view"`
  - `options={[{ value: 'outline', label: 'Outline' }, { value: 'ask', label: 'Ask' }]}`
  - **Default tab MUST be `'outline'`** so `'Outline'` is visible on initial load (`T5-06` compatibility), while clicking `'Ask'` switches the lower `min-h-0 flex-1` pane to `<LectureAssistantPanel />`.

```text
+------------------------------------------+
| <aside aria-label="Lecture overview">    |
|  +------------------------------------+  |
|  |   [ 2D Liquid Sound Visualizer ]   |  |
|  |       * Listening live  04:12      |  |
|  +------------------------------------+  |
|  +------------------------------------+  |
|  | [     Outline     |      Ask     ] |  | <-- SegmentedControl (>= 44px tall)
|  +------------------------------------+  |
|  | Ask anything about this session    |  |
|  | Recording continues while you ask. |  |
|  |                                    |  |
|  | [ Explain key points            ]  |  | <-- >= 44px starter buttons
|  | [ Check formulas                ]  |  |
|  | [ Practice questions            ]  |  |
|  |                                    |  |
|  | (Scrollable Q&A thread w/ math     |  |
|  |  & clickable [01:08] jump chips)   |  |
|  +------------------------------------+  |
|  | [ Ask a question...       ] [Send] |  | <-- >= 44px input + >= 44x44px Send
+------------------------------------------+
```

#### Compact, Tablet & Chrome Side Panel (`< 1280px`, e.g., `1244x780`, `780x1244`, `600x780`, `380x800`) — `LectureHeader.tsx` + `CustomDialog`
- When `!isDesktop && activeLecture !== null && bridge.supportsLectureQa()`:
  - Render an `Ask` button in `LectureHeader.tsx` (`<CustomButton variant="secondary" size="sm" onClick={onOpenAsk}><Icon name="sparkles" size={16} /><span>Ask</span></CustomButton>`).
  - Clicking `Ask` opens `<CustomDialog open={askOpen} onClose={() => setAskOpen(false)} title="Ask about this session" description="Answers use your current notes and live speech." maxWidthClass="max-w-[560px]">` containing `<LectureAssistantPanel />`.
  - Automatically passes `assertModalFocusTrap` (initial focus inside dialog, `Tab` trapped inside, `Escape` closes and restores focus to the `Ask` button in `LectureHeader`).

### 4.2 `LectureAssistantPanel.tsx` Interaction States

1. **Empty Thread State (`qaTurns.length === 0`)**:
   - Headline (`14px` semibold, `--text-primary`): `"Ask anything about this session"`
   - Helper subtitle (`13px`, `--text-secondary`):
     - When `isCapturing === true`: `"Recording continues uninterrupted while you ask."`
     - When `isCapturing === false`: `"Ask for explanations, formula checks, or study questions."`
   - **1-Click Starter Questions** (`flex flex-col gap-2`, each `<CustomButton variant="secondary" size="sm" className="w-full justify-start text-left">`, `min-h-[44px]`):
     1. `"Explain key points"` -> sends `"Explain the key points covered in this session so far."`
     2. `"Check formulas"` -> sends `"List and explain the key formulas or definitions from this session."`
     3. `"Practice questions"` -> sends `"Create 3 short practice questions with answers based on this session."`
   - Clicking any starter chip immediately submits that question (1 click, zero typing required!).
2. **Active Thread State (`qaTurns.length > 0`)**:
   - Top bar inside panel with turn count (`"{n} messages"`, `--text-secondary`) and `<CustomButton variant="ghost" size="sm" onClick={onClear}>Clear chat</CustomButton>` (`min-h-[44px]`).
   - **User bubble**: Right-aligned or subtle surface (`backgroundColor: 'var(--accent-soft)'`, `color: 'var(--text-primary)'`, `border: '1px solid var(--border-hairline)'`, `rounded-xl px-3.5 py-2.5`), inner text wrapped in `<div data-lecture-content="true">`.
   - **Assistant card**: Full-width clean card (`backgroundColor: 'var(--bg-elevated)'`, `color: 'var(--text-primary)'`, `border: '1px solid var(--border-hairline)'`, `rounded-xl px-3.5 py-3`), inner body wrapped in `<div data-lecture-content="true">`:
     - Renders paragraphs, bullet lists, numbered lists, inline code (`font-mono text-[12.5px] bg-[var(--bg-subtle)] px-1 py-0.5 rounded`), fenced code blocks, and math formulas via `renderKatexSafe(tex, displayMode)`.
     - **Clickable Timestamp Citations**: If `turn.citations` is non-empty, render `<CustomButton variant="secondary" size="sm" onClick={() => onSelectCitation(citation)}>Jump to {citation.label}</CustomButton>` (`min-h-[44px]`), which highlights the cited `NoteBlock` (and seeks audio if post-session).
   - **Pending / Thinking indicator**: While awaiting answer, immediately append optimistic user question (or show pending user bubble) + a calm status row (`role="status"`, `color: 'var(--text-secondary)'`): `"Thinking..."` while keeping the LivingEditor completely interactive.
3. **Composer Bar (Pinned at Bottom of Panel)**:
   - `<form onSubmit={handleSubmit} className="flex items-end gap-2 pt-3" style={{ borderTop: '1px solid var(--border-hairline)' }}>`
   - `<CustomInput id={inputId} label="Ask a question" hideLabelVisually placeholder="Ask a question about this session..." value={draftQuestion} onChange={...} disabled={isSubmitting} />` (`min-h-[44px]`)
   - `<CustomButton type="submit" variant="primary" size="sm" loading={isSubmitting} disabled={isSubmitting || draftQuestion.trim().length === 0} aria-label="Send question">Send</CustomButton>` (`min-h-[44px] min-w-[44px]`)
4. **Inline Error State**:
   - If `askLectureQuestion` rejects, restore the user's question text in the input so nothing is lost and render `<p role="alert" className="m-0 text-[12.5px] font-medium" style={{ color: 'var(--danger-text)' }}>{plainError}</p>`.

---

## 5. Flow B: Audio Source Selector (`Microphone` vs `Online meeting`)

### 5.1 URL & Default Selection Behavior

1. **Default mode**:
   - If `window.location.search` contains `meet=1` (e.g., `http://127.0.0.1:5173/?live=1&meet=1` loaded inside the Google Meet Chrome Extension Side Panel), `captureMode` initializes to `'meeting'` (`Online meeting`).
   - Otherwise, `captureMode` initializes to `'mic'` (`Microphone`).
2. **Visibility Gate**:
   - Render the Audio Source selector **only** when `bridge.supportsMeetingAudio()` is `true` (true in `BrowserLiveAdapter` and `BrowserMockAdapter`; false in Android `WebMessagePortAdapter` where native Android foreground service owns the tablet mic).

### 5.2 Placement & 1-Click `Start Lecture` Preservation

- **CRITICAL E2E COMPATIBILITY (`T5-05`)**: `Start Lecture` MUST remain a direct 1-click button (`<CustomButton variant="primary" size="sm" onClick={() => onStartLecture(activeCourse.id)}>Start Lecture</CustomButton>`). Never replace `Start Lecture` with a dropdown-only opener that requires two clicks to start recording.
- **In `LectureHeader.tsx`** (when `captureState === 'IDLE'`, `activeCourse !== null`, `activeLecture !== null`, and `supportsMeetingAudio === true`):
  - Render `<SegmentedControl<'mic' | 'meeting'> ariaLabel="Audio source" value={captureMode} onChange={onChangeCaptureMode} options={[{ value: 'mic', label: 'Microphone' }, { value: 'meeting', label: 'Online meeting' }]} />` immediately before the `Start Lecture` button (or on `< 680px` compact widths such as the `380px` Chrome Side Panel, allow `flex-wrap` with `gap-2` so zero horizontal clipping occurs at `600x780`!).
- **In `EmptyWorkspaceState.tsx`** (when `variant === 'no-lecture'`, `onStartLecture` is provided, and `supportsMeetingAudio === true`):
  - Render the same `<SegmentedControl<'mic' | 'meeting'> ariaLabel="Audio source" ... />` centered above `Start Lecture` (`mb-3`), with a calm 1-line helper (`13px`, `--text-secondary`):
    - When `captureMode === 'mic'`: `"Records speech through your device microphone."`
    - When `captureMode === 'meeting'`: `"Captures browser tab audio from Google Meet plus your microphone."`
- **While Recording (`captureState !== 'IDLE'`)**:
  - Hide the source switcher (prevent mid-stream source toggling complexity) and, when `captureMode === 'meeting'`, show `"Online meeting"` in the status pill / voice monitor subtitle (`Listening live · Online meeting` -> note: avoid middle-dot if desired or use `"Listening to meeting"` in `DesktopStudioRail`). Let's use crisp plain text:
    - `captureMode === 'meeting'` & recording: `"Listening to meeting"`
    - `captureMode === 'mic'` & recording: `"Listening live"`

### 5.3 Approved Plain-English Copy for Flow B

| UI Location | Exact String | Jargon / Contrast / Touch Audit |
| :--- | :--- | :--- |
| SegmentedControl `ariaLabel` | `"Audio source"` | Pass (`>= 44px` height) |
| Option `'mic'` label | `"Microphone"` | Pass (avoids banned word `Room`!) |
| Option `'meeting'` label | `"Online meeting"` | Pass |
| Start button label | `"Start Lecture"` | Pass (preserves `APPROVED_CONTROL_TEXT.startLecture` & `T5-05`) |
| Missing tab audio error | `"Share a browser tab with audio enabled to capture your meeting."` | Pass (zero banned terms) |
| Cancelled share prompt error | `"Tab audio sharing was cancelled. Select Online meeting and try again."` | Pass |
| Active status (`DesktopStudioRail`) | `"Listening to meeting"` | Pass |

---

## 6. Flow C: `chrome-extension/` Manifest V3 Google Meet Companion

### 6.1 Directory & File Architecture (`e:\Projects\VoiceNote\chrome-extension\`)

```text
chrome-extension/
├── manifest.json          # Manifest V3 (sidePanel, storage, activeTab, scripting)
├── background.js          # Service worker: sidePanel opener + caption relay & session store
├── meet-content.js        # Google Meet floating companion pill + resilient live caption observer
├── meet-content.css       # Flat Minimalist Light/Dark styles for Meet companion pill
├── sidepanel.html         # Responsive Side Panel shell hosting VoiceNote + Meet captions strip
├── sidepanel.css          # Flat Minimalist Light/Dark tokens matching web-canvas/src/styles/tokens.css
├── sidepanel.js           # Connection health check, iframe bridge, Open-in-Tab fallback, live captions UI
├── icons/
│   ├── icon-16.png
│   ├── icon-48.png
│   └── icon-128.png
├── README.md              # Concise English + Tiếng Việt unpacked installation & usage guide
└── extension.test.mjs     # Node automated verification (MV3 schema, node --check, zero emojis, zero jargon)
```

### 6.2 `manifest.json` Contract

- `"manifest_version": 3`
- `"name": "VoiceNote for Google Meet"`
- `"description": "Take structured lecture and meeting notes alongside Google Meet with live questions and dual audio capture."` *(Zero banned jargon!)*
- `"permissions": ["sidePanel", "storage", "activeTab", "scripting"]`
- `"host_permissions": ["https://meet.google.com/*", "http://127.0.0.1:5173/*", "http://localhost:5173/*"]`
- `"side_panel": { "default_path": "sidepanel.html" }`
- `"background": { "service_worker": "background.js" }`
- `"content_scripts"`: `matches: ["https://meet.google.com/*"]`, `js: ["meet-content.js"]`, `css: ["meet-content.css"]`, `run_at: "document_idle"`

### 6.3 `meet-content.js` & `meet-content.css` UX Contract

1. **Active Call Detection & Non-Intrusive Docked Pill**:
   - Only display the companion pill on actual Google Meet rooms (e.g., pathname matching `/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}/i` or active call controls present), skipping the `meet.google.com` landing marketing page unless a call is active.
   - Docked neatly in `top: 16px; right: 16px; z-index: 2147483000;` in an isolated container (`id="vn-meet-companion"`), styled with flat solid tokens (`#ffffff` / `#161920`, `1px solid` hairline border, `0 4px 16px` subtle shadow, **zero CSS gradients**, **zero emojis**).
   - Interactive controls inside the pill (every button `min-height: 44px; min-width: 44px;`):
     - Primary action button: SVG notebook/waveform icon + `"Take Notes"` (`aria-label="Open VoiceNote side panel"`). Clicking sends `{ type: 'OPEN_SIDE_PANEL' }` to `background.js`, which executes `chrome.sidePanel.open({ tabId: sender.tab.id })` immediately within the user gesture! Once clicked, label updates to `"Open Notes"`.
     - Dismiss icon button (`44x44px`, `aria-label="Hide VoiceNote button"`): collapses the pill for the current call so it never blocks Meet UI if the user doesn't want it.
2. **Resilient Google Meet Live Captions Observer**:
   - Observe DOM additions/text updates with a **250ms debounce** so high-frequency caption mutations never impact Google Meet video frame rates.
   - **Multi-Selector Strategy** (resilient against Meet CSS minification):
     1. Locate caption container via `[role="region"][aria-label*="caption" i]`, `[role="region"][aria-label*="phụ đề" i]`, `[jsname="dsQV7c"]`, `[jsname="tgaKEf"]`, or `[aria-live="polite"]` regions outside chat dialogs.
     2. Extract speaker badge (`[data-sender-name]`, `.NWpY1d`, `.zs7s8d`, or first child header node) + spoken text leaf nodes, ignoring Meet UI chrome buttons.
   - Deduplicate identical `(speaker, text)` pairs; emit `{ type: 'MEET_CAPTION_LINE', payload: { id, speaker, text, timestampMs } }` to `background.js`.

### 6.4 `sidepanel.html`, `sidepanel.css`, & `sidepanel.js` UX Contract

1. **Compact Top Utility Bar (`min-height: 48px`)**:
   - Left: Status dot + `"Google Meet Companion"` title (`13px` semibold).
   - Right: `"Open in Tab"` secondary button (`min-height: 44px; min-width: 44px;`, `aria-label="Open VoiceNote in a browser tab"`) + `"Reload"` icon button (`44x44px`, `aria-label="Reload workspace"`).
   - *Why `"Open in Tab"` matters*: On certain Chrome OS/enterprise profiles where extension side-panel iframes restrict `getDisplayMedia` picker prompts, 1 click opens `http://127.0.0.1:5173/?live=1&meet=1` in a full tab where `getDisplayMedia` + `getUserMedia` always succeed unconditionally.
2. **Connection Check & Offline Empty State**:
   - `sidepanel.js` pings `http://127.0.0.1:5173/` (`fetch` with `mode: 'no-cors'`, 2.5s `AbortController` timer).
   - **When reachable**: Renders `<iframe id="vn-studio-frame" title="VoiceNote Workspace" src="http://127.0.0.1:5173/?live=1&meet=1" allow="microphone *; display-capture *; clipboard-write *"></iframe>` filling `flex: 1`.
   - **When offline**: Hides the broken browser error frame and shows a clean flat card:
     - Headline: `"Start VoiceNote on your computer"`
     - Body: `"Run the local web workspace on port 5173, then reconnect below."` *(Zero banned jargon!)*
     - Action button (`>= 44px` height): `"Retry Connection"`
3. **Live Meet Captions Strip (Collapsible Footer when `MEET_CAPTION_LINE` arrives)**:
   - When Google Meet captions are active on the call, `sidepanel.js` reveals a compact bottom strip (`max-height: 112px`, scrollable) displaying the latest speaker-attributed lines (`Speaker: Spoken text`), marked with `data-lecture-content="true"`, plus a `44x44px` `"Copy Captions"` button (`aria-label="Copy live captions"`) so the user can paste verbatim speaker quotes or feed them into `Ask` at any time.

---

## 7. End-to-End Verification Checklist for Authors & Verifier

1. **`@qa-chat-author` Pre-Handoff Checks**:
   - `web-canvas/src/bridge-client/types.ts` has `0` diff lines.
   - Every new/edited file is `< 650` lines.
   - `DesktopStudioRail` keeps `<aside aria-label="Lecture overview">` and defaults to the `'Outline'` tab so `T5-06` passes unchanged.
   - `Start Lecture` remains a 1-click button labeled `'Start Lecture'` so `T5-05` passes unchanged; `Audio source` uses labels `'Microphone'` and `'Online meeting'` (never `'Room mic'`).
   - User questions and AI answers in `LectureAssistantPanel.tsx` are wrapped in `data-lecture-content="true"` and render math via `renderKatexSafe`.
   - `bun run --cwd web-canvas typecheck` and `bun run --cwd web-canvas test src/workspace-views/qaAssistant.dom.test.tsx src/workspace-views/uxAudit.test.ts` pass 100%.
2. **`@meet-extension-author` Pre-Handoff Checks**:
   - All files live strictly under `chrome-extension/`.
   - Zero emojis, zero CSS `gradient(`, all buttons `>= 44x44px`, and zero matches against `BANNED_JARGON_RULES` (specifically checking for `Room`, `Bridge`, `Draft`, `Stable`, `Segment`, `Chunk`, `Buffer`, `Queue`, `Token`, `Model`, `Prompt`, `Markdown`, `MD`, `JSON`, `Payload`, `Endpoint`, `Timeout`).
   - `node chrome-extension/extension.test.mjs` passes 100%.
3. **`@ux-qa-verifier` E2E Check (`T5-07`)**:
   - At `1920x1080` in Light & Dark themes, verifies switching to `Ask` in `DesktopStudioRail`, clicking a starter question / asking a question during or after recording, rendering formatted math answers, verifying `Microphone` | `Online meeting` source selector, and passing `assertPageZeroJargon`, `assertPageZeroEmojis`, `assertCustomControlsOnly`, `assertTouchTargets`, and `assertLightDarkContrast`.
