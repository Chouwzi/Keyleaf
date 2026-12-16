import type { AppTheme } from '../../bridge-client/types';

export type SvgSanitizeResult =
  | { ok: true; svgHtml: string; title: string | null }
  | { ok: false; error: string };

const ALLOWED_ELEMENTS: ReadonlyMap<string, string> = new Map([
  ['svg', 'svg'],
  ['g', 'g'],
  ['defs', 'defs'],
  ['title', 'title'],
  ['desc', 'desc'],
  ['path', 'path'],
  ['rect', 'rect'],
  ['circle', 'circle'],
  ['ellipse', 'ellipse'],
  ['line', 'line'],
  ['polyline', 'polyline'],
  ['polygon', 'polygon'],
  ['text', 'text'],
  ['tspan', 'tspan'],
  ['marker', 'marker'],
  ['lineargradient', 'linearGradient'],
  ['radialgradient', 'radialGradient'],
  ['stop', 'stop'],
  ['clippath', 'clipPath'],
  ['pattern', 'pattern'],
  ['mask', 'mask'],
  ['symbol', 'symbol'],
  ['use', 'use'],
]);

const TEXT_CONTAINER_ELEMENTS: ReadonlySet<string> = new Set([
  'title',
  'desc',
  'text',
  'tspan',
]);

const DRAWABLE_ELEMENTS: ReadonlySet<string> = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'use',
]);

const NON_VISUAL_CONTAINER_ELEMENTS: ReadonlySet<string> = new Set([
  'defs',
  'marker',
  'clippath',
  'mask',
  'pattern',
  'symbol',
  'lineargradient',
  'radialgradient',
]);

const METADATA_OR_DEFS_ELEMENTS: ReadonlySet<string> = new Set([
  'title',
  'desc',
  'defs',
]);

const ALLOWED_ATTRIBUTES: ReadonlyMap<string, string> = new Map([
  ['id', 'id'],
  ['style', 'style'],
  ['role', 'role'],
  ['viewbox', 'viewBox'],
  ['preserveaspectratio', 'preserveAspectRatio'],
  ['width', 'width'],
  ['height', 'height'],
  ['x', 'x'],
  ['y', 'y'],
  ['x1', 'x1'],
  ['y1', 'y1'],
  ['x2', 'x2'],
  ['y2', 'y2'],
  ['cx', 'cx'],
  ['cy', 'cy'],
  ['r', 'r'],
  ['rx', 'rx'],
  ['ry', 'ry'],
  ['fx', 'fx'],
  ['fy', 'fy'],
  ['fr', 'fr'],
  ['d', 'd'],
  ['points', 'points'],
  ['pathlength', 'pathLength'],
  ['transform', 'transform'],
  ['transform-origin', 'transform-origin'],
  ['fill', 'fill'],
  ['fill-opacity', 'fill-opacity'],
  ['fill-rule', 'fill-rule'],
  ['stroke', 'stroke'],
  ['stroke-width', 'stroke-width'],
  ['stroke-opacity', 'stroke-opacity'],
  ['stroke-linecap', 'stroke-linecap'],
  ['stroke-linejoin', 'stroke-linejoin'],
  ['stroke-dasharray', 'stroke-dasharray'],
  ['stroke-dashoffset', 'stroke-dashoffset'],
  ['stroke-miterlimit', 'stroke-miterlimit'],
  ['opacity', 'opacity'],
  ['color', 'color'],
  ['font-family', 'font-family'],
  ['font-size', 'font-size'],
  ['font-weight', 'font-weight'],
  ['font-style', 'font-style'],
  ['font-variant', 'font-variant'],
  ['text-anchor', 'text-anchor'],
  ['text-decoration', 'text-decoration'],
  ['dominant-baseline', 'dominant-baseline'],
  ['alignment-baseline', 'alignment-baseline'],
  ['baseline-shift', 'baseline-shift'],
  ['letter-spacing', 'letter-spacing'],
  ['word-spacing', 'word-spacing'],
  ['dx', 'dx'],
  ['dy', 'dy'],
  ['rotate', 'rotate'],
  ['textlength', 'textLength'],
  ['lengthadjust', 'lengthAdjust'],
  ['offset', 'offset'],
  ['stop-color', 'stop-color'],
  ['stop-opacity', 'stop-opacity'],
  ['gradientunits', 'gradientUnits'],
  ['gradienttransform', 'gradientTransform'],
  ['spreadmethod', 'spreadMethod'],
  ['markerwidth', 'markerWidth'],
  ['markerheight', 'markerHeight'],
  ['refx', 'refX'],
  ['refy', 'refY'],
  ['orient', 'orient'],
  ['markerunits', 'markerUnits'],
  ['marker-start', 'marker-start'],
  ['marker-mid', 'marker-mid'],
  ['marker-end', 'marker-end'],
  ['clip-path', 'clip-path'],
  ['clip-rule', 'clip-rule'],
  ['clippathunits', 'clipPathUnits'],
  ['mask', 'mask'],
  ['maskunits', 'maskUnits'],
  ['maskcontentunits', 'maskContentUnits'],
  ['mask-type', 'mask-type'],
  ['patternunits', 'patternUnits'],
  ['patterncontentunits', 'patternContentUnits'],
  ['patterntransform', 'patternTransform'],
  ['vector-effect', 'vector-effect'],
  ['paint-order', 'paint-order'],
  ['shape-rendering', 'shape-rendering'],
  ['text-rendering', 'text-rendering'],
  ['image-rendering', 'image-rendering'],
  ['color-interpolation', 'color-interpolation'],
  ['color-interpolation-filters', 'color-interpolation-filters'],
  ['visibility', 'visibility'],
  ['display', 'display'],
  ['overflow', 'overflow'],
  ['direction', 'direction'],
  ['unicode-bidi', 'unicode-bidi'],
  ['writing-mode', 'writing-mode'],
  ['white-space', 'white-space'],
  ['aria-label', 'aria-label'],
  ['aria-labelledby', 'aria-labelledby'],
  ['aria-describedby', 'aria-describedby'],
  ['aria-hidden', 'aria-hidden'],
  ['href', 'href'],
  ['xlink:href', 'xlink:href'],
]);

const URL_REFERENCE_ATTRIBUTES: ReadonlySet<string> = new Set([
  'fill',
  'stroke',
  'marker-start',
  'marker-mid',
  'marker-end',
  'clip-path',
  'mask',
]);

const COLOR_NORMALIZE_ATTRIBUTES: ReadonlySet<string> = new Set([
  'fill',
  'stroke',
  'color',
]);

const ALLOWED_STYLE_PROPERTIES: ReadonlySet<string> = new Set([
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-miterlimit',
  'opacity',
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-variant',
  'text-anchor',
  'text-decoration',
  'dominant-baseline',
  'alignment-baseline',
  'letter-spacing',
  'word-spacing',
  'stop-color',
  'stop-opacity',
  'paint-order',
  'vector-effect',
  'shape-rendering',
  'text-rendering',
  'visibility',
  'display',
]);

const VALID_ID_RE = /^[A-Za-z_][\w-]*$/;
const INTERNAL_HREF_RE = /^#([A-Za-z_][\w-]*)$/;
const INTERNAL_URL_RE = /^url\(#([A-Za-z_][\w-]*)\)$/;
const UNSAFE_STYLE_RE =
  /(?:url\s*\(|image-set\s*\(|image\s*\(|cross-fade\s*\(|src\s*\(|https?:|@import|expression\s*\(|javascript\s*:|vbscript\s*:|data\s*:|-moz-binding|behavior\s*:|\/\*|\\)/i;
const UNSAFE_ATTR_VALUE_RE = /(?:javascript\s*:|vbscript\s*:|data\s*:|expression\s*\()/i;

const THEME_TOKENS: Record<AppTheme, Readonly<Record<string, string>>> = {
  light: {
    '--bg-canvas': '#ffffff',
    '--bg-sidebar': '#f8fafc',
    '--bg-elevated': '#ffffff',
    '--bg-subtle': '#f1f5f9',
    '--text-primary': '#0f172a',
    '--text-secondary': '#475569',
    '--text-muted': '#64748b',
    '--border-hairline': '#e2e8f0',
    '--border-strong': '#858f9f',
    '--accent': '#2563eb',
    '--accent-hover': '#1d4ed8',
    '--accent-text': '#2563eb',
    '--on-accent': '#ffffff',
    '--accent-soft': '#eff6ff',
    '--record-dot': '#dc2626',
    '--danger': '#dc2626',
    '--danger-text': '#b91c1c',
    '--warning-bg': '#fef3c7',
    '--warning-border': '#d97706',
    '--warning-text': '#92400e',
    '--success': '#10b981',
    '--success-text': '#047857',
    '--callout-def-bg': '#f8fafc',
    '--callout-def-border': '#2563eb',
    '--callout-tip-bg': '#f0fdf4',
    '--callout-tip-border': '#059669',
    '--callout-note-bg': '#f1f5f9',
    '--callout-note-border': '#475569',
    '--highlight-bg': '#dbeafe',
    '--font-sans': 'IBM Plex Sans, Inter, system-ui, sans-serif',
    '--font-mono': 'JetBrains Mono, ui-monospace, monospace',
    '--chart-1': '#2563eb',
    '--chart-2': '#0d9488',
    '--chart-3': '#d97706',
    '--chart-4': '#7c3aed',
    '--chart-5': '#db2777',
    '--chart-6': '#0284c7',
  },
  dark: {
    '--bg-canvas': '#0b0d12',
    '--bg-sidebar': '#10141c',
    '--bg-elevated': '#161920',
    '--bg-subtle': '#1d222d',
    '--text-primary': '#f1f5f9',
    '--text-secondary': '#94a3b8',
    '--text-muted': '#848d9e',
    '--border-hairline': '#232a38',
    '--border-strong': '#646e82',
    '--accent': '#2563eb',
    '--accent-hover': '#3b82f6',
    '--accent-text': '#60a5fa',
    '--on-accent': '#ffffff',
    '--accent-soft': '#172554',
    '--record-dot': '#f87171',
    '--danger': '#dc2626',
    '--danger-text': '#fca5a5',
    '--warning-bg': '#2a2110',
    '--warning-border': '#f59e0b',
    '--warning-text': '#fde68a',
    '--success': '#10b981',
    '--success-text': '#34d399',
    '--callout-def-bg': '#121a29',
    '--callout-def-border': '#60a5fa',
    '--callout-tip-bg': '#0f221b',
    '--callout-tip-border': '#34d399',
    '--callout-note-bg': '#1d222d',
    '--callout-note-border': '#94a3b8',
    '--highlight-bg': '#1e3a8a',
    '--font-sans': 'IBM Plex Sans, Inter, system-ui, sans-serif',
    '--font-mono': 'JetBrains Mono, ui-monospace, monospace',
    '--chart-1': '#60a5fa',
    '--chart-2': '#2dd4bf',
    '--chart-3': '#fbbf24',
    '--chart-4': '#a78bfa',
    '--chart-5': '#f472b6',
    '--chart-6': '#38bdf8',
  },
};

function escapeXmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeXmlAttr(value: string): string {
  return escapeXmlText(value)
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function makeScopePrefix(scopeId: string): string {
  const slug = scopeId
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `vn_${slug || 'svg'}_`;
}

function prefixSvgId(id: string, prefix: string): string {
  if (id.startsWith(prefix)) return id;
  return `${prefix}${id}`;
}

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:svg|xml|html)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i);
  if (fenced?.[1] !== undefined) {
    return fenced[1].trim();
  }
  return trimmed;
}

function extractSvgElementMarkup(raw: string): string | null {
  const stripped = stripMarkdownFences(raw);
  const startMatch = stripped.match(/<svg\b/i);
  if (!startMatch || startMatch.index === undefined) return null;
  const endMatch = /<\/svg\s*>/gi;
  let lastEnd = -1;
  let match: RegExpExecArray | null = endMatch.exec(stripped);
  while (match !== null) {
    lastEnd = match.index + match[0].length;
    match = endMatch.exec(stripped);
  }
  if (lastEnd <= startMatch.index) return null;
  return stripped.slice(startMatch.index, lastEnd);
}

function escapeBareAmpersands(xml: string): string {
  // Normalize common non-XML HTML entity &nbsp; then escape bare & outside valid XML entities
  return xml
    .replace(/&nbsp;/gi, '&#160;')
    .replace(/&(?!(?:#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos);)/g, '&amp;');
}

function ensureXlinkNamespace(svgXml: string): string {
  if (!/\bxlink:[A-Za-z_]/.test(svgXml)) {
    return svgXml;
  }
  const openTagMatch = svgXml.match(/^<svg\b[^>]*>/i);
  if (!openTagMatch || /\bxmlns:xlink\s*=/i.test(openTagMatch[0])) {
    return svgXml;
  }
  return svgXml.replace(/^<svg\b/i, '$& xmlns:xlink="http://www.w3.org/1999/xlink"');
}

/**
 * Strict linear-time well-formedness check for SVG XML so malformed / unclosed
 * tags fail deterministically even in lenient DOMParser environments.
 */
function isWellFormedSvgXml(xml: string): boolean {
  const stack: string[] = [];
  let seenRoot = false;
  let i = 0;
  const n = xml.length;

  while (i < n) {
    const ch = xml[i];
    if (ch !== '<') {
      i += 1;
      continue;
    }

    if (seenRoot && stack.length === 0) {
      return false;
    }

    // Comments
    if (xml.startsWith('<!--', i)) {
      const endComment = xml.indexOf('-->', i + 4);
      if (endComment === -1) return false;
      i = endComment + 3;
      continue;
    }

    // CDATA
    if (xml.startsWith('<![CDATA[', i)) {
      const endCdata = xml.indexOf(']]>', i + 9);
      if (endCdata === -1) return false;
      i = endCdata + 3;
      continue;
    }

    // Reject DOCTYPE / ENTITY / processing instructions inside SVG
    if (xml.startsWith('<!', i) || xml.startsWith('<?', i)) {
      return false;
    }

    // Closing tag
    if (xml[i + 1] === '/') {
      i += 2;
      const nameStart = i;
      while (i < n && /[\w:.-]/.test(xml[i] ?? '')) i += 1;
      const closeName = xml.slice(nameStart, i);
      if (!closeName) return false;
      while (i < n && /\s/.test(xml[i] ?? '')) i += 1;
      if (xml[i] !== '>') return false;
      i += 1;
      const openName = stack.pop();
      if (openName !== closeName) return false;
      continue;
    }

    // Opening tag
    i += 1;
    const nameStart = i;
    if (i >= n || !/[A-Za-z_]/.test(xml[i] ?? '')) return false;
    while (i < n && /[\w:.-]/.test(xml[i] ?? '')) i += 1;
    const tagName = xml.slice(nameStart, i);
    if (!seenRoot) {
      if (tagName.toLowerCase() !== 'svg') return false;
      seenRoot = true;
    }

    let selfClosing = false;
    while (i < n) {
      while (i < n && /\s/.test(xml[i] ?? '')) i += 1;
      if (i >= n) return false;
      if (xml[i] === '>') {
        i += 1;
        break;
      }
      if (xml[i] === '/' && xml[i + 1] === '>') {
        selfClosing = true;
        i += 2;
        break;
      }

      // Attribute name
      const attrStart = i;
      if (!/[A-Za-z_]/.test(xml[i] ?? '')) return false;
      while (i < n && /[\w:.-]/.test(xml[i] ?? '')) i += 1;
      if (i === attrStart) return false;

      while (i < n && /\s/.test(xml[i] ?? '')) i += 1;
      if (xml[i] !== '=') return false;
      i += 1;
      while (i < n && /\s/.test(xml[i] ?? '')) i += 1;

      const quote = xml[i];
      if (quote !== '"' && quote !== "'") return false;
      i += 1;
      const closeQuote = xml.indexOf(quote, i);
      if (closeQuote === -1) return false;
      // XML forbids unescaped '<' inside attribute values
      const attrVal = xml.slice(i, closeQuote);
      if (attrVal.includes('<')) return false;
      i = closeQuote + 1;
    }

    if (!selfClosing) {
      stack.push(tagName);
    }
  }

  return seenRoot && stack.length === 0;
}

function isPureBlack(value: string): boolean {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '');
  return (
    normalized === '#000' ||
    normalized === '#000000' ||
    normalized === 'black' ||
    normalized === 'rgb(0,0,0)'
  );
}

function isPureWhite(value: string): boolean {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '');
  return (
    normalized === '#fff' ||
    normalized === '#ffffff' ||
    normalized === 'white' ||
    normalized === 'rgb(255,255,255)'
  );
}

function sanitizeStyleAttribute(rawStyle: string): string | null {
  const trimmed = rawStyle.trim();
  if (!trimmed) return null;
  if (UNSAFE_STYLE_RE.test(trimmed)) return null;

  const declarations = trimmed.split(';');
  const safeParts: string[] = [];
  for (const decl of declarations) {
    const colonIdx = decl.indexOf(':');
    if (colonIdx === -1) continue;
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    let val = decl.slice(colonIdx + 1).trim();
    if (!prop || !val) continue;
    if (!ALLOWED_STYLE_PROPERTIES.has(prop)) continue;
    if (UNSAFE_STYLE_RE.test(val)) return null;
    if ((prop === 'fill' || prop === 'stroke' || prop === 'color') && isPureBlack(val)) {
      val = 'var(--text-primary)';
    }
    safeParts.push(`${prop}:${val}`);
  }
  return safeParts.length > 0 ? safeParts.join(';') : null;
}

function parsePositiveDimension(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) return null;
  const match = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?$/i);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function parseNumericCoord(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (trimmed === '0%') return 0;
  const match = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?$/i);
  if (!match?.[1]) return fallback;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : fallback;
}

interface ParsedViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
}

function resolveViewBox(svgEl: Element): ParsedViewBox {
  const rawVb = svgEl.getAttribute('viewBox') ?? svgEl.getAttribute('viewbox');
  if (rawVb) {
    const nums = rawVb
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number(part));
    if (
      nums.length === 4 &&
      nums.every((n) => Number.isFinite(n)) &&
      (nums[2] ?? 0) > 0 &&
      (nums[3] ?? 0) > 0
    ) {
      const x = nums[0] ?? 0;
      const y = nums[1] ?? 0;
      const width = nums[2] ?? 600;
      const height = nums[3] ?? 360;
      return { x, y, width, height, text: `${x} ${y} ${width} ${height}` };
    }
  }

  const w = parsePositiveDimension(svgEl.getAttribute('width'));
  const h = parsePositiveDimension(svgEl.getAttribute('height'));
  if (w !== null && h !== null) {
    return { x: 0, y: 0, width: w, height: h, text: `0 0 ${w} ${h}` };
  }

  return { x: 0, y: 0, width: 600, height: 360, text: '0 0 600 360' };
}

function extractInlineStyleProp(style: string | null, propName: string): string | null {
  if (!style) return null;
  const target = propName.toLowerCase();
  for (const decl of style.split(';')) {
    const idx = decl.indexOf(':');
    if (idx === -1) continue;
    if (decl.slice(0, idx).trim().toLowerCase() === target) {
      return decl.slice(idx + 1).trim();
    }
  }
  return null;
}

function isFullBleedWhiteBackgroundRect(el: Element, vb: ParsedViewBox): boolean {
  if (el.localName.toLowerCase() !== 'rect') return false;

  const styleAttr = el.getAttribute('style');
  const fill = el.getAttribute('fill') ?? extractInlineStyleProp(styleAttr, 'fill');
  if (!fill || !isPureWhite(fill)) return false;

  const stroke = el.getAttribute('stroke') ?? extractInlineStyleProp(styleAttr, 'stroke');
  if (stroke && stroke.trim().toLowerCase() !== 'none' && stroke.trim().toLowerCase() !== 'transparent') {
    return false;
  }

  const rawW = el.getAttribute('width')?.trim() ?? '';
  const rawH = el.getAttribute('height')?.trim() ?? '';
  const coversWidth =
    rawW === '100%' ||
    (() => {
      const w = parsePositiveDimension(rawW);
      return w !== null && w >= vb.width * 0.95;
    })();
  const coversHeight =
    rawH === '100%' ||
    (() => {
      const h = parsePositiveDimension(rawH);
      return h !== null && h >= vb.height * 0.95;
    })();

  if (!coversWidth || !coversHeight) return false;

  const x = parseNumericCoord(el.getAttribute('x'), vb.x);
  const y = parseNumericCoord(el.getAttribute('y'), vb.y);
  const alignedX = Math.abs(x - vb.x) <= vb.width * 0.05;
  const alignedY = Math.abs(y - vb.y) <= vb.height * 0.05;

  return alignedX && alignedY;
}

interface SanitizeWalkState {
  prefix: string;
  title: string | null;
  hasDrawable: boolean;
}

function sanitizeElement(
  el: Element,
  state: SanitizeWalkState,
  insideNonVisual: boolean,
  isRoot: boolean,
  viewBox: ParsedViewBox,
): string | null {
  const lowerTag = el.localName.toLowerCase();
  const canonicalTag = ALLOWED_ELEMENTS.get(lowerTag);
  if (!canonicalTag) {
    return null;
  }

  const attrs = new Map<string, string>();
  let useHref: string | null = null;
  let hasUnsafeHrefOnUse = false;

  for (let i = 0; i < el.attributes.length; i += 1) {
    const attr = el.attributes[i];
    if (!attr) continue;
    const rawName = attr.name;
    const lowerName = rawName.toLowerCase();
    const rawValue = attr.value;
    const trimmedValue = rawValue.trim();

    if (lowerName.startsWith('on')) continue;

    // Handle href / xlink:href strictly
    if (lowerName === 'href' || lowerName === 'xlink:href' || lowerName.endsWith(':href')) {
      if (lowerTag !== 'use') continue;
      const match = trimmedValue.match(INTERNAL_HREF_RE);
      if (match?.[1]) {
        useHref = `#${prefixSvgId(match[1], state.prefix)}`;
      } else {
        hasUnsafeHrefOnUse = true;
      }
      continue;
    }

    const canonicalAttr = ALLOWED_ATTRIBUTES.get(lowerName);
    if (!canonicalAttr) continue;

    if (lowerName === 'style') {
      const safeStyle = sanitizeStyleAttribute(trimmedValue);
      if (safeStyle) {
        attrs.set('style', safeStyle);
      }
      continue;
    }

    if (lowerName === 'id') {
      if (VALID_ID_RE.test(trimmedValue)) {
        attrs.set('id', prefixSvgId(trimmedValue, state.prefix));
      }
      continue;
    }

    if (lowerName === 'aria-labelledby' || lowerName === 'aria-describedby') {
      const tokens = trimmedValue
        .split(/\s+/)
        .filter((token) => VALID_ID_RE.test(token))
        .map((token) => prefixSvgId(token, state.prefix));
      if (tokens.length > 0) {
        attrs.set(canonicalAttr, tokens.join(' '));
      }
      continue;
    }

    if (UNSAFE_ATTR_VALUE_RE.test(trimmedValue)) continue;

    if (URL_REFERENCE_ATTRIBUTES.has(lowerName)) {
      if (/url\s*\(/i.test(trimmedValue)) {
        const urlMatch = trimmedValue.match(INTERNAL_URL_RE);
        if (!urlMatch?.[1]) continue;
        attrs.set(canonicalAttr, `url(#${prefixSvgId(urlMatch[1], state.prefix)})`);
        continue;
      }
    } else if (/url\s*\(/i.test(trimmedValue)) {
      continue;
    }

    let finalValue = trimmedValue;
    if (COLOR_NORMALIZE_ATTRIBUTES.has(lowerName) && isPureBlack(finalValue)) {
      finalValue = 'var(--text-primary)';
    }

    attrs.set(canonicalAttr, finalValue);
  }

  if (lowerTag === 'use') {
    if (!useHref || hasUnsafeHrefOnUse) {
      return null;
    }
    attrs.set('href', useHref);
  }

  const nextInsideNonVisual = insideNonVisual || NON_VISUAL_CONTAINER_ELEMENTS.has(lowerTag);
  if (!nextInsideNonVisual && DRAWABLE_ELEMENTS.has(lowerTag)) {
    state.hasDrawable = true;
  }

  const childrenOut: string[] = [];
  let checkedFirstVisualChild = false;

  for (let i = 0; i < el.childNodes.length; i += 1) {
    const child = el.childNodes[i];
    if (!child) continue;

    if (child.nodeType === 1) {
      const childEl = child as Element;
      const childTag = childEl.localName.toLowerCase();
      if (!ALLOWED_ELEMENTS.has(childTag)) {
        continue;
      }

      if (isRoot && !checkedFirstVisualChild && !METADATA_OR_DEFS_ELEMENTS.has(childTag)) {
        checkedFirstVisualChild = true;
        if (isFullBleedWhiteBackgroundRect(childEl, viewBox)) {
          continue;
        }
      }

      const renderedChild = sanitizeElement(
        childEl,
        state,
        nextInsideNonVisual,
        false,
        viewBox,
      );
      if (renderedChild !== null) {
        childrenOut.push(renderedChild);
      }
    } else if (child.nodeType === 3 && TEXT_CONTAINER_ELEMENTS.has(lowerTag)) {
      const text = child.textContent ?? '';
      if (text.length > 0) {
        childrenOut.push(escapeXmlText(text));
      }
    }
  }

  if (lowerTag === 'title' && state.title === null) {
    let rawTitleText = '';
    for (let i = 0; i < el.childNodes.length; i += 1) {
      const child = el.childNodes[i];
      if (child?.nodeType === 3) {
        rawTitleText += child.textContent ?? '';
      }
    }
    const collapsed = rawTitleText.replace(/\s+/g, ' ').trim();
    if (collapsed.length > 0) {
      state.title = collapsed;
    }
  }

  if (isRoot) {
    attrs.set('xmlns', 'http://www.w3.org/2000/svg');
    attrs.set('viewBox', viewBox.text);
    attrs.set('width', '100%');
    // Omit invalid SVG presentation attribute `height="auto"` (browser console error);
    // `.vn-svg-stage svg { width: 100%; height: auto; }` scales height via viewBox cleanly.
    attrs.delete('height');
    attrs.set('preserveAspectRatio', 'xMidYMid meet');
    attrs.set('role', 'img');
    if (state.title && !attrs.has('aria-label')) {
      attrs.set('aria-label', state.title);
    }
  }

  const attrText = Array.from(attrs.entries())
    .map(([key, value]) => ` ${key}="${escapeXmlAttr(value)}"`)
    .join('');

  if (childrenOut.length === 0) {
    return `<${canonicalTag}${attrText} />`;
  }
  return `<${canonicalTag}${attrText}>${childrenOut.join('')}</${canonicalTag}>`;
}

export function sanitizeSvg(
  rawSvg: string,
  scopeId: string,
  theme?: AppTheme,
): SvgSanitizeResult {
  void theme;

  if (typeof rawSvg !== 'string' || rawSvg.trim().length === 0) {
    return { ok: false, error: 'Empty SVG input' };
  }

  const extracted = extractSvgElementMarkup(rawSvg);
  if (!extracted) {
    return { ok: false, error: 'No <svg> root element found' };
  }

  const escaped = ensureXlinkNamespace(escapeBareAmpersands(extracted));
  if (!isWellFormedSvgXml(escaped)) {
    return { ok: false, error: 'Malformed SVG XML syntax' };
  }

  if (typeof DOMParser === 'undefined') {
    return { ok: false, error: 'DOMParser is unavailable in this environment' };
  }

  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(escaped, 'image/svg+xml');
  } catch {
    return { ok: false, error: 'Failed to parse SVG XML' };
  }

  const root = doc.documentElement;
  if (
    !root ||
    root.localName.toLowerCase() !== 'svg' ||
    doc.getElementsByTagName('parsererror').length > 0
  ) {
    return { ok: false, error: 'SVG XML parsing reported an error' };
  }

  const viewBox = resolveViewBox(root);
  const state: SanitizeWalkState = {
    prefix: makeScopePrefix(scopeId),
    title: null,
    hasDrawable: false,
  };

  const serialized = sanitizeElement(root, state, false, true, viewBox);
  if (!serialized || !state.hasDrawable) {
    return { ok: false, error: 'SVG contains no drawable geometry or text' };
  }

  return {
    ok: true,
    svgHtml: serialized,
    title: state.title,
  };
}

export function buildStandaloneSvgExport(
  sanitizedSvgHtml: string,
  theme: AppTheme,
): string {
  const tokens = THEME_TOKENS[theme];
  const defaultColor = tokens['--text-primary'] ?? (theme === 'dark' ? '#f1f5f9' : '#0f172a');
  const bgHex = tokens['--bg-canvas'] ?? (theme === 'dark' ? '#0b0d12' : '#ffffff');

  let resolved = sanitizedSvgHtml.replace(
    /var\(\s*(--[a-zA-Z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)/g,
    (_match, varName: string, fallback?: string) => {
      const tokenVal = tokens[varName];
      if (tokenVal) return tokenVal;
      if (fallback && fallback.trim().length > 0) return fallback.trim();
      return defaultColor;
    },
  );

  // Ensure standalone XML namespace and explicit viewBox dimensions for canvas/PNG export
  const viewBoxMatch = resolved.match(/viewBox="([^"]+)"/i);
  let vbX = 0;
  let vbY = 0;
  let vbW = 600;
  let vbH = 360;
  if (viewBoxMatch?.[1]) {
    const parts = viewBoxMatch[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && (parts[2] ?? 0) > 0 && (parts[3] ?? 0) > 0) {
      vbX = parts[0] ?? 0;
      vbY = parts[1] ?? 0;
      vbW = parts[2] ?? 600;
      vbH = parts[3] ?? 360;
    }
  }

  resolved = resolved.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    let nextAttrs = attrs;
    if (!/(?:^|\s)xmlns\s*=/i.test(nextAttrs)) {
      nextAttrs = ` xmlns="http://www.w3.org/2000/svg"${nextAttrs}`;
    }
    if (!/(?:^|\s)color\s*=/i.test(nextAttrs)) {
      nextAttrs = `${nextAttrs} color="${defaultColor}"`;
    }
    nextAttrs = nextAttrs.replace(/\bwidth="100%"/i, `width="${vbW}"`);
    if (/\bheight="[^"]*"/i.test(nextAttrs)) {
      nextAttrs = nextAttrs.replace(/\bheight="[^"]*"/i, `height="${vbH}"`);
    } else {
      nextAttrs = `${nextAttrs} height="${vbH}"`;
    }
    return `<svg${nextAttrs}><rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="${bgHex}" />`;
  });

  return resolved;
}
