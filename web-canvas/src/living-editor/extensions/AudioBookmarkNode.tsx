import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { useI18n } from '../../i18n';
import { Icon } from '../../ui-primitives';
import { formatTimestampMs } from '../types';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';
import { useEditorPlayback } from './useEditorPlayback';

const LEGACY_AUDIO_CLIP_RE =
  /^(?:Saved )?audio clip(?:\s*(?:\(tap timestamp[^)]*\)|[·-]\s*\d{1,2}:\d{2}(?::\d{2})?))?$/i;

export function resolveBookmarkDisplayLabel(rawNote: string, defaultLabel: string): string {
  const cleaned = rawNote.trim().replaceAll('—', ' - ').replace(/\s+/g, ' ').trim();
  if (!cleaned || LEGACY_AUDIO_CLIP_RE.test(cleaned)) {
    return defaultLabel;
  }
  return cleaned;
}

export interface AudioBookmarkNodeOptions {
  onSeekAudio: (audioStartMs: number) => void;
  onSeekTimestamp: (audioStartMs: number) => void;
  onToggleBookmarkPlayback?: (blockId: string, audioStartMs: number, isClipPlaying: boolean) => void;
}

function AudioBookmarkView({ node, extension }: NodeViewProps) {
  const { t } = useI18n();
  const playback = useEditorPlayback();
  const blockId = String(node.attrs.blockId ?? '');
  const audioStartMs = Number(node.attrs.audioStartMs ?? 0);
  const status = String(node.attrs.status ?? 'stable');
  const displayLabel = resolveBookmarkDisplayLabel(
    String(node.attrs.note ?? ''),
    t('audioBookmark.clip'),
  );
  const opts = extension.options as AudioBookmarkNodeOptions;
  const formattedTs = formatTimestampMs(audioStartMs);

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
          className="inline-flex min-h-[44px] max-w-full cursor-pointer items-center gap-2 rounded-full px-3 py-1.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)]"
          style={{
            backgroundColor: isHighlighted ? 'var(--accent-soft)' : 'var(--bg-subtle)',
            border: `1px solid ${isHighlighted ? 'var(--accent-surface-border)' : 'var(--border-hairline)'}`,
            color: 'var(--text-primary)',
          }}
        >
          <span
            aria-hidden="true"
            className="inline-flex size-[22px] shrink-0 items-center justify-center rounded-full transition-colors duration-150"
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
          <span
            aria-hidden="true"
            className="h-3.5 w-px shrink-0 bg-[var(--border-hairline)]"
          />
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
