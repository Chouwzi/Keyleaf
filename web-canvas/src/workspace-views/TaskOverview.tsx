import type { NoteBlock, SearchHit } from '../bridge-client/types';
import { useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { CustomButton, Icon } from '../ui-primitives';
import { usePublicSearchHits } from './NotePrivacyControls';
import { useDismissibleDisclosure } from './useDismissibleDisclosure';
import { collectTaskLines, type ParsedTaskLine } from '../shared/taskMarkdown';

type Task = ParsedTaskLine & { block?: NoteBlock; hit?: SearchHit };
const NO_SEARCH_HITS: readonly SearchHit[] = [];
export type AllNoteTaskSearch =
  | { status: 'idle' }
  | { status: 'loading' | 'error'; lectureId: string | null }
  | { status: 'ready'; lectureId: string | null; hits: readonly SearchHit[] };

export type TaskOverviewVariant = 'panel' | 'rail' | 'collapsible';

function collectTasks(blocks: readonly NoteBlock[]): Task[] {
  return blocks.flatMap((block) =>
    collectTaskLines(block.contentMd, block.type).map((task) => ({ ...task, block })),
  );
}

function collectRemoteTasks(hits: readonly SearchHit[], activeLectureId: string | null): Task[] {
  return hits
    .filter((hit) => hit.lectureId !== activeLectureId)
    .flatMap((hit) =>
      collectTaskLines(hit.snippet, hit.blockType).map((task) => ({ ...task, hit })),
    );
}

export function TaskOverview({
  blocks,
  allNoteSearch,
  activeLectureId,
  hasOtherLectures,
  variant = 'panel',
  onLoadAllNotes,
  onCancelAllNotes,
  onToggle,
  onToggleRemote,
  onOpenActionHub,
}: {
  blocks: readonly NoteBlock[];
  allNoteSearch: AllNoteTaskSearch;
  activeLectureId: string | null;
  hasOtherLectures: boolean;
  variant?: TaskOverviewVariant;
  onLoadAllNotes: (lectureId: string | null) => void;
  onCancelAllNotes: () => void;
  onToggle: (block: NoteBlock, lineIndex: number) => void;
  onToggleRemote: (hit: SearchHit, lineIndex: number) => Promise<void> | void;
  onOpenActionHub?: () => void;
}) {
  const { t } = useI18n();
  const [showCompleted, setShowCompleted] = useState(false);
  const [allNotesSelected, setAllNotesSelected] = useState(false);
  const containerRef = useRef<HTMLElement | null>(null);
  const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRestoreRef = useRef(false);
  const panelId = useId();
  const showAllNotes = hasOtherLectures && allNotesSelected;
  const [savingRemoteTask, setSavingRemoteTask] = useState(false);
  useEffect(() => {
    if (!hasOtherLectures) setAllNotesSelected(false);
  }, [hasOtherLectures]);
  useEffect(() => {
    if (!showAllNotes) return;
    onLoadAllNotes(activeLectureId);
    return onCancelAllNotes;
  }, [activeLectureId, onCancelAllNotes, onLoadAllNotes, showAllNotes]);
  const currentSearch = showAllNotes && allNoteSearch.status !== 'idle' &&
    allNoteSearch.lectureId === activeLectureId ? allNoteSearch : null;
  const allNotesLoading = showAllNotes && (!currentSearch || currentSearch.status === 'loading');
  const allNotesLoadFailed = currentSearch?.status === 'error';
  const { publicHits, activePrivateIds } = usePublicSearchHits(
    currentSearch?.status === 'ready' ? currentSearch.hits : NO_SEARCH_HITS,
    blocks,
  );
  const tasks = [
    ...collectTasks(blocks.filter((block) =>
      block.status !== 'retracted' && !activePrivateIds.has(block.id),
    )),
    ...collectRemoteTasks(publicHits, activeLectureId),
  ];
  const isHidden = variant !== 'rail' && tasks.length === 0 && !hasOtherLectures;
  const openTasks = tasks.filter((task) => !task.done);
  const visibleTasks = showCompleted ? tasks : openTasks;
  const { expanded, setExpanded } = useDismissibleDisclosure({
    containerRef,
    toggleBtnRef,
    enabled: variant === 'collapsible' && !isHidden,
    resetKey: `${variant}:${activeLectureId ?? ''}`,
  });
  useEffect(() => {
    if (!pendingFocusRestoreRef.current || savingRemoteTask) return;
    pendingFocusRestoreRef.current = false;
    if (variant !== 'collapsible' || !expanded || isHidden) return;
    const active = document.activeElement;
    if (active && active !== document.body && containerRef.current?.contains(active)) {
      return;
    }
    const fallback =
      panelRef.current?.querySelector<HTMLElement>(
        'ul button:not([disabled]), button:not([disabled])',
      ) ?? toggleBtnRef.current;
    fallback?.focus();
  }, [expanded, isHidden, savingRemoteTask, variant, visibleTasks.length]);
  if (isHidden) return null;

  const taskControls = (
    <div className="flex flex-wrap gap-1.5">
      {hasOtherLectures ? (
        <CustomButton
          variant={showAllNotes ? 'primary' : 'outline'}
          size="sm"
          aria-pressed={showAllNotes}
          onClick={() => {
            setAllNotesSelected((visible) => !visible);
          }}
        >
          {t('taskOverview.allNotes')}
        </CustomButton>
      ) : null}
      <CustomButton
        variant={showCompleted ? 'primary' : 'outline'}
        size="sm"
        aria-pressed={showCompleted}
        onClick={() => setShowCompleted((visible) => !visible)}
      >
        {t('taskOverview.showCompleted')}
      </CustomButton>
    </div>
  );

  const taskBody = (
    <>
      <ul className="m-0 grid list-none gap-1.5 p-0">
        {visibleTasks.map((task) => (
          <li
            key={JSON.stringify([
              task.block?.lectureId ?? task.hit?.lectureId,
              task.block?.id ?? task.hit?.blockId,
              task.lineIndex,
            ])}
            className="flex items-start gap-2"
          >
            <CustomButton
              variant={task.done ? 'secondary' : 'outline'}
              size="sm"
              aria-label={task.done ? t('taskOverview.markIncomplete') : t('taskOverview.completeTask')}
              aria-pressed={task.done}
              className="min-w-[88px] shrink-0"
              disabled={Boolean(task.hit && savingRemoteTask)}
              onClick={async () => {
                const mayUnmountButton = variant === 'collapsible' && !task.done && !showCompleted;
                if (task.block) {
                  if (mayUnmountButton) pendingFocusRestoreRef.current = true;
                  onToggle(task.block, task.lineIndex);
                } else if (task.hit) {
                  setSavingRemoteTask(true);
                  try {
                    await onToggleRemote(task.hit, task.lineIndex);
                    if (mayUnmountButton) pendingFocusRestoreRef.current = true;
                  } finally {
                    setSavingRemoteTask(false);
                  }
                }
              }}
            >
              {task.done ? t('taskOverview.done') : t('taskOverview.complete')}
            </CustomButton>
            <div className="min-w-0 flex-1 break-words pt-2 text-[13.5px] leading-[1.45]">
              <span className={task.done ? 'line-through opacity-60' : ''}>{task.text}</span>
              {task.hit ? (
                <span className="ml-2 inline-block max-w-full whitespace-normal rounded-full border border-[var(--border-hairline)] px-2 py-0.5 text-xs text-[var(--text-secondary)]">
                  {task.hit.lectureTitle}
                </span>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {showAllNotes && allNotesLoading ? (
        <p role="status" className="m-0 px-1 py-3 text-sm text-[var(--text-secondary)]">
          {t('taskOverview.searchingOther')}
        </p>
      ) : null}
      {showAllNotes && !allNotesLoading && allNotesLoadFailed ? (
        <p role="status" className="m-0 px-1 py-3 text-sm text-[var(--text-secondary)]">
          {t('taskOverview.loadError')}
        </p>
      ) : null}
      {!allNotesLoading && !allNotesLoadFailed && visibleTasks.length === 0 ? (
        <p role="status" className="m-0 px-1 py-3 text-[13px] leading-[1.5] text-[var(--text-secondary)]">
          {tasks.length > 0
            ? t('taskOverview.noneOpen')
            : currentSearch?.status === 'ready'
              ? t('taskOverview.noneOther')
              : hasOtherLectures
                ? t('taskOverview.noneHereWithOthers')
                : t('taskOverview.noneYet')}
        </p>
      ) : null}
    </>
  );

  if (variant === 'rail') {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('taskOverview.openTasksCount', { count: openTasks.length })}
          </span>
          {taskControls}
        </div>
        <div className="kl-scroll-subtle flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain">
          {taskBody}
        </div>
        {onOpenActionHub ? (
          <div
            className="shrink-0 border-t pt-2"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <button
              type="button"
              data-testid="rail-open-action-hub"
              onClick={onOpenActionHub}
              className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[10px] border-0 bg-transparent px-2 text-left text-[12.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--accent-text)' }}
            >
              <span>{t('studio.openActionHub')}</span>
              <Icon name="arrow-right" size={14} className="shrink-0" />
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  if (variant === 'collapsible') {
    return (
      <section ref={containerRef} aria-label={t('desktopStudioRail.openTasks')} className="relative w-full shrink-0">
        <div className="w-full overflow-hidden pt-2 pb-1.5 [scrollbar-gutter:stable_both-edges]">
          <div className="mx-auto w-full max-w-[72ch] px-5 min-[960px]:max-w-[760px] min-[960px]:px-10">
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
              <button
                ref={toggleBtnRef}
                type="button"
                aria-expanded={expanded}
                aria-controls={expanded ? panelId : undefined}
                onClick={() => setExpanded((open) => !open)}
                className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 text-sm font-medium"
              >
                <span>{t('taskOverview.openTasksCount', { count: openTasks.length })}</span>
                <Icon
                  name="chevron-down"
                  aria-hidden="true"
                  size={16}
                  className={`shrink-0 text-[var(--text-secondary)] motion-safe:transition-transform motion-safe:duration-150${expanded ? ' rotate-180' : ''}`}
                />
              </button>
            </div>
          </div>
        </div>
        {expanded ? (
          <div className="pointer-events-none absolute left-0 right-0 top-full z-[var(--z-popover)] overflow-hidden pt-1 pb-4 [scrollbar-gutter:stable_both-edges]">
            <div className="mx-auto w-full max-w-[72ch] px-5 min-[960px]:max-w-[760px] min-[960px]:px-10">
              <div
                ref={panelRef}
                id={panelId}
                data-placement="bottom"
                className="kl-popover-enter kl-scroll-subtle pointer-events-auto flex max-h-[min(45dvh,280px)] flex-col gap-2.5 overflow-y-auto overscroll-contain rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-3 shadow-[var(--shadow-float)]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {taskControls}
                </div>
                {taskBody}
              </div>
            </div>
          </div>
        ) : null}
      </section>
    );
  }

  return (
    <section
      aria-label={t('desktopStudioRail.openTasks')}
      className="kl-scroll-subtle mx-auto my-3 max-h-56 w-[calc(100%-24px)] max-w-[760px] overflow-y-auto overscroll-contain rounded-xl border p-3 sm:p-4"
      style={{ borderColor: 'var(--border-hairline)', background: 'var(--bg-rail)' }}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold">{t('taskOverview.openTasksCount', { count: openTasks.length })}</span>
        {taskControls}
      </div>
      {taskBody}
    </section>
  );
}
