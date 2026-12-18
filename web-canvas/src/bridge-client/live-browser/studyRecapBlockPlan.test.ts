import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../types';
import { appendMockLectureQaTurn, planStudyRecapBlocks, STUDY_RECAP_QUESTION } from './pcTutorChat';
import { STUDY_RECAP_SECTION_TITLES } from '../../shared/noteFormatting';
import { makeAnchorBlock, makeNoteBlock } from '../../shared/noteTestFixtures';

/**
 * The Desktop and Android hosts only answer an assistant question; they never
 * write blocks through it. `planStudyRecapBlocks` is what the shell applies
 * through ordinary block intents in that case, so it must be self-sufficient:
 * know what to delete, and hold the recap in the right order.
 */
describe('planStudyRecapBlocks — the recap a block-only host applies', () => {
  it('produces the three sections in reading order', () => {
    const blocks: NoteBlock[] = [
      makeAnchorBlock('l1'),
      makeNoteBlock('audio_bookmark', 'Need Review', { lectureId: 'l1', startMs: 60_000 }),
      { ...makeNoteBlock('callout', 'Định lý quan trọng', { lectureId: 'l1' }), calloutKind: 'exam_tip' },
    ];
    const plan = planStudyRecapBlocks(blocks, 'Buổi 1');
    const texts = plan.blocks.map((b) => b.contentMd);
    expect(texts[0]).toContain(STUDY_RECAP_SECTION_TITLES.root);
    const missedAt = texts.findIndex((t) => t.includes(STUDY_RECAP_SECTION_TITLES.missed));
    const examAt = texts.findIndex((t) => t.includes(STUDY_RECAP_SECTION_TITLES.exam));
    const questionsAt = texts.findIndex((t) => t.includes(STUDY_RECAP_SECTION_TITLES.questions));
    expect(missedAt).toBeGreaterThan(0);
    expect(examAt).toBeGreaterThan(missedAt);
    expect(questionsAt).toBeGreaterThan(examAt);
  });

  it('lists the old recap for removal so a rebuild never doubles it', () => {
    const oldRoot = makeNoteBlock('h2', '## Ôn tập sau giờ giảng', { lectureId: 'l1' });
    const oldLine = makeNoteBlock('bullet', '- Bản cũ', { lectureId: 'l1' });
    const plan = planStudyRecapBlocks(
      [makeAnchorBlock('l1'), oldRoot, oldLine],
      'Buổi 1',
    );
    expect(plan.retractIds).toEqual([oldRoot.id, oldLine.id]);
  });

  it('removes nothing when the note has no recap yet', () => {
    const plan = planStudyRecapBlocks([makeAnchorBlock('l1')], 'Buổi 1');
    expect(plan.retractIds).toEqual([]);
    expect(plan.blocks.length).toBeGreaterThan(0);
  });

  it('never carries the internal trigger token into the note', () => {
    const plan = planStudyRecapBlocks([makeAnchorBlock('l1')], 'Buổi 1');
    const all = plan.blocks.map((b) => b.contentMd).join('\n');
    expect(all).not.toContain(STUDY_RECAP_QUESTION);
  });

  it('falls back to a plain line when there is nothing to explain yet', () => {
    const plan = planStudyRecapBlocks([makeAnchorBlock('l1')], 'Buổi 1');
    const all = plan.blocks.map((b) => b.contentMd).join('\n');
    expect(all).toContain('chưa hiểu');
    expect(all).toContain('nhấn mạnh');
  });

  it('never lists a user-locked block for deletion', () => {
    const oldRoot = makeNoteBlock('h2', '## Ôn tập sau giờ giảng', { lectureId: 'l1' });
    const lockedLine = {
      ...makeNoteBlock('bullet', '- Ghi chú người dùng đã khoá', { lectureId: 'l1' }),
      status: 'user_locked' as const,
    };
    const plan = planStudyRecapBlocks(
      [makeAnchorBlock('l1'), oldRoot, lockedLine],
      'Buổi 1',
    );
    // Deleting through the store is permanent, and a locked block is exactly the
    // block the user asked us never to touch.
    expect(plan.retractIds).not.toContain(lockedLine.id);
    expect(plan.retractIds).toContain(oldRoot.id);
  });

  it('writes headings as plain text, without markdown hashes', () => {
    const plan = planStudyRecapBlocks([makeAnchorBlock('l1')], 'Buổi 1');
    const headings = plan.blocks.filter((b) => b.type === 'h2' || b.type === 'h3');
    expect(headings.length).toBeGreaterThan(0);
    for (const heading of headings) {
      // The editor renders contentMd as the heading and the markdown export adds
      // the hashes, so a prefix here would show as "## ## Ôn tập sau giờ giảng".
      expect(heading.contentMd.startsWith('#')).toBe(false);
    }
    expect(headings[0]!.contentMd).toBe(STUDY_RECAP_SECTION_TITLES.root);
  });

  it('does not treat a lecture heading that merely mentions the recap as the recap', () => {
    const decoy = makeNoteBlock('h2', '## Kế hoạch ôn tập sau giờ giảng tuần này', {
      lectureId: 'l1',
    });
    const decoyLine = makeNoteBlock('bullet', '- Ý của giảng viên', { lectureId: 'l1' });
    const plan = planStudyRecapBlocks([makeAnchorBlock('l1'), decoy, decoyLine], 'Buổi 1');
    expect(plan.retractIds).toEqual([]);
  });

  it('closes old recap scope at a user_locked h1/h2 heading in both planStudyRecapBlocks and mock recap rebuild', () => {
    const oldRoot = makeNoteBlock('h2', 'Ôn tập sau giờ giảng', { lectureId: 'l1' });
    const oldLine = makeNoteBlock('bullet', '- Dòng ôn tập cũ', { lectureId: 'l1' });
    const lockedChapter = {
      ...makeNoteBlock('h2', 'Chương tiếp theo', { lectureId: 'l1' }),
      status: 'user_locked' as const,
    };
    const nextChapterNote = makeNoteBlock('paragraph', 'Nội dung quan trọng sau chương mới', {
      lectureId: 'l1',
    });
    const blocks = [makeAnchorBlock('l1'), oldRoot, oldLine, lockedChapter, nextChapterNote];

    const plan = planStudyRecapBlocks(blocks, 'Buổi 1');
    expect(plan.retractIds).toEqual([oldRoot.id, oldLine.id]);
    expect(plan.retractIds).not.toContain(lockedChapter.id);
    expect(plan.retractIds).not.toContain(nextChapterNote.id);

    let applied: NoteBlock[] = [];
    appendMockLectureQaTurn([], 'l1', 'Buổi 1', blocks, STUDY_RECAP_QUESTION, {
      onApplyBlocks: (next) => {
        applied = next;
      },
    });
    const byId = new Map(applied.map((b) => [b.id, b]));
    expect(byId.get(oldRoot.id)?.status).toBe('retracted');
    expect(byId.get(oldLine.id)?.status).toBe('retracted');
    expect(byId.get(lockedChapter.id)?.status).toBe('user_locked');
    expect(byId.get(nextChapterNote.id)?.status).toBe('stable');
  });
});
