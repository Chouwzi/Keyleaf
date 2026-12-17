import { useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import {
  NOTE_LANGUAGE_OPTIONS,
  SECONDARY_NOTE_LANGUAGES,
  type NoteLanguage,
} from '../shared/noteLanguage';
import { Icon, Popover, SegmentedControl, type SegmentedOption } from '../ui-primitives';

export type NoteLanguageSelectorProps = Readonly<{
  value: NoteLanguage;
  onChange: (language: NoteLanguage) => void;
  showCaption?: boolean;
  compact?: boolean;
  testIdPrefix?: string;
}>;

type SegmentValue = 'auto' | 'vi' | 'en' | '__more__';

const PRIMARY_SEGMENTS: readonly ('auto' | 'vi' | 'en')[] = ['auto', 'vi', 'en'];

export function NoteLanguageSelector({
  value,
  onChange,
  showCaption = true,
  compact = false,
  testIdPrefix = 'note-language',
}: NoteLanguageSelectorProps) {
  const { t } = useI18n();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();

  const activeSecondary = useMemo(
    () => SECONDARY_NOTE_LANGUAGES.find((opt) => opt.code === value) ?? null,
    [value],
  );

  let segmentValue: SegmentValue = 'auto';
  if (activeSecondary !== null || moreOpen) {
    segmentValue = '__more__';
  } else if (value === 'vi' || value === 'en') {
    segmentValue = value;
  }

  const options = useMemo<readonly SegmentedOption<SegmentValue>[]>(() => {
    const primary: SegmentedOption<SegmentValue>[] = PRIMARY_SEGMENTS.map((code) => ({
      value: code,
      label:
        code === 'auto'
          ? t('noteLanguage.auto')
          : (NOTE_LANGUAGE_OPTIONS.find((opt) => opt.code === code)?.nativeLabel ?? code),
      testId: `${testIdPrefix}-${code}`,
    }));
    primary.push({
      value: '__more__',
      label: activeSecondary ? activeSecondary.nativeLabel : t('noteLanguage.more'),
      ariaLabel: activeSecondary
        ? `${t('noteLanguage.label')}: ${activeSecondary.nativeLabel}`
        : t('noteLanguage.moreAria'),
      testId: `${testIdPrefix}-more`,
      trailingIcon: 'chevron-down',
      buttonRef: moreBtnRef,
      ariaHasPopup: 'dialog',
      ariaExpanded: moreOpen,
      ariaControls: moreOpen ? popoverId : undefined,
    });
    return primary;
  }, [activeSecondary, moreOpen, popoverId, t, testIdPrefix]);

  const handleSegmentChange = (next: SegmentValue) => {
    if (next === '__more__') {
      setMoreOpen((prev) => !prev);
      return;
    }
    setMoreOpen(false);
    onChange(next);
  };

  return (
    <div className="flex flex-col gap-1.5" data-testid={`${testIdPrefix}-selector`}>
      <SegmentedControl<SegmentValue>
        ariaLabel={t('noteLanguage.label')}
        fullWidth
        size={compact ? 'sm' : 'md'}
        value={segmentValue}
        onChange={handleSegmentChange}
        options={options}
      />

      {showCaption ? (
        <p
          className="m-0 text-[11.5px] leading-[1.4]"
          style={{ color: 'var(--text-muted)' }}
        >
          {t('noteLanguage.caption')}
        </p>
      ) : null}

      <Popover
        id={popoverId}
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        anchorRef={moreBtnRef}
        ariaLabel={t('noteLanguage.moreAria')}
        align="end"
        placement="bottom"
        offsetPx={6}
        focusFirst
        floating
        className="w-[228px] p-1.5"
      >
        <div className="flex flex-col gap-0.5" data-testid={`${testIdPrefix}-more-menu`}>
          {SECONDARY_NOTE_LANGUAGES.map((opt) => {
            const selected = opt.code === value;
            return (
              <button
                key={opt.code}
                type="button"
                data-testid={`${testIdPrefix}-opt-${opt.code}`}
                aria-pressed={selected}
                onClick={() => {
                  onChange(opt.code);
                  setMoreOpen(false);
                }}
                className="kl-focus-ring flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                style={{
                  backgroundColor: selected ? 'var(--accent-soft)' : 'transparent',
                  color: selected ? 'var(--accent-text)' : 'var(--text-primary)',
                  touchAction: 'manipulation',
                }}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-medium leading-tight">{opt.nativeLabel}</span>
                  <span
                    className="truncate text-[11px] leading-tight"
                    style={{ color: selected ? 'var(--accent-text)' : 'var(--text-muted)' }}
                  >
                    {opt.englishName}
                  </span>
                </span>
                {selected ? <Icon name="check" size={14} className="shrink-0" /> : null}
              </button>
            );
          })}
        </div>
      </Popover>
    </div>
  );
}
