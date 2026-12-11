import type { Lecture, NoteBlock } from '../bridge-client/types';

let seq = 0;

/**
 * Shared fixture builder for note tests. One copy of this helper keeps the
 * duplicated-line gate clean across the separate test files that each feed a
 * different formatter.
 */
export function makeNoteBlock(
  type: NoteBlock['type'],
  contentMd: string,
  options: { startMs?: number; status?: NoteBlock['status']; lectureId?: string } = {},
): NoteBlock {
  seq += 1;
  return {
    id: `b${seq}`,
    sortKey: `a${seq}`,
    lectureId: options.lectureId ?? 'lecture',
    type,
    contentMd,
    status: options.status ?? 'stable',
    codeLang: null,
    calloutKind: null,
    audioStartMs: options.startMs ?? 0,
    audioEndMs: (options.startMs ?? 0) + 1000,
    supersededBy: null,
    revision: 1,
    updatedAt: 1,
  };
}

export function makeLectureFixture(title: string, overrides: Partial<Lecture> = {}): Lecture {
  return {
    id: 'lecture',
    courseId: 'course',
    title,
    startedAt: 1,
    endedAt: 2,
    durationMs: 1000,
    audioPath: '',
    status: 'COMPLETED',
    ...overrides,
  };
}

/** A short alias so a test reads as `block('h2', 'Đã chốt')`. */
export const block = makeNoteBlock;

/** An in-memory Storage stand-in for store-level tests. */
export function makeMemStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

/**
 * A minimal PcAiClientLike whose only real method is askLectureQuestion,
 * returning the given JSON answer.
 */
export function makeAskClient(answerMd: string) {
  return {
    testConnection: () => undefined,
    completeAudioChunk: () => undefined,
    consolidateDrafts: () => undefined,
    askLectureQuestion: async () => ({ answerMd, latencyMs: 10 }),
  };
}

/** A saved lecture with one anchor note, used by the ordering tests. */
export function makeAnchorBlock(lectureId = 'lecture'): NoteBlock {
  return {
    id: 'blk_anchor',
    lectureId,
    sortKey: 'a1',
    type: 'paragraph',
    contentMd: 'Cuối bài giảng',
    status: 'stable',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 1000,
    audioEndMs: 2000,
    supersededBy: null,
    revision: 1,
    updatedAt: 1,
  };
}
