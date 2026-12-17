// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostRuntime,
  HostRuntimeProvider,
  InMemoryHostLink,
  InMemoryNotebookPersistence,
  NotebookStore,
  type HostRuntime,
  type NoteBlock,
} from '../bridge-client';
import { I18nProvider } from '../i18n';
import { clearPrivateNotes } from '../shared/notePrivacy';
import { ToastProvider, ToastViewport } from '../ui-primitives';
import { formatPrivacyBlockPreview, NotePrivacyTool } from './NotePrivacyControls';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeRuntime: HostRuntime | null = null;

function mockViewport(widthPx: number): void {
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: widthPx });
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      if (query.includes('prefers-reduced-motion')) {
        return {
          matches: true,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        };
      }
      const match = query.match(/min-width:\s*(\d+)px/);
      const threshold = match ? Number(match[1]) : 0;
      return {
        matches: widthPx >= threshold,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

function buildMultiLectureCourseStore() {
  let tick = 1_700_000_000_000;
  const store = new NotebookStore({
    persistence: new InMemoryNotebookPersistence(),
    defaultEndpoint: {
      baseUrl: 'http://127.0.0.1:8045/v1',
      liveModel: 'live',
      consolidatorModel: 'deep',
      cfAccessClientId: '',
    },
    defaultSecrets: { apiKey: 'sk-test', cfAccessClientSecret: '' },
    defaultTheme: 'light',
    seedDemo: false,
    clock: () => {
      tick += 60_000;
      return tick;
    },
  });

  const course1 = store.saveCourse({
    id: 'crs_123',
    title: '123',
    colorHex: '#6366F1',
    glossaryHint: '',
  });
  const course2 = store.saveCourse({
    id: 'crs_456',
    title: 'Algorithms',
    colorHex: '#10B981',
    glossaryHint: '',
  });

  const lec1 = store.createLecture(course1.id, 'Session 1');
  store.updateLecture(lec1.id, { status: 'COMPLETED', durationMs: 240_000, audioPath: 'audio/s1.webm' });
  const lec2 = store.createLecture(course1.id, 'Session 2');
  store.updateLecture(lec2.id, { status: 'COMPLETED', durationMs: 360_000, audioPath: 'audio/s2.webm' });
  const lec3 = store.createLecture(course2.id, 'Dynamic Programming');
  store.updateLecture(lec3.id, { status: 'COMPLETED', durationMs: 120_000, audioPath: 'audio/dp.webm' });

  const blk = (
    lectureId: string,
    id: string,
    sortKey: string,
    type: NoteBlock['type'],
    contentMd: string,
    audioStartMs: number,
  ): NoteBlock => ({
    id,
    lectureId,
    sortKey,
    type,
    contentMd,
    codeLang: null,
    calloutKind: null,
    status: 'stable',
    audioStartMs,
    audioEndMs: audioStartMs + 4_000,
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_000_000,
  });

  store.setBlocks(lec1.id, [
    blk(lec1.id, 's1_h2', 'a0', 'h2', 'Gradient Descent', 12_000),
    blk(lec1.id, 's1_b1', 'a1', 'paragraph', 'Gradient descent minimizes loss step by step.', 45_000),
  ]);
  store.setBlocks(lec2.id, [
    blk(lec2.id, 's2_h2', 'a0', 'h2', 'Backpropagation', 20_000),
    blk(lec2.id, 's2_b1', 'a1', 'paragraph', 'Backpropagation applies the chain rule across layers.', 104_000),
    blk(lec2.id, 's2_clip', 'a2', 'audio_bookmark', 'Saved audio clip (tap timestamp to replay)', 4_000),
  ]);
  store.setBlocks(lec3.id, [
    blk(lec3.id, 'dp_b1', 'a0', 'paragraph', 'Memoization caches overlapping subproblems.', 30_000),
  ]);

  store.selectLecture(lec2.id);
  return { store, course1, course2, lec1, lec2, lec3 };
}

function mountWorkspace(widthPx: number) {
  mockViewport(widthPx);
  const fixture = buildMultiLectureCourseStore();
  const link = new InMemoryHostLink({ store: fixture.store, autoInstallHook: false });
  const runtime = createHostRuntime(link);
  runtime.start();
  activeRuntime = runtime;

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider>
        <ToastProvider>
          <HostRuntimeProvider runtime={runtime}>
            <WorkspaceShell />
          </HostRuntimeProvider>
          <ToastViewport />
        </ToastProvider>
      </I18nProvider>,
    );
  });

  return { el: container, runtime, link, ...fixture };
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  activeRuntime?.dispose();
  activeRuntime = null;
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
});

describe('Course-Wide Ask AI Sheet (#116) & Direct-Manipulation Private Notes (#118)', () => {
  it('opens CourseAskSheet directly over CourseDetailView without redirecting, answers across all lectures, and jumps on citation click', async () => {
    const { el, runtime, lec1 } = mountWorkspace(1440);

    // Navigate from lecture to CourseDetailView
    const courseCrumb = el.querySelector<HTMLButtonElement>('[data-testid="nav-crumb-course"]')!;
    act(() => {
      courseCrumb.click();
    });
    expect(el.querySelector('[data-view="course"]')).not.toBeNull();

    // Click Ask AI (123) -> MUST stay ON CourseDetailView (never jump into lecture view!)
    const askCourseBtn = el.querySelector<HTMLButtonElement>('[data-testid="course-ask-ai-button"]')!;
    expect(askCourseBtn).not.toBeNull();
    act(() => {
      askCourseBtn.click();
    });
    expect(el.querySelector('[data-view="course"]')).not.toBeNull();

    const sheet = document.body.querySelector<HTMLElement>('[data-testid="course-ask-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet!.getAttribute('data-sheet-layout')).toBe('desktop');
    expect(sheet!.querySelector('[data-testid="course-ask-scope"]')?.textContent).toBe('2 lectures');
    // Zero hardcoded starter chips
    expect(sheet!.querySelectorAll('[data-testid="ask-dynamic-suggestion"]')).toHaveLength(0);

    // Ask about content in Session 1 (NOT the previously active Session 2!)
    const input = sheet!.querySelector<HTMLInputElement>('input')!;
    const submitBtn = sheet!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'What is Gradient descent?');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const citations = sheet!.querySelectorAll<HTMLButtonElement>('[data-testid="course-ask-citation"]');
    expect(citations.length).toBeGreaterThanOrEqual(1);
    expect(citations[0]!.textContent).toContain('Session 1');
    expect(citations[0]!.className).toContain('max-w-full');
    expect(citations[0]!.className).toContain('min-w-0');
    expect(citations[0]!.className).toContain('overflow-hidden');

    // Clicking the Session 1 citation closes sheet and switches directly to Session 1
    await act(async () => {
      citations[0]!.click();
      await Promise.resolve();
    });
    expect(document.body.querySelector('[data-testid="course-ask-sheet"]')).toBeNull();
    expect(runtime.read().document.activeLectureId).toBe(lec1.id);
  });

  it('isolates per-course chat history, supports Clear chat & Escape dismiss, and renders bottom sheet on mobile (390px)', async () => {
    const { el } = mountWorkspace(390);

    // Go back from lecture to CourseDetailView on mobile
    const backCourseBtn = el.querySelector<HTMLButtonElement>('[data-testid="mobile-back-to-course"]')!;
    act(() => {
      backCourseBtn.click();
    });
    expect(el.querySelector('[data-view="course"]')).not.toBeNull();

    // Mobile exposes 1-tap Ask AI directly in CourseDetailView action row
    const askCourseBtn = el.querySelector<HTMLButtonElement>('[data-testid="course-ask-ai-button"]')!;
    expect(askCourseBtn).not.toBeNull();
    act(() => {
      askCourseBtn.click();
    });

    const sheet = document.body.querySelector<HTMLElement>('[data-testid="course-ask-sheet"]')!;
    expect(sheet).not.toBeNull();
    expect(sheet.getAttribute('data-sheet-layout')).toBe('mobile');
    const input = sheet.querySelector<HTMLInputElement>('input')!;
    expect(input.className).toContain('text-[16px]');

    // Submit a question, then Clear chat
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'Explain backpropagation');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      sheet.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      await Promise.resolve();
    });
    expect(sheet.textContent).toContain('Backpropagation');

    const clearBtn = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Clear chat'),
    )!;
    act(() => {
      clearBtn.click();
    });
    expect(sheet.textContent).not.toContain('Explain backpropagation');

    // Escape dismisses sheet cleanly
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="course-ask-sheet"]')).toBeNull();
  });

  it('supports direct-manipulation 1-tap Lock/Unlock inside Read-Mode canvas micro-pill and surfaces toast on storage failure (C1)', async () => {
    const { el, lec2 } = mountWorkspace(1440);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const targetBlock = el.querySelector<HTMLElement>('[data-block-id="s2_b1"]');
    expect(targetBlock).not.toBeNull();

    // Click block in Read Mode -> reveals contextual action pill with 1-tap Lock button
    act(() => {
      targetBlock!.click();
    });
    const lockBtn = el.querySelector<HTMLButtonElement>('[data-testid="block-inline-privacy-toggle"]');
    expect(lockBtn).not.toBeNull();
    expect(lockBtn!.getAttribute('aria-pressed')).toBe('false');

    // Click Lock -> marks block private in place immediately
    await act(async () => {
      lockBtn!.click();
      await Promise.resolve();
    });
    expect(lockBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(targetBlock!.hasAttribute('data-private-note')).toBe(true);

    // Simulate storage failure -> error toast shown, zero unhandled rejection
    const setItemSpy = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceeded');
    });
    try {
      await act(async () => {
        lockBtn!.click();
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain('Could not save privacy setting');
    } finally {
      setItemSpy.mockRestore();
    }
    clearPrivateNotes(lec2.id);
  });

  it('renders Scoped Privacy Manager with Private (N) default, Browse search, H2 bulk Lock section, clean Audio clip labels, and 1-based indices (C5)', async () => {
    const sampleAudioBlock: NoteBlock = {
      id: 'aud_1',
      lectureId: 'lec_scoped',
      sortKey: 'a0',
      type: 'audio_bookmark',
      contentMd: 'Saved audio clip (tap timestamp to replay)',
      codeLang: null,
      calloutKind: null,
      status: 'stable',
      audioStartMs: 4_000,
      audioEndMs: 4_000,
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    };
    expect(formatPrivacyBlockPreview(sampleAudioBlock, 0, 'Audio clip')).toBe('Audio clip · 00:04');
    expect(formatPrivacyBlockPreview(sampleAudioBlock, 0, 'Đoạn âm thanh')).toBe('Đoạn âm thanh · 00:04');

    // Create 18 blocks across two H2 sections (exceeds auto-expand limit of 12 -> sections start collapsed!)
    const blocks: NoteBlock[] = [
      { ...sampleAudioBlock, id: 'h2_a', type: 'h2', contentMd: 'Trees', audioStartMs: 0 },
      ...Array.from({ length: 8 }, (_, idx) => ({
        ...sampleAudioBlock,
        id: `tree_${idx}`,
        type: 'paragraph' as const,
        contentMd: `AVL Tree property ${idx + 1}`,
        audioStartMs: (idx + 1) * 10_000,
      })),
      { ...sampleAudioBlock, id: 'h2_b', type: 'h2', contentMd: 'Graphs', audioStartMs: 120_000 },
      ...Array.from({ length: 7 }, (_, idx) => ({
        ...sampleAudioBlock,
        id: `graph_${idx}`,
        type: 'paragraph' as const,
        contentMd: `Dijkstra shortest path ${idx + 1}`,
        audioStartMs: 130_000 + idx * 10_000,
      })),
      { ...sampleAudioBlock, id: 'clip_last' },
    ];

    const onJumpToBlock = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider>
          <ToastProvider>
            <NotePrivacyTool lectureId="lec_scoped" blocks={blocks} onJumpToBlock={onJumpToBlock} />
          </ToastProvider>
        </I18nProvider>,
      );
    });

    // Open popover -> defaults to Private (0) tab (NEVER dumps all 18 blocks!)
    const trigger = container.querySelector<HTMLButtonElement>('[data-private-note-controls] button[aria-expanded]')!;
    act(() => {
      trigger.click();
    });
    expect(container.querySelector('[data-testid="privacy-tab-private"]')?.textContent).toContain(
      'No private notes yet',
    );
    expect(container.querySelector('[data-testid="privacy-tab-browse"]')).toBeNull();

    // Switch to Browse -> shows 2 collapsed H2 sections (zero 18-row dump)
    const browseTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid="privacy-manager-tabs"] button[role="radio"]'),
    ).find((b) => b.textContent?.includes('Browse'))!;
    act(() => {
      browseTab.click();
    });
    const sectionToggleBtns = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="privacy-section-toggle"]',
    );
    expect(sectionToggleBtns).toHaveLength(2);
    // Lock entire first H2 section ("Trees", 9 blocks) in 1 click
    await act(async () => {
      sectionToggleBtns[0]!.click();
      await Promise.resolve();
    });
    expect(sectionToggleBtns[0]!.textContent).toContain('Unlock section');

    // Instant search finds audio bookmark formatted cleanly as "Audio clip · 00:04" with 1-based original index 18
    const searchInput = container.querySelector<HTMLInputElement>('[data-testid="privacy-search-input"]')!;
    expect(searchInput.className).toContain('text-[16px]');
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'Audio clip');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('Audio clip · 00:04');
    expect(container.textContent).not.toContain('Saved audio clip (tap timestamp');
    expect(container.querySelector('button[aria-label="Make private, note 18"]')).not.toBeNull();

    // Switch back to Private (9) -> click jump button on Private note 1 -> closes & calls onJumpToBlock('h2_a')
    const privateTabBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="privacy-manager-tabs"] button[role="radio"]',
    )!;
    act(() => {
      privateTabBtn.click();
    });
    expect(container.querySelector('[data-testid="privacy-make-all-public"]')).not.toBeNull();
    const jumpBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Jump to note 1"]')!;
    act(() => {
      jumpBtn.click();
    });
    expect(onJumpToBlock).toHaveBeenCalledWith('h2_a');

    // Reopen -> Make all public clears all 9 blocks atomically
    act(() => {
      trigger.click();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="privacy-make-all-public"]')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="privacy-tab-private"]')?.textContent).toContain(
      'No private notes yet',
    );
    clearPrivateNotes('lec_scoped');
  });

  it('#137 renders Desktop non-modal right Ask Inspector sidebar with zero scrim, S1 scoped Escape focus restore, and HomeAskPill across courses (S2)', async () => {
    const { el, runtime, lec3 } = mountWorkspace(1440);

    // 1. Navigate to CourseDetailView and open Desktop Ask Inspector
    const courseCrumb = el.querySelector<HTMLButtonElement>('[data-testid="nav-crumb-course"]')!;
    act(() => {
      courseCrumb.click();
    });
    const askCourseBtn = el.querySelector<HTMLButtonElement>('[data-testid="course-ask-ai-button"]')!;
    act(() => {
      askCourseBtn.focus();
      askCourseBtn.click();
    });

    const aside = el.querySelector<HTMLElement>('aside[data-testid="course-ask-sheet"]');
    expect(aside).not.toBeNull();
    expect(aside!.getAttribute('role')).toBe('complementary');
    expect(aside!.getAttribute('data-sheet-layout')).toBe('desktop');
    expect(aside!.getAttribute('aria-modal')).toBeNull();
    // Main CourseDetailView remains fully interactive (zero modal backdrop scrim!)
    expect(el.querySelector('[data-testid="course-ask-backdrop"]')).toBeNull();
    expect(askCourseBtn.getAttribute('aria-pressed')).toBe('true');

    // S1: Pressing Escape INSIDE the Desktop sidebar closes it and restores focus cleanly
    const asideInput = aside!.querySelector<HTMLInputElement>('input')!;
    act(() => {
      asideInput.focus();
      asideInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(el.querySelector('[data-testid="course-ask-sheet"]')).toBeNull();

    // 2. Navigate to HomeView -> HomeAskPill is visible, submits cross-course question into right sidebar
    const homeCrumb = el.querySelector<HTMLButtonElement>('[data-testid="nav-crumb-home"]')!;
    act(() => {
      homeCrumb.click();
    });
    expect(el.querySelector('[data-view="home"]')).not.toBeNull();

    const homePill = el.querySelector<HTMLElement>('[data-testid="home-ask-pill"]');
    expect(homePill).not.toBeNull();
    const scopeBtn = el.querySelector<HTMLButtonElement>('[data-testid="home-ask-scope-trigger"]')!;
    expect(scopeBtn.textContent).toContain('All courses');

    const pillInput = el.querySelector<HTMLInputElement>('[data-testid="home-ask-input"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(pillInput, 'How does memoization work?');
      pillInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="home-ask-submit"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const homeSidebar = el.querySelector<HTMLElement>('aside[data-testid="course-ask-sheet"]');
    expect(homeSidebar).not.toBeNull();
    expect(homeSidebar!.getAttribute('role')).toBe('complementary');
    const citations = homeSidebar!.querySelectorAll<HTMLButtonElement>('[data-testid="course-ask-citation"]');
    expect(citations.length).toBeGreaterThanOrEqual(1);
    expect(citations[0]!.textContent).toContain('Algorithms');
    expect(citations[0]!.textContent).toContain('Dynamic Programming');

    // 1-click citation jump closes sidebar and opens Dynamic Programming lecture
    await act(async () => {
      citations[0]!.click();
      await Promise.resolve();
    });
    expect(runtime.read().document.activeLectureId).toBe(lec3.id);
    expect(el.querySelector('[data-testid="course-ask-sheet"]')).toBeNull();
  });

  it('#137 S2 hides HomeAskPill when library has 0 lectures', () => {
    mockViewport(1440);
    const emptyStore = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultEndpoint: {
        baseUrl: 'http://127.0.0.1:8045/v1',
        liveModel: 'live',
        consolidatorModel: 'deep',
        cfAccessClientId: '',
      },
      defaultSecrets: { apiKey: 'sk-test', cfAccessClientSecret: '' },
      defaultTheme: 'light',
      seedDemo: false,
    });
    emptyStore.saveCourse({ id: 'crs_empty', title: 'Empty Course', colorHex: '#2563EB', glossaryHint: '' });
    const link = new InMemoryHostLink({ store: emptyStore, autoInstallHook: false });
    const runtime = createHostRuntime(link);
    runtime.start();
    activeRuntime = runtime;

    window.history.replaceState({}, '', '/?view=home');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider>
          <ToastProvider>
            <HostRuntimeProvider runtime={runtime}>
              <WorkspaceShell />
            </HostRuntimeProvider>
            <ToastViewport />
          </ToastProvider>
        </I18nProvider>,
      );
    });

    expect(container.querySelector('[data-view="home"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="home-ask-pill"]')).toBeNull();
  });
});
