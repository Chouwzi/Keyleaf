import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type AiChatBridge,
  type AiChatGroundedSource,
  type AiChatScope,
  type AiChatStreamState,
  type AiChatThinkingPreset,
  type AiChatThread,
  type AiChatTurn,
  type AppTheme,
  type Course,
  type CourseQaCitation,
  type Lecture,
} from '../bridge-client';
import { useI18n } from '../i18n';
import {
  areAiChatScopesEqual,
  type AiChatLaunchIntent,
} from '../shared/workspaceIntents';
import {
  CustomButton,
  Icon,
  KeyleafLogo,
  Popover,
  SegmentedControl,
  Tooltip,
  useToast,
} from '../ui-primitives';
import { AiChatComposer } from './AiChatComposer';
import { AiChatHistoryDrawer } from './AiChatHistoryDrawer';
import { FormattedAnswerBody } from './LectureAssistantPanel';
import { LibraryCourseSidebar, MobileCoursesSheet } from './LibraryCourseSidebar';
import { sanitizePlainError } from './plainErrors';
import { usePaneShiftGlide } from './usePaneShiftGlide';
import type { UserProfile } from './useWorkspaceStorage';

export interface SaveAiAnswerTarget {
  kind: 'lecture';
  lectureId: string;
}

export interface SaveAiAnswerNewNoteTarget {
  kind: 'new-note';
  courseId: string;
}

export type AiChatSaveTarget = SaveAiAnswerTarget | SaveAiAnswerNewNoteTarget;

export interface AiChatViewProps {
  isCompact: boolean;
  theme: AppTheme;
  courses: readonly Course[];
  lectures: readonly Lecture[];
  starredLectureIds: ReadonlySet<string>;
  userProfile: UserProfile;
  aiChat?: AiChatBridge;
  launchIntent?: { nonce: number; intent: AiChatLaunchIntent } | null;
  onLaunchIntentConsumed?: () => void;
  onSelectAllLectures: () => void;
  onSelectStarred: () => void;
  onSelectCourse: (courseId: string) => void;
  onNewCourse: () => void;
  onSelectCitation: (citation: CourseQaCitation) => void;
  onOpenLecture: (lectureId: string) => void;
  onReturnTo?: (target: NonNullable<AiChatLaunchIntent['returnTo']>) => void;
  onSaveAnswerToNote: (params: {
    answerMd: string;
    target: AiChatSaveTarget;
    mode: 'blocks' | 'callout';
    titleHint?: string;
  }) => Promise<{ ok: boolean; lectureId?: string; lectureTitle?: string; blockCount?: number }>;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function resolveDefaultScope(lectures: readonly Lecture[]): AiChatScope {
  return lectures.length > 0 ? { kind: 'library' } : { kind: 'general' };
}

function GroundedSummaryChip({
  sources,
  lecturesUsed,
  onOpenLecture,
}: {
  sources: readonly AiChatGroundedSource[];
  lecturesUsed: number;
  onOpenLecture: (lectureId: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();

  const count = sources.length > 0 ? sources.length : lecturesUsed;
  if (count <= 0) return null;

  const label =
    count === 1
      ? t('aiChat.groundedInLectureOne')
      : t('aiChat.groundedInLectures', { count });

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="ai-chat-grounded-summary"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen((prev) => !prev)}
        className="kl-hit-target-btn group -my-2 inline-flex min-h-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
        style={{ touchAction: 'manipulation' }}
      >
        <span
          className="inline-flex h-[28px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          <Icon name="book" size={12} className="shrink-0" />
          <span>{label}</span>
          {sources.length > 0 ? <Icon name="chevron-down" size={11} className="shrink-0" /> : null}
        </span>
      </button>

      {sources.length > 0 ? (
        <Popover
          id={popoverId}
          open={open}
          onClose={() => setOpen(false)}
          anchorRef={triggerRef}
          ariaLabel={t('aiChat.groundedSourcesTitle')}
          align="start"
          placement="top"
          offsetPx={6}
          className="w-[min(320px,calc(100vw-32px))] p-2"
        >
          <div className="flex flex-col gap-1" data-testid="ai-chat-grounded-popover">
            <span
              className="px-2 py-1 text-[11.5px] font-semibold"
              style={{ color: 'var(--text-secondary)' }}
            >
              {t('aiChat.groundedSourcesTitle')}
            </span>
            {sources.map((source) => (
              <div
                key={source.lectureId}
                className="flex items-center justify-between gap-2 rounded-[8px] px-2 py-1.5 hover:bg-[var(--bg-subtle)]"
              >
                <div className="min-w-0 flex-1">
                  <div
                    className="truncate text-[12.5px] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {source.courseTitle
                      ? `${source.courseTitle} · ${source.lectureTitle}`
                      : source.lectureTitle}
                  </div>
                  <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    {source.matchedPassages === 1
                      ? t('aiChat.matchedPassagesOne')
                      : t('aiChat.matchedPassagesMany', { count: source.matchedPassages })}
                  </div>
                </div>
                <CustomButton
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setOpen(false);
                    onOpenLecture(source.lectureId);
                  }}
                >
                  {t('aiChat.openLecture')}
                </CustomButton>
              </div>
            ))}
          </div>
        </Popover>
      ) : null}
    </>
  );
}

function SaveToNoteControl({
  courses,
  lectures,
  activeScope,
  answerMd,
  titleHint,
  onSave,
}: {
  courses: readonly Course[];
  lectures: readonly Lecture[];
  activeScope: AiChatScope;
  answerMd: string;
  titleHint?: string;
  onSave: AiChatViewProps['onSaveAnswerToNote'];
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [formatMode, setFormatMode] = useState<'blocks' | 'callout'>('blocks');
  const [saving, setSaving] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();

  const sortedLectures = useMemo(
    () => [...lectures].sort((a, b) => b.startedAt - a.startedAt).slice(0, 8),
    [lectures],
  );

  const courseById = useMemo(() => {
    const map = new Map<string, Course>();
    for (const c of courses) map.set(c.id, c);
    return map;
  }, [courses]);

  const defaultTargetKey = useMemo(() => {
    if (activeScope.kind === 'lecture' && lectures.some((l) => l.id === activeScope.lectureId)) {
      return `lecture:${activeScope.lectureId}`;
    }
    if (activeScope.kind === 'course') {
      const latestInCourse = sortedLectures.find((l) => l.courseId === activeScope.courseId);
      if (latestInCourse) return `lecture:${latestInCourse.id}`;
      return `new:${activeScope.courseId}`;
    }
    if (sortedLectures[0]) return `lecture:${sortedLectures[0].id}`;
    if (courses[0]) return `new:${courses[0].id}`;
    return '';
  }, [activeScope, courses, lectures, sortedLectures]);

  const [selectedTargetKey, setSelectedTargetKey] = useState(defaultTargetKey);

  useEffect(() => {
    if (open) {
      setSelectedTargetKey(defaultTargetKey);
    }
  }, [open, defaultTargetKey]);

  if (courses.length === 0) return null;

  const handleConfirmSave = async () => {
    if (!selectedTargetKey || saving) return;
    setSaving(true);
    try {
      const target: AiChatSaveTarget = selectedTargetKey.startsWith('lecture:')
        ? { kind: 'lecture', lectureId: selectedTargetKey.slice('lecture:'.length) }
        : { kind: 'new-note', courseId: selectedTargetKey.slice('new:'.length) };
      const res = await onSave({
        answerMd,
        target,
        mode: formatMode,
        titleHint,
      });
      if (res.ok) {
        setOpen(false);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Tooltip content={t('aiChat.saveToNote')} placement="top" disabled={open}>
        <button
          ref={triggerRef}
          type="button"
          data-testid="ai-chat-save-to-note"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          aria-label={t('aiChat.saveToNote')}
          onClick={() => setOpen((prev) => !prev)}
          className="kl-hit-target-btn group -my-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
          style={{ touchAction: 'manipulation' }}
        >
          <span
            className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-subtle)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <Icon name="file-text" size={14} />
          </span>
        </button>
      </Tooltip>

      <Popover
        id={popoverId}
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        ariaLabel={t('aiChat.saveToNoteTitle')}
        align="start"
        placement="top"
        offsetPx={8}
        className="w-[288px] p-3"
      >
        <div className="flex flex-col gap-3" data-testid="ai-chat-save-popover">
          <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('aiChat.saveToNoteTitle')}
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('aiChat.saveFormatLabel')}
            </span>
            <SegmentedControl
              ariaLabel={t('aiChat.saveFormatLabel')}
              size="sm"
              fullWidth
              value={formatMode}
              onChange={(next) => setFormatMode(next)}
              options={[
                {
                  value: 'blocks',
                  label: t('aiChat.saveFormatBlocks'),
                  testId: 'ai-chat-save-mode-blocks',
                },
                {
                  value: 'callout',
                  label: t('aiChat.saveFormatCallout'),
                  testId: 'ai-chat-save-mode-callout',
                },
              ]}
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('aiChat.saveTargetLabel')}
            </span>
            <div className="kl-scroll-subtle flex max-h-[180px] flex-col gap-0.5 overflow-y-auto">
              {sortedLectures.map((lec) => {
                const key = `lecture:${lec.id}`;
                const active = selectedTargetKey === key;
                const courseTitle = courseById.get(lec.courseId)?.title ?? '';
                return (
                  <button
                    key={key}
                    type="button"
                    data-testid={`ai-chat-save-target-lecture-${lec.id}`}
                    aria-pressed={active}
                    onClick={() => setSelectedTargetKey(key)}
                    className="kl-focus-ring flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 px-2.5 py-1.5 text-left text-[12.5px] transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                      color: active ? 'var(--accent-text)' : 'var(--text-primary)',
                      touchAction: 'manipulation',
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-medium">{lec.title}</span>
                      {courseTitle ? (
                        <span className="ml-1 opacity-70">· {courseTitle}</span>
                      ) : null}
                    </span>
                    {active ? <Icon name="check" size={13} className="shrink-0" /> : null}
                  </button>
                );
              })}

              {courses.map((course) => {
                const key = `new:${course.id}`;
                const active = selectedTargetKey === key;
                return (
                  <button
                    key={key}
                    type="button"
                    data-testid={`ai-chat-save-target-new-${course.id}`}
                    aria-pressed={active}
                    onClick={() => setSelectedTargetKey(key)}
                    className="kl-focus-ring flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 px-2.5 py-1.5 text-left text-[12.5px] transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                    style={{
                      backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                      color: active ? 'var(--accent-text)' : 'var(--text-primary)',
                      touchAction: 'manipulation',
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Icon name="plus" size={13} className="shrink-0" />
                      <span className="truncate font-medium">
                        {t('aiChat.newNoteInCourse', { course: course.title })}
                      </span>
                    </span>
                    {active ? <Icon name="check" size={13} className="shrink-0" /> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <CustomButton variant="ghost" size="sm" onClick={() => setOpen(false)}>
              {t('common.cancel')}
            </CustomButton>
            <CustomButton
              variant="primary"
              size="sm"
              loading={saving}
              disabled={!selectedTargetKey || saving}
              data-testid="ai-chat-save-confirm"
              onClick={() => void handleConfirmSave()}
            >
              {t('common.save')}
            </CustomButton>
          </div>
        </div>
      </Popover>
    </>
  );
}

export function AiChatView({
  isCompact,
  theme,
  courses,
  lectures,
  starredLectureIds,
  userProfile,
  aiChat,
  launchIntent = null,
  onLaunchIntentConsumed,
  onSelectAllLectures,
  onSelectStarred,
  onSelectCourse,
  onNewCourse,
  onSelectCitation,
  onOpenLecture,
  onReturnTo,
  onSaveAnswerToNote,
  onToggleTheme,
  onOpenSettings,
}: AiChatViewProps) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const scopePrefix = useId();

  const [threads, setThreads] = useState<readonly AiChatThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [activeTurns, setActiveTurns] = useState<readonly AiChatTurn[]>([]);
  const [scope, setScope] = useState<AiChatScope>(() => resolveDefaultScope(lectures));
  const [thinkingPreset, setThinkingPreset] = useState<AiChatThinkingPreset>('auto');
  const [draft, setDraft] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [mobileCoursesOpen, setMobileCoursesOpen] = useState(false);
  const [returnTarget, setReturnTarget] = useState<AiChatLaunchIntent['returnTo'] | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<AiChatStreamState | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [sourceRemovedNotice, setSourceRemovedNotice] = useState(false);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [editingTurnIndex, setEditingTurnIndex] = useState<number | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const mainRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const editTurnInputRef = useRef<HTMLTextAreaElement | null>(null);
  const composerFlipWrapRef = useRef<HTMLDivElement | null>(null);
  const composerTopBeforeFlipRef = useRef<number | null>(null);
  const prevHasMessagesRef = useRef(false);
  const isNearBottomRef = useRef(true);

  const requestSeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);
  const activeThreadIdRef = useRef<string | null>(null);
  activeThreadIdRef.current = activeThreadId;
  const prevThreadIdRef = useRef<string | null>(null);
  const accountScopeKey = `${userProfile.provider}:${userProfile.email}`;
  const prevAccountScopeKeyRef = useRef<string>(accountScopeKey);
  const consumedLaunchNonceRef = useRef<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingStreamFrameRef = useRef<AiChatStreamState | null | undefined>(undefined);
  const streamRafRef = useRef<number | null>(null);

  const onLaunchIntentConsumedRef = useRef(onLaunchIntentConsumed);
  onLaunchIntentConsumedRef.current = onLaunchIntentConsumed;

  const hasMessages = activeTurns.length > 0 || pendingQuestion !== null;
  const isGenerating = pendingQuestion !== null;

  usePaneShiftGlide({
    containerRef: mainRef,
    targetSelector: '.kl-pane-glide-content',
    layoutKey: String(Boolean(historyOpen && !isCompact)),
    enabled: !isCompact,
  });

  // Load persisted threads & subscribe to thread updates
  useEffect(() => {
    if (!aiChat) return;
    let alive = true;
    void aiChat.listThreads().then((list) => {
      if (!alive) return;
      setThreads(list);
    });
    const unsub = aiChat.subscribeThreads?.((nextList) => {
      if (!alive) return;
      setThreads(nextList);
      const currId = activeThreadIdRef.current;
      if (!currId) return;
      const updated = nextList.find((item) => item.id === currId);
      if (updated) {
        if (!areAiChatScopesEqual(updated.scope, scope) && updated.scope.kind === 'general') {
          setScope(updated.scope);
          setSourceRemovedNotice(true);
        }
        // Sync citation stripping if a referenced lecture/course was deleted while viewing
        setActiveTurns((prev) => (prev.length === updated.turns.length ? updated.turns : prev));
      }
    });
    return () => {
      alive = false;
      unsub?.();
    };
    // Note: intentionally track `aiChat` only for subscription lifecycle; scope checked via ref/state below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiChat]);

  // Cross-account isolation (#221 parity): clear active chat view and reload threads on account switch/sign-out
  useEffect(() => {
    if (prevAccountScopeKeyRef.current === accountScopeKey) return;
    prevAccountScopeKeyRef.current = accountScopeKey;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    if (activeThreadIdRef.current) {
      aiChat?.abortThread?.(activeThreadIdRef.current);
    }
    requestSeqRef.current += 1;
    prevThreadIdRef.current = null;
    activeThreadIdRef.current = null;
    setActiveThreadId(null);
    setActiveTurns([]);
    setPendingQuestion(null);
    setStreamState(null);
    setErrorText(null);
    setSourceRemovedNotice(false);
    setEditingTurnIndex(null);
    setEditingDraft('');
    setDraft('');
    setScope(resolveDefaultScope(lectures));
    let alive = true;
    void aiChat?.listThreads().then((list) => {
      if (alive) setThreads(list);
    });
    return () => {
      alive = false;
    };
  }, [accountScopeKey, aiChat, lectures]);

  useEffect(() => {
    if (editingTurnIndex !== null) {
      editTurnInputRef.current?.focus();
    }
  }, [editingTurnIndex]);

  // Heal active scope immediately if courses/lectures list removes the currently selected course or lecture
  useEffect(() => {
    if (scope.kind === 'course') {
      if (!courses.some((c) => c.id === scope.courseId)) {
        activeAbortRef.current?.abort();
        activeAbortRef.current = null;
        if (activeThreadIdRef.current) {
          aiChat?.abortThread?.(activeThreadIdRef.current);
        }
        setScope({ kind: 'general' });
        setSourceRemovedNotice(true);
      }
    } else if (scope.kind === 'lecture') {
      const valid =
        courses.some((c) => c.id === scope.courseId) &&
        lectures.some((l) => l.id === scope.lectureId && l.courseId === scope.courseId);
      if (!valid) {
        activeAbortRef.current?.abort();
        activeAbortRef.current = null;
        if (activeThreadIdRef.current) {
          aiChat?.abortThread?.(activeThreadIdRef.current);
        }
        setScope({ kind: 'general' });
        setSourceRemovedNotice(true);
      }
    }
  }, [aiChat, courses, lectures, scope]);

  // rAF-throttled streaming subscription
  useEffect(() => {
    if (!aiChat?.subscribeStream) return;
    return aiChat.subscribeStream((next) => {
      const target = next && next.threadId === activeThreadIdRef.current ? next : null;
      if (typeof requestAnimationFrame !== 'function') {
        setStreamState(target);
        return;
      }
      pendingStreamFrameRef.current = target;
      if (streamRafRef.current === null) {
        streamRafRef.current = requestAnimationFrame(() => {
          streamRafRef.current = null;
          if (pendingStreamFrameRef.current !== undefined) {
            setStreamState(pendingStreamFrameRef.current);
            pendingStreamFrameRef.current = undefined;
          }
        });
      }
    });
  }, [aiChat]);

  useEffect(
    () => () => {
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      if (streamRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(streamRafRef.current);
      }
    },
    [],
  );

  // Guardrail C3: ONLY reset transient UI state when switching to a DIFFERENT threadId (never on StrictMode mount!)
  useEffect(() => {
    if (prevThreadIdRef.current === activeThreadId) {
      return;
    }
    prevThreadIdRef.current = activeThreadId;
    setEditingTurnIndex(null);
    setEditingDraft('');
    setErrorText(null);
    setSourceRemovedNotice(false);
  }, [activeThreadId]);

  // GPU FLIP empty -> active composer choreography (transform: translate3d only, prefers-reduced-motion aware)
  useLayoutEffect(() => {
    const justBecameActive = !prevHasMessagesRef.current && hasMessages;
    prevHasMessagesRef.current = hasMessages;

    if (!justBecameActive) return;
    const beforeTop = composerTopBeforeFlipRef.current;
    composerTopBeforeFlipRef.current = null;
    const el = composerFlipWrapRef.current;
    if (beforeTop === null || !el || prefersReducedMotion()) return;

    const afterTop = el.getBoundingClientRect().top;
    const deltaY = beforeTop - afterTop;
    if (!Number.isFinite(deltaY) || Math.abs(deltaY) < 4) return;

    el.style.transition = 'none';
    el.style.transform = `translate3d(0, ${deltaY.toFixed(1)}px, 0)`;

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      el.style.transition = '';
      el.style.transform = '';
      el.removeEventListener('transitionend', cleanup);
    };
    el.addEventListener('transitionend', cleanup);
    const safetyTimer = setTimeout(cleanup, 380);
    const raf = requestAnimationFrame(() => {
      el.style.transition = 'transform 320ms cubic-bezier(0.22, 1, 0.36, 1)';
      el.style.transform = 'translate3d(0, 0, 0)';
    });

    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(safetyTimer);
      cleanup();
    };
  }, [hasMessages]);

  const scrollToBottom = useCallback((smooth = false) => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    if (smooth && !prefersReducedMotion() && typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  // Smart auto-scroll while user stays near bottom
  useEffect(() => {
    if (!hasMessages || !isNearBottomRef.current) return;
    scrollToBottom(false);
  }, [hasMessages, activeTurns.length, pendingQuestion, streamState?.text, scrollToBottom]);

  const handleScrollViewport = () => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    const nearBottom = distance <= 80;
    isNearBottomRef.current = nearBottom;
    setShowScrollBottom(!nearBottom);
  };

  const abortActiveRequest = useCallback(() => {
    if (activeAbortRef.current) {
      activeAbortRef.current.abort();
      activeAbortRef.current = null;
    }
    if (activeThreadIdRef.current) {
      aiChat?.abortThread?.(activeThreadIdRef.current);
    }
  }, [aiChat]);

  const executeSend = useCallback(
    async (params: {
      question: string;
      overrideScope?: AiChatScope;
      overrideThreadId?: string | null;
      overrideThinking?: AiChatThinkingPreset;
      truncateFromIndex?: number;
      regenerateLast?: boolean;
    }) => {
      if (!aiChat) {
        pushToast({
          kind: 'info',
          title: t('library.askAi'),
          description: t('aiChat.unavailableDesc'),
        });
        return;
      }

      const trimmed = params.question.trim();
      if (!trimmed) return;

      // Guardrail C4: always abort any in-flight stream before branching / resending
      abortActiveRequest();

      if (!hasMessages && composerFlipWrapRef.current) {
        composerTopBeforeFlipRef.current =
          composerFlipWrapRef.current.getBoundingClientRect().top;
      }

      const targetScope = params.overrideScope ?? scope;
      const targetThinking = params.overrideThinking ?? thinkingPreset;
      let targetThreadId = params.overrideThreadId ?? activeThreadIdRef.current;

      if (!targetThreadId) {
        const created = await aiChat.createThread({
          scope: targetScope,
          thinkingPreset: targetThinking,
        });
        targetThreadId = created.id;
        prevThreadIdRef.current = created.id;
        activeThreadIdRef.current = created.id;
        setActiveThreadId(created.id);
      }

      const reqSeq = ++requestSeqRef.current;
      const controller = new AbortController();
      activeAbortRef.current = controller;

      if (typeof params.truncateFromIndex === 'number') {
        setActiveTurns((prev) => prev.slice(0, params.truncateFromIndex));
      } else if (params.regenerateLast) {
        setActiveTurns((prev) => {
          let next = prev;
          if (next.length > 0 && next[next.length - 1]!.role === 'assistant') {
            next = next.slice(0, -1);
          }
          if (next.length > 0 && next[next.length - 1]!.role === 'user') {
            next = next.slice(0, -1);
          }
          return next;
        });
      }

      setErrorText(null);
      setSourceRemovedNotice(false);
      setEditingTurnIndex(null);
      setEditingDraft('');
      setPendingQuestion(trimmed);
      setStreamState(null);
      isNearBottomRef.current = true;
      setShowScrollBottom(false);

      try {
        const result = await aiChat.sendMessage({
          threadId: targetThreadId,
          scope: targetScope,
          question: trimmed,
          thinkingPreset: targetThinking,
          signal: controller.signal,
          truncateFromIndex: params.truncateFromIndex,
          regenerateLast: params.regenerateLast,
        });

        if (requestSeqRef.current !== reqSeq || activeThreadIdRef.current !== targetThreadId) {
          return;
        }
        setActiveTurns(result.thread.turns);
        setScope(result.thread.scope);
        if (result.sourceRemovedNotice) {
          setSourceRemovedNotice(true);
        }
        const latestThreads = await aiChat.listThreads();
        if (requestSeqRef.current === reqSeq) {
          setThreads(latestThreads);
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          requestSeqRef.current !== reqSeq ||
          activeThreadIdRef.current !== targetThreadId
        ) {
          return;
        }
        const fallback = t('courseAsk.errorFallback');
        const msg = err instanceof Error ? err.message : fallback;
        setErrorText(sanitizePlainError(msg, fallback));
        if (!params.regenerateLast && params.truncateFromIndex === undefined) {
          setDraft(trimmed);
        }
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
        if (requestSeqRef.current === reqSeq && activeThreadIdRef.current === targetThreadId) {
          setPendingQuestion(null);
          setStreamState(null);
        }
      }
    },
    [abortActiveRequest, aiChat, hasMessages, pushToast, scope, t, thinkingPreset],
  );

  // Consume launchIntent from Sidebar expand (maximize) or Studio handoffs once (StrictMode safe!)
  useEffect(() => {
    if (!launchIntent || !aiChat) return;
    if (consumedLaunchNonceRef.current === launchIntent.nonce) return;
    consumedLaunchNonceRef.current = launchIntent.nonce;
    onLaunchIntentConsumedRef.current?.();

    const { intent } = launchIntent;
    setReturnTarget(intent.returnTo ?? null);
    setSourceRemovedNotice(false);
    setErrorText(null);

    if (intent.seedTurns && intent.seedTurns.length > 0) {
      void aiChat
        .createThread({
          scope: intent.scope,
          thinkingPreset,
          seedTurns: intent.seedTurns,
          seedFromKey: intent.seedFromKey,
        })
        .then(async (created) => {
          prevThreadIdRef.current = created.id;
          activeThreadIdRef.current = created.id;
          setActiveThreadId(created.id);
          setActiveTurns(created.turns);
          setScope(created.scope);
          setThinkingPreset(created.thinkingPreset);
          setHistoryOpen(false);
          const list = await aiChat.listThreads();
          setThreads(list);
          if (intent.prefillPrompt) {
            if (intent.autoSubmit) {
              void executeSend({
                question: intent.prefillPrompt,
                overrideScope: created.scope,
                overrideThreadId: created.id,
              });
            } else {
              setDraft(intent.prefillPrompt);
            }
          }
        });
      return;
    }

    setScope(intent.scope);
    prevThreadIdRef.current = null;
    activeThreadIdRef.current = null;
    setActiveThreadId(null);
    setActiveTurns([]);
    setHistoryOpen(false);

    if (intent.prefillPrompt) {
      if (intent.autoSubmit) {
        void executeSend({
          question: intent.prefillPrompt,
          overrideScope: intent.scope,
          overrideThreadId: null,
        });
      } else {
        setDraft(intent.prefillPrompt);
      }
    }
  }, [aiChat, executeSend, launchIntent, thinkingPreset]);

  const handleSubmitComposer = () => {
    const trimmed = draft.trim();
    if (!trimmed || isGenerating) return;
    setDraft('');
    void executeSend({ question: trimmed });
  };

  const handleStopGenerating = () => {
    abortActiveRequest();
  };

  const resetActiveChatState = (closeHistory: boolean) => {
    abortActiveRequest();
    requestSeqRef.current += 1;
    prevThreadIdRef.current = null;
    activeThreadIdRef.current = null;
    setActiveThreadId(null);
    setActiveTurns([]);
    setPendingQuestion(null);
    setStreamState(null);
    setErrorText(null);
    setSourceRemovedNotice(false);
    setEditingTurnIndex(null);
    setEditingDraft('');
    setDraft('');
    setScope(resolveDefaultScope(lectures));
    if (closeHistory) {
      setHistoryOpen(false);
      composerInputRef.current?.focus();
    }
  };

  const handleNewChat = () => {
    resetActiveChatState(true);
  };

  const handleSelectThread = (threadId: string) => {
    if (threadId === activeThreadId) return;
    abortActiveRequest();
    requestSeqRef.current += 1;
    setPendingQuestion(null);
    setStreamState(null);
    const target = threads.find((item) => item.id === threadId);
    if (!target) return;
    prevThreadIdRef.current = target.id;
    activeThreadIdRef.current = target.id;
    setActiveThreadId(target.id);
    setActiveTurns(target.turns);
    setScope(target.scope);
    setThinkingPreset(target.thinkingPreset);
    setErrorText(null);
    setSourceRemovedNotice(false);
    setEditingTurnIndex(null);
  };

  const handleScopeChange = (nextScope: AiChatScope) => {
    abortActiveRequest();
    setScope(nextScope);
    setSourceRemovedNotice(false);
    if (activeThreadId && aiChat) {
      void aiChat.updateThreadMeta(activeThreadId, { scope: nextScope });
    }
  };

  const handleThinkingChange = (nextPreset: AiChatThinkingPreset) => {
    setThinkingPreset(nextPreset);
    if (activeThreadId && aiChat) {
      void aiChat.updateThreadMeta(activeThreadId, { thinkingPreset: nextPreset });
    }
  };

  const handleTogglePin = (threadId: string, pinned: boolean) => {
    if (!aiChat) return;
    void aiChat.updateThreadMeta(threadId, { pinned }).then(() => aiChat.listThreads()).then(setThreads);
  };

  const handleRenameThread = (threadId: string, nextTitle: string) => {
    if (!aiChat) return;
    void aiChat
      .updateThreadMeta(threadId, { title: nextTitle })
      .then(() => aiChat.listThreads())
      .then(setThreads);
  };

  const handleDeleteThread = (threadId: string) => {
    if (!aiChat) return;
    if (threadId === activeThreadId) {
      resetActiveChatState(false);
    }
    void aiChat.deleteThread(threadId).then(() => aiChat.listThreads()).then(setThreads);
  };

  const handleCopyTurn = (turn: AiChatTurn) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(turn.contentMd)
      .then(() => {
        setCopiedTurnId(turn.id);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopiedTurnId(null);
          copyTimerRef.current = null;
        }, 1500);
      })
      .catch(() => {});
  };

  const handleRegenerateLatest = () => {
    if (activeTurns.length === 0) return;
    let userPrompt = '';
    for (let i = activeTurns.length - 1; i >= 0; i -= 1) {
      if (activeTurns[i]!.role === 'user') {
        userPrompt = activeTurns[i]!.contentMd;
        break;
      }
    }
    if (!userPrompt.trim()) return;
    void executeSend({
      question: userPrompt,
      regenerateLast: true,
    });
  };

  const handleCommitEditTurn = (turnIdx: number) => {
    const trimmed = editingDraft.trim();
    if (!trimmed) return;
    void executeSend({
      question: trimmed,
      truncateFromIndex: turnIdx,
    });
  };

  const firstName = useMemo(() => {
    if (userProfile.provider === 'guest') return null;
    const part = userProfile.name.trim().split(/\s+/)[0] ?? '';
    return part.length > 0 ? part : null;
  }, [userProfile]);

  const greetingText = firstName
    ? t('aiChat.greetingNamed', { name: firstName })
    : t('aiChat.greeting');

  const returnLabel = useMemo(() => {
    if (!returnTarget) return null;
    if (returnTarget.view === 'home') return t('topCourseStrip.home');
    if (returnTarget.view === 'course' && returnTarget.courseId) {
      return courses.find((c) => c.id === returnTarget.courseId)?.title ?? t('nav.courses');
    }
    if (returnTarget.view === 'lecture' && returnTarget.lectureId) {
      return lectures.find((l) => l.id === returnTarget.lectureId)?.title ?? t('home.badgeNotes');
    }
    return t('topCourseStrip.home');
  }, [courses, lectures, returnTarget, t]);

  const latestAssistantIndex = useMemo(() => {
    for (let i = activeTurns.length - 1; i >= 0; i -= 1) {
      if (activeTurns[i]!.role === 'assistant') return i;
    }
    return -1;
  }, [activeTurns]);

  return (
    <div
      data-view="ai-chat"
      data-layout={isCompact ? 'mobile' : 'desktop'}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
      }}
    >
      {/* Top 52px Header */}
      <header
        aria-label={t('library.askAi')}
        className={
          isCompact
            ? 'kl-glass-surface flex h-[52px] shrink-0 items-center justify-between gap-2 px-2.5'
            : 'flex h-[52px] shrink-0 items-center justify-between gap-3 px-4'
        }
        style={{
          zIndex: 'var(--z-chrome)',
          backgroundColor: isCompact ? undefined : 'var(--bg-rail)',
          borderTop: 0,
          borderLeft: 0,
          borderRight: 0,
          borderRadius: 0,
          boxShadow: 'none',
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {isCompact ? (
            <CustomButton
              variant="icon"
              visualSize="md"
              aria-label={t('home.coursesAndLibrary')}
              onClick={() => setMobileCoursesOpen(true)}
            >
              <Icon name="menu" size={18} />
            </CustomButton>
          ) : (
            <>
              <KeyleafLogo size={18} />
              <span
                aria-hidden="true"
                className="mx-1 h-4 w-px shrink-0"
                style={{ backgroundColor: 'var(--border-hairline)' }}
              />
            </>
          )}

          <CustomButton
            variant="ghost"
            size="sm"
            data-testid="ai-chat-history-toggle"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((prev) => !prev)}
            style={
              historyOpen
                ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                : undefined
            }
          >
            <Icon name="sidebar-toggle" size={15} />
            <span>{t('aiChat.chats')}</span>
            {threads.length > 0 ? (
              <span
                className="font-mono text-[11.5px] tabular-nums"
                style={{ color: historyOpen ? 'var(--accent-text)' : 'var(--text-muted)' }}
              >
                {threads.length}
              </span>
            ) : null}
          </CustomButton>

          <Tooltip content={t('aiChat.newChat')} placement="bottom" disabled={!isCompact}>
            <CustomButton
              variant={isCompact ? 'icon' : 'ghost'}
              size={isCompact ? undefined : 'sm'}
              visualSize={isCompact ? 'md' : undefined}
              aria-label={t('aiChat.newChat')}
              data-testid="ai-chat-new-chat"
              onClick={handleNewChat}
            >
              <Icon name="plus" size={isCompact ? 16 : 14} />
              {!isCompact ? <span>{t('aiChat.newChat')}</span> : null}
            </CustomButton>
          </Tooltip>

          {returnTarget && returnLabel && onReturnTo ? (
            <CustomButton
              variant="ghost"
              size="sm"
              data-testid="ai-chat-return-pill"
              onClick={() => onReturnTo(returnTarget)}
              className={isCompact ? 'max-w-[116px]' : 'max-w-[180px]'}
            >
              <Icon name="arrow-left" size={14} className="shrink-0" />
              <span className="truncate">{t('aiChat.backTo', { label: returnLabel })}</span>
            </CustomButton>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip
            content={
              theme === 'light'
                ? t('topCourseStrip.switchToDark')
                : t('topCourseStrip.switchToLight')
            }
            placement="bottom"
          >
            <CustomButton
              variant={isCompact ? 'icon' : 'secondary'}
              visualSize={isCompact ? 'md' : 'sm'}
              aria-label={
                theme === 'light'
                  ? t('topCourseStrip.switchToDark')
                  : t('topCourseStrip.switchToLight')
              }
              onClick={onToggleTheme}
              style={
                isCompact
                  ? undefined
                  : { backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' }
              }
            >
              <Icon name={theme === 'light' ? 'moon' : 'sun'} size={isCompact ? 18 : 14} />
              {!isCompact ? (
                <span>{theme === 'light' ? t('settings.dark') : t('settings.light')}</span>
              ) : null}
            </CustomButton>
          </Tooltip>

          <Tooltip content={t('settings.title')} placement="bottom">
            <CustomButton
              variant="icon"
              visualSize={isCompact ? 'md' : 'sm'}
              aria-label={t('settings.title')}
              onClick={onOpenSettings}
            >
              <Icon name="settings" size={isCompact ? 18 : 16} />
            </CustomButton>
          </Tooltip>
        </div>
      </header>

      {/* Main Shell: Persistent Library Sidebar + Optional History Rail + Chat Stage */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!isCompact ? (
          <LibraryCourseSidebar
            courses={courses}
            lectures={lectures}
            starredLectureIds={starredLectureIds}
            selection={{ kind: 'ai-chat' }}
            onSelectAll={onSelectAllLectures}
            onSelectStarred={onSelectStarred}
            onSelectAiChat={() => {
              /* Already on Ask AI */
            }}
            onSelectCourse={onSelectCourse}
            onNewCourse={onNewCourse}
          />
        ) : null}

        <AiChatHistoryDrawer
          open={historyOpen}
          isCompact={isCompact}
          threads={threads}
          activeThreadId={activeThreadId}
          onClose={() => setHistoryOpen(false)}
          onNewChat={handleNewChat}
          onSelectThread={handleSelectThread}
          onTogglePin={handleTogglePin}
          onRenameThread={handleRenameThread}
          onDeleteThread={handleDeleteThread}
        />

        <main
          ref={mainRef}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          style={{ backgroundColor: 'var(--bg-canvas)' }}
        >
          {!hasMessages ? (
            /* State A: Serene Centered Empty State (0 hardcoded prompt chips) */
            <div className="kl-pane-glide-content flex min-h-0 flex-1 flex-col items-center justify-center px-4 pb-12 sm:px-6">
              <div className="flex w-full max-w-[720px] flex-col items-center">
                <h1
                  data-testid="ai-chat-greeting"
                  className="m-0 mb-6 text-center text-[26px] font-semibold leading-[1.2] tracking-[-0.025em] text-balance min-[960px]:text-[30px]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {greetingText}
                </h1>

                <div ref={composerFlipWrapRef} className="w-full">
                  <AiChatComposer
                    courses={courses}
                    lectures={lectures}
                    scope={scope}
                    thinkingPreset={thinkingPreset}
                    value={draft}
                    isGenerating={isGenerating}
                    docked={false}
                    inputRef={composerInputRef}
                    onChangeValue={setDraft}
                    onChangeScope={handleScopeChange}
                    onChangeThinkingPreset={handleThinkingChange}
                    onSubmit={handleSubmitComposer}
                    onStop={handleStopGenerating}
                  />
                </div>

                {sourceRemovedNotice ? (
                  <p
                    role="status"
                    data-testid="ai-chat-source-removed-notice"
                    className="m-0 mt-3 text-center text-[12.5px] font-medium"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {t('aiChat.sourceRemovedNotice')}
                  </p>
                ) : null}

                {errorText ? (
                  <p
                    role="alert"
                    className="m-0 mt-3 text-center text-[13px] font-medium"
                    style={{ color: 'var(--danger-text)' }}
                  >
                    {errorText}
                  </p>
                ) : null}
              </div>
            </div>
          ) : (
            /* State B: Active Conversation State */
            <>
              <div
                ref={scrollRef}
                data-testid="ai-chat-messages"
                onScroll={handleScrollViewport}
                className="kl-scroll-subtle kl-pane-glide-content flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 pt-6 pb-8 sm:px-6"
              >
                <div className="mx-auto flex w-full max-w-[760px] shrink-0 flex-col gap-6">
                  {sourceRemovedNotice ? (
                    <div
                      role="status"
                      data-testid="ai-chat-source-removed-notice"
                      className="shrink-0 rounded-[10px] px-3.5 py-2 text-[12.5px] font-medium"
                      style={{
                        backgroundColor: 'var(--bg-subtle)',
                        color: 'var(--text-secondary)',
                        border: '1px solid var(--border-hairline)',
                      }}
                    >
                      {t('aiChat.sourceRemovedNotice')}
                    </div>
                  ) : null}

                  {activeTurns.map((turn, idx) => {
                    if (turn.role === 'user') {
                      const isEditingThis = editingTurnIndex === idx;
                      return (
                        <div
                          key={turn.id}
                          data-testid="ai-chat-user-turn"
                          className="kl-chat-bubble-enter group flex shrink-0 flex-col items-end gap-1"
                        >
                          {isEditingThis ? (
                            <div
                              className="flex w-full max-w-[88%] flex-col gap-2 rounded-[18px] p-3"
                              style={{
                                backgroundColor: 'var(--bg-elevated)',
                                border: '1px solid var(--accent)',
                                boxShadow: '0 0 0 3px var(--accent-soft)',
                              }}
                            >
                              <textarea
                                ref={editTurnInputRef}
                                rows={3}
                                data-testid="ai-chat-edit-input"
                                aria-label={t('aiChat.editMessage')}
                                value={editingDraft}
                                onChange={(event) => setEditingDraft(event.target.value)}
                                className="kl-input-bare kl-scroll-subtle w-full resize-none bg-transparent text-[16px] leading-[1.5] outline-none min-[960px]:text-[14.5px]"
                                style={{ color: 'var(--text-primary)' }}
                              />
                              <div className="flex items-center justify-end gap-2">
                                <CustomButton
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => {
                                    setEditingTurnIndex(null);
                                    setEditingDraft('');
                                  }}
                                >
                                  {t('common.cancel')}
                                </CustomButton>
                                <CustomButton
                                  variant="primary"
                                  size="sm"
                                  disabled={editingDraft.trim().length === 0}
                                  data-testid="ai-chat-edit-submit"
                                  onClick={() => handleCommitEditTurn(idx)}
                                >
                                  {t('aiChat.saveAndResend')}
                                </CustomButton>
                              </div>
                            </div>
                          ) : (
                            <div className="flex max-w-[85%] items-start gap-1">
                              <div className="flex shrink-0 items-center opacity-100 transition-opacity duration-150 min-[960px]:opacity-0 min-[960px]:group-hover:opacity-100 min-[960px]:group-focus-within:opacity-100">
                                <Tooltip content={t('aiChat.editMessage')} placement="top">
                                  <button
                                    type="button"
                                    data-testid="ai-chat-edit-turn"
                                    aria-label={t('aiChat.editMessage')}
                                    onClick={() => {
                                      setEditingTurnIndex(idx);
                                      setEditingDraft(turn.contentMd);
                                    }}
                                    className="kl-hit-target-btn group/btn inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                                    style={{ touchAction: 'manipulation' }}
                                  >
                                    <span
                                      className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-subtle)] group-focus-visible/btn:outline-2 group-focus-visible/btn:outline-offset-1 group-focus-visible/btn:outline-[var(--accent-text)]"
                                      style={{ color: 'var(--text-secondary)' }}
                                    >
                                      <Icon name="pencil" size={14} />
                                    </span>
                                  </button>
                                </Tooltip>
                              </div>

                              <div
                                className="rounded-[20px] px-4 py-2.5"
                                style={{
                                  backgroundColor: 'var(--accent-soft)',
                                  color: 'var(--text-primary)',
                                }}
                              >
                                <p
                                  data-lecture-content="true"
                                  className="m-0 whitespace-pre-wrap text-[15px] leading-[1.55]"
                                >
                                  {turn.contentMd}
                                </p>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    }

                    const isLatestAssistant = idx === latestAssistantIndex;
                    const previousUserTurn = idx > 0 ? activeTurns[idx - 1] : undefined;
                    const hasGroundedMeta =
                      (turn.groundedSources && turn.groundedSources.length > 0) ||
                      (typeof turn.lecturesUsed === 'number' && turn.lecturesUsed > 0);
                    const hasCitations = Boolean(turn.citations && turn.citations.length > 0);

                    return (
                      <article
                        key={turn.id}
                        data-testid="ai-chat-assistant-turn"
                        className="flex min-w-0 max-w-full shrink-0 flex-col"
                      >
                        {/* Borderless Editorial AI Response */}
                        <FormattedAnswerBody
                          answerMd={turn.contentMd}
                          scopePrefix={`${scopePrefix}_${turn.id}`}
                          theme={theme}
                          editorial
                          showCodeCopy
                        />

                        {turn.aborted ? (
                          <span
                            data-testid="ai-chat-aborted-badge"
                            className="mt-2 text-[12px] font-medium"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {t('aiChat.stoppedNotice')}
                          </span>
                        ) : null}

                        {/* Grounded Source Transparency & Audio-Jumping Citations */}
                        {hasGroundedMeta || hasCitations ? (
                          <div className="mt-3 flex min-w-0 max-w-full flex-wrap items-center gap-2">
                            {hasGroundedMeta ? (
                              <GroundedSummaryChip
                                sources={turn.groundedSources ?? []}
                                lecturesUsed={turn.lecturesUsed ?? 0}
                                onOpenLecture={onOpenLecture}
                              />
                            ) : null}

                            {turn.citations?.map((cit) => {
                              const stampIdx = cit.label.lastIndexOf(' · ');
                              const titlePart =
                                stampIdx > 0 ? cit.label.slice(0, stampIdx) : cit.label;
                              const stampPart = stampIdx > 0 ? cit.label.slice(stampIdx) : '';
                              return (
                                <CustomButton
                                  key={cit.key}
                                  variant="secondary"
                                  size="sm"
                                  data-testid="ai-chat-citation"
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

                        {/* Quiet Per-Message Action Row */}
                        <div className="mt-2 flex items-center gap-0.5">
                          <Tooltip
                            content={
                              copiedTurnId === turn.id ? t('aiChat.copied') : t('aiChat.copyAnswer')
                            }
                            placement="top"
                          >
                            <button
                              type="button"
                              data-testid="ai-chat-copy"
                              aria-label={
                                copiedTurnId === turn.id
                                  ? t('aiChat.copied')
                                  : t('aiChat.copyAnswer')
                              }
                              onClick={() => handleCopyTurn(turn)}
                              className="kl-hit-target-btn group -my-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                              style={{ touchAction: 'manipulation' }}
                            >
                              <span
                                className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-subtle)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
                                style={{
                                  color:
                                    copiedTurnId === turn.id
                                      ? 'var(--success-text)'
                                      : 'var(--text-secondary)',
                                }}
                              >
                                <Icon name={copiedTurnId === turn.id ? 'check' : 'copy'} size={14} />
                              </span>
                            </button>
                          </Tooltip>

                          {isLatestAssistant && !isGenerating ? (
                            <Tooltip content={t('aiChat.regenerate')} placement="top">
                              <button
                                type="button"
                                data-testid="ai-chat-regenerate"
                                aria-label={t('aiChat.regenerate')}
                                onClick={handleRegenerateLatest}
                                className="kl-hit-target-btn group -my-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                                style={{ touchAction: 'manipulation' }}
                              >
                                <span
                                  className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-subtle)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  <Icon name="refresh-cw" size={14} />
                                </span>
                              </button>
                            </Tooltip>
                          ) : null}

                          <SaveToNoteControl
                            courses={courses}
                            lectures={lectures}
                            activeScope={scope}
                            answerMd={turn.contentMd}
                            titleHint={previousUserTurn?.contentMd}
                            onSave={onSaveAnswerToNote}
                          />
                        </div>
                      </article>
                    );
                  })}

                  {/* Optimistic Pending User Bubble + Streaming Assistant Prose */}
                  {pendingQuestion ? (
                    <>
                      <div
                        data-testid="ai-chat-pending-bubble"
                        className="kl-chat-bubble-enter flex shrink-0 justify-end"
                      >
                        <div
                          className="max-w-[85%] rounded-[20px] px-4 py-2.5"
                          style={{
                            backgroundColor: 'var(--accent-soft)',
                            color: 'var(--text-primary)',
                          }}
                        >
                          <p
                            data-lecture-content="true"
                            className="m-0 whitespace-pre-wrap text-[15px] leading-[1.55]"
                          >
                            {pendingQuestion}
                          </p>
                        </div>
                      </div>

                      {streamState?.phase === 'content' && streamState.text.trim().length > 0 ? (
                        <div
                          role="status"
                          aria-live="polite"
                          data-testid="ai-chat-streaming-body"
                          className="min-w-0 max-w-full shrink-0"
                        >
                          <FormattedAnswerBody
                            answerMd={streamState.text}
                            scopePrefix={`${scopePrefix}_stream`}
                            theme={theme}
                            editorial
                            showCodeCopy
                          />
                        </div>
                      ) : (
                        <div
                          role="status"
                          aria-live="polite"
                          data-testid="ai-chat-thinking-indicator"
                          className="shrink-0 text-[14px] font-medium"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {t('courseAsk.thinking')}
                        </div>
                      )}
                    </>
                  ) : null}
                </div>
              </div>

              {/* Floating Scroll-to-Bottom Button (when scrolled up) */}
              {showScrollBottom ? (
                <div className="pointer-events-none relative flex justify-center">
                  <div className="pointer-events-auto absolute -top-12">
                    <Tooltip content={t('aiChat.scrollToBottom')} placement="top">
                      <button
                        type="button"
                        data-testid="ai-chat-scroll-bottom"
                        aria-label={t('aiChat.scrollToBottom')}
                        onClick={() => scrollToBottom(true)}
                        className="kl-hit-target-btn group inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                        style={{ touchAction: 'manipulation' }}
                      >
                        <span
                          className="inline-flex size-[34px] items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--bg-subtle)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            color: 'var(--text-primary)',
                            border: '1px solid var(--border-hairline)',
                            boxShadow: 'var(--shadow-float)',
                          }}
                        >
                          <Icon name="arrow-down" size={16} />
                        </span>
                      </button>
                    </Tooltip>
                  </div>
                </div>
              ) : null}

              {/* Sticky Bottom Composer Dock */}
              <div
                className={
                  isCompact
                    ? 'kl-pane-glide-content shrink-0 px-3 pt-2 pb-[max(10px,env(safe-area-inset-bottom))]'
                    : 'kl-pane-glide-content shrink-0 px-6 pt-2 pb-3'
                }
                style={{ backgroundColor: 'var(--bg-canvas)' }}
              >
                {errorText ? (
                  <p
                    role="alert"
                    className="mx-auto mb-2 max-w-[760px] text-center text-[12.5px] font-medium"
                    style={{ color: 'var(--danger-text)' }}
                  >
                    {errorText}
                  </p>
                ) : null}

                <div ref={composerFlipWrapRef}>
                  <AiChatComposer
                    courses={courses}
                    lectures={lectures}
                    scope={scope}
                    thinkingPreset={thinkingPreset}
                    value={draft}
                    isGenerating={isGenerating}
                    docked={true}
                    inputRef={composerInputRef}
                    onChangeValue={setDraft}
                    onChangeScope={handleScopeChange}
                    onChangeThinkingPreset={handleThinkingChange}
                    onSubmit={handleSubmitComposer}
                    onStop={handleStopGenerating}
                  />
                </div>

                <p
                  className="mx-auto mt-2 mb-0 max-w-[760px] text-center text-[11.5px] leading-[1.35]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {t('aiChat.disclaimer')}
                </p>
              </div>
            </>
          )}
        </main>
      </div>

      {/* Mobile Library / Courses Sheet */}
      {isCompact ? (
        <MobileCoursesSheet
          open={mobileCoursesOpen}
          onClose={() => setMobileCoursesOpen(false)}
          courses={courses}
          lectures={lectures}
          starredLectureIds={starredLectureIds}
          selection={{ kind: 'ai-chat' }}
          onSelectAll={onSelectAllLectures}
          onSelectStarred={onSelectStarred}
          onSelectAiChat={() => setMobileCoursesOpen(false)}
          onSelectCourse={onSelectCourse}
          onNewCourse={onNewCourse}
        />
      ) : null}
    </div>
  );
}
