import { Graph, layout as runDagreLayout } from '@dagrejs/dagre';
import {
  buildMindmapChildrenIndex,
  getVisibleMindmapNodeIds,
  resolveMindmapBranchColor,
  type MindmapChildrenIndex,
} from './mindmapDocument';
import type {
  BranchColorKey,
  MindmapDocument,
  MindmapLayout,
  MindmapNode,
} from './studioArtifactTypes';

/**
 * Pure 2-pass measured Mindmap layout engine.
 *
 * - Radial Mindmap, Logic Tree: variable-size non-layered tidy tree in the spirit of
 *   van der Ploeg (2014): each child subtree is placed against the accumulated
 *   contour (per-box, so deep narrow branches can tuck under wide shallow ones),
 *   then the parent is centered on its first/last child. Node count is capped at
 *   120, so the pairwise contour pass stays well under a millisecond.
 * - Hierarchy Chart + Flowchart: `@dagrejs/dagre` layered layout using the exact
 *   measured boxes (cross-links + edge labels participate in ranking).
 * - Timeline: alternating milestone columns along a continuous spine
 *   (horizontal on wide screens, vertical on compact screens).
 *
 * Pass 1 uses `estimateMindmapNodeSize` (Unicode + inline math aware); pass 2 feeds
 * real DOM `measured` sizes back in, guaranteeing zero bounding-box overlap.
 */

export type MindmapSide = 'top' | 'right' | 'bottom' | 'left';

export interface MindmapPoint {
  x: number;
  y: number;
}

export interface MindmapSize {
  width: number;
  height: number;
}

export interface MindmapBox extends MindmapSize {
  /** Top-left corner. */
  x: number;
  y: number;
}

export type MindmapEdgeKind = 'branch' | 'flow' | 'spine' | 'bracket' | 'cross';

export interface MindmapSpineGeometry {
  railFrom: MindmapPoint;
  dot: MindmapPoint;
  tailTo?: MindmapPoint;
}

export interface MindmapLayoutEdge {
  id: string;
  source: string;
  target: string;
  kind: MindmapEdgeKind;
  /** Root -> Level 1 connector (rendered as the thick tapered ribbon). */
  primary: boolean;
  sourceSide: MindmapSide;
  targetSide: MindmapSide;
  colorKey: BranchColorKey;
  arrow: boolean;
  dashed: boolean;
  label?: string;
  labelPos?: MindmapPoint;
  /** Optional routed interior points (dagre cross-links). */
  points?: MindmapPoint[];
  spine?: MindmapSpineGeometry;
}

export interface MindmapLayoutResult {
  layout: MindmapLayout;
  boxes: Map<string, MindmapBox>;
  depths: Map<string, number>;
  edges: MindmapLayoutEdge[];
  bounds: MindmapBox;
}

export interface MindmapLayoutOptions {
  sizes?: ReadonlyMap<string, MindmapSize>;
  timelineOrientation?: 'horizontal' | 'vertical';
}

// ---------------------------------------------------------------------------
// Pass 1: Unicode + inline math aware size estimation
// ---------------------------------------------------------------------------

export type MindmapDepthTier = 'root' | 'primary' | 'leaf';

export interface MindmapTierMetrics {
  fontSize: number;
  lineHeight: number;
  padX: number;
  padY: number;
  minWidth: number;
  maxWidth: number;
  fontWeight: number;
}

/** Kept in lockstep with `mindmapStudio.css` node classes. */
export const MINDMAP_NODE_METRICS: Readonly<Record<MindmapDepthTier, MindmapTierMetrics>> = {
  root: { fontSize: 16, lineHeight: 22, padX: 24, padY: 14, minWidth: 120, maxWidth: 300, fontWeight: 600 },
  primary: { fontSize: 14, lineHeight: 20, padX: 16, padY: 10, minWidth: 80, maxWidth: 260, fontWeight: 600 },
  leaf: { fontSize: 13, lineHeight: 18, padX: 12, padY: 7, minWidth: 48, maxWidth: 230, fontWeight: 500 },
};

export const MINDMAP_FOOTER_HEIGHT = 24;
export const MINDMAP_TIME_LABEL_HEIGHT = 18;
export const MINDMAP_NOTE_DOT_WIDTH = 14;
export const MINDMAP_DECISION_EXTRA_PAD = 14;

export function getMindmapDepthTier(depth: number): MindmapDepthTier {
  if (depth <= 0) return 'root';
  if (depth === 1) return 'primary';
  return 'leaf';
}

const NARROW_CHARS = new Set([...'iljI.,:;|!\'`()[]{}/\\tfr']);
const WIDE_CHARS = new Set([...'mwMW@%&']);

function charWidthEm(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0x0300 && code <= 0x036f) return 0; // combining diacritics
  if (ch === ' ') return 0.28;
  if (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xff00 && code <= 0xffef)
  ) {
    return 1.0;
  }
  if (NARROW_CHARS.has(ch)) return 0.3;
  if (WIDE_CHARS.has(ch)) return 0.86;
  if (code >= 65 && code <= 90) return 0.66;
  if (code >= 48 && code <= 57) return 0.57;
  if ((code >= 0xc0 && code <= 0x24f) || (code >= 0x1ea0 && code <= 0x1ef9)) {
    return ch === ch.toUpperCase() ? 0.67 : 0.57;
  }
  return 0.55;
}

/** Rendered-width proxy for inline TeX: drops grouping/escape characters. */
function mathVisibleLength(tex: string): number {
  let n = 0;
  let inCommand = false;
  let commandLen = 0;
  for (const ch of tex) {
    if (ch === '\\') {
      inCommand = true;
      commandLen = 0;
      continue;
    }
    if (inCommand) {
      const isLetter = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
      if (isLetter) {
        commandLen += 1;
        continue;
      }
      inCommand = false;
      n += commandLen <= 3 ? commandLen : 1;
    }
    if (ch === '{' || ch === '}' || ch === '^' || ch === '_' || ch === ' ') continue;
    n += 1;
  }
  if (inCommand) n += commandLen <= 3 ? commandLen : 1;
  return n;
}

interface TextToken {
  text: string;
  math: boolean;
}

/** Splits a label into words while keeping each `$...$` span atomic. Linear time. */
function tokenizeLabel(label: string): TextToken[] {
  const tokens: TextToken[] = [];
  let buf = '';
  let i = 0;
  const flush = () => {
    if (buf) tokens.push({ text: buf, math: false });
    buf = '';
  };
  while (i < label.length) {
    const ch = label[i]!;
    if (ch === '$') {
      const close = label.indexOf('$', i + 1);
      if (close > i + 1) {
        flush();
        tokens.push({ text: label.slice(i, close + 1), math: true });
        i = close + 1;
        continue;
      }
    }
    if (ch === ' ') {
      flush();
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }
  flush();
  return tokens;
}

/** Visible label text: drops inline emphasis markers (`**`, `==`, backticks). */
export function displayMindmapLabel(label: string): string {
  return label.replaceAll('**', '').replaceAll('==', '').replaceAll('`', '');
}

export function estimateMindmapTextWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const token of tokenizeLabel(text)) {
    if (em > 0) em += charWidthEm(' ');
    if (token.math) {
      em += mathVisibleLength(token.text.slice(1, -1)) * 0.62;
    } else {
      for (const ch of token.text) em += charWidthEm(ch);
    }
  }
  return em * fontSize * 1.04;
}

/** Greedy word wrap shared by the estimator and the pure SVG exporter. */
export function wrapMindmapLabel(label: string, maxTextWidth: number, fontSize: number): string[] {
  const tokens = tokenizeLabel(displayMindmapLabel(label));
  const lines: string[] = [];
  let line = '';
  const widthOf = (t: string) => estimateMindmapTextWidth(t, fontSize);
  for (const token of tokens) {
    const candidate = line ? `${line} ${token.text}` : token.text;
    if (widthOf(candidate) <= maxTextWidth || !line) {
      if (!line && widthOf(token.text) > maxTextWidth && !token.math) {
        // Hard-break a single overlong word by characters.
        let chunk = '';
        for (const ch of token.text) {
          if (chunk && widthOf(chunk + ch) > maxTextWidth) {
            lines.push(chunk);
            chunk = ch;
          } else {
            chunk += ch;
          }
        }
        line = chunk;
        continue;
      }
      line = candidate;
    } else {
      lines.push(line);
      line = token.text;
    }
  }
  if (line || lines.length === 0) lines.push(line);
  return lines;
}

export interface MindmapSizeContext {
  layout: MindmapLayout;
}

export function getMindmapNodeChrome(
  node: MindmapNode,
  depth: number,
  layout: MindmapLayout,
): { metrics: MindmapTierMetrics; padX: number; extraWidth: number; extraHeight: number } {
  const metrics = MINDMAP_NODE_METRICS[getMindmapDepthTier(depth)];
  const decision = layout === 'flowchart' && node.nodeKind === 'decision';
  const padX = metrics.padX + (decision ? MINDMAP_DECISION_EXTRA_PAD : 0);
  const extraWidth = node.note ? MINDMAP_NOTE_DOT_WIDTH : 0;
  let extraHeight = 0;
  if (typeof node.sourceRef?.audioStartMs === 'number') extraHeight += MINDMAP_FOOTER_HEIGHT;
  if (node.timeLabel && (layout === 'timeline' || depth === 1)) extraHeight += MINDMAP_TIME_LABEL_HEIGHT;
  return { metrics, padX, extraWidth, extraHeight };
}

export function estimateMindmapNodeSize(
  node: MindmapNode,
  depth: number,
  ctx: MindmapSizeContext,
): MindmapSize {
  const { metrics, padX, extraWidth, extraHeight } = getMindmapNodeChrome(node, depth, ctx.layout);
  const maxText = metrics.maxWidth - padX * 2 - extraWidth;
  const lines = wrapMindmapLabel(node.label, maxText, metrics.fontSize);
  let textWidth = 0;
  let mathLines = 0;
  for (const line of lines) {
    textWidth = Math.max(textWidth, estimateMindmapTextWidth(line, metrics.fontSize));
    if (line.includes('$')) mathLines += 1;
  }
  const width = Math.min(
    metrics.maxWidth,
    Math.max(metrics.minWidth, Math.ceil(textWidth + padX * 2 + extraWidth)),
  );
  const height = Math.ceil(lines.length * metrics.lineHeight + metrics.padY * 2 + extraHeight + mathLines * 4);
  return { width, height };
}

// ---------------------------------------------------------------------------
// Geometry helpers (shared by the canvas edges and the SVG exporter)
// ---------------------------------------------------------------------------

const SIDE_VECTORS: Readonly<Record<MindmapSide, MindmapPoint>> = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
};

export function getMindmapHandlePoint(box: MindmapBox, side: MindmapSide): MindmapPoint {
  switch (side) {
    case 'top':
      return { x: box.x + box.width / 2, y: box.y };
    case 'bottom':
      return { x: box.x + box.width / 2, y: box.y + box.height };
    case 'left':
      return { x: box.x, y: box.y + box.height / 2 };
    default:
      return { x: box.x + box.width, y: box.y + box.height / 2 };
  }
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function unitNormal(a: MindmapPoint, b: MindmapPoint): MindmapPoint {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return { x: 0, y: -1 };
  return { x: -dy / len, y: dx / len };
}

/**
 * Filled, tapered organic Bezier ribbon: the centerline cubic is offset along
 * its endpoint normals from `startWidth` (at the parent) down to `endWidth`.
 */
export function buildTaperedRibbonPath(
  s: MindmapPoint,
  t: MindmapPoint,
  sourceSide: MindmapSide,
  targetSide: MindmapSide,
  startWidth = 5.5,
  endWidth = 2.0,
): string {
  const sv = SIDE_VECTORS[sourceSide];
  const tv = SIDE_VECTORS[targetSide];
  const horizontal = sourceSide === 'left' || sourceSide === 'right';
  const reach = Math.max(18, (horizontal ? Math.abs(t.x - s.x) : Math.abs(t.y - s.y)) * 0.55);
  const c1 = { x: s.x + sv.x * reach, y: s.y + sv.y * reach };
  const c2 = { x: t.x + tv.x * reach, y: t.y + tv.y * reach };
  const n0 = unitNormal(s, c1);
  const n1 = unitNormal(c2, t);
  const w0 = startWidth / 2;
  const w3 = endWidth / 2;
  const w1 = w0 + (w3 - w0) / 3;
  const w2 = w0 + ((w3 - w0) * 2) / 3;
  const off = (p: MindmapPoint, n: MindmapPoint, w: number) => `${fmt(p.x + n.x * w)} ${fmt(p.y + n.y * w)}`;
  return [
    `M ${off(s, n0, w0)}`,
    `C ${off(c1, n0, w1)} ${off(c2, n1, w2)} ${off(t, n1, w3)}`,
    `L ${off(t, n1, -w3)}`,
    `C ${off(c2, n1, -w2)} ${off(c1, n0, -w1)} ${off(s, n0, -w0)}`,
    'Z',
  ].join(' ');
}

/** Removes duplicate and collinear interior points. */
function simplifyPolyline(points: readonly MindmapPoint[]): MindmapPoint[] {
  const out: MindmapPoint[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.5 && Math.abs(last.y - p.y) < 0.5) continue;
    out.push(p);
  }
  if (out.length < 3) return out;
  const reduced: MindmapPoint[] = [out[0]!];
  for (let i = 1; i < out.length - 1; i += 1) {
    const a = reduced[reduced.length - 1]!;
    const b = out[i]!;
    const c = out[i + 1]!;
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) > 0.5) reduced.push(b);
  }
  reduced.push(out[out.length - 1]!);
  return reduced;
}

export function buildRoundedPolylinePath(points: readonly MindmapPoint[], radius = 10): string {
  const pts = simplifyPolyline(points);
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${fmt(pts[0]!.x)} ${fmt(pts[0]!.y)}`;
  let d = `M ${fmt(pts[0]!.x)} ${fmt(pts[0]!.y)}`;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const prev = pts[i - 1]!;
    const cur = pts[i]!;
    const next = pts[i + 1]!;
    const lenIn = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const lenOut = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(radius, lenIn / 2, lenOut / 2);
    if (r < 0.5 || lenIn < 1e-6 || lenOut < 1e-6) {
      d += ` L ${fmt(cur.x)} ${fmt(cur.y)}`;
      continue;
    }
    const inPt = { x: cur.x - ((cur.x - prev.x) / lenIn) * r, y: cur.y - ((cur.y - prev.y) / lenIn) * r };
    const outPt = { x: cur.x + ((next.x - cur.x) / lenOut) * r, y: cur.y + ((next.y - cur.y) / lenOut) * r };
    d += ` L ${fmt(inPt.x)} ${fmt(inPt.y)} Q ${fmt(cur.x)} ${fmt(cur.y)} ${fmt(outPt.x)} ${fmt(outPt.y)}`;
  }
  const last = pts[pts.length - 1]!;
  d += ` L ${fmt(last.x)} ${fmt(last.y)}`;
  return d;
}

export interface MindmapRoutedPath {
  path: string;
  labelX: number;
  labelY: number;
  /** Unit direction of the final segment (for arrowheads). */
  endDirection: MindmapPoint;
}

function endDirectionOf(points: readonly MindmapPoint[]): MindmapPoint {
  const pts = simplifyPolyline(points);
  if (pts.length < 2) return { x: 0, y: 1 };
  const a = pts[pts.length - 2]!;
  const b = pts[pts.length - 1]!;
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  return { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
}

/** Rounded orthogonal "smooth-step" route between two handles. */
export function buildRoundedElbowPath(
  s: MindmapPoint,
  t: MindmapPoint,
  sourceSide: MindmapSide,
  targetSide: MindmapSide,
  radius = 10,
): MindmapRoutedPath {
  const sv = SIDE_VECTORS[sourceSide];
  const tv = SIDE_VECTORS[targetSide];
  const lead = 14;
  const s1 = { x: s.x + sv.x * lead, y: s.y + sv.y * lead };
  const t1 = { x: t.x + tv.x * lead, y: t.y + tv.y * lead };
  const vertical = sourceSide === 'top' || sourceSide === 'bottom';
  let points: MindmapPoint[];
  if (vertical) {
    const midY = (s1.y + t1.y) / 2;
    points = [s, s1, { x: s1.x, y: midY }, { x: t1.x, y: midY }, t1, t];
  } else {
    const midX = (s1.x + t1.x) / 2;
    points = [s, s1, { x: midX, y: s1.y }, { x: midX, y: t1.y }, t1, t];
  }
  const labelX = vertical ? (s1.x + t1.x) / 2 : (s1.x + t1.x) / 2;
  const labelY = vertical ? (s1.y + t1.y) / 2 : (s1.y + t1.y) / 2;
  return { path: buildRoundedPolylinePath(points, radius), labelX, labelY, endDirection: endDirectionOf(points) };
}

export function buildRoutedPolyline(
  s: MindmapPoint,
  t: MindmapPoint,
  interior: readonly MindmapPoint[],
  radius = 12,
): MindmapRoutedPath {
  const points = [s, ...interior, t];
  const mid = points[Math.floor(points.length / 2)]!;
  return { path: buildRoundedPolylinePath(points, radius), labelX: mid.x, labelY: mid.y, endDirection: endDirectionOf(points) };
}

/** Outline-style bracket used inside Timeline milestone columns. */
export function buildBracketPath(s: MindmapPoint, t: MindmapPoint, radius = 6): string {
  const elbowX = Math.min(s.x, t.x) - 10;
  return buildRoundedPolylinePath([s, { x: elbowX, y: s.y }, { x: elbowX, y: t.y }, t], radius);
}

/** Continuous Timeline rail segment + stem to the milestone card. */
export function buildSpinePath(spine: MindmapSpineGeometry, target: MindmapPoint): string {
  const { railFrom, dot, tailTo } = spine;
  let d = `M ${fmt(railFrom.x)} ${fmt(railFrom.y)} L ${fmt(dot.x)} ${fmt(dot.y)}`;
  if (tailTo) d += ` M ${fmt(dot.x)} ${fmt(dot.y)} L ${fmt(tailTo.x)} ${fmt(tailTo.y)}`;
  d += ` M ${fmt(dot.x)} ${fmt(dot.y)} L ${fmt(target.x)} ${fmt(target.y)}`;
  return d;
}

export function buildArrowHeadPath(tip: MindmapPoint, direction: MindmapPoint, size = 7): string {
  const len = Math.hypot(direction.x, direction.y) || 1;
  const ux = direction.x / len;
  const uy = direction.y / len;
  const bx = tip.x - ux * size;
  const by = tip.y - uy * size;
  const px = -uy * size * 0.55;
  const py = ux * size * 0.55;
  return `M ${fmt(tip.x)} ${fmt(tip.y)} L ${fmt(bx + px)} ${fmt(by + py)} L ${fmt(bx - px)} ${fmt(by - py)} Z`;
}

export interface MindmapEdgeDrawing {
  /** Filled ribbon geometry (organic branches) or null. */
  fillPath: string | null;
  /** Stroked geometry (elbows, brackets, spine, cross-links) or null. */
  strokePath: string | null;
  strokeWidth: number;
  arrowPath: string | null;
  dot: MindmapPoint | null;
  labelX: number;
  labelY: number;
}

/**
 * Single source of truth for connector geometry: both `MindmapBranchEdge` (canvas)
 * and the pure SVG exporter call this with the same handle points.
 */
export function buildMindmapEdgeDrawing(
  edge: MindmapLayoutEdge,
  s: MindmapPoint,
  t: MindmapPoint,
  edgeStyle: 'organic' | 'structured',
): MindmapEdgeDrawing {
  const midX = (s.x + t.x) / 2;
  const midY = (s.y + t.y) / 2;
  if (edge.kind === 'spine' && edge.spine) {
    return {
      fillPath: null,
      strokePath: buildSpinePath(edge.spine, t),
      strokeWidth: 2.5,
      arrowPath: null,
      dot: edge.spine.dot,
      labelX: edge.spine.dot.x,
      labelY: edge.spine.dot.y,
    };
  }
  if (edge.kind === 'bracket') {
    return { fillPath: null, strokePath: buildBracketPath(s, t), strokeWidth: 1.5, arrowPath: null, dot: null, labelX: midX, labelY: midY };
  }
  if (edge.kind === 'cross') {
    const routed = edge.points && edge.points.length > 0
      ? buildRoutedPolyline(s, t, edge.points)
      : buildRoundedElbowPath(s, t, edge.sourceSide, edge.targetSide, 12);
    return {
      fillPath: null,
      strokePath: routed.path,
      strokeWidth: 1.5,
      arrowPath: buildArrowHeadPath(t, routed.endDirection, 7),
      dot: null,
      labelX: edge.labelPos?.x ?? routed.labelX,
      labelY: edge.labelPos?.y ?? routed.labelY,
    };
  }
  if (edge.kind === 'flow' || (edge.kind === 'branch' && edgeStyle === 'structured')) {
    const routed = buildRoundedElbowPath(s, t, edge.sourceSide, edge.targetSide, 10);
    return {
      fillPath: null,
      strokePath: routed.path,
      strokeWidth: edge.primary ? 2 : 1.5,
      arrowPath: edge.arrow ? buildArrowHeadPath(t, routed.endDirection, 7) : null,
      dot: null,
      labelX: edge.labelPos?.x ?? routed.labelX,
      labelY: edge.labelPos?.y ?? routed.labelY,
    };
  }
  return {
    fillPath: edge.primary
      ? buildTaperedRibbonPath(s, t, edge.sourceSide, edge.targetSide, 5.5, 2.0)
      : buildTaperedRibbonPath(s, t, edge.sourceSide, edge.targetSide, 2.0, 1.4),
    strokePath: null,
    strokeWidth: 0,
    arrowPath: null,
    dot: null,
    labelX: midX,
    labelY: midY,
  };
}

// ---------------------------------------------------------------------------
// Variable-size contour tidy tree
// ---------------------------------------------------------------------------

interface TidyNode {
  id: string;
  /** Size along the growth axis. */
  uSize: number;
  /** Size across the growth axis. */
  vSize: number;
  depth: number;
  children: TidyNode[];
}

interface TidyBox {
  id: string;
  u: number;
  v: number;
  uSize: number;
  vSize: number;
}

const ROOT_BRANCH_GAP = 72;
const BRANCH_GAP = 54;
const PRIMARY_SIBLING_GAP = 30;
const SIBLING_GAP = 24;
const CONTOUR_U_MARGIN = 12;

function tidyLayout(node: TidyNode): TidyBox[] {
  const self: TidyBox = { id: node.id, u: 0, v: -node.vSize / 2, uSize: node.uSize, vSize: node.vSize };
  if (node.children.length === 0) return [self];
  const hGap = node.depth === 0 ? ROOT_BRANCH_GAP : BRANCH_GAP;
  const vGap = node.depth === 0 ? PRIMARY_SIBLING_GAP : SIBLING_GAP;
  const childU = node.uSize + hGap;
  const placed: TidyBox[] = [];
  const centers: number[] = [];
  for (const child of node.children) {
    const sub = tidyLayout(child).map((b) => ({ ...b, u: b.u + childU }));
    let shift = 0;
    if (placed.length > 0) {
      shift = Number.NEGATIVE_INFINITY;
      for (const a of placed) {
        const aEnd = a.u + a.uSize + CONTOUR_U_MARGIN;
        const aBottom = a.v + a.vSize + vGap;
        for (const b of sub) {
          if (a.u < b.u + b.uSize + CONTOUR_U_MARGIN && b.u < aEnd) {
            const needed = aBottom - b.v;
            if (needed > shift) shift = needed;
          }
        }
      }
      if (!Number.isFinite(shift)) shift = centers[centers.length - 1]!;
    }
    for (const b of sub) b.v += shift;
    placed.push(...sub);
    centers.push(shift);
  }
  const mid = (centers[0]! + centers[centers.length - 1]!) / 2;
  for (const b of placed) b.v -= mid;
  return [self, ...placed];
}

function subtreeVExtent(node: TidyNode): number {
  const boxes = tidyLayout(node);
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const b of boxes) {
    min = Math.min(min, b.v);
    max = Math.max(max, b.v + b.vSize);
  }
  return max - min;
}

// ---------------------------------------------------------------------------
// Layout entry point
// ---------------------------------------------------------------------------

interface VisibleTree {
  ids: string[];
  idSet: Set<string>;
  depths: Map<string, number>;
  sizes: Map<string, MindmapSize>;
  colors: Map<string, BranchColorKey>;
  kids: Map<string, string[]>;
}

function buildVisibleTree(
  doc: MindmapDocument,
  layout: MindmapLayout,
  index: MindmapChildrenIndex,
  sizes: ReadonlyMap<string, MindmapSize> | undefined,
): VisibleTree {
  const ids = getVisibleMindmapNodeIds(doc, index);
  const idSet = new Set(ids);
  const depths = new Map<string, number>();
  const kids = new Map<string, string[]>();
  depths.set(doc.rootId, 0);
  for (const id of ids) {
    const node = doc.nodes[id]!;
    const depth = depths.get(id) ?? 0;
    const visibleKids: string[] = [];
    if (!node.collapsed || id === doc.rootId) {
      for (const kid of index.get(id) ?? []) {
        if (idSet.has(kid.id)) {
          visibleKids.push(kid.id);
          depths.set(kid.id, depth + 1);
        }
      }
    }
    kids.set(id, visibleKids);
  }
  const sizeMap = new Map<string, MindmapSize>();
  const colors = new Map<string, BranchColorKey>();
  for (const id of ids) {
    const depth = depths.get(id) ?? 0;
    const measured = sizes?.get(id);
    const valid = measured && measured.width > 0 && measured.height > 0;
    sizeMap.set(id, valid ? { width: measured.width, height: measured.height } : estimateMindmapNodeSize(doc.nodes[id]!, depth, { layout }));
    colors.set(id, resolveMindmapBranchColor(doc, id, index));
  }
  return { ids, idSet, depths, sizes: sizeMap, colors, kids };
}

function toTidy(tree: VisibleTree, id: string, horizontal: boolean, childIds?: readonly string[]): TidyNode {
  const size = tree.sizes.get(id)!;
  return {
    id,
    uSize: horizontal ? size.width : size.height,
    vSize: horizontal ? size.height : size.width,
    depth: tree.depths.get(id) ?? 0,
    children: (childIds ?? tree.kids.get(id) ?? []).map((kid) => toTidy(tree, kid, horizontal)),
  };
}

function treeEdges(
  doc: MindmapDocument,
  tree: VisibleTree,
  kind: MindmapEdgeKind,
  sideFor: (parentId: string, childId: string) => { sourceSide: MindmapSide; targetSide: MindmapSide },
  arrow: boolean,
): MindmapLayoutEdge[] {
  const edges: MindmapLayoutEdge[] = [];
  for (const id of tree.ids) {
    for (const kid of tree.kids.get(id) ?? []) {
      const sides = sideFor(id, kid);
      const label = doc.nodes[kid]?.edgeLabel;
      edges.push({
        id: `e_${id}_${kid}`,
        source: id,
        target: kid,
        kind,
        primary: id === doc.rootId,
        ...sides,
        colorKey: tree.colors.get(kid) ?? 'neutral',
        arrow,
        dashed: false,
        ...(label ? { label } : {}),
      });
    }
  }
  return edges;
}

function sideToward(box: MindmapBox, point: MindmapPoint): MindmapSide {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const dx = (point.x - cx) / Math.max(1, box.width);
  const dy = (point.y - cy) / Math.max(1, box.height);
  if (Math.abs(dx) > Math.abs(dy)) return dx >= 0 ? 'right' : 'left';
  return dy >= 0 ? 'bottom' : 'top';
}

function crossLinkEdges(doc: MindmapDocument, tree: VisibleTree, boxes: Map<string, MindmapBox>): MindmapLayoutEdge[] {
  const out: MindmapLayoutEdge[] = [];
  for (const link of doc.crossLinks) {
    const a = boxes.get(link.fromNodeId);
    const b = boxes.get(link.toNodeId);
    if (!a || !b) continue;
    const bCenter = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    const aCenter = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
    out.push({
      id: `x_${link.id}`,
      source: link.fromNodeId,
      target: link.toNodeId,
      kind: 'cross',
      primary: false,
      sourceSide: sideToward(a, bCenter),
      targetSide: sideToward(b, aCenter),
      colorKey: tree.colors.get(link.fromNodeId) ?? 'neutral',
      arrow: true,
      dashed: link.style !== 'solid',
      ...(link.label ? { label: link.label } : {}),
    });
  }
  return out;
}

function layoutBilateral(doc: MindmapDocument, tree: VisibleTree, bilateral: boolean) {
  const boxes = new Map<string, MindmapBox>();
  const sideOf = new Map<string, 'left' | 'right'>();
  const rootSize = tree.sizes.get(doc.rootId)!;
  const rootKids = tree.kids.get(doc.rootId) ?? [];

  let rightIds = rootKids;
  let leftIds: string[] = [];
  if (bilateral && rootKids.length > 1) {
    const extents = rootKids.map((id) => subtreeVExtent(toTidy(tree, id, true)));
    const total = extents.reduce((sum, e) => sum + e, 0);
    let acc = 0;
    let split = 0;
    while (split < rootKids.length - 1 && acc + extents[split]! / 2 < total / 2) {
      acc += extents[split]!;
      split += 1;
    }
    split = Math.max(1, split);
    rightIds = rootKids.slice(0, split);
    leftIds = rootKids.slice(split).reverse();
  }

  const place = (ids: readonly string[], side: 'left' | 'right') => {
    if (ids.length === 0) return;
    const laid = tidyLayout(toTidy(tree, doc.rootId, true, ids));
    for (const b of laid) {
      if (b.id === doc.rootId) continue;
      const x = side === 'right' ? -rootSize.width / 2 + b.u : rootSize.width / 2 - b.u - b.uSize;
      boxes.set(b.id, { x, y: b.v, width: b.uSize, height: b.vSize });
    }
    const stack = [...ids];
    while (stack.length > 0) {
      const id = stack.pop()!;
      sideOf.set(id, side);
      stack.push(...(tree.kids.get(id) ?? []));
    }
  };
  place(rightIds, 'right');
  place(leftIds, 'left');
  boxes.set(doc.rootId, { x: -rootSize.width / 2, y: -rootSize.height / 2, ...rootSize });

  const edges = treeEdges(doc, tree, 'branch', (_parent, child) =>
    sideOf.get(child) === 'left'
      ? { sourceSide: 'left', targetSide: 'right' }
      : { sourceSide: 'right', targetSide: 'left' },
  false);
  return { boxes, edges };
}

function layoutWithDagre(doc: MindmapDocument, tree: VisibleTree, withCrossLinks: boolean) {
  const g = new Graph({ multigraph: true });
  g.setGraph({
    rankdir: 'TB',
    nodesep: withCrossLinks ? 48 : 44,
    ranksep: withCrossLinks ? 76 : 72,
    edgesep: 28,
    marginx: 0,
    marginy: 0,
  });
  g.setDefaultEdgeLabel(() => ({}));
  for (const id of tree.ids) {
    const size = tree.sizes.get(id)!;
    g.setNode(id, { width: size.width, height: size.height });
  }
  const labelBox = (label: string | undefined) =>
    label ? { width: Math.ceil(estimateMindmapTextWidth(label, 12) + 20), height: 24 } : { width: 0, height: 0 };
  for (const id of tree.ids) {
    for (const kid of tree.kids.get(id) ?? []) {
      g.setEdge(id, kid, { ...labelBox(doc.nodes[kid]?.edgeLabel), labelpos: 'c', minlen: 1, weight: 2 }, `t_${kid}`);
    }
  }
  const crossIds: string[] = [];
  if (withCrossLinks) {
    for (const link of doc.crossLinks) {
      if (!tree.idSet.has(link.fromNodeId) || !tree.idSet.has(link.toNodeId)) continue;
      g.setEdge(link.fromNodeId, link.toNodeId, { ...labelBox(link.label), labelpos: 'c', minlen: 1, weight: 1 }, `x_${link.id}`);
      crossIds.push(link.id);
    }
  }
  runDagreLayout(g);

  const boxes = new Map<string, MindmapBox>();
  for (const id of tree.ids) {
    const n = g.node(id) as { x?: number; y?: number; width: number; height: number };
    const size = tree.sizes.get(id)!;
    boxes.set(id, {
      x: (n.x ?? 0) - size.width / 2,
      y: (n.y ?? 0) - size.height / 2,
      width: size.width,
      height: size.height,
    });
  }

  const edges = treeEdges(doc, tree, 'flow', () => ({ sourceSide: 'bottom', targetSide: 'top' }), withCrossLinks);
  for (const edge of edges) {
    const label = g.edge({ v: edge.source, w: edge.target, name: `t_${edge.target}` }) as { x?: number; y?: number } | undefined;
    if (edge.label && label && typeof label.x === 'number' && typeof label.y === 'number') {
      edge.labelPos = { x: label.x, y: label.y };
    }
  }

  if (withCrossLinks) {
    const linkById = new Map(doc.crossLinks.map((l) => [l.id, l]));
    for (const linkId of crossIds) {
      const link = linkById.get(linkId)!;
      const routed = g.edge({ v: link.fromNodeId, w: link.toNodeId, name: `x_${link.id}` }) as
        | { points?: MindmapPoint[]; x?: number; y?: number }
        | undefined;
      const a = boxes.get(link.fromNodeId)!;
      const b = boxes.get(link.toNodeId)!;
      const interior = (routed?.points ?? []).slice(1, -1).map((p) => ({ x: p.x, y: p.y }));
      const toward = interior[0] ?? { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      const from = interior[interior.length - 1] ?? { x: a.x + a.width / 2, y: a.y + a.height / 2 };
      edges.push({
        id: `x_${link.id}`,
        source: link.fromNodeId,
        target: link.toNodeId,
        kind: 'cross',
        primary: false,
        sourceSide: sideToward(a, toward),
        targetSide: sideToward(b, from),
        colorKey: tree.colors.get(link.fromNodeId) ?? 'neutral',
        arrow: true,
        dashed: link.style !== 'solid',
        ...(link.label ? { label: link.label } : {}),
        ...(interior.length > 0 ? { points: interior } : {}),
        ...(link.label && typeof routed?.x === 'number' && typeof routed?.y === 'number'
          ? { labelPos: { x: routed.x, y: routed.y } }
          : {}),
      });
    }
  }
  return { boxes, edges };
}

const TIMELINE_STEM = 48;
const TIMELINE_INDENT = 20;
const TIMELINE_ITEM_GAP = 22;
const TIMELINE_ROOT_GAP = 64;

function layoutTimeline(doc: MindmapDocument, tree: VisibleTree, orientation: 'horizontal' | 'vertical') {
  const boxes = new Map<string, MindmapBox>();
  const edges: MindmapLayoutEdge[] = [];
  const rootSize = tree.sizes.get(doc.rootId)!;
  const milestones = tree.kids.get(doc.rootId) ?? [];

  const columnOf = (milestoneId: string) => {
    const items: Array<{ id: string; rel: number }> = [];
    const stack: Array<{ id: string; rel: number }> = [{ id: milestoneId, rel: 0 }];
    while (stack.length > 0) {
      const item = stack.pop()!;
      items.push(item);
      const kids = tree.kids.get(item.id) ?? [];
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push({ id: kids[i]!, rel: item.rel + 1 });
    }
    return items;
  };

  if (orientation === 'vertical') {
    boxes.set(doc.rootId, { x: -rootSize.width / 2, y: -rootSize.height - TIMELINE_ROOT_GAP, ...rootSize });
    let cursor = 0;
    let railFrom: MindmapPoint = { x: 0, y: -TIMELINE_ROOT_GAP };
    milestones.forEach((mid, i) => {
      const items = columnOf(mid);
      let dot: MindmapPoint = { x: 0, y: cursor };
      items.forEach((item, j) => {
        const size = tree.sizes.get(item.id)!;
        boxes.set(item.id, { x: TIMELINE_STEM + item.rel * TIMELINE_INDENT, y: cursor, ...size });
        if (j === 0) dot = { x: 0, y: cursor + size.height / 2 };
        cursor += size.height + TIMELINE_ITEM_GAP;
      });
      cursor += 18;
      edges.push({
        id: `e_${doc.rootId}_${mid}`,
        source: doc.rootId,
        target: mid,
        kind: 'spine',
        primary: true,
        sourceSide: 'bottom',
        targetSide: 'left',
        colorKey: tree.colors.get(mid) ?? 'neutral',
        arrow: false,
        dashed: false,
        spine: {
          railFrom,
          dot,
          ...(i === milestones.length - 1 ? { tailTo: { x: 0, y: dot.y + 28 } } : {}),
        },
      });
      railFrom = dot;
    });
  } else {
    boxes.set(doc.rootId, {
      x: -rootSize.width - TIMELINE_ROOT_GAP,
      y: -rootSize.height / 2,
      ...rootSize,
    });
    const colX: number[] = [];
    const colW: number[] = [];
    const cardW: number[] = [];
    let railFrom: MindmapPoint = { x: -TIMELINE_ROOT_GAP, y: 0 };
    milestones.forEach((mid, i) => {
      const items = columnOf(mid);
      const width = items.reduce((w, item) => Math.max(w, item.rel * TIMELINE_INDENT + tree.sizes.get(item.id)!.width), 0);
      const firstW = tree.sizes.get(mid)!.width;
      let x = 0;
      if (i >= 1) x = Math.max(x, colX[i - 1]! + Math.max(88, cardW[i - 1]! * 0.65));
      if (i >= 2) x = Math.max(x, colX[i - 2]! + colW[i - 2]! + 44);
      colX.push(x);
      colW.push(width);
      cardW.push(firstW);
      const up = i % 2 === 0;
      let edgeY = up ? -TIMELINE_STEM : TIMELINE_STEM;
      items.forEach((item) => {
        const size = tree.sizes.get(item.id)!;
        const y = up ? edgeY - size.height : edgeY;
        boxes.set(item.id, { x: x + item.rel * TIMELINE_INDENT, y, ...size });
        edgeY = up ? y - TIMELINE_ITEM_GAP : y + size.height + TIMELINE_ITEM_GAP;
      });
      const dot = { x: x + firstW / 2, y: 0 };
      edges.push({
        id: `e_${doc.rootId}_${mid}`,
        source: doc.rootId,
        target: mid,
        kind: 'spine',
        primary: true,
        sourceSide: 'right',
        targetSide: up ? 'bottom' : 'top',
        colorKey: tree.colors.get(mid) ?? 'neutral',
        arrow: false,
        dashed: false,
        spine: {
          railFrom,
          dot,
          ...(i === milestones.length - 1 ? { tailTo: { x: dot.x + 32, y: 0 } } : {}),
        },
      });
      railFrom = dot;
    });
  }

  for (const id of tree.ids) {
    if (id === doc.rootId) continue;
    for (const kid of tree.kids.get(id) ?? []) {
      const label = doc.nodes[kid]?.edgeLabel;
      edges.push({
        id: `e_${id}_${kid}`,
        source: id,
        target: kid,
        kind: 'bracket',
        primary: false,
        sourceSide: 'left',
        targetSide: 'left',
        colorKey: tree.colors.get(kid) ?? 'neutral',
        arrow: false,
        dashed: false,
        ...(label ? { label } : {}),
      });
    }
  }
  return { boxes, edges };
}

function computeBounds(boxes: ReadonlyMap<string, MindmapBox>, edges: readonly MindmapLayoutEdge[]): MindmapBox {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const include = (x: number, y: number) => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };
  for (const b of boxes.values()) {
    include(b.x, b.y);
    include(b.x + b.width, b.y + b.height);
  }
  for (const e of edges) {
    if (e.spine?.tailTo) include(e.spine.tailTo.x, e.spine.tailTo.y);
    for (const p of e.points ?? []) include(p.x, p.y);
    if (e.labelPos) include(e.labelPos.x, e.labelPos.y);
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Deterministic post-layout safety pass: guarantees at least `minGap` px clearance
 * between every pair of bounding boxes along the layout's primary spread axis.
 */
function resolveBoxOverlaps(
  boxes: Map<string, MindmapBox>,
  layout: MindmapLayout,
  minGap = 16,
): void {
  const entries = [...boxes.entries()];
  if (entries.length < 2) return;
  const horizontalPrimary = layout === 'org-chart' || layout === 'flowchart';
  entries.sort(([, a], [, b]) =>
    horizontalPrimary ? a.y - b.y || a.x - b.x : a.x - b.x || a.y - b.y,
  );
  for (let pass = 0; pass < 8; pass += 1) {
    let moved = false;
    for (let i = 0; i < entries.length; i += 1) {
      const a = entries[i]![1];
      for (let j = i + 1; j < entries.length; j += 1) {
        const b = entries[j]![1];
        const ox = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) + minGap;
        const oy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) + minGap;
        if (ox <= 0 || oy <= 0) continue;
        moved = true;
        if (horizontalPrimary || (layout === 'timeline' && ox < oy)) {
          if (b.x >= a.x) b.x += ox;
          else a.x += ox;
        } else {
          if (b.y >= a.y) b.y += oy;
          else a.y += oy;
        }
      }
    }
    if (!moved) break;
  }
}

export function computeMindmapLayout(
  doc: MindmapDocument,
  layout: MindmapLayout = doc.layout,
  options: MindmapLayoutOptions = {},
): MindmapLayoutResult {
  const index = buildMindmapChildrenIndex(doc);
  const tree = buildVisibleTree(doc, layout, index, options.sizes);
  if (tree.ids.length === 0) {
    return { layout, boxes: new Map(), depths: new Map(), edges: [], bounds: { x: 0, y: 0, width: 0, height: 0 } };
  }
  let result: { boxes: Map<string, MindmapBox>; edges: MindmapLayoutEdge[] };
  switch (layout) {
    case 'logic-tree':
      result = layoutBilateral(doc, tree, false);
      break;
    case 'org-chart':
      result = layoutWithDagre(doc, tree, false);
      break;
    case 'flowchart':
      result = layoutWithDagre(doc, tree, true);
      break;
    case 'timeline':
      result = layoutTimeline(doc, tree, options.timelineOrientation ?? 'horizontal');
      break;
    default:
      result = layoutBilateral(doc, tree, true);
      break;
  }
  resolveBoxOverlaps(result.boxes, layout, 16);
  if (layout === 'timeline') {
    for (const edge of result.edges) {
      if (edge.kind !== 'spine' || !edge.spine) continue;
      const box = result.boxes.get(edge.target);
      if (!box) continue;
      if (options.timelineOrientation === 'vertical') {
        edge.spine.dot = { x: 0, y: box.y + box.height / 2 };
      } else {
        edge.spine.dot = { x: box.x + box.width / 2, y: 0 };
      }
    }
  }
  if (layout !== 'flowchart') {
    result.edges.push(...crossLinkEdges(doc, tree, result.boxes));
  }
  return {
    layout,
    boxes: result.boxes,
    depths: tree.depths,
    edges: result.edges,
    bounds: computeBounds(result.boxes, result.edges),
  };
}

/** Returns every pair of boxes whose rectangles intersect (touching edges allowed). */
export function findMindmapBoxOverlaps(
  boxes: ReadonlyMap<string, MindmapBox>,
  minGap = 0,
): Array<[string, string]> {
  const entries = [...boxes.entries()];
  const out: Array<[string, string]> = [];
  for (let i = 0; i < entries.length; i += 1) {
    const [idA, a] = entries[i]!;
    for (let j = i + 1; j < entries.length; j += 1) {
      const [idB, b] = entries[j]!;
      const separated =
        a.x + a.width + minGap <= b.x ||
        b.x + b.width + minGap <= a.x ||
        a.y + a.height + minGap <= b.y ||
        b.y + b.height + minGap <= a.y;
      if (!separated) out.push([idA, idB]);
    }
  }
  return out;
}
