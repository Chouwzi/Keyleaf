import { Extension, type Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { MAX_LIST_NESTING_DEPTH, resolveOrderedListStart } from '../../shared/noteFormatting';
import { createBlockChromeNodeView } from './blockChromeNodeView';
import { createBlockIdPreservationPlugin } from './blockIdPreservation';

export interface ListSelectionDepthInfo {
  inList: boolean;
  minListDepth: number;
  effectiveMaxDepth: number;
}

export function countListItemAncestorsAt(resolvedPos: ResolvedPos): number {
  let count = 0;
  for (let d = resolvedPos.depth; d >= 1; d -= 1) {
    if (resolvedPos.node(d).type.name === 'listItem') {
      count += 1;
    }
  }
  return count;
}

function findEnclosingListItem(resolvedPos: ResolvedPos): ProseMirrorNode | null {
  for (let d = resolvedPos.depth; d >= 1; d -= 1) {
    const node = resolvedPos.node(d);
    if (node.type.name === 'listItem') {
      return node;
    }
  }
  return null;
}

function maxNestedListDepthInSubtree(listItemNode: ProseMirrorNode): number {
  let maxExtra = 0;
  listItemNode.forEach((child) => {
    if (child.type.name === 'bulletList' || child.type.name === 'orderedList') {
      child.forEach((li) => {
        const sub = 1 + maxNestedListDepthInSubtree(li);
        if (sub > maxExtra) {
          maxExtra = sub;
        }
      });
    }
  });
  return maxExtra;
}

export function getListSelectionDepthInfo(state: EditorState): ListSelectionDepthInfo {
  const { $from, $to, empty } = state.selection;
  const fromListDepth = countListItemAncestorsAt($from);
  const toListDepth = empty ? fromListDepth : countListItemAncestorsAt($to);
  let minListDepth = Math.min(fromListDepth, toListDepth);
  let inList = fromListDepth > 0 || toListDepth > 0;
  const fromItem = fromListDepth > 0 ? findEnclosingListItem($from) : null;
  const toItem = empty ? fromItem : toListDepth > 0 ? findEnclosingListItem($to) : null;
  let effectiveMaxDepth = Math.max(
    fromListDepth + (fromItem ? maxNestedListDepthInSubtree(fromItem) : 0),
    toListDepth + (toItem ? maxNestedListDepthInSubtree(toItem) : 0),
  );
  if (!empty) {
    state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (node.type.name === 'listItem') {
        // Skip strictly enclosing ancestor listItems that wrap the entire selection (only evaluate selected/crossed items).
        if (pos < $from.pos && pos + node.nodeSize > $to.pos) {
          return;
        }
        const itemDepth = countListItemAncestorsAt(state.doc.resolve(pos + 1));
        if (itemDepth > 0) {
          inList = true;
          if (minListDepth > 0 && itemDepth < minListDepth) {
            minListDepth = itemDepth;
          }
          const subtreeMax = itemDepth + maxNestedListDepthInSubtree(node);
          if (subtreeMax > effectiveMaxDepth) {
            effectiveMaxDepth = subtreeMax;
          }
        }
      }
    });
  }
  return { inList, minListDepth, effectiveMaxDepth };
}

export function canIndentListSelection(editor: Editor): boolean {
  const { inList, effectiveMaxDepth } = getListSelectionDepthInfo(editor.state);
  return inList && effectiveMaxDepth < MAX_LIST_NESTING_DEPTH && editor.can().sinkListItem('listItem');
}

export function canOutdentListSelection(editor: Editor): boolean {
  const { minListDepth } = getListSelectionDepthInfo(editor.state);
  return minListDepth >= 2 && editor.can().liftListItem('listItem');
}

export const BLOCK_SCHEMA_TYPES = [
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'horizontalRule',
  'callout',
  'codeBlock',
  'mathBlock',
  'audioBookmark',
  'tableBlock',
  'visualBlock',
  'screenCaptureBlock',
] as const;

export interface BlockSchemaOptions {
  onSeekAudio: (audioStartMs: number) => void;
}

const blockChromePluginKey = new PluginKey('blockChromeNodeViews');
const orderedListContinuationKey = new PluginKey('orderedListContinuation');

export function createOrderedListContinuationPlugin(): Plugin {
  return new Plugin({
    key: orderedListContinuationKey,
    appendTransaction(transactions, _oldState, newState) {
      if (!transactions.some((tr) => tr.docChanged)) {
        return null;
      }
      if (transactions.every((tr) => tr.getMeta('orderedListSync'))) {
        return null;
      }

      const doc = newState.doc;
      let prevWasNumbered = false;
      let runningNumber = 1;
      let offset = 0;
      let tr: Transaction | null = null;

      for (let i = 0; i < doc.childCount; i += 1) {
        const child = doc.child(i);
        if (child.type.name === 'orderedList') {
          const rawExplicit = child.attrs.explicitStart;
          const explicitStart =
            typeof rawExplicit === 'number' && Number.isInteger(rawExplicit) && rawExplicit > 1
              ? rawExplicit
              : null;
          const expectedStart = resolveOrderedListStart(
            prevWasNumbered,
            runningNumber,
            explicitStart,
          );
          const currentStart = Number(child.attrs.start ?? 1);
          if (currentStart !== expectedStart) {
            if (!tr) {
              tr = newState.tr;
            }
            tr.setNodeMarkup(offset, undefined, {
              ...child.attrs,
              start: expectedStart,
            });
          }
          runningNumber = expectedStart + Math.max(1, child.childCount);
          prevWasNumbered = true;
        } else {
          prevWasNumbered = false;
          runningNumber = 1;
        }
        offset += child.nodeSize;
      }

      if (!tr) return null;
      return tr.setMeta('addToHistory', false).setMeta('orderedListSync', true);
    },
  });
}

export const BlockSchemaExtension = Extension.create<BlockSchemaOptions>({
  name: 'blockSchema',
  priority: 200,

  addOptions() {
    return {
      onSeekAudio: () => {},
    };
  },

  addKeyboardShortcuts() {
    return {
      Tab: () => {
        const { inList, effectiveMaxDepth } = getListSelectionDepthInfo(this.editor.state);
        if (!inList) return false;
        if (effectiveMaxDepth >= MAX_LIST_NESTING_DEPTH) {
          return true;
        }
        return this.editor.commands.sinkListItem('listItem');
      },
      'Shift-Tab': () => {
        const { inList, minListDepth } = getListSelectionDepthInfo(this.editor.state);
        if (!inList) return false;
        if (minListDepth < 2) {
          return true;
        }
        return this.editor.commands.liftListItem('listItem');
      },
    };
  },

  addGlobalAttributes() {
    return [
      {
        types: [...BLOCK_SCHEMA_TYPES],
        attributes: {
          blockId: {
            default: null,
            parseHTML: (el) => el.getAttribute('data-block-id'),
            renderHTML: (attrs) =>
              attrs.blockId ? { 'data-block-id': String(attrs.blockId) } : {},
          },
          sortKey: {
            default: '',
            parseHTML: () => '',
            renderHTML: () => ({}),
          },
          audioStartMs: {
            default: 0,
            parseHTML: (el) => Number(el.getAttribute('data-audio-start-ms') ?? 0),
            renderHTML: (attrs) => ({
              'data-audio-start-ms': String(attrs.audioStartMs ?? 0),
            }),
          },
          audioEndMs: {
            default: 0,
            parseHTML: (el) => Number(el.getAttribute('data-audio-end-ms') ?? 0),
            renderHTML: (attrs) => ({
              'data-audio-end-ms': String(attrs.audioEndMs ?? 0),
            }),
          },
          status: {
            default: 'stable',
            parseHTML: (el) => el.getAttribute('data-block-status') ?? 'stable',
            renderHTML: (attrs) => ({
              'data-block-status': String(attrs.status ?? 'stable'),
            }),
          },
          revision: {
            default: 1,
            parseHTML: (el) => Number(el.getAttribute('data-revision') ?? 1),
            renderHTML: (attrs) => ({
              'data-revision': String(attrs.revision ?? 1),
            }),
          },
        },
      },
      {
        types: ['orderedList'],
        attributes: {
          explicitStart: {
            default: null,
            parseHTML: () => null,
            renderHTML: () => ({}),
          },
        },
      },
    ];
  },

  addProseMirrorPlugins() {
    const factory = createBlockChromeNodeView(this.options.onSeekAudio);
    return [
      createBlockIdPreservationPlugin(BLOCK_SCHEMA_TYPES),
      createOrderedListContinuationPlugin(),
      new Plugin({
        key: blockChromePluginKey,
        props: {
          nodeViews: {
            paragraph: factory,
            heading: factory,
            bulletList: factory,
            orderedList: factory,
            horizontalRule: factory,
          },
        },
      }),
    ];
  },
});
