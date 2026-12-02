import { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useRef, useState } from 'react';
import type { AppTheme, BlockType, NoteBlock } from '../bridge-client/types';
import { CustomButton, Icon } from '../ui-primitives';
import { AudioBookmarkNode } from './extensions/AudioBookmarkNode';
import { BlockSchemaExtension } from './extensions/blockSchema';
import { CalloutNode } from './extensions/CalloutNode';
import { CodeBlockNode } from './extensions/CodeBlockNode';
import { InlineMathNode } from './extensions/InlineMathNode';
import { MathBlockNode } from './extensions/MathBlockNode';
import { createStarterExtension } from './extensions/starterConfig';
import { TelexGuardExtension } from './extensions/telexGuard';
import { EditorEditableContext } from './extensions/useEditorEditable';
import { EditorThemeContext } from './extensions/useEditorTheme';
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
  onSeekAudio,
  onEditBlock,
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

  const onVisualBlocksChangeRef = useRef(onVisualBlocksChange);
  onVisualBlocksChangeRef.current = onVisualBlocksChange;

  const modeRef = useRef(mode);
  modeRef.current = mode;
  const prevModeRef = useRef(mode);

  interface PendingBlockEdit {
    lectureId: string;
    blockId: string;
    type: BlockType;
    contentMd: string;
    codeLang: string | null;
  }

  const editDebounceTimersRef = useRef<
    Map<string, { timer: ReturnType<typeof setTimeout>; payload: PendingBlockEdit }>
  >(new Map());
  const pendingCompositionEditRef = useRef<PendingBlockEdit | null>(null);
  const compositionFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hydratedLectureRef = useRef<string | null | undefined>(undefined);
  const hydratedGenRef = useRef<number | undefined>(undefined);
  const blocksSignatureRef = useRef<string>('');
  const appliedPatchRevisionRef = useRef<number>(-1);
  const lastVisualBlocksRef = useRef<{ lectureId: string | null; hasBlocks: boolean } | null>(null);
  const pendingReplacementsRef = useRef<
    Map<string, { block: NoteBlock; retractedBlockId: string }>
  >(new Map());
  const retractedSlotRef = useRef<Map<string, string>>(new Map());
  const pendingDeferredInsertsRef = useRef<Map<string, DeferredInsertEntry>>(new Map());
  const replacedDeferredRef = useRef<Map<string, string | null>>(new Map());

  const extractLiveBlockPayload = (ed: Editor, pending: PendingBlockEdit): PendingBlockEdit => {
    if (!ed.isDestroyed && hydratedLectureRef.current === pending.lectureId) {
      const range = findBlockRange(ed.state.doc, pending.blockId);
      if (range) {
        const extracted = extractBlockContentMd(range.node);
        return {
          lectureId: pending.lectureId,
          blockId: pending.blockId,
          type: extracted.type,
          contentMd: extracted.contentMd,
          codeLang: extracted.codeLang,
        };
      }
    }
    return pending;
  };

  const flushDebouncedEdits = (ed: Editor | null, keepCurrentBlockId?: string) => {
    for (const [id, entry] of Array.from(editDebounceTimersRef.current.entries())) {
      if (
        keepCurrentBlockId !== undefined &&
        id === keepCurrentBlockId &&
        entry.payload.lectureId === lectureIdRef.current
      ) {
        continue;
      }
      clearTimeout(entry.timer);
      editDebounceTimersRef.current.delete(id);
      const payload = ed ? extractLiveBlockPayload(ed, entry.payload) : entry.payload;
      onEditRef.current?.(payload);
    }
  };

  const flushPendingCompositionEdit = (ed: Editor) => {
    if (compositionFlushTimerRef.current) {
      clearTimeout(compositionFlushTimerRef.current);
      compositionFlushTimerRef.current = null;
    }
    const pending = pendingCompositionEditRef.current;
    if (!pending) return;
    pendingCompositionEditRef.current = null;
    const staleDebounce = editDebounceTimersRef.current.get(pending.blockId);
    if (staleDebounce) {
      clearTimeout(staleDebounce.timer);
      editDebounceTimersRef.current.delete(pending.blockId);
    }
    onEditRef.current?.(extractLiveBlockPayload(ed, pending));
  };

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
        if (lectureIdRef.current) {
          onEditRef.current?.({
            lectureId: lectureIdRef.current,
            ...input,
          });
        }
      },
    }),
    onTransaction: ({ editor: ed }) => {
      syncVisualBlocks(ed);
    },
    onUpdate: ({ editor: ed, transaction }) => {
      if (modeRef.current !== 'edit' || !lectureIdRef.current) return;
      if (transaction.getMeta('addToHistory') === false) return;
      const { from } = ed.state.selection;
      const resolved = ed.state.doc.resolve(Math.min(from, ed.state.doc.content.size));
      const topNode = resolved.depth >= 1 ? resolved.node(1) : null;
      const blockId = topNode?.attrs?.blockId ? String(topNode.attrs.blockId) : null;
      if (!blockId || !topNode) return;

      const extracted = extractBlockContentMd(topNode);
      const targetLectureId = lectureIdRef.current;
      const payload = {
        lectureId: targetLectureId,
        blockId,
        type: extracted.type,
        contentMd: extracted.contentMd,
        codeLang: extracted.codeLang,
      };

      if (
        pendingCompositionEditRef.current &&
        (pendingCompositionEditRef.current.blockId !== blockId ||
          pendingCompositionEditRef.current.lectureId !== targetLectureId)
      ) {
        flushPendingCompositionEdit(ed);
      }
      flushDebouncedEdits(ed, blockId);

      if (ed.view.composing) {
        const existingDebounce = editDebounceTimersRef.current.get(blockId);
        if (existingDebounce) {
          clearTimeout(existingDebounce.timer);
          editDebounceTimersRef.current.delete(blockId);
        }
        pendingCompositionEditRef.current = payload;
        return;
      }

      if (pendingCompositionEditRef.current?.blockId === blockId) {
        pendingCompositionEditRef.current = null;
      }
      const existingDebounce = editDebounceTimersRef.current.get(blockId);
      if (existingDebounce) {
        clearTimeout(existingDebounce.timer);
      }
      const timer = setTimeout(() => {
        editDebounceTimersRef.current.delete(blockId);
        onEditRef.current?.(payload);
      }, 280);
      editDebounceTimersRef.current.set(blockId, { timer, payload });
    },
  });

  // Flush any deferred IME composition edit once view.composing ends (or on blur)
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;

    const scheduleOrFlushDeferredEdit = (immediate: boolean) => {
      if (compositionFlushTimerRef.current) {
        clearTimeout(compositionFlushTimerRef.current);
        compositionFlushTimerRef.current = null;
      }
      if (immediate) {
        flushDebouncedEdits(editor, pendingCompositionEditRef.current?.blockId);
      }
      const attempt = (retriesLeft: number) => {
        if (editor.isDestroyed) return;
        if (editor.view.composing) {
          if (retriesLeft > 0) {
            compositionFlushTimerRef.current = setTimeout(() => {
              compositionFlushTimerRef.current = null;
              attempt(retriesLeft - 1);
            }, 30);
            return;
          }
          if (!immediate) {
            return;
          }
        }
        const pending = pendingCompositionEditRef.current;
        if (!pending) return;
        const payload = extractLiveBlockPayload(editor, pending);
        pendingCompositionEditRef.current = null;
        const staleDebounce = editDebounceTimersRef.current.get(pending.blockId);
        if (staleDebounce) {
          clearTimeout(staleDebounce.timer);
          editDebounceTimersRef.current.delete(pending.blockId);
        }
        if (immediate) {
          onEditRef.current?.(payload);
        } else {
          const timer = setTimeout(() => {
            editDebounceTimersRef.current.delete(pending.blockId);
            onEditRef.current?.(payload);
          }, 280);
          editDebounceTimersRef.current.set(pending.blockId, { timer, payload });
        }
      };
      attempt(4);
    };

    const handleCompositionEnd = () => scheduleOrFlushDeferredEdit(false);
    const handleBlur = () => scheduleOrFlushDeferredEdit(true);

    dom.addEventListener('compositionend', handleCompositionEnd);
    dom.addEventListener('blur', handleBlur);
    return () => {
      dom.removeEventListener('compositionend', handleCompositionEnd);
      dom.removeEventListener('blur', handleBlur);
      if (compositionFlushTimerRef.current) {
        clearTimeout(compositionFlushTimerRef.current);
        compositionFlushTimerRef.current = null;
      }
      for (const entry of editDebounceTimersRef.current.values()) {
        clearTimeout(entry.timer);
      }
      editDebounceTimersRef.current.clear();
    };
  }, [editor]);

  // Sync editable state and notify NodeViews immediately
  useEffect(() => {
    if (!editor) return;
    if (mode !== 'edit') {
      flushPendingCompositionEdit(editor);
      flushDebouncedEdits(editor);
    }
    editor.setEditable(mode === 'edit', false);
    const tr = editor.state.tr.setMeta('editableChange', mode).setMeta('addToHistory', false);
    editor.view.dispatch(tr);
  }, [editor, mode]);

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
    if (prevMode === 'edit' && mode === 'live' && scrollAnchorRef.current?.isPinned()) {
      scrollAnchorRef.current.notifyContentMutated(true);
    }
  }, [mode]);

  // Hydrate full document ONLY on lectureId or hydrateGeneration changes (never during/after ApplyPatchOps)
  useEffect(() => {
    if (!editor) return;
    const sig = computeBlocksSignature(lectureId, blocks);

    if (hydratedLectureRef.current === undefined) {
      hydratedLectureRef.current = lectureId;
      hydratedGenRef.current = hydrateGeneration;
      blocksSignatureRef.current = sig;
      scrollAnchorRef.current?.refreshObservedBlocks();
      syncVisualBlocks(editor);
      return;
    }

    if (hydratedLectureRef.current !== lectureId) {
      flushPendingCompositionEdit(editor);
      flushDebouncedEdits(editor);
      diffEngineRef.current?.dispose();
      pendingReplacementsRef.current.clear();
      retractedSlotRef.current.clear();
      pendingDeferredInsertsRef.current.clear();
      replacedDeferredRef.current.clear();
      hydratedLectureRef.current = lectureId;
      hydratedGenRef.current = hydrateGeneration;
      blocksSignatureRef.current = sig;
      appliedPatchRevisionRef.current = -1;
      editor.commands.setContent(noteBlocksToDoc(blocks), { emitUpdate: false });
      scrollAnchorRef.current?.resetPinned(true);
      if (modeRef.current === 'live') {
        scrollAnchorRef.current?.notifyContentMutated(true);
        const targetLectureId = lectureId;
        queueMicrotask(() => {
          const syncAfterPortals = () => {
            if (
              hydratedLectureRef.current === targetLectureId &&
              modeRef.current === 'live' &&
              scrollAnchorRef.current?.isPinned()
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
      appliedPatchRevisionRef.current = -1;
      if (sig === blocksSignatureRef.current) {
        syncVisualBlocks(editor);
        return;
      }
      blocksSignatureRef.current = sig;
      if (modeRef.current === 'live') {
        diffEngineRef.current?.dispose();
        pendingReplacementsRef.current.clear();
        retractedSlotRef.current.clear();
        pendingDeferredInsertsRef.current.clear();
        replacedDeferredRef.current.clear();
        editor.commands.setContent(noteBlocksToDoc(blocks), { emitUpdate: false });
        scrollAnchorRef.current?.notifyContentMutated(true);
      }
      syncVisualBlocks(editor);
      return;
    }

    if (pendingPatch || sig === blocksSignatureRef.current) return;
    blocksSignatureRef.current = sig;
    appliedPatchRevisionRef.current = -1;
    if (modeRef.current === 'live') {
      diffEngineRef.current?.dispose();
      pendingReplacementsRef.current.clear();
      retractedSlotRef.current.clear();
      pendingDeferredInsertsRef.current.clear();
      replacedDeferredRef.current.clear();
      editor.commands.setContent(noteBlocksToDoc(blocks), { emitUpdate: false });
      scrollAnchorRef.current?.notifyContentMutated(true);
    }
    syncVisualBlocks(editor);
  }, [editor, lectureId, hydrateGeneration, blocks, pendingPatch]);

  // Apply incremental 120Hz DiffEngine patches
  useEffect(() => {
    if (!editor || !pendingPatch) return;
    if (pendingPatch.lectureId !== lectureId) {
      onPatchConsumed?.(pendingPatch.revision);
      return;
    }
    if (appliedPatchRevisionRef.current === pendingPatch.revision) {
      onPatchConsumed?.(pendingPatch.revision);
      return;
    }
    appliedPatchRevisionRef.current = pendingPatch.revision;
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
          const pendingRep = pendingReplacementsRef.current.get(delta.block.id);
          const pendingIns = pendingDeferredInsertsRef.current.get(delta.block.id);
          if (pendingRep) {
            pendingRep.block = delta.block;
          } else if (pendingIns && engine?.hasPendingInsert(delta.block.id)) {
            pendingIns.block = delta.block;
          } else if (!replacedDeferredRef.current.has(delta.block.id)) {
            updateBlockInEditor(editor, delta.block);
            scrollAnchorRef.current?.refreshObservedBlocks();
          }
          break;
        }
        case 'retract': {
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
            queuedRetractIds.add(delta.blockId);
            retractBatch.push({
              blockId: delta.blockId,
              onCommitDelete: () => {
                if (editor.isDestroyed) return;
                deleteBlockFromEditor(editor, delta.blockId);
                scrollAnchorRef.current?.refreshObservedBlocks();
              },
            });
          }
          break;
        }
        case 'replace': {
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
            pendingReplacementsRef.current.set(delta.replacement.id, {
              block: delta.replacement,
              retractedBlockId: delta.retractedBlockId,
            });
            retractedSlotRef.current.set(delta.retractedBlockId, delta.replacement.id);

            engine.animateRetract(delta.retractedBlockId, () => {
              if (editor.isDestroyed) return;
              const currentPreceding = findPrecedingBlockId(
                editor.state.doc,
                delta.retractedBlockId,
              );
              const { found, prevBlockId } = currentPreceding.found
                ? currentPreceding
                : initialPreceding;
              deleteBlockFromEditor(editor, delta.retractedBlockId);

              const activeRepId = retractedSlotRef.current.get(delta.retractedBlockId);
              retractedSlotRef.current.delete(delta.retractedBlockId);
              const pendingEntry = activeRepId
                ? pendingReplacementsRef.current.get(activeRepId)
                : undefined;

              if (pendingEntry) {
                engine.animateInsert(pendingEntry.block.id, () => {
                  if (editor.isDestroyed) return;
                  insertBlockIntoEditor(editor, pendingEntry.block, prevBlockId, {
                    prependIfNull: found && prevBlockId === null,
                  });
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
  }, [editor, lectureId, hydrateGeneration, blocks, pendingPatch, onPatchConsumed]);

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
    if (!highlightedBlockId) return;
    scrollAnchorRef.current?.scrollToBlock(highlightedBlockId);
  }, [highlightedBlockId]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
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
