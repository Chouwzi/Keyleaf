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

  it('Flow F & Settings: supports Vietnamese diacritic search, Settings Private Access, and plainErrors sanitization', () => {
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
  });
});
