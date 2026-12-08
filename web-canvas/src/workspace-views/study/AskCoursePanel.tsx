import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  getQaStreamState,
  subscribeQaStream,
  type CourseQaAnswer,
  type CourseQaSource,
  type QaStreamState,
} from '../../bridge-client';
import type { Course, Lecture } from '../../bridge-client/types';
import { formatStudyTimestamp } from '../../shared/study/studyModel';
import { CustomButton, CustomInput, Icon } from '../../ui-primitives';
import { sanitizePlainError } from '../plainErrors';

export interface CourseAnswerEntry {
  id: number;
  question: string;
  answer: CourseQaAnswer | null;
}

export interface AskCoursePanelProps {
  course: Course;
  lectures: readonly Lecture[];
  /** Answers one question across every session of the course. */
  onAskCourse: (courseId: string, question: string) => Promise<CourseQaAnswer>;
  /** Opens the cited session at the cited moment. */
  onOpenCitation?: (citation: CourseQaSource) => void;
  className?: string;
}

const STARTERS: ReadonlyArray<{ label: string; question: string }> = [
  {
    label: 'Compare the sessions',
    question: 'Compare the main ideas across the sessions in this course and show how they connect.',
  },
  {
    label: 'Build one summary',
    question: 'Build one study summary that combines every session of this course.',
  },
  {
    label: 'Find the overlaps',
    question: 'Which ideas appear in more than one session, and where do they differ?',
  },
];

function lectureShortTitle(title: string): string {
  const clean = title.replace(/\s+/g, ' ').trim();
  if (clean.length <= 48) return clean;
  return `${clean.slice(0, 47).trimEnd()}\u2026`;
}

function AnswerBody({ answer }: { answer: CourseQaAnswer }) {
  return (
    <div className="flex flex-col gap-2">
      <p
        data-lecture-content="true"
        className="m-0 whitespace-pre-line text-[13px] leading-[1.55]"
        style={{ color: 'var(--text-primary)' }}
      >
        {answer.answerMd}
      </p>
      {answer.sources.length > 0 ? (
        <p className="m-0 text-[11.5px] leading-[1.45]" style={{ color: 'var(--text-muted)' }}>
          {answer.sources.length === 1
            ? `Grounded in ${answer.lectureIds.length === 1 ? '1 session' : `${answer.lectureIds.length} sessions`}.`
            : `Grounded in ${answer.sources.length} cited moments across ${
                answer.lectureIds.length === 1 ? '1 session' : `${answer.lectureIds.length} sessions`
              }.`}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Course-level Q&A: asks across every session of one course and renders the
 * citations that point at the exact session and timestamp behind each answer.
 */
export function AskCoursePanel({
  course,
  lectures,
  onAskCourse,
  onOpenCitation,
  className,
}: AskCoursePanelProps) {
  const inputId = useId();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const seqRef = useRef<number>(0);
  const [entries, setEntries] = useState<CourseAnswerEntry[]>([]);
  const [questionInput, setQuestionInput] = useState('');
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<QaStreamState | null>(() => {
    const current = getQaStreamState();
    return current && current.lectureId === course.id ? current : null;
  });

  const sessionCount = useMemo(
    () => lectures.filter((lecture) => lecture.courseId === course.id).length,
    [lectures, course.id],
  );

  useEffect(() => {
    const current = getQaStreamState();
    setStreamState(current && current.lectureId === course.id ? current : null);
    return subscribeQaStream((next) => {
      setStreamState(next && next.lectureId === course.id ? next : null);
    });
  }, [course.id]);

  useEffect(() => {
    setEntries([]);
    setErrorText(null);
    setPendingQuestion(null);
    setQuestionInput('');
  }, [course.id]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries.length, pendingQuestion, streamState?.text.length]);

  const submit = async (rawQuestion: string) => {
    const trimmed = rawQuestion.trim();
    if (!trimmed || pendingQuestion !== null) return;
    setErrorText(null);
    setQuestionInput('');
    setPendingQuestion(trimmed);
    try {
      const answer = await onAskCourse(course.id, trimmed);
      seqRef.current += 1;
      setEntries((previous) => [
        ...previous,
        { id: seqRef.current, question: trimmed, answer },
      ]);
    } catch (err) {
      const fallback = 'Could not answer right now. Please try again.';
      const raw = err instanceof Error ? err.message : fallback;
      setErrorText(sanitizePlainError(raw, fallback));
      setQuestionInput(trimmed);
    } finally {
      setPendingQuestion(null);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit(questionInput);
  };

  const hasMessages = entries.length > 0 || pendingQuestion !== null;

  return (
    <div className={className ?? 'flex min-h-0 flex-1 flex-col'}>
      {entries.length > 0 ? (
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium tabular-nums" style={{ color: 'var(--text-secondary)' }}>
            {entries.length} {entries.length === 1 ? 'answer' : 'answers'}
          </span>
          <CustomButton
            variant="ghost"
            size="sm"
            disabled={pendingQuestion !== null}
            onClick={() => setEntries([])}
          >
            <span>Clear</span>
          </CustomButton>
        </div>
      ) : null}

      <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
        {!hasMessages ? (
          <div className="flex flex-col gap-3 py-1">
            <div>
              <h3 className="m-0 text-[14px] font-semibold leading-[1.35]" style={{ color: 'var(--text-primary)' }}>
                Ask across this course
              </h3>
              <p className="m-0 mt-1 text-[13px] leading-[1.48]" style={{ color: 'var(--text-secondary)' }}>
                {sessionCount > 0
                  ? `Answers draw on ${sessionCount} ${
                      sessionCount === 1 ? 'session' : 'sessions'
                    } of ${course.title}, with a citation for every source moment.`
                  : 'This course has no sessions with notes yet.'}
              </p>
            </div>
            <div className="flex flex-col gap-1">
              {STARTERS.map((starter) => (
                <CustomButton
                  key={starter.label}
                  variant="secondary"
                  visualSize="sm"
                  className="-my-0.5 w-full"
                  pillClassName="w-full justify-start text-left"
                  disabled={sessionCount === 0}
                  onClick={() => void submit(starter.question)}
                >
                  <span>{starter.label}</span>
                </CustomButton>
              ))}
            </div>
          </div>
        ) : (
          entries.map((entry) => (
            <div key={entry.id} className="flex flex-col gap-2">
              <div
                className="ml-4 rounded-xl px-3.5 py-2.5"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <p data-lecture-content="true" className="m-0 text-[13px] leading-[1.48]" style={{ color: 'var(--text-primary)' }}>
                  {entry.question}
                </p>
              </div>
              {entry.answer ? (
                <div
                  className="rounded-xl px-3.5 py-3"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <AnswerBody answer={entry.answer} />
                  {entry.answer.sources.length > 0 ? (
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {entry.answer.sources.map((source) => (
                        <CustomButton
                          key={`${source.lectureId}_${source.blockId ?? source.audioStartMs}`}
                          variant="secondary"
                          size="sm"
                          aria-label={`Open ${source.lectureTitle} at ${formatStudyTimestamp(source.audioStartMs)}`}
                          onClick={() => onOpenCitation?.(source)}
                        >
                          <Icon name="play" size={12} />
                          <span className="text-[11.5px]">
                            {`${lectureShortTitle(source.lectureTitle)} \u2022 ${formatStudyTimestamp(
                              source.audioStartMs,
                            )}`}
                          </span>
                        </CustomButton>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))
        )}

        {pendingQuestion ? (
          <>
            <div
              className="ml-4 rounded-xl px-3.5 py-2.5"
              style={{
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <p data-lecture-content="true" className="m-0 text-[13px] leading-[1.48]" style={{ color: 'var(--text-primary)' }}>
                {pendingQuestion}
              </p>
            </div>
            <div
              role="status"
              aria-live="polite"
              className="rounded-xl px-3.5 py-2.5 text-[13px] font-medium"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              {streamState?.phase === 'content' && streamState.text.trim().length > 0
                ? streamState.text
                : 'Reading every session in this course...'}
            </div>
          </>
        ) : null}
      </div>

      {errorText ? (
        <p
          role="alert"
          className="m-0 mt-2 text-[12.5px] font-medium leading-[1.4]"
          style={{ color: 'var(--danger-text)' }}
        >
          {errorText}
        </p>
      ) : null}

      <form
        onSubmit={handleSubmit}
        className="mt-3 flex items-end gap-1.5 pt-3"
        style={{ borderTop: '1px solid var(--border-hairline)' }}
      >
        <div className="min-w-0 flex-1">
          <CustomInput
            id={inputId}
            label="Ask about this course"
            hideLabelVisually
            placeholder="Ask a question across this course..."
            className="px-2.5 text-[12px]"
            value={questionInput}
            disabled={pendingQuestion !== null}
            onChange={(event) => setQuestionInput(event.target.value)}
          />
        </div>
        <CustomButton
          type="submit"
          variant="primary"
          visualSize="md"
          pillClassName="px-3"
          loading={pendingQuestion !== null}
          disabled={pendingQuestion !== null || questionInput.trim().length === 0}
          aria-label="Send course question"
        >
          <span>Send</span>
        </CustomButton>
      </form>
    </div>
  );
}
