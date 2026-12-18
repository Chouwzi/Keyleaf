import { Mark, Node } from '@tiptap/core';

export const FONT_SIZES = ['sm', 'lg', 'xl', 'xxl'] as const;
export const FONT_COLORS = ['red', 'orange', 'green', 'blue', 'purple', 'gray'] as const;

export const FONT_SIZE_CSS: Record<string, string> = {
  sm: '0.85em',
  lg: '1.2em',
  xl: '1.45em',
  xxl: '1.8em',
};
/** Custom point sizes are stored as e.g. "18pt" or "10.5pt". */
export const POINT_SIZE_RE = /^(?:[1-9]\d{0,2})(?:\.\d)?pt$/;
export const MIN_POINT_SIZE = 1;
export const MAX_POINT_SIZE = 400;

/** Parses user input such as "18", "18pt" or "10,5" into a stored size value, or null if invalid. */
export function normalizePointSize(raw: string): string | null {
  const match = raw.trim().toLowerCase().replace(',', '.').match(/^(\d{1,3}(?:\.\d)?)\s*(?:pt)?$/);
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || !(n >= MIN_POINT_SIZE && n <= MAX_POINT_SIZE)) return null;
  return `${n}pt`;
}

export function normalizeFontSizeValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (Object.hasOwn(FONT_SIZE_CSS, raw)) return raw;
  if (!POINT_SIZE_RE.test(raw)) return null;
  const n = Number(raw.slice(0, -2));
  if (!Number.isFinite(n) || !(n >= MIN_POINT_SIZE && n <= MAX_POINT_SIZE)) return null;
  return `${n}pt`;
}

export function fontSizeToCss(value: unknown): string | undefined {
  const normalized = normalizeFontSizeValue(value);
  if (!normalized) return undefined;
  return Object.hasOwn(FONT_SIZE_CSS, normalized) ? FONT_SIZE_CSS[normalized] : normalized;
}

export const FONT_COLOR_CSS: Record<string, string> = {
  red: '#d64545',
  orange: '#d9730d',
  green: '#2e8b57',
  blue: '#2f6fdb',
  purple: '#8a4fd0',
  gray: '#808080',
};

export function normalizeFontColorValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  return Object.hasOwn(FONT_COLOR_CSS, raw) ? raw : null;
}

export function fontColorToCss(value: unknown): string | undefined {
  const normalized = normalizeFontColorValue(value);
  return normalized ? FONT_COLOR_CSS[normalized] : undefined;
}

function createStyleMark(
  name: 'fontSize' | 'textColor',
  dataAttr: string,
  cssProp: string,
  normalize: (raw: unknown) => string | null,
  resolve: (value: string) => string | undefined,
) {
  return Mark.create({
    name,
    addAttributes() {
      return {
        value: {
          default: null,
          parseHTML: (el) => normalize(el.getAttribute(dataAttr)),
          renderHTML: (attrs) => {
            const normalized = normalize(attrs.value);
            const css = normalized ? resolve(normalized) : undefined;
            return normalized && css ? { [dataAttr]: normalized, style: `${cssProp}: ${css}` } : {};
          },
        },
      };
    },
    parseHTML() {
      return [{ tag: `span[${dataAttr}]` }];
    },
    renderHTML({ HTMLAttributes }) {
      return ['span', HTMLAttributes, 0];
    },
  });
}

export const FontSizeMark = createStyleMark(
  'fontSize',
  'data-fs',
  'font-size',
  normalizeFontSizeValue,
  fontSizeToCss,
);
export const TextColorMark = createStyleMark(
  'textColor',
  'data-fc',
  'color',
  normalizeFontColorValue,
  fontColorToCss,
);

const SAFE_STROKE_PATH_RE = /^M\d{1,3} \d{1,3}(?: L\d{1,3} \d{1,3})*$/;
export const MAX_DRAWING_DATA_LENGTH = 32_768;
export const MAX_DRAWING_STROKES = 128;

/** Drawing data format: "color:M1 2 L3 4;color:M5 6 L7 8" in a 320x160 viewBox. */
export function parseStrokes(data: string): { color: string; d: string }[] {
  if (typeof data !== 'string' || !data || data.length > MAX_DRAWING_DATA_LENGTH) return [];
  const out: { color: string; d: string }[] = [];
  for (const part of data.split(';')) {
    if (out.length >= MAX_DRAWING_STROKES) break;
    const pieces = part.split(':');
    if (pieces.length !== 2) continue;
    const rawColor = pieces[0] ?? '';
    const d = (pieces[1] ?? '').trim();
    const color = rawColor === '' ? '' : normalizeFontColorValue(rawColor);
    if (color === null || !SAFE_STROKE_PATH_RE.test(d)) continue;
    out.push({ color, d });
  }
  return out;
}

/** Canonicalizes drawing stroke data so only safe allowlisted tokens survive parsing/serialization. */
export function normalizeDrawingData(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return parseStrokes(raw)
    .map((stroke) => `${stroke.color}:${stroke.d}`)
    .join(';');
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export const InlineDrawingNode = Node.create({
  name: 'inlineDrawing',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      data: {
        default: '',
        parseHTML: (el) => normalizeDrawingData(el.getAttribute('data-vn-draw')),
        renderHTML: (attrs) => {
          const clean = normalizeDrawingData(attrs.data);
          return clean ? { 'data-vn-draw': clean } : {};
        },
      },
    };
  },
  parseHTML() {
    return [{ tag: 'svg[data-vn-draw]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    const cleanData = normalizeDrawingData(node.attrs.data);
    return [
      `${SVG_NS} svg`,
      { ...HTMLAttributes, class: 'vn-drawing', viewBox: '0 0 320 160', role: 'img', 'aria-label': 'Drawing' },
      ...parseStrokes(cleanData).map((stroke) => [
        `${SVG_NS} path`,
        { d: stroke.d, stroke: fontColorToCss(stroke.color) ?? 'currentColor' },
      ]),
    ];
  },
});
