/**
 * The prompt the panel sends to build the recap. Exported so the assistant
 * mount point can recognise it and swap in the study-recap directive instead
 * of treating it as a normal question.
 */
export const STUDY_RECAP_PROMPT = '[STUDY_RECAP]';

export function isStudyRecapPrompt(question: string): boolean {
  return question.trim() === STUDY_RECAP_PROMPT;
}
