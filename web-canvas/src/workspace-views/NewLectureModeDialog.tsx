import { useEffect, useMemo, useRef, useState } from 'react';
import type { CaptureSourceOption, Course } from '../bridge-client';
import type { BrowserTabAudioSupport } from '../shared/browserCaptureSupport';
import {
  CustomButton,
  CustomDialog,
  CustomSelect,
  Icon,
  type SelectOption,
} from '../ui-primitives';

export type NewLectureModeDialogProps = Readonly<{
  open: boolean;
  courses: readonly Course[];
  initialCourseId: string | null;
  allowCourseChange: boolean;
  captureSources: readonly CaptureSourceOption[];
  activeSourceId: string;
  tabAudioSupport: BrowserTabAudioSupport;
  captureBusy?: boolean;
  onClose: () => void;
  onConfirmStart: (courseId: string, sourceId: string) => void;
}>;

function resolveSourceTitle(source: CaptureSourceOption): string {
  if (source.kind === 'meeting') return 'Online Meeting';
  return source.label;
}

function resolveSourceDescription(source: CaptureSourceOption): string {
  if (source.kind === 'meeting') {
    return 'Capture Zoom, Meet, or Teams browser tab audio alongside your microphone.';
  }
  if (source.kind === 'system' || source.kind === 'app') {
    return 'Capture audio directly from your computer or meeting app.';
  }
  return 'Record audio from this device source.';
}

function resolveDialogDescription(showCoursePicker: boolean, courseTitle: string | null): string {
  if (showCoursePicker) {
    return 'Choose a course and how you want to capture audio.';
  }
  if (courseTitle) {
    return `Choose how to capture audio for ${courseTitle}.`;
  }
  return 'Choose how to capture audio for this lecture.';
}

export function NewLectureModeDialog({
  open,
  courses,
  initialCourseId,
  allowCourseChange,
  captureSources,
  activeSourceId,
  tabAudioSupport,
  captureBusy = false,
  onClose,
  onConfirmStart,
}: NewLectureModeDialogProps) {
  const [selectedCourseId, setSelectedCourseId] = useState<string>(
    initialCourseId ?? courses[0]?.id ?? '',
  );
  const firstChoiceRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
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
  const dialogDescription = resolveDialogDescription(
    showCoursePicker,
    activeCourse?.title ?? null,
  );

  const startWithSource = (sourceId: string) => {
    if (!activeCourse || captureBusy) return;
    onConfirmStart(activeCourse.id, sourceId);
  };

  return (
    <CustomDialog
      open={open}
      onClose={onClose}
      title="Start a new lecture"
      description={dialogDescription}
      initialFocusRef={firstChoiceRef}
      maxWidthClass="max-w-[464px]"
      footer={
        <CustomButton variant="secondary" size="sm" onClick={onClose}>
          Cancel
        </CustomButton>
      }
    >
      <div className="flex flex-col gap-3.5" data-testid="new-lecture-mode-dialog">
        {showCoursePicker ? (
          <CustomSelect
            id="new-lecture-course-select"
            label="Course"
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
              onClick={() => startWithSource(micSource.id)}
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
                    In-person / Microphone
                  </span>
                  {!tabAudioSupport.supported ? (
                    <span
                      className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        color: 'var(--accent-text)',
                      }}
                    >
                      Recommended
                    </span>
                  ) : null}
                </span>
                <span
                  className="text-[12.5px] leading-[1.45]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Record classroom lectures, voice notes, or meeting audio played on your speakers.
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
                          Online Meeting
                        </span>
                        <span
                          className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            color: 'var(--warning-text)',
                          }}
                        >
                          {tabAudioSupport.browserLabel
                            ? `Unavailable in ${tabAudioSupport.browserLabel}`
                            : 'Unavailable here'}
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
                      onClick={() => startWithSource(micSource.id)}
                    >
                      <Icon name="mic" size={14} />
                      <span>Record Meeting with Microphone</span>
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
                onClick={() => startWithSource(source.id)}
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
      </div>
    </CustomDialog>
  );
}
