// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import uxRules from '../../../../contracts/lexicon/ux-rules.json';
import {
  createIntentRequest,
  type HostToWebFrame,
  type IntentReply,
  type IntentRequest,
} from '../hostLink';
import { createHostRuntime } from '../hostRuntime';
import { INITIAL_CAPTURE_PROJECTION, INITIAL_DOCUMENT_PROJECTION, INITIAL_VAULT_PROJECTION } from '../projectionCore';
import {
  getWorkerHostPort,
  hasWorkerHostLink,
  WORKER_HOST_LINK_RECEIVE_GLOBAL,
  WORKER_HOST_PORT_GLOBAL,
  WorkerHostLink,
  type WorkerMessagePortLike,
} from './workerHostLink';

function assertCleanUserMessage(message: string): void {
  expect(message.trim().length).toBeGreaterThan(0);
  const emojiRe = new RegExp(uxRules.bannedEmoji.source, uxRules.bannedEmoji.flags);
  expect(emojiRe.test(message), `Message must not contain emojis: ${message}`).toBe(false);
  for (const rule of uxRules.bannedJargon) {
    const jargonRe = new RegExp(rule.source, rule.flags);
    expect(jargonRe.test(message), `Message matched banned jargon "${rule.term}": ${message}`).toBe(
      false,
    );
  }
}

interface FakeMessagePortPair {
  clientPort: WorkerMessagePortLike & {
    readonly started: boolean;
    readonly closed: boolean;
    listenerCount(type: 'message' | 'messageerror'): number;
  };
  emitFromWorker(data: unknown): void;
  emitMessageError(): void;
  readonly postedToWorker: unknown[];
}

function createFakeMessagePortPair(options?: {
  onPostMessage?: (msg: unknown) => void;
}): FakeMessagePortPair {
  const messageListeners = new Set<(e: MessageEvent) => void>();
  const errorListeners = new Set<(e: MessageEvent) => void>();
  const postedToWorker: unknown[] = [];
  let started = false;
  let closed = false;

  const clientPort: FakeMessagePortPair['clientPort'] = {
    get started() {
      return started;
    },
    get closed() {
      return closed;
    },
    listenerCount(type) {
      return type === 'message' ? messageListeners.size : errorListeners.size;
    },
    postMessage(message: unknown) {
      postedToWorker.push(message);
      options?.onPostMessage?.(message);
    },
    addEventListener(type, listener) {
      if (type === 'message') messageListeners.add(listener);
      else errorListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'message') messageListeners.delete(listener);
      else errorListeners.delete(listener);
    },
    start() {
      started = true;
    },
    close() {
      closed = true;
    },
  };

  return {
    clientPort,
    postedToWorker,
    emitFromWorker(data: unknown) {
      const event = { data } as MessageEvent;
      for (const listener of Array.from(messageListeners)) {
        listener(event);
      }
    },
    emitMessageError() {
      const event = {} as MessageEvent;
      for (const listener of Array.from(errorListeners)) {
        listener(event);
      }
    },
  };
}

function clearWorkerGlobals(): void {
  const rec = window as unknown as Record<string, unknown>;
  delete rec[WORKER_HOST_PORT_GLOBAL];
  delete rec[WORKER_HOST_LINK_RECEIVE_GLOBAL];
}

describe('WorkerHostLink (Dedicated Worker MessagePort HostLink)', () => {
  afterEach(() => {
    clearWorkerGlobals();
    vi.restoreAllMocks();
  });

  it('detects global __keyleafWorkerHostPort cleanly', () => {
    clearWorkerGlobals();
    expect(hasWorkerHostLink(window)).toBe(false);
    expect(getWorkerHostPort(window)).toBeNull();

    const rec = window as unknown as Record<string, unknown>;
    rec[WORKER_HOST_PORT_GLOBAL] = { postMessage: vi.fn() };
    expect(hasWorkerHostLink(window)).toBe(false);

    const { clientPort } = createFakeMessagePortPair();
    rec[WORKER_HOST_PORT_GLOBAL] = clientPort;
    expect(hasWorkerHostLink(window)).toBe(true);
    expect(getWorkerHostPort(window)).toBe(clientPort);
  });

  it('correlates intentId replies strictly, delivers validated StatePatch & TelemetryFrame, and drops malformed/spoofed frames', () => {
    const pair = createFakeMessagePortPair();
    const link = new WorkerHostLink({
      targetWindow: window,
      port: pair.clientPort,
      autoSendReady: false,
    });
    const received: HostToWebFrame[] = [];
    link.subscribe((frame) => received.push(frame));
    link.start();

    expect(pair.clientPort.started).toBe(true);

    link.send(createIntentRequest('vault.setTheme', { theme: 'dark' }, 'op_theme_1'));
    expect(pair.postedToWorker).toHaveLength(1);
    expect(JSON.parse(String(pair.postedToWorker[0]))).toMatchObject({
      frame: 'intent_req',
      intentId: 'op_theme_1',
      op: 'vault.setTheme',
    });

    // Uncorrelated / spoofed intent_res MUST be dropped
    pair.emitFromWorker(
      JSON.stringify({ frame: 'intent_res', intentId: 'op_spoofed_999', ok: true }),
    );
    expect(received).toHaveLength(0);

    // Matching intent_res succeeds ONCE; duplicate replay is dropped!
    pair.emitFromWorker(
      JSON.stringify({
        frame: 'intent_res',
        intentId: 'op_theme_1',
        ok: true,
        data: { theme: 'dark' },
      }),
    );
    pair.emitFromWorker(
      JSON.stringify({
        frame: 'intent_res',
        intentId: 'op_theme_1',
        ok: true,
        data: { theme: 'light' },
      }),
    );
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      frame: 'intent_res',
      intentId: 'op_theme_1',
      ok: true,
      data: { theme: 'dark' },
    });

    // Valid StatePatch & TelemetryFrame pass through; malformed payloads & raw-secret vault patches drop
    pair.emitFromWorker({
      frame: 'state_patch',
      kind: 'reset',
      generation: 1,
      domain: 'vault',
      patch: { ...INITIAL_VAULT_PROJECTION, theme: 'dark', hasApiKey: true },
    });
    pair.emitFromWorker(
      JSON.stringify({
        frame: 'telemetry',
        kind: 'capture',
        payload: {
          lectureId: 'lec_1',
          captureState: 'RECORDING',
          elapsedMs: 1200,
          rmsDb: -24,
          pendingChunks: 0,
          isSilenced: false,
        },
      }),
    );
    // Malformed / illegal frames must all drop silently
    pair.emitFromWorker('{broken-json');
    pair.emitFromWorker(null);
    pair.emitFromWorker({
      frame: 'state_patch',
      kind: 'reset',
      generation: 2,
      domain: 'vault',
      patch: { ...INITIAL_VAULT_PROJECTION, apiKey: 'sk-leaked-secret' },
    });
    pair.emitFromWorker({
      frame: 'intent_req',
      intentId: 'op_1',
      domain: 'vault',
      op: 'vault.reset',
      payload: {},
    });
    pair.emitMessageError();

    expect(received).toHaveLength(3);
    expect(received[1]).toMatchObject({ frame: 'state_patch', domain: 'vault' });
    expect(received[2]).toMatchObject({ frame: 'telemetry', kind: 'capture' });

    link.dispose();
    expect(pair.clientPort.listenerCount('message')).toBe(0);
    expect(pair.clientPort.listenerCount('messageerror')).toBe(0);
    expect(pair.clientPort.closed).toBe(false); // Caller-injected port not forcibly closed
  });

  it('blocks raw secret keys in worker intent_res.data and sanitizes postMessage throws without secret leakage', async () => {
    const secretMarker = 'sk-live-worker-secret-42';
    let throwNext = false;
    const pair = createFakeMessagePortPair({
      onPostMessage() {
        if (throwNext) {
          throw new Error(`Worker DataCloneError stacktrace ${secretMarker}`);
        }
      },
    });

    const link = new WorkerHostLink({
      targetWindow: window,
      port: pair.clientPort,
      autoSendReady: false,
    });
    const replies: IntentReply[] = [];
    link.subscribe((frame) => {
      if (frame.frame === 'intent_res') replies.push(frame);
    });
    link.start();

    // 1. Worker attempts to leak apiKey / hyphenated secret keys inside intent_res.data -> sanitized to INTERNAL_ERROR!
    const secretPayloads = [
      { id: 'op_secret_reply', data: { nested: { apiKey: secretMarker } } },
      { id: 'op_hyphen_api_key', data: { headers: { 'x-api-key': secretMarker } } },
      { id: 'op_cf_secret', data: { 'cf-access-client-secret': secretMarker } },
      { id: 'op_private_key', data: { 'private-key': secretMarker } },
    ];
    for (const item of secretPayloads) {
      link.send(createIntentRequest('vault.reset', {}, item.id));
      pair.emitFromWorker({
        frame: 'intent_res',
        intentId: item.id,
        ok: true,
        data: item.data,
      });
    }

    expect(replies).toHaveLength(secretPayloads.length);
    for (const reply of replies) {
      expect(reply.ok).toBe(false);
      if (!reply.ok) {
        expect(reply.error.code).toBe('INTERNAL_ERROR');
        expect(reply.error.userMessage).not.toContain(secretMarker);
        assertCleanUserMessage(reply.error.userMessage);
      }
    }

    // 2. Sync throw on port.postMessage -> correlated jargon-free INTERNAL_ERROR
    throwNext = true;
    link.send(createIntentRequest('vault.reset', {}, 'op_post_throw'));
    await vi.waitFor(() => expect(replies).toHaveLength(secretPayloads.length + 1));

    const throwReply = replies[secretPayloads.length]!;
    expect(throwReply.intentId).toBe('op_post_throw');
    expect(throwReply.ok).toBe(false);
    if (!throwReply.ok) {
      expect(throwReply.error.code).toBe('INTERNAL_ERROR');
      expect(throwReply.error.userMessage).not.toContain(secretMarker);
      assertCleanUserMessage(throwReply.error.userMessage);
    }

    link.dispose();
  });

  it('deduplicates notebook.ready inside DefaultHostRuntime and bounds pre-start queue to 256 frames', () => {
    const pair = createFakeMessagePortPair();
    const runtime = createHostRuntime(new WorkerHostLink({ targetWindow: window, port: pair.clientPort }));
    runtime.start('blk_anchor_pwa');

    const sent = pair.postedToWorker.map((raw) => JSON.parse(String(raw)) as IntentRequest);
    const readyFrames = sent.filter((f) => f.op === 'notebook.ready');
    expect(readyFrames).toHaveLength(1);
    expect(readyFrames[0]!.payload).toEqual({ anchorBlockId: 'blk_anchor_pwa' });

    // Hydrate notebook state via worker MessagePort
    pair.emitFromWorker(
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

    // Bounded 256 pendingOutbound queue before start()
    const pair2 = createFakeMessagePortPair();
    const queuedLink = new WorkerHostLink({
      targetWindow: window,
      port: pair2.clientPort,
      autoSendReady: false,
    });
    for (let i = 0; i < 270; i += 1) {
      queuedLink.send(createIntentRequest('notebook.search', { query: `q_${i}` }, `op_${i}`));
    }
    queuedLink.start();
    const flushed = pair2.postedToWorker.map((raw) => JSON.parse(String(raw)) as IntentRequest);
    expect(flushed).toHaveLength(256);
    expect(flushed[0]!.intentId).toBe('op_14');
    expect(flushed[255]!.intentId).toBe('op_269');
    queuedLink.dispose();
  });

  it('preserves ownership-safe dispose() across overlapping instances and closes factory-owned ports', () => {
    const pairA = createFakeMessagePortPair();
    const pairB = createFakeMessagePortPair();

    const linkA = new WorkerHostLink({
      targetWindow: window,
      portFactory: () => pairA.clientPort,
      autoSendReady: false,
    });
    const receivedA: HostToWebFrame[] = [];
    linkA.subscribe((f) => receivedA.push(f));
    linkA.start();

    const linkB = new WorkerHostLink({
      targetWindow: window,
      portFactory: () => pairB.clientPort,
      autoSendReady: false,
    });
    const receivedB: HostToWebFrame[] = [];
    linkB.subscribe((f) => receivedB.push(f));
    linkB.start();

    // Disposing older linkA closes linkA's factory-owned port without clobbering linkB's receive sink!
    linkA.dispose();
    expect(pairA.clientPort.closed).toBe(true);
    expect(pairB.clientPort.closed).toBe(false);

    const sink = (window as unknown as Record<string, unknown>)[
      WORKER_HOST_LINK_RECEIVE_GLOBAL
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
    expect(receivedA).toHaveLength(0);
    expect(receivedB).toHaveLength(1);

    linkB.dispose();
    expect(pairB.clientPort.closed).toBe(true);
    expect(
      (window as unknown as Record<string, unknown>)[WORKER_HOST_LINK_RECEIVE_GLOBAL],
    ).toBeUndefined();
  });
});
