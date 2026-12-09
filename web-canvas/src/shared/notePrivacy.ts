import type { NoteBlock } from '../bridge-client/types';

export const PRIVATE_NOTES_CHANGED = 'keyleaf-private-notes-changed';
const keyPrefix = 'keyleaf:private-notes:v1:';
const emptyIds: ReadonlySet<string> = new Set();

export function privateNoteKey(lectureId: string): string {
  return keyPrefix + lectureId;
}

export function readPrivateNoteSnapshot(lectureId: string | null | undefined): string | null {
  return lectureId && typeof window !== 'undefined'
    ? window.localStorage?.getItem(privateNoteKey(lectureId)) ?? null
    : null;
}

export function parsePrivateNoteIds(raw: string | null): ReadonlySet<string> {
  if (!raw) return emptyIds;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === 'string')) {
    throw new Error('Private note settings are invalid');
  }
  return new Set(parsed);
}

export function setPrivateNote(lectureId: string, blockId: string, privateNote: boolean): void {
  const ids = new Set(parsePrivateNoteIds(readPrivateNoteSnapshot(lectureId)));
  if (privateNote) ids.add(blockId);
  else ids.delete(blockId);
  const key = privateNoteKey(lectureId);
  if (ids.size) window.localStorage.setItem(key, JSON.stringify([...ids]));
  else window.localStorage.removeItem(key);
  window.dispatchEvent(new Event(PRIVATE_NOTES_CHANGED));
}

export function privateBlockIds(blocks: readonly NoteBlock[], marked: ReadonlySet<string>): ReadonlySet<string> {
  if (!marked.size) return marked;
  const replacements = new Map(blocks.map(({ id, supersededBy }) => [id, supersededBy]));
  const result = new Set(marked);
  for (const id of result) {
    const replacement = replacements.get(id);
    if (replacement) result.add(replacement);
  }
  return result;
}

export function filterPrivateNotesForExport(lectureId: string | undefined, blocks: NoteBlock[]): NoteBlock[] {
  try {
    const ids = privateBlockIds(blocks, parsePrivateNoteIds(readPrivateNoteSnapshot(lectureId)));
    return ids.size ? blocks.filter(({ id }) => !ids.has(id)) : blocks;
  } catch {
    return [];
  }
}

const privatePhrase = /(?:^|[^\p{L}])(?:nói[\s_-]+riêng|off[\s_-]+the[\s_-]+record)(?=$|[^\p{L}])/iu;
const emailPattern = /(?<![\p{L}\p{N}.%+_'’-])[\p{L}\p{N}.%+_'’-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}[\p{L}]{2,24}(?![\p{L}\p{N}-])/giu;
const phonePattern = /(?<![\p{L}\p{N}])(?:\+?\d|\(\d{2,4}\))[\d(). \u00a0-]{6,26}\d(?![\p{L}\p{N}])/gu;

export function redactNoteText(text: string) {
  let emails = 0;
  let phones = 0;
  const cleaned = text.replace(emailPattern, () => { emails += 1; return '[email hidden]'; })
    .replace(phonePattern, (candidate) => {
      const digits = candidate.replace(/\D/g, '');
      if (digits.length < 9 || digits.length > 15 || !/^(?:\+|0|\()/.test(candidate) && digits.length !== 10) {
        return candidate;
      }
      phones += 1;
      return '[phone hidden]';
    });
  return { text: cleaned, emails, phones };
}

export function reviewNotePrivacy(blocks: readonly NoteBlock[], ids: ReadonlySet<string>, mask: boolean) {
  let privateCount = 0;
  let asides = 0;
  let phones = 0;
  let emails = 0;
  const publicBlocks = blocks.flatMap((block) => {
    if (block.status === 'retracted') return [];
    if (ids.has(block.id)) { privateCount += 1; return []; }
    if (privatePhrase.test(block.contentMd.normalize('NFC').replace(/[*_\x60~]/g, ''))) {
      asides += 1;
      return mask ? [] : [block];
    }
    const cleaned = redactNoteText(block.contentMd);
    phones += cleaned.phones;
    emails += cleaned.emails;
    return [mask && block.contentMd !== cleaned.text ? { ...block, contentMd: cleaned.text } : block];
  });
  return { blocks: publicBlocks, privateCount, asides, phones, emails };
}
