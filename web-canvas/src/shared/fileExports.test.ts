import { expect, it } from 'vitest';
import type { Lecture, NoteBlock } from '../bridge-client/types';
import { formatLectureDocx, formatTranscriptSubtitles, hasExportableTranscriptCues } from './noteFormatting';

const lecture: Lecture = { id: 'lecture', courseId: 'course', title: 'Tiếng Việt & <tệp>',
  startedAt: 1, endedAt: 2, durationMs: 1000, audioPath: '', status: 'COMPLETED' };

function block(type: NoteBlock['type'], contentMd: string, status: NoteBlock['status'] = 'stable'): NoteBlock {
  return { id: type, sortKey: '', lectureId: lecture.id, type, contentMd, status, codeLang: null,
    calloutKind: null, audioStartMs: 1000, audioEndMs: 2000, supersededBy: null, revision: 1, updatedAt: 1 };
}

it('writes a Word archive with headings, nested lists, a table, and escaped Vietnamese text', () => {
  const blocks = [
    block('h2', '## Mục ôn tập'), block('bullet', '- **Dòng đầu**\n  - Dòng lồng'),
    block('numbered', '1. Bước đầu\n2. Bước sau'), block('paragraph', '| Tên | Nội dung |\n| --- | --- |\n| An | A < B & C |'),
    block('math', '  $$\nx^2 + y^2 = z^2\n$$  '), block('bullet', '  \n- \n  '),
    block('numbered', '\t\n1. '), block('callout', 'Excluded callout'), block('paragraph', 'Deleted paragraph', 'retracted'),
  ];
  const bytes = formatLectureDocx(lecture, blocks, { includeCallouts: false, includeTimestamps: false });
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
