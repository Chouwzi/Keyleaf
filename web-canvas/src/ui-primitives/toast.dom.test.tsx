// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserMockAdapter, NativeBridge, type Lecture, type NoteBlock } from '../bridge-client';
import { BrowserLiveAdapter } from '../bridge-client/live-browser/browserLiveAdapter';
import { PcNotebookStore } from '../bridge-client/live-browser/pcStorage';
import {
  DEFAULT_EXPORT_OPTIONS,
  formatExportTimestampMs,
  formatLectureExport,
  formatLecturePlainText,
  formatLecturePrintableHtml,
  toSafeExportFilename,
} from '../shared/noteFormatting';
import {
  GUEST_USER_PROFILE,
  STARRED_LECTURES_STORAGE_KEY,
  USER_PROFILE_STORAGE_KEY,
  deriveProfileInitials,
  useStarredLectures,
  useUserProfile,
  useWorkspaceUiPreferences,
} from '../workspace-views/useWorkspaceStorage';
import {
  FluidDropletOrb,
  Icon,
  ToastProvider,
  ToastViewport,
  buildClosedDropletSpline,
  useToast,
  type IconName,
  type ToastContextValue,
} from './index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function mount(element: React.ReactElement): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(element);
  });
  return container;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  document.body.innerHTML = '';
  window.localStorage.clear();
});

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('ToastContext and ToastViewport', () => {
  it('renders semantic roles, live pulse, action and dismiss buttons with 44px touch targets, and enforces max 3 visible toasts', () => {
    let api!: ToastContextValue;
    const onRetry = vi.fn();

    function Harness() {
      api = useToast();
      return null;
    }

    mount(
      <ToastProvider>
        <Harness />
        <ToastViewport isCompact={false} />
      </ToastProvider>,
    );

    expect(document.querySelector('[data-testid="toast-viewport"]')).toBeNull();

    act(() => {
      api.pushToast({
        kind: 'info',
        title: 'Recording started',
        description: 'Capturing audio from Microphone',
        livePulse: true,
      });
      api.pushToast({
        kind: 'success',
        title: 'Notes saved',
      });
      api.pushToast({
        kind: 'warning',
        title: 'Low microphone level',
        description: 'Increase input sensitivity in Settings',
      });
      api.pushToast({
        kind: 'error',
        title: 'Sync paused',
        description: 'Saved locally until connection returns',
        action: { label: 'Retry', onClick: onRetry },
      });
    });

    const viewport = document.querySelector('[data-testid="toast-viewport"]') as HTMLElement;
    expect(viewport).not.toBeNull();
    expect(viewport.className).toContain('right-6');
    expect(viewport.style.zIndex).toBe('var(--z-toast)');

    // Oldest ("Recording started") evicted so only 3 remain
    const cards = viewport.querySelectorAll('[data-toast-kind]');
    expect(cards).toHaveLength(3);
    expect(cards[0]?.getAttribute('data-toast-kind')).toBe('success');
    expect(cards[0]?.getAttribute('role')).toBe('status');
    expect(cards[0]?.getAttribute('aria-live')).toBe('polite');

    expect(cards[1]?.getAttribute('data-toast-kind')).toBe('warning');
    expect(cards[1]?.getAttribute('role')).toBe('alert');
    expect(cards[1]?.getAttribute('aria-live')).toBe('assertive');

    expect(cards[2]?.getAttribute('data-toast-kind')).toBe('error');
    expect(cards[2]?.getAttribute('role')).toBe('alert');

    // Verify >=44x44px hit targets on both action and close buttons
    const retryBtn = Array.from(viewport.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Retry',
    ) as HTMLButtonElement;
    expect(retryBtn).toBeDefined();
    expect(retryBtn.className).toContain('min-h-[44px]');
    expect(retryBtn.className).toContain('min-w-[44px]');

    const closeButtons = viewport.querySelectorAll('button[aria-label="Dismiss notification"]');
    expect(closeButtons).toHaveLength(3);
    for (const btn of closeButtons) {
      expect(btn.className).toContain('min-h-[44px]');
      expect(btn.className).toContain('min-w-[44px]');
    }

    // Action button runs callback and dismisses its toast
    act(() => {
      retryBtn.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(viewport.querySelectorAll('[data-toast-kind]')).toHaveLength(2);

    // Dismiss button removes individual toast
    const firstClose = viewport.querySelector(
      'button[aria-label="Dismiss notification"]',
    ) as HTMLButtonElement;
    act(() => {
      firstClose.click();
    });
    expect(viewport.querySelectorAll('[data-toast-kind]')).toHaveLength(1);

    // clearToasts removes all remaining
    act(() => {
      api.clearToasts();
    });
    expect(document.querySelector('[data-testid="toast-viewport"]')).toBeNull();
  });

  it('auto-dismisses after default duration, pauses on mouse enter, resumes on mouse leave, and supports mobile layout', () => {
    vi.useFakeTimers();
    let api!: ToastContextValue;

    function Harness() {
      api = useToast();
      return null;
    }

    mount(
      <ToastProvider>
        <Harness />
        <ToastViewport isCompact={true} />
      </ToastProvider>,
    );

    act(() => {
      api.pushToast({ kind: 'info', title: 'Export ready' });
    });

    const viewport = document.querySelector('[data-testid="toast-viewport"]') as HTMLElement;
    expect(viewport.className).toContain('bottom-[88px]');
    expect(viewport.className).toContain('max-w-[358px]');

    const card = viewport.querySelector('[data-toast-kind="info"]') as HTMLElement;
    expect(card).not.toBeNull();

    // Advance 2s, pause via hover, advance another 4s -> toast must remain visible while hovered
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(document.querySelector('[data-toast-kind="info"]')).not.toBeNull();

    // Resume on mouseleave -> dismisses after remaining ~1.5s
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(document.querySelector('[data-toast-kind="info"]')).toBeNull();
  });

  it('degrades safely as a no-op when useToast is called outside ToastProvider', () => {
    let api!: ToastContextValue;
    function Standalone() {
      api = useToast();
      return <div>ok</div>;
    }
    mount(<Standalone />);
    expect(api.toasts).toEqual([]);
    expect(api.pushToast({ kind: 'info', title: 'No-op' })).toBe('toast-noop');
    expect(() => api.dismissToast('missing')).not.toThrow();
    expect(() => api.clearToasts()).not.toThrow();
  });
});

describe('Additive Stitch Icons & FluidDropletOrb', () => {
  it('renders all 10 additive inline SVG icons with 1.5px stroke and filled star support', () => {
    const newIcons: IconName[] = [
      'menu',
      'chevron-left',
      'arrow-right',
      'arrow-up',
      'home',
      'book',
      'star',
      'upload',
      'share',
      'x-circle',
    ];

    const el = mount(
      <div>
        {newIcons.map((name) => (
          <Icon key={name} name={name} data-icon-name={name} />
        ))}
        <Icon name="star" filled data-icon-name="star-filled" />
      </div>,
    );

    for (const name of newIcons) {
      const svg = el.querySelector(`svg[data-icon-name="${name}"]`);
      expect(svg, `Expected SVG for ${name}`).not.toBeNull();
      expect(svg?.getAttribute('stroke-width')).toBe('1.5');
      expect(svg?.getAttribute('aria-hidden')).toBe('true');
      expect(svg?.children.length).toBeGreaterThan(0);
    }

    const filledStar = el.querySelector('svg[data-icon-name="star-filled"]');
    expect(filledStar?.getAttribute('fill')).toBe('currentColor');
  });

  it('renders FluidDropletOrb across presets, wraps custom children, and freezes statically under reduced motion', () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: query.includes('prefers-reduced-motion'),
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );

    const el = mount(
      <div>
        <FluidDropletOrb size="lg" interactive />
        <FluidDropletOrb size="sm" theme="dark">
          <canvas data-testid="fluid-sound-visualizer" />
        </FluidDropletOrb>
      </div>,
    );

    const orbs = el.querySelectorAll('[data-testid="fluid-droplet-orb"]');
    expect(orbs).toHaveLength(2);
    expect(orbs[0]?.tagName).toBe('BUTTON');
    expect(orbs[0]?.className).toContain('min-h-[44px]');
    expect(orbs[0]?.getAttribute('data-reduced-motion')).toBe('true');
    expect(orbs[0]?.querySelector('svg path')).not.toBeNull();
    expect(rafSpy).not.toHaveBeenCalled();

    // Child-wrapping mode renders custom visualizer instead of fallback SVG
    expect(orbs[1]?.querySelector('[data-testid="fluid-sound-visualizer"]')).not.toBeNull();
    expect(orbs[1]?.querySelector('svg')).toBeNull();

    const spline = buildClosedDropletSpline(new Array(24).fill(29), 0);
    expect(spline.startsWith('M ')).toBe(true);
    expect(spline.endsWith(' Z')).toBe(true);
    expect(spline).toContain(' C ');
  });
});

describe('noteFormatting export helpers and useWorkspaceStorage hooks', () => {
  const sampleLecture: Lecture = {
    id: 'lec_1',
    courseId: 'course_1',
    title: 'Balanced Search Trees & Rotations',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_300_000,
    durationMs: 300_000,
    audioPath: 'lec_1.ogg',
    status: 'COMPLETED',
  };

  const sampleBlocks: NoteBlock[] = [
    {
      id: 'b1',
      lectureId: 'lec_1',
      sortKey: 'a0',
      type: 'h2',
      contentMd: 'AVL Balance Factor',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 42_000,
      audioEndMs: 60_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    },
    {
      id: 'b2',
      lectureId: 'lec_1',
      sortKey: 'a1',
      type: 'callout',
      contentMd: 'Always check **height** difference after insert.',
      codeLang: null,
      calloutKind: 'exam_tip',
      audioStartMs: 95_000,
      audioEndMs: 110_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    },
    {
      id: 'b3',
      lectureId: 'lec_1',
      sortKey: 'a2',
      type: 'audio_bookmark',
      contentMd: 'Board trace of LR double rotation.',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 185_000,
      audioEndMs: 205_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    },
  ];

  it('formats lecture export, plain text, printable HTML, timestamps, and safe filenames', () => {
    expect(DEFAULT_EXPORT_OPTIONS).toEqual({
      includeTimestamps: true,
      includeCallouts: true,
      includeAudioMoments: false,
    });
    expect(formatExportTimestampMs(95_000)).toBe('01:35');
    expect(formatExportTimestampMs(3_665_000)).toBe('1:01:05');
    expect(toSafeExportFilename('Balanced Search Trees & Rotations!', '.md')).toBe(
      'balanced-search-trees-rotations.md',
    );

    const defaultOut = formatLectureExport(sampleLecture, sampleBlocks);
    expect(defaultOut).toContain('## AVL Balance Factor [00:42]');
    expect(defaultOut).toContain('Exam Tip');
    expect(defaultOut).not.toContain('Saved Audio Moments');

    const strippedOut = formatLectureExport(sampleLecture, sampleBlocks, {
      includeTimestamps: false,
      includeCallouts: false,
      includeAudioMoments: true,
    });
    expect(strippedOut).not.toContain('[00:42]');
    expect(strippedOut).not.toContain('Exam Tip');
    expect(strippedOut).toContain('## Saved Audio Moments');
    expect(strippedOut).toContain('[03:05] Board trace of LR double rotation.');

    const plainOut = formatLecturePlainText(sampleLecture, sampleBlocks, {
      includeTimestamps: true,
      includeCallouts: true,
      includeAudioMoments: true,
    });
    expect(plainOut).toContain('EXAM TIP: [01:35] Always check height difference after insert.');
    expect(plainOut).not.toContain('**height**');

    const htmlOut = formatLecturePrintableHtml(sampleLecture, sampleBlocks, {
      includeAudioMoments: true,
    });
    expect(htmlOut).toContain('<!DOCTYPE html>');
    expect(htmlOut).toContain('Balanced Search Trees &amp; Rotations');
    expect(htmlOut).toContain('Saved Audio Moments');
    expect(htmlOut).not.toMatch(/gradient\(/i);
  });

  it('persists user profile, starred lectures, and UI preferences cleanly in localStorage', () => {
    expect(deriveProfileInitials('Minh Tran')).toBe('MT');
    expect(deriveProfileInitials('', 'alex@university.edu')).toBe('AL');

    let profileApi!: ReturnType<typeof useUserProfile>;
    let starredApi!: ReturnType<typeof useStarredLectures>;
    let uiPrefsApi!: ReturnType<typeof useWorkspaceUiPreferences>;

    function StorageHarness() {
      profileApi = useUserProfile();
      starredApi = useStarredLectures();
      uiPrefsApi = useWorkspaceUiPreferences();
      return null;
    }

    mount(<StorageHarness />);
    expect(profileApi.profile).toEqual(GUEST_USER_PROFILE);
    expect(starredApi.isStarred('lec_1')).toBe(false);

    act(() => {
      profileApi.saveProfile({
        name: 'Minh Tran',
        email: 'minh@university.edu',
        initials: '',
        plan: 'Academic',
        provider: 'email',
        signedInAt: 123456,
      });
      starredApi.toggleStarred('lec_1');
      uiPrefsApi.saveUiPreferences({
        lastActiveView: 'home',
        exportOptions: {
          includeTimestamps: false,
          includeCallouts: true,
          includeAudioMoments: true,
        },
      });
    });

    expect(profileApi.profile.initials).toBe('MT');
    expect(JSON.parse(window.localStorage.getItem(USER_PROFILE_STORAGE_KEY) ?? '{}').email).toBe(
      'minh@university.edu',
    );
    expect(starredApi.isStarred('lec_1')).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(STARRED_LECTURES_STORAGE_KEY) ?? '[]')).toEqual([
      'lec_1',
    ]);
    expect(uiPrefsApi.uiPreferences.lastActiveView).toBe('home');
    expect(uiPrefsApi.uiPreferences.exportOptions.includeAudioMoments).toBe(true);

    act(() => {
      starredApi.toggleStarred('lec_1');
      profileApi.signOutToGuest();
    });
    expect(starredApi.isStarred('lec_1')).toBe(false);
    expect(profileApi.profile.provider).toBe('guest');
  });
});

describe('Additive TransportPort methods (createBlankLecture, importAudioFile, getAudioBlob)', () => {
  it('supports blank lecture creation and audio file import on BrowserMockAdapter via NativeBridge', async () => {
    const mock = new BrowserMockAdapter({ autoInstallHook: false, seedDemo: true });
    const bridge = new NativeBridge(mock);
    bridge.start();

    const courseId = bridge.getSnapshot().activeCourseId!;
    const blankId = bridge.createBlankLecture(courseId, 'Week 4 Review');
    expect(blankId).toBeTruthy();

    const snapAfterBlank = bridge.getSnapshot();
    expect(snapAfterBlank.activeLectureId).toBe(blankId);
    const blankLec = snapAfterBlank.lectures.find((l) => l.id === blankId);
    expect(blankLec?.title).toBe('Week 4 Review');
    expect(blankLec?.status).toBe('COMPLETED');
    expect(blankLec?.durationMs).toBe(0);
    expect(snapAfterBlank.blocks).toHaveLength(1);
    expect(snapAfterBlank.blocks[0]?.status).toBe('user_locked');

    const audioFile = new File([new Uint8Array([1, 2, 3, 4])], 'lecture_05_graphs.wav', {
      type: 'audio/wav',
    });
    const importedId = await bridge.importAudioFile(courseId, audioFile);
    expect(importedId).toBeTruthy();
    const importedLec = bridge.getSnapshot().lectures.find((l) => l.id === importedId);
    expect(importedLec?.title).toBe('lecture 05 graphs');

    const retrievedBlob = await bridge.getAudioBlob(importedId!);
    expect(retrievedBlob).toBe(audioFile);

    bridge.dispose();
  });

  it('supports blank lecture creation and audio import/retrieval on BrowserLiveAdapter without mic prompt', async () => {
    const store = new PcNotebookStore({ storage: makeMemoryStorage(), isDevOrTest: false });
    const course = store.saveCourse({ title: 'Systems', colorHex: '#2563EB', glossaryHint: '' });
    const audioSessionFactory = vi.fn();

    const live = new BrowserLiveAdapter({
      store,
      audioSessionFactory,
    });
    const bridge = new NativeBridge(live);
    bridge.start();

    const blankId = bridge.createBlankLecture(course.id);
    expect(blankId).toBeTruthy();
    expect(audioSessionFactory).not.toHaveBeenCalled();

    const snap = bridge.getSnapshot();
    expect(snap.activeLectureId).toBe(blankId);
    expect(snap.blocks).toHaveLength(1);
    expect(snap.blocks[0]?.status).toBe('user_locked');

    const audioFile = new File([new Uint8Array([9, 8, 7, 6])], 'seminar_recording.webm', {
      type: 'audio/webm',
    });
    const importedId = await bridge.importAudioFile(course.id, audioFile);
    expect(importedId).toBeTruthy();
    const savedBlob = await bridge.getAudioBlob(importedId!);
    expect(savedBlob).not.toBeNull();
    expect(savedBlob?.size).toBe(4);

    bridge.dispose();
  });
});
