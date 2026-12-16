import { describe, expect, it } from 'vitest';
import { getSchema } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Link from '@tiptap/extension-link';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import {
  fontColorToCss,
  FontSizeMark,
  fontSizeToCss,
  InlineDrawingNode,
  normalizeDrawingData,
  normalizeFontColorValue,
  normalizeFontSizeValue,
  parseStrokes,
  TextColorMark,
} from '../extensions/richTextExtras';
import { parseInlineMarkdown, serializeProseMirrorInline } from './blockMapper';
import { stripMarkdownForPreview } from '../../shared/markdownText';
import { buildMeetingDigest } from '../../shared/noteFormatting';
import { block } from '../../shared/noteTestFixtures';

describe('richTextExtras & blockMapper — linear parsing, allowlists, and sanitization', () => {
  it('enforces strict allowlists, Object.hasOwn guards, and 1..400pt bounds', () => {
    expect(normalizeFontSizeValue('sm')).toBe('sm');
    expect(normalizeFontSizeValue('18pt')).toBe('18pt');
    expect(normalizeFontSizeValue('400pt')).toBe('400pt');
    expect(normalizeFontSizeValue('1pt')).toBe('1pt');
    expect(normalizeFontSizeValue('0pt')).toBeNull();
    expect(normalizeFontSizeValue('0.5pt')).toBeNull();
    expect(normalizeFontSizeValue('400.1pt')).toBeNull();
    expect(normalizeFontSizeValue('999.9pt')).toBeNull();
    expect(normalizeFontSizeValue('constructor')).toBeNull();
    expect(normalizeFontSizeValue('toString')).toBeNull();
    expect(normalizeFontSizeValue('__proto__')).toBeNull();

    expect(fontSizeToCss('0pt')).toBeUndefined();
    expect(fontSizeToCss('999.9pt')).toBeUndefined();
    expect(fontSizeToCss('constructor')).toBeUndefined();
    expect(fontSizeToCss('18pt')).toBe('18pt');
    expect(fontSizeToCss('lg')).toBe('1.2em');

    expect(normalizeFontColorValue('blue')).toBe('blue');
    expect(normalizeFontColorValue('constructor')).toBeNull();
    expect(normalizeFontColorValue('toString')).toBeNull();
    expect(normalizeFontColorValue('__proto__')).toBeNull();
    expect(fontColorToCss('toString')).toBeUndefined();
    expect(fontColorToCss('red')).toBe('#d64545');
  });

  it('parses paired <fs-...> and <fc-...> tags linearly without quadratic backtracking or mismatched tags', () => {
    // Valid nested tags
    const nested = parseInlineMarkdown('<fs-18pt>Hello <fc-blue>World</fc-blue></fs-18pt>');
    expect(nested).toEqual([
      { type: 'text', text: 'Hello ', marks: [{ type: 'fontSize', attrs: { value: '18pt' } }] },
      {
        type: 'text',
        text: 'World',
        marks: [
          { type: 'textColor', attrs: { value: 'blue' } },
          { type: 'fontSize', attrs: { value: '18pt' } },
        ],
      },
    ]);

    // Mismatched tags must stay plain text
    const mismatched = parseInlineMarkdown('<fs-sm>hello</fs-xxl>');
    expect(mismatched).toEqual([{ type: 'text', text: '<fs-sm>hello</fs-xxl>' }]);

    // Out-of-bounds pt tags must not be parsed as fontSize marks
    const outOfRange = parseInlineMarkdown('<fs-0pt>zero</fs-0pt> <fs-999.9pt>huge</fs-999.9pt>');
    expect(outOfRange.every((n) => !n.marks?.length)).toBe(true);

    // Pathological ReDoS input: thousands of unclosed tags on one line must complete in O(n) (< 30ms)
    const stress = `${'<fs-sm>'.repeat(15_000)}${'<fc-red>'.repeat(15_000)}</fs-xxl>`;
    const start = performance.now();
    const result = parseInlineMarkdown(stress);
    const elapsedMs = performance.now() - start;
    expect(result.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(30);
  });

  it('neutralizes untrusted data-vn-draw and style mark payloads during serialization', () => {
    expect(
      normalizeDrawingData('blue:M1 2 L3 4;[evil](https://evil.example);constructor:M5 6 L7 8'),
    ).toBe('blue:M1 2 L3 4');
    expect(parseStrokes('red:M10 20 L30 40;bad:M1 2:extra')).toEqual([
      { color: 'red', d: 'M10 20 L30 40' },
    ]);

    const schema = getSchema([Document, Paragraph, Text, FontSizeMark, TextColorMark, InlineDrawingNode]);
    const poisonedDoc = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('hi', [
          schema.marks.fontSize!.create({ value: '999.9pt' }),
          schema.marks.textColor!.create({ value: 'constructor' }),
        ]),
        schema.nodes.inlineDrawing!.create({
          data: 'blue:M1 2 L3 4;[phish](https://evil.example)',
        }),
        schema.nodes.inlineDrawing!.create({
          data: '[phish](https://evil.example)',
        }),
      ]),
    ]);
    const serialized = serializeProseMirrorInline(poisonedDoc.firstChild!);
    expect(serialized).toBe('hi<draw>blue:M1 2 L3 4</draw>');
    expect(serialized).not.toContain('phish');
    expect(serialized).not.toContain('999.9pt');
    expect(serialized).not.toContain('constructor');
  });

  it('strips editor-only tags in stripMarkdownForPreview and buildMeetingDigest table cells', () => {
    expect(
      stripMarkdownForPreview('## <fs-18pt><fc-blue>Heading</fc-blue></fs-18pt> <draw>blue:M1 2 L3 4</draw>'),
    ).toBe('Heading');

    const digest = buildMeetingDigest([
      block('h2', 'Thảo luận'),
      block(
        'paragraph',
        '| Phương án | Ưu điểm |\n| --- | --- |\n| <fc-red>Phương án A</fc-red> | <fs-lg>Nhanh</fs-lg><draw>blue:M1 2</draw> |',
      ),
    ]);
    expect(digest.discussionRows).toEqual([['Phương án A', 'Nhanh']]);
  });

  it('percent-encodes parentheses and spaces in serialized Markdown links so reload cannot break out', () => {
    const schema = getSchema([Document, Paragraph, Text, Link.configure({ openOnClick: false })]);
    const trickyHref = 'https://example.com/a)[fake](https://evil.example/path with space';
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('Reference', [schema.marks.link!.create({ href: trickyHref })]),
      ]),
    ]);
    const serialized = serializeProseMirrorInline(doc.firstChild!);
    expect(serialized).toBe(
      '[Reference](https://example.com/a%29[fake]%28https://evil.example/path%20with%20space)',
    );
    const reparsed = parseInlineMarkdown(serialized);
    expect(reparsed).toHaveLength(1);
    expect(reparsed[0]?.marks?.[0]?.type).toBe('link');
    expect(reparsed[0]?.marks?.[0]?.attrs?.href).toBe(
      'https://example.com/a%29[fake]%28https://evil.example/path%20with%20space',
    );
  });
});
