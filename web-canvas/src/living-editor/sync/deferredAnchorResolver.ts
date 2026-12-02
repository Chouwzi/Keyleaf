import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NoteBlock } from '../../bridge-client/types';

export interface DeferredInsertEntry {
  block: NoteBlock;
  blockId: string;
  afterBlockId?: string | null;
  prependIfNull?: boolean;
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
  prependIfNull = false,
): { afterBlockId: string | null | undefined; prependIfNull: boolean } {
  if (prependIfNull) {
    return { afterBlockId: null, prependIfNull: true };
  }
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
  prependIfNull = false,
): { anchorId: string | null; prependIfNull: boolean } {
  const eff = resolveEffectiveAfterTarget(state, rawAfterId, prependIfNull);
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

function buildVirtualDoc(state: DeferredAnchorState, doc: ProseMirrorNode): string[] {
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
  return virtualDoc;
}

export function resolveRetractedPredecessor(
  state: DeferredAnchorState,
  doc: ProseMirrorNode,
  targetId: string,
  fallback?: { rawAfterId: string | null | undefined; prependIfNull?: boolean },
): { found: boolean; prevBlockId: string | null } {
  const virtualDoc = buildVirtualDoc(state, doc);

  for (const entry of state.pendingDeferredInserts.values()) {
    const resolved = normalizeSlotAnchor(state, entry.afterBlockId, entry.prependIfNull);
    if (!resolved.prependIfNull && resolved.anchorId === targetId) {
      const currentTargetIdx = virtualDoc.indexOf(targetId);
      if (currentTargetIdx !== -1) {
        if (currentTargetIdx > 0) {
          entry.afterBlockId = virtualDoc[currentTargetIdx - 1]!;
          entry.prependIfNull = false;
        } else {
          entry.afterBlockId = null;
          entry.prependIfNull = true;
        }
        if (!virtualDoc.includes(entry.blockId)) {
          virtualDoc.splice(currentTargetIdx + 1, 0, entry.blockId);
        }
        continue;
      }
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

  if (!fallback) {
    return { found: false, prevBlockId: null };
  }

  const resolvedFallback = normalizeSlotAnchor(state, fallback.rawAfterId, fallback.prependIfNull);
  if (resolvedFallback.prependIfNull) {
    return { found: true, prevBlockId: null };
  }
  if (!resolvedFallback.anchorId) {
    return {
      found: true,
      prevBlockId: virtualDoc.length > 0 ? virtualDoc[virtualDoc.length - 1]! : null,
    };
  }
  return { found: true, prevBlockId: resolvedFallback.anchorId };
}
