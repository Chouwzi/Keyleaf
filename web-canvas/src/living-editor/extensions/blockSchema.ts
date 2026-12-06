import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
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
    ];
  },

  addProseMirrorPlugins() {
    const factory = createBlockChromeNodeView(this.options.onSeekAudio);
    return [
      createBlockIdPreservationPlugin(BLOCK_SCHEMA_TYPES),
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
