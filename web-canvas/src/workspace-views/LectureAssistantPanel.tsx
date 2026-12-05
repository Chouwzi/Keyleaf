import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  parseFormattedAnswerSegments,
  type FormattedInline,
} from '../bridge-client/live-browser/pcTutorChat';
import type { QaCitation, QaTurn } from '../bridge-client/transport';
import { renderKatexSafe } from '../living-editor';
import { cn, CustomButton, CustomInput, Icon } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';

const STARTER_QUESTIONS: ReadonlyArray<{ label: string; questionValue: string }> = [
  {
    label: 'Explain key points',
    questionValue: 'Explain the key points covered in this session so far.',
  },
  {
    label: 'Check formulas',
    questionValue: 'List and explain the key formulas or definitions from this session.',
  },
  {
    label: 'Practice questions',
    questionValue: 'Create 3 short practice questions with answers based on this session.',
  },
  {
    label: 'Translate to Vietnamese',
    questionValue:
      'Dịch toàn bộ bài ghi chú sang tiếng Việt tự nhiên, giữ nguyên công thức và thuật ngữ chuyên ngành.',
  },
  {
    label: 'Make notes concise',
    questionValue:
      'Rewrite the session notes to be tighter and clearer while keeping every key fact and formula.',
  },
];

export interface LectureAssistantPanelProps {
  lectureId: string;
  isCapturing: boolean;
  turns: readonly QaTurn[];
  onAskQuestion: (lectureId: string, question: string) => Promise<QaTurn[]>;
  onUndoEdit?: (lectureId: string, actionId: string) => boolean;
  onClearChat: (lectureId: string) => void;
  onSelectCitation?: (citation: QaCitation) => void;
  className?: string;
}

function renderInlineNodes(inlines: readonly FormattedInline[]) {
  return inlines.map((item, idx) => {
    switch (item.kind) {
      case 'text':
        return <span key={idx}>{item.value}</span>;
      case 'strong':
        return (
          <strong key={idx} className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            {item.value}
          </strong>
        );
      case 'code':
        return (
          <code
            key={idx}
            className="rounded px-1.5 py-0.5 font-mono text-[12px]"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-primary)',
            }}
          >
            {item.value}
          </code>
        );
      case 'math': {
        const rendered = renderKatexSafe(item.tex, item.display);
        return (
          <span
            key={idx}
            className={item.display ? 'my-1.5 block overflow-x-auto' : 'inline'}
            dangerouslySetInnerHTML={{ __html: rendered.html }}
          />
        );
      }
    }
  });
}

function FormattedAnswerBody({ answerMd }: { answerMd: string }) {
  const segments = parseFormattedAnswerSegments(answerMd);

  return (
    <div data-lecture-content="true" className="flex flex-col gap-2 text-[13.5px] leading-[1.55]">
      {segments.map((seg, idx) => {
        switch (seg.kind) {
          case 'heading':
            return seg.level === 2 ? (
              <h3
                key={idx}
                className="m-0 pt-1 text-[14px] font-semibold leading-[1.35]"
                style={{ color: 'var(--text-primary)' }}
              >
                {renderInlineNodes(seg.inlines)}
              </h3>
            ) : (
              <h4
                key={idx}
                className="m-0 pt-0.5 text-[13.5px] font-semibold leading-[1.35]"
                style={{ color: 'var(--text-primary)' }}
              >
                {renderInlineNodes(seg.inlines)}
              </h4>
            );
          case 'paragraph':
            return (
              <p key={idx} className="m-0" style={{ color: 'var(--text-primary)' }}>
                {renderInlineNodes(seg.inlines)}
              </p>
            );
          case 'bullets':
            return (
              <ul
                key={idx}
                className="m-0 flex list-disc flex-col gap-1 pl-4"
                style={{ color: 'var(--text-primary)' }}
              >
                {seg.items.map((item, itemIdx) => (
                  <li key={itemIdx}>{renderInlineNodes(item)}</li>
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
                {seg.items.map((item, itemIdx) => (
                  <li key={itemIdx}>{renderInlineNodes(item)}</li>
                ))}
              </ol>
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
          case 'math': {
            const rendered = renderKatexSafe(seg.tex, true);
            return (
              <div
                key={idx}
                className="overflow-x-auto rounded-lg px-2.5 py-2"
                style={{ backgroundColor: 'var(--bg-subtle)' }}
                dangerouslySetInnerHTML={{ __html: rendered.html }}
              />
            );
          }
        }
      })}
    </div>
  );
}

export function LectureAssistantPanel({
  lectureId,
  isCapturing,
  turns,
  onAskQuestion,
  onUndoEdit,
  onClearChat,
  onSelectCitation,
  className,
}: LectureAssistantPanelProps) {
  const inputId = useId();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [questionInput, setQuestionInput] = useState('');
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    setErrorText(null);
    setPendingQuestion(null);
    setQuestionInput('');
  }, [lectureId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [turns.length, pendingQuestion]);

  const submitQuestion = async (rawQuestion: string) => {
    const trimmed = rawQuestion.trim();
    if (!trimmed || pendingQuestion !== null) return;
    setErrorText(null);
    setQuestionInput('');
    setPendingQuestion(trimmed);
    try {
      await onAskQuestion(lectureId, trimmed);
    } catch (err) {
      const fallback = 'Could not answer right now. Please try again.';
      const rawMsg = err instanceof Error ? err.message : fallback;
      setErrorText(sanitizePlainError(rawMsg, fallback));
      setQuestionInput(trimmed);
    } finally {
      setPendingQuestion(null);
    }
  };

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submitQuestion(questionInput);
  };

  const hasMessages = turns.length > 0 || pendingQuestion !== null;

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
      {turns.length > 0 ? (
        <div className="mb-2 flex items-center justify-between gap-2">
          <span
            className="text-[12px] font-medium tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {turns.length} {turns.length === 1 ? 'message' : 'messages'}
          </span>
          <CustomButton
            variant="ghost"
            size="sm"
            disabled={pendingQuestion !== null}
            onClick={() => onClearChat(lectureId)}
          >
            Clear chat
          </CustomButton>
        </div>
      ) : null}

      <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
        {!hasMessages ? (
          <div className="flex flex-col gap-3 py-1">
            <div>
              <h3
                className="m-0 text-[14px] font-semibold leading-[1.35]"
                style={{ color: 'var(--text-primary)' }}
              >
                Ask anything about this session
              </h3>
              <p
                className="m-0 mt-1 text-[13px] leading-[1.48]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {isCapturing
                  ? 'Recording continues uninterrupted while you ask.'
                  : 'Ask questions, translate, rewrite, or edit your notes directly.'}
              </p>
            </div>

            <div className="flex flex-col gap-2">
              {STARTER_QUESTIONS.map((starter) => (
                <CustomButton
                  key={starter.label}
                  variant="secondary"
                  size="sm"
                  className="w-full justify-start text-left"
                  onClick={() => {
                    void submitQuestion(starter.questionValue);
                  }}
                >
                  <span>{starter.label}</span>
                </CustomButton>
              ))}
            </div>
          </div>
        ) : (
          <>
            {turns.map((turn) =>
              turn.role === 'user' ? (
                <div
                  key={turn.id}
                  className="ml-4 rounded-xl px-3.5 py-2.5"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--text-primary)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <p data-lecture-content="true" className="m-0 text-[13.5px] leading-[1.48]">
                    {turn.contentMd}
                  </p>
                </div>
              ) : (
                <div
                  key={turn.id}
                  className="rounded-xl px-3.5 py-3"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    color: 'var(--text-primary)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <FormattedAnswerBody answerMd={turn.contentMd} />
                  {turn.appliedEdit ? (
                    <div
                      className="mt-2.5 flex items-center justify-between gap-2 rounded-lg px-2.5 py-2"
                      style={{
                        backgroundColor: 'var(--bg-subtle)',
                        border: '1px solid var(--border-hairline)',
                      }}
                    >
                      <span
                        className="inline-flex min-w-0 items-center gap-1.5 truncate text-[12.5px] font-medium"
                        style={{
                          color: turn.appliedEdit.undone
                            ? 'var(--text-secondary)'
                            : 'var(--success-text)',
                        }}
                      >
                        <Icon name="check" size={14} />
                        <span className="truncate">
                          {turn.appliedEdit.undone
                            ? 'Restored previous notes'
                            : turn.appliedEdit.summary}
                        </span>
                      </span>
                      {!turn.appliedEdit.undone && onUndoEdit ? (
                        <CustomButton
                          variant="secondary"
                          size="sm"
                          onClick={() => onUndoEdit(lectureId, turn.appliedEdit!.actionId)}
                        >
                          <span>Undo</span>
                        </CustomButton>
                      ) : null}
                    </div>
                  ) : null}
                  {turn.citations && turn.citations.length > 0 && onSelectCitation ? (
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {turn.citations.map((cit) => (
                        <CustomButton
                          key={cit.label}
                          variant="secondary"
                          size="sm"
                          onClick={() => onSelectCitation(cit)}
                        >
                          <span className="font-mono text-[12px] tabular-nums">
                            Jump to {cit.label}
                          </span>
                        </CustomButton>
                      ))}
                    </div>
                  ) : null}
                </div>
              ),
            )}

            {pendingQuestion ? (
              <>
                <div
                  className="ml-4 rounded-xl px-3.5 py-2.5"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--text-primary)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <p data-lecture-content="true" className="m-0 text-[13.5px] leading-[1.48]">
                    {pendingQuestion}
                  </p>
                </div>
                <div
                  role="status"
                  className="rounded-xl px-3.5 py-2.5 text-[13px] font-medium"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    color: 'var(--text-secondary)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  Thinking...
                </div>
              </>
            ) : null}
          </>
        )}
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
        onSubmit={handleFormSubmit}
        className="mt-3 flex items-end gap-2 pt-3"
        style={{ borderTop: '1px solid var(--border-hairline)' }}
      >
        <div className="min-w-0 flex-1">
          <CustomInput
            id={inputId}
            label="Ask a question"
            hideLabelVisually
            placeholder="Ask a question about this session..."
            value={questionInput}
            disabled={pendingQuestion !== null}
            onChange={(event) => setQuestionInput(event.target.value)}
          />
        </div>
        <CustomButton
          type="submit"
          variant="primary"
          size="sm"
          loading={pendingQuestion !== null}
          disabled={pendingQuestion !== null || questionInput.trim().length === 0}
          aria-label="Send question"
        >
          <span>Send</span>
        </CustomButton>
      </form>
    </div>
  );
}
