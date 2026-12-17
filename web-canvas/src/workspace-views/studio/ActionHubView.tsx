import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useI18n } from '../../i18n';
import { toSafeExportFilename } from '../../shared/noteFormatting';
import {
  filterActionItems,
  formatActionHubChatSummary,
  formatActionHubChecklist,
  formatActionHubCsv,
  formatActionHubFollowUpEmail,
  groupActionItems,
  isActionItemDueSoon,
} from '../../shared/studioActionEngine';
import type {
  ActionHubFilter,
  ActionHubGroupBy,
  ActionItemCategory,
  ActionItemPriority,
  ArtifactSourceRef,
  StudioActionItem,
  StudioScopeKind,
  StudioScopePrivacyInfo,
} from '../../shared/studioArtifactTypes';
import {
  CustomButton,
  CustomSelect,
  Icon,
  Popover,
  SegmentedControl,
  useToast,
  type SelectOption,
} from '../../ui-primitives';
import { ActionItemRow } from './ActionItemRow';
import type { ManualActionDraft, ToggleActionResult } from './useStudioArtifacts';

export type ActionHubViewProps = Readonly<{
  scopeKind: StudioScopeKind;
  scopeTitle: string;
  isCompact: boolean;
  items: readonly StudioActionItem[];
  detectedParticipants: readonly string[];
  privacy: StudioScopePrivacyInfo;
  loading: boolean;
  extracting: boolean;
  userName?: string | null;
  canAddToNotes: boolean;
  onExtract: () => Promise<{ items: StudioActionItem[]; usedAi: boolean } | null>;
  onAddManual: (draft: ManualActionDraft) => Promise<StudioActionItem | null>;
  onToggleStatus: (id: string) => Promise<ToggleActionResult>;
  onUpdateItem: (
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
  ) => Promise<StudioActionItem | null>;
  onDeleteItem: (id: string) => Promise<StudioActionItem | null>;
  onRestoreItem: (item: StudioActionItem) => Promise<void>;
  onAddOpenTasksToNotes?: () => Promise<number>;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
  onPeekSource?: (ref: ArtifactSourceRef) => void;
  onAskAiForItem?: (item: StudioActionItem) => void;
}>;

function downloadCsvFile(filename: string, csvText: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return false;
  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  try {
    const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
    url = URL.createObjectURL(blob);
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && anchor.parentNode) anchor.parentNode.removeChild(anchor);
    if (url) {
      const toRevoke = url;
      setTimeout(() => {
        try {
          URL.revokeObjectURL?.(toRevoke);
        } catch {
          // Ignore teardown errors
        }
      }, 1000);
    }
  }
}

export function ActionHubView({
  scopeKind,
  scopeTitle,
  isCompact,
  items,
  detectedParticipants,
  privacy,
  loading,
  extracting,
  userName,
  canAddToNotes,
  onExtract,
  onAddManual,
  onToggleStatus,
  onUpdateItem,
  onDeleteItem,
  onRestoreItem,
  onAddOpenTasksToNotes,
  onSeekAudio,
  onPeekSource,
  onAskAiForItem,
}: ActionHubViewProps) {
  const { t, language } = useI18n();
  const { pushToast } = useToast();

  const [filter, setFilter] = useState<ActionHubFilter>('all');
  const [onlyClarify, setOnlyClarify] = useState(false);
  const [groupBy, setGroupBy] = useState<ActionHubGroupBy>(
    scopeKind === 'course' ? 'lecture' : 'status',
  );
  const [quickTitle, setQuickTitle] = useState('');
  const [quickFocused, setQuickFocused] = useState(false);
  const [quickPriority, setQuickPriority] = useState<ActionItemPriority>('medium');
  const [quickCategory, setQuickCategory] = useState<ActionItemCategory>('action');
  const [exportOpen, setExportOpen] = useState(false);

  const exportBtnRef = useRef<HTMLButtonElement | null>(null);
  const quickInputId = useId();
  const groupSelectId = useId();

  const stats = useMemo(() => {
    let done = 0;
    let high = 0;
    let dueSoon = 0;
    let clarify = 0;
    for (const item of items) {
      if (item.status === 'done') {
        done += 1;
      } else {
        if (item.priority === 'high') high += 1;
        if (isActionItemDueSoon(item)) dueSoon += 1;
        if (item.status === 'needs_clarification') clarify += 1;
      }
    }
    const total = items.length;
    const pct = total > 0 ? done / total : 0;
    return { total, done, open: total - done, high, dueSoon, clarify, pct };
  }, [items]);

  const filteredItems = useMemo(
    () =>
      filterActionItems(items, filter, {
        onlyNeedsClarification: onlyClarify,
      }),
    [filter, items, onlyClarify],
  );

  const groups = useMemo(
    () =>
      groupActionItems(filteredItems, groupBy, {
        statusOpen: t('studio.tasks.bucketOpen'),
        statusClarify: t('studio.tasks.bucketClarify'),
        statusDone: t('studio.tasks.bucketDone'),
        priorityHigh: t('studio.tasks.priorityHigh'),
        priorityMedium: t('studio.tasks.priorityMedium'),
        priorityLow: t('studio.tasks.priorityLow'),
        unassigned: t('studio.tasks.unassigned'),
        generalLecture: t('studio.tasks.generalLecture'),
      }),
    [filteredItems, groupBy, t],
  );

  const groupOptions = useMemo<readonly SelectOption[]>(
    () => [
      { value: 'status', label: t('studio.tasks.groupStatus') },
      { value: 'priority', label: t('studio.tasks.groupPriority') },
      { value: 'owner', label: t('studio.tasks.groupOwner') },
      { value: 'lecture', label: t('studio.tasks.groupLecture') },
    ],
    [t],
  );

  const filterOptions = useMemo(
    () => [
      {
        value: 'all' as const,
        label: t('studio.tasks.filterAll'),
        badge: stats.total || undefined,
        testId: 'action-hub-filter-all',
      },
      {
        value: 'open' as const,
        label: t('studio.tasks.filterOpen'),
        badge: stats.open || undefined,
        testId: 'action-hub-filter-open',
      },
      {
        value: 'due_soon' as const,
        label: t('studio.tasks.filterDueSoon'),
        badge: stats.dueSoon || undefined,
        testId: 'action-hub-filter-due_soon',
      },
      {
        value: 'mine' as const,
        label: t('studio.tasks.filterMine'),
        testId: 'action-hub-filter-mine',
      },
      {
        value: 'done' as const,
        label: t('studio.tasks.filterDone'),
        badge: stats.done || undefined,
        testId: 'action-hub-filter-done',
      },
    ],
    [stats.done, stats.dueSoon, stats.open, stats.total, t],
  );

  const handleQuickAdd = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = quickTitle.trim();
    if (!trimmed) return;
    const created = await onAddManual({
      title: trimmed,
      priority: quickPriority,
      category: quickCategory,
    });
    if (created) {
      setQuickTitle('');
    }
  };

  const handleExtractClick = async () => {
    const res = await onExtract();
    if (!res) return;
    pushToast({
      kind: 'success',
      icon: 'check',
      title: res.usedAi
        ? t('studio.tasks.extractedToast', { count: res.items.length })
        : t('studio.tasks.extractedOfflineToast', { count: res.items.length }),
    });
  };

  const handleToggle = async (id: string) => {
    const result = await onToggleStatus(id);
    if (result.noteSyncBlocked === 'user_locked' || result.noteSyncBlocked === 'protected') {
      pushToast({
        kind: 'info',
        title: t('studio.tasks.lockedNoteNotice'),
      });
    }
  };

  const handleDelete = async (id: string) => {
    const removed = await onDeleteItem(id);
    if (!removed) return;
    pushToast({
      kind: 'info',
      title: t('studio.tasks.deletedToast'),
      description: removed.title,
      action: {
        label: t('studio.tasks.undo'),
        onClick: () => {
          void onRestoreItem(removed);
        },
      },
    });
  };

  const copyTextWithToast = async (text: string) => {
    setExportOpen(false);
    try {
      await navigator.clipboard.writeText(text);
      pushToast({ kind: 'success', icon: 'check', title: t('studio.tasks.copiedToast') });
    } catch {
      pushToast({ kind: 'error', title: 'Could not copy notes.' });
    }
  };

  const handleExportCsv = () => {
    setExportOpen(false);
    const csv = formatActionHubCsv(items);
    const filename = toSafeExportFilename(`${scopeTitle}-tasks`, 'csv');
    if (downloadCsvFile(filename, csv)) {
      pushToast({ kind: 'success', icon: 'check', title: t('studio.tasks.csvSavedToast') });
    } else {
      pushToast({ kind: 'error', title: 'Could not save note file. Please try again.' });
    }
  };

  const handleAddToNotesClick = async () => {
    setExportOpen(false);
    if (!onAddOpenTasksToNotes) return;
    const count = await onAddOpenTasksToNotes();
    pushToast({
      kind: count > 0 ? 'success' : 'info',
      icon: count > 0 ? 'check' : undefined,
      title:
        count > 0
          ? t('studio.tasks.addedToNotesToast', { count })
          : t('studio.tasks.noneToAddToast'),
    });
  };

  const ringRadius = 17;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringDashOffset = ringCircumference * (1 - stats.pct);
  const extractDisabled =
    extracting || privacy.privacyUnavailable || privacy.publicBlockCount === 0;

  return (
    <div
      data-testid="action-hub-view"
      className="mx-auto flex w-full max-w-[840px] flex-col gap-4 pb-8"
    >
      {/* Telemetry & Progress Header Card */}
      <section
        aria-label={t('studio.tasks.title')}
        className="flex flex-wrap items-center justify-between gap-4 rounded-[14px] border p-4"
        style={{
          backgroundColor: 'var(--bg-card)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <div className="flex min-w-0 items-center gap-3.5">
          {/* Circular SVG Progress Ring */}
          <div className="relative flex size-[44px] shrink-0 items-center justify-center">
            <svg width="44" height="44" viewBox="0 0 44 44" aria-hidden="true">
              <circle
                cx="22"
                cy="22"
                r={ringRadius}
                fill="none"
                stroke="var(--border-hairline)"
                strokeWidth="3.5"
              />
              <circle
                cx="22"
                cy="22"
                r={ringRadius}
                fill="none"
                stroke="var(--accent)"
                strokeWidth="3.5"
                strokeLinecap="round"
                strokeDasharray={ringCircumference}
                strokeDashoffset={ringDashOffset}
                transform="rotate(-90 22 22)"
                className="motion-safe:transition-[stroke-dashoffset] motion-safe:duration-300"
              />
            </svg>
            <span
              className="absolute font-mono text-[11px] font-semibold tabular-nums"
              style={{ color: 'var(--text-primary)' }}
            >
              {Math.round(stats.pct * 100)}%
            </span>
          </div>

          <div className="flex min-w-0 flex-col">
            <h2
              className="m-0 text-[16px] font-semibold leading-snug tracking-[-0.015em]"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('studio.tasks.title')}
            </h2>
            <div
              data-testid="action-hub-telemetry"
              className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] font-medium tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>{t('studio.tasks.progressSummary', { done: stats.done, total: stats.total })}</span>
              {stats.high > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span style={{ color: 'var(--danger-text)' }}>
                    {t('studio.tasks.highCount', { count: stats.high })}
                  </span>
                </>
              ) : null}
              {stats.dueSoon > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span style={{ color: 'var(--accent-text)' }}>
                    {t('studio.tasks.dueSoonCount', { count: stats.dueSoon })}
                  </span>
                </>
              ) : null}
              {stats.clarify > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span style={{ color: 'var(--warning-text)' }}>
                    {t('studio.tasks.clarifyCount', { count: stats.clarify })}
                  </span>
                </>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <CustomButton
            variant="primary"
            visualSize="sm"
            data-testid="action-hub-extract-btn"
            loading={extracting}
            disabled={extractDisabled}
            onClick={() => void handleExtractClick()}
          >
            <Icon name="sparkles" size={14} />
            <span>{extracting ? t('studio.tasks.extracting') : t('studio.tasks.extract')}</span>
          </CustomButton>

          <CustomButton
            ref={exportBtnRef}
            variant="secondary"
            visualSize="sm"
            data-testid="action-hub-export-btn"
            aria-haspopup="dialog"
            aria-expanded={exportOpen}
            disabled={items.length === 0}
            onClick={() => setExportOpen((prev) => !prev)}
          >
            <Icon name="share" size={14} />
            <span>{t('studio.tasks.copyExport')}</span>
            <Icon name="chevron-down" size={13} />
          </CustomButton>
        </div>
      </section>

      {/* No Public Notes / Privacy Unavailable Banner */}
      {privacy.privacyUnavailable || privacy.publicBlockCount === 0 ? (
        <div
          role="status"
          data-testid="action-hub-privacy-empty"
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
            <p className="m-0 mt-0.5">
              {privacy.privacyUnavailable
                ? t('studio.privacyUnavailableDesc')
                : t('studio.noPublicNotesDesc')}
            </p>
          </div>
        </div>
      ) : null}

      {/* Filter Bar + Grouping Control */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className={isCompact ? 'kl-scroll-fade-x max-w-full overflow-x-auto' : undefined}>
            <SegmentedControl<ActionHubFilter>
              ariaLabel={t('studio.tasks.filterAria')}
              size="sm"
              value={filter}
              onChange={(next) => {
                setFilter(next);
                setOnlyClarify(false);
              }}
              options={filterOptions}
            />
          </div>

          {stats.clarify > 0 ? (
            <button
              type="button"
              data-testid="action-hub-clarify-chip"
              aria-pressed={onlyClarify}
              onClick={() => setOnlyClarify((prev) => !prev)}
              className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
            >
              <span
                className="inline-flex h-[30px] items-center gap-1.5 rounded-full px-3 text-[12px] font-medium tabular-nums transition-colors duration-150 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                style={{
                  backgroundColor: onlyClarify ? 'var(--warning-bg)' : 'var(--bg-card)',
                  color: onlyClarify ? 'var(--warning-text)' : 'var(--text-secondary)',
                  border: `1px solid ${onlyClarify ? 'var(--warning-surface-border)' : 'var(--border-hairline)'}`,
                }}
              >
                <Icon name="help-circle" size={13} />
                <span>{t('studio.tasks.needsClarificationPill', { count: stats.clarify })}</span>
              </span>
            </button>
          ) : null}
        </div>

        <div className="shrink-0">
          <CustomSelect
            id={groupSelectId}
            ariaLabel={t('studio.tasks.groupByAria')}
            variant="ghost"
            value={groupBy}
            options={groupOptions}
            onChange={(val) => setGroupBy(val as ActionHubGroupBy)}
          />
        </div>
      </div>

      {/* Zero-Modal Inline Quick-Add Bar */}
      <form
        onSubmit={(e) => void handleQuickAdd(e)}
        data-testid="action-hub-quick-add"
        className="flex flex-col gap-2 rounded-[12px] border p-2 transition-colors duration-150"
        style={{
          backgroundColor: 'var(--bg-card)',
          borderColor: quickFocused ? 'var(--accent-surface-border)' : 'var(--border-hairline)',
        }}
      >
        <div className="flex items-center gap-2 pl-2">
          <Icon name="plus" size={16} className="shrink-0" style={{ color: 'var(--text-secondary)' }} />
          <label htmlFor={quickInputId} className="sr-only">
            {t('studio.tasks.quickAddLabel')}
          </label>
          <input
            id={quickInputId}
            type="text"
            data-testid="action-hub-quick-add-input"
            value={quickTitle}
            placeholder={t('studio.tasks.quickAddPlaceholder')}
            onFocus={() => setQuickFocused(true)}
            onChange={(e) => setQuickTitle(e.target.value)}
            className="kl-input-bare min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[16px] min-[960px]:text-[14px] outline-none placeholder:text-[var(--text-muted)]"
            style={{ color: 'var(--text-primary)' }}
          />
          <CustomButton
            type="submit"
            variant={quickTitle.trim() ? 'primary' : 'secondary'}
            visualSize="sm"
            disabled={!quickTitle.trim()}
            data-testid="action-hub-quick-add-submit"
          >
            {t('studio.tasks.quickAddButton')}
          </CustomButton>
        </div>

        {quickFocused || quickTitle.trim().length > 0 ? (
          <div
            className="flex flex-wrap items-center gap-1.5 border-t px-2 pt-2"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            {(['high', 'medium', 'low'] as const).map((p) => {
              const active = quickPriority === p;
              const label =
                p === 'high'
                  ? t('studio.tasks.priorityHigh')
                  : p === 'medium'
                    ? t('studio.tasks.priorityMedium')
                    : t('studio.tasks.priorityLow');
              return (
                <button
                  key={p}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setQuickPriority(p)}
                  className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
                >
                  <span
                    className="inline-flex h-[26px] items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                      color: active ? 'var(--accent-text)' : 'var(--text-secondary)',
                    }}
                  >
                    <Icon name="flag" size={11} />
                    <span>{label}</span>
                  </span>
                </button>
              );
            })}
            <span
              aria-hidden="true"
              className="mx-1 h-4 w-px"
              style={{ backgroundColor: 'var(--border-hairline)' }}
            />
            {(['action', 'homework', 'exam_prep', 'reading'] as const).map((cat) => {
              const active = quickCategory === cat;
              const label =
                cat === 'homework'
                  ? t('studio.tasks.catHomework')
                  : cat === 'exam_prep'
                    ? t('studio.tasks.catExamPrep')
                    : cat === 'reading'
                      ? t('studio.tasks.catReading')
                      : t('studio.tasks.catAction');
              return (
                <button
                  key={cat}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setQuickCategory(cat)}
                  className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
                >
                  <span
                    className="inline-flex h-[26px] items-center rounded-full px-2.5 text-[11.5px] font-medium group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                      color: active ? 'var(--accent-text)' : 'var(--text-secondary)',
                    }}
                  >
                    {label}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
      </form>

      {/* Grouped Task List or Serene Empty State */}
      {!loading && groups.length === 0 ? (
        <div
          data-testid="action-hub-empty"
          className="flex flex-col items-center justify-center gap-2.5 rounded-[14px] border border-dashed px-6 py-12 text-center"
          style={{
            borderColor: 'var(--border-hairline)',
            backgroundColor: 'var(--bg-rail)',
          }}
        >
          <span
            className="inline-flex size-10 items-center justify-center rounded-full"
            style={{ backgroundColor: 'var(--bg-elevated)', color: 'var(--accent-text)' }}
          >
            <Icon name="check-circle" size={20} />
          </span>
          <p className="m-0 text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {items.length === 0
              ? t('studio.tasks.emptyTitle')
              : t('studio.tasks.emptyFilteredTitle')}
          </p>
          <p
            className="m-0 max-w-[440px] text-[13px] leading-[1.5]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {items.length === 0
              ? t('studio.tasks.emptyDesc')
              : t('studio.tasks.emptyFilteredDesc')}
          </p>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
            {items.length > 0 ? (
              <CustomButton
                variant="secondary"
                visualSize="sm"
                onClick={() => {
                  setFilter('all');
                  setOnlyClarify(false);
                }}
              >
                {t('studio.tasks.resetFilter')}
              </CustomButton>
            ) : (
              <CustomButton
                variant="primary"
                visualSize="sm"
                disabled={extractDisabled}
                onClick={() => void handleExtractClick()}
              >
                <Icon name="sparkles" size={14} />
                <span>{t('studio.tasks.extract')}</span>
              </CustomButton>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          {groups.map((bucket) => (
            <section
              key={bucket.key}
              data-testid={`action-group-${bucket.key}`}
              aria-label={bucket.label}
              className="flex flex-col gap-2"
            >
              <div className="flex items-center justify-between px-1">
                <h3
                  className="m-0 text-[12.5px] font-semibold uppercase tracking-[0.04em]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {bucket.label}
                </h3>
                <span
                  className="font-mono text-[11.5px] font-medium tabular-nums"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {bucket.items.length}
                </span>
              </div>
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {bucket.items.map((item) => (
                  <ActionItemRow
                    key={item.id}
                    item={item}
                    showLectureBadge={scopeKind === 'course'}
                    detectedParticipants={detectedParticipants}
                    userName={userName}
                    onToggleStatus={(id) => void handleToggle(id)}
                    onUpdate={(id, patch) => void onUpdateItem(id, patch)}
                    onDelete={(id) => void handleDelete(id)}
                    onSeekAudio={onSeekAudio}
                    onPeekSource={onPeekSource}
                    onAskAi={onAskAiForItem}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {/* Copy / Export Popover */}
      <Popover
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        anchorRef={exportBtnRef}
        ariaLabel={t('studio.tasks.copyExport')}
        align="end"
        placement="bottom"
        focusFirst
        className="w-[248px] p-1.5"
      >
        <div data-testid="action-hub-export-menu" className="flex flex-col gap-0.5">
          <button
            type="button"
            data-testid="action-hub-copy-checklist"
            onClick={() => void copyTextWithToast(formatActionHubChecklist(scopeTitle, items))}
            className="flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
            <Icon name="clipboard" size={14} style={{ color: 'var(--text-secondary)' }} />
            <span>{t('studio.tasks.copyChecklist')}</span>
          </button>

          <button
            type="button"
            data-testid="action-hub-copy-chat"
            onClick={() =>
              void copyTextWithToast(formatActionHubChatSummary(scopeTitle, items, language))
            }
            className="flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
            <Icon name="message-square" size={14} style={{ color: 'var(--text-secondary)' }} />
            <span>{t('studio.tasks.copyFollowUpChat')}</span>
          </button>

          <button
            type="button"
            data-testid="action-hub-copy-email"
            onClick={() =>
              void copyTextWithToast(formatActionHubFollowUpEmail(scopeTitle, items, language))
            }
            className="flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
            <Icon name="mail" size={14} style={{ color: 'var(--text-secondary)' }} />
            <span>{t('studio.tasks.copyFollowUpEmail')}</span>
          </button>

          <button
            type="button"
            data-testid="action-hub-export-csv"
            onClick={handleExportCsv}
            className="flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
            <Icon name="file-spreadsheet" size={14} style={{ color: 'var(--text-secondary)' }} />
            <span>{t('studio.tasks.exportCsv')}</span>
          </button>

          {canAddToNotes && onAddOpenTasksToNotes ? (
            <>
              <div className="my-1 h-px" style={{ backgroundColor: 'var(--border-subtle)' }} />
              <button
                type="button"
                data-testid="action-hub-add-to-notes"
                onClick={() => void handleAddToNotesClick()}
                className="flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-[8px] border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--accent-text)' }}
              >
                <Icon name="plus" size={14} />
                <span>{t('studio.tasks.addToNotes')}</span>
              </button>
            </>
          ) : null}
        </div>
      </Popover>
    </div>
  );
}
