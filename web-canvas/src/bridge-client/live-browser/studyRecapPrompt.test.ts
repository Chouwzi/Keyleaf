import { describe, expect, it } from 'vitest';
import { makeNoteBlock } from '../../shared/noteTestFixtures';
import {
  buildTutorRequest,
  isStudyRecapRequest,
  STUDY_RECAP_QUESTION,
  type TutorPromptContext,
} from './pcTutorChat';
import { STUDY_RECAP_DIRECTIVE } from './pcAiPipeline';

const baseContext: TutorPromptContext = {
  courseTitle: 'Toán rời rạc',
  glossaryHint: 'đạo hàm, tích phân, giá trị riêng',
  lectureTitle: 'Buổi 3',
  lectureStatus: 'COMPLETED',
  blocks: [makeNoteBlock('paragraph', 'Đạo hàm hàm hợp được dùng để tính tốc độ thay đổi.', { lectureId: 'l1', startMs: 1000 })],
  recentTranscripts: [],
  priorTurns: [],
  question: '',
};

describe('study recap — hidden trigger turns a tutor turn into a recap build', () => {
  it('recognises only the exact recap token', () => {
    expect(isStudyRecapRequest(STUDY_RECAP_QUESTION)).toBe(true);
    expect(isStudyRecapRequest('Build study recap')).toBe(false);
    expect(isStudyRecapRequest(`${STUDY_RECAP_QUESTION} extra`)).toBe(false);
  });

  it('swaps the token for the recap directive in the system prompt', () => {
    const { messages } = buildTutorRequest({ ...baseContext, question: STUDY_RECAP_QUESTION });
    const system = messages[0]!.content;
    const user = messages[messages.length - 1]!.content;

    expect(system).toContain(STUDY_RECAP_DIRECTIVE);
    expect(system).toContain('Ôn tập sau giờ giảng');
    expect(user).toContain('Chưa hiểu');
    expect(user).toContain('giảng viên');
    // The machine token never reaches the model.
    expect(system).not.toContain(STUDY_RECAP_QUESTION);
    expect(user).not.toContain(STUDY_RECAP_QUESTION);
  });

  it('leaves ordinary questions untouched', () => {
    const { messages } = buildTutorRequest({ ...baseContext, question: 'Giải thích đạo hàm hàm hợp' });
    const system = messages[0]!.content;
    const user = messages[messages.length - 1]!.content;

    expect(system).not.toContain(STUDY_RECAP_DIRECTIVE);
    expect(user).toContain('Giải thích đạo hàm hàm hợp');
  });

  it('keeps the course glossary visible inside the recap request', () => {
    const { messages } = buildTutorRequest({ ...baseContext, question: STUDY_RECAP_QUESTION });
    const system = messages[0]!.content;
    // The glossary reaches the model as a JSON term list, one entry per term.
    for (const term of ['đạo hàm', 'tích phân', 'giá trị riêng']) {
      expect(system).toContain(term);
    }
  });
});
