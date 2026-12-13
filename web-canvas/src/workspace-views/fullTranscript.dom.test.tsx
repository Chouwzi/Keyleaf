// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostRuntime,
  foldVietnameseText,
  HostRuntimeProvider,
  InMemoryHostLink,
  isTranscriptSearchBlockId,
  NotebookStore,
  transcriptSegmentIdFromHit,
  type HostRuntime,
} from '../bridge-client';
import { InMemoryNotebookPersistence } from '../bridge-client/notebookStore';
import { DesktopStudioRail } from './DesktopStudioRail';
import { FullTranscriptPanel } from './FullTranscriptPanel';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function mount(node: ReactNode): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
  return container;
}

function makeStore(): NotebookStore {
  const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
  const course = store.saveCourse({ title: 'Vật lý đại cương', colorHex: '#4338CA' });
  store.createLecture(course.id, 'Định luật Faraday');
  return store;
}

describe('Issue #52 — verbatim transcript retention, review and search', () => {
  it('persists every spoken line with millisecond anchors and restores them after a reload', () => {
    const persistence = new InMemoryNotebookPersistence();
    const first = new NotebookStore({ persistence });
    const course = first.saveCourse({ title: 'Vật lý đại cương', colorHex: '#4338CA' });
    const lecture = first.createLecture(course.id, 'Định luật Faraday');

    first.appendTranscriptSegment(lecture.id, {
      startMs: 12_000,
      endMs: 18_000,
      text: 'Hôm nay chúng ta học về định luật cảm ứng điện từ.',
      source: 'live_audio',
    });
    first.appendTranscriptSegment(lecture.id, {
      startMs: 21_500,
      endMs: 27_000,
      speaker: 'Cô Lan',
      text: 'Suất điện động tỷ lệ với tốc độ biến thiên từ thông.',
      source: 'meet_caption',
    });

    // Simulate a full page reload against the same persisted store.
    const reloaded = new NotebookStore({ persistence });
    const lines = reloaded.getTranscriptSegments(lecture.id);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ startMs: 12_000, endMs: 18_000, speaker: null });
    expect(lines[1]).toMatchObject({ startMs: 21_500, speaker: 'Cô Lan', source: 'meet_caption' });
    expect(lines[1]!.text).toContain('Suất điện động');
  });

  it('finds a spoken line from a diacritic-free phrase and marks it as a transcript hit', () => {
    const store = makeStore();
    const lectureId = store.getActiveLectureId()!;
    store.appendTranscriptSegment(lectureId, {
      startMs: 42_000,
      endMs: 48_000,
      text: 'Điện từ trường lan truyền trong chân không.',
    });

    const hits = store.search('dien tu truong');
    const transcriptHits = hits.filter((hit) => isTranscriptSearchBlockId(hit.blockId));
    expect(transcriptHits).toHaveLength(1);
    expect(transcriptHits[0]!.audioStartMs).toBe(42_000);
    expect(foldVietnameseText(transcriptHits[0]!.snippet)).toContain('dien tu truong');
    expect(transcriptSegmentIdFromHit(transcriptHits[0]!.blockId)).toMatch(/^trn_/);
  });

  it('renders timestamps with speaker names and seeks audio when a line is tapped', async () => {
    const store = makeStore();
    const lectureId = store.getActiveLectureId()!;
    store.appendTranscriptSegment(lectureId, {
      startMs: 65_000,
      endMs: 71_000,
      text: 'Single right rotation fixes the imbalance.',
      speaker: 'Minh',
      source: 'meet_caption',
    });

    const link = new InMemoryHostLink({ store, autoInstallHook: false, seedDemo: false });
    const runtime = createHostRuntime(link);
    runtime.start();
    const onSeekAudio = vi.fn();

    const el = mount(
      <HostRuntimeProvider runtime={runtime}>
        <FullTranscriptPanel
          lectureId={lectureId}
          isCapturing={false}
          onSeekAudio={onSeekAudio}
        />
      </HostRuntimeProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    const rows = Array.from(el.querySelectorAll<HTMLButtonElement>('li button'));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('01:05');
    expect(rows[0]!.textContent).toContain('Minh');
    expect(rows[0]!.getAttribute('aria-label')).toContain('Minh: Single right rotation');

    act(() => {
      rows[0]!.click();
    });
    expect(onSeekAudio).toHaveBeenCalledWith(lectureId, 65_000);

    act(() => {
      runtime.dispose();
    });
  });

  it('updates the list live when new speech arrives while the panel is open', async () => {
    const store = makeStore();
    const lectureId = store.getActiveLectureId()!;
    const link = new InMemoryHostLink({ store, autoInstallHook: false, seedDemo: false });
    const runtime = createHostRuntime(link);
    runtime.start();

    const el = mount(
      <HostRuntimeProvider runtime={runtime}>
        <FullTranscriptPanel lectureId={lectureId} isCapturing onSeekAudio={vi.fn()} />
      </HostRuntimeProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(el.textContent).toContain('Nothing spoken yet');

    await act(async () => {
      store.appendTranscriptSegment(lectureId, {
        startMs: 3_000,
        endMs: 6_000,
        text: 'Chào mừng các em đến với bài giảng.',
        source: 'live_audio',
      });
      await Promise.resolve();
    });

    expect(el.textContent).toContain('00:03');
    expect(el.textContent).toContain('Chào mừng các em đến với bài giảng.');

    act(() => {
      runtime.dispose();
    });
  });

  it('exposes transcript lines through HostRuntime without importing the live-browser layer', () => {
    const store = makeStore();
    const lectureId = store.getActiveLectureId()!;
    store.appendTranscriptSegment(lectureId, { startMs: 1_000, text: 'Dòng đầu tiên.' });

    const link = new InMemoryHostLink({ store, autoInstallHook: false, seedDemo: false });
    const runtime: HostRuntime = createHostRuntime(link);
    expect(runtime.getTranscriptLines(lectureId)).toHaveLength(1);
    expect(runtime.getTranscriptLines('missing')).toHaveLength(0);
    act(() => {
      runtime.dispose();
    });
  });

  it('marks and scrolls to the line a search result points at', async () => {
    const store = makeStore();
    const lectureId = store.getActiveLectureId()!;
    store.appendTranscriptSegment(lectureId, { startMs: 5_000, text: 'Dòng thứ nhất.' });
    const target = store.appendTranscriptSegment(lectureId, {
      startMs: 61_000,
      text: 'Điện từ trường lan truyền trong chân không.',
    })!;

    const link = new InMemoryHostLink({ store, autoInstallHook: false, seedDemo: false });
    const runtime = createHostRuntime(link);
    runtime.start();

    const el = mount(
      <HostRuntimeProvider runtime={runtime}>
        <FullTranscriptPanel
          lectureId={lectureId}
          isCapturing={false}
          onSeekAudio={vi.fn()}
          highlightLineId={target.id}
        />
      </HostRuntimeProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const rows = Array.from(el.querySelectorAll<HTMLButtonElement>('li button'));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.getAttribute('data-highlighted')).toBeNull();
    expect(rows[1]!.getAttribute('data-highlighted')).toBe('true');

    act(() => {
      runtime.dispose();
    });
  });

  it('opens the full transcript as a studio rail view and seeks when a line is selected', async () => {
    const store = makeStore();
    const lectureId = store.getActiveLectureId()!;
    store.appendTranscriptSegment(lectureId, {
      startMs: 125_000,
      endMs: 130_000,
      text: 'Từ thông biến thiên sinh ra suất điện động cảm ứng.',
    });

    const link = new InMemoryHostLink({ store, autoInstallHook: false, seedDemo: false });
    const runtime = createHostRuntime(link);
    runtime.start();
    const lecture = store.getLectures()[0]!;
    const onSeekAudio = vi.fn();

    const el = mount(
      <HostRuntimeProvider runtime={runtime}>
        <DesktopStudioRail
          theme="light"
          activeLecture={lecture}
          activeCourse={store.getCourses()[0] ?? null}
          courseLectures={[lecture]}
          blocks={store.getActiveBlocks(lectureId)}
          audioStatus={{
            captureState: 'IDLE',
            lectureId: null,
            elapsedMs: 0,
            rmsDb: -60,
            isSilenced: false,
            pendingChunks: 0,
          }}
          playback={{ lectureId, durationMs: 200_000, isPlaying: false, speed: 1, available: true }}
          highlightedBlockId={null}
          externalTab="transcript"
          onSelectHeading={vi.fn()}
          onSeekAudio={onSeekAudio}
        />
      </HostRuntimeProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    const rail = el.querySelector('aside') as HTMLElement;
    expect(rail.getAttribute('data-inspector-mode')).toBe('transcript');
    const transcriptTab = rail.querySelector(
      '[role="radiogroup"][aria-label="Studio view"] [role="radio"][aria-label="Transcript"]',
    ) as HTMLButtonElement;
    expect(transcriptTab).not.toBeNull();

    const row = rail.querySelector('#inspector-panel-transcript li button') as HTMLButtonElement;
    expect(row.textContent).toContain('02:05');
    act(() => {
      row.click();
    });
    expect(onSeekAudio).toHaveBeenCalledWith(lectureId, 125_000);

    act(() => {
      runtime.dispose();
    });
  });
});
