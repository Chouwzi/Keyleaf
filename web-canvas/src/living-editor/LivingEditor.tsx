import { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useRef, useState } from 'react';
import type { AppTheme, BlockType, NoteBlock } from '../bridge-client/types';
import { CustomButton, Icon } from '../ui-primitives';
import { EditFormattingBar } from './EditFormattingBar';
import { AudioBookmarkNode } from './extensions/AudioBookmarkNode';
import { BlockSchemaExtension } from './extensions/blockSchema';
import { CalloutNode } from './extensions/CalloutNode';
import { CodeBlockNode } from './extensions/CodeBlockNode';
import { HighlightMark } from './extensions/HighlightMark';
import { InlineMathNode } from './extensions/InlineMathNode';
import { MathBlockNode } from './extensions/MathBlockNode';
import { createStarterExtension } from './extensions/starterConfig';
import { TableBlockNode } from './extensions/TableBlockNode';
import { TelexGuardExtension } from './extensions/telexGuard';
import { EditorEditableContext } from './extensions/useEditorEditable';
import { EditorThemeContext } from './extensions/useEditorTheme';
import { VisualBlockNode } from './extensions/VisualBlockNode';
import { DiffEngine, type RetractRequest } from './motion/diffEngine';
import { ScrollAnchorController } from './scroll/scrollAnchor';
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
import { useBlockEditSync } from './sync/useBlockEditSync';
import type { LivingEditorProps } from './types';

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

function isNodeUserLocked(doc: ProseMirrorNode, blockId: string): boolean {
  const range = findBlockRange(doc, blockId);
  return range?.node.attrs.status === 'user_locked';
}

function mergeBlocksPreservingLocked(
  doc: ProseMirrorNode,
  incomingBlocks: NoteBlock[],
): NoteBlock[] {
  return incomingBlocks.map((block) => {
    if (block.status === 'user_locked') return block;
    const range = findBlockRange(doc, block.id);
    if (range && range.node.attrs.status === 'user_locked') {
      const extracted = extractBlockContentMd(range.node);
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

export function LivingEditor({
  lectureId,
  hydrateGeneration,
  blocks,
  pendingPatch,
  mode,
  theme,
  activePlaybackMs,
  highlightedBlockId,
  restoreAnchorBlockId = null,
  onAnchorRestored,
  onSeekAudio,
  onEditBlock,
  onLockBlock,
  onSaveAnchor,
  onPatchConsumed,
  onVisualBlocksChange,
}: LivingEditorProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const proseHostRef = useRef<HTMLDivElement | null>(null);
  const diffEngineRef = useRef<DiffEngine | null>(null);
  const scrollAnchorRef = useRef<ScrollAnchorController | null>(null);

  const [isPinned, setIsPinned] = useState(true);
  const lectureIdRef = useRef(lectureId);
  lectureIdRef.current = lectureId;

  const themeRef = useRef(theme);
  themeRef.current = theme;

  const onSeekRef = useRef(onSeekAudio);
  onSeekRef.current = onSeekAudio;

  const onEditRef = useRef(onEditBlock);
  onEditRef.current = onEditBlock;

  const onLockRef = useRef(onLockBlock);
  onLockRef.current = onLockBlock;

  const onVisualBlocksChangeRef = useRef(onVisualBlocksChange);
  onVisualBlocksChangeRef.current = onVisualBlocksChange;

  const onAnchorRestoredRef = useRef(onAnchorRestored);
  onAnchorRestoredRef.current = onAnchorRestored;

  const modeRef = useRef(mode);
  modeRef.current = mode;
  const prevModeRef = useRef(mode);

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

  const editSync = useBlockEditSync({
    getLectureId: () => lectureIdRef.current,
    getHydratedLectureId: () => hydratedLectureRef.current,
    getMode: () => modeRef.current,
    getOnEditBlock: () => onEditRef.current,
    getOnLockBlock: () => onLockRef.current,
  });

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

  const editor = useEditor({
    editable: mode === 'edit',
    content: noteBlocksToDoc(blocks),
    extensions: buildLivingEditorExtensions({
      onSeekAudio: (ms) => {
        if (lectureIdRef.current) {
          onSeekRef.current(lectureIdRef.current, ms);
        }
      },
      getTheme: () => themeRef.current,
      onEditBlock: (input) => {
        editSync.handleNodeViewEdit(editorRef.current, input);
      },
    }),
    onTransaction: ({ editor: ed }) => {
      syncVisualBlocks(ed);
    },
    onUpdate: ({ editor: ed, transaction }) => {
      editSync.handleUpdate(ed, transaction);
    },
  });
  editorRef.current = editor;

  // Flush any deferred IME composition edit once view.composing ends (or on blur)
  useEffect(() => (editor ? editSync.attachEditor(editor) : undefined), [editor, editSync]);

  // Sync editable state and notify NodeViews immediately
  useEffect(() => {
    if (!editor) return;
    if (mode !== 'edit') {
      editSync.flushAll(editor);
      if (mode === 'live' && pendingHydrateSyncRef.current) {
        pendingHydrateSyncRef.current = false;
        diffEngineRef.current?.dispose();
        editSync.clearRetracting();
        pendingReplacementsRef.current.clear();
        retractedSlotRef.current.clear();
        pendingDeferredInsertsRef.current.clear();
        replacedDeferredRef.current.clear();
        appliedPatchRevisionsRef.current.clear();
        const merged = mergeBlocksPreservingLocked(editor.state.doc, blocksRef.current);
        blocksSignatureRef.current = computeBlocksSignature(
          lectureIdRef.current,
          blocksRef.current,
        );
        editor.commands.setContent(noteBlocksToDoc(merged), { emitUpdate: false });
        syncVisualBlocks(editor);
        const hasHighlightTarget = Boolean(
          highlightedBlockIdRef.current &&
            merged.some((b) => b.id === highlightedBlockIdRef.current),
        );
        if (restoreAnchorBlockIdRef.current || hasHighlightTarget) {
          scrollAnchorRef.current?.refreshObservedBlocks();
        } else {
          scrollAnchorRef.current?.notifyContentMutated(true);
        }
      }
    }
    editor.setEditable(mode === 'edit', false);
    const tr = editor.state.tr.setMeta('editableChange', mode).setMeta('addToHistory', false);
    editor.view.dispatch(tr);
  }, [editor, editSync, mode]);

  // Force nodeViews re-render when theme changes (Shiki Light <-> Dark)
  useEffect(() => {
    if (!editor) return;
    const tr = editor.state.tr.setMeta('themeChange', theme).setMeta('addToHistory', false);
    editor.view.dispatch(tr);
  }, [editor, theme]);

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
          onSaveAnchor?.(lectureIdRef.current, blockId);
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
  }, [onSaveAnchor]);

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
      diffEngineRef.current?.dispose();
      editSync.clearRetracting();
      editSync.clearPendingEdits();
      pendingReplacementsRef.current.clear();
      retractedSlotRef.current.clear();
      pendingDeferredInsertsRef.current.clear();
      replacedDeferredRef.current.clear();
      pendingHydrateSyncRef.current = false;
      hydratedLectureRef.current = lectureId;
      hydratedGenRef.current = hydrateGeneration;
      blocksSignatureRef.current = sig;
      appliedPatchRevisionsRef.current.clear();
      editor.commands.setContent(noteBlocksToDoc(blocks), { emitUpdate: false });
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
      if (hydrateGeneration === hydratedGenRef.current) return;
      if (pendingPatch) return;
      hydratedGenRef.current = hydrateGeneration;
      appliedPatchRevisionsRef.current.clear();
      if (sig === blocksSignatureRef.current) {
        syncVisualBlocks(editor);
        return;
      }
      blocksSignatureRef.current = sig;
      if (modeRef.current === 'live') {
        pendingHydrateSyncRef.current = false;
        diffEngineRef.current?.dispose();
        editSync.clearRetracting();
        editSync.clearPendingEdits();
        pendingReplacementsRef.current.clear();
        retractedSlotRef.current.clear();
        pendingDeferredInsertsRef.current.clear();
        replacedDeferredRef.current.clear();
        editor.commands.setContent(noteBlocksToDoc(blocks), { emitUpdate: false });
        if (restoreAnchorBlockId || hasHighlightedTarget) {
          scrollAnchorRef.current?.refreshObservedBlocks();
        } else {
          scrollAnchorRef.current?.notifyContentMutated(true);
        }
      } else {
        pendingHydrateSyncRef.current = true;
        if (restoreAnchorBlockId || hasHighlightedTarget) {
          scrollAnchorRef.current?.refreshObservedBlocks();
        }
      }
      syncVisualBlocks(editor);
      return;
    }

    if (pendingPatch || sig === blocksSignatureRef.current) return;
    blocksSignatureRef.current = sig;
    appliedPatchRevisionsRef.current.clear();
    if (modeRef.current === 'live') {
      pendingHydrateSyncRef.current = false;
      diffEngineRef.current?.dispose();
      editSync.clearRetracting();
      editSync.clearPendingEdits();
      pendingReplacementsRef.current.clear();
      retractedSlotRef.current.clear();
      pendingDeferredInsertsRef.current.clear();
      replacedDeferredRef.current.clear();
      editor.commands.setContent(noteBlocksToDoc(blocks), { emitUpdate: false });
      if (restoreAnchorBlockId || hasHighlightedTarget) {
        scrollAnchorRef.current?.refreshObservedBlocks();
      } else {
        scrollAnchorRef.current?.notifyContentMutated(true);
      }
    } else {
      pendingHydrateSyncRef.current = true;
    }
    syncVisualBlocks(editor);
  }, [editor, editSync, lectureId, hydrateGeneration, blocks, pendingPatch, restoreAnchorBlockId, highlightedBlockId]);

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

  // Apply incremental 120Hz DiffEngine patches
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

    const engine = diffEngineRef.current;
    const retractBatch: RetractRequest[] = [];
    const queuedRetractIds = new Set<string>();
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
      isNodeUserLocked(editor.state.doc, blockId) || editSync.isBlockPendingEdit(blockId);

    for (const delta of pendingPatch.mutations) {
      switch (delta.type) {
        case 'insert': {
          if (engine) {
            const deferredEntry: DeferredInsertEntry = {
              block: delta.block,
              blockId: delta.block.id,
              afterBlockId: delta.afterBlockId,
              prependIfNull: false,
            };
            pendingDeferredInsertsRef.current.set(delta.block.id, deferredEntry);
            engine.animateInsert(delta.block.id, () => {
              const currentId = deferredEntry.blockId;
              const latest = pendingDeferredInsertsRef.current.get(currentId);
              pendingDeferredInsertsRef.current.delete(currentId);
              if (editor.isDestroyed) return;
              const targetEntry = latest ?? deferredEntry;
              const resolved = resolveEffectiveAfterTarget(
                targetEntry.afterBlockId,
                targetEntry.prependIfNull,
              );
              insertBlockIntoEditor(editor, targetEntry.block, resolved.afterBlockId, {
                prependIfNull: resolved.prependIfNull,
              });
              scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
            });
          } else {
            const resolved = resolveEffectiveAfterTarget(delta.afterBlockId);
            insertBlockIntoEditor(editor, delta.block, resolved.afterBlockId, {
              prependIfNull: resolved.prependIfNull,
            });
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
            pendingRep.block = delta.block;
          } else if (pendingIns && engine?.hasPendingInsert(delta.block.id)) {
            if (
              pendingIns.block.status === 'user_locked' &&
              delta.block.status !== 'user_locked'
            ) {
              break;
            }
            pendingIns.block = delta.block;
          } else if (!replacedDeferredRef.current.has(delta.block.id)) {
            updateBlockInEditor(editor, delta.block);
            scrollAnchorRef.current?.refreshObservedBlocks();
          }
          break;
        }
        case 'retract': {
          if (isBlockUserProtected(delta.blockId)) {
            break;
          }
          editSync.cancelPendingForBlock(delta.blockId);
          const pendingRep = pendingReplacementsRef.current.get(delta.blockId);
          if (pendingRep) {
            const resolved = resolveRetractedPredecessor(
              anchorState,
              editor.state.doc,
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
            const resolved = resolveRetractedPredecessor(
              anchorState,
              editor.state.doc,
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
            break;
          }
          if (!queuedRetractIds.has(delta.blockId)) {
            const resolved = resolveRetractedPredecessor(
              anchorState,
              editor.state.doc,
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
                if (!editor.isDestroyed) {
                  deleteBlockFromEditor(editor, delta.blockId, { force: true });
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

          const existing = findBlockRange(editor.state.doc, delta.retractedBlockId);
          const initialPreceding = findPrecedingBlockId(editor.state.doc, delta.retractedBlockId);
          if (engine && existing) {
            editSync.markRetracting(delta.retractedBlockId);
            pendingReplacementsRef.current.set(delta.replacement.id, {
              block: delta.replacement,
              retractedBlockId: delta.retractedBlockId,
            });
            retractedSlotRef.current.set(delta.retractedBlockId, delta.replacement.id);

            engine.animateRetract(delta.retractedBlockId, () => {
              if (editor.isDestroyed) {
                editSync.unmarkRetracting(delta.retractedBlockId);
                return;
              }
              const currentPreceding = findPrecedingBlockId(
                editor.state.doc,
                delta.retractedBlockId,
              );
              const { found, prevBlockId } = currentPreceding.found
                ? currentPreceding
                : initialPreceding;
              deleteBlockFromEditor(editor, delta.retractedBlockId, { force: true });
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
                  if (editor.isDestroyed) return;
                  const targetEntry = latest ?? deferredEntry;
                  const resolved = resolveEffectiveAfterTarget(
                    targetEntry.afterBlockId,
                    targetEntry.prependIfNull,
                  );
                  insertBlockIntoEditor(editor, targetEntry.block, resolved.afterBlockId, {
                    prependIfNull: resolved.prependIfNull,
                  });
                  syncVisualBlocks(editor);
                  scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
                });
              }
              if (activeRepId) {
                pendingReplacementsRef.current.delete(activeRepId);
                if (activeRepId !== delta.retractedBlockId) {
                  replacedDeferredRef.current.set(delta.retractedBlockId, activeRepId);
                }
              }
              syncVisualBlocks(editor);
              scrollAnchorRef.current?.notifyContentMutated(modeRef.current === 'live');
            });
          } else {
            deleteBlockFromEditor(editor, delta.retractedBlockId);
            editSync.unmarkRetracting(delta.retractedBlockId);
            insertBlockIntoEditor(editor, delta.replacement, initialPreceding.prevBlockId, {
              prependIfNull: initialPreceding.found && initialPreceding.prevBlockId === null,
            });
          }
          break;
        }
      }
    }
    flushRetractBatch();
    syncVisualBlocks(editor);

    onPatchConsumed?.(pendingPatch.revision);
  }, [editor, editSync, lectureId, hydrateGeneration, blocks, pendingPatch, onPatchConsumed]);

  // Highlight active playback block & search target block
  useEffect(() => {
    const host = proseHostRef.current;
    if (!host) return;
    const blockEls = host.querySelectorAll<HTMLElement>('[data-block-id]');
    for (const el of blockEls) {
      const id = el.getAttribute('data-block-id');
      const block = blocks.find((b) => b.id === id);
      const isPlaybackMatch =
        activePlaybackMs !== null &&
        block !== undefined &&
        activePlaybackMs >= block.audioStartMs &&
        activePlaybackMs <= Math.max(block.audioEndMs, block.audioStartMs + 500);
      if (isPlaybackMatch) {
        el.setAttribute('data-active-playback', 'true');
      } else {
        el.removeAttribute('data-active-playback');
      }

      if (highlightedBlockId && id === highlightedBlockId) {
        el.setAttribute('data-search-highlight', 'true');
      } else {
        el.removeAttribute('data-search-highlight');
      }
    }
  }, [blocks, activePlaybackMs, highlightedBlockId]);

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

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {mode === 'edit' ? <EditFormattingBar editor={editor} /> : null}
      <div ref={scrollContainerRef} className="vn-canvas-scroll flex-1">
        <div ref={proseHostRef} className="vn-editor-prose">
          <EditorEditableContext.Provider value={mode === 'edit'}>
            <EditorThemeContext.Provider value={theme}>
              <EditorContent editor={editor} />
            </EditorThemeContext.Provider>
          </EditorEditableContext.Provider>
        </div>
      </div>

      {!isPinned && mode === 'live' ? (
        <div
          className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center"
          style={{ zIndex: 'var(--z-chrome)' }}
        >
          <div className="pointer-events-auto">
            <CustomButton
              variant="secondary"
              size="sm"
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
  );
}
