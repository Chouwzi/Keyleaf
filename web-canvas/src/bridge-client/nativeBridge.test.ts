// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserMockAdapter,
  NativeBridge,
  WebMessagePortAdapter,
  type BridgeState,
} from './index';
import {
  ANCHOR_STORAGE_KEY,
  LEGACY_ANCHOR_STORAGE_KEY,
  readSavedAnchor,
  writeSavedAnchor,
} from './anchorStorage';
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
    delete (window as unknown as Record<string, unknown>).__keyleafMock;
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
    const hook = (window as unknown as { __keyleafMock?: { seedDemoWorkspace: () => void } })
      .__keyleafMock;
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

  it('emits PlaybackProgress with lectureId=null immediately on StartLecture when a previous lecture was playing back', () => {
    const adapter = new BrowserMockAdapter({
      targetWindow: window,
      autoInstallHook: false,
      seedDemo: true,
    });
    const events: KotlinToWebMessage[] = [];
    adapter.subscribe((msg) => events.push(msg));

    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const initialHydrate = events.find((e) => e.type === 'HydrateState');
    expect(initialHydrate?.type).toBe('HydrateState');
    const courseId =
      initialHydrate?.type === 'HydrateState' ? (initialHydrate.payload.activeCourseId ?? '') : '';
    const prevLectureId =
      initialHydrate?.type === 'HydrateState' ? (initialHydrate.payload.activeLectureId ?? '') : '';
    expect(courseId).not.toBe('');
    expect(prevLectureId).not.toBe('');

    adapter.send({
      type: 'SeekAudio',
      payload: { lectureId: prevLectureId, positionMs: 14_000 },
    });
    const activePlayback = events.filter((e) => e.type === 'PlaybackProgress').at(-1);
    expect(activePlayback?.type).toBe('PlaybackProgress');
    if (activePlayback?.type === 'PlaybackProgress') {
      expect(activePlayback.payload.lectureId).toBe(prevLectureId);
      expect(activePlayback.payload.isPlaying).toBe(true);
    }

    events.length = 0;
    adapter.send({ type: 'StartLecture', payload: { courseId, title: 'New Live Lecture' } });

    const clearedPlayback = events.filter((e) => e.type === 'PlaybackProgress').at(-1);
    expect(clearedPlayback).toBeDefined();
    expect(clearedPlayback?.type).toBe('PlaybackProgress');
    if (clearedPlayback?.type === 'PlaybackProgress') {
      expect(clearedPlayback.payload.lectureId).toBeNull();
      expect(clearedPlayback.payload.isPlaying).toBe(false);
    }

    adapter.dispose();
  });
});

describe('NativeBridge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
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

  it('protects user_locked blocks from AI update/retract/replace deltas and filters them out of patchListeners', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    const receivedPatches: Array<{ revision: number; types: string[] }> = [];
    bridge.subscribePatches((p) => {
      receivedPatches.push({
        revision: p.revision,
        types: p.mutations.map((m) => m.type),
      });
    });
    bridge.start();

    const b1 = makeBlock({ id: 'b_1', sortKey: 'a0', contentMd: 'Original draft', status: 'draft', revision: 1 });
    transport.emit({
      type: 'HydrateState',
      payload: {
        courses: [],
        activeCourseId: null,
        lectures: [],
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

    // Local user edit optimistically marks block user_locked
    bridge.editBlock({
      lectureId: 'l_1',
      blockId: 'b_1',
      contentMd: 'Student edited formula',
    });
    expect(bridge.getSnapshot().blocks[0]).toMatchObject({
      id: 'b_1',
      contentMd: 'Student edited formula',
      status: 'user_locked',
    });

    // AI attempts update (draft), retract, and replace on b_1 alongside insert of b_2
    const b2 = makeBlock({ id: 'b_2', sortKey: 'a1', contentMd: 'New AI block', status: 'draft', revision: 2 });
    const bRep = makeBlock({ id: 'b_rep', sortKey: 'a0', contentMd: 'AI replacement', status: 'stable', revision: 2 });
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 2,
        mutations: [
          {
            type: 'update',
            block: makeBlock({ id: 'b_1', contentMd: 'AI attempted overwrite', status: 'draft', revision: 2 }),
          },
          { type: 'retract', blockId: 'b_1', reason: 'AI retract' },
          { type: 'replace', retractedBlockId: 'b_1', replacement: bRep },
          { type: 'insert', afterBlockId: 'b_1', block: b2 },
        ],
      },
    });

    expect(bridge.getSnapshot().blocks.map((b) => ({ id: b.id, contentMd: b.contentMd, status: b.status }))).toEqual([
      { id: 'b_1', contentMd: 'Student edited formula', status: 'user_locked' },
      { id: 'b_2', contentMd: 'New AI block', status: 'draft' },
    ]);
    expect(receivedPatches).toEqual([{ revision: 2, types: ['insert'] }]);

    // Batch containing ONLY protected mutations emits nothing to patchListeners
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 3,
        mutations: [{ type: 'retract', blockId: 'b_1', reason: 'AI retract again' }],
      },
    });
    expect(bridge.getSnapshot().blocks.map((b) => b.id)).toEqual(['b_1', 'b_2']);
    expect(receivedPatches).toEqual([{ revision: 2, types: ['insert'] }]);

    bridge.dispose();
  });

  it('suppresses whitespace-only SearchQuery when no search is active and ignores stale out-of-order SearchResults', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    bridge.start();

    // Whitespace when searchQuery is empty does NOT send SearchQuery
    bridge.search('   ');
    expect(transport.sent.filter((m) => m.type === 'SearchQuery')).toHaveLength(0);

    // Active search sends query; stale earlier response is ignored
    bridge.search('binary');
    expect(transport.sent.filter((m) => m.type === 'SearchQuery')).toEqual([
      { type: 'SearchQuery', payload: { query: 'binary' } },
    ]);

    const freshHit = {
      blockId: 'blk_fresh',
      lectureId: 'l_1',
      courseId: 'c_1',
      lectureTitle: 'Lec 1',
      courseTitle: 'CS',
      blockType: 'paragraph' as const,
      snippet: 'Fresh binary search hit',
      audioStartMs: 1000,
      rank: -1,
    };
    const staleHit = {
      ...freshHit,
      blockId: 'blk_stale',
      snippet: 'Stale single letter hit',
    };

    transport.emit({
      type: 'SearchResults',
      payload: { query: 'binary', hits: [freshHit] },
    });
    transport.emit({
      type: 'SearchResults',
      payload: { query: 'b', hits: [staleHit] },
    });

    expect(bridge.getSnapshot().searchQuery).toBe('binary');
    expect(bridge.getSnapshot().searchHits).toEqual([freshHit]);

    // Clearing an active search emits '' once, and repeat whitespace emits nothing
    bridge.search('   ');
    bridge.search('');
    expect(transport.sent.filter((m) => m.type === 'SearchQuery')).toEqual([
      { type: 'SearchQuery', payload: { query: 'binary' } },
      { type: 'SearchQuery', payload: { query: '' } },
    ]);

    bridge.dispose();
  });

  it('rejects whitespace-only SearchResults and trimmed-equal SearchResults that do not match searchQuery exactly', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    bridge.start();

    const staleHit = {
      blockId: 'blk_stale',
      lectureId: 'l_1',
      courseId: 'c_1',
      lectureTitle: 'Lec 1',
      courseTitle: 'CS',
      blockType: 'paragraph' as const,
      snippet: 'Stale hit',
      audioStartMs: 1000,
      rank: -1,
    };

    // Whitespace SearchResults when searchQuery is '' must NOT pollute searchQuery or searchHits
    transport.emit({
      type: 'SearchResults',
      payload: { query: '   ', hits: [staleHit] },
    });
    expect(bridge.getSnapshot().searchQuery).toBe('');
    expect(bridge.getSnapshot().searchHits).toEqual([]);

    // Active query 'b ' rejects trimmed-equal SearchResults('b')
    bridge.search('b ');
    transport.emit({
      type: 'SearchResults',
      payload: { query: 'b', hits: [staleHit] },
    });
    expect(bridge.getSnapshot().searchQuery).toBe('b ');
    expect(bridge.getSnapshot().searchHits).toEqual([]);

    // Exact match 'b ' is accepted, and clearing to '' clears searchHits immediately
    transport.emit({
      type: 'SearchResults',
      payload: { query: 'b ', hits: [staleHit] },
    });
    expect(bridge.getSnapshot().searchHits).toEqual([staleHit]);

    bridge.search('');
    expect(bridge.getSnapshot().searchQuery).toBe('');
    expect(bridge.getSnapshot().searchHits).toEqual([]);

    bridge.dispose();
  });

  it('rejects ApplyPatchOps replace whose replacement.id collides with an existing user_locked block', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    const receivedPatches: number[] = [];
    bridge.subscribePatches((p) => receivedPatches.push(p.revision));
    bridge.start();

    const bLocked = makeBlock({
      id: 'b_locked',
      sortKey: 'a0',
      contentMd: 'Locked',
      status: 'user_locked',
      revision: 1,
    });
    const bOther = makeBlock({
      id: 'b_other',
      sortKey: 'a1',
      contentMd: 'Other draft',
      status: 'draft',
      revision: 1,
    });

    transport.emit({
      type: 'HydrateState',
      payload: {
        courses: [],
        activeCourseId: null,
        lectures: [],
        activeLectureId: 'l_1',
        blocks: [bLocked, bOther],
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

    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 2,
        mutations: [
          {
            type: 'replace',
            retractedBlockId: 'b_other',
            replacement: makeBlock({
              id: 'b_locked',
              sortKey: 'a1',
              contentMd: 'Overwritten via replace!',
              status: 'draft',
              revision: 2,
            }),
          },
        ],
      },
    });

    expect(bridge.getSnapshot().blocks).toEqual([bLocked, bOther]);
    expect(receivedPatches).toEqual([]);

    bridge.dispose();
  });

  it('markBlockLocallyLocked protects active edit block from ApplyPatchOps before UserEditBlock fires without emitting wire messages', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    bridge.start();

    const b1 = makeBlock({ id: 'b_1', contentMd: 'Draft', status: 'draft', revision: 1 });
    transport.emit({
      type: 'HydrateState',
      payload: {
        courses: [],
        activeCourseId: null,
        lectures: [],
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

    const sentBefore = transport.sent.length;
    bridge.markBlockLocallyLocked('l_1', 'b_1');
    expect(transport.sent.length).toBe(sentBefore);
    expect(bridge.getSnapshot().blocks[0]?.status).toBe('user_locked');

    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'b_1', reason: 'Retracted' }],
      },
    });
    expect(bridge.getSnapshot().blocks).toHaveLength(1);
    expect(bridge.getSnapshot().blocks[0]?.id).toBe('b_1');

    bridge.dispose();
  });

  it('persists SaveAnchor in sessionStorage, sends anchorBlockId in Ready after reload, surfaces restoreAnchorBlockId on HydrateState, and clears on stop/delete', () => {
    const transport1 = new MemoryTransport();
    const bridge1 = new NativeBridge(transport1);
    bridge1.start();
    expect(transport1.sent[0]).toEqual({ type: 'Ready', payload: { anchorBlockId: null } });

    bridge1.saveAnchor('l_1', 'b_2');
    vi.advanceTimersByTime(300);
    bridge1.dispose();

    // Simulate page reload with a fresh NativeBridge
    const transport2 = new MemoryTransport();
    const bridge2 = new NativeBridge(transport2);
    bridge2.start();
    expect(transport2.sent[0]).toEqual({ type: 'Ready', payload: { anchorBlockId: 'b_2' } });

    // HydrateState for matching lecture & block surfaces restoreAnchorBlockId
    transport2.emit({
      type: 'HydrateState',
      payload: {
        courses: [],
        activeCourseId: null,
        lectures: [],
        activeLectureId: 'l_1',
        blocks: [
          makeBlock({ id: 'b_1', sortKey: 'a0' }),
          makeBlock({ id: 'b_2', sortKey: 'a1' }),
        ],
        revision: 2,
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
    expect(bridge2.getSnapshot().restoreAnchorBlockId).toBe('b_2');

    bridge2.clearRestoreAnchor();
    expect(bridge2.getSnapshot().restoreAnchorBlockId).toBeNull();

    // StopLecture clears saved anchor for l_1
    bridge2.stopLecture('l_1');
    bridge2.dispose();

    const transport3 = new MemoryTransport();
    const bridge3 = new NativeBridge(transport3);
    bridge3.start();
    expect(transport3.sent[0]).toEqual({ type: 'Ready', payload: { anchorBlockId: null } });
    bridge3.dispose();
  });

  it('cancels pending debounced saveAnchor when stopLecture(lectureId) is called within 300ms', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    bridge.start();

    bridge.saveAnchor('l1', 'b4');
    vi.advanceTimersByTime(50);
    bridge.stopLecture('l1');
    vi.advanceTimersByTime(350);

    expect(readSavedAnchor()).toBeNull();
    expect(transport.sent.filter((m) => m.type === 'SaveAnchor')).toHaveLength(0);
    bridge.dispose();
  });

  it('cancels pending debounced saveAnchor when deleteLecture(lectureId) is called within 300ms', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    bridge.start();

    bridge.saveAnchor('l1', 'b4');
    vi.advanceTimersByTime(50);
    bridge.deleteLecture('l1');
    vi.advanceTimersByTime(350);

    expect(readSavedAnchor()).toBeNull();
    expect(transport.sent.filter((m) => m.type === 'SaveAnchor')).toHaveLength(0);
    bridge.dispose();
  });

  it('clears pendingRestoreAnchor, pending anchor timer, and savedAnchor on deleteCourse and HydrateState with activeLectureId=null', () => {
    const transport1 = new MemoryTransport();
    const bridge1 = new NativeBridge(transport1);
    bridge1.start();

    transport1.emit({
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
            id: 'l1',
            courseId: 'c_1',
            title: 'Lecture 1',
            startedAt: 1,
            endedAt: 2,
            durationMs: 1000,
            audioPath: '',
            status: 'COMPLETED',
          },
        ],
        activeLectureId: 'l1',
        blocks: [makeBlock({ id: 'b4', lectureId: 'l1' })],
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

    writeSavedAnchor('l1', 'b4');
    bridge1.saveAnchor('l1', 'b4');
    vi.advanceTimersByTime(50);
    bridge1.deleteCourse('c_1');
    vi.advanceTimersByTime(350);

    expect(readSavedAnchor()).toBeNull();
    expect(transport1.sent.filter((m) => m.type === 'SaveAnchor')).toHaveLength(0);
    bridge1.dispose();

    // HydrateState with activeLectureId === null clears pendingRestoreAnchor & savedAnchor
    writeSavedAnchor('l1', 'b4');
    const transport2 = new MemoryTransport();
    const bridge2 = new NativeBridge(transport2);
    bridge2.start();
    expect(transport2.sent[0]).toEqual({ type: 'Ready', payload: { anchorBlockId: 'b4' } });

    transport2.emit({
      type: 'HydrateState',
      payload: {
        courses: [],
        activeCourseId: null,
        lectures: [],
        activeLectureId: null,
        blocks: [],
        revision: 2,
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
    expect(readSavedAnchor()).toBeNull();

    // Subsequent HydrateState for l1 must NOT restore the cleared anchor
    transport2.emit({
      type: 'HydrateState',
      payload: {
        courses: [],
        activeCourseId: 'c_1',
        lectures: [],
        activeLectureId: 'l1',
        blocks: [makeBlock({ id: 'b4', lectureId: 'l1' })],
        revision: 3,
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
    expect(bridge2.getSnapshot().restoreAnchorBlockId).toBeNull();
    bridge2.dispose();
  });

  it('applies disjoint out-of-order ApplyPatchOps (rev=7 then rev=6) without dropping rev=6 while protecting newer block revisions and rejecting <= hydratedRevision', () => {
    const transport = new MemoryTransport();
    const bridge = new NativeBridge(transport);
    const patchEvents: Array<{ revision: number; ids: string[] }> = [];
    bridge.subscribePatches((p) => {
      patchEvents.push({
        revision: p.revision,
        ids: p.mutations.map((m) =>
          m.type === 'insert' || m.type === 'update'
            ? m.block.id
            : m.type === 'replace'
              ? m.replacement.id
              : m.blockId,
        ),
      });
    });
    bridge.start();

    transport.emit({
      type: 'HydrateState',
      payload: {
        courses: [],
        activeCourseId: null,
        lectures: [],
        activeLectureId: 'l_1',
        blocks: [makeBlock({ id: 'b_1', sortKey: 'a0', contentMd: 'Hydrated rev 5', revision: 5 })],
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

    // User edit commits rev=7 first
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 7,
        mutations: [
          {
            type: 'update',
            block: makeBlock({
              id: 'b_1',
              sortKey: 'a0',
              contentMd: 'User edit rev 7',
              status: 'user_locked',
              revision: 7,
            }),
          },
        ],
      },
    });

    // Late pipeline PatchCommitted rev=6 arrives after rev=7 with disjoint insert b_2 AND stale update on b_1
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 6,
        mutations: [
          {
            type: 'update',
            block: makeBlock({
              id: 'b_1',
              sortKey: 'a0',
              contentMd: 'Stale rev 6 overwrite',
              status: 'draft',
              revision: 6,
            }),
          },
          {
            type: 'insert',
            afterBlockId: 'b_1',
            block: makeBlock({
              id: 'b_2',
              sortKey: 'a1',
              contentMd: 'Disjoint AI block rev 6',
              status: 'draft',
              revision: 6,
            }),
          },
        ],
      },
    });

    // Duplicate rev=6 and <= hydratedRevision rev=5 must still be rejected
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 6,
        mutations: [
          {
            type: 'insert',
            block: makeBlock({ id: 'b_dup', sortKey: 'a2', contentMd: 'Dup rev 6', revision: 6 }),
          },
        ],
      },
    });
    transport.emit({
      type: 'ApplyPatchOps',
      payload: {
        lectureId: 'l_1',
        revision: 5,
        mutations: [
          {
            type: 'insert',
            block: makeBlock({ id: 'b_old', sortKey: 'a3', contentMd: 'Old rev 5', revision: 5 }),
          },
        ],
      },
    });

    expect(bridge.getSnapshot().blocks.map((b) => b.id)).toEqual(['b_1', 'b_2']);
    expect(bridge.getSnapshot().blocks[0]?.contentMd).toBe('User edit rev 7');
    expect(bridge.getSnapshot().revision).toBe(7);
    expect(patchEvents).toEqual([
      { revision: 7, ids: ['b_1'] },
      { revision: 6, ids: ['b_2'] },
    ]);

    bridge.dispose();
  });

  it('migrates legacy saved anchor key to keyleaf:saved_anchor on first read', () => {
    sessionStorage.setItem(
      LEGACY_ANCHOR_STORAGE_KEY,
      JSON.stringify({ lectureId: 'l_legacy', blockId: 'b_legacy' }),
    );
    expect(readSavedAnchor()).toEqual({ lectureId: 'l_legacy', blockId: 'b_legacy' });
    expect(sessionStorage.getItem(ANCHOR_STORAGE_KEY)).toBe(
      JSON.stringify({ lectureId: 'l_legacy', blockId: 'b_legacy' }),
    );
    expect(sessionStorage.getItem(LEGACY_ANCHOR_STORAGE_KEY)).toBeNull();
  });
});
