import {
  buildMindmapChildrenIndex,
  countMindmapDescendants,
} from './mindmapDocument';
import {
  buildMindmapEdgeDrawing,
  getMindmapHandlePoint,
  getMindmapNodeChrome,
  MINDMAP_FOOTER_HEIGHT,
  MINDMAP_TIME_LABEL_HEIGHT,
  wrapMindmapLabel,
  type MindmapBox,
  type MindmapLayoutResult,
} from './mindmapLayout';
import {
  resolveMindmapConnectorColor,
  resolveMindmapNodePaint,
  type MindmapTheme,
} from './mindmapTheme';
import { validateSvgVisualMarkup } from './noteFormatting';
import type { MindmapDocument, MindmapNode } from './studioArtifactTypes';

/**
 * Pure-TS, zero-`<foreignObject>` Mindmap exporters:
 * - Standalone vector SVG (rect/path/text/tspan only) that renders identically in
 *   Chromium, Firefox, Safari, iOS/macOS WKWebView, and Android WebView, and that
 *   validates through `validateSvgVisualMarkup` for "Insert into Lecture Notes".
 * - 2x Retina PNG rasterized from that exact SVG.
 * - Indented outline text (`.md`).
 *
 * Every label, note, edge caption, and `<title>` is XML-escaped; every color is
 * checked against a strict `#rrggbb` allowlist; attribute values are numeric or
 * fixed literals, never raw user text.
 */

const XML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** XML-escapes text and drops characters that are illegal in XML 1.0. Linear time. */
export function escapeMindmapXml(text: string): string {
  let out = '';
  for (const ch of String(text)) {
    const code = ch.codePointAt(0) ?? 0;
    const legal =
      code === 0x9 ||
      code === 0xa ||
      code === 0xd ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff);
    if (!legal) continue;
    out += XML_ESCAPES[ch] ?? ch;
  }
  return out;
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/** Strict color allowlist: only `#rrggbb` passes; anything else falls back. */
export function safeMindmapSvgColor(value: unknown, fallback = '#64748b'): string {
  if (typeof value === 'string' && HEX_COLOR_RE.test(value)) return value.toLowerCase();
  return HEX_COLOR_RE.test(fallback) ? fallback.toLowerCase() : '#64748b';
}

function num(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

export function formatMindmapTimestamp(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (v: number) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Plain-text label for vector export: strips inline math delimiters + emphasis. */
export function plainMindmapLabel(label: string): string {
  return label.replaceAll('$', '').replaceAll('**', '').replaceAll('==', '').replaceAll('`', '');
}

export interface MindmapSvgExportOptions {
  title?: string;
  padding?: number;
  includeBackground?: boolean;
}

export interface MindmapSvgExport {
  svg: string;
  width: number;
  height: number;
}

function decisionPolygon(box: MindmapBox, inset: number): string {
  const { x, y, width: w, height: h } = box;
  const c = Math.min(inset, w / 4, h / 2);
  return `${num(x + c)},${num(y)} ${num(x + w - c)},${num(y)} ${num(x + w)},${num(y + h / 2)} ${num(x + w - c)},${num(y + h)} ${num(x + c)},${num(y + h)} ${num(x)},${num(y + h / 2)}`;
}

function renderNodeSvg(
  node: MindmapNode,
  box: MindmapBox,
  depth: number,
  theme: MindmapTheme,
  layoutResult: MindmapLayoutResult,
  hiddenCount: number,
  colorKey: Parameters<typeof resolveMindmapNodePaint>[2],
): string {
  const paint = resolveMindmapNodePaint(theme, depth, colorKey);
  const fill = safeMindmapSvgColor(paint.fill);
  const ink = safeMindmapSvgColor(paint.ink);
  const stroke = safeMindmapSvgColor(paint.stroke);
  const accent = safeMindmapSvgColor(paint.accent);
  const layout = layoutResult.layout;
  const { metrics, padX, extraWidth } = getMindmapNodeChrome(node, depth, layout);
  const isRoot = depth === 0;
  const isDecision = layout === 'flowchart' && node.nodeKind === 'decision';
  const roundedCapsule = isRoot && (layout === 'radial' || layout === 'logic-tree');
  let radius = 9;
  if (roundedCapsule) radius = box.height / 2;
  else if (isRoot) radius = 14;
  else if (depth === 1) radius = 12;
  const parts: string[] = ['<g>'];

  if (isDecision) {
    parts.push(
      `<polygon points="${decisionPolygon(box, 16)}" fill="${fill}" stroke="${accent}" stroke-width="1.5" stroke-linejoin="round"/>`,
    );
  } else {
    let strokeWidth = 1;
    if (isRoot) strokeWidth = 0;
    else if (depth === 1 && theme.l1Accent === 'border') strokeWidth = 1.5;
    const borderColor = depth === 1 && theme.l1Accent === 'border' ? accent : stroke;
    const strokeAttr = strokeWidth > 0 ? ` stroke="${borderColor}" stroke-width="${num(strokeWidth)}"` : '';
    parts.push(
      `<rect x="${num(box.x)}" y="${num(box.y)}" width="${num(box.width)}" height="${num(box.height)}" rx="${num(radius)}" ry="${num(radius)}" fill="${fill}"${strokeAttr}/>`,
    );
    if (depth === 1 && theme.l1Accent === 'spine') {
      parts.push(
        `<rect x="${num(box.x)}" y="${num(box.y + 6)}" width="3.5" height="${num(Math.max(4, box.height - 12))}" rx="1.75" fill="${accent}"/>`,
      );
    }
    if (depth === 1 && theme.l1Accent === 'top-rule') {
      parts.push(
        `<rect x="${num(box.x + 1)}" y="${num(box.y)}" width="${num(Math.max(4, box.width - 2))}" height="3" rx="1.5" fill="${accent}"/>`,
      );
    }
  }

  let cursorY = box.y + metrics.padY;
  if (node.timeLabel && (layout === 'timeline' || depth === 1)) {
    parts.push(
      `<text x="${num(isRoot ? box.x + box.width / 2 : box.x + padX)}" y="${num(cursorY + 11)}" font-family="${escapeMindmapXml(theme.fontFamily)}" font-size="11" font-weight="600" fill="${safeMindmapSvgColor(theme.secondaryInk)}"${
        isRoot ? ' text-anchor="middle"' : ''
      }>${escapeMindmapXml(node.timeLabel)}</text>`,
    );
    cursorY += MINDMAP_TIME_LABEL_HEIGHT;
  }

  const maxText = Math.max(24, box.width - padX * 2 - extraWidth);
  const lines = wrapMindmapLabel(plainMindmapLabel(node.label), maxText, metrics.fontSize);
  const centered = isRoot || isDecision;
  const textX = centered ? box.x + box.width / 2 : box.x + padX;
  const baseline = cursorY + metrics.lineHeight * 0.74;
  const tspans = lines
    .map(
      (line, i) =>
        `<tspan x="${num(textX)}" y="${num(baseline + i * metrics.lineHeight)}">${escapeMindmapXml(line)}</tspan>`,
    )
    .join('');
  parts.push(
    `<text font-family="${escapeMindmapXml(theme.fontFamily)}" font-size="${metrics.fontSize}" font-weight="${metrics.fontWeight}" fill="${ink}"${
      centered ? ' text-anchor="middle"' : ''
    }>${tspans}</text>`,
  );

  if (node.note) {
    parts.push(
      `<circle cx="${num(box.x + box.width - padX + 2)}" cy="${num(cursorY + metrics.lineHeight / 2)}" r="2.5" fill="${safeMindmapSvgColor(isRoot ? ink : theme.secondaryInk)}"/>`,
    );
  }

  if (typeof node.sourceRef?.audioStartMs === 'number') {
    const label = formatMindmapTimestamp(node.sourceRef.audioStartMs);
    const pillW = label.length * 6.6 + 14;
    const pillX = centered ? box.x + box.width / 2 - pillW / 2 : box.x + padX;
    const pillY = box.y + box.height - metrics.padY - MINDMAP_FOOTER_HEIGHT + 5;
    parts.push(
      `<rect x="${num(pillX)}" y="${num(pillY)}" width="${num(pillW)}" height="18" rx="9" ry="9" fill="${safeMindmapSvgColor(isRoot ? theme.rootInk : theme.pillFill)}" fill-opacity="${isRoot ? '0.16' : '1'}"/>`,
      `<text x="${num(pillX + pillW / 2)}" y="${num(pillY + 12.5)}" text-anchor="middle" font-family="JetBrains Mono, Menlo, Consolas, monospace" font-size="11" font-weight="500" fill="${safeMindmapSvgColor(isRoot ? theme.rootInk : theme.pillInk)}">${escapeMindmapXml(label)}</text>`,
    );
  }

  if (hiddenCount > 0) {
    const sideRight = (() => {
      const edge = layoutResult.edges.find((e) => e.source === node.id) ?? null;
      if (edge) return edge.sourceSide !== 'left';
      const incoming = layoutResult.edges.find((e) => e.target === node.id);
      return incoming ? incoming.targetSide !== 'right' : true;
    })();
    const badge = `+${hiddenCount}`;
    const bw = badge.length * 7 + 14;
    const bx = sideRight ? box.x + box.width + 6 : box.x - bw - 6;
    const by = box.y + box.height / 2 - 10;
    parts.push(
      `<rect x="${num(bx)}" y="${num(by)}" width="${num(bw)}" height="20" rx="10" ry="10" fill="${safeMindmapSvgColor(theme.canvas)}" stroke="${accent}" stroke-width="1.25"/>`,
      `<text x="${num(bx + bw / 2)}" y="${num(by + 14)}" text-anchor="middle" font-family="${escapeMindmapXml(theme.fontFamily)}" font-size="11" font-weight="600" fill="${safeMindmapSvgColor(theme.secondaryInk)}">${escapeMindmapXml(badge)}</text>`,
    );
  }

  parts.push('</g>');
  return parts.join('');
}

/**
 * Serializes the measured layout into a standalone, self-contained `<svg>` with
 * zero `<foreignObject>`, zero `<script>`, zero event handlers, and zero URIs.
 */
export function buildMindmapSvg(
  doc: MindmapDocument,
  layoutResult: MindmapLayoutResult,
  theme: MindmapTheme,
  options: MindmapSvgExportOptions = {},
): MindmapSvgExport {
  const padding = options.padding ?? 32;
  const index = buildMindmapChildrenIndex(doc);
  const { bounds } = layoutResult;
  // Leave room for "+N" badges that sit just outside collapsed nodes.
  const width = Math.max(1, Math.ceil(bounds.width + padding * 2 + 48));
  const height = Math.max(1, Math.ceil(bounds.height + padding * 2));
  const tx = padding + 24 - bounds.x;
  const ty = padding - bounds.y;
  const title = escapeMindmapXml(options.title ?? doc.title);
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">`,
    `<title>${title}</title>`,
  ];
  if (options.includeBackground !== false) {
    parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${safeMindmapSvgColor(theme.canvas, '#ffffff')}"/>`);
  }
  parts.push(`<g transform="translate(${num(tx)} ${num(ty)})">`);

  // Connectors first so nodes sit on top.
  for (const edge of layoutResult.edges) {
    const a = layoutResult.boxes.get(edge.source);
    const b = layoutResult.boxes.get(edge.target);
    if (!a || !b) continue;
    const s = getMindmapHandlePoint(a, edge.sourceSide);
    const t = getMindmapHandlePoint(b, edge.targetSide);
    const drawing = buildMindmapEdgeDrawing(edge, s, t, theme.edgeStyle);
    const color = safeMindmapSvgColor(
      edge.kind === 'spine' ? theme.connector : resolveMindmapConnectorColor(theme, edge.colorKey),
      theme.connector,
    );
    if (drawing.fillPath) {
      parts.push(`<path d="${drawing.fillPath}" fill="${color}" fill-opacity="${edge.primary ? '0.92' : '0.85'}"/>`);
    }
    if (drawing.strokePath) {
      parts.push(
        `<path d="${drawing.strokePath}" fill="none" stroke="${color}" stroke-width="${num(drawing.strokeWidth)}" stroke-linecap="round" stroke-linejoin="round"${
          edge.dashed ? ' stroke-dasharray="6 5"' : ''
        }/>`,
      );
    }
    if (drawing.arrowPath) {
      parts.push(`<path d="${drawing.arrowPath}" fill="${color}"/>`);
    }
    if (drawing.dot) {
      const dotColor = safeMindmapSvgColor(resolveMindmapConnectorColor(theme, edge.colorKey), theme.connector);
      parts.push(
        `<circle cx="${num(drawing.dot.x)}" cy="${num(drawing.dot.y)}" r="5" fill="${dotColor}" stroke="${safeMindmapSvgColor(theme.canvas, '#ffffff')}" stroke-width="2"/>`,
      );
    }
    if (edge.label) {
      const label = escapeMindmapXml(plainMindmapLabel(edge.label));
      const lw = Math.max(28, edge.label.length * 6.8 + 16);
      parts.push(
        `<rect x="${num(drawing.labelX - lw / 2)}" y="${num(drawing.labelY - 11)}" width="${num(lw)}" height="22" rx="11" ry="11" fill="${safeMindmapSvgColor(theme.canvas, '#ffffff')}" stroke="${color}" stroke-width="1"/>`,
        `<text x="${num(drawing.labelX)}" y="${num(drawing.labelY + 4)}" text-anchor="middle" font-family="${escapeMindmapXml(theme.fontFamily)}" font-size="11.5" font-weight="600" fill="${safeMindmapSvgColor(theme.secondaryInk)}">${label}</text>`,
      );
    }
  }

  for (const [id, box] of layoutResult.boxes) {
    const node = doc.nodes[id];
    if (!node) continue;
    const depth = layoutResult.depths.get(id) ?? 0;
    const hidden = node.collapsed ? countMindmapDescendants(doc, id, index) : 0;
    const edge = layoutResult.edges.find((e) => e.target === id);
    const colorKey = edge?.colorKey ?? 'neutral';
    parts.push(renderNodeSvg(node, box, depth, theme, layoutResult, hidden, colorKey));
  }

  parts.push('</g></svg>');
  return { svg: parts.join(''), width, height };
}

const UNSAFE_ELEMENTS: ReadonlySet<string> = new Set([
  'foreignobject',
  'script',
  'image',
  'iframe',
  'style',
  'a',
  'use',
]);

function isTagSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f';
}

/** Linear attribute scanner for one start tag body (no regex backtracking). */
function findUnsafeAttribute(tagBody: string): string | null {
  let i = 0;
  while (i < tagBody.length) {
    while (i < tagBody.length && (isTagSpace(tagBody[i]) || tagBody[i] === '/')) i += 1;
    const nameStart = i;
    while (i < tagBody.length && !isTagSpace(tagBody[i]) && tagBody[i] !== '=' && tagBody[i] !== '/') i += 1;
    const name = tagBody.slice(nameStart, i).toLowerCase();
    while (i < tagBody.length && isTagSpace(tagBody[i])) i += 1;
    let value = '';
    if (tagBody[i] === '=') {
      i += 1;
      while (i < tagBody.length && isTagSpace(tagBody[i])) i += 1;
      const quote = tagBody[i];
      if (quote === '"' || quote === "'") {
        const close = tagBody.indexOf(quote, i + 1);
        const end = close < 0 ? tagBody.length : close;
        value = tagBody.slice(i + 1, end);
        i = end + 1;
      } else {
        const start = i;
        while (i < tagBody.length && !isTagSpace(tagBody[i])) i += 1;
        value = tagBody.slice(start, i);
      }
    }
    if (!name) continue;
    if (name.startsWith('on')) return `event handler attribute "${name}"`;
    if (name.includes('href')) return `link attribute "${name}"`;
    const lowered = value.toLowerCase();
    if (lowered.includes('javascript:') || lowered.includes('data:') || lowered.includes('url(')) {
      return `unsafe value in "${name}"`;
    }
  }
  return null;
}

/** Scans every tag (text content is always escaped, so `<` only opens tags). */
function findUnsafeMarkup(svg: string): string | null {
  let i = 0;
  for (;;) {
    const lt = svg.indexOf('<', i);
    if (lt < 0) return null;
    const gt = svg.indexOf('>', lt + 1);
    if (gt < 0) return 'unterminated tag';
    const body = svg.slice(lt + 1, gt);
    i = gt + 1;
    const first = body[0];
    if (first === '/' ) continue;
    if (first === '!' || first === '?') return 'unexpected declaration';
    let nameEnd = 0;
    while (nameEnd < body.length && !isTagSpace(body[nameEnd]) && body[nameEnd] !== '/') nameEnd += 1;
    const name = body.slice(0, nameEnd).toLowerCase();
    if (UNSAFE_ELEMENTS.has(name)) return `element <${name}>`;
    const unsafeAttr = findUnsafeAttribute(body.slice(nameEnd));
    if (unsafeAttr) return unsafeAttr;
  }
}

/** Defense-in-depth audit for exported markup (must always be clean). */
export function auditMindmapSvg(svg: string): { ok: true } | { ok: false; reason: string } {
  const unsafe = findUnsafeMarkup(svg);
  if (unsafe) return { ok: false, reason: `Unsafe markup: ${unsafe}` };
  const validated = validateSvgVisualMarkup(svg);
  if (!validated.ok) return { ok: false, reason: validated.error };
  return { ok: true };
}

/** Code-block payload for inserting the vector map into lecture notes (`codeLang: 'svg'`). */
export function buildMindmapNoteVisual(svgExport: MindmapSvgExport): { codeLang: 'svg'; contentMd: string } | null {
  const audit = auditMindmapSvg(svgExport.svg);
  if (!audit.ok) return null;
  return { codeLang: 'svg', contentMd: svgExport.svg };
}

export interface MindmapOutlineOptions {
  includeTimestamps?: boolean;
  includeNotes?: boolean;
}

/** Indented outline text: `# Root` then nested `- ` bullets (collapsed branches included). */
export function serializeMindmapOutline(doc: MindmapDocument, options: MindmapOutlineOptions = {}): string {
  const includeTimestamps = options.includeTimestamps !== false;
  const includeNotes = options.includeNotes !== false;
  const index = buildMindmapChildrenIndex(doc);
  const root = doc.nodes[doc.rootId];
  if (!root) return '';
  const lines: string[] = [`# ${root.label}`];
  if (includeNotes && root.note) lines.push('', root.note);
  lines.push('');
  const walk = (id: string, depth: number) => {
    for (const kid of index.get(id) ?? []) {
      const indent = '  '.repeat(depth);
      const ts =
        includeTimestamps && typeof kid.sourceRef?.audioStartMs === 'number'
          ? ` [${formatMindmapTimestamp(kid.sourceRef.audioStartMs)}]`
          : '';
      const time = kid.timeLabel ? `${kid.timeLabel}: ` : '';
      lines.push(`${indent}- ${time}${kid.label}${ts}`);
      if (includeNotes && kid.note) lines.push(`${indent}  _${kid.note}_`);
      walk(kid.id, depth + 1);
    }
  };
  walk(doc.rootId, 0);
  if (doc.crossLinks.length > 0) {
    lines.push('');
    for (const link of doc.crossLinks) {
      const from = doc.nodes[link.fromNodeId]?.label;
      const to = doc.nodes[link.toNodeId]?.label;
      if (from && to) lines.push(`- ${from} -> ${to}${link.label ? ` (${link.label})` : ''}`);
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** Filesystem-safe export name preserving Vietnamese letters. */
export function buildMindmapFileName(title: string, extension: 'svg' | 'png' | 'md'): string {
  let base = '';
  let lastDash = false;
  for (const ch of title.normalize('NFC')) {
    const code = ch.codePointAt(0) ?? 0;
    const forbidden = code < 32 || '<>:"/\\|?*'.includes(ch);
    if (forbidden || ch === ' ' || ch === '\t') {
      if (!lastDash && base.length > 0) {
        base += '-';
        lastDash = true;
      }
      continue;
    }
    base += ch;
    lastDash = false;
    if (base.length >= 80) break;
  }
  while (base.endsWith('-') || base.endsWith('.')) base = base.slice(0, -1);
  return `${base || 'mindmap'}.${extension}`;
}

const MAX_CANVAS_SIDE = 8192;

/** Rasterizes the pure SVG at 2x (Retina) via an offscreen canvas. Browser-only. */
export async function rasterizeMindmapSvgToPng(svgExport: MindmapSvgExport, scale = 2): Promise<Blob> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    throw new Error('Image export is unavailable in this environment.');
  }
  const effectiveScale = Math.max(
    0.25,
    Math.min(scale, MAX_CANVAS_SIDE / svgExport.width, MAX_CANVAS_SIDE / svgExport.height),
  );
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgExport.svg)}`;
  const image = new Image();
  image.decoding = 'async';
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('Could not render the image.'));
    image.src = url;
  });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(svgExport.width * effectiveScale);
  canvas.height = Math.ceil(svgExport.height * effectiveScale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not render the image.');
  ctx.scale(effectiveScale, effectiveScale);
  ctx.drawImage(image, 0, 0, svgExport.width, svgExport.height);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not render the image.'))), 'image/png');
  });
}
