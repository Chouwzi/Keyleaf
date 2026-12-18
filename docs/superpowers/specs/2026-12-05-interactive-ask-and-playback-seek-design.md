# Interactive Ask Co-Editor, Sample-Accurate Audio Seek & Custom-Only Instructions Design

**Date:** 2026-12-05  
**Scope:** (1) Interactive note editing/translation/transformation inside **Ask** with 1-click **Undo**, (2) sample-accurate Web Audio `AudioBuffer` seeking + drag-isolated scrubber to fix snap-back on `Jump`/drag, and (3) showing **Your instructions** strictly when **Note style** is `Custom instructions`.

## 1. Goals & User Decisions

- **Option 1 Approved (Direct Apply + 1-Click Undo in Ask):**
  - Users can ask questions normally OR ask AI in natural language to interact with the session summary (e.g., *"Dịch toàn bộ bài sang tiếng Việt"*, *"Rút gọn phần này"*, *"Thêm ví dụ minh họa"*, *"Xóa các câu dẫn thừa"*).
  - When AI emits note operations (`update_block`, `insert_after`, `append_block`, `retract_block`), they apply directly to `PcNotebookStore` / `BrowserMockAdapter` (including previously `user_locked` blocks since the user explicitly requested the edit) and hydrate `LivingEditor` immediately while preserving `[MM:SS]` audio timestamps.
  - Each edit-applying assistant turn stores a pre-edit `NoteBlock[]` snapshot keyed by `actionId` and displays an inline confirmation card (`Updated N notes` + `Undo` button) inside `LectureAssistantPanel.tsx`.
- **Audio Seek / Scrubber Snap-Back Root-Cause Fix:**
  - Chromium `MediaRecorder` WebM streams omit `Duration` and `Cues` index headers (`audio.duration === Infinity`), causing `<audio>.currentTime = X` to clamp or snap back to the old playback offset on the next 250ms `PlaybackProgress` tick, while `AudioPlayerBar` simultaneously fought user pointer drags by firing `onSeek` on every `pointermove` pixel.
  - `PcAudioPlayerController` decodes saved `Blob`s via `AudioContext.decodeAudioData` into a cached `AudioBuffer` and plays via `AudioBufferSourceNode.start(0, offsetSec)` for 0ms sample-accurate seeking to any second (`00:00` to `End`), with `loadedmetadata`-awaited `<audio>` fallback when `decodeAudioData` is absent in test mocks.
  - `AudioPlayerBar` isolates drag state (`scrubPositionMs`) during pointer dragging and commits `onSeek` cleanly on pointer release / keyboard step.
- **Custom Instructions Visibility:**
  - `Your instructions` textarea renders **only** when `summaryStyle === 'custom'` across `DesktopStudioRail.tsx`, `MobileStudioControlsSheet.tsx`, and `SettingsDialog.tsx`.

## 2. Constraints

- `0` edits to `web-canvas/src/bridge-client/types.ts`.
- Respect all `liveStreamCoverage.test.ts` module line ceilings (`pcAiClient.ts < 480`, `pcAiPipeline.ts < 640`, `pcLectureRefiner.ts < 380`, `browserLiveAdapter.ts < 645`).
- Preserve existing UX static audit rules (`uxAudit.test.ts`) and existing `qaAssistant.dom.test.tsx` / `migratedStitchUi.dom.test.tsx` contracts.
