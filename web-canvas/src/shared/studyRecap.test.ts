import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import { block } from './noteTestFixtures';
import {
  hasStudyRecapContent,
  parseStudyRecapFromBlocks,
  STUDY_RECAP_SECTION_TITLES,
} from './noteFormatting';

const recapNotes = (): NoteBlock[] => [
  block('h2', '## Ôn tập sau giờ giảng'),
  block('h3', '### Chưa hiểu — cần giải thích'),
  block('bullet', '- [02:15] Công thức đạo hàm hàm hợp — giải thích ngắn: ...'),
  block('bullet', '- [03:40] Ý nghĩa giá trị riêng'),
  block('h3', '### Ý dễ ra thi'),
  block('bullet', '- [05:10] Định lý cơ bản của giải tích'),
  block('h3', '### Câu hỏi cho giảng viên'),
  block('numbered', '1. Thầy có thể giải thích lại ví dụ về chuỗi hội tụ không?'),
  block('numbered', '2. Có cần học phần nhị thức Newton không?'),
];

describe('study recap — parsing the three parts out of the note', () => {
  it('reads the three sections and keeps their timestamps', () => {
    const recap = parseStudyRecapFromBlocks(recapNotes());

    expect(recap.found).toBe(true);
    expect(hasStudyRecapContent(recap)).toBe(true);
    expect(recap.missed).toHaveLength(2);
    expect(recap.missed[0]!.startMs).toBe(135_000);
    expect(recap.missed[0]!.text).toContain('Công thức đạo hàm hàm hợp');
    expect(recap.exam).toHaveLength(1);
    expect(recap.exam[0]!.text).toContain('Định lý cơ bản');
    expect(recap.questions).toHaveLength(2);
    expect(recap.questions[0]!.text).toContain('chuỗi hội tụ');
    expect(recap.questions[1]!.startMs).toBeNull();
  });

  it('returns found=false when there is no recap heading', () => {
    const recap = parseStudyRecapFromBlocks([
      block('h2', '## Đã chốt'),
      block('bullet', '- [02:00] Một điểm bất kỳ'),
    ]);

    expect(recap.found).toBe(false);
    expect(hasStudyRecapContent(recap)).toBe(false);
    expect(recap.missed).toHaveLength(0);
  });

  it('collects bookmarks and flags the needs-review ones', () => {
    const recap = parseStudyRecapFromBlocks([
      block('audio_bookmark', 'Need Review', { startMs: 10_000 }),
      block('audio_bookmark', 'Exam Hint', { startMs: 20_000 }),
      block('audio_bookmark', 'Follow-Up', { startMs: 30_000 }),
    ]);

    expect(recap.bookmarks.map((mark) => mark.needsReview)).toEqual([true, false, false]);
    expect(recap.needsReviewMarks).toHaveLength(1);
    expect(recap.needsReviewMarks[0]!.audioStartMs).toBe(10_000);
  });

  it('ignores retracted blocks and empty lines', () => {
    const recap = parseStudyRecapFromBlocks([
      block('h2', '## Ôn tập sau giờ giảng', { status: 'retracted' }),
      block('h3', '### Chưa hiểu — cần giải thích'),
      block('bullet', '-   '),
    ]);

    expect(recap.found).toBe(false);
    expect(recap.missed).toHaveLength(0);
  });

  it('only trusts section titles that come after the recap root heading', () => {
    // A lone sub-heading before the anchor must not open a section.
    const orphan = parseStudyRecapFromBlocks([
      block('h3', '### Chưa hiểu — cần giải thích'),
      block('bullet', '- [01:00] Đứng trước tiêu đề recap'),
    ]);
    expect(orphan.found).toBe(false);
    expect(orphan.missed).toHaveLength(0);

    // Once the anchor is present, the same sub-heading is read normally.
    const anchored = parseStudyRecapFromBlocks([
      block('h2', '## Ôn tập sau giờ giảng'),
      block('h3', '### Ý dễ ra thi'),
      block('bullet', '- [01:00] Điểm nhấn'),
    ]);
    expect(anchored.exam).toHaveLength(1);
    expect(STUDY_RECAP_SECTION_TITLES.root).toBe('Ôn tập sau giờ giảng');
  });
});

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
