import type { BlockType, CalloutKind, NoteBlock } from '../types';
import {
  parseMarkdownTable,
  tableToMarkdown,
  type NoteSummaryStyle,
  type ParsedMarkdownTable,
} from '../../shared/noteFormatting';
import {
  cleanHeadingTitle,
  countMetaPlaceholderLeaksInText,
  demoteDegenerateTableToBullets,
  isTableDelimiterLine,
  normalizeOpContentToAtomicBlocks,
  stripMetaPlaceholderPrefixes,
  type NormalizedAtomicBlock,
} from '../../shared/markdownBlockNormalizer';
import { isScreenCaptureBlock } from '../../shared/screenCapturePayload';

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
  metaLeakageCount: number;
  meetingHedgeViolations: number;
}

export interface DocumentAuditOptions {
  style?: NoteSummaryStyle;
}

export interface DeterministicCleanupOptions {
  style?: NoteSummaryStyle;
  enforceAntiSlop?: boolean;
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

function extractIpv4AndCidrFacts(text: string, numbers: Set<string>): string {
  const withoutIpv4 = text.replaceAll(
    /\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?\b/g,
    (match) => {
      numbers.add(match);
      return ' ';
    },
  );
  return withoutIpv4.replaceAll(/(^|[\s(])(\/\d{1,2})\b/g, (_match, prefix: string, cidr: string) => {
    numbers.add(cidr);
    return `${prefix} `;
  });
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

  const withoutIpAndCidr = extractIpv4AndCidrFacts(withoutOrdinals, numbers);

  const numMatches = withoutIpAndCidr.match(/\b\d+(?:[.,]\d+)?(?:\s*(?:%|ms|s|m|h|km|mb|gb|bit))?\b/gi) ?? [];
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
  if (!rawMd.includes(':')) return null;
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

const GENERIC_REPEATABLE_LEAD_LABELS = new Set([
  'ví dụ',
  'example',
  'lưu ý',
  'chú ý',
  'note',
  'tip',
  'warning',
  'ưu điểm',
  'nhược điểm',
  'pros',
  'cons',
  'tóm tắt',
  'kết luận',
  'câu hỏi',
  'trả lời',
]);

/**
 * Extracts raw label (preserving original casing, inline code, and math) and body text
 * before/after the first `:` on line 1, without regex backtracking.
 */
function extractRawLeadSegment(rawMd: string): { rawLabel: string; body: string } | null {
  if (!rawMd.includes(':')) return null;
  const normalized = rawMd.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const nlIdx = normalized.indexOf('\n');
  const firstLine = (nlIdx === -1 ? normalized : normalized.slice(0, nlIdx)).trim();
  if (!firstLine) return null;

  let line = firstLine;
  if (/^[-*•]\s+/.test(line)) {
    line = line.replace(/^[-*•]\s+/, '');
  } else if (/^\d{1,3}[.)]\s+/.test(line)) {
    line = line.replace(/^\d{1,3}[.)]\s+/, '');
  }
  const colonIdx = line.indexOf(':');
  if (colonIdx <= 0 || colonIdx > 96) return null;

  const rawLabel = line
    .slice(0, colonIdx)
    .replaceAll('**', '')
    .replaceAll('*', '')
    .replaceAll('==', '')
    .trim();
  if (!rawLabel) return null;

  const firstBody = line.slice(colonIdx + 1).trim();
  const restLines = nlIdx === -1 ? '' : normalized.slice(nlIdx + 1).trim();
  const body = restLines ? `${firstBody}\n${restLines}`.trim() : firstBody;
  return { rawLabel, body };
}

/**
 * Extracts technical identifiers from a lead label in strict O(n) linear time:
 * Big-O notation, inline code/math spans, version/ordinal numbers, and all-caps acronyms
 * or symbol-suffixed identifiers (e.g., BFS, DFS, TCP, UDP, C++, C#, L1, L2).
 */
const CONTRASTIVE_ANTONYM_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['tĩnh', 'động'],
  ['static', 'dynamic'],
  ['trong', 'ngoài'],
  ['internal', 'external'],
  ['đồng bộ', 'bất đồng bộ'],
  ['sync', 'async'],
  ['đối xứng', 'bất đối xứng'],
  ['cục bộ', 'toàn cục'],
  ['local', 'global'],
  ['công khai', 'riêng tư'],
  ['public', 'private'],
  ['vật lý', 'logic'],
  ['đơn', 'đa'],
  ['trực tiếp', 'gián tiếp'],
  ['cứng', 'mềm'],
  ['chủ động', 'bị động'],
  ['vào', 'ra'],
  ['gửi', 'nhận'],
  ['đọc', 'ghi'],
  ['tăng', 'giảm'],
  ['trước', 'sau'],
  ['client', 'server'],
  ['upstream', 'downstream'],
];

const TREE_HEADER_REPEATABLE_PREFIXES: readonly string[] = [
  'ưu điểm',
  'nhược điểm',
  'khuyết điểm',
  'hạn chế',
  'lợi ích',
  'điểm mạnh',
  'điểm yếu',
  'pros',
  'cons',
  'advantages',
  'disadvantages',
  'strengths',
  'weaknesses',
  'ví dụ',
  'example',
  'lưu ý',
  'chú ý',
  'cảnh báo',
  'note',
  'tip',
  'warning',
  'tóm tắt',
  'kết luận',
  'câu hỏi',
  'trả lời',
];

const TREE_HEADER_FRAMING_NOUNS = new Set([
  'yêu',
  'cầu',
  'điều',
  'kiện',
  'cần',
  'cơ',
  'chế',
  'cách',
  'nguyên',
  'lý',
  'quy',
  'tắc',
  'đặc',
  'điểm',
  'vai',
  'trò',
  'tổng',
  'quan',
  'xử',
  'khái',
  'niệm',
  'phương',
  'pháp',
  'thông',
  'tin',
  'mục',
  'tiêu',
  'chức',
  'năng',
  'requirements',
  'conditions',
  'rules',
  'mechanism',
  'overview',
  'handling',
  'process',
]);

function normalizeAntonymScanText(raw: string): string {
  const cleaned = stripMarkdownMarkup(raw)
    .normalize('NFC')
    .toLowerCase()
    .replaceAll(/[\p{P}\p{S}]+/gu, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
  return cleaned ? ` ${cleaned} ` : ' ';
}

function paddedTextHasAntonymTerm(
  padded: string,
  term: string,
  excludedCompound?: string,
): boolean {
  const source = excludedCompound
    ? padded.replaceAll(` ${excludedCompound} `, ' ')
    : padded;
  return source.includes(` ${term} `);
}

function hasContrastiveAntonymTerms(rawA: string, rawB: string): boolean {
  const padA = normalizeAntonymScanText(rawA);
  const padB = normalizeAntonymScanText(rawB);
  for (const [left, right] of CONTRASTIVE_ANTONYM_PAIRS) {
    const leftExcluded = right.endsWith(` ${left}`) ? right : undefined;
    const rightExcluded = left.endsWith(` ${right}`) ? left : undefined;
    const aL = paddedTextHasAntonymTerm(padA, left, leftExcluded);
    const aR = paddedTextHasAntonymTerm(padA, right, rightExcluded);
    const bL = paddedTextHasAntonymTerm(padB, left, leftExcluded);
    const bR = paddedTextHasAntonymTerm(padB, right, rightExcluded);
    if ((aL && !aR && bR && !bL) || (aR && !aL && bL && !bR)) {
      return true;
    }
  }
  return false;
}

function addDelimitedTechIds(
  text: string,
  delim: string,
  prefix: string,
  ids: Set<string>,
): void {
  if (!text.includes(delim)) return;
  for (const span of extractInlineDelimitedSpans(text, delim)) {
    if (span.length > 0) ids.add(`${prefix}:${span}`);
  }
}

function addAcronymTechIds(text: string, ids: Set<string>): void {
  for (const tok of text.split(/[\s.,;:!?"'()[\]{}<>\\/]+/)) {
    if (tok.length >= 2 && /^[A-Z][A-Z0-9_+#-]{1,}$/.test(tok)) {
      ids.add(`acr:${tok}`);
    }
  }
}

function extractLeadTechnicalIds(rawLabel: string): Set<string> {
  const ids = new Set<string>();
  if (!/[A-Z0-9`$ΘΩ/]/.test(rawLabel)) return ids;
  const ipFacts = new Set<string>();
  const strippedIp = extractIpv4AndCidrFacts(rawLabel, ipFacts);
  for (const fact of ipFacts) {
    const tag = fact.startsWith('/') ? 'cidr' : 'ip';
    ids.add(`${tag}:${fact}`);
  }
  if (strippedIp.includes('(')) {
    for (const m of strippedIp.match(/[OΘΩ]\([^)\n]{1,40}\)/g) ?? []) {
      ids.add(`bigo:${m.toLowerCase().replaceAll(/\s+/g, '')}`);
    }
  }
  addDelimitedTechIds(strippedIp, '`', 'code', ids);
  addDelimitedTechIds(strippedIp, '$', 'math', ids);
  for (const num of strippedIp.match(/\d+(?:\.\d+)*/g) ?? []) {
    ids.add(`num:${num}`);
  }
  addAcronymTechIds(strippedIp, ids);
  return ids;
}

function isPureAsciiShortDisjointLabel(
  termA: string,
  termB: string,
  labelShared: number,
): boolean {
  if (labelShared > 0) return false;
  if (!isAsciiPrintable(termA) || !isAsciiPrintable(termB)) return false;
  return termA.split(' ').length <= 2 && termB.split(' ').length <= 2;
}

function evaluateLeadBodyOverlap(
  bodyA: string,
  bodyB: string,
): {
  compatible: boolean;
  shared: number;
  containMin: number;
  jaccard: number;
  minSize: number;
} {
  if (!bodyA.trim() || !bodyB.trim()) {
    return { compatible: false, shared: 0, containMin: 0, jaccard: 0, minSize: 0 };
  }
  const bodySigA = extractBlockSignature('paragraph', bodyA);
  const bodySigB = extractBlockSignature('paragraph', bodyB);
  if (canSafelyConsolidate(bodySigA, bodySigB) === 'distinct') {
    return { compatible: false, shared: 0, containMin: 0, jaccard: 0, minSize: 0 };
  }
  const bTokA = bodySigA.coreTokensNoGloss;
  const bTokB = bodySigB.coreTokensNoGloss;
  return {
    compatible: true,
    shared: setIntersectionCount(bTokA, bTokB),
    containMin: setContainMin(bTokA, bTokB),
    jaccard: setJaccard(bTokA, bTokB),
    minSize: Math.min(bTokA.size, bTokB.size),
  };
}

function hasTechnicalLeadIdConflict(
  rawA: { rawLabel: string; body: string } | null,
  rawB: { rawLabel: string; body: string } | null,
): boolean {
  if (!rawA || !rawB) return false;
  const techA = extractLeadTechnicalIds(rawA.rawLabel);
  const techB = extractLeadTechnicalIds(rawB.rawLabel);
  return (techA.size > 0 || techB.size > 0) && !setsEqual(techA, techB);
}

function isSynonymLeadBodyMatch(
  rawA: { rawLabel: string; body: string } | null,
  rawB: { rawLabel: string; body: string } | null,
  labelShared: number,
): boolean {
  if (!rawA || !rawB || !rawA.body.trim() || !rawB.body.trim()) return false;
  // Cheap token pre-filter before full critical-fact signature extraction (keeps 500-block audit O(n) fast)
  const fastTokA = tokenizeNfcSalient(rawA.body);
  const fastTokB = tokenizeNfcSalient(rawB.body);
  const minSharedNeeded = labelShared >= 1 ? 4 : 5;
  if (fastTokA.size < 4 || fastTokB.size < 4 || setIntersectionCount(fastTokA, fastTokB) < minSharedNeeded) {
    return false;
  }

  const overlap = evaluateLeadBodyOverlap(rawA.body, rawB.body);
  if (!overlap.compatible || overlap.minSize < 4) return false;
  if (
    labelShared >= 1 &&
    overlap.shared >= 4 &&
    (overlap.containMin >= 0.62 || overlap.jaccard >= 0.45)
  ) {
    return true;
  }
  return overlap.shared >= 5 && (overlap.containMin >= 0.78 || overlap.jaccard >= 0.6);
}

/**
 * Vietnamese diacritic minimal-pair & distinct-subject guard (`#161` Stress D)
 * with 2-tier body-overlap relaxation for generic Vietnamese synonym labels.
 */
export function leadTermsConflict(mdA: string, mdB: string): boolean {
  const termA = extractLeadSubjectTerm(mdA);
  const termB = extractLeadSubjectTerm(mdB);
  if (!termA || !termB || termA === termB) return false;

  // Hard Guard 1: Vietnamese diacritic minimal pairs (e.g. vi mô vs vĩ mô) — NEVER overridden
  if (foldVietnameseDiacritics(termA) === foldVietnameseDiacritics(termB)) return true;

  const rawA = extractRawLeadSegment(mdA);
  const rawB = extractRawLeadSegment(mdB);

  // Hard Guard 2: Distinct Big-O, code/math, numbers/versions, or all-caps acronyms (BFS/DFS, C++/C#, Bước 1/2)
  if (hasTechnicalLeadIdConflict(rawA, rawB)) return true;

  // Hard Guard 2b: Explicit contrastive antonym pairs (tĩnh/động, trong/ngoài, đồng bộ/bất đồng bộ, etc.)
  if (hasContrastiveAntonymTerms(termA, termB)) return true;

  const tokA = tokenizeNfcSalient(termA);
  const tokB = tokenizeNfcSalient(termB);
  if (tokA.size === 0 || tokB.size === 0) return termA !== termB;

  // Hard Guard 3: Pure-ASCII short disjoint labels (Stack/Queue, Heap/Trie, Map/Set)
  const labelShared = setIntersectionCount(tokA, tokB);
  if (isPureAsciiShortDisjointLabel(termA, termB, labelShared)) return true;

  // Fast pass: high label lexical similarity
  if (setJaccard(tokA, tokB) >= 0.72 || setContainMin(tokA, tokB) >= 0.85) return false;

  return !isSynonymLeadBodyMatch(rawA, rawB, labelShared);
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

export function isDuplicateHeadingTitle(titleA: string, titleB: string): boolean {
  const normA = cleanHeadingTitle(titleA).normalize('NFC').toLowerCase();
  const normB = cleanHeadingTitle(titleB).normalize('NFC').toLowerCase();
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const tokA = tokenizeNfcSalient(normA);
  const tokB = tokenizeNfcSalient(normB);
  if (tokA.size === 0 || tokB.size === 0) return false;
  return setContainMin(tokA, tokB) >= 0.85 && setJaccard(tokA, tokB) >= 0.7;
}

function isNearDuplicateH1Title(titleA: string, titleB: string): boolean {
  if (isDuplicateHeadingTitle(titleA, titleB)) return true;
  const tokA = tokenizeNfcSalient(cleanHeadingTitle(titleA));
  const tokB = tokenizeNfcSalient(cleanHeadingTitle(titleB));
  if (tokA.size === 0 || tokB.size === 0) return false;
  return setContainMin(tokA, tokB) >= 0.55;
}

export function resolveSingletonH1Action(
  incomingTitle: string,
  existingBlocks: readonly LiveCandidateBlock[],
  protectedBlockIds?: ReadonlySet<string>,
): { action: 'keep' } | { action: 'drop'; matchedBlockId: string } | { action: 'demote_h2'; existingH1Id: string } {
  for (const b of existingBlocks) {
    if (b.status === 'retracted' || b.type !== 'h1' || protectedBlockIds?.has(b.id)) continue;
    if (isNearDuplicateH1Title(b.contentMd, incomingTitle)) {
      return { action: 'drop', matchedBlockId: b.id };
    }
    return { action: 'demote_h2', existingH1Id: b.id };
  }
  return { action: 'keep' };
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

export function parseTopLevelListItems(contentMd: string): string[] {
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

export function renumberListItems(
  items: readonly string[],
  type: 'bullet' | 'numbered',
  startOrdinal = 1,
): string {
  if (type === 'bullet') return items.join('\n');
  return items
    .map((item, idx) => {
      const lines = item.split('\n');
      const first = lines[0]!.replace(/^\s*(?:\d{1,3}[.)]|[-*•])\s+/, '');
      lines[0] = `${startOrdinal + idx}. ${first}`;
      return lines.join('\n');
    })
    .join('\n');
}

function hasExactNonGenericSubjectMatch(mdA: string, mdB: string): boolean {
  const termA = extractLeadSubjectTerm(mdA);
  const termB = extractLeadSubjectTerm(mdB);
  if (!termA || !termB || termA !== termB) return false;
  if (GENERIC_REPEATABLE_LEAD_LABELS.has(termA)) return false;

  const rawA = extractRawLeadSegment(mdA);
  const rawB = extractRawLeadSegment(mdB);
  if (!rawA || !rawB) return false;
  const overlap = evaluateLeadBodyOverlap(rawA.body, rawB.body);
  if (!overlap.compatible) return false;
  return overlap.shared >= 1 || overlap.containMin >= 0.25;
}

function hasAnyCriticalFact(facts: CriticalFacts): boolean {
  return (
    facts.numbers.size > 0 ||
    facts.math.size > 0 ||
    facts.code.size > 0 ||
    facts.negations.size > 0
  );
}

function shouldUpgradeMatchedItem(
  existingSig: BlockSignature,
  incomingSig: BlockSignature,
  safety: 'distinct' | 'allow_upgrade' | 'allow_drop_new' | 'allow_both',
): boolean {
  if (safety === 'allow_upgrade') return true;
  return safety === 'allow_both' && incomingSig.richnessScore > existingSig.richnessScore;
}

/**
 * Merges a richer replacement list item with any non-overlapping indented child lines
 * from the older item so nested `  - detail` sub-bullets are never lost on upgrade.
 */
export function mergeMatchedListItemWithChildren(oldItem: string, newItem: string): string {
  const oldLines = oldItem.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  if (oldLines.length <= 1) return newItem;
  const oldChildren = oldLines.slice(1).filter((l) => l.trim().length > 0);
  if (oldChildren.length === 0) return newItem;

  const newSig = extractBlockSignature('bullet', newItem);
  const preserved: string[] = [];
  for (const childLine of oldChildren) {
    const childSig = extractBlockSignature('bullet', childLine);
    if (childSig.coreTokensNoGloss.size === 0 && !hasAnyCriticalFact(childSig.criticalFacts)) {
      continue;
    }
    const childSafety = canSafelyConsolidate(newSig, childSig);
    const canDropChild = childSafety === 'allow_drop_new' || childSafety === 'allow_both';
    if (
      canDropChild &&
      childSig.coreTokensNoGloss.size > 0 &&
      setContainment(childSig.coreTokensNoGloss, newSig.coreTokensNoGloss) >= 0.68
    ) {
      continue;
    }
    preserved.push(childLine);
  }
  return preserved.length > 0 ? `${newItem.trimEnd()}\n${preserved.join('\n')}` : newItem;
}

export function listItemsMatch(itemA: string, itemB: string): boolean {
  if (leadTermsConflict(itemA, itemB)) return false;
  const sigA = extractBlockSignature('bullet', itemA);
  const sigB = extractBlockSignature('bullet', itemB);
  if (canSafelyConsolidate(sigA, sigB) === 'distinct') return false;
  if (sigA.normalizedExact === sigB.normalizedExact) return true;
  if (hasExactNonGenericSubjectMatch(itemA, itemB)) return true;
  if (sigA.coreTokensNoGloss.size >= 2 && sigB.coreTokensNoGloss.size >= 2) {
    if (setContainMin(sigA.coreTokensNoGloss, sigB.coreTokensNoGloss) >= 0.68) return true;
  }
  const rawA = extractRawLeadSegment(itemA);
  const rawB = extractRawLeadSegment(itemB);
  if (rawA && rawB) {
    const overlap = evaluateLeadBodyOverlap(rawA.body, rawB.body);
    if (overlap.compatible && overlap.shared >= 4 && overlap.containMin >= 0.62 && overlap.jaccard >= 0.45) {
      return true;
    }
  }
  return false;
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
      const safety = canSafelyConsolidate(sigA, sigB);
      if (shouldUpgradeMatchedItem(sigA, sigB, safety)) {
        merged[matchIdx] = mergeMatchedListItemWithChildren(merged[matchIdx]!, itemB);
      } else {
        merged[matchIdx] = mergeMatchedListItemWithChildren(itemB, merged[matchIdx]!);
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
  // Singleton h1 invariant: scan all active blocks regardless of intermediate headings or locks
  if (incomingType === 'h1') {
    const h1Decision = resolveSingletonH1Action(incomingMd, existingBlocks, protectedBlockIds);
    if (h1Decision.action === 'drop') {
      return {
        action: 'drop',
        matchedBlockId: h1Decision.matchedBlockId,
        reason: 'duplicate_singleton_h1',
      };
    }
    return null;
  }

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

function isSingleConceptBody(type: BlockType, contentMd: string): boolean {
  if (type === 'paragraph') return true;
  if (type === 'bullet' || type === 'numbered') {
    return parseTopLevelListItems(contentMd).length === 1;
  }
  return false;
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

  const bothBody = isBodyType(existing.type) && isBodyType(incoming.type);
  const canMutateExisting = isMutableUnprotectedBlock(existing, protectedBlockIds);

  // Exact non-generic subject match on single-concept body blocks (e.g. Difference Array weak -> rich nested upgrade)
  if (
    bothBody &&
    isSingleConceptBody(existing.type, existing.contentMd) &&
    isSingleConceptBody(incoming.type, incoming.contentMd) &&
    hasExactNonGenericSubjectMatch(existing.contentMd, incoming.contentMd)
  ) {
    const canUpgrade = canMutateExisting && (safety === 'allow_upgrade' || safety === 'allow_both');
    const canDrop = safety === 'allow_drop_new' || safety === 'allow_both';
    if (canUpgrade && incomingSig.richnessScore > existingSig.richnessScore) {
      return {
        action: 'update',
        targetBlockId: existing.id,
        type: incoming.type,
        contentMd: mergeMatchedListItemWithChildren(existing.contentMd, incoming.contentMd),
        calloutKind: incoming.calloutKind,
        reason: 'exact_subject_upgrade',
      };
    }
    if (canDrop && existingSig.richnessScore >= incomingSig.richnessScore) {
      return { action: 'drop', matchedBlockId: existing.id, reason: 'exact_subject_drop' };
    }
  }

  const shared = setIntersectionCount(existingSig.coreTokensNoGloss, incomingSig.coreTokensNoGloss);
  const jaccard = setJaccard(existingSig.coreTokensNoGloss, incomingSig.coreTokensNoGloss);
  const containMin = setContainMin(existingSig.coreTokensNoGloss, incomingSig.coreTokensNoGloss);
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
    canMutateExisting,
  );
}

interface ParsedSubBulletTree {
  headerLine: string;
  headerText: string;
  children: string[];
  childIndent: string;
}

function parseSubBulletTree(type: BlockType, contentMd: string): ParsedSubBulletTree | null {
  if (type !== 'bullet') return null;
  if (parseTopLevelListItems(contentMd).length !== 1) return null;
  const lines = contentMd
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);
  if (lines.length < 2) return null;
  const headerLine = lines[0]!.trimEnd();
  if (!headerLine.endsWith(':')) return null;

  const restLines = lines.slice(1);
  const children = parseTopLevelListItems(restLines.join('\n'));
  if (children.length === 0) return null;
  for (const child of children) {
    if (!/^\s*[-*•]\s+/.test(child)) return null;
  }

  const headerText = headerLine.trim().replace(/^[-*•]\s+/, '').slice(0, -1).trim();
  if (!headerText) return null;
  const firstChild = children[0]!;
  const indentLen = firstChild.length - firstChild.trimStart().length;
  const childIndent = indentLen > 0 ? firstChild.slice(0, indentLen) : '  ';
  return { headerLine, headerText, children, childIndent };
}

function extractSpacedDelimitedSpans(text: string, delim: string): string[] {
  const out: string[] = [];
  let idx = text.indexOf(delim);
  while (idx !== -1) {
    const end = text.indexOf(delim, idx + delim.length);
    if (end === -1) break;
    const inner = text.slice(idx + delim.length, end).trim();
    if (inner.length > 0 && inner.length <= 120) {
      out.push(inner.normalize('NFC').toLowerCase().replaceAll(/\s+/g, ' '));
    }
    idx = text.indexOf(delim, end + delim.length);
  }
  return out;
}

function extractParentheticalSpans(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('(', i);
    if (open === -1) break;
    const close = text.indexOf(')', open + 1);
    if (close === -1) break;
    if (close - open <= 64) {
      const inner = stripMarkdownMarkup(text.slice(open + 1, close))
        .normalize('NFC')
        .toLowerCase()
        .replaceAll(/\s+/g, ' ')
        .trim();
      if (inner.length > 0) out.push(inner);
    }
    i = close + 1;
  }
  return out;
}

function isLeadingWordChar(ch: string): boolean {
  return /[A-Za-z0-9\p{L}]/u.test(ch);
}

function isTrailingWordChar(ch: string): boolean {
  return /[A-Za-z0-9\p{L}_+#-]/u.test(ch);
}

function trimWordOuterPunctuation(word: string): string {
  const chars = Array.from(word);
  let start = 0;
  while (start < chars.length && !isLeadingWordChar(chars[start]!)) {
    start += 1;
  }
  let end = chars.length;
  while (end > start && !isTrailingWordChar(chars[end - 1]!)) {
    end -= 1;
  }
  return start < end ? chars.slice(start, end).join('') : '';
}

function extractMidSentenceCapitalizedTerms(rawHeader: string): string[] {
  const cleaned = rawHeader
    .replaceAll('**', ' ')
    .replaceAll('`', ' ')
    .replaceAll('==', ' ');
  const words = cleaned.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let run: string[] = [];

  const flushRun = (): void => {
    if (run.length > 0) {
      out.push(run.join(' ').normalize('NFC').toLowerCase());
      run = [];
    }
  };

  for (let i = 1; i < words.length; i += 1) {
    const stripped = trimWordOuterPunctuation(words[i]!);
    if (stripped.length >= 2 && /^\p{Lu}[\p{L}\p{N}_+#-]+$/u.test(stripped)) {
      run.push(stripped);
    } else {
      flushRun();
    }
  }
  flushRun();
  return out;
}

function extractMarkedHeaderTerms(rawHeader: string): string[] {
  const seen = new Set<string>();
  const add = (term: string): void => {
    const norm = term.normalize('NFC').toLowerCase().replaceAll(/\s+/g, ' ').trim();
    if (norm.length > 0) seen.add(norm);
  };
  for (const s of extractSpacedDelimitedSpans(rawHeader, '**')) add(s);
  for (const s of extractSpacedDelimitedSpans(rawHeader, '`')) add(s);
  for (const s of extractParentheticalSpans(rawHeader)) add(s);
  for (const s of extractMidSentenceCapitalizedTerms(rawHeader)) add(s);
  return Array.from(seen);
}

function normalizePhraseBoundaryText(text: string): string {
  const cleaned = stripMarkdownMarkup(text)
    .normalize('NFC')
    .toLowerCase()
    .replaceAll(/[\s.,;:!?"'()[\]{}<>\\*_+~|–—]+/g, ' ')
    .trim();
  return cleaned ? ` ${cleaned} ` : ' ';
}

function isPhrasePresentInNormalized(term: string, normalizedHaystack: string): boolean {
  const normTerm = term
    .normalize('NFC')
    .toLowerCase()
    .replaceAll(/[\s.,;:!?"'()[\]{}<>\\*_+~|–—]+/g, ' ')
    .trim();
  return normTerm.length > 0 && normalizedHaystack.includes(` ${normTerm} `);
}

function extractHeaderRepeatablePrefix(normHdr: string): string | null {
  for (const prefix of TREE_HEADER_REPEATABLE_PREFIXES) {
    if (normHdr === prefix || normHdr.startsWith(`${prefix} `)) {
      return prefix;
    }
  }
  return null;
}

function hasDiacriticMinimalPairInHeaders(
  normHdrA: string,
  normHdrB: string,
  hdrTokA: ReadonlySet<string>,
  hdrTokB: ReadonlySet<string>,
  existingFullSig: BlockSignature,
  incomingFullSig: BlockSignature,
): boolean {
  if (normHdrA !== normHdrB && foldVietnameseDiacritics(normHdrA) === foldVietnameseDiacritics(normHdrB)) {
    return true;
  }
  const remBByFold = new Map<string, string>();
  for (const tb of hdrTokB) {
    if (TREE_HEADER_FRAMING_NOUNS.has(tb) || existingFullSig.salientTokens.has(tb)) continue;
    remBByFold.set(foldVietnameseDiacritics(tb), tb);
  }
  for (const ta of hdrTokA) {
    if (TREE_HEADER_FRAMING_NOUNS.has(ta) || incomingFullSig.salientTokens.has(ta)) continue;
    const tb = remBByFold.get(foldVietnameseDiacritics(ta));
    if (tb && tb !== ta) return true;
  }
  return false;
}

function hasHeaderFactOrTechConflict(
  headerTextA: string,
  headerTextB: string,
  hdrSigA: BlockSignature,
  hdrSigB: BlockSignature,
  existingFullSig: BlockSignature,
): boolean {
  if (!setsEqual(hdrSigA.criticalFacts.negations, hdrSigB.criticalFacts.negations)) return true;
  if (canSafelyConsolidate(hdrSigA, hdrSigB) === 'distinct') return true;
  if (!isSubsetOf(hdrSigB.criticalFacts.numbers, existingFullSig.criticalFacts.numbers)) return true;
  if (!isSubsetOf(hdrSigB.criticalFacts.math, existingFullSig.criticalFacts.math)) return true;
  if (!isSubsetOf(hdrSigB.criticalFacts.code, existingFullSig.criticalFacts.code)) return true;

  const techA = extractLeadTechnicalIds(headerTextA);
  const techB = extractLeadTechnicalIds(headerTextB);
  return (techA.size > 0 || techB.size > 0) && !setsEqual(techA, techB);
}

function hasMutuallyExclusiveMarkedTerms(
  headerTextA: string,
  headerTextB: string,
  normExistingText: string,
  normIncomingText: string,
): boolean {
  const termsA = extractMarkedHeaderTerms(headerTextA);
  const termsB = extractMarkedHeaderTerms(headerTextB);
  if (termsA.length === 0 || termsB.length === 0) return false;
  const aExclusive = termsA.some((t) => !isPhrasePresentInNormalized(t, normIncomingText));
  const bExclusive = termsB.some((t) => !isPhrasePresentInNormalized(t, normExistingText));
  return aExclusive && bExclusive;
}

function hasParallelStemModifierConflict(
  hdrTokA: ReadonlySet<string>,
  hdrTokB: ReadonlySet<string>,
  existingFullSig: BlockSignature,
  incomingFullSig: BlockSignature,
): boolean {
  if (setContainMin(hdrTokA, hdrTokB) < 0.5) return false;
  let aHasUnique = false;
  for (const tok of hdrTokA) {
    if (!TREE_HEADER_FRAMING_NOUNS.has(tok) && !incomingFullSig.salientTokens.has(tok)) {
      aHasUnique = true;
      break;
    }
  }
  if (!aHasUnique) return false;
  for (const tok of hdrTokB) {
    if (!TREE_HEADER_FRAMING_NOUNS.has(tok) && !existingFullSig.salientTokens.has(tok)) {
      return true;
    }
  }
  return false;
}

function headersConflictForTreeMerge(
  treeA: ParsedSubBulletTree,
  treeB: ParsedSubBulletTree,
  existingFullSig: BlockSignature,
  incomingFullSig: BlockSignature,
  hdrSigA: BlockSignature,
  hdrSigB: BlockSignature,
  normExistingText: string,
  normIncomingText: string,
): boolean {
  const normHdrA = stripMarkdownMarkup(treeA.headerText)
    .normalize('NFC')
    .toLowerCase()
    .replaceAll(/\s+/g, ' ')
    .trim();
  const normHdrB = stripMarkdownMarkup(treeB.headerText)
    .normalize('NFC')
    .toLowerCase()
    .replaceAll(/\s+/g, ' ')
    .trim();

  if (normHdrA === normHdrB) return false;

  const hdrTokA = hdrSigA.coreTokensNoGloss;
  const hdrTokB = hdrSigB.coreTokensNoGloss;
  const hdrShared = setIntersectionCount(hdrTokA, hdrTokB);

  // Guard 1: Vietnamese diacritic minimal pairs (vi mô / vĩ mô)
  if (hasDiacriticMinimalPairInHeaders(normHdrA, normHdrB, hdrTokA, hdrTokB, existingFullSig, incomingFullSig)) {
    return true;
  }
  // Guard 2: Header critical facts, polarity & full-line technical IDs (IPv4/CIDR, Big-O, code/math, numbers, acronyms)
  if (hasHeaderFactOrTechConflict(treeA.headerText, treeB.headerText, hdrSigA, hdrSigB, existingFullSig)) {
    return true;
  }
  // Guard 3: Pure-ASCII short disjoint headers (Stack / Queue)
  if (isPureAsciiShortDisjointLabel(normHdrA, normHdrB, hdrShared)) return true;
  // Guard 4: Distinct repeatable / contrast prefix (ưu điểm / nhược điểm, pros / cons, ví dụ, lưu ý...)
  const prefixA = extractHeaderRepeatablePrefix(normHdrA);
  const prefixB = extractHeaderRepeatablePrefix(normHdrB);
  if ((prefixA || prefixB) && prefixA !== prefixB) return true;
  // Guard 5: Explicit Vietnamese/English contrastive antonym pairs
  if (hasContrastiveAntonymTerms(treeA.headerText, treeB.headerText)) return true;
  // Guard 6: Mutually exclusive marked/named header terms (**bold**, `code`, (paren), mid-sentence capitals)
  if (hasMutuallyExclusiveMarkedTerms(treeA.headerText, treeB.headerText, normExistingText, normIncomingText)) {
    return true;
  }
  // Guard 7: Parallel-stem distinguishing modifier guard
  return hasParallelStemModifierConflict(hdrTokA, hdrTokB, existingFullSig, incomingFullSig);
}

function hasTreeTopicAnchor(
  treeA: ParsedSubBulletTree,
  treeB: ParsedSubBulletTree,
  hdrSigA: BlockSignature,
  hdrSigB: BlockSignature,
  normExistingText: string,
  normIncomingText: string,
): boolean {
  const boldCodeA = [
    ...extractSpacedDelimitedSpans(treeA.headerText, '**'),
    ...extractSpacedDelimitedSpans(treeA.headerText, '`'),
  ];
  if (boldCodeA.some((term) => isPhrasePresentInNormalized(term, normIncomingText))) {
    return true;
  }
  const boldCodeB = [
    ...extractSpacedDelimitedSpans(treeB.headerText, '**'),
    ...extractSpacedDelimitedSpans(treeB.headerText, '`'),
  ];
  if (boldCodeB.some((term) => isPhrasePresentInNormalized(term, normExistingText))) {
    return true;
  }
  const hdrTokA = hdrSigA.coreTokensNoGloss;
  const hdrTokB = hdrSigB.coreTokensNoGloss;
  return setIntersectionCount(hdrTokA, hdrTokB) >= 2 && setContainMin(hdrTokA, hdrTokB) >= 0.5;
}

function unionStringSets(a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> {
  const out = new Set<string>(a);
  for (const item of b) out.add(item);
  return out;
}

function treeChildrenMatch(
  childA: string,
  childB: string,
  sigA: BlockSignature,
  sigB: BlockSignature,
  hdrTokA: ReadonlySet<string>,
  hdrTokB: ReadonlySet<string>,
): boolean {
  if (leadTermsConflict(childA, childB)) return false;
  if (canSafelyConsolidate(sigA, sigB) === 'distinct') return false;
  if (listItemsMatch(childA, childB)) return true;

  const tokA = sigA.coreTokensNoGloss;
  const tokB = sigB.coreTokensNoGloss;
  if (Math.min(tokA.size, tokB.size) < 4) return false;
  if (setIntersectionCount(tokA, tokB) < 6) return false;
  if (setContainMin(tokA, tokB) < 0.42) return false;

  const contextualContain = Math.max(
    setContainment(tokB, unionStringSets(hdrTokA, tokA)),
    setContainment(tokA, unionStringSets(hdrTokB, tokB)),
  );
  return contextualContain >= 0.7;
}

function reindentTreeChild(child: string, targetIndent: string): string {
  const lines = child.split('\n');
  const first = lines[0] ?? '';
  const baseIndent = first.length - first.trimStart().length;
  return lines
    .map((line) => {
      const currIndent = line.length - line.trimStart().length;
      const extraIndent = Math.max(0, currIndent - baseIndent);
      return `${targetIndent}${' '.repeat(extraIndent)}${line.trimStart()}`;
    })
    .join('\n');
}

function applyMatchedTreeChild(
  mergedChildren: string[],
  matchIdx: number,
  childB: string,
  sigB: BlockSignature,
): boolean {
  const existingChild = mergedChildren[matchIdx]!;
  const sigA = extractBlockSignature('bullet', existingChild);
  const safety = canSafelyConsolidate(sigA, sigB);
  const canDropIncoming = safety === 'allow_drop_new' || safety === 'allow_both';
  if (shouldUpgradeMatchedItem(sigA, sigB, safety)) {
    mergedChildren[matchIdx] = mergeMatchedListItemWithChildren(existingChild, childB);
  } else {
    mergedChildren[matchIdx] = mergeMatchedListItemWithChildren(childB, existingChild);
  }
  return canDropIncoming;
}

function mergeSubBulletTreeChildren(
  existingTree: ParsedSubBulletTree,
  incomingTree: ParsedSubBulletTree,
  hdrTokA: ReadonlySet<string>,
  hdrTokB: ReadonlySet<string>,
): { mergedChildren: string[]; matchedCount: number; allCanDropIncoming: boolean } {
  const mergedChildren = [...existingTree.children];
  let matchedCount = 0;
  let allCanDropIncoming = true;
  let insertCursor = mergedChildren.length;

  for (const rawChildB of incomingTree.children) {
    const childB = reindentTreeChild(rawChildB, existingTree.childIndent);
    const sigB = extractBlockSignature('bullet', childB);
    const matchIdx = mergedChildren.findIndex((childA) =>
      treeChildrenMatch(
        childA,
        childB,
        extractBlockSignature('bullet', childA),
        sigB,
        hdrTokA,
        hdrTokB,
      ),
    );

    if (matchIdx >= 0) {
      matchedCount += 1;
      if (!applyMatchedTreeChild(mergedChildren, matchIdx, childB, sigB)) {
        allCanDropIncoming = false;
      }
      insertCursor = matchIdx + 1;
    } else {
      mergedChildren.splice(insertCursor, 0, childB);
      insertCursor += 1;
    }
  }

  return { mergedChildren, matchedCount, allCanDropIncoming };
}

function trySubBulletTreeMerge(
  existing: LiveCandidateBlock,
  existingSig: BlockSignature,
  incoming: { type: BlockType; contentMd: string },
  incomingSig: BlockSignature,
  existingTree: ParsedSubBulletTree,
  incomingTree: ParsedSubBulletTree,
  protectedBlockIds?: ReadonlySet<string>,
): { resolution: LiveDedupResolution | null; headersConflicted: boolean } {
  const hdrSigA = extractBlockSignature('paragraph', existingTree.headerText);
  const hdrSigB = extractBlockSignature('paragraph', incomingTree.headerText);
  const normExistingText = normalizePhraseBoundaryText(existing.contentMd);
  const normIncomingText = normalizePhraseBoundaryText(incoming.contentMd);

  if (
    headersConflictForTreeMerge(
      existingTree,
      incomingTree,
      existingSig,
      incomingSig,
      hdrSigA,
      hdrSigB,
      normExistingText,
      normIncomingText,
    )
  ) {
    return { resolution: null, headersConflicted: true };
  }

  const hasTopicAnchor = hasTreeTopicAnchor(
    existingTree,
    incomingTree,
    hdrSigA,
    hdrSigB,
    normExistingText,
    normIncomingText,
  );
  const { mergedChildren, matchedCount, allCanDropIncoming } = mergeSubBulletTreeChildren(
    existingTree,
    incomingTree,
    hdrSigA.coreTokensNoGloss,
    hdrSigB.coreTokensNoGloss,
  );

  const ratio = matchedCount / incomingTree.children.length;
  if (matchedCount < 1 || ratio < 0.5 || (!hasTopicAnchor && ratio < 1) || mergedChildren.length > 6) {
    return { resolution: null, headersConflicted: false };
  }

  const finalMd = [existingTree.headerLine, ...mergedChildren].join('\n');
  const unchanged = finalMd.trim() === existing.contentMd.trim();
  const fullyCoveredLosslessly =
    matchedCount === incomingTree.children.length && allCanDropIncoming && unchanged;

  if (!isMutableUnprotectedBlock(existing, protectedBlockIds)) {
    return {
      resolution: fullyCoveredLosslessly
        ? { action: 'drop', matchedBlockId: existing.id, reason: 'sub_bullet_tree_subset_of_locked' }
        : null,
      headersConflicted: false,
    };
  }
  if (unchanged) {
    return {
      resolution: fullyCoveredLosslessly
        ? { action: 'drop', matchedBlockId: existing.id, reason: 'sub_bullet_tree_already_covered' }
        : null,
      headersConflicted: false,
    };
  }
  return {
    resolution: {
      action: 'update',
      targetBlockId: existing.id,
      type: 'bullet',
      contentMd: finalMd,
      reason: 'sub_bullet_tree_merge',
    },
    headersConflicted: false,
  };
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
  if (
    parseSubBulletTree(existing.type, existing.contentMd) !== null &&
    parseSubBulletTree(incoming.type, incoming.contentMd) !== null
  ) {
    return null;
  }
  if (
    !existing.contentMd.includes('\n') &&
    !incoming.contentMd.includes('\n') &&
    canSafelyConsolidate(existingSig, incomingSig) === 'distinct'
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
  const incomingTree = parseSubBulletTree(incoming.type, incoming.contentMd);
  for (const existing of sectionBlocks.slice(0, 10)) {
    const existingSig = extractBlockSignature(existing.type, existing.contentMd, existing.calloutKind);
    if (existingSig.isTable) continue;

    const listMerge = tryItemLevelListMerge(existing, existingSig, incoming, incomingSig, protectedBlockIds);
    if (listMerge) return listMerge;

    const existingTree = incomingTree ? parseSubBulletTree(existing.type, existing.contentMd) : null;
    if (existingTree && incomingTree) {
      const treeOutcome = trySubBulletTreeMerge(
        existing,
        existingSig,
        incoming,
        incomingSig,
        existingTree,
        incomingTree,
        protectedBlockIds,
      );
      if (treeOutcome.resolution) return treeOutcome.resolution;
      if (treeOutcome.headersConflicted) continue;
    }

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

interface H2SectionSnapshot {
  heading: LiveCandidateBlock;
  blocks: LiveCandidateBlock[];
}

function collectH2ChildrenUntilNextMajorHeading(
  active: readonly NoteBlock[],
  h2Idx: number,
): NoteBlock[] {
  const children: NoteBlock[] = [];
  for (let j = h2Idx + 1; j < active.length; j += 1) {
    const next = active[j]!;
    if (next.type === 'h1' || next.type === 'h2') break;
    children.push(next);
  }
  return children;
}

function findMatchingEarlierH2Section(
  seenH2Sections: readonly H2SectionSnapshot[],
  title: string,
): H2SectionSnapshot | null {
  for (let i = seenH2Sections.length - 1; i >= 0; i -= 1) {
    const sec = seenH2Sections[i]!;
    if (isDuplicateHeadingTitle(sec.heading.contentMd, title)) {
      return sec;
    }
  }
  return null;
}

function evaluateDuplicateH2SectionRedundancy(
  children: readonly NoteBlock[],
  earlierSection: H2SectionSnapshot,
  protectedBlockIds?: ReadonlySet<string>,
  scopeBlockIds?: ReadonlySet<string>,
): { allRedundant: boolean; resolutions: Array<{ child: NoteBlock; resolution: LiveDedupResolution }> } {
  if (children.length === 0) {
    return { allRedundant: true, resolutions: [] };
  }
  const simEarlier: LiveCandidateBlock[] = earlierSection.blocks.map((b) => ({ ...b }));
  const resolutions: Array<{ child: NoteBlock; resolution: LiveDedupResolution }> = [];
  for (const child of children) {
    const inScope = !scopeBlockIds || scopeBlockIds.has(child.id);
    if (!isMutableUnprotectedBlock(child, protectedBlockIds) || !inScope) {
      return { allRedundant: false, resolutions: [] };
    }
    const res = resolveLiveCandidateDedup(
      {
        type: child.type,
        contentMd: child.contentMd,
        codeLang: child.codeLang,
        calloutKind: child.calloutKind,
        audioStartMs: child.audioStartMs,
      },
      simEarlier,
      protectedBlockIds,
    );
    if (res.action === 'keep') {
      return { allRedundant: false, resolutions: [] };
    }
    if (res.action === 'update') {
      const target = simEarlier.find((e) => e.id === res.targetBlockId);
      const targetInScope = !scopeBlockIds || scopeBlockIds.has(res.targetBlockId);
      if (!target || target.id.startsWith('__cleanup_') || !targetInScope) {
        return { allRedundant: false, resolutions: [] };
      }
      target.type = res.type;
      target.contentMd = res.contentMd;
      target.calloutKind = res.calloutKind ?? null;
    }
    resolutions.push({ child, resolution: res });
  }
  return { allRedundant: true, resolutions };
}

interface SectionTrackerState {
  seenH1: LiveCandidateBlock | null;
  seenH2Sections: H2SectionSnapshot[];
  currentH2Section: H2SectionSnapshot | null;
}

function recordCandidateInSectionTracker(
  tracker: SectionTrackerState,
  snap: LiveCandidateBlock,
): void {
  if (snap.type === 'h1') {
    tracker.seenH1 = tracker.seenH1 ?? snap;
    tracker.currentH2Section = null;
  } else if (snap.type === 'h2') {
    tracker.currentH2Section = { heading: snap, blocks: [] };
    tracker.seenH2Sections.push(tracker.currentH2Section);
  } else if (tracker.currentH2Section) {
    tracker.currentH2Section.blocks.push(snap);
  }
}

function recordBlockInSectionTracker(
  tracker: SectionTrackerState,
  snap: LiveCandidateBlock,
  isProtected: boolean,
): void {
  if (isProtected) {
    if (snap.type === 'h1' || snap.type === 'h2') {
      tracker.currentH2Section = null;
    }
    return;
  }
  recordCandidateInSectionTracker(tracker, snap);
}

function tryAuditDuplicateH2Section(
  active: readonly NoteBlock[],
  index: number,
  b: NoteBlock,
  tracker: SectionTrackerState,
  allFacts: Set<string>,
  protectedBlockIds?: ReadonlySet<string>,
): { skippedCount: number; duplicates: number; rawDefects: number } | null {
  const earlierH2 = findMatchingEarlierH2Section(tracker.seenH2Sections, b.contentMd);
  if (!earlierH2) return null;
  const children = collectH2ChildrenUntilNextMajorHeading(active, index);
  const evalRes = evaluateDuplicateH2SectionRedundancy(children, earlierH2, protectedBlockIds);
  if (!evalRes.allRedundant) return null;
  for (const child of children) {
    recordCriticalFacts(extractBlockSignature(child.type, child.contentMd, child.calloutKind), allFacts);
  }
  return {
    skippedCount: children.length,
    duplicates: 1 + children.length,
    rawDefects: hasRawMarkdownDefect(b) ? 1 : 0,
  };
}

const STUDY_TRAILING_RECAP_HEADINGS = new Set([
  'on tap nhanh',
  'tu kiem tra nhanh',
  'tu kiem tra',
  'quick review',
  'self-check',
  'self check',
  'tong ket buoi hoc',
  'study recap',
]);

const MEETING_SETTLED_HEADINGS = new Set([
  'da chot',
  'quyet dinh',
  'decisions',
  'decided',
  'settled decisions',
]);

const MEETING_OUTCOME_BUCKET_HEADINGS = new Set([
  ...MEETING_SETTLED_HEADINGS,
  'viec can lam',
  'hanh dong',
  'action items',
  'to do',
  'todo',
  'can lam ro them',
  'can lam ro',
  'needs clarification',
  'open questions',
  'phuong an da can nhac',
  'options considered',
]);

const MEETING_HEDGE_PHRASES: readonly string[] = [
  'de sau xem lai',
  'de anh xem lai',
  'de chi xem lai',
  'de minh xem lai',
  'de em xem lai',
  'chac la',
  'ai do lam',
  'ai do se',
  'ai do kiem tra',
  'co the se',
  'chua chot',
  'tam thoi chua',
  'maybe later',
  'we will see',
  "we'll see",
  'someone should',
  'not sure yet',
  'to be decided',
  'tbd',
];

function normalizeHeadingLookupKey(raw: string): string {
  const cleaned = cleanHeadingTitle(raw).replace(/^\d+\.\s*/, '').trim();
  return foldVietnameseDiacritics(cleaned).replace(/\s+/g, ' ').trim();
}

function isStudyTrailingRecapHeading(raw: string): boolean {
  const key = normalizeHeadingLookupKey(raw);
  if (STUDY_TRAILING_RECAP_HEADINGS.has(key)) return true;
  return key.startsWith('on tap nhanh') || key.startsWith('quick review');
}

function isMeetingSettledHeading(raw: string): boolean {
  return MEETING_SETTLED_HEADINGS.has(normalizeHeadingLookupKey(raw));
}

function isMeetingOutcomeHeading(raw: string): boolean {
  return MEETING_OUTCOME_BUCKET_HEADINGS.has(normalizeHeadingLookupKey(raw));
}

function lineContainsMeetingHedge(text: string): boolean {
  const folded = ` ${foldVietnameseDiacritics(text).replace(/\s+/g, ' ').trim()} `;
  for (const phrase of MEETING_HEDGE_PHRASES) {
    if (phrase === 'tbd') {
      if (/(?:^|[^a-z0-9])tbd(?:[^a-z0-9]|$)/.test(folded)) return true;
      continue;
    }
    if (folded.includes(phrase)) return true;
  }
  return false;
}

/**
 * Counts blocks inside the settled Decisions (`Đã chốt` / `Decisions`) section that
 * contain unresolved hedge phrasing (violating `MEETING_HEDGE_RULE`).
 */
export function countMeetingHedgeViolations(blocks: readonly NoteBlock[]): number {
  let inSettled = false;
  let violations = 0;
  for (const b of blocks) {
    if (b.status === 'retracted') continue;
    if (b.type === 'h1' || b.type === 'h2') {
      inSettled = b.type === 'h2' && isMeetingSettledHeading(b.contentMd);
      continue;
    }
    if (!inSettled || b.type === 'divider' || b.type === 'audio_bookmark') continue;
    if (lineContainsMeetingHedge(b.contentMd)) {
      violations += 1;
    }
  }
  return violations;
}

function extractGroundingSalientTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const normalized = text.normalize('NFC').toLowerCase();
  const rawTokens = normalized.split(/[^\p{L}\p{N}_]+/u);
  for (const raw of rawTokens) {
    if (!raw) continue;
    const isNumeric = /^\d+$/.test(raw);
    if (!isNumeric && raw.length < 3 && !CJK_RE.test(raw)) continue;
    if (STOP_WORDS.has(raw)) continue;
    const folded = foldVietnameseDiacritics(raw);
    if (STOP_WORDS.has(folded)) continue;
    tokens.add(folded);
  }
  return tokens;
}

/**
 * Computes the fraction (`0..1`) of salient content tokens in `candidateBlocks` that are
 * grounded in `sourceCorpus` (canonical capture blocks + transcript ledger).
 * Prevents a drifting model in `concise`/`meeting` mode from passing with generic fluff.
 */
export function computeSalientGroundingOverlap(
  sourceCorpus: string,
  candidateBlocks: readonly NoteBlock[],
): number {
  const sourceTokens = extractGroundingSalientTokens(sourceCorpus);
  if (sourceTokens.size === 0) return 1;

  const candidateText = candidateBlocks
    .filter(
      (b) =>
        b.status !== 'retracted' &&
        b.type !== 'divider' &&
        b.type !== 'audio_bookmark',
    )
    .map((b) => b.contentMd)
    .join('\n');
  const candidateTokens = extractGroundingSalientTokens(candidateText);
  if (candidateTokens.size === 0) return 0;

  let matched = 0;
  for (const tok of candidateTokens) {
    if (sourceTokens.has(tok)) {
      matched += 1;
    }
  }
  return matched / candidateTokens.size;
}

/**
 * Extracts folded salient prose tokens from active blocks using `tokenizeNfcSalient`
 * (markdown-stripped, stop-word-filtered, CJK bigram-aware, Vietnamese diacritic-folded).
 * Used by `passesMonotonicGate` in `auto`/`study` modes to detect destructive prose wipes
 * on conceptual lectures that contain few or zero numbers/math/code.
 */
export function extractSalientProseTokens(blocks: readonly NoteBlock[]): Set<string> {
  const out = new Set<string>();
  for (const b of blocks) {
    if (b.status === 'retracted') continue;
    const rawTokens = tokenizeNfcSalient(b.contentMd);
    for (const tok of rawTokens) {
      const folded = CJK_RE.test(tok) ? tok : foldVietnameseDiacritics(tok);
      if (folded.length > 0 && !STOP_WORDS.has(folded)) {
        out.add(folded);
      }
    }
  }
  return out;
}

/**
 * Layer 4 Document Redundancy & Structural Integrity Auditor (Style-Aware).
 */
export function auditDocumentRedundancy(
  blocks: readonly NoteBlock[],
  protectedBlockIds?: ReadonlySet<string>,
  options?: DocumentAuditOptions,
): DocumentRedundancyAudit {
  const style = options?.style ?? 'auto';
  const active = blocks.filter((b) => b.status !== 'retracted');
  let duplicatePairCount = 0;
  let rawMarkdownDefectCount = 0;
  let chronologyInversions = 0;
  let metaLeakageCount = 0;
  const allFacts = new Set<string>();
  const seenInSection: LiveCandidateBlock[] = [];
  const tracker: SectionTrackerState = { seenH1: null, seenH2Sections: [], currentH2Section: null };
  let prevNonHeadingStartMs: number | null = null;
  let seenFirstH2 = false;
  let inStudyTrailingRecap = false;

  for (let i = 0; i < active.length; i += 1) {
    const b = active[i]!;
    const sig = extractBlockSignature(b.type, b.contentMd, b.calloutKind);
    recordCriticalFacts(sig, allFacts);

    if (
      b.type !== 'code' &&
      b.type !== 'math' &&
      b.type !== 'divider' &&
      b.type !== 'audio_bookmark' &&
      headingLevel(b.type) === 0
    ) {
      metaLeakageCount += countMetaPlaceholderLeaksInText(b.contentMd);
    }

    if (b.type === 'h2') {
      seenFirstH2 = true;
      if (style === 'meeting' && isMeetingOutcomeHeading(b.contentMd)) {
        // Meeting mode allows cross-timestamp bucketing across outcome sections while
        // preserving chronology within each individual bucket.
        prevNonHeadingStartMs = null;
      }
      if (style === 'study') {
        inStudyTrailingRecap = isStudyTrailingRecapHeading(b.contentMd);
      }
    }

    const skipChronologyForBlock =
      (style === 'concise' && !seenFirstH2) ||
      (style === 'study' && inStudyTrailingRecap);

    if (!skipChronologyForBlock && headingLevel(b.type) === 0 && b.audioStartMs > 0) {
      if (prevNonHeadingStartMs !== null && b.audioStartMs + 30_000 < prevNonHeadingStartMs) {
        chronologyInversions += 1;
      }
      prevNonHeadingStartMs = b.audioStartMs;
    }

    const mutable = isMutableUnprotectedBlock(b, protectedBlockIds);
    const isProtected = protectedBlockIds?.has(b.id) === true;
    if (b.type === 'h1') {
      if (tracker.seenH1 !== null && mutable) duplicatePairCount += 1;
      if (mutable && hasRawMarkdownDefect(b)) rawMarkdownDefectCount += 1;
      const snap = toCandidateSnapshot(b);
      seenInSection.push(snap);
      recordBlockInSectionTracker(tracker, snap, isProtected);
      continue;
    }

    if (b.type === 'h2' && mutable) {
      const dupH2 = tryAuditDuplicateH2Section(active, i, b, tracker, allFacts, protectedBlockIds);
      if (dupH2) {
        duplicatePairCount += dupH2.duplicates;
        rawMarkdownDefectCount += dupH2.rawDefects;
        i += dupH2.skippedCount;
        continue;
      }
    }

    const counts = countBlockRedundancyIssues(b, sig, seenInSection, protectedBlockIds);
    duplicatePairCount += counts.duplicates;
    rawMarkdownDefectCount += counts.rawDefects;
    const snap = toCandidateSnapshot(b);
    seenInSection.push(snap);
    recordBlockInSectionTracker(tracker, snap, isProtected);
  }

  return {
    duplicatePairCount,
    rawMarkdownDefectCount,
    chronologyInversions,
    criticalFactCount: allFacts.size,
    metaLeakageCount,
    meetingHedgeViolations: style === 'meeting' ? countMeetingHedgeViolations(active) : 0,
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
  options?: DeterministicCleanupOptions,
): void {
  if (hasRawMarkdownDefect(b)) {
    const expanded = normalizeOpContentToAtomicBlocks({
      type: b.type,
      contentMd: b.contentMd,
      codeLang: b.codeLang,
      calloutKind: b.calloutKind,
      style: options?.style,
      demoteDegenerateTables: options?.enforceAntiSlop === true,
    });
    if (expanded.length === 0) {
      actions.push({ kind: 'retract', targetBlockId: b.id, reason: 'empty_after_normalize' });
    } else {
      appendNormalizedExpansion(actions, b, expanded, tempCounter, simSeen);
    }
    return;
  }

  let workingType: BlockType = b.type;
  let { workingMd, selfUpdated } = cleanSelfTableRows(b);

  if (
    workingType !== 'code' &&
    workingType !== 'math' &&
    workingType !== 'divider' &&
    workingType !== 'audio_bookmark' &&
    headingLevel(workingType) === 0
  ) {
    const metaStripped = stripMetaPlaceholderPrefixes(workingMd);
    if (metaStripped.strippedCount > 0) {
      workingMd = metaStripped.text;
      selfUpdated = true;
    }
  }

  if (options?.enforceAntiSlop && workingType === 'paragraph') {
    const demoted = demoteDegenerateTableToBullets(workingMd, options.style);
    if (demoted.demoted) {
      workingType = demoted.type;
      workingMd = demoted.contentMd;
      selfUpdated = true;
    }
  }

  const resolution = resolveLiveCandidateDedup(
    {
      type: workingType,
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
      type: workingType,
      contentMd: workingMd,
      codeLang: b.codeLang,
      calloutKind: b.calloutKind,
    });
  }
  simSeen.push({ ...toCandidateSnapshot(b, workingMd), type: workingType });
}

function applySingletonH1Cleanup(
  b: NoteBlock,
  seenH1: LiveCandidateBlock,
  actions: CleanupAction[],
  simSeen: LiveCandidateBlock[],
  tracker: SectionTrackerState,
): void {
  if (isNearDuplicateH1Title(seenH1.contentMd, b.contentMd)) {
    actions.push({ kind: 'retract', targetBlockId: b.id, reason: 'duplicate_singleton_h1' });
    return;
  }
  const demotedTitle = cleanHeadingTitle(b.contentMd) || b.contentMd.trim();
  actions.push({
    kind: 'update',
    targetBlockId: b.id,
    type: 'h2',
    contentMd: demotedTitle,
    codeLang: null,
    calloutKind: null,
  });
  const snap: LiveCandidateBlock = { ...toCandidateSnapshot(b, demotedTitle), type: 'h2' };
  simSeen.push(snap);
  recordCandidateInSectionTracker(tracker, snap);
}

function tryApplyDuplicateH2Cleanup(
  active: readonly NoteBlock[],
  index: number,
  b: NoteBlock,
  actions: CleanupAction[],
  simSeen: LiveCandidateBlock[],
  tracker: SectionTrackerState,
  protectedBlockIds?: ReadonlySet<string>,
  scopeBlockIds?: ReadonlySet<string>,
): number | null {
  const earlierH2 = findMatchingEarlierH2Section(tracker.seenH2Sections, b.contentMd);
  if (!earlierH2) return null;
  const children = collectH2ChildrenUntilNextMajorHeading(active, index);
  const evalRes = evaluateDuplicateH2SectionRedundancy(
    children,
    earlierH2,
    protectedBlockIds,
    scopeBlockIds,
  );
  if (!evalRes.allRedundant) return null;

  actions.push({
    kind: 'retract',
    targetBlockId: b.id,
    reason: children.length === 0 ? 'duplicate_empty_h2' : 'duplicate_h2_section',
  });
  for (const { child, resolution } of evalRes.resolutions) {
    if (resolution.action === 'drop') {
      actions.push({ kind: 'retract', targetBlockId: child.id, reason: resolution.reason });
    } else if (resolution.action === 'update') {
      applyCleanupUpdateResolution(actions, simSeen, child.id, resolution, scopeBlockIds);
      const earlierEntry = earlierH2.blocks.find((e) => e.id === resolution.targetBlockId);
      if (earlierEntry) {
        earlierEntry.type = resolution.type;
        earlierEntry.contentMd = resolution.contentMd;
        earlierEntry.calloutKind = resolution.calloutKind ?? null;
      }
    }
  }
  return children.length;
}

function calloutPriorityScore(kind: CalloutKind | null): number {
  switch (kind) {
    case 'warning':
      return 4;
    case 'exam_tip':
      return 3;
    case 'definition':
      return 2;
    case 'note':
    default:
      return 1;
  }
}

function recordDemoteCalloutToParagraph(
  entry: LiveCandidateBlock,
  actions: CleanupAction[],
): void {
  entry.type = 'paragraph';
  entry.calloutKind = null;
  if (entry.id.startsWith('__cleanup_')) {
    const ins = actions.find((a) => a.kind === 'insert_after' && a.tempId === entry.id);
    if (ins && ins.kind === 'insert_after') {
      ins.type = 'paragraph';
      ins.calloutKind = null;
    }
    return;
  }
  const existingUpdate = actions.find(
    (a) => a.kind === 'update' && a.targetBlockId === entry.id,
  );
  if (existingUpdate && existingUpdate.kind === 'update') {
    existingUpdate.type = 'paragraph';
    existingUpdate.calloutKind = null;
    existingUpdate.contentMd = entry.contentMd;
    return;
  }
  actions.push({
    kind: 'update',
    targetBlockId: entry.id,
    type: 'paragraph',
    contentMd: entry.contentMd,
    codeLang: null,
    calloutKind: null,
  });
}

function canDemoteSimulatedCallout(
  entry: LiveCandidateBlock,
  protectedBlockIds?: ReadonlySet<string>,
  scopeBlockIds?: ReadonlySet<string>,
): boolean {
  if (entry.type !== 'callout') return false;
  if (entry.status === 'user_locked' || entry.status === 'retracted') return false;
  if (protectedBlockIds?.has(entry.id)) return false;
  if (scopeBlockIds && !entry.id.startsWith('__cleanup_') && !scopeBlockIds.has(entry.id)) {
    return false;
  }
  return true;
}

function enforceCalloutRestraintOnPlan(
  simSeen: LiveCandidateBlock[],
  actions: CleanupAction[],
  style: NoteSummaryStyle,
  protectedBlockIds?: ReadonlySet<string>,
  scopeBlockIds?: ReadonlySet<string>,
): void {
  // Rule 1: Zero adjacent same-kind callouts across ALL styles (demote the later mutable one)
  for (let i = 1; i < simSeen.length; i += 1) {
    const prev = simSeen[i - 1]!;
    const curr = simSeen[i]!;
    if (
      prev.type === 'callout' &&
      curr.type === 'callout' &&
      (prev.calloutKind ?? 'note') === (curr.calloutKind ?? 'note')
    ) {
      if (canDemoteSimulatedCallout(curr, protectedBlockIds, scopeBlockIds)) {
        recordDemoteCalloutToParagraph(curr, actions);
      } else if (canDemoteSimulatedCallout(prev, protectedBlockIds, scopeBlockIds)) {
        recordDemoteCalloutToParagraph(prev, actions);
      }
    }
  }

  // Rule 2: Total AI callout cap for concise & meeting (<= 2 AI callouts; user_locked callouts are independent!)
  if (style === 'concise' || style === 'meeting') {
    const mutableCallouts = simSeen
      .map((entry, idx) => ({ entry, idx }))
      .filter(
        ({ entry }) =>
          entry.type === 'callout' &&
          canDemoteSimulatedCallout(entry, protectedBlockIds, scopeBlockIds),
      );
    if (mutableCallouts.length > 2) {
      const firstH2Idx = simSeen.findIndex((b) => b.type === 'h2');
      const keepSet = new Set<number>();
      // In concise mode, keep the top BLUF callout (before first H2) first
      if (style === 'concise') {
        const topBluf = mutableCallouts.find((c) => firstH2Idx < 0 || c.idx < firstH2Idx);
        if (topBluf) keepSet.add(topBluf.idx);
      }
      // Fill remaining AI budget up to 2 prioritizing warning > exam_tip > definition > note
      const remaining = mutableCallouts
        .filter((c) => !keepSet.has(c.idx))
        .sort(
          (a, b) =>
            calloutPriorityScore(b.entry.calloutKind) - calloutPriorityScore(a.entry.calloutKind) ||
            a.idx - b.idx,
        );
      for (const candidate of remaining) {
        if (keepSet.size >= 2) break;
        keepSet.add(candidate.idx);
      }
      for (const c of mutableCallouts) {
        if (!keepSet.has(c.idx)) {
          recordDemoteCalloutToParagraph(c.entry, actions);
        }
      }
    }
    return;
  }

  // Rule 3: For auto/study/custom, enforce <= 1 callout per H2 section (preserving warning/exam_tip/definition over note)
  const sections: Array<Array<{ entry: LiveCandidateBlock; idx: number }>> = [];
  let currentSection: Array<{ entry: LiveCandidateBlock; idx: number }> = [];
  for (let i = 0; i < simSeen.length; i += 1) {
    const entry = simSeen[i]!;
    if (entry.type === 'h2') {
      if (currentSection.length > 0) sections.push(currentSection);
      currentSection = [];
      continue;
    }
    if (entry.type === 'callout') {
      currentSection.push({ entry, idx: i });
    }
  }
  if (currentSection.length > 0) sections.push(currentSection);

  for (const secCallouts of sections) {
    if (secCallouts.length <= 1) continue;
    const locked = secCallouts.filter(
      (c) => !canDemoteSimulatedCallout(c.entry, protectedBlockIds, scopeBlockIds),
    );
    let keeperIdx: number | null = locked.length > 0 ? locked[0]!.idx : null;
    if (keeperIdx === null) {
      const sorted = [...secCallouts].sort(
        (a, b) =>
          calloutPriorityScore(b.entry.calloutKind) - calloutPriorityScore(a.entry.calloutKind) ||
          a.idx - b.idx,
      );
      keeperIdx = sorted[0]!.idx;
    }
    for (const c of secCallouts) {
      if (
        c.idx !== keeperIdx &&
        canDemoteSimulatedCallout(c.entry, protectedBlockIds, scopeBlockIds)
      ) {
        recordDemoteCalloutToParagraph(c.entry, actions);
      }
    }
  }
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
  options?: DeterministicCleanupOptions,
): CleanupAction[] {
  const active = blocks.filter((b) => b.status !== 'retracted');
  const actions: CleanupAction[] = [];
  const simSeen: LiveCandidateBlock[] = [];
  const tracker: SectionTrackerState = { seenH1: null, seenH2Sections: [], currentH2Section: null };
  const tempCounter = { value: 0 };

  for (let i = 0; i < active.length; i += 1) {
    const b = active[i]!;
    const inScope = !scopeBlockIds || scopeBlockIds.has(b.id);
    if (!isMutableUnprotectedBlock(b, protectedBlockIds) || !inScope) {
      const snap = toCandidateSnapshot(b);
      simSeen.push(snap);
      recordBlockInSectionTracker(tracker, snap, protectedBlockIds?.has(b.id) === true);
      continue;
    }

    if (b.type === 'h1' && tracker.seenH1 !== null) {
      applySingletonH1Cleanup(b, tracker.seenH1, actions, simSeen, tracker);
      continue;
    }

    if (b.type === 'h2') {
      const skipped = tryApplyDuplicateH2Cleanup(
        active,
        i,
        b,
        actions,
        simSeen,
        tracker,
        protectedBlockIds,
        scopeBlockIds,
      );
      if (skipped !== null) {
        i += skipped;
        continue;
      }
    }

    const prevSeenLen = simSeen.length;
    processCleanupCandidateBlock(
      b,
      actions,
      simSeen,
      tempCounter,
      protectedBlockIds,
      scopeBlockIds,
      options,
    );
    for (let s = prevSeenLen; s < simSeen.length; s += 1) {
      recordCandidateInSectionTracker(tracker, simSeen[s]!);
    }
  }

  if (options?.enforceAntiSlop) {
    enforceCalloutRestraintOnPlan(
      simSeen,
      actions,
      options.style ?? 'auto',
      protectedBlockIds,
      scopeBlockIds,
    );
  }

  return actions;
}

/**
 * Strict M1 monotonic gate for post-recovery deterministic cleanup (zero critical fact loss
 * across all note styles including `custom` and `concise`, zero chronology inversions).
 */
export function passesStrictRecoveryMonotonicGate(
  before: DocumentRedundancyAudit,
  after: DocumentRedundancyAudit,
): boolean {
  return (
    after.criticalFactCount >= before.criticalFactCount &&
    after.chronologyInversions <= before.chronologyInversions &&
    after.duplicatePairCount <= before.duplicatePairCount &&
    after.rawMarkdownDefectCount <= before.rawMarkdownDefectCount
  );
}

function isRecoveryCleanupScopeFence(block: NoteBlock): boolean {
  return block.type === 'h1' || block.type === 'h2' || block.type === 'audio_bookmark';
}

function isRecoveryCleanupEligible(
  block: NoteBlock,
  protectedBlockIds?: ReadonlySet<string>,
): boolean {
  if (block.status === 'retracted' || block.status === 'user_locked') return false;
  if (block.type === 'divider' || block.type === 'audio_bookmark') return false;
  if (protectedBlockIds?.has(block.id)) return false;
  if (isScreenCaptureBlock(block)) return false;
  return true;
}

/**
 * Expands a bounded post-recovery cleanup scope (`<= 8` backward for mid-batch page reloads,
 * `<= 4` forward for forward-neighbor overlap) from `touchedBlockIds`, STOPPING STRICTLY at
 * `h1`, `h2`, or `audio_bookmark` fences and excluding `user_locked`, `protectedBlockIds`,
 * `divider`, and `screen_capture` blocks.
 */
function expandRecoveryScopeDirection(
  active: readonly NoteBlock[],
  startIdx: number,
  step: -1 | 1,
  maxCount: number,
  protectedBlockIds: ReadonlySet<string> | undefined,
  scope: Set<string>,
): void {
  let visited = 0;
  for (let j = startIdx + step; j >= 0 && j < active.length && visited < maxCount; j += step) {
    const candidate = active[j]!;
    if (isRecoveryCleanupScopeFence(candidate)) break;
    if (isRecoveryCleanupEligible(candidate, protectedBlockIds)) {
      scope.add(candidate.id);
      visited += 1;
    }
  }
}

export function buildRecoveryCleanupScope(
  blocks: readonly NoteBlock[],
  touchedBlockIds: ReadonlySet<string>,
  protectedBlockIds?: ReadonlySet<string>,
  maxBackward = 8,
  maxForward = 4,
): Set<string> {
  const scope = new Set<string>();
  if (touchedBlockIds.size === 0) return scope;

  const active = blocks.filter((b) => b.status !== 'retracted');
  for (let idx = 0; idx < active.length; idx += 1) {
    const anchor = active[idx]!;
    if (!touchedBlockIds.has(anchor.id)) continue;
    if (isRecoveryCleanupEligible(anchor, protectedBlockIds)) {
      scope.add(anchor.id);
    }
    if (isRecoveryCleanupScopeFence(anchor)) continue;
    expandRecoveryScopeDirection(active, idx, -1, maxBackward, protectedBlockIds, scope);
    expandRecoveryScopeDirection(active, idx, 1, maxForward, protectedBlockIds, scope);
  }
  return scope;
}
