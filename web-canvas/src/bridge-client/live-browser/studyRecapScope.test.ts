import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../types';
import {
  appendMockLectureQaTurn,
  runLiveLectureQaTurn,
  STUDY_RECAP_QUESTION,
} from './pcTutorChat';
import { PcNotebookStore } from './pcStorage';
import { parseStudyRecapFromBlocks } from '../../shared/noteFormatting';
import { makeAnchorBlock, makeAskClient, makeMemStorage, makeNoteBlock } from '../../shared/noteTestFixtures';

function tryStore() {
  const store = new PcNotebookStore({ storage: makeMemStorage() });
  const course = store.saveCourse({ title: 'Toán', colorHex: '#2563EB', glossaryHint: '' });
  const lecture = store.createLecture(course.id, 'Buổi 1');
  return { store, lecture };
}

/** Runs one recap turn against the given note and returns the resulting blocks. */
async function runRecapTurn(
  store: PcNotebookStore,
  lectureId: string,
  aiClient: unknown,
): Promise<NoteBlock[]> {
  await runLiveLectureQaTurn({
    store,
    aiClient: aiClient as never,
    lectureId,
    question: STUDY_RECAP_QUESTION,
    recentTranscripts: [],
  });
  return store.getBlocks(lectureId);
}

describe('mock host — the recap trigger is honoured, not stored raw', () => {
  it('builds a recap and stores a readable question', () => {
    const blocks: NoteBlock[] = [
      makeAnchorBlock('l1'),
      makeNoteBlock('audio_bookmark', 'Need Review', { lectureId: 'l1', startMs: 65_000 }),
      makeNoteBlock('callout', 'Định lý quan trọng', { lectureId: 'l1', startMs: 120_000 }),
    ];
    let applied: NoteBlock[] | null = null;

    const turns = appendMockLectureQaTurn(
      [],
      'l1',
      'Buổi 1',
      blocks,
      STUDY_RECAP_QUESTION,
      { onApplyBlocks: (next) => { applied = next; } },
    );

    const userTurn = turns.find((t) => t.role === 'user')!;
    expect(userTurn.contentMd).not.toContain(STUDY_RECAP_QUESTION);
    expect(userTurn.contentMd).toContain('ôn tập sau giờ giảng');
    expect(turns.some((t) => t.appliedEdit)).toBe(true);

    expect(applied).not.toBeNull();
    const recap = parseStudyRecapFromBlocks(applied!);
    expect(recap.found).toBe(true);
    expect(recap.missed.length).toBeGreaterThan(0);
    expect(recap.questions.length).toBeGreaterThan(0);
  });

  it('replaces an existing recap instead of appending a second one', () => {
    const existing: NoteBlock[] = [
      makeAnchorBlock('l1'),
      makeNoteBlock('h2', '## Ôn tập sau giờ giảng', { lectureId: 'l1' }),
      makeNoteBlock('h3', '### Chưa hiểu — cần giải thích', { lectureId: 'l1' }),
      makeNoteBlock('bullet', '- Bản cũ', { lectureId: 'l1' }),
    ];
    let applied: NoteBlock[] | null = null;

    appendMockLectureQaTurn([], 'l1', 'Buổi 1', existing, STUDY_RECAP_QUESTION, {
      onApplyBlocks: (next) => { applied = next; },
    });

    const roots = applied!.filter(
      (b) => b.type === 'h2' && b.status !== 'retracted' && b.contentMd.includes('Ôn tập sau giờ giảng'),
    );
    expect(roots).toHaveLength(1);
    const oldLine = applied!.find((b) => b.contentMd.includes('Bản cũ'));
    expect(oldLine?.status).toBe('retracted');
  });
});

describe('recap turn — writes are scoped to the recap', () => {
  it('refuses to retract a user-locked block outside the recap', async () => {
    const { store, lecture } = tryStore();
    const locked: NoteBlock = {
      ...makeNoteBlock('paragraph', 'Ghi chú người dùng đã khóa', { lectureId: lecture.id }),
      status: 'user_locked',
    };
    const anchor = makeAnchorBlock(lecture.id);
    // The anchor is the last block, which is where a recap is appended.
    store.setBlocks(lecture.id, [locked, anchor]);

    const aiClient = makeAskClient(
      JSON.stringify({
        reply_md: 'Đã tạo khung ôn tập.',
        ops: [
          // An injected op trying to erase the locked block.
          { op: 'retract_block', target_id: locked.id, reason: 'cleanup' },
          { op: 'insert_after', after_id: anchor.id, type: 'h2', content_md: '## Ôn tập sau giờ giảng' },
        ],
      }),
    );

    const after = await runRecapTurn(store, lecture.id, aiClient);
    const lockedAfter = after.find((b) => b.id === locked.id)!;
    expect(lockedAfter.status).toBe('user_locked');
    expect(after.some((b) => b.contentMd.includes('Ôn tập sau giờ giảng'))).toBe(true);
  });

  it('still allows retracting the old recap', async () => {
    const { store, lecture } = tryStore();
    const oldRoot = makeNoteBlock('h2', '## Ôn tập sau giờ giảng', { lectureId: lecture.id });
    const oldLine = makeNoteBlock('bullet', '- Bản cũ', { lectureId: lecture.id });
    const anchor = makeAnchorBlock(lecture.id);
    store.setBlocks(lecture.id, [oldRoot, oldLine, anchor]);

    const aiClient = makeAskClient(
      JSON.stringify({
        reply_md: 'Đã tạo lại khung ôn tập.',
        ops: [
          { op: 'retract_block', target_id: oldRoot.id },
          { op: 'retract_block', target_id: oldLine.id },
          { op: 'insert_after', after_id: anchor.id, type: 'h2', content_md: '## Ôn tập sau giờ giảng' },
        ],
      }),
    );

    const after = await runRecapTurn(store, lecture.id, aiClient);
    expect(after.find((b) => b.id === oldRoot.id)!.status).toBe('retracted');
    expect(after.find((b) => b.id === oldLine.id)!.status).toBe('retracted');
    const live = after.filter(
      (b) => b.status !== 'retracted' && b.contentMd.includes('Ôn tập sau giờ giảng'),
    );
    expect(live).toHaveLength(1);
  });

  it('never lets an injected op rewrite the ordinary last block', async () => {
    const { store, lecture } = tryStore();
    const lectureNote = makeNoteBlock('paragraph', 'Nội dung bài giảng cuối', { lectureId: lecture.id });
    store.setBlocks(lecture.id, [makeAnchorBlock(lecture.id), lectureNote]);

    const aiClient = makeAskClient(
      JSON.stringify({
        reply_md: 'Đã tạo khung ôn tập.',
        ops: [
          // The last block is the insert anchor; it must not be a rewrite target.
          { op: 'update_block', target_id: lectureNote.id, content_md: 'BỊ GHI ĐÈ' },
          { op: 'retract_block', target_id: lectureNote.id },
          { op: 'insert_after', after_id: lectureNote.id, type: 'h2', content_md: '## Ôn tập sau giờ giảng' },
        ],
      }),
    );

    const after = await runRecapTurn(store, lecture.id, aiClient);
    const still = after.find((b) => b.id === lectureNote.id)!;
    expect(still.status).not.toBe('retracted');
    expect(still.contentMd).toBe('Nội dung bài giảng cuối');
  });

  it('keeps insert_after chained to the anchor when rebuilding', async () => {
    const { store, lecture } = tryStore();
    const oldRoot = makeNoteBlock('h2', '## Ôn tập sau giờ giảng', { lectureId: lecture.id });
    const oldLine = makeNoteBlock('bullet', '- Bản cũ', { lectureId: lecture.id });
    const anchor = makeAnchorBlock(lecture.id);
    store.setBlocks(lecture.id, [anchor, oldRoot, oldLine]);

    const aiClient = makeAskClient(
      JSON.stringify({
        reply_md: 'Đã tạo lại khung ôn tập.',
        ops: [
          { op: 'retract_block', target_id: oldRoot.id },
          { op: 'retract_block', target_id: oldLine.id },
          { op: 'insert_after', after_id: anchor.id, type: 'h2', content_md: '## Ôn tập sau giờ giảng' },
          { op: 'insert_after', after_id: anchor.id, type: 'h3', content_md: '### Ý dễ ra thi' },
        ],
      }),
    );

    const after = await runRecapTurn(store, lecture.id, aiClient);
    const live = after.filter((b) => b.status !== 'retracted');
    const rootIdx = live.findIndex((b) => b.contentMd.includes('Ôn tập sau giờ giảng'));
    const examIdx = live.findIndex((b) => b.contentMd.includes('Ý dễ ra thi'));
    expect(rootIdx).toBeGreaterThanOrEqual(0);
    expect(examIdx).toBeGreaterThan(rootIdx);
  });

  it('writes nothing when the model targets only blocks outside the recap', async () => {
    const { store, lecture } = tryStore();
    const note = makeNoteBlock('paragraph', 'Ghi chú bài giảng', { lectureId: lecture.id });
    store.setBlocks(lecture.id, [note]);

    const aiClient = makeAskClient(
      JSON.stringify({
        reply_md: 'Đã tạo khung ôn tập.',
        ops: [{ op: 'retract_block', target_id: note.id }],
      }),
    );

    const after = await runRecapTurn(store, lecture.id, aiClient);
    expect(after.find((b) => b.id === note.id)!.status).not.toBe('retracted');
  });
});
