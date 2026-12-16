// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserLiveHostLink,
  createHostRuntime,
  HostRuntimeProvider,
  InMemoryNotebookPersistence,
  NotebookStore,
  type HostRuntime,
} from '../bridge-client';
import type { BrowserAudioSessionFactory } from '../bridge-client/live-browser/pcAudioEngine';
import { FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE } from '../shared/browserCaptureSupport';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeRuntime: HostRuntime | null = null;

function mockViewportWidth(widthPx: number): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      const m = query.match(/min-width:\s*(\d+)px/);
      const threshold = m ? Number(m[1]) : 0;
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

function mountShell(
  audioSessionFactory: BrowserAudioSessionFactory,
  options: {
    search?: string;
    supportsMeetingAudio?: boolean;
    extraCourses?: string[];
  } = {},
): {
  el: HTMLElement;
  runtime: HostRuntime;
} {
  mockViewportWidth(1440);
  const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
  store.saveCourse({ title: 'Tư tưởng HCM', colorHex: '#2563EB', glossaryHint: '' });
  for (const title of options.extraCourses ?? []) {
    store.saveCourse({ title, colorHex: '#0D9488', glossaryHint: '' });
  }

  const link = new BrowserLiveHostLink({
    store,
    targetWindow: {
      location: { search: options.search ?? '?live=1&meet=1' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as Window,
    audioSessionFactory,
    aiClient: {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(),
      consolidateDrafts: vi.fn(),
    },
    enableWebSpeechPreview: false,
    supportsMeetingAudio: options.supportsMeetingAudio ?? true,
  });

  const runtime = createHostRuntime(link);
  activeRuntime = runtime;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <HostRuntimeProvider runtime={runtime}>
        <WorkspaceShell />
      </HostRuntimeProvider>,
    );
  });
  return { el: container, runtime };
}

const FIREFOX_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0';
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

function stubNavigatorUserAgent(userAgent: string): () => void {
  const original = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: userAgent,
  });
  return () => {
    if (original) {
      Object.defineProperty(navigator, 'userAgent', original);
    } else {
      delete (navigator as unknown as { userAgent?: string }).userAgent;
    }
  };
}

afterEach(() => {
  if (root) {
    act(() => {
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

describe('Meeting capture screen-selection flow in WorkspaceShell', () => {
  it('shows clear awaiting-screen-selection notices and does NOT appear to record before screen selection completes', async () => {
    let resolveStart!: () => void;
    const { el, runtime } = mountShell(() => ({
      start: () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
      pause: vi.fn(),
      resume: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(null),
    }));

    const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
    expect(rail).not.toBeNull();

    const startBtn = Array.from(rail.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Start Lecture'),
    )!;
    expect(startBtn).toBeDefined();

    await act(async () => {
      startBtn.click();
      await Promise.resolve();
    });

    // Must NOT look like it is recording before screen is selected
    expect(runtime.read().capture.captureState).toBe('IDLE');
    expect(el.textContent).not.toContain('Listening to meeting');
    expect(el.textContent).not.toContain('Listening for speech...');
    expect(el.textContent).not.toContain('Capturing audio');
    expect(el.textContent).not.toContain('Listening quietly...');
    expect(el.textContent).not.toContain('Recording started');
    expect(el.textContent).not.toContain('Allow microphone to start recording');
    expect(
      Array.from(rail.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'Pause'),
    ).toBe(false);
    expect(
      Array.from(rail.querySelectorAll('button')).some((b) => b.textContent?.trim() === 'End'),
    ).toBe(false);

    // Must clearly notify the user to choose a screen/tab with audio
    expect(el.textContent).toContain('Not recording yet - choose a screen or tab to start');
    expect(rail.textContent).toContain('Waiting for screen selection');
    expect(rail.textContent).toContain('Not recording yet');
    expect(rail.textContent).toContain('Choose screen to start...');
    expect(el.textContent).toContain('Select a screen to record');

    // Audio source radios are disabled while awaiting screen picker
    const sourceRadios = Array.from(
      rail.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Audio source"] [role="radio"]'),
    );
    expect(sourceRadios.length).toBeGreaterThan(0);
    for (const radio of sourceRadios) {
      expect(radio.disabled).toBe(true);
    }

    // Confirm screen selection -> now transitions cleanly into active recording
    await act(async () => {
      resolveStart();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(runtime.read().capture.captureState).toBe('RECORDING');
    expect(el.textContent).not.toContain('Not recording yet - choose a screen or tab to start');
    expect(rail.textContent).toContain('Listening to meeting');
    expect(el.textContent).toContain('Listening for speech...');
    expect(el.textContent).toContain('Recording started');
  });

  it('shows a clear dismissible meeting notice without false microphone permission banner or orphan lecture when screen selection is cancelled', async () => {
    let attempts = 0;
    const { el, runtime } = mountShell((callbacks) => ({
      async start() {
        attempts += 1;
        if (attempts === 1) {
          callbacks.onMicError(
            'No screen was selected. Choose a browser tab or screen with audio enabled to record your meeting.',
          );
          throw new Error('Display capture permission denied');
        }
      },
      pause: vi.fn(),
      resume: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(null),
    }));

    const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
    const startBtn = Array.from(rail.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Start Lecture'),
    )!;

    await act(async () => {
      startBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(runtime.read().capture.captureState).toBe('IDLE');
    expect(runtime.read().document.lectures).toHaveLength(0);
    expect(runtime.read().capture.permissions.microphoneGranted).toBe(true);
    expect(el.textContent).not.toContain('Allow microphone to start recording');
    expect(el.textContent).toContain('Recording could not start');
    expect(el.textContent).toContain('Meeting recording did not start');
    expect(el.textContent).toContain('No screen was selected');

    // Clicking "Choose Screen" retries cleanly and enters recording on attempt 2
    const retryBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Choose Screen',
    );
    expect(retryBtn).toBeDefined();

    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(attempts).toBe(2);
    expect(runtime.read().capture.captureState).toBe('RECORDING');
    expect(el.textContent).not.toContain('Meeting recording did not start');
    expect(rail.textContent).toContain('Listening to meeting');
  });

  it('offers a secondary Use Microphone escape hatch alongside Choose Screen on Chromium', async () => {
    const restoreUa = stubNavigatorUserAgent(CHROME_UA);
    try {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell((callbacks) => ({
        async start() {
          seenModes.push(callbacks.captureMode ?? 'mic');
          if (callbacks.captureMode === 'meeting') {
            callbacks.onMicError('Share a browser tab with audio enabled to capture your meeting.');
            throw new Error('Shared display stream has no audio track');
          }
        },
        pause: vi.fn(),
        resume: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(null),
      }));

      const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
      const startBtn = Array.from(rail.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('Start Lecture'),
      )!;

      await act(async () => {
        startBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const notice = el.querySelector('[data-testid="meeting-capture-notice"]') as HTMLElement;
      expect(notice).not.toBeNull();
      expect(notice.textContent).toContain('Choose Screen');
      const useMicBtn = Array.from(notice.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('Use Microphone'),
      );
      expect(useMicBtn).toBeDefined();

      await act(async () => {
        useMicBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(seenModes).toEqual(['meeting', 'mic']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('mic_default');
      expect(el.querySelector('[data-testid="meeting-capture-notice"]')).toBeNull();
    } finally {
      restoreUa();
    }
  });

  it('replaces the Choose Screen dead-end loop in Firefox with a clear explanation and 1-click Record with Microphone fallback', async () => {
    const restoreUa = stubNavigatorUserAgent(FIREFOX_UA);
    try {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell((callbacks) => ({
        async start() {
          seenModes.push(callbacks.captureMode ?? 'mic');
          if (callbacks.captureMode === 'meeting') {
            callbacks.onMicError(FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE);
            throw new Error('Shared display stream has no audio track');
          }
        },
        pause: vi.fn(),
        resume: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(null),
      }));

      // Proactively shows Firefox guidance in DesktopStudioRail when Meeting is selected
      const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
      expect(rail.querySelector('[data-testid="studio-rail-meeting-unsupported"]')?.textContent).toContain(
        'Firefox does not support sharing browser tab audio',
      );

      // Even if Start Lecture is triggered from the empty canvas in Meeting mode,
      // Firefox does NOT trap the user in a "Choose Screen" loop!
      const mainStartBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('main button')).find(
        (b) => b.textContent?.includes('Start Lecture'),
      )!;
      expect(mainStartBtn).toBeDefined();

      await act(async () => {
        mainStartBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const notice = el.querySelector('[data-testid="meeting-capture-notice"]') as HTMLElement;
      expect(notice).not.toBeNull();
      expect(notice.textContent).toContain('Meeting tab audio is not supported in Firefox');
      expect(notice.textContent).toContain('Firefox cannot share browser tab audio');
      expect(notice.textContent).not.toContain('Choose Screen');

      const recordMicBtn = Array.from(notice.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('Record with Microphone'),
      );
      expect(recordMicBtn).toBeDefined();

      await act(async () => {
        recordMicBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(seenModes).toEqual(['meeting', 'mic']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('mic_default');
      expect(el.querySelector('[data-testid="meeting-capture-notice"]')).toBeNull();
    } finally {
      restoreUa();
    }
  });
});

describe('+ New Lecture capture mode selection flow', () => {
  it('lets Chromium users choose In-person / Microphone vs Online Meeting from Home before recording starts and dismisses cleanly with Escape', async () => {
    const restoreUa = stubNavigatorUserAgent(CHROME_UA);
    try {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(
        (callbacks) => ({
          async start() {
            seenModes.push(callbacks.captureMode ?? 'mic');
          },
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        }),
        { search: '?live=1', extraCourses: ['Operating Systems'] },
      );

      // Navigate to Home view via TopCourseStrip Home button
      const homeBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.trim() === 'Home',
      )!;
      expect(homeBtn).toBeDefined();
      act(() => {
        homeBtn.click();
      });
      expect(el.querySelector('[data-view="home"]')).not.toBeNull();

      // Clicking + New Lecture MUST open the mode chooser instead of jumping straight into mic capture
      const newLectureBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'New Lecture',
      )!;
      expect(newLectureBtn).toBeDefined();
      act(() => {
        newLectureBtn.click();
      });

      expect(seenModes).toHaveLength(0);
      expect(runtime.read().capture.captureState).toBe('IDLE');
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
      expect(dialog).not.toBeNull();
      expect(dialog.querySelector('[data-testid="new-lecture-mode-mic"]')).not.toBeNull();
      expect(dialog.querySelector('[data-testid="new-lecture-mode-meeting"]')).not.toBeNull();
      expect(dialog.querySelector('#new-lecture-course-select')).not.toBeNull();

      // Escape dismisses cleanly without starting capture
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(document.querySelector('[data-testid="new-lecture-mode-dialog"]')).toBeNull();
      expect(seenModes).toHaveLength(0);

      // Re-open and choose Online Meeting -> starts meeting capture
      act(() => {
        newLectureBtn.click();
      });
      const meetingChoice = document.querySelector(
        '[data-testid="new-lecture-mode-meeting"]',
      ) as HTMLButtonElement;
      expect(meetingChoice).not.toBeNull();
      await act(async () => {
        meetingChoice.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(seenModes).toEqual(['meeting']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('meeting_tab');
      expect(document.querySelector('[data-testid="new-lecture-mode-dialog"]')).toBeNull();
    } finally {
      restoreUa();
    }
  });

  it('shows non-trapping Firefox Online Meeting guidance in the + New Lecture dialog with 1-click Microphone fallback', async () => {
    const restoreUa = stubNavigatorUserAgent(FIREFOX_UA);
    try {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(
        (callbacks) => ({
          async start() {
            seenModes.push(callbacks.captureMode ?? 'mic');
          },
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        }),
        { search: '?live=1' },
      );

      const homeBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.trim() === 'Home',
      )!;
      act(() => {
        homeBtn.click();
      });

      const newLectureBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'New Lecture',
      )!;
      act(() => {
        newLectureBtn.click();
      });

      const unsupportedCard = document.querySelector(
        '[data-testid="new-lecture-mode-meeting-unsupported"]',
      ) as HTMLElement;
      expect(unsupportedCard).not.toBeNull();
      expect(unsupportedCard.textContent).toContain('Unavailable in Firefox');
      expect(unsupportedCard.textContent).toContain('Firefox cannot share browser tab audio');
      expect(document.querySelector('[data-testid="new-lecture-mode-meeting"]')).toBeNull();

      const fallbackBtn = Array.from(
        unsupportedCard.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.includes('Record Meeting with Microphone'));
      expect(fallbackBtn).toBeDefined();

      await act(async () => {
        fallbackBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(seenModes).toEqual(['mic']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('mic_default');
    } finally {
      restoreUa();
    }
  });

  it('starts microphone recording directly without a modal on single-source hosts (e.g. mobile mic-only)', async () => {
    const seenModes: string[] = [];
    const { el, runtime } = mountShell(
      (callbacks) => ({
        async start() {
          seenModes.push(callbacks.captureMode ?? 'mic');
        },
        pause: vi.fn(),
        resume: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(null),
      }),
      { search: '?live=1', supportsMeetingAudio: false },
    );

    const homeBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.trim() === 'Home',
    )!;
    act(() => {
      homeBtn.click();
    });

    const newLectureBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'New Lecture',
    )!;
    await act(async () => {
      newLectureBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.querySelector('[data-testid="new-lecture-mode-dialog"]')).toBeNull();
    expect(seenModes).toEqual(['mic']);
    expect(runtime.read().capture.captureState).toBe('RECORDING');
  });

  it('opens New Lecture mode chooser locked to the viewed course on Course Detail and starts Microphone recording when selected', async () => {
    const restoreUa = stubNavigatorUserAgent(CHROME_UA);
    try {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(
        (callbacks) => ({
          async start() {
            seenModes.push(callbacks.captureMode ?? 'mic');
          },
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        }),
        { search: '?live=1', extraCourses: ['Operating Systems'] },
      );

      // Navigate to Home -> open Course Detail for Operating Systems
      const homeBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'Home',
      )!;
      act(() => {
        homeBtn.click();
      });

      const osNavBtn = Array.from(
        el.querySelectorAll<HTMLButtonElement>('[data-course-nav]'),
      ).find((b) => b.textContent?.includes('Operating Systems'))!;
      expect(osNavBtn).toBeDefined();
      act(() => {
        osNavBtn.click();
      });
      expect(el.querySelector('[data-view="course"]')).not.toBeNull();

      // Click New Lecture inside Course Detail -> dialog opens locked to Operating Systems (no course select)
      const newLectureBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === 'New Lecture',
      )!;
      expect(newLectureBtn).toBeDefined();
      act(() => {
        newLectureBtn.click();
      });

      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
      expect(dialog).not.toBeNull();
      expect(dialog.textContent).toContain('Operating Systems');
      expect(dialog.querySelector('#new-lecture-course-select')).toBeNull();

      const micChoice = dialog.querySelector(
        '[data-testid="new-lecture-mode-mic"]',
      ) as HTMLButtonElement;
      expect(micChoice).not.toBeNull();
      await act(async () => {
        micChoice.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(seenModes).toEqual(['mic']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('mic_default');
      const activeLecture = runtime
        .read()
        .document.lectures.find((l) => l.id === runtime.read().document.activeLectureId);
      const osCourse = runtime
        .read()
        .document.courses.find((c) => c.title === 'Operating Systems');
      expect(activeLecture?.courseId).toBe(osCourse?.id);
    } finally {
      restoreUa();
    }
  });

  it('allows 1-click Record with Microphone directly from DesktopStudioRail when Meeting is selected in Firefox', async () => {
    const restoreUa = stubNavigatorUserAgent(FIREFOX_UA);
    try {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(
        (callbacks) => ({
          async start() {
            seenModes.push(callbacks.captureMode ?? 'mic');
          },
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        }),
        { search: '?live=1&meet=1' },
      );

      const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
      const railRecordMicBtn = Array.from(rail.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('Record with Microphone'),
      );
      expect(railRecordMicBtn).toBeDefined();

      await act(async () => {
        railRecordMicBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(seenModes).toEqual(['mic']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('mic_default');
    } finally {
      restoreUa();
    }
  });
});
