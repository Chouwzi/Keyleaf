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
import type { FactCoverageLedger } from './pcCoverageLedger';
import { loadPcAudioBlob, type PcNotebookStore } from './pcStorage';

export function buildConsolidationSystemPrompt(glossaryHint: string): string {
  const hint = glossaryHint.trim() ? `\nCOURSE VOCABULARY:\n${glossaryHint.trim()}\n` : '';
  return `You are consolidating lecture and meeting notes into comprehensive, crystal-clear, publication-grade Notion notes with Chain-of-Density Zero-Omission fidelity.
Only modify, extend, or retract blocks listed in draft_blocks (or insert a missing block right after an anchor from draft_blocks via "insert_after"), using section_context purely as read-only structural context so you respect existing headings and user anchors without duplicating them.
Preserve 100% of spoken facts, problem hypotheses, given numbers/coordinates, boundary inequalities (<= vs <), explanations, formulas, time and space Big-O bounds, code, Q&A clarifications, meeting decisions, action items (with owners/deadlines), and bilingual Vietnamese/English terms — NEVER delete substantive details.
HOW TO POLISH & RECOVER OMITTED FACTS:
1. ZERO-OMISSION COVERAGE AUDIT: When transcript_window or potentially_missed_facts are present in the input JSON, cross-check draft_blocks against transcript_window. Recover 100% of any skipped formula, boundary condition, number, complexity bound, proof step, speaker point, decision, or action item by weaving it into the temporally matching block via "update_block" or "append_lines" (or "insert_after" referencing an exact "after_id" from draft_blocks). Never invent facts absent from transcript_window and draft_blocks.
2. Merge fragmented single-line bullets that belong to the same derivation, proof, code walkthrough, or Q&A exchange: use "update_block" on the first block with the complete, well-structured multi-line content, and use "retract_block" (without replacement) on the redundant fragments merged into it.
3. Upgrade raw definitions, theorems, common exam traps, key decisions, or action item summaries into "type": "callout" with appropriate "callout_kind" (definition | warning | exam_tip | note).
4. Unify inconsistent terminology spelling across blocks (e.g. standardize "vectơ" consistently instead of mixing "vector" and "vectơ").
5. Promote cleaned blocks to "target_status": "stable".
Return strictly JSON matching: {"ops": [{"op": "update_block | retract_block | append_lines | insert_after", "target_id": "<exact id from draft_blocks>", "after_id": "<exact anchor id from draft_blocks when op is insert_after>", "type": "optional block type", "callout_kind": "optional definition | warning | exam_tip | note", "content_md": "cleaned markdown", "target_status": "stable"}]}${hint}`;
}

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

export async function runWindowedConsolidation(
  lectureId: string,
  cb: RefinerCallbacks,
  options: {
    onlyDrafts: boolean;
    minCandidates: number;
    excludeTrailingCount?: number;
  },
): Promise<number> {
  const lecture = cb.store.getLectures().find((l) => l.id === lectureId);
  if (!lecture) return 0;
  const course = cb.store.getCourses().find((c) => c.id === lecture.courseId);
  const settings = cb.store.getSettings();

  const allNonRetracted = cb.store
    .getBlocks(lectureId)
    .filter((b) => b.status !== 'retracted');
  const allMutable = allNonRetracted.filter((b) => b.status !== 'user_locked');

  const pool =
    options.excludeTrailingCount && options.excludeTrailingCount > 0
      ? allMutable.slice(0, Math.max(0, allMutable.length - options.excludeTrailingCount))
      : allMutable;

  const candidates = options.onlyDrafts ? pool.filter((b) => b.status === 'draft') : pool;
  if (candidates.length < options.minCandidates) return 0;

  let appliedWindows = 0;
  for (let start = 0; start < candidates.length && !cb.isDisposed(); start += WINDOW_SIZE) {
    const slice = candidates.slice(start, start + WINDOW_SIZE);
    if (slice.length === 0) break;

    const expectedRevisions = new Map<string, number>(slice.map((b) => [b.id, b.revision]));
    const candidateIds = new Set<string>(slice.map((b) => b.id));
    const sectionContext = buildReadOnlySectionContext(
      allNonRetracted,
      slice[0]!.id,
      candidateIds,
    );
    const coverage = cb.coverageLedger?.buildWindowCoverage(lectureId, slice, allNonRetracted);

    const payloadJson = JSON.stringify({
      section_context: sectionContext,
      draft_blocks: slice.map((b) => ({
        id: b.id,
        type: b.type,
        content_md: b.contentMd,
        code_lang: b.codeLang,
        callout_kind: b.calloutKind,
        audio_start_ms: b.audioStartMs,
        audio_end_ms: b.audioEndMs,
      })),
      ...(coverage && coverage.transcriptWindow.length > 0
        ? {
            transcript_window: coverage.transcriptWindow,
            potentially_missed_facts: coverage.potentiallyMissedFacts,
          }
        : {}),
    });

    const raw = await cb.aiClient.consolidateDrafts(
      settings,
      buildConsolidationSystemPrompt(course?.glossaryHint ?? ''),
      payloadJson,
    );
    const parsed = parseAiPatchJson(raw.rawContent);
    if (parsed.ops.length === 0) continue;

    const currentBlocks = cb.store.getBlocks(lectureId);
    // Per-block Compare-And-Swap: validate target/anchor revisions before applying
    const safeRawOps = parsed.ops.filter((op) => {
      if (op.op === 'insert_after') {
        const anchorId = op.afterId ?? op.targetId;
        if (!anchorId) return false;
        const expRev = expectedRevisions.get(anchorId);
        if (expRev === undefined) return false;
        const live = currentBlocks.find((b) => b.id === anchorId);
        return Boolean(live && live.status !== 'retracted' && live.revision === expRev);
      }
      if (!op.targetId) return false;
      const expRev = expectedRevisions.get(op.targetId);
      if (expRev === undefined) return false;
      const live = currentBlocks.find((b) => b.id === op.targetId);
      if (!live || live.status === 'user_locked' || live.status === 'retracted') return false;
      return live.revision === expRev;
    });
    if (safeRawOps.length === 0) continue;

    const winStartMs = slice[0]!.audioStartMs;
    const winEndMs = slice[slice.length - 1]!.audioEndMs;
    const sanitized = sanitizeAiOps(safeRawOps, currentBlocks, null, winStartMs, winEndMs);
    if (sanitized.length > 0) {
      cb.commitSanitizedOps(lectureId, sanitized);
      appliedWindows += 1;
    }
  }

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
  const systemPrompt = buildLiveSystemPrompt(course?.glossaryHint ?? '');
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
    await runWindowedConsolidation(lectureId, cb, {
      onlyDrafts: true,
      minCandidates: 2,
    });
  } catch {
    // Keep extracted blocks on consolidation error
  }
  cb.onStatusUpdate(0);
  cb.onToast(true, 'Notes rebuilt from audio.');
  return true;
}
