import { describe, expect, it, vi } from 'vitest';
import {
  CanonicalSnapshotStore,
  canSwitchStyleWithoutSnapshot,
  computeCanonicalSourceSignature,
  reconcileUserEditsAcrossStyleSwitch,
} from './canonicalSnapshotStore';
import { LiveSessionController } from './liveSessionController';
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
});
