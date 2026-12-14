import { useEffect, useRef, useState } from 'react';
import { formatShortDate } from '../../utils/format';
import { ChartKeyboardScrubber } from './ChartKeyboardScrubber';

export interface AreaSeriesConfig {
  id: string;
  label: string;
  color: string;
  values: readonly number[];
  formatValue: (v: number) => string;
  fillArea?: boolean;
}

export interface AreaBarOverlay {
  label: string;
  color: string;
  values: readonly number[];
  formatValue: (v: number) => string;
}

export interface AreaLineChartProps {
  ariaLabel: string;
  dates: readonly string[];
  series: readonly AreaSeriesConfig[];
  barOverlay?: AreaBarOverlay;
  height?: number;
  yAxisFormat?: (v: number) => string;
}

export function AreaLineChart({
  ariaLabel,
  dates,
  series,
  barOverlay,
  height = 232,
  yAxisFormat = (v) => String(Math.round(v)),
}: AreaLineChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(640);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const syncWidth = () => {
      const w = node.getBoundingClientRect().width;
      if (w > 120) setMeasuredWidth(Math.round(w));
    };
    syncWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncWidth);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const isCompact = measuredWidth < 460;
  const width = Math.max(300, Math.min(720, measuredWidth));
  const chartHeight = isCompact ? Math.max(190, Math.min(height, 210)) : height;
  const padLeft = isCompact ? 46 : 52;
  const padRight = isCompact ? 12 : 18;
  const padTop = 14;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = chartHeight - padTop - padBottom;
  const axisFontSize = isCompact ? '11' : '11';

  const count = dates.length;
  if (count === 0 || series.length === 0) {
    return (
      <div
        className="flex items-center justify-center rounded-[8px] text-[13px]"
        style={{ height: chartHeight, color: 'var(--text-muted)', backgroundColor: 'var(--bg-subtle)' }}
      >
        No data for this period.
      </div>
    );
  }

  const allValues = series.flatMap((s) => s.values);
  const rawMax = Math.max(1, ...allValues);
  const maxVal = rawMax * 1.12;

  const barMax = barOverlay ? Math.max(1, ...barOverlay.values) * 2.4 : 1;

  const xAt = (idx: number) =>
    count <= 1 ? padLeft + plotW / 2 : padLeft + (idx / (count - 1)) * plotW;
  const yAt = (val: number) => padTop + plotH - (Math.max(0, val) / maxVal) * plotH;

  const ticks = (isCompact ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]).map((ratio) => ({
    ratio,
    value: maxVal * ratio,
    y: padTop + plotH - ratio * plotH,
  }));

  const maxLabels = Math.max(2, Math.floor(plotW / 76));
  const labelStep = Math.max(1, Math.ceil(Math.max(1, count - 1) / Math.max(1, maxLabels - 1)));
  const activeIdx = hoverIdx !== null && hoverIdx < count ? hoverIdx : null;

  return (
    <div
      ref={containerRef}
      className="relative min-w-0 select-none"
      onMouseLeave={() => setHoverIdx(null)}
    >
      <ChartKeyboardScrubber
        ariaLabel={`${ariaLabel}. Use left and right arrow keys to inspect daily points.`}
        count={count}
        buttonText="Inspect points with arrow keys"
        onSelectIndex={setHoverIdx}
      />
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {series.map((s) => (
            <div key={s.id} className="inline-flex items-center gap-1.5 text-[12px]">
              <span
                aria-hidden="true"
                className="inline-block h-[2.5px] w-3.5 rounded-full"
                style={{ backgroundColor: s.color }}
              />
              <span style={{ color: 'var(--text-secondary)' }}>{s.label}</span>
            </div>
          ))}
          {barOverlay ? (
            <div className="inline-flex items-center gap-1.5 text-[12px]">
              <span
                aria-hidden="true"
                className="inline-block size-2.5 rounded-[2px]"
                style={{ backgroundColor: barOverlay.color, opacity: 0.45 }}
              />
              <span style={{ color: 'var(--text-secondary)' }}>{barOverlay.label}</span>
            </div>
          ) : null}
        </div>
        {activeIdx !== null ? (
          <div
            className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-[6px] px-2.5 py-1 text-[11.5px]"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <span className="font-mono font-medium tabular-nums" style={{ color: 'var(--text-primary)' }}>
              {formatShortDate(dates[activeIdx]!)}
            </span>
            {series.map((s) => (
              <span key={s.id} className="inline-flex items-center gap-1.5 font-mono tabular-nums">
                <span className="size-1.5 rounded-full" style={{ backgroundColor: s.color }} />
                <span style={{ color: 'var(--text-primary)' }}>
                  {s.formatValue(s.values[activeIdx] ?? 0)}
                </span>
              </span>
            ))}
            {barOverlay ? (
              <span className="font-mono tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                +{barOverlay.formatValue(barOverlay.values[activeIdx] ?? 0)}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <svg
        viewBox={`0 0 ${width} ${chartHeight}`}
        className="block h-auto w-full"
        role="img"
        aria-label={ariaLabel}
      >
        <title>{ariaLabel}</title>

        {ticks.map((t) => (
          <g key={t.ratio}>
            <line
              x1={padLeft}
              y1={t.y}
              x2={width - padRight}
              y2={t.y}
              stroke="var(--border-hairline)"
              strokeDasharray={t.ratio === 0 ? undefined : '2 3'}
              strokeWidth={1}
            />
            <text
              x={padLeft - 7}
              y={t.y + 3.5}
              textAnchor="end"
              fill="var(--text-muted)"
              fontSize={axisFontSize}
              fontFamily="var(--font-mono)"
            >
              {yAxisFormat(t.value)}
            </text>
          </g>
        ))}

        {barOverlay
          ? barOverlay.values.map((val, idx) => {
              const barW = Math.max(4, Math.min(14, (plotW / Math.max(1, count)) * 0.56));
              const barH = (Math.max(0, val) / barMax) * plotH;
              const x = xAt(idx) - barW / 2;
              const y = padTop + plotH - barH;
              return (
                <rect
                  key={dates[idx] ?? idx}
                  x={x}
                  y={y}
                  width={barW}
                  height={Math.max(1, barH)}
                  rx={1.5}
                  fill={barOverlay.color}
                  fillOpacity={activeIdx === idx ? 0.55 : 0.22}
                />
              );
            })
          : null}

        {series.map((s) => {
          const pts = s.values.map((v, idx) => `${xAt(idx).toFixed(1)},${yAt(v).toFixed(1)}`);
          const linePath = `M ${pts.join(' L ')}`;
          const areaPath = `${linePath} L ${xAt(count - 1).toFixed(1)},${(padTop + plotH).toFixed(1)} L ${xAt(0).toFixed(1)},${(padTop + plotH).toFixed(1)} Z`;
          return (
            <g key={s.id}>
              {s.fillArea !== false ? (
                <path d={areaPath} fill={s.color} fillOpacity={0.09} />
              ) : null}
              <path
                d={linePath}
                fill="none"
                stroke={s.color}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          );
        })}

        {dates.map((d, idx) => {
          const isFirst = idx === 0;
          const isLast = idx === count - 1;
          if (!isFirst && !isLast) {
            if (idx % labelStep !== 0) return null;
            const x = xAt(idx);
            if (x - xAt(0) < 68 || xAt(count - 1) - x < 72) return null;
          }
          return (
            <text
              key={d}
              x={xAt(idx)}
              y={chartHeight - 8}
              textAnchor={isFirst ? 'start' : isLast ? 'end' : 'middle'}
              fill="var(--text-muted)"
              fontSize={axisFontSize}
              fontFamily="var(--font-mono)"
            >
              {formatShortDate(d)}
            </text>
          );
        })}

        {activeIdx !== null ? (
          <g>
            <line
              x1={xAt(activeIdx)}
              y1={padTop}
              x2={xAt(activeIdx)}
              y2={padTop + plotH}
              stroke="var(--border-strong)"
              strokeWidth={1}
              strokeDasharray="3 3"
            />
            {series.map((s) => (
              <circle
                key={s.id}
                cx={xAt(activeIdx)}
                cy={yAt(s.values[activeIdx] ?? 0)}
                r={4.2}
                fill="var(--bg-canvas)"
                stroke={s.color}
                strokeWidth={2.2}
              />
            ))}
          </g>
        ) : null}

        {dates.map((d, idx) => {
          const sliceW = plotW / Math.max(1, count);
          const x = Math.max(padLeft, xAt(idx) - sliceW / 2);
          return (
            <rect
              key={`hit-${d}`}
              x={x}
              y={padTop}
              width={sliceW}
              height={plotH}
              fill="transparent"
              onMouseEnter={() => setHoverIdx(idx)}
              onClick={() => setHoverIdx((prev) => (prev === idx ? null : idx))}
              onFocus={() => setHoverIdx(idx)}
              style={{ cursor: 'crosshair' }}
            />
          );
        })}
      </svg>

      <table className="sr-only">
        <caption>{ariaLabel}</caption>
        <thead>
          <tr>
            <th>Date</th>
            {series.map((s) => (
              <th key={s.id}>{s.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {dates.map((d, idx) => (
            <tr key={d}>
              <td>{d}</td>
              {series.map((s) => (
                <td key={s.id}>{s.formatValue(s.values[idx] ?? 0)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
