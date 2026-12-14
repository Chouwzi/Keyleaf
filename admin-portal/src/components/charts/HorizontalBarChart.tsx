import { useState } from 'react';

export interface HorizontalBarItem {
  id: string;
  label: string;
  sublabel?: string;
  value: number;
  formattedValue: string;
  secondaryValue?: string;
  color: string;
  highlight?: boolean;
}

export interface HorizontalBarChartProps {
  ariaLabel: string;
  items: readonly HorizontalBarItem[];
  onSelectItem?: (id: string) => void;
}

export function HorizontalBarChart({
  ariaLabel,
  items,
  onSelectItem,
}: HorizontalBarChartProps) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  if (items.length === 0) {
    return (
      <div
        className="flex h-[180px] items-center justify-center rounded-[8px] text-[13px]"
        style={{ color: 'var(--text-muted)', backgroundColor: 'var(--bg-subtle)' }}
      >
        No model usage recorded yet.
      </div>
    );
  }

  const maxVal = Math.max(1, ...items.map((item) => item.value));

  return (
    <div role="list" aria-label={ariaLabel} className="flex flex-col gap-2.5">
      {items.map((item) => {
        const pct = Math.max(2, (item.value / maxVal) * 100);
        const isHovered = hoveredId === item.id;
        return (
          <div key={item.id} role="listitem">
            <button
              type="button"
              onClick={() => onSelectItem?.(item.id)}
              onMouseEnter={() => setHoveredId(item.id)}
              onMouseLeave={() => setHoveredId(null)}
              onFocus={() => setHoveredId(item.id)}
              onBlur={() => setHoveredId(null)}
              className="flex min-h-[44px] w-full cursor-pointer flex-col justify-center gap-1.5 rounded-[8px] border-0 px-2.5 py-2 text-left transition-colors duration-150"
              style={{
                backgroundColor: isHovered ? 'var(--bg-subtle)' : 'transparent',
              }}
            >
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="text-[13px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {item.label}
                </span>
                {item.highlight ? (
                  <span
                    className="shrink-0 rounded-[4px] px-1.5 py-0.5 text-[10.5px] font-medium"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent-text)',
                    }}
                  >
                    Default
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-baseline gap-2.5 font-mono text-[12px] tabular-nums">
                <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                  {item.formattedValue}
                </span>
                {item.secondaryValue ? (
                  <span style={{ color: 'var(--text-secondary)' }}>{item.secondaryValue}</span>
                ) : null}
              </div>
            </div>

            <svg
              viewBox="0 0 400 8"
              preserveAspectRatio="none"
              className="block h-[7px] w-full overflow-hidden rounded-full"
              aria-hidden="true"
            >
              <rect x="0" y="0" width="400" height="8" rx="4" fill="var(--bg-subtle)" />
              <rect
                x="0"
                y="0"
                width={Math.round((pct / 100) * 400)}
                height="8"
                rx="4"
                fill={item.color}
                fillOpacity={isHovered ? 1 : 0.86}
              />
            </svg>
            </button>
          </div>
        );
      })}
    </div>
  );
}
