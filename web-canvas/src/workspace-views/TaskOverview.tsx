import type { NoteBlock } from '../bridge-client/types';
import { useState } from 'react';
import { CustomButton } from '../ui-primitives';

type Task = { block: NoteBlock; line: string; done: boolean };
function collectTasks(blocks: readonly NoteBlock[]): Task[] {
  return blocks.flatMap((block) => block.contentMd.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    return match ? [{ block, line, done: match[1]!.toLowerCase() === 'x' }] : [];
  }));
}

export function TaskOverview({ blocks, onToggle }: { blocks: readonly NoteBlock[]; onToggle: (block: NoteBlock, line: string) => void }) {
  const [showCompleted, setShowCompleted] = useState(false);
  const tasks = collectTasks(blocks);
  if (tasks.length === 0) return null;
  const openTasks = tasks.filter((task) => !task.done);
  const visibleTasks = showCompleted ? tasks : openTasks;
  return <section aria-label="Open tasks" className="mx-auto my-3 w-full max-w-[760px] rounded-xl border p-3" style={{ borderColor: 'var(--border-hairline)', background: 'var(--bg-rail)' }}>
    <div className="mb-2 flex items-center justify-between gap-2">
      <h2 className="text-sm font-semibold">Open tasks · {openTasks.length}</h2>
      <CustomButton variant="ghost" size="sm" aria-pressed={showCompleted} onClick={() => setShowCompleted((visible) => !visible)}>
        {showCompleted ? 'Open tasks only' : 'Show completed'}
      </CustomButton>
    </div>
    <ul className="grid gap-1">
      {visibleTasks.map((task, index) => <li key={`${task.block.id}-${index}`} className="flex items-center gap-2">
        <CustomButton variant="ghost" size="sm" aria-label={task.done ? 'Mark task incomplete' : 'Complete task'} aria-pressed={task.done} onClick={() => onToggle(task.block, task.line)}>
          {task.done ? 'Done' : 'Complete'}
        </CustomButton>
        <span className={task.done ? 'line-through opacity-60' : ''}>{task.line.replace(/^\s*[-*]\s+\[[ xX]\]\s+/, '')}</span>
      </li>)}
    </ul>
  </section>;
}
