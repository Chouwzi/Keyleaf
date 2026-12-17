import { useI18n } from '../i18n';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { getQaStreamState, subscribeQaStream, type QaStreamState } from '../bridge-client';
import type { QaCitation, QaTurn } from '../bridge-client/transport';
import type { AppTheme, Lecture, NoteBlock } from '../bridge-client/types';
import { renderKatexSafe, RichInlineText } from '../living-editor';
import { renderChartSpecToSvg } from '../living-editor/visual/chartRenderer';
import { sanitizeSvg } from '../living-editor/visual/svgSanitizer';
import { useAskSuggestions } from '../shared/askSuggestionsStore';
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
import {
  hasStudyRecapContent,
  isStudyRecapPrompt,
  parseStudyRecapFromBlocks,
} from '../shared/noteFormatting';
import {
  parsePrivateNoteSettings,
  privateBlockIds,
  readPrivateNoteSnapshot,
} from '../shared/notePrivacy';
import { cn, CustomButton, CustomInput, Icon, Popover, Tooltip } from '../ui-primitives';
import { usePrivateNotes } from './NotePrivacyControls';
import { sanitizePlainError } from './plainErrors';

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
  autoFocusInput?: boolean;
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

function QaCodeBlock({
  code,
  language,
  showCopy,
}: {
  code: string;
  language: string;
  showCopy: boolean;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(code)
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          setCopied(false);
          timerRef.current = null;
        }, 1500);
      })
      .catch(() => {});
  };

  if (!showCopy) {
    return (
      <pre
        className="m-0 overflow-x-auto rounded-lg p-2.5 font-mono text-[12px] leading-[1.45]"
        style={{
          backgroundColor: 'var(--bg-subtle)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <code>{code}</code>
      </pre>
    );
  }

  return (
    <div
      className="overflow-hidden rounded-[12px]"
      style={{
        backgroundColor: 'var(--bg-subtle)',
        border: '1px solid var(--border-hairline)',
      }}
    >
      <div
        className="flex h-[36px] items-center justify-between gap-2 px-3"
        style={{ borderBottom: '1px solid var(--border-hairline)' }}
      >
        <span
          className="truncate font-mono text-[11.5px] font-medium"
          style={{ color: 'var(--text-secondary)' }}
        >
          {language.trim() || 'code'}
        </span>
        <button
          type="button"
          data-testid="ai-chat-code-copy"
          aria-label={copied ? t('aiChat.copied') : t('aiChat.copyCode')}
          onClick={handleCopy}
          className="kl-hit-target-btn group -mr-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent px-2"
          style={{ touchAction: 'manipulation' }}
        >
          <span
            className="inline-flex h-[26px] items-center gap-1 rounded-[7px] px-2 text-[11.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
            style={{ color: copied ? 'var(--success-text)' : 'var(--text-secondary)' }}
          >
            <Icon name={copied ? 'check' : 'copy'} size={12} />
            <span>{copied ? t('aiChat.copied') : t('aiChat.copyCode')}</span>
          </span>
        </button>
      </div>
      <pre
        className="m-0 overflow-x-auto p-3 font-mono text-[13px] leading-[1.5]"
        style={{ color: 'var(--text-primary)' }}
      >
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function FormattedAnswerBody({
  answerMd,
  scopePrefix,
  theme,
  editorial = false,
  showCodeCopy = false,
}: {
  answerMd: string;
  scopePrefix: string;
  theme: AppTheme;
  editorial?: boolean;
  showCodeCopy?: boolean;
}) {
  const segments = useMemo(() => parseFormattedAnswerSegments(answerMd), [answerMd]);

  return (
    <div
      data-lecture-content="true"
      className={
        editorial
          ? 'flex flex-col gap-3 text-[15px] leading-[1.65] [&_code]:rounded [&_code]:bg-[var(--bg-subtle)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[13px] [&_pre_code]:bg-transparent [&_pre_code]:p-0'
          : 'flex flex-col gap-2 text-[13.5px] leading-[1.55] [&_code]:rounded [&_code]:bg-[var(--bg-subtle)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px] [&_pre_code]:bg-transparent [&_pre_code]:p-0'
      }
    >
      {segments.map((seg, idx) => {
        switch (seg.kind) {
          case 'heading': {
            const text = normalizeInlineLatexDelimiters(seg.rawText ?? '');
            return seg.level === 2 ? (
              <h3
                key={idx}
                className={
                  editorial
                    ? 'm-0 pt-2 text-[17px] font-semibold leading-[1.35] tracking-[-0.012em]'
                    : 'm-0 pt-1 text-[14px] font-semibold leading-[1.35]'
                }
                style={{ color: 'var(--text-primary)' }}
              >
                <RichInlineText text={text} />
              </h3>
            ) : (
              <h4
                key={idx}
                className={
                  editorial
                    ? 'm-0 pt-1 text-[15.5px] font-semibold leading-[1.38] tracking-[-0.008em]'
                    : 'm-0 pt-0.5 text-[13.5px] font-semibold leading-[1.35]'
                }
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
              <QaCodeBlock
                key={idx}
                code={seg.code}
                language={seg.language}
                showCopy={showCodeCopy}
              />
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
 * The copies only make sense for a meeting note — on a lecture they would
 * hand the reader an empty client email — so the whole block is gated on the
 * digest actually finding meeting content.
 */
function MeetingQuickCopies({
  lectureId,
  lecture,
  blocks,
}: {
  lectureId: string;
  lecture: Lecture | null;
  blocks: readonly NoteBlock[];
}) {
  const { t } = useI18n();
  const [copiedKind, setCopiedKind] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGenerationRef = useRef(0);
  const effectiveLectureId = lecture?.id ?? lectureId;
  // Private Notes arrive from a separate store, so these copies must re-run the
  // same check `ExportShareModal` uses before anything reaches the clipboard.
  // `unavailable` means the privacy store could not be read: fail closed and
  // refuse to copy rather than risk handing out a note the reader locked.
  const { ids: privateIds, unavailable: privacyUnavailable } = usePrivateNotes(
    effectiveLectureId,
    blocks,
  );

  useEffect(
    () => () => {
      copyGenerationRef.current += 1;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  // A "Copied" badge must not follow the reader into the next session.
  useEffect(() => {
    copyGenerationRef.current += 1;
    setCopiedKind(null);
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    return () => {
      copyGenerationRef.current += 1;
    };
  }, [effectiveLectureId]);

  // The digest drives both the copy buttons and this gate, so it is computed
  // from the private-filtered blocks: a note whose only meeting content is
  // private must not advertise a copy bar that would hand out an empty recap.
  const isMeeting = useMemo(
    () => buildMeetingDigest(blocks, privateIds).isMeeting,
    [blocks, privateIds],
  );

  const copies = useMemo(
    () => [
      {
        kind: 'chat',
        short: t('meetingCopies.chatShort'),
        label: t('meetingCopies.chatLabel'),
        build: (excluded: ReadonlySet<string>) =>
          formatMeetingChatRecap(lecture ?? undefined, blocks, excluded),
      },
      {
        kind: 'email',
        short: t('meetingCopies.emailShort'),
        label: t('meetingCopies.emailLabel'),
        build: (excluded: ReadonlySet<string>) =>
          formatMeetingClientEmail(lecture ?? undefined, blocks, excluded),
      },
      {
        kind: 'tasks',
        short: t('meetingCopies.tasksShort'),
        label: t('meetingCopies.tasksLabel'),
        build: (excluded: ReadonlySet<string>) =>
          formatMeetingTaskList(lecture ?? undefined, blocks, excluded),
      },
    ],
    [lecture, blocks, t],
  );

  const handleCopy = (kind: string, build: (excluded: ReadonlySet<string>) => string) => {
    if (privacyUnavailable) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    // Re-read private note state right at press time so a same-tick privacy
    // change before React re-renders can never leak into the clipboard.
    let freshPrivateIds: ReadonlySet<string>;
    try {
      const { marked, publicIds } = parsePrivateNoteSettings(
        readPrivateNoteSnapshot(effectiveLectureId),
      );
      freshPrivateIds = privateBlockIds(blocks, marked, publicIds);
    } catch {
      return;
    }
    if (!buildMeetingDigest(blocks, freshPrivateIds).isMeeting) return;
    const text = build(freshPrivateIds);
    const generation = copyGenerationRef.current;
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        if (generation !== copyGenerationRef.current) return;
        setCopiedKind(kind);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          if (generation !== copyGenerationRef.current) return;
          setCopiedKind(null);
          timerRef.current = null;
        }, 1600);
      })
      .catch(() => {
        // Clipboard access can be refused; nothing to report here.
      });
  };

  // An unreadable privacy store reports every block as private, so `isMeeting`
  // would be false and the bar would vanish with no explanation. Keep it
  // visible in that one case (disabled) so the reader learns why copying is off.
  if (!isMeeting && !privacyUnavailable) return null;

  return (
    <div
      className="mt-2 flex shrink-0 flex-col gap-1.5 pt-2.5"
      // A divider keeps the scrolled messages from running into the label with
      // no gap at all, which is what a bare stack of buttons looked like.
      style={{ borderTop: '1px solid var(--border-hairline)' }}
      data-testid="meeting-quick-copies"
    >
      <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
        {t('meetingCopies.title')}
      </span>
      <span role="status" aria-live="polite" className="sr-only">
        {copiedKind ? t('meetingCopies.copiedStatus', { kind: copiedKind }) : ''}
      </span>
      {privacyUnavailable ? (
        <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
          {t('meetingCopies.privacyUnavailable')}
        </span>
      ) : null}
      {/* One row, not a column: three stacked buttons took 162px away from the
          transcript on a 1280x800 dialog and squeezed the reading area to 172px. */}
      <div className="grid grid-cols-3 gap-1">
        {copies.map((copy) => (
          <CustomButton
            key={copy.kind}
            variant="ghost"
            visualSize="sm"
            disabled={privacyUnavailable}
            aria-label={
              copiedKind === copy.kind
                ? `${copy.label} - ${t('meetingCopies.copied')}`
                : copy.label
            }
            onClick={() => handleCopy(copy.kind, copy.build)}
            pillClassName="w-full justify-center gap-1 whitespace-nowrap px-1.5"
          >
            <Icon name={copiedKind === copy.kind ? 'check' : 'copy'} size={13} />
            <span className="truncate">
              {copiedKind === copy.kind ? t('meetingCopies.copied') : copy.short}
            </span>
          </CustomButton>
        ))}
      </div>
    </div>
  );
}

export function LectureAssistantPanel({
  lectureId,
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
  autoFocusInput = false,
  className,
}: LectureAssistantPanelProps) {
  const { t } = useI18n();
  const inputId = useId();
  const panelScopeId = useId();
  const theme = useDocumentTheme();
  const dynamicSuggestions = useAskSuggestions(lectureId);
  const inputRef = useRef<HTMLInputElement | null>(null);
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
    if (!autoFocusInput) return;
    const timer = setTimeout(() => {
      inputRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => clearTimeout(timer);
  }, [autoFocusInput, lectureId]);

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

      <div
        ref={scrollRef}
        data-testid="ask-messages-pane"
        className="kl-scroll-subtle flex min-h-[min(180px,calc(var(--vn-viewport-height,100dvh)-220px))] flex-1 flex-col gap-3 overflow-y-auto pr-1"
      >
        {!hasMessages ? (
          dynamicSuggestions.length > 0 ? (
            <div className="flex flex-col gap-1.5 py-1">
              <span
                className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                style={{ color: 'var(--text-muted)' }}
              >
                {t('lectureAssistantPanel.suggested')}
              </span>
              {dynamicSuggestions.map((question) => (
                <button
                  key={question}
                  type="button"
                  data-testid="ask-dynamic-suggestion"
                  onClick={() => {
                    void submitQuestion(question);
                  }}
                  className="flex min-h-[44px] w-full cursor-pointer items-center rounded-[10px] px-3 py-2 text-left text-[13px] font-medium leading-[1.38] transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-hairline)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <span>{question}</span>
                </button>
              ))}
            </div>
          ) : null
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
                            ? t('lectureAssistantPanel.restored')
                            : turn.appliedEdit.summary}
                        </span>
                      </span>
                      {!turn.appliedEdit.undone && onUndoEdit ? (
                        <CustomButton
                          variant="secondary"
                          size="sm"
                          data-testid="qa-undo-edit-btn"
                          onClick={() => onUndoEdit(lectureId, turn.appliedEdit!.actionId)}
                        >
                          <span>{t('lectureAssistantPanel.undo')}</span>
                        </CustomButton>
                      ) : null}
                    </div>
                  ) : null}
                  {turn.citations && turn.citations.length > 0 && onSelectCitation ? (
                    <div className="mt-2.5 flex min-w-0 max-w-full flex-wrap gap-2">
                      {turn.citations.map((cit) => {
                        const jumpBtn = (
                          <CustomButton
                            key={cit.label}
                            variant="secondary"
                            size="sm"
                            className="min-w-0 max-w-full"
                            pillClassName="min-w-0 max-w-full overflow-hidden"
                            onClick={() => onSelectCitation(cit)}
                          >
                            <span className="block min-w-0 max-w-full truncate font-mono text-[12px] tabular-nums">
                              Jump to {cit.label}
                            </span>
                          </CustomButton>
                        );
                        return cit.label.length > 26 ? (
                          <Tooltip
                            key={cit.label}
                            content={cit.label}
                            placement="top"
                            wrapperClassName="min-w-0 max-w-full"
                          >
                            {jumpBtn}
                          </Tooltip>
                        ) : (
                          jumpBtn
                        );
                      })}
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

      {/* Outside the scroll area: the copies stay reachable after the reader
          has scrolled through the whole transcript. */}
      <MeetingQuickCopies lectureId={lectureId} lecture={lecture} blocks={blocks} />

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
        className="mt-3 flex items-stretch gap-1.5 pt-3"
        style={{ borderTop: '1px solid var(--border-hairline)' }}
      >
        {studyRecapEnabled && lecture?.status === 'COMPLETED' && onBuildStudyRecap ? (
          <>
            <span ref={actionsRef} className="inline-flex shrink-0 items-center">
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
                className="inline-flex min-h-[44px] w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-3 text-left text-[13px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
            ref={inputRef}
            id={inputId}
            label={t('lectureAssistantPanel.askAQuestion')}
            hideLabelVisually
            placeholder={t('lectureAssistantPanel.askAQuestionAbout')}
            className="px-2.5 text-[16px] lg:text-[13.5px]"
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
          aria-label={t('lectureAssistantPanel.sendQuestion')}
          className="aspect-square min-h-[44px] min-w-[44px] self-stretch !rounded-[9px] !px-0"
        >
          <Icon name="arrow-up" size={18} strokeWidth={2} />
        </CustomButton>
      </form>
    </div>
  );
}
