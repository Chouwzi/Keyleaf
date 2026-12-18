import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { cn } from './cn';
import { Icon } from './Icon';

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
}

export interface CustomSelectProps {
  id: string;
  label?: string;
  helperText?: string;
  ariaLabel?: string;
  value: string;
  options: ReadonlyArray<SelectOption>;
  onChange: (value: string) => void;
  placeholder?: string;
  variant?: 'default' | 'ghost';
  disabled?: boolean;
  className?: string;
}

export function CustomSelect({
  id,
  label,
  helperText,
  ariaLabel,
  value,
  options,
  onChange,
  placeholder = 'Select',
  variant = 'default',
  disabled = false,
  className,
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number>(() =>
    Math.max(0, options.findIndex((o) => o.value === value)),
  );
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    width: number;
    inDialog: boolean;
  }>({
    top: 0,
    left: 0,
    width: 160,
    inDialog: false,
  });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listboxRef = useRef<HTMLDivElement | null>(null);
  const listboxId = `${id}-listbox`;
  const labelId = label ? `${id}-label` : undefined;
  const helperId = helperText ? `${id}-helper` : undefined;

  const selectedOption = options.find((o) => o.value === value);

  const openMenu = (startIndex?: number) => {
    if (disabled || options.length === 0) return;
    const currentIdx = options.findIndex((o) => o.value === value);
    setActiveIndex(startIndex ?? (currentIdx >= 0 ? currentIdx : 0));
    setOpen(true);
  };

  const closeMenu = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  };

  const commitIndex = (idx: number) => {
    const opt = options[idx];
    if (opt) {
      onChange(opt.value);
    }
    closeMenu(true);
  };

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const minWidth = Math.max(rect.width, 136);
    const maxHeight = 304;
    const margin = 8;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;

    let top = rect.bottom + 4;
    if (top + maxHeight > vh - margin && rect.top - 4 - maxHeight > margin) {
      top = Math.max(margin, rect.top - 4 - Math.min(maxHeight, options.length * 44 + 8));
    }
    const left = Math.min(Math.max(margin, rect.left), Math.max(margin, vw - minWidth - margin));
    const inDialog = Boolean(triggerRef.current.closest('[role="dialog"], [role="alertdialog"]'));
    setPosition({ top, left, width: minWidth, inDialog });
  }, [open, options.length]);

  useEffect(() => {
    if (!open) return;
    listboxRef.current?.focus();

    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeMenu(true);
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        !triggerRef.current?.contains(target) &&
        !listboxRef.current?.contains(target)
      ) {
        closeMenu(false);
      }
    };
    window.addEventListener('keydown', handleWindowKeyDown, true);
    window.addEventListener('pointerdown', handlePointerDown);
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown, true);
      window.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !listboxRef.current) return;
    const activeOption = document.getElementById(`${id}-opt-${activeIndex}`);
    if (activeOption && listboxRef.current.contains(activeOption)) {
      activeOption.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, id, open]);

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openMenu();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      openMenu(Math.max(0, options.length - 1));
    }
  };

  const handleListboxKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        setActiveIndex((prev) => (prev + 1) % options.length);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        setActiveIndex((prev) => (prev - 1 + options.length) % options.length);
        break;
      }
      case 'Home': {
        event.preventDefault();
        setActiveIndex(0);
        break;
      }
      case 'End': {
        event.preventDefault();
        setActiveIndex(Math.max(0, options.length - 1));
        break;
      }
      case 'Enter':
      case ' ': {
        event.preventDefault();
        commitIndex(activeIndex);
        break;
      }
      case 'Escape': {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        break;
      }
      case 'Tab': {
        closeMenu(false);
        break;
      }
    }
  };

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      {label ? (
        <span
          id={labelId}
          className="text-[14px] font-medium leading-[1.4]"
          style={{ color: 'var(--text-primary)' }}
        >
          {label}
        </span>
      ) : null}
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-labelledby={labelId}
        aria-describedby={helperId}
        aria-label={label ? undefined : ariaLabel}
        onClick={() => (open ? closeMenu(true) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
        className={cn(
          variant === 'ghost'
            ? 'group -my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-between gap-1.5 border-0 bg-transparent px-1 text-[12.5px] font-medium transition-colors duration-150 disabled:opacity-45 disabled:cursor-not-allowed'
            : 'inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-between gap-2 rounded-[8px] px-3 text-[13.5px] font-medium transition-colors duration-150 disabled:opacity-45 disabled:cursor-not-allowed',
        )}
        style={
          variant === 'ghost'
            ? {
                color: selectedOption ? 'var(--text-secondary)' : 'var(--text-muted)',
              }
            : {
                backgroundColor: 'var(--bg-canvas)',
                color: selectedOption ? 'var(--text-primary)' : 'var(--text-muted)',
                border: '1px solid var(--border-control)',
              }
        }
      >
        <span className="truncate">{selectedOption ? selectedOption.label : placeholder}</span>
        <span
          className="inline-flex shrink-0 transition-transform duration-150 ease-out"
          style={{
            color: 'var(--text-secondary)',
            transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
          }}
        >
          <Icon name="chevron-down" size={variant === 'ghost' ? 14 : 16} />
        </span>
      </button>

      {open && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={listboxRef}
              id={listboxId}
              role="listbox"
              data-vn-floating="true"
              tabIndex={-1}
              aria-labelledby={labelId}
              aria-label={label ? undefined : ariaLabel}
              aria-activedescendant={`${id}-opt-${activeIndex}`}
              onKeyDown={handleListboxKeyDown}
              className="kl-scroll-subtle fixed max-h-[304px] overflow-y-auto overscroll-contain rounded-lg p-1 outline-none"
              style={{
                top: `${position.top}px`,
                left: `${position.left}px`,
                minWidth: `${position.width}px`,
                zIndex: position.inDialog ? 'calc(var(--z-modal) + 1)' : 'var(--z-popover)',
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-control)',
                boxShadow: 'var(--shadow-popover)',
              }}
            >
              {options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isActive = idx === activeIndex;
                return (
                  <button
                    key={opt.value}
                    id={`${id}-opt-${idx}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={isSelected}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => commitIndex(idx)}
                    className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-md px-3 py-1.5 text-left"
                    style={{
                      backgroundColor: isActive ? 'var(--bg-subtle)' : 'transparent',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-[13.5px] font-medium leading-[1.35]">
                        {opt.label}
                      </span>
                      {opt.description ? (
                        <span
                          className="truncate text-[11.5px] font-normal leading-[1.35]"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {opt.description}
                        </span>
                      ) : null}
                    </span>
                    {isSelected ? (
                      <span className="shrink-0" style={{ color: 'var(--accent-text)' }}>
                        <Icon name="check" size={16} />
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>,
            document.body,
          )
        : null}
      {helperText ? (
        <span
          id={helperId}
          className="text-[12px] leading-[1.4]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {helperText}
        </span>
      ) : null}
    </div>
  );
}
