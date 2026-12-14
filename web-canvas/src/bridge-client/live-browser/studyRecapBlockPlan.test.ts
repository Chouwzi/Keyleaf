import { describe, expect, it } from 'vitest';
import type { NoteBlock } from '../types';
import { planStudyRecapBlocks, STUDY_RECAP_QUESTION } from './pcTutorChat';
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

  it('never retracts a user_locked block, even inside an old recap', () => {
    const oldRoot = makeNoteBlock('h2', '## Ôn tập sau giờ giảng', { lectureId: 'l1' });
    const lockedLine = {
      ...makeNoteBlock('bullet', '- Dòng người dùng đã ghim', { lectureId: 'l1' }),
      status: 'user_locked' as const,
    };
    const plainLine = makeNoteBlock('bullet', '- Bản cũ', { lectureId: 'l1' });
    const plan = planStudyRecapBlocks(
      [makeAnchorBlock('l1'), oldRoot, lockedLine, plainLine],
      'Buổi 1',
    );
    // The heading and the ordinary old line go, but the pinned block survives the
    // rebuild - the reader locked it deliberately.
    expect(plan.retractIds).toEqual([oldRoot.id, plainLine.id]);
    expect(plan.retractIds).not.toContain(lockedLine.id);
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
});
