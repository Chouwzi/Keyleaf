import { formatExportTimestampMs, stripInlineFormatting } from './noteFormatting';
import { normalizeNoteLanguage, type NoteLanguage } from './noteLanguage';
import type {
  ArtifactSourceRef,
  FlashcardRating,
  FlashcardSrsState,
  QuizDifficulty,
  QuizQuestion,
  QuizQuestionKind,
  StudioFlashcard,
  StudioFlashcardDeck,
  StudioQuizSet,
  StudioScopeRef,
} from './studioArtifactTypes';

/**
 * Pure Practice & Recall Studio engine:
 * - SM-2 spaced-repetition scheduler & interval previews
 * - Deterministic offline Quiz & Flashcard generators strictly grounded in public note blocks
 * - Missed-quiz-to-flashcard synchronization with normalized deduplication
 * - Linear-time strict AI JSON parsers with source citation resolution
 * - Anki TSV & Quiz Markdown exporters
 *
 * Zero DOM, zero React, zero network, strictly inside `src/shared/`.
 */

export const DEFAULT_QUIZ_COUNT = 8;
export const MIN_QUIZ_COUNT = 1;
export const MAX_QUIZ_COUNT = 20;
export const DEFAULT_FLASHCARD_COUNT = 12;
export const MAX_FLASHCARD_COUNT = 60;
export const MAX_AI_JSON_CHARS = 300_000;
export const MAX_MCQ_OPTIONS = 6;
export const MAX_SCAN_ITEMS = 128;
export const MAX_MANUAL_CARD_CHARS = 4_000;

export const SM2_MIN_EASE = 1.3;
export const SM2_MAX_EASE = 2.8;
export const SM2_DEFAULT_EASE = 2.5;
export const SM2_AGAIN_MINUTES = 10;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_PROMPT_CHARS = 360;
export const MAX_ANSWER_CHARS = 600;
const MAX_EXPLANATION_CHARS = 600;
const MAX_TOPIC_CHARS = 120;
const MAX_TITLE_CHARS = 160;
const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'] as const;

const VALID_QUESTION_KINDS: ReadonlySet<string> = new Set<QuizQuestionKind>([
  'mcq',
  'true_false',
  'short_answer',
]);

export interface PracticeBlockInput {
  id: string;
  type: string;
  contentMd: string;
  calloutKind?: string | null;
  audioStartMs?: number | null;
  status?: string | null;
}

export interface PracticeLectureInput {
  refId?: string;
  lectureId: string;
  lectureTitle: string;
  durationMs?: number;
  publicBlocks: readonly PracticeBlockInput[];
}

export interface NextReviewInterval {
  unit: 'minutes' | 'days';
  count: number;
}

export interface DeckStats {
  total: number;
  due: number;
  mastered: number;
}

export interface QuizGenerationOptions {
  scopeTitle?: string;
  difficulty?: QuizDifficulty;
  questionCount?: number;
  language?: NoteLanguage;
  nowMs?: number;
  sourceSignature?: string;
}

export interface FlashcardGenerationOptions {
  scopeTitle?: string;
  cardCount?: number;
  language?: NoteLanguage;
  nowMs?: number;
  sourceSignature?: string;
  existingDeck?: StudioFlashcardDeck | null;
}

export interface MissedToFlashcardsResult {
  deck: StudioFlashcardDeck;
  addedCount: number;
}

type FactKind = 'definition' | 'exam_tip' | 'warning' | 'formula' | 'term_bullet' | 'section_summary';

interface ExtractedNoteFact {
  term: string;
  detail: string;
  kind: FactKind;
  topicHeading?: string;
  sourceRef: ArtifactSourceRef;
}

// ---------------------------------------------------------------------------
// Utility Helpers (Linear O(n), Cognitive Complexity <= 15, Zero Nested Ternaries)
// ---------------------------------------------------------------------------

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function hashFnv1a(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function hashId(prefix: string, seed: string): string {
  return `${prefix}_${hashFnv1a(seed).toString(36)}`;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0c ||
    code === 0x0b ||
    code === 0xa0
  );
}

function isDroppedControlCode(code: number): boolean {
  return code < 32 || code === 127 || (code >= 0x80 && code < 0xa0) || code === 0xfeff;
}

function sanitizeInlineText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  let pendingSpace = false;
  for (const ch of raw.normalize('NFC')) {
    const code = ch.codePointAt(0) ?? 0;
    if (isWhitespaceCode(code)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (isDroppedControlCode(code)) continue;
    const piece = pendingSpace ? ` ${ch}` : ch;
    if (out.length + piece.length > maxChars) break;
    out += piece;
    pendingSpace = false;
  }
  return out;
}

function sanitizeMultilineText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const lines = raw.normalize('NFC').split('\n');
  const cleanedLines: string[] = [];
  let total = 0;
  for (const line of lines) {
    const clean = sanitizeInlineText(line, maxChars - total);
    if (!clean) continue;
    cleanedLines.push(clean);
    total += clean.length + 1;
    if (total >= maxChars) break;
  }
  return cleanedLines.join('\n').slice(0, maxChars).trim();
}

export function normalizePracticeKey(raw: string): string {
  const plain = stripInlineFormatting(raw).normalize('NFC').toLowerCase();
  let out = '';
  let prevSpace = true;
  for (const ch of plain) {
    const isWord = /[\p{L}\p{N}]/u.test(ch);
    if (isWord) {
      out += ch;
      prevSpace = false;
    } else if (!prevSpace) {
      out += ' ';
      prevSpace = true;
    }
  }
  return out.trim();
}

function hasVietnameseCharacters(text: string): boolean {
  return /[ăâđêôơưáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/iu.test(
    text,
  );
}

function countVietnameseHits(lectures: readonly PracticeLectureInput[]): number {
  let viHits = 0;
  for (const entry of lectures) {
    if (hasVietnameseCharacters(entry.lectureTitle)) viHits += 1;
    for (const block of entry.publicBlocks) {
      if (hasVietnameseCharacters(block.contentMd)) viHits += 1;
      if (viHits >= 2) return viHits;
    }
  }
  return viHits;
}

function resolveUiLanguage(
  lectures: readonly PracticeLectureInput[],
  requested?: NoteLanguage,
): 'en' | 'vi' {
  const norm = normalizeNoteLanguage(requested);
  if (norm === 'vi') return 'vi';
  if (norm !== 'auto') return 'en';
  return countVietnameseHits(lectures) >= 2 ? 'vi' : 'en';
}

function stripLeadingHeadingHashes(text: string): string {
  let hashes = 0;
  while (hashes < text.length && hashes < 6 && text[hashes] === '#') hashes += 1;
  return hashes > 0 ? text.slice(hashes).trimStart() : text;
}

function stripLeadingOrderedMarker(text: string): string {
  let digits = 0;
  while (digits < text.length && digits < 3) {
    const ch = text[digits]!;
    if (ch < '0' || ch > '9') break;
    digits += 1;
  }
  const delim = text[digits];
  if (digits > 0 && (delim === '.' || delim === ')') && text[digits + 1] === ' ') {
    return text.slice(digits + 2).trimStart();
  }
  return text;
}

function stripLeadingBulletMarker(text: string): string {
  if (text.startsWith('- ') || text.startsWith('* ') || text.startsWith('+ ')) {
    return text.slice(2).trimStart();
  }
  return stripLeadingOrderedMarker(text);
}

function stripLeadingListMarkers(raw: string): string {
  let text = stripLeadingHeadingHashes(raw.trim());
  text = stripLeadingBulletMarker(text);
  if (text.startsWith('[ ] ') || text.startsWith('[x] ') || text.startsWith('[X] ')) {
    text = text.slice(4).trimStart();
  }
  return text.trim();
}

function joinMultilineClauses(raw: string, maxChars: number): string {
  const rawLines = raw.normalize('NFC').split('\n');
  const clauses: string[] = [];
  for (const line of rawLines) {
    const cleaned = sanitizeInlineText(stripLeadingListMarkers(line), maxChars);
    if (cleaned) clauses.push(cleaned);
  }
  if (clauses.length <= 1) return clauses[0] ?? '';
  let combined = clauses[0]!;
  for (let i = 1; i < clauses.length; i += 1) {
    const next = clauses[i]!;
    const endsPunct =
      combined.endsWith('.') ||
      combined.endsWith(';') ||
      combined.endsWith('!') ||
      combined.endsWith('?');
    combined = endsPunct ? `${combined} ${next}` : `${combined}; ${next}`;
  }
  return sanitizeInlineText(combined, maxChars);
}

function buildBlockSourceRef(
  entry: PracticeLectureInput,
  block: PracticeBlockInput,
): ArtifactSourceRef {
  const audioMs =
    typeof block.audioStartMs === 'number' &&
    Number.isFinite(block.audioStartMs) &&
    block.audioStartMs > 0
      ? Math.round(block.audioStartMs)
      : null;
  return {
    lectureId: entry.lectureId,
    lectureTitle: entry.lectureTitle,
    blockId: block.id,
    audioStartMs: audioMs,
  };
}

// ---------------------------------------------------------------------------
// 1. SM-2 Spaced Repetition Scheduler
// ---------------------------------------------------------------------------

export function createInitialFlashcardSrs(nowMs: number): FlashcardSrsState {
  return {
    repetitions: 0,
    intervalDays: 0,
    easeFactor: SM2_DEFAULT_EASE,
    dueAt: nowMs,
    lapses: 0,
    lastReviewedAt: null,
  };
}

function computeGoodIntervalDays(srs: FlashcardSrsState): number {
  if (srs.repetitions === 0) return 1;
  if (srs.repetitions === 1) return 6;
  return Math.max(1, Math.round(srs.intervalDays * srs.easeFactor));
}

function computeNextSrsState(
  srs: FlashcardSrsState,
  rating: FlashcardRating,
  nowMs: number,
): { next: FlashcardSrsState; preview: NextReviewInterval } {
  if (rating === 'again') {
    const nextEase = Math.max(SM2_MIN_EASE, round2(srs.easeFactor - 0.2));
    return {
      next: {
        repetitions: 0,
        intervalDays: 0,
        easeFactor: nextEase,
        dueAt: nowMs + SM2_AGAIN_MINUTES * MINUTE_MS,
        lapses: srs.lapses + 1,
        lastReviewedAt: nowMs,
      },
      preview: { unit: 'minutes', count: SM2_AGAIN_MINUTES },
    };
  }

  if (rating === 'good') {
    const nextDays = computeGoodIntervalDays(srs);
    return {
      next: {
        repetitions: srs.repetitions + 1,
        intervalDays: nextDays,
        easeFactor: srs.easeFactor,
        dueAt: nowMs + nextDays * DAY_MS,
        lapses: srs.lapses,
        lastReviewedAt: nowMs,
      },
      preview: { unit: 'days', count: nextDays },
    };
  }

  const nextEase = Math.min(SM2_MAX_EASE, round2(srs.easeFactor + 0.15));
  const nextDays =
    srs.repetitions === 0
      ? 4
      : Math.max(2, Math.round(srs.intervalDays * nextEase * 1.3));
  return {
    next: {
      repetitions: srs.repetitions + 1,
      intervalDays: nextDays,
      easeFactor: nextEase,
      dueAt: nowMs + nextDays * DAY_MS,
      lapses: srs.lapses,
      lastReviewedAt: nowMs,
    },
    preview: { unit: 'days', count: nextDays },
  };
}

export function previewNextReviewInterval(
  srs: FlashcardSrsState,
  rating: FlashcardRating,
): NextReviewInterval {
  return computeNextSrsState(srs, rating, 0).preview;
}

export function scheduleFlashcardReview(
  card: StudioFlashcard,
  rating: FlashcardRating,
  nowMs: number,
): StudioFlashcard {
  const { next } = computeNextSrsState(card.srs, rating, nowMs);
  return {
    ...card,
    srs: next,
    updatedAt: nowMs,
  };
}

export function countDeckStats(
  deck: StudioFlashcardDeck | null,
  nowMs: number = Date.now(),
): DeckStats {
  if (!deck) {
    return { total: 0, due: 0, mastered: 0 };
  }
  let due = 0;
  let mastered = 0;
  for (const card of deck.cards) {
    if (card.srs.dueAt <= nowMs) due += 1;
    if (card.srs.repetitions >= 2 && card.srs.intervalDays >= 6) mastered += 1;
  }
  return {
    total: deck.cards.length,
    due,
    mastered,
  };
}

// ---------------------------------------------------------------------------
// 2. Fact Extraction from Public Note Blocks
// ---------------------------------------------------------------------------

function splitBoldTermPrefix(cleaned: string): { term: string; detail: string } | null {
  if (!cleaned.startsWith('**')) return null;
  const closeBold = cleaned.indexOf('**', 2);
  if (closeBold <= 2 || closeBold > 90) return null;
  const termPart = sanitizeInlineText(cleaned.slice(2, closeBold), 96);
  let rest = cleaned.slice(closeBold + 2).trim();
  if (rest.startsWith(':') || rest.startsWith('-')) {
    rest = rest.slice(1).trim();
  }
  const detailPart = joinMultilineClauses(rest, MAX_ANSWER_CHARS);
  if (termPart.length < 2 || detailPart.length < 6) return null;
  return { term: termPart, detail: detailPart };
}

function splitColonTermPrefix(cleaned: string): { term: string; detail: string } | null {
  const firstLine = cleaned.split('\n')[0] ?? '';
  const colonIdx = firstLine.indexOf(':');
  if (colonIdx < 2 || colonIdx > 84) return null;
  const afterColon = cleaned.slice(colonIdx + 1).trim();
  if (afterColon.startsWith('//')) return null;
  const rawTerm = firstLine.slice(0, colonIdx).replaceAll('**', '').replaceAll('__', '').trim();
  const termPart = sanitizeInlineText(rawTerm, 96);
  const detailPart = joinMultilineClauses(afterColon, MAX_ANSWER_CHARS);
  if (termPart.length < 2 || detailPart.length < 8) return null;
  return { term: termPart, detail: detailPart };
}

function splitTermAndDetail(rawContent: string): { term: string; detail: string } | null {
  const cleaned = stripLeadingListMarkers(rawContent);
  if (!cleaned) return null;
  return splitBoldTermPrefix(cleaned) ?? splitColonTermPrefix(cleaned);
}

function resolveCalloutKind(calloutKind: string | null | undefined): FactKind {
  if (calloutKind === 'exam_tip') return 'exam_tip';
  if (calloutKind === 'warning') return 'warning';
  return 'definition';
}

function extractCalloutFact(
  entry: PracticeLectureInput,
  block: PracticeBlockInput,
  currentHeading: string | undefined,
): ExtractedNoteFact | null {
  const pair = splitTermAndDetail(block.contentMd);
  const kind = resolveCalloutKind(block.calloutKind);
  const sourceRef = buildBlockSourceRef(entry, block);
  if (pair) {
    return {
      term: pair.term,
      detail: pair.detail,
      kind,
      topicHeading: currentHeading ?? pair.term,
      sourceRef,
    };
  }
  const detail = joinMultilineClauses(block.contentMd, MAX_ANSWER_CHARS);
  if (detail.length < 10) return null;
  const fallbackTerm = currentHeading ?? sanitizeInlineText(entry.lectureTitle, 96);
  if (!fallbackTerm) return null;
  return {
    term: fallbackTerm,
    detail,
    kind,
    topicHeading: currentHeading,
    sourceRef,
  };
}

function extractFormulaFact(
  entry: PracticeLectureInput,
  block: PracticeBlockInput,
  currentHeading: string | undefined,
): ExtractedNoteFact | null {
  const raw = sanitizeInlineText(block.contentMd, MAX_ANSWER_CHARS);
  if (!raw) return null;
  const wrapped = raw.startsWith('$') ? raw : `$${raw}$`;
  const term = currentHeading ?? sanitizeInlineText(entry.lectureTitle, 96);
  if (!term) return null;
  return {
    term,
    detail: wrapped,
    kind: 'formula',
    topicHeading: currentHeading,
    sourceRef: buildBlockSourceRef(entry, block),
  };
}

function extractBodyBlockFact(
  entry: PracticeLectureInput,
  block: PracticeBlockInput,
  currentHeading: string | undefined,
): ExtractedNoteFact | null {
  const pair = splitTermAndDetail(block.contentMd);
  const sourceRef = buildBlockSourceRef(entry, block);
  if (pair) {
    return {
      term: pair.term,
      detail: pair.detail,
      kind: 'term_bullet',
      topicHeading: currentHeading ?? pair.term,
      sourceRef,
    };
  }
  const body = joinMultilineClauses(block.contentMd, MAX_ANSWER_CHARS);
  if (body.length < 16) return null;
  const term = currentHeading ?? sanitizeInlineText(entry.lectureTitle, 96);
  if (!term) return null;
  return {
    term,
    detail: body,
    kind: 'section_summary',
    topicHeading: currentHeading,
    sourceRef,
  };
}

function isHeadingBlock(blockType: string): boolean {
  return blockType === 'h1' || blockType === 'h2' || blockType === 'h3';
}

function isBodyBlock(blockType: string): boolean {
  return blockType === 'bullet' || blockType === 'numbered' || blockType === 'paragraph';
}

function extractFactFromBlock(
  entry: PracticeLectureInput,
  block: PracticeBlockInput,
  currentHeading: string | undefined,
): ExtractedNoteFact | null {
  if (block.type === 'callout') return extractCalloutFact(entry, block, currentHeading);
  if (block.type === 'math') return extractFormulaFact(entry, block, currentHeading);
  if (isBodyBlock(block.type)) return extractBodyBlockFact(entry, block, currentHeading);
  return null;
}

function isSkippablePracticeBlock(block: PracticeBlockInput): boolean {
  return (
    block.status === 'retracted' ||
    block.type === 'divider' ||
    !block.contentMd ||
    block.contentMd.trim().length === 0
  );
}

function extractLectureFacts(entry: PracticeLectureInput): ExtractedNoteFact[] {
  const out: ExtractedNoteFact[] = [];
  let currentHeading: string | undefined;

  for (const block of entry.publicBlocks) {
    if (isSkippablePracticeBlock(block)) continue;
    if (isHeadingBlock(block.type)) {
      const heading = sanitizeInlineText(stripLeadingListMarkers(block.contentMd), MAX_TOPIC_CHARS);
      if (heading) currentHeading = heading;
      continue;
    }
    const fact = extractFactFromBlock(entry, block, currentHeading);
    if (fact) out.push(fact);
  }
  return out;
}

function extractNoteFacts(lectures: readonly PracticeLectureInput[]): ExtractedNoteFact[] {
  const facts: ExtractedNoteFact[] = [];
  const seen = new Set<string>();
  for (const entry of lectures) {
    for (const fact of extractLectureFacts(entry)) {
      const key = `${normalizePracticeKey(fact.term)}::${normalizePracticeKey(fact.detail)}`;
      if (!key || key === '::' || seen.has(key)) continue;
      seen.add(key);
      facts.push(fact);
    }
  }
  return facts;
}

const DIFFICULTY_WEIGHTS: Record<QuizDifficulty, Record<FactKind, number>> = {
  core: {
    definition: 6,
    term_bullet: 5,
    section_summary: 4,
    formula: 3,
    exam_tip: 2,
    warning: 2,
  },
  standard: {
    definition: 6,
    exam_tip: 5,
    term_bullet: 5,
    formula: 4,
    warning: 4,
    section_summary: 3,
  },
  challenge: {
    exam_tip: 6,
    warning: 6,
    formula: 5,
    definition: 4,
    term_bullet: 4,
    section_summary: 2,
  },
};

function scoreFactForDifficulty(fact: ExtractedNoteFact, difficulty: QuizDifficulty): number {
  return DIFFICULTY_WEIGHTS[difficulty][fact.kind];
}

// ---------------------------------------------------------------------------
// 3. Deterministic Offline Quiz Generator (0 Network Calls)
// ---------------------------------------------------------------------------

function shuffleDeterministically<T>(items: readonly T[], seed: string): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = hashFnv1a(`${seed}:${i}`) % (i + 1);
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

function buildFallbackDistractors(fact: ExtractedNoteFact, lang: 'en' | 'vi'): string[] {
  const topic = fact.topicHeading ?? fact.term;
  if (lang === 'vi') {
    return [
      `Không áp dụng cho bất kỳ trường hợp nào của ${fact.term}.`,
      `Luôn thay thế hoàn toàn ${topic} mà không cần điều kiện.`,
      `Chỉ là một giả định chưa được đề cập trong ghi chú về ${topic}.`,
    ];
  }
  return [
    `Never applies to any case involving ${fact.term}.`,
    `Replaces ${topic} unconditionally without prerequisites.`,
    `Represents an unverified assumption outside the notes on ${topic}.`,
  ];
}

function appendUniqueDistractors(
  distractors: string[],
  candidates: readonly string[],
  usedNorms: Set<string>,
): void {
  for (const text of candidates) {
    if (distractors.length >= 3) break;
    const norm = normalizePracticeKey(text);
    if (!norm || usedNorms.has(norm)) continue;
    usedNorms.add(norm);
    distractors.push(text);
  }
}

function buildMcqOptions(
  target: ExtractedNoteFact,
  allFacts: readonly ExtractedNoteFact[],
  seed: string,
  lang: 'en' | 'vi',
): { options: string[]; correctIndex: number } {
  const usedNorms = new Set<string>([normalizePracticeKey(target.detail)]);
  const distractors: string[] = [];

  appendUniqueDistractors(
    distractors,
    allFacts.map((s) => s.detail),
    usedNorms,
  );
  appendUniqueDistractors(distractors, buildFallbackDistractors(target, lang), usedNorms);

  const tagged = [
    { text: target.detail, isCorrect: true },
    ...distractors.slice(0, 3).map((text) => ({ text, isCorrect: false })),
  ];
  const shuffled = shuffleDeterministically(tagged, seed);
  const correctIndex = shuffled.findIndex((item) => item.isCorrect);
  return {
    options: shuffled.map((item) => item.text),
    correctIndex: correctIndex >= 0 ? correctIndex : 0,
  };
}

function buildOfflineMcqQuestion(
  fact: ExtractedNoteFact,
  allFacts: readonly ExtractedNoteFact[],
  index: number,
  seedPrefix: string,
  lang: 'en' | 'vi',
): QuizQuestion {
  const { options, correctIndex } = buildMcqOptions(
    fact,
    allFacts,
    `${seedPrefix}:mcq:${index}:${fact.term}`,
    lang,
  );
  const promptMd =
    lang === 'vi'
      ? `Phát biểu nào mô tả đúng nhất về **${fact.term}** theo ghi chú?`
      : `Which statement accurately describes **${fact.term}** based on the notes?`;
  const explanationMd =
    lang === 'vi'
      ? `Ghi chú nêu rõ về **${fact.term}**: ${fact.detail}`
      : `The notes state for **${fact.term}**: ${fact.detail}`;

  return {
    id: hashId('qq', `${seedPrefix}:${index}:${fact.term}:mcq`),
    kind: 'mcq',
    promptMd: sanitizeInlineText(promptMd, MAX_PROMPT_CHARS),
    options,
    correctIndex,
    modelAnswerMd: fact.detail,
    explanationMd: sanitizeInlineText(explanationMd, MAX_EXPLANATION_CHARS),
    topicHeading: fact.topicHeading,
    sourceRef: fact.sourceRef,
  };
}

function buildOfflineTrueFalseQuestion(
  fact: ExtractedNoteFact,
  allFacts: readonly ExtractedNoteFact[],
  index: number,
  seedPrefix: string,
  lang: 'en' | 'vi',
): QuizQuestion {
  const targetNorm = normalizePracticeKey(fact.detail);
  const altFact = allFacts.find(
    (other) =>
      normalizePracticeKey(other.term) !== normalizePracticeKey(fact.term) &&
      normalizePracticeKey(other.detail) !== targetNorm,
  );
  const makeFalse = Boolean(altFact) && hashFnv1a(`${seedPrefix}:tf:${index}`) % 2 === 1;
  const trueLabel = lang === 'vi' ? 'Đúng' : 'True';
  const falseLabel = lang === 'vi' ? 'Sai' : 'False';

  if (makeFalse && altFact) {
    const promptMd =
      lang === 'vi'
        ? `Đúng hay Sai: **${fact.term}** được định nghĩa là: ${altFact.detail}`
        : `True or False: **${fact.term}** is described as: ${altFact.detail}`;
    const explanationMd =
      lang === 'vi'
        ? `Sai. Nội dung trên thuộc về **${altFact.term}**. Với **${fact.term}**, ghi chú nêu: ${fact.detail}`
        : `False. That describes **${altFact.term}**. For **${fact.term}**, the notes state: ${fact.detail}`;
    return {
      id: hashId('qq', `${seedPrefix}:${index}:${fact.term}:tf_false`),
      kind: 'true_false',
      promptMd: sanitizeInlineText(promptMd, MAX_PROMPT_CHARS),
      options: [trueLabel, falseLabel],
      correctIndex: 1,
      modelAnswerMd: falseLabel,
      explanationMd: sanitizeInlineText(explanationMd, MAX_EXPLANATION_CHARS),
      topicHeading: fact.topicHeading,
      sourceRef: fact.sourceRef,
    };
  }

  const promptMd =
    lang === 'vi'
      ? `Đúng hay Sai: Theo ghi chú, **${fact.term}** có nội dung: ${fact.detail}`
      : `True or False: According to the notes, **${fact.term}**: ${fact.detail}`;
  const explanationMd =
    lang === 'vi'
      ? `Đúng. Phát biểu này khớp trực tiếp với ghi chú về **${fact.term}**.`
      : `True. This matches the public notes for **${fact.term}**.`;

  return {
    id: hashId('qq', `${seedPrefix}:${index}:${fact.term}:tf_true`),
    kind: 'true_false',
    promptMd: sanitizeInlineText(promptMd, MAX_PROMPT_CHARS),
    options: [trueLabel, falseLabel],
    correctIndex: 0,
    modelAnswerMd: trueLabel,
    explanationMd: sanitizeInlineText(explanationMd, MAX_EXPLANATION_CHARS),
    topicHeading: fact.topicHeading,
    sourceRef: fact.sourceRef,
  };
}

function buildOfflineShortAnswerQuestion(
  fact: ExtractedNoteFact,
  index: number,
  seedPrefix: string,
  lang: 'en' | 'vi',
): QuizQuestion {
  const promptMd =
    lang === 'vi'
      ? `Hãy trình bày ngắn gọn nội dung chính của **${fact.term}** theo ghi chú.`
      : `Briefly explain the key point of **${fact.term}** from the notes.`;
  const explanationMd =
    lang === 'vi'
      ? `Ý cốt lõi cần nêu cho **${fact.term}**: ${fact.detail}`
      : `Key details to include for **${fact.term}**: ${fact.detail}`;

  return {
    id: hashId('qq', `${seedPrefix}:${index}:${fact.term}:short`),
    kind: 'short_answer',
    promptMd: sanitizeInlineText(promptMd, MAX_PROMPT_CHARS),
    modelAnswerMd: fact.detail,
    explanationMd: sanitizeInlineText(explanationMd, MAX_EXPLANATION_CHARS),
    topicHeading: fact.topicHeading,
    sourceRef: fact.sourceRef,
  };
}

const OFFLINE_KIND_CYCLES: Record<QuizDifficulty, readonly QuizQuestionKind[]> = {
  core: ['mcq', 'true_false', 'mcq', 'short_answer'],
  standard: ['mcq', 'true_false', 'short_answer', 'mcq'],
  challenge: ['mcq', 'short_answer', 'short_answer', 'true_false'],
};

function chooseOfflineQuestionKind(
  index: number,
  difficulty: QuizDifficulty,
): QuizQuestionKind {
  const cycle = OFFLINE_KIND_CYCLES[difficulty];
  return cycle[index % cycle.length]!;
}

export function buildDeterministicQuizSet(
  lectures: readonly PracticeLectureInput[],
  scope: StudioScopeRef,
  options?: Readonly<QuizGenerationOptions>,
): StudioQuizSet | null {
  const facts = extractNoteFacts(lectures);
  if (facts.length === 0) return null;

  const difficulty: QuizDifficulty = options?.difficulty ?? 'standard';
  const requestedCount = clampInt(
    options?.questionCount ?? DEFAULT_QUIZ_COUNT,
    MIN_QUIZ_COUNT,
    MAX_QUIZ_COUNT,
  );
  const nowMs = options?.nowMs ?? Date.now();
  const language = normalizeNoteLanguage(options?.language);
  const uiLang = resolveUiLanguage(lectures, language);

  const ranked = [...facts].sort(
    (a, b) => scoreFactForDifficulty(b, difficulty) - scoreFactForDifficulty(a, difficulty),
  );
  const selected = ranked.slice(0, Math.min(requestedCount, ranked.length));
  const seedPrefix = `${scope.scopeKind}:${scope.scopeId}:${difficulty}`;

  const questions: QuizQuestion[] = selected.map((fact, idx) => {
    const kind = chooseOfflineQuestionKind(idx, difficulty);
    if (kind === 'mcq') {
      return buildOfflineMcqQuestion(fact, facts, idx, seedPrefix, uiLang);
    }
    if (kind === 'true_false') {
      return buildOfflineTrueFalseQuestion(fact, facts, idx, seedPrefix, uiLang);
    }
    return buildOfflineShortAnswerQuestion(fact, idx, seedPrefix, uiLang);
  });

  const fallbackTitle = lectures[0]?.lectureTitle ?? 'Practice Quiz';
  const title =
    sanitizeInlineText(options?.scopeTitle || fallbackTitle, MAX_TITLE_CHARS) || 'Practice Quiz';

  return {
    id: hashId('quiz', `${scope.scopeKind}:${scope.scopeId}:${nowMs}:${difficulty}`),
    schemaVersion: 1,
    scopeKind: scope.scopeKind,
    scopeId: scope.scopeId,
    title,
    difficulty,
    language,
    questions,
    createdAt: nowMs,
    updatedAt: nowMs,
    sourceSignature: options?.sourceSignature ?? 'sig_empty',
  };
}

// ---------------------------------------------------------------------------
// 4. Deterministic Flashcard Generator & Deck Merger
// ---------------------------------------------------------------------------

function pickNewerSrs(
  candidate: FlashcardSrsState,
  latest: FlashcardSrsState,
): FlashcardSrsState {
  const candRev = candidate.lastReviewedAt ?? -1;
  const latestRev = latest.lastReviewedAt ?? -1;
  if (latestRev > candRev) return latest;
  if (candRev > latestRev) return candidate;
  const latestActivity = latest.repetitions + latest.lapses;
  const candActivity = candidate.repetitions + candidate.lapses;
  return latestActivity > candActivity ? latest : candidate;
}

function deduplicateManualCards(manualCards: readonly StudioFlashcard[]): StudioFlashcard[] {
  const unique: StudioFlashcard[] = [];
  const indexByKey = new Map<string, number>();
  for (const card of manualCards) {
    const key = normalizePracticeKey(card.frontMd);
    if (!key) continue;
    const existingIdx = indexByKey.get(key);
    if (existingIdx === undefined) {
      indexByKey.set(key, unique.length);
      unique.push(card);
    } else if (card.updatedAt >= unique[existingIdx]!.updatedAt) {
      unique[existingIdx] = card;
    }
  }
  return unique;
}

function selectPreservedManualCards(
  manualCards: readonly StudioFlashcard[],
  aiCardCount: number,
): StudioFlashcard[] {
  const unique = deduplicateManualCards(manualCards);
  const reservedForAi =
    aiCardCount > 0 && unique.length >= MAX_FLASHCARD_COUNT
      ? Math.min(aiCardCount, DEFAULT_FLASHCARD_COUNT)
      : 0;
  const maxManualSlots = Math.max(0, MAX_FLASHCARD_COUNT - reservedForAi);
  if (unique.length <= maxManualSlots) return unique;

  const keepIds = new Set(
    [...unique]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, maxManualSlots)
      .map((card) => card.id),
  );
  return unique.filter((card) => keepIds.has(card.id)).slice(0, maxManualSlots);
}

function indexExistingDeckCards(existingDeck: StudioFlashcardDeck | null | undefined): {
  existingByKey: Map<string, StudioFlashcard>;
  existingById: Map<string, StudioFlashcard>;
  preservedManual: StudioFlashcard[];
  preservedMissed: StudioFlashcard[];
} {
  const existingByKey = new Map<string, StudioFlashcard>();
  const existingById = new Map<string, StudioFlashcard>();
  const preservedManual: StudioFlashcard[] = [];
  const preservedMissed: StudioFlashcard[] = [];
  if (!existingDeck) {
    return { existingByKey, existingById, preservedManual, preservedMissed };
  }
  for (const card of existingDeck.cards) {
    const key = normalizePracticeKey(card.frontMd);
    if (key && !existingByKey.has(key)) {
      existingByKey.set(key, card);
    }
    if (!existingById.has(card.id)) {
      existingById.set(card.id, card);
    }
    if (card.origin === 'manual') {
      preservedManual.push(card);
    } else if (card.origin === 'quiz_missed') {
      preservedMissed.push(card);
    }
  }
  return { existingByKey, existingById, preservedManual, preservedMissed };
}

function mergeCardWithPrevious(
  candidate: StudioFlashcard,
  prev: StudioFlashcard | undefined,
  fallbackUpdatedAt: number,
): StudioFlashcard {
  if (!prev) return candidate;
  return {
    ...candidate,
    id: prev.id,
    srs: pickNewerSrs(candidate.srs, prev.srs),
    createdAt: Math.min(candidate.createdAt, prev.createdAt),
    updatedAt: Math.max(fallbackUpdatedAt, candidate.updatedAt, prev.updatedAt),
  };
}

function syncManualCardSrs(
  manualCard: StudioFlashcard,
  generatedByKey: ReadonlyMap<string, StudioFlashcard>,
): StudioFlashcard {
  const key = normalizePracticeKey(manualCard.frontMd);
  const genMatch = key ? generatedByKey.get(key) : undefined;
  if (!genMatch) return manualCard;
  const nextSrs = pickNewerSrs(genMatch.srs, manualCard.srs);
  if (nextSrs === manualCard.srs) return manualCard;
  return {
    ...manualCard,
    srs: nextSrs,
    updatedAt: Math.max(manualCard.updatedAt, genMatch.updatedAt),
  };
}

function appendUniqueDeckCards(
  target: StudioFlashcard[],
  candidates: readonly StudioFlashcard[],
  usedKeys: Set<string>,
  resolveCard: (candidate: StudioFlashcard, key: string) => StudioFlashcard,
): void {
  for (const candidate of candidates) {
    if (target.length >= MAX_FLASHCARD_COUNT) break;
    const key = normalizePracticeKey(candidate.frontMd);
    if (!key || usedKeys.has(key)) continue;
    usedKeys.add(key);
    target.push(resolveCard(candidate, key));
  }
}

function assembleMergedCards(
  selectedManual: readonly StudioFlashcard[],
  generatedCards: readonly StudioFlashcard[],
  preservedMissed: readonly StudioFlashcard[],
  resolveGenerated: (candidate: StudioFlashcard, key: string) => StudioFlashcard,
): StudioFlashcard[] {
  const usedKeys = new Set<string>(
    selectedManual.map((card) => normalizePracticeKey(card.frontMd)).filter(Boolean),
  );
  const merged: StudioFlashcard[] = [...selectedManual];
  appendUniqueDeckCards(merged, generatedCards, usedKeys, resolveGenerated);
  appendUniqueDeckCards(merged, preservedMissed, usedKeys, (missed) => missed);
  return merged;
}

export function mergeFlashcardDeckWithLatest(
  generated: StudioFlashcardDeck,
  latest: StudioFlashcardDeck | null,
): StudioFlashcardDeck {
  if (!latest) return generated;
  if (latest.scopeKind !== generated.scopeKind || latest.scopeId !== generated.scopeId) {
    return generated;
  }

  const { existingByKey, existingById, preservedManual, preservedMissed } =
    indexExistingDeckCards(latest);
  const generatedByKey = new Map<string, StudioFlashcard>();
  const generatedNonManual: StudioFlashcard[] = [];
  for (const card of generated.cards) {
    const key = normalizePracticeKey(card.frontMd);
    if (key && !generatedByKey.has(key)) {
      generatedByKey.set(key, card);
    }
    if (card.origin !== 'manual' && card.origin !== 'quiz_missed') {
      generatedNonManual.push(card);
    }
  }

  const selectedManual = selectPreservedManualCards(
    preservedManual,
    generatedNonManual.length,
  ).map((manualCard) => syncManualCardSrs(manualCard, generatedByKey));

  const merged = assembleMergedCards(
    selectedManual,
    generatedNonManual,
    preservedMissed,
    (candidate, key) => {
      const latestMatch = existingByKey.get(key) ?? existingById.get(candidate.id);
      return mergeCardWithPrevious(candidate, latestMatch, candidate.updatedAt);
    },
  );

  return {
    ...generated,
    id: latest.id || generated.id,
    cards: merged,
    createdAt: Math.min(generated.createdAt, latest.createdAt),
    updatedAt: Math.max(generated.updatedAt, latest.updatedAt),
  };
}

function mergeGeneratedCardsWithExisting(
  generatedCards: readonly StudioFlashcard[],
  existingDeck: StudioFlashcardDeck | null | undefined,
  meta: Readonly<{
    scope: StudioScopeRef;
    title: string;
    language: NoteLanguage;
    nowMs: number;
    sourceSignature: string;
  }>,
): StudioFlashcardDeck | null {
  const { existingByKey, existingById, preservedManual, preservedMissed } =
    indexExistingDeckCards(existingDeck);

  const selectedManual = selectPreservedManualCards(preservedManual, generatedCards.length);
  const merged = assembleMergedCards(
    selectedManual,
    generatedCards,
    preservedMissed,
    (candidate, key) => {
      const prev = existingByKey.get(key) ?? existingById.get(candidate.id);
      return mergeCardWithPrevious(candidate, prev, meta.nowMs);
    },
  );

  if (merged.length === 0) return null;

  return {
    id:
      existingDeck?.id ??
      hashId('deck', `${meta.scope.scopeKind}:${meta.scope.scopeId}:${meta.nowMs}`),
    schemaVersion: 1,
    scopeKind: meta.scope.scopeKind,
    scopeId: meta.scope.scopeId,
    title: sanitizeInlineText(meta.title, MAX_TITLE_CHARS) || 'Flashcards',
    language: meta.language,
    cards: merged,
    createdAt: existingDeck?.createdAt ?? meta.nowMs,
    updatedAt: meta.nowMs,
    sourceSignature: meta.sourceSignature,
  };
}

function buildFlashcardFrontFromFact(fact: ExtractedNoteFact, lang: 'en' | 'vi'): string {
  if (fact.kind === 'formula') {
    return lang === 'vi'
      ? `Công thức cho **${fact.term}** là gì?`
      : `What is the formula for **${fact.term}**?`;
  }
  if (fact.kind === 'exam_tip') {
    return lang === 'vi'
      ? `Lưu ý quan trọng về **${fact.term}**?`
      : `Key exam point for **${fact.term}**?`;
  }
  if (fact.kind === 'warning') {
    return lang === 'vi'
      ? `Cần tránh lỗi nào khi làm việc với **${fact.term}**?`
      : `What watchout applies to **${fact.term}**?`;
  }
  return fact.term;
}

export function buildDeterministicFlashcardDeck(
  lectures: readonly PracticeLectureInput[],
  scope: StudioScopeRef,
  options?: Readonly<FlashcardGenerationOptions>,
): StudioFlashcardDeck | null {
  const facts = extractNoteFacts(lectures);
  const existingDeck = options?.existingDeck ?? null;
  if (facts.length === 0 && (!existingDeck || existingDeck.cards.length === 0)) {
    return null;
  }

  const nowMs = options?.nowMs ?? Date.now();
  const language = normalizeNoteLanguage(options?.language);
  const uiLang = resolveUiLanguage(lectures, language);
  const limit = clampInt(
    options?.cardCount ?? DEFAULT_FLASHCARD_COUNT,
    1,
    MAX_FLASHCARD_COUNT,
  );

  const ranked = [...facts].sort(
    (a, b) => scoreFactForDifficulty(b, 'standard') - scoreFactForDifficulty(a, 'standard'),
  );

  const generatedCards: StudioFlashcard[] = ranked.slice(0, limit).map((fact, idx) => {
    const frontMd = sanitizeInlineText(buildFlashcardFrontFromFact(fact, uiLang), MAX_PROMPT_CHARS);
    return {
      id: hashId('fc', `${scope.scopeKind}:${scope.scopeId}:${idx}:${frontMd}`),
      frontMd,
      backMd: fact.detail,
      topicHeading: fact.topicHeading,
      sourceRef: fact.sourceRef,
      srs: createInitialFlashcardSrs(nowMs),
      origin: 'callout_seed',
      createdAt: nowMs,
      updatedAt: nowMs,
    };
  });

  const fallbackTitle = lectures[0]?.lectureTitle ?? existingDeck?.title ?? 'Flashcards';
  return mergeGeneratedCardsWithExisting(generatedCards, existingDeck, {
    scope,
    title: options?.scopeTitle || fallbackTitle,
    language,
    nowMs,
    sourceSignature: options?.sourceSignature ?? existingDeck?.sourceSignature ?? 'sig_empty',
  });
}

// ---------------------------------------------------------------------------
// 5. Missed Quiz Questions -> Flashcards Sync
// ---------------------------------------------------------------------------

function buildCardBackForQuestion(question: QuizQuestion): string {
  const answer = sanitizeMultilineText(question.modelAnswerMd, MAX_ANSWER_CHARS);
  const explanation = sanitizeMultilineText(question.explanationMd, MAX_EXPLANATION_CHARS);
  if (!explanation) return answer;
  if (!answer) return explanation;
  if (normalizePracticeKey(explanation).includes(normalizePracticeKey(answer))) {
    return explanation;
  }
  return sanitizeMultilineText(`${answer}\n${explanation}`, MAX_ANSWER_CHARS);
}

export function buildFlashcardsFromMissedQuiz(
  quiz: StudioQuizSet,
  existingDeck: StudioFlashcardDeck | null,
  nowMs: number = Date.now(),
): MissedToFlashcardsResult {
  const baseCards = existingDeck ? [...existingDeck.cards] : [];
  const seenKeys = new Set<string>(
    baseCards.map((card) => normalizePracticeKey(card.frontMd)).filter(Boolean),
  );
  const answers = quiz.lastAttempt?.answers ?? {};
  const addedCards: StudioFlashcard[] = [];

  for (const question of quiz.questions) {
    const attempt = answers[question.id];
    if (!attempt || attempt.outcome === 'correct') continue;

    const frontMd = sanitizeInlineText(question.promptMd, MAX_PROMPT_CHARS);
    const key = normalizePracticeKey(frontMd);
    if (!key || seenKeys.has(key)) continue;
    if (baseCards.length + addedCards.length >= MAX_FLASHCARD_COUNT) break;

    seenKeys.add(key);
    addedCards.push({
      id: hashId('fcm', `${quiz.id}:${question.id}:${nowMs}`),
      frontMd,
      backMd: buildCardBackForQuestion(question),
      topicHeading: question.topicHeading,
      sourceRef: question.sourceRef,
      srs: createInitialFlashcardSrs(nowMs),
      origin: 'quiz_missed',
      createdAt: nowMs,
      updatedAt: nowMs,
    });
  }

  if (existingDeck) {
    const nextUpdatedAt = addedCards.length > 0 ? nowMs : existingDeck.updatedAt;
    return {
      deck: {
        ...existingDeck,
        cards: [...baseCards, ...addedCards],
        updatedAt: nextUpdatedAt,
      },
      addedCount: addedCards.length,
    };
  }

  return {
    deck: {
      id: hashId('deck', `${quiz.scopeKind}:${quiz.scopeId}:${nowMs}`),
      schemaVersion: 1,
      scopeKind: quiz.scopeKind,
      scopeId: quiz.scopeId,
      title: quiz.title,
      language: quiz.language,
      cards: addedCards,
      createdAt: nowMs,
      updatedAt: nowMs,
      sourceSignature: quiz.sourceSignature,
    },
    addedCount: addedCards.length,
  };
}

// ---------------------------------------------------------------------------
// 6. Linear-Time Strict AI JSON Parsers
// ---------------------------------------------------------------------------

function stripCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fenceStart = trimmed.indexOf('```');
  const firstBrace = trimmed.indexOf('{');
  if (fenceStart < 0 || (firstBrace >= 0 && firstBrace < fenceStart)) {
    return trimmed;
  }
  const lineEnd = trimmed.indexOf('\n', fenceStart + 3);
  const fenceEnd = trimmed.lastIndexOf('```');
  if (lineEnd < 0 || fenceEnd <= lineEnd) return trimmed;
  return trimmed.slice(lineEnd + 1, fenceEnd).trim();
}

function skipJsonStringLiteral(text: string, openQuoteIdx: number): number {
  let i = openQuoteIdx + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') return i;
    i += 1;
  }
  return text.length - 1;
}

/**
 * Linear O(n) balanced-brace JSON object extractor.
 * Safely skips braces inside quoted strings and escaped quotes.
 */
export function extractBalancedJsonObject(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_AI_JSON_CHARS) {
    return null;
  }
  const text = stripCodeFence(raw);
  const start = text.indexOf('{');
  if (start < 0) return null;

  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      i = skipJsonStringLiteral(text, i) + 1;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
    i += 1;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseJsonRootRecord(rawText: string): Record<string, unknown> | null {
  const jsonSlice = extractBalancedJsonObject(rawText);
  if (!jsonSlice) return null;
  try {
    return asRecord(JSON.parse(jsonSlice));
  } catch {
    return null;
  }
}

function parseTwoDigitSegment(part: string): number | null {
  if (part.length === 0 || part.length > 2) return null;
  for (let i = 0; i < part.length; i += 1) {
    const c = part[i]!;
    if (c < '0' || c > '9') return null;
  }
  return Number.parseInt(part, 10);
}

function parseClockTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw);
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (trimmed.length === 0 || trimmed.length > 12) return null;
  const parts = trimmed.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  const nums: number[] = [];
  for (const part of parts) {
    const parsed = parseTwoDigitSegment(part);
    if (parsed === null) return null;
    nums.push(parsed);
  }
  if (nums.length === 2) return (nums[0]! * 60 + nums[1]!) * 1000;
  return (nums[0]! * 3600 + nums[1]! * 60 + nums[2]!) * 1000;
}

function buildLectureRefIndex(
  lectures: readonly PracticeLectureInput[],
): ReadonlyMap<string, PracticeLectureInput> {
  const map = new Map<string, PracticeLectureInput>();
  for (let i = 0; i < lectures.length; i += 1) {
    const entry = lectures[i]!;
    const ref = (entry.refId ?? `L${i + 1}`).trim().toUpperCase();
    map.set(ref, entry);
    map.set(entry.lectureId.toUpperCase(), entry);
  }
  return map;
}

function findNearestPublicBlock(
  blocks: readonly PracticeBlockInput[],
  targetMs: number | null,
): PracticeBlockInput | null {
  if (blocks.length === 0) return null;
  if (targetMs === null) return blocks[0] ?? null;
  let best: PracticeBlockInput | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const block of blocks) {
    const start =
      typeof block.audioStartMs === 'number' && Number.isFinite(block.audioStartMs)
        ? block.audioStartMs
        : 0;
    const delta = Math.abs(start - targetMs);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = block;
    }
  }
  return best;
}

function findTargetLecture(
  lectures: readonly PracticeLectureInput[],
  refIndex: ReadonlyMap<string, PracticeLectureInput>,
  refStr: string,
): PracticeLectureInput | undefined {
  if (refStr) return refIndex.get(refStr);
  return lectures.length === 1 ? lectures[0] : undefined;
}

function computeClampedAudioMs(
  entry: PracticeLectureInput,
  rawTimestamp: unknown,
): number | null {
  const parsedMs = parseClockTimestampMs(rawTimestamp);
  if (parsedMs === null) return null;
  const hasAudio =
    (entry.durationMs ?? 0) > 0 ||
    entry.publicBlocks.some((b) => typeof b.audioStartMs === 'number' && b.audioStartMs > 0);
  if (!hasAudio) return null;
  if (entry.durationMs && entry.durationMs > 0) {
    return Math.min(parsedMs, entry.durationMs);
  }
  return parsedMs;
}

function resolveAiSourceRef(
  lectures: readonly PracticeLectureInput[],
  refIndex: ReadonlyMap<string, PracticeLectureInput>,
  rawLectureRef: unknown,
  rawTimestamp: unknown,
): ArtifactSourceRef | undefined {
  const refStr = typeof rawLectureRef === 'string' ? rawLectureRef.trim().toUpperCase() : '';
  const entry = findTargetLecture(lectures, refIndex, refStr);
  if (!entry) return undefined;

  const clampedMs = computeClampedAudioMs(entry, rawTimestamp);
  if (clampedMs === null) {
    if (!refStr) return undefined;
    return {
      lectureId: entry.lectureId,
      lectureTitle: entry.lectureTitle,
      blockId: entry.publicBlocks[0]?.id ?? null,
      audioStartMs: null,
    };
  }

  const nearest = findNearestPublicBlock(entry.publicBlocks, clampedMs);
  return {
    lectureId: entry.lectureId,
    lectureTitle: entry.lectureTitle,
    blockId: nearest?.id ?? null,
    audioStartMs: clampedMs,
  };
}

const TRUE_LABEL_SET: ReadonlySet<string> = new Set([
  'true',
  'đúng',
  'dung',
  'yes',
  'có',
  'co',
  't',
  'vrai',
  'wahr',
  'verdadero',
]);

const FALSE_LABEL_SET: ReadonlySet<string> = new Set([
  'false',
  'sai',
  'no',
  'không',
  'khong',
  'f',
  'faux',
  'falsch',
  'falso',
]);

function classifyTrueFalseLabel(label: string): 'true' | 'false' | null {
  const norm = label.trim().toLowerCase();
  if (TRUE_LABEL_SET.has(norm)) return 'true';
  if (FALSE_LABEL_SET.has(norm)) return 'false';
  return null;
}

function collectBoundedMcqOptions(
  rawOptions: readonly unknown[],
  correctClean: string,
  correctKey: string,
): { options: string[]; correctIndex: number } | null {
  const options: string[] = [];
  const seen = new Set<string>();
  const scanLimit = Math.min(rawOptions.length, MAX_SCAN_ITEMS);
  for (let i = 0; i < scanLimit; i += 1) {
    if (options.length >= MAX_MCQ_OPTIONS) break;
    const clean = sanitizeInlineText(rawOptions[i], MAX_ANSWER_CHARS);
    const key = normalizePracticeKey(clean);
    if (!clean || !key || seen.has(key)) continue;
    seen.add(key);
    options.push(clean);
  }
  if (!seen.has(correctKey)) {
    if (options.length >= MAX_MCQ_OPTIONS) {
      options[MAX_MCQ_OPTIONS - 1] = correctClean;
    } else {
      options.push(correctClean);
    }
  }
  if (options.length < 2) return null;
  const remappedIndex = options.findIndex((opt) => normalizePracticeKey(opt) === correctKey);
  if (remappedIndex < 0) return null;
  return { options, correctIndex: remappedIndex };
}

function parseAiMcqQuestion(
  rec: Record<string, unknown>,
  promptMd: string,
  base: { id: string; topicHeading?: string; sourceRef?: ArtifactSourceRef },
): QuizQuestion | null {
  if (!Array.isArray(rec.options)) return null;
  const rawIdx = rec.correctIndex;
  if (
    typeof rawIdx !== 'number' ||
    !Number.isInteger(rawIdx) ||
    rawIdx < 0 ||
    rawIdx >= rec.options.length
  ) {
    return null;
  }
  const correctClean = sanitizeInlineText(rec.options[rawIdx], MAX_ANSWER_CHARS);
  const correctKey = normalizePracticeKey(correctClean);
  if (!correctClean || !correctKey) return null;

  const collected = collectBoundedMcqOptions(rec.options, correctClean, correctKey);
  if (!collected) return null;

  const { options, correctIndex } = collected;
  const modelAnswerMd =
    sanitizeMultilineText(rec.modelAnswerMd, MAX_ANSWER_CHARS) || options[correctIndex]!;
  const explanationMd =
    sanitizeMultilineText(rec.explanationMd, MAX_EXPLANATION_CHARS) || modelAnswerMd;
  return {
    ...base,
    kind: 'mcq',
    promptMd,
    options,
    correctIndex,
    modelAnswerMd,
    explanationMd,
  };
}

function resolveExplicitTrueFalseIndex(
  rawIndex: unknown,
  isReversed: boolean,
): number | null | 'missing' {
  if (rawIndex === undefined || rawIndex === null) return 'missing';
  if (rawIndex !== 0 && rawIndex !== 1) return null;
  return isReversed ? 1 - rawIndex : rawIndex;
}

function resolveTrueFalseIndex(
  rec: Record<string, unknown>,
  canonicalOptions: readonly [string, string],
  isReversed: boolean,
): number | null {
  const explicit = resolveExplicitTrueFalseIndex(rec.correctIndex, isReversed);
  if (explicit !== 'missing') return explicit;
  if (typeof rec.correctAnswer === 'boolean') return rec.correctAnswer ? 0 : 1;
  const ans = typeof rec.modelAnswerMd === 'string' ? rec.modelAnswerMd.trim().toLowerCase() : '';
  if (!ans) return null;
  const ansKind = classifyTrueFalseLabel(ans);
  if (ansKind === 'true' || ans === canonicalOptions[0].toLowerCase()) return 0;
  if (ansKind === 'false' || ans === canonicalOptions[1].toLowerCase()) return 1;
  return null;
}

function parseAiTrueFalseQuestion(
  rec: Record<string, unknown>,
  promptMd: string,
  base: { id: string; topicHeading?: string; sourceRef?: ArtifactSourceRef },
): QuizQuestion | null {
  let rawOptions: [string, string] = ['True', 'False'];
  if (Array.isArray(rec.options) && rec.options.length === 2) {
    const first = sanitizeInlineText(rec.options[0], 40);
    const second = sanitizeInlineText(rec.options[1], 40);
    if (first && second && first.toLowerCase() !== second.toLowerCase()) {
      rawOptions = [first, second];
    }
  }
  const isReversed =
    classifyTrueFalseLabel(rawOptions[0]) === 'false' &&
    classifyTrueFalseLabel(rawOptions[1]) === 'true';
  const options: [string, string] = isReversed
    ? [rawOptions[1], rawOptions[0]]
    : [rawOptions[0], rawOptions[1]];

  const correctIndex = resolveTrueFalseIndex(rec, options, isReversed);
  if (correctIndex === null) return null;
  const modelAnswerMd =
    sanitizeMultilineText(rec.modelAnswerMd, MAX_ANSWER_CHARS) || options[correctIndex]!;
  const explanationMd =
    sanitizeMultilineText(rec.explanationMd, MAX_EXPLANATION_CHARS) || modelAnswerMd;
  return {
    ...base,
    kind: 'true_false',
    promptMd,
    options,
    correctIndex,
    modelAnswerMd,
    explanationMd,
  };
}

function parseAiShortAnswerQuestion(
  rec: Record<string, unknown>,
  promptMd: string,
  base: { id: string; topicHeading?: string; sourceRef?: ArtifactSourceRef },
): QuizQuestion | null {
  const modelAnswerMd = sanitizeMultilineText(rec.modelAnswerMd, MAX_ANSWER_CHARS);
  if (!modelAnswerMd) return null;
  const explanationMd =
    sanitizeMultilineText(rec.explanationMd, MAX_EXPLANATION_CHARS) || modelAnswerMd;
  return {
    ...base,
    kind: 'short_answer',
    promptMd,
    modelAnswerMd,
    explanationMd,
  };
}

function parseSingleAiQuestion(
  item: unknown,
  index: number,
  lectures: readonly PracticeLectureInput[],
  refIndex: ReadonlyMap<string, PracticeLectureInput>,
  scope: StudioScopeRef,
  seenPrompts: Set<string>,
): QuizQuestion | null {
  const rec = asRecord(item);
  if (!rec) return null;
  const rawKind = typeof rec.kind === 'string' ? rec.kind.trim().toLowerCase() : '';
  if (!VALID_QUESTION_KINDS.has(rawKind)) return null;

  const promptMd = sanitizeInlineText(rec.promptMd ?? rec.prompt, MAX_PROMPT_CHARS);
  const promptKey = normalizePracticeKey(promptMd);
  if (!promptMd || !promptKey || seenPrompts.has(promptKey)) return null;

  const topicHeading = sanitizeInlineText(rec.topicHeading, MAX_TOPIC_CHARS) || undefined;
  const sourceRef = resolveAiSourceRef(
    lectures,
    refIndex,
    rec.lectureRef,
    rec.timestamp ?? rec.audioStartMs,
  );
  const base = {
    id: hashId('qqa', `${scope.scopeKind}:${scope.scopeId}:${index}:${promptKey}`),
    ...(topicHeading ? { topicHeading } : {}),
    ...(sourceRef ? { sourceRef } : {}),
  };

  let question: QuizQuestion | null = null;
  if (rawKind === 'mcq') {
    question = parseAiMcqQuestion(rec, promptMd, base);
  } else if (rawKind === 'true_false') {
    question = parseAiTrueFalseQuestion(rec, promptMd, base);
  } else {
    question = parseAiShortAnswerQuestion(rec, promptMd, base);
  }

  if (question) seenPrompts.add(promptKey);
  return question;
}

function collectAiQuizQuestions(
  rawQuestions: readonly unknown[],
  lectures: readonly PracticeLectureInput[],
  scope: StudioScopeRef,
  limit: number,
): QuizQuestion[] {
  const refIndex = buildLectureRefIndex(lectures);
  const questions: QuizQuestion[] = [];
  const seenPrompts = new Set<string>();
  const scanLimit = Math.min(rawQuestions.length, MAX_SCAN_ITEMS);
  for (let i = 0; i < scanLimit; i += 1) {
    if (questions.length >= limit) break;
    const question = parseSingleAiQuestion(
      rawQuestions[i],
      questions.length,
      lectures,
      refIndex,
      scope,
      seenPrompts,
    );
    if (question) questions.push(question);
  }
  return questions;
}

export function parseAiQuizSetJson(
  rawText: string,
  lectures: readonly PracticeLectureInput[],
  scope: StudioScopeRef,
  options?: Readonly<QuizGenerationOptions>,
): StudioQuizSet | null {
  const root = parseJsonRootRecord(rawText);
  if (!root || !Array.isArray(root.questions)) return null;

  const nowMs = options?.nowMs ?? Date.now();
  const limit = clampInt(options?.questionCount ?? MAX_QUIZ_COUNT, MIN_QUIZ_COUNT, MAX_QUIZ_COUNT);
  const questions = collectAiQuizQuestions(root.questions, lectures, scope, limit);
  if (questions.length === 0) return null;

  const fallbackTitle = options?.scopeTitle || lectures[0]?.lectureTitle || 'Practice Quiz';
  const title =
    sanitizeInlineText(root.title, MAX_TITLE_CHARS) ||
    sanitizeInlineText(fallbackTitle, MAX_TITLE_CHARS);

  return {
    id: hashId('quiz', `${scope.scopeKind}:${scope.scopeId}:ai:${nowMs}`),
    schemaVersion: 1,
    scopeKind: scope.scopeKind,
    scopeId: scope.scopeId,
    title: title || 'Practice Quiz',
    difficulty: options?.difficulty ?? 'standard',
    language: normalizeNoteLanguage(options?.language),
    questions,
    createdAt: nowMs,
    updatedAt: nowMs,
    sourceSignature: options?.sourceSignature ?? 'sig_empty',
  };
}

function parseSingleAiFlashcard(
  item: unknown,
  index: number,
  lectures: readonly PracticeLectureInput[],
  refIndex: ReadonlyMap<string, PracticeLectureInput>,
  scope: StudioScopeRef,
  nowMs: number,
  seenFronts: Set<string>,
): StudioFlashcard | null {
  const rec = asRecord(item);
  if (!rec) return null;
  const frontMd = sanitizeMultilineText(rec.frontMd ?? rec.front, MAX_PROMPT_CHARS);
  const backMd = sanitizeMultilineText(rec.backMd ?? rec.back, MAX_ANSWER_CHARS);
  const key = normalizePracticeKey(frontMd);
  if (!frontMd || !backMd || !key || seenFronts.has(key)) return null;

  seenFronts.add(key);
  const topicHeading = sanitizeInlineText(rec.topicHeading, MAX_TOPIC_CHARS) || undefined;
  const sourceRef = resolveAiSourceRef(
    lectures,
    refIndex,
    rec.lectureRef,
    rec.timestamp ?? rec.audioStartMs,
  );
  return {
    id: hashId('fca', `${scope.scopeKind}:${scope.scopeId}:${index}:${key}`),
    frontMd,
    backMd,
    ...(topicHeading ? { topicHeading } : {}),
    ...(sourceRef ? { sourceRef } : {}),
    srs: createInitialFlashcardSrs(nowMs),
    origin: 'ai',
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

export function parseAiFlashcardDeckJson(
  rawText: string,
  lectures: readonly PracticeLectureInput[],
  scope: StudioScopeRef,
  options?: Readonly<FlashcardGenerationOptions>,
): StudioFlashcardDeck | null {
  const root = parseJsonRootRecord(rawText);
  if (!root || !Array.isArray(root.cards)) return null;

  const refIndex = buildLectureRefIndex(lectures);
  const nowMs = options?.nowMs ?? Date.now();
  const limit = clampInt(options?.cardCount ?? MAX_FLASHCARD_COUNT, 1, MAX_FLASHCARD_COUNT);
  const aiCards: StudioFlashcard[] = [];
  const seenFronts = new Set<string>();

  const scanLimit = Math.min(root.cards.length, MAX_SCAN_ITEMS);
  for (let i = 0; i < scanLimit; i += 1) {
    if (aiCards.length >= limit) break;
    const card = parseSingleAiFlashcard(
      root.cards[i],
      aiCards.length,
      lectures,
      refIndex,
      scope,
      nowMs,
      seenFronts,
    );
    if (card) aiCards.push(card);
  }

  if (aiCards.length === 0) return null;

  const fallbackTitle =
    options?.scopeTitle || options?.existingDeck?.title || lectures[0]?.lectureTitle || 'Flashcards';
  const title = sanitizeInlineText(root.title, MAX_TITLE_CHARS) || fallbackTitle;

  return mergeGeneratedCardsWithExisting(aiCards, options?.existingDeck, {
    scope,
    title,
    language: normalizeNoteLanguage(options?.language),
    nowMs,
    sourceSignature: options?.sourceSignature ?? options?.existingDeck?.sourceSignature ?? 'sig_empty',
  });
}

// ---------------------------------------------------------------------------
// 7. Exports: Anki TSV & Quiz Markdown
// ---------------------------------------------------------------------------

const TSV_FORMULA_PREFIX_ENTITIES: Readonly<Record<string, string>> = {
  '=': '&#61;',
  '+': '&#43;',
  '-': '&#45;',
  '@': '&#64;',
};

function escapeTsvCell(raw: string | undefined): string {
  if (!raw) return '';
  const normalized = raw
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll('\t', ' ')
    .trim();
  if (!normalized) return '';
  const htmlSafe = normalized
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\n', '<br>');
  const prefixEntity = TSV_FORMULA_PREFIX_ENTITIES[htmlSafe[0]!];
  return prefixEntity ? `${prefixEntity}${htmlSafe.slice(1)}` : htmlSafe;
}

export function formatFlashcardsTsv(deck: StudioFlashcardDeck): string {
  if (deck.cards.length === 0) return '';
  const rows = deck.cards.map((card) => {
    const front = escapeTsvCell(card.frontMd);
    const back = escapeTsvCell(card.backMd);
    const topic = escapeTsvCell(card.topicHeading ?? '');
    return `${front}\t${back}\t${topic}`;
  });
  return `${rows.join('\n')}\n`;
}

function formatQuestionSourceMeta(ref: ArtifactSourceRef | undefined): string {
  if (!ref) return '';
  const parts: string[] = [];
  if (ref.lectureTitle) parts.push(ref.lectureTitle);
  if (typeof ref.audioStartMs === 'number') {
    parts.push(formatExportTimestampMs(ref.audioStartMs));
  }
  return parts.length > 0 ? ` _(${parts.join(' · ')})_` : '';
}

function formatQuizQuestionLines(q: QuizQuestion, idx: number): string[] {
  const topicTag = q.topicHeading ? ` [${q.topicHeading}]` : '';
  const out = [`${idx + 1}. ${q.promptMd}${topicTag}${formatQuestionSourceMeta(q.sourceRef)}`];
  if (q.kind === 'mcq' && q.options) {
    q.options.forEach((opt, optIdx) => {
      const letter = OPTION_LETTERS[optIdx] ?? String(optIdx + 1);
      out.push(`   - ${letter}. ${opt}`);
    });
  } else if (q.kind === 'true_false') {
    const labels = q.options && q.options.length === 2 ? q.options : ['True', 'False'];
    out.push(`   - ${labels[0]} / ${labels[1]}`);
  } else {
    out.push('   - _Short answer_');
  }
  out.push('');
  return out;
}

function formatAnswerKeyLines(q: QuizQuestion, idx: number): string[] {
  let answerText = q.modelAnswerMd;
  if (q.kind === 'mcq' && q.options && typeof q.correctIndex === 'number') {
    const letter = OPTION_LETTERS[q.correctIndex] ?? String(q.correctIndex + 1);
    answerText = `${letter}. ${q.options[q.correctIndex] ?? q.modelAnswerMd}`;
  }
  const out = [`${idx + 1}. **${answerText}**`];
  if (q.explanationMd && q.explanationMd !== answerText) {
    out.push(`   ${q.explanationMd}`);
  }
  return out;
}

export function formatQuizMarkdown(quiz: StudioQuizSet): string {
  const lines: string[] = [
    `# ${quiz.title}`,
    '',
    `Difficulty: ${quiz.difficulty} · Questions: ${quiz.questions.length}`,
    '',
  ];

  quiz.questions.forEach((q, idx) => {
    lines.push(...formatQuizQuestionLines(q, idx));
  });

  lines.push('---', '', '<details>', '<summary>Answer Key</summary>', '');
  quiz.questions.forEach((q, idx) => {
    lines.push(...formatAnswerKeyLines(q, idx));
  });
  lines.push('', '</details>', '');

  return lines.join('\n');
}
