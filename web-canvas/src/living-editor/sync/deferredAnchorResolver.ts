import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NoteBlock } from '../../bridge-client/types';

export interface DeferredInsertEntry {
  block: NoteBlock;
  blockId: string;
  afterBlockId?: string | null;
}

export interface PendingReplacementEntry {
  block: NoteBlock;
  retractedBlockId: string;
}

export interface DeferredAnchorState {
  pendingReplacements: ReadonlyMap<string, PendingReplacementEntry>;
  retractedSlot: ReadonlyMap<string, string>;
  pendingDeferredInserts: ReadonlyMap<string, DeferredInsertEntry>;
  replacedDeferred: ReadonlyMap<string, string | null>;
  isRetractingWithoutReplacement: (blockId: string) => boolean;
}

export function resolveEffectiveAfterTarget(
  state: Pick<DeferredAnchorState, 'pendingReplacements' | 'replacedDeferred'>,
  rawAfterId: string | null | undefined,
): { afterBlockId: string | null | undefined; prependIfNull: boolean } {
  if (!rawAfterId) {
    return { afterBlockId: rawAfterId, prependIfNull: false };
  }
  let candidate: string | null = rawAfterId;
  const visited = new Set<string>();
  while (candidate && state.replacedDeferred.has(candidate) && !visited.has(candidate)) {
    visited.add(candidate);
    const mapped = state.replacedDeferred.get(candidate);
    if (mapped === null) {
      return { afterBlockId: null, prependIfNull: true };
    }
    candidate = mapped ?? null;
  }
  const pendingRep = candidate ? state.pendingReplacements.get(candidate) : undefined;
  return {
    afterBlockId: pendingRep?.retractedBlockId ?? candidate,
    prependIfNull: false,
  };
}

function normalizeSlotAnchor(
  state: Pick<DeferredAnchorState, 'pendingReplacements' | 'retractedSlot' | 'replacedDeferred'>,
  rawAfterId: string | null | undefined,
): { anchorId: string | null; prependIfNull: boolean } {
  const eff = resolveEffectiveAfterTarget(state, rawAfterId);
  if (eff.prependIfNull) {
    return { anchorId: null, prependIfNull: true };
  }
  if (!eff.afterBlockId) {
    return { anchorId: null, prependIfNull: false };
  }
  return {
    anchorId: state.retractedSlot.get(eff.afterBlockId) ?? eff.afterBlockId,
    prependIfNull: false,
  };
}

export function resolvePrecedingLiveAnchor(
  state: Pick<DeferredAnchorState, 'retractedSlot' | 'isRetractingWithoutReplacement'>,
  doc: ProseMirrorNode,
  targetId: string,
): { found: boolean; prevBlockId: string | null } {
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
    const replacingId = state.retractedSlot.get(candId);
    if (replacingId) {
      return { found: true, prevBlockId: replacingId };
    }
    if (state.isRetractingWithoutReplacement(candId)) {
      continue;
    }
    return { found: true, prevBlockId: candId };
  }
  return { found: true, prevBlockId: null };
}

export function resolveTrailingDeferredAnchor(
  state: Pick<
    DeferredAnchorState,
    'pendingReplacements' | 'retractedSlot' | 'pendingDeferredInserts' | 'replacedDeferred'
  >,
  prevBlockId: string | null,
  targetId: string,
): string | null {
  const virtualSlotOrder: string[] = [];
  for (const entry of state.pendingDeferredInserts.values()) {
    const resolved = normalizeSlotAnchor(state, entry.afterBlockId);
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
}

export function resolveCancelledDeferredPredecessor(
  state: DeferredAnchorState,
  doc: ProseMirrorNode,
  targetId: string,
  rawAfterId: string | null | undefined,
): { found: boolean; prevBlockId: string | null } {
  const virtualDoc: string[] = [];
  for (let i = 0; i < doc.childCount; i += 1) {
    const rawId = doc.child(i).attrs.blockId ? String(doc.child(i).attrs.blockId) : null;
    if (!rawId) continue;
    const replacingId = state.retractedSlot.get(rawId);
    if (replacingId) {
      virtualDoc.push(replacingId);
      continue;
    }
    if (state.isRetractingWithoutReplacement(rawId)) {
      continue;
    }
    virtualDoc.push(rawId);
  }

  for (const entry of state.pendingDeferredInserts.values()) {
    const resolved = normalizeSlotAnchor(state, entry.afterBlockId);
    // Stop simulating past the earliest queued insert targeting `targetId` so FIFO
    // drainQueues() never maps `targetId` to a sibling that drains later.
    if (!resolved.prependIfNull && resolved.anchorId === targetId) {
      break;
    }
    if (virtualDoc.includes(entry.blockId)) {
      continue;
    }
    let insertIdx: number;
    if (resolved.prependIfNull) {
      insertIdx = 0;
    } else if (resolved.anchorId) {
      const anchorIdx = virtualDoc.indexOf(resolved.anchorId);
      insertIdx = anchorIdx !== -1 ? anchorIdx + 1 : virtualDoc.length;
    } else {
      insertIdx = virtualDoc.length;
    }
    virtualDoc.splice(insertIdx, 0, entry.blockId);
  }

  const targetIdx = virtualDoc.indexOf(targetId);
  if (targetIdx !== -1) {
    return {
      found: true,
      prevBlockId: targetIdx > 0 ? virtualDoc[targetIdx - 1]! : null,
    };
  }

  const fallback = normalizeSlotAnchor(state, rawAfterId);
  if (fallback.prependIfNull) {
    return { found: true, prevBlockId: null };
  }
  if (!fallback.anchorId) {
    return {
      found: true,
      prevBlockId: virtualDoc.length > 0 ? virtualDoc[virtualDoc.length - 1]! : null,
    };
  }
  if (state.isRetractingWithoutReplacement(fallback.anchorId)) {
    const resolved = resolvePrecedingLiveAnchor(state, doc, fallback.anchorId);
    if (resolved.found) {
      return {
        found: true,
        prevBlockId: resolveTrailingDeferredAnchor(state, resolved.prevBlockId, fallback.anchorId),
      };
    }
  }
  return { found: true, prevBlockId: fallback.anchorId };
}
