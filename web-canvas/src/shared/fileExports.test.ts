import { expect, it } from 'vitest';
import type { Lecture, NoteBlock } from '../bridge-client/types';
import { formatLectureDocx, formatTranscriptSubtitles, hasExportableTranscriptCues } from './noteFormatting';
import { buildWordDocument } from './wordDocument';

const lecture: Lecture = { id: 'lecture', courseId: 'course', title: 'Tiếng Việt & <tệp>',
  startedAt: 1, endedAt: 2, durationMs: 1000, audioPath: '', status: 'COMPLETED' };

function block(type: NoteBlock['type'], contentMd: string, status: NoteBlock['status'] = 'stable'): NoteBlock {
  return { id: type, sortKey: '', lectureId: lecture.id, type, contentMd, status, codeLang: null,
    calloutKind: null, audioStartMs: 1000, audioEndMs: 2000, supersededBy: null, revision: 1, updatedAt: 1 };
}

function readWordParts(bytes: Uint8Array<ArrayBuffer>) {
  const view = new DataView(bytes.buffer);
  const decode = new TextDecoder();
  const parts = new Map<string, string>();
  let offset = 0;
  while (view.getUint32(offset, true) === 0x04034b50) {
    const nameStart = offset + 30;
    const nameEnd = nameStart + view.getUint16(offset + 26, true);
    const end = nameEnd + view.getUint32(offset + 18, true);
    parts.set(decode.decode(bytes.slice(nameStart, nameEnd)), decode.decode(bytes.slice(nameEnd, end)));
    offset = end;
  }
  return { parts, view, offset };
}

it('writes a Word archive with headings, nested lists, a table, and escaped Vietnamese text', () => {
  const blocks = [
    block('h2', '## Mục ôn tập'), block('bullet', '- **Dòng đầu**\n  - Dòng lồng'),
    block('numbered', '1. Bước đầu\n2. Bước sau'), block('paragraph', '| Tên | Nội dung |\n| --- | --- |\n| An | A < B & C |'),
    block('math', '  $$\nx^2 + y^2 = z^2\n$$  '), block('bullet', '  \n- \n  '),
    block('numbered', '\t\n1. '), block('callout', 'Excluded callout'), block('paragraph', 'Deleted paragraph', 'retracted'),
  ];
  const bytes = formatLectureDocx(lecture, blocks, { includeCallouts: false, includeTimestamps: false });
  const { parts, view, offset } = readWordParts(bytes);
  const endOffset = bytes.length - 22;
  expect(view.getUint32(offset, true)).toBe(0x02014b50);
  expect(view.getUint32(endOffset, true)).toBe(0x06054b50);
  expect(view.getUint32(endOffset + 16, true)).toBe(offset);
  expect(view.getUint16(endOffset + 10, true)).toBe(parts.size);
  expect(parts.size).toBe(6);
  expect(parts.get('[Content_Types].xml')).toContain('wordprocessingml.document.main+xml');
  const document = parts.get('word/document.xml');
  for (const literal of ['Tiếng Việt &amp; &lt;tệp&gt;', '<w:pStyle w:val="Heading2"/>', '<w:ilvl w:val="1"/>', '<w:numId w:val="2"/>', '<w:tbl>', 'A &lt; B &amp; C', 'x^2 + y^2 = z^2']) {
    expect(document).toContain(literal);
  }
  expect(document).not.toMatch(/00:01|## Mục|Excluded callout|Deleted paragraph/);
  expect(document).not.toContain('$$');
  expect(parts.get('word/numbering.xml')?.match(/<w:num w:numId=/g)).toHaveLength(2);
  expect(parts.get('word/numbering.xml')).toContain('<w:numFmt w:val="decimal"/>');
  expect(parts.get('word/numbering.xml')).toContain('<w:numFmt w:val="bullet"/>');
});

it('exports original cues in time order and ignores invalid ranges', () => {
  const invalid = [
    { startMs: -100, endMs: 500, text: 'Negative start' },
    { startMs: 1, endMs: 1, text: 'Empty range' },
    { startMs: 1, endMs: 10, text: ' \n ', speaker: 'An' },
    { startMs: Number.NaN, endMs: 10, text: 'Invalid timestamp' },
  ];
  const cues = [
    { startMs: 3_600_001, endMs: 3_601_002, speaker: 'An', text: 'A --> B\n<ý> & C' },
    { startMs: 10, endMs: 980, text: 'Xin chào' },
    ...invalid,
  ];
  expect(hasExportableTranscriptCues(invalid)).toBe(false);
  expect(hasExportableTranscriptCues(cues)).toBe(true);
  expect(formatTranscriptSubtitles(cues, 'vtt')).toBe('WEBVTT\n\n00:00:00.010 --> 00:00:00.980\nXin chào\n\n01:00:00.001 --> 01:00:01.002\nAn: A --&gt; B &lt;ý&gt; &amp; C\n');
  expect(formatTranscriptSubtitles(cues, 'srt')).toBe('1\n00:00:00,010 --> 00:00:00,980\nXin chào\n\n2\n01:00:00,001 --> 01:00:01,002\nAn: A --> B <\u2060ý> & C\n');
  expect(formatTranscriptSubtitles([], 'srt')).toBeNull();
  expect(formatTranscriptSubtitles(invalid, 'vtt')).toBeNull();
});

it('denotes a spoken timing line as subtitle text without introducing another timing record', () => {
  const cues = [{ startMs: 0, endMs: 1000, text: '00:01:00,000 --> 00:01:02,000' }];
  expect(formatTranscriptSubtitles(cues, 'srt')).toBe('1\n00:00:00,000 --> 00:00:01,000\n00:01:00,000 → 00:01:02,000\n');
});

it('writes code, equations and visual names without leaking raw visual source into Word', () => {
  const code = { ...block('code', 'const count = 1;\nprint(count);'), codeLang: 'js' };
  const diagram = { ...block('code', '<svg><title>Process &amp; notes</title><path/></svg>'), codeLang: 'svg' };
  const chart = { ...block('code', '{"title":"Term scores","series":[1,2]}'), codeLang: 'chart-json' };
  const unlabeledChart = { ...block('code', '{"series":[]}'), codeLang: 'chart' };
  const incompleteMath = block('math', '$$a' + ' '.repeat(80_000) + '+ b');
  const bytes = formatLectureDocx(lecture, [code, diagram, chart, unlabeledChart, incompleteMath], { includeTimestamps: true });
  const document = readWordParts(bytes).parts.get('word/document.xml');
  expect(document).toContain('00:01</w:t></w:r></w:p><w:p>');
  expect(document).toContain('>js</w:t>');
  expect(document).toContain('>const count = 1;</w:t><w:br/>');
  expect(document).toContain('Process &amp; notes');
  expect(document).toContain('Term scores');
  expect(document).toContain('>Chart</w:t>');
  expect(document).toContain('+ b</w:t>');
  expect(document).not.toMatch(/&lt;svg|series|\$\$/);
});

it('clamps word list levels and writes every table row using the declared grid', () => {
  const bytes = buildWordDocument([
    { kind: 'list', ordered: true, items: [
      { text: 'first', level: -2 }, { text: 'deep', level: 16 }, { text: 'fallback', level: Number.NaN },
    ] },
    { kind: 'table', rows: [['Heading A', 'Heading B'], ['Short'], ['Left', 'Right', 'Overflow']] },
  ]);
  const document = readWordParts(bytes).parts.get('word/document.xml')!;
  expect([...document.matchAll(/<w:ilvl w:val="(\d+)"/g)].map((match) => match[1])).toEqual(['0', '8', '0']);
  const rows = [...document.matchAll(/<w:tr>(.*?)<\/w:tr>/g)].map((row) => row[1]!);
  expect(rows.map((row) => row.match(/<w:tc>/g)?.length)).toEqual([2, 2, 2]);
  expect(document).not.toContain('Overflow');
});

it('keeps spoken brace markers and short timestamps as visible SRT text', () => {
  const cues = [
    { startMs: 0, endMs: 1000, text: '{\\an8} {b}' },
    { startMs: 1200, endMs: 2000, text: '00:01:00 --> 00:01:02' },
  ];
  const srt = formatTranscriptSubtitles(cues, 'srt');
  expect(srt).toContain('｛\\an8｝ ｛b｝');
  expect(formatTranscriptSubtitles(cues, 'vtt')).toContain('{\\an8} {b}');
  expect(srt).toContain('00:01:00 → 00:01:02');
});

it('DR4-L2: aligns DOCX headings, Unicode bullets, mixed nested lists, and continuous numbered blocks while escaping XML', () => {
  const blocks = [
    block('h2', '## Line One\nLine Two & <tag>'),
    block('h3', '###   '),
    block('bullet', '• Unicode parent\n  1. Nested step A\n  2. Nested step B'),
    block('numbered', '1. First step\n  - Nested bullet <x>\n2. Second step'),
    block('numbered', '1. Third step\n2. Fourth step'),
    block('divider', ''),
    block('numbered', '1. Restarted after divider'),
  ];
  const bytes = formatLectureDocx(lecture, blocks, { includeTimestamps: false });
  const { parts } = readWordParts(bytes);
  const document = parts.get('word/document.xml')!;
  const numbering = parts.get('word/numbering.xml')!;

  // Multiline heading flattened & XML-escaped; bare '###   ' omitted without leaking literal hashes
  expect(document).toContain('Line One Line Two &amp; &lt;tag&gt;</w:t>');
  expect(document).not.toContain('###');
  expect(document).not.toContain('##');

  // Unicode bullet marker stripped cleanly
  expect(document).toContain('>Unicode parent</w:t>');
  expect(document).not.toContain('• Unicode parent');

  // Mixed nested lists use separate bullet (abstractNumId=0) and ordered (abstractNumId=1) numIds
  expect(document).toContain('>Nested step A</w:t>');
  expect(document).toContain('>Nested bullet &lt;x&gt;</w:t>');
  const numMap = new Map(
    [...numbering.matchAll(/<w:num w:numId="(\d+)"><w:abstractNumId w:val="(\d+)"\/>(.*?)<\/w:num>/g)].map(
      (m) => [m[1]!, { abstractId: m[2]!, override: m[3]! }],
    ),
  );
  const findItemNum = (label: string) => {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = document.match(
      new RegExp(`<w:ilvl w:val="(\\d+)"/><w:numId w:val="(\\d+)"/></w:numPr></w:pPr><w:r><w:t xml:space="preserve">${escaped}</w:t>`),
    );
    expect(m, `missing Word list item for ${label}`).not.toBeNull();
    return { ilvl: Number(m![1]), numId: m![2]!, meta: numMap.get(m![2]!)! };
  };

  const unicodeParent = findItemNum('Unicode parent');
  const nestedStepA = findItemNum('Nested step A');
  const firstStep = findItemNum('First step');
  const nestedBullet = findItemNum('Nested bullet &lt;x&gt;');
  const secondStep = findItemNum('Second step');
  const thirdStep = findItemNum('Third step');
  const restartedStep = findItemNum('Restarted after divider');

  expect(unicodeParent).toMatchObject({ ilvl: 0, meta: { abstractId: '0' } });
  expect(nestedStepA).toMatchObject({ ilvl: 1, meta: { abstractId: '1' } });
  expect(firstStep).toMatchObject({ ilvl: 0, meta: { abstractId: '1' } });
  expect(nestedBullet).toMatchObject({ ilvl: 1, meta: { abstractId: '0' } });
  // Second step shares the same ordered numId as First step so Word continues 1 -> 2 across nested bullets
  expect(secondStep.numId).toBe(firstStep.numId);
  // Consecutive numbered block continues at 3 via OOXML startOverride
  expect(thirdStep.meta.abstractId).toBe('1');
  expect(thirdStep.meta.override).toContain('<w:startOverride w:val="3"/>');
  // Divider resets numbering back to 1 (no startOverride)
  expect(restartedStep.meta.abstractId).toBe('1');
  expect(restartedStep.meta.override).toBe('');
});
