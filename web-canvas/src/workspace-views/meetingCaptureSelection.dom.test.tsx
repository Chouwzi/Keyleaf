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

function mountShell(audioSessionFactory: BrowserAudioSessionFactory): {
  el: HTMLElement;
  runtime: HostRuntime;
} {
  mockViewportWidth(1440);
  const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
  store.saveCourse({ title: 'Tư tưởng HCM', colorHex: '#2563EB', glossaryHint: '' });

  const link = new BrowserLiveHostLink({
    store,
    targetWindow: {
      location: { search: '?live=1&meet=1' },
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
    supportsMeetingAudio: true,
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
});
