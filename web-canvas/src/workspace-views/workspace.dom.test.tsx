// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createHostRuntime,
  HostRuntimeProvider,
  INITIAL_CAPTURE_PROJECTION,
  INITIAL_DOCUMENT_PROJECTION,
  INITIAL_VAULT_PROJECTION,
  InMemoryHostLink,
  type HostLink,
  type HostRuntime,
  type HostToWebFrame,
  type IntentRequest,
  type NoteBlock,
  type SearchHit,
} from '../bridge-client';
import { ColorPicker, CustomSelect, ToastProvider } from '../ui-primitives';
import { CourseDialog } from './CourseDialog';
import { DesktopStudioRail } from './DesktopStudioRail';
import { MobileFloatingDock, sanitizePlainError, SettingsDialog, WorkspaceShell } from './index';
import { NotePrivacyControls } from './NotePrivacyControls';
import { TaskOverview } from './TaskOverview';
import { TranscriptStrip } from './TranscriptStrip';
import { WelcomeSignInView } from './WelcomeSignInView';
import {
  ANCHOR_STORAGE_KEY,
  LEGACY_ANCHOR_STORAGE_KEY,
  readSavedAnchor,
  useScrollAnchorSession,
  writeSavedAnchor,
} from './useScrollAnchorSession';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let runtime: HostRuntime | null = null;

function mountShell(seedDemo = false): { el: HTMLElement; runtime: HostRuntime; link: InMemoryHostLink } {
  const link = new InMemoryHostLink({
    targetWindow: window,
    autoInstallHook: true,
    seedDemo,
  });
  runtime = createHostRuntime(link);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <HostRuntimeProvider runtime={runtime!}>
        <WorkspaceShell />
      </HostRuntimeProvider>,
    );
  });
  return { el: container, runtime, link };
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  runtime?.dispose();
  runtime = null;
  if (container) {
    container.remove();
    container = null;
  }
  document.body.innerHTML = '';
  sessionStorage.clear();
  vi.useRealTimers();
  delete (window as unknown as Record<string, unknown>).__keyleafMock;
});

describe('workspace-views Flows A–F & UX safeguards', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('min-width: 960px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  it('keeps the newest all-note task search result when requests resolve out of order', async () => {
    const { el, link } = mountShell(true);
    const pendingSearches: Extract<IntentRequest, { op: 'notebook.searchTasks' }>[] = [];
    const send = link.send.bind(link);
    link.send = (frame) => {
      if (frame.op === 'notebook.searchTasks') pendingSearches.push(frame);
      else send(frame);
    };
    const makeHit = (blockId: string, task: string): SearchHit => ({
      blockId,
      lectureId: `lecture-${blockId}`,
      courseId: 'course-1',
      lectureTitle: 'Previous lecture',
      courseTitle: 'Course',
      blockType: 'paragraph',
      snippet: `- [ ] ${task}`,
      audioStartMs: 0,
      rank: 1,
    });
    let responseHits: SearchHit[] = [];
    link.store.searchTasks = () => responseHits;
    const clickButton = (label: string) => {
      const button = [...el.querySelectorAll<HTMLButtonElement>('button')]
        .find((candidate) => candidate.textContent?.trim() === label);
      if (!button) throw new Error(`Missing button: ${label}`);
      act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    };

    const tasksTab = el.querySelector<HTMLButtonElement>(
      '[role="radiogroup"][aria-label="Studio view"] [role="radio"][aria-label="Tasks"]',
    );
    if (!tasksTab) throw new Error('Missing Tasks studio rail tab');
    act(() => tasksTab.click());

    clickButton('All notes');
    clickButton('All notes');
    clickButton('All notes');
    expect(pendingSearches).toHaveLength(2);

    await act(async () => {
      responseHits = [makeHit('newest', 'Newest result')];
      send(pendingSearches[1]!);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      responseHits = [makeHit('stale', 'Stale result')];
      send(pendingSearches[0]!);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(el.textContent).toContain('Newest result');
    expect(el.textContent).not.toContain('Stale result');
  });

  it('Flow A & B: launches into clean empty state, validates New Course, and starts lecture in <= 2 taps', () => {
    const { el } = mountShell(false);

    expect(el.textContent).toContain('Ready for your first lecture');
    expect(el.textContent).toContain('Your notes and audio stay saved on this tablet.');

    const newCourseBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'New Course',
    );
    expect(newCourseBtn).toBeDefined();

    act(() => {
      newCourseBtn!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('New Course');
    expect(dialog.textContent).toContain('Topic Keywords');

    // Submit empty name shows inline validation
    const createBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Create Course',
    );
    act(() => {
      createBtn!.click();
    });
    expect(dialog.textContent).toContain('Enter a course name');

    // Fill Course Name & submit
    const nameInput = dialog.querySelector('#course-name-input') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(nameInput, 'Data Structures');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    act(() => {
      createBtn!.click();
    });

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(el.textContent).toContain('No lectures yet');

    // Tap 1: Start Lecture -> opens setup dialog -> Tap 2: Microphone starts recording
    const startBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Start Lecture'),
    );
    expect(startBtn).toBeDefined();
    act(() => {
      startBtn!.click();
    });
    const micChoice = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="new-lecture-mode-mic"]',
    );
    expect(micChoice).not.toBeNull();
    act(() => {
      micChoice!.click();
    });

    expect(el.textContent).toContain('Listening quietly...');
    expect(el.textContent).toContain('Connected');
  });

  it('Flow C, D & E: reflects offline/silenced/syncing states and confirms End only when actively recording', () => {
    vi.useFakeTimers();
    const { el } = mountShell(true);

    const startBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Start Lecture'),
    );
    act(() => {
      startBtn!.click();
    });
    act(() => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="new-lecture-mode-mic"]')!
        .click();
    });

    const hook = (
      window as unknown as {
        __keyleafMock: {
          setOfflineQueue: (pending: number, online?: boolean) => void;
          setMicSilenced: (silenced: boolean) => void;
        };
      }
    ).__keyleafMock;

    // Syncing queue online
    act(() => {
      hook.setOfflineQueue(3, true);
    });
    expect(el.textContent).toContain('Syncing · 3 left');

    // Offline with waiting clips
    act(() => {
      hook.setOfflineQueue(4, false);
    });
    expect(el.textContent).toContain('Saving locally · 4 waiting');

    // Back online & cleared
    act(() => {
      hook.setOfflineQueue(0, true);
    });
    expect(el.textContent).toContain('Connected');

    // End while recording opens CustomAlertDialog with Keep Recording focused
    const endBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'End',
    );
    act(() => {
      endBtn!.click();
    });
    const alert = document.body.querySelector('[role="alertdialog"]') as HTMLElement;
    expect(alert).not.toBeNull();
    expect(alert.textContent).toContain('End this lecture?');
    expect(document.activeElement?.textContent).toBe('Keep Recording');

    act(() => {
      (document.activeElement as HTMLButtonElement).click();
    });
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();

    // Silenced mic banner appears
    act(() => {
      hook.setMicSilenced(true);
    });
    expect(el.textContent).toContain('Microphone paused by another app.');

    // End while PAUSED stops immediately without confirmation
    const endPausedBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'End',
    );
    act(() => {
      endPausedBtn!.click();
    });
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('Flow F & Settings: supports Vietnamese diacritic search, Settings Private Access, and plainErrors sanitization', { timeout: 15_000 }, async () => {
    vi.useFakeTimers();
    const { el, link } = mountShell(true);

    const searchInput = el.querySelector('#sidebar-search') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'duong di');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(el.textContent).toContain('Balanced Search Trees & Graph Paths');

    // Clear search
    const clearBtn = el.querySelector('button[aria-label="Clear search"]') as HTMLButtonElement;
    act(() => {
      clearBtn.click();
    });
    expect(searchInput.value).toBe('');

    // Open Settings and verify zero-jargon labels & Private Access accordion
    const settingsBtn = el.querySelector('button[aria-label="Settings"]') as HTMLButtonElement;
    act(() => {
      settingsBtn.click();
    });
    act(() => {
      vi.runOnlyPendingTimers();
    });
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain('Server Address');
    expect(dialog.textContent).toContain('Access Key');
    expect(dialog.textContent).toContain('Fast Note Mode');
    expect(dialog.textContent).toContain('Deep Summary Mode');
    expect(dialog.textContent).toContain('AI thinking');
    expect(dialog.textContent).toContain('Automatic');
    const thinkingSelect = dialog.querySelector('#settings-thinking-effort') as HTMLButtonElement;
    act(() => {
      thinkingSelect.click();
    });
    const thinkingOptions = document.body.querySelector('[role="listbox"]') as HTMLElement;
    expect(thinkingOptions.textContent).toContain('Fast');
    expect(thinkingOptions.textContent).toContain('Balanced');
    expect(thinkingOptions.textContent).toContain('Deep');
    const customOption = Array.from(thinkingOptions.querySelectorAll('[role="option"]')).find(
      (option) => option.textContent?.includes('Custom'),
    ) as HTMLButtonElement;
    act(() => {
      customOption.click();
    });
    expect(dialog.textContent).toContain('Custom thinking level');
    const customThinkingInput = dialog.querySelector('#settings-custom-thinking-effort') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(customThinkingInput, 'xhigh');
      customThinkingInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveButton = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Save') as HTMLButtonElement;
    await act(async () => { saveButton.click(); });
    expect(link.store.getInternalSettings()).toMatchObject({ thinkingEffortMode: 'custom', customThinkingEffort: 'xhigh' });
    act(() => { settingsBtn.click(); });
    expect((document.body.querySelector('#settings-custom-thinking-effort') as HTMLInputElement).value).toBe('xhigh');
    const reopenedDialog = document.body.querySelector('[role="dialog"]') as HTMLElement;

    const privateBtn = Array.from(reopenedDialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Private Access'),
    );
    expect(privateBtn?.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      privateBtn!.click();
    });
    expect(privateBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(reopenedDialog.textContent).toContain('Service ID');
    expect(reopenedDialog.textContent).toContain('Service Secret');

    // Plain error mapping
    expect(sanitizePlainError('HTTP 401 Unauthorized: invalid bearer token')).toBe(
      'Invalid access key.',
    );
    expect(sanitizePlainError('SSLHandshakeException: certificate expired')).toBe(
      'Secure connection failed. Check your server address.',
    );
    expect(sanitizePlainError('SocketTimeoutException: timeout after 10000ms')).toBe(
      'Server took too long to respond.',
    );
    expect(sanitizePlainError('HTTP/1.1 500 Internal Server Error')).toBe(
      'Could not reach server. Check the address or Wi-Fi.',
    );
    expect(sanitizePlainError('502 Bad Gateway')).toBe(
      'Could not reach server. Check the address or Wi-Fi.',
    );
    expect(sanitizePlainError('connect ETIMEDOUT 127.0.0.1:8045')).toBe(
      'Server took too long to respond.',
    );
    expect(sanitizePlainError('getaddrinfo ENOTFOUND example.invalid')).toBe(
      'Could not reach server. Check the address or Wi-Fi.',
    );
    expect(
      sanitizePlainError(
        'java.lang.OutOfMemoryError: Failed to allocate 16MB\n\tat com.keyleaf.Main.run(Main.kt:10)',
      ),
    ).toBe('Could not reach server. Check the address or Wi-Fi.');
    expect(sanitizePlainError('Unexpected EOF from upstream server')).toBe(
      'Could not reach server. Check the address or Wi-Fi.',
    );
    expect(sanitizePlainError('Copied')).toBe('Copied');
    expect(sanitizePlainError('Connected (2.1s)')).toBe('Connected (2.1s)');
    expect(sanitizePlainError('Could not save note file. Please try again.')).toBe(
      'Could not save note file. Please try again.',
    );
    expect(sanitizePlainError('Disk permission error saving note file')).toBe(
      'Could not save note file. Please try again.',
    );
  });

  it('queues rapid consecutive ApplyPatchOps in FIFO order without dropping earlier patches', async () => {
    vi.useFakeTimers();
    Element.prototype.animate = vi.fn(() => {
      let resolveFn: ((v?: unknown) => void) | null = null;
      const finished = new Promise((resolve) => {
        resolveFn = resolve;
      }) as unknown as Promise<Animation>;
      return {
        cancel: () => resolveFn?.(),
        finish: () => resolveFn?.(),
        finished,
      } as unknown as Animation;
    });

    const { el, runtime: rt } = mountShell(true);
    await act(async () => {
      await Promise.resolve();
    });
    const hook = (
      window as unknown as {
        __keyleafMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__keyleafMock;

    const current = rt.read().document;
    const lecId = current.activeLectureId!;
    const rev = current.revision;

    await act(async () => {
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: lecId,
          revision: rev + 1,
          mutations: [
            {
              type: 'insert',
              afterBlockId: current.blocks.at(-1)?.id ?? null,
              block: {
                id: 'rapid_1',
                lectureId: lecId,
                sortKey: 'z1',
                type: 'paragraph',
                contentMd: 'Rapid patch one',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 300_000,
                audioEndMs: 301_000,
                status: 'draft',
                supersededBy: null,
                revision: 1,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: lecId,
          revision: rev + 2,
          mutations: [
            {
              type: 'insert',
              afterBlockId: 'rapid_1',
              block: {
                id: 'rapid_2',
                lectureId: lecId,
                sortKey: 'z2',
                type: 'paragraph',
                contentMd: 'Rapid patch two',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 301_000,
                audioEndMs: 302_000,
                status: 'draft',
                supersededBy: null,
                revision: 1,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });

    expect(el.textContent).toContain('Rapid patch one');
    expect(el.textContent).toContain('Rapid patch two');
    expect(el.querySelectorAll('[data-block-id="rapid_1"] .vn-insert-bar')).toHaveLength(1);
    expect(el.querySelectorAll('[data-block-id="rapid_2"] .vn-insert-bar')).toHaveLength(1);
  });

  it('compact (<960px) sidebar drawer exposes dialog a11y, New course aria-label, Tab trap, and Escape focus restore', () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        media: '(min-width: 960px)',
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const { el } = mountShell(false);
    const showBtn = el.querySelector('button[aria-label="Show sidebar"]') as HTMLButtonElement;
    expect(showBtn).not.toBeNull();

    act(() => {
      showBtn.focus();
      showBtn.click();
    });

    const drawerDialog = el.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(drawerDialog).not.toBeNull();
    expect(drawerDialog.getAttribute('aria-label')).toBe('Keyleaf');
    expect(drawerDialog.querySelector('button[aria-label="New course"]')).not.toBeNull();

    // Tab wraps within drawer dialog
    const focusables = Array.from(drawerDialog.querySelectorAll<HTMLElement>('button, input'));
    const lastFocusable = focusables.at(-1)!;
    const firstFocusable = focusables[0]!;
    act(() => {
      lastFocusable.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(drawerDialog.contains(document.activeElement)).toBe(true);
    expect(firstFocusable).toBeDefined();

    // Escape closes drawer and restores focus to Show sidebar
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(el.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    const restoredShowBtn = el.querySelector('button[aria-label="Show sidebar"]');
    expect(restoredShowBtn).not.toBeNull();
    expect(document.activeElement).toBe(restoredShowBtn);
  });

  it('keeps retracted block and .vn-strike-layer alive in WorkspaceShell at t=150ms until ~1000ms completes', async () => {
    vi.useFakeTimers();
    Element.prototype.animate = vi.fn(() => {
      const finished = Promise.resolve() as unknown as Promise<Animation>;
      return {
        cancel: vi.fn(),
        finish: vi.fn(),
        finished,
      } as unknown as Animation;
    });
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { top: 10, left: 10, width: 120, height: 18, right: 130, bottom: 28 } as DOMRect,
    ] as unknown as DOMRectList);

    const { el, runtime: rt } = mountShell(true);
    await act(async () => {
      await Promise.resolve();
    });

    const hook = (
      window as unknown as {
        __keyleafMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__keyleafMock;

    const snap = rt.read().document;
    const lecId = snap.activeLectureId!;
    const targetId = snap.blocks[1]!.id;

    await act(async () => {
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: lecId,
          revision: snap.revision + 1,
          mutations: [{ type: 'retract', blockId: targetId, reason: 'Corrected' }],
        },
      });
      await Promise.resolve();
    });

    // At t=150ms, target block and .vn-strike-layer MUST still exist in DOM!
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(el.querySelector(`[data-block-id="${targetId}"]`)).not.toBeNull();
    expect(el.querySelectorAll(`[data-block-id="${targetId}"] .vn-strike-layer`)).toHaveLength(1);

    // At t=1050ms, target block is removed cleanly
    await act(async () => {
      vi.advanceTimersByTime(900);
    });
    expect(el.querySelector(`[data-block-id="${targetId}"]`)).toBeNull();
  });

  it('Tab while ConfirmDialogs alertdialog is open over compact CourseSidebar keeps focus inside alertdialog', () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        media: '(min-width: 960px)',
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const { el } = mountShell(true);
    const controlsBtn = el.querySelector('button[aria-label="Studio controls"]') as HTMLButtonElement;
    expect(controlsBtn).not.toBeNull();
    act(() => {
      controlsBtn.click();
    });
    const showBtn = document.body.querySelector('button[aria-label="Show sidebar"]') as HTMLButtonElement;
    expect(showBtn).not.toBeNull();
    act(() => {
      showBtn.click();
    });

    const courseOptsBtn = el.querySelector('button[aria-label^="Course options for "]') as HTMLButtonElement;
    expect(courseOptsBtn).not.toBeNull();
    act(() => {
      courseOptsBtn.click();
    });

    const deleteCourseBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete',
    ) as HTMLButtonElement;
    expect(deleteCourseBtn).not.toBeUndefined();
    act(() => {
      deleteCourseBtn.click();
    });

    const alertDialog = document.body.querySelector('[role="alertdialog"]') as HTMLElement;
    expect(alertDialog).not.toBeNull();

    const alertButtons = Array.from(alertDialog.querySelectorAll<HTMLButtonElement>('button'));
    expect(alertButtons.length).toBeGreaterThanOrEqual(2);
    act(() => {
      alertButtons[0]!.focus();
      alertButtons[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(alertDialog.contains(document.activeElement)).toBe(true);

    act(() => {
      alertButtons[1]!.focus();
      alertButtons[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(alertDialog.contains(document.activeElement)).toBe(true);
  });

  it('keeps LivingEditor mounted during sole-block retract in RECORDING so strikethrough plays at 200ms and Listening for speech... appears after 1000ms', async () => {
    vi.useFakeTimers();
    Element.prototype.animate = vi.fn(() => {
      const finished = Promise.resolve() as unknown as Promise<Animation>;
      return {
        cancel: vi.fn(),
        finish: vi.fn(),
        finished,
      } as unknown as Animation;
    });
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { top: 10, left: 10, width: 120, height: 18, right: 130, bottom: 28 } as DOMRect,
    ] as unknown as DOMRectList);

    const { el } = mountShell(false);
    await act(async () => {
      await Promise.resolve();
    });

    const hook = (
      window as unknown as {
        __keyleafMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__keyleafMock;

    await act(async () => {
      hook.pushKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_sole',
              title: 'Algorithms',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_sole',
          lectures: [
            {
              id: 'lec_sole',
              courseId: 'c_sole',
              title: 'Sole Block Lecture',
              startedAt: 1,
              endedAt: null,
              durationMs: 5000,
              audioPath: '',
              status: 'RECORDING',
            },
          ],
          activeLectureId: 'lec_sole',
          blocks: [
            {
              id: 'p0',
              lectureId: 'lec_sole',
              sortKey: 'a0',
              type: 'paragraph',
              contentMd: 'Only block p0',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 2000,
              status: 'draft',
              supersededBy: null,
              revision: 1,
              updatedAt: 1,
            },
          ],
          revision: 1,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId: 'lec_sole',
            captureState: 'RECORDING',
            elapsedMs: 5000,
            rmsDb: -20,
            pendingChunks: 0,
            isSilenced: false,
          },
          permissions: {
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: true,
          },
        },
      });
      await Promise.resolve();
    });

    expect(el.querySelector('[data-block-id="p0"]')).not.toBeNull();

    await act(async () => {
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_sole',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'p0', reason: 'Corrected' }],
        },
      });
      await Promise.resolve();
    });

    // At 200ms: p0 MUST still be rendered with .vn-strike-layer and Listening for speech... MUST NOT appear yet
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(el.querySelector('[data-block-id="p0"]')).not.toBeNull();
    expect(el.querySelectorAll('[data-block-id="p0"] .vn-strike-layer')).toHaveLength(1);
    expect(el.textContent).not.toContain('Listening for speech...');

    // After 1000ms collapse finishes: p0 removed and Listening for speech... appears
    await act(async () => {
      vi.advanceTimersByTime(950);
    });
    expect(el.querySelector('[data-block-id="p0"]')).toBeNull();
    expect(el.textContent).toContain('Listening for speech...');
  });

  it('preserves replacedDeferredRef across sole-block retract during RECORDING for both 800ms and 1200ms head-prepend follow-ups', async () => {
    vi.useFakeTimers();
    Element.prototype.animate = vi.fn(() => {
      const finished = Promise.resolve() as unknown as Promise<Animation>;
      return {
        cancel: vi.fn(),
        finish: vi.fn(),
        finished,
      } as unknown as Animation;
    });
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { top: 10, left: 10, width: 120, height: 18, right: 130, bottom: 28 } as DOMRect,
    ] as unknown as DOMRectList);

    const { el } = mountShell(false);
    await act(async () => {
      await Promise.resolve();
    });

    const hook = (
      window as unknown as {
        __keyleafMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__keyleafMock;

    const mkBlock = (lectureId: string, id: string, sortKey: string, contentMd: string) => ({
      id,
      lectureId,
      sortKey,
      type: 'paragraph' as const,
      contentMd,
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 1000,
      status: 'draft' as const,
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    });

    const hydrateSole = (lectureId: string) =>
      hook.pushKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_hp',
              title: 'Algorithms',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_hp',
          lectures: [
            {
              id: lectureId,
              courseId: 'c_hp',
              title: 'Head Prepend Lecture',
              startedAt: 1,
              endedAt: null,
              durationMs: 5000,
              audioPath: '',
              status: 'RECORDING',
            },
          ],
          activeLectureId: lectureId,
          blocks: [mkBlock(lectureId, 'p0', 'a0', 'Retracted sole block')],
          revision: 1,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId,
            captureState: 'RECORDING',
            elapsedMs: 5000,
            rmsDb: -20,
            pendingChunks: 0,
            isSilenced: false,
          },
          permissions: {
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: true,
          },
        },
      });

    const sendFollowUp = (lectureId: string) =>
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId,
          revision: 3,
          mutations: [
            { type: 'insert', afterBlockId: 'p0', block: mkBlock(lectureId, 'r1', 'a1', 'Temp r1') },
            { type: 'insert', afterBlockId: 'r1', block: mkBlock(lectureId, 'y1', 'a2', 'Child y1') },
            { type: 'insert', afterBlockId: 'p0', block: mkBlock(lectureId, 'z', 'a0', 'Sibling z') },
            { type: 'insert', afterBlockId: 'r1', block: mkBlock(lectureId, 'y2', 'a3', 'Child y2') },
            { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
          ],
        },
      });

    // Case A: Follow-up arrives at 800ms (mid-collapse)
    await act(async () => {
      hydrateSole('lec_hp_800');
      await Promise.resolve();
    });
    await act(async () => {
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_hp_800',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
        },
      });
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await act(async () => {
      sendFollowUp('lec_hp_800');
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    const ids800 = Array.from(el.querySelectorAll('[data-block-id]')).map((n) =>
      n.getAttribute('data-block-id'),
    );
    expect(ids800).toEqual(['z', 'y2', 'y1']);

    // Case B: Follow-up arrives at 1200ms (after p0 finished collapsing and Listening for speech... appeared)
    await act(async () => {
      hydrateSole('lec_hp_1200');
      await Promise.resolve();
    });
    await act(async () => {
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_hp_1200',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
        },
      });
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(el.textContent).toContain('Listening for speech...');

    await act(async () => {
      sendFollowUp('lec_hp_1200');
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    const ids1200 = Array.from(el.querySelectorAll('[data-block-id]')).map((n) =>
      n.getAttribute('data-block-id'),
    );
    expect(ids1200).toEqual(['z', 'y2', 'y1']);
    expect(el.textContent).not.toContain('Listening for speech...');
  });

  it('handles brand-new empty RECORDING lecture, cross-lecture empty switch, and RECORDING -> PAUSED -> IDLE transitions cleanly', async () => {
    vi.useFakeTimers();
    Element.prototype.animate = vi.fn(() => {
      const finished = Promise.resolve() as unknown as Promise<Animation>;
      return {
        cancel: vi.fn(),
        finish: vi.fn(),
        finished,
      } as unknown as Animation;
    });

    const { el } = mountShell(false);
    await act(async () => {
      await Promise.resolve();
    });

    const hook = (
      window as unknown as {
        __keyleafMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__keyleafMock;

    const pushState = (
      lectureId: string,
      blocks: Array<{ id: string; sortKey: string; contentMd: string }>,
      captureState: 'RECORDING' | 'PAUSED' | 'IDLE',
      status: 'RECORDING' | 'PAUSED' | 'COMPLETED',
    ) =>
      hook.pushKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_trans',
              title: 'Algorithms',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_trans',
          lectures: [
            {
              id: lectureId,
              courseId: 'c_trans',
              title: `Lecture ${lectureId}`,
              startedAt: 1,
              endedAt: status === 'COMPLETED' ? 2 : null,
              durationMs: 2000,
              audioPath: '',
              status,
            },
          ],
          activeLectureId: lectureId,
          blocks: blocks.map((b) => ({
            id: b.id,
            lectureId,
            sortKey: b.sortKey,
            type: 'paragraph',
            contentMd: b.contentMd,
            codeLang: null,
            calloutKind: null,
            audioStartMs: 0,
            audioEndMs: 1000,
            status: 'draft',
            supersededBy: null,
            revision: 1,
            updatedAt: 1,
          })),
          revision: 1,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId: captureState === 'IDLE' ? null : lectureId,
            captureState,
            elapsedMs: 2000,
            rmsDb: -20,
            pendingChunks: 0,
            isSilenced: false,
          },
          permissions: {
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: true,
          },
        },
      });

    // 1. Brand-new RECORDING lecture with blocks: []
    await act(async () => {
      pushState('lec_new', [], 'RECORDING', 'RECORDING');
      await Promise.resolve();
    });
    expect(el.textContent).toContain('Listening for speech...');
    expect(el.querySelector('[data-testid="edit-notes-toggle"]')).toBeNull();

    // First insert b1 hides Listening for speech... and leaves 0 empty <p>
    await act(async () => {
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_new',
          revision: 2,
          mutations: [
            {
              type: 'insert',
              afterBlockId: null,
              block: {
                id: 'b1',
                lectureId: 'lec_new',
                sortKey: 'a0',
                type: 'paragraph',
                contentMd: 'First block',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 0,
                audioEndMs: 1000,
                status: 'draft',
                supersededBy: null,
                revision: 2,
                updatedAt: 1,
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });
    expect(el.textContent).not.toContain('Listening for speech...');
    expect(Array.from(el.querySelectorAll('[data-block-id]')).map((n) => n.getAttribute('data-block-id'))).toEqual(['b1']);
    const editNotesButton = el.querySelector('[data-testid="edit-notes-toggle"]') as HTMLButtonElement;
    expect(editNotesButton).not.toBeNull();
    act(() => editNotesButton.click());
    expect(editNotesButton.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('true');
    act(() => editNotesButton.click());
    expect(editNotesButton.getAttribute('aria-pressed')).toBe('false');
    const emptyPs = Array.from(el.querySelectorAll('.ProseMirror p')).filter(
      (p) => !p.closest('[data-block-id]') && (p.textContent ?? '').trim() === '',
    );
    expect(emptyPs).toHaveLength(0);

    // 2. Switch to another empty RECORDING lecture -> resets cleanly
    await act(async () => {
      pushState('lec_empty_2', [], 'RECORDING', 'RECORDING');
      await Promise.resolve();
    });
    expect(el.textContent).toContain('Listening for speech...');
    expect(el.querySelectorAll('[data-block-id]')).toHaveLength(0);

    // 3. PAUSED -> IDLE (COMPLETED) when empty
    await act(async () => {
      pushState('lec_empty_2', [], 'PAUSED', 'PAUSED');
      await Promise.resolve();
    });
    expect(el.textContent).toContain('Listening for speech...');

    await act(async () => {
      pushState('lec_empty_2', [], 'IDLE', 'COMPLETED');
      await Promise.resolve();
    });
    expect(el.textContent).not.toContain('Listening for speech...');
    expect(el.querySelector('[role="radio"]')).not.toBeNull();
  });

  it('preserves all 12 plain connection error strings unaltered in sanitizePlainError', () => {
    const approvedMessages = [
      'Enter a valid server address.',
      'Enter a fast note mode name.',
      'Invalid access key.',
      'Access denied. Check your access key.',
      'Access denied. Check your access key or private access settings.',
      'Selected note mode was not found on the server.',
      'Server is busy right now. Please try again shortly.',
      'Server had a temporary problem. Please try again.',
      'Server returned an unexpected response.',
      'Secure connection failed. Check your server address.',
      'Server took too long to respond.',
      'Could not reach server. Check the server address or Wi-Fi.',
      'Could not reach server. Check the address or Wi-Fi.',
      'Could not copy notes.',
      'Could not save file on this tablet.',
      'Could not save note file. Please try again.',
    ];

    for (const message of approvedMessages) {
      expect(sanitizePlainError(message)).toBe(message);
    }
  });

  it('displays failed ExportResult message briefly in LectureHeader and clears it after timeout', async () => {
    vi.useFakeTimers();
    const { el } = mountShell(true);
    await act(async () => {
      await Promise.resolve();
    });

    const hook = (
      window as unknown as {
        __keyleafMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__keyleafMock;

    await act(async () => {
      hook.pushKotlinMessage({
        type: 'ExportResult',
        requestId: 'exp-fail',
        payload: {
          ok: false,
          mode: 'clipboard',
          message: 'Could not copy notes.',
        },
      });
      await Promise.resolve();
    });

    expect(el.textContent).toContain('Could not copy notes.');

    await act(async () => {
      vi.advanceTimersByTime(2500);
    });
    expect(el.textContent).not.toContain('Could not copy notes.');
  });

  it('restores focus to Course options trigger inside compact (<960px) drawer after cancelling Delete CustomAlertDialog', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        media: '(min-width: 960px)',
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const { el } = mountShell(true);
    const controlsBtn = el.querySelector('button[aria-label="Studio controls"]') as HTMLButtonElement;
    expect(controlsBtn).not.toBeNull();
    act(() => {
      controlsBtn.click();
    });
    const showBtn = document.body.querySelector('button[aria-label="Show sidebar"]') as HTMLButtonElement;
    expect(showBtn).not.toBeNull();
    act(() => {
      showBtn.click();
    });

    const courseOptsBtn = el.querySelector(
      'button[aria-label^="Course options for "]',
    ) as HTMLButtonElement;
    expect(courseOptsBtn).not.toBeNull();
    act(() => {
      courseOptsBtn.click();
    });

    const deleteCourseBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete',
    ) as HTMLButtonElement;
    expect(deleteCourseBtn).toBeDefined();
    act(() => {
      deleteCourseBtn.click();
    });

    const alertDialog = document.body.querySelector('[role="alertdialog"]') as HTMLElement;
    expect(alertDialog).not.toBeNull();

    const cancelBtn = Array.from(alertDialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Cancel',
    );
    expect(cancelBtn).toBeDefined();

    await act(async () => {
      cancelBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });

    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(courseOptsBtn);
  });

  it('renders AudioPlayerBar and hides TranscriptStrip during PAUSED break-time playback', async () => {
    const { el } = mountShell(false);
    await act(async () => {
      await Promise.resolve();
    });

    const hook = (
      window as unknown as {
        __keyleafMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__keyleafMock;

    await act(async () => {
      hook.pushKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_p',
              title: 'Systems',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_p',
          lectures: [
            {
              id: 'lec_paused',
              courseId: 'c_p',
              title: 'Paused Lecture',
              startedAt: 1,
              endedAt: null,
              durationMs: 90_000,
              audioPath: '/tmp/master.ogg',
              status: 'PAUSED',
            },
          ],
          activeLectureId: 'lec_paused',
          blocks: [
            {
              id: 'b_p1',
              lectureId: 'lec_paused',
              sortKey: 'a0',
              type: 'paragraph',
              contentMd: 'Break review point',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 12_000,
              audioEndMs: 18_000,
              status: 'stable',
              supersededBy: null,
              revision: 1,
              updatedAt: 1,
            },
          ],
          revision: 1,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId: 'lec_paused',
            captureState: 'PAUSED',
            elapsedMs: 20_000,
            rmsDb: -60,
            pendingChunks: 0,
            isSilenced: false,
          },
          permissions: {
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: true,
          },
        },
      });
      await Promise.resolve();
    });

    // Before playback starts, TranscriptStrip is visible and AudioPlayerBar is hidden
    expect(el.querySelector('[aria-label="Live audio text"]')).not.toBeNull();
    expect(el.querySelector('[aria-label="Audio player"]')).toBeNull();

    // PlaybackProgress opens AudioPlayerBar and hides TranscriptStrip so they never overlap
    await act(async () => {
      hook.pushKotlinMessage({
        type: 'PlaybackProgress',
        requestId: null,
        payload: {
          lectureId: 'lec_paused',
          positionMs: 12_000,
          durationMs: 90_000,
          isPlaying: true,
          speed: 1.0,
        },
      });
      await Promise.resolve();
    });

    expect(el.querySelector('[aria-label="Audio player"]')).not.toBeNull();
    expect(el.querySelector('[role="slider"][aria-label="Audio position"]')).not.toBeNull();
    expect(el.querySelector('[aria-label="Live audio text"]')).toBeNull();
  });

  it('does not emit notebook.search on whitespace-only sidebar search input and renders failed file ExportResult message verbatim', async () => {
    vi.useFakeTimers();
    const sent: IntentRequest[] = [];
    const customLink: HostLink = {
      send: (frame: IntentRequest) => sent.push(frame),
      subscribe: (listener: (frame: HostToWebFrame) => void) => {
        setTimeout(() => {
          listener({
            frame: 'state_patch',
            kind: 'reset',
            generation: 1,
            domain: 'vault',
            patch: { ...INITIAL_VAULT_PROJECTION },
          });
          listener({
            frame: 'state_patch',
            kind: 'reset',
            generation: 1,
            domain: 'capture',
            patch: { ...INITIAL_CAPTURE_PROJECTION },
          });
          listener({
            frame: 'state_patch',
            kind: 'reset',
            generation: 1,
            domain: 'notebook',
            revision: 1,
            patch: {
              ...INITIAL_DOCUMENT_PROJECTION,
              courses: [
                {
                  id: 'c_1',
                  title: 'Algorithms',
                  colorHex: '#2563EB',
                  glossaryHint: '',
                  createdAt: 1,
                  updatedAt: 1,
                },
              ],
              activeCourseId: 'c_1',
              lectures: [
                {
                  id: 'l_1',
                  courseId: 'c_1',
                  title: 'Lec 1',
                  startedAt: 1,
                  endedAt: 2,
                  durationMs: 1000,
                  audioPath: '',
                  status: 'COMPLETED',
                },
              ],
              activeLectureId: 'l_1',
              blocks: [],
              revision: 1,
            },
          });
          listener({
            frame: 'intent_res',
            intentId: 'exp_file_fail',
            ok: true,
            data: {
              ok: false,
              mode: 'file',
              message: 'Could not save note file. Please try again.',
            },
          });
        }, 0);
        return () => {};
      },
    };

    const customRuntime = createHostRuntime(customLink);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <HostRuntimeProvider runtime={customRuntime}>
          <WorkspaceShell />
        </HostRuntimeProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(10);
    });

    expect(container.textContent).toContain('Could not save note file. Please try again.');
    expect(container.textContent).not.toContain('Could not reach server');

    const searchInput = container.querySelector('#sidebar-search') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, '   ');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      vi.advanceTimersByTime(250);
    });

    expect(sent.some((m) => m.op === 'notebook.search')).toBe(false);
    customRuntime.dispose();
  });

  it('does not clobber #sidebar-search back to "b" when typing "b " then clearing to "" inside 180ms debounce as stale search delta ("b") arrives', async () => {
    vi.useFakeTimers();
    const sent: IntentRequest[] = [];
    let emitFrame: ((frame: HostToWebFrame) => void) | null = null;
    const customLink: HostLink = {
      send: (frame: IntentRequest) => sent.push(frame),
      subscribe: (listener: (frame: HostToWebFrame) => void) => {
        emitFrame = listener;
        setTimeout(() => {
          listener({
            frame: 'state_patch',
            kind: 'reset',
            generation: 1,
            domain: 'vault',
            patch: { ...INITIAL_VAULT_PROJECTION },
          });
          listener({
            frame: 'state_patch',
            kind: 'reset',
            generation: 1,
            domain: 'capture',
            patch: { ...INITIAL_CAPTURE_PROJECTION },
          });
          listener({
            frame: 'state_patch',
            kind: 'reset',
            generation: 1,
            domain: 'notebook',
            revision: 1,
            patch: {
              ...INITIAL_DOCUMENT_PROJECTION,
              courses: [
                {
                  id: 'c_1',
                  title: 'Algorithms',
                  colorHex: '#2563EB',
                  glossaryHint: '',
                  createdAt: 1,
                  updatedAt: 1,
                },
              ],
              activeCourseId: 'c_1',
              lectures: [
                {
                  id: 'l_1',
                  courseId: 'c_1',
                  title: 'Lec 1',
                  startedAt: 1,
                  endedAt: 2,
                  durationMs: 1000,
                  audioPath: '',
                  status: 'COMPLETED',
                },
              ],
              activeLectureId: 'l_1',
              blocks: [],
              revision: 1,
            },
          });
        }, 0);
        return () => {};
      },
    };

    const customRuntime = createHostRuntime(customLink);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <HostRuntimeProvider runtime={customRuntime}>
          <WorkspaceShell />
        </HostRuntimeProvider>,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(10);
    });

    const searchInput = container.querySelector('#sidebar-search') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;

    // 1. User searches 'b' and receives results
    await act(async () => {
      setter?.call(searchInput, 'b');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      vi.advanceTimersByTime(200);
    });
    const hit = {
      blockId: 'blk_b',
      lectureId: 'l_1',
      courseId: 'c_1',
      lectureTitle: 'Lec 1',
      courseTitle: 'Algorithms',
      blockType: 'paragraph' as const,
      snippet: 'Binary search tree',
      audioStartMs: 1000,
      rank: -1,
    };
    await act(async () => {
      emitFrame?.({
        frame: 'state_patch',
        kind: 'delta',
        generation: 1,
        domain: 'notebook',
        patch: { searchQuery: 'b', searchHits: [hit] },
      });
    });
    const searchPortal = document.body.querySelector('[role="region"][aria-label="Search results"]');
    expect(searchPortal?.textContent).toContain('Binary search tree');

    // 2. User types 'b ' then immediately clears to '' inside 180ms debounce
    await act(async () => {
      setter?.call(searchInput, 'b ');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      vi.advanceTimersByTime(50);
      setter?.call(searchInput, '');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Stale search delta ({ searchQuery: 'b', searchHits: [hit] }) arrives
    await act(async () => {
      emitFrame?.({
        frame: 'state_patch',
        kind: 'delta',
        generation: 1,
        domain: 'notebook',
        patch: { searchQuery: 'b', searchHits: [hit] },
      });
      vi.advanceTimersByTime(250);
    });

    expect(searchInput.value).toBe('');
    expect(customRuntime.read().document.searchQuery).toBe('');
    expect(customRuntime.read().document.searchHits).toEqual([]);
    expect(container.textContent).toContain('Algorithms');
    customRuntime.dispose();
  });

  it('compact (<960px) sidebar auto-closes when selecting an empty course so Start Lecture is clickable in 2 taps, but stays open for a course with lectures', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        media: '(min-width: 960px)',
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    const sent: IntentRequest[] = [];
    let emitFrame: ((frame: HostToWebFrame) => void) | null = null;
    let docGen = 0;
    const cWithLec = {
      id: 'c_with_lec',
      title: 'Data Structures',
      colorHex: '#2563EB',
      glossaryHint: '',
      createdAt: 1,
      updatedAt: 1,
    };
    const cEmpty = {
      id: 'c_empty',
      title: 'Operating Systems',
      colorHex: '#0F766E',
      glossaryHint: '',
      createdAt: 2,
      updatedAt: 2,
    };
    const lec1 = {
      id: 'lec_1',
      courseId: 'c_with_lec',
      title: 'Lecture 1',
      startedAt: 1000,
      endedAt: 2000,
      durationMs: 60_000,
      audioPath: '',
      status: 'COMPLETED' as const,
    };
    const baseDoc = {
      ...INITIAL_DOCUMENT_PROJECTION,
      courses: [cWithLec, cEmpty],
      lectures: [lec1],
      blocks: [],
      revision: 1,
    };

    const customLink: HostLink = {
      send: (frame: IntentRequest) => sent.push(frame),
      subscribe: (listener: (frame: HostToWebFrame) => void) => {
        emitFrame = listener;
        queueMicrotask(() => {
          listener({
            frame: 'state_patch',
            kind: 'reset',
            generation: 1,
            domain: 'vault',
            patch: { ...INITIAL_VAULT_PROJECTION },
          });
          listener({
            frame: 'state_patch',
            kind: 'reset',
            generation: 1,
            domain: 'capture',
            patch: { ...INITIAL_CAPTURE_PROJECTION },
          });
          listener({
            frame: 'state_patch',
            kind: 'reset',
            generation: ++docGen,
            domain: 'notebook',
            revision: 1,
            patch: {
              ...baseDoc,
              activeCourseId: cEmpty.id,
              activeLectureId: null,
            },
          });
        });
        return () => {};
      },
    };

    const customRuntime = createHostRuntime(customLink);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <HostRuntimeProvider runtime={customRuntime}>
          <WorkspaceShell />
        </HostRuntimeProvider>,
      );
      await Promise.resolve();
    });

    // 1. Open drawer (via Studio controls -> All courses & settings) and select course WITH lectures -> drawer MUST stay open
    const controlsBtn = container.querySelector('button[aria-label="Studio controls"]') as HTMLButtonElement;
    expect(controlsBtn).not.toBeNull();
    await act(async () => {
      controlsBtn.click();
    });
    const showBtn = document.body.querySelector('button[aria-label="Show sidebar"]') as HTMLButtonElement;
    expect(showBtn).not.toBeNull();
    await act(async () => {
      showBtn.click();
    });
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();

    const courseWithLecBtn = Array.from(container.querySelectorAll('aside button')).find((b) =>
      b.textContent?.includes('Data Structures'),
    ) as HTMLButtonElement;
    await act(async () => {
      courseWithLecBtn.click();
      emitFrame?.({
        frame: 'state_patch',
        kind: 'reset',
        generation: ++docGen,
        domain: 'notebook',
        revision: 1,
        patch: {
          ...baseDoc,
          activeCourseId: cWithLec.id,
          activeLectureId: lec1.id,
        },
      });
    });
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();

    // 2. Select empty course (0 lectures) -> drawer MUST auto-close so Start Lecture is unobstructed
    const emptyCourseBtn = Array.from(container.querySelectorAll('aside button')).find((b) =>
      b.textContent?.includes('Operating Systems'),
    ) as HTMLButtonElement;
    await act(async () => {
      emptyCourseBtn.click();
      emitFrame?.({
        frame: 'state_patch',
        kind: 'reset',
        generation: ++docGen,
        domain: 'notebook',
        revision: 1,
        patch: {
          ...baseDoc,
          activeCourseId: cEmpty.id,
          activeLectureId: null,
        },
      });
    });
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();

    const startLectureBtn = Array.from(container.querySelectorAll('main button')).find((b) =>
      b.textContent?.includes('Start Lecture'),
    ) as HTMLButtonElement;
    expect(startLectureBtn).toBeDefined();
    await act(async () => {
      startLectureBtn.click();
    });
    expect(sent).toContainEqual(
      expect.objectContaining({
        frame: 'intent_req',
        domain: 'capture',
        op: 'capture.start',
        payload: expect.objectContaining({ courseId: cEmpty.id }),
      }),
    );

    customRuntime.dispose();
  });

  it('shows AudioPlayerBar and hides TranscriptStrip when PlaybackProgress arrives during active RECORDING', async () => {
    const { el, runtime: rt } = mountShell(true);
    await act(async () => {
      await Promise.resolve();
    });

    const hook = (
      window as unknown as {
        __keyleafMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__keyleafMock;

    const snap = rt.read().document;
    const lecId = snap.activeLectureId!;

    await act(async () => {
      hook.pushKotlinMessage({
        type: 'AudioStatus',
        requestId: null,
        payload: {
          lectureId: lecId,
          captureState: 'RECORDING',
          elapsedMs: 95_000,
          rmsDb: -20,
          pendingChunks: 0,
          isSilenced: false,
        },
      });
      hook.pushKotlinMessage({
        type: 'LiveTranscript',
        requestId: null,
        payload: {
          lectureId: lecId,
          text: 'Currently listening to live speech',
          timestampMs: 95_000,
        },
      });
      await Promise.resolve();
    });

    // Before PlaybackProgress: TranscriptStrip is visible, AudioPlayerBar is absent
    expect(el.querySelector('[data-testid="live-transcript-text"]')).not.toBeNull();
    expect(el.querySelector('button[aria-label="Pause audio"]')).toBeNull();

    // PlaybackProgress arrives during active RECORDING -> AudioPlayerBar shows, TranscriptStrip hides
    await act(async () => {
      hook.pushKotlinMessage({
        type: 'PlaybackProgress',
        requestId: null,
        payload: {
          lectureId: lecId,
          positionMs: 91_920,
          durationMs: 95_000,
          isPlaying: true,
          speed: 1.0,
        },
      });
      await Promise.resolve();
    });

    expect(el.querySelector('button[aria-label="Pause audio"]')).not.toBeNull();
    expect(el.querySelector('[role="slider"][aria-label="Audio position"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="live-transcript-text"]')).toBeNull();
  });

  it('closes AudioPlayerBar and reveals TranscriptStrip immediately when StartLecture is triggered while playing back an existing lecture', async () => {
    vi.useFakeTimers();
    const { el, runtime: rt } = mountShell(true);
    await act(async () => {
      await Promise.resolve();
    });

    const tsBtn = el.querySelector('button[aria-label="Play audio from 00:14"]') as HTMLButtonElement;
    expect(tsBtn).not.toBeNull();
    act(() => {
      tsBtn.click();
    });

    expect(rt.read().playback.lectureId).toBe('lec_avl');
    expect(el.querySelector('[aria-label="Audio player"]')).not.toBeNull();

    const startBtn = Array.from(el.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Start Lecture'),
    ) as HTMLButtonElement;
    expect(startBtn).toBeDefined();

    act(() => {
      startBtn.click();
    });
    act(() => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="new-lecture-mode-mic"]')!
        .click();
    });

    expect(rt.read().capture.captureState).toBe('RECORDING');
    expect(rt.read().playback.lectureId).toBeNull();
    expect(el.querySelector('[aria-label="Audio player"]')).toBeNull();
    expect(el.querySelector('[aria-label="Live audio text"]')).not.toBeNull();
  });

  it('timestamps quick marks only from the active capture and handles an empty selected course', async () => {
    vi.useFakeTimers();
    const { el, runtime: rt, link } = mountShell(true);
    await act(async () => {
      await Promise.resolve();
    });

    const startButton = Array.from(el.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Start Lecture'),
    ) as HTMLButtonElement;
    await act(async () => {
      startButton.click();
      await Promise.resolve();
    });
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="new-lecture-mode-mic"]')!
        .click();
      await Promise.resolve();
    });
    const recordingLectureId = rt.read().capture.lectureId!;
    (link as unknown as { emit: (frame: HostToWebFrame) => void }).emit({
      frame: 'telemetry',
      kind: 'capture',
      payload: {
        lectureId: 'previous-lecture',
        captureState: 'RECORDING',
        elapsedMs: 120_000,
        rmsDb: -20,
        pendingChunks: 0,
        isSilenced: false,
      },
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rt.read().document.blocks.some((block) =>
      block.lectureId === recordingLectureId && block.contentMd === 'Key Point · 00:00',
    )).toBe(true);

    let emptyCourseId = '';
    await act(async () => {
      const saved = await rt.submit('notebook.saveCourse', {
        title: 'Empty course',
        colorHex: '#2563EB',
      });
      if (!saved.ok) throw new Error('Expected the empty test course to save.');
      emptyCourseId = (saved.data as { courseId: string }).courseId;
      await rt.submit('notebook.selectCourse', { courseId: emptyCourseId });
    });
    expect(rt.read().document.activeLectureId).toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', code: 'Digit2', altKey: true, bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const recordingBlocks = () =>
      (link as unknown as { store: { getBlocks: (lectureId: string) => NoteBlock[] } }).store.getBlocks(recordingLectureId);
    expect(recordingBlocks().some((block) =>
      block.lectureId === recordingLectureId && block.contentMd.startsWith('Need Review ·'),
    )).toBe(true);
    expect(el.textContent).toContain('Marker added to the recording. Current notes stay open.');

    const markerCount = recordingBlocks().filter((block) =>
      block.lectureId === recordingLectureId && block.type === 'callout',
    ).length;
    await act(async () => {
      await rt.submit('capture.stop', { lectureId: recordingLectureId });
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', code: 'Digit3', altKey: true, bubbles: true }));
      await Promise.resolve();
    });
    expect(recordingBlocks().filter((block) =>
      block.lectureId === recordingLectureId && block.type === 'callout',
    )).toHaveLength(markerCount);
  });

  it('cross-lecture SearchHit click scrolls target offscreen block into view once async HydrateState renders it', async () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    const { el } = mountShell(true);
    await act(async () => {
      await Promise.resolve();
    });

    const hook = (
      window as unknown as {
        __keyleafMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__keyleafMock;

    const targetBlocks = Array.from({ length: 35 }, (_, idx) => ({
      id: `blk_target_${idx}`,
      lectureId: 'lec_target',
      sortKey: String(idx).padStart(4, '0'),
      type: 'paragraph' as const,
      contentMd: idx === 30 ? 'Target theorem about Dijkstra shortest path' : `Paragraph ${idx}`,
      codeLang: null,
      calloutKind: null,
      audioStartMs: idx * 1000,
      audioEndMs: (idx + 1) * 1000,
      status: 'stable' as const,
      supersededBy: null,
      revision: 1,
      updatedAt: 1000,
    }));

    // Hydrate initial lecture (lec_init) and emit SearchResults pointing to lec_target / blk_target_30
    await act(async () => {
      hook.pushKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_1',
              title: 'Algorithms',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_1',
          lectures: [
            {
              id: 'lec_init',
              courseId: 'c_1',
              title: 'Lecture 1',
              startedAt: 1,
              endedAt: 2,
              durationMs: 10000,
              audioPath: '',
              status: 'COMPLETED',
            },
            {
              id: 'lec_target',
              courseId: 'c_1',
              title: 'Lecture 2',
              startedAt: 3,
              endedAt: 4,
              durationMs: 40000,
              audioPath: '',
              status: 'COMPLETED',
            },
          ],
          activeLectureId: 'lec_init',
          blocks: [
            {
              id: 'blk_init_0',
              lectureId: 'lec_init',
              sortKey: '0000',
              type: 'paragraph',
              contentMd: 'Initial lecture note',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 1000,
              status: 'stable',
              supersededBy: null,
              revision: 1,
              updatedAt: 1000,
            },
          ],
          revision: 1,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId: null,
            captureState: 'IDLE',
            elapsedMs: 0,
            rmsDb: -60,
            pendingChunks: 0,
            isSilenced: false,
          },
          permissions: {
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: true,
          },
        },
      });
      await Promise.resolve();
    });

    const searchInput = el.querySelector('#sidebar-search') as HTMLInputElement;
    vi.useFakeTimers();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'Dijkstra');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    vi.useRealTimers();

    await act(async () => {
      hook.pushKotlinMessage({
        type: 'SearchResults',
        requestId: null,
        payload: {
          query: 'Dijkstra',
          hits: [
            {
              blockId: 'blk_target_30',
              lectureId: 'lec_target',
              courseId: 'c_1',
              lectureTitle: 'Lecture 2',
              courseTitle: 'Algorithms',
              blockType: 'paragraph',
              snippet: 'Target theorem about Dijkstra shortest path',
              audioStartMs: 30000,
              rank: -1,
            },
          ],
        },
      });
      await Promise.resolve();
    });

    scrollIntoViewMock.mockClear();

    const hitBtn = Array.from(
      document.body.querySelectorAll('[role="region"][aria-label="Search results"] button, aside button'),
    ).find((btn) =>
      btn.textContent?.includes('Dijkstra'),
    ) as HTMLButtonElement;
    expect(hitBtn).toBeDefined();

    await act(async () => {
      hitBtn.click();
      await Promise.resolve();
    });

    // Simulate async native HydrateState arriving for lec_target
    await act(async () => {
      hook.pushKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_1',
              title: 'Algorithms',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_1',
          lectures: [
            {
              id: 'lec_init',
              courseId: 'c_1',
              title: 'Lecture 1',
              startedAt: 1,
              endedAt: 2,
              durationMs: 10000,
              audioPath: '',
              status: 'COMPLETED',
            },
            {
              id: 'lec_target',
              courseId: 'c_1',
              title: 'Lecture 2',
              startedAt: 3,
              endedAt: 4,
              durationMs: 40000,
              audioPath: '',
              status: 'COMPLETED',
            },
          ],
          activeLectureId: 'lec_target',
          blocks: targetBlocks,
          revision: 2,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId: null,
            captureState: 'IDLE',
            elapsedMs: 0,
            rmsDb: -60,
            pendingChunks: 0,
            isSilenced: false,
          },
          permissions: {
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: true,
          },
        },
      });
      await Promise.resolve();
    });

    const scrolledToTarget = scrollIntoViewMock.mock.instances.some(
      (inst) => (inst as HTMLElement)?.getAttribute?.('data-block-id') === 'blk_target_30',
    );
    expect(scrolledToTarget).toBe(true);
  });

  it('SettingsDialog displays saved-key state, partial-secret clear flags, and corrupted vault recovery cleanly', () => {
    const onSave = vi.fn();
    const onTest = vi.fn();
    const onClose = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const redactedSettings = {
      baseUrl: 'https://notes.example.edu/v1',
      apiKey: '',
      liveModel: 'gemini-4-hydrogen-low',
      consolidatorModel: 'gemini-4-hydrogen-medium',
      cfAccessClientId: 'svc-id-1',
      cfAccessClientSecret: '',
      theme: 'light' as const,
      hasApiKey: true,
      hasCfAccess: true,
      vaultStatus: 'ok' as const,
    };

    const renderDialog = (settings: typeof redactedSettings | (Omit<typeof redactedSettings, 'vaultStatus'> & { vaultStatus: 'corrupted' })) => {
      act(() => {
        root!.render(
          <SettingsDialog
            open
            settings={settings}
            theme="light"
            permissions={{
              microphoneGranted: true,
              notificationsGranted: true,
              batteryUnrestricted: true,
            }}
            testConnectionResult={null}
            onClose={onClose}
            onSave={onSave}
            onTestConnection={onTest}
            onSetTheme={vi.fn()}
            onRequestPermission={vi.fn()}
          />,
        );
      });
    };

    // 1. Healthy redacted vault shows jargon-free saved state and preserves key when left blank
    renderDialog(redactedSettings);
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('Saved securely on this device');
    expect(dialog.textContent).toContain('Leave blank to keep saved key');
    const keyInput = dialog.querySelector('#settings-access-key') as HTMLInputElement;
    expect(keyInput.value).toBe('');

    const saveBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    );
    act(() => {
      saveBtn!.click();
    });
    expect(onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({
        baseUrl: 'https://notes.example.edu/v1',
        apiKey: '',
      }),
    );
    expect(onSave.mock.calls.at(-1)?.[0].clearApiKey).toBeUndefined();
    expect(onSave.mock.calls.at(-1)?.[0].clearCfAccessSecret).toBeUndefined();

    // 2. Clicking Clear on Access Key and Service Secret emits write-only clear flags on Save/Test
    const clearKeyBtn = dialog.querySelector(
      'button[aria-label="Clear saved access key"]',
    ) as HTMLButtonElement;
    expect(clearKeyBtn).not.toBeNull();
    act(() => {
      clearKeyBtn.click();
    });
    expect(dialog.textContent).toContain('Will be removed when you save');

    const privateBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Private Access'),
    );
    act(() => {
      privateBtn!.click();
    });
    const clearSecretBtn = dialog.querySelector(
      'button[aria-label="Clear saved service secret"]',
    ) as HTMLButtonElement;
    expect(clearSecretBtn).not.toBeNull();
    act(() => {
      clearSecretBtn.click();
    });

    const testBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Test Connection',
    );
    act(() => {
      testBtn!.click();
    });
    expect(onTest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        apiKey: '',
        cfAccessClientSecret: '',
        clearApiKey: true,
        clearCfAccessSecret: true,
      }),
    );

    // 3. Corrupted vault renders alert warning and Reset saved keys action
    onSave.mockClear();
    renderDialog({
      ...redactedSettings,
      hasApiKey: false,
      hasCfAccess: false,
      vaultStatus: 'corrupted',
    });
    const alertBanner = dialog.querySelector('[role="alert"]') as HTMLElement;
    expect(alertBanner).not.toBeNull();
    expect(alertBanner.textContent).toContain('Could not unlock saved keys');

    const resetBtn = Array.from(dialog.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Reset saved keys',
    );
    expect(resetBtn).toBeDefined();
    act(() => {
      resetBtn!.click();
    });
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://notes.example.edu/v1',
        apiKey: '',
        cfAccessClientSecret: '',
        clearApiKey: true,
        clearCfAccessSecret: true,
      }),
    );
  });

  it('useScrollAnchorSession debounces notebook.saveAnchor at 300ms, persists across reload, cancels on stop/delete/course/empty, and migrates legacy anchor key', () => {
    vi.useFakeTimers();
    sessionStorage.clear();

    // 1. Legacy key migration on first read
    sessionStorage.setItem(
      LEGACY_ANCHOR_STORAGE_KEY,
      JSON.stringify({ lectureId: 'l_legacy', blockId: 'b_legacy' }),
    );
    expect(readSavedAnchor()).toEqual({ lectureId: 'l_legacy', blockId: 'b_legacy' });
    expect(sessionStorage.getItem(ANCHOR_STORAGE_KEY)).toBe(
      JSON.stringify({ lectureId: 'l_legacy', blockId: 'b_legacy' }),
    );
    expect(sessionStorage.getItem(LEGACY_ANCHOR_STORAGE_KEY)).toBeNull();
    sessionStorage.clear();

    const makeAnchorBlock = (id: string, lectureId = 'l_1'): NoteBlock => ({
      id,
      lectureId,
      sortKey: 'a0',
      type: 'paragraph',
      contentMd: `Block ${id}`,
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 1000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    });

    const mountAnchorHarness = (opts: {
      link: HostLink;
      hydrated: boolean;
      generation: number;
      activeLectureId: string | null;
      blocks: NoteBlock[];
    }) => {
      const rt = createHostRuntime(opts.link);
      let latest!: ReturnType<typeof useScrollAnchorSession>;
      function Harness(props: {
        hydrated: boolean;
        generation: number;
        activeLectureId: string | null;
        blocks: NoteBlock[];
      }) {
        latest = useScrollAnchorSession({
          runtime: rt,
          hydrated: props.hydrated,
          generation: props.generation,
          activeLectureId: props.activeLectureId,
          blocks: props.blocks,
        });
        return null;
      }
      const el = document.createElement('div');
      document.body.appendChild(el);
      const r = createRoot(el);
      const renderHarness = (next: {
        hydrated: boolean;
        generation: number;
        activeLectureId: string | null;
        blocks: NoteBlock[];
      }) => {
        act(() => {
          r.render(<Harness {...next} />);
        });
      };
      renderHarness(opts);
      return {
        runtime: rt,
        getApi: () => latest,
        renderHarness,
        unmount: () => {
          act(() => r.unmount());
          el.remove();
          rt.dispose();
        },
      };
    };

    const makeRecordingLink = () => {
      const sent: IntentRequest[] = [];
      const link: HostLink = {
        send: (frame) => sent.push(frame),
        subscribe: () => () => {},
      };
      return { link, sent };
    };

    // 2. Debounces saveAnchor at 300ms, persists in sessionStorage, sends anchorBlockId on reload, and restores
    const rec1 = makeRecordingLink();
    const h1 = mountAnchorHarness({
      link: rec1.link,
      hydrated: true,
      generation: 1,
      activeLectureId: 'l_1',
      blocks: [makeAnchorBlock('b_1'), makeAnchorBlock('b_2')],
    });
    h1.runtime.start(h1.getApi().prepareStartAnchor());
    expect(rec1.sent[0]).toMatchObject({ op: 'notebook.ready', payload: { anchorBlockId: null } });

    h1.getApi().handleSaveAnchor('l_1', 'b_1');
    h1.getApi().handleSaveAnchor('l_1', 'b_2');
    expect(rec1.sent.filter((m) => m.op === 'notebook.saveAnchor')).toHaveLength(0);
    vi.advanceTimersByTime(300);
    expect(rec1.sent.filter((m) => m.op === 'notebook.saveAnchor')).toHaveLength(1);
    expect(rec1.sent.filter((m) => m.op === 'notebook.saveAnchor')[0]?.payload).toEqual({
      lectureId: 'l_1',
      blockId: 'b_2',
    });
    h1.unmount();

    // Simulate reload with fresh runtime -> sends anchorBlockId='b_2' and surfaces restoreAnchorBlockId
    const rec2 = makeRecordingLink();
    const h2 = mountAnchorHarness({
      link: rec2.link,
      hydrated: false,
      generation: 0,
      activeLectureId: null,
      blocks: [],
    });
    h2.runtime.start(h2.getApi().prepareStartAnchor());
    expect(rec2.sent[0]).toMatchObject({ op: 'notebook.ready', payload: { anchorBlockId: 'b_2' } });
    h2.renderHarness({
      hydrated: true,
      generation: 1,
      activeLectureId: 'l_1',
      blocks: [makeAnchorBlock('b_1'), makeAnchorBlock('b_2')],
    });
    expect(h2.getApi().restoreAnchorBlockId).toBe('b_2');
    act(() => {
      h2.getApi().handleAnchorRestored();
    });
    expect(h2.getApi().restoreAnchorBlockId).toBeNull();

    // 3. clearAnchorForLecture (stop/delete) cancels pending 300ms timer and clears saved anchor
    h2.getApi().handleSaveAnchor('l_1', 'b_1');
    vi.advanceTimersByTime(50);
    h2.getApi().clearAnchorForLecture('l_1');
    vi.advanceTimersByTime(350);
    expect(readSavedAnchor()).toBeNull();
    expect(rec2.sent.filter((m) => m.op === 'notebook.saveAnchor')).toHaveLength(0);

    // 4. clearAnchorsForCourse cancels pending timer and clears saved anchor
    writeSavedAnchor('l_1', 'b_2');
    h2.getApi().handleSaveAnchor('l_1', 'b_2');
    vi.advanceTimersByTime(50);
    h2.getApi().clearAnchorsForCourse('c_1', 'c_1', [
      {
        id: 'l_1',
        courseId: 'c_1',
        title: 'Lec 1',
        startedAt: 1,
        endedAt: 2,
        durationMs: 1000,
        audioPath: '',
        status: 'COMPLETED',
      },
    ]);
    vi.advanceTimersByTime(350);
    expect(readSavedAnchor()).toBeNull();
    expect(rec2.sent.filter((m) => m.op === 'notebook.saveAnchor')).toHaveLength(0);
    h2.unmount();

    // 5. Hydrating with activeLectureId === null clears pendingRestoreAnchor & savedAnchor so later hydration does not restore it
    writeSavedAnchor('l_1', 'b_2');
    const rec3 = makeRecordingLink();
    const h3 = mountAnchorHarness({
      link: rec3.link,
      hydrated: false,
      generation: 0,
      activeLectureId: null,
      blocks: [],
    });
    h3.runtime.start(h3.getApi().prepareStartAnchor());
    expect(rec3.sent[0]).toMatchObject({ op: 'notebook.ready', payload: { anchorBlockId: 'b_2' } });
    h3.renderHarness({
      hydrated: true,
      generation: 1,
      activeLectureId: null,
      blocks: [],
    });
    expect(readSavedAnchor()).toBeNull();
    h3.renderHarness({
      hydrated: true,
      generation: 2,
      activeLectureId: 'l_1',
      blocks: [makeAnchorBlock('b_2')],
    });
    expect(h3.getApi().restoreAnchorBlockId).toBeNull();
    h3.unmount();
  });

  it('enforces roving focus on SegmentedControl, valid ARIA links, skip link, clean privacy previews, and clickable CustomSwitch rows', () => {
    const { el } = mountShell(true);

    // 1. Skip link targets #main-content
    const skipLink = el.querySelector<HTMLAnchorElement>('a.kl-skip-link');
    expect(skipLink?.getAttribute('href')).toBe('#main-content');
    expect(el.querySelector('#main-content')).not.toBeNull();

    // 2. SegmentedControl roving tabIndex + ArrowRight transfers DOM focus
    const radios = Array.from(
      el.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Studio view"] [role="radio"]'),
    );
    expect(radios.length).toBe(3);
    expect(radios[0]?.tabIndex).toBe(0);
    expect(radios[1]?.tabIndex).toBe(-1);
    expect(radios[2]?.tabIndex).toBe(-1);
    act(() => {
      radios[0]!.focus();
      radios[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[1]);
    expect(radios[1]?.getAttribute('aria-checked')).toBe('true');
    expect(radios[1]?.tabIndex).toBe(0);
    expect(radios[0]?.tabIndex).toBe(-1);

    // 3. Zero dangling aria-labelledby or aria-controls references
    for (const attr of ['aria-labelledby', 'aria-controls'] as const) {
      for (const node of Array.from(el.querySelectorAll(`[${attr}]`))) {
        const ids = (node.getAttribute(attr) ?? '').trim().split(/\s+/).filter(Boolean);
        for (const id of ids) {
          expect(document.getElementById(id), `Dangling ${attr}="${id}"`).not.toBeNull();
        }
      }
    }

    // 4. NotePrivacyControls conditional aria-controls, gutter alignment, Escape focus restore & LaTeX-free previews
    const privacyBtn = el.querySelector<HTMLButtonElement>('[data-private-note-controls] button[aria-expanded]');
    expect(privacyBtn).not.toBeNull();
    expect(privacyBtn?.getAttribute('aria-controls')).toBeNull();
    act(() => privacyBtn!.click());
    const panelId = privacyBtn?.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const privacyPanel = document.getElementById(panelId!);
    expect(privacyPanel).not.toBeNull();
    expect(privacyPanel?.textContent ?? '').not.toContain('\\{');

    // Escape inside Private Notes restores focus to toggle button; ignores Escape when a dialog is open
    const makePrivateBtn = privacyPanel?.querySelector<HTMLButtonElement>('button');
    expect(makePrivateBtn).not.toBeNull();
    act(() => makePrivateBtn!.focus());
    const fakeDialog = document.createElement('div');
    fakeDialog.setAttribute('role', 'dialog');
    document.body.appendChild(fakeDialog);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(privacyBtn?.getAttribute('aria-expanded')).toBe('true');
    fakeDialog.remove();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(privacyBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(privacyBtn);

    // 5. Settings CustomSwitch description linked via aria-describedby & native label toggles switch
    const settingsBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Settings"]');
    expect(settingsBtn).not.toBeNull();
    act(() => settingsBtn!.click());
    const noiseSwitch = document.getElementById('settings-noise-suppression') as HTMLButtonElement | null;
    expect(noiseSwitch).not.toBeNull();
    const descId = noiseSwitch?.getAttribute('aria-describedby');
    expect(descId).toBeTruthy();
    const descEl = document.getElementById(descId!);
    expect(descEl?.textContent).toContain('Filter classroom ambient noise');
    const beforeChecked = noiseSwitch?.getAttribute('aria-checked');
    act(() => descEl!.click());
    expect(noiseSwitch?.getAttribute('aria-checked')).not.toBe(beforeChecked);

    // 6. DesktopStudioRail resize handle: pointer focus, lostpointercapture/blur cleanup, Home/End, storage persistence
    localStorage.removeItem('keyleaf_studio_rail_width_v1');
    const rail = el.querySelector<HTMLElement>('aside[aria-label="Lecture overview"]');
    const resizer = el.querySelector<HTMLElement>('[data-testid="studio-rail-resizer"]');
    expect(rail).not.toBeNull();
    expect(resizer?.getAttribute('role')).toBe('separator');
    expect(resizer?.getAttribute('aria-orientation')).toBe('vertical');
    const initialWidth = Number(resizer?.getAttribute('aria-valuenow'));
    expect(initialWidth).toBeGreaterThanOrEqual(300);

    // Pointer down focuses separator and sets html data-rail-resizing; blur clears it cleanly
    act(() => {
      resizer!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: 900, bubbles: true }));
    });
    expect(document.activeElement).toBe(resizer);
    expect(document.documentElement.dataset.railResizing).toBe('true');
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(document.documentElement.dataset.railResizing).toBeUndefined();

    // LostPointerCapture also terminates active drag cleanly
    act(() => {
      resizer!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 2, clientX: 900, bubbles: true }));
      resizer!.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 2, bubbles: true }));
    });
    expect(document.documentElement.dataset.railResizing).toBeUndefined();

    // Keyboard ArrowLeft, End, and Home (reduced-motion ensures deterministic immediate jump)
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      act(() => {
        resizer!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }));
      });
      const widened = Number(resizer?.getAttribute('aria-valuenow'));
      expect(widened).toBeGreaterThan(initialWidth);
      expect(rail?.style.width).toBe(`${widened}px`);
      expect(localStorage.getItem('keyleaf_studio_rail_width_v1')).toBe(String(widened));

      const maxWidth = Number(resizer?.getAttribute('aria-valuemax'));
      act(() => {
        resizer!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      });
      expect(Number(resizer?.getAttribute('aria-valuenow'))).toBe(maxWidth);
      expect(localStorage.getItem('keyleaf_studio_rail_width_v1')).toBe(String(maxWidth));

      act(() => {
        resizer!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      });
      expect(Number(resizer?.getAttribute('aria-valuenow'))).toBe(initialWidth);
      expect(localStorage.getItem('keyleaf_studio_rail_width_v1')).toBeNull();
    } finally {
      matchMediaSpy.mockRestore();
      localStorage.removeItem('keyleaf_studio_rail_width_v1');
    }

    // ArrowRight cancels an in-flight End rAF animation so keyboard width & localStorage win
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafQueue.delete(id);
    });
    const noReduceSpy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      act(() => {
        resizer!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      });
      expect(rafQueue.size).toBeGreaterThan(0);
      act(() => {
        resizer!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      });
      expect(cancelRafSpy).toHaveBeenCalled();
      expect(rafQueue.size).toBe(0);
      const narrowed = Number(resizer?.getAttribute('aria-valuenow'));
      expect(narrowed).toBe(initialWidth - 20);
      expect(localStorage.getItem('keyleaf_studio_rail_width_v1')).toBe(String(narrowed));
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
      noReduceSpy.mockRestore();
      localStorage.removeItem('keyleaf_studio_rail_width_v1');
    }
  });

  it('cleans up DesktopStudioRail drag state if rail hides mid-drag, handles TaskOverview collapsible edge cases, and wires CourseDialog ColorPicker keyboard focus', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const localRoot = createRoot(host);
    const onColorChange = vi.fn();
    const onSelectChange = vi.fn();
    const taskBlock: NoteBlock = {
      id: 'blk_task_1',
      lectureId: 'lec-1',
      sortKey: 'a0',
      type: 'bullet',
      contentMd: '- [ ] Review AVL rotations',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 1000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    };

    const renderTaskSuite = (props: {
      lectureId: string;
      blocks: NoteBlock[];
      railVisible: boolean;
      courseDialogOpen: boolean;
    }) => {
      act(() => {
        localRoot.render(
          <div>
            <DesktopStudioRail
              theme="light"
              activeLecture={
                props.railVisible
                  ? {
                      id: 'l1',
                      courseId: 'c1',
                      title: 'L1',
                      startedAt: 1,
                      endedAt: null,
                      durationMs: 0,
                      audioPath: '',
                      status: 'COMPLETED',
                    }
                  : null
              }
              blocks={[]}
              audioStatus={{
                lectureId: 'l1',
                captureState: 'IDLE',
                elapsedMs: 0,
                rmsDb: -60,
                pendingChunks: 0,
                isSilenced: false,
              }}
              playback={{ lectureId: null, isPlaying: false, positionMs: 0, durationMs: 0, speed: 1 }}
              liveTranscript=""
              highlightedBlockId={null}
              onStartLecture={vi.fn()}
              onPauseLecture={vi.fn()}
              onResumeLecture={vi.fn()}
              onRequestStopLecture={vi.fn()}
              onSelectHeading={vi.fn()}
            />
            <button type="button" data-testid="outside-focus-target">
              Outside
            </button>
            <TaskOverview
              variant="collapsible"
              blocks={props.blocks}
              allNoteSearch={{ status: 'idle' }}
              activeLectureId={props.lectureId}
              hasOtherLectures
              onLoadAllNotes={vi.fn()}
              onCancelAllNotes={vi.fn()}
              onToggle={() => {
                renderTaskSuite({
                  ...props,
                  blocks: [{ ...taskBlock, contentMd: '- [x] Review AVL rotations' }],
                });
              }}
              onToggleRemote={vi.fn()}
            />
            <ColorPicker value="#2563eb" onChange={onColorChange} />
            <CustomSelect
              id="helper-select"
              label="Mode"
              helperText="Applies to live notes"
              value="a"
              options={[{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }]}
              onChange={onSelectChange}
            />
            <MobileFloatingDock
              activeCourse={{ id: 'c1', title: 'CS', colorHex: '#2563eb', glossaryHint: '', createdAt: 1, updatedAt: 1 }}
              activeLecture={{ id: 'l1', courseId: 'c1', title: 'L1', startedAt: 1, endedAt: null, durationMs: 0, audioPath: '', status: 'RECORDING' }}
              audioStatus={{ lectureId: 'l1', captureState: 'RECORDING', elapsedMs: 1000, rmsDb: -30, pendingChunks: 0, isSilenced: false }}
              exportResult={null}
              supportsLectureQa
              transcriptSlot={<TranscriptStrip visible variant="pill" text="Live test phrase" />}
              onOpenOutline={vi.fn()}
              onOpenAsk={vi.fn()}
              onStartLecture={vi.fn()}
              onPauseLecture={vi.fn()}
              onResumeLecture={vi.fn()}
              onRequestStopLecture={vi.fn()}
              onExport={vi.fn()}
            />
            <CourseDialog
              open={props.courseDialogOpen}
              editingCourse={null}
              onClose={vi.fn()}
              onSave={vi.fn()}
            />
          </div>,
        );
      });
    };

    renderTaskSuite({ lectureId: 'lec-1', blocks: [taskBlock], railVisible: true, courseDialogOpen: false });

    // DesktopStudioRail hides mid-drag -> clears data-rail-resizing cleanly
    const standaloneResizer = host.querySelector<HTMLElement>('[data-testid="studio-rail-resizer"]')!;
    act(() => {
      standaloneResizer.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 7, clientX: 800, bubbles: true }));
    });
    expect(document.documentElement.dataset.railResizing).toBe('true');
    renderTaskSuite({ lectureId: 'lec-1', blocks: [taskBlock], railVisible: false, courseDialogOpen: false });
    expect(document.documentElement.dataset.railResizing).toBeUndefined();

    // TaskOverview collapsible: ignores Escape when a dialog is open, closes on outside focusin
    const taskToggle = host.querySelector<HTMLButtonElement>('section[aria-label="Open tasks"] button[aria-expanded]')!;
    expect(taskToggle.getAttribute('aria-expanded')).toBe('false');
    act(() => taskToggle.click());
    expect(taskToggle.getAttribute('aria-expanded')).toBe('true');
    const taskPanelId = taskToggle.getAttribute('aria-controls')!;
    const completeBtn = document.getElementById(taskPanelId)!.querySelector<HTMLButtonElement>('button[aria-label="Complete task"]')!;
    act(() => completeBtn.focus());

    const blockingDialog = document.createElement('div');
    blockingDialog.setAttribute('role', 'dialog');
    document.body.appendChild(blockingDialog);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(taskToggle.getAttribute('aria-expanded')).toBe('true');
    blockingDialog.remove();

    // Completing the last open task retains focus inside TaskOverview so Escape restores focus to toggle button
    act(() => completeBtn.click());
    const taskSection = host.querySelector<HTMLElement>('section[aria-label="Open tasks"]')!;
    expect(taskSection.contains(document.activeElement)).toBe(true);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(taskToggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(taskToggle);

    // Outside focusin closes TaskOverview collapsible overlay
    act(() => taskToggle.click());
    expect(taskToggle.getAttribute('aria-expanded')).toBe('true');
    const outsideBtn = host.querySelector<HTMLButtonElement>('[data-testid="outside-focus-target"]')!;
    act(() => {
      outsideBtn.focus();
      outsideBtn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(taskToggle.getAttribute('aria-expanded')).toBe('false');

    // Switching activeLectureId resets expanded state to false
    act(() => taskToggle.click());
    expect(taskToggle.getAttribute('aria-expanded')).toBe('true');
    renderTaskSuite({ lectureId: 'lec-2', blocks: [taskBlock], railVisible: false, courseDialogOpen: false });
    expect(taskToggle.getAttribute('aria-expanded')).toBe('false');

    // Empty/hidden TaskOverview resets expanded and releases global Escape handler
    const emptyHost = document.createElement('div');
    document.body.appendChild(emptyHost);
    const emptyRoot = createRoot(emptyHost);
    const renderHiddenReset = (opts: { lectureId: string | null; blocks: NoteBlock[]; hasOther: boolean }) => {
      act(() => {
        emptyRoot.render(
          <ToastProvider>
            <TaskOverview
              variant="collapsible"
              blocks={opts.blocks}
              allNoteSearch={{ status: 'idle' }}
              activeLectureId={opts.lectureId}
              hasOtherLectures={opts.hasOther}
              onLoadAllNotes={vi.fn()}
              onCancelAllNotes={vi.fn()}
              onToggle={vi.fn()}
              onToggleRemote={vi.fn()}
            />
            <NotePrivacyControls lectureId={opts.lectureId} blocks={opts.blocks}>
              <div>Canvas</div>
            </NotePrivacyControls>
          </ToastProvider>,
        );
      });
    };
    renderHiddenReset({ lectureId: 'lec-a', blocks: [taskBlock], hasOther: false });
    const resetTaskBtn = emptyHost.querySelector<HTMLButtonElement>('section[aria-label="Open tasks"] button[aria-expanded]')!;
    const resetPrivacyBtn = emptyHost.querySelector<HTMLButtonElement>('[data-private-note-controls] button[aria-expanded]')!;
    act(() => {
      resetTaskBtn.click();
      resetPrivacyBtn.click();
    });
    expect(resetTaskBtn.getAttribute('aria-expanded')).toBe('true');
    expect(resetPrivacyBtn.getAttribute('aria-expanded')).toBe('true');

    // Switching lecture resets NotePrivacyControls expanded state
    renderHiddenReset({ lectureId: 'lec-b', blocks: [taskBlock], hasOther: false });
    expect(emptyHost.querySelector<HTMLButtonElement>('[data-private-note-controls] button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');

    // Re-open both then clear blocks -> both unmount and Escape is NOT intercepted
    act(() => {
      emptyHost.querySelector<HTMLButtonElement>('section[aria-label="Open tasks"] button[aria-expanded]')!.click();
      emptyHost.querySelector<HTMLButtonElement>('[data-private-note-controls] button[aria-expanded]')!.click();
    });
    renderHiddenReset({ lectureId: 'lec-b', blocks: [], hasOther: false });
    const escWhileHidden = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(escWhileHidden);
    });
    expect(escWhileHidden.defaultPrevented).toBe(false);
    // Re-mounting blocks starts cleanly collapsed
    renderHiddenReset({ lectureId: 'lec-b', blocks: [taskBlock], hasOther: false });
    expect(emptyHost.querySelector<HTMLButtonElement>('section[aria-label="Open tasks"] button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
    expect(emptyHost.querySelector<HTMLButtonElement>('[data-private-note-controls] button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
    act(() => emptyRoot.unmount());
    emptyHost.remove();

    // WelcomeSignInView keyboard roving tabs + validation aria-invalid/aria-describedby/focus-first-error
    const authHost = document.createElement('div');
    document.body.appendChild(authHost);
    const authRoot = createRoot(authHost);
    act(() => {
      authRoot.render(
        <ToastProvider>
          <WelcomeSignInView
            isCompact={false}
            theme="light"
            currentProfile={{ name: 'Guest', email: '', initials: 'G', plan: 'Academic', provider: 'guest', signedInAt: 0 }}
            onCompleteAuth={vi.fn()}
            onContinueGuest={vi.fn()}
            onToggleTheme={vi.fn()}
          />
        </ToastProvider>,
      );
    });
    const authTabs = Array.from(authHost.querySelectorAll<HTMLButtonElement>('[role="tablist"][aria-label="Authentication mode"] [role="tab"]'));
    expect(authTabs).toHaveLength(2);
    expect(authTabs[0]?.tabIndex).toBe(0);
    expect(authTabs[1]?.tabIndex).toBe(-1);
    act(() => {
      authTabs[0]!.focus();
      authTabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement).toBe(authTabs[1]);
    expect(authTabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(authTabs[1]?.tabIndex).toBe(0);
    expect(authTabs[0]?.tabIndex).toBe(-1);
    act(() => {
      authTabs[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(authTabs[0]);
    expect(authTabs[0]?.getAttribute('aria-selected')).toBe('true');
    const authForm = authHost.querySelector<HTMLFormElement>('form')!;
    act(() => {
      authForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const emailInput = authHost.querySelector<HTMLInputElement>('#welcome-email-input')!;
    expect(emailInput.getAttribute('aria-invalid')).toBe('true');
    const errId = emailInput.getAttribute('aria-describedby');
    expect(errId).toBeTruthy();
    expect(document.getElementById(errId!)?.getAttribute('role')).toBe('alert');
    expect(document.activeElement).toBe(emailInput);
    act(() => authRoot.unmount());
    authHost.remove();

    // ColorPicker: Hue and SV sliders are siblings (never nested) and SV responds to 2D arrow keys
    const hueSlider = host.querySelector<HTMLElement>('[role="slider"][aria-label="Hue"]');
    const svSlider = host.querySelector<HTMLElement>('[data-testid="color-picker-sv-disc"]');
    expect(hueSlider).not.toBeNull();
    expect(svSlider).not.toBeNull();
    expect(hueSlider!.contains(svSlider!)).toBe(false);
    expect(svSlider!.contains(hueSlider!)).toBe(false);
    act(() => {
      svSlider!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      svSlider!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(onColorChange).toHaveBeenCalled();

    // CustomSelect: helperText linked via aria-describedby & conditional aria-controls
    const combo = host.querySelector<HTMLButtonElement>('#helper-select');
    expect(combo?.getAttribute('aria-controls')).toBeNull();
    const helperId = combo?.getAttribute('aria-describedby');
    expect(helperId).toBe('helper-select-helper');
    expect(document.getElementById(helperId!)?.textContent).toBe('Applies to live notes');

    // MobileFloatingDock pill transcript rendered cleanly above nav
    expect(host.querySelector('[data-testid="live-transcript-text"]')?.textContent).toBe('Live test phrase');
    expect(host.querySelectorAll('.kl-floating-dock [data-testid="live-transcript-text"]')).toHaveLength(0);

    // CourseDialog Custom course color popover links aria-controls, focuses Hue slider, and supports Tab trapping
    renderTaskSuite({ lectureId: 'lec-2', blocks: [taskBlock], railVisible: false, courseDialogOpen: true });
    const customColorBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Custom course color"]')!;
    expect(customColorBtn.getAttribute('aria-controls')).toBeNull();
    act(() => customColorBtn.click());
    const colorPopoverId = customColorBtn.getAttribute('aria-controls');
    expect(colorPopoverId).toBeTruthy();
    const colorPopover = document.getElementById(colorPopoverId!)!;
    expect(colorPopover).not.toBeNull();
    expect(document.activeElement).toBe(colorPopover.querySelector('[role="slider"][aria-label="Hue"]'));

    act(() => localRoot.unmount());
    host.remove();
  });

  it('preserves compact (<960px) QuickMarkBar during recording and Export & share access', async () => {
    const prevMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      const { el, runtime: rt } = mountShell(true);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Open the Studio controls sheet on mobile and verify Export & share opens ExportShareModal
      const controlsBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Studio controls"]');
      expect(controlsBtn).not.toBeNull();
      act(() => controlsBtn!.click());
      const exportFromSheet = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((b) => b.textContent?.includes('Export & share'));
      expect(exportFromSheet).toBeDefined();
      act(() => exportFromSheet!.click());
      expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')?.textContent).toContain('Export');
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });

      // Start a live recording on compact viewport and verify QuickMarkBar is rendered above RecorderPill
      const courseId = rt.read().document.courses[0]!.id;
      await act(async () => {
        await rt.submit('capture.start', { courseId });
      });

      const quickMarkSlot = el.querySelector('[data-testid="mobile-quick-mark-controls"]');
      expect(quickMarkSlot).not.toBeNull();
      const primaryMarkBtn = quickMarkSlot?.querySelector<HTMLButtonElement>(
        '[data-testid="quick-mark-primary"]',
      );
      expect(primaryMarkBtn).not.toBeNull();

      // 1-tap instant zero-classification mark adds a callout block immediately
      const blocksBefore = rt.read().document.blocks.length;
      await act(async () => {
        primaryMarkBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(rt.read().document.blocks.length).toBeGreaterThan(blocksBefore);

      // Optional chevron opens typed-tag popover
      const tagMenuBtn = quickMarkSlot?.querySelector<HTMLButtonElement>(
        '[data-testid="quick-mark-tag-menu"]',
      );
      expect(tagMenuBtn).not.toBeNull();
      act(() => tagMenuBtn!.click());
      const needReviewBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((b) => b.textContent?.includes('Need Review'));
      expect(needReviewBtn).toBeDefined();
      const blocksBeforeTag = rt.read().document.blocks.length;
      await act(async () => {
        needReviewBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(rt.read().document.blocks.length).toBeGreaterThan(blocksBeforeTag);
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: prevMatchMedia });
    }
  });
});
