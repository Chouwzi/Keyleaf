// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import uxRules from '../../../contracts/lexicon/ux-rules.json';
import { ANDROID_HOST_LINK_GLOBAL, AndroidHostLink } from './androidHostLink';
import {
  createIntentRequest,
  type HostToWebFrame,
  type IntentReply,
  type IntentRequest,
} from './hostLink';
import { createDefaultHostLink, createDefaultHostRuntime, createHostRuntime } from './hostRuntime';
import { INITIAL_CAPTURE_PROJECTION, INITIAL_DOCUMENT_PROJECTION, INITIAL_VAULT_PROJECTION } from './projectionCore';
import { TAURI_INTERNALS_GLOBAL } from './tauriHostLink';
import {
  WEBKIT_HOST_LINK_HANDLER_NAME,
  WEBKIT_HOST_LINK_RECEIVE_GLOBAL,
  WebKitHostLink,
  hasWebKitHostLink,
  type WebKitScriptMessageHandler,
} from './index';

function assertCleanUserMessage(message: string): void {
  expect(message.trim().length).toBeGreaterThan(0);
  const emojiRe = new RegExp(uxRules.bannedEmoji.source, uxRules.bannedEmoji.flags);
  expect(emojiRe.test(message), `Message must not contain emojis: ${message}`).toBe(false);
  for (const rule of uxRules.bannedJargon) {
    const jargonRe = new RegExp(rule.source, rule.flags);
    expect(jargonRe.test(message), `Message matched banned jargon "${rule.term}": ${message}`).toBe(false);
  }
}

function clearHostGlobals(): void {
  const rec = window as unknown as Record<string, unknown>;
  delete rec[ANDROID_HOST_LINK_GLOBAL];
  delete rec[TAURI_INTERNALS_GLOBAL];
  delete rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL];
  delete rec.webkit;
}

describe('WebKitHostLink', () => {
  afterEach(() => {
    clearHostGlobals();
    vi.restoreAllMocks();
  });

  it('detects WKScriptMessageHandlerWithReply at window.webkit.messageHandlers.keyleafHostLink.postMessage', () => {
    clearHostGlobals();
    expect(hasWebKitHostLink(window)).toBe(false);

    const rec = window as unknown as Record<string, unknown>;
    rec.webkit = {};
    expect(hasWebKitHostLink(window)).toBe(false);

    rec.webkit = { messageHandlers: { [WEBKIT_HOST_LINK_HANDLER_NAME]: {} } };
    expect(hasWebKitHostLink(window)).toBe(false);

    rec.webkit = {
      messageHandlers: {
        [WEBKIT_HOST_LINK_HANDLER_NAME]: { postMessage: vi.fn() },
      },
    };
    expect(hasWebKitHostLink(window)).toBe(true);
  });

  it('posts JSON IntentRequest with preserved handler `this` binding and dispatches validated Promise replies', async () => {
    const handler: WebKitScriptMessageHandler & { tag: string; seenThis: unknown[] } = {
      tag: 'ios-webkit-handler',
      seenThis: [],
      postMessage(this: unknown, raw: string) {
        handler.seenThis.push(this);
        const req = JSON.parse(raw) as IntentRequest;
        if (req.op === 'vault.setTheme') {
          return Promise.resolve(
            JSON.stringify({
              frame: 'intent_res',
              intentId: req.intentId,
              ok: true,
              data: { theme: 'dark' },
            }),
          );
        }
        if (req.op === 'notebook.search') {
          return Promise.resolve({
            frame: 'intent_res',
            intentId: req.intentId,
            ok: true,
            data: { query: 'fft', hits: [] },
          });
        }
        if (req.op === 'notebook.selectCourse') {
          // Mismatched intentId on direct postMessage reply must be dropped
          return Promise.resolve(
            JSON.stringify({
              frame: 'intent_res',
              intentId: 'op_ios_wrong_id',
              ok: true,
            }),
          );
        }
        return Promise.resolve('{invalid-reply-json');
      },
    };

    const rec = window as unknown as Record<string, unknown>;
    rec.webkit = { messageHandlers: { [WEBKIT_HOST_LINK_HANDLER_NAME]: handler } };

    const link = new WebKitHostLink({ targetWindow: window, autoSendReady: false });
    const received: HostToWebFrame[] = [];
    link.subscribe((frame) => received.push(frame));
    link.start();

    link.send(createIntentRequest('vault.setTheme', { theme: 'dark' }, 'op_ios_1'));
    link.send(createIntentRequest('notebook.search', { query: 'fft' }, 'op_ios_2'));
    link.send(createIntentRequest('notebook.selectCourse', { courseId: 'c_1' }, 'op_ios_mismatch'));
    link.send(createIntentRequest('notebook.saveAnchor', { lectureId: 'l_1', blockId: null }, 'op_ios_bad'));

    await vi.waitFor(() => {
      expect(received).toHaveLength(2);
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(handler.seenThis).toEqual([handler, handler, handler, handler]);
    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({
      frame: 'intent_res',
      intentId: 'op_ios_1',
      ok: true,
      data: { theme: 'dark' },
    });
    expect(received[1]).toEqual({
      frame: 'intent_res',
      intentId: 'op_ios_2',
      ok: true,
      data: { query: 'fft', hits: [] },
    });

    link.dispose();
  });

  it('converts WKScriptMessageHandlerWithReply rejections and sync throws into jargon-free INTERNAL_ERROR IntentReply', async () => {
    const secretMarker = 'cf-secret-token-xyz';
    let attempt = 0;
    const handler: WebKitScriptMessageHandler = {
      postMessage() {
        attempt += 1;
        if (attempt === 1) {
          return Promise.reject(
            new Error(`WebMessage Exception: Keychain SQLite Timeout ${secretMarker}`),
          );
        }
        throw new Error(`Sync WebKit bridge error ${secretMarker}`);
      },
    };

    const link = new WebKitHostLink({ targetWindow: window, handler, autoSendReady: false });
    const replies: IntentReply[] = [];
    link.subscribe((frame) => {
      if (frame.frame === 'intent_res') replies.push(frame);
    });
    link.start();

    link.send(createIntentRequest('vault.reset', {}, 'op_ios_err_1'));
    link.send(createIntentRequest('vault.reset', {}, 'op_ios_err_2'));

    await vi.waitFor(() => {
      expect(replies).toHaveLength(2);
    });

    expect(replies.map((r) => r.intentId)).toEqual(['op_ios_err_1', 'op_ios_err_2']);
    for (const reply of replies) {
      expect(reply.ok).toBe(false);
      if (!reply.ok) {
        expect(reply.error.code).toBe('INTERNAL_ERROR');
        expect(reply.error.userMessage).not.toContain(secretMarker);
        assertCleanUserMessage(reply.error.userMessage);
      }
    }

    link.dispose();
  });

  it('receives StatePatch and TelemetryFrame via window.__keyleafWebKitHostLinkReceive and drops malformed frames', () => {
    const link = new WebKitHostLink({
      targetWindow: window,
      handler: { postMessage: vi.fn().mockResolvedValue(undefined) },
      autoSendReady: false,
    });
    const received: HostToWebFrame[] = [];
    link.subscribe((frame) => received.push(frame));
    link.start();

    const sink = (window as unknown as Record<string, unknown>)[
      WEBKIT_HOST_LINK_RECEIVE_GLOBAL
    ] as (raw: unknown) => void;
    expect(typeof sink).toBe('function');

    sink(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'vault',
        patch: { ...INITIAL_VAULT_PROJECTION, theme: 'dark', hasApiKey: true },
      }),
    );
    sink({
      frame: 'telemetry',
      kind: 'capture',
      payload: {
        lectureId: 'l_ios',
        captureState: 'RECORDING',
        elapsedMs: 3200,
        rmsDb: -18,
        pendingChunks: 0,
        isSilenced: false,
      },
    });
    sink(
      JSON.stringify({
        frame: 'telemetry',
        kind: 'caption',
        payload: {
          lectureId: 'l_ios',
          text: 'Phương trình vi phân tuyến tính',
          timestampMs: 3100,
          source: 'live_audio',
        },
      }),
    );

    // Malformed / disallowed frames must be dropped
    sink('{broken-json');
    sink(null);
    sink(123);
    sink({ frame: 'intent_req', intentId: 'op_1', domain: 'vault', op: 'vault.reset', payload: {} });
    sink({ frame: 'state_patch', kind: 'delta', generation: 1, domain: 'vault', patch: { apiKey: 'raw-secret' } });

    expect(received).toHaveLength(3);
    expect(received[0]).toMatchObject({ frame: 'state_patch', domain: 'vault' });
    expect(received[1]).toMatchObject({ frame: 'telemetry', kind: 'capture' });
    expect(received[2]).toMatchObject({ frame: 'telemetry', kind: 'caption' });

    link.dispose();
    expect((window as unknown as Record<string, unknown>)[WEBKIT_HOST_LINK_RECEIVE_GLOBAL]).toBeUndefined();
  });

  it('sends exactly one notebook.ready under DefaultHostRuntime and caps pendingOutbound at 256', () => {
    const posted: IntentRequest[] = [];
    const handler: WebKitScriptMessageHandler = {
      postMessage(raw: string) {
        posted.push(JSON.parse(raw) as IntentRequest);
        return Promise.resolve(undefined);
      },
    };

    const runtime = createHostRuntime(new WebKitHostLink({ targetWindow: window, handler }));
    runtime.start('blk_ios_7');

    const readyFrames = posted.filter((f) => f.op === 'notebook.ready');
    expect(readyFrames).toHaveLength(1);
    expect(readyFrames[0]?.payload).toEqual({ anchorBlockId: 'blk_ios_7' });
    runtime.dispose();

    // Queue cap 256 before start()
    const flushed: IntentRequest[] = [];
    const link = new WebKitHostLink({
      targetWindow: window,
      autoSendReady: false,
      handler: {
        postMessage(raw: string) {
          flushed.push(JSON.parse(raw) as IntentRequest);
          return Promise.resolve(undefined);
        },
      },
    });
    for (let i = 0; i < 270; i += 1) {
      link.send(createIntentRequest('notebook.search', { query: `ios_${i}` }, `op_${i}`));
    }
    link.start();
    expect(flushed).toHaveLength(256);
    expect(flushed[0]?.intentId).toBe('op_14');
    expect(flushed[255]?.intentId).toBe('op_269');
    link.dispose();
  });

  it('safely disposes without clobbering a newer instance sink and ignores stale replies after dispose()', async () => {
    let resolveStale!: (val: unknown) => void;
    const linkA = new WebKitHostLink({
      targetWindow: window,
      autoSendReady: false,
      handler: {
        postMessage: () =>
          new Promise<unknown>((resolve) => {
            resolveStale = resolve;
          }),
      },
    });
    const receivedA: HostToWebFrame[] = [];
    linkA.subscribe((f) => receivedA.push(f));
    linkA.start();
    linkA.send(createIntentRequest('vault.reset', {}, 'op_stale_ios'));

    // Newer instance B starts before A is disposed
    const linkB = new WebKitHostLink({
      targetWindow: window,
      autoSendReady: false,
      handler: { postMessage: vi.fn().mockResolvedValue(undefined) },
    });
    const receivedB: HostToWebFrame[] = [];
    linkB.subscribe((f) => receivedB.push(f));
    linkB.start();

    const sinkB = (window as unknown as Record<string, unknown>)[
      WEBKIT_HOST_LINK_RECEIVE_GLOBAL
    ] as (raw: unknown) => void;

    // Disposing A must NOT delete B's sink
    linkA.dispose();
    expect((window as unknown as Record<string, unknown>)[WEBKIT_HOST_LINK_RECEIVE_GLOBAL]).toBe(sinkB);

    // Late resolution for A must be ignored
    resolveStale(JSON.stringify({ frame: 'intent_res', intentId: 'op_stale_ios', ok: true }));
    await Promise.resolve();
    await Promise.resolve();
    expect(receivedA).toHaveLength(0);

    // B still receives frames normally
    sinkB(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'capture',
        patch: INITIAL_CAPTURE_PROJECTION,
      }),
    );
    expect(receivedB).toHaveLength(1);

    // Disposing B removes the global sink cleanly (does NOT resurrect disposed A's sink)
    linkB.dispose();
    expect((window as unknown as Record<string, unknown>)[WEBKIT_HOST_LINK_RECEIVE_GLOBAL]).toBeUndefined();
  });

  it('selects WebKitHostLink via createDefaultHostLink / createDefaultHostRuntime with Android > WebKit > Tauri priority', async () => {
    const rec = window as unknown as Record<string, unknown>;
    const posted: IntentRequest[] = [];
    rec[TAURI_INTERNALS_GLOBAL] = { invoke: vi.fn().mockResolvedValue(undefined) };
    rec.webkit = {
      messageHandlers: {
        [WEBKIT_HOST_LINK_HANDLER_NAME]: {
          postMessage(raw: string) {
            const req = JSON.parse(raw) as IntentRequest;
            posted.push(req);
            return Promise.resolve(JSON.stringify({ frame: 'intent_res', intentId: req.intentId, ok: true }));
          },
        },
      },
    };

    const link = createDefaultHostLink(window);
    expect(link).toBeInstanceOf(WebKitHostLink);

    const runtime = createDefaultHostRuntime(window);
    runtime.start();
    expect(posted.filter((r) => r.op === 'notebook.ready')).toHaveLength(1);

    const sink = rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL] as (raw: unknown) => void;
    sink(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'notebook',
        revision: 2,
        patch: { ...INITIAL_DOCUMENT_PROJECTION, revision: 2 },
      }),
    );
    expect(runtime.read().hydrated).toBe(true);
    runtime.dispose();

    // Priority check: Android takes precedence over WebKit
    rec[ANDROID_HOST_LINK_GLOBAL] = {
      postMessage: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    expect(createDefaultHostLink(window)).toBeInstanceOf(AndroidHostLink);
  });

  it('restores a pre-existing external receive handler on dispose(), ignores post-dispose sends, and recovers across remount', () => {
    const rec = window as unknown as Record<string, unknown>;
    const externalSink = vi.fn();
    rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL] = externalSink;

    const posted: IntentRequest[] = [];
    const link = new WebKitHostLink({
      targetWindow: window,
      initialAnchorBlockId: 'blk_ios_standalone',
      handler: {
        postMessage(raw: string) {
          posted.push(JSON.parse(raw) as IntentRequest);
          return Promise.resolve(undefined);
        },
      },
    });

    link.start();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ op: 'notebook.ready', payload: { anchorBlockId: 'blk_ios_standalone' } });

    link.dispose();
    expect(rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL]).toBe(externalSink);

    link.send(createIntentRequest('vault.reset', {}, 'op_ignored_ios'));
    expect(posted).toHaveLength(1);

    // Remount works cleanly
    const received: HostToWebFrame[] = [];
    link.start();
    link.subscribe((f) => received.push(f));
    const remountedSink = rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL] as (raw: unknown) => void;
    remountedSink({
      frame: 'telemetry',
      kind: 'playback',
      payload: { lectureId: 'l_1', positionMs: 500, durationMs: 5000, isPlaying: true, speed: 1 },
    });
    expect(received).toHaveLength(1);
    link.dispose();
    expect(rec[WEBKIT_HOST_LINK_RECEIVE_GLOBAL]).toBe(externalSink);
  });
});
