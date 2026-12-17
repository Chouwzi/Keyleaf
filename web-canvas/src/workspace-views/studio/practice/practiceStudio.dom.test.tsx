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
import { createInitialFlashcardSrs } from '../../../shared/studioPracticeEngine';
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

    // Generate Quiz
    await clickEl(container!.querySelector('[data-testid="quiz-generate-btn"]')!);
    await flushUi();
    expect(spies.generateQuiz).toHaveBeenCalledTimes(1);
    expect(spies.saveQuiz).toHaveBeenCalledTimes(1);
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
});
