import {
  extractVisualTitle,
  getVisualBlockKind,
  stripInlineFormatting,
} from '../../shared/noteFormatting';
import { filterPrivateNotesForExport } from '../../shared/notePrivacy';
import { formatScreenCaptureStub, isScreenCaptureBlock } from '../../shared/screenCapturePayload';
import type { AiChatGroundedSource, AiChatScope } from '../aiChatTypes';
import { foldVietnameseText } from '../notebookStore';
import type { Course, Lecture, NoteBlock } from '../types';
import type {
  CourseQaStoreReader,
  IndexedCourseLecture,
  PublicBlocksFilter,
} from './pcCourseQa';
import { formatCitationTimestamp } from './pcTutorChat';

export const AI_CHAT_CHAR_BUDGET = 48_000;
const GLOBAL_INDEX_MAX_RATIO = 0.2;
const PASSAGE_SOFT_CHAR_LIMIT = 900;
const MAX_DIVERSITY_BREADTH_LECTURES = 12;
const MAX_VISUAL_INLINE_CHARS = 450;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const EXACT_WEIGHT = 1.0;
const FOLDED_WEIGHT = 0.65;
const EXACT_BIGRAM_BONUS = 2.0;
const FOLDED_BIGRAM_BONUS = 1.3;
const TITLE_FIELD_BOOST = 3.0;
const HEADING_FIELD_BOOST = 2.2;
const HIGH_SIGNAL_BLOCK_BOOST = 1.3;
const MMR_REPEAT_DECAY = 0.85;

// Single-codepoint character test: guaranteed O(1) per character, zero regex backtracking (S5852/S8786).
const WORD_CHAR_RE = /^[\p{L}\p{N}]$/u;

const STOP_WORDS: ReadonlySet<string> = new Set([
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

export interface TokenizedLayers {
  exactTokens: string[];
  foldedTokens: string[];
  exactBigrams: string[];
  foldedBigrams: string[];
}

export interface SectionPassage {
  id: string;
  lectureIndex: number;
  entry: IndexedCourseLecture;
  courseId: string;
  courseTitle: string;
  headingText: string;
  blocks: NoteBlock[];
  bodyText: string;
  renderedLines: string[];
  charLength: number;
  hasHighSignalBlock: boolean;
  exactTf: Map<string, number>;
  foldedTf: Map<string, number>;
  exactBigrams: Set<string>;
  foldedBigrams: Set<string>;
  headingExactSet: Set<string>;
  headingFoldedSet: Set<string>;
  titleExactSet: Set<string>;
  titleFoldedSet: Set<string>;
  docLen: number;
}

export interface AiChatRetrievalContext {
  scope: AiChatScope;
  scopeLabel: string;
  glossaryHint: string;
  lectures: readonly IndexedCourseLecture[];
  refToLecture: ReadonlyMap<string, IndexedCourseLecture>;
  globalIndexText: string;
  promptText: string;
  budgetedBlocks: ReadonlyArray<{ refId: string; lecture: Lecture; block: NoteBlock }>;
  groundedSources: readonly AiChatGroundedSource[];
  lecturesUsed: number;
}

/**
 * Strictly linear-time O(n) Unicode word tokenizer (no backtracking regexes).
 * Preserves NFC Vietnamese minimal pairs (e.g. "vi mô" vs "vĩ mô") in the exact layer
 * and produces diacritic-folded tokens in the folded layer, plus adjacent bigrams for both.
 */
export function tokenizeLinearBilingual(input: string): TokenizedLayers {
  if (!input) {
    return { exactTokens: [], foldedTokens: [], exactBigrams: [], foldedBigrams: [] };
  }
  const normalized = input.normalize('NFC').toLowerCase();
  const rawWords: string[] = [];
  let buf = '';

  for (const ch of normalized) {
    if (WORD_CHAR_RE.test(ch)) {
      buf += ch;
    } else if (buf.length > 0) {
      rawWords.push(buf);
      buf = '';
    }
  }
  if (buf.length > 0) {
    rawWords.push(buf);
  }

  const exactTokens: string[] = [];
  const foldedTokens: string[] = [];
  for (const word of rawWords) {
    if (word.length < 2) continue;
    const folded = foldVietnameseText(word);
    if (STOP_WORDS.has(word) || STOP_WORDS.has(folded)) continue;
    exactTokens.push(word);
    foldedTokens.push(folded);
  }

  const exactBigrams: string[] = [];
  const foldedBigrams: string[] = [];
  for (let i = 0; i < exactTokens.length - 1; i += 1) {
    exactBigrams.push(`${exactTokens[i]!} ${exactTokens[i + 1]!}`);
    foldedBigrams.push(`${foldedTokens[i]!} ${foldedTokens[i + 1]!}`);
  }

  return { exactTokens, foldedTokens, exactBigrams, foldedBigrams };
}

function isHeadingBlock(block: NoteBlock): boolean {
  return block.type === 'h1' || block.type === 'h2' || block.type === 'h3';
}

function isHighSignalStudyBlock(block: NoteBlock): boolean {
  if (block.type === 'math' || block.type === 'code') return true;
  if (block.type === 'callout') {
    return (
      block.calloutKind === 'definition' ||
      block.calloutKind === 'exam_tip' ||
      block.calloutKind === 'warning' ||
      block.calloutKind === 'note'
    );
  }
  return false;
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

function formatBlockBodyForPrompt(block: NoteBlock): string {
  if (isScreenCaptureBlock(block)) {
    return formatScreenCaptureStub(block);
  }
  const trimmed = block.contentMd.trim();
  const visualKind = getVisualBlockKind(block);
  if (visualKind !== null && trimmed.length > MAX_VISUAL_INLINE_CHARS) {
    const title = extractVisualTitle(visualKind, trimmed) || 'diagram';
    return `[Visual (${visualKind}): ${title}]`;
  }
  return trimmed;
}

export function formatRetrievalBlockLine(refId: string, lecture: Lecture, block: NoteBlock): string {
  const hasAudioClock = lecture.durationMs > 0 || block.audioStartMs > 0;
  const prefix = hasAudioClock
    ? `[${refId} @${formatCitationTimestamp(block.audioStartMs)}]`
    : `[${refId}]`;
  return `${prefix} (${block.type}) ${formatBlockBodyForPrompt(block)}`;
}

function formatLectureBanner(entry: IndexedCourseLecture): string {
  const titlePart = entry.courseTitle
    ? `${entry.courseTitle} · ${entry.lecture.title}`
    : entry.lecture.title;
  return `=== [${entry.refId}] ${titlePart} (${formatShortLectureDate(entry.lecture.startedAt)}) ===`;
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

function splitGlossaryHintLinear(rawHint: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i <= rawHint.length; i += 1) {
    const ch = i < rawHint.length ? rawHint[i] : '\n';
    if (ch === '\n' || ch === '\r' || ch === ',' || ch === ';') {
      const piece = rawHint.slice(start, i).trim();
      if (piece) out.push(piece);
      start = i + 1;
    }
  }
  return out;
}

function buildCompactGlobalIndex(
  entries: readonly IndexedCourseLecture[],
  maxChars: number,
): string {
  if (entries.length === 0) return '';
  const header = 'SYLLABUS INDEX (ALL LECTURES):';

  const buildLinesWithHeadingLimit = (maxHeadings: number, maxHeadingChars: number): string[] => {
    const lines: string[] = [header];
    for (const entry of entries) {
      const titlePart = entry.courseTitle
        ? `${entry.courseTitle} · ${entry.lecture.title}`
        : entry.lecture.title;
      const dateStr = formatShortLectureDate(entry.lecture.startedAt);
      const headings: string[] = [];
      if (maxHeadings > 0) {
        for (const block of entry.publicBlocks) {
          if (!isHeadingBlock(block)) continue;
          const clean = stripInlineFormatting(block.contentMd).slice(0, maxHeadingChars).trim();
          if (!clean) continue;
          headings.push(clean);
          if (headings.length >= maxHeadings) break;
        }
      }
      const suffix = headings.length > 0 ? ` - ${headings.join('; ')}` : '';
      lines.push(`[${entry.refId}] ${titlePart} (${dateStr})${suffix}`);
    }
    return lines;
  };

  // Try full 3-heading syllabus lines first; gracefully compact headings if needed so
  // EVERY lecture [L1..LN] stays guaranteed present inside the <= 20% budget.
  for (const [maxH, maxLen] of [
    [3, 56],
    [2, 42],
    [1, 32],
    [0, 0],
  ] as const) {
    const candidate = buildLinesWithHeadingLimit(maxH, maxLen).join('\n');
    if (candidate.length <= maxChars) {
      return candidate;
    }
  }

  // Ultra-compact fallback when 100+ lectures exist: still emit every [Li] + truncated title.
  const perLineCap = Math.max(24, Math.floor((maxChars - header.length - 4) / entries.length) - 1);
  const compact: string[] = [header];
  for (const entry of entries) {
    const label = `[${entry.refId}] ${entry.lecture.title}`.slice(0, perLineCap);
    compact.push(label);
  }
  return compact.join('\n').slice(0, maxChars);
}

function buildSectionPassages(
  entries: readonly IndexedCourseLecture[],
  courseById: ReadonlyMap<string, Course>,
): SectionPassage[] {
  const passages: SectionPassage[] = [];

  for (let lectureIndex = 0; lectureIndex < entries.length; lectureIndex += 1) {
    const entry = entries[lectureIndex]!;
    const courseTitle = entry.courseTitle ?? courseById.get(entry.lecture.courseId)?.title ?? '';
    const titleTokens = tokenizeLinearBilingual(`${courseTitle} ${entry.lecture.title}`);
    const titleExactSet = new Set(titleTokens.exactTokens);
    const titleFoldedSet = new Set(titleTokens.foldedTokens);

    let currentHeading = '';
    let currentBlocks: NoteBlock[] = [];
    let currentLines: string[] = [];
    let currentChars = 0;
    let partSeq = 0;

    const flush = () => {
      if (currentBlocks.length === 0) return;
      partSeq += 1;
      const bodyParts = currentBlocks.map((b) => formatBlockBodyForPrompt(b));
      const bodyText = bodyParts.join('\n');
      const fullTextForTokens = currentHeading ? `${currentHeading}\n${bodyText}` : bodyText;
      const layers = tokenizeLinearBilingual(fullTextForTokens);
      const headingLayers = tokenizeLinearBilingual(currentHeading);

      const exactTf = new Map<string, number>();
      for (const tok of layers.exactTokens) {
        exactTf.set(tok, (exactTf.get(tok) ?? 0) + 1);
      }
      const foldedTf = new Map<string, number>();
      for (const tok of layers.foldedTokens) {
        foldedTf.set(tok, (foldedTf.get(tok) ?? 0) + 1);
      }

      const hasHighSignalBlock = currentBlocks.some(isHighSignalStudyBlock);

      passages.push({
        id: `${entry.refId}_p${partSeq}`,
        lectureIndex,
        entry,
        courseId: entry.lecture.courseId,
        courseTitle,
        headingText: currentHeading,
        blocks: currentBlocks,
        bodyText,
        renderedLines: currentLines,
        charLength: currentChars,
        hasHighSignalBlock,
        exactTf,
        foldedTf,
        exactBigrams: new Set(layers.exactBigrams),
        foldedBigrams: new Set(layers.foldedBigrams),
        headingExactSet: new Set(headingLayers.exactTokens),
        headingFoldedSet: new Set(headingLayers.foldedTokens),
        titleExactSet,
        titleFoldedSet,
        docLen: Math.max(1, layers.exactTokens.length),
      });

      currentBlocks = [];
      currentLines = [];
      currentChars = 0;
    };

    for (const block of entry.publicBlocks) {
      const line = formatRetrievalBlockLine(entry.refId, entry.lecture, block);
      const lineLen = line.length + 1;

      if (isHeadingBlock(block)) {
        flush();
        currentHeading = stripInlineFormatting(block.contentMd).trim();
        currentBlocks.push(block);
        currentLines.push(line);
        currentChars = lineLen;
        continue;
      }

      if (currentBlocks.length > 0 && currentChars + lineLen > PASSAGE_SOFT_CHAR_LIMIT) {
        flush();
      }
      currentBlocks.push(block);
      currentLines.push(line);
      currentChars += lineLen;
    }

    flush();
  }

  return passages;
}

interface ScoredPassage {
  passage: SectionPassage;
  score: number;
  blockStartIndex: number;
}

function scorePassagesDualLayerBm25(
  passages: readonly SectionPassage[],
  query: string,
): ScoredPassage[] {
  const queryLayers = tokenizeLinearBilingual(query);
  const uniqueExactQuery = [...new Set(queryLayers.exactTokens)];
  const uniqueFoldedQuery = [...new Set(queryLayers.foldedTokens)];
  const uniqueExactBigrams = [...new Set(queryLayers.exactBigrams)];
  const uniqueFoldedBigrams = [...new Set(queryLayers.foldedBigrams)];

  const totalPassages = passages.length;
  if (totalPassages === 0) return [];

  const avgDocLen =
    passages.reduce((acc, p) => acc + p.docLen, 0) / Math.max(1, totalPassages);

  const exactDf = new Map<string, number>();
  const foldedDf = new Map<string, number>();
  const exactBigramDf = new Map<string, number>();
  const foldedBigramDf = new Map<string, number>();

  for (const p of passages) {
    for (const tok of p.exactTf.keys()) {
      exactDf.set(tok, (exactDf.get(tok) ?? 0) + 1);
    }
    for (const tok of p.foldedTf.keys()) {
      foldedDf.set(tok, (foldedDf.get(tok) ?? 0) + 1);
    }
    for (const bg of p.exactBigrams) {
      exactBigramDf.set(bg, (exactBigramDf.get(bg) ?? 0) + 1);
    }
    for (const bg of p.foldedBigrams) {
      foldedBigramDf.set(bg, (foldedBigramDf.get(bg) ?? 0) + 1);
    }
  }

  const idf = (df: number): number => Math.log(1 + totalPassages / (1 + df));

  const bm25Tf = (tf: number, docLen: number): number => {
    const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (docLen / Math.max(1, avgDocLen)));
    return (tf * (BM25_K1 + 1)) / Math.max(0.0001, denom);
  };

  return passages.map((passage, idx) => {
    let score = 0;

    // 1. Exact NFC layer (1.0x) — preserves Vietnamese diacritic minimal pairs (vi mô vs vĩ mô)
    for (const tok of uniqueExactQuery) {
      const tf = passage.exactTf.get(tok) ?? 0;
      const wIdf = idf(exactDf.get(tok) ?? 0);
      if (tf > 0) {
        let fieldMult = 1.0;
        if (passage.headingExactSet.has(tok)) fieldMult = Math.max(fieldMult, HEADING_FIELD_BOOST);
        score += EXACT_WEIGHT * wIdf * bm25Tf(tf, passage.docLen) * fieldMult;
      }
      if (passage.titleExactSet.has(tok)) {
        score += EXACT_WEIGHT * wIdf * TITLE_FIELD_BOOST;
      }
    }

    // 2. Diacritic-folded layer (0.65x) — matches unaccented Vietnamese queries
    for (const tok of uniqueFoldedQuery) {
      const tf = passage.foldedTf.get(tok) ?? 0;
      const wIdf = idf(foldedDf.get(tok) ?? 0);
      if (tf > 0) {
        let fieldMult = 1.0;
        if (passage.headingFoldedSet.has(tok)) fieldMult = Math.max(fieldMult, HEADING_FIELD_BOOST);
        score += FOLDED_WEIGHT * wIdf * bm25Tf(tf, passage.docLen) * fieldMult;
      }
      if (passage.titleFoldedSet.has(tok)) {
        score += FOLDED_WEIGHT * wIdf * TITLE_FIELD_BOOST;
      }
    }

    // 3. Adjacent bigram phrase boost (+2.0x exact, +1.3x folded)
    for (const bg of uniqueExactBigrams) {
      if (passage.exactBigrams.has(bg)) {
        score += EXACT_BIGRAM_BONUS * idf(exactBigramDf.get(bg) ?? 0);
      }
    }
    for (const bg of uniqueFoldedBigrams) {
      if (passage.foldedBigrams.has(bg)) {
        score += FOLDED_BIGRAM_BONUS * idf(foldedBigramDf.get(bg) ?? 0);
      }
    }

    // 4. High-signal study block boost (definition, exam_tip, math, code) when matched
    if (score > 0 && passage.hasHighSignalBlock) {
      score *= HIGH_SIGNAL_BLOCK_BOOST;
    }

    return { passage, score, blockStartIndex: idx };
  });
}

/**
 * 3-Stage Multi-Lecture Evidence Retrieval & Reranking Engine for Full-Page AI Chat.
 *
 * - Fail-closed privacy first (`filterPrivateNotesForExport` before chunking/IDF/glossary).
 * - Stage 1: Compact Global Syllabus Index (`<= 20%` budget) covering EVERY lecture L1..LN.
 * - Stage 2: Section-aware passage chunking + dual-layer BM25-lite IDF (NFC + folded + bigrams + field boosts).
 * - Stage 3: MMR-lite diversity-first round-robin (top passage from up to 12 distinct lectures before depth fill)
 *            with balanced overview round-robin fallback for holistic queries.
 */
export function buildAiChatRetrievalContext(params: Readonly<{
  store: CourseQaStoreReader;
  scope: AiChatScope;
  question: string;
  charBudget?: number;
  filterPublicBlocks?: PublicBlocksFilter;
}>): AiChatRetrievalContext | null {
  const {
    store,
    scope,
    question,
    charBudget = AI_CHAT_CHAR_BUDGET,
    filterPublicBlocks = filterPrivateNotesForExport,
  } = params;

  if (scope.kind === 'general') {
    return null;
  }

  const allCourses = store.getCourses();
  const courseById = new Map<string, Course>();
  for (const c of allCourses) {
    courseById.set(c.id, c);
  }

  let scopeLabel = 'All courses';
  let candidateLectures: Lecture[];

  if (scope.kind === 'library') {
    candidateLectures = store.getLectures().filter((l) => courseById.has(l.courseId));
  } else if (scope.kind === 'course') {
    const course = courseById.get(scope.courseId);
    if (!course) return null;
    scopeLabel = course.title;
    candidateLectures = store.getLectures().filter((l) => l.courseId === scope.courseId);
  } else {
    const course = courseById.get(scope.courseId);
    const lecture = store
      .getLectures()
      .find((l) => l.id === scope.lectureId && l.courseId === scope.courseId);
    if (!course || !lecture) return null;
    scopeLabel = `${course.title} · ${lecture.title}`;
    candidateLectures = [lecture];
  }

  const sortedLectures = [...candidateLectures].sort(
    (a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id),
  );

  // Fail-closed privacy filtering BEFORE indexing, chunking, or glossary aggregation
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
      courseTitle: courseById.get(lecture.courseId)?.title,
      publicBlocks,
    };
    indexed.push(entry);
    refToLecture.set(refId, entry);
    nextIdx += 1;
  }

  // Guardrail S3: strictly aggregate glossary terms ONLY from courses with >= 1 public block
  const glossaryParts: string[] = [];
  const seenGlossary = new Set<string>();
  for (const c of allCourses) {
    if (!activeCourseIdsWithPublicNotes.has(c.id)) continue;
    const hint = c.glossaryHint.trim();
    if (!hint) continue;
    for (const piece of splitGlossaryHintLinear(hint)) {
      const key = piece.toLowerCase();
      if (seenGlossary.has(key)) continue;
      seenGlossary.add(key);
      glossaryParts.push(piece);
    }
  }
  const glossaryHint = glossaryParts.join(', ');

  if (indexed.length === 0) {
    return {
      scope,
      scopeLabel,
      glossaryHint: '',
      lectures: [],
      refToLecture,
      globalIndexText: '',
      promptText: '',
      budgetedBlocks: [],
      groundedSources: [],
      lecturesUsed: 0,
    };
  }

  // Stage 1: Compact global syllabus index (<= 20% of budget) covering EVERY lecture L1..LN
  const indexBudget = Math.floor(charBudget * GLOBAL_INDEX_MAX_RATIO);
  const globalIndexText = buildCompactGlobalIndex(indexed, indexBudget);

  // Stage 2: Section-aware passage chunking + dual-layer BM25-lite reranker
  const passages = buildSectionPassages(indexed, courseById);
  const scored = scorePassagesDualLayerBm25(passages, question);
  const hasTargetedHits = scored.some((item) => item.score > 0);

  // Check if everything fits inside budget cleanly while still retaining Stage 1 global index
  const detailOverhead = globalIndexText.length + 40;
  const remainingBudget = Math.max(1_000, charBudget - detailOverhead);
  const totalPassageChars =
    passages.reduce((acc, p) => acc + p.charLength, 0) +
    indexed.reduce((acc, entry) => acc + formatLectureBanner(entry).length + 4, 0);

  const selectedPassages: SectionPassage[] = [];
  const selectedIds = new Set<string>();
  const countByLecture = new Map<string, number>();

  if (totalPassageChars <= remainingBudget) {
    for (const p of passages) {
      selectedPassages.push(p);
      selectedIds.add(p.id);
      countByLecture.set(p.entry.lecture.id, (countByLecture.get(p.entry.lecture.id) ?? 0) + 1);
    }
  } else {
    let usedChars = 0;
    const bannerChargedFor = new Set<string>();

    const tryPick = (p: SectionPassage): boolean => {
      if (selectedIds.has(p.id)) return false;
      const bannerCost = bannerChargedFor.has(p.entry.lecture.id)
        ? 0
        : formatLectureBanner(p.entry).length + 3;
      const cost = bannerCost + p.charLength;
      if (usedChars + cost > remainingBudget && selectedPassages.length > 0) {
        return false;
      }
      selectedIds.add(p.id);
      selectedPassages.push(p);
      bannerChargedFor.add(p.entry.lecture.id);
      usedChars += cost;
      countByLecture.set(p.entry.lecture.id, (countByLecture.get(p.entry.lecture.id) ?? 0) + 1);
      return true;
    };

    if (hasTargetedHits) {
      // Stage 3A (Breadth First): #1 highest-scoring passage from up to 12 distinct matching lectures
      const bestByLecture = new Map<string, ScoredPassage>();
      for (const item of scored) {
        if (item.score <= 0) continue;
        const lecId = item.passage.entry.lecture.id;
        const prev = bestByLecture.get(lecId);
        if (
          !prev ||
          item.score > prev.score ||
          (item.score === prev.score && item.blockStartIndex < prev.blockStartIndex)
        ) {
          bestByLecture.set(lecId, item);
        }
      }

      const distinctLectureLeaders = [...bestByLecture.values()]
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return b.passage.entry.lecture.startedAt - a.passage.entry.lecture.startedAt;
        })
        .slice(0, MAX_DIVERSITY_BREADTH_LECTURES);

      for (const leader of distinctLectureLeaders) {
        tryPick(leader.passage);
      }

      // Stage 3B (Depth Fill with MMR-lite decay): fill remaining budget across matching passages
      const remainingMatching = scored.filter(
        (item) => item.score > 0 && !selectedIds.has(item.passage.id),
      );
      while (remainingMatching.length > 0 && usedChars < remainingBudget) {
        let bestIdx = -1;
        let bestEffectiveScore = -1;
        for (let i = 0; i < remainingMatching.length; i += 1) {
          const cand = remainingMatching[i]!;
          const repeats = countByLecture.get(cand.passage.entry.lecture.id) ?? 0;
          const eff = cand.score * Math.pow(MMR_REPEAT_DECAY, repeats);
          if (eff > bestEffectiveScore) {
            bestEffectiveScore = eff;
            bestIdx = i;
          }
        }
        if (bestIdx === -1) break;
        const chosen = remainingMatching.splice(bestIdx, 1)[0]!;
        if (!tryPick(chosen.passage)) {
          // Try smaller remaining passages if this one did not fit
          continue;
        }
      }
    } else {
      // Broad Overview Fallback: balanced round-robin across ALL lectures (newest first, high-signal priority)
      const queuesByLecture: SectionPassage[][] = [...indexed]
        .reverse()
        .map((entry) => {
          const lecPassages = passages.filter((p) => p.entry.lecture.id === entry.lecture.id);
          return [...lecPassages].sort((a, b) => {
            const aPriority = (a.headingText ? 2 : 0) + (a.hasHighSignalBlock ? 1 : 0);
            const bPriority = (b.headingText ? 2 : 0) + (b.hasHighSignalBlock ? 1 : 0);
            return bPriority - aPriority;
          });
        });

      let roundProgressed = true;
      while (roundProgressed && usedChars < remainingBudget) {
        roundProgressed = false;
        for (const queue of queuesByLecture) {
          while (queue.length > 0) {
            const next = queue.shift()!;
            if (tryPick(next)) {
              roundProgressed = true;
              break;
            }
          }
          if (usedChars >= remainingBudget) break;
        }
      }
    }
  }

  // Group selected passages back by lecture in chronological order, preserving original block order
  const selectedOrderMap = new Map<string, number>();
  for (let i = 0; i < passages.length; i += 1) {
    selectedOrderMap.set(passages[i]!.id, i);
  }
  const byLectureId = new Map<string, SectionPassage[]>();
  for (const p of selectedPassages) {
    const list = byLectureId.get(p.entry.lecture.id) ?? [];
    list.push(p);
    byLectureId.set(p.entry.lecture.id, list);
  }

  const detailSections: string[] = [];
  const budgetedBlocks: Array<{ refId: string; lecture: Lecture; block: NoteBlock }> = [];
  const groundedSources: AiChatGroundedSource[] = [];

  for (const entry of indexed) {
    const lecPassages = byLectureId.get(entry.lecture.id);
    if (!lecPassages || lecPassages.length === 0) continue;
    lecPassages.sort(
      (a, b) => (selectedOrderMap.get(a.id) ?? 0) - (selectedOrderMap.get(b.id) ?? 0),
    );
    const lines = [formatLectureBanner(entry)];
    for (const p of lecPassages) {
      lines.push(...p.renderedLines);
      for (const block of p.blocks) {
        budgetedBlocks.push({ refId: entry.refId, lecture: entry.lecture, block });
      }
    }
    detailSections.push(lines.join('\n'));
    groundedSources.push({
      courseId: entry.lecture.courseId,
      courseTitle: entry.courseTitle ?? courseById.get(entry.lecture.courseId)?.title ?? '',
      lectureId: entry.lecture.id,
      lectureTitle: entry.lecture.title,
      matchedPassages: lecPassages.length,
    });
  }

  // Sort groundedSources by matchedPassages DESC, then most recent lecture first
  const lectureScoreMap = new Map<string, number>();
  for (const item of scored) {
    const id = item.passage.entry.lecture.id;
    const prev = lectureScoreMap.get(id) ?? 0;
    if (item.score > prev) lectureScoreMap.set(id, item.score);
  }
  groundedSources.sort((a, b) => {
    const scoreDiff = (lectureScoreMap.get(b.lectureId) ?? 0) - (lectureScoreMap.get(a.lectureId) ?? 0);
    if (Math.abs(scoreDiff) > 0.0001) return scoreDiff;
    return b.matchedPassages - a.matchedPassages;
  });

  const promptText = [globalIndexText, 'SELECTED EVIDENCE:', detailSections.join('\n\n')]
    .filter((part) => part.trim().length > 0)
    .join('\n\n')
    .slice(0, charBudget);

  return {
    scope,
    scopeLabel,
    glossaryHint,
    lectures: indexed,
    refToLecture,
    globalIndexText,
    promptText,
    budgetedBlocks,
    groundedSources,
    lecturesUsed: groundedSources.length,
  };
}
