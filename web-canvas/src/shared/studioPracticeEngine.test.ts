import { describe, expect, it } from 'vitest';
import type { StudioFlashcard, StudioFlashcardDeck, StudioQuizSet } from './studioArtifactTypes';
import {
  buildDeterministicFlashcardDeck,
  buildDeterministicQuizSet,
  buildFlashcardsFromMissedQuiz,
  countDeckStats,
  createInitialFlashcardSrs,
  extractBalancedJsonObject,
  formatFlashcardsTsv,
  formatQuizMarkdown,
  MAX_AI_JSON_CHARS,
  MAX_FLASHCARD_COUNT,
  MAX_MCQ_OPTIONS,
  MAX_SCAN_ITEMS,
  mergeFlashcardDeckWithLatest,
  parseAiFlashcardDeckJson,
  parseAiQuizSetJson,
  previewNextReviewInterval,
  scheduleFlashcardReview,
  type PracticeLectureInput,
} from './studioPracticeEngine';

const NOW = 1_700_000_000_000;
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;

const SAMPLE_LECTURES: PracticeLectureInput[] = [
  {
    refId: 'L1',
    lectureId: 'lec_algo_1',
    lectureTitle: 'Shortest Paths',
    durationMs: 3_600_000,
    publicBlocks: [
      { id: 'h1', type: 'h2', contentMd: '## Dijkstra Algorithm', audioStartMs: 15_000 },
      {
        id: 'b1',
        type: 'callout',
        calloutKind: 'definition',
        contentMd: '**Dijkstra Algorithm**: Finds shortest paths from a source in graphs with non-negative edge weights.',
        audioStartMs: 30_000,
      },
      {
        id: 'b2',
        type: 'callout',
        calloutKind: 'warning',
        contentMd: '**Negative Weights**: Dijkstra fails when any reachable edge has a negative weight.',
        audioStartMs: 95_000,
      },
      {
        id: 'b3',
        type: 'math',
        contentMd: 'O((V + E) \\log V)',
        audioStartMs: 140_000,
      },
      {
        id: 'b4',
        type: 'bullet',
        contentMd: '- **Priority Queue**: Extracts the unsettled vertex with the minimum tentative distance.',
        audioStartMs: 210_000,
      },
      {
        id: 'b5',
        type: 'callout',
        calloutKind: 'exam_tip',
        contentMd: '**Relaxation Check**: Always verify $d[u] + w(u, v) < d[v]$ before updating predecessor.',
        audioStartMs: 270_000,
      },
      {
        id: 'b6',
        type: 'divider',
        contentMd: '---',
        audioStartMs: 290_000,
      },
      {
        id: 'b7',
        type: 'bullet',
        contentMd: '- Retracted draft that must be ignored completely.',
        status: 'retracted',
        audioStartMs: 300_000,
      },
    ],
  },
  {
    refId: 'L2',
    lectureId: 'lec_algo_2',
    lectureTitle: 'Bellman-Ford & Cycles',
    durationMs: 2_400_000,
    publicBlocks: [
      { id: 'h2', type: 'h2', contentMd: '## Bellman-Ford', audioStartMs: 10_000 },
      {
        id: 'b8',
        type: 'bullet',
        contentMd: '- **Bellman-Ford**: Handles negative edge weights and detects negative cycles in $O(VE)$ time.',
        audioStartMs: 45_000,
      },
    ],
  },
];

function makeCard(overrides: Partial<StudioFlashcard> = {}): StudioFlashcard {
  return {
    id: 'fc_1',
    frontMd: 'Dijkstra Algorithm',
    backMd: 'Shortest paths with non-negative weights.',
    srs: createInitialFlashcardSrs(NOW),
    origin: 'callout_seed',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('1. SM-2 Spaced Repetition Scheduler', () => {
  it('initializes clean SM-2 state and previews exact intervals across ratings', () => {
    const initial = createInitialFlashcardSrs(NOW);
    expect(initial).toEqual({
      repetitions: 0,
      intervalDays: 0,
      easeFactor: 2.5,
      dueAt: NOW,
      lapses: 0,
      lastReviewedAt: null,
    });

    expect(previewNextReviewInterval(initial, 'again')).toEqual({ unit: 'minutes', count: 10 });
    expect(previewNextReviewInterval(initial, 'good')).toEqual({ unit: 'days', count: 1 });
    expect(previewNextReviewInterval(initial, 'easy')).toEqual({ unit: 'days', count: 4 });
  });

  it('schedules Good progression (1d -> 6d -> round(interval * ease)) and Easy progression with ease clamps', () => {
    const card0 = makeCard();

    // Good #1: 0 -> 1 rep, 1d
    const card1 = scheduleFlashcardReview(card0, 'good', NOW);
    expect(card1.srs.repetitions).toBe(1);
    expect(card1.srs.intervalDays).toBe(1);
    expect(card1.srs.dueAt).toBe(NOW + 1 * DAY_MS);
    expect(card1.srs.lastReviewedAt).toBe(NOW);

    // Good #2: 1 -> 2 reps, 6d
    expect(previewNextReviewInterval(card1.srs, 'good')).toEqual({ unit: 'days', count: 6 });
    const card2 = scheduleFlashcardReview(card1, 'good', NOW + DAY_MS);
    expect(card2.srs.repetitions).toBe(2);
    expect(card2.srs.intervalDays).toBe(6);
    expect(card2.srs.dueAt).toBe(NOW + DAY_MS + 6 * DAY_MS);

    // Good #3: round(6 * 2.5) = 15d
    expect(previewNextReviewInterval(card2.srs, 'good')).toEqual({ unit: 'days', count: 15 });
    const card3 = scheduleFlashcardReview(card2, 'good', NOW + 7 * DAY_MS);
    expect(card3.srs.repetitions).toBe(3);
    expect(card3.srs.intervalDays).toBe(15);

    // Easy clamps easeFactor at 2.8
    let easyCard = makeCard({
      srs: { ...createInitialFlashcardSrs(NOW), repetitions: 1, intervalDays: 6, easeFactor: 2.75 },
    });
    expect(previewNextReviewInterval(easyCard.srs, 'easy')).toEqual({
      unit: 'days',
      count: Math.round(6 * 2.8 * 1.3),
    });
    easyCard = scheduleFlashcardReview(easyCard, 'easy', NOW);
    expect(easyCard.srs.easeFactor).toBe(2.8);
    expect(easyCard.srs.intervalDays).toBe(Math.round(6 * 2.8 * 1.3));
    expect(easyCard.srs.repetitions).toBe(2);

    // Again resets repetitions to 0, increments lapses, sets 10m due, and clamps ease at 1.3
    let lapsed = makeCard({
      srs: { ...createInitialFlashcardSrs(NOW), repetitions: 3, intervalDays: 15, easeFactor: 1.4, lapses: 1 },
    });
    lapsed = scheduleFlashcardReview(lapsed, 'again', NOW);
    expect(lapsed.srs.repetitions).toBe(0);
    expect(lapsed.srs.intervalDays).toBe(0);
    expect(lapsed.srs.lapses).toBe(2);
    expect(lapsed.srs.easeFactor).toBe(1.3);
    expect(lapsed.srs.dueAt).toBe(NOW + 10 * MIN_MS);
  });

  it('computes deck stats (total, due, mastered) accurately', () => {
    expect(countDeckStats(null, NOW)).toEqual({ total: 0, due: 0, mastered: 0 });
    const deck: StudioFlashcardDeck = {
      id: 'deck_1',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      title: 'Test',
      language: 'en',
      cards: [
        makeCard({ id: 'c1', srs: { repetitions: 0, intervalDays: 0, easeFactor: 2.5, dueAt: NOW - 1, lapses: 0, lastReviewedAt: null } }),
        makeCard({ id: 'c2', srs: { repetitions: 2, intervalDays: 6, easeFactor: 2.5, dueAt: NOW + DAY_MS, lapses: 0, lastReviewedAt: NOW } }),
        makeCard({ id: 'c3', srs: { repetitions: 3, intervalDays: 12, easeFactor: 2.6, dueAt: NOW, lapses: 0, lastReviewedAt: NOW - DAY_MS } }),
      ],
      createdAt: NOW,
      updatedAt: NOW,
      sourceSignature: 'sig_1',
    };
    expect(countDeckStats(deck, NOW)).toEqual({ total: 3, due: 2, mastered: 2 });
  });
});

describe('2. Deterministic Offline Quiz & Flashcard Generators', () => {
  it('builds a balanced, reproducible quiz grounded in public blocks with valid MCQ indices and source refs', () => {
    const scope = { scopeKind: 'course' as const, scopeId: 'crs_1' };
    const quizA = buildDeterministicQuizSet(SAMPLE_LECTURES, scope, {
      scopeTitle: 'Graph Algorithms',
      difficulty: 'standard',
      questionCount: 6,
      language: 'en',
      nowMs: NOW,
      sourceSignature: 'sig_abc',
    });
    const quizB = buildDeterministicQuizSet(SAMPLE_LECTURES, scope, {
      scopeTitle: 'Graph Algorithms',
      difficulty: 'standard',
      questionCount: 6,
      language: 'en',
      nowMs: NOW,
      sourceSignature: 'sig_abc',
    });

    expect(quizA).not.toBeNull();
    expect(quizA).toEqual(quizB);
    expect(quizA!.questions.length).toBe(6);
    expect(quizA!.sourceSignature).toBe('sig_abc');

    const kinds = new Set(quizA!.questions.map((q) => q.kind));
    expect(kinds.has('mcq')).toBe(true);
    expect(kinds.has('true_false')).toBe(true);
    expect(kinds.has('short_answer')).toBe(true);

    for (const q of quizA!.questions) {
      expect(q.promptMd).not.toContain('Retracted draft');
      expect(q.modelAnswerMd.length).toBeGreaterThan(0);
      expect(q.explanationMd.length).toBeGreaterThan(0);
      expect(q.sourceRef?.lectureId).toBeTruthy();
      expect(q.sourceRef?.blockId).toBeTruthy();
      if (q.kind === 'mcq') {
        expect(q.options).toHaveLength(4);
        expect(new Set(q.options).size).toBe(4);
        expect(q.correctIndex).toBeGreaterThanOrEqual(0);
        expect(q.correctIndex).toBeLessThan(4);
        expect(q.options![q.correctIndex!]).toBe(q.modelAnswerMd);
      }
      if (q.kind === 'true_false') {
        expect(q.options).toHaveLength(2);
        expect([0, 1]).toContain(q.correctIndex);
      }
    }
  });

  it('joins multi-line bullet clauses cleanly and requires >= 2 Vietnamese hits before switching auto language', () => {
    const lectures: PracticeLectureInput[] = [
      {
        lectureId: 'lec_mix',
        lectureTitle: 'Balanced Trees & Graph Paths',
        publicBlocks: [
          { id: 'h1', type: 'h2', contentMd: '## AVL Balance' },
          {
            id: 'b1',
            type: 'bullet',
            contentMd: '- **AVL Factor**: Balance factor is in {-1, 0, 1}\n- Rebalances with rotations in $O(\\log n)$',
          },
          {
            id: 'b2',
            type: 'bullet',
            contentMd: '- **Stray Accent**: Mentions café once while remaining English',
          },
        ],
      },
    ];
    const quiz = buildDeterministicQuizSet(lectures, { scopeKind: 'lecture', scopeId: 'lec_mix' }, {
      language: 'auto',
      questionCount: 2,
      nowMs: NOW,
    });
    expect(quiz).not.toBeNull();
    expect(quiz!.questions[0]!.promptMd).toContain('based on the notes');
    expect(quiz!.questions[0]!.modelAnswerMd).toContain('{-1, 0, 1}; Rebalances with rotations');
  });

  it('returns null when no meaningful public note facts exist', () => {
    const emptyLectures: PracticeLectureInput[] = [
      {
        lectureId: 'lec_empty',
        lectureTitle: 'Empty',
        publicBlocks: [
          { id: 'd1', type: 'divider', contentMd: '---' },
          { id: 'r1', type: 'bullet', contentMd: '- Retracted note', status: 'retracted' },
          { id: 'h1', type: 'h2', contentMd: '## Just a heading' },
        ],
      },
    ];
    expect(buildDeterministicQuizSet(emptyLectures, { scopeKind: 'lecture', scopeId: 'lec_empty' })).toBeNull();
    expect(buildDeterministicFlashcardDeck(emptyLectures, { scopeKind: 'lecture', scopeId: 'lec_empty' })).toBeNull();
  });

  it('generates flashcards from public notes while preserving manual cards and existing SRS progress on matching fronts', () => {
    const scope = { scopeKind: 'lecture' as const, scopeId: 'lec_algo_1' };
    const existingDeck: StudioFlashcardDeck = {
      id: 'deck_existing',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_algo_1',
      title: 'Shortest Paths',
      language: 'en',
      cards: [
        {
          id: 'fc_manual_1',
          frontMd: 'My custom mnemonic',
          backMd: 'Always check non-negative edge weights first',
          srs: { repetitions: 4, intervalDays: 20, easeFactor: 2.6, dueAt: NOW + 20 * DAY_MS, lapses: 0, lastReviewedAt: NOW },
          origin: 'manual',
          createdAt: NOW - 1000,
          updatedAt: NOW - 1000,
        },
        {
          id: 'fc_progressed',
          frontMd: 'Dijkstra Algorithm',
          backMd: 'Old back wording',
          srs: { repetitions: 2, intervalDays: 6, easeFactor: 2.5, dueAt: NOW + 6 * DAY_MS, lapses: 0, lastReviewedAt: NOW - DAY_MS },
          origin: 'callout_seed',
          createdAt: NOW - 5000,
          updatedAt: NOW - 5000,
        },
      ],
      createdAt: NOW - 10_000,
      updatedAt: NOW - 5000,
      sourceSignature: 'sig_old',
    };

    const regenerated = buildDeterministicFlashcardDeck([SAMPLE_LECTURES[0]!], scope, {
      scopeTitle: 'Shortest Paths',
      language: 'en',
      nowMs: NOW,
      sourceSignature: 'sig_new',
      existingDeck,
    });

    expect(regenerated).not.toBeNull();
    expect(regenerated!.id).toBe('deck_existing');
    expect(regenerated!.createdAt).toBe(NOW - 10_000);

    const manual = regenerated!.cards.find((c) => c.id === 'fc_manual_1');
    expect(manual).toBeDefined();
    expect(manual!.origin).toBe('manual');
    expect(manual!.srs.intervalDays).toBe(20);

    const dijkstra = regenerated!.cards.find((c) => c.frontMd === 'Dijkstra Algorithm');
    expect(dijkstra).toBeDefined();
    expect(dijkstra!.id).toBe('fc_progressed');
    expect(dijkstra!.srs.repetitions).toBe(2);
    expect(dijkstra!.srs.intervalDays).toBe(6);
    expect(dijkstra!.backMd).toContain('non-negative edge weights');
  });
});

describe('3. Missed Quiz -> Flashcards Synchronization', () => {
  it('converts incorrect and partial answers to quiz_missed cards and deduplicates against existing deck', () => {
    const quiz: StudioQuizSet = {
      id: 'quiz_1',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_algo_1',
      title: 'Shortest Paths Quiz',
      difficulty: 'standard',
      language: 'en',
      questions: [
        {
          id: 'q1',
          kind: 'mcq',
          promptMd: 'What is Dijkstra time complexity?',
          options: ['$O(V^2)$', '$O((V+E)\\log V)$'],
          correctIndex: 1,
          modelAnswerMd: '$O((V+E)\\log V)$',
          explanationMd: 'Binary heap extracts minimum in $O(\\log V)$.',
          topicHeading: 'Complexity',
          sourceRef: { lectureId: 'lec_algo_1', lectureTitle: 'Shortest Paths', blockId: 'b3', audioStartMs: 140_000 },
        },
        {
          id: 'q2',
          kind: 'short_answer',
          promptMd: 'Explain edge relaxation.',
          modelAnswerMd: 'Update $d[v]$ when $d[u] + w(u,v) < d[v]$.',
          explanationMd: 'Relaxation tightens tentative upper bounds.',
          topicHeading: 'Relaxation',
        },
        {
          id: 'q3',
          kind: 'true_false',
          promptMd: 'Dijkstra supports negative weights.',
          options: ['True', 'False'],
          correctIndex: 1,
          modelAnswerMd: 'False',
          explanationMd: 'Use Bellman-Ford for negative weights.',
        },
      ],
      lastAttempt: {
        completedAt: NOW,
        scoreCorrect: 1,
        scoreTotal: 3,
        answers: {
          q1: { questionId: 'q1', selectedIndex: 0, outcome: 'incorrect', answeredAt: NOW },
          q2: { questionId: 'q2', shortAnswerText: 'Check distance', outcome: 'partial', answeredAt: NOW },
          q3: { questionId: 'q3', selectedIndex: 1, outcome: 'correct', answeredAt: NOW },
        },
      },
      createdAt: NOW,
      updatedAt: NOW,
      sourceSignature: 'sig_1',
    };

    const firstSync = buildFlashcardsFromMissedQuiz(quiz, null, NOW + 500);
    expect(firstSync.addedCount).toBe(2);
    expect(firstSync.deck.cards).toHaveLength(2);
    expect(firstSync.deck.cards.every((c) => c.origin === 'quiz_missed')).toBe(true);
    expect(firstSync.deck.cards[0]!.frontMd).toBe('What is Dijkstra time complexity?');
    expect(firstSync.deck.cards[0]!.sourceRef?.audioStartMs).toBe(140_000);
    expect(firstSync.deck.cards[1]!.frontMd).toBe('Explain edge relaxation.');

    // Re-running with the updated deck skips duplicates cleanly
    const secondSync = buildFlashcardsFromMissedQuiz(quiz, firstSync.deck, NOW + 1000);
    expect(secondSync.addedCount).toBe(0);
    expect(secondSync.deck.cards).toHaveLength(2);
  });
});

describe('4. Strict Linear-Time AI JSON Parsers', () => {
  it('extracts balanced JSON objects even when wrapped in prose, fences, or braces inside strings', () => {
    const raw = [
      'Sure! Here is your quiz:',
      '```json',
      '{"title":"Set {A, B}","questions":[{"kind":"short_answer","promptMd":"Define {x | x > 0}"}]}',
      '```',
      'Hope this helps!',
    ].join('\n');
    const extracted = extractBalancedJsonObject(raw);
    expect(extracted).toBe(
      '{"title":"Set {A, B}","questions":[{"kind":"short_answer","promptMd":"Define {x | x > 0}"}]}',
    );
  });

  it('parses valid AI quiz questions, resolves lectureRef + timestamp, and drops malformed entries', () => {
    const raw = `\`\`\`json
    {
      "title": "Algorithms Check",
      "questions": [
        {
          "kind": "mcq",
          "promptMd": "Which algorithm handles negative weights?",
          "options": ["Dijkstra", "Bellman-Ford", "Prim", "BFS"],
          "correctIndex": 1,
          "modelAnswerMd": "Bellman-Ford",
          "explanationMd": "Bellman-Ford relaxes all edges V-1 times.",
          "topicHeading": "Bellman-Ford",
          "lectureRef": "L2",
          "timestamp": "00:46"
        },
        {
          "kind": "mcq",
          "promptMd": "Malformed out-of-range index",
          "options": ["A", "B"],
          "correctIndex": 5,
          "modelAnswerMd": "B",
          "explanationMd": "Invalid"
        },
        {
          "kind": "mcq",
          "promptMd": "Malformed single option",
          "options": ["Only one"],
          "correctIndex": 0,
          "modelAnswerMd": "Only one",
          "explanationMd": "Invalid"
        },
        {
          "kind": "true_false",
          "promptMd": "Dijkstra uses a priority queue.",
          "correctIndex": 0,
          "modelAnswerMd": "True",
          "explanationMd": "Extracts min distance vertex.",
          "lectureRef": "L1",
          "timestamp": "03:30"
        },
        {
          "kind": "short_answer",
          "promptMd": "State the relaxation invariant.",
          "modelAnswerMd": "$d[u] + w(u,v) < d[v]$",
          "explanationMd": "Updates shortest distance estimate.",
          "lectureRef": "L99",
          "timestamp": "01:00"
        }
      ]
    }
    \`\`\``;

    const quiz = parseAiQuizSetJson(raw, SAMPLE_LECTURES, { scopeKind: 'course', scopeId: 'crs_1' }, {
      difficulty: 'challenge',
      language: 'en',
      nowMs: NOW,
    });

    expect(quiz).not.toBeNull();
    expect(quiz!.title).toBe('Algorithms Check');
    expect(quiz!.questions).toHaveLength(3);

    const q1 = quiz!.questions[0]!;
    expect(q1.kind).toBe('mcq');
    expect(q1.sourceRef).toEqual({
      lectureId: 'lec_algo_2',
      lectureTitle: 'Bellman-Ford & Cycles',
      blockId: 'b8',
      audioStartMs: 46_000,
    });

    const q2 = quiz!.questions[1]!;
    expect(q2.kind).toBe('true_false');
    expect(q2.sourceRef).toEqual({
      lectureId: 'lec_algo_1',
      lectureTitle: 'Shortest Paths',
      blockId: 'b4',
      audioStartMs: 210_000,
    });

    const q3 = quiz!.questions[2]!;
    expect(q3.kind).toBe('short_answer');
    expect(q3.sourceRef).toBeUndefined();
  });

  it('parses AI flashcard deck JSON and preserves existing manual cards and SRS progress', () => {
    const existing: StudioFlashcardDeck = {
      id: 'deck_keep',
      schemaVersion: 1,
      scopeKind: 'course',
      scopeId: 'crs_1',
      title: 'Old Title',
      language: 'en',
      cards: [
        makeCard({ id: 'm1', frontMd: 'Personal card', backMd: 'Keep me', origin: 'manual' }),
        makeCard({
          id: 'ai_old',
          frontMd: 'Bellman-Ford complexity',
          backMd: 'Old answer',
          origin: 'ai',
          srs: { repetitions: 2, intervalDays: 6, easeFactor: 2.5, dueAt: NOW + 6 * DAY_MS, lapses: 0, lastReviewedAt: NOW },
        }),
      ],
      createdAt: NOW - 9999,
      updatedAt: NOW - 9999,
      sourceSignature: 'sig_0',
    };

    const raw = JSON.stringify({
      title: 'Graph Flashcards',
      cards: [
        {
          frontMd: 'Bellman-Ford complexity',
          backMd: '$O(VE)$ worst case.',
          topicHeading: 'Bellman-Ford',
          lectureRef: 'L2',
          timestamp: '00:45',
        },
        {
          frontMd: 'Priority queue role in Dijkstra',
          backMd: 'Selects the next minimum-distance vertex.',
          topicHeading: 'Dijkstra',
          lectureRef: 'L1',
          timestamp: '03:30',
        },
        { frontMd: '', backMd: 'Should be dropped' },
      ],
    });

    const deck = parseAiFlashcardDeckJson(raw, SAMPLE_LECTURES, { scopeKind: 'course', scopeId: 'crs_1' }, {
      existingDeck: existing,
      nowMs: NOW,
      sourceSignature: 'sig_2',
    });

    expect(deck).not.toBeNull();
    expect(deck!.id).toBe('deck_keep');
    expect(deck!.cards).toHaveLength(3);
    expect(deck!.cards.some((c) => c.id === 'm1' && c.origin === 'manual')).toBe(true);

    const bf = deck!.cards.find((c) => c.frontMd === 'Bellman-Ford complexity')!;
    expect(bf.id).toBe('ai_old');
    expect(bf.srs.repetitions).toBe(2);
    expect(bf.srs.intervalDays).toBe(6);
    expect(bf.backMd).toBe('$O(VE)$ worst case.');
    expect(bf.sourceRef?.blockId).toBe('b8');
  });
});

describe('5. Anki TSV & Quiz Markdown Exports', () => {
  it('formats Anki TSV cleanly escaping tabs and newlines into 3 tab-separated columns', () => {
    const deck: StudioFlashcardDeck = {
      id: 'deck_tsv',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      title: 'Export Deck',
      language: 'en',
      cards: [
        makeCard({
          frontMd: 'Line 1\nLine 2\tTab',
          backMd: 'Answer line 1\r\nAnswer line 2',
          topicHeading: 'Graphs\tBasics',
        }),
      ],
      createdAt: NOW,
      updatedAt: NOW,
      sourceSignature: 'sig_1',
    };

    const tsv = formatFlashcardsTsv(deck);
    const lines = tsv.trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    const cols = lines[0]!.split('\t');
    expect(cols).toHaveLength(3);
    expect(cols[0]).toBe('Line 1<br>Line 2 Tab');
    expect(cols[1]).toBe('Answer line 1<br>Answer line 2');
    expect(cols[2]).toBe('Graphs Basics');
  });

  it('formats Quiz Markdown with numbered questions and collapsible Answer Key', () => {
    const quiz = buildDeterministicQuizSet(SAMPLE_LECTURES, { scopeKind: 'lecture', scopeId: 'lec_algo_1' }, {
      scopeTitle: 'Shortest Paths',
      questionCount: 3,
      nowMs: NOW,
    })!;
    const md = formatQuizMarkdown(quiz);
    expect(md).toContain('# Shortest Paths');
    expect(md).toContain('1. ');
    expect(md).toContain('<details>');
    expect(md).toContain('<summary>Answer Key</summary>');
    expect(md).toContain('</details>');
  });
});

describe('6. Security, Bounds & Concurrency Hardening Regressions', () => {
  it('HIGH-5: rejects oversized AI JSON (>300KB), caps 20k MCQ options to 6, and bounds 100k item scans', () => {
    const oversized = `{"title":"${'a'.repeat(MAX_AI_JSON_CHARS + 50)}","questions":[]}`;
    expect(extractBalancedJsonObject(oversized)).toBeNull();
    expect(
      parseAiQuizSetJson(oversized, SAMPLE_LECTURES, { scopeKind: 'lecture', scopeId: 'lec_algo_1' }),
    ).toBeNull();
    expect(
      parseAiFlashcardDeckJson(oversized, SAMPLE_LECTURES, { scopeKind: 'lecture', scopeId: 'lec_algo_1' }),
    ).toBeNull();

    // 20k MCQ options (kept within MAX_AI_JSON_CHARS) capped to MAX_MCQ_OPTIONS = 6
    const manyOptions = Array.from({ length: 20_000 }, (_, i) => `O${i}`);
    const evilMcqJson = JSON.stringify({
      title: 'Bounded MCQ',
      questions: [
        {
          kind: 'mcq',
          promptMd: 'Pick the first option',
          options: manyOptions,
          correctIndex: 0,
          modelAnswerMd: 'O0',
          explanationMd: 'Bounded cleanly.',
        },
      ],
    });
    expect(evilMcqJson.length).toBeLessThan(MAX_AI_JSON_CHARS);
    const parsedQuiz = parseAiQuizSetJson(evilMcqJson, SAMPLE_LECTURES, {
      scopeKind: 'lecture',
      scopeId: 'lec_algo_1',
    });
    expect(parsedQuiz).not.toBeNull();
    expect(parsedQuiz!.questions).toHaveLength(1);
    expect(parsedQuiz!.questions[0]!.options).toHaveLength(MAX_MCQ_OPTIONS);
    expect(parsedQuiz!.questions[0]!.correctIndex).toBe(0);
    expect(parsedQuiz!.questions[0]!.options![0]).toBe('O0');

    // Large malformed array scan bounded by MAX_SCAN_ITEMS = 128
    const invalidPadding = Array.from({ length: 10_000 }, () => 0);
    const quizPastBound = JSON.stringify({
      title: 'Bounded Scan',
      questions: [
        ...invalidPadding,
        {
          kind: 'short_answer',
          promptMd: 'Beyond scan limit',
          modelAnswerMd: 'Should not be reached',
        },
      ],
    });
    expect(quizPastBound.length).toBeLessThan(MAX_AI_JSON_CHARS);
    expect(
      parseAiQuizSetJson(quizPastBound, SAMPLE_LECTURES, {
        scopeKind: 'lecture',
        scopeId: 'lec_algo_1',
      }),
    ).toBeNull();

    const cardsPastBound = JSON.stringify({
      title: 'Bounded Cards',
      cards: [
        ...invalidPadding,
        {
          frontMd: 'Beyond scan limit',
          backMd: 'Should not be reached',
        },
      ],
    });
    expect(cardsPastBound.length).toBeLessThan(MAX_AI_JSON_CHARS);
    expect(
      parseAiFlashcardDeckJson(cardsPastBound, SAMPLE_LECTURES, {
        scopeKind: 'lecture',
        scopeId: 'lec_algo_1',
      }),
    ).toBeNull();

    // Valid item right before MAX_SCAN_ITEMS is still parsed
    const withinScan = JSON.stringify({
      title: 'Within Scan',
      cards: [
        ...Array.from({ length: MAX_SCAN_ITEMS - 1 }, () => null),
        { frontMd: 'Valid Card', backMd: 'Valid Back' },
      ],
    });
    const parsedWithin = parseAiFlashcardDeckJson(withinScan, SAMPLE_LECTURES, {
      scopeKind: 'lecture',
      scopeId: 'lec_algo_1',
    });
    expect(parsedWithin?.cards).toHaveLength(1);
    expect(parsedWithin?.cards[0]?.frontMd).toBe('Valid Card');
  });

  it('MEDIUM-1: escapes HTML tags & ampersands before <br> and neutralizes spreadsheet formula prefixes in Anki TSV', () => {
    const deck: StudioFlashcardDeck = {
      id: 'deck_sec',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      title: 'Security Deck',
      language: 'en',
      cards: [
        makeCard({
          id: 'c_xss',
          frontMd: '<script>alert(1)</script>\nstd::vector<int> & x < y',
          backMd: '<img src=x onerror=fetch("https://evil.tld")>',
          topicHeading: 'C++ & Security',
        }),
        makeCard({
          id: 'c_eq',
          frontMd: '=HYPERLINK("https://evil.tld","Click")',
          backMd: '+cmd|\' /C calc\'!A0',
          topicHeading: '-1+1',
        }),
        makeCard({
          id: 'c_at',
          frontMd: '\t@SUM(1+1)\nLine 2',
          backMd: '  =1<2',
          topicHeading: '@tag',
        }),
      ],
      createdAt: NOW,
      updatedAt: NOW,
      sourceSignature: 'sig_1',
    };

    const rows = formatFlashcardsTsv(deck).trimEnd().split('\n');
    expect(rows).toHaveLength(3);

    const row0 = rows[0]!.split('\t');
    expect(row0[0]).toBe('&lt;script&gt;alert(1)&lt;/script&gt;<br>std::vector&lt;int&gt; &amp; x &lt; y');
    expect(row0[1]).toBe('&lt;img src=x onerror=fetch("https://evil.tld")&gt;');
    expect(row0[2]).toBe('C++ &amp; Security');

    const row1 = rows[1]!.split('\t');
    expect(row1[0]).toBe('&#61;HYPERLINK("https://evil.tld","Click")');
    expect(row1[1]).toBe("&#43;cmd|' /C calc'!A0");
    expect(row1[2]).toBe('&#45;1+1');

    const row2 = rows[2]!.split('\t');
    expect(row2[0]).toBe('&#64;SUM(1+1)<br>Line 2');
    expect(row2[1]).toBe('&#61;1&lt;2');
    expect(row2[2]).toBe('&#64;tag');
  });

  it('MEDIUM-5: remaps MCQ correctIndex across blank/duplicate options and canonicalizes reversed True/False options', () => {
    const raw = JSON.stringify({
      title: 'Grading Accuracy',
      questions: [
        {
          kind: 'mcq',
          promptMd: 'Duplicate and blank options before correctIndex',
          options: ['Wrong', 'Wrong', '   ', 'Right Answer', 'Other'],
          correctIndex: 3,
          explanationMd: 'Right Answer is index 3 before deduplication and index 1 after.',
        },
        {
          kind: 'mcq',
          promptMd: 'Blank raw correct option must be rejected',
          options: ['Opt A', '   ', 'Opt C'],
          correctIndex: 1,
        },
        {
          kind: 'mcq',
          promptMd: 'Correct option beyond 6 unique options stays preserved',
          options: ['A', 'B', 'C', 'D', 'E', 'F', 'Correct G'],
          correctIndex: 6,
        },
        {
          kind: 'true_false',
          promptMd: 'Reversed English False-first options with True answer',
          options: ['False', 'True'],
          correctIndex: 1,
          explanationMd: 'True is canonicalized to index 0.',
        },
        {
          kind: 'true_false',
          promptMd: 'Reversed English False-first options with False answer',
          options: ['False', 'True'],
          correctIndex: 0,
          explanationMd: 'False is canonicalized to index 1.',
        },
        {
          kind: 'true_false',
          promptMd: 'Reversed Vietnamese Sai-first options with Đúng answer',
          options: ['Sai', 'Đúng'],
          correctIndex: 1,
          explanationMd: 'Đúng is canonicalized to index 0.',
        },
      ],
    });

    const quiz = parseAiQuizSetJson(raw, SAMPLE_LECTURES, {
      scopeKind: 'lecture',
      scopeId: 'lec_algo_1',
    });
    expect(quiz).not.toBeNull();
    expect(quiz!.questions).toHaveLength(5);

    const qDedup = quiz!.questions[0]!;
    expect(qDedup.options).toEqual(['Wrong', 'Right Answer', 'Other']);
    expect(qDedup.correctIndex).toBe(1);
    expect(qDedup.options![qDedup.correctIndex!]).toBe('Right Answer');

    const qBeyondCap = quiz!.questions[1]!;
    expect(qBeyondCap.options).toHaveLength(MAX_MCQ_OPTIONS);
    expect(qBeyondCap.options![qBeyondCap.correctIndex!]).toBe('Correct G');

    const qTfTrue = quiz!.questions[2]!;
    expect(qTfTrue.options).toEqual(['True', 'False']);
    expect(qTfTrue.correctIndex).toBe(0);
    expect(qTfTrue.modelAnswerMd).toBe('True');

    const qTfFalse = quiz!.questions[3]!;
    expect(qTfFalse.options).toEqual(['True', 'False']);
    expect(qTfFalse.correctIndex).toBe(1);
    expect(qTfFalse.modelAnswerMd).toBe('False');

    const qTfVi = quiz!.questions[4]!;
    expect(qTfVi.options).toEqual(['Đúng', 'Sai']);
    expect(qTfVi.correctIndex).toBe(0);
    expect(qTfVi.modelAnswerMd).toBe('Đúng');
  });

  it('MEDIUM-6: parses unfenced pretty-printed JSON containing multiple inner Markdown code fences', () => {
    const unfencedDeckJson = JSON.stringify(
      {
        title: 'Coding Flashcards',
        cards: [
          {
            frontMd: 'Python list comprehension',
            backMd: 'Use:\n```python\nsquares = [x * x for x in range(5)]\n```',
          },
          {
            frontMd: 'JS arrow function',
            backMd: 'Use:\n```js\nconst add = (a, b) => a + b;\n```',
          },
        ],
      },
      null,
      2,
    );

    expect(extractBalancedJsonObject(unfencedDeckJson)).toBe(unfencedDeckJson);
    const deck = parseAiFlashcardDeckJson(unfencedDeckJson, SAMPLE_LECTURES, {
      scopeKind: 'lecture',
      scopeId: 'lec_algo_1',
    });
    expect(deck).not.toBeNull();
    expect(deck!.cards).toHaveLength(2);
    expect(deck!.cards[0]!.backMd).toContain('```python');
    expect(deck!.cards[1]!.backMd).toContain('```js');
  });

  it('MEDIUM-2: mergeFlashcardDeckWithLatest preserves concurrent manual/missed cards, newer SRS, and never starves AI cards', () => {
    const generated: StudioFlashcardDeck = {
      id: 'deck_gen',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_algo_1',
      title: 'Refreshed Deck',
      language: 'en',
      cards: [
        makeCard({
          id: 'ai_1',
          frontMd: 'Dijkstra Algorithm',
          backMd: 'Updated AI definition',
          origin: 'ai',
          srs: createInitialFlashcardSrs(NOW),
          createdAt: NOW,
          updatedAt: NOW + 5000,
        }),
        makeCard({
          id: 'ai_2',
          frontMd: 'Bellman-Ford',
          backMd: 'Handles negative weights',
          origin: 'ai',
          srs: createInitialFlashcardSrs(NOW),
          createdAt: NOW,
          updatedAt: NOW + 5000,
        }),
      ],
      createdAt: NOW,
      updatedAt: NOW + 5000,
      sourceSignature: 'sig_new',
    };

    const latest: StudioFlashcardDeck = {
      id: 'deck_persisted',
      schemaVersion: 1,
      scopeKind: 'lecture',
      scopeId: 'lec_algo_1',
      title: 'Old Title',
      language: 'en',
      cards: [
        makeCard({
          id: 'fc_manual_concurrent',
          frontMd: 'Concurrent Manual Card',
          backMd: 'Added while AI was running',
          origin: 'manual',
          createdAt: NOW + 2000,
          updatedAt: NOW + 2000,
        }),
        makeCard({
          id: 'fc_missed_concurrent',
          frontMd: 'Concurrent Missed Question',
          backMd: 'Synced from quiz while refreshing',
          origin: 'quiz_missed',
          createdAt: NOW + 2500,
          updatedAt: NOW + 2500,
        }),
        makeCard({
          id: 'fc_dijkstra_live',
          frontMd: 'Dijkstra Algorithm',
          backMd: 'Old back',
          origin: 'ai',
          srs: {
            repetitions: 2,
            intervalDays: 6,
            easeFactor: 2.5,
            dueAt: NOW + 6 * DAY_MS,
            lapses: 0,
            lastReviewedAt: NOW + 3000,
          },
          createdAt: NOW - 2000,
          updatedAt: NOW + 3000,
        }),
      ],
      createdAt: NOW - 5000,
      updatedAt: NOW + 3000,
      sourceSignature: 'sig_old',
    };

    expect(mergeFlashcardDeckWithLatest(generated, null)).toBe(generated);

    const merged = mergeFlashcardDeckWithLatest(generated, latest);
    expect(merged.id).toBe('deck_persisted');
    expect(merged.createdAt).toBe(NOW - 5000);
    expect(merged.cards.some((c) => c.id === 'fc_manual_concurrent' && c.origin === 'manual')).toBe(
      true,
    );
    expect(
      merged.cards.some((c) => c.id === 'fc_missed_concurrent' && c.origin === 'quiz_missed'),
    ).toBe(true);
    expect(merged.cards.some((c) => c.frontMd === 'Bellman-Ford' && c.origin === 'ai')).toBe(true);

    const dijkstra = merged.cards.find((c) => c.frontMd === 'Dijkstra Algorithm')!;
    expect(dijkstra.id).toBe('fc_dijkstra_live');
    expect(dijkstra.backMd).toBe('Updated AI definition');
    expect(dijkstra.srs.repetitions).toBe(2);
    expect(dijkstra.srs.intervalDays).toBe(6);
    expect(dijkstra.srs.lastReviewedAt).toBe(NOW + 3000);

    // 65 manual cards in latest must NOT exceed MAX_FLASHCARD_COUNT or starve AI cards
    const manyManualLatest: StudioFlashcardDeck = {
      ...latest,
      cards: Array.from({ length: 65 }, (_, idx) =>
        makeCard({
          id: `manual_${idx}`,
          frontMd: `Manual Card ${idx}`,
          backMd: `Back ${idx}`,
          origin: 'manual',
          updatedAt: NOW + idx,
        }),
      ),
    };
    const boundedMerge = mergeFlashcardDeckWithLatest(generated, manyManualLatest);
    expect(boundedMerge.cards.length).toBe(MAX_FLASHCARD_COUNT);
    expect(boundedMerge.cards.filter((c) => c.origin === 'ai')).toHaveLength(2);
  });
});
