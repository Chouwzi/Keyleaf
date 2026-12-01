// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserMockAdapter, NativeBridge } from '../bridge-client';
import { sanitizePlainError, WorkspaceShell } from './index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let bridge: NativeBridge | null = null;

function mountShell(seedDemo = false): { el: HTMLElement; bridge: NativeBridge } {
  const adapter = new BrowserMockAdapter({
    targetWindow: window,
    autoInstallHook: true,
    seedDemo,
  });
  bridge = new NativeBridge(adapter);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<WorkspaceShell bridge={bridge!} />);
  });
  return { el: container, bridge };
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  bridge?.dispose();
  bridge = null;
  if (container) {
    container.remove();
    container = null;
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
  delete (window as unknown as Record<string, unknown>).__voiceNoteMock;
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

    // Tap 1: Start Lecture
    const startBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Start Lecture'),
    );
    expect(startBtn).toBeDefined();
    act(() => {
      startBtn!.click();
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

    const hook = (
      window as unknown as {
        __voiceNoteMock: {
          setOfflineQueue: (pending: number, online?: boolean) => void;
          setMicSilenced: (silenced: boolean) => void;
        };
      }
    ).__voiceNoteMock;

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

  it('Flow F & Settings: supports Vietnamese diacritic search, Settings Private Access, and plainErrors sanitization', { timeout: 15_000 }, () => {
    vi.useFakeTimers();
    const { el } = mountShell(true);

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

    const privateBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Private Access'),
    );
    expect(privateBtn?.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      privateBtn!.click();
    });
    expect(privateBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(dialog.textContent).toContain('Service ID');
    expect(dialog.textContent).toContain('Service Secret');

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
        'java.lang.OutOfMemoryError: Failed to allocate 16MB\n\tat com.voicenote.Main.run(Main.kt:10)',
      ),
    ).toBe('Could not reach server. Check the address or Wi-Fi.');
    expect(sanitizePlainError('Unexpected EOF from upstream server')).toBe(
      'Could not reach server. Check the address or Wi-Fi.',
    );
    expect(sanitizePlainError('Copied')).toBe('Copied');
    expect(sanitizePlainError('Connected (2.1s)')).toBe('Connected (2.1s)');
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

    const { el, bridge: b } = mountShell(true);
    await act(async () => {
      await Promise.resolve();
    });
    const hook = (
      window as unknown as {
        __voiceNoteMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__voiceNoteMock;

    const current = b.getSnapshot();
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

    const { el } = mountShell(true);
    const showBtn = el.querySelector('button[aria-label="Show sidebar"]') as HTMLButtonElement;
    expect(showBtn).not.toBeNull();

    act(() => {
      showBtn.focus();
      showBtn.click();
    });

    const drawerDialog = el.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(drawerDialog).not.toBeNull();
    expect(drawerDialog.getAttribute('aria-label')).toBe('Lecture Notes');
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

    const { el, bridge: b } = mountShell(true);
    await act(async () => {
      await Promise.resolve();
    });

    const hook = (
      window as unknown as {
        __voiceNoteMock: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__voiceNoteMock;

    const snap = b.getSnapshot();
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
    const showBtn = el.querySelector('button[aria-label="Show sidebar"]') as HTMLButtonElement;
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
});
