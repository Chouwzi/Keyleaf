import { describe, expect, it } from 'vitest';
import { block } from './noteTestFixtures';
import {
  buildMeetingDigest,
  formatMeetingClientEmail,
  formatMeetingDiscussionTable,
  splitDigestLine,
} from './noteFormatting';

describe('meeting digest — prose under an unrelated heading is dropped', () => {
  it('does not put discussion prose into the open-question bucket', () => {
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
    const email = formatMeetingClientEmail(undefined, [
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

    expect(digest.sections['Cần làm rõ thêm'].map((i) => i.text)).toEqual(['Mở đầu chưa phân loại']);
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

  it('falls back to the block time when no timestamp is written', () => {
    const digest = buildMeetingDigest([
      block('h2', 'Đã chốt'),
      block('bullet', '- Chốt phương án A', { startMs: 240_000 }),
    ]);

    expect(digest.sections['Đã chốt'][0]!.startMs).toBe(240_000);
  });
});

describe('meeting discussion table — cells keep protected spans', () => {
  it('does not corrupt a math span that contains a pipe', () => {
    const table = formatMeetingDiscussionTable([
      block('h2', 'Thảo luận'),
      block('paragraph', '| Phương án | Ưu điểm |\n| --- | --- |\n| A | $|x| = 5$ |'),
    ]);

    expect(table).toBeTruthy();
    expect(table).toContain('$|x| = 5$');
    expect(table).not.toContain('$\\|x\\|');
  });

  it('still escapes a bare pipe so columns stay intact', () => {
    const table = formatMeetingDiscussionTable([
      block('h2', 'Thảo luận'),
      block('paragraph', '| Phương án | Ưu điểm |\n| --- | --- |\n| A | rẻ | nhanh |'),
    ]);

    expect(table!.split('\n').at(-1)).toBe('| A | rẻ |  |  |');
  });
});
