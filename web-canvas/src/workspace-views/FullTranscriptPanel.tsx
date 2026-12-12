import { useEffect, useMemo, useRef } from 'react';
import { useTranscriptLines, type VerbatimTranscriptLine } from '../bridge-client';
import { formatTimestampMs } from '../living-editor';
import { Icon } from '../ui-primitives';

export interface FullTranscriptPanelProps {
  lectureId: string | null;
  isCapturing: boolean;
  onSeekAudio: (lectureId: string, positionMs: number) => void;
  /** Line to mark and scroll into view, e.g. the one a search result points at. */
  highlightLineId?: string | null;
  className?: string;
}

function lineLabel(line: VerbatimTranscriptLine): string {
  const stamp = formatTimestampMs(line.startMs);
  return line.speaker ? `${stamp} ${line.speaker}: ${line.text}` : `${stamp} ${line.text}`;
}

export function FullTranscriptPanel({
  lectureId,
  isCapturing,
  onSeekAudio,
  highlightLineId = null,
  className,
}: FullTranscriptPanelProps) {
  const lines = useTranscriptLines(lectureId);
  const highlightRef = useRef<HTMLButtonElement | null>(null);

  const rows = useMemo(
    () =>
      lines.map((line) => ({
        ...line,
        stamp: formatTimestampMs(line.startMs),
        canSeek: !isCapturing,
      })),
    [lines, isCapturing],
  );

  useEffect(() => {
    if (!highlightLineId) return;
    const node = highlightRef.current;
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'center' });
    }
  }, [highlightLineId, rows.length]);

  if (rows.length === 0) {
    return (
      <div
        className={`flex flex-1 flex-col items-center justify-center gap-2 px-3 py-6 text-center ${className ?? ''}`}
      >
        <span
          aria-hidden="true"
          className="inline-flex size-9 items-center justify-center rounded-full"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          <Icon name="mic" size={16} />
        </span>
        <p className="m-0 text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
          Nothing spoken yet
        </p>
        <p
          className="m-0 max-w-[230px] text-[12px] leading-[1.5]"
          style={{ color: 'var(--text-secondary)' }}
        >
          {isCapturing
            ? 'Every spoken line will be saved here with its timestamp as you record.'
            : 'Record a lecture and every spoken line will be saved here with its timestamp.'}
        </p>
      </div>
    );
  }

  return (
    <div
      className={`flex min-h-0 flex-1 flex-col overflow-y-auto ${className ?? ''}`}
      aria-label="Full transcript"
    >
      <ol className="m-0 flex list-none flex-col gap-0.5 p-0">
        {rows.map((row) => (
          <li key={row.id}>
            <button
              ref={row.id === highlightLineId ? highlightRef : undefined}
              type="button"
              disabled={!row.canSeek}
              data-highlighted={row.id === highlightLineId ? 'true' : undefined}
              onClick={() => {
                if (!lectureId || !row.canSeek) return;
                onSeekAudio(lectureId, row.startMs);
              }}
              aria-label={lineLabel(row)}
              className="flex min-h-[44px] w-full items-start gap-2.5 rounded-[7px] py-2 pl-2 pr-2.5 text-left transition-colors duration-150 enabled:hover:bg-[var(--bg-hover)] disabled:cursor-default"
              style={{
                backgroundColor:
                  row.id === highlightLineId ? 'var(--accent-soft)' : 'transparent',
              }}
            >
              <span
                className="shrink-0 pt-[1px] font-mono text-[11px] tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                {row.stamp}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                {row.speaker ? (
                  <span
                    className="truncate text-[11.5px] font-medium"
                    style={{ color: 'var(--accent-text)' }}
                  >
                    {row.speaker}
                  </span>
                ) : null}
                <span
                  data-lecture-content="true"
                  className="text-[12.5px] leading-[1.45]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {row.text}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}
