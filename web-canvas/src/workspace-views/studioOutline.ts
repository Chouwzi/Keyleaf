import type { NoteBlock } from '../bridge-client';
import { stripMarkdownForPreview } from '../shared/markdownText';

export interface OutlineItem {
  id: string;
  level: 1 | 2 | 3;
  title: string;
  audioStartMs: number;
}

export function extractCleanOutlineItems(blocks: readonly NoteBlock[]): OutlineItem[] {
  const items: OutlineItem[] = [];
  for (const block of blocks) {
    if (block.status === 'retracted') continue;
    if (block.type !== 'h1' && block.type !== 'h2' && block.type !== 'h3') continue;
    const cleaned = stripMarkdownForPreview(block.contentMd);
    if (!cleaned) continue;
    items.push({
      id: block.id,
      level: block.type === 'h1' ? 1 : block.type === 'h2' ? 2 : 3,
      title: cleaned,
      audioStartMs: block.audioStartMs,
    });
  }
  return items;
}
