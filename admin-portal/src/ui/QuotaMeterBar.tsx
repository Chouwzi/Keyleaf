export interface QuotaMeterBarProps {
  label: string;
  used: number;
  limit: number;
  usedLabel: string;
  limitLabel: string;
}

export function QuotaMeterBar({
  label,
  used,
  limit,
  usedLabel,
  limitLabel,
}: QuotaMeterBarProps) {
  const ratio = limit > 0 ? Math.min(1, Math.max(0, used / limit)) : 0;
  const pct = Math.round(ratio * 100);
  const barColor =
    pct >= 90 ? 'var(--danger)' : pct >= 75 ? 'var(--warning)' : 'var(--accent)';

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-[11.5px] whitespace-nowrap">
        <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
          {label}
        </span>
        <span className="shrink-0 font-mono tabular-nums" style={{ color: 'var(--text-primary)' }}>
          {usedLabel}
          <span style={{ color: 'var(--text-muted)' }}> / {limitLabel}</span>
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-[5px] w-full overflow-hidden rounded-full"
        style={{ backgroundColor: 'var(--bg-subtle)' }}
      >
        <div
          className="h-full rounded-full transition-[width] duration-200 ease-out"
          style={{ width: `${pct}%`, backgroundColor: barColor }}
        />
      </div>
    </div>
  );
}
