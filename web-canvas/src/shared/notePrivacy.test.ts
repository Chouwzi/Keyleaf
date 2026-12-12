import { expect, it, vi } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import {
  filterPrivateNotesForExport, parsePrivateNoteSettings, persistPrivateNoteDeltas,
  persistPrivateNoteLineage, privateBlockIds, redactNoteText, reviewNotePrivacy, setPrivateNote,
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

it.each(['nói_riêng', 'off_the_record', '__off_the_record__', '_nói_ _riêng_', '**Nói** riêng'])(
  'finds and removes a private aside written as %s',
  (label) => {
    const notes = [block('aside', label + ' Keep this to ourselves.'), block('public', 'Public agenda')];
    expect(reviewNotePrivacy(notes, new Set(), false).asides).toBe(1);
    expect(reviewNotePrivacy(notes, new Set(), true).blocks).toEqual([notes[1]]);
  },
);

it('persists replacement privacy and respects a later decision to make a replacement public', async () => {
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
    await setPrivateNote('lecture', 'original', true);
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
    await setPrivateNote('lecture', last.id, false);
    const ancestry = [block('original', '', next.id), block(next.id, '', last.id)];
    expect(filterPrivateNotesForExport('lecture', [...ancestry, last])).toEqual([last]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('restores native privacy choices in a new window and waits for a successful unmark', async () => {
  const saved = new Map<string, string>();
  const save = vi.fn(async (lectureId: string, settings: string) => {
    saved.set(lectureId, settings);
    return true;
  });
  const makeWindow = () => ({
    dispatchEvent: vi.fn(),
    __KEYLEAF_NOTE_PRIVACY__: { snapshots: new Map(saved), save },
  });
  const notes = [block('private', 'Keep this in the session')];
  vi.stubGlobal('window', makeWindow());
  try {
    await setPrivateNote('lecture', 'private', true);
    vi.stubGlobal('window', makeWindow());
    expect(filterPrivateNotesForExport('lecture', notes)).toEqual([]);
    save.mockResolvedValueOnce(false);
    await expect(setPrivateNote('lecture', 'private', false)).rejects.toThrow('Could not save');
    expect(filterPrivateNotesForExport('lecture', notes)).toEqual([]);
    await setPrivateNote('lecture', 'private', false);
    expect(filterPrivateNotesForExport('lecture', notes)).toEqual(notes);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['false', 'rejection'])('rolls back a native mark after %s and allows retry', async (failure) => {
  const snapshots = new Map([['lecture', '{"marked":["other"],"publicIds":["first"]}']]);
  const save = vi.fn(async (_lectureId: string, _settings: string | null) => true);
  let finish!: () => void;
  save.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => failure === 'false' ? resolve(false) : reject(new Error('Write failed'));
  }));
  const dispatchEvent = vi.fn();
  vi.stubGlobal('window', { dispatchEvent, __KEYLEAF_NOTE_PRIVACY__: { snapshots, save } });
  const first = block('first', 'Keep this in the session');
  const other = block('other', 'Another private note');
  try {
    const result = expect(setPrivateNote('lecture', first.id, true)).rejects.toThrow();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(filterPrivateNotesForExport('lecture', [first, other])).toEqual([]);
    expect(parsePrivateNoteSettings(snapshots.get('lecture')!).publicIds).toEqual(new Set([first.id]));
    finish();
    await result;
    expect(filterPrivateNotesForExport('lecture', [first, other])).toEqual([first]);
    expect(dispatchEvent.mock.calls.map(([event]) => event.type)).toEqual([
      'keyleaf-private-notes-changed', 'keyleaf-private-notes-changed',
    ]);
    await setPrivateNote('lecture', first.id, true);
    expect(filterPrivateNotesForExport('lecture', [first, other])).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps concurrent replacements private and persists them after the native unmark', async () => {
  const snapshots = new Map([['lecture', '{"marked":["first"],"publicIds":[]}']]);
  const saved = new Map(snapshots);
  let finishUnmark!: () => void;
  let finishLineage!: () => void;
  const save = vi.fn((_lectureId: string, snapshot: string) => new Promise<boolean>((resolve) => {
    const finish = () => { saved.set('lecture', snapshot); resolve(true); };
    if (save.mock.calls.length === 1) finishUnmark = finish;
    else finishLineage = finish;
  }));
  const makeWindow = (cached: Map<string, string>) => ({
    dispatchEvent: vi.fn(), __KEYLEAF_NOTE_PRIVACY__: { snapshots: cached, save },
  });
  vi.stubGlobal('window', makeWindow(snapshots));
  const first = block('first', 'Original note');
  const second = block('second', 'First replacement');
  const third = block('third', 'Final replacement');
  try {
    const unmark = setPrivateNote('lecture', first.id, false);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    persistPrivateNoteLineage('lecture', [block(first.id, '', second.id), block(second.id, '', third.id)]);
    expect(filterPrivateNotesForExport('lecture', [first, second, third])).toEqual([]);
    expect(save).toHaveBeenCalledTimes(1);

    finishUnmark();
    await unmark;
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(filterPrivateNotesForExport('lecture', [first, second, third])).toEqual([first]);
    finishLineage();
    await vi.waitFor(() => expect(snapshots.get('lecture')).toBe(saved.get('lecture')));
    vi.stubGlobal('window', makeWindow(new Map(saved)));
    expect(filterPrivateNotesForExport('lecture', [first, second, third])).toEqual([first]);
    expect(parsePrivateNoteSettings(saved.get('lecture')!).marked).toEqual(new Set([second.id, third.id]));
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
