# Interactive First-Time User Onboarding Guide (Apple HIG Liquid Glass)

**Date:** 2026-12-17  
**Surface:** `web-canvas/` (React 19 + Vite 8 + Tailwind CSS, Desktop Studio & Compact Mobile, Light & Dark, Bilingual VI/EN)  
**Status:** Ready for User Approval (Builder Check Completed)

---

## 1. Intent & Why

When a brand-new user enters Keyleaf (`web-canvas/`) for the first time, they land on a calm, minimalist empty workspace (`0 courses`, `0 lectures`). While minimalism keeps the lecture sheet distraction-free, first-time users need immediate orientation on the core workflow — creating a course, recording a lecture, asking AI / using Studio tools, and finding language/note settings — without reading long paragraphs, granting microphone permissions prematurely, or leaving sample clutter in their library.

This design creates a **fast, optional, 4-step interactive first-time guide** grounded in **Apple HIG (`onboarding.md`, `liquid-glass.md`, `popovers.md`, `motion.md`, `offering-help.md`, `accessibility.md`, `writing.md`)** and empirical UX benchmarks:
- **Understand immediately:** 1 short title + 1 concise sentence (`<= 12` words) per step.
- **Unmistakable visual focus:** Full-screen SVG cutout spotlight dims non-focused regions while keeping the target control crisp and interactive.
- **Visual-only animated ghost cursor:** Glides smoothly across targets and performs a realistic press + expanding ripple animation to show *where* to interact — **purely visual, never firing a real click**, so the user clicks themselves.
- **Safe mock practice, spotless exit:** The walkthrough runs over a faithful, zero-persistence ephemeral Keyleaf practice stage (including **mocked live recording** with animated sound waves and sample live note blocks), then exits completely cleanly back to the user's untouched workspace so they can create courses, edit, and record for real.
- **Total user agency:** Skip any step, step forward safely via `Next` in Replay mode, dismiss completely at any time (`Skip`, `Close`, `Esc`), or replay anytime from Settings.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. Guide users through the 4-step **Flow A** journey (`Create Course` -> `Mock Recording` -> `Ask AI & Studio` -> `Settings`) in ~30 seconds with zero microphone/screen permission popups and zero leftover sample data.
2. Keep copy ultra-concise, bilingual (**VI** and **EN** via `I18nProvider`), device-aware (`Nhấn`/`Click` on fine pointers vs `Chạm`/`Tap` on touch devices), and 100% compliant with `contracts/lexicon/ux-rules.json`.
3. Pair an SVG rounded-cutout spotlight overlay with an Apple HIG **Liquid Glass Regular** (`.kl-glass-surface`) floating coach card that adapts between an anchored popover (Desktop `>= 960px`) and a docked safe-area card (Compact Mobile `< 960px`).
4. Render a GPU-composited animated **Ghost Cursor** (fine pointer) or **Tap Cue** (coarse touch) that glides between steps, demonstrates a visual click press + concentric ripple, and **yields smoothly (`opacity: 0`) when the user's real pointer nears the target**.
5. Provide a clear **`Next` / `Tiếp theo`** button in **Replay mode** (launched from Settings) alongside interactive click-through so returning users can watch all 4 steps + cursor animations safely without side effects.
6. Persist completion/dismissal locally so dismissed/completed guides never reappear on subsequent launches, while providing a 1-tap **Replay Guide** action inside `SettingsDialog` (General section) that works from any view (`lecture`, `home`, `course`, `ai-chat`, `studio`).
7. Pass all Keyleaf verification gates (`bun run typecheck`, `bun run test`, `uxAudit.test.ts`, ADR-001 seam gates, `bun run build`, and existing + new Playwright E2E checks) with zero new npm dependencies.

### Non-Goals
- Mutating `NotebookStore`, creating real courses/lectures, or requesting real microphone/screen permissions during the onboarding walkthrough.
- Adding external tour libraries (`driver.js`, `shepherd.js`, `react-joyride`, etc.).
- Modifying wire contracts (`bridge-client/types.ts`), native Android/iOS/Desktop bridges, or `landing-page/`.
- Showing onboarding on `WelcomeSignInView` or during `CloudAuthGate` bootstrapping/authentication.

### Anti-Goals (Failure even if technically working)
- **Fake/hijacked clicks:** The ghost cursor MUST NEVER call `.click()` or dispatch synthetic DOM click/pointer events.
- **Data pollution or mic prompts during onboarding:** Finishing or skipping the walkthrough must leave `courses`, `lectures`, and `captureState` completely untouched.
- **Hostile interruption on launch or E2E breakage:** The first-run invite must never trap clicks, block `New Course` / `Settings` / `Switch to dark mode`, or appear while initial Cloud Sync is still pulling a returning user's courses.
- **Stacked overlays:** Never display the first-run invite or onboarding guide on top of an open modal, drawer, sheet, or `[role="dialog"]` popover.
- **Desktop arrow on touch phones:** Never render a mouse arrow on touch-only mobile viewports.
- **UX/Accessibility regressions:** Zero emojis, zero em-dashes (`—`) in UI copy, zero banned jargon, zero native HTML `title=` attributes, zero CSS `gradient()` on UI cards/buttons, zero controls below `44x44px`, and full support for `prefers-reduced-motion`, `prefers-reduced-transparency`, and `prefers-contrast: more`.

---

## 3. Research & Apple HIG Foundation

### Empirical UX Research
- **Step budget (Chameleon Benchmark):** 3–4 step tours achieve **72–74% completion**, whereas 5+ steps drop sharply (~23% at 5 steps, 16% at 7+). Limiting Keyleaf to **4 concrete steps** keeps completion high and cognitive load minimal.
- **Opt-in trigger vs forced interruption (Chameleon Benchmark):** User-triggered / 1-tap opt-in walkthroughs achieve **67% completion** vs **31%** for forced auto-hijacking overlays.
- **Active learning without fear (NN/g, Figma, Linear):** Letting users click highlighted controls inside a safe, resettable practice flow produces active muscle memory without fear of breaking real data or triggering OS permission dialogs prematurely.

### Apple Human Interface Guidelines Citations
- **`onboarding.md › Best practices` & `Additional requests`:** *"Teach through interactivity"* and postpone OS permission requests until the user intentionally uses real capture; keep onboarding optional, never re-show after skip on subsequent launches, and keep it discoverable in Settings.
- **`liquid-glass.md › Where the material belongs` & `Color on glass`:** Apply Liquid Glass Regular (`.kl-glass-surface`, `blur(24px) saturate(1.4)`) strictly to floating functional cards (welcome invite & coach card). Keep copy monochrome (`--text-primary` / `--text-secondary`) and reserve `--accent` strictly for the spotlight focus ring, active step indicator, and one primary button (`Start Tour` / `Done`). Provide opaque fallbacks under `prefers-reduced-transparency` and `prefers-contrast: more`.
- **`popovers.md › Best practices` & `Mobile (iOS, iPadOS)`:** On wide/desktop layouts (`>= 960px`), position a compact popover pointing near the target without obscuring it. On compact mobile layouts (`< 960px`), avoid cramped anchored popovers and use a docked bottom/top floating card respecting safe areas.
- **`motion.md › Best practices` & `Providing feedback`:** Motion must be purposeful, brief, optional, and cancellable. The ghost cursor yields immediately when the user moves their pointer near the target, and disables travel/ripple under `prefers-reduced-motion: reduce`.
- **`writing.md › Best practices` & `offering-help.md › Best practices`:** Action-oriented verbs, `<= 12` words per step, and device-accurate verbs (`Click` / `Nhấn` on fine pointers; `Tap` / `Chạm` on coarse touch).
- **`accessibility.md › Vision` & `Mobility`:**
  - Verified contrast on Keyleaf's semantic tokens (Light: `#0f172a` on `#ffffff` = **17.85:1**, `#475569` on `#ffffff` = **7.58:1**, `#1d4ed8` on `#ffffff` = **6.70:1**; Dark: `#f1f5f9` on `#161920` = **16.32:1**, `#94a3b8` on `#161920` = **6.65:1**, `#60a5fa` on `#161920` = **7.25:1**; Primary CTA `#ffffff` on `#2563eb` = **5.17:1** — all exceeding WCAG AA `4.5:1`).
  - Minimum `44x44px` hit targets on all buttons (`Start Tour`, `Skip`, `Skip step`, `Next`, `Close`, `Done`).
  - Keyboard escape (`Esc` dismisses guide/invite) and `aria-live="polite"` step announcements.

---

## 4. Approaches Considered & Selected

Three architectural approaches were evaluated and reviewed with the user:

| Approach | Summary | Trade-offs | Decision |
| :--- | :--- | :--- | :--- |
| **1. SVG Cutout Spotlight + Adaptive Liquid Glass Popover/Card + Dual-Input Ghost Cursor (over Safe Mock Practice Stage)** | Full-viewport `<svg>` evenodd rounded-rect cutout dimming non-focused UI, adaptive Liquid Glass popover (Desktop) / docked safe-area card (Mobile), GPU-composited ghost cursor (fine pointer) / tap cue (touch) that fades when real cursor approaches, backed by an ephemeral zero-persistence practice stage with mock recording. | Requires lightweight geometry/flip hook and a compact practice stage component (~550–650 LOC across isolated modules, 0 npm deps), but delivers true Apple HIG Liquid Glass craft, guaranteed 4-step targets across Desktop & Mobile from any view, zero mic prompts, zero leftover sample data, and zero hot-file bloat. | **Selected** |
| **2. CSS `box-shadow` Spotlight + Always-Bottom Docked Bar** | Draws spotlight via massive `box-shadow` and keeps instructions fixed at bottom-center on all viewports. | Simpler layout math, but forces Desktop eyes to jump far from top toolbar controls to window bottom, violating `popovers.md` and `layout.md › Desktop`. | Rejected |
| **3. Pure Non-Dimming TipKit Popovers** | Floating Liquid Glass popover + focus ring + ghost cursor with no background dimming layer. | Lightest footprint, but omits the explicit background dimming spotlight needed to isolate visual focus on first run. | Rejected |

---

## 5. Constraints & Architectural Boundaries

1. **Zero new runtime dependencies:** Pure TypeScript, React 19, CSS custom properties, and inline SVG inside `web-canvas/src/workspace-views/onboarding/`.
2. **ADR-001 Seam Gates:** Lives strictly inside `web-canvas/src/workspace-views/onboarding/`. May import from `../i18n`, `../ui-primitives`, and sibling visual-only components (`FluidSoundVisualizer`); never imports `bridge-client/live-browser/` internals or `living-editor/` internals.
3. **Hot-File Discipline:** Keep edits to `WorkspaceShell.tsx` and `SettingsDialog.tsx` minimal and strictly additive (one hook call + portal mount in `WorkspaceShell.tsx`, one replay row in `SettingsDialog.tsx`, localized keys in `translations.ts`). Do NOT touch `TopCourseStrip.tsx`, `HomeView.tsx`, `EmptyWorkspaceState.tsx`, `LectureHeader.tsx`, `DesktopStudioRail.tsx`, `tokens.css`, or `editor.css` — keep all onboarding CSS in `web-canvas/src/workspace-views/onboarding/onboardingGuide.css` (protecting `uxAudit.test.ts`'s trailing reduced-motion regex in `tokens.css`).
4. **Z-Index & Layering Contract (Builder Call):**
   - **First-run Liquid Glass Welcome Invite** mounts at `z-index: 35` (`calc(var(--z-popover) - 5)`, above `--z-chrome: 20` and `--z-drawer: 30`, strictly below `--z-popover: 40`, `--z-modal: 50`, `--z-toast: 60`, `--z-tooltip: 70`) and suspends immediately whenever any workspace modal/drawer OR any DOM `[role="dialog"], [role="alertdialog"]` is open.
   - **Active 4-Step Interactive Practice Walkthrough** (entered explicitly via `Start Tour`, `Replay Guide`, or `?onboarding=1`) renders its self-contained Practice Workspace + Spotlight + Liquid Glass Coach Card + Ghost Cursor inside a dedicated portal layer at `z-index: 45` (below `--z-modal: 50`, `--z-toast: 60`, `--z-tooltip: 70`), with `overflow: hidden` so moving cursors or ripples never cause horizontal overflow (`UX-5`).
   - Coach card uses `role="region"` (with `aria-label` + hidden `aria-live="polite"` status announcer) so it never collides with modal `[role="dialog"]` selectors.
5. **Existing E2E Compatibility (Zero Test Hacks):**
   - The first-run Welcome Invite is non-blocking (`pointer-events: auto` strictly on the small card itself; zero full-screen scrim until the user starts the tour), anchored cleanly at bottom-right (Desktop) / bottom above safe-area (Compact Mobile) without overlapping `New Course`, `Settings`, `Switch to dark mode`, or `Studio controls`.
   - If the user (or an existing E2E test) ignores the invite and interacts directly with the app (`New Course` / `courses.length > 0`, or external `seedDemoWorkspace()` / Cloud Sync hydration), the invite auto-dismisses cleanly.

---

## 6. Interactive Flow Specification (Flow A — Mock Practice Walkthrough)

### 6.1 Persistence & Trigger Rules
- **Storage key:** `localStorage['keyleaf_onboarding_guide_v1']`
- **Payload shape:** `{ version: 1, status: 'completed' | 'dismissed', updatedAt: number }` (validated safely; restricted storage degrades cleanly to in-memory session state).
- **Lifecycle Phases:**
  - `'idle'` — Nothing shown.
  - `'invite'` — Calm non-blocking Apple Liquid Glass Welcome Invite pill/card on first visit to an empty workspace.
  - `'active'` — Full 4-step Interactive Practice Walkthrough with SVG cutout spotlight, adaptive Liquid Glass coach card, and animated ghost cursor / tap cue.
- **First-Run Invite Eligibility (Builder Call — Cloud Sync Safe):** Enters `'invite'` automatically once ALL hold:
  1. `doc.hydrated === true`
  2. Initial Cloud Sync is settled (`cloudSession.syncStatus?.status !== 'syncing'`)
  3. Not inside `CloudAuthGate` (`!requiresAuthGate && !authBootstrapping`) and `activeView !== 'welcome'`
  4. Brand-new empty workspace (`courses.length === 0 && lectures.length === 0`)
  5. Capture is idle (`captureState === 'IDLE'`)
  6. No workspace modal, sheet, drawer, or `[role="dialog"], [role="alertdialog"]` is open
  7. No saved `'completed'` or `'dismissed'` record exists in storage
  - *External Hydration Guard:* If `courses.length > 0 || lectures.length > 0` becomes true externally while in `'invite'` (e.g., late Cloud Sync pull or `seedDemoWorkspace()`), transition immediately to `'idle'` without writing to `localStorage`.
  - *Invite Actions:* Clicking **`Bắt đầu hướng dẫn` / `Start Tour`** enters `'active'` (`mode: 'first-run'`, Step 1). Clicking **`Bỏ qua` / `Skip`**, `×`, or `Esc` persists `'dismissed'` and transitions to `'idle'`.
- **Replay from Settings (Builder Call — Works From Every View):** Clicking **`Xem lại hướng dẫn` / `Replay Guide`** in `SettingsDialog` (General section, below Language) closes `SettingsDialog` and immediately enters `'active'` (`mode: 'replay'`, Step 1) over the self-contained Practice Workspace — works identically whether Settings was opened from `lecture`, `home`, `course`, `ai-chat`, or `studio`, with zero mutation to the user's real view or data.
- **Deterministic QA Override:** URL query parameter `?onboarding=1` enters `'active'` (`mode: 'first-run'`, Step 1) immediately after hydration for automated Playwright verification.

### 6.2 Ephemeral Practice Workspace (`OnboardingPracticeStage`)
When `phase === 'active'`, Keyleaf renders a faithful, theme-synced (`light` / `dark`), responsive (Desktop Studio `>= 960px` & Compact Mobile `< 960px`) interactive practice shell using Keyleaf's real primitives (`KeyleafLogo`, `CustomButton`, `Icon`, `FluidDropletOrb`, `FluidSoundVisualizer`, `tokens.css` variables):
- **Desktop Layout:** Top studio strip (`KeyleafLogo`, course chip slot, Studio panel toggle, Settings gear) + centered lecture sheet (`760px`) + collapsible right Studio Rail (Voice monitor + `Outline` / `Ask AI` tabs).
- **Compact Mobile Layout:** Glass top header (`KeyleafLogo` / sample course title, Studio button, Settings/Controls button) + single-column lecture canvas + bottom floating `RecorderPill`-styled bar (Record orb + Ask AI button).
- **Zero Persistence Invariant:** All state (`sampleCourseCreated`, `mockRecordingPhase: 'idle' | 'recording' | 'captured'`, `mockAiOpened`) lives purely in React component state inside `OnboardingPracticeStage` and is discarded the instant the walkthrough finishes or is skipped.

### 6.3 The 4 Steps, Visual States, Bilingual Copy & Transitions

| # | Step ID | Spotlight Target (`data-onboarding-target`) | VI Title & Body (Pointer / Touch) | EN Title & Body (Pointer / Touch) | Interactive Click Result (User Clicks Real DOM Button) |
| :- | :--- | :--- | :--- | :--- | :--- |
| 1 | `create-course` | `practice-create-course` (`New Course` / `Tạo môn học` primary button) | **Tạo môn học đầu tiên**<br/>Pointer: `Nhấn để tạo môn học và gom gọn các bài giảng.`<br/>Touch: `Chạm để tạo môn học và gom gọn các bài giảng.` | **Create your first course**<br/>Pointer: `Click to organize your lectures by course.`<br/>Touch: `Tap to organize your lectures by course.` | Instantly populates ephemeral sample course (`Giải thuật` / `Algorithms`) in the practice header and advances smoothly to Step 2. |
| 2 | `start-lecture` | `practice-start-lecture` (`Start Lecture` / `Bắt đầu bài giảng` button on Desktop, or Record orb on Mobile) | **Ghi âm bài giảng mẫu**<br/>Pointer: `Nhấn để xem thử ghi âm và tự động tạo ghi chú.`<br/>Touch: `Chạm để xem thử ghi âm và tự động tạo ghi chú.` | **Try a mock recording**<br/>Pointer: `Click to preview live capture and automatic note structure.`<br/>Touch: `Tap to preview live capture and automatic note structure.` | Runs a **100% mocked recording preview** (`~1.3s`, zero real mic permission): live animated `FluidSoundVisualizer` wave + simulated `00:01 -> 00:02` timer + 2 structured sample note blocks with `[00:04]` timestamp pill appear on the canvas, then auto-advances to Step 3. (Instant on `prefers-reduced-motion`.) |
| 3 | `studio-ai` | `practice-studio-ai` (`Hỏi AI` / `Ask AI` tab in Studio Rail on Desktop, or Ask AI sparkles button on Mobile) | **Hỏi AI theo mốc thời gian**<br/>Pointer: `Nhấn để mở Hỏi AI kèm dẫn chứng mốc ghi âm.`<br/>Touch: `Chạm để mở Hỏi AI kèm dẫn chứng mốc ghi âm.` | **Ask AI with timestamps**<br/>Pointer: `Click to open Ask AI with linked audio timestamps.`<br/>Touch: `Tap to open Ask AI with linked audio timestamps.` | Opens the practice Ask AI panel showing a concise simulated question & answer citing `[00:04]` (`~0.9s` beat, instant on reduced motion), then advances to Step 4. |
| 4 | `open-settings` | `practice-open-settings` (`Settings` gear button in top strip / mobile header) | **Cài đặt và xem lại hướng dẫn**<br/>Pointer: `Nhấn để đổi ngôn ngữ, kiểu ghi chú hoặc mở lại hướng dẫn.`<br/>Touch: `Chạm để đổi ngôn ngữ, kiểu ghi chú hoặc mở lại hướng dẫn.` | **Settings and replay**<br/>Pointer: `Click to change language, note style, or replay anytime.`<br/>Touch: `Tap to change language, note style, or replay anytime.` | Completes the guide (`status: 'completed'`), tears down the practice stage cleanly, and returns the user to their spotless real workspace (opening real `SettingsDialog` if they clicked the Settings button directly, or simply returning to workspace if they clicked **Xong / Done**). |

> **Copy Hygiene Check:** Zero emojis, zero em-dashes (`—`), zero banned engineering terms from `contracts/lexicon/ux-rules.json`, `<= 12` words per instruction, device-aware verbs (`Nhấn`/`Click` vs `Chạm`/`Tap`).

### 6.4 Skip, Next (Replay Mode) & Exit Behavior

```mermaid
flowchart LR
  EmptyStart["First visit empty workspace (hydrated + sync settled)"] --> Invite["Liquid Glass Welcome Invite (Start Tour / Skip)"]
  Invite -->|"Skip / Esc / User interacts with app / Sync pulls courses"| RealApp["Real Untouched Workspace"]
  Invite -->|"Start Tour"| Active["Active Practice Stage (Step 1..4)"]
  SettingsReplay["Settings -> Replay Guide (any view)"] -->|"mode: replay"| Active
  Active -->|"User clicks highlighted control"| MockEffect["Ephemeral Mock Preview (Course / Mock Rec / Mock AI)"]
  MockEffect -->|"Auto-advance"| NextOrDone{"More steps?"}
  Active -->|"Skip step (first-run) OR Next (replay)"| NextOrDone
  NextOrDone -->|"Yes"| Active
  NextOrDone -->|"Step 4 Done / Settings"| Complete["Persist completed & clear all mock state"] --> RealApp
  Active -->|"Skip all / Close / Esc"| Dismiss["Persist dismissed & clear all mock state"] --> RealApp
```

- **Per-step action button on Coach Card:**
  - **`first-run` mode (Steps 1–3):** **`Bỏ qua bước` / `Skip step`** (advances to next step immediately, populating the prior step's visual state in the practice canvas so subsequent targets like `Start Lecture` and `Ask AI` are always mounted and visible).
  - **`replay` mode (Steps 1–3):** **`Tiếp theo` / `Next`** (explicitly lets returning users step forward & watch the ghost cursor glide across all 4 targets without needing to click controls, while clicking the highlighted practice control still works safely with the same mock preview!).
  - **Step 4 (both modes):** Primary `--accent` **`Bắt đầu dùng` / `Done`** button (exits cleanly back to the real workspace).
- **Global exit controls on every step:** **`Bỏ qua` / `Skip`** text button + **`×`** close button + **`Escape`** key — immediately dismisses, cleans up all ephemeral mock state, and persists `'dismissed'`.

---

## 7. Visual, Layout & Motion Specification

### 7.1 Spotlight Scrim & Focus Halo
- **Cutout Geometry:** Target `getBoundingClientRect()` padded by `8px`, clamped within viewport bounds. Corner radius matches the target's computed `borderRadius` (clamped `10px..24px`) + `6px` concentric outer curve (`liquid-glass.md`).
- **SVG Mask Scrim (`pointer-events: none`):** Full-viewport `<svg className="kl-onboarding-scrim" aria-hidden="true">` with `<mask>` (white full rect + black rounded cutout `<rect>`).
  - Light theme fill: `rgba(15, 23, 42, 0.34)`
  - Dark theme fill: `rgba(0, 0, 0, 0.56)`
  - Cutout smoothly interpolates (`260ms var(--ease-apple-spring)`) when stepping between targets; instant snap under `prefers-reduced-motion: reduce`.
- **Focus Halo (`pointer-events: none`):** Positioned `div.kl-onboarding-halo` matching the cutout rect with `2px solid var(--accent)` border and `0 0 0 4px var(--accent-soft-alpha)` subtle ring (zero CSS gradients).

### 7.2 Apple Liquid Glass Coach Card & Welcome Invite
- **Surface:** Reuses `.kl-glass-surface` (`background-color: var(--glass-bg-regular)`, `backdrop-filter: blur(24px) saturate(1.4)`, `1px solid var(--glass-border)`, `box-shadow: var(--shadow-glass)`). Under `@media (prefers-reduced-transparency: reduce), (prefers-contrast: more)`, switches cleanly to `background-color: var(--glass-bg-opaque)` with `backdrop-filter: none` and `1.5px solid var(--border-strong)`.
- **Desktop Coach Card (`>= 960px`):**
  - Anchored popover (`width: min(308px, calc(100vw - 24px))`, `border-radius: 16px`, `padding: 14px 16px`), `14px` gap from cutout edge.
  - Auto-placement priority: `bottom` -> `top` -> `right` -> `left`, clamped inside `12px` viewport margins with a directional `14x8px` glass beak pointing toward target center.
- **Compact Mobile Coach Card (`< 960px`):**
  - Docked floating card (`left: 12px; right: 12px`, `max-width: 440px`, `margin-inline: auto`, `border-radius: 18px`, `padding: 14px 16px`).
  - Default position: bottom above `max(14px, env(safe-area-inset-bottom))`.
  - Collision guard: if the spotlighted target overlaps the bottom `210px` zone (e.g., mobile `RecorderPill`), docks cleanly below the mobile header (`top: max(64px, calc(env(safe-area-inset-top) + 58px))`).
- **Card Anatomy & Typography:**
  - **Header Row:** Compact pill progress dots (`6px` inactive `var(--border-strong)`, `18px` active pill `var(--accent)`) + tabular step count (`1 / 4`, `11.5px` Medium `var(--text-secondary)`) on the left; trailing `Bỏ qua` / `Skip` button and `×` close icon button (both `min-h-[44px] min-w-[44px]`).
  - **Content Block:** Title `14.5px` SemiBold (`600`, `1.3` line-height, `-0.01em` tracking, `var(--text-primary)`); Body `13px` Regular (`400`, `1.5` line-height, `var(--text-secondary)`, `text-wrap: pretty`).
  - **Footer Row:** Left quiet action cue (`Tự nhấn nút đang sáng` / `Click highlighted button` on fine pointer; `Tự chạm nút đang sáng` / `Tap highlighted button` on coarse pointer — `11.5px` `var(--text-muted)`); Right action button (`Bỏ qua bước` / `Skip step` on `first-run` Steps 1–3; `Tiếp theo` / `Next` on `replay` Steps 1–3; primary `--accent` `Bắt đầu dùng` / `Done` on Step 4 — all `min-h-[44px]`).

### 7.3 Dual-Input Animated Ghost Cursor (`GhostCursorCue`)
- **Strict Visual-Only Contract:** `pointer-events: none; user-select: none; aria-hidden="true"`. Pure visual demonstration — NEVER calls `.click()` or dispatches synthetic pointer/mouse events.
- **Input Detection:** Reactive `matchMedia('(pointer: coarse)')` listener.
- **Desktop / Fine Pointer Mode (`!isCoarse`):**
  - Custom inline SVG pointer (`22x26px`, crisp macOS-inspired arrow: `#0f172a` fill, `1.75px` `#ffffff` stroke, subtle drop shadow for high contrast on both light paper and dark chrome), hotspot aligned at tip `(2px, 2px)` targeting `(cx, cy)`.
  - **Choreography Loop (GPU `transform` & `opacity` only):**
    1. **Glide (`680ms`, `cubic-bezier(0.22, 1, 0.36, 1)`):** Travels from previous step's target center (or `(cx + 88, cy + 64)` clamped inside viewport on Step 1) to `(cx, cy)`.
    2. **Hover Pause (`220ms`):** Natural settle over the button hotspot.
    3. **Visual Click Press (`360ms`):** Compresses `scale(1 -> 0.84 -> 1)` with slight `-3deg` dip while emitting one expanding concentric `--accent` ripple ring (`scale(0.35 -> 2.15)`, `opacity: 0.55 -> 0`, `520ms cubic-bezier(0.16, 1, 0.3, 1)`) at `(cx, cy)`.
    4. **Calm Cadence (`2000ms` breather):** Softens slightly (`opacity: 0.78`) and repeats a gentle press + ripple every `~2.4s` until user clicks or approaches.
  - **Proximity Yield (`motion.md › Let people cancel motion`):** Passive `window` `pointermove` listener tracks user pointer distance to target rect; within `72px`, ghost cursor fades smoothly to `opacity: 0` (`160ms ease`) so it never fights the user's real mouse. Reappears gently after `2200ms` away.
- **Mobile / Coarse Touch Mode (`isCoarse`):**
  - Renders a clean translucent circular **Tap Cue** (`28px` ring, `2px solid var(--accent)`) centered on the target, pulsing gently (`scale(1 -> 0.86 -> 1)`) with a concentric expanding tap ripple every `~2.4s`.
- **Reduced Motion (`prefers-reduced-motion: reduce`):**
  - Hides `GhostCursorCue` completely and disables glide/ripple/cutout transitions; preserves the crisp static spotlight cutout, `2px` `--accent` focus halo, and Liquid Glass coach card.

---

## 8. File Architecture & Integration Surface

### New Isolated Module (`web-canvas/src/workspace-views/onboarding/`)
- `onboardingTypes.ts` — Step IDs, phase/mode types, persisted record shape, geometry & placement types.
- `onboardingStorage.ts` — Safe `localStorage` read/write (`keyleaf_onboarding_guide_v1`) + `?onboarding=1` query override.
- `onboardingSteps.ts` — Declarative 4-step Flow A metadata, target IDs, copy key mapping (`fine` vs `coarse` pointer).
- `useTargetGeometry.ts` — `ResizeObserver`, `MutationObserver`, scroll/resize/`visualViewport` tracking, and Desktop popover / Mobile docked card collision math.
- `useOnboardingGuide.ts` — Lifecycle hook managing `idle` / `invite` / `active` phases, Cloud Sync & modal suspension guards, external hydration abort, replay launch, step transitions, mock recording preview timer, and `Escape` dismissal.
- `GhostCursorCue.tsx` — Visual-only GPU-composited pointer/tap cue with proximity yield and reduced-motion guard.
- `OnboardingPracticeStage.tsx` — Faithful, zero-persistence Desktop + Compact Mobile Keyleaf practice surface with interactive mock course, mock live recording wave + sample blocks, mock Ask AI citation, and Settings trigger.
- `OnboardingSpotlightOverlay.tsx` — React Portal orchestrating both the non-blocking First-Run Liquid Glass Welcome Invite (`phase === 'invite'`) and the full 4-Step Spotlight + Practice Stage + Liquid Glass Coach Card + `GhostCursorCue` (`phase === 'active'`), plus `aria-live="polite"` announcer.
- `onboardingGuide.css` — Dedicated stylesheet (Liquid Glass opaque fallbacks, spotlight halo, ghost cursor press/ripple keyframes, `@media (prefers-reduced-motion: reduce)`).
- `index.ts` — Barrel export.
- `onboardingSteps.test.ts` & `onboardingGuide.dom.test.tsx` — Unit & DOM test suites covering storage persistence, Cloud Sync guard, external hydration abort, interactive 4-step mock flow, zero synthetic click invariant, proximity yield, coarse touch cue, Replay `Next` button, reduced motion, and `Esc` dismissal.

### Minimal Additive Wiring in Existing Files
- `web-canvas/src/i18n/translations.ts` — Add bilingual `onboarding.*` keys (`en` + `vi`) and `settings.replayGuide*` keys.
- `web-canvas/src/workspace-views/SettingsDialog.tsx` — Add optional `onReplayOnboarding?: () => void` prop and a compact row in General section (below Language) to replay the interactive guide.
- `web-canvas/src/workspace-views/WorkspaceShell.tsx` — Call `useOnboardingGuide(...)`, pass `onReplayOnboarding` to `SettingsDialog`, and render `<OnboardingSpotlightOverlay ... />`.

---

## 9. Verification Strategy

1. **Static, Unit & DOM Gates (`web-canvas/`):**
   - `bun run typecheck`
   - `bun run test` (including `uxAudit.test.ts`, `translations.test.ts`, ADR-001 seam gates, and new `onboardingSteps.test.ts` + `onboardingGuide.dom.test.tsx`)
   - `bun run build`
2. **Playwright Visual & Behavioral Verification (`web-canvas/e2e/`):**
   - Run existing suites (`smoke.spec.ts`, `ux-audit.spec.ts`, `flows-a-to-f.spec.ts`, `webkit-guardrails.spec.ts`) untouched to verify zero regressions.
   - Add `web-canvas/e2e/onboarding-guide.spec.ts` verifying:
     - First-run invite appears cleanly on empty workspace without blocking `New Course` / `Switch to dark mode`, and launches the 4-step spotlight + mock practice walkthrough on click.
     - Ghost cursor (`pointer-events: none`) animates without firing synthetic clicks.
     - Clicking through Steps 1 -> 2 (mock recording wave & sample notes, zero mic permission!) -> 3 (mock Ask AI with `[00:04]`) -> 4 (`Done`) exits cleanly with `0 courses`, `0 lectures` left behind, and persists completion across reload.
     - `Skip step` and `Skip` / `Esc` work at every step.
     - Settings -> `Replay Guide` launches in `replay` mode with explicit `Next` button from populated workspaces without mutating real data.
     - Light & Dark themes, Desktop (`1244x780`) & Compact Mobile (`390x844` touch), `prefers-reduced-motion: reduce`, zero horizontal overflow, zero CSS gradients, and all interactive targets `>= 44x44px`.
3. **Repository Harness:**
   - `node scripts/verify.mjs` from repository root.

---

## 10. Left to the Builder

- Exact internal helper decomposition inside `useTargetGeometry.ts` and `GhostCursorCue.tsx`.
- Exact cubic-bezier arc offset for the ghost cursor glide path within the `~680ms` motion budget.
- Test fixture helpers for mocking `ResizeObserver`, `getBoundingClientRect`, and `matchMedia` in Vitest JSDOM.
- Creating a clean Gitflow branch (`feature/interactive-onboarding-guide` from `origin/develop`) per user confirmation before committing implementation work.
