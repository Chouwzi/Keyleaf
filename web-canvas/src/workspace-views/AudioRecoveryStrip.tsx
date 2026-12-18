import { useI18n } from '../i18n';
import {
  isActionableRecoveryState,
  isConfigRecoveryFailure,
  type AudioRecoveryBatchProgress,
  type AudioRecoveryView,
} from '../shared/audioRecoveryTypes';
import { Icon } from '../ui-primitives';

function formatClipRange(startMs: number, endMs: number): string {
  const fmt = (ms: number) => {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const mm = String(mins).padStart(2, '0');
    const ss = String(secs).padStart(2, '0');
    return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
  };
  const startStr = fmt(startMs);
  const endStr = fmt(Math.max(startMs, endMs));
  return startStr === endStr ? startStr : `${startStr}–${endStr}`;
}

function summarizeLectureClips(
  lectureId: string,
  byBlockId: Readonly<Record<string, AudioRecoveryView>>,
): {
  pendingClips: AudioRecoveryView[];
  anyRetrying: boolean;
  hasNeedsAttention: boolean;
  allAuthBlocked: boolean;
  firstClipId: string | null;
} {
  const pendingClips = Object.values(byBlockId)
    .filter((v) => v.lectureId === lectureId && isActionableRecoveryState(v.state))
    .sort((a, b) => a.startMs - b.startMs);

  const anyRetrying = pendingClips.some((c) => c.state === 'retrying');
  const hasNeedsAttention = pendingClips.some((c) => c.state === 'needs_attention');
  const allAuthBlocked =
    pendingClips.length > 0 && pendingClips.every((c) => isConfigRecoveryFailure(c));

  return {
    pendingClips,
    anyRetrying,
    hasNeedsAttention,
    allAuthBlocked,
    firstClipId: pendingClips[0]?.bookmarkBlockId ?? null,
  };
}

function resolveRecoveryStripIcon(isWorking: boolean, allAuthBlocked: boolean): 'refresh-cw' | 'alert-triangle' | 'clock' {
  if (isWorking) return 'refresh-cw';
  if (allAuthBlocked) return 'alert-triangle';
  return 'clock';
}

function resolveRecoveryStripLabel(
  isWorking: boolean,
  pendingCount: number,
  currentStep: number,
  totalCount: number,
  t: (key: 'audioRecovery.progressStatus' | 'audioRecovery.pendingSingle' | 'audioRecovery.pendingMultiple', vars?: Record<string, string | number>) => string,
): string {
  if (isWorking) return t('audioRecovery.progressStatus', { current: currentStep, total: totalCount });
  if (pendingCount === 1) return t('audioRecovery.pendingSingle');
  return t('audioRecovery.pendingMultiple', { count: pendingCount });
}

export interface StudioRailAudioRecoveryRowProps {
  lectureId: string;
  recoveryByBlockId: Readonly<Record<string, AudioRecoveryView>>;
  batch: AudioRecoveryBatchProgress | null;
  onRetryAll: (lectureId: string) => void;
  onPauseBatch?: () => void;
  onOpenSettings: () => void;
}

export function StudioRailAudioRecoveryRow({
  lectureId,
  recoveryByBlockId,
  batch,
  onRetryAll,
  onPauseBatch,
  onOpenSettings,
}: StudioRailAudioRecoveryRowProps) {
  const { t } = useI18n();
  const { pendingClips, anyRetrying, allAuthBlocked } = summarizeLectureClips(
    lectureId,
    recoveryByBlockId,
  );

  if (pendingClips.length === 0) return null;

  const activeForLecture = Boolean(batch?.active && batch.lectureId === lectureId);
  const totalCount = activeForLecture ? Math.max(1, batch!.totalCount) : pendingClips.length;
  const currentStep = activeForLecture
    ? Math.min(totalCount, batch!.completedCount + 1)
    : 1;
  const progressPercent = activeForLecture
    ? Math.min(100, Math.round((batch!.completedCount / totalCount) * 100))
    : 0;

  const isWorking = activeForLecture || anyRetrying;
  let surface = {
    bg: 'var(--warning-bg)',
    border: 'var(--warning-surface-border)',
    text: 'var(--warning-text)',
  };
  if (isWorking) {
    surface = {
      bg: 'var(--accent-soft)',
      border: 'var(--accent-surface-border)',
      text: 'var(--accent-text)',
    };
  } else if (allAuthBlocked) {
    surface = {
      bg: 'var(--danger-soft)',
      border: 'rgba(220, 38, 38, 0.28)',
      text: 'var(--danger-text)',
    };
  }

  const label = resolveRecoveryStripLabel(isWorking, pendingClips.length, currentStep, totalCount, t);

  return (
    <div
      role="status"
      data-testid="studio-rail-audio-recovery-row"
      className="flex flex-col gap-1.5 rounded-[12px] px-3 py-2"
      style={{
        backgroundColor: surface.bg,
        border: `1px solid ${surface.border}`,
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span
          className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium leading-[1.35]"
          style={{ color: surface.text }}
        >
          <Icon
            name={resolveRecoveryStripIcon(isWorking, allAuthBlocked)}
            size={13}
            className={isWorking ? 'shrink-0 animate-spin motion-reduce:animate-none' : 'shrink-0'}
          />
          <span className="min-w-0 break-words">{label}</span>
        </span>

        {activeForLecture && onPauseBatch ? (
          <button
            type="button"
            data-testid="studio-rail-recovery-pause-btn"
            onClick={onPauseBatch}
            className="kl-hit-target-btn group -my-2 -mr-1 inline-flex min-h-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent px-1"
          >
            <span
              className="inline-flex h-[28px] items-center rounded-full px-2.5 text-[11.5px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-strong)',
                color: 'var(--text-primary)',
              }}
            >
              {t('audioRecovery.pauseAction')}
            </span>
          </button>
        ) : allAuthBlocked ? (
          <button
            type="button"
            data-testid="studio-rail-recovery-settings-btn"
            onClick={onOpenSettings}
            className="kl-hit-target-btn group -my-2 -mr-1 inline-flex min-h-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent px-1"
          >
            <span
              className="inline-flex h-[28px] items-center gap-1 rounded-full bg-[var(--accent)] px-2.5 text-[11.5px] font-medium transition-colors duration-150 group-hover:bg-[var(--accent-hover)]"
              style={{
                color: 'var(--on-accent)',
              }}
            >
              <Icon name="settings" size={12} />
              <span>{t('audioRecovery.settings')}</span>
            </span>
          </button>
        ) : (
          <button
            type="button"
            disabled={isWorking}
            data-testid="studio-rail-recovery-retry-all-btn"
            onClick={() => onRetryAll(lectureId)}
            className="kl-hit-target-btn group -my-2 -mr-1 inline-flex min-h-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent px-1 disabled:cursor-default disabled:opacity-60"
          >
            <span
              className="inline-flex h-[28px] items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-strong)',
                color: 'var(--text-primary)',
              }}
            >
              <Icon name="rotate-cw" size={11} />
              <span>{t('audioRecovery.retryAll')}</span>
            </span>
          </button>
        )}
      </div>

      {activeForLecture ? (
        <div
          aria-hidden="true"
          className="h-[2px] w-full overflow-hidden rounded-full"
          style={{ backgroundColor: 'var(--border-hairline)' }}
        >
          <div
            className="h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none"
            style={{
              width: `${Math.max(8, progressPercent)}%`,
              backgroundColor: 'var(--accent)',
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

export interface CanvasAudioRecoveryPillProps {
  lectureId: string;
  recoveryByBlockId: Readonly<Record<string, AudioRecoveryView>>;
  batch: AudioRecoveryBatchProgress | null;
  onRetryAll: (lectureId: string) => void;
  onJumpToBlock: (blockId: string) => void;
  onOpenSettings: () => void;
}

export function CanvasAudioRecoveryPill({
  lectureId,
  recoveryByBlockId,
  batch,
  onRetryAll,
  onJumpToBlock,
  onOpenSettings,
}: CanvasAudioRecoveryPillProps) {
  const { t } = useI18n();
  const { pendingClips, anyRetrying, hasNeedsAttention, allAuthBlocked, firstClipId } =
    summarizeLectureClips(lectureId, recoveryByBlockId);

  const activeForLecture = Boolean(batch?.active && batch.lectureId === lectureId);
  if (pendingClips.length === 0) return null;
  if (!hasNeedsAttention && !activeForLecture && pendingClips.length < 2) return null;

  const totalCount = activeForLecture ? Math.max(1, batch!.totalCount) : pendingClips.length;
  const currentStep = activeForLecture
    ? Math.min(totalCount, batch!.completedCount + 1)
    : 1;
  const isWorking = activeForLecture || anyRetrying;

  const label = resolveRecoveryStripLabel(isWorking, pendingClips.length, currentStep, totalCount, t);
  let pillToneColor = 'var(--warning-text)';
  if (isWorking) {
    pillToneColor = 'var(--accent-text)';
  } else if (allAuthBlocked) {
    pillToneColor = 'var(--danger-text)';
  }

  return (
    <div
      role="status"
      data-testid="canvas-audio-recovery-pill"
      className="kl-glass-surface mx-auto mb-2 flex max-w-[760px] flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-2xl px-3.5 py-1.5 sm:rounded-full sm:py-1"
    >
      <span
        className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium"
        style={{ color: pillToneColor }}
      >
        <Icon
          name={resolveRecoveryStripIcon(isWorking, allAuthBlocked)}
          size={13}
          className={isWorking ? 'shrink-0 animate-spin motion-reduce:animate-none' : 'shrink-0'}
        />
        <span className="min-w-0 break-words">{label}</span>
      </span>

      <div className="flex shrink-0 items-center gap-1">
        {allAuthBlocked ? (
          <button
            type="button"
            data-testid="canvas-recovery-settings-btn"
            onClick={onOpenSettings}
            className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] cursor-pointer items-center justify-center border-0 bg-transparent px-0.5"
          >
            <span
              className="inline-flex h-[28px] items-center gap-1 rounded-full bg-[var(--accent)] px-2.5 text-[12px] font-medium transition-colors duration-150 group-hover:bg-[var(--accent-hover)]"
              style={{
                color: 'var(--on-accent)',
              }}
            >
              <span>{t('audioRecovery.settings')}</span>
            </span>
          </button>
        ) : (
          <button
            type="button"
            disabled={isWorking}
            data-testid="canvas-recovery-retry-all-btn"
            onClick={() => onRetryAll(lectureId)}
            className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] cursor-pointer items-center justify-center border-0 bg-transparent px-0.5 disabled:opacity-60"
          >
            <span
              className="inline-flex h-[28px] items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-strong)',
                color: 'var(--text-primary)',
              }}
            >
              <span>{t('audioRecovery.retryAll')}</span>
            </span>
          </button>
        )}

        {firstClipId ? (
          <button
            type="button"
            data-testid="canvas-recovery-jump-btn"
            onClick={() => onJumpToBlock(firstClipId)}
            className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] cursor-pointer items-center justify-center border-0 bg-transparent px-0.5"
          >
            <span
              className="inline-flex h-[28px] items-center rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--accent-text)' }}
            >
              {t('audioRecovery.viewAction')}
            </span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface RecoveredNotesChipProps {
  startMs: number;
  endMs: number;
  targetBlockId: string;
  onView: (blockId: string) => void;
  onDismiss: () => void;
}

export function RecoveredNotesChip({
  startMs,
  endMs,
  targetBlockId,
  onView,
  onDismiss,
}: RecoveredNotesChipProps) {
  const { t } = useI18n();
  const range = formatClipRange(startMs, endMs);

  return (
    <div
      role="status"
      data-testid="recovered-notes-chip"
      className="kl-glass-surface inline-flex items-center gap-1 rounded-full py-0.5 pl-3 pr-1 shadow-[var(--shadow-popover)]"
    >
      <Icon name="check-circle" size={14} style={{ color: 'var(--success-text)' }} className="shrink-0" />
      <span className="text-[12.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
        {t('audioRecovery.recoveredNotesChip', { range })}
      </span>
      <button
        type="button"
        data-testid="recovered-notes-chip-view-btn"
        onClick={() => onView(targetBlockId)}
        className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] cursor-pointer items-center justify-center border-0 bg-transparent px-1"
      >
        <span
          className="inline-flex h-[28px] items-center rounded-full px-2.5 text-[12.5px] font-semibold transition-colors duration-150 group-hover:bg-[var(--accent-soft)]"
          style={{ color: 'var(--accent-text)' }}
        >
          {t('audioRecovery.viewAction')}
        </span>
      </button>
      <button
        type="button"
        data-testid="recovered-notes-chip-dismiss-btn"
        aria-label={t('common.close')}
        onClick={onDismiss}
        className="kl-hit-target-btn group -my-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
      >
        <span
          className="inline-flex size-[26px] items-center justify-center rounded-full transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-secondary)' }}
        >
          <Icon name="x" size={13} />
        </span>
      </button>
    </div>
  );
}
