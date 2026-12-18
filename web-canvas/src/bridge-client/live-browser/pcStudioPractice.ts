import {
  getNoteLanguageOption,
  normalizeNoteLanguage,
  type NoteLanguage,
} from '../../shared/noteLanguage';
import type {
  QuizDifficulty,
  StudioFlashcardDeck,
  StudioScopeKind,
} from '../../shared/studioArtifactTypes';
import {
  buildDeterministicFlashcardDeck,
  buildDeterministicQuizSet,
  DEFAULT_FLASHCARD_COUNT,
  DEFAULT_QUIZ_COUNT,
  parseAiFlashcardDeckJson,
  parseAiQuizSetJson,
  type PracticeLectureInput,
} from '../../shared/studioPracticeEngine';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type {
  StudioFlashcardGenerateResult,
  StudioQuizGenerateResult,
} from '../studioArtifactBridge';
import type { PcAiClientLike } from './pcAiPipeline';
import type { CourseQaStoreReader, PublicBlocksFilter } from './pcCourseQa';
import type { TutorChatMessage } from './pcTutorChat';
import {
  buildPrefixedStudioLectureId,
  buildStudioSourceContext,
  extractPrivacyInfo,
  requestStudioStructuredJson,
  type StudioSourceContext,
} from './studioSourceContext';

/**
 * Practice & Recall Studio generation behind the single fail-closed privacy boundary
 * (`buildStudioSourceContext` -> `filterPrivateNotesForExport`). Hosted Cloud mode
 * routes through `HostedSynthesisBridge` with an `ENTITY_ID_REGEX`-valid synthetic
 * lecture id (`studio_quiz_*` / `studio_fc_*`); BYOK always hydrates secrets first
 * and never sends `max_tokens`. Every AI path degrades cleanly to the deterministic
 * offline generators (0 network calls).
 */

function buildLanguageInstruction(language?: NoteLanguage): string {
  const normalized = normalizeNoteLanguage(language);
  if (normalized === 'auto') {
    return 'Write all questions, answers, and flashcards in the primary language of the notes (natural Vietnamese with full diacritics, or English), preserving technical terms.';
  }
  const opt = getNoteLanguageOption(normalized);
  return `Write all questions, answers, and flashcards in ${opt.englishName}, preserving technical terms and proper names.`;
}

function toPracticeLectures(context: StudioSourceContext): PracticeLectureInput[] {
  return context.lectures.map((entry) => ({
    refId: entry.refId,
    lectureId: entry.lecture.id,
    lectureTitle: entry.lecture.title,
    durationMs: entry.lecture.durationMs,
    publicBlocks: entry.publicBlocks,
  }));
}

export function buildQuizMessages(
  context: StudioSourceContext,
  options?: Readonly<{
    difficulty?: QuizDifficulty;
    questionCount?: number;
    language?: NoteLanguage;
  }>,
): TutorChatMessage[] {
  const difficulty = options?.difficulty ?? 'standard';
  const count = Math.max(1, Math.min(20, Math.round(options?.questionCount ?? DEFAULT_QUIZ_COUNT)));

  let difficultyGuidance =
    'DIFFICULTY: Standard. Mix conceptual comprehension, application, and careful reading of details.';
  if (difficulty === 'core') {
    difficultyGuidance =
      'DIFFICULTY: Core. Focus on foundational definitions, primary concepts, and clear factual recall.';
  } else if (difficulty === 'challenge') {
    difficultyGuidance =
      'DIFFICULTY: Challenge. Focus on edge cases, comparisons, warnings, formulas, and common pitfalls in the notes.';
  }

  const system = [
    'You are Keyleaf Practice & Recall Studio Quiz designer.',
    `Generate exactly ${count} grounded study questions strictly from the PUBLIC NOTES below.`,
    difficultyGuidance,
    buildLanguageInstruction(options?.language),
    'RULES:',
    '1. Mix kinds across "mcq" (~50%), "true_false" (~25%), and "short_answer" (~25%).',
    '2. Every "mcq" MUST have exactly 4 distinct plausible options and an exact 0-based "correctIndex".',
    '3. Every "true_false" MUST have options ["True","False"] (or localized equivalent) and "correctIndex" 0 or 1.',
    '4. Every question MUST include "modelAnswerMd", concise "explanationMd", "topicHeading", "lectureRef" (e.g. "L1"), and "timestamp" ("mm:ss" if shown in notes, else null).',
    '5. Keep inline math in $...$ syntax. Use ONLY facts present in PUBLIC NOTES; never invent content.',
    'Output ONLY one valid JSON object with exact shape:',
    '{"title":"string","questions":[{"kind":"mcq|true_false|short_answer","promptMd":"string","options":["string"],"correctIndex":0,"modelAnswerMd":"string","explanationMd":"string","topicHeading":"string","lectureRef":"L1","timestamp":"mm:ss|null"}]}',
    '',
    context.canonicalContextPrefix,
  ].join('\n');

  const user = `Create a ${difficulty} practice quiz with ${count} questions for "${context.scopeTitle}". Return strict JSON only.`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

export function buildFlashcardMessages(
  context: StudioSourceContext,
  options?: Readonly<{
    cardCount?: number;
    language?: NoteLanguage;
  }>,
): TutorChatMessage[] {
  const count = Math.max(
    1,
    Math.min(40, Math.round(options?.cardCount ?? DEFAULT_FLASHCARD_COUNT)),
  );

  const system = [
    'You are Keyleaf Practice & Recall Studio Flashcard designer.',
    `Generate up to ${count} high-signal spaced-repetition flashcards strictly from the PUBLIC NOTES below.`,
    buildLanguageInstruction(options?.language),
    'RULES:',
    '1. Each card tests ONE atomic concept, definition, formula, or exam watchout.',
    '2. Keep "frontMd" concise and unambiguous (question, term, or prompt). Keep "backMd" crisp and accurate (1-3 short sentences or formula).',
    '3. Preserve inline math in $...$ syntax. Cite "lectureRef" (e.g. "L1") and "timestamp" ("mm:ss" if shown in notes, else null).',
    '4. Use ONLY facts present in PUBLIC NOTES; never fabricate definitions or numbers.',
    'Output ONLY one valid JSON object with exact shape:',
    '{"title":"string","cards":[{"frontMd":"string","backMd":"string","topicHeading":"string","lectureRef":"L1","timestamp":"mm:ss|null"}]}',
    '',
    context.canonicalContextPrefix,
  ].join('\n');

  const user = `Create spaced-repetition flashcards for "${context.scopeTitle}". Return strict JSON only.`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

export interface PracticeBaseRunParams {
  store: CourseQaStoreReader;
  scopeKind: StudioScopeKind;
  scopeId: string;
  aiClient?: PcAiClientLike;
  hostedBridge?: HostedSynthesisBridge | null;
  isHostedActive?: boolean;
  ensureSecretsHydrated?: () => Promise<void>;
  onFallbackModel?: (slot: 'fast' | 'deep', model: string | null) => void;
  language?: NoteLanguage;
  useAi?: boolean;
  maskSensitive?: boolean;
  filterPublicBlocks?: PublicBlocksFilter;
  clock?: () => number;
}

export interface PracticeQuizRunParams extends PracticeBaseRunParams {
  difficulty?: QuizDifficulty;
  questionCount?: number;
}

export interface PracticeFlashcardRunParams extends PracticeBaseRunParams {
  cardCount?: number;
  existingDeck?: StudioFlashcardDeck | null;
}

export async function runLiveStudioQuizGeneration(
  params: Readonly<PracticeQuizRunParams>,
): Promise<StudioQuizGenerateResult> {
  const { store, scopeKind, scopeId, useAi = true, clock = Date.now } = params;
  if (useAi && params.ensureSecretsHydrated) {
    await params.ensureSecretsHydrated();
  }

  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks: params.filterPublicBlocks,
    maskSensitive: params.maskSensitive ?? false,
  });
  const privacy = extractPrivacyInfo(context);
  if (!context || context.lectures.length === 0) {
    return { quiz: null, privacy, usedAi: false };
  }

  const nowMs = clock();
  const scope = { scopeKind, scopeId };
  const practiceLectures = toPracticeLectures(context);
  const commonOptions = {
    scopeTitle: context.scopeTitle,
    difficulty: params.difficulty,
    questionCount: params.questionCount,
    language: params.language,
    nowMs,
    sourceSignature: context.sourceSignature,
  };

  const fallbackQuiz = buildDeterministicQuizSet(practiceLectures, scope, commonOptions);
  if (!useAi) {
    return { quiz: fallbackQuiz, privacy, usedAi: false };
  }

  const { raw, fallbackReason } = await requestStudioStructuredJson({
    store,
    context,
    hostedLectureId: buildPrefixedStudioLectureId('studio_quiz_', context.scopeId),
    messages: buildQuizMessages(context, {
      difficulty: params.difficulty,
      questionCount: params.questionCount,
      language: params.language,
    }),
    aiClient: params.aiClient,
    hostedBridge: params.hostedBridge,
    isHostedActive: params.isHostedActive,
    onFallbackModel: params.onFallbackModel,
  });

  if (raw) {
    const parsed = parseAiQuizSetJson(raw, practiceLectures, scope, commonOptions);
    const minAcceptable = Math.min(2, fallbackQuiz?.questions.length ?? 1);
    if (parsed && parsed.questions.length >= minAcceptable) {
      return { quiz: parsed, privacy, usedAi: true };
    }
  }

  return {
    quiz: fallbackQuiz,
    privacy,
    usedAi: false,
    fallbackReason: fallbackReason ?? 'unreadable_response',
  };
}

export function runMockStudioQuizGeneration(
  params: Readonly<
    Pick<
      PracticeQuizRunParams,
      | 'store'
      | 'scopeKind'
      | 'scopeId'
      | 'difficulty'
      | 'questionCount'
      | 'language'
      | 'maskSensitive'
      | 'filterPublicBlocks'
      | 'clock'
    >
  >,
): StudioQuizGenerateResult {
  const { store, scopeKind, scopeId, clock = Date.now } = params;
  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks: params.filterPublicBlocks,
    maskSensitive: params.maskSensitive ?? false,
  });
  const privacy = extractPrivacyInfo(context);
  if (!context || context.lectures.length === 0) {
    return { quiz: null, privacy, usedAi: false };
  }
  const quiz = buildDeterministicQuizSet(toPracticeLectures(context), { scopeKind, scopeId }, {
    scopeTitle: context.scopeTitle,
    difficulty: params.difficulty,
    questionCount: params.questionCount,
    language: params.language,
    nowMs: clock(),
    sourceSignature: context.sourceSignature,
  });
  return { quiz, privacy, usedAi: false };
}

export async function runLiveStudioFlashcardGeneration(
  params: Readonly<PracticeFlashcardRunParams>,
): Promise<StudioFlashcardGenerateResult> {
  const { store, scopeKind, scopeId, useAi = true, clock = Date.now } = params;
  if (useAi && params.ensureSecretsHydrated) {
    await params.ensureSecretsHydrated();
  }

  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks: params.filterPublicBlocks,
    maskSensitive: params.maskSensitive ?? false,
  });
  const privacy = extractPrivacyInfo(context);
  if (!context || context.lectures.length === 0) {
    return { deck: null, privacy, usedAi: false };
  }

  const nowMs = clock();
  const scope = { scopeKind, scopeId };
  const practiceLectures = toPracticeLectures(context);
  const commonOptions = {
    scopeTitle: context.scopeTitle,
    cardCount: params.cardCount,
    language: params.language,
    nowMs,
    sourceSignature: context.sourceSignature,
    existingDeck: params.existingDeck ?? null,
  };

  const fallbackDeck = buildDeterministicFlashcardDeck(practiceLectures, scope, commonOptions);
  if (!useAi) {
    return { deck: fallbackDeck, privacy, usedAi: false };
  }

  const { raw, fallbackReason } = await requestStudioStructuredJson({
    store,
    context,
    hostedLectureId: buildPrefixedStudioLectureId('studio_fc_', context.scopeId),
    messages: buildFlashcardMessages(context, {
      cardCount: params.cardCount,
      language: params.language,
    }),
    aiClient: params.aiClient,
    hostedBridge: params.hostedBridge,
    isHostedActive: params.isHostedActive,
    onFallbackModel: params.onFallbackModel,
  });

  if (raw) {
    const parsed = parseAiFlashcardDeckJson(raw, practiceLectures, scope, commonOptions);
    if (parsed && parsed.cards.length > 0) {
      return { deck: parsed, privacy, usedAi: true };
    }
  }

  return {
    deck: fallbackDeck,
    privacy,
    usedAi: false,
    fallbackReason: fallbackReason ?? 'unreadable_response',
  };
}

export function runMockStudioFlashcardGeneration(
  params: Readonly<
    Pick<
      PracticeFlashcardRunParams,
      | 'store'
      | 'scopeKind'
      | 'scopeId'
      | 'cardCount'
      | 'language'
      | 'existingDeck'
      | 'maskSensitive'
      | 'filterPublicBlocks'
      | 'clock'
    >
  >,
): StudioFlashcardGenerateResult {
  const { store, scopeKind, scopeId, clock = Date.now } = params;
  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks: params.filterPublicBlocks,
    maskSensitive: params.maskSensitive ?? false,
  });
  const privacy = extractPrivacyInfo(context);
  if (!context || context.lectures.length === 0) {
    return { deck: null, privacy, usedAi: false };
  }
  const deck = buildDeterministicFlashcardDeck(
    toPracticeLectures(context),
    { scopeKind, scopeId },
    {
      scopeTitle: context.scopeTitle,
      cardCount: params.cardCount,
      language: params.language,
      nowMs: clock(),
      sourceSignature: context.sourceSignature,
      existingDeck: params.existingDeck ?? null,
    },
  );
  return { deck, privacy, usedAi: false };
}
