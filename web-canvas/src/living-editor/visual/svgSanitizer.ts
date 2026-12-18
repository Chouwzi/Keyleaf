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

const SHAPE_CONTAINER_ELEMENTS: ReadonlySet<string> = new Set([
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'path',
]);

const MARKER_SHAPE_ELEMENTS: ReadonlySet<string> = new Set([
  'path',
  'polygon',
  'polyline',
  'circle',
  'ellipse',
  'rect',
]);

const NAMED_SVG_COLORS: ReadonlyMap<string, string> = new Map(
  Object.entries({
  aliceblue: 'f0f8ff',
  antiquewhite: 'faebd7',
  aqua: '00ffff',
  aquamarine: '7fffd4',
  azure: 'f0ffff',
  beige: 'f5f5dc',
  bisque: 'ffe4c4',
  black: '000000',
  blanchedalmond: 'ffebcd',
  blue: '0000ff',
  blueviolet: '8a2be2',
  brown: 'a52a2a',
  burlywood: 'deb887',
  cadetblue: '5f9ea0',
  chartreuse: '7fff00',
  chocolate: 'd2691e',
  coral: 'ff7f50',
  cornflowerblue: '6495ed',
  cornsilk: 'fff8dc',
  crimson: 'dc143c',
  cyan: '00ffff',
  darkblue: '00008b',
  darkcyan: '008b8b',
  darkgoldenrod: 'b8860b',
  darkgray: 'a9a9a9',
  darkgreen: '006400',
  darkgrey: 'a9a9a9',
  darkkhaki: 'bdb76b',
  darkmagenta: '8b008b',
  darkolivegreen: '556b2f',
  darkorange: 'ff8c00',
  darkorchid: '9932cc',
  darkred: '8b0000',
  darksalmon: 'e9967a',
  darkseagreen: '8fbc8f',
  darkslateblue: '483d8b',
  darkslategray: '2f4f4f',
  darkslategrey: '2f4f4f',
  darkturquoise: '00ced1',
  darkviolet: '9400d3',
  deeppink: 'ff1493',
  deepskyblue: '00bfff',
  dimgray: '696969',
  dimgrey: '696969',
  dodgerblue: '1e90ff',
  firebrick: 'b22222',
  floralwhite: 'fffaf0',
  forestgreen: '228b22',
  fuchsia: 'ff00ff',
  gainsboro: 'dcdcdc',
  ghostwhite: 'f8f8ff',
  gold: 'ffd700',
  goldenrod: 'daa520',
  gray: '808080',
  green: '008000',
  greenyellow: 'adff2f',
  grey: '808080',
  honeydew: 'f0fff0',
  hotpink: 'ff69b4',
  indianred: 'cd5c5c',
  indigo: '4b0082',
  ivory: 'fffff0',
  khaki: 'f0e68c',
  lavender: 'e6e6fa',
  lavenderblush: 'fff0f5',
  lawngreen: '7cfc00',
  lemonchiffon: 'fffacd',
  lightblue: 'add8e6',
  lightcoral: 'f08080',
  lightcyan: 'e0ffff',
  lightgoldenrodyellow: 'fafad2',
  lightgray: 'd3d3d3',
  lightgreen: '90ee90',
  lightgrey: 'd3d3d3',
  lightpink: 'ffb6c1',
  lightsalmon: 'ffa07a',
  lightseagreen: '20b2aa',
  lightskyblue: '87cefa',
  lightslategray: '778899',
  lightslategrey: '778899',
  lightsteelblue: 'b0c4de',
  lightyellow: 'ffffe0',
  lime: '00ff00',
  limegreen: '32cd32',
  linen: 'faf0e6',
  magenta: 'ff00ff',
  maroon: '800000',
  mediumaquamarine: '66cdaa',
  mediumblue: '0000cd',
  mediumorchid: 'ba55d3',
  mediumpurple: '9370db',
  mediumseagreen: '3cb371',
  mediumslateblue: '7b68ee',
  mediumspringgreen: '00fa9a',
  mediumturquoise: '48d1cc',
  mediumvioletred: 'c71585',
  midnightblue: '191970',
  mintcream: 'f5fffa',
  mistyrose: 'ffe4e1',
  moccasin: 'ffe4b5',
  navajowhite: 'ffdead',
  navy: '000080',
  oldlace: 'fdf5e6',
  olive: '808000',
  olivedrab: '6b8e23',
  orange: 'ffa500',
  orangered: 'ff4500',
  orchid: 'da70d6',
  palegoldenrod: 'eee8aa',
  palegreen: '98fb98',
  paleturquoise: 'afeeee',
  palevioletred: 'db7093',
  papayawhip: 'ffefd5',
  peachpuff: 'ffdab9',
  peru: 'cd853f',
  pink: 'ffc0cb',
  plum: 'dda0dd',
  powderblue: 'b0e0e6',
  purple: '800080',
  rebeccapurple: '663399',
  red: 'ff0000',
  rosybrown: 'bc8f8f',
  royalblue: '4169e1',
  saddlebrown: '8b4513',
  salmon: 'fa8072',
  sandybrown: 'f4a460',
  seagreen: '2e8b57',
  seashell: 'fff5ee',
  sienna: 'a0522d',
  silver: 'c0c0c0',
  skyblue: '87ceeb',
  slateblue: '6a5acd',
  slategray: '708090',
  slategrey: '708090',
  snow: 'fffafa',
  springgreen: '00ff7f',
  steelblue: '4682b4',
  tan: 'd2b48c',
  teal: '008080',
  thistle: 'd8bfd8',
  tomato: 'ff6347',
  turquoise: '40e0d0',
  violet: 'ee82ee',
  wheat: 'f5deb3',
  white: 'ffffff',
  whitesmoke: 'f5f5f5',
  yellow: 'ffff00',
    yellowgreen: '9acd32',
  }),
);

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

const MAX_SVG_INPUT_CHARS = 512 * 1024;
const MAX_SVG_ELEMENTS = 4_000;
const MAX_SVG_DEPTH = 64;
const MAX_SVG_USE_EXPANSIONS = 256;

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
  let elementCount = 0;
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
    elementCount += 1;
    if (elementCount > MAX_SVG_ELEMENTS) return false;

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
      if (stack.length > MAX_SVG_DEPTH) return false;
    }
  }

  return seenRoot && stack.length === 0;
}

interface ParsedRgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

type ColorPropertyName = 'fill' | 'stroke' | 'color';

interface ColorNormalizationContext {
  tag: string;
  insideMarker: boolean;
  theme: AppTheme | undefined;
}

function hexDigitValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

function parseHexBody(hex: string): ParsedRgba | null {
  const len = hex.length;
  if (len === 3 || len === 4) {
    const r = hexDigitValue(hex.charCodeAt(0));
    const g = hexDigitValue(hex.charCodeAt(1));
    const b = hexDigitValue(hex.charCodeAt(2));
    const a = len === 4 ? hexDigitValue(hex.charCodeAt(3)) : 15;
    if (r < 0 || g < 0 || b < 0 || a < 0) return null;
    return { r: r * 17, g: g * 17, b: b * 17, a: (a * 17) / 255 };
  }
  if (len === 6 || len === 8) {
    const rHi = hexDigitValue(hex.charCodeAt(0));
    const rLo = hexDigitValue(hex.charCodeAt(1));
    const gHi = hexDigitValue(hex.charCodeAt(2));
    const gLo = hexDigitValue(hex.charCodeAt(3));
    const bHi = hexDigitValue(hex.charCodeAt(4));
    const bLo = hexDigitValue(hex.charCodeAt(5));
    if (rHi < 0 || rLo < 0 || gHi < 0 || gLo < 0 || bHi < 0 || bLo < 0) return null;
    let a = 1;
    if (len === 8) {
      const aHi = hexDigitValue(hex.charCodeAt(6));
      const aLo = hexDigitValue(hex.charCodeAt(7));
      if (aHi < 0 || aLo < 0) return null;
      a = (aHi * 16 + aLo) / 255;
    }
    return {
      r: rHi * 16 + rLo,
      g: gHi * 16 + gLo,
      b: bHi * 16 + bLo,
      a,
    };
  }
  return null;
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function splitAsciiWhitespace(value: string): string[] {
  const parts: string[] = [];
  let start = -1;
  for (let i = 0; i < value.length; i += 1) {
    if (isAsciiWhitespaceCode(value.charCodeAt(i))) {
      if (start !== -1) {
        parts.push(value.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    parts.push(value.slice(start));
  }
  return parts;
}

function parseStrictNumber(raw: string): number | null {
  const s = raw.trim();
  if (s.length === 0 || s.length > 24) return null;
  let i = 0;
  if (s[0] === '+' || s[0] === '-') i = 1;
  let hasDigit = false;
  let hasDot = false;
  for (; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      hasDigit = true;
    } else if (code === 46 && !hasDot) {
      hasDot = true;
    } else {
      return null;
    }
  }
  if (!hasDigit) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseRgbChannel(raw: string): number | null {
  const s = raw.trim();
  if (s.endsWith('%')) {
    const n = parseStrictNumber(s.slice(0, -1));
    if (n === null) return null;
    return Math.max(0, Math.min(255, Math.round((n / 100) * 255)));
  }
  const n = parseStrictNumber(s);
  if (n === null) return null;
  return Math.max(0, Math.min(255, Math.round(n)));
}

function parseAlphaChannel(raw: string): number | null {
  const s = raw.trim();
  if (s.endsWith('%')) {
    const n = parseStrictNumber(s.slice(0, -1));
    if (n === null) return null;
    return Math.max(0, Math.min(1, n / 100));
  }
  const n = parseStrictNumber(s);
  if (n === null) return null;
  return Math.max(0, Math.min(1, n));
}

function parseHueDegrees(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (s.endsWith('deg')) {
    return parseStrictNumber(s.slice(0, -3));
  }
  if (s.endsWith('turn')) {
    const n = parseStrictNumber(s.slice(0, -4));
    return n === null ? null : n * 360;
  }
  if (s.endsWith('grad')) {
    const n = parseStrictNumber(s.slice(0, -4));
    return n === null ? null : n * 0.9;
  }
  if (s.endsWith('rad')) {
    const n = parseStrictNumber(s.slice(0, -3));
    return n === null ? null : (n * 180) / Math.PI;
  }
  return parseStrictNumber(s);
}

function parsePercentOrUnitless100(raw: string): number | null {
  const s = raw.trim();
  const numStr = s.endsWith('%') ? s.slice(0, -1) : s;
  const n = parseStrictNumber(numStr);
  if (n === null) return null;
  return Math.max(0, Math.min(1, n / 100));
}

function splitColorFunctionArgs(inner: string): { channels: [string, string, string]; alpha: string | null } | null {
  const hasComma = inner.includes(',');
  const slashIdx = inner.indexOf('/');
  if (hasComma) {
    if (slashIdx !== -1) return null;
    const parts = inner.split(',');
    if (parts.length !== 3 && parts.length !== 4) return null;
    const c0 = parts[0]?.trim() ?? '';
    const c1 = parts[1]?.trim() ?? '';
    const c2 = parts[2]?.trim() ?? '';
    if (!c0 || !c1 || !c2) return null;
    const alpha = parts.length === 4 ? (parts[3]?.trim() ?? '') : null;
    if (alpha === '') return null;
    return { channels: [c0, c1, c2], alpha };
  }
  if (slashIdx !== -1) {
    if (inner.indexOf('/', slashIdx + 1) !== -1) return null;
    const leftTokens = splitAsciiWhitespace(inner.slice(0, slashIdx));
    const rightTokens = splitAsciiWhitespace(inner.slice(slashIdx + 1));
    if (leftTokens.length !== 3 || rightTokens.length !== 1) return null;
    return {
      channels: [leftTokens[0]!, leftTokens[1]!, leftTokens[2]!],
      alpha: rightTokens[0]!,
    };
  }
  const tokens = splitAsciiWhitespace(inner);
  if (tokens.length !== 3) return null;
  return { channels: [tokens[0]!, tokens[1]!, tokens[2]!], alpha: null };
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 1) + 1) % 1) * 6;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) {
    r = c;
    g = x;
  } else if (hp < 2) {
    r = x;
    g = c;
  } else if (hp < 3) {
    g = c;
    b = x;
  } else if (hp < 4) {
    g = x;
    b = c;
  } else if (hp < 5) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  const m = l - c / 2;
  return [
    Math.max(0, Math.min(255, Math.round((r + m) * 255))),
    Math.max(0, Math.min(255, Math.round((g + m) * 255))),
    Math.max(0, Math.min(255, Math.round((b + m) * 255))),
  ];
}

function rgbToHslWithChroma(r: number, g: number, b: number): { h: number; s: number; l: number; chroma: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const chroma = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (chroma !== 0) {
    s = chroma / (1 - Math.abs(2 * l - 1));
    if (max === rn) {
      h = ((gn - bn) / chroma + (gn < bn ? 6 : 0)) / 6;
    } else if (max === gn) {
      h = ((bn - rn) / chroma + 2) / 6;
    } else {
      h = ((rn - gn) / chroma + 4) / 6;
    }
  }
  return { h, s, l, chroma };
}

function srgbChannelToLinear(byte: number): number {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relativeLuminance(r: number, g: number, b: number): number {
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

function formatRgbColor(r: number, g: number, b: number, a: number): string {
  const cr = Math.max(0, Math.min(255, Math.round(r)));
  const cg = Math.max(0, Math.min(255, Math.round(g)));
  const cb = Math.max(0, Math.min(255, Math.round(b)));
  if (a < 0.995) {
    const alphaStr = Number(a.toFixed(3)).toString();
    return `rgba(${cr}, ${cg}, ${cb}, ${alphaStr})`;
  }
  return (
    '#' +
    cr.toString(16).padStart(2, '0') +
    cg.toString(16).padStart(2, '0') +
    cb.toString(16).padStart(2, '0')
  );
}

/**
 * Strictly linear-time O(n) CSS color parser (zero backtracking regexes)
 * supporting #rgb/#rgba/#rrggbb/#rrggbbaa, rgb()/rgba() comma & space syntax,
 * hsl()/hsla() comma & space syntax, and standard CSS/SVG named colors.
 */
function parseCssColor(raw: string): ParsedRgba | null {
  const s = raw.trim().toLowerCase();
  if (s.length === 0 || s.length > 80) return null;

  if (s[0] === '#') {
    return parseHexBody(s.slice(1));
  }

  if (s === 'transparent') {
    return { r: 0, g: 0, b: 0, a: 0 };
  }

  const namedHex = NAMED_SVG_COLORS.get(s);
  if (namedHex !== undefined) {
    return parseHexBody(namedHex);
  }

  const openIdx = s.indexOf('(');
  if (openIdx === -1 || !s.endsWith(')')) return null;
  const fnName = s.slice(0, openIdx).trim();
  const inner = s.slice(openIdx + 1, -1).trim();
  if (!inner || inner.includes('(') || inner.includes(')')) return null;

  if (fnName === 'rgb' || fnName === 'rgba') {
    const parsedArgs = splitColorFunctionArgs(inner);
    if (!parsedArgs) return null;
    const r = parseRgbChannel(parsedArgs.channels[0]);
    const g = parseRgbChannel(parsedArgs.channels[1]);
    const b = parseRgbChannel(parsedArgs.channels[2]);
    const a = parsedArgs.alpha === null ? 1 : parseAlphaChannel(parsedArgs.alpha);
    if (r === null || g === null || b === null || a === null) return null;
    return { r, g, b, a };
  }

  if (fnName === 'hsl' || fnName === 'hsla') {
    const parsedArgs = splitColorFunctionArgs(inner);
    if (!parsedArgs) return null;
    const hDeg = parseHueDegrees(parsedArgs.channels[0]);
    const sat = parsePercentOrUnitless100(parsedArgs.channels[1]);
    const light = parsePercentOrUnitless100(parsedArgs.channels[2]);
    const a = parsedArgs.alpha === null ? 1 : parseAlphaChannel(parsedArgs.alpha);
    if (hDeg === null || sat === null || light === null || a === null) return null;
    const h = (((hDeg % 360) + 360) % 360) / 360;
    const [r, g, b] = hslToRgb(h, sat, light);
    return { r, g, b, a };
  }

  return null;
}

function isPureBlack(value: string): boolean {
  const parsed = parseCssColor(value);
  return parsed !== null && parsed.r === 0 && parsed.g === 0 && parsed.b === 0 && parsed.a >= 0.99;
}

function isPureWhite(value: string): boolean {
  const parsed = parseCssColor(value);
  return parsed !== null && parsed.r === 255 && parsed.g === 255 && parsed.b === 255 && parsed.a >= 0.99;
}

function normalizeSvgColorValue(
  prop: ColorPropertyName,
  rawValue: string,
  ctx: ColorNormalizationContext,
): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return rawValue;

  if (isPureBlack(trimmed)) {
    return 'var(--text-primary)';
  }

  if (ctx.theme !== 'dark') {
    return trimmed;
  }

  const parsed = parseCssColor(trimmed);
  if (!parsed || parsed.a < 0.05) {
    return trimmed;
  }

  const lum = relativeLuminance(parsed.r, parsed.g, parsed.b);
  const { h, s, l, chroma } = rgbToHslWithChroma(parsed.r, parsed.g, parsed.b);

  // Neutral dark fill on <g> or <svg> lifts so inherited text/shapes stay legible
  if (prop === 'fill' && !ctx.insideMarker && (ctx.tag === 'g' || ctx.tag === 'svg')) {
    if (chroma <= 0.16 && lum < 0.24) {
      return lum < 0.08 ? 'var(--text-primary)' : 'var(--text-secondary)';
    }
    return trimmed;
  }

  // Foreground context: strokes, color, text/tspan fills, and fills inside <marker>
  const isForeground =
    prop === 'stroke' ||
    prop === 'color' ||
    (prop === 'fill' && (ctx.tag === 'text' || ctx.tag === 'tspan' || ctx.insideMarker));

  if (isForeground) {
    if (chroma <= 0.16) {
      if (lum < 0.08) return 'var(--text-primary)';
      if (lum < 0.24) return 'var(--text-secondary)';
      return trimmed;
    }
    if (lum < 0.22) {
      const isTextInk =
        (prop === 'fill' || prop === 'color') && (ctx.tag === 'text' || ctx.tag === 'tspan');
      const liftedL = Math.max(l, isTextInk ? 0.72 : 0.64);
      const liftedS = Math.min(s, 0.85);
      const [r, g, b] = hslToRgb(h, liftedS, liftedL);
      return formatRgbColor(r, g, b, parsed.a);
    }
    return trimmed;
  }

  // Shape container fill context outside <marker>: adapt bright cards/nodes to dark surfaces
  if (prop === 'fill' && !ctx.insideMarker && SHAPE_CONTAINER_ELEMENTS.has(ctx.tag)) {
    if (lum > 0.58 && parsed.a >= 0.5) {
      const isNeutralLight = chroma <= 0.035 || (chroma <= 0.12 && s <= 0.45);
      if (isNeutralLight) {
        return 'var(--bg-subtle)';
      }
      const nextS = Math.min(0.55, Math.max(0.28, s * 0.72));
      const [r, g, b] = hslToRgb(h, nextS, 0.20);
      return formatRgbColor(r, g, b, parsed.a);
    }
    return trimmed;
  }

  return trimmed;
}

function splitImportantSuffix(raw: string): { core: string; important: boolean } {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().endsWith('important')) {
    return { core: trimmed, important: false };
  }
  let idx = trimmed.length - 'important'.length - 1;
  while (idx >= 0 && isAsciiWhitespaceCode(trimmed.charCodeAt(idx))) {
    idx -= 1;
  }
  if (idx >= 0 && trimmed[idx] === '!') {
    return { core: trimmed.slice(0, idx).trim(), important: true };
  }
  return { core: trimmed, important: false };
}

function normalizeStyleColorValue(
  prop: ColorPropertyName,
  val: string,
  colorCtx: ColorNormalizationContext,
): string {
  const { core, important } = splitImportantSuffix(val);
  if (!core) return val;
  const normalized = normalizeSvgColorValue(prop, core, colorCtx);
  return important ? `${normalized} !important` : normalized;
}

function sanitizeStyleAttribute(
  rawStyle: string,
  colorCtx: ColorNormalizationContext,
): string | null {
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
    if (prop === 'fill' || prop === 'stroke' || prop === 'color') {
      val = normalizeStyleColorValue(prop, val, colorCtx);
    }
    safeParts.push(`${prop}:${val}`);
  }
  return safeParts.length > 0 ? safeParts.join(';') : null;
}

function applyDefaultForegroundFill(attrs: Map<string, string>, sanitizedStyle: string | null): void {
  if (sanitizedStyle !== null && extractInlineStyleProp(sanitizedStyle, 'fill') !== null) {
    const rewritten = sanitizedStyle
      .split(';')
      .map((decl) => {
        const idx = decl.indexOf(':');
        if (idx === -1 || decl.slice(0, idx).trim().toLowerCase() !== 'fill') {
          return decl;
        }
        const { core, important } = splitImportantSuffix(decl.slice(idx + 1));
        if (core.toLowerCase() !== 'inherit') return decl;
        return important ? 'fill:var(--text-primary) !important' : 'fill:var(--text-primary)';
      })
      .join(';');
    attrs.set('style', rewritten);
    return;
  }
  attrs.set('fill', 'var(--text-primary)');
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
  let found: string | null = null;
  let foundImportant = false;
  for (const decl of style.split(';')) {
    const idx = decl.indexOf(':');
    if (idx === -1 || decl.slice(0, idx).trim().toLowerCase() !== target) continue;
    const rawVal = decl.slice(idx + 1).trim();
    if (!rawVal) continue;
    const { important } = splitImportantSuffix(rawVal);
    if (important || !foundImportant) {
      found = rawVal;
      foundImportant = important;
    }
  }
  return found;
}

function isFullBleedWhiteBackgroundRect(el: Element, vb: ParsedViewBox): boolean {
  if (el.localName.toLowerCase() !== 'rect') return false;

  const rawStyleAttr = el.getAttribute('style');
  const safeStyleAttr =
    rawStyleAttr && !UNSAFE_STYLE_RE.test(rawStyleAttr) ? rawStyleAttr : null;

  // CSS cascade: inline style declarations override SVG presentation attributes.
  const rawFill = extractInlineStyleProp(safeStyleAttr, 'fill') ?? el.getAttribute('fill');
  const fill = rawFill === null ? null : splitImportantSuffix(rawFill).core;
  if (!fill || !isPureWhite(fill)) return false;

  const rawStroke = extractInlineStyleProp(safeStyleAttr, 'stroke') ?? el.getAttribute('stroke');
  const stroke = rawStroke === null ? null : splitImportantSuffix(rawStroke).core.toLowerCase();
  if (stroke && stroke !== 'none' && stroke !== 'transparent') {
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
  theme: AppTheme | undefined;
  elementCount: number;
  limitError: string | null;
  refEdges: Map<string, string[]>;
  rootUseTargets: string[];
}

function recordRefEdge(refEdges: Map<string, string[]>, fromId: string, targetId: string): void {
  const existing = refEdges.get(fromId);
  if (existing) {
    existing.push(targetId);
  } else {
    refEdges.set(fromId, [targetId]);
  }
}

function computeUseNodeCost(
  id: string,
  refEdges: ReadonlyMap<string, readonly string[]>,
  visiting: Set<string>,
  costMemo: Map<string, number>,
): number | 'cycle' | 'limit' {
  if (visiting.has(id)) return 'cycle';
  const cached = costMemo.get(id);
  if (cached !== undefined) return cached;

  visiting.add(id);
  let cost = 1;
  for (const nextId of refEdges.get(id) ?? []) {
    const sub = computeUseNodeCost(nextId, refEdges, visiting, costMemo);
    if (typeof sub !== 'number') {
      visiting.delete(id);
      return sub;
    }
    cost += sub;
    if (cost > MAX_SVG_USE_EXPANSIONS) {
      visiting.delete(id);
      return 'limit';
    }
  }
  visiting.delete(id);
  costMemo.set(id, cost);
  return cost;
}

function useCostErrorMessage(result: 'cycle' | 'limit'): string {
  return result === 'cycle'
    ? 'SVG contains cyclic <use> references'
    : 'SVG exceeds maximum <use> expansion limit';
}

function validateUseExpansionBudget(
  rootUseTargets: readonly string[],
  refEdges: ReadonlyMap<string, readonly string[]>,
): string | null {
  const visiting = new Set<string>();
  const costMemo = new Map<string, number>();

  let totalCost = 0;
  for (const targetId of rootUseTargets) {
    const cost = computeUseNodeCost(targetId, refEdges, visiting, costMemo);
    if (typeof cost !== 'number') return useCostErrorMessage(cost);
    totalCost += cost;
    if (totalCost > MAX_SVG_USE_EXPANSIONS) {
      return useCostErrorMessage('limit');
    }
  }

  for (const id of refEdges.keys()) {
    const cost = computeUseNodeCost(id, refEdges, visiting, costMemo);
    if (typeof cost !== 'number') return useCostErrorMessage(cost);
  }

  return null;
}

function sanitizeElement(
  el: Element,
  state: SanitizeWalkState,
  insideNonVisual: boolean,
  insideMarker: boolean,
  inheritedFill: boolean,
  isRoot: boolean,
  viewBox: ParsedViewBox,
  depth: number,
  enclosingId: string | null,
): string | null {
  if (state.limitError) return null;
  if (depth > MAX_SVG_DEPTH) {
    state.limitError = 'SVG exceeds maximum nesting depth';
    return null;
  }

  const lowerTag = el.localName.toLowerCase();
  const canonicalTag = ALLOWED_ELEMENTS.get(lowerTag);
  if (!canonicalTag) {
    return null;
  }

  state.elementCount += 1;
  if (state.elementCount > MAX_SVG_ELEMENTS) {
    state.limitError = 'SVG exceeds maximum element count';
    return null;
  }

  const nextInsideMarker = insideMarker || lowerTag === 'marker';
  const colorCtx: ColorNormalizationContext = {
    tag: lowerTag,
    insideMarker: nextInsideMarker,
    theme: state.theme,
  };

  const attrs = new Map<string, string>();
  let useHref: string | null = null;
  let useTargetId: string | null = null;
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
        useTargetId = prefixSvgId(match[1], state.prefix);
        useHref = `#${useTargetId}`;
      } else {
        hasUnsafeHrefOnUse = true;
      }
      continue;
    }

    const canonicalAttr = ALLOWED_ATTRIBUTES.get(lowerName);
    if (!canonicalAttr) continue;

    if (lowerName === 'style') {
      const safeStyle = sanitizeStyleAttribute(trimmedValue, colorCtx);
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
    if (COLOR_NORMALIZE_ATTRIBUTES.has(lowerName)) {
      finalValue = normalizeSvgColorValue(lowerName as ColorPropertyName, finalValue, colorCtx);
    }

    attrs.set(canonicalAttr, finalValue);
  }

  const ownId = attrs.get('id') ?? null;
  if (ownId !== null && enclosingId !== null) {
    recordRefEdge(state.refEdges, enclosingId, ownId);
  }

  if (lowerTag === 'use') {
    if (!useHref || !useTargetId || hasUnsafeHrefOnUse) {
      return null;
    }
    attrs.set('href', useHref);
    const referrerId = ownId ?? enclosingId;
    if (referrerId !== null) {
      recordRefEdge(state.refEdges, referrerId, useTargetId);
    } else {
      state.rootUseTargets.push(useTargetId);
    }
  }

  const sanitizedStyle = attrs.get('style') ?? null;
  // CSS cascade: inline style overrides presentation attributes; strip `! important` before keyword checks.
  const rawExplicitFill = extractInlineStyleProp(sanitizedStyle, 'fill') ?? attrs.get('fill') ?? null;
  const explicitFillCore = rawExplicitFill === null ? null : splitImportantSuffix(rawExplicitFill).core;
  const hasExplicitFill =
    explicitFillCore !== null &&
    explicitFillCore.length > 0 &&
    explicitFillCore.toLowerCase() !== 'inherit';

  const rawExplicitStroke =
    extractInlineStyleProp(sanitizedStyle, 'stroke') ?? attrs.get('stroke') ?? null;
  const explicitStrokeCore =
    rawExplicitStroke === null ? null : splitImportantSuffix(rawExplicitStroke).core;
  const explicitStrokeNorm = explicitStrokeCore?.toLowerCase() ?? '';
  const hasExplicitStroke =
    explicitStrokeCore !== null &&
    explicitStrokeCore.length > 0 &&
    explicitStrokeNorm !== 'inherit' &&
    explicitStrokeNorm !== 'none';

  // Unthemed <text> and unthemed <marker> shapes default to pitch black (#000000) per SVG spec;
  // bind them to the theme foreground token so they remain legible in both light and dark modes.
  let injectedForegroundFill = false;
  if (lowerTag === 'text' && !hasExplicitFill && !inheritedFill) {
    applyDefaultForegroundFill(attrs, sanitizedStyle);
    injectedForegroundFill = true;
  } else if (
    nextInsideMarker &&
    MARKER_SHAPE_ELEMENTS.has(lowerTag) &&
    !hasExplicitFill &&
    !hasExplicitStroke &&
    !inheritedFill
  ) {
    applyDefaultForegroundFill(attrs, sanitizedStyle);
    injectedForegroundFill = true;
  }

  const nextInheritedFill = inheritedFill || hasExplicitFill || injectedForegroundFill;
  const nextEnclosingId = ownId ?? enclosingId;

  const nextInsideNonVisual = insideNonVisual || NON_VISUAL_CONTAINER_ELEMENTS.has(lowerTag);
  if (!nextInsideNonVisual && DRAWABLE_ELEMENTS.has(lowerTag)) {
    state.hasDrawable = true;
  }

  const childrenOut: string[] = [];
  let checkedFirstVisualChild = false;

  for (let i = 0; i < el.childNodes.length; i += 1) {
    if (state.limitError) return null;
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
        nextInsideMarker,
        nextInheritedFill,
        false,
        viewBox,
        depth + 1,
        nextEnclosingId,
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
  if (typeof rawSvg !== 'string' || rawSvg.trim().length === 0) {
    return { ok: false, error: 'Empty SVG input' };
  }

  if (rawSvg.length > MAX_SVG_INPUT_CHARS) {
    return { ok: false, error: 'SVG exceeds maximum size limit' };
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
    theme,
    elementCount: 0,
    limitError: null,
    refEdges: new Map(),
    rootUseTargets: [],
  };

  const serialized = sanitizeElement(root, state, false, false, false, true, viewBox, 0, null);
  if (state.limitError) {
    return { ok: false, error: state.limitError };
  }
  const useGraphError = validateUseExpansionBudget(state.rootUseTargets, state.refEdges);
  if (useGraphError) {
    return { ok: false, error: useGraphError };
  }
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
