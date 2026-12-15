import { describe, expect, it } from 'vitest';
import type { Lecture, NoteBlock } from '../bridge-client/types';
import {
  buildMeetingDigest,
  formatMeetingChatRecap,
  formatMeetingClientEmail,
  formatMeetingDiscussionTable,
  formatMeetingTaskList,
  MEETING_DIGEST_HEADINGS,
} from './noteFormatting';
import { block, makeLectureFixture } from './noteTestFixtures';

const lecture: Lecture = makeLectureFixture('Họp kế hoạch quý 3');

const meetingNotes = (): NoteBlock[] => [
  block('h2', '## Đã chốt'),
  block('bullet', '- [02:15] Chốt ngân sách 120 triệu'),
  block('bullet', '- [03:40] **Giữ** lịch họp thứ Sáu'),
  block('h2', '## Việc cần làm'),
  block('bullet', '- [05:10] Lan gửi báo giá trước 20/9'),
  block('numbered', '1. Minh cập nhật bản kế hoạch [06:30]'),
  block('h2', '## Cần làm rõ thêm'),
  block('bullet', '- [08:00] "Để sau xem lại" phần nhân sự'),
  block('paragraph', '[09:15] Chưa ai nhận việc liên hệ đối tác'),
];

describe('meeting digest — separating settled work from open questions', () => {
  it('splits the note into the three sections and keeps each timestamp', () => {
    const digest = buildMeetingDigest(meetingNotes());

    expect(digest.isMeeting).toBe(true);
    expect(digest.sections['Đã chốt'].map((item) => item.text)).toEqual([
      'Chốt ngân sách 120 triệu',
      'Giữ lịch họp thứ Sáu',
    ]);
    expect(digest.sections['Đã chốt'][0]!.startMs).toBe(135_000);
    expect(digest.sections['Việc cần làm']).toHaveLength(2);
    expect(digest.sections['Cần làm rõ thêm']).toHaveLength(2);
  });

  it('treats an untagged statement as unclear rather than settled', () => {
    const digest = buildMeetingDigest([
      block('paragraph', '[01:00] Có lẽ tuần sau chốt'),
    ]);

    expect(digest.sections['Đã chốt']).toHaveLength(0);
    expect(digest.sections['Cần làm rõ thêm'][0]!.text).toBe('Có lẽ tuần sau chốt');
  });

  it('ignores retracted notes and lines with no text', () => {
    const digest = buildMeetingDigest([
      block('h2', '## Đã chốt'),
      block('bullet', '- [02:00] Đã bỏ', { status: 'retracted' }),
      block('bullet', '-   '),
    ]);

    expect(digest.sections['Đã chốt']).toHaveLength(0);
    expect(digest.isMeeting).toBe(false);
  });

  it('recognises headings that carry a timestamp or an extra level', () => {
    const digest = buildMeetingDigest([
      block('h3', '### [10:00] Việc cần làm'),
      block('bullet', '- [10:30] Nam gửi biên bản'),
    ]);

    expect(digest.sections['Việc cần làm']).toHaveLength(1);
  });

  it('falls back to the note time when a line has no timestamp of its own', () => {
    const digest = buildMeetingDigest([
      block('h2', '## Đã chốt'),
      block('bullet', '- Chốt phương án A', { startMs: 240_000 }),
    ]);

    expect(digest.sections['Đã chốt'][0]!.startMs).toBe(240_000);
  });

  it('does not turn a table inside a code block into discussion rows', () => {
    const digest = buildMeetingDigest([
      block('h2', '## Đã chốt'),
      block('code', '| a | b |\n| --- | --- |\n| 1 | 2 |'),
      block('bullet', '- Chốt phương án A'),
    ]);

    expect(digest.discussionRows).toHaveLength(0);
    expect(digest.sections['Đã chốt']).toHaveLength(1);
  });

  it('matches a heading that arrives in decomposed Vietnamese', () => {
    const decomposed = 'Đã chốt'.normalize('NFD');
    const digest = buildMeetingDigest([
      block('h2', decomposed),
      block('bullet', '- Chốt phương án A'),
    ]);

    expect(digest.sections['Đã chốt']).toHaveLength(1);
  });
});

describe('meeting digest — one-tap copies', () => {
  it('keeps the chat recap to a handful of lines', () => {
    const recap = formatMeetingChatRecap(lecture, meetingNotes());
    const lines = recap.trim().split('\n');

    expect(lines[0]).toContain('Họp kế hoạch quý 3');
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.length).toBeLessThanOrEqual(5);
    expect(recap).toContain('Đã chốt:');
    expect(recap).toContain('Chốt ngân sách 120 triệu');
    // The open question must survive the line budget.
    expect(recap).toContain('Cần làm rõ:');
    expect(recap).toContain('Để sau xem lại');
  });

  it('writes a polite client email with the agreed points only', () => {
    const email = formatMeetingClientEmail(lecture, meetingNotes());

    expect(email).toContain('Kính gửi Anh/Chị');
    expect(email).toContain('Chốt ngân sách 120 triệu');
    expect(email).toContain('Các bước tiếp theo:');
    expect(email).toContain('Trân trọng.');
    // An internal hedge must still be listed as something to confirm, not as agreed.
    expect(email).not.toContain('Đã chốt: Để sau xem lại');
  });

  it('lists the actions as a ready-to-paste checklist', () => {
    const tasks = formatMeetingTaskList(lecture, meetingNotes());

    expect(tasks).toContain('- [ ] Lan gửi báo giá trước 20/9');
    expect(tasks).toContain('- [ ] Minh cập nhật bản kế hoạch');
    expect(tasks).toContain('[05:10]');
  });

  it('says so plainly when a session has no assigned work', () => {
    const tasks = formatMeetingTaskList(lecture, [block('h2', '## Đã chốt')]);
    expect(tasks).toContain('Chưa có việc nào được phân công');
  });

  it('renders the discussion comparison table with fixed columns', () => {
    const table = formatMeetingDiscussionTable([
      block('h2', '## Thảo luận'),
      block('paragraph', '| Phương án | Ưu điểm | Nhược điểm |\n| --- | --- | --- |\n| A | Rẻ | Chậm |'),
    ]);

    expect(table).toBeTruthy();
    expect(table!).toContain('| Phương án | Ưu điểm | Nhược điểm | Kết luận |');
    expect(table!).toContain('| A | Rẻ | Chậm |');
  });

  it('reports no table when the session did not compare options', () => {
    expect(formatMeetingDiscussionTable(meetingNotes())).toBeNull();
  });

  it('names the three sections in the order a reader expects', () => {
    expect([...MEETING_DIGEST_HEADINGS]).toEqual(['Đã chốt', 'Việc cần làm', 'Cần làm rõ thêm']);
  });
});
