import { formatCourseVocabulary } from '../../shared/courseVocabulary';
import {
  extractVisualTitle,
  getVisualBlockKind,
  stripInlineFormatting,
} from '../../shared/noteFormatting';
import { filterPrivateNotesForExport } from '../../shared/notePrivacy';
import {
  LIBRARY_QA_SCOPE_ID,
  type CourseQaCitation,
  type CourseQaResult,
  type CourseQaStreamState,
  type CourseQaTurn,
} from '../courseQaTypes';
import type { AppSettings, Course, Lecture, NoteBlock } from '../types';
import type { PcAiClientLike } from './pcAiPipeline';
import {
  cleanTutorAnswer,
  formatCitationTimestamp,
  type TutorChatMessage,
} from './pcTutorChat';

export const COURSE_QA_CHAR_BUDGET = 48_000;
const OUTLINE_PHASE_CHAR_BUDGET = 12_000;
const MAX_VISUAL_INLINE_CHARS = 450;
const MAX_CITATIONS_PER_TURN = 8;
const MAX_PRIOR_TURNS = 6;
const MAX_PRIOR_TURN_CHARS = 2_000;

export const COURSE_QA_EMPTY_NOTES_REPLY =
  'There are no notes available to answer questions across this course yet. Record or add notes first, then try again.';

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'what',
  'when',
  'where',
  'which',
  'about',
  'into',
  'have',
  'been',
  'does',
  'how',
  'why',
  'are',
  'was',
  'were',
  'can',
  'all',
  'cua',
  'của',
  'cho',
  'những',
  'nhung',
  'các',
  'cac',
  'trong',
  'với',
  'voi',
  'nào',
  'nao',
  'như',
  'nhu',
  'thế',
  'the',
  'này',
  'nay',
  'được',
  'duoc',
  'khi',
  'hay',
  'hoặc',
  'hoac',
  'từ',
  'tu',
  'về',
  've',
  'là',
  'la',
  'có',
  'co',
]);

export interface CourseQaStoreReader {
  getCourses(): Course[];
  getLectures(): Lecture[];
  getBlocks(lectureId: string): NoteBlock[];
  getInternalSettings?(): AppSettings;
}

export type PublicBlocksFilter = (lectureId: string, blocks: NoteBlock[]) => NoteBlock[];

export interface IndexedCourseLecture {
  refId: string;
  index: number;
  lecture: Lecture;
  courseTitle?: string;
  publicBlocks: NoteBlock[];
}

export interface BuiltCoursePromptContext {
  course: Course;
  isLibraryScope?: boolean;
  lectures: readonly IndexedCourseLecture[];
  refToLecture: ReadonlyMap<string, IndexedCourseLecture>;
  promptText: string;
  budgetedBlocks: ReadonlyArray<{ refId: string; lecture: Lecture; block: NoteBlock }>;
}

let currentCourseQaStream: CourseQaStreamState | null = null;
const courseQaStreamListeners = new Set<(state: CourseQaStreamState | null) => void>();

export function getCourseQaStreamState(): CourseQaStreamState | null {
  return currentCourseQaStream;
}

export function publishCourseQaStreamState(next: CourseQaStreamState | null): void {
  if (
    currentCourseQaStream === next ||
    (currentCourseQaStream &&
      next &&
      currentCourseQaStream.courseId === next.courseId &&
      currentCourseQaStream.phase === next.phase &&
      currentCourseQaStream.text === next.text)
  ) {
    return;
  }
  currentCourseQaStream = next;
  for (const listener of courseQaStreamListeners) {
    listener(next);
  }
}

export function subscribeCourseQaStream(
  listener: (state: CourseQaStreamState | null) => void,
): () => void {
  courseQaStreamListeners.add(listener);
  return () => {
    courseQaStreamListeners.delete(listener);
  };
}

export function resetCourseQaStreamState(): void {
  currentCourseQaStream = null;
  courseQaStreamListeners.clear();
}

function parseTimestampLabelMs(raw: string): number | null {
  const parts = raw.split(':').map((part) => Number.parseInt(part, 10));
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;
  if (parts.length === 2) return (parts[0]! * 60 + parts[1]!) * 1000;
  if (parts.length === 3) return (parts[0]! * 3600 + parts[1]! * 60 + parts[2]!) * 1000;
  return null;
}

function tokenizeQuery(input: string): string[] {
  const normalized = input
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ');
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const part of normalized.split(/\s+/)) {
    if (part.length < 2 || STOP_WORDS.has(part) || seen.has(part)) continue;
    seen.add(part);
    tokens.push(part);
  }
  return tokens;
}

function countKeywordHits(text: string, tokens: readonly string[]): number {
  if (tokens.length === 0 || text.length === 0) return 0;
  const hay = text.normalize('NFC').toLowerCase();
  let hits = 0;
  for (const token of tokens) {
    if (hay.includes(token)) hits += 1;
  }
  return hits;
}

function formatShortLectureDate(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 'Undated';
  try {
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(
      new Date(timestampMs),
    );
  } catch {
    return 'Undated';
  }
}

function formatBlockBodyForCoursePrompt(block: NoteBlock): string {
  const trimmed = block.contentMd.trim();
  const visualKind = getVisualBlockKind(block);
  if (visualKind !== null && trimmed.length > MAX_VISUAL_INLINE_CHARS) {
    const title = extractVisualTitle(visualKind, trimmed) || 'diagram';
    return `[Visual (${visualKind}): ${title}]`;
  }
  return trimmed;
}

function formatPromptBlockLine(refId: string, lecture: Lecture, block: NoteBlock): string {
  const hasAudioClock = lecture.durationMs > 0 || block.audioStartMs > 0;
  const prefix = hasAudioClock
    ? `[${refId} @${formatCitationTimestamp(block.audioStartMs)}]`
    : `[${refId}]`;
  return `${prefix} (${block.type}) ${formatBlockBodyForCoursePrompt(block)}`;
}

function formatLectureBanner(entry: IndexedCourseLecture): string {
  const titlePart = entry.courseTitle
    ? `${entry.courseTitle} · ${entry.lecture.title}`
    : entry.lecture.title;
  return `=== [${entry.refId}] ${titlePart} (${formatShortLectureDate(entry.lecture.startedAt)}) ===`;
}

function isHeadingBlock(block: NoteBlock): boolean {
  return block.type === 'h1' || block.type === 'h2' || block.type === 'h3';
}

function isHighSignalStudyBlock(block: NoteBlock): boolean {
  return block.type === 'callout' || block.type === 'math' || block.type === 'code';
}

function safeFilterPublicBlocks(
  filterPublicBlocks: PublicBlocksFilter,
  lectureId: string,
  rawBlocks: NoteBlock[],
): NoteBlock[] {
  try {
    return filterPublicBlocks(lectureId, rawBlocks).filter(
      (b) => b.status !== 'retracted' && b.type !== 'divider' && b.contentMd.trim().length > 0,
    );
  } catch {
    return [];
  }
}

function selectBudgetedBlocksForLecture(
  entry: IndexedCourseLecture,
  tokens: readonly string[],
  budgetChars: number,
): NoteBlock[] {
  const blocks = entry.publicBlocks;
  const tier1Indices = new Set<number>();
  const tier2Indices: number[] = [];
  const tier3Indices: number[] = [];

  let latestHeadingIdx = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (isHeadingBlock(block)) {
      latestHeadingIdx = i;
    }
    if (countKeywordHits(block.contentMd, tokens) > 0) {
      if (latestHeadingIdx >= 0) tier1Indices.add(latestHeadingIdx);
      tier1Indices.add(i);
    } else if (isHighSignalStudyBlock(block)) {
      tier2Indices.push(i);
    } else {
      tier3Indices.push(i);
    }
  }

  const orderedCandidates = [
    ...[...tier1Indices].sort((a, b) => a - b),
    ...tier2Indices,
    ...tier3Indices,
  ];

  const pickedIndices: number[] = [];
  let usedChars = 0;
  for (const idx of orderedCandidates) {
    const block = blocks[idx]!;
    const lineLen = formatPromptBlockLine(entry.refId, entry.lecture, block).length + 1;
    if (usedChars + lineLen > budgetChars && pickedIndices.length > 0) continue;
    pickedIndices.push(idx);
    usedChars += lineLen;
    if (usedChars >= budgetChars) break;
  }

  pickedIndices.sort((a, b) => a - b);
  return pickedIndices.map((idx) => blocks[idx]!);
}

/**
 * Collects all privacy-filtered public blocks across every lecture in a course
 * and assembles a budgeted multi-lecture context tagged with `L1..Lk`.
 */
export function buildCoursePromptContext(params: Readonly<{
  store: CourseQaStoreReader;
  courseId: string;
  question: string;
  charBudget?: number;
  filterPublicBlocks?: PublicBlocksFilter;
}>): BuiltCoursePromptContext | null {
  const {
    store,
    courseId,
    question,
    charBudget = COURSE_QA_CHAR_BUDGET,
    filterPublicBlocks = filterPrivateNotesForExport,
  } = params;

  const isLibraryScope = courseId === LIBRARY_QA_SCOPE_ID;
  const allCourses = store.getCourses();
  const courseById = new Map<string, Course>();
  for (const c of allCourses) {
    courseById.set(c.id, c);
  }

  let course: Course | undefined;
  if (isLibraryScope) {
    course = {
      id: LIBRARY_QA_SCOPE_ID,
      title: 'All courses',
      colorHex: '#2563EB',
      glossaryHint: '',
      createdAt: 0,
      updatedAt: 0,
    };
  } else {
    course = courseById.get(courseId);
    if (!course) return null;
  }

  const sortedLectures = store
    .getLectures()
    .filter((l) => (isLibraryScope ? courseById.has(l.courseId) : l.courseId === courseId))
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));

  const indexed: IndexedCourseLecture[] = [];
  const refToLecture = new Map<string, IndexedCourseLecture>();
  const activeCourseIdsWithPublicNotes = new Set<string>();
  let nextIdx = 1;
  for (const lecture of sortedLectures) {
    const publicBlocks = safeFilterPublicBlocks(
      filterPublicBlocks,
      lecture.id,
      store.getBlocks(lecture.id),
    );
    if (publicBlocks.length === 0) continue;
    activeCourseIdsWithPublicNotes.add(lecture.courseId);
    const refId = `L${nextIdx}`;
    const entry: IndexedCourseLecture = {
      refId,
      index: nextIdx,
      lecture,
      ...(isLibraryScope ? { courseTitle: courseById.get(lecture.courseId)?.title } : {}),
      publicBlocks,
    };
    indexed.push(entry);
    refToLecture.set(refId, entry);
    nextIdx += 1;
  }

  // Guardrail S3: in library scope, aggregate glossary terms STRICTLY from courses
  // that have at least one lecture with publicBlocks.length > 0.
  if (isLibraryScope) {
    const glossaryParts: string[] = [];
    const seenGlossary = new Set<string>();
    for (const c of allCourses) {
      if (!activeCourseIdsWithPublicNotes.has(c.id)) continue;
      const hint = c.glossaryHint.trim();
      if (!hint) continue;
      for (const piece of hint.split(/[\n,;]+/)) {
        const cleaned = piece.trim();
        const key = cleaned.toLowerCase();
        if (!cleaned || seenGlossary.has(key)) continue;
        seenGlossary.add(key);
        glossaryParts.push(cleaned);
      }
    }
    course = { ...course, glossaryHint: glossaryParts.join(', ') };
  }

  if (indexed.length === 0) {
    return {
      course,
      isLibraryScope,
      lectures: [],
      refToLecture,
      promptText: '',
      budgetedBlocks: [],
    };
  }

  // Fast path: whole course fits within char budget
  const fullSections: string[] = [];
  const allBlocks: Array<{ refId: string; lecture: Lecture; block: NoteBlock }> = [];
  let totalChars = 0;
  for (const entry of indexed) {
    const lines = [formatLectureBanner(entry)];
    for (const block of entry.publicBlocks) {
      lines.push(formatPromptBlockLine(entry.refId, entry.lecture, block));
      allBlocks.push({ refId: entry.refId, lecture: entry.lecture, block });
    }
    const section = lines.join('\n');
    totalChars += section.length + 2;
    fullSections.push(section);
  }

  if (totalChars <= charBudget) {
    return {
      course,
      isLibraryScope,
      lectures: indexed,
      refToLecture,
      promptText: fullSections.join('\n\n'),
      budgetedBlocks: allBlocks,
    };
  }

  // 2-Phase Smart Budget Path for large multi-lecture courses
  const tokens = tokenizeQuery(question);
  const outlineBudget = Math.min(OUTLINE_PHASE_CHAR_BUDGET, Math.floor(charBudget * 0.25));
  const outlineLines: string[] = ['COURSE OUTLINE (ALL LECTURES):'];
  let outlineUsed = outlineLines[0]!.length + 1;

  for (const entry of indexed) {
    const banner = formatLectureBanner(entry);
    if (outlineUsed + banner.length + 1 <= outlineBudget) {
      outlineLines.push(banner);
      outlineUsed += banner.length + 1;
    }
    for (const block of entry.publicBlocks) {
      if (!isHeadingBlock(block)) continue;
      const heading = stripInlineFormatting(block.contentMd).slice(0, 100);
      if (!heading) continue;
      const line = `- ${heading}`;
      if (outlineUsed + line.length + 1 > outlineBudget) break;
      outlineLines.push(line);
      outlineUsed += line.length + 1;
    }
  }

  const remainingBudget = Math.max(1_000, charBudget - outlineUsed - 40);
  const scores = indexed.map((entry, idx) => {
    const titleHits = countKeywordHits(entry.lecture.title, tokens);
    let headingHits = 0;
    let bodyHits = 0;
    for (const block of entry.publicBlocks) {
      const hits = countKeywordHits(block.contentMd, tokens);
      if (isHeadingBlock(block)) headingHits += hits;
      else bodyHits += hits;
    }
    return 3 * titleHits + 2 * headingHits + bodyHits + 0.1 * ((idx + 1) / indexed.length);
  });

  const weightSum = scores.reduce((acc, s) => acc + (s + 1), 0);
  const minFloorPerLecture = Math.floor(remainingBudget / (indexed.length * 2));
  const distributable = Math.max(0, remainingBudget - minFloorPerLecture * indexed.length);

  const detailSections: string[] = [];
  const budgetedBlocks: Array<{ refId: string; lecture: Lecture; block: NoteBlock }> = [];
  let detailUsed = 0;

  for (let i = 0; i < indexed.length; i += 1) {
    const entry = indexed[i]!;
    const share = Math.floor(distributable * ((scores[i]! + 1) / Math.max(1, weightSum)));
    const lectureBudget = Math.max(
      200,
      Math.min(minFloorPerLecture + share, remainingBudget - detailUsed),
    );
    if (lectureBudget <= 0) break;

    const banner = formatLectureBanner(entry);
    const chosen = selectBudgetedBlocksForLecture(
      entry,
      tokens,
      Math.max(120, lectureBudget - banner.length - 4),
    );
    if (chosen.length === 0) continue;

    const lines = [banner];
    for (const block of chosen) {
      const line = formatPromptBlockLine(entry.refId, entry.lecture, block);
      if (detailUsed + line.length + 1 > remainingBudget && budgetedBlocks.length > 0) break;
      lines.push(line);
      detailUsed += line.length + 1;
      budgetedBlocks.push({ refId: entry.refId, lecture: entry.lecture, block });
    }
    detailUsed += banner.length + 2;
    detailSections.push(lines.join('\n'));
  }

  const promptText = [outlineLines.join('\n'), 'SELECTED COURSE NOTES:', detailSections.join('\n\n')]
    .filter((part) => part.trim().length > 0)
    .join('\n\n')
    .slice(0, charBudget);

  return {
    course,
    isLibraryScope,
    lectures: indexed,
    refToLecture,
    promptText,
    budgetedBlocks,
  };
}

export function buildCourseTutorMessages(params: Readonly<{
  context: BuiltCoursePromptContext;
  priorTurns: readonly CourseQaTurn[];
  question: string;
}>): TutorChatMessage[] {
  const { context, priorTurns, question } = params;
  const vocabBlock = formatCourseVocabulary(context.course.glossaryHint);
  const lectureList = context.lectures
    .map((entry) =>
      entry.courseTitle
        ? `- ${entry.refId}: ${entry.courseTitle} · ${entry.lecture.title}`
        : `- ${entry.refId}: ${entry.lecture.title}`,
    )
    .join('\n');

  const scopeIntro = context.isLibraryScope
    ? `You are Keyleaf, a concise, accurate multi-course academic assistant searching across all courses (${context.lectures.length} sessions with notes).`
    : `You are Keyleaf, a concise, accurate course-wide academic assistant for the course "${context.course.title}" (${context.lectures.length} sessions with notes).`;

  const systemPrompt = [
    scopeIntro,
    'Answer strictly using ONLY the provided course notes below. Never invent facts, lectures, or timestamps.',
    'Reply in the same language as the user question (natural Vietnamese with full diacritics or English).',
    'Preserve technical terms, LaTeX formulas ($...$ or $$...$$), code snippets, and GFM tables cleanly.',
    'Cite every key point inline using exact reference tags: [L2 04:14] when a timestamp is shown on the source note, or [L2] when no timestamp is shown.',
    'This is read-only course Q&A: never emit JSON patches or edit commands.',
    vocabBlock ? `Course vocabulary:\n${vocabBlock}` : '',
    `Indexed sessions:\n${lectureList}`,
    '',
    'COURSE NOTES:',
    context.promptText,
  ]
    .filter(Boolean)
    .join('\n');

  const messages: TutorChatMessage[] = [{ role: 'system', content: systemPrompt }];
  const recentHistory = priorTurns.slice(-MAX_PRIOR_TURNS);
  for (const turn of recentHistory) {
    messages.push({
      role: turn.role,
      content: turn.contentMd.slice(0, MAX_PRIOR_TURN_CHARS),
    });
  }
  messages.push({ role: 'user', content: question.trim() });
  return messages;
}

function findClosestPublicBlock(
  publicBlocks: readonly NoteBlock[],
  timestampMs: number | null,
): NoteBlock | null {
  if (publicBlocks.length === 0) return null;
  if (timestampMs === null) return publicBlocks[0] ?? null;

  let best: NoteBlock | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const block of publicBlocks) {
    const dist = Math.abs(block.audioStartMs - timestampMs);
    if (dist < bestDist) {
      bestDist = dist;
      best = block;
    }
  }
  if (best && bestDist <= 15_000) return best;
  return best ?? publicBlocks[0] ?? null;
}

const COURSE_CITATION_RE = /\[L(\d{1,4})(?:[ \t@·:,-]{1,3}(\d{1,2}:\d{2}(?::\d{2})?))?\]/g;

/**
 * Extracts cross-lecture citations from raw `[L2 04:14]` / `[L2]` markers and rewrites
 * inline markers in the rendered answer to human-readable `[Session 2 · 04:14]` labels.
 */
export function extractCourseAnswerCitations(
  rawAnswerMd: string,
  refToLecture: ReadonlyMap<string, IndexedCourseLecture>,
  options?: Readonly<{ includeCourseTitle?: boolean }>,
): { displayAnswerMd: string; citations: CourseQaCitation[] } {
  const citations: CourseQaCitation[] = [];
  const seenKeys = new Set<string>();
  const includeCourseTitle = options?.includeCourseTitle ?? false;

  const displayAnswerMd = rawAnswerMd.replace(
    COURSE_CITATION_RE,
    (fullMatch, rawIndex: string, rawStamp: string | undefined) => {
      const refId = `L${rawIndex}`;
      const entry = refToLecture.get(refId);
      if (!entry) {
        return fullMatch;
      }

      const parsedMs = rawStamp ? parseTimestampLabelMs(rawStamp) : null;
      const formattedStamp = parsedMs !== null ? formatCitationTimestamp(parsedMs) : null;
      const baseTitle =
        includeCourseTitle && entry.courseTitle
          ? `${entry.courseTitle} · ${entry.lecture.title}`
          : entry.lecture.title;
      const label = formattedStamp ? `${baseTitle} · ${formattedStamp}` : baseTitle;

      const matchedBlock = findClosestPublicBlock(entry.publicBlocks, parsedMs);
      const hasAudio = entry.lecture.durationMs > 0 || entry.lecture.audioPath.trim().length > 0;
      const resolvedAudioMs =
        parsedMs !== null
          ? parsedMs
          : hasAudio && matchedBlock
            ? matchedBlock.audioStartMs
            : null;

      const dedupeKey = `${entry.lecture.id}::${label}`;
      if (!seenKeys.has(dedupeKey) && citations.length < MAX_CITATIONS_PER_TURN) {
        seenKeys.add(dedupeKey);
        citations.push({
          key: `${entry.lecture.id}:${resolvedAudioMs ?? 'none'}:${matchedBlock?.id ?? label}`,
          lectureId: entry.lecture.id,
          lectureTitle: entry.lecture.title,
          ...(entry.courseTitle ? { courseTitle: entry.courseTitle } : {}),
          label,
          blockId: matchedBlock?.id ?? null,
          audioStartMs: resolvedAudioMs,
        });
      }

      return `[${label}]`;
    },
  );

  return { displayAnswerMd, citations };
}

/**
 * Builds valid synthetic NoteBlock context for Hosted Cloud read-only `askQuestion`
 * (Guardrail C2: valid `[A-Za-z0-9_-]+` IDs, strictly privacy-filtered, zero transcripts).
 */
export function buildHostedCourseRequestPayload(context: BuiltCoursePromptContext, question: string): {
  anchorLectureId: string;
  syntheticBlocks: NoteBlock[];
  scopedQuestion: string;
} {
  const anchorLecture = context.lectures[context.lectures.length - 1]!.lecture;
  const syntheticBlocks: NoteBlock[] = context.budgetedBlocks.map((item, idx) => ({
    ...item.block,
    id: `cqa_${item.refId}_${idx + 1}`,
    lectureId: anchorLecture.id,
    contentMd: `${formatPromptBlockLine(item.refId, item.lecture, item.block)}`,
  }));

  const lectureMap = context.lectures
    .map((entry) => `${entry.refId}=${entry.lecture.title}`)
    .join('; ');

  const scopedQuestion = [
    `[Course-wide read-only question across "${context.course.title}" (${lectureMap}).`,
    'Cite sources inline as [L1 04:14] or [L1]. Do not edit notes.]',
    question.trim(),
  ].join('\n');

  return {
    anchorLectureId: anchorLecture.id,
    syntheticBlocks,
    scopedQuestion,
  };
}

function makeCourseTurnId(prefix: 'u' | 'a', nowMs: number): string {
  return `cqa_${prefix}_${nowMs}_${Math.random().toString(36).slice(2, 6)}`;
}

export function buildEmptyCourseQaResult(params: Readonly<{
  courseId: string;
  priorTurns: readonly CourseQaTurn[];
  question: string;
  nowMs?: number;
}>): CourseQaResult {
  const now = params.nowMs ?? Date.now();
  const userTurn: CourseQaTurn = {
    id: makeCourseTurnId('u', now),
    courseId: params.courseId,
    role: 'user',
    contentMd: params.question.trim(),
    createdAt: now,
  };
  const assistantTurn: CourseQaTurn = {
    id: makeCourseTurnId('a', now + 1),
    courseId: params.courseId,
    role: 'assistant',
    contentMd: COURSE_QA_EMPTY_NOTES_REPLY,
    createdAt: now + 1,
    lecturesUsed: 0,
  };
  return {
    turns: [...params.priorTurns, userTurn, assistantTurn],
    emptyNotes: true,
  };
}

export async function runLiveCourseQaTurn(params: Readonly<{
  store: CourseQaStoreReader;
  aiClient: PcAiClientLike;
  courseId: string;
  question: string;
  priorTurns: readonly CourseQaTurn[];
  filterPublicBlocks?: PublicBlocksFilter;
  clock?: () => number;
}>): Promise<CourseQaResult> {
  const trimmedQuestion = params.question.trim();
  const now = (params.clock ?? Date.now)();
  if (!trimmedQuestion) {
    return { turns: params.priorTurns };
  }

  const context = buildCoursePromptContext({
    store: params.store,
    courseId: params.courseId,
    question: trimmedQuestion,
    filterPublicBlocks: params.filterPublicBlocks,
  });

  if (!context || context.lectures.length === 0) {
    return buildEmptyCourseQaResult({
      courseId: params.courseId,
      priorTurns: params.priorTurns,
      question: trimmedQuestion,
      nowMs: now,
    });
  }

  if (!params.aiClient.askLectureQuestion || !params.store.getInternalSettings) {
    throw new Error('Ask AI is not configured for course questions right now.');
  }

  const settings = params.store.getInternalSettings();
  const messages = buildCourseTutorMessages({
    context,
    priorTurns: params.priorTurns,
    question: trimmedQuestion,
  });

  publishCourseQaStreamState({ courseId: params.courseId, phase: 'thinking', text: '' });
  try {
    const res = await params.aiClient.askLectureQuestion(settings, messages, (ev) => {
      if (ev.phase === 'thinking') {
        publishCourseQaStreamState({ courseId: params.courseId, phase: 'thinking', text: '' });
      } else {
        publishCourseQaStreamState({
          courseId: params.courseId,
          phase: 'content',
          text: ev.text.trimStart(),
        });
      }
    });

    const cleaned = cleanTutorAnswer(res.answerMd);
    const { displayAnswerMd, citations } = extractCourseAnswerCitations(
      cleaned,
      context.refToLecture,
      { includeCourseTitle: context.isLibraryScope === true },
    );

    const endNow = (params.clock ?? Date.now)();
    const userTurn: CourseQaTurn = {
      id: makeCourseTurnId('u', now),
      courseId: params.courseId,
      role: 'user',
      contentMd: trimmedQuestion,
      createdAt: now,
    };
    const assistantTurn: CourseQaTurn = {
      id: makeCourseTurnId('a', endNow + 1),
      courseId: params.courseId,
      role: 'assistant',
      contentMd: displayAnswerMd || 'No answer returned.',
      createdAt: endNow + 1,
      citations,
      lecturesUsed: context.lectures.length,
    };
    return { turns: [...params.priorTurns, userTurn, assistantTurn] };
  } finally {
    publishCourseQaStreamState(null);
  }
}

/**
 * Deterministic multi-lecture mock runner for Demo mode, Vitest DOM tests, and Playwright E2E.
 * Enforces the exact same fail-closed `filterPrivateNotesForExport` privacy boundary as live mode.
 */
export function runMockCourseQaTurn(params: Readonly<{
  store: CourseQaStoreReader;
  courseId: string;
  question: string;
  priorTurns: readonly CourseQaTurn[];
  filterPublicBlocks?: PublicBlocksFilter;
  clock?: () => number;
}>): CourseQaResult {
  const trimmedQuestion = params.question.trim();
  const now = (params.clock ?? Date.now)();
  if (!trimmedQuestion) {
    return { turns: params.priorTurns };
  }

  const context = buildCoursePromptContext({
    store: params.store,
    courseId: params.courseId,
    question: trimmedQuestion,
    filterPublicBlocks: params.filterPublicBlocks,
  });

  if (!context || context.lectures.length === 0) {
    return buildEmptyCourseQaResult({
      courseId: params.courseId,
      priorTurns: params.priorTurns,
      question: trimmedQuestion,
      nowMs: now,
    });
  }

  const tokens = tokenizeQuery(trimmedQuestion);
  const scoredEntries: Array<{
    entry: IndexedCourseLecture;
    block: NoteBlock;
    score: number;
  }> = [];

  for (const entry of context.lectures) {
    const titleScore = countKeywordHits(entry.lecture.title, tokens) * 2;
    let bestBlock: NoteBlock | null = null;
    let bestScore = -1;
    for (const block of entry.publicBlocks) {
      const score = titleScore + countKeywordHits(block.contentMd, tokens);
      if (score > bestScore) {
        bestScore = score;
        bestBlock = block;
      }
    }
    if (bestBlock) {
      scoredEntries.push({ entry, block: bestBlock, score: bestScore });
    }
  }

  scoredEntries.sort((a, b) => b.score - a.score || a.entry.index - b.entry.index);
  const hasMatches = scoredEntries.some((item) => item.score > 0);
  const picked = hasMatches
    ? scoredEntries.filter((item) => item.score > 0).slice(0, 4)
    : scoredEntries.slice(0, 4);

  const lines = [
    `Across **${context.course.title}** (${context.lectures.length} ${context.lectures.length === 1 ? 'lecture' : 'lectures'}):`,
    '',
  ];

  for (const { entry, block } of picked) {
    const hasAudio = entry.lecture.durationMs > 0 || block.audioStartMs > 0;
    const tag = hasAudio
      ? `[${entry.refId} ${formatCitationTimestamp(block.audioStartMs)}]`
      : `[${entry.refId}]`;
    const snippet = stripInlineFormatting(block.contentMd).slice(0, 140).trim();
    lines.push(`- **${entry.lecture.title}**: ${snippet} ${tag}`);
  }

  const rawAnswer = lines.join('\n');
  const { displayAnswerMd, citations } = extractCourseAnswerCitations(
    rawAnswer,
    context.refToLecture,
    { includeCourseTitle: context.isLibraryScope === true },
  );

  const userTurn: CourseQaTurn = {
    id: makeCourseTurnId('u', now),
    courseId: params.courseId,
    role: 'user',
    contentMd: trimmedQuestion,
    createdAt: now,
  };
  const assistantTurn: CourseQaTurn = {
    id: makeCourseTurnId('a', now + 1),
    courseId: params.courseId,
    role: 'assistant',
    contentMd: displayAnswerMd,
    createdAt: now + 1,
    citations,
    lecturesUsed: context.lectures.length,
  };

  return {
    turns: [...params.priorTurns, userTurn, assistantTurn],
  };
}
