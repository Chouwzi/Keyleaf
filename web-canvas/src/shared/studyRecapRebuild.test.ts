import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import { makeNoteBlock } from './noteTestFixtures';
import { parseStudyRecapFromBlocks } from './noteFormatting';

const block = (type: NoteBlock['type'], contentMd: string, options?: Parameters<typeof makeNoteBlock>[2]) =>
  makeNoteBlock(type, contentMd, options);

describe('study recap — a rebuild replaces the old recap', () => {
  it('reads only the second recap when the note holds two', () => {
    const recap = parseStudyRecapFromBlocks([
      // The first recap, as a rebuild would leave it before retracting.
      block('h2', '## Ôn tập sau giờ giảng'),
      block('h3', '### Chưa hiểu — cần giải thích'),
      block('bullet', '- [01:00] Bản cũ đã lỗi thời'),
      // The fresh one.
      block('h2', '## Ôn tập sau giờ giảng'),
      block('h3', '### Chưa hiểu — cần giải thích'),
      block('bullet', '- [02:00] Bản mới đã sửa'),
    ]);

    expect(recap.found).toBe(true);
    expect(recap.missed.map((line) => line.text)).toEqual(['Bản mới đã sửa']);
  });

  it('keeps the parts of a single recap intact', () => {
    const recap = parseStudyRecapFromBlocks([
      block('h2', '## Ôn tập sau giờ giảng'),
      block('h3', '### Chưa hiểu — cần giải thích'),
      block('bullet', '- [01:00] Chỗ lỡ'),
      block('h3', '### Ý dễ ra thi'),
      block('bullet', '- [02:00] Ý thi'),
    ]);

    expect(recap.missed).toHaveLength(1);
    expect(recap.exam).toHaveLength(1);
  });
});
