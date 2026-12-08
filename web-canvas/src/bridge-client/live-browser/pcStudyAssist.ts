import type { PracticeHintRequest } from '../hostLink';
import type { AppSettings } from '../types';
import {
  buildStudyCardsFromSeeds,
  buildStudyCards,
  type StudyCard,
  type StudyCardSeed,
} from '../../shared/study/studyModel';
import type { AskStreamEvent } from './pcAiClient';
import type { PcAiClientLike } from './pcAiPipeline';
import type { PcNotebookStore } from './pcStorage';
import {
  buildPracticeHintMessages,
  buildStudyCardMessages,
  parsePracticeHintsResponse,
  parseStudyCardResponse,
} from './pcTutorChat';

/** Minimum deck the assistant has to return before we accept its answer. */
const MIN_ACCEPTED_AI_CARDS = 3;

/**
 * Asks the assistant for a compact deck for one session. When the assistant is
 * unavailable or returns too little, the deterministic deck built from the
 * notes is used instead, so the review screen is never empty.
 */
export async function requestStudyCards(params: {
  store: PcNotebookStore;
  aiClient: PcAiClientLike;
  lectureId: string;
  onStreamEvent?: (ev: AskStreamEvent) => void;
}): Promise<StudyCard[]> {
  const lecture = params.store.getLectures().find((item) => item.id === params.lectureId);
  if (!lecture) throw new Error('This session is no longer available.');
  const blocks = params.store.getBlocks(params.lectureId);
  const fallback = buildStudyCards(params.lectureId, blocks);

  if (!params.aiClient.askLectureQuestion) return fallback;

  const messages = buildStudyCardMessages(lecture.title, blocks);
  const settings: AppSettings = params.store.getSettings();
  try {
    const response = await params.aiClient.askLectureQuestion(
      settings,
      messages,
      params.onStreamEvent,
    );
    const seeds = parseStudyCardResponse(response.answerMd);
    if (seeds.length < MIN_ACCEPTED_AI_CARDS) return fallback;
    const cards = buildStudyCardsFromSeeds(params.lectureId, seeds);
    return cards.length > 0 ? cards : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Builds the ordered hints for a wrong practice attempt. Failures fall back to
 * the deterministic ladder the caller already holds, so a network problem only
 * costs polish, never the ability to keep practising.
 */
export async function requestPracticeHints(params: {
  store: PcNotebookStore;
  aiClient: PcAiClientLike;
  request: PracticeHintRequest;
  fallbackHints: readonly string[];
  onStreamEvent?: (ev: AskStreamEvent) => void;
}): Promise<string[]> {
  const { request } = params;
  const lecture = params.store.getLectures().find((item) => item.id === request.lectureId);
  if (!lecture) throw new Error('This session is no longer available.');
  if (!params.aiClient.askLectureQuestion) return [...params.fallbackHints];

  const blocks = params.store.getBlocks(request.lectureId);
  const messages = buildPracticeHintMessages({
    lectureTitle: lecture.title,
    question: request.question,
    answer: request.answer,
    attempt: request.attempt,
    blocks,
  });
  const settings: AppSettings = params.store.getSettings();
  try {
    const response = await params.aiClient.askLectureQuestion(
      settings,
      messages,
      params.onStreamEvent,
    );
    const hints = parsePracticeHintsResponse(response.answerMd);
    return hints.length > 0 ? hints : [...params.fallbackHints];
  } catch {
    return [...params.fallbackHints];
  }
}

/** Re-exported so callers can type the deck without reaching into `shared`. */
export type { StudyCard, StudyCardSeed };
