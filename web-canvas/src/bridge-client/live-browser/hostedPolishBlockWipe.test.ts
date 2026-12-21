import { describe, expect, it, vi } from 'vitest';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import {
  CloudSyncClient,
  type CloudSanitizedBlockMutation,
  type CloudSanitizedBlockPayload,
} from '../pwa/cloudSyncClient';
import {
  convertCloudMutationsToBlockDeltas,
  HostedSynthesisBridge,
  type HostedPolishInput,
  type HostedPolishOutput,
} from '../pwa/hostedSynthesisBridge';
import type { AppSettings, BlockDelta, BlockType, NoteBlock, NoteSummaryStyle } from '../types';
import { auditDocumentRedundancy } from './liveDedupEngine';
import {
  buildHostedIdleWindowSnapshot,
  filterHostedCasSafeDeltas,
  filterProtectedHostedDeltas,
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

type BlockSpec = readonly [
  id: string,
  type: BlockType,
  contentMd: string,
  audioStartMs?: number,
  status?: NoteBlock['status'],
  revision?: number,
];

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

function makeSeqBlocks(
  specs: readonly BlockSpec[],
  defaults: { lectureId?: string; keyPrefix?: string; startIndex?: number; durationMs?: number } = {},
): NoteBlock[] {
  const { lectureId = 'lec_hosted_wipe', keyPrefix = 'a', startIndex = 0, durationMs = 10_000 } = defaults;
  return specs.map(([id, type, contentMd, startMs, status = 'draft', revision = 1], idx) => {
    const audioStartMs = startMs ?? (startIndex + idx) * 15_000;
    const audioEndMs = audioStartMs > 0 ? audioStartMs + durationMs : type === 'h1' ? 5_000 : 0;
    return makeBlock({
      id,
      lectureId,
      sortKey: `${keyPrefix}${String(startIndex + idx).padStart(3, '0')}`,
      type,
      contentMd,
      audioStartMs,
      audioEndMs,
      status,
      revision,
    });
  });
}

function cloudPayload(
  id: string,
  contentMd: string,
  overrides: Partial<CloudSanitizedBlockPayload> = {},
): CloudSanitizedBlockPayload {
  return {
    id,
    type: 'bullet',
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 0,
    status: 'stable',
    ...overrides,
  };
}

function jsonSynthResponse(action: string, overrides: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      action,
      lectureId: 'lec_1',
      provider: 'gemini',
      model: action === 'chunk_synthesis' ? 'gemini-flash-lite-latest' : 'gemini-2.5-flash',
      audioDeliveryMode: action === 'chunk_synthesis' ? 'wav_passthrough' : 'text_only',
      verbatimTranscript: '',
      answerMd: null,
      citations: [],
      mutations: [],
      skippedLockedBlockIds: [],
      ...overrides,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function createValidWavBytes(): Uint8Array {
  return encodePcm16Wav(new Float32Array(1600), 16_000);
}

function createHostedControllerFixture(options: {
  onChunk?: (input: { lectureId: string; startMs: number; endMs: number }) => Promise<unknown>;
  onPolish?: (input: HostedPolishInput) => Promise<HostedPolishOutput>;
  onRebuild?: (input: HostedPolishInput) => Promise<HostedPolishOutput>;
  initialNowMs?: number;
}) {
  const store = new NotebookStore({
    persistence: new InMemoryNotebookPersistence(),
    seedDemo: false,
  });
  const course = store.saveCourse({ title: 'Quản trị học', colorHex: '#2563EB' });
  let capturedAudioCb: BrowserAudioSessionCallbacks | null = null;
  let nowMs = options.initialNowMs ?? 1_700_000_000_000;

  const fakeHostedBridge = {
    synthesizeAudioChunk: vi.fn(
      options.onChunk ??
        (async (input: { lectureId: string; startMs: number; endMs: number }) => ({
          verbatimTranscript: 'Nội dung bản ghi thử nghiệm.',
          deltas: [
            {
              type: 'insert' as const,
              afterBlockId: null,
              block: makeBlock({
                id: `blk_chunk_${input.startMs}`,
                lectureId: input.lectureId,
                sortKey: '',
                contentMd: '- Nội dung chunk được dựng lại từ âm thanh.',
                audioStartMs: input.startMs,
                audioEndMs: input.endMs,
              }),
            },
          ],
          model: 'gemini-flash-lite-latest',
          skippedLockedBlockIds: [],
          fallbackModelUsed: null,
          visualCues: [],
        })),
    ),
    polishLecture: vi.fn(
      options.onPolish ??
        (async () => ({
          deltas: [],
          model: 'gemini-2.5-flash',
          skippedLockedBlockIds: [],
          fallbackModelUsed: null,
        })),
    ),
    rebuildLecture: vi.fn(
      options.onRebuild ??
        (async () => ({
          deltas: [],
          model: 'gemini-2.5-flash',
          skippedLockedBlockIds: [],
          fallbackModelUsed: null,
        })),
    ),
  };

  const noop = () => undefined;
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
      onFallbackModel: noop,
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
      resetPlayer: noop,
      onCaptureStateChanged: noop,
      onCaptureTelemetry: noop,
      onCapturePendingChange: noop,
      onNotebookReset: noop,
      onPlaybackReset: noop,
      onBlockDeltas: noop,
      onLectureListChanged: noop,
      onLiveCaption: noop,
      onRefinementStatus: noop,
    },
  });

  return {
    store,
    course,
    controller,
    fakeHostedBridge,
    getAudioCb: () => capturedAudioCb,
    advanceClock: (deltaMs: number) => {
      nowMs += deltaMs;
    },
  };
}

function withNativePrivacyStore<T>(
  fn: (snapshots: Map<string, string>) => Promise<T>,
): Promise<T> {
  const snapshots = new Map<string, string>();
  const hadWindow = 'window' in globalThis;
  const prevWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      __KEYLEAF_NOTE_PRIVACY__: {
        snapshots,
        save: async () => true,
      },
    },
  });
  return fn(snapshots).finally(() => {
    if (hadWindow) {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: prevWindow,
      });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  });
}

function expectGateAcrossStyles(
  beforeBlocks: readonly NoteBlock[],
  candidateBlocks: readonly NoteBlock[],
  styles: readonly NoteSummaryStyle[],
  expected: boolean,
  extra: { scopeBlockIds?: ReadonlySet<string>; sourceCorpus?: string } = {},
): void {
  for (const style of styles) {
    const beforeAudit = auditDocumentRedundancy(beforeBlocks, undefined, { style });
    const afterAudit = auditDocumentRedundancy(candidateBlocks, undefined, { style });
    expect(
      passesMonotonicGate(beforeAudit, afterAudit, {
        style,
        beforeBlocks,
        candidateBlocks,
        ...extra,
      }),
    ).toBe(expected);
  }
}

function buildLongConceptualLecture(): {
  earlierBlocks: NoteBlock[];
  uniqueDraftWindow: NoteBlock[];
  duplicateDraftWindow: NoteBlock[];
} {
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
  const earlierSpecs: BlockSpec[] = [
    ['h2_earlier', 'h2', 'Kiến thức nền tảng các chương trước', 0, 'stable'],
    ...earlierTopics.map(
      (text, idx): BlockSpec => [`stable_${idx + 1}`, 'bullet', `- ${text}`, (idx + 1) * 30_000, 'stable'],
    ),
    ['h2_current', 'h2', 'Quản trị rủi ro chuỗi cung ứng toàn cầu', 900_000, 'stable'],
    [
      'stable_cur_1',
      'bullet',
      '- Đa dạng hóa nhà cung cấp giúp giảm phụ thuộc vào một khu vực địa lý duy nhất.',
      910_000,
      'stable',
    ],
  ];
  const earlierBlocks = makeSeqBlocks(earlierSpecs, { durationMs: 20_000 });
  const uniqueDraftWindow = makeSeqBlocks(
    [
      ['w_d1', 'bullet', '- Dự trữ an toàn chiến lược bảo vệ dây chuyền lắp ráp khi cảng biển tắc nghẽn.', 960_000],
      ['w_d2', 'bullet', '- Cảm biến truy xuất nguồn gốc thời gian thực giúp phát hiện sớm sai lệch nhiệt độ kho lạnh.', 980_000],
      ['w_d3', 'bullet', '- Hợp đồng chia sẻ rủi ro linh hoạt ràng buộc trách nhiệm giao hàng đúng hạn với đối tác vận tải.', 1_000_000],
    ],
    { startIndex: 102, durationMs: 15_000 },
  );
  const duplicateDraftWindow = makeSeqBlocks(
    [
      ['dup_w1', 'bullet', '- Đa dạng hóa nhà cung cấp giúp giảm phụ thuộc vào một khu vực địa lý duy nhất.', 960_000],
      ['dup_w2', 'bullet', '- Hành vi tiêu dùng và độ co giãn nhu cầu theo thu nhập hộ gia đình.', 980_000],
    ],
    { startIndex: 102, durationMs: 15_000 },
  );
  return { earlierBlocks, uniqueDraftWindow, duplicateDraftWindow };
}

describe('Hosted polish block-wipe regressions (ID minting, timestamp inheritance, CAS windowing, prose gate)', () => {
  describe('1. HostedSynthesisBridge globally-unique ID minting, SEC-07b protection & anchor timestamp inheritance', () => {
    it('mints globally unique IDs on retracted/replaced collisions, remaps chains, inherits anchor timestamps, and drops blockedIds collisions', () => {
      const existing = makeSeqBlocks([
        ['b1', 'h2', 'Khái niệm khởi đầu', 120_000, 'stable'],
        ['b2', 'bullet', '- Ý cũ sẽ bị thay thế.', 135_000, 'draft'],
        ['b_locked', 'paragraph', 'Ghi chú tay của người dùng.', 150_000, 'user_locked'],
        ['b_retract_later', 'bullet', '- Ý cũ bị rút sau.', 160_000, 'draft'],
      ]);

      const idMap = new Map<string, string>();
      const mutations: CloudSanitizedBlockMutation[] = [
        { type: 'retract', blockId: 'b2', reason: 'rewrite', supersededBy: null },
        { type: 'insert', afterBlockId: 'b1', block: cloudPayload('b2', '- Ý mới viết lại sạch sẽ.') },
        // Collides with user_locked block -> MUST be dropped cleanly (SEC-07b), never hijack idMap!
        { type: 'insert', afterBlockId: 'b2', block: cloudPayload('b_locked', '- Cố ghi đè khối khóa.') },
        // Chained insert after raw 'b2' remaps to minted b2; afterBlockId 'b_locked' stays real 'b_locked'
        { type: 'insert', afterBlockId: 'b2', block: cloudPayload('p_chain', '- Ý tiếp nối ngay sau b2.') },
        { type: 'insert', afterBlockId: 'b_locked', block: cloudPayload('b_retract_later', '- Bản mới của b_retract_later.') },
        { type: 'retract', blockId: 'b_retract_later', reason: 'superseded', supersededBy: null },
        {
          type: 'replace',
          retractedBlockId: 'b1',
          reason: 'refine heading',
          replacement: cloudPayload('b1', 'Khái niệm khởi đầu (đã chuẩn hóa)', { type: 'h2' }),
        },
      ];

      const deltas = convertCloudMutationsToBlockDeltas('lec_hosted_wipe', mutations, {
        existingBlocks: existing,
        nextRevision: 5,
        nowMs: 1_700_000_123_000,
        idMap,
      });

      // Colliding insert on b_locked was dropped -> 6 deltas instead of 7
      expect(deltas).toHaveLength(6);
      expect(idMap.has('b_locked')).toBe(false);

      const insertedB2 = deltas[1]!;
      const insertedChain = deltas[2]!;
      const insertedBeforeRetract = deltas[3]!;
      const retractLater = deltas[4]!;
      const replacedB1 = deltas[5]!;

      expect(insertedB2.type).toBe('insert');
      expect(insertedChain.type).toBe('insert');
      expect(insertedBeforeRetract.type).toBe('insert');
      expect(retractLater.type).toBe('retract');
      expect(replacedB1.type).toBe('replace');

      if (
        insertedB2.type === 'insert' &&
        insertedChain.type === 'insert' &&
        insertedBeforeRetract.type === 'insert' &&
        retractLater.type === 'retract' &&
        replacedB1.type === 'replace'
      ) {
        const mintedIds = [
          insertedB2.block.id,
          insertedChain.block.id,
          insertedBeforeRetract.block.id,
          replacedB1.replacement.id,
        ];
        expect(new Set(mintedIds).size).toBe(4);
        for (const id of mintedIds) {
          expect(ENTITY_ID_REGEX.test(id)).toBe(true);
          expect(['b1', 'b2', 'b_locked', 'b_retract_later']).not.toContain(id);
        }

        expect(insertedB2.afterBlockId).toBe('b1');
        expect(insertedChain.afterBlockId).toBe(insertedB2.block.id);
        // Real b_locked anchor preserved, NOT hijacked!
        expect(insertedBeforeRetract.afterBlockId).toBe('b_locked');
        expect(retractLater.blockId).toBe('b_retract_later');

        // Timestamps inherited from anchor (120_000..130_000 for b1, 150_000..160_000 for b_locked)
        expect(insertedB2.block.audioStartMs).toBe(120_000);
        expect(insertedB2.block.audioEndMs).toBe(130_000);
        expect(insertedChain.block.audioStartMs).toBe(120_000);
        expect(insertedBeforeRetract.block.audioStartMs).toBe(150_000);
        expect(replacedB1.replacement.audioStartMs).toBe(120_000);
        expect(replacedB1.replacement.audioEndMs).toBe(130_000);
      }
    });

    it('SEC-07b: drops blockedIds collisions on insert/replace and avoids hijacking idMap/chainTail for untouched existing unlocked blocks', () => {
      const existing = makeSeqBlocks([
        ['b_keep', 'bullet', '- Khối hiện có không đụng tới.', 30_000, 'stable'],
        ['b_mut', 'bullet', '- Khối có thể thay thế.', 45_000, 'draft'],
        ['b_priv', 'paragraph', 'Ghi chú riêng tư.', 60_000, 'stable'],
      ]);
      const idMap = new Map<string, string>();
      const deltas = convertCloudMutationsToBlockDeltas(
        'lec_hosted_wipe',
        [
          // Blocked private ID on insert & replace.replacement -> MUST drop both
          { type: 'insert', afterBlockId: 'b_keep', block: cloudPayload('b_priv', '- Hijack private') },
          {
            type: 'replace',
            retractedBlockId: 'b_mut',
            reason: 'hijack',
            replacement: cloudPayload('b_priv', '- Replace into private ID'),
          },
          // Colliding insert on untouched existing unlocked 'b_keep' -> mints fresh ID WITHOUT writing idMap/chainTail
          { type: 'insert', afterBlockId: 'b_keep', block: cloudPayload('b_keep', '- Khối chèn trùng ID b_keep.') },
          // Subsequent insert referencing afterBlockId 'b_keep' MUST still anchor to real 'b_keep'
          { type: 'insert', afterBlockId: 'b_keep', block: cloudPayload('p_after_real', '- Neo đúng vào b_keep thật.') },
          // Valid replace(b_mut -> b_keep): b_mut was replaced, b_keep untouched -> mints fresh ID without hijacking b_keep
          {
            type: 'replace',
            retractedBlockId: 'b_mut',
            reason: 'refine',
            replacement: cloudPayload('b_keep', '- Bản thay thế của b_mut.'),
          },
        ],
        {
          existingBlocks: existing,
          protectedBlockIds: new Set(['b_priv']),
          nextRevision: 4,
          nowMs: 1_700_000_150_000,
          mintUniqueIds: true,
          idMap,
        },
      );

      expect(deltas).toHaveLength(3);
      expect(idMap.has('b_priv')).toBe(false);
      expect(idMap.has('b_keep')).toBe(false);
      expect(idMap.has('p_after_real')).toBe(true);

      const [insCollide, insAfterReal, repMut] = deltas;
      expect(insCollide?.type).toBe('insert');
      expect(insAfterReal?.type).toBe('insert');
      expect(repMut?.type).toBe('replace');
      if (insCollide?.type === 'insert' && insAfterReal?.type === 'insert' && repMut?.type === 'replace') {
        expect(insCollide.block.id).not.toBe('b_keep');
        expect(insAfterReal.afterBlockId).toBe('b_keep');
        expect(repMut.replacement.id).not.toBe('b_keep');
        expect(repMut.replacement.id).not.toBe(insCollide.block.id);
      }
    });

    it('infers polish insert timestamps from the first retracted block when afterBlockId is null or has 00:00 timestamp', () => {
      const existing = makeSeqBlocks([
        ['h_zero', 'h1', 'Bài giảng', 0, 'stable'],
        ['b_17m', 'bullet', '- Nội dung ở phút 17.', 1_020_000, 'draft'],
      ], { durationMs: 12_000 });
      existing[0]!.audioEndMs = 0;

      const deltas = convertCloudMutationsToBlockDeltas(
        'lec_hosted_wipe',
        [
          { type: 'insert', afterBlockId: null, block: cloudPayload('p_new_head', 'Phân tích chủ đề mới', { type: 'h2' }) },
          { type: 'insert', afterBlockId: 'h_zero', block: cloudPayload('p_new_body', '- Nội dung chi tiết ở phút 17.') },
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
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path === '/v1/synthesis/chunk_synthesis') {
          return jsonSynthResponse('chunk_synthesis', {
            verbatimTranscript: 'Look at the diagram on screen.',
            mutations: [{ type: 'insert', afterBlockId: null, block: cloudPayload('b1', '- Sơ đồ kiến trúc phân lớp.', { status: 'draft' }) }],
            visualCues: [{ intent: 'visual_deixis', targetRef: 'Architecture Diagram', temporalHint: 'now', anchorBlockAlias: 'b1', confidence: 0.92 }],
          });
        }
        if (path === '/v1/synthesis/polish') {
          return jsonSynthResponse('polish', {
            mutations: [{ type: 'insert', afterBlockId: 'b_prev', block: cloudPayload('b1', 'Tổng kết chi tiết kiến trúc.', { type: 'paragraph' }) }],
          });
        }
        if (path === '/v1/synthesis/ask') {
          return jsonSynthResponse('ask', {
            answerMd: 'Đã bổ sung ví dụ minh họa.',
            citations: [
              { label: 'New Example', blockId: 'p1', audioStartMs: 60_000 },
              { label: 'Existing', blockId: 'b_prev', audioStartMs: 50_000 },
            ],
            mutations: [{ type: 'insert', afterBlockId: 'b_prev', block: cloudPayload('p1', '- Ví dụ minh họa kiến trúc ba tầng.', { audioStartMs: 60_000, audioEndMs: 65_000 }) }],
          });
        }
        return new Response('{}', { status: 404 });
      }) as unknown as typeof fetch;

      const client = new CloudSyncClient({
        baseUrl: 'https://api.keyleaf.dev',
        getAuthToken: () => 'jwt-token',
        fetchFn: fetchMock,
      });
      const bridge = new HostedSynthesisBridge({ client, clock: () => 1_700_000_500_000 });

      const runChunk = (startMs: number, endMs: number, nextRevision: number) =>
        bridge.synthesizeAudioChunk({
          lectureId: 'lec_1',
          wavBytes: createValidWavBytes(),
          startMs,
          endMs,
          settings: { liveModel: 'gemini-flash-lite-latest' },
          existingBlocks: [],
          nextRevision,
          enableVisualCues: true,
        });
      const chunk1 = await runChunk(30_000, 42_000, 2);
      const chunk2 = await runChunk(42_000, 54_000, 3);

      const id1 = chunk1.deltas[0]?.type === 'insert' ? chunk1.deltas[0].block.id : '';
      const id2 = chunk2.deltas[0]?.type === 'insert' ? chunk2.deltas[0].block.id : '';
      expect(id1).not.toBe('b1');
      expect(id2).not.toBe('b1');
      expect(id1).not.toBe(id2);
      expect(ENTITY_ID_REGEX.test(id1)).toBe(true);
      expect(ENTITY_ID_REGEX.test(id2)).toBe(true);
      expect(chunk1.visualCues[0]?.anchorBlockAlias).toBe(id1);
      expect(chunk2.visualCues[0]?.anchorBlockAlias).toBe(id2);

      const prevBlock = makeBlock({ id: 'b_prev', sortKey: 'a0', audioStartMs: 50_000, audioEndMs: 58_000, status: 'stable' });
      const polishRes = await bridge.polishLecture({
        lectureId: 'lec_1',
        settings: { consolidatorModel: 'gemini-2.5-flash' },
        existingBlocks: [prevBlock],
        nextRevision: 4,
      });
      expect(polishRes.deltas).toHaveLength(1);
      if (polishRes.deltas[0]?.type === 'insert') {
        expect(polishRes.deltas[0].block.id).not.toBe('b1');
        expect(polishRes.deltas[0].block.id).not.toBe(id1);
        expect(polishRes.deltas[0].block.audioStartMs).toBe(50_000);
        expect(polishRes.deltas[0].block.audioEndMs).toBe(58_000);
      }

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

    it('mints collision-free 8-hex FNV-1a IDs without Math.random when crypto.getRandomValues is unavailable', () => {
      vi.stubGlobal('crypto', undefined);
      try {
        const deltas = convertCloudMutationsToBlockDeltas(
          'lec_no_crypto',
          [
            { type: 'insert', afterBlockId: null, block: cloudPayload('n1', '- Mục một.') },
            { type: 'insert', afterBlockId: 'n1', block: cloudPayload('n2', '- Mục hai.') },
            { type: 'insert', afterBlockId: 'n2', block: cloudPayload('n3', '- Mục ba.') },
          ],
          { existingBlocks: [], nextRevision: 2, nowMs: 1_700_000_999_000, mintUniqueIds: true },
        );
        expect(deltas).toHaveLength(3);
        const ids = deltas.map((d) => (d.type === 'insert' ? d.block.id : ''));
        expect(new Set(ids).size).toBe(3);
        for (const id of ids) {
          expect(id).toMatch(/^blk_1700000999000_\d+_[0-9a-f]{8}$/);
          expect(ENTITY_ID_REGEX.test(id)).toBe(true);
        }
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('2. Hosted mid-recording tryIdleConsolidation scoping, CAS guard, DIFF MEDIUM-2, SEC-03 & simulator parity', () => {
    it('bounds hosted idle consolidation windows, marks outside/trailing blocks user_locked, and rejects stale/out-of-scope/unanchored CAS deltas', () => {
      const blocks = makeSeqBlocks([
        ['ch0_h2', 'h2', 'Chương mở đầu ở phút 0', 5_000, 'stable', 1],
        ['ch0_b1', 'bullet', '- Nội dung ổn định ở phút 0.', 10_000, 'stable', 1],
        ['d1', 'bullet', '- Ý nháp thứ nhất ở phút 16.', 960_000, 'draft', 2],
        ['d2', 'bullet', '- Ý nháp thứ hai ở phút 16.', 975_000, 'draft', 2],
        ['d3', 'bullet', '- Ý nháp thứ ba ở phút 16.', 990_000, 'draft', 2],
        ['live_tail_1', 'bullet', '- Khối trực tiếp đang ghi 1.', 1_020_000, 'draft', 3],
        ['live_tail_2', 'bullet', '- Khối trực tiếp đang ghi 2.', 1_020_000, 'draft', 3],
      ]);

      const windows = selectHostedIdleConsolidationWindows(blocks, {
        onlyDrafts: true,
        minCandidates: 3,
        excludeTrailingCount: 1,
      });
      expect(windows).toHaveLength(1);
      expect(windows[0]!.map((b) => b.id)).toEqual(['d1', 'd2', 'd3']);

      const snapshot = buildHostedIdleWindowSnapshot(blocks, windows[0]!, {
        onlyDrafts: true,
        excludeTrailingCount: 1,
      })!;
      expect(Array.from(snapshot.mutableRevisions.keys())).toEqual(['d1', 'd2', 'd3']);
      expect(snapshot.allowTailNullAnchor).toBe(false);

      const scopedById = new Map(snapshot.scopedExistingBlocks.map((b) => [b.id, b]));
      for (const roId of ['ch0_h2', 'ch0_b1', 'live_tail_1', 'live_tail_2']) {
        expect(scopedById.get(roId)?.status).toBe('user_locked');
      }
      for (const mutId of ['d1', 'd2', 'd3']) {
        expect(scopedById.get(mutId)?.status).toBe('draft');
      }

      const postFlightBlocks = blocks.map((b) =>
        b.id === 'd2' ? { ...b, revision: 9, contentMd: '- Ý nháp 2 đã cập nhật.' } : b,
      );

      const mixedDeltas: BlockDelta[] = [
        { type: 'update', block: { ...blocks[0]!, contentMd: 'Viết lại phút 0!' } },
        { type: 'retract', blockId: 'live_tail_1' },
        { type: 'update', block: { ...blocks[3]!, contentMd: 'Ghi đè d2 bản cũ!' } },
        { type: 'insert', afterBlockId: null, block: makeBlock({ id: 'blk_unanchored', sortKey: '', contentMd: '- Chèn cuối không neo.' }) },
        { type: 'update', block: { ...blocks[2]!, contentMd: '- Ý nháp thứ nhất ở phút 16 (đã gọt gọn).', status: 'stable' } },
      ];
      const safe = filterHostedCasSafeDeltas(mixedDeltas, snapshot, postFlightBlocks);
      expect(safe).toHaveLength(1);
      expect(safe[0]!.type === 'update' && safe[0]!.block.id).toBe('d1');

      const coupledFailInsert: BlockDelta[] = [
        { type: 'retract', blockId: 'd3' },
        { type: 'insert', afterBlockId: 'd2', block: makeBlock({ id: 'blk_merged_d3', sortKey: '', contentMd: '- Nội dung gộp thay d3.' }) },
      ];
      expect(filterHostedCasSafeDeltas(coupledFailInsert, snapshot, postFlightBlocks)).toEqual([]);
    });

    it('enforces hosted mid-recording tryIdleConsolidation scope + CAS guard end-to-end against concurrent chunk_synthesis in LiveSessionController', async () => {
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

      const fx = createHostedControllerFixture({
        onChunk: async ({ lectureId, startMs, endMs }) => {
          chunkCallCount += 1;
          return {
            verbatimTranscript: `Đoạn giảng trực tiếp số ${chunkCallCount}.`,
            deltas: [
              {
                type: 'insert' as const,
                afterBlockId: null,
                block: makeBlock({
                  id: `blk_live_${chunkCallCount}`,
                  lectureId,
                  sortKey: '',
                  contentMd: `- Nội dung chunk trực tiếp số ${chunkCallCount} về chiến lược tổ chức.`,
                  audioStartMs: startMs,
                  audioEndMs: endMs,
                  revision: fx.store.getRevision() + 1,
                }),
              },
            ],
            model: 'gemini-flash-lite-latest',
            skippedLockedBlockIds: [],
            fallbackModelUsed: null,
            visualCues: [],
          };
        },
        onPolish: async (input) => {
          seenPolishInputs.push(input);
          polishStartedResolve();
          await polishGate;
          const d3 = input.existingBlocks.find((b) => b.id === 'd3')!;
          return {
            deltas: [
              { type: 'update', block: { ...input.existingBlocks.find((b) => b.id === 'ch0_h2')!, contentMd: 'PHÚT 0 BỊ GHI ĐÈ!' } },
              { type: 'retract', blockId: 'blk_live_1' },
              { type: 'retract', blockId: 'd1' },
              { type: 'insert', afterBlockId: 'd2', block: makeBlock({ id: 'blk_polish_stale_anchor', lectureId: input.lectureId, sortKey: '', contentMd: '- Bản gộp neo trên d2 đã cũ.' }) },
              { type: 'update', block: { ...d3, contentMd: '- **Phối hợp liên phòng ban:** Giảm độ trễ và tăng trách nhiệm giải trình.', status: 'stable' } },
            ],
            model: 'gemini-2.5-flash',
            skippedLockedBlockIds: [],
            fallbackModelUsed: null,
          };
        },
      });

      const started = await fx.controller.startCapture(fx.course.id, 'Quản trị chiến lược');
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const lectureId = started.lectureId;

      fx.store.setBlocks(
        lectureId,
        makeSeqBlocks(
          [
            ['ch0_h2', 'h2', 'Tổng quan quản trị chiến lược', 5_000, 'stable', 1],
            ['ch0_b1', 'bullet', '- Quản trị chiến lược xác định mục tiêu dài hạn và phân bổ nguồn lực hợp lý.', 12_000, 'stable', 1],
            ['d1', 'bullet', '- Cơ cấu chức năng phân chia công việc theo chuyên môn sâu.', 960_000, 'draft', 2],
            ['d2', 'bullet', '- Cơ cấu ma trận kết hợp quản lý chức năng và quản lý dự án.', 975_000, 'draft', 2],
            ['d3', 'bullet', '- Phối hợp liên phòng ban giúp giảm độ trễ và tăng trách nhiệm giải trình.', 990_000, 'draft', 2],
            ['d4', 'bullet', '- Văn hóa doanh nghiệp định hình hành vi và cách ra quyết định hằng ngày.', 1_005_000, 'draft', 2],
            ['d5', 'bullet', '- Hệ thống phản hồi nội bộ giúp phát hiện điểm nghẽn vận hành kịp thời.', 1_011_000, 'draft', 2],
            ['d6', 'bullet', '- Phân quyền rõ ràng cho cấp quản lý trung gian giúp tổ chức phản ứng linh hoạt.', 1_016_000, 'draft', 2],
          ],
          { lectureId },
        ),
      );

      fx.advanceClock(60_000);
      fx.getAudioCb()!.onSpeechChunk({ wavBytes: createValidWavBytes(), startMs: 1_020_000, endMs: 1_032_000 });

      await polishStarted;
      expect(seenPolishInputs).toHaveLength(1);
      const sentById = new Map(seenPolishInputs[0]!.existingBlocks.map((b) => [b.id, b]));
      expect(sentById.get('ch0_h2')?.status).toBe('user_locked');
      expect(sentById.get('ch0_b1')?.status).toBe('user_locked');
      expect(sentById.get('blk_live_1')?.status).toBe('user_locked');
      expect(sentById.get('d1')?.status).toBe('draft');
      expect(sentById.get('d3')?.status).toBe('draft');

      fx.store.applyBlockDeltas(lectureId, [
        {
          type: 'update',
          block: {
            ...fx.store.getBlocks(lectureId).find((b) => b.id === 'd2')!,
            contentMd: '- Cơ cấu ma trận kết hợp hai tuyến báo cáo song song (cập nhật trực tiếp).',
            revision: 99,
          },
        },
      ]);
      fx.getAudioCb()!.onSpeechChunk({ wavBytes: createValidWavBytes(), startMs: 1_032_000, endMs: 1_044_000 });
      await vi.waitFor(() => {
        expect(fx.store.getBlocks(lectureId).some((b) => b.id === 'blk_live_2')).toBe(true);
      });

      releasePolish();
      await vi.waitFor(() => {
        expect(fx.store.getBlocks(lectureId).find((b) => b.id === 'd3')?.status).toBe('stable');
      });

      const finalBlocks = fx.store.getBlocks(lectureId);
      expect(finalBlocks.find((b) => b.id === 'ch0_h2')?.contentMd).toBe('Tổng quan quản trị chiến lược');
      expect(finalBlocks.findIndex((b) => b.id === 'blk_live_2')).toBeGreaterThan(
        finalBlocks.findIndex((b) => b.id === 'blk_live_1'),
      );
      expect(finalBlocks.some((b) => b.id === 'd1')).toBe(true);
      expect(finalBlocks.some((b) => b.id === 'blk_polish_stale_anchor')).toBe(false);
      expect(finalBlocks.find((b) => b.id === 'd2')?.revision).toBe(99);
      expect(finalBlocks.find((b) => b.id === 'd3')?.contentMd).toContain('**Phối hợp liên phòng ban:**');
      fx.controller.dispose();
    });

    it('DIFF MEDIUM-2: prevents rewrite duplication when failedMutationCount>0 & failedRetractCount===0, drops orphan headings, and preserves standalone headings + same-ID replace chains', () => {
      const blocks = makeSeqBlocks([
        ['ch0_b1', 'bullet', '- Chương trước.', 10_000, 'stable', 1],
        ['d1', 'bullet', '- Nháp 1.', 60_000, 'draft', 1],
        ['d2', 'bullet', '- Nháp 2.', 75_000, 'draft', 1],
        ['live_tail', 'bullet', '- Khối đuôi.', 90_000, 'draft', 1],
      ]);
      const snapshot = buildHostedIdleWindowSnapshot(blocks, [blocks[1]!, blocks[2]!], {
        onlyDrafts: true,
        excludeTrailingCount: 1,
      })!;

      // 1. failedRetractCount > 0: chained headings off dropped body are dropped; direct standalone heading kept
      const chainedDeltas: BlockDelta[] = [
        { type: 'retract', blockId: 'live_tail' },
        { type: 'insert', afterBlockId: 'd1', block: makeBlock({ id: 'body_ins', sortKey: '', contentMd: '- Body' }) },
        { type: 'insert', afterBlockId: 'body_ins', block: makeBlock({ id: 'head_chained', sortKey: '', type: 'h2', contentMd: 'Chained Heading' }) },
        { type: 'insert', afterBlockId: 'head_chained', block: makeBlock({ id: 'subhead_chained', sortKey: '', type: 'h3', contentMd: 'Chained Subheading' }) },
        { type: 'insert', afterBlockId: 'd1', block: makeBlock({ id: 'head_direct', sortKey: '', type: 'h2', contentMd: 'Direct Heading' }) },
      ];
      const filteredChain = filterHostedCasSafeDeltas(chainedDeltas, snapshot, blocks);
      expect(filteredChain).toHaveLength(1);
      expect(filteredChain[0]!.type === 'insert' && filteredChain[0]!.block.id).toBe('head_direct');

      // 2. DIFF MEDIUM-2a: failedMutationCount > 0 AND failedRetractCount === 0 (unanchored null insert fails
      //    while retract(d1), retract(d2), insert(merged) enter safe) -> MUST drop insert(merged) AND strip retracts!
      const nullAnchorFailWithRetracts: BlockDelta[] = [
        { type: 'retract', blockId: 'd1' },
        { type: 'retract', blockId: 'd2' },
        { type: 'insert', afterBlockId: 'ch0_b1', block: makeBlock({ id: 'merged_body', sortKey: '', contentMd: '- Nội dung gộp d1 + d2.' }) },
        { type: 'insert', afterBlockId: null, block: makeBlock({ id: 'unanchored_h2', sortKey: '', type: 'h2', contentMd: 'Tiêu đề không neo' }) },
      ];
      expect(filterHostedCasSafeDeltas(nullAnchorFailWithRetracts, snapshot, blocks)).toEqual([]);

      // 3. DIFF MEDIUM-2b: orphan heading (including nested h2 -> h3) whose child body inserts were dropped is ALSO dropped!
      const orphanHeadingBatch: BlockDelta[] = [
        { type: 'retract', blockId: 'live_tail' },
        { type: 'insert', afterBlockId: 'ch0_b1', block: makeBlock({ id: 'orphan_h2', sortKey: '', type: 'h2', contentMd: 'Phần rỗng' }) },
        { type: 'insert', afterBlockId: 'orphan_h2', block: makeBlock({ id: 'orphan_h3', sortKey: '', type: 'h3', contentMd: 'Mục con rỗng' }) },
        { type: 'insert', afterBlockId: 'orphan_h3', block: makeBlock({ id: 'dropped_child', sortKey: '', contentMd: '- Thân bị loại bỏ.' }) },
      ];
      expect(filterHostedCasSafeDeltas(orphanHeadingBatch, snapshot, blocks)).toEqual([]);

      // 4. replace(d1 -> d1) followed by insert(afterBlockId: d1) succeeds cleanly
      const sameIdReplaceChain: BlockDelta[] = [
        { type: 'replace', retractedBlockId: 'd1', replacement: makeBlock({ id: 'd1', sortKey: 'a001', contentMd: '- Refined d1', status: 'stable' }) },
        { type: 'insert', afterBlockId: 'd1', block: makeBlock({ id: 'after_same_id_rep', sortKey: '', contentMd: '- Follow-up after d1' }) },
      ];
      expect(filterHostedCasSafeDeltas(sameIdReplaceChain, snapshot, blocks)).toHaveLength(2);
    });

    it('SEC-03: protects mid-flight Private Notes across filterProtectedHostedDeltas, manual polishLecture, and hosted rebuildLecture', async () => {
      const baseBlocks = makeSeqBlocks([
        ['h2_1', 'h2', 'Quản trị vận hành', 0, 'stable'],
        ['b_pub', 'bullet', '- Chuẩn hóa quy trình kiểm soát chất lượng sản xuất theo chu kỳ.', 15_000, 'draft'],
        ['b_priv', 'bullet', '- Ghi chú cá nhân sẽ bật riêng tư giữa chừng.', 30_000, 'draft'],
      ]);

      // 1. Direct filterProtectedHostedDeltas check (drops update/retract/replace/colliding-insert & paired rewrite inserts)
      const rawDeltas: BlockDelta[] = [
        { type: 'update', block: { ...baseBlocks[2]!, contentMd: 'Bị ghi đè!' } },
        { type: 'retract', blockId: 'b_priv' },
        { type: 'insert', afterBlockId: 'b_pub', block: makeBlock({ id: 'rewrite_of_priv', sortKey: '', contentMd: '- Bản viết lại của ghi chú riêng tư.' }) },
        { type: 'replace', retractedBlockId: 'b_priv', replacement: makeBlock({ id: 'rep_priv', sortKey: '', contentMd: '- Thay thế.' }) },
        { type: 'insert', afterBlockId: 'h2_1', block: makeBlock({ id: 'b_priv', sortKey: '', contentMd: '- Trùng ID riêng tư.' }) },
        { type: 'update', block: { ...baseBlocks[1]!, contentMd: '- **Chuẩn hóa quy trình:** Kiểm soát chất lượng sản xuất theo chu kỳ.', status: 'stable' } },
      ];
      const filtered = filterProtectedHostedDeltas(rawDeltas, baseBlocks, new Set(['b_priv']));
      expect(filtered).toHaveLength(1);
      expect(filtered[0]!.type === 'update' && filtered[0]!.block.id).toBe('b_pub');

      // 2. End-to-end manual polishLecture AND hosted rebuildLecture with mid-flight Private Note toggle!
      await withNativePrivacyStore(async (privacySnapshots) => {
        const makePolishResult = (deltas: BlockDelta[]): HostedPolishOutput => ({
          deltas,
          model: 'gemini-2.5-flash',
          skippedLockedBlockIds: [],
          fallbackModelUsed: null,
        });
        const fx = createHostedControllerFixture({
          onPolish: async (input) => {
            privacySnapshots.set(input.lectureId, JSON.stringify(['b_priv']));
            const pub = input.existingBlocks.find((b) => b.id === 'b_pub')!;
            return makePolishResult([
              { type: 'retract', blockId: 'b_priv' },
              { type: 'update', block: { ...pub, contentMd: '- **Chuẩn hóa quy trình:** Kiểm soát chất lượng sản xuất theo chu kỳ.', status: 'stable' } },
            ]);
          },
          onRebuild: async (input) => {
            privacySnapshots.set(input.lectureId, JSON.stringify(['b_priv_rb']));
            const priv = input.existingBlocks.find((b) => b.id === 'b_priv_rb')!;
            const pub = input.existingBlocks.find((b) => b.id === 'b_pub_rb')!;
            return makePolishResult([
              { type: 'update', block: { ...priv, contentMd: 'Bị sửa khi rebuild!' } },
              { type: 'update', block: { ...pub, contentMd: '- **Khối công khai:** Đã chuẩn hóa sau khi dựng lại từ âm thanh.', status: 'stable' } },
            ]);
          },
          onChunk: async ({ lectureId, startMs, endMs }) => ({
            verbatimTranscript: 'Chuẩn hóa quy trình kiểm soát chất lượng sản xuất và ghi chú riêng tư.',
            deltas: [
              {
                type: 'insert' as const,
                afterBlockId: null,
                block: makeBlock({ id: 'b_pub_rb', lectureId, sortKey: '', contentMd: '- Khối công khai dựng lại từ âm thanh.', audioStartMs: startMs, audioEndMs: endMs }),
              },
              {
                type: 'insert' as const,
                afterBlockId: 'b_pub_rb',
                block: makeBlock({ id: 'b_priv_rb', lectureId, sortKey: '', contentMd: '- Ghi chú nhạy cảm đánh dấu riêng tư giữa chừng.', audioStartMs: startMs, audioEndMs: endMs }),
              },
            ],
            model: 'gemini-flash-lite-latest',
            skippedLockedBlockIds: [],
            fallbackModelUsed: null,
            visualCues: [],
          }),
        });

        // A. Manual polishLecture
        const lecPolish = fx.store.createLecture(fx.course.id, 'Polish Mid-Flight Privacy');
        fx.store.setBlocks(lecPolish.id, baseBlocks.map((b) => ({ ...b, lectureId: lecPolish.id })));
        const polishRes = await fx.controller.polishLecture(lecPolish.id);
        expect(polishRes.status).toBe('done');
        const afterPolish = fx.store.getBlocks(lecPolish.id);
        expect(afterPolish.find((b) => b.id === 'b_priv')?.contentMd).toBe(
          '- Ghi chú cá nhân sẽ bật riêng tư giữa chừng.',
        );
        expect(afterPolish.find((b) => b.id === 'b_pub')?.status).toBe('stable');

        // B. Hosted rebuildLecture review pass
        const lecRebuild = fx.store.createLecture(fx.course.id, 'Rebuild Mid-Flight Privacy');
        const rebuildRunner = fx.controller as unknown as {
          runHostedRebuildFromChunks: (
            lectureId: string,
            glossaryHint: string,
            chunks: ReadonlyArray<{ wavBytes: Uint8Array; startMs: number; endMs: number }>,
            isCancelled: () => boolean,
          ) => Promise<{ committedOps: number; reviewFailed: boolean }>;
        };
        const rebuildOut = await rebuildRunner.runHostedRebuildFromChunks(
          lecRebuild.id,
          '',
          [{ wavBytes: createValidWavBytes(), startMs: 0, endMs: 12_000 }],
          () => false,
        );
        expect(rebuildOut.reviewFailed).toBe(false);
        const afterRebuild = fx.store.getBlocks(lecRebuild.id);
        expect(afterRebuild.find((b) => b.id === 'b_priv_rb')?.contentMd).toBe(
          '- Ghi chú nhạy cảm đánh dấu riêng tư giữa chừng.',
        );
        expect(afterRebuild.find((b) => b.id === 'b_pub_rb')?.status).toBe('stable');
        fx.controller.dispose();
      });
    });

    it('keeps simulateHostedBlockDeltas in parity with NotebookStore.applyBlockDeltas for colliding inserts, colliding replaces, and sortKey placement', () => {
      const store = new NotebookStore({
        persistence: new InMemoryNotebookPersistence(),
        seedDemo: false,
      });
      const course = store.saveCourse({ title: 'Parity', colorHex: '#2563EB' });
      const lec = store.createLecture(course.id, 'L1');
      const initial = makeSeqBlocks(
        [
          ['b1', 'bullet', 'First'],
          ['b3', 'bullet', 'Third'],
        ],
        { lectureId: lec.id },
      );
      initial[0]!.sortKey = 'a1';
      initial[1]!.sortKey = 'a3';
      store.setBlocks(lec.id, initial);

      const deltas: BlockDelta[] = [
        { type: 'insert', afterBlockId: null, block: makeBlock({ id: 'b1', lectureId: lec.id, sortKey: 'a9', contentMd: 'Duplicate!' }) },
        { type: 'replace', retractedBlockId: 'b1', replacement: makeBlock({ id: 'b3', lectureId: lec.id, sortKey: 'a1', contentMd: 'Collide replace!' }) },
        { type: 'insert', afterBlockId: null, block: makeBlock({ id: 'b2', lectureId: lec.id, sortKey: 'a2', contentMd: 'Middle' }) },
      ];

      const simulated = simulateHostedBlockDeltas(initial, deltas, new Set());
      store.applyBlockDeltas(lec.id, deltas);
      const actual = store.getBlocks(lec.id);

      expect(simulated.map((b) => `${b.id}:${b.contentMd}`)).toEqual(actual.map((b) => `${b.id}:${b.contentMd}`));
      expect(simulated.map((b) => b.id)).toEqual(['b1', 'b2', 'b3']);
    });
  });

  describe('3. passesMonotonicGate prose-wipe & SEC-02 compressive window-wipe protection', () => {
    const conceptualVietnameseLecture = makeSeqBlocks([
      ['h1_title', 'h1', 'Tư tưởng Hồ Chí Minh về độc lập dân tộc và chủ nghĩa xã hội', 0, 'stable'],
      ['h2_sec1', 'h2', 'Bản chất của quyền độc lập dân tộc', 10_000, 'stable'],
      ['b1_1', 'bullet', '- Độc lập tự do là quyền thiêng liêng bất khả xâm phạm của tất cả các dân tộc.', 20_000, 'draft'],
      ['b1_2', 'bullet', '- Độc lập dân tộc phải gắn liền với tự do hạnh phúc ấm no của nhân dân.', 40_000, 'draft'],
      ['h2_sec2', 'h2', 'Yêu cầu đối với nền độc lập thật sự', 60_000, 'stable'],
      ['b2_1', 'bullet', '- Nền độc lập phải thật sự hoàn toàn và triệt để trên mọi lĩnh vực chính trị kinh tế.', 70_000, 'draft'],
      ['b2_2', 'bullet', '- Độc lập dân tộc luôn gắn liền với thống nhất và toàn vẹn lãnh thổ quốc gia.', 90_000, 'draft'],
    ]);

    it('rejects total body wipe leaving only headings on conceptual Vietnamese prose (0 numbers/math/code) in both auto and study', () => {
      const headingsOnly = conceptualVietnameseLecture.filter((b) => b.type === 'h1' || b.type === 'h2');
      expect(auditDocumentRedundancy(conceptualVietnameseLecture, undefined, { style: 'auto' }).criticalFactCount).toBe(0);
      expectGateAcrossStyles(conceptualVietnameseLecture, headingsOnly, ['auto', 'study'], false);
    });

    it('rejects hollowing out a populated section into an empty heading or dropping >50% of unique salient prose tokens', () => {
      const sec2Hollowed = conceptualVietnameseLecture.filter((b) => b.id !== 'b2_1' && b.id !== 'b2_2');
      const truncatedProse = conceptualVietnameseLecture.filter(
        (b) => b.id === 'h1_title' || b.id === 'h2_sec1' || b.id === 'b1_1',
      );
      expectGateAcrossStyles(conceptualVietnameseLecture, sec2Hollowed, ['auto', 'study'], false);
      expectGateAcrossStyles(conceptualVietnameseLecture, truncatedProse, ['auto', 'study'], false);
    });

    it('still allows legitimate deduplication of overlapping bullets and banter retraction in auto and study', () => {
      const duplicateLecture = makeSeqBlocks([
        ['h2_1', 'h2', 'Khái niệm cung cầu thị trường', 0, 'draft'],
        ['dup1', 'bullet', '- Quy luật cung cầu phản ánh mối quan hệ giữa người mua và người bán trên thị trường.', 10_000],
        ['dup2', 'bullet', '- Cung cầu thể hiện quan hệ giữa người mua và người bán giúp xác định giá cân bằng.', 25_000],
        ['dup3', 'bullet', '- Khi cầu tăng vượt cung thì giá hàng hóa trên thị trường có xu hướng tăng lên.', 40_000],
        ['banter', 'bullet', '- Các em nghe rõ micro chưa điểm danh nhé.', 55_000],
      ]);
      const deduped: NoteBlock[] = [
        duplicateLecture[0]!,
        makeBlock({
          id: 'dup1',
          sortKey: duplicateLecture[1]!.sortKey,
          contentMd:
            '- **Quy luật cung cầu:** Phản ánh mối quan hệ giữa người mua và người bán trên thị trường, giúp xác định giá cân bằng; khi cầu tăng vượt cung thì giá hàng hóa có xu hướng tăng lên.',
          audioStartMs: 10_000,
          audioEndMs: 50_000,
          status: 'stable',
        }),
      ];
      expectGateAcrossStyles(duplicateLecture, deduped, ['auto', 'study'], true);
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
              ops: ['b1_1', 'b1_2', 'b2_1', 'b2_2'].map((target_id) => ({
                op: 'retract_block',
                target_id,
                reason: 'hallucinated wipe',
              })),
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

    it('rejects wiping a trailing draft window via scopeBlockIds across auto/study (including small <12-token windows) while allowing legitimate dedup', () => {
      const { earlierBlocks, uniqueDraftWindow, duplicateDraftWindow } = buildLongConceptualLecture();
      const beforeUnique = [...earlierBlocks, ...uniqueDraftWindow];
      const scopeIds = new Set(uniqueDraftWindow.map((b) => b.id));
      expectGateAcrossStyles(beforeUnique, earlierBlocks, ['auto', 'study'], false, { scopeBlockIds: scopeIds });

      const beforeDup = [...earlierBlocks, ...duplicateDraftWindow];
      const dupScopeIds = new Set(duplicateDraftWindow.map((b) => b.id));
      expectGateAcrossStyles(beforeDup, earlierBlocks, ['auto', 'study'], true, { scopeBlockIds: dupScopeIds });

      // Small conceptual window (<12 unique salient tokens, >=2 tokens) cannot be wiped completely either
      const smallWindow = makeSeqBlocks(
        [
          ['sm_1', 'bullet', '- Kiểm toán nội bộ định kỳ.', 1_020_000],
          ['sm_2', 'bullet', '- Báo cáo tuân thủ quý.', 1_035_000],
        ],
        { startIndex: 110 },
      );
      const beforeSmall = [...earlierBlocks, ...smallWindow];
      const smallScope = new Set(smallWindow.map((b) => b.id));
      expectGateAcrossStyles(beforeSmall, earlierBlocks, ['auto', 'study'], false, { scopeBlockIds: smallScope });
    });

    it('SEC-02: blocks trailing window wipes and ungrounded replacements in meeting/concise/custom while allowing valid compression and cross-window dedup', () => {
      const compressiveStyles: NoteSummaryStyle[] = ['meeting', 'concise', 'custom'];
      const { earlierBlocks, uniqueDraftWindow, duplicateDraftWindow } = buildLongConceptualLecture();

      // 1. 100% pure-retract wipe of unique trailing window -> MUST reject in meeting, concise, AND custom
      const beforeUnique = [...earlierBlocks, ...uniqueDraftWindow];
      const uniqueScope = new Set(uniqueDraftWindow.map((b) => b.id));
      expectGateAcrossStyles(beforeUnique, earlierBlocks, compressiveStyles, false, {
        scopeBlockIds: uniqueScope,
      });

      // 2. Tiny (<4-token) unique window pure-retract wipe -> MUST reject unless verbatim duplicate exists earlier
      const tinyWindow = makeSeqBlocks(
        [
          ['t1', 'bullet', '- Đồng ý.', 1_050_000],
          ['t2', 'bullet', '- Hoàn tất.', 1_065_000],
        ],
        { startIndex: 120 },
      );
      expectGateAcrossStyles([...earlierBlocks, ...tinyWindow], earlierBlocks, compressiveStyles, false, {
        scopeBlockIds: new Set(['t1', 't2']),
      });
      const earlierWithTiny = [
        ...earlierBlocks,
        makeBlock({ id: 'prev_t1', sortKey: 'a118', contentMd: '- Đồng ý.', status: 'stable' }),
        makeBlock({ id: 'prev_t2', sortKey: 'a119', contentMd: '- Hoàn tất.', status: 'stable' }),
      ];
      expectGateAcrossStyles([...earlierWithTiny, ...tinyWindow], earlierWithTiny, compressiveStyles, true, {
        scopeBlockIds: new Set(['t1', 't2']),
      });

      // 3. Replacing trailing window with ungrounded filler OR unrelated chapter copy -> MUST reject
      const fillerCandidate = [
        ...earlierBlocks,
        makeBlock({ id: 'blk_filler', sortKey: 'a102', contentMd: '- Thời tiết mùa hè nắng đẹp nên đi dã ngoại công viên cuối tuần.' }),
      ];
      expectGateAcrossStyles(beforeUnique, fillerCandidate, compressiveStyles, false, {
        scopeBlockIds: uniqueScope,
      });
      const unrelatedDriftCandidate = [
        ...earlierBlocks,
        makeBlock({ id: 'blk_drift', sortKey: 'a102', contentMd: '- Ngân hàng trung ương điều chỉnh lãi suất tái cấp vốn và tỷ giá hối đoái.' }),
      ];
      expectGateAcrossStyles(beforeUnique, unrelatedDriftCandidate, compressiveStyles, false, {
        scopeBlockIds: uniqueScope,
      });

      // 4. Legitimate cross-window deduplication (trailing window repeats earlier blocks) -> MUST pass!
      const beforeDup = [...earlierBlocks, ...duplicateDraftWindow];
      expectGateAcrossStyles(beforeDup, earlierBlocks, compressiveStyles, true, {
        scopeBlockIds: new Set(duplicateDraftWindow.map((b) => b.id)),
      });

      // 5. Aggressive valid compression (12 verbose bullets -> 2 tight grounded summary bullets) -> MUST pass!
      const verboseWindow = makeSeqBlocks(
        Array.from({ length: 12 }, (_, idx): BlockSpec => [
          `v_${idx + 1}`,
          'bullet',
          `- Ghi nhận chi tiết bước ${idx + 1} trong kế hoạch kiểm thử tải hệ thống thanh toán Kubernetes trước ngày phát hành quý ${idx + 1} với đội hạ tầng.`,
          1_100_000 + idx * 10_000,
        ]),
        { startIndex: 130 },
      );
      const verboseBefore = [...earlierBlocks, ...verboseWindow];
      const compressedAfter = [
        ...earlierBlocks,
        makeBlock({ id: 'cmp_1', sortKey: 'a130', contentMd: '- **Kế hoạch phát hành:** Hoàn tất kiểm thử tải hệ thống thanh toán Kubernetes cùng đội hạ tầng.', status: 'stable' }),
        makeBlock({ id: 'cmp_2', sortKey: 'a131', contentMd: '- **Tiến độ:** Triển khai đầy đủ 12 bước kiểm thử trước kỳ phát hành.', status: 'stable' }),
      ];
      expectGateAcrossStyles(verboseBefore, compressedAfter, compressiveStyles, true, {
        scopeBlockIds: new Set(verboseWindow.map((b) => b.id)),
      });
    });
  });
});
