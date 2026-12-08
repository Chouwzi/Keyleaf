import type { NoteBlock } from '../../bridge-client/types';

/**
 * Study helpers shared by the review screens. Everything here is pure and
 * derived from the saved notes, so the same lecture always yields the same
 * prompts, cards, and practice sets without extra storage.
 */

export const MIN_STUDY_CARDS = 5;
export const MAX_STUDY_CARDS = 12;
export const MAX_RECALL_PROMPTS = 24;
export const MAX_PRACTICE_QUESTIONS = 10;
export const MAX_CARD_FRONT_CHARS = 220;
export const MAX_CARD_BACK_CHARS = 700;
/** A heading section shorter than this is folded into the previous section. */
const MIN_SECTION_CHARS = 24;
const MAX_SECTION_SUMMARY_LINES = 5;

export type StudyReviewGrade = 'again' | 'hard' | 'good' | 'easy';

export interface RecallPrompt {
  id: string;
  sectionTitle: string;
  /** Question shown while the answer stays covered. */
  prompt: string;
  /** Plain-text answer revealed on demand. */
  answer: string;
  startMs: number;
  blockIds: string[];
}

export interface StudyCard {
  id: string;
  lectureId: string;
  front: string;
  back: string;
  startMs: number;
  tags: string[];
}

export interface PracticeQuestion {
  id: string;
  prompt: string;
  answer: string;
  /** Ordered nudges; each reveal gets the learner closer without spoiling it. */
  hints: string[];
  startMs: number;
  keywords: string[];
}

export interface StudySection {
  title: string;
  startMs: number;
  blocks: NoteBlock[];
}

const HEADING_TYPES: ReadonlySet<NoteBlock['type']> = new Set(['h1', 'h2', 'h3']);

const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Diacritic-insensitive, punctuation-light form used for answer matching. */
export function foldForMatch(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (ch) => (ch === 'đ' ? 'd' : 'D'))
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Turns note markup into one readable line without losing Vietnamese text. */
export function toPlainLine(markdown: string): string {
  return markdown
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^[\]\n]+)\]\(([^)\n]+)\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\$+/g, '')
    .replace(/[#>*_~`|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(value: string, maxChars: number): string {
  const text = value.trim();
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}\u2026`;
}

function summarizeBlocks(blocks: readonly NoteBlock[]): string {
  const lines: string[] = [];
  for (const block of blocks) {
    const plain = toPlainLine(block.contentMd);
    if (!plain) continue;
    if (block.type === 'bullet' || block.type === 'numbered') {
      for (const part of block.contentMd.split('\n')) {
        const bullet = toPlainLine(part);
        if (bullet) lines.push(bullet);
      }
      continue;
    }
    lines.push(plain);
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const key = foldForMatch(line);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(line);
    if (unique.length >= MAX_SECTION_SUMMARY_LINES) break;
  }
  return unique.join(' ');
}

function meaningfulBlocks(blocks: readonly NoteBlock[]): NoteBlock[] {
  return blocks.filter(
    (block) =>
      block.status !== 'retracted' &&
      block.type !== 'divider' &&
      block.type !== 'audio_bookmark' &&
      toPlainLine(block.contentMd).length > 0,
  );
}

/**
 * Splits a lecture into heading sections. Content that appears before the
 * first heading becomes an untitled opening section so nothing is dropped.
 */
export function splitIntoSections(blocks: readonly NoteBlock[]): StudySection[] {
  const active = meaningfulBlocks(blocks);
  const sections: StudySection[] = [];
  let current: StudySection | null = null;

  for (const block of active) {
    if (HEADING_TYPES.has(block.type)) {
      const title = toPlainLine(block.contentMd) || 'Overview';
      if (current && current.blocks.length === 0 && current.title === 'Overview') {
        // The lecture opens with a heading; keep that heading as the title.
        current.title = title;
        current.startMs = block.audioStartMs;
        continue;
      }
      current = { title, startMs: block.audioStartMs, blocks: [] };
      sections.push(current);
      continue;
    }
    if (!current) {
      current = { title: 'Overview', startMs: block.audioStartMs, blocks: [] };
      sections.push(current);
    }
    current.blocks.push(block);
  }

  // Fold slivers into the preceding section so prompts never look truncated.
  const merged: StudySection[] = [];
  for (const section of sections) {
    const size = toPlainLine(section.blocks.map((b) => b.contentMd).join(' ')).length;
    if (size < MIN_SECTION_CHARS && merged.length > 0) {
      const previous = merged[merged.length - 1]!;
      previous.blocks.push(...section.blocks);
      continue;
    }
    merged.push({ ...section, blocks: [...section.blocks] });
  }

  return merged.filter((section) => section.blocks.length > 0 || section.title !== 'Overview');
}

export function buildRecallPrompts(blocks: readonly NoteBlock[]): RecallPrompt[] {
  const prompts: RecallPrompt[] = [];
  for (const section of splitIntoSections(blocks)) {
    const answer = summarizeBlocks(section.blocks);
    if (!answer) continue;
    prompts.push({
      id: `recall_${prompts.length}_${section.startMs}`,
      sectionTitle: section.title,
      prompt: `Can you still explain "${section.title}" from memory?`,
      answer,
      startMs: section.startMs,
      blockIds: section.blocks.map((block) => block.id),
    });
    if (prompts.length >= MAX_RECALL_PROMPTS) break;
  }
  return prompts;
}

function firstSentence(text: string, maxChars: number): string {
  const plain = toPlainLine(text);
  if (!plain) return '';
  const sentenceEnd = plain.search(/[.!?]\s/);
  const sentence = sentenceEnd > 40 ? plain.slice(0, sentenceEnd + 1) : plain;
  return clip(sentence, maxChars);
}

function definitionSubject(block: NoteBlock): string | null {
  const plain = toPlainLine(block.contentMd);
  const match = plain.match(/^(.{3,90}?)\s+(?:is|are|là|la)\s+(.+)$/i);
  if (!match) return null;
  const subject = match[1]!.trim();
  if (!subject || subject.split(' ').length > 10) return null;
  return subject;
}

/**
 * Builds a compact deck: at most 12 cards, and never more than one card per
 * note block, so a long lecture cannot flood the learner with fragments.
 */
export function buildStudyCards(
  lectureId: string,
  blocks: readonly NoteBlock[],
): StudyCard[] {
  const active = meaningfulBlocks(blocks);
  const cards: StudyCard[] = [];
  const usedSources = new Set<string>();

  const push = (block: NoteBlock, front: string, back: string, tag: string) => {
    if (cards.length >= MAX_STUDY_CARDS) return;
    const cleanFront = clip(toPlainLine(front), MAX_CARD_FRONT_CHARS);
    const cleanBack = clip(back, MAX_CARD_BACK_CHARS);
    if (!cleanFront || !cleanBack) return;
    if (cards.some((card) => foldForMatch(card.front) === foldForMatch(cleanFront))) return;
    cards.push({
      id: `card_${lectureId}_${cards.length + 1}`,
      lectureId,
      front: cleanFront,
      back: cleanBack,
      startMs: Math.max(0, block.audioStartMs),
      tags: [tag],
    });
  };

  const sectionOf = (blockId: string): StudySection | undefined =>
    splitIntoSections(blocks).find((section) =>
      section.blocks.some((block) => block.id === blockId),
    );

  // 1. One card per heading: the section's core idea.
  for (const section of splitIntoSections(blocks)) {
    if (cards.length >= MAX_STUDY_CARDS) break;
    const answer = summarizeBlocks(section.blocks);
    if (!answer) continue;
    const anchor = section.blocks[0];
    if (!anchor) continue;
    usedSources.add(anchor.id);
    push(anchor, `Explain the main idea of "${section.title}".`, answer, 'concept');
  }

  // 2. Definitions and formulas carry the "essence" of a lecture.
  for (const block of active) {
    if (cards.length >= MAX_STUDY_CARDS) break;
    if (usedSources.has(block.id)) continue;
    if (block.type === 'callout' && block.calloutKind === 'definition') {
      const subject = definitionSubject(block);
      usedSources.add(block.id);
      push(
        block,
        subject ? `Define ${subject}.` : 'State the key definition from this session.',
        toPlainLine(block.contentMd),
        'definition',
      );
      continue;
    }
    if (block.type === 'math') {
      usedSources.add(block.id);
      push(
        block,
        'Reproduce the key formula from this session and say what each part means.',
        toPlainLine(block.contentMd),
        'formula',
      );
      continue;
    }
    if (block.type === 'callout' && block.calloutKind === 'exam_tip') {
      usedSources.add(block.id);
      push(block, 'What is the exam tip for this session?', toPlainLine(block.contentMd), 'exam');
    }
  }

  // 3. Fill with worked examples and concrete statements.
  for (const block of active) {
    if (cards.length >= MAX_STUDY_CARDS) break;
    if (usedSources.has(block.id)) continue;
    const plain = toPlainLine(block.contentMd);
    if (plain.length < 24) continue;
    const section = sectionOf(block.id);
    usedSources.add(block.id);
    push(
      block,
      section
        ? `Give an example or detail that supports "${section.title}".`
        : 'Give a concrete example from this session.',
      plain,
      'example',
    );
  }

  // 4. Guarantee the promised minimum using the opening material.
  for (const block of active) {
    if (cards.length >= MIN_STUDY_CARDS) break;
    const plain = toPlainLine(block.contentMd);
    if (plain.length < 12) continue;
    push(
      block,
      sectionOf(block.id)
        ? `What did the session say about "${sectionOf(block.id)!.title}"?`
        : 'What is the first idea covered in this session?',
      plain,
      'recall',
    );
  }

  return cards.slice(0, MAX_STUDY_CARDS);
}

/**
 * Builds practice questions with progressive hints. The first hint points at
 * where to look, the second narrows the idea, and only then is the answer
 * available, so a wrong attempt never jumps straight to the solution.
 */
export function buildPracticeQuestions(
  cards: readonly StudyCard[],
  blocks: readonly NoteBlock[],
): PracticeQuestion[] {
  const questions: PracticeQuestion[] = [];
  const sections = splitIntoSections(blocks);

  for (const card of cards) {
    if (questions.length >= MAX_PRACTICE_QUESTIONS) break;
    const section = sections.find((candidate) =>
      candidate.blocks.some((block) => Math.abs(block.audioStartMs - card.startMs) < 1_000),
    );
    const place = section ? `the "${section.title}" section` : 'this session';
    const stamp = formatStudyTimestamp(card.startMs);
    const answerLine = firstSentence(card.back, MAX_CARD_BACK_CHARS);
    if (!answerLine) continue;

    const hints = [
      `Listen again around ${stamp} and look at ${place}.`,
      `Start from "${clip(card.front, 90)}" and say it in your own words before checking.`,
    ];

    questions.push({
      id: `practice_${card.id}`,
      prompt: card.front,
      answer: answerLine,
      hints,
      startMs: card.startMs,
      keywords: foldForMatch(answerLine)
        .split(' ')
        .filter((word) => word.length >= 4)
        .slice(0, 8),
    });
  }

  return questions;
}

/** A card suggestion produced elsewhere (for example by the assistant). */
export interface StudyCardSeed {
  front: string;
  back: string;
  startMs: number;
  tag: string;
}

/**
 * Turns card suggestions into deck entries. Duplicates and empty suggestions
 * are dropped, and the deck is capped so one long session cannot flood it.
 */
export function buildStudyCardsFromSeeds(
  lectureId: string,
  seeds: readonly StudyCardSeed[],
): StudyCard[] {
  const cards: StudyCard[] = [];
  for (const seed of seeds) {
    if (cards.length >= MAX_STUDY_CARDS) break;
    const front = clip(toPlainLine(seed.front), MAX_CARD_FRONT_CHARS);
    const back = clip(seed.back, MAX_CARD_BACK_CHARS);
    if (!front || !back) continue;
    if (cards.some((card) => foldForMatch(card.front) === foldForMatch(front))) continue;
    cards.push({
      id: `card_${lectureId}_${cards.length + 1}`,
      lectureId,
      front,
      back,
      startMs: Number.isFinite(seed.startMs) ? Math.max(0, Math.floor(seed.startMs)) : 0,
      tags: [seed.tag || 'concept'],
    });
  }
  return cards;
}

export function formatStudyTimestamp(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export interface AnswerCheck {
  correct: boolean;
  /** How many hint steps the learner should see before the solution. */
  revealedHints: number;
  /** True once the full answer may be shown. */
  showAnswer: boolean;
}

/**
 * Grades a typed attempt. A near miss reveals the next hint instead of the
 * solution; only an empty or clearly unrelated attempt walks the hint chain.
 */
export function checkPracticeAnswer(
  question: PracticeQuestion,
  attempt: string,
): AnswerCheck {
  const normalizedAttempt = foldForMatch(attempt);
  const normalizedAnswer = foldForMatch(question.answer);
  if (!normalizedAttempt) {
    return { correct: false, revealedHints: 1, showAnswer: false };
  }
  const attemptWords = new Set(normalizedAttempt.split(' ').filter(Boolean));
  const answerWords = normalizedAnswer.split(' ').filter((word) => word.length >= 3);
  const hitWords = answerWords.filter((word) => attemptWords.has(word));
  const coverage = answerWords.length > 0 ? hitWords.length / answerWords.length : 0;
  const correct = coverage >= 0.5 || normalizedAttempt === normalizedAnswer;
  if (correct) {
    return { correct: true, revealedHints: question.hints.length, showAnswer: true };
  }
  const revealedHints = Math.min(question.hints.length, coverage > 0.2 ? 2 : 1);
  return { correct: false, revealedHints, showAnswer: false };
}

/** Days until the next review, from a simple expanding interval schedule. */
export function nextReviewIntervalDays(
  grade: StudyReviewGrade,
  previousRepetitions: number,
): number {
  if (grade === 'again') return 0;
  const base = grade === 'hard' ? 1 : grade === 'good' ? 2 : 3;
  const repetitions = Math.max(0, previousRepetitions);
  return Math.min(120, base * Math.pow(2, Math.min(repetitions, 5)));
}

export function isReviewDue(nextReviewAt: number | null, now: number): boolean {
  if (nextReviewAt === null) return true;
  return nextReviewAt <= now;
}

/** Escapes one Anki tab-separated field. */
function escapeAnkiField(value: string): string {
  return value.replace(/\t/g, ' ').replace(/\r?\n/g, '<br>').trim();
}

/**
 * Produces Anki's plain-text import format: tab separated, HTML disabled, and
 * a tags column that carries the timestamps so cards stay tied to the audio.
 */
export function toAnkiText(
  cards: readonly StudyCard[],
  lectureTitle: string,
): string {
  const courseTag = escapeAnkiField(lectureTitle)
    .toLowerCase()
    .replace(/[^a-z0-9\u00C0-\u024f]+/gi, '-')
    .replace(/^-+|-+$/g, '') || 'keyleaf';
  const lines = ['#separator:tab', '#html:false', '#tags column:3'];
  for (const card of cards) {
    const timestamp = formatStudyTimestamp(card.startMs);
    // The timestamp joins the back field with the same <br> used for line
    // breaks; a raw newline would split one card across two import rows.
    const back = `${escapeAnkiField(card.back)}<br>[${timestamp}]`;
    lines.push(
      `${escapeAnkiField(card.front)}\t${back}\t${courseTag} ${card.tags.join(' ')}`.trimEnd(),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** Citation label used by course-wide answers: `[Lecture title • mm:ss]`. */
export function formatCourseCitationLabel(
  lectureTitle: string,
  ms: number,
): string {
  const title = toPlainLine(lectureTitle) || 'Untitled session';
  return `[${title} \u2022 ${formatStudyTimestamp(ms)}]`;
}
