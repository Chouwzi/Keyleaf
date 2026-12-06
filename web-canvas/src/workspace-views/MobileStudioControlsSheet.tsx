import type { AudioCaptureMode } from '../bridge-client/transport';
import type { AppTheme, Course, Lecture } from '../bridge-client/types';
import type { EditorMode } from '../living-editor';
import {
  CustomButton,
  CustomDialog,
  CustomSelect,
  CustomTextarea,
  Icon,
  SegmentedControl,
} from '../ui-primitives';
import {
  DEFAULT_STUDIO_PREFERENCES,
  NOTE_STYLE_OPTIONS,
  type NoteSummaryStyle,
  type StudioPreferences,
} from './useStudioPreferences';

export type MobileStudioControlsSheetProps = Readonly<{
  open: boolean;
  theme: AppTheme;
  activeCourse: Course | null;
  activeLecture: Lecture | null;
  isCapturing: boolean;
  editorMode: EditorMode;
  isStarred?: boolean;
  supportsMeetingAudio: boolean;
  captureMode: AudioCaptureMode;
  studioPreferences?: StudioPreferences;
  onSaveStudioPreferences?: (prefs: StudioPreferences) => void;
  onToggleStarred?: (lectureId: string) => void;
  onClose: () => void;
  onChangeEditorMode: (mode: EditorMode) => void;
  onChangeCaptureMode: (mode: AudioCaptureMode) => void;
  onSetTheme: (theme: AppTheme) => void;
  onOpenSettings: () => void;
}>;

export function MobileStudioControlsSheet({
  open,
  theme,
  activeCourse,
  activeLecture,
  isCapturing,
  editorMode,
  isStarred = false,
  supportsMeetingAudio,
  captureMode,
  studioPreferences = DEFAULT_STUDIO_PREFERENCES,
  onSaveStudioPreferences,
  onToggleStarred,
  onClose,
  onChangeEditorMode,
  onChangeCaptureMode,
  onSetTheme,
  onOpenSettings,
}: MobileStudioControlsSheetProps) {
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
        {!isCapturing && activeCourse && supportsMeetingAudio ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              Audio Source
            </span>
            <SegmentedControl<'mic' | 'meeting'>
              ariaLabel="Audio source"
              value={captureMode}
              onChange={onChangeCaptureMode}
              className="w-full"
              options={[
                { value: 'mic', label: 'Microphone' },
                { value: 'meeting', label: 'Online meeting' },
              ]}
            />
          </div>
        ) : null}

        {!isCapturing && activeLecture?.status === 'COMPLETED' ? (
          <div className="flex flex-col gap-1.5">
            <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              Note Mode
            </span>
            <SegmentedControl<'read' | 'edit'>
              ariaLabel="Note mode"
              value={editorMode === 'edit' ? 'edit' : 'read'}
              onChange={(val) => onChangeEditorMode(val === 'edit' ? 'edit' : 'live')}
              className="w-full"
              options={[
                { value: 'read', label: 'Read' },
                { value: 'edit', label: 'Edit' },
              ]}
            />
          </div>
        ) : null}

        {onSaveStudioPreferences ? (
          <div className="flex flex-col gap-2.5">
            <CustomSelect
              id="mobile-note-style"
              label="Note style"
              value={studioPreferences.summaryStyle}
              options={NOTE_STYLE_OPTIONS}
              onChange={(val) =>
                onSaveStudioPreferences({
                  ...studioPreferences,
                  summaryStyle: val as NoteSummaryStyle,
                })
              }
            />
            {studioPreferences.summaryStyle === 'custom' ? (
              <CustomTextarea
                id="mobile-custom-instructions"
                label="Your instructions"
                rows={2}
                placeholder="Write how you want notes summarized in plain words..."
                value={studioPreferences.customSummaryPrompt}
                onChange={(e) =>
                  onSaveStudioPreferences({
                    ...studioPreferences,
                    customSummaryPrompt: e.target.value,
                  })
                }
              />
            ) : null}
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
          className="pt-2"
          style={{ borderTop: '1px solid var(--border-hairline)' }}
        >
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
