import { describe, expect, it, vi } from 'vitest';
import { AudioRecoveryStore } from './audioRecoveryStore';
import {
  CanonicalSnapshotStore,
  canSwitchStyleWithoutSnapshot,
  computeCanonicalSourceSignature,
  reconcileUserEditsAcrossStyleSwitch,
} from './canonicalSnapshotStore';
import { LiveSessionController } from './liveSessionController';
import { encodePcm16Wav } from './pcAudioEngine';
import { SessionTranscriptStore } from './sessionTranscriptStore';
import { PcNotebookStore } from './pcStorage';
import type { NoteBlock } from '../types';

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

    // Sign out / switch account -> zero leak of user_alpha's transcripts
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
    ];
    const reconciled = reconcileUserEditsAcrossStyleSwitch(
      cachedBrief,
      [
        ...currentBlocksWithUserEdits,
        makeBlock({
          id: 'private_note_7',
          sortKey: '0003',
          type: 'paragraph',
          status: 'stable',
          contentMd: 'Ghi chú riêng tư tuyệt mật.',
        }),
      ],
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
    // Cached concise view invalidated + refresh chip triggered because activeStyle is compressed ('concise')
    expect(await snapStore.getCachedStyleView('lec_rec', 'concise')).toBeNull();
    expect(updated!.lateRecoveryRefresh).toMatchObject({
      count: 1,
      rangeLabel: '02:00–02:30',
    });

    // Clearing refresh resets badge
    await snapStore.clearLateRecoveryRefresh('lec_rec');
    expect((await snapStore.getRecord('lec_rec'))?.lateRecoveryRefresh).toBeNull();

    // Signature helper is deterministic
    expect(computeCanonicalSourceSignature(baseBlocks)).toBe(
      computeCanonicalSourceSignature([...baseBlocks].reverse()),
    );
  });

  it('toggles Study <-> Key Brief in 0ms from IDB view cache without extra AI calls while preserving user-created blocks', async () => {
    const store = new PcNotebookStore({ storage: makeMemStorage() });
    const course = store.saveCourse({ title: 'DSA', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Sliding Window');
    store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: 1_700_000_050_000 });

    const studyBlocks: NoteBlock[] = [
      makeBlock({
        id: 's1',
        lectureId: lecture.id,
        sortKey: '0001',
        type: 'h2',
        contentMd: 'Kỹ thuật Sliding Window',
      }),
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
    ];
    store.setBlocks(lecture.id, studyBlocks);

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

    const controller = new LiveSessionController({
      store,
      audioSessionFactory: vi.fn() as never,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: consolidateMock,
      },
      transcriptStore: new SessionTranscriptStore({ useMemoryOnly: true }),
      snapshotStore: new CanonicalSnapshotStore({ useMemoryOnly: true }),
      enableWebSpeechPreview: false,
      clock: () => 1_700_000_060_000,
      delegate: {
        getCaptureMode: () => 'mic',
        getCapturePreferences: () => ({
          ...store.getPreferences(),
          summaryStyle: 'study',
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

    // 1. First switch study -> concise calls AI once and caches both study & concise views
    const toBrief = await controller.switchLectureStyle(lecture.id, 'concise');
    expect(toBrief.ok).toBe(true);
    expect(toBrief.fromCache).toBe(false);
    expect(consolidateMock).toHaveBeenCalledTimes(1);
    expect(controller.getLectureStyleState(lecture.id).activeStyle).toBe('concise');

    // User adds a personal locked block while viewing Key Brief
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

    // 2. Toggle back concise -> study hits 0ms IDB view cache (0 extra AI calls!) AND preserves user_extra
    const backToStudy = await controller.switchLectureStyle(lecture.id, 'study');
    expect(backToStudy.ok).toBe(true);
    expect(backToStudy.fromCache).toBe(true);
    expect(backToStudy.preservedUserEditCount).toBe(1);
    expect(consolidateMock).toHaveBeenCalledTimes(1);
    const restoredBlocks = store.getBlocks(lecture.id);
    expect(restoredBlocks.some((b) => b.id === 's2')).toBe(true);
    expect(restoredBlocks.some((b) => b.id === 'user_extra')).toBe(true);

    // 3. Toggle study -> concise again also hits 0ms cache (still 1 AI call total!)
    const backToBrief = await controller.switchLectureStyle(lecture.id, 'concise');
    expect(backToBrief.ok).toBe(true);
    expect(backToBrief.fromCache).toBe(true);
    expect(consolidateMock).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it('intercepts PR 1 late audio recovery on compressed Key Brief views, updates canonical snapshot + transcripts silently, surfaces refresh chip, and supports 1-click refresh', async () => {
    const store = new PcNotebookStore({ storage: makeMemStorage() });
    store.saveSettings({
      ...store.getSettings(),
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'test-key',
      liveModel: 'gemini-3.1-flash-lite',
      consolidatorModel: 'gemini-3.1-flash-lite',
    });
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
    const initialBlocks: NoteBlock[] = [
      makeBlock({
        id: 'b_h2',
        lectureId: lecture.id,
        sortKey: '0001',
        type: 'h2',
        contentMd: 'Sliding Window',
      }),
      bmBlock,
      makeBlock({
        id: 'b_tail',
        lectureId: lecture.id,
        sortKey: '0003',
        type: 'bullet',
        contentMd: '- Duy trì cửa sổ trượt $O(n)$ với Hash Map để đếm tần suất ký tự.',
      }),
    ];
    store.setBlocks(lecture.id, initialBlocks);

    const testClock = () => 1_700_000_120_000;
    const audioRecoveryStore = new AudioRecoveryStore({ useMemoryOnly: true, clock: testClock });
    const transcriptStore = new SessionTranscriptStore({ useMemoryOnly: true });
    const snapshotStore = new CanonicalSnapshotStore({ useMemoryOnly: true });

    const wavSamples = new Float32Array(16_000);
    for (let i = 0; i < wavSamples.length; i += 1) {
      wavSamples[i] = Math.sin((2 * Math.PI * 440 * i) / 16_000) * 0.25;
    }
    const wavBytes = encodePcm16Wav(wavSamples, 16_000);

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
      wavBytes,
    );

    const consolidateMock = vi
      .fn()
      .mockResolvedValueOnce({
        rawContent: JSON.stringify({
          ops: [
            {
              op: 'replace_blocks',
              target_ids: ['b_h2', bmBlock.id, 'b_tail'],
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

    const controller = new LiveSessionController({
      store,
      audioSessionFactory: vi.fn() as never,
      audioRecoveryStore,
      transcriptStore,
      snapshotStore,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockResolvedValue({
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
        }),
        consolidateDrafts: consolidateMock,
      },
      enableWebSpeechPreview: false,
      clock: () => 1_700_000_120_000,
      delegate: {
        getCaptureMode: () => 'mic',
        getCapturePreferences: () => ({
          ...store.getPreferences(),
          summaryStyle: 'study',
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

    // Switch to compressed Key Brief ('concise') first
    const switched = await controller.switchLectureStyle(lecture.id, 'concise');
    expect(switched.ok).toBe(true);
    expect(controller.getLectureStyleState(lecture.id).activeStyle).toBe('concise');

    // Hydrate PR 1 recovery store and retry the missed 02:00-02:30 clip
    await controller.hydrateAudioRecovery({ pruneOrphans: false });
    await controller.audioRecoveryBridge.retryClip(lecture.id, bmBlock.id);

    await vi.waitFor(() => {
      expect(controller.getLectureStyleState(lecture.id).lateRecoveryRefresh).toMatchObject({
        count: 1,
        rangeLabel: '02:00–02:30',
      });
    });

    // Interceptor prevented dumping raw chronological bullet onto the compressed Brief canvas,
    // retracted the orphaned bookmark, and updated both CanonicalSnapshotStore + SessionTranscriptStore!
    const activeBriefBlocks = store
      .getBlocks(lecture.id)
      .filter((b) => b.status !== 'retracted');
    expect(activeBriefBlocks.some((b) => b.id === bmBlock.id)).toBe(false);
    expect(activeBriefBlocks.some((b) => b.contentMd.includes('Binary Search on Answer'))).toBe(false);

    const updatedSnap = await snapshotStore.getRecord(lecture.id);
    expect(updatedSnap?.canonicalBlocks.some((b) => b.contentMd.includes('Binary Search on Answer'))).toBe(true);
    const savedTranscripts = await transcriptStore.getSegments(lecture.id);
    expect(savedTranscripts.some((s) => s.verbatimHeard.includes('Binary Search'))).toBe(true);

    // 1-click refresh re-synthesizes Key Brief from updated canonical snapshot and clears refresh chip
    const refreshed = await controller.refreshCompressedStyleFromSnapshot(lecture.id);
    expect(refreshed.ok).toBe(true);
    expect(refreshed.fromCache).toBe(false);
    expect(controller.getLectureStyleState(lecture.id).lateRecoveryRefresh).toBeNull();

    controller.dispose();
  });

  it('aborts mid-flight switchLectureStyle cleanly on handleUserScopeChange without leaking User A blocks into User B', async () => {
    const store = new PcNotebookStore({ storage: makeMemStorage() });
    const course = store.saveCourse({ title: 'User A Course', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'User A Lecture');
    store.updateLecture(lecture.id, { status: 'COMPLETED', endedAt: 1_700_000_050_000 });
    store.setBlocks(lecture.id, [
      makeBlock({ id: 'ua_1', lectureId: lecture.id, sortKey: '0001', contentMd: '- Nội dung riêng của User A.' }),
      makeBlock({ id: 'ua_2', lectureId: lecture.id, sortKey: '0002', contentMd: '- Công thức độc quyền của User A.' }),
    ]);

    let releaseAi!: () => void;
    const aiStarted = new Promise<void>((resolve) => {
      releaseAi = resolve;
    });
    let resolveAiResponse!: (v: { rawContent: string; latencyMs: number }) => void;
    const aiGate = new Promise<{ rawContent: string; latencyMs: number }>((resolve) => {
      resolveAiResponse = resolve;
    });

    const transcriptStore = new SessionTranscriptStore({ useMemoryOnly: true });
    const snapshotStore = new CanonicalSnapshotStore({ useMemoryOnly: true });
    const controller = new LiveSessionController({
      store,
      audioSessionFactory: vi.fn() as never,
      audioRecoveryStore: new AudioRecoveryStore({ useMemoryOnly: true }),
      transcriptStore,
      snapshotStore,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(async () => {
          releaseAi();
          return aiGate;
        }),
      },
      enableWebSpeechPreview: false,
      clock: () => 1_700_000_060_000,
      delegate: {
        getCaptureMode: () => 'mic',
        getCapturePreferences: () => ({
          ...store.getPreferences(),
          summaryStyle: 'study',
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

    const switchPromise = controller.switchLectureStyle(lecture.id, 'concise');
    await aiStarted;

    // Sign out User A -> switch to User B mid-flight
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
});
