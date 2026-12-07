import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { resolveOrderedListStart } from '../../shared/noteFormatting';
import { createBlockChromeNodeView } from './blockChromeNodeView';
import { createBlockIdPreservationPlugin } from './blockIdPreservation';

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

  addOptions() {
    return {
      onSeekAudio: () => {},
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
