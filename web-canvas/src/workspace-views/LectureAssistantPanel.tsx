import { useI18n, type TranslationKey } from '../i18n';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { getQaStreamState, subscribeQaStream, type QaStreamState } from '../bridge-client';
import type { QaCitation, QaTurn } from '../bridge-client/transport';
import type { AppTheme, Lecture, NoteBlock } from '../bridge-client/types';
import { renderKatexSafe, RichInlineText } from '../living-editor';
import { renderChartSpecToSvg } from '../living-editor/visual/chartRenderer';
import { sanitizeSvg } from '../living-editor/visual/svgSanitizer';
import {
  buildMeetingDigest,
  extractVisualTitle,
  formatMeetingChatRecap,
  formatMeetingClientEmail,
  formatMeetingTaskList,
  parseFormattedAnswerSegments,
  type ParsedListTree,
  type ParsedMarkdownTable,
} from '../shared/noteFormatting';
import { hasStudyRecapContent, parseStudyRecapFromBlocks } from '../shared/noteFormatting';
import { filterPrivateNotesForExport } from '../shared/notePrivacy';
import { cn, CustomButton, CustomInput, Icon, Popover } from '../ui-primitives';
import { sanitizePlainError } from './plainErrors';
import { isStudyRecapPrompt } from './studyRecapPrompt';

const STARTER_QUESTIONS: ReadonlyArray<{ label: TranslationKey; questionValue: TranslationKey }> = [
  {
    label: 'lectureAssistantPanel.explainKeyPoints',
    questionValue: 'lectureAssistantPanel.explainTheKeyPoints',
  },
  {
    label: 'lectureAssistantPanel.checkFormulas',
    questionValue: 'lectureAssistantPanel.listAndExplainThe',
  },
  {
    label: 'lectureAssistantPanel.practiceQuestions',
    questionValue: 'lectureAssistantPanel.create3ShortPractice',
  },
  {
    label: 'lectureAssistantPanel.createVisualSummary',
    questionValue:
      'starter.visualPrompt',
  },
  {
    label: 'starter.translate',
    questionValue:
      'starter.translatePrompt',
  },
  {
    label: 'starter.concise',
    questionValue:
      'starter.concisePrompt',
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
  /** When true, the panel exposes the post-lecture study recap (issue #53). */
  studyRecapEnabled?: boolean;
  onBuildStudyRecap?: (lectureId: string) => Promise<QaTurn[]>;
  studyRecapBuilding?: boolean;
  streamState?: QaStreamState | null;
  queuedQuestion?: { id: number; text: string } | null;
  onQueuedQuestionConsumed?: () => void;
  /** The open session, so the panel can offer copies built from its notes. */
  lecture?: Lecture | null;
  /** Notes of the open session, used by the meeting copies. */
  blocks?: readonly NoteBlock[];
  className?: string;
}

function normalizeInlineLatexDelimiters(raw: string): string {
  if (!raw.includes('\\(')) return raw;
  return raw.replace(
    /(`[^`\n]+`)|\\\(((?:[^\\\n]|\\(?![()]))+)\\\)/g,
    (full, codeSpan?: string, latex?: string) => {
      if (codeSpan) return codeSpan;
      if (latex !== undefined) return `$${latex.trim()}$`;
      return full;
    },
  );
}

function readDocumentTheme(): AppTheme {
  if (
    typeof document !== 'undefined' &&
    document.documentElement.getAttribute('data-theme') === 'dark'
  ) {
    return 'dark';
  }
  return 'light';
}

function useDocumentTheme(): AppTheme {
  const [theme, setTheme] = useState<AppTheme>(readDocumentTheme);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
      setTheme(readDocumentTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  return theme;
}

function QaTableBlock({ table }: { table: ParsedMarkdownTable }) {
  return (
    <div
      className="overflow-x-auto rounded-lg"
      style={{
        border: '1px solid var(--border-hairline)',
        backgroundColor: 'var(--bg-canvas)',
      }}
    >
      <table className="w-full border-collapse text-[12.5px] leading-[1.45]">
        <thead>
          <tr
            style={{
              backgroundColor: 'var(--bg-subtle)',
              borderBottom: '1px solid var(--border-hairline)',
            }}
          >
            {table.headers.map((header, colIdx) => (
              <th
                key={colIdx}
                scope="col"
                className="px-2.5 py-1.5 font-semibold"
                style={{
                  textAlign: table.alignments[colIdx] ?? 'left',
                  color: 'var(--text-primary)',
                }}
              >
                <RichInlineText text={normalizeInlineLatexDelimiters(header)} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, rowIdx) => (
            <tr
              key={rowIdx}
              style={{
                borderTop: '1px solid var(--border-hairline)',
                backgroundColor: rowIdx % 2 === 1 ? 'var(--bg-sidebar)' : 'transparent',
              }}
            >
              {table.headers.map((_, colIdx) => (
                <td
                  key={colIdx}
                  className="px-2.5 py-1.5 align-top tabular-nums"
                  style={{
                    textAlign: table.alignments[colIdx] ?? 'left',
                    color: 'var(--text-primary)',
                  }}
                >
                  <RichInlineText text={normalizeInlineLatexDelimiters(row[colIdx] ?? '')} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function QaVisualCard({
  visualKind,
  source,
  scopeId,
  theme,
}: {
  visualKind: 'svg' | 'chart';
  source: string;
  scopeId: string;
  theme: AppTheme;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const rendered = useMemo(
    () =>
      visualKind === 'svg'
        ? sanitizeSvg(source, scopeId, theme)
        : renderChartSpecToSvg(source, scopeId, theme),
    [visualKind, source, scopeId, theme],
  );

  const title = rendered.ok ? rendered.title : extractVisualTitle(visualKind, source);
  const kindLabel = visualKind === 'chart' ? 'Chart' : 'Diagram';

  const handleCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(source)
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          setCopied(false);
          timerRef.current = null;
        }, 1600);
      })
      .catch(() => {
        // Ignore clipboard denial in restricted contexts
      });
  };

  return (
    <div
      className="overflow-hidden rounded-lg"
      style={{
        border: '1px solid var(--border-hairline)',
        backgroundColor: 'var(--bg-canvas)',
      }}
    >
      <div
        className="flex items-center justify-between gap-2 px-2.5 py-1.5"
        style={{
          backgroundColor: 'var(--bg-subtle)',
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <span
          className="inline-flex min-w-0 items-center gap-1.5 text-[12px] font-medium"
          style={{ color: 'var(--text-secondary)' }}
        >
          <Icon name={visualKind === 'chart' ? 'bar-chart' : 'sparkles'} size={14} />
          <span>{kindLabel}</span>
          {title ? (
            <span className="truncate font-normal" style={{ color: 'var(--text-primary)' }}>
              {title}
            </span>
          ) : null}
        </span>
        <CustomButton
          variant="ghost"
          size="sm"
          aria-label="Copy source"
          onClick={handleCopy}
        >
          <Icon name={copied ? 'check' : 'copy'} size={13} />
          <span>{copied ? 'Copied' : 'Copy source'}</span>
        </CustomButton>
      </div>
      {rendered.ok ? (
        <div
          data-qa-visual={visualKind}
          className="overflow-x-auto p-2.5 [&_svg]:block [&_svg]:h-auto [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: rendered.svgHtml }}
        />
      ) : (
        <div className="flex flex-col gap-1.5 p-2.5">
          <p className="m-0 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            Could not preview this visual.
          </p>
          <pre
            className="m-0 overflow-x-auto rounded p-2 font-mono text-[11.5px] leading-[1.45]"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-primary)',
            }}
          >
            <code>{source}</code>
          </pre>
        </div>
      )}
    </div>
  );
}

function QaListTree({ tree, depth = 0 }: { tree: ParsedListTree; depth?: number }) {
  const listStyleType =
    tree.kind === 'bullet'
      ? depth === 0
        ? 'disc'
        : depth === 1
          ? 'circle'
          : 'square'
      : depth === 0
        ? 'decimal'
        : depth === 1
          ? 'lower-alpha'
          : 'lower-roman';

  const listClass =
    depth === 0 ? 'm-0 flex flex-col gap-1 pl-4' : 'm-0 mt-1 flex flex-col gap-0.5 pl-4';

  const listStyle = {
    color: 'var(--text-primary)',
    listStyleType,
  } as const;

  const content = tree.items.map((item, itemIdx) => (
    <li key={itemIdx}>
      <RichInlineText text={normalizeInlineLatexDelimiters(item.text)} />
      {item.children.map((child, childIdx) => (
        <QaListTree key={childIdx} tree={child} depth={depth + 1} />
      ))}
    </li>
  ));

  if (tree.kind === 'numbered') {
    const startAttr =
      tree.explicitStart !== null && tree.explicitStart > 1 ? tree.explicitStart : undefined;
    return (
      <ol start={startAttr} className={listClass} style={listStyle}>
        {content}
      </ol>
    );
  }

  return (
    <ul className={listClass} style={listStyle}>
      {content}
    </ul>
  );
}

function FormattedAnswerBody({
  answerMd,
  scopePrefix,
  theme,
}: {
  answerMd: string;
  scopePrefix: string;
  theme: AppTheme;
}) {
  const segments = useMemo(() => parseFormattedAnswerSegments(answerMd), [answerMd]);

  return (
    <div
      data-lecture-content="true"
      className="flex flex-col gap-2 text-[13.5px] leading-[1.55] [&_code]:rounded [&_code]:bg-[var(--bg-subtle)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px] [&_pre_code]:bg-transparent [&_pre_code]:p-0"
    >
      {segments.map((seg, idx) => {
        switch (seg.kind) {
          case 'heading': {
            const text = normalizeInlineLatexDelimiters(seg.rawText ?? '');
            return seg.level === 2 ? (
              <h3
                key={idx}
                className="m-0 pt-1 text-[14px] font-semibold leading-[1.35]"
                style={{ color: 'var(--text-primary)' }}
              >
                <RichInlineText text={text} />
              </h3>
            ) : (
              <h4
                key={idx}
                className="m-0 pt-0.5 text-[13.5px] font-semibold leading-[1.35]"
                style={{ color: 'var(--text-primary)' }}
              >
                <RichInlineText text={text} />
              </h4>
            );
          }
          case 'paragraph':
            return (
              <p key={idx} className="m-0" style={{ color: 'var(--text-primary)' }}>
                <RichInlineText text={normalizeInlineLatexDelimiters(seg.rawText ?? '')} />
              </p>
            );
          case 'bullets': {
            const tree: ParsedListTree = seg.tree ?? {
              kind: 'bullet',
              explicitStart: null,
              items: (seg.rawItems ?? []).map((text) => ({ text, children: [] })),
            };
            return <QaListTree key={idx} tree={tree} />;
          }
          case 'numbered': {
            const tree: ParsedListTree = seg.tree ?? {
              kind: 'numbered',
              explicitStart: null,
              items: (seg.rawItems ?? []).map((text) => ({ text, children: [] })),
            };
            return <QaListTree key={idx} tree={tree} />;
          }
          case 'divider':
            return (
              <hr
                key={idx}
                className="my-1 border-0 border-t"
                style={{ borderColor: 'var(--border-hairline)' }}
              />
            );
          case 'table':
            return <QaTableBlock key={idx} table={seg.table} />;
          case 'visual':
            return (
              <QaVisualCard
                key={idx}
                visualKind={seg.visualKind}
                source={seg.source}
                scopeId={`${scopePrefix}_${idx}`}
                theme={theme}
              />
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

/**
 * One-tap copies of a finished session. Each button builds its text from the
 * notes at the moment it is pressed, so it always reflects the latest edits.
 */
function MeetingQuickCopies({
  lecture,
  blocks,
}: {
  lecture: Lecture | null;
  blocks: readonly NoteBlock[];
}) {
  const [copiedKind, setCopiedKind] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  const copies = useMemo(
    () => {
      // Private notes must never leave the device through a copy action.
      const shareableBlocks = filterPrivateNotesForExport(lecture?.id, [...blocks]);
      return [
        { kind: 'chat', label: 'Copy recap for chat', build: () => formatMeetingChatRecap(lecture ?? undefined, shareableBlocks) },
        { kind: 'email', label: 'Copy client email', build: () => formatMeetingClientEmail(lecture ?? undefined, shareableBlocks) },
        { kind: 'tasks', label: 'Copy task list', build: () => formatMeetingTaskList(lecture ?? undefined, shareableBlocks) },
      ];
    },
    [lecture, blocks],
  );

  const hasNotes = blocks.some((block) => block.status !== 'retracted');
  // These copies are meeting-shaped: they say "Đã chốt", "Việc cần làm", and
  // "client email". Offering them on a lecture would be confusing, so they only
  // appear when the note is actually a meeting note.
  const isMeeting = useMemo(() => buildMeetingDigest(blocks).isMeeting, [blocks]);

  const handleCopy = (kind: string, build: () => string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    const text = build();
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedKind(kind);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          setCopiedKind(null);
          timerRef.current = null;
        }, 1600);
      })
      .catch(() => {
        // Clipboard access can be refused; nothing to report here.
      });
  };

  if (!hasNotes || !isMeeting) return null;

  return (
    <div className="flex flex-col gap-1" data-testid="meeting-quick-copies">
      <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
        Copy the session
      </span>
      {copies.map((copy) => (
        <CustomButton
          key={copy.kind}
          variant="ghost"
          size="sm"
          aria-label={copy.label}
          onClick={() => handleCopy(copy.kind, copy.build)}
          pillClassName="justify-start"
        >
          <Icon name={copiedKind === copy.kind ? 'check' : 'copy'} size={13} />
          <span>{copiedKind === copy.kind ? 'Copied' : copy.label}</span>
        </CustomButton>
      ))}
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
  streamState,
  queuedQuestion = null,
  onQueuedQuestionConsumed,
  lecture = null,
  blocks = [],
  studyRecapEnabled = false,
  onBuildStudyRecap,
  studyRecapBuilding = false,
  className,
}: LectureAssistantPanelProps) {
  const { t } = useI18n();
  const inputId = useId();
  const panelScopeId = useId();
  const theme = useDocumentTheme();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastConsumedQueuedIdRef = useRef<number | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsRef = useRef<HTMLSpanElement | null>(null);
  const [questionInput, setQuestionInput] = useState('');
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [liveStreamState, setLiveStreamState] = useState<QaStreamState | null>(() => {
    const current = getQaStreamState();
    return current && current.lectureId === lectureId ? current : null;
  });

  useEffect(() => {
    setErrorText(null);
    setPendingQuestion(null);
    setQuestionInput('');
  }, [lectureId]);

  useEffect(() => {
    const current = getQaStreamState();
    setLiveStreamState(current && current.lectureId === lectureId ? current : null);
    return subscribeQaStream((next) => {
      setLiveStreamState(next && next.lectureId === lectureId ? next : null);
    });
  }, [lectureId]);

  const activeStream =
    streamState !== undefined
      ? streamState && streamState.lectureId === lectureId
        ? streamState
        : null
      : liveStreamState;

  // The recap token is an internal trigger; hide it from the visible chat so the
  // student only sees the recap itself, never a machine string. Every count and
  // scroll decision below reads from this list, not the raw one.
  const visibleTurns = useMemo(
    () => turns.filter((turn) => !(turn.role === 'user' && isStudyRecapPrompt(turn.contentMd))),
    [turns],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = visibleTurns.length > 0 || pendingQuestion !== null ? el.scrollHeight : 0;
    }
  }, [visibleTurns.length, pendingQuestion, activeStream?.phase, activeStream?.text.length]);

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

  useEffect(() => {
    if (!queuedQuestion) return;
    if (queuedQuestion.id === lastConsumedQueuedIdRef.current) return;
    if (pendingQuestion !== null) return;
    const trimmed = queuedQuestion.text.trim();
    lastConsumedQueuedIdRef.current = queuedQuestion.id;
    onQueuedQuestionConsumed?.();
    if (!trimmed) return;
    void submitQuestion(trimmed);
  }, [queuedQuestion, pendingQuestion, lectureId, onQueuedQuestionConsumed]);

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submitQuestion(questionInput);
  };

  const hasMessages = visibleTurns.length > 0 || pendingQuestion !== null;

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
      {visibleTurns.length > 0 ? (
        <div className="mb-2 flex items-center justify-between gap-2">
          <span
            className="text-[12px] font-medium tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {visibleTurns.length} {visibleTurns.length === 1 ? 'message' : 'messages'}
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

      <div ref={scrollRef} className="kl-scroll-subtle flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
        {!hasMessages ? (
          <div className="flex flex-col gap-3 py-1">
            <div>
              <h3
                className="m-0 text-[14px] font-semibold leading-[1.35]"
                style={{ color: 'var(--text-primary)' }}
              >
                {t('lectureAssistantPanel.askAnythingAboutThis')}
              </h3>
              <p
                className="m-0 mt-1 text-[13px] leading-[1.48]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {isCapturing
                  ? 'Recording continues uninterrupted while you ask.'
                  : t('lectureAssistantPanel.askQuestionsTranslateRewrite')}
              </p>
            </div>

            <div className="flex flex-col gap-1">
              {STARTER_QUESTIONS.map((starter) => (
                <CustomButton
                  key={starter.label}
                  variant="secondary"
                  visualSize="sm"
                  className="-my-0.5 w-full"
                  pillClassName="w-full justify-start text-left"
                  onClick={() => {
                    void submitQuestion(t(starter.questionValue));
                  }}
                >
                  <span>{t(starter.label)}</span>
                </CustomButton>
              ))}
            </div>

            <MeetingQuickCopies lecture={lecture} blocks={blocks} />
          </div>
        ) : (
          <>
            {visibleTurns.map((turn) =>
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
                  <FormattedAnswerBody
                    answerMd={turn.contentMd}
                    scopePrefix={`${panelScopeId}_${turn.id}`}
                    theme={theme}
                  />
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
                {activeStream?.phase === 'content' && activeStream.text.trim().length > 0 ? (
                  <div
                    role="status"
                    aria-live="polite"
                    className="rounded-xl px-3.5 py-3"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      color: 'var(--text-primary)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <FormattedAnswerBody
                      answerMd={activeStream.text}
                      scopePrefix={`${panelScopeId}_stream`}
                      theme={theme}
                    />
                  </div>
                ) : (
                  <div
                    role="status"
                    aria-live="polite"
                    className="rounded-xl px-3.5 py-2.5 text-[13px] font-medium"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      color: 'var(--text-secondary)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    {activeStream?.phase === 'updating_notes' ? 'Updating notes...' : 'Thinking...'}
                  </div>
                )}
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
        className="mt-3 flex items-end gap-1 pt-3"
        style={{ borderTop: '1px solid var(--border-hairline)' }}
      >
        {studyRecapEnabled && lecture?.status === 'COMPLETED' && onBuildStudyRecap ? (
          <>
            <span ref={actionsRef} className="inline-flex shrink-0">
              <button
                type="button"
                aria-label={t('assistantActions.open')}
                aria-haspopup="dialog"
                aria-expanded={actionsOpen}
                aria-busy={studyRecapBuilding ? 'true' : undefined}
                disabled={studyRecapBuilding}
                onClick={() => setActionsOpen((open) => !open)}
                className="inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent p-0 text-[var(--text-secondary)] transition-colors duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Icon name="plus" size={16} />
              </button>
            </span>
            <Popover
              open={actionsOpen}
              onClose={() => setActionsOpen(false)}
              anchorRef={actionsRef}
              ariaLabel={t('assistantActions.open')}
              align="start"
              placement="top"
              className="p-1.5"
            >
              <button
                type="button"
                className="inline-flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-3 text-left text-[13px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                onClick={() => {
                  setActionsOpen(false);
                  void onBuildStudyRecap(lecture.id).catch(() => undefined);
                }}
              >
                <Icon name="sparkles" size={14} />
                <span>
                  {hasStudyRecapContent(parseStudyRecapFromBlocks(blocks))
                    ? t('assistantActions.rebuildRecap')
                    : t('assistantActions.buildRecap')}
                </span>
              </button>
            </Popover>
          </>
        ) : null}
        <div className="min-w-0 flex-1">
          <CustomInput
            id={inputId}
            label={t('lectureAssistantPanel.askAQuestion')}
            hideLabelVisually
            placeholder={t('lectureAssistantPanel.askAQuestionAbout')}
            className="px-2 text-[11.5px]"
            value={questionInput}
            disabled={pendingQuestion !== null}
            onChange={(event) => setQuestionInput(event.target.value)}
          />
        </div>
        <CustomButton
          type="submit"
          variant="primary"
          visualSize="sm"
          pillClassName="px-2.5 text-[12px]"
          loading={pendingQuestion !== null}
          disabled={pendingQuestion !== null || questionInput.trim().length === 0}
          aria-label="Send question"
        >
          <span>{t('lectureAssistantPanel.send')}</span>
        </CustomButton>
      </form>
    </div>
  );
}
