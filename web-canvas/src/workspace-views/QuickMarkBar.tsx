import { useRef, useState } from 'react';
import { CustomButton, Icon, Popover } from '../ui-primitives';

export type QuickMarkKind = 'key-point' | 'need-review' | 'exam-hint' | 'follow-up';
const MARKS: ReadonlyArray<{ kind: QuickMarkKind; label: string; shortcut: number; icon: 'sparkles' | 'search' | 'bookmark' | 'check' }> = [
  { kind: 'key-point', label: 'Key Point', shortcut: 1, icon: 'sparkles' },
  { kind: 'need-review', label: 'Need Review', shortcut: 2, icon: 'search' },
  { kind: 'exam-hint', label: 'Exam Hint', shortcut: 3, icon: 'bookmark' },
  { kind: 'follow-up', label: 'Follow-Up', shortcut: 4, icon: 'check' },
];

export function quickMarkForShortcut(event: KeyboardEvent): QuickMarkKind | null {
  const target = event.target;
  const isTextEntryTarget =
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ['INPUT', 'TEXTAREA'].includes(target.tagName) ||
      Boolean(target.closest('[contenteditable="true"]')));
  if (
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    isTextEntryTarget ||
    !event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  ) {
    return null;
  }
  const mark = MARKS.find((item) => event.code === `Digit${item.shortcut}` || item.shortcut === Number(event.key));
  return mark?.kind ?? null;
}

export function QuickMarkBar({ onMark, compact = false }: {
  onMark: (kind: QuickMarkKind) => void;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  if (compact) {
    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          aria-label="Add quick mark"
          aria-expanded={open}
          onClick={() => setOpen((wasOpen) => !wasOpen)}
          className="inline-flex size-11 min-h-[44px] min-w-[44px] items-center justify-center rounded-full border bg-[var(--bg-dock)] backdrop-blur-lg transition-colors hover:bg-[var(--bg-hover)] active:scale-[0.97]"
          style={{
            borderColor: 'var(--border-hairline)',
            boxShadow: 'var(--shadow-float)',
            color: 'var(--text-secondary)',
          }}
        >
          <Icon name="bookmark" size={17} />
        </button>
        <Popover open={open} onClose={() => setOpen(false)} anchorRef={triggerRef} ariaLabel="Quick marks" placement="top" align="center" focusFirst className="w-[220px]">
          <div className="flex flex-col gap-1">
            {MARKS.map((mark) => (
              <CustomButton key={mark.kind} variant="ghost" className="w-full justify-start" onClick={() => { setOpen(false); onMark(mark.kind); }}>
                <Icon name={mark.icon} size={15} />
                <span>{mark.label}</span>
              </CustomButton>
            ))}
          </div>
        </Popover>
      </>
    );
  }

  return (
    <div role="group" aria-label="Quick marks" className="flex flex-wrap gap-1">
      {MARKS.map((mark) => (
        <button
          key={mark.kind}
          type="button"
          aria-keyshortcuts={`Alt+${mark.shortcut}`}
          onClick={() => onMark(mark.kind)}
          className="inline-flex min-h-[44px] items-center gap-1 rounded-lg border px-2 text-xs transition-colors hover:bg-[var(--bg-hover)] active:scale-[0.98]"
          style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-secondary)' }}
        >
          <Icon name={mark.icon} size={14} />
          <span>{mark.label}</span>
          <kbd className="kl-kbd">Alt+{mark.shortcut}</kbd>
        </button>
      ))}
    </div>
  );
}
