import type { NoteBlock, SearchHit } from '../bridge-client/types';
import { useEffect, useState } from 'react';
import { CustomButton } from '../ui-primitives';
import { usePublicSearchHits } from './NotePrivacyControls';
import { collectTaskLines, type ParsedTaskLine } from '../shared/taskMarkdown';

type Task = ParsedTaskLine & { block?: NoteBlock; hit?: SearchHit };
const NO_SEARCH_HITS: readonly SearchHit[] = [];
export type AllNoteTaskSearch =
  | { status: 'idle' }
  | { status: 'loading' | 'error'; lectureId: string | null }
  | { status: 'ready'; lectureId: string | null; hits: readonly SearchHit[] };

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
  onLoadAllNotes,
  onCancelAllNotes,
  onToggle,
  onToggleRemote,
}: {
  blocks: readonly NoteBlock[];
  allNoteSearch: AllNoteTaskSearch;
  activeLectureId: string | null;
  hasOtherLectures: boolean;
  onLoadAllNotes: (lectureId: string | null) => void;
  onCancelAllNotes: () => void;
  onToggle: (block: NoteBlock, lineIndex: number) => void;
  onToggleRemote: (hit: SearchHit, lineIndex: number) => Promise<void> | void;
}) {
  const [showCompleted, setShowCompleted] = useState(false);
  const [allNotesSelected, setAllNotesSelected] = useState(false);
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
  if (tasks.length === 0 && !hasOtherLectures) return null;
  const openTasks = tasks.filter((task) => !task.done);
  const visibleTasks = showCompleted ? tasks : openTasks;
  return <section aria-label="Open tasks" className="mx-3 my-3 max-h-56 w-[calc(100%-24px)] max-w-[760px] overflow-y-auto rounded-xl border p-3 sm:mx-auto sm:w-full sm:p-4" style={{ borderColor: 'var(--border-hairline)', background: 'var(--bg-rail)' }}>
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-sm font-semibold">Open tasks · {openTasks.length}</h2>
      <div className="flex flex-wrap gap-1">
        {hasOtherLectures ? <CustomButton variant={showAllNotes ? 'primary' : 'outline'} size="sm" aria-pressed={showAllNotes} onClick={() => {
          setAllNotesSelected((visible) => !visible);
        }}>
          {showAllNotes ? 'Current note only' : 'Search all notes'}
        </CustomButton> : null}
        <CustomButton variant={showCompleted ? 'primary' : 'outline'} size="sm" aria-pressed={showCompleted} onClick={() => setShowCompleted((visible) => !visible)}>
          {showCompleted ? 'Open tasks only' : 'Show completed'}
        </CustomButton>
      </div>
    </div>
    <ul className="grid gap-1">
      {visibleTasks.map((task) => <li key={JSON.stringify([task.block?.lectureId ?? task.hit?.lectureId, task.block?.id ?? task.hit?.blockId, task.lineIndex])} className="flex items-center gap-2">
        <CustomButton variant={task.done ? 'secondary' : 'outline'} size="sm" aria-label={task.done ? 'Mark task incomplete' : 'Complete task'} aria-pressed={task.done} className="min-w-[88px] shrink-0" disabled={Boolean(task.hit && savingRemoteTask)} onClick={async () => {
          if (task.block) onToggle(task.block, task.lineIndex);
          else if (task.hit) {
            setSavingRemoteTask(true);
            try {
              await onToggleRemote(task.hit, task.lineIndex);
            } finally {
              setSavingRemoteTask(false);
            }
          }
        }}>
          {task.done ? 'Done' : 'Complete'}
        </CustomButton>
        <div className="min-w-0 break-words">
          <span className={task.done ? 'line-through opacity-60' : ''}>{task.text}</span>
          {task.hit ? <span className="ml-2 inline-block max-w-full whitespace-normal rounded-full border px-2 py-0.5 text-xs text-[var(--text-secondary)]">{task.hit.lectureTitle}</span> : null}
        </div>
      </li>)}
    </ul>
    {showAllNotes && allNotesLoading ? <p role="status" className="px-2 py-3 text-sm opacity-70">Searching other notes…</p> : null}
    {showAllNotes && !allNotesLoading && allNotesLoadFailed
      ? <p role="status" className="px-2 py-3 text-sm opacity-70">Could not load tasks from other notes. Try again.</p>
      : null}
    {!allNotesLoading && !allNotesLoadFailed && visibleTasks.length === 0 ? <p role="status" className="px-2 py-3 text-sm opacity-70">
      {tasks.length > 0
          ? 'No open tasks. Show completed tasks to review them.'
          : currentSearch?.status === 'ready'
            ? 'No tasks found in other notes.'
            : 'No tasks in this note. Search all notes to include tasks from other notes.'}
    </p> : null}
  </section>;
}
