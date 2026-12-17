import { mergeAttributes, Node } from '@tiptap/core';
import { Selection } from '@tiptap/pm/state';
import {
  NodeViewContent,
  NodeViewWrapper,
  type NodeViewProps,
} from '@tiptap/react';
import type { CalloutKind } from '../../bridge-client/types';
import { Icon, type IconName } from '../../ui-primitives';
import { formatTimestampMs } from '../types';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';

export interface CalloutNodeOptions {
  onSeekAudio: (audioStartMs: number) => void;
}

const CALLOUT_META: Record<CalloutKind, { label: string; icon: IconName; colorVar: string }> = {
  definition: {
    label: 'Definition',
    icon: 'info',
    colorVar: 'var(--callout-def-border)',
  },
  warning: {
    label: 'Important',
    icon: 'alert-triangle',
    colorVar: 'var(--warning-text)',
  },
  exam_tip: {
    label: 'Exam Tip',
    icon: 'sparkles',
    colorVar: 'var(--success-text)',
  },
  note: {
    label: 'Note',
    icon: 'file-text',
    colorVar: 'var(--text-secondary)',
  },
};

function CalloutView({ node, extension }: NodeViewProps) {
  const kind = (node.attrs.calloutKind as CalloutKind) || 'note';
  const meta = CALLOUT_META[kind] ?? CALLOUT_META.note;
  const blockId = String(node.attrs.blockId ?? '');
  const audioStartMs = Number(node.attrs.audioStartMs ?? 0);
  const status = String(node.attrs.status ?? 'stable');
  const opts = extension.options as CalloutNodeOptions;
  const formattedTs = formatTimestampMs(audioStartMs);

  return (
    <NodeViewWrapper
      as="div"
      className="vn-block"
      data-block-id={blockId}
      data-block-status={status}
      data-audio-start-ms={String(audioStartMs)}
    >
      <div className="vn-block-content">
        <div className="vn-callout" data-kind={kind}>
          <div
            contentEditable={false}
            data-callout-label="true"
            className="mb-1 flex items-center gap-1.5 text-[13px] font-semibold"
            style={{ color: meta.colorVar }}
          >
            <Icon name={meta.icon} size={15} />
            <span>{meta.label}</span>
          </div>
          <NodeViewContent className="text-[15px] leading-[1.6]" />
        </div>
      </div>

      <button
        type="button"
        contentEditable={false}
        className="vn-ts-chip"
        aria-label={`Play audio from ${formattedTs}`}
        onClick={() => opts.onSeekAudio(audioStartMs)}
      >
        {formattedTs}
      </button>
    </NodeViewWrapper>
  );
}

export const CalloutNode = Node.create<CalloutNodeOptions>({
  name: 'callout',
  group: 'block',
  content: 'inline*',

  addOptions() {
    return {
      onSeekAudio: () => {},
    };
  },

  addAttributes() {
    return {
      calloutKind: {
        default: 'note',
        parseHTML: (el) => el.getAttribute('data-callout-kind') ?? 'note',
        renderHTML: (attrs) => ({
          'data-callout-kind': String(attrs.calloutKind ?? 'note'),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-callout]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-callout': 'true' }), 0];
  },

  addKeyboardShortcuts() {
    return {
      Backspace: () => {
        if (!this.editor.isEditable) return false;
        const { state, view } = this.editor;
        const { selection, doc, schema } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        if (
          $from.depth !== 1 ||
          $from.parent.type.name !== this.name ||
          $from.parentOffset !== 0 ||
          $from.parent.content.size !== 0
        ) {
          return false;
        }

        const pos = $from.before(1);
        const end = $from.after(1);

        if (doc.childCount === 1) {
          const paragraphType = schema.nodes.paragraph;
          if (!paragraphType) return false;
          const calloutAttrs = $from.parent.attrs;
          const preservedAttrs = {
            blockId: calloutAttrs.blockId ?? null,
            sortKey: calloutAttrs.sortKey ?? '',
            audioStartMs: calloutAttrs.audioStartMs ?? 0,
            audioEndMs: calloutAttrs.audioEndMs ?? 0,
            status: 'user_locked',
            revision: calloutAttrs.revision ?? 1,
          };
          const tr = state.tr.replaceWith(pos, end, paragraphType.create(preservedAttrs));
          const $target = tr.doc.resolve(Math.min(1, tr.doc.content.size));
          tr.setSelection(Selection.near($target, 1)).scrollIntoView();
          view.dispatch(tr);
          return true;
        }

        const tr = state.tr.delete(pos, end);
        const $pos = tr.doc.resolve(Math.min(pos, tr.doc.content.size));
        const nextSelection =
          pos > 0
            ? (Selection.findFrom($pos, -1, true) ?? Selection.near($pos, -1))
            : (Selection.findFrom($pos, 1, true) ?? Selection.near($pos, 1));
        tr.setSelection(nextSelection).scrollIntoView();
        view.dispatch(tr);
        return true;
      },
    };
  },

  addNodeView() {
    return createBlockIdGuardedNodeView(CalloutView, {
      stopEvent: stopInteractiveNodeViewEvent,
    });
  },
});
