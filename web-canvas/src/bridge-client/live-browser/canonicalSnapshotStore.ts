import { FractionalIndex } from '../../shared/fractionalIndex';
import { isScreenCaptureBlock } from '../../shared/screenCapturePayload';
import type { NoteBlock, NoteSummaryStyle } from '../types';
import {
  auditDocumentRedundancy,
  buildDeterministicCleanupPlan,
  buildRecoveryCleanupScope,
  passesStrictRecoveryMonotonicGate,
  type CleanupAction,
} from './liveDedupEngine';
import {
  buildScopedLectureDbName,
  ScopedLectureIdbStore,
} from './scopedLectureIdb';

export const CANONICAL_SNAPSHOTS_DB_NAME = 'keyleaf_canonical_snapshots_v1';
const CANONICAL_SNAPSHOTS_DB_VERSION = 1;
const SNAPSHOTS_STORE_NAME = 'snapshots';

export type UserEditOrigin = 'created_by_user' | 'edited_from_ai';

export interface CachedStyleView {
  style: NoteSummaryStyle;
  sourceSignature: string;
  blocks: NoteBlock[];
  updatedAt: number;
  userLockedPreservedCount: number;
}

export interface LateRecoveryRefreshState {
  count: number;
  rangeLabel: string | null;
  updatedAt: number;
}

export interface LectureCanonicalSnapshotRecord {
  lectureId: string;
  activeStyle: NoteSummaryStyle | null;
  canonicalBlocks: NoteBlock[];
  sourceSignature: string;
  userEditOriginMap: Record<string, UserEditOrigin>;
  styleViews: Partial<Record<NoteSummaryStyle, CachedStyleView>>;
  lateRecoveryRefresh: LateRecoveryRefreshState | null;
  updatedAt: number;
}

export interface CanonicalSnapshotStoreOptions {
  dbName?: string;
  useMemoryOnly?: boolean;
  openDatabase?: (dbName: string) => Promise<IDBDatabase | null>;
  clock?: () => number;
}

export interface ApplyCanonicalCleanupOptions {
  readonly touchedBlockIds?: ReadonlySet<string>;
  readonly appliedDeltas?: {
    readonly updatedBlocks?: readonly NoteBlock[];
    readonly insertedBlocks?: readonly NoteBlock[];
    readonly retractedBlockIds?: readonly string[];
  };
  readonly readProtectedBlockIds: (blocks: readonly NoteBlock[]) => ReadonlySet<string> | null;
  readonly transcriptSegmentCount?: number;
  readonly noteLanguage?: string;
  readonly customPrompt?: string;
}

export function isCompressedSummaryStyle(style: NoteSummaryStyle): boolean {
  return style === 'concise' || style === 'meeting';
}

export function buildScopedSnapshotDbName(
  userId: string | null | undefined,
  baseName: string = CANONICAL_SNAPSHOTS_DB_NAME,
): string {
  return buildScopedLectureDbName(userId, baseName);
}

/**
 * Deterministic FNV-1a 64-bit hex fingerprint over canonical blocks + transcript count + language
 * + custom instruction so per-style IDB view cache hits are 0ms and auto-invalidate on edits/backfill.
 */
export function computeCanonicalSourceSignature(
  blocks: readonly NoteBlock[],
  options: {
    transcriptSegmentCount?: number;
    noteLanguage?: string;
    customPrompt?: string;
  } = {},
): string {
  const active = blocks
    .filter((b) => b.status !== 'retracted')
    .sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const mix = (str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= code + ((i + 1) & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
  };

  mix(`n=${active.length}|t=${options.transcriptSegmentCount ?? 0}|l=${options.noteLanguage ?? 'auto'}|c=${options.customPrompt ?? ''}`);
  for (const b of active) {
    mix(`\u001f${b.id}|${b.type}|${b.sortKey}|${b.audioStartMs}|${b.status}|${b.contentMd}`);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${part1}${part2}`;
}

/**
 * Secondary-device honesty rule (zero contracts/ breakage):
 * When a synced secondary device has no local Canonical Capture Snapshot,
 * forward compression (`Auto/Study -> Brief/Meeting`) is allowed (caching pre-compression
 * blocks locally), whereas hallucinated expansion (`Brief -> Study/Auto` or `Meeting -> Study`)
 * is honestly refused so Keyleaf never invents missing details.
 */
export function canSwitchStyleWithoutSnapshot(
  fromStyle: NoteSummaryStyle,
  toStyle: NoteSummaryStyle,
): { allowed: true } | { allowed: false; reason: 'cannot_expand_compressed_without_snapshot' } {
  if (fromStyle === toStyle) return { allowed: true };
  if (fromStyle === 'concise' && (toStyle === 'study' || toStyle === 'auto' || toStyle === 'meeting')) {
    return { allowed: false, reason: 'cannot_expand_compressed_without_snapshot' };
  }
  if (fromStyle === 'meeting' && (toStyle === 'study' || toStyle === 'auto')) {
    return { allowed: false, reason: 'cannot_expand_compressed_without_snapshot' };
  }
  return { allowed: true };
}

/**
 * Preserves user-created notes (`created_by_user`), `user_locked` edits, and Private Note blocks
 * (`protectedBlockIds`) across style switches without losing manual additions or private content.
 */
export function reconcileUserEditsAcrossStyleSwitch(
  targetBlocks: readonly NoteBlock[],
  currentBlocks: readonly NoteBlock[],
  userEditOriginMap: Readonly<Record<string, UserEditOrigin>>,
  protectedBlockIds?: ReadonlySet<string>,
): { blocks: NoteBlock[]; preservedUserEditCount: number } {
  const result = targetBlocks.map((b) => ({ ...b }));
  const targetById = new Map<string, number>();
  result.forEach((b, idx) => targetById.set(b.id, idx));

  let preservedUserEditCount = 0;

  for (const cur of currentBlocks) {
    if (cur.status === 'retracted') continue;
    const origin = userEditOriginMap[cur.id];
    const isCreatedByUser = origin === 'created_by_user';
    const isLocked = cur.status === 'user_locked';
    const isProtected = protectedBlockIds?.has(cur.id) === true || isScreenCaptureBlock(cur);
    if (!isCreatedByUser && !isLocked && !isProtected) continue;

    const existingIdx = targetById.get(cur.id);
    if (existingIdx !== undefined) {
      const target = result[existingIdx]!;
      if ((isLocked || isProtected) && target.contentMd !== cur.contentMd) {
        result[existingIdx] = { ...cur };
        if (isLocked || isCreatedByUser) preservedUserEditCount += 1;
      } else if (isLocked) {
        preservedUserEditCount += 1;
      }
      continue;
    }

    if (isProtected || isCreatedByUser || (isLocked && origin !== 'edited_from_ai')) {
      result.push({ ...cur });
      targetById.set(cur.id, result.length - 1);
      if (isCreatedByUser || isLocked) preservedUserEditCount += 1;
    }
  }

  result.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
  return { blocks: result, preservedUserEditCount };
}

function cloneBlocks(blocks: readonly NoteBlock[]): NoteBlock[] {
  return blocks.map((b) => ({ ...b }));
}

function cloneSnapshotRecord(rec: LectureCanonicalSnapshotRecord): LectureCanonicalSnapshotRecord {
  const styleViews: Partial<Record<NoteSummaryStyle, CachedStyleView>> = {};
  for (const key of Object.keys(rec.styleViews) as NoteSummaryStyle[]) {
    const view = rec.styleViews[key];
    if (view) {
      styleViews[key] = {
        ...view,
        blocks: cloneBlocks(view.blocks),
      };
    }
  }
  return {
    lectureId: rec.lectureId,
    activeStyle: rec.activeStyle,
    canonicalBlocks: cloneBlocks(rec.canonicalBlocks),
    sourceSignature: rec.sourceSignature,
    userEditOriginMap: { ...rec.userEditOriginMap },
    styleViews,
    lateRecoveryRefresh: rec.lateRecoveryRefresh ? { ...rec.lateRecoveryRefresh } : null,
    updatedAt: rec.updatedAt,
  };
}

function validateSnapshotRecord(raw: unknown): LectureCanonicalSnapshotRecord | null {
  const rec = raw as LectureCanonicalSnapshotRecord | undefined;
  return rec && typeof rec.lectureId === 'string' && Array.isArray(rec.canonicalBlocks)
    ? rec
    : null;
}

function isProtectedOrImmutableCanonicalBlock(
  block: NoteBlock,
  protectedIds: ReadonlySet<string>,
): boolean {
  return (
    block.status === 'user_locked' ||
    protectedIds.has(block.id) ||
    isScreenCaptureBlock(block)
  );
}

function compareBySortKey(a: NoteBlock, b: NoteBlock): number {
  if (a.sortKey < b.sortKey) return -1;
  return a.sortKey > b.sortKey ? 1 : 0;
}

function applyPrecomputedDeltasToCanonical(
  existingBlocks: readonly NoteBlock[],
  deltas: NonNullable<ApplyCanonicalCleanupOptions['appliedDeltas']>,
  protectedIds: ReadonlySet<string>,
): { blocks: NoteBlock[]; changed: boolean } {
  const byId = new Map<string, NoteBlock>();
  for (const b of existingBlocks) {
    if (b.status !== 'retracted') {
      byId.set(b.id, { ...b });
    }
  }
  let changed = false;

  for (const retractedId of deltas.retractedBlockIds ?? []) {
    const target = byId.get(retractedId);
    if (!target || isProtectedOrImmutableCanonicalBlock(target, protectedIds)) continue;
    byId.delete(retractedId);
    changed = true;
  }

  for (const upd of deltas.updatedBlocks ?? []) {
    if (upd.status === 'retracted' || protectedIds.has(upd.id) || isScreenCaptureBlock(upd)) continue;
    const prev = byId.get(upd.id);
    if (prev && isProtectedOrImmutableCanonicalBlock(prev, protectedIds)) continue;
    byId.set(upd.id, { ...upd });
    changed = true;
  }

  for (const ins of deltas.insertedBlocks ?? []) {
    if (ins.status === 'retracted' || protectedIds.has(ins.id) || isScreenCaptureBlock(ins)) continue;
    byId.set(ins.id, { ...ins });
    changed = true;
  }

  const sorted = [...byId.values()].sort(compareBySortKey);
  return { blocks: sorted, changed };
}

function applyCleanupActionsToCanonical(
  lectureId: string,
  existingBlocks: readonly NoteBlock[],
  plan: readonly CleanupAction[],
  protectedIds: ReadonlySet<string>,
  nowMs: number,
): { blocks: NoteBlock[]; changed: boolean } {
  const working = existingBlocks
    .filter((b) => b.status !== 'retracted')
    .map((b) => ({ ...b }));
  const tempIdMap = new Map<string, string>();
  let changed = false;
  let insertSeq = 0;

  for (const action of plan) {
    if (action.kind === 'update') {
      const target = working.find((b) => b.id === action.targetBlockId);
      if (!target || isProtectedOrImmutableCanonicalBlock(target, protectedIds)) continue;
      target.type = action.type;
      target.contentMd = action.contentMd;
      target.codeLang = action.codeLang;
      target.calloutKind = action.calloutKind;
      target.updatedAt = nowMs;
      changed = true;
      continue;
    }

    if (action.kind === 'retract') {
      const idx = working.findIndex((b) => b.id === action.targetBlockId);
      if (idx < 0 || isProtectedOrImmutableCanonicalBlock(working[idx]!, protectedIds)) continue;
      working.splice(idx, 1);
      changed = true;
      continue;
    }

    const resolvedAfterId = tempIdMap.get(action.afterBlockId) ?? action.afterBlockId;
    const afterIdx = working.findIndex((b) => b.id === resolvedAfterId);
    if (afterIdx < 0) continue;
    const prevKey = working[afterIdx]!.sortKey;
    const nextKey = working[afterIdx + 1]?.sortKey ?? null;
    const sortKey =
      FractionalIndex.between(prevKey, nextKey) ??
      FractionalIndex.between(prevKey, null) ??
      prevKey;
    insertSeq += 1;
    const newId = `blk_canon_${nowMs}_${insertSeq}`;
    if (action.tempId) tempIdMap.set(action.tempId, newId);
    working.splice(afterIdx + 1, 0, {
      id: newId,
      lectureId,
      sortKey,
      type: action.type,
      contentMd: action.contentMd,
      codeLang: action.codeLang,
      calloutKind: action.calloutKind,
      audioStartMs: action.audioStartMs,
      audioEndMs: action.audioEndMs,
      status: 'stable',
      supersededBy: null,
      revision: (working[afterIdx]!.revision ?? 1) + 1,
      updatedAt: nowMs,
    });
    changed = true;
  }

  working.sort(compareBySortKey);
  return { blocks: working, changed };
}

/**
 * Account-scoped IndexedDB store holding each lecture's lossless Canonical Capture Snapshot,
 * per-style cached `NoteBlock[]` views (0ms lossless `Study <-> Key Brief` toggling),
 * `userEditOriginMap`, and late-recovery compressed-view refresh state.
 */
export class CanonicalSnapshotStore {
  private readonly idb: ScopedLectureIdbStore<LectureCanonicalSnapshotRecord>;
  private readonly clock: () => number;

  constructor(options: CanonicalSnapshotStoreOptions = {}) {
    this.idb = new ScopedLectureIdbStore<LectureCanonicalSnapshotRecord>({
      baseDbName: options.dbName ?? CANONICAL_SNAPSHOTS_DB_NAME,
      dbVersion: CANONICAL_SNAPSHOTS_DB_VERSION,
      storeName: SNAPSHOTS_STORE_NAME,
      useMemoryOnly: options.useMemoryOnly,
      openDatabase: options.openDatabase,
      validate: validateSnapshotRecord,
      clone: cloneSnapshotRecord,
    });
    this.clock = options.clock ?? (() => Date.now());
  }

  getScopeEpoch(): number {
    return this.idb.getScopeEpoch();
  }

  getUserScope(): string | null {
    return this.idb.getUserScope();
  }

  getActiveDbName(): string {
    return this.idb.getActiveDbName();
  }

  close(): void {
    this.idb.close();
  }

  setUserScope(userId: string | null | undefined): void {
    this.idb.setUserScope(userId);
  }

  purgeScope(userId: string | null | undefined): Promise<void> {
    return this.idb.purgeScope(userId);
  }

  hydrateAllForCurrentScope(): Promise<LectureCanonicalSnapshotRecord[]> {
    return this.idb.hydrateAllForCurrentScope();
  }

  getRecordSync(lectureId: string): LectureCanonicalSnapshotRecord | null {
    return this.idb.getSync(lectureId);
  }

  async getRecord(lectureId: string): Promise<LectureCanonicalSnapshotRecord | null> {
    const epoch = this.idb.getScopeEpoch();
    return this.idb.enqueueOp(lectureId, () => this.idb.loadUnlocked(lectureId, epoch));
  }

  /**
   * Captures the lossless chronological snapshot before first compression/style-switch.
   * Never overwrites an existing canonical snapshot unless `forceReplace` is true
   * (e.g., after resuming live recording or rebuilding from audio).
   */
  async ensureCanonicalSnapshot(
    lectureId: string,
    blocks: readonly NoteBlock[],
    options: {
      activeStyle?: NoteSummaryStyle;
      transcriptSegmentCount?: number;
      noteLanguage?: string;
      customPrompt?: string;
      forceReplace?: boolean;
    } = {},
  ): Promise<LectureCanonicalSnapshotRecord> {
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    return this.idb.enqueueOp(lectureId, async () => {
      const existing = await this.idb.loadUnlocked(lectureId, epoch);
      const activeBlocks = blocks.filter((b) => b.status !== 'retracted');
      const nextSig = computeCanonicalSourceSignature(activeBlocks, {
        transcriptSegmentCount: options.transcriptSegmentCount,
        noteLanguage: options.noteLanguage,
        customPrompt: options.customPrompt,
      });

      if (existing && existing.canonicalBlocks.length > 0 && !options.forceReplace) {
        if (options.activeStyle && existing.activeStyle !== options.activeStyle) {
          existing.activeStyle = options.activeStyle;
          existing.updatedAt = this.clock();
          await this.idb.persistUnlocked(existing, epoch, gen);
        }
        return existing;
      }

      const record: LectureCanonicalSnapshotRecord = {
        lectureId,
        activeStyle: options.activeStyle ?? existing?.activeStyle ?? 'auto',
        canonicalBlocks: cloneBlocks(activeBlocks),
        sourceSignature: nextSig,
        userEditOriginMap: { ...(existing?.userEditOriginMap ?? {}) },
        styleViews: options.forceReplace ? {} : { ...(existing?.styleViews ?? {}) },
        lateRecoveryRefresh: options.forceReplace ? null : (existing?.lateRecoveryRefresh ?? null),
        updatedAt: this.clock(),
      };
      await this.idb.persistUnlocked(record, epoch, gen);
      return cloneSnapshotRecord(record);
    });
  }

  async setActiveStyle(lectureId: string, style: NoteSummaryStyle): Promise<void> {
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    await this.idb.enqueueOp(lectureId, async () => {
      const existing = await this.idb.loadUnlocked(lectureId, epoch);
      const next: LectureCanonicalSnapshotRecord = existing
        ? { ...existing, activeStyle: style, updatedAt: this.clock() }
        : {
            lectureId,
            activeStyle: style,
            canonicalBlocks: [],
            sourceSignature: '',
            userEditOriginMap: {},
            styleViews: {},
            lateRecoveryRefresh: null,
            updatedAt: this.clock(),
          };
      await this.idb.persistUnlocked(next, epoch, gen);
    });
  }

  async recordUserEditOrigin(
    lectureId: string,
    blockId: string,
    origin: UserEditOrigin,
  ): Promise<void> {
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    await this.idb.enqueueOp(lectureId, async () => {
      const existing = await this.idb.loadUnlocked(lectureId, epoch);
      const next: LectureCanonicalSnapshotRecord = existing
        ? {
            ...existing,
            userEditOriginMap: {
              ...existing.userEditOriginMap,
              [blockId]: existing.userEditOriginMap[blockId] ?? origin,
            },
            updatedAt: this.clock(),
          }
        : {
            lectureId,
            activeStyle: null,
            canonicalBlocks: [],
            sourceSignature: '',
            userEditOriginMap: { [blockId]: origin },
            styleViews: {},
            lateRecoveryRefresh: null,
            updatedAt: this.clock(),
          };
      await this.idb.persistUnlocked(next, epoch, gen);
    });
  }

  async getCachedStyleView(
    lectureId: string,
    style: NoteSummaryStyle,
    expectedSourceSignature?: string,
  ): Promise<CachedStyleView | null> {
    const rec = await this.getRecord(lectureId);
    if (!rec) return null;
    const view = rec.styleViews[style];
    if (!view) return null;
    const targetSig = expectedSourceSignature ?? rec.sourceSignature;
    if (targetSig && view.sourceSignature !== targetSig) return null;
    return { ...view, blocks: cloneBlocks(view.blocks) };
  }

  async saveStyleView(
    lectureId: string,
    view: Omit<CachedStyleView, 'updatedAt'> & { updatedAt?: number },
  ): Promise<void> {
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    await this.idb.enqueueOp(lectureId, async () => {
      const existing = await this.idb.loadUnlocked(lectureId, epoch);
      const now = view.updatedAt ?? this.clock();
      const nextView: CachedStyleView = {
        style: view.style,
        sourceSignature: view.sourceSignature,
        blocks: cloneBlocks(view.blocks),
        updatedAt: now,
        userLockedPreservedCount: view.userLockedPreservedCount,
      };
      const next: LectureCanonicalSnapshotRecord = existing
        ? {
            ...existing,
            activeStyle: view.style,
            styleViews: {
              ...existing.styleViews,
              [view.style]: nextView,
            },
            lateRecoveryRefresh:
              isCompressedSummaryStyle(view.style) &&
              existing.sourceSignature === view.sourceSignature
                ? null
                : existing.lateRecoveryRefresh,
            updatedAt: now,
          }
        : {
            lectureId,
            activeStyle: view.style,
            canonicalBlocks: [],
            sourceSignature: view.sourceSignature,
            userEditOriginMap: {},
            styleViews: { [view.style]: nextView },
            lateRecoveryRefresh: null,
            updatedAt: now,
          };
      await this.idb.persistUnlocked(next, epoch, gen);
    });
  }

  /**
   * Late audio-recovery integration hook (wired to PR #109 `observeResolved`):
   * Splices recovered chronological blocks into the Canonical Capture Snapshot,
   * invalidates stale cached style views, and records the calm refresh-chip badge
   * whenever the user is currently viewing a compressed/reordered style (`concise` / `meeting`).
   */
  async recordLateBackfillIntoSnapshot(
    lectureId: string,
    recoveredBlocks: readonly NoteBlock[],
    options: {
      retractedBookmarkIds?: readonly string[];
      rangeLabel?: string | null;
      clipCount?: number;
      transcriptSegmentCount?: number;
      noteLanguage?: string;
      customPrompt?: string;
    } = {},
  ): Promise<LectureCanonicalSnapshotRecord | null> {
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    return this.idb.enqueueOp(lectureId, async () => {
      const existing = await this.idb.loadUnlocked(lectureId, epoch);
      if (!existing) return null;

      const retractedSet = new Set(options.retractedBookmarkIds ?? []);
      const byId = new Map<string, NoteBlock>();
      for (const b of existing.canonicalBlocks) {
        if (!retractedSet.has(b.id) && b.status !== 'retracted') {
          byId.set(b.id, { ...b });
        }
      }
      for (const rec of recoveredBlocks) {
        if (rec.status !== 'retracted') {
          byId.set(rec.id, { ...rec });
        }
      }
      const merged = [...byId.values()].sort((a, b) =>
        a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0,
      );
      const nextSig = computeCanonicalSourceSignature(merged, {
        transcriptSegmentCount: options.transcriptSegmentCount,
        noteLanguage: options.noteLanguage,
        customPrompt: options.customPrompt,
      });

      const addCount = Math.max(0, options.clipCount ?? (recoveredBlocks.length > 0 ? 1 : 0));
      const prevCount = existing.lateRecoveryRefresh?.count ?? 0;
      const isCompressed =
        existing.activeStyle !== null && isCompressedSummaryStyle(existing.activeStyle);
      const nextRefresh: LateRecoveryRefreshState | null = !isCompressed
        ? null
        : recoveredBlocks.length > 0 && addCount > 0
          ? {
              count: prevCount + addCount,
              rangeLabel: options.rangeLabel ?? existing.lateRecoveryRefresh?.rangeLabel ?? null,
              updatedAt: this.clock(),
            }
          : existing.lateRecoveryRefresh;

      const updated: LectureCanonicalSnapshotRecord = {
        ...existing,
        canonicalBlocks: merged,
        sourceSignature: nextSig,
        styleViews: {},
        lateRecoveryRefresh: nextRefresh,
        updatedAt: this.clock(),
      };
      await this.idb.persistUnlocked(updated, epoch, gen);
      return cloneSnapshotRecord(updated);
    });
  }

  /**
   * Atomically applies scoped post-recovery deterministic cleanup (or mirrors pre-applied
   * chronological cleanup deltas) inside `idb.enqueueOp(lectureId, ...)` with fail-closed
   * privacy reads and strict M1 zero-fact-loss enforcement.
   * Preserves `lateRecoveryRefresh` while invalidating `styleViews: {}` and recomputing `sourceSignature`.
   */
  async applyCanonicalCleanup(
    lectureId: string,
    options: ApplyCanonicalCleanupOptions,
  ): Promise<LectureCanonicalSnapshotRecord | null> {
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    return this.idb.enqueueOp(lectureId, async () => {
      const existing = await this.idb.loadUnlocked(lectureId, epoch);
      if (!existing || existing.canonicalBlocks.length === 0) return null;

      let protectedIds: ReadonlySet<string> | null;
      try {
        protectedIds = options.readProtectedBlockIds(existing.canonicalBlocks);
      } catch {
        return null;
      }
      if (protectedIds === null) return null;

      const nowMs = this.clock();
      let nextBlocks: NoteBlock[];
      if (options.appliedDeltas) {
        const applied = applyPrecomputedDeltasToCanonical(
          existing.canonicalBlocks,
          options.appliedDeltas,
          protectedIds,
        );
        if (!applied.changed) return null;
        nextBlocks = applied.blocks;
      } else if (options.touchedBlockIds && options.touchedBlockIds.size > 0) {
        const scopeIds = buildRecoveryCleanupScope(
          existing.canonicalBlocks,
          options.touchedBlockIds,
          protectedIds,
        );
        if (scopeIds.size === 0) return null;
        const plan = buildDeterministicCleanupPlan(
          existing.canonicalBlocks,
          protectedIds,
          scopeIds,
          { style: 'auto', enforceAntiSlop: false },
        );
        if (plan.length === 0) return null;
        const applied = applyCleanupActionsToCanonical(
          lectureId,
          existing.canonicalBlocks,
          plan,
          protectedIds,
          nowMs,
        );
        if (!applied.changed) return null;
        const beforeAudit = auditDocumentRedundancy(existing.canonicalBlocks, protectedIds, {
          style: 'auto',
        });
        const afterAudit = auditDocumentRedundancy(applied.blocks, protectedIds, {
          style: 'auto',
        });
        if (!passesStrictRecoveryMonotonicGate(beforeAudit, afterAudit)) return null;
        nextBlocks = applied.blocks;
      } else {
        return null;
      }

      const nextSig = computeCanonicalSourceSignature(nextBlocks, {
        transcriptSegmentCount: options.transcriptSegmentCount,
        noteLanguage: options.noteLanguage,
        customPrompt: options.customPrompt,
      });
      const updated: LectureCanonicalSnapshotRecord = {
        ...existing,
        canonicalBlocks: nextBlocks,
        sourceSignature: nextSig,
        styleViews: {},
        lateRecoveryRefresh: existing.lateRecoveryRefresh,
        updatedAt: nowMs,
      };
      await this.idb.persistUnlocked(updated, epoch, gen);
      return cloneSnapshotRecord(updated);
    });
  }

  async clearLateRecoveryRefresh(lectureId: string): Promise<void> {
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    await this.idb.enqueueOp(lectureId, async () => {
      const existing = await this.idb.loadUnlocked(lectureId, epoch);
      if (!existing || !existing.lateRecoveryRefresh) return;
      await this.idb.persistUnlocked(
        { ...existing, lateRecoveryRefresh: null, updatedAt: this.clock() },
        epoch,
        gen,
      );
    });
  }

  /**
   * Removes a user-deleted block from `canonicalBlocks` and `userEditOriginMap`, invalidates
   * all cached `styleViews` (preventing deleted-block resurrection or re-exfiltration on style
   * switches), and recomputes `sourceSignature`.
   */
  async removeBlock(
    lectureId: string,
    blockId: string,
    options: {
      transcriptSegmentCount?: number;
      noteLanguage?: string;
      customPrompt?: string;
    } = {},
  ): Promise<void> {
    if (!lectureId || !blockId) return;
    const epoch = this.idb.getScopeEpoch();
    const gen = this.idb.getGeneration(lectureId);
    await this.idb.enqueueOp(lectureId, async () => {
      const existing = await this.idb.loadUnlocked(lectureId, epoch);
      if (!existing) return;
      const remaining = existing.canonicalBlocks.filter((b) => b.id !== blockId);
      const hadBlock = remaining.length !== existing.canonicalBlocks.length;
      const hadOrigin = Object.prototype.hasOwnProperty.call(existing.userEditOriginMap, blockId);
      const hadViews = Object.keys(existing.styleViews).length > 0;
      if (!hadBlock && !hadOrigin && !hadViews) return;

      const nextOriginMap = { ...existing.userEditOriginMap };
      delete nextOriginMap[blockId];
      const nextSig = computeCanonicalSourceSignature(remaining, {
        transcriptSegmentCount: options.transcriptSegmentCount,
        noteLanguage: options.noteLanguage,
        customPrompt: options.customPrompt,
      });
      await this.idb.persistUnlocked(
        {
          ...existing,
          canonicalBlocks: remaining,
          sourceSignature: nextSig,
          userEditOriginMap: nextOriginMap,
          styleViews: {},
          updatedAt: this.clock(),
        },
        epoch,
        gen,
      );
    });
  }

  deleteLecture(lectureId: string): Promise<void> {
    return this.idb.deleteRecord(lectureId);
  }
}
