// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../../bridge-client/types';
import { normalizeOpContentToAtomicBlocks } from '../../shared/markdownBlockNormalizer';
import { createLivingEditor } from '../index';
import { blockToTipTapNode, extractBlockContentMd } from './blockMapper';

function makeBlock(overrides: Partial<NoteBlock> & { type: NoteBlock['type']; contentMd: string }): NoteBlock {
  return {
    id: 'blk_nested_1',
    lectureId: 'lec_nested',
    sortKey: 'a01',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 51_000,
    audioEndMs: 90_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('Nested 2- & 3-level list indentation round-trip (markdownBlockNormalizer -> blockMapper -> TipTap)', () => {
  it('preserves 2-level and 3-level nested bullets without flattening across normalizer, TipTap DOM, and serialization', () => {
    const rawNestedBullets = [
      '',
      '  - **Heap & Stack**: Quản lý thứ tự ưu tiên',
      '    - **Heap**: Truy xuất cực trị trong $O(\\log n)$',
      '      - **Top-K**: Dùng min-heap kích thước `k`',
      '    - **Stack**: Xử lý Monotonic Stack',
      '  - **Tree**: Luyện tối thiểu 100 bài',
      '    - **Base Case**: Tạo phản xạ đệ quy tự nhiên',
      '',
    ].join('\n');

    const atomic = normalizeOpContentToAtomicBlocks({
      type: 'bullet',
      contentMd: rawNestedBullets,
    });
    expect(atomic).toHaveLength(1);
    const normalizedMd = atomic[0]!.contentMd;

    const block = makeBlock({ type: 'bullet', contentMd: normalizedMd });
    const tipTapNode = blockToTipTapNode(block);

    const editor = createLivingEditor({
      blocks: [block],
      editable: false,
      onSeekAudio: () => {},
    });
    try {
      const html = editor.getHTML();
      // Confirm 3 nested <ul> levels exist in rendered DOM
      const docEl = document.createElement('div');
      docEl.innerHTML = html;
      expect(docEl.querySelector('ul > li > ul > li > ul > li')).not.toBeNull();

      const pmNode = editor.state.schema.nodeFromJSON(tipTapNode);
      const roundTripped = extractBlockContentMd(pmNode);
      expect(roundTripped.type).toBe('bullet');
      expect(roundTripped.contentMd.split('\n')).toEqual([
        '- **Heap & Stack**: Quản lý thứ tự ưu tiên',
        '  - **Heap**: Truy xuất cực trị trong $O(\\log n)$',
        '    - **Top-K**: Dùng min-heap kích thước `k`',
        '  - **Stack**: Xử lý Monotonic Stack',
        '- **Tree**: Luyện tối thiểu 100 bài',
        '  - **Base Case**: Tạo phản xạ đệ quy tự nhiên',
      ]);
    } finally {
      editor.destroy();
    }
  });

  it('preserves 2-level and 3-level nested numbered + bullet mixed lists without flattening', () => {
    const rawNestedNumbered = [
      '1. **Khởi động**: Giải bài Easy',
      '  - Khôi phục phản xạ lập trình',
      '    - Ưu tiên mảng và chuỗi',
      '2. **Tăng tốc**: Chuyển sang tỷ lệ 50/50',
      '  1. Hoàn thành 1-2 bài Medium mỗi ngày',
      '  2. Ôn lại lỗi sai vào cuối tuần',
    ].join('\n');

    const atomic = normalizeOpContentToAtomicBlocks({
      type: 'numbered',
      contentMd: rawNestedNumbered,
    });
    expect(atomic).toHaveLength(1);

    const block = makeBlock({ id: 'blk_nested_2', type: 'numbered', contentMd: atomic[0]!.contentMd });
    const editor = createLivingEditor({
      blocks: [block],
      editable: false,
      onSeekAudio: () => {},
    });
    try {
      const docEl = document.createElement('div');
      docEl.innerHTML = editor.getHTML();
      expect(docEl.querySelector('ol > li > ul > li > ul > li')).not.toBeNull();
      expect(docEl.querySelector('ol > li > ol > li')).not.toBeNull();

      const pmNode = editor.state.doc.child(0);
      const roundTripped = extractBlockContentMd(pmNode);
      expect(roundTripped.type).toBe('numbered');
      expect(roundTripped.contentMd.split('\n')).toEqual([
        '1. **Khởi động**: Giải bài Easy',
        '  - Khôi phục phản xạ lập trình',
        '    - Ưu tiên mảng và chuỗi',
        '2. **Tăng tốc**: Chuyển sang tỷ lệ 50/50',
        '  1. Hoàn thành 1-2 bài Medium mỗi ngày',
        '  2. Ôn lại lỗi sai vào cuối tuần',
      ]);
    } finally {
      editor.destroy();
    }
  });
});
