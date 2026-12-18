// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  StudioArtifactsBridge,
  StudioFlashcardGenerateResult,
  StudioQuizGenerateResult,
} from '../../../bridge-client';
import { I18nProvider, writeStoredLanguage } from '../../../i18n';
import type {
  StudioFlashcardDeck,
  StudioQuizSet,
  StudioScopePrivacyInfo,
} from '../../../shared/studioArtifactTypes';
import {
  createInitialFlashcardSrs,
  MAX_FLASHCARD_COUNT,
  MAX_MANUAL_CARD_CHARS,
} from '../../../shared/studioPracticeEngine';
import { ToastProvider, ToastViewport } from '../../../ui-primitives';
import { PracticeStudioView, type PracticeStudioViewProps } from './PracticeStudioView';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

const BASE_PRIVACY: StudioScopePrivacyInfo = {
  excludedPrivateCount: 0,
  publicBlockCount: 6,
  privacyUnavailable: false,
  sourceSignature: 'sig_practice_1',
};

function makeSampleQuiz(nowMs = Date.now()): StudioQuizSet {
  return {
    id: 'quiz_sample_1',
    schemaVersion: 1,
    scopeKind: 'lecture',
    scopeId: 'lec_1',
    title: 'Shortest Paths',
    difficulty: 'standard',
    language: 'en',
    questions: [
      {
        id: 'q_mcq',
        kind: 'mcq',
        promptMd: 'Which constraint is required for **Dijkstra**?',
        options: [
          'Non-negative edge weights',
          'Negative cycles present',
          'Unweighted tree only',
          'Complete bipartite graph',
        ],
        correctIndex: 0,
        modelAnswerMd: 'Non-negative edge weights',
        explanationMd: 'Dijkstra relies on non-negative weights so settled distances never decrease.',
        topicHeading: 'Dijkstra',
        sourceRef: {
          lectureId: 'lec_1',
          lectureTitle: 'Shortest Paths',
          blockId: 'b1',
          audioStartMs: 65_000,
        },
      },
      {
        id: 'q_tf',
        kind: 'true_false',
        promptMd: 'Bellman-Ford detects negative cycles.',
        options: ['True', 'False'],
        correctIndex: 0,
        modelAnswerMd: 'True',
        explanationMd: 'A V-th relaxation pass detects any reachable negative cycle.',
        topicHeading: 'Bellman-Ford',
      },
      {
        id: 'q_short',
        kind: 'short_answer',
        promptMd: 'Write the edge relaxation condition.',
        modelAnswerMd: '$d[u] + w(u, v) < d[v]$',
        explanationMd: 'Relaxation updates $d[v]$ whenever a shorter path via $u$ is found.',
        topicHeading: 'Relaxation',
      },
    ],
    createdAt: nowMs,
    updatedAt: nowMs,
    sourceSignature: 'sig_practice_1',
  };
}

function makeSampleDeck(nowMs = Date.now()): StudioFlashcardDeck {
  return {
    id: 'deck_sample_1',
    schemaVersion: 1,
    scopeKind: 'lecture',
    scopeId: 'lec_1',
    title: 'Shortest Paths',
    language: 'en',
    cards: [
      {
        id: 'fc_1',
        frontMd: 'Dijkstra time complexity',
        backMd: '$O((V + E) \\log V)$ with a binary heap.',
        topicHeading: 'Dijkstra',
        sourceRef: {
          lectureId: 'lec_1',
          lectureTitle: 'Shortest Paths',
          blockId: 'b3',
          audioStartMs: 140_000,
        },
        srs: createInitialFlashcardSrs(nowMs - 1000),
        origin: 'ai',
        createdAt: nowMs - 1000,
        updatedAt: nowMs - 1000,
      },
    ],
    createdAt: nowMs - 1000,
    updatedAt: nowMs - 1000,
    sourceSignature: 'sig_practice_1',
  };
}

function createFakeBridge(initial?: {
  quizzes?: StudioQuizSet[];
  decks?: StudioFlashcardDeck[];
  generatedQuiz?: StudioQuizSet | null;
  generatedDeck?: StudioFlashcardDeck | null;
}) {
  const quizzes = new Map<string, StudioQuizSet>(
    (initial?.quizzes ?? []).map((q) => [q.id, q]),
  );
  const decks = new Map<string, StudioFlashcardDeck>(
    (initial?.decks ?? []).map((d) => [d.id, d]),
  );

  const listQuizzes = vi.fn(async () => [...quizzes.values()]);
  const saveQuiz = vi.fn(async (quiz: StudioQuizSet) => {
    quizzes.set(quiz.id, quiz);
    return quiz;
  });
  const generateQuiz = vi.fn(async (): Promise<StudioQuizGenerateResult> => ({
    quiz: initial?.generatedQuiz !== undefined ? initial.generatedQuiz : makeSampleQuiz(),
    privacy: BASE_PRIVACY,
    usedAi: true,
  }));

  const listFlashcardDecks = vi.fn(async () => [...decks.values()]);
  const saveFlashcardDeck = vi.fn(async (deck: StudioFlashcardDeck) => {
    decks.set(deck.id, deck);
    return deck;
  });
  const generateFlashcards = vi.fn(async (): Promise<StudioFlashcardGenerateResult> => ({
    deck: initial?.generatedDeck !== undefined ? initial.generatedDeck : makeSampleDeck(),
    privacy: BASE_PRIVACY,
    usedAi: true,
  }));

  const bridge = {
    listQuizzes,
    saveQuiz,
    generateQuiz,
    listFlashcardDecks,
    saveFlashcardDeck,
    generateFlashcards,
  } as unknown as StudioArtifactsBridge;

  return {
    bridge,
    quizzes,
    decks,
    spies: {
      listQuizzes,
      saveQuiz,
      generateQuiz,
      listFlashcardDecks,
      saveFlashcardDeck,
      generateFlashcards,
    },
  };
}

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 15));
  });
}

async function clickEl(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

async function setTextareaValue(el: HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
}

function renderPractice(props: PracticeStudioViewProps): void {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root!.render(
      <I18nProvider>
        <ToastProvider>
          <PracticeStudioView {...props} />
          <ToastViewport />
        </ToastProvider>
      </I18nProvider>,
    );
  });
}

beforeEach(() => {
  writeStoredLanguage('en');
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  Object.defineProperty(navigator, 'clipboard', {
    writable: true,
    configurable: true,
    value: {
      writeText: vi.fn(async () => undefined),
    },
  });
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  vi.restoreAllMocks();
});

describe('PracticeStudioView — Full Quiz + Flashcards SRS DOM Flows', () => {
  it('generates a quiz, completes MCQ + T/F + Short Answer self-grade, syncs missed items to Flashcards, and reviews with SM-2', async () => {
    const { bridge, decks, spies } = createFakeBridge();
    const onSummaryChanged = vi.fn();
    const onExploreInAi = vi.fn();
    const onPeekSource = vi.fn();

    renderPractice({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      scopeTitle: 'Shortest Paths',
      isCompact: false,
      privacy: BASE_PRIVACY,
      studioArtifacts: bridge,
      onSummaryChanged,
      onExploreInAi,
      onPeekSource,
    });
    await flushUi();

    expect(container!.querySelector('[data-testid="quiz-empty-state"]')).not.toBeNull();

    // Generate Quiz — bridge already persists under scopeEpoch, so UI must NOT call saveQuiz redundantly (HIGH-1)
    await clickEl(container!.querySelector('[data-testid="quiz-generate-btn"]')!);
    await flushUi();
    expect(spies.generateQuiz).toHaveBeenCalledTimes(1);
    expect(spies.saveQuiz).not.toHaveBeenCalled();
    expect(onSummaryChanged).toHaveBeenCalled();

    // Source peek + Ask AI on Q1 (MCQ)
    await clickEl(container!.querySelector('[data-testid="quiz-source-pill"]')!);
    expect(onPeekSource).toHaveBeenCalledWith(
      expect.objectContaining({ lectureId: 'lec_1', blockId: 'b1', audioStartMs: 65_000 }),
    );
    await clickEl(container!.querySelector('[data-testid="quiz-ask-ai-btn"]')!);
    expect(onExploreInAi).toHaveBeenCalledTimes(1);

    // Copy Quiz (.md)
    await clickEl(container!.querySelector('[data-testid="quiz-copy-md-btn"]')!);
    await flushUi();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      expect.stringContaining('# Shortest Paths'),
    );

    // Q1 MCQ: select WRONG option (index 1) so it becomes missed
    await clickEl(container!.querySelector('[data-testid="quiz-option-1"]')!);
    await flushUi();
    expect(container!.querySelector('[data-testid="quiz-explanation-panel"]')).not.toBeNull();

    // Next -> Q2 True/False: select True (index 0 = correct)
    await clickEl(container!.querySelector('[data-testid="quiz-next-btn"]')!);
    await flushUi();
    await clickEl(container!.querySelector('[data-testid="quiz-option-0"]')!);
    await flushUi();

    // Next -> Q3 Short Answer: type draft, reveal model answer, self-grade Partial
    await clickEl(container!.querySelector('[data-testid="quiz-next-btn"]')!);
    await flushUi();
    const shortInput = container!.querySelector<HTMLTextAreaElement>(
      '[data-testid="quiz-short-answer-input"]',
    )!;
    await setTextareaValue(shortInput, 'Check if d[u] + w < d[v]');
    await clickEl(container!.querySelector('[data-testid="quiz-reveal-answer-btn"]')!);
    await flushUi();
    expect(container!.querySelector('[data-testid="quiz-model-answer-panel"]')).not.toBeNull();
    await clickEl(container!.querySelector('[data-testid="quiz-grade-partial"]')!);
    await flushUi();

    // Finish Quiz -> Results Summary
    await clickEl(container!.querySelector('[data-testid="quiz-finish-btn"]')!);
    await flushUi();
    const summary = container!.querySelector('[data-testid="quiz-summary-stage"]');
    expect(summary).not.toBeNull();
    expect(container!.querySelector('[data-testid="quiz-score-summary"]')?.textContent).toContain(
      '1 / 3 correct (33%)',
    );

    // One-click "Add 2 missed to Flashcards"
    const addMissedBtn = container!.querySelector('[data-testid="quiz-add-missed-flashcards-btn"]')!;
    expect(addMissedBtn.textContent).toContain('2');
    await clickEl(addMissedBtn);
    await flushUi();

    expect(spies.saveFlashcardDeck).toHaveBeenCalledTimes(1);
    const savedDeck = [...decks.values()][0]!;
    expect(savedDeck.cards).toHaveLength(2);
    expect(savedDeck.cards.every((c) => c.origin === 'quiz_missed')).toBe(true);

    // Switch to Flashcards tab
    await clickEl(container!.querySelector('[data-testid="practice-tab-flashcards"]')!);
    await flushUi();
    expect(container!.querySelector('[data-testid="flashcards-study-stage"]')).not.toBeNull();

    // Flip card via Space key & verify back + Ask AI button
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      await Promise.resolve();
    });
    expect(container!.querySelector('[data-testid="flashcard-back-section"]')).not.toBeNull();
    await clickEl(container!.querySelector('[data-testid="flashcard-ask-ai-btn"]')!);
    expect(onExploreInAi).toHaveBeenCalledTimes(2);

    // Rate "Good" -> updates SM-2 SRS & persists
    await clickEl(container!.querySelector('[data-testid="flashcard-rate-good"]')!);
    await flushUi();
    const updatedDeck = [...decks.values()][0]!;
    expect(updatedDeck.cards[0]!.srs.repetitions).toBe(1);
    expect(updatedDeck.cards[0]!.srs.intervalDays).toBe(1);
    expect(updatedDeck.cards[0]!.srs.dueAt).toBeGreaterThan(Date.now());

    // Flip second due card via click & rate "Easy" -> triggers "All caught up" state
    await clickEl(container!.querySelector('[data-testid="flashcard-show-answer-btn"]')!);
    await flushUi();
    await clickEl(container!.querySelector('[data-testid="flashcard-rate-easy"]')!);
    await flushUi();
    expect(container!.querySelector('[data-testid="flashcards-all-caught-up"]')).not.toBeNull();

    // Clicking "Review all cards" re-enters the full deck
    await clickEl(container!.querySelector('[data-testid="flashcards-review-all-btn"]')!);
    await flushUi();
    expect(container!.querySelector('[data-testid="flashcard-stage-card"]')).not.toBeNull();
  });

  it('supports adding, editing, deleting manual flashcards, exporting TSV, and passes UX invariants', async () => {
    const initialDeck = makeSampleDeck();
    const { bridge, decks } = createFakeBridge({ decks: [initialDeck] });

    renderPractice({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      scopeTitle: 'Shortest Paths',
      isCompact: false,
      privacy: BASE_PRIVACY,
      studioArtifacts: bridge,
    });
    await flushUi();

    // Switch to Flashcards tab
    await clickEl(container!.querySelector('[data-testid="practice-tab-flashcards"]')!);
    await flushUi();

    // Add manual card
    await clickEl(container!.querySelector('[data-testid="flashcards-add-card-btn"]')!);
    await flushUi();
    await setTextareaValue(
      container!.querySelector<HTMLTextAreaElement>('[data-testid="flashcard-add-front-input"]')!,
      'A* heuristic requirement',
    );
    await setTextareaValue(
      container!.querySelector<HTMLTextAreaElement>('[data-testid="flashcard-add-back-input"]')!,
      'Must be admissible (never overestimate remaining cost).',
    );
    await clickEl(container!.querySelector('[data-testid="flashcard-add-save-btn"]')!);
    await flushUi();

    let currentDeck = decks.get(initialDeck.id)!;
    expect(currentDeck.cards).toHaveLength(2);
    const manualCard = currentDeck.cards.find((c) => c.origin === 'manual')!;
    expect(manualCard.frontMd).toBe('A* heuristic requirement');

    // Switch to Edit deck mode -> Edit manual card -> Delete original card
    await clickEl(container!.querySelector('[data-testid="flashcards-mode-edit"]')!);
    await flushUi();

    await clickEl(container!.querySelector(`[data-testid="flashcard-edit-btn-${manualCard.id}"]`)!);
    await flushUi();
    await setTextareaValue(
      container!.querySelector<HTMLTextAreaElement>(
        `[data-testid="flashcard-edit-${manualCard.id}-back-input"]`,
      )!,
      'Admissible and consistent for optimal graph search.',
    );
    await clickEl(
      container!.querySelector(`[data-testid="flashcard-edit-${manualCard.id}-save-btn"]`)!,
    );
    await flushUi();

    currentDeck = decks.get(initialDeck.id)!;
    expect(currentDeck.cards.find((c) => c.id === manualCard.id)?.backMd).toBe(
      'Admissible and consistent for optimal graph search.',
    );

    // Delete first card
    await clickEl(container!.querySelector('[data-testid="flashcard-delete-btn-fc_1"]')!);
    await flushUi();
    currentDeck = decks.get(initialDeck.id)!;
    expect(currentDeck.cards).toHaveLength(1);

    // Export TSV (verify clipboard fallback when createObjectURL is unavailable or download succeeds)
    const origCreateObjectURL = URL.createObjectURL;
    Object.defineProperty(URL, 'createObjectURL', { value: undefined, configurable: true });
    await clickEl(container!.querySelector('[data-testid="flashcards-export-tsv-btn"]')!);
    await flushUi();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      expect.stringContaining('A* heuristic requirement\tAdmissible and consistent'),
    );
    Object.defineProperty(URL, 'createObjectURL', { value: origCreateObjectURL, configurable: true });

    // Strict UX compliance checks on rendered DOM
    expect(container!.textContent).not.toMatch(/\bAcademic\b/i);
    expect(container!.querySelector('select')).toBeNull();
    expect(container!.querySelector('input[type="checkbox"]')).toBeNull();
    expect(container!.querySelector('input[type="range"]')).toBeNull();
    expect(container!.querySelector('[title]')).toBeNull();
  });

  it('handles privacy-empty state and resets stale artifacts on accountScopeKey switch', async () => {
    const initialQuiz = makeSampleQuiz();
    const { bridge, spies } = createFakeBridge({ quizzes: [initialQuiz] });

    renderPractice({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      scopeTitle: 'Shortest Paths',
      accountScopeKey: 'user_a',
      isCompact: false,
      privacy: BASE_PRIVACY,
      studioArtifacts: bridge,
    });
    await flushUi();
    expect(container!.querySelector('[data-testid="quiz-question-card"]')).not.toBeNull();

    // Switch account -> listQuizzes returns empty for user_b, stale quiz is cleared
    spies.listQuizzes.mockResolvedValueOnce([]);
    spies.listFlashcardDecks.mockResolvedValueOnce([]);
    renderPractice({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      scopeTitle: 'Shortest Paths',
      accountScopeKey: 'user_b',
      isCompact: false,
      privacy: {
        excludedPrivateCount: 2,
        publicBlockCount: 0,
        privacyUnavailable: true,
        sourceSignature: 'sig_empty',
      },
      studioArtifacts: bridge,
    });
    await flushUi();

    expect(container!.querySelector('[data-testid="practice-privacy-empty"]')).not.toBeNull();
    expect(container!.querySelector('[data-testid="quiz-question-card"]')).toBeNull();
    const genBtn = container!.querySelector<HTMLButtonElement>('[data-testid="quiz-generate-btn"]')!;
    expect(genBtn.disabled).toBe(true);
  });

  it('HIGH-1: skips redundant save* after generate* and aborts post-unmount commits/toasts via epoch guard', async () => {
    // 1. Fresh generateFlashcards without concurrent edits must NOT call redundant saveFlashcardDeck
    const cleanDeckBridge = createFakeBridge();
    const cleanOnSummaryChanged = vi.fn();
    renderPractice({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      scopeTitle: 'Shortest Paths',
      isCompact: false,
      privacy: BASE_PRIVACY,
      studioArtifacts: cleanDeckBridge.bridge,
      onSummaryChanged: cleanOnSummaryChanged,
    });
    await flushUi();

    await clickEl(container!.querySelector('[data-testid="practice-tab-flashcards"]')!);
    await flushUi();
    await clickEl(container!.querySelector('[data-testid="flashcards-generate-btn"]')!);
    await flushUi();

    expect(cleanDeckBridge.spies.generateFlashcards).toHaveBeenCalledTimes(1);
    expect(cleanDeckBridge.spies.saveFlashcardDeck).not.toHaveBeenCalled();
    expect(cleanOnSummaryChanged).toHaveBeenCalledTimes(1);
    expect(container!.querySelector('[data-testid="flashcard-stage-card"]')).not.toBeNull();

    // 2. Unmounting mid-flight aborts post-unmount state commits, saves, and summary callbacks
    let resolveQuiz!: (value: StudioQuizGenerateResult) => void;
    const pendingQuizPromise = new Promise<StudioQuizGenerateResult>((resolve) => {
      resolveQuiz = resolve;
    });
    const { bridge, spies } = createFakeBridge();
    spies.generateQuiz.mockImplementationOnce(() => pendingQuizPromise);
    const onSummaryChanged = vi.fn();

    renderPractice({
      scopeKind: 'lecture',
      scopeId: 'lec_2',
      scopeTitle: 'Shortest Paths',
      isCompact: false,
      privacy: BASE_PRIVACY,
      studioArtifacts: bridge,
      onSummaryChanged,
    });
    await flushUi();
    await clickEl(container!.querySelector('[data-testid="practice-tab-quiz"]')!);
    await flushUi();

    await clickEl(container!.querySelector('[data-testid="quiz-generate-btn"]')!);
    expect(spies.generateQuiz).toHaveBeenCalledTimes(1);

    act(() => {
      root!.unmount();
    });
    root = null;

    resolveQuiz({
      quiz: makeSampleQuiz(),
      privacy: BASE_PRIVACY,
      usedAi: true,
    });
    await flushUi();

    expect(spies.saveQuiz).not.toHaveBeenCalled();
    expect(onSummaryChanged).not.toHaveBeenCalled();
  });

  it('MEDIUM-2: preserves concurrent manual cards and SRS reviews added while generateFlashcards is in flight', async () => {
    const baseNow = Date.now();
    const initialDeck = makeSampleDeck(baseNow);
    let resolveDeck!: (value: StudioFlashcardGenerateResult) => void;
    const pendingDeckPromise = new Promise<StudioFlashcardGenerateResult>((resolve) => {
      resolveDeck = resolve;
    });
    const { bridge, decks, spies } = createFakeBridge({ decks: [initialDeck] });
    spies.generateFlashcards.mockImplementationOnce(() => pendingDeckPromise);

    renderPractice({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      scopeTitle: 'Shortest Paths',
      isCompact: false,
      privacy: BASE_PRIVACY,
      studioArtifacts: bridge,
    });
    await flushUi();

    await clickEl(container!.querySelector('[data-testid="practice-tab-flashcards"]')!);
    await flushUi();

    // Kick off Refresh Flashcards (stays pending)
    await clickEl(container!.querySelector('[data-testid="flashcards-generate-btn"]')!);
    expect(spies.generateFlashcards).toHaveBeenCalledTimes(1);

    // While refresh is in flight, user reviews fc_1 ("Good") AND adds a manual card
    await clickEl(container!.querySelector('[data-testid="flashcard-show-answer-btn"]')!);
    await flushUi();
    await clickEl(container!.querySelector('[data-testid="flashcard-rate-good"]')!);
    await flushUi();

    await clickEl(container!.querySelector('[data-testid="flashcards-add-card-btn"]')!);
    await flushUi();
    await setTextareaValue(
      container!.querySelector<HTMLTextAreaElement>('[data-testid="flashcard-add-front-input"]')!,
      'Concurrent User Card',
    );
    await setTextareaValue(
      container!.querySelector<HTMLTextAreaElement>('[data-testid="flashcard-add-back-input"]')!,
      'Must survive AI refresh!',
    );
    await clickEl(container!.querySelector('[data-testid="flashcard-add-save-btn"]')!);
    await flushUi();

    // Now the in-flight bridge generation resolves with stale pre-flight SRS & without the manual card
    resolveDeck({
      deck: {
        ...initialDeck,
        updatedAt: baseNow + 100,
        cards: [
          {
            ...initialDeck.cards[0]!,
            backMd: 'Refreshed AI explanation for Dijkstra',
            srs: createInitialFlashcardSrs(baseNow - 1000),
          },
          {
            id: 'fc_ai_new',
            frontMd: 'Bellman-Ford complexity',
            backMd: '$O(VE)$ time.',
            srs: createInitialFlashcardSrs(baseNow + 100),
            origin: 'ai',
            createdAt: baseNow + 100,
            updatedAt: baseNow + 100,
          },
        ],
      },
      privacy: BASE_PRIVACY,
      usedAi: true,
    });
    await flushUi();

    const finalDeck = decks.get(initialDeck.id)!;
    expect(finalDeck.cards.some((c) => c.frontMd === 'Concurrent User Card' && c.origin === 'manual')).toBe(
      true,
    );
    expect(finalDeck.cards.some((c) => c.frontMd === 'Bellman-Ford complexity')).toBe(true);
    const dijkstraCard = finalDeck.cards.find((c) => c.frontMd === 'Dijkstra time complexity')!;
    expect(dijkstraCard.backMd).toBe('Refreshed AI explanation for Dijkstra');
    expect(dijkstraCard.srs.repetitions).toBe(1);
    expect(dijkstraCard.srs.intervalDays).toBe(1);
  });

  it('MEDIUM-5 & LOW-3: renders localized True/False options and blocks hotkeys during modal, IME composition, or repeat', async () => {
    const customQuiz: StudioQuizSet = {
      ...makeSampleQuiz(),
      questions: [
        {
          id: 'q_tf_vi',
          kind: 'true_false',
          promptMd: 'Thuật toán Bellman-Ford xử lý được cạnh âm.',
          options: ['Đúng', 'Sai'],
          correctIndex: 0,
          modelAnswerMd: 'Đúng',
          explanationMd: 'Bellman-Ford duyệt V-1 lần.',
        },
      ],
    };
    const deck = makeSampleDeck();
    const { bridge, spies } = createFakeBridge({ quizzes: [customQuiz], decks: [deck] });

    renderPractice({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      scopeTitle: 'Shortest Paths',
      isCompact: false,
      privacy: BASE_PRIVACY,
      studioArtifacts: bridge,
    });
    await flushUi();

    // MEDIUM-5: True/False buttons render question.options verbatim
    expect(container!.querySelector('[data-testid="quiz-option-0"]')?.textContent).toContain('Đúng');
    expect(container!.querySelector('[data-testid="quiz-option-1"]')?.textContent).toContain('Sai');

    // LOW-3: open modal blocks Quiz numeric hotkeys
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
      await Promise.resolve();
    });
    expect(spies.saveQuiz).not.toHaveBeenCalled();

    // Remove modal, verify textbox/combobox target, isComposing, and repeat still block Quiz hotkeys
    modal.remove();
    const customTextbox = document.createElement('div');
    customTextbox.setAttribute('role', 'textbox');
    document.body.appendChild(customTextbox);
    const customCombobox = document.createElement('div');
    customCombobox.setAttribute('role', 'combobox');
    document.body.appendChild(customCombobox);

    await act(async () => {
      customTextbox.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
      customCombobox.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: '1', isComposing: true, bubbles: true }),
      );
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', repeat: true, bubbles: true }));
      await Promise.resolve();
    });
    customTextbox.remove();
    customCombobox.remove();
    expect(spies.saveQuiz).not.toHaveBeenCalled();

    // Switch to Flashcards and verify modal + isComposing + repeat block Space flip hotkey
    await clickEl(container!.querySelector('[data-testid="practice-tab-flashcards"]')!);
    await flushUi();

    const modal2 = document.createElement('div');
    modal2.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal2);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      await Promise.resolve();
    });
    expect(container!.querySelector('[data-testid="flashcard-back-section"]')).toBeNull();
    modal2.remove();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', code: 'Space', isComposing: true, bubbles: true }),
      );
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', code: 'Space', repeat: true, bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(container!.querySelector('[data-testid="flashcard-back-section"]')).toBeNull();
  });

  it('LOW-4: enforces MAX_MANUAL_CARD_CHARS maxLength and MAX_FLASHCARD_COUNT capacity on manual cards', async () => {
    const baseNow = Date.now();
    const smallDeck = makeSampleDeck(baseNow);
    const { bridge } = createFakeBridge({ decks: [smallDeck] });

    renderPractice({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      scopeTitle: 'Shortest Paths',
      isCompact: false,
      privacy: BASE_PRIVACY,
      studioArtifacts: bridge,
    });
    await flushUi();

    await clickEl(container!.querySelector('[data-testid="practice-tab-flashcards"]')!);
    await flushUi();

    await clickEl(container!.querySelector('[data-testid="flashcards-add-card-btn"]')!);
    await flushUi();

    const frontInput = container!.querySelector<HTMLTextAreaElement>(
      '[data-testid="flashcard-add-front-input"]',
    )!;
    const backInput = container!.querySelector<HTMLTextAreaElement>(
      '[data-testid="flashcard-add-back-input"]',
    )!;
    expect(frontInput.maxLength).toBe(MAX_MANUAL_CARD_CHARS);
    expect(backInput.maxLength).toBe(MAX_MANUAL_CARD_CHARS);

    // Render with a full deck at MAX_FLASHCARD_COUNT -> add button disabled
    const fullDeck: StudioFlashcardDeck = {
      ...smallDeck,
      id: 'deck_full',
      cards: Array.from({ length: MAX_FLASHCARD_COUNT }, (_, idx) => ({
        ...smallDeck.cards[0]!,
        id: `fc_full_${idx}`,
        frontMd: `Card ${idx}`,
      })),
    };
    const fullBridge = createFakeBridge({ decks: [fullDeck] });
    renderPractice({
      scopeKind: 'lecture',
      scopeId: 'lec_full',
      scopeTitle: 'Full Deck',
      isCompact: false,
      privacy: BASE_PRIVACY,
      studioArtifacts: fullBridge.bridge,
    });
    await flushUi();

    const addBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="flashcards-add-card-btn"]',
    )!;
    expect(addBtn.disabled).toBe(true);
  });
});
