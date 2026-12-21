import { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { EditorContent, useEditor } from '@tiptap/react';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { EditorAttachmentHandle } from '../bridge-client/projectionCore';
import { isPlainObject, type BlockDelta, type NoteBlock } from '../bridge-client/types';
import { useI18n } from '../i18n';
import { computeOutageFoldMap, type AudioRecoveryView } from '../shared/audioRecoveryTypes';
import { setPrivateNote } from '../shared/notePrivacy';
import { CustomButton, Icon, useToast } from '../ui-primitives';
import { EditFormattingBar } from './EditFormattingBar';
import { EditorContextMenu } from './EditorContextMenu';
import { EditorEditableContext } from './extensions/useEditorEditable';
import { EditorPlaybackContext } from './extensions/useEditorPlayback';
import {
  EditorRecoveryContext,
  type EditorRecoveryContextValue,
} from './extensions/AudioBookmarkNode';
import { EditorThemeContext } from './extensions/useEditorTheme';
import { PrivateBlockIds } from './privateBlockIds';
import { DiffEngine, type RetractRequest } from './motion/diffEngine';
import {
  ScrollAnchorController,
  type ViewportAnchorSnapshot,
} from './scroll/scrollAnchor';
import {
  deleteBlockFromEditor,
  extractBlockContentMd,
  findBlockRange,
  findPrecedingBlockId,
  insertBlockIntoEditor,
  noteBlocksToDoc,
  updateBlockInEditor,
} from './sync/blockMapper';
import {
  resolveEffectiveAfterTarget as resolveEffectiveTarget,
  resolveRetractedPredecessor,
  type DeferredAnchorState,
  type DeferredInsertEntry,
} from './sync/deferredAnchorResolver';
import {
  useBlockEditSync,
  type RestoreDeletedBlocksRequest,
} from './sync/useBlockEditSync';
import { buildLivingEditorExtensions } from './createLivingEditor';
import { formatTimestampMs, type LivingEditorProps } from './types';
import { useMobileTimestampPeek } from './useMobileTimestampPeek';
import {
  measureSlashMenuNaturalHeight,
  placeSlashMenu,
  resolveSlashMenuAnchor,
  type RectEdges,
  type SlashMenuPlacement,
} from './slashMenuPlacement';

const DEFERRED_COMPOSITION_FLUSH_DELAY_MS = 30;
const MAX_DEFERRED_COMPOSITION_FLUSH_ATTEMPTS = 100;

function replaceEditorContentWithoutHistory(
  targetEditor: Editor,
  nextBlocks: NoteBlock[],
  resetHistory = false,
): void {
  const pmDoc = targetEditor.state.schema.nodeFromJSON(noteBlocksToDoc(nextBlocks));
  if (resetHistory) {
    const freshState = EditorState.create({
      doc: pmDoc,
      schema: targetEditor.state.schema,
      plugins: targetEditor.state.plugins,
    });
    targetEditor.view.updateState(freshState);
    targetEditor.view.dispatch(
      targetEditor.state.tr.setMeta('preventUpdate', true).setMeta('addToHistory', false),
    );
    return;
  }
  const tr = targetEditor.state.tr
    .replaceWith(0, targetEditor.state.doc.content.size, pmDoc.content)
    .setMeta('preventUpdate', true)
    .setMeta('addToHistory', false);
  targetEditor.view.dispatch(tr);
}

type SlashMenuContext = Readonly<{
  anchorPos: number;
  afterBlockId: string | null;
  atEnd: boolean;
  emptyTriggerPos: number | null;
  replaceBlockId?: string;
}>;

type SlashSelection = {
  lectureId: string;
  attempts?: number;
  retryScheduled?: boolean;
  target?: { revision: number; blockId?: string };
};

export function resolveSlashMenuContext(doc: ProseMirrorNode, position: number): SlashMenuContext {
  const anchorPos = Math.max(0, Math.min(position, doc.content.size));
  const resolved = doc.resolve(anchorPos);
  const currentIndex = Math.min(resolved.index(0), Math.max(0, doc.childCount - 1));
  const atEnd = doc.childCount > 0 && currentIndex === doc.childCount - 1 &&
    anchorPos >= doc.content.size - 1;
  const currentNode = doc.childCount > 0 ? doc.child(currentIndex) : null;
  const currentId = currentNode?.attrs.blockId;
  const seenBlockIds = new Set<string>();
  let hasEarlierCopy = false;
  let afterBlockId: string | null = null;
  for (let index = 0; index <= currentIndex; index += 1) {
    const candidate = doc.child(index).attrs.blockId;
    if (typeof candidate !== 'string' || !candidate) continue;
    if (seenBlockIds.has(candidate)) {
      if (index === currentIndex && candidate === currentId) hasEarlierCopy = true;
      continue;
    }
    seenBlockIds.add(candidate);
    afterBlockId = candidate;
  }
  const emptyParagraph = resolved.depth > 0 && currentNode?.type.name === 'paragraph' &&
    currentNode.content.size === 0;
  const emptyTriggerPos = emptyParagraph && (!currentId || hasEarlierCopy)
    ? anchorPos
    : null;
  if (emptyParagraph && atEnd && !hasEarlierCopy && typeof currentId === 'string') {
    return { anchorPos, afterBlockId, atEnd, emptyTriggerPos: null, replaceBlockId: currentId };
  }

  return { anchorPos, afterBlockId, atEnd, emptyTriggerPos };
}

function removeEmptySlashTrigger(editor: Editor, context: SlashMenuContext): void {
  if (context.emptyTriggerPos === null || editor.isDestroyed) return;
  const doc = editor.state.doc;
  const position = Math.min(context.emptyTriggerPos, doc.content.size);
  const resolved = doc.resolve(position);
  if (resolved.depth === 0) return;
  const current = resolveSlashMenuContext(doc, position);
  if (current.emptyTriggerPos === null || current.afterBlockId !== context.afterBlockId) return;
  if (doc.childCount <= 1) return;

  editor.view.dispatch(
    editor.state.tr
      .delete(resolved.before(1), resolved.after(1))
      .setMeta('addToHistory', false),
  );
}

export function commitSlashMenuInsertion(
  editor: Editor,
  context: SlashMenuContext,
  onInsert: (afterBlockId: string | null, replaceBlockId?: string) => void,
): void {
  const current = resolveSlashMenuContext(editor.state.doc, context.anchorPos);
  const replaceBlockId = context.replaceBlockId === current.replaceBlockId
    ? context.replaceBlockId
    : undefined;
  removeEmptySlashTrigger(editor, context);
  onInsert(context.afterBlockId, replaceBlockId);
}

function selectSlashBlock(
  editor: Editor,
  target: NonNullable<SlashSelection['target']>,
): boolean | null {
  const { doc } = editor.state;
  let position = 0;
  for (let index = 0; index < doc.childCount; index += 1) {
    const node = doc.child(index);
    if (node.attrs.blockId && node.attrs.revision === target.revision &&
        (!target.blockId || node.attrs.blockId === target.blockId)) {
      if (node.isTextblock) {
        editor.view.dispatch(editor.state.tr
          .setSelection(TextSelection.create(doc, position + node.nodeSize - 1))
          .scrollIntoView());
        return true;
      }
      const nodeView = editor.view.nodeDOM(position);
      if (!(nodeView instanceof HTMLElement)) return false;
      const editButton = nodeView.querySelector<HTMLButtonElement>('button[aria-label^="Edit "]');
      if (!editButton) return false;
      nodeView.scrollIntoView({ block: 'nearest' });
      editButton.focus();
      editButton.click();
      return true;
    }
    position += node.nodeSize;
  }
  return null;
}

function waitForProjectedBlockId(editor: Editor, revision: number): Promise<string | null> {
  return new Promise((resolve) => {
    let attempts = 0;
    const check = () => {
      if (editor.isDestroyed) {
        resolve(null);
        return;
      }
      for (let index = 0; index < editor.state.doc.childCount; index += 1) {
        const node = editor.state.doc.child(index);
        if (node.attrs.revision === revision && typeof node.attrs.blockId === 'string') {
          resolve(node.attrs.blockId);
          return;
        }
      }
      if (attempts++ >= 125) {
        resolve(null);
        return;
      }
      window.setTimeout(check, 16);
    };
    check();
  });
}

function computeBlocksSignature(lectureId: string | null, blocks: NoteBlock[]): string {
  return `${lectureId ?? ''}:${blocks
    .map(
      (b) =>
        `${b.id}:${b.revision}:${b.type}:${b.codeLang ?? ''}:${b.calloutKind ?? ''}:${b.status}:${b.contentMd}`,
    )
    .join('|')}`;
}

function docHasBlocks(doc: ProseMirrorNode): boolean {
  for (let i = 0; i < doc.childCount; i += 1) {
    if (doc.child(i).attrs.blockId) {
      return true;
    }
  }
  return false;
}

function getFirstDocSortKey(doc: ProseMirrorNode): string {
  for (let i = 0; i < doc.childCount; i += 1) {
    const child = doc.child(i);
    if (
      child.attrs.blockId &&
      typeof child.attrs.sortKey === 'string' &&
      child.attrs.sortKey.length > 0
    ) {
      return child.attrs.sortKey;
    }
  }
  return '';
}

function isNodeUserLocked(doc: ProseMirrorNode, blockId: string): boolean {
  const range = findBlockRange(doc, blockId);
  return range?.node.attrs.status === 'user_locked';
}

function isFailedDeleteResult(value: unknown): boolean {
  return value === false || (isPlainObject(value) && value.ok === false);
}

function resolveSelectionBlockId(editor: Editor): string | null {
  if (editor.isDestroyed) return null;
  const { doc, selection } = editor.state;
  const pos = Math.max(0, Math.min(selection.from, doc.content.size));
  const resolved = doc.resolve(pos);
  if (resolved.depth >= 1) {
    const blockId = resolved.node(1).attrs?.blockId;
    if (blockId) return String(blockId);
  }
  if (resolved.nodeAfter?.attrs?.blockId) {
    return String(resolved.nodeAfter.attrs.blockId);
  }
  return null;
}

function shouldDeferMutationForComposition(
  delta: BlockDelta,
  composingBlockId: string,
  deferredIds: ReadonlySet<string>,
): boolean {
  switch (delta.type) {
    case 'update':
      return delta.block.id === composingBlockId || deferredIds.has(delta.block.id);
    case 'retract':
      return delta.blockId === composingBlockId || deferredIds.has(delta.blockId);
    case 'replace':
      return (
        delta.retractedBlockId === composingBlockId ||
        delta.replacement.id === composingBlockId ||
        deferredIds.has(delta.retractedBlockId) ||
        deferredIds.has(delta.replacement.id)
      );
    case 'insert':
      return (
        delta.block.id === composingBlockId ||
        deferredIds.has(delta.block.id) ||
        (delta.afterBlockId != null && deferredIds.has(delta.afterBlockId))
      );
  }
}

function trackDeferredMutationIds(delta: BlockDelta, deferredIds: Set<string>): void {
  switch (delta.type) {
    case 'insert':
    case 'update':
      deferredIds.add(delta.block.id);
      break;
    case 'retract':
      deferredIds.add(delta.blockId);
      break;
    case 'replace':
      deferredIds.add(delta.retractedBlockId);
      deferredIds.add(delta.replacement.id);
      break;
  }
}

function mergeBlocksPreservingLocked(
  doc: ProseMirrorNode,
  incomingBlocks: NoteBlock[],
  pendingLocalEditIds: ReadonlySet<string>,
): NoteBlock[] {
  return incomingBlocks.map((block) => {
    const range = findBlockRange(doc, block.id);
    if (
      range &&
      pendingLocalEditIds.has(block.id)
    ) {
      const extracted = extractBlockContentMd(range.node);
      if (
        extracted.type === block.type &&
        extracted.contentMd === block.contentMd &&
        extracted.codeLang === block.codeLang
      ) {
        return block;
      }
      return {
        ...block,
        type: extracted.type,
        contentMd: extracted.contentMd,
        codeLang: extracted.codeLang,
        status: 'user_locked',
      };
    }
    return block;
  });
}

export function LivingEditor({
  lectureId,
  hydrateGeneration,
  forceSyncNonce = 0,
  canDocumentUndo = false,
  canDocumentRedo = false,
  onDocumentUndo,
  onDocumentRedo,
  onRestoreDeletedBlocks,
  blocks,
  pendingPatch = null,
  attachEditor,
  observePlaybackTelemetry,
  getLatestPlaybackTelemetry,
  mode,
  showJumpToLive,
  theme,
  activePlaybackMs,
  isPlayingAudio = false,
  highlightedBlockId,
  restoreAnchorBlockId = null,
  headerSlot,
  bottomOverlayRef,
  onEditorReady,
  hideInlineToolbar = false,
  showTimestamps = true,
  enableMobileTimestampPeek = false,
  onFinishEditing,
  onAnchorRestored,
  onSeekAudio,
  onTogglePlayPause,
  onEditBlock,
  onCreateBlock,
  onDeleteBlock,
  onDismissCapture,
  onLockBlock,
  onSaveAnchor,
  onPatchConsumed,
  onVisualBlocksChange,
  audioRecoveryByBlockId,
  onRetryAudioClip,
  onRetryLectureAudioClips,
  onDismissAudioClip,
  onOpenSettings,
  onAboveViewportRecovery,
}: LivingEditorProps & {
  onRestoreDeletedBlocks?: (request: RestoreDeletedBlocksRequest) => Promise<void> | void;
}) {
  const editorFrameRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const { t } = useI18n();
  const { pushToast } = useToast();
  const privateBlockIds = useContext(PrivateBlockIds);
  const proseHostRef = useRef<HTMLDivElement | null>(null);
  const peekTrackRef = useRef<HTMLDivElement | null>(null);
  const diffEngineRef = useRef<DiffEngine | null>(null);
  const scrollAnchorRef = useRef<ScrollAnchorController | null>(null);
  const [selectedReadBlock, setSelectedReadBlock] = useState<{
    blockId: string;
    audioStartMs: number;
    topPx: number;
    kind: string;
  } | null>(null);
  const [activePlaybackIdsKey, setActivePlaybackIdsKey] = useState('');
  const activePlaybackIdsKeyRef = useRef('');
  const [activatedBookmarkId, setActivatedBookmarkId] = useState<string | null>(null);
  const activatedBookmarkIdRef = useRef<string | null>(null);
  const isPlayingAudioRef = useRef(isPlayingAudio);
  isPlayingAudioRef.current = isPlayingAudio;
  const onTogglePlayPauseRef = useRef(onTogglePlayPause);
  onTogglePlayPauseRef.current = onTogglePlayPause;

  const [isPinned, setIsPinned] = useState(true);
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const slashMenuOpenRef = useRef(false);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const slashMenuFirstItemRef = useRef<HTMLButtonElement | null>(null);
  const slashMenuContextRef = useRef<SlashMenuContext | null>(null);
  const slashSelectionRef = useRef<SlashSelection | null>(null);
  const slashContinuationRef = useRef(new Map<string, {
    lectureId: string;
    blockId?: string;
    revision: number;
  }>());
  const dismissedSlashAtomRef = useRef<string | null>(null);
  const restoreSlashContinuationRef = useRef<(atomBlockId: string) => void>(() => {});
  const [slashMenuActiveIndex, setSlashMenuActiveIndex] = useState(0);
  const [slashMenuPlacement, setSlashMenuPlacement] = useState<SlashMenuPlacement>({
    left: 16,
    top: 64,
    maxHeight: 320,
    side: 'below',
  });
  const setSlashMenuVisible = useCallback((open: boolean) => {
    slashMenuOpenRef.current = open;
    if (!open) slashMenuContextRef.current = null;
    setSlashMenuOpen(open);
  }, []);
  const canCreateBlockRef = useRef(false);
  canCreateBlockRef.current = Boolean(lectureId && onCreateBlock);
  const lectureIdRef = useRef(lectureId);
  lectureIdRef.current = lectureId;

  const themeRef = useRef(theme);
  themeRef.current = theme;

  const onSeekRef = useRef(onSeekAudio);
  onSeekRef.current = onSeekAudio;

  const onEditRef = useRef(onEditBlock);
  onEditRef.current = onEditBlock;

  const onDeleteRef = useRef(onDeleteBlock);
  onDeleteRef.current = onDeleteBlock;

  const onDocumentUndoRef = useRef(onDocumentUndo);
  onDocumentUndoRef.current = onDocumentUndo;

  const onRestoreDeletedBlocksRef = useRef(onRestoreDeletedBlocks);
  onRestoreDeletedBlocksRef.current = onRestoreDeletedBlocks;

  const onDismissCaptureRef = useRef(onDismissCapture);
  onDismissCaptureRef.current = onDismissCapture;

  const explicitlyDeletedBlockIdsRef = useRef<Set<string>>(new Set());

  const onLockRef = useRef(onLockBlock);
  onLockRef.current = onLockBlock;

  const onVisualBlocksChangeRef = useRef(onVisualBlocksChange);
  onVisualBlocksChangeRef.current = onVisualBlocksChange;

  const onAnchorRestoredRef = useRef(onAnchorRestored);
  onAnchorRestoredRef.current = onAnchorRestored;

  const onAboveViewportRecoveryRef = useRef(onAboveViewportRecovery);
  onAboveViewportRecoveryRef.current = onAboveViewportRecovery;

  const [expandedOutageGroups, setExpandedOutageGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  useEffect(() => {
    setExpandedOutageGroups(new Set());
  }, [lectureId]);

  const emptyRecoveryMap = useMemo<Readonly<Record<string, AudioRecoveryView>>>(() => ({}), []);
  const effectiveRecoveryByBlockId = audioRecoveryByBlockId ?? emptyRecoveryMap;
  const outageFoldMap = useMemo(
    () => computeOutageFoldMap(blocks, effectiveRecoveryByBlockId, mode === 'edit'),
    [blocks, effectiveRecoveryByBlockId, mode],
  );
  const outageFoldMapRef = useRef(outageFoldMap);
  outageFoldMapRef.current = outageFoldMap;

  // Track fold-state transitions (e.g., automatic 3 -> 2 unfold when a clip resolves,
  // or user clicking Details/Collapse) so unpinned readers stay pixel-locked across
  // React portal height changes above the viewport.
  const foldTransitionSignature = useMemo(() => {
    const parts: string[] = [];
    for (const [id, entry] of outageFoldMap.entries()) {
      parts.push(
        entry.role === 'lead'
          ? `L:${id}:${entry.group.count}:${expandedOutageGroups.has(entry.group.groupId) ? '1' : '0'}`
          : `F:${id}:${entry.groupId}:${expandedOutageGroups.has(entry.groupId) ? '1' : '0'}`,
      );
    }
    return `${lectureId ?? ''}::${parts.join('|')}`;
  }, [lectureId, outageFoldMap, expandedOutageGroups]);
  const prevFoldSignatureRef = useRef<string>('');
  const prevFoldBlockIdsRef = useRef<string[]>([]);
  const foldAnchorSnapshotRef = useRef<ViewportAnchorSnapshot | null>(null);
  const currentFoldBlockIds = useMemo(() => Array.from(outageFoldMap.keys()), [outageFoldMap]);

  if (
    prevFoldSignatureRef.current !== '' &&
    prevFoldSignatureRef.current !== foldTransitionSignature &&
    !foldAnchorSnapshotRef.current &&
    scrollAnchorRef.current &&
    !scrollAnchorRef.current.isPinned()
  ) {
    const excludeIds = new Set<string>([...prevFoldBlockIdsRef.current, ...currentFoldBlockIds]);
    foldAnchorSnapshotRef.current = scrollAnchorRef.current.captureViewportAnchor(excludeIds);
  }

  useLayoutEffect(() => {
    const snapshot = foldAnchorSnapshotRef.current;
    foldAnchorSnapshotRef.current = null;
    prevFoldSignatureRef.current = foldTransitionSignature;
    prevFoldBlockIdsRef.current = currentFoldBlockIds;
    if (!snapshot || !scrollAnchorRef.current || scrollAnchorRef.current.isPinned()) return;
    scrollAnchorRef.current.restoreViewportAnchor(snapshot);
    scrollAnchorRef.current.schedulePostPortalAnchorRestore(snapshot);
  }, [foldTransitionSignature, currentFoldBlockIds]);

  const handleToggleOutageGroupExpanded = useCallback((groupId: string) => {
    setExpandedOutageGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  const recoveryContextValue = useMemo<EditorRecoveryContextValue>(
    () => ({
      recoveryByBlockId: effectiveRecoveryByBlockId,
      foldMap: outageFoldMap,
      expandedGroupIds: expandedOutageGroups,
      onToggleGroupExpanded: handleToggleOutageGroupExpanded,
      onRetryClip:
        lectureId && onRetryAudioClip
          ? (blockId) => onRetryAudioClip(lectureId, blockId)
          : undefined,
      onRetryLectureClips:
        lectureId && onRetryLectureAudioClips
          ? () => onRetryLectureAudioClips(lectureId)
          : undefined,
      onDismissClip:
        lectureId && onDismissAudioClip
          ? (blockId) => onDismissAudioClip(lectureId, blockId)
          : undefined,
      onOpenSettings,
    }),
    [
      effectiveRecoveryByBlockId,
      outageFoldMap,
      expandedOutageGroups,
      handleToggleOutageGroupExpanded,
      lectureId,
      onRetryAudioClip,
      onRetryLectureAudioClips,
      onDismissAudioClip,
      onOpenSettings,
    ],
  );

  const modeRef = useRef(mode);
  modeRef.current = mode;
  const prevModeRef = useRef(mode);
  const slashContinuationContextRef = useRef({ lectureId, mode });
  if (slashContinuationContextRef.current.lectureId !== lectureId ||
      slashContinuationContextRef.current.mode !== mode) {
    slashContinuationRef.current.clear();
    dismissedSlashAtomRef.current = null;
    slashContinuationContextRef.current = { lectureId, mode };
  }

  const editorRef = useRef<Editor | null>(null);
  const hydratedLectureRef = useRef<string | null | undefined>(undefined);
  const hydratedGenRef = useRef<number | undefined>(undefined);
  const blocksSignatureRef = useRef<string>('');
  const blocksRef = useRef<NoteBlock[]>(blocks);
  blocksRef.current = blocks;
  const pendingHydrateSyncRef = useRef<boolean>(false);
  const appliedPatchRevisionsRef = useRef<Set<number>>(new Set());
  const scrolledHighlightKeyRef = useRef<string | null>(null);
  const highlightedBlockIdRef = useRef<string | null>(highlightedBlockId);
  highlightedBlockIdRef.current = highlightedBlockId;
  const restoreAnchorBlockIdRef = useRef<string | null>(restoreAnchorBlockId);
  restoreAnchorBlockIdRef.current = restoreAnchorBlockId;
  const lastVisualBlocksRef = useRef<{ lectureId: string | null; hasBlocks: boolean } | null>(null);
  const pendingReplacementsRef = useRef<
    Map<string, { block: NoteBlock; retractedBlockId: string }>
  >(new Map());
  const retractedSlotRef = useRef<Map<string, string>>(new Map());
  const pendingDeferredInsertsRef = useRef<Map<string, DeferredInsertEntry>>(new Map());
  const replacedDeferredRef = useRef<Map<string, string | null>>(new Map());
  const retractTokenByBlockIdRef = useRef<Map<string, number>>(new Map());
  const activeRetractTokenByBlockIdRef = useRef<Map<string, number>>(new Map());
  const appliedAttachedDeltaSinceHydrateRef = useRef<boolean>(false);
  const nextBlockMutationToken = (blockId: string): number => {
    const next = (retractTokenByBlockIdRef.current.get(blockId) ?? 0) + 1;
    retractTokenByBlockIdRef.current.set(blockId, next);
    activeRetractTokenByBlockIdRef.current.delete(blockId);
    return next;
  };
  const isComposingRef = useRef<boolean>(false);
  const staleCompositionClearedRef = useRef<boolean>(false);
  const composingBlockIdRef = useRef<string | null>(null);
  const deferredCompositionPatchesRef = useRef<Array<{ lectureId: string; delta: BlockDelta }>>([]);
  const deferredCompositionIdsRef = useRef<Set<string>>(new Set());
  const deferredFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleFlushDeferredPatchesRef = useRef<
    ((deferFirstTick?: boolean) => void) | null
  >(null);
  const editorAttachmentRef = useRef<EditorAttachmentHandle | null>(null);
  const pendingCompositionEndedBlockRef = useRef<string | undefined>(undefined);
  const applyMutationsRef = useRef<
    (
      (
        ed: Editor,
        targetLectureId: string,
        mutations: readonly BlockDelta[],
        allowStaleComposition?: boolean,
      ) => void
    ) | null
  >(null);

  const clearDeferredCompositionPatches = () => {
    deferredCompositionPatchesRef.current = [];
    deferredCompositionIdsRef.current.clear();
    if (deferredFlushTimerRef.current !== null) {
      clearTimeout(deferredFlushTimerRef.current);
      deferredFlushTimerRef.current = null;
    }
  };

  const resetLivePipelineState = (clearPendingEdits = false) => {
    diffEngineRef.current?.dispose();
    editSync.clearRetracting();
    if (clearPendingEdits) {
      editSync.clearPendingEdits();
      explicitlyDeletedBlockIdsRef.current.clear();
    }
    pendingReplacementsRef.current.clear();
    retractedSlotRef.current.clear();
    pendingDeferredInsertsRef.current.clear();
    replacedDeferredRef.current.clear();
    retractTokenByBlockIdRef.current.clear();
    activeRetractTokenByBlockIdRef.current.clear();
    appliedAttachedDeltaSinceHydrateRef.current = false;
    clearDeferredCompositionPatches();
    appliedPatchRevisionsRef.current.clear();
  };

  const getActiveComposingBlockId = (ed: Editor, allowStaleComposition = false): string | null => {
    if (ed.isDestroyed) return null;
    if (allowStaleComposition || staleCompositionClearedRef.current) return null;
    if (!isComposingRef.current && !ed.view.composing) return null;
    return composingBlockIdRef.current ?? resolveSelectionBlockId(ed);
  };

  const requestDeleteBlockRef = useRef<(targetLectureId: string, blockId: string) => void>(() => {});
  const restoreDeletedBlocksRef = useRef<(request: RestoreDeletedBlocksRequest) => void>(() => {});
  const editSync = useBlockEditSync({
    getLectureId: () => lectureIdRef.current,
    getHydratedLectureId: () => hydratedLectureRef.current,
    getMode: () => modeRef.current,
    getHostBlockRevision: (_targetLectureId, blockId) =>
      blocksRef.current.find((block) => block.id === blockId)?.revision,
    getOnEditBlock: () => onEditRef.current,
    getOnLockBlock: () => onLockRef.current,
    getOnDeleteBlock: () => requestDeleteBlockRef.current,
    isBlockDeletedOnHost: (targetLectureId, blockId) =>
      lectureIdRef.current === targetLectureId &&
      (explicitlyDeletedBlockIdsRef.current.has(blockId) ||
        !blocksRef.current.some((block) => block.id === blockId)),
    getOnRestoreDeletedBlocks: () => restoreDeletedBlocksRef.current,
  });
  requestDeleteBlockRef.current = (targetLectureId, blockId) => {
    explicitlyDeletedBlockIdsRef.current.add(blockId);
    editSync.cancelPendingForBlock(blockId);
    const rollbackDeleteMark = () => {
      explicitlyDeletedBlockIdsRef.current.delete(blockId);
      editSync.unmarkLocallyDeleted(blockId);
    };
    try {
      const result: unknown = onDeleteRef.current?.(targetLectureId, blockId);
      if (isFailedDeleteResult(result)) {
        rollbackDeleteMark();
      } else if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).then((resolved) => {
          if (isFailedDeleteResult(resolved)) {
            rollbackDeleteMark();
          }
        }, rollbackDeleteMark);
      }
    } catch {
      rollbackDeleteMark();
    }
  };
  restoreDeletedBlocksRef.current = (request) => {
    for (const blockId of request.restoredBlockIds) {
      explicitlyDeletedBlockIdsRef.current.delete(blockId);
    }
    if (onRestoreDeletedBlocksRef.current) {
      for (const blockId of request.deletedBlockIds) {
        explicitlyDeletedBlockIdsRef.current.add(blockId);
      }
      void Promise.resolve(onRestoreDeletedBlocksRef.current(request));
      return;
    }
    void (async () => {
      const undoFn = onDocumentUndoRef.current;
      if (undoFn) {
        for (let i = 0; i < request.restoredBlockIds.length; i += 1) {
          await Promise.resolve(undoFn());
        }
      }
      for (const payload of request.modifiedPayloads) {
        onLockRef.current?.(payload.lectureId, payload.blockId);
        await Promise.resolve(onEditRef.current?.(payload));
      }
      for (const blockId of request.deletedBlockIds) {
        requestDeleteBlockRef.current(request.lectureId, blockId);
      }
    })();
  };
  editSync.reconcileHostBlocks(blocks);

  const syncVisualBlocks = (ed: Editor | null) => {
    const currentLectureId = lectureIdRef.current;
    const hasBlocks =
      Boolean(ed && !ed.isDestroyed && docHasBlocks(ed.state.doc)) ||
      pendingReplacementsRef.current.size > 0 ||
      pendingDeferredInsertsRef.current.size > 0 ||
      Boolean(diffEngineRef.current?.hasPendingWork());
    const prev = lastVisualBlocksRef.current;
    if (prev && prev.lectureId === currentLectureId && prev.hasBlocks === hasBlocks) {
      return;
    }
    lastVisualBlocksRef.current = { lectureId: currentLectureId, hasBlocks };
    onVisualBlocksChangeRef.current?.(currentLectureId, hasBlocks);
  };

  const applySlashSelection = (ed: Editor) => {
    const pending = slashSelectionRef.current;
    if (!pending?.target || ed.isDestroyed) return;
    if (pending.lectureId !== lectureIdRef.current || modeRef.current !== 'edit' || !ed.view.hasFocus()) {
      slashSelectionRef.current = null;
      return;
    }
    const result = selectSlashBlock(ed, pending.target);
    if (result === true) {
      slashSelectionRef.current = null;
    } else if (result === false && (pending.attempts ?? 0) < 125 && !pending.retryScheduled) {
      pending.attempts = (pending.attempts ?? 0) + 1;
      pending.retryScheduled = true;
      window.setTimeout(() => {
        if (slashSelectionRef.current !== pending) return;
        pending.retryScheduled = false;
        applySlashSelection(ed);
      }, 16);
    }
  };

  const editor = useEditor({
    editable: mode === 'edit',
    editorProps: {
      handleKeyDown: (view, event) => {
        if (!view.editable) return false;
        slashSelectionRef.current = null;
        if (event.key === '/' && !event.isComposing && !event.ctrlKey && !event.metaKey &&
          !event.altKey && canCreateBlockRef.current &&
          view.state.selection.empty && view.state.selection.$from.parent.textContent.length === 0) {
          slashMenuContextRef.current = resolveSlashMenuContext(
            view.state.doc,
            view.state.selection.from,
          );
          setSlashMenuVisible(true);
          event.preventDefault();
          return true;
        } else if (slashMenuOpenRef.current && event.key === 'Escape') {
          setSlashMenuVisible(false);
          return true;
        }
        return false;
      },
    },
    content: noteBlocksToDoc(blocks),
    extensions: buildLivingEditorExtensions({
      onSeekAudio: (ms) => {
        if (lectureIdRef.current) {
          onSeekRef.current(lectureIdRef.current, ms);
        }
      },
      onToggleBookmarkPlayback: (blockId, audioStartMs, isClipPlaying) => {
        const activeLecture = lectureIdRef.current;
        if (!activeLecture) return;
        if (isClipPlaying && onTogglePlayPauseRef.current) {
          onTogglePlayPauseRef.current(activeLecture);
          return;
        }
        const activeIds = activePlaybackIdsKeyRef.current
          ? activePlaybackIdsKeyRef.current.split(',')
          : [];
        if (
          !isPlayingAudioRef.current &&
          onTogglePlayPauseRef.current &&
          (activeIds.includes(blockId) || activatedBookmarkIdRef.current === blockId)
        ) {
          onTogglePlayPauseRef.current(activeLecture);
          return;
        }
        activatedBookmarkIdRef.current = blockId;
        setActivatedBookmarkId(blockId);
        onSeekRef.current(activeLecture, audioStartMs);
      },
      getTheme: () => themeRef.current,
      onEditBlock: (input) => {
        editSync.handleNodeViewEdit(editorRef.current, input);
      },
      onDeleteBlock: (blockId) => {
        const activeLectureId = lectureIdRef.current;
        if (!activeLectureId) return;
        requestDeleteBlockRef.current(activeLectureId, blockId);
      },
      onDismissCapture: (input) => {
        const activeLectureId = lectureIdRef.current;
        if (!activeLectureId) return;
        explicitlyDeletedBlockIdsRef.current.add(input.blockId);
        editSync.cancelPendingForBlock(input.blockId);
        try {
          const result: unknown = onDismissCaptureRef.current
            ? onDismissCaptureRef.current({
                lectureId: activeLectureId,
                blockId: input.blockId,
                dHash: input.dHash,
                entityId: input.entityId,
                assetRefs: input.assetRefs,
              })
            : onDeleteRef.current?.(activeLectureId, input.blockId);
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            void Promise.resolve(result).catch(() => {
              explicitlyDeletedBlockIdsRef.current.delete(input.blockId);
            });
          }
        } catch {
          explicitlyDeletedBlockIdsRef.current.delete(input.blockId);
        }
      },
      onSlashPopoverDismiss: (blockId) => restoreSlashContinuationRef.current(blockId),
    }),
    onTransaction: ({ editor: ed, transaction }) => {
      syncVisualBlocks(ed);
      if (transaction.docChanged && slashSelectionRef.current?.target) {
        queueMicrotask(() => applySlashSelection(ed));
      }
    },
    onUpdate: ({ editor: ed, transaction }) => {
      editSync.handleUpdate(ed, transaction);
      if (
        !isComposingRef.current &&
        !ed.view.composing &&
        deferredCompositionPatchesRef.current.length > 0
      ) {
        scheduleFlushDeferredPatchesRef.current?.(false);
      }
    },
  });
  editorRef.current = editor;

  restoreSlashContinuationRef.current = (atomBlockId) => {
    const continuation = slashContinuationRef.current.get(atomBlockId);
    if (!continuation) return;
    slashContinuationRef.current.delete(atomBlockId);
    dismissedSlashAtomRef.current = atomBlockId;
    let attempts = 0;
    const restore = () => {
      if (dismissedSlashAtomRef.current !== atomBlockId || !editor || editor.isDestroyed ||
          lectureIdRef.current !== continuation.lectureId ||
          modeRef.current !== 'edit') return;
      const activeElement = document.activeElement;
      const insidePopover = activeElement instanceof Element && Boolean(activeElement.closest('[role="dialog"]'));
      const atomTrigger = activeElement instanceof HTMLElement &&
        activeElement.closest<HTMLElement>('[data-block-id]')?.dataset.blockId === atomBlockId;
      if (activeElement !== document.body && !insidePopover && !atomTrigger && !editor.view.dom.contains(activeElement)) {
        dismissedSlashAtomRef.current = null;
        return;
      }
      let range = continuation?.blockId
        ? findBlockRange(editor.state.doc, continuation.blockId)
        : null;
      if (!range && continuation) {
        let position = 0;
        for (let index = 0; index < editor.state.doc.childCount; index += 1) {
          const node = editor.state.doc.child(index);
          const previous = index > 0 ? editor.state.doc.child(index - 1) : null;
          if (node.attrs.revision === continuation.revision && node.isTextblock &&
              previous?.attrs.blockId === atomBlockId) {
            range = { pos: position, end: position + node.nodeSize, node };
            break;
          }
          position += node.nodeSize;
        }
      }
      if (range && range.node.isTextblock) {
        editor.view.dispatch(editor.state.tr
          .setSelection(TextSelection.create(editor.state.doc, range.pos + 1))
          .scrollIntoView());
        editor.view.focus();
        dismissedSlashAtomRef.current = null;
        return;
      }
      if (attempts++ < 125) window.setTimeout(restore, 16);
      else dismissedSlashAtomRef.current = null;
    };
    restore();
  };

  const applyPendingHydrateSyncRef = useRef<
    ((targetEditor: Editor, allowStaleComposition?: boolean) => void) | null
  >(null);
  applyPendingHydrateSyncRef.current = (targetEditor, allowStaleComposition = false) => {
    const ignoreStaleComposition = allowStaleComposition || staleCompositionClearedRef.current;
    if (
      !pendingHydrateSyncRef.current ||
      modeRef.current !== 'live' ||
      hydratedLectureRef.current !== lectureIdRef.current ||
      isComposingRef.current ||
      (!ignoreStaleComposition && targetEditor.view.composing)
    ) {
      return;
    }
    editSync.flushAll(targetEditor, ignoreStaleComposition);
    const pendingLocalEditIds = editSync.pendingLocalEditIds();
    const hostBlockIds = new Set(blocksRef.current.map((block) => block.id));
    for (const deletedId of Array.from(explicitlyDeletedBlockIdsRef.current)) {
      if (!hostBlockIds.has(deletedId)) {
        explicitlyDeletedBlockIdsRef.current.delete(deletedId);
      }
    }
    const incomingBlocks =
      explicitlyDeletedBlockIdsRef.current.size > 0
        ? blocksRef.current.filter((block) => !explicitlyDeletedBlockIdsRef.current.has(block.id))
        : blocksRef.current;
    const merged = mergeBlocksPreservingLocked(
      targetEditor.state.doc,
      incomingBlocks,
      pendingLocalEditIds,
    );
    pendingHydrateSyncRef.current = false;
    resetLivePipelineState();
    blocksSignatureRef.current = computeBlocksSignature(lectureIdRef.current, blocksRef.current);
    const preserveUnpinnedSameLecture =
      hydratedLectureRef.current === lectureIdRef.current &&
      Boolean(scrollAnchorRef.current && !scrollAnchorRef.current.isPinned());
    if (preserveUnpinnedSameLecture && scrollAnchorRef.current) {
      const hydrateSnap = scrollAnchorRef.current.captureViewportAnchor();
      replaceEditorContentWithoutHistory(targetEditor, merged, false);
      if (hydrateSnap) {
        scrollAnchorRef.current.restoreViewportAnchor(hydrateSnap);
        scrollAnchorRef.current.schedulePostPortalAnchorRestore(hydrateSnap);
      }
    } else {
      replaceEditorContentWithoutHistory(targetEditor, merged, false);
    }
    syncVisualBlocks(targetEditor);
    const hasHighlightTarget = Boolean(
      highlightedBlockIdRef.current && merged.some((block) => block.id === highlightedBlockIdRef.current),
    );
    if (restoreAnchorBlockIdRef.current || hasHighlightTarget) {
      scrollAnchorRef.current?.refreshObservedBlocks();
    } else {
      scrollAnchorRef.current?.notifyContentMutated(true);
    }
  };

  // Flush any deferred IME composition edit once view.composing ends (or on blur)
  useEffect(() => (editor ? editSync.attachEditor(editor) : undefined), [editor, editSync]);

  useEffect(() => {
    onEditorReady?.(editor ?? null);
    return () => {
      onEditorReady?.(null);
    };
  }, [editor, onEditorReady]);

  const lastPeekEndedAtRef = useMobileTimestampPeek({
    proseRef: proseHostRef,
    peekTrackRef,
    enabled: enableMobileTimestampPeek && mode !== 'edit' && !showTimestamps,
  });

  useEffect(() => {
    if (mode === 'edit') {
      setSelectedReadBlock(null);
    }
  }, [mode, lectureId]);

  useEffect(() => {
    const track = peekTrackRef.current;
    if (!track) return;
    const prevSelected = track.querySelectorAll<HTMLElement>('[data-read-selected="true"]');
    for (const el of prevSelected) {
      if (!selectedReadBlock || el.getAttribute('data-block-id') !== selectedReadBlock.blockId) {
        el.removeAttribute('data-read-selected');
      }
    }
    if (selectedReadBlock) {
      const target = Array.from(track.querySelectorAll<HTMLElement>('[data-block-id]')).find(
        (el) => el.getAttribute('data-block-id') === selectedReadBlock.blockId,
      );
      if (target) {
        target.setAttribute('data-read-selected', 'true');
      }
    }
  }, [selectedReadBlock, blocks]);

  useEffect(() => {
    if (!selectedReadBlock) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (target.closest('[data-testid="block-inline-action-pill"], [data-testid="block-inline-replay-pill"]')) return;
      if (!peekTrackRef.current?.contains(target)) {
        setSelectedReadBlock(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSelectedReadBlock(null);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [selectedReadBlock]);

  useEffect(() => {
    const trackEl = peekTrackRef.current;
    if (!trackEl || mode === 'edit' || !lectureId) return;

    const handleReadModeBlockClick = (event: MouseEvent) => {
      if (Date.now() - lastPeekEndedAtRef.current < 260) return;
      const domSel = typeof window !== 'undefined' ? window.getSelection() : null;
      if (domSel && !domSel.isCollapsed && domSel.toString().trim().length > 0) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (
        target.closest(
          'a, button, input, textarea, [role="button"], [role="checkbox"], [data-testid="block-inline-action-pill"], [data-testid="block-inline-replay-pill"]',
        )
      ) {
        return;
      }
      const blockEl = target.closest<HTMLElement>('.vn-block[data-block-id][data-audio-start-ms]');
      if (!blockEl) {
        setSelectedReadBlock(null);
        return;
      }
      const blockKind = blockEl.getAttribute('data-block-kind') ?? 'paragraph';
      const blockId = blockEl.getAttribute('data-block-id');
      const rawStart = Number(blockEl.getAttribute('data-audio-start-ms'));
      if (!blockId || !Number.isFinite(rawStart) || rawStart < 0) {
        setSelectedReadBlock(null);
        return;
      }
      const trackRect = trackEl.getBoundingClientRect();
      const blockRect = blockEl.getBoundingClientRect();
      const topPx = Math.max(-24, blockRect.top - trackRect.top - 28);
      setSelectedReadBlock((prev) =>
        prev?.blockId === blockId
          ? null
          : { blockId, audioStartMs: Math.round(rawStart), topPx, kind: blockKind },
      );
    };

    trackEl.addEventListener('click', handleReadModeBlockClick);
    return () => {
      trackEl.removeEventListener('click', handleReadModeBlockClick);
    };
  }, [lastPeekEndedAtRef, lectureId, mode]);

  useEffect(() => {
    slashSelectionRef.current = null;
    setSlashMenuVisible(false);
  }, [lectureId, mode, setSlashMenuVisible]);

  useEffect(() => {
    if (!slashMenuOpen) return;
    setSlashMenuActiveIndex(0);
    slashMenuFirstItemRef.current?.focus();
  }, [slashMenuOpen]);

  useEffect(() => {
    if (!slashMenuOpen) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setSlashMenuVisible(false);
      editor?.commands.focus();
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  }, [editor, slashMenuOpen, setSlashMenuVisible]);

  useEffect(() => {
    if (!slashMenuOpen) return;
    const handleOutsidePointer = (event: PointerEvent) => {
      if (!slashMenuRef.current?.contains(event.target as Node)) setSlashMenuVisible(false);
    };
    const handleWindowBlur = () => setSlashMenuVisible(false);
    document.addEventListener('pointerdown', handleOutsidePointer, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      window.removeEventListener('blur', handleWindowBlur);
      document.removeEventListener('pointerdown', handleOutsidePointer, true);
    };
  }, [slashMenuOpen, setSlashMenuVisible]);

  useLayoutEffect(() => {
    if (!slashMenuOpen || !editor || editor.isDestroyed) return;
    const frame = editorFrameRef.current;
    const menu = slashMenuRef.current;
    const context = slashMenuContextRef.current;
    if (!frame || !menu || !context) return;
    const viewport = window.visualViewport;

    const updatePlacement = () => {
      if (editor.isDestroyed) return;
      const position = Math.min(context.anchorPos, editor.state.doc.content.size);
      let anchor: RectEdges;
      try {
        anchor = editor.view.coordsAtPos(position);
      } catch {
        return;
      }
      const frameRect = frame.getBoundingClientRect();
      const overlay = bottomOverlayRef?.current?.getBoundingClientRect();
      const bottom = overlay && overlay.height > 0
        ? Math.min(frameRect.bottom, overlay.top)
        : frameRect.bottom;
      const contentTop = scrollContainerRef.current?.getBoundingClientRect().top;
      if (anchor.top === 0 && anchor.bottom === 0 && anchor.left === 0 && anchor.right === 0) {
        anchor = resolveSlashMenuAnchor(
          editor.view.dom.getBoundingClientRect(),
          proseHostRef.current?.getBoundingClientRect(),
          frameRect,
        );
      }
      const width = viewport?.width ?? window.innerWidth;
      menu.style.maxWidth = `${Math.max(0, width - 24)}px`;
      const menuRect = menu.getBoundingClientRect();
      const naturalHeight = measureSlashMenuNaturalHeight(
        menu.scrollHeight,
        menu.offsetHeight,
        menu.clientHeight,
        menuRect.height,
      );
      const placement = placeSlashMenu(
        anchor,
        { top: frameRect.top, left: frameRect.left, bottom, contentTop },
        { width: menuRect.width, height: naturalHeight },
        {
          width,
          height: viewport?.height ?? window.innerHeight,
          left: viewport?.offsetLeft,
          top: viewport?.offsetTop,
        },
      );
      setSlashMenuPlacement((previous) =>
        previous.left === placement.left && previous.top === placement.top &&
        previous.maxHeight === placement.maxHeight && previous.side === placement.side
          ? previous
          : placement,
      );
    };
    updatePlacement();

    let frameId: number | null = null;
    const schedulePlacement = () => {
      if (frameId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId);
      }
      if (typeof requestAnimationFrame === 'function') {
        frameId = requestAnimationFrame(() => {
          frameId = null;
          updatePlacement();
        });
      } else {
        updatePlacement();
      }
    };
    window.addEventListener('resize', schedulePlacement);
    window.addEventListener('scroll', schedulePlacement, true);
    viewport?.addEventListener('resize', schedulePlacement);
    viewport?.addEventListener('scroll', schedulePlacement);
    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(schedulePlacement);
    resizeObserver?.observe(menu);
    resizeObserver?.observe(frame);
    if (bottomOverlayRef?.current) resizeObserver?.observe(bottomOverlayRef.current);
    return () => {
      window.removeEventListener('resize', schedulePlacement);
      window.removeEventListener('scroll', schedulePlacement, true);
      viewport?.removeEventListener('resize', schedulePlacement);
      viewport?.removeEventListener('scroll', schedulePlacement);
      resizeObserver?.disconnect();
      if (frameId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId);
      }
    };
  }, [editor, slashMenuOpen, bottomOverlayRef]);

  // Track active Vietnamese Telex/VNI IME composition window and flush deferred AI patches right after compositionend
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;

    const flushOrRetry = (attempt = 0) => {
      if (editor.isDestroyed) {
        clearDeferredCompositionPatches();
        staleCompositionClearedRef.current = false;
        return;
      }
      if (isComposingRef.current || editor.view.composing) {
        if (attempt >= MAX_DEFERRED_COMPOSITION_FLUSH_ATTEMPTS) {
          if (isComposingRef.current || modeRef.current === 'edit') return;
          const endedBlockId = pendingCompositionEndedBlockRef.current;
          pendingCompositionEndedBlockRef.current = undefined;
          staleCompositionClearedRef.current = true;
          editSync.flushAll(editor, true);
          editorAttachmentRef.current?.notifyCompositionEnd(endedBlockId);
          const activeLecture = lectureIdRef.current;
          const matching = deferredCompositionPatchesRef.current
            .filter((entry) => entry.lectureId === activeLecture)
            .map((entry) => entry.delta);
          deferredCompositionPatchesRef.current = [];
          deferredCompositionIdsRef.current.clear();
          if (activeLecture && matching.length > 0) {
            applyMutationsRef.current?.(editor, activeLecture, matching, true);
          }
          applyPendingHydrateSyncRef.current?.(editor, true);
          return;
        }
        deferredFlushTimerRef.current = setTimeout(() => {
          deferredFlushTimerRef.current = null;
          flushOrRetry(attempt + 1);
        }, DEFERRED_COMPOSITION_FLUSH_DELAY_MS);
        return;
      }
      const endedBlockId = pendingCompositionEndedBlockRef.current;
      pendingCompositionEndedBlockRef.current = undefined;
      editorAttachmentRef.current?.notifyCompositionEnd(endedBlockId);
      editSync.flushAll(editor);
      const queued = deferredCompositionPatchesRef.current;
      if (queued.length === 0) {
        applyPendingHydrateSyncRef.current?.(editor);
        return;
      }
      deferredCompositionPatchesRef.current = [];
      deferredCompositionIdsRef.current.clear();
      const activeLecture = lectureIdRef.current;
      if (activeLecture) {
        const matching = queued
          .filter((entry) => entry.lectureId === activeLecture)
          .map((entry) => entry.delta);
        if (matching.length > 0) {
          applyMutationsRef.current?.(editor, activeLecture, matching);
        }
      }
      applyPendingHydrateSyncRef.current?.(editor);
    };

    const scheduleFlushDeferredPatches = (deferFirstTick = false) => {
      if (deferredFlushTimerRef.current !== null) {
        clearTimeout(deferredFlushTimerRef.current);
        deferredFlushTimerRef.current = null;
      }
      if (deferFirstTick) {
        deferredFlushTimerRef.current = setTimeout(() => {
          deferredFlushTimerRef.current = null;
          flushOrRetry();
        }, DEFERRED_COMPOSITION_FLUSH_DELAY_MS);
        return;
      }
      flushOrRetry();
    };
    scheduleFlushDeferredPatchesRef.current = scheduleFlushDeferredPatches;

    const handleCompositionStart = () => {
      staleCompositionClearedRef.current = false;
      isComposingRef.current = true;
      composingBlockIdRef.current = resolveSelectionBlockId(editor);
      if (deferredFlushTimerRef.current !== null) {
        clearTimeout(deferredFlushTimerRef.current);
        deferredFlushTimerRef.current = null;
      }
    };

    const handleCompositionEnd = () => {
      const endedId = composingBlockIdRef.current ?? resolveSelectionBlockId(editor) ?? undefined;
      isComposingRef.current = false;
      composingBlockIdRef.current = null;
      pendingCompositionEndedBlockRef.current = endedId;
      // Defer initial flush by 1 tick so WebKit DOMObserver/input commits & locks via editSync first
      scheduleFlushDeferredPatches(true);
    };

    const handleBlur = () => {
      const endedId = composingBlockIdRef.current ?? undefined;
      isComposingRef.current = false;
      composingBlockIdRef.current = null;
      pendingCompositionEndedBlockRef.current = endedId;
      scheduleFlushDeferredPatches(false);
    };

    dom.addEventListener('compositionstart', handleCompositionStart);
    dom.addEventListener('compositionend', handleCompositionEnd);
    dom.addEventListener('blur', handleBlur);
    return () => {
      dom.removeEventListener('compositionstart', handleCompositionStart);
      dom.removeEventListener('compositionend', handleCompositionEnd);
      dom.removeEventListener('blur', handleBlur);
      scheduleFlushDeferredPatchesRef.current = null;
      staleCompositionClearedRef.current = false;
      isComposingRef.current = false;
      composingBlockIdRef.current = null;
      clearDeferredCompositionPatches();
    };
  }, [editor]);

  // Sync editable state and notify NodeViews immediately
  useEffect(() => {
    if (!editor) return;
    const isEditing = mode === 'edit';
    if (!isEditing) {
      editSync.flushAll(editor);
      const wasComposing = isComposingRef.current || editor.view.composing;
      if (wasComposing) {
        pendingCompositionEndedBlockRef.current =
          composingBlockIdRef.current ?? resolveSelectionBlockId(editor) ?? undefined;
        isComposingRef.current = false;
        composingBlockIdRef.current = null;
        scheduleFlushDeferredPatchesRef.current?.(editor.view.composing);
      }
      if (mode === 'live' && pendingHydrateSyncRef.current) {
        applyPendingHydrateSyncRef.current?.(editor);
      } else if (
        !pendingHydrateSyncRef.current &&
        !wasComposing &&
        deferredCompositionPatchesRef.current.length > 0
      ) {
        scheduleFlushDeferredPatchesRef.current?.(editor.view.composing);
      }
    }
    editor.setEditable(isEditing, false);
    const tr = editor.state.tr
      .setMeta('editableChange', isEditing ? 'edit' : mode)
      .setMeta('addToHistory', false);
    editor.view.dispatch(tr);
  }, [editor, editSync, mode]);

  // Force nodeViews re-render when theme changes (Shiki Light <-> Dark)
  useEffect(() => {
    if (!editor) return;
    const tr = editor.state.tr.setMeta('themeChange', theme).setMeta('addToHistory', false);
    editor.view.dispatch(tr);
  }, [editor, theme]);

  const onSaveAnchorRef = useRef(onSaveAnchor);
  onSaveAnchorRef.current = onSaveAnchor;

  // Initialize DiffEngine & ScrollAnchorController
  useEffect(() => {
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl) return;

    const engine = new DiffEngine({
      getContainer: () => proseHostRef.current,
    });
    diffEngineRef.current = engine;

    const anchorCtrl = new ScrollAnchorController({
      scrollElement: scrollEl,
      contentElement: proseHostRef.current,
      liveMode: modeRef.current === 'live',
      onPinnedChange: setIsPinned,
      onSaveAnchor: (blockId) => {
        if (lectureIdRef.current) {
          onSaveAnchorRef.current?.(lectureIdRef.current, blockId);
        }
      },
    });
    scrollAnchorRef.current = anchorCtrl;

    return () => {
      engine.dispose();
      diffEngineRef.current = null;
      anchorCtrl.dispose();
      scrollAnchorRef.current = null;
    };
  }, []);

  // Keep ScrollAnchorController liveMode in sync and snap to bottom on edit -> live when pinned
  useEffect(() => {
    const prevMode = prevModeRef.current;
    prevModeRef.current = mode;
    scrollAnchorRef.current?.setLiveMode(mode === 'live');
    if (
      prevMode === 'edit' &&
      mode === 'live' &&
      scrollAnchorRef.current?.isPinned() &&
      !restoreAnchorBlockIdRef.current &&
      !highlightedBlockIdRef.current
    ) {
      scrollAnchorRef.current.notifyContentMutated(true);
    }
  }, [mode]);

  // Hydrate full document ONLY on lectureId or hydrateGeneration changes (never during/after ApplyPatchOps)
  useEffect(() => {
    if (!editor) return;
    const sig = computeBlocksSignature(lectureId, blocks);
    const hasHighlightedTarget = Boolean(
      highlightedBlockId && blocks.some((b) => b.id === highlightedBlockId),
    );

    if (hydratedLectureRef.current === undefined) {
      hydratedLectureRef.current = lectureId;
      hydratedGenRef.current = hydrateGeneration;
      blocksSignatureRef.current = sig;
      scrollAnchorRef.current?.refreshObservedBlocks();
      syncVisualBlocks(editor);
      return;
    }

    if (hydratedLectureRef.current !== lectureId) {
      editSync.flushAll(editor);
      resetLivePipelineState(true);
      isComposingRef.current = false;
      composingBlockIdRef.current = null;
      pendingHydrateSyncRef.current = false;
      hydratedLectureRef.current = lectureId;
      hydratedGenRef.current = hydrateGeneration;
      blocksSignatureRef.current = sig;
      replaceEditorContentWithoutHistory(editor, blocks, true);
      scrollAnchorRef.current?.resetPinned(true);
      if (restoreAnchorBlockId || hasHighlightedTarget) {
        scrollAnchorRef.current?.refreshObservedBlocks();
      } else if (modeRef.current === 'live') {
        scrollAnchorRef.current?.notifyContentMutated(true);
        const targetLectureId = lectureId;
        queueMicrotask(() => {
          const syncAfterPortals = () => {
            if (
              hydratedLectureRef.current === targetLectureId &&
              modeRef.current === 'live' &&
              scrollAnchorRef.current?.isPinned() &&
              !restoreAnchorBlockIdRef.current &&
              !highlightedBlockIdRef.current
            ) {
              scrollAnchorRef.current.notifyContentMutated(true);
            }
          };
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(syncAfterPortals);
          } else {
            syncAfterPortals();
          }
        });
      } else {
        scrollAnchorRef.current?.refreshObservedBlocks();
        scrollAnchorRef.current?.resetToTop();
      }
      syncVisualBlocks(editor);
      return;
    }

    if (hydrateGeneration !== undefined) {
      if (hydrateGeneration === hydratedGenRef.current) {
        if (appliedAttachedDeltaSinceHydrateRef.current) {
          appliedAttachedDeltaSinceHydrateRef.current = false;
          blocksSignatureRef.current = sig;
        }
        return;
      }
      if (pendingPatch) return;
      appliedAttachedDeltaSinceHydrateRef.current = false;
      hydratedGenRef.current = hydrateGeneration;
      appliedPatchRevisionsRef.current.clear();
      if (sig === blocksSignatureRef.current) {
        syncVisualBlocks(editor);
        return;
      }
      blocksSignatureRef.current = sig;
      if (modeRef.current === 'live') {
        pendingHydrateSyncRef.current = true;
        applyPendingHydrateSyncRef.current?.(editor);
      } else {
        pendingHydrateSyncRef.current = true;
        if (restoreAnchorBlockId || hasHighlightedTarget) {
          scrollAnchorRef.current?.refreshObservedBlocks();
        }
      }
      syncVisualBlocks(editor);
      return;
    }

    if (appliedAttachedDeltaSinceHydrateRef.current) {
      appliedAttachedDeltaSinceHydrateRef.current = false;
      blocksSignatureRef.current = sig;
      syncVisualBlocks(editor);
      return;
    }

    if (pendingPatch || sig === blocksSignatureRef.current) return;
    blocksSignatureRef.current = sig;
    appliedPatchRevisionsRef.current.clear();
    if (modeRef.current === 'live') {
      pendingHydrateSyncRef.current = true;
      applyPendingHydrateSyncRef.current?.(editor);
    } else {
      pendingHydrateSyncRef.current = true;
    }
    syncVisualBlocks(editor);
  }, [editor, editSync, lectureId, hydrateGeneration, blocks, pendingPatch, restoreAnchorBlockId, highlightedBlockId]);

  const lastForceSyncNonceRef = useRef(forceSyncNonce);
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (forceSyncNonce === lastForceSyncNonceRef.current) return;
    lastForceSyncNonceRef.current = forceSyncNonce;
    editSync.clearPendingEdits();
    resetLivePipelineState(true);
    pendingHydrateSyncRef.current = false;
    hydratedLectureRef.current = lectureId;
    hydratedGenRef.current = hydrateGeneration;
    blocksSignatureRef.current = computeBlocksSignature(lectureId, blocksRef.current);
    const snap = scrollAnchorRef.current?.captureViewportAnchor();
    replaceEditorContentWithoutHistory(editor, blocksRef.current, true);
    if (snap && scrollAnchorRef.current) {
      scrollAnchorRef.current.restoreViewportAnchor(snap);
      scrollAnchorRef.current.schedulePostPortalAnchorRestore(snap);
    }
    syncVisualBlocks(editor);
  }, [editor, editSync, forceSyncNonce, hydrateGeneration, lectureId, blocks]);

  // Restore saved scroll anchor independently so StrictMode remounts re-schedule cleanly
  useEffect(() => {
    if (!editor || !restoreAnchorBlockId) return;
    const ctrl = scrollAnchorRef.current;
    if (!ctrl) return;
    ctrl.restoreAnchor(restoreAnchorBlockId, () => {
      onAnchorRestoredRef.current?.();
    });
    return () => {
      ctrl.cancelRestoreAnchor();
    };
  }, [editor, lectureId, hydrateGeneration, restoreAnchorBlockId]);

  const applyPatchMutations = (
    targetEditor: Editor,
    targetLectureId: string,
    mutations: readonly BlockDelta[],
    allowStaleComposition = false,
  ) => {
    const engine = diffEngineRef.current;
    const retractBatch: RetractRequest[] = [];
    const queuedRetractIds = new Set<string>();
    const cancelQueuedRetract = (blockId: string) => {
      if (!queuedRetractIds.delete(blockId)) return;
      for (let i = retractBatch.length - 1; i >= 0; i -= 1) {
        if (retractBatch[i]!.blockId === blockId) {
          retractBatch.splice(i, 1);
        }
      }
      editSync.unmarkRetracting(blockId);
    };
    const flushRetractBatch = () => {
      if (retractBatch.length === 0) return;
      const items = retractBatch.splice(0, retractBatch.length);
      queuedRetractIds.clear();
      if (engine) {
        engine.animateRetractBatch(items);
      } else {
        for (const item of items) {
          item.onCommitDelete();
        }
      }
    };

    const isRetractingWithoutReplacement = (blockId: string): boolean =>
      !retractedSlotRef.current.has(blockId) &&
      (queuedRetractIds.has(blockId) || Boolean(engine?.isRetracting(blockId)));

    const anchorState: DeferredAnchorState = {
      pendingReplacements: pendingReplacementsRef.current,
      retractedSlot: retractedSlotRef.current,
      get pendingDeferredInserts() {
        return pendingDeferredInsertsRef.current;
      },
      replacedDeferred: replacedDeferredRef.current,
      isRetractingWithoutReplacement,
    };

    const resolveEffectiveAfterTarget = (
      rawAfterId: string | null | undefined,
      prependIfNull = false,
    ) => resolveEffectiveTarget(anchorState, rawAfterId, prependIfNull);

    const isBlockUserProtected = (blockId: string): boolean =>
      isNodeUserLocked(targetEditor.state.doc, blockId) || editSync.isBlockPendingEdit(blockId);

    const activeComposingBlockId = getActiveComposingBlockId(
      targetEditor,
      allowStaleComposition,
    );

    const resolveFoldLead = (blockId: string): string | undefined => {
      const entry = outageFoldMapRef.current.get(blockId);
      return entry?.role === 'follower' ? entry.groupId : undefined;
    };

    // For off-screen above-viewport audio recovery while unpinned, skip invisible retract/insert
    // animation timers and splice the entire recovery batch synchronously inside ONE
    // ViewportAnchor lock so lower reading blocks never shift.
    const offscreenRecoveryIds = new Set<string>();
    const offscreenReplaceLeadIds = new Set<string>();
    let batchHasOffscreenRecovery = false;
    const batchScrollAnchor = scrollAnchorRef.current;
    if (batchScrollAnchor && !batchScrollAnchor.isPinned()) {
      for (const m of mutations) {
        if (m.type === 'replace' && m.reason === 'audio_recovery') {
          if (batchScrollAnchor.isBlockAboveViewport(m.retractedBlockId, resolveFoldLead(m.retractedBlockId))) {
            batchHasOffscreenRecovery = true;
            offscreenReplaceLeadIds.add(m.retractedBlockId);
            offscreenRecoveryIds.add(m.retractedBlockId);
            offscreenRecoveryIds.add(m.replacement.id);
          }
        } else if (
          m.type === 'retract' &&
          (m.reason === 'audio_recovery_merged' || m.reason === 'audio_recovery_deduped') &&
          batchScrollAnchor.isBlockAboveViewport(m.blockId, resolveFoldLead(m.blockId))
        ) {
          batchHasOffscreenRecovery = true;
          offscreenRecoveryIds.add(m.blockId);
        } else if (
          m.type === 'insert' &&
          batchHasOffscreenRecovery &&
          m.afterBlockId &&
          offscreenRecoveryIds.has(m.afterBlockId)
        ) {
          offscreenRecoveryIds.add(m.block.id);
        }
      }
      if (batchHasOffscreenRecovery) {
        for (const m of mutations) {
          if (m.type === 'update' && batchScrollAnchor.isBlockAboveViewport(m.block.id)) {
            offscreenRecoveryIds.add(m.block.id);
          }
        }
      }
    }
    const batchAnchorSnapshot =
      batchHasOffscreenRecovery && batchScrollAnchor
        ? batchScrollAnchor.captureViewportAnchor(offscreenRecoveryIds)
        : null;

    for (const delta of mutations) {
      if (
        activeComposingBlockId !== null &&
        shouldDeferMutationForComposition(
          delta,
          activeComposingBlockId,
          deferredCompositionIdsRef.current,
        )
      ) {
        deferredCompositionPatchesRef.current.push({ lectureId: targetLectureId, delta });
        trackDeferredMutationIds(delta, deferredCompositionIdsRef.current);
        continue;
      }

      switch (delta.type) {
        case 'insert': {
          nextBlockMutationToken(delta.block.id);
          replacedDeferredRef.current.delete(delta.block.id);
          cancelQueuedRetract(delta.block.id);
          if (engine?.isRetracting(delta.block.id)) {
            editSync.unmarkRetracting(delta.block.id);
          }
          if (retractedSlotRef.current.get(delta.block.id) === delta.block.id) {
            retractedSlotRef.current.delete(delta.block.id);
            pendingReplacementsRef.current.delete(delta.block.id);
          }
          const firstSortKey = getFirstDocSortKey(targetEditor.state.doc);
          const shouldPrepend =
            delta.afterBlockId == null &&
            Boolean(firstSortKey) &&
            Boolean(delta.block.sortKey) &&
            delta.block.sortKey < firstSortKey;
          if (offscreenRecoveryIds.has(delta.block.id)) {
            const resolved = resolveEffectiveAfterTarget(delta.afterBlockId, shouldPrepend);
            insertBlockIntoEditor(targetEditor, delta.block, resolved.afterBlockId, {
              prependIfNull: resolved.prependIfNull,
            });
            scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
          } else if (engine) {
            const deferredEntry: DeferredInsertEntry = {
              block: delta.block,
              blockId: delta.block.id,
              afterBlockId: delta.afterBlockId,
              prependIfNull: shouldPrepend,
            };
            pendingDeferredInsertsRef.current.set(delta.block.id, deferredEntry);
            engine.animateInsert(delta.block.id, () => {
              const currentId = deferredEntry.blockId;
              const latest = pendingDeferredInsertsRef.current.get(currentId);
              pendingDeferredInsertsRef.current.delete(currentId);
              if (targetEditor.isDestroyed) return;
              const targetEntry = latest ?? deferredEntry;
              const resolved = resolveEffectiveAfterTarget(
                targetEntry.afterBlockId,
                targetEntry.prependIfNull,
              );
              const insertExcludes = new Set<string>([targetEntry.block.id]);
              const insertFn = () => {
                insertBlockIntoEditor(targetEditor, targetEntry.block, resolved.afterBlockId, {
                  prependIfNull: resolved.prependIfNull,
                });
              };
              if (scrollAnchorRef.current) {
                scrollAnchorRef.current.runPreservingViewportAnchor(insertFn, insertExcludes);
              } else {
                insertFn();
              }
              scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
            });
          } else {
            const resolved = resolveEffectiveAfterTarget(delta.afterBlockId, shouldPrepend);
            const insertExcludes = new Set<string>([delta.block.id]);
            const insertFn = () => {
              insertBlockIntoEditor(targetEditor, delta.block, resolved.afterBlockId, {
                prependIfNull: resolved.prependIfNull,
              });
            };
            if (scrollAnchorRef.current) {
              scrollAnchorRef.current.runPreservingViewportAnchor(insertFn, insertExcludes);
            } else {
              insertFn();
            }
            scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
          }
          break;
        }
        case 'update': {
          if (
            delta.block.status !== 'user_locked' &&
            isBlockUserProtected(delta.block.id)
          ) {
            break;
          }
          const pendingRep = pendingReplacementsRef.current.get(delta.block.id);
          const pendingIns = pendingDeferredInsertsRef.current.get(delta.block.id);
          if (pendingRep) {
            if (
              pendingRep.block.status === 'user_locked' &&
              delta.block.status !== 'user_locked'
            ) {
              break;
            }
            if (delta.block.id !== pendingRep.retractedBlockId) {
              nextBlockMutationToken(delta.block.id);
            }
            pendingRep.block = delta.block;
          } else if (pendingIns && engine?.hasPendingInsert(delta.block.id)) {
            if (
              pendingIns.block.status === 'user_locked' &&
              delta.block.status !== 'user_locked'
            ) {
              break;
            }
            nextBlockMutationToken(delta.block.id);
            pendingIns.block = delta.block;
          } else if (!replacedDeferredRef.current.has(delta.block.id)) {
            nextBlockMutationToken(delta.block.id);
            cancelQueuedRetract(delta.block.id);
            if (engine?.isRetracting(delta.block.id)) {
              editSync.unmarkRetracting(delta.block.id);
            }
            if (batchAnchorSnapshot && offscreenRecoveryIds.has(delta.block.id)) {
              updateBlockInEditor(targetEditor, delta.block);
            } else if (scrollAnchorRef.current) {
              const updateExcludes = new Set<string>([delta.block.id]);
              scrollAnchorRef.current.runPreservingViewportAnchor(
                () => updateBlockInEditor(targetEditor, delta.block),
                updateExcludes,
              );
            } else {
              updateBlockInEditor(targetEditor, delta.block);
            }
            scrollAnchorRef.current?.refreshObservedBlocks();
          }
          break;
        }
        case 'retract': {
          const isExplicitDelete = explicitlyDeletedBlockIdsRef.current.delete(delta.blockId);
          if (!isExplicitDelete && isBlockUserProtected(delta.blockId)) {
            break;
          }
          editSync.cancelPendingForBlock(delta.blockId);
          if (isExplicitDelete) {
            nextBlockMutationToken(delta.blockId);
            cancelQueuedRetract(delta.blockId);
            deleteBlockFromEditor(targetEditor, delta.blockId, { force: true });
            scrollAnchorRef.current?.refreshObservedBlocks();
            break;
          }
          const pendingRep = pendingReplacementsRef.current.get(delta.blockId);
          if (pendingRep) {
            if (delta.blockId !== pendingRep.retractedBlockId) {
              nextBlockMutationToken(delta.blockId);
            }
            const resolved = resolveRetractedPredecessor(
              anchorState,
              targetEditor.state.doc,
              delta.blockId,
            );
            if (resolved.found && resolved.prevBlockId !== delta.blockId) {
              replacedDeferredRef.current.set(delta.blockId, resolved.prevBlockId);
            }
            if (pendingRep.retractedBlockId !== delta.blockId) {
              replacedDeferredRef.current.set(pendingRep.retractedBlockId, delta.blockId);
            }
            pendingReplacementsRef.current.delete(delta.blockId);
            if (retractedSlotRef.current.get(pendingRep.retractedBlockId) === delta.blockId) {
              retractedSlotRef.current.delete(pendingRep.retractedBlockId);
            }
            break;
          }
          const cancelledDeferred = pendingDeferredInsertsRef.current.get(delta.blockId);
          if (cancelledDeferred && engine?.cancelPendingInsert(delta.blockId)) {
            nextBlockMutationToken(delta.blockId);
            const resolved = resolveRetractedPredecessor(
              anchorState,
              targetEditor.state.doc,
              delta.blockId,
              {
                rawAfterId: cancelledDeferred.afterBlockId,
                prependIfNull: cancelledDeferred.prependIfNull,
              },
            );
            if (resolved.found && resolved.prevBlockId !== delta.blockId) {
              replacedDeferredRef.current.set(delta.blockId, resolved.prevBlockId);
            }
            pendingDeferredInsertsRef.current.delete(delta.blockId);
            if (findBlockRange(targetEditor.state.doc, delta.blockId)) {
              const retractExcludes = new Set<string>([delta.blockId]);
              if (scrollAnchorRef.current) {
                scrollAnchorRef.current.runPreservingViewportAnchor(
                  () => deleteBlockFromEditor(targetEditor, delta.blockId, { force: true }),
                  retractExcludes,
                );
              } else {
                deleteBlockFromEditor(targetEditor, delta.blockId, { force: true });
              }
              scrollAnchorRef.current?.refreshObservedBlocks();
              editSync.unmarkRetracting(delta.blockId);
            }
            break;
          }
          if (batchAnchorSnapshot && offscreenRecoveryIds.has(delta.blockId)) {
            nextBlockMutationToken(delta.blockId);
            cancelQueuedRetract(delta.blockId);
            const resolved = resolveRetractedPredecessor(
              anchorState,
              targetEditor.state.doc,
              delta.blockId,
            );
            if (resolved.found && resolved.prevBlockId !== delta.blockId) {
              replacedDeferredRef.current.set(delta.blockId, resolved.prevBlockId);
            }
            deleteBlockFromEditor(targetEditor, delta.blockId, { force: true });
            scrollAnchorRef.current?.refreshObservedBlocks();
            break;
          }
          const prevToken = retractTokenByBlockIdRef.current.get(delta.blockId);
          const prevActiveRetractToken = activeRetractTokenByBlockIdRef.current.get(delta.blockId);
          const hasActivePlainRetract =
            prevToken !== undefined &&
            prevActiveRetractToken !== undefined &&
            prevActiveRetractToken === prevToken;
          if (
            !queuedRetractIds.has(delta.blockId) &&
            engine?.isRetracting(delta.blockId) &&
            !hasActivePlainRetract
          ) {
            nextBlockMutationToken(delta.blockId);
            cancelQueuedRetract(delta.blockId);
            const resolved = resolveRetractedPredecessor(
              anchorState,
              targetEditor.state.doc,
              delta.blockId,
            );
            if (resolved.found && resolved.prevBlockId !== delta.blockId) {
              replacedDeferredRef.current.set(delta.blockId, resolved.prevBlockId);
            }
            const retractExcludes = new Set<string>([delta.blockId]);
            if (scrollAnchorRef.current) {
              scrollAnchorRef.current.runPreservingViewportAnchor(
                () => deleteBlockFromEditor(targetEditor, delta.blockId, { force: true }),
                retractExcludes,
              );
            } else {
              deleteBlockFromEditor(targetEditor, delta.blockId, { force: true });
            }
            scrollAnchorRef.current?.refreshObservedBlocks();
            editSync.unmarkRetracting(delta.blockId);
            break;
          }
          if (!queuedRetractIds.has(delta.blockId)) {
            const retractToken = nextBlockMutationToken(delta.blockId);
            activeRetractTokenByBlockIdRef.current.set(delta.blockId, retractToken);
            const resolved = resolveRetractedPredecessor(
              anchorState,
              targetEditor.state.doc,
              delta.blockId,
            );
            if (resolved.found && resolved.prevBlockId !== delta.blockId) {
              replacedDeferredRef.current.set(delta.blockId, resolved.prevBlockId);
            }
            editSync.markRetracting(delta.blockId);
            queuedRetractIds.add(delta.blockId);
            retractBatch.push({
              blockId: delta.blockId,
              onCommitDelete: () => {
                const currentToken = retractTokenByBlockIdRef.current.get(delta.blockId);
                const activeRetractToken = activeRetractTokenByBlockIdRef.current.get(delta.blockId);
                if (
                  currentToken === undefined ||
                  activeRetractToken === undefined ||
                  activeRetractToken !== currentToken
                ) {
                  return;
                }
                activeRetractTokenByBlockIdRef.current.delete(delta.blockId);
                if (!targetEditor.isDestroyed) {
                  const retractExcludes = new Set<string>([delta.blockId]);
                  if (scrollAnchorRef.current) {
                    scrollAnchorRef.current.runPreservingViewportAnchor(
                      () => deleteBlockFromEditor(targetEditor, delta.blockId, { force: true }),
                      retractExcludes,
                    );
                  } else {
                    deleteBlockFromEditor(targetEditor, delta.blockId, { force: true });
                  }
                  scrollAnchorRef.current?.refreshObservedBlocks();
                }
                editSync.unmarkRetracting(delta.blockId);
              },
            });
          }
          break;
        }
        case 'replace': {
          if (
            isBlockUserProtected(delta.retractedBlockId) ||
            (delta.replacement.id !== delta.retractedBlockId &&
              isBlockUserProtected(delta.replacement.id))
          ) {
            break;
          }
          cancelQueuedRetract(delta.retractedBlockId);
          cancelQueuedRetract(delta.replacement.id);
          replacedDeferredRef.current.delete(delta.replacement.id);
          const retractToken = nextBlockMutationToken(delta.retractedBlockId);
          if (delta.replacement.id !== delta.retractedBlockId) {
            nextBlockMutationToken(delta.replacement.id);
          }
          editSync.cancelPendingForBlock(delta.retractedBlockId);
          flushRetractBatch();
          const chainedPending = pendingReplacementsRef.current.get(delta.retractedBlockId);
          if (chainedPending) {
            pendingReplacementsRef.current.delete(delta.retractedBlockId);
            pendingReplacementsRef.current.set(delta.replacement.id, {
              block: delta.replacement,
              retractedBlockId: chainedPending.retractedBlockId,
            });
            retractedSlotRef.current.set(chainedPending.retractedBlockId, delta.replacement.id);
            replacedDeferredRef.current.set(delta.retractedBlockId, delta.replacement.id);
            break;
          }

          const pendingDeferred = pendingDeferredInsertsRef.current.get(delta.retractedBlockId);
          if (
            pendingDeferred &&
            engine?.replacePendingInsert(delta.retractedBlockId, delta.replacement.id)
          ) {
            const rebuilt = new Map<string, DeferredInsertEntry>();
            for (const [k, v] of pendingDeferredInsertsRef.current) {
              if (k === delta.retractedBlockId) {
                v.blockId = delta.replacement.id;
                v.block = delta.replacement;
                rebuilt.set(delta.replacement.id, v);
              } else {
                rebuilt.set(k, v);
              }
            }
            pendingDeferredInsertsRef.current = rebuilt;
            replacedDeferredRef.current.set(delta.retractedBlockId, delta.replacement.id);
            break;
          }

          const existing = findBlockRange(targetEditor.state.doc, delta.retractedBlockId);
          const initialPreceding = findPrecedingBlockId(
            targetEditor.state.doc,
            delta.retractedBlockId,
          );
          const isOffscreenAudioRecovery = offscreenReplaceLeadIds.has(delta.retractedBlockId);
          if (isOffscreenAudioRecovery) {
            onAboveViewportRecoveryRef.current?.({
              lectureId: targetLectureId,
              blockId: delta.replacement.id,
              startMs: delta.replacement.audioStartMs,
              endMs: delta.replacement.audioEndMs,
            });
          }
          if (
            engine &&
            existing &&
            !isOffscreenAudioRecovery &&
            !engine.isRetracting(delta.retractedBlockId)
          ) {
            editSync.markRetracting(delta.retractedBlockId);
            pendingReplacementsRef.current.set(delta.replacement.id, {
              block: delta.replacement,
              retractedBlockId: delta.retractedBlockId,
            });
            retractedSlotRef.current.set(delta.retractedBlockId, delta.replacement.id);

            engine.animateRetract(delta.retractedBlockId, () => {
              if (retractTokenByBlockIdRef.current.get(delta.retractedBlockId) !== retractToken) {
                return;
              }
              if (targetEditor.isDestroyed) {
                editSync.unmarkRetracting(delta.retractedBlockId);
                return;
              }
              const currentPreceding = findPrecedingBlockId(
                targetEditor.state.doc,
                delta.retractedBlockId,
              );
              const { found, prevBlockId } = currentPreceding.found
                ? currentPreceding
                : initialPreceding;
              const replaceExcludes = new Set<string>([delta.retractedBlockId, delta.replacement.id]);
              if (scrollAnchorRef.current) {
                scrollAnchorRef.current.runPreservingViewportAnchor(
                  () => deleteBlockFromEditor(targetEditor, delta.retractedBlockId, { force: true }),
                  replaceExcludes,
                );
              } else {
                deleteBlockFromEditor(targetEditor, delta.retractedBlockId, { force: true });
              }
              editSync.unmarkRetracting(delta.retractedBlockId);

              const activeRepId = retractedSlotRef.current.get(delta.retractedBlockId);
              retractedSlotRef.current.delete(delta.retractedBlockId);
              const pendingEntry = activeRepId
                ? pendingReplacementsRef.current.get(activeRepId)
                : undefined;

              if (pendingEntry) {
                const deferredEntry: DeferredInsertEntry = {
                  block: pendingEntry.block,
                  blockId: pendingEntry.block.id,
                  afterBlockId: prevBlockId,
                  prependIfNull: found && prevBlockId === null,
                };
                pendingDeferredInsertsRef.current.set(pendingEntry.block.id, deferredEntry);
                engine.animateInsert(pendingEntry.block.id, () => {
                  const currentId = deferredEntry.blockId;
                  const latest = pendingDeferredInsertsRef.current.get(currentId);
                  pendingDeferredInsertsRef.current.delete(currentId);
                  if (targetEditor.isDestroyed) return;
                  const targetEntry = latest ?? deferredEntry;
                  const resolved = resolveEffectiveAfterTarget(
                    targetEntry.afterBlockId,
                    targetEntry.prependIfNull,
                  );
                  const repInsertExcludes = new Set<string>([targetEntry.block.id]);
                  const doRepInsert = () => {
                    insertBlockIntoEditor(targetEditor, targetEntry.block, resolved.afterBlockId, {
                      prependIfNull: resolved.prependIfNull,
                    });
                  };
                  if (scrollAnchorRef.current) {
                    scrollAnchorRef.current.runPreservingViewportAnchor(doRepInsert, repInsertExcludes);
                  } else {
                    doRepInsert();
                  }
                  syncVisualBlocks(targetEditor);
                  scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
                });
              }
              if (activeRepId) {
                pendingReplacementsRef.current.delete(activeRepId);
                if (activeRepId !== delta.retractedBlockId) {
                  replacedDeferredRef.current.set(delta.retractedBlockId, activeRepId);
                }
              }
              syncVisualBlocks(targetEditor);
              scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
            });
          } else {
            const staleRepId = retractedSlotRef.current.get(delta.retractedBlockId);
            if (staleRepId) {
              retractedSlotRef.current.delete(delta.retractedBlockId);
              pendingReplacementsRef.current.delete(staleRepId);
            }
            const replaceExcludes = new Set<string>([delta.retractedBlockId, delta.replacement.id]);
            const doSyncReplace = () => {
              deleteBlockFromEditor(targetEditor, delta.retractedBlockId, { force: true });
              editSync.unmarkRetracting(delta.retractedBlockId);
              insertBlockIntoEditor(targetEditor, delta.replacement, initialPreceding.prevBlockId, {
                prependIfNull: initialPreceding.found && initialPreceding.prevBlockId === null,
              });
            };
            if (batchAnchorSnapshot) {
              doSyncReplace();
            } else if (scrollAnchorRef.current) {
              scrollAnchorRef.current.runPreservingViewportAnchor(doSyncReplace, replaceExcludes);
            } else {
              doSyncReplace();
            }
            if (!isOffscreenAudioRecovery) {
              scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
            }
          }
          break;
        }
      }
    }
    flushRetractBatch();
    syncVisualBlocks(targetEditor);
    if (batchAnchorSnapshot && batchScrollAnchor && !batchScrollAnchor.isPinned()) {
      batchScrollAnchor.restoreViewportAnchor(batchAnchorSnapshot);
      batchScrollAnchor.schedulePostPortalAnchorRestore(batchAnchorSnapshot);
    }
  };
  applyMutationsRef.current = applyPatchMutations;

  // Wire LivingEditor directly into HostRuntime.attachEditor (ProjectionCore IME deferral + 120Hz delta sink)
  useEffect(() => {
    if (!editor || !attachEditor) return;
    const handle = attachEditor({
      isComposingBlock: (blockId: string) => {
        if (editor.isDestroyed) return false;
        const activeComposing = getActiveComposingBlockId(
          editor,
          staleCompositionClearedRef.current,
        );
        return activeComposing !== null && activeComposing === blockId;
      },
      applyBlockDeltas: (payload) => {
        if (editor.isDestroyed) return;
        if (payload.lectureId !== lectureIdRef.current) return;
        if (hydratedLectureRef.current !== payload.lectureId) return;
        if (appliedPatchRevisionsRef.current.has(payload.revision)) {
          // ProjectionCore may flush deferred mutations under the same revision after compositionend;
          // only dedupe when not flushing a previously deferred slice for a distinct block set.
        }
        appliedPatchRevisionsRef.current.add(payload.revision);
        if (payload.mutations.length > 0) {
          appliedAttachedDeltaSinceHydrateRef.current = true;
        }
        applyMutationsRef.current?.(editor, payload.lectureId, payload.mutations);
      },
    });
    editorAttachmentRef.current = handle;
    return () => {
      editorAttachmentRef.current = null;
      handle.detach();
    };
  }, [editor, attachEditor]);

  // Apply incremental 120Hz DiffEngine patches (legacy prop path)
  useEffect(() => {
    if (!editor || !pendingPatch) return;
    if (pendingPatch.lectureId !== lectureId) {
      onPatchConsumed?.(pendingPatch.revision);
      return;
    }
    if (appliedPatchRevisionsRef.current.has(pendingPatch.revision)) {
      onPatchConsumed?.(pendingPatch.revision);
      return;
    }
    appliedPatchRevisionsRef.current.add(pendingPatch.revision);
    if (hydrateGeneration === undefined || hydrateGeneration === hydratedGenRef.current) {
      blocksSignatureRef.current = computeBlocksSignature(lectureId, blocks);
    }

    applyMutationsRef.current?.(editor, pendingPatch.lectureId, pendingPatch.mutations);
    onPatchConsumed?.(pendingPatch.revision);
  }, [editor, editSync, lectureId, hydrateGeneration, blocks, pendingPatch, onPatchConsumed]);

  // Highlight active playback block (via direct telemetry DOM update without React re-renders) & search target block
  const playbackMsRef = useRef<number | null>(activePlaybackMs);
  playbackMsRef.current = activePlaybackMs;

  useEffect(() => {
    activatedBookmarkIdRef.current = null;
    setActivatedBookmarkId(null);
  }, [lectureId]);

  const syncDomHighlights = (playbackMs: number | null) => {
    const host = proseHostRef.current;
    if (!host) return;
    const currentBlocks = blocksRef.current;
    const targetHighlight = highlightedBlockIdRef.current;
    const blockEls = host.querySelectorAll<HTMLElement>('[data-block-id]');
    const matchedIds: string[] = [];
    for (const el of blockEls) {
      const id = el.getAttribute('data-block-id');
      const block = currentBlocks.find((b) => b.id === id);
      const isPlaybackMatch =
        playbackMs !== null &&
        block !== undefined &&
        playbackMs >= block.audioStartMs &&
        playbackMs <= Math.max(block.audioEndMs, block.audioStartMs + 500);
      if (isPlaybackMatch) {
        el.setAttribute('data-active-playback', 'true');
        if (id) matchedIds.push(id);
      } else {
        el.removeAttribute('data-active-playback');
      }

      if (targetHighlight && id === targetHighlight) {
        el.setAttribute('data-search-highlight', 'true');
      } else {
        el.removeAttribute('data-search-highlight');
      }
    }
    const nextKey = matchedIds.join(',');
    if (nextKey !== activePlaybackIdsKeyRef.current) {
      activePlaybackIdsKeyRef.current = nextKey;
      setActivePlaybackIdsKey(nextKey);
      if (
        matchedIds.length > 0 &&
        activatedBookmarkIdRef.current &&
        !matchedIds.includes(activatedBookmarkIdRef.current)
      ) {
        activatedBookmarkIdRef.current = null;
        setActivatedBookmarkId(null);
      }
    }
    if (playbackMs === null && activatedBookmarkIdRef.current !== null) {
      activatedBookmarkIdRef.current = null;
      setActivatedBookmarkId(null);
    }
  };

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const resolveInitialMs = () => {
      const latestTel = getLatestPlaybackTelemetry?.();
      return activePlaybackMs !== null
        ? activePlaybackMs
        : latestTel && latestTel.lectureId !== null && latestTel.lectureId === lectureId
          ? latestTel.positionMs
          : null;
    };
    // Sync immediately: `observePlaybackTelemetry` pushes positions without a React re-render, so a
    // position that arrives before the next frame would otherwise be overwritten by a stale
    // `initialMs` captured at effect time, dropping the highlight for a frame or more.
    syncDomHighlights(resolveInitialMs());
    const frame = requestAnimationFrame(() => {
      if (editor.isDestroyed) return;
      // Re-read telemetry inside the frame so the newest position wins over the effect-time snapshot.
      syncDomHighlights(resolveInitialMs());
    });
    return () => cancelAnimationFrame(frame);
  }, [editor, blocks, activePlaybackMs, highlightedBlockId, lectureId, getLatestPlaybackTelemetry]);

  useEffect(() => {
    if (!observePlaybackTelemetry) return;
    return observePlaybackTelemetry((payload) => {
      const ms =
        payload.lectureId !== null && payload.lectureId === lectureIdRef.current
          ? payload.positionMs
          : null;
      syncDomHighlights(ms);
    });
  }, [observePlaybackTelemetry]);

  useEffect(() => {
    if (!highlightedBlockId) {
      scrolledHighlightKeyRef.current = null;
      return;
    }
    const key = `${lectureId ?? ''}:${highlightedBlockId}`;
    if (scrolledHighlightKeyRef.current === key) return;
    const tryScroll = () => {
      if (scrollAnchorRef.current?.scrollToBlock(highlightedBlockId)) {
        scrolledHighlightKeyRef.current = key;
        return true;
      }
      return false;
    };
    if (tryScroll()) return;
    let cancelled = false;
    let rafId: number | null = null;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        if (!cancelled) {
          tryScroll();
        }
      });
    }
    return () => {
      cancelled = true;
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [editor, lectureId, hydrateGeneration, blocks, highlightedBlockId]);

  const playbackContextValue = useMemo(
    () => ({
      isPlaying: isPlayingAudio,
      activeBlockIds: new Set(activePlaybackIdsKey ? activePlaybackIdsKey.split(',') : []),
      activatedBookmarkId,
    }),
    [activatedBookmarkId, activePlaybackIdsKey, isPlayingAudio],
  );

  const canShowJumpToLive = showJumpToLive ?? mode === 'live';

  return (
    <div ref={editorFrameRef} className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {slashMenuOpen && editor?.isEditable ? (
        <div
          ref={slashMenuRef}
          role="menu"
          aria-label="Insert block"
          tabIndex={-1}
          data-side={slashMenuPlacement.side}
          onBlurCapture={(event) => {
            const next = event.relatedTarget;
            if (next instanceof Node && !event.currentTarget.contains(next)) {
              setSlashMenuVisible(false);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Tab') {
              setSlashMenuVisible(false);
              return;
            }
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
            const current = items.indexOf(document.activeElement as HTMLButtonElement);
            const next = current < 0
              ? (event.key === 'ArrowUp' ? items.length - 1 : 0)
              : event.key === 'ArrowDown'
                ? (current + 1) % items.length
                : (current - 1 + items.length) % items.length;
            setSlashMenuActiveIndex(next);
            items[next]?.focus();
          }}
          className="absolute z-50 grid w-64 max-w-[calc(100vw-24px)] gap-1 overflow-y-auto rounded-xl border p-2 shadow-lg"
          style={{
            left: slashMenuPlacement.left,
            top: slashMenuPlacement.top,
            maxHeight: slashMenuPlacement.maxHeight,
            background: 'var(--bg-rail)',
            borderColor: 'var(--border-hairline)',
          }}
        >
          {[
            { label: 'Heading', type: 'h2' as const, contentMd: 'Heading' },
            { label: 'Highlight box', type: 'callout' as const, contentMd: 'Note', calloutKind: 'note' as const },
            { label: 'Table', type: 'paragraph' as const, contentMd: '| Column | Column |\n| --- | --- |\n|  |  |' },
            { label: 'Formula', type: 'math' as const, contentMd: 'E = mc^2' },
            { label: 'Code', type: 'code' as const, contentMd: '', codeLang: 'plaintext' },
            { label: 'Chart', type: 'code' as const, contentMd: '{"chartType":"bar","labels":["A","B"],"series":[{"name":"Series 1","values":[1,2]}]}', codeLang: 'chart' },
            { label: 'Task', type: 'paragraph' as const, contentMd: '- [ ] Task - Owner: [name] - Due: [date]' },
          ].map(({ label, ...input }, index) => <button
            key={label}
            ref={index === 0 ? slashMenuFirstItemRef : undefined}
            type="button"
            role="menuitem"
            tabIndex={index === slashMenuActiveIndex ? 0 : -1}
            className="min-h-11 rounded px-3 text-left hover:bg-[var(--bg-hover)]"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (!lectureId || !onCreateBlock) return;
              const context = slashMenuContextRef.current ??
                resolveSlashMenuContext(editor.state.doc, editor.state.selection.from);
              setSlashMenuVisible(false);
              editor.view.focus();
              commitSlashMenuInsertion(editor, context, (afterBlockId, replaceBlockId) => {
                const pending: SlashSelection = { lectureId };
                slashSelectionRef.current = pending;
                const payload = { lectureId, afterBlockId, ...input };
                const reply = replaceBlockId
                  ? onCreateBlock(payload, replaceBlockId)
                  : onCreateBlock(payload);
                const isAtomBlock = input.type === 'math' || input.type === 'code' ||
                  (input.type === 'paragraph' && input.contentMd.startsWith('|'));
                void Promise.resolve(reply).then(async (result) => {
                  if (slashSelectionRef.current !== pending) return;
                  if (!result?.ok || !isPlainObject(result.data) || typeof result.data.revision !== 'number') {
                    slashSelectionRef.current = null;
                    return;
                  }
                  let blockId = typeof result.data.blockId === 'string' ? result.data.blockId : replaceBlockId;
                  if (!blockId && context.atEnd && isAtomBlock) {
                    blockId = await waitForProjectedBlockId(editor, result.data.revision) ?? undefined;
                  }
                  if (slashSelectionRef.current !== pending || lectureIdRef.current !== lectureId) return;
                  if (context.atEnd && isAtomBlock && blockId) {
                    try {
                      const continuationReply = await onCreateBlock({
                        lectureId,
                        afterBlockId: blockId,
                        type: 'paragraph',
                        contentMd: '',
                      });
                      const continuationData = continuationReply?.ok && isPlainObject(continuationReply.data)
                        ? continuationReply.data
                        : null;
                      if (typeof continuationData?.revision === 'number') {
                        slashContinuationRef.current.set(blockId, {
                          lectureId,
                          blockId: typeof continuationData.blockId === 'string'
                            ? continuationData.blockId : undefined,
                          revision: continuationData.revision,
                        });
                        if (dismissedSlashAtomRef.current === blockId) {
                          restoreSlashContinuationRef.current(blockId);
                        }
                      }
                    } catch {
                      // Keep the inserted block editable when the host cannot save its continuation.
                    }
                  }
                  if (slashSelectionRef.current !== pending || lectureIdRef.current !== lectureId) return;
                  pending.target = { revision: result.data.revision, blockId };
                  applySlashSelection(editor);
                }, () => {
                  if (slashSelectionRef.current === pending) slashSelectionRef.current = null;
                });
              });
            }}
          >{label}</button>)}
        </div>
      ) : null}
      {mode === 'edit' && !hideInlineToolbar ? (
        <EditFormattingBar
          editor={editor}
          onFinishEditing={onFinishEditing}
          canDocumentUndo={canDocumentUndo}
          canDocumentRedo={canDocumentRedo}
          onDocumentUndo={onDocumentUndo}
          onDocumentRedo={onDocumentRedo}
        />
      ) : null}
      <EditorContextMenu editor={editor} enabled={mode === 'edit'} />
      <div ref={scrollContainerRef} className="vn-canvas-scroll flex-1">
        <div
          ref={proseHostRef}
          className="vn-editor-prose"
          data-timestamps={showTimestamps ? 'visible' : 'peek'}
          data-ts-peeking="idle"
        >
          {headerSlot}
          <div ref={peekTrackRef} className="vn-ts-peek-track relative">
            <EditorEditableContext.Provider value={mode === 'edit'}>
              <EditorThemeContext.Provider value={theme}>
                <EditorPlaybackContext.Provider value={playbackContextValue}>
                  <EditorRecoveryContext.Provider value={recoveryContextValue}>
                    <EditorContent editor={editor} />
                  </EditorRecoveryContext.Provider>
                </EditorPlaybackContext.Provider>
              </EditorThemeContext.Provider>
            </EditorEditableContext.Provider>
            {mode !== 'edit' && selectedReadBlock ? (() => {
              const isSelectedPrivate = privateBlockIds.has(selectedReadBlock.blockId);
              const showReplayAction = selectedReadBlock.kind !== 'audio-bookmark';
              return (
                <div
                  role="toolbar"
                  aria-label={t('notePrivacy.blockActions')}
                  data-testid="block-inline-action-pill"
                  className="absolute right-1.5 z-20 inline-flex items-center"
                  style={{ top: `${selectedReadBlock.topPx}px` }}
                >
                  <div
                    data-testid="block-inline-action-pill-shell"
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-1 shadow-[var(--shadow-popover)]"
                  >
                    {showReplayAction ? (
                      <>
                        <button
                          type="button"
                          data-testid="block-inline-replay-pill"
                          aria-label={`Play audio from ${formatTimestampMs(selectedReadBlock.audioStartMs)}`}
                          className="group inline-flex h-[44px] min-h-[44px] min-w-[44px] -my-2 shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none"
                          onClick={(event) => {
                            event.stopPropagation();
                            if (lectureId) {
                              onSeekAudio(lectureId, selectedReadBlock.audioStartMs);
                            }
                          }}
                        >
                          <span
                            data-testid="block-inline-replay-visual"
                            className="inline-flex h-[28px] items-center gap-1.5 rounded-full px-2.5 font-mono text-[12px] font-medium tabular-nums transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
                            style={{ color: 'var(--accent-text)' }}
                          >
                            <Icon name="play" size={11} />
                            <span>{formatTimestampMs(selectedReadBlock.audioStartMs)}</span>
                          </span>
                        </button>
                        <span
                          aria-hidden="true"
                          className="h-3.5 w-px shrink-0 bg-[var(--border-hairline)]"
                        />
                      </>
                    ) : null}
                    <button
                      type="button"
                      data-testid="block-inline-privacy-toggle"
                      aria-pressed={isSelectedPrivate}
                      aria-label={
                        isSelectedPrivate ? t('notePrivacy.makePublic') : t('notePrivacy.makePrivate')
                      }
                      className="group inline-flex size-[44px] min-h-[44px] min-w-[44px] -m-2 shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (!lectureId) return;
                        void setPrivateNote(
                          lectureId,
                          selectedReadBlock.blockId,
                          !isSelectedPrivate,
                        ).catch(() => {
                          pushToast({ kind: 'error', title: t('notePrivacy.saveError') });
                        });
                      }}
                    >
                      <span
                        data-testid="block-inline-privacy-visual"
                        className="inline-flex size-[28px] items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
                        style={
                          isSelectedPrivate
                            ? {
                                backgroundColor: 'var(--accent-soft)',
                                color: 'var(--accent-text)',
                              }
                            : { color: 'var(--text-secondary)' }
                        }
                      >
                        <Icon name="lock" size={13} />
                      </span>
                    </button>
                  </div>
                </div>
              );
            })() : null}
          </div>
        </div>
      </div>

      {mode === 'live' && canShowJumpToLive ? (
        <div
          className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center"
          style={{ zIndex: 'var(--z-chrome)' }}
        >
          <div
            aria-hidden={isPinned}
            className="motion-reduce:!transition-none"
            style={{
              pointerEvents: isPinned ? 'none' : 'auto',
              opacity: isPinned ? 0 : 1,
              transform: isPinned ? 'translateY(24px)' : 'translateY(0)',
              transition:
                'opacity 220ms cubic-bezier(0.32, 0.72, 0, 1), transform 260ms cubic-bezier(0.32, 0.72, 0, 1)',
              willChange: 'transform, opacity',
            }}
          >
            <CustomButton
              variant="secondary"
              size="sm"
              tabIndex={isPinned ? -1 : 0}
              onClick={() => scrollAnchorRef.current?.scrollToBottom('smooth')}
              style={{ boxShadow: 'var(--shadow-popover)' }}
            >
              <Icon name="arrow-down" size={16} />
              <span>Jump to live</span>
            </CustomButton>
          </div>
        </div>
      ) : null}
      </div>
    </div>
  );
}
