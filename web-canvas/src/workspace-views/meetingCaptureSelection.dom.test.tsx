// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserLiveHostLink,
  createHostRuntime,
  HostRuntimeProvider,
  InMemoryHostLink,
  InMemoryNotebookPersistence,
  NotebookStore,
  useCaptureFacet,
  type CaptureFacet,
  type HostLink,
  type HostRuntime,
  type HostToWebFrame,
  type IntentRequest,
  type SubmitOptions,
} from '../bridge-client';
import type { BrowserAudioSessionFactory } from '../bridge-client/live-browser/pcAudioEngine';
import {
  FIREFOX_TAB_AUDIO_SHORT_HINT,
  FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE,
} from '../shared/browserCaptureSupport';
import {
  NOTE_LANGUAGE_STORAGE_KEY,
  readStoredNoteLanguage,
  writeStoredNoteLanguage,
  type NoteLanguage,
} from '../shared/noteLanguage';
import { MobileStudioControlsSheet } from './MobileStudioControlsSheet';
import { NewLectureModeDialog, type NewLectureStartOptions } from './NewLectureModeDialog';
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

async function withUserAgent(userAgent: string, run: () => Promise<void>): Promise<void> {
  const restore = stubNavigatorUserAgent(userAgent);
  try {
    await run();
  } finally {
    restore();
  }
}

function createModeTrackingFactory(
  seenModes: string[],
  meetingFailureMessage?: string,
): BrowserAudioSessionFactory {
  return (callbacks) => ({
    async start() {
      seenModes.push(callbacks.captureMode ?? 'mic');
      if (meetingFailureMessage && callbacks.captureMode === 'meeting') {
        callbacks.onMicError(meetingFailureMessage);
        throw new Error('Shared display stream has no audio track');
      }
    },
    pause: vi.fn(),
    resume: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(null),
  });
}

function findButton(
  scope: ParentNode,
  label: string,
  options: { exact?: boolean; selector?: string } = {},
): HTMLButtonElement | undefined {
  const { exact = false, selector = 'button' } = options;
  return Array.from(scope.querySelectorAll<HTMLButtonElement>(selector)).find((btn) => {
    const text = btn.textContent?.trim() ?? '';
    return exact ? text === label : text.includes(label);
  });
}

async function clickAndFlush(btn: HTMLButtonElement): Promise<void> {
  await act(async () => {
    btn.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function navigateHomeAndGetNewLectureButton(el: HTMLElement): HTMLButtonElement {
  const homeBtn = findButton(el, 'Home', { exact: true })!;
  expect(homeBtn).toBeDefined();
  act(() => {
    homeBtn.click();
  });
  const newLectureBtn = findButton(el, 'New Lecture', { exact: true })!;
  expect(newLectureBtn).toBeDefined();
  return newLectureBtn;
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
    const meetingChoice = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="new-lecture-mode-meeting"]',
    );
    expect(meetingChoice).not.toBeNull();
    await act(async () => {
      meetingChoice!.click();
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
    });
    const meetingChoice = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="new-lecture-mode-meeting"]',
    );
    expect(meetingChoice).not.toBeNull();
    await act(async () => {
      meetingChoice!.click();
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
    await withUserAgent(CHROME_UA, async () => {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(
        createModeTrackingFactory(
          seenModes,
          'Share a browser tab with audio enabled to capture your meeting.',
        ),
      );

      const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
      await clickAndFlush(findButton(rail, 'Start Lecture')!);
      const meetingChoice = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="new-lecture-mode-meeting"]',
      );
      expect(meetingChoice).not.toBeNull();
      await clickAndFlush(meetingChoice!);

      const notice = el.querySelector('[data-testid="meeting-capture-notice"]') as HTMLElement;
      expect(notice).not.toBeNull();
      expect(notice.textContent).toContain('Choose Screen');
      const useMicBtn = findButton(notice, 'Use Microphone');
      expect(useMicBtn).toBeDefined();

      await clickAndFlush(useMicBtn!);

      expect(seenModes).toEqual(['meeting', 'mic']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('mic_default');
      expect(el.querySelector('[data-testid="meeting-capture-notice"]')).toBeNull();
    });
  });

  it('replaces the Choose Screen dead-end loop in Firefox with a clear explanation and 1-click Record with Microphone fallback', async () => {
    await withUserAgent(FIREFOX_UA, async () => {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(
        createModeTrackingFactory(seenModes, FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE),
      );

      // Proactively shows Firefox guidance in DesktopStudioRail when Meeting is selected
      const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
      expect(
        rail.querySelector('[data-testid="studio-rail-meeting-unsupported"]')?.textContent,
      ).toContain('Firefox does not support sharing browser tab audio');

      // Even if Start Lecture is triggered from the empty canvas in Meeting mode,
      // Firefox opens NewLectureModeDialog with non-trapping guidance and 1-click Mic fallback!
      const mainStartBtn = findButton(el, 'Start Lecture', { selector: 'main button' })!;
      expect(mainStartBtn).toBeDefined();
      await clickAndFlush(mainStartBtn);

      const unsupportedCard = document.body.querySelector(
        '[data-testid="new-lecture-mode-meeting-unsupported"]',
      ) as HTMLElement;
      expect(unsupportedCard).not.toBeNull();
      expect(unsupportedCard.textContent).toContain('Unavailable in Firefox');
      expect(unsupportedCard.textContent).toContain('Firefox cannot share browser tab audio');
      expect(unsupportedCard.textContent).not.toContain('Choose Screen');

      const recordMicBtn = findButton(unsupportedCard, 'Record Meeting with Microphone');
      expect(recordMicBtn).toBeDefined();
      await clickAndFlush(recordMicBtn!);

      expect(seenModes).toEqual(['mic']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('mic_default');
      expect(el.querySelector('[data-testid="meeting-capture-notice"]')).toBeNull();
    });
  });
});

describe('+ New Lecture capture mode selection flow', () => {
  it('lets Chromium users choose In-person / Microphone vs Online Meeting from Home before recording starts and dismisses cleanly with Escape', async () => {
    await withUserAgent(CHROME_UA, async () => {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(createModeTrackingFactory(seenModes), {
        search: '?live=1',
        extraCourses: ['Operating Systems'],
      });

      const newLectureBtn = navigateHomeAndGetNewLectureButton(el);
      expect(el.querySelector('[data-view="home"]')).not.toBeNull();

      // Clicking + New Lecture MUST open the mode chooser instead of jumping straight into mic capture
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
      await clickAndFlush(meetingChoice);

      expect(seenModes).toEqual(['meeting']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('meeting_tab');
      expect(document.querySelector('[data-testid="new-lecture-mode-dialog"]')).toBeNull();
    });
  });

  it('shows non-trapping Firefox Online Meeting guidance in the + New Lecture dialog with 1-click Microphone fallback', async () => {
    await withUserAgent(FIREFOX_UA, async () => {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(createModeTrackingFactory(seenModes), {
        search: '?live=1',
      });

      const newLectureBtn = navigateHomeAndGetNewLectureButton(el);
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

      const fallbackBtn = findButton(unsupportedCard, 'Record Meeting with Microphone');
      expect(fallbackBtn).toBeDefined();
      await clickAndFlush(fallbackBtn!);

      expect(seenModes).toEqual(['mic']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('mic_default');
    });
  });

  it('starts microphone recording directly without a modal on single-source hosts (e.g. mobile mic-only)', async () => {
    const seenModes: string[] = [];
    const { el, runtime } = mountShell(createModeTrackingFactory(seenModes), {
      search: '?live=1',
      supportsMeetingAudio: false,
    });

    const newLectureBtn = navigateHomeAndGetNewLectureButton(el);
    await clickAndFlush(newLectureBtn);

    expect(document.querySelector('[data-testid="new-lecture-mode-dialog"]')).toBeNull();
    expect(seenModes).toEqual(['mic']);
    expect(runtime.read().capture.captureState).toBe('RECORDING');
  });

  it('opens New Lecture mode chooser locked to the viewed course on Course Detail and starts Microphone recording when selected', async () => {
    await withUserAgent(CHROME_UA, async () => {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(createModeTrackingFactory(seenModes), {
        search: '?live=1',
        extraCourses: ['Operating Systems'],
      });

      // Navigate to Home -> open Course Detail for Operating Systems
      navigateHomeAndGetNewLectureButton(el);

      const osNavBtn = findButton(el, 'Operating Systems', { selector: '[data-course-nav]' })!;
      expect(osNavBtn).toBeDefined();
      act(() => {
        osNavBtn.click();
      });
      expect(el.querySelector('[data-view="course"]')).not.toBeNull();

      // Click New Lecture inside Course Detail -> dialog opens locked to Operating Systems (no course select)
      const courseNewLectureBtn = findButton(el, 'New Lecture', { exact: true })!;
      expect(courseNewLectureBtn).toBeDefined();
      act(() => {
        courseNewLectureBtn.click();
      });

      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
      expect(dialog).not.toBeNull();
      expect(dialog.textContent).toContain('Operating Systems');
      expect(dialog.querySelector('#new-lecture-course-select')).toBeNull();

      const micChoice = dialog.querySelector(
        '[data-testid="new-lecture-mode-mic"]',
      ) as HTMLButtonElement;
      expect(micChoice).not.toBeNull();
      await clickAndFlush(micChoice);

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
    });
  });

  it('allows 1-click Record with Microphone directly from DesktopStudioRail when Meeting is selected in Firefox', async () => {
    await withUserAgent(FIREFOX_UA, async () => {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(createModeTrackingFactory(seenModes), {
        search: '?live=1&meet=1',
      });

      const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
      const railRecordMicBtn = findButton(rail, 'Record with Microphone');
      expect(railRecordMicBtn).toBeDefined();
      await clickAndFlush(railRecordMicBtn!);

      expect(seenModes).toEqual(['mic']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('mic_default');
    });
  });

  it('resumes the SAME paused lecture via microphone when meeting resume fails, deduplicates double-clicks, and surfaces selectSource errors cleanly', async () => {
    await withUserAgent(FIREFOX_UA, async () => {
      mockViewportWidth(1440);
      const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
      const course = store.saveCourse({ title: 'Tư tưởng HCM', colorHex: '#2563EB', glossaryHint: '' });
      const pausedLecture = store.createLecture(course.id, 'Paused Zoom Session');
      store.updateLecture(pausedLecture.id, { status: 'PAUSED', durationMs: 42_000 });
      store.selectLecture(pausedLecture.id);

      const sentOps: Array<{ op: string; payload: unknown }> = [];
      let selectSourceBehavior: 'ok' | 'pending' | 'error' = 'ok';
      let resolvePendingSelectSource: (() => void) | null = null;
      let resumeAttempt = 0;

      const baseLink = new InMemoryHostLink({
        store,
        captureSources: [
          { id: 'mic_default', label: 'Microphone', kind: 'mic' },
          { id: 'meeting_tab', label: 'Online meeting', kind: 'meeting' },
        ],
        initialSourceId: 'meeting_tab',
      });

      const listeners = new Set<(frame: HostToWebFrame) => void>();
      const emit = (frame: HostToWebFrame) => {
        for (const l of listeners) l(frame);
      };

      const wrappedLink: HostLink = {
        subscribe: (listener) => {
          listeners.add(listener);
          const unsub = baseLink.subscribe(listener);
          return () => {
            listeners.delete(listener);
            unsub();
          };
        },
        start: () => baseLink.start(),
        dispose: () => baseLink.dispose(),
        send: (frame: IntentRequest) => {
          sentOps.push({ op: frame.op, payload: frame.payload });
          if (frame.op === 'capture.resume') {
            resumeAttempt += 1;
            if (resumeAttempt === 1) {
              emit({
                frame: 'intent_res',
                intentId: frame.intentId,
                ok: false,
                error: {
                  code: 'PERMISSION_DENIED',
                  userMessage: FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE,
                },
              });
              return;
            }
          }
          if (frame.op === 'capture.selectSource') {
            if (selectSourceBehavior === 'error') {
              emit({
                frame: 'intent_res',
                intentId: frame.intentId,
                ok: false,
                error: {
                  code: 'VALIDATION_ERROR',
                  userMessage: 'Selected audio source is not available.',
                },
              });
              return;
            }
            if (selectSourceBehavior === 'pending') {
              resolvePendingSelectSource = () => {
                baseLink.send(frame);
              };
              return;
            }
          }
          baseLink.send(frame);
        },
      };

      const runtime = createHostRuntime(wrappedLink);
      activeRuntime = runtime;
      const hostEl = document.createElement('div');
      container = hostEl;
      document.body.appendChild(hostEl);
      root = createRoot(hostEl);
      act(() => {
        root!.render(
          <HostRuntimeProvider runtime={runtime}>
            <WorkspaceShell />
          </HostRuntimeProvider>,
        );
      });

      const triggerFailedResume = async () => {
        resumeAttempt = 0;
        const contBtn = findButton(hostEl, 'Continue Recording', { exact: true })!;
        expect(contBtn).toBeDefined();
        await clickAndFlush(contBtn);
      };

      const findNoticeMicBtn = () =>
        findButton(hostEl, 'Record with Microphone', {
          selector: '[data-testid="meeting-capture-notice"] button',
        })!;

      // 1. selectSource returns !reply.ok -> surfaces clean error toast and resets pending lock
      await triggerFailedResume();
      expect(hostEl.querySelector('[data-testid="meeting-capture-notice"]')).not.toBeNull();
      selectSourceBehavior = 'error';
      await clickAndFlush(findNoticeMicBtn());
      expect(hostEl.textContent).toContain('Could not continue recording');
      expect(hostEl.textContent).toContain('Selected audio source is not available.');

      // 2. selectSource transport rejection -> handled cleanly via .catch() with fallback error toast
      const origSubmit = runtime.submit.bind(runtime);
      const rejectOnceSpy = vi
        .spyOn(runtime, 'submit')
        .mockImplementation(((op, payload, opts) => {
          if (op === 'capture.selectSource') {
            rejectOnceSpy.mockRestore();
            return Promise.reject(new Error('Raw socket disconnected'));
          }
          return origSubmit(op, payload as never, opts);
        }) as HostRuntime['submit']);
      await triggerFailedResume();
      await clickAndFlush(findNoticeMicBtn());
      expect(hostEl.textContent).toContain('Could not continue this lecture right now.');

      // 3. Double-clicking Record with Microphone while selectSource is pending -> deduplicated to 1 call, and resumes SAME paused lecture!
      await triggerFailedResume();
      selectSourceBehavior = 'pending';
      const selectCountBefore = sentOps.filter((o) => o.op === 'capture.selectSource').length;
      const fallbackBtn2 = findNoticeMicBtn();
      act(() => {
        fallbackBtn2.click();
        fallbackBtn2.click();
      });
      expect(sentOps.filter((o) => o.op === 'capture.selectSource').length).toBe(
        selectCountBefore + 1,
      );

      await act(async () => {
        resolvePendingSelectSource?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(runtime.read().capture.activeSourceId).toBe('mic_default');
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.lectureId).toBe(pausedLecture.id);
      expect(runtime.read().document.lectures).toHaveLength(1);
    });
  });

  it('passes timeoutMs: 0 on capture.resume ONLY when captureState is IDLE and active source is meeting', () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'CS101', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Lecture 1');
    store.updateLecture(lecture.id, { status: 'PAUSED' });

    const link = new InMemoryHostLink({
      store,
      captureSources: [
        { id: 'mic_default', label: 'Microphone', kind: 'mic' },
        { id: 'meeting_tab', label: 'Online meeting', kind: 'meeting' },
      ],
      initialSourceId: 'meeting_tab',
    });
    const runtime = createHostRuntime(link);
    runtime.start();
    activeRuntime = runtime;

    const submitSpy = vi.spyOn(runtime, 'submit');
    let facet!: CaptureFacet;
    function Harness() {
      facet = useCaptureFacet();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <HostRuntimeProvider runtime={runtime}>
          <Harness />
        </HostRuntimeProvider>,
      );
    });

    // 1. IDLE + meeting_tab -> passes { timeoutMs: 0 }
    act(() => {
      void facet.resume(lecture.id);
    });
    expect(submitSpy).toHaveBeenLastCalledWith(
      'capture.resume',
      { lectureId: lecture.id },
      { timeoutMs: 0 } satisfies SubmitOptions,
    );

    // 2. Active PAUSED + meeting_tab -> omits timeoutMs: 0
    act(() => {
      void facet.pause(lecture.id);
    });
    submitSpy.mockClear();
    act(() => {
      void facet.resume(lecture.id);
    });
    expect(submitSpy).toHaveBeenLastCalledWith(
      'capture.resume',
      { lectureId: lecture.id },
      undefined,
    );

    // 3. Stop back to IDLE + switch to mic_default -> omits timeoutMs: 0
    act(() => {
      void facet.stop(lecture.id);
      void facet.selectSource('mic_default');
    });
    submitSpy.mockClear();
    act(() => {
      void facet.resume(lecture.id);
    });
    expect(submitSpy).toHaveBeenLastCalledWith(
      'capture.resume',
      { lectureId: lecture.id },
      undefined,
    );
  });

  it('renders Firefox inline warning in MobileStudioControlsSheet only when Meeting source is active, and avoids mislabeling non-mic sources in NewLectureModeDialog', () => {
    const course = {
      id: 'course_1',
      title: 'Algorithms',
      colorHex: '#2563EB',
      glossaryHint: '',
      createdAt: 1,
      updatedAt: 1,
    };
    const sources = [
      { id: 'mic_default', label: 'Microphone', kind: 'mic' as const },
      { id: 'meeting_tab', label: 'Online meeting', kind: 'meeting' as const },
    ];

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderMobileSheet = (activeSourceId: string) => {
      act(() => {
        root!.render(
          <MobileStudioControlsSheet
            open={true}
            theme="light"
            activeCourse={course}
            activeLecture={null}
            isCapturing={false}
            editorMode="live"
            captureSources={sources}
            activeSourceId={activeSourceId}
            meetingTabAudioHint={FIREFOX_TAB_AUDIO_SHORT_HINT}
            onClose={vi.fn()}
            onChangeEditorMode={vi.fn()}
            onSelectSource={vi.fn()}
            onSetTheme={vi.fn()}
            onOpenSettings={vi.fn()}
          />,
        );
      });
    };

    renderMobileSheet('meeting_tab');
    expect(
      document.querySelector('[data-testid="mobile-controls-meeting-unsupported"]')?.textContent,
    ).toContain('Firefox does not support sharing browser tab audio');

    renderMobileSheet('mic_default');
    expect(document.querySelector('[data-testid="mobile-controls-meeting-unsupported"]')).toBeNull();

    // Non-mic captureSources in NewLectureModeDialog are never mislabeled as "In-person / Microphone"
    act(() => {
      root!.render(
        <NewLectureModeDialog
          open={true}
          courses={[course]}
          initialCourseId={course.id}
          allowCourseChange={false}
          captureSources={[
            { id: 'system_audio', label: 'System Audio', kind: 'system' },
            { id: 'app_zoom', label: 'Zoom Audio', kind: 'app' },
          ]}
          activeSourceId="system_audio"
          tabAudioSupport={{
            supported: true,
            browser: 'native',
            browserLabel: null,
            reason: 'supported',
            unsupportedMessage: null,
            shortHint: null,
          }}
          onClose={vi.fn()}
          onConfirmStart={vi.fn()}
        />,
      );
    });
    expect(document.querySelector('[data-testid="new-lecture-mode-mic"]')).toBeNull();
    expect(document.querySelector('[data-testid="new-lecture-mode-system_audio"]')?.textContent).toContain(
      'System Audio',
    );
    expect(document.querySelector('[data-testid="new-lecture-mode-app_zoom"]')?.textContent).toContain(
      'Zoom Audio',
    );
  });

  it('#147 Part B (S10): NewLectureModeDialog keeps 1-click start, applies per-session meeting override without overwriting auto, and picks secondary language from More popover', () => {
    window.localStorage.removeItem(NOTE_LANGUAGE_STORAGE_KEY);
    const onChangeSummaryStyle = vi.fn();
    const onConfirmStart = vi.fn<
      (courseId: string, sourceId: string, options?: NewLectureStartOptions) => void
    >();
    let currentLang: NoteLanguage = readStoredNoteLanguage();
    const onChangeNoteLanguage = vi.fn((lang: NoteLanguage) => {
      currentLang = lang;
      writeStoredNoteLanguage(lang);
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderDialog = () => {
      act(() => {
        root!.render(
          <NewLectureModeDialog
            open={true}
            courses={[
              {
                id: 'c1',
                title: 'Distributed Systems',
                colorHex: '#2563EB',
                glossaryHint: '',
                createdAt: 1,
                updatedAt: 1,
              },
            ]}
            initialCourseId="c1"
            allowCourseChange={false}
            captureSources={[
              { id: 'mic_default', label: 'Microphone', kind: 'mic' },
              { id: 'meeting_tab', label: 'Online meeting', kind: 'meeting' },
            ]}
            activeSourceId="mic_default"
            tabAudioSupport={{
              supported: true,
              browser: 'chromium',
              browserLabel: 'Chrome',
              reason: 'supported',
              unsupportedMessage: null,
              shortHint: null,
            }}
            summaryStyle="auto"
            onChangeSummaryStyle={onChangeSummaryStyle}
            noteLanguage={currentLang}
            onChangeNoteLanguage={onChangeNoteLanguage}
            onClose={vi.fn()}
            onConfirmStart={onConfirmStart}
          />,
        );
      });
    };

    renderDialog();

    // Open More popover and pick 日本語 -> persists 'ja' and updates 4th segment label
    const moreBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="new-lecture-language-more"]',
    );
    expect(moreBtn).not.toBeNull();
    act(() => {
      moreBtn!.click();
    });
    const jaOpt = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="new-lecture-language-opt-ja"]',
    );
    expect(jaOpt).not.toBeNull();
    act(() => {
      jaOpt!.click();
    });
    expect(onChangeNoteLanguage).toHaveBeenCalledWith('ja');
    expect(readStoredNoteLanguage()).toBe('ja');

    renderDialog();
    expect(
      document.body.querySelector('[data-testid="new-lecture-language-more"]')?.textContent,
    ).toContain('日本語');

    // Clicking Online Meeting while summaryStyle === 'auto' keeps sessionStyleOverride: null
    // (Auto infers style organically from speech/captions instead of silently hijacking Tab Audio lectures into meeting mode)
    const meetingBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="new-lecture-mode-meeting"]',
    );
    act(() => {
      meetingBtn!.click();
    });
    expect(onChangeSummaryStyle).not.toHaveBeenCalled();
    expect(onConfirmStart).toHaveBeenCalledWith('c1', 'meeting_tab', {
      sessionStyleOverride: null,
    });

    // 1-line expectation subtitle renders cleanly under the Note Style selector
    expect(
      document.body.querySelector('[data-testid="new-lecture-style-desc"]')?.textContent,
    ).toBeTruthy();

    // Explicitly toggling Study Guide calls onChangeSummaryStyle('study') and keeps sessionStyleOverride: null
    const studyBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="new-lecture-style-study"]',
    );
    act(() => {
      studyBtn!.click();
    });
    expect(onChangeSummaryStyle).toHaveBeenCalledWith('study');
    act(() => {
      meetingBtn!.click();
    });
    expect(onConfirmStart).toHaveBeenLastCalledWith('c1', 'meeting_tab', {
      sessionStyleOverride: null,
    });
    window.localStorage.removeItem(NOTE_LANGUAGE_STORAGE_KEY);
  });

  it('opens NewLectureModeDialog from SessionSidebar Start recording, DesktopStudioRail Start Lecture, and EmptyWorkspaceState Start Lecture instead of jumping straight into microphone capture', async () => {
    await withUserAgent(CHROME_UA, async () => {
      const seenModes: string[] = [];
      const { el, runtime } = mountShell(createModeTrackingFactory(seenModes), {
        search: '?live=1',
      });

      // 1. SessionSidebar "+" -> "Start recording" opens NewLectureModeDialog (does NOT jump straight to mic)
      const sidebarPlusBtn = el.querySelector<HTMLButtonElement>('[data-testid="sidebar-new-session"]');
      expect(sidebarPlusBtn).not.toBeNull();
      act(() => {
        sidebarPlusBtn!.click();
      });
      const sidebarRecordBtn = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="sidebar-new-record-session"]',
      );
      expect(sidebarRecordBtn).not.toBeNull();
      act(() => {
        sidebarRecordBtn!.click();
      });

      expect(seenModes).toHaveLength(0);
      expect(runtime.read().capture.captureState).toBe('IDLE');
      expect(document.querySelector('[data-testid="new-lecture-mode-dialog"]')).not.toBeNull();

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(document.querySelector('[data-testid="new-lecture-mode-dialog"]')).toBeNull();

      // 2. EmptyWorkspaceState "Start Lecture" opens NewLectureModeDialog (does NOT jump straight to mic)
      const mainStartBtn = findButton(el, 'Start Lecture', { selector: 'main button' });
      expect(mainStartBtn).toBeDefined();
      act(() => {
        mainStartBtn!.click();
      });
      expect(seenModes).toHaveLength(0);
      expect(runtime.read().capture.captureState).toBe('IDLE');
      expect(document.querySelector('[data-testid="new-lecture-mode-dialog"]')).not.toBeNull();

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(document.querySelector('[data-testid="new-lecture-mode-dialog"]')).toBeNull();

      // 3. DesktopStudioRail "Start Lecture" opens NewLectureModeDialog and starts Meeting ONLY when selected
      const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
      const railStartBtn = findButton(rail, 'Start Lecture');
      expect(railStartBtn).toBeDefined();
      act(() => {
        railStartBtn!.click();
      });
      expect(seenModes).toHaveLength(0);
      expect(runtime.read().capture.captureState).toBe('IDLE');
      const dialog = document.querySelector('[data-testid="new-lecture-mode-dialog"]') as HTMLElement;
      expect(dialog).not.toBeNull();

      const meetingChoice = dialog.querySelector<HTMLButtonElement>(
        '[data-testid="new-lecture-mode-meeting"]',
      );
      expect(meetingChoice).not.toBeNull();
      await clickAndFlush(meetingChoice!);

      expect(seenModes).toEqual(['meeting']);
      expect(runtime.read().capture.captureState).toBe('RECORDING');
      expect(runtime.read().capture.activeSourceId).toBe('meeting_tab');
      expect(document.querySelector('[data-testid="new-lecture-mode-dialog"]')).toBeNull();
    });
  });
});
