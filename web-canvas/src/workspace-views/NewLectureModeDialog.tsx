import { useEffect, useMemo, useRef, useState } from 'react';
import type { CaptureSourceOption, Course, NoteSummaryStyle } from '../bridge-client';
import { useI18n } from '../i18n';
import type { BrowserTabAudioSupport } from '../shared/browserCaptureSupport';
import type { NoteLanguage } from '../shared/noteLanguage';
import {
  CustomButton,
  CustomDialog,
  CustomSelect,
  Icon,
  SegmentedControl,
  type SelectOption,
} from '../ui-primitives';
import { NoteLanguageSelector } from './NoteLanguageSelector';

export type NewLectureStartOptions = Readonly<{
  sessionStyleOverride?: NoteSummaryStyle | null;
}>;

export type NewLectureModeDialogProps = Readonly<{
  open: boolean;
  courses: readonly Course[];
  initialCourseId: string | null;
  allowCourseChange: boolean;
  captureSources: readonly CaptureSourceOption[];
  activeSourceId: string;
  tabAudioSupport: BrowserTabAudioSupport;
  captureBusy?: boolean;
  summaryStyle?: NoteSummaryStyle;
  onChangeSummaryStyle?: (style: NoteSummaryStyle) => void;
  noteLanguage?: NoteLanguage;
  onChangeNoteLanguage?: (language: NoteLanguage) => void;
  onClose: () => void;
  onConfirmStart: (courseId: string, sourceId: string, options?: NewLectureStartOptions) => void;
}>;

const QUICK_STYLES: readonly Exclude<NoteSummaryStyle, 'custom'>[] = [
  'auto',
  'study',
  'meeting',
  'concise',
];

export function NewLectureModeDialog({
  open,
  courses,
  initialCourseId,
  allowCourseChange,
  captureSources,
  activeSourceId,
  tabAudioSupport,
  captureBusy = false,
  summaryStyle,
  onChangeSummaryStyle,
  noteLanguage,
  onChangeNoteLanguage,
  onClose,
  onConfirmStart,
}: NewLectureModeDialogProps) {
  const { t } = useI18n();
  const [selectedCourseId, setSelectedCourseId] = useState<string>(
    initialCourseId ?? courses[0]?.id ?? '',
  );
  const firstChoiceRef = useRef<HTMLButtonElement | null>(null);
  const styleExplicitlyToggledRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    styleExplicitlyToggledRef.current = false;
    if (initialCourseId && courses.some((c) => c.id === initialCourseId)) {
      setSelectedCourseId(initialCourseId);
      return;
    }
    setSelectedCourseId(courses[0]?.id ?? '');
  }, [open, initialCourseId, courses]);

  const activeCourse = useMemo(
    () => courses.find((c) => c.id === selectedCourseId) ?? courses[0] ?? null,
    [courses, selectedCourseId],
  );

  const courseOptions = useMemo<SelectOption[]>(
    () => courses.map((course) => ({ value: course.id, label: course.title })),
    [courses],
  );

  const micSource = useMemo(
    () => captureSources.find((src) => src.kind === 'mic') ?? null,
    [captureSources],
  );

  const secondarySources = useMemo(
    () => captureSources.filter((src) => src.id !== micSource?.id),
    [captureSources, micSource?.id],
  );

  const showCoursePicker = allowCourseChange && courses.length > 1;
  let dialogDescription = t('newLecture.descDefault');
  if (showCoursePicker) {
    dialogDescription = t('newLecture.descWithCoursePicker');
  } else if (activeCourse?.title) {
    dialogDescription = t('newLecture.descForCourse', { course: activeCourse.title });
  }

  const resolveSourceTitle = (source: CaptureSourceOption): string =>
    source.kind === 'meeting' ? t('newLecture.meetingTitle') : source.label;

  const resolveSourceDescription = (source: CaptureSourceOption): string => {
    if (source.kind === 'meeting') return t('newLecture.meetingDesc');
    if (source.kind === 'system' || source.kind === 'app') return t('newLecture.systemDesc');
    return t('newLecture.deviceDesc');
  };

  const styleLabel = (style: Exclude<NoteSummaryStyle, 'custom'>): string => {
    if (style === 'study') return t('newLecture.styleStudy');
    if (style === 'meeting') return t('newLecture.styleMeeting');
    if (style === 'concise') return t('newLecture.styleConcise');
    return t('newLecture.styleAuto');
  };

  const startWithSource = (sourceId: string, sourceKind?: CaptureSourceOption['kind']) => {
    if (!activeCourse || captureBusy) return;
    // Guardrail S10: when summaryStyle is 'auto' and user picks Online Meeting without
    // explicitly toggling style, apply a per-session 'meeting' override without overwriting
    // persisted studioPreferences.summaryStyle = 'auto'.
    const shouldOverrideToMeeting =
      sourceKind === 'meeting' &&
      summaryStyle === 'auto' &&
      !styleExplicitlyToggledRef.current;
    onConfirmStart(activeCourse.id, sourceId, {
      sessionStyleOverride: shouldOverrideToMeeting ? 'meeting' : null,
    });
  };

  const showPresetSection =
    Boolean(onChangeSummaryStyle && summaryStyle) || Boolean(onChangeNoteLanguage && noteLanguage);

  return (
    <CustomDialog
      open={open}
      onClose={onClose}
      title={t('newLecture.title')}
      description={dialogDescription}
      initialFocusRef={firstChoiceRef}
      maxWidthClass="max-w-[464px]"
      footer={
        <CustomButton variant="secondary" size="sm" onClick={onClose}>
          {t('common.cancel')}
        </CustomButton>
      }
    >
      <div className="flex flex-col gap-3.5" data-testid="new-lecture-mode-dialog">
        {showCoursePicker ? (
          <CustomSelect
            id="new-lecture-course-select"
            label={t('newLecture.course')}
            value={activeCourse?.id ?? ''}
            options={courseOptions}
            onChange={setSelectedCourseId}
          />
        ) : null}

        <div className="flex flex-col gap-2.5">
          {micSource ? (
            <button
              ref={firstChoiceRef}
              type="button"
              data-testid="new-lecture-mode-mic"
              disabled={captureBusy || !activeCourse}
              onClick={() => startWithSource(micSource.id, micSource.kind)}
              className="kl-focus-ring group flex min-h-[72px] w-full cursor-pointer items-start gap-3.5 rounded-[12px] p-3.5 text-left transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-rail)] disabled:cursor-not-allowed disabled:opacity-60"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border:
                  activeSourceId === micSource.id || !tabAudioSupport.supported
                    ? '1px solid var(--border-strong)'
                    : '1px solid var(--border-hairline)',
                color: 'var(--text-primary)',
                touchAction: 'manipulation',
              }}
            >
              <span
                className="mt-0.5 inline-flex size-10 shrink-0 items-center justify-center rounded-[10px]"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent-text)',
                }}
              >
                <Icon name="mic" size={18} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-[14.5px] font-semibold leading-snug">
                    {t('newLecture.micTitle')}
                  </span>
                  {!tabAudioSupport.supported ? (
                    <span
                      className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        color: 'var(--accent-text)',
                      }}
                    >
                      {t('newLecture.recommended')}
                    </span>
                  ) : null}
                </span>
                <span
                  className="text-[12.5px] leading-[1.45]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('newLecture.micDesc')}
                </span>
              </span>
              <Icon
                name="chevron-right"
                size={16}
                className="mt-1 shrink-0 opacity-60 transition-opacity duration-150 group-hover:opacity-100"
                style={{ color: 'var(--text-secondary)' }}
              />
            </button>
          ) : null}

          {secondarySources.map((source, index) => {
            const isUnsupportedBrowserMeeting =
              source.kind === 'meeting' && !tabAudioSupport.supported;

            if (isUnsupportedBrowserMeeting) {
              return (
                <div
                  key={source.id}
                  data-testid="new-lecture-mode-meeting-unsupported"
                  className="flex flex-col gap-3 rounded-[12px] p-3.5"
                  style={{
                    backgroundColor: 'var(--warning-bg)',
                    color: 'var(--warning-text)',
                    border: '1px solid var(--warning-surface-border)',
                  }}
                >
                  <div className="flex items-start gap-3">
                    <span
                      className="mt-0.5 inline-flex size-10 shrink-0 items-center justify-center rounded-[10px]"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        color: 'var(--warning-text)',
                        border: '1px solid var(--warning-surface-border)',
                      }}
                    >
                      <Icon name="monitor" size={18} />
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[14.5px] font-semibold leading-snug">
                          {t('newLecture.meetingTitle')}
                        </span>
                        <span
                          className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            color: 'var(--warning-text)',
                          }}
                        >
                          {tabAudioSupport.browserLabel
                            ? t('newLecture.unavailableInBrowser', {
                                browser: tabAudioSupport.browserLabel,
                              })
                            : t('newLecture.unavailableHere')}
                        </span>
                      </div>
                      <p className="m-0 text-[12.5px] leading-[1.5]">
                        {tabAudioSupport.unsupportedMessage}
                      </p>
                    </div>
                  </div>
                  {micSource ? (
                    <CustomButton
                      variant="primary"
                      size="sm"
                      className="w-full"
                      disabled={captureBusy || !activeCourse}
                      onClick={() => startWithSource(micSource.id, micSource.kind)}
                    >
                      <Icon name="mic" size={14} />
                      <span>{t('newLecture.recordMeetingWithMic')}</span>
                    </CustomButton>
                  ) : null}
                </div>
              );
            }

            const isActive = activeSourceId === source.id;
            return (
              <button
                key={source.id}
                ref={!micSource && index === 0 ? firstChoiceRef : undefined}
                type="button"
                data-testid={
                  source.kind === 'meeting'
                    ? 'new-lecture-mode-meeting'
                    : `new-lecture-mode-${source.id}`
                }
                disabled={captureBusy || !activeCourse}
                onClick={() => startWithSource(source.id, source.kind)}
                className="kl-focus-ring group flex min-h-[72px] w-full cursor-pointer items-start gap-3.5 rounded-[12px] p-3.5 text-left transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-rail)] disabled:cursor-not-allowed disabled:opacity-60"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: isActive
                    ? '1px solid var(--border-strong)'
                    : '1px solid var(--border-hairline)',
                  color: 'var(--text-primary)',
                  touchAction: 'manipulation',
                }}
              >
                <span
                  className="mt-0.5 inline-flex size-10 shrink-0 items-center justify-center rounded-[10px]"
                  style={{
                    backgroundColor: isActive ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                    color: isActive ? 'var(--accent-text)' : 'var(--text-primary)',
                  }}
                >
                  <Icon name="monitor" size={18} />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="text-[14.5px] font-semibold leading-snug">
                    {resolveSourceTitle(source)}
                  </span>
                  <span
                    className="text-[12.5px] leading-[1.45]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {resolveSourceDescription(source)}
                  </span>
                </span>
                <Icon
                  name="chevron-right"
                  size={16}
                  className="mt-1 shrink-0 opacity-60 transition-opacity duration-150 group-hover:opacity-100"
                  style={{ color: 'var(--text-secondary)' }}
                />
              </button>
            );
          })}
        </div>

        {showPresetSection ? (
          <div
            className="flex flex-col gap-3 border-t pt-3.5"
            style={{ borderColor: 'var(--border-hairline)' }}
            data-testid="new-lecture-note-presets"
          >
            {onChangeSummaryStyle && summaryStyle ? (
              <div className="flex flex-col gap-1.5">
                <span
                  className="text-[12px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('newLecture.noteStyle')}
                </span>
                <SegmentedControl<Exclude<NoteSummaryStyle, 'custom'>>
                  ariaLabel={t('newLecture.noteStyle')}
                  fullWidth
                  size="sm"
                  value={summaryStyle === 'custom' ? 'auto' : summaryStyle}
                  onChange={(style) => {
                    styleExplicitlyToggledRef.current = true;
                    onChangeSummaryStyle(style);
                  }}
                  options={QUICK_STYLES.map((style) => ({
                    value: style,
                    label: styleLabel(style),
                    testId: `new-lecture-style-${style}`,
                  }))}
                />
              </div>
            ) : null}

            {onChangeNoteLanguage && noteLanguage ? (
              <div className="flex flex-col gap-1.5">
                <span
                  className="text-[12px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('noteLanguage.label')}
                </span>
                <NoteLanguageSelector
                  value={noteLanguage}
                  onChange={onChangeNoteLanguage}
                  compact
                  testIdPrefix="new-lecture-language"
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </CustomDialog>
  );
}
