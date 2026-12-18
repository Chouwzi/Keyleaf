import { describe, expect, it, vi } from 'vitest';
import { FractionalIndex } from '../../shared/fractionalIndex';
import {
  applySanitizedOpsToBlocks,
  buildChapterAlignedSlices,
  buildConsolidationSystemPrompt,
  buildLiveSystemPrompt,
  buildMasterReviewSystemPrompt,
  LiveNoteSynthesisEngine,
  passesMonotonicGate,
} from './pcAiPipeline';
import { auditDocumentRedundancy } from './liveDedupEngine';
import type { AppSettings, NoteBlock, NoteSummaryStyle } from '../types';

const TEST_SETTINGS: AppSettings = {
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'test-key',
  liveModel: 'gemini-3.1-flash-lite',
  consolidatorModel: 'gemini-3.1-flash-lite',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

function makeBlock(overrides: Partial<NoteBlock> & Pick<NoteBlock, 'id' | 'sortKey'>): NoteBlock {
  return {
    lectureId: 'lec_stage3',
    type: 'bullet',
    contentMd: '- Nội dung chi tiết về thuật toán Sliding Window và Hash Map.',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 10_000,
    audioEndMs: 20_000,
    status: 'draft',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('4+1 Style Prompts, Style-Aware Monotonic Gate & Output-Cardinality-Safe Stage 3', () => {
  it('keeps prompt lengths within budget and eliminates all meta-placeholder leakage across all 5 styles', () => {
    const styles: NoteSummaryStyle[] = ['auto', 'study', 'concise', 'meeting', 'custom'];
    for (const style of styles) {
      const prefs = {
        summaryStyle: style,
        customSummaryPrompt: style === 'custom' ? 'Tập trung vào bài tập và ví dụ mẫu.' : '',
      };
      const live = buildLiveSystemPrompt('', prefs);
      const consol = buildConsolidationSystemPrompt('', prefs);
      const master = buildMasterReviewSystemPrompt('', prefs);

      // Zero leaked English placeholders or forced >=3->table rules in ANY style
      for (const prompt of [live, consol, master]) {
        expect(prompt).not.toContain('**Key Concept**');
        expect(prompt).not.toContain('  - detail');
        expect(prompt).not.toContain('Verified Answer');
        expect(prompt).not.toContain('>=3 -> table');
      }

      if (style === 'auto' || style === 'study' || style === 'concise' || style === 'custom') {
        expect(live.length).toBeLessThanOrEqual(2180);
        expect(consol.length).toBeLessThanOrEqual(3420);
        expect(master.length).toBeLessThanOrEqual(3900);
      }
    }

    // Distinct editorial contracts per style
    expect(buildMasterReviewSystemPrompt('', { summaryStyle: 'concise' })).toContain('Drop Zero-Omission');
    expect(buildMasterReviewSystemPrompt('', { summaryStyle: 'study' })).toContain('Ôn tập nhanh');
    expect(buildMasterReviewSystemPrompt('', { summaryStyle: 'meeting' })).toContain('Đã chốt');
    expect(buildMasterReviewSystemPrompt('', { summaryStyle: 'meeting' })).toContain('Cần làm rõ thêm');
  });

  it('style-aware monotonic gate allows grounded BLUF compression in concise, rejects ungrounded fluff (<40% overlap), and blocks meeting hedge violations', () => {
    const sourceBlocks: NoteBlock[] = [
      makeBlock({
        id: 'b1',
        sortKey: '0001',
        type: 'h2',
        contentMd: 'Chiến lược học thuật toán LeetCode',
        audioStartMs: 0,
      }),
      makeBlock({
        id: 'b2',
        sortKey: '0002',
        type: 'bullet',
        contentMd: '- Giải 1000 bài LeetCode ngẫu nhiên không hiệu quả bằng học 14 pattern cốt lõi.',
        audioStartMs: 10_000,
      }),
      makeBlock({
        id: 'b3',
        sortKey: '0003',
        type: 'bullet',
        contentMd: '- Ưu tiên Two Pointers, Sliding Window, BFS/DFS và Dynamic Programming.',
        audioStartMs: 25_000,
      }),
      makeBlock({
        id: 'b4',
        sortKey: '0004',
        type: 'bullet',
        contentMd: '- Dành 25 phút tự suy nghĩ trước khi xem lời giải và ghi chép lại độ phức tạp $O(n)$.',
        audioStartMs: 40_000,
      }),
    ];

    const groundedBrief: NoteBlock[] = [
      makeBlock({
        id: 'c1',
        sortKey: '0001',
        type: 'callout',
        calloutKind: 'note',
        contentMd: 'Học 14 pattern LeetCode cốt lõi (Sliding Window, Two Pointers, BFS/DFS, Dynamic Programming) hiệu quả hơn giải 1000 bài ngẫu nhiên.',
        audioStartMs: 40_000,
      }),
      makeBlock({
        id: 'c2',
        sortKey: '0002',
        type: 'bullet',
        contentMd: '- Tự suy nghĩ 25 phút trước khi xem lời giải và phân tích độ phức tạp $O(n)$.',
        audioStartMs: 10_000,
      }),
    ];

    const ungroundedFluff: NoteBlock[] = [
      makeBlock({
        id: 'f1',
        sortKey: '0001',
        type: 'bullet',
        contentMd: '- Thời tiết hôm nay đẹp và nên trồng thêm nhiều cây xanh ngoài công viên.',
      }),
      makeBlock({
        id: 'f2',
        sortKey: '0002',
        type: 'bullet',
        contentMd: '- Du lịch biển mùa hè giúp giảm căng thẳng và tăng sức khỏe tinh thần.',
      }),
    ];

    const beforeAudit = auditDocumentRedundancy(sourceBlocks, undefined, { style: 'concise' });
    const groundedAudit = auditDocumentRedundancy(groundedBrief, undefined, { style: 'concise' });
    const fluffAudit = auditDocumentRedundancy(ungroundedFluff, undefined, { style: 'concise' });

    expect(
      passesMonotonicGate(beforeAudit, groundedAudit, {
        style: 'concise',
        beforeBlocks: sourceBlocks,
        candidateBlocks: groundedBrief,
      }),
    ).toBe(true);

    expect(
      passesMonotonicGate(beforeAudit, fluffAudit, {
        style: 'concise',
        beforeBlocks: sourceBlocks,
        candidateBlocks: ungroundedFluff,
      }),
    ).toBe(false);

    // Meeting style rejects newly introduced hedges inside "Đã chốt"
    const meetingBefore: NoteBlock[] = [
      makeBlock({ id: 'm1', sortKey: '0001', type: 'h2', contentMd: 'Đã chốt' }),
      makeBlock({ id: 'm2', sortKey: '0002', type: 'bullet', contentMd: '- Dùng PostgreSQL cho dịch vụ ghi chú.' }),
    ];
    const meetingAfterBadHedge: NoteBlock[] = [
      makeBlock({ id: 'm1', sortKey: '0001', type: 'h2', contentMd: 'Đã chốt' }),
      makeBlock({
        id: 'm2',
        sortKey: '0002',
        type: 'bullet',
        contentMd: '- Dùng PostgreSQL, để sau xem lại lịch triển khai với team.',
      }),
    ];
    expect(
      passesMonotonicGate(
        auditDocumentRedundancy(meetingBefore, undefined, { style: 'meeting' }),
        auditDocumentRedundancy(meetingAfterBadHedge, undefined, { style: 'meeting' }),
        {
          style: 'meeting',
          beforeBlocks: meetingBefore,
          candidateBlocks: meetingAfterBadHedge,
        },
      ),
    ).toBe(false);
  });

  it('uses single-pass global synthesis for concise (<=120 blocks), chapter-aligned ~30-35 windows for auto/study, and appends clean ## Ôn tập nhanh in study', async () => {
    // 1. Chapter-aligned slicing prefers H2 boundaries near 32 blocks
    const keys50 = FractionalIndex.generateEvenKeys(50);
    const chapterBlocks: NoteBlock[] = keys50.map((sortKey, idx) =>
      makeBlock({
        id: `ch_${idx}`,
        sortKey,
        type: idx === 0 || idx === 28 ? 'h2' : 'bullet',
        contentMd: idx === 0 ? 'Chương 1' : idx === 28 ? 'Chương 2' : `- Ý ${idx} về cấu trúc dữ liệu.`,
        audioStartMs: idx * 3000,
        audioEndMs: (idx + 1) * 3000,
      }),
    );
    const slices = buildChapterAlignedSlices(chapterBlocks);
    expect(slices).toHaveLength(2);
    expect(slices[0]!).toHaveLength(28);
    expect(slices[1]![0]!.id).toBe('ch_28');

    // 2. Concise style on 50 blocks runs in ONE single global call (synthesis_mode: 'global_single_pass')
    const concisePayloads: Array<{ global_session_overview?: { synthesis_mode?: string } }> = [];
    let conciseBlocks = chapterBlocks.map((b) => ({ ...b }));
    const conciseEngine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(async (_s, _sys, payloadJson: string) => {
          concisePayloads.push(JSON.parse(payloadJson));
          return { rawContent: '{"ops":[]}', latencyMs: 12 };
        }),
      },
    });
    await conciseEngine.runMasterReview({
      lectureId: 'lec_concise_global',
      lectureTitle: 'DSA Lecture',
      glossaryHint: '',
      settings: TEST_SETTINGS,
      preferences: { summaryStyle: 'concise' },
      getCurrentBlocks: () => conciseBlocks,
      commitOps: (ops) => {
        conciseBlocks = applySanitizedOpsToBlocks('lec_concise_global', conciseBlocks, 2, ops).blocks;
      },
    });
    expect(concisePayloads).toHaveLength(1);
    expect(concisePayloads[0]!.global_session_overview?.synthesis_mode).toBe('global_single_pass');

    // 3. Study style runs chapter windows + tiny 1-call trailing ## Ôn tập nhanh with standard clean Markdown (no spoilers)
    let studyBlocks: NoteBlock[] = FractionalIndex.generateEvenKeys(5).map((sortKey, idx) =>
      makeBlock({
        id: `st_${idx}`,
        sortKey,
        type: idx === 0 ? 'h2' : 'bullet',
        contentMd:
          idx === 0
            ? 'Thuật toán Sliding Window'
            : `- Bước ${idx}: duy trì cửa sổ trượt $O(n)$ với Hash Map để đếm tần suất.`,
        audioStartMs: idx * 15_000,
        audioEndMs: (idx + 1) * 15_000,
        status: 'stable',
      }),
    );
    let rev = 1;
    let callIdx = 0;
    const studyEngine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(async (_s, sysPrompt: string) => {
          callIdx += 1;
          if (sysPrompt.includes('active-recall review section')) {
            return {
              rawContent: JSON.stringify({
                ops: [
                  {
                    op: 'insert_after',
                    after_id: 'st_4',
                    temp_id: 'qr_h2',
                    type: 'h2',
                    content_md: 'Ôn tập nhanh',
                    target_status: 'stable',
                  },
                  {
                    op: 'insert_after',
                    after_id: 'qr_h2',
                    type: 'numbered',
                    content_md:
                      '1. Tại sao Sliding Window giảm độ phức tạp từ O(n^2) xuống O(n)? [00:15]\n2. Khi nào cần co con trỏ trái trong cửa sổ trượt? [00:45]',
                    target_status: 'stable',
                  },
                ],
              }),
              latencyMs: 10,
            };
          }
          return { rawContent: '{"ops":[]}', latencyMs: 10 };
        }),
      },
    });
    await studyEngine.runMasterReview({
      lectureId: 'lec_study_review',
      lectureTitle: 'Sliding Window',
      glossaryHint: '',
      settings: TEST_SETTINGS,
      preferences: { summaryStyle: 'study', noteLanguage: 'vi' },
      getCurrentBlocks: () => studyBlocks,
      commitOps: (ops) => {
        studyBlocks = applySanitizedOpsToBlocks('lec_study_review', studyBlocks, ++rev, ops).blocks;
      },
    });
    expect(callIdx).toBe(2);
    const qrHeading = studyBlocks.find((b) => b.type === 'h2' && b.contentMd === 'Ôn tập nhanh');
    expect(qrHeading).toBeDefined();
    const qrList = studyBlocks.find((b) => b.type === 'numbered' && b.contentMd.includes('[00:15]'));
    expect(qrList).toBeDefined();
    expect(qrList!.contentMd).not.toContain('<details>');
  });
});
