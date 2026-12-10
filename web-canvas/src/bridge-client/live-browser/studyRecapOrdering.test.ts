import { describe, expect, it, vi } from 'vitest';
import type { NoteBlock } from '../types';
import { applySanitizedOpsToBlocks, type SanitizedPcOp } from './pcAiPipeline';
import {
  buildTutorRequest,
  isStudyRecapRequest,
  runLiveLectureQaTurn,
  STUDY_RECAP_QUESTION,
  type TutorPromptContext,
} from './pcTutorChat';
import { PcNotebookStore } from './pcStorage';
import { makeAnchorBlock } from '../../shared/noteTestFixtures';

function makeMemStorage(): Storage {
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

const anchor = makeAnchorBlock('l1');

function recapOp(contentMd: string, type: NoteBlock['type'] = 'h2'): SanitizedPcOp {
  return {
    kind: 'insert_after',
    afterBlockId: anchor.id,
    type,
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs: 1000,
    audioEndMs: 2000,
    status: 'stable',
  } as SanitizedPcOp;
}

describe('insert_after — a run of blocks keeps the order it was written in', () => {
  it('places each block after the previous one when they share an anchor', () => {
    const { blocks } = applySanitizedOpsToBlocks('l1', [anchor], 2, [
      recapOp('## Ôn tập sau giờ giảng'),
      recapOp('### Chưa hiểu — cần giải thích'),
      recapOp('- Chỗ lỡ'),
    ]);

    expect(blocks.map((b) => b.contentMd)).toEqual([
      'Cuối bài giảng',
      '## Ôn tập sau giờ giảng',
      '### Chưa hiểu — cần giải thích',
      '- Chỗ lỡ',
    ]);
    // Sorting by sortKey must agree with the array order the store keeps.
    const sortedByKey = [...blocks].sort((a, b) => (a.sortKey < b.sortKey ? -1 : 1));
    expect(sortedByKey.map((b) => b.id)).toEqual(blocks.map((b) => b.id));
  });

  it('reads back in order, so the recap parser sees every part', async () => {
    const { blocks } = applySanitizedOpsToBlocks('l1', [anchor], 2, [
      recapOp('## Ôn tập sau giờ giảng'),
      recapOp('### Chưa hiểu — cần giải thích', 'h3'),
      recapOp('- [01:00] Chỗ lỡ', 'bullet'),
      recapOp('### Ý dễ ra thi', 'h3'),
      recapOp('- [02:00] Ý thi', 'bullet'),
    ]);

    // The same seam the note renderer uses: blocks sorted by sortKey.
    const { parseStudyRecapFromBlocks } = await import('../../shared/noteFormatting');
    const recap = parseStudyRecapFromBlocks(blocks);
    expect(recap.found).toBe(true);
    expect(recap.missed).toHaveLength(1);
    expect(recap.exam).toHaveLength(1);
  });
});

describe('study recap token — never stored, never replayed', () => {
  it('recognises the token exactly', () => {
    expect(isStudyRecapRequest(STUDY_RECAP_QUESTION)).toBe(true);
    expect(isStudyRecapRequest('Build recap')).toBe(false);
  });

  it('does not replay a stored token as conversation history', () => {
    const ctx: TutorPromptContext = {
      courseTitle: 'Toán',
      glossaryHint: '',
      lectureTitle: 'Buổi 1',
      lectureStatus: 'COMPLETED',
      blocks: [anchor],
      recentTranscripts: [],
      priorTurns: [
        { id: 't1', lectureId: 'l1', role: 'user', contentMd: STUDY_RECAP_QUESTION, createdAt: 1 },
        { id: 't2', lectureId: 'l1', role: 'assistant', contentMd: 'Xong.', createdAt: 2 },
      ],
      question: 'Giải thích lại phần đạo hàm',
    };

    const { messages } = buildTutorRequest(ctx);
    expect(messages.some((m) => m.content.includes(STUDY_RECAP_QUESTION))).toBe(false);
    expect(messages.at(-1)!.content).toContain('Giải thích lại phần đạo hàm');
  });

  it('stores a readable question instead of the token', async () => {
    const store = new PcNotebookStore({ storage: makeMemStorage() });
    const course = store.saveCourse({ title: 'Toán', colorHex: '#2563EB', glossaryHint: '' });
    const lecture = store.createLecture(course.id, 'Buổi 1');
    store.setBlocks(lecture.id, [{ ...anchor, lectureId: lecture.id }]);

    const aiClient = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(),
      consolidateDrafts: vi.fn(),
      askLectureQuestion: vi.fn().mockResolvedValue({
        answerMd: JSON.stringify({ reply_md: 'Đã thêm khung ôn tập.', ops: [] }),
        latencyMs: 10,
      }),
    };

    const turns = await runLiveLectureQaTurn({
      store,
      aiClient: aiClient as never,
      lectureId: lecture.id,
      question: STUDY_RECAP_QUESTION,
      recentTranscripts: [],
    });

    const stored = turns.find((t) => t.role === 'user');
    expect(stored).toBeTruthy();
    expect(stored!.contentMd).not.toContain(STUDY_RECAP_QUESTION);
    expect(stored!.contentMd).toContain('ôn tập sau giờ giảng');
    // Nothing persisted in the store carries the token either.
    expect(JSON.stringify(store.getQaTurns(lecture.id))).not.toContain(STUDY_RECAP_QUESTION);
  });
});
