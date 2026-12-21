import { describe, expect, it, vi } from 'vitest';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import { CloudSyncClient } from '../pwa/cloudSyncClient';
import {
  convertCloudMutationsToBlockDeltas,
  HostedSynthesisBridge,
  type HostedPolishInput,
} from '../pwa/hostedSynthesisBridge';
import type { AppSettings, BlockDelta, NoteBlock } from '../types';
import { auditDocumentRedundancy } from './liveDedupEngine';
import {
  buildHostedIdleWindowSnapshot,
  filterHostedCasSafeDeltas,
  LiveSessionController,
  selectHostedIdleConsolidationWindows,
  simulateHostedBlockDeltas,
} from './liveSessionController';
import {
  applySanitizedOpsToBlocks,
  LiveNoteSynthesisEngine,
  passesMonotonicGate,
} from './pcAiPipeline';
import { encodePcm16Wav, type BrowserAudioSessionCallbacks } from './pcAudioEngine';

const ENTITY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const TEST_SETTINGS: AppSettings = {
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test',
  liveModel: 'gemini-flash-lite-latest',
  consolidatorModel: 'gemini-2.5-flash',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

function makeBlock(overrides: Partial<NoteBlock> & Pick<NoteBlock, 'id' | 'sortKey'>): NoteBlock {
  return {
    lectureId: 'lec_hosted_wipe',
    type: 'bullet',
    contentMd: '- Khái niệm cơ bản về cấu trúc tổ chức và phối hợp nhóm.',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 60_000,
    audioEndMs: 70_000,
    status: 'draft',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createValidWavBytes(): Uint8Array {
  return encodePcm16Wav(new Float32Array(1600), 16_000);
}

describe('Hosted polish block-wipe regressions (ID minting, timestamp inheritance, CAS windowing, prose gate)', () => {
  describe('1. HostedSynthesisBridge globally-unique ID minting & anchor timestamp inheritance', () => {
    it('mints globally unique IDs on collisions (existing, locked, same-batch retract+insert, insert+retract, replace X->X) and remaps afterBlockId chains', () => {
      const existing: NoteBlock[] = [
        makeBlock({
          id: 'b1',
          sortKey: 'a0',
          type: 'h2',
          contentMd: 'Khái niệm khởi đầu',
          audioStartMs: 120_000,
          audioEndMs: 130_000,
          status: 'stable',
        }),
        makeBlock({
          id: 'b2',
          sortKey: 'a1',
          type: 'bullet',
          contentMd: '- Ý cũ sẽ bị thay thế.',
          audioStartMs: 135_000,
          audioEndMs: 145_000,
          status: 'draft',
        }),
        makeBlock({
          id: 'b_locked',
          sortKey: 'a2',
          type: 'paragraph',
          contentMd: 'Ghi chú tay của người dùng.',
          audioStartMs: 150_000,
          audioEndMs: 155_000,
          status: 'user_locked',
        }),
        makeBlock({
          id: 'b_retract_later',
          sortKey: 'a3',
          type: 'bullet',
          contentMd: '- Ý cũ bị rút sau.',
          audioStartMs: 160_000,
          audioEndMs: 165_000,
          status: 'draft',
        }),
      ];

      const idMap = new Map<string, string>();
      const deltas = convertCloudMutationsToBlockDeltas(
        'lec_hosted_wipe',
        [
          // Same-batch retract(b2) + insert(b2)
          { type: 'retract', blockId: 'b2', reason: 'rewrite', supersededBy: null },
          {
            type: 'insert',
            afterBlockId: 'b1',
            block: {
              id: 'b2',
              type: 'bullet',
              contentMd: '- Ý mới viết lại sạch sẽ.',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 0,
              status: 'stable',
            },
          },
          // Chained insert referencing raw 'b2' must remap to minted ID and inherit b1's timestamp
          {
            type: 'insert',
            afterBlockId: 'b2',
            block: {
              id: 'b_locked', // collides with user_locked block -> must mint fresh ID instead of overwriting/dropping
              type: 'bullet',
              contentMd: '- Ý tiếp nối ngay sau b2.',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 0,
              status: 'stable',
            },
          },
          // insert(X) BEFORE retract(X) -> insert must mint fresh ID, retract must still target original X
          {
            type: 'insert',
            afterBlockId: 'b_locked',
            block: {
              id: 'b_retract_later',
              type: 'bullet',
              contentMd: '- Bản mới của b_retract_later.',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 0,
              status: 'stable',
            },
          },
          { type: 'retract', blockId: 'b_retract_later', reason: 'superseded', supersededBy: null },
          // replace(b1 -> b1) -> replacement must get a fresh ID and preserve b1's 120s timestamp when (0,0)
          {
            type: 'replace',
            retractedBlockId: 'b1',
            reason: 'refine heading',
            replacement: {
              id: 'b1',
              type: 'h2',
              contentMd: 'Khái niệm khởi đầu (đã chuẩn hóa)',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 0,
              status: 'stable',
            },
          },
        ],
        {
          existingBlocks: existing,
          nextRevision: 5,
          nowMs: 1_700_000_123_000,
          idMap,
        },
      );

      expect(deltas).toHaveLength(6);
      const insertedB2 = deltas[1]!;
      const insertedAfterB2 = deltas[2]!;
      const insertedBeforeRetract = deltas[3]!;
      const retractLater = deltas[4]!;
      const replacedB1 = deltas[5]!;

      expect(insertedB2.type).toBe('insert');
      expect(insertedAfterB2.type).toBe('insert');
      expect(insertedBeforeRetract.type).toBe('insert');
      expect(retractLater.type).toBe('retract');
      expect(replacedB1.type).toBe('replace');

      if (
        insertedB2.type === 'insert' &&
        insertedAfterB2.type === 'insert' &&
        insertedBeforeRetract.type === 'insert' &&
        retractLater.type === 'retract' &&
        replacedB1.type === 'replace'
      ) {
        // All minted IDs are distinct, non-colliding, and ENTITY_ID_REGEX-valid
        const mintedIds = [
          insertedB2.block.id,
          insertedAfterB2.block.id,
          insertedBeforeRetract.block.id,
          replacedB1.replacement.id,
        ];
        expect(new Set(mintedIds).size).toBe(4);
        for (const id of mintedIds) {
          expect(ENTITY_ID_REGEX.test(id)).toBe(true);
          expect(['b1', 'b2', 'b_locked', 'b_retract_later']).not.toContain(id);
        }

        // afterBlockId chains remapped to minted IDs
        expect(insertedB2.afterBlockId).toBe('b1');
        expect(insertedAfterB2.afterBlockId).toBe(insertedB2.block.id);
        expect(insertedBeforeRetract.afterBlockId).toBe(insertedAfterB2.block.id);
        expect(retractLater.blockId).toBe('b_retract_later');

        // Timestamps inherited from anchor (120_000..130_000) instead of 00:00
        expect(insertedB2.block.audioStartMs).toBe(120_000);
        expect(insertedB2.block.audioEndMs).toBe(130_000);
        expect(insertedAfterB2.block.audioStartMs).toBe(120_000);
        expect(insertedBeforeRetract.block.audioStartMs).toBe(120_000);
        // replace with (0,0) preserves existing block's non-zero timestamp
        expect(replacedB1.replacement.audioStartMs).toBe(120_000);
        expect(replacedB1.replacement.audioEndMs).toBe(130_000);
      }
    });

    it('infers polish insert timestamps from the first retracted block when afterBlockId is null or has 00:00 timestamp', () => {
      const existing: NoteBlock[] = [
        makeBlock({
          id: 'h_zero',
          sortKey: 'a0',
          type: 'h1',
          contentMd: 'Bài giảng',
          audioStartMs: 0,
          audioEndMs: 0,
          status: 'stable',
        }),
        makeBlock({
          id: 'b_17m',
          sortKey: 'a1',
          type: 'bullet',
          contentMd: '- Nội dung ở phút 17.',
          audioStartMs: 1_020_000,
          audioEndMs: 1_032_000,
          status: 'draft',
        }),
      ];

      const deltas = convertCloudMutationsToBlockDeltas(
        'lec_hosted_wipe',
        [
          // Insert appears BEFORE retract and has afterBlockId: null and (0, 0)
          {
            type: 'insert',
            afterBlockId: null,
            block: {
              id: 'p_new_head',
              type: 'h2',
              contentMd: 'Phân tích chủ đề mới',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 0,
              status: 'stable',
            },
          },
          // Insert anchored to an H1 with (0, 0) timestamp also falls back to first retracted block
          {
            type: 'insert',
            afterBlockId: 'h_zero',
            block: {
              id: 'p_new_body',
              type: 'bullet',
              contentMd: '- Nội dung chi tiết ở phút 17.',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 0,
              status: 'stable',
            },
          },
          { type: 'retract', blockId: 'b_17m', reason: 'merged', supersededBy: null },
        ],
        {
          existingBlocks: existing,
          nextRevision: 3,
          nowMs: 1_700_000_200_000,
          mintUniqueIds: true,
        },
      );

      expect(deltas).toHaveLength(3);
      if (deltas[0]?.type === 'insert' && deltas[1]?.type === 'insert') {
        expect(deltas[0].block.audioStartMs).toBe(1_020_000);
        expect(deltas[0].block.audioEndMs).toBe(1_032_000);
        expect(deltas[1].block.audioStartMs).toBe(1_020_000);
        expect(deltas[1].block.audioEndMs).toBe(1_032_000);
      }
    });

    it('always mints unique IDs in HostedSynthesisBridge (chunk_synthesis, polish, ask) and remaps visualCues & citations', async () => {
      let nowMs = 1_700_000_500_000;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === '/v1/synthesis/chunk_synthesis') {
          return new Response(
            JSON.stringify({
              action: 'chunk_synthesis',
              lectureId: 'lec_1',
              provider: 'gemini',
              model: 'gemini-flash-lite-latest',
              audioDeliveryMode: 'wav_passthrough',
              verbatimTranscript: 'Look at the diagram on screen.',
              answerMd: null,
              citations: [],
              mutations: [
                {
                  type: 'insert',
                  afterBlockId: null,
                  block: {
                    id: 'b1',
                    type: 'bullet',
                    contentMd: '- Sơ đồ kiến trúc phân lớp.',
                    codeLang: null,
                    calloutKind: null,
                    audioStartMs: 0,
                    audioEndMs: 0,
                    status: 'draft',
                  },
                },
              ],
              skippedLockedBlockIds: [],
              visualCues: [
                {
                  intent: 'visual_deixis',
                  targetRef: 'Architecture Diagram',
                  temporalHint: 'now',
                  anchorBlockAlias: 'b1',
                  confidence: 0.92,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (path === '/v1/synthesis/polish') {
          return new Response(
            JSON.stringify({
              action: 'polish',
              lectureId: 'lec_1',
              provider: 'gemini',
              model: 'gemini-2.5-flash',
              audioDeliveryMode: 'text_only',
              verbatimTranscript: '',
              answerMd: null,
              citations: [],
              mutations: [
                {
                  type: 'insert',
                  afterBlockId: 'b_prev',
                  block: {
                    id: 'b1', // LLM repeats generic 'b1' even though b1 was retracted earlier in D1
                    type: 'paragraph',
                    contentMd: 'Tổng kết chi tiết kiến trúc.',
                    codeLang: null,
                    calloutKind: null,
                    audioStartMs: 0,
                    audioEndMs: 0,
                    status: 'stable',
                  },
                },
              ],
              skippedLockedBlockIds: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (path === '/v1/synthesis/ask') {
          return new Response(
            JSON.stringify({
              action: 'ask',
              lectureId: 'lec_1',
              provider: 'gemini',
              model: 'gemini-2.5-flash',
              audioDeliveryMode: 'text_only',
              verbatimTranscript: '',
              answerMd: 'Đã bổ sung ví dụ minh họa.',
              citations: [
                { label: 'New Example', blockId: 'p1', audioStartMs: 60_000 },
                { label: 'Existing', blockId: 'b_prev', audioStartMs: 50_000 },
              ],
              mutations: [
                {
                  type: 'insert',
                  afterBlockId: 'b_prev',
                  block: {
                    id: 'p1',
                    type: 'bullet',
                    contentMd: '- Ví dụ minh họa kiến trúc ba tầng.',
                    codeLang: null,
                    calloutKind: null,
                    audioStartMs: 60_000,
                    audioEndMs: 65_000,
                    status: 'stable',
                  },
                },
              ],
              skippedLockedBlockIds: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      }) as unknown as typeof fetch;

      const client = new CloudSyncClient({
        baseUrl: 'https://api.keyleaf.dev',
        getAuthToken: () => 'jwt-token',
        fetchFn: fetchMock,
      });
      const bridge = new HostedSynthesisBridge({ client, clock: () => nowMs });

      const chunk1 = await bridge.synthesizeAudioChunk({
        lectureId: 'lec_1',
        wavBytes: createValidWavBytes(),
        startMs: 30_000,
        endMs: 42_000,
        settings: { liveModel: 'gemini-flash-lite-latest' },
        existingBlocks: [],
        nextRevision: 2,
        enableVisualCues: true,
      });
      const chunk2 = await bridge.synthesizeAudioChunk({
        lectureId: 'lec_1',
        wavBytes: createValidWavBytes(),
        startMs: 42_000,
        endMs: 54_000,
        settings: { liveModel: 'gemini-flash-lite-latest' },
        existingBlocks: [], // even if previous b1 was already retracted and absent from existingBlocks!
        nextRevision: 3,
        enableVisualCues: true,
      });

      const id1 = chunk1.deltas[0]?.type === 'insert' ? chunk1.deltas[0].block.id : '';
      const id2 = chunk2.deltas[0]?.type === 'insert' ? chunk2.deltas[0].block.id : '';
      expect(id1).not.toBe('b1');
      expect(id2).not.toBe('b1');
      expect(id1).not.toBe(id2);
      expect(ENTITY_ID_REGEX.test(id1)).toBe(true);
      expect(ENTITY_ID_REGEX.test(id2)).toBe(true);
      // visualCues.anchorBlockAlias remapped to the minted ID
      expect(chunk1.visualCues[0]?.anchorBlockAlias).toBe(id1);
      expect(chunk2.visualCues[0]?.anchorBlockAlias).toBe(id2);

      // polishLecture mints fresh ID AND inherits b_prev's 50s timestamp instead of 00:00
      const prevBlock = makeBlock({
        id: 'b_prev',
        sortKey: 'a0',
        audioStartMs: 50_000,
        audioEndMs: 58_000,
        status: 'stable',
      });
      const polishRes = await bridge.polishLecture({
        lectureId: 'lec_1',
        settings: { consolidatorModel: 'gemini-2.5-flash' },
        existingBlocks: [prevBlock],
        nextRevision: 4,
      });
      expect(polishRes.deltas).toHaveLength(1);
      const polishDelta = polishRes.deltas[0]!;
      expect(polishDelta.type).toBe('insert');
      if (polishDelta.type === 'insert') {
        expect(polishDelta.block.id).not.toBe('b1');
        expect(polishDelta.block.id).not.toBe(id1);
        expect(polishDelta.block.audioStartMs).toBe(50_000);
        expect(polishDelta.block.audioEndMs).toBe(58_000);
      }

      // askQuestion mints fresh ID AND remaps citation pointing to 'p1' while leaving 'b_prev' intact
      const askRes = await bridge.askQuestion({
        lectureId: 'lec_1',
        question: 'Thêm ví dụ minh họa',
        settings: { consolidatorModel: 'gemini-2.5-flash' },
        existingBlocks: [prevBlock],
        nextRevision: 5,
      });
      const askInsertId = askRes.deltas[0]?.type === 'insert' ? askRes.deltas[0].block.id : '';
      expect(askInsertId).not.toBe('p1');
      expect(askRes.citations[0]?.blockId).toBe(askInsertId);
      expect(askRes.citations[1]?.blockId).toBe('b_prev');
    });
  });

  describe('2. Hosted mid-recording tryIdleConsolidation scoping, CAS guard & simulator parity', () => {
    it('bounds hosted idle consolidation windows, marks outside/trailing blocks user_locked, and rejects stale/out-of-scope/unanchored CAS deltas', () => {
      const blocks: NoteBlock[] = [
        makeBlock({
          id: 'ch0_h2',
          sortKey: 'a00',
          type: 'h2',
          contentMd: 'Chương mở đầu ở phút 0',
          audioStartMs: 5_000,
          audioEndMs: 10_000,
          status: 'stable',
          revision: 1,
        }),
        makeBlock({
          id: 'ch0_b1',
          sortKey: 'a01',
          type: 'bullet',
          contentMd: '- Nội dung ổn định ở phút 0.',
          audioStartMs: 10_000,
          audioEndMs: 20_000,
          status: 'stable',
          revision: 1,
        }),
        makeBlock({
          id: 'd1',
          sortKey: 'a02',
          type: 'bullet',
          contentMd: '- Ý nháp thứ nhất ở phút 16.',
          audioStartMs: 960_000,
          audioEndMs: 970_000,
          status: 'draft',
          revision: 2,
        }),
        makeBlock({
          id: 'd2',
          sortKey: 'a03',
          type: 'bullet',
          contentMd: '- Ý nháp thứ hai ở phút 16.',
          audioStartMs: 975_000,
          audioEndMs: 985_000,
          status: 'draft',
          revision: 2,
        }),
        makeBlock({
          id: 'd3',
          sortKey: 'a04',
          type: 'bullet',
          contentMd: '- Ý nháp thứ ba ở phút 16.',
          audioStartMs: 990_000,
          audioEndMs: 1_000_000,
          status: 'draft',
          revision: 2,
        }),
        // Trailing live chunk with two blocks sharing audioStartMs = 1_020_000
        makeBlock({
          id: 'live_tail_1',
          sortKey: 'a05',
          type: 'bullet',
          contentMd: '- Khối trực tiếp đang ghi 1.',
          audioStartMs: 1_020_000,
          audioEndMs: 1_030_000,
          status: 'draft',
          revision: 3,
        }),
        makeBlock({
          id: 'live_tail_2',
          sortKey: 'a06',
          type: 'bullet',
          contentMd: '- Khối trực tiếp đang ghi 2.',
          audioStartMs: 1_020_000,
          audioEndMs: 1_030_000,
          status: 'draft',
          revision: 3,
        }),
      ];

      const windows = selectHostedIdleConsolidationWindows(blocks, {
        onlyDrafts: true,
        minCandidates: 3,
        excludeTrailingCount: 1,
      });
      expect(windows).toHaveLength(1);
      // Chunk alignment excludes BOTH live_tail_1 and live_tail_2!
      expect(windows[0]!.map((b) => b.id)).toEqual(['d1', 'd2', 'd3']);

      const snapshot = buildHostedIdleWindowSnapshot(blocks, windows[0]!, {
        onlyDrafts: true,
        excludeTrailingCount: 1,
      });
      expect(snapshot).not.toBeNull();
      expect(Array.from(snapshot!.mutableRevisions.keys())).toEqual(['d1', 'd2', 'd3']);
      expect(snapshot!.allowTailNullAnchor).toBe(false);

      // Earlier stable blocks AND trailing live blocks are sent as read-only 'user_locked'
      const scopedById = new Map(snapshot!.scopedExistingBlocks.map((b) => [b.id, b]));
      expect(scopedById.get('ch0_h2')?.status).toBe('user_locked');
      expect(scopedById.get('ch0_b1')?.status).toBe('user_locked');
      expect(scopedById.get('live_tail_1')?.status).toBe('user_locked');
      expect(scopedById.get('live_tail_2')?.status).toBe('user_locked');
      expect(scopedById.get('d1')?.status).toBe('draft');
      expect(scopedById.get('d2')?.status).toBe('draft');
      expect(scopedById.get('d3')?.status).toBe('draft');

      // Simulate concurrent chunk_synthesis bumping d2's revision while polish was in flight
      const postFlightBlocks = blocks.map((b) =>
        b.id === 'd2' ? { ...b, revision: 9, contentMd: '- Ý nháp 2 đã được chunk mới cập nhật.' } : b,
      );

      // 1. Out-of-scope mutations (ch0_h2, live_tail_1), stale CAS (d2), and unanchored null insert are ALL rejected;
      //    valid in-window update on unchanged d1 succeeds!
      const mixedDeltas: BlockDelta[] = [
        { type: 'update', block: { ...blocks[0]!, contentMd: 'Viết lại phút 0!' } },
        { type: 'retract', blockId: 'live_tail_1' },
        { type: 'update', block: { ...blocks[3]!, contentMd: 'Ghi đè d2 bản cũ!' } },
        {
          type: 'insert',
          afterBlockId: null,
          block: makeBlock({ id: 'blk_unanchored', sortKey: '', contentMd: '- Chèn cuối không neo.' }),
        },
        {
          type: 'update',
          block: { ...blocks[2]!, contentMd: '- Ý nháp thứ nhất ở phút 16 (đã gọt gọn).', status: 'stable' },
        },
      ];
      const safe = filterHostedCasSafeDeltas(mixedDeltas, snapshot!, postFlightBlocks);
      expect(safe).toHaveLength(1);
      expect(safe[0]!.type).toBe('update');
      if (safe[0]!.type === 'update') {
        expect(safe[0]!.block.id).toBe('d1');
      }

      // 2. Coupled retract + insert atomicity: if replacement insert fails CAS (anchor d2 bumped),
      //    pure retract(d3) in the same batch MUST be stripped so d3 is NEVER wiped!
      const coupledFailInsert: BlockDelta[] = [
        { type: 'retract', blockId: 'd3' },
        {
          type: 'insert',
          afterBlockId: 'd2', // stale anchor revision!
          block: makeBlock({ id: 'blk_merged_d3', sortKey: '', contentMd: '- Nội dung gộp thay d3.' }),
        },
      ];
      expect(filterHostedCasSafeDeltas(coupledFailInsert, snapshot!, postFlightBlocks)).toEqual([]);
    });

    it('enforces hosted mid-recording tryIdleConsolidation scope + CAS guard end-to-end against concurrent chunk_synthesis in LiveSessionController', async () => {
      const store = new NotebookStore({
        persistence: new InMemoryNotebookPersistence(),
        seedDemo: false,
      });
      const course = store.saveCourse({ title: 'Quản trị học', colorHex: '#2563EB' });

      let capturedAudioCb: BrowserAudioSessionCallbacks | null = null;
      let releasePolish!: () => void;
      const polishGate = new Promise<void>((resolve) => {
        releasePolish = resolve;
      });
      let polishStartedResolve!: () => void;
      const polishStarted = new Promise<void>((resolve) => {
        polishStartedResolve = resolve;
      });

      const seenPolishInputs: HostedPolishInput[] = [];
      let chunkCallCount = 0;

      const fakeHostedBridge = {
        synthesizeAudioChunk: vi.fn(async (input: { lectureId: string; startMs: number; endMs: number }) => {
          chunkCallCount += 1;
          const id = `blk_live_${chunkCallCount}`;
          return {
            verbatimTranscript: `Đoạn giảng trực tiếp số ${chunkCallCount}.`,
            deltas: [
              {
                type: 'insert' as const,
                afterBlockId: null,
                block: makeBlock({
                  id,
                  lectureId: input.lectureId,
                  sortKey: '',
                  type: 'bullet',
                  contentMd: `- Nội dung chunk trực tiếp số ${chunkCallCount} về chiến lược tổ chức.`,
                  audioStartMs: input.startMs,
                  audioEndMs: input.endMs,
                  status: 'draft',
                  revision: store.getRevision() + 1,
                }),
              },
            ],
            model: 'gemini-flash-lite-latest',
            skippedLockedBlockIds: [],
            fallbackModelUsed: null,
            visualCues: [],
          };
        }),
        polishLecture: vi.fn(async (input: HostedPolishInput) => {
          seenPolishInputs.push(input);
          polishStartedResolve();
          await polishGate;
          // Attempt malicious/buggy mutations:
          // 1) Rewrite minute-0 heading (out of scope!)
          // 2) Retract trailing live chunk (excluded by excludeTrailingCount!)
          // 3) Retract d1 while its coupled replacement insert anchors on stale d2 (bumping in flight!)
          // 4) Validly polish d3 inside the draft window
          const d3 = input.existingBlocks.find((b) => b.id === 'd3')!;
          return {
            deltas: [
              {
                type: 'update' as const,
                block: { ...input.existingBlocks.find((b) => b.id === 'ch0_h2')!, contentMd: 'PHÚT 0 BỊ GHI ĐÈ!' },
              },
              { type: 'retract' as const, blockId: 'blk_live_1' },
              { type: 'retract' as const, blockId: 'd1' },
              {
                type: 'insert' as const,
                afterBlockId: 'd2',
                block: makeBlock({
                  id: 'blk_polish_stale_anchor',
                  lectureId: input.lectureId,
                  sortKey: '',
                  contentMd: '- Bản gộp neo trên d2 đã cũ.',
                }),
              },
              {
                type: 'update' as const,
                block: {
                  ...d3,
                  contentMd: '- **Phối hợp liên phòng ban:** Giảm độ trễ và tăng trách nhiệm giải trình.',
                  status: 'stable' as const,
                },
              },
            ],
            model: 'gemini-2.5-flash',
            skippedLockedBlockIds: [],
            fallbackModelUsed: null,
          };
        }),
      };

      let nowMs = 1_700_000_000_000;
      const controller = new LiveSessionController({
        store,
        audioSessionFactory: (cb) => {
          capturedAudioCb = cb;
          return {
            start: vi.fn().mockResolvedValue(undefined),
            pause: vi.fn(),
            resume: vi.fn().mockResolvedValue(undefined),
            stop: vi.fn().mockResolvedValue(null),
          };
        },
        aiClient: {
          testConnection: vi.fn(),
          completeAudioChunk: vi.fn(),
          consolidateDrafts: vi.fn(),
        },
        hosted: {
          isActive: () => true,
          getServiceFingerprintContext: () => ({
            serviceMode: 'hosted',
            cloudBaseUrl: 'https://cloud.example.com',
          }),
          bridge: fakeHostedBridge as never,
          onFallbackModel: () => undefined,
          classifyError: () => ({
            kind: 'network',
            retryable: true,
            retryAfterMs: null,
            userMessage: 'Network error',
            openSettingsSuggested: false,
            hostErrorCode: 'NETWORK_ERROR',
          }),
        },
        enableWebSpeechPreview: false,
        clock: () => nowMs,
        delegate: {
          getCaptureMode: () => 'mic',
          getCapturePreferences: () => store.getPreferences(),
          getRefinementProgressScale: () => 1,
          resetPlayer: () => undefined,
          onCaptureStateChanged: () => undefined,
          onCaptureTelemetry: () => undefined,
          onCapturePendingChange: () => undefined,
          onNotebookReset: () => undefined,
          onPlaybackReset: () => undefined,
          onBlockDeltas: () => undefined,
          onLectureListChanged: () => undefined,
          onLiveCaption: () => undefined,
          onRefinementStatus: () => undefined,
        },
      });

      const started = await controller.startCapture(course.id, 'Quản trị chiến lược');
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const lectureId = started.lectureId;

      // Seed minute-0 stable chapter + 4 drafts (triggers mid-drain Pass 2 with excludeTrailingCount=1 when chunk 1 arrives)
      store.setBlocks(lectureId, [
        makeBlock({
          id: 'ch0_h2',
          lectureId,
          sortKey: 'a00',
          type: 'h2',
          contentMd: 'Tổng quan quản trị chiến lược',
          audioStartMs: 5_000,
          audioEndMs: 10_000,
          status: 'stable',
          revision: 1,
        }),
        makeBlock({
          id: 'ch0_b1',
          lectureId,
          sortKey: 'a01',
          type: 'bullet',
          contentMd: '- Quản trị chiến lược xác định mục tiêu dài hạn và phân bổ nguồn lực hợp lý.',
          audioStartMs: 12_000,
          audioEndMs: 25_000,
          status: 'stable',
          revision: 1,
        }),
        makeBlock({
          id: 'd1',
          lectureId,
          sortKey: 'a02',
          type: 'bullet',
          contentMd: '- Cơ cấu chức năng phân chia công việc theo chuyên môn sâu.',
          audioStartMs: 960_000,
          audioEndMs: 970_000,
          status: 'draft',
          revision: 2,
        }),
        makeBlock({
          id: 'd2',
          lectureId,
          sortKey: 'a03',
          type: 'bullet',
          contentMd: '- Cơ cấu ma trận kết hợp quản lý chức năng và quản lý dự án.',
          audioStartMs: 975_000,
          audioEndMs: 985_000,
          status: 'draft',
          revision: 2,
        }),
        makeBlock({
          id: 'd3',
          lectureId,
          sortKey: 'a04',
          type: 'bullet',
          contentMd: '- Phối hợp liên phòng ban giúp giảm độ trễ và tăng trách nhiệm giải trình.',
          audioStartMs: 990_000,
          audioEndMs: 1_000_000,
          status: 'draft',
          revision: 2,
        }),
        makeBlock({
          id: 'd4',
          lectureId,
          sortKey: 'a05',
          type: 'bullet',
          contentMd: '- Văn hóa doanh nghiệp định hình hành vi và cách ra quyết định hằng ngày.',
          audioStartMs: 1_005_000,
          audioEndMs: 1_010_000,
          status: 'draft',
          revision: 2,
        }),
        makeBlock({
          id: 'd5',
          lectureId,
          sortKey: 'a06',
          type: 'bullet',
          contentMd: '- Hệ thống phản hồi nội bộ giúp phát hiện điểm nghẽn vận hành kịp thời.',
          audioStartMs: 1_011_000,
          audioEndMs: 1_015_000,
          status: 'draft',
          revision: 2,
        }),
        makeBlock({
          id: 'd6',
          lectureId,
          sortKey: 'a07',
          type: 'bullet',
          contentMd: '- Phân quyền rõ ràng cho cấp quản lý trung gian giúp tổ chức phản ứng linh hoạt.',
          audioStartMs: 1_016_000,
          audioEndMs: 1_019_000,
          status: 'draft',
          revision: 2,
        }),
      ]);

      // Advance clock so mid-drain Pass-2 cooldown is satisfied, then feed chunk 1 -> triggers hosted tryIdleConsolidation
      nowMs += 60_000;
      capturedAudioCb!.onSpeechChunk({
        wavBytes: createValidWavBytes(),
        startMs: 1_020_000,
        endMs: 1_032_000,
      });

      await polishStarted;
      expect(seenPolishInputs).toHaveLength(1);
      const sentById = new Map(seenPolishInputs[0]!.existingBlocks.map((b) => [b.id, b]));
      // Earlier stable chapter AND trailing live chunk blk_live_1 are marked user_locked (read-only)!
      expect(sentById.get('ch0_h2')?.status).toBe('user_locked');
      expect(sentById.get('ch0_b1')?.status).toBe('user_locked');
      expect(sentById.get('blk_live_1')?.status).toBe('user_locked');
      expect(sentById.get('d1')?.status).toBe('draft');
      expect(sentById.get('d3')?.status).toBe('draft');

      // While polishLecture is STILL IN FLIGHT, concurrently bump d2's revision AND enqueue live chunk 2!
      store.applyBlockDeltas(lectureId, [
        {
          type: 'update',
          block: {
            ...store.getBlocks(lectureId).find((b) => b.id === 'd2')!,
            contentMd: '- Cơ cấu ma trận kết hợp hai tuyến báo cáo song song (cập nhật trực tiếp).',
            revision: 99,
          },
        },
      ]);
      capturedAudioCb!.onSpeechChunk({
        wavBytes: createValidWavBytes(),
        startMs: 1_032_000,
        endMs: 1_044_000,
      });
      await vi.waitFor(() => {
        expect(store.getBlocks(lectureId).some((b) => b.id === 'blk_live_2')).toBe(true);
      });

      // Now release polishLecture and wait for consolidation to settle
      releasePolish();
      await vi.waitFor(() => {
        expect(store.getBlocks(lectureId).find((b) => b.id === 'd3')?.status).toBe('stable');
      });

      const finalBlocks = store.getBlocks(lectureId);
      // 1. Minute-0 heading untouched
      expect(finalBlocks.find((b) => b.id === 'ch0_h2')?.contentMd).toBe('Tổng quan quản trị chiến lược');
      // 2. Trailing live chunks blk_live_1 and blk_live_2 preserved in chronological tail order
      expect(finalBlocks.some((b) => b.id === 'blk_live_1')).toBe(true);
      expect(finalBlocks.some((b) => b.id === 'blk_live_2')).toBe(true);
      const live1Idx = finalBlocks.findIndex((b) => b.id === 'blk_live_1');
      const live2Idx = finalBlocks.findIndex((b) => b.id === 'blk_live_2');
      expect(live2Idx).toBeGreaterThan(live1Idx);
      // 3. d1 was NOT wiped (its retract was stripped because coupled insert on stale d2 failed CAS!)
      expect(finalBlocks.some((b) => b.id === 'd1')).toBe(true);
      // 4. Stale-anchor insert was rejected
      expect(finalBlocks.some((b) => b.id === 'blk_polish_stale_anchor')).toBe(false);
      // 5. Concurrent update on d2 preserved
      expect(finalBlocks.find((b) => b.id === 'd2')?.revision).toBe(99);
      // 6. Safe in-window update on d3 applied cleanly
      expect(finalBlocks.find((b) => b.id === 'd3')?.contentMd).toContain('**Phối hợp liên phòng ban:**');

      controller.dispose();
    });

    it('drops headings chained off dropped body inserts when failedRetractCount > 0 and accepts insert anchored to same-ID replace(X -> X)', () => {
      const blocks: NoteBlock[] = [
        makeBlock({ id: 'd1', sortKey: 'a1', status: 'draft', revision: 1 }),
        makeBlock({ id: 'd2', sortKey: 'a2', status: 'draft', revision: 1 }),
        makeBlock({ id: 'live_tail', sortKey: 'a3', status: 'draft', revision: 1 }),
      ];
      const snapshot = buildHostedIdleWindowSnapshot(blocks, [blocks[0]!, blocks[1]!], {
        onlyDrafts: true,
        excludeTrailingCount: 1,
      })!;

      // 1. failedRetractCount > 0 (retract on out-of-scope live_tail) drops body_ins,
      //    so chained headings (head_chained -> subhead_chained) MUST also be dropped instead
      //    of emitting dangling afterBlockIds, while direct heading anchored on d1 stays kept.
      const chainedDeltas: BlockDelta[] = [
        { type: 'retract', blockId: 'live_tail' },
        {
          type: 'insert',
          afterBlockId: 'd1',
          block: makeBlock({ id: 'body_ins', sortKey: '', type: 'bullet', contentMd: '- Body' }),
        },
        {
          type: 'insert',
          afterBlockId: 'body_ins',
          block: makeBlock({ id: 'head_chained', sortKey: '', type: 'h2', contentMd: 'Chained Heading' }),
        },
        {
          type: 'insert',
          afterBlockId: 'head_chained',
          block: makeBlock({ id: 'subhead_chained', sortKey: '', type: 'h3', contentMd: 'Chained Subheading' }),
        },
        {
          type: 'insert',
          afterBlockId: 'd1',
          block: makeBlock({ id: 'head_direct', sortKey: '', type: 'h2', contentMd: 'Direct Heading' }),
        },
      ];
      const filteredChain = filterHostedCasSafeDeltas(chainedDeltas, snapshot, blocks);
      expect(filteredChain).toHaveLength(1);
      expect(filteredChain[0]!.type).toBe('insert');
      if (filteredChain[0]!.type === 'insert') {
        expect(filteredChain[0]!.block.id).toBe('head_direct');
        expect(filteredChain[0]!.afterBlockId).toBe('d1');
      }

      // 2. replace(d1 -> d1) followed by insert(afterBlockId: d1) succeeds cleanly
      const sameIdReplaceChain: BlockDelta[] = [
        {
          type: 'replace',
          retractedBlockId: 'd1',
          replacement: makeBlock({ id: 'd1', sortKey: 'a1', contentMd: '- Refined d1', status: 'stable' }),
        },
        {
          type: 'insert',
          afterBlockId: 'd1',
          block: makeBlock({ id: 'after_same_id_rep', sortKey: '', contentMd: '- Follow-up after d1' }),
        },
      ];
      const filteredSameId = filterHostedCasSafeDeltas(sameIdReplaceChain, snapshot, blocks);
      expect(filteredSameId).toHaveLength(2);
      expect(filteredSameId[1]!.type).toBe('insert');
    });

    it('keeps simulateHostedBlockDeltas in parity with NotebookStore.applyBlockDeltas for colliding inserts, colliding replaces, and sortKey placement', () => {
      const store = new NotebookStore({
        persistence: new InMemoryNotebookPersistence(),
        seedDemo: false,
      });
      const course = store.saveCourse({ title: 'Parity', colorHex: '#2563EB' });
      const lec = store.createLecture(course.id, 'L1');
      const initial: NoteBlock[] = [
        makeBlock({ id: 'b1', lectureId: lec.id, sortKey: 'a1', contentMd: 'First' }),
        makeBlock({ id: 'b3', lectureId: lec.id, sortKey: 'a3', contentMd: 'Third' }),
      ];
      store.setBlocks(lec.id, initial);

      const deltas: BlockDelta[] = [
        // Colliding insert on b1 -> both NotebookStore and simulator MUST skip
        {
          type: 'insert',
          afterBlockId: null,
          block: makeBlock({ id: 'b1', lectureId: lec.id, sortKey: 'a9', contentMd: 'Duplicate!' }),
        },
        // Colliding replace (b1 -> b3 where b3 already exists) -> both MUST skip
        {
          type: 'replace',
          retractedBlockId: 'b1',
          replacement: makeBlock({ id: 'b3', lectureId: lec.id, sortKey: 'a1', contentMd: 'Collide replace!' }),
        },
        // Unanchored insert with explicit sortKey 'a2' -> both insert between b1 and b3
        {
          type: 'insert',
          afterBlockId: null,
          block: makeBlock({ id: 'b2', lectureId: lec.id, sortKey: 'a2', contentMd: 'Middle' }),
        },
      ];

      const simulated = simulateHostedBlockDeltas(initial, deltas, new Set());
      store.applyBlockDeltas(lec.id, deltas);
      const actual = store.getBlocks(lec.id);

      expect(simulated.map((b) => `${b.id}:${b.contentMd}`)).toEqual(
        actual.map((b) => `${b.id}:${b.contentMd}`),
      );
      expect(simulated.map((b) => b.id)).toEqual(['b1', 'b2', 'b3']);
    });
  });

  describe('3. passesMonotonicGate prose-wipe protection in auto and study styles', () => {
    const conceptualVietnameseLecture: NoteBlock[] = [
      makeBlock({
        id: 'h1_title',
        sortKey: 'a00',
        type: 'h1',
        contentMd: 'Tư tưởng Hồ Chí Minh về độc lập dân tộc và chủ nghĩa xã hội',
        audioStartMs: 0,
        audioEndMs: 5_000,
        status: 'stable',
      }),
      makeBlock({
        id: 'h2_sec1',
        sortKey: 'a01',
        type: 'h2',
        contentMd: 'Bản chất của quyền độc lập dân tộc',
        audioStartMs: 10_000,
        audioEndMs: 15_000,
        status: 'stable',
      }),
      makeBlock({
        id: 'b1_1',
        sortKey: 'a02',
        type: 'bullet',
        contentMd: '- Độc lập tự do là quyền thiêng liêng bất khả xâm phạm của tất cả các dân tộc.',
        audioStartMs: 20_000,
        audioEndMs: 35_000,
        status: 'draft',
      }),
      makeBlock({
        id: 'b1_2',
        sortKey: 'a03',
        type: 'bullet',
        contentMd: '- Độc lập dân tộc phải gắn liền với tự do hạnh phúc ấm no của nhân dân.',
        audioStartMs: 40_000,
        audioEndMs: 55_000,
        status: 'draft',
      }),
      makeBlock({
        id: 'h2_sec2',
        sortKey: 'a04',
        type: 'h2',
        contentMd: 'Yêu cầu đối với nền độc lập thật sự',
        audioStartMs: 60_000,
        audioEndMs: 65_000,
        status: 'stable',
      }),
      makeBlock({
        id: 'b2_1',
        sortKey: 'a05',
        type: 'bullet',
        contentMd: '- Nền độc lập phải thật sự hoàn toàn và triệt để trên mọi lĩnh vực chính trị kinh tế.',
        audioStartMs: 70_000,
        audioEndMs: 85_000,
        status: 'draft',
      }),
      makeBlock({
        id: 'b2_2',
        sortKey: 'a06',
        type: 'bullet',
        contentMd: '- Độc lập dân tộc luôn gắn liền với thống nhất và toàn vẹn lãnh thổ quốc gia.',
        audioStartMs: 90_000,
        audioEndMs: 105_000,
        status: 'draft',
      }),
    ];

    it('rejects total body wipe leaving only headings on conceptual Vietnamese prose (0 numbers/math/code) in both auto and study', () => {
      const headingsOnly = conceptualVietnameseLecture.filter(
        (b) => b.type === 'h1' || b.type === 'h2',
      );
      for (const style of ['auto', 'study'] as const) {
        const beforeAudit = auditDocumentRedundancy(conceptualVietnameseLecture, undefined, { style });
        const afterAudit = auditDocumentRedundancy(headingsOnly, undefined, { style });
        expect(beforeAudit.criticalFactCount).toBe(0);
        expect(afterAudit.criticalFactCount).toBe(0);
        expect(
          passesMonotonicGate(beforeAudit, afterAudit, {
            style,
            beforeBlocks: conceptualVietnameseLecture,
            candidateBlocks: headingsOnly,
          }),
        ).toBe(false);
      }
    });

    it('rejects hollowing out a populated section into an empty heading or dropping >50% of unique salient prose tokens', () => {
      // Case A: Section 2 body wiped leaving h2_sec2 empty (Section 1 still intact)
      const sec2Hollowed = conceptualVietnameseLecture.filter(
        (b) => b.id !== 'b2_1' && b.id !== 'b2_2',
      );
      // Case B: Section 2 heading + body deleted AND b1_2 deleted (0 empty headings, but >50% unique prose tokens lost)
      const truncatedProse = conceptualVietnameseLecture.filter(
        (b) => b.id === 'h1_title' || b.id === 'h2_sec1' || b.id === 'b1_1',
      );

      for (const style of ['auto', 'study'] as const) {
        const beforeAudit = auditDocumentRedundancy(conceptualVietnameseLecture, undefined, { style });
        expect(
          passesMonotonicGate(
            beforeAudit,
            auditDocumentRedundancy(sec2Hollowed, undefined, { style }),
            { style, beforeBlocks: conceptualVietnameseLecture, candidateBlocks: sec2Hollowed },
          ),
        ).toBe(false);
        expect(
          passesMonotonicGate(
            beforeAudit,
            auditDocumentRedundancy(truncatedProse, undefined, { style }),
            { style, beforeBlocks: conceptualVietnameseLecture, candidateBlocks: truncatedProse },
          ),
        ).toBe(false);
      }
    });

    it('still allows legitimate deduplication of overlapping bullets and banter retraction in auto and study', () => {
      const duplicateLecture: NoteBlock[] = [
        makeBlock({
          id: 'h2_1',
          sortKey: 'a00',
          type: 'h2',
          contentMd: 'Khái niệm cung cầu thị trường',
          audioStartMs: 0,
          audioEndMs: 5_000,
        }),
        makeBlock({
          id: 'dup1',
          sortKey: 'a01',
          type: 'bullet',
          contentMd: '- Quy luật cung cầu phản ánh mối quan hệ giữa người mua và người bán trên thị trường.',
          audioStartMs: 10_000,
          audioEndMs: 20_000,
        }),
        makeBlock({
          id: 'dup2',
          sortKey: 'a02',
          type: 'bullet',
          contentMd: '- Cung cầu thể hiện quan hệ giữa người mua và người bán giúp xác định giá cân bằng.',
          audioStartMs: 25_000,
          audioEndMs: 35_000,
        }),
        makeBlock({
          id: 'dup3',
          sortKey: 'a03',
          type: 'bullet',
          contentMd: '- Khi cầu tăng vượt cung thì giá hàng hóa trên thị trường có xu hướng tăng lên.',
          audioStartMs: 40_000,
          audioEndMs: 50_000,
        }),
        makeBlock({
          id: 'banter',
          sortKey: 'a04',
          type: 'bullet',
          contentMd: '- Các em nghe rõ micro chưa điểm danh nhé.',
          audioStartMs: 55_000,
          audioEndMs: 60_000,
        }),
      ];

      // Merge 3 overlapping bullets into 1 rich bullet + retract banter
      const deduped: NoteBlock[] = [
        duplicateLecture[0]!,
        makeBlock({
          id: 'dup1',
          sortKey: 'a01',
          type: 'bullet',
          contentMd:
            '- **Quy luật cung cầu:** Phản ánh mối quan hệ giữa người mua và người bán trên thị trường, giúp xác định giá cân bằng; khi cầu tăng vượt cung thì giá hàng hóa có xu hướng tăng lên.',
          audioStartMs: 10_000,
          audioEndMs: 50_000,
          status: 'stable',
        }),
      ];

      for (const style of ['auto', 'study'] as const) {
        const beforeAudit = auditDocumentRedundancy(duplicateLecture, undefined, { style });
        const afterAudit = auditDocumentRedundancy(deduped, undefined, { style });
        expect(
          passesMonotonicGate(beforeAudit, afterAudit, {
            style,
            beforeBlocks: duplicateLecture,
            candidateBlocks: deduped,
          }),
        ).toBe(true);
      }
    });

    it('prevents consolidateSlice bare-integer pure-retract fallback from bypassing prose-wipe protection', async () => {
      let blocks = conceptualVietnameseLecture.map((b) => ({ ...b }));
      let commitCalls = 0;
      const wipingEngine = new LiveNoteSynthesisEngine({
        aiClient: {
          testConnection: vi.fn(),
          completeAudioChunk: vi.fn(),
          consolidateDrafts: vi.fn().mockResolvedValue({
            rawContent: JSON.stringify({
              ops: [
                { op: 'retract_block', target_id: 'b1_1', reason: 'hallucinated wipe' },
                { op: 'retract_block', target_id: 'b1_2', reason: 'hallucinated wipe' },
                { op: 'retract_block', target_id: 'b2_1', reason: 'hallucinated wipe' },
                { op: 'retract_block', target_id: 'b2_2', reason: 'hallucinated wipe' },
              ],
            }),
            latencyMs: 20,
          }),
        },
      });

      const applied = await wipingEngine.consolidateWindow({
        lectureId: 'lec_hosted_wipe',
        glossaryHint: '',
        settings: TEST_SETTINGS,
        getCurrentBlocks: () => blocks,
        commitOps: (ops) => {
          commitCalls += 1;
          blocks = applySanitizedOpsToBlocks('lec_hosted_wipe', blocks, 2, ops).blocks;
        },
        onlyDrafts: true,
        minCandidates: 2,
      });

      expect(applied).toBe(0);
      expect(commitCalls).toBe(0);
      expect(blocks.filter((b) => b.type === 'bullet')).toHaveLength(4);
    });

    it('rejects wiping a trailing draft window on a long conceptual lecture via scopeBlockIds while allowing legitimate dedup against earlier stable blocks', () => {
      // Long lecture: 24 earlier stable conceptual blocks across earlier chapters + 1 populated heading
      // + 4 unique minute-17 draft blocks in the mutable window.
      const earlierTopics = [
        'Hành vi tiêu dùng và độ co giãn nhu cầu theo thu nhập hộ gia đình.',
        'Chi phí biên và quy luật năng suất cận biên giảm dần trong ngắn hạn.',
        'Cấu trúc thị trường cạnh tranh hoàn hảo và điểm hòa vốn doanh nghiệp.',
        'Độc quyền tự nhiên và chính sách điều tiết giá của cơ quan quản lý.',
        'Thất bại thị trường do ngoại ứng tiêu cực và hàng hóa công cộng.',
        'Tổng sản phẩm quốc nội và phương pháp hạch toán chi tiêu vĩ mô.',
        'Chính sách tài khóa mở rộng thông qua đầu tư công và thuế suất.',
        'Chính sách tiền tệ của ngân hàng trung ương kiểm soát cung tiền.',
        'Cán cân thanh toán quốc tế và tỷ giá hối đoái thả nổi có quản lý.',
        'Tăng trưởng kinh tế dài hạn dựa trên tích lũy vốn nhân lực đổi mới.',
        'Chu kỳ kinh doanh và ổn định hóa tự động trong giai đoạn suy thoái.',
        'Thị trường lao động và thất nghiệp cơ cấu do chuyển dịch công nghệ.',
      ];
      const earlierBlocks: NoteBlock[] = [
        makeBlock({
          id: 'h2_earlier',
          sortKey: 'a000',
          type: 'h2',
          contentMd: 'Kiến thức nền tảng các chương trước',
          audioStartMs: 0,
          audioEndMs: 5_000,
          status: 'stable',
        }),
        ...earlierTopics.map((text, idx) =>
          makeBlock({
            id: `stable_${idx + 1}`,
            sortKey: `a${String(idx + 1).padStart(3, '0')}`,
            type: 'bullet',
            contentMd: `- ${text}`,
            audioStartMs: (idx + 1) * 30_000,
            audioEndMs: (idx + 1) * 30_000 + 20_000,
            status: 'stable',
          }),
        ),
        // Heading already populated by stable_cur_1 -> wiping trailing drafts leaves 0 empty headings!
        makeBlock({
          id: 'h2_current',
          sortKey: 'a100',
          type: 'h2',
          contentMd: 'Quản trị rủi ro chuỗi cung ứng toàn cầu',
          audioStartMs: 900_000,
          audioEndMs: 905_000,
          status: 'stable',
        }),
        makeBlock({
          id: 'stable_cur_1',
          sortKey: 'a101',
          type: 'bullet',
          contentMd: '- Đa dạng hóa nhà cung cấp giúp giảm phụ thuộc vào một khu vực địa lý duy nhất.',
          audioStartMs: 910_000,
          audioEndMs: 925_000,
          status: 'stable',
        }),
      ];

      const uniqueDraftWindow: NoteBlock[] = [
        makeBlock({
          id: 'w_d1',
          sortKey: 'a102',
          type: 'bullet',
          contentMd: '- Dự trữ an toàn chiến lược bảo vệ dây chuyền lắp ráp khi cảng biển tắc nghẽn.',
          audioStartMs: 960_000,
          audioEndMs: 975_000,
          status: 'draft',
        }),
        makeBlock({
          id: 'w_d2',
          sortKey: 'a103',
          type: 'bullet',
          contentMd: '- Cảm biến truy xuất nguồn gốc thời gian thực giúp phát hiện sớm sai lệch nhiệt độ kho lạnh.',
          audioStartMs: 980_000,
          audioEndMs: 995_000,
          status: 'draft',
        }),
        makeBlock({
          id: 'w_d3',
          sortKey: 'a104',
          type: 'bullet',
          contentMd: '- Hợp đồng chia sẻ rủi ro linh hoạt ràng buộc trách nhiệm giao hàng đúng hạn với đối tác vận tải.',
          audioStartMs: 1_000_000,
          audioEndMs: 1_015_000,
          status: 'draft',
        }),
      ];

      const beforeUnique = [...earlierBlocks, ...uniqueDraftWindow];
      const wipedWindowCandidate = [...earlierBlocks]; // wiped all 3 minute-17 drafts; whole doc still has >80% tokens & 0 empty headings!
      const scopeIds = new Set(uniqueDraftWindow.map((b) => b.id));

      for (const style of ['auto', 'study'] as const) {
        const beforeAudit = auditDocumentRedundancy(beforeUnique, undefined, { style });
        const afterAudit = auditDocumentRedundancy(wipedWindowCandidate, undefined, { style });
        expect(
          passesMonotonicGate(beforeAudit, afterAudit, {
            style,
            beforeBlocks: beforeUnique,
            candidateBlocks: wipedWindowCandidate,
            scopeBlockIds: scopeIds,
          }),
        ).toBe(false);
      }

      // Conversely, if the draft window only repeated earlier stable blocks, retracting those
      // duplicates STILL passes because the tokens survive in whole-doc candidateBlocks!
      const duplicateDraftWindow: NoteBlock[] = [
        makeBlock({
          id: 'dup_w1',
          sortKey: 'a102',
          type: 'bullet',
          contentMd: '- Đa dạng hóa nhà cung cấp giúp giảm phụ thuộc vào một khu vực địa lý duy nhất.',
          audioStartMs: 960_000,
          audioEndMs: 975_000,
          status: 'draft',
        }),
        makeBlock({
          id: 'dup_w2',
          sortKey: 'a103',
          type: 'bullet',
          contentMd: '- Hành vi tiêu dùng và độ co giãn nhu cầu theo thu nhập hộ gia đình.',
          audioStartMs: 980_000,
          audioEndMs: 995_000,
          status: 'draft',
        }),
      ];
      const beforeDup = [...earlierBlocks, ...duplicateDraftWindow];
      const dupScopeIds = new Set(duplicateDraftWindow.map((b) => b.id));
      for (const style of ['auto', 'study'] as const) {
        const beforeAudit = auditDocumentRedundancy(beforeDup, undefined, { style });
        const afterAudit = auditDocumentRedundancy(earlierBlocks, undefined, { style });
        expect(
          passesMonotonicGate(beforeAudit, afterAudit, {
            style,
            beforeBlocks: beforeDup,
            candidateBlocks: earlierBlocks,
            scopeBlockIds: dupScopeIds,
          }),
        ).toBe(true);
      }
    });
  });
});
