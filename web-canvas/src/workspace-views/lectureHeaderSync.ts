import type { HostCaptureState, Lecture, RefinementStatus } from '../bridge-client';

export interface HeaderCaptureSummary {
  lectureId: string | null;
  captureState: HostCaptureState;
  pendingChunks: number;
  isSilenced: boolean;
  elapsedMs?: number;
  rmsDb?: number;
}

export function resolveSyncLabel(
  audioStatus: HeaderCaptureSummary,
  activeLecture: Lecture | null,
  isOnline: boolean,
  refinementStatus?: RefinementStatus,
): string | null {
  if (audioStatus.isSilenced) return 'Microphone paused';
  if (!isOnline && audioStatus.pendingChunks > 0) {
    return `Saving locally · ${audioStatus.pendingChunks} waiting`;
  }
  if (!isOnline) {
    return audioStatus.captureState !== 'IDLE' ? 'Offline — Saved locally' : null;
  }
  if (
    refinementStatus &&
    refinementStatus.phase !== 'idle' &&
    (refinementStatus.lectureId === null ||
      (activeLecture !== null && refinementStatus.lectureId === activeLecture.id))
  ) {
    return refinementStatus.label;
  }
  if (activeLecture?.status === 'COMPLETED' && audioStatus.pendingChunks > 0) {
    return 'Finishing notes...';
  }
  if (audioStatus.pendingChunks > 0) {
    return `Syncing · ${audioStatus.pendingChunks} left`;
  }
  if (audioStatus.captureState !== 'IDLE') {
    return 'Connected';
  }
  return null;
}
