import { expect, it } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import { parsePrivateNoteIds, privateBlockIds, redactNoteText, reviewNotePrivacy } from './notePrivacy';

const block = (id: string, contentMd: string, supersededBy: string | null = null): NoteBlock => ({
  id, contentMd, supersededBy, lectureId: 'lecture', type: 'paragraph', codeLang: null, calloutKind: null,
  sortKey: id, status: supersededBy ? 'retracted' : 'stable', audioStartMs: 0, audioEndMs: 0, revision: 1, updatedAt: 1,
});

it('always excludes marked blocks and their known replacements while masking a temporary export copy', () => {
  const notes = [block('first', 'Private cost', 'second'), block('second', 'Renamed private cost'),
    block('aside', '**Nói** riêng: price'), block('public', 'Contact jane@example.net or 0912 345 678.')];
  const ids = privateBlockIds(notes, parsePrivateNoteIds('["first"]'));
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
  expect(() => parsePrivateNoteIds('{"wrong":true}')).toThrow();
});
