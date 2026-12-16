import { useId, useRef, useState } from 'react';
import { CustomButton, Icon, Popover, Tooltip } from '../ui-primitives';

export type QuickMarkKind = 'key-point' | 'need-review' | 'exam-hint' | 'follow-up';
const MARKS: ReadonlyArray<{ kind: QuickMarkKind; label: string; shortcut: number; icon: 'sparkles' | 'search' | 'bookmark' | 'check' }> = [
  { kind: 'key-point', label: 'Key Point', shortcut: 1, icon: 'sparkles' },
  { kind: 'need-review', label: 'Need Review', shortcut: 2, icon: 'search' },
  { kind: 'exam-hint', label: 'Exam Hint', shortcut: 3, icon: 'bookmark' },
  { kind: 'follow-up', label: 'Follow-Up', shortcut: 4, icon: 'check' },
];

export function isAltOnlyGlobalShortcut(event: KeyboardEvent): boolean {
  const target = event.target;
  const isTextEntryTarget =
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      ['INPUT', 'TEXTAREA'].includes(target.tagName) ||
      Boolean(target.closest('[contenteditable="true"]')));
  return !(
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    isTextEntryTarget ||
    !event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  );
}

export function quickMarkForShortcut(event: KeyboardEvent): QuickMarkKind | null {
  if (!isAltOnlyGlobalShortcut(event)) {
    return null;
  }
  const mark = MARKS.find((item) => event.code === `Digit${item.shortcut}` || item.shortcut === Number(event.key));
  return mark?.kind ?? null;
}

export function QuickMarkBar({
  onMark,
  placement = 'top',
  align = 'center',
  floating = true,
}: {
  onMark: (kind: QuickMarkKind) => void;
  placement?: 'bottom' | 'top';
  align?: 'start' | 'center' | 'end';
  floating?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();

  return (
    <>
      <Tooltip
        content="Add quick mark (Alt+1..4)"
        placement={placement === 'top' ? 'top' : 'bottom'}
        disabled={open}
      >
        <button
          ref={triggerRef}
          type="button"
          aria-label="Add quick mark"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          onClick={() => setOpen((wasOpen) => !wasOpen)}
          className={`inline-flex size-11 min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-full border transition-colors hover:bg-[var(--bg-hover)] active:scale-[0.97] ${floating ? 'bg-[var(--bg-dock)] backdrop-blur-lg' : 'bg-transparent'}`}
          style={{
            borderColor: 'var(--border-hairline)',
            boxShadow: floating ? 'var(--shadow-float)' : undefined,
            color: 'var(--text-secondary)',
          }}
        >
          <Icon name="bookmark" size={16} />
        </button>
      </Tooltip>
      <Popover
        id={popoverId}
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        ariaLabel="Quick marks"
        placement={placement}
        align={align}
        focusFirst
        className="w-[220px]"
      >
        <div className="flex flex-col gap-1">
          {MARKS.map((mark) => (
            <CustomButton
              key={mark.kind}
              variant="ghost"
              aria-keyshortcuts={`Alt+${mark.shortcut}`}
              className="w-full justify-between"
              style={{ justifyContent: 'space-between' }}
              onClick={() => {
                setOpen(false);
                onMark(mark.kind);
                triggerRef.current?.focus();
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Icon name={mark.icon} size={15} />
                <span>{mark.label}</span>
              </span>
              <kbd className="kl-kbd">Alt+{mark.shortcut}</kbd>
            </CustomButton>
          ))}
        </div>
      </Popover>
    </>
  );
}
