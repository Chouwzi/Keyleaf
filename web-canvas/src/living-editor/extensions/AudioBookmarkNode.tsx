import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { useI18n } from '../../i18n';
import { Icon } from '../../ui-primitives';
import { formatTimestampMs } from '../types';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';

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
}

function AudioBookmarkView({ node, extension }: NodeViewProps) {
  const { t } = useI18n();
  const blockId = String(node.attrs.blockId ?? '');
  const audioStartMs = Number(node.attrs.audioStartMs ?? 0);
  const status = String(node.attrs.status ?? 'stable');
  const displayLabel = resolveBookmarkDisplayLabel(
    String(node.attrs.note ?? ''),
    t('audioBookmark.clip'),
  );
  const opts = extension.options as AudioBookmarkNodeOptions;
  const formattedTs = formatTimestampMs(audioStartMs);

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
          onClick={() => opts.onSeekAudio(audioStartMs)}
          className="inline-flex min-h-[44px] max-w-full cursor-pointer items-center gap-2 rounded-full px-3 py-1.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)]"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            border: '1px solid var(--border-hairline)',
            color: 'var(--text-primary)',
          }}
        >
          <span
            aria-hidden="true"
            className="inline-flex size-[22px] shrink-0 items-center justify-center rounded-full"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent-text)',
            }}
          >
            <Icon name="play" size={11} />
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
            style={{ color: 'var(--text-secondary)' }}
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
