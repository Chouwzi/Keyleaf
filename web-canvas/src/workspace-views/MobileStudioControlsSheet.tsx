import type {
  AppTheme,
  CaptureSourceOption,
  Course,
  Lecture,
} from '../bridge-client';
import { useI18n } from '../i18n';
import type { EditorMode } from '../living-editor';
import {
  CustomButton,
  CustomDialog,
  CustomSelect,
  CustomSwitch,
  CustomTextarea,
  Icon,
  SegmentedControl,
} from '../ui-primitives';
import {
  buildLocalizedNoteStyleOptions,
  DEFAULT_STUDIO_PREFERENCES,
  type NoteSummaryStyle,
  type StudioPreferences,
} from './useStudioPreferences';
import { RecordingNotice } from './NotePrivacyControls';

export type MobileStudioControlsSheetProps = Readonly<{
  open: boolean;
  theme: AppTheme;
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  isCapturing: boolean;
  showRecordingNotice?: boolean;
  canEditNotes?: boolean;
  editorMode: EditorMode;
  isStarred?: boolean;
  captureSources?: readonly CaptureSourceOption[];
  activeSourceId?: string;
  meetingTabAudioHint?: string | null;
  studioPreferences?: StudioPreferences;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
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
  onToggleStarred?: (lectureId: string) => void;
  onClose: () => void;
  onChangeEditorMode: (mode: EditorMode) => void;
  onSelectSource?: (sourceId: string) => void;
  onSetTheme: (theme: AppTheme) => void;
  mobileShowTimestamps?: boolean;
  onToggleMobileShowTimestamps?: (show: boolean) => void;
  onOpenFindInNote?: () => void;
  onOpenSidebar?: () => void;
  onOpenExportModal?: () => void;
  onOpenSettings: () => void;
}>;

export function MobileStudioControlsSheet({
  open,
  theme,
  activeCourse,
  activeLecture,
  isCapturing,
  showRecordingNotice = false,
  canEditNotes,
  editorMode,
  isStarred = false,
  captureSources = [],
  activeSourceId,
  meetingTabAudioHint = null,
  studioPreferences = DEFAULT_STUDIO_PREFERENCES,
  onSaveStudioPreferences,
  activeSessionStyle,
  sessionCustomPrompt,
  liveSwitchPending = false,
  styleSwitching = false,
  onSwitchSessionStyle,
  onApplyLiveStyleNow,
  onToggleStarred,
  onClose,
  onChangeEditorMode,
  onSelectSource,
  onSetTheme,
  mobileShowTimestamps = false,
  onToggleMobileShowTimestamps,
  onOpenFindInNote,
  onOpenSidebar,
  onOpenExportModal,
  onOpenSettings,
}: MobileStudioControlsSheetProps) {
  const { t } = useI18n();
  const showSourcePicker =
    !isCapturing && activeCourse !== null && captureSources.length > 1 && Boolean(onSelectSource);
  const canExportLecture =
    !isCapturing &&
    activeLecture !== null &&
    (activeLecture.status === 'COMPLETED' || activeLecture.status === 'PAUSED') &&
    Boolean(onOpenExportModal);
  const showEditNotes =
    canEditNotes ??
    Boolean(
      activeLecture &&
        (isCapturing || activeLecture.status === 'COMPLETED' || activeLecture.status === 'PAUSED'),
    );
  const selectedSourceId = activeSourceId ?? captureSources[0]?.id ?? 'mic_default';
  const noteModeValue: 'read' | 'edit' = editorMode === 'edit' ? 'edit' : 'read';
  const handleNoteModeChange = (val: 'read' | 'edit') => {
    onChangeEditorMode(val === 'edit' ? 'edit' : 'live');
  };

  return (
    <CustomDialog
      open={open}
      onClose={onClose}
      title="Studio Controls"
      maxWidthClass="max-w-[388px]"
    >
      <div className="flex flex-col gap-4">
        {activeLecture && onToggleStarred ? (
          <div className="flex items-center justify-between gap-3">
            <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              Bookmark
            </span>
            <CustomButton
              variant="secondary"
              size="sm"
              aria-pressed={isStarred}
              onClick={() => onToggleStarred(activeLecture.id)}
            >
              <Icon
                name="star"
                size={15}
                filled={isStarred}
                style={{ color: isStarred ? 'var(--warning)' : 'var(--text-secondary)' }}
              />
              <span>{isStarred ? 'Starred' : 'Star lecture'}</span>
            </CustomButton>
          </div>
        ) : null}
        {showSourcePicker ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              Audio Source
            </span>
            <SegmentedControl<string>
              ariaLabel="Audio source"
              value={selectedSourceId}
              onChange={onSelectSource!}
              className="w-full"
              options={captureSources.map((src) => ({ value: src.id, label: src.label }))}
            />
            {meetingTabAudioHint &&
            captureSources.find((src) => src.id === selectedSourceId)?.kind === 'meeting' ? (
              <div
                role="status"
                data-testid="mobile-controls-meeting-unsupported"
                className="flex items-start gap-2 rounded-[12px] px-3 py-2 text-[12px] leading-[1.45]"
                style={{
                  backgroundColor: 'var(--warning-bg)',
                  color: 'var(--warning-text)',
                  border: '1px solid var(--warning-surface-border)',
                }}
              >
                <Icon name="monitor" size={16} className="mt-0.5 shrink-0" />
                <span>{meetingTabAudioHint}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        {showRecordingNotice ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              Meeting Notice
            </span>
            <RecordingNotice className="w-full justify-center" />
          </div>
        ) : null}

        {activeLecture && showEditNotes ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              Note Mode
            </span>
            <SegmentedControl<'read' | 'edit'>
              ariaLabel="Note mode"
              value={noteModeValue}
              onChange={handleNoteModeChange}
              className="w-full"
              options={[
                { value: 'read', label: 'Read' },
                { value: 'edit', label: 'Edit' },
              ]}
            />
          </div>
        ) : null}

        {onSwitchSessionStyle || onSaveStudioPreferences ? (
          <div className="flex flex-col gap-2.5">
            <CustomSelect
              id="mobile-note-style"
              label={t('settings.noteStyle')}
              value={activeSessionStyle ?? studioPreferences.summaryStyle}
              options={buildLocalizedNoteStyleOptions(t)}
              disabled={styleSwitching}
              onChange={(val) => {
                const nextStyle = val as NoteSummaryStyle;
                if (activeLecture && onSwitchSessionStyle) {
                  onSwitchSessionStyle(activeLecture.id, nextStyle);
                } else {
                  onSaveStudioPreferences?.({
                    ...studioPreferences,
                    summaryStyle: nextStyle,
                  });
                }
              }}
            />
            {isCapturing && liveSwitchPending && activeLecture ? (
              <div
                data-testid="mobile-live-style-cue"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 text-[12px] leading-[1.4]"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <span className="min-w-0 flex-1">{t('styleSwitch.liveCue')}</span>
                {onApplyLiveStyleNow ? (
                  <button
                    type="button"
                    data-testid="mobile-live-style-apply-now"
                    disabled={styleSwitching}
                    onClick={() => onApplyLiveStyleNow(activeLecture.id)}
                    className="kl-focus-ring inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-md px-2.5 text-[12px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    style={{ color: 'var(--accent-text)' }}
                  >
                    {styleSwitching ? t('styleSwitch.applying') : t('styleSwitch.applyNow')}
                  </button>
                ) : null}
              </div>
            ) : null}
            {(activeSessionStyle ?? studioPreferences.summaryStyle) === 'custom' ? (
              <CustomTextarea
                id="mobile-custom-instructions"
                label={t('settings.yourInstructions')}
                rows={2}
                placeholder={t('settings.instructionsPlaceholder')}
                value={sessionCustomPrompt ?? studioPreferences.customSummaryPrompt}
                onChange={(e) => {
                  if (activeLecture && onSwitchSessionStyle) {
                    onSwitchSessionStyle(activeLecture.id, 'custom', e.target.value);
                  } else {
                    onSaveStudioPreferences?.({
                      ...studioPreferences,
                      customSummaryPrompt: e.target.value,
                    });
                  }
                }}
              />
            ) : null}
          </div>
        ) : null}

        {onToggleMobileShowTimestamps ? (
          <div data-testid="mobile-timestamps-switch">
            <CustomSwitch
              id="mobile-show-timestamps"
              label={t('studioControls.showTimestamps')}
              description={t('studioControls.timestampsDesc')}
              checked={mobileShowTimestamps}
              onCheckedChange={onToggleMobileShowTimestamps}
            />
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
            Appearance
          </span>
          <SegmentedControl<AppTheme>
            ariaLabel="Theme"
            value={theme}
            onChange={onSetTheme}
            className="w-full"
            options={[
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' },
            ]}
          />
        </div>

        <div
          className="flex flex-col gap-2 pt-2"
          style={{ borderTop: '1px solid var(--border-hairline)' }}
        >
          {activeLecture && onOpenFindInNote ? (
            <CustomButton
              variant="secondary"
              data-testid="mobile-controls-find-in-note"
              className="w-full justify-center"
              onClick={() => {
                onClose();
                onOpenFindInNote();
              }}
            >
              <Icon name="search" size={16} />
              <span>{t('sessionFind.label')}</span>
            </CustomButton>
          ) : null}
          {onOpenSidebar ? (
            <CustomButton
              variant="secondary"
              aria-label="Show sidebar"
              className="w-full justify-center"
              onClick={() => {
                onClose();
                onOpenSidebar();
              }}
            >
              <Icon name="menu" size={16} />
              <span>{t('studioControls.libraryAndSettings')}</span>
            </CustomButton>
          ) : null}
          {canExportLecture ? (
            <CustomButton
              variant="secondary"
              className="w-full justify-center"
              onClick={() => {
                onClose();
                onOpenExportModal?.();
              }}
            >
              <Icon name="export" size={16} />
              <span>Export &amp; share</span>
            </CustomButton>
          ) : null}
          <CustomButton
            variant="secondary"
            className="w-full justify-center"
            onClick={() => {
              onClose();
              onOpenSettings();
            }}
          >
            <Icon name="settings" size={16} />
            <span>Settings</span>
          </CustomButton>
        </div>
      </div>
    </CustomDialog>
  );
}
