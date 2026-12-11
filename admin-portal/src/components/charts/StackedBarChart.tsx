import { useState, type KeyboardEvent } from 'react';
import { formatNumber, formatShortDate } from '../../utils/format';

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
  height = 200,
}: StackedBarChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const width = 560;
  const padLeft = 40;
  const padRight = 14;
  const padTop = 12;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  if (points.length === 0) {
    return (
      <div
        className="flex items-center justify-center rounded-[8px] text-[13px]"
        style={{ height, color: 'var(--text-muted)', backgroundColor: 'var(--bg-subtle)' }}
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
  const labelStep = Math.max(1, Math.ceil(points.length / 6));
  const activeIdx = hoverIdx !== null && hoverIdx < points.length ? hoverIdx : null;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      setHoverIdx((prev) => (prev === null ? 0 : Math.min(points.length - 1, prev + 1)));
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setHoverIdx((prev) => (prev === null ? points.length - 1 : Math.max(0, prev - 1)));
    } else if (event.key === 'Escape') {
      setHoverIdx(null);
    }
  };

  return (
    <div
      className="select-none"
      tabIndex={0}
      role="group"
      aria-label={`${ariaLabel}. Use left and right arrow keys to inspect daily bars.`}
      onKeyDown={handleKeyDown}
      onMouseLeave={() => setHoverIdx(null)}
    >
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3.5">
          {series.map((s) => (
            <div key={s.id} className="inline-flex items-center gap-1.5 text-[12px]">
              <span
                aria-hidden="true"
                className="size-2.5 rounded-[2px]"
                style={{ backgroundColor: s.color }}
              />
              <span style={{ color: 'var(--text-secondary)' }}>{s.label}</span>
            </div>
          ))}
        </div>

        {activeIdx !== null ? (
          <div
            className="flex flex-wrap items-center gap-2.5 rounded-[6px] px-2.5 py-1 text-[11.5px] font-mono tabular-nums"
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
        viewBox={`0 0 ${width} ${height}`}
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
                x={padLeft - 8}
                y={y + 3.5}
                textAnchor="end"
                fill="var(--text-muted)"
                fontSize="10.5"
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
          return (
            <g
              key={pt.date}
              onMouseEnter={() => setHoverIdx(idx)}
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
              {idx % labelStep === 0 || idx === points.length - 1 ? (
                <text
                  x={padLeft + idx * slotW + slotW / 2}
                  y={height - 8}
                  textAnchor="middle"
                  fill="var(--text-muted)"
                  fontSize="10.5"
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
