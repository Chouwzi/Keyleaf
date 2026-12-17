import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useI18n, type Language } from '../i18n';
import { CustomButton, Icon } from '../ui-primitives';

export type AuthLanguageMenuProps = Readonly<{
  compact?: boolean;
}>;

const LANGUAGE_OPTIONS: ReadonlyArray<
  Readonly<{
    value: Language;
    labelKey: 'settings.languageVi' | 'settings.languageEn';
    shortLabel: string;
  }>
> = [
  { value: 'vi', labelKey: 'settings.languageVi', shortLabel: 'VI' },
  { value: 'en', labelKey: 'settings.languageEn', shortLabel: 'EN' },
];

export function AuthLanguageMenu({ compact = false }: AuthLanguageMenuProps) {
  const { language, setLanguage, t } = useI18n();
  const [open, setOpen] = useState(false);
  const pendingFocusIndexRef = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const menuId = useId();
  const activeIndex = Math.max(0, LANGUAGE_OPTIONS.findIndex((opt) => opt.value === language));

  useEffect(() => {
    if (!open) return;

    const targetIndex = pendingFocusIndexRef.current ?? activeIndex;
    pendingFocusIndexRef.current = null;
    optionRefs.current[targetIndex]?.focus();
  }, [activeIndex, open]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && containerRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const activeOption = LANGUAGE_OPTIONS[activeIndex]!;
  const currentLabel = t(activeOption.labelKey);

  const openMenuAt = (index?: number) => {
    pendingFocusIndexRef.current = index ?? null;
    setOpen(true);
  };

  const handleSelect = (next: Language) => {
    setLanguage(next);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      openMenuAt(activeIndex);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      openMenuAt(LANGUAGE_OPTIONS.length - 1);
    }
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const count = LANGUAGE_OPTIONS.length;
    const currentIndex = optionRefs.current.findIndex((node) => node === document.activeElement);
    const safeIndex = currentIndex >= 0 ? currentIndex : 0;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      optionRefs.current[(safeIndex + 1) % count]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      optionRefs.current[(safeIndex - 1 + count) % count]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      optionRefs.current[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      optionRefs.current[count - 1]?.focus();
    } else if (event.key === 'Tab') {
      triggerRef.current?.focus();
      setOpen(false);
    }
  };

  const handleContainerBlur = (event: FocusEvent<HTMLDivElement>) => {
    const nextFocused = event.relatedTarget;
    if (nextFocused instanceof Node && !containerRef.current?.contains(nextFocused)) {
      setOpen(false);
    }
  };

  return (
    <div
      ref={containerRef}
      onBlur={handleContainerBlur}
      className="relative inline-flex"
      data-testid="auth-language-menu"
    >
      <CustomButton
        ref={triggerRef}
        variant="secondary"
        visualSize={compact ? 'md' : 'sm'}
        aria-label={`${t('auth.languageLabel')} (${currentLabel})`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid="auth-language-trigger"
        onClick={() => (open ? setOpen(false) : openMenuAt())}
        onKeyDown={handleTriggerKeyDown}
        pillClassName={compact ? 'rounded-full px-2.5' : undefined}
        style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
      >
        <Icon name="globe" size={14} />
        <span className="font-medium">{activeOption.shortLabel}</span>
        {!compact ? <Icon name="chevron-down" size={13} /> : null}
      </CustomButton>

      {open ? (
        <div
          id={menuId}
          role="menu"
          tabIndex={-1}
          aria-label={t('auth.languageLabel')}
          data-testid="auth-language-popover"
          onKeyDown={handleMenuKeyDown}
          className="absolute right-0 top-[calc(100%+6px)] min-w-[164px] rounded-[11px] p-1"
          style={{
            zIndex: 'var(--z-popover)',
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-hairline)',
            boxShadow: 'var(--shadow-popover)',
          }}
        >
          {LANGUAGE_OPTIONS.map((option, index) => {
            const active = option.value === language;
            return (
              <button
                key={option.value}
                ref={(node) => {
                  optionRefs.current[index] = node;
                }}
                type="button"
                role="menuitemradio"
                tabIndex={-1}
                aria-checked={active}
                data-testid={`auth-language-option-${option.value}`}
                onClick={() => handleSelect(option.value)}
                className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-3 rounded-[8px] border-0 bg-transparent px-3 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{
                  color: active ? 'var(--accent-text)' : 'var(--text-primary)',
                  backgroundColor: active ? 'var(--accent-soft)' : undefined,
                }}
              >
                <span>{t(option.labelKey)}</span>
                <span className="inline-flex w-4 items-center justify-center">
                  {active ? <Icon name="check" size={14} /> : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
