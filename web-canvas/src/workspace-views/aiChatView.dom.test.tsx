// @vitest-environment happy-dom
import { act, StrictMode } from 'react';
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
import { ToastProvider } from '../ui-primitives';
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

function buildMultiCourseStore(empty = false): {
  store: NotebookStore;
  algoCourseId: string;
  econCourseId: string;
  algoLecId: string;
  econLecId: string;
} {
  let tick = 1_720_000_000_000;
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

  if (empty) {
    return { store, algoCourseId: '', econCourseId: '', algoLecId: '', econLecId: '' };
  }

  const algo = store.saveCourse({
    id: 'crs_algo',
    title: 'Algorithms',
    colorHex: '#2563EB',
    glossaryHint: 'Dijkstra, AVL',
  });
  const econ = store.saveCourse({
    id: 'crs_econ',
    title: 'Kinh tế học',
    colorHex: '#10B981',
    glossaryHint: 'vi mô, vĩ mô',
  });

  const lec1 = store.createLecture(algo.id, 'Session 1: Shortest Paths');
  store.updateLecture(lec1.id, { status: 'COMPLETED', durationMs: 420_000, audioPath: 's1.ogg' });
  const lec2 = store.createLecture(econ.id, 'Buổi 1: Kinh tế vi mô');
  store.updateLecture(lec2.id, { status: 'COMPLETED', durationMs: 300_000, audioPath: 's2.ogg' });

  const blk = (
    lectureId: string,
    id: string,
    sortKey: string,
    contentMd: string,
    audioStartMs: number,
  ): NoteBlock => ({
    id,
    lectureId,
    sortKey,
    type: 'paragraph',
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs,
    audioEndMs: audioStartMs + 5_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_720_000_000_000,
  });

  store.applyBlockDeltas(lec1.id, [
    {
      type: 'insert',
      afterBlockId: null,
      block: blk(lec1.id, 'b_algo_1', 'a0', 'Dijkstra shortest path requires non-negative edge weights.', 254_000),
    },
  ]);
  store.applyBlockDeltas(lec2.id, [
    {
      type: 'insert',
      afterBlockId: null,
      block: blk(lec2.id, 'b_econ_1', 'a0', 'Kinh tế vi mô phân tích hành vi cung cầu và giá cân bằng.', 95_000),
    },
  ]);

  return {
    store,
    algoCourseId: algo.id,
    econCourseId: econ.id,
    algoLecId: lec1.id,
    econLecId: lec2.id,
  };
}

async function mountShellStrict(options: {
  store: NotebookStore;
  widthPx?: number;
  initialUrl?: string;
  aiChatStreamDelayMs?: number;
}) {
  mockViewport(options.widthPx ?? 1280);
  window.history.replaceState({}, '', options.initialUrl ?? '/?view=home');
  window.localStorage.clear();

  const link = new InMemoryHostLink({
    store: options.store,
    autoInstallHook: false,
    aiChatStreamDelayMs: options.aiChatStreamDelayMs,
  });
  const runtime = createHostRuntime(link);
  activeRuntime = runtime;

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <StrictMode>
        <I18nProvider>
          <ToastProvider>
            <HostRuntimeProvider runtime={runtime}>
              <WorkspaceShell />
            </HostRuntimeProvider>
          </ToastProvider>
        </I18nProvider>
      </StrictMode>,
    );
  });

  return { el: container, runtime, link };
}

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  activeRuntime?.dispose();
  activeRuntime = null;
  container?.remove();
  container = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('AiChatView — Full-Page AI Chat Workspace under <StrictMode>', () => {
  it('opens serene centered empty state from LibraryCourseSidebar Ask AI, transitions to active thread with shrink-0 scroll items and grounded summary, and jumps audio on citation click', async () => {
    const { store, algoLecId } = buildMultiCourseStore();
    const { el, runtime } = await mountShellStrict({ store, widthPx: 1280, initialUrl: '/?view=home' });

    const askNav = el.querySelector<HTMLButtonElement>('[data-library-nav="ai-chat"]');
    expect(askNav).not.toBeNull();
    await act(async () => {
      askNav!.click();
    });

    expect(el.querySelector('[data-workspace-view="ai-chat"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="ai-chat-greeting"]')?.textContent).toContain(
      'Ready when you are.',
    );
    // History drawer starts collapsed on empty state for pure calm focus
    expect(el.querySelector('[data-testid="ai-chat-history-drawer"]')).toBeNull();
    expect(el.querySelector('[data-testid="ai-chat-composer"]')?.getAttribute('data-docked')).toBe(
      'false',
    );
    // Zero native <select> elements anywhere in AiChatView
    expect(el.querySelectorAll('select').length).toBe(0);

    const textarea = el.querySelector<HTMLTextAreaElement>('[data-testid="ai-chat-input"]')!;
    await act(async () => {
      setControlValue(textarea, 'Explain Dijkstra shortest path');
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(el.querySelectorAll('[data-testid="ai-chat-user-turn"]').length).toBe(1);
      expect(el.querySelectorAll('[data-testid="ai-chat-assistant-turn"]').length).toBe(1);
    });

    // Guardrail C3: verify shrink-0 on scroll wrapper & direct turn items
    const messagesEl = el.querySelector<HTMLElement>('[data-testid="ai-chat-messages"]')!;
    expect(messagesEl.firstElementChild?.className).toContain('shrink-0');
    expect(el.querySelector('[data-testid="ai-chat-user-turn"]')?.className).toContain('shrink-0');
    expect(el.querySelector('[data-testid="ai-chat-assistant-turn"]')?.className).toContain(
      'shrink-0',
    );
    expect(el.querySelector('[data-testid="ai-chat-composer"]')?.getAttribute('data-docked')).toBe(
      'true',
    );

    // Grounded in N lectures transparency pill + popover
    const groundedBtn = el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-grounded-summary"]');
    expect(groundedBtn).not.toBeNull();
    await act(async () => {
      groundedBtn!.click();
    });
    expect(document.querySelector('[data-testid="ai-chat-grounded-popover"]')).not.toBeNull();

    // Clickable citation navigates to lecture AND seeks/plays audio
    const citationBtn = el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-citation"]');
    expect(citationBtn).not.toBeNull();
    expect(citationBtn!.textContent).toContain('04:14');

    await act(async () => {
      citationBtn!.click();
    });

    await vi.waitFor(() => {
      expect(el.querySelector('[data-workspace-view="lecture"]')).not.toBeNull();
    });
    expect(runtime.read().document.activeLectureId).toBe(algoLecId);
    expect(runtime.read().playback.lectureId).toBe(algoLecId);
    expect(runtime.read().playback.isPlaying).toBe(true);
  });

  it('expands seamlessly from HomeAskPill -> CourseAskSheet maximize button preserving exact turns & return pill', async () => {
    const { store } = buildMultiCourseStore();
    const { el } = await mountShellStrict({ store, widthPx: 1280, initialUrl: '/?view=home' });

    const pillInput = el.querySelector<HTMLInputElement>('[data-testid="home-ask-input"]')!;
    await act(async () => {
      setControlValue(pillInput, 'Compare Dijkstra and cung cầu');
    });
    const form = el.querySelector<HTMLFormElement>('[data-testid="home-ask-pill"]')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    await vi.waitFor(() => {
      expect(el.querySelector('[data-testid="course-ask-sheet"]')).not.toBeNull();
      expect(el.querySelector('[data-testid="course-ask-citation"]')).not.toBeNull();
    });

    const expandBtn = el.querySelector<HTMLButtonElement>('[data-testid="course-ask-expand-full"]')!;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn.click();
    });

    await vi.waitFor(() => {
      expect(el.querySelector('[data-workspace-view="ai-chat"]')).not.toBeNull();
      expect(el.querySelectorAll('[data-testid="ai-chat-user-turn"]').length).toBe(1);
      expect(el.querySelectorAll('[data-testid="ai-chat-assistant-turn"]').length).toBe(1);
    });
    expect(el.querySelector('[data-testid="ai-chat-user-turn"]')?.textContent).toContain(
      'Compare Dijkstra and cung cầu',
    );
    expect(el.querySelector('[data-testid="ai-chat-return-pill"]')?.textContent).toContain('Home');
  });

  it('supports mid-stream Stop preserving partial content, Edit & Resend, Regenerate, and Save to note (Structured notes + Summary card)', async () => {
    const { store, algoCourseId, algoLecId } = buildMultiCourseStore();
    const { el } = await mountShellStrict({
      store,
      widthPx: 1280,
      initialUrl: '/?view=ai-chat',
      aiChatStreamDelayMs: 350,
    });

    const textarea = el.querySelector<HTMLTextAreaElement>('[data-testid="ai-chat-input"]')!;
    await act(async () => {
      setControlValue(textarea, 'Explain Dijkstra edge relaxation');
    });
    const sendBtn = el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-send"]')!;
    await act(async () => {
      sendBtn.click();
    });

    // Wait until streaming starts, then click Stop!
    await vi.waitFor(() => {
      const stopBtn = el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-send"]');
      expect(stopBtn?.getAttribute('data-generating')).toBe('true');
    });
    const stopBtn = el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-send"]')!;
    await act(async () => {
      stopBtn.click();
    });

    await vi.waitFor(() => {
      expect(el.querySelector('[data-testid="ai-chat-aborted-badge"]')).not.toBeNull();
    });
    expect(el.querySelector('[role="alert"]')).toBeNull();

    // Edit & Resend on user turn
    const editBtn = el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-edit-turn"]')!;
    await act(async () => {
      editBtn.click();
    });
    const editInput = el.querySelector<HTMLTextAreaElement>('[data-testid="ai-chat-edit-input"]')!;
    await act(async () => {
      setControlValue(editInput, 'Summarize Dijkstra briefly');
    });
    const editSubmit = el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-edit-submit"]')!;
    await act(async () => {
      editSubmit.click();
    });

    await vi.waitFor(
      () => {
        expect(el.querySelector('[data-testid="ai-chat-user-turn"]')?.textContent).toContain(
          'Summarize Dijkstra briefly',
        );
        expect(el.querySelector('[data-testid="ai-chat-aborted-badge"]')).toBeNull();
        expect(el.querySelector('[data-testid="ai-chat-regenerate"]')).not.toBeNull();
      },
      { timeout: 3000 },
    );

    // Click Regenerate and verify single user + single assistant turn (zero duplication)
    const regenBtn = el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-regenerate"]')!;
    await act(async () => {
      regenBtn.click();
    });
    await vi.waitFor(
      () => {
        expect(el.querySelector('[data-testid="ai-chat-send"]')?.getAttribute('data-generating')).toBe(
          'false',
        );
        expect(el.querySelectorAll('[data-testid="ai-chat-user-turn"]').length).toBe(1);
        expect(el.querySelectorAll('[data-testid="ai-chat-assistant-turn"]').length).toBe(1);
      },
      { timeout: 3000 },
    );

    // Save to note -> verify Structured notes & Summary card labels (C5) and actual atomic NoteBlocks created
    const initialBlockCount = store.getBlocks(algoLecId).length;
    const saveTrigger = el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-save-to-note"]')!;
    await act(async () => {
      saveTrigger.click();
    });

    const savePopover = document.querySelector('[data-testid="ai-chat-save-popover"]')!;
    expect(savePopover.textContent).toContain('Structured notes');
    expect(savePopover.textContent).toContain('Summary card');

    const targetLectureBtn = document.querySelector<HTMLButtonElement>(
      `[data-testid="ai-chat-save-target-lecture-${algoLecId}"]`,
    )!;
    await act(async () => {
      targetLectureBtn.click();
    });
    const confirmSaveBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="ai-chat-save-confirm"]',
    )!;
    await act(async () => {
      confirmSaveBtn.click();
    });

    await vi.waitFor(() => {
      expect(store.getBlocks(algoLecId).length).toBeGreaterThan(initialBlockCount);
    });

    // Save as Summary card into a brand-new note in course
    const lecturesBefore = store.getLectures().length;
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-save-to-note"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="ai-chat-save-mode-callout"]')!.click();
      document
        .querySelector<HTMLButtonElement>(`[data-testid="ai-chat-save-target-new-${algoCourseId}"]`)!
        .click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="ai-chat-save-confirm"]')!.click();
    });

    await vi.waitFor(() => {
      expect(store.getLectures().length).toBe(lecturesBefore + 1);
    });
  });

  it('supports General AI on 0-course workspace, history search/pin/rename/delete via CustomAlertDialog, and deleted-course scope healing', async () => {
    // 1. General AI works seamlessly with 0 courses/lectures
    const { store: emptyStore } = buildMultiCourseStore(true);
    const first = await mountShellStrict({
      store: emptyStore,
      widthPx: 1280,
      initialUrl: '/?view=ai-chat',
    });

    const genInput = first.el.querySelector<HTMLTextAreaElement>('[data-testid="ai-chat-input"]')!;
    expect(genInput.placeholder).toContain('Ask anything');
    await act(async () => {
      setControlValue(genInput, 'Giải thích kiến trúc máy tính');
    });
    await act(async () => {
      first.el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-send"]')!.click();
    });
    await vi.waitFor(() => {
      expect(first.el.querySelectorAll('[data-testid="ai-chat-assistant-turn"]').length).toBe(1);
    });

    // Open history drawer -> search diacritic-insensitively -> pin -> delete via CustomAlertDialog
    await act(async () => {
      first.el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-history-toggle"]')!.click();
    });
    const drawer = first.el.querySelector('[data-testid="ai-chat-history-drawer"]')!;
    expect(drawer).not.toBeNull();
    // #205 regression: Desktop 264px drawer heading stays single-line & new-chat button is compact icon
    const drawerHeading = drawer.querySelector('h2')!;
    expect(drawerHeading.className).toContain('whitespace-nowrap');
    expect(drawerHeading.className).toContain('truncate');
    const drawerNewBtn = drawer.querySelector<HTMLButtonElement>('[data-testid="ai-chat-drawer-new"]')!;
    expect(drawerNewBtn.textContent?.trim()).toBe('');
    expect(drawerNewBtn.getAttribute('aria-label')).toBeTruthy();

    const searchInput = drawer.querySelector<HTMLInputElement>(
      '[data-testid="ai-chat-history-search"]',
    )!;
    await act(async () => {
      setControlValue(searchInput, 'kien truc may tinh');
    });
    expect(drawer.querySelectorAll('[data-testid^="ai-chat-thread-row-"]').length).toBe(1);

    const pinBtn = drawer.querySelector<HTMLButtonElement>('[data-testid^="ai-chat-pin-"]')!;
    await act(async () => {
      pinBtn.click();
    });
    await vi.waitFor(() => {
      expect(drawer.querySelector('[data-testid="ai-chat-pinned-heading"]')).not.toBeNull();
    });

    // Inline rename thread inside History Drawer
    const renameBtn = drawer.querySelector<HTMLButtonElement>('[data-testid^="ai-chat-rename-"]')!;
    await act(async () => {
      renameBtn.click();
    });
    const renameInput = drawer.querySelector<HTMLInputElement>(
      '[data-testid^="ai-chat-rename-input-"]',
    )!;
    await act(async () => {
      setControlValue(renameInput, 'Kiến trúc CPU cơ bản');
    });
    const renameForm = renameInput.closest('form')!;
    await act(async () => {
      renameForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(drawer.textContent).toContain('Kiến trúc CPU cơ bản');
    });

    // Clear search so renamed thread remains visible before deletion
    await act(async () => {
      setControlValue(searchInput, '');
    });

    const delBtn = drawer.querySelector<HTMLButtonElement>('[data-testid^="ai-chat-delete-"]')!;
    await act(async () => {
      delBtn.click();
    });

    // Guardrail C5: CustomAlertDialog confirmation (never window.confirm)
    const alertDialog = document.querySelector('[role="alertdialog"]');
    expect(alertDialog).not.toBeNull();
    const confirmDelBtn = Array.from(alertDialog!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Delete chat'),
    )!;
    await act(async () => {
      confirmDelBtn.click();
    });

    await vi.waitFor(() => {
      expect(drawer.querySelectorAll('[data-testid^="ai-chat-thread-row-"]').length).toBe(0);
    });

    // Clean unmount before second scenario
    await act(async () => {
      root!.unmount();
    });
    root = null;
    activeRuntime?.dispose();
    activeRuntime = null;
    container?.remove();
    container = null;
    document.body.innerHTML = '';

    // 2. Scope healing when a scoped course is deleted + Mobile bottom sheet ergonomics
    const { store: multiStore, algoCourseId } = buildMultiCourseStore();
    const second = await mountShellStrict({
      store: multiStore,
      widthPx: 390,
      initialUrl: '/?view=ai-chat',
    });

    // Mobile composer enforces >= 16px class and 2-row responsive wrap (#205) so textarea spans full width
    const mobileComposer = second.el.querySelector<HTMLFormElement>('[data-testid="ai-chat-composer"]')!;
    expect(mobileComposer.className).toContain('flex-wrap');
    const mobileInput = second.el.querySelector<HTMLTextAreaElement>('[data-testid="ai-chat-input"]')!;
    expect(mobileInput.className).toContain('text-[16px]');
    expect(mobileInput.className).toContain('order-1');
    expect(mobileInput.className).toContain('basis-full');
    expect(
      second.el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-scope-trigger"]')!.className,
    ).toContain('order-2');
    expect(
      second.el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-thinking-trigger"]')!.className,
    ).toContain('order-3');
    expect(
      second.el
        .querySelector<HTMLButtonElement>('[data-testid="ai-chat-send"]')!
        .parentElement?.className,
    ).toContain('order-4');

    // Switch scope to Algorithms course via custom Popover
    await act(async () => {
      second.el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-scope-trigger"]')!.click();
    });
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(`[data-testid="ai-chat-scope-option-course-${algoCourseId}"]`)!
        .click();
    });

    // Delete the Algorithms course -> scope automatically heals to General AI with calm notice
    await act(async () => {
      await second.runtime.submit('notebook.deleteCourse', { courseId: algoCourseId });
    });

    await vi.waitFor(() => {
      expect(
        second.el.querySelector('[data-testid="ai-chat-source-removed-notice"]')?.textContent,
      ).toContain('Switched to General AI');
    });

    // Mobile history drawer opens as modal bottom sheet
    await act(async () => {
      second.el.querySelector<HTMLButtonElement>('[data-testid="ai-chat-history-toggle"]')!.click();
    });
    const mobileDrawer = document.querySelector('[data-testid="ai-chat-history-drawer"]');
    expect(mobileDrawer?.getAttribute('data-drawer-layout')).toBe('mobile');
    expect(mobileDrawer?.getAttribute('role')).toBe('dialog');
    expect(mobileDrawer?.getAttribute('aria-modal')).toBe('true');
  });
});
