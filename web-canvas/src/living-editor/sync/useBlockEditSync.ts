import type { Editor } from '@tiptap/core';
import type { Transaction } from '@tiptap/pm/state';
import { useRef } from 'react';
import type { BlockType } from '../../bridge-client/types';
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

export interface BlockEditSyncDeps {
  getLectureId: () => string | null;
  getHydratedLectureId: () => string | null | undefined;
  getMode: () => 'live' | 'edit';
  getOnEditBlock: () =>
    | ((payload: {
        lectureId: string;
        blockId: string;
        type?: BlockType | null;
        contentMd: string;
        codeLang?: string | null;
      }) => void)
    | undefined;
}

export class BlockEditSyncController {
  private deps: BlockEditSyncDeps;
  private editDebounceTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; payload: BlockEditPayload }
  >();
  private pendingCompositionEdit: BlockEditPayload | null = null;
  private compositionFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private retractingIds = new Set<string>();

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

  cancelPendingForBlock(blockId: string): void {
    const debounced = this.editDebounceTimers.get(blockId);
    if (debounced) {
      clearTimeout(debounced.timer);
      this.editDebounceTimers.delete(blockId);
    }
    if (this.pendingCompositionEdit?.blockId === blockId) {
      this.pendingCompositionEdit = null;
      if (this.compositionFlushTimer) {
        clearTimeout(this.compositionFlushTimer);
        this.compositionFlushTimer = null;
      }
    }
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
      if (range && range.node.attrs.status !== 'user_locked' && !ed.view.composing) {
        ed.view.dispatch(
          ed.state.tr
            .setNodeMarkup(range.pos, undefined, { ...range.node.attrs, status: 'user_locked' })
            .setMeta('addToHistory', false),
        );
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

  flushDebouncedEdits(ed: Editor | null, keepCurrentBlockId?: string): void {
    for (const [id, entry] of Array.from(this.editDebounceTimers.entries())) {
      if (
        keepCurrentBlockId !== undefined &&
        id === keepCurrentBlockId &&
        entry.payload.lectureId === this.deps.getLectureId()
      ) {
        continue;
      }
      clearTimeout(entry.timer);
      this.editDebounceTimers.delete(id);
      if (ed) {
        this.emitIfLive(ed, entry.payload);
      }
    }
  }

  flushPendingCompositionEdit(ed: Editor): void {
    if (this.compositionFlushTimer) {
      clearTimeout(this.compositionFlushTimer);
      this.compositionFlushTimer = null;
    }
    const pending = this.pendingCompositionEdit;
    if (!pending) return;
    this.pendingCompositionEdit = null;
    const staleDebounce = this.editDebounceTimers.get(pending.blockId);
    if (staleDebounce) {
      clearTimeout(staleDebounce.timer);
      this.editDebounceTimers.delete(pending.blockId);
    }
    this.emitIfLive(ed, pending);
  }

  flushAll(ed: Editor): void {
    this.flushPendingCompositionEdit(ed);
    this.flushDebouncedEdits(ed);
  }

  handleUpdate(ed: Editor, transaction: Transaction): void {
    const targetLectureId = this.deps.getLectureId();
    if (this.deps.getMode() !== 'edit' || !targetLectureId) return;
    if (transaction.getMeta('addToHistory') === false) return;

    const { from } = ed.state.selection;
    const resolved = ed.state.doc.resolve(Math.min(from, ed.state.doc.content.size));
    const topNode = resolved.depth >= 1 ? resolved.node(1) : null;
    const blockId = topNode?.attrs?.blockId ? String(topNode.attrs.blockId) : null;
    if (!blockId || !topNode) return;

    if (
      this.pendingCompositionEdit &&
      (this.pendingCompositionEdit.blockId !== blockId ||
        this.pendingCompositionEdit.lectureId !== targetLectureId)
    ) {
      this.flushPendingCompositionEdit(ed);
    }
    this.flushDebouncedEdits(ed, blockId);

    if (this.retractingIds.has(blockId)) {
      this.cancelPendingForBlock(blockId);
      return;
    }

    const extracted = extractBlockContentMd(topNode);
    const payload: BlockEditPayload = {
      lectureId: targetLectureId,
      blockId,
      type: extracted.type,
      contentMd: extracted.contentMd,
      codeLang: extracted.codeLang,
    };

    if (ed.view.composing) {
      const existingDebounce = this.editDebounceTimers.get(blockId);
      if (existingDebounce) {
        clearTimeout(existingDebounce.timer);
        this.editDebounceTimers.delete(blockId);
      }
      this.pendingCompositionEdit = payload;
      return;
    }

    if (this.pendingCompositionEdit?.blockId === blockId) {
      this.pendingCompositionEdit = null;
    }
    this.scheduleDebounce(ed, payload);
  }

  handleNodeViewEdit(ed: Editor | null, input: NodeViewEditInput): void {
    const targetLectureId = this.deps.getLectureId();
    if (!targetLectureId) return;
    if (this.deps.getHydratedLectureId() !== targetLectureId) return;
    if (this.retractingIds.has(input.blockId)) return;
    if (!ed || ed.isDestroyed || findBlockRange(ed.state.doc, input.blockId) === null) return;
    this.cancelPendingForBlock(input.blockId);
    this.deps.getOnEditBlock()?.({
      lectureId: targetLectureId,
      ...input,
    });
  }

  attachEditor(ed: Editor): () => void {
    const dom = ed.view.dom;

    const scheduleOrFlushDeferredEdit = (immediate: boolean) => {
      if (this.compositionFlushTimer) {
        clearTimeout(this.compositionFlushTimer);
        this.compositionFlushTimer = null;
      }
      if (immediate) {
        this.flushDebouncedEdits(ed, this.pendingCompositionEdit?.blockId);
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
        const pending = this.pendingCompositionEdit;
        if (!pending) return;
        this.pendingCompositionEdit = null;
        const staleDebounce = this.editDebounceTimers.get(pending.blockId);
        if (staleDebounce) {
          clearTimeout(staleDebounce.timer);
          this.editDebounceTimers.delete(pending.blockId);
        }
        const payload = this.extractLiveBlockPayload(ed, pending);
        if (!payload) return;
        if (immediate) {
          this.deps.getOnEditBlock()?.(payload);
        } else {
          this.scheduleDebounce(ed, payload);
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
      this.pendingCompositionEdit = null;
      this.retractingIds.clear();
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
