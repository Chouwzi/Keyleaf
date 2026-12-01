import { Editor } from '@tiptap/core';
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
import type { LivingEditorProps } from './types';

function computeBlocksSignature(lectureId: string | null, blocks: NoteBlock[]): string {
  return `${lectureId ?? ''}:${blocks
    .map(
      (b) =>
        `${b.id}:${b.revision}:${b.type}:${b.codeLang ?? ''}:${b.calloutKind ?? ''}:${b.status}:${b.contentMd}`,
    )
    .join('|')}`;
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

  const modeRef = useRef(mode);
  modeRef.current = mode;
  const prevModeRef = useRef(mode);

  const editDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hydratedLectureRef = useRef<string | null | undefined>(undefined);
  const hydratedGenRef = useRef<number | undefined>(undefined);
  const blocksSignatureRef = useRef<string>('');
  const appliedPatchRevisionRef = useRef<number>(-1);
  const pendingReplacementsRef = useRef<
    Map<string, { block: NoteBlock; retractedBlockId: string }>
  >(new Map());
  const retractedSlotRef = useRef<Map<string, string>>(new Map());
  const pendingDeferredInsertsRef = useRef<
    Map<string, { block: NoteBlock; blockId: string; afterBlockId?: string | null }>
  >(new Map());
  const replacedDeferredRef = useRef<Map<string, string | null>>(new Map());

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
    onUpdate: ({ editor: ed, transaction }) => {
      if (ed.view.composing) return;
      if (modeRef.current !== 'edit' || !lectureIdRef.current) return;
      if (transaction.getMeta('addToHistory') === false) return;
      const { from } = ed.state.selection;
      const resolved = ed.state.doc.resolve(Math.min(from, ed.state.doc.content.size));
      const topNode = resolved.depth >= 1 ? resolved.node(1) : null;
      const blockId = topNode?.attrs?.blockId ? String(topNode.attrs.blockId) : null;
      if (!blockId || !topNode) return;

      const extracted = extractBlockContentMd(topNode);
      const targetLectureId = lectureIdRef.current;
      if (editDebounceRef.current) {
        clearTimeout(editDebounceRef.current);
      }
      editDebounceRef.current = setTimeout(() => {
        onEditRef.current?.({
          lectureId: targetLectureId,
          blockId,
          type: extracted.type,
          contentMd: extracted.contentMd,
          codeLang: extracted.codeLang,
        });
      }, 280);
    },
  });

  // Sync editable state and notify NodeViews immediately
  useEffect(() => {
    if (!editor) return;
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
      return;
    }

    if (hydratedLectureRef.current !== lectureId) {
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
      return;
    }

    if (hydrateGeneration !== undefined) {
      if (hydrateGeneration === hydratedGenRef.current) return;
      if (pendingPatch) return;
      hydratedGenRef.current = hydrateGeneration;
      appliedPatchRevisionRef.current = -1;
      if (sig === blocksSignatureRef.current) {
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

    const resolvePrecedingLiveAnchor = (
      doc: typeof editor.state.doc,
      targetId: string,
    ): { found: boolean; prevBlockId: string | null } => {
      let targetIdx = -1;
      for (let i = 0; i < doc.childCount; i += 1) {
        if (doc.child(i).attrs.blockId === targetId) {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx === -1) {
        return { found: false, prevBlockId: null };
      }
      for (let i = targetIdx - 1; i >= 0; i -= 1) {
        const candId = doc.child(i).attrs.blockId ? String(doc.child(i).attrs.blockId) : null;
        if (!candId) continue;
        const replacingId = retractedSlotRef.current.get(candId);
        if (replacingId) {
          return { found: true, prevBlockId: replacingId };
        }
        if (isRetractingWithoutReplacement(candId)) {
          continue;
        }
        return { found: true, prevBlockId: candId };
      }
      return { found: true, prevBlockId: null };
    };

    const resolveEffectiveAfterTarget = (
      rawAfterId: string | null | undefined,
    ): { afterBlockId: string | null | undefined; prependIfNull: boolean } => {
      if (!rawAfterId) {
        return { afterBlockId: rawAfterId, prependIfNull: false };
      }
      let candidate: string | null = rawAfterId;
      const visited = new Set<string>();
      while (candidate && replacedDeferredRef.current.has(candidate) && !visited.has(candidate)) {
        visited.add(candidate);
        const mapped = replacedDeferredRef.current.get(candidate);
        if (mapped === null) {
          return { afterBlockId: null, prependIfNull: true };
        }
        candidate = mapped ?? null;
      }
      const pendingRep = candidate ? pendingReplacementsRef.current.get(candidate) : undefined;
      return {
        afterBlockId: pendingRep?.retractedBlockId ?? candidate,
        prependIfNull: false,
      };
    };

    const normalizeSlotAnchor = (
      rawAfterId: string | null | undefined,
    ): { anchorId: string | null; prependIfNull: boolean } => {
      const eff = resolveEffectiveAfterTarget(rawAfterId);
      if (eff.prependIfNull) {
        return { anchorId: null, prependIfNull: true };
      }
      if (!eff.afterBlockId) {
        return { anchorId: null, prependIfNull: false };
      }
      return {
        anchorId: retractedSlotRef.current.get(eff.afterBlockId) ?? eff.afterBlockId,
        prependIfNull: false,
      };
    };

    const resolveTrailingDeferredAnchor = (
      prevBlockId: string | null,
      targetId: string,
    ): string | null => {
      const virtualSlotOrder: string[] = [];
      for (const entry of pendingDeferredInsertsRef.current.values()) {
        const resolved = normalizeSlotAnchor(entry.afterBlockId);
        // Stop chaining past the earliest queued insert targeting `targetId` so FIFO
        // drainQueues() never looks up an anchor that drains later in the queue.
        if (!resolved.prependIfNull && resolved.anchorId === targetId) {
          break;
        }
        let insertIdx = -1;
        if (prevBlockId === null) {
          if (resolved.prependIfNull) {
            insertIdx = 0;
          } else if (resolved.anchorId !== null) {
            const idx = virtualSlotOrder.indexOf(resolved.anchorId);
            if (idx !== -1) {
              insertIdx = idx + 1;
            }
          }
        } else if (!resolved.prependIfNull && resolved.anchorId !== null) {
          if (resolved.anchorId === prevBlockId) {
            insertIdx = 0;
          } else {
            const idx = virtualSlotOrder.indexOf(resolved.anchorId);
            if (idx !== -1) {
              insertIdx = idx + 1;
            }
          }
        }
        if (insertIdx !== -1) {
          virtualSlotOrder.splice(insertIdx, 0, entry.blockId);
        }
      }
      return virtualSlotOrder.length > 0
        ? virtualSlotOrder[virtualSlotOrder.length - 1]!
        : prevBlockId;
    };

    const resolveAnchorThroughLiveState = (
      doc: typeof editor.state.doc,
      anchorId: string,
    ): string | null => {
      if (replacedDeferredRef.current.has(anchorId)) {
        let candidate: string | null = anchorId;
        const visited = new Set<string>();
        while (candidate && replacedDeferredRef.current.has(candidate) && !visited.has(candidate)) {
          visited.add(candidate);
          const mapped = replacedDeferredRef.current.get(candidate);
          if (mapped === null) {
            return null;
          }
          candidate = mapped ?? null;
        }
        if (candidate) {
          return retractedSlotRef.current.get(candidate) ?? candidate;
        }
        return null;
      }
      const replacingId = retractedSlotRef.current.get(anchorId);
      if (replacingId) {
        return replacingId;
      }
      if (isRetractingWithoutReplacement(anchorId)) {
        const resolved = resolvePrecedingLiveAnchor(doc, anchorId);
        if (resolved.found) {
          return resolveTrailingDeferredAnchor(resolved.prevBlockId, anchorId);
        }
      }
      return anchorId;
    };

    for (const delta of pendingPatch.mutations) {
      switch (delta.type) {
        case 'insert': {
          if (engine) {
            const deferredEntry = {
              block: delta.block,
              blockId: delta.block.id,
              afterBlockId: delta.afterBlockId,
            };
            pendingDeferredInsertsRef.current.set(delta.block.id, deferredEntry);
            engine.animateInsert(delta.block.id, () => {
              const currentId = deferredEntry.blockId;
              const latest = pendingDeferredInsertsRef.current.get(currentId);
              pendingDeferredInsertsRef.current.delete(currentId);
              if (editor.isDestroyed) return;
              const resolved = resolveEffectiveAfterTarget(
                latest?.afterBlockId ?? delta.afterBlockId,
              );
              insertBlockIntoEditor(editor, latest?.block ?? delta.block, resolved.afterBlockId, {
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
            const { found, prevBlockId } = resolvePrecedingLiveAnchor(
              editor.state.doc,
              pendingRep.retractedBlockId,
            );
            if (found) {
              const resolvedPrev = resolveTrailingDeferredAnchor(prevBlockId, delta.blockId);
              if (resolvedPrev !== delta.blockId) {
                replacedDeferredRef.current.set(delta.blockId, resolvedPrev);
              }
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
            if (
              cancelledDeferred.afterBlockId &&
              cancelledDeferred.afterBlockId !== delta.blockId
            ) {
              const resolvedAnchor = resolveAnchorThroughLiveState(
                editor.state.doc,
                cancelledDeferred.afterBlockId,
              );
              if (resolvedAnchor !== delta.blockId) {
                replacedDeferredRef.current.set(delta.blockId, resolvedAnchor);
              }
            }
            pendingDeferredInsertsRef.current.delete(delta.blockId);
            break;
          }
          if (!queuedRetractIds.has(delta.blockId)) {
            const { found, prevBlockId } = resolvePrecedingLiveAnchor(
              editor.state.doc,
              delta.blockId,
            );
            if (found) {
              const resolvedPrev = resolveTrailingDeferredAnchor(prevBlockId, delta.blockId);
              if (resolvedPrev !== delta.blockId) {
                replacedDeferredRef.current.set(delta.blockId, resolvedPrev);
              }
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
            const rebuilt = new Map<
              string,
              { block: NoteBlock; blockId: string; afterBlockId?: string | null }
            >();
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
              if (activeRepId) {
                pendingReplacementsRef.current.delete(activeRepId);
                if (activeRepId !== delta.retractedBlockId) {
                  replacedDeferredRef.current.set(delta.retractedBlockId, activeRepId);
                }
              }

              if (pendingEntry) {
                engine.animateInsert(pendingEntry.block.id, () => {
                  if (editor.isDestroyed) return;
                  insertBlockIntoEditor(editor, pendingEntry.block, prevBlockId, {
                    prependIfNull: found && prevBlockId === null,
                  });
                });
              }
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
          <EditorThemeContext.Provider value={theme}>
            <EditorContent editor={editor} />
          </EditorThemeContext.Provider>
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
