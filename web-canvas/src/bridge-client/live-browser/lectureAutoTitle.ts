import { stripEditorOnlyTags } from '../../shared/markdownText';
import { stripHeadingMarkdown } from '../../shared/noteFormatting';
import { isScreenCaptureBlock } from '../../shared/screenCapturePayload';
import type { BlockDelta, Lecture, NoteBlock } from '../types';

export type AutoTitleSource = 'h1' | 'h2' | 'lead';

export interface DerivedAutoLectureTitle {
  title: string;
  source: AutoTitleSource;
}

export interface AutoTitleRecord {
  title: string;
  source: AutoTitleSource;
}

export interface DeriveAutoLectureTitleOptions {
  privateBlockIds?: ReadonlySet<string>;
  allowBodyFallback?: boolean;
  onlyFromH1?: boolean;
}

export interface ResolveAutoTitleUpdateParams {
  currentTitle: string;
  candidate: DerivedAutoLectureTitle | null;
  userRenamed: boolean;
  lastAutoTitle: AutoTitleRecord | null;
}

export interface AutoTitleLectureStoreLike {
  getLectures(): readonly Lecture[];
  getBlocks(lectureId: string): readonly NoteBlock[];
  updateLecture(lectureId: string, patch: Partial<Lecture>): Lecture | null;
}

export interface ApplyLectureAutoTitleParams {
  store: AutoTitleLectureStoreLike;
  lectureId: string;
  privateBlockIds: ReadonlySet<string>;
  userRenamedLectureIds: ReadonlySet<string>;
  autoAppliedTitleByLecture: Map<string, AutoTitleRecord>;
  allowBodyFallback?: boolean;
  onlyFromH1?: boolean;
}

const MIN_AUTO_TITLE_LEN = 3;
const MAX_AUTO_TITLE_LEN = 72;

// Strictly linear-time O(n) regular expressions (SonarCloud S5852 safe).
const NUMBERED_PLACEHOLDER_RE = /^(?:session|lecture|buổi học)\s+\d+$/iu;
const NAMED_PLACEHOLDER_RE =
  /^(?:untitled(?:\s+(?:note|session|lecture))?|new\s+(?:session|note|lecture)|ghi chú mới|phiên mới)$/iu;
const BRACKET_TIMESTAMP_RE = /\[\d{1,2}:\d{2}(?::\d{2})?\]/g;
const LEADING_LIST_PREFIX_RE = /^(?:[-*•]\s+|\d{1,3}[.)]\s+)/;
const LEADING_CHECKBOX_RE = /^\[[ xX]\]\s+/;
const LEADING_NUM_PREFIX_RE = /^\d{1,3}[.)]\s+/;
const COLLAPSE_SPACE_RE = /\s+/g;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const PRIVATE_WORD_RE = /\bprivate\b/iu;

const SENSITIVE_TITLE_CUES: readonly string[] = [
  'off the record',
  'off-the-record',
  'nói riêng',
  'đừng ghi',
  'bí mật',
];

const TRIM_EDGE_CHARS: ReadonlySet<string> = new Set([
  ' ',
  '\t',
  '-',
  ':',
  '–',
  '—',
  '•',
  '·',
  '.',
  ',',
  ';',
  '|',
  '/',
  "'",
  '"',
  '“',
  '”',
  '‘',
  '’',
]);

const GENERIC_SECTION_HEADINGS: ReadonlySet<string> = new Set([
  'ôn tập nhanh',
  'quick review',
  'summary',
  'tóm tắt',
  'notes',
  'ghi chú',
  'audio clip',
  'key takeaways',
  'action items',
  'introduction',
  'mở đầu',
  'đã chốt',
  'việc cần làm',
  'cần làm rõ thêm',
  'overview',
  'tổng quan',
  'conclusion',
  'kết luận',
  'recap',
  'tổng kết',
  'agenda',
  'highlights',
  'takeaways',
  'next steps',
  'open questions',
  'câu hỏi mở',
  'decisions',
  'phương án bị loại',
  'còn ý kiến trái chiều',
  'meeting notes',
  'lecture notes',
  'session notes',
  'nội dung chính',
  'điểm chính',
  'giới thiệu',
  'bản ghi âm',
]);

const GENERIC_LEAD_LABELS: ReadonlySet<string> = new Set([
  'note',
  'tip',
  'warning',
  'important',
  'summary',
  'key point',
  'takeaway',
  'recap',
  'lưu ý',
  'chú ý',
  'cảnh báo',
  'quan trọng',
  'tóm tắt',
  'điểm chính',
  'mẹo',
  'ghi chú',
]);

const EXCLUDED_BLOCK_TYPES: ReadonlySet<NoteBlock['type']> = new Set([
  'code',
  'math',
  'divider',
  'audio_bookmark',
]);

const BODY_BLOCK_TYPES: ReadonlySet<NoteBlock['type']> = new Set([
  'paragraph',
  'bullet',
  'callout',
]);

function trimEdgePunctuation(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && TRIM_EDGE_CHARS.has(value[start]!)) {
    start += 1;
  }
  while (end > start && TRIM_EDGE_CHARS.has(value[end - 1]!)) {
    end -= 1;
  }
  return value.slice(start, end);
}

function truncateAtWordBoundary(text: string, maxLen = MAX_AUTO_TITLE_LEN): string {
  if (text.length <= maxLen) return text;
  let slice = text.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace >= Math.floor(maxLen * 0.5)) {
    slice = slice.slice(0, lastSpace);
  }
  return trimEdgePunctuation(slice).trim();
}

function firstNonEmptyLine(raw: string, skipNonProseLines = false): string {
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (
      skipNonProseLines &&
      (trimmed.startsWith('|') || trimmed.startsWith('```') || trimmed.startsWith('!['))
    ) {
      continue;
    }
    return trimmed;
  }
  return '';
}

function isGenericSectionHeading(cleanedTitle: string): boolean {
  const lowered = cleanedTitle.toLocaleLowerCase();
  if (GENERIC_SECTION_HEADINGS.has(lowered)) return true;
  const withoutNum = trimEdgePunctuation(lowered.replace(LEADING_NUM_PREFIX_RE, ''));
  return withoutNum.length > 0 && GENERIC_SECTION_HEADINGS.has(withoutNum);
}

function stripLeadingListMarkers(line: string): string {
  let next = line.trim();
  if (next.startsWith('>')) {
    let idx = 0;
    while (idx < next.length && (next[idx] === '>' || next[idx] === ' ')) {
      idx += 1;
    }
    next = next.slice(idx);
  }
  next = next.replace(LEADING_LIST_PREFIX_RE, '');
  next = next.replace(LEADING_CHECKBOX_RE, '');
  return next.trim();
}

function findLeadClauseEnd(text: string): number {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = i + 1 < text.length ? text[i + 1]! : '';
    const followedByBreak = next === '' || next === ' ' || next === '\t';

    if ((ch === '.' || ch === '!' || ch === '?' || ch === ';') && followedByBreak) {
      return i;
    }
    if (i >= 10 && ch === ':' && followedByBreak) {
      return i;
    }
    if (i >= 10 && (ch === '—' || ch === '–') && text[i - 1] === ' ' && next === ' ') {
      return i - 1;
    }
  }
  return text.length;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isEmailLocalChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    isAsciiDigit(code) ||
    code === 46 || // .
    code === 95 || // _
    code === 37 || // %
    code === 43 || // +
    code === 45 // -
  );
}

function isEmailDomainChar(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code) || code === 45 || code === 46;
}

function isAllAsciiLetters(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!isAsciiLetter(value.charCodeAt(i))) return false;
  }
  return true;
}

function scanEmailDomainEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && isEmailDomainChar(text.charCodeAt(end))) {
    end += 1;
  }
  return end;
}

function isValidEmailDomain(text: string, start: number): boolean {
  const end = scanEmailDomainEnd(text, start);
  const domain = text.slice(start, end);
  const dotIdx = domain.lastIndexOf('.');
  if (dotIdx <= 0 || domain.startsWith('.') || domain.includes('..')) {
    return false;
  }
  const tld = domain.slice(dotIdx + 1);
  return tld.length >= 2 && isAllAsciiLetters(tld);
}

function containsEmailPii(text: string): boolean {
  let at = text.indexOf('@', 1);
  while (at !== -1 && at < text.length - 3) {
    if (isEmailLocalChar(text.charCodeAt(at - 1)) && isValidEmailDomain(text, at + 1)) {
      return true;
    }
    at = text.indexOf('@', at + 1);
  }
  return false;
}

function isYearNumber(group: string, minYear: number, maxYear: number): boolean {
  if (group.length !== 4) return false;
  const n = Number(group);
  return n >= minYear && n <= maxYear;
}

function isMonthDayPair(first: string, second: string): boolean {
  if (first.length === 0 || first.length > 2 || second.length === 0 || second.length > 2) {
    return false;
  }
  const a = Number(first);
  const b = Number(second);
  const validMd = a >= 1 && a <= 12 && b >= 1 && b <= 31;
  const validDm = a >= 1 && a <= 31 && b >= 1 && b <= 12;
  return validMd || validDm;
}

function isCalendarDateGroups(groups: readonly string[], hasPhoneMarker: boolean): boolean {
  if (hasPhoneMarker || groups.length !== 3) return false;
  const [g0, g1, g2] = groups as [string, string, string];
  if (isYearNumber(g0, 1900, 2199) && isMonthDayPair(g1, g2)) return true;
  return isYearNumber(g2, 1900, 2199) && isMonthDayPair(g0, g1);
}

function isYearRangeGroups(
  groups: readonly string[],
  hasPhoneMarker: boolean,
  hasDash: boolean,
): boolean {
  if (hasPhoneMarker || !hasDash || groups.length !== 2) return false;
  const [g0, g1] = groups as [string, string];
  return isYearNumber(g0, 1000, 2199) && isYearNumber(g1, 1000, 2199);
}

function extractDigitGroups(candidate: string): string[] {
  const groups: string[] = [];
  let start = -1;
  for (let i = 0; i <= candidate.length; i += 1) {
    const isDigit = i < candidate.length && isAsciiDigit(candidate.charCodeAt(i));
    if (isDigit && start === -1) {
      start = i;
    } else if (!isDigit && start !== -1) {
      groups.push(candidate.slice(start, i));
      start = -1;
    }
  }
  return groups;
}

function isPhoneRunStart(code: number): boolean {
  return isAsciiDigit(code) || code === 43 || code === 40;
}

function isPhoneSeparator(code: number): boolean {
  return code === 45 || code === 46 || code === 32 || code === 40 || code === 41;
}

function scanPhoneRun(
  text: string,
  start: number,
): { end: number; hasPhoneMarker: boolean; hasDash: boolean } {
  const first = text.charCodeAt(start);
  let end = start + 1;
  let hasPhoneMarker = first === 43 || first === 40;
  let hasDash = false;
  while (end < text.length) {
    const c = text.charCodeAt(end);
    if (!isAsciiDigit(c) && !isPhoneSeparator(c)) break;
    if (c === 40 || c === 41) hasPhoneMarker = true;
    if (c === 45) hasDash = true;
    end += 1;
  }
  return { end, hasPhoneMarker, hasDash };
}

function matchesPlainPhoneGroups(
  groups: readonly string[],
  digits: number,
  hasDash: boolean,
): boolean {
  if (groups.length === 1) {
    return digits >= 10 || (digits === 9 && groups[0]!.startsWith('0'));
  }
  if (groups.length === 2) {
    const [g0, g1] = groups as [string, string];
    return hasDash && g0.length >= 3 && g0.length <= 4 && g1.length >= 4 && g1.length <= 7;
  }
  return digits >= 8 && groups.every((g) => g.length <= 4);
}

function isPhoneCandidate(
  candidate: string,
  hasPhoneMarker: boolean,
  hasDash: boolean,
): boolean {
  const groups = extractDigitGroups(candidate);
  const digits = groups.reduce((sum, g) => sum + g.length, 0);
  if (digits < 7 || digits > 15) return false;
  if (isCalendarDateGroups(groups, hasPhoneMarker)) return false;
  if (isYearRangeGroups(groups, hasPhoneMarker, hasDash)) return false;
  if (hasPhoneMarker) return true;
  return matchesPlainPhoneGroups(groups, digits, hasDash);
}

function containsPhonePii(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    if (!isPhoneRunStart(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    const run = scanPhoneRun(text, i);
    const candidate = text.slice(i, run.end).trim();
    if (isPhoneCandidate(candidate, run.hasPhoneMarker, run.hasDash)) {
      return true;
    }
    i = run.end;
  }
  return false;
}

export function containsSensitiveTitleContent(text: string): boolean {
  if (!text) return false;
  const lowered = text.toLocaleLowerCase();
  for (const cue of SENSITIVE_TITLE_CUES) {
    if (lowered.includes(cue)) return true;
  }
  if (PRIVATE_WORD_RE.test(text)) return true;
  return containsEmailPii(text) || containsPhonePii(text);
}

function extractLeadSentenceTitle(contentMd: string): string | null {
  const line = firstNonEmptyLine(contentMd, true);
  if (!line) return null;

  let cleaned = stripHeadingMarkdown(
    stripEditorOnlyTags(stripLeadingListMarkers(line)).replace(BRACKET_TIMESTAMP_RE, ' '),
  )
    .replace(COLLAPSE_SPACE_RE, ' ')
    .trim();
  if (!cleaned || containsSensitiveTitleContent(cleaned)) return null;

  const colonIdx = cleaned.indexOf(': ');
  if (colonIdx > 0 && colonIdx <= 24) {
    const label = trimEdgePunctuation(cleaned.slice(0, colonIdx)).toLocaleLowerCase();
    if (GENERIC_LEAD_LABELS.has(label)) {
      cleaned = cleaned.slice(colonIdx + 2).trim();
    }
  }
  if (!cleaned) return null;

  const cutAt = findLeadClauseEnd(cleaned);
  const phrase = cleaned.slice(0, cutAt).trim();
  return sanitizeAutoLectureTitle(phrase);
}

function sourceRank(source: AutoTitleSource): number {
  switch (source) {
    case 'h1':
      return 3;
    case 'h2':
      return 2;
    case 'lead':
      return 1;
  }
}

export function isAutoTitlePlaceholder(title: string): boolean {
  const normalized = title.trim();
  if (normalized.length === 0) return true;
  return NUMBERED_PLACEHOLDER_RE.test(normalized) || NAMED_PLACEHOLDER_RE.test(normalized);
}

export function sanitizeAutoLectureTitle(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const line = firstNonEmptyLine(raw, false);
  if (!line) return null;

  const withoutMeta = stripEditorOnlyTags(line).replace(BRACKET_TIMESTAMP_RE, ' ');
  const stripped = stripHeadingMarkdown(withoutMeta).replace(COLLAPSE_SPACE_RE, ' ').trim();
  const trimmed = trimEdgePunctuation(stripped).replace(COLLAPSE_SPACE_RE, ' ').trim();

  if (trimmed.length < MIN_AUTO_TITLE_LEN || !LETTER_OR_DIGIT_RE.test(trimmed)) {
    return null;
  }
  if (
    isAutoTitlePlaceholder(trimmed) ||
    isGenericSectionHeading(trimmed) ||
    containsSensitiveTitleContent(trimmed)
  ) {
    return null;
  }

  const finalTitle = truncateAtWordBoundary(trimmed, MAX_AUTO_TITLE_LEN);
  if (
    finalTitle.length < MIN_AUTO_TITLE_LEN ||
    !LETTER_OR_DIGIT_RE.test(finalTitle) ||
    isAutoTitlePlaceholder(finalTitle) ||
    isGenericSectionHeading(finalTitle)
  ) {
    return null;
  }
  return finalTitle;
}

export function deriveAutoLectureTitleFromBlocks(
  blocks: readonly NoteBlock[],
  options: DeriveAutoLectureTitleOptions = {},
): DerivedAutoLectureTitle | null {
  const privateIds = options.privateBlockIds;
  const eligible: NoteBlock[] = [];
  for (const block of blocks) {
    if (block.status === 'retracted') continue;
    if (privateIds?.has(block.id)) continue;
    if (EXCLUDED_BLOCK_TYPES.has(block.type)) continue;
    if (isScreenCaptureBlock(block)) continue;
    eligible.push(block);
  }

  // Priority 1: first valid h1 heading
  for (const block of eligible) {
    if (block.type !== 'h1') continue;
    const title = sanitizeAutoLectureTitle(block.contentMd);
    if (title) return { title, source: 'h1' };
  }

  if (options.onlyFromH1) {
    return null;
  }

  // Priority 2: first valid non-generic h2 heading
  for (const block of eligible) {
    if (block.type !== 'h2') continue;
    const title = sanitizeAutoLectureTitle(block.contentMd);
    if (title) return { title, source: 'h2' };
  }

  // Priority 3: lead sentence fallback when explicitly enabled (completion / polish / rebuild)
  if (options.allowBodyFallback) {
    for (const block of eligible) {
      if (!BODY_BLOCK_TYPES.has(block.type)) continue;
      const title = extractLeadSentenceTitle(block.contentMd);
      if (title) return { title, source: 'lead' };
    }
  }

  return null;
}

export function resolveAutoTitleUpdate(
  params: ResolveAutoTitleUpdateParams,
): DerivedAutoLectureTitle | null {
  const { candidate, userRenamed, lastAutoTitle } = params;
  if (!candidate || userRenamed) return null;

  const current = params.currentTitle.trim();
  const isPlaceholder = isAutoTitlePlaceholder(current);
  const matchesLastAuto = lastAutoTitle !== null && current === lastAutoTitle.title;
  if (!isPlaceholder && !matchesLastAuto) {
    return null;
  }

  if (matchesLastAuto && lastAutoTitle !== null) {
    if (sourceRank(candidate.source) < sourceRank(lastAutoTitle.source)) {
      return null;
    }
  }

  if (candidate.title === current) {
    return null;
  }
  return candidate;
}

export function applyLectureAutoTitleUpdate(params: ApplyLectureAutoTitleParams): boolean {
  const lecture = params.store.getLectures().find((l) => l.id === params.lectureId);
  if (!lecture) return false;
  const blocks = params.store.getBlocks(params.lectureId);
  const candidate = deriveAutoLectureTitleFromBlocks(blocks, {
    privateBlockIds: params.privateBlockIds,
    allowBodyFallback: params.allowBodyFallback === true,
    onlyFromH1: params.onlyFromH1 === true,
  });
  const next = resolveAutoTitleUpdate({
    currentTitle: lecture.title,
    candidate,
    userRenamed: params.userRenamedLectureIds.has(params.lectureId),
    lastAutoTitle: params.autoAppliedTitleByLecture.get(params.lectureId) ?? null,
  });
  if (!next) return false;
  const updated = params.store.updateLecture(params.lectureId, { title: next.title });
  if (!updated) return false;
  params.autoAppliedTitleByLecture.set(params.lectureId, next);
  return true;
}

export function hasH1BlockDelta(deltas: readonly BlockDelta[]): boolean {
  return deltas.some(
    (d) =>
      (d.type === 'insert' && d.block.type === 'h1') ||
      (d.type === 'update' && d.block.type === 'h1') ||
      (d.type === 'replace' && d.replacement.type === 'h1'),
  );
}

export function hasNewOrChangedH1Block(
  beforeBlocks: readonly NoteBlock[],
  afterBlocks: readonly NoteBlock[],
): boolean {
  const beforeById = new Map(beforeBlocks.map((b) => [b.id, b]));
  return afterBlocks.some((b) => {
    if (b.type !== 'h1' || b.status === 'retracted') return false;
    const prev = beforeById.get(b.id);
    return !prev || prev.type !== 'h1' || prev.contentMd !== b.contentMd;
  });
}
