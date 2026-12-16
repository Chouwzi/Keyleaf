import type { BlockType, CalloutKind } from '../bridge-client/types';
import {
  parseMarkdownTable,
  splitTableRow,
  tableToMarkdown,
  type ParsedMarkdownTable,
  type TableAlign,
} from './noteFormatting';

export interface NormalizedAtomicBlock {
  type: BlockType;
  contentMd: string;
  codeLang: string | null;
  calloutKind: CalloutKind | null;
}

export interface TableAppendResult {
  updatedTableMd: string | null;
  overflowBlocks: NormalizedAtomicBlock[];
}

const CODE_LANG_ALIASES: Readonly<Record<string, string>> = {
  'c++': 'cpp',
  cxx: 'cpp',
  cc: 'cpp',
  py: 'python',
  js: 'javascript',
  ts: 'typescript',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  'svg+xml': 'svg',
  'xml+svg': 'svg',
  diagram: 'svg',
  flowchart: 'svg',
  'chart-json': 'chart',
  chartjs: 'chart',
  'graph-json': 'chart',
};

const VALID_BRACE_CALLOUTS: Readonly<Record<string, CalloutKind>> = {
  exam_tip: 'exam_tip',
  definition: 'definition',
  warning: 'warning',
  note: 'note',
};

const VALID_ADMONITION_TAGS = new Set([
  'NOTE',
  'TIP',
  'IMPORTANT',
  'WARNING',
  'CAUTION',
  'DEFINITION',
  'EXAM_TIP',
  'EXAM-TIP',
  'EXAM TIP',
]);

function normalizeLineEndings(text: string): string {
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}

function normalizeCodeLangToken(raw: string | null | undefined): string | null {
  const cleaned = raw?.trim().toLowerCase() ?? '';
  if (!cleaned) return null;
  return CODE_LANG_ALIASES[cleaned] ?? cleaned;
}

function countIndentSpaces(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ') count += 1;
    else if (ch === '\t') count += 2;
    else break;
  }
  return count;
}

function isEscaped(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function skipInlineCodeSpan(line: string, startIdx: number): number {
  let tickLen = 0;
  while (startIdx + tickLen < line.length && line[startIdx + tickLen] === '`') {
    tickLen += 1;
  }
  const closeIdx = line.indexOf('`'.repeat(tickLen), startIdx + tickLen);
  return closeIdx !== -1 ? closeIdx + tickLen : startIdx + tickLen;
}

function skipInlineMathSpan(line: string, startIdx: number): number {
  const delim = line[startIdx + 1] === '$' ? '$$' : '$';
  const closeIdx = line.indexOf(delim, startIdx + delim.length);
  if (closeIdx !== -1 && !isEscaped(line, closeIdx)) {
    return closeIdx + delim.length;
  }
  return startIdx + delim.length;
}

/**
 * Linear-time scan checking for at least one unescaped `|` outside inline code (`...`)
 * and inline math ($...$) spans.
 */
export function hasUnescapedPipeOutsideInlineSpans(line: string): boolean {
  if (!line.includes('|')) return false;
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i];
    if (isEscaped(line, i)) {
      i += 1;
      continue;
    }
    if (ch === '`') {
      i = skipInlineCodeSpan(line, i);
      continue;
    }
    if (ch === '$') {
      i = skipInlineMathSpan(line, i);
      continue;
    }
    if (ch === '|') return true;
    i += 1;
  }
  return false;
}

function isDelimiterCell(raw: string): boolean {
  const cell = raw.trim();
  if (cell.length < 3) return false;
  let start = 0;
  let end = cell.length;
  if (cell[start] === ':') start += 1;
  if (end > start && cell[end - 1] === ':') end -= 1;
  if (end - start < 3) return false;
  for (let i = start; i < end; i += 1) {
    if (cell[i] !== '-') return false;
  }
  return true;
}

export function isTableDelimiterLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('---') || !trimmed.includes('|')) return false;
  const cells = splitTableRow(trimmed);
  if (cells.length < 2) return false;
  return cells.every(isDelimiterCell);
}

function parseDelimiterAlignments(line: string, colCount: number): TableAlign[] {
  const cells = splitTableRow(line.trim());
  const alignments: TableAlign[] = [];
  for (let i = 0; i < colCount; i += 1) {
    const cell = (cells[i] ?? '---').trim();
    const leftColon = cell.startsWith(':');
    const rightColon = cell.endsWith(':');
    if (leftColon && rightColon) alignments.push('center');
    else if (rightColon) alignments.push('right');
    else alignments.push('left');
  }
  return alignments;
}

function normalizeRowCells(cells: readonly string[], colCount: number): string[] {
  if (cells.length === colCount) return [...cells];
  if (cells.length < colCount) {
    const padded = [...cells];
    while (padded.length < colCount) padded.push('');
    return padded;
  }
  const head = cells.slice(0, colCount - 1);
  const tail = cells
    .slice(colCount - 1)
    .map((c) => c.trim())
    .filter((c) => c.length > 0)
    .join(' / ');
  return [...head, tail];
}

function isValidFenceLangChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) return true;
  if (code >= 65 && code <= 90) return true;
  if (code >= 97 && code <= 122) return true;
  return '_+#.-'.includes(ch);
}

function parseCodeFenceOpen(line: string): { marker: '`' | '~'; length: number; lang: string | null } | null {
  const trimmed = line.trim();
  if (trimmed.length < 3) return null;
  const first = trimmed[0];
  if (first !== '`' && first !== '~') return null;
  let len = 0;
  while (len < trimmed.length && trimmed[len] === first) len += 1;
  if (len < 3) return null;
  const rest = trimmed.slice(len).trim();
  if (first === '`' && rest.includes('`')) return null;
  for (let i = 0; i < rest.length; i += 1) {
    if (!isValidFenceLangChar(rest[i]!)) return null;
  }
  return { marker: first, length: len, lang: normalizeCodeLangToken(rest) };
}

function isCodeFenceClose(line: string, marker: '`' | '~', minLen: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < minLen) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== marker) return false;
  }
  return true;
}

export function cleanHeadingTitle(raw: string): string {
  let s = raw.trim();
  let hashCount = 0;
  while (hashCount < s.length && hashCount < 6 && s[hashCount] === '#') {
    hashCount += 1;
  }
  if (hashCount > 0 && (hashCount === s.length || s[hashCount] === ' ' || s[hashCount] === '\t')) {
    s = s.slice(hashCount).trim();
  }
  // Strip trailing closing ATX hashes only when preceded by space/tab
  let end = s.length;
  while (end > 0 && s[end - 1] === '#') end -= 1;
  if (end < s.length && end > 0 && (s[end - 1] === ' ' || s[end - 1] === '\t')) {
    s = s.slice(0, end).trim();
  }
  // Unwrap redundant full-title bold wrapping **Title**
  if (s.startsWith('**') && s.endsWith('**') && s.length > 4) {
    const inner = s.slice(2, -2).trim();
    if (inner.length > 0 && !inner.includes('**')) {
      s = inner;
    }
  }
  return s;
}

function parseAtxHeadingLine(line: string): { type: 'h1' | 'h2' | 'h3'; title: string } | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === ' ') i += 1;
  let hashes = 0;
  while (i + hashes < line.length && hashes < 6 && line[i + hashes] === '#') {
    hashes += 1;
  }
  if (hashes === 0) return null;
  const afterHash = line[i + hashes];
  if (afterHash !== ' ' && afterHash !== '\t') return null;
  const title = cleanHeadingTitle(line.slice(i + hashes + 1));
  if (!title) return null;
  let type: 'h1' | 'h2' | 'h3' = 'h3';
  if (hashes === 1) type = 'h1';
  else if (hashes === 2) type = 'h2';
  return { type, title };
}

function isHorizontalRuleLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return false;
  let marker: string | null = null;
  let count = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === ' ' || ch === '\t') continue;
    if (ch !== '-' && ch !== '*' && ch !== '_') return false;
    if (marker === null) marker = ch;
    else if (ch !== marker) return false;
    count += 1;
  }
  return count >= 3;
}

function resolveAdmonitionKind(tag: string, bodyHint: string): CalloutKind {
  const upper = tag.trim().toUpperCase().replaceAll('-', '_').replaceAll(' ', '_');
  if (upper === 'EXAM_TIP' || upper === 'TIP') return 'exam_tip';
  if (upper === 'DEFINITION') return 'definition';
  if (upper === 'WARNING' || upper === 'CAUTION') return 'warning';
  if (upper === 'IMPORTANT') {
    const lowerBody = bodyHint.normalize('NFC').toLowerCase();
    if (
      lowerBody.includes('exam tip') ||
      lowerBody.includes('trắc nghiệm') ||
      lowerBody.includes('đề thi')
    ) {
      return 'exam_tip';
    }
    return 'warning';
  }
  return 'note';
}

function parseBlockquoteAdmonition(
  trimmed: string,
): { tag: string; remainder: string; isBlockquote: boolean } | null {
  if (!trimmed.startsWith('>')) return null;
  const afterGt = trimmed.slice(1).trimStart();
  if (!afterGt.startsWith('[!')) return null;
  const closeBracket = afterGt.indexOf(']');
  if (closeBracket <= 2) return null;
  const tag = afterGt.slice(2, closeBracket).trim().toUpperCase();
  if (!VALID_ADMONITION_TAGS.has(tag)) return null;
  return {
    tag,
    remainder: afterGt.slice(closeBracket + 1).trim(),
    isBlockquote: true,
  };
}

function parseBraceAdmonition(
  trimmed: string,
): { tag: string; remainder: string; isBlockquote: boolean } | null {
  if (!trimmed.startsWith('{')) return null;
  const closeBrace = trimmed.indexOf('}');
  if (closeBrace <= 1 || closeBrace >= 20) return null;
  const key = trimmed.slice(1, closeBrace).trim().toLowerCase();
  if (!(key in VALID_BRACE_CALLOUTS)) return null;
  let rest = trimmed.slice(closeBrace + 1).trimStart();
  if (rest.startsWith(':')) rest = rest.slice(1).trimStart();
  return { tag: key.toUpperCase(), remainder: rest, isBlockquote: false };
}

function parseAdmonitionStartLine(
  line: string,
): { tag: string; remainder: string; isBlockquote: boolean } | null {
  const trimmed = line.trim();
  return parseBlockquoteAdmonition(trimmed) ?? parseBraceAdmonition(trimmed);
}

function stripBlockquotePrefix(line: string): string {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith('>')) return line;
  const rest = trimmed.slice(1);
  return rest.startsWith(' ') ? rest.slice(1) : rest;
}

function isRedundantExamTipHeading(line: string): boolean {
  const cleaned = cleanHeadingTitle(line).replaceAll(':', '').trim().toLowerCase();
  return cleaned === 'exam tip' || cleaned === 'mẹo thi';
}

function parseBulletLine(line: string): { indent: number } | null {
  const indent = countIndentSpaces(line);
  const rest = line.trimStart();
  if (rest.length < 3) return null;
  const marker = rest[0];
  if (marker !== '-' && marker !== '*' && marker !== '•') return null;
  if (rest[1] !== ' ' && rest[1] !== '\t') return null;
  if (rest.slice(2).trim().length === 0) return null;
  return { indent };
}

function parseNumberedLine(line: string): { indent: number; ordinal: number } | null {
  const indent = countIndentSpaces(line);
  const rest = line.trimStart();
  let digits = 0;
  while (digits < rest.length && digits < 3 && rest.charCodeAt(digits) >= 48 && rest.charCodeAt(digits) <= 57) {
    digits += 1;
  }
  if (digits === 0 || digits >= rest.length) return null;
  const sep = rest[digits];
  if (sep !== '.' && sep !== ')') return null;
  const next = rest[digits + 1];
  if (next !== ' ' && next !== '\t') return null;
  if (rest.slice(digits + 2).trim().length === 0) return null;
  return { indent, ordinal: Number.parseInt(rest.slice(0, digits), 10) };
}

export function containsStructuralBreakInList(text: string): boolean {
  const lines = normalizeLineEndings(text).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (parseAtxHeadingLine(line) !== null) return true;
    if (isTableDelimiterLine(line)) return true;
    if (parseCodeFenceOpen(line) !== null) return true;
    if (line.trim() === '$$') return true;
    if (parseAdmonitionStartLine(line) !== null) return true;
  }
  return false;
}

function canStartGfmTableAt(lines: readonly string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const headerLine = lines[idx]!;
  const delimLine = lines[idx + 1]!;
  if (!isTableDelimiterLine(delimLine)) return false;
  if (!hasUnescapedPipeOutsideInlineSpans(headerLine)) return false;
  const headerCells = splitTableRow(headerLine);
  const delimCells = splitTableRow(delimLine);
  return headerCells.length >= 2 && delimCells.length >= 2 && headerCells.some((c) => c.length > 0);
}

function consumeGfmTableAt(
  lines: readonly string[],
  startIdx: number,
): { block: NormalizedAtomicBlock | null; nextIdx: number } {
  const headerCells = splitTableRow(lines[startIdx]!);
  const colCount = headerCells.length;
  const alignments = parseDelimiterAlignments(lines[startIdx + 1]!, colCount);
  const rows: string[][] = [];

  let j = startIdx + 2;
  while (j < lines.length) {
    const rowLine = lines[j]!;
    if (rowLine.trim().length === 0) break;
    if (!hasUnescapedPipeOutsideInlineSpans(rowLine)) break;
    if (isTableDelimiterLine(rowLine)) {
      j += 1;
      continue;
    }
    rows.push(normalizeRowCells(splitTableRow(rowLine), colCount));
    j += 1;
  }

  if (rows.length === 0) {
    return { block: null, nextIdx: startIdx + 1 };
  }

  const table: ParsedMarkdownTable = {
    headers: headerCells,
    alignments,
    rows,
  };
  // G1: emit GFM tables strictly as 'paragraph' blocks serialized via tableToMarkdown
  return {
    block: {
      type: 'paragraph',
      contentMd: tableToMarkdown(table),
      codeLang: null,
      calloutKind: null,
    },
    nextIdx: j,
  };
}

function stripCalloutHeaderLines(
  lines: readonly string[],
  initialKind: CalloutKind | null,
): { kind: CalloutKind; cleanedLines: string[] } {
  let kind: CalloutKind = initialKind ?? 'note';
  const cleanedLines: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const adm = cleanedLines.length === 0 ? parseAdmonitionStartLine(rawLine) : null;
    if (adm) {
      const restHint = [adm.remainder, ...lines.slice(i + 1)].join(' ');
      kind = initialKind ?? resolveAdmonitionKind(adm.tag, restHint);
      if (adm.remainder && !isRedundantExamTipHeading(adm.remainder)) {
        cleanedLines.push(adm.remainder);
      }
      continue;
    }
    const unquoted = stripBlockquotePrefix(rawLine);
    if (cleanedLines.length === 0 && isRedundantExamTipHeading(unquoted)) {
      if (!initialKind) kind = 'exam_tip';
      continue;
    }
    cleanedLines.push(unquoted);
  }
  return { kind, cleanedLines };
}

function flushCalloutBuffer(
  buf: string[],
  kind: CalloutKind,
  out: NormalizedAtomicBlock[],
): void {
  const body = buf.join('\n').trim();
  buf.length = 0;
  if (body) {
    out.push({ type: 'callout', contentMd: body, codeLang: null, calloutKind: kind });
  }
}

function splitCalloutByEmbeddedBlocks(
  cleanedLines: readonly string[],
  kind: CalloutKind,
): NormalizedAtomicBlock[] {
  const out: NormalizedAtomicBlock[] = [];
  const calloutBuf: string[] = [];
  let i = 0;
  while (i < cleanedLines.length) {
    if (canStartGfmTableAt(cleanedLines, i)) {
      const consumed = consumeGfmTableAt(cleanedLines, i);
      if (consumed.block) {
        flushCalloutBuffer(calloutBuf, kind, out);
        out.push(consumed.block);
        i = consumed.nextIdx;
        continue;
      }
    }
    const heading = parseAtxHeadingLine(cleanedLines[i]!);
    if (heading) {
      flushCalloutBuffer(calloutBuf, kind, out);
      out.push({ type: heading.type, contentMd: heading.title, codeLang: null, calloutKind: null });
      i += 1;
      continue;
    }
    calloutBuf.push(cleanedLines[i]!);
    i += 1;
  }
  flushCalloutBuffer(calloutBuf, kind, out);
  return out;
}

function normalizeCalloutBlock(
  rawContentMd: string,
  initialKind: CalloutKind | null,
): NormalizedAtomicBlock[] {
  const lines = normalizeLineEndings(rawContentMd).split('\n');
  const { kind, cleanedLines } = stripCalloutHeaderLines(lines, initialKind);
  const joined = cleanedLines.join('\n').trim();
  if (!joined) return [];

  const hasEmbeddedHeadingOrTable = cleanedLines.some(
    (line, idx) =>
      parseAtxHeadingLine(line) !== null || canStartGfmTableAt(cleanedLines, idx),
  );
  if (!hasEmbeddedHeadingOrTable) {
    return [{ type: 'callout', contentMd: joined, codeLang: null, calloutKind: kind }];
  }
  return splitCalloutByEmbeddedBlocks(cleanedLines, kind);
}

function flushParagraphLines(
  paraLines: string[],
  out: NormalizedAtomicBlock[],
): { endedWithLeadIn: boolean } {
  const joined = paraLines.join('\n').trim();
  paraLines.length = 0;
  if (!joined) return { endedWithLeadIn: false };
  out.push({
    type: 'paragraph',
    contentMd: joined,
    codeLang: null,
    calloutKind: null,
  });
  return { endedWithLeadIn: joined.endsWith(':') };
}

function isStructuralBarrierLine(lines: readonly string[], idx: number): boolean {
  const line = lines[idx]!;
  if (parseCodeFenceOpen(line) !== null || line.trim() === '$$') return true;
  if (parseAtxHeadingLine(line) !== null || parseAdmonitionStartLine(line) !== null) return true;
  return canStartGfmTableAt(lines, idx);
}

function classifyListRunLine(
  line: string,
  firstIndent: number,
  listType: 'bullet' | 'numbered',
): 'top' | 'nested' | 'stop' {
  const indent = countIndentSpaces(line);
  const isBullet = parseBulletLine(line) !== null;
  const isNumbered = parseNumberedLine(line) !== null;
  const matchesPrimary = listType === 'bullet' ? isBullet : isNumbered;
  if (matchesPrimary) return indent <= firstIndent ? 'top' : 'nested';
  if (indent > firstIndent && (isBullet || isNumbered)) return 'nested';
  return 'stop';
}

function collectListRun(
  lines: readonly string[],
  startIdx: number,
  listType: 'bullet' | 'numbered',
): { runLines: string[]; topLevelCount: number; firstOrdinal: number; nextIdx: number } {
  const firstIndent = countIndentSpaces(lines[startIdx]!);
  const firstNum = listType === 'numbered' ? (parseNumberedLine(lines[startIdx]!)?.ordinal ?? 1) : 1;
  const runLines: string[] = [];
  let topLevelCount = 0;
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0 || isStructuralBarrierLine(lines, i)) break;
    const cls = classifyListRunLine(line, firstIndent, listType);
    if (cls === 'stop') break;
    if (cls === 'top') topLevelCount += 1;
    runLines.push(line);
    i += 1;
  }

  return { runLines, topLevelCount, firstOrdinal: firstNum, nextIdx: i };
}

function isStructuredBodyLine(lines: readonly string[], idx: number): boolean {
  const line = lines[idx]!;
  if (isStructuralBarrierLine(lines, idx)) return true;
  return parseBulletLine(line) !== null || parseNumberedLine(line) !== null;
}

function hasStructuredHeadingBody(restLines: readonly string[], fullRest: string): boolean {
  if (fullRest.length > 160) return true;
  for (let i = 0; i < restLines.length; i += 1) {
    if (restLines[i]!.trim() && isStructuredBodyLine(restLines, i)) return true;
  }
  return false;
}

function isSimpleTwoLineH1H2Paragraph(lines: readonly string[]): boolean {
  if (lines.length < 2) return false;
  const firstHeading = parseAtxHeadingLine(lines[0]!);
  if (!firstHeading || firstHeading.type === 'h3') return false;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || isStructuredBodyLine(lines, i) || isHorizontalRuleLine(line)) {
      return false;
    }
  }
  return true;
}

function consumeCodeFenceAt(
  lines: readonly string[],
  startIdx: number,
  fence: { marker: '`' | '~'; length: number; lang: string | null },
): { block: NormalizedAtomicBlock | null; nextIdx: number } {
  const bodyLines: string[] = [];
  let i = startIdx + 1;
  while (i < lines.length && !isCodeFenceClose(lines[i]!, fence.marker, fence.length)) {
    bodyLines.push(lines[i]!);
    i += 1;
  }
  if (i < lines.length) i += 1;
  const codeBody = bodyLines.join('\n').trimEnd();
  return {
    block: codeBody.length > 0 ? { type: 'code', contentMd: codeBody, codeLang: fence.lang, calloutKind: null } : null,
    nextIdx: i,
  };
}

function consumeMathFenceAt(
  lines: readonly string[],
  startIdx: number,
): { block: NormalizedAtomicBlock | null; nextIdx: number } {
  const mathLines: string[] = [];
  let i = startIdx + 1;
  while (i < lines.length && lines[i]!.trim() !== '$$') {
    mathLines.push(lines[i]!);
    i += 1;
  }
  if (i < lines.length) i += 1;
  const mathBody = mathLines.join('\n').trim();
  return {
    block: mathBody.length > 0 ? { type: 'math', contentMd: mathBody, codeLang: null, calloutKind: null } : null,
    nextIdx: i,
  };
}

function consumeAdmonitionAt(
  lines: readonly string[],
  startIdx: number,
  isBlockquote: boolean,
): { blocks: NormalizedAtomicBlock[]; nextIdx: number } {
  const admLines: string[] = [lines[startIdx]!];
  let i = startIdx + 1;
  if (isBlockquote) {
    while (i < lines.length && lines[i]!.trimStart().startsWith('>')) {
      admLines.push(lines[i]!);
      i += 1;
    }
  }
  return { blocks: normalizeCalloutBlock(admLines.join('\n'), null), nextIdx: i };
}

function tryConsumeEmbeddedListAt(
  lines: readonly string[],
  startIdx: number,
  allowSingleBoundary: boolean,
): { block: NormalizedAtomicBlock; nextIdx: number } | null {
  const line = lines[startIdx]!;
  const isBullet = parseBulletLine(line) !== null;
  const numInfo = isBullet ? null : parseNumberedLine(line);
  if (!isBullet && !numInfo) return null;

  const listType: 'bullet' | 'numbered' = isBullet ? 'bullet' : 'numbered';
  const run = collectListRun(lines, startIdx, listType);
  const allowSingleItem = allowSingleBoundary && (listType === 'bullet' || run.firstOrdinal <= 20);
  if (run.topLevelCount < 2 && !(run.topLevelCount === 1 && allowSingleItem)) {
    return null;
  }
  return {
    block: {
      type: listType,
      contentMd: run.runLines.join('\n').trimEnd(),
      codeLang: null,
      calloutKind: null,
    },
    nextIdx: run.nextIdx,
  };
}

function tryConsumeStructuralAt(
  lines: readonly string[],
  idx: number,
  allowSingleBoundary: boolean,
): { blocks: NormalizedAtomicBlock[]; nextIdx: number } | null {
  const line = lines[idx]!;
  const fence = parseCodeFenceOpen(line);
  if (fence) {
    const consumed = consumeCodeFenceAt(lines, idx, fence);
    return { blocks: consumed.block ? [consumed.block] : [], nextIdx: consumed.nextIdx };
  }
  if (line.trim() === '$$') {
    const consumed = consumeMathFenceAt(lines, idx);
    return { blocks: consumed.block ? [consumed.block] : [], nextIdx: consumed.nextIdx };
  }
  const heading = parseAtxHeadingLine(line);
  if (heading) {
    return {
      blocks: [{ type: heading.type, contentMd: heading.title, codeLang: null, calloutKind: null }],
      nextIdx: idx + 1,
    };
  }
  if (canStartGfmTableAt(lines, idx)) {
    const consumed = consumeGfmTableAt(lines, idx);
    if (consumed.block) return { blocks: [consumed.block], nextIdx: consumed.nextIdx };
  }
  const adm = parseAdmonitionStartLine(line);
  if (adm) return consumeAdmonitionAt(lines, idx, adm.isBlockquote);
  if (isHorizontalRuleLine(line)) {
    return {
      blocks: [{ type: 'divider', contentMd: '', codeLang: null, calloutKind: null }],
      nextIdx: idx + 1,
    };
  }
  const listMatch = tryConsumeEmbeddedListAt(lines, idx, allowSingleBoundary);
  return listMatch ? { blocks: [listMatch.block], nextIdx: listMatch.nextIdx } : null;
}

function splitParagraphContent(rawContentMd: string): NormalizedAtomicBlock[] {
  const lines = normalizeLineEndings(rawContentMd).split('\n');
  if (isSimpleTwoLineH1H2Paragraph(lines)) {
    return [{ type: 'paragraph', contentMd: rawContentMd.trim(), codeLang: null, calloutKind: null }];
  }
  const out: NormalizedAtomicBlock[] = [];
  const paraLines: string[] = [];
  let afterStructuralBoundary = true;
  let prevWasLeadIn = false;

  const flushPara = () => {
    if (paraLines.length === 0) return;
    const { endedWithLeadIn } = flushParagraphLines(paraLines, out);
    prevWasLeadIn = endedWithLeadIn;
    afterStructuralBoundary = false;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      flushPara();
      afterStructuralBoundary = true;
      i += 1;
      continue;
    }
    const pendingLeadIn =
      paraLines.length > 0 && paraLines[paraLines.length - 1]!.trim().endsWith(':');
    const structural = tryConsumeStructuralAt(
      lines,
      i,
      afterStructuralBoundary || prevWasLeadIn || pendingLeadIn,
    );
    if (structural) {
      flushPara();
      out.push(...structural.blocks);
      afterStructuralBoundary = true;
      prevWasLeadIn = false;
      i = structural.nextIdx;
      continue;
    }
    paraLines.push(line);
    i += 1;
  }

  flushPara();
  return out;
}

function normalizeHeadingBlock(
  type: 'h1' | 'h2' | 'h3',
  raw: string,
): NormalizedAtomicBlock[] {
  const lines = normalizeLineEndings(raw).split('\n');
  const firstNonEmptyIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmptyIdx < 0) return [];
  const restSlice = lines.slice(firstNonEmptyIdx + 1);
  const rest = restSlice.join('\n').trim();
  if (rest && !hasStructuredHeadingBody(restSlice, rest)) {
    const collapsed = cleanHeadingTitle(lines.map((l) => l.trim()).filter(Boolean).join(' '));
    return collapsed ? [{ type, contentMd: collapsed, codeLang: null, calloutKind: null }] : [];
  }
  const title = cleanHeadingTitle(lines[firstNonEmptyIdx]!);
  const out: NormalizedAtomicBlock[] = [];
  if (title) {
    out.push({ type, contentMd: title, codeLang: null, calloutKind: null });
  }
  if (rest) {
    out.push(...normalizeOpContentToAtomicBlocks({ type: 'paragraph', contentMd: rest }));
  }
  return out;
}

function isOpaquePassthroughType(
  type: BlockType,
): type is 'code' | 'math' | 'divider' | 'audio_bookmark' {
  return type === 'code' || type === 'math' || type === 'divider' || type === 'audio_bookmark';
}

function normalizeOpaqueBlock(
  type: 'code' | 'math' | 'divider' | 'audio_bookmark',
  raw: string,
  codeLang?: string | null,
): NormalizedAtomicBlock[] {
  if (type !== 'divider' && raw.trim().length === 0) return [];
  return [
    {
      type,
      contentMd: type === 'code' ? raw : raw.trim(),
      codeLang: type === 'code' ? normalizeCodeLangToken(codeLang) : null,
      calloutKind: null,
    },
  ];
}

function dedentLineBySpaces(line: string, minIndent: number): string {
  if (line.trim().length === 0) return '';
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < minIndent) {
    const ch = line[idx];
    if (ch !== ' ' && ch !== '\t') break;
    removed += ch === '\t' ? 2 : 1;
    idx += 1;
  }
  const prefix = removed > minIndent ? ' '.repeat(removed - minIndent) : '';
  return `${prefix}${line.slice(idx).trimEnd()}`;
}

function findMinIndentInLines(lines: readonly string[]): number {
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const indent = countIndentSpaces(line);
    if (indent < minIndent) minIndent = indent;
  }
  return Number.isFinite(minIndent) ? minIndent : 0;
}

/**
 * Linear-time blank-line trimming and uniform dedent for bullet/numbered list blocks
 * so relative 2-space nested sub-bullet indentation is never flattened by `.trim()`.
 */
export function normalizeListBlockIndentation(raw: string): string {
  const lines = normalizeLineEndings(raw).split('\n');
  let start = 0;
  while (start < lines.length && lines[start]!.trim().length === 0) start += 1;
  let end = lines.length - 1;
  while (end >= start && lines[end]!.trim().length === 0) end -= 1;
  if (start > end) return '';

  const slice = lines.slice(start, end + 1);
  const minIndent = findMinIndentInLines(slice);
  if (minIndent <= 0) {
    return slice.map((line) => line.trimEnd()).join('\n');
  }
  return slice.map((line) => dedentLineBySpaces(line, minIndent)).join('\n');
}

export function normalizeOpContentToAtomicBlocks(input: {
  type: BlockType;
  contentMd: string;
  codeLang?: string | null;
  calloutKind?: CalloutKind | null;
}): NormalizedAtomicBlock[] {
  const { type } = input;
  const raw = typeof input.contentMd === 'string' ? input.contentMd : '';

  if (isOpaquePassthroughType(type)) {
    return normalizeOpaqueBlock(type, raw, input.codeLang);
  }
  if (type === 'h1' || type === 'h2' || type === 'h3') {
    return normalizeHeadingBlock(type, raw);
  }
  if (type === 'callout') {
    return normalizeCalloutBlock(raw, input.calloutKind ?? null);
  }
  if (type === 'bullet' || type === 'numbered') {
    const normalized = normalizeListBlockIndentation(raw);
    if (!normalized) return [];
    return containsStructuralBreakInList(normalized)
      ? splitParagraphContent(normalized)
      : [{ type, contentMd: normalized, codeLang: null, calloutKind: null }];
  }
  return raw.trim().length === 0 ? [] : splitParagraphContent(raw);
}

function cellRichnessScore(cell: string): number {
  const trimmed = cell.trim();
  if (!trimmed) return 0;
  const endsEllipsis = trimmed.endsWith('...') || trimmed.endsWith('…');
  return trimmed.length - (endsEllipsis ? 40 : 0);
}

function mergeTwoTableRows(existing: readonly string[], incoming: readonly string[]): string[] {
  const len = Math.max(existing.length, incoming.length);
  const merged: string[] = [];
  for (let i = 0; i < len; i += 1) {
    const a = (existing[i] ?? '').trim();
    const b = (incoming[i] ?? '').trim();
    merged.push(cellRichnessScore(b) > cellRichnessScore(a) ? b : a);
  }
  return merged;
}

function isSameHeaderRow(existingHeaders: readonly string[], cells: readonly string[]): boolean {
  if (existingHeaders.length !== cells.length) return false;
  for (let i = 0; i < existingHeaders.length; i += 1) {
    if (
      existingHeaders[i]!.normalize('NFC').toLowerCase().trim() !==
      cells[i]!.normalize('NFC').toLowerCase().trim()
    ) {
      return false;
    }
  }
  return true;
}

function defaultRowsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.normalize('NFC').toLowerCase().trim() !== b[i]!.normalize('NFC').toLowerCase().trim()) {
      return false;
    }
  }
  return true;
}

function tryMergeIncomingTableLine(
  trimmed: string,
  headers: readonly string[],
  rows: string[][],
  matcher: (existingRow: readonly string[], candidateRow: readonly string[]) => boolean,
): 'mutated' | 'noop' | 'overflow' {
  if (!hasUnescapedPipeOutsideInlineSpans(trimmed)) return 'overflow';
  const parsedCells = splitTableRow(trimmed);
  if (parsedCells.length < 2) return 'overflow';
  const normalizedRow = normalizeRowCells(parsedCells, headers.length);
  if (isSameHeaderRow(headers, normalizedRow)) return 'noop';

  const matchIdx = rows.findIndex((existingRow) => matcher(existingRow, normalizedRow));
  if (matchIdx < 0) {
    rows.push(normalizedRow);
    return 'mutated';
  }
  const merged = mergeTwoTableRows(rows[matchIdx]!, normalizedRow);
  const changed = merged.some((cell, idx) => cell !== rows[matchIdx]![idx]);
  if (changed) rows[matchIdx] = merged;
  return changed ? 'mutated' : 'noop';
}

export function sanitizeTableAppendLines(
  existingTableMd: string,
  appendedMd: string,
  isDuplicateRow?: (existingRow: readonly string[], candidateRow: readonly string[]) => boolean,
): TableAppendResult {
  const existing = parseMarkdownTable(existingTableMd);
  if (!existing) {
    return {
      updatedTableMd: null,
      overflowBlocks: normalizeOpContentToAtomicBlocks({ type: 'paragraph', contentMd: appendedMd }),
    };
  }

  const rows = existing.rows.map((row) => [...row]);
  const matcher = isDuplicateRow ?? defaultRowsEqual;
  const overflowLines: string[] = [];
  let tableMutated = false;

  for (const rawLine of normalizeLineEndings(appendedMd).split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || isTableDelimiterLine(trimmed)) continue;
    const outcome = tryMergeIncomingTableLine(trimmed, existing.headers, rows, matcher);
    if (outcome === 'mutated') tableMutated = true;
    else if (outcome === 'overflow') overflowLines.push(rawLine);
  }

  const updatedTableMd = tableMutated
    ? tableToMarkdown({ headers: existing.headers, alignments: existing.alignments, rows })
    : null;
  const overflowText = overflowLines.join('\n').trim();
  const overflowBlocks = overflowText
    ? normalizeOpContentToAtomicBlocks({ type: 'paragraph', contentMd: overflowText })
    : [];

  return { updatedTableMd, overflowBlocks };
}
