import type { BranchColorKey, MindmapStylePreset } from './studioArtifactTypes';

/**
 * Pure, concrete-hex Mindmap theme resolver shared by the interactive canvas
 * (applied as CSS custom properties) and the zero-foreignObject SVG/PNG export,
 * so what users see on screen is exactly what they export.
 *
 * Every text/fill pair below is verified >= 4.5:1 and every stroke >= 3:1 against
 * its canvas in `mindmapTheme.test.ts` (WCAG AA, most pairs reach AAA).
 */

export type MindmapColorMode = 'light' | 'dark';

export interface MindmapBranchTint {
  /** Connector + spine + border color (non-text, >= 3:1 on canvas). */
  stroke: string;
  /** Soft tinted card fill. */
  fill: string;
  /** Text ink on `fill` (>= 4.5:1). */
  ink: string;
}

export type MindmapEdgeStyle = 'organic' | 'structured';
export type MindmapL1Accent = 'spine' | 'top-rule' | 'border';

export interface MindmapTheme {
  preset: MindmapStylePreset;
  mode: MindmapColorMode;
  canvas: string;
  grid: string;
  rootFill: string;
  rootInk: string;
  cardFill: string;
  cardInk: string;
  cardStroke: string;
  leafFill: string;
  leafInk: string;
  leafStroke: string;
  secondaryInk: string;
  connector: string;
  focusRing: string;
  pillFill: string;
  pillInk: string;
  branches: Record<BranchColorKey, MindmapBranchTint>;
  /** XMind Color Flow tints L1 cards with their branch fill. */
  tintPrimaryCards: boolean;
  /** Connectors inherit branch color (true) or stay neutral ink (false). */
  coloredConnectors: boolean;
  edgeStyle: MindmapEdgeStyle;
  l1Accent: MindmapL1Accent;
  fontFamily: string;
}

export const MINDMAP_FONT_STACK = 'IBM Plex Sans, Segoe UI, Helvetica Neue, Arial, sans-serif';

const LIGHT_BRANCHES: Record<BranchColorKey, MindmapBranchTint> = {
  blue: { stroke: '#2563eb', fill: '#eff6ff', ink: '#1e3a8a' },
  teal: { stroke: '#0d9488', fill: '#f0fdfa', ink: '#115e59' },
  amber: { stroke: '#b45309', fill: '#fffbeb', ink: '#92400e' },
  purple: { stroke: '#7c3aed', fill: '#f5f3ff', ink: '#5b21b6' },
  rose: { stroke: '#be123c', fill: '#fff1f2', ink: '#9f1239' },
  sky: { stroke: '#0369a1', fill: '#f0f9ff', ink: '#075985' },
  neutral: { stroke: '#64748b', fill: '#f8fafc', ink: '#334155' },
};

const DARK_BRANCHES: Record<BranchColorKey, MindmapBranchTint> = {
  blue: { stroke: '#60a5fa', fill: '#13213c', ink: '#dbeafe' },
  teal: { stroke: '#2dd4bf', fill: '#0f2726', ink: '#ccfbf1' },
  amber: { stroke: '#fbbf24', fill: '#2b200e', ink: '#fef3c7' },
  purple: { stroke: '#a78bfa', fill: '#221838', ink: '#ede9fe' },
  rose: { stroke: '#fb7185', fill: '#2e1622', ink: '#ffe4e6' },
  sky: { stroke: '#38bdf8', fill: '#0f2436', ink: '#e0f2fe' },
  neutral: { stroke: '#94a3b8', fill: '#1a1f29', ink: '#e2e8f0' },
};

const ACADEMIC_LIGHT_BRANCHES: Record<BranchColorKey, MindmapBranchTint> = {
  blue: { stroke: '#1d4ed8', fill: '#ffffff', ink: '#1e3a8a' },
  teal: { stroke: '#0f766e', fill: '#ffffff', ink: '#115e59' },
  amber: { stroke: '#b45309', fill: '#ffffff', ink: '#92400e' },
  purple: { stroke: '#6d28d9', fill: '#ffffff', ink: '#5b21b6' },
  rose: { stroke: '#be123c', fill: '#ffffff', ink: '#9f1239' },
  sky: { stroke: '#0369a1', fill: '#ffffff', ink: '#075985' },
  neutral: { stroke: '#57534e', fill: '#ffffff', ink: '#292524' },
};

const ACADEMIC_DARK_BRANCHES: Record<BranchColorKey, MindmapBranchTint> = {
  blue: { stroke: '#93c5fd', fill: '#1c1b18', ink: '#dbeafe' },
  teal: { stroke: '#5eead4', fill: '#1c1b18', ink: '#ccfbf1' },
  amber: { stroke: '#fcd34d', fill: '#1c1b18', ink: '#fef3c7' },
  purple: { stroke: '#c4b5fd', fill: '#1c1b18', ink: '#ede9fe' },
  rose: { stroke: '#fda4af', fill: '#1c1b18', ink: '#ffe4e6' },
  sky: { stroke: '#7dd3fc', fill: '#1c1b18', ink: '#e0f2fe' },
  neutral: { stroke: '#a8a29e', fill: '#1c1b18', ink: '#f5f5f4' },
};

function monoBranches(stroke: string, fill: string, ink: string): Record<BranchColorKey, MindmapBranchTint> {
  const tint: MindmapBranchTint = { stroke, fill, ink };
  return { blue: tint, teal: tint, amber: tint, purple: tint, rose: tint, sky: tint, neutral: tint };
}

const THEMES: Record<MindmapStylePreset, Record<MindmapColorMode, MindmapTheme>> = {
  'apple-minimal': {
    light: {
      preset: 'apple-minimal',
      mode: 'light',
      canvas: '#ffffff',
      grid: '#e2e8f0',
      rootFill: '#0f172a',
      rootInk: '#ffffff',
      cardFill: '#ffffff',
      cardInk: '#0f172a',
      cardStroke: '#cbd5e1',
      leafFill: '#ffffff',
      leafInk: '#0f172a',
      leafStroke: '#e2e8f0',
      secondaryInk: '#475569',
      connector: '#64748b',
      focusRing: '#1d4ed8',
      pillFill: '#eff6ff',
      pillInk: '#1d4ed8',
      branches: LIGHT_BRANCHES,
      tintPrimaryCards: false,
      coloredConnectors: true,
      edgeStyle: 'organic',
      l1Accent: 'spine',
      fontFamily: MINDMAP_FONT_STACK,
    },
    dark: {
      preset: 'apple-minimal',
      mode: 'dark',
      canvas: '#0b0d12',
      grid: '#1f2430',
      rootFill: '#f1f5f9',
      rootInk: '#0b0d12',
      cardFill: '#161920',
      cardInk: '#f1f5f9',
      cardStroke: '#334155',
      leafFill: '#11141a',
      leafInk: '#f1f5f9',
      leafStroke: '#262c38',
      secondaryInk: '#94a3b8',
      connector: '#94a3b8',
      focusRing: '#60a5fa',
      pillFill: '#172554',
      pillInk: '#93c5fd',
      branches: DARK_BRANCHES,
      tintPrimaryCards: false,
      coloredConnectors: true,
      edgeStyle: 'organic',
      l1Accent: 'spine',
      fontFamily: MINDMAP_FONT_STACK,
    },
  },
  'color-branches': {
    light: {
      preset: 'color-branches',
      mode: 'light',
      canvas: '#ffffff',
      grid: '#e2e8f0',
      rootFill: '#0f172a',
      rootInk: '#ffffff',
      cardFill: '#ffffff',
      cardInk: '#0f172a',
      cardStroke: '#cbd5e1',
      leafFill: '#ffffff',
      leafInk: '#0f172a',
      leafStroke: '#e2e8f0',
      secondaryInk: '#475569',
      connector: '#64748b',
      focusRing: '#1d4ed8',
      pillFill: '#eff6ff',
      pillInk: '#1d4ed8',
      branches: LIGHT_BRANCHES,
      tintPrimaryCards: true,
      coloredConnectors: true,
      edgeStyle: 'organic',
      l1Accent: 'border',
      fontFamily: MINDMAP_FONT_STACK,
    },
    dark: {
      preset: 'color-branches',
      mode: 'dark',
      canvas: '#0b0d12',
      grid: '#1f2430',
      rootFill: '#f1f5f9',
      rootInk: '#0b0d12',
      cardFill: '#161920',
      cardInk: '#f1f5f9',
      cardStroke: '#334155',
      leafFill: '#11141a',
      leafInk: '#f1f5f9',
      leafStroke: '#262c38',
      secondaryInk: '#94a3b8',
      connector: '#94a3b8',
      focusRing: '#60a5fa',
      pillFill: '#172554',
      pillInk: '#93c5fd',
      branches: DARK_BRANCHES,
      tintPrimaryCards: true,
      coloredConnectors: true,
      edgeStyle: 'organic',
      l1Accent: 'border',
      fontFamily: MINDMAP_FONT_STACK,
    },
  },
  'academic-structured': {
    light: {
      preset: 'academic-structured',
      mode: 'light',
      canvas: '#fbfaf7',
      grid: '#e7e5e4',
      rootFill: '#1c1917',
      rootInk: '#fafaf9',
      cardFill: '#ffffff',
      cardInk: '#1c1917',
      cardStroke: '#a8a29e',
      leafFill: '#ffffff',
      leafInk: '#292524',
      leafStroke: '#d6d3d1',
      secondaryInk: '#57534e',
      connector: '#57534e',
      focusRing: '#1d4ed8',
      pillFill: '#f5f5f4',
      pillInk: '#1e3a8a',
      branches: ACADEMIC_LIGHT_BRANCHES,
      tintPrimaryCards: false,
      coloredConnectors: false,
      edgeStyle: 'structured',
      l1Accent: 'top-rule',
      fontFamily: MINDMAP_FONT_STACK,
    },
    dark: {
      preset: 'academic-structured',
      mode: 'dark',
      canvas: '#12110f',
      grid: '#292524',
      rootFill: '#f5f5f4',
      rootInk: '#12110f',
      cardFill: '#1c1b18',
      cardInk: '#f5f5f4',
      cardStroke: '#78716c',
      leafFill: '#181714',
      leafInk: '#e7e5e4',
      leafStroke: '#44403c',
      secondaryInk: '#a8a29e',
      connector: '#a8a29e',
      focusRing: '#93c5fd',
      pillFill: '#292524',
      pillInk: '#bfdbfe',
      branches: ACADEMIC_DARK_BRANCHES,
      tintPrimaryCards: false,
      coloredConnectors: false,
      edgeStyle: 'structured',
      l1Accent: 'top-rule',
      fontFamily: MINDMAP_FONT_STACK,
    },
  },
  'monochrome-print': {
    light: {
      preset: 'monochrome-print',
      mode: 'light',
      canvas: '#ffffff',
      grid: '#e5e5e5',
      rootFill: '#111111',
      rootInk: '#ffffff',
      cardFill: '#ffffff',
      cardInk: '#111111',
      cardStroke: '#111111',
      leafFill: '#ffffff',
      leafInk: '#111111',
      leafStroke: '#525252',
      secondaryInk: '#404040',
      connector: '#262626',
      focusRing: '#111111',
      pillFill: '#f5f5f5',
      pillInk: '#111111',
      branches: monoBranches('#262626', '#ffffff', '#111111'),
      tintPrimaryCards: false,
      coloredConnectors: false,
      edgeStyle: 'organic',
      l1Accent: 'border',
      fontFamily: MINDMAP_FONT_STACK,
    },
    dark: {
      preset: 'monochrome-print',
      mode: 'dark',
      canvas: '#000000',
      grid: '#262626',
      rootFill: '#ffffff',
      rootInk: '#000000',
      cardFill: '#0a0a0a',
      cardInk: '#ffffff',
      cardStroke: '#e5e5e5',
      leafFill: '#000000',
      leafInk: '#f5f5f5',
      leafStroke: '#a3a3a3',
      secondaryInk: '#d4d4d4',
      connector: '#d4d4d4',
      focusRing: '#ffffff',
      pillFill: '#171717',
      pillInk: '#ffffff',
      branches: monoBranches('#d4d4d4', '#0a0a0a', '#ffffff'),
      tintPrimaryCards: false,
      coloredConnectors: false,
      edgeStyle: 'organic',
      l1Accent: 'border',
      fontFamily: MINDMAP_FONT_STACK,
    },
  },
};

export function resolveMindmapTheme(
  preset: MindmapStylePreset,
  mode: MindmapColorMode,
): MindmapTheme {
  const byPreset = THEMES[preset] ?? THEMES['apple-minimal'];
  return byPreset[mode === 'dark' ? 'dark' : 'light'];
}

export interface MindmapNodePaint {
  fill: string;
  ink: string;
  stroke: string;
  accent: string;
}

/** Resolves the concrete paint for a node at a given depth + branch color. */
export function resolveMindmapNodePaint(
  theme: MindmapTheme,
  depth: number,
  branch: BranchColorKey,
): MindmapNodePaint {
  const tint = theme.branches[branch] ?? theme.branches.neutral;
  if (depth <= 0) {
    return { fill: theme.rootFill, ink: theme.rootInk, stroke: theme.rootFill, accent: theme.rootFill };
  }
  if (depth === 1) {
    if (theme.tintPrimaryCards) {
      return { fill: tint.fill, ink: tint.ink, stroke: tint.stroke, accent: tint.stroke };
    }
    return { fill: theme.cardFill, ink: theme.cardInk, stroke: theme.cardStroke, accent: tint.stroke };
  }
  return { fill: theme.leafFill, ink: theme.leafInk, stroke: theme.leafStroke, accent: tint.stroke };
}

export function resolveMindmapConnectorColor(theme: MindmapTheme, branch: BranchColorKey): string {
  if (!theme.coloredConnectors) return theme.connector;
  return (theme.branches[branch] ?? theme.branches.neutral).stroke;
}

function channelToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length !== 6) return 0;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (![r, g, b].every((v) => Number.isFinite(v))) return 0;
  return 0.2126 * channelToLinear(r) + 0.7152 * channelToLinear(g) + 0.0722 * channelToLinear(b);
}

/** WCAG 2.x contrast ratio between two `#rrggbb` colors. */
export function mindmapContrastRatio(foreground: string, background: string): number {
  const l1 = relativeLuminance(foreground);
  const l2 = relativeLuminance(background);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}
