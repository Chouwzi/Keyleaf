import { describe, expect, it, vi } from 'vitest';
import type { StudioFlashcardDeck } from '../../shared/studioArtifactTypes';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type { Course, Lecture, NoteBlock } from '../types';
import type { CourseQaStoreReader } from './pcCourseQa';
import {
  buildFlashcardMessages,
  buildQuizMessages,
  runLiveStudioFlashcardGeneration,
  runLiveStudioQuizGeneration,
  runMockStudioFlashcardGeneration,
  runMockStudioQuizGeneration,
} from './pcStudioPractice';
import { buildStudioSourceContext } from './studioSourceContext';

const NOW = 1_700_000_000_000;
const DAY_MS = 86_400_000;

const course: Course = {
  id: 'crs algo#42',
  title: 'Graph Algorithms',
  colorHex: '#2563eb',
  glossaryHint: 'Dijkstra, Bellman-Ford',
  createdAt: 1,
  updatedAt: 1,
};

function lecture(id: string, title: string): Lecture {
  return {
    id,
    courseId: course.id,
    title,
    startedAt: id === 'lec_1' ? 10 : 20,
    endedAt: 30,
    durationMs: 3_600_000,
    status: 'COMPLETED',
    audioPath: `${id}.webm`,
  };
}

function block(
  id: string,
  lectureId: string,
  type: NoteBlock['type'],
  contentMd: string,
  audioStartMs = 0,
  calloutKind: NoteBlock['calloutKind'] = null,
): NoteBlock {
  return {
    id,
    lectureId,
    sortKey: id,
    type,
    contentMd,
    codeLang: null,
    calloutKind,
    audioStartMs,
    audioEndMs: audioStartMs + 1000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1,
  };
}

const BLOCKS: Record<string, NoteBlock[]> = {
  lec_1: [
    block('h1', 'lec_1', 'h2', '## Dijkstra Algorithm', 30_000),
    block(
      'b1',
      'lec_1',
      'callout',
      '**Dijkstra Algorithm**: Computes single-source shortest paths when all edge weights are non-negative.',
      60_000,
      'definition',
    ),
    block(
      'b2',
      'lec_1',
      'bullet',
      '- **Priority Queue**: Always pops the unsettled vertex with minimum tentative distance.',
      125_000,
    ),
    block(
      'p1',
      'lec_1',
      'bullet',
      '- **TOP SECRET PRIVATE**: Confidential salary and private PIN 9912.',
      180_000,
    ),
  ],
  lec_2: [
    block('h2', 'lec_2', 'h2', '## Bellman-Ford', 15_000),
    block(
      'b3',
      'lec_2',
      'callout',
      '**Bellman-Ford**: Relaxes every edge V-1 times to support negative weights and detect negative cycles.',
      45_000,
      'exam_tip',
    ),
  ],
};

function makeStore(): CourseQaStoreReader {
  return {
    getCourses: () => [course],
    getLectures: () => [lecture('lec_1', 'Session 1'), lecture('lec_2', 'Session 2')],
    getBlocks: (id: string) => BLOCKS[id] ?? [],
    getInternalSettings: () => ({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      liveModel: 'm-fast',
      consolidatorModel: 'm-deep',
      cfAccessClientId: '',
      cfAccessClientSecret: '',
      theme: 'light',
    }),
  };
}

const hidePrivate = (_lectureId: string, blocks: NoteBlock[]) =>
  blocks.filter((b) => !b.id.startsWith('p'));

const AI_QUIZ_JSON = JSON.stringify({
  title: 'Graph Algorithms Quiz',
  questions: [
    {
      kind: 'mcq',
      promptMd: 'Which constraint must hold for Dijkstra to guarantee shortest paths?',
      options: [
        'All edge weights are non-negative',
        'Graph must be acyclic',
        'All weights must be distinct',
        'Graph must be dense',
      ],
      correctIndex: 0,
      modelAnswerMd: 'All edge weights are non-negative',
      explanationMd: 'Negative weights violate the greedy settled-distance invariant.',
      topicHeading: 'Dijkstra Algorithm',
      lectureRef: 'L1',
      timestamp: '01:00',
    },
    {
      kind: 'true_false',
      promptMd: 'Bellman-Ford can detect negative-weight cycles.',
      options: ['True', 'False'],
      correctIndex: 0,
      modelAnswerMd: 'True',
      explanationMd: 'A V-th relaxation pass flags reachable negative cycles.',
      topicHeading: 'Bellman-Ford',
      lectureRef: 'L2',
      timestamp: '00:45',
    },
  ],
});

const AI_FLASHCARDS_JSON = JSON.stringify({
  title: 'Graph Flashcards',
  cards: [
    {
      frontMd: 'Dijkstra Algorithm',
      backMd: 'Finds single-source shortest paths for non-negative edge weights.',
      topicHeading: 'Dijkstra Algorithm',
      lectureRef: 'L1',
      timestamp: '01:00',
    },
    {
      frontMd: 'Bellman-Ford relaxation passes',
      backMd: 'Relaxes all edges V-1 times and checks for negative cycles.',
      topicHeading: 'Bellman-Ford',
      lectureRef: 'L2',
      timestamp: '00:45',
    },
  ],
});

describe('pcStudioPractice — fail-closed privacy, Hosted/BYOK routing & deterministic fallback', () => {
  it('routes Hosted quiz generation via ENTITY_ID_REGEX-valid studio_quiz_* id and excludes private notes', async () => {
    const askQuestion = vi.fn(async () => ({
      answerMd: AI_QUIZ_JSON,
      fallbackModelUsed: 'gemini-fallback',
    }));
    const ensureSecretsHydrated = vi.fn(async () => undefined);
    const onFallbackModel = vi.fn();

    const res = await runLiveStudioQuizGeneration({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      hostedBridge: { askQuestion } as unknown as HostedSynthesisBridge,
      isHostedActive: true,
      ensureSecretsHydrated,
      onFallbackModel,
      difficulty: 'challenge',
      questionCount: 5,
      filterPublicBlocks: hidePrivate,
      clock: () => NOW,
    });

    expect(ensureSecretsHydrated).toHaveBeenCalledTimes(1);
    expect(askQuestion).toHaveBeenCalledTimes(1);
    expect(onFallbackModel).toHaveBeenCalledWith('deep', 'gemini-fallback');

    const call = (askQuestion.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(String(call.lectureId)).toMatch(/^studio_quiz_[A-Za-z0-9_-]+$/);
    expect(String(call.lectureId)).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
    expect(JSON.stringify(call)).not.toContain('TOP SECRET PRIVATE');
    expect(JSON.stringify(call)).not.toContain('9912');

    expect(res.usedAi).toBe(true);
    expect(res.privacy.excludedPrivateCount).toBe(1);
    expect(res.quiz?.questions).toHaveLength(2);
    expect(res.quiz?.questions[0]?.sourceRef).toMatchObject({
      lectureId: 'lec_1',
      blockId: 'b1',
      audioStartMs: 60_000,
    });
    expect(res.quiz?.questions[1]?.sourceRef).toMatchObject({
      lectureId: 'lec_2',
      blockId: 'b3',
      audioStartMs: 45_000,
    });
  });

  it('calls BYOK without max_tokens and falls back deterministically when offline or AI returns malformed JSON', async () => {
    const completeStructuredJson = vi.fn(async () => ({
      rawContent: '{"title":"Broken","questions":[{"kind":"mcq","promptMd":"Bad","options":["Only one"],"correctIndex":0}]}',
      latencyMs: 120,
    }));
    const ensureSecretsHydrated = vi.fn(async () => undefined);

    const res = await runLiveStudioQuizGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      aiClient: { completeStructuredJson } as never,
      ensureSecretsHydrated,
      filterPublicBlocks: hidePrivate,
      clock: () => NOW,
    });

    expect(ensureSecretsHydrated).toHaveBeenCalledTimes(1);
    expect(completeStructuredJson).toHaveBeenCalledTimes(1);
    const [, messages, opts] = completeStructuredJson.mock.calls[0] as unknown as [
      unknown,
      Array<{ content: string }>,
      Record<string, unknown>,
    ];
    expect(opts).not.toHaveProperty('max_tokens');
    expect(messages.map((m) => m.content).join('\n')).not.toContain('TOP SECRET');

    expect(res.usedAi).toBe(false);
    expect(res.fallbackReason).toBe('unreadable_response');
    expect(res.quiz).not.toBeNull();
    expect(res.quiz!.questions.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(res.quiz)).not.toContain('TOP SECRET');
  });

  it('routes Hosted flashcard generation via studio_fc_* id and preserves manual cards & SRS on regenerate', async () => {
    const existingDeck: StudioFlashcardDeck = {
      id: 'deck_persisted',
      schemaVersion: 1,
      scopeKind: 'course',
      scopeId: course.id,
      title: 'Graph Algorithms',
      language: 'en',
      cards: [
        {
          id: 'fc_manual',
          frontMd: 'Custom study note',
          backMd: 'Keep across refreshes',
          srs: { repetitions: 3, intervalDays: 14, easeFactor: 2.6, dueAt: NOW + 14 * DAY_MS, lapses: 0, lastReviewedAt: NOW },
          origin: 'manual',
          createdAt: NOW - 5000,
          updatedAt: NOW - 5000,
        },
        {
          id: 'fc_dijkstra_old',
          frontMd: 'Dijkstra Algorithm',
          backMd: 'Old back',
          srs: { repetitions: 2, intervalDays: 6, easeFactor: 2.5, dueAt: NOW + 6 * DAY_MS, lapses: 0, lastReviewedAt: NOW - DAY_MS },
          origin: 'ai',
          createdAt: NOW - 4000,
          updatedAt: NOW - 4000,
        },
      ],
      createdAt: NOW - 9000,
      updatedAt: NOW - 4000,
      sourceSignature: 'sig_old',
    };

    const askQuestion = vi.fn(async () => ({
      answerMd: AI_FLASHCARDS_JSON,
      fallbackModelUsed: null,
    }));

    const res = await runLiveStudioFlashcardGeneration({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      hostedBridge: { askQuestion } as unknown as HostedSynthesisBridge,
      isHostedActive: true,
      existingDeck,
      filterPublicBlocks: hidePrivate,
      clock: () => NOW,
    });

    const call = (askQuestion.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(String(call.lectureId)).toMatch(/^studio_fc_[A-Za-z0-9_-]+$/);
    expect(JSON.stringify(call)).not.toContain('TOP SECRET');

    expect(res.usedAi).toBe(true);
    expect(res.deck).not.toBeNull();
    expect(res.deck!.id).toBe('deck_persisted');
    expect(res.deck!.cards.some((c) => c.id === 'fc_manual' && c.origin === 'manual')).toBe(true);
    const dijkstra = res.deck!.cards.find((c) => c.frontMd === 'Dijkstra Algorithm')!;
    expect(dijkstra.id).toBe('fc_dijkstra_old');
    expect(dijkstra.srs.repetitions).toBe(2);
    expect(dijkstra.srs.intervalDays).toBe(6);
  });

  it('fails closed when the privacy filter throws across live and mock runners', async () => {
    const askQuestion = vi.fn();
    const failingFilter = () => {
      throw new Error('privacy storage corrupt');
    };

    const liveQuiz = await runLiveStudioQuizGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      hostedBridge: { askQuestion } as unknown as HostedSynthesisBridge,
      isHostedActive: true,
      filterPublicBlocks: failingFilter,
    });
    expect(liveQuiz.quiz).toBeNull();
    expect(liveQuiz.privacy.privacyUnavailable).toBe(true);
    expect(askQuestion).not.toHaveBeenCalled();

    const liveDeck = await runLiveStudioFlashcardGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      hostedBridge: { askQuestion } as unknown as HostedSynthesisBridge,
      isHostedActive: true,
      filterPublicBlocks: failingFilter,
    });
    expect(liveDeck.deck).toBeNull();
    expect(liveDeck.privacy.privacyUnavailable).toBe(true);
    expect(askQuestion).not.toHaveBeenCalled();

    const mockQuiz = runMockStudioQuizGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      filterPublicBlocks: failingFilter,
    });
    expect(mockQuiz.quiz).toBeNull();

    const mockDeck = runMockStudioFlashcardGeneration({
      store: makeStore(),
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      filterPublicBlocks: failingFilter,
    });
    expect(mockDeck.deck).toBeNull();
  });

  it('builds grounded prompt messages without private blocks and runs offline mock runners cleanly', () => {
    const context = buildStudioSourceContext({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      filterPublicBlocks: hidePrivate,
    })!;
    const quizMsgs = buildQuizMessages(context, { difficulty: 'core', questionCount: 5 });
    const cardMsgs = buildFlashcardMessages(context, { cardCount: 8 });
    expect(quizMsgs).toHaveLength(2);
    expect(cardMsgs).toHaveLength(2);
    expect(quizMsgs[0]!.content).not.toContain('TOP SECRET');
    expect(cardMsgs[0]!.content).not.toContain('TOP SECRET');

    const mockQuiz = runMockStudioQuizGeneration({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      filterPublicBlocks: hidePrivate,
      clock: () => NOW,
    });
    expect(mockQuiz.usedAi).toBe(false);
    expect(mockQuiz.quiz?.questions.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(mockQuiz.quiz)).not.toContain('TOP SECRET');

    const mockDeck = runMockStudioFlashcardGeneration({
      store: makeStore(),
      scopeKind: 'course',
      scopeId: course.id,
      filterPublicBlocks: hidePrivate,
      clock: () => NOW,
    });
    expect(mockDeck.usedAi).toBe(false);
    expect(mockDeck.deck?.cards.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(mockDeck.deck)).not.toContain('TOP SECRET');
  });

  it('LOW-2: forwards maskSensitive into runMockStudioQuizGeneration and runMockStudioFlashcardGeneration', () => {
    const sensitiveStore: CourseQaStoreReader = {
      ...makeStore(),
      getBlocks: () => [
        block('h1', 'lec_1', 'h2', '## Contacts', 10_000),
        block(
          'b_pii',
          'lec_1',
          'callout',
          '**Instructor Contact**: Reach alice.smith@university.edu or +1-415-555-0199 for lab access.',
          20_000,
          'definition',
        ),
        block(
          'b_aside',
          'lec_1',
          'bullet',
          '- Off the record: skip question 4 on Friday exam.',
          30_000,
        ),
      ],
    };

    const maskedQuiz = runMockStudioQuizGeneration({
      store: sensitiveStore,
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      maskSensitive: true,
      filterPublicBlocks: hidePrivate,
      clock: () => NOW,
    });
    const quizSerialized = JSON.stringify(maskedQuiz.quiz);
    expect(maskedQuiz.quiz).not.toBeNull();
    expect(quizSerialized).not.toContain('alice.smith@university.edu');
    expect(quizSerialized).not.toContain('415-555-0199');
    expect(quizSerialized).not.toContain('skip question 4');

    const maskedDeck = runMockStudioFlashcardGeneration({
      store: sensitiveStore,
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      maskSensitive: true,
      filterPublicBlocks: hidePrivate,
      clock: () => NOW,
    });
    const deckSerialized = JSON.stringify(maskedDeck.deck);
    expect(maskedDeck.deck).not.toBeNull();
    expect(deckSerialized).not.toContain('alice.smith@university.edu');
    expect(deckSerialized).not.toContain('415-555-0199');
    expect(deckSerialized).not.toContain('skip question 4');
  });
});
