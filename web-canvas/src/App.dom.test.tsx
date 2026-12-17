// @vitest-environment happy-dom
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { LANGUAGE_STORAGE_KEY } from './i18n';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

describe('App under React.StrictMode', () => {
  beforeEach(() => {
    // Pin the interface language to English so the suite stays deterministic across storage state.
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, 'en');
    window.history.replaceState({}, '', '/?demo=1');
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

  afterEach(() => {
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
    window.history.replaceState({}, '', '/');
    window.localStorage.removeItem(LANGUAGE_STORAGE_KEY);
    delete (window as unknown as Record<string, unknown>).__keyleafMock;
    vi.restoreAllMocks();
  });

  it('keeps HostRuntime and InMemoryHostLink active after StrictMode double-mount so Start Lecture and pushKotlinMessage work', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <StrictMode>
          <App />
        </StrictMode>,
      );
      await Promise.resolve();
    });

    // Demo dataset should be hydrated
    expect(container.textContent).toContain('Balanced Search Trees & Shortest Paths');

    // Start Lecture button opens setup dialog and starts cleanly under StrictMode
    const startBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Start Lecture'),
    );
    expect(startBtn).toBeDefined();
    await act(async () => {
      startBtn!.click();
      await Promise.resolve();
    });
    const micChoice = document.body.querySelector<HTMLButtonElement>('[data-testid="new-lecture-mode-mic"]');
    expect(micChoice).not.toBeNull();
    await act(async () => {
      micChoice!.click();
      await Promise.resolve();
    });

    expect(
      Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.includes('Pause')),
    ).toBe(true);

    // window.__keyleafMock.pushKotlinMessage MUST also hydrate live state
    const hook = (
      window as unknown as {
        __keyleafMock?: { pushKotlinMessage: (m: unknown) => boolean };
      }
    ).__keyleafMock;
    expect(hook).toBeDefined();

    await act(async () => {
      const ok = hook!.pushKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_strict',
              title: 'StrictMode Course',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_strict',
          lectures: [
            {
              id: 'lec_strict',
              courseId: 'c_strict',
              title: 'StrictMode Lecture',
              startedAt: 1,
              endedAt: null,
              durationMs: 1000,
              audioPath: '',
              status: 'COMPLETED',
            },
          ],
          activeLectureId: 'lec_strict',
          blocks: [
            {
              id: 'blk_strict_1',
              lectureId: 'lec_strict',
              sortKey: 'a0',
              type: 'paragraph',
              contentMd: 'Hydrated cleanly inside StrictMode',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 1000,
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
      expect(ok).toBe(true);
      await Promise.resolve();
    });

    expect(container.querySelector('.vn-canvas-scroll')).not.toBeNull();
    expect(container.textContent).toContain('Hydrated cleanly inside StrictMode');
  });
});
