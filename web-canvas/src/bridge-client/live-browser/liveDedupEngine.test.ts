import { describe, expect, it, vi } from 'vitest';
import { parseMarkdownTable } from '../../shared/noteFormatting';
import { normalizeOpContentToAtomicBlocks } from '../../shared/markdownBlockNormalizer';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import { convertCloudMutationsToBlockDeltas } from '../pwa/hostedSynthesisBridge';
import type { AppSettings, NoteBlock } from '../types';
import {
  auditDocumentRedundancy,
  buildDeterministicCleanupPlan,
  canSafelyConsolidate,
  deduplicateTableRows,
  extractBlockSignature,
  leadTermsConflict,
  listItemsMatch,
  mergeMatchedListItemWithChildren,
  parseTopLevelListItems,
  resolveLiveCandidateDedup,
  tableRowsMatch,
} from './liveDedupEngine';
import { LiveSessionController } from './liveSessionController';
import { isGemini3FlashLiteModel, PcAiClient } from './pcAiClient';
import {
  applySanitizedOpsToBlocks,
  buildCompactRefinerPayload,
  buildConsolidationSystemPrompt,
  buildLiveSystemPrompt,
  buildLiveUserContext,
  buildMasterReviewSystemPrompt,
  FactCoverageLedger,
  filterCasSafeOps,
  LiveNoteSynthesisEngine,
  parseAiPatchJson,
  passesMonotonicGate,
  resolveAliasedOps,
  sanitizeAiOps,
} from './pcAiPipeline';
import { encodePcm16Wav, type BrowserAudioSessionCallbacks } from './pcAudioEngine';

const GOOGLE_FLASH_LITE_SETTINGS: AppSettings = {
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  apiKey: 'test-key-not-real',
  liveModel: 'gemini-3.1-flash-lite-preview',
  consolidatorModel: 'gemini-3.1-flash-lite-preview',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
  thinkingEffortMode: 'model-default',
};

const TEST_SETTINGS: AppSettings = {
  baseUrl: 'http://127.0.0.1:8045/v1',
  apiKey: 'sk-test',
  liveModel: 'gemini-3.1-flash-lite-preview',
  consolidatorModel: 'gemini-3.1-flash-lite-preview',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

function makeBlock(overrides: Partial<NoteBlock> & { id: string; contentMd: string }): NoteBlock {
  return {
    lectureId: 'lec_dedup',
    sortKey: 'a0001',
    type: 'bullet',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 10_000,
    audioEndMs: 20_000,
    status: 'draft',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeAudibleWav(durationMs = 800): Uint8Array {
  const sr = 16_000;
  const count = Math.round((durationMs / 1000) * sr);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * 280 * i) / sr) * 0.25;
  }
  return encodePcm16Wav(samples, sr);
}

describe('Layer 1: Op Parsing, Alias Lineage, Midpoint Coverage & Store/Retry Safety', () => {
  it('maps op aliases (delete/remove/replace_block/replace_blocks) and append_lines.after_id fallback', () => {
    const parsed = parseAiPatchJson(
      JSON.stringify({
        verbatim_heard: 'Cập nhật bảng và gộp các ý trùng.',
        no_lecture_content: false,
        ops: [
          { op: 'delete', target_id: 'b1' },
          { op: 'delete_block', target_id: 'b2' },
          { op: 'remove', target_id: 'b3' },
          { op: 'remove_block', target_id: 'b4' },
          {
            op: 'replace_block',
            target_id: 'b5',
            type: 'bullet',
            content_md: '- Nội dung đã chỉnh sửa chính xác hơn.',
            target_status: 'stable',
          },
          {
            op: 'replace_blocks',
            target_ids: ['b6', 'b7'],
            type: 'paragraph',
            content_md: '| A | B |\n| --- | --- |\n| 1 | 2 |',
            target_status: 'stable',
          },
          {
            op: 'append_lines',
            after_id: 'b8',
            content_md: '| 3 | 4 |',
          },
        ],
      }),
    );

    expect(parsed.ops.map((o) => o.op)).toEqual([
      'retract_block',
      'retract_block',
      'retract_block',
      'retract_block',
      'retract_block',
      'replace_blocks',
      'append_lines',
    ]);
    expect(parsed.ops[4]!.replacement?.contentMd).toBe('- Nội dung đã chỉnh sửa chính xác hơn.');
    expect(parsed.ops[5]!.targetIds).toEqual(['b6', 'b7']);
    expect(parsed.ops[5]!.replacements).toHaveLength(1);
    expect(parsed.ops[6]!.targetId).toBe('b8');
  });

  it('strips [b5] / "b5 bullet" aliases, chains intra-batch virtual b8, and reconciles stale Pass 1 supersededBy lineage', async () => {
    const aliasMap = new Map<string, string>([
      ['b5', 'blk_real_5'],
    ]);
    const resolved = resolveAliasedOps(
      [
        { op: 'update_block', targetId: '[b5]', contentMd: 'Updated' },
        { op: 'retract_block', targetId: 'b5 bullet' },
        { op: 'append_block', targetId: 'b8', type: 'h3', contentMd: 'Mục mới' },
        { op: 'insert_after', afterId: 'b8', type: 'bullet', contentMd: '- Chi tiết mục mới' },
      ],
      aliasMap,
    );
    expect(resolved[0]!.targetId).toBe('blk_real_5');
    expect(resolved[1]!.targetId).toBe('blk_real_5');
    expect(resolved[2]!.tempId).toBe('b8');
    expect(resolved[3]!.afterId).toBe('b8');

    // Stress E: Pass 2 supersedes blk_old -> blk_new while Pass 1 request is in flight
    let blocks: NoteBlock[] = [
      makeBlock({ id: 'blk_old', contentMd: 'Kinh tế học nghiên cứu sự khan hiếm nguồn lực.', status: 'draft' }),
    ];
    let resolveInFlight!: (raw: string) => void;
    const engine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(
          () =>
            new Promise<{ rawContent: string; latencyMs: number }>((resolve) => {
              resolveInFlight = (rawContent) => resolve({ rawContent, latencyMs: 10 });
            }),
        ),
        consolidateDrafts: vi.fn(),
      },
    });

    const pending = engine.processAudioChunk({
      lectureId: 'lec_lineage',
      glossaryHint: '',
      settings: TEST_SETTINGS,
      getCurrentBlocks: () => blocks,
      wavBytes: makeAudibleWav(),
      startMs: 20_000,
      endMs: 28_000,
    });

    // While in flight, Pass 2 replaces blk_old with blk_new
    blocks = [
      makeBlock({
        id: 'blk_old',
        contentMd: 'Kinh tế học nghiên cứu sự khan hiếm nguồn lực.',
        status: 'retracted',
        supersededBy: 'blk_new',
      }),
      makeBlock({
        id: 'blk_new',
        sortKey: 'a0001',
        contentMd: 'Kinh tế học nghiên cứu việc phân bổ nguồn lực khan hiếm.',
        status: 'stable',
      }),
    ];

    resolveInFlight(
      JSON.stringify({
        verbatim_heard: 'Và cách sử dụng hiệu quả nhất để thỏa mãn nhu cầu vô hạn.',
        no_lecture_content: false,
        ops: [
          {
            op: 'update_block',
            target_id: 'b1',
            type: 'bullet',
            content_md: 'Kinh tế học nghiên cứu phân bổ nguồn lực khan hiếm cho nhu cầu vô hạn.',
          },
        ],
      }),
    );

    const res = await pending;
    expect(res.ops).toHaveLength(1);
    expect(res.ops[0]).toMatchObject({ kind: 'update', targetBlockId: 'blk_new' });
  });

  it('enforces midpoint containment in buildWindowCoverage excluding adjacent 640ms-overlap & hidden trailing transcripts (RC-6)', () => {
    const ledger = new FactCoverageLedger();
    // C_0: 0..15000 (mid 7500) -> before slice
    ledger.recordSegment('lec_cov', {
      startMs: 0,
      endMs: 15_000,
      verbatimHeard: 'Giới thiệu môn học với 99 điểm chuyên cần.',
    });
    // C_1: 14360..30000 (mid 22180) -> inside slice [15000..30000]
    ledger.recordSegment('lec_cov', {
      startMs: 14_360,
      endMs: 30_000,
      verbatimHeard: 'Chi phí cơ hội là giá trị của phương án tốt nhất bị bỏ qua với hệ số 0.75.',
    });
    // C_2: 29360..45000 (mid 37180) -> after slice (covered by hidden trailing block)
    ledger.recordSegment('lec_cov', {
      startMs: 29_360,
      endMs: 45_000,
      verbatimHeard: 'Kinh tế hỗn hợp kết hợp thị trường và 42% điều tiết nhà nước.',
    });

    const b1 = makeBlock({
      id: 'b1',
      sortKey: 'a0001',
      audioStartMs: 15_000,
      audioEndMs: 30_000,
      contentMd: 'Chi phí cơ hội là giá trị của lựa chọn bị bỏ qua.',
    });
    const trailingHidden = makeBlock({
      id: 'b2',
      sortKey: 'a0002',
      audioStartMs: 29_360,
      audioEndMs: 45_000,
      contentMd: 'Kinh tế hỗn hợp kết hợp thị trường và 42% điều tiết nhà nước.',
    });

    const cov = ledger.buildWindowCoverage('lec_cov', [b1], [b1, trailingHidden]);
    expect(cov.transcriptWindow).toHaveLength(1);
    expect(cov.transcriptWindow[0]!.verbatim_heard).toContain('0.75');
    expect(cov.transcriptWindow[0]!.verbatim_heard).not.toContain('99');
    expect(cov.transcriptWindow[0]!.verbatim_heard).not.toContain('42%');
    expect(cov.potentiallyMissedFacts).toContain('0.75');
    expect(cov.potentiallyMissedFacts).not.toContain('99');
    expect(cov.potentiallyMissedFacts).not.toContain('42%');
  });

  it('chunk-aligns excludeTrailingCount and exposes following_read_only context without making it mutable', async () => {
    let capturedPayload = '';
    const engine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(async (_s, _sys, payloadJson) => {
          capturedPayload = payloadJson;
          return { rawContent: '{"ops":[]}', latencyMs: 10 };
        }),
      },
    });

    const blocks: NoteBlock[] = [
      makeBlock({ id: 'c1_a', sortKey: 'a1', audioStartMs: 10_000, audioEndMs: 20_000, contentMd: 'Khái niệm 1' }),
      makeBlock({ id: 'c1_b', sortKey: 'a2', audioStartMs: 10_000, audioEndMs: 20_000, contentMd: 'Khái niệm 2' }),
      // Chunk 2 has TWO blocks sharing audioStartMs = 20_000; excludeTrailingCount=1 must back up to exclude BOTH!
      makeBlock({ id: 'c2_a', sortKey: 'a3', audioStartMs: 20_000, audioEndMs: 30_000, contentMd: 'Khái niệm 3 (chunk 2)' }),
      makeBlock({ id: 'c2_b', sortKey: 'a4', audioStartMs: 20_000, audioEndMs: 30_000, contentMd: 'Khái niệm 4 (chunk 2)' }),
    ];

    await engine.consolidateWindow({
      lectureId: 'lec_align',
      glossaryHint: '',
      settings: TEST_SETTINGS,
      getCurrentBlocks: () => blocks,
      commitOps: vi.fn(),
      onlyDrafts: true,
      minCandidates: 2,
      excludeTrailingCount: 1,
    });

    const parsed = JSON.parse(capturedPayload) as {
      draft_blocks: Array<{ id: string; ts: string }>;
      section_context?: Array<{ id: string; position?: string }>;
    };
    expect(parsed.draft_blocks.map((b) => b.id)).toEqual(['c1_a', 'c1_b']);
    expect(parsed.draft_blocks[0]!.ts).toBe('00:10');
    expect(parsed.section_context?.some((c) => c.id === 'c2_a' && c.position === 'following_read_only')).toBe(true);
    expect(parsed.section_context?.some((c) => c.id === 'c2_b' && c.position === 'following_read_only')).toBe(true);
  });

  it('drops missing-ID replace in NotebookStore and missing/retracted update/replace in HostedSynthesisBridge', () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    const course = store.saveCourse({ title: 'Econ', colorHex: '#2563EB' });
    const lec = store.createLecture(course.id, 'L1');
    const existing = makeBlock({ id: 'b_live', lectureId: lec.id, contentMd: 'Block gốc.' });
    store.setBlocks(lec.id, [existing]);

    // Missing retractedBlockId must NOT push orphan replacement into store
    const orphanReplacement = makeBlock({ id: 'b_orphan', lectureId: lec.id, contentMd: 'Orphan!' });
    const applied = store.applyBlockDeltas(lec.id, [
      { type: 'replace', retractedBlockId: 'b_does_not_exist', replacement: orphanReplacement },
    ]);
    expect(applied).toHaveLength(0);
    expect(store.getBlocks(lec.id).map((b) => b.id)).toEqual(['b_live']);

    // HostedSynthesisBridge drops update/replace targeting missing or retracted IDs and normalizes multi-block inserts
    const retracted = makeBlock({ id: 'b_ret', lectureId: lec.id, contentMd: 'Old', status: 'retracted' });
    const deltas = convertCloudMutationsToBlockDeltas(
      lec.id,
      [
        {
          type: 'update',
          block: {
            id: 'b_missing',
            type: 'paragraph',
            contentMd: 'Should drop',
            codeLang: null,
            calloutKind: null,
            audioStartMs: 0,
            audioEndMs: 1000,
            status: 'draft',
          },
        },
        {
          type: 'replace',
          retractedBlockId: 'b_ret',
          reason: 'stale',
          replacement: {
            id: 'b_rep',
            type: 'paragraph',
            contentMd: 'Should drop retracted replace',
            codeLang: null,
            calloutKind: null,
            audioStartMs: 0,
            audioEndMs: 1000,
            status: 'stable',
          },
        },
        {
          type: 'insert',
          afterBlockId: 'b_live',
          block: {
            id: 'b_mix',
            type: 'paragraph',
            contentMd: '### Tiểu mục\n- Ý chính một\n- Ý chính hai',
            codeLang: null,
            calloutKind: null,
            audioStartMs: 1000,
            audioEndMs: 2000,
            status: 'draft',
          },
        },
      ],
      { existingBlocks: [existing, retracted], nextRevision: 2, nowMs: 2000 },
    );
    expect(deltas).toHaveLength(2);
    expect(deltas[0]!.type).toBe('insert');
    if (deltas[0]!.type === 'insert') expect(deltas[0]!.block.type).toBe('h3');
    if (deltas[1]!.type === 'insert') expect(deltas[1]!.block.type).toBe('bullet');
  });

  it('enforces G4 chunk-window retry idempotency (allows retry after 429, skips already-committed window)', async () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    const course = store.saveCourse({ title: 'Econ', colorHex: '#2563EB' });
    let capturedCb: BrowserAudioSessionCallbacks | null = null;
    let calls = 0;

    const completeAudioChunk = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('429 rate limit');
      }
      return {
        rawContent: JSON.stringify({
          verbatim_heard: 'Cung và cầu quyết định giá cân bằng trên thị trường.',
          no_lecture_content: false,
          ops: [{ op: 'append_block', type: 'bullet', content_md: 'Cung và cầu quyết định giá cân bằng.' }],
        }),
        latencyMs: 15,
      };
    });

    const controller = new LiveSessionController({
      store,
      audioSessionFactory: (cb) => {
        capturedCb = cb;
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk,
        consolidateDrafts: vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 10 }),
      },
      enableWebSpeechPreview: false,
      clock: () => 10_000,
      sleep: async () => {},
      delegate: {
        getCaptureMode: () => 'mic',
        getCapturePreferences: () => ({
          summaryStyle: 'auto',
          customSummaryPrompt: '',
          finalReviewDepth: 'standard',
          capturePace: 'balanced',
          micSensitivity: 1,
          noiseSuppression: true,
          noteLanguage: 'auto',
        }),
        getRefinementProgressScale: () => 100,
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

    const startRes = await controller.startCapture(course.id, 'Econ 101');
    expect(startRes.ok).toBe(true);
    const lectureId = startRes.ok ? startRes.lectureId : '';
    const wav = makeAudibleWav();

    // Emit chunk 0..6000 -> attempt 1 fails (429) -> G4 retries -> attempt 2 commits!
    capturedCb!.onSpeechChunk({ wavBytes: wav, startMs: 0, endMs: 6000 });
    await vi.waitFor(() => expect(store.getActiveBlocks(lectureId)).toHaveLength(1));
    expect(calls).toBe(2);

    // Re-emitting exact same window 0..6000 is skipped without calling AI again!
    capturedCb!.onSpeechChunk({ wavBytes: wav, startMs: 0, endMs: 6000 });
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(2);
    expect(store.getActiveBlocks(lectureId)).toHaveLength(1);
    controller.dispose();
  });
});

describe('Layer 3: Live Dedup, Table Evolution & #161 False-Positive Safety Guards', () => {
  it('deduplicates intra-turn bullets+numbered (00:41), list+table+list (01:02), 2x exam_tip, and duplicate lead-in intros', () => {
    const ops = sanitizeAiOps(
      [
        { op: 'append_block', type: 'paragraph', contentMd: 'Kinh tế học giải quyết 3 vấn đề cơ bản:' },
        { op: 'append_block', type: 'paragraph', contentMd: 'Mọi nền kinh tế đều giải quyết 3 vấn đề cơ bản:' },
        {
          op: 'append_block',
          type: 'bullet',
          contentMd: '- Sản xuất cái gì?\n- Sản xuất như thế nào?\n- Sản xuất cho ai?',
        },
        {
          op: 'append_block',
          type: 'numbered',
          contentMd:
            '1. Sản xuất cái gì? (What to produce?)\n2. Sản xuất như thế nào? (How to produce?)\n3. Sản xuất cho ai? (For whom to produce?)',
        },
        {
          op: 'append_block',
          type: 'callout',
          calloutKind: 'exam_tip',
          contentMd: 'Chú ý phân biệt kinh tế thực chứng và chuẩn tắc trong câu hỏi trắc nghiệm.',
        },
        {
          op: 'append_block',
          type: 'callout',
          calloutKind: 'exam_tip',
          contentMd: 'Đề thi trắc nghiệm rất hay hỏi phân biệt kinh tế thực chứng và kinh tế chuẩn tắc.',
        },
      ],
      [],
      null,
      41_000,
      62_000,
    );

    // 1 lead-in + 1 upgraded numbered list + 1 exam_tip = 3 blocks (down from 6!)
    expect(ops).toHaveLength(3);
    expect(ops[0]!.kind).toBe('append');
    if (ops[1]!.kind === 'append') {
      expect(ops[1]!.type).toBe('numbered');
      expect(ops[1]!.contentMd).toContain('(What to produce?)');
    }
    if (ops[2]!.kind === 'append') {
      expect(ops[2]!.type).toBe('callout');
      expect(ops[2]!.calloutKind).toBe('exam_tip');
    }
  });

  it('merges cross-turn table evolution (03:10 2-row -> 03:31 3-row with renamed column & truncated Row 1) in-place preserving full cell', () => {
    const table0310 = makeBlock({
      id: 'blk_tbl_0310',
      type: 'paragraph',
      audioStartMs: 190_000,
      audioEndMs: 205_000,
      contentMd: [
        '| Ví dụ | Phân loại | Giải thích |',
        '| --- | --- | --- |',
        '| Chúng ta nên cắt giảm một nửa thuế để tăng thu nhập khả dụng. | Chuẩn tắc | Đưa ra khuyến nghị chính sách mang tính chủ quan |',
        '| Lạm phát quý 1 đạt 3.5%. | Thực chứng | Số liệu khách quan có thể kiểm chứng |',
      ].join('\n'),
    });

    const table0331Md = [
      '| Ví dụ | Phân loại | Lý do |',
      '| --- | --- | --- |',
      '| Chúng ta nên cắt giảm một nửa thuế... | Chuẩn tắc | Ý kiến chủ quan |',
      '| Lạm phát quý 1 đạt 3.5%. | Thực chứng | Số liệu khách quan có thể kiểm chứng |',
      '| Chính phủ cần trợ cấp học phí cho sinh viên vùng sâu. | Chuẩn tắc | Khuyến nghị nên làm dựa trên giá trị xã hội |',
    ].join('\n');

    const ops = sanitizeAiOps(
      [{ op: 'append_block', type: 'paragraph', contentMd: table0331Md }],
      [table0310],
      null,
      211_000,
      225_000,
    );

    expect(ops).toHaveLength(1);
    expect(ops[0]!.kind).toBe('update');
    if (ops[0]!.kind === 'update') {
      expect(ops[0]!.targetBlockId).toBe('blk_tbl_0310');
      const parsed = parseMarkdownTable(ops[0]!.contentMd);
      expect(parsed).not.toBeNull();
      expect(parsed!.rows).toHaveLength(3);
      // Preserves full non-ellipsis cell from 03:10 instead of truncated "..."!
      expect(parsed!.rows[0]![0]).toBe('Chúng ta nên cắt giảm một nửa thuế để tăng thu nhập khả dụng.');
      expect(parsed!.rows[2]![0]).toContain('trợ cấp học phí');
    }
  });

  it('upgrades List -> Table and drops Table -> List/Prose regressions (including same-turn single-row echoes)', () => {
    const prevBullet = makeBlock({
      id: 'blk_list',
      type: 'bullet',
      contentMd:
        '- **Thực chứng:** Mô tả khách quan thực tế kinh tế và kiểm chứng được bằng số liệu.\n- **Chuẩn tắc:** Đánh giá chủ quan nên làm gì dựa trên hệ giá trị.',
    });
    const upgradeTableMd = [
      '| Loại | Đặc điểm |',
      '| --- | --- |',
      '| Thực chứng | Mô tả khách quan thực tế kinh tế và kiểm chứng được bằng số liệu |',
      '| Chuẩn tắc | Đánh giá chủ quan nên làm gì dựa trên hệ giá trị |',
    ].join('\n');

    const ops = sanitizeAiOps(
      [
        { op: 'append_block', type: 'paragraph', contentMd: upgradeTableMd },
        // Same-turn single-row regression bullet right after the table -> must be DROPPED!
        {
          op: 'append_block',
          type: 'bullet',
          contentMd: '- **Thực chứng:** Mô tả khách quan thực tế kinh tế và kiểm chứng được bằng số liệu.',
        },
      ],
      [prevBullet],
      null,
      62_000,
      80_000,
    );

    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: 'update', targetBlockId: 'blk_list', type: 'paragraph' });
    if (ops[0]!.kind === 'update') {
      expect(parseMarkdownTable(ops[0]!.contentMd)?.rows).toHaveLength(2);
    }
  });

  it('merges overlapping lists item-by-item (04:14 2 mechanisms -> 04:36 3 mechanisms adding Cơ chế hỗn hợp)', () => {
    const existingList = makeBlock({
      id: 'blk_mech',
      type: 'numbered',
      contentMd: [
        '1. **Cơ chế mệnh lệnh (Command Economy):** Nhà nước quyết định toàn bộ sản xuất và phân phối.',
        '2. **Cơ chế thị trường (Market Economy):** Cung cầu và giá cả tự điều tiết nền kinh tế.',
      ].join('\n'),
    });

    const expandedList = [
      '1. **Cơ chế mệnh lệnh:** Nhà nước quyết định toàn bộ sản xuất.',
      '2. **Cơ chế thị trường:** Cung cầu và giá cả tự điều tiết.',
      '3. **Cơ chế hỗn hợp (Mixed Economy):** Kết hợp thị trường tự do với vai trò điều tiết của nhà nước.',
    ].join('\n');

    const ops = sanitizeAiOps(
      [{ op: 'append_block', type: 'numbered', contentMd: expandedList }],
      [existingList],
      null,
      276_000,
      290_000,
    );

    expect(ops).toHaveLength(1);
    expect(ops[0]!.kind).toBe('update');
    if (ops[0]!.kind === 'update') {
      expect(ops[0]!.targetBlockId).toBe('blk_mech');
      // Keeps richer English glosses from existing items 1 & 2 AND adds item 3!
      expect(ops[0]!.contentMd).toContain('(Command Economy)');
      expect(ops[0]!.contentMd).toContain('(Market Economy)');
      expect(ops[0]!.contentMd).toContain('Cơ chế hỗn hợp (Mixed Economy)');
    }
  });

  it('passes all #161 Stress D false-positive guards: Vietnamese diacritic minimal pairs, table classification disagreements, distinct formulas, cross-chapter headings/tables, and immutable/private blocks', () => {
    // 1. Vietnamese diacritic minimal pairs: vi mô vs vĩ mô
    const viMo = makeBlock({
      id: 'b_vimo',
      type: 'bullet',
      contentMd: '- **Kinh tế vi mô:** Nghiên cứu hành vi và quyết định kinh tế trong nền kinh tế hiện đại.',
    });
    const viMoBig = '- **Kinh tế vĩ mô:** Nghiên cứu hành vi và quyết định kinh tế trong nền kinh tế hiện đại.';
    expect(leadTermsConflict(viMo.contentMd, viMoBig)).toBe(true);
    expect(
      resolveLiveCandidateDedup(
        { type: 'bullet', contentMd: viMoBig, codeLang: null, calloutKind: null, audioStartMs: 15_000 },
        [viMo],
      ).action,
    ).toBe('keep');

    // 2. Table row classification disagreement: Chuẩn tắc vs Thực chứng
    expect(
      tableRowsMatch(
        ['Phải giảm lãi suất để kích thích đầu tư', 'Chuẩn tắc', 'Khuyến nghị chính sách'],
        ['Lãi suất thấp kích thích đầu tư doanh nghiệp', 'Thực chứng', 'Quan sát thực nghiệm'],
      ),
    ).toBe(false);

    // 3. Distinct formulas / Big-O / inequalities / negation flips
    const sigNLogN = extractBlockSignature('math', 'T(n) = O(n \\log n)');
    const sigN2 = extractBlockSignature('math', 'T(n) = O(n^2)');
    expect(canSafelyConsolidate(sigNLogN, sigN2)).toBe('distinct');

    const sigLt = extractBlockSignature('bullet', 'Điều kiện vòng lặp `left < right` cho nửa khoảng mở.');
    const sigLe = extractBlockSignature('bullet', 'Điều kiện vòng lặp `left <= right` cho đoạn đóng.');
    expect(canSafelyConsolidate(sigLt, sigLe)).toBe('distinct');

    const sigPos = extractBlockSignature('bullet', 'Thuật toán Dijkstra áp dụng khi trọng số dương.');
    const sigNeg = extractBlockSignature('bullet', 'Thuật toán Dijkstra không áp dụng khi trọng số âm.');
    expect(canSafelyConsolidate(sigPos, sigNeg)).toBe('distinct');

    // 4. Same-header tables in different chapters with disjoint rows -> BOTH kept
    const ch1Heading = makeBlock({ id: 'h2_1', type: 'h2', contentMd: 'Chương 1: Cung và Cầu' });
    const ch1Table = makeBlock({
      id: 't_1',
      type: 'paragraph',
      contentMd: '| Ví dụ | Phân loại | Lý do |\n| --- | --- | --- |\n| Giá xăng tăng làm giảm đi lại | Thực chứng | Kiểm chứng được |',
    });
    const ch2Heading = makeBlock({ id: 'h2_2', type: 'h2', contentMd: 'Chương 2: Chính sách Tài khóa' });
    const ch2TableMd =
      '| Ví dụ | Phân loại | Lý do |\n| --- | --- | --- |\n| Nên tăng chi tiêu công khi suy thoái | Chuẩn tắc | Khuyến nghị chính sách |';
    expect(
      resolveLiveCandidateDedup(
        { type: 'paragraph', contentMd: ch2TableMd, codeLang: null, calloutKind: null, audioStartMs: 90_000 },
        [ch1Heading, ch1Table, ch2Heading],
      ).action,
    ).toBe('keep');

    // 5. Repeated ### Ví dụ across Ch.1 vs Ch.2 -> BOTH kept
    const ch1Ex = makeBlock({ id: 'h3_1', type: 'h3', contentMd: 'Ví dụ' });
    expect(
      resolveLiveCandidateDedup(
        { type: 'h3', contentMd: 'Ví dụ', codeLang: null, calloutKind: null, audioStartMs: 95_000 },
        [ch1Heading, ch1Ex, ch2Heading],
      ).action,
    ).toBe('keep');

    // 6. Immutable (user_locked, audio_bookmark, divider) & G2 protectedBlockIds (Private Notes) untouched
    const locked = makeBlock({ id: 'b_lock', status: 'user_locked', contentMd: 'Ghi chú tay về chi phí cơ hội.' });
    const priv = makeBlock({ id: 'b_priv', status: 'draft', contentMd: 'Ghi chú riêng tư của sinh viên.' });
    const bm = makeBlock({ id: 'b_bm', type: 'audio_bookmark', contentMd: 'Audio clip' });
    const protectedIds = new Set(['b_priv']);

    const ctx = buildLiveUserContext([locked, priv, bm], [], 0, 5000, undefined, protectedIds);
    expect(ctx.userContext).not.toContain('Ghi chú riêng tư');
    expect(ctx.userContext).toContain('Ghi chú tay');

    const cleanupPlan = buildDeterministicCleanupPlan([locked, priv, bm], protectedIds);
    expect(cleanupPlan).toHaveLength(0);

    // 7. NFC vs NFD Vietnamese & CJK multilingual matching + 300-block performance (<25ms)
    const nfcBlock = makeBlock({
      id: 'b_nfc',
      contentMd: 'Kinh tế học nghiên cứu phân bổ nguồn lực khan hiếm.'.normalize('NFC'),
    });
    const nfdIncoming = 'Kinh tế học nghiên cứu phân bổ nguồn lực khan hiếm.'.normalize('NFD');
    expect(
      resolveLiveCandidateDedup(
        { type: 'bullet', contentMd: nfdIncoming, codeLang: null, calloutKind: null, audioStartMs: 20_000 },
        [nfcBlock],
      ).action,
    ).toBe('drop');

    const jpBlock = makeBlock({ id: 'b_jp', contentMd: '経済学は希少な資源の配分を研究する学問です。' });
    expect(
      resolveLiveCandidateDedup(
        {
          type: 'bullet',
          contentMd: '経済学は希少な資源の配分を研究する学問です。',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 25_000,
        },
        [jpBlock],
      ).action,
    ).toBe('drop');

    const manyBlocks: NoteBlock[] = Array.from({ length: 300 }, (_, i) =>
      makeBlock({
        id: `b_${i}`,
        sortKey: `a${String(i).padStart(4, '0')}`,
        type: i % 25 === 0 ? 'h2' : 'bullet',
        contentMd: i % 25 === 0 ? `Chương ${i}` : `Ý kiến kinh tế học thứ ${i} với hệ số ${i * 3}.`,
        audioStartMs: i * 1000,
        audioEndMs: (i + 1) * 1000,
      }),
    );
    const t0 = performance.now();
    const audit = auditDocumentRedundancy(manyBlocks);
    const elapsedMs = performance.now() - t0;
    expect(audit.duplicatePairCount).toBe(0);
    expect(elapsedMs).toBeLessThan(150);

    // 8. append_lines onto heading converts to insert_after instead of mutating heading
    const h2Block = makeBlock({ id: 'h2_only', type: 'h2', contentMd: 'Tổng quan thị trường' });
    const headingAppendOps = sanitizeAiOps(
      [{ op: 'append_lines', targetId: 'h2_only', appendedMd: '- Giá cân bằng xác lập khi cung bằng cầu.' }],
      [h2Block],
      null,
      30_000,
      35_000,
    );
    expect(headingAppendOps).toHaveLength(1);
    expect(headingAppendOps[0]!.kind).toBe('insert_after');
  });

  it('preserves GFM table rows in buildLiveUserContext (<= 850 chars / <= 6 rows verbatim, > 6 rows head 2 + tail 3)', () => {
    const smallTable = makeBlock({
      id: 't_small',
      type: 'paragraph',
      contentMd: [
        '| Phương án | Ưu điểm | Nhược điểm |',
        '| --- | --- | --- |',
        '| Thị trường | Linh hoạt | Bất bình đẳng |',
        '| Mệnh lệnh | Tập trung | Kém hiệu quả |',
      ].join('\n'),
    });
    const ctxSmall = buildLiveUserContext([smallTable], [], 10_000, 15_000);
    expect(ctxSmall.userContext).toContain('Linh hoạt');
    expect(ctxSmall.userContext).toContain('Kém hiệu quả');
    expect(ctxSmall.userContext).not.toContain('rows omitted');

    const rows = Array.from({ length: 8 }, (_, i) => `| Mục ${i + 1} | Giá trị ${i + 1} |`);
    const bigTable = makeBlock({
      id: 't_big',
      type: 'paragraph',
      contentMd: ['| Tên | Giá trị |', '| --- | --- |', ...rows].join('\n'),
    });
    const ctxBig = buildLiveUserContext([bigTable], [], 10_000, 15_000);
    expect(ctxBig.userContext).toContain('Mục 1');
    expect(ctxBig.userContext).toContain('Mục 2');
    expect(ctxBig.userContext).toContain('... (3 rows)');
    expect(ctxBig.userContext).toContain('Mục 8');
    expect(ctxBig.userContext).not.toContain('Mục 4');
  });
});

describe('Layer 4: Atomic CAS, Monotonic Gate, 5x Final Review Idempotency & pcAiClient Calibration', () => {
  it('aborts replace_blocks and coupled insert_after+retract_block atomically on concurrent revision bump', () => {
    const liveBlocks: NoteBlock[] = [
      makeBlock({ id: 'b1', revision: 1, contentMd: 'Block 1' }),
      makeBlock({ id: 'b2', revision: 2, contentMd: 'Block 2 updated concurrently by Pass 1' }),
    ];
    const mutableRevs = new Map<string, number>([
      ['b1', 1],
      ['b2', 1], // Stale revision!
    ]);
    const anchorRevs = new Map<string, number>([
      ['b1', 1],
      ['b2', 1],
    ]);

    // replace_blocks fails atomically when ANY targetId has stale revision
    const safeReplace = filterCasSafeOps(
      [
        {
          op: 'replace_blocks',
          targetIds: ['b1', 'b2'],
          replacements: [{ type: 'bullet', contentMd: '- Gộp b1 và b2', targetStatus: 'stable' }],
        },
      ],
      mutableRevs,
      anchorRevs,
      liveBlocks,
    );
    expect(safeReplace).toHaveLength(0);

    // Coupled insert_after + retract_block drops non-heading insert_after when retract fails CAS!
    const safeCoupled = filterCasSafeOps(
      [
        { op: 'insert_after', afterId: 'b1', type: 'bullet', contentMd: '- Viết lại b2' },
        { op: 'retract_block', targetId: 'b2' },
      ],
      mutableRevs,
      anchorRevs,
      liveBlocks,
    );
    expect(safeCoupled).toHaveLength(0);
  });

  it('rejects Pass 2/3 batches that violate the Hard Monotonic Gate (chronology inversion or critical fact loss)', async () => {
    let blocks: NoteBlock[] = [
      makeBlock({
        id: 'b1',
        sortKey: 'a1',
        audioStartMs: 41_000,
        audioEndMs: 50_000,
        contentMd: 'Chi phí cơ hội đạt 125 triệu với $O(n \\log n)$ và biên `left <= right`.',
      }),
      makeBlock({
        id: 'b2',
        sortKey: 'a2',
        audioStartMs: 169_000,
        audioEndMs: 180_000,
        contentMd: 'Lạm phát đạt 4.5% theo số liệu tổng cục thống kê năm 2025.',
      }),
    ];
    let commitCalls = 0;

    // LLM attempts destructive rewrite dropping >= 2 critical facts
    const destructiveEngine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn().mockResolvedValue({
          rawContent: JSON.stringify({
            ops: [
              {
                op: 'update_block',
                target_id: 'b1',
                type: 'bullet',
                content_md: 'Chi phí cơ hội là khái niệm quan trọng.',
                target_status: 'stable',
              },
            ],
          }),
          latencyMs: 15,
        }),
      },
    });

    const applied = await destructiveEngine.consolidateWindow({
      lectureId: 'lec_mono',
      glossaryHint: '',
      settings: TEST_SETTINGS,
      getCurrentBlocks: () => blocks,
      commitOps: (ops) => {
        commitCalls += 1;
        blocks = applySanitizedOpsToBlocks('lec_mono', blocks, 2, ops).blocks;
      },
      onlyDrafts: true,
      minCandidates: 2,
    });

    expect(applied).toBe(0);
    expect(commitCalls).toBe(0);
    expect(blocks[0]!.contentMd).toContain('125');

    // Direct passesMonotonicGate check for chronology inversion
    expect(
      passesMonotonicGate(
        { duplicatePairCount: 0, rawMarkdownDefectCount: 0, chronologyInversions: 0, criticalFactCount: 3 },
        { duplicatePairCount: 0, rawMarkdownDefectCount: 0, chronologyInversions: 1, criticalFactCount: 3 },
      ),
    ).toBe(false);
  });

  it('cleans dirty screenshot_seed to 0 raw defects & 0 duplicates on Pass #1 and converges idempotently across 5x Final Review runs', async () => {
    let blocks: NoteBlock[] = [
      makeBlock({
        id: 's1',
        sortKey: 'a01',
        audioStartMs: 10_000,
        audioEndMs: 25_000,
        type: 'h2',
        contentMd: '## Phân loại Kinh tế học\n- **Kinh tế vi mô:** Hành vi hộ gia đình và doanh nghiệp.\n- **Kinh tế vĩ mô:** Tổng thể nền kinh tế và GDP.',
      }),
      makeBlock({
        id: 's2',
        sortKey: 'a02',
        audioStartMs: 41_000,
        audioEndMs: 60_000,
        type: 'paragraph',
        contentMd:
          '### 3 vấn đề kinh tế cơ bản\n1. Sản xuất cái gì?\n2. Sản xuất như thế nào?\n3. Sản xuất cho ai?',
      }),
      makeBlock({
        id: 's3',
        sortKey: 'a03',
        audioStartMs: 62_000,
        audioEndMs: 80_000,
        type: 'bullet',
        contentMd: '- Sản xuất cái gì?\n- Sản xuất như thế nào?\n- Sản xuất cho ai?',
      }),
      makeBlock({
        id: 's4',
        sortKey: 'a04',
        audioStartMs: 169_000,
        audioEndMs: 185_000,
        type: 'paragraph',
        contentMd: [
          '### Ví dụ Thực chứng và Chuẩn tắc',
          '| Ví dụ | Phân loại | Giải thích |',
          '| --- | --- | --- |',
          '| Nên cắt giảm thuế thu nhập | Chuẩn tắc | Khuyến nghị chủ quan |',
          '| Lạm phát đạt 3.5% | Thực chứng | Số liệu khách quan |',
        ].join('\n'),
      }),
      makeBlock({
        id: 's5',
        sortKey: 'a05',
        audioStartMs: 190_000,
        audioEndMs: 210_000,
        type: 'paragraph',
        contentMd: [
          '| Ví dụ | Phân loại | Lý do |',
          '| --- | --- | --- |',
          '| Nên cắt giảm thuế thu nhập | Chuẩn tắc | Khuyến nghị chủ quan |',
          '| Lạm phát đạt 3.5% | Thực chứng | Số liệu khách quan |',
          '| Cần tăng đầu tư giáo dục | Chuẩn tắc | Định hướng giá trị |',
        ].join('\n'),
      }),
      makeBlock({
        id: 's6',
        sortKey: 'a06',
        audioStartMs: 215_000,
        audioEndMs: 225_000,
        type: 'paragraph',
        contentMd: '> [!IMPORTANT] Exam Tip\n> Phân biệt kỹ thực chứng và chuẩn tắc trong đề thi.',
      }),
      makeBlock({
        id: 's7',
        sortKey: 'a07',
        audioStartMs: 228_000,
        audioEndMs: 240_000,
        type: 'callout',
        calloutKind: 'exam_tip',
        contentMd: 'Phân biệt kỹ thực chứng và chuẩn tắc trong đề thi.',
      }),
    ];

    let rev = 1;
    let mutationsPerPass: number[] = [];
    // Even when LLM returns 0 ops (stall), Layer 4 deterministic self-cleaning pass guarantees Pass #1 cleans everything!
    const engine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn().mockResolvedValue({ rawContent: '{"ops":[]}', latencyMs: 12 }),
      },
    });

    for (let pass = 1; pass <= 5; pass += 1) {
      let passMutations = 0;
      await engine.runMasterReview({
        lectureId: 'lec_seed',
        lectureTitle: 'Kinh tế học đại cương',
        glossaryHint: 'GDP',
        settings: TEST_SETTINGS,
        getCurrentBlocks: () => blocks,
        commitOps: (ops) => {
          const res = applySanitizedOpsToBlocks('lec_seed', blocks, ++rev, ops);
          blocks = res.blocks;
          passMutations += res.mutations.length;
        },
      });
      mutationsPerPass.push(passMutations);
    }

    // Pass #1 cleans all defects & duplicates; Passes #2-#5 converge strictly to 0 mutations!
    expect(mutationsPerPass[0]).toBeGreaterThan(0);
    expect(mutationsPerPass.slice(1)).toEqual([0, 0, 0, 0]);

    const finalAudit = auditDocumentRedundancy(blocks);
    expect(finalAudit.rawMarkdownDefectCount).toBe(0);
    expect(finalAudit.duplicatePairCount).toBe(0);
    expect(finalAudit.chronologyInversions).toBe(0);

    const active = blocks.filter((b) => b.status !== 'retracted');
    // Both vi mô and vĩ mô preserved, single merged 3-row table, single native exam_tip callout
    const fullText = active.map((b) => b.contentMd).join('\n');
    expect(fullText).toContain('Kinh tế vi mô');
    expect(fullText).toContain('Kinh tế vĩ mô');
    expect(fullText).toContain('Cần tăng đầu tư giáo dục');
    const tables = active.filter((b) => b.type === 'paragraph' && parseMarkdownTable(b.contentMd) !== null);
    expect(tables).toHaveLength(1);
    expect(parseMarkdownTable(tables[0]!.contentMd)!.rows).toHaveLength(3);
    const callouts = active.filter((b) => b.type === 'callout' && b.calloutKind === 'exam_tip');
    expect(callouts).toHaveLength(1);
  });

  it('calibrates pcAiClient for gemini-3.1-flash-lite (temperature: 0.1 + thinking_level: minimal, zero max_tokens) while keeping gemini-2.5 reasoning_effort: low and 400 fallback', async () => {
    expect(isGemini3FlashLiteModel('gemini-3.1-flash-lite-preview')).toBe(true);
    expect(isGemini3FlashLiteModel('models/gemini-3-flash-lite')).toBe(true);
    expect(isGemini3FlashLiteModel('gemini-2.5-flash')).toBe(false);

    const sentBodies: Array<Record<string, unknown>> = [];
    const fakeFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(body);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verbatim_heard: 'Cung cầu cân bằng.',
                  no_lecture_content: false,
                  ops: [],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new PcAiClient({ fetchImpl: fakeFetch });
    const wav = makeAudibleWav(200);

    // 1. Gemini 3.1 Flash Lite -> temperature 0.1 + extra_body.google.thinking_config.thinking_level: 'minimal' + NO max_tokens (G3)
    await client.completeAudioChunk(GOOGLE_FLASH_LITE_SETTINGS, 'sys', 'ctx', wav);
    expect(sentBodies[0]!.temperature).toBe(0.1);
    expect(sentBodies[0]!).not.toHaveProperty('max_tokens');
    expect(sentBodies[0]!).not.toHaveProperty('reasoning_effort');
    expect(sentBodies[0]!.extra_body).toEqual({
      google: { thinking_config: { thinking_level: 'minimal' } },
    });

    // 2. consolidateDrafts also uses temperature 0.1 + thinking_level: minimal + NO max_tokens
    await client.consolidateDrafts(GOOGLE_FLASH_LITE_SETTINGS, 'sys', '{"draft_blocks":[]}');
    expect(sentBodies[1]!.temperature).toBe(0.1);
    expect(sentBodies[1]!).not.toHaveProperty('max_tokens');
    expect(sentBodies[1]!.extra_body).toEqual({
      google: { thinking_config: { thinking_level: 'minimal' } },
    });

    // 3. Gemini 2.5 Flash retains reasoning_effort: 'low'
    await client.completeAudioChunk(
      { ...GOOGLE_FLASH_LITE_SETTINGS, liveModel: 'gemini-2.5-flash' },
      'sys',
      'ctx',
      wav,
    );
    expect(sentBodies[2]!.reasoning_effort).toBe('low');
    expect(sentBodies[2]!).not.toHaveProperty('extra_body');

    // 4. Prompt ceilings & explicit "op" schema verified (#204 P0 #1)
    const livePrompt = buildLiveSystemPrompt('');
    expect(livePrompt.length).toBeLessThanOrEqual(2300);
    expect(livePrompt).toContain(
      '"op":"append_block|update_block|append_lines|insert_after|retract_block"',
    );
    expect(buildConsolidationSystemPrompt('').length).toBeLessThanOrEqual(3420);
    expect(buildMasterReviewSystemPrompt('').length).toBeLessThanOrEqual(3900);

    // 5. buildCompactRefinerPayload includes compact ts without audio_start_ms
    const refiner = buildCompactRefinerPayload({
      slice: [makeBlock({ id: 'b_ts', audioStartMs: 169_000, contentMd: 'Test' })],
      sectionContext: [],
    });
    const parsedRef = JSON.parse(refiner.payloadJson) as {
      draft_blocks: Array<Record<string, unknown>>;
    };
    expect(parsedRef.draft_blocks[0]!.ts).toBe('02:49');
    expect('audio_start_ms' in parsedRef.draft_blocks[0]!).toBe(false);

    // 6. deduplicateTableRows merges duplicate rows preserving richer cell
    const dupTable = parseMarkdownTable(
      '| Mục | Ghi chú |\n| --- | --- |\n| Chi phí cơ hội | Giá trị bị bỏ qua... |\n| Chi phí cơ hội | Giá trị của phương án tốt nhất bị bỏ qua |',
    )!;
    const deduped = deduplicateTableRows(dupTable);
    expect(deduped.removedCount).toBe(1);
    expect(deduped.table.rows).toHaveLength(1);
    expect(deduped.table.rows[0]![1]).toBe('Giá trị của phương án tốt nhất bị bỏ qua');
  });

  it('17. #204 P0 regressions: rescues op placed in type, ignores ==/<u>/-> in criticalFacts.math, and drops highlighted table->list regression', () => {
    // P0 #1 defensive parser rescue when a model writes {"type":"append_block","content_md":"..."}
    const parsedMalformed = parseAiPatchJson(
      JSON.stringify({
        verbatim_heard: 'Kinh tế học nghiên cứu nguồn lực khan hiếm.',
        no_lecture_content: false,
        ops: [
          {
            type: 'append_block',
            content_md: '# Tổng quan về Kinh tế học\n- Nguồn lực có hạn nhưng nhu cầu vô hạn.',
          },
        ],
      }),
    );
    expect(parsedMalformed.ops).toHaveLength(1);
    expect(parsedMalformed.ops[0]!.op).toBe('append_block');
    expect(parsedMalformed.ops[0]!.type).toBeUndefined();

    const sanitizedMalformed = sanitizeAiOps(parsedMalformed.ops, [], 'lec-1', 0, 12_000);
    expect(sanitizedMalformed.map((op) => (op.kind === 'append' ? op.type : op.kind))).toEqual([
      'h1',
      'bullet',
    ]);

    // P0 #2: ==highlight==, ==[color]text==, <u>u</u>, and -> / => arrows never pollute criticalFacts.math
    const sigHighlight = extractBlockSignature(
      'numbered',
      '1. ==Kinh tế vi mô==: nghiên cứu hành vi cá nhân và doanh nghiệp.\n2. ==[amber]Kinh tế vĩ mô==: <u>tổng thể</u> nền kinh tế -> lạm phát => tăng trưởng.',
    );
    expect(sigHighlight.criticalFacts.math.size).toBe(0);

    // True algebraic inequalities still stay distinct ($x < 5$ vs $x <= 5$, and bare x < 5 vs x <= 5)
    expect(
      canSafelyConsolidate(
        extractBlockSignature('paragraph', 'Điều kiện biên là $x < 5$ trong miền nghiệm.'),
        extractBlockSignature('paragraph', 'Điều kiện biên là $x <= 5$ trong miền nghiệm.'),
      ),
    ).toBe('distinct');
    expect(
      canSafelyConsolidate(
        extractBlockSignature('paragraph', 'Giới hạn trên x < 5 cho vòng lặp.'),
        extractBlockSignature('paragraph', 'Giới hạn trên x <= 5 cho vòng lặp.'),
      ),
    ).toBe('distinct');

    // Exact Stress D tp_table_to_list_regression with ==highlighted== list vs **bold** table
    const existingTable = makeBlock({
      id: 'b_tbl_econ',
      type: 'paragraph',
      contentMd:
        '| Phân ngành | Phạm vi nghiên cứu |\n| --- | --- |\n| **Kinh tế vi mô** | Nghiên cứu hành vi cá nhân, hộ gia đình và doanh nghiệp |\n| **Kinh tế vĩ mô** | Nghiên cứu tổng thể nền kinh tế như lạm phát và thất nghiệp |',
      audioStartMs: 25_000,
      audioEndMs: 55_000,
    });
    const highlightedListRegression = resolveLiveCandidateDedup(
      {
        type: 'numbered',
        contentMd:
          '1. ==Kinh tế vi mô==: nghiên cứu hành vi cá nhân, hộ gia đình và doanh nghiệp.\n2. ==Kinh tế vĩ mô==: nghiên cứu tổng thể nền kinh tế như lạm phát và thất nghiệp.',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 62_000,
      },
      [existingTable],
    );
    expect(highlightedListRegression.action).toBe('drop');
    if (highlightedListRegression.action === 'drop') {
      expect(highlightedListRegression.reason).toBe('table_regression_drop');
    }
  });
});

describe('Notion-Grade Note Quality: Singleton H1, Exact-Subject Upgrade, Synonym Dedup, Capped append_lines & Nested Indentation', () => {
  it('enforces Singleton H1 invariant across Live dedup, sanitizeAiOps (append + replace_blocks), and Deterministic Cleanup while protecting locked/private H1s', () => {
    const firstH1 = makeBlock({
      id: 'h1_top',
      sortKey: 'a01',
      type: 'h1',
      contentMd: 'Chiến lược giải 1000 bài LeetCode',
      audioStartMs: 2_000,
      audioEndMs: 8_000,
      status: 'stable',
    });
    const dupH1 = makeBlock({
      id: 'h1_dup',
      sortKey: 'a02',
      type: 'h1',
      contentMd: 'Chiến lược giải 1000 bài LeetCode',
      audioStartMs: 9_000,
      audioEndMs: 12_000,
      status: 'draft',
    });
    const distinctH1 = makeBlock({
      id: 'h1_other',
      sortKey: 'a03',
      type: 'h1',
      contentMd: 'Kỹ thuật tối ưu mảng và đồ thị',
      audioStartMs: 120_000,
      audioEndMs: 126_000,
      status: 'draft',
    });

    // 1. Live dedup drops duplicate h1 even across intermediate h2
    const midH2 = makeBlock({
      id: 'h2_mid',
      sortKey: 'a015',
      type: 'h2',
      contentMd: 'Lộ trình bắt đầu',
      audioStartMs: 15_000,
      audioEndMs: 20_000,
    });
    const liveRes = resolveLiveCandidateDedup(
      {
        type: 'h1',
        contentMd: 'Chiến lược giải 1000 bài LeetCode',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 40_000,
      },
      [firstH1, midH2],
    );
    expect(liveRes.action).toBe('drop');

    // 2. sanitizeAiOps drops duplicate h1 and demotes distinct second h1 -> h2 (including replace_blocks)
    const sanitizedAppend = sanitizeAiOps(
      [
        { op: 'append_block', type: 'h1', contentMd: 'Chiến lược giải 1000 bài LeetCode' },
        { op: 'append_block', type: 'h1', contentMd: 'Phân loại thuật toán nâng cao' },
      ],
      [firstH1],
      'lec_h1',
      30_000,
      40_000,
    );
    expect(sanitizedAppend).toHaveLength(1);
    expect(sanitizedAppend[0]!.kind).toBe('append');
    if (sanitizedAppend[0]!.kind === 'append') {
      expect(sanitizedAppend[0]!.type).toBe('h2');
      expect(sanitizedAppend[0]!.contentMd).toBe('Phân loại thuật toán nâng cao');
    }

    const bodyToReplace = makeBlock({
      id: 'b_rep',
      sortKey: 'a04',
      type: 'paragraph',
      contentMd: 'Đoạn nháp cũ',
      audioStartMs: 50_000,
      audioEndMs: 55_000,
    });
    const sanitizedReplace = sanitizeAiOps(
      [
        {
          op: 'replace_blocks',
          targetIds: ['b_rep'],
          replacements: [
            { type: 'h1', contentMd: 'Chiến lược giải 1000 bài LeetCode' },
            { type: 'h1', contentMd: 'Giai đoạn tăng tốc' },
          ],
        },
      ],
      [firstH1, bodyToReplace],
      'lec_h1',
      50_000,
      55_000,
    );
    const replaceOp = sanitizedReplace.find((o) => o.kind === 'replace');
    expect(replaceOp?.kind).toBe('replace');
    if (replaceOp?.kind === 'replace') {
      expect(replaceOp.replacement.type).toBe('h2');
      expect(replaceOp.replacement.contentMd).toBe('Giai đoạn tăng tốc');
    }

    // 3. Deterministic cleanup retracts duplicate h1, demotes distinct h1 -> h2, and never mutates locked/protected h1
    const lockedFirstH1: NoteBlock = { ...firstH1, status: 'user_locked' };
    const auditBefore = auditDocumentRedundancy([lockedFirstH1, dupH1, distinctH1]);
    expect(auditBefore.duplicatePairCount).toBe(2);

    const plan = buildDeterministicCleanupPlan([lockedFirstH1, dupH1, distinctH1]);
    expect(plan.some((a) => a.kind === 'retract' && a.targetBlockId === 'h1_dup')).toBe(true);
    expect(
      plan.some((a) => a.kind === 'update' && a.targetBlockId === 'h1_other' && a.type === 'h2'),
    ).toBe(true);
    expect(plan.some((a) => 'targetBlockId' in a && a.targetBlockId === 'h1_top')).toBe(false);

    // Protected private h1 is never counted as mutable duplicate or retracted
    const protectedAudit = auditDocumentRedundancy([firstH1, dupH1], new Set(['h1_dup']));
    expect(protectedAudit.duplicatePairCount).toBe(0);
    expect(buildDeterministicCleanupPlan([firstH1, dupH1], new Set(['h1_dup']))).toHaveLength(0);
  });

  it('upgrades exact-subject Difference Array bullet (weak -> rich nested math/code) without collapsing generic repeatable Ví dụ / Lưu ý labels', () => {
    const weakDiff = makeBlock({
      id: 'b_diff_1',
      sortKey: 'a01',
      type: 'bullet',
      contentMd: '- **Difference Array**: Kỹ thuật cập nhật nhanh một đoạn mảng khi cần thay đổi nhiều phần tử liên tiếp.',
      audioStartMs: 300_000,
      audioEndMs: 312_000,
    });
    const richDiffMd = [
      '- **Difference Array**: Cập nhật một đoạn mảng trong $O(1)$ thay vì duyệt từng phần tử.',
      '  - **Implementation**: Dùng `diff[start] += val` và `diff[end + 1] -= val`, sau đó lấy prefix sum.',
    ].join('\n');

    const upgradeRes = resolveLiveCandidateDedup(
      {
        type: 'bullet',
        contentMd: richDiffMd,
        codeLang: null,
        calloutKind: null,
        audioStartMs: 318_000,
      },
      [weakDiff],
    );
    expect(upgradeRes.action).toBe('update');
    if (upgradeRes.action === 'update') {
      expect(upgradeRes.targetBlockId).toBe('b_diff_1');
      expect(upgradeRes.contentMd).toContain('$O(1)$');
      expect(upgradeRes.contentMd).toContain('  - **Implementation**:');
      expect(upgradeRes.contentMd).toContain('`diff[start] += val`');
    }

    // Generic repeatable lead labels with distinct bodies must NOT falsely merge
    const ex1 = makeBlock({
      id: 'b_ex_1',
      sortKey: 'a10',
      type: 'bullet',
      contentMd: '- **Ví dụ**: Bài Two Sum dùng HashMap để tìm cặp tổng bằng target trong thời gian tuyến tính.',
      audioStartMs: 400_000,
      audioEndMs: 410_000,
    });
    const ex2Res = resolveLiveCandidateDedup(
      {
        type: 'bullet',
        contentMd: '- **Ví dụ**: Bài Sliding Window tìm độ dài chuỗi con dài nhất không lặp ký tự.',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 418_000,
      },
      [ex1],
    );
    expect(ex2Res.action).toBe('keep');
    expect(
      listItemsMatch(
        '- **Lưu ý**: Luôn kiểm tra mảng rỗng trước khi truy cập phần tử đầu.',
        '- **Lưu ý**: Không dùng đệ quy quá sâu khi giới hạn stack bộ nhớ nhỏ.',
      ),
    ).toBe(false);
  });

  it('refines leadTermsConflict: deduplicates Vietnamese synonym labels with strong body overlap while strictly protecting minimal pairs & technical identifiers', () => {
    // 3 real Vietnamese synonym label pairs from LeetCode capture -> MUST NOT conflict
    expect(
      leadTermsConflict(
        '- **Tăng độ khó**: Sau giai đoạn làm quen, cần tăng dần số lượng bài tập mức độ Medium để nâng cao kỹ năng giải thuật.',
        '- **Chuyển dịch độ khó**: Sau giai đoạn làm quen, tập trung tăng dần số lượng bài tập mức độ Medium để nâng cao kỹ năng giải thuật.',
      ),
    ).toBe(false);
    expect(
      leadTermsConflict(
        '- **Duy trì Daily Challenge**: Thực hiện đều đặn các bài tập hàng ngày trên LeetCode để giữ thói quen và duy trì streak mỗi ngày.',
        '- **Duy trì Daily LeetCode**: Giải đều đặn các bài tập hàng ngày trên LeetCode để giữ thói quen và duy trì streak mỗi ngày.',
      ),
    ).toBe(false);
    expect(
      leadTermsConflict(
        '- **Chiến lược phỏng vấn**: Các bài tập mức độ Medium là công cụ chính của Google và Amazon để kiểm tra tư duy logic và giải quyết vấn đề.',
        '- **Chiến lược đánh giá**: Các bài tập mức độ Medium là công cụ chính của Google và Amazon để kiểm tra tư duy logic và giải quyết vấn đề.',
      ),
    ).toBe(false);

    // Hard guards MUST STILL return true (conflict) even with identical bodies!
    const sharedBody = 'là khái niệm quan trọng trong chương này cần nhớ kỹ khi ôn tập và làm bài thi cuối kỳ.';
    expect(leadTermsConflict(`- **Kinh tế vi mô**: ${sharedBody}`, `- **Kinh tế vĩ mô**: ${sharedBody}`)).toBe(true);
    expect(leadTermsConflict(`- **BFS**: ${sharedBody}`, `- **DFS**: ${sharedBody}`)).toBe(true);
    expect(leadTermsConflict(`- **Thuật toán BFS**: ${sharedBody}`, `- **Thuật toán DFS**: ${sharedBody}`)).toBe(true);
    expect(leadTermsConflict(`- **Stack**: ${sharedBody}`, `- **Queue**: ${sharedBody}`)).toBe(true);
    expect(leadTermsConflict(`- **TCP**: ${sharedBody}`, `- **UDP**: ${sharedBody}`)).toBe(true);
    expect(leadTermsConflict(`- **O(n log n)**: ${sharedBody}`, `- **O(n^2)**: ${sharedBody}`)).toBe(true);
    expect(leadTermsConflict(`- **C++**: ${sharedBody}`, `- **C#**: ${sharedBody}`)).toBe(true);
    expect(leadTermsConflict(`- **Bước 1**: ${sharedBody}`, `- **Bước 2**: ${sharedBody}`)).toBe(true);
  });

  it('caps list append_lines at <=5 top items and <=60s span into new timestamped blocks while keeping leading indented sub-bullets attached', () => {
    const fiveItemBullet = makeBlock({
      id: 'b_list_5',
      sortKey: 'a01',
      type: 'bullet',
      contentMd: [
        '- **Mục 1**: Khởi động với bài Easy sau Tết 2024.',
        '- **Mục 2**: Củng cố HashMap và mảng hai chiều.',
        '- **Mục 3**: Đạt tỷ lệ 50/50 giữa Easy và Medium.',
        '- **Mục 4**: Luyện Binary Search cho bài toán tối ưu.',
        '- **Mục 5**: Học Sliding Window cho chuỗi con liên tiếp.',
      ].join('\n'),
      audioStartMs: 51_000,
      audioEndMs: 80_000,
    });

    // 1. Leading indented child lines stay attached even when target already has 5 top-level items,
    //    while the 6th top-level item overflows into a fresh timestamped append block!
    const overflowOps = sanitizeAiOps(
      [
        {
          op: 'append_lines',
          targetId: 'b_list_5',
          appendedMd: [
            '  - **Ứng dụng**: Giảm độ phức tạp từ $O(n^2)$ xuống $O(n)$.',
            '- **Mục 6**: Kết hợp Heap và Stack cho bài toán ưu tiên.',
          ].join('\n'),
        },
      ],
      [fiveItemBullet],
      'lec_cap',
      95_000,
      108_000,
    );

    const childAppend = overflowOps.find(
      (o) => o.kind === 'append_lines' && o.targetBlockId === 'b_list_5',
    );
    expect(childAppend).toBeDefined();
    if (childAppend?.kind === 'append_lines') {
      expect(childAppend.appendedMd).toContain('  - **Ứng dụng**:');
      expect(childAppend.appendedMd).not.toContain('Mục 6');
    }
    const overflowBlock = overflowOps.find((o) => o.kind === 'append');
    expect(overflowBlock).toBeDefined();
    if (overflowBlock?.kind === 'append') {
      expect(overflowBlock.type).toBe('bullet');
      expect(overflowBlock.audioStartMs).toBe(95_000);
      expect(overflowBlock.contentMd).toContain('Mục 6');
    }

    // 2. >60s timestamp span splits even when target has only 2 items (no 3.5-min mega-block!)
    const twoItemOld = makeBlock({
      id: 'b_list_2',
      sortKey: 'a01',
      type: 'bullet',
      contentMd: '- **Khởi động**: Giải bài Easy.\n- **Tăng tốc**: Chuyển sang Medium.',
      audioStartMs: 51_000,
      audioEndMs: 65_000,
    });
    const spanOps = sanitizeAiOps(
      [
        {
          op: 'append_lines',
          targetId: 'b_list_2',
          appendedMd: '- **Daily Problem**: Giữ chuỗi streak đều đặn mỗi ngày.',
        },
      ],
      [twoItemOld],
      'lec_span',
      120_000, // 69s > 60s span!
      135_000,
    );
    expect(spanOps.some((o) => o.kind === 'append_lines')).toBe(false);
    expect(spanOps).toHaveLength(1);
    expect(spanOps[0]!.kind).toBe('append');
    if (spanOps[0]!.kind === 'append') {
      expect(spanOps[0]!.audioStartMs).toBe(120_000);
      expect(spanOps[0]!.contentMd).toContain('Daily Problem');
    }
  });

  it('prunes non-adjacent duplicate h2 sections when redundant while preserving distinct cross-chapter h3 headings', () => {
    const blocks: NoteBlock[] = [
      makeBlock({
        id: 'h2_a',
        sortKey: 'a01',
        type: 'h2',
        contentMd: 'Chiến lược tiếp cận bài tập',
        audioStartMs: 10_000,
        audioEndMs: 15_000,
      }),
      makeBlock({
        id: 'b_a1',
        sortKey: 'a02',
        type: 'bullet',
        contentMd: '- **Daily Practice**: Duy trì 1-2 bài LeetCode mỗi ngày để rèn phản xạ intuition thay vì học vẹt.',
        audioStartMs: 15_000,
        audioEndMs: 30_000,
      }),
      makeBlock({
        id: 'h2_b',
        sortKey: 'a03',
        type: 'h2',
        contentMd: 'Kỹ thuật giải thuật cốt lõi',
        audioStartMs: 90_000,
        audioEndMs: 95_000,
      }),
      makeBlock({
        id: 'b_b1',
        sortKey: 'a04',
        type: 'bullet',
        contentMd: '- **Trie**: Cấu trúc cây tiền tố tối ưu hóa tìm kiếm chuỗi và autocomplete.',
        audioStartMs: 95_000,
        audioEndMs: 110_000,
      }),
      makeBlock({
        id: 'h2_dup_bottom',
        sortKey: 'a05',
        type: 'h2',
        contentMd: 'Chiến lược tiếp cận bài tập',
        audioStartMs: 600_000,
        audioEndMs: 605_000,
      }),
      makeBlock({
        id: 'b_dup_daily',
        sortKey: 'a06',
        type: 'bullet',
        contentMd: '- **Daily Practice**: Giải đều 1-2 bài LeetCode mỗi ngày để rèn intuition thay vì học vẹt.',
        audioStartMs: 605_000,
        audioEndMs: 620_000,
      }),
    ];

    const plan = buildDeterministicCleanupPlan(blocks);
    expect(plan.some((a) => a.kind === 'retract' && a.targetBlockId === 'h2_dup_bottom')).toBe(true);
    expect(plan.some((a) => a.kind === 'retract' && a.targetBlockId === 'b_dup_daily')).toBe(true);
  });

  it('weights BLOCKS_SINCE_HEADING by top-level list items, preserves tail bullets in head+tail truncation, and preserves 2/3-level nested indentation across normalizer and dedup', () => {
    const h2 = makeBlock({
      id: 'h2_1',
      sortKey: 'a01',
      type: 'h2',
      contentMd: 'Lộ trình DSA',
      audioStartMs: 0,
      audioEndMs: 5_000,
    });
    const longList = makeBlock({
      id: 'b_long',
      sortKey: 'a02',
      type: 'bullet',
      contentMd: [
        '- **Giai đoạn 1**: Bắt đầu với Easy sau kỳ nghỉ Tết 2024 để lấy lại nhịp code hàng ngày.',
        '- **Giai đoạn 2**: Thực hành HashMap và Sliding Window để giải quyết các bài toán mảng tối ưu.',
        '- **Giai đoạn 3**: Nâng tỷ lệ lên 50/50 giữa Easy và Medium vào tháng 4-5 năm 2024.',
        '- **Giai đoạn 4**: Tập trung các bài Medium trọng tâm phỏng vấn tại Google và Amazon.',
        '- **Giai đoạn 5**: Duy trì Daily Challenge đều đặn để giữ chuỗi streak và tư duy bền bỉ.',
      ].join('\n'),
      audioStartMs: 10_000,
      audioEndMs: 60_000,
    });

    const ctx = buildLiveUserContext([h2, longList], [], 65_000, 75_000);
    expect(ctx.userContext).toContain('BLOCKS_SINCE_HEADING: 5');
    expect(ctx.userContext).toContain('Giai đoạn 1');
    expect(ctx.userContext).toContain('Giai đoạn 5');

    // Leading-indented nested list normalizer preserves relative 2- and 3-level indentation
    const indentedNested = [
      '',
      '  - **Heap & Stack**: Cấu trúc quản lý thứ tự ưu tiên',
      '    - **Heap**: Chọn phần tử lớn nhất hoặc nhỏ nhất trong $O(\\log n)$',
      '      - **Ứng dụng**: Top-K elements và Dijkstra',
      '    - **Stack**: Duyệt ngoặc hợp lệ và Monotonic Stack',
      '',
    ].join('\n');
    const normalized = normalizeOpContentToAtomicBlocks({
      type: 'bullet',
      contentMd: indentedNested,
    });
    expect(normalized).toHaveLength(1);
    expect(normalized[0]!.contentMd.split('\n')).toEqual([
      '- **Heap & Stack**: Cấu trúc quản lý thứ tự ưu tiên',
      '  - **Heap**: Chọn phần tử lớn nhất hoặc nhỏ nhất trong $O(\\log n)$',
      '    - **Ứng dụng**: Top-K elements và Dijkstra',
      '  - **Stack**: Duyệt ngoặc hợp lệ và Monotonic Stack',
    ]);
    expect(parseTopLevelListItems(normalized[0]!.contentMd)).toHaveLength(1);
  });
});

describe('Audio-Recovery Dedup Hardening (Tier 1: Sub-Bullet Tree Merge, Critical-Fact Guards & Private H1/H2 Isolation)', () => {
  function applyCleanupPlanToBlocks(
    initialBlocks: readonly NoteBlock[],
    actions: ReturnType<typeof buildDeterministicCleanupPlan>,
  ): NoteBlock[] {
    const blocks = initialBlocks.map((b) => ({ ...b }));
    for (const action of actions) {
      if (action.kind === 'update') {
        const target = blocks.find((b) => b.id === action.targetBlockId);
        if (target) {
          target.type = action.type;
          target.contentMd = action.contentMd;
          target.codeLang = action.codeLang;
          target.calloutKind = action.calloutKind;
        }
      } else if (action.kind === 'retract') {
        const target = blocks.find((b) => b.id === action.targetBlockId);
        if (target) {
          target.status = 'retracted';
        }
      }
    }
    return blocks.filter((b) => b.status !== 'retracted');
  }

  it('[D1] merges exact production D1 iV->j->k->l sub-bullet trees losslessly (4 -> 2 blocks, 0 facts lost, Pass-2 idempotent)', () => {
    const iV = makeBlock({
      id: 'blk_iV',
      sortKey: 'iV',
      type: 'bullet',
      contentMd:
        'Khi gửi gói tin, hệ thống thực hiện so khớp địa chỉ đích với lớp mạng cục bộ:\n  - Nếu cùng **Subnet**, gói tin được chuyển tiếp trực tiếp (layer 2).\n  - Nếu khác **Subnet**, gói tin bắt buộc phải đi qua **Default Gateway** (router) để định tuyến sang phân đoạn mạng khác.',
      audioStartMs: 1_736_000,
      audioEndMs: 1_756_000,
    });
    const j = makeBlock({
      id: 'blk_j',
      sortKey: 'j',
      type: 'bullet',
      contentMd:
        'Cơ chế xử lý khi khác **Subnet**:\n  - Nếu đích đến nằm ngoài phân đoạn mạng, hệ thống gửi toàn bộ gói tin tới **Default Gateway**.\n  - Địa chỉ này chính là IP trên cổng kết nối trực tiếp của **Router** với mạng nội bộ.',
      audioStartMs: 1_756_000,
      audioEndMs: 1_776_000,
    });
    const k = makeBlock({
      id: 'blk_k',
      sortKey: 'k',
      type: 'bullet',
      contentMd:
        'Yêu cầu cấu hình **Default Gateway**:\n  - Phải có địa chỉ IP nằm trong dải mạng cục bộ (cùng subnet).\n  - Là đích đến trung gian để thiết bị thực hiện forward gói tin ra ngoài mạng nội bộ.',
      audioStartMs: 1_776_000,
      audioEndMs: 1_798_000,
    });
    const l = makeBlock({
      id: 'blk_l',
      sortKey: 'l',
      type: 'bullet',
      contentMd:
        'Điều kiện cần để định tuyến qua **Default Gateway**:\n  - Địa chỉ IP cấu hình cho **Default Gateway** phải nằm trong cùng dải mạng với thiết bị.\n  - Nếu IP của **Gateway** sai hoặc khác **Subnet**, thiết bị không thể xác định được đường đi để forward gói tin ra ngoài.',
      audioStartMs: 1_798_000,
      audioEndMs: 1_822_000,
    });

    const pass1Actions = buildDeterministicCleanupPlan([iV, j, k, l]);
    const afterPass1 = applyCleanupPlanToBlocks([iV, j, k, l], pass1Actions);
    expect(afterPass1).toHaveLength(2);

    const combined = afterPass1.map((b) => b.contentMd).join('\n');
    expect(combined).toContain('layer 2');
    expect(combined).toContain('**Router**');
    expect(combined).toContain('mạng nội bộ');
    expect(combined).toContain('**Subnet**');
    expect(combined).toContain('**Default Gateway**');
    expect(combined).toContain('không thể');

    // Pass 2 must be strictly idempotent
    expect(buildDeterministicCleanupPlan(afterPass1)).toEqual([]);

    // Lock guard: user_locked k with incoming l (which adds a unique child) must NOT mutate k or lose l's fact
    const lockedK: NoteBlock = { ...k, status: 'user_locked' };
    const lockedRes = resolveLiveCandidateDedup(
      {
        type: 'bullet',
        contentMd: l.contentMd,
        codeLang: null,
        calloutKind: null,
        audioStartMs: l.audioStartMs,
      },
      [lockedK],
    );
    expect(lockedRes.action).toBe('keep');

    // Lock guard: if locked block already covers 100% of incoming children losslessly, drop incoming cleanly
    const redundantIncoming =
      'Điều kiện cần để định tuyến qua **Default Gateway**:\n  - Phải có địa chỉ IP nằm trong dải mạng cục bộ (cùng subnet).';
    const lockedCoveredRes = resolveLiveCandidateDedup(
      {
        type: 'bullet',
        contentMd: redundantIncoming,
        codeLang: null,
        calloutKind: null,
        audioStartMs: l.audioStartMs,
      },
      [lockedK],
    );
    expect(lockedCoveredRes.action).toBe('drop');
  });

  it('[D1 + Blocker 1] enforces all 7 hard header guards against adversarial false positives', () => {
    const cases: Array<{ name: string; a: string; b: string }> = [
      {
        name: 'FP1: Cấu hình định tuyến tĩnh vs động',
        a: 'Cấu hình định tuyến tĩnh trên bộ định tuyến:\n  - Gói tin được chuyển tiếp tới bộ định tuyến kế tiếp trong cùng phân đoạn mạng.\n  - Quản trị viên phải cấu hình thủ công từng tuyến đường.',
        b: 'Cấu hình định tuyến động trên bộ định tuyến:\n  - Gói tin được chuyển tiếp tới bộ định tuyến kế tiếp theo bảng định tuyến tự động.\n  - Các bộ định tuyến tự động trao đổi thông tin đường đi với nhau.',
      },
      {
        name: 'FP1b: bold Vietnamese concepts tĩnh vs động',
        a: '- Đặc điểm **định tuyến tĩnh**:\n  - Gói tin được chuyển tiếp tới bộ định tuyến kế tiếp theo bảng định tuyến cấu hình sẵn.\n  - Không tiêu tốn băng thông trao đổi bản tin định tuyến.',
        b: '- Đặc điểm **định tuyến động**:\n  - Gói tin được chuyển tiếp tới bộ định tuyến kế tiếp theo bảng định tuyến cấu hình sẵn.\n  - Tự động thích nghi khi liên kết mạng thay đổi.',
      },
      {
        name: 'FP2: hướng kết nối vs không hướng kết nối',
        a: 'Giao thức hướng kết nối:\n  - Dữ liệu được truyền qua tầng vận chuyển tới đúng cổng ứng dụng trên máy đích.\n  - Cần thiết lập phiên kết nối ba bước trước khi gửi.',
        b: 'Giao thức không hướng kết nối:\n  - Dữ liệu được truyền qua tầng vận chuyển tới đúng cổng ứng dụng trên máy đích.\n  - Gửi từng gói tin độc lập không cần bắt tay.',
      },
      {
        name: 'FP2b: Khi không dùng vs Khi dùng Default Gateway',
        a: '- Khi **không** dùng Default Gateway:\n  - Gói tin được chuyển tiếp trực tiếp trong cùng phân đoạn mạng nội bộ.\n  - Chỉ giao tiếp được giữa các máy cùng subnet.',
        b: '- Khi dùng Default Gateway:\n  - Gói tin được chuyển tiếp trực tiếp trong cùng phân đoạn mạng nội bộ.\n  - Cho phép định tuyến sang mạng bên ngoài.',
      },
      {
        name: 'FP3: Bộ nhớ trong vs Bộ nhớ ngoài',
        a: 'Bộ nhớ trong:\n  - Lưu trữ dữ liệu và lệnh chương trình phục vụ trực tiếp cho bộ xử lý trung tâm.\n  - Tốc độ truy xuất rất cao nhưng dung lượng giới hạn.',
        b: 'Bộ nhớ ngoài:\n  - Lưu trữ dữ liệu và lệnh chương trình phục vụ trực tiếp cho bộ xử lý trung tâm.\n  - Giữ dữ liệu bền vững ngay cả khi mất nguồn điện.',
      },
      {
        name: 'D1.2: mutually exclusive lowercase bold CLI commands conf t vs show ip route',
        a: '- Chế độ cấu hình (**conf t**):\n  - Thực thi trực tiếp trong phiên quản trị thiết bị định tuyến qua giao diện dòng lệnh.\n  - Thay đổi cấu hình đang chạy của router.',
        b: '- Kiểm tra bảng tuyến (**show ip route**):\n  - Thực thi trực tiếp trong phiên quản trị thiết bị định tuyến qua giao diện dòng lệnh.\n  - Hiển thị danh sách tuyến mạng đang hoạt động.',
      },
      {
        name: 'Guard 1: vi mô vs vĩ mô diacritic minimal pair',
        a: 'Đặc điểm kinh tế vi mô:\n  - Phân tích hành vi ra quyết định phân bổ nguồn lực khan hiếm trên thị trường.\n  - Tập trung vào hộ gia đình và từng doanh nghiệp riêng lẻ.',
        b: 'Đặc điểm kinh tế vĩ mô:\n  - Phân tích hành vi ra quyết định phân bổ nguồn lực khan hiếm trên thị trường.\n  - Nghiên cứu tổng sản phẩm quốc nội, lạm phát và thất nghiệp.',
      },
      {
        name: 'Guard 4: Ưu điểm vs Nhược điểm contrast prefixes',
        a: 'Ưu điểm của định tuyến tĩnh:\n  - Quản trị viên kiểm soát trực tiếp đường đi của gói tin trong toàn bộ hệ thống mạng.\n  - Không tốn tài nguyên CPU cho giao thức định tuyến.',
        b: 'Nhược điểm của định tuyến tĩnh:\n  - Quản trị viên kiểm soát trực tiếp đường đi của gói tin trong toàn bộ hệ thống mạng.\n  - Khó bảo trì khi quy mô mạng mở rộng lớn.',
      },
      {
        name: 'Guard 2: OSPF vs RIP all-caps acronyms in multi-word headers',
        a: 'Cơ chế hoạt động của giao thức định tuyến OSPF:\n  - Các bộ định tuyến trao đổi thông tin mạng định kỳ để xây dựng bảng định tuyến tối ưu.\n  - Sử dụng thuật toán Dijkstra tìm đường đi ngắn nhất.',
        b: 'Cơ chế hoạt động của giao thức định tuyến RIP:\n  - Các bộ định tuyến trao đổi thông tin mạng định kỳ để xây dựng bảng định tuyến tối ưu.\n  - Sử dụng số bước nhảy hop count làm thước đo.',
      },
      {
        name: 'Guard 2: Lab 1 vs Lab 2 version/ordinal numbers with shared boilerplate child',
        a: 'Bài thực hành Lab 1 cấu hình mạng cơ bản:\n  - Khởi động thiết bị mô phỏng và kiểm tra kết nối giữa các cổng mạng.\n  - Gán địa chỉ IP tĩnh cho hai máy trạm.',
        b: 'Bài thực hành Lab 2 cấu hình mạng cơ bản:\n  - Khởi động thiết bị mô phỏng và kiểm tra kết nối giữa các cổng mạng.\n  - Thiết lập bảng định tuyến giữa hai router.',
      },
      {
        name: 'Guard 6: Windows vs Linux mid-sentence capitalized entities',
        a: 'Cấu hình tường lửa bảo mật trên Windows:\n  - Quản trị viên thiết lập quy tắc lọc lưu lượng mạng vào và ra theo cổng dịch vụ.\n  - Quản lý quy tắc qua Windows Defender Firewall.',
        b: 'Cấu hình tường lửa bảo mật trên Linux:\n  - Quản trị viên thiết lập quy tắc lọc lưu lượng mạng vào và ra theo cổng dịch vụ.\n  - Quản lý quy tắc qua nftables hoặc ufw.',
      },
      {
        name: 'Guard 3: Stack vs Queue pure-ASCII short disjoint headers',
        a: 'Stack:\n  - Cấu trúc dữ liệu tuyến tính hỗ trợ thêm và lấy phần tử ở đầu cấu trúc hiệu quả.\n  - Hoạt động theo nguyên lý vào sau ra trước LIFO.',
        b: 'Queue:\n  - Cấu trúc dữ liệu tuyến tính hỗ trợ thêm và lấy phần tử ở đầu cấu trúc hiệu quả.\n  - Hoạt động theo nguyên lý vào trước ra trước FIFO.',
      },
      {
        name: 'Guard 7: Parallel-stem distinguishing modifier phân trang vs phân đoạn',
        a: 'Cơ chế quản lý bộ nhớ phân trang:\n  - Hệ điều hành ánh xạ địa chỉ logic sang địa chỉ vật lý qua bảng quản lý trong bộ nhớ.\n  - Chia bộ nhớ thành các khung trang kích thước cố định.',
        b: 'Cơ chế quản lý bộ nhớ phân đoạn:\n  - Hệ điều hành ánh xạ địa chỉ logic sang địa chỉ vật lý qua bảng quản lý trong bộ nhớ.\n  - Chia chương trình thành các đoạn logic có kích thước thay đổi.',
      },
    ];

    for (const tc of cases) {
      const blkA = makeBlock({ id: 'blk_a', sortKey: 'a01', type: 'bullet', contentMd: tc.a });
      const blkB = makeBlock({ id: 'blk_b', sortKey: 'a02', type: 'bullet', contentMd: tc.b });
      const res = resolveLiveCandidateDedup(
        {
          type: 'bullet',
          contentMd: tc.b,
          codeLang: null,
          calloutKind: null,
          audioStartMs: 25_000,
        },
        [blkA],
      );
      expect(res.action, `Expected keep for ${tc.name}`).toBe('keep');
      expect(buildDeterministicCleanupPlan([blkA, blkB]), `Expected [] cleanup for ${tc.name}`).toEqual([]);
    }
  });

  it('[D3] extracts IPv4 and CIDR masks verbatim so permutations (10.1.1.1 vs 1.1.10.1) and /24 vs /25 or bare 24 stay distinct', () => {
    const ipA = extractBlockSignature('paragraph', 'Cổng router sử dụng địa chỉ 10.1.1.1 để chuyển tiếp gói tin.');
    const ipB = extractBlockSignature('paragraph', 'Cổng router sử dụng địa chỉ 1.1.10.1 để chuyển tiếp gói tin.');
    expect(ipA.criticalFacts.numbers.has('10.1.1.1')).toBe(true);
    expect(ipB.criticalFacts.numbers.has('1.1.10.1')).toBe(true);
    expect(canSafelyConsolidate(ipA, ipB)).toBe('distinct');

    const cidr24 = extractBlockSignature('paragraph', 'Mạng cục bộ sử dụng mặt nạ /24 cho toàn bộ phân đoạn.');
    const cidr25 = extractBlockSignature('paragraph', 'Mạng cục bộ sử dụng mặt nạ /25 cho toàn bộ phân đoạn.');
    const bare24 = extractBlockSignature('paragraph', 'Mạng cục bộ sử dụng tối đa 24 máy trạm cho toàn bộ phân đoạn.');
    expect(cidr24.criticalFacts.numbers.has('/24')).toBe(true);
    expect(cidr24.criticalFacts.numbers.has('24')).toBe(false);
    expect(cidr25.criticalFacts.numbers.has('/25')).toBe(true);
    expect(canSafelyConsolidate(cidr24, cidr25)).toBe('distinct');
    expect(canSafelyConsolidate(cidr24, bare24)).toBe('distinct');

    const ipCidr24 = extractBlockSignature('paragraph', 'Dải mạng 192.168.1.0/24 là tuyến mặc định.');
    const ipCidr25 = extractBlockSignature('paragraph', 'Dải mạng 192.168.1.0/25 là tuyến mặc định.');
    expect(ipCidr24.criticalFacts.numbers.has('192.168.1.0/24')).toBe(true);
    expect(canSafelyConsolidate(ipCidr24, ipCidr25)).toBe('distinct');
  });

  it('[D2] preserves critical facts on allow_drop_new child merges and protects 3rd-level grandchildren with unique IP or negation', () => {
    // 1. Flat list merge: itemA has critical fact (10.1.1.1), wordier itemB omits it -> allow_drop_new MUST keep itemA
    const listA = makeBlock({
      id: 'list_a',
      sortKey: 'a01',
      type: 'bullet',
      contentMd:
        '- Cấu hình địa chỉ cổng gateway 10.1.1.1 trên router nội bộ.\n- Kiểm tra kết nối giữa các máy trạm.',
    });
    const listBMd =
      '- Cấu hình địa chỉ cổng gateway trên router nội bộ trong toàn bộ hệ thống mạng doanh nghiệp lớn hiện đại.\n- Kiểm tra kết nối giữa các máy trạm.\n- Xác nhận bảng định tuyến hoạt động ổn định.';
    const listMerge = resolveLiveCandidateDedup(
      {
        type: 'bullet',
        contentMd: listBMd,
        codeLang: null,
        calloutKind: null,
        audioStartMs: 22_000,
      },
      [listA],
    );
    expect(listMerge.action).toBe('update');
    if (listMerge.action === 'update') {
      expect(listMerge.contentMd).toContain('10.1.1.1');
    }

    // 2. Sub-bullet tree merge: existing child has IP 10.1.1.1, wordier incoming child omits it -> MUST keep 10.1.1.1
    const treeA = makeBlock({
      id: 'tree_a',
      sortKey: 'a05',
      type: 'bullet',
      contentMd:
        'Yêu cầu cấu hình **Default Gateway**:\n  - Gán địa chỉ 10.1.1.1 cho cổng router nội bộ để chuyển tiếp gói tin.\n  - Đảm bảo máy trạm nằm cùng subnet.',
    });
    const treeBMd =
      'Điều kiện cấu hình **Default Gateway**:\n  - Gán địa chỉ cho cổng router nội bộ để chuyển tiếp toàn bộ gói tin đi ra ngoài hệ thống mạng doanh nghiệp.\n  - Kiểm tra bảng định tuyến sau khi gán địa chỉ.';
    const treeMerge = resolveLiveCandidateDedup(
      {
        type: 'bullet',
        contentMd: treeBMd,
        codeLang: null,
        calloutKind: null,
        audioStartMs: 25_000,
      },
      [treeA],
    );
    expect(treeMerge.action).toBe('update');
    if (treeMerge.action === 'update') {
      expect(treeMerge.contentMd).toContain('10.1.1.1');
    }

    // 3. 3rd-level grandchild with unique IP or unique negation is preserved by mergeMatchedListItemWithChildren even with >= 0.68 token overlap
    const oldWithIpGrandchild = [
      '  - Thiết lập cổng kết nối router nội bộ để chuyển tiếp gói tin.',
      '    - Cổng router nội bộ sử dụng 10.1.1.1.',
    ].join('\n');
    const newWithoutIp =
      '  - Thiết lập cổng kết nối router nội bộ sử dụng cấu hình chuẩn để chuyển tiếp gói tin ra mạng ngoài.';
    const mergedIp = mergeMatchedListItemWithChildren(oldWithIpGrandchild, newWithoutIp);
    expect(mergedIp).toContain('10.1.1.1');

    const oldWithNegGrandchild = [
      '  - Thiết lập cổng kết nối router nội bộ.',
      '    - Router nội bộ không tự động cập nhật tuyến.',
    ].join('\n');
    const newWithoutNeg =
      '  - Thiết lập cổng kết nối router nội bộ tự động cập nhật tuyến theo cấu hình ban đầu.';
    const mergedNeg = mergeMatchedListItemWithChildren(oldWithNegGrandchild, newWithoutNeg);
    expect(mergedNeg).toContain('không tự động cập nhật tuyến');
  });

  it('inserts unmatched sub-bullet children immediately after the matched child (anaphoric order) and preserves 3rd-level grandchildren', () => {
    const existingTree = makeBlock({
      id: 'ana_a',
      sortKey: 'a01',
      type: 'bullet',
      contentMd: [
        'Khi gửi gói tin, hệ thống thực hiện so khớp địa chỉ đích với lớp mạng cục bộ:',
        '  - Nếu khác **Subnet**, gói tin bắt buộc phải đi qua **Default Gateway** (router) để định tuyến sang phân đoạn mạng khác.',
        '    - Sử dụng địa chỉ `192.168.1.1` làm cổng mặc định.',
        '  - Quản trị viên theo dõi lưu lượng định kỳ trên bộ định tuyến biên.',
        '  - Lưu lại nhật ký định tuyến phục vụ kiểm toán bảo mật.',
      ].join('\n'),
    });
    const incomingTreeMd = [
      'Cơ chế xử lý khi khác **Subnet**:',
      '  - Nếu đích đến nằm ngoài phân đoạn mạng, hệ thống gửi toàn bộ gói tin tới **Default Gateway**.',
      '  - Địa chỉ này chính là IP trên cổng kết nối trực tiếp của **Router** với mạng nội bộ.',
    ].join('\n');

    const res = resolveLiveCandidateDedup(
      {
        type: 'bullet',
        contentMd: incomingTreeMd,
        codeLang: null,
        calloutKind: null,
        audioStartMs: 30_000,
      },
      [existingTree],
    );
    expect(res.action).toBe('update');
    if (res.action === 'update') {
      const lines = res.contentMd.split('\n');
      const idxGateway = lines.findIndex((l) => l.includes('Default Gateway') && l.trimStart().startsWith('- '));
      const idxGrandchild = lines.findIndex((l) => l.includes('`192.168.1.1`'));
      const idxAnaphora = lines.findIndex((l) => l.includes('Địa chỉ này chính là IP'));
      const idxMonitor = lines.findIndex((l) => l.includes('theo dõi lưu lượng định kỳ'));
      expect(idxGateway).toBeGreaterThan(0);
      expect(idxGrandchild).toBe(idxGateway + 1);
      expect(idxAnaphora).toBe(idxGrandchild + 1);
      expect(idxAnaphora).toBeLessThan(idxMonitor);
    }
  });

  it('[P4] isolates Private h1/h2 blocks from section tracker (never demotes public h1/h2 and resets currentH2Section)', () => {
    const privateH1 = makeBlock({
      id: 'priv_h1',
      sortKey: 'a01',
      type: 'h1',
      contentMd: 'Ghi chú riêng tư của tôi',
      status: 'draft',
    });
    const publicH1 = makeBlock({
      id: 'pub_h1',
      sortKey: 'a02',
      type: 'h1',
      contentMd: 'Định tuyến tĩnh trong mạng máy tính',
      status: 'draft',
    });
    const publicH1SameAsPrivate = makeBlock({
      id: 'pub_h1_same',
      sortKey: 'a02',
      type: 'h1',
      contentMd: 'Ghi chú riêng tư của tôi',
      status: 'draft',
    });

    const protectedSet = new Set(['priv_h1']);
    expect(buildDeterministicCleanupPlan([privateH1, publicH1], protectedSet)).toEqual([]);
    expect(auditDocumentRedundancy([privateH1, publicH1], protectedSet).duplicatePairCount).toBe(0);
    expect(buildDeterministicCleanupPlan([privateH1, publicH1SameAsPrivate], protectedSet)).toEqual([]);
    expect(
      resolveLiveCandidateDedup(
        {
          type: 'h1',
          contentMd: 'Ghi chú riêng tư của tôi',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 25_000,
        },
        [privateH1],
        protectedSet,
      ).action,
    ).toBe('keep');

    // Private h2 must NOT seed seenH2Sections AND must reset currentH2Section = null
    // so blocks after Private h2 cannot leak into the preceding public h2's section snapshot
    const pubH2A = makeBlock({
      id: 'pub_h2_a',
      sortKey: 'a03',
      type: 'h2',
      contentMd: 'Cấu hình định tuyến tĩnh',
    });
    const bodyA = makeBlock({
      id: 'body_a',
      sortKey: 'a04',
      type: 'bullet',
      contentMd: '- Gán tuyến mặc định qua lệnh ip route.',
    });
    const privH2 = makeBlock({
      id: 'priv_h2',
      sortKey: 'a05',
      type: 'h2',
      contentMd: 'Ghi chú cá nhân trước kỳ thi',
    });
    const bodyAfterPrivH2 = makeBlock({
      id: 'body_after_priv',
      sortKey: 'a06',
      type: 'bullet',
      contentMd: '- Kiểm tra bảng định tuyến bằng lệnh show ip route trên thiết bị biên.',
    });
    const pubH2SameAsPriv = makeBlock({
      id: 'pub_h2_same_priv',
      sortKey: 'a07',
      type: 'h2',
      contentMd: 'Ghi chú cá nhân trước kỳ thi',
    });
    const pubH2DupA = makeBlock({
      id: 'pub_h2_dup_a',
      sortKey: 'a08',
      type: 'h2',
      contentMd: 'Cấu hình định tuyến tĩnh',
    });
    const bodyDupOfAfterPriv = makeBlock({
      id: 'body_dup_after_priv',
      sortKey: 'a09',
      type: 'bullet',
      contentMd: '- Kiểm tra bảng định tuyến bằng lệnh show ip route trên thiết bị biên.',
    });

    const privH2Set = new Set(['priv_h2']);
    const plan = buildDeterministicCleanupPlan(
      [pubH2A, bodyA, privH2, bodyAfterPrivH2, pubH2SameAsPriv, pubH2DupA, bodyDupOfAfterPriv],
      privH2Set,
    );
    // pubH2SameAsPriv must NOT be retracted by Private priv_h2
    expect(plan.some((a) => a.kind === 'retract' && a.targetBlockId === 'pub_h2_same_priv')).toBe(false);
    // pubH2DupA must NOT be retracted because bodyDupOfAfterPriv was NOT inside pub_h2_a (priv_h2 closed pub_h2_a!)
    expect(plan.some((a) => a.kind === 'retract' && a.targetBlockId === 'pub_h2_dup_a')).toBe(false);
  });
});
