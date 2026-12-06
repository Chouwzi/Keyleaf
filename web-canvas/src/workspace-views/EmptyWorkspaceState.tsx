import type { AppTheme } from '../bridge-client/types';
import { CustomButton, KeyleafLogo } from '../ui-primitives';
import { FluidSoundVisualizer } from './FluidSoundVisualizer';

export interface EmptyWorkspaceStateProps {
  variant: 'no-courses' | 'no-lecture' | 'listening-empty';
  theme?: AppTheme;
  rmsDb?: number;
  isRecordingActive?: boolean;
  onNewCourse?: () => void;
  onStartLecture?: () => void;
}

export function EmptyWorkspaceState({
  variant,
  theme = 'light',
  rmsDb = -54,
  isRecordingActive = true,
  onNewCourse,
  onStartLecture,
}: EmptyWorkspaceStateProps) {
  if (variant === 'listening-empty') {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
        <FluidSoundVisualizer
          active={isRecordingActive}
          rmsDb={rmsDb}
          theme={theme}
          variant="hero"
        />
        <p className="m-0 text-[15px] font-medium" style={{ color: 'var(--text-secondary)' }}>
          Listening for speech...
        </p>
      </div>
    );
  }

  if (variant === 'no-lecture') {
    return (
      <div className="flex flex-1 items-center justify-center px-6">
        <section className="flex max-w-[400px] flex-col items-center text-center">
          <KeyleafLogo size={36} showWordmark={false} decorative className="mb-4" />
          <h1 className="m-0 text-[24px] font-semibold leading-[1.25] text-balance">
            No lectures yet
          </h1>
          {onStartLecture ? (
            <div className="mt-5">
              <CustomButton variant="primary" onClick={onStartLecture}>
                Start Lecture
              </CustomButton>
            </div>
          ) : null}
        </section>
      </div>
    );
  }

  return (
    <div className="flex flex-1 items-center justify-center px-6">
      <section className="flex max-w-[420px] flex-col items-center text-center">
        <KeyleafLogo size={30} className="mb-5" />
        <h1 className="m-0 text-[24px] font-semibold leading-[1.25] text-balance">
          Ready for your first lecture
        </h1>
        <p
          className="m-0 mt-2 text-[15px] leading-[1.6] text-pretty"
          style={{ color: 'var(--text-secondary)' }}
        >
          Your notes and audio stay saved on this tablet.
        </p>
        <p
          className="m-0 mt-1 text-[13px] leading-[1.5]"
          style={{ color: 'var(--text-secondary)' }}
        >
          Spoken flow, living clarity.
        </p>
        {onNewCourse ? (
          <div className="mt-6">
            <CustomButton variant="primary" onClick={onNewCourse}>
              New Course
            </CustomButton>
          </div>
        ) : null}
      </section>
    </div>
  );
}
