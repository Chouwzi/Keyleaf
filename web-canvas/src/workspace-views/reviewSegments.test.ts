import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../bridge-client/types';
import { selectReviewSegments } from './reviewSegments';

function makeBlock(
  id: string,
  type: NoteBlock['type'],
  audioStartMs: number,
  calloutKind: NoteBlock['calloutKind'] = null,
  lectureId = 'lec_review',
  status: NoteBlock['status'] = 'stable',
): NoteBlock {
  return {
    id,
    lectureId,
    sortKey: id,
    type,
    contentMd: '',
    codeLang: null,
    calloutKind,
    audioStartMs,
    audioEndMs: audioStartMs + 10_000,
    status,
    supersededBy: null,
    revision: 1,
    updatedAt: 0,
  };
}

describe('selectReviewSegments', () => {
  it('deduplicates and sorts eligible marks while ignoring unrelated or retracted blocks', () => {
    expect(
      selectReviewSegments(
        [
          makeBlock('bookmark', 'audio_bookmark', 20_000),
          makeBlock('tip', 'callout', 10_000, 'exam_tip'),
          makeBlock('warning', 'callout', 20_000, 'warning'),
          makeBlock('other-callout', 'callout', 30_000, 'definition'),
          makeBlock('wrong-type', 'paragraph', 40_000, 'exam_tip'),
          makeBlock('retracted', 'audio_bookmark', 50_000, null, 'lec_review', 'retracted'),
          makeBlock('other-lecture', 'audio_bookmark', 60_000, null, 'lec_other'),
          makeBlock('out-of-range', 'audio_bookmark', 120_000),
        ],
        'lec_review',
        'lec_review',
        100_000,
      ),
    ).toEqual([10_000, 20_000]);
  });

  it('keeps valid marks while duration is still unknown and rejects a lecture mismatch', () => {
    const blocks = [makeBlock('bookmark', 'audio_bookmark', 90_000)];
    expect(selectReviewSegments(blocks, 'lec_review', 'lec_review', 0)).toEqual([90_000]);
    expect(selectReviewSegments(blocks, 'lec_other', 'lec_review', 100_000)).toEqual([]);
  });

  it('uses the finite duration when the other duration is invalid', () => {
    const blocks = [
      makeBlock('in-range', 'audio_bookmark', 90_000),
      makeBlock('out-of-range', 'audio_bookmark', 120_000),
    ];
    expect(selectReviewSegments(blocks, 'lec_review', 'lec_review', Number.NaN, 100_000)).toEqual([90_000]);
    expect(selectReviewSegments(blocks, 'lec_review', 'lec_review', 100_000, Number.NaN)).toEqual([90_000]);
  });
});
