// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserMockAdapter,
  NativeBridge,
  WebMessagePortAdapter,
  type BridgeState,
} from './index';
import type { TransportPort } from './transport';
import type { KotlinToWebMessage, NoteBlock, WebToKotlinMessage } from './types';

function makeBlock(overrides: Partial<NoteBlock> = {}): NoteBlock {
  return {
    id: 'b_1',
    lectureId: 'l_1',
    sortKey: 'a0',
    type: 'paragraph',
    contentMd: 'Initial note',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 1000,
    audioEndMs: 4000,
    status: 'draft',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

class MemoryTransport implements TransportPort {
  public sent: WebToKotlinMessage[] = [];
  private listeners = new Set<(message: KotlinToWebMessage) => void>();

  send(message: WebToKotlinMessage): void {
    this.sent.push(message);
  }

  subscribe(listener: (message: KotlinToWebMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(message: KotlinToWebMessage): void {
    for (const listener of this.listeners) {
      listener(message);
    }
  }
}

describe('WebMessagePortAdapter', () => {
  it('queues outbound messages until a MessagePort handshake completes and validates inbound frames', () => {
    const adapter = new WebMessagePortAdapter({ targetWindow: window });
    const received: KotlinToWebMessage[] = [];
    const unsubscribe = adapter.subscribe((msg) => received.push(msg));

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });

    const posted: string[] = [];
    const fakePort = {
      onmessage: null as ((ev: MessageEvent) => void) | null,
      postMessage: (data: string) => {
        posted.push(data);
      },
      start: vi.fn(),
      close: vi.fn(),
    } as unknown as MessagePort;

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { handshake: true },
        ports: [fakePort],
      }),
    );

    expect(posted).toHaveLength(1);
    expect(JSON.parse(posted[0] ?? '{}')).toEqual({
      type: 'Ready',
      payload: { anchorBlockId: null },
    });

    // Reject malformed frame
    fakePort.onmessage?.(new MessageEvent('message', { data: '{bad-json' }));
    expect(received).toHaveLength(0);

    // Reject Web-to-Kotlin message sent in reverse
    fakePort.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({ type: 'StartLecture', payload: { courseId: 'c_1' } }),
      }),
    );
    expect(received).toHaveLength(0);

    // Accept valid Kotlin message
    fakePort.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'LiveTranscript',
          requestId: null,
          payload: { lectureId: 'l_1', text: 'Binary search', timestampMs: 1200 },
        }),
      }),
    );
    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe('LiveTranscript');

    unsubscribe();
    adapter.dispose();
  });

  it('recovers cleanly across dispose() -> start() without losing an attached MessagePort', () => {
    const adapter = new WebMessagePortAdapter({ targetWindow: window });
    const received: KotlinToWebMessage[] = [];
    adapter.subscribe((msg) => received.push(msg));

    const posted: string[] = [];
    const fakePort = {
      onmessage: null as ((ev: MessageEvent) => void) | null,
      postMessage: (data: string) => {
        posted.push(data);
      },
      start: vi.fn(),
      close: vi.fn(),
    } as unknown as MessagePort;

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { handshake: true },
        ports: [fakePort],
      }),
    );

    adapter.dispose();
    adapter.start();
    adapter.subscribe((msg) => received.push(msg));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });

    expect(posted.length).toBeGreaterThanOrEqual(1);
    fakePort.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'LiveTranscript',
          requestId: null,
          payload: { lectureId: 'l_1', text: 'After remount', timestampMs: 2000 },
        }),
      }),
    );
    expect(received.some((m) => m.type === 'LiveTranscript' && m.payload.text === 'After remount')).toBe(
      true,
    );

    adapter.dispose();
  });
});

describe('BrowserMockAdapter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as Record<string, unknown>).__voiceNoteMock;
  });

  it('starts in clean empty state on Ready, creates course, starts/pauses/resumes/stops lecture, and supports search', () => {
    const adapter = new BrowserMockAdapter({ targetWindow: window, autoInstallHook: true });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((msg) => events.push(msg));

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const firstHydrate = events.find((e) => e.type === 'HydrateState');
    expect(firstHydrate?.type).toBe('HydrateState');
    if (firstHydrate?.type === 'HydrateState') {
      expect(firstHydrate.payload.courses).toEqual([]);
    }

    // Create course
    adapter.send({
      type: 'SaveCourse',
      payload: {
        title: 'Data Structures',
        colorHex: '#2563EB',
        glossaryHint: 'AVL tree, Big-O',
      },
    });
    const afterCourse = events.filter((e) => e.type === 'HydrateState').at(-1);
    expect(afterCourse?.type).toBe('HydrateState');
    let courseId = '';
    if (afterCourse?.type === 'HydrateState') {
      expect(afterCourse.payload.courses).toHaveLength(1);
      courseId = afterCourse.payload.courses[0]?.id ?? '';
    }

    // Start lecture
    adapter.send({ type: 'StartLecture', payload: { courseId } });
    const recordingStatus = events.filter((e) => e.type === 'AudioStatus').at(-1);
    expect(recordingStatus?.type).toBe('AudioStatus');
    if (recordingStatus?.type === 'AudioStatus') {
      expect(recordingStatus.payload.captureState).toBe('RECORDING');
    }

    // Advance mock stream so live transcript & blocks arrive
    vi.advanceTimersByTime(1500);
    expect(events.some((e) => e.type === 'LiveTranscript')).toBe(true);
    expect(events.some((e) => e.type === 'ApplyPatchOps')).toBe(true);

    // Pause, resume, stop
    const activeHydrate = events.filter((e) => e.type === 'HydrateState').at(-1);
    const lectureId =
      activeHydrate?.type === 'HydrateState' ? (activeHydrate.payload.activeLectureId ?? '') : '';
    expect(lectureId).not.toBe('');

    adapter.send({ type: 'PauseLecture', payload: { lectureId } });
    expect(
      events.filter((e) => e.type === 'AudioStatus').at(-1)?.payload,
    ).toMatchObject({ captureState: 'PAUSED' });

    adapter.send({ type: 'ResumeLecture', payload: { lectureId } });
    expect(
      events.filter((e) => e.type === 'AudioStatus').at(-1)?.payload,
    ).toMatchObject({ captureState: 'RECORDING' });

    adapter.send({ type: 'StopLecture', payload: { lectureId } });
    expect(
      events.filter((e) => e.type === 'AudioStatus').at(-1)?.payload,
    ).toMatchObject({ captureState: 'IDLE' });

    // Seed demo workspace with Vietnamese + CS blocks and search unaccented Vietnamese
    const hook = (window as unknown as { __voiceNoteMock?: { seedDemoWorkspace: () => void } })
      .__voiceNoteMock;
    expect(hook).toBeDefined();
    hook?.seedDemoWorkspace();

    adapter.send({ type: 'SearchQuery', payload: { query: 'duong di' } });
    const searchMsg = events.filter((e) => e.type === 'SearchResults').at(-1);
    expect(searchMsg?.type).toBe('SearchResults');
    if (searchMsg?.type === 'SearchResults') {
      expect(searchMsg.payload.hits.length).toBeGreaterThan(0);
    }

    // Test connection invalid vs valid URL
    adapter.send({
      type: 'TestConnection',
      payload: {
        settings: {
          baseUrl: 'http://invalid-host:9999/v1',
          apiKey: 'sk-test',
          liveModel: 'gemini-4-hydrogen-low',
          consolidatorModel: 'gemini-4-hydrogen-medium',
          cfAccessClientId: '',
          cfAccessClientSecret: '',
          theme: 'light',
        },
      },
    });
    const failedConn = events.filter((e) => e.type === 'TestConnectionResult').at(-1);
    expect(failedConn?.type).toBe('TestConnectionResult');
    if (failedConn?.type === 'TestConnectionResult') {
      expect(failedConn.payload.ok).toBe(false);
    }

    adapter.dispose();
  });
});

describe('NativeBridge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('maintains ordered blocks across ApplyPatchOps, ignores stale lecture patches, and debounces SaveAnchor at 300ms', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    const snapshots: BridgeState[] = [];
    const unsub = bridge.subscribe(() => {
      snapshots.push(bridge.getSnapshot());
    });

    bridge.start();
    expect(transport.sent[0]).toEqual({ type: 'Ready', payload: { anchorBlockId: null } });

    const b1 = makeBlock({ id: 'b_1', sortKey: 'a0', contentMd: 'First' });
    transport.emit({
      type: 'HydrateState',
      payload: {
        courses: [
          {
            id: 'c_1',
            title: 'Algorithms',
            colorHex: '#2563EB',
            glossaryHint: '',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        activeCourseId: 'c_1',
        lectures: [
          {
            id: 'l_1',
            courseId: 'c_1',
            title: 'Lecture 1',
            startedAt: 1,
            endedAt: null,
            durationMs: 5000,
            audioPath: '',
            status: 'RECORDING',
          },
        ],
        activeLectureId: 'l_1',
        blocks: [b1],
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
          lectureId: 'l_1',
          captureState: 'RECORDING',
          elapsedMs: 5000,
          rmsDb: -18,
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

    const b2 = makeBlock({ id: 'b_2', sortKey: 'a1', contentMd: 'Second', revision: 2 });
    const b3 = makeBlock({ id: 'b_3', sortKey: 'a2', contentMd: 'Third', revision: 2 });

    // Stale lecture patch is ignored
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_other',
        revision: 2,
        mutations: [{ type: 'insert', block: makeBlock({ id: 'b_x', lectureId: 'l_other' }) }],
      },
    });
    expect(bridge.getSnapshot().blocks.map((b) => b.id)).toEqual(['b_1']);

    // Insert after b_1 + replace b_1 with b_3
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 2,
        mutations: [
          { type: 'insert', block: b2, afterBlockId: 'b_1' },
          { type: 'replace', retractedBlockId: 'b_1', reason: 'Corrected', replacement: b3 },
        ],
      },
    });

    expect(bridge.getSnapshot().blocks.map((b) => b.id)).toEqual(['b_3', 'b_2']);
    expect(bridge.getSnapshot().revision).toBe(2);

    // Debounced SaveAnchor (300ms)
    bridge.saveAnchor('l_1', 'b_3');
    bridge.saveAnchor('l_1', 'b_2');
    expect(transport.sent.filter((m) => m.type === 'SaveAnchor')).toHaveLength(0);
    vi.advanceTimersByTime(300);
    const anchors = transport.sent.filter((m) => m.type === 'SaveAnchor');
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.payload).toEqual({ lectureId: 'l_1', blockId: 'b_2' });

    unsub();
    bridge.dispose();
  });

  it('rejects ApplyPatchOps with revision <= currentRevision and increments hydrateGeneration only on HydrateState', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    const patchEvents: number[] = [];
    bridge.subscribePatches((p) => patchEvents.push(p.revision));
    bridge.start();

    expect(bridge.getSnapshot().hydrateGeneration).toBe(0);

    transport.emit({
      type: 'HydrateState',
      payload: {
        courses: [],
        activeCourseId: null,
        lectures: [],
        activeLectureId: 'l_1',
        blocks: [makeBlock({ id: 'b_1', contentMd: 'Rev 5', revision: 5 })],
        revision: 5,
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
          lectureId: 'l_1',
          captureState: 'RECORDING',
          elapsedMs: 1000,
          rmsDb: -20,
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
    expect(bridge.getSnapshot().hydrateGeneration).toBe(1);

    // ApplyPatchOps with newer revision does NOT increment hydrateGeneration
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 6,
        mutations: [{ type: 'update', block: makeBlock({ id: 'b_1', contentMd: 'Rev 6', revision: 6 }) }],
      },
    });
    expect(bridge.getSnapshot().hydrateGeneration).toBe(1);
    expect(bridge.getSnapshot().revision).toBe(6);
    expect(patchEvents).toEqual([6]);

    // Stale ApplyPatchOps (revision < current and revision === current) are rejected
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 4,
        mutations: [{ type: 'update', block: makeBlock({ id: 'b_1', contentMd: 'STALE v4', revision: 4 }) }],
      },
    });
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 6,
        mutations: [{ type: 'update', block: makeBlock({ id: 'b_1', contentMd: 'DUP v6', revision: 6 }) }],
      },
    });

    expect(bridge.getSnapshot().blocks[0]?.contentMd).toBe('Rev 6');
    expect(bridge.getSnapshot().revision).toBe(6);
    expect(patchEvents).toEqual([6]);

    // Second HydrateState increments hydrateGeneration to 2
    transport.emit({
      type: 'HydrateState',
      payload: {
        courses: [],
        activeCourseId: null,
        lectures: [],
        activeLectureId: 'l_1',
        blocks: [makeBlock({ id: 'b_1', contentMd: 'Rev 6', revision: 6 })],
        revision: 6,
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
          lectureId: 'l_1',
          captureState: 'PAUSED',
          elapsedMs: 2000,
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
    expect(bridge.getSnapshot().hydrateGeneration).toBe(2);

    bridge.dispose();
  });

  it('togglePlayPause(null) optimistically clears playback.lectureId and isPlaying while sending TogglePlayPause', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    bridge.start();

    transport.emit({
      type: 'PlaybackProgress',
      payload: {
        lectureId: 'l_1',
        positionMs: 12000,
        durationMs: 60000,
        isPlaying: true,
        speed: 1.25,
      },
    });
    expect(bridge.getSnapshot().playback.lectureId).toBe('l_1');
    expect(bridge.getSnapshot().playback.isPlaying).toBe(true);

    bridge.togglePlayPause(null);

    expect(bridge.getSnapshot().playback.lectureId).toBeNull();
    expect(bridge.getSnapshot().playback.isPlaying).toBe(false);
    expect(bridge.getSnapshot().playback.speed).toBe(1.25);
    expect(transport.sent.at(-1)).toEqual({
      type: 'TogglePlayPause',
      payload: { lectureId: null },
    });

    bridge.dispose();
  });
});
