import { Position, type Edge, type Node } from '@xyflow/react';
import {
  buildMindmapChildrenIndex,
  countMindmapDescendants,
  resolveMindmapBranchColor,
} from '../../../shared/mindmapDocument';
import type {
  MindmapLayoutEdge,
  MindmapLayoutResult,
  MindmapSide,
} from '../../../shared/mindmapLayout';
import type { MindmapTheme } from '../../../shared/mindmapTheme';
import type {
  ArtifactSourceRef,
  BranchColorKey,
  MindmapDocument,
  MindmapLayout,
  MindmapNode,
} from '../../../shared/studioArtifactTypes';

export interface MindmapNodeActions {
  onSelect: (nodeId: string) => void;
  onStartEdit: (nodeId: string) => void;
  onCommitEdit: (nodeId: string, nextLabel: string) => void;
  onCancelEdit: () => void;
  onToggleCollapse: (nodeId: string) => void;
  onSeekAudio?: (ref: ArtifactSourceRef) => void;
}

export interface MindmapNodeData extends Record<string, unknown> {
  node: MindmapNode;
  depth: number;
  layout: MindmapLayout;
  theme: MindmapTheme;
  colorKey: BranchColorKey;
  hasChildren: boolean;
  hiddenCount: number;
  collapseSide: 'left' | 'right' | 'bottom';
  isEditing: boolean;
  isDropTarget: boolean;
  isCompact: boolean;
  actions: MindmapNodeActions;
}

export interface MindmapEdgeData extends Record<string, unknown> {
  layoutEdge: MindmapLayoutEdge;
  theme: MindmapTheme;
}

export type MindmapRfNode = Node<MindmapNodeData, 'mindmapNode'>;
export type MindmapRfEdge = Edge<MindmapEdgeData, 'mindmapBranch'>;

export function sideToPosition(side: MindmapSide): Position {
  switch (side) {
    case 'top':
      return Position.Top;
    case 'bottom':
      return Position.Bottom;
    case 'left':
      return Position.Left;
    default:
      return Position.Right;
  }
}

export function sourceHandleId(side: MindmapSide): string {
  return `s-${side}`;
}

export function targetHandleId(side: MindmapSide): string {
  return `t-${side}`;
}

export interface ProjectMindmapFlowParams {
  doc: MindmapDocument;
  layoutResult: MindmapLayoutResult;
  theme: MindmapTheme;
  selectedId: string | null;
  editingId: string | null;
  dropTargetId: string | null;
  isCompact: boolean;
  actions: MindmapNodeActions;
}

export function projectMindmapToReactFlow(params: ProjectMindmapFlowParams): {
  nodes: MindmapRfNode[];
  edges: MindmapRfEdge[];
} {
  const { doc, layoutResult, theme, selectedId, editingId, dropTargetId, isCompact, actions } =
    params;
  const index = buildMindmapChildrenIndex(doc);
  const incomingByTarget = new Map<string, MindmapLayoutEdge>();
  const outgoingBySource = new Map<string, MindmapLayoutEdge>();
  for (const edge of layoutResult.edges) {
    if (edge.kind === 'cross') continue;
    incomingByTarget.set(edge.target, edge);
    if (!outgoingBySource.has(edge.source)) outgoingBySource.set(edge.source, edge);
  }

  const nodes: MindmapRfNode[] = [];
  for (const [id, box] of layoutResult.boxes) {
    const node = doc.nodes[id];
    if (!node) continue;
    const depth = layoutResult.depths.get(id) ?? 0;
    const kids = index.get(id) ?? [];
    const hasChildren = kids.length > 0;
    const hiddenCount = node.collapsed ? countMindmapDescendants(doc, id, index) : 0;
    const incoming = incomingByTarget.get(id);
    const outgoing = outgoingBySource.get(id);
    let collapseSide: 'left' | 'right' | 'bottom' = 'right';
    if (layoutResult.layout === 'org-chart' || layoutResult.layout === 'flowchart') {
      collapseSide = 'bottom';
    } else if (outgoing?.sourceSide === 'left' || incoming?.targetSide === 'right') {
      collapseSide = 'left';
    }

    nodes.push({
      id,
      type: 'mindmapNode',
      position: { x: box.x, y: box.y },
      selected: selectedId === id,
      draggable: id !== doc.rootId && editingId !== id,
      selectable: true,
      deletable: false,
      data: {
        node,
        depth,
        layout: layoutResult.layout,
        theme,
        colorKey: resolveMindmapBranchColor(doc, id, index),
        hasChildren,
        hiddenCount,
        collapseSide,
        isEditing: editingId === id,
        isDropTarget: dropTargetId === id,
        isCompact,
        actions,
      },
    });
  }

  const edges: MindmapRfEdge[] = layoutResult.edges.map((layoutEdge) => ({
    id: layoutEdge.id,
    source: layoutEdge.source,
    target: layoutEdge.target,
    sourceHandle: sourceHandleId(layoutEdge.sourceSide),
    targetHandle: targetHandleId(layoutEdge.targetSide),
    type: 'mindmapBranch',
    selectable: false,
    focusable: false,
    data: {
      layoutEdge,
      theme,
    },
  }));

  return { nodes, edges };
}
