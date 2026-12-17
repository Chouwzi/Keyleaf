import { stripEditorOnlyTags } from '../../shared/markdownText';
import { stripHeadingMarkdown } from '../../shared/noteFormatting';
import { isScreenCaptureBlock } from '../../shared/screenCapturePayload';
import type { NoteBlock } from '../types';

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

function extractLeadSentenceTitle(contentMd: string): string | null {
  const line = firstNonEmptyLine(contentMd, true);
  if (!line) return null;

  let cleaned = stripHeadingMarkdown(
    stripEditorOnlyTags(stripLeadingListMarkers(line)).replace(BRACKET_TIMESTAMP_RE, ' '),
  )
    .replace(COLLAPSE_SPACE_RE, ' ')
    .trim();
  if (!cleaned) return null;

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
  if (isAutoTitlePlaceholder(trimmed) || isGenericSectionHeading(trimmed)) {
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
