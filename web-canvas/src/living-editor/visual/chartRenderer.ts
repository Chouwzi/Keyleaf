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
  values?: Array<number | null>;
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
  'bar', 'horizontal_bar', 'line', 'area', 'pie', 'donut', 'scatter', 'radar',
]);

const LIGHT_PALETTE = ['#2563eb', '#0d9488', '#d97706', '#7c3aed', '#db2777', '#0284c7'] as const;
const DARK_PALETTE = ['#60a5fa', '#2dd4bf', '#fbbf24', '#a78bfa', '#f472b6', '#38bdf8'] as const;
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

interface PlotBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  plotW: number;
  plotH: number;
}

interface NiceTicks {
  min: number;
  max: number;
  ticks: number[];
}

function getThemeColors(theme: AppTheme): ThemeColors {
  const dark = theme === 'dark';
  const fallbacks = dark ? DARK_PALETTE : LIGHT_PALETTE;
  return {
    textPrimary: `var(--text-primary, ${dark ? '#f1f5f9' : '#0f172a'})`,
    textSecondary: `var(--text-secondary, ${dark ? '#94a3b8' : '#475569'})`,
    textMuted: `var(--text-muted, ${dark ? '#848d9e' : '#64748b'})`,
    gridLine: `var(--border-hairline, ${dark ? '#232a38' : '#e2e8f0'})`,
    axisLine: `var(--border-strong, ${dark ? '#646e82' : '#858f9f'})`,
    surfaceBg: `var(--bg-elevated, ${dark ? '#161920' : '#ffffff'})`,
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
  const slug = scopeId.trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return `vn_chart_${slug || 'vis'}_`;
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json|chart)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i);
  return match?.[1] !== undefined ? match[1].trim() : trimmed;
}

function fmtCoord(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '0';
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${(value / 1e9).toFixed(1).replace(/\.0$/, '')}B`;
  if (abs >= 1e6) return `${(value / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 1e4) return `${(value / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  if (abs < 0.0001) return value.toExponential(2).replace(/\.?0+e/, 'e');
  if (abs < 1) return Number(value.toPrecision(3)).toString();
  return Number.isInteger(value) ? String(value) : Number(value.toFixed(2)).toString();
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, Math.max(1, maxChars - 1))}...`;
}

function resolveSeriesColor(series: ChartSeries, index: number, colors: ThemeColors): string {
  const custom = series.color?.trim();
  return custom && SAFE_COLOR_RE.test(custom)
    ? custom
    : (colors.palette[index % colors.palette.length] ?? '#2563eb');
}

function niceNum(range: number, round: boolean): number {
  if (range <= 0 || !Number.isFinite(range)) return 1;
  const exp = Math.floor(Math.log10(range));
  const frac = range / 10 ** exp;
  const nf = round
    ? frac < 1.5 ? 1 : frac < 3 ? 2 : frac < 7 ? 5 : 10
    : frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return nf * 10 ** exp;
}

function computeNiceTicks(minVal: number, maxVal: number, targetTickCount = 5): NiceTicks {
  let lo = Number.isFinite(minVal) ? minVal : 0;
  let hi = Number.isFinite(maxVal) ? maxVal : 1;
  if (lo > hi) [lo, hi] = [hi, lo];
  if (lo === hi) {
    if (lo === 0) hi = 1;
    else if (lo > 0) { lo = 0; hi *= 1.2; }
    else { lo *= 1.2; hi = 0; }
  }
  const step = niceNum(niceNum(hi - lo, false) / Math.max(1, targetTickCount - 1), true);
  const niceMin = Math.floor(lo / step) * step;
  const niceMax = Math.ceil(hi / step) * step;
  const count = Math.min(20, Math.round((niceMax - niceMin) / step));
  const ticks: number[] = [];
  for (let i = 0; i <= count; i += 1) {
    const raw = niceMin + i * step;
    const cleaned = Math.abs(raw) < step * 1e-9 ? 0 : Number(raw.toPrecision(12));
    ticks.push(Object.is(cleaned, -0) ? 0 : cleaned);
  }
  if (ticks.length < 2) ticks.push(Number(niceMax.toPrecision(12)));
  return { min: ticks[0] ?? niceMin, max: ticks[ticks.length - 1] ?? niceMax, ticks };
}

function getCategoryLabels(spec: ChartSpec, count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const label = spec.labels?.[i];
    return typeof label === 'string' && label.trim().length > 0 ? label.trim() : `${i + 1}`;
  });
}

function getSeriesValues(series: ChartSeries): Array<number | null> {
  return Array.isArray(series.values) ? series.values : [];
}

function collectNumericRange(
  seriesValues: Array<Array<number | null>>,
  includeZero: boolean,
): { min: number; max: number } {
  let min = includeZero ? 0 : Number.POSITIVE_INFINITY;
  let max = includeZero ? 0 : Number.NEGATIVE_INFINITY;
  for (const vals of seriesValues) {
    for (const v of vals) {
      if (v === null) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : { min: 0, max: 1 };
}

function splitNonNullSegments<T>(items: Array<T | null>): T[][] {
  const segments: T[][] = [];
  let current: T[] = [];
  for (const item of items) {
    if (item === null) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    } else {
      current.push(item);
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function renderHeader(spec: ChartSpec, colors: ThemeColors): { markup: string; bottomY: number } {
  const parts: string[] = [];
  let bottomY = 18;
  const title = spec.title?.trim();
  const subtitle = spec.subtitle?.trim();
  if (title) {
    parts.push(
      `<text x="24" y="28" fill="${colors.textPrimary}" font-size="15" font-weight="600">${escapeXml(truncateText(title, 66))}</text>`,
    );
    bottomY = 40;
  }
  if (subtitle) {
    const y = title ? 46 : 28;
    parts.push(
      `<text x="24" y="${y}" fill="${colors.textMuted}" font-size="11.5">${escapeXml(truncateText(subtitle, 84))}</text>`,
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
  if (series.length <= 1) return { markup: '', height: 0 };
  const shown = Math.min(series.length, 6);
  const maxPerRow = Math.min(shown, 4);
  const itemW = Math.floor((SVG_WIDTH - 48) / Math.max(1, maxPerRow));
  const parts: string[] = [];
  for (let i = 0; i < shown; i += 1) {
    const item = series[i];
    if (!item) continue;
    const x = 24 + (i % maxPerRow) * itemW;
    const rowY = y + Math.floor(i / maxPerRow) * 18;
    parts.push(
      `<rect x="${x}" y="${rowY}" width="10" height="10" rx="2.5" fill="${resolveSeriesColor(item, i, colors)}" />`,
      `<text x="${x + 15}" y="${rowY + 9}" fill="${colors.textSecondary}" font-size="11">${escapeXml(truncateText(item.name || `Series ${i + 1}`, 22))}</text>`,
    );
  }
  return { markup: parts.join(''), height: Math.ceil(shown / maxPerRow) * 18 + 6 };
}

function renderVerticalLegend(
  items: Array<{ label: string; color: string; rightText?: string }>,
  legendX: number,
  centerY: number,
  topY: number,
  availH: number,
  colors: ThemeColors,
  maxItems: number,
): string {
  const shown = Math.min(items.length, maxItems);
  const rowH = Math.min(28, Math.max(20, availH / Math.max(1, shown)));
  const startY = Math.max(topY, centerY - (shown * rowH) / 2);
  const parts: string[] = [];
  for (let i = 0; i < shown; i += 1) {
    const item = items[i];
    if (!item) continue;
    const rowY = startY + i * rowH;
    parts.push(
      `<rect x="${legendX}" y="${fmtCoord(rowY)}" width="11" height="11" rx="2.5" fill="${item.color}" />`,
      `<text x="${legendX + 18}" y="${fmtCoord(rowY + 9.5)}" fill="${colors.textPrimary}" font-size="11.5" font-weight="500">${escapeXml(truncateText(item.label, 22))}</text>`,
    );
    if (item.rightText) {
      parts.push(
        `<text x="${SVG_WIDTH - 24}" y="${fmtCoord(rowY + 9.5)}" text-anchor="end" fill="${colors.textMuted}" font-size="11">${escapeXml(item.rightText)}</text>`,
      );
    }
  }
  return parts.join('');
}

function createCartesianLayout(
  spec: ChartSpec,
  colors: ThemeColors,
  margins?: { left?: number; right?: number; bottom?: number },
): { headerMarkup: string; legendMarkup: string; box: PlotBox } {
  const header = renderHeader(spec, colors);
  const legend = renderHorizontalLegend(spec.series, colors, header.bottomY + 2);
  const left = margins?.left ?? (spec.yLabel ? 76 : 58);
  const right = margins?.right ?? 26;
  const top = header.bottomY + legend.height + 12;
  const bottom = margins?.bottom ?? (spec.xLabel ? 56 : 40);
  return {
    headerMarkup: header.markup,
    legendMarkup: legend.markup,
    box: { left, right, top, bottom, plotW: SVG_WIDTH - left - right, plotH: SVG_HEIGHT - top - bottom },
  };
}

function renderGridAxis(
  orientation: 'y' | 'x',
  box: PlotBox,
  ticks: number[],
  mapPos: (v: number) => number,
  colors: ThemeColors,
): string {
  const parts: string[] = [];
  for (const t of ticks) {
    const pos = mapPos(t);
    const isZero = t === 0;
    const dash = isZero ? '' : ' stroke-dasharray="3 3"';
    const stroke = isZero ? colors.axisLine : colors.gridLine;
    const sw = isZero ? 1.2 : 1;
    if (orientation === 'y') {
      parts.push(
        `<line x1="${box.left}" y1="${fmtCoord(pos)}" x2="${box.left + box.plotW}" y2="${fmtCoord(pos)}" stroke="${stroke}" stroke-width="${sw}"${dash} />`,
        `<text x="${box.left - 8}" y="${fmtCoord(pos + 4)}" text-anchor="end" fill="${colors.textMuted}" font-size="11">${escapeXml(formatNumber(t))}</text>`,
      );
    } else {
      parts.push(
        `<line x1="${fmtCoord(pos)}" y1="${box.top}" x2="${fmtCoord(pos)}" y2="${box.top + box.plotH}" stroke="${stroke}" stroke-width="${sw}"${dash} />`,
        `<text x="${fmtCoord(pos)}" y="${box.top + box.plotH + 17}" text-anchor="middle" fill="${colors.textMuted}" font-size="11">${escapeXml(formatNumber(t))}</text>`,
      );
    }
  }
  return parts.join('');
}

function renderCategoryXLabels(
  box: PlotBox,
  labels: string[],
  xForIndex: (idx: number) => number,
  colors: ThemeColors,
  maxChars: number,
): string {
  const step = Math.max(1, Math.ceil(labels.length / 8));
  const parts: string[] = [];
  for (let c = 0; c < labels.length; c += step) {
    parts.push(
      `<text x="${fmtCoord(xForIndex(c))}" y="${box.top + box.plotH + 18}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11">${escapeXml(truncateText(labels[c] ?? '', maxChars))}</text>`,
    );
  }
  return parts.join('');
}

interface CartesianFrameOptions {
  spec: ChartSpec;
  colors: ThemeColors;
  prefix: string;
  box: PlotBox;
  headerMarkup: string;
  legendMarkup: string;
  extraDefs?: string;
  clipPad?: number;
  yGrid?: { ticks: number[]; mapY: (v: number) => number };
  xGrid?: { ticks: number[]; mapX: (v: number) => number };
  xCategories?: { labels: string[]; xForIndex: (idx: number) => number; maxChars: number };
  leftAxis?: boolean;
  bottomAxis?: boolean;
  unitOnX?: boolean;
  preClipContent?: string;
  clippedContent: string;
  postClipContent?: string;
}

function renderCartesianFrame(opts: CartesianFrameOptions): string {
  const { spec, colors, prefix, box } = opts;
  const pad = opts.clipPad ?? 0;
  const clipDef = `<clipPath id="${prefix}clip"><rect x="${box.left - pad}" y="${box.top - pad}" width="${box.plotW + pad * 2}" height="${box.plotH + pad * 2}" /></clipPath>`;
  const axisTitles: string[] = [];
  if (spec.xLabel) {
    const xText = opts.unitOnX && spec.unit ? `${spec.xLabel} (${spec.unit})` : spec.xLabel;
    axisTitles.push(
      `<text x="${fmtCoord(box.left + box.plotW / 2)}" y="${SVG_HEIGHT - 12}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11.5" font-weight="500">${escapeXml(xText)}</text>`,
    );
  }
  if (spec.yLabel) {
    const yText = !opts.unitOnX && spec.unit ? `${spec.yLabel} (${spec.unit})` : spec.yLabel;
    const midY = fmtCoord(box.top + box.plotH / 2);
    axisTitles.push(
      `<text x="18" y="${midY}" text-anchor="middle" fill="${colors.textSecondary}" font-size="11.5" font-weight="500" transform="rotate(-90 18 ${midY})">${escapeXml(yText)}</text>`,
    );
  }

  return [
    `<defs>${clipDef}${opts.extraDefs ?? ''}</defs>`,
    opts.headerMarkup,
    opts.legendMarkup,
    opts.yGrid ? renderGridAxis('y', box, opts.yGrid.ticks, opts.yGrid.mapY, colors) : '',
    opts.xGrid ? renderGridAxis('x', box, opts.xGrid.ticks, opts.xGrid.mapX, colors) : '',
    opts.leftAxis
      ? `<line x1="${box.left}" y1="${box.top}" x2="${box.left}" y2="${box.top + box.plotH}" stroke="${colors.axisLine}" stroke-width="1" />`
      : '',
    opts.bottomAxis
      ? `<line x1="${box.left}" y1="${box.top + box.plotH}" x2="${box.left + box.plotW}" y2="${box.top + box.plotH}" stroke="${colors.axisLine}" stroke-width="1" />`
      : '',
    opts.xCategories
      ? renderCategoryXLabels(box, opts.xCategories.labels, opts.xCategories.xForIndex, colors, opts.xCategories.maxChars)
      : '',
    opts.preClipContent ?? '',
    `<g clip-path="url(#${prefix}clip)">${opts.clippedContent}</g>`,
    opts.postClipContent ?? '',
    axisTitles.join(''),
  ].join('');
}

function renderBarChart(spec: ChartSpec, colors: ThemeColors, prefix: string): string {
  const { headerMarkup, legendMarkup, box } = createCartesianLayout(spec, colors, { right: 24 });
  const seriesValues = spec.series.map(getSeriesValues);
  const count = Math.max(spec.labels?.length ?? 0, ...seriesValues.map((v) => v.length));
  const labels = getCategoryLabels(spec, count);
  const range = collectNumericRange(seriesValues, true);
  const tickInfo = computeNiceTicks(range.min, range.max, 5);
  const span = tickInfo.max - tickInfo.min || 1;
  const mapY = (v: number): number => box.top + box.plotH - ((v - tickInfo.min) / span) * box.plotH;
  const zeroY = mapY(Math.max(tickInfo.min, Math.min(tickInfo.max, 0)));

  const groupW = box.plotW / Math.max(1, count);
  const groupPad = Math.min(18, groupW * 0.18);
  const innerW = Math.max(4, groupW - groupPad * 2);
  const seriesCount = spec.series.length;
  const barGap = seriesCount > 1 ? Math.min(4, innerW * 0.08) : 0;
  const barW = Math.max(4, (innerW - barGap * (seriesCount - 1)) / seriesCount);

  const bars: string[] = [];
  for (let c = 0; c < count; c += 1) {
    const groupX = box.left + c * groupW + groupPad;
    for (let s = 0; s < seriesCount; s += 1) {
      const seriesItem = spec.series[s];
      const val = seriesValues[s]?.[c];
      if (!seriesItem || val === undefined || val === null) continue;
      const valY = mapY(val);
      bars.push(
        `<rect x="${fmtCoord(groupX + s * (barW + barGap))}" y="${fmtCoord(Math.min(valY, zeroY))}" width="${fmtCoord(barW)}" height="${fmtCoord(Math.max(1, Math.abs(valY - zeroY)))}" rx="3" fill="${resolveSeriesColor(seriesItem, s, colors)}" />`,
      );
    }
  }

  return renderCartesianFrame({
    spec, colors, prefix, box, headerMarkup, legendMarkup,
    yGrid: { ticks: tickInfo.ticks, mapY },
    xCategories: {
      labels,
      xForIndex: (c) => box.left + c * groupW + groupW / 2,
      maxChars: Math.max(5, Math.floor(groupW / 7)),
    },
    leftAxis: true,
    clippedContent: bars.join(''),
  });
}

function placeHorizontalBarValueLabel(
  val: number,
  valX: number,
  zeroX: number,
  plotLeft: number,
  approxLabelW: number,
): { textAnchor: 'start' | 'end'; textX: number } {
  if (val >= 0) {
    if (valX + 5 + approxLabelW <= SVG_WIDTH - 6) {
      return { textAnchor: 'start', textX: valX + 5 };
    }
    return {
      textAnchor: 'end',
      textX: Math.min(SVG_WIDTH - 6, Math.max(plotLeft + 4 + approxLabelW, valX - 5)),
    };
  }
  if (valX - 5 - approxLabelW >= plotLeft + 4) {
    return { textAnchor: 'end', textX: valX - 5 };
  }
  if (zeroX + 5 + approxLabelW <= SVG_WIDTH - 6) {
    return { textAnchor: 'start', textX: zeroX + 5 };
  }
  return {
    textAnchor: 'start',
    textX: Math.max(plotLeft + 4, Math.min(SVG_WIDTH - 6 - approxLabelW, valX + 6)),
  };
}

function renderHorizontalBarChart(spec: ChartSpec, colors: ThemeColors, prefix: string): string {
  const { headerMarkup, legendMarkup, box } = createCartesianLayout(spec, colors, {
    left: spec.yLabel ? 152 : 136,
    right: 64,
    bottom: spec.xLabel ? 52 : 36,
  });
  const seriesValues = spec.series.map(getSeriesValues);
  const count = Math.max(spec.labels?.length ?? 0, ...seriesValues.map((v) => v.length));
  const labels = getCategoryLabels(spec, count);
  const range = collectNumericRange(seriesValues, true);
  const tickInfo = computeNiceTicks(range.min, range.max, 5);
  const span = tickInfo.max - tickInfo.min || 1;
  const mapX = (v: number): number => box.left + ((v - tickInfo.min) / span) * box.plotW;
  const zeroX = mapX(Math.max(tickInfo.min, Math.min(tickInfo.max, 0)));

  const rowH = box.plotH / Math.max(1, count);
  const rowPad = Math.min(10, rowH * 0.18);
  const innerH = Math.max(4, rowH - rowPad * 2);
  const seriesCount = spec.series.length;
  const barGap = seriesCount > 1 ? Math.min(4, innerH * 0.1) : 0;
  const barH = Math.max(4, (innerH - barGap * (seriesCount - 1)) / seriesCount);

  const categoryLabels: string[] = [];
  const bars: string[] = [];
  const valueTexts: string[] = [];
  const maxCatChars = spec.yLabel ? 15 : 18;

  for (let c = 0; c < count; c += 1) {
    const rowY = box.top + c * rowH + rowPad;
    categoryLabels.push(
      `<text x="${box.left - 10}" y="${fmtCoord(box.top + c * rowH + rowH / 2 + 4)}" text-anchor="end" fill="${colors.textSecondary}" font-size="11.5">${escapeXml(truncateText(labels[c] ?? '', maxCatChars))}</text>`,
    );
    for (let s = 0; s < seriesCount; s += 1) {
      const seriesItem = spec.series[s];
      const val = seriesValues[s]?.[c];
      if (!seriesItem || val === undefined || val === null) continue;
      const barY = rowY + s * (barH + barGap);
      const valX = mapX(val);
      bars.push(
        `<rect x="${fmtCoord(Math.min(valX, zeroX))}" y="${fmtCoord(barY)}" width="${fmtCoord(Math.max(1, Math.abs(valX - zeroX)))}" height="${fmtCoord(barH)}" rx="3" fill="${resolveSeriesColor(seriesItem, s, colors)}" />`,
      );
      if (seriesCount <= 2) {
        const formatted = spec.unit ? `${formatNumber(val)} ${spec.unit}` : formatNumber(val);
        const placed = placeHorizontalBarValueLabel(val, valX, zeroX, box.left, formatted.length * 6.4 + 4);
        valueTexts.push(
          `<text x="${fmtCoord(placed.textX)}" y="${fmtCoord(barY + barH / 2 + 3.5)}" text-anchor="${placed.textAnchor}" fill="${colors.textMuted}" font-size="10.5" data-bar-value="true">${escapeXml(formatted)}</text>`,
        );
      }
    }
  }

  return renderCartesianFrame({
    spec, colors, prefix, box, headerMarkup, legendMarkup,
    xGrid: { ticks: tickInfo.ticks, mapX },
    bottomAxis: true,
    unitOnX: true,
    preClipContent: categoryLabels.join(''),
    clippedContent: bars.join(''),
    postClipContent: valueTexts.join(''),
  });
}

function renderLineOrAreaChart(
  spec: ChartSpec,
  colors: ThemeColors,
  prefix: string,
  isArea: boolean,
): string {
  const { headerMarkup, legendMarkup, box } = createCartesianLayout(spec, colors);
  const seriesValues = spec.series.map(getSeriesValues);
  const count = Math.max(spec.labels?.length ?? 0, ...seriesValues.map((v) => v.length));
  const labels = getCategoryLabels(spec, count);
  const range = collectNumericRange(seriesValues, false);
  const tickInfo = computeNiceTicks(isArea && range.min > 0 ? 0 : range.min, range.max, 5);
  const span = tickInfo.max - tickInfo.min || 1;
  const mapX = (idx: number): number =>
    count <= 1 ? box.left + box.plotW / 2 : box.left + (idx / (count - 1)) * box.plotW;
  const mapY = (v: number): number => box.top + box.plotH - ((v - tickInfo.min) / span) * box.plotH;
  const baselineY = mapY(Math.max(tickInfo.min, Math.min(tickInfo.max, 0)));

  const gradients: string[] = [];
  const seriesMarkup: string[] = [];

  for (let s = 0; s < spec.series.length; s += 1) {
    const seriesItem = spec.series[s];
    const vals = seriesValues[s];
    if (!seriesItem || !vals || vals.length === 0) continue;
    const color = resolveSeriesColor(seriesItem, s, colors);
    if (isArea) {
      gradients.push(
        `<linearGradient id="${prefix}area_${s}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${color}" stop-opacity="0.3" /><stop offset="100%" stop-color="${color}" stop-opacity="0.03" /></linearGradient>`,
      );
    }

    const mapped = vals.map((v, idx) => (v === null ? null : { x: mapX(idx), y: mapY(v) }));
    for (const seg of splitNonNullSegments(mapped)) {
      if (isArea && seg.length >= 2) {
        const lineCmds = seg.map((p, i) => `${i === 0 ? 'M' : 'L'}${fmtCoord(p.x)},${fmtCoord(p.y)}`).join(' ');
        const first = seg[0]!;
        const last = seg[seg.length - 1]!;
        seriesMarkup.push(
          `<path d="${lineCmds} L${fmtCoord(last.x)},${fmtCoord(baselineY)} L${fmtCoord(first.x)},${fmtCoord(baselineY)} Z" fill="url(#${prefix}area_${s})" />`,
        );
      }
      if (seg.length >= 2) {
        const pts = seg.map((p) => `${fmtCoord(p.x)},${fmtCoord(p.y)}`).join(' ');
        seriesMarkup.push(
          `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />`,
        );
      }
      for (const p of seg) {
        seriesMarkup.push(
          `<circle cx="${fmtCoord(p.x)}" cy="${fmtCoord(p.y)}" r="3.8" fill="${color}" stroke="${colors.surfaceBg}" stroke-width="1.5" />`,
        );
      }
    }
  }

  return renderCartesianFrame({
    spec, colors, prefix, box, headerMarkup, legendMarkup,
    extraDefs: gradients.join(''),
    clipPad: 6,
    yGrid: { ticks: tickInfo.ticks, mapY },
    xCategories: { labels, xForIndex: mapX, maxChars: 12 },
    leftAxis: true,
    bottomAxis: true,
    clippedContent: seriesMarkup.join(''),
  });
}

function renderPieOrDonutChart(spec: ChartSpec, colors: ThemeColors, isDonut: boolean): string | null {
  const firstSeries = spec.series[0];
  if (!firstSeries) return null;
  const slices = getSeriesValues(firstSeries)
    .map((v, idx) => ({
      value: v !== null && v > 0 ? v : 0,
      label: spec.labels?.[idx]?.trim() || `Item ${idx + 1}`,
      color: colors.palette[idx % colors.palette.length] ?? '#2563eb',
    }))
    .filter((s) => s.value > 0);

  const total = slices.reduce((sum, s) => sum + s.value, 0);
  if (total <= 0 || slices.length === 0) return null;

  const header = renderHeader(spec, colors);
  const top = header.bottomY + 10;
  const availH = SVG_HEIGHT - top - 20;
  const cx = 195;
  const cy = top + availH / 2;
  const outerR = Math.min(118, availH / 2 - 6);
  const innerR = isDonut ? outerR * 0.56 : 0;
  const parts: string[] = [header.markup];

  if (slices.length === 1) {
    const only = slices[0]!;
    parts.push(
      isDonut
        ? `<circle cx="${fmtCoord(cx)}" cy="${fmtCoord(cy)}" r="${fmtCoord((outerR + innerR) / 2)}" fill="none" stroke="${only.color}" stroke-width="${fmtCoord(outerR - innerR)}" />`
        : `<circle cx="${fmtCoord(cx)}" cy="${fmtCoord(cy)}" r="${fmtCoord(outerR)}" fill="${only.color}" />`,
    );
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
      const pathD = isDonut
        ? `M${fmtCoord(x1)},${fmtCoord(y1)} A${fmtCoord(outerR)},${fmtCoord(outerR)} 0 ${largeArc} 1 ${fmtCoord(x2)},${fmtCoord(y2)} L${fmtCoord(cx + innerR * Math.cos(endAngle))},${fmtCoord(cy + innerR * Math.sin(endAngle))} A${fmtCoord(innerR)},${fmtCoord(innerR)} 0 ${largeArc} 0 ${fmtCoord(cx + innerR * Math.cos(startAngle))},${fmtCoord(cy + innerR * Math.sin(startAngle))} Z`
        : `M${fmtCoord(cx)},${fmtCoord(cy)} L${fmtCoord(x1)},${fmtCoord(y1)} A${fmtCoord(outerR)},${fmtCoord(outerR)} 0 ${largeArc} 1 ${fmtCoord(x2)},${fmtCoord(y2)} Z`;
      parts.push(`<path d="${pathD}" fill="${slice.color}" stroke="${colors.surfaceBg}" stroke-width="1.8" />`);
      startAngle = endAngle;
    }
  }

  if (isDonut) {
    const totalLabel = spec.unit ? `${formatNumber(total)} ${spec.unit}` : formatNumber(total);
    parts.push(
      `<text x="${fmtCoord(cx)}" y="${fmtCoord(cy - 2)}" text-anchor="middle" fill="${colors.textPrimary}" font-size="16" font-weight="700">${escapeXml(totalLabel)}</text>`,
      `<text x="${fmtCoord(cx)}" y="${fmtCoord(cy + 16)}" text-anchor="middle" fill="${colors.textMuted}" font-size="11">${escapeXml(truncateText(firstSeries.name || 'Total', 14))}</text>`,
    );
  }

  const legendItems = slices.map((slice) => {
    const pct = ((slice.value / total) * 100).toFixed(1).replace(/\.0$/, '');
    const rightText = spec.unit
      ? `${formatNumber(slice.value)} ${spec.unit} (${pct}%)`
      : `${formatNumber(slice.value)} (${pct}%)`;
    return { label: slice.label, color: slice.color, rightText };
  });
  parts.push(renderVerticalLegend(legendItems, 356, cy, top + 8, availH, colors, 9));
  return parts.join('');
}

function getScatterPoints(series: ChartSeries): Array<{ x: number; y: number; label?: string }> {
  if (Array.isArray(series.points) && series.points.length > 0) return series.points;
  if (!Array.isArray(series.values)) return [];
  const pts: Array<{ x: number; y: number }> = [];
  for (let idx = 0; idx < series.values.length; idx += 1) {
    const y = series.values[idx];
    if (y !== undefined && y !== null) pts.push({ x: idx + 1, y });
  }
  return pts;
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
  const { headerMarkup, legendMarkup, box } = createCartesianLayout(spec, colors, { right: 28 });

  const mapX = (x: number): number => box.left + ((x - xTicks.min) / (xTicks.max - xTicks.min || 1)) * box.plotW;
  const mapY = (y: number): number => box.top + box.plotH - ((y - yTicks.min) / (yTicks.max - yTicks.min || 1)) * box.plotH;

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
      if (pt.label?.trim()) {
        const nearRight = px > box.left + box.plotW - 64;
        const nearTop = py < box.top + 16;
        pointLabels.push(
          `<text x="${fmtCoord(nearRight ? px - 8 : px + 8)}" y="${fmtCoord(nearTop ? py + 14 : py - 6)}" text-anchor="${nearRight ? 'end' : 'start'}" fill="${colors.textSecondary}" font-size="10.5">${escapeXml(truncateText(pt.label, 14))}</text>`,
        );
      }
    }
  }

  return renderCartesianFrame({
    spec, colors, prefix, box, headerMarkup, legendMarkup,
    clipPad: 8,
    yGrid: { ticks: yTicks.ticks, mapY },
    xGrid: { ticks: xTicks.ticks, mapX },
    leftAxis: true,
    bottomAxis: true,
    clippedContent: dots.join(''),
    postClipContent: pointLabels.join(''),
  });
}

function renderRadarChart(spec: ChartSpec, colors: ThemeColors): string {
  const header = renderHeader(spec, colors);
  const seriesValues = spec.series.map(getSeriesValues);
  const axisCount = Math.max(3, spec.labels?.length ?? 0, ...seriesValues.map((v) => v.length));
  const labels = getCategoryLabels(spec, axisCount);
  const range = collectNumericRange(seriesValues, true);
  const tickInfo = computeNiceTicks(range.min < 0 ? range.min : 0, range.max > 0 ? range.max : 1, 4);
  const span = tickInfo.max - tickInfo.min || 1;

  const hasLegend = spec.series.length > 1 || Boolean(spec.series[0]?.name.trim());
  const top = header.bottomY + 10;
  const availH = SVG_HEIGHT - top - 18;
  const cx = hasLegend ? 250 : SVG_WIDTH / 2;
  const cy = top + availH / 2 + 4;
  const radius = Math.min(116, availH / 2 - 28);

  const angleFor = (idx: number): number => -Math.PI / 2 + (idx / axisCount) * Math.PI * 2;
  const pointFor = (idx: number, ratio: number): { x: number; y: number } => ({
    x: cx + radius * ratio * Math.cos(angleFor(idx)),
    y: cy + radius * ratio * Math.sin(angleFor(idx)),
  });

  const parts: string[] = [header.markup];
  for (let level = 1; level <= 4; level += 1) {
    const ratio = level / 4;
    const pts = Array.from({ length: axisCount }, (_, i) => {
      const p = pointFor(i, ratio);
      return `${fmtCoord(p.x)},${fmtCoord(p.y)}`;
    }).join(' ');
    parts.push(
      `<polygon points="${pts}" fill="none" stroke="${colors.gridLine}" stroke-width="1" />`,
      `<text x="${fmtCoord(cx + 4)}" y="${fmtCoord(cy - radius * ratio + 3)}" fill="${colors.textMuted}" font-size="9.5">${escapeXml(formatNumber(tickInfo.min + ratio * span))}</text>`,
    );
  }

  for (let i = 0; i < axisCount; i += 1) {
    const outer = pointFor(i, 1);
    const labelPt = pointFor(i, 1.18);
    const cos = Math.cos(angleFor(i));
    const anchor = Math.abs(cos) < 0.2 ? 'middle' : cos > 0 ? 'start' : 'end';
    parts.push(
      `<line x1="${fmtCoord(cx)}" y1="${fmtCoord(cy)}" x2="${fmtCoord(outer.x)}" y2="${fmtCoord(outer.y)}" stroke="${colors.gridLine}" stroke-width="1" />`,
      `<text x="${fmtCoord(labelPt.x)}" y="${fmtCoord(labelPt.y + 4)}" text-anchor="${anchor}" fill="${colors.textSecondary}" font-size="11">${escapeXml(truncateText(labels[i] ?? '', 18))}</text>`,
    );
  }

  for (let s = 0; s < spec.series.length; s += 1) {
    const seriesItem = spec.series[s];
    const vals = seriesValues[s];
    if (!seriesItem || !vals) continue;
    const color = resolveSeriesColor(seriesItem, s, colors);
    const mapped = Array.from({ length: axisCount }, (_, i) => {
      const raw = vals[i];
      if (raw === undefined || raw === null) return null;
      return pointFor(i, Math.max(0, Math.min(1, (raw - tickInfo.min) / span)));
    });
    const segments = splitNonNullSegments(mapped);
    if (segments.length === 1 && segments[0]!.length === axisCount) {
      const pts = segments[0]!.map((p) => `${fmtCoord(p.x)},${fmtCoord(p.y)}`).join(' ');
      parts.push(`<polygon points="${pts}" fill="${color}" fill-opacity="0.2" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" />`);
    } else {
      for (const seg of segments) {
        if (seg.length >= 2) {
          const pts = seg.map((p) => `${fmtCoord(p.x)},${fmtCoord(p.y)}`).join(' ');
          parts.push(`<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" />`);
        }
      }
    }
    for (const v of mapped) {
      if (v) {
        parts.push(`<circle cx="${fmtCoord(v.x)}" cy="${fmtCoord(v.y)}" r="3.4" fill="${color}" stroke="${colors.surfaceBg}" stroke-width="1.2" />`);
      }
    }
  }

  if (hasLegend) {
    const legendItems = spec.series.map((s, idx) => ({
      label: s.name || `Series ${idx + 1}`,
      color: resolveSeriesColor(s, idx, colors),
    }));
    parts.push(renderVerticalLegend(legendItems, 472, cy, top + 20, availH, colors, 6));
  }
  return parts.join('');
}

function parseSeriesValues(raw: unknown): { ok: true; values: Array<number | null> } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'Chart series values must be an array' };
  const values: Array<number | null> = [];
  for (const entry of raw) {
    if (entry === null) values.push(null);
    else if (typeof entry === 'number' && Number.isFinite(entry)) values.push(entry);
    else return { ok: false, error: 'Chart series values must contain only finite numbers or null' };
  }
  return { ok: true, values };
}

function parseSeriesPoints(
  raw: unknown,
): { ok: true; points: Array<{ x: number; y: number; label?: string }> } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'Chart series points must be an array' };
  const points: Array<{ x: number; y: number; label?: string }> = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, error: 'Each scatter point must be an object with numeric x and y' };
    }
    const p = item as Record<string, unknown>;
    if (typeof p.x !== 'number' || !Number.isFinite(p.x) || typeof p.y !== 'number' || !Number.isFinite(p.y)) {
      return { ok: false, error: 'Scatter point x and y must be finite numbers' };
    }
    points.push({ x: p.x, y: p.y, ...(typeof p.label === 'string' ? { label: p.label } : {}) });
  }
  return { ok: true, points };
}

function validateChartSpec(parsed: unknown): { ok: true; spec: ChartSpec } | { ok: false; error: string } {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'Chart specification must be a JSON object' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.chartType !== 'string' || !VALID_CHART_TYPES.has(obj.chartType)) {
    return { ok: false, error: `Unsupported chartType: ${String(obj.chartType ?? '')}` };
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
    let values: Array<number | null> | undefined;
    if (sObj.values !== undefined) {
      const parsedVals = parseSeriesValues(sObj.values);
      if (!parsedVals.ok) return parsedVals;
      values = parsedVals.values;
    }
    let points: Array<{ x: number; y: number; label?: string }> | undefined;
    if (sObj.points !== undefined) {
      const parsedPts = parseSeriesPoints(sObj.points);
      if (!parsedPts.ok) return parsedPts;
      points = parsedPts.points;
    }
    series.push({
      name: typeof sObj.name === 'string' ? sObj.name : '',
      ...(values !== undefined ? { values } : {}),
      ...(points !== undefined ? { points } : {}),
      ...(typeof sObj.color === 'string' ? { color: sObj.color } : {}),
    });
  }

  const chartType = obj.chartType as ChartType;
  const hasData =
    chartType === 'scatter'
      ? series.some((s) => (s.points?.length ?? 0) > 0 || (s.values?.some((v) => v !== null) ?? false))
      : series.some((s) => s.values?.some((v) => v !== null) ?? false);
  if (!hasData) {
    return { ok: false, error: 'Chart series requires at least one numeric data point' };
  }

  const labels = Array.isArray(obj.labels)
    ? obj.labels.map((l) => (typeof l === 'string' ? l : String(l ?? '')))
    : undefined;

  return {
    ok: true,
    spec: {
      chartType,
      ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
      ...(typeof obj.subtitle === 'string' ? { subtitle: obj.subtitle } : {}),
      ...(typeof obj.xLabel === 'string' ? { xLabel: obj.xLabel } : {}),
      ...(typeof obj.yLabel === 'string' ? { yLabel: obj.yLabel } : {}),
      ...(typeof obj.unit === 'string' ? { unit: obj.unit } : {}),
      ...(labels !== undefined ? { labels } : {}),
      series,
    },
  };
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
  if (!validated.ok) return validated;

  const { spec } = validated;
  const colors = getThemeColors(theme);
  const prefix = makeScopePrefix(scopeId);
  let body: string | null = null;
  switch (spec.chartType) {
    case 'bar': body = renderBarChart(spec, colors, prefix); break;
    case 'horizontal_bar': body = renderHorizontalBarChart(spec, colors, prefix); break;
    case 'line': body = renderLineOrAreaChart(spec, colors, prefix, false); break;
    case 'area': body = renderLineOrAreaChart(spec, colors, prefix, true); break;
    case 'pie': body = renderPieOrDonutChart(spec, colors, false); break;
    case 'donut': body = renderPieOrDonutChart(spec, colors, true); break;
    case 'scatter': body = renderScatterChart(spec, colors, prefix); break;
    case 'radar': body = renderRadarChart(spec, colors); break;
  }
  if (!body) {
    return { ok: false, error: `Unable to render ${spec.chartType} chart with provided values` };
  }

  const title = spec.title?.trim() || null;
  const titleTag = title ? `<title>${escapeXml(title)}</title>` : '';
  const ariaAttr = title ? ` aria-label="${escapeXml(title)}"` : ` aria-label="${spec.chartType} chart"`;
  const svgHtml =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SVG_WIDTH} ${SVG_HEIGHT}" width="100%" height="auto" preserveAspectRatio="xMidYMid meet" role="img"${ariaAttr} font-family="var(--font-sans, system-ui, sans-serif)">` +
    titleTag +
    body +
    '</svg>';

  return { ok: true, svgHtml, title, chartType: spec.chartType };
}

function decodeBasicXmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export function extractVisualTitle(kind: 'svg' | 'chart', source: string): string | null {
  if (typeof source !== 'string' || source.trim().length === 0) return null;
  if (kind === 'chart') {
    try {
      const parsed: unknown = JSON.parse(stripJsonFences(source));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const title = (parsed as Record<string, unknown>).title;
        if (typeof title === 'string' && title.trim().length > 0) return title.trim();
      }
    } catch {
      return null;
    }
    return null;
  }
  const match = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match?.[1]) return null;
  const stripped = match[1]
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?(?:<\/style\s*>|$)/gi, '')
    .replace(/<[^>]*>/g, '');
  const decoded = decodeBasicXmlEntities(stripped).replace(/\s+/g, ' ').trim();
  return decoded.length > 0 ? decoded : null;
}
