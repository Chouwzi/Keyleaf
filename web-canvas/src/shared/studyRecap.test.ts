import { describe, expect, it } from 'vitest';
import type { Lecture, NoteBlock } from '../bridge-client/types';
import {
  hasStudyRecapContent,
  parseStudyRecapFromBlocks,
  STUDY_RECAP_SECTION_TITLES,
} from './noteFormatting';

const lecture: Lecture = {
  id: 'lecture',
  courseId: 'course',
  title: 'Toán rời rạc',
  startedAt: 1,
  endedAt: 2,
  durationMs: 1000,
  audioPath: '',
  status: 'COMPLETED',
};

let seq = 0;

function block(
  type: NoteBlock['type'],
  contentMd: string,
  options: { startMs?: number; status?: NoteBlock['status'] } = {},
): NoteBlock {
  seq += 1;
  return {
    id: `b${seq}`,
    sortKey: `a${seq}`,
    lectureId: lecture.id,
    type,
    contentMd,
    status: options.status ?? 'stable',
    codeLang: null,
    calloutKind: null,
    audioStartMs: options.startMs ?? 0,
    audioEndMs: (options.startMs ?? 0) + 1000,
    supersededBy: null,
    revision: 1,
    updatedAt: 1,
  };
}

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

  it('requires section titles to come after the recap root heading', () => {
    const recap = parseStudyRecapFromBlocks([
      block('h3', '### Chưa hiểu — cần giải thích'),
      block('bullet', '- [01:00] Đứng trước tiêu đề recap'),
    ]);

    expect(recap.found).toBe(false);
    expect(recap.missed).toHaveLength(0);
  });

  it('parses heading variants with or without the trailing sub-title', () => {
    const recap = parseStudyRecapFromBlocks([
      block('h2', '## Ôn tập sau giờ giảng'),
      block('h3', '### Ý dễ ra thi'),
      block('bullet', '- [01:00] Điểm nhấn'),
    ]);

    expect(recap.exam).toHaveLength(1);
    expect(STUDY_RECAP_SECTION_TITLES.root).toBe('Ôn tập sau giờ giảng');
  });
});
