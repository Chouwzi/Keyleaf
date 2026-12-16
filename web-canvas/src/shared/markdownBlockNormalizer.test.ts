import { describe, expect, it } from 'vitest';
import {
  cleanHeadingTitle,
  hasUnescapedPipeOutsideInlineSpans,
  isTableDelimiterLine,
  normalizeOpContentToAtomicBlocks,
  sanitizeTableAppendLines,
} from './markdownBlockNormalizer';
import { parseMarkdownTable } from './noteFormatting';

describe('Layer 0: markdownBlockNormalizer — Atomic Block Normalization & False-Positive Guards', () => {
  it('splits 05:19 screenshot fixture (multi-### headings + numbered list + bullets in 1 paragraph) with zero literal ###', () => {
    const raw0519 = [
      '### 3 vấn đề kinh tế cơ bản',
      'Bất kỳ nền kinh tế nào cũng phải giải quyết 3 câu hỏi:',
      '1. Sản xuất cái gì? (What to produce?)',
      '2. Sản xuất như thế nào? (How to produce?)',
      '3. Sản xuất cho ai? (For whom to produce?)',
      '',
      '### Các cơ chế giải quyết',
      '- **Cơ chế mệnh lệnh:** Nhà nước quyết định toàn bộ kế hoạch sản xuất.',
      '- **Cơ chế thị trường:** Giá cả và quy luật cung cầu tự điều tiết.',
      '- **Cơ chế hỗn hợp:** Kết hợp cả thị trường và điều tiết của nhà nước.',
    ].join('\n');

    const blocks = normalizeOpContentToAtomicBlocks({
      type: 'paragraph',
      contentMd: raw0519,
    });

    expect(blocks.map((b) => b.type)).toEqual([
      'h3',
      'paragraph',
      'numbered',
      'h3',
      'bullet',
    ]);
    expect(blocks[0]!.contentMd).toBe('3 vấn đề kinh tế cơ bản');
    expect(blocks[1]!.contentMd).toBe('Bất kỳ nền kinh tế nào cũng phải giải quyết 3 câu hỏi:');
    expect(blocks[2]!.contentMd).toContain('1. Sản xuất cái gì?');
    expect(blocks[2]!.contentMd).toContain('3. Sản xuất cho ai?');
    expect(blocks[3]!.contentMd).toBe('Các cơ chế giải quyết');
    expect(blocks[4]!.contentMd).toContain('Cơ chế hỗn hợp');
    for (const b of blocks) {
      expect(b.contentMd).not.toMatch(/(?:^|\n)\s*#{1,6}\s/);
    }
  });

  it('splits 02:49 screenshot fixture (### heading + GFM pipe table + *Ví dụ:* + bullets) into valid atomic blocks with G1 paragraph table', () => {
    const raw0249 = [
      '### Kinh tế học Thực chứng vs Chuẩn tắc',
      '| Tiêu chí | Thực chứng (Positive) | Chuẩn tắc (Normative) |',
      '| :--- | :--- | :--- |',
      '| Bản chất | Mô tả khách quan thực tế | Đánh giá chủ quan nên làm gì |',
      '| Kiểm chứng | Có thể kiểm chứng bằng số liệu | Phụ thuộc hệ giá trị cá nhân |',
      '',
      '*Ví dụ:*',
      '- Lạm phát tăng 4% năm nay là thực chứng.',
      '- Nhà nước nên tăng lương tối thiểu là chuẩn tắc.',
    ].join('\n');

    const blocks = normalizeOpContentToAtomicBlocks({
      type: 'paragraph',
      contentMd: raw0249,
    });

    expect(blocks.map((b) => b.type)).toEqual(['h3', 'paragraph', 'paragraph', 'bullet']);
    expect(blocks[0]!.contentMd).toBe('Kinh tế học Thực chứng vs Chuẩn tắc');
    // G1 invariant: tables ALWAYS emit as type 'paragraph' parseable by parseMarkdownTable
    const parsedTable = parseMarkdownTable(blocks[1]!.contentMd);
    expect(parsedTable).not.toBeNull();
    expect(parsedTable!.headers).toEqual([
      'Tiêu chí',
      'Thực chứng (Positive)',
      'Chuẩn tắc (Normative)',
    ]);
    expect(parsedTable!.rows).toHaveLength(2);
    expect(blocks[2]!.contentMd).toBe('*Ví dụ:*');
    expect(blocks[3]!.contentMd).toContain('Lạm phát tăng 4%');
  });

  it('handles CRLF, leading spaces before ###, bold heading wrappers, missing outer pipes, alignments, escaped pipes, and uneven columns', () => {
    const crlfInput = [
      '   ### **Bảng so sánh độ phức tạp** ###',
      'Thuật toán | Trung bình | Xấu nhất',
      ':--- | :---: | ---:',
      'QuickSort | $O(n \\log n)$ | $O(n^2)$ | extra note',
      'MergeSort | $O(n \\log n)$',
      'Bitwise `a \\| b` | $O(1)$ | $O(1)$',
    ].join('\r\n');

    const blocks = normalizeOpContentToAtomicBlocks({
      type: 'paragraph',
      contentMd: crlfInput,
    });

    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: 'h3', contentMd: 'Bảng so sánh độ phức tạp' });
    const table = parseMarkdownTable(blocks[1]!.contentMd);
    expect(table).not.toBeNull();
    expect(table!.headers).toHaveLength(3);
    expect(table!.rows).toHaveLength(3);
    // Overflow column joined with ' / '
    expect(table!.rows[0]![2]).toBe('$O(n^2)$ / extra note');
    // Short row padded to 3 columns
    expect(table!.rows[1]).toEqual(['MergeSort', '$O(n \\log n)$', '']);
    // Escaped pipe preserved inside cell
    expect(table!.rows[2]![0]).toContain('a \\| b');
  });

  it('splits RC-12 giant multi-line headings cleanly into heading + atomic body blocks', () => {
    const giantH2 = [
      '## **Phân loại Kinh tế học**',
      '- Kinh tế vi mô nghiên cứu hành vi hộ gia đình và doanh nghiệp.',
      '- Kinh tế vĩ mô nghiên cứu lạm phát, thất nghiệp và GDP.',
    ].join('\n');

    const blocks = normalizeOpContentToAtomicBlocks({
      type: 'h2',
      contentMd: giantH2,
    });

    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: 'h2', contentMd: 'Phân loại Kinh tế học' });
    expect(blocks[1]).toMatchObject({ type: 'bullet' });
    expect(blocks[1]!.contentMd).toContain('Kinh tế vi mô');
    expect(blocks[1]!.contentMd).toContain('Kinh tế vĩ mô');
  });

  it('promotes RC-13 raw admonitions (> [!IMPORTANT] Exam Tip, {exam_tip}, {definition}) into native callouts', () => {
    const adm1 = normalizeOpContentToAtomicBlocks({
      type: 'paragraph',
      contentMd: '> [!IMPORTANT] Exam Tip\n> Phân biệt rõ **chi phí cơ hội** với chi phí kế toán.',
    });
    expect(adm1).toHaveLength(1);
    expect(adm1[0]).toMatchObject({
      type: 'callout',
      calloutKind: 'exam_tip',
      contentMd: 'Phân biệt rõ **chi phí cơ hội** với chi phí kế toán.',
    });

    const adm2 = normalizeOpContentToAtomicBlocks({
      type: 'callout',
      calloutKind: null,
      contentMd: '{exam_tip} Câu hỏi trắc nghiệm thường bẫy dấu `<=` vs `<`.',
    });
    expect(adm2).toHaveLength(1);
    expect(adm2[0]).toMatchObject({
      type: 'callout',
      calloutKind: 'exam_tip',
      contentMd: 'Câu hỏi trắc nghiệm thường bẫy dấu `<=` vs `<`.',
    });

    const adm3 = normalizeOpContentToAtomicBlocks({
      type: 'paragraph',
      contentMd: '{definition}: Độ co giãn của cầu theo giá đo mức thay đổi lượng cầu khi giá đổi 1%.',
    });
    expect(adm3).toHaveLength(1);
    expect(adm3[0]).toMatchObject({
      type: 'callout',
      calloutKind: 'definition',
    });
    expect(adm3[0]!.contentMd).not.toContain('{definition}');
  });

  it('keeps RC-11 sanitizeTableAppendLines pure: merges pipe rows, deduplicates, and routes non-pipe bullets to overflowBlocks', () => {
    const existingTable = [
      '| Ví dụ | Phân loại | Lý do |',
      '| --- | --- | --- |',
      '| Nên giảm thuế thu nhập | Chuẩn tắc | Đưa ra khuyến nghị chủ quan |',
    ].join('\n');

    const mixedAppend = [
      '| Ví dụ | Phân loại | Lý do |',
      '| --- | --- | --- |',
      '| Nên giảm thuế thu nhập | Chuẩn tắc | Đưa ra khuyến nghị chủ quan để kích thích tiêu dùng |',
      '| Lãi suất tăng làm giảm đầu tư | Thực chứng | Có thể kiểm chứng thực nghiệm |',
      '- **Ví dụ 1:** Nên giảm thuế thu nhập là nhận định chuẩn tắc.',
    ].join('\n');

    const result = sanitizeTableAppendLines(
      existingTable,
      mixedAppend,
      (a, b) => a[0]!.toLowerCase() === b[0]!.toLowerCase(),
    );

    expect(result.updatedTableMd).not.toBeNull();
    const parsed = parseMarkdownTable(result.updatedTableMd!);
    expect(parsed).not.toBeNull();
    expect(parsed!.rows).toHaveLength(2);
    // Richer cell preserved on duplicate row
    expect(parsed!.rows[0]![2]).toContain('kích thích tiêu dùng');
    expect(parsed!.rows[1]![0]).toBe('Lãi suất tăng làm giảm đầu tư');
    // Bullet line NEVER concatenated into table
    expect(result.updatedTableMd).not.toContain('Ví dụ 1');
    expect(result.overflowBlocks).toHaveLength(1);
    expect(result.overflowBlocks[0]!.type).toBe('bullet');
  });

  it('protects code comments, preprocessor directives, hex colors, URL anchors, unclosed fences, inline/math pipes, and year prose (0 false positives)', () => {
    // 1. Code block stays completely opaque
    const pythonCode = '# python comment\n# another heading-like comment\nx = a | b';
    expect(
      normalizeOpContentToAtomicBlocks({ type: 'code', codeLang: 'python', contentMd: pythonCode }),
    ).toEqual([{ type: 'code', codeLang: 'python', contentMd: pythonCode, calloutKind: null }]);

    // 2. Unclosed truncated code fence inside paragraph stays code (never split on # or |)
    const unclosedFence = [
      '```c',
      '#include <stdio.h>',
      '#!/bin/bash',
      'int x = a | b;',
      '| col1 | col2 |',
      '| --- | --- |',
    ].join('\n');
    const fencedBlocks = normalizeOpContentToAtomicBlocks({
      type: 'paragraph',
      contentMd: unclosedFence,
    });
    expect(fencedBlocks).toHaveLength(1);
    expect(fencedBlocks[0]!.type).toBe('code');
    expect(fencedBlocks[0]!.codeLang).toBe('c');

    // 3. Hex colors, hashtags, URL anchors, inline pipes, TypeScript union, math pipes
    const proseGuards = [
      'Dùng màu #ff0000 và link https://example.com#anchor để nhấn mạnh.',
      'Kiểu dữ liệu string | number hoặc toán tử a | b không phải bảng.',
      'Giá trị tuyệt đối $|x - y|$ luôn không âm.',
    ];
    for (const line of proseGuards) {
      const res = normalizeOpContentToAtomicBlocks({ type: 'paragraph', contentMd: line });
      expect(res).toHaveLength(1);
      expect(res[0]!.type).toBe('paragraph');
      expect(res[0]!.contentMd).toBe(line);
    }

    // 4. Display math block with pipes & hashes stays math
    const mathBlock = '$$\n|x - y| \\le |x| + |y|\n$$';
    const mathRes = normalizeOpContentToAtomicBlocks({ type: 'paragraph', contentMd: mathBlock });
    expect(mathRes).toHaveLength(1);
    expect(mathRes[0]!.type).toBe('math');

    // 5. Year-prefixed prose ("2024. Việt Nam...") stays paragraph, NOT numbered list!
    const yearProse = '2024. Việt Nam đạt tốc độ tăng trưởng GDP trên 7%.';
    const yearRes = normalizeOpContentToAtomicBlocks({ type: 'paragraph', contentMd: yearProse });
    expect(yearRes).toHaveLength(1);
    expect(yearRes[0]!.type).toBe('paragraph');

    // 6. Clean native nested bullet list untouched; bullet with embedded ## heading IS split
    const nestedBullet = '- Ý chính\n  - Ý phụ 1\n  - Ý phụ 2';
    expect(
      normalizeOpContentToAtomicBlocks({ type: 'bullet', contentMd: nestedBullet }),
    ).toEqual([{ type: 'bullet', contentMd: nestedBullet, codeLang: null, calloutKind: null }]);

    const dirtyBullet = '## Phần 2: Phân tích\n\n- Độ phức tạp thời gian $O(n)$.';
    const splitBullet = normalizeOpContentToAtomicBlocks({ type: 'bullet', contentMd: dirtyBullet });
    expect(splitBullet.map((b) => b.type)).toEqual(['h2', 'bullet']);
  });

  it('verifies cleanHeadingTitle, isTableDelimiterLine, and hasUnescapedPipeOutsideInlineSpans edge cases', () => {
    expect(cleanHeadingTitle('### **Chương 1** ###')).toBe('Chương 1');
    expect(cleanHeadingTitle('## C# Programming')).toBe('C# Programming');
    expect(isTableDelimiterLine('| :--- | :---: | ---: |')).toBe(true);
    expect(isTableDelimiterLine('--- | ---')).toBe(true);
    expect(isTableDelimiterLine('---')).toBe(false);
    expect(hasUnescapedPipeOutsideInlineSpans('`a | b` and $|x|$')).toBe(false);
    expect(hasUnescapedPipeOutsideInlineSpans('a \\| b')).toBe(false);
    expect(hasUnescapedPipeOutsideInlineSpans('a | b')).toBe(true);
  });
});
