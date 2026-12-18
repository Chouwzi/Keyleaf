import type { NoteBlock } from '../bridge-client/types';

export type AudioRecoveryState =
  | 'queued'
  | 'retrying'
  | 'needs_attention'
  | 'audio_unavailable';

export type AudioRecoveryFailureCategory =
  | 'network'
  | 'rate_limited'
  | 'service_overloaded'
  | 'auth_config'
  | 'quota_exhausted'
  | 'bad_request';

export interface AudioRecoveryView {
  readonly bookmarkBlockId: string;
  readonly lectureId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly state: AudioRecoveryState;
  readonly failureCategory: AudioRecoveryFailureCategory;
  readonly lastErrorMessage: string;
  readonly openSettingsSuggested: boolean;
  readonly hasAudio: boolean;
  readonly autoAttemptCount: number;
  readonly totalAttemptCount: number;
  readonly nextAutoRetryAtMs: number | null;
  readonly updatedAtMs: number;
}

export interface AudioRecoveryBatchProgress {
  readonly active: boolean;
  readonly lectureId: string;
  readonly completedCount: number;
  readonly totalCount: number;
  readonly currentBlockId: string | null;
  readonly paused: boolean;
}

export interface AudioRecoveryResolvedEvent {
  readonly lectureId: string;
  readonly bookmarkBlockId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly insertedBlockIds: readonly string[];
  readonly insertedBlocks: readonly NoteBlock[];
  readonly updatedBlocks?: readonly NoteBlock[];
  readonly bookmarkRetracted?: boolean;
  readonly outcome: 'spliced' | 'retracted_silence';
  readonly manual: boolean;
  readonly verbatimTranscript?: string;
}

export type AudioRecoveryResolvedInterceptor = (
  event: AudioRecoveryResolvedEvent,
) => { readonly handledByConsumer: boolean } | void;

export interface AudioRecoverySnapshot {
  readonly byBlockId: Readonly<Record<string, AudioRecoveryView>>;
  readonly pendingCountByLecture: Readonly<Record<string, number>>;
  readonly totalPendingCount: number;
  readonly batch: AudioRecoveryBatchProgress | null;
}

export interface AudioRecoveryBridge {
  getSnapshot(): AudioRecoverySnapshot;
  observe(listener: () => void): () => void;
  getPendingRecoveryCount(lectureId?: string | null): number;
  retryClip(lectureId: string, blockId: string): Promise<boolean>;
  retryLectureClips(lectureId: string): Promise<void>;
  pauseBatch(): void;
  dismissClip(lectureId: string, blockId: string): Promise<boolean>;
  observeResolved(listener: (event: AudioRecoveryResolvedEvent) => void): () => void;
  setResolvedInterceptor?(interceptor: AudioRecoveryResolvedInterceptor | null): void;
}

export const EMPTY_AUDIO_RECOVERY_SNAPSHOT: AudioRecoverySnapshot = Object.freeze({
  byBlockId: Object.freeze({}),
  pendingCountByLecture: Object.freeze({}),
  totalPendingCount: 0,
  batch: null,
});

export function isActionableRecoveryState(state: AudioRecoveryState): boolean {
  return state === 'queued' || state === 'retrying' || state === 'needs_attention';
}

export function isConfigRecoveryFailure(
  view: Pick<AudioRecoveryView, 'failureCategory' | 'openSettingsSuggested'>,
): boolean {
  return (
    view.openSettingsSuggested ||
    view.failureCategory === 'auth_config' ||
    view.failureCategory === 'quota_exhausted'
  );
}

export interface OutageFoldGroup {
  readonly groupId: string;
  readonly clipIds: readonly string[];
  readonly startMs: number;
  readonly endMs: number;
  readonly count: number;
  readonly anyRetrying: boolean;
  readonly allAuthBlocked: boolean;
  readonly hasNeedsAttention: boolean;
  readonly clips: readonly AudioRecoveryView[];
}

export type OutageFoldEntry =
  | { readonly role: 'lead'; readonly group: OutageFoldGroup }
  | { readonly role: 'follower'; readonly groupId: string };

export const OUTAGE_FOLD_MIN_CONSECUTIVE = 3;

/**
 * Identifies maximal contiguous runs of >= 3 recoverable failed `audio_bookmark`
 * blocks with zero non-retracted blocks between them so the canvas folds multi-minute
 * outage walls into one calm expandable group card while preserving individual wire blocks.
 * Automatically returns an empty map in Edit mode or whenever fewer than 3 remain.
 */
export function computeOutageFoldMap(
  blocks: readonly NoteBlock[],
  recoveryByBlockId: Readonly<Record<string, AudioRecoveryView>>,
  isEditMode: boolean,
): ReadonlyMap<string, OutageFoldEntry> {
  const result = new Map<string, OutageFoldEntry>();
  if (isEditMode) return result;

  const activeBlocks = blocks.filter((block) => block.status !== 'retracted');
  let run: Array<{ block: NoteBlock; view: AudioRecoveryView }> = [];

  const flushRun = (): void => {
    if (run.length >= OUTAGE_FOLD_MIN_CONSECUTIVE) {
      const lead = run[0]!;
      const groupId = lead.block.id;
      const clips = run.map((item) => item.view);
      const clipIds = run.map((item) => item.block.id);
      let minStartMs = clips[0]!.startMs;
      let maxEndMs = Math.max(clips[0]!.startMs, clips[0]!.endMs);
      let anyRetrying = false;
      let allAuthBlocked = true;
      let hasNeedsAttention = false;

      for (const clip of clips) {
        if (clip.startMs < minStartMs) minStartMs = clip.startMs;
        const candidateEnd = Math.max(clip.startMs, clip.endMs);
        if (candidateEnd > maxEndMs) maxEndMs = candidateEnd;
        if (clip.state === 'retrying') anyRetrying = true;
        if (clip.state === 'needs_attention') hasNeedsAttention = true;
        if (!isConfigRecoveryFailure(clip)) allAuthBlocked = false;
      }

      const group: OutageFoldGroup = {
        groupId,
        clipIds,
        startMs: minStartMs,
        endMs: maxEndMs,
        count: clips.length,
        anyRetrying,
        allAuthBlocked,
        hasNeedsAttention,
        clips,
      };
      result.set(groupId, { role: 'lead', group });
      for (let i = 1; i < run.length; i += 1) {
        result.set(run[i]!.block.id, { role: 'follower', groupId });
      }
    }
    run = [];
  };

  for (const block of activeBlocks) {
    const view = block.type === 'audio_bookmark' ? recoveryByBlockId[block.id] : undefined;
    if (view && isActionableRecoveryState(view.state)) {
      run.push({ block, view });
    } else {
      flushRun();
    }
  }
  flushRun();

  return result;
}
