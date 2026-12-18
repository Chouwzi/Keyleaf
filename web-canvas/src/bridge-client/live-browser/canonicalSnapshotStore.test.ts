import { describe, expect, it, vi } from 'vitest';
import { AudioRecoveryStore } from './audioRecoveryStore';
import {
  CanonicalSnapshotStore,
  canSwitchStyleWithoutSnapshot,
  computeCanonicalSourceSignature,
  reconcileUserEditsAcrossStyleSwitch,
} from './canonicalSnapshotStore';
import {
  LiveSessionController,
  type HostedSessionAdapter,
} from './liveSessionController';
import { encodePcm16Wav, type BrowserAudioSessionFactory } from './pcAudioEngine';
import {
  filterPublicTranscriptSegments,
  SessionTranscriptStore,
} from './sessionTranscriptStore';
import { PcNotebookStore } from './pcStorage';
import type { FinalReviewDepth, NoteBlock, NoteSummaryStyle } from '../types';

function makeBlock(overrides: Partial<NoteBlock> & Pick<NoteBlock, 'id' | 'sortKey'>): NoteBlock {
  return {
    lectureId: 'lec_snap_1',
    type: 'bullet',
    contentMd: '- Pattern Sliding Window tối ưu vòng lặp lồng nhau về O(n).',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 10_000,
    audioEndMs: 20_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeMemStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (idx) => Array.from(map.keys())[idx] ?? null,
    removeItem: (k) => {
      map.delete(k);
    },
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

function makeToneWav(durationSec = 1): Uint8Array {
  const samples = new Float32Array(16_000 * durationSec);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / 16_000) * 0.25;
  }
  return encodePcm16Wav(samples, 16_000);
}

/**
 * In-memory fake IndexedDB backing map supporting `get`, `getAll`, `put`, `delete`, `clear`,
 * allowing deterministic page-reload & Sign-Out disk-purge tests without touching real IDB.
 */
function createFakeScopedIdbRegistry() {
  const dbs = new Map<string, Map<string, unknown>>();

  const openDatabase = async (dbName: string): Promise<IDBDatabase | null> => {
    let table = dbs.get(dbName);
    if (!table) {
      table = new Map<string, unknown>();
      dbs.set(dbName, table);
    }
    const backing = table;
    const fakeDb = {
      close: vi.fn(),
      transaction: (_storeName: string, _mode: IDBTransactionMode) => {
        const tx: {
          oncomplete: (() => void) | null;
          onerror: (() => void) | null;
          onabort: (() => void) | null;
          objectStore: () => Record<string, unknown>;
        } = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: () => ({
            get: (key: string) => {
              const req: { result?: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                req.result = backing.get(key);
                req.onsuccess?.();
              });
              return req;
            },
            getAll: () => {
              const req: { result?: unknown[]; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                req.result = [...backing.values()];
                req.onsuccess?.();
              });
              return req;
            },
            put: (value: { lectureId: string }) => {
              backing.set(value.lectureId, structuredClone(value));
              queueMicrotask(() => tx.oncomplete?.());
            },
            delete: (key: string) => {
              backing.delete(key);
              queueMicrotask(() => tx.oncomplete?.());
            },
            clear: () => {
              backing.clear();
              queueMicrotask(() => tx.oncomplete?.());
            },
          }),
        };
        return tx;
      },
    };
    return fakeDb as unknown as IDBDatabase;
  };

  return { dbs, openDatabase };
}

function createControllerHarness(options: {
  store?: PcNotebookStore;
  audioSessionFactory?: BrowserAudioSessionFactory;
  audioRecoveryStore?: AudioRecoveryStore;
  transcriptStore?: SessionTranscriptStore;
  snapshotStore?: CanonicalSnapshotStore;
  completeAudioChunk?: ReturnType<typeof vi.fn>;
  consolidateDrafts?: ReturnType<typeof vi.fn>;
  hosted?: HostedSessionAdapter;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  summaryStyle?: NoteSummaryStyle;
  finalReviewDepth?: FinalReviewDepth;
} = {}) {
  const store = options.store ?? new PcNotebookStore({ storage: makeMemStorage() });
  store.saveSettings({
    ...store.getSettings(),
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'test-key',
    liveModel: 'gemini-3.1-flash-lite',
    consolidatorModel: 'gemini-3.1-flash-lite',
  });
  const clock = options.clock ?? (() => 1_700_000_120_000);
  const audioRecoveryStore =
    options.audioRecoveryStore ?? new AudioRecoveryStore({ useMemoryOnly: true, clock });
  const transcriptStore =
    options.transcriptStore ?? new SessionTranscriptStore({ useMemoryOnly: true, clock });
  const snapshotStore =
    options.snapshotStore ?? new CanonicalSnapshotStore({ useMemoryOnly: true, clock });
  const completeAudioChunk = options.completeAudioChunk ?? vi.fn();
  const consolidateDrafts = options.consolidateDrafts ?? vi.fn();

  const controller = new LiveSessionController({
    store,
    audioSessionFactory: options.audioSessionFactory ?? (vi.fn() as never),
    audioRecoveryStore,
    transcriptStore,
    snapshotStore,
    hosted: options.hosted,
    aiClient: {
      testConnection: vi.fn(),
      completeAudioChunk: completeAudioChunk as never,
      consolidateDrafts: consolidateDrafts as never,
    },
    enableWebSpeechPreview: false,
    clock,
    sleep: options.sleep,
    delegate: {
      getCaptureMode: () => 'mic',
      getCapturePreferences: () => ({
        ...store.getPreferences(),
        summaryStyle: options.summaryStyle ?? 'study',
        finalReviewDepth: options.finalReviewDepth ?? 'standard',
        noteLanguage: 'vi',
      }),
      getRefinementProgressScale: () => 1,
      resetPlayer: vi.fn(),
      onCaptureStateChanged: vi.fn(),
      onCaptureTelemetry: vi.fn(),
      onCapturePendingChange: vi.fn(),
      onNotebookReset: vi.fn(),
      onPlaybackReset: vi.fn(),
      onBlockDeltas: vi.fn(),
      onLectureListChanged: vi.fn(),
      onLiveCaption: vi.fn(),
      onRefinementStatus: vi.fn(),
    },
  });

  return {
    store,
    controller,
    audioRecoveryStore,
    transcriptStore,
    snapshotStore,
    completeAudioChunk,
    consolidateDrafts,
  };
}

describe('CanonicalSnapshotStore, SessionTranscriptStore & Lossless Style Toggling', () => {
  it('persists timestamped transcripts with overlap stitching and enforces strict cross-account scopeEpoch isolation', async () => {
    const store = new SessionTranscriptStore({ useMemoryOnly: true });
    store.setUserScope('user_alpha');
    expect(store.getActiveDbName()).toContain('__u_user_alpha');

    await store.appendSegment('lec_1', {
      startMs: 0,
      endMs: 15_000,
      verbatimHeard: 'Hôm nay chúng ta học về thuật toán Sliding Window',
    });
    await store.appendSegment('lec_1', {
      startMs: 14_000,
      endMs: 30_000,
      verbatimHeard: 'Sliding Window giúp giảm độ phức tạp xuống O(n)',
    });

    const segsAlpha = await store.getSegments('lec_1');
    expect(segsAlpha).toHaveLength(2);
    expect(segsAlpha[1]!.verbatimHeard).toContain('O(n)');

    const prevEpoch = store.getScopeEpoch();
    store.setUserScope('user_beta');
    expect(store.getScopeEpoch()).toBeGreaterThan(prevEpoch);
    expect(await store.getSegments('lec_1')).toEqual([]);

    store.setUserScope(null);
    expect(store.getUserScope()).toBeNull();
    expect(await store.getSegments('lec_1')).toEqual([]);
  });

  it('enforces secondary-device honesty rule (forward compression allowed, hallucinated expansion refused) and preserves user edits', () => {
    expect(canSwitchStyleWithoutSnapshot('auto', 'concise')).toEqual({ allowed: true });
    expect(canSwitchStyleWithoutSnapshot('study', 'concise')).toEqual({ allowed: true });
    expect(canSwitchStyleWithoutSnapshot('study', 'meeting')).toEqual({ allowed: true });
    expect(canSwitchStyleWithoutSnapshot('concise', 'study')).toEqual({
      allowed: false,
      reason: 'cannot_expand_compressed_without_snapshot',
    });
    expect(canSwitchStyleWithoutSnapshot('concise', 'auto')).toEqual({
      allowed: false,
      reason: 'cannot_expand_compressed_without_snapshot',
    });
    expect(canSwitchStyleWithoutSnapshot('meeting', 'study')).toEqual({
      allowed: false,
      reason: 'cannot_expand_compressed_without_snapshot',
    });

    const cachedBrief: NoteBlock[] = [
      makeBlock({ id: 'brief_1', sortKey: '0001', type: 'callout', calloutKind: 'note', contentMd: 'Kết luận nhanh.' }),
    ];
    const currentBlocksWithUserEdits: NoteBlock[] = [
      ...cachedBrief,
      makeBlock({
        id: 'user_note_99',
        sortKey: '0002',
        type: 'paragraph',
        status: 'user_locked',
        contentMd: 'Ghi chú riêng của tôi: nhớ ôn bài thi thứ Sáu.',
      }),
      makeBlock({
        id: 'private_note_7',
        sortKey: '0003',
        type: 'paragraph',
        status: 'stable',
        contentMd: 'Ghi chú riêng tư tuyệt mật.',
      }),
    ];
    const reconciled = reconcileUserEditsAcrossStyleSwitch(
      cachedBrief,
      currentBlocksWithUserEdits,
      { user_note_99: 'created_by_user' },
      new Set(['private_note_7']),
    );
    expect(reconciled.preservedUserEditCount).toBe(1);
    expect(reconciled.blocks.some((b) => b.id === 'user_note_99')).toBe(true);
    expect(reconciled.blocks.some((b) => b.id === 'private_note_7')).toBe(true);
  });

  it('splices late-recovered blocks into canonical snapshot, invalidates stale views, and flags lateRecoveryRefresh only on compressed views', async () => {
    const snapStore = new CanonicalSnapshotStore({ useMemoryOnly: true });
    const baseBlocks: NoteBlock[] = [
      makeBlock({ id: 'b1', sortKey: '0001', contentMd: '- Phần mở đầu buổi học.' }),
      makeBlock({ id: 'bm_gap', sortKey: '0002', type: 'audio_bookmark', contentMd: 'Missed audio 02:00' }),
    ];
    const snap = await snapStore.ensureCanonicalSnapshot('lec_rec', baseBlocks, {
      activeStyle: 'concise',
      transcriptSegmentCount: 1,
    });
    await snapStore.saveStyleView('lec_rec', {
      style: 'concise',
      sourceSignature: snap.sourceSignature,
      blocks: [makeBlock({ id: 'brief_old', sortKey: '0001', contentMd: 'Tóm tắt cũ.' })],
      userLockedPreservedCount: 0,
    });

    const updated = await snapStore.recordLateBackfillIntoSnapshot(
      'lec_rec',
      [
        makeBlock({
          id: 'recovered_1',
          sortKey: '0002V',
          contentMd: '- Phần kiến thức vừa được khôi phục từ 02:00-02:30.',
        }),
      ],
      {
        retractedBookmarkIds: ['bm_gap'],
        rangeLabel: '02:00–02:30',
        clipCount: 1,
        transcriptSegmentCount: 2,
      },
    );

    expect(updated).not.toBeNull();
    expect(updated!.canonicalBlocks.some((b) => b.id === 'bm_gap')).toBe(false);
    expect(updated!.canonicalBlocks.some((b) => b.id === 'recovered_1')).toBe(true);
    expect(updated!.sourceSignature).not.toBe(snap.sourceSignature);
    expect(await snapStore.getCachedStyleView('lec_rec', 'concise')).toBeNull();
    expect(updated!.lateRecoveryRefresh).toMatchObject({ count: 1, rangeLabel: '02:00–02:30' });

    await snapStore.clearLateRecoveryRefresh('lec_rec');
    expect((await snapStore.getRecord('lec_rec'))?.lateRecoveryRefresh).toBeNull();
    expect(computeCanonicalSourceSignature(baseBlocks)).toBe(
      computeCanonicalSourceSignature([...baseBlocks].reverse()),
    );
  });

  it('toggles Study <-> Key Brief in 0ms from IDB view cache without extra AI calls while preserving user-created blocks', async () => {
    const consolidateMock = vi.fn(async () => ({
      rawContent: JSON.stringify({
        ops: [
          {
            op: 'replace_block',
            target_id: 's2',
            type: 'callout',
            callout_kind: 'note',
            content_md: 'Sliding Window tối ưu dãy con liên tiếp về $O(n)$ nhờ Hash Map đếm tần suất.',
            target_status: 'stable',
          },
        ],
      }),
      latencyMs: 10,
    }));
    const { store, controller } = createControllerHarness({ consolidateDrafts: consolidateMock });
    const course = store.saveCourse({ title: 'DSA', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Sliding Window');
    store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: 1_700_000_050_000 });
    store.setBlocks(lecture.id, [
      makeBlock({ id: 's1', lectureId: lecture.id, sortKey: '0001', type: 'h2', contentMd: 'Kỹ thuật Sliding Window' }),
      makeBlock({
        id: 's2',
        lectureId: lecture.id,
        sortKey: '0002',
        type: 'bullet',
        contentMd: '- Sliding Window tối ưu bài toán dãy con liên tiếp từ $O(n^2)$ về $O(n)$.',
      }),
      makeBlock({
        id: 's3',
        lectureId: lecture.id,
        sortKey: '0003',
        type: 'bullet',
        contentMd: '- Dùng Hash Map đếm tần suất ký tự trong cửa sổ hiện tại.',
      }),
    ]);

    const toBrief = await controller.switchLectureStyle(lecture.id, 'concise');
    expect(toBrief.ok).toBe(true);
    expect(toBrief.fromCache).toBe(false);
    expect(consolidateMock).toHaveBeenCalledTimes(1);
    expect(controller.getLectureStyleState(lecture.id).activeStyle).toBe('concise');

    const userNote = makeBlock({
      id: 'user_extra',
      lectureId: lecture.id,
      sortKey: '0009',
      type: 'paragraph',
      status: 'user_locked',
      contentMd: 'Ghi chú cá nhân: hỏi thầy về biên left == right.',
    });
    store.setBlocks(lecture.id, [...store.getBlocks(lecture.id), userNote]);
    controller.recordUserBlockEdit(lecture.id, 'user_extra', 'created_by_user');

    const backToStudy = await controller.switchLectureStyle(lecture.id, 'study');
    expect(backToStudy.ok).toBe(true);
    expect(backToStudy.fromCache).toBe(true);
    expect(backToStudy.preservedUserEditCount).toBe(1);
    expect(consolidateMock).toHaveBeenCalledTimes(1);
    expect(store.getBlocks(lecture.id).some((b) => b.id === 's2')).toBe(true);
    expect(store.getBlocks(lecture.id).some((b) => b.id === 'user_extra')).toBe(true);

    const backToBrief = await controller.switchLectureStyle(lecture.id, 'concise');
    expect(backToBrief.ok).toBe(true);
    expect(backToBrief.fromCache).toBe(true);
    expect(consolidateMock).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('intercepts PR 1 late audio recovery on compressed Key Brief views, updates canonical snapshot + transcripts silently, surfaces refresh chip, and supports 1-click refresh', async () => {
    const consolidateMock = vi
      .fn()
      .mockResolvedValueOnce({
        rawContent: JSON.stringify({
          ops: [
            {
              op: 'replace_blocks',
              target_ids: ['b_h2', 'bm_late_1', 'b_tail'],
              replacements: [
                {
                  type: 'callout',
                  callout_kind: 'note',
                  content_md: 'Tóm tắt nhanh: Sliding Window $O(n)$ dùng Hash Map và kỹ thuật cửa sổ trượt.',
                },
                {
                  type: 'bullet',
                  content_md: '- Cửa sổ trượt duy trì tần suất ký tự tuyến tính $O(n)$.',
                },
              ],
            },
          ],
        }),
        latencyMs: 10,
      })
      .mockResolvedValueOnce({
        rawContent: JSON.stringify({
          ops: [
            {
              op: 'update_block',
              target_id: 'b_tail',
              type: 'callout',
              callout_kind: 'note',
              content_md: 'Tóm tắt nhanh (đã cập nhật): Sliding Window $O(n)$ và Binary Search on Answer $O(n \\log M)$.',
              target_status: 'stable',
            },
          ],
        }),
        latencyMs: 10,
      });

    const completeAudioChunk = vi.fn().mockResolvedValue({
      rawContent: JSON.stringify({
        verbatim_heard: 'Binary Search trên không gian đáp án giúp giải bài toán đơn điệu trong O(n log M).',
        no_lecture_content: false,
        ops: [
          {
            op: 'append_block',
            type: 'bullet',
            content_md: '- Binary Search on Answer xử lý hàm đơn điệu trong $O(n \\log M)$.',
          },
        ],
      }),
      latencyMs: 12,
    });

    const { store, controller, audioRecoveryStore, snapshotStore, transcriptStore } =
      createControllerHarness({ completeAudioChunk, consolidateDrafts: consolidateMock });

    const course = store.saveCourse({ title: 'DSA', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Backfill + Brief');
    store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: 1_700_000_100_000 });

    const bmBlock = makeBlock({
      id: 'bm_late_1',
      lectureId: lecture.id,
      sortKey: '0002',
      type: 'audio_bookmark',
      contentMd: 'Saved audio clip 02:00–02:30',
      audioStartMs: 120_000,
      audioEndMs: 150_000,
    });
    store.setBlocks(lecture.id, [
      makeBlock({ id: 'b_h2', lectureId: lecture.id, sortKey: '0001', type: 'h2', contentMd: 'Sliding Window' }),
      bmBlock,
      makeBlock({
        id: 'b_tail',
        lectureId: lecture.id,
        sortKey: '0003',
        type: 'bullet',
        contentMd: '- Duy trì cửa sổ trượt $O(n)$ với Hash Map để đếm tần suất ký tự.',
      }),
    ]);

    await audioRecoveryStore.saveFailedClip(
      {
        bookmarkBlockId: bmBlock.id,
        lectureId: lecture.id,
        startMs: 120_000,
        endMs: 150_000,
        state: 'queued',
        originServiceMode: 'personal',
        failureCategory: 'network',
        configFingerprintAtFailure: 'fp_test',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 1,
        nextAutoRetryAtMs: 1_700_000_200_000,
        createdAtMs: 1_700_000_090_000,
        updatedAtMs: 1_700_000_090_000,
      },
      makeToneWav(),
    );

    const switched = await controller.switchLectureStyle(lecture.id, 'concise');
    expect(switched.ok).toBe(true);

    await controller.hydrateAudioRecovery({ pruneOrphans: false });
    await controller.audioRecoveryBridge.retryClip(lecture.id, bmBlock.id);

    await vi.waitFor(() => {
      expect(controller.getLectureStyleState(lecture.id).lateRecoveryRefresh).toMatchObject({
        count: 1,
        rangeLabel: '02:00–02:30',
      });
    });

    const activeBriefBlocks = store.getBlocks(lecture.id).filter((b) => b.status !== 'retracted');
    expect(activeBriefBlocks.some((b) => b.id === bmBlock.id)).toBe(false);
    expect(activeBriefBlocks.some((b) => b.contentMd.includes('Binary Search on Answer'))).toBe(false);

    const updatedSnap = await snapshotStore.getRecord(lecture.id);
    expect(updatedSnap?.canonicalBlocks.some((b) => b.contentMd.includes('Binary Search on Answer'))).toBe(true);
    const savedTranscripts = await transcriptStore.getSegments(lecture.id);
    expect(savedTranscripts.some((s) => s.verbatimHeard.includes('Binary Search'))).toBe(true);

    const refreshed = await controller.refreshCompressedStyleFromSnapshot(lecture.id);
    expect(refreshed.ok).toBe(true);
    expect(refreshed.fromCache).toBe(false);
    expect(controller.getLectureStyleState(lecture.id).lateRecoveryRefresh).toBeNull();

    controller.dispose();
  });

  it('aborts mid-flight switchLectureStyle cleanly on handleUserScopeChange without leaking User A blocks into User B', async () => {
    let releaseAi!: () => void;
    const aiStarted = new Promise<void>((resolve) => {
      releaseAi = resolve;
    });
    let resolveAiResponse!: (v: { rawContent: string; latencyMs: number }) => void;
    const aiGate = new Promise<{ rawContent: string; latencyMs: number }>((resolve) => {
      resolveAiResponse = resolve;
    });

    const { store, controller, snapshotStore, transcriptStore } = createControllerHarness({
      consolidateDrafts: vi.fn(async () => {
        releaseAi();
        return aiGate;
      }),
    });
    const course = store.saveCourse({ title: 'User A Course', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'User A Lecture');
    store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: 1_700_000_050_000 });
    store.setBlocks(lecture.id, [
      makeBlock({ id: 'ua_1', lectureId: lecture.id, sortKey: '0001', contentMd: '- Nội dung riêng của User A.' }),
      makeBlock({ id: 'ua_2', lectureId: lecture.id, sortKey: '0002', contentMd: '- Công thức độc quyền của User A.' }),
    ]);

    const switchPromise = controller.switchLectureStyle(lecture.id, 'concise');
    await aiStarted;

    await controller.handleUserScopeChange({ nextUserId: 'user_b', isSignOut: true });
    store.clearDocumentDataInMemory();
    resolveAiResponse({ rawContent: '{"ops":[]}', latencyMs: 15 });

    const res = await switchPromise;
    expect(res.ok).toBe(false);
    expect(snapshotStore.getUserScope()).toBe('user_b');
    expect(transcriptStore.getUserScope()).toBe('user_b');
    expect(await snapshotStore.getRecord(lecture.id)).toBeNull();
    expect(store.getBlocks(lecture.id)).toEqual([]);

    controller.dispose();
  });

  it('F1 regression: applyLiveStyleNow mid-recording never freezes canonical snapshot early; blocks recorded after apply survive Stop and style toggling', async () => {
    let emitAudioChunk!: (chunk: { wavBytes: Uint8Array; startMs: number; endMs: number }) => void;
    const audioSessionFactory: BrowserAudioSessionFactory = (callbacks) => {
      emitAudioChunk = (chunk) => callbacks.onSpeechChunk(chunk);
      return {
        start: vi.fn().mockResolvedValue(undefined),
        pause: vi.fn(),
        resume: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(null),
      };
    };

    const completeAudioChunk = vi
      .fn()
      .mockResolvedValueOnce({
        rawContent: JSON.stringify({
          verbatim_heard: 'Phần một giới thiệu Two Pointers giải mảng đã sắp xếp trong O(n).',
          no_lecture_content: false,
          ops: [
            {
              op: 'append_block',
              type: 'bullet',
              content_md: '- Two Pointers duyệt hai đầu mảng đã sắp xếp với độ phức tạp $O(n)$.',
            },
          ],
        }),
        latencyMs: 10,
      })
      .mockResolvedValueOnce({
        rawContent: JSON.stringify({
          verbatim_heard: 'Phần hai trình bày Prefix Sum tính tổng đoạn con trong O(1).',
          no_lecture_content: false,
          ops: [
            {
              op: 'append_block',
              type: 'bullet',
              content_md: '- Prefix Sum tiền xử lý $O(n)$ giúp truy vấn tổng đoạn con trong $O(1)$.',
            },
          ],
        }),
        latencyMs: 10,
      });

    const consolidateDrafts = vi.fn(async () => ({
      rawContent: JSON.stringify({ ops: [] }),
      latencyMs: 10,
    }));

    const { store, controller, snapshotStore } = createControllerHarness({
      audioSessionFactory,
      completeAudioChunk,
      consolidateDrafts,
      summaryStyle: 'study',
    });

    const course = store.saveCourse({ title: 'DSA', colorHex: '#2563EB', glossaryHint: '' });
    const started = await controller.startCapture(course.id, 'Live Mid-Switch Session');
    expect(started.ok).toBe(true);
    const lectureId = started.ok ? started.lectureId : '';

    // Chunk 1 before mid-live style switch
    emitAudioChunk({ wavBytes: makeToneWav(), startMs: 0, endMs: 15_000 });
    await vi.waitFor(() => {
      expect(store.getBlocks(lectureId).some((b) => b.contentMd.includes('Two Pointers'))).toBe(true);
    });

    // Mid-live style switch + Apply now MUST NOT freeze canonical snapshot prematurely
    const midSwitch = await controller.switchLectureStyle(lectureId, 'concise');
    expect(midSwitch.ok).toBe(true);
    expect(midSwitch.appliedLiveBiasOnly).toBe(true);
    const appliedNow = await controller.applyLiveStyleNow(lectureId);
    expect(appliedNow.ok).toBe(true);
    expect((await snapshotStore.getRecord(lectureId))?.canonicalBlocks ?? []).toHaveLength(0);

    // Chunk 2 AFTER applyLiveStyleNow
    emitAudioChunk({ wavBytes: makeToneWav(), startMs: 15_000, endMs: 30_000 });
    await vi.waitFor(() => {
      expect(store.getBlocks(lectureId).some((b) => b.contentMd.includes('Prefix Sum'))).toBe(true);
    });

    // Stop recording -> post-stop review captures FULL canonical snapshot (both Two Pointers + Prefix Sum!)
    await controller.stopRecordingSession(lectureId, true, false);
    const snapAfterStop = await snapshotStore.getRecord(lectureId);
    expect(snapAfterStop?.canonicalBlocks.some((b) => b.contentMd.includes('Two Pointers'))).toBe(true);
    expect(snapAfterStop?.canonicalBlocks.some((b) => b.contentMd.includes('Prefix Sum'))).toBe(true);

    // Switch concise -> study -> both chunks MUST survive!
    const toStudy = await controller.switchLectureStyle(lectureId, 'study');
    expect(toStudy.ok).toBe(true);
    const studyBlocks = store.getBlocks(lectureId);
    expect(studyBlocks.some((b) => b.contentMd.includes('Two Pointers'))).toBe(true);
    expect(studyBlocks.some((b) => b.contentMd.includes('Prefix Sum'))).toBe(true);

    // Resume capture on the stopped lecture -> capture Chunk 3 -> Stop -> switch styles -> all 3 survive!
    completeAudioChunk.mockResolvedValueOnce({
      rawContent: JSON.stringify({
        verbatim_heard: 'Phần ba nói về Monotonic Stack giải Next Greater Element trong O(n).',
        no_lecture_content: false,
        ops: [
          {
            op: 'append_block',
            type: 'bullet',
            content_md: '- Monotonic Stack tìm phần tử lớn hơn tiếp theo trong $O(n)$.',
          },
        ],
      }),
      latencyMs: 10,
    });
    const resumed = await controller.resumeCapture(lectureId);
    expect(resumed.ok).toBe(true);
    emitAudioChunk({ wavBytes: makeToneWav(), startMs: 30_000, endMs: 45_000 });
    await vi.waitFor(() => {
      expect(store.getBlocks(lectureId).some((b) => b.contentMd.includes('Monotonic Stack'))).toBe(true);
    });
    await controller.stopRecordingSession(lectureId, true, false);
    const snapAfterResume = await snapshotStore.getRecord(lectureId);
    expect(snapAfterResume?.canonicalBlocks.some((b) => b.contentMd.includes('Two Pointers'))).toBe(true);
    expect(snapAfterResume?.canonicalBlocks.some((b) => b.contentMd.includes('Prefix Sum'))).toBe(true);
    expect(snapAfterResume?.canonicalBlocks.some((b) => b.contentMd.includes('Monotonic Stack'))).toBe(true);

    controller.dispose();
  });

  it('F3 regression: reload hydrates CanonicalSnapshotStore before hydrateAudioRecovery(pruneOrphans=true) so off-canvas compressed bookmarks survive and stay intercepted', async () => {
    const fakeIdb = createFakeScopedIdbRegistry();
    const clock = () => 1_700_000_120_000;
    const sharedStorage = makeMemStorage();
    const store1 = new PcNotebookStore({ storage: sharedStorage });
    const course = store1.saveCourse({ title: 'OS', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store1.createLecture(course.id, 'Paging + Brief Reload');
    store1.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: 1_700_000_100_000 });

    const bmBlock = makeBlock({
      id: 'bm_reload_1',
      lectureId: lecture.id,
      sortKey: '0002',
      type: 'audio_bookmark',
      contentMd: 'Saved audio clip 01:00–01:30',
      audioStartMs: 60_000,
      audioEndMs: 90_000,
    });
    const briefBlock = makeBlock({
      id: 'brief_only_1',
      lectureId: lecture.id,
      sortKey: '0001',
      type: 'callout',
      calloutKind: 'note',
      contentMd: 'Tóm tắt nhanh: Phân trang ảo tránh phân mảnh ngoài.',
    });
    // Canvas currently displays compressed Key Brief (bookmark is off-canvas!)
    store1.setBlocks(lecture.id, [briefBlock]);

    // Session 1 persisted canonical snapshot containing bm_reload_1 into fake IDB
    const snapStore1 = new CanonicalSnapshotStore({ openDatabase: fakeIdb.openDatabase, clock });
    await snapStore1.ensureCanonicalSnapshot(
      lecture.id,
      [
        makeBlock({ id: 'c1', lectureId: lecture.id, sortKey: '0001', contentMd: '- Virtual memory dùng page table.' }),
        bmBlock,
        makeBlock({ id: 'c3', lectureId: lecture.id, sortKey: '0003', contentMd: '- TLB cache giảm truy cập RAM.' }),
      ],
      { activeStyle: 'concise', transcriptSegmentCount: 1 },
    );

    // Simulated Page Reload: brand-new CanonicalSnapshotStore (empty memoryByLecture!) over same fake IDB
    const snapStoreAfterReload = new CanonicalSnapshotStore({ openDatabase: fakeIdb.openDatabase, clock });
    expect(snapStoreAfterReload.getRecordSync(lecture.id)).toBeNull();

    const recoveryStoreAfterReload = new AudioRecoveryStore({ useMemoryOnly: true, clock });
    await recoveryStoreAfterReload.saveFailedClip(
      {
        bookmarkBlockId: bmBlock.id,
        lectureId: lecture.id,
        startMs: 60_000,
        endMs: 90_000,
        state: 'queued',
        originServiceMode: 'personal',
        failureCategory: 'network',
        configFingerprintAtFailure: 'fp_reload',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 1,
        nextAutoRetryAtMs: 1_700_000_200_000,
        createdAtMs: 1_700_000_090_000,
        updatedAtMs: 1_700_000_090_000,
      },
      makeToneWav(),
    );

    const completeAudioChunk = vi.fn().mockResolvedValue({
      rawContent: JSON.stringify({
        verbatim_heard: 'Page fault kích hoạt trình xử lý của hệ điều hành nạp khung trang từ đĩa.',
        no_lecture_content: false,
        ops: [
          {
            op: 'append_block',
            type: 'bullet',
            content_md: '- Page fault nạp frame từ ổ đĩa vào bộ nhớ vật lý.',
          },
        ],
      }),
      latencyMs: 10,
    });

    const { controller } = createControllerHarness({
      store: store1,
      audioRecoveryStore: recoveryStoreAfterReload,
      snapshotStore: snapStoreAfterReload,
      completeAudioChunk,
      clock,
    });

    // hydrateAudioRecovery({ pruneOrphans: true }) MUST preload snapshots first -> bookmark NOT pruned!
    await controller.hydrateAudioRecovery({ pruneOrphans: true });
    expect(recoveryStoreAfterReload.getPendingRecoveryCount(lecture.id)).toBe(1);
    expect(snapStoreAfterReload.getRecordSync(lecture.id)?.activeStyle).toBe('concise');

    // Retry clip on unopened compressed lecture -> intercepted cleanly, never dumped onto Brief!
    await controller.audioRecoveryBridge.retryClip(lecture.id, bmBlock.id);
    await vi.waitFor(() => {
      expect(controller.getLectureStyleState(lecture.id).lateRecoveryRefresh).toMatchObject({
        count: 1,
        rangeLabel: '01:00–01:30',
      });
    });
    expect(store1.getBlocks(lecture.id).some((b) => b.contentMd.includes('Page fault'))).toBe(false);
    expect(
      (await snapStoreAfterReload.getRecord(lecture.id))?.canonicalBlocks.some((b) =>
        b.contentMd.includes('Page fault'),
      ),
    ).toBe(true);

    controller.dispose();
  });

  it('F4 regression: purges signed-out cloud user IDB stores while preserving Guest DB, and excludes Private Notes from CanonicalSnapshotStore', async () => {
    const fakeIdb = createFakeScopedIdbRegistry();
    const clock = () => 1_700_000_120_000;
    const transcriptStore = new SessionTranscriptStore({ openDatabase: fakeIdb.openDatabase, clock });
    const snapshotStore = new CanonicalSnapshotStore({ openDatabase: fakeIdb.openDatabase, clock });

    // Seed Guest local DB first
    await transcriptStore.appendSegment('guest_lec', {
      startMs: 0,
      endMs: 5_000,
      verbatimHeard: 'Guest local lecture transcript stays intact.',
    });
    await snapshotStore.ensureCanonicalSnapshot(
      'guest_lec',
      [makeBlock({ id: 'g1', lectureId: 'guest_lec', sortKey: '0001', contentMd: '- Guest note.' })],
      { activeStyle: 'auto' },
    );

    const { store, controller } = createControllerHarness({
      transcriptStore,
      snapshotStore,
      consolidateDrafts: vi.fn(async () => ({ rawContent: '{"ops":[]}', latencyMs: 10 })),
      clock,
    });

    // Sign in as User A
    await controller.handleUserScopeChange({ nextUserId: 'user_alice', isSignOut: false });
    const course = store.saveCourse({ title: 'Private Course', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Confidential Session');
    store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: 1_700_000_100_000 });
    store.setBlocks(lecture.id, [
      makeBlock({ id: 'pub_1', lectureId: lecture.id, sortKey: '0001', contentMd: '- Nội dung bài học công khai.' }),
      makeBlock({ id: 'priv_1', lectureId: lecture.id, sortKey: '0002', contentMd: '- Mật khẩu nội bộ tuyệt mật.' }),
    ]);

    // Simulate Note Privacy marking `priv_1` private via NativeNotePrivacy hook
    const prevWin = (globalThis as { window?: unknown }).window;
    const memWinStorage = makeMemStorage();
    (globalThis as { window?: unknown }).window = {
      localStorage: memWinStorage,
      __KEYLEAF_NOTE_PRIVACY__: {
        snapshots: new Map([[lecture.id, JSON.stringify({ marked: ['priv_1'], publicIds: [] })]]),
        save: vi.fn().mockResolvedValue(true),
      },
    };

    try {
      await transcriptStore.appendSegment(lecture.id, {
        startMs: 0,
        endMs: 10_000,
        verbatimHeard: 'Alice cloud verbatim transcript.',
      });

      const switched = await controller.switchLectureStyle(lecture.id, 'concise');
      expect(switched.ok).toBe(true);

      // Private block MUST NOT be persisted in CanonicalSnapshotStore canonicalBlocks or styleViews,
      // while remaining intact on the live canvas!
      const aliceSnap = await snapshotStore.getRecord(lecture.id);
      expect(aliceSnap?.canonicalBlocks.some((b) => b.id === 'priv_1')).toBe(false);
      expect(aliceSnap?.styleViews.study?.blocks.some((b) => b.id === 'priv_1')).toBe(false);
      expect(aliceSnap?.styleViews.concise?.blocks.some((b) => b.id === 'priv_1')).toBe(false);
      expect(store.getBlocks(lecture.id).some((b) => b.id === 'priv_1')).toBe(true);

      const aliceTranscriptDbName = transcriptStore.getActiveDbName();
      const aliceSnapshotDbName = snapshotStore.getActiveDbName();
      expect(fakeIdb.dbs.get(aliceTranscriptDbName)?.size).toBeGreaterThan(0);
      expect(fakeIdb.dbs.get(aliceSnapshotDbName)?.size).toBeGreaterThan(0);

      // Sign Out User A -> Alice's IDB stores purged on disk; Guest DB untouched!
      await controller.handleUserScopeChange({ nextUserId: null, isSignOut: true });
      expect(fakeIdb.dbs.get(aliceTranscriptDbName)?.size).toBe(0);
      expect(fakeIdb.dbs.get(aliceSnapshotDbName)?.size).toBe(0);
      expect((await transcriptStore.getSegments('guest_lec')).length).toBe(1);
      expect((await snapshotStore.getRecord('guest_lec'))?.canonicalBlocks.length).toBe(1);
    } finally {
      if (prevWin === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWin;
      }
      controller.dispose();
    }
  });

  it('Security #1 regression: filters Private Note transcripts across BYOK, Ask Q&A, and Hosted AI, and short-circuits Hosted polish when all blocks are Private', async () => {
    const sentPayloads: string[] = [];
    const consolidateDrafts = vi.fn(async (_s: unknown, _sys: unknown, payloadJson: string) => {
      sentPayloads.push(payloadJson);
      return { rawContent: JSON.stringify({ ops: [] }), latencyMs: 10 };
    });
    const hostedPolishSpy = vi.fn(async () => ({
      deltas: [],
      fallbackModelUsed: null,
    }));
    let hostedActive = false;

    const { store, controller, transcriptStore } = createControllerHarness({
      consolidateDrafts,
      hosted: {
        isActive: () => hostedActive,
        getServiceFingerprintContext: () => ({ serviceMode: 'hosted', cloudBaseUrl: 'https://cloud.test' }),
        bridge: { polishLecture: hostedPolishSpy } as never,
        onFallbackModel: vi.fn(),
        classifyError: vi.fn() as never,
      },
    });
    const course = store.saveCourse({ title: 'Security', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Private Transcript Test');
    store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: 1_700_000_100_000 });
    store.setBlocks(lecture.id, [
      makeBlock({
        id: 'pub_blk',
        lectureId: lecture.id,
        sortKey: '0001',
        audioStartMs: 2_000,
        audioEndMs: 12_000,
        contentMd: '- Thuật toán Merge Sort có độ phức tạp O(n log n).',
      }),
      makeBlock({
        id: 'priv_blk',
        lectureId: lecture.id,
        sortKey: '0002',
        audioStartMs: 25_000,
        audioEndMs: 35_000,
        contentMd: '- Bí mật cá nhân: mã PIN ngân hàng 998877.',
      }),
    ]);

    await transcriptStore.appendSegment(lecture.id, {
      startMs: 2_000,
      endMs: 12_000,
      verbatimHeard: 'Merge Sort chia đôi mảng và trộn trong O(n log n).',
    });
    await transcriptStore.appendSegment(lecture.id, {
      startMs: 25_000,
      endMs: 35_000,
      verbatimHeard: 'Bí mật cá nhân mã PIN 998877 không được lộ ra ngoài.',
    });

    const privacyMap = new Map<string, string>([
      [lecture.id, JSON.stringify({ marked: ['priv_blk'], publicIds: [] })],
    ]);
    const prevWin = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: makeMemStorage(),
      __KEYLEAF_NOTE_PRIVACY__: { snapshots: privacyMap, save: vi.fn().mockResolvedValue(true) },
    };

    try {
      // 1. Ask Q&A / Hosted transcript reader excludes overlapping Private Note speech
      const recentForQa = controller.getRecentTranscripts(lecture.id);
      expect(recentForQa.join(' ')).toContain('Merge Sort');
      expect(recentForQa.join(' ')).not.toContain('998877');

      // 2. BYOK Master Review / style switch never leaks private speech into transcript_window or salient_session_entities
      const switched = await controller.switchLectureStyle(lecture.id, 'concise');
      expect(switched.ok).toBe(true);
      expect(sentPayloads.length).toBeGreaterThan(0);
      expect(sentPayloads.join('\n')).not.toContain('998877');

      // 3. Fail-closed: untimed protected block (0..0) suppresses all transcript segments
      const untimedFiltered = filterPublicTranscriptSegments(
        await transcriptStore.getSegments(lecture.id),
        [makeBlock({ id: 'untimed_priv', audioStartMs: 0, audioEndMs: 0, sortKey: '0001' })],
        new Set(['untimed_priv']),
      );
      expect(untimedFiltered).toEqual([]);

      // 4. All blocks Private -> Hosted polishLecture short-circuits with ZERO external AI calls!
      privacyMap.set(lecture.id, JSON.stringify({ marked: ['pub_blk', 'priv_blk'], publicIds: [] }));
      hostedActive = true;
      await controller.polishLecture(lecture.id);
      expect(hostedPolishSpy).toHaveBeenCalledTimes(0);
    } finally {
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
      controller.dispose();
    }
  });

  it('Security #2 regression: purgeScope awaits detached in-flight writes to prevent Sign-Out residue and aborts safely on rapid same-user re-login', async () => {
    const fakeIdb = createFakeScopedIdbRegistry();
    let gateSlowWrite: (() => void) | null = null;
    let holdNextOpenForDb: string | null = null;

    const gatedOpen = async (dbName: string): Promise<IDBDatabase | null> => {
      if (holdNextOpenForDb === dbName) {
        holdNextOpenForDb = null;
        await new Promise<void>((resolve) => {
          gateSlowWrite = resolve;
        });
      }
      return fakeIdb.openDatabase(dbName);
    };

    const transcriptStore = new SessionTranscriptStore({ openDatabase: gatedOpen });
    transcriptStore.setUserScope('user_race');
    const userDbName = transcriptStore.getActiveDbName();

    // Case A: Slow in-flight write during Sign-Out -> purgeScope waits for detached write then clears -> 0 residue!
    holdNextOpenForDb = userDbName;
    const slowWrite = transcriptStore.appendSegment('lec_slow', {
      startMs: 1_000,
      endMs: 5_000,
      verbatimHeard: 'Sensitive transcript written just before Sign-Out.',
    });
    await vi.waitFor(() => expect(gateSlowWrite).not.toBeNull());

    transcriptStore.setUserScope(null);
    const purgePromise = transcriptStore.purgeScope('user_race');
    gateSlowWrite!();
    gateSlowWrite = null;
    await Promise.all([slowWrite, purgePromise]);
    expect(fakeIdb.dbs.get(userDbName)?.size ?? 0).toBe(0);

    // Case B: Rapid Sign-Out -> Sign-In Same User -> stale purge aborts & new write survives!
    transcriptStore.setUserScope('user_race');
    await transcriptStore.appendSegment('lec_old', {
      startMs: 1_000,
      endMs: 3_000,
      verbatimHeard: 'Old pre-logout segment.',
    });
    transcriptStore.setUserScope(null);
    holdNextOpenForDb = userDbName;
    const stalePurge = transcriptStore.purgeScope('user_race');
    await vi.waitFor(() => expect(gateSlowWrite).not.toBeNull());

    // User immediately re-authenticates as user_race and writes a fresh segment
    transcriptStore.setUserScope('user_race');
    const freshWrite = transcriptStore.appendSegment('lec_relogin', {
      startMs: 4_000,
      endMs: 8_000,
      verbatimHeard: 'Fresh post-relogin segment must survive.',
    });
    gateSlowWrite!();
    await Promise.all([stalePurge, freshWrite]);

    expect(fakeIdb.dbs.get(userDbName)?.has('lec_relogin')).toBe(true);
    const reloaded = await transcriptStore.getSegments('lec_relogin');
    expect(reloaded[0]?.verbatimHeard).toContain('Fresh post-relogin');
  });

  it('Security #3 regression: block deletion removes deleted content from CanonicalSnapshotStore + transcripts, and post-snapshot privacy invalidates stale cached views', async () => {
    const sentPayloads: string[] = [];
    const consolidateDrafts = vi.fn(async (_s: unknown, _sys: unknown, payloadJson: string) => {
      sentPayloads.push(payloadJson);
      return {
        rawContent: JSON.stringify({
          ops: [
            {
              op: 'update_block',
              target_id: 'b_keep',
              type: 'callout',
              callout_kind: 'note',
              content_md: 'Tóm tắt ngắn gọn: chỉ giữ kiến thức công khai về Graph BFS.',
              target_status: 'stable',
            },
          ],
        }),
        latencyMs: 10,
      };
    });

    const { store, controller, snapshotStore, transcriptStore } = createControllerHarness({
      consolidateDrafts,
    });
    const course = store.saveCourse({ title: 'Algo', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Deletion & Post-Privacy');
    store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: 1_700_000_100_000 });

    const bKeep = makeBlock({
      id: 'b_keep',
      lectureId: lecture.id,
      sortKey: '0001',
      audioStartMs: 1_000,
      audioEndMs: 10_000,
      contentMd: '- Graph BFS duyệt theo từng lớp dùng Queue.',
    });
    const bLaterPrivate = makeBlock({
      id: 'b_later_priv',
      lectureId: lecture.id,
      sortKey: '0002',
      audioStartMs: 15_000,
      audioEndMs: 25_000,
      contentMd: '- Ghi chú nhạy cảm đánh dấu riêng tư về sau: SECRET_AFTER_CACHE.',
    });
    const bDelete = makeBlock({
      id: 'b_del',
      lectureId: lecture.id,
      sortKey: '0003',
      audioStartMs: 40_000,
      audioEndMs: 50_000,
      contentMd: '- Nội dung bị người dùng xóa: DELETED_NEVER_RESURRECT.',
    });
    store.setBlocks(lecture.id, [bKeep, bLaterPrivate, bDelete]);
    await transcriptStore.appendSegment(lecture.id, {
      startMs: 1_000,
      endMs: 10_000,
      verbatimHeard: 'Graph BFS duyệt đồ thị theo chiều rộng.',
    });
    await transcriptStore.appendSegment(lecture.id, {
      startMs: 40_000,
      endMs: 50_000,
      verbatimHeard: 'DELETED_NEVER_RESURRECT lời thoại bị xóa.',
    });

    const privacyMap = new Map<string, string>();
    const prevWin = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: makeMemStorage(),
      __KEYLEAF_NOTE_PRIVACY__: { snapshots: privacyMap, save: vi.fn().mockResolvedValue(true) },
    };

    try {
      // 1. Cache Key Brief BEFORE marking b_later_priv Private
      const firstBrief = await controller.switchLectureStyle(lecture.id, 'concise');
      expect(firstBrief.ok).toBe(true);
      expect(consolidateDrafts).toHaveBeenCalledTimes(1);

      // Switch back to study (0ms cache hit)
      const backStudy = await controller.switchLectureStyle(lecture.id, 'study');
      expect(backStudy.fromCache).toBe(true);

      // 2. Now mark b_later_priv Private AFTER Key Brief was already cached!
      privacyMap.set(lecture.id, JSON.stringify({ marked: ['b_later_priv'], publicIds: [] }));
      sentPayloads.length = 0;

      const postPrivacyBrief = await controller.switchLectureStyle(lecture.id, 'concise');
      expect(postPrivacyBrief.ok).toBe(true);
      // MUST miss stale pre-privacy cache and re-synthesize WITHOUT b_later_priv!
      expect(postPrivacyBrief.fromCache).toBe(false);
      expect(consolidateDrafts).toHaveBeenCalledTimes(2);
      expect(sentPayloads.join('\n')).not.toContain('SECRET_AFTER_CACHE');
      // Private block still preserved locally on canvas
      expect(store.getBlocks(lecture.id).some((b) => b.id === 'b_later_priv')).toBe(true);

      // 3. Delete b_del -> remove from store + snapshot + exclusive transcript window -> switch styles -> NEVER resurrects!
      store.applyUserDeleteBlock(lecture.id, bDelete.id);
      controller.recordUserBlockDelete(lecture.id, bDelete.id, bDelete);
      await vi.waitFor(async () => {
        const snap = await snapshotStore.getRecord(lecture.id);
        expect(snap?.canonicalBlocks.some((b) => b.id === bDelete.id)).toBe(false);
      });
      await vi.waitFor(async () => {
        const segs = await transcriptStore.getSegments(lecture.id);
        expect(segs.some((s) => s.verbatimHeard.includes('DELETED_NEVER_RESURRECT'))).toBe(false);
      });

      sentPayloads.length = 0;
      const studyAfterDelete = await controller.switchLectureStyle(lecture.id, 'study');
      expect(studyAfterDelete.ok).toBe(true);
      expect(store.getBlocks(lecture.id).some((b) => b.id === bDelete.id)).toBe(false);
      expect(sentPayloads.join('\n')).not.toContain('DELETED_NEVER_RESURRECT');
    } finally {
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
      controller.dispose();
    }
  });
});

describe('Post-Recovery Scoped Cleanup & Canonical Serialization (Tier 3)', () => {
  const D1_IV =
    'Khi gửi gói tin, hệ thống thực hiện so khớp địa chỉ đích với lớp mạng cục bộ:\n  - Nếu cùng **Subnet**, gói tin được chuyển tiếp trực tiếp (layer 2).\n  - Nếu khác **Subnet**, gói tin bắt buộc phải đi qua **Default Gateway** (router) để định tuyến sang phân đoạn mạng khác.';
  const D1_J =
    'Cơ chế xử lý khi khác **Subnet**:\n  - Nếu đích đến nằm ngoài phân đoạn mạng, hệ thống gửi toàn bộ gói tin tới **Default Gateway**.\n  - Địa chỉ này chính là IP trên cổng kết nối trực tiếp của **Router** với mạng nội bộ.';

  function audioReply(
    verbatimHeard: string,
    type: 'paragraph' | 'bullet',
    contentMd: string,
    latencyMs = 10,
  ) {
    return {
      rawContent: JSON.stringify({
        verbatim_heard: verbatimHeard,
        no_lecture_content: false,
        ops: [{ op: 'append_block', type, content_md: contentMd }],
      }),
      latencyMs,
    };
  }

  async function seedClips(
    audioRecoveryStore: AudioRecoveryStore,
    lectureId: string,
    clips: ReadonlyArray<readonly [string, number, number]>,
  ): Promise<void> {
    const wav = makeToneWav(1);
    for (const [bookmarkBlockId, startMs, endMs] of clips) {
      await audioRecoveryStore.saveFailedClip(
        {
          bookmarkBlockId,
          lectureId,
          startMs,
          endMs,
          state: 'needs_attention',
          failureCategory: 'network',
          lastErrorMessage: 'Offline',
          openSettingsSuggested: false,
          autoAttemptCount: 1,
          totalAttemptCount: 1,
          nextAutoRetryAtMs: null,
          configFingerprintAtFailure: 'fp',
          originServiceMode: 'personal',
          createdAtMs: 1_700_000_000_000,
          updatedAtMs: 1_700_000_000_000,
        },
        wav,
      );
    }
  }

  function createCompletedLecture(store: PcNotebookStore, title: string) {
    const course = store.saveCourse({ title: 'Net', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, title);
    store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: 1_700_000_100_000 });
    return { course, lecture };
  }

  it('defers post-recovery cleanup during multi-clip outage batch, merges forward-neighbor overlap on settle, and preserves user_locked and Private blocks', async () => {
    let releaseClip2!: () => void;
    const clip2Gate = new Promise<void>((resolve) => {
      releaseClip2 = resolve;
    });
    let callCount = 0;

    const completeAudioChunk = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return audioReply(
          'Khái niệm tổng quan về phân đoạn mạng nội bộ.',
          'paragraph',
          'Tổng quan định tuyến liên mạng qua nhiều bộ định tuyến.',
        );
      }
      await clip2Gate;
      return audioReply('Gửi gói tin so khớp lớp mạng cục bộ cùng subnet và khác subnet.', 'bullet', D1_IV);
    });

    const { store, controller, audioRecoveryStore } = createControllerHarness({
      completeAudioChunk,
      sleep: async () => undefined,
      summaryStyle: 'auto',
    });
    const { lecture } = createCompletedLecture(store, 'Outage Batch Cleanup');
    store.setBlocks(lecture.id, [
      makeBlock({ id: 'h2_gw', lectureId: lecture.id, sortKey: 'A', type: 'h2', contentMd: 'Default Gateway', audioStartMs: 0, audioEndMs: 5_000 }),
      makeBlock({ id: 'bm_1', lectureId: lecture.id, sortKey: 'B', type: 'audio_bookmark', contentMd: 'clip 1', audioStartMs: 10_000, audioEndMs: 25_000 }),
      makeBlock({ id: 'bm_2', lectureId: lecture.id, sortKey: 'C', type: 'audio_bookmark', contentMd: 'clip 2', audioStartMs: 25_000, audioEndMs: 45_000 }),
      makeBlock({ id: 'blk_after_j', lectureId: lecture.id, sortKey: 'D', type: 'bullet', contentMd: D1_J, audioStartMs: 50_000, audioEndMs: 70_000 }),
      makeBlock({ id: 'blk_locked', lectureId: lecture.id, sortKey: 'E', type: 'bullet', contentMd: D1_J, status: 'user_locked', audioStartMs: 72_000, audioEndMs: 80_000 }),
      makeBlock({ id: 'blk_priv', lectureId: lecture.id, sortKey: 'F', type: 'bullet', contentMd: D1_J, audioStartMs: 82_000, audioEndMs: 90_000 }),
    ]);

    const privacyMap = new Map<string, string>([
      [lecture.id, JSON.stringify({ marked: ['blk_priv'], publicIds: [] })],
    ]);
    const prevWin = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: makeMemStorage(),
      __KEYLEAF_NOTE_PRIVACY__: { snapshots: privacyMap, save: vi.fn().mockResolvedValue(true) },
    };

    try {
      await seedClips(audioRecoveryStore, lecture.id, [
        ['bm_1', 10_000, 25_000],
        ['bm_2', 25_000, 45_000],
      ]);

      const batchPromise = controller.audioRecoveryBridge.retryLectureClips(lecture.id);
      await vi.waitFor(() => expect(callCount).toBe(2));
      expect(store.getBlocks(lecture.id).some((b) => b.id === 'blk_after_j')).toBe(true);

      releaseClip2();
      await batchPromise;

      await vi.waitFor(() => {
        const active = store.getBlocks(lecture.id).filter((b) => b.status !== 'retracted');
        expect(active.some((b) => b.id === 'blk_after_j')).toBe(false);
        expect(active.find((b) => b.contentMd.includes('layer 2'))?.contentMd).toContain('**Router**');
      });

      const finalActive = store.getBlocks(lecture.id).filter((b) => b.status !== 'retracted');
      expect(finalActive.some((b) => b.id === 'blk_locked' && b.status === 'user_locked')).toBe(true);
      expect(finalActive.some((b) => b.id === 'blk_priv')).toBe(true);
    } finally {
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
      controller.dispose();
    }
  });

  it('fences cleanup scope strictly at unrecovered audio_bookmark (zero cross-gap merge across bm_2)', async () => {
    const { store, controller, audioRecoveryStore } = createControllerHarness({
      completeAudioChunk: vi.fn(async () =>
        audioReply('Gửi gói tin so khớp địa chỉ đích cùng subnet và khác subnet.', 'bullet', D1_IV),
      ),
      sleep: async () => undefined,
      summaryStyle: 'auto',
    });
    const { lecture } = createCompletedLecture(store, 'Cross-Gap Fence');
    store.setBlocks(lecture.id, [
      makeBlock({ id: 'h2_gw', lectureId: lecture.id, sortKey: 'A', type: 'h2', contentMd: 'Default Gateway', audioStartMs: 0, audioEndMs: 5_000 }),
      makeBlock({ id: 'bm_1', lectureId: lecture.id, sortKey: 'B', type: 'audio_bookmark', contentMd: 'clip 1', audioStartMs: 10_000, audioEndMs: 25_000 }),
      makeBlock({ id: 'bm_2', lectureId: lecture.id, sortKey: 'C', type: 'audio_bookmark', contentMd: 'unrecovered gap 2', audioStartMs: 25_000, audioEndMs: 45_000 }),
      makeBlock({ id: 'blk_after_gap', lectureId: lecture.id, sortKey: 'D', type: 'bullet', contentMd: D1_J, audioStartMs: 50_000, audioEndMs: 70_000 }),
    ]);

    await seedClips(audioRecoveryStore, lecture.id, [['bm_1', 10_000, 25_000]]);
    await controller.audioRecoveryBridge.retryClip(lecture.id, 'bm_1');
    await vi.waitFor(() => {
      const active = store.getBlocks(lecture.id).filter((b) => b.status !== 'retracted');
      expect(active.some((b) => b.contentMd.includes('layer 2'))).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 40));

    const active = store.getBlocks(lecture.id).filter((b) => b.status !== 'retracted');
    expect(active.some((b) => b.id === 'bm_2')).toBe(true);
    expect(active.some((b) => b.id === 'blk_after_gap')).toBe(true);
    expect(active.find((b) => b.contentMd.includes('layer 2'))?.contentMd).not.toContain('**Router**');
    controller.dispose();
  });

  it('serializes async recordLateAudioRecovery -> applyCanonicalCleanup with zero resurrection in canonicalBlocks', async () => {
    const transcriptStore = new SessionTranscriptStore({ useMemoryOnly: true });
    let releaseSlowGetSegments!: () => void;
    let firstGetSegmentsBlocked = false;
    const origGetSegments = transcriptStore.getSegments.bind(transcriptStore);
    vi.spyOn(transcriptStore, 'getSegments').mockImplementation(async (lecId) => {
      if (!firstGetSegmentsBlocked) {
        firstGetSegmentsBlocked = true;
        await new Promise<void>((resolve) => {
          releaseSlowGetSegments = resolve;
        });
      }
      return origGetSegments(lecId);
    });

    const { store, controller, audioRecoveryStore, snapshotStore } = createControllerHarness({
      completeAudioChunk: vi.fn(async () =>
        audioReply('Gửi gói tin so khớp lớp mạng cục bộ và Default Gateway.', 'bullet', D1_IV),
      ),
      transcriptStore,
      summaryStyle: 'auto',
    });
    const { lecture } = createCompletedLecture(store, 'Zero Resurrection');
    const initialBlocks = [
      makeBlock({ id: 'h2_gw', lectureId: lecture.id, sortKey: 'A', type: 'h2', contentMd: 'Default Gateway', audioStartMs: 0, audioEndMs: 5_000 }),
      makeBlock({ id: 'bm_1', lectureId: lecture.id, sortKey: 'B', type: 'audio_bookmark', contentMd: 'clip 1', audioStartMs: 10_000, audioEndMs: 25_000 }),
      makeBlock({ id: 'blk_after_j', lectureId: lecture.id, sortKey: 'C', type: 'bullet', contentMd: D1_J, audioStartMs: 30_000, audioEndMs: 50_000 }),
    ];
    store.setBlocks(lecture.id, initialBlocks);
    await snapshotStore.ensureCanonicalSnapshot(lecture.id, initialBlocks, { activeStyle: 'auto' });

    await seedClips(audioRecoveryStore, lecture.id, [['bm_1', 10_000, 25_000]]);
    await controller.audioRecoveryBridge.retryClip(lecture.id, 'bm_1');
    await vi.waitFor(() => expect(firstGetSegmentsBlocked).toBe(true));

    releaseSlowGetSegments();
    await vi.waitFor(async () => {
      const snap = await snapshotStore.getRecord(lecture.id);
      expect(snap).not.toBeNull();
      expect(snap!.canonicalBlocks.some((b) => b.id === 'bm_1')).toBe(false);
      expect(snap!.canonicalBlocks.some((b) => b.id === 'blk_after_j')).toBe(false);
      expect(snap!.canonicalBlocks.find((b) => b.contentMd.includes('layer 2'))?.contentMd).toContain('**Router**');
    });
    controller.dispose();
  });

  it('[M1 + #422] cleans canonicalBlocks atomically in compressed concise view without mutating canvas, preserving lateRecoveryRefresh and resetting styleViews', async () => {
    const { store, controller, audioRecoveryStore, snapshotStore } = createControllerHarness({
      completeAudioChunk: vi.fn(async () =>
        audioReply('Gửi gói tin so khớp địa chỉ đích lớp mạng cục bộ.', 'bullet', D1_IV),
      ),
      summaryStyle: 'concise',
    });
    const { lecture } = createCompletedLecture(store, 'Compressed Canonical Cleanup');

    const briefBlocks = [
      makeBlock({ id: 'brief_1', lectureId: lecture.id, sortKey: 'A', type: 'callout', calloutKind: 'note', contentMd: 'Tóm tắt Key Brief không được bị sửa.' }),
    ];
    const canonicalBlocks = [
      makeBlock({ id: 'h2_gw', lectureId: lecture.id, sortKey: 'A', type: 'h2', contentMd: 'Default Gateway', audioStartMs: 0, audioEndMs: 5_000 }),
      makeBlock({ id: 'bm_c1', lectureId: lecture.id, sortKey: 'B', type: 'audio_bookmark', contentMd: 'clip 1', audioStartMs: 10_000, audioEndMs: 25_000 }),
      makeBlock({ id: 'canon_after_j', lectureId: lecture.id, sortKey: 'C', type: 'bullet', contentMd: D1_J, audioStartMs: 30_000, audioEndMs: 50_000 }),
    ];
    store.setBlocks(lecture.id, briefBlocks);
    await snapshotStore.ensureCanonicalSnapshot(lecture.id, canonicalBlocks, { activeStyle: 'concise' });
    const prevSig = (await snapshotStore.getRecord(lecture.id))!.sourceSignature;
    await snapshotStore.saveStyleView(lecture.id, {
      style: 'concise',
      sourceSignature: prevSig,
      blocks: briefBlocks,
      userLockedPreservedCount: 0,
    });

    await seedClips(audioRecoveryStore, lecture.id, [['bm_c1', 10_000, 25_000]]);
    await controller.audioRecoveryBridge.retryClip(lecture.id, 'bm_c1');

    await vi.waitFor(async () => {
      const snap = await snapshotStore.getRecord(lecture.id);
      expect(snap).not.toBeNull();
      expect(snap!.canonicalBlocks.some((b) => b.id === 'bm_c1')).toBe(false);
      expect(snap!.canonicalBlocks.some((b) => b.id === 'canon_after_j')).toBe(false);
      expect(snap!.canonicalBlocks.find((b) => b.contentMd.includes('layer 2'))?.contentMd).toContain('**Router**');
      expect(snap!.lateRecoveryRefresh?.count).toBe(1);
      expect(snap!.styleViews).toEqual({});
      expect(snap!.sourceSignature).not.toBe(prevSig);
    });

    expect(store.getBlocks(lecture.id).map((b) => b.id)).toEqual(['brief_1']);
    expect(store.getBlocks(lecture.id)[0]!.contentMd).toBe('Tóm tắt Key Brief không được bị sửa.');

    const beforeFailClosed = await snapshotStore.getRecord(lecture.id);
    const abortedRes = await snapshotStore.applyCanonicalCleanup(lecture.id, {
      touchedBlockIds: new Set(beforeFailClosed!.canonicalBlocks.map((b) => b.id)),
      readProtectedBlockIds: () => null,
    });
    expect(abortedRes).toBeNull();
    controller.dispose();
  });

  it('cleans contiguous <= 8 backward span after mid-batch page reload, enforces strict M1 in custom mode, and cleans original lecture across mid-batch lecture switch', async () => {
    let releaseSwitchGate!: () => void;
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitchGate = resolve;
    });
    const completeAudioChunk = vi.fn(async () => {
      await switchGate;
      return audioReply(
        'Bổ sung thêm ý mới về kiểm tra đường đi định tuyến.',
        'bullet',
        '- Kiểm tra tuyến đường thực tế bằng lệnh traceroute trên máy trạm.',
      );
    });

    const { store, controller, audioRecoveryStore } = createControllerHarness({
      completeAudioChunk,
      summaryStyle: 'custom',
    });
    const { course, lecture: lectureA } = createCompletedLecture(store, 'Reloaded Lecture A');
    const lectureB = store.createLecture(course.id, 'Other Lecture B');
    store.updateLecture(lectureB.id, { status: 'COMPLETED', endedAt: 1_700_000_100_000 });

    store.setBlocks(lectureA.id, [
      makeBlock({ id: 'h2_sec', lectureId: lectureA.id, sortKey: 'A', type: 'h2', contentMd: 'Default Gateway', audioStartMs: 0, audioEndMs: 5_000 }),
      makeBlock({ id: 'blk_1', lectureId: lectureA.id, sortKey: 'B', type: 'bullet', contentMd: D1_IV, audioStartMs: 10_000, audioEndMs: 20_000 }),
      makeBlock({ id: 'blk_2', lectureId: lectureA.id, sortKey: 'C', type: 'bullet', contentMd: D1_J, audioStartMs: 20_000, audioEndMs: 30_000 }),
      makeBlock({ id: 'blk_3', lectureId: lectureA.id, sortKey: 'D', type: 'paragraph', contentMd: 'Mô hình OSI chia thành 7 tầng chức năng riêng biệt.', audioStartMs: 30_000, audioEndMs: 40_000 }),
      makeBlock({ id: 'blk_4', lectureId: lectureA.id, sortKey: 'E', type: 'paragraph', contentMd: 'Giao thức ARP ánh xạ địa chỉ IP sang địa chỉ MAC.', audioStartMs: 40_000, audioEndMs: 50_000 }),
      makeBlock({ id: 'blk_5', lectureId: lectureA.id, sortKey: 'F', type: 'paragraph', contentMd: 'Switch hoạt động ở tầng liên kết dữ liệu dựa trên bảng MAC.', audioStartMs: 50_000, audioEndMs: 60_000 }),
      makeBlock({ id: 'blk_6', lectureId: lectureA.id, sortKey: 'G', type: 'paragraph', contentMd: 'TTL giảm đi 1 tại mỗi chặng router để tránh vòng lặp.', audioStartMs: 60_000, audioEndMs: 70_000 }),
      makeBlock({ id: 'bm_7', lectureId: lectureA.id, sortKey: 'H', type: 'audio_bookmark', contentMd: 'clip 7', audioStartMs: 75_000, audioEndMs: 90_000 }),
    ]);
    store.setBlocks(lectureB.id, [
      makeBlock({ id: 'b_only', lectureId: lectureB.id, sortKey: 'A', type: 'paragraph', contentMd: 'Bài giảng B hoàn toàn độc lập.' }),
    ]);

    await seedClips(audioRecoveryStore, lectureA.id, [['bm_7', 75_000, 90_000]]);
    const retryP = controller.audioRecoveryBridge.retryClip(lectureA.id, 'bm_7');
    await vi.waitFor(() => expect(completeAudioChunk).toHaveBeenCalledTimes(1));

    store.selectLecture(lectureB.id);
    releaseSwitchGate();
    await retryP;

    await vi.waitFor(() => {
      const activeA = store.getBlocks(lectureA.id).filter((b) => b.status !== 'retracted');
      expect(activeA.some((b) => b.id === 'bm_7')).toBe(false);
      expect(activeA.some((b) => b.id === 'blk_2')).toBe(false);
      const merged1 = activeA.find((b) => b.id === 'blk_1');
      expect(merged1?.contentMd).toContain('layer 2');
      expect(merged1?.contentMd).toContain('**Router**');
    });

    expect(store.getBlocks(lectureB.id)).toHaveLength(1);
    expect(store.getBlocks(lectureB.id)[0]!.contentMd).toBe('Bài giảng B hoàn toàn độc lập.');
    controller.dispose();
  });

  it('[Critic #1] fires emitResolved BEFORE notifySnapshotChanged so 2-clip batches never race cleanup in chronological or compressed canonicalBlocks', async () => {
    const runTwoClipBatch = async (style: 'auto' | 'concise') => {
      let clipIdx = 0;
      const completeAudioChunk = vi.fn(async () => {
        clipIdx += 1;
        return clipIdx === 1
          ? audioReply(
              'Giới thiệu mở đầu về kiến trúc định tuyến gói tin.',
              'paragraph',
              'Mở đầu bài giảng về kiến trúc chuyển tiếp gói tin trên mạng doanh nghiệp.',
              5,
            )
          : audioReply('Gửi gói tin so khớp địa chỉ đích với lớp mạng cục bộ và Default Gateway.', 'bullet', D1_IV, 5);
      });

      const { store, controller, audioRecoveryStore, snapshotStore } = createControllerHarness({
        completeAudioChunk,
        sleep: async () => undefined,
        summaryStyle: style,
      });
      const { lecture } = createCompletedLecture(store, `2-Clip Race ${style}`);

      const canonicalInit = [
        makeBlock({ id: 'h2_gw', lectureId: lecture.id, sortKey: 'A', type: 'h2', contentMd: 'Default Gateway', audioStartMs: 0, audioEndMs: 5_000 }),
        makeBlock({ id: 'bm_1', lectureId: lecture.id, sortKey: 'B', type: 'audio_bookmark', contentMd: 'clip 1', audioStartMs: 10_000, audioEndMs: 25_000 }),
        makeBlock({ id: 'bm_2', lectureId: lecture.id, sortKey: 'C', type: 'audio_bookmark', contentMd: 'clip 2', audioStartMs: 25_000, audioEndMs: 45_000 }),
        makeBlock({ id: 'blk_after_j', lectureId: lecture.id, sortKey: 'D', type: 'bullet', contentMd: D1_J, audioStartMs: 50_000, audioEndMs: 70_000 }),
      ];
      store.setBlocks(
        lecture.id,
        style === 'concise'
          ? [makeBlock({ id: 'brief_top', lectureId: lecture.id, sortKey: 'A', type: 'callout', calloutKind: 'note', contentMd: 'Brief không đổi.' })]
          : canonicalInit,
      );
      await snapshotStore.ensureCanonicalSnapshot(lecture.id, canonicalInit, { activeStyle: style });

      await seedClips(audioRecoveryStore, lecture.id, [
        ['bm_1', 10_000, 25_000],
        ['bm_2', 25_000, 45_000],
      ]);
      await controller.audioRecoveryBridge.retryLectureClips(lecture.id);

      await vi.waitFor(async () => {
        const snap = await snapshotStore.getRecord(lecture.id);
        expect(snap).not.toBeNull();
        expect(snap!.canonicalBlocks.some((b) => b.id === 'bm_1' || b.id === 'bm_2' || b.id === 'blk_after_j')).toBe(false);
        expect(snap!.canonicalBlocks.find((b) => b.contentMd.includes('layer 2'))?.contentMd).toContain('**Router**');

        const liveActive = store.getBlocks(lecture.id).filter((b) => b.status !== 'retracted');
        if (style === 'auto') {
          expect(liveActive.some((b) => b.id === 'bm_1' || b.id === 'bm_2' || b.id === 'blk_after_j')).toBe(false);
          expect(liveActive.find((b) => b.contentMd.includes('layer 2'))?.contentMd).toContain('**Router**');
        } else {
          expect(liveActive.map((b) => b.id)).toEqual(['brief_top']);
        }
      });
      controller.dispose();
    };

    await runTwoClipBatch('auto');
    await runTwoClipBatch('concise');
  });

  it('defers post-recovery cleanup until all queued recordLateAudioRecovery ops finish so Op #2 never clobbers merged canonicalBlocks', async () => {
    const runBlockedOp1Race = async (style: 'auto' | 'concise') => {
      let clipIdx = 0;
      const completeAudioChunk = vi.fn(async () => {
        clipIdx += 1;
        return clipIdx === 1
          ? audioReply(
              'Giới thiệu mở đầu về kiến trúc định tuyến gói tin.',
              'paragraph',
              'Mở đầu bài giảng về kiến trúc chuyển tiếp gói tin trên mạng doanh nghiệp.',
              5,
            )
          : audioReply('Gửi gói tin so khớp địa chỉ đích với lớp mạng cục bộ và Default Gateway.', 'bullet', D1_IV, 5);
      });

      const { store, controller, audioRecoveryStore, transcriptStore, snapshotStore } =
        createControllerHarness({
          completeAudioChunk,
          sleep: async () => undefined,
          summaryStyle: style,
        });
      const { lecture } = createCompletedLecture(store, `2-Clip Blocked Op1 Race ${style}`);

      const canonicalInit = [
        makeBlock({ id: 'h2_gw', lectureId: lecture.id, sortKey: 'A', type: 'h2', contentMd: 'Default Gateway', audioStartMs: 0, audioEndMs: 5_000 }),
        makeBlock({ id: 'bm_1', lectureId: lecture.id, sortKey: 'B', type: 'audio_bookmark', contentMd: 'clip 1', audioStartMs: 10_000, audioEndMs: 25_000 }),
        makeBlock({ id: 'bm_2', lectureId: lecture.id, sortKey: 'C', type: 'audio_bookmark', contentMd: 'clip 2', audioStartMs: 25_000, audioEndMs: 45_000 }),
        makeBlock({ id: 'blk_after_j', lectureId: lecture.id, sortKey: 'D', type: 'bullet', contentMd: D1_J, audioStartMs: 50_000, audioEndMs: 70_000 }),
      ];
      store.setBlocks(
        lecture.id,
        style === 'concise'
          ? [makeBlock({ id: 'brief_top', lectureId: lecture.id, sortKey: 'A', type: 'callout', calloutKind: 'note', contentMd: 'Brief không đổi.' })]
          : canonicalInit,
      );
      await snapshotStore.ensureCanonicalSnapshot(lecture.id, canonicalInit, { activeStyle: style });

      let releaseOp1Transcript!: () => void;
      const op1TranscriptGate = new Promise<void>((resolve) => {
        releaseOp1Transcript = resolve;
      });
      let getSegmentsCalls = 0;
      const origGetSegments = transcriptStore.getSegments.bind(transcriptStore);
      vi.spyOn(transcriptStore, 'getSegments').mockImplementation(async (lecId) => {
        getSegmentsCalls += 1;
        if (getSegmentsCalls === 1) {
          await op1TranscriptGate;
        }
        return origGetSegments(lecId);
      });

      const recordBackfillSpy = vi.spyOn(snapshotStore, 'recordLateBackfillIntoSnapshot');
      const applyCleanupSpy = vi.spyOn(snapshotStore, 'applyCanonicalCleanup');

      await seedClips(audioRecoveryStore, lecture.id, [
        ['bm_1', 10_000, 25_000],
        ['bm_2', 25_000, 45_000],
      ]);

      // Both clips resolve and leave audioRecoveryStore while Op #1 (bm_1) is still paused on transcriptStore.getSegments.
      await controller.audioRecoveryBridge.retryLectureClips(lecture.id);
      await vi.waitFor(() => {
        expect(completeAudioChunk).toHaveBeenCalledTimes(2);
        expect(audioRecoveryStore.listCachedMeta()).toEqual([]);
        expect(controller.audioRecoveryBridge.getSnapshot().batch?.active ?? false).toBe(false);
        expect(getSegmentsCalls).toBe(1);
      });

      // Release Op #1 and wait until both recordLateBackfillIntoSnapshot calls and the post-recovery cleanup finish.
      releaseOp1Transcript();
      await vi.waitFor(() => {
        expect(recordBackfillSpy).toHaveBeenCalledTimes(2);
        expect(applyCleanupSpy).toHaveBeenCalledTimes(1);
      });
      await Promise.all(
        [...recordBackfillSpy.mock.results, ...applyCleanupSpy.mock.results].map((r) => r.value),
      );

      const snap = await snapshotStore.getRecord(lecture.id);
      expect(snap).not.toBeNull();
      expect(snap!.canonicalBlocks.some((b) => b.id === 'bm_1' || b.id === 'bm_2' || b.id === 'blk_after_j')).toBe(false);
      expect(snap!.canonicalBlocks.find((b) => b.contentMd.includes('layer 2'))?.contentMd).toContain('**Router**');

      const liveActive = store.getBlocks(lecture.id).filter((b) => b.status !== 'retracted');
      if (style === 'auto') {
        expect(liveActive.some((b) => b.id === 'bm_1' || b.id === 'bm_2' || b.id === 'blk_after_j')).toBe(false);
        expect(liveActive.find((b) => b.contentMd.includes('layer 2'))?.contentMd).toContain('**Router**');
      } else {
        expect(liveActive.map((b) => b.id)).toEqual(['brief_top']);
      }
      controller.dispose();
    };

    await runBlockedOp1Race('auto');
    await runBlockedOp1Race('concise');
  });
});
