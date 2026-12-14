import { mergeAttributes, Node } from '@tiptap/core';
import { TableBlockView, type TableBlockNodeOptions } from './TableBlockView';
import { createBlockIdGuardedNodeView } from './blockIdGuardedNodeView';
import { stopInteractiveNodeViewEvent } from './stopInteractiveEvent';

export type { TableBlockNodeOptions } from './TableBlockView';

export const TableBlockNode = Node.create<TableBlockNodeOptions>({
  name: 'tableBlock',
  group: 'block',
  atom: true,

  addOptions() {
    return {
      onSeekAudio: () => {},
    };
  },

  addAttributes() {
    return {
      markdown: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-markdown') ?? '',
        renderHTML: (attrs) => ({ 'data-markdown': String(attrs.markdown ?? '') }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-table-block]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-table-block': 'true' })];
  },

  addNodeView() {
    return createBlockIdGuardedNodeView(TableBlockView, {
      stopEvent: stopInteractiveNodeViewEvent,
    });
  },
});
