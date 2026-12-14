import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';
import { Icon } from './Icon';
import {
  computeFloatingCoordinates,
  resolveArrowOptionIndex,
  useFloatingDismiss,
  type FloatingCoordinates,
} from './optionNav';

export interface SelectOption {
  value: string;
  label: string;
}

export interface CustomSelectProps {
  id: string;
  label?: string;
  ariaLabel?: string;
  value: string;
  options: ReadonlyArray<SelectOption>;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

const INITIAL_COORDS: FloatingCoordinates = { top: 0, left: 0, width: 160, inDialog: false };

export function CustomSelect({
  id,
  label,
  ariaLabel,
  value,
  options,
  onChange,
  placeholder = 'Select',
  disabled = false,
  className,
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(() => Math.max(0, options.findIndex((o) => o.value === value)));
  const [coords, setCoords] = useState<FloatingCoordinates>(INITIAL_COORDS);

  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const listId = `${id}-listbox`;
  const headingId = label ? `${id}-label` : undefined;
  const current = options.find((o) => o.value === value);

  const dismiss = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) buttonRef.current?.focus();
  }, []);

  const expand = (initialIdx?: number) => {
    if (disabled || options.length === 0) return;
    const matched = options.findIndex((o) => o.value === value);
    setCursor(initialIdx ?? Math.max(0, matched));
    setOpen(true);
  };

  const selectAt = (index: number) => {
    const picked = options[index];
    if (picked) onChange(picked.value);
    dismiss(true);
  };

  useLayoutEffect(() => {
    if (open && buttonRef.current) {
      setCoords(computeFloatingCoordinates(buttonRef.current, options.length));
    }
  }, [open, options.length]);

  useFloatingDismiss(open, buttonRef, listRef, dismiss);

  const onButtonKey = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      expand(Math.max(0, options.length - 1));
    } else if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      expand();
    }
  };

  const onMenuKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const moved = resolveArrowOptionIndex(event.key, cursor, options.length);
    if (moved !== null) {
      event.preventDefault();
      setCursor(moved);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectAt(cursor);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      dismiss(true);
    } else if (event.key === 'Tab') {
      dismiss(false);
    }
  };

  const floatingMenu =
    open && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={listRef}
            id={listId}
            role="listbox"
            data-kl-floating="true"
            tabIndex={-1}
            aria-labelledby={headingId}
            aria-label={label ? undefined : ariaLabel}
            aria-activedescendant={`${id}-opt-${cursor}`}
            onKeyDown={onMenuKey}
            className="kl-scroll-subtle fixed max-h-[264px] overflow-y-auto rounded-[10px] p-1 outline-none"
            style={{
              top: `${coords.top}px`,
              left: `${coords.left}px`,
              minWidth: `${coords.width}px`,
              zIndex: coords.inDialog ? 'calc(var(--z-modal) + 1)' : 'var(--z-popover)',
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border-hairline)',
              boxShadow: 'var(--shadow-popover)',
            }}
          >
            {options.map((entry, idx) => {
              const chosen = entry.value === value;
              return (
                <button
                  key={entry.value}
                  id={`${id}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={chosen}
                  onMouseEnter={() => setCursor(idx)}
                  onClick={() => selectAt(idx)}
                  className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-3 rounded-[7px] border-0 px-3 text-left text-[13.5px] font-medium"
                  style={{
                    backgroundColor: idx === cursor ? 'var(--bg-subtle)' : 'transparent',
                    color: 'var(--text-primary)',
                  }}
                >
                  <span className="truncate">{entry.label}</span>
                  {chosen ? (
                    <span style={{ color: 'var(--accent-text)' }}>
                      <Icon name="check" size={15} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>,
          document.body,
        )
      : null;

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      {label ? (
        <span id={headingId} className="text-[13px] font-medium leading-[1.35]" style={{ color: 'var(--text-primary)' }}>
          {label}
        </span>
      ) : null}
      <button
        ref={buttonRef}
        id={id}
        type="button"
        role="combobox"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-labelledby={headingId}
        aria-label={label ? undefined : ariaLabel}
        onClick={() => (open ? dismiss(true) : expand())}
        onKeyDown={onButtonKey}
        className="inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-between gap-2 rounded-[8px] px-3 text-[13px] font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          color: current ? 'var(--text-primary)' : 'var(--text-muted)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <span className="truncate">{current ? current.label : placeholder}</span>
        <span
          className="inline-flex shrink-0 transition-transform duration-150 ease-out"
          style={{
            color: 'var(--text-secondary)',
            transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
          }}
        >
          <Icon name="chevron-down" size={15} />
        </span>
      </button>
      {floatingMenu}
    </div>
  );
}
