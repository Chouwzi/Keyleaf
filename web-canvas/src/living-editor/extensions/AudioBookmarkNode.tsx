import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { createContext, useContext } from 'react';
import { useI18n, type TranslationKey } from '../../i18n';
import {
  isConfigRecoveryFailure,
  type AudioRecoveryFailureCategory,
  type AudioRecoveryView,
  type OutageFoldEntry,
  type OutageFoldGroup,
} from '../../shared/audioRecoveryTypes';
import { Icon } from '../../ui-primitives';
import { formatTimestampMs } from '../types';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';
import { useEditorPlayback } from './useEditorPlayback';

export interface EditorRecoveryContextValue {
  readonly recoveryByBlockId: Readonly<Record<string, AudioRecoveryView>>;
  readonly foldMap: ReadonlyMap<string, OutageFoldEntry>;
  readonly expandedGroupIds: ReadonlySet<string>;
  readonly onToggleGroupExpanded?: (groupId: string) => void;
  readonly onRetryClip?: (blockId: string) => void;
  readonly onRetryLectureClips?: () => void;
  readonly onDismissClip?: (blockId: string) => void;
  readonly onOpenSettings?: () => void;
}

const EMPTY_FOLD_MAP: ReadonlyMap<string, OutageFoldEntry> = new Map();
const EMPTY_EXPANDED_SET: ReadonlySet<string> = new Set();

export const DEFAULT_EDITOR_RECOVERY_CONTEXT: EditorRecoveryContextValue = {
  recoveryByBlockId: {},
  foldMap: EMPTY_FOLD_MAP,
  expandedGroupIds: EMPTY_EXPANDED_SET,
};

export const EditorRecoveryContext = createContext<EditorRecoveryContextValue>(
  DEFAULT_EDITOR_RECOVERY_CONTEXT,
);

export function useEditorRecovery(): EditorRecoveryContextValue {
  return useContext(EditorRecoveryContext);
}

const LEGACY_AUDIO_CLIP_RE =
  /^(?:Saved )?audio clip(?:\s*(?:\(tap timestamp[^)]*\)|[·-]\s*\d{1,2}:\d{2}(?::\d{2})?))?$/i;

export function resolveBookmarkDisplayLabel(rawNote: string, defaultLabel: string): string {
  const cleaned = rawNote.trim().replaceAll('—', ' - ').replace(/\s+/g, ' ').trim();
  if (!cleaned || LEGACY_AUDIO_CLIP_RE.test(cleaned)) {
    return defaultLabel;
  }
  return cleaned;
}

function failureReasonKey(category: AudioRecoveryFailureCategory): TranslationKey {
  switch (category) {
    case 'rate_limited':
      return 'audioRecovery.reasonBusy';
    case 'service_overloaded':
      return 'audioRecovery.reasonTemporary';
    case 'auth_config':
      return 'audioRecovery.reasonAccessKey';
    case 'quota_exhausted':
      return 'audioRecovery.reasonUsageLimit';
    case 'bad_request':
      return 'audioRecovery.reasonCouldNotRead';
    case 'network':
      return 'audioRecovery.reasonConnection';
  }
}

function resolveRecoverySurfaceStyle(view: AudioRecoveryView): {
  bg: string;
  border: string;
  statusColor: string;
} {
  if (view.state === 'retrying') {
    return {
      bg: 'var(--accent-soft)',
      border: 'var(--accent-surface-border)',
      statusColor: 'var(--accent-text)',
    };
  }
  if (view.state === 'needs_attention' && isConfigRecoveryFailure(view)) {
    return {
      bg: 'var(--danger-soft)',
      border: 'rgba(220, 38, 38, 0.28)',
      statusColor: 'var(--danger-text)',
    };
  }
  if (view.state === 'audio_unavailable') {
    return {
      bg: 'var(--bg-subtle)',
      border: 'var(--border-hairline)',
      statusColor: 'var(--text-secondary)',
    };
  }
  return {
    bg: 'var(--warning-bg)',
    border: 'var(--warning-surface-border)',
    statusColor: 'var(--warning-text)',
  };
}

function resolveOutageStatusIcon(anyRetrying: boolean, allAuthBlocked: boolean): 'refresh-cw' | 'alert-triangle' | 'clock' {
  if (anyRetrying) return 'refresh-cw';
  if (allAuthBlocked) return 'alert-triangle';
  return 'clock';
}

function OutageFoldGroupCard({
  group,
  onRetryAll,
  onOpenSettings,
  onToggleExpand,
}: Readonly<{
  group: OutageFoldGroup;
  onRetryAll?: () => void;
  onOpenSettings?: () => void;
  onToggleExpand?: () => void;
}>) {
  const { t } = useI18n();
  const range = `${formatTimestampMs(group.startMs)} – ${formatTimestampMs(group.endMs)}`;

  let surface = {
    bg: 'var(--warning-bg)',
    border: 'var(--warning-surface-border)',
    accentText: 'var(--warning-text)',
  };
  if (group.anyRetrying) {
    surface = {
      bg: 'var(--accent-soft)',
      border: 'var(--accent-surface-border)',
      accentText: 'var(--accent-text)',
    };
  } else if (group.allAuthBlocked) {
    surface = {
      bg: 'var(--danger-soft)',
      border: 'rgba(220, 38, 38, 0.28)',
      accentText: 'var(--danger-text)',
    };
  }

  const titleText = t('audioRecovery.outageGroupTitle', {
    count: group.count,
    range,
  });
  let sublineText = t('audioRecovery.outageGroupAutoHint');
  if (group.anyRetrying) {
    sublineText = t('audioRecovery.retryingSubline');
  } else if (group.allAuthBlocked) {
    sublineText = t('audioRecovery.authActionHint');
  }

  return (
    <div
      role="group"
      aria-label={titleText}
      data-testid="audio-outage-group"
      data-group-id={group.groupId}
      className="flex flex-col gap-2.5 rounded-xl px-3.5 py-2.5 transition-colors duration-150 sm:flex-row sm:items-center sm:justify-between"
      style={{
        backgroundColor: surface.bg,
        border: `1px solid ${surface.border}`,
        color: 'var(--text-primary)',
      }}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span
          aria-hidden="true"
          className="mt-0.5 inline-flex size-[24px] shrink-0 items-center justify-center rounded-full"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: `1px solid ${surface.border}`,
            color: surface.accentText,
          }}
        >
          <Icon
            name={resolveOutageStatusIcon(group.anyRetrying, group.allAuthBlocked)}
            size={12}
            className={group.anyRetrying ? 'animate-spin motion-reduce:animate-none' : undefined}
          />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-medium leading-[1.35]" style={{ color: 'var(--text-primary)' }}>
            {titleText}
          </div>
          <div className="mt-0.5 text-[12px] leading-[1.4]" style={{ color: surface.accentText }}>
            {sublineText}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 sm:justify-start">
        {group.allAuthBlocked ? (
          onOpenSettings ? (
            <button
              type="button"
              data-testid="audio-outage-settings-btn"
              onClick={onOpenSettings}
              className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] cursor-pointer items-center justify-center border-0 bg-transparent px-0.5"
            >
              <span
                className="inline-flex h-[32px] items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 text-[12.5px] font-medium transition-colors duration-150 group-hover:bg-[var(--accent-hover)]"
                style={{
                  color: 'var(--on-accent)',
                }}
              >
                <Icon name="settings" size={13} />
                <span>{t('audioRecovery.settings')}</span>
              </span>
            </button>
          ) : null
        ) : onRetryAll ? (
          <button
            type="button"
            disabled={group.anyRetrying}
            data-testid="audio-outage-retry-all-btn"
            onClick={onRetryAll}
            className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] cursor-pointer items-center justify-center border-0 bg-transparent px-0.5 disabled:cursor-default disabled:opacity-65"
          >
            <span
              className="inline-flex h-[32px] items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-strong)',
                color: 'var(--text-primary)',
              }}
            >
              <Icon
                name={group.anyRetrying ? 'refresh-cw' : 'rotate-cw'}
                size={12}
                className={group.anyRetrying ? 'animate-spin motion-reduce:animate-none' : undefined}
              />
              <span>
                {group.anyRetrying ? t('audioRecovery.retryingAction') : t('audioRecovery.retryAll')}
              </span>
            </span>
          </button>
        ) : null}

        {onToggleExpand ? (
          <button
            type="button"
            aria-expanded={false}
            data-testid="audio-outage-expand-btn"
            onClick={onToggleExpand}
            className="kl-hit-target-btn group -my-1.5 inline-flex min-h-[44px] cursor-pointer items-center justify-center border-0 bg-transparent px-0.5"
          >
            <span
              className="inline-flex h-[32px] items-center gap-1 rounded-full px-2.5 text-[12.5px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
              style={{
                color: surface.accentText,
              }}
            >
              <span>{t('audioRecovery.details')}</span>
              <Icon name="chevron-down" size={13} />
            </span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface AudioBookmarkNodeOptions {
  onSeekAudio: (audioStartMs: number) => void;
  onSeekTimestamp: (audioStartMs: number) => void;
  onToggleBookmarkPlayback?: (blockId: string, audioStartMs: number, isClipPlaying: boolean) => void;
}

function AudioBookmarkView({ node, extension }: NodeViewProps) {
  const { t } = useI18n();
  const playback = useEditorPlayback();
  const recovery = useEditorRecovery();
  const blockId = String(node.attrs.blockId ?? '');
  const audioStartMs = Number(node.attrs.audioStartMs ?? 0);
  const status = String(node.attrs.status ?? 'stable');
  const displayLabel = resolveBookmarkDisplayLabel(
    String(node.attrs.note ?? ''),
    t('audioBookmark.clip'),
  );
  const opts = extension.options as AudioBookmarkNodeOptions;
  const formattedTs = formatTimestampMs(audioStartMs);

  const recoveryView = blockId ? recovery.recoveryByBlockId[blockId] : undefined;
  const foldEntry = blockId ? recovery.foldMap.get(blockId) : undefined;

  const isInPlaybackWindow = Boolean(blockId && playback.activeBlockIds.has(blockId));
  const isActivatedClip = Boolean(
    blockId &&
      playback.activatedBookmarkId === blockId &&
      (isInPlaybackWindow || playback.activeBlockIds.size === 0),
  );
  const isClipPlaying = playback.isPlaying && (isInPlaybackWindow || isActivatedClip);
  const isHighlighted = isClipPlaying || isInPlaybackWindow;

  const handleClipClick = () => {
    if (opts.onToggleBookmarkPlayback) {
      opts.onToggleBookmarkPlayback(blockId, audioStartMs, isClipPlaying);
    } else {
      opts.onSeekAudio(audioStartMs);
    }
  };

  // Folded follower clips remain mounted in ProseMirror doc while hidden under lead card
  if (foldEntry?.role === 'follower' && !recovery.expandedGroupIds.has(foldEntry.groupId)) {
    return (
      <NodeViewWrapper
        as="div"
        className="vn-block hidden"
        style={{ display: 'none' }}
        data-block-id={blockId}
        data-block-kind="audio-bookmark"
        data-block-status={status}
        data-audio-start-ms={String(audioStartMs)}
        data-outage-folded="true"
        aria-hidden="true"
      />
    );
  }

  // Collapsed outage group lead card (>= 3 consecutive recoverable clips)
  if (foldEntry?.role === 'lead' && !recovery.expandedGroupIds.has(foldEntry.group.groupId)) {
    return (
      <NodeViewWrapper
        as="div"
        className="vn-block"
        data-block-id={blockId}
        data-block-kind="audio-bookmark"
        data-block-status={status}
        data-audio-start-ms={String(audioStartMs)}
        data-outage-group-lead="true"
      >
        <div className="vn-block-content">
          <OutageFoldGroupCard
            group={foldEntry.group}
            onRetryAll={recovery.onRetryLectureClips}
            onOpenSettings={recovery.onOpenSettings}
            onToggleExpand={() => recovery.onToggleGroupExpanded?.(foldEntry.group.groupId)}
          />
        </div>

        <button
          type="button"
          contentEditable={false}
          className="vn-ts-chip"
          aria-label={`Play audio from ${formattedTs}`}
          onClick={() => opts.onSeekTimestamp(audioStartMs)}
        >
          {formattedTs}
        </button>
      </NodeViewWrapper>
    );
  }

  // Normal saved audio bookmark (no recovery record): unchanged clean capsule
  if (!recoveryView) {
    return (
      <NodeViewWrapper
        as="div"
        className="vn-block"
        data-block-id={blockId}
        data-block-kind="audio-bookmark"
        data-block-status={status}
        data-audio-start-ms={String(audioStartMs)}
      >
        <div className="vn-block-content">
          <button
            type="button"
            data-bookmark-playing={isClipPlaying ? 'true' : 'false'}
            aria-pressed={isClipPlaying}
            aria-label={isClipPlaying ? t('audioBookmark.pauseClip') : undefined}
            onClick={handleClipClick}
            className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: isHighlighted ? 'var(--accent-soft)' : 'var(--bg-subtle)',
              border: `1px solid ${isHighlighted ? 'var(--accent-surface-border)' : 'var(--border-hairline)'}`,
              color: 'var(--text-primary)',
            }}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden="true"
                className="inline-flex size-[24px] shrink-0 items-center justify-center rounded-full transition-colors duration-150"
                style={{
                  backgroundColor: isClipPlaying ? 'var(--accent)' : 'var(--accent-soft)',
                  color: isClipPlaying ? 'var(--on-accent)' : 'var(--accent-text)',
                }}
              >
                <Icon name={isClipPlaying ? 'pause' : 'play'} size={11} />
              </span>
              <span className="min-w-0 truncate text-[13.5px] font-medium">
                {displayLabel}
              </span>
            </span>
            <span
              className="shrink-0 font-mono text-[12px] font-medium tabular-nums"
              style={{ color: isHighlighted ? 'var(--accent-text)' : 'var(--text-secondary)' }}
            >
              {formattedTs}
            </span>
          </button>
        </div>

        <button
          type="button"
          contentEditable={false}
          className="vn-ts-chip"
          aria-label={`Play audio from ${formattedTs}`}
          onClick={() => opts.onSeekTimestamp(audioStartMs)}
        >
          {formattedTs}
        </button>
      </NodeViewWrapper>
    );
  }

  // Recoverable / failed audio clip card (<div role="group"> with sibling interactive buttons)
  const surface = resolveRecoverySurfaceStyle(recoveryView);
  const isConfigBlocked =
    recoveryView.state === 'needs_attention' && isConfigRecoveryFailure(recoveryView);
  const isRetrying = recoveryView.state === 'retrying';
  const isUnavailable = recoveryView.state === 'audio_unavailable';
  const showDismiss =
    (recoveryView.state === 'needs_attention' || isUnavailable) && Boolean(recovery.onDismissClip);
  const reasonLabel = t(failureReasonKey(recoveryView.failureCategory));

  let sublineText: string;
  let statusIcon: 'clock' | 'refresh-cw' | 'alert-triangle' | 'info';
  if (recoveryView.state === 'queued') {
    statusIcon = 'clock';
    sublineText = `${t('audioRecovery.waitingStatus')} · ${reasonLabel}`;
  } else if (isRetrying) {
    statusIcon = 'refresh-cw';
    sublineText = t('audioRecovery.retryingSubline');
  } else if (recoveryView.state === 'needs_attention') {
    statusIcon = 'alert-triangle';
    sublineText = `${t('audioRecovery.needsAttentionStatus')} · ${reasonLabel}`;
  } else {
    statusIcon = 'info';
    sublineText = t('audioRecovery.audioUnavailableStatus');
  }

  const showExpandedGroupBar =
    foldEntry?.role === 'lead' && recovery.expandedGroupIds.has(foldEntry.group.groupId);

  return (
    <NodeViewWrapper
      as="div"
      className="vn-block"
      data-block-id={blockId}
      data-block-kind="audio-bookmark"
      data-block-status={status}
      data-audio-start-ms={String(audioStartMs)}
      data-recovery-state={recoveryView.state}
    >
      <div className="vn-block-content flex flex-col gap-1.5">
        {showExpandedGroupBar ? (
          <div className="flex items-center justify-between gap-2 px-1">
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('audioRecovery.outageGroupTitle', {
                count: foldEntry.group.count,
                range: `${formatTimestampMs(foldEntry.group.startMs)} – ${formatTimestampMs(foldEntry.group.endMs)}`,
              })}
            </span>
            <button
              type="button"
              aria-expanded={true}
              data-testid="audio-outage-collapse-btn"
              onClick={() => recovery.onToggleGroupExpanded?.(foldEntry.group.groupId)}
              className="kl-hit-target-btn group -my-2 inline-flex min-h-[44px] cursor-pointer items-center justify-center border-0 bg-transparent px-1"
            >
              <span
                className="inline-flex h-[28px] items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span>{t('audioRecovery.collapseGroup')}</span>
                <Icon name="chevron-down" size={12} className="rotate-180" />
              </span>
            </button>
          </div>
        ) : null}

        <div
          role="group"
          aria-label={`${displayLabel} ${formattedTs}`}
          data-testid="audio-recovery-card"
          data-recovery-state={recoveryView.state}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-1.5 transition-colors duration-150"
          style={{
            backgroundColor: isHighlighted ? 'var(--accent-soft)' : surface.bg,
            border: `1px solid ${isHighlighted ? 'var(--accent-surface-border)' : surface.border}`,
            color: 'var(--text-primary)',
          }}
        >
          <button
            type="button"
            data-testid="audio-clip-play-btn"
            data-bookmark-playing={isClipPlaying ? 'true' : 'false'}
            aria-pressed={isClipPlaying}
            aria-label={
              isClipPlaying
                ? t('audioBookmark.pauseClip')
                : `${displayLabel} ${formattedTs}`
            }
            onClick={handleClipClick}
            className="kl-hit-target-btn group flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center gap-2.5 border-0 bg-transparent p-0 text-left"
          >
            <span
              aria-hidden="true"
              className="inline-flex size-[26px] shrink-0 items-center justify-center rounded-full transition-colors duration-150"
              style={{
                backgroundColor: isClipPlaying ? 'var(--accent)' : 'var(--bg-elevated)',
                border: isClipPlaying ? 'none' : `1px solid ${surface.border}`,
                color: isClipPlaying ? 'var(--on-accent)' : 'var(--accent-text)',
              }}
            >
              <Icon name={isClipPlaying ? 'pause' : 'play'} size={11} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex items-center gap-2">
                <span className="min-w-0 truncate text-[13.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                  {displayLabel}
                </span>
                <span
                  className="shrink-0 font-mono text-[12px] font-medium tabular-nums"
                  style={{ color: isHighlighted ? 'var(--accent-text)' : 'var(--text-secondary)' }}
                >
                  {formattedTs}
                </span>
              </span>
              <span
                className="mt-0.5 flex items-center gap-1.5 text-[12px] leading-[1.35]"
                style={{ color: surface.statusColor }}
              >
                <Icon
                  name={statusIcon}
                  size={12}
                  className={isRetrying ? 'shrink-0 animate-spin motion-reduce:animate-none' : 'shrink-0'}
                />
                <span className="min-w-0 truncate">{sublineText}</span>
              </span>
            </span>
          </button>

          <div className="flex shrink-0 items-center gap-1">
            {isRetrying ? (
              <span
                data-testid="audio-clip-retrying-badge"
                className="inline-flex min-h-[32px] items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--accent-surface-border)',
                  color: 'var(--accent-text)',
                }}
              >
                <Icon name="refresh-cw" size={12} className="animate-spin motion-reduce:animate-none" />
                <span>{t('audioRecovery.retryingAction')}</span>
              </span>
            ) : isConfigBlocked ? (
              recovery.onOpenSettings ? (
                <button
                  type="button"
                  data-testid="audio-clip-settings-btn"
                  onClick={recovery.onOpenSettings}
                  className="kl-hit-target-btn group -my-1 inline-flex min-h-[44px] cursor-pointer items-center justify-center border-0 bg-transparent px-0.5"
                >
                  <span
                    className="inline-flex h-[32px] items-center gap-1.5 rounded-full bg-[var(--accent)] px-3 text-[12.5px] font-medium transition-colors duration-150 group-hover:bg-[var(--accent-hover)]"
                    style={{
                      color: 'var(--on-accent)',
                    }}
                  >
                    <Icon name="settings" size={13} />
                    <span>{t('audioRecovery.settings')}</span>
                  </span>
                </button>
              ) : null
            ) : !isUnavailable && recovery.onRetryClip ? (
              <button
                type="button"
                data-testid="audio-clip-retry-btn"
                onClick={() => recovery.onRetryClip?.(blockId)}
                className="kl-hit-target-btn group -my-1 inline-flex min-h-[44px] cursor-pointer items-center justify-center border-0 bg-transparent px-0.5"
              >
                <span
                  className="inline-flex h-[32px] items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-strong)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <Icon name="rotate-cw" size={12} />
                  <span>{t('audioRecovery.retry')}</span>
                </span>
              </button>
            ) : null}

            {showDismiss ? (
              <button
                type="button"
                data-testid="audio-clip-dismiss-btn"
                aria-label={t('audioRecovery.dismissClip')}
                onClick={() => recovery.onDismissClip?.(blockId)}
                className="kl-hit-target-btn group -my-1 -mr-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              >
                <span
                  className="inline-flex size-[28px] items-center justify-center rounded-full transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <Icon name="x" size={14} />
                </span>
              </button>
            ) : null}
          </div>
        </div>
      </div>

      <button
        type="button"
        contentEditable={false}
        className="vn-ts-chip"
        aria-label={`Play audio from ${formattedTs}`}
        onClick={() => opts.onSeekTimestamp(audioStartMs)}
      >
        {formattedTs}
      </button>
    </NodeViewWrapper>
  );
}

export const AudioBookmarkNode = Node.create<AudioBookmarkNodeOptions>({
  name: 'audioBookmark',
  group: 'block',
  atom: true,

  addOptions() {
    return {
      onSeekAudio: () => {},
      onSeekTimestamp: () => {},
      onToggleBookmarkPlayback: undefined,
    };
  },

  addAttributes() {
    return {
      note: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-note') ?? '',
        renderHTML: (attrs) => ({ 'data-note': String(attrs.note ?? '') }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-audio-bookmark]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-audio-bookmark': 'true' })];
  },

  addNodeView() {
    return createBlockIdGuardedNodeView(AudioBookmarkView, {
      stopEvent: stopInteractiveNodeViewEvent,
    });
  },
});
