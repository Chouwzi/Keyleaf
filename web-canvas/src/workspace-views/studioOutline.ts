import type { NoteBlock } from '../bridge-client';
import { decodeMarkdownText } from '../shared/markdownText';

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
    const rawTitle = block.contentMd
      .replace(/\$\$?([^$]+)\$\$?/g, '$1')
      .replace(/\\vec\{([^}]+)\}/g, '$1')
      .replace(/\\[a-zA-Z]+/g, ' ')
      .replace(/^[ \t]{0,3}#{1,6}(?=[ \t]|$)/gm, '')
      .replace(/[*_`~]+/g, '')
      .replace(/\s+/g, ' ');
    const cleaned = decodeMarkdownText(rawTitle).trim();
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
