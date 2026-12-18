import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import {
  addMindmapChild,
  addMindmapSibling,
  buildMindmapFromOutline,
  clampMindmapLabel,
  collectMindmapSubtreeIds,
  convertMindmapBranchToFlowOffline,
  countMindmapDescendants,
  createBlankMindmap,
  deleteMindmapBranch,
  EMPTY_MINDMAP_HISTORY,
  getVisibleMindmapNodeIds,
  graftMindmapBranch,
  listMindmapReparentTargets,
  MINDMAP_HISTORY_LIMIT,
  MINDMAP_MAX_LABEL_CHARS,
  MINDMAP_MAX_NODES,
  moveMindmapSibling,
  normalizeMindmapDocument,
  parseMindmapJson,
  recordMindmapHistory,
  redoMindmapHistory,
  reparentMindmapNode,
  resolveMindmapBranchColor,
  simplifyMindmapBranchOffline,
  toggleMindmapCollapsed,
  undoMindmapHistory,
  updateMindmapNode,
  type MindmapIdFactory,
} from './mindmapDocument';
import type { MindmapDocument } from './studioArtifactTypes';

function seqIds(prefix = 'n'): MindmapIdFactory {
  let i = 0;
  return () => {
    i += 1;
    return `${prefix}${i}`;
  };
}

function baseDoc(): { doc: MindmapDocument; ids: MindmapIdFactory } {
  const ids = seqIds();
  const doc = createBlankMindmap({
    scopeKind: 'lecture',
    scopeId: 'lec_1',
    title: 'Thuật toán Dijkstra',
    now: 1,
    idFactory: ids,
  });
  return { doc, ids };
}

function block(partial: Partial<NoteBlock> & Pick<NoteBlock, 'id' | 'type' | 'contentMd'>): NoteBlock {
  return {
    lectureId: 'lec_1',
    sortKey: partial.id,
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 0,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1,
    ...partial,
  } as NoteBlock;
}

describe('mindmapDocument tree operations', () => {
  it('adds children and siblings in order, auto-expanding collapsed parents', () => {
    const { doc, ids } = baseDoc();
    const a = addMindmapChild(doc, doc.rootId, { label: 'Hàng đợi ưu tiên', now: 2, idFactory: ids })!;
    const b = addMindmapChild(a.doc, doc.rootId, { label: 'Trọng số không âm', now: 3, idFactory: ids })!;
    const sib = addMindmapSibling(b.doc, a.nodeId, { label: 'Độ phức tạp $O((V+E)\\log V)$', now: 4, idFactory: ids })!;
    const kids = Object.values(sib.doc.nodes)
      .filter((n) => n.parentId === doc.rootId)
      .sort((x, y) => x.order - y.order)
      .map((n) => n.label);
    expect(kids).toEqual(['Hàng đợi ưu tiên', 'Độ phức tạp $O((V+E)\\log V)$', 'Trọng số không âm']);
    expect(addMindmapSibling(sib.doc, doc.rootId, { label: 'x', now: 5, idFactory: ids })).toBeNull();

    const child = addMindmapChild(sib.doc, a.nodeId, { label: 'Heap nhị phân', now: 6, idFactory: ids })!;
    const collapsed = toggleMindmapCollapsed(child.doc, a.nodeId, 7)!;
    expect(countMindmapDescendants(collapsed, a.nodeId)).toBe(1);
    expect(getVisibleMindmapNodeIds(collapsed)).not.toContain(child.nodeId);
    const expanded = addMindmapChild(collapsed, a.nodeId, { label: 'Fibonacci heap', now: 8, idFactory: ids })!;
    expect(expanded.doc.nodes[a.nodeId]!.collapsed).toBeUndefined();
  });

  it('enforces node, label, and root guards', () => {
    const { doc, ids } = baseDoc();
    expect(clampMindmapLabel('a'.repeat(400))).toHaveLength(MINDMAP_MAX_LABEL_CHARS);
    expect(clampMindmapLabel('  Nhiều\n\n  khoảng   trắng\u0000 ')).toBe('Nhiều khoảng trắng');
    let current = doc;
    let added = 0;
    for (let i = 0; i < MINDMAP_MAX_NODES + 20; i += 1) {
      const res = addMindmapChild(current, current.rootId, { label: `Node ${i}`, now: i, idFactory: ids });
      if (!res) break;
      current = res.doc;
      added += 1;
    }
    expect(Object.keys(current.nodes)).toHaveLength(MINDMAP_MAX_NODES);
    expect(added).toBe(MINDMAP_MAX_NODES - 1);
    expect(deleteMindmapBranch(current, current.rootId, 1)).toBeNull();
    expect(updateMindmapNode(current, current.rootId, { label: '   ' }, 1)).toBeNull();
    const renamed = updateMindmapNode(current, current.rootId, { label: 'Đồ thị có trọng số' }, 2)!;
    expect(renamed.title).toBe('Đồ thị có trọng số');
  });

  it('rejects cyclic reparenting and keeps the tree valid', () => {
    const { doc, ids } = baseDoc();
    const a = addMindmapChild(doc, doc.rootId, { label: 'A', now: 2, idFactory: ids })!;
    const b = addMindmapChild(a.doc, a.nodeId, { label: 'B', now: 3, idFactory: ids })!;
    const c = addMindmapChild(b.doc, b.nodeId, { label: 'C', now: 4, idFactory: ids })!;
    expect(reparentMindmapNode(c.doc, a.nodeId, c.nodeId, 5)).toBeNull();
    expect(reparentMindmapNode(c.doc, a.nodeId, b.nodeId, 5)).toBeNull();
    expect(reparentMindmapNode(c.doc, a.nodeId, a.nodeId, 5)).toBeNull();
    expect(reparentMindmapNode(c.doc, c.doc.rootId, a.nodeId, 5)).toBeNull();
    const moved = reparentMindmapNode(c.doc, c.nodeId, c.doc.rootId, 5)!;
    expect(moved.nodes[c.nodeId]!.parentId).toBe(c.doc.rootId);
    const targets = listMindmapReparentTargets(c.doc, a.nodeId).map((n) => n.id);
    expect(targets).not.toContain(b.nodeId);
    expect(targets).not.toContain(c.nodeId);
    expect(targets).not.toContain(a.nodeId);
  });

  it('reorders siblings with Alt+Arrow semantics and deletes whole branches', () => {
    const { doc, ids } = baseDoc();
    const a = addMindmapChild(doc, doc.rootId, { label: 'A', now: 2, idFactory: ids })!;
    const b = addMindmapChild(a.doc, doc.rootId, { label: 'B', now: 3, idFactory: ids })!;
    const a1 = addMindmapChild(b.doc, a.nodeId, { label: 'A1', now: 4, idFactory: ids })!;
    const moved = moveMindmapSibling(a1.doc, b.nodeId, -1, 5)!;
    expect(moved.nodes[b.nodeId]!.order).toBe(0);
    expect(moveMindmapSibling(moved, b.nodeId, -1, 6)).toBeNull();
    const withLink: MindmapDocument = {
      ...moved,
      crossLinks: [{ id: 'l1', fromNodeId: a1.nodeId, toNodeId: b.nodeId, label: 'Requires' }],
    };
    const deleted = deleteMindmapBranch(withLink, a.nodeId, 7)!;
    expect(deleted.nodes[a.nodeId]).toBeUndefined();
    expect(deleted.nodes[a1.nodeId]).toBeUndefined();
    expect(deleted.crossLinks).toHaveLength(0);
  });

  it('inherits branch colors from Level 1 ancestors with explicit overrides', () => {
    const { doc, ids } = baseDoc();
    const a = addMindmapChild(doc, doc.rootId, { label: 'A', now: 2, idFactory: ids })!;
    const b = addMindmapChild(a.doc, doc.rootId, { label: 'B', now: 3, idFactory: ids })!;
    const b1 = addMindmapChild(b.doc, b.nodeId, { label: 'B1', now: 4, idFactory: ids })!;
    expect(resolveMindmapBranchColor(b1.doc, b1.doc.rootId)).toBe('neutral');
    expect(resolveMindmapBranchColor(b1.doc, a.nodeId)).toBe('blue');
    expect(resolveMindmapBranchColor(b1.doc, b1.nodeId)).toBe('teal');
    const recolored = updateMindmapNode(b1.doc, b.nodeId, { branchColor: 'rose' }, 5)!;
    expect(resolveMindmapBranchColor(recolored, b1.nodeId)).toBe('rose');
  });
});

describe('mindmapDocument 50-step undo/redo', () => {
  it('keeps at most 50 labeled steps and round-trips redo', () => {
    const { doc, ids } = baseDoc();
    let history = EMPTY_MINDMAP_HISTORY;
    let current = doc;
    for (let i = 0; i < 60; i += 1) {
      const res = addMindmapChild(current, current.rootId, { label: `Step ${i}`, now: i + 2, idFactory: ids })!;
      history = recordMindmapHistory(history, current, 'Add topic');
      current = res.doc;
    }
    expect(history.past).toHaveLength(MINDMAP_HISTORY_LIMIT);
    let undone = 0;
    for (;;) {
      const res = undoMindmapHistory(history, current);
      if (!res) break;
      history = res.history;
      current = res.doc;
      undone += 1;
    }
    expect(undone).toBe(50);
    expect(Object.keys(current.nodes)).toHaveLength(11);
    const redo = redoMindmapHistory(history, current)!;
    expect(redo.label).toBe('Add topic');
    expect(Object.keys(redo.doc.nodes)).toHaveLength(12);
    const branched = recordMindmapHistory(redo.history, redo.doc, 'Rename');
    expect(branched.future).toHaveLength(0);
  });
});

describe('parseMindmapJson', () => {
  const ctx = { scopeKind: 'lecture' as const, scopeId: 'lec_1', title: 'Fallback', now: 10 };

  it('parses nested fenced output with sources, colors, and cross-links', () => {
    const raw = [
      'Here is the map:',
      '```json',
      JSON.stringify({
        title: 'Dijkstra',
        layout: 'logic-tree',
        root: {
          label: 'Dijkstra',
          children: [
            { id: 'pq', label: 'Hàng đợi ưu tiên', branchColor: 'teal', lectureRef: 'L1', timestamp: '08:14', note: 'Min-heap theo khoảng cách.' },
            { id: 'neg', label: 'Trọng số âm?', nodeKind: 'decision', children: [{ label: 'Dùng Bellman-Ford', edgeLabel: 'Có' }] },
          ],
        },
        crossLinks: [{ from: 'neg', to: 'pq', label: 'Contrasts with' }, { from: 'pq', to: 'pq' }, { from: 'x', to: 'pq' }],
      }),
      '```',
    ].join('\n');
    const doc = parseMindmapJson(raw, {
      ...ctx,
      resolveSourceRef: (ref, ts) =>
        ref === 'L1' && ts === '08:14' ? { lectureId: 'lec_1', blockId: 'b1', audioStartMs: 494_000 } : undefined,
    })!;
    expect(doc.layout).toBe('logic-tree');
    const labels = Object.values(doc.nodes).map((n) => n.label);
    expect(labels).toContain('Hàng đợi ưu tiên');
    const pq = Object.values(doc.nodes).find((n) => n.label === 'Hàng đợi ưu tiên')!;
    expect(pq.sourceRef?.audioStartMs).toBe(494_000);
    expect(pq.branchColor).toBe('teal');
    expect(Object.values(doc.nodes).find((n) => n.label === 'Dùng Bellman-Ford')!.edgeLabel).toBe('Có');
    expect(doc.crossLinks).toHaveLength(1);
    expect(doc.crossLinks[0]!.label).toBe('Contrasts with');
  });

  it('rejects parent cycles and orphans in flat output', () => {
    const raw = JSON.stringify({
      nodes: [
        { id: 'r', parentId: null, label: 'Root' },
        { id: 'a', parentId: 'r', label: 'A' },
        { id: 'b', parentId: 'c', label: 'B (cycle)' },
        { id: 'c', parentId: 'b', label: 'C (cycle)' },
        { id: 'd', parentId: 'missing', label: 'Orphan' },
        { id: 'a', parentId: 'r', label: 'Duplicate id' },
      ],
      crossLinks: [{ from: 'a', to: 'b' }],
    });
    const doc = parseMindmapJson(raw, ctx)!;
    const labels = Object.values(doc.nodes).map((n) => n.label).sort();
    expect(labels).toEqual(['A', 'Root']);
    expect(doc.crossLinks).toHaveLength(0);
    expect(parseMindmapJson('{"nodes":[{"id":"a","parentId":"b","label":"A"},{"id":"b","parentId":"a","label":"B"}]}', ctx)).toBeNull();
    expect(parseMindmapJson('not json at all', ctx)).toBeNull();
    expect(parseMindmapJson('{"root":{"label":"   "}}', ctx)).toBeNull();
  });

  it('caps node count and label length on oversized output', () => {
    const children = Array.from({ length: 300 }, (_, i) => ({ label: `${'x'.repeat(300)}${i}` }));
    const doc = parseMindmapJson(JSON.stringify({ root: { label: 'Big', children } }), ctx)!;
    expect(Object.keys(doc.nodes).length).toBe(MINDMAP_MAX_NODES);
    for (const node of Object.values(doc.nodes)) {
      expect(node.label.length).toBeLessThanOrEqual(MINDMAP_MAX_LABEL_CHARS);
    }
  });

  it('normalizes persisted documents with injected cycles', () => {
    const { doc } = baseDoc();
    const corrupt: MindmapDocument = {
      ...doc,
      nodes: {
        ...doc.nodes,
        x: { id: 'x', parentId: 'y', order: 0, label: 'X' },
        y: { id: 'y', parentId: 'x', order: 0, label: 'Y' },
        z: { id: 'z', parentId: doc.rootId, order: 3, label: 'Z' },
      },
    };
    const fixed = normalizeMindmapDocument(corrupt);
    expect(Object.keys(fixed.nodes).sort()).toEqual([doc.rootId, 'z'].sort());
    expect(fixed.nodes.z!.order).toBe(0);
  });
});

describe('deterministic outline builder and offline branch actions', () => {
  const blocks: NoteBlock[] = [
    block({ id: 'h1', type: 'h1', contentMd: '# Thuật toán Dijkstra', audioStartMs: 60_000 }),
    block({ id: 'h2a', type: 'h2', contentMd: '## Ý tưởng chính', audioStartMs: 120_000 }),
    block({ id: 'b1', type: 'bullet', contentMd: '- Chọn đỉnh có **khoảng cách** nhỏ nhất', audioStartMs: 150_000 }),
    block({ id: 'b2', type: 'bullet', contentMd: '- [ ] Ôn lại chứng minh tham lam', audioStartMs: 160_000 }),
    block({ id: 'h2b', type: 'h2', contentMd: '## Độ phức tạp', audioStartMs: 300_000 }),
    block({ id: 'm1', type: 'callout', calloutKind: 'definition', contentMd: 'Độ phức tạp: $O((V+E)\\log V)$ khi dùng heap nhị phân và danh sách kề cho đồ thị thưa.' }),
    block({ id: 'r1', type: 'bullet', status: 'retracted', contentMd: '- retracted line' }),
  ];

  it('maps headings and bullets into a sourced tree with timestamps', () => {
    const doc = buildMindmapFromOutline({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      title: 'Buổi 3',
      lectures: [{ lectureId: 'lec_1', lectureTitle: 'Buổi 3', blocks }],
      now: 5,
    });
    const labels = Object.values(doc.nodes).map((n) => n.label);
    expect(labels).toContain('Thuật toán Dijkstra');
    expect(labels).toContain('Ý tưởng chính');
    expect(labels).toContain('Chọn đỉnh có khoảng cách nhỏ nhất');
    expect(labels).toContain('Ôn lại chứng minh tham lam');
    expect(labels.some((l) => l.includes('retracted'))).toBe(false);
    const idea = Object.values(doc.nodes).find((n) => n.label === 'Ý tưởng chính')!;
    expect(idea.sourceRef).toEqual({ lectureId: 'lec_1', lectureTitle: 'Buổi 3', blockId: 'h2a', audioStartMs: 120_000 });
    const concept = Object.values(doc.nodes).find((n) => n.nodeKind === 'concept')!;
    expect(concept.label).toBe('Độ phức tạp');
    expect(concept.note).toContain('$O((V+E)\\log V)$');
    // Deterministic: same input -> same ids
    const again = buildMindmapFromOutline({
      scopeKind: 'lecture',
      scopeId: 'lec_1',
      title: 'Buổi 3',
      lectures: [{ lectureId: 'lec_1', lectureTitle: 'Buổi 3', blocks }],
      now: 5,
    });
    expect(Object.keys(again.nodes).sort()).toEqual(Object.keys(doc.nodes).sort());
    // Single H1 is promoted onto Root so H2 sections become direct Level-1 branches (no 1-child neck)
    expect(doc.nodes[doc.rootId]!.label).toBe('Thuật toán Dijkstra');
    const directL1 = Object.values(doc.nodes).filter((n) => n.parentId === doc.rootId);
    expect(directL1.map((n) => n.label)).toEqual(['Ý tưởng chính', 'Độ phức tạp']);
    // Short bullets stay whole without redundant duplicate note
    const bulletNode = Object.values(doc.nodes).find((n) => n.label === 'Chọn đỉnh có khoảng cách nhỏ nhất')!;
    expect(bulletNode.note).toBeUndefined();
  });

  it('builds course-wide maps with one milestone per session', () => {
    const doc = buildMindmapFromOutline({
      scopeKind: 'course',
      scopeId: 'course_1',
      title: 'Cấu trúc dữ liệu',
      lectures: [
        { lectureId: 'lec_1', lectureTitle: 'Buổi 1', blocks },
        { lectureId: 'lec_2', lectureTitle: 'Buổi 2', blocks: blocks.map((b) => ({ ...b, id: `${b.id}_2`, lectureId: 'lec_2' })) },
      ],
      now: 5,
    });
    const l1 = Object.values(doc.nodes).filter((n) => n.parentId === doc.rootId);
    expect(l1.map((n) => n.label)).toEqual(['Buổi 1', 'Buổi 2']);
    expect(l1.every((n) => n.nodeKind === 'milestone')).toBe(true);
  });

  it('simplifies long labels into notes and converts branches to flow steps', () => {
    const { doc, ids } = baseDoc();
    const a = addMindmapChild(doc, doc.rootId, {
      label: 'Khi nào thì nên dùng thuật toán Bellman-Ford thay vì Dijkstra trong thực tế?',
      now: 2,
      idFactory: ids,
    })!;
    const b = addMindmapChild(a.doc, a.nodeId, { label: 'Chạy V-1 vòng nới lỏng', now: 3, idFactory: ids })!;
    const simple = simplifyMindmapBranchOffline(b.doc, a.nodeId, 4)!;
    expect(simple.nodes[a.nodeId]!.label.split(' ').length).toBeLessThanOrEqual(7);
    expect(simple.nodes[a.nodeId]!.note).toContain('Bellman-Ford');
    const flow = convertMindmapBranchToFlowOffline(b.doc, a.nodeId, 5)!;
    expect(flow.layout).toBe('flowchart');
    expect(flow.nodes[a.nodeId]!.nodeKind).toBe('decision');
    expect(flow.nodes[b.nodeId]!.nodeKind).toBe('step');
  });

  it('grafts AI branch output without touching unrelated nodes', () => {
    const { doc, ids } = baseDoc();
    const a = addMindmapChild(doc, doc.rootId, { label: 'A', now: 2, idFactory: ids })!;
    const b = addMindmapChild(a.doc, doc.rootId, { label: 'B (giữ nguyên)', now: 3, idFactory: ids })!;
    const old = addMindmapChild(b.doc, a.nodeId, { label: 'Old child', now: 4, idFactory: ids })!;
    const replacement = parseMindmapJson(
      JSON.stringify({ root: { label: 'A', children: [{ label: 'New 1' }, { label: 'New 2', children: [{ label: 'New 2.1' }] }] } }),
      { scopeKind: 'lecture', scopeId: 'lec_1', title: 'A', now: 5, idFactory: seqIds('r') },
    )!;
    const replaced = graftMindmapBranch(old.doc, a.nodeId, replacement, { now: 6, mode: 'replace', idFactory: seqIds('g') })!;
    const subtree = collectMindmapSubtreeIds(replaced, a.nodeId).map((id) => replaced.nodes[id]!.label);
    expect(subtree).toEqual(['A', 'New 1', 'New 2', 'New 2.1']);
    expect(replaced.nodes[b.nodeId]!.label).toBe('B (giữ nguyên)');
    const appended = graftMindmapBranch(old.doc, a.nodeId, replacement, { now: 6, mode: 'append', idFactory: seqIds('h') })!;
    expect(collectMindmapSubtreeIds(appended, a.nodeId)).toHaveLength(5);
  });
});
