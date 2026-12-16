import type { NoteBlock, SearchHit } from '../bridge-client/types';
import { useEffect, useId, useRef, useState } from 'react';
import { CustomButton, Icon } from '../ui-primitives';
import { usePublicSearchHits } from './NotePrivacyControls';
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
}) {
  const [showCompleted, setShowCompleted] = useState(false);
  const [allNotesSelected, setAllNotesSelected] = useState(false);
  const [expanded, setExpanded] = useState(false);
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
    setExpanded(false);
  }, [activeLectureId, variant]);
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
  useEffect(() => {
    if (isHidden) {
      setExpanded(false);
    }
  }, [isHidden]);
  useEffect(() => {
    if (variant !== 'collapsible' || !expanded || isHidden) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && !containerRef.current?.contains(target)) {
        setExpanded(false);
      }
    };
    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (target && !containerRef.current?.contains(target)) {
        setExpanded(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-vn-floating="true"]')) {
        return;
      }
      const focusInside = Boolean(
        document.activeElement && containerRef.current?.contains(document.activeElement),
      );
      event.preventDefault();
      setExpanded(false);
      if (focusInside) {
        toggleBtnRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('focusin', handleFocusIn);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('focusin', handleFocusIn);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [expanded, isHidden, variant]);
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
          All notes
        </CustomButton>
      ) : null}
      <CustomButton
        variant={showCompleted ? 'primary' : 'outline'}
        size="sm"
        aria-pressed={showCompleted}
        onClick={() => setShowCompleted((visible) => !visible)}
      >
        Show completed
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
              aria-label={task.done ? 'Mark task incomplete' : 'Complete task'}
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
              {task.done ? 'Done' : 'Complete'}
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
          Searching other notes…
        </p>
      ) : null}
      {showAllNotes && !allNotesLoading && allNotesLoadFailed ? (
        <p role="status" className="m-0 px-1 py-3 text-sm text-[var(--text-secondary)]">
          Could not load tasks from other notes. Try again.
        </p>
      ) : null}
      {!allNotesLoading && !allNotesLoadFailed && visibleTasks.length === 0 ? (
        <p role="status" className="m-0 px-1 py-3 text-[13px] leading-[1.5] text-[var(--text-secondary)]">
          {tasks.length > 0
            ? 'No open tasks. Show completed tasks to review them.'
            : currentSearch?.status === 'ready'
              ? 'No tasks found in other notes.'
              : hasOtherLectures
                ? 'No tasks in this note. Turn on All notes to include tasks from other notes.'
                : 'No tasks in this note yet.'}
        </p>
      ) : null}
    </>
  );

  if (variant === 'rail') {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            Open tasks · {openTasks.length}
          </span>
          {taskControls}
        </div>
        <div className="kl-scroll-subtle flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain">
          {taskBody}
        </div>
      </div>
    );
  }

  if (variant === 'collapsible') {
    return (
      <section ref={containerRef} aria-label="Open tasks" className="relative w-full shrink-0">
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
                <span>Open tasks · {openTasks.length}</span>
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
      aria-label="Open tasks"
      className="kl-scroll-subtle mx-auto my-3 max-h-56 w-[calc(100%-24px)] max-w-[760px] overflow-y-auto overscroll-contain rounded-xl border p-3 sm:p-4"
      style={{ borderColor: 'var(--border-hairline)', background: 'var(--bg-rail)' }}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold">Open tasks · {openTasks.length}</span>
        {taskControls}
      </div>
      {taskBody}
    </section>
  );
}
