import { describe, expect, it } from 'vitest';
import {
  auditDocumentRedundancy,
  buildDeterministicCleanupPlan,
} from '../bridge-client/live-browser/liveDedupEngine';
import type { NoteBlock } from '../bridge-client/types';
import {
  countMetaPlaceholderLeaksInText,
  demoteDegenerateTableToBullets,
  normalizeOpContentToAtomicBlocks,
  stripMetaPlaceholderPrefixes,
} from './markdownBlockNormalizer';

function makeBlock(overrides: Partial<NoteBlock> & Pick<NoteBlock, 'id' | 'sortKey'>): NoteBlock {
  return {
    lectureId: 'lec_anti_slop',
    type: 'paragraph',
    contentMd: 'Sample content',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 1000,
    audioEndMs: 5000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('Deterministic Anti-Slop Guards', () => {
  it('strips leaked English meta-placeholder prefixes while preserving real content, indentation, and code/math fences', () => {
    const input = [
      '- **Key Concept**: Sliding Window giảm độ phức tạp từ $O(n^2)$ xuống $O(n)$.',
      '  - Detail: dùng hai con trỏ left và right.',
      '- **Verified Answer**: Chọn phương án B vì giữ thứ tự bất biến.',
      '- **Reasoning**: Hai nhánh độc lập không giao nhau.',
      '```ts',
      '// Key Concept: must stay untouched inside code fence',
      'const x = "Detail: literal";',
      '```',
      '$$',
      '\\text{Key Concept: } O(n \\log n)',
      '$$',
    ].join('\n');

    const { text, strippedCount } = stripMetaPlaceholderPrefixes(input);
    expect(strippedCount).toBe(4);
    expect(text).not.toMatch(/^\s*-\s*\*\*Key Concept\*\*/m);
    expect(text).not.toMatch(/^\s*-\s*Detail:/m);
    expect(text).not.toMatch(/Verified Answer:/);
    expect(text).not.toMatch(/Reasoning:/);
    expect(text).toContain('- Sliding Window giảm độ phức tạp từ $O(n^2)$ xuống $O(n)$.');
    expect(text).toContain('  - Dùng hai con trỏ left và right.');
    expect(text).toContain('- Chọn phương án B vì giữ thứ tự bất biến.');
    expect(text).toContain('// Key Concept: must stay untouched inside code fence');
    expect(text).toContain('\\text{Key Concept: } O(n \\log n)');
    expect(countMetaPlaceholderLeaksInText(text)).toBe(0);
  });

  it('demotes 1-row and 2-row degenerate tables to clean bullets in auto/study/concise, but preserves 2-option comparisons in meeting style', () => {
    const twoRowTable = [
      '| Phương án | Ưu điểm | Nhược điểm |',
      '| :--- | :--- | :--- |',
      '| Option A (PostgreSQL) | Giao dịch ACID mạnh | Cần cấu hình backup |',
      '| Option B (SQLite) | Cài đặt nhanh | Khó scale nhiều node |',
    ].join('\n');

    const demotedStudy = demoteDegenerateTableToBullets(twoRowTable, 'study');
    expect(demotedStudy.demoted).toBe(true);
    expect(demotedStudy.contentMd).not.toContain('| :--- |');
    expect(demotedStudy.contentMd).toContain('**Option A (PostgreSQL)**');
    expect(demotedStudy.contentMd).toContain('Giao dịch ACID mạnh');
    expect(demotedStudy.contentMd).toContain('**Option B (SQLite)**');

    const preservedMeeting = demoteDegenerateTableToBullets(twoRowTable, 'meeting');
    expect(preservedMeeting.demoted).toBe(false);
    expect(preservedMeeting.contentMd).toBe(twoRowTable);

    // 1-row tables are ALWAYS degenerate, even in meeting style
    const oneRowTable = [
      '| Khái niệm | Mô tả |',
      '| :--- | :--- |',
      '| Dynamic Programming | Lưu kết quả bài toán con để tránh tính lại |',
    ].join('\n');
    expect(demoteDegenerateTableToBullets(oneRowTable, 'meeting').demoted).toBe(true);
  });

  it('demotes wide prose-stuffed tables (>95 chars mean cell length) even when they have >=3 rows, while keeping compact >=3-row tables intact', () => {
    const longCell = 'Giải thích rất dài về cách triển khai cấu trúc dữ liệu và các trường hợp biên trong phỏng vấn thuật toán thực tế tại các công ty lớn.';
    const proseTable = [
      '| Kỹ thuật | Chi tiết triển khai |',
      '| :--- | :--- |',
      `| Two Pointers | ${longCell} |`,
      `| Sliding Window | ${longCell} |`,
      `| Binary Search | ${longCell} |`,
    ].join('\n');
    const demoted = demoteDegenerateTableToBullets(proseTable, 'study');
    expect(demoted.demoted).toBe(true);
    expect(demoted.contentMd).toContain('**Two Pointers**');

    const compactTable = [
      '| Pattern | Time | Space |',
      '| :--- | :--- | :--- |',
      '| Two Pointers | O(n) | O(1) |',
      '| Sliding Window | O(n) | O(k) |',
      '| Binary Search | O(log n) | O(1) |',
    ].join('\n');
    const kept = demoteDegenerateTableToBullets(compactTable, 'study');
    expect(kept.demoted).toBe(false);
    expect(kept.contentMd).toBe(compactTable);

    const atomicBlocks = normalizeOpContentToAtomicBlocks({
      type: 'paragraph',
      contentMd: proseTable,
      style: 'study',
      demoteDegenerateTables: true,
    });
    expect(atomicBlocks).toHaveLength(1);
    expect(atomicBlocks[0]!.type).toBe('bullet');
  });

  it('enforces callout restraint caps (<=2 in concise, <=1/H2 in study, zero adjacent same-kind) while never mutating user_locked blocks', () => {
    const blocks: NoteBlock[] = [
      makeBlock({ id: 'h1', sortKey: '0001', type: 'h1', contentMd: 'DSA Strategy' }),
      makeBlock({
        id: 'c1',
        sortKey: '0002',
        type: 'callout',
        calloutKind: 'note',
        contentMd: 'BLUF thesis: tập trung vào 14 pattern cốt lõi thay vì cày 1000 bài.',
      }),
      makeBlock({ id: 'h2_a', sortKey: '0003', type: 'h2', contentMd: 'Lộ trình học' }),
      makeBlock({
        id: 'c2',
        sortKey: '0004',
        type: 'callout',
        calloutKind: 'note',
        contentMd: 'Ghi chú phụ 1 cần hạ xuống đoạn văn.',
      }),
      makeBlock({
        id: 'c3',
        sortKey: '0005',
        type: 'callout',
        calloutKind: 'note',
        contentMd: 'Ghi chú phụ 2 liền kề cùng loại.',
      }),
      makeBlock({
        id: 'c4',
        sortKey: '0006',
        type: 'callout',
        calloutKind: 'warning',
        contentMd: 'Cảnh báo: không nhảy thẳng vào bài Hard khi chưa vững BFS/DFS.',
      }),
      makeBlock({
        id: 'c_locked',
        sortKey: '0007',
        type: 'callout',
        calloutKind: 'note',
        status: 'user_locked',
        contentMd: 'Ghi chú tay của người dùng phải giữ nguyên.',
      }),
    ];

    const plan = buildDeterministicCleanupPlan(blocks, undefined, undefined, {
      style: 'concise',
      enforceAntiSlop: true,
    });
    const demotedIds = new Set(
      plan
        .filter((a) => a.kind === 'update' && a.type === 'paragraph')
        .map((a) => (a.kind === 'update' ? a.targetBlockId : '')),
    );
    // In concise (cap 2 total): warning ('c4') and 1st note ('c1') survive; surplus generic notes ('c2', 'c3') demote; user_locked ('c_locked') untouched
    expect(demotedIds.has('c2')).toBe(true);
    expect(demotedIds.has('c3')).toBe(true);
    expect(demotedIds.has('c4')).toBe(false);
    expect(demotedIds.has('c_locked')).toBe(false);

    // Adjacent same-kind callouts inside one H2 section in study mode get deduplicated to <=1/H2
    const studyBlocks: NoteBlock[] = [
      makeBlock({ id: 'sh2', sortKey: '0001', type: 'h2', contentMd: 'Dynamic Programming' }),
      makeBlock({
        id: 'sc1',
        sortKey: '0002',
        type: 'callout',
        calloutKind: 'note',
        contentMd: 'Ghi chú chung đầu mục.',
      }),
      makeBlock({
        id: 'sc2',
        sortKey: '0003',
        type: 'callout',
        calloutKind: 'exam_tip',
        contentMd: 'Mẹo thi: vẽ bảng trạng thái trước khi tối ưu bộ nhớ.',
      }),
    ];
    const studyPlan = buildDeterministicCleanupPlan(studyBlocks, undefined, undefined, {
      style: 'study',
      enforceAntiSlop: true,
    });
    expect(
      studyPlan.some((a) => a.kind === 'update' && a.targetBlockId === 'sc1' && a.type === 'paragraph'),
    ).toBe(true);
    expect(studyPlan.some((a) => a.kind === 'update' && a.targetBlockId === 'sc2')).toBe(false);
  });

  it('tracks metaLeakageCount & meetingHedgeViolations in auditDocumentRedundancy and runs in linear time on pathological strings', () => {
    const blocks: NoteBlock[] = [
      makeBlock({ id: 'm1', sortKey: '0001', type: 'h2', contentMd: 'Đã chốt' }),
      makeBlock({
        id: 'm2',
        sortKey: '0002',
        type: 'bullet',
        contentMd: '- **Key Concept**: Để sau xem lại lịch phát hành với team QA.',
      }),
    ];
    const audit = auditDocumentRedundancy(blocks, undefined, { style: 'meeting' });
    expect(audit.metaLeakageCount).toBe(1);
    expect(audit.meetingHedgeViolations).toBe(1);

    // Pathological adversarial input for ReDoS check (SonarCloud S5852 / S8786 linear-time guarantee)
    const hostile = `${'*'.repeat(8000)} ${'a'.repeat(8000)}`;
    const t0 = performance.now();
    const res = stripMetaPlaceholderPrefixes(hostile);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(res.strippedCount).toBe(0);
  });

  it('upgrades blockquote-style warning/thesis notes into native callouts and unwraps code-wrapped GFM pipe tables', () => {
    const upgradedWarning = normalizeOpContentToAtomicBlocks({
      type: 'paragraph',
      contentMd: '> **Warning**: Quên kiểm tra `seen[ch] >= left` khiến con trỏ lùi ngược.',
      style: 'study',
      demoteDegenerateTables: true,
    });
    expect(upgradedWarning).toHaveLength(1);
    expect(upgradedWarning[0]!.type).toBe('callout');
    expect(upgradedWarning[0]!.calloutKind).toBe('warning');
    expect(upgradedWarning[0]!.contentMd).not.toMatch(/^>/);
    expect(upgradedWarning[0]!.contentMd).not.toMatch(/Warning:/i);

    const upgradedThesis = normalizeOpContentToAtomicBlocks({
      type: 'paragraph',
      contentMd: '> **Thesis**: Tập trung vào 14 pattern cốt lõi thay vì 1000 bài ngẫu nhiên.',
      style: 'concise',
      demoteDegenerateTables: true,
    });
    expect(upgradedThesis).toHaveLength(1);
    expect(upgradedThesis[0]!.type).toBe('callout');
    expect(upgradedThesis[0]!.calloutKind).toBe('note');
    expect(upgradedThesis[0]!.contentMd).not.toMatch(/Thesis:/i);

    const unwrappedTable = normalizeOpContentToAtomicBlocks({
      type: 'code',
      codeLang: null,
      contentMd: [
        '| Pattern | Time | Space |',
        '| :--- | :--- | :--- |',
        '| Sliding Window | O(n) | O(k) |',
        '| Binary Search | O(log n) | O(1) |',
        '| Heap Top-K | O(n log k) | O(k) |',
      ].join('\n'),
      style: 'concise',
      demoteDegenerateTables: true,
    });
    expect(unwrappedTable).toHaveLength(1);
    expect(unwrappedTable[0]!.type).toBe('paragraph');
    expect(unwrappedTable[0]!.contentMd).toContain('| Sliding Window |');
  });
});
