import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useI18n } from '../../i18n';
import { formatTimestampMs } from '../../living-editor';
import {
  formatLocalIsoDate,
  isActionItemOverdue,
  sanitizeIsoDate,
} from '../../shared/studioActionEngine';
import type {
  ActionItemCategory,
  ActionItemPriority,
  ArtifactSourceRef,
  StudioActionItem,
} from '../../shared/studioArtifactTypes';
import {
  CustomButton,
  CustomInput,
  CustomTextarea,
  Icon,
  Popover,
  Tooltip,
} from '../../ui-primitives';

export type ActionItemRowProps = Readonly<{
  item: StudioActionItem;
  showLectureBadge: boolean;
  detectedParticipants: readonly string[];
  userName?: string | null;
  onToggleStatus: (id: string) => void;
  onUpdate: (
    id: string,
    patch: Partial<
      Pick<
        StudioActionItem,
        | 'title'
        | 'details'
        | 'status'
        | 'assignee'
        | 'isMine'
        | 'dueDate'
        | 'dueIsoDate'
        | 'priority'
        | 'category'
      >
    >,
  ) => void;
  onDelete: (id: string) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onAskAi?: (item: StudioActionItem) => void;
}>;

const PRIORITY_ORDER: readonly ActionItemPriority[] = ['high', 'medium', 'low'];
const CATEGORY_ORDER: readonly ActionItemCategory[] = [
  'action',
  'decision_followup',
  'homework',
  'exam_prep',
  'reading',
  'clarify',
];

function priorityStyle(priority: ActionItemPriority): { bg: string; color: string; border: string } {
  switch (priority) {
    case 'high':
      return {
        bg: 'var(--danger-soft)',
        color: 'var(--danger-text)',
        border: 'transparent',
      };
    case 'medium':
      return {
        bg: 'var(--warning-bg)',
        color: 'var(--warning-text)',
        border: 'transparent',
      };
    case 'low':
    default:
      return {
        bg: 'var(--bg-subtle)',
        color: 'var(--text-secondary)',
        border: 'transparent',
      };
  }
}

export function ActionItemRow({
  item,
  showLectureBadge,
  detectedParticipants,
  userName,
  onToggleStatus,
  onUpdate,
  onDelete,
  onSeekAudio,
  onPeekSource,
  onAskAi,
}: ActionItemRowProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(item.title);
  const [detailsDraft, setDetailsDraft] = useState(item.details ?? '');

  const [ownerOpen, setOwnerOpen] = useState(false);
  const [ownerDraft, setOwnerDraft] = useState(item.assignee ?? '');
  const [dueOpen, setDueOpen] = useState(false);
  const [dueDraft, setDueDraft] = useState(item.dueIsoDate ?? item.dueDate ?? '');
  const [priorityOpen, setPriorityOpen] = useState(false);

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const ownerBtnRef = useRef<HTMLButtonElement | null>(null);
  const dueBtnRef = useRef<HTMLButtonElement | null>(null);
  const priorityBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
    }
  }, [editingTitle]);

  const titleInputId = useId();
  const ownerInputId = useId();
  const dueInputId = useId();
  const detailsInputId = useId();

  const isDone = item.status === 'done';
  const isClarify = item.status === 'needs_clarification';
  const overdue = isActionItemOverdue(item);
  const prioColors = priorityStyle(item.priority);

  const priorityLabel = (p: ActionItemPriority): string => {
    if (p === 'high') return t('studio.tasks.priorityHigh');
    if (p === 'medium') return t('studio.tasks.priorityMedium');
    return t('studio.tasks.priorityLow');
  };

  const categoryLabel = (cat: ActionItemCategory): string => {
    switch (cat) {
      case 'decision_followup':
        return t('studio.tasks.catDecision');
      case 'homework':
        return t('studio.tasks.catHomework');
      case 'exam_prep':
        return t('studio.tasks.catExamPrep');
      case 'reading':
        return t('studio.tasks.catReading');
      case 'clarify':
        return t('studio.tasks.catClarify');
      case 'action':
      default:
        return t('studio.tasks.catAction');
    }
  };

  const commitTitleEdit = () => {
    const cleaned = titleDraft.replace(/\s+/g, ' ').trim();
    if (cleaned && cleaned !== item.title) {
      onUpdate(item.id, { title: cleaned });
    } else {
      setTitleDraft(item.title);
    }
    setEditingTitle(false);
  };

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitTitleEdit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setTitleDraft(item.title);
      setEditingTitle(false);
    }
  };

  const applyDuePreset = (daysFromToday: number | null) => {
    if (daysFromToday === null) {
      onUpdate(item.id, { dueDate: null, dueIsoDate: null });
      setDueDraft('');
      setDueOpen(false);
      return;
    }
    const target = new Date();
    target.setDate(target.getDate() + daysFromToday);
    const iso = formatLocalIsoDate(target);
    const label =
      daysFromToday === 0
        ? t('studio.tasks.dueToday')
        : daysFromToday === 1
          ? t('studio.tasks.dueTomorrow')
          : iso;
    onUpdate(item.id, { dueDate: label, dueIsoDate: iso });
    setDueDraft(iso);
    setDueOpen(false);
  };

  const commitCustomDue = () => {
    const trimmed = dueDraft.trim();
    if (!trimmed) {
      onUpdate(item.id, { dueDate: null, dueIsoDate: null });
    } else {
      const iso = sanitizeIsoDate(trimmed);
      onUpdate(item.id, { dueDate: trimmed, dueIsoDate: iso });
    }
    setDueOpen(false);
  };

  const commitCustomOwner = () => {
    const trimmed = ownerDraft.trim();
    onUpdate(item.id, {
      assignee: trimmed || null,
      status: trimmed && item.status === 'needs_clarification' ? 'open' : item.status,
    });
    setOwnerOpen(false);
  };

  const timestampLabel = (() => {
    if (!item.sourceRef) return null;
    const hasMs = typeof item.sourceRef.audioStartMs === 'number';
    const timeStr = hasMs ? formatTimestampMs(item.sourceRef.audioStartMs!) : null;
    if (showLectureBadge && item.sourceRef.lectureTitle && timeStr) {
      return `${item.sourceRef.lectureTitle} · ${timeStr}`;
    }
    if (timeStr) return timeStr;
    if (showLectureBadge && item.sourceRef.lectureTitle) return item.sourceRef.lectureTitle;
    return null;
  })();

  const selfDisplayName =
    userName && userName.trim() && userName.trim().toLowerCase() !== 'guest learner'
      ? userName.trim()
      : t('studio.tasks.me');

  return (
    <li
      data-testid={`action-item-row-${item.id}`}
      data-action-status={item.status}
      className="rounded-[12px] border transition-colors duration-150"
      style={{
        backgroundColor: 'var(--bg-card)',
        borderColor: isClarify ? 'var(--warning-surface-border)' : 'var(--border-hairline)',
      }}
    >
      <div className="flex items-start gap-1 px-1.5 py-1.5 sm:px-2">
        {/* Custom 44x44px ARIA checkbox ring (zero native checkbox, zero double focus ring) */}
        <button
          type="button"
          role="checkbox"
          aria-checked={isDone}
          aria-label={isDone ? t('studio.tasks.markIncomplete') : t('studio.tasks.markComplete')}
          data-testid={`action-item-check-${item.id}`}
          onClick={() => onToggleStatus(item.id)}
          className="kl-hit-target-btn group inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
        >
          <span
            aria-hidden="true"
            className="inline-flex size-[21px] items-center justify-center rounded-full border-[1.75px] transition-colors duration-150 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
            style={{
              backgroundColor: isDone ? 'var(--accent)' : 'transparent',
              borderColor: isDone
                ? 'var(--accent)'
                : isClarify
                  ? 'var(--warning-border)'
                  : 'var(--border-strong)',
              color: 'var(--on-accent)',
            }}
          >
            {isDone ? <Icon name="check" size={13} strokeWidth={2.4} /> : null}
          </span>
        </button>

        <div className="flex min-w-0 flex-1 flex-col gap-1.5 py-1.5">
          {/* Inline editable title */}
          {editingTitle ? (
            <div className="pr-1">
              <CustomInput
                ref={titleInputRef}
                id={titleInputId}
                label={t('studio.tasks.editTitle')}
                hideLabelVisually
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={commitTitleEdit}
                onKeyDown={handleTitleKeyDown}
                data-testid={`action-item-title-input-${item.id}`}
              />
            </div>
          ) : (
            <div className="flex items-start gap-2">
              <button
                type="button"
                data-testid={`action-item-title-${item.id}`}
                onClick={() => {
                  setTitleDraft(item.title);
                  setEditingTitle(true);
                }}
                className="kl-hit-target-btn group -my-2 flex min-h-[44px] min-w-[44px] flex-1 cursor-text items-center rounded-[6px] border-0 bg-transparent py-2 text-left text-[14.5px] font-medium leading-[1.45] transition-colors duration-150"
                style={{
                  color: isDone ? 'var(--text-muted)' : 'var(--text-primary)',
                  textDecoration: isDone ? 'line-through' : 'none',
                }}
              >
                <span className="rounded-[4px] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]">
                  {item.title}
                </span>
              </button>
            </div>
          )}

          {/* Scannable inline metadata pills */}
          <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5">
            {/* Owner pill */}
            <button
              ref={ownerBtnRef}
              type="button"
              data-testid={`action-item-owner-${item.id}`}
              aria-label={`${t('studio.tasks.ownerLabel')}: ${item.assignee ?? t('studio.tasks.unassigned')}`}
              aria-haspopup="dialog"
              aria-expanded={ownerOpen}
              onClick={() => {
                setOwnerDraft(item.assignee ?? '');
                setOwnerOpen((prev) => !prev);
              }}
              className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
            >
              <span
                className="inline-flex h-[26px] items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                style={{
                  backgroundColor: item.isMine
                    ? 'var(--accent-soft)'
                    : item.assignee
                      ? 'var(--bg-subtle)'
                      : 'transparent',
                  color: item.isMine
                    ? 'var(--accent-text)'
                    : item.assignee
                      ? 'var(--text-primary)'
                      : 'var(--text-secondary)',
                  border: item.assignee ? '1px solid transparent' : '1px dashed var(--border-hairline)',
                }}
              >
                <Icon name="user" size={11.5} />
                <span className="max-w-[120px] truncate">
                  {item.assignee ? `@${item.assignee}` : t('studio.tasks.unassigned')}
                </span>
              </span>
            </button>

            {/* Due date pill */}
            <button
              ref={dueBtnRef}
              type="button"
              data-testid={`action-item-due-${item.id}`}
              aria-label={`${t('studio.tasks.dueLabel')}: ${item.dueDate ?? t('studio.tasks.dueAdd')}`}
              aria-haspopup="dialog"
              aria-expanded={dueOpen}
              onClick={() => {
                setDueDraft(item.dueIsoDate ?? item.dueDate ?? '');
                setDueOpen((prev) => !prev);
              }}
              className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
            >
              <span
                className="inline-flex h-[26px] items-center gap-1 rounded-full px-2.5 text-[12px] font-medium tabular-nums transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                style={{
                  backgroundColor: overdue
                    ? 'var(--danger-soft)'
                    : item.dueDate
                      ? 'var(--bg-subtle)'
                      : 'transparent',
                  color: overdue
                    ? 'var(--danger-text)'
                    : item.dueDate
                      ? 'var(--text-primary)'
                      : 'var(--text-secondary)',
                  border: item.dueDate ? '1px solid transparent' : '1px dashed var(--border-hairline)',
                }}
              >
                <Icon name="calendar" size={11.5} />
                <span className="max-w-[120px] truncate">
                  {overdue
                    ? `${t('studio.tasks.overdue')} · ${item.dueDate}`
                    : item.dueDate ?? t('studio.tasks.dueAdd')}
                </span>
              </span>
            </button>

            {/* Priority pill (icon + label + verified WCAG AA tint) */}
            <button
              ref={priorityBtnRef}
              type="button"
              data-testid={`action-item-priority-${item.id}`}
              aria-label={`${t('studio.tasks.priorityLabel')}: ${priorityLabel(item.priority)}`}
              aria-haspopup="dialog"
              aria-expanded={priorityOpen}
              onClick={() => setPriorityOpen((prev) => !prev)}
              className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
            >
              <span
                className="inline-flex h-[26px] items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                style={{
                  backgroundColor: prioColors.bg,
                  color: prioColors.color,
                }}
              >
                <Icon name="flag" size={11.5} />
                <span>{priorityLabel(item.priority)}</span>
              </span>
            </button>

            {/* Category badge */}
            <span
              className="inline-flex h-[24px] items-center rounded-full px-2 text-[11.5px] font-medium"
              style={{
                backgroundColor: isClarify ? 'var(--warning-bg)' : 'var(--bg-subtle)',
                color: isClarify ? 'var(--warning-text)' : 'var(--text-secondary)',
              }}
            >
              {categoryLabel(item.category)}
            </span>

            {/* Linked-to-note indicator */}
            {item.linkedNoteBlock ? (
              <Tooltip content={t('studio.tasks.syncedWithNote')} placement="top">
                <span
                  aria-label={t('studio.tasks.syncedWithNote')}
                  className="inline-flex size-[24px] items-center justify-center rounded-full"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <Icon name="link" size={12} />
                </span>
              </Tooltip>
            ) : null}

            {/* Clickable [mm:ss] audio jump chip */}
            {timestampLabel && item.sourceRef && onSeekAudio ? (
              <button
                type="button"
                data-testid={`action-item-timestamp-${item.id}`}
                aria-label={`${t('playback.playSession')} ${timestampLabel}`}
                onClick={() => onSeekAudio(item.sourceRef!)}
                className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
              >
                <span
                  className="inline-flex h-[26px] items-center gap-1 rounded-full px-2.5 font-mono text-[11.5px] font-medium tabular-nums transition-colors duration-150 hover:opacity-85 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent-text)',
                  }}
                >
                  <Icon name="play" size={10} />
                  <span className="max-w-[170px] truncate">{timestampLabel}</span>
                </span>
              </button>
            ) : null}
          </div>
        </div>

        {/* Progressive disclosure chevron */}
        <Tooltip
          content={expanded ? t('studio.tasks.hideDetails') : t('studio.tasks.showDetails')}
          placement="top"
        >
          <button
            type="button"
            data-testid={`action-item-expand-${item.id}`}
            aria-expanded={expanded}
            aria-label={expanded ? t('studio.tasks.hideDetails') : t('studio.tasks.showDetails')}
            onClick={() => {
              setDetailsDraft(item.details ?? '');
              setExpanded((prev) => !prev);
            }}
            className="kl-hit-target-btn group inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
          >
            <span
              className="inline-flex size-[30px] items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Icon
                name="chevron-down"
                size={15}
                className={`motion-safe:transition-transform motion-safe:duration-150 ${expanded ? 'rotate-180' : ''}`}
              />
            </span>
          </button>
        </Tooltip>
      </div>

      {/* Progressive Detail Drawer */}
      {expanded ? (
        <div
          data-testid={`action-item-drawer-${item.id}`}
          className="flex flex-col gap-3 border-t px-4 py-3"
          style={{
            borderColor: 'var(--border-subtle)',
            backgroundColor: 'var(--bg-rail)',
            borderBottomLeftRadius: '11px',
            borderBottomRightRadius: '11px',
          }}
        >
          {item.sourceQuote ? (
            <div
              className="rounded-[9px] border px-3 py-2"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-hairline)',
              }}
            >
              <span
                className="block text-[11px] font-semibold uppercase tracking-[0.04em]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('studio.tasks.sourceQuoteLabel')}
              </span>
              <p
                className="m-0 mt-1 text-[13px] leading-[1.5]"
                style={{ color: 'var(--text-primary)' }}
              >
                {item.sourceQuote}
              </p>
            </div>
          ) : null}

          {item.decisionContext ? (
            <div className="text-[12.5px] leading-[1.45]">
              <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('studio.tasks.decisionLabel')}:{' '}
              </span>
              <span style={{ color: 'var(--text-secondary)' }}>{item.decisionContext}</span>
            </div>
          ) : null}

          {item.blockerOrDependency ? (
            <div className="text-[12.5px] leading-[1.45]">
              <span className="font-semibold" style={{ color: 'var(--warning-text)' }}>
                {t('studio.tasks.blockerLabel')}:{' '}
              </span>
              <span style={{ color: 'var(--text-secondary)' }}>{item.blockerOrDependency}</span>
            </div>
          ) : null}

          {/* Category picker chips */}
          <div className="flex flex-wrap items-center gap-1.5">
            {CATEGORY_ORDER.map((cat) => {
              const selected = item.category === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  aria-pressed={selected}
                  onClick={() =>
                    onUpdate(item.id, {
                      category: cat,
                      status:
                        cat === 'clarify' && item.status !== 'done'
                          ? 'needs_clarification'
                          : item.status === 'needs_clarification'
                            ? 'open'
                            : item.status,
                    })
                  }
                  className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
                >
                  <span
                    className="inline-flex h-[26px] items-center rounded-full px-2.5 text-[11.5px] font-medium transition-colors duration-150 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                    style={{
                      backgroundColor: selected ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                      color: selected ? 'var(--accent-text)' : 'var(--text-secondary)',
                      border: `1px solid ${selected ? 'var(--accent-surface-border)' : 'var(--border-hairline)'}`,
                    }}
                  >
                    {categoryLabel(cat)}
                  </span>
                </button>
              );
            })}
          </div>

          <CustomTextarea
            id={detailsInputId}
            label={t('studio.tasks.detailsLabel')}
            rows={2}
            value={detailsDraft}
            placeholder={t('studio.tasks.detailsPlaceholder')}
            onChange={(e) => setDetailsDraft(e.target.value)}
            onBlur={() => {
              const cleaned = detailsDraft.trim();
              if (cleaned !== (item.details ?? '')) {
                onUpdate(item.id, { details: cleaned || undefined });
              }
            }}
          />

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {item.sourceRef && onPeekSource ? (
                <CustomButton
                  variant="secondary"
                  visualSize="sm"
                  data-testid={`action-item-peek-${item.id}`}
                  onClick={() => onPeekSource(item.sourceRef!)}
                >
                  <Icon name="file-text" size={13.5} />
                  <span>{t('studio.viewInNote')}</span>
                </CustomButton>
              ) : null}

              {onAskAi ? (
                <CustomButton
                  variant="secondary"
                  visualSize="sm"
                  data-testid={`action-item-ask-ai-${item.id}`}
                  onClick={() => onAskAi(item)}
                >
                  <Icon name="sparkles" size={13.5} />
                  <span>{t('studio.tasks.askAiNextSteps')}</span>
                </CustomButton>
              ) : null}
            </div>

            <CustomButton
              variant="ghost"
              visualSize="sm"
              data-testid={`action-item-delete-${item.id}`}
              onClick={() => onDelete(item.id)}
              style={{ color: 'var(--danger-text)' }}
            >
              <Icon name="trash" size={13.5} />
              <span>{t('studio.tasks.deleteTask')}</span>
            </CustomButton>
          </div>
        </div>
      ) : null}

      {/* Owner Picker Popover */}
      <Popover
        open={ownerOpen}
        onClose={() => setOwnerOpen(false)}
        anchorRef={ownerBtnRef}
        ariaLabel={t('studio.tasks.ownerLabel')}
        align="start"
        placement="bottom"
        focusFirst
        className="w-[260px] p-2.5"
      >
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-0.5">
            <button
              type="button"
              onClick={() => {
                onUpdate(item.id, {
                  assignee: selfDisplayName,
                  isMine: true,
                  status: item.status === 'needs_clarification' ? 'open' : item.status,
                });
                setOwnerOpen(false);
              }}
              className="flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-[8px] border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--accent-text)' }}
            >
              <span>{t('studio.tasks.assignToMe')}</span>
              {item.isMine ? <Icon name="check" size={14} /> : null}
            </button>

            {detectedParticipants.map((participant) => (
              <button
                key={participant}
                type="button"
                onClick={() => {
                  onUpdate(item.id, {
                    assignee: participant,
                    status: item.status === 'needs_clarification' ? 'open' : item.status,
                  });
                  setOwnerOpen(false);
                }}
                className="flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-[8px] border-0 bg-transparent px-2.5 text-left text-[13px] transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-primary)' }}
              >
                <span className="truncate">@{participant}</span>
                {item.assignee === participant ? <Icon name="check" size={14} /> : null}
              </button>
            ))}

            {item.assignee ? (
              <button
                type="button"
                onClick={() => {
                  onUpdate(item.id, { assignee: null, isMine: false });
                  setOwnerOpen(false);
                }}
                className="flex min-h-[44px] w-full cursor-pointer items-center rounded-[8px] border-0 bg-transparent px-2.5 text-left text-[13px] transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('studio.tasks.unassigned')}
              </button>
            ) : null}
          </div>

          <div
            className="flex items-center gap-1.5 border-t pt-2"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <CustomInput
              id={ownerInputId}
              label={t('studio.tasks.ownerLabel')}
              hideLabelVisually
              value={ownerDraft}
              placeholder={t('studio.tasks.ownerPlaceholder')}
              onChange={(e) => setOwnerDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitCustomOwner();
                }
              }}
            />
            <CustomButton variant="primary" visualSize="sm" onClick={commitCustomOwner}>
              {t('common.save')}
            </CustomButton>
          </div>
        </div>
      </Popover>

      {/* Due Date Picker Popover (Zero native <input type="date">!) */}
      <Popover
        open={dueOpen}
        onClose={() => setDueOpen(false)}
        anchorRef={dueBtnRef}
        ariaLabel={t('studio.tasks.dueLabel')}
        align="start"
        placement="bottom"
        focusFirst
        className="w-[272px] p-2.5"
      >
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-2 gap-1.5">
            <CustomButton variant="secondary" visualSize="sm" onClick={() => applyDuePreset(0)}>
              {t('studio.tasks.dueToday')}
            </CustomButton>
            <CustomButton variant="secondary" visualSize="sm" onClick={() => applyDuePreset(1)}>
              {t('studio.tasks.dueTomorrow')}
            </CustomButton>
            <CustomButton variant="secondary" visualSize="sm" onClick={() => applyDuePreset(7)}>
              {t('studio.tasks.dueNextWeek')}
            </CustomButton>
            <CustomButton variant="ghost" visualSize="sm" onClick={() => applyDuePreset(null)}>
              {t('studio.tasks.dueClear')}
            </CustomButton>
          </div>

          <div
            className="flex items-center gap-1.5 border-t pt-2"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <CustomInput
              id={dueInputId}
              label={t('studio.tasks.dueLabel')}
              hideLabelVisually
              value={dueDraft}
              placeholder={t('studio.tasks.dueCustomPlaceholder')}
              onChange={(e) => setDueDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitCustomDue();
                }
              }}
            />
            <CustomButton variant="primary" visualSize="sm" onClick={commitCustomDue}>
              {t('common.save')}
            </CustomButton>
          </div>
        </div>
      </Popover>

      {/* Priority Picker Popover */}
      <Popover
        open={priorityOpen}
        onClose={() => setPriorityOpen(false)}
        anchorRef={priorityBtnRef}
        ariaLabel={t('studio.tasks.priorityLabel')}
        align="start"
        placement="bottom"
        focusFirst
        className="w-[180px] p-1.5"
      >
        <div className="flex flex-col gap-0.5">
          {PRIORITY_ORDER.map((level) => {
            const colors = priorityStyle(level);
            return (
              <button
                key={level}
                type="button"
                onClick={() => {
                  onUpdate(item.id, { priority: level });
                  setPriorityOpen(false);
                }}
                className="flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-[8px] border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{ color: colors.color }}
              >
                <span className="inline-flex items-center gap-2">
                  <Icon name="flag" size={13} />
                  <span>{priorityLabel(level)}</span>
                </span>
                {item.priority === level ? <Icon name="check" size={14} /> : null}
              </button>
            );
          })}
        </div>
      </Popover>
    </li>
  );
}
