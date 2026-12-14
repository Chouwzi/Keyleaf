import { mergeAttributes, Node } from '@tiptap/core';
import { VisualBlockView, type VisualBlockNodeOptions } from './VisualBlockView';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';

export type { VisualBlockNodeOptions } from './VisualBlockView';

export const VisualBlockNode = Node.create<VisualBlockNodeOptions>({
  name: 'visualBlock',
  group: 'block',
  atom: true,

  addOptions() {
    return {
      onSeekAudio: () => {},
      getTheme: () => 'light',
    };
  },

  addAttributes() {
    return {
      kind: {
        default: 'svg',
        parseHTML: (el) => (el.getAttribute('data-visual-kind') === 'chart' ? 'chart' : 'svg'),
        renderHTML: (attrs) => ({
          'data-visual-kind': attrs.kind === 'chart' ? 'chart' : 'svg',
        }),
      },
      source: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-visual-source') ?? '',
        renderHTML: (attrs) => ({ 'data-visual-source': String(attrs.source ?? '') }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-visual-block]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-visual-block': 'true' })];
  },

  addNodeView() {
    return createBlockIdGuardedNodeView(VisualBlockView, {
      stopEvent: stopInteractiveNodeViewEvent,
    });
  },
});
