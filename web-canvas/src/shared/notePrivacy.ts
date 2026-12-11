import type { BlockDelta, NoteBlock } from '../bridge-client/types';

export const PRIVATE_NOTES_CHANGED = 'keyleaf-private-notes-changed';
const keyPrefix = 'keyleaf:private-notes:v1:';
const emptyIds: ReadonlySet<string> = new Set();
type BlockLineage = Pick<NoteBlock, 'id' | 'supersededBy'>;
const pendingLineage = new Map<string, Map<string, BlockLineage>>();
interface NativeNotePrivacy {
  snapshots: Map<string, string>;
  save: (lectureId: string, settings: string | null) => Promise<boolean>;
}

let nativeWrite = Promise.resolve();

function getNativeNotePrivacy(): NativeNotePrivacy | undefined {
  if (typeof window === 'undefined') return undefined;
  const host = window as Window & {
    __KEYLEAF_NOTE_PRIVACY__?: NativeNotePrivacy;
    webkit?: { messageHandlers?: { keyleafNotePrivacy?: unknown } };
  };
  const store = host.__KEYLEAF_NOTE_PRIVACY__;
  if (!store && host.webkit?.messageHandlers?.keyleafNotePrivacy) {
    throw new Error('Private note settings are unavailable');
  }
  return store;
}

function enqueueNativeWrite(write: () => Promise<void>): Promise<void> {
  const operation = nativeWrite.then(write);
  nativeWrite = operation.catch(() => {});
  return operation;
}

export function privateNoteKey(lectureId: string): string {
  return keyPrefix + lectureId;
}

function readStoredPrivateNoteSnapshot(lectureId: string | null | undefined): string | null {
  if (!lectureId || typeof window === 'undefined') return null;
  const store = getNativeNotePrivacy();
  return store ? store.snapshots.get(lectureId) ?? null : window.localStorage.getItem(privateNoteKey(lectureId));
}

export function readPrivateNoteSnapshot(lectureId: string | null | undefined): string | null {
  const stored = readStoredPrivateNoteSnapshot(lectureId);
  const pending = lectureId ? pendingLineage.get(lectureId) : undefined;
  if (!pending) return stored;
  const { marked, publicIds } = parsePrivateNoteSettings(stored);
  return serializePrivateNoteIds(privateBlockIds([...pending.values()], marked, publicIds), publicIds);
}

function parseIds(value: unknown): Set<string> {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) {
    throw new Error('Private note settings are invalid');
  }
  return new Set(value);
}

export function parsePrivateNoteSettings(raw: string | null) {
  const parsed: unknown = raw === null ? [] : JSON.parse(raw);
  if (Array.isArray(parsed)) return { marked: parseIds(parsed), publicIds: new Set<string>() };
  if (!parsed || typeof parsed !== 'object' || !('marked' in parsed) || !('publicIds' in parsed)) {
    throw new Error('Private note settings are invalid');
  }
  const marked = parseIds(parsed.marked);
  const publicIds = parseIds(parsed.publicIds);
  if ([...publicIds].some((id) => marked.has(id))) throw new Error('Private note settings are invalid');
  return { marked, publicIds };
}

function togglePrivateNote(lectureId: string, blockId: string, privateNote: boolean) {
  const { marked, publicIds } = parsePrivateNoteSettings(readPrivateNoteSnapshot(lectureId));
  if (privateNote) {
    marked.add(blockId);
    publicIds.delete(blockId);
  } else {
    marked.delete(blockId);
    publicIds.add(blockId);
  }
  return { marked, publicIds };
}

export async function setPrivateNote(lectureId: string, blockId: string, privateNote: boolean): Promise<void> {
  const native = getNativeNotePrivacy();
  if (!native) {
    const { marked, publicIds } = togglePrivateNote(lectureId, blockId, privateNote);
    writePrivateNoteIds(lectureId, marked, publicIds);
    return;
  }
  await enqueueNativeWrite(async () => {
    const settings = togglePrivateNote(lectureId, blockId, privateNote);
    if (privateNote) writePrivateNoteIds(lectureId, settings.marked, settings.publicIds);
    if (!await native.save(lectureId, serializePrivateNoteIds(settings.marked, settings.publicIds))) {
      throw new Error('Could not save the privacy setting');
    }
    if (!privateNote) {
      const latest = togglePrivateNote(lectureId, blockId, false);
      writePrivateNoteIds(lectureId, latest.marked, latest.publicIds);
    }
  });
}

function serializePrivateNoteIds(marked: ReadonlySet<string>, publicIds: ReadonlySet<string>): string {
  return JSON.stringify({ marked: [...marked], publicIds: [...publicIds] });
}

function writePrivateNoteIds(lectureId: string, marked: ReadonlySet<string>, publicIds = emptyIds): void {
  const snapshot = marked.size || publicIds.size ? serializePrivateNoteIds(marked, publicIds) : null;
  const native = getNativeNotePrivacy();
  if (native) {
    if (snapshot) native.snapshots.set(lectureId, snapshot);
    else native.snapshots.delete(lectureId);
  } else if (snapshot) {
    window.localStorage.setItem(privateNoteKey(lectureId), snapshot);
  } else {
    window.localStorage.removeItem(privateNoteKey(lectureId));
  }
  pendingLineage.delete(lectureId);
  window.dispatchEvent(new Event(PRIVATE_NOTES_CHANGED));
}

export function clearPrivateNotes(lectureId: string): void {
  pendingLineage.delete(lectureId);
  if (typeof window === 'undefined') return;
  try {
    const native = getNativeNotePrivacy();
    if (native) {
      void enqueueNativeWrite(async () => {
        if (await native.save(lectureId, null)) writePrivateNoteIds(lectureId, emptyIds);
      }).catch(() => {});
    } else {
      writePrivateNoteIds(lectureId, emptyIds);
    }
  } catch { /* Storage may be blocked. */ }
}

export function privateBlockIds(
  blocks: readonly BlockLineage[],
  marked: ReadonlySet<string>,
  publicIds = emptyIds,
): ReadonlySet<string> {
  if (!marked.size || !blocks.some(({ supersededBy }) => supersededBy)) return marked;
  const replacements = new Map<string, string[]>();
  for (const { id, supersededBy } of blocks) {
    if (!supersededBy) continue;
    const next = replacements.get(id);
    if (next) next.push(supersededBy);
    else replacements.set(id, [supersededBy]);
  }
  const result = new Set([...marked].filter((id) => !publicIds.has(id)));
  for (const id of result) {
    for (const replacement of replacements.get(id) ?? []) {
      if (!publicIds.has(replacement)) result.add(replacement);
    }
  }
  return result;
}

export function persistPrivateNoteLineage(lectureId: string | null, blocks: readonly BlockLineage[]): void {
  if (!lectureId || typeof window === 'undefined' || !blocks.some(({ supersededBy }) => supersededBy)) return;
  const previous = pendingLineage.get(lectureId);
  const lineage = previous ? [...previous.values(), ...blocks] : blocks;
  try {
    const { marked, publicIds } = parsePrivateNoteSettings(readStoredPrivateNoteSnapshot(lectureId));
    const inherited = privateBlockIds(lineage, marked, publicIds);
    if (inherited.size > marked.size) writePrivateNoteIds(lectureId, inherited, publicIds);
    else pendingLineage.delete(lectureId);
  } catch {
    // Retain replacement edges for this tab if storage runs out of space.
    const pending = previous ?? new Map<string, BlockLineage>();
    for (const { id, supersededBy } of blocks) {
      if (supersededBy) pending.set(JSON.stringify([id, supersededBy]), { id, supersededBy });
    }
    pendingLineage.set(lectureId, pending);
    window.dispatchEvent?.(new Event(PRIVATE_NOTES_CHANGED));
  }
}

export function persistPrivateNoteDeltas(lectureId: string, deltas: readonly BlockDelta[]): void {
  const lineage: BlockLineage[] = [];
  for (const delta of deltas) {
    if (delta.type === 'replace') lineage.push({ id: delta.retractedBlockId, supersededBy: delta.replacement.id });
    if (delta.type === 'retract' && delta.supersededBy) lineage.push({ id: delta.blockId, supersededBy: delta.supersededBy });
  }
  persistPrivateNoteLineage(lectureId, lineage);
}

export function filterPrivateNotesForExport(lectureId: string | undefined, blocks: NoteBlock[]): NoteBlock[] {
  try {
    const { marked, publicIds } = parsePrivateNoteSettings(readPrivateNoteSnapshot(lectureId));
    const ids = privateBlockIds(blocks, marked, publicIds);
    return ids.size ? blocks.filter(({ id }) => !ids.has(id)) : blocks;
  } catch {
    return [];
  }
}

const privatePhrase = /(?:^|[^\p{L}])(?:nói[\s_-]+riêng|off[\s_-]+the[\s_-]+record)(?=$|[^\p{L}])/iu;
const markdownEmphasis = /[*\x60~]|(?<![\p{L}_])_+|(?<!_)_+(?![\p{L}_])/gu;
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
    if (privatePhrase.test(block.contentMd.normalize('NFC').replace(markdownEmphasis, ''))) {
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
