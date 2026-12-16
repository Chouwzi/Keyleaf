import type { ReactNode } from 'react';
import type { Lecture } from '../bridge-client/types';
import { stripMarkdownForPreview } from '../shared/markdownText';

export function formatLectureShortMeta(lecture: Lecture, audioDurationMs?: number): string {
  const dateLabel = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
  }).format(new Date(lecture.startedAt));
  if (audioDurationMs === 0) return `${dateLabel} · Notes only`;
  const mins = Math.max(1, Math.round((audioDurationMs ?? lecture.durationMs) / 60_000));
  return `${dateLabel} · ${mins}m`;
}

export function renderHighlightedSnippet(snippet: string, query: string): ReactNode {
  const displayed = stripMarkdownForPreview(snippet);
  const trimmed = query.trim();
  if (!trimmed) return displayed;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(${escaped})`, 'ig');
  const parts = displayed.split(regex);
  if (parts.length <= 1) return displayed;

  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark
        key={idx}
        className="rounded px-0.5"
        style={{ backgroundColor: 'var(--highlight-bg)', color: 'var(--text-primary)' }}
      >
        {part}
      </mark>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}
