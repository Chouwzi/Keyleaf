import { describe, expect, it } from 'vitest';
import { block } from './noteTestFixtures';
import { buildMeetingDigest, formatMeetingDiscussionTable } from './noteFormatting';

describe('meeting digest — edge-case guards', () => {
  it('strips bullet, star, and parenthesis-numbered list markers', () => {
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

  it('requires at least one item under a meeting heading before flagging isMeeting', () => {
    const digest = buildMeetingDigest([block('h2', 'Cần làm rõ thêm')]);
    expect(digest.isMeeting).toBe(false);
  });

  it('falls back to the block startMs when a digest line omits an inline timestamp', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Đã chốt'),
      block('bullet', '- Chốt phương án A', { startMs: 240_000 }),
    ]);

    expect(digest.sections['Đã chốt'][0]!.startMs).toBe(240_000);
  });

  it('keeps an escaped pipe inside a discussion table cell intact', () => {
    const table = formatMeetingDiscussionTable([
      block('h2', 'Thảo luận'),
      block('paragraph', '| Phương án | Ưu điểm |\n| --- | --- |\n| A | rẻ \\| nhanh |'),
    ]);

    expect(table).toBeTruthy();
    expect(table).toContain('rẻ \\| nhanh');
    expect(table!.split('\n').at(-1)).toBe('| A | rẻ \\| nhanh |  |  |');
  });
});
