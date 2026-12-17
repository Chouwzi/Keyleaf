# Interactive First-Time User Onboarding Guide Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a fast, optional, Apple HIG Liquid Glass 4-step interactive onboarding guide in `web-canvas/` with an SVG cutout spotlight, a visual-only animated ghost cursor / touch tap cue, an ephemeral zero-persistence mock practice workspace (including mocked live recording), and a Settings replay trigger.

**Architecture:** All onboarding logic, styles, practice workspace UI, spotlight SVG mask, and ghost cursor live inside an isolated module folder (`web-canvas/src/workspace-views/onboarding/`). On first visit to a hydrated, Cloud-Sync-settled empty workspace, a non-blocking Apple Liquid Glass Welcome Invite appears at `z-index: 35`; opting in (or replaying from `SettingsDialog` from any view) opens a self-contained zero-persistence `OnboardingPracticeStage` layered with the SVG cutout spotlight, adaptive Desktop popover / Mobile safe-area coach card, and GPU-composited `GhostCursorCue`. Existing hot files receive only minimal additive wiring in `translations.ts`, `SettingsDialog.tsx`, and `WorkspaceShell.tsx`.

**Architecture Diagram:**

```mermaid
graph TD
    subgraph "WorkspaceShell (minimal wiring)"
        WS[WorkspaceShell.tsx] --> HOOK[useOnboardingGuide]
        WS --> SD[SettingsDialog.tsx Replay Row]
        SD -->|onReplayOnboarding| HOOK
        WS --> OVL[OnboardingSpotlightOverlay]
    end

    subgraph "web-canvas/src/workspace-views/onboarding/"
        HOOK --> ST[onboardingStorage.ts]
        HOOK --> STEPS[onboardingSteps.ts]
        OVL --> INV[Liquid Glass Welcome Invite]
        OVL --> STAGE[OnboardingPracticeStage.tsx]
        OVL --> GEOM[useTargetGeometry.ts]
        OVL --> MASK[SVG Cutout Scrim + Focus Halo]
        OVL --> CARD[Adaptive Liquid Glass Coach Card]
        OVL --> CURSOR[GhostCursorCue.tsx]
        STAGE -.->|data-onboarding-target rects| GEOM
    end
```

**Tech Stack:** React 19, TypeScript, Tailwind CSS + CSS custom properties (`tokens.css` / `editor.css`), inline SVG, Vitest + Testing Library (JSDOM), Playwright, Bun.

**Spec:** [2026-12-17-interactive-onboarding-guide-design.md](file:///e:/Projects/VoiceNote/docs/superpowers/specs/2026-12-17-interactive-onboarding-guide-design.md)

## Global Constraints

- Zero new runtime npm dependencies; pure TypeScript, React 19, CSS, and inline SVG only.
- Must live inside `web-canvas/src/workspace-views/onboarding/`; obeys ADR-001 seam gates (never imports `bridge-client/live-browser/` or `living-editor/` internals).
- Hot-file discipline: do NOT modify `TopCourseStrip.tsx`, `HomeView.tsx`, `EmptyWorkspaceState.tsx`, `LectureHeader.tsx`, `DesktopStudioRail.tsx`, `tokens.css`, or `editor.css`; place all new CSS in `onboarding/onboardingGuide.css`.
- UX Audit invariants (`contracts/lexicon/ux-rules.json` & `web-canvas/src/workspace-views/uxAudit.test.ts`): zero emojis, zero em-dashes (`—`) in UI copy, zero banned internal jargon, zero native `<select>`/`checkbox`/`range`, zero `window.alert/confirm/prompt`, zero native HTML `title=` attributes, zero CSS `gradient()` on UI cards/buttons, zero horizontal overflow, and `>= 44x44px` hit targets on every interactive control.
- Accessibility & Apple HIG invariants: WCAG AA `>= 4.5:1` contrast via semantic tokens in Light & Dark themes, `role="region"` + `aria-live="polite"` (not modal `role="dialog"`), full `@media (prefers-reduced-motion: reduce)`, `@media (prefers-reduced-transparency: reduce)`, and `@media (prefers-contrast: more)` support.
- Visual-only Ghost Cursor invariant: `pointer-events: none`, `aria-hidden="true"`, GPU-composited (`transform`/`opacity` only), NEVER calls `.click()` or dispatches synthetic click/pointer events.
- Zero persistence pollution: completing or dismissing onboarding leaves `courses`, `lectures`, and `captureState` completely untouched and never triggers real microphone/screen permission requests.
- Gitflow: run implementation commits on a dedicated feature branch (e.g., `feature/interactive-onboarding-guide` from `origin/develop`) without disturbing uncommitted `landing-page/` edits unless explicitly instructed otherwise.

## Review Focus

- **Corrupted or restricted `localStorage` (`QuotaExceededError` / invalid JSON / unknown status):** Storage helpers must catch exceptions cleanly, treat malformed payloads as unset, and allow the guide to function in-memory without crashing boot. *(Pinned in Task 1)*
- **Cloud Sync / external hydration race (`syncStatus === 'syncing'` or `seedDemoWorkspace()` arriving mid-invite):** First-run invite must wait while `syncStatus === 'syncing'` and abort `'invite'` immediately without persisting `'dismissed'` when courses arrive externally. *(Pinned in Task 3)*
- **Ghost cursor synthetic-click regression & real-pointer fighting:** Animated cursor must emit zero real click events onto highlighted targets across cycles and fade (`data-yielded="true"`) whenever the user's real pointer comes within `72px` of the target rect. *(Pinned in Task 4)*
- **Compact Mobile bottom collision (`390x844`) & overflow:** When a spotlighted target lies in the bottom `210px` zone (mobile `RecorderPill`), the Liquid Glass coach card must dock at top (`data-mobile-dock="top"`) below the mobile header with zero horizontal overflow. *(Pinned in Task 2 & Task 6)*
- **Escape & dialog layering precedence:** `Escape` must yield whenever any `[role="dialog"]` or `[role="alertdialog"]` is open, invite must hide while any modal/popover is open, and `prefers-reduced-motion: reduce` must hide `GhostCursorCue` and eliminate preview timers. *(Pinned in Task 3, Task 4 & Task 6)*

---

## File Structure Map

| Action | Path | Responsibility |
| :--- | :--- | :--- |
| Create | `web-canvas/src/workspace-views/onboarding/onboardingTypes.ts` | Shared types for steps, phases, modes, persistence record, spotlight geometry, and placement. |
| Create | `web-canvas/src/workspace-views/onboarding/onboardingStorage.ts` | Safe `localStorage['keyleaf_onboarding_guide_v1']` persistence + `?onboarding=1` query check. |
| Create | `web-canvas/src/workspace-views/onboarding/onboardingSteps.ts` | 4-step Flow A definitions, `data-onboarding-target` IDs, and pointer/touch i18n key helpers. |
| Create | `web-canvas/src/workspace-views/onboarding/useTargetGeometry.ts` | Pure layout/flip math (`computeSpotlightLayout`) + DOM observer hook (`useTargetGeometry`). |
| Create | `web-canvas/src/workspace-views/onboarding/useOnboardingGuide.ts` | Lifecycle state machine, Cloud Sync/modal guards, mock preview timers, and `Escape` handler. |
| Create | `web-canvas/src/workspace-views/onboarding/onboardingGuide.css` | Isolated styles for scrim, focus halo, Liquid Glass fallbacks, ghost cursor, tap cue, reduced motion. |
| Create | `web-canvas/src/workspace-views/onboarding/GhostCursorCue.tsx` | Visual-only fine-pointer arrow / coarse-touch tap ring + `72px` real-pointer proximity yield. |
| Create | `web-canvas/src/workspace-views/onboarding/OnboardingPracticeStage.tsx` | Ephemeral Desktop & Mobile Keyleaf practice surface (mock course, mock recording, mock AI, Settings). |
| Create | `web-canvas/src/workspace-views/onboarding/OnboardingSpotlightOverlay.tsx` | Portal rendering Welcome Invite (`invite`) and 4-step Spotlight + Practice Stage + Coach Card (`active`). |
| Create | `web-canvas/src/workspace-views/onboarding/index.ts` | Clean barrel export. |
| Modify | `web-canvas/src/i18n/translations.ts` | Add bilingual (`en` + `vi`) `onboarding.*` and `settings.replayGuide*` strings. |
| Modify | `web-canvas/src/workspace-views/SettingsDialog.tsx` | Add optional `onReplayOnboarding` prop and General-section Replay Guide row. |
| Modify | `web-canvas/src/workspace-views/WorkspaceShell.tsx` | Wire `useOnboardingGuide`, pass `onReplayOnboarding` to `SettingsDialog`, mount `OnboardingSpotlightOverlay`. |
| Create | `web-canvas/src/workspace-views/onboarding/onboardingSteps.test.ts` | Unit tests for storage resilience, step metadata, and `computeSpotlightLayout` math. |
| Create | `web-canvas/src/workspace-views/onboarding/useOnboardingGuide.dom.test.tsx` | Hook/DOM tests for eligibility, Cloud Sync wait, hydration abort, modal suspension, timers, `Escape`. |
| Create | `web-canvas/src/workspace-views/onboarding/onboardingGuide.dom.test.tsx` | Component DOM tests for invite, 4-step interactive mock flow, ghost cursor invariants, Replay, Settings row. |
| Create | `web-canvas/e2e/onboarding-guide.spec.ts` | Playwright E2E suite across Desktop/Mobile, Light/Dark, reduced motion, zero data left behind. |

---

### Task 1: Onboarding Types, Persistence Storage, Step Metadata & Bilingual i18n

**Files:**
- Create: `web-canvas/src/workspace-views/onboarding/onboardingTypes.ts`
- Create: `web-canvas/src/workspace-views/onboarding/onboardingStorage.ts`
- Create: `web-canvas/src/workspace-views/onboarding/onboardingSteps.ts`
- Modify: `web-canvas/src/i18n/translations.ts:950-965` and `web-canvas/src/i18n/translations.ts:1908-1920`
- Test: `web-canvas/src/workspace-views/onboarding/onboardingSteps.test.ts`

**Interfaces:**
- Consumes: `TranslationKey`, `TRANSLATIONS`, `translate` from `../../i18n`
- Produces:
  - `OnboardingStepId = 'create-course' | 'start-lecture' | 'studio-ai' | 'open-settings'`
  - `OnboardingPhase = 'idle' | 'invite' | 'active'`
  - `OnboardingMode = 'first-run' | 'replay'`
  - `OnboardingPersistedStatus = 'completed' | 'dismissed'`
  - `OnboardingPersistedRecord = Readonly<{ version: 1; status: OnboardingPersistedStatus; updatedAt: number }>`
  - `OnboardingStepDefinition = Readonly<{ id: OnboardingStepId; targetId: string; titleKey: TranslationKey; bodyPointerKey: TranslationKey; bodyTouchKey: TranslationKey }>`
  - `ONBOARDING_STORAGE_KEY = 'keyleaf_onboarding_guide_v1'`
  - `readOnboardingRecord(storage?: Pick<Storage, 'getItem'> | null): OnboardingPersistedRecord | null`
  - `writeOnboardingRecord(status: OnboardingPersistedStatus, storage?: Pick<Storage, 'setItem'> | null, nowMs?: number): OnboardingPersistedRecord`
  - `hasOnboardingQueryOverride(search?: string): boolean`
  - `ONBOARDING_STEPS: readonly OnboardingStepDefinition[]`
  - `getOnboardingStepByIndex(index: number): OnboardingStepDefinition`
  - `getStepBodyKey(step: OnboardingStepDefinition, isCoarsePointer: boolean): TranslationKey`

- [ ] **Step 1: Write the failing unit tests for storage, query override, step order, and bilingual copy**

Create `web-canvas/src/workspace-views/onboarding/onboardingSteps.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { translate } from '../../i18n';
import {
  ONBOARDING_STORAGE_KEY,
  hasOnboardingQueryOverride,
  readOnboardingRecord,
  writeOnboardingRecord,
} from './onboardingStorage';
import {
  ONBOARDING_STEPS,
  getOnboardingStepByIndex,
  getStepBodyKey,
} from './onboardingSteps';

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

describe('onboardingStorage & onboardingSteps', () => {
  it('reads null on empty, corrupt JSON, wrong version, or throwing storage', () => {
    expect(readOnboardingRecord(memoryStorage())).toBeNull();
    expect(readOnboardingRecord(memoryStorage({ [ONBOARDING_STORAGE_KEY]: '{bad' }))).toBeNull();
    expect(
      readOnboardingRecord(
        memoryStorage({
          [ONBOARDING_STORAGE_KEY]: JSON.stringify({ version: 2, status: 'completed', updatedAt: 1 }),
        }),
      ),
    ).toBeNull();
    expect(
      readOnboardingRecord(
        memoryStorage({
          [ONBOARDING_STORAGE_KEY]: JSON.stringify({ version: 1, status: 'unknown', updatedAt: 1 }),
        }),
      ),
    ).toBeNull();
    const throwingStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readOnboardingRecord(throwingStorage)).toBeNull();
    expect(() => writeOnboardingRecord('dismissed', throwingStorage, 1234)).not.toThrow();
  });

  it('persists and restores valid completed/dismissed records and checks ?onboarding=1', () => {
    const store = memoryStorage();
    const written = writeOnboardingRecord('completed', store, 999);
    expect(written).toEqual({ version: 1, status: 'completed', updatedAt: 999 });
    expect(readOnboardingRecord(store)).toEqual(written);
    expect(hasOnboardingQueryOverride('?onboarding=1')).toBe(true);
    expect(hasOnboardingQueryOverride('?foo=bar&onboarding=1')).toBe(true);
    expect(hasOnboardingQueryOverride('?onboarding=0')).toBe(false);
    expect(hasOnboardingQueryOverride('')).toBe(false);
  });

  it('defines 4 Flow A steps with pointer/touch copy in both vi and en, zero em-dashes', () => {
    expect(ONBOARDING_STEPS.map((s) => s.id)).toEqual([
      'create-course',
      'start-lecture',
      'studio-ai',
      'open-settings',
    ]);
    expect(getOnboardingStepByIndex(0).targetId).toBe('practice-create-course');
    expect(getOnboardingStepByIndex(99).id).toBe('open-settings');

    for (const step of ONBOARDING_STEPS) {
      const pointerKey = getStepBodyKey(step, false);
      const touchKey = getStepBodyKey(step, true);
      expect(pointerKey).not.toBe(touchKey);
      for (const lang of ['vi', 'en'] as const) {
        const title = translate(lang, step.titleKey);
        const pointerBody = translate(lang, pointerKey);
        const touchBody = translate(lang, touchKey);
        expect(title.trim().length).toBeGreaterThan(0);
        expect(pointerBody).not.toContain('—');
        expect(touchBody).not.toContain('—');
      }
      expect(translate('vi', pointerKey)).toMatch(/^Nhấn/);
      expect(translate('vi', touchKey)).toMatch(/^Chạm/);
      expect(translate('en', pointerKey)).toMatch(/^Click/);
      expect(translate('en', touchKey)).toMatch(/^Tap/);
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun run test -- src/workspace-views/onboarding/onboardingSteps.test.ts` (from `web-canvas/`)
Expected: FAIL because `./onboardingStorage` and `./onboardingSteps` do not exist yet.

- [ ] **Step 3: Add bilingual onboarding & replay translation keys in `web-canvas/src/i18n/translations.ts`**

Add these exact keys to both `en` (before `} as const;`) and `vi` (before `};`) in [translations.ts](file:///e:/Projects/VoiceNote/web-canvas/src/i18n/translations.ts), keeping every string concise, free of emojis, em-dashes (`—`), and banned jargon from `contracts/lexicon/ux-rules.json`:

- `settings.replayGuide`: EN `'Interactive guide'` / VI `'Hướng dẫn tương tác'`
- `settings.replayGuideDesc`: EN `'Walk through courses, mock recording, and Ask AI in 30 seconds.'` / VI `'Xem nhanh cách tạo môn, ghi âm mẫu và hỏi AI trong 30 giây.'`
- `settings.replayGuideAction`: EN `'Replay guide'` / VI `'Xem lại hướng dẫn'`
- `onboarding.inviteAria`: EN `'Quick interactive guide'` / VI `'Gợi ý hướng dẫn nhanh'`
- `onboarding.inviteTitle`: EN `'Quick 30s interactive tour'` / VI `'Làm quen Keyleaf trong 30 giây'`
- `onboarding.inviteDesc`: EN `'Try course setup, mock recording, and Ask AI. Nothing is saved.'` / VI `'Xem thử tạo môn, ghi âm mẫu và hỏi AI. Không lưu dữ liệu rác.'`
- `onboarding.inviteStart`: EN `'Start tour'` / VI `'Bắt đầu hướng dẫn'`
- `onboarding.regionAria`: EN `'Interactive first-time guide'` / VI `'Hướng dẫn tương tác lần đầu'`
- `onboarding.practiceBadge`: EN `'Interactive preview'` / VI `'Chế độ hướng dẫn mẫu'`
- `onboarding.stepCounter`: EN `'{current} / {total}'` / VI `'{current} / {total}'`
- `onboarding.skipAll`: EN `'Skip'` / VI `'Bỏ qua'`
- `onboarding.closeAria`: EN `'Close guide'` / VI `'Đóng hướng dẫn'`
- `onboarding.skipStep`: EN `'Skip step'` / VI `'Bỏ qua bước'`
- `onboarding.nextStep`: EN `'Next'` / VI `'Tiếp theo'`
- `onboarding.doneAction`: EN `'Done'` / VI `'Bắt đầu dùng'`
- `onboarding.cuePointer`: EN `'Click the highlighted button'` / VI `'Tự nhấn nút đang sáng'`
- `onboarding.cueTouch`: EN `'Tap the highlighted button'` / VI `'Tự chạm nút đang sáng'`
- `onboarding.step1Title`: EN `'Create your first course'` / VI `'Tạo môn học đầu tiên'`
- `onboarding.step1BodyPointer`: EN `'Click to organize your lectures by course.'` / VI `'Nhấn để tạo môn học và gom gọn các bài giảng.'`
- `onboarding.step1BodyTouch`: EN `'Tap to organize your lectures by course.'` / VI `'Chạm để tạo môn học và gom gọn các bài giảng.'`
- `onboarding.step2Title`: EN `'Try a mock recording'` / VI `'Ghi âm bài giảng mẫu'`
- `onboarding.step2BodyPointer`: EN `'Click to preview live capture and structured notes.'` / VI `'Nhấn để xem thử ghi âm và tự động tạo ghi chú.'`
- `onboarding.step2BodyTouch`: EN `'Tap to preview live capture and structured notes.'` / VI `'Chạm để xem thử ghi âm và tự động tạo ghi chú.'`
- `onboarding.step3Title`: EN `'Ask AI with timestamps'` / VI `'Hỏi AI theo mốc thời gian'`
- `onboarding.step3BodyPointer`: EN `'Click to open Ask AI with linked audio timestamps.'` / VI `'Nhấn để mở Hỏi AI kèm dẫn chứng mốc ghi âm.'`
- `onboarding.step3BodyTouch`: EN `'Tap to open Ask AI with linked audio timestamps.'` / VI `'Chạm để mở Hỏi AI kèm dẫn chứng mốc ghi âm.'`
- `onboarding.step4Title`: EN `'Settings and replay'` / VI `'Cài đặt và xem lại hướng dẫn'`
- `onboarding.step4BodyPointer`: EN `'Click to switch language, note style, or replay anytime.'` / VI `'Nhấn để đổi ngôn ngữ, kiểu ghi chú hoặc mở lại hướng dẫn.'`
- `onboarding.step4BodyTouch`: EN `'Tap to switch language, note style, or replay anytime.'` / VI `'Chạm để đổi ngôn ngữ, kiểu ghi chú hoặc mở lại hướng dẫn.'`
- `onboarding.practiceCourseTitle`: EN `'Algorithms'` / VI `'Giải thuật'`
- `onboarding.practiceLectureTitle`: EN `'Binary Search Overview'` / VI `'Tổng quan Tìm kiếm nhị phân'`
- `onboarding.practiceMockRecording`: EN `'Mock recording preview...'` / VI `'Đang mô phỏng ghi âm...'`
- `onboarding.practiceNoteHeading`: EN `'Key Concept'` / VI `'Ý chính'`
- `onboarding.practiceNoteBody`: EN `'Divide the sorted range in half each step for logarithmic lookup.'` / VI `'Chia đôi dãy đã sắp xếp sau mỗi bước để tìm nhanh theo logarit.'`
- `onboarding.practiceAiQuestion`: EN `'Why does binary search require sorted input?'` / VI `'Vì sao tìm kiếm nhị phân cần dãy đã sắp xếp?'`
- `onboarding.practiceAiAnswer`: EN `'Ordering lets each comparison safely eliminate half of the remaining items.'` / VI `'Thứ tự tăng dần giúp mỗi lần so sánh loại bỏ an toàn một nửa phần tử còn lại.'`

- [ ] **Step 4: Implement `onboardingTypes.ts`, `onboardingStorage.ts`, and `onboardingSteps.ts`**

Create the 3 files inside `web-canvas/src/workspace-views/onboarding/` implementing the exact exported interfaces above:
- `onboardingTypes.ts`: also export `RectBox`, `CardPlacement = 'bottom' | 'top' | 'right' | 'left'`, `MobileDockPosition = 'bottom' | 'top'`, and `SpotlightLayout` (`cutout`, `cardTop`, `cardLeft`, `placement`, `beakOffset`, `mobileDock`).
- `onboardingStorage.ts`: validate `version === 1`, `status === 'completed' || status === 'dismissed'`, `typeof updatedAt === 'number' && Number.isFinite(updatedAt)`; wrap storage calls in `try/catch`.
- `onboardingSteps.ts`: clamp `getOnboardingStepByIndex` cleanly into `[0, ONBOARDING_STEPS.length - 1]`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `bun run test -- src/workspace-views/onboarding/onboardingSteps.test.ts src/i18n/translations.test.ts src/workspace-views/uxAudit.test.ts` (from `web-canvas/`)
Expected: PASS (all 3 test files green, zero jargon/emoji/em-dash violations).

- [ ] **Step 6: Commit**

```bash
git add web-canvas/src/i18n/translations.ts web-canvas/src/workspace-views/onboarding/onboardingTypes.ts web-canvas/src/workspace-views/onboarding/onboardingStorage.ts web-canvas/src/workspace-views/onboarding/onboardingSteps.ts web-canvas/src/workspace-views/onboarding/onboardingSteps.test.ts
git commit -m "feat(onboarding): add types, persistence storage, step definitions, and VI/EN copy"
```

---

### Task 2: Spotlight Geometry, Adaptive Desktop Popover Flip & Mobile Collision Solver

**Files:**
- Create: `web-canvas/src/workspace-views/onboarding/useTargetGeometry.ts`
- Modify: `web-canvas/src/workspace-views/onboarding/onboardingSteps.test.ts`

**Interfaces:**
- Consumes: `RectBox`, `CardPlacement`, `MobileDockPosition`, `SpotlightLayout` from `./onboardingTypes`
- Produces:
  - `computeSpotlightLayout(params: Readonly<{ targetRect: RectBox; targetRadiusPx: number; cardSize: Readonly<{ width: number; height: number }>; viewport: Readonly<{ width: number; height: number }>; isCompact: boolean }>): SpotlightLayout`
  - `useTargetGeometry(params: Readonly<{ targetId: string | null; active: boolean; isCompact: boolean; cardRef: RefObject<HTMLElement | null> }>): Readonly<{ targetRect: RectBox | null; layout: SpotlightLayout | null; targetElement: HTMLElement | null }>`

- [ ] **Step 1: Add failing unit tests for `computeSpotlightLayout` to `onboardingSteps.test.ts`**

Append tests asserting:
1. Cutout pads target by `8px` (`x - 8`, `y - 8`, `width + 16`, `height + 16`), clamps within `[0, viewport]`, and computes concentric radius `clamp(targetRadiusPx, 10, 24) + 6`.
2. Desktop (`isCompact: false`, `1280x800`): target near top chooses `'bottom'` placement with `14px` gap and clamps `cardLeft` within `12px` viewport margin; target near bottom flips to `'top'`; target spanning full height near left flips to `'right'`; target near right flips to `'left'`; `beakOffset` stays clamped inside `[22, cardWidth - 22]`.
3. Compact Mobile (`isCompact: true`, `390x844`): target at top/middle (`y = 200, h = 44`) yields `mobileDock: 'bottom'`; target in the bottom `210px` zone (`y = 740, h = 56`, e.g., `RecorderPill`) yields `mobileDock: 'top'` so the coach card never covers the spotlighted button.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun run test -- src/workspace-views/onboarding/onboardingSteps.test.ts` (from `web-canvas/`)
Expected: FAIL because `./useTargetGeometry` does not exist yet.

- [ ] **Step 3: Implement `useTargetGeometry.ts`**

Create `web-canvas/src/workspace-views/onboarding/useTargetGeometry.ts`:
- `computeSpotlightLayout`: pure deterministic geometry solver matching Spec Section 7.1 & 7.2 (`8px` cutout padding, `14px` desktop popover gap, `12px` viewport margin, placement priority `bottom` -> `top` -> `right` -> `left`, mobile bottom-zone threshold `210px`).
- `useTargetGeometry`: queries `[data-onboarding-target="${targetId}"]` inside the document, verifies `rect.width > 0 && rect.height > 0`, reads `parseFloat(getComputedStyle(el).borderTopLeftRadius) || 12`, and stays synchronized via `ResizeObserver`, `MutationObserver`, capture-phase `scroll`, `resize`, and `window.visualViewport?.addEventListener('resize', ...)`. Uses `requestAnimationFrame` coalescing and cleans up all observers on unmount.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun run test -- src/workspace-views/onboarding/onboardingSteps.test.ts` (from `web-canvas/`)
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web-canvas/src/workspace-views/onboarding/useTargetGeometry.ts web-canvas/src/workspace-views/onboarding/onboardingSteps.test.ts
git commit -m "feat(onboarding): add spotlight cutout geometry and adaptive popover layout solver"
```

---

### Task 3: Onboarding State Machine Hook (`useOnboardingGuide`)

**Files:**
- Create: `web-canvas/src/workspace-views/onboarding/useOnboardingGuide.ts`
- Create: `web-canvas/src/workspace-views/onboarding/useOnboardingGuide.dom.test.tsx`

**Interfaces:**
- Consumes: `OnboardingMode`, `OnboardingPhase`, `OnboardingStepId` from `./onboardingTypes`; `readOnboardingRecord`, `writeOnboardingRecord`, `hasOnboardingQueryOverride` from `./onboardingStorage`; `ONBOARDING_STEPS` from `./onboardingSteps`
- Produces:
  - `UseOnboardingGuideOptions`:
    ```ts
    export type UseOnboardingGuideOptions = Readonly<{
      hydrated: boolean;
      cloudSyncing: boolean;
      authBlocked: boolean;
      activeView: string;
      courseCount: number;
      lectureCount: number;
      isCapturing: boolean;
      hasOpenWorkspaceOverlay: boolean;
      onOpenSettingsAfterComplete?: () => void;
    }>;
    ```
  - `PracticeStageState = Readonly<{ sampleCourseCreated: boolean; mockRecordingPhase: 'idle' | 'recording' | 'captured'; mockAiOpened: boolean }>`
  - `OnboardingGuideController`:
    ```ts
    export type OnboardingGuideController = Readonly<{
      phase: OnboardingPhase;
      mode: OnboardingMode;
      stepIndex: number;
      stepId: OnboardingStepId;
      totalSteps: number;
      suspended: boolean;
      practiceState: PracticeStageState;
      startTour: () => void;
      replayGuide: () => void;
      triggerStepAction: (stepId: OnboardingStepId) => void;
      advanceStep: () => void;
      dismissGuide: () => void;
      completeGuide: (opts?: { openSettings?: boolean }) => void;
    }>;
    ```
  - `useOnboardingGuide(options: UseOnboardingGuideOptions): OnboardingGuideController`

- [ ] **Step 1: Write the failing DOM hook tests in `useOnboardingGuide.dom.test.tsx`**

Write Vitest + `@testing-library/react` tests covering every critical transition and Review Focus failure mode:
1. Waits while `hydrated: false` or `cloudSyncing: true` or `authBlocked: true`, then transitions to `phase: 'invite'` once `hydrated: true && !cloudSyncing && !authBlocked && courseCount === 0 && lectureCount === 0` with empty storage.
2. External hydration abort: while `phase === 'invite'`, rerendering with `courseCount: 2` transitions immediately to `phase: 'idle'` WITHOUT writing to `localStorage`.
3. Modal & DOM dialog suspension: sets `suspended: true` while `hasOpenWorkspaceOverlay: true` OR while a `<div role="dialog">` exists in `document.body` (and restores `suspended: false` when removed).
4. `startTour()` enters `phase: 'active'`, `mode: 'first-run'`, `stepIndex: 0`. Clicking `triggerStepAction('create-course')` sets `sampleCourseCreated: true` and advances to `stepIndex: 1`; `triggerStepAction('start-lecture')` sets `mockRecordingPhase: 'recording'` immediately, then after `1300ms` (with fake timers) sets `'captured'` and advances to `stepIndex: 2`; `triggerStepAction('studio-ai')` sets `mockAiOpened: true` and after `900ms` advances to `stepIndex: 3`; `triggerStepAction('open-settings')` persists `status: 'completed'`, resets `phase: 'idle'` + resets `practiceState`, and calls `onOpenSettingsAfterComplete`.
5. `prefers-reduced-motion: reduce`: `triggerStepAction('start-lecture')` and `triggerStepAction('studio-ai')` advance immediately without waiting for `1300ms`/`900ms` animation timers.
6. `replayGuide()` enters `phase: 'active'`, `mode: 'replay'`, `stepIndex: 0` even when `courseCount > 0` and storage already has `'completed'`; `advanceStep()` steps `0 -> 1 -> 2 -> 3` populating preceding practice visual flags so every target stays mounted.
7. `Escape` key dismisses `'invite'` or `'active'` and persists `'dismissed'`, EXCEPT when a `[role="dialog"]` or `[role="alertdialog"]` is present in `document.body` (in which case `Escape` yields and does NOT dismiss).
8. `?onboarding=1` query override opens directly into `phase: 'active'`, `mode: 'first-run'`, `stepIndex: 0` once hydrated.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun run test -- src/workspace-views/onboarding/useOnboardingGuide.dom.test.tsx` (from `web-canvas/`)
Expected: FAIL because `./useOnboardingGuide` does not exist yet.

- [ ] **Step 3: Implement `useOnboardingGuide.ts`**

Create `web-canvas/src/workspace-views/onboarding/useOnboardingGuide.ts` implementing `useOnboardingGuide(options)`:
- Observe DOM `[role="dialog"], [role="alertdialog"]` via a lightweight `MutationObserver` on `document.body` only when `phase === 'invite'` (since `'active'` owns the practice stage) and combine with `hasOpenWorkspaceOverlay` for `suspended`.
- Track active preview timeouts in a `ref` and clear them on step skip, dismiss, complete, or unmount (preventing stale timer advances after a user clicks Skip!).
- Read `window.matchMedia('(prefers-reduced-motion: reduce)').matches` at trigger time to decide `1300ms` / `900ms` vs immediate (`0ms`) mock preview progression.
- On `completeGuide({ openSettings })` or `dismissGuide()`, persist record via `writeOnboardingRecord`, reset `practiceState` to clean defaults, set `phase: 'idle'`, and invoke `onOpenSettingsAfterComplete?.()` only when `openSettings === true`.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun run test -- src/workspace-views/onboarding/useOnboardingGuide.dom.test.tsx` (from `web-canvas/`)
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add web-canvas/src/workspace-views/onboarding/useOnboardingGuide.ts web-canvas/src/workspace-views/onboarding/useOnboardingGuide.dom.test.tsx
git commit -m "feat(onboarding): add onboarding state machine hook with cloud-sync and dialog guards"
```

---

### Task 4: Visual-Only Ghost Cursor Cue, Practice Stage, Liquid Glass Overlay & CSS

**Files:**
- Create: `web-canvas/src/workspace-views/onboarding/onboardingGuide.css`
- Create: `web-canvas/src/workspace-views/onboarding/GhostCursorCue.tsx`
- Create: `web-canvas/src/workspace-views/onboarding/OnboardingPracticeStage.tsx`
- Create: `web-canvas/src/workspace-views/onboarding/OnboardingSpotlightOverlay.tsx`
- Create: `web-canvas/src/workspace-views/onboarding/index.ts`
- Create: `web-canvas/src/workspace-views/onboarding/onboardingGuide.dom.test.tsx`

**Interfaces:**
- Consumes: `OnboardingGuideController`, `PracticeStageState` from `./useOnboardingGuide`; `useTargetGeometry` from `./useTargetGeometry`; `ONBOARDING_STEPS`, `getOnboardingStepByIndex`, `getStepBodyKey` from `./onboardingSteps`; `useI18n` from `../../i18n`; `CustomButton`, `FluidDropletOrb`, `Icon`, `KeyleafLogo` from `../../ui-primitives`; `FluidSoundVisualizer` from `../FluidSoundVisualizer`; `AppTheme` from `../../bridge-client/types`
- Produces:
  - `GhostCursorCueProps = Readonly<{ targetRect: RectBox | null; stepKey: string; isCoarsePointer: boolean; reducedMotion: boolean }>`
  - `GhostCursorCue(props: GhostCursorCueProps): JSX.Element | null`
  - `OnboardingPracticeStageProps = Readonly<{ theme: AppTheme; isCompact: boolean; activeStepId: OnboardingStepId; practiceState: PracticeStageState; onTriggerStepAction: (stepId: OnboardingStepId) => void }>`
  - `OnboardingPracticeStage(props: OnboardingPracticeStageProps): JSX.Element`
  - `OnboardingSpotlightOverlayProps = Readonly<{ controller: OnboardingGuideController; theme: AppTheme; isCompact: boolean }>`
  - `OnboardingSpotlightOverlay(props: OnboardingSpotlightOverlayProps): JSX.Element | null`
  - Barrel export in `onboarding/index.ts`

- [ ] **Step 1: Write the failing component DOM tests in `onboardingGuide.dom.test.tsx`**

Create `web-canvas/src/workspace-views/onboarding/onboardingGuide.dom.test.tsx` asserting:
1. **Welcome Invite (`phase: 'invite'`):** renders Liquid Glass card (`data-testid="onboarding-invite-card"`, `role="region"`), does NOT render a full-screen spotlight scrim, clicking `Start tour` calls `startTour`, clicking `Skip` or close `×` calls `dismissGuide`, returns `null` when `suspended: true`.
2. **Ghost Cursor Visual-Only & Proximity Yield Invariant:** mounts `GhostCursorCue` next to a real `<button onClick={spy}>` — verifies `data-testid="onboarding-ghost-cursor"` has `aria-hidden="true"` and CSS class enforcing `pointer-events: none`, advances timers across multiple glide + press + ripple cycles (`5000ms`), and asserts `spy` was called **`0` times**! Dispatches `pointermove` within `40px` of target rect and verifies `data-yielded="true"`; moves pointer `300px` away and advances `2300ms` to verify `data-yielded="false"`.
3. **Coarse Touch & Reduced Motion:** with `isCoarsePointer: true`, renders `data-cue-kind="touch"` (tap ring, zero mouse arrow SVG); with `reducedMotion: true`, `GhostCursorCue` renders `null`.
4. **Full 4-Step Interactive Practice Flow (`phase: 'active'`):**
   - Renders `OnboardingPracticeStage` + `<svg data-testid="onboarding-scrim">` + `data-testid="onboarding-coach-card"` (`role="region"` + `.kl-glass-surface`) + `aria-live="polite"` announcer.
   - Verifies Step 1 shows `1 / 4` and `Skip step` (in `first-run`) vs `Next` (in `replay`).
   - Clicking `data-onboarding-target="practice-create-course"` calls `triggerStepAction('create-course')`; Step 2 shows mock recording preview state when `mockRecordingPhase === 'recording'`; Step 3 renders `[00:04]` citation when `mockAiOpened === true`; Step 4 shows primary `Done` button calling `completeGuide({ openSettings: false })`.
   - Verifies zero native HTML `title=` attributes, zero emojis, zero em-dashes (`—`), and `min-h-[44px]`/`min-w-[44px]` classes on every interactive button inside the invite and coach card.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun run test -- src/workspace-views/onboarding/onboardingGuide.dom.test.tsx` (from `web-canvas/`)
Expected: FAIL because the component files do not exist yet.

- [ ] **Step 3: Implement `onboardingGuide.css`**

Create `web-canvas/src/workspace-views/onboarding/onboardingGuide.css` pinning all visual & accessibility rules from Spec Section 7:
- `.kl-onboarding-invite-shell` (`position: fixed; z-index: 35; pointer-events: none`) with `.kl-onboarding-invite-card` (`pointer-events: auto; border-radius: 16px`), bottom-right on Desktop (`right: 20px; bottom: 20px; width: min(332px, calc(100vw - 24px))`) and bottom safe-area on Mobile (`left: 12px; right: 12px; bottom: max(14px, env(safe-area-inset-bottom))`).
- `.kl-onboarding-portal` (`position: fixed; inset: 0; z-index: 45; overflow: hidden`).
- `.kl-onboarding-scrim` (`position: fixed; inset: 0; pointer-events: none`), `.kl-onboarding-scrim-fill` (`fill: rgba(15, 23, 42, 0.34)` light / `rgba(0, 0, 0, 0.56)` dark), smooth cutout rect transition (`260ms var(--ease-apple-spring)`).
- `.kl-onboarding-halo` (`position: fixed; pointer-events: none; border: 2px solid var(--accent); box-shadow: 0 0 0 4px var(--accent-soft-alpha)` — zero CSS `gradient()`!).
- `.kl-onboarding-card` (`pointer-events: auto; border-radius: 16px` desktop / `18px` mobile) with opaque fallback under `@media (prefers-reduced-transparency: reduce), (prefers-contrast: more)` (`background-color: var(--glass-bg-opaque); backdrop-filter: none; border: 1.5px solid var(--border-strong)`).
- `.kl-ghost-cursor` (`position: fixed; top: 0; left: 0; pointer-events: none; user-select: none; will-change: transform, opacity`), GPU press keyframes (`scale(1) -> scale(0.84) rotate(-3deg) -> scale(1)`), concentric `.kl-ghost-ripple` (`scale(0.35 -> 2.15)`, `opacity: 0.55 -> 0`, `520ms cubic-bezier(0.16, 1, 0.3, 1)`), and `.kl-touch-cue` ring animation for coarse pointers.
- `@media (prefers-reduced-motion: reduce)` disabling all transitions and animations inside `.kl-onboarding-*`.

- [ ] **Step 4: Implement `GhostCursorCue.tsx`**

Create `web-canvas/src/workspace-views/onboarding/GhostCursorCue.tsx`:
- Renders `null` when `reducedMotion || !targetRect`.
- Computes target hotspot `(cx, cy)`. Stores previous step's `(prevCx, prevCy)` in a ref so the cursor visibly glides from Step N to Step N+1 along `--ease-apple-spring` (`680ms` via `transform: translate3d(...)`, never animating `top`/`left`), then pauses `220ms`, triggers press + ripple cycle (`360ms`), and repeats gently every `2400ms`.
- Attaches passive `window` `pointermove` listener: sets `yielded = true` immediately whenever distance to `targetRect` is `<= 72px`, and restores `yielded = false` after `2200ms` outside `72px`.
- Renders crisp inline vector arrow (`data-cue-kind="pointer"`, `#0f172a` fill + `1.75px` `#ffffff` stroke) when `!isCoarsePointer`, or concentric translucent tap cue (`data-cue-kind="touch"`) when `isCoarsePointer`. Never touches or clicks the underlying DOM target.

- [ ] **Step 5: Implement `OnboardingPracticeStage.tsx`**

Create `web-canvas/src/workspace-views/onboarding/OnboardingPracticeStage.tsx`:
- Renders a full-viewport (`position: fixed; inset: 0`) faithful Keyleaf studio shell (using `--bg-canvas`, `--bg-rail`, `--border-hairline`, `KeyleafLogo`, `CustomButton`, `Icon`, `FluidDropletOrb`, `FluidSoundVisualizer`) that adapts cleanly between Desktop (`>= 960px`: top strip + centered canvas + right Studio Rail) and Compact Mobile (`< 960px`: glass header + centered canvas + bottom floating `RecorderPill`-styled bar).
- Mounts all 4 interactive practice targets with `data-onboarding-target` attributes (`practice-create-course`, `practice-start-lecture`, `practice-studio-ai`, `practice-open-settings`) and `>= 44x44px` hit targets, wired exclusively to `onTriggerStepAction(stepId)` (zero real storage/capture/audio calls).
- Shows a quiet top pill badge (`Interactive preview` / `Chế độ hướng dẫn mẫu`), renders sample course pill once `sampleCourseCreated` is true, renders animated `FluidSoundVisualizer` + mock timer + 2 sample note blocks with `[00:04]` chip when `mockRecordingPhase !== 'idle'`, and renders the sample grounded AI Q&A citing `[00:04]` when `mockAiOpened` is true.

- [ ] **Step 6: Implement `OnboardingSpotlightOverlay.tsx` and `index.ts`**

Create `web-canvas/src/workspace-views/onboarding/OnboardingSpotlightOverlay.tsx` and `index.ts`:
- Imports `./onboardingGuide.css`.
- Uses `createPortal(..., document.body)`.
- Tracks reactive `matchMedia('(pointer: coarse)')` and `matchMedia('(prefers-reduced-motion: reduce)')`.
- In `phase === 'invite'` (when `!suspended`): renders the non-blocking Apple Liquid Glass Welcome Invite card (`data-testid="onboarding-invite-card"`, `role="region"`).
- In `phase === 'active'`: renders `OnboardingPracticeStage` + `<svg data-testid="onboarding-scrim">` evenodd cutout mask (`useId()` for unique mask ID!) + `div.kl-onboarding-halo` + adaptive Liquid Glass Coach Card (`data-testid="onboarding-coach-card"`, `role="region"`, pill progress dots, `1 / 4`, `Skip`, `×`, pointer/touch verb copy, `Skip step` in `first-run` / `Next` in `replay` / primary `Done` on Step 4) + `GhostCursorCue` + visually-hidden `aria-live="polite"` step announcer.

- [ ] **Step 7: Run tests to verify they pass**

Run: `bun run test -- src/workspace-views/onboarding/onboardingGuide.dom.test.tsx src/workspace-views/uxAudit.test.ts` (from `web-canvas/`)
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add web-canvas/src/workspace-views/onboarding/
git commit -m "feat(onboarding): build Liquid Glass spotlight overlay, ghost cursor cue, and mock practice stage"
```

---

### Task 5: WorkspaceShell & SettingsDialog Integration

**Files:**
- Modify: `web-canvas/src/workspace-views/SettingsDialog.tsx:48-80` and `web-canvas/src/workspace-views/SettingsDialog.tsx:848-856`
- Modify: `web-canvas/src/workspace-views/WorkspaceShell.tsx` (imports, hook wiring, `SettingsDialog` prop, `OnboardingSpotlightOverlay` render)
- Modify: `web-canvas/src/workspace-views/onboarding/onboardingGuide.dom.test.tsx` (add `SettingsDialog` replay row + `WorkspaceShell` integration test)

**Interfaces:**
- Consumes: `useOnboardingGuide`, `OnboardingSpotlightOverlay` from `./onboarding`
- Produces:
  - `SettingsDialogProps.onReplayOnboarding?: () => void`
  - Settings General replay button (`data-testid="settings-replay-onboarding"`)

- [ ] **Step 1: Add failing integration tests for `SettingsDialog` replay row and `WorkspaceShell` mounting in `onboardingGuide.dom.test.tsx`**

Append tests asserting:
1. Rendering `<SettingsDialog open onReplayOnboarding={spy} ... />` displays the replay section (`data-testid="settings-replay-onboarding"`), and clicking it invokes `onClose` and `onReplayOnboarding`.
2. Rendering `<WorkspaceShell />` with an empty local workspace shows `data-testid="onboarding-invite-card"` after hydration; clicking `Start tour` opens `data-testid="onboarding-coach-card"` at `1 / 4`; finishing Step 4 closes onboarding cleanly while leaving `courses` empty and `Ready for your first lecture` visible; clicking `Settings` -> `Replay guide` opens `data-testid="onboarding-coach-card"` in `replay` mode with the `Next` button visible.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun run test -- src/workspace-views/onboarding/onboardingGuide.dom.test.tsx` (from `web-canvas/`)
Expected: FAIL because `SettingsDialog` has no replay row and `WorkspaceShell` has not mounted onboarding yet.

- [ ] **Step 3: Wire `onReplayOnboarding` into `SettingsDialog.tsx`**

In [SettingsDialog.tsx](file:///e:/Projects/VoiceNote/web-canvas/src/workspace-views/SettingsDialog.tsx):
- Add `onReplayOnboarding?: () => void;` to `SettingsDialogProps` and destructure it.
- Right below `settings-language-section` (before the divider into `settings-section-ai`), when `onReplayOnboarding` is provided, render a clean row matching Keyleaf's Settings styling (`settings.replayGuide`, `settings.replayGuideDesc`, and a `CustomButton variant="secondary" visualSize="sm" data-testid="settings-replay-onboarding"` with `<Icon name="help-circle" size={14} />` that calls `onClose()` then `onReplayOnboarding()`).

- [ ] **Step 4: Wire `useOnboardingGuide` and `OnboardingSpotlightOverlay` into `WorkspaceShell.tsx`**

In [WorkspaceShell.tsx](file:///e:/Projects/VoiceNote/web-canvas/src/workspace-views/WorkspaceShell.tsx):
- Import `OnboardingSpotlightOverlay` and `useOnboardingGuide` from `./onboarding`.
- Compute `hasOpenWorkspaceOverlay` from existing modal/drawer booleans (`courseDialogOpen || newLecturePrompt !== null || settingsOpen || globalSearchOpen || exportModalOpen || confirmDialog !== null || fileSummaryLecture !== null || sidebarOpen || studioControlsOpen || studioRailSheetOpen || mobileAskSheetOpen || desktopAskOpen || homeAskOpen || courseAskCourseId !== null`).
- Call `useOnboardingGuide({ hydrated: doc.hydrated, cloudSyncing: cloudSession.syncStatus?.status === 'syncing', authBlocked: cloudSession.authBootstrapping || cloudSession.requiresAuthGate, activeView, courseCount: doc.state.courses.length, lectureCount: doc.state.lectures.length, isCapturing, hasOpenWorkspaceOverlay, onOpenSettingsAfterComplete: () => setSettingsOpen(true) })`.
- Pass `onReplayOnboarding={onboarding.replayGuide}` to `<SettingsDialog />`.
- Render `<OnboardingSpotlightOverlay controller={onboarding} theme={vault.state.theme} isCompact={isCompact} />` right before `<ToastViewport isCompact={isCompact} />`.

- [ ] **Step 5: Run full static, unit, DOM, UX audit, seam-gate, and build verification**

Run from `web-canvas/`:
- `bun run typecheck`
- `bun run test`
- `bun run build`
Expected: ALL pass with zero errors, zero UX audit violations, zero ADR-001 seam regressions, and clean production build.

- [ ] **Step 6: Commit**

```bash
git add web-canvas/src/workspace-views/SettingsDialog.tsx web-canvas/src/workspace-views/WorkspaceShell.tsx web-canvas/src/workspace-views/onboarding/onboardingGuide.dom.test.tsx
git commit -m "feat(onboarding): integrate interactive guide and Settings replay trigger into WorkspaceShell"
```

---

### Task 6: Playwright E2E Verification & Full Repository Harness

**Files:**
- Create: `web-canvas/e2e/onboarding-guide.spec.ts`

**Interfaces:**
- Consumes: `data-testid="onboarding-invite-card"`, `data-testid="onboarding-coach-card"`, `data-testid="onboarding-scrim"`, `data-testid="onboarding-ghost-cursor"`, `data-testid="settings-replay-onboarding"`, `data-onboarding-target="practice-*"`
- Produces: End-to-end Playwright coverage verified across Desktop (`1244x780`), Split (`600x780`), Portrait (`780x1244`), and WebKit Mobile (`390x844`)

- [ ] **Step 1: Write Playwright E2E spec `web-canvas/e2e/onboarding-guide.spec.ts`**

Create `web-canvas/e2e/onboarding-guide.spec.ts` verifying:
1. **First-run invite & complete 4-step interactive mock walkthrough:**
   - Loads `/` -> sees `onboarding-invite-card` without blocking `Switch to dark mode` or `New Course`.
   - Clicks `Start tour` -> verifies `onboarding-scrim`, `onboarding-coach-card` (`1 / 4`), and `onboarding-ghost-cursor` (`pointer-events: none`, zero synthetic clicks after waiting `1200ms`).
   - Clicks highlighted `practice-create-course` -> advances to `2 / 4` -> clicks `practice-start-lecture` -> verifies mock recording preview (`Mock recording preview...`) and automatic advance to `3 / 4` without triggering real mic permissions -> clicks `practice-studio-ai` -> verifies `[00:04]` citation and advance to `4 / 4` -> clicks `Done` -> exits cleanly back to `Ready for your first lecture` with `0` courses created, persists across `page.reload()`.
2. **Skip step, Skip all & Escape persistence:**
   - Loads `/?onboarding=1` -> clicks `Skip step` on Step 1 -> lands on `2 / 4` -> presses `Escape` -> guide closes and stays dismissed after `page.reload()`.
3. **Settings Replay mode with `Next` button on populated workspace:**
   - Seeds/creates a course -> opens `Settings` -> clicks `Replay guide` -> verifies `Next` button steps `1 / 4 -> 2 / 4 -> 3 / 4 -> 4 / 4 -> Done` cleanly without altering existing courses or starting real recording.
4. **Apple HIG Visual & Accessibility Guardrails (Light + Dark, Desktop + Mobile `390x844`, Reduced Motion):**
   - Verifies zero horizontal overflow (`scrollWidth <= innerWidth`), zero CSS `gradient(` on `.kl-onboarding-card`/`.kl-onboarding-halo`/buttons, every visible onboarding button `>= 44x44px`, compact mobile Step 2 bottom-target docks coach card at `data-mobile-dock="top"`, and `emulateMedia({ reducedMotion: 'reduce' })` hides `onboarding-ghost-cursor`.

- [ ] **Step 2: Run new E2E spec + existing E2E regression suites**

Run from `web-canvas/`:
- `bun run test:e2e -- e2e/onboarding-guide.spec.ts e2e/smoke.spec.ts e2e/ux-audit.spec.ts e2e/flows-a-to-f.spec.ts e2e/webkit-guardrails.spec.ts`
Expected: ALL Playwright tests pass across projects (zero regressions in existing suites!).

- [ ] **Step 3: Run Keyleaf repository verification harness**

Run from repository root:
- `node scripts/verify.mjs`
Expected: ALL checks pass (`exit 0`).

- [ ] **Step 4: Commit**

```bash
git add web-canvas/e2e/onboarding-guide.spec.ts
git commit -m "test(onboarding): add Playwright E2E coverage for interactive Liquid Glass onboarding guide"
```
