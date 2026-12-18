import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useI18n } from '../../../i18n';
import { RichInlineText, formatTimestampMs } from '../../../living-editor';
import { downloadBlobFile, toSafeExportFilename } from '../../../shared/noteFormatting';
import type { NoteLanguage } from '../../../shared/noteLanguage';
import type {
  ArtifactSourceRef,
  FlashcardRating,
  StudioFlashcard,
  StudioFlashcardDeck,
  StudioScopeKind,
} from '../../../shared/studioArtifactTypes';
import {
  countDeckStats,
  createInitialFlashcardSrs,
  formatFlashcardsTsv,
  MAX_FLASHCARD_COUNT,
  MAX_MANUAL_CARD_CHARS,
  previewNextReviewInterval,
  scheduleFlashcardReview,
  type DeckStats,
  type NextReviewInterval,
} from '../../../shared/studioPracticeEngine';
import { CustomButton, Icon, SegmentedControl, useToast } from '../../../ui-primitives';

type DeckViewMode = 'study' | 'edit';
type StudyFilter = 'due' | 'all';

export interface FlashcardDeckViewProps {
  scopeKind: StudioScopeKind;
  scopeId: string;
  scopeTitle: string;
  noteLanguage: NoteLanguage;
  sourceSignature: string;
  deck: StudioFlashcardDeck | null;
  loading: boolean;
  generating: boolean;
  canGenerate: boolean;
  isCompact: boolean;
  onGenerate: () => Promise<void>;
  onSaveDeck: (nextDeck: StudioFlashcardDeck) => Promise<void>;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onExploreInAi?: (prompt: string) => void;
}

let manualCardSeq = 0;

function createManualCardId(nowMs: number): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `fc_man_${globalThis.crypto.randomUUID().slice(0, 12)}`;
  }
  manualCardSeq += 1;
  return `fc_man_${nowMs.toString(36)}_${manualCardSeq.toString(36)}`;
}

const FLASHCARD_HOTKEY_BLOCKED_SELECTOR =
  '[role="textbox"], [role="combobox"], [role="dialog"], [aria-modal="true"]';

function isEditableTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLElement) {
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  }
  return target instanceof Element && Boolean(target.closest(FLASHCARD_HOTKEY_BLOCKED_SELECTOR));
}

function buildAskAiCardPrompt(card: StudioFlashcard): string {
  return `Help me understand and remember this flashcard concept clearly. Front: "${card.frontMd}". Back: "${card.backMd}"`;
}

function formatIntervalLabel(
  interval: NextReviewInterval,
  t: (
    key: 'studio.practice.intervalMinutes' | 'studio.practice.intervalDays',
    params: { count: number },
  ) => string,
): string {
  if (interval.unit === 'minutes') {
    return t('studio.practice.intervalMinutes', { count: interval.count });
  }
  return t('studio.practice.intervalDays', { count: interval.count });
}

interface DeckScopeMeta {
  scopeKind: StudioScopeKind;
  scopeId: string;
  scopeTitle: string;
  noteLanguage: NoteLanguage;
  sourceSignature: string;
}

function appendManualCardToDeck(
  deck: StudioFlashcardDeck | null,
  frontMd: string,
  backMd: string,
  meta: DeckScopeMeta,
  nowMs: number,
): StudioFlashcardDeck | null {
  if (deck && deck.cards.length >= MAX_FLASHCARD_COUNT) return null;
  const safeFront = frontMd.trim().slice(0, MAX_MANUAL_CARD_CHARS);
  const safeBack = backMd.trim().slice(0, MAX_MANUAL_CARD_CHARS);
  if (!safeFront || !safeBack) return null;
  const newCard: StudioFlashcard = {
    id: createManualCardId(nowMs),
    frontMd: safeFront,
    backMd: safeBack,
    srs: createInitialFlashcardSrs(nowMs),
    origin: 'manual',
    createdAt: nowMs,
    updatedAt: nowMs,
  };
  if (deck) {
    return {
      ...deck,
      cards: [...deck.cards, newCard],
      updatedAt: nowMs,
    };
  }
  return {
    id: `deck_${meta.scopeKind}_${meta.scopeId}_${nowMs.toString(36)}`,
    schemaVersion: 1,
    scopeKind: meta.scopeKind,
    scopeId: meta.scopeId,
    title: meta.scopeTitle || 'Flashcards',
    language: meta.noteLanguage,
    cards: [newCard],
    createdAt: nowMs,
    updatedAt: nowMs,
    sourceSignature: meta.sourceSignature,
  };
}

const RATING_KEY_MAP: Readonly<Record<string, FlashcardRating>> = {
  '1': 'again',
  '2': 'good',
  '3': 'easy',
};

function handleFlashcardHotkey(
  event: KeyboardEvent,
  revealed: boolean,
  onToggleReveal: () => void,
  onRate: (rating: FlashcardRating) => void,
): void {
  if (event.isComposing || event.repeat) return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (typeof document !== 'undefined' && document.querySelector('[aria-modal="true"]')) return;
  if (isEditableTarget(event.target)) return;
  if (event.key === ' ' || event.code === 'Space') {
    if (event.target instanceof Element && event.target.closest('button, a')) return;
    event.preventDefault();
    onToggleReveal();
    return;
  }
  if (!revealed) return;
  const rating = RATING_KEY_MAP[event.key];
  if (rating) {
    event.preventDefault();
    onRate(rating);
  }
}

function useFlashcardStudyHotkeys(
  enabled: boolean,
  revealed: boolean,
  onToggleReveal: () => void,
  onRate: (rating: FlashcardRating) => void,
): void {
  useEffect(() => {
    if (!enabled) return undefined;
    const listener = (event: KeyboardEvent) =>
      handleFlashcardHotkey(event, revealed, onToggleReveal, onRate);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [enabled, onRate, onToggleReveal, revealed]);
}

interface CardSourcePillProps {
  sourceRef?: ArtifactSourceRef;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
}

function CardSourcePill({ sourceRef, onPeekSource, onSeekAudio }: CardSourcePillProps) {
  const { t } = useI18n();
  if (!sourceRef) return null;
  const hasTimestamp = typeof sourceRef.audioStartMs === 'number';
  const label = hasTimestamp
    ? formatTimestampMs(sourceRef.audioStartMs!)
    : sourceRef.lectureTitle || t('studio.viewInNote');
  const handler = onPeekSource ?? onSeekAudio;
  if (!handler) return null;
  const iconName = hasTimestamp ? 'clock' : 'file-text';

  return (
    <button
      type="button"
      data-testid="flashcard-source-pill"
      aria-label={`${t('studio.viewInNote')} ${label}`}
      onClick={(e) => {
        e.stopPropagation();
        handler(sourceRef);
      }}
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

interface CardFormProps {
  initialFront?: string;
  initialBack?: string;
  testIdPrefix: string;
  onSubmit: (frontMd: string, backMd: string) => void;
  onCancel: () => void;
}

function FlashcardInlineForm({
  initialFront = '',
  initialBack = '',
  testIdPrefix,
  onSubmit,
  onCancel,
}: CardFormProps) {
  const { t } = useI18n();
  const [front, setFront] = useState(initialFront);
  const [back, setBack] = useState(initialBack);
  const frontId = useId();
  const backId = useId();

  const canSave = front.trim().length > 0 && back.trim().length > 0;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    onSubmit(
      front.trim().slice(0, MAX_MANUAL_CARD_CHARS),
      back.trim().slice(0, MAX_MANUAL_CARD_CHARS),
    );
  };

  return (
    <form
      data-testid={`${testIdPrefix}-form`}
      onSubmit={handleSubmit}
      className="flex flex-col gap-3 rounded-[14px] border p-4"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--accent-surface-border)',
      }}
    >
      <div className="flex flex-col gap-1.5">
        <label
          htmlFor={frontId}
          className="text-[12.5px] font-semibold"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('studio.practice.frontLabel')}
        </label>
        <textarea
          id={frontId}
          data-testid={`${testIdPrefix}-front-input`}
          rows={2}
          maxLength={MAX_MANUAL_CARD_CHARS}
          value={front}
          placeholder={t('studio.practice.frontPlaceholder')}
          onChange={(e) => setFront(e.target.value.slice(0, MAX_MANUAL_CARD_CHARS))}
          className="min-h-[68px] w-full resize-y rounded-[10px] border px-3 py-2 text-[16px] leading-[1.5] outline-none placeholder:text-[var(--text-muted)] min-[960px]:text-[14px]"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-control)',
            color: 'var(--text-primary)',
          }}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <label
          htmlFor={backId}
          className="text-[12.5px] font-semibold"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('studio.practice.backLabel')}
        </label>
        <textarea
          id={backId}
          data-testid={`${testIdPrefix}-back-input`}
          rows={3}
          maxLength={MAX_MANUAL_CARD_CHARS}
          value={back}
          placeholder={t('studio.practice.backPlaceholder')}
          onChange={(e) => setBack(e.target.value.slice(0, MAX_MANUAL_CARD_CHARS))}
          className="min-h-[84px] w-full resize-y rounded-[10px] border px-3 py-2 text-[16px] leading-[1.5] outline-none placeholder:text-[var(--text-muted)] min-[960px]:text-[14px]"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderColor: 'var(--border-control)',
            color: 'var(--text-primary)',
          }}
        />
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <CustomButton
          variant="secondary"
          visualSize="sm"
          data-testid={`${testIdPrefix}-cancel-btn`}
          onClick={onCancel}
        >
          {t('studio.practice.cancelEdit')}
        </CustomButton>
        <CustomButton
          type="submit"
          variant="primary"
          visualSize="sm"
          data-testid={`${testIdPrefix}-save-btn`}
          disabled={!canSave}
        >
          <Icon name="check" size={14} />
          <span>{t('studio.practice.saveCard')}</span>
        </CustomButton>
      </div>
    </form>
  );
}

interface EditorRowProps {
  card: StudioFlashcard;
  isEditing: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: (frontMd: string, backMd: string) => void;
  onDelete: () => void;
}

function FlashcardEditorRow({
  card,
  isEditing,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onDelete,
}: EditorRowProps) {
  const { t } = useI18n();

  if (isEditing) {
    return (
      <li data-testid={`flashcard-row-${card.id}`}>
        <FlashcardInlineForm
          initialFront={card.frontMd}
          initialBack={card.backMd}
          testIdPrefix={`flashcard-edit-${card.id}`}
          onSubmit={onSaveEdit}
          onCancel={onCancelEdit}
        />
      </li>
    );
  }

  return (
    <li
      data-testid={`flashcard-row-${card.id}`}
      className="flex flex-col gap-2 rounded-[12px] border p-3.5"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-semibold leading-[1.45]" style={{ color: 'var(--text-primary)' }}>
            <RichInlineText text={card.frontMd} />
          </div>
          <div className="mt-1 text-[13px] leading-[1.5]" style={{ color: 'var(--text-secondary)' }}>
            <RichInlineText text={card.backMd} />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <CustomButton
            variant="icon"
            visualSize="sm"
            aria-label={t('studio.practice.editDeck')}
            data-testid={`flashcard-edit-btn-${card.id}`}
            onClick={onStartEdit}
          >
            <Icon name="pencil" size={14} />
          </CustomButton>
          <CustomButton
            variant="icon"
            visualSize="sm"
            aria-label={t('studio.practice.deleteCard')}
            data-testid={`flashcard-delete-btn-${card.id}`}
            onClick={onDelete}
          >
            <Icon name="trash" size={14} />
          </CustomButton>
        </div>
      </div>
    </li>
  );
}

function FlashcardCaughtUpCard({ onReviewAll }: { onReviewAll: () => void }) {
  const { t } = useI18n();
  return (
    <section
      data-testid="flashcards-all-caught-up"
      className="flex flex-col items-center justify-center gap-2.5 rounded-[16px] border px-6 py-12 text-center"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <span
        className="inline-flex size-11 items-center justify-center rounded-full"
        style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success-text)' }}
      >
        <Icon name="check-circle" size={22} />
      </span>
      <h3 className="m-0 text-[16px] font-semibold" style={{ color: 'var(--text-primary)' }}>
        {t('studio.practice.allCaughtUpTitle')}
      </h3>
      <p
        className="m-0 max-w-[420px] text-[13px] leading-[1.55]"
        style={{ color: 'var(--text-secondary)' }}
      >
        {t('studio.practice.allCaughtUpDesc')}
      </p>
      <div className="mt-1.5">
        <CustomButton
          variant="secondary"
          visualSize="sm"
          data-testid="flashcards-review-all-btn"
          onClick={onReviewAll}
        >
          <Icon name="rotate-cw" size={14} />
          <span>{t('studio.practice.reviewAllAgain')}</span>
        </CustomButton>
      </div>
    </section>
  );
}

function FlashcardBackPanel({
  card,
  onExploreInAi,
}: {
  card: StudioFlashcard;
  onExploreInAi?: (prompt: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-testid="flashcard-back-section"
      className="flex flex-col gap-3 border-t pt-4 motion-safe:transition-opacity motion-safe:duration-150"
      style={{ borderColor: 'var(--border-hairline)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          className="text-[11.5px] font-semibold uppercase tracking-[0.04em]"
          style={{ color: 'var(--accent-text)' }}
        >
          {t('studio.practice.backLabel')}
        </span>
        {onExploreInAi && (
          <CustomButton
            variant="ghost"
            visualSize="xs"
            data-testid="flashcard-ask-ai-btn"
            onClick={() => onExploreInAi(buildAskAiCardPrompt(card))}
          >
            <Icon name="sparkles" size={12.5} />
            <span>{t('studio.practice.askAiCard')}</span>
          </CustomButton>
        )}
      </div>

      <div
        data-testid="flashcard-back-text"
        className="text-[15px] leading-[1.6]"
        style={{ color: 'var(--text-primary)' }}
      >
        <RichInlineText text={card.backMd} />
      </div>
    </div>
  );
}

function FlashcardRatingBar({
  card,
  onRate,
}: {
  card: StudioFlashcard;
  onRate: (rating: FlashcardRating) => void;
}) {
  const { t } = useI18n();
  const againInterval = formatIntervalLabel(previewNextReviewInterval(card.srs, 'again'), t);
  const goodInterval = formatIntervalLabel(previewNextReviewInterval(card.srs, 'good'), t);
  const easyInterval = formatIntervalLabel(previewNextReviewInterval(card.srs, 'easy'), t);

  return (
    <div data-testid="flashcard-rating-bar" className="grid grid-cols-3 gap-2.5">
      <button
        type="button"
        data-testid="flashcard-rate-again"
        onClick={() => onRate('again')}
        className="flex min-h-[52px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-[12px] border px-3 py-2 motion-safe:transition-colors motion-safe:duration-150"
        style={{
          backgroundColor: 'var(--danger-soft)',
          borderColor: 'var(--danger)',
          color: 'var(--danger-text)',
        }}
      >
        <span className="text-[13.5px] font-semibold">{t('studio.practice.rateAgain')}</span>
        <span className="font-mono text-[11.5px] tabular-nums opacity-85">{againInterval}</span>
      </button>

      <button
        type="button"
        data-testid="flashcard-rate-good"
        onClick={() => onRate('good')}
        className="flex min-h-[52px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-[12px] border px-3 py-2 motion-safe:transition-colors motion-safe:duration-150"
        style={{
          backgroundColor: 'var(--accent-soft)',
          borderColor: 'var(--accent-surface-border)',
          color: 'var(--accent-text)',
        }}
      >
        <span className="text-[13.5px] font-semibold">{t('studio.practice.rateGood')}</span>
        <span className="font-mono text-[11.5px] tabular-nums opacity-85">{goodInterval}</span>
      </button>

      <button
        type="button"
        data-testid="flashcard-rate-easy"
        onClick={() => onRate('easy')}
        className="flex min-h-[52px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-[12px] border px-3 py-2 motion-safe:transition-colors motion-safe:duration-150"
        style={{
          backgroundColor: 'var(--success-soft)',
          borderColor: 'var(--success)',
          color: 'var(--success-text)',
        }}
      >
        <span className="text-[13.5px] font-semibold">{t('studio.practice.rateEasy')}</span>
        <span className="font-mono text-[11.5px] tabular-nums opacity-85">{easyInterval}</span>
      </button>
    </div>
  );
}

interface StudyStageProps {
  activeCard: StudioFlashcard | null;
  totalInFilter: number;
  displayIndex: number;
  filter: StudyFilter;
  revealed: boolean;
  onChangeFilter: (next: StudyFilter) => void;
  onToggleReveal: () => void;
  onRate: (rating: FlashcardRating) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onExploreInAi?: (prompt: string) => void;
}

function FlashcardStudyStage({
  activeCard,
  totalInFilter,
  displayIndex,
  filter,
  revealed,
  onChangeFilter,
  onToggleReveal,
  onRate,
  onPeekSource,
  onSeekAudio,
  onExploreInAi,
}: StudyStageProps) {
  const { t } = useI18n();
  const filterOptions = useMemo(
    () => [
      { value: 'due' as const, label: t('studio.practice.filterDue'), testId: 'flashcards-filter-due' },
      { value: 'all' as const, label: t('studio.practice.filterAll'), testId: 'flashcards-filter-all' },
    ],
    [t],
  );

  if (!activeCard) {
    return <FlashcardCaughtUpCard onReviewAll={() => onChangeFilter('all')} />;
  }

  return (
    <div data-testid="flashcards-study-stage" className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<StudyFilter>
          ariaLabel={t('studio.practice.studyMode')}
          size="sm"
          value={filter}
          onChange={onChangeFilter}
          options={filterOptions}
        />
        <span
          data-testid="flashcards-study-counter"
          className="font-mono text-[12px] font-semibold tabular-nums"
          style={{ color: 'var(--text-secondary)' }}
        >
          {displayIndex + 1} / {totalInFilter}
        </span>
      </div>

      <div
        data-testid="flashcard-stage-card"
        className="flex min-h-[260px] flex-col justify-between gap-4 rounded-[18px] border p-5 motion-safe:transition-colors motion-safe:duration-150"
        style={{
          backgroundColor: 'var(--bg-card)',
          borderColor: 'var(--border-hairline)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="text-[11.5px] font-semibold uppercase tracking-[0.04em]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('studio.practice.frontLabel')}
            </span>
            {activeCard.topicHeading && (
              <span
                className="inline-flex h-[24px] max-w-[200px] items-center truncate rounded-full px-2.5 text-[11.5px] font-medium"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                {activeCard.topicHeading}
              </span>
            )}
          </div>

          <CardSourcePill
            sourceRef={activeCard.sourceRef}
            onPeekSource={onPeekSource}
            onSeekAudio={onSeekAudio}
          />
        </div>

        <button
          type="button"
          data-testid="flashcard-flip-surface"
          aria-expanded={revealed}
          onClick={onToggleReveal}
          className="flex min-h-[92px] w-full cursor-pointer flex-col items-start justify-center rounded-[12px] border-0 bg-transparent p-1 text-left"
        >
          <div
            data-testid="flashcard-front-text"
            className="text-[17px] font-semibold leading-[1.5]"
            style={{ color: 'var(--text-primary)' }}
          >
            <RichInlineText text={activeCard.frontMd} />
          </div>
        </button>

        {revealed ? (
          <FlashcardBackPanel card={activeCard} onExploreInAi={onExploreInAi} />
        ) : (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t pt-3.5"
            style={{ borderColor: 'var(--border-hairline)' }}
          >
            <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              {t('studio.practice.flipHint')}
            </span>
            <CustomButton
              variant="primary"
              visualSize="sm"
              data-testid="flashcard-show-answer-btn"
              onClick={onToggleReveal}
            >
              <Icon name="eye" size={14} />
              <span>{t('studio.practice.showAnswer')}</span>
            </CustomButton>
          </div>
        )}
      </div>

      {revealed && <FlashcardRatingBar card={activeCard} onRate={onRate} />}
    </div>
  );
}

interface DeckToolbarProps {
  mode: DeckViewMode;
  stats: DeckStats;
  hasCards: boolean;
  generating: boolean;
  canGenerate: boolean;
  canAddCard: boolean;
  isCompact: boolean;
  onChangeMode: (next: DeckViewMode) => void;
  onGenerate: () => void;
  onToggleAdd: () => void;
  onExportTsv: () => void;
}

function FlashcardDeckToolbar({
  mode,
  stats,
  hasCards,
  generating,
  canGenerate,
  canAddCard,
  isCompact,
  onChangeMode,
  onGenerate,
  onToggleAdd,
  onExportTsv,
}: DeckToolbarProps) {
  const { t } = useI18n();
  const modeOptions = useMemo(
    () => [
      { value: 'study' as const, label: t('studio.practice.studyMode'), testId: 'flashcards-mode-study' },
      { value: 'edit' as const, label: t('studio.practice.editDeck'), testId: 'flashcards-mode-edit' },
    ],
    [t],
  );

  let generateLabel = t('studio.practice.generateCards');
  if (generating) generateLabel = t('studio.practice.generatingCards');
  else if (hasCards) generateLabel = t('studio.practice.regenerateCards');

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border p-3.5"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: 'var(--border-hairline)',
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className={isCompact ? 'kl-scroll-fade-x max-w-full overflow-x-auto' : undefined}>
          <SegmentedControl<DeckViewMode>
            ariaLabel={t('studio.practice.flashcardsTitle')}
            size="sm"
            value={mode}
            onChange={onChangeMode}
            options={modeOptions}
          />
        </div>

        <div
          data-testid="flashcards-stats-bar"
          className="flex flex-wrap items-center gap-1.5 text-[12px] font-medium tabular-nums"
        >
          <span
            className="inline-flex h-[26px] items-center rounded-full px-2.5"
            style={{
              backgroundColor: stats.due > 0 ? 'var(--accent-soft)' : 'var(--bg-subtle)',
              color: stats.due > 0 ? 'var(--accent-text)' : 'var(--text-secondary)',
            }}
          >
            {t('studio.practice.dueSummary', { due: stats.due })}
          </span>
          <span
            className="inline-flex h-[26px] items-center rounded-full px-2.5"
            style={{
              backgroundColor: stats.mastered > 0 ? 'var(--success-soft)' : 'var(--bg-subtle)',
              color: stats.mastered > 0 ? 'var(--success-text)' : 'var(--text-secondary)',
            }}
          >
            {t('studio.practice.masteredSummary', { mastered: stats.mastered })}
          </span>
          <span
            className="inline-flex h-[26px] items-center rounded-full px-2.5"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            {t('studio.practice.totalSummary', { total: stats.total })}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <CustomButton
          variant="primary"
          visualSize="sm"
          data-testid="flashcards-generate-btn"
          loading={generating}
          disabled={generating || !canGenerate}
          onClick={onGenerate}
        >
          <Icon name="sparkles" size={14} />
          <span>{generateLabel}</span>
        </CustomButton>

        <CustomButton
          variant="secondary"
          visualSize="sm"
          data-testid="flashcards-add-card-btn"
          disabled={!canAddCard}
          onClick={onToggleAdd}
        >
          <Icon name="plus" size={14} />
          <span>{t('studio.practice.addCard')}</span>
        </CustomButton>

        {hasCards && (
          <CustomButton
            variant="outline"
            visualSize="sm"
            data-testid="flashcards-export-tsv-btn"
            onClick={onExportTsv}
          >
            <Icon name="download" size={14} />
            <span>{t('studio.practice.exportTsv')}</span>
          </CustomButton>
        )}
      </div>
    </div>
  );
}

function FlashcardEmptyState({
  disabled,
  onGenerate,
  onAddCard,
}: {
  disabled: boolean;
  onGenerate: () => void;
  onAddCard: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-testid="flashcards-empty-state"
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
        <Icon name="layers" size={21} />
      </span>
      <h3 className="m-0 text-[15.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
        {t('studio.practice.cardsEmptyTitle')}
      </h3>
      <p
        className="m-0 max-w-[440px] text-[13px] leading-[1.55]"
        style={{ color: 'var(--text-secondary)' }}
      >
        {t('studio.practice.cardsEmptyDesc')}
      </p>
      <div className="mt-1.5 flex flex-wrap items-center justify-center gap-2">
        <CustomButton variant="primary" visualSize="sm" disabled={disabled} onClick={onGenerate}>
          <Icon name="sparkles" size={14} />
          <span>{t('studio.practice.generateCards')}</span>
        </CustomButton>
        <CustomButton variant="secondary" visualSize="sm" onClick={onAddCard}>
          <Icon name="plus" size={14} />
          <span>{t('studio.practice.addCard')}</span>
        </CustomButton>
      </div>
    </div>
  );
}

async function exportDeckTsvWithFallback(
  deck: StudioFlashcardDeck,
  scopeTitle: string,
): Promise<boolean> {
  const tsv = formatFlashcardsTsv(deck);
  const filename = toSafeExportFilename(`${scopeTitle || deck.title}-flashcards`, 'tsv');
  const downloaded = downloadBlobFile(tsv, 'text/tab-separated-values;charset=utf-8', filename);
  if (downloaded.ok) return true;
  try {
    await navigator.clipboard.writeText(tsv);
    return true;
  } catch {
    return false;
  }
}

function replaceCardInDeck(
  deck: StudioFlashcardDeck,
  cardId: string,
  updater: (card: StudioFlashcard) => StudioFlashcard,
  nowMs: number,
): StudioFlashcardDeck {
  return {
    ...deck,
    cards: deck.cards.map((c) => (c.id === cardId ? updater(c) : c)),
    updatedAt: nowMs,
  };
}

function advanceStudyIndex(prev: number, filter: StudyFilter, total: number): number {
  if (filter !== 'all' || total <= 1) return 0;
  return (prev + 1) % total;
}

function FlashcardEditorList({
  cards,
  editingCardId,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onDelete,
}: {
  cards: readonly StudioFlashcard[];
  editingCardId: string | null;
  onStartEdit: (id: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (id: string, front: string, back: string) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <ul data-testid="flashcards-editor-list" className="m-0 flex list-none flex-col gap-2.5 p-0">
      {cards.map((card) => (
        <FlashcardEditorRow
          key={card.id}
          card={card}
          isEditing={editingCardId === card.id}
          onStartEdit={() => onStartEdit(card.id)}
          onCancelEdit={onCancelEdit}
          onSaveEdit={(front, back) => onSaveEdit(card.id, front, back)}
          onDelete={() => onDelete(card.id)}
        />
      ))}
    </ul>
  );
}

function applyCardEditToDeck(
  deck: StudioFlashcardDeck | null,
  cardId: string,
  frontMd: string,
  backMd: string,
  nowMs: number,
): StudioFlashcardDeck | null {
  if (!deck) return null;
  const safeFront = frontMd.trim().slice(0, MAX_MANUAL_CARD_CHARS);
  const safeBack = backMd.trim().slice(0, MAX_MANUAL_CARD_CHARS);
  if (!safeFront || !safeBack) return null;
  return replaceCardInDeck(
    deck,
    cardId,
    (c) => ({ ...c, frontMd: safeFront, backMd: safeBack, updatedAt: nowMs }),
    nowMs,
  );
}

function buildExportTsvToast(ok: boolean, successTitle: string, errorTitle: string) {
  if (ok) {
    return { kind: 'success' as const, icon: 'check' as const, title: successTitle };
  }
  return { kind: 'error' as const, title: errorTitle };
}

function hasExportableDeckCards(deck: StudioFlashcardDeck | null): deck is StudioFlashcardDeck {
  return Boolean(deck && deck.cards.length > 0);
}

function useFlashcardDeckMutations(params: {
  deck: StudioFlashcardDeck | null;
  scopeMeta: DeckScopeMeta;
  editingCardId: string | null;
  setEditingCardId: (id: string | null) => void;
  setAddingCard: (v: boolean) => void;
  setClockTick: (ms: number) => void;
  onSaveDeck: (nextDeck: StudioFlashcardDeck) => Promise<void>;
}) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const { deck, scopeMeta, editingCardId, setEditingCardId, setAddingCard, setClockTick, onSaveDeck } =
    params;

  const handleAddManualCard = useCallback(
    async (frontMd: string, backMd: string) => {
      const nowMs = Date.now();
      const nextDeck = appendManualCardToDeck(deck, frontMd, backMd, scopeMeta, nowMs);
      if (!nextDeck) {
        setAddingCard(false);
        return;
      }
      setClockTick(nowMs);
      setAddingCard(false);
      await onSaveDeck(nextDeck);
      pushToast({ kind: 'success', icon: 'check', title: t('studio.practice.cardAddedToast') });
    },
    [deck, onSaveDeck, pushToast, scopeMeta, setAddingCard, setClockTick, t],
  );

  const handleSaveCardEdit = useCallback(
    async (cardId: string, frontMd: string, backMd: string) => {
      const next = applyCardEditToDeck(deck, cardId, frontMd, backMd, Date.now());
      if (!next) return;
      setEditingCardId(null);
      await onSaveDeck(next);
      pushToast({ kind: 'success', icon: 'check', title: t('studio.practice.cardSavedToast') });
    },
    [deck, onSaveDeck, pushToast, setEditingCardId, t],
  );

  const handleDeleteCard = useCallback(
    async (cardId: string) => {
      if (!deck) return;
      const nowMs = Date.now();
      const cards = deck.cards.filter((c) => c.id !== cardId);
      if (editingCardId === cardId) setEditingCardId(null);
      await onSaveDeck({ ...deck, cards, updatedAt: nowMs });
      pushToast({ kind: 'info', title: t('studio.practice.cardDeletedToast') });
    },
    [deck, editingCardId, onSaveDeck, pushToast, setEditingCardId, t],
  );

  const handleExportTsv = useCallback(async () => {
    if (!hasExportableDeckCards(deck)) return;
    const ok = await exportDeckTsvWithFallback(deck, scopeMeta.scopeTitle);
    pushToast(
      buildExportTsvToast(
        ok,
        t('studio.practice.exportedTsvToast'),
        t('studio.practice.exportTsv'),
      ),
    );
  }, [deck, pushToast, scopeMeta.scopeTitle, t]);

  return { handleAddManualCard, handleSaveCardEdit, handleDeleteCard, handleExportTsv };
}

function filterStudyCards(
  deck: StudioFlashcardDeck | null,
  filter: StudyFilter,
  effectiveNow: number,
): readonly StudioFlashcard[] {
  if (!deck) return [];
  if (filter === 'all') return deck.cards;
  return deck.cards.filter((card) => card.srs.dueAt <= effectiveNow);
}

function useCloseAddFormAtLimit(
  canAddCard: boolean,
  addingCard: boolean,
  setAddingCard: (v: boolean) => void,
): void {
  useEffect(() => {
    if (!canAddCard && addingCard) {
      setAddingCard(false);
    }
  }, [addingCard, canAddCard, setAddingCard]);
}

interface FlashcardDeckBodyProps {
  deck: StudioFlashcardDeck | null;
  hasCards: boolean;
  loading: boolean;
  generating: boolean;
  canGenerate: boolean;
  mode: DeckViewMode;
  filter: StudyFilter;
  revealed: boolean;
  activeCard: StudioFlashcard | null;
  studyCount: number;
  safeIndex: number;
  editingCardId: string | null;
  onGenerate: () => void;
  onStartAddCard: () => void;
  onChangeFilter: (next: StudyFilter) => void;
  onToggleReveal: () => void;
  onRate: (rating: FlashcardRating) => void;
  onStartEdit: (id: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (id: string, front: string, back: string) => void;
  onDelete: (id: string) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onExploreInAi?: (prompt: string) => void;
}

function FlashcardDeckBody({
  deck,
  hasCards,
  loading,
  generating,
  canGenerate,
  mode,
  filter,
  revealed,
  activeCard,
  studyCount,
  safeIndex,
  editingCardId,
  onGenerate,
  onStartAddCard,
  onChangeFilter,
  onToggleReveal,
  onRate,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onDelete,
  onPeekSource,
  onSeekAudio,
  onExploreInAi,
}: FlashcardDeckBodyProps) {
  if (!loading && !hasCards) {
    return (
      <FlashcardEmptyState
        disabled={generating || !canGenerate}
        onGenerate={onGenerate}
        onAddCard={onStartAddCard}
      />
    );
  }
  if (hasCards && mode === 'study') {
    return (
      <FlashcardStudyStage
        activeCard={activeCard}
        totalInFilter={studyCount}
        displayIndex={safeIndex}
        filter={filter}
        revealed={revealed}
        onChangeFilter={onChangeFilter}
        onToggleReveal={onToggleReveal}
        onRate={onRate}
        onPeekSource={onPeekSource}
        onSeekAudio={onSeekAudio}
        onExploreInAi={onExploreInAi}
      />
    );
  }
  if (hasCards && mode === 'edit' && deck) {
    return (
      <FlashcardEditorList
        cards={deck.cards}
        editingCardId={editingCardId}
        onStartEdit={onStartEdit}
        onCancelEdit={onCancelEdit}
        onSaveEdit={onSaveEdit}
        onDelete={onDelete}
      />
    );
  }
  return null;
}

export function FlashcardDeckView({
  scopeKind,
  scopeId,
  scopeTitle,
  noteLanguage,
  sourceSignature,
  deck,
  loading,
  generating,
  canGenerate,
  isCompact,
  onGenerate,
  onSaveDeck,
  onSeekAudio,
  onPeekSource,
  onExploreInAi,
}: FlashcardDeckViewProps) {
  const [mode, setMode] = useState<DeckViewMode>('study');
  const [filter, setFilter] = useState<StudyFilter>('due');
  const [cardIndex, setCardIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [addingCard, setAddingCard] = useState(false);
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [clockTick, setClockTick] = useState(() => Date.now());

  const effectiveNow = Math.max(clockTick, deck?.updatedAt ?? 0);
  const stats = useMemo(() => countDeckStats(deck, effectiveNow), [deck, effectiveNow]);
  const studyCards = useMemo(
    () => filterStudyCards(deck, filter, effectiveNow),
    [deck, effectiveNow, filter],
  );
  const safeIndex = Math.min(cardIndex, Math.max(0, studyCards.length - 1));
  const activeCard = studyCards[safeIndex] ?? null;

  useEffect(() => {
    setCardIndex(0);
    setRevealed(false);
  }, [deck?.id, filter]);

  const toggleReveal = useCallback(() => setRevealed((prev) => !prev), []);

  const handleRateCard = useCallback(
    (rating: FlashcardRating) => {
      if (!deck || !activeCard) return;
      const nowMs = Date.now();
      const next = replaceCardInDeck(
        deck,
        activeCard.id,
        (c) => scheduleFlashcardReview(c, rating, nowMs),
        nowMs,
      );
      setClockTick(nowMs);
      setRevealed(false);
      setCardIndex((prev) => advanceStudyIndex(prev, filter, studyCards.length));
      void onSaveDeck(next);
    },
    [activeCard, deck, filter, onSaveDeck, studyCards.length],
  );

  useFlashcardStudyHotkeys(
    mode === 'study' && !addingCard && Boolean(activeCard),
    revealed,
    toggleReveal,
    handleRateCard,
  );

  const scopeMeta = useMemo<DeckScopeMeta>(
    () => ({ scopeKind, scopeId, scopeTitle, noteLanguage, sourceSignature }),
    [noteLanguage, scopeId, scopeKind, scopeTitle, sourceSignature],
  );

  const mutations = useFlashcardDeckMutations({
    deck,
    scopeMeta,
    editingCardId,
    setEditingCardId,
    setAddingCard,
    setClockTick,
    onSaveDeck,
  });

  const hasCards = hasExportableDeckCards(deck);
  const canAddCard = (deck?.cards.length ?? 0) < MAX_FLASHCARD_COUNT;
  useCloseAddFormAtLimit(canAddCard, addingCard, setAddingCard);

  return (
    <div data-testid="flashcard-deck-view" className="flex flex-col gap-4">
      <FlashcardDeckToolbar
        mode={mode}
        stats={stats}
        hasCards={hasCards}
        generating={generating}
        canGenerate={canGenerate}
        canAddCard={canAddCard}
        isCompact={isCompact}
        onChangeMode={setMode}
        onGenerate={() => void onGenerate()}
        onToggleAdd={() => setAddingCard((prev) => canAddCard && !prev)}
        onExportTsv={() => void mutations.handleExportTsv()}
      />

      {addingCard && canAddCard && (
        <FlashcardInlineForm
          testIdPrefix="flashcard-add"
          onSubmit={(front, back) => void mutations.handleAddManualCard(front, back)}
          onCancel={() => setAddingCard(false)}
        />
      )}

      <FlashcardDeckBody
        deck={deck}
        hasCards={hasCards}
        loading={loading}
        generating={generating}
        canGenerate={canGenerate}
        mode={mode}
        filter={filter}
        revealed={revealed}
        activeCard={activeCard}
        studyCount={studyCards.length}
        safeIndex={safeIndex}
        editingCardId={editingCardId}
        onGenerate={() => void onGenerate()}
        onStartAddCard={() => setAddingCard(true)}
        onChangeFilter={setFilter}
        onToggleReveal={toggleReveal}
        onRate={handleRateCard}
        onStartEdit={setEditingCardId}
        onCancelEdit={() => setEditingCardId(null)}
        onSaveEdit={(id, front, back) => void mutations.handleSaveCardEdit(id, front, back)}
        onDelete={(id) => void mutations.handleDeleteCard(id)}
        onPeekSource={onPeekSource}
        onSeekAudio={onSeekAudio}
        onExploreInAi={onExploreInAi}
      />
    </div>
  );
}
