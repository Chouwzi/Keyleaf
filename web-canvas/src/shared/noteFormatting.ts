import { buildWordDocument, type WordListItem, type WordSection } from './wordDocument';
import type { ExportResultPayload, Lecture, NoteBlock } from '../bridge-client/types';
import {
  isCustomHighlightHex,
  isHighlightColor,
  isPresetHighlightColor,
  normalizeHighlightColor,
  PRESET_HIGHLIGHT_COLORS,
  resolveHighlightCssColors,
  type CustomHighlightHex,
  type HighlightColor,
  type PresetHighlightColor,
} from './colorUtils';
import { decodeMarkdownText, escapeMarkdownText, stripEditorOnlyTags } from './markdownText';
import { normalizeNoteLanguage, type NoteLanguage } from './noteLanguage';
import { filterPrivateNotesForExport } from './notePrivacy';
import { getScreenCaptureExportSummary, isScreenCaptureBlock } from './screenCapturePayload';

// ---------------------------------------------------------------------------
// 1. Semantic Highlight Vocabulary
// ---------------------------------------------------------------------------

export {
  isCustomHighlightHex,
  isHighlightColor,
  isPresetHighlightColor,
  normalizeHighlightColor,
  resolveHighlightCssColors,
  type CustomHighlightHex,
  type HighlightColor,
  type PresetHighlightColor,
};

export const HIGHLIGHT_COLORS: readonly PresetHighlightColor[] = PRESET_HIGHLIGHT_COLORS;

// ---------------------------------------------------------------------------
// 2. Note Capture Preferences (Pure Schema & Normalizer — Zero Storage I/O)
// ---------------------------------------------------------------------------

export type NoteSummaryStyle = 'auto' | 'study' | 'meeting' | 'concise' | 'custom';
export type FinalReviewDepth = 'thorough' | 'standard' | 'off';
export type CapturePace = 'balanced' | 'fast';
export type { NoteLanguage };

export interface NoteCapturePreferences {
  summaryStyle: NoteSummaryStyle;
  customSummaryPrompt: string;
  finalReviewDepth: FinalReviewDepth;
  capturePace?: CapturePace;
  noteLanguage?: NoteLanguage;
}

export const DEFAULT_NOTE_PREFERENCES: NoteCapturePreferences = {
  summaryStyle: 'auto',
  customSummaryPrompt: '',
  finalReviewDepth: 'standard',
  capturePace: 'balanced',
  noteLanguage: 'auto',
};

const VALID_STYLES: ReadonlySet<string> = new Set([
  'auto',
  'study',
  'meeting',
  'concise',
  'custom',
]);
const VALID_DEPTHS: ReadonlySet<string> = new Set(['thorough', 'standard', 'off']);
const VALID_PACES: ReadonlySet<string> = new Set(['balanced', 'fast']);

export function sanitizeCustomInstruction(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

export function normalizeNoteCapturePreferences(
  parsed: Partial<NoteCapturePreferences> | null | undefined,
): NoteCapturePreferences {
  if (!parsed || typeof parsed !== 'object') {
    return { ...DEFAULT_NOTE_PREFERENCES };
  }
  const result: NoteCapturePreferences = {
    summaryStyle: VALID_STYLES.has(String(parsed.summaryStyle))
      ? (parsed.summaryStyle as NoteSummaryStyle)
      : 'auto',
    customSummaryPrompt: sanitizeCustomInstruction(parsed.customSummaryPrompt),
    finalReviewDepth: VALID_DEPTHS.has(String(parsed.finalReviewDepth))
      ? (parsed.finalReviewDepth as FinalReviewDepth)
      : DEFAULT_NOTE_PREFERENCES.finalReviewDepth,
  };
  if (parsed.capturePace !== undefined) {
    result.capturePace = VALID_PACES.has(String(parsed.capturePace))
      ? (parsed.capturePace as CapturePace)
      : 'balanced';
  }
  if (parsed.noteLanguage !== undefined) {
    result.noteLanguage = normalizeNoteLanguage(parsed.noteLanguage);
  }
  return result;
}

// ---------------------------------------------------------------------------
// 3. GFM Markdown Table Parser & Serializers
// ---------------------------------------------------------------------------

export type TableAlign = 'left' | 'center' | 'right';

export interface ParsedMarkdownTable {
  headers: string[];
  alignments: TableAlign[];
  rows: string[][];
}

interface TextSpan {
  start: number;
  end: number;
}

const TABLE_DELIMITER_ROW_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * Finds inline code spans (`...`) and inline math spans ($...$ / $$...$$)
 * in strict O(n) linear time without regex backtracking.
 */
function findProtectedSpans(line: string): TextSpan[] {
  const n = line.length;
  if (!line.includes('`') && !line.includes('$')) return [];

  interface BacktickRun {
    start: number;
    len: number;
    canOpen: boolean;
  }
  const backtickRuns: BacktickRun[] = [];
  const runIndicesByLen = new Map<number, number[]>();

  let i = line.indexOf('`');
  while (i !== -1) {
    const start = i;
    const canOpen = !isEscapedAt(line, start);
    while (i < n && line[i] === '`') i += 1;
    const len = i - start;
    const runIdx = backtickRuns.length;
    backtickRuns.push({ start, len, canOpen });
    let bucket = runIndicesByLen.get(len);
    if (!bucket) {
      bucket = [];
      runIndicesByLen.set(len, bucket);
    }
    bucket.push(runIdx);
    i = line.indexOf('`', i);
  }

  const codeSpans: TextSpan[] = [];
  const cursorByLen = new Map<number, number>();
  let coveredUntil = 0;

  for (let r = 0; r < backtickRuns.length; r += 1) {
    const run = backtickRuns[r];
    if (!run || !run.canOpen || run.start < coveredUntil) continue;

    const bucket = runIndicesByLen.get(run.len);
    if (!bucket) continue;
    let cursor = cursorByLen.get(run.len) ?? 0;
    while (cursor < bucket.length) {
      const candidateIdx = bucket[cursor];
      if (candidateIdx !== undefined && candidateIdx > r) {
        break;
      }
      cursor += 1;
    }
    cursorByLen.set(run.len, cursor);

    const closeIdx = bucket[cursor];
    const closeRun = closeIdx !== undefined ? backtickRuns[closeIdx] : undefined;
    if (closeRun) {
      const end = closeRun.start + closeRun.len;
      codeSpans.push({ start: run.start, end });
      coveredUntil = end;
      cursorByLen.set(run.len, cursor + 1);
    }
  }

  if (!line.includes('$')) return codeSpans;

  interface DollarToken {
    pos: number;
    kind: 'single' | 'double';
    segment: number;
    canOpen: boolean;
    canClose: boolean;
  }

  const dollarTokens: DollarToken[] = [];
  let codeIdx = 0;
  let segment = 0;
  i = 0;
  while (i < n) {
    const activeCode = codeSpans[codeIdx];
    if (activeCode && i >= activeCode.start) {
      i = activeCode.end;
      codeIdx += 1;
      segment += 1;
      continue;
    }

    if (line[i] === '$' && !isEscapedAt(line, i)) {
      if (line[i + 1] === '$') {
        dollarTokens.push({
          pos: i,
          kind: 'double',
          segment,
          canOpen: true,
          canClose: true,
        });
        i += 2;
        continue;
      }

      const prev = i > 0 ? (line[i - 1] ?? '') : '';
      const next = i + 1 < n ? (line[i + 1] ?? '') : '';
      const canOpen = next.length > 0 && !/\s/.test(next);
      const canClose =
        prev.length > 0 &&
        !/[\s([{]/.test(prev) &&
        !(prev === '|' && /[A-Za-z\\]/.test(next)) &&
        !/[0-9]/.test(next);

      dollarTokens.push({
        pos: i,
        kind: 'single',
        segment,
        canOpen,
        canClose,
      });
    }
    i += 1;
  }

  const mathSpans: TextSpan[] = [];
  let t = 0;
  while (t < dollarTokens.length) {
    const open = dollarTokens[t];
    const next = dollarTokens[t + 1];
    if (
      open &&
      next &&
      open.segment === next.segment &&
      open.kind === next.kind &&
      open.canOpen &&
      next.canClose
    ) {
      const delimLen = open.kind === 'double' ? 2 : 1;
      if (next.pos > open.pos + delimLen) {
        const inner = line.slice(open.pos + delimLen, next.pos);
        const isCurrencyPipeBoundary =
          open.kind === 'single' && /^\d[\d,.]*\s*\|[\s|]*$/.test(inner);
        if (!isCurrencyPipeBoundary) {
          mathSpans.push({ start: open.pos, end: next.pos + delimLen });
          t += 2;
          continue;
        }
      }
    }
    t += 1;
  }

  const merged: TextSpan[] = [];
  let ci = 0;
  let mi = 0;
  while (ci < codeSpans.length && mi < mathSpans.length) {
    const cSpan = codeSpans[ci]!;
    const mSpan = mathSpans[mi]!;
    if (cSpan.start <= mSpan.start) {
      merged.push(cSpan);
      ci += 1;
    } else {
      merged.push(mSpan);
      mi += 1;
    }
  }
  while (ci < codeSpans.length) {
    merged.push(codeSpans[ci]!);
    ci += 1;
  }
  while (mi < mathSpans.length) {
    merged.push(mathSpans[mi]!);
    mi += 1;
  }

  return merged;
}

function unescapeCellSegment(
  line: string,
  start: number,
  end: number,
  protectedSpans: TextSpan[],
  startSpanIdx: number,
): { text: string; nextSpanIdx: number } {
  let out = '';
  let spanIdx = startSpanIdx;
  let i = start;

  while (spanIdx < protectedSpans.length && (protectedSpans[spanIdx]?.end ?? 0) <= start) {
    spanIdx += 1;
  }

  while (i < end) {
    const span = protectedSpans[spanIdx];
    if (span && i >= span.start && span.start < end) {
      const sliceEnd = Math.min(span.end, end);
      out += line.slice(i, sliceEnd);
      i = sliceEnd;
      if (i >= span.end) {
        spanIdx += 1;
      }
      continue;
    }

    const ch = line[i];
    if (ch === '\\' && i + 1 < end) {
      const next = line[i + 1];
      if (next === '|') {
        out += '|';
        i += 2;
        continue;
      }
      if (next === '\\') {
        out += '\\\\';
        i += 2;
        continue;
      }
    }

    out += ch ?? '';
    i += 1;
  }

  return { text: out.trim(), nextSpanIdx: spanIdx };
}

interface SplitRowResult {
  cells: string[];
  pipeCount: number;
}

function splitTableRowDetailed(line: string): SplitRowResult {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return { cells: [], pipeCount: 0 };
  }

  const protectedSpans = findProtectedSpans(trimmed);
  const hasEscapedPipes = trimmed.includes('\\|');
  const pipeIndices: number[] = [];
  let spanIdx = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const activeSpan = protectedSpans[spanIdx];
    if (activeSpan && i >= activeSpan.start) {
      i = activeSpan.end - 1;
      spanIdx += 1;
      continue;
    }

    if (trimmed[i] === '|' && !isEscapedAt(trimmed, i)) {
      pipeIndices.push(i);
    }
  }

  if (pipeIndices.length === 0) {
    if (!hasEscapedPipes) return { cells: [trimmed], pipeCount: 0 };
    const single = unescapeCellSegment(trimmed, 0, trimmed.length, protectedSpans, 0);
    return { cells: [single.text], pipeCount: 0 };
  }

  let firstIdx = 0;
  let lastIdx = pipeIndices.length;
  let startOffset = 0;
  let endOffset = trimmed.length;

  if (pipeIndices[0] === 0) {
    firstIdx = 1;
    startOffset = 1;
  }
  if (lastIdx > firstIdx && pipeIndices[lastIdx - 1] === trimmed.length - 1) {
    lastIdx -= 1;
    endOffset = trimmed.length - 1;
  }

  const cells: string[] = [];
  let segStart = startOffset;
  let unescapeSpanIdx = 0;

  for (let p = firstIdx; p < lastIdx; p += 1) {
    const pipePos = pipeIndices[p]!;
    if (hasEscapedPipes) {
      const seg = unescapeCellSegment(trimmed, segStart, pipePos, protectedSpans, unescapeSpanIdx);
      cells.push(seg.text);
      unescapeSpanIdx = seg.nextSpanIdx;
    } else {
      cells.push(trimmed.slice(segStart, pipePos).trim());
    }
    segStart = pipePos + 1;
  }

  const finalCell = hasEscapedPipes
    ? unescapeCellSegment(trimmed, segStart, endOffset, protectedSpans, unescapeSpanIdx).text
    : trimmed.slice(segStart, endOffset).trim();
  cells.push(finalCell);

  return { cells, pipeCount: pipeIndices.length };
}

export function splitTableRow(line: string): string[] {
  return splitTableRowDetailed(line).cells;
}

function parseAlignments(delimiterCells: string[]): TableAlign[] | null {
  const alignments: TableAlign[] = [];
  for (const rawCell of delimiterCells) {
    const cell = rawCell.trim();
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const startsColon = cell.startsWith(':');
    const endsColon = cell.endsWith(':');
    if (startsColon && endsColon) {
      alignments.push('center');
    } else if (endsColon) {
      alignments.push('right');
    } else {
      alignments.push('left');
    }
  }
  return alignments;
}

export function parseMarkdownTable(md: string): ParsedMarkdownTable | null {
  if (typeof md !== 'string' || !md.includes('|') || !md.includes('---')) {
    return null;
  }

  const rawLines = md.split(/\r?\n/);
  let firstNonEmpty = 0;
  while (firstNonEmpty < rawLines.length && (rawLines[firstNonEmpty]?.trim().length ?? 0) === 0) {
    firstNonEmpty += 1;
  }
  let lastNonEmpty = rawLines.length - 1;
  while (lastNonEmpty >= firstNonEmpty && (rawLines[lastNonEmpty]?.trim().length ?? 0) === 0) {
    lastNonEmpty -= 1;
  }

  const lines = rawLines.slice(firstNonEmpty, lastNonEmpty + 1);
  if (lines.length < 3) {
    return null;
  }

  for (const line of lines) {
    if (line.trim().length === 0) {
      return null;
    }
  }

  const headerLine = lines[0]!;
  const delimiterLine = lines[1]!;

  if (!TABLE_DELIMITER_ROW_RE.test(delimiterLine)) {
    return null;
  }

  const headerSplit = splitTableRowDetailed(headerLine);
  if (headerSplit.pipeCount === 0 || headerSplit.cells.length < 2) {
    return null;
  }
  if (!headerSplit.cells.some((h) => h.length > 0)) {
    return null;
  }

  const delimiterSplit = splitTableRowDetailed(delimiterLine);
  if (delimiterSplit.cells.length !== headerSplit.cells.length) {
    return null;
  }

  const alignments = parseAlignments(delimiterSplit.cells);
  if (!alignments) {
    return null;
  }

  const colCount = headerSplit.cells.length;
  const rows: string[][] = [];

  for (let r = 2; r < lines.length; r += 1) {
    const rowSplit = splitTableRowDetailed(lines[r]!);
    if (rowSplit.pipeCount === 0) {
      return null;
    }
    const normalized = rowSplit.cells.slice(0, colCount);
    while (normalized.length < colCount) {
      normalized.push('');
    }
    rows.push(normalized);
  }

  if (rows.length === 0) {
    return null;
  }

  return {
    headers: headerSplit.cells,
    alignments,
    rows,
  };
}

export function isMarkdownTable(md: string): boolean {
  return parseMarkdownTable(md) !== null;
}

function escapeCsvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function tableToCsv(table: ParsedMarkdownTable): string {
  const colCount = table.headers.length;
  const lines: string[] = [table.headers.map(escapeCsvCell).join(',')];

  for (const row of table.rows) {
    const cells: string[] = [];
    for (let c = 0; c < colCount; c += 1) {
      cells.push(escapeCsvCell(row[c] ?? ''));
    }
    lines.push(cells.join(','));
  }

  return lines.join('\n');
}

function escapeMarkdownTableCell(raw: string): string {
  const singleLine = raw.replace(/\r?\n/g, ' ').trim();
  const protectedSpans = findProtectedSpans(singleLine);
  let out = '';
  let spanIdx = 0;

  for (let i = 0; i < singleLine.length; i += 1) {
    const span = protectedSpans[spanIdx];
    if (span && i >= span.start) {
      out += singleLine.slice(i, span.end);
      i = span.end - 1;
      spanIdx += 1;
      continue;
    }

    const ch = singleLine[i];
    if (ch === '|' && !isEscapedAt(singleLine, i)) {
      out += '\\|';
    } else {
      out += ch ?? '';
    }
  }

  return out;
}

export function tableToMarkdown(table: ParsedMarkdownTable): string {
  const colCount = table.headers.length;
  const headerLine = `| ${table.headers.map(escapeMarkdownTableCell).join(' | ')} |`;

  const delimTokens: string[] = [];
  for (let c = 0; c < colCount; c += 1) {
    const align = table.alignments[c] ?? 'left';
    if (align === 'center') delimTokens.push(':---:');
    else if (align === 'right') delimTokens.push('---:');
    else delimTokens.push(':---');
  }
  const delimiterLine = `| ${delimTokens.join(' | ')} |`;

  const bodyLines = table.rows.map((row) => {
    const cells: string[] = [];
    for (let c = 0; c < colCount; c += 1) {
      cells.push(escapeMarkdownTableCell(row[c] ?? ''));
    }
    return `| ${cells.join(' | ')} |`;
  });

  return [headerLine, delimiterLine, ...bodyLines].join('\n');
}

// ---------------------------------------------------------------------------
// 4. Visual Block Classification, Title Extraction & Structural Validation
// ---------------------------------------------------------------------------

export type VisualBlockKind = 'svg' | 'chart';

const VALID_CHART_TYPES: ReadonlySet<string> = new Set([
  'bar',
  'horizontal_bar',
  'line',
  'area',
  'pie',
  'donut',
  'scatter',
  'radar',
]);

const ALLOWED_SVG_ELEMENTS: ReadonlySet<string> = new Set([
  'svg',
  'g',
  'defs',
  'title',
  'desc',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'marker',
  'lineargradient',
  'radialgradient',
  'stop',
  'clippath',
  'pattern',
  'mask',
  'symbol',
  'use',
]);

const DRAWABLE_SVG_ELEMENTS: ReadonlySet<string> = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'use',
]);

const NON_VISUAL_SVG_CONTAINERS: ReadonlySet<string> = new Set([
  'defs',
  'marker',
  'clippath',
  'mask',
  'pattern',
  'symbol',
  'lineargradient',
  'radialgradient',
]);

const INTERNAL_SVG_HREF_RE = /^#([A-Za-z_][\w-]*)$/;

export function getVisualBlockKind(
  block: Pick<NoteBlock, 'type' | 'codeLang'>,
): VisualBlockKind | null {
  if (block.type !== 'code') return null;
  const lang = block.codeLang?.trim().toLowerCase();
  if (lang === 'svg' || lang === 'svg+xml' || lang === 'xml+svg') return 'svg';
  if (lang === 'chart' || lang === 'chart-json') return 'chart';
  return null;
}

export function isVisualBlock(block: Pick<NoteBlock, 'type' | 'codeLang'>): boolean {
  return getVisualBlockKind(block) !== null;
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json|chart)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i);
  return match?.[1] !== undefined ? match[1].trim() : trimmed;
}

function stripSvgFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:svg|xml|html)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i);
  return fenced?.[1] !== undefined ? fenced[1].trim() : trimmed;
}

function decodeBasicXmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export function extractVisualTitle(kind: VisualBlockKind, source: string): string | null {
  if (typeof source !== 'string' || source.trim().length === 0) return null;
  if (kind === 'chart') {
    try {
      const parsed: unknown = JSON.parse(stripJsonFences(source));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const title = (parsed as Record<string, unknown>).title;
        if (typeof title === 'string' && title.trim().length > 0) return title.trim();
      }
    } catch {
      return null;
    }
    return null;
  }
  const match = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match?.[1]) return null;
  const stripped = match[1]
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?(?:<\/style\s*>|$)/gi, '')
    .replace(/<[^>]*>/g, '');
  const decoded = decodeBasicXmlEntities(stripped).replace(/\s+/g, ' ').trim();
  return decoded.length > 0 ? decoded : null;
}

export function validateChartVisualSpec(
  rawJson: string,
): { ok: true; chartType: string; title: string | null } | { ok: false; error: string } {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    return { ok: false, error: 'Empty chart specification' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFences(rawJson));
  } catch {
    return { ok: false, error: 'Chart data format is invalid' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'Chart data must be a structured chart definition' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.chartType !== 'string' || !VALID_CHART_TYPES.has(obj.chartType)) {
    return { ok: false, error: `Unsupported chartType: ${String(obj.chartType ?? '')}` };
  }
  if (!Array.isArray(obj.series) || obj.series.length === 0) {
    return { ok: false, error: 'Chart specification requires at least one data series' };
  }

  let hasData = false;
  let firstSeriesPositivePieSlice = false;

  for (let sIdx = 0; sIdx < obj.series.length; sIdx += 1) {
    const rawSeries = obj.series[sIdx];
    if (typeof rawSeries !== 'object' || rawSeries === null || Array.isArray(rawSeries)) {
      return { ok: false, error: 'Each chart series must be an object' };
    }
    const sObj = rawSeries as Record<string, unknown>;
    if (sObj.values !== undefined) {
      if (!Array.isArray(sObj.values)) {
        return { ok: false, error: 'Chart series values must be an array' };
      }
      for (const entry of sObj.values) {
        if (entry === null) continue;
        if (typeof entry !== 'number' || !Number.isFinite(entry)) {
          return { ok: false, error: 'Chart series values must contain only finite numbers or null' };
        }
        hasData = true;
        if (sIdx === 0 && entry > 0) firstSeriesPositivePieSlice = true;
      }
    }
    if (sObj.points !== undefined) {
      if (!Array.isArray(sObj.points)) {
        return { ok: false, error: 'Chart series points must be an array' };
      }
      for (const item of sObj.points) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          return { ok: false, error: 'Each scatter point must be an object with numeric x and y' };
        }
        const p = item as Record<string, unknown>;
        if (
          typeof p.x !== 'number' ||
          !Number.isFinite(p.x) ||
          typeof p.y !== 'number' ||
          !Number.isFinite(p.y)
        ) {
          return { ok: false, error: 'Scatter point x and y must be finite numbers' };
        }
        if (obj.chartType === 'scatter') hasData = true;
      }
    }
  }

  if (!hasData) {
    return { ok: false, error: 'Chart series requires at least one numeric data point' };
  }
  if ((obj.chartType === 'pie' || obj.chartType === 'donut') && !firstSeriesPositivePieSlice) {
    return { ok: false, error: `Unable to render ${obj.chartType} chart with provided values` };
  }

  const title = typeof obj.title === 'string' && obj.title.trim().length > 0 ? obj.title.trim() : null;
  return { ok: true, chartType: obj.chartType, title };
}

export function validateSvgVisualMarkup(
  rawSvg: string,
): { ok: true; title: string | null } | { ok: false; error: string } {
  if (typeof rawSvg !== 'string' || rawSvg.trim().length === 0) {
    return { ok: false, error: 'Empty SVG input' };
  }
  const stripped = stripSvgFences(rawSvg);
  const startMatch = stripped.match(/<svg\b/i);
  if (!startMatch || startMatch.index === undefined) {
    return { ok: false, error: 'No <svg> root element found' };
  }
  const endRe = /<\/svg\s*>/gi;
  let lastEnd = -1;
  let m: RegExpExecArray | null = endRe.exec(stripped);
  while (m !== null) {
    lastEnd = m.index + m[0].length;
    m = endRe.exec(stripped);
  }
  if (lastEnd <= startMatch.index) {
    return { ok: false, error: 'No <svg> root element found' };
  }

  const xml = stripped
    .slice(startMatch.index, lastEnd)
    .replace(/&nbsp;/gi, '&#160;')
    .replace(/&(?!(?:#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos);)/g, '&amp;');

  interface OpenFrame {
    tagName: string;
    lowerTag: string;
    ignoredSubtree: boolean;
  }

  const stack: OpenFrame[] = [];
  let seenRoot = false;
  let hasDrawable = false;
  let i = 0;
  const n = xml.length;

  while (i < n) {
    if (xml[i] !== '<') {
      i += 1;
      continue;
    }
    if (seenRoot && stack.length === 0) {
      return { ok: false, error: 'Malformed SVG XML syntax' };
    }
    if (xml.startsWith('<!--', i)) {
      const endComment = xml.indexOf('-->', i + 4);
      if (endComment === -1) return { ok: false, error: 'Malformed SVG XML syntax' };
      i = endComment + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', i)) {
      const endCdata = xml.indexOf(']]>', i + 9);
      if (endCdata === -1) return { ok: false, error: 'Malformed SVG XML syntax' };
      i = endCdata + 3;
      continue;
    }
    if (xml.startsWith('<!', i) || xml.startsWith('<?', i)) {
      return { ok: false, error: 'Malformed SVG XML syntax' };
    }

    if (xml[i + 1] === '/') {
      i += 2;
      const nameStart = i;
      while (i < n && /[\w:.-]/.test(xml[i] ?? '')) i += 1;
      const closeName = xml.slice(nameStart, i);
      if (!closeName) return { ok: false, error: 'Malformed SVG XML syntax' };
      while (i < n && /\s/.test(xml[i] ?? '')) i += 1;
      if (xml[i] !== '>') return { ok: false, error: 'Malformed SVG XML syntax' };
      i += 1;
      const openFrame = stack.pop();
      if (!openFrame || openFrame.tagName !== closeName) {
        return { ok: false, error: 'Malformed SVG XML syntax' };
      }
      continue;
    }

    i += 1;
    const nameStart = i;
    if (i >= n || !/[A-Za-z_]/.test(xml[i] ?? '')) {
      return { ok: false, error: 'Malformed SVG XML syntax' };
    }
    while (i < n && /[\w:.-]/.test(xml[i] ?? '')) i += 1;
    const tagName = xml.slice(nameStart, i);
    const colonIdx = tagName.indexOf(':');
    const lowerTag = (colonIdx >= 0 ? tagName.slice(colonIdx + 1) : tagName).toLowerCase();
    if (!seenRoot) {
      if (lowerTag !== 'svg') return { ok: false, error: 'Malformed SVG XML syntax' };
      seenRoot = true;
    }

    let selfClosing = false;
    let useHasValidInternalHref = false;
    let useHasUnsafeHref = false;

    while (i < n) {
      while (i < n && /\s/.test(xml[i] ?? '')) i += 1;
      if (i >= n) return { ok: false, error: 'Malformed SVG XML syntax' };
      if (xml[i] === '>') {
        i += 1;
        break;
      }
      if (xml[i] === '/' && xml[i + 1] === '>') {
        selfClosing = true;
        i += 2;
        break;
      }

      const attrStart = i;
      if (!/[A-Za-z_]/.test(xml[i] ?? '')) return { ok: false, error: 'Malformed SVG XML syntax' };
      while (i < n && /[\w:.-]/.test(xml[i] ?? '')) i += 1;
      const attrName = xml.slice(attrStart, i).toLowerCase();
      if (!attrName) return { ok: false, error: 'Malformed SVG XML syntax' };

      while (i < n && /\s/.test(xml[i] ?? '')) i += 1;
      if (xml[i] !== '=') return { ok: false, error: 'Malformed SVG XML syntax' };
      i += 1;
      while (i < n && /\s/.test(xml[i] ?? '')) i += 1;

      const quote = xml[i];
      if (quote !== '"' && quote !== "'") return { ok: false, error: 'Malformed SVG XML syntax' };
      i += 1;
      const closeQuote = xml.indexOf(quote, i);
      if (closeQuote === -1) return { ok: false, error: 'Malformed SVG XML syntax' };
      const attrVal = xml.slice(i, closeQuote);
      if (attrVal.includes('<')) return { ok: false, error: 'Malformed SVG XML syntax' };
      i = closeQuote + 1;

      if (lowerTag === 'use' && (attrName === 'href' || attrName === 'xlink:href' || attrName.endsWith(':href'))) {
        if (INTERNAL_SVG_HREF_RE.test(attrVal.trim())) {
          useHasValidInternalHref = true;
        } else {
          useHasUnsafeHref = true;
        }
      }
    }

    const parentIgnored = stack.length > 0 ? stack[stack.length - 1]!.ignoredSubtree : false;
    const isAllowed = ALLOWED_SVG_ELEMENTS.has(lowerTag);
    const isIgnoredSubtree =
      parentIgnored || !isAllowed || NON_VISUAL_SVG_CONTAINERS.has(lowerTag);

    if (!isIgnoredSubtree && DRAWABLE_SVG_ELEMENTS.has(lowerTag)) {
      if (lowerTag !== 'use' || (useHasValidInternalHref && !useHasUnsafeHref)) {
        hasDrawable = true;
      }
    }

    if (!selfClosing) {
      stack.push({ tagName, lowerTag, ignoredSubtree: isIgnoredSubtree });
    }
  }

  if (!seenRoot || stack.length !== 0) {
    return { ok: false, error: 'Malformed SVG XML syntax' };
  }
  if (!hasDrawable) {
    return { ok: false, error: 'SVG contains no drawable geometry or text' };
  }
  return { ok: true, title: extractVisualTitle('svg', xml) };
}

export function isValidVisualContent(kind: VisualBlockKind, content: string): boolean {
  if (kind === 'svg') {
    return validateSvgVisualMarkup(content).ok;
  }
  return validateChartVisualSpec(content).ok;
}

// ---------------------------------------------------------------------------
// 5. Canonical List Tree Parser, Continuous Numbering & Heading Cleanup
// ---------------------------------------------------------------------------

export interface ParsedListTreeItem {
  text: string;
  children: ParsedListTree[];
}

export interface ParsedListTree {
  kind: 'bullet' | 'numbered';
  explicitStart: number | null;
  items: ParsedListTreeItem[];
}

export const MAX_LIST_NESTING_DEPTH = 6;

const MAX_ORDERED_LIST_START = 1_000_000;
const LIST_ORDERED_MARKER_RE = /^(\d+)[.)][ \t]/;
const LIST_BULLET_MARKER_RE = /^[-*•][ \t]/;
const LIST_ORDERED_LINE_RE = /^(\d+)[.)](?:[ \t]|$)/;
const LIST_BULLET_LINE_RE = /^[-*•](?:[ \t]|$)/;
const LEADING_HEADING_HASHES_RE = /^\s*#{1,6}(?:\s+|$)/;
const MARKDOWN_LINK_SAFE_RE =
  /\[([^[\]\n]+)\]\(([^()\s\n]+(?:\([^()\s\n]*\)[^()\s\n]*)*)\)/g;
const INLINE_PAREN_LATEX_RE = /\\\(((?:[^\\\n]|\\(?![()]))+)\\\)/g;
const INLINE_DISPLAY_MATH_RE = /\$\$((?:[^$\n]|\$(?!\$))+)\$\$/g;
const INLINE_SINGLE_MATH_RE =
  /(?<!\\)(?<!\$)(?<!\d)\$(?!\$|\s)((?:\\.|[^$\\\n])+?)(?<![\s(\[{])\$(?!\$|\d)/g;

function measureLineIndent(line: string): number {
  let cols = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ') cols += 1;
    else if (ch === '\t') cols += 2;
    else break;
  }
  return cols;
}

function parseListLineMarker(trimmed: string): {
  kind: 'bullet' | 'numbered' | null;
  num: number | null;
  text: string;
} {
  const orderedMatch = LIST_ORDERED_LINE_RE.exec(trimmed);
  if (orderedMatch) {
    const num = Number(orderedMatch[1]);
    if (Number.isInteger(num) && num >= 1 && num <= MAX_ORDERED_LIST_START) {
      return {
        kind: 'numbered',
        num,
        text: trimmed.slice(orderedMatch[0].length).trimStart(),
      };
    }
  }
  const bulletMatch = LIST_BULLET_LINE_RE.exec(trimmed);
  if (bulletMatch) {
    return {
      kind: 'bullet',
      num: null,
      text: trimmed.slice(bulletMatch[0].length).trimStart(),
    };
  }
  return { kind: null, num: null, text: trimmed };
}

function isOrderedListMarker(trimmed: string): boolean {
  const match = LIST_ORDERED_MARKER_RE.exec(trimmed);
  if (!match) return false;
  const num = Number(match[1]);
  return Number.isInteger(num) && num >= 1 && num <= MAX_ORDERED_LIST_START;
}

function isBulletListMarker(trimmed: string): boolean {
  return LIST_BULLET_MARKER_RE.test(trimmed);
}

export function parseMarkdownListTree(
  contentMd: string,
  defaultKind: 'bullet' | 'numbered',
): ParsedListTree {
  const root: ParsedListTree = {
    kind: defaultKind,
    explicitStart: null,
    items: [],
  };

  if (typeof contentMd !== 'string' || contentMd.length === 0) {
    return root;
  }

  const rawLines = contentMd.split(/\r?\n/);
  const nonEmpty: Array<{ rawIndent: number; trimmed: string }> = [];
  let baseIndent = Number.POSITIVE_INFINITY;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const rawIndent = measureLineIndent(rawLine);
    if (rawIndent < baseIndent) baseIndent = rawIndent;
    nonEmpty.push({ rawIndent, trimmed });
  }

  if (nonEmpty.length === 0) {
    return root;
  }

  interface ListStackFrame {
    indent: number;
    list: ParsedListTree;
  }

  const stack: ListStackFrame[] = [{ indent: 0, list: root }];

  for (const entry of nonEmpty) {
    const indent = entry.rawIndent - baseIndent;
    const { kind, num, text } = parseListLineMarker(entry.trimmed);

    while (stack.length > 1 && indent < stack[stack.length - 1]!.indent) {
      stack.pop();
    }

    const top = stack[stack.length - 1]!;

    if (
      indent > top.indent &&
      top.list.items.length > 0 &&
      stack.length < MAX_LIST_NESTING_DEPTH
    ) {
      const parentItem = top.list.items[top.list.items.length - 1]!;
      const childKind: 'bullet' | 'numbered' = kind ?? top.list.kind;
      const lastChild = parentItem.children[parentItem.children.length - 1];
      if (lastChild && lastChild.kind === childKind) {
        lastChild.items.push({ text, children: [] });
        stack.push({ indent, list: lastChild });
      } else {
        const childList: ParsedListTree = {
          kind: childKind,
          explicitStart: childKind === 'numbered' ? num : null,
          items: [{ text, children: [] }],
        };
        parentItem.children.push(childList);
        stack.push({ indent, list: childList });
      }
      continue;
    }

    if (
      indent <= top.indent &&
      stack.length > 1 &&
      kind !== null &&
      kind !== top.list.kind
    ) {
      stack.pop();
      const parentFrame = stack[stack.length - 1]!;
      const parentItem = parentFrame.list.items[parentFrame.list.items.length - 1];
      if (parentItem) {
        const siblingChild: ParsedListTree = {
          kind,
          explicitStart: kind === 'numbered' ? num : null,
          items: [{ text, children: [] }],
        };
        parentItem.children.push(siblingChild);
        stack.push({ indent, list: siblingChild });
        continue;
      }
    }

    if (top.list === root && root.items.length === 0 && defaultKind === 'numbered' && num !== null) {
      root.explicitStart = num;
    }
    top.list.items.push({ text, children: [] });
  }

  return root;
}

export function resolveOrderedListStart(
  prevWasNumbered: boolean,
  runningNext: number,
  explicitStart: number | null,
): number {
  if (prevWasNumbered) return runningNext;
  return explicitStart !== null && explicitStart > 1 ? explicitStart : 1;
}

const COLORED_HIGHLIGHT_EXPORT_RE =
  /==\[(amber|blue|green|rose|purple|#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?)\](?!\((?:https?:\/\/|mailto:|\/|\.{1,2}\/|#)(?:[^)=\s\n]|=(?!=))+\))([^=\n](?:[^=\n]|=(?!=))*)==/g;

function normalizeHighlightsForExport(text: string): string {
  return stripEditorOnlyTags(text).replace(COLORED_HIGHLIGHT_EXPORT_RE, '==$2==');
}

function stripLeadingHeadingHashes(text: string): string {
  return text.replace(LEADING_HEADING_HASHES_RE, '').replace(/\r?\n+/g, ' ').trim();
}

export function stripHeadingMarkdown(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const cleaned = normalizeHighlightsForExport(stripLeadingHeadingHashes(raw))
    .replace(/==([^=\n](?:[^=\n]|=(?!=))*)==/g, '$1')
    .replace(/<\/?mark>/gi, '')
    .replace(/<\/?u>/gi, '')
    .replace(MARKDOWN_LINK_SAFE_RE, '$1')
    .replace(INLINE_PAREN_LATEX_RE, '$1')
    .replace(INLINE_DISPLAY_MATH_RE, '$1')
    .replace(INLINE_SINGLE_MATH_RE, '$1')
    .replace(/\\vec\{([^{}\n]+)\}/g, '$1')
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ');
  return decodeMarkdownText(cleaned).trim();
}

// ---------------------------------------------------------------------------
// 6. Rich Formatted Answer Segment & Inline Parsing
// ---------------------------------------------------------------------------

export type FormattedInline =
  | { kind: 'text'; value: string }
  | { kind: 'strong'; value: string }
  | { kind: 'em'; value: string }
  | { kind: 'strike'; value: string }
  | { kind: 'underline'; value: string }
  | { kind: 'highlight'; value: string; color: HighlightColor }
  | { kind: 'code'; value: string }
  | { kind: 'math'; tex: string; display: boolean };

export type FormattedAnswerSegment =
  | { kind: 'heading'; level: 2 | 3; inlines: FormattedInline[]; rawText?: string }
  | { kind: 'paragraph'; inlines: FormattedInline[]; rawText?: string }
  | { kind: 'bullets'; items: FormattedInline[][]; rawItems?: string[]; tree?: ParsedListTree }
  | { kind: 'numbered'; items: FormattedInline[][]; rawItems?: string[]; tree?: ParsedListTree }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'math'; tex: string }
  | { kind: 'table'; table: ParsedMarkdownTable }
  | { kind: 'visual'; visualKind: 'svg' | 'chart'; source: string }
  | { kind: 'divider' };

const INLINE_HIGHLIGHT_PREFIX_RE =
  /^\[(amber|blue|green|rose|purple|#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?)\](?!\((?:https?:\/\/|mailto:|\/|\.{1,2}\/|#)[^)\s\n]+\))([\s\S]+)$/;

const FORMATTED_INLINE_TOKEN_RE =
  /(\*\*\*`[^`\n]+`\*\*\*|\*\*`[^`\n]+`\*\*|\*`[^`\n]+`\*|\*\*\*(?!\*|\s)(?:[^*\n]|\*(?!\*\*))+(?<!\s)\*\*\*|\*\*(?!\*|\s)(?:[^*\n]|\*(?!\*))+(?<!\s)\*\*|\*(?!\*|\s)[^*\n]+(?<!\s)\*|`[^`\n]+`|\$\$(?:[^$\n]|\$(?!\$))+\$\$|(?<!\\)(?<!\$)(?<!\d)\$(?!\$|\s)(?:\\.|[^$\\\n])+?(?<![\s(\[{])\$(?!\$|\d)|\\\((?:[^\\\n]|\\(?![()]))+\\\)|==(?:\[(?:amber|blue|green|rose|purple|#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?)\])?[^=\n](?:[^=\n]|=(?!=))*==|<mark>[^<\n]+<\/mark>|~~[^~\n](?:[^~\n]|~(?!~))*~~|<u>[^<\n]+<\/u>)/g;

export { stripEditorOnlyTags };

export function parseFormattedInlines(source: string): FormattedInline[] {
  // Size, color and drawings are editor-only styling; hide their tags elsewhere.
  const input = stripEditorOnlyTags(source);
  const out: FormattedInline[] = [];
  let lastIndex = 0;

  for (const match of input.matchAll(FORMATTED_INLINE_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) out.push({ kind: 'text', value: input.slice(lastIndex, idx) });
    const raw = match[0];
    if (raw.startsWith('$$') && raw.endsWith('$$')) {
      out.push({ kind: 'math', tex: raw.slice(2, -2).trim(), display: true });
    } else if (raw.startsWith('$') && raw.endsWith('$')) {
      out.push({ kind: 'math', tex: raw.slice(1, -1).trim(), display: false });
    } else if (raw.startsWith('\\(') && raw.endsWith('\\)')) {
      out.push({ kind: 'math', tex: raw.slice(2, -2).trim(), display: false });
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      out.push({ kind: 'code', value: raw.slice(1, -1) });
    } else if (raw.startsWith('***') && raw.endsWith('***') && raw.length > 6) {
      out.push({ kind: 'strong', value: raw.slice(3, -3) });
    } else if (raw.startsWith('**') && raw.endsWith('**') && raw.length > 4) {
      out.push({ kind: 'strong', value: raw.slice(2, -2) });
    } else if (raw.startsWith('*') && raw.endsWith('*') && raw.length > 2) {
      out.push({ kind: 'em', value: raw.slice(1, -1) });
    } else if (raw.startsWith('==') && raw.endsWith('==')) {
      const inner = raw.slice(2, -2);
      const colorMatch = inner.match(INLINE_HIGHLIGHT_PREFIX_RE);
      if (colorMatch) {
        out.push({
          kind: 'highlight',
          color: normalizeHighlightColor(colorMatch[1]),
          value: colorMatch[2]!,
        });
      } else {
        out.push({ kind: 'highlight', color: 'amber', value: inner });
      }
    } else if (raw.startsWith('<mark>') && raw.endsWith('</mark>')) {
      out.push({ kind: 'highlight', color: 'amber', value: raw.slice(6, -7) });
    } else if (raw.startsWith('~~') && raw.endsWith('~~')) {
      out.push({ kind: 'strike', value: raw.slice(2, -2) });
    } else if (raw.startsWith('<u>') && raw.endsWith('</u>')) {
      out.push({ kind: 'underline', value: raw.slice(3, -4) });
    } else {
      out.push({ kind: 'text', value: raw });
    }
    lastIndex = idx + raw.length;
  }

  if (lastIndex < input.length) out.push({ kind: 'text', value: input.slice(lastIndex) });
  return out.length > 0 ? out : [{ kind: 'text', value: input }];
}

const QA_HEADING_PREFIX_RE = /^(#{1,6})[ \t]/;
const QA_DIVIDER_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;

function matchQaHeading(trimmed: string): { level: 2 | 3; rawText: string } | null {
  const match = QA_HEADING_PREFIX_RE.exec(trimmed);
  if (!match) return null;
  const rawText = trimmed.slice(match[0].length).trim();
  if (!rawText) return null;
  const level: 2 | 3 = match[1]!.length <= 2 ? 2 : 3;
  return { level, rawText };
}

function hasMarkdownTableStartAt(lines: readonly string[], startIdx: number): boolean {
  const headerLine = (lines[startIdx] ?? '').trim();
  const delimLine = (lines[startIdx + 1] ?? '').trim();
  const firstBodyLine = (lines[startIdx + 2] ?? '').trim();
  if (
    !headerLine.includes('|') ||
    !TABLE_DELIMITER_ROW_RE.test(delimLine) ||
    !firstBodyLine.includes('|')
  ) {
    return false;
  }
  return parseMarkdownTable(`${headerLine}\n${delimLine}\n${firstBodyLine}`) !== null;
}

function tryConsumeMarkdownTable(
  lines: readonly string[],
  startIdx: number,
): { table: ParsedMarkdownTable; nextIdx: number } | null {
  if (!hasMarkdownTableStartAt(lines, startIdx)) return null;
  const headerLine = lines[startIdx]!;
  const delimLine = lines[startIdx + 1]!;
  const collected: string[] = [headerLine, delimLine, lines[startIdx + 2]!];
  let nextIdx = startIdx + 3;

  while (nextIdx < lines.length) {
    const candidate = (lines[nextIdx] ?? '').trim();
    if (
      !candidate ||
      !candidate.includes('|') ||
      candidate.startsWith('```') ||
      candidate.startsWith('$$') ||
      candidate.startsWith('\\[') ||
      matchQaHeading(candidate) !== null ||
      QA_DIVIDER_RE.test(candidate) ||
      isBulletListMarker(candidate) ||
      isOrderedListMarker(candidate)
    ) {
      break;
    }
    if (parseMarkdownTable(`${headerLine}\n${delimLine}\n${candidate}`) === null) {
      break;
    }
    collected.push(lines[nextIdx]!);
    nextIdx += 1;
  }

  const parsed = parseMarkdownTable(collected.join('\n'));
  return parsed ? { table: parsed, nextIdx } : null;
}

export function parseFormattedAnswerSegments(contentMd: string): FormattedAnswerSegment[] {
  const lines = contentMd.replace(/\r\n/g, '\n').split('\n');
  const segments: FormattedAnswerSegment[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const primaryLang = lang.split(/\s+/)[0]?.toLowerCase() ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      const body = codeLines.join('\n');
      if (primaryLang === 'svg' || primaryLang === 'svg+xml' || primaryLang === 'xml+svg') {
        segments.push({ kind: 'visual', visualKind: 'svg', source: body });
      } else if (primaryLang === 'chart' || primaryLang === 'chart-json') {
        segments.push({ kind: 'visual', visualKind: 'chart', source: body });
      } else {
        segments.push({ kind: 'code', language: lang, code: body });
      }
      continue;
    }

    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const closeDelim = trimmed.startsWith('$$') ? '$$' : '\\]';
      if (trimmed.endsWith(closeDelim) && trimmed.length > 4) {
        segments.push({ kind: 'math', tex: trimmed.slice(2, -2).trim() });
        i += 1;
        continue;
      }
      const mathLines: string[] = [trimmed.slice(2)];
      i += 1;
      while (i < lines.length) {
        const cur = (lines[i] ?? '').trim();
        if (cur.endsWith(closeDelim)) {
          mathLines.push(cur.slice(0, -2));
          i += 1;
          break;
        }
        mathLines.push(lines[i] ?? '');
        i += 1;
      }
      segments.push({ kind: 'math', tex: mathLines.join('\n').trim() });
      continue;
    }

    const headingMatch = matchQaHeading(trimmed);
    if (headingMatch) {
      segments.push({
        kind: 'heading',
        level: headingMatch.level,
        inlines: parseFormattedInlines(headingMatch.rawText),
        rawText: headingMatch.rawText,
      });
      i += 1;
      continue;
    }

    if (QA_DIVIDER_RE.test(trimmed)) {
      segments.push({ kind: 'divider' });
      i += 1;
      continue;
    }

    const tableMatch = tryConsumeMarkdownTable(lines, i);
    if (tableMatch) {
      segments.push({ kind: 'table', table: tableMatch.table });
      i = tableMatch.nextIdx;
      continue;
    }

    const isStartBullet = isBulletListMarker(trimmed);
    const isStartOrdered = !isStartBullet && isOrderedListMarker(trimmed);
    if (isStartBullet || isStartOrdered) {
      const listKind: 'bullet' | 'numbered' = isStartBullet ? 'bullet' : 'numbered';
      const baseIndent = measureLineIndent(rawLine);
      const collectedRaw: string[] = [rawLine];
      i += 1;

      while (i < lines.length) {
        const curRaw = lines[i] ?? '';
        const curTrimmed = curRaw.trim();
        if (!curTrimmed) {
          let peek = i + 1;
          while (peek < lines.length && (lines[peek] ?? '').trim().length === 0) {
            peek += 1;
          }
          if (peek < lines.length) {
            const peekRaw = lines[peek] ?? '';
            const peekTrimmed = peekRaw.trim();
            const peekIndent = measureLineIndent(peekRaw);
            if (
              peekIndent > baseIndent &&
              (isBulletListMarker(peekTrimmed) || isOrderedListMarker(peekTrimmed))
            ) {
              i = peek;
              continue;
            }
          }
          break;
        }

        const curIndent = measureLineIndent(curRaw);
        const curIsBullet = isBulletListMarker(curTrimmed);
        const curIsOrdered = !curIsBullet && isOrderedListMarker(curTrimmed);

        if (curIndent > baseIndent) {
          if (curIsBullet || curIsOrdered) {
            collectedRaw.push(curRaw);
            i += 1;
            continue;
          }
          break;
        }

        if (
          (listKind === 'bullet' && curIsBullet) ||
          (listKind === 'numbered' && curIsOrdered)
        ) {
          collectedRaw.push(curRaw);
          i += 1;
          continue;
        }
        break;
      }

      const tree = parseMarkdownListTree(collectedRaw.join('\n'), listKind);
      const rawItems = tree.items.map((item) => item.text);
      const items = rawItems.map((rawItem) => parseFormattedInlines(rawItem));
      segments.push({
        kind: listKind === 'bullet' ? 'bullets' : 'numbered',
        items,
        rawItems,
        tree,
      });
      continue;
    }

    const paraLines: string[] = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = (lines[i] ?? '').trim();
      if (
        !next ||
        next.startsWith('```') ||
        next.startsWith('$$') ||
        next.startsWith('\\[') ||
        matchQaHeading(next) !== null ||
        QA_DIVIDER_RE.test(next) ||
        isBulletListMarker(next) ||
        isOrderedListMarker(next) ||
        hasMarkdownTableStartAt(lines, i)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    const rawText = paraLines.join(' ');
    segments.push({ kind: 'paragraph', inlines: parseFormattedInlines(rawText), rawText });
  }
  return segments;
}

// ---------------------------------------------------------------------------
// 7. Lecture Markdown Formatting & Browser Export
// ---------------------------------------------------------------------------

function serializeListTreeLines(
  tree: ParsedListTree,
  depth: number,
  startNumber: number,
  firstItemPrefix: string,
  formatItemText: (raw: string) => string,
): string[] {
  const out: string[] = [];
  const indent = '  '.repeat(depth);
  let num = startNumber;
  for (let i = 0; i < tree.items.length; i += 1) {
    const item = tree.items[i]!;
    const marker = tree.kind === 'numbered' ? `${num}. ` : '- ';
    const prefix = depth === 0 && i === 0 ? firstItemPrefix : '';
    out.push(`${indent}${marker}${prefix}${formatItemText(item.text)}`);
    if (tree.kind === 'numbered') {
      num += 1;
    }
    for (const child of item.children) {
      const childStart =
        child.kind === 'numbered' && child.explicitStart !== null && child.explicitStart > 1
          ? child.explicitStart
          : 1;
      out.push(
        ...serializeListTreeLines(child, depth + 1, childStart, '', formatItemText),
      );
    }
  }
  return out;
}

function serializeListTreeHtml(tree: ParsedListTree, startNumber: number): string {
  const tag = tree.kind === 'bullet' ? 'ul' : 'ol';
  const startAttr = tree.kind === 'numbered' && startNumber > 1 ? ` start="${startNumber}"` : '';
  const itemsHtml = tree.items
    .map((item) => {
      const textHtml = escapeHtml(stripInlineFormatting(item.text));
      const childrenHtml = item.children
        .map((child) => {
          const childStart =
            child.kind === 'numbered' && child.explicitStart !== null && child.explicitStart > 1
              ? child.explicitStart
              : 1;
          return serializeListTreeHtml(child, childStart);
        })
        .join('');
      return `<li>${textHtml}${childrenHtml}</li>`;
    })
    .join('');
  return `<${tag}${startAttr}>${itemsHtml}</${tag}>`;
}

const SCREEN_CAPTURE_BLURRED_NOTICE = 'Selected area blurred for privacy.';

function resolveScreenCaptureExportParts(
  block: Pick<NoteBlock, 'type' | 'codeLang' | 'contentMd'>,
): { title: string; detail: string } {
  const summary = getScreenCaptureExportSummary(block);
  let detail = '';
  if (summary.summary) {
    detail = summary.summary;
  } else if (summary.redacted) {
    detail = SCREEN_CAPTURE_BLURRED_NOTICE;
  }
  return { title: summary.title, detail };
}

function formatScreenCaptureMarkdownLines(
  block: Pick<NoteBlock, 'type' | 'codeLang' | 'contentMd'>,
  tsChip = '',
  boldTitle = false,
): string[] {
  const { title, detail } = resolveScreenCaptureExportParts(block);
  const safeTitle = escapeMarkdownText(title);
  let header: string;
  if (boldTitle) {
    header = `> **Captured screen: ${safeTitle}**`;
  } else if (tsChip) {
    header = `> **Captured screen** ${tsChip}: ${safeTitle}`;
  } else {
    header = `> **Captured screen:** ${safeTitle}`;
  }
  const result = [header];
  if (detail) {
    result.push(`> ${escapeMarkdownText(detail)}`);
  }
  result.push('');
  return result;
}

export function formatLectureMarkdown(
  lecture: Lecture | undefined,
  blocks: readonly NoteBlock[],
): string {
  const lines: string[] = [];
  if (lecture) {
    lines.push(`# ${lecture.title}`, '');
  }
  let prevWasNumbered = false;
  let runningNumber = 1;

  for (const b of blocks) {
    if (b.status === 'retracted') continue;
    if (b.type !== 'numbered') {
      prevWasNumbered = false;
      runningNumber = 1;
    }
    if (b.type === 'code') {
      if (isScreenCaptureBlock(b)) {
        lines.push(...formatScreenCaptureMarkdownLines(b, '', true));
        continue;
      }
      lines.push(`\`\`\`${b.codeLang ?? ''}`, b.contentMd, '```', '');
      continue;
    }
    if (b.type === 'math') {
      const inner = stripDisplayMath(b.contentMd);
      lines.push('$$', inner, '$$', '');
      continue;
    }
    const normalizedMd = normalizeHighlightsForExport(b.contentMd);
    if (b.type === 'h1') lines.push(`# ${stripLeadingHeadingHashes(normalizedMd)}`, '');
    else if (b.type === 'h2') lines.push(`## ${stripLeadingHeadingHashes(normalizedMd)}`, '');
    else if (b.type === 'h3') lines.push(`### ${stripLeadingHeadingHashes(normalizedMd)}`, '');
    else if (b.type === 'bullet') {
      const tree = parseMarkdownListTree(b.contentMd, 'bullet');
      const bulletLines = serializeListTreeLines(tree, 0, 1, '', normalizeHighlightsForExport);
      if (bulletLines.length > 0) lines.push(...bulletLines, '');
    } else if (b.type === 'numbered') {
      const tree = parseMarkdownListTree(b.contentMd, 'numbered');
      const start = resolveOrderedListStart(prevWasNumbered, runningNumber, tree.explicitStart);
      const numLines = serializeListTreeLines(tree, 0, start, '', normalizeHighlightsForExport);
      if (numLines.length > 0) lines.push(...numLines, '');
      runningNumber = start + Math.max(1, tree.items.length);
      prevWasNumbered = true;
    } else if (b.type === 'callout') {
      const calloutLines = normalizedMd.split(/\r?\n/);
      lines.push(
        `> **${b.calloutKind ?? 'Note'}:** ${calloutLines[0] ?? ''}`,
        ...calloutLines.slice(1).map((line) => `> ${line}`),
        '',
      );
    } else if (b.type === 'divider') {
      lines.push('---', '');
    } else {
      lines.push(normalizedMd, '');
    }
  }
  return `${lines.join('\n').trim()}\n`;
}

export interface LectureExportOptions {
  includeTimestamps: boolean;
  includeCallouts: boolean;
  includeAudioMoments: boolean;
}

export const DEFAULT_EXPORT_OPTIONS: LectureExportOptions = {
  includeTimestamps: true,
  includeCallouts: true,
  includeAudioMoments: false,
};

const CALLOUT_LABELS: Record<string, string> = {
  definition: 'Definition',
  exam_tip: 'Exam Tip',
  warning: 'Warning',
  note: 'Note',
};

function resolveExportOptions(
  options?: Partial<LectureExportOptions>,
): LectureExportOptions {
  return {
    includeTimestamps: options?.includeTimestamps ?? DEFAULT_EXPORT_OPTIONS.includeTimestamps,
    includeCallouts: options?.includeCallouts ?? DEFAULT_EXPORT_OPTIONS.includeCallouts,
    includeAudioMoments:
      options?.includeAudioMoments ?? DEFAULT_EXPORT_OPTIONS.includeAudioMoments,
  };
}

export function formatExportTimestampMs(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

const MAX_EXPORT_FILENAME_BASE_LENGTH = 80;
const WINDOWS_RESERVED_FILENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const EXPORT_CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function toSafeExportFilename(
  title: string | undefined,
  extension: string,
): string {
  const base = String(title ?? 'keyleaf-notes')
    .replace(EXPORT_CONTROL_AND_BIDI_RE, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u00C0-\u024f]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_EXPORT_FILENAME_BASE_LENGTH)
    .replace(/-+$/g, '');
  const normalizedBase = base || 'keyleaf-notes';
  const safeBase = WINDOWS_RESERVED_FILENAME_RE.test(normalizedBase)
    ? `note-${normalizedBase}`
    : normalizedBase;
  const cleanExt =
    String(extension ?? '')
      .replace(/[^a-z0-9]+/gi, '')
      .toLowerCase()
      .slice(0, 12) || 'txt';
  return `${safeBase}.${cleanExt}`;
}

function resolveCalloutLabel(kind: NoteBlock['calloutKind']): string {
  if (!kind) return 'Note';
  return CALLOUT_LABELS[kind] ?? 'Note';
}

export function stripInlineFormatting(text: string): string {
  const plain = normalizeHighlightsForExport(text)
    .replace(MARKDOWN_LINK_SAFE_RE, '$1 ($2)')
    .replace(/\*\*\*(?!\*|\s)((?:[^*\n]|\*(?!\*\*))+)(?<!\s)\*\*\*/g, '$1')
    .replace(/\*\*(?!\*|\s)((?:[^*\n]|\*(?!\*))+)(?<!\s)\*\*/g, '$1')
    .replace(/\*(?!\*|\s)([^*\n]+)(?<!\s)\*/g, '$1')
    .replace(/~~([^~\n](?:[^~\n]|~(?!~))*)~~/g, '$1')
    .replace(/==([^=\n](?:[^=\n]|=(?!=))*)==/g, '$1')
    .replace(/<\/?u>/gi, '')
    .replace(/<\/?mark>/gi, '')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(INLINE_PAREN_LATEX_RE, '$1');
  return decodeMarkdownText(plain);
}

function escapeHtml(text: string | null | undefined): string {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function stripDisplayMath(source: string): string {
  const text = source.trim();
  const start = text.startsWith('$$') ? 2 : 0;
  const end = text.endsWith('$$') ? text.length - 2 : text.length;
  return text.slice(start, end).trim();
}

export function formatLectureExport(
  lecture: Lecture | undefined,
  blocks: readonly NoteBlock[],
  options?: Partial<LectureExportOptions>,
): string {
  const opts = resolveExportOptions(options);
  const lines: string[] = [];
  const audioMoments: NoteBlock[] = [];

  if (lecture) {
    lines.push(`# ${lecture.title}`, '');
  }

  let prevWasNumbered = false;
  let runningNumber = 1;

  for (const b of blocks) {
    if (b.status === 'retracted') continue;
    if (b.type === 'callout' && !opts.includeCallouts) continue;
    if (b.type === 'audio_bookmark') {
      if (opts.includeAudioMoments) audioMoments.push(b);
      continue;
    }

    if (b.type !== 'numbered') {
      prevWasNumbered = false;
      runningNumber = 1;
    }

    const tsChip = opts.includeTimestamps ? `[${formatExportTimestampMs(b.audioStartMs)}]` : '';

    if (b.type === 'code') {
      if (isScreenCaptureBlock(b)) {
        lines.push(...formatScreenCaptureMarkdownLines(b, tsChip));
        continue;
      }
      if (tsChip) lines.push(tsChip);
      lines.push(`\`\`\`${b.codeLang ?? ''}`, b.contentMd, '```', '');
      continue;
    }
    if (b.type === 'math') {
      const inner = stripDisplayMath(b.contentMd);
      if (tsChip) lines.push(tsChip);
      lines.push('$$', inner, '$$', '');
      continue;
    }

    const normalized = normalizeHighlightsForExport(b.contentMd);
    if (b.type === 'h1') {
      const headingText = stripLeadingHeadingHashes(normalized);
      lines.push(tsChip ? `# ${headingText} ${tsChip}` : `# ${headingText}`, '');
    } else if (b.type === 'h2') {
      const headingText = stripLeadingHeadingHashes(normalized);
      lines.push(tsChip ? `## ${headingText} ${tsChip}` : `## ${headingText}`, '');
    } else if (b.type === 'h3') {
      const headingText = stripLeadingHeadingHashes(normalized);
      lines.push(tsChip ? `### ${headingText} ${tsChip}` : `### ${headingText}`, '');
    } else if (b.type === 'bullet') {
      const tree = parseMarkdownListTree(b.contentMd, 'bullet');
      const bulletLines = serializeListTreeLines(
        tree,
        0,
        1,
        tsChip ? `${tsChip} ` : '',
        normalizeHighlightsForExport,
      );
      if (bulletLines.length > 0) lines.push(...bulletLines, '');
    } else if (b.type === 'numbered') {
      const tree = parseMarkdownListTree(b.contentMd, 'numbered');
      const start = resolveOrderedListStart(prevWasNumbered, runningNumber, tree.explicitStart);
      const numLines = serializeListTreeLines(
        tree,
        0,
        start,
        tsChip ? `${tsChip} ` : '',
        normalizeHighlightsForExport,
      );
      if (numLines.length > 0) lines.push(...numLines, '');
      runningNumber = start + Math.max(1, tree.items.length);
      prevWasNumbered = true;
    } else if (b.type === 'callout') {
      const label = resolveCalloutLabel(b.calloutKind);
      const calloutLines = normalized.split(/\r?\n/);
      const firstLine = tsChip
        ? `> **${label}** ${tsChip}: ${calloutLines[0] ?? ''}`
        : `> **${label}:** ${calloutLines[0] ?? ''}`;
      lines.push(firstLine, ...calloutLines.slice(1).map((line) => `> ${line}`), '');
    } else if (b.type === 'divider') {
      lines.push('---', '');
    } else {
      lines.push(tsChip ? `${tsChip} ${normalized}` : normalized, '');
    }
  }

  if (opts.includeAudioMoments && audioMoments.length > 0) {
    lines.push('## Saved Audio Moments', '');
    for (const moment of audioMoments) {
      const ts = formatExportTimestampMs(moment.audioStartMs);
      const body = normalizeHighlightsForExport(moment.contentMd).trim() || 'Saved audio moment';
      lines.push(`- [${ts}] ${body}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trim()}\n`;
}

export function formatLecturePlainText(
  lecture: Lecture | undefined,
  blocks: readonly NoteBlock[],
  options?: Partial<LectureExportOptions>,
): string {
  const opts = resolveExportOptions(options);
  const lines: string[] = [];
  const audioMoments: NoteBlock[] = [];

  if (lecture) {
    lines.push(lecture.title, '='.repeat(Math.min(60, Math.max(8, lecture.title.length))), '');
  }

  let prevWasNumbered = false;
  let runningNumber = 1;

  for (const b of blocks) {
    if (b.status === 'retracted') continue;
    if (b.type === 'callout' && !opts.includeCallouts) continue;
    if (b.type === 'audio_bookmark') {
      if (opts.includeAudioMoments) audioMoments.push(b);
      continue;
    }

    if (b.type !== 'numbered') {
      prevWasNumbered = false;
      runningNumber = 1;
    }

    const tsPrefix = opts.includeTimestamps ? `[${formatExportTimestampMs(b.audioStartMs)}] ` : '';

    if (b.type === 'divider') {
      lines.push('--------', '');
      continue;
    }
    if (b.type === 'code') {
      if (isScreenCaptureBlock(b)) {
        const { title: captureTitle, detail } = resolveScreenCaptureExportParts(b);
        lines.push(`${tsPrefix}Captured screen: ${captureTitle}`);
        if (detail) {
          lines.push(detail);
        }
        lines.push('');
        continue;
      }
      if (tsPrefix) lines.push(tsPrefix.trim());
      lines.push(b.contentMd, '');
      continue;
    }
    if (b.type === 'math') {
      const inner = stripDisplayMath(b.contentMd);
      lines.push(`${tsPrefix}${inner}`, '');
      continue;
    }

    if (b.type === 'h1' || b.type === 'h2' || b.type === 'h3') {
      const headingPlain = stripInlineFormatting(stripLeadingHeadingHashes(b.contentMd));
      lines.push(`${tsPrefix}${headingPlain}`, '');
    } else if (b.type === 'bullet') {
      const tree = parseMarkdownListTree(b.contentMd, 'bullet');
      const bulletLines = serializeListTreeLines(tree, 0, 1, tsPrefix, stripInlineFormatting);
      if (bulletLines.length > 0) lines.push(...bulletLines, '');
    } else if (b.type === 'numbered') {
      const tree = parseMarkdownListTree(b.contentMd, 'numbered');
      const start = resolveOrderedListStart(prevWasNumbered, runningNumber, tree.explicitStart);
      const numLines = serializeListTreeLines(tree, 0, start, tsPrefix, stripInlineFormatting);
      if (numLines.length > 0) lines.push(...numLines, '');
      runningNumber = start + Math.max(1, tree.items.length);
      prevWasNumbered = true;
    } else if (b.type === 'callout') {
      const label = resolveCalloutLabel(b.calloutKind);
      lines.push(`${label.toUpperCase()}: ${tsPrefix}${stripInlineFormatting(b.contentMd)}`, '');
    } else {
      lines.push(`${tsPrefix}${stripInlineFormatting(b.contentMd)}`, '');
    }
  }

  if (opts.includeAudioMoments && audioMoments.length > 0) {
    lines.push('Saved Audio Moments', '-------------------', '');
    for (const moment of audioMoments) {
      const ts = formatExportTimestampMs(moment.audioStartMs);
      const body = stripInlineFormatting(moment.contentMd).trim() || 'Saved audio moment';
      lines.push(`- [${ts}] ${body}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trim()}\n`;
}

export function formatLecturePrintableHtml(
  lecture: Lecture | undefined,
  blocks: readonly NoteBlock[],
  options?: Partial<LectureExportOptions>,
): string {
  const opts = resolveExportOptions(options);
  const title = escapeHtml(lecture?.title ?? 'Keyleaf Notes');
  const bodyParts: string[] = [];
  const audioMoments: NoteBlock[] = [];

  if (lecture) {
    bodyParts.push(`<h1 class="doc-title">${title}</h1>`);
  }

  let prevWasNumbered = false;
  let runningNumber = 1;

  for (const b of blocks) {
    if (b.status === 'retracted') continue;
    if (b.type === 'callout' && !opts.includeCallouts) continue;
    if (b.type === 'audio_bookmark') {
      if (opts.includeAudioMoments) audioMoments.push(b);
      continue;
    }

    if (b.type !== 'numbered') {
      prevWasNumbered = false;
      runningNumber = 1;
    }

    const tsHtml = opts.includeTimestamps
      ? `<span class="ts">${escapeHtml(formatExportTimestampMs(b.audioStartMs))}</span>`
      : '';

    if (b.type === 'divider') {
      bodyParts.push('<hr />');
    } else if (b.type === 'code') {
      if (isScreenCaptureBlock(b)) {
        const { title: captureTitle, detail } = resolveScreenCaptureExportParts(b);
        const bodyText = detail
          ? `${escapeHtml(captureTitle)}<br />${escapeHtml(detail)}`
          : escapeHtml(captureTitle);
        bodyParts.push(
          `<aside class="callout"><div class="callout-head"><strong>Captured screen</strong> ${tsHtml}</div><p>${bodyText}</p></aside>`,
        );
      } else {
        const langLabel = b.codeLang ? `<div class="code-lang">${escapeHtml(b.codeLang)}</div>` : '';
        bodyParts.push(
          `<div class="block">${tsHtml}<div class="code-box">${langLabel}<pre><code>${escapeHtml(b.contentMd)}</code></pre></div></div>`,
        );
      }
    } else if (b.type === 'math') {
      const inner = stripDisplayMath(b.contentMd);
      bodyParts.push(
        `<div class="block">${tsHtml}<div class="math-box"><code>${escapeHtml(inner)}</code></div></div>`,
      );
    } else if (b.type === 'h1' || b.type === 'h2' || b.type === 'h3') {
      const tag = b.type;
      const headingText = stripInlineFormatting(stripLeadingHeadingHashes(b.contentMd));
      bodyParts.push(
        `<${tag} class="heading">${escapeHtml(headingText)} ${tsHtml}</${tag}>`,
      );
    } else if (b.type === 'bullet') {
      const tree = parseMarkdownListTree(b.contentMd, 'bullet');
      bodyParts.push(`<div class="block">${tsHtml}${serializeListTreeHtml(tree, 1)}</div>`);
    } else if (b.type === 'numbered') {
      const tree = parseMarkdownListTree(b.contentMd, 'numbered');
      const start = resolveOrderedListStart(prevWasNumbered, runningNumber, tree.explicitStart);
      bodyParts.push(`<div class="block">${tsHtml}${serializeListTreeHtml(tree, start)}</div>`);
      runningNumber = start + Math.max(1, tree.items.length);
      prevWasNumbered = true;
    } else if (b.type === 'callout') {
      const label = escapeHtml(resolveCalloutLabel(b.calloutKind));
      bodyParts.push(
        `<aside class="callout"><div class="callout-head"><strong>${label}</strong> ${tsHtml}</div><p>${escapeHtml(stripInlineFormatting(b.contentMd))}</p></aside>`,
      );
    } else {
      bodyParts.push(
        `<p class="para">${tsHtml}${escapeHtml(stripInlineFormatting(b.contentMd))}</p>`,
      );
    }
  }

  if (opts.includeAudioMoments && audioMoments.length > 0) {
    const items = audioMoments
      .map((m) => {
        const ts = escapeHtml(formatExportTimestampMs(m.audioStartMs));
        const text = escapeHtml(stripInlineFormatting(m.contentMd).trim() || 'Saved audio moment');
        return `<li><span class="ts">${ts}</span> ${text}</li>`;
      })
      .join('');
    bodyParts.push(`<section class="appendix"><h2>Saved Audio Moments</h2><ul>${items}</ul></section>`);
  }

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="UTF-8" />',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';" />`,
    `<title>${title}</title>`,
    '<style>',
    'body{font-family:"IBM Plex Sans",system-ui,-apple-system,sans-serif;color:#0f172a;background:#ffffff;max-width:740px;margin:0 auto;padding:32px 24px;line-height:1.65;}',
    '.doc-title{font-size:28px;font-weight:600;margin:0 0 20px;letter-spacing:-0.02em;}',
    '.heading{margin:20px 0 8px;font-weight:600;}',
    '.para,.block{margin:0 0 12px;}',
    '.ts{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:11px;color:#475569;background:#f1f5f9;border-radius:4px;padding:1px 6px;margin-right:8px;}',
    'ul,ol{margin:0;padding-left:22px;}',
    'ul ul,ol ul{list-style-type:circle;margin-top:4px;}',
    'ul ul ul,ol ul ul,ul ol ul{list-style-type:square;}',
    'ol ol,ul ol{list-style-type:lower-alpha;margin-top:4px;}',
    'ol ol ol,ul ol ol,ol ul ol{list-style-type:lower-roman;}',
    '.callout{background:#f8fafc;border:1px solid #bfdbfe;border-radius:12px;padding:10px 14px;margin:12px 0;}',
    '.callout-head{margin-bottom:4px;font-size:13px;}',
    '.callout p{margin:0;}',
    '.code-box,.math-box{background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px;overflow-x:auto;font-family:"JetBrains Mono",ui-monospace,monospace;font-size:13px;}',
    '.code-lang{font-size:11px;color:#475569;text-transform:uppercase;margin-bottom:6px;}',
    'pre{margin:0;white-space:pre-wrap;}',
    'hr{border:0;border-top:1px solid #e2e8f0;margin:20px 0;}',
    '@media print{body{padding:0;}}',
    '</style>',
    '</head>',
    `<body>${bodyParts.join('\n')}</body>`,
    '</html>',
  ].join('\n');
}

function collectWordListItems(
  tree: ParsedListTree,
  depth: number,
  out: WordListItem[],
  nextOrderedSubKey: () => string,
  listKey?: string,
  start?: number,
): void {
  const ordered = tree.kind === 'numbered';
  for (const item of tree.items) {
    const cleanText = stripInlineFormatting(item.text).trim();
    if (cleanText) {
      out.push({
        text: cleanText,
        level: depth,
        ordered,
        ...(listKey ? { listKey } : {}),
        ...(start !== undefined && start > 1 ? { start } : {}),
      });
    }
    for (const child of item.children) {
      if (child.kind === 'numbered') {
        const childStart =
          child.explicitStart !== null && child.explicitStart > 1 ? child.explicitStart : 1;
        collectWordListItems(
          child,
          depth + 1,
          out,
          nextOrderedSubKey,
          nextOrderedSubKey(),
          childStart,
        );
      } else {
        collectWordListItems(child, depth + 1, out, nextOrderedSubKey);
      }
    }
  }
}

function buildDocxListSection(
  raw: string,
  ordered: boolean,
  prevWasNumbered: boolean,
  runningNumber: number,
  nextOrderedSubKey: () => string,
): {
  section: Extract<WordSection, { kind: 'list' }>;
  nextRunningNumber: number;
  hasTopLevel: boolean;
} | null {
  const tree = parseMarkdownListTree(raw, ordered ? 'numbered' : 'bullet');
  const start = ordered
    ? resolveOrderedListStart(prevWasNumbered, runningNumber, tree.explicitStart)
    : 1;
  const items: WordListItem[] = [];
  collectWordListItems(tree, 0, items, nextOrderedSubKey);
  if (items.length === 0) return null;
  const topLevelCount = items.reduce((count, item) => count + (item.level === 0 ? 1 : 0), 0);
  return {
    section: {
      kind: 'list',
      ordered,
      ...(ordered && start > 1 ? { start } : {}),
      items,
    },
    nextRunningNumber: start + topLevelCount,
    hasTopLevel: topLevelCount > 0,
  };
}

export function formatLectureDocx(
  lecture: Lecture,
  blocks: readonly NoteBlock[],
  options?: Partial<LectureExportOptions>,
): Uint8Array<ArrayBuffer> {
  const opts = resolveExportOptions(options);
  const sections: WordSection[] = [{ kind: 'heading', level: 1, text: lecture.title }];
  const moments: NoteBlock[] = [];
  let prevWasNumbered = false;
  let runningNumber = 1;
  let subListSeq = 0;
  const nextOrderedSubKey = () => `ol:${++subListSeq}`;

  for (const block of blocks) {
    if (block.status === 'retracted' || (block.type === 'callout' && !opts.includeCallouts)) continue;
    if (block.type === 'audio_bookmark') {
      if (opts.includeAudioMoments) moments.push(block);
      continue;
    }
    if (block.type !== 'numbered') {
      prevWasNumbered = false;
      runningNumber = 1;
    }
    if (block.type === 'divider') continue;

    const timestamp = opts.includeTimestamps ? formatExportTimestampMs(block.audioStartMs) : '';
    const raw = block.contentMd;
    const text = stripInlineFormatting(raw);
    switch (block.type) {
      case 'h1':
      case 'h2':
      case 'h3': {
        const level = block.type === 'h1' ? 1 : block.type === 'h2' ? 2 : 3;
        const heading = stripInlineFormatting(stripLeadingHeadingHashes(raw));
        const headingText = [heading, timestamp].filter(Boolean).join(' · ');
        if (headingText) sections.push({ kind: 'heading', level, text: headingText });
        break;
      }
      case 'bullet':
      case 'numbered': {
        const ordered = block.type === 'numbered';
        const built = buildDocxListSection(raw, ordered, prevWasNumbered, runningNumber, nextOrderedSubKey);
        if (!built) break;
        if (timestamp) sections.push({ kind: 'paragraph', text: timestamp });
        sections.push(built.section);
        if (ordered && built.hasTopLevel) {
          runningNumber = built.nextRunningNumber;
          prevWasNumbered = true;
        }
        break;
      }
      case 'math': {
        const expression = stripDisplayMath(raw);
        if (expression) sections.push({ kind: 'paragraph', text: [timestamp, expression].filter(Boolean).join('  ') });
        break;
      }
      case 'code': {
        if (isScreenCaptureBlock(block)) {
          const { title: captureTitle, detail } = resolveScreenCaptureExportParts(block);
          const header = [timestamp, `Captured screen: ${captureTitle}`].filter(Boolean).join('  ');
          sections.push({ kind: 'paragraph', text: header });
          if (detail) {
            sections.push({ kind: 'paragraph', text: detail });
          }
          break;
        }
        if (timestamp) sections.push({ kind: 'paragraph', text: timestamp });
        const visual = getVisualBlockKind(block);
        if (visual) {
          const title = extractVisualTitle(visual, raw) ?? (visual === 'svg' ? 'Diagram' : 'Chart');
          sections.push({ kind: 'paragraph', text: title });
        } else {
          const language = block.codeLang?.trim();
          if (language) sections.push({ kind: 'paragraph', text: language });
          sections.push({ kind: 'paragraph', text: raw });
        }
        break;
      }
      case 'callout':
        sections.push({ kind: 'paragraph', text: [timestamp, `${resolveCalloutLabel(block.calloutKind)} - ${text}`].filter(Boolean).join('  ') });
        break;
      case 'paragraph': {
        const table = parseMarkdownTable(raw);
        if (table) {
          if (timestamp) sections.push({ kind: 'paragraph', text: timestamp });
          sections.push({ kind: 'table', rows: [table.headers, ...table.rows].map((row) => row.map(stripInlineFormatting)) });
        } else {
          sections.push({ kind: 'paragraph', text: [timestamp, text].filter(Boolean).join('  ') });
        }
        break;
      }
      default:
        sections.push({ kind: 'paragraph', text: [timestamp, raw].filter(Boolean).join('  ') });
    }
  }

  if (moments.length) {
    sections.push({ kind: 'heading', level: 2, text: 'Saved Audio Moments' }, {
      kind: 'list', ordered: false,
      items: moments.map((block) => ({ level: 0, text: `${formatExportTimestampMs(block.audioStartMs)}  ${stripInlineFormatting(block.contentMd).trim() || 'Saved audio moment'}` })),
    });
  }
  return buildWordDocument(sections);
}

export interface TranscriptCue {
  startMs: number;
  endMs: number;
  speaker?: string;
  text: string;
}

function normalizeSubtitleText(text: string): string {
  return text.replace(EXPORT_CONTROL_AND_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeSubtitleCue(cue: TranscriptCue) {
  const start = Math.floor(cue.startMs);
  const end = Math.floor(cue.endMs);
  const text = normalizeSubtitleText(cue.text);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || !text) return null;
  return { start, end, text };
}

export function hasExportableTranscriptCues(cues: readonly TranscriptCue[]): boolean {
  return cues.some((cue) => normalizeSubtitleCue(cue) !== null);
}

export function formatTranscriptSubtitles(cues: readonly TranscriptCue[], format: 'vtt' | 'srt'): string | null {
  const unit = format === 'vtt' ? '.' : ',';
  const timestamp = (ms: number) => {
    const fields = [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60];
    return fields.map((value) => String(value).padStart(2, '0')).join(':') + unit + String(ms % 1000).padStart(3, '0');
  };
  const entries = cues.flatMap((cue) => {
    const normalized = normalizeSubtitleCue(cue);
    if (!normalized) return [];
    const speaker = normalizeSubtitleText(cue.speaker ?? '');
    const text = speaker ? `${speaker}: ${normalized.text}` : normalized.text;
    const payload = format === 'vtt'
      ? text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      // ASS-based renderers consume ASCII braces even with a word joiner inside.
      : text.replace(/<(?=[^<>]*>)/g, '<\u2060').replaceAll('{', '｛').replaceAll('}', '｝')
        .replace(/^(\d+:\d{2}:\d{2}(?:[,.]\d+)?\s*)-->/, '$1→');
    return [{ ...normalized, text: payload }];
  }).sort((a, b) => a.start - b.start || a.end - b.end);
  if (!entries.length) return null;
  const lines = entries.map(({ start, end, text }, index) => {
    const timing = `${timestamp(start)} --> ${timestamp(end)}\n${text}`;
    return format === 'srt' ? `${index + 1}\n${timing}` : timing;
  });
  return (format === 'vtt' ? 'WEBVTT\n\n' : '') + lines.join('\n\n') + '\n';
}

export async function exportPcLectureMarkdown(
  lecture: Lecture | undefined,
  blocks: NoteBlock[],
  mode: 'clipboard' | 'file',
): Promise<ExportResultPayload> {
  const markdown = formatLectureMarkdown(lecture, filterPrivateNotesForExport(lecture?.id ?? blocks[0]?.lectureId, blocks));

  if (mode === 'clipboard') {
    try {
      await navigator.clipboard.writeText(markdown);
      return { ok: true, mode, message: 'Copied notes to clipboard.' };
    } catch {
      return { ok: false, mode, message: 'Could not copy to clipboard.' };
    }
  }

  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  try {
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    url = URL.createObjectURL(blob);
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = toSafeExportFilename(lecture?.title, 'md');
    document.body.appendChild(anchor);
    anchor.click();
    return { ok: true, mode, message: 'Saved notes file.' };
  } catch {
    return { ok: false, mode, message: 'Could not save file.' };
  } finally {
    if (anchor && anchor.parentNode) {
      anchor.parentNode.removeChild(anchor);
    }
    if (url) {
      const toRevoke = url;
      setTimeout(() => {
        try {
          URL.revokeObjectURL?.(toRevoke);
        } catch {
          // Ignore teardown errors
        }
      }, 1000);
    }
  }
}

// ---------------------------------------------------------------------------
// 11. Meeting digest: three fixed sections and one-tap copies
// ---------------------------------------------------------------------------

/** The three headings a meeting note is split into, in display order. */
export const MEETING_DIGEST_HEADINGS = ['Đã chốt', 'Việc cần làm', 'Cần làm rõ thêm'] as const;
export type MeetingDigestHeading = (typeof MEETING_DIGEST_HEADINGS)[number];

export interface MeetingDigestBlock {
  blockId: string;
  heading: MeetingDigestHeading;
  text: string;
  startMs: number;
}

export interface MeetingDigest {
  /** Blocks under each of the three headings, in note order. */
  sections: Record<MeetingDigestHeading, MeetingDigestBlock[]>;
  /** Rows of the group-discussion comparison table, if the note has one. */
  discussionRows: readonly string[][];
  /** Whether the note is a meeting note at all (has any of the three sections). */
  isMeeting: boolean;
}

// A digest heading is written as a heading block, so the leading `#` is already
// implied by the block type and must not be required — the model often stores
// just "Đã chốt" in an h2 block.
function digestHeadingKey(raw: string): MeetingDigestHeading | null {
  // Bracketed timestamps/labels are dropped by a linear scan rather than a
  // regex: `\[[^\]]*\]` is flagged as super-linear backtracking by the analyzer.
  const stripped = stripInlineFormatting(raw).replace(/^#{1,6}\s*/, '');
  let withoutBrackets = '';
  let insideBracket = false;
  for (const ch of stripped) {
    if (ch === '[') {
      insideBracket = true;
    } else if (ch === ']') {
      insideBracket = false;
      withoutBrackets += ' ';
    } else if (!insideBracket) {
      withoutBrackets += ch;
    }
  }
  const normalized = withoutBrackets.replace(/\s+/g, ' ').trim().normalize('NFC').toLowerCase();
  if (!normalized) return null;
  return MEETING_DIGEST_HEADINGS.find((heading) => heading.toLowerCase() === normalized) ?? null;
}

const INLINE_TIMESTAMP_RE = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g;

/** Block types that carry prose. Anything else is a mark, a rule, or code. */
const DIGEST_TEXT_BLOCK_TYPES: ReadonlySet<NoteBlock['type']> = new Set<NoteBlock['type']>([
  'paragraph',
  'bullet',
  'numbered',
  'callout',
]);

function digestTimestampMs(raw: string): number {
  const parts = raw.split(':').map((v) => Number.parseInt(v, 10));
  if (parts.some((v) => !Number.isFinite(v) || v < 0)) return 0;
  if (parts.length === 3) return (parts[0]! * 3600 + parts[1]! * 60 + parts[2]!) * 1000;
  if (parts.length === 2) return (parts[0]! * 60 + parts[1]!) * 1000;
  return 0;
}

/**
 * Splits a line into its text and its moment. The timestamp is usually a prefix
 * but the model sometimes writes it mid-line or at the end, so any bracketed
 * [MM:SS] counts and every one is removed from the text — otherwise a line
 * would render as "[06:30] gửi báo giá [00:00]".
 */
export function splitDigestLine(line: string): { text: string; startMs: number | null } {
  let startMs: number | null = null;
  for (const match of line.matchAll(INLINE_TIMESTAMP_RE)) {
    if (startMs === null) startMs = digestTimestampMs(match[1]!);
  }
  const text = line.replace(INLINE_TIMESTAMP_RE, ' ').replace(/\s+/g, ' ').trim();
  return { text, startMs };
}

// Strip only a real list marker. A blanket `[-*\d.]+` would eat the number in a
// line like "3.5 triệu" or "2026 kế hoạch", silently corrupting the digest text.
const LIST_MARKER_RE = /^\s*(?:[-*•]\s+|\d+[.)]\s+)/;

function bodyLines(block: NoteBlock): string[] {
  return stripInlineFormatting(block.contentMd)
    .split('\n')
    .map((line) => line.replace(LIST_MARKER_RE, '').trim())
    .filter((line) => line.length > 0);
}

/**
 * Splits a meeting note into its three fixed sections, keeping the moment each
 * line was said. Lines before the first heading fall under "Cần làm rõ thêm",
 * because an untagged statement cannot be counted as settled.
 *
 * A heading that is not one of the three closes the section outright, and prose
 * under it is dropped rather than attributed: an agenda or a discussion is not
 * an open question, and letting it fall into the fallback bucket would push it
 * into the client email.
 */
export function buildMeetingDigest(
  blocks: readonly NoteBlock[],
  excludedIds?: ReadonlySet<string>,
): MeetingDigest {
  const sections: Record<MeetingDigestHeading, MeetingDigestBlock[]> = {
    'Đã chốt': [],
    'Việc cần làm': [],
    'Cần làm rõ thêm': [],
  };
  const discussionRows: string[][] = [];
  // null = no heading seen yet (ungrouped preamble), 'closed' = under an
  // unrelated heading whose prose must not be attributed to any section.
  let current: MeetingDigestHeading | 'closed' | null = null;
  // A heading only opens a section; the section counts as real once a prose
  // line lands in it. Tracking that per heading keeps `isMeeting` tied to
  // actual meeting content instead of a stray line in the fallback bucket.
  const filledFromHeading = new Set<MeetingDigestHeading>();

  for (const block of blocks) {
    if (block.status === 'retracted') continue;
    // Private Notes (and any other caller-supplied block) must drop out
    // entirely - including its headings - so a locked heading cannot open a
    // bucket that public prose then lands in.
    if (excludedIds?.has(block.id)) {
      if (block.type === 'h1' || block.type === 'h2' || block.type === 'h3') current = 'closed';
      continue;
    }

    const isHeading = block.type === 'h1' || block.type === 'h2' || block.type === 'h3';
    if (isHeading) {
      current = digestHeadingKey(block.contentMd) ?? 'closed';
      continue;
    }

    // Screen captures, marks, dividers, code and math are not digest prose.
    // This check must happen before table parsing so capture or visual data
    // cannot become discussion rows.
    if (isScreenCaptureBlock(block) || !DIGEST_TEXT_BLOCK_TYPES.has(block.type)) continue;

    // Parse once instead of calling isMarkdownTable() and parseMarkdownTable() back
    // to back, which ran the same scan over every text block.
    const table = parseMarkdownTable(block.contentMd);
    if (table) {
      for (const row of table.rows) {
        discussionRows.push(row.map((cell) => stripEditorOnlyTags(cell).trim()));
      }
      continue;
    }
    if (current === 'closed') continue;

    const heading: MeetingDigestHeading = current ?? 'Cần làm rõ thêm';
    for (const line of bodyLines(block)) {
      const { text, startMs } = splitDigestLine(line);
      if (!text) continue;
      sections[heading].push({
        blockId: block.id,
        heading,
        text,
        startMs: startMs ?? block.audioStartMs,
      });
      if (current !== null) filledFromHeading.add(heading);
    }
  }

  return { sections, discussionRows, isMeeting: filledFromHeading.size > 0 };
}

/**
 * The three digest buckets for a note, destructured in one place so every copy
 * builder reads the same shape. `excludedIds` keeps private blocks out of the
 * builders instead of filtering them afterwards, so a private heading cannot
 * re-bucket the prose that follows it.
 */
function meetingDigestSections(blocks: readonly NoteBlock[], excludedIds?: ReadonlySet<string>) {
  const digest = buildMeetingDigest(blocks, excludedIds);
  return {
    digest,
    decided: digest.sections['Đã chốt'],
    actions: digest.sections['Việc cần làm'],
    open: digest.sections['Cần làm rõ thêm'],
  };
}

/**
 * A 4-5 line recap for pasting into the team chat: what still needs an answer,
 * the next action, and what was settled.
 */
export function formatMeetingChatRecap(
  lecture: Lecture | undefined,
  blocks: readonly NoteBlock[],
  excludedIds?: ReadonlySet<string>,
): string {
  const { decided, actions, open } = meetingDigestSections(blocks, excludedIds);

  // The recap has a five-line budget, so one line each for the settled point,
  // the next action, and whatever still needs an answer. The open question is
  // reserved first: it is the line a reader must not lose.
  const lines: string[] = [`**Tóm tắt: ${lecture?.title ?? 'cuộc họp'}**`];
  if (open.length > 0) lines.push(`Cần làm rõ: ${open[0]!.text}`);
  if (actions.length > 0) lines.push(`Việc tiếp theo: ${actions[0]!.text} [${formatExportTimestampMs(actions[0]!.startMs)}]`);
  if (decided.length > 0) lines.push(`Đã chốt: ${decided[0]!.text} [${formatExportTimestampMs(decided[0]!.startMs)}]`);
  if (lines.length <= 1) {
    lines.push('Chưa có nội dung nào được ghi lại cho buổi này.');
  }
  return `${lines.slice(0, 4).join('\n')}\n`;
}

/** A polite email a client can read without seeing the room's internal hedges. */
export function formatMeetingClientEmail(
  lecture: Lecture | undefined,
  blocks: readonly NoteBlock[],
  excludedIds?: ReadonlySet<string>,
): string {
  const { digest, decided, actions } = meetingDigestSections(blocks, excludedIds);
  const title = lecture?.title ?? 'cuộc họp';

  const lines: string[] = [
    'Kính gửi Anh/Chị,',
    '',
    `Cảm ơn Anh/Chị đã dành thời gian tham gia cuộc họp "${title}".`,
    '',
  ];
  if (decided.length > 0) {
    lines.push('Các nội dung hai bên đã thống nhất:');
    lines.push(...decided.map((item) => `- ${item.text}`));
    lines.push('');
  }
  if (actions.length > 0) {
    lines.push('Các bước tiếp theo:');
    lines.push(...actions.map((item) => `- ${item.text}`));
    lines.push('');
  }
  if (digest.sections['Cần làm rõ thêm'].length > 0) {
    lines.push('Một số nội dung chúng tôi sẽ xác nhận lại với Anh/Chị trong thời gian sớm nhất:');
    lines.push(...digest.sections['Cần làm rõ thêm'].map((item) => `- ${item.text}`));
    lines.push('');
  }
  lines.push('Rất mong nhận được phản hồi của Anh/Chị.', '', 'Trân trọng.');
  return `${lines.join('\n')}\n`;
}

/** A checklist ready to paste into a task list, one item per line. */
export function formatMeetingTaskList(
  lecture: Lecture | undefined,
  blocks: readonly NoteBlock[],
  excludedIds?: ReadonlySet<string>,
): string {
  const { actions } = meetingDigestSections(blocks, excludedIds);
  const lines: string[] = [`Việc cần làm — ${lecture?.title ?? 'cuộc họp'}`];
  if (actions.length === 0) {
    lines.push('(Chưa có việc nào được phân công trong buổi này.)');
  } else {
    lines.push('');
    for (const item of actions) {
      lines.push(`- [ ] ${item.text} [${formatExportTimestampMs(item.startMs)}]`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** The group-discussion comparison table, as markdown. */
export function formatMeetingDiscussionTable(blocks: readonly NoteBlock[]): string | null {
  const digest = buildMeetingDigest(blocks);
  if (digest.discussionRows.length === 0) return null;

  const header = ['Phương án', 'Ưu điểm', 'Nhược điểm', 'Kết luận'];
  const rows = digest.discussionRows
    .filter((row) => row.some((cell) => cell.length > 0))
    .map((row) => {
      const padded = [...row];
      while (padded.length < header.length) padded.push('');
      return padded.slice(0, header.length);
    });
  if (rows.length === 0) return null;

  // Build the table structure directly and let tableToMarkdown escape each cell:
  // it knows to leave inline code and math spans alone, which a blind `|` replace
  // would corrupt (e.g. `$|x| = 5$`).
  const table: ParsedMarkdownTable = {
    headers: header,
    alignments: header.map(() => 'left' as const),
    rows,
  };
  return tableToMarkdown(table);
}

// ---------------------------------------------------------------------------
// 12. Post-lecture study recap: three fixed parts read out of a finished note
// ---------------------------------------------------------------------------

/**
 * Internal trigger token sent when the student clicks "Build study recap".
 * Never surfaced to users; shared across workspace-views and bridge-client.
 */
export const STUDY_RECAP_PROMPT = '[STUDY_RECAP]';

export function isStudyRecapPrompt(question: string): boolean {
  return question.trim() === STUDY_RECAP_PROMPT;
}

/** Headings the study recap is written under (single source of truth across prompts and parsers). */
export const STUDY_RECAP_SECTION_TITLES = {
  root: 'Ôn tập sau giờ giảng',
  missed: 'Chưa hiểu — cần giải thích',
  exam: 'Ý dễ ra thi',
  questions: 'Câu hỏi cho giảng viên',
} as const;

export type StudyRecapPart = keyof typeof STUDY_RECAP_SECTION_TITLES;

/**
 * A "Chưa hiểu" / "Need Review" mark dropped during the lecture, used as a
 * hint for which segments the recap should explain. Marks are ordinary
 * `audio_bookmark` notes, so they always carry their recording moment.
 */
export interface StudyRecapBookmark {
  blockId: string;
  label: string;
  /** True when the mark reads as "I did not understand this part". */
  needsReview: boolean;
  audioStartMs: number;
}

export interface StudyRecapLine {
  text: string;
  startMs: number | null;
}

export interface StudyRecap {
  /** Present once the model has written the recap into the note. */
  found: boolean;
  missed: StudyRecapLine[];
  exam: StudyRecapLine[];
  questions: StudyRecapLine[];
  /** Marks the student tapped during the lecture, oldest first. */
  bookmarks: StudyRecapBookmark[];
  /** Marks that explicitly asked for a review of the missed segment. */
  needsReviewMarks: StudyRecapBookmark[];
}

const NEED_REVIEW_MARK_RE =
  /(?:chưa\s+hiểu|need\s+review|missed|không\s+hiểu|chưa\s+rõ)/iu;

function normalizeHeadingText(text: string): string {
  return stripInlineFormatting(text)
    .replace(/^#{1,6}\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC')
    .toLowerCase();
}

function recapHeadingKey(text: string): StudyRecapPart | null {
  const normalized = normalizeHeadingText(text);
  for (const [key, title] of Object.entries(STUDY_RECAP_SECTION_TITLES) as Array<[StudyRecapPart, string]>) {
    if (normalized === title.toLowerCase() || normalized.startsWith(title.toLowerCase())) return key;
  }
  return null;
}

function recapLine(text: string, startMs: number | null): StudyRecapLine {
  return { text, startMs };
}

function splitRecapLine(raw: string): { text: string; startMs: number | null } {
  const cleaned = stripInlineFormatting(raw);
  // Take only the first [MM:SS] as the listen-back anchor for this line.
  const tsMatch = cleaned.match(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/);
  const startMs = tsMatch ? digestTimestampMs(tsMatch[1]!) : null;
  const text = cleaned
    .replace(/^#{1,6}\s*/, '')
    .replace(LIST_MARKER_RE, '')
    .replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]\s*/, '')
    .trim();
  return { text, startMs };
}

/** Labels that read as "study this again later" rather than a plain bookmark. */
function bookmarkNeedsReview(note: string): boolean {
  return NEED_REVIEW_MARK_RE.test(note);
}

/** A recap is only worth rendering when at least one of its parts has content. */
export function hasStudyRecapContent(recap: StudyRecap): boolean {
  return recap.found && (recap.missed.length > 0 || recap.exam.length > 0 || recap.questions.length > 0);
}

/**
 * Reads the three-part study recap out of a finished lecture note, together
 * with the quick marks the student left while listening. The recap heading is
 * the anchor; everything above it is treated as the note proper and ignored.
 */
export function parseStudyRecapFromBlocks(blocks: readonly NoteBlock[]): StudyRecap {
  const bookmarks: StudyRecapBookmark[] = [];
  // A rebuild retracts the old recap and writes a fresh one, so a second root
  // heading starts over rather than accumulating stale parts from the first.
  let missed: StudyRecapLine[] = [];
  let exam: StudyRecapLine[] = [];
  let questions: StudyRecapLine[] = [];

  let currentPart: StudyRecapPart | null = null;
  let insideRecap = false;
  let found = false;

  for (const block of blocks) {
    if (block.status === 'retracted') continue;

    if (block.type === 'audio_bookmark') {
      const label = stripInlineFormatting(block.contentMd).trim();
      if (label) {
        bookmarks.push({
          blockId: block.id,
          label,
          needsReview: bookmarkNeedsReview(label),
          audioStartMs: block.audioStartMs,
        });
      }
      continue;
    }

    if (block.type === 'h1' || block.type === 'h2' || block.type === 'h3') {
      const key = recapHeadingKey(block.contentMd);
      if (key === 'root') {
        if (insideRecap) {
          missed = [];
          exam = [];
          questions = [];
        }
        insideRecap = true;
        found = true;
        currentPart = null;
        continue;
      }
      if (!insideRecap) continue;
      if (key !== null) {
        currentPart = key;
        continue;
      }
      // A top-level heading after the recap starts a new chapter of the note, so
      // the recap is over. Sub-headings inside it are just structure to skip.
      if (block.type === 'h1' || block.type === 'h2') {
        insideRecap = false;
        currentPart = null;
      }
      continue;
    }

    if (!insideRecap || currentPart === null) continue;
    if (isScreenCaptureBlock(block)) continue;
    for (const line of stripInlineFormatting(block.contentMd).split('\n')) {
      if (!line.trim()) continue;
      const parsed = splitRecapLine(line);
      if (!parsed.text) continue;
      const target = currentPart === 'missed' ? missed : currentPart === 'exam' ? exam : questions;
      target.push(recapLine(parsed.text, parsed.startMs));
    }
  }

  return {
    found,
    missed,
    exam,
    questions,
    bookmarks,
    needsReviewMarks: bookmarks.filter((mark) => mark.needsReview),
  };
}

/**
 * Triggers a client-side file download from a text payload with deferred
 * `URL.revokeObjectURL` cleanup so Safari/Chromium complete the save cleanly.
 */
export function downloadBlobFile(
  content: string,
  mimeType: string,
  filename: string,
): { ok: boolean; filename: string } {
  const safeFilename = filename.replace(/[\\/]/g, '_').trim() || 'export.txt';
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof Blob === 'undefined'
  ) {
    return { ok: false, filename: safeFilename };
  }
  let url: string | null = null;
  try {
    const blob = new Blob([content], { type: mimeType });
    url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFilename;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    return { ok: true, filename: safeFilename };
  } catch {
    return { ok: false, filename: safeFilename };
  } finally {
    if (url) {
      const toRevoke = url;
      setTimeout(() => {
        try {
          URL.revokeObjectURL?.(toRevoke);
        } catch {
          // Ignore revocation errors during teardown
        }
      }, 1000);
    }
  }
}
