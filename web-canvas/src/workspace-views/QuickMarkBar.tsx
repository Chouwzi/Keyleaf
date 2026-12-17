import { useId, useRef, useState } from 'react';
import { useI18n, type TranslationKey } from '../i18n';
import { CustomButton, Icon, Popover, Tooltip } from '../ui-primitives';

export type QuickMarkKind = 'key-point' | 'need-review' | 'exam-hint' | 'follow-up';

const MARKS: ReadonlyArray<{
  kind: QuickMarkKind;
  labelKey: TranslationKey;
  shortcut: number;
  icon: 'sparkles' | 'search' | 'bookmark' | 'check';
}> = [
  { kind: 'key-point', labelKey: 'quickMark.keyPoint', shortcut: 1, icon: 'sparkles' },
  { kind: 'need-review', labelKey: 'quickMark.needReview', shortcut: 2, icon: 'search' },
  { kind: 'exam-hint', labelKey: 'quickMark.examHint', shortcut: 3, icon: 'bookmark' },
  { kind: 'follow-up', labelKey: 'quickMark.followUp', shortcut: 4, icon: 'check' },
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
  const mark = MARKS.find(
    (item) => event.code === `Digit${item.shortcut}` || item.shortcut === Number(event.key),
  );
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
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();
  const tooltipPlacement = placement === 'top' ? 'top' : 'bottom';

  return (
    <>
      <div
        data-testid="quick-mark-bar"
        className={
          floating
            ? 'inline-flex items-center overflow-hidden rounded-full border kl-glass-surface'
            : 'inline-flex shrink-0 items-center'
        }
        style={floating ? { borderColor: 'var(--border-control)' } : undefined}
      >
        <Tooltip content={t('quickMark.markTooltip')} placement={tooltipPlacement} disabled={open}>
          <button
            type="button"
            data-testid="quick-mark-primary"
            aria-label={t('quickMark.markMoment')}
            onClick={() => {
              setOpen(false);
              onMark('key-point');
            }}
            className={
              floating
                ? 'kl-hit-target-btn kl-focus-inset inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-l-full px-3 text-[12.5px] font-medium whitespace-nowrap transition-colors hover:bg-[var(--bg-hover)] motion-safe:active:scale-[0.97]'
                : 'group kl-hit-target-btn relative inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 select-none focus-visible:z-10'
            }
            style={
              floating
                ? { color: 'var(--text-primary)', touchAction: 'manipulation' }
                : { touchAction: 'manipulation' }
            }
          >
            {floating ? (
              <>
                <Icon name="bookmark" size={15} />
                <span>{t('quickMark.markMoment')}</span>
              </>
            ) : (
              <span className="kl-hit-target-pill inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-l-[8px] bg-[var(--bg-subtle)] px-2.5 text-[12.5px] font-medium whitespace-nowrap text-[var(--text-primary)] transition-[background-color,color,transform] duration-150 ease-out group-hover:bg-[var(--border-hairline)] motion-safe:group-active:scale-[0.97]">
                <Icon name="bookmark" size={15} />
                <span>{t('quickMark.markMoment')}</span>
              </span>
            )}
          </button>
        </Tooltip>

        {floating ? (
          <span
            aria-hidden="true"
            className="h-5 w-px shrink-0"
            style={{ backgroundColor: 'var(--border-hairline)' }}
          />
        ) : null}

        <Tooltip content={t('quickMark.chooseTag')} placement={tooltipPlacement} disabled={open}>
          <button
            ref={menuTriggerRef}
            type="button"
            data-testid="quick-mark-tag-menu"
            aria-label={t('quickMark.chooseTag')}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? popoverId : undefined}
            onClick={() => setOpen((wasOpen) => !wasOpen)}
            className={
              floating
                ? 'kl-hit-target-btn kl-focus-inset inline-flex size-11 min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-r-full transition-colors hover:bg-[var(--bg-hover)] motion-safe:active:scale-[0.97]'
                : 'group kl-hit-target-btn relative inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 select-none focus-visible:z-10'
            }
            style={
              floating
                ? { color: 'var(--text-secondary)', touchAction: 'manipulation' }
                : { touchAction: 'manipulation' }
            }
          >
            {floating ? (
              <Icon name="chevron-down" size={15} />
            ) : (
              <span className="kl-hit-target-pill inline-flex h-9 w-full items-center justify-center rounded-r-[8px] border-l border-[var(--border-hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] transition-[background-color,color,transform] duration-150 ease-out group-hover:bg-[var(--border-hairline)] group-hover:text-[var(--text-primary)] motion-safe:group-active:scale-[0.97]">
                <Icon name="chevron-down" size={14} />
              </span>
            )}
          </button>
        </Tooltip>
      </div>

      <Popover
        id={popoverId}
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={menuTriggerRef}
        ariaLabel={t('quickMark.menuLabel')}
        placement={placement}
        align={align}
        focusFirst
        className="w-[228px]"
      >
        <div className="flex flex-col gap-1">
          {MARKS.map((mark) => (
            <CustomButton
              key={mark.kind}
              variant="ghost"
              aria-keyshortcuts={`Alt+${mark.shortcut}`}
              className="w-full justify-between"
              style={{ justifyContent: 'space-between' }}
              onClick={(event) => {
                setOpen(false);
                onMark(mark.kind);
                if (event.detail === 0) {
                  menuTriggerRef.current?.focus();
                }
              }}
            >
              <span className="inline-flex items-center gap-2">
                <Icon name={mark.icon} size={15} />
                <span>{t(mark.labelKey)}</span>
              </span>
              <kbd className="kl-kbd">Alt+{mark.shortcut}</kbd>
            </CustomButton>
          ))}
        </div>
      </Popover>
    </>
  );
}
