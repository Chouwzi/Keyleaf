import { describe, expect, it } from 'vitest';
import { createBlankMindmap, MINDMAP_LAYOUTS, normalizeMindmapDocument } from './mindmapDocument';
import {
  buildMindmapEdgeDrawing,
  buildTaperedRibbonPath,
  computeMindmapLayout,
  estimateMindmapNodeSize,
  estimateMindmapTextWidth,
  findMindmapBoxOverlaps,
  getMindmapHandlePoint,
  wrapMindmapLabel,
  type MindmapSize,
} from './mindmapLayout';
import type { MindmapDocument, MindmapNode } from './studioArtifactTypes';

const VI_LABELS = [
  'Thuật toán Dijkstra trên đồ thị có trọng số không âm',
  'Hàng đợi ưu tiên (min-heap)',
  'Độ phức tạp $O((V+E)\\log V)$',
  'Nới lỏng cạnh: $d[v] = \\min(d[v], d[u] + w(u,v))$',
  'Chứng minh tính đúng đắn bằng quy nạp',
  'Bellman-Ford xử lý trọng số âm',
  'Phát hiện chu trình âm sau $V-1$ vòng',
  'Ứng dụng: định tuyến mạng, bản đồ, trò chơi',
  'Cấu trúc dữ liệu: danh sách kề so với ma trận kề',
  'Tối ưu với Fibonacci heap $O(E + V\\log V)$',
  'Ví dụ minh họa từng bước trên đồ thị 6 đỉnh',
  'Lỗi thường gặp khi cài đặt',
  'Điều kiện dừng sớm khi tìm đường đến một đích',
  'So sánh A* với heuristic chấp nhận được',
];

/** Dense Vietnamese + inline math tree: 6 L1 branches, mixed depth 2-4. */
function denseDoc(withCrossLinks = false): MindmapDocument {
  const doc = createBlankMindmap({
    scopeKind: 'lecture',
    scopeId: 'lec_dense',
    title: 'Đường đi ngắn nhất trên đồ thị',
    now: 1,
    idFactory: (() => {
      let i = 0;
      return () => `root${(i += 1)}`;
    })(),
  });
  const nodes: Record<string, MindmapNode> = { ...doc.nodes };
  let counter = 0;
  const add = (parentId: string, label: string, extra: Partial<MindmapNode> = {}): string => {
    counter += 1;
    const id = `n${counter}`;
    const order = Object.values(nodes).filter((n) => n.parentId === parentId).length;
    nodes[id] = { id, parentId, order, label, ...extra };
    return id;
  };
  for (let b = 0; b < 6; b += 1) {
    const l1 = add(doc.rootId, VI_LABELS[b]!, {
      sourceRef: { lectureId: 'lec_dense', blockId: `blk${b}`, audioStartMs: 60_000 * (b + 1) },
      timeLabel: `Phần ${b + 1}`,
      note: b % 2 === 0 ? 'Giải thích chi tiết hơn nằm trong ghi chú.' : undefined,
    });
    const kids = 2 + (b % 3);
    for (let k = 0; k < kids; k += 1) {
      const l2 = add(l1, VI_LABELS[(b + k + 3) % VI_LABELS.length]!, {
        nodeKind: k === 0 && b % 2 === 1 ? 'decision' : 'step',
        edgeLabel: k === 0 ? 'Có' : undefined,
      });
      if ((b + k) % 2 === 0) {
        const l3 = add(l2, VI_LABELS[(b * 3 + k) % VI_LABELS.length]!);
        if (b === 2) add(l3, 'Chi tiết sâu: $\\sum_{i=1}^{n} w_i$');
      }
    }
  }
  const ids = Object.keys(nodes);
  const crossLinks = withCrossLinks
    ? [
        { id: 'x1', fromNodeId: ids[3]!, toNodeId: ids[12]!, label: 'Requires' },
        { id: 'x2', fromNodeId: ids[20]!, toNodeId: ids[5]!, label: 'Không' },
        { id: 'x3', fromNodeId: ids[8]!, toNodeId: ids[15]! },
      ]
    : [];
  return normalizeMindmapDocument({ ...doc, nodes, crossLinks });
}

describe('mindmapLayout size estimation', () => {
  it('estimates wider boxes for longer Vietnamese labels and wraps within max width', () => {
    const short = estimateMindmapTextWidth('Heap', 14);
    const long = estimateMindmapTextWidth('Hàng đợi ưu tiên với cấu trúc heap nhị phân', 14);
    expect(long).toBeGreaterThan(short * 4);
    const lines = wrapMindmapLabel(VI_LABELS[0]!, 160, 13);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(estimateMindmapTextWidth(line, 13)).toBeLessThanOrEqual(160);
    const mathLines = wrapMindmapLabel('Nới lỏng $d[v] = \\min(d[v], d[u] + w)$ ngay', 120, 13);
    expect(mathLines.some((l) => l.includes('$d[v] = \\min(d[v], d[u] + w)$'))).toBe(true);
  });

  it('adds height for timestamp footers and multi-line labels', () => {
    const base: MindmapNode = { id: 'a', parentId: 'r', order: 0, label: 'Ngắn' };
    const plain = estimateMindmapNodeSize(base, 2, { layout: 'radial' });
    const sourced = estimateMindmapNodeSize({ ...base, sourceRef: { lectureId: 'l', audioStartMs: 5000 } }, 2, { layout: 'radial' });
    const longer = estimateMindmapNodeSize({ ...base, label: VI_LABELS[0]! }, 2, { layout: 'radial' });
    expect(sourced.height).toBeGreaterThan(plain.height);
    expect(longer.height).toBeGreaterThan(plain.height);
    expect(longer.width).toBeLessThanOrEqual(230);
  });
});

describe('mindmapLayout zero-overlap across all 5 layouts', () => {
  for (const layout of MINDMAP_LAYOUTS) {
    it(`places dense Vietnamese + math nodes with 0 bounding-box overlaps in ${layout}`, () => {
      const doc = denseDoc(layout === 'flowchart');
      const result = computeMindmapLayout(doc, layout);
      expect(result.boxes.size).toBe(Object.keys(doc.nodes).length);
      expect(findMindmapBoxOverlaps(result.boxes)).toEqual([]);
      // Every tree edge exists and references laid-out nodes
      const treeEdges = result.edges.filter((e) => e.kind !== 'cross');
      expect(treeEdges).toHaveLength(Object.keys(doc.nodes).length - 1);
      for (const e of result.edges) {
        expect(result.boxes.has(e.source)).toBe(true);
        expect(result.boxes.has(e.target)).toBe(true);
      }
      expect(result.bounds.width).toBeGreaterThan(0);
    });

    it(`stays overlap-free after pass-2 measured sizes in ${layout}`, () => {
      const doc = denseDoc(layout === 'flowchart');
      // Simulate real DOM measurements that are noticeably larger than estimates.
      const sizes = new Map<string, MindmapSize>();
      for (const [id, node] of Object.entries(doc.nodes)) {
        const est = estimateMindmapNodeSize(node, id === doc.rootId ? 0 : 2, { layout });
        sizes.set(id, { width: est.width * 1.18 + 7, height: est.height * 1.3 + 5 });
      }
      const result = computeMindmapLayout(doc, layout, { sizes, timelineOrientation: 'horizontal' });
      expect(findMindmapBoxOverlaps(result.boxes, 14)).toEqual([]);
      for (const [id, box] of result.boxes) {
        expect(box.width).toBeCloseTo(sizes.get(id)!.width, 5);
        expect(box.height).toBeCloseTo(sizes.get(id)!.height, 5);
      }
    });
  }

  it('keeps the vertical (compact) timeline overlap-free', () => {
    const result = computeMindmapLayout(denseDoc(), 'timeline', { timelineOrientation: 'vertical' });
    expect(findMindmapBoxOverlaps(result.boxes)).toEqual([]);
    const spines = result.edges.filter((e) => e.kind === 'spine');
    expect(spines).toHaveLength(6);
    expect(spines.every((e) => e.spine && e.spine.dot.x === 0)).toBe(true);
  });

  it('balances radial branches on both sides of the root and keeps logic tree one-sided', () => {
    const doc = denseDoc();
    const radial = computeMindmapLayout(doc, 'radial');
    const root = radial.boxes.get(doc.rootId)!;
    const rootCx = root.x + root.width / 2;
    const l1 = Object.values(doc.nodes).filter((n) => n.parentId === doc.rootId);
    const right = l1.filter((n) => radial.boxes.get(n.id)!.x > rootCx).length;
    expect(right).toBeGreaterThan(0);
    expect(l1.length - right).toBeGreaterThan(0);
    const logic = computeMindmapLayout(doc, 'logic-tree');
    const logicRoot = logic.boxes.get(doc.rootId)!;
    for (const n of l1) expect(logic.boxes.get(n.id)!.x).toBeGreaterThan(logicRoot.x + logicRoot.width);
  });

  it('routes flowchart cross-links with labels and arrowheads, and hides collapsed subtrees', () => {
    const doc = denseDoc(true);
    const result = computeMindmapLayout(doc, 'flowchart');
    const cross = result.edges.filter((e) => e.kind === 'cross');
    expect(cross).toHaveLength(3);
    expect(cross.every((e) => e.arrow)).toBe(true);
    expect(cross.find((e) => e.label === 'Requires')?.labelPos).toBeDefined();
    const firstL1 = Object.values(doc.nodes).find((n) => n.parentId === doc.rootId)!;
    const collapsed = { ...doc, nodes: { ...doc.nodes, [firstL1.id]: { ...firstL1, collapsed: true } } };
    const hidden = computeMindmapLayout(collapsed, 'radial');
    expect(hidden.boxes.size).toBeLessThan(result.boxes.size);
    expect(hidden.boxes.has(firstL1.id)).toBe(true);
  });

  it('lays out 120 nodes across all layouts quickly', () => {
    const doc = createBlankMindmap({ scopeKind: 'course', scopeId: 'c', title: 'Khóa học', now: 1 });
    const nodes = { ...doc.nodes };
    for (let i = 0; i < 119; i += 1) {
      const parentId = i < 8 ? doc.rootId : `n${i % 8}`;
      nodes[`n${i}`] = { id: `n${i}`, parentId, order: i, label: VI_LABELS[i % VI_LABELS.length]! };
    }
    const big = normalizeMindmapDocument({ ...doc, nodes });
    const t0 = performance.now();
    for (const layout of MINDMAP_LAYOUTS) {
      const result = computeMindmapLayout(big, layout);
      expect(findMindmapBoxOverlaps(result.boxes)).toEqual([]);
    }
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe('mindmapLayout connector geometry', () => {
  it('builds a closed tapered ribbon that narrows from 5.5px to 2.0px', () => {
    const path = buildTaperedRibbonPath({ x: 0, y: 0 }, { x: 200, y: 80 }, 'right', 'left', 5.5, 2.0);
    expect(path.startsWith('M ')).toBe(true);
    expect(path.trim().endsWith('Z')).toBe(true);
    expect((path.match(/C /g) ?? []).length).toBe(2);
    const nums = path.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
    // Start offsets are +/- 2.75 around y=0, end offsets +/- 1.0 around y=80.
    expect(Math.abs(nums[1]! - nums[nums.length - 1]!)).toBeCloseTo(5.5, 1);
    expect(path).toContain('200 81 L 200 79');
  });

  it('uses elbow arrows for flowchart edges and ribbons for radial branches', () => {
    const doc = denseDoc(true);
    const flow = computeMindmapLayout(doc, 'flowchart');
    const flowEdge = flow.edges.find((e) => e.kind === 'flow')!;
    const a = flow.boxes.get(flowEdge.source)!;
    const b = flow.boxes.get(flowEdge.target)!;
    const drawing = buildMindmapEdgeDrawing(flowEdge, getMindmapHandlePoint(a, 'bottom'), getMindmapHandlePoint(b, 'top'), 'organic');
    expect(drawing.fillPath).toBeNull();
    expect(drawing.strokePath).toMatch(/^M /);
    expect(drawing.arrowPath).toMatch(/Z$/);

    const radial = computeMindmapLayout(doc, 'radial');
    const primary = radial.edges.find((e) => e.primary)!;
    const ra = radial.boxes.get(primary.source)!;
    const rb = radial.boxes.get(primary.target)!;
    const ribbon = buildMindmapEdgeDrawing(primary, getMindmapHandlePoint(ra, primary.sourceSide), getMindmapHandlePoint(rb, primary.targetSide), 'organic');
    expect(ribbon.fillPath).toMatch(/Z$/);
    const structured = buildMindmapEdgeDrawing(primary, getMindmapHandlePoint(ra, primary.sourceSide), getMindmapHandlePoint(rb, primary.targetSide), 'structured');
    expect(structured.fillPath).toBeNull();
    expect(structured.strokePath).toContain('Q');
  });
});
