import { useEffect, useId, useRef, useState } from 'react';
import { useI18n, type Language } from '../i18n';
import { CustomButton, Icon } from '../ui-primitives';

export type AuthLanguageMenuProps = Readonly<{
  compact?: boolean;
}>;

const LANGUAGE_OPTIONS: ReadonlyArray<Readonly<{ value: Language; labelKey: 'settings.languageVi' | 'settings.languageEn'; shortLabel: string }>> = [
  { value: 'vi', labelKey: 'settings.languageVi', shortLabel: 'VI' },
  { value: 'en', labelKey: 'settings.languageEn', shortLabel: 'EN' },
];

export function AuthLanguageMenu({ compact = false }: AuthLanguageMenuProps) {
  const { language, setLanguage, t } = useI18n();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();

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

  const currentShort = language === 'vi' ? 'VI' : 'EN';
  const currentLabel = language === 'vi' ? t('settings.languageVi') : t('settings.languageEn');

  const handleSelect = (next: Language) => {
    setLanguage(next);
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <div ref={containerRef} className="relative inline-flex" data-testid="auth-language-menu">
      <CustomButton
        ref={triggerRef}
        variant="secondary"
        visualSize={compact ? 'sm' : 'sm'}
        aria-label={`${t('auth.languageLabel')} (${currentLabel})`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid="auth-language-trigger"
        onClick={() => setOpen((prev) => !prev)}
        pillClassName={compact ? 'rounded-full px-2.5' : undefined}
        style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
      >
        <Icon name="globe" size={14} />
        <span className="font-medium">{currentShort}</span>
        {!compact ? <Icon name="chevron-down" size={13} /> : null}
      </CustomButton>

      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label={t('auth.languageLabel')}
          data-testid="auth-language-popover"
          className="absolute right-0 top-[calc(100%+6px)] min-w-[164px] rounded-[11px] p-1"
          style={{
            zIndex: 'var(--z-popover)',
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-hairline)',
            boxShadow: 'var(--shadow-popover)',
          }}
        >
          {LANGUAGE_OPTIONS.map((option) => {
            const active = option.value === language;
            return (
              <button
                key={option.value}
                type="button"
                role="menuitemradio"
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
