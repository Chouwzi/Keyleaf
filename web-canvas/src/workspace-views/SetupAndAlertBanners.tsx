import type {
  AbnormalTerminationInfo,
  PermissionKind,
  PermissionStatus,
} from '../bridge-client';
import { CustomButton, Icon } from '../ui-primitives';

export interface SetupAndAlertBannersProps {
  permissions: PermissionStatus;
  lectureId: string | null;
  isSilenced: boolean;
  lastAbnormalTermination?: AbnormalTerminationInfo | null;
  batteryDismissed: boolean;
  onDismissBattery: () => void;
  onRequestPermission: (kind: PermissionKind) => void;
  onResumeLecture: (lectureId: string) => void;
}

export function SetupAndAlertBanners({
  permissions,
  lectureId,
  isSilenced,
  lastAbnormalTermination = null,
  batteryDismissed,
  onDismissBattery,
  onRequestPermission,
  onResumeLecture,
}: SetupAndAlertBannersProps) {
  const showSilenced = isSilenced && lectureId !== null;
  const showMicPrompt = !permissions.microphoneGranted;
  const showBatteryPrompt =
    permissions.microphoneGranted &&
    !permissions.batteryUnrestricted &&
    !batteryDismissed &&
    lastAbnormalTermination != null &&
    lastAbnormalTermination.oemGuidanceAvailable;

  if (!showSilenced && !showMicPrompt && !showBatteryPrompt) {
    return null;
  }

  return (
    <div className="flex shrink-0 flex-col gap-2 px-4 pt-3">
      {showSilenced && lectureId ? (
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
            onClick={() => onResumeLecture(lectureId)}
          >
            Resume
          </CustomButton>
        </div>
      ) : null}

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
