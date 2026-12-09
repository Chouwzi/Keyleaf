import type { NoteBlock, SearchHit } from '../bridge-client/types';
import { useState } from 'react';
import { CustomButton } from '../ui-primitives';

type Task = { block?: NoteBlock; hit?: SearchHit; line: string; done: boolean };
function collectTasks(blocks: readonly NoteBlock[]): Task[] {
  return blocks.flatMap((block) => block.contentMd.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    return match ? [{ block, line, done: match[1]!.toLowerCase() === 'x' }] : [];
  }));
}

function collectRemoteTasks(hits: readonly SearchHit[], activeLectureId: string | null): Task[] {
  return hits
    .filter((hit) => hit.lectureId !== activeLectureId)
    .flatMap((hit) => hit.snippet.split(/\r?\n/).flatMap((line) => {
      const match = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
      return match ? [{ hit, line, done: match[1]!.toLowerCase() === 'x' }] : [];
    }));
}

export function TaskOverview({
  blocks,
  remoteTaskHits,
  activeLectureId,
  hasOtherLectures,
  onLoadAllNotes,
  onToggle,
  onToggleRemote,
}: {
  blocks: readonly NoteBlock[];
  remoteTaskHits: readonly SearchHit[];
  activeLectureId: string | null;
  hasOtherLectures: boolean;
  onLoadAllNotes: () => void;
  onToggle: (block: NoteBlock, line: string) => void;
  onToggleRemote: (hit: SearchHit, line: string) => void;
}) {
  const [showCompleted, setShowCompleted] = useState(false);
  const [showAllNotes, setShowAllNotes] = useState(false);
  const tasks = [
    ...collectTasks(blocks),
    ...(showAllNotes ? collectRemoteTasks(remoteTaskHits, activeLectureId) : []),
  ];
  if (tasks.length === 0 && !hasOtherLectures) return null;
  const openTasks = tasks.filter((task) => !task.done);
  const visibleTasks = showCompleted ? tasks : openTasks;
  return <section aria-label="Open tasks" className="mx-auto my-3 w-full max-w-[760px] rounded-xl border p-3" style={{ borderColor: 'var(--border-hairline)', background: 'var(--bg-rail)' }}>
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-sm font-semibold">Open tasks · {openTasks.length}</h2>
      <div className="flex flex-wrap gap-1">
        {hasOtherLectures ? <CustomButton variant="ghost" size="sm" aria-pressed={showAllNotes} onClick={() => {
          setShowAllNotes((visible) => !visible);
          if (!showAllNotes) onLoadAllNotes();
        }}>
          {showAllNotes ? 'Current note only' : 'Search all notes'}
        </CustomButton> : null}
        <CustomButton variant="ghost" size="sm" aria-pressed={showCompleted} onClick={() => setShowCompleted((visible) => !visible)}>
          {showCompleted ? 'Open tasks only' : 'Show completed'}
        </CustomButton>
      </div>
    </div>
    <ul className="grid gap-1">
      {visibleTasks.map((task, index) => <li key={`${task.block?.id ?? task.hit?.blockId}-${index}`} className="flex items-center gap-2">
        <CustomButton variant="ghost" size="sm" aria-label={task.done ? 'Mark task incomplete' : 'Complete task'} aria-pressed={task.done} onClick={() => {
          if (task.block) onToggle(task.block, task.line);
          else if (task.hit) onToggleRemote(task.hit, task.line);
        }}>
          {task.done ? 'Done' : 'Complete'}
        </CustomButton>
        <span className={task.done ? 'line-through opacity-60' : ''}>
          {task.line.replace(/^\s*[-*]\s+\[[ xX]\]\s+/, '')}
          {task.hit ? <span className="ml-2 text-xs opacity-70">{task.hit.lectureTitle}</span> : null}
        </span>
      </li>)}
    </ul>
    {tasks.length === 0 ? <p className="text-sm opacity-70">No tasks found in other notes.</p> : null}
  </section>;
}
