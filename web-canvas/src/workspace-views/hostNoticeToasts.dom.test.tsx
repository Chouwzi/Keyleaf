// @vitest-environment happy-dom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import uxRulesJson from '../../../contracts/lexicon/ux-rules.json';
import {
  createHostRuntime,
  HostRuntimeProvider,
  INITIAL_CAPTURE_PROJECTION,
  INITIAL_DOCUMENT_PROJECTION,
  INITIAL_PLAYBACK_PROJECTION,
  INITIAL_VAULT_PROJECTION,
  useDocumentFacet,
  type Course,
  type DocumentFacet,
  type HostLink,
  type HostNotice,
  type HostRuntime,
  type HostToWebFrame,
  type IntentReply,
  type IntentRequest,
  type Lecture,
  type NoteBlock,
} from '../bridge-client';
import type { ToastInput } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';
import { useHostNoticeToasts } from './useHostNoticeToasts';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface ControlledHostLink extends HostLink {
  readonly sent: IntentRequest[];
  emit(frame: HostToWebFrame): void;
  setReplyHandler(handler: ((req: IntentRequest) => IntentReply | null | undefined) | null): void;
}

function createControlledHostLink(): ControlledHostLink {
  const listeners = new Set<(frame: HostToWebFrame) => void>();
  const sent: IntentRequest[] = [];
  let replyHandler: ((req: IntentRequest) => IntentReply | null | undefined) | null = null;

  const emit = (frame: HostToWebFrame) => {
    for (const listener of listeners) {
      listener(frame);
    }
  };

  const course: Course = {
    id: 'course_1',
    title: 'Algorithms',
    colorHex: '#2563EB',
    glossaryHint: 'Dijkstra',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };

  const lecture: Lecture = {
    id: 'lec_1',
    courseId: 'course_1',
    title: 'Shortest Paths',
    startedAt: 1_700_000_100_000,
    endedAt: 1_700_000_200_000,
    durationMs: 100_000,
    audioPath: '',
    status: 'COMPLETED',
  };

  const block: NoteBlock = {
    id: 'blk_1',
    lectureId: 'lec_1',
    sortKey: 'a0',
    type: 'paragraph',
    contentMd: 'Dijkstra computes shortest paths on graphs with non-negative weights.',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 5000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_105_000,
  };

  return {
    sent,
    emit,
    setReplyHandler(handler) {
      replyHandler = handler;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send(frame) {
      sent.push(frame);
      if (frame.op === 'notebook.ready') {
        emit({
          frame: 'state_patch',
          domain: 'vault',
          generation: 1,
          kind: 'reset',
          patch: {
            ...INITIAL_VAULT_PROJECTION,
            capabilities: {
              ...INITIAL_VAULT_PROJECTION.capabilities,
              assistantAvailable: true,
            },
          },
        });
        emit({
          frame: 'state_patch',
          domain: 'capture',
          generation: 1,
          kind: 'reset',
          patch: INITIAL_CAPTURE_PROJECTION,
        });
        emit({
          frame: 'state_patch',
          domain: 'playback',
          generation: 1,
          kind: 'reset',
          patch: INITIAL_PLAYBACK_PROJECTION,
        });
        emit({
          frame: 'state_patch',
          domain: 'notebook',
          generation: 1,
          kind: 'reset',
          patch: {
            ...INITIAL_DOCUMENT_PROJECTION,
            courses: [course],
            activeCourseId: course.id,
            lectures: [lecture],
            activeLectureId: lecture.id,
            blocks: [block],
            revision: 1,
          },
        });
        emit({
          frame: 'intent_res',
          intentId: frame.intentId,
          ok: true,
        });
        return;
      }

      const customReply = replyHandler?.(frame);
      if (customReply) {
        emit(customReply);
      }
    },
  };
}

let container: HTMLElement | null = null;
let root: Root | null = null;
let runtime: HostRuntime | null = null;

function mountControlledShell(): {
  el: HTMLElement;
  runtime: HostRuntime;
  link: ControlledHostLink;
} {
  const link = createControlledHostLink();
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

function installMatchMediaStub(minWidth = 960): void {
  const noop = () => vi.fn();
  const stub = (query: string) => ({
    matches: query.includes(`min-width: ${minWidth}px`),
    media: query,
    onchange: null,
    addListener: noop(),
    removeListener: noop(),
    addEventListener: noop(),
    removeEventListener: noop(),
    dispatchEvent: noop(),
  });
  Object.defineProperty(window, 'matchMedia', { writable: true, value: vi.fn(stub) });
}

function emitIntentError(
  link: ReturnType<typeof mountControlledShell>['link'],
  intentId: string,
  code: 'NETWORK_ERROR' | 'INTERNAL_ERROR',
  userMessage: string,
): void {
  link.emit({ frame: 'intent_res', intentId, ok: false, error: { code, userMessage } });
}

async function runLectureMenuAction(el: HTMLElement, actionLabel: string): Promise<void> {
  const menuTrigger = el.querySelector<HTMLButtonElement>(
    'button[aria-label="Lecture options for Shortest Paths"]',
  );
  expect(menuTrigger).not.toBeNull();
  act(() => {
    menuTrigger!.click();
  });
  const actionBtn = Array.from(document.body.querySelectorAll('button')).find(
    (btn) => btn.textContent?.trim() === actionLabel,
  );
  expect(actionBtn).toBeDefined();
  await act(async () => {
    actionBtn!.click();
    await Promise.resolve();
  });
}

function mockAssistantActionError(
  link: ReturnType<typeof mountControlledShell>['link'],
  action: 'polish' | 'rebuild',
  code: 'NETWORK_ERROR' | 'INTERNAL_ERROR',
  userMessage: string,
): void {
  link.setReplyHandler((req) =>
    req.op === 'notebook.runAssistant' && req.payload.action === action
      ? { frame: 'intent_res', intentId: req.intentId, ok: false, error: { code, userMessage } }
      : null,
  );
}

beforeEach(() => {
  installMatchMediaStub();
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  runtime?.dispose();
  runtime = null;
  container?.remove();
  container = null;
  document.body.replaceChildren();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('plainErrors allowlist & UX lexicon compliance', () => {
  const NEW_PLAIN_ERRORS = [
    'Usage limit reached for this note mode. Switch modes or try again later.',
    'Could not polish notes right now.',
    'Could not rebuild notes right now.',
    'Cannot rebuild while capture or review is running.',
    'No saved audio found for this lecture.',
    'Recorded audio is too short to rebuild notes.',
    'No clear speech detected in the saved recording.',
    'Allow microphone access to start recording.',
    'Allow microphone access in your browser to start recording.',
    'Microphone access is not available in this browser.',
    'Screen and tab audio sharing is not available in this browser.',
    'Share a browser tab with audio enabled to capture your meeting.',
    'No screen was selected. Choose a browser tab or screen with audio enabled to record your meeting.',
    'Firefox cannot share browser tab audio. Record with your microphone over speakers, or use Chrome, Edge, or the Keyleaf desktop app.',
    'Safari cannot share browser tab audio. Record with your microphone over speakers, or use Chrome, Edge, or the Keyleaf desktop app.',
    'Recording is already in progress.',
    'Cannot start recording while rebuilding notes.',
    'Cannot continue recording while rebuilding notes.',
    'Recording session was cancelled before capture started.',
    'Selected audio source is not available.',
    'No active recording matches this session.',
    'Could not start recording right now.',
    'Could not start recording on this device.',
    'Could not stop recording on this device.',
    'Could not continue this lecture right now.',
    'Could not finish this lecture right now.',
    'Session could not be found.',
    'That session could not be found.',
    'That course could not be found.',
    'Allow microphone and audio access in Windows Privacy settings, then try again.',
    'The selected audio device was disconnected. Choose another audio source and try again.',
    'Audio capture is currently unavailable on this device. Choose another source or try again.',
    'Per-process application capture requires a newer version of Windows.',
    'Allow System Audio Recording for Keyleaf in System Settings, then try again.',
    'Could not capture audio from the selected source. Please try again.',
  ] as const;

  const UX_MATRIX_STRINGS = [
    ...NEW_PLAIN_ERRORS,
    'Live notes paused',
    'Could not update live notes',
    'Could not polish notes',
    'Could not rebuild notes',
    'Settings',
    'Invalid access key.',
    'Access denied. Check your access key.',
    'Selected note mode was not found on the server.',
    'Server is busy right now. Please try again shortly.',
    'Server had a temporary problem. Please try again.',
    'Server took too long to respond.',
    'Server returned an unexpected response.',
    'Could not reach server. Check the server address or Wi-Fi.',
  ] as const;

  it('passes every new plain error string through sanitizePlainError verbatim', () => {
    for (const msg of NEW_PLAIN_ERRORS) {
      expect(sanitizePlainError(msg)).toBe(msg);
    }
  });

  it('keeps all new error copy and toast titles free of emojis and banned UX jargon', () => {
    const emojiRegex = new RegExp(
      uxRulesJson.bannedEmoji.source,
      uxRulesJson.bannedEmoji.flags.replace(/g/g, ''),
    );
    const bannedRules = uxRulesJson.bannedJargon.map((entry) => ({
      term: entry.term,
      pattern: new RegExp(entry.source, entry.flags.replace(/g/g, '')),
    }));

    for (const text of UX_MATRIX_STRINGS) {
      expect(emojiRegex.test(text), `Emoji found in "${text}"`).toBe(false);
      for (const rule of bannedRules) {
        expect(
          rule.pattern.test(text),
          `Banned jargon "${rule.term}" matched "${text}"`,
        ).toBe(false);
      }
    }
  });

  it('matches invalid-key errors linearly regardless of word order, case, or newlines without ReDoS', () => {
    expect(sanitizePlainError('Invalid API key provided')).toBe('Invalid access key.');
    expect(sanitizePlainError('The provided API KEY is INVALID')).toBe('Invalid access key.');
    expect(sanitizePlainError('Error: INVALID\nserver KEY rejected')).toBe('Invalid access key.');

    // Only one of the two tokens must not trigger the auth error message
    expect(sanitizePlainError('Invalid request payload')).toBe(
      'Could not reach server. Check the address or Wi-Fi.',
    );
    expect(sanitizePlainError('Missing key in response')).toBe(
      'Could not reach server. Check the address or Wi-Fi.',
    );

    // Pathological repeated "invalid" without "key" used to backtrack O(n^2) on /invalid.*key/
    const pathological = 'invalid '.repeat(12_000);
    const start = performance.now();
    const result = sanitizePlainError(pathological);
    const elapsedMs = performance.now() - start;

    expect(result).toBe('Could not reach server. Check the address or Wi-Fi.');
    expect(elapsedMs).toBeLessThan(100);
  });
});

describe('WorkspaceShell host notice toasts', () => {
  it('surfaces paused capture_notice_* with Settings action, opens Settings on click, and dismisses the notice', () => {
    const { el, runtime: rt, link } = mountControlledShell();

    act(() => {
      link.emit({
        frame: 'intent_res',
        intentId: 'capture_notice_1',
        ok: false,
        error: {
          code: 'NETWORK_ERROR',
          userMessage: 'Usage limit reached for this note mode. Switch modes or try again later.',
        },
      });
    });

    const toast = el.querySelector('[data-toast-id="live-ai-notice"]') as HTMLElement | null;
    expect(toast).not.toBeNull();
    expect(toast?.getAttribute('data-toast-kind')).toBe('error');
    expect(toast?.textContent).toContain('Live notes paused');
    expect(toast?.textContent).toContain(
      'Usage limit reached for this note mode. Switch modes or try again later.',
    );

    const settingsBtn = Array.from(toast!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Settings',
    );
    expect(settingsBtn).toBeDefined();
    expect(rt.read().notices).toHaveLength(0);

    act(() => {
      settingsBtn!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Server Address');
  });

  it('maps auth/forbidden/missing-mode paused notices to Live notes paused with Settings and replaces without stacking', () => {
    const { el, runtime: rt, link } = mountControlledShell();
    const pausedMessages = [
      'Invalid access key.',
      'Access denied. Check your access key.',
      'Selected note mode was not found on the server.',
    ];

    pausedMessages.forEach((userMessage, index) => {
      act(() => {
        link.emit({
          frame: 'intent_res',
          intentId: `capture_notice_${index + 10}`,
          ok: false,
          error: {
            code: 'NETWORK_ERROR',
            userMessage,
          },
        });
      });

      const toasts = el.querySelectorAll('[data-toast-id="live-ai-notice"]');
      expect(toasts).toHaveLength(1);
      expect(toasts[0]?.textContent).toContain('Live notes paused');
      expect(toasts[0]?.textContent).toContain(userMessage);
      const settingsBtn = Array.from(toasts[0]!.querySelectorAll('button')).find(
        (btn) => btn.textContent?.trim() === 'Settings',
      );
      expect(settingsBtn).toBeDefined();
      expect(rt.read().notices).toHaveLength(0);
    });
  });

  it('surfaces transient capture_notice_* with Could not update live notes and no Settings action', () => {
    const { el, runtime: rt, link } = mountControlledShell();
    const transientMessages = [
      'Server is busy right now. Please try again shortly.',
      'Server had a temporary problem. Please try again.',
      'Server took too long to respond.',
      'Server returned an unexpected response.',
      'Could not reach server. Check the server address or Wi-Fi.',
    ];

    transientMessages.forEach((userMessage, index) => {
      act(() => {
        link.emit({
          frame: 'intent_res',
          intentId: `capture_notice_transient_${index}`,
          ok: false,
          error: {
            code: 'NETWORK_ERROR',
            userMessage,
          },
        });
      });

      const toast = el.querySelector('[data-toast-id="live-ai-notice"]') as HTMLElement | null;
      expect(toast).not.toBeNull();
      expect(toast?.getAttribute('data-toast-kind')).toBe('error');
      expect(toast?.textContent).toContain('Could not update live notes');
      expect(toast?.textContent).toContain(userMessage);
      const settingsBtn = Array.from(toast!.querySelectorAll('button')).find(
        (btn) => btn.textContent?.trim() === 'Settings',
      );
      expect(settingsBtn).toBeUndefined();
      expect(rt.read().notices).toHaveLength(0);
    });
  });

  it('ignores non-capture_notice_ notices so ask and exportMarkdown errors are never double-toasted', () => {
    const { el, runtime: rt, link } = mountControlledShell();

    act(() => {
      emitIntentError(
        link,
        'op_ask_99',
        'NETWORK_ERROR',
        'Server is busy right now. Please try again shortly.',
      );
      emitIntentError(
        link,
        'op_export_100',
        'INTERNAL_ERROR',
        'Could not save note file. Please try again.',
      );
    });

    expect(el.querySelector('[data-toast-id="live-ai-notice"]')).toBeNull();
    expect(el.querySelector('[data-testid="toast-viewport"]')).toBeNull();
    expect(rt.read().notices).toHaveLength(2);
  });

  it('sanitizes raw technical capture_notice_* errors before matching paused vs transient titles', () => {
    const { el, runtime: rt, link } = mountControlledShell();

    act(() => {
      link.emit({
        frame: 'intent_res',
        intentId: 'capture_notice_raw_401',
        ok: false,
        error: {
          code: 'NETWORK_ERROR',
          userMessage: 'HTTP 401 Unauthorized: invalid bearer token',
        },
      });
    });

    const toast = el.querySelector('[data-toast-id="live-ai-notice"]') as HTMLElement | null;
    expect(toast).not.toBeNull();
    expect(toast?.textContent).toContain('Live notes paused');
    expect(toast?.textContent).toContain('Invalid access key.');
    expect(
      Array.from(toast!.querySelectorAll('button')).find(
        (btn) => btn.textContent?.trim() === 'Settings',
      ),
    ).toBeDefined();
    expect(rt.read().notices).toHaveLength(0);
  });

  it('does not show an error toast when polish or rebuild succeeds', async () => {
    const { el, link } = mountControlledShell();
    link.setReplyHandler((req) => {
      if (
        req.op === 'notebook.runAssistant' &&
        (req.payload.action === 'polish' || req.payload.action === 'rebuild')
      ) {
        return {
          frame: 'intent_res',
          intentId: req.intentId,
          ok: true,
          data: { updated: true },
        };
      }
      return null;
    });

    const optionsBtn = el.querySelector(
      'button[aria-label="Lecture options for Shortest Paths"]',
    ) as HTMLButtonElement | null;
    act(() => {
      optionsBtn!.click();
    });

    const polishBtn = Array.from(document.body.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Polish Notes',
    );
    const rebuildBtn = Array.from(document.body.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Rebuild from Audio',
    );

    await act(async () => {
      polishBtn!.click();
      await Promise.resolve();
    });
    await act(async () => {
      rebuildBtn!.click();
      await Promise.resolve();
    });

    expect(el.querySelectorAll('[data-toast-kind="error"]')).toHaveLength(0);
  });

  it('shows an error toast when polish returns ok: false without duplicating a live-ai-notice toast', async () => {
    const { el, link } = mountControlledShell();
    mockAssistantActionError(
      link,
      'polish',
      'NETWORK_ERROR',
      'Usage limit reached for this note mode. Switch modes or try again later.',
    );

    await runLectureMenuAction(el, 'Polish Notes');

    const toasts = el.querySelectorAll('[data-toast-kind="error"]');
    expect(toasts).toHaveLength(1);
    expect(el.querySelector('[data-toast-id="live-ai-notice"]')).toBeNull();
    expect(toasts[0]?.textContent).toContain('Could not polish notes');
    expect(toasts[0]?.textContent).toContain(
      'Usage limit reached for this note mode. Switch modes or try again later.',
    );
  });

  it('falls back to Could not polish notes right now. on raw technical polish errors', async () => {
    const { el, link } = mountControlledShell();
    mockAssistantActionError(link, 'polish', 'INTERNAL_ERROR', 'HTTP 500 Internal Server Error');

    await runLectureMenuAction(el, 'Polish Notes');

    const toasts = el.querySelectorAll('[data-toast-kind="error"]');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.textContent).toContain('Could not polish notes');
    expect(toasts[0]?.textContent).toContain('Could not polish notes right now.');
  });

  it('shows an error toast when rebuild returns ok: false with specific plain error and fallback', async () => {
    const { el, link } = mountControlledShell();
    let rebuildAttempt = 0;
    link.setReplyHandler((req) => {
      if (req.op === 'notebook.runAssistant' && req.payload.action === 'rebuild') {
        rebuildAttempt += 1;
        return {
          frame: 'intent_res',
          intentId: req.intentId,
          ok: false,
          error: {
            code: rebuildAttempt === 1 ? 'NOT_FOUND' : 'INTERNAL_ERROR',
            userMessage:
              rebuildAttempt === 1
                ? 'No saved audio found for this lecture.'
                : 'Unexpected stack exception at rebuild',
          },
        };
      }
      return null;
    });

    const optionsBtn = el.querySelector(
      'button[aria-label="Lecture options for Shortest Paths"]',
    ) as HTMLButtonElement | null;
    act(() => {
      optionsBtn!.click();
    });

    const rebuildBtn = Array.from(document.body.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Rebuild from Audio',
    );
    expect(rebuildBtn).toBeDefined();

    await act(async () => {
      rebuildBtn!.click();
      await Promise.resolve();
    });

    let toasts = el.querySelectorAll('[data-toast-kind="error"]');
    expect(toasts).toHaveLength(1);
    expect(el.querySelector('[data-toast-id="live-ai-notice"]')).toBeNull();
    expect(toasts[0]?.textContent).toContain('Could not rebuild notes');
    expect(toasts[0]?.textContent).toContain('No saved audio found for this lecture.');

    await act(async () => {
      rebuildBtn!.click();
      await Promise.resolve();
    });

    toasts = el.querySelectorAll('[data-toast-kind="error"]');
    expect(toasts).toHaveLength(2);
    expect(toasts[1]?.textContent).toContain('Could not rebuild notes');
    expect(toasts[1]?.textContent).toContain('Could not rebuild notes right now.');
  });

  it('keeps a paused notice with Settings action when a trailing transient notice arrives in the same batch', () => {
    const { el, runtime: rt, link } = mountControlledShell();

    act(() => {
      emitIntentError(link, 'capture_notice_paused_first', 'NETWORK_ERROR', 'Invalid access key.');
      emitIntentError(
        link,
        'capture_notice_transient_second',
        'NETWORK_ERROR',
        'Server is busy right now. Please try again shortly.',
      );
    });

    const toasts = el.querySelectorAll('[data-toast-id="live-ai-notice"]');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.textContent).toContain('Live notes paused');
    expect(toasts[0]?.textContent).toContain('Invalid access key.');
    const settingsBtn = Array.from(toasts[0]!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Settings',
    );
    expect(settingsBtn).toBeDefined();
    expect(rt.read().notices).toHaveLength(0);
  });
});

describe('useHostNoticeToasts dedup and same-batch priority', () => {
  function makeCaptureNotice(id: string, message: string): HostNotice {
    return {
      id,
      intentId: `capture_notice_${id}`,
      kind: 'error',
      code: 'NETWORK_ERROR',
      message,
      createdAt: 1_700_000_000_000,
    };
  }

  it('deduplicates already-seen notice IDs across StrictMode double-effects and async dismissNotice', () => {
    const pushToast = vi.fn(() => 'live-ai-notice');
    const dismissNotice = vi.fn();
    const onOpenSettings = vi.fn();

    function Harness({ notices }: { notices: readonly HostNotice[] }) {
      useHostNoticeToasts({ notices, dismissNotice, pushToast, onOpenSettings });
      return null;
    }

    const first = makeCaptureNotice('n_1', 'Server is busy right now. Please try again shortly.');
    const second = makeCaptureNotice('n_2', 'Server took too long to respond.');

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // StrictMode mounts, cleans up, and re-runs effects with the same stale notices closure
    act(() => {
      root!.render(
        <StrictMode>
          <Harness notices={[first]} />
        </StrictMode>,
      );
    });

    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(dismissNotice).toHaveBeenCalledTimes(1);
    expect(dismissNotice).toHaveBeenCalledWith('n_1');

    // Simulate async dismissNotice: n_1 is still present when n_2 arrives
    act(() => {
      root!.render(
        <StrictMode>
          <Harness notices={[first, second]} />
        </StrictMode>,
      );
    });

    expect(pushToast).toHaveBeenCalledTimes(2);
    expect(pushToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'live-ai-notice',
        title: 'Could not update live notes',
        description: 'Server took too long to respond.',
      }),
    );
    expect(dismissNotice).toHaveBeenCalledTimes(2);
    expect(dismissNotice).toHaveBeenLastCalledWith('n_2');
  });

  it('selects paused over transient within one batch and latest among equal priority while dismissing all new notices', () => {
    const pushToast = vi.fn<(input: ToastInput) => string>(() => 'live-ai-notice');
    const dismissNotice = vi.fn<(id: string) => void>();
    const onOpenSettings = vi.fn<() => void>();

    function Harness({ notices }: { notices: readonly HostNotice[] }) {
      useHostNoticeToasts({ notices, dismissNotice, pushToast, onOpenSettings });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // Multiple paused + trailing transient: latest paused wins
    act(() => {
      root!.render(
        <Harness
          notices={[
            makeCaptureNotice('p1', 'Invalid access key.'),
            makeCaptureNotice('t1', 'Server is busy right now. Please try again shortly.'),
            makeCaptureNotice('p2', 'Selected note mode was not found on the server.'),
            makeCaptureNotice('t2', 'Server took too long to respond.'),
          ]}
        />,
      );
    });

    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'live-ai-notice',
        kind: 'error',
        title: 'Live notes paused',
        description: 'Selected note mode was not found on the server.',
        action: expect.objectContaining({ label: 'Settings' }),
      }),
    );
    expect(dismissNotice.mock.calls.map(([id]) => id)).toEqual(['p1', 't1', 'p2', 't2']);

    // Multiple transient only: latest transient wins without Settings action
    act(() => {
      root!.render(
        <Harness
          notices={[
            makeCaptureNotice('t3', 'Server is busy right now. Please try again shortly.'),
            makeCaptureNotice('t4', 'Server had a temporary problem. Please try again.'),
          ]}
        />,
      );
    });

    expect(pushToast).toHaveBeenCalledTimes(2);
    const secondCall = pushToast.mock.calls[1]![0];
    expect(secondCall.id).toBe('live-ai-notice');
    expect(secondCall.title).toBe('Could not update live notes');
    expect(secondCall.description).toBe('Server had a temporary problem. Please try again.');
    expect(secondCall.action).toBeUndefined();
    expect(dismissNotice.mock.calls.slice(4).map(([id]) => id)).toEqual(['t3', 't4']);
  });

  it('bounds seenIdsRef to 200 entries by evicting the oldest seen notice ID', () => {
    const pushToast = vi.fn(() => 'live-ai-notice');
    const dismissNotice = vi.fn();
    const onOpenSettings = vi.fn();

    function Harness({ notices }: { notices: readonly HostNotice[] }) {
      useHostNoticeToasts({ notices, dismissNotice, pushToast, onOpenSettings });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const oldest = makeCaptureNotice('cap_0', 'Server is busy right now. Please try again shortly.');
    act(() => {
      root!.render(<Harness notices={[oldest]} />);
    });
    expect(pushToast).toHaveBeenCalledTimes(1);

    // Push 199 more unique IDs -> cap_0 is still the 200th entry and stays deduped
    const next199 = Array.from({ length: 199 }, (_, i) =>
      makeCaptureNotice(`cap_${i + 1}`, 'Server took too long to respond.'),
    );
    act(() => {
      root!.render(<Harness notices={next199} />);
    });
    expect(pushToast).toHaveBeenCalledTimes(2);

    act(() => {
      root!.render(<Harness notices={[oldest]} />);
    });
    expect(pushToast).toHaveBeenCalledTimes(2);

    // One more unique ID pushes seen size past 200 and evicts cap_0
    act(() => {
      root!.render(
        <Harness
          notices={[makeCaptureNotice('cap_200', 'Server had a temporary problem. Please try again.')]}
        />,
      );
    });
    expect(pushToast).toHaveBeenCalledTimes(3);

    act(() => {
      root!.render(<Harness notices={[oldest]} />);
    });
    expect(pushToast).toHaveBeenCalledTimes(4);
  });
});

describe('useDocumentFacet().runAssistant timeout policy', () => {
  it('submits polish/rebuild with 180_000ms, ask with 95_000ms, and keeps default 30_000ms for clearQa', async () => {
    vi.useFakeTimers();
    const link = createControlledHostLink();
    runtime = createHostRuntime(link);
    runtime.start();

    const submitSpy = vi.spyOn(runtime, 'submit');
    let capturedFacet: DocumentFacet | null = null;

    function Probe() {
      capturedFacet = useDocumentFacet();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <HostRuntimeProvider runtime={runtime!}>
          <Probe />
        </HostRuntimeProvider>,
      );
    });

    expect(capturedFacet).not.toBeNull();

    // 1. polish survives past 30s and times out only at 180s
    let polishResolved: IntentReply | null = null;
    const polishPromise = capturedFacet!
      .runAssistant({ action: 'polish', lectureId: 'lec_1' })
      .then((reply) => {
        polishResolved = reply;
        return reply;
      });

    expect(submitSpy).toHaveBeenLastCalledWith(
      'notebook.runAssistant',
      { action: 'polish', lectureId: 'lec_1' },
      { timeoutMs: 180_000 },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(179_000);
    });
    expect(polishResolved).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    const polishReply = await polishPromise;
    expect(polishReply.ok).toBe(false);

    // 2. rebuild survives past 30s and resolves cleanly if reply arrives at 90s
    const rebuildPromise = capturedFacet!.runAssistant({
      action: 'rebuild',
      lectureId: 'lec_1',
    });
    expect(submitSpy).toHaveBeenLastCalledWith(
      'notebook.runAssistant',
      { action: 'rebuild', lectureId: 'lec_1' },
      { timeoutMs: 180_000 },
    );

    const rebuildReq = link.sent.findLast(
      (req) => req.op === 'notebook.runAssistant' && req.payload.action === 'rebuild',
    );
    expect(rebuildReq).toBeDefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
      link.emit({
        frame: 'intent_res',
        intentId: rebuildReq!.intentId,
        ok: true,
        data: { updated: true },
      });
    });
    const rebuildReply = await rebuildPromise;
    expect(rebuildReply.ok).toBe(true);

    // 3. ask uses 95_000ms timeout (PcAiClient.ask.totalMs = 90_000 + 5s headroom)
    let askResolved: IntentReply | null = null;
    const askPromise = capturedFacet!
      .runAssistant({
        action: 'ask',
        lectureId: 'lec_1',
        question: 'Summarize Dijkstra',
      })
      .then((reply) => {
        askResolved = reply;
        return reply;
      });
    expect(submitSpy).toHaveBeenLastCalledWith(
      'notebook.runAssistant',
      { action: 'ask', lectureId: 'lec_1', question: 'Summarize Dijkstra' },
      { timeoutMs: 95_000 },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(94_000);
    });
    expect(askResolved).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    const askReply = await askPromise;
    expect(askReply.ok).toBe(false);

    // 4. local assistant actions (e.g. clearQa) retain default 30_000ms timeout without override
    const clearQaPromise = capturedFacet!.runAssistant({
      action: 'clearQa',
      lectureId: 'lec_1',
    });
    expect(submitSpy).toHaveBeenLastCalledWith('notebook.runAssistant', {
      action: 'clearQa',
      lectureId: 'lec_1',
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    const clearQaReply = await clearQaPromise;
    expect(clearQaReply.ok).toBe(false);
  });
});
