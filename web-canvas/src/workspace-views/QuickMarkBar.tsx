import { useEffect } from 'react';
import { Icon } from '../ui-primitives';

export type QuickMarkKind = 'key-point' | 'need-review' | 'exam-hint' | 'follow-up';
const MARKS: ReadonlyArray<{ kind: QuickMarkKind; label: string; shortcut: number; icon: 'sparkles' | 'search' | 'bookmark' | 'check' }> = [
  { kind: 'key-point', label: 'Key Point', shortcut: 1, icon: 'sparkles' },
  { kind: 'need-review', label: 'Need Review', shortcut: 2, icon: 'search' },
  { kind: 'exam-hint', label: 'Exam Hint', shortcut: 3, icon: 'bookmark' },
  { kind: 'follow-up', label: 'Follow-Up', shortcut: 4, icon: 'check' },
];

export function QuickMarkBar({ onMark }: { onMark: (kind: QuickMarkKind) => void }) {
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const mark = MARKS.find((item) => item.shortcut === Number(event.key));
      if (!mark) return;
      event.preventDefault();
      onMark(mark.kind);
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onMark]);

  return <div role="group" aria-label="Quick marks" className="flex flex-wrap gap-1">
    {MARKS.map((mark) => <button key={mark.kind} type="button" onClick={() => onMark(mark.kind)}
      className="inline-flex min-h-[40px] items-center gap-1 rounded-lg border px-2 text-xs"
      style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}>
      <Icon name={mark.icon} size={14} /><span>{mark.label}</span><kbd>Alt+{mark.shortcut}</kbd>
    </button>)}
  </div>;
}
