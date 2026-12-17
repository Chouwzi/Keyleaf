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
  StudioFlashcardDeck,
  StudioQuizSet,
  StudioScopeKind,
  StudioScopePrivacyInfo,
} from '../../../shared/studioArtifactTypes';
import {
  buildFlashcardsFromMissedQuiz,
  countDeckStats,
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
  saveQuiz: (nextQuiz: StudioQuizSet) => Promise<void>;
  saveDeck: (nextDeck: StudioFlashcardDeck) => Promise<void>;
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
    await params.saveQuiz(res.quiz);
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
    await params.saveDeck(res.deck);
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

  const handleSaveQuiz = useCallback(
    async (nextQuiz: StudioQuizSet) => {
      const startEpoch = activeScopeEpochRef.current;
      setQuiz(nextQuiz);
      await studioArtifacts?.saveQuiz(nextQuiz);
      if (activeScopeEpochRef.current === startEpoch) onSummaryChanged?.();
    },
    [activeScopeEpochRef, onSummaryChanged, setQuiz, studioArtifacts],
  );

  const handleSaveDeck = useCallback(
    async (nextDeck: StudioFlashcardDeck) => {
      const startEpoch = activeScopeEpochRef.current;
      setDeck(nextDeck);
      await studioArtifacts?.saveFlashcardDeck(nextDeck);
      if (activeScopeEpochRef.current === startEpoch) onSummaryChanged?.();
    },
    [activeScopeEpochRef, onSummaryChanged, setDeck, studioArtifacts],
  );

  const genParams = useMemo<PracticeGenerationParams>(
    () => ({
      scopeKind,
      scopeId,
      noteLanguage,
      studioArtifacts,
      activeScopeEpochRef,
      deckRef,
      saveQuiz: handleSaveQuiz,
      saveDeck: handleSaveDeck,
      pushToast,
      quizGeneratedMsg: t('studio.practice.quizGeneratedToast'),
      quizOfflineMsg: t('studio.practice.quizOfflineToast'),
      cardsGeneratedMsg: t('studio.practice.cardsGeneratedToast'),
      cardsOfflineMsg: t('studio.practice.cardsOfflineToast'),
    }),
    [
      activeScopeEpochRef,
      deckRef,
      handleSaveDeck,
      handleSaveQuiz,
      noteLanguage,
      pushToast,
      scopeId,
      scopeKind,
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

  const handleAddMissedToFlashcards = useCallback(
    async (currentQuiz: StudioQuizSet) => {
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
      pushToast({
        kind: 'success',
        icon: 'check',
        title: t('studio.practice.missedAddedToast', { count: addedCount }),
      });
    },
    [deckRef, handleSaveDeck, pushToast, t],
  );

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
