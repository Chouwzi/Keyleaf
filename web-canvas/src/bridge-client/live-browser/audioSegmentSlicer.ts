import {
  encodePcm16Wav,
  hasAudibleSpeechInWav,
  normalizeSpeechSamples,
} from './pcAudioDsp';
import {
  decodeAudioBlobToMono16k,
  loadLectureAudioSegments,
  type LectureAudioSegment,
} from './sessionAudioStore';

const TARGET_SAMPLE_RATE = 16_000;
const SLICE_PRE_ROLL_MS = 640;
const SLICE_POST_ROLL_MS = 250;

export interface SliceLectureAudioWindowParams {
  lectureId: string;
  startMs: number;
  endMs: number;
  /**
   * Security/privacy boundary: MUST verify `lectureId` exists in the currently
   * authenticated user's `NotebookStore` before reading shared `keyleaf_pc_audio`.
   */
  isLectureOwnedByActiveUser: (lectureId: string) => boolean;
  getLiveAudioSegments?: (
    lectureId: string,
  ) => Promise<LectureAudioSegment[] | null> | LectureAudioSegment[] | null;
  loadStoredSegments?: (lectureId: string) => Promise<LectureAudioSegment[]>;
  decodeToMono16k?: (blob: Blob) => Promise<Float32Array | null>;
  enableDenoise?: boolean;
}

/**
 * Fallback WAV reconstruction for legacy/evicted/imported clips when direct IDB WAV
 * is unavailable. Verifies active-user lecture ownership first, decodes ONLY the
 * segment(s) overlapping `[startMs - 640ms, endMs + 250ms]`, normalizes speech,
 * encodes 16kHz PCM16 WAV, and verifies audible speech energy.
 */
export async function sliceLectureAudioWindowToWav(
  params: SliceLectureAudioWindowParams,
): Promise<Uint8Array | null> {
  const {
    lectureId,
    startMs,
    endMs,
    isLectureOwnedByActiveUser,
    getLiveAudioSegments,
    loadStoredSegments = loadLectureAudioSegments,
    decodeToMono16k = decodeAudioBlobToMono16k,
    enableDenoise = true,
  } = params;

  if (!lectureId || !isLectureOwnedByActiveUser(lectureId)) {
    return null;
  }

  const safeStart = Math.max(0, Math.floor(startMs));
  const safeEnd = Math.max(safeStart + 500, Math.ceil(endMs));
  const paddedStartMs = Math.max(0, safeStart - SLICE_PRE_ROLL_MS);
  const paddedEndMs = safeEnd + SLICE_POST_ROLL_MS;

  const liveSegments = getLiveAudioSegments
    ? await Promise.resolve(getLiveAudioSegments(lectureId)).catch(() => null)
    : null;
  const segments =
    liveSegments && liveSegments.length > 0
      ? liveSegments
      : await loadStoredSegments(lectureId).catch(() => []);

  if (segments.length === 0) {
    return null;
  }

  const slices: Float32Array[] = [];
  let totalSamples = 0;
  let cursorMs = 0;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const knownDurationMs =
      typeof seg.durationMs === 'number' && Number.isFinite(seg.durationMs) && seg.durationMs > 0
        ? seg.durationMs
        : null;

    if (knownDurationMs !== null) {
      const segStartMs = cursorMs;
      const segEndMs = segStartMs + knownDurationMs;
      cursorMs = segEndMs;
      if (segEndMs <= paddedStartMs || segStartMs >= paddedEndMs) {
        continue;
      }

      const decoded = await decodeToMono16k(seg.blob).catch(() => null);
      if (!decoded || decoded.length === 0) continue;

      const actualDurationMs = (decoded.length / TARGET_SAMPLE_RATE) * 1000;
      const localStartMs = Math.max(0, paddedStartMs - segStartMs);
      const localEndMs = Math.min(actualDurationMs, paddedEndMs - segStartMs);
      if (localEndMs <= localStartMs) continue;

      const fromIdx = Math.max(0, Math.floor((localStartMs / 1000) * TARGET_SAMPLE_RATE));
      const toIdx = Math.min(decoded.length, Math.ceil((localEndMs / 1000) * TARGET_SAMPLE_RATE));
      if (toIdx > fromIdx) {
        const part = decoded.subarray(fromIdx, toIdx);
        slices.push(part);
        totalSamples += part.length;
      }
      continue;
    }

    // Legacy single-blob record without duration metadata: decode to determine span
    const decoded = await decodeToMono16k(seg.blob).catch(() => null);
    if (!decoded || decoded.length === 0) continue;
    const decodedDurationMs = (decoded.length / TARGET_SAMPLE_RATE) * 1000;
    const segStartMs = cursorMs;
    const segEndMs = segStartMs + decodedDurationMs;
    cursorMs = segEndMs;
    if (segEndMs <= paddedStartMs || segStartMs >= paddedEndMs) {
      continue;
    }

    const localStartMs = Math.max(0, paddedStartMs - segStartMs);
    const localEndMs = Math.min(decodedDurationMs, paddedEndMs - segStartMs);
    if (localEndMs <= localStartMs) continue;

    const fromIdx = Math.max(0, Math.floor((localStartMs / 1000) * TARGET_SAMPLE_RATE));
    const toIdx = Math.min(decoded.length, Math.ceil((localEndMs / 1000) * TARGET_SAMPLE_RATE));
    if (toIdx > fromIdx) {
      const part = decoded.subarray(fromIdx, toIdx);
      slices.push(part);
      totalSamples += part.length;
    }
  }

  if (totalSamples < Math.floor(TARGET_SAMPLE_RATE * 0.2)) {
    return null;
  }

  const combined = new Float32Array(totalSamples);
  let offset = 0;
  for (const part of slices) {
    combined.set(part, offset);
    offset += part.length;
  }

  const normalized = normalizeSpeechSamples(combined, { enableDenoise });
  const wavBytes = encodePcm16Wav(normalized, TARGET_SAMPLE_RATE);
  if (!hasAudibleSpeechInWav(wavBytes)) {
    return null;
  }
  return wavBytes;
}
