import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { CustomButton, CustomSelect, CustomTextarea } from '../ui-primitives';
import {
  buildLocalizedNoteStyleOptions,
  type NoteSummaryStyle,
  type StudioPreferences,
} from './useStudioPreferences';

export type SessionStyleControlsProps = Readonly<{
  idPrefix: 'studio' | 'mobile';
  lectureId: string | null;
  isCapturing: boolean;
  studioPreferences: StudioPreferences;
  activeSessionStyle?: NoteSummaryStyle;
  sessionCustomPrompt?: string;
  liveSwitchPending?: boolean;
  styleSwitching?: boolean;
  onSwitchSessionStyle?: (
    lectureId: string,
    style: NoteSummaryStyle,
    customPrompt?: string,
  ) => void;
  onApplyLiveStyleNow?: (lectureId: string) => void;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
}>;

/**
 * Shared session-scoped Note Style selector + mid-live cue + buffered Custom instructions editor
 * used by both `DesktopStudioRail` and `MobileStudioControlsSheet`.
 * Typing into Custom instructions NEVER triggers per-keystroke AI synthesis; users edit in local
 * draft state and commit via an explicit Apply button (or Ctrl/Cmd+Enter).
 */
export function SessionStyleControls({
  idPrefix,
  lectureId,
  isCapturing,
  studioPreferences,
  activeSessionStyle,
  sessionCustomPrompt,
  liveSwitchPending = false,
  styleSwitching = false,
  onSwitchSessionStyle,
  onApplyLiveStyleNow,
  onSaveStudioPreferences,
}: SessionStyleControlsProps) {
  const { t } = useI18n();
  const effectiveStyle = activeSessionStyle ?? studioPreferences.summaryStyle;
  const effectiveCustomPrompt = sessionCustomPrompt ?? studioPreferences.customSummaryPrompt;
  const [customDraft, setCustomDraft] = useState(effectiveCustomPrompt);
  const [pendingCustomOpen, setPendingCustomOpen] = useState(false);

  useEffect(() => {
    setCustomDraft(effectiveCustomPrompt);
  }, [lectureId, effectiveCustomPrompt]);

  useEffect(() => {
    setPendingCustomOpen(false);
  }, [lectureId]);

  const displayedStyle: NoteSummaryStyle = pendingCustomOpen ? 'custom' : effectiveStyle;
  const localizedStyleOptions = buildLocalizedNoteStyleOptions(t);
  const canApplyCustom =
    Boolean(lectureId && onSwitchSessionStyle) &&
    !styleSwitching &&
    customDraft.trim().length > 0 &&
    (pendingCustomOpen ||
      effectiveStyle !== 'custom' ||
      customDraft.trim() !== effectiveCustomPrompt.trim());

  const handleCommitCustomPrompt = () => {
    if (!lectureId || !onSwitchSessionStyle) return;
    const trimmed = customDraft.trim();
    if (!trimmed) return;
    setPendingCustomOpen(false);
    onSwitchSessionStyle(lectureId, 'custom', trimmed);
  };

  return (
    <div className={idPrefix === 'mobile' ? 'flex flex-col gap-2.5' : 'flex flex-col gap-2'}>
      <CustomSelect
        id={`${idPrefix}-note-style`}
        label={t('settings.noteStyle')}
        value={displayedStyle}
        options={localizedStyleOptions}
        disabled={styleSwitching}
        onChange={(val) => {
          const nextStyle = val as NoteSummaryStyle;
          if (lectureId && onSwitchSessionStyle) {
            if (nextStyle === 'custom' && customDraft.trim().length === 0) {
              // Reveal custom instructions locally without firing an empty-prompt AI synthesis pass.
              setPendingCustomOpen(true);
              return;
            }
            setPendingCustomOpen(false);
            onSwitchSessionStyle(
              lectureId,
              nextStyle,
              nextStyle === 'custom' ? customDraft.trim() : undefined,
            );
          } else {
            setPendingCustomOpen(false);
            onSaveStudioPreferences?.({
              ...studioPreferences,
              summaryStyle: nextStyle,
            });
          }
        }}
      />
      {isCapturing && liveSwitchPending && lectureId ? (
        <div
          data-testid={`${idPrefix}-live-style-cue`}
          className={
            idPrefix === 'mobile'
              ? 'flex flex-wrap items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 text-[12px] leading-[1.4]'
              : 'flex flex-wrap items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-[11.5px] leading-[1.4]'
          }
          style={{
            backgroundColor: 'var(--bg-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          <span className="min-w-0 flex-1">{t('styleSwitch.liveCue')}</span>
          {onApplyLiveStyleNow ? (
            <button
              type="button"
              data-testid={`${idPrefix}-live-style-apply-now`}
              disabled={styleSwitching}
              onClick={() => onApplyLiveStyleNow(lectureId)}
              className="kl-focus-ring inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-md px-2.5 text-[12px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{ color: 'var(--accent-text)' }}
            >
              {styleSwitching ? t('styleSwitch.applying') : t('styleSwitch.applyNow')}
            </button>
          ) : null}
        </div>
      ) : null}
      {displayedStyle === 'custom' ? (
        <div className="flex flex-col gap-2">
          <CustomTextarea
            id={`${idPrefix}-custom-instructions`}
            label={t('settings.yourInstructions')}
            rows={2}
            className={
              idPrefix === 'studio' ? 'min-h-[68px] text-[16px] min-[960px]:text-[13px]' : undefined
            }
            placeholder={t('settings.instructionsPlaceholder')}
            value={customDraft}
            onChange={(e) => {
              const nextVal = e.target.value;
              setCustomDraft(nextVal);
              if (!onSwitchSessionStyle || !lectureId) {
                onSaveStudioPreferences?.({
                  ...studioPreferences,
                  customSummaryPrompt: nextVal,
                });
              }
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && canApplyCustom) {
                e.preventDefault();
                handleCommitCustomPrompt();
              }
            }}
          />
          {lectureId && onSwitchSessionStyle ? (
            <div className="flex items-center justify-end">
              <CustomButton
                variant="secondary"
                size="sm"
                data-testid={`${idPrefix}-custom-prompt-apply`}
                disabled={!canApplyCustom}
                onClick={handleCommitCustomPrompt}
              >
                {styleSwitching ? t('styleSwitch.applying') : t('styleSwitch.applyCustom')}
              </CustomButton>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
