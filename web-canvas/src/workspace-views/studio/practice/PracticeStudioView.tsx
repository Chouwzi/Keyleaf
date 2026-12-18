import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import type { StudioArtifactsBridge } from '../../../bridge-client';
import { useI18n } from '../../../i18n';
import type { NoteLanguage } from '../../../shared/noteLanguage';
import type {
  ArtifactSourceRef,
  QuizDifficulty,
  StudioFlashcard,
  StudioFlashcardDeck,
  StudioQuizSet,
  StudioScopeKind,
  StudioScopePrivacyInfo,
} from '../../../shared/studioArtifactTypes';
import {
  buildFlashcardsFromMissedQuiz,
  countDeckStats,
  mergeFlashcardDeckWithLatest,
} from '../../../shared/studioPracticeEngine';
import { Icon, SegmentedControl, useToast, type ToastInput } from '../../../ui-primitives';
import { FlashcardDeckView } from './FlashcardDeckView';
import { QuizModeView } from './QuizModeView';

export type PracticeStudioTab = 'quiz' | 'flashcards';

export interface PracticeStudioViewProps {
  scopeKind: StudioScopeKind;
  scopeId: string;
  scopeTitle: string;
  accountScopeKey?: string;
  isCompact: boolean;
  privacy: StudioScopePrivacyInfo;
  studioArtifacts?: StudioArtifactsBridge;
  noteLanguage?: NoteLanguage;
  onSummaryChanged?: () => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onExploreInAi?: (prompt: string) => void;
}

function areFlashcardCardsEquivalent(a: StudioFlashcard, b: StudioFlashcard): boolean {
  return (
    a.id === b.id &&
    a.frontMd === b.frontMd &&
    a.backMd === b.backMd &&
    a.origin === b.origin &&
    a.srs.repetitions === b.srs.repetitions &&
    a.srs.intervalDays === b.srs.intervalDays &&
    a.srs.easeFactor === b.srs.easeFactor &&
    a.srs.dueAt === b.srs.dueAt &&
    a.srs.lapses === b.srs.lapses &&
    a.srs.lastReviewedAt === b.srs.lastReviewedAt
  );
}

function areFlashcardDecksEquivalent(
  a: StudioFlashcardDeck,
  b: StudioFlashcardDeck,
): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.cards.length !== b.cards.length) return false;
  for (let i = 0; i < a.cards.length; i += 1) {
    if (!areFlashcardCardsEquivalent(a.cards[i]!, b.cards[i]!)) return false;
  }
  return true;
}

function pickLatestByUpdatedAt<T extends { updatedAt: number }>(list: readonly T[]): T | null {
  if (list.length === 0) return null;
  let latest = list[0]!;
  for (let i = 1; i < list.length; i += 1) {
    const candidate = list[i]!;
    if (candidate.updatedAt >= latest.updatedAt) {
      latest = candidate;
    }
  }
  return latest;
}

interface ScopeLoadCallbacks {
  isCurrent: () => boolean;
  onLoaded: (quiz: StudioQuizSet | null, deck: StudioFlashcardDeck | null) => void;
  onSettled: () => void;
}

function loadPracticeScopeData(
  studioArtifacts: StudioArtifactsBridge,
  scopeKind: StudioScopeKind,
  scopeId: string,
  callbacks: ScopeLoadCallbacks,
): void {
  const scope = { scopeKind, scopeId };
  const quizzesPromise = studioArtifacts.listQuizzes(scope);
  const decksPromise = studioArtifacts.listFlashcardDecks(scope);

  void Promise.all([quizzesPromise, decksPromise])
    .then(([quizzes, decks]) => {
      if (!callbacks.isCurrent()) return;
      callbacks.onLoaded(pickLatestByUpdatedAt(quizzes), pickLatestByUpdatedAt(decks));
    })
    .catch(() => {
      if (!callbacks.isCurrent()) return;
      callbacks.onLoaded(null, null);
    })
    .finally(() => {
      if (callbacks.isCurrent()) callbacks.onSettled();
    });
}

function usePracticeScopeData(params: {
  scopeKind: StudioScopeKind;
  scopeId: string;
  accountScopeKey?: string;
  studioArtifacts?: StudioArtifactsBridge;
}) {
  const { scopeKind, scopeId, accountScopeKey, studioArtifacts } = params;
  const [quiz, setQuiz] = useState<StudioQuizSet | null>(null);
  const [deck, setDeck] = useState<StudioFlashcardDeck | null>(null);
  const [loading, setLoading] = useState(true);
  const activeScopeEpochRef = useRef(0);
  const deckRef = useRef<StudioFlashcardDeck | null>(deck);
  deckRef.current = deck;

  useEffect(() => {
    let cancelled = false;
    activeScopeEpochRef.current += 1;
    const loadEpoch = activeScopeEpochRef.current;

    setLoading(true);
    setQuiz(null);
    setDeck(null);

    if (!studioArtifacts) {
      setLoading(false);
      return undefined;
    }

    loadPracticeScopeData(studioArtifacts, scopeKind, scopeId, {
      isCurrent: () => !cancelled && activeScopeEpochRef.current === loadEpoch,
      onLoaded: (nextQuiz, nextDeck) => {
        setQuiz(nextQuiz);
        setDeck(nextDeck);
      },
      onSettled: () => setLoading(false),
    });

    return () => {
      cancelled = true;
      activeScopeEpochRef.current += 1;
    };
  }, [accountScopeKey, scopeId, scopeKind, studioArtifacts]);

  return { quiz, setQuiz, deck, setDeck, loading, activeScopeEpochRef, deckRef };
}

interface PracticeGenerationParams {
  scopeKind: StudioScopeKind;
  scopeId: string;
  noteLanguage: NoteLanguage;
  studioArtifacts?: StudioArtifactsBridge;
  activeScopeEpochRef: MutableRefObject<number>;
  deckRef: MutableRefObject<StudioFlashcardDeck | null>;
  setQuiz: (nextQuiz: StudioQuizSet) => void;
  setDeck: (nextDeck: StudioFlashcardDeck) => void;
  onSummaryChanged?: () => void;
  pushToast: (toast: ToastInput) => void;
  quizGeneratedMsg: string;
  quizOfflineMsg: string;
  cardsGeneratedMsg: string;
  cardsOfflineMsg: string;
}

async function runQuizGenerateFlow(
  params: PracticeGenerationParams,
  options: { difficulty: QuizDifficulty; questionCount: number },
  setBusy: (value: boolean) => void,
): Promise<void> {
  if (!params.studioArtifacts) return;
  const startEpoch = params.activeScopeEpochRef.current;
  setBusy(true);
  try {
    const res = await params.studioArtifacts.generateQuiz(
      { scopeKind: params.scopeKind, scopeId: params.scopeId },
      {
        difficulty: options.difficulty,
        questionCount: options.questionCount,
        language: params.noteLanguage,
        useAi: true,
      },
    );
    if (params.activeScopeEpochRef.current !== startEpoch || !res.quiz) return;
    params.setQuiz(res.quiz);
    params.onSummaryChanged?.();
    const title = res.usedAi ? params.quizGeneratedMsg : params.quizOfflineMsg;
    params.pushToast({ kind: 'success', icon: 'check', title });
  } finally {
    if (params.activeScopeEpochRef.current === startEpoch) {
      setBusy(false);
    }
  }
}

async function runDeckGenerateFlow(
  params: PracticeGenerationParams,
  setBusy: (value: boolean) => void,
): Promise<void> {
  if (!params.studioArtifacts) return;
  const startEpoch = params.activeScopeEpochRef.current;
  setBusy(true);
  try {
    const res = await params.studioArtifacts.generateFlashcards(
      { scopeKind: params.scopeKind, scopeId: params.scopeId },
      {
        language: params.noteLanguage,
        useAi: true,
        existingDeck: params.deckRef.current,
      },
    );
    if (params.activeScopeEpochRef.current !== startEpoch || !res.deck) return;
    const mergedDeck = mergeFlashcardDeckWithLatest(res.deck, params.deckRef.current);
    params.deckRef.current = mergedDeck;
    params.setDeck(mergedDeck);
    if (!areFlashcardDecksEquivalent(mergedDeck, res.deck)) {
      try {
        await params.studioArtifacts.saveFlashcardDeck(mergedDeck);
      } catch {
        // Ignore bridge save failure so local state stays responsive
      }
      if (params.activeScopeEpochRef.current !== startEpoch) return;
    }
    params.onSummaryChanged?.();
    const title = res.usedAi ? params.cardsGeneratedMsg : params.cardsOfflineMsg;
    params.pushToast({ kind: 'success', icon: 'check', title });
  } finally {
    if (params.activeScopeEpochRef.current === startEpoch) {
      setBusy(false);
    }
  }
}

function PracticePrivacyBanner({ privacy }: { privacy: StudioScopePrivacyInfo }) {
  const { t } = useI18n();
  const isEmpty = privacy.privacyUnavailable || privacy.publicBlockCount === 0;
  if (!isEmpty) return null;

  const description = privacy.privacyUnavailable
    ? t('studio.privacyUnavailableDesc')
    : t('studio.noPublicNotesDesc');

  return (
    <div
      role="status"
      data-testid="practice-privacy-empty"
      className="flex items-start gap-2.5 rounded-[12px] border px-3.5 py-3 text-[13px] leading-[1.5]"
      style={{
        backgroundColor: 'var(--bg-rail)',
        borderColor: 'var(--border-hairline)',
        color: 'var(--text-secondary)',
      }}
    >
      <Icon name="lock" size={16} className="mt-0.5 shrink-0" />
      <div>
        <p className="m-0 font-semibold" style={{ color: 'var(--text-primary)' }}>
          {t('studio.noPublicNotesTitle')}
        </p>
        <p className="m-0 mt-0.5">{description}</p>
      </div>
    </div>
  );
}

interface PracticeHeaderProps {
  activeTab: PracticeStudioTab;
  dueCount: number;
  onChangeTab: (tab: PracticeStudioTab) => void;
}

function PracticeStudioHeader({ activeTab, dueCount, onChangeTab }: PracticeHeaderProps) {
  const { t } = useI18n();
  const tabOptions = useMemo(
    () => [
      {
        value: 'quiz' as const,
        label: t('studio.practice.tabQuiz'),
        testId: 'practice-tab-quiz',
      },
      {
        value: 'flashcards' as const,
        label: t('studio.practice.tabFlashcards'),
        badge: dueCount > 0 ? dueCount : undefined,
        testId: 'practice-tab-flashcards',
      },
    ],
    [dueCount, t],
  );

  return (
    <header
      className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border p-4"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="min-w-0">
        <h2
          className="m-0 text-[16px] font-semibold leading-snug tracking-[-0.015em]"
          style={{ color: 'var(--text-primary)' }}
        >
          {t('studio.practice.title')}
        </h2>
        <p className="m-0 mt-0.5 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
          {t('studio.practice.subtitle')}
        </p>
      </div>

      <SegmentedControl<PracticeStudioTab>
        ariaLabel={t('studio.practice.modeAria')}
        groupRole="tablist"
        size="sm"
        value={activeTab}
        onChange={onChangeTab}
        options={tabOptions}
      />
    </header>
  );
}

async function persistStudioArtifact(
  persistFn: (() => Promise<unknown>) | undefined,
  activeScopeEpochRef: MutableRefObject<number>,
  startEpoch: number,
  onSummaryChanged?: () => void,
): Promise<boolean> {
  try {
    await persistFn?.();
  } catch {
    return false;
  }
  if (activeScopeEpochRef.current === startEpoch) {
    onSummaryChanged?.();
    return true;
  }
  return false;
}

function usePracticePersistenceActions(params: {
  studioArtifacts?: StudioArtifactsBridge;
  activeScopeEpochRef: MutableRefObject<number>;
  deckRef: MutableRefObject<StudioFlashcardDeck | null>;
  setQuiz: (nextQuiz: StudioQuizSet) => void;
  setDeck: (nextDeck: StudioFlashcardDeck) => void;
  onSummaryChanged?: () => void;
  pushToast: (toast: ToastInput) => void;
}) {
  const { t } = useI18n();
  const {
    studioArtifacts,
    activeScopeEpochRef,
    deckRef,
    setQuiz,
    setDeck,
    onSummaryChanged,
    pushToast,
  } = params;

  const handleSaveQuiz = useCallback(
    async (nextQuiz: StudioQuizSet) => {
      const startEpoch = activeScopeEpochRef.current;
      setQuiz(nextQuiz);
      await persistStudioArtifact(
        studioArtifacts ? () => studioArtifacts.saveQuiz(nextQuiz) : undefined,
        activeScopeEpochRef,
        startEpoch,
        onSummaryChanged,
      );
    },
    [activeScopeEpochRef, onSummaryChanged, setQuiz, studioArtifacts],
  );

  const handleSaveDeck = useCallback(
    async (nextDeck: StudioFlashcardDeck) => {
      const startEpoch = activeScopeEpochRef.current;
      deckRef.current = nextDeck;
      setDeck(nextDeck);
      await persistStudioArtifact(
        studioArtifacts ? () => studioArtifacts.saveFlashcardDeck(nextDeck) : undefined,
        activeScopeEpochRef,
        startEpoch,
        onSummaryChanged,
      );
    },
    [activeScopeEpochRef, deckRef, onSummaryChanged, setDeck, studioArtifacts],
  );

  const handleAddMissedToFlashcards = useCallback(
    async (currentQuiz: StudioQuizSet) => {
      const startEpoch = activeScopeEpochRef.current;
      const { deck: nextDeck, addedCount } = buildFlashcardsFromMissedQuiz(
        currentQuiz,
        deckRef.current,
        Date.now(),
      );
      if (addedCount === 0) {
        pushToast({ kind: 'info', title: t('studio.practice.missedAlreadySynced') });
        return;
      }
      await handleSaveDeck(nextDeck);
      if (activeScopeEpochRef.current !== startEpoch) return;
      pushToast({
        kind: 'success',
        icon: 'check',
        title: t('studio.practice.missedAddedToast', { count: addedCount }),
      });
    },
    [activeScopeEpochRef, deckRef, handleSaveDeck, pushToast, t],
  );

  return { handleSaveQuiz, handleSaveDeck, handleAddMissedToFlashcards };
}

export function PracticeStudioView({
  scopeKind,
  scopeId,
  scopeTitle,
  accountScopeKey,
  isCompact,
  privacy,
  studioArtifacts,
  noteLanguage = 'auto',
  onSummaryChanged,
  onSeekAudio,
  onPeekSource,
  onExploreInAi,
}: PracticeStudioViewProps) {
  const { t } = useI18n();
  const { pushToast } = useToast();

  const [activeTab, setActiveTab] = useState<PracticeStudioTab>('quiz');
  const [generatingQuiz, setGeneratingQuiz] = useState(false);
  const [generatingDeck, setGeneratingDeck] = useState(false);

  const { quiz, setQuiz, deck, setDeck, loading, activeScopeEpochRef, deckRef } =
    usePracticeScopeData({ scopeKind, scopeId, accountScopeKey, studioArtifacts });

  useEffect(() => {
    setGeneratingQuiz(false);
    setGeneratingDeck(false);
  }, [accountScopeKey, scopeId, scopeKind]);

  const deckStats = useMemo(() => countDeckStats(deck), [deck]);

  const { handleSaveQuiz, handleSaveDeck, handleAddMissedToFlashcards } =
    usePracticePersistenceActions({
      studioArtifacts,
      activeScopeEpochRef,
      deckRef,
      setQuiz,
      setDeck,
      onSummaryChanged,
      pushToast,
    });

  const genParams = useMemo<PracticeGenerationParams>(
    () => ({
      scopeKind,
      scopeId,
      noteLanguage,
      studioArtifacts,
      activeScopeEpochRef,
      deckRef,
      setQuiz,
      setDeck,
      onSummaryChanged,
      pushToast,
      quizGeneratedMsg: t('studio.practice.quizGeneratedToast'),
      quizOfflineMsg: t('studio.practice.quizOfflineToast'),
      cardsGeneratedMsg: t('studio.practice.cardsGeneratedToast'),
      cardsOfflineMsg: t('studio.practice.cardsOfflineToast'),
    }),
    [
      activeScopeEpochRef,
      deckRef,
      noteLanguage,
      onSummaryChanged,
      pushToast,
      scopeId,
      scopeKind,
      setDeck,
      setQuiz,
      studioArtifacts,
      t,
    ],
  );

  const handleGenerateQuiz = useCallback(
    async (options: { difficulty: QuizDifficulty; questionCount: number }) => {
      if (generatingQuiz) return;
      await runQuizGenerateFlow(genParams, options, setGeneratingQuiz);
    },
    [genParams, generatingQuiz],
  );

  const handleGenerateDeck = useCallback(async () => {
    if (generatingDeck) return;
    await runDeckGenerateFlow(genParams, setGeneratingDeck);
  }, [genParams, generatingDeck]);

  const isPrivacyEmpty = privacy.privacyUnavailable || privacy.publicBlockCount === 0;
  const canGenerate = !isPrivacyEmpty && Boolean(studioArtifacts);

  return (
    <div
      data-testid="practice-studio-view"
      className="mx-auto flex w-full max-w-[840px] flex-col gap-4 pb-8"
    >
      <PracticeStudioHeader
        activeTab={activeTab}
        dueCount={deckStats.due}
        onChangeTab={setActiveTab}
      />

      <PracticePrivacyBanner privacy={privacy} />

      {activeTab === 'quiz' ? (
        <QuizModeView
          quiz={quiz}
          loading={loading}
          generating={generatingQuiz}
          canGenerate={canGenerate}
          isCompact={isCompact}
          onGenerate={handleGenerateQuiz}
          onSaveQuiz={handleSaveQuiz}
          onAddMissedToFlashcards={handleAddMissedToFlashcards}
          onSeekAudio={onSeekAudio}
          onPeekSource={onPeekSource}
          onExploreInAi={onExploreInAi}
        />
      ) : (
        <FlashcardDeckView
          scopeKind={scopeKind}
          scopeId={scopeId}
          scopeTitle={scopeTitle}
          noteLanguage={noteLanguage}
          sourceSignature={privacy.sourceSignature}
          deck={deck}
          loading={loading}
          generating={generatingDeck}
          canGenerate={canGenerate}
          isCompact={isCompact}
          onGenerate={handleGenerateDeck}
          onSaveDeck={handleSaveDeck}
          onSeekAudio={onSeekAudio}
          onPeekSource={onPeekSource}
          onExploreInAi={onExploreInAi}
        />
      )}
    </div>
  );
}

export default PracticeStudioView;
