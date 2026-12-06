import type { NoteBlock } from '../types';
import type { SanitizedPcOp } from './pcAiPipeline';

/**
 * Session titles start as "Session N" and are replaced by the first real heading the model
 * writes, so the sidebar shows a meaningful name without an extra AI call.
 */

const PLACEHOLDER_TITLE = /^Session \d+$/i;
const MAX_TITLE_CHARS = 72;
const MIN_TITLE_CHARS = 3;

export function isPlaceholderTitle(title: string): boolean {
  return PLACEHOLDER_TITLE.test(title.trim());
}

/** First heading already in the notebook, else the first heading the incoming ops would create. */
export function findHeadingTitleCandidate(existing: NoteBlock[], ops: SanitizedPcOp[]): string | null {
  const existingHeading = existing.find(
    (b) => b.status !== 'retracted' && (b.type === 'h1' || b.type === 'h2'),
  );
  if (existingHeading) return existingHeading.contentMd;
  for (const op of ops) {
    if (
      (op.kind === 'append' || op.kind === 'insert_after' || op.kind === 'update') &&
      (op.type === 'h1' || op.type === 'h2')
    ) {
      return op.contentMd;
    }
    if (op.kind === 'replace' && (op.replacement.type === 'h1' || op.replacement.type === 'h2')) {
      return op.replacement.contentMd;
    }
  }
  return null;
}

/** Markdown heading -> plain sidebar title (drops math delimiters, emphasis and extra spaces). */
export function toPlainTitle(headingMd: string): string {
  return headingMd
    .replace(/\$\$?([^$]+)\$\$?/g, '$1')
    .replace(/[*_`~#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_CHARS);
}

/**
 * Title to apply for this batch of ops, or null when the lecture keeps its placeholder title
 * (no usable heading yet, or the heading is too short to be a real title).
 */
export function deriveLectureTitle(
  currentTitle: string,
  existing: NoteBlock[],
  ops: SanitizedPcOp[],
): string | null {
  if (!isPlaceholderTitle(currentTitle)) return null;
  const headingMd = findHeadingTitleCandidate(existing, ops);
  if (!headingMd) return null;
  const cleanTitle = toPlainTitle(headingMd);
  return cleanTitle.length >= MIN_TITLE_CHARS ? cleanTitle : null;
}
