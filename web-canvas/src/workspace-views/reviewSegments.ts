import type { NoteBlock } from '../bridge-client/types';

export function selectReviewSegments(
  blocks: readonly NoteBlock[],
  activeLectureId: string | null,
  playbackLectureId: string | null,
  playbackDurationMs: number,
  lectureDurationMs = 0,
): number[] {
  if (!activeLectureId || activeLectureId !== playbackLectureId) return [];

  const knownDurationMs = Math.max(
    Number.isFinite(playbackDurationMs) ? playbackDurationMs : 0,
    Number.isFinite(lectureDurationMs) ? lectureDurationMs : 0,
  );
  return Array.from(
    new Set(
      blocks
        .filter(
          (block) =>
            block.lectureId === activeLectureId &&
            block.status !== 'retracted' &&
            (block.type === 'audio_bookmark' ||
              (block.type === 'callout' &&
                (block.calloutKind === 'exam_tip' || block.calloutKind === 'warning'))),
        )
        .map((block) => block.audioStartMs)
        .filter(
          (position) =>
            Number.isFinite(position) &&
            position >= 0 &&
            (knownDurationMs <= 0 || position <= knownDurationMs),
        ),
    ),
  ).sort((a, b) => a - b);
}
