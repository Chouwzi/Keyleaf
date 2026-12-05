import type { AppTheme } from '../../bridge-client/types';

export type ChartType =
  | 'bar'
  | 'horizontal_bar'
  | 'line'
  | 'area'
  | 'pie'
  | 'donut'
  | 'scatter'
  | 'radar';

export interface ChartSeries {
  name: string;
  values?: number[];
  points?: Array<{ x: number; y: number; label?: string }>;
  color?: string;
}

export interface ChartSpec {
  chartType: ChartType;
  title?: string;
  subtitle?: string;
  xLabel?: string;
  yLabel?: string;
  unit?: string;
  labels?: string[];
  series: ChartSeries[];
}

export type ChartRenderResult =
  | { ok: true; svgHtml: string; title: string | null; chartType: ChartType }
  | { ok: false; error: string };

const VALID_CHART_TYPES: ReadonlySet<string> = new Set<ChartType>([
  'bar',
  'horizontal_bar',
  'line',
  'area',
  'pie',
  'donut',
  'scatter',
  'radar',
]);

const LIGHT_CHART_PALETTE = [
  '#2563eb',
  '#0d9488',
  '#d97706',
  '#7c3aed',
  '#db2777',
  '#0284c7',
] as const;

const DARK_CHART_PALETTE = [
  '#60a5fa',
  '#2dd4bf',
  '#fbbf24',
  '#a78bfa',
  '#f472b6',
  '#38bdf8',
] as const;

const SAFE_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|rgb\([\d\s,.%]+\)|hsl\([\d\s,.%deg]+\)|var\(--[a-zA-Z0-9-]+(?:\s*,\s*#[0-9a-fA-F]{3,8})?\))$/;

const SVG_WIDTH = 680;
const SVG_HEIGHT = 380;

interface ThemeColors {
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  gridLine: string;
  axisLine: string;
  surfaceBg: string;
  palette: readonly string[];
}

function getThemeColors(theme: AppTheme): ThemeColors {
  const isDark = theme === 'dark';
  const fallbacks = isDark ? DARK_CHART_PALETTE : LIGHT_CHART_PALETTE;
  return {
    textPrimary: `var(--text-primary, ${isDark ? '#f1f5f9' : '#0f172a'})`,
    textSecondary: `var(--text-secondary, ${isDark ? '#94a3b8' : '#475569'})`,
    textMuted: `var(--text-muted, ${isDark ? '#848d9e' : '#64748b'})`,
    gridLine: `var(--border-hairline, ${isDark ? '#232a38' : '#e2e8f0'})`,
    axisLine: `var(--border-strong, ${isDark ? '#646e82' : '#858f9f'})`,
    surfaceBg: `var(--bg-elevated, ${isDark ? '#161920' : '#ffffff'})`,
    palette: fallbacks.map((hex, i) => `var(--chart-${i + 1}, ${hex})`),
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function makeScopePrefix(scopeId: string): string {
  const slug = scopeId
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `vn_chart_${slug || 'vis'}_`;
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json|chart)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i);
  if (match?.[1] !== undefined) {
    return match[1].trim();
  }
  return trimmed;
}

function fmtCoord(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
  }
  if (abs >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (abs >= 10_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  if (Number.isInteger(value)) return String(value);
  return Number(value.toFixed(2)).toString();
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}...`;
}

function resolveSeriesColor(series: ChartSeries, index: number, colors: ThemeColors): string {
  const custom = series.color?.trim();
  if (custom && SAFE_COLOR_RE.test(custom)) {
    return custom;
  }
  return colors.palette[index % colors.palette.length] ?? '#2563eb';
}

function niceNum(range: number, round: boolean): number {
  if (range <= 0 || !Number.isFinite(range)) return 1;
  const exponent = Math.floor(Math.log10(range));
  const fraction = range / Math.pow(10, exponent);
  let niceFraction: number;
  if (round) {
    if (fraction < 1.5) niceFraction = 1;
    else if (fraction < 3) niceFraction = 2;
    else if (fraction < 7) niceFraction = 5;
    else niceFraction = 10;
  } else {
    if (fraction <= 1) niceFraction = 1;
    else if (fraction <= 2) niceFraction = 2;
    else if (fraction <= 5) niceFraction = 5;
    else niceFraction = 10;
  }
  return niceFraction * Math.pow(10, exponent);
}

export interface NiceTicks {
  min: number;
  max: number;
  step: number;
  ticks: number[];
}

function computeNiceTicks(minVal: number, maxVal: number, targetTickCount = 5): NiceTicks {
  let lo = Number.isFinite(minVal) ? minVal : 0;
  let hi = Number.isFinite(maxVal) ? maxVal : 1;

  if (lo > hi) {
    const tmp = lo;
    lo = hi;
    hi = tmp;
  }

  if (lo === hi) {
    if (lo === 0) {
      lo = 0;
      hi = 1;
    } else if (lo > 0) {
      lo = 0;
      hi = hi * 1.2;
    } else {
      lo = lo * 1.2;
      hi = 0;
    }
  }

  const range = niceNum(hi - lo, false);
  const step = niceNum(range / Math.max(1, targetTickCount - 1), true);
  const niceMin = Math.floor(lo / step) * step;
  const niceMax = Math.ceil(hi / step) * step;

  const ticks: number[] = [];
  const count = Math.min(20, Math.round((niceMax - niceMin) / step));
  for (let i = 0; i <= count; i += 1) {
    const raw = niceMin + i * step;
    const cleaned = Number(raw.toFixed(10));
    ticks.push(Object.is(cleaned, -0) ? 0 : cleaned);
  }
  if (ticks.length < 2) {
    ticks.push(niceMax);
  }

  return {
    min: ticks[0] ?? niceMin,
    max: ticks[ticks.length - 1] ?? niceMax,
    step,
    ticks,
  };
}

function renderHeader(spec: ChartSpec, colors: ThemeColors): { markup: string; bottomY: number } {
  const parts: string[] = [];
  let bottomY = 18;
  const title = spec.title?.trim();
  const subtitle = spec.subtitle?.trim();

  if (title) {
    parts.push(
      `<text x="24" y="28" fill="${colors.textPrimary}" font-size="15" font-weight="600" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(title, 66))}</text>`,
    );
    bottomY = 40;
  }
  if (subtitle) {
    const y = title ? 46 : 28;
    parts.push(
      `<text x="24" y="${y}" fill="${colors.textMuted}" font-size="11.5" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(subtitle, 84))}</text>`,
    );
    bottomY = y + 12;
  }
  return { markup: parts.join(''), bottomY };
}

function renderHorizontalLegend(
  series: ChartSeries[],
  colors: ThemeColors,
  y: number,
): { markup: string; height: number } {
  const named = series.filter((s) => s.name.trim().length > 0);
  if (named.length <= 1 && series.length <= 1) {
    return { markup: '', height: 0 };
  }

  const maxPerRow = Math.min(series.length, 4);
  const itemWidth = Math.floor((SVG_WIDTH - 48) / Math.max(1, maxPerRow));
  const parts: string[] = [];

  for (let i = 0; i < Math.min(series.length, 6); i += 1) {
    const item = series[i];
    if (!item) continue;
    const row = Math.floor(i / maxPerRow);
    const col = i % maxPerRow;
    const x = 24 + col * itemWidth;
    const rowY = y + row * 18;
    const color = resolveSeriesColor(item, i, colors);
    parts.push(
      `<rect x="${x}" y="${rowY}" width="10" height="10" rx="2.5" fill="${color}" />`,
      `<text x="${x + 15}" y="${rowY + 9}" fill="${colors.textSecondary}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(item.name || `Series ${i + 1}`, 22))}</text>`,
    );
  }

  const rows = Math.ceil(Math.min(series.length, 6) / maxPerRow);
  return { markup: parts.join(''), height: rows * 18 + 6 };
}

function getCategoryLabels(spec: ChartSpec, count: number): string[] {
  const result: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const label = spec.labels?.[i];
    result.push(typeof label === 'string' && label.trim().length > 0 ? label.trim() : `${i + 1}`);
  }
  return result;
}

function getSeriesValues(series: ChartSeries): number[] {
  if (!Array.isArray(series.values)) return [];
  return series.values.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0));
}

function renderBarChart(spec: ChartSpec, colors: ThemeColors, prefix: string): string {
  const header = renderHeader(spec, colors);
  const legend = renderHorizontalLegend(spec.series, colors, header.bottomY + 2);

  const count = Math.max(
    spec.labels?.length ?? 0,
    ...spec.series.map((s) => s.values?.length ?? 0),
  );
  const labels = getCategoryLabels(spec, count);
  const seriesValues = spec.series.map(getSeriesValues);

  let minVal = 0;
  let maxVal = 0;
  for (const vals of seriesValues) {
    for (const v of vals) {
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  const tickInfo = computeNiceTicks(minVal, maxVal, 5);

  const left = spec.yLabel ? 76 : 58;
  const right = 24;
  const top = header.bottomY + legend.height + 12;
  const bottom = spec.xLabel ? 56 : 40;
  const plotW = SVG_WIDTH - left - right;
  const plotH = SVG_HEIGHT - top - bottom;
  const span = tickInfo.max - tickInfo.min || 1;
  const mapY = (v: number): number => top + plotH - ((v - tickInfo.min) / span) * plotH;
  const zeroY = mapY(Math.max(tickInfo.min, Math.min(tickInfo.max, 0)));

  const parts: string[] = [
    `<defs><clipPath id="${prefix}clip"><rect x="${left}" y="${top}" width="${plotW}" height="${plotH}" /></clipPath></defs>`,
    header.markup,
    legend.markup,
  ];

  // Grid & Y ticks
  for (const t of tickInfo.ticks) {
    const y = mapY(t);
    const isZero = t === 0;
    const dashAttr = isZero ? '' : ' stroke-dasharray="3 3"';
    parts.push(
      `<line x1="${left}" y1="${fmtCoord(y)}" x2="${left + plotW}" y2="${fmtCoord(y)}" stroke="${isZero ? colors.axisLine : colors.gridLine}" stroke-width="${isZero ? 1.2 : 1}"${dashAttr} />`,
      `<text x="${left - 8}" y="${fmtCoord(y + 4)}" text-anchor="end" fill="${colors.textMuted}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(formatNumber(t))}</text>`,
    );
  }

  // Y axis
  parts.push(
    `<line x1="${left}" y1="${top}" x2="${left}" y2="${top + plotH}" stroke="${colors.axisLine}" stroke-width="1" />`,
  );

  // Grouped bars
  const groupW = plotW / Math.max(1, count);
  const groupPad = Math.min(18, groupW * 0.18);
  const innerW = Math.max(4, groupW - groupPad * 2);
  const seriesCount = spec.series.length;
  const barGap = seriesCount > 1 ? Math.min(4, innerW * 0.08) : 0;
  const barW = Math.max(4, (innerW - barGap * (seriesCount - 1)) / seriesCount);

  const bars: string[] = [];
  for (let c = 0; c < count; c += 1) {
    const groupX = left + c * groupW + groupPad;
    for (let s = 0; s < seriesCount; s += 1) {
      const seriesItem = spec.series[s];
      if (!seriesItem) continue;
      const val = seriesValues[s]?.[c] ?? 0;
      const barX = groupX + s * (barW + barGap);
      const valY = mapY(val);
      const barTop = Math.min(valY, zeroY);
      const barH = Math.max(1, Math.abs(valY - zeroY));
      const color = resolveSeriesColor(seriesItem, s, colors);
      bars.push(
        `<rect x="${fmtCoord(barX)}" y="${fmtCoord(barTop)}" width="${fmtCoord(barW)}" height="${fmtCoord(barH)}" rx="3" fill="${color}" />`,
      );
    }

    const labelX = left + c * groupW + groupW / 2;
    const maxChars = Math.max(5, Math.floor(groupW / 7));
    parts.push(
      `<text x="${fmtCoord(labelX)}" y="${top + plotH + 18}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(labels[c] ?? '', maxChars))}</text>`,
    );
  }

  parts.push(`<g clip-path="url(#${prefix}clip)">${bars.join('')}</g>`);

  if (spec.xLabel) {
    parts.push(
      `<text x="${fmtCoord(left + plotW / 2)}" y="${SVG_HEIGHT - 12}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11.5" font-weight="500" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(spec.xLabel)}</text>`,
    );
  }
  if (spec.yLabel) {
    const yText = spec.unit ? `${spec.yLabel} (${spec.unit})` : spec.yLabel;
    parts.push(
      `<text x="18" y="${fmtCoord(top + plotH / 2)}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11.5" font-weight="500" font-family="var(--font-sans, system-ui, sans-serif)" transform="rotate(-90 18 ${fmtCoord(top + plotH / 2)})">${escapeXml(yText)}</text>`,
    );
  }

  return parts.join('');
}

function renderHorizontalBarChart(spec: ChartSpec, colors: ThemeColors, prefix: string): string {
  const header = renderHeader(spec, colors);
  const legend = renderHorizontalLegend(spec.series, colors, header.bottomY + 2);

  const count = Math.max(
    spec.labels?.length ?? 0,
    ...spec.series.map((s) => s.values?.length ?? 0),
  );
  const labels = getCategoryLabels(spec, count);
  const seriesValues = spec.series.map(getSeriesValues);

  let minVal = 0;
  let maxVal = 0;
  for (const vals of seriesValues) {
    for (const v of vals) {
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  const tickInfo = computeNiceTicks(minVal, maxVal, 5);

  const left = 136;
  const right = 54;
  const top = header.bottomY + legend.height + 12;
  const bottom = spec.xLabel ? 52 : 36;
  const plotW = SVG_WIDTH - left - right;
  const plotH = SVG_HEIGHT - top - bottom;
  const span = tickInfo.max - tickInfo.min || 1;
  const mapX = (v: number): number => left + ((v - tickInfo.min) / span) * plotW;
  const zeroX = mapX(Math.max(tickInfo.min, Math.min(tickInfo.max, 0)));

  const parts: string[] = [
    `<defs><clipPath id="${prefix}clip"><rect x="${left}" y="${top}" width="${plotW}" height="${plotH}" /></clipPath></defs>`,
    header.markup,
    legend.markup,
  ];

  // Vertical grid & X ticks
  for (const t of tickInfo.ticks) {
    const x = mapX(t);
    const isZero = t === 0;
    const dashAttr = isZero ? '' : ' stroke-dasharray="3 3"';
    parts.push(
      `<line x1="${fmtCoord(x)}" y1="${top}" x2="${fmtCoord(x)}" y2="${top + plotH}" stroke="${isZero ? colors.axisLine : colors.gridLine}" stroke-width="${isZero ? 1.2 : 1}"${dashAttr} />`,
      `<text x="${fmtCoord(x)}" y="${top + plotH + 16}" text-anchor="middle" fill="${colors.textMuted}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(formatNumber(t))}</text>`,
    );
  }

  // Bottom axis
  parts.push(
    `<line x1="${left}" y1="${top + plotH}" x2="${left + plotW}" y2="${top + plotH}" stroke="${colors.axisLine}" stroke-width="1" />`,
  );

  const rowH = plotH / Math.max(1, count);
  const rowPad = Math.min(10, rowH * 0.18);
  const innerH = Math.max(4, rowH - rowPad * 2);
  const seriesCount = spec.series.length;
  const barGap = seriesCount > 1 ? Math.min(4, innerH * 0.1) : 0;
  const barH = Math.max(4, (innerH - barGap * (seriesCount - 1)) / seriesCount);

  const bars: string[] = [];
  const valueTexts: string[] = [];

  for (let c = 0; c < count; c += 1) {
    const rowY = top + c * rowH + rowPad;
    const labelY = top + c * rowH + rowH / 2 + 4;
    parts.push(
      `<text x="${left - 10}" y="${fmtCoord(labelY)}" text-anchor="end" fill="${colors.textSecondary}" font-size="11.5" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(labels[c] ?? '', 18))}</text>`,
    );

    for (let s = 0; s < seriesCount; s += 1) {
      const seriesItem = spec.series[s];
      if (!seriesItem) continue;
      const val = seriesValues[s]?.[c] ?? 0;
      const barY = rowY + s * (barH + barGap);
      const valX = mapX(val);
      const barLeft = Math.min(valX, zeroX);
      const barW = Math.max(1, Math.abs(valX - zeroX));
      const color = resolveSeriesColor(seriesItem, s, colors);
      bars.push(
        `<rect x="${fmtCoord(barLeft)}" y="${fmtCoord(barY)}" width="${fmtCoord(barW)}" height="${fmtCoord(barH)}" rx="3" fill="${color}" />`,
      );

      if (seriesCount <= 2) {
        const textAnchor = val >= 0 ? 'start' : 'end';
        const textX = val >= 0 ? Math.min(SVG_WIDTH - 6, valX + 5) : Math.max(left + 4, valX - 5);
        const formatted = spec.unit ? `${formatNumber(val)} ${spec.unit}` : formatNumber(val);
        valueTexts.push(
          `<text x="${fmtCoord(textX)}" y="${fmtCoord(barY + barH / 2 + 3.5)}" text-anchor="${textAnchor}" fill="${colors.textMuted}" font-size="10.5" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(formatted)}</text>`,
        );
      }
    }
  }

  parts.push(`<g clip-path="url(#${prefix}clip)">${bars.join('')}</g>`, valueTexts.join(''));

  if (spec.xLabel) {
    parts.push(
      `<text x="${fmtCoord(left + plotW / 2)}" y="${SVG_HEIGHT - 12}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11.5" font-weight="500" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(spec.xLabel)}</text>`,
    );
  }

  return parts.join('');
}

function renderLineOrAreaChart(
  spec: ChartSpec,
  colors: ThemeColors,
  prefix: string,
  isArea: boolean,
): string {
  const header = renderHeader(spec, colors);
  const legend = renderHorizontalLegend(spec.series, colors, header.bottomY + 2);

  const count = Math.max(
    spec.labels?.length ?? 0,
    ...spec.series.map((s) => s.values?.length ?? 0),
  );
  const labels = getCategoryLabels(spec, count);
  const seriesValues = spec.series.map(getSeriesValues);

  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  for (const vals of seriesValues) {
    for (const v of vals) {
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    minVal = 0;
    maxVal = 1;
  }
  if (isArea && minVal > 0) {
    minVal = 0;
  }
  const tickInfo = computeNiceTicks(minVal, maxVal, 5);

  const left = spec.yLabel ? 76 : 58;
  const right = 26;
  const top = header.bottomY + legend.height + 12;
  const bottom = spec.xLabel ? 56 : 40;
  const plotW = SVG_WIDTH - left - right;
  const plotH = SVG_HEIGHT - top - bottom;
  const span = tickInfo.max - tickInfo.min || 1;
  const mapX = (index: number): number =>
    count <= 1 ? left + plotW / 2 : left + (index / (count - 1)) * plotW;
  const mapY = (v: number): number => top + plotH - ((v - tickInfo.min) / span) * plotH;
  const baselineY = mapY(Math.max(tickInfo.min, Math.min(tickInfo.max, 0)));

  const defsParts: string[] = [
    `<clipPath id="${prefix}clip"><rect x="${left - 6}" y="${top - 6}" width="${plotW + 12}" height="${plotH + 12}" /></clipPath>`,
  ];
  if (isArea) {
    for (let s = 0; s < spec.series.length; s += 1) {
      const seriesItem = spec.series[s];
      if (!seriesItem) continue;
      const color = resolveSeriesColor(seriesItem, s, colors);
      defsParts.push(
        `<linearGradient id="${prefix}area_${s}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${color}" stop-opacity="0.3" /><stop offset="100%" stop-color="${color}" stop-opacity="0.03" /></linearGradient>`,
      );
    }
  }

  const parts: string[] = [`<defs>${defsParts.join('')}</defs>`, header.markup, legend.markup];

  // Grid & Y ticks
  for (const t of tickInfo.ticks) {
    const y = mapY(t);
    const isZero = t === 0;
    const dashAttr = isZero ? '' : ' stroke-dasharray="3 3"';
    parts.push(
      `<line x1="${left}" y1="${fmtCoord(y)}" x2="${left + plotW}" y2="${fmtCoord(y)}" stroke="${isZero ? colors.axisLine : colors.gridLine}" stroke-width="${isZero ? 1.2 : 1}"${dashAttr} />`,
      `<text x="${left - 8}" y="${fmtCoord(y + 4)}" text-anchor="end" fill="${colors.textMuted}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(formatNumber(t))}</text>`,
    );
  }

  // Axes
  parts.push(
    `<line x1="${left}" y1="${top}" x2="${left}" y2="${top + plotH}" stroke="${colors.axisLine}" stroke-width="1" />`,
    `<line x1="${left}" y1="${top + plotH}" x2="${left + plotW}" y2="${top + plotH}" stroke="${colors.axisLine}" stroke-width="1" />`,
  );

  // X labels (thin out if many categories)
  const stepLabel = Math.max(1, Math.ceil(count / 8));
  for (let c = 0; c < count; c += stepLabel) {
    const x = mapX(c);
    parts.push(
      `<text x="${fmtCoord(x)}" y="${top + plotH + 18}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(labels[c] ?? '', 12))}</text>`,
    );
  }

  const seriesMarkup: string[] = [];
  for (let s = 0; s < spec.series.length; s += 1) {
    const seriesItem = spec.series[s];
    const vals = seriesValues[s];
    if (!seriesItem || !vals || vals.length === 0) continue;

    const color = resolveSeriesColor(seriesItem, s, colors);
    const coords = vals.map((v, idx) => ({ x: mapX(idx), y: mapY(v) }));
    const pointsAttr = coords.map((p) => `${fmtCoord(p.x)},${fmtCoord(p.y)}`).join(' ');

    if (isArea && coords.length >= 2) {
      const first = coords[0];
      const last = coords[coords.length - 1];
      if (first && last) {
        const lineCommands = coords
          .map((p, idx) => `${idx === 0 ? 'M' : 'L'}${fmtCoord(p.x)},${fmtCoord(p.y)}`)
          .join(' ');
        const areaD = `${lineCommands} L${fmtCoord(last.x)},${fmtCoord(baselineY)} L${fmtCoord(first.x)},${fmtCoord(baselineY)} Z`;
        seriesMarkup.push(`<path d="${areaD}" fill="url(#${prefix}area_${s})" />`);
      }
    }

    if (coords.length >= 2) {
      seriesMarkup.push(
        `<polyline points="${pointsAttr}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />`,
      );
    }

    for (const p of coords) {
      seriesMarkup.push(
        `<circle cx="${fmtCoord(p.x)}" cy="${fmtCoord(p.y)}" r="3.8" fill="${color}" stroke="${colors.surfaceBg}" stroke-width="1.5" />`,
      );
    }
  }

  parts.push(`<g clip-path="url(#${prefix}clip)">${seriesMarkup.join('')}</g>`);

  if (spec.xLabel) {
    parts.push(
      `<text x="${fmtCoord(left + plotW / 2)}" y="${SVG_HEIGHT - 12}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11.5" font-weight="500" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(spec.xLabel)}</text>`,
    );
  }
  if (spec.yLabel) {
    const yText = spec.unit ? `${spec.yLabel} (${spec.unit})` : spec.yLabel;
    parts.push(
      `<text x="18" y="${fmtCoord(top + plotH / 2)}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11.5" font-weight="500" font-family="var(--font-sans, system-ui, sans-serif)" transform="rotate(-90 18 ${fmtCoord(top + plotH / 2)})">${escapeXml(yText)}</text>`,
    );
  }

  return parts.join('');
}

function renderPieOrDonutChart(
  spec: ChartSpec,
  colors: ThemeColors,
  isDonut: boolean,
): string | null {
  const firstSeries = spec.series[0];
  if (!firstSeries) return null;
  const rawValues = getSeriesValues(firstSeries);
  const slices = rawValues
    .map((v, idx) => ({
      value: Math.max(0, v),
      label: spec.labels?.[idx]?.trim() || `Item ${idx + 1}`,
      color: colors.palette[idx % colors.palette.length] ?? '#2563eb',
    }))
    .filter((s) => s.value > 0);

  const total = slices.reduce((sum, s) => sum + s.value, 0);
  if (total <= 0 || slices.length === 0) {
    return null;
  }

  const header = renderHeader(spec, colors);
  const top = header.bottomY + 10;
  const availH = SVG_HEIGHT - top - 20;
  const cx = 195;
  const cy = top + availH / 2;
  const outerR = Math.min(118, availH / 2 - 6);
  const innerR = isDonut ? outerR * 0.56 : 0;

  const parts: string[] = [header.markup];

  if (slices.length === 1) {
    const only = slices[0];
    if (only) {
      if (isDonut) {
        const ringStroke = outerR - innerR;
        const midR = innerR + ringStroke / 2;
        parts.push(
          `<circle cx="${fmtCoord(cx)}" cy="${fmtCoord(cy)}" r="${fmtCoord(midR)}" fill="none" stroke="${only.color}" stroke-width="${fmtCoord(ringStroke)}" />`,
        );
      } else {
        parts.push(
          `<circle cx="${fmtCoord(cx)}" cy="${fmtCoord(cy)}" r="${fmtCoord(outerR)}" fill="${only.color}" />`,
        );
      }
    }
  } else {
    let startAngle = -Math.PI / 2;
    for (const slice of slices) {
      const sweep = (slice.value / total) * Math.PI * 2;
      const endAngle = startAngle + sweep;
      const largeArc = sweep > Math.PI ? 1 : 0;

      const x1 = cx + outerR * Math.cos(startAngle);
      const y1 = cy + outerR * Math.sin(startAngle);
      const x2 = cx + outerR * Math.cos(endAngle);
      const y2 = cy + outerR * Math.sin(endAngle);

      let pathD: string;
      if (isDonut) {
        const ix1 = cx + innerR * Math.cos(endAngle);
        const iy1 = cy + innerR * Math.sin(endAngle);
        const ix2 = cx + innerR * Math.cos(startAngle);
        const iy2 = cy + innerR * Math.sin(startAngle);
        pathD = [
          `M${fmtCoord(x1)},${fmtCoord(y1)}`,
          `A${fmtCoord(outerR)},${fmtCoord(outerR)} 0 ${largeArc} 1 ${fmtCoord(x2)},${fmtCoord(y2)}`,
          `L${fmtCoord(ix1)},${fmtCoord(iy1)}`,
          `A${fmtCoord(innerR)},${fmtCoord(innerR)} 0 ${largeArc} 0 ${fmtCoord(ix2)},${fmtCoord(iy2)}`,
          'Z',
        ].join(' ');
      } else {
        pathD = [
          `M${fmtCoord(cx)},${fmtCoord(cy)}`,
          `L${fmtCoord(x1)},${fmtCoord(y1)}`,
          `A${fmtCoord(outerR)},${fmtCoord(outerR)} 0 ${largeArc} 1 ${fmtCoord(x2)},${fmtCoord(y2)}`,
          'Z',
        ].join(' ');
      }

      parts.push(
        `<path d="${pathD}" fill="${slice.color}" stroke="${colors.surfaceBg}" stroke-width="1.8" />`,
      );
      startAngle = endAngle;
    }
  }

  if (isDonut) {
    const totalLabel = spec.unit ? `${formatNumber(total)} ${spec.unit}` : formatNumber(total);
    parts.push(
      `<text x="${fmtCoord(cx)}" y="${fmtCoord(cy - 2)}" text-anchor="middle" fill="${colors.textPrimary}" font-size="16" font-weight="700" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(totalLabel)}</text>`,
      `<text x="${fmtCoord(cx)}" y="${fmtCoord(cy + 16)}" text-anchor="middle" fill="${colors.textMuted}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(firstSeries.name || 'Total', 14))}</text>`,
    );
  }

  // Right-side legend with percentages
  const legendX = 356;
  const maxLegendItems = Math.min(slices.length, 9);
  const rowHeight = Math.min(28, Math.max(20, availH / Math.max(1, maxLegendItems)));
  const legendStartY = Math.max(top + 8, cy - (maxLegendItems * rowHeight) / 2);

  for (let i = 0; i < maxLegendItems; i += 1) {
    const slice = slices[i];
    if (!slice) continue;
    const rowY = legendStartY + i * rowHeight;
    const pct = ((slice.value / total) * 100).toFixed(1).replace(/\.0$/, '');
    const valueText = spec.unit
      ? `${formatNumber(slice.value)} ${spec.unit} (${pct}%)`
      : `${formatNumber(slice.value)} (${pct}%)`;
    parts.push(
      `<rect x="${legendX}" y="${fmtCoord(rowY)}" width="11" height="11" rx="2.5" fill="${slice.color}" />`,
      `<text x="${legendX + 18}" y="${fmtCoord(rowY + 9.5)}" fill="${colors.textPrimary}" font-size="11.5" font-weight="500" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(slice.label, 20))}</text>`,
      `<text x="${SVG_WIDTH - 24}" y="${fmtCoord(rowY + 9.5)}" text-anchor="end" fill="${colors.textMuted}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(valueText)}</text>`,
    );
  }

  return parts.join('');
}

function getScatterPoints(series: ChartSeries): Array<{ x: number; y: number; label?: string }> {
  if (Array.isArray(series.points) && series.points.length > 0) {
    return series.points.filter(
      (p) => typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y),
    );
  }
  if (Array.isArray(series.values) && series.values.length > 0) {
    return series.values
      .map((y, idx) => ({ x: idx + 1, y }))
      .filter((p) => Number.isFinite(p.y));
  }
  return [];
}

function renderScatterChart(spec: ChartSpec, colors: ThemeColors, prefix: string): string | null {
  const allSeriesPoints = spec.series.map(getScatterPoints);
  const flatPoints = allSeriesPoints.flat();
  if (flatPoints.length === 0) return null;

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const pt of flatPoints) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const xTicks = computeNiceTicks(minX, maxX, 5);
  const yTicks = computeNiceTicks(minY, maxY, 5);

  const header = renderHeader(spec, colors);
  const legend = renderHorizontalLegend(spec.series, colors, header.bottomY + 2);

  const left = spec.yLabel ? 76 : 58;
  const right = 28;
  const top = header.bottomY + legend.height + 12;
  const bottom = spec.xLabel ? 56 : 40;
  const plotW = SVG_WIDTH - left - right;
  const plotH = SVG_HEIGHT - top - bottom;
  const spanX = xTicks.max - xTicks.min || 1;
  const spanY = yTicks.max - yTicks.min || 1;
  const mapX = (x: number): number => left + ((x - xTicks.min) / spanX) * plotW;
  const mapY = (y: number): number => top + plotH - ((y - yTicks.min) / spanY) * plotH;

  const parts: string[] = [
    `<defs><clipPath id="${prefix}clip"><rect x="${left - 8}" y="${top - 8}" width="${plotW + 16}" height="${plotH + 16}" /></clipPath></defs>`,
    header.markup,
    legend.markup,
  ];

  // Horizontal grid & Y ticks
  for (const t of yTicks.ticks) {
    const y = mapY(t);
    const isZero = t === 0;
    const dashAttr = isZero ? '' : ' stroke-dasharray="3 3"';
    parts.push(
      `<line x1="${left}" y1="${fmtCoord(y)}" x2="${left + plotW}" y2="${fmtCoord(y)}" stroke="${isZero ? colors.axisLine : colors.gridLine}" stroke-width="${isZero ? 1.2 : 1}"${dashAttr} />`,
      `<text x="${left - 8}" y="${fmtCoord(y + 4)}" text-anchor="end" fill="${colors.textMuted}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(formatNumber(t))}</text>`,
    );
  }

  // Vertical grid & X ticks
  for (const t of xTicks.ticks) {
    const x = mapX(t);
    const isZero = t === 0;
    const dashAttr = isZero ? '' : ' stroke-dasharray="3 3"';
    parts.push(
      `<line x1="${fmtCoord(x)}" y1="${top}" x2="${fmtCoord(x)}" y2="${top + plotH}" stroke="${isZero ? colors.axisLine : colors.gridLine}" stroke-width="${isZero ? 1.2 : 1}"${dashAttr} />`,
      `<text x="${fmtCoord(x)}" y="${top + plotH + 18}" text-anchor="middle" fill="${colors.textMuted}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(formatNumber(t))}</text>`,
    );
  }

  // Outer axes
  parts.push(
    `<line x1="${left}" y1="${top}" x2="${left}" y2="${top + plotH}" stroke="${colors.axisLine}" stroke-width="1" />`,
    `<line x1="${left}" y1="${top + plotH}" x2="${left + plotW}" y2="${top + plotH}" stroke="${colors.axisLine}" stroke-width="1" />`,
  );

  // Dots and optional point labels (edge-aware so labels stay inside viewport)
  const dots: string[] = [];
  const pointLabels: string[] = [];
  for (let s = 0; s < spec.series.length; s += 1) {
    const seriesItem = spec.series[s];
    const pts = allSeriesPoints[s];
    if (!seriesItem || !pts) continue;
    const color = resolveSeriesColor(seriesItem, s, colors);
    for (const pt of pts) {
      const px = mapX(pt.x);
      const py = mapY(pt.y);
      dots.push(
        `<circle cx="${fmtCoord(px)}" cy="${fmtCoord(py)}" r="5" fill="${color}" fill-opacity="0.88" stroke="${colors.surfaceBg}" stroke-width="1.5" />`,
      );
      if (pt.label && pt.label.trim().length > 0) {
        const nearRight = px > left + plotW - 64;
        const nearTop = py < top + 16;
        const labelX = nearRight ? px - 8 : px + 8;
        const labelY = nearTop ? py + 14 : py - 6;
        const anchor = nearRight ? 'end' : 'start';
        pointLabels.push(
          `<text x="${fmtCoord(labelX)}" y="${fmtCoord(labelY)}" text-anchor="${anchor}" fill="${colors.textSecondary}" font-size="10.5" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(pt.label, 14))}</text>`,
        );
      }
    }
  }

  parts.push(`<g clip-path="url(#${prefix}clip)">${dots.join('')}</g>`, pointLabels.join(''));

  if (spec.xLabel) {
    parts.push(
      `<text x="${fmtCoord(left + plotW / 2)}" y="${SVG_HEIGHT - 12}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11.5" font-weight="500" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(spec.xLabel)}</text>`,
    );
  }
  if (spec.yLabel) {
    const yText = spec.unit ? `${spec.yLabel} (${spec.unit})` : spec.yLabel;
    parts.push(
      `<text x="18" y="${fmtCoord(top + plotH / 2)}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11.5" font-weight="500" font-family="var(--font-sans, system-ui, sans-serif)" transform="rotate(-90 18 ${fmtCoord(top + plotH / 2)})">${escapeXml(yText)}</text>`,
    );
  }

  return parts.join('');
}

function renderRadarChart(spec: ChartSpec, colors: ThemeColors): string {
  const header = renderHeader(spec, colors);
  const seriesValues = spec.series.map(getSeriesValues);
  const axisCount = Math.max(
    3,
    spec.labels?.length ?? 0,
    ...seriesValues.map((v) => v.length),
  );
  const labels = getCategoryLabels(spec, axisCount);

  let minVal = 0;
  let maxVal = 0;
  for (const vals of seriesValues) {
    for (const v of vals) {
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  const tickInfo = computeNiceTicks(minVal < 0 ? minVal : 0, maxVal > 0 ? maxVal : 1, 4);
  const span = tickInfo.max - tickInfo.min || 1;

  const hasLegend = spec.series.length > 1 || Boolean(spec.series[0]?.name.trim());
  const top = header.bottomY + 10;
  const availH = SVG_HEIGHT - top - 18;
  const cx = hasLegend ? 250 : SVG_WIDTH / 2;
  const cy = top + availH / 2 + 4;
  const radius = Math.min(116, availH / 2 - 28);

  const angleFor = (idx: number): number => -Math.PI / 2 + (idx / axisCount) * Math.PI * 2;
  const pointFor = (idx: number, ratio: number): { x: number; y: number } => {
    const angle = angleFor(idx);
    return {
      x: cx + radius * ratio * Math.cos(angle),
      y: cy + radius * ratio * Math.sin(angle),
    };
  };

  const parts: string[] = [header.markup];

  // Concentric polygon grid rings
  const ringCount = 4;
  for (let level = 1; level <= ringCount; level += 1) {
    const ratio = level / ringCount;
    const pts: string[] = [];
    for (let i = 0; i < axisCount; i += 1) {
      const p = pointFor(i, ratio);
      pts.push(`${fmtCoord(p.x)},${fmtCoord(p.y)}`);
    }
    parts.push(
      `<polygon points="${pts.join(' ')}" fill="none" stroke="${colors.gridLine}" stroke-width="1" />`,
    );
    const levelVal = tickInfo.min + ratio * span;
    parts.push(
      `<text x="${fmtCoord(cx + 4)}" y="${fmtCoord(cy - radius * ratio + 3)}" fill="${colors.textMuted}" font-size="9.5" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(formatNumber(levelVal))}</text>`,
    );
  }

  // Radial spokes and axis labels
  for (let i = 0; i < axisCount; i += 1) {
    const outer = pointFor(i, 1);
    const labelPt = pointFor(i, 1.18);
    const cos = Math.cos(angleFor(i));
    const anchor = Math.abs(cos) < 0.2 ? 'middle' : cos > 0 ? 'start' : 'end';
    parts.push(
      `<line x1="${fmtCoord(cx)}" y1="${fmtCoord(cy)}" x2="${fmtCoord(outer.x)}" y2="${fmtCoord(outer.y)}" stroke="${colors.gridLine}" stroke-width="1" />`,
      `<text x="${fmtCoord(labelPt.x)}" y="${fmtCoord(labelPt.y + 4)}" text-anchor="${anchor}" fill="${colors.textSecondary}" font-size="11" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(labels[i] ?? '', 18))}</text>`,
    );
  }

  // Series polygons & vertex dots
  for (let s = 0; s < spec.series.length; s += 1) {
    const seriesItem = spec.series[s];
    const vals = seriesValues[s];
    if (!seriesItem || !vals) continue;
    const color = resolveSeriesColor(seriesItem, s, colors);

    const verts: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < axisCount; i += 1) {
      const raw = vals[i] ?? tickInfo.min;
      const ratio = Math.max(0, Math.min(1, (raw - tickInfo.min) / span));
      verts.push(pointFor(i, ratio));
    }
    const pts = verts.map((p) => `${fmtCoord(p.x)},${fmtCoord(p.y)}`).join(' ');
    parts.push(
      `<polygon points="${pts}" fill="${color}" fill-opacity="0.2" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" />`,
    );
    for (const v of verts) {
      parts.push(
        `<circle cx="${fmtCoord(v.x)}" cy="${fmtCoord(v.y)}" r="3.4" fill="${color}" stroke="${colors.surfaceBg}" stroke-width="1.2" />`,
      );
    }
  }

  // Side legend
  if (hasLegend) {
    const legendX = 472;
    const legendStartY = Math.max(top + 20, cy - (spec.series.length * 24) / 2);
    for (let s = 0; s < Math.min(spec.series.length, 6); s += 1) {
      const seriesItem = spec.series[s];
      if (!seriesItem) continue;
      const y = legendStartY + s * 24;
      const color = resolveSeriesColor(seriesItem, s, colors);
      parts.push(
        `<rect x="${legendX}" y="${fmtCoord(y)}" width="11" height="11" rx="2.5" fill="${color}" />`,
        `<text x="${legendX + 18}" y="${fmtCoord(y + 9.5)}" fill="${colors.textPrimary}" font-size="11.5" font-family="var(--font-sans, system-ui, sans-serif)">${escapeXml(truncateText(seriesItem.name || `Series ${s + 1}`, 22))}</text>`,
      );
    }
  }

  return parts.join('');
}

function validateChartSpec(parsed: unknown): { ok: true; spec: ChartSpec } | { ok: false; error: string } {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'Chart specification must be a JSON object' };
  }
  const obj = parsed as Record<string, unknown>;
  const chartType = obj.chartType;
  if (typeof chartType !== 'string' || !VALID_CHART_TYPES.has(chartType)) {
    return { ok: false, error: `Unsupported chartType: ${String(chartType ?? '')}` };
  }

  if (!Array.isArray(obj.series) || obj.series.length === 0) {
    return { ok: false, error: 'Chart specification requires at least one data series' };
  }

  const series: ChartSeries[] = [];
  for (const rawSeries of obj.series) {
    if (typeof rawSeries !== 'object' || rawSeries === null || Array.isArray(rawSeries)) {
      return { ok: false, error: 'Each chart series must be an object' };
    }
    const sObj = rawSeries as Record<string, unknown>;
    const name = typeof sObj.name === 'string' ? sObj.name : '';
    const values = Array.isArray(sObj.values)
      ? sObj.values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
      : undefined;
    const points = Array.isArray(sObj.points)
      ? sObj.points
          .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null && !Array.isArray(p))
          .filter(
            (p) =>
              typeof p.x === 'number' &&
              Number.isFinite(p.x) &&
              typeof p.y === 'number' &&
              Number.isFinite(p.y),
          )
          .map((p) => ({
            x: p.x as number,
            y: p.y as number,
            ...(typeof p.label === 'string' ? { label: p.label } : {}),
          }))
      : undefined;
    const color = typeof sObj.color === 'string' ? sObj.color : undefined;
    series.push({
      name,
      ...(values !== undefined ? { values } : {}),
      ...(points !== undefined ? { points } : {}),
      ...(color !== undefined ? { color } : {}),
    });
  }

  const typedChartType = chartType as ChartType;
  if (typedChartType === 'scatter') {
    const hasPoints = series.some(
      (s) => (s.points?.length ?? 0) > 0 || (s.values?.length ?? 0) > 0,
    );
    if (!hasPoints) {
      return { ok: false, error: 'Scatter chart requires numeric x/y points' };
    }
  } else {
    const hasValues = series.some((s) => (s.values?.length ?? 0) > 0);
    if (!hasValues) {
      return { ok: false, error: 'Chart series requires numeric values' };
    }
  }

  const labels = Array.isArray(obj.labels)
    ? obj.labels.map((l) => (typeof l === 'string' ? l : String(l ?? '')))
    : undefined;

  const spec: ChartSpec = {
    chartType: typedChartType,
    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
    ...(typeof obj.subtitle === 'string' ? { subtitle: obj.subtitle } : {}),
    ...(typeof obj.xLabel === 'string' ? { xLabel: obj.xLabel } : {}),
    ...(typeof obj.yLabel === 'string' ? { yLabel: obj.yLabel } : {}),
    ...(typeof obj.unit === 'string' ? { unit: obj.unit } : {}),
    ...(labels !== undefined ? { labels } : {}),
    series,
  };

  return { ok: true, spec };
}

export function renderChartSpecToSvg(
  rawJson: string,
  scopeId: string,
  theme: AppTheme = 'light',
): ChartRenderResult {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    return { ok: false, error: 'Empty chart specification' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFences(rawJson));
  } catch {
    return { ok: false, error: 'Malformed chart JSON' };
  }

  const validated = validateChartSpec(parsed);
  if (!validated.ok) {
    return validated;
  }

  const { spec } = validated;
  const colors = getThemeColors(theme);
  const prefix = makeScopePrefix(scopeId);

  let body: string | null = null;
  switch (spec.chartType) {
    case 'bar':
      body = renderBarChart(spec, colors, prefix);
      break;
    case 'horizontal_bar':
      body = renderHorizontalBarChart(spec, colors, prefix);
      break;
    case 'line':
      body = renderLineOrAreaChart(spec, colors, prefix, false);
      break;
    case 'area':
      body = renderLineOrAreaChart(spec, colors, prefix, true);
      break;
    case 'pie':
      body = renderPieOrDonutChart(spec, colors, false);
      break;
    case 'donut':
      body = renderPieOrDonutChart(spec, colors, true);
      break;
    case 'scatter':
      body = renderScatterChart(spec, colors, prefix);
      break;
    case 'radar':
      body = renderRadarChart(spec, colors);
      break;
  }

  if (!body) {
    return { ok: false, error: `Unable to render ${spec.chartType} chart with provided values` };
  }

  const title = spec.title?.trim() || null;
  const titleTag = title ? `<title>${escapeXml(title)}</title>` : '';
  const ariaAttr = title ? ` aria-label="${escapeXml(title)}"` : ` aria-label="${spec.chartType} chart"`;

  const svgHtml =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SVG_WIDTH} ${SVG_HEIGHT}" width="100%" height="auto" preserveAspectRatio="xMidYMid meet" role="img"${ariaAttr}>` +
    titleTag +
    body +
    '</svg>';

  return {
    ok: true,
    svgHtml,
    title,
    chartType: spec.chartType,
  };
}

function decodeBasicXmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export function extractVisualTitle(kind: 'svg' | 'chart', source: string): string | null {
  if (typeof source !== 'string' || source.trim().length === 0) {
    return null;
  }

  if (kind === 'chart') {
    try {
      const parsed: unknown = JSON.parse(stripJsonFences(source));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const title = (parsed as Record<string, unknown>).title;
        if (typeof title === 'string' && title.trim().length > 0) {
          return title.trim();
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  const match = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match?.[1]) return null;
  const decoded = decodeBasicXmlEntities(match[1]).replace(/\s+/g, ' ').trim();
  return decoded.length > 0 ? decoded : null;
}
