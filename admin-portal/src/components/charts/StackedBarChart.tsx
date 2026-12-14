import { useEffect, useRef, useState } from 'react';
import { formatNumber, formatShortDate } from '../../utils/format';
import { ChartKeyboardScrubber } from './ChartKeyboardScrubber';

export interface StackedSeriesDef {
  id: string;
  label: string;
  color: string;
}

export interface StackedBarPoint {
  date: string;
  values: Record<string, number>;
}

export interface StackedBarChartProps {
  ariaLabel: string;
  series: readonly StackedSeriesDef[];
  points: readonly StackedBarPoint[];
  height?: number;
}

export function StackedBarChart({
  ariaLabel,
  series,
  points,
  height = 204,
}: StackedBarChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(560);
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
  const width = Math.max(300, Math.min(680, measuredWidth));
  const chartHeight = isCompact ? Math.max(185, Math.min(height, 200)) : height;
  const padLeft = isCompact ? 34 : 40;
  const padRight = 12;
  const padTop = 12;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = chartHeight - padTop - padBottom;

  if (points.length === 0) {
    return (
      <div
        className="flex items-center justify-center rounded-[8px] text-[13px]"
        style={{ height: chartHeight, color: 'var(--text-muted)', backgroundColor: 'var(--bg-subtle)' }}
      >
        No outcome events recorded.
      </div>
    );
  }

  const totals = points.map((p) =>
    series.reduce((acc, s) => acc + Math.max(0, p.values[s.id] ?? 0), 0),
  );
  const maxTotal = Math.max(1, ...totals) * 1.15;
  const slotW = plotW / points.length;
  const barW = Math.max(5, Math.min(18, slotW * 0.64));
  const maxLabels = Math.max(2, Math.floor(plotW / 76));
  const labelStep = Math.max(
    1,
    Math.ceil(Math.max(1, points.length - 1) / Math.max(1, maxLabels - 1)),
  );
  const activeIdx = hoverIdx !== null && hoverIdx < points.length ? hoverIdx : null;

  return (
    <div
      ref={containerRef}
      className="min-w-0 select-none"
      onMouseLeave={() => setHoverIdx(null)}
    >
      <ChartKeyboardScrubber
        ariaLabel={`${ariaLabel}. Use left and right arrow keys to inspect daily bars.`}
        count={points.length}
        buttonText="Inspect bars with arrow keys"
        onSelectIndex={setHoverIdx}
      />
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
          {series.map((s) => (
            <div key={s.id} className="inline-flex items-center gap-1.5 text-[12px]">
              <span
                aria-hidden="true"
                className="size-2.5 shrink-0 rounded-[2px]"
                style={{ backgroundColor: s.color }}
              />
              <span style={{ color: 'var(--text-secondary)' }}>{s.label}</span>
            </div>
          ))}
        </div>

        {activeIdx !== null ? (
          <div
            className="flex flex-wrap items-center gap-2.5 rounded-[6px] px-2.5 py-1 font-mono text-[11.5px] tabular-nums"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              border: '1px solid var(--border-hairline)',
              color: 'var(--text-primary)',
            }}
          >
            <span className="font-medium">{formatShortDate(points[activeIdx]!.date)}</span>
            {series.map((s) => (
              <span key={s.id} className="inline-flex items-center gap-1">
                <span className="size-1.5 rounded-full" style={{ backgroundColor: s.color }} />
                {formatNumber(points[activeIdx]!.values[s.id] ?? 0)}
              </span>
            ))}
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

        {[0, 0.5, 1].map((ratio) => {
          const y = padTop + plotH - ratio * plotH;
          return (
            <g key={ratio}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="var(--border-hairline)"
                strokeDasharray={ratio === 0 ? undefined : '2 3'}
                strokeWidth={1}
              />
              <text
                x={padLeft - 7}
                y={y + 3.5}
                textAnchor="end"
                fill="var(--text-muted)"
                fontSize="11"
                fontFamily="var(--font-mono)"
              >
                {Math.round(maxTotal * ratio)}
              </text>
            </g>
          );
        })}

        {points.map((pt, idx) => {
          const x = padLeft + idx * slotW + (slotW - barW) / 2;
          let yBottom = padTop + plotH;
          const isHovered = activeIdx === idx;
          const isFirst = idx === 0;
          const isLast = idx === points.length - 1;
          const centerX = padLeft + idx * slotW + slotW / 2;
          const showLabel =
            isFirst ||
            isLast ||
            (idx % labelStep === 0 &&
              centerX - padLeft >= 68 &&
              width - padRight - centerX >= 72);
          return (
            <g
              key={pt.date}
              onMouseEnter={() => setHoverIdx(idx)}
              onClick={() => setHoverIdx((prev) => (prev === idx ? null : idx))}
              style={{ cursor: 'pointer' }}
            >
              <rect
                x={padLeft + idx * slotW}
                y={padTop}
                width={slotW}
                height={plotH}
                fill={isHovered ? 'var(--bg-subtle)' : 'transparent'}
                fillOpacity={0.65}
              />
              {series.map((s) => {
                const v = Math.max(0, pt.values[s.id] ?? 0);
                const h = (v / maxTotal) * plotH;
                yBottom -= h;
                if (h <= 0.4) return null;
                return (
                  <rect
                    key={s.id}
                    x={x}
                    y={yBottom}
                    width={barW}
                    height={Math.max(1, h - 0.5)}
                    rx={1}
                    fill={s.color}
                    fillOpacity={isHovered ? 1 : 0.85}
                  />
                );
              })}
              {showLabel ? (
                <text
                  x={isFirst ? padLeft : isLast ? width - padRight : centerX}
                  y={chartHeight - 8}
                  textAnchor={isFirst ? 'start' : isLast ? 'end' : 'middle'}
                  fill="var(--text-muted)"
                  fontSize="11"
                  fontFamily="var(--font-mono)"
                >
                  {formatShortDate(pt.date)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
