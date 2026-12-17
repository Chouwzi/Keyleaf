import type { BlockDelta, NoteBlock } from '../bridge-client/types';
import {
  isScreenCaptureBlock,
  parseScreenCapturePayload,
  serializeScreenCapturePayload,
} from './screenCapturePayload';

export const PRIVATE_NOTES_CHANGED = 'keyleaf-private-notes-changed';
const keyPrefix = 'keyleaf:private-notes:v1:';
const emptyIds: ReadonlySet<string> = new Set();
let activePrivacyUserScope: string | null = null;

export interface PrivateNotesChangeDetail {
  source: 'local' | 'remote' | 'scope';
  lectureId?: string;
}

function sanitizePrivacyScope(raw: string | null): string | null {
  if (!raw || raw.trim().length === 0) return null;
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96) || null;
}

export function setPrivateNotesUserScope(userId: string | null): void {
  const nextScope = sanitizePrivacyScope(userId);
  if (nextScope === activePrivacyUserScope) return;
  activePrivacyUserScope = nextScope;
  pendingLineage.clear();
  notifyPrivacyChanged({ source: 'scope' });
}
type BlockLineage = Pick<NoteBlock, 'id' | 'supersededBy'>;
type PrivacySettings = { marked: Set<string>; publicIds: Set<string> };
interface PendingLineage {
  edges: ReadonlyMap<string, BlockLineage>;
  inherited: ReadonlySet<string>;
}
const pendingLineage = new Map<string, PendingLineage>();
interface NativeNotePrivacy {
  snapshots: Map<string, string>;
  save: (lectureId: string, settings: string | null) => Promise<boolean>;
}

let nativeWrite = Promise.resolve();
let pendingNativeMark: { lectureId: string; blockIds: ReadonlySet<string> } | undefined;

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
  return activePrivacyUserScope
    ? `${keyPrefix}user:${activePrivacyUserScope}:${lectureId}`
    : keyPrefix + lectureId;
}

function readStoredPrivateNoteSnapshot(lectureId: string | null | undefined): string | null {
  if (!lectureId || typeof window === 'undefined') return null;
  const store = getNativeNotePrivacy();
  return store ? store.snapshots.get(lectureId) ?? null : window.localStorage.getItem(privateNoteKey(lectureId));
}

export function readPrivateNoteSnapshot(lectureId: string | null | undefined): string | null {
  const stored = readStoredPrivateNoteSnapshot(lectureId);
  if (!lectureId) return stored;
  const pending = pendingLineage.get(lectureId);
  const markingIds = pendingNativeMark?.lectureId === lectureId ? pendingNativeMark.blockIds : undefined;
  if (!pending && !markingIds?.size) return stored;
  const settings = parsePrivateNoteSettings(stored);
  if (markingIds) {
    for (const id of markingIds) {
      settings.marked.add(id);
      settings.publicIds.delete(id);
    }
  }
  applyLineage(settings, pending);
  return serializePrivateNoteIds(settings.marked, settings.publicIds);
}

export function readPrivateSearchMarkers(lectureId: string): string[] | null {
  try {
    return [...parsePrivateNoteSettings(readPrivateNoteSnapshot(lectureId)).marked];
  } catch {
    return null;
  }
}

function applyLineage(settings: PrivacySettings, pending: PendingLineage | undefined): void {
  if (!pending) return;
  for (const id of pending.inherited) {
    if (!settings.publicIds.has(id)) settings.marked.add(id);
  }
  for (const id of privateBlockIds([...pending.edges.values()], settings.marked, settings.publicIds)) {
    settings.marked.add(id);
  }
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

function applyPrivateNoteBatch(
  lectureId: string,
  blockIds: readonly string[],
  privateNote: boolean,
): PrivacySettings {
  const { marked, publicIds } = parsePrivateNoteSettings(readPrivateNoteSnapshot(lectureId));
  for (const blockId of blockIds) {
    if (privateNote) {
      marked.add(blockId);
      publicIds.delete(blockId);
    } else {
      marked.delete(blockId);
      publicIds.add(blockId);
    }
  }
  return { marked, publicIds };
}

export async function setPrivateNotesBatch(
  lectureId: string,
  blockIds: readonly string[],
  privateNote: boolean,
): Promise<void> {
  const uniqueIds = [...new Set(blockIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return;

  const native = getNativeNotePrivacy();
  if (!native) {
    const { marked, publicIds } = applyPrivateNoteBatch(lectureId, uniqueIds, privateNote);
    writePrivateNoteIds(lectureId, marked, publicIds);
    return;
  }

  await enqueueNativeWrite(async () => {
    const pending = pendingLineage.get(lectureId);
    if (privateNote) {
      pendingNativeMark = { lectureId, blockIds: new Set(uniqueIds) };
      notifyPrivacyChanged();
    }
    try {
      const settings = applyPrivateNoteBatch(lectureId, uniqueIds, privateNote);
      const snapshot = serializePrivateNoteIds(settings.marked, settings.publicIds);
      if (!await native.save(lectureId, snapshot)) throw new Error('Could not save the privacy setting');

      const latest = pendingLineage.get(lectureId);
      if (!privateNote && latest && latest !== pending) {
        // Replacements created during the save still inherit the original privacy choice.
        const inherited = applyPrivateNoteBatch(lectureId, uniqueIds, false).marked;
        pendingLineage.set(lectureId, { ...latest, inherited });
      }
      native.snapshots.set(lectureId, snapshot);
      if (latest === pending) pendingLineage.delete(lectureId);
    } finally {
      pendingNativeMark = undefined;
      notifyPrivacyChanged();
    }
  });
}

export async function setPrivateNote(
  lectureId: string,
  blockId: string,
  privateNote: boolean,
): Promise<void> {
  await setPrivateNotesBatch(lectureId, [blockId], privateNote);
}

function serializePrivateNoteIds(marked: ReadonlySet<string>, publicIds: ReadonlySet<string>): string {
  return JSON.stringify({ marked: [...marked], publicIds: [...publicIds] });
}

function writePrivateNoteIds(
  lectureId: string,
  marked: ReadonlySet<string>,
  publicIds = emptyIds,
  source: 'local' | 'remote' = 'local',
): void {
  if (marked.size || publicIds.size) {
    window.localStorage.setItem(privateNoteKey(lectureId), serializePrivateNoteIds(marked, publicIds));
  } else {
    window.localStorage.removeItem(privateNoteKey(lectureId));
  }
  pendingLineage.delete(lectureId);
  notifyPrivacyChanged({ source, lectureId });
}

function notifyPrivacyChanged(detail?: PrivateNotesChangeDetail): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  if (detail) {
    try {
      window.dispatchEvent(new CustomEvent<PrivateNotesChangeDetail>(PRIVATE_NOTES_CHANGED, { detail }));
      return;
    } catch {
      // Fall back to basic Event
    }
  }
  window.dispatchEvent(new Event(PRIVATE_NOTES_CHANGED));
}

export function readPrivateNoteArrays(lectureId: string): {
  marked: string[];
  publicIds: string[];
} {
  try {
    const parsed = parsePrivateNoteSettings(readPrivateNoteSnapshot(lectureId));
    return {
      marked: [...parsed.marked],
      publicIds: [...parsed.publicIds],
    };
  } catch {
    return { marked: [], publicIds: [] };
  }
}

export function applyRemotePrivateNoteSettings(
  lectureId: string,
  markedIds: readonly string[],
  publicIds: readonly string[] = [],
): void {
  if (!lectureId || typeof window === 'undefined') return;
  const native = getNativeNotePrivacy();
  if (native) return;
  try {
    const markedSet = new Set(markedIds.filter((id) => typeof id === 'string' && id.trim().length > 0));
    const publicSet = new Set(
      publicIds.filter((id) => typeof id === 'string' && id.trim().length > 0 && !markedSet.has(id)),
    );
    writePrivateNoteIds(lectureId, markedSet, publicSet, 'remote');
  } catch {
    // Ignore storage quota or restricted storage errors
  }
}

export function clearPrivateNotes(lectureId: string): void {
  if (typeof window === 'undefined') return;
  try {
    const native = getNativeNotePrivacy();
    if (native) {
      void enqueueNativeWrite(async () => {
        if (!await native.save(lectureId, null)) return;
        native.snapshots.delete(lectureId);
        pendingLineage.delete(lectureId);
        notifyPrivacyChanged();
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
  const edges = new Map(previous?.edges);
  for (const { id, supersededBy } of blocks) {
    if (supersededBy) edges.set(JSON.stringify([id, supersededBy]), { id, supersededBy });
  }
  const pending = { edges, inherited: previous?.inherited ?? emptyIds };
  pendingLineage.set(lectureId, pending);
  try {
    const native = getNativeNotePrivacy();
    if (native) {
      // Filter replacements immediately. Serialize durable changes with manual privacy toggles.
      notifyPrivacyChanged();
      void enqueueNativeWrite(async () => {
        const current = pendingLineage.get(lectureId);
        if (!current) return;
        const saved = parsePrivateNoteSettings(native.snapshots.get(lectureId) ?? null);
        const previousSize = saved.marked.size;
        applyLineage(saved, current);
        if (saved.marked.size !== previousSize) {
          const snapshot = serializePrivateNoteIds(saved.marked, saved.publicIds);
          if (!await native.save(lectureId, snapshot)) return;
          native.snapshots.set(lectureId, snapshot);
        }
        if (pendingLineage.get(lectureId) === current) pendingLineage.delete(lectureId);
        notifyPrivacyChanged();
      }).catch(() => {});
      return;
    }
    const { marked, publicIds } = parsePrivateNoteSettings(readStoredPrivateNoteSnapshot(lectureId));
    const inherited = privateBlockIds([...edges.values()], marked, publicIds);
    if (inherited.size > marked.size) writePrivateNoteIds(lectureId, inherited, publicIds);
    else pendingLineage.delete(lectureId);
  } catch {
    // The pending edges keep replacements private if storage runs out of space.
    notifyPrivacyChanged();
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

function containsPrivateAside(text: string): boolean {
  return privatePhrase.test(text.normalize('NFC').replace(markdownEmphasis, ''));
}

function reviewScreenCaptureBlockPrivacy(
  block: NoteBlock,
  mask: boolean,
): { blocks: NoteBlock[]; asides: number; phones: number; emails: number } {
  const payload = parseScreenCapturePayload(block.contentMd);
  if (!payload) {
    return { blocks: [block], asides: 0, phones: 0, emails: 0 };
  }
  if (payload.redacted) {
    return { blocks: [block], asides: 0, phones: 0, emails: 0 };
  }
  if (containsPrivateAside(payload.title) || containsPrivateAside(payload.ocrSummary)) {
    return { blocks: mask ? [] : [block], asides: 1, phones: 0, emails: 0 };
  }
  const cleanedTitle = redactNoteText(payload.title);
  const cleanedOcr = redactNoteText(payload.ocrSummary);
  const phones = cleanedTitle.phones + cleanedOcr.phones;
  const emails = cleanedTitle.emails + cleanedOcr.emails;
  const changed =
    cleanedTitle.text !== payload.title || cleanedOcr.text !== payload.ocrSummary;
  if (!mask || !changed) {
    return { blocks: [block], asides: 0, phones, emails };
  }
  const serialized = serializeScreenCapturePayload({
    ...payload,
    title: cleanedTitle.text || 'Captured screen',
    ocrSummary: cleanedOcr.text,
  });
  return { blocks: [{ ...block, contentMd: serialized }], asides: 0, phones, emails };
}

export function reviewNotePrivacy(blocks: readonly NoteBlock[], ids: ReadonlySet<string>, mask: boolean) {
  let privateCount = 0;
  let asides = 0;
  let phones = 0;
  let emails = 0;
  const publicBlocks = blocks.flatMap((block) => {
    if (block.status === 'retracted') return [];
    if (ids.has(block.id)) { privateCount += 1; return []; }
    if (isScreenCaptureBlock(block)) {
      const reviewed = reviewScreenCaptureBlockPrivacy(block, mask);
      asides += reviewed.asides;
      phones += reviewed.phones;
      emails += reviewed.emails;
      return reviewed.blocks;
    }
    if (containsPrivateAside(block.contentMd)) {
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
