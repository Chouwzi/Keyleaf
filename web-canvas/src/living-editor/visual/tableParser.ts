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

const DELIMITER_ROW_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;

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

  // Pass 1: collect backtick runs and match equal-length pairs in O(n).
  // A backslash-escaped backtick cannot open a code span, but any matching
  // run can close an already-open code span (e.g. `foo\`).
  interface BacktickRun {
    start: number;
    len: number;
    canOpen: boolean;
  }
  const backtickRuns: BacktickRun[] = [];
  const runIndicesByLen = new Map<number, number[]>();

  let i = 0;
  while (i < n) {
    if (line[i] === '`') {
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
    } else {
      i += 1;
    }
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

  // Pass 2: collect unescaped $ and $$ tokens outside code spans, segmented by code spans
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

  // Match adjacent math delimiters within the same non-code segment in O(n)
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

  // Merge sorted non-overlapping codeSpans and mathSpans in O(n)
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
  if (
    lastIdx > firstIdx &&
    pipeIndices[lastIdx - 1] === trimmed.length - 1
  ) {
    lastIdx -= 1;
    endOffset = trimmed.length - 1;
  }

  const cells: string[] = [];
  let segStart = startOffset;
  let unescapeSpanIdx = 0;

  for (let p = firstIdx; p < lastIdx; p += 1) {
    const pipePos = pipeIndices[p]!;
    const seg = unescapeCellSegment(trimmed, segStart, pipePos, protectedSpans, unescapeSpanIdx);
    cells.push(seg.text);
    unescapeSpanIdx = seg.nextSpanIdx;
    segStart = pipePos + 1;
  }

  const finalSeg = unescapeCellSegment(trimmed, segStart, endOffset, protectedSpans, unescapeSpanIdx);
  cells.push(finalSeg.text);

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

  if (!DELIMITER_ROW_RE.test(delimiterLine)) {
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
