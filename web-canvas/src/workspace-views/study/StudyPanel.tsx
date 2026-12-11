import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { NoteBlock } from '../../bridge-client/types';
import {
  buildPracticeQuestions,
  buildRecallPrompts,
  buildStudyCards,
  checkPracticeAnswer,
  formatStudyTimestamp,
  toAnkiText,
  type AnswerCheck,
  type PracticeQuestion,
  type RecallPrompt,
  type StudyCard,
  type StudyReviewGrade,
} from '../../shared/study/studyModel';
import { toSafeExportFilename } from '../../shared/noteFormatting';
import { cn, CustomButton, Icon } from '../../ui-primitives';
import { useStudyProgress, type CardReviewState } from './useStudyProgress';

export interface StudyHintRequest {
  lectureId: string;
  question: string;
  answer: string;
  attempt: string;
}

export interface StudyPanelProps {
  lectureId: string;
  lectureTitle: string;
  blocks: readonly NoteBlock[];
  onSeekAudio?: (lectureId: string, positionMs: number) => void;
  /** Builds a fresher deck; the saved notes still provide the fallback. */
  onRequestCards?: (lectureId: string) => Promise<StudyCard[]>;
  /** Supplies another hint ladder after the saved ones run out. */
  onRequestHints?: (request: StudyHintRequest) => Promise<string[]>;
  className?: string;
}

type StudyTab = 'recall' | 'cards' | 'practice';

const TABS: ReadonlyArray<{ value: StudyTab; label: string }> = [
  { value: 'recall', label: 'Recall' },
  { value: 'cards', label: 'Cards' },
  { value: 'practice', label: 'Practice' },
];

const GRADES: ReadonlyArray<{ value: StudyReviewGrade; label: string }> = [
  { value: 'again', label: 'Again' },
  { value: 'hard', label: 'Hard' },
  { value: 'good', label: 'Good' },
  { value: 'easy', label: 'Easy' },
];

const DAY_MS = 86_400_000;

function downloadTextFile(content: string, filename: string, mimeType: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return false;
  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  try {
    url = URL.createObjectURL(new Blob([content], { type: mimeType }));
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    if (anchor?.parentNode) anchor.parentNode.removeChild(anchor);
    if (url) {
      const stale = url;
      setTimeout(() => {
        try {
          URL.revokeObjectURL?.(stale);
        } catch {
          // Ignore teardown errors
        }
      }, 1000);
    }
  }
}

function SeekStamp({
  lectureId,
  startMs,
  onSeekAudio,
}: {
  lectureId: string;
  startMs: number;
  onSeekAudio?: (lectureId: string, positionMs: number) => void;
}) {
  if (!onSeekAudio) {
    return (
      <span
        className="shrink-0 font-mono text-[11px] tabular-nums"
        style={{ color: 'var(--text-muted)' }}
      >
        {formatStudyTimestamp(startMs)}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onSeekAudio(lectureId, startMs)}
      aria-label={`Play from ${formatStudyTimestamp(startMs)}`}
      className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded px-1.5 font-mono text-[11px] tabular-nums transition-colors duration-150 hover:bg-[var(--bg-hover)]"
      style={{ color: 'var(--accent-text)' }}
    >
      {formatStudyTimestamp(startMs)}
    </button>
  );
}

function EmptyStudyState({ message }: { message: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-8 text-center">
      <span
        aria-hidden="true"
        className="inline-flex size-9 items-center justify-center rounded-full"
        style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
      >
        <Icon name="book" size={16} />
      </span>
      <p className="m-0 max-w-[240px] text-[12.5px] leading-[1.5]" style={{ color: 'var(--text-secondary)' }}>
        {message}
      </p>
    </div>
  );
}

function StudyNote({
  lectureId,
  startMs,
  onSeekAudio,
  children,
}: {
  lectureId: string;
  startMs: number;
  onSeekAudio?: (lectureId: string, positionMs: number) => void;
  children: ReactNode;
}) {
  return (
    <li
      className="rounded-[9px] p-3"
      style={{
        backgroundColor: 'var(--bg-subtle)',
        border: '1px solid var(--border-hairline)',
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">{children}</div>
        <SeekStamp
          lectureId={lectureId}
          startMs={startMs}
          onSeekAudio={onSeekAudio}
        />
      </div>
    </li>
  );
}

function RecallList({
  prompts,
  lectureId,
  onSeekAudio,
}: {
  prompts: readonly RecallPrompt[];
  lectureId: string;
  onSeekAudio?: (lectureId: string, positionMs: number) => void;
}) {
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(() => new Set());

  if (prompts.length === 0) {
    return <EmptyStudyState message="Add a few notes and the recall prompts appear here." />;
  }

  const toggle = (id: string) => {
    setRevealed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
      {prompts.map((prompt) => {
        const isOpen = revealed.has(prompt.id);
        return (
          <StudyNote
            key={prompt.id}
            lectureId={lectureId}
            startMs={prompt.startMs}
            onSeekAudio={onSeekAudio}
          >
            <p className="m-0 text-[13px] font-semibold leading-[1.4]" style={{ color: 'var(--text-primary)' }}>
              {prompt.sectionTitle}
            </p>
            <p className="m-0 mt-1 text-[12.5px] leading-[1.55]" style={{ color: 'var(--text-secondary)' }}>
              {prompt.prompt}
            </p>
            {isOpen ? (
              <p
                className="m-0 mt-2 whitespace-pre-line text-[12.5px] leading-[1.6]"
                style={{ color: 'var(--text-primary)' }}
              >
                {prompt.answer}
              </p>
            ) : (
              <div aria-hidden="true" className="mt-2 flex flex-col gap-1.5" style={{ opacity: 0.5 }}>
                <span className="h-2 w-full rounded-full" style={{ backgroundColor: 'var(--border-strong)' }} />
                <span className="h-2 w-[78%] rounded-full" style={{ backgroundColor: 'var(--border-strong)' }} />
              </div>
            )}
            <CustomButton
              variant="ghost"
              visualSize="xs"
              pillClassName="mt-2 h-[32px] rounded-[7px] px-2.5"
              aria-expanded={isOpen}
              onClick={() => toggle(prompt.id)}
            >
              <span>{isOpen ? 'Cover answer' : 'Reveal answer'}</span>
            </CustomButton>
          </StudyNote>
        );
      })}
    </ul>
  );
}

function reviewLabel(state: CardReviewState | undefined, now: number): string | null {
  if (!state) return null;
  const days = Math.max(0, Math.ceil((state.nextReviewAt - now) / DAY_MS));
  if (days <= 0) return 'Due now';
  return days === 1 ? 'Review tomorrow' : `Review in ${days} days`;
}

function CardList({
  cards,
  lectureTitle,
  lectureId,
  onSeekAudio,
  onRefreshCards,
  refreshing,
}: {
  cards: readonly StudyCard[];
  lectureTitle: string;
  lectureId: string;
  onSeekAudio?: (lectureId: string, positionMs: number) => void;
  onRefreshCards?: (lectureId: string) => void;
  refreshing?: boolean;
}) {
  const { progress, grade } = useStudyProgress();
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(() => new Set());
  const [exported, setExported] = useState(false);
  const now = Date.now();

  if (cards.length === 0) {
    return <EmptyStudyState message="Cards appear once this session has saved notes." />;
  }

  const flip = (id: string) => {
    setFlipped((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const exportAnki = () => {
    const filename = toSafeExportFilename(`${lectureTitle} anki`, 'txt');
    const ok = downloadTextFile(toAnkiText(cards, lectureTitle), filename, 'text/plain;charset=utf-8');
    setExported(ok);
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
          {cards.length} {cards.length === 1 ? 'card' : 'cards'}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {onRefreshCards ? (
            <CustomButton
              variant="ghost"
              visualSize="xs"
              pillClassName="h-[32px] rounded-[7px] px-2.5"
              loading={refreshing}
              onClick={() => onRefreshCards(lectureId)}
            >
              <span>{refreshing ? 'Building deck' : 'New deck'}</span>
            </CustomButton>
          ) : null}
          <CustomButton
            variant="outline"
            visualSize="xs"
            pillClassName="h-[32px] rounded-[7px] px-2.5"
            onClick={exportAnki}
          >
            <Icon name="download" size={13} />
            <span>{exported ? 'Saved for Anki' : 'Export to Anki'}</span>
          </CustomButton>
        </div>
      </div>

      <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
        {cards.map((card) => {
          const isOpen = flipped.has(card.id);
          const state = progress[card.id];
          const due = reviewLabel(state, now);
          return (
            <StudyNote
              key={card.id}
              lectureId={lectureId}
              startMs={card.startMs}
              onSeekAudio={onSeekAudio}
            >
              <p className="m-0 text-[13px] font-medium leading-[1.45]" style={{ color: 'var(--text-primary)' }}>
                {card.front}
              </p>
              {isOpen ? (
                <>
                  <p
                    className="m-0 mt-1.5 whitespace-pre-line text-[12.5px] leading-[1.6]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {card.back}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {GRADES.map((option) => (
                      <CustomButton
                        key={option.value}
                        variant={state?.lastGrade === option.value ? 'primary' : 'outline'}
                        visualSize="xs"
                        pillClassName="h-[32px] rounded-[7px] px-2.5"
                        onClick={() => grade(card.id, option.value)}
                      >
                        <span>{option.label}</span>
                      </CustomButton>
                    ))}
                  </div>
                </>
              ) : null}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <CustomButton
                  variant="ghost"
                  visualSize="xs"
                  pillClassName="h-[32px] rounded-[7px] px-2.5"
                  aria-expanded={isOpen}
                  onClick={() => flip(card.id)}
                >
                  <span>{isOpen ? 'Hide answer' : 'Show answer'}</span>
                </CustomButton>
                {due ? (
                  <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    {due}
                  </span>
                ) : null}
              </div>
            </StudyNote>
          );
        })}
      </ul>
    </div>
  );
}

interface PracticeRowState {
  attempt: string;
  check: AnswerCheck | null;
  hints: string[];
  answerShown: boolean;
  loadingHint: boolean;
  /** Set once the assistant has answered a hint request, so it is not repeated. */
  extraHintRequested: boolean;
}

function PracticeList({
  questions,
  lectureId,
  onSeekAudio,
  onRequestHints,
}: {
  questions: readonly PracticeQuestion[];
  lectureId: string;
  onSeekAudio?: (lectureId: string, positionMs: number) => void;
  onRequestHints?: (request: StudyHintRequest) => Promise<string[]>;
}) {
  const [rows, setRows] = useState<Record<string, PracticeRowState>>({});

  const emptyRow = (question: PracticeQuestion): PracticeRowState => ({
    attempt: '',
    check: null,
    hints: [...question.hints],
    answerShown: false,
    loadingHint: false,
    extraHintRequested: false,
  });

  const rowFor = (question: PracticeQuestion): PracticeRowState =>
    rows[question.id] ?? emptyRow(question);

  const patch = (question: PracticeQuestion, next: Partial<PracticeRowState>) => {
    setRows((previous) => {
      // Seed from the question so the deterministic hints survive the first
      // keystroke; otherwise typing would wipe the ladder before it is shown.
      const base = previous[question.id] ?? emptyRow(question);
      return { ...previous, [question.id]: { ...base, ...next } };
    });
  };

  const submit = (question: PracticeQuestion) => {
    const check = checkPracticeAnswer(question, rowFor(question).attempt);
    setRows((previous) => {
      const base = previous[question.id] ?? emptyRow(question);
      // Retrying must never fold away hints that were already opened.
      const revealed = Math.max(base.check?.revealedHints ?? 0, check.revealedHints);
      return {
        ...previous,
        [question.id]: {
          ...base,
          check: { ...check, revealedHints: revealed },
          answerShown: check.correct ? true : base.answerShown,
        },
      };
    });
  };

  const askForHint = async (question: PracticeQuestion) => {
    const current = rowFor(question);
    if (!onRequestHints || current.loadingHint || current.extraHintRequested) return;
    patch(question, { loadingHint: true });
    try {
      const extra = await onRequestHints({
        lectureId,
        question: question.prompt,
        answer: question.answer,
        attempt: current.attempt,
      });
      setRows((previous) => {
        // Read the row again: the learner may have typed or revealed the
        // solution while the hint request was in flight.
        const base = previous[question.id] ?? emptyRow(question);
        const fresh = extra.filter((hint) => !base.hints.includes(hint));
        return {
          ...previous,
          [question.id]: {
            ...base,
            hints: [...base.hints, ...fresh],
            loadingHint: false,
            // One request per question: a host with nothing to add would
            // otherwise leave a button that never changes the screen.
            extraHintRequested: true,
          },
        };
      });
    } catch {
      patch(question, { loadingHint: false });
    }
  };

  if (questions.length === 0) {
    return <EmptyStudyState message="Practice questions need at least one saved note." />;
  }

  return (
    <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
      {questions.map((question) => {
        const row = rowFor(question);
        const wrong = row.check !== null && !row.check.correct;
        const hintsShown = wrong ? Math.max(1, row.check?.revealedHints ?? 1) : 0;
        const exhausted = hintsShown >= row.hints.length;
        return (
          <StudyNote
            key={question.id}
            lectureId={lectureId}
            startMs={question.startMs}
            onSeekAudio={onSeekAudio}
          >
            <p className="m-0 text-[13px] font-medium leading-[1.45]" style={{ color: 'var(--text-primary)' }}>
              {question.prompt}
            </p>

            <label className="mt-2 flex flex-col gap-1">
              <span className="sr-only">Your answer</span>
              <textarea
                rows={2}
                value={row.attempt}
                aria-label={`Answer for: ${question.prompt}`}
                onChange={(event) => patch(question, { attempt: event.target.value })}
                className="w-full resize-y rounded-[7px] px-2.5 py-2 text-[12.5px] leading-[1.5] outline-none"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border-hairline)',
                  color: 'var(--text-primary)',
                }}
              />
            </label>

            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <CustomButton
                variant="primary"
                visualSize="xs"
                pillClassName="h-[32px] rounded-[7px] px-2.5"
                onClick={() => submit(question)}
              >
                <span>Check answer</span>
              </CustomButton>
              {wrong && !exhausted ? (
                <CustomButton
                  variant="outline"
                  visualSize="xs"
                  pillClassName="h-[32px] rounded-[7px] px-2.5"
                  onClick={() => patch(question, { check: { ...row.check!, revealedHints: hintsShown + 1 } })}
                >
                  <span>Next hint</span>
                </CustomButton>
              ) : null}
              {wrong && exhausted && onRequestHints && !row.extraHintRequested ? (
                <CustomButton
                  variant="outline"
                  visualSize="xs"
                  pillClassName="h-[32px] rounded-[7px] px-2.5"
                  loading={row.loadingHint}
                  onClick={() => void askForHint(question)}
                >
                  <span>Another hint</span>
                </CustomButton>
              ) : null}
              {wrong && exhausted && !row.answerShown ? (
                <CustomButton
                  variant="ghost"
                  visualSize="xs"
                  pillClassName="h-[32px] rounded-[7px] px-2.5"
                  onClick={() => patch(question, { answerShown: true })}
                >
                  <span>Show solution</span>
                </CustomButton>
              ) : null}
            </div>

            {row.check?.correct ? (
              <p className="m-0 mt-2 text-[12.5px] font-medium leading-[1.5]" style={{ color: 'var(--success-text)' }}>
                That matches the session. Nicely recalled.
              </p>
            ) : null}

            {wrong ? (
              <ol className="m-0 mt-2 flex list-none flex-col gap-1.5 p-0">
                {row.hints.slice(0, hintsShown).map((hint, index) => (
                  <li key={index}>
                    <p className="m-0 text-[12px] leading-[1.55]" style={{ color: 'var(--text-secondary)' }}>
                      {`Hint ${index + 1}: ${hint}`}
                    </p>
                  </li>
                ))}
              </ol>
            ) : null}

            {row.answerShown ? (
              <p
                className="m-0 mt-2 whitespace-pre-line text-[12.5px] leading-[1.6]"
                style={{ color: 'var(--text-primary)' }}
              >
                {question.answer}
              </p>
            ) : null}
          </StudyNote>
        );
      })}
    </ul>
  );
}

/**
 * The study surface for one session: self-recall prompts with the notes
 * covered, a compact card deck with review dates and Anki export, and practice
 * questions that hand out hints before the solution.
 */
export function StudyPanel({
  lectureId,
  lectureTitle,
  blocks,
  onSeekAudio,
  onRequestCards,
  onRequestHints,
  className,
}: StudyPanelProps) {
  const [tab, setTab] = useState<StudyTab>('recall');
  const [deck, setDeck] = useState<StudyCard[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const baseId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  // Identifies the in-flight deck request so a late answer for the previous
  // session cannot land on the one now on screen.
  const deckRequestRef = useRef(0);

  const prompts = useMemo(() => buildRecallPrompts(blocks), [blocks]);
  const savedDeck = useMemo(() => buildStudyCards(lectureId, blocks), [lectureId, blocks]);
  const cards = deck && deck.length > 0 ? deck : savedDeck;
  const questions = useMemo(() => buildPracticeQuestions(cards, blocks), [cards, blocks]);
  const totalDue = savedDeck.length;

  // A new session starts from its own saved deck, not the previous session's
  // assistant deck or a refresh still finishing in the background.
  useEffect(() => {
    deckRequestRef.current += 1;
    setDeck(null);
    setRefreshing(false);
  }, [lectureId]);

  const refreshCards = async (id: string) => {
    if (!onRequestCards || refreshing) return;
    deckRequestRef.current += 1;
    const token = deckRequestRef.current;
    setRefreshing(true);
    try {
      const next = await onRequestCards(id);
      if (token !== deckRequestRef.current) return;
      if (next.length > 0) setDeck(next);
    } catch {
      // Keep the deterministic deck on screen when the host cannot build one.
    } finally {
      if (token === deckRequestRef.current) setRefreshing(false);
    }
  };

  /** Roving tabIndex: Left/Right/Home/End move focus between the tabs. */
  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = TABS.findIndex((option) => option.value === tab);
    if (currentIndex === -1) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = TABS.length - 1;
    if (nextIndex === null) return;
    const option = TABS[nextIndex];
    if (!option) return;
    event.preventDefault();
    setTab(option.value);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
      <div className="shrink-0">
        <p
          className="m-0 truncate text-[11px] font-medium uppercase tracking-wide"
          style={{ color: 'var(--text-muted)' }}
        >
          {lectureTitle}
        </p>
        <div
          role="tablist"
          aria-label="Study view"
          // Roving tabindex: focus lives on the tabs themselves. A tabIndex on
          // the list keeps it programmatically focusable, which the ARIA role
          // requires, without adding a second tab stop.
          tabIndex={-1}
          className="mt-1.5 flex gap-1 rounded-[9px] p-0.5"
          style={{ backgroundColor: 'var(--bg-subtle)' }}
          onKeyDown={handleTabKeyDown}
        >
          {TABS.map((option, index) => {
            const selected = tab === option.value;
            return (
              <button
                key={option.value}
                id={`${baseId}-tab-${option.value}`}
                role="tab"
                type="button"
                aria-selected={selected}
                aria-controls={`${baseId}-panel`}
                tabIndex={selected ? 0 : -1}
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                onClick={() => setTab(option.value)}
                className="min-h-[44px] flex-1 rounded-[7px] px-2 text-[12.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: selected ? 'var(--bg-card)' : 'transparent',
                  color: selected ? 'var(--text-primary)' : 'var(--text-secondary)',
                  boxShadow: selected ? 'var(--shadow-popover)' : 'none',
                }}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      <div
        role="tabpanel"
        id={`${baseId}-panel`}
        aria-labelledby={`${baseId}-tab-${tab}`}
        className="mt-3 min-h-0 flex-1 overflow-y-auto pr-0.5"
      >
        {tab === 'recall' ? (
          <RecallList
            key={`recall-${lectureId}`}
            prompts={prompts}
            lectureId={lectureId}
            onSeekAudio={onSeekAudio}
          />
        ) : tab === 'cards' ? (
          <CardList
            key={`cards-${lectureId}`}
            cards={cards}
            lectureTitle={lectureTitle}
            lectureId={lectureId}
            onSeekAudio={onSeekAudio}
            onRefreshCards={onRequestCards ? (id) => void refreshCards(id) : undefined}
            refreshing={refreshing}
          />
        ) : (
          <PracticeList
            key={lectureId}
            questions={questions}
            lectureId={lectureId}
            onSeekAudio={onSeekAudio}
            onRequestHints={onRequestHints}
          />
        )}
      </div>

      {totalDue === 0 ? (
        <p className="m-0 mt-2 text-[11.5px] leading-[1.45]" style={{ color: 'var(--text-muted)' }}>
          This session has no saved notes to study yet.
        </p>
      ) : null}
    </div>
  );
}
