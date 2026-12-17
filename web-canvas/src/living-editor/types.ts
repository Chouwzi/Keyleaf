import type { Editor } from '@tiptap/core';
import type { ReactNode, RefObject } from 'react';
import type { IntentPayloadForOp, IntentReply, PlaybackTelemetryPayload } from '../bridge-client/hostLink';
import type { EditorAttachmentHandle, EditorProjectionSink } from '../bridge-client/projectionCore';
import type { AppTheme, ApplyPatchOpsPayload, BlockType, NoteBlock } from '../bridge-client/types';
import type { AudioRecoveryView } from '../shared/audioRecoveryTypes';

export type EditorMode = 'live' | 'edit';
export type LivingEditorInstance = Editor;

export interface LivingEditorProps {
  lectureId: string | null;
  revision: number;
  hydrateGeneration?: number;
  /** Incremented by explicit document-level Undo/Redo so TipTap syncs immediately even in edit mode. */
  forceSyncNonce?: number;
  canDocumentUndo?: boolean;
  canDocumentRedo?: boolean;
  onDocumentUndo?: () => void;
  onDocumentRedo?: () => void;
  blocks: NoteBlock[];
  pendingPatch?: ApplyPatchOpsPayload | null;
  attachEditor?: (sink: EditorProjectionSink) => EditorAttachmentHandle;
  observePlaybackTelemetry?: (
    listener: (payload: PlaybackTelemetryPayload) => void,
  ) => () => void;
  getLatestPlaybackTelemetry?: () => PlaybackTelemetryPayload | null;
  mode: EditorMode;
  showJumpToLive?: boolean;
  theme: AppTheme;
  activePlaybackMs: number | null;
  isPlayingAudio?: boolean;
  highlightedBlockId: string | null;
  restoreAnchorBlockId?: string | null;
  headerSlot?: ReactNode;
  bottomOverlayRef?: RefObject<HTMLElement | null>;
  onEditorReady?: (editor: LivingEditorInstance | null) => void;
  hideInlineToolbar?: boolean;
  showTimestamps?: boolean;
  enableMobileTimestampPeek?: boolean;
  onFinishEditing?: () => void;
  onAnchorRestored?: () => void;
  onSeekAudio: (lectureId: string, positionMs: number) => void;
  onTogglePlayPause?: (lectureId: string) => void;
  onEditBlock?: (input: {
    lectureId: string;
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }) => void;
  onCreateBlock?: (
    input: IntentPayloadForOp<'notebook.createBlock'>,
    replaceBlockId?: string,
  ) => Promise<IntentReply> | void;
  onDeleteBlock?: (lectureId: string, blockId: string) => void;
  onDismissCapture?: (input: {
    lectureId: string;
    blockId: string;
    dHash: string;
    entityId: string;
    assetRefs?: string[];
  }) => void;
  onLockBlock?: (lectureId: string, blockId: string) => void;
  onSaveAnchor?: (lectureId: string, blockId: string | null) => void;
  onPatchConsumed?: (revision: number) => void;
  onVisualBlocksChange?: (lectureId: string | null, hasBlocks: boolean) => void;
  audioRecoveryByBlockId?: Readonly<Record<string, AudioRecoveryView>>;
  onRetryAudioClip?: (lectureId: string, blockId: string) => void;
  onRetryLectureAudioClips?: (lectureId: string) => void;
  onDismissAudioClip?: (lectureId: string, blockId: string) => void;
  onOpenSettings?: () => void;
  onAboveViewportRecovery?: (info: {
    lectureId: string;
    blockId: string;
    startMs: number;
    endMs: number;
  }) => void;
}

export interface EditorCallbacks {
  onSeekAudio: (audioStartMs: number) => void;
  onEditBlock?: (input: {
    blockId: string;
    type?: BlockType | null;
    contentMd: string;
    codeLang?: string | null;
  }) => void;
  onDeleteBlock?: (blockId: string) => void;
  onDismissCapture?: (input: {
    blockId: string;
    dHash: string;
    entityId: string;
    assetRefs?: string[];
  }) => void;
  isEditable: () => boolean;
  getTheme: () => AppTheme;
}

export function formatTimestampMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}
