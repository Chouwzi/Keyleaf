import type {
  AbnormalTerminationInfo,
  CaptureSourceKind,
  PermissionKind,
  PermissionStatus,
} from '../bridge-client';
import { CustomButton, Icon } from '../ui-primitives';

export type SetupAndAlertBannersProps = Readonly<{
  permissions: PermissionStatus;
  lectureId: string | null;
  isSilenced: boolean;
  isMeetingSource?: boolean;
  pendingCaptureSourceKind?: CaptureSourceKind | null;
  meetingCaptureNotice?: string | null;
  meetingTabAudioUnsupported?: boolean;
  meetingTabAudioBrowserLabel?: string | null;
  lastAbnormalTermination?: AbnormalTerminationInfo | null;
  batteryDismissed: boolean;
  interruptedLecture?: Readonly<{ id: string; title: string }> | null;
  captureBusy?: boolean;
  onDismissInterrupted?: (lectureId: string) => void;
  onFinishInterrupted?: (lectureId: string) => void;
  onDismissBattery: () => void;
  onRequestPermission: (kind: PermissionKind) => void;
  onResumeLecture: (lectureId: string) => void;
  onRetryMeetingCapture?: () => void;
  onFallbackToMicrophone?: () => void;
  onDismissMeetingCaptureNotice?: () => void;
}>;

function resolveMeetingNoticeTitle(
  unsupported: boolean,
  browserLabel: string | null,
): string {
  if (!unsupported) return 'Meeting recording did not start';
  if (browserLabel) return `Meeting tab audio is not supported in ${browserLabel}`;
  return 'Meeting tab audio is not supported in this browser';
}

function renderMeetingNoticeActions(params: Readonly<{
  meetingTabAudioUnsupported: boolean;
  captureBusy: boolean;
  onDismissMeetingCaptureNotice?: () => void;
  onFallbackToMicrophone?: () => void;
  onRetryMeetingCapture?: () => void;
}>) {
  const {
    meetingTabAudioUnsupported,
    captureBusy,
    onDismissMeetingCaptureNotice,
    onFallbackToMicrophone,
    onRetryMeetingCapture,
  } = params;

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2">
      {onDismissMeetingCaptureNotice ? (
        <CustomButton variant="ghost" size="sm" onClick={onDismissMeetingCaptureNotice}>
          Dismiss
        </CustomButton>
      ) : null}
      {meetingTabAudioUnsupported && onFallbackToMicrophone ? (
        <CustomButton
          variant="primary"
          size="sm"
          disabled={captureBusy}
          onClick={onFallbackToMicrophone}
        >
          <Icon name="mic" size={14} />
          <span>Record with Microphone</span>
        </CustomButton>
      ) : null}
      {!meetingTabAudioUnsupported && onFallbackToMicrophone ? (
        <CustomButton
          variant="secondary"
          size="sm"
          disabled={captureBusy}
          onClick={onFallbackToMicrophone}
        >
          <Icon name="mic" size={14} />
          <span>Use Microphone</span>
        </CustomButton>
      ) : null}
      {!meetingTabAudioUnsupported && onRetryMeetingCapture ? (
        <CustomButton
          variant="primary"
          size="sm"
          disabled={captureBusy}
          onClick={onRetryMeetingCapture}
        >
          Choose Screen
        </CustomButton>
      ) : null}
    </div>
  );
}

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
      className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] px-4 py-2.5"
      style={{
        backgroundColor: 'var(--warning-bg)',
        color: 'var(--warning-text)',
        border: '1px solid var(--warning-surface-border)',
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
  isMeetingSource = false,
  pendingCaptureSourceKind = null,
  meetingCaptureNotice = null,
  meetingTabAudioUnsupported = false,
  meetingTabAudioBrowserLabel = null,
  lastAbnormalTermination = null,
  batteryDismissed,
  interruptedLecture = null,
  captureBusy = false,
  onDismissInterrupted,
  onFinishInterrupted,
  onDismissBattery,
  onRequestPermission,
  onResumeLecture,
  onRetryMeetingCapture,
  onFallbackToMicrophone,
  onDismissMeetingCaptureNotice,
}: SetupAndAlertBannersProps) {
  const showSilenced = isSilenced && lectureId !== null;
  const showInterrupted = !showSilenced && interruptedLecture !== null;
  const showPendingCapture = pendingCaptureSourceKind !== null;
  const showMeetingCaptureNotice = !showPendingCapture && Boolean(meetingCaptureNotice);
  const showMicPrompt = !permissions.microphoneGranted && !showPendingCapture && !isMeetingSource;
  const showBatteryPrompt =
    permissions.microphoneGranted &&
    !permissions.batteryUnrestricted &&
    !batteryDismissed &&
    lastAbnormalTermination !== null &&
    lastAbnormalTermination.oemGuidanceAvailable;

  if (
    !showSilenced &&
    !showInterrupted &&
    !showPendingCapture &&
    !showMeetingCaptureNotice &&
    !showMicPrompt &&
    !showBatteryPrompt
  ) {
    return null;
  }

  return (
    <div className="flex shrink-0 flex-col gap-2 px-4 pt-3">
      {showPendingCapture ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="pending-capture-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] px-4 py-2.5"
          style={{
            backgroundColor: 'var(--warning-bg)',
            color: 'var(--warning-text)',
            border: '1px solid var(--warning-surface-border)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon
              name={pendingCaptureSourceKind === 'meeting' ? 'monitor' : 'mic'}
              size={18}
              className="mt-0.5 shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-medium">
                {pendingCaptureSourceKind === 'meeting'
                  ? 'Not recording yet - choose a screen or tab to start'
                  : 'Not recording yet - allow microphone access to start'}
              </div>
              <div className="text-[12.5px] opacity-90">
                {pendingCaptureSourceKind === 'meeting'
                  ? 'Select your meeting window or browser tab with audio enabled in the browser prompt.'
                  : 'Confirm the browser permission prompt to begin capturing audio.'}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {showMeetingCaptureNotice && meetingCaptureNotice ? (
        <div
          role="alert"
          data-testid="meeting-capture-notice"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] px-4 py-2.5"
          style={{
            backgroundColor: 'var(--warning-bg)',
            color: 'var(--warning-text)',
            border: '1px solid var(--warning-surface-border)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon name="monitor" size={18} className="mt-0.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-medium">
                {resolveMeetingNoticeTitle(
                  meetingTabAudioUnsupported,
                  meetingTabAudioBrowserLabel,
                )}
              </div>
              <div className="text-[12.5px] opacity-90">{meetingCaptureNotice}</div>
            </div>
          </div>
          {renderMeetingNoticeActions({
            meetingTabAudioUnsupported,
            captureBusy,
            onDismissMeetingCaptureNotice,
            onFallbackToMicrophone,
            onRetryMeetingCapture,
          })}
        </div>
      ) : null}

      {showSilenced && lectureId !== null ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] px-4 py-2.5"
          style={{
            backgroundColor: 'var(--warning-bg)',
            color: 'var(--warning-text)',
            border: '1px solid var(--warning-surface-border)',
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
