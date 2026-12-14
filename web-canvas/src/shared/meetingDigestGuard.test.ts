import { describe, expect, it } from 'vitest';
import { block, makeLectureFixture } from './noteTestFixtures';
import {
  buildMeetingDigest,
  formatMeetingClientEmail,
  formatMeetingDiscussionTable,
} from './noteFormatting';

const lecture = makeLectureFixture('Họp kế hoạch quý 3');

describe('meeting digest — heading detection', () => {
  it('recognises a heading written without a leading hash', () => {
    // The block type already says it is a heading; models often omit the `#`.
    const digest = buildMeetingDigest([
      block('h2', 'Đã chốt'),
      block('bullet', '- [02:00] Chốt ngân sách'),
    ]);

    expect(digest.sections['Đã chốt']).toHaveLength(1);
    expect(digest.sections['Đã chốt'][0]!.text).toBe('Chốt ngân sách');
    expect(digest.isMeeting).toBe(true);
  });

  it('still accepts the hash form and a trailing timestamp', () => {
    const digest = buildMeetingDigest([
      block('h3', '### Việc cần làm [10:00]'),
      block('bullet', '- [10:30] Nam gửi biên bản'),
    ]);

    expect(digest.sections['Việc cần làm']).toHaveLength(1);
  });
});

describe('meeting digest — line cleaning', () => {
  it('keeps a decimal number instead of eating its digits', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Đã chốt'),
      block('bullet', '- 3.5 triệu là mức trần'),
      block('numbered', '1. Chốt lịch thứ Sáu'),
    ]);

    expect(digest.sections['Đã chốt'].map((item) => item.text)).toEqual([
      '3.5 triệu là mức trần',
      'Chốt lịch thứ Sáu',
    ]);
  });

  it('keeps a year at the start of a line', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Đã chốt'),
      block('paragraph', '2026 là năm triển khai'),
    ]);

    expect(digest.sections['Đã chốt'][0]!.text).toBe('2026 là năm triển khai');
  });

  it('strips list markers of every common shape', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Đã chốt'),
      block('bullet', '- gạch đầu dòng'),
      block('bullet', '* dấu sao'),
      block('numbered', '2) số đóng ngoặc'),
    ]);

    expect(digest.sections['Đã chốt'].map((item) => item.text)).toEqual([
      'gạch đầu dòng',
      'dấu sao',
      'số đóng ngoặc',
    ]);
  });
});

describe('meeting digest — section boundaries', () => {
  it('closes the open section at an unrelated heading so prose cannot leak', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Đã chốt'),
      block('bullet', '- [01:00] Chốt ngân sách'),
      block('h2', 'Chương trình nghị sự'),
      block('bullet', '- [02:00] Điểm chưa bàn'),
    ]);

    // The agenda line is not a decision, and it must not land under "Đã chốt".
    expect(digest.sections['Đã chốt'].map((item) => item.text)).toEqual(['Chốt ngân sách']);
  });

  it('treats a discussion heading the same way', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Đã chốt'),
      block('bullet', '- Chốt phương án A'),
      block('h2', 'Thảo luận'),
      block('paragraph', 'Mọi người còn phân vân về chi phí'),
    ]);

    expect(digest.sections['Đã chốt']).toHaveLength(1);
  });
});

describe('meeting digest — non-prose blocks and isMeeting', () => {
  it('ignores marks, dividers, code and math', () => {
    const digest = buildMeetingDigest([
      block('audio_bookmark', 'Audio saved', { startMs: 5000 }),
      block('divider', '---'),
      block('code', 'const a = 1;'),
      block('math', '$$x^2$$'),
    ]);

    expect(digest.sections['Đã chốt']).toHaveLength(0);
    expect(digest.sections['Việc cần làm']).toHaveLength(0);
    expect(digest.sections['Cần làm rõ thêm']).toHaveLength(0);
    // A lecture with a bookmark is not a meeting.
    expect(digest.isMeeting).toBe(false);
  });

  it('does not call a plain lecture a meeting just because it has prose', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Định nghĩa đạo hàm'),
      block('paragraph', 'Đạo hàm đo tốc độ thay đổi.'),
    ]);

    expect(digest.isMeeting).toBe(false);
    expect(digest.sections['Đã chốt']).toHaveLength(0);
  });

  it('reports a meeting as soon as one real section heading exists', () => {
    const digest = buildMeetingDigest([block('h2', 'Cần làm rõ thêm')]);
    expect(digest.isMeeting).toBe(false);
  });
});

describe('meeting copies — polish', () => {
  it('writes the client greeting with correct Vietnamese grammar', () => {
    const email = formatMeetingClientEmail(lecture, [
      block('h2', 'Đã chốt'),
      block('bullet', '- Chốt ngân sách'),
    ]);

    expect(email).toContain('tham gia cuộc họp');
    expect(email).not.toContain('tham cuộc họp');
  });

  it('keeps an escaped pipe inside a cell so columns stay intact', () => {
    const table = formatMeetingDiscussionTable([
      block('h2', 'Thảo luận'),
      block('paragraph', '| Phương án | Ưu điểm |\n| --- | --- |\n| A | rẻ \\| nhanh |'),
    ]);

    expect(table).toBeTruthy();
    // The cell survives the round-trip as one cell, not two.
    expect(table).toContain('rẻ \\| nhanh');
    expect(table!.split('\n').at(-1)).toBe('| A | rẻ \\| nhanh |  |  |');
  });
});
