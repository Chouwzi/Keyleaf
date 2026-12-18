import { Editor } from '@tiptap/core';
import type { AppTheme, BlockType, NoteBlock } from '../bridge-client/types';
import { AudioBookmarkNode } from './extensions/AudioBookmarkNode';
import { BlockSchemaExtension } from './extensions/blockSchema';
import { CalloutNode } from './extensions/CalloutNode';
import { CodeBlockNode } from './extensions/CodeBlockNode';
import { FindHighlightExtension } from './extensions/findHighlightPlugin';
import { HighlightMark } from './extensions/HighlightMark';
import { FontSizeMark, InlineDrawingNode, TextColorMark } from './extensions/richTextExtras';
import { InlineMathNode } from './extensions/InlineMathNode';
import { MathBlockNode } from './extensions/MathBlockNode';
import {
  ScreenCaptureBlockNode,
  type ScreenCaptureDismissInput,
} from './extensions/ScreenCaptureBlockNode';
import { createStarterExtension } from './extensions/starterConfig';
import { TableBlockNode } from './extensions/TableBlockNode';
import { TelexGuardExtension } from './extensions/telexGuard';
import { VisualBlockNode } from './extensions/VisualBlockNode';
import { noteBlocksToDoc } from './sync/blockMapper';

const TIMESTAMP_LEAD_IN_MS = 2_000;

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
  onDeleteBlock?: (blockId: string) => void;
  onDismissCapture?: (input: ScreenCaptureDismissInput) => void;
  onSlashPopoverDismiss?: (blockId: string) => void;
}

export function buildLivingEditorExtensions(options: {
  onSeekAudio: (audioStartMs: number) => void;
  onToggleBookmarkPlayback?: (blockId: string, audioStartMs: number, isClipPlaying: boolean) => void;
  getTheme: () => AppTheme;
  onEditBlock?: CreateLivingEditorOptions['onEditBlock'];
  onDeleteBlock?: CreateLivingEditorOptions['onDeleteBlock'];
  onDismissCapture?: CreateLivingEditorOptions['onDismissCapture'];
  onSlashPopoverDismiss?: CreateLivingEditorOptions['onSlashPopoverDismiss'];
}) {
  const onSeekTimestamp = (timestampMs: number) =>
    options.onSeekAudio(Math.max(0, timestampMs - TIMESTAMP_LEAD_IN_MS));

  return [
    createStarterExtension(),
    FindHighlightExtension,
    HighlightMark,
    FontSizeMark,
    TextColorMark,
    InlineDrawingNode,
    BlockSchemaExtension.configure({
      onSeekAudio: onSeekTimestamp,
    }),
    TelexGuardExtension,
    InlineMathNode,
    MathBlockNode.configure({
      onSeekAudio: onSeekTimestamp,
      onEditBlock: options.onEditBlock,
      onSlashPopoverDismiss: options.onSlashPopoverDismiss,
    }),
    CodeBlockNode.configure({
      onSeekAudio: onSeekTimestamp,
      getTheme: options.getTheme,
      onEditBlock: options.onEditBlock,
      onSlashPopoverDismiss: options.onSlashPopoverDismiss,
    }),
    CalloutNode.configure({
      onSeekAudio: onSeekTimestamp,
    }),
    AudioBookmarkNode.configure({
      onSeekAudio: options.onSeekAudio,
      onSeekTimestamp,
      onToggleBookmarkPlayback: options.onToggleBookmarkPlayback,
    }),
    TableBlockNode.configure({
      onSeekAudio: onSeekTimestamp,
      onEditBlock: options.onEditBlock,
      onSlashPopoverDismiss: options.onSlashPopoverDismiss,
    }),
    VisualBlockNode.configure({
      onSeekAudio: onSeekTimestamp,
      getTheme: options.getTheme,
      onEditBlock: options.onEditBlock,
      onSlashPopoverDismiss: options.onSlashPopoverDismiss,
    }),
    ScreenCaptureBlockNode.configure({
      onSeekAudio: onSeekTimestamp,
      getTheme: options.getTheme,
      onEditBlock: options.onEditBlock,
      onDeleteBlock: options.onDeleteBlock,
      onDismissCapture: options.onDismissCapture,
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
      onDeleteBlock: options.onDeleteBlock,
      onDismissCapture: options.onDismissCapture,
    }),
  });
}
