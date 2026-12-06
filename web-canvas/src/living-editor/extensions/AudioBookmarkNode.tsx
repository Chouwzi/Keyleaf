import { mergeAttributes, Node } from '@tiptap/core';
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { Icon } from '../../ui-primitives';
import { formatTimestampMs } from '../types';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';

export interface AudioBookmarkNodeOptions {
  onSeekAudio: (audioStartMs: number) => void;
  lectureDurationMs: number;
}

function AudioBookmarkView({ node, extension }: NodeViewProps) {
  const blockId = String(node.attrs.blockId ?? '');
  const audioStartMs = Number(node.attrs.audioStartMs ?? 0);
  const status = String(node.attrs.status ?? 'stable');
  const note = String(node.attrs.note ?? '');
  const opts = extension.options as AudioBookmarkNodeOptions;
  const formattedTs = formatTimestampMs(audioStartMs);
  const formattedDuration = formatTimestampMs(opts.lectureDurationMs);

  return (
    <NodeViewWrapper
      as="div"
      className="vn-block"
      data-block-id={blockId}
      data-block-status={status}
      data-audio-start-ms={String(audioStartMs)}
    >
      <div className="vn-block-content">
        <button
          type="button"
          onClick={() => opts.onSeekAudio(audioStartMs)}
          className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-lg px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
          style={{
            backgroundColor: 'var(--bg-sidebar)',
            border: '1px solid var(--border-hairline)',
            color: 'var(--text-primary)',
          }}
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <span style={{ color: 'var(--accent-text)' }}>
              <Icon name="bookmark" size={16} />
            </span>
            <span className="truncate text-[14px] font-medium">
              {note.trim() ? `Audio saved — tap to listen · ${note}` : 'Audio saved — tap to listen'}
            </span>
          </span>
          <span
            className="shrink-0 font-mono text-[12px] font-medium tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {formattedDuration}
          </span>
        </button>
      </div>

      <button
        type="button"
        contentEditable={false}
        className="vn-ts-chip"
        aria-label={`Play audio from ${formattedTs}`}
        onClick={(event) => {
          opts.onSeekAudio(audioStartMs);
          if (event.detail > 0) event.currentTarget.blur();
        }}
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
      lectureDurationMs: 0,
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
