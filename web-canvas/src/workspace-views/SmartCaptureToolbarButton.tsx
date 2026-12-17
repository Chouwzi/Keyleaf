import { useCallback, useState } from 'react';
import type { SmartCaptureStatusSnapshot } from '../shared/screenCapturePayload';
import { CustomButton, Icon, Tooltip } from '../ui-primitives';
import { isAltOnlyGlobalShortcut } from './QuickMarkBar';

export interface SmartCaptureToolbarButtonProps {
  status: SmartCaptureStatusSnapshot;
  pipelineWired?: boolean;
  onSnapNow: () => Promise<boolean> | void;
  onTogglePause?: (paused: boolean) => void;
}

export function isSnapNowShortcut(event: KeyboardEvent): boolean {
  if (!isAltOnlyGlobalShortcut(event)) {
    return false;
  }
  return event.code === 'KeyS' || event.key.toLowerCase() === 's';
}

function resolveToolbarBadgeColors(
  isAlert: boolean,
  isPaused: boolean,
): { backgroundColor: string; color: string } {
  if (isAlert) {
    return { backgroundColor: 'var(--warning-bg)', color: 'var(--warning-text)' };
  }
  if (isPaused) {
    return { backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' };
  }
  return { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' };
}

export function resolveSmartCaptureStatusText(
  status: SmartCaptureStatusSnapshot,
  snapping: boolean,
): string {
  if (snapping || status.capturing) {
    return 'Capturing screen...';
  }
  if (status.displaySurface === 'monitor' || status.mode === 'monitor_manual_only') {
    return 'Full screen shared: use Snap Now to capture';
  }
  if (status.paused) {
    return 'Capture paused';
  }
  if (status.mode === 'paused') {
    return status.statusMessage.trim() || 'Waiting for shared presentation';
  }
  if (status.mode === 'circuit_open') {
    return 'Screen capture paused briefly';
  }
  if (status.capturedCount > 0) {
    return `${status.capturedCount} captured`;
  }
  return 'Screen capture active';
}

export function SmartCaptureToolbarButton({
  status,
  pipelineWired = false,
  onSnapNow,
  onTogglePause,
}: SmartCaptureToolbarButtonProps) {
  const [snapping, setSnapping] = useState(false);

  const isMonitorOnly =
    status.displaySurface === 'monitor' || status.mode === 'monitor_manual_only';
  const isUserPaused = status.paused;
  const isAutoSuppressed = !status.paused && status.mode === 'paused';
  const isPausedVisual = isUserPaused || isAutoSuppressed;
  const isCircuitOpen = status.mode === 'circuit_open';
  const isBusy = snapping || status.capturing;
  const statusText = resolveSmartCaptureStatusText(status, snapping);

  const handleSnapClick = useCallback(async () => {
    if (isBusy) return;
    setSnapping(true);
    try {
      await onSnapNow();
    } finally {
      setSnapping(false);
    }
  }, [isBusy, onSnapNow]);

  const isAlert = isMonitorOnly || isCircuitOpen;
  const badgeStyle = resolveToolbarBadgeColors(isAlert, isPausedVisual);
  const pauseAriaLabel = isUserPaused ? 'Resume auto-capture' : 'Pause auto-capture';
  const pauseIconName = isUserPaused ? 'play' : 'pause';
  const pauseButtonLabel = isUserPaused ? 'Resume capture' : 'Pause capture';
  const showPauseControl = !isMonitorOnly && !isAutoSuppressed && Boolean(onTogglePause);

  return (
    <section
      aria-label="Screen capture controls"
      data-smart-capture-toolbar="true"
      data-smart-capture-mode={status.mode}
      data-smart-capture-surface={status.displaySurface}
      data-smart-capture-wired={pipelineWired ? 'true' : 'false'}
      className="w-full shrink-0 overflow-hidden pt-2 pb-1 [scrollbar-gutter:stable_both-edges]"
    >
      <div className="mx-auto w-full max-w-[72ch] px-5 min-[960px]:max-w-[760px] min-[960px]:px-10">
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-1.5"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span
              role="status"
              aria-live="polite"
              className="inline-flex min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium"
              style={badgeStyle}
            >
              <Icon
                name={isAlert ? 'alert-triangle' : 'monitor'}
                size={14}
                className="shrink-0"
              />
              <span className="truncate">{statusText}</span>
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {showPauseControl && onTogglePause ? (
              <CustomButton
                variant="ghost"
                size="sm"
                visualSize="sm"
                aria-label={pauseAriaLabel}
                aria-pressed={isUserPaused}
                onClick={() => onTogglePause(!isUserPaused)}
              >
                <Icon name={pauseIconName} size={14} />
                <span>{pauseButtonLabel}</span>
              </CustomButton>
            ) : null}

            <Tooltip content="Capture current slide (Alt+S)" placement="bottom">
              <CustomButton
                variant="secondary"
                size="sm"
                visualSize="sm"
                aria-label="Snap Now"
                aria-keyshortcuts="Alt+S"
                loading={isBusy}
                disabled={isBusy}
                onClick={() => void handleSnapClick()}
              >
                <Icon name="monitor" size={15} />
                <span>{isBusy ? 'Snapping...' : 'Snap Now'}</span>
              </CustomButton>
            </Tooltip>
          </div>
        </div>
      </div>
    </section>
  );
}
