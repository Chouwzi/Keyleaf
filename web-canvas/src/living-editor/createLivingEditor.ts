import { Editor } from '@tiptap/core';
import type { AppTheme, BlockType, NoteBlock } from '../bridge-client/types';
import { AudioBookmarkNode } from './extensions/AudioBookmarkNode';
import { BlockSchemaExtension } from './extensions/blockSchema';
import { CalloutNode } from './extensions/CalloutNode';
import { CodeBlockNode } from './extensions/CodeBlockNode';
import { HighlightMark } from './extensions/HighlightMark';
import { FontSizeMark, InlineDrawingNode, TextColorMark } from './extensions/richTextExtras';
import { InlineMathNode } from './extensions/InlineMathNode';
import { MathBlockNode } from './extensions/MathBlockNode';
import { createStarterExtension } from './extensions/starterConfig';
import { TableBlockNode } from './extensions/TableBlockNode';
import { TelexGuardExtension } from './extensions/telexGuard';
import { VisualBlockNode } from './extensions/VisualBlockNode';
import { noteBlocksToDoc } from './sync/blockMapper';

export interface CreateLivingEditorOptions {
  element?: HTMLElement;
  blocks: NoteBlock[];
  editable: boolean;
  theme?: AppTheme;
  onSeekAudio: (audioStartMs: number) => void;
  onEditBlock?: (input: {
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }) => void;
}

export function buildLivingEditorExtensions(options: {
  onSeekAudio: (audioStartMs: number) => void;
  getTheme: () => AppTheme;
  onEditBlock?: CreateLivingEditorOptions['onEditBlock'];
}) {
  return [
    createStarterExtension(),
    HighlightMark,
    FontSizeMark,
    TextColorMark,
    InlineDrawingNode,
    BlockSchemaExtension.configure({
      onSeekAudio: options.onSeekAudio,
    }),
    TelexGuardExtension,
    InlineMathNode,
    MathBlockNode.configure({
      onSeekAudio: options.onSeekAudio,
      onEditBlock: options.onEditBlock,
    }),
    CodeBlockNode.configure({
      onSeekAudio: options.onSeekAudio,
      getTheme: options.getTheme,
      onEditBlock: options.onEditBlock,
    }),
    CalloutNode.configure({
      onSeekAudio: options.onSeekAudio,
    }),
    AudioBookmarkNode.configure({
      onSeekAudio: options.onSeekAudio,
    }),
    TableBlockNode.configure({
      onSeekAudio: options.onSeekAudio,
      onEditBlock: options.onEditBlock,
    }),
    VisualBlockNode.configure({
      onSeekAudio: options.onSeekAudio,
      getTheme: options.getTheme,
      onEditBlock: options.onEditBlock,
    }),
  ];
}

export function createLivingEditor(options: CreateLivingEditorOptions): Editor {
  return new Editor({
    element: options.element,
    editable: options.editable,
    content: noteBlocksToDoc(options.blocks),
    extensions: buildLivingEditorExtensions({
      onSeekAudio: options.onSeekAudio,
      getTheme: () => options.theme ?? 'light',
      onEditBlock: options.onEditBlock,
    }),
  });
}
