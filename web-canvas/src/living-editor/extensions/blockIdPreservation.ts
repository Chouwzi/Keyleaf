import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';

const blockIdPreservationKey = new PluginKey('blockIdPreservation');

interface TrackedBlockMeta {
  pos: number;
  end: number;
  blockId: string;
  sortKey: string;
  audioStartMs: number;
  audioEndMs: number;
  revision: number;
}

interface OrphanBlock {
  pos: number;
  end: number;
  node: ProseMirrorNode;
}

function collectTopLevelTrackedBlocks(
  doc: ProseMirrorNode,
  allowedTypes: ReadonlySet<string>,
): TrackedBlockMeta[] {
  const result: TrackedBlockMeta[] = [];
  let offset = 0;
  for (let i = 0; i < doc.childCount; i += 1) {
    const child = doc.child(i);
    const end = offset + child.nodeSize;
    if (allowedTypes.has(child.type.name) && child.attrs.blockId) {
      result.push({
        pos: offset,
        end,
        blockId: String(child.attrs.blockId),
        sortKey: String(child.attrs.sortKey ?? ''),
        audioStartMs: Number(child.attrs.audioStartMs ?? 0),
        audioEndMs: Number(child.attrs.audioEndMs ?? 0),
        revision: Number(child.attrs.revision ?? 1),
      });
    }
    offset = end;
  }
  return result;
}

function collectNewDocState(
  doc: ProseMirrorNode,
  allowedTypes: ReadonlySet<string>,
): { presentIds: Set<string>; orphans: OrphanBlock[] } {
  const presentIds = new Set<string>();
  const orphans: OrphanBlock[] = [];
  let offset = 0;
  for (let i = 0; i < doc.childCount; i += 1) {
    const child = doc.child(i);
    const end = offset + child.nodeSize;
    if (child.attrs.blockId) {
      presentIds.add(String(child.attrs.blockId));
    } else if (
      allowedTypes.has(child.type.name) &&
      !(child.type.name === 'paragraph' && child.content.size === 0)
    ) {
      orphans.push({ pos: offset, end, node: child });
    }
    offset = end;
  }
  return { presentIds, orphans };
}

function mapSpanThroughTransactions(
  pos: number,
  end: number,
  transactions: readonly Transaction[],
): { start: number; end: number } {
  let mappedStart = pos;
  let mappedEnd = end;
  for (const tr of transactions) {
    if (!tr.docChanged) continue;
    mappedStart = tr.mapping.map(mappedStart, -1);
    mappedEnd = tr.mapping.map(mappedEnd, 1);
  }
  return { start: mappedStart, end: mappedEnd };
}

export function createBlockIdPreservationPlugin(blockTypes: readonly string[]): Plugin {
  const allowedTypes = new Set(blockTypes);

  return new Plugin({
    key: blockIdPreservationKey,
    appendTransaction(transactions, oldState, newState) {
      const hasUserDocChange = transactions.some(
        (tr) =>
          tr.docChanged &&
          tr.getMeta('addToHistory') !== false &&
          !tr.getMeta('preventUpdate'),
      );
      if (!hasUserDocChange) return null;

      const oldBlocks = collectTopLevelTrackedBlocks(oldState.doc, allowedTypes);
      if (oldBlocks.length === 0) return null;

      const { presentIds, orphans } = collectNewDocState(newState.doc, allowedTypes);
      if (orphans.length === 0) return null;

      const removedBlocks = oldBlocks.filter((b) => !presentIds.has(b.blockId));
      if (removedBlocks.length === 0) return null;

      const mappedRemoved = removedBlocks.map((block) => ({
        block,
        span: mapSpanThroughTransactions(block.pos, block.end, transactions),
      }));

      const usedIds = new Set<string>();
      const tr = newState.tr;
      let modified = false;

      for (const orphan of orphans) {
        const candidate = mappedRemoved.find(
          ({ block, span }) =>
            !usedIds.has(block.blockId) &&
            span.start < orphan.end &&
            span.end > orphan.pos,
        );
        if (!candidate) continue;
        usedIds.add(candidate.block.blockId);
        tr.setNodeMarkup(orphan.pos, undefined, {
          ...orphan.node.attrs,
          blockId: candidate.block.blockId,
          sortKey: candidate.block.sortKey,
          audioStartMs: candidate.block.audioStartMs,
          audioEndMs: candidate.block.audioEndMs,
          revision: candidate.block.revision,
          status: 'user_locked',
        });
        modified = true;
      }

      if (!modified) return null;
      return tr.setMeta('addToHistory', false);
    },
  });
}
