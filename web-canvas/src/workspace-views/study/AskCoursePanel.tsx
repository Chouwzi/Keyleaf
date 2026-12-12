import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  getQaStreamState,
  subscribeQaStream,
  type CourseQaAnswer,
  type CourseQaSource,
  type QaStreamState,
} from '../../bridge-client';
import type { Course, Lecture } from '../../bridge-client/types';
import { RichInlineText, renderKatexSafe } from '../../living-editor';
import { courseStreamId, formatStudyTimestamp } from '../../shared/study/studyModel';
import { parseFormattedAnswerSegments } from '../../shared/noteFormatting';
import { cn, CustomButton, CustomInput, Icon } from '../../ui-primitives';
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

/** The assistant writes `\(...\)` for inline math; unify it with `$...$`. */
function normalizeInlineLatex(raw: string): string {
  if (!raw.includes('\\(')) return raw;
  // Both alternatives are bounded so a stray `\(` on a long line cannot make
  // the search quadratic.
  return raw.replace(
    /(`[^`\n]{1,300}`)|\\\(([^\n]{1,300}?)\\\)/g,
    (full, codeSpan?: string, latex?: string) => {
      if (codeSpan) return codeSpan;
      if (latex !== undefined) return `$${latex.trim()}$`;
      return full;
    },
  );
}

/**
 * Renders one course answer. The course prompt asks for bullets and `$...$`
 * formulas, so the same inline formatting the lecture assistant uses is
 * applied here instead of showing the raw markers.
 */
function CourseAnswerBody({ markdown }: { markdown: string }) {
  const segments = useMemo(() => parseFormattedAnswerSegments(markdown), [markdown]);

  return (
    <div
      data-lecture-content="true"
      className="flex flex-col gap-2 text-[13px] leading-[1.55] [&_code]:rounded [&_code]:bg-[var(--bg-subtle)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px] [&_pre_code]:bg-transparent [&_pre_code]:p-0"
    >
      {segments.map((seg, idx) => {
        switch (seg.kind) {
          case 'heading':
            return seg.level === 2 ? (
              <h3
                key={idx}
                className="m-0 pt-1 text-[13.5px] font-semibold leading-[1.35]"
                style={{ color: 'var(--text-primary)' }}
              >
                <RichInlineText text={normalizeInlineLatex(seg.rawText ?? '')} />
              </h3>
            ) : (
              <h4
                key={idx}
                className="m-0 pt-0.5 text-[13px] font-semibold leading-[1.35]"
                style={{ color: 'var(--text-primary)' }}
              >
                <RichInlineText text={normalizeInlineLatex(seg.rawText ?? '')} />
              </h4>
            );
          case 'paragraph':
            return (
              <p key={idx} className="m-0" style={{ color: 'var(--text-primary)' }}>
                <RichInlineText text={normalizeInlineLatex(seg.rawText ?? '')} />
              </p>
            );
          case 'bullets':
            return (
              <ul
                key={idx}
                className="m-0 flex list-disc flex-col gap-1 pl-4"
                style={{ color: 'var(--text-primary)' }}
              >
                {(seg.rawItems ?? []).map((item, itemIdx) => (
                  <li key={itemIdx}>
                    <RichInlineText text={normalizeInlineLatex(item)} />
                  </li>
                ))}
              </ul>
            );
          case 'numbered':
            return (
              <ol
                key={idx}
                className="m-0 flex list-decimal flex-col gap-1 pl-4"
                style={{ color: 'var(--text-primary)' }}
              >
                {(seg.rawItems ?? []).map((item, itemIdx) => (
                  <li key={itemIdx}>
                    <RichInlineText text={normalizeInlineLatex(item)} />
                  </li>
                ))}
              </ol>
            );
          case 'table':
            return (
              <div key={idx} className="overflow-x-auto">
                <table className="w-full border-collapse text-[12px]">
                  <thead>
                    <tr>
                      {seg.table.headers.map((cell, cellIdx) => (
                        <th
                          key={cellIdx}
                          className="border-b px-1.5 py-1 text-left font-semibold"
                          style={{ borderColor: 'var(--border-hairline)' }}
                        >
                          <RichInlineText text={normalizeInlineLatex(cell)} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {seg.table.rows.map((row, rowIdx) => (
                      <tr key={rowIdx}>
                        {row.map((cell, cellIdx) => (
                          <td
                            key={cellIdx}
                            className="border-b px-1.5 py-1 align-top"
                            style={{ borderColor: 'var(--border-hairline)' }}
                          >
                            <RichInlineText text={normalizeInlineLatex(cell)} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'code':
            return (
              <pre
                key={idx}
                className="m-0 overflow-x-auto rounded-lg p-2.5 font-mono text-[12px] leading-[1.45]"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <code>{seg.code}</code>
              </pre>
            );
          case 'math':
            return (
              <div
                key={idx}
                className="overflow-x-auto rounded-lg px-2.5 py-2"
                style={{ backgroundColor: 'var(--bg-subtle)' }}
                dangerouslySetInnerHTML={{ __html: renderKatexSafe(seg.tex, true).html }}
              />
            );
          case 'visual':
            return null;
        }
      })}
    </div>
  );
}

function AnswerBody({ answer }: { answer: CourseQaAnswer }) {
  return (
    <div className="flex flex-col gap-2">
      <CourseAnswerBody markdown={answer.answerMd} />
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
  // Mirrors the current course for async guards without re-creating submit.
  const courseRef = useRef(course.id);
  courseRef.current = course.id;
  const [entries, setEntries] = useState<CourseAnswerEntry[]>([]);
  const [questionInput, setQuestionInput] = useState('');
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<QaStreamState | null>(() => {
    const current = getQaStreamState();
    return current && current.lectureId === courseStreamId(course.id) ? current : null;
  });

  const sessionCount = useMemo(
    () => lectures.filter((lecture) => lecture.courseId === course.id).length,
    [lectures, course.id],
  );

  useEffect(() => {
    const current = getQaStreamState();
    setStreamState(current && current.lectureId === courseStreamId(course.id) ? current : null);
    return subscribeQaStream((next) => {
      setStreamState(next && next.lectureId === courseStreamId(course.id) ? next : null);
    });
  }, [course.id]);

  useEffect(() => {
    setEntries([]);
    setErrorText(null);
    setPendingQuestion(null);
    setQuestionInput('');
    // A course switch invalidates any answer still in flight, so the next reply
    // cannot unlock the composer or clear the new course's pending question.
    seqRef.current += 1;
  }, [course.id]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries.length, pendingQuestion, streamState?.text.length]);

  const submit = async (rawQuestion: string) => {
    const trimmed = rawQuestion.trim();
    if (!trimmed || pendingQuestion !== null) return;
    const requestCourseId = course.id;
    // Identifies this request. A course switch bumps the counter, so a late
    // answer for the previous course can neither append nor unlock the composer
    // — even when the learner retypes the exact same question.
    seqRef.current += 1;
    const requestToken = seqRef.current;
    setErrorText(null);
    setQuestionInput('');
    setPendingQuestion(trimmed);
    try {
      const answer = await onAskCourse(requestCourseId, trimmed);
      // The learner may have switched course while the answer was in flight;
      // the reply then belongs to the previous course and is discarded.
      if (requestCourseId !== courseRef.current || requestToken !== seqRef.current) return;
      setEntries((previous) => [
        ...previous,
        { id: requestToken, question: trimmed, answer },
      ]);
    } catch (err) {
      if (requestCourseId !== courseRef.current || requestToken !== seqRef.current) return;
      const fallback = 'Could not answer right now. Please try again.';
      const raw = err instanceof Error ? err.message : fallback;
      setErrorText(sanitizePlainError(raw, fallback));
      setQuestionInput(trimmed);
    } finally {
      // Clear only this request's question: a course switch already reset the
      // composer, and a newer question must not be unlocked by an older reply.
      if (requestToken === seqRef.current) setPendingQuestion(null);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit(questionInput);
  };

  const hasMessages = entries.length > 0 || pendingQuestion !== null;

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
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
