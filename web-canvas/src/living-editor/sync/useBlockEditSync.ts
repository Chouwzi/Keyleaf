import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import { useRef } from 'react';
import type { BlockType, NoteBlock } from '../../bridge-client/types';
import { extractBlockContentMd, findBlockRange } from './blockMapper';

export interface BlockEditPayload {
  lectureId: string;
  blockId: string;
  type: BlockType;
  contentMd: string;
  codeLang: string | null;
}

export interface NodeViewEditInput {
  blockId: string;
  type?: BlockType | null;
  contentMd: string;
  codeLang?: string | null;
}

export interface RestoreDeletedBlocksRequest {
  lectureId: string;
  restoredBlockIds: readonly string[];
  modifiedPayloads: readonly BlockEditPayload[];
  deletedBlockIds: readonly string[];
}

export interface BlockEditSyncDeps {
  getLectureId: () => string | null;
  getHydratedLectureId: () => string | null | undefined;
  getMode: () => 'live' | 'edit';
  getHostBlockRevision?: (lectureId: string, blockId: string) => number | undefined;
  getOnEditBlock: () =>
    | ((payload: {
        lectureId: string;
        blockId: string;
        type?: BlockType | null;
        contentMd: string;
        codeLang?: string | null;
      }) => void)
    | undefined;
  getOnLockBlock?: () => ((lectureId: string, blockId: string) => void) | undefined;
  getOnDeleteBlock?: () => ((lectureId: string, blockId: string) => void) | undefined;
  isBlockDeletedOnHost?: (lectureId: string, blockId: string) => boolean;
  getOnRestoreDeletedBlocks?: () =>
    | ((request: RestoreDeletedBlocksRequest) => void)
    | undefined;
}

function isBlockContentUnchanged(
  prevNode: ProseMirrorNode,
  nextNode: ProseMirrorNode,
): boolean {
  const prevExtracted = extractBlockContentMd(prevNode);
  const nextExtracted = extractBlockContentMd(nextNode);
  const prevCalloutKind = prevNode.attrs.calloutKind ?? null;
  const nextCalloutKind = nextNode.attrs.calloutKind ?? null;
  return (
    prevExtracted.type === nextExtracted.type &&
    prevExtracted.contentMd === nextExtracted.contentMd &&
    prevExtracted.codeLang === nextExtracted.codeLang &&
    prevCalloutKind === nextCalloutKind
  );
}

function collectTopLevelBlockIds(doc: ProseMirrorNode): Set<string> {
  const ids = new Set<string>();
  for (let i = 0; i < doc.childCount; i += 1) {
    const rawId = doc.child(i).attrs?.blockId;
    if (typeof rawId === 'string' && rawId.length > 0) {
      ids.add(rawId);
    }
  }
  return ids;
}

function collectTopLevelBlocksInSpan(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  out: Set<string>,
): void {
  const docSize = doc.content.size;
  const clampedFrom = Math.max(0, Math.min(from, docSize));
  const clampedTo = Math.max(clampedFrom, Math.min(to, docSize));
  if (clampedTo > clampedFrom) {
    doc.nodesBetween(clampedFrom, clampedTo, (node, _pos, parent) => {
      if (parent === doc) {
        const blockId = node.attrs?.blockId ? String(node.attrs.blockId) : null;
        if (blockId) out.add(blockId);
        return false;
      }
      return true;
    });
    return;
  }
  const resolved = doc.resolve(clampedFrom);
  if (resolved.depth >= 1) {
    const topNode = resolved.node(1);
    const blockId = topNode.attrs?.blockId ? String(topNode.attrs.blockId) : null;
    if (blockId) out.add(blockId);
  }
}

function resolveModifiedBlockIds(
  doc: ProseMirrorNode,
  transaction: Transaction,
  fallbackSelectionFrom: number,
): string[] {
  const blockIds = new Set<string>();
  let sawAnyMappedRange = false;

  for (let i = 0; i < transaction.mapping.maps.length; i += 1) {
    const stepMap = transaction.mapping.maps[i];
    if (!stepMap) continue;
    const restMapping = transaction.mapping.slice(i + 1);
    let stepHadRange = false;

    stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      stepHadRange = true;
      sawAnyMappedRange = true;
      const mappedStart = restMapping.map(newStart);
      const mappedEnd = restMapping.map(newEnd);
      collectTopLevelBlocksInSpan(doc, mappedStart, mappedEnd, blockIds);
    });

    if (!stepHadRange) {
      const step = transaction.steps[i] as { pos?: number; from?: number; to?: number } | undefined;
      if (step && typeof step.from === 'number' && typeof step.to === 'number') {
        sawAnyMappedRange = true;
        collectTopLevelBlocksInSpan(
          doc,
          restMapping.map(step.from),
          restMapping.map(step.to),
          blockIds,
        );
      } else if (step && typeof step.pos === 'number') {
        sawAnyMappedRange = true;
        const mappedPos = Math.max(0, Math.min(restMapping.map(step.pos), doc.content.size));
        const resolved = doc.resolve(mappedPos);
        if (resolved.depth >= 1) {
          const id = resolved.node(1).attrs?.blockId;
          if (id) blockIds.add(String(id));
        } else if (resolved.nodeAfter?.attrs?.blockId) {
          blockIds.add(String(resolved.nodeAfter.attrs.blockId));
        }
      }
    }
  }

  if (!sawAnyMappedRange && blockIds.size === 0) {
    const clamped = Math.max(0, Math.min(fallbackSelectionFrom, doc.content.size));
    const resolved = doc.resolve(clamped);
    const topNode = resolved.depth >= 1 ? resolved.node(1) : null;
    if (topNode?.attrs?.blockId) {
      blockIds.add(String(topNode.attrs.blockId));
    }
  }

  return Array.from(blockIds);
}

export class BlockEditSyncController {
  private deps: BlockEditSyncDeps;
  private editDebounceTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; payload: BlockEditPayload }
  >();
  private pendingCompositionEdits = new Map<string, BlockEditPayload>();
  private pendingCompositionDeletes = new Map<string, string>();
  private compositionFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private retractingIds = new Set<string>();
  private pendingLockedIds = new Set<string>();
  private locallyDeletedIds = new Set<string>();
  private pendingLocalEdits = new Map<
    string,
    { payload: BlockEditPayload; baseRevision: number }
  >();

  constructor(deps: BlockEditSyncDeps) {
    this.deps = deps;
  }

  updateDeps(deps: BlockEditSyncDeps): void {
    this.deps = deps;
  }

  markRetracting(blockId: string): void {
    this.retractingIds.add(blockId);
  }

  unmarkRetracting(blockId: string): void {
    this.retractingIds.delete(blockId);
  }

  clearRetracting(): void {
    this.retractingIds.clear();
  }

  unmarkLocallyDeleted(blockId: string): void {
    this.locallyDeletedIds.delete(blockId);
  }

  isBlockPendingEdit(blockId: string): boolean {
    return (
      this.editDebounceTimers.has(blockId) ||
      this.pendingCompositionEdits.has(blockId) ||
      this.pendingCompositionDeletes.has(blockId) ||
      this.pendingLockedIds.has(blockId) ||
      this.pendingLocalEdits.has(blockId)
    );
  }

  pendingLocalEditIds(): ReadonlySet<string> {
    return new Set(this.pendingLocalEdits.keys());
  }

  reconcileHostBlocks(blocks: readonly NoteBlock[]): void {
    const currentBlocks = new Map(blocks.map((block) => [block.id, block]));
    for (const [blockId, pending] of this.pendingLocalEdits) {
      const current = currentBlocks.get(blockId);
      if (
        current &&
        current.revision > pending.baseRevision &&
        current.type === pending.payload.type &&
        current.contentMd === pending.payload.contentMd &&
        current.codeLang === pending.payload.codeLang
      ) {
        this.pendingLocalEdits.delete(blockId);
      }
    }
  }

  clearPendingEdits(): void {
    this.pendingLockedIds.clear();
    this.pendingCompositionEdits.clear();
    this.pendingCompositionDeletes.clear();
    this.pendingLocalEdits.clear();
    this.locallyDeletedIds.clear();
    if (this.compositionFlushTimer) {
      clearTimeout(this.compositionFlushTimer);
      this.compositionFlushTimer = null;
    }
  }

  cancelPendingForBlock(blockId: string): void {
    this.pendingLockedIds.delete(blockId);
    this.pendingCompositionDeletes.delete(blockId);
    const debounced = this.editDebounceTimers.get(blockId);
    if (debounced) {
      clearTimeout(debounced.timer);
      this.editDebounceTimers.delete(blockId);
    }
    if (this.pendingCompositionEdits.delete(blockId) && this.pendingCompositionEdits.size === 0) {
      if (this.compositionFlushTimer) {
        clearTimeout(this.compositionFlushTimer);
        this.compositionFlushTimer = null;
      }
    }
  }

  private lockBlockNode(ed: Editor, blockId: string, allowComposing = false): void {
    if (ed.isDestroyed || (ed.view.composing && !allowComposing)) return;
    const range = findBlockRange(ed.state.doc, blockId);
    if (range && range.node.attrs.status !== 'user_locked') {
      ed.view.dispatch(
        ed.state.tr
          .setNodeMarkup(range.pos, undefined, { ...range.node.attrs, status: 'user_locked' })
          .setMeta('addToHistory', false),
      );
    }
    this.pendingLockedIds.delete(blockId);
  }

  private extractLiveBlockPayload(
    ed: Editor,
    pending: BlockEditPayload,
  ): BlockEditPayload | null {
    if (ed.isDestroyed) return null;
    if (this.deps.getHydratedLectureId() !== pending.lectureId) return null;
    if (this.retractingIds.has(pending.blockId)) return null;
    const range = findBlockRange(ed.state.doc, pending.blockId);
    if (!range) return null;
    const extracted = extractBlockContentMd(range.node);
    return {
      lectureId: pending.lectureId,
      blockId: pending.blockId,
      type: extracted.type,
      contentMd: extracted.contentMd,
      codeLang: extracted.codeLang,
    };
  }

  private emitIfLive(ed: Editor, pending: BlockEditPayload): void {
    const live = this.extractLiveBlockPayload(ed, pending);
    if (live) {
      const range = findBlockRange(ed.state.doc, live.blockId);
      this.pendingLocalEdits.set(live.blockId, {
        payload: live,
        baseRevision:
          this.deps.getHostBlockRevision?.(live.lectureId, live.blockId) ??
          (Number(range?.node.attrs.revision) || 0),
      });
      if (!ed.view.composing) {
        this.lockBlockNode(ed, live.blockId);
      } else {
        this.pendingLockedIds.add(live.blockId);
      }
      this.deps.getOnEditBlock()?.(live);
    }
  }

  private scheduleDebounce(ed: Editor, payload: BlockEditPayload): void {
    const existing = this.editDebounceTimers.get(payload.blockId);
    if (existing) {
      clearTimeout(existing.timer);
    }
    const timer = setTimeout(() => {
      this.editDebounceTimers.delete(payload.blockId);
      this.emitIfLive(ed, payload);
    }, 280);
    this.editDebounceTimers.set(payload.blockId, { timer, payload });
  }

  private flushDebouncedEditsForSet(ed: Editor | null, keepBlockIds?: Set<string>): void {
    const currentLectureId = this.deps.getLectureId();
    for (const [id, entry] of Array.from(this.editDebounceTimers.entries())) {
      if (keepBlockIds?.has(id) && entry.payload.lectureId === currentLectureId) {
        continue;
      }
      clearTimeout(entry.timer);
      this.editDebounceTimers.delete(id);
      if (ed) {
        this.emitIfLive(ed, entry.payload);
      }
    }
  }

  flushDebouncedEdits(ed: Editor | null, keepCurrentBlockId?: string): void {
    this.flushDebouncedEditsForSet(
      ed,
      keepCurrentBlockId !== undefined ? new Set([keepCurrentBlockId]) : undefined,
    );
  }

  private flushPendingCompositionEditsForSet(
    ed: Editor,
    keepBlockIds?: Set<string>,
    lectureIdFilter?: string,
  ): void {
    for (const [id, pending] of Array.from(this.pendingCompositionEdits.entries())) {
      if (
        keepBlockIds?.has(id) &&
        (lectureIdFilter === undefined || pending.lectureId === lectureIdFilter)
      ) {
        continue;
      }
      this.pendingCompositionEdits.delete(id);
      const staleDebounce = this.editDebounceTimers.get(pending.blockId);
      if (staleDebounce) {
        clearTimeout(staleDebounce.timer);
        this.editDebounceTimers.delete(pending.blockId);
      }
      this.emitIfLive(ed, pending);
    }
    if (this.pendingCompositionEdits.size === 0 && this.compositionFlushTimer) {
      clearTimeout(this.compositionFlushTimer);
      this.compositionFlushTimer = null;
    }
  }

  private flushPendingCompositionDeletes(ed: Editor): void {
    if (ed.isDestroyed || this.pendingCompositionDeletes.size === 0) return;
    const entries = Array.from(this.pendingCompositionDeletes.entries());
    this.pendingCompositionDeletes.clear();
    for (const [blockId, lectureId] of entries) {
      if (this.deps.getHydratedLectureId() !== lectureId) continue;
      if (this.retractingIds.has(blockId)) continue;
      if (findBlockRange(ed.state.doc, blockId)) continue;
      this.cancelPendingForBlock(blockId);
      this.pendingLocalEdits.delete(blockId);
      this.locallyDeletedIds.add(blockId);
      this.deps.getOnDeleteBlock?.()?.(lectureId, blockId);
    }
  }

  flushPendingCompositionEdit(ed: Editor): void {
    this.flushPendingCompositionEditsForSet(ed);
    this.flushPendingCompositionDeletes(ed);
  }

  flushAll(ed: Editor, allowComposing = false): void {
    this.flushPendingCompositionEdit(ed);
    this.flushDebouncedEdits(ed);
    if (!ed.view.composing || allowComposing) {
      for (const blockId of Array.from(this.pendingLockedIds)) {
        this.lockBlockNode(ed, blockId, allowComposing);
      }
    }
  }

  private collectDeletedBlockIds(
    beforeIds: ReadonlySet<string>,
    afterIds: ReadonlySet<string>,
  ): string[] {
    const deleted: string[] = [];
    for (const blockId of beforeIds) {
      if (!afterIds.has(blockId) && !this.retractingIds.has(blockId)) {
        deleted.push(blockId);
      }
    }
    return deleted;
  }

  private collectRestoredDeletedIds(
    beforeIds: ReadonlySet<string>,
    afterIds: ReadonlySet<string>,
    targetLectureId: string,
  ): string[] {
    const restored: string[] = [];
    for (const blockId of afterIds) {
      if (beforeIds.has(blockId)) continue;
      if (
        this.locallyDeletedIds.has(blockId) ||
        Boolean(this.deps.isBlockDeletedOnHost?.(targetLectureId, blockId))
      ) {
        restored.push(blockId);
      }
    }
    return restored;
  }

  private handleRestoredDeletedUpdate(
    targetLectureId: string,
    restoredDeletedIds: readonly string[],
    modifiedEntries: ReadonlyArray<{ blockId: string; payload: BlockEditPayload }>,
    deletedBlockIds: readonly string[],
  ): void {
    for (const blockId of restoredDeletedIds) {
      this.locallyDeletedIds.delete(blockId);
      this.cancelPendingForBlock(blockId);
      this.pendingLocalEdits.delete(blockId);
    }
    for (const { blockId } of modifiedEntries) {
      this.cancelPendingForBlock(blockId);
    }
    for (const blockId of deletedBlockIds) {
      this.cancelPendingForBlock(blockId);
      this.pendingLocalEdits.delete(blockId);
    }
    if (this.deps.getHydratedLectureId() !== targetLectureId) return;

    const restoreHandler = this.deps.getOnRestoreDeletedBlocks?.();
    if (!restoreHandler) return;

    for (const blockId of deletedBlockIds) {
      this.locallyDeletedIds.add(blockId);
    }
    restoreHandler({
      lectureId: targetLectureId,
      restoredBlockIds: restoredDeletedIds,
      modifiedPayloads: modifiedEntries.map((entry) => entry.payload),
      deletedBlockIds,
    });
  }

  private collectModifiedEntries(
    ed: Editor,
    transaction: Transaction,
    targetLectureId: string,
    skipIds: ReadonlySet<string>,
  ): Array<{ blockId: string; payload: BlockEditPayload }> {
    const candidateBlockIds = resolveModifiedBlockIds(
      ed.state.doc,
      transaction,
      ed.state.selection.from,
    );
    const entries: Array<{ blockId: string; payload: BlockEditPayload }> = [];

    for (const blockId of candidateBlockIds) {
      if (this.retractingIds.has(blockId)) {
        this.cancelPendingForBlock(blockId);
        continue;
      }
      if (skipIds.has(blockId)) continue;

      const range = findBlockRange(ed.state.doc, blockId);
      if (!range) continue;

      const prevRange = findBlockRange(transaction.before, blockId);
      if (prevRange && isBlockContentUnchanged(prevRange.node, range.node)) {
        continue;
      }

      const extracted = extractBlockContentMd(range.node);
      entries.push({
        blockId,
        payload: {
          lectureId: targetLectureId,
          blockId,
          type: extracted.type,
          contentMd: extracted.contentMd,
          codeLang: extracted.codeLang,
        },
      });
    }

    return entries;
  }

  private handleComposingUpdate(
    ed: Editor,
    targetLectureId: string,
    deletedBlockIds: readonly string[],
    modifiedEntries: ReadonlyArray<{ blockId: string; payload: BlockEditPayload }>,
  ): void {
    for (const blockId of deletedBlockIds) {
      this.cancelPendingForBlock(blockId);
      this.pendingCompositionDeletes.set(blockId, targetLectureId);
    }
    if (modifiedEntries.length === 0) return;

    const modifiedSet = new Set(modifiedEntries.map((entry) => entry.blockId));
    if (this.pendingCompositionEdits.size > 0) {
      this.flushPendingCompositionEditsForSet(ed, modifiedSet, targetLectureId);
    }
    this.flushDebouncedEditsForSet(ed, modifiedSet);

    for (const { blockId, payload } of modifiedEntries) {
      this.deps.getOnLockBlock?.()?.(targetLectureId, blockId);
      const existingDebounce = this.editDebounceTimers.get(blockId);
      if (existingDebounce) {
        clearTimeout(existingDebounce.timer);
        this.editDebounceTimers.delete(blockId);
      }
      this.pendingLockedIds.add(blockId);
      this.pendingCompositionEdits.set(blockId, payload);
    }
  }

  private handleDeleteUpdate(
    ed: Editor,
    targetLectureId: string,
    deletedBlockIds: readonly string[],
    modifiedEntries: ReadonlyArray<{ blockId: string; payload: BlockEditPayload }>,
  ): void {
    for (const blockId of deletedBlockIds) {
      this.cancelPendingForBlock(blockId);
      this.pendingLocalEdits.delete(blockId);
    }
    const modifiedSet = new Set(modifiedEntries.map((entry) => entry.blockId));
    if (this.pendingCompositionEdits.size > 0) {
      this.flushPendingCompositionEditsForSet(ed, modifiedSet, targetLectureId);
    }
    this.flushDebouncedEditsForSet(ed, modifiedSet);

    // Flush surviving receiving-block edits synchronously before deleting absorbed blocks.
    for (const { blockId, payload } of modifiedEntries) {
      this.deps.getOnLockBlock?.()?.(targetLectureId, blockId);
      this.cancelPendingForBlock(blockId);
      this.emitIfLive(ed, payload);
    }

    if (this.deps.getHydratedLectureId() === targetLectureId) {
      for (const blockId of deletedBlockIds) {
        this.locallyDeletedIds.add(blockId);
        this.deps.getOnDeleteBlock?.()?.(targetLectureId, blockId);
      }
    }
  }

  handleUpdate(ed: Editor, transaction: Transaction): void {
    const targetLectureId = this.deps.getLectureId();
    if (this.deps.getMode() !== 'edit' || !targetLectureId) return;
    // Undo/redo run with addToHistory=false but are real user edits that must reach the database.
    const isHistoryStep = transaction.getMeta('history$') !== undefined;
    if (!isHistoryStep && transaction.getMeta('addToHistory') === false) return;

    const beforeIds = collectTopLevelBlockIds(transaction.before);
    const afterIds = collectTopLevelBlockIds(ed.state.doc);

    for (const blockId of afterIds) {
      this.pendingCompositionDeletes.delete(blockId);
    }

    const deletedBlockIds = this.collectDeletedBlockIds(beforeIds, afterIds);
    const restoredDeletedIds = isHistoryStep
      ? this.collectRestoredDeletedIds(beforeIds, afterIds, targetLectureId)
      : [];

    const modifiedEntries = this.collectModifiedEntries(
      ed,
      transaction,
      targetLectureId,
      new Set(restoredDeletedIds),
    );

    if (restoredDeletedIds.length > 0) {
      this.handleRestoredDeletedUpdate(
        targetLectureId,
        restoredDeletedIds,
        modifiedEntries,
        deletedBlockIds,
      );
      return;
    }

    if (ed.view.composing) {
      this.handleComposingUpdate(ed, targetLectureId, deletedBlockIds, modifiedEntries);
      return;
    }

    if (deletedBlockIds.length > 0) {
      this.handleDeleteUpdate(ed, targetLectureId, deletedBlockIds, modifiedEntries);
      return;
    }

    if (modifiedEntries.length === 0) return;

    const modifiedSet = new Set(modifiedEntries.map((entry) => entry.blockId));

    if (this.pendingCompositionEdits.size > 0) {
      this.flushPendingCompositionEditsForSet(ed, modifiedSet, targetLectureId);
    }
    this.flushDebouncedEditsForSet(ed, modifiedSet);

    for (const { blockId, payload } of modifiedEntries) {
      this.deps.getOnLockBlock?.()?.(targetLectureId, blockId);
      this.pendingCompositionEdits.delete(blockId);
      this.lockBlockNode(ed, blockId);
      this.scheduleDebounce(ed, payload);
    }
  }

  handleNodeViewEdit(ed: Editor | null, input: NodeViewEditInput): void {
    const targetLectureId = this.deps.getLectureId();
    if (!targetLectureId) return;
    if (this.deps.getHydratedLectureId() !== targetLectureId) return;
    if (this.retractingIds.has(input.blockId)) return;
    if (!ed || ed.isDestroyed) return;
    const range = findBlockRange(ed.state.doc, input.blockId);
    if (!range) return;
    this.cancelPendingForBlock(input.blockId);
    this.deps.getOnLockBlock?.()?.(targetLectureId, input.blockId);
    this.lockBlockNode(ed, input.blockId);
    const extracted = extractBlockContentMd(range.node);
    const payload: BlockEditPayload = {
      lectureId: targetLectureId,
      blockId: input.blockId,
      type: input.type ?? extracted.type,
      contentMd: input.contentMd,
      codeLang: input.codeLang === undefined ? extracted.codeLang : input.codeLang,
    };
    this.pendingLocalEdits.set(input.blockId, {
      payload,
      baseRevision:
        this.deps.getHostBlockRevision?.(targetLectureId, input.blockId) ??
        (Number(range.node.attrs.revision) || 0),
    });
    this.deps.getOnEditBlock()?.(payload);
  }

  attachEditor(ed: Editor): () => void {
    const dom = ed.view.dom;

    const scheduleOrFlushDeferredEdit = (immediate: boolean) => {
      if (this.compositionFlushTimer) {
        clearTimeout(this.compositionFlushTimer);
        this.compositionFlushTimer = null;
      }
      if (immediate) {
        this.flushDebouncedEditsForSet(ed, new Set(this.pendingCompositionEdits.keys()));
      }
      const attempt = (retriesLeft: number) => {
        if (ed.isDestroyed) return;
        if (ed.view.composing) {
          if (retriesLeft > 0) {
            this.compositionFlushTimer = setTimeout(() => {
              this.compositionFlushTimer = null;
              attempt(retriesLeft - 1);
            }, 30);
            return;
          }
          if (!immediate) {
            return;
          }
        }
        if (this.pendingCompositionEdits.size === 0 && this.pendingCompositionDeletes.size === 0) {
          for (const blockId of Array.from(this.pendingLockedIds)) this.lockBlockNode(ed, blockId);
          return;
        }
        const hasPendingDeletes = this.pendingCompositionDeletes.size > 0;
        const entries = Array.from(this.pendingCompositionEdits.values());
        this.pendingCompositionEdits.clear();
        for (const pending of entries) {
          const staleDebounce = this.editDebounceTimers.get(pending.blockId);
          if (staleDebounce) {
            clearTimeout(staleDebounce.timer);
            this.editDebounceTimers.delete(pending.blockId);
          }
          const payload = this.extractLiveBlockPayload(ed, pending);
          if (!payload) continue;
          if (immediate || hasPendingDeletes) {
            this.emitIfLive(ed, payload);
          } else {
            this.lockBlockNode(ed, payload.blockId);
            this.scheduleDebounce(ed, payload);
          }
        }
        if (hasPendingDeletes) {
          this.flushPendingCompositionDeletes(ed);
        }
        if (!ed.view.composing) {
          for (const blockId of Array.from(this.pendingLockedIds)) this.lockBlockNode(ed, blockId);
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
      if (this.compositionFlushTimer) {
        clearTimeout(this.compositionFlushTimer);
        this.compositionFlushTimer = null;
      }
      for (const entry of this.editDebounceTimers.values()) {
        clearTimeout(entry.timer);
      }
      this.editDebounceTimers.clear();
      this.pendingCompositionEdits.clear();
      this.pendingCompositionDeletes.clear();
      this.retractingIds.clear();
      this.pendingLockedIds.clear();
      this.locallyDeletedIds.clear();
    };
  }
}

export function useBlockEditSync(deps: BlockEditSyncDeps): BlockEditSyncController {
  const controllerRef = useRef<BlockEditSyncController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new BlockEditSyncController(deps);
  } else {
    controllerRef.current.updateDeps(deps);
  }
  return controllerRef.current;
}
