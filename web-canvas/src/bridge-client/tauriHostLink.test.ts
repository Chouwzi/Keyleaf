// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import uxRules from '../../../contracts/lexicon/ux-rules.json';
import { ANDROID_HOST_LINK_GLOBAL } from './androidHostLink';
import {
  createIntentRequest,
  type HostToWebFrame,
  type IntentReply,
  type IntentRequest,
} from './hostLink';
import { createDefaultHostLink, createDefaultHostRuntime, createHostRuntime } from './hostRuntime';
import { INITIAL_CAPTURE_PROJECTION, INITIAL_DOCUMENT_PROJECTION, INITIAL_VAULT_PROJECTION } from './projectionCore';
import {
  KEYLEAF_TAURI_HOST_GLOBAL,
  TAURI_HOST_FRAME_EVENT,
  TAURI_HOST_INTENT_COMMAND,
  TAURI_HOST_LINK_RECEIVE_GLOBAL,
  TAURI_INTERNALS_GLOBAL,
  TauriHostLink,
  hasTauriHostLink,
  type TauriEventPayload,
} from './index';
import { WEBKIT_HOST_LINK_HANDLER_NAME } from './webkitHostLink';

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
  delete rec[KEYLEAF_TAURI_HOST_GLOBAL];
  delete rec[TAURI_HOST_LINK_RECEIVE_GLOBAL];
  delete rec.__TAURI__;
  delete rec.webkit;
}

describe('TauriHostLink', () => {
  afterEach(() => {
    clearHostGlobals();
    vi.restoreAllMocks();
  });

  it('detects Tauri v2 IPC via __TAURI_INTERNALS__.invoke or __KEYLEAF_TAURI_HOST__.invoke', () => {
    clearHostGlobals();
    expect(hasTauriHostLink(window)).toBe(false);

    const rec = window as unknown as Record<string, unknown>;
    rec[TAURI_INTERNALS_GLOBAL] = { invoke: 'not-a-function' };
    expect(hasTauriHostLink(window)).toBe(false);

    rec[TAURI_INTERNALS_GLOBAL] = { invoke: vi.fn() };
    expect(hasTauriHostLink(window)).toBe(true);

    delete rec[TAURI_INTERNALS_GLOBAL];
    rec[KEYLEAF_TAURI_HOST_GLOBAL] = { invoke: vi.fn() };
    expect(hasTauriHostLink(window)).toBe(true);
  });

  it('invokes host_intent with serialized IntentRequest and dispatches validated IntentReply (string or object)', async () => {
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      expect(cmd).toBe(TAURI_HOST_INTENT_COMMAND);
      const parsed = JSON.parse(String(args?.frame ?? '{}')) as IntentRequest;
      if (parsed.op === 'vault.setTheme') {
        return JSON.stringify({
          frame: 'intent_res',
          intentId: parsed.intentId,
          ok: true,
          data: { theme: 'dark' },
        });
      }
      if (parsed.op === 'notebook.search') {
        return {
          frame: 'intent_res',
          intentId: parsed.intentId,
          ok: true,
          data: { hits: [] },
        };
      }
      if (parsed.op === 'notebook.selectCourse') {
        // Mismatched intentId on direct invoke reply must be dropped
        return JSON.stringify({
          frame: 'intent_res',
          intentId: 'op_other_mismatched',
          ok: true,
        });
      }
      return { bad: 'malformed-reply' };
    });

    const link = new TauriHostLink({ targetWindow: window, invoke, autoSendReady: false });
    const received: HostToWebFrame[] = [];
    link.subscribe((frame) => received.push(frame));
    link.start();

    link.send(createIntentRequest('vault.setTheme', { theme: 'dark' }, 'op_theme_1'));
    link.send(createIntentRequest('notebook.search', { query: 'dijkstra' }, 'op_search_1'));
    link.send(createIntentRequest('notebook.selectCourse', { courseId: 'c_1' }, 'op_mismatch_1'));
    link.send(createIntentRequest('notebook.saveAnchor', { lectureId: 'l_1', blockId: null }, 'op_bad_reply'));

    await vi.waitFor(() => {
      expect(received).toHaveLength(2);
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(invoke).toHaveBeenCalledTimes(4);
    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({
      frame: 'intent_res',
      intentId: 'op_theme_1',
      ok: true,
      data: { theme: 'dark' },
    });
    expect(received[1]).toEqual({
      frame: 'intent_res',
      intentId: 'op_search_1',
      ok: true,
      data: { hits: [] },
    });

    link.dispose();
  });

  it('converts invoke rejections and sync throws into jargon-free correlated INTERNAL_ERROR IntentReply without leaking internals', async () => {
    const secretMarker = 'sk-live-secret-99999';
    let callIdx = 0;
    const invoke = vi.fn((_cmd: string, _args?: Record<string, unknown>) => {
      callIdx += 1;
      if (callIdx === 1) {
        return Promise.reject(
          new Error(`SQLite WAL Exception stacktrace ${secretMarker} at desktop_core/src/router.rs:42`),
        );
      }
      throw new Error(`Sync panic JSON payload ${secretMarker}`);
    });

    const link = new TauriHostLink({ targetWindow: window, invoke, autoSendReady: false });
    const replies: IntentReply[] = [];
    link.subscribe((frame) => {
      if (frame.frame === 'intent_res') replies.push(frame);
    });
    link.start();

    link.send(createIntentRequest('vault.reset', {}, 'op_fail_async'));
    link.send(createIntentRequest('vault.reset', {}, 'op_fail_sync'));

    await vi.waitFor(() => {
      expect(replies).toHaveLength(2);
    });

    expect(replies.map((r) => r.intentId)).toEqual(['op_fail_async', 'op_fail_sync']);
    for (const reply of replies) {
      expect(reply.ok).toBe(false);
      if (!reply.ok) {
        expect(reply.error.code).toBe('INTERNAL_ERROR');
        expect(reply.error.userMessage).not.toContain(secretMarker);
        expect(reply.error.userMessage).not.toContain('router.rs');
        assertCleanUserMessage(reply.error.userMessage);
      }
    }

    link.dispose();
  });

  it('delivers inbound StatePatch, TelemetryFrame, and async IntentReply via event listener and channel callback while dropping malformed frames', async () => {
    let eventHandler: ((event: TauriEventPayload | unknown) => void) | null = null;
    const unlisten = vi.fn();
    const listen = vi.fn(async (eventName: string, handler: (event: TauriEventPayload | unknown) => void) => {
      expect(eventName).toBe(TAURI_HOST_FRAME_EVENT);
      eventHandler = handler;
      return unlisten;
    });

    const link = new TauriHostLink({
      targetWindow: window,
      invoke: vi.fn().mockResolvedValue(undefined),
      listen,
      autoSendReady: false,
    });
    const received: HostToWebFrame[] = [];
    link.subscribe((frame) => received.push(frame));
    link.start();

    await vi.waitFor(() => expect(eventHandler).not.toBeNull());

    // Valid Tauri envelope carrying JSON string StatePatch
    eventHandler!({
      event: TAURI_HOST_FRAME_EVENT,
      id: 1,
      payload: JSON.stringify({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'vault',
        patch: { ...INITIAL_VAULT_PROJECTION, theme: 'dark', hasApiKey: true },
      }),
    });

    // Valid Tauri envelope carrying parsed TelemetryFrame object
    eventHandler!({
      event: TAURI_HOST_FRAME_EVENT,
      id: 2,
      payload: {
        frame: 'telemetry',
        kind: 'capture',
        payload: {
          lectureId: 'l_1',
          captureState: 'RECORDING',
          elapsedMs: 1500,
          rmsDb: -22.5,
          pendingChunks: 1,
          isSilenced: false,
        },
      },
    });

    // Direct TelemetryFrame (must NOT have its inner .payload unwrapped as a Tauri envelope)
    eventHandler!({
      frame: 'telemetry',
      kind: 'playback',
      payload: {
        lectureId: 'l_1',
        positionMs: 4200,
        durationMs: 12000,
        isPlaying: true,
        speed: 1.25,
      },
    });

    // Channel callback push on window.__keyleafTauriHostLinkReceive
    const receiveGlobal = (window as unknown as Record<string, unknown>)[
      TAURI_HOST_LINK_RECEIVE_GLOBAL
    ] as (raw: unknown) => void;
    expect(typeof receiveGlobal).toBe('function');

    receiveGlobal(
      JSON.stringify({
        frame: 'intent_res',
        intentId: 'op_async_1',
        ok: true,
        data: { accepted: true },
      }),
    );

    // Malformed payloads must all be silently dropped
    eventHandler!({ payload: '{broken-json' });
    eventHandler!({ payload: { frame: 'intent_req', intentId: 'op_1', domain: 'vault', op: 'vault.reset', payload: {} } });
    eventHandler!({ payload: { frame: 'state_patch', kind: 'reset', generation: -1, domain: 'vault', patch: {} } });
    receiveGlobal('{invalid');
    receiveGlobal(null);
    receiveGlobal(42);
    receiveGlobal({ frame: 'telemetry', kind: 'unknown', payload: {} });

    expect(received).toHaveLength(4);
    expect(received[0]).toMatchObject({ frame: 'state_patch', domain: 'vault' });
    expect(received[1]).toMatchObject({ frame: 'telemetry', kind: 'capture' });
    expect(received[2]).toMatchObject({ frame: 'telemetry', kind: 'playback' });
    expect(received[3]).toMatchObject({ frame: 'intent_res', intentId: 'op_async_1', ok: true });

    link.dispose();
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect((window as unknown as Record<string, unknown>)[TAURI_HOST_LINK_RECEIVE_GLOBAL]).toBeUndefined();
  });

  it('sends exactly one notebook.ready when wrapped by DefaultHostRuntime and enforces bounded 256 pendingOutbound queue', async () => {
    const sentFrames: IntentRequest[] = [];
    const invoke = vi.fn(async (_cmd: string, args?: Record<string, unknown>) => {
      sentFrames.push(JSON.parse(String(args?.frame ?? '{}')) as IntentRequest);
      return undefined;
    });

    const runtime = createHostRuntime(new TauriHostLink({ targetWindow: window, invoke }));
    runtime.start('blk_anchor_42');

    const readyFrames = sentFrames.filter((f) => f.op === 'notebook.ready');
    expect(readyFrames).toHaveLength(1);
    expect(readyFrames[0]?.payload).toEqual({ anchorBlockId: 'blk_anchor_42' });
    runtime.dispose();

    // Bounded pendingOutbound (256) before start()
    const flushed: IntentRequest[] = [];
    const link = new TauriHostLink({
      targetWindow: window,
      autoSendReady: false,
      invoke: vi.fn(async (_cmd: string, args?: Record<string, unknown>) => {
        flushed.push(JSON.parse(String(args?.frame ?? '{}')) as IntentRequest);
        return undefined;
      }),
    });
    for (let i = 0; i < 270; i += 1) {
      link.send(createIntentRequest('notebook.search', { query: `q_${i}` }, `op_${i}`));
    }
    link.start();

    expect(flushed).toHaveLength(256);
    expect(flushed[0]?.intentId).toBe('op_14');
    expect(flushed[255]?.intentId).toBe('op_269');
    link.dispose();
  });

  it('detaches async listen unsubscribers, ignores stale in-flight replies, and never clobbers a newer instance sink on dispose()', async () => {
    // 1. Async listen resolves AFTER dispose() -> unlisten still called immediately
    let resolveListen!: (unlisten: () => void) => void;
    const lateUnlisten = vi.fn();
    const listen = vi.fn(
      () =>
        new Promise<() => void>((resolve) => {
          resolveListen = resolve;
        }),
    );

    // 2. In-flight invoke resolves AFTER dispose() -> must NOT dispatch to subscribers
    let resolveInvoke!: (val: unknown) => void;
    const invoke = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          resolveInvoke = resolve;
        }),
    );

    const linkA = new TauriHostLink({ targetWindow: window, invoke, listen, autoSendReady: false });
    const receivedA: HostToWebFrame[] = [];
    linkA.subscribe((f) => receivedA.push(f));
    linkA.start();

    linkA.send(createIntentRequest('vault.reset', {}, 'op_stale_1'));

    // Start newer instance B before disposing A
    const linkB = new TauriHostLink({
      targetWindow: window,
      invoke: vi.fn().mockResolvedValue(undefined),
      autoSendReady: false,
    });
    const receivedB: HostToWebFrame[] = [];
    linkB.subscribe((f) => receivedB.push(f));
    linkB.start();

    linkA.dispose();
    resolveListen(lateUnlisten);
    resolveInvoke(JSON.stringify({ frame: 'intent_res', intentId: 'op_stale_1', ok: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(lateUnlisten).toHaveBeenCalledTimes(1);
    expect(receivedA).toHaveLength(0);

    // Instance B still owns window.__keyleafTauriHostLinkReceive
    const sink = (window as unknown as Record<string, unknown>)[
      TAURI_HOST_LINK_RECEIVE_GLOBAL
    ] as (raw: unknown) => void;
    expect(typeof sink).toBe('function');
    sink(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'capture',
        patch: INITIAL_CAPTURE_PROJECTION,
      }),
    );
    expect(receivedB).toHaveLength(1);

    linkB.dispose();
    expect((window as unknown as Record<string, unknown>)[TAURI_HOST_LINK_RECEIVE_GLOBAL]).toBeUndefined();
  });

  it('selects TauriHostLink via createDefaultHostLink / createDefaultHostRuntime when __TAURI_INTERNALS__ is present and yields to Android/WebKit', async () => {
    const rec = window as unknown as Record<string, unknown>;
    const sent: IntentRequest[] = [];
    rec[TAURI_INTERNALS_GLOBAL] = {
      invoke: vi.fn(async (_cmd: string, args?: Record<string, unknown>) => {
        const req = JSON.parse(String(args?.frame ?? '{}')) as IntentRequest;
        sent.push(req);
        return JSON.stringify({ frame: 'intent_res', intentId: req.intentId, ok: true });
      }),
    };

    const link = createDefaultHostLink(window);
    expect(link).toBeInstanceOf(TauriHostLink);

    const runtime = createDefaultHostRuntime(window);
    runtime.start();
    expect(sent.filter((r) => r.op === 'notebook.ready')).toHaveLength(1);

    const receive = rec[TAURI_HOST_LINK_RECEIVE_GLOBAL] as (raw: unknown) => void;
    receive(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'notebook',
        revision: 1,
        patch: { ...INITIAL_DOCUMENT_PROJECTION, revision: 1 },
      }),
    );
    expect(runtime.read().hydrated).toBe(true);
    runtime.dispose();

    // Priority check: WebKit takes precedence over Tauri
    rec.webkit = {
      messageHandlers: {
        [WEBKIT_HOST_LINK_HANDLER_NAME]: { postMessage: vi.fn().mockResolvedValue(undefined) },
      },
    };
    expect(createDefaultHostLink(window)).not.toBeInstanceOf(TauriHostLink);
  });

  it('supports window.__TAURI__.event.listen, standalone autoSendReady, post-dispose no-op, and dispose() -> start() recovery', () => {
    const rec = window as unknown as Record<string, unknown>;
    const sent: IntentRequest[] = [];
    const unlisten = vi.fn();
    let eventHandler: ((e: unknown) => void) | null = null;

    rec[TAURI_INTERNALS_GLOBAL] = {
      invoke: vi.fn(async (_cmd: string, args?: Record<string, unknown>) => {
        sent.push(JSON.parse(String(args?.frame ?? '{}')) as IntentRequest);
        return undefined;
      }),
    };
    rec.__TAURI__ = {
      event: {
        listen: vi.fn((_name: string, handler: (e: unknown) => void) => {
          eventHandler = handler;
          return unlisten;
        }),
      },
    };

    const link = new TauriHostLink({ targetWindow: window, initialAnchorBlockId: 'blk_standalone' });
    link.start();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ op: 'notebook.ready', payload: { anchorBlockId: 'blk_standalone' } });

    link.dispose();
    expect(unlisten).toHaveBeenCalledTimes(1);

    // send() while disposed is a no-op
    link.send(createIntentRequest('vault.reset', {}, 'op_ignored_after_dispose'));
    expect(sent).toHaveLength(1);

    // Remount via start() re-attaches listener and receives frames cleanly
    const received: HostToWebFrame[] = [];
    link.start();
    link.subscribe((f) => received.push(f));
    eventHandler!({
      payload: JSON.stringify({
        frame: 'telemetry',
        kind: 'caption',
        payload: { lectureId: 'l_1', text: 'Recovered', timestampMs: 100, source: 'live_audio' },
      }),
    });
    expect(received).toHaveLength(1);
    link.dispose();
  });

  it('prevents stale async listen callbacks from double-delivering after dispose() -> start() remount', async () => {
    const handlers: Array<(e: unknown) => void> = [];
    const resolvers: Array<(u: () => void) => void> = [];
    const unlistens = [vi.fn(), vi.fn()];

    const listen = vi.fn((_event: string, handler: (e: unknown) => void) => {
      handlers.push(handler);
      return new Promise<() => void>((resolve) => {
        resolvers.push(resolve);
      });
    });

    const link = new TauriHostLink({
      targetWindow: window,
      invoke: vi.fn().mockResolvedValue(undefined),
      listen,
      autoSendReady: false,
    });

    link.start();
    link.dispose();
    // Remount before first async listen() resolves
    link.start();
    const received: HostToWebFrame[] = [];
    link.subscribe((f) => received.push(f));

    expect(handlers).toHaveLength(2);
    const framePayload = {
      payload: JSON.stringify({
        frame: 'telemetry',
        kind: 'caption',
        payload: { lectureId: 'l_1', text: 'Single delivery', timestampMs: 250, source: 'live_audio' },
      }),
    };

    // Firing BOTH old (stale) handler and active handler must deliver only once
    handlers[0]!(framePayload);
    handlers[1]!(framePayload);
    expect(received).toHaveLength(1);

    // Late resolution of first listen immediately invokes its unlisten
    resolvers[0]!(unlistens[0]!);
    resolvers[1]!(unlistens[1]!);
    await Promise.resolve();
    await Promise.resolve();
    expect(unlistens[0]).toHaveBeenCalledTimes(1);
    expect(unlistens[1]).not.toHaveBeenCalled();

    link.dispose();
    expect(unlistens[1]).toHaveBeenCalledTimes(1);
  });
});
