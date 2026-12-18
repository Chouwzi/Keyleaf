import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  LIBRARY_QA_SCOPE_ID,
  type AppTheme,
  type Course,
  type CourseQaBridge,
  type CourseQaCitation,
  type CourseQaStreamState,
  type CourseQaTurn,
} from '../bridge-client';
import { useI18n } from '../i18n';
import { CustomButton, CustomInput, Icon, Tooltip } from '../ui-primitives';
import { getFocusableElements, trapTabKey, useFocusRestore } from '../ui-primitives/focusTrap';
import { FormattedAnswerBody } from './LectureAssistantPanel';
import { sanitizePlainError } from './plainErrors';
import { useRightPaneResize } from './useRightPaneResize';

export const ASK_SIDEBAR_WIDTH_STORAGE_KEY = 'keyleaf_ask_sidebar_width_v1';
const ASK_SIDEBAR_MIN_WIDTH = 340;
const ASK_SIDEBAR_MAX_WIDTH = 680;
const ASK_SIDEBAR_DEFAULT_WIDTH = 392;

function resolveAskSidebarDefaultWidth(): number {
  return ASK_SIDEBAR_DEFAULT_WIDTH;
}

function resolveAskSidebarMaxWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return ASK_SIDEBAR_MAX_WIDTH;
  const maxByFraction = Math.floor(viewportWidth * 0.52);
  const maxLeavingMain = viewportWidth - 260 - 340;
  return Math.min(ASK_SIDEBAR_MAX_WIDTH, Math.max(ASK_SIDEBAR_MIN_WIDTH, Math.min(maxByFraction, maxLeavingMain)));
}

export interface CourseAskSheetProps {
  open: boolean;
  isCompact: boolean;
  theme: AppTheme;
  course: Course;
  lectureCount: number;
  courseQa: CourseQaBridge;
  initialQuestion?: { id: number; text: string } | null;
  onInitialQuestionConsumed?: () => void;
  onClose: () => void;
  onSelectCitation: (citation: CourseQaCitation) => void;
  onExpandToFullChat?: (turns: readonly CourseQaTurn[]) => void;
}

const DISMISS_SWIPE_THRESHOLD_PX = 76;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Apple HIG Course-Wide / All-Courses Ask AI Inspector.
 * Desktop (>=960px): non-modal docked 392px right inspector sidebar (zero scrim/blur; main feed stays live).
 * Mobile (<960px): keyboard-aware Apple bottom sheet with grabber and swipe-down dismiss.
 */
export function CourseAskSheet({
  open,
  isCompact,
  theme,
  course,
  lectureCount,
  courseQa,
  initialQuestion = null,
  onInitialQuestionConsumed,
  onClose,
  onSelectCitation,
  onExpandToFullChat,
}: CourseAskSheetProps) {
  const { t } = useI18n();
  const titleId = useId();
  const inputId = useId();
  const scopeId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{ pointerId: number; startY: number; offsetY: number } | null>(null);
  const desktopTriggerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const consumedInitialIdRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onInitialQuestionConsumedRef = useRef(onInitialQuestionConsumed);
  onInitialQuestionConsumedRef.current = onInitialQuestionConsumed;

  const [turns, setTurns] = useState<readonly CourseQaTurn[]>(() =>
    courseQa.getCourseQaTurns(course.id),
  );
  const [questionInput, setQuestionInput] = useState('');
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const pendingQuestionRef = useRef<string | null>(null);
  const [streamState, setStreamState] = useState<CourseQaStreamState | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const activeCourseIdRef = useRef(course.id);
  activeCourseIdRef.current = course.id;
  const prevScopeRef = useRef<{ courseId: string; courseQa: CourseQaBridge }>({
    courseId: course.id,
    courseQa,
  });

  const askResize = useRightPaneResize({
    enabled: open && !isCompact,
    storageKey: ASK_SIDEBAR_WIDTH_STORAGE_KEY,
    minWidth: ASK_SIDEBAR_MIN_WIDTH,
    maxWidth: ASK_SIDEBAR_MAX_WIDTH,
    resolveDefaultWidth: resolveAskSidebarDefaultWidth,
    resolveMaxWidth: resolveAskSidebarMaxWidth,
  });

  const isLibraryScope = course.id === LIBRARY_QA_SCOPE_ID;

  // Guardrail S1: unconditional focus restore applies ONLY to Mobile modal Bottom Sheet.
  useFocusRestore(open && isCompact);

  // Capture trigger focus on closed -> open transition (for Desktop scoped Escape) & re-sync turns (S1).
  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      desktopTriggerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setTurns(courseQa.getCourseQaTurns(course.id));
    }
    wasOpenRef.current = open;
  }, [open, course.id, courseQa]);

  // Only reset thread state when the active scope or QA bridge actually changes (never on StrictMode mount).
  useEffect(() => {
    if (
      prevScopeRef.current.courseId === course.id &&
      prevScopeRef.current.courseQa === courseQa
    ) {
      return;
    }
    prevScopeRef.current = { courseId: course.id, courseQa };
    requestSeqRef.current += 1;
    pendingQuestionRef.current = null;
    setTurns(courseQa.getCourseQaTurns(course.id));
    setPendingQuestion(null);
    setStreamState(null);
    setErrorText(null);
    setQuestionInput('');
  }, [course.id, courseQa]);

  useEffect(() => {
    if (!open || !courseQa.subscribeCourseQaStream) return;
    return courseQa.subscribeCourseQaStream((next) => {
      if (!next || next.courseId !== activeCourseIdRef.current) {
        setStreamState(null);
      } else {
        setStreamState(next);
      }
    });
  }, [courseQa, open]);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (panel) {
      panel.style.transform = '';
      panel.style.transition = '';
    }
    const focusComposer = () => {
      if (inputRef.current) {
        inputRef.current.focus();
      } else if (panel) {
        (getFocusableElements(panel)[0] ?? panel).focus();
      }
    };
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(focusComposer) : null;
    if (raf === null) {
      focusComposer();
    }
    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [open, course.id]);

  // Keyboard handling: full modal trap on Mobile; scoped Escape-only on Desktop non-modal inspector (S1).
  useEffect(() => {
    if (!open) return;

    if (isCompact) {
      const isTopmostModal = () => {
        if (!panelRef.current) return false;
        const modals = document.querySelectorAll(
          '[role="alertdialog"], [role="dialog"][aria-modal="true"]',
        );
        return modals.length === 0 || modals[modals.length - 1] === panelRef.current;
      };

      const handleCaptureKeyDown = (event: KeyboardEvent) => {
        if (!isTopmostModal()) return;
        if (event.key === 'Escape') {
          if (document.querySelector('[data-vn-floating="true"], [role="listbox"]')) return;
          event.preventDefault();
          event.stopPropagation();
          onCloseRef.current();
        }
      };

      const handleBubbleKeyDown = (event: KeyboardEvent) => {
        if (!isTopmostModal()) return;
        if (event.key === 'Tab' && panelRef.current) {
          trapTabKey(event, panelRef.current);
          event.stopPropagation();
          event.stopImmediatePropagation();
        }
      };

      window.addEventListener('keydown', handleCaptureKeyDown, true);
      window.addEventListener('keydown', handleBubbleKeyDown);
      return () => {
        window.removeEventListener('keydown', handleCaptureKeyDown, true);
        window.removeEventListener('keydown', handleBubbleKeyDown);
      };
    }

    const handleDesktopEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (
        document.querySelector(
          '[role="alertdialog"], [role="dialog"][aria-modal="true"], [data-vn-floating="true"], [role="listbox"]',
        )
      ) {
        return;
      }
      const panel = panelRef.current;
      const active = document.activeElement;
      if (panel && active && active !== document.body && !panel.contains(active)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const trigger = desktopTriggerRef.current;
      desktopTriggerRef.current = null;
      onCloseRef.current();
      if (trigger && trigger.isConnected) {
        trigger.focus();
      }
    };

    window.addEventListener('keydown', handleDesktopEscape, true);
    return () => {
      window.removeEventListener('keydown', handleDesktopEscape, true);
    };
  }, [open, isCompact]);

  useEffect(() => {
    if (!open || !scrollRef.current) return;
    const scroller = scrollRef.current;
    scroller.scrollTop = scroller.scrollHeight;
    if (typeof requestAnimationFrame === 'function') {
      const raf = requestAnimationFrame(() => {
        if (scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      });
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [open, turns.length, pendingQuestion, streamState?.text]);

  const submitQuestion = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed || pendingQuestionRef.current !== null) return;
      const targetCourseId = course.id;
      const reqSeq = ++requestSeqRef.current;

      pendingQuestionRef.current = trimmed;
      setErrorText(null);
      setPendingQuestion(trimmed);
      setQuestionInput('');

      try {
        const result = await courseQa.askCourseQuestion(targetCourseId, trimmed);
        if (requestSeqRef.current !== reqSeq || activeCourseIdRef.current !== targetCourseId) {
          return;
        }
        setTurns(result.turns);
      } catch (err) {
        if (requestSeqRef.current !== reqSeq || activeCourseIdRef.current !== targetCourseId) {
          return;
        }
        const fallback = t('courseAsk.errorFallback');
        const rawMessage = err instanceof Error ? err.message : fallback;
        setErrorText(sanitizePlainError(rawMessage, fallback));
        setQuestionInput(trimmed);
      } finally {
        if (requestSeqRef.current === reqSeq && activeCourseIdRef.current === targetCourseId) {
          pendingQuestionRef.current = null;
          setPendingQuestion(null);
          setStreamState(null);
        }
      }
    },
    [course.id, courseQa, t],
  );

  // Automatically submit queued initialQuestion from HomeAskPill once when opened.
  useEffect(() => {
    if (!open || !initialQuestion) return;
    if (consumedInitialIdRef.current === initialQuestion.id) return;
    consumedInitialIdRef.current = initialQuestion.id;
    onInitialQuestionConsumedRef.current?.();
    void submitQuestion(initialQuestion.text);
  }, [open, initialQuestion, submitQuestion]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submitQuestion(questionInput);
  };

  const handleClearChat = () => {
    requestSeqRef.current += 1;
    pendingQuestionRef.current = null;
    courseQa.clearCourseQa(course.id);
    setTurns([]);
    setPendingQuestion(null);
    setStreamState(null);
    setErrorText(null);
    inputRef.current?.focus();
  };

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isCompact) return;
    if ((event.target as Element | null)?.closest('button')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    dragStateRef.current = { pointerId: event.pointerId, startY: event.clientY, offsetY: 0 };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic capture failures
    }
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    const panel = panelRef.current;
    if (!drag || !panel || event.pointerId !== drag.pointerId) return;
    const dy = Math.max(0, event.clientY - drag.startY);
    drag.offsetY = dy;
    panel.style.transition = 'none';
    panel.style.transform = `translate3d(0, ${dy.toFixed(1)}px, 0)`;
  };

  const finishHeaderDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    const panel = panelRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    dragStateRef.current = null;
    if (drag.offsetY >= DISMISS_SWIPE_THRESHOLD_PX) {
      if (panel) {
        panel.style.transform = '';
        panel.style.transition = '';
      }
      onCloseRef.current();
      return;
    }
    if (panel) {
      panel.style.transition = prefersReducedMotion()
        ? 'none'
        : 'transform 260ms var(--ease-apple-spring)';
      panel.style.transform = 'translate3d(0, 0, 0)';
    }
  };

  if (!open || typeof document === 'undefined') return null;

  const scopeBadgeLabel =
    lectureCount === 1
      ? t('courseAsk.lectureCountOne')
      : t('courseAsk.lectureCount', { count: lectureCount });
  const messageCountLabel =
    turns.length === 1
      ? t('courseAsk.messageCountOne')
      : t('courseAsk.messageCount', { count: turns.length });
  const headingTitle = isLibraryScope ? t('courseAsk.allCourses') : course.title;
  const dialogLabel = isLibraryScope
    ? t('courseAsk.allCoursesDialogLabel')
    : t('courseAsk.dialogLabel', { course: course.title });
  const inputPlaceholder = isLibraryScope
    ? t('courseAsk.allCoursesPlaceholder')
    : t('courseAsk.placeholder', { course: course.title });

  const innerContent = (
    <>
      {/* Header */}
      <div
        className={
          isCompact
            ? 'flex shrink-0 touch-none flex-col items-center pt-2'
            : 'flex shrink-0 flex-col'
        }
        style={{ borderBottom: '1px solid var(--border-hairline)' }}
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={finishHeaderDrag}
        onPointerCancel={finishHeaderDrag}
      >
        {isCompact ? (
          <span
            aria-hidden="true"
            className="mb-1 h-1 w-9 rounded-full"
            style={{ backgroundColor: 'var(--border-strong)' }}
          />
        ) : null}

        <div className="flex w-full items-center justify-between gap-2 px-4 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {!isLibraryScope ? (
              <span
                aria-hidden="true"
                className="size-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: course.colorHex }}
              />
            ) : null}
            <Icon
              name="sparkles"
              size={14}
              className="shrink-0"
              style={{ color: 'var(--accent-text)' }}
            />
            <h2
              id={titleId}
              className="m-0 min-w-0 truncate text-[14.5px] font-semibold tracking-[-0.01em]"
              style={{ color: 'var(--text-primary)' }}
            >
              {headingTitle}
            </h2>
            <span
              data-testid="course-ask-scope"
              className="shrink-0 rounded-full px-2 py-0.5 text-[11.5px] font-medium tabular-nums"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              {scopeBadgeLabel}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {onExpandToFullChat ? (
              <Tooltip content={t('aiChat.expandFull')} placement="bottom">
                <CustomButton
                  variant="icon"
                  visualSize="sm"
                  data-testid="course-ask-expand-full"
                  aria-label={t('aiChat.expandFull')}
                  onClick={() => onExpandToFullChat(turns)}
                >
                  <Icon name="maximize" size={14} />
                </CustomButton>
              </Tooltip>
            ) : null}
            {turns.length > 0 ? (
              <CustomButton
                variant="ghost"
                size="sm"
                disabled={pendingQuestion !== null}
                onClick={handleClearChat}
              >
                {t('courseAsk.clearChat')}
              </CustomButton>
            ) : null}
            <CustomButton
              variant="icon"
              visualSize="sm"
              aria-label={t('common.close')}
              onClick={onClose}
            >
              <Icon name="x" size={16} />
            </CustomButton>
          </div>
        </div>
      </div>

      {/* Scrollable Message Thread (clean & balanced when empty, 0 hardcoded starter chips) */}
      <div
        ref={scrollRef}
        data-testid="course-ask-messages-pane"
        className={
          isCompact
            ? 'kl-scroll-subtle flex min-h-[min(180px,calc(var(--vn-viewport-height,100dvh)-240px))] flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 py-3'
            : 'kl-scroll-subtle flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 py-3'
        }
      >
        {turns.length > 0 ? (
          <span
            className="shrink-0 text-[12px] font-medium tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {messageCountLabel}
          </span>
        ) : null}

        {turns.map((turn) =>
          turn.role === 'user' ? (
            <div
              key={turn.id}
              className="ml-6 shrink-0 rounded-xl px-3.5 py-2.5"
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
              className="min-w-0 max-w-full shrink-0 overflow-hidden rounded-xl px-3.5 py-3"
              style={{
                backgroundColor: isCompact ? 'var(--bg-rail)' : 'var(--bg-card)',
                color: 'var(--text-primary)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <FormattedAnswerBody
                answerMd={turn.contentMd}
                scopePrefix={`${scopeId}_${turn.id}`}
                theme={theme}
              />
              {turn.citations && turn.citations.length > 0 ? (
                <div className="mt-2.5 flex min-w-0 max-w-full flex-wrap gap-2">
                  {turn.citations.map((cit) => {
                    const stampIdx = cit.label.lastIndexOf(' · ');
                    const titlePart = stampIdx > 0 ? cit.label.slice(0, stampIdx) : cit.label;
                    const stampPart = stampIdx > 0 ? cit.label.slice(stampIdx) : '';
                    return (
                      <CustomButton
                        key={cit.key}
                        variant="secondary"
                        size="sm"
                        data-testid="course-ask-citation"
                        className="max-w-full min-w-0 shrink justify-start overflow-hidden"
                        onClick={() => onSelectCitation(cit)}
                      >
                        <Icon name="arrow-right" size={13} className="shrink-0" />
                        <span className="min-w-0 truncate text-[12.5px] font-medium">
                          {titlePart}
                        </span>
                        {stampPart ? (
                          <span className="shrink-0 font-mono text-[12px] tabular-nums">
                            {stampPart}
                          </span>
                        ) : null}
                      </CustomButton>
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
              data-testid="course-ask-pending-bubble"
              className="ml-6 shrink-0 rounded-xl px-3.5 py-2.5"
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
            {streamState?.phase === 'content' && streamState.text.trim().length > 0 ? (
              <div
                role="status"
                aria-live="polite"
                className="min-w-0 max-w-full shrink-0 overflow-hidden rounded-xl px-3.5 py-3"
                style={{
                  backgroundColor: isCompact ? 'var(--bg-rail)' : 'var(--bg-card)',
                  color: 'var(--text-primary)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <FormattedAnswerBody
                  answerMd={streamState.text}
                  scopePrefix={`${scopeId}_stream`}
                  theme={theme}
                />
              </div>
            ) : (
              <div
                role="status"
                aria-live="polite"
                className="shrink-0 rounded-xl px-3.5 py-2.5 text-[13px] font-medium"
                style={{
                  backgroundColor: isCompact ? 'var(--bg-rail)' : 'var(--bg-card)',
                  color: 'var(--text-secondary)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                {t('courseAsk.thinking')}
              </div>
            )}
          </>
        ) : null}
      </div>

      {errorText ? (
        <p
          role="alert"
          className="m-0 px-4 pb-1 text-[12.5px] font-medium leading-[1.4]"
          style={{ color: 'var(--danger-text)' }}
        >
          {errorText}
        </p>
      ) : null}

      {/* Composer */}
      <form
        onSubmit={handleSubmit}
        className={
          isCompact
            ? 'flex shrink-0 items-stretch gap-1.5 px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))]'
            : 'flex shrink-0 items-stretch gap-1.5 px-4 py-3'
        }
        style={{ borderTop: '1px solid var(--border-hairline)' }}
      >
        <div className="min-w-0 flex-1">
          <CustomInput
            ref={inputRef}
            id={inputId}
            label={dialogLabel}
            hideLabelVisually
            placeholder={inputPlaceholder}
            className="px-2.5 text-[16px] min-[960px]:text-[13.5px]"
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
    </>
  );

  // Desktop (>= 960px): inline non-modal docked resizable Right Inspector Sidebar (zero scrim/blur).
  if (!isCompact) {
    return (
      <aside
        ref={panelRef}
        role="complementary"
        aria-label={dialogLabel}
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="course-ask-sheet"
        data-sheet-layout="desktop"
        data-rail-resizing={askResize.isResizing ? 'true' : undefined}
        className="kl-ask-inspector-enter relative flex h-full min-h-0 shrink-0 flex-col overflow-hidden outline-none"
        style={{
          width: `${askResize.width}px`,
          backgroundColor: 'var(--bg-sidebar)',
          color: 'var(--text-primary)',
          borderLeft: '1px solid var(--border-hairline)',
        }}
      >
        <Tooltip
          content={t('courseAsk.resizeTip')}
          placement="left"
          delayMs={260}
          disabled={askResize.isResizing}
          wrapperClassName="pointer-events-none absolute inset-y-0 left-0 z-[var(--z-chrome)] w-[10px]"
        >
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t('courseAsk.resizeLabel')}
            aria-valuemin={askResize.minWidth}
            aria-valuemax={askResize.maxWidth}
            aria-valuenow={askResize.width}
            data-testid="course-ask-resizer"
            data-resizing={askResize.isResizing ? 'true' : 'false'}
            onPointerDown={askResize.handlePointerDown}
            onPointerMove={askResize.handlePointerMove}
            onPointerUp={askResize.endPointerDrag}
            onPointerCancel={askResize.endPointerDrag}
            onLostPointerCapture={askResize.endPointerDrag}
            onDoubleClick={askResize.handleDoubleClick}
            onKeyDown={askResize.handleKeyDown}
            className="kl-rail-resizer pointer-events-auto"
          >
            <span aria-hidden="true" className="kl-rail-resizer-line" />
            <span aria-hidden="true" className="kl-rail-resizer-pill" />
            {askResize.isResizing ? (
              <span aria-hidden="true" className="kl-rail-width-badge">
                {askResize.width}px
              </span>
            ) : null}
          </div>
        </Tooltip>
        {innerContent}
      </aside>
    );
  }

  // Mobile (< 960px): Apple Bottom Sheet modal portal with grabber and swipe-down dismiss.
  return createPortal(
    <div
      role="presentation"
      className="fixed inset-0 flex items-end justify-center"
      style={{
        zIndex: 'var(--z-modal)',
        backgroundColor: 'var(--scrim)',
        WebkitBackdropFilter: 'blur(4px)',
        backdropFilter: 'blur(4px)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={dialogLabel}
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="course-ask-sheet"
        data-sheet-layout="mobile"
        className="kl-modal-enter flex w-full max-w-[560px] flex-col overflow-hidden rounded-t-[20px] outline-none"
        style={{
          minHeight: 'min(360px, 62dvh)',
          maxHeight: 'calc(var(--vn-viewport-height, 100dvh) - 24px)',
          backgroundColor: 'var(--bg-elevated)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          borderBottom: 0,
          boxShadow: 'var(--shadow-settings)',
        }}
      >
        {innerContent}
      </div>
    </div>,
    document.body,
  );
}
