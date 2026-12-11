import { expect, it, vi } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import {
  filterPrivateNotesForExport, parsePrivateNoteSettings, persistPrivateNoteDeltas,
  privateBlockIds, redactNoteText, reviewNotePrivacy, setPrivateNote,
} from './notePrivacy';

const block = (id: string, contentMd: string, supersededBy: string | null = null): NoteBlock => ({
  id, contentMd, supersededBy, lectureId: 'lecture', type: 'paragraph', codeLang: null, calloutKind: null,
  sortKey: id, status: supersededBy ? 'retracted' : 'stable', audioStartMs: 0, audioEndMs: 0, revision: 1, updatedAt: 1,
});

it('always excludes marked blocks and their known replacements while masking a temporary export copy', () => {
  const notes = [block('first', 'Private cost', 'second'), block('second', 'Renamed private cost'),
    block('aside', '**Nói** riêng: price'), block('public', 'Contact jane@example.net or 0912 345 678.')];
  const ids = privateBlockIds(notes, parsePrivateNoteSettings('["first"]').marked);
  expect(reviewNotePrivacy(notes, ids, false)).toMatchObject({ privateCount: 1, asides: 1, phones: 1, emails: 1 });
  const checked = reviewNotePrivacy(notes, ids, true);
  expect(checked.blocks.map(({ id, contentMd }) => [id, contentMd])).toEqual([
    ['public', 'Contact [email hidden] or [phone hidden].'],
  ]);
  expect(notes[3]?.contentMd).toBe('Contact jane@example.net or 0912 345 678.');
});

it('ignores short numbers and masks international and Vietnamese contact formats', () => {
  expect(redactNoteText('Chapter 2026; 00:30; (415) 555-0100, +84 912 345 678, minh+note@mail.example.vn'))
    .toEqual({ text: 'Chapter 2026; 00:30; [phone hidden], [phone hidden], [email hidden]', phones: 2, emails: 1 });
  expect(() => parsePrivateNoteSettings('{"wrong":true}')).toThrow();
});

it('persists replacement privacy and respects a later decision to make a replacement public', () => {
  const storage = new Map<string, string>();
  let quotaReached = false;
  vi.stubGlobal('window', {
    dispatchEvent: vi.fn(),
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (quotaReached) throw new DOMException('Storage quota reached', 'QuotaExceededError');
        storage.set(key, value);
      },
      removeItem: (key: string) => storage.delete(key),
    },
  });
  try {
    const next = block('next', 'Rewritten notes');
    const last = block('last', 'Final notes');
    setPrivateNote('lecture', 'original', true);
    const deltas = [
      { type: 'replace', retractedBlockId: 'original', replacement: next, reason: null },
      { type: 'retract', blockId: next.id, reason: null, supersededBy: last.id },
    ] as const;
    quotaReached = true;
    persistPrivateNoteDeltas('lecture', deltas);
    expect(filterPrivateNotesForExport('lecture', [last])).toEqual([]);
    quotaReached = false;
    persistPrivateNoteDeltas('lecture', deltas);
    expect(filterPrivateNotesForExport('lecture', [last])).toEqual([]);
    setPrivateNote('lecture', last.id, false);
    const ancestry = [block('original', '', next.id), block(next.id, '', last.id)];
    expect(filterPrivateNotesForExport('lecture', [...ancestry, last])).toEqual([last]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('blocks browser exports when privacy settings cannot be read', () => {
  vi.stubGlobal('window', { localStorage: undefined });
  try {
    expect(filterPrivateNotesForExport('lecture', [block('private', 'Personal notes')])).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});
