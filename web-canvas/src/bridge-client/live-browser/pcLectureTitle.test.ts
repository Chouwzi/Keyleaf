import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../types';
import type { SanitizedPcOp } from './pcAiPipeline';
import {
  deriveLectureTitle,
  findHeadingTitleCandidate,
  isPlaceholderTitle,
  toPlainTitle,
} from './pcLectureTitle';

function block(overrides: Partial<NoteBlock>): NoteBlock {
  return {
    id: 'b1',
    lectureId: 'lec-1',
    sortKey: 'a0',
    type: 'paragraph',
    contentMd: '',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 0,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 0,
    ...overrides,
  };
}

function headingOp(contentMd: string, type: 'h1' | 'h2' = 'h1'): SanitizedPcOp {
  return {
    kind: 'append',
    type,
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 0,
    status: 'stable',
  };
}

describe('pcLectureTitle — placeholder detection', () => {
  it('recognizes only the generated "Session N" titles', () => {
    expect(isPlaceholderTitle('Session 1')).toBe(true);
    expect(isPlaceholderTitle('  session 42  ')).toBe(true);
    expect(isPlaceholderTitle('Session về cây nhị phân')).toBe(false);
    expect(isPlaceholderTitle('Buổi 3')).toBe(false);
  });
});

describe('pcLectureTitle — heading candidate', () => {
  it('prefers a heading already present in the notebook', () => {
    const existing = [block({ type: 'h2', contentMd: '## Cây nhị phân' })];
    expect(findHeadingTitleCandidate(existing, [headingOp('# Khác')])).toBe('## Cây nhị phân');
  });

  it('ignores retracted headings and falls back to the incoming ops', () => {
    const existing = [block({ type: 'h1', contentMd: '# Đã xoá', status: 'retracted' })];
    expect(findHeadingTitleCandidate(existing, [headingOp('## Sắp xếp nhanh', 'h2')])).toBe(
      '## Sắp xếp nhanh',
    );
  });

  it('reads headings from append, insert_after, update and replace ops', () => {
    const insert: SanitizedPcOp = {
      kind: 'insert_after',
      afterBlockId: 'b0',
      type: 'h1',
      contentMd: '# Từ insert',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 0,
      status: 'stable',
    };
    expect(findHeadingTitleCandidate([], [insert])).toBe('# Từ insert');

    const update: SanitizedPcOp = {
      kind: 'update',
      targetBlockId: 'b1',
      type: 'h1',
      contentMd: '# Từ update',
    };
    expect(findHeadingTitleCandidate([], [update])).toBe('# Từ update');

    const replace: SanitizedPcOp = {
      kind: 'replace',
      targetBlockId: 'b1',
      replacement: {
        type: 'h2',
        contentMd: '## Từ replace',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 0,
        status: 'stable',
      },
    };
    expect(findHeadingTitleCandidate([], [replace])).toBe('## Từ replace');
  });

  it('returns null when no heading exists anywhere', () => {
    const paragraphOp: SanitizedPcOp = {
      kind: 'append',
      type: 'paragraph',
      contentMd: 'đoạn văn',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 0,
      status: 'stable',
    };
    expect(findHeadingTitleCandidate([block({})], [paragraphOp])).toBeNull();
    expect(findHeadingTitleCandidate([], [])).toBeNull();
  });
});

describe('pcLectureTitle — plain title', () => {
  it('strips markdown, math delimiters and collapses whitespace', () => {
    expect(toPlainTitle('## **Cây   nhị phân**')).toBe('Cây nhị phân');
    expect(toPlainTitle('$O(n \\log n)$ và `sort`')).toBe('O(n \\log n) và sort');
    expect(toPlainTitle('### Định lý ~~cũ~~ mới')).toBe('Định lý cũ mới');
  });

  it('caps the title at 72 characters', () => {
    const long = `# ${'a'.repeat(200)}`;
    expect(toPlainTitle(long)).toHaveLength(72);
  });
});

describe('pcLectureTitle — deriveLectureTitle', () => {
  it('renames a placeholder lecture from the first heading', () => {
    expect(deriveLectureTitle('Session 3', [], [headingOp('# Đồ thị và BFS')])).toBe('Đồ thị và BFS');
  });

  it('never overwrites a title the user already has', () => {
    expect(deriveLectureTitle('Ôn tập cuối kỳ', [], [headingOp('# Khác')])).toBeNull();
  });

  it('rejects headings that are too short to be a real title', () => {
    expect(deriveLectureTitle('Session 1', [], [headingOp('# ab')])).toBeNull();
    expect(deriveLectureTitle('Session 1', [], [headingOp('# **  **')])).toBeNull();
  });

  it('returns null when the batch carries no heading at all', () => {
    expect(deriveLectureTitle('Session 1', [block({})], [])).toBeNull();
  });
});
