// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANDROID_HOST_LINK_GLOBAL,
  AndroidHostLink,
  HostLinkLegacyTransportAdapter,
  type AndroidWebMessageObject,
} from './androidHostLink';
import type {
  BlockDelta,
  CaptureTelemetryPayload,
  HostLink,
  HostToWebFrame,
  IntentRequest,
  NoteBlock,
  PlaybackTelemetryPayload,
} from './hostLink';
import {
  HostRuntimeProvider,
  createHostRuntime,
  useCaptureFacet,
  useDocumentFacet,
  useHostCapabilities,
  usePlaybackFacet,
  useVaultFacet,
} from './hostRuntime';
import { NativeBridge, createDefaultTransport } from './nativeBridge';
import {
  INITIAL_CAPTURE_PROJECTION,
  INITIAL_DOCUMENT_PROJECTION,
  INITIAL_VAULT_PROJECTION,
  ProjectionCore,
} from './projectionCore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeBlock(overrides: Partial<NoteBlock> = {}): NoteBlock {
  return {
    id: 'b_1',
    lectureId: 'l_1',
    sortKey: 'a0',
    type: 'paragraph',
    contentMd: 'Initial draft',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 2000,
    status: 'draft',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

class MemoryHostLink implements HostLink {
  public sent: IntentRequest[] = [];
  private listeners = new Set<(frame: HostToWebFrame) => void>();
  public disposed = false;

  send(frame: IntentRequest): void {
    this.sent.push(frame);
  }

  subscribe(listener: (frame: HostToWebFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(frame: HostToWebFrame): void {
    for (const listener of this.listeners) {
      listener(frame);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }
}

describe('ProjectionCore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('enforces monotonic generation/revision gating and protects optimistic user_locked blocks', () => {
    const core = new ProjectionCore();
    const b1 = makeBlock({ id: 'b_1', contentMd: 'Draft 1', status: 'draft', revision: 1 });

    core.handleFrame({
      frame: 'state_patch',
      kind: 'reset',
      generation: 2,
      domain: 'notebook',
      revision: 1,
      patch: {
        ...INITIAL_DOCUMENT_PROJECTION,
        activeLectureId: 'l_1',
        blocks: [b1],
        revision: 1,
      },
    });
    expect(core.read().hydrated).toBe(true);
    expect(core.read().generations.notebook).toBe(2);

    // Stale generation (1 < 2) must be dropped completely
    core.handleFrame({
      frame: 'state_patch',
      kind: 'reset',
      generation: 1,
      domain: 'notebook',
      revision: 99,
      patch: {
        ...INITIAL_DOCUMENT_PROJECTION,
        activeLectureId: 'l_old',
        blocks: [],
        revision: 99,
      },
    });
    expect(core.read().document.activeLectureId).toBe('l_1');
    expect(core.read().document.blocks).toHaveLength(1);

    // Optimistic edit marks block user_locked before host confirms
    core.applyOptimisticEditBlock({
      lectureId: 'l_1',
      blockId: 'b_1',
      contentMd: 'User verified theorem',
    });
    expect(core.read().document.blocks[0]).toMatchObject({
      contentMd: 'User verified theorem',
      status: 'user_locked',
    });

    // AI attempts to overwrite or retract user_locked b_1 alongside inserting b_2
    const b2 = makeBlock({ id: 'b_2', sortKey: 'a1', contentMd: 'AI follow-up', revision: 2 });
    core.handleFrame({
      frame: 'state_patch',
      kind: 'delta',
      generation: 2,
      domain: 'notebook',
      revision: 2,
      patch: {
        lectureId: 'l_1',
        revision: 2,
        mutations: [
          { type: 'update', block: makeBlock({ id: 'b_1', contentMd: 'AI clobber', status: 'draft', revision: 2 }) },
          { type: 'retract', blockId: 'b_1', reason: 'stale' },
          { type: 'insert', block: b2, afterBlockId: 'b_1' },
        ],
      },
    });

    expect(core.read().document.blocks.map((b) => ({ id: b.id, md: b.contentMd, st: b.status }))).toEqual([
      { id: 'b_1', md: 'User verified theorem', st: 'user_locked' },
      { id: 'b_2', md: 'AI follow-up', st: 'draft' },
    ]);

    // Duplicate revision 2 must be ignored
    core.handleFrame({
      frame: 'state_patch',
      kind: 'delta',
      generation: 2,
      domain: 'notebook',
      revision: 2,
      patch: {
        lectureId: 'l_1',
        revision: 2,
        mutations: [{ type: 'insert', block: makeBlock({ id: 'b_dup', revision: 2 }) }],
      },
    });
    expect(core.read().document.blocks.map((b) => b.id)).toEqual(['b_1', 'b_2']);
    core.dispose();
  });

  it('defers incoming AI patches during active Vietnamese Telex/VNI IME composition and flushes on compositionend', () => {
    const core = new ProjectionCore();
    const b1 = makeBlock({ id: 'b_1', contentMd: 'Thuật toán', status: 'draft', revision: 1 });
    const b2 = makeBlock({ id: 'b_2', sortKey: 'a1', contentMd: 'Độ phức tạp', status: 'draft', revision: 1 });

    core.handleFrame({
      frame: 'state_patch',
      kind: 'reset',
      generation: 1,
      domain: 'notebook',
      revision: 1,
      patch: {
        ...INITIAL_DOCUMENT_PROJECTION,
        activeLectureId: 'l_1',
        blocks: [b1, b2],
        revision: 1,
      },
    });

    let composingId: string | null = 'b_1';
    const appliedBatches: Array<{ revision: number; mutations: readonly BlockDelta[] }> = [];
    const editorHandle = core.attachEditor({
      isComposingBlock: (blockId) => composingId === blockId,
      applyBlockDeltas: (payload) => appliedBatches.push({ revision: payload.revision, mutations: payload.mutations }),
    });

    // Delta touches composing b_1 AND non-composing b_2
    core.handleFrame({
      frame: 'state_patch',
      kind: 'delta',
      generation: 1,
      domain: 'notebook',
      revision: 2,
      patch: {
        lectureId: 'l_1',
        revision: 2,
        mutations: [
          { type: 'update', block: makeBlock({ id: 'b_1', contentMd: 'AI rewrite during Telex', revision: 2 }) },
          { type: 'update', block: makeBlock({ id: 'b_2', sortKey: 'a1', contentMd: 'O(n log n)', revision: 2 }) },
        ],
      },
    });

    // b_2 updates immediately, b_1 is deferred while composing!
    expect(core.read().document.blocks.find((b) => b.id === 'b_1')?.contentMd).toBe('Thuật toán');
    expect(core.read().document.blocks.find((b) => b.id === 'b_2')?.contentMd).toBe('O(n log n)');
    expect(appliedBatches).toHaveLength(1);
    expect(appliedBatches[0]?.mutations).toHaveLength(1);

    // compositionend flushes deferred patch for b_1 cleanly
    composingId = null;
    editorHandle.notifyCompositionEnd('b_1');
    expect(core.read().document.blocks.find((b) => b.id === 'b_1')?.contentMd).toBe('AI rewrite during Telex');
    expect(appliedBatches).toHaveLength(2);

    // If user commits a Telex edit and marks block user_locked before compositionend, deferred AI patch is safely skipped
    composingId = 'b_2';
    core.handleFrame({
      frame: 'state_patch',
      kind: 'delta',
      generation: 1,
      domain: 'notebook',
      revision: 3,
      patch: {
        lectureId: 'l_1',
        revision: 3,
        mutations: [
          { type: 'update', block: makeBlock({ id: 'b_2', sortKey: 'a1', contentMd: 'AI clobber b_2', revision: 3 }) },
        ],
      },
    });
    core.applyOptimisticEditBlock({
      lectureId: 'l_1',
      blockId: 'b_2',
      contentMd: 'Độ phức tạp tiếng Việt',
    });
    composingId = null;
    editorHandle.notifyCompositionEnd('b_2');
    expect(core.read().document.blocks.find((b) => b.id === 'b_2')?.contentMd).toBe('Độ phức tạp tiếng Việt');

    editorHandle.detach();
    core.dispose();
  });

  it('preserves causal ordering and avoids duplicate blocks for deferred replace -> insert(afterBlockId) and replace -> update during IME composition', () => {
    const core = new ProjectionCore();
    const b1 = makeBlock({ id: 'b_1', sortKey: 'a0', contentMd: 'Block 1', status: 'draft', revision: 1 });
    const b3 = makeBlock({ id: 'b_3', sortKey: 'a9', contentMd: 'Block 3', status: 'draft', revision: 1 });

    core.handleFrame({
      frame: 'state_patch',
      kind: 'reset',
      generation: 1,
      domain: 'notebook',
      revision: 1,
      patch: {
        ...INITIAL_DOCUMENT_PROJECTION,
        activeLectureId: 'l_1',
        blocks: [b1, b3],
        revision: 1,
      },
    });

    let composingId: string | null = 'b_1';
    const editorHandle = core.attachEditor({
      isComposingBlock: (id) => composingId === id,
      applyBlockDeltas: () => {},
    });

    // Delta 1: replace(b_1 -> b_1_v2) deferred because b_1 is composing;
    // causally dependent insert(b_2, afterBlockId: 'b_1_v2') and update(b_1_v2) MUST also defer!
    const b1v2 = makeBlock({ id: 'b_1_v2', sortKey: 'a0', contentMd: 'Replaced 1', status: 'stable', revision: 2 });
    const b2 = makeBlock({ id: 'b_2', sortKey: 'a1', contentMd: 'Inserted after v2', status: 'draft', revision: 2 });
    core.handleFrame({
      frame: 'state_patch',
      kind: 'delta',
      generation: 1,
      domain: 'notebook',
      revision: 2,
      patch: {
        lectureId: 'l_1',
        revision: 2,
        mutations: [
          { type: 'replace', retractedBlockId: 'b_1', replacement: b1v2 },
          { type: 'insert', block: b2, afterBlockId: 'b_1_v2' },
        ],
      },
    });

    // Follow-up delta 2 updates b_1_v2 while b_1 is still composing
    core.handleFrame({
      frame: 'state_patch',
      kind: 'delta',
      generation: 1,
      domain: 'notebook',
      revision: 3,
      patch: {
        lectureId: 'l_1',
        revision: 3,
        mutations: [
          {
            type: 'update',
            block: makeBlock({ id: 'b_1_v2', sortKey: 'a0', contentMd: 'Updated Replaced 1', status: 'stable', revision: 3 }),
          },
        ],
      },
    });

    // Neither b_2 nor b_1_v2 may be prematurely applied to document.blocks while b_1 is composing!
    expect(core.read().document.blocks.map((b) => b.id)).toEqual(['b_1', 'b_3']);

    // Flush on compositionend -> exact causal order [b_1_v2, b_2, b_3], zero duplicate b_1_v2!
    composingId = null;
    editorHandle.notifyCompositionEnd('b_1');
    expect(core.read().document.blocks.map((b) => ({ id: b.id, md: b.contentMd }))).toEqual([
      { id: 'b_1_v2', md: 'Updated Replaced 1' },
      { id: 'b_2', md: 'Inserted after v2' },
      { id: 'b_3', md: 'Block 3' },
    ]);

    // If user commits an edit locking b_1_v2 before compositionend, deferred replace + dependent update/insert are skipped without orphans
    composingId = 'b_1_v2';
    core.handleFrame({
      frame: 'state_patch',
      kind: 'delta',
      generation: 1,
      domain: 'notebook',
      revision: 4,
      patch: {
        lectureId: 'l_1',
        revision: 4,
        mutations: [
          {
            type: 'replace',
            retractedBlockId: 'b_1_v2',
            replacement: makeBlock({ id: 'b_1_v3', sortKey: 'a0', contentMd: 'AI v3', revision: 4 }),
          },
          {
            type: 'update',
            block: makeBlock({ id: 'b_1_v3', sortKey: 'a0', contentMd: 'AI v3 refined', revision: 4 }),
          },
        ],
      },
    });
    core.applyOptimisticEditBlock({ lectureId: 'l_1', blockId: 'b_1_v2', contentMd: 'Student locked edit' });
    composingId = null;
    editorHandle.notifyCompositionEnd('b_1_v2');
    expect(core.read().document.blocks.map((b) => ({ id: b.id, md: b.contentMd }))).toEqual([
      { id: 'b_1_v2', md: 'Student locked edit' },
      { id: 'b_2', md: 'Inserted after v2' },
      { id: 'b_3', md: 'Block 3' },
    ]);

    editorHandle.detach();
    core.dispose();
  });

  it('correlates intentId replies, routes error notices without hijacking ExportResult, and cleans up on timeout/dispose', async () => {
    const core = new ProjectionCore({ defaultIntentTimeoutMs: 500 });
    const pOk = core.registerPendingIntent<{ revision: number }>('op_1');
    const pErr = core.registerPendingIntent('op_2');
    const pTimeout = core.registerPendingIntent('op_3', 200);
    const pDispose = core.registerPendingIntent('op_4', 5000);

    core.handleFrame({
      frame: 'intent_res',
      intentId: 'op_1',
      ok: true,
      data: { revision: 7 },
    });
    core.handleFrame({
      frame: 'intent_res',
      intentId: 'op_2',
      ok: false,
      error: {
        code: 'UNSUPPORTED_CAPABILITY',
        userMessage: 'Assistant tools are not available on this device yet.',
      },
    });

    await expect(pOk).resolves.toEqual({
      frame: 'intent_res',
      intentId: 'op_1',
      ok: true,
      data: { revision: 7 },
    });
    await expect(pErr).resolves.toMatchObject({
      ok: false,
      error: { code: 'UNSUPPORTED_CAPABILITY' },
    });

    // Error reply routed into structured notices queue
    expect(core.read().notices).toHaveLength(1);
    expect(core.read().notices[0]).toMatchObject({
      intentId: 'op_2',
      kind: 'error',
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'Assistant tools are not available on this device yet.',
    });

    // Timeout resolves cleanly
    vi.advanceTimersByTime(250);
    await expect(pTimeout).resolves.toMatchObject({
      intentId: 'op_3',
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });

    // Dispose settles remaining pending promises cleanly
    core.dispose();
    await expect(pDispose).resolves.toMatchObject({
      intentId: 'op_4',
      ok: false,
      error: { code: 'INTERNAL_ERROR' },
    });
  });

  it('isolates 60 Hz hot TelemetryFrames from cold ProjectionSnapshot observers completely', () => {
    const core = new ProjectionCore();
    const coldCalls = vi.fn();
    const docCalls = vi.fn();
    const capCalls = vi.fn();
    const captureTel: CaptureTelemetryPayload[] = [];
    const playbackTel: PlaybackTelemetryPayload[] = [];

    core.observe(coldCalls);
    core.observeDomain('notebook', docCalls);
    core.observeDomain('capture', capCalls);
    core.observeTelemetryKind('capture', (p) => captureTel.push(p));
    core.observeTelemetryKind('playback', (p) => playbackTel.push(p));

    const beforeSnapshot = core.read();
    for (let i = 0; i < 60; i += 1) {
      core.handleFrame({
        frame: 'telemetry',
        kind: 'capture',
        payload: {
          lectureId: 'l_1',
          captureState: 'RECORDING',
          elapsedMs: i * 16,
          rmsDb: -22 + (i % 5),
          pendingChunks: 0,
          isSilenced: false,
          isSpeechActive: true,
        },
      });
      core.handleFrame({
        frame: 'telemetry',
        kind: 'playback',
        payload: {
          lectureId: 'l_1',
          positionMs: i * 16,
          durationMs: 60_000,
          isPlaying: true,
          speed: 1.0,
        },
      });
    }

    expect(captureTel).toHaveLength(60);
    expect(playbackTel).toHaveLength(60);
    expect(core.getLatestTelemetry('capture')?.elapsedMs).toBe(59 * 16);
    expect(core.getLatestTelemetry('playback')?.positionMs).toBe(59 * 16);
    expect(core.read()).toBe(beforeSnapshot);
    expect(coldCalls).not.toHaveBeenCalled();
    expect(docCalls).not.toHaveBeenCalled();
    expect(capCalls).not.toHaveBeenCalled();

    core.dispose();
  });
});

describe('HostRuntime & React Facet Hooks', () => {
  it('isolates cold React facet components from 60 Hz telemetry and unrelated domain patches', async () => {
    const link = new MemoryHostLink();
    const runtime = createHostRuntime(link);
    runtime.start('blk_anchor');

    expect(link.sent[0]).toMatchObject({
      frame: 'intent_req',
      domain: 'notebook',
      op: 'notebook.ready',
      payload: { anchorBlockId: 'blk_anchor' },
    });

    let docRenders = 0;
    let vaultRenders = 0;
    let capRenders = 0;
    let pbRenders = 0;
    let capabilitiesRenders = 0;
    let lastAssistantAvailable = false;

    function DocConsumer() {
      docRenders += 1;
      const doc = useDocumentFacet();
      return createElement('div', { 'data-testid': 'doc' }, doc.state.activeLectureId ?? 'none');
    }

    function VaultConsumer() {
      vaultRenders += 1;
      const vault = useVaultFacet();
      return createElement('div', { 'data-testid': 'vault' }, vault.state.theme);
    }

    function CaptureConsumer() {
      capRenders += 1;
      const cap = useCaptureFacet();
      return createElement('div', { 'data-testid': 'cap' }, cap.state.captureState);
    }

    function PlaybackConsumer() {
      pbRenders += 1;
      const pb = usePlaybackFacet();
      return createElement('div', { 'data-testid': 'pb' }, String(pb.state.speed));
    }

    function CapabilitiesConsumer() {
      capabilitiesRenders += 1;
      const caps = useHostCapabilities();
      lastAssistantAvailable = caps.assistantAvailable;
      return createElement('div', { 'data-testid': 'caps' }, String(caps.assistantAvailable));
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(
          HostRuntimeProvider,
          { runtime },
          createElement(DocConsumer),
          createElement(VaultConsumer),
          createElement(CaptureConsumer),
          createElement(PlaybackConsumer),
          createElement(CapabilitiesConsumer),
        ),
      );
    });

    expect(docRenders).toBe(1);
    expect(vaultRenders).toBe(1);
    expect(capRenders).toBe(1);
    expect(pbRenders).toBe(1);
    expect(capabilitiesRenders).toBe(1);

    // Blast 30 telemetry frames -> ZERO re-renders in ANY cold React consumer!
    await act(async () => {
      for (let i = 0; i < 30; i += 1) {
        link.emit({
          frame: 'telemetry',
          kind: 'capture',
          payload: {
            lectureId: 'l_1',
            captureState: 'RECORDING',
            elapsedMs: i * 33,
            rmsDb: -18,
            pendingChunks: 0,
            isSilenced: false,
          },
        });
        link.emit({
          frame: 'telemetry',
          kind: 'caption',
          payload: {
            lectureId: 'l_1',
            text: `Live line ${i}`,
            timestampMs: i * 33,
            source: 'live_audio',
          },
        });
      }
    });

    expect(docRenders).toBe(1);
    expect(vaultRenders).toBe(1);
    expect(capRenders).toBe(1);
    expect(pbRenders).toBe(1);
    expect(capabilitiesRenders).toBe(1);

    // Emit a cold vault delta -> ONLY VaultConsumer + CapabilitiesConsumer re-render!
    await act(async () => {
      link.emit({
        frame: 'state_patch',
        kind: 'delta',
        generation: 1,
        domain: 'vault',
        patch: {
          theme: 'dark',
          capabilities: { cloudSync: false, byokMode: true, assistantAvailable: true },
        },
      });
    });

    expect(docRenders).toBe(1);
    expect(capRenders).toBe(1);
    expect(pbRenders).toBe(1);
    expect(vaultRenders).toBe(2);
    expect(capabilitiesRenders).toBe(2);
    expect(lastAssistantAvailable).toBe(true);

    // Cleanup
    await act(async () => {
      root.unmount();
    });
    container.remove();
    runtime.dispose();
    expect(link.disposed).toBe(true);
  });
});

function createFakeAndroidWebMessageObject(): AndroidWebMessageObject & {
  posted: string[];
  emitFromAndroid: (raw: unknown) => void;
  listenerCount: () => number;
} {
  const listeners = new Set<(event: MessageEvent) => void>();
  const posted: string[] = [];
  return {
    posted,
    postMessage(message: string) {
      posted.push(message);
    },
    addEventListener(type, listener) {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'message') listeners.delete(listener);
    },
    emitFromAndroid(raw: unknown) {
      const ev = new MessageEvent('message', { data: raw });
      for (const listener of listeners) listener(ev);
    },
    listenerCount: () => listeners.size,
  };
}

describe('AndroidHostLink & Lockstep NativeBridge Integration', () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)[ANDROID_HOST_LINK_GLOBAL];
  });

  it('binds strictly to window.__keyleafHostLink, sends notebook.ready on start, and validates inbound frames', () => {
    expect(ANDROID_HOST_LINK_GLOBAL).toBe('__keyleafHostLink');
    const hostObj = createFakeAndroidWebMessageObject();
    (window as unknown as Record<string, unknown>)[ANDROID_HOST_LINK_GLOBAL] = hostObj;

    const link = new AndroidHostLink({ targetWindow: window });
    const received: HostToWebFrame[] = [];
    link.subscribe((f) => received.push(f));
    link.start();

    // Must immediately send notebook.ready to establish JavaScriptReplyProxy
    expect(hostObj.posted).toHaveLength(1);
    expect(JSON.parse(hostObj.posted[0] ?? '{}')).toMatchObject({
      frame: 'intent_req',
      domain: 'notebook',
      op: 'notebook.ready',
      payload: { anchorBlockId: null },
    });

    // Reject malformed, legacy v1, or echoed intent_req frames
    hostObj.emitFromAndroid('{bad-json');
    hostObj.emitFromAndroid(JSON.stringify({ type: 'HydrateState', payload: {} }));
    hostObj.emitFromAndroid(hostObj.posted[0]);
    expect(received).toHaveLength(0);

    // Accept valid 4-frame HostLink messages
    hostObj.emitFromAndroid(
      JSON.stringify({
        frame: 'intent_res',
        intentId: 'op_1',
        ok: false,
        error: {
          code: 'UNSUPPORTED_CAPABILITY',
          userMessage: 'Assistant tools are not available on this device yet.',
        },
      }),
    );
    expect(received).toHaveLength(1);
    expect(received[0]?.frame).toBe('intent_res');

    link.dispose();
    expect(hostObj.listenerCount()).toBe(0);
  });

  it('routes createDefaultTransport() through AndroidHostLink when __keyleafHostLink is present so NativeBridge works end-to-end', () => {
    const hostObj = createFakeAndroidWebMessageObject();
    (window as unknown as Record<string, unknown>)[ANDROID_HOST_LINK_GLOBAL] = hostObj;

    const transport = createDefaultTransport(window);
    expect(transport).toBeInstanceOf(HostLinkLegacyTransportAdapter);

    const bridge = new NativeBridge(transport);
    bridge.start();

    // NativeBridge.start() sends notebook.ready once via HostLink
    expect(hostObj.posted).toHaveLength(1);
    expect(JSON.parse(hostObj.posted[0] ?? '{}')).toMatchObject({
      frame: 'intent_req',
      domain: 'notebook',
      op: 'notebook.ready',
    });

    // Android emits redacted vault reset + capture reset + notebook reset
    hostObj.emitFromAndroid(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'vault',
        patch: {
          ...INITIAL_VAULT_PROJECTION,
          theme: 'dark',
          hasApiKey: true,
          vaultStatus: 'ok',
        },
      }),
    );
    hostObj.emitFromAndroid(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'capture',
        patch: {
          ...INITIAL_CAPTURE_PROJECTION,
          captureState: 'RECORDING',
          lectureId: 'l_1',
        },
      }),
    );
    hostObj.emitFromAndroid(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'reset',
        generation: 1,
        domain: 'notebook',
        revision: 3,
        patch: {
          ...INITIAL_DOCUMENT_PROJECTION,
          activeLectureId: 'l_1',
          revision: 3,
        },
      }),
    );

    const snap = bridge.getSnapshot();
    expect(snap.hydrated).toBe(true);
    expect(snap.theme).toBe('dark');
    expect(snap.settings.hasApiKey).toBe(true);
    expect(snap.settings.apiKey).toBe('');
    expect(snap.audioStatus.captureState).toBe('RECORDING');

    // Outbound SaveSettings translates to partial-secret vault.updateEndpoint
    hostObj.posted.length = 0;
    bridge.saveSettings({
      ...snap.settings,
      baseUrl: 'https://notes.example.com/v1',
      apiKey: '',
      clearApiKey: true,
    });
    const epReq = hostObj.posted.map((s) => JSON.parse(s)).find((f) => f.op === 'vault.updateEndpoint');
    expect(epReq).toMatchObject({
      frame: 'intent_req',
      domain: 'vault',
      op: 'vault.updateEndpoint',
      payload: {
        config: { baseUrl: 'https://notes.example.com/v1' },
        writeOnlySecrets: { apiKey: null },
      },
    });

    // Outbound ExportMarkdown correlates IntentReply back to ExportResult
    hostObj.posted.length = 0;
    bridge.exportMarkdown('l_1', 'clipboard');
    const expReq = JSON.parse(hostObj.posted[0] ?? '{}');
    expect(expReq.op).toBe('notebook.exportMarkdown');
    hostObj.emitFromAndroid(
      JSON.stringify({
        frame: 'intent_res',
        intentId: expReq.intentId,
        ok: true,
        data: { ok: true, mode: 'clipboard', message: 'Copied' },
      }),
    );
    expect(bridge.getSnapshot().exportResult).toEqual({
      ok: true,
      mode: 'clipboard',
      message: 'Copied',
    });

    // Live notebook delta followed by a vault theme update preserves live blocks in legacy HydrateState
    hostObj.emitFromAndroid(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'delta',
        generation: 1,
        domain: 'notebook',
        revision: 4,
        patch: {
          lectureId: 'l_1',
          revision: 4,
          mutations: [{ type: 'insert', block: makeBlock({ id: 'b_live', contentMd: 'Live note', revision: 4 }) }],
        },
      }),
    );
    hostObj.emitFromAndroid(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'delta',
        generation: 2,
        domain: 'vault',
        patch: { theme: 'light' },
      }),
    );
    expect(bridge.getSnapshot().theme).toBe('light');
    expect(bridge.getSnapshot().blocks.map((b) => b.id)).toEqual(['b_live']);

    // Stale generation / duplicate revision / wrong-lecture / user_locked mutations are gated out of legacy emissions
    const legacyEvents: string[] = [];
    const unsubLegacy = transport.subscribe((msg) => {
      legacyEvents.push(msg.type);
    });
    // Stale vault generation (1 < 2) -> ignored (no HydrateState)
    hostObj.emitFromAndroid(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'delta',
        generation: 1,
        domain: 'vault',
        patch: { theme: 'dark' },
      }),
    );
    // Duplicate notebook revision 4 -> ignored (no ApplyPatchOps)
    hostObj.emitFromAndroid(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'delta',
        generation: 1,
        domain: 'notebook',
        revision: 4,
        patch: {
          lectureId: 'l_1',
          revision: 4,
          mutations: [{ type: 'insert', block: makeBlock({ id: 'b_dup', revision: 4 }) }],
        },
      }),
    );
    // Wrong lecture -> ignored
    hostObj.emitFromAndroid(
      JSON.stringify({
        frame: 'state_patch',
        kind: 'delta',
        generation: 1,
        domain: 'notebook',
        revision: 5,
        patch: {
          lectureId: 'l_other',
          revision: 5,
          mutations: [{ type: 'insert', block: makeBlock({ id: 'b_wrong', lectureId: 'l_other', revision: 5 }) }],
        },
      }),
    );
    expect(legacyEvents).toEqual([]);
    expect(bridge.getSnapshot().theme).toBe('light');
    expect(bridge.getSnapshot().blocks.map((b) => b.id)).toEqual(['b_live']);
    unsubLegacy();

    bridge.dispose();
  });

  it('sends exactly one notebook.ready frame with the requested anchorBlockId when DefaultHostRuntime wraps AndroidHostLink', () => {
    const hostObj = createFakeAndroidWebMessageObject();
    (window as unknown as Record<string, unknown>)[ANDROID_HOST_LINK_GLOBAL] = hostObj;

    const runtime = createHostRuntime(new AndroidHostLink({ targetWindow: window }));
    runtime.start('blk_5');

    const readyFrames = hostObj.posted
      .map((raw) => JSON.parse(raw) as { frame: string; op: string; payload: { anchorBlockId?: string | null } })
      .filter((f) => f.frame === 'intent_req' && f.op === 'notebook.ready');
    expect(readyFrames).toHaveLength(1);
    expect(readyFrames[0]?.payload).toEqual({ anchorBlockId: 'blk_5' });

    runtime.dispose();
  });
});
