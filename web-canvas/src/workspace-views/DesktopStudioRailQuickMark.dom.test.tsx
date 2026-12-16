// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Course, Lecture } from '../bridge-client/types';
import { I18nProvider } from '../i18n';
import { ToastProvider } from '../ui-primitives';
import { DesktopStudioRail } from './DesktopStudioRail';
import { QuickMarkBar } from './QuickMarkBar';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

const COURSE: Course = {
  id: 'course_1',
  title: 'DSA Roadmap',
  colorHex: '#2563EB',
  glossaryHint: '',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const LECTURE: Lecture = {
  id: 'lec_1',
  courseId: COURSE.id,
  title: '1000 LeetCode Strategy',
  status: 'RECORDING',
  startedAt: 1_700_000_000_000,
  endedAt: null,
  durationMs: 60_000,
  audioPath: '',
};

function renderRail(opts: {
  showRecordingNotice: boolean;
  canEditNotes?: boolean;
  onMark?: (kind: string) => void;
}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onMark = opts.onMark ?? vi.fn();

  act(() => {
    root!.render(
      <I18nProvider>
        <ToastProvider>
          <DesktopStudioRail
            theme="light"
            activeLecture={LECTURE}
            activeCourse={COURSE}
            blocks={[]}
            audioStatus={{
              captureState: 'RECORDING',
              lectureId: LECTURE.id,
              rmsDb: -24,
              elapsedMs: 60_000,
              isSilenced: false,
              pendingChunks: 0,
            }}
            playback={{
              lectureId: null,
              isPlaying: false,
              positionMs: 0,
              durationMs: 0,
              speed: 1,
            }}
            showRecordingNotice={opts.showRecordingNotice}
            isMeetingSource={opts.showRecordingNotice}
            highlightedBlockId={null}
            onStartLecture={vi.fn()}
            onPauseLecture={vi.fn()}
            onRequestStopLecture={vi.fn()}
            onSelectHeading={vi.fn()}
            canEditNotes={opts.canEditNotes ?? true}
            onToggleEditMode={vi.fn()}
            quickMarkSlot={
              <QuickMarkBar
                onMark={onMark}
                placement="bottom"
                align="end"
                floating={false}
              />
            }
          />
        </ToastProvider>
      </I18nProvider>,
    );
  });

  return { container, onMark };
}

describe('DesktopStudioRail inline QuickMarkBar layout (Meeting & Microphone modes)', () => {
  it('places QuickMarkBar inline beside Copy recording notice on ONE horizontal row in Meeting mode', () => {
    const { container: el, onMark } = renderRail({ showRecordingNotice: true });

    const quickMarkWrap = el.querySelector<HTMLElement>('[data-testid="studio-rail-quick-mark"]');
    expect(quickMarkWrap).not.toBeNull();
    const noticeBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Copy recording notice'),
    );
    expect(noticeBtn).toBeDefined();

    // Both RecordingNotice and QuickMarkBar share the exact same immediate horizontal flex row
    expect(noticeBtn!.parentElement).toBe(quickMarkWrap!.parentElement);
    expect(quickMarkWrap!.parentElement?.className).toContain('flex');
    expect(quickMarkWrap!.parentElement?.className).toContain('items-center');

    // RecordingNotice wraps label in a single-space truncate span (no double-space flex artifact)
    const labelSpan = noticeBtn!.querySelector('span.truncate');
    expect(labelSpan).not.toBeNull();
    expect(labelSpan!.textContent).toBe('Copy recording notice');
    expect(labelSpan!.textContent).not.toContain('  ');

    // QuickMarkBar trigger maintains 44x44px UX-6 hit target and opens quick marks popover
    const qmBtn = quickMarkWrap!.querySelector<HTMLButtonElement>('button[aria-label="Add quick mark"]');
    expect(qmBtn).not.toBeNull();
    expect(qmBtn!.className).toContain('min-h-[44px]');
    expect(qmBtn!.className).toContain('min-w-[44px]');

    act(() => {
      qmBtn!.click();
    });
    const keyPointBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Key Point'),
    );
    expect(keyPointBtn).toBeDefined();
    act(() => {
      keyPointBtn!.click();
    });
    expect(onMark).toHaveBeenCalledWith('key-point');
  });

  it('places QuickMarkBar inline beside Edit notes on ONE horizontal row in Microphone mode (and falls back cleanly if canEditNotes=false)', () => {
    const { container: el } = renderRail({ showRecordingNotice: false, canEditNotes: true });

    const quickActions = el.querySelector<HTMLElement>('[data-testid="studio-rail-quick-actions"]');
    const editBtn = el.querySelector<HTMLButtonElement>('[data-testid="studio-rail-edit-toggle"]');
    const quickMarkWrap = el.querySelector<HTMLElement>('[data-testid="studio-rail-quick-mark"]');

    expect(quickActions).not.toBeNull();
    expect(editBtn).not.toBeNull();
    expect(quickMarkWrap).not.toBeNull();
    expect(quickActions!.contains(editBtn!)).toBe(true);
    expect(quickActions!.contains(quickMarkWrap!)).toBe(true);
    expect(quickMarkWrap!.parentElement).toBe(quickActions);

    // Clean unmount and re-render with canEditNotes=false -> QuickMarkBar still renders inside quick actions
    act(() => {
      root?.unmount();
    });
    root = null;
    container?.remove();
    container = null;

    const { container: elFallback } = renderRail({
      showRecordingNotice: false,
      canEditNotes: false,
    });
    expect(elFallback.querySelector('[data-testid="studio-rail-quick-mark"]')).not.toBeNull();
  });
});
