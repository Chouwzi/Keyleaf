import type {
  AbnormalTerminationInfo,
  PermissionKind,
  PermissionStatus,
} from '../bridge-client';
import { CustomButton, Icon } from '../ui-primitives';

export type SetupAndAlertBannersProps = Readonly<{
  permissions: PermissionStatus;
  lectureId: string | null;
  isSilenced: boolean;
  lastAbnormalTermination?: AbnormalTerminationInfo | null;
  batteryDismissed: boolean;
  interruptedLecture?: Readonly<{ id: string; title: string }> | null;
  captureBusy?: boolean;
  onDismissInterrupted?: (lectureId: string) => void;
  onFinishInterrupted?: (lectureId: string) => void;
  onDismissBattery: () => void;
  onRequestPermission: (kind: PermissionKind) => void;
  onResumeLecture: (lectureId: string) => void;
}>;

function renderInterruptedBanner(params: Readonly<{
  interruptedLecture: Readonly<{ id: string; title: string }>;
  captureBusy: boolean;
  onDismissInterrupted?: (lectureId: string) => void;
  onFinishInterrupted?: (lectureId: string) => void;
  onResumeLecture: (lectureId: string) => void;
}>) {
  const {
    interruptedLecture,
    captureBusy,
    onDismissInterrupted,
    onFinishInterrupted,
    onResumeLecture,
  } = params;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-2.5"
      style={{
        backgroundColor: 'var(--warning-bg)',
        color: 'var(--warning-text)',
        borderLeft: '3px solid var(--warning-border)',
      }}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span className="mt-0.5 shrink-0">
          <Icon name="alert-triangle" size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-medium">Recording paused unexpectedly</div>
          <p className="m-0 line-clamp-2 break-words text-[12px] opacity-90">
            Your notes and saved audio for &quot;
            <span data-lecture-content="true" className="font-medium">
              {interruptedLecture.title}
            </span>
            &quot; are ready. Continue where you left off.
          </p>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {onDismissInterrupted ? (
          <CustomButton
            variant="ghost"
            size="sm"
            onClick={() => onDismissInterrupted(interruptedLecture.id)}
          >
            Dismiss
          </CustomButton>
        ) : null}
        {onFinishInterrupted ? (
          <CustomButton
            variant="secondary"
            size="sm"
            disabled={captureBusy}
            onClick={() => onFinishInterrupted(interruptedLecture.id)}
          >
            Finish
          </CustomButton>
        ) : null}
        <CustomButton
          variant="primary"
          size="sm"
          loading={captureBusy}
          disabled={captureBusy}
          onClick={() => onResumeLecture(interruptedLecture.id)}
        >
          Continue Recording
        </CustomButton>
      </div>
    </div>
  );
}

export function SetupAndAlertBanners({
  permissions,
  lectureId,
  isSilenced,
  lastAbnormalTermination = null,
  batteryDismissed,
  interruptedLecture = null,
  captureBusy = false,
  onDismissInterrupted,
  onFinishInterrupted,
  onDismissBattery,
  onRequestPermission,
  onResumeLecture,
}: SetupAndAlertBannersProps) {
  const showSilenced = isSilenced && lectureId !== null;
  const showInterrupted = !showSilenced && interruptedLecture !== null;
  const showMicPrompt = !permissions.microphoneGranted;
  const showBatteryPrompt =
    permissions.microphoneGranted &&
    !permissions.batteryUnrestricted &&
    !batteryDismissed &&
    lastAbnormalTermination !== null &&
    lastAbnormalTermination.oemGuidanceAvailable;

  if (!showSilenced && !showInterrupted && !showMicPrompt && !showBatteryPrompt) {
    return null;
  }

  return (
    <div className="flex shrink-0 flex-col gap-2 px-4 pt-3">
      {showSilenced && lectureId !== null ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-2.5"
          style={{
            backgroundColor: 'var(--warning-bg)',
            color: 'var(--warning-text)',
            borderLeft: '3px solid var(--warning-border)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Icon name="alert-triangle" size={18} />
            <span className="text-[14px] font-medium">Microphone paused by another app.</span>
          </div>
          <CustomButton
            variant="secondary"
            size="sm"
            loading={captureBusy}
            disabled={captureBusy}
            onClick={() => onResumeLecture(lectureId)}
          >
            Resume
          </CustomButton>
        </div>
      ) : null}

      {showInterrupted && interruptedLecture !== null
        ? renderInterruptedBanner({
            interruptedLecture,
            captureBusy,
            onDismissInterrupted,
            onFinishInterrupted,
            onResumeLecture,
          })
        : null}

      {showMicPrompt ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-2.5"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Icon name="mic" size={18} />
            <span className="text-[14px] font-medium">
              Allow microphone to start recording
            </span>
          </div>
          <CustomButton
            variant="primary"
            size="sm"
            onClick={() => onRequestPermission('microphone')}
          >
            Allow
          </CustomButton>
        </div>
      ) : null}

      {showBatteryPrompt ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-2.5"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-medium">Keep recording when screen is off</div>
            <div className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              Choose &quot;Unrestricted&quot; on the next screen so your tablet does not pause long lectures.
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <CustomButton variant="ghost" size="sm" onClick={onDismissBattery}>
              Later
            </CustomButton>
            <CustomButton
              variant="secondary"
              size="sm"
              onClick={() => onRequestPermission('battery')}
            >
              Open Battery Settings
            </CustomButton>
          </div>
        </div>
      ) : null}
    </div>
  );
}
