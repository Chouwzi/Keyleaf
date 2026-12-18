import type { RefinementStatus } from '../bridge-client/transport';
import { Icon } from '../ui-primitives';

export type RefinementStatusBannerProps = Readonly<{
  status: RefinementStatus;
  activeLectureId: string | null;
  stackedBelowCapture?: boolean;
}>;

export function RefinementStatusBanner({
  status,
  activeLectureId,
  stackedBelowCapture = false,
}: RefinementStatusBannerProps) {
  if (status.phase === 'idle') return null;
  if (status.lectureId !== null && status.lectureId !== activeLectureId) {
    return null;
  }

  const isCompleted = status.phase === 'completed';
  const isDeterminate = status.phase === 'deep_review' || isCompleted;
  const clampedScale = Math.min(1, Math.max(0.08, status.progress / 100));

  return (
    <div
      data-testid="refinement-status-banner-shell"
      className={`w-full shrink-0 overflow-hidden ${
        stackedBelowCapture ? 'pt-1 pb-1' : 'pt-2 pb-1'
      } [scrollbar-gutter:stable_both-edges]`}
    >
      <div className="mx-auto w-full max-w-[72ch] px-5 min-[960px]:max-w-[760px] min-[960px]:px-10">
        <div
          role="status"
          aria-live="polite"
          data-testid="refinement-status-banner"
          data-phase={status.phase}
          className="relative flex w-full items-center justify-between gap-3 overflow-hidden rounded-xl px-3 py-2"
          style={{
            backgroundColor: isCompleted ? 'var(--callout-tip-bg)' : 'var(--accent-soft)',
            border: `1px solid ${isCompleted ? 'var(--callout-tip-border)' : 'var(--border-hairline)'}`,
          }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden="true"
              className={`inline-flex size-6 shrink-0 items-center justify-center rounded-full ${
                isCompleted ? '' : 'vn-refine-pulse'
              }`}
              style={{
                backgroundColor: 'var(--bg-elevated)',
                color: isCompleted ? 'var(--success-text)' : 'var(--accent-text)',
              }}
            >
              <Icon name={isCompleted ? 'check' : 'sparkles'} size={14} />
            </span>

            <span
              className="truncate text-[13px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {status.label}
            </span>
          </div>

          {status.phase === 'deep_review' ? (
            <span
              className="shrink-0 font-mono text-[12px] font-medium tabular-nums"
              style={{ color: 'var(--accent-text)' }}
            >
              {Math.round(status.progress)}%
            </span>
          ) : null}

          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden"
            style={{ backgroundColor: 'var(--border-hairline)' }}
          >
            <div
              className={`h-full w-full origin-left ${
                isDeterminate ? 'transition-transform duration-200 ease-out' : 'vn-refine-bar'
              }`}
              style={{
                backgroundColor: isCompleted ? 'var(--success)' : 'var(--accent)',
                transform: isDeterminate ? `scaleX(${isCompleted ? 1 : clampedScale})` : undefined,
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
