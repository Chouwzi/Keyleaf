import type { NoteBlock } from '../bridge-client/types';
import type {
  ArtifactSourceRef,
  BranchColorKey,
  MindmapCrossLink,
  MindmapDocument,
  MindmapLayout,
  MindmapNode,
  MindmapNodeKind,
  MindmapStylePreset,
  StudioScopeKind,
} from './studioArtifactTypes';

/**
 * Pure canonical Mindmap document model: bounded, cycle-safe tree operations,
 * resilient AI response normalization, deterministic outline-to-mindmap builder,
 * and a 50-step undo/redo history. Zero DOM, zero React, zero network.
 */

export const MINDMAP_MAX_NODES = 120;
export const MINDMAP_MAX_LABEL_CHARS = 160;
export const MINDMAP_MAX_NOTE_CHARS = 600;
export const MINDMAP_MAX_TIME_LABEL_CHARS = 32;
export const MINDMAP_MAX_EDGE_LABEL_CHARS = 32;
export const MINDMAP_MAX_CROSS_LINKS = 60;
export const MINDMAP_MAX_DEPTH = 8;
export const MINDMAP_HISTORY_LIMIT = 50;

export const MINDMAP_LAYOUTS: readonly MindmapLayout[] = [
  'radial',
  'logic-tree',
  'org-chart',
  'flowchart',
  'timeline',
];

export const MINDMAP_STYLE_PRESETS: readonly MindmapStylePreset[] = [
  'apple-minimal',
  'color-branches',
  'academic-structured',
  'monochrome-print',
];

export const BRANCH_COLOR_SEQUENCE: readonly BranchColorKey[] = [
  'blue',
  'teal',
  'amber',
  'purple',
  'rose',
  'sky',
];

const BRANCH_COLOR_SET: ReadonlySet<string> = new Set([...BRANCH_COLOR_SEQUENCE, 'neutral']);
const NODE_KIND_SET: ReadonlySet<string> = new Set([
  'topic',
  'step',
  'decision',
  'milestone',
  'concept',
]);

export type MindmapIdFactory = () => string;

let globalIdCounter = 0;
let factorySequence = 0;

function randomIdSalt(): string {
  factorySequence += 1;
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint32Array(1);
    globalThis.crypto.getRandomValues(bytes);
    return bytes[0]!.toString(36).slice(0, 5);
  }
  return factorySequence.toString(36);
}

export function createMindmapIdFactory(prefix = 'mmn'): MindmapIdFactory {
  const salt = randomIdSalt();
  return () => {
    globalIdCounter += 1;
    return `${prefix}_${Date.now().toString(36)}_${salt}${globalIdCounter.toString(36)}`;
  };
}

export function isMindmapLayout(value: unknown): value is MindmapLayout {
  return typeof value === 'string' && (MINDMAP_LAYOUTS as readonly string[]).includes(value);
}

export function isMindmapStylePreset(value: unknown): value is MindmapStylePreset {
  return typeof value === 'string' && (MINDMAP_STYLE_PRESETS as readonly string[]).includes(value);
}

export function isBranchColorKey(value: unknown): value is BranchColorKey {
  return typeof value === 'string' && BRANCH_COLOR_SET.has(value);
}

function isNodeKind(value: unknown): value is MindmapNodeKind {
  return typeof value === 'string' && NODE_KIND_SET.has(value);
}

function isWhitespaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\u00a0' || ch === '\u2028' || ch === '\u2029' || ch === '\u3000';
}

/**
 * Linear single-pass text normalizer: drops control characters, collapses
 * whitespace runs, and clamps to `max` UTF-16 units (never splitting a surrogate pair).
 */
export function sanitizeMindmapText(raw: unknown, max: number): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  let pendingSpace = false;
  for (const ch of raw.normalize('NFC')) {
    if (isWhitespaceChar(ch)) {
      pendingSpace = out.length > 0;
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127 || (code >= 0x80 && code < 0xa0) || code === 0xfeff) continue;
    const addition = pendingSpace ? ` ${ch}` : ch;
    if (out.length + addition.length > max) break;
    out += addition;
    pendingSpace = false;
  }
  return out;
}

export function clampMindmapLabel(raw: unknown): string {
  return sanitizeMindmapText(raw, MINDMAP_MAX_LABEL_CHARS);
}

export function clampMindmapNote(raw: unknown): string {
  return sanitizeMindmapText(raw, MINDMAP_MAX_NOTE_CHARS);
}

// ---------------------------------------------------------------------------
// Tree queries
// ---------------------------------------------------------------------------

export type MindmapChildrenIndex = ReadonlyMap<string, readonly MindmapNode[]>;

export function buildMindmapChildrenIndex(doc: MindmapDocument): MindmapChildrenIndex {
  const index = new Map<string, MindmapNode[]>();
  for (const node of Object.values(doc.nodes)) {
    if (node.parentId === null) continue;
    const bucket = index.get(node.parentId);
    if (bucket) bucket.push(node);
    else index.set(node.parentId, [node]);
  }
  for (const bucket of index.values()) {
    bucket.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }
  return index;
}

export function getMindmapChildren(
  doc: MindmapDocument,
  nodeId: string,
  index: MindmapChildrenIndex = buildMindmapChildrenIndex(doc),
): readonly MindmapNode[] {
  return index.get(nodeId) ?? [];
}

/** Returns true when `ancestorId` lies on the parent chain of `nodeId` (or equals it). */
export function isMindmapAncestor(
  doc: MindmapDocument,
  ancestorId: string,
  nodeId: string,
): boolean {
  const visited = new Set<string>();
  let cursor: string | null = nodeId;
  while (cursor !== null) {
    if (cursor === ancestorId) return true;
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    cursor = doc.nodes[cursor]?.parentId ?? null;
  }
  return false;
}

export function getMindmapDepth(doc: MindmapDocument, nodeId: string): number {
  const visited = new Set<string>();
  let depth = 0;
  let cursor: string | null = doc.nodes[nodeId]?.parentId ?? null;
  while (cursor !== null && !visited.has(cursor)) {
    visited.add(cursor);
    depth += 1;
    cursor = doc.nodes[cursor]?.parentId ?? null;
  }
  return depth;
}

export function collectMindmapSubtreeIds(
  doc: MindmapDocument,
  nodeId: string,
  index: MindmapChildrenIndex = buildMindmapChildrenIndex(doc),
): string[] {
  const out: string[] = [];
  const stack = [nodeId];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id) || !doc.nodes[id]) continue;
    seen.add(id);
    out.push(id);
    const kids = index.get(id) ?? [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]!.id);
  }
  return out;
}

/** Number of descendants hidden behind a collapsed node's `+N` badge. */
export function countMindmapDescendants(
  doc: MindmapDocument,
  nodeId: string,
  index: MindmapChildrenIndex = buildMindmapChildrenIndex(doc),
): number {
  return Math.max(0, collectMindmapSubtreeIds(doc, nodeId, index).length - 1);
}

/** Depth-first visible node ids (collapsed subtrees hidden, root first). */
export function getVisibleMindmapNodeIds(
  doc: MindmapDocument,
  index: MindmapChildrenIndex = buildMindmapChildrenIndex(doc),
): string[] {
  const out: string[] = [];
  if (!doc.nodes[doc.rootId]) return out;
  const stack = [doc.rootId];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    const node = doc.nodes[id];
    if (!node || (node.collapsed && id !== doc.rootId)) continue;
    const kids = index.get(id) ?? [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]!.id);
  }
  return out;
}

/** Resolves the inherited branch color for a node (explicit override wins, then L1 palette order). */
export function resolveMindmapBranchColor(
  doc: MindmapDocument,
  nodeId: string,
  index: MindmapChildrenIndex = buildMindmapChildrenIndex(doc),
): BranchColorKey {
  const visited = new Set<string>();
  let cursor: MindmapNode | undefined = doc.nodes[nodeId];
  let lastBeforeRoot: MindmapNode | undefined;
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    if (cursor.id === doc.rootId) break;
    if (cursor.branchColor) return cursor.branchColor;
    lastBeforeRoot = cursor;
    cursor = cursor.parentId ? doc.nodes[cursor.parentId] : undefined;
  }
  if (!lastBeforeRoot) return 'neutral';
  const siblings = index.get(doc.rootId) ?? [];
  const idx = siblings.findIndex((n) => n.id === lastBeforeRoot!.id);
  return BRANCH_COLOR_SEQUENCE[(idx < 0 ? 0 : idx) % BRANCH_COLOR_SEQUENCE.length]!;
}

// ---------------------------------------------------------------------------
// Construction & normalization
// ---------------------------------------------------------------------------

export function createBlankMindmap(params: Readonly<{
  scopeKind: StudioScopeKind;
  scopeId: string;
  title: string;
  now: number;
  layout?: MindmapLayout;
  stylePreset?: MindmapStylePreset;
  sourceSignature?: string;
  idFactory?: MindmapIdFactory;
}>): MindmapDocument {
  const idFactory = params.idFactory ?? createMindmapIdFactory();
  const rootId = idFactory();
  const title = clampMindmapLabel(params.title) || 'Mindmap';
  return {
    id: `mm_${params.scopeKind}_${hashString(`${params.scopeId}|${params.now}|${rootId}`)}`,
    schemaVersion: 1,
    scopeKind: params.scopeKind,
    scopeId: params.scopeId,
    title,
    layout: params.layout ?? 'radial',
    stylePreset: params.stylePreset ?? 'color-branches',
    rootId,
    nodes: { [rootId]: { id: rootId, parentId: null, order: 0, label: title } },
    crossLinks: [],
    createdAt: params.now,
    updatedAt: params.now,
    sourceSignature: params.sourceSignature ?? 'sig_empty',
  };
}

function sanitizeNodeFields(node: MindmapNode): MindmapNode {
  const next: MindmapNode = {
    id: node.id,
    parentId: node.parentId,
    order: Number.isFinite(node.order) ? node.order : 0,
    label: clampMindmapLabel(node.label) || 'Untitled',
  };
  const note = clampMindmapNote(node.note);
  if (note) next.note = note;
  if (isBranchColorKey(node.branchColor)) next.branchColor = node.branchColor;
  if (isNodeKind(node.nodeKind)) next.nodeKind = node.nodeKind;
  const timeLabel = sanitizeMindmapText(node.timeLabel, MINDMAP_MAX_TIME_LABEL_CHARS);
  if (timeLabel) next.timeLabel = timeLabel;
  const edgeLabel = sanitizeMindmapText(node.edgeLabel, MINDMAP_MAX_EDGE_LABEL_CHARS);
  if (edgeLabel) next.edgeLabel = edgeLabel;
  if (node.collapsed === true) next.collapsed = true;
  if (node.sourceRef && typeof node.sourceRef.lectureId === 'string' && node.sourceRef.lectureId) {
    next.sourceRef = {
      lectureId: node.sourceRef.lectureId,
      ...(node.sourceRef.lectureTitle ? { lectureTitle: String(node.sourceRef.lectureTitle).slice(0, 200) } : {}),
      blockId: typeof node.sourceRef.blockId === 'string' ? node.sourceRef.blockId : null,
      audioStartMs:
        typeof node.sourceRef.audioStartMs === 'number' &&
        Number.isFinite(node.sourceRef.audioStartMs) &&
        node.sourceRef.audioStartMs >= 0
          ? Math.round(node.sourceRef.audioStartMs)
          : null,
    };
  }
  return next;
}

/**
 * Repairs any persisted or AI-produced document into a valid bounded tree:
 * nodes unreachable from the root (orphans or parent cycles) are dropped,
 * labels are clamped, node count is capped (BFS order), sibling orders are
 * renumbered, and cross-links are de-duplicated and validated.
 */
export function normalizeMindmapDocument(doc: MindmapDocument): MindmapDocument {
  const root = doc.nodes[doc.rootId];
  if (!root) return doc;
  const byParent = new Map<string, MindmapNode[]>();
  for (const node of Object.values(doc.nodes)) {
    if (!node || typeof node.id !== 'string' || node.id === doc.rootId) continue;
    if (typeof node.parentId !== 'string') continue;
    const bucket = byParent.get(node.parentId);
    if (bucket) bucket.push(node);
    else byParent.set(node.parentId, [node]);
  }
  for (const bucket of byParent.values()) {
    bucket.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
  }

  const nodes: Record<string, MindmapNode> = {};
  const queue: Array<{ node: MindmapNode; depth: number }> = [
    { node: { ...root, parentId: null, order: 0 }, depth: 0 },
  ];
  let head = 0;
  let count = 0;
  while (head < queue.length && count < MINDMAP_MAX_NODES) {
    const { node, depth } = queue[head]!;
    head += 1;
    if (nodes[node.id]) continue;
    nodes[node.id] = sanitizeNodeFields(node);
    count += 1;
    if (depth >= MINDMAP_MAX_DEPTH) continue;
    const kids = byParent.get(node.id) ?? [];
    kids.forEach((kid, i) => {
      if (!nodes[kid.id]) queue.push({ node: { ...kid, order: i }, depth: depth + 1 });
    });
  }
  nodes[doc.rootId] = { ...nodes[doc.rootId]!, parentId: null };

  // Renumber orders densely per parent after capping.
  const orderBuckets = new Map<string, MindmapNode[]>();
  for (const node of Object.values(nodes)) {
    if (node.parentId === null) continue;
    const bucket = orderBuckets.get(node.parentId);
    if (bucket) bucket.push(node);
    else orderBuckets.set(node.parentId, [node]);
  }
  for (const bucket of orderBuckets.values()) {
    bucket.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    bucket.forEach((node, i) => {
      nodes[node.id] = { ...node, order: i };
    });
  }

  return {
    ...doc,
    schemaVersion: 1,
    title: clampMindmapLabel(doc.title) || nodes[doc.rootId]!.label,
    layout: isMindmapLayout(doc.layout) ? doc.layout : 'radial',
    stylePreset: isMindmapStylePreset(doc.stylePreset) ? doc.stylePreset : 'color-branches',
    nodes,
    crossLinks: sanitizeCrossLinks(doc.crossLinks, nodes),
  };
}

function sanitizeCrossLinks(
  links: readonly MindmapCrossLink[] | undefined,
  nodes: Readonly<Record<string, MindmapNode>>,
): MindmapCrossLink[] {
  if (!Array.isArray(links)) return [];
  const out: MindmapCrossLink[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (out.length >= MINDMAP_MAX_CROSS_LINKS) break;
    if (!link || typeof link.fromNodeId !== 'string' || typeof link.toNodeId !== 'string') continue;
    if (link.fromNodeId === link.toNodeId) continue;
    const from = nodes[link.fromNodeId];
    const to = nodes[link.toNodeId];
    if (!from || !to) continue;
    // Redundant with the tree edge: skip direct parent/child duplicates.
    if (to.parentId === from.id || from.parentId === to.id) continue;
    const key = `${link.fromNodeId}->${link.toNodeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = sanitizeMindmapText(link.label, MINDMAP_MAX_EDGE_LABEL_CHARS);
    out.push({
      id: typeof link.id === 'string' && link.id ? link.id.slice(0, 64) : `mml_${hashString(key)}`,
      fromNodeId: link.fromNodeId,
      toNodeId: link.toNodeId,
      ...(label ? { label } : {}),
      style: link.style === 'solid' ? 'solid' : 'dashed',
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Editing operations (all pure; return null when the edit is rejected)
// ---------------------------------------------------------------------------

function expandedCopy(node: MindmapNode): MindmapNode {
  const { collapsed: _collapsed, ...rest } = node;
  void _collapsed;
  return rest;
}

function withNodes(
  doc: MindmapDocument,
  nodes: Record<string, MindmapNode>,
  now: number,
  crossLinks: MindmapCrossLink[] = doc.crossLinks,
): MindmapDocument {
  return { ...doc, nodes, crossLinks, updatedAt: now };
}

function insertChildAt(
  doc: MindmapDocument,
  parentId: string,
  index: number,
  node: MindmapNode,
): Record<string, MindmapNode> {
  const nodes = { ...doc.nodes };
  const siblings = Object.values(nodes)
    .filter((n) => n.parentId === parentId && n.id !== node.id)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const clamped = Math.max(0, Math.min(index, siblings.length));
  siblings.splice(clamped, 0, node);
  siblings.forEach((sib, i) => {
    nodes[sib.id] = { ...sib, parentId, order: i };
  });
  return nodes;
}

export interface MindmapInsertResult {
  doc: MindmapDocument;
  nodeId: string;
}

export function addMindmapChild(
  doc: MindmapDocument,
  parentId: string,
  options: Readonly<{ label: string; now: number; idFactory: MindmapIdFactory; nodeKind?: MindmapNodeKind }>,
): MindmapInsertResult | null {
  if (!doc.nodes[parentId]) return null;
  if (Object.keys(doc.nodes).length >= MINDMAP_MAX_NODES) return null;
  if (getMindmapDepth(doc, parentId) + 1 > MINDMAP_MAX_DEPTH) return null;
  const id = options.idFactory();
  const node: MindmapNode = {
    id,
    parentId,
    order: Number.MAX_SAFE_INTEGER,
    label: clampMindmapLabel(options.label) || 'New topic',
    ...(options.nodeKind ? { nodeKind: options.nodeKind } : {}),
  };
  const nodes = insertChildAt(doc, parentId, Number.MAX_SAFE_INTEGER, node);
  const parent = nodes[parentId]!;
  if (parent.collapsed) nodes[parentId] = expandedCopy(parent);
  return { doc: withNodes(doc, nodes, options.now), nodeId: id };
}

export function addMindmapSibling(
  doc: MindmapDocument,
  siblingId: string,
  options: Readonly<{ label: string; now: number; idFactory: MindmapIdFactory }>,
): MindmapInsertResult | null {
  const sibling = doc.nodes[siblingId];
  if (!sibling || sibling.parentId === null) return null;
  if (Object.keys(doc.nodes).length >= MINDMAP_MAX_NODES) return null;
  const id = options.idFactory();
  const node: MindmapNode = {
    id,
    parentId: sibling.parentId,
    order: 0,
    label: clampMindmapLabel(options.label) || 'New topic',
    ...(sibling.nodeKind && sibling.nodeKind !== 'decision' ? { nodeKind: sibling.nodeKind } : {}),
  };
  const ordered = Object.values(doc.nodes)
    .filter((n) => n.parentId === sibling.parentId)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const at = ordered.findIndex((n) => n.id === siblingId) + 1;
  const nodes = insertChildAt(doc, sibling.parentId, at, node);
  return { doc: withNodes(doc, nodes, options.now), nodeId: id };
}

export type MindmapNodePatch = Partial<
  Pick<MindmapNode, 'label' | 'note' | 'branchColor' | 'nodeKind' | 'timeLabel' | 'edgeLabel' | 'collapsed'>
>;

export function updateMindmapNode(
  doc: MindmapDocument,
  nodeId: string,
  patch: MindmapNodePatch,
  now: number,
): MindmapDocument | null {
  const node = doc.nodes[nodeId];
  if (!node) return null;
  const next: MindmapNode = { ...node };
  if (patch.label !== undefined) {
    const label = clampMindmapLabel(patch.label);
    if (!label) return null;
    next.label = label;
  }
  if (patch.note !== undefined) {
    const note = clampMindmapNote(patch.note);
    if (note) next.note = note;
    else delete next.note;
  }
  if (patch.branchColor !== undefined) {
    if (isBranchColorKey(patch.branchColor)) next.branchColor = patch.branchColor;
    else delete next.branchColor;
  }
  if (patch.nodeKind !== undefined) {
    if (isNodeKind(patch.nodeKind)) next.nodeKind = patch.nodeKind;
    else delete next.nodeKind;
  }
  if (patch.timeLabel !== undefined) {
    const timeLabel = sanitizeMindmapText(patch.timeLabel, MINDMAP_MAX_TIME_LABEL_CHARS);
    if (timeLabel) next.timeLabel = timeLabel;
    else delete next.timeLabel;
  }
  if (patch.edgeLabel !== undefined) {
    const edgeLabel = sanitizeMindmapText(patch.edgeLabel, MINDMAP_MAX_EDGE_LABEL_CHARS);
    if (edgeLabel) next.edgeLabel = edgeLabel;
    else delete next.edgeLabel;
  }
  if (patch.collapsed !== undefined) {
    if (patch.collapsed && nodeId !== doc.rootId) next.collapsed = true;
    else delete next.collapsed;
  }
  const isRootLabel = nodeId === doc.rootId && patch.label !== undefined;
  return {
    ...withNodes(doc, { ...doc.nodes, [nodeId]: next }, now),
    ...(isRootLabel ? { title: next.label } : {}),
  };
}

export function toggleMindmapCollapsed(
  doc: MindmapDocument,
  nodeId: string,
  now: number,
): MindmapDocument | null {
  const node = doc.nodes[nodeId];
  if (!node || nodeId === doc.rootId) return null;
  return updateMindmapNode(doc, nodeId, { collapsed: !node.collapsed }, now);
}

export function deleteMindmapBranch(
  doc: MindmapDocument,
  nodeId: string,
  now: number,
): MindmapDocument | null {
  const node = doc.nodes[nodeId];
  if (!node || nodeId === doc.rootId || node.parentId === null) return null;
  const removed = new Set(collectMindmapSubtreeIds(doc, nodeId));
  const nodes: Record<string, MindmapNode> = {};
  for (const [id, n] of Object.entries(doc.nodes)) {
    if (!removed.has(id)) nodes[id] = n;
  }
  const siblings = Object.values(nodes)
    .filter((n) => n.parentId === node.parentId)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  siblings.forEach((sib, i) => {
    nodes[sib.id] = { ...sib, order: i };
  });
  const crossLinks = doc.crossLinks.filter(
    (l) => !removed.has(l.fromNodeId) && !removed.has(l.toNodeId),
  );
  return withNodes(doc, nodes, now, crossLinks);
}

/**
 * Cycle-safe reparent: rejects moving the root, moving onto itself, or moving a
 * node under any of its own descendants (which would create a parent cycle).
 */
export function reparentMindmapNode(
  doc: MindmapDocument,
  nodeId: string,
  newParentId: string,
  now: number,
  index: number = Number.MAX_SAFE_INTEGER,
): MindmapDocument | null {
  const node = doc.nodes[nodeId];
  const target = doc.nodes[newParentId];
  if (!node || !target) return null;
  if (nodeId === doc.rootId || nodeId === newParentId) return null;
  if (isMindmapAncestor(doc, nodeId, newParentId)) return null;
  const subtreeHeight = maxRelativeDepth(doc, nodeId);
  if (getMindmapDepth(doc, newParentId) + 1 + subtreeHeight > MINDMAP_MAX_DEPTH) return null;

  const oldParentId = node.parentId;
  let nodes = { ...doc.nodes };
  if (oldParentId !== null && oldParentId !== newParentId) {
    const oldSiblings = Object.values(nodes)
      .filter((n) => n.parentId === oldParentId && n.id !== nodeId)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    oldSiblings.forEach((sib, i) => {
      nodes[sib.id] = { ...sib, order: i };
    });
  }
  nodes = insertChildAt({ ...doc, nodes }, newParentId, index, { ...node, parentId: newParentId });
  const parent = nodes[newParentId]!;
  if (parent.collapsed) nodes[newParentId] = expandedCopy(parent);
  const crossLinks = doc.crossLinks.filter(
    (l) => !(l.fromNodeId === newParentId && l.toNodeId === nodeId) && !(l.fromNodeId === nodeId && l.toNodeId === newParentId),
  );
  return withNodes(doc, nodes, now, crossLinks);
}

function maxRelativeDepth(doc: MindmapDocument, nodeId: string): number {
  const index = buildMindmapChildrenIndex(doc);
  let max = 0;
  const stack: Array<[string, number]> = [[nodeId, 0]];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const [id, d] = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (d > max) max = d;
    for (const kid of index.get(id) ?? []) stack.push([kid.id, d + 1]);
  }
  return max;
}

/** Keyboard reorder (`Alt+ArrowUp/Down`) among siblings. */
export function moveMindmapSibling(
  doc: MindmapDocument,
  nodeId: string,
  delta: number,
  now: number,
): MindmapDocument | null {
  const node = doc.nodes[nodeId];
  if (!node || node.parentId === null || delta === 0) return null;
  const siblings = Object.values(doc.nodes)
    .filter((n) => n.parentId === node.parentId)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const from = siblings.findIndex((n) => n.id === nodeId);
  const to = Math.max(0, Math.min(siblings.length - 1, from + delta));
  if (from < 0 || to === from) return null;
  siblings.splice(from, 1);
  siblings.splice(to, 0, node);
  const nodes = { ...doc.nodes };
  siblings.forEach((sib, i) => {
    nodes[sib.id] = { ...sib, order: i };
  });
  return withNodes(doc, nodes, now);
}

/** Valid "Move under..." targets: every node except the node itself and its descendants. */
export function listMindmapReparentTargets(doc: MindmapDocument, nodeId: string): MindmapNode[] {
  if (!doc.nodes[nodeId] || nodeId === doc.rootId) return [];
  const blocked = new Set(collectMindmapSubtreeIds(doc, nodeId));
  const currentParent = doc.nodes[nodeId]!.parentId;
  const index = buildMindmapChildrenIndex(doc);
  const ordered = collectMindmapSubtreeIds(doc, doc.rootId, index);
  return ordered
    .filter((id) => !blocked.has(id) && id !== currentParent)
    .map((id) => doc.nodes[id]!)
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// 50-step Undo / Redo history
// ---------------------------------------------------------------------------

export interface MindmapHistoryEntry {
  doc: MindmapDocument;
  label: string;
}

export interface MindmapHistoryState {
  past: readonly MindmapHistoryEntry[];
  future: readonly MindmapHistoryEntry[];
}

export const EMPTY_MINDMAP_HISTORY: MindmapHistoryState = { past: [], future: [] };

export function recordMindmapHistory(
  history: MindmapHistoryState,
  previous: MindmapDocument,
  label: string,
  limit: number = MINDMAP_HISTORY_LIMIT,
): MindmapHistoryState {
  const past = [...history.past, { doc: previous, label }];
  while (past.length > limit) past.shift();
  return { past, future: [] };
}

export function undoMindmapHistory(
  history: MindmapHistoryState,
  current: MindmapDocument,
): { history: MindmapHistoryState; doc: MindmapDocument; label: string } | null {
  const last = history.past[history.past.length - 1];
  if (!last) return null;
  return {
    history: {
      past: history.past.slice(0, -1),
      future: [{ doc: current, label: last.label }, ...history.future],
    },
    doc: last.doc,
    label: last.label,
  };
}

export function redoMindmapHistory(
  history: MindmapHistoryState,
  current: MindmapDocument,
): { history: MindmapHistoryState; doc: MindmapDocument; label: string } | null {
  const next = history.future[0];
  if (!next) return null;
  return {
    history: {
      past: [...history.past, { doc: current, label: next.label }],
      future: history.future.slice(1),
    },
    doc: next.doc,
    label: next.label,
  };
}

// ---------------------------------------------------------------------------
// Resilient AI response normalization (`parseMindmapJson`)
// ---------------------------------------------------------------------------

export interface MindmapParseContext {
  scopeKind: StudioScopeKind;
  scopeId: string;
  title: string;
  now: number;
  sourceSignature?: string;
  layout?: MindmapLayout;
  stylePreset?: MindmapStylePreset;
  idFactory?: MindmapIdFactory;
  resolveSourceRef?: (lectureRef: string | null, timestamp: string | null) => ArtifactSourceRef | undefined;
}

interface RawNodeShape {
  id?: unknown;
  key?: unknown;
  parentId?: unknown;
  label?: unknown;
  title?: unknown;
  text?: unknown;
  note?: unknown;
  branchColor?: unknown;
  color?: unknown;
  nodeKind?: unknown;
  kind?: unknown;
  timeLabel?: unknown;
  edgeLabel?: unknown;
  lectureRef?: unknown;
  timestamp?: unknown;
  children?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractJsonObjectText(raw: string): string | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  return raw.slice(start, end + 1);
}

function readTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 12) return null;
  const parts = trimmed.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  return parts.every((p) => p.length > 0 && p.length <= 2 && [...p].every((c) => c >= '0' && c <= '9'))
    ? trimmed
    : null;
}

function rawToNodeFields(raw: RawNodeShape, ctx: MindmapParseContext): Omit<MindmapNode, 'id' | 'parentId' | 'order'> | null {
  const label = clampMindmapLabel(raw.label ?? raw.title ?? raw.text);
  if (!label) return null;
  const out: Omit<MindmapNode, 'id' | 'parentId' | 'order'> = { label };
  const note = clampMindmapNote(raw.note);
  if (note) out.note = note;
  const color = raw.branchColor ?? raw.color;
  if (isBranchColorKey(color)) out.branchColor = color;
  const kind = raw.nodeKind ?? raw.kind;
  if (isNodeKind(kind)) out.nodeKind = kind;
  const timeLabel = sanitizeMindmapText(raw.timeLabel, MINDMAP_MAX_TIME_LABEL_CHARS);
  if (timeLabel) out.timeLabel = timeLabel;
  const edgeLabel = sanitizeMindmapText(raw.edgeLabel, MINDMAP_MAX_EDGE_LABEL_CHARS);
  if (edgeLabel) out.edgeLabel = edgeLabel;
  if (ctx.resolveSourceRef) {
    const lectureRef = typeof raw.lectureRef === 'string' ? raw.lectureRef.trim().slice(0, 16) : null;
    const ref = ctx.resolveSourceRef(lectureRef, readTimestamp(raw.timestamp));
    if (ref) out.sourceRef = ref;
  }
  return out;
}

/**
 * Accepts either a nested `{ title, root: { label, children: [...] } }` tree or a
 * flat `{ nodes: [{ id, parentId, label }], crossLinks }` list. Flat input is
 * strictly cycle-checked: any node whose parent chain does not terminate at the
 * root (orphans or parent cycles) is rejected. Returns null when no usable root exists.
 */
export function parseMindmapJson(raw: string, ctx: MindmapParseContext): MindmapDocument | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const jsonText = extractJsonObjectText(raw);
  if (!jsonText) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const top = asRecord(parsed);
  if (!top) return null;

  const idFactory = ctx.idFactory ?? createMindmapIdFactory();
  const nodes: Record<string, MindmapNode> = {};
  const aliasToId = new Map<string, string>();
  let rootId: string | null = null;
  let count = 0;

  const rootRaw = asRecord(top.root);
  const flatRaw = Array.isArray(top.nodes) ? (top.nodes as unknown[]) : null;

  if (rootRaw) {
    const queue: Array<{ raw: RawNodeShape; parentId: string | null; order: number; depth: number }> = [
      { raw: rootRaw as RawNodeShape, parentId: null, order: 0, depth: 0 },
    ];
    let head = 0;
    while (head < queue.length && count < MINDMAP_MAX_NODES) {
      const item = queue[head]!;
      head += 1;
      const fields = rawToNodeFields(item.raw, ctx);
      if (!fields) {
        if (item.parentId === null) return null;
        continue;
      }
      const id = idFactory();
      nodes[id] = { id, parentId: item.parentId, order: item.order, ...fields };
      count += 1;
      if (item.parentId === null) rootId = id;
      const alias = item.raw.id ?? item.raw.key;
      if (typeof alias === 'string' && alias) aliasToId.set(alias.slice(0, 64), id);
      if (item.depth >= MINDMAP_MAX_DEPTH || !Array.isArray(item.raw.children)) continue;
      let order = 0;
      for (const child of item.raw.children as unknown[]) {
        const childRec = asRecord(child);
        if (!childRec) continue;
        queue.push({ raw: childRec as RawNodeShape, parentId: id, order, depth: item.depth + 1 });
        order += 1;
      }
    }
  } else if (flatRaw) {
    const entries: Array<{ alias: string; parentAlias: string | null; raw: RawNodeShape }> = [];
    const seenAlias = new Set<string>();
    for (const item of flatRaw) {
      const rec = asRecord(item) as RawNodeShape | null;
      if (!rec) continue;
      let alias: string | null = null;
      if (typeof rec.id === 'string') alias = rec.id.slice(0, 64);
      else if (typeof rec.id === 'number') alias = String(rec.id);
      if (!alias || seenAlias.has(alias)) continue;
      seenAlias.add(alias);
      let parentAlias: string | null = null;
      if (typeof rec.parentId === 'string' && rec.parentId) parentAlias = rec.parentId.slice(0, 64);
      else if (typeof rec.parentId === 'number') parentAlias = String(rec.parentId);
      entries.push({ alias, parentAlias, raw: rec });
    }
    const rootEntry = entries.find((e) => e.parentAlias === null);
    if (!rootEntry) return null;
    const childrenByParent = new Map<string, typeof entries>();
    for (const entry of entries) {
      if (entry.parentAlias === null || entry === rootEntry) continue;
      const bucket = childrenByParent.get(entry.parentAlias);
      if (bucket) bucket.push(entry);
      else childrenByParent.set(entry.parentAlias, [entry]);
    }
    // BFS from the root only: nodes trapped in parent cycles are never reached and are rejected.
    const queue: Array<{ entry: (typeof entries)[number]; parentId: string | null; order: number; depth: number }> = [
      { entry: rootEntry, parentId: null, order: 0, depth: 0 },
    ];
    const visited = new Set<string>();
    let head = 0;
    while (head < queue.length && count < MINDMAP_MAX_NODES) {
      const item = queue[head]!;
      head += 1;
      if (visited.has(item.entry.alias)) continue;
      visited.add(item.entry.alias);
      const fields = rawToNodeFields(item.entry.raw, ctx);
      if (!fields) {
        if (item.parentId === null) return null;
        continue;
      }
      const id = idFactory();
      nodes[id] = { id, parentId: item.parentId, order: item.order, ...fields };
      aliasToId.set(item.entry.alias, id);
      count += 1;
      if (item.parentId === null) rootId = id;
      if (item.depth >= MINDMAP_MAX_DEPTH) continue;
      (childrenByParent.get(item.entry.alias) ?? []).forEach((child, i) => {
        if (!visited.has(child.alias)) {
          queue.push({ entry: child, parentId: id, order: i, depth: item.depth + 1 });
        }
      });
    }
  } else {
    return null;
  }

  if (!rootId) return null;

  const crossLinks: MindmapCrossLink[] = [];
  if (Array.isArray(top.crossLinks)) {
    for (const item of top.crossLinks as unknown[]) {
      const rec = asRecord(item);
      if (!rec) continue;
      const fromAlias = rec.from ?? rec.fromNodeId ?? rec.source;
      const toAlias = rec.to ?? rec.toNodeId ?? rec.target;
      if (typeof fromAlias !== 'string' || typeof toAlias !== 'string') continue;
      const fromId = aliasToId.get(fromAlias.slice(0, 64));
      const toId = aliasToId.get(toAlias.slice(0, 64));
      if (!fromId || !toId) continue;
      crossLinks.push({
        id: `mml_${hashString(`${fromId}->${toId}`)}`,
        fromNodeId: fromId,
        toNodeId: toId,
        ...(typeof rec.label === 'string' ? { label: rec.label } : {}),
        style: rec.style === 'solid' ? 'solid' : 'dashed',
      });
    }
  }

  const title = clampMindmapLabel(top.title) || nodes[rootId]!.label || clampMindmapLabel(ctx.title);
  const doc: MindmapDocument = {
    id: `mm_${ctx.scopeKind}_${hashString(`${ctx.scopeId}|${ctx.now}|${rootId}`)}`,
    schemaVersion: 1,
    scopeKind: ctx.scopeKind,
    scopeId: ctx.scopeId,
    title,
    layout: isMindmapLayout(top.layout) ? top.layout : (ctx.layout ?? 'radial'),
    stylePreset: ctx.stylePreset ?? 'color-branches',
    rootId,
    nodes,
    crossLinks,
    createdAt: ctx.now,
    updatedAt: ctx.now,
    sourceSignature: ctx.sourceSignature ?? 'sig_empty',
  };
  return normalizeMindmapDocument(doc);
}

/**
 * Replaces the subtree under `nodeId` with the children of `replacement`'s root
 * (used by non-destructive AI branch actions). Unrelated nodes stay untouched.
 */
export function graftMindmapBranch(
  doc: MindmapDocument,
  nodeId: string,
  replacement: MindmapDocument,
  options: Readonly<{ now: number; mode: 'append' | 'replace'; idFactory?: MindmapIdFactory; nodePatch?: MindmapNodePatch }>,
): MindmapDocument | null {
  const target = doc.nodes[nodeId];
  if (!target) return null;
  const idFactory = options.idFactory ?? createMindmapIdFactory();
  let base: MindmapDocument = doc;
  if (options.mode === 'replace') {
    const index = buildMindmapChildrenIndex(doc);
    const removed = new Set(collectMindmapSubtreeIds(doc, nodeId, index));
    removed.delete(nodeId);
    const nodes: Record<string, MindmapNode> = {};
    for (const [id, n] of Object.entries(doc.nodes)) {
      if (!removed.has(id)) nodes[id] = n;
    }
    base = {
      ...doc,
      nodes,
      crossLinks: doc.crossLinks.filter((l) => !removed.has(l.fromNodeId) && !removed.has(l.toNodeId)),
    };
  }
  const nodes = { ...base.nodes };
  const budget = MINDMAP_MAX_NODES - Object.keys(nodes).length;
  if (budget <= 0) return null;
  const repIndex = buildMindmapChildrenIndex(replacement);
  const existingKids = Object.values(nodes).filter((n) => n.parentId === nodeId).length;
  const queue: Array<{ srcId: string; parentId: string; order: number }> = (
    repIndex.get(replacement.rootId) ?? []
  ).map((n, i) => ({ srcId: n.id, parentId: nodeId, order: existingKids + i }));
  const idMap = new Map<string, string>();
  let added = 0;
  let head = 0;
  while (head < queue.length && added < budget) {
    const { srcId, parentId, order } = queue[head]!;
    head += 1;
    const src = replacement.nodes[srcId];
    if (!src) continue;
    const id = idFactory();
    idMap.set(srcId, id);
    const { collapsed: _collapsed, manualOffset: _offset, ...rest } = src;
    void _collapsed;
    void _offset;
    nodes[id] = { ...rest, id, parentId, order };
    added += 1;
    (repIndex.get(srcId) ?? []).forEach((kid, i) => queue.push({ srcId: kid.id, parentId: id, order: i }));
  }
  if (added === 0 && options.mode === 'append' && !options.nodePatch) return null;
  const crossLinks = [...base.crossLinks];
  for (const link of replacement.crossLinks) {
    const from = idMap.get(link.fromNodeId);
    const to = idMap.get(link.toNodeId);
    if (from && to) crossLinks.push({ ...link, id: `mml_${hashString(`${from}->${to}`)}`, fromNodeId: from, toNodeId: to });
  }
  if (nodes[nodeId]!.collapsed) nodes[nodeId] = expandedCopy(nodes[nodeId]!);
  let next = normalizeMindmapDocument({ ...base, nodes, crossLinks, updatedAt: options.now });
  if (options.nodePatch) {
    next = updateMindmapNode(next, nodeId, options.nodePatch, options.now) ?? next;
  }
  return next;
}

// ---------------------------------------------------------------------------
// Deterministic offline outline-to-mindmap builder (0 API calls)
// ---------------------------------------------------------------------------

export interface MindmapOutlineLectureInput {
  lectureId: string;
  lectureTitle: string;
  blocks: readonly NoteBlock[];
}

const OUTLINE_MAX_BULLETS_PER_TOPIC = 6;
const OUTLINE_MAX_SECTIONS_PER_LECTURE = 8;
const OUTLINE_SHORT_LABEL_WORDS = 12;
const OUTLINE_SHORT_LABEL_CHARS = 74;

function stripOutlineMarkup(raw: string): string {
  let text = raw.trim();
  let cut = 0;
  while (cut < text.length && cut < 6 && text[cut] === '#') cut += 1;
  if (cut > 0) text = text.slice(cut).trimStart();
  if (text.startsWith('- ') || text.startsWith('* ') || text.startsWith('+ ')) text = text.slice(2);
  else {
    let digits = 0;
    while (digits < text.length && digits < 3 && text[digits]! >= '0' && text[digits]! <= '9') digits += 1;
    if (digits > 0 && (text[digits] === '.' || text[digits] === ')') && text[digits + 1] === ' ') {
      text = text.slice(digits + 2);
    }
  }
  if (text.startsWith('[ ] ') || text.startsWith('[x] ') || text.startsWith('[X] ')) text = text.slice(4);
  text = text.replaceAll('**', '').replaceAll('__', '').replaceAll('==', '').replaceAll('`', '');
  return text.replaceAll('\n', ' ').trim();
}

function splitLabelAndNote(text: string): { label: string; note?: string } {
  const words = text.split(' ').filter(Boolean);
  if (words.length <= OUTLINE_SHORT_LABEL_WORDS && text.length <= OUTLINE_SHORT_LABEL_CHARS) {
    return { label: clampMindmapLabel(text) };
  }
  const colon = text.indexOf(':');
  if (colon > 2 && colon <= 64) {
    const head = text.slice(0, colon).trim();
    const tail = text.slice(colon + 1).trim();
    if (head.split(' ').length <= OUTLINE_SHORT_LABEL_WORDS && tail) {
      return { label: clampMindmapLabel(head), note: clampMindmapNote(tail) };
    }
  }
  // Prefer a clean sentence/clause split before falling back to ellipsis truncation.
  for (const sep of ['. ', '; ']) {
    const idx = text.indexOf(sep);
    if (idx >= 12 && idx <= OUTLINE_SHORT_LABEL_CHARS) {
      const head = text.slice(0, idx).trim();
      const tail = text.slice(idx + sep.length).trim();
      if (head && tail) {
        return { label: clampMindmapLabel(head), note: clampMindmapNote(tail) };
      }
    }
  }
  const cutWords = Math.max(6, OUTLINE_SHORT_LABEL_WORDS - 2);
  let trimmedHead = words.slice(0, cutWords).join(' ');
  while (trimmedHead.endsWith('.') || trimmedHead.endsWith(',') || trimmedHead.endsWith(';')) {
    trimmedHead = trimmedHead.slice(0, -1).trimEnd();
  }
  return {
    label: clampMindmapLabel(`${trimmedHead}...`),
    note: clampMindmapNote(text),
  };
}

function blockSourceRef(entry: MindmapOutlineLectureInput, block: NoteBlock): ArtifactSourceRef {
  return {
    lectureId: entry.lectureId,
    lectureTitle: entry.lectureTitle,
    blockId: block.id,
    audioStartMs: block.audioStartMs > 0 ? block.audioStartMs : null,
  };
}

function headingLevel(type: NoteBlock['type']): number {
  if (type === 'h1') return 1;
  if (type === 'h2') return 2;
  if (type === 'h3') return 3;
  return 0;
}

export function buildMindmapFromOutline(params: Readonly<{
  scopeKind: StudioScopeKind;
  scopeId: string;
  title: string;
  lectures: readonly MindmapOutlineLectureInput[];
  now: number;
  sourceSignature?: string;
  layout?: MindmapLayout;
  stylePreset?: MindmapStylePreset;
}>): MindmapDocument {
  const usedIds = new Set<string>();
  const makeId = (seed: string): string => {
    let id = `mmo_${hashString(seed)}`;
    let n = 1;
    while (usedIds.has(id)) {
      id = `mmo_${hashString(`${seed}#${n}`)}`;
      n += 1;
    }
    usedIds.add(id);
    return id;
  };
  const rootId = makeId(`${params.scopeKind}|${params.scopeId}|root`);
  const title = clampMindmapLabel(params.title) || 'Mindmap';
  const nodes: Record<string, MindmapNode> = {
    [rootId]: { id: rootId, parentId: null, order: 0, label: title },
  };
  let count = 1;
  const childCounts = new Map<string, number>();
  const add = (parentId: string, seed: string, fields: Omit<MindmapNode, 'id' | 'parentId' | 'order'>): string | null => {
    if (count >= MINDMAP_MAX_NODES || !fields.label) return null;
    const id = makeId(seed);
    const order = childCounts.get(parentId) ?? 0;
    childCounts.set(parentId, order + 1);
    nodes[id] = { id, parentId, order, ...fields };
    count += 1;
    return id;
  };

  const addLectureSections = (entry: MindmapOutlineLectureInput, anchorId: string, maxDepth: number) => {
    const blocks = entry.blocks.filter(
      (b) => b.status !== 'retracted' && b.type !== 'divider' && b.contentMd.trim().length > 0,
    );
    const levels = [...new Set(blocks.map((b) => headingLevel(b.type)).filter((l) => l > 0))].sort(
      (a, b) => a - b,
    );
    // When a lecture has a single top-level wrapper heading (e.g. one H1 followed by
    // multiple H2 sections), promote it onto the anchor/root instead of creating a
    // 1-child bottleneck neck that forces Radial to one side and Timeline to one stack.
    const topLevel = levels[0];
    const topHeadingBlocks =
      topLevel !== undefined ? blocks.filter((b) => headingLevel(b.type) === topLevel) : [];
    const promoteSingleTopHeading = levels.length >= 2 && topHeadingBlocks.length === 1;
    const effectiveLevels = promoteSingleTopHeading ? levels.slice(1) : levels;
    // Heading level -> relative depth (1 = section under anchor)
    const levelDepth = new Map(effectiveLevels.map((lvl, i) => [lvl, i + 1]));
    const stack: Array<{ id: string; depth: number }> = [{ id: anchorId, depth: 0 }];
    let sections = 0;
    let looseCount = 0;

    for (const block of blocks) {
      const lvl = headingLevel(block.type);
      if (lvl > 0) {
        if (promoteSingleTopHeading && lvl === topLevel) {
          if (anchorId === rootId) {
            const { label, note } = splitLabelAndNote(stripOutlineMarkup(block.contentMd));
            const currentRoot = nodes[rootId]!;
            nodes[rootId] = {
              ...currentRoot,
              ...(label ? { label } : {}),
              ...(note && !currentRoot.note ? { note } : {}),
              sourceRef: blockSourceRef(entry, block),
            };
          }
          continue;
        }
        const depth = Math.min(levelDepth.get(lvl) ?? 1, maxDepth);
        while (stack.length > 1 && stack[stack.length - 1]!.depth >= depth) stack.pop();
        if (depth === 1) {
          if (sections >= OUTLINE_MAX_SECTIONS_PER_LECTURE) continue;
          sections += 1;
        }
        const parent = stack[stack.length - 1]!;
        const { label, note } = splitLabelAndNote(stripOutlineMarkup(block.contentMd));
        const id = add(parent.id, `${entry.lectureId}|${block.id}`, {
          label,
          ...(note ? { note } : {}),
          sourceRef: blockSourceRef(entry, block),
        });
        if (id) stack.push({ id, depth: parent.depth + 1 });
        continue;
      }
      const isListy = block.type === 'bullet' || block.type === 'numbered';
      const isConcept =
        block.type === 'callout' && (block.calloutKind === 'definition' || block.calloutKind === 'exam_tip');
      const isLoose = effectiveLevels.length === 0 && (block.type === 'paragraph' || isListy || isConcept);
      if (!isListy && !isConcept && !isLoose) continue;
      const parent = stack[stack.length - 1]!;
      if (effectiveLevels.length === 0) {
        if (looseCount >= OUTLINE_MAX_SECTIONS_PER_LECTURE) continue;
        looseCount += 1;
      } else if ((childCounts.get(parent.id) ?? 0) >= OUTLINE_MAX_BULLETS_PER_TOPIC || parent.id === anchorId) {
        continue;
      }
      const firstLine = stripOutlineMarkup(block.contentMd.split('\n')[0] ?? '');
      const { label, note } = splitLabelAndNote(firstLine);
      add(parent.id, `${entry.lectureId}|${block.id}`, {
        label,
        ...(note ? { note } : {}),
        ...(isConcept ? { nodeKind: 'concept' as const } : {}),
        sourceRef: blockSourceRef(entry, block),
      });
    }
  };

  if (params.scopeKind === 'course' && params.lectures.length > 1) {
    params.lectures.forEach((entry, i) => {
      const lectureNodeId = add(rootId, `${entry.lectureId}|lecture`, {
        label: clampMindmapLabel(entry.lectureTitle) || `Session ${i + 1}`,
        nodeKind: 'milestone',
        timeLabel: `S${i + 1}`,
        sourceRef: { lectureId: entry.lectureId, lectureTitle: entry.lectureTitle, blockId: null, audioStartMs: null },
      });
      if (lectureNodeId) addLectureSections(entry, lectureNodeId, 3);
    });
  } else {
    for (const entry of params.lectures) addLectureSections(entry, rootId, 4);
  }

  // Collapse any remaining 1-child neck directly beneath Root when that single child
  // itself fans out into >= 2 children, so Radial always balances bilaterally and
  // Timeline always lays out horizontal milestones.
  const directRootChildren = Object.values(nodes).filter((n) => n.parentId === rootId);
  if (directRootChildren.length === 1) {
    const neck = directRootChildren[0]!;
    const grandChildren = Object.values(nodes).filter((n) => n.parentId === neck.id);
    if (grandChildren.length >= 2) {
      const rootNode = nodes[rootId]!;
      let noteText = rootNode.note;
      if (neck.label !== rootNode.label) {
        noteText = rootNode.note ? `${neck.label} · ${rootNode.note}` : neck.label;
      }
      const nextSourceRef = rootNode.sourceRef ?? neck.sourceRef;
      nodes[rootId] = {
        ...rootNode,
        ...(noteText ? { note: clampMindmapNote(noteText) } : {}),
        ...(nextSourceRef ? { sourceRef: nextSourceRef } : {}),
      };
      delete nodes[neck.id];
      grandChildren.forEach((child, i) => {
        nodes[child.id] = { ...child, parentId: rootId, order: i };
      });
    }
  }

  return normalizeMindmapDocument({
    id: `mm_${params.scopeKind}_${hashString(`${params.scopeId}|outline|${params.now}`)}`,
    schemaVersion: 1,
    scopeKind: params.scopeKind,
    scopeId: params.scopeId,
    title,
    layout: params.layout ?? 'radial',
    stylePreset: params.stylePreset ?? 'color-branches',
    rootId,
    nodes,
    crossLinks: [],
    createdAt: params.now,
    updatedAt: params.now,
    sourceSignature: params.sourceSignature ?? 'sig_empty',
  });
}

/**
 * Deterministic offline "Simplify branch": trims long labels to <= 7 words and
 * tucks the full wording into `note`, keeping every node, color, and timestamp.
 */
export function simplifyMindmapBranchOffline(
  doc: MindmapDocument,
  nodeId: string,
  now: number,
): MindmapDocument | null {
  if (!doc.nodes[nodeId]) return null;
  const ids = collectMindmapSubtreeIds(doc, nodeId);
  const nodes = { ...doc.nodes };
  let changed = false;
  for (const id of ids) {
    const node = nodes[id]!;
    const words = node.label.split(' ').filter(Boolean);
    if (words.length <= 7) continue;
    changed = true;
    nodes[id] = {
      ...node,
      label: clampMindmapLabel(`${words.slice(0, 6).join(' ')}...`),
      note: clampMindmapNote(node.note ? `${node.label} · ${node.note}` : node.label),
    };
  }
  return changed ? withNodes(doc, nodes, now) : null;
}

/**
 * Deterministic offline "Turn section into Flowchart": marks the branch as
 * sequential steps, flags question-like nodes as decisions, and switches the
 * document layout to Flowchart. Content is never rewritten.
 */
export function convertMindmapBranchToFlowOffline(
  doc: MindmapDocument,
  nodeId: string,
  now: number,
): MindmapDocument | null {
  if (!doc.nodes[nodeId]) return null;
  const ids = collectMindmapSubtreeIds(doc, nodeId);
  const nodes = { ...doc.nodes };
  for (const id of ids) {
    if (id === doc.rootId) continue;
    const node = nodes[id]!;
    const isQuestion = node.label.endsWith('?') || node.label.endsWith('？');
    nodes[id] = { ...node, nodeKind: isQuestion ? 'decision' : 'step' };
  }
  return { ...withNodes(doc, nodes, now), layout: 'flowchart' };
}

export function hashString(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
