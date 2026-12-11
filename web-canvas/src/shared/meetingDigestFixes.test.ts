import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import {
  buildMeetingDigest,
  formatMeetingClientEmail,
  formatMeetingDiscussionTable,
  splitDigestLine,
} from './noteFormatting';

const lecture = {
  id: 'lecture',
  courseId: 'course',
  title: 'Họp kế hoạch quý 3',
  startedAt: 1,
  endedAt: 2,
  durationMs: 1000,
  audioPath: '',
  status: 'COMPLETED' as const,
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

describe('meeting digest — heading detection', () => {
  it('recognises a heading written without a leading hash', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Đã chốt'),
      block('bullet', '- [02:00] Chốt ngân sách'),
    ]);
    expect(digest.sections['Đã chốt']).toHaveLength(1);
    expect(digest.sections['Đã chốt'][0]!.text).toBe('Chốt ngân sách');
    expect(digest.isMeeting).toBe(true);
  });

  it('accepts a trailing timestamp on the heading', () => {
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
    expect(digest.sections['Đã chốt'].map((i) => i.text)).toEqual([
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
});

describe('meeting digest — section boundaries', () => {
  it('drops prose under an unrelated heading instead of leaking it', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Đã chốt'),
      block('bullet', '- Chốt ngân sách'),
      block('h2', 'Thảo luận'),
      block('paragraph', 'Mọi người còn phân vân về chi phí'),
      block('h2', 'Còn ý kiến trái chiều'),
      block('paragraph', 'Lan chưa đồng ý với hạn chót'),
    ]);
    expect(digest.sections['Đã chốt']).toHaveLength(1);
    expect(digest.sections['Cần làm rõ thêm']).toHaveLength(0);
  });

  it('keeps that prose out of the client email', () => {
    const email = formatMeetingClientEmail(lecture, [
      block('h2', 'Đã chốt'),
      block('bullet', '- Chốt ngân sách'),
      block('h2', 'Thảo luận'),
      block('paragraph', 'Mọi người còn phân vân về chi phí'),
    ]);
    expect(email).toContain('Chốt ngân sách');
    expect(email).not.toContain('phân vân về chi phí');
  });

  it('still attributes ungrouped preamble to the open bucket', () => {
    const digest = buildMeetingDigest([
      block('paragraph', '[00:10] Mở đầu chưa phân loại'),
      block('h2', 'Đã chốt'),
      block('bullet', '- Chốt ngân sách'),
    ]);
    expect(digest.sections['Cần làm rõ thêm'].map((i) => i.text)).toEqual([
      'Mở đầu chưa phân loại',
    ]);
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
    expect(digest.isMeeting).toBe(false);
  });

  it('does not call a plain lecture a meeting', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Định nghĩa đạo hàm'),
      block('paragraph', 'Đạo hàm đo tốc độ thay đổi.'),
    ]);
    expect(digest.isMeeting).toBe(false);
    expect(digest.sections['Đã chốt']).toHaveLength(0);
  });
});

describe('meeting digest — timestamps anywhere in a line', () => {
  it('reads a timestamp in the middle and removes every one', () => {
    expect(splitDigestLine('Minh cập nhật [06:30] bản kế hoạch')).toEqual({
      text: 'Minh cập nhật bản kế hoạch',
      startMs: 390_000,
    });
  });

  it('takes the first timestamp when a line has several', () => {
    expect(splitDigestLine('[05:10] Lan gửi báo giá [00:00]')).toEqual({
      text: 'Lan gửi báo giá',
      startMs: 310_000,
    });
  });

  it('never yields a double timestamp in digest text', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Việc cần làm'),
      block('numbered', '1. Minh cập nhật bản kế hoạch [06:30]'),
    ]);
    const item = digest.sections['Việc cần làm'][0]!;
    expect(item.text).toBe('Minh cập nhật bản kế hoạch');
    expect(item.startMs).toBe(390_000);
    expect(item.text).not.toMatch(/\[\d{1,2}:\d{2}\]/);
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

  it('does not corrupt a math span that contains a pipe', () => {
    const table = formatMeetingDiscussionTable([
      block('h2', 'Thảo luận'),
      block('paragraph', '| Phương án | Ưu điểm |\n| --- | --- |\n| A | $|x| = 5$ |'),
    ]);
    expect(table).toBeTruthy();
    expect(table).toContain('$|x| = 5$');
    expect(table).not.toContain('$\\|x\\|');
  });

  it('escapes a bare pipe so columns stay intact', () => {
    const table = formatMeetingDiscussionTable([
      block('h2', 'Thảo luận'),
      block('paragraph', '| Phương án | Ưu điểm |\n| --- | --- |\n| A | rẻ | nhanh |'),
    ]);
    expect(table!.split('\n').at(-1)).toBe('| A | rẻ |  |  |');
  });
});
