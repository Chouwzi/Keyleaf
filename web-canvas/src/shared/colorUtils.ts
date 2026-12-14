export interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface HsvaColor {
  h: number;
  s: number;
  v: number;
  a: number;
}

export const PRESET_HIGHLIGHT_COLORS = ['amber', 'blue', 'green', 'rose', 'purple'] as const;

export type PresetHighlightColor = (typeof PRESET_HIGHLIGHT_COLORS)[number];
export type CustomHighlightHex = `#${string}`;
export type HighlightColor = PresetHighlightColor | CustomHighlightHex;

const PRESET_HIGHLIGHT_SET: ReadonlySet<string> = new Set(PRESET_HIGHLIGHT_COLORS);
const CUSTOM_HIGHLIGHT_HEX_RE = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function isPresetHighlightColor(value: unknown): value is PresetHighlightColor {
  return typeof value === 'string' && PRESET_HIGHLIGHT_SET.has(value);
}

export function isCustomHighlightHex(value: unknown): value is CustomHighlightHex {
  return typeof value === 'string' && CUSTOM_HIGHLIGHT_HEX_RE.test(value.trim());
}

export function isHighlightColor(value: unknown): value is HighlightColor {
  return isPresetHighlightColor(value) || isCustomHighlightHex(value);
}

export function normalizeHighlightColor(value: unknown): HighlightColor {
  if (isPresetHighlightColor(value)) return value;
  if (isCustomHighlightHex(value)) {
    const lower = value.trim().toLowerCase();
    if (lower.length === 9 && lower.endsWith('ff')) {
      return lower.slice(0, 7) as CustomHighlightHex;
    }
    return lower as CustomHighlightHex;
  }
  return 'amber';
}

export function parseHexColor(raw: string): RgbaColor | null {
  const cleaned = raw.trim().replace(/^#/, '');
  if (!/^[0-9a-f]+$/i.test(cleaned)) return null;

  if (cleaned.length === 3 || cleaned.length === 4) {
    const r = Number.parseInt(cleaned[0]! + cleaned[0]!, 16);
    const g = Number.parseInt(cleaned[1]! + cleaned[1]!, 16);
    const b = Number.parseInt(cleaned[2]! + cleaned[2]!, 16);
    const a = cleaned.length === 4 ? Number.parseInt(cleaned[3]! + cleaned[3]!, 16) / 255 : 1;
    return { r, g, b, a };
  }

  if (cleaned.length === 6 || cleaned.length === 8) {
    const r = Number.parseInt(cleaned.slice(0, 2), 16);
    const g = Number.parseInt(cleaned.slice(2, 4), 16);
    const b = Number.parseInt(cleaned.slice(4, 6), 16);
    const a = cleaned.length === 8 ? Number.parseInt(cleaned.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }

  return null;
}

function byteToHex(value: number): string {
  return Math.round(clampNumber(value, 0, 255))
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();
}

export function rgbaToHex(
  rgba: RgbaColor,
  options: { includeAlpha?: boolean } = {},
): CustomHighlightHex {
  const base = `#${byteToHex(rgba.r)}${byteToHex(rgba.g)}${byteToHex(rgba.b)}`;
  const alpha = clampNumber(rgba.a, 0, 1);
  if (options.includeAlpha !== false && alpha < 0.996) {
    return `${base}${byteToHex(alpha * 255)}` as CustomHighlightHex;
  }
  return base as CustomHighlightHex;
}

export function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  const rn = clampNumber(r, 0, 255) / 255;
  const gn = clampNumber(g, 0, 255) / 255;
  const bn = clampNumber(b, 0, 255) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let h = 0;
  if (delta > 0) {
    if (max === rn) {
      h = 60 * (((gn - bn) / delta) % 6);
    } else if (max === gn) {
      h = 60 * ((bn - rn) / delta + 2);
    } else {
      h = 60 * ((rn - gn) / delta + 4);
    }
  }
  if (h < 0) h += 360;
  const s = max === 0 ? 0 : (delta / max) * 100;
  const v = max * 100;
  return { h, s, v };
}

export function hsvToRgb(h: number, s: number, v: number): { r: number; g: number; b: number } {
  const hn = ((h % 360) + 360) % 360;
  const sn = clampNumber(s, 0, 100) / 100;
  const vn = clampNumber(v, 0, 100) / 100;
  const c = vn * sn;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = vn - c;

  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hn < 60) {
    r1 = c;
    g1 = x;
  } else if (hn < 120) {
    r1 = x;
    g1 = c;
  } else if (hn < 180) {
    g1 = c;
    b1 = x;
  } else if (hn < 240) {
    g1 = x;
    b1 = c;
  } else if (hn < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }

  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

export interface ResolvedHighlightCssColors {
  bg: string;
  border: string;
  swatchBg: string;
  swatchBorder: string;
  ring: string;
}

export function resolveHighlightCssColors(color: HighlightColor): ResolvedHighlightCssColors {
  const normalized = normalizeHighlightColor(color);
  if (isPresetHighlightColor(normalized)) {
    return {
      bg: `var(--hl-${normalized}-bg)`,
      border: `var(--hl-${normalized}-border)`,
      swatchBg: `var(--hl-${normalized}-bg)`,
      swatchBorder: `var(--hl-${normalized}-border)`,
      ring: `var(--hl-${normalized}-border)`,
    };
  }
  const parsed = parseHexColor(normalized) ?? { r: 217, g: 119, b: 6, a: 1 };
  const alpha = clampNumber(parsed.a, 0, 1);
  const bgAlpha = Number((0.28 * alpha).toFixed(3));
  const borderAlpha = Number((0.2 + 0.8 * alpha).toFixed(3));
  const swatchAlpha = Number(alpha.toFixed(3));
  const rgbPrefix = `${parsed.r}, ${parsed.g}, ${parsed.b}`;
  return {
    bg: `rgba(${rgbPrefix}, ${bgAlpha})`,
    border: `rgba(${rgbPrefix}, ${borderAlpha})`,
    swatchBg: `rgba(${rgbPrefix}, ${swatchAlpha})`,
    swatchBorder: `rgba(${rgbPrefix}, ${borderAlpha})`,
    ring: `rgb(${rgbPrefix})`,
  };
}
