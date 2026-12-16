import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import { formatLectureMarkdown, parseFormattedInlines, stripEditorOnlyTags } from './noteFormatting';

function block(overrides: Partial<NoteBlock>): NoteBlock {
  return {
    id: 'b1',
    lectureId: 'lec_1',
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
    updatedAt: 1,
    ...overrides,
  };
}

describe('note export strips editor-only styling tags', () => {
  it('removes font size, font color and drawing tags from the exported Markdown', () => {
    const markdown = formatLectureMarkdown({ title: 'Trees' } as never, [
      block({ id: 'h', type: 'h2', contentMd: '<fs-xl>Balance</fs-xl> factor' }),
      block({
        id: 'p',
        contentMd: 'Rotations keep <fc-red>height</fc-red> small <draw>M0:0L10:10</draw>',
      }),
    ]);

    expect(markdown).not.toContain('<fs-');
    expect(markdown).not.toContain('</fs-');
    expect(markdown).not.toContain('<fc-');
    expect(markdown).not.toContain('</fc-');
    expect(markdown).not.toContain('<draw>');
    // The visible text survives the tag removal.
    expect(markdown).toContain('Balance factor');
    expect(markdown).toContain('Rotations keep height small');
  });

  it('keeps the coloured-highlight downgrade working alongside tag removal', () => {
    const markdown = formatLectureMarkdown(undefined, [
      block({ contentMd: '<fc-blue>==[amber]key==</fc-blue>' }),
    ]);

    expect(markdown).not.toContain('<fc-');
    expect(markdown).toContain('==key==');
  });

  it('parseFormattedInlines hides the same tags from the digest and copy paths', () => {
    const inlines = parseFormattedInlines('a <fs-sm>b</fs-sm> <fc-gray>c</fc-gray> <draw>M0:0</draw>d');
    const text = inlines.map((i) => ('value' in i ? i.value : '')).join('');

    expect(text).not.toContain('<fs-');
    expect(text).not.toContain('<fc-');
    expect(text).not.toContain('<draw>');
    expect(text).toContain('a');
    expect(text).toContain('b');
    expect(text).toContain('d');
  });

  it('stripEditorOnlyTags leaves normal Markdown untouched', () => {
    const source = '**bold** ==mark== $x^2$ <u>u</u> `code`';
    expect(stripEditorOnlyTags(source)).toBe(source);
  });
});
