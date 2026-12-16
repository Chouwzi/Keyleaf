import type { BlockType, CalloutKind, NoteBlock } from '../types';
import {
  parseMarkdownTable,
  tableToMarkdown,
  type ParsedMarkdownTable,
} from '../../shared/noteFormatting';
import {
  cleanHeadingTitle,
  isTableDelimiterLine,
  normalizeOpContentToAtomicBlocks,
  type NormalizedAtomicBlock,
} from '../../shared/markdownBlockNormalizer';

export interface CriticalFacts {
  numbers: ReadonlySet<string>;
  math: ReadonlySet<string>;
  code: ReadonlySet<string>;
  negations: ReadonlySet<string>;
}

export interface BlockSignature {
  type: BlockType;
  isTable: boolean;
  table: ParsedMarkdownTable | null;
  calloutKind: CalloutKind | null;
  normalizedExact: string;
  salientTokens: ReadonlySet<string>;
  coreTokensNoGloss: ReadonlySet<string>;
  criticalFacts: CriticalFacts;
  richnessScore: number;
  isLeadIn: boolean;
}

export interface DocumentRedundancyAudit {
  duplicatePairCount: number;
  rawMarkdownDefectCount: number;
  chronologyInversions: number;
  criticalFactCount: number;
}

export interface LiveCandidateBlock {
  id: string;
  type: BlockType;
  contentMd: string;
  codeLang: string | null;
  calloutKind: CalloutKind | null;
  audioStartMs: number;
  audioEndMs: number;
  status: NoteBlock['status'];
}

export type LiveDedupResolution =
  | { action: 'keep' }
  | { action: 'drop'; matchedBlockId: string; reason: string }
  | {
      action: 'update';
      targetBlockId: string;
      type: BlockType;
      contentMd: string;
      calloutKind?: CalloutKind | null;
      retractExtraIds?: string[];
      reason: string;
    };

export type CleanupAction =
  | {
      kind: 'update';
      targetBlockId: string;
      type: BlockType;
      contentMd: string;
      codeLang: string | null;
      calloutKind: CalloutKind | null;
    }
  | {
      kind: 'insert_after';
      afterBlockId: string;
      tempId?: string;
      type: BlockType;
      contentMd: string;
      codeLang: string | null;
      calloutKind: CalloutKind | null;
      audioStartMs: number;
      audioEndMs: number;
    }
  | {
      kind: 'retract';
      targetBlockId: string;
      reason: string;
    };

const STOP_WORDS = new Set([
  'thì',
  'là',
  'của',
  'và',
  'cái',
  'cho',
  'với',
  'nên',
  'mà',
  'để',
  'các',
  'một',
  'những',
  'này',
  'kia',
  'đấy',
  'đó',
  'nhé',
  'nha',
  'trong',
  'được',
  'từ',
  'theo',
  'về',
  'như',
  'khi',
  'hay',
  'hoặc',
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'are',
  'was',
  'were',
  'that',
  'have',
  'has',
  'can',
]);

const NEGATION_TOKENS = new Set([
  'không',
  'chưa',
  'chẳng',
  'not',
  'never',
  'false',
  'true',
]);

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

export function isMutableUnprotectedBlock(
  block: Pick<NoteBlock, 'id' | 'status' | 'type'>,
  protectedBlockIds?: ReadonlySet<string>,
): boolean {
  if (block.status === 'retracted' || block.status === 'user_locked') return false;
  if (block.type === 'audio_bookmark' || block.type === 'divider') return false;
  if (protectedBlockIds?.has(block.id)) return false;
  return true;
}

export function foldVietnameseDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replaceAll(/[\u0300-\u036f]/g, '')
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'd')
    .toLowerCase();
}

function isAsciiPrintable(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) > 127) return false;
  }
  return true;
}

function hasNonAsciiChars(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) > 127) return true;
  }
  return false;
}

/**
 * Strips pure-ASCII parenthetical glosses inside non-ASCII (e.g. Vietnamese) text
 * in O(n) linear time without regex backtracking.
 */
function stripAsciiParentheticalGlosses(text: string): { stripped: string; hadGloss: boolean } {
  if (!hasNonAsciiChars(text) || !text.includes('(')) {
    return { stripped: text, hadGloss: false };
  }
  let out = '';
  let hadGloss = false;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '(') {
      const close = text.indexOf(')', i + 1);
      if (close > i + 1 && close - i <= 64) {
        const inner = text.slice(i + 1, close).trim();
        const hasLetter = /[a-zA-Z]/.test(inner);
        const hasFormulaSymbol = /[=<>^\\$]/.test(inner);
        if (hasLetter && !hasFormulaSymbol && isAsciiPrintable(inner)) {
          hadGloss = true;
          out += ' ';
          i = close + 1;
          continue;
        }
      }
    }
    out += text[i]!;
    i += 1;
  }
  return { stripped: out, hadGloss };
}

function stripMarkdownMarkup(text: string): string {
  const lines = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  const cleanedLines: string[] = [];
  for (const rawLine of lines) {
    if (isTableDelimiterLine(rawLine)) continue;
    let line = rawLine.trim();
    // Strip leading heading hashes, bullets, ordinals
    if (line.startsWith('#')) {
      line = cleanHeadingTitle(line);
    } else if (/^[-*•]\s+/.test(line)) {
      line = line.replace(/^[-*•]\s+/, '');
    } else if (/^\d{1,3}[.)]\s+/.test(line)) {
      line = line.replace(/^\d{1,3}[.)]\s+/, '');
    }
    cleanedLines.push(line);
  }
  return cleanedLines
    .join(' ')
    .replaceAll(/==\[[a-z]+\]/gi, ' ')
    .replaceAll('==', ' ')
    .replaceAll('**', ' ')
    .replaceAll('~~', ' ')
    .replaceAll('<u>', ' ')
    .replaceAll('</u>', ' ')
    .replaceAll('`', ' ')
    .replaceAll('|', ' ');
}

function addCjkBigrams(part: string, out: Set<string>): void {
  const chars = Array.from(part);
  if (chars.length === 1) {
    out.add(chars[0]!);
    return;
  }
  for (let i = 0; i < chars.length - 1; i += 1) {
    out.add(`${chars[i]}${chars[i + 1]}`);
  }
}

function tokenizeNfcSalient(rawText: string): Set<string> {
  const nfc = stripMarkdownMarkup(rawText).normalize('NFC').toLowerCase();
  const out = new Set<string>();
  const parts = nfc.split(/[\s.,;:!?"'()[\]{}<>/\\*_+~#@&^–—-]+/);

  for (const part of parts) {
    if (!part) continue;
    if (CJK_RE.test(part)) {
      addCjkBigrams(part, out);
      continue;
    }
    if ((part.length < 2 && !/^\d$/.test(part)) || STOP_WORDS.has(part)) continue;
    out.add(part);
  }
  return out;
}

function extractInlineDelimitedSpans(text: string, delim: string): string[] {
  const out: string[] = [];
  let idx = text.indexOf(delim);
  while (idx !== -1) {
    const end = text.indexOf(delim, idx + delim.length);
    if (end === -1) break;
    const inner = text.slice(idx + delim.length, end).trim();
    if (inner.length > 0 && inner.length <= 160) {
      out.push(inner.normalize('NFC').toLowerCase().replaceAll(/\s+/g, ''));
    }
    idx = text.indexOf(delim, end + delim.length);
  }
  return out;
}

function extractAlgebraicInequalities(normalized: string): string[] {
  const sanitized = normalized
    .replaceAll(/==\[[a-z]{1,12}\]/gi, '')
    .replaceAll('==', '')
    .replaceAll(/<\/?u>/gi, '')
    .replaceAll(/<=>|<->|=>|->/g, ' ');
  const out: string[] = [];
  for (const match of sanitized.matchAll(
    /[a-zA-Z0-9_)]\s{0,2}(<=|>=|!=|==|<|>)\s{0,2}[a-zA-Z0-9_(-]/g,
  )) {
    if (match[1]) out.push(match[1]);
  }
  return out;
}

function extractCriticalFacts(rawText: string): CriticalFacts {
  const normalized = rawText.replaceAll('\r\n', '\n').replaceAll('\r', '\n').normalize('NFC');
  const numbers = new Set<string>();
  const math = new Set<string>();
  const code = new Set<string>();
  const negations = new Set<string>();

  // Remove line-leading list ordinals before extracting numbers
  const withoutOrdinals = normalized
    .split('\n')
    .map((line) => line.replace(/^\s*\d{1,3}[.)]\s+/, ''))
    .join('\n');

  const numMatches = withoutOrdinals.match(/\b\d+(?:[.,]\d+)?(?:\s*(?:%|ms|s|m|h|km|mb|gb|bit))?\b/gi) ?? [];
  for (const num of numMatches) {
    numbers.add(num.toLowerCase().replaceAll(/\s+/g, ''));
  }

  const weekdayMatches =
    withoutOrdinals.match(
      /(?<![\p{L}\p{N}_])(?:thứ\s+(?:hai|ba|tư|bốn|năm|sáu|bảy|\d+)|chủ\s+nhật|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?![\p{L}\p{N}_])/giu,
    ) ?? [];
  for (const day of weekdayMatches) {
    numbers.add(day.toLowerCase().replaceAll(/\s+/g, ' '));
  }

  for (const span of extractInlineDelimitedSpans(normalized, '$')) {
    if (span.length > 0) math.add(span);
  }
  const bigOMatches = normalized.match(/\b[OΘΩ]\([^)\n]{1,40}\)/g) ?? [];
  for (const m of bigOMatches) {
    math.add(m.toLowerCase().replaceAll(/\s+/g, ''));
  }
  for (const op of extractAlgebraicInequalities(normalized)) {
    math.add(op);
  }

  for (const span of extractInlineDelimitedSpans(normalized, '`')) {
    if (span.length > 0) code.add(span);
  }

  const lower = normalized.toLowerCase();
  if (lower.includes('ngược lại')) negations.add('ngược lại');
  for (const word of lower.split(/[\s.,;:!?"'()[\]{}|/\\*_+~-]+/)) {
    if (NEGATION_TOKENS.has(word)) negations.add(word);
  }

  return { numbers, math, code, negations };
}

function computeTypeWeight(type: BlockType, isTable: boolean): number {
  if (isTable) return 40;
  if (type === 'callout') return 25;
  if (type === 'numbered' || type === 'bullet') return 18;
  return 10;
}

function isLeadInParagraph(type: BlockType, contentMd: string, isTable: boolean): boolean {
  if (type !== 'paragraph' || isTable) return false;
  const trimmed = contentMd.trim();
  return trimmed.length > 0 && trimmed.length <= 120 && !trimmed.includes('\n') && trimmed.endsWith(':');
}

export function extractBlockSignature(
  type: BlockType,
  contentMd: string,
  calloutKind: CalloutKind | null = null,
): BlockSignature {
  const table = type === 'paragraph' ? parseMarkdownTable(contentMd) : null;
  const isTable = table !== null;
  const salientTokens = tokenizeNfcSalient(contentMd);
  const { stripped: noGlossText, hadGloss } = stripAsciiParentheticalGlosses(contentMd);
  const coreTokensNoGloss = hadGloss ? tokenizeNfcSalient(noGlossText) : salientTokens;
  const criticalFacts = extractCriticalFacts(contentMd);
  const criticalFactsCount =
    criticalFacts.numbers.size + criticalFacts.math.size + criticalFacts.code.size;
  const hasHighlight = contentMd.includes('==');
  const trimmed = contentMd.trim();
  const hasDanglingEllipsis = trimmed.endsWith('...') || trimmed.endsWith('…');

  const richnessScore =
    computeTypeWeight(type, isTable) +
    salientTokens.size * 2 +
    criticalFactsCount * 8 +
    (hasHighlight ? 3 : 0) +
    (hadGloss ? 4 : 0) -
    (hasDanglingEllipsis ? 15 : 0);

  return {
    type,
    isTable,
    table,
    calloutKind,
    normalizedExact: trimmed.normalize('NFC').replaceAll(/\s+/g, ' ').toLowerCase(),
    salientTokens,
    coreTokensNoGloss,
    criticalFacts,
    richnessScore,
    isLeadIn: isLeadInParagraph(type, contentMd, isTable),
  };
}

export function setIntersectionCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  let count = 0;
  for (const tok of smaller) {
    if (larger.has(tok)) count += 1;
  }
  return count;
}

export function setJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  const inter = setIntersectionCount(a, b);
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

export function setContainment(sub: ReadonlySet<string>, sup: ReadonlySet<string>): number {
  if (sub.size === 0) return 0;
  return setIntersectionCount(sub, sup) / sub.size;
}

export function setContainMin(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const denom = Math.min(a.size, b.size);
  if (denom === 0) return 0;
  return setIntersectionCount(a, b) / denom;
}

function isSubsetOf(sub: ReadonlySet<string>, sup: ReadonlySet<string>): boolean {
  for (const item of sub) {
    if (!sup.has(item)) return false;
  }
  return true;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && isSubsetOf(a, b);
}

/**
 * Extracts NFC subject head before `:` (stripping bullets/ordinals/markdown/ASCII glosses).
 */
export function extractLeadSubjectTerm(rawMd: string): string | null {
  const firstLine = rawMd.replaceAll('\r\n', '\n').split('\n')[0]?.trim() ?? '';
  if (!firstLine) return null;
  let cleaned = firstLine
    .replace(/^[-*•]\s+/, '')
    .replace(/^\d{1,3}[.)]\s+/, '')
    .replaceAll('**', '')
    .replaceAll('*', '')
    .replaceAll('==', '')
    .replaceAll('`', '')
    .trim();
  const colonIdx = cleaned.indexOf(':');
  if (colonIdx <= 0 || colonIdx > 80) return null;
  cleaned = cleaned.slice(0, colonIdx).trim();
  const { stripped } = stripAsciiParentheticalGlosses(cleaned);
  const nfc = stripped.normalize('NFC').toLowerCase().replaceAll(/\s+/g, ' ').trim();
  if (!nfc) return null;
  const words = nfc.split(' ').filter(Boolean);
  if (words.length < 1 || words.length > 7) return null;
  return nfc;
}

/**
 * Vietnamese diacritic minimal-pair & distinct-subject guard (`#161` Stress D).
 * Prevents merging `Kinh tế vi mô` vs `Kinh tế vĩ mô` or unrelated `TermA:` vs `TermB:`.
 */
export function leadTermsConflict(mdA: string, mdB: string): boolean {
  const termA = extractLeadSubjectTerm(mdA);
  const termB = extractLeadSubjectTerm(mdB);
  if (!termA || !termB) return false;
  if (termA === termB) return false;
  if (foldVietnameseDiacritics(termA) === foldVietnameseDiacritics(termB)) {
    return true;
  }
  const tokA = tokenizeNfcSalient(termA);
  const tokB = tokenizeNfcSalient(termB);
  if (tokA.size === 0 || tokB.size === 0) return termA !== termB;
  return setJaccard(tokA, tokB) < 0.72 && setContainMin(tokA, tokB) < 0.85;
}

function isOpaqueCodeOrMath(type: BlockType): boolean {
  return type === 'code' || type === 'math';
}

function compareFactSubsetRelation(
  oldFacts: CriticalFacts,
  newFacts: CriticalFacts,
): { canUpgrade: boolean; canDropNew: boolean; incompatible: boolean } {
  const mathOldInNew = isSubsetOf(oldFacts.math, newFacts.math);
  const mathNewInOld = isSubsetOf(newFacts.math, oldFacts.math);
  const codeOldInNew = isSubsetOf(oldFacts.code, newFacts.code);
  const codeNewInOld = isSubsetOf(newFacts.code, oldFacts.code);
  const incompatible = (!mathOldInNew && !mathNewInOld) || (!codeOldInNew && !codeNewInOld);
  const numOldInNew = isSubsetOf(oldFacts.numbers, newFacts.numbers);
  const numNewInOld = isSubsetOf(newFacts.numbers, oldFacts.numbers);
  return {
    incompatible,
    canUpgrade: numOldInNew && mathOldInNew && codeOldInNew,
    canDropNew: numNewInOld && mathNewInOld && codeNewInOld,
  };
}

/**
 * Guards against false consolidation across distinct formulas, numbers, or polarity flips.
 */
export function canSafelyConsolidate(
  oldSig: BlockSignature,
  newSig: BlockSignature,
): 'distinct' | 'allow_upgrade' | 'allow_drop_new' | 'allow_both' {
  if (isOpaqueCodeOrMath(oldSig.type) || isOpaqueCodeOrMath(newSig.type)) {
    return oldSig.normalizedExact === newSig.normalizedExact ? 'allow_drop_new' : 'distinct';
  }
  if (!oldSig.isTable && !newSig.isTable && !setsEqual(oldSig.criticalFacts.negations, newSig.criticalFacts.negations)) {
    return 'distinct';
  }
  const rel = compareFactSubsetRelation(oldSig.criticalFacts, newSig.criticalFacts);
  if (rel.incompatible) return 'distinct';
  if (rel.canUpgrade && rel.canDropNew) return 'allow_both';
  if (rel.canUpgrade) return 'allow_upgrade';
  return rel.canDropNew ? 'allow_drop_new' : 'distinct';
}

function tokenizeShortCell(cell: string): Set<string> {
  const nfc = stripMarkdownMarkup(cell).normalize('NFC').toLowerCase();
  const out = new Set<string>();
  for (const tok of nfc.split(/[\s.,;:!?"'()[\]{}<>/\\*_+~-]+/)) {
    if (tok.length >= 2 || /^\d$/.test(tok)) out.add(tok);
  }
  return out;
}

function hasClassificationColumnConflict(
  rowA: readonly string[],
  rowB: readonly string[],
  minCols: number,
): boolean {
  for (let c = 1; c < minCols; c += 1) {
    const tokA = tokenizeShortCell(rowA[c] ?? '');
    const tokB = tokenizeShortCell(rowB[c] ?? '');
    const bothShort = tokA.size >= 1 && tokA.size <= 3 && tokB.size >= 1 && tokB.size <= 3;
    if (bothShort && setIntersectionCount(tokA, tokB) === 0) return true;
  }
  return false;
}

function hasCol0MinimalPairConflict(col0A: string, col0B: string): boolean {
  if (!col0A || !col0B) return false;
  const nfc0A = stripMarkdownMarkup(col0A).normalize('NFC').toLowerCase().replaceAll(/\s+/g, ' ').trim();
  const nfc0B = stripMarkdownMarkup(col0B).normalize('NFC').toLowerCase().replaceAll(/\s+/g, ' ').trim();
  if (nfc0A !== nfc0B && foldVietnameseDiacritics(nfc0A) === foldVietnameseDiacritics(nfc0B)) {
    return true;
  }
  return leadTermsConflict(`${col0A}: x`, `${col0B}: x`);
}

/**
 * Table row matcher with classification-column & Vietnamese diacritic minimal-pair guards (`#161` Stress D).
 */
export function tableRowsMatch(rowA: readonly string[], rowB: readonly string[]): boolean {
  const minCols = Math.min(rowA.length, rowB.length);
  if (minCols === 0) return false;
  if (hasClassificationColumnConflict(rowA, rowB, minCols)) return false;

  const col0A = (rowA[0] ?? '').trim();
  const col0B = (rowB[0] ?? '').trim();
  if (hasCol0MinimalPairConflict(col0A, col0B)) return false;

  const allA = tokenizeNfcSalient(rowA.join(' '));
  const allB = tokenizeNfcSalient(rowB.join(' '));
  if (allA.size > 0 && allB.size > 0 && setContainMin(allA, allB) >= 0.6 && setJaccard(allA, allB) >= 0.4) {
    return true;
  }

  const col0TokA = tokenizeNfcSalient(col0A);
  const col0TokB = tokenizeNfcSalient(col0B);
  return col0TokA.size > 0 && col0TokB.size > 0 && setContainMin(col0TokA, col0TokB) >= 0.68 && setJaccard(col0TokA, col0TokB) >= 0.55;
}

function cellQuality(cell: string): number {
  const t = cell.trim();
  if (!t) return 0;
  const truncated = t.endsWith('...') || t.endsWith('…');
  return t.length - (truncated ? 45 : 0);
}

function mergeRowsPreservingRicherCells(
  rowA: readonly string[],
  rowB: readonly string[],
  colCount: number,
): string[] {
  const merged: string[] = [];
  for (let c = 0; c < colCount; c += 1) {
    const a = (rowA[c] ?? '').trim();
    const b = (rowB[c] ?? '').trim();
    merged.push(cellQuality(b) > cellQuality(a) ? b : a);
  }
  return merged;
}

export function deduplicateTableRows(table: ParsedMarkdownTable): {
  table: ParsedMarkdownTable;
  removedCount: number;
} {
  const colCount = table.headers.length;
  const deduped: string[][] = [];
  let removedCount = 0;

  for (const row of table.rows) {
    const matchIdx = deduped.findIndex((existing) => tableRowsMatch(existing, row));
    if (matchIdx >= 0) {
      deduped[matchIdx] = mergeRowsPreservingRicherCells(deduped[matchIdx]!, row, colCount);
      removedCount += 1;
    } else {
      deduped.push([...row]);
    }
  }

  return {
    table: { headers: [...table.headers], alignments: [...table.alignments], rows: deduped },
    removedCount,
  };
}

function computeTableHeaderOverlap(headersA: readonly string[], headersB: readonly string[]): number {
  const minCols = Math.min(headersA.length, headersB.length);
  if (minCols === 0) return 0;
  let matched = 0;
  for (let i = 0; i < minCols; i += 1) {
    const a = tokenizeNfcSalient(headersA[i] ?? '');
    const b = tokenizeNfcSalient(headersB[i] ?? '');
    const exact =
      (headersA[i] ?? '').normalize('NFC').toLowerCase().trim() ===
      (headersB[i] ?? '').normalize('NFC').toLowerCase().trim();
    if (exact || (a.size > 0 && b.size > 0 && setContainMin(a, b) >= 0.5)) {
      matched += 1;
    }
  }
  return matched / Math.max(headersA.length, headersB.length);
}

function padRowToWidth(row: readonly string[], colCount: number): string[] {
  const copy = row.slice(0, colCount);
  while (copy.length < colCount) copy.push('');
  return copy;
}

function countMatchingTableRows(
  oldRows: readonly (readonly string[])[],
  newRows: readonly (readonly string[])[],
): number {
  let matched = 0;
  for (const nr of newRows) {
    if (oldRows.some((or) => tableRowsMatch(or, nr))) matched += 1;
  }
  return matched;
}

function tryMergeTables(
  oldTable: ParsedMarkdownTable,
  newTable: ParsedMarkdownTable,
): string | null {
  if (Math.abs(oldTable.headers.length - newTable.headers.length) > 1) return null;
  if (computeTableHeaderOverlap(oldTable.headers, newTable.headers) < 0.45) return null;

  const matchedRows = countMatchingTableRows(oldTable.rows, newTable.rows);
  const requiredMatches = Math.max(1, Math.ceil(0.5 * Math.min(oldTable.rows.length, newTable.rows.length)));
  if (matchedRows < requiredMatches) return null;

  const useNewHeaders = newTable.headers.length >= oldTable.headers.length;
  const baseHeaders = useNewHeaders ? [...newTable.headers] : [...oldTable.headers];
  const baseAlignments = useNewHeaders ? [...newTable.alignments] : [...oldTable.alignments];
  const colCount = baseHeaders.length;
  const mergedRows = oldTable.rows.map((r) => padRowToWidth(r, colCount));

  for (const nr of newTable.rows) {
    const normalizedIncoming = padRowToWidth(nr, colCount);
    const idx = mergedRows.findIndex((existing) => tableRowsMatch(existing, normalizedIncoming));
    if (idx >= 0) {
      mergedRows[idx] = mergeRowsPreservingRicherCells(mergedRows[idx]!, normalizedIncoming, colCount);
    } else {
      mergedRows.push(normalizedIncoming);
    }
  }

  const { table: deduped } = deduplicateTableRows({
    headers: baseHeaders,
    alignments: baseAlignments,
    rows: mergedRows,
  });
  return tableToMarkdown(deduped);
}

function headingLevel(type: BlockType): number {
  if (type === 'h1') return 1;
  if (type === 'h2') return 2;
  if (type === 'h3') return 3;
  return 0;
}

function isDuplicateHeadingTitle(titleA: string, titleB: string): boolean {
  const normA = cleanHeadingTitle(titleA).normalize('NFC').toLowerCase();
  const normB = cleanHeadingTitle(titleB).normalize('NFC').toLowerCase();
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const tokA = tokenizeNfcSalient(normA);
  const tokB = tokenizeNfcSalient(normB);
  if (tokA.size === 0 || tokB.size === 0) return false;
  return setContainMin(tokA, tokB) >= 0.85 && setJaccard(tokA, tokB) >= 0.7;
}

function collectSameSectionBlocks(
  blocks: readonly LiveCandidateBlock[],
  endExclusive: number,
  maxBlocks: number,
  protectedBlockIds?: ReadonlySet<string>,
): LiveCandidateBlock[] {
  const out: LiveCandidateBlock[] = [];
  for (let i = endExclusive - 1; i >= 0 && out.length < maxBlocks; i -= 1) {
    const b = blocks[i]!;
    if (b.status === 'retracted') continue;
    if (b.type === 'h1' || b.type === 'h2') break;
    if (protectedBlockIds?.has(b.id)) continue;
    out.push(b);
  }
  return out;
}

function parseTopLevelListItems(contentMd: string): string[] {
  const lines = contentMd.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  const items: string[] = [];
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent)) return [];

  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= minIndent || items.length === 0) {
      items.push(line.trimEnd());
    } else {
      items[items.length - 1] = `${items[items.length - 1]}\n${line.trimEnd()}`;
    }
  }
  return items;
}

function renumberListItems(items: readonly string[], type: 'bullet' | 'numbered'): string {
  if (type === 'bullet') return items.join('\n');
  return items
    .map((item, idx) => {
      const lines = item.split('\n');
      const first = lines[0]!.replace(/^\s*(?:\d{1,3}[.)]|[-*•])\s+/, '');
      lines[0] = `${idx + 1}. ${first}`;
      return lines.join('\n');
    })
    .join('\n');
}

function listItemsMatch(itemA: string, itemB: string): boolean {
  if (leadTermsConflict(itemA, itemB)) return false;
  const sigA = extractBlockSignature('bullet', itemA);
  const sigB = extractBlockSignature('bullet', itemB);
  if (canSafelyConsolidate(sigA, sigB) === 'distinct') return false;
  if (sigA.normalizedExact === sigB.normalizedExact) return true;
  if (sigA.coreTokensNoGloss.size < 2 || sigB.coreTokensNoGloss.size < 2) return false;
  return setContainMin(sigA.coreTokensNoGloss, sigB.coreTokensNoGloss) >= 0.68;
}

function mergeTwoLists(
  existingType: 'bullet' | 'numbered',
  existingMd: string,
  incomingMd: string,
): { mergedMd: string; overlapRatio: number } | null {
  const itemsA = parseTopLevelListItems(existingMd);
  const itemsB = parseTopLevelListItems(incomingMd);
  if (itemsA.length === 0 || itemsB.length === 0) return null;

  const merged = [...itemsA];
  let matchedCount = 0;

  for (const itemB of itemsB) {
    const matchIdx = merged.findIndex((itemA) => listItemsMatch(itemA, itemB));
    if (matchIdx >= 0) {
      matchedCount += 1;
      const sigA = extractBlockSignature(existingType, merged[matchIdx]!);
      const sigB = extractBlockSignature(existingType, itemB);
      if (sigB.richnessScore > sigA.richnessScore) {
        merged[matchIdx] = itemB;
      }
    } else {
      merged.push(itemB);
    }
  }

  const denom = Math.min(itemsA.length, itemsB.length);
  const overlapRatio = denom > 0 ? matchedCount / denom : 0;
  return { mergedMd: renumberListItems(merged, existingType), overlapRatio };
}

export function evaluateNumberedCoalesce(
  existingMd: string,
  incomingMd: string,
): { mode: 'concat' | 'merge'; mergedMd: string } {
  const merged = mergeTwoLists('numbered', existingMd, incomingMd);
  if (merged && merged.overlapRatio >= 0.6) {
    return { mode: 'merge', mergedMd: merged.mergedMd };
  }
  return { mode: 'concat', mergedMd: `${existingMd.trimEnd()}\n${incomingMd.trimStart()}` };
}

function isCoveredByTable(candidateSig: BlockSignature, tableBlock: LiveCandidateBlock): boolean {
  const tableSig = extractBlockSignature(tableBlock.type, tableBlock.contentMd);
  if (!tableSig.isTable || !tableSig.table) return false;
  const safety = canSafelyConsolidate(tableSig, candidateSig);
  if (safety !== 'allow_drop_new' && safety !== 'allow_both') return false;

  if (
    candidateSig.coreTokensNoGloss.size >= 3 &&
    setContainment(candidateSig.coreTokensNoGloss, tableSig.coreTokensNoGloss) >= 0.7
  ) {
    return true;
  }

  for (const row of tableSig.table.rows) {
    const rowSig = extractBlockSignature('paragraph', row.join(' '));
    const rowSafety = canSafelyConsolidate(rowSig, candidateSig);
    if (
      (rowSafety === 'allow_drop_new' || rowSafety === 'allow_both') &&
      candidateSig.coreTokensNoGloss.size >= 3 &&
      setContainment(candidateSig.coreTokensNoGloss, rowSig.coreTokensNoGloss) >= 0.7
    ) {
      return true;
    }
  }
  return false;
}

function checkHeadingDuplicate(
  incomingType: 'h1' | 'h2' | 'h3',
  incomingMd: string,
  existingBlocks: readonly LiveCandidateBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): LiveDedupResolution | null {
  const currLevel = headingLevel(incomingType);
  for (let i = existingBlocks.length - 1; i >= 0; i -= 1) {
    const b = existingBlocks[i]!;
    if (b.status === 'retracted') continue;
    const bLevel = headingLevel(b.type);
    if (bLevel > 0) {
      if (
        !protectedBlockIds?.has(b.id) &&
        bLevel === currLevel &&
        isDuplicateHeadingTitle(b.contentMd, incomingMd)
      ) {
        return { action: 'drop', matchedBlockId: b.id, reason: 'duplicate_heading_in_section' };
      }
      if (bLevel < currLevel) break;
      if (bLevel === currLevel) break;
    }
  }
  return null;
}

function tryTableEvolutionMerge(
  incomingTable: ParsedMarkdownTable,
  sectionBlocks: readonly LiveCandidateBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): LiveDedupResolution | null {
  for (const existing of sectionBlocks) {
    if (!isMutableUnprotectedBlock(existing, protectedBlockIds) || existing.type !== 'paragraph') {
      continue;
    }
    const existingTable = parseMarkdownTable(existing.contentMd);
    if (!existingTable) continue;
    const mergedMd = tryMergeTables(existingTable, incomingTable);
    if (mergedMd) {
      return {
        action: 'update',
        targetBlockId: existing.id,
        type: 'paragraph',
        contentMd: mergedMd,
        reason: 'table_evolution_merge',
      };
    }
  }
  return null;
}

function isBodyCoveredByTable(
  existing: LiveCandidateBlock,
  incomingSig: BlockSignature,
  protectedBlockIds?: ReadonlySet<string>,
): boolean {
  if (!isMutableUnprotectedBlock(existing, protectedBlockIds)) return false;
  if (existing.type !== 'bullet' && existing.type !== 'numbered' && existing.type !== 'paragraph') {
    return false;
  }
  const existingSig = extractBlockSignature(existing.type, existing.contentMd);
  if (existingSig.isTable || existingSig.isLeadIn || existingSig.coreTokensNoGloss.size < 3) {
    return false;
  }
  const safety = canSafelyConsolidate(existingSig, incomingSig);
  if (safety !== 'allow_upgrade' && safety !== 'allow_both') return false;
  return setContainment(existingSig.coreTokensNoGloss, incomingSig.coreTokensNoGloss) >= 0.72;
}

function tryListToTableUpgrade(
  incomingSig: BlockSignature,
  incomingTable: ParsedMarkdownTable,
  sectionBlocks: readonly LiveCandidateBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): LiveDedupResolution | null {
  const coveredMutable = sectionBlocks
    .slice(0, 6)
    .filter((existing) => isBodyCoveredByTable(existing, incomingSig, protectedBlockIds));
  if (coveredMutable.length === 0) return null;

  const primary = coveredMutable[coveredMutable.length - 1]!;
  const extraIds = coveredMutable.slice(0, -1).map((b) => b.id);
  return {
    action: 'update',
    targetBlockId: primary.id,
    type: 'paragraph',
    contentMd: tableToMarkdown(incomingTable),
    retractExtraIds: extraIds.length > 0 ? extraIds : undefined,
    reason: 'list_to_table_upgrade',
  };
}

function checkTableRules(
  incomingSig: BlockSignature,
  sectionBlocks: readonly LiveCandidateBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): LiveDedupResolution | null {
  if (!incomingSig.isTable || !incomingSig.table) return null;
  return (
    tryTableEvolutionMerge(incomingSig.table, sectionBlocks, protectedBlockIds) ??
    tryListToTableUpgrade(incomingSig, incomingSig.table, sectionBlocks, protectedBlockIds)
  );
}

function checkCalloutDuplicate(
  existing: LiveCandidateBlock,
  existingSig: BlockSignature,
  incomingSig: BlockSignature,
  incomingStartMs: number,
  canMutateExisting: boolean,
): LiveDedupResolution | null {
  const safety = canSafelyConsolidate(existingSig, incomingSig);
  if (safety === 'distinct') return null;
  const contain = setContainMin(incomingSig.coreTokensNoGloss, existingSig.coreTokensNoGloss);
  const nearbyExamTip =
    incomingSig.calloutKind === 'exam_tip' &&
    Math.abs(incomingStartMs - existing.audioStartMs) <= 30_000 &&
    contain >= 0.45;
  if (contain < 0.6 && !nearbyExamTip) return null;

  if (
    canMutateExisting &&
    (safety === 'allow_upgrade' || safety === 'allow_both') &&
    incomingSig.richnessScore > existingSig.richnessScore + 4
  ) {
    return {
      action: 'update',
      targetBlockId: existing.id,
      type: 'callout',
      contentMd: '',
      calloutKind: incomingSig.calloutKind,
      reason: 'callout_upgrade',
    };
  }
  if (safety === 'allow_drop_new' || safety === 'allow_both') {
    return { action: 'drop', matchedBlockId: existing.id, reason: 'duplicate_callout' };
  }
  return null;
}

function checkSemanticDuplicatePair(
  existing: LiveCandidateBlock,
  existingSig: BlockSignature,
  incomingSig: BlockSignature,
  incomingStartMs: number,
  protectedBlockIds?: ReadonlySet<string>,
): LiveDedupResolution | null {
  if (isOpaqueCodeOrMath(incomingSig.type)) {
    return existing.type === incomingSig.type && existingSig.normalizedExact === incomingSig.normalizedExact
      ? { action: 'drop', matchedBlockId: existing.id, reason: 'exact_code_or_math_dup' }
      : null;
  }

  if (incomingSig.isLeadIn && existingSig.isLeadIn) {
    return setContainMin(incomingSig.coreTokensNoGloss, existingSig.coreTokensNoGloss) >= 0.55
      ? { action: 'drop', matchedBlockId: existing.id, reason: 'duplicate_lead_in' }
      : null;
  }

  if (
    incomingSig.type === 'callout' &&
    existing.type === 'callout' &&
    incomingSig.calloutKind === existing.calloutKind
  ) {
    return checkCalloutDuplicate(
      existing,
      existingSig,
      incomingSig,
      incomingStartMs,
      isMutableUnprotectedBlock(existing, protectedBlockIds),
    );
  }

  return null;
}

function isBodyType(type: BlockType): boolean {
  return type === 'paragraph' || type === 'bullet' || type === 'numbered';
}

function selectGeneralOverlapResolution(
  existing: LiveCandidateBlock,
  existingSig: BlockSignature,
  incoming: { type: BlockType; contentMd: string; calloutKind: CalloutKind | null },
  incomingSig: BlockSignature,
  metrics: { jaccard: number; oldInNew: number; newInOld: number },
  safety: 'allow_upgrade' | 'allow_drop_new' | 'allow_both',
  canMutateExisting: boolean,
): LiveDedupResolution | null {
  const canUpgrade = canMutateExisting && (safety === 'allow_upgrade' || safety === 'allow_both');
  const canDrop = safety === 'allow_drop_new' || safety === 'allow_both';

  if (canUpgrade && metrics.oldInNew >= 0.88 && incomingSig.richnessScore > existingSig.richnessScore) {
    return {
      action: 'update',
      targetBlockId: existing.id,
      type: incoming.type,
      contentMd: incoming.contentMd,
      calloutKind: incoming.calloutKind,
      reason: 'superset_upgrade',
    };
  }
  if (canDrop && metrics.newInOld >= 0.8) {
    return { action: 'drop', matchedBlockId: existing.id, reason: 'redundant_subset_drop' };
  }
  if (!canUpgrade || metrics.jaccard < 0.72) return null;

  if (incomingSig.richnessScore > existingSig.richnessScore) {
    return {
      action: 'update',
      targetBlockId: existing.id,
      type: incoming.type,
      contentMd: incoming.contentMd,
      calloutKind: incoming.calloutKind,
      reason: 'near_exact_upgrade',
    };
  }
  return { action: 'drop', matchedBlockId: existing.id, reason: 'near_exact_drop' };
}

function checkGeneralOverlap(
  existing: LiveCandidateBlock,
  existingSig: BlockSignature,
  incoming: { type: BlockType; contentMd: string; calloutKind: CalloutKind | null },
  incomingSig: BlockSignature,
  protectedBlockIds?: ReadonlySet<string>,
): LiveDedupResolution | null {
  if (leadTermsConflict(existing.contentMd, incoming.contentMd)) return null;
  const safety = canSafelyConsolidate(existingSig, incomingSig);
  if (safety === 'distinct') return null;

  const shared = setIntersectionCount(existingSig.coreTokensNoGloss, incomingSig.coreTokensNoGloss);
  const jaccard = setJaccard(existingSig.coreTokensNoGloss, incomingSig.coreTokensNoGloss);
  const containMin = setContainMin(existingSig.coreTokensNoGloss, incomingSig.coreTokensNoGloss);
  const bothBody = isBodyType(existing.type) && isBodyType(incoming.type);
  const exactMatch = existingSig.normalizedExact === incomingSig.normalizedExact;
  const isDuplicate =
    exactMatch ||
    (jaccard >= 0.72 && shared >= 2) ||
    (containMin >= 0.85 && shared >= 4) ||
    (bothBody && containMin >= 0.76 && shared >= 5);
  if (!isDuplicate) return null;

  return selectGeneralOverlapResolution(
    existing,
    existingSig,
    incoming,
    incomingSig,
    {
      jaccard,
      oldInNew: setContainment(existingSig.coreTokensNoGloss, incomingSig.coreTokensNoGloss),
      newInOld: setContainment(incomingSig.coreTokensNoGloss, existingSig.coreTokensNoGloss),
    },
    safety,
    isMutableUnprotectedBlock(existing, protectedBlockIds),
  );
}

function tryItemLevelListMerge(
  existing: LiveCandidateBlock,
  existingSig: BlockSignature,
  incoming: { type: BlockType; contentMd: string },
  incomingSig: BlockSignature,
  protectedBlockIds?: ReadonlySet<string>,
): LiveDedupResolution | null {
  if (
    (existing.type !== 'bullet' && existing.type !== 'numbered') ||
    (incoming.type !== 'bullet' && incoming.type !== 'numbered')
  ) {
    return null;
  }
  const targetListType: 'bullet' | 'numbered' =
    existing.type === 'bullet' &&
    incoming.type === 'numbered' &&
    incomingSig.richnessScore > existingSig.richnessScore
      ? 'numbered'
      : existing.type;
  const merged = mergeTwoLists(targetListType, existing.contentMd, incoming.contentMd);
  if (!merged || merged.overlapRatio < 0.5) return null;

  const finalType: 'bullet' | 'numbered' =
    merged.overlapRatio >= 0.85 ? targetListType : existing.type;
  const finalMd =
    finalType === targetListType
      ? merged.mergedMd
      : (mergeTwoLists(existing.type, existing.contentMd, incoming.contentMd)?.mergedMd ??
        merged.mergedMd);

  if (!isMutableUnprotectedBlock(existing, protectedBlockIds)) {
    return finalMd.trim() === existing.contentMd.trim()
      ? { action: 'drop', matchedBlockId: existing.id, reason: 'list_subset_of_locked' }
      : null;
  }
  if (finalMd.trim() === existing.contentMd.trim() && finalType === existing.type) {
    return { action: 'drop', matchedBlockId: existing.id, reason: 'list_already_covered' };
  }
  return {
    action: 'update',
    targetBlockId: existing.id,
    type: finalType,
    contentMd: finalMd,
    reason: 'item_level_list_merge',
  };
}

function checkTableRegressionDrop(
  incomingType: BlockType,
  incomingSig: BlockSignature,
  sectionBlocks: readonly LiveCandidateBlock[],
): LiveDedupResolution | null {
  if (!isBodyType(incomingType)) return null;
  for (const existing of sectionBlocks.slice(0, 8)) {
    if (existing.type === 'paragraph' && isCoveredByTable(incomingSig, existing)) {
      return { action: 'drop', matchedBlockId: existing.id, reason: 'table_regression_drop' };
    }
  }
  return null;
}

function resolveSectionSemanticDedup(
  incoming: {
    type: BlockType;
    contentMd: string;
    calloutKind: CalloutKind | null;
    audioStartMs: number;
  },
  incomingSig: BlockSignature,
  sectionBlocks: readonly LiveCandidateBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): LiveDedupResolution | null {
  for (const existing of sectionBlocks.slice(0, 10)) {
    const existingSig = extractBlockSignature(existing.type, existing.contentMd, existing.calloutKind);
    if (existingSig.isTable) continue;

    const listMerge = tryItemLevelListMerge(existing, existingSig, incoming, incomingSig, protectedBlockIds);
    if (listMerge) return listMerge;

    const special = checkSemanticDuplicatePair(
      existing,
      existingSig,
      incomingSig,
      incoming.audioStartMs,
      protectedBlockIds,
    );
    if (special) {
      return special.action === 'update' && !special.contentMd
        ? { ...special, contentMd: incoming.contentMd }
        : special;
    }

    const overlap = checkGeneralOverlap(existing, existingSig, incoming, incomingSig, protectedBlockIds);
    if (overlap) return overlap;
  }
  return null;
}

/**
 * Layer 3 deterministic dedup & structural superseder for a single incoming candidate block
 * against active document blocks (including blocks created earlier in the same turn).
 */
export function resolveLiveCandidateDedup(
  incoming: {
    type: BlockType;
    contentMd: string;
    codeLang: string | null;
    calloutKind: CalloutKind | null;
    audioStartMs: number;
  },
  existingBlocks: readonly LiveCandidateBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): LiveDedupResolution {
  if (incoming.type === 'divider' || incoming.type === 'audio_bookmark') {
    return { action: 'keep' };
  }

  if (incoming.type === 'h1' || incoming.type === 'h2' || incoming.type === 'h3') {
    return (
      checkHeadingDuplicate(incoming.type, incoming.contentMd, existingBlocks, protectedBlockIds) ?? {
        action: 'keep',
      }
    );
  }

  const incomingSig = extractBlockSignature(incoming.type, incoming.contentMd, incoming.calloutKind);
  const sectionBlocks = collectSameSectionBlocks(existingBlocks, existingBlocks.length, 12, protectedBlockIds);
  if (sectionBlocks.length === 0) return { action: 'keep' };

  if (incomingSig.isTable) {
    return checkTableRules(incomingSig, sectionBlocks, protectedBlockIds) ?? { action: 'keep' };
  }

  return (
    checkTableRegressionDrop(incoming.type, incomingSig, sectionBlocks) ??
    resolveSectionSemanticDedup(incoming, incomingSig, sectionBlocks, protectedBlockIds) ?? {
      action: 'keep',
    }
  );
}

function isOpaqueNonMarkdownType(type: BlockType): boolean {
  return type === 'code' || type === 'math' || type === 'divider' || type === 'audio_bookmark';
}

function hasRawMarkdownDefect(block: Pick<NoteBlock, 'type' | 'contentMd' | 'codeLang' | 'calloutKind'>): boolean {
  if (isOpaqueNonMarkdownType(block.type)) return false;
  const md = block.contentMd;
  if (headingLevel(block.type) > 0) {
    return md.includes('\n') || (md.length > 220 && /(?:^|\s)(?:[-*•]|\d+[.)])\s/.test(md));
  }

  const normalized = normalizeOpContentToAtomicBlocks({
    type: block.type,
    contentMd: md,
    codeLang: block.codeLang,
    calloutKind: block.calloutKind,
  });
  if (normalized.length > 1) return true;
  if (normalized.length !== 1) return false;
  const single = normalized[0]!;
  return single.type !== block.type || (block.type === 'callout' && single.contentMd !== md.trim());
}

function toCandidateSnapshot(b: NoteBlock, contentMd = b.contentMd): LiveCandidateBlock {
  return {
    id: b.id,
    type: b.type,
    contentMd,
    codeLang: b.codeLang,
    calloutKind: b.calloutKind,
    audioStartMs: b.audioStartMs,
    audioEndMs: b.audioEndMs,
    status: b.status,
  };
}

function recordCriticalFacts(sig: BlockSignature, allFacts: Set<string>): void {
  for (const n of sig.criticalFacts.numbers) allFacts.add(`n:${n}`);
  for (const m of sig.criticalFacts.math) allFacts.add(`m:${m}`);
  for (const c of sig.criticalFacts.code) allFacts.add(`c:${c}`);
}

function countBlockRedundancyIssues(
  b: NoteBlock,
  sig: BlockSignature,
  seenInSection: readonly LiveCandidateBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): { duplicates: number; rawDefects: number } {
  if (!isMutableUnprotectedBlock(b, protectedBlockIds)) {
    return { duplicates: 0, rawDefects: 0 };
  }
  const rawDefects = hasRawMarkdownDefect(b) ? 1 : 0;
  let duplicates = sig.isTable && sig.table ? deduplicateTableRows(sig.table).removedCount : 0;

  if (b.type === 'h1' || b.type === 'h2') {
    if (checkHeadingDuplicate(b.type, b.contentMd, seenInSection, protectedBlockIds)) {
      duplicates += 1;
    }
    return { duplicates, rawDefects };
  }

  const res = resolveLiveCandidateDedup(
    {
      type: b.type,
      contentMd: b.contentMd,
      codeLang: b.codeLang,
      calloutKind: b.calloutKind,
      audioStartMs: b.audioStartMs,
    },
    seenInSection,
    protectedBlockIds,
  );
  if (res.action === 'drop' || res.action === 'update') duplicates += 1;
  return { duplicates, rawDefects };
}

/**
 * Layer 4 Document Redundancy & Structural Integrity Auditor.
 */
export function auditDocumentRedundancy(
  blocks: readonly NoteBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): DocumentRedundancyAudit {
  const active = blocks.filter((b) => b.status !== 'retracted');
  let duplicatePairCount = 0;
  let rawMarkdownDefectCount = 0;
  let chronologyInversions = 0;
  const allFacts = new Set<string>();
  const seenInSection: LiveCandidateBlock[] = [];
  let prevNonHeadingStartMs: number | null = null;

  for (const b of active) {
    const sig = extractBlockSignature(b.type, b.contentMd, b.calloutKind);
    recordCriticalFacts(sig, allFacts);

    if (headingLevel(b.type) === 0 && b.audioStartMs > 0) {
      if (prevNonHeadingStartMs !== null && b.audioStartMs + 30_000 < prevNonHeadingStartMs) {
        chronologyInversions += 1;
      }
      prevNonHeadingStartMs = b.audioStartMs;
    }

    const counts = countBlockRedundancyIssues(b, sig, seenInSection, protectedBlockIds);
    duplicatePairCount += counts.duplicates;
    rawMarkdownDefectCount += counts.rawDefects;
    seenInSection.push(toCandidateSnapshot(b));
  }

  return {
    duplicatePairCount,
    rawMarkdownDefectCount,
    chronologyInversions,
    criticalFactCount: allFacts.size,
  };
}

function appendNormalizedExpansion(
  actions: CleanupAction[],
  source: NoteBlock,
  expanded: readonly NormalizedAtomicBlock[],
  tempCounter: { value: number },
  simSeen: LiveCandidateBlock[],
): void {
  const first = expanded[0]!;
  actions.push({
    kind: 'update',
    targetBlockId: source.id,
    type: first.type,
    contentMd: first.contentMd,
    codeLang: first.codeLang,
    calloutKind: first.calloutKind,
  });
  simSeen.push({
    id: source.id,
    type: first.type,
    contentMd: first.contentMd,
    codeLang: first.codeLang,
    calloutKind: first.calloutKind,
    audioStartMs: source.audioStartMs,
    audioEndMs: source.audioEndMs,
    status: source.status,
  });

  let prevAnchor = source.id;
  for (let i = 1; i < expanded.length; i += 1) {
    const part = expanded[i]!;
    const tempId = `__cleanup_${++tempCounter.value}`;
    actions.push({
      kind: 'insert_after',
      afterBlockId: prevAnchor,
      tempId,
      type: part.type,
      contentMd: part.contentMd,
      codeLang: part.codeLang,
      calloutKind: part.calloutKind,
      audioStartMs: source.audioStartMs,
      audioEndMs: source.audioEndMs,
    });
    simSeen.push({
      id: tempId,
      type: part.type,
      contentMd: part.contentMd,
      codeLang: part.codeLang,
      calloutKind: part.calloutKind,
      audioStartMs: source.audioStartMs,
      audioEndMs: source.audioEndMs,
      status: source.status,
    });
    prevAnchor = tempId;
  }
}

function applyCleanupUpdateResolution(
  actions: CleanupAction[],
  simSeen: LiveCandidateBlock[],
  sourceBlockId: string,
  resolution: Extract<LiveDedupResolution, { action: 'update' }>,
  scopeBlockIds?: ReadonlySet<string>,
): boolean {
  const targetEntry = simSeen.find((entry) => entry.id === resolution.targetBlockId);
  const targetInScope = !scopeBlockIds || scopeBlockIds.has(resolution.targetBlockId);
  if (!targetEntry || targetEntry.id.startsWith('__cleanup_') || !targetInScope) {
    return false;
  }
  actions.push({
    kind: 'update',
    targetBlockId: resolution.targetBlockId,
    type: resolution.type,
    contentMd: resolution.contentMd,
    codeLang: null,
    calloutKind: resolution.calloutKind ?? null,
  });
  targetEntry.type = resolution.type;
  targetEntry.contentMd = resolution.contentMd;
  targetEntry.calloutKind = resolution.calloutKind ?? null;
  actions.push({ kind: 'retract', targetBlockId: sourceBlockId, reason: resolution.reason });

  for (const extraId of resolution.retractExtraIds ?? []) {
    if (!extraId.startsWith('__cleanup_') && (!scopeBlockIds || scopeBlockIds.has(extraId))) {
      actions.push({ kind: 'retract', targetBlockId: extraId, reason: resolution.reason });
      const extraIdx = simSeen.findIndex((e) => e.id === extraId);
      if (extraIdx >= 0) simSeen.splice(extraIdx, 1);
    }
  }
  return true;
}

function cleanSelfTableRows(b: NoteBlock): { workingMd: string; selfUpdated: boolean } {
  if (b.type !== 'paragraph') return { workingMd: b.contentMd, selfUpdated: false };
  const parsedTable = parseMarkdownTable(b.contentMd);
  if (!parsedTable) return { workingMd: b.contentMd, selfUpdated: false };
  const { table: dedupedTable, removedCount } = deduplicateTableRows(parsedTable);
  return removedCount > 0
    ? { workingMd: tableToMarkdown(dedupedTable), selfUpdated: true }
    : { workingMd: b.contentMd, selfUpdated: false };
}

function processCleanupCandidateBlock(
  b: NoteBlock,
  actions: CleanupAction[],
  simSeen: LiveCandidateBlock[],
  tempCounter: { value: number },
  protectedBlockIds?: ReadonlySet<string>,
  scopeBlockIds?: ReadonlySet<string>,
): void {
  if (hasRawMarkdownDefect(b)) {
    const expanded = normalizeOpContentToAtomicBlocks({
      type: b.type,
      contentMd: b.contentMd,
      codeLang: b.codeLang,
      calloutKind: b.calloutKind,
    });
    if (expanded.length === 0) {
      actions.push({ kind: 'retract', targetBlockId: b.id, reason: 'empty_after_normalize' });
    } else {
      appendNormalizedExpansion(actions, b, expanded, tempCounter, simSeen);
    }
    return;
  }

  const { workingMd, selfUpdated } = cleanSelfTableRows(b);
  const resolution = resolveLiveCandidateDedup(
    {
      type: b.type,
      contentMd: workingMd,
      codeLang: b.codeLang,
      calloutKind: b.calloutKind,
      audioStartMs: b.audioStartMs,
    },
    simSeen,
    protectedBlockIds,
  );

  if (resolution.action === 'drop') {
    actions.push({ kind: 'retract', targetBlockId: b.id, reason: resolution.reason });
    return;
  }
  if (
    resolution.action === 'update' &&
    applyCleanupUpdateResolution(actions, simSeen, b.id, resolution, scopeBlockIds)
  ) {
    return;
  }
  if (selfUpdated) {
    actions.push({
      kind: 'update',
      targetBlockId: b.id,
      type: b.type,
      contentMd: workingMd,
      codeLang: b.codeLang,
      calloutKind: b.calloutKind,
    });
  }
  simSeen.push(toCandidateSnapshot(b, workingMd));
}

/**
 * Layer 4 Deterministic Self-Cleaning Pass (`runDeterministicCleanupOps` engine).
 * Strictly idempotent: running on already-clean blocks emits `[]`.
 * Never mutates `user_locked`, `audio_bookmark`, `divider`, or `protectedBlockIds`.
 */
export function buildDeterministicCleanupPlan(
  blocks: readonly NoteBlock[],
  protectedBlockIds?: ReadonlySet<string>,
  scopeBlockIds?: ReadonlySet<string>,
): CleanupAction[] {
  const active = blocks.filter((b) => b.status !== 'retracted');
  const actions: CleanupAction[] = [];
  const simSeen: LiveCandidateBlock[] = [];
  const tempCounter = { value: 0 };

  for (const b of active) {
    const inScope = !scopeBlockIds || scopeBlockIds.has(b.id);
    if (!isMutableUnprotectedBlock(b, protectedBlockIds) || !inScope) {
      simSeen.push(toCandidateSnapshot(b));
      continue;
    }
    processCleanupCandidateBlock(b, actions, simSeen, tempCounter, protectedBlockIds, scopeBlockIds);
  }

  return actions;
}
