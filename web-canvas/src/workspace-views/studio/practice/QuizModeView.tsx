import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useI18n } from '../../../i18n';
import { RichInlineText, formatTimestampMs } from '../../../living-editor';
import type {
  ArtifactSourceRef,
  QuizAttemptAnswer,
  QuizDifficulty,
  QuizQuestion,
  StudioQuizSet,
} from '../../../shared/studioArtifactTypes';
import { formatQuizMarkdown } from '../../../shared/studioPracticeEngine';
import { CustomButton, Icon, SegmentedControl, useToast } from '../../../ui-primitives';

const QUESTION_COUNTS = [5, 8, 12] as const;
const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'] as const;

export interface QuizModeViewProps {
  quiz: StudioQuizSet | null;
  loading: boolean;
  generating: boolean;
  canGenerate: boolean;
  isCompact: boolean;
  onGenerate: (options: { difficulty: QuizDifficulty; questionCount: number }) => Promise<void>;
  onSaveQuiz: (nextQuiz: StudioQuizSet) => Promise<void>;
  onAddMissedToFlashcards: (quiz: StudioQuizSet) => Promise<void>;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onExploreInAi?: (prompt: string) => void;
}

const QUIZ_HOTKEY_BLOCKED_SELECTOR =
  '[role="textbox"], [role="combobox"], [role="dialog"], [aria-modal="true"]';

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLElement) {
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  }
  return target instanceof Element && Boolean(target.closest(QUIZ_HOTKEY_BLOCKED_SELECTOR));
}

function computeQuizScore(
  questions: readonly QuizQuestion[],
  answers: Readonly<Record<string, QuizAttemptAnswer>>,
): { correct: number; total: number; percent: number; missedIds: string[] } {
  let correct = 0;
  const missedIds: string[] = [];
  for (const q of questions) {
    const ans = answers[q.id];
    if (!ans) continue;
    if (ans.outcome === 'correct') {
      correct += 1;
    } else {
      missedIds.push(q.id);
    }
  }
  const total = questions.length;
  const percent = total > 0 ? Math.round((correct / total) * 100) : 0;
  return { correct, total, percent, missedIds };
}

function resolveFeedbackColors(outcome: QuizAttemptAnswer['outcome']): {
  bg: string;
  border: string;
  labelColor: string;
} {
  if (outcome === 'correct') {
    return {
      bg: 'var(--success-soft)',
      border: 'var(--success)',
      labelColor: 'var(--success-text)',
    };
  }
  if (outcome === 'partial') {
    return {
      bg: 'var(--warning-bg)',
      border: 'var(--warning-surface-border)',
      labelColor: 'var(--warning-text)',
    };
  }
  return {
    bg: 'var(--danger-soft)',
    border: 'var(--danger)',
    labelColor: 'var(--danger-text)',
  };
}

function buildAskAiPrompt(question: QuizQuestion): string {
  return `Help me understand this practice question and explain the concept clearly: "${question.promptMd}" (Answer: ${question.modelAnswerMd})`;
}

function buildUpdatedQuizAttempt(
  quiz: StudioQuizSet,
  nextAnswers: Record<string, QuizAttemptAnswer>,
  completedAt: number | null,
): StudioQuizSet {
  const stats = computeQuizScore(quiz.questions, nextAnswers);
  return {
    ...quiz,
    lastAttempt: {
      completedAt,
      answers: nextAnswers,
      scoreCorrect: stats.correct,
      scoreTotal: stats.total,
    },
    updatedAt: Date.now(),
  };
}

function handleChoiceHotkeyEvent(
  event: KeyboardEvent,
  maxChoices: number,
  onSelect: (index: number) => void,
): void {
  if (event.isComposing || event.repeat) return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (typeof document !== 'undefined' && document.querySelector('[aria-modal="true"]')) return;
  if (isEditableEventTarget(event.target)) return;
  const digit = Number.parseInt(event.key, 10);
  if (Number.isInteger(digit) && digit >= 1 && digit <= maxChoices) {
    event.preventDefault();
    onSelect(digit - 1);
  }
}

function useQuizChoiceHotkeys(
  question: QuizQuestion | null,
  disabled: boolean,
  onSelect: (index: number) => void,
): void {
  useEffect(() => {
    if (!question || disabled || question.kind === 'short_answer') return undefined;
    const maxChoices = question.kind === 'true_false' ? 2 : (question.options?.length ?? 0);
    const onKeyDown = (event: KeyboardEvent) => handleChoiceHotkeyEvent(event, maxChoices, onSelect);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [disabled, onSelect, question]);
}

interface SourcePillProps {
  sourceRef?: ArtifactSourceRef;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
}

function QuizSourcePill({ sourceRef, onPeekSource, onSeekAudio }: SourcePillProps) {
  const { t } = useI18n();
  if (!sourceRef) return null;
  const hasTimestamp = typeof sourceRef.audioStartMs === 'number';
  const label = hasTimestamp
    ? formatTimestampMs(sourceRef.audioStartMs!)
    : sourceRef.lectureTitle || t('studio.viewInNote');
  const handler = onPeekSource ?? onSeekAudio;
  if (!handler) {
    return (
      <span
        className="inline-flex h-[26px] items-center gap-1 rounded-full px-2.5 font-mono text-[11.5px] tabular-nums"
        style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
      >
        <Icon name="clock" size={11} />
        <span>{label}</span>
      </span>
    );
  }
  const iconName = hasTimestamp ? 'clock' : 'file-text';
  return (
    <button
      type="button"
      data-testid="quiz-source-pill"
      aria-label={`${t('studio.viewInNote')} ${label}`}
      onClick={() => handler(sourceRef)}
      className="kl-hit-target-btn group -my-2 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
    >
      <span
        className="kl-hit-target-pill inline-flex h-[26px] items-center gap-1 rounded-full px-2.5 font-mono text-[11.5px] font-medium tabular-nums transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
        style={{
          backgroundColor: 'var(--accent-soft)',
          color: 'var(--accent-text)',
          border: '1px solid var(--accent-surface-border)',
        }}
      >
        <Icon name={iconName} size={11} />
        <span className="max-w-[160px] truncate">{label}</span>
      </span>
    </button>
  );
}

function resolveOptionStyle(
  optIndex: number,
  answer: QuizAttemptAnswer | undefined,
  correctIndex: number | undefined,
): { bg: string; border: string; badgeBg: string; badgeColor: string } {
  if (!answer) {
    return {
      bg: 'var(--bg-canvas)',
      border: 'var(--border-hairline)',
      badgeBg: 'var(--bg-subtle)',
      badgeColor: 'var(--text-secondary)',
    };
  }
  if (optIndex === correctIndex) {
    return {
      bg: 'var(--success-soft)',
      border: 'var(--success)',
      badgeBg: 'var(--success)',
      badgeColor: 'var(--on-accent)',
    };
  }
  if (answer.selectedIndex === optIndex) {
    return {
      bg: 'var(--danger-soft)',
      border: 'var(--danger)',
      badgeBg: 'var(--danger)',
      badgeColor: 'var(--on-accent)',
    };
  }
  return {
    bg: 'var(--bg-canvas)',
    border: 'var(--border-subtle)',
    badgeBg: 'var(--bg-subtle)',
    badgeColor: 'var(--text-muted)',
  };
}

interface ChoiceItemDescriptor {
  key: string;
  choiceIndex: number;
  letter: string;
  text: string;
}

function buildChoiceDescriptors(
  question: QuizQuestion,
  rawOptions: readonly string[],
): ChoiceItemDescriptor[] {
  const seenCounts = new Map<string, number>();
  return rawOptions.map((text, pos) => {
    const occurrence = seenCounts.get(text) ?? 0;
    seenCounts.set(text, occurrence + 1);
    const letter =
      question.kind === 'true_false'
        ? String(pos + 1)
        : (OPTION_LETTERS[pos] ?? String(pos + 1));
    return {
      key: `${question.id}:${letter}:${text.slice(0, 32)}:${occurrence}`,
      choiceIndex: pos,
      letter,
      text,
    };
  });
}

interface ChoiceOptionsProps {
  question: QuizQuestion;
  answer: QuizAttemptAnswer | undefined;
  onSelect: (index: number) => void;
}

function QuizChoiceOptions({ question, answer, onSelect }: ChoiceOptionsProps) {
  const { t } = useI18n();
  const options = useMemo(() => {
    if (question.kind === 'true_false') {
      if (question.options && question.options.length === 2) {
        return question.options;
      }
      return [t('studio.practice.trueLabel'), t('studio.practice.falseLabel')];
    }
    return question.options ?? [];
  }, [question.kind, question.options, t]);
  const descriptors = useMemo(() => buildChoiceDescriptors(question, options), [options, question]);
  const gridClass =
    question.kind === 'true_false' ? 'grid grid-cols-2 gap-2.5' : 'flex flex-col gap-2';

  return (
    <div data-testid="quiz-choice-list" className={gridClass}>
      {descriptors.map((item) => {
        const colors = resolveOptionStyle(item.choiceIndex, answer, question.correctIndex);
        const isSelected = answer?.selectedIndex === item.choiceIndex;
        return (
          <button
            key={item.key}
            type="button"
            data-testid={`quiz-option-${item.choiceIndex}`}
            aria-pressed={isSelected}
            disabled={Boolean(answer)}
            onClick={() => onSelect(item.choiceIndex)}
            className="flex min-h-[48px] w-full cursor-pointer items-start gap-3 rounded-[12px] border px-3.5 py-3 text-left text-[14px] leading-[1.5] motion-safe:transition-colors motion-safe:duration-150 disabled:cursor-default"
            style={{
              backgroundColor: colors.bg,
              borderColor: colors.border,
              color: 'var(--text-primary)',
            }}
          >
            <span
              className="mt-0.5 inline-flex size-[24px] shrink-0 items-center justify-center rounded-[7px] font-mono text-[12px] font-semibold"
              style={{
                backgroundColor: colors.badgeBg,
                color: colors.badgeColor,
              }}
            >
              {item.letter}
            </span>
            <span className="min-w-0 flex-1">
              <RichInlineText text={item.text} />
            </span>
          </button>
        );
      })}
    </div>
  );
}

interface ModelAnswerSelfGradeProps {
  question: QuizQuestion;
  answer: QuizAttemptAnswer | undefined;
  onSelfGrade: (outcome: 'correct' | 'partial' | 'incorrect') => void;
}

function QuizModelAnswerPanel({ question, answer, onSelfGrade }: ModelAnswerSelfGradeProps) {
  const { t } = useI18n();
  const correctVariant = answer?.outcome === 'correct' ? 'primary' : 'outline';
  const partialVariant = answer?.outcome === 'partial' ? 'primary' : 'outline';
  const incorrectVariant = answer?.outcome === 'incorrect' ? 'danger' : 'outline';

  return (
    <div
      data-testid="quiz-model-answer-panel"
      className="flex flex-col gap-3 rounded-[12px] border p-3.5"
      style={{
        backgroundColor: 'var(--bg-subtle)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div>
        <p
          className="m-0 text-[11.5px] font-semibold uppercase tracking-[0.04em]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('studio.practice.modelAnswerLabel')}
        </p>
        <div className="mt-1 text-[14px] leading-[1.55]" style={{ color: 'var(--text-primary)' }}>
          <RichInlineText text={question.modelAnswerMd} />
        </div>
      </div>

      <div className="border-t pt-2.5" style={{ borderColor: 'var(--border-hairline)' }}>
        <p className="m-0 text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
          {t('studio.practice.selfGradePrompt')}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <CustomButton
            variant={correctVariant}
            visualSize="sm"
            data-testid="quiz-grade-correct"
            onClick={() => onSelfGrade('correct')}
          >
            <Icon name="check" size={14} />
            <span>{t('studio.practice.gradeCorrect')}</span>
          </CustomButton>
          <CustomButton
            variant={partialVariant}
            visualSize="sm"
            data-testid="quiz-grade-partial"
            onClick={() => onSelfGrade('partial')}
          >
            <span>{t('studio.practice.gradePartial')}</span>
          </CustomButton>
          <CustomButton
            variant={incorrectVariant}
            visualSize="sm"
            data-testid="quiz-grade-incorrect"
            onClick={() => onSelfGrade('incorrect')}
          >
            <Icon name="x" size={14} />
            <span>{t('studio.practice.gradeIncorrect')}</span>
          </CustomButton>
        </div>
      </div>
    </div>
  );
}

interface ShortAnswerPanelProps {
  question: QuizQuestion;
  answer: QuizAttemptAnswer | undefined;
  draft: string;
  revealed: boolean;
  onDraftChange: (text: string) => void;
  onReveal: () => void;
  onSelfGrade: (outcome: 'correct' | 'partial' | 'incorrect') => void;
}

function QuizShortAnswerPanel({
  question,
  answer,
  draft,
  revealed,
  onDraftChange,
  onReveal,
  onSelfGrade,
}: ShortAnswerPanelProps) {
  const { t } = useI18n();
  const textareaId = useId();
  const isRevealed = revealed || Boolean(answer);

  return (
    <div className="flex flex-col gap-3">
      <div>
        <label htmlFor={textareaId} className="sr-only">
          {t('studio.practice.kindShortAnswer')}
        </label>
        <textarea
          id={textareaId}
          data-testid="quiz-short-answer-input"
          rows={3}
          value={draft}
          disabled={Boolean(answer)}
          placeholder={t('studio.practice.shortAnswerPlaceholder')}
          onChange={(e) => onDraftChange(e.target.value)}
          className="min-h-[88px] w-full resize-y rounded-[12px] border px-3.5 py-2.5 text-[16px] leading-[1.5] outline-none placeholder:text-[var(--text-muted)] min-[960px]:text-[14px]"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-control)',
            color: 'var(--text-primary)',
          }}
        />
      </div>

      {isRevealed ? (
        <QuizModelAnswerPanel
          question={question}
          answer={answer}
          onSelfGrade={onSelfGrade}
        />
      ) : (
        <div>
          <CustomButton
            variant="primary"
            visualSize="sm"
            data-testid="quiz-reveal-answer-btn"
            onClick={onReveal}
          >
            <Icon name="eye" size={14} />
            <span>{t('studio.practice.revealAnswer')}</span>
          </CustomButton>
        </div>
      )}
    </div>
  );
}

interface MissedReviewItemProps {
  question: QuizQuestion;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onExploreInAi?: (prompt: string) => void;
}

function QuizMissedReviewCard({
  question,
  onPeekSource,
  onSeekAudio,
  onExploreInAi,
}: MissedReviewItemProps) {
  const { t } = useI18n();
  return (
    <article
      data-testid={`quiz-missed-item-${question.id}`}
      className="flex flex-col gap-2 rounded-[12px] border p-3.5"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="text-[14px] font-medium leading-[1.5]" style={{ color: 'var(--text-primary)' }}>
          <RichInlineText text={question.promptMd} />
        </div>
        <QuizSourcePill
          sourceRef={question.sourceRef}
          onPeekSource={onPeekSource}
          onSeekAudio={onSeekAudio}
        />
      </div>
      <div className="text-[13px] leading-[1.5]" style={{ color: 'var(--success-text)' }}>
        <span className="font-semibold">{t('studio.practice.modelAnswerLabel')}: </span>
        <RichInlineText text={question.modelAnswerMd} />
      </div>
      {question.explanationMd && (
        <div className="text-[12.5px] leading-[1.5]" style={{ color: 'var(--text-secondary)' }}>
          <RichInlineText text={question.explanationMd} />
        </div>
      )}
      {onExploreInAi && (
        <div>
          <CustomButton
            variant="ghost"
            visualSize="xs"
            onClick={() => onExploreInAi(buildAskAiPrompt(question))}
          >
            <Icon name="sparkles" size={12.5} />
            <span>{t('studio.practice.askAiQuestion')}</span>
          </CustomButton>
        </div>
      )}
    </article>
  );
}

interface SummaryStageProps {
  quiz: StudioQuizSet;
  answers: Readonly<Record<string, QuizAttemptAnswer>>;
  onAddMissed: () => void;
  onRetryMissed: (missedIds: string[]) => void;
  onRetakeAll: () => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onExploreInAi?: (prompt: string) => void;
}

function QuizSummaryStage({
  quiz,
  answers,
  onAddMissed,
  onRetryMissed,
  onRetakeAll,
  onPeekSource,
  onSeekAudio,
  onExploreInAi,
}: SummaryStageProps) {
  const { t } = useI18n();
  const { correct, total, percent, missedIds } = computeQuizScore(quiz.questions, answers);
  const missedQuestions = quiz.questions.filter((q) => missedIds.includes(q.id));
  const hasMissed = missedQuestions.length > 0;

  const ringRadius = 26;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - percent / 100);

  return (
    <section
      data-testid="quiz-summary-stage"
      aria-label={t('studio.practice.quizTitle')}
      className="flex flex-col gap-4 rounded-[16px] border p-5"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="relative flex size-[64px] shrink-0 items-center justify-center">
            <svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true">
              <circle
                cx="32"
                cy="32"
                r={ringRadius}
                fill="none"
                stroke="var(--border-hairline)"
                strokeWidth="5"
              />
              <circle
                cx="32"
                cy="32"
                r={ringRadius}
                fill="none"
                stroke="var(--accent)"
                strokeWidth="5"
                strokeLinecap="round"
                strokeDasharray={ringCircumference}
                strokeDashoffset={ringOffset}
                transform="rotate(-90 32 32)"
                className="motion-safe:transition-[stroke-dashoffset] motion-safe:duration-300"
              />
            </svg>
            <span
              className="absolute font-mono text-[14px] font-semibold tabular-nums"
              style={{ color: 'var(--text-primary)' }}
            >
              {percent}%
            </span>
          </div>

          <div>
            <h3
              data-testid="quiz-score-summary"
              className="m-0 text-[17px] font-semibold tracking-[-0.015em] tabular-nums"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('studio.practice.scoreSummary', { correct, total, percent })}
            </h3>
            <p className="m-0 mt-1 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
              {quiz.title}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasMissed && (
            <CustomButton
              variant="primary"
              visualSize="sm"
              data-testid="quiz-add-missed-flashcards-btn"
              onClick={onAddMissed}
            >
              <Icon name="layers" size={14} />
              <span>
                {t('studio.practice.missedToFlashcards', { count: missedQuestions.length })}
              </span>
            </CustomButton>
          )}

          {hasMissed && (
            <CustomButton
              variant="secondary"
              visualSize="sm"
              data-testid="quiz-retry-missed-btn"
              onClick={() => onRetryMissed(missedIds)}
            >
              <Icon name="rotate-cw" size={14} />
              <span>{t('studio.practice.retryMissed')}</span>
            </CustomButton>
          )}

          <CustomButton
            variant="outline"
            visualSize="sm"
            data-testid="quiz-retake-btn"
            onClick={onRetakeAll}
          >
            <Icon name="refresh-cw" size={14} />
            <span>{t('studio.practice.retakeQuiz')}</span>
          </CustomButton>
        </div>
      </div>

      {hasMissed && (
        <div
          className="flex flex-col gap-2.5 border-t pt-4"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          {missedQuestions.map((q) => (
            <QuizMissedReviewCard
              key={q.id}
              question={q}
              onPeekSource={onPeekSource}
              onSeekAudio={onSeekAudio}
              onExploreInAi={onExploreInAi}
            />
          ))}
        </div>
      )}
    </section>
  );
}

interface QuizControlsBarProps {
  difficulty: QuizDifficulty;
  questionCount: number;
  hasQuiz: boolean;
  generating: boolean;
  canGenerate: boolean;
  isCompact: boolean;
  onChangeDifficulty: (d: QuizDifficulty) => void;
  onChangeCount: (count: number) => void;
  onGenerate: () => void;
  onCopyMarkdown: () => void;
}

function QuizControlsBar({
  difficulty,
  questionCount,
  hasQuiz,
  generating,
  canGenerate,
  isCompact,
  onChangeDifficulty,
  onChangeCount,
  onGenerate,
  onCopyMarkdown,
}: QuizControlsBarProps) {
  const { t } = useI18n();
  const difficultyOptions = useMemo(
    () => [
      { value: 'core' as const, label: t('studio.practice.difficultyCore'), testId: 'quiz-diff-core' },
      { value: 'standard' as const, label: t('studio.practice.difficultyStandard'), testId: 'quiz-diff-standard' },
      { value: 'challenge' as const, label: t('studio.practice.difficultyChallenge'), testId: 'quiz-diff-challenge' },
    ],
    [t],
  );

  let generateLabel = t('studio.practice.generateQuiz');
  if (generating) generateLabel = t('studio.practice.generatingQuiz');
  else if (hasQuiz) generateLabel = t('studio.practice.regenerateQuiz');

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border p-3.5"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <div className={isCompact ? 'kl-scroll-fade-x max-w-full overflow-x-auto' : undefined}>
          <SegmentedControl<QuizDifficulty>
            ariaLabel={t('studio.practice.difficultyLabel')}
            size="sm"
            value={difficulty}
            onChange={onChangeDifficulty}
            options={difficultyOptions}
          />
        </div>

        <div
          role="group"
          aria-label={t('studio.practice.questionCountLabel')}
          className="inline-flex items-center gap-1"
        >
          {QUESTION_COUNTS.map((count) => {
            const active = questionCount === count;
            return (
              <button
                key={count}
                type="button"
                data-testid={`quiz-count-${count}`}
                aria-pressed={active}
                onClick={() => onChangeCount(count)}
                className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              >
                <span
                  className="kl-hit-target-pill inline-flex h-[30px] min-w-[34px] items-center justify-center rounded-[8px] px-2.5 font-mono text-[12px] font-semibold tabular-nums transition-colors duration-150"
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                    color: active ? 'var(--accent-text)' : 'var(--text-secondary)',
                    border: `1px solid ${active ? 'var(--accent-surface-border)' : 'transparent'}`,
                  }}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <CustomButton
          variant="primary"
          visualSize="sm"
          data-testid="quiz-generate-btn"
          loading={generating}
          disabled={generating || !canGenerate}
          onClick={onGenerate}
        >
          <Icon name="sparkles" size={14} />
          <span>{generateLabel}</span>
        </CustomButton>

        {hasQuiz && (
          <CustomButton
            variant="secondary"
            visualSize="sm"
            data-testid="quiz-copy-md-btn"
            onClick={onCopyMarkdown}
          >
            <Icon name="copy" size={14} />
            <span>{t('studio.practice.copyQuizMd')}</span>
          </CustomButton>
        )}
      </div>
    </div>
  );
}

function QuizEmptyState({
  disabled,
  onGenerate,
}: {
  disabled: boolean;
  onGenerate: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-testid="quiz-empty-state"
      className="flex flex-col items-center justify-center gap-2.5 rounded-[16px] border border-dashed px-6 py-12 text-center"
      style={{
        backgroundColor: 'var(--bg-rail)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <span
        className="inline-flex size-11 items-center justify-center rounded-full"
        style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--accent-text)' }}
      >
        <Icon name="help-circle" size={21} />
      </span>
      <h3 className="m-0 text-[15.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
        {t('studio.practice.quizEmptyTitle')}
      </h3>
      <p
        className="m-0 max-w-[440px] text-[13px] leading-[1.55]"
        style={{ color: 'var(--text-secondary)' }}
      >
        {t('studio.practice.quizEmptyDesc')}
      </p>
      <div className="mt-1.5">
        <CustomButton
          variant="primary"
          visualSize="sm"
          disabled={disabled}
          onClick={onGenerate}
        >
          <Icon name="sparkles" size={14} />
          <span>{t('studio.practice.generateQuiz')}</span>
        </CustomButton>
      </div>
    </div>
  );
}

function QuizExplanationBanner({
  answer,
  explanationMd,
}: {
  answer: QuizAttemptAnswer | undefined;
  explanationMd: string;
}) {
  const { t } = useI18n();
  if (!answer) return null;
  const colors = resolveFeedbackColors(answer.outcome);
  return (
    <div
      data-testid="quiz-explanation-panel"
      role="status"
      className="rounded-[12px] border px-3.5 py-3 text-[13.5px] leading-[1.55]"
      style={{
        backgroundColor: colors.bg,
        borderColor: colors.border,
        color: 'var(--text-primary)',
      }}
    >
      <p
        className="m-0 text-[12px] font-semibold uppercase tracking-[0.03em]"
        style={{ color: colors.labelColor }}
      >
        {t('studio.practice.explanationLabel')}
      </p>
      <div className="mt-1">
        <RichInlineText text={explanationMd} />
      </div>
    </div>
  );
}

interface QuizQuestionStageProps {
  question: QuizQuestion;
  answer: QuizAttemptAnswer | undefined;
  currentIndex: number;
  totalQuestions: number;
  shortDraft: string;
  shortRevealed: boolean;
  onSelectChoice: (idx: number) => void;
  onDraftChange: (text: string) => void;
  onRevealShort: () => void;
  onSelfGrade: (outcome: 'correct' | 'partial' | 'incorrect') => void;
  onPrev: () => void;
  onNext: () => void;
  onFinish: () => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onExploreInAi?: (prompt: string) => void;
}

function QuizQuestionStage({
  question,
  answer,
  currentIndex,
  totalQuestions,
  shortDraft,
  shortRevealed,
  onSelectChoice,
  onDraftChange,
  onRevealShort,
  onSelfGrade,
  onPrev,
  onNext,
  onFinish,
  onPeekSource,
  onSeekAudio,
  onExploreInAi,
}: QuizQuestionStageProps) {
  const { t } = useI18n();
  let kindBadge = t('studio.practice.kindShortAnswer');
  if (question.kind === 'mcq') kindBadge = t('studio.practice.kindMcq');
  else if (question.kind === 'true_false') kindBadge = t('studio.practice.kindTrueFalse');

  const progressText = t('studio.practice.questionProgress', {
    current: currentIndex + 1,
    total: totalQuestions,
  });
  const progressPct =
    totalQuestions > 0 ? Math.round(((currentIndex + 1) / totalQuestions) * 100) : 0;
  const isLast = currentIndex >= totalQuestions - 1;

  return (
    <section
      data-testid="quiz-question-card"
      aria-label={progressText}
      className="flex flex-col gap-4 rounded-[16px] border p-5"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="quiz-question-progress"
              className="font-mono text-[12px] font-semibold tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              {progressText}
            </span>
            <span
              className="inline-flex h-[24px] items-center rounded-full px-2.5 text-[11.5px] font-medium"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              {kindBadge}
            </span>
            {question.topicHeading && (
              <span
                className="inline-flex h-[24px] max-w-[200px] items-center truncate rounded-full px-2.5 text-[11.5px] font-medium"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--text-primary)',
                }}
              >
                {question.topicHeading}
              </span>
            )}
          </div>

          <QuizSourcePill
            sourceRef={question.sourceRef}
            onPeekSource={onPeekSource}
            onSeekAudio={onSeekAudio}
          />
        </div>

        <div
          className="h-[4px] w-full overflow-hidden rounded-full"
          style={{ backgroundColor: 'var(--bg-subtle)' }}
        >
          <div
            className="h-full rounded-full motion-safe:transition-[width] motion-safe:duration-200"
            style={{ width: `${progressPct}%`, backgroundColor: 'var(--accent)' }}
          />
        </div>
      </div>

      <div
        data-testid="quiz-question-prompt"
        className="text-[16px] font-medium leading-[1.55]"
        style={{ color: 'var(--text-primary)' }}
      >
        <RichInlineText text={question.promptMd} />
      </div>

      {question.kind === 'short_answer' ? (
        <QuizShortAnswerPanel
          question={question}
          answer={answer}
          draft={shortDraft}
          revealed={shortRevealed}
          onDraftChange={onDraftChange}
          onReveal={onRevealShort}
          onSelfGrade={onSelfGrade}
        />
      ) : (
        <QuizChoiceOptions question={question} answer={answer} onSelect={onSelectChoice} />
      )}

      <QuizExplanationBanner answer={answer} explanationMd={question.explanationMd} />

      <div
        className="flex flex-wrap items-center justify-between gap-2 border-t pt-3.5"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex items-center gap-2">
          <CustomButton
            variant="secondary"
            visualSize="sm"
            data-testid="quiz-prev-btn"
            disabled={currentIndex === 0}
            onClick={onPrev}
          >
            <Icon name="chevron-left" size={14} />
            <span>{t('studio.practice.prevQuestion')}</span>
          </CustomButton>

          {isLast ? (
            <CustomButton
              variant="primary"
              visualSize="sm"
              data-testid="quiz-finish-btn"
              onClick={onFinish}
            >
              <Icon name="check-circle" size={14} />
              <span>{t('studio.practice.finishQuiz')}</span>
            </CustomButton>
          ) : (
            <CustomButton
              variant="primary"
              visualSize="sm"
              data-testid="quiz-next-btn"
              onClick={onNext}
            >
              <span>{t('studio.practice.nextQuestion')}</span>
              <Icon name="chevron-right" size={14} />
            </CustomButton>
          )}
        </div>

        {onExploreInAi && (
          <CustomButton
            variant="ghost"
            visualSize="sm"
            data-testid="quiz-ask-ai-btn"
            onClick={() => onExploreInAi(buildAskAiPrompt(question))}
          >
            <Icon name="sparkles" size={14} />
            <span>{t('studio.practice.askAiQuestion')}</span>
          </CustomButton>
        )}
      </div>
    </section>
  );
}

function useQuizSessionNavigation(quiz: StudioQuizSet | null) {
  const [difficulty, setDifficulty] = useState<QuizDifficulty>(quiz?.difficulty ?? 'standard');
  const [questionCount, setQuestionCount] = useState<number>(8);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [subsetIds, setSubsetIds] = useState<string[] | null>(null);
  const [showingSummary, setShowingSummary] = useState(false);
  const [shortDrafts, setShortDrafts] = useState<Record<string, string>>({});
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setCurrentIndex(0);
    setSubsetIds(null);
    setShortDrafts({});
    setRevealedIds({});
    if (quiz) {
      setDifficulty(quiz.difficulty);
      setShowingSummary(Boolean(quiz.lastAttempt?.completedAt));
    } else {
      setShowingSummary(false);
    }
  }, [quiz?.id]);

  const activeQuestions = useMemo(() => {
    if (!quiz) return [];
    if (!subsetIds) return quiz.questions;
    const allowed = new Set(subsetIds);
    return quiz.questions.filter((q) => allowed.has(q.id));
  }, [quiz, subsetIds]);

  const safeIndex = Math.min(currentIndex, Math.max(0, activeQuestions.length - 1));
  const currentQuestion = activeQuestions[safeIndex] ?? null;

  return {
    difficulty,
    setDifficulty,
    questionCount,
    setQuestionCount,
    safeIndex,
    setCurrentIndex,
    setSubsetIds,
    showingSummary,
    setShowingSummary,
    shortDrafts,
    setShortDrafts,
    revealedIds,
    setRevealedIds,
    activeQuestions,
    currentQuestion,
  };
}

function removeAnswerIds(
  answers: Readonly<Record<string, QuizAttemptAnswer>>,
  ids: readonly string[],
): Record<string, QuizAttemptAnswer> {
  const next: Record<string, QuizAttemptAnswer> = { ...answers };
  for (const id of ids) delete next[id];
  return next;
}

async function copyQuizTextToClipboard(quiz: StudioQuizSet): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(formatQuizMarkdown(quiz));
    return true;
  } catch {
    return false;
  }
}

function buildChoiceAttemptEntry(
  question: QuizQuestion,
  selectedIndex: number,
): QuizAttemptAnswer {
  return {
    questionId: question.id,
    selectedIndex,
    outcome: selectedIndex === question.correctIndex ? 'correct' : 'incorrect',
    answeredAt: Date.now(),
  };
}

function buildShortAttemptEntry(
  questionId: string,
  shortDrafts: Readonly<Record<string, string>>,
  outcome: 'correct' | 'partial' | 'incorrect',
): QuizAttemptAnswer {
  return {
    questionId,
    shortAnswerText: shortDrafts[questionId] ?? '',
    outcome,
    answeredAt: Date.now(),
  };
}

type QuizNavState = ReturnType<typeof useQuizSessionNavigation>;

function useQuizAttemptActions(params: {
  quiz: StudioQuizSet | null;
  nav: QuizNavState;
  answers: Readonly<Record<string, QuizAttemptAnswer>>;
  currentAnswer: QuizAttemptAnswer | undefined;
  onSaveQuiz: (nextQuiz: StudioQuizSet) => Promise<void>;
}) {
  const { quiz, nav, answers, currentAnswer, onSaveQuiz } = params;
  const completedAt = quiz?.lastAttempt?.completedAt ?? null;

  const persistAttempt = useCallback(
    (nextAnswers: Record<string, QuizAttemptAnswer>, nextCompletedAt: number | null) => {
      if (!quiz) return;
      void onSaveQuiz(buildUpdatedQuizAttempt(quiz, nextAnswers, nextCompletedAt));
    },
    [onSaveQuiz, quiz],
  );

  const handleSelectChoice = useCallback(
    (selectedIndex: number) => {
      const q = nav.currentQuestion;
      if (!q || currentAnswer) return;
      persistAttempt({ ...answers, [q.id]: buildChoiceAttemptEntry(q, selectedIndex) }, completedAt);
    },
    [answers, completedAt, currentAnswer, nav.currentQuestion, persistAttempt],
  );

  const handleShortAnswerGrade = useCallback(
    (outcome: 'correct' | 'partial' | 'incorrect') => {
      const q = nav.currentQuestion;
      if (!q) return;
      const entry = buildShortAttemptEntry(q.id, nav.shortDrafts, outcome);
      persistAttempt({ ...answers, [q.id]: entry }, completedAt);
    },
    [answers, completedAt, nav.currentQuestion, nav.shortDrafts, persistAttempt],
  );

  const handleFinishQuiz = useCallback(() => {
    persistAttempt({ ...answers }, Date.now());
    nav.setShowingSummary(true);
  }, [answers, nav, persistAttempt]);

  const handleRetakeAll = useCallback(() => {
    nav.setSubsetIds(null);
    nav.setCurrentIndex(0);
    nav.setShortDrafts({});
    nav.setRevealedIds({});
    nav.setShowingSummary(false);
    persistAttempt({}, null);
  }, [nav, persistAttempt]);

  const handleRetryMissed = useCallback(
    (missedIds: string[]) => {
      if (missedIds.length === 0) return;
      nav.setSubsetIds(missedIds);
      nav.setCurrentIndex(0);
      nav.setRevealedIds({});
      nav.setShowingSummary(false);
      persistAttempt(removeAnswerIds(answers, missedIds), null);
    },
    [answers, nav, persistAttempt],
  );

  return {
    handleSelectChoice,
    handleShortAnswerGrade,
    handleFinishQuiz,
    handleRetakeAll,
    handleRetryMissed,
  };
}

export function QuizModeView({
  quiz,
  loading,
  generating,
  canGenerate,
  isCompact,
  onGenerate,
  onSaveQuiz,
  onAddMissedToFlashcards,
  onSeekAudio,
  onPeekSource,
  onExploreInAi,
}: QuizModeViewProps) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const nav = useQuizSessionNavigation(quiz);

  const answers = quiz?.lastAttempt?.answers ?? {};
  const currentAnswer = nav.currentQuestion ? answers[nav.currentQuestion.id] : undefined;

  const actions = useQuizAttemptActions({
    quiz,
    nav,
    answers,
    currentAnswer,
    onSaveQuiz,
  });

  const handleCopyMarkdown = useCallback(async () => {
    if (!quiz) return;
    const ok = await copyQuizTextToClipboard(quiz);
    const toast = ok
      ? { kind: 'success' as const, icon: 'check' as const, title: t('studio.practice.copiedQuizToast') }
      : { kind: 'error' as const, title: t('studio.practice.copyQuizMd') };
    pushToast(toast);
  }, [pushToast, quiz, t]);

  useQuizChoiceHotkeys(
    nav.currentQuestion,
    nav.showingSummary || Boolean(currentAnswer),
    actions.handleSelectChoice,
  );

  const triggerGenerate = () =>
    void onGenerate({ difficulty: nav.difficulty, questionCount: nav.questionCount });

  const activeQuestion = nav.currentQuestion;
  const shortDraft = activeQuestion
    ? (nav.shortDrafts[activeQuestion.id] ?? currentAnswer?.shortAnswerText ?? '')
    : '';
  const shortRevealed = activeQuestion ? Boolean(nav.revealedIds[activeQuestion.id]) : false;

  return (
    <div data-testid="quiz-mode-view" className="flex flex-col gap-4">
      <QuizControlsBar
        difficulty={nav.difficulty}
        questionCount={nav.questionCount}
        hasQuiz={Boolean(quiz)}
        generating={generating}
        canGenerate={canGenerate}
        isCompact={isCompact}
        onChangeDifficulty={nav.setDifficulty}
        onChangeCount={nav.setQuestionCount}
        onGenerate={triggerGenerate}
        onCopyMarkdown={() => void handleCopyMarkdown()}
      />

      {!loading && !quiz && (
        <QuizEmptyState disabled={generating || !canGenerate} onGenerate={triggerGenerate} />
      )}

      {quiz && nav.showingSummary && (
        <QuizSummaryStage
          quiz={quiz}
          answers={answers}
          onAddMissed={() => void onAddMissedToFlashcards(quiz)}
          onRetryMissed={actions.handleRetryMissed}
          onRetakeAll={actions.handleRetakeAll}
          onPeekSource={onPeekSource}
          onSeekAudio={onSeekAudio}
          onExploreInAi={onExploreInAi}
        />
      )}

      {quiz && !nav.showingSummary && activeQuestion && (
        <QuizQuestionStage
          question={activeQuestion}
          answer={currentAnswer}
          currentIndex={nav.safeIndex}
          totalQuestions={nav.activeQuestions.length}
          shortDraft={shortDraft}
          shortRevealed={shortRevealed}
          onSelectChoice={actions.handleSelectChoice}
          onDraftChange={(text) =>
            nav.setShortDrafts((prev) => ({ ...prev, [activeQuestion.id]: text }))
          }
          onRevealShort={() =>
            nav.setRevealedIds((prev) => ({ ...prev, [activeQuestion.id]: true }))
          }
          onSelfGrade={actions.handleShortAnswerGrade}
          onPrev={() => nav.setCurrentIndex((idx) => Math.max(0, idx - 1))}
          onNext={() =>
            nav.setCurrentIndex((idx) => Math.min(nav.activeQuestions.length - 1, idx + 1))
          }
          onFinish={actions.handleFinishQuiz}
          onPeekSource={onPeekSource}
          onSeekAudio={onSeekAudio}
          onExploreInAi={onExploreInAi}
        />
      )}
    </div>
  );
}
