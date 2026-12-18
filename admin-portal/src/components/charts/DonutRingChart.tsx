import { useState } from 'react';
import { formatNumber } from '../../utils/format';

export interface DonutSlice {
  id: string;
  label: string;
  value: number;
  color: string;
  detail?: string;
}

export interface DonutRingChartProps {
  ariaLabel: string;
  centerLabel: string;
  slices: readonly DonutSlice[];
}

export function DonutRingChart({
  ariaLabel,
  centerLabel,
  slices,
}: DonutRingChartProps) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const total = slices.reduce((acc, s) => acc + Math.max(0, s.value), 0);
  const radius = 50;
  const strokeWidth = 15;
  const size = 138;
  const cx = size / 2;
  const cy = size / 2;
  const circumference = 2 * Math.PI * radius;

  let cumulative = 0;
  const arcs = slices.map((slice) => {
    const share = total > 0 ? Math.max(0, slice.value) / total : 0;
    const dashLen = share * circumference;
    const dashOffset = -cumulative * circumference;
    cumulative += share;
    return { ...slice, share, dashLen, dashOffset };
  });

  const activeSlice = arcs.find((a) => a.id === activeId) ?? null;

  return (
    <div className="flex flex-col items-center gap-4 2xl:flex-row 2xl:items-center">
      <div className="relative shrink-0">
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          role="img"
          aria-label={ariaLabel}
        >
          <title>{ariaLabel}</title>
          <circle
            cx={cx}
            cy={cy}
            r={radius}
            fill="none"
            stroke="var(--bg-subtle)"
            strokeWidth={strokeWidth}
          />
          {arcs.map((arc) => {
            const isHovered = activeId === arc.id;
            return (
              <circle
                key={arc.id}
                cx={cx}
                cy={cy}
                r={radius}
                fill="none"
                stroke={arc.color}
                strokeWidth={isHovered ? strokeWidth + 3 : strokeWidth}
                strokeDasharray={`${Math.max(0, arc.dashLen - 1.5)} ${circumference}`}
                strokeDashoffset={arc.dashOffset}
                transform={`rotate(-90 ${cx} ${cy})`}
                style={{ cursor: 'pointer', transition: 'stroke-width 150ms ease' }}
                onMouseEnter={() => setActiveId(arc.id)}
                onMouseLeave={() => setActiveId(null)}
                onClick={() => setActiveId((prev) => (prev === arc.id ? null : arc.id))}
              />
            );
          })}
          <text
            x={cx}
            y={cy - 2}
            textAnchor="middle"
            fill="var(--text-primary)"
            fontSize="18"
            fontWeight="600"
            fontFamily="var(--font-mono)"
          >
            {activeSlice ? `${Math.round(activeSlice.share * 100)}%` : formatNumber(total)}
          </text>
          <text
            x={cx}
            y={cy + 15}
            textAnchor="middle"
            fill="var(--text-secondary)"
            fontSize="11"
            fontFamily="var(--font-sans)"
          >
            {activeSlice ? activeSlice.label : centerLabel}
          </text>
        </svg>
      </div>

      <div className="flex w-full min-w-0 flex-1 flex-col gap-1.5">
        {arcs.map((arc) => {
          const pct = Math.round(arc.share * 100);
          const isHovered = activeId === arc.id;
          return (
            <button
              key={arc.id}
              type="button"
              onMouseEnter={() => setActiveId(arc.id)}
              onMouseLeave={() => setActiveId(null)}
              onFocus={() => setActiveId(arc.id)}
              onBlur={() => setActiveId(null)}
              onClick={() => setActiveId((prev) => (prev === arc.id ? null : arc.id))}
              className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2.5 rounded-[8px] border-0 px-2.5 py-1.5 text-left transition-colors"
              style={{
                backgroundColor: isHovered ? 'var(--bg-subtle)' : 'transparent',
              }}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className="size-2.5 shrink-0 rounded-[3px]"
                  style={{ backgroundColor: arc.color }}
                />
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                    {arc.label}
                  </div>
                  {arc.detail ? (
                    <div className="truncate text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                      {arc.detail}
                    </div>
                  ) : null}
                </div>
              </div>
              <div className="shrink-0 text-right font-mono text-[12px] tabular-nums">
                <div className="font-medium" style={{ color: 'var(--text-primary)' }}>
                  {pct}%
                </div>
                <div style={{ color: 'var(--text-muted)' }}>{formatNumber(arc.value)}</div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
