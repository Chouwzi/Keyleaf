import type { NoteBlock } from '../types';
import {
  buildLiveSystemPrompt,
  buildLiveUserContext,
  parseAiPatchJson,
  type PcAiClientLike,
  sanitizeAiOps,
  type SanitizedPcOp,
  stitchOverlappingTranscript,
} from './pcAiPipeline';
import { slicePcmIntoOverlappingSpeechChunks } from './pcAudioDsp';
import { extractSalientFacts, type FactCoverageLedger } from './pcCoverageLedger';
import {
  buildConsolidationSystemPrompt,
  buildMasterReviewSystemPrompt,
  type NoteCapturePreferences,
  readStoredNotePreferences,
  resolveMasterReviewModel,
} from './pcPromptRecipes';
import { loadPcAudioBlob, type PcNotebookStore } from './pcStorage';

export { buildConsolidationSystemPrompt } from './pcPromptRecipes';

export interface RefinerCallbacks {
  store: PcNotebookStore;
  aiClient: PcAiClientLike;
  coverageLedger?: FactCoverageLedger;
  commitSanitizedOps: (lectureId: string, ops: SanitizedPcOp[]) => void;
  onStatusUpdate: (pendingCount: number) => void;
  onHydrate: () => void;
  onToast: (ok: boolean, message: string) => void;
  isDisposed: () => boolean;
}

const WINDOW_SIZE = 12;

function buildReadOnlySectionContext(
  allNonRetracted: NoteBlock[],
  firstCandidateId: string,
  candidateIds: Set<string>,
): Array<{ id: string; type: string; status: string; content_md: string }> {
  const firstIdx = allNonRetracted.findIndex((b) => b.id === firstCandidateId);
  const cutoff = firstIdx >= 0 ? firstIdx : allNonRetracted.length;
  const contextBlocks: NoteBlock[] = [];

  for (let i = 0; i < allNonRetracted.length; i += 1) {
    const b = allNonRetracted[i]!;
    if (candidateIds.has(b.id)) continue;
    const isPrecedingHeading =
      i < cutoff && (b.type === 'h1' || b.type === 'h2' || b.type === 'h3');
    const isUserAnchor = b.status === 'user_locked' && Math.abs(i - cutoff) <= WINDOW_SIZE;
    if (isPrecedingHeading || isUserAnchor) {
      contextBlocks.push(b);
    }
  }

  return contextBlocks.slice(-8).map((b) => ({
    id: b.id,
    type: b.type,
    status: b.status,
    content_md: b.contentMd.slice(0, 280),
  }));
}

function filterCasSafeOps(
  ops: ReturnType<typeof parseAiPatchJson>['ops'],
  expectedRevisions: Map<string, number>,
  currentBlocks: NoteBlock[],
) {
  return ops.filter((op) => {
    if (op.op === 'insert_after') {
      const anchorId = op.afterId ?? op.targetId;
      if (!anchorId) return false;
      const expRev = expectedRevisions.get(anchorId);
      const live = expRev !== undefined ? currentBlocks.find((b) => b.id === anchorId) : undefined;
      return Boolean(live && live.status !== 'retracted' && live.revision === expRev);
    }
    if (!op.targetId) return false;
    const expRev = expectedRevisions.get(op.targetId);
    const live = expRev !== undefined ? currentBlocks.find((b) => b.id === op.targetId) : undefined;
    return Boolean(live && live.status !== 'user_locked' && live.status !== 'retracted' && live.revision === expRev);
  });
}

async function consolidateSlice(
  lectureId: string,
  slice: NoteBlock[],
  cb: RefinerCallbacks,
  systemPrompt: string,
  extraPayload?: Record<string, unknown>,
  modelOverride?: { primary: string; fallback: string },
): Promise<boolean> {
  if (slice.length === 0) return false;
  const expectedRevisions = new Map<string, number>(slice.map((b) => [b.id, b.revision]));
  const candidateIds = new Set<string>(slice.map((b) => b.id));
  const latestActive = cb.store.getBlocks(lectureId).filter((b) => b.status !== 'retracted');
  const sectionContext = buildReadOnlySectionContext(latestActive, slice[0]!.id, candidateIds);
  const coverage = cb.coverageLedger?.buildWindowCoverage(lectureId, slice, latestActive);

  const payloadJson = JSON.stringify({
    ...extraPayload,
    section_context: sectionContext,
    draft_blocks: slice.map((b) => ({
      id: b.id, type: b.type, status: b.status, content_md: b.contentMd,
      code_lang: b.codeLang, callout_kind: b.calloutKind,
      audio_start_ms: b.audioStartMs, audio_end_ms: b.audioEndMs,
    })),
    ...(coverage && coverage.transcriptWindow.length > 0
      ? { transcript_window: coverage.transcriptWindow, potentially_missed_facts: coverage.potentiallyMissedFacts }
      : {}),
  });

  const raw = await cb.aiClient.consolidateDrafts(cb.store.getSettings(), systemPrompt, payloadJson, modelOverride);
  const parsed = parseAiPatchJson(raw.rawContent);
  if (parsed.ops.length === 0) return false;

  const currentBlocks = cb.store.getBlocks(lectureId);
  const safeRawOps = filterCasSafeOps(parsed.ops, expectedRevisions, currentBlocks);
  if (safeRawOps.length === 0) return false;

  const sanitized = sanitizeAiOps(safeRawOps, currentBlocks, null, slice[0]!.audioStartMs, slice[slice.length - 1]!.audioEndMs);
  if (sanitized.length === 0) return false;
  cb.commitSanitizedOps(lectureId, sanitized);
  return true;
}

export async function runWindowedConsolidation(
  lectureId: string,
  cb: RefinerCallbacks,
  options: {
    onlyDrafts: boolean;
    minCandidates: number;
    excludeTrailingCount?: number;
    lookbackStableCount?: number;
    prefs?: Partial<NoteCapturePreferences>;
  },
): Promise<number> {
  const lecture = cb.store.getLectures().find((l) => l.id === lectureId);
  if (!lecture) return 0;
  const course = cb.store.getCourses().find((c) => c.id === lecture.courseId);
  const prefs = options.prefs ?? readStoredNotePreferences();

  const allMutable = cb.store
    .getBlocks(lectureId)
    .filter((b) => b.status !== 'retracted' && b.status !== 'user_locked');
  const pool =
    options.excludeTrailingCount && options.excludeTrailingCount > 0
      ? allMutable.slice(0, Math.max(0, allMutable.length - options.excludeTrailingCount))
      : allMutable;

  const candidates = options.onlyDrafts ? pool.filter((b) => b.status === 'draft') : pool;
  if (candidates.length < options.minCandidates) return 0;
  const lookbackCount = options.lookbackStableCount ?? (options.onlyDrafts ? 6 : 0);
  const systemPrompt = buildConsolidationSystemPrompt(course?.glossaryHint ?? '', prefs);

  let appliedWindows = 0;
  for (let start = 0; start < candidates.length && !cb.isDisposed(); start += WINDOW_SIZE) {
    const draftSlice = candidates.slice(start, start + WINDOW_SIZE);
    if (draftSlice.length === 0) break;
    const liveMutable = cb.store
      .getBlocks(lectureId)
      .filter((b) => b.status !== 'retracted' && b.status !== 'user_locked');
    const firstIdx = lookbackCount > 0 ? liveMutable.findIndex((b) => b.id === draftSlice[0]!.id) : -1;
    const lookbackStable =
      firstIdx > 0
        ? liveMutable
            .slice(Math.max(0, firstIdx - lookbackCount), firstIdx)
            .filter((b) => b.status === 'stable')
        : [];
    if (await consolidateSlice(lectureId, [...lookbackStable, ...draftSlice], cb, systemPrompt)) {
      appliedWindows += 1;
    }
  }
  return appliedWindows;
}

export async function runFullSessionMasterReview(
  lectureId: string,
  cb: RefinerCallbacks,
  options?: {
    prefs?: Partial<NoteCapturePreferences>;
    onProgress?: (progress: number) => void;
  },
): Promise<number> {
  const lecture = cb.store.getLectures().find((l) => l.id === lectureId);
  if (!lecture) return 0;
  const course = cb.store.getCourses().find((c) => c.id === lecture.courseId);
  const prefs = { ...readStoredNotePreferences(), ...options?.prefs };

  const allNonRetracted = cb.store.getBlocks(lectureId).filter((b) => b.status !== 'retracted');
  const allMutable = allNonRetracted.filter((b) => b.status !== 'user_locked');
  if (allMutable.length === 0) return 0;

  const transcriptCorpus = (cb.coverageLedger?.getSegments(lectureId) ?? [])
    .map((s) => s.verbatimHeard)
    .join(' ');
  const globalOverview = {
    lecture_title: lecture.title,
    headings: allNonRetracted
      .filter((b) => b.type === 'h1' || b.type === 'h2' || b.type === 'h3')
      .map((b) => b.contentMd.slice(0, 140))
      .slice(0, 20),
    salient_session_entities: extractSalientFacts(
      `${transcriptCorpus}\n${allNonRetracted.map((b) => b.contentMd).join('\n')}`,
    ).slice(0, 32),
  };

  const MASTER_WINDOW = 24;
  const totalWindows = Math.max(1, Math.ceil(allMutable.length / MASTER_WINDOW));
  const modelOverride = resolveMasterReviewModel(cb.store.getSettings(), prefs.finalReviewDepth);
  const systemPrompt = buildMasterReviewSystemPrompt(course?.glossaryHint ?? '', prefs);
  let appliedWindows = 0;

  for (let w = 0; w < totalWindows && !cb.isDisposed(); w += 1) {
    options?.onProgress?.(Math.min(92, 15 + Math.round((w / totalWindows) * 75)));
    const slice = allMutable.slice(w * MASTER_WINDOW, (w + 1) * MASTER_WINDOW);
    if (
      await consolidateSlice(
        lectureId,
        slice,
        cb,
        systemPrompt,
        { global_session_overview: globalOverview },
        modelOverride,
      )
    ) {
      appliedWindows += 1;
    }
  }
  options?.onProgress?.(100);
  return appliedWindows;
}

async function decodeAudioBlobToMono16k(blob: Blob): Promise<Float32Array | null> {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;

  const ctx = new Ctor();
  try {
    const arrayBuf = await blob.arrayBuffer();
    const audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
    const ch0 = audioBuf.getChannelData(0);
    const mono = new Float32Array(ch0.length);
    if (audioBuf.numberOfChannels > 1) {
      const ch1 = audioBuf.getChannelData(1);
      for (let i = 0; i < mono.length; i += 1) {
        mono[i] = (ch0[i]! + ch1[i]!) * 0.5;
      }
    } else {
      mono.set(ch0);
    }
    const { downsampleTo16kHz } = await import('./pcAudioEngine');
    return downsampleTo16kHz(mono, audioBuf.sampleRate);
  } catch {
    return null;
  } finally {
    try {
      await ctx.close();
    } catch {
      // Ignore
    }
  }
}

export async function rebuildLectureFromSavedAudio(
  lectureId: string,
  cb: RefinerCallbacks,
): Promise<boolean> {
  const lecture = cb.store.getLectures().find((l) => l.id === lectureId);
  if (!lecture) return false;

  const blob = await loadPcAudioBlob(lectureId);
  if (!blob || blob.size === 0) {
    cb.onToast(false, 'No saved audio found for this lecture.');
    return false;
  }

  const samples16k = await decodeAudioBlobToMono16k(blob);
  if (!samples16k || samples16k.length < 8000) {
    cb.onToast(false, 'Recorded audio is too short to rebuild notes.');
    return false;
  }

  const speechChunks = slicePcmIntoOverlappingSpeechChunks(samples16k, 16_000);
  if (speechChunks.length === 0) {
    cb.onToast(false, 'No clear speech detected in the saved recording.');
    return false;
  }

  const lockedBlocks: NoteBlock[] = cb.store
    .getBlocks(lectureId)
    .filter((b) => b.status === 'user_locked');
  cb.coverageLedger?.clearLecture(lectureId);
  cb.store.setBlocks(lectureId, lockedBlocks);
  cb.onHydrate();

  const course = cb.store.getCourses().find((c) => c.id === lecture.courseId);
  const settings = cb.store.getSettings();
  const prefs = readStoredNotePreferences();
  const systemPrompt = buildLiveSystemPrompt(course?.glossaryHint ?? '', prefs);
  const recentTranscripts: string[] = [];

  for (let i = 0; i < speechChunks.length && !cb.isDisposed(); i += 1) {
    cb.onStatusUpdate(speechChunks.length - i);
    const chunk = speechChunks[i]!;
    const currentBlocks = cb.store.getBlocks(lectureId);
    const ctx = buildLiveUserContext(currentBlocks, recentTranscripts, chunk.startMs, chunk.endMs);

    try {
      const raw = await cb.aiClient.completeAudioChunk(
        settings,
        systemPrompt,
        ctx.userContext,
        chunk.wavBytes,
      );
      const parsed = parseAiPatchJson(raw.rawContent);
      if (parsed.verbatimHeard.trim()) {
        cb.coverageLedger?.recordSegment(lectureId, {
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          verbatimHeard: parsed.verbatimHeard,
        });
        const prev = recentTranscripts[recentTranscripts.length - 1] ?? '';
        const deduped = prev
          ? stitchOverlappingTranscript(prev, parsed.verbatimHeard)
          : parsed.verbatimHeard.trim();
        if (deduped) {
          recentTranscripts.push(deduped);
          if (recentTranscripts.length > 6) recentTranscripts.shift();
        }
      }

      if (!parsed.noLectureContent && parsed.ops.length > 0) {
        const sanitized = sanitizeAiOps(
          parsed.ops,
          cb.store.getBlocks(lectureId),
          ctx.openConstructTargetId,
          chunk.startMs,
          chunk.endMs,
        );
        cb.commitSanitizedOps(lectureId, sanitized);
      }
    } catch {
      // Continue processing remaining audio sections cleanly
    }
  }

  cb.onStatusUpdate(1);
  try {
    if (prefs.finalReviewDepth !== 'off') {
      await runFullSessionMasterReview(lectureId, cb, { prefs });
    } else {
      await runWindowedConsolidation(lectureId, cb, { onlyDrafts: true, minCandidates: 2, prefs });
    }
  } catch {
    // Keep extracted blocks on consolidation error
  }
  cb.onStatusUpdate(0);
  cb.onToast(true, 'Notes rebuilt from audio.');
  return true;
}
