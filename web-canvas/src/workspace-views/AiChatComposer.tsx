import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import {
  foldVietnameseText,
  type AiChatScope,
  type AiChatThinkingPreset,
  type Course,
  type Lecture,
} from '../bridge-client';
import { useI18n } from '../i18n';
import { Icon, Popover, Tooltip } from '../ui-primitives';

export interface AiChatComposerProps {
  courses: readonly Course[];
  lectures: readonly Lecture[];
  scope: AiChatScope;
  thinkingPreset: AiChatThinkingPreset;
  value: string;
  isGenerating: boolean;
  docked: boolean;
  disabled?: boolean;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  onChangeValue: (next: string) => void;
  onChangeScope: (next: AiChatScope) => void;
  onChangeThinkingPreset: (next: AiChatThinkingPreset) => void;
  onSubmit: () => void;
  onStop: () => void;
}

const MAX_TEXTAREA_HEIGHT_PX = 168;

export function AiChatComposer({
  courses,
  lectures,
  scope,
  thinkingPreset,
  value,
  isGenerating,
  docked,
  disabled = false,
  inputRef: externalInputRef,
  onChangeValue,
  onChangeScope,
  onChangeThinkingPreset,
  onSubmit,
  onStop,
}: AiChatComposerProps) {
  const { t } = useI18n();
  const internalInputRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = externalInputRef ?? internalInputRef;
  const scopeBtnRef = useRef<HTMLButtonElement | null>(null);
  const thinkingBtnRef = useRef<HTMLButtonElement | null>(null);
  const scopePopoverId = useId();
  const thinkingPopoverId = useId();

  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false);
  const [courseFilter, setCourseFilter] = useState('');
  const [drillCourseId, setDrillCourseId] = useState<string | null>(null);

  const courseById = useMemo(() => {
    const map = new Map<string, Course>();
    for (const c of courses) map.set(c.id, c);
    return map;
  }, [courses]);

  const lectureById = useMemo(() => {
    const map = new Map<string, Lecture>();
    for (const l of lectures) map.set(l.id, l);
    return map;
  }, [lectures]);

  const lecturesByCourse = useMemo(() => {
    const map = new Map<string, Lecture[]>();
    for (const lec of lectures) {
      const list = map.get(lec.courseId) ?? [];
      list.push(lec);
      map.set(lec.courseId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => b.startedAt - a.startedAt);
    }
    return map;
  }, [lectures]);

  const filteredCourses = useMemo(() => {
    const q = foldVietnameseText(courseFilter).trim();
    if (!q) return courses;
    return courses.filter((c) => foldVietnameseText(c.title).includes(q));
  }, [courses, courseFilter]);

  // Auto-grow textarea height smoothly without exceeding 168px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextH = Math.min(Math.max(el.scrollHeight, 40), MAX_TEXTAREA_HEIGHT_PX);
    el.style.height = `${nextH}px`;
  }, [value, textareaRef]);

  // Reset drill-down state whenever scope popover closes
  useEffect(() => {
    if (!scopeMenuOpen) {
      setDrillCourseId(null);
      setCourseFilter('');
    }
  }, [scopeMenuOpen]);

  const activeCourse =
    scope.kind === 'course' || scope.kind === 'lecture'
      ? courseById.get(scope.courseId) ?? null
      : null;
  const activeLecture =
    scope.kind === 'lecture' ? lectureById.get(scope.lectureId) ?? null : null;

  let scopeLabel = t('aiChat.scopeGeneral');
  let placeholder = t('aiChat.placeholderGeneral');
  if (scope.kind === 'library') {
    scopeLabel = t('aiChat.scopeAllCourses');
    placeholder = t('aiChat.placeholderLibrary');
  } else if (scope.kind === 'course' && activeCourse) {
    scopeLabel = activeCourse.title;
    placeholder = t('aiChat.placeholderCourse', { course: activeCourse.title });
  } else if (scope.kind === 'lecture' && activeLecture) {
    scopeLabel = activeLecture.title;
    placeholder = t('aiChat.placeholderLecture', { lecture: activeLecture.title });
  }

  const isPinnedScope = scope.kind === 'course' || scope.kind === 'lecture';
  const canSend = !disabled && !isGenerating && value.trim().length > 0;
  const popoverPlacement: 'top' | 'bottom' = docked ? 'top' : 'bottom';

  const thinkingLabel =
    thinkingPreset === 'fast'
      ? t('aiChat.thinkingFast')
      : thinkingPreset === 'deep'
        ? t('aiChat.thinkingDeep')
        : t('aiChat.thinkingAuto');

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (isGenerating) {
      onStop();
      return;
    }
    if (!canSend) return;
    onSubmit();
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') return;
    if (event.shiftKey) return;
    // Guard Vietnamese Telex / VNI / CJK IME composition events
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (canSend) {
      onSubmit();
    }
  };

  const selectScope = (next: AiChatScope) => {
    onChangeScope(next);
    setScopeMenuOpen(false);
    textareaRef.current?.focus();
  };

  const drilledCourse = drillCourseId ? courseById.get(drillCourseId) ?? null : null;
  const drilledLectures = drillCourseId ? lecturesByCourse.get(drillCourseId) ?? [] : [];

  return (
    <div className={`mx-auto w-full ${docked ? 'max-w-[760px]' : 'max-w-[720px]'}`}>
      <form
        onSubmit={handleFormSubmit}
        data-testid="ai-chat-composer"
        data-docked={docked ? 'true' : 'false'}
        className="flex min-h-[56px] w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-[24px] border px-2.5 pt-2 pb-1.5 transition-[border-color,box-shadow] duration-150 focus-within:border-[var(--accent)] focus-within:shadow-[0_0_0_3px_var(--accent-soft)] sm:flex-nowrap sm:items-end sm:gap-1.5 sm:rounded-[28px] sm:px-2 sm:py-1.5"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          borderColor: 'var(--border-hairline)',
          boxShadow: 'var(--shadow-float)',
        }}
      >
        {/* Leading 4-Scope Picker Chip */}
        <button
          ref={scopeBtnRef}
          type="button"
          data-testid="ai-chat-scope-trigger"
          aria-haspopup="dialog"
          aria-expanded={scopeMenuOpen}
          aria-controls={scopeMenuOpen ? scopePopoverId : undefined}
          aria-label={t('aiChat.scopePickerAria')}
          disabled={disabled}
          onClick={() => {
            setThinkingMenuOpen(false);
            setScopeMenuOpen((prev) => !prev);
          }}
          className="kl-hit-target-btn group order-2 mr-auto inline-flex min-h-[44px] max-w-[184px] shrink-0 cursor-pointer items-center border-0 bg-transparent p-0 sm:order-1 sm:mr-0 sm:max-w-[196px]"
          style={{ touchAction: 'manipulation' }}
        >
          <span
            className="inline-flex h-[34px] max-w-full items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
            style={
              isPinnedScope
                ? {
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent-text)',
                  }
                : {
                    backgroundColor: 'var(--bg-subtle)',
                    color: 'var(--text-primary)',
                  }
            }
          >
            {activeCourse ? (
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: activeCourse.colorHex }}
              />
            ) : (
              <Icon
                name={scope.kind === 'general' ? 'message-square' : 'sparkles'}
                size={13}
                className="shrink-0"
                style={{
                  color: scope.kind === 'library' ? 'var(--accent-text)' : 'var(--text-secondary)',
                }}
              />
            )}
            <span className="min-w-0 truncate">{scopeLabel}</span>
            <Icon name="chevron-down" size={12} className="shrink-0 opacity-70" />
          </span>
        </button>

        {/* Auto-Growing IME-Safe Textarea */}
        <textarea
          ref={textareaRef}
          rows={1}
          data-testid="ai-chat-input"
          aria-label={placeholder}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          onChange={(event) => onChangeValue(event.target.value)}
          onKeyDown={handleTextareaKeyDown}
          className="kl-input-bare kl-scroll-subtle order-1 min-h-[40px] max-h-[168px] w-full min-w-0 basis-full resize-none bg-transparent px-1.5 py-1.5 text-[16px] leading-[1.45] outline-none placeholder:text-[var(--text-muted)] sm:order-2 sm:w-auto sm:basis-auto sm:flex-1 sm:py-2 min-[960px]:text-[14.5px]"
          style={{ color: 'var(--text-primary)' }}
        />

        {/* Trailing Thinking Preset Pill */}
        <button
          ref={thinkingBtnRef}
          type="button"
          data-testid="ai-chat-thinking-trigger"
          aria-haspopup="dialog"
          aria-expanded={thinkingMenuOpen}
          aria-controls={thinkingMenuOpen ? thinkingPopoverId : undefined}
          aria-label={t('aiChat.thinkingLabel')}
          disabled={disabled}
          onClick={() => {
            setScopeMenuOpen(false);
            setThinkingMenuOpen((prev) => !prev);
          }}
          className="kl-hit-target-btn group order-3 inline-flex min-h-[44px] shrink-0 cursor-pointer items-center border-0 bg-transparent p-0"
          style={{ touchAction: 'manipulation' }}
        >
          <span
            className="inline-flex h-[30px] items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
            style={
              thinkingPreset === 'deep'
                ? {
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent-text)',
                  }
                : {
                    color: 'var(--text-secondary)',
                  }
            }
          >
            <span>{thinkingLabel}</span>
            <Icon name="chevron-down" size={11} className="shrink-0 opacity-70" />
          </span>
        </button>

        {/* Circular Send / Stop Button */}
        <Tooltip
          content={isGenerating ? t('aiChat.stopGenerating') : t('lectureAssistantPanel.sendQuestion')}
          placement="top"
          wrapperClassName="order-4 shrink-0"
        >
          <button
            type={isGenerating ? 'button' : 'submit'}
            data-testid="ai-chat-send"
            data-generating={isGenerating ? 'true' : 'false'}
            disabled={!isGenerating && !canSend}
            aria-label={
              isGenerating ? t('aiChat.stopGenerating') : t('lectureAssistantPanel.sendQuestion')
            }
            onClick={isGenerating ? onStop : undefined}
            className="kl-hit-target-btn group inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 disabled:cursor-not-allowed"
            style={{ touchAction: 'manipulation' }}
          >
            <span
              className="inline-flex size-[36px] items-center justify-center rounded-full transition-colors duration-150 group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
              style={
                isGenerating
                  ? {
                      backgroundColor: 'var(--bg-subtle)',
                      color: 'var(--text-primary)',
                      border: '1px solid var(--border-hairline)',
                    }
                  : canSend
                    ? {
                        backgroundColor: 'var(--accent)',
                        color: '#ffffff',
                      }
                    : {
                        backgroundColor: 'var(--bg-subtle)',
                        color: 'var(--text-muted)',
                      }
              }
            >
              {isGenerating ? (
                <Icon name="stop" size={14} filled />
              ) : (
                <Icon name="arrow-up" size={16} strokeWidth={2.2} />
              )}
            </span>
          </button>
        </Tooltip>
      </form>

      {/* 4-Scope Picker Popover */}
      <Popover
        id={scopePopoverId}
        open={scopeMenuOpen}
        onClose={() => setScopeMenuOpen(false)}
        anchorRef={scopeBtnRef}
        ariaLabel={t('aiChat.scopePickerAria')}
        align="start"
        placement={popoverPlacement}
        offsetPx={8}
        maxHeight="min(360px, 50dvh)"
        focusFirst
        className="w-[min(300px,calc(100vw-32px))] p-1.5"
      >
        <div className="flex flex-col gap-0.5" data-testid="ai-chat-scope-popover">
          {drilledCourse ? (
            <>
              <button
                type="button"
                data-testid="ai-chat-scope-back"
                onClick={() => setDrillCourseId(null)}
                className="kl-focus-ring flex min-h-[44px] w-full cursor-pointer items-center gap-2 rounded-[8px] border-0 bg-transparent px-2 py-1.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                style={{ color: 'var(--accent-text)', touchAction: 'manipulation' }}
              >
                <Icon name="chevron-left" size={14} className="shrink-0" />
                <span className="truncate">{t('aiChat.scopeBack')}</span>
              </button>

              <div
                className="my-1 h-px w-full"
                style={{ backgroundColor: 'var(--border-hairline)' }}
              />

              <span
                className="px-2.5 py-1 text-[11.5px] font-semibold"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('aiChat.scopeLecturesIn', { course: drilledCourse.title })}
              </span>

              {drilledLectures.length === 0 ? (
                <p className="m-0 px-2.5 py-3 text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
                  {t('aiChat.scopeNoLectures')}
                </p>
              ) : (
                drilledLectures.map((lec) => {
                  const selected =
                    scope.kind === 'lecture' &&
                    scope.courseId === drilledCourse.id &&
                    scope.lectureId === lec.id;
                  return (
                    <button
                      key={lec.id}
                      type="button"
                      data-testid={`ai-chat-scope-option-lecture-${lec.id}`}
                      aria-pressed={selected}
                      onClick={() =>
                        selectScope({
                          kind: 'lecture',
                          courseId: drilledCourse.id,
                          lectureId: lec.id,
                        })
                      }
                      className="kl-focus-ring flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 px-2.5 py-2 text-left text-[13px] transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                      style={{
                        backgroundColor: selected ? 'var(--accent-soft)' : 'transparent',
                        color: selected ? 'var(--accent-text)' : 'var(--text-primary)',
                        touchAction: 'manipulation',
                      }}
                    >
                      <span className="min-w-0 truncate font-medium">{lec.title}</span>
                      {selected ? <Icon name="check" size={14} className="shrink-0" /> : null}
                    </button>
                  );
                })
              )}
            </>
          ) : (
            <>
              {lectures.length > 0 ? (
                <button
                  type="button"
                  data-testid="ai-chat-scope-option-library"
                  aria-pressed={scope.kind === 'library'}
                  onClick={() => selectScope({ kind: 'library' })}
                  className="kl-focus-ring flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 px-2.5 py-2 text-left text-[13px] transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                  style={{
                    backgroundColor:
                      scope.kind === 'library' ? 'var(--accent-soft)' : 'transparent',
                    color: scope.kind === 'library' ? 'var(--accent-text)' : 'var(--text-primary)',
                    touchAction: 'manipulation',
                  }}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon name="sparkles" size={14} className="shrink-0" />
                    <span className="truncate font-medium">{t('aiChat.scopeAllCourses')}</span>
                  </span>
                  <span
                    className="shrink-0 font-mono text-[11.5px] tabular-nums"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {lectures.length}
                  </span>
                </button>
              ) : null}

              <button
                type="button"
                data-testid="ai-chat-scope-option-general"
                aria-pressed={scope.kind === 'general'}
                onClick={() => selectScope({ kind: 'general' })}
                className="kl-focus-ring flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 px-2.5 py-2 text-left transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                style={{
                  backgroundColor: scope.kind === 'general' ? 'var(--accent-soft)' : 'transparent',
                  color: scope.kind === 'general' ? 'var(--accent-text)' : 'var(--text-primary)',
                  touchAction: 'manipulation',
                }}
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="flex items-center gap-2 text-[13px] font-medium">
                    <Icon name="message-square" size={14} className="shrink-0" />
                    <span className="truncate">{t('aiChat.scopeGeneral')}</span>
                  </span>
                  <span
                    className="pl-[22px] text-[11.5px] leading-[1.3]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {t('aiChat.scopeGeneralDesc')}
                  </span>
                </span>
                {scope.kind === 'general' ? (
                  <Icon name="check" size={14} className="shrink-0" />
                ) : null}
              </button>

              {courses.length > 0 ? (
                <>
                  <div
                    className="my-1 h-px w-full"
                    style={{ backgroundColor: 'var(--border-hairline)' }}
                  />

                  {courses.length >= 5 ? (
                    <div
                      className="kl-focus-ring mb-1 flex h-[38px] items-center gap-1.5 rounded-[8px] border border-transparent px-2.5"
                      style={{ backgroundColor: 'var(--bg-subtle)' }}
                    >
                      <Icon
                        name="search"
                        size={13}
                        className="shrink-0"
                        style={{ color: 'var(--text-secondary)' }}
                      />
                      <input
                        type="text"
                        value={courseFilter}
                        onChange={(event) => setCourseFilter(event.target.value)}
                        placeholder={t('home.filterCoursesPlaceholder')}
                        aria-label={t('home.filterCoursesPlaceholder')}
                        className="kl-input-bare h-[44px] min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-[var(--text-muted)] min-[960px]:text-[13px]"
                        style={{ color: 'var(--text-primary)' }}
                      />
                    </div>
                  ) : null}

                  {filteredCourses.map((course) => {
                    const count = lecturesByCourse.get(course.id)?.length ?? 0;
                    const selected = scope.kind === 'course' && scope.courseId === course.id;
                    return (
                      <div key={course.id} className="flex items-center gap-0.5">
                        <button
                          type="button"
                          data-testid={`ai-chat-scope-option-course-${course.id}`}
                          aria-pressed={selected}
                          onClick={() => selectScope({ kind: 'course', courseId: course.id })}
                          className="kl-focus-ring flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 px-2.5 py-2 text-left text-[13px] transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                          style={{
                            backgroundColor: selected ? 'var(--accent-soft)' : 'transparent',
                            color: selected ? 'var(--accent-text)' : 'var(--text-primary)',
                            touchAction: 'manipulation',
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              aria-hidden="true"
                              className="size-2 shrink-0 rounded-full"
                              style={{ backgroundColor: course.colorHex }}
                            />
                            <span className="truncate font-medium">{course.title}</span>
                          </span>
                          <span
                            className="shrink-0 font-mono text-[11.5px] tabular-nums"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {count}
                          </span>
                        </button>
                        {count > 0 ? (
                          <button
                            type="button"
                            data-testid={`ai-chat-scope-drill-${course.id}`}
                            aria-label={t('aiChat.scopeLecturesIn', { course: course.title })}
                            onClick={() => setDrillCourseId(course.id)}
                            className="kl-hit-target-btn group inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                            style={{ touchAction: 'manipulation' }}
                          >
                            <span
                              className="inline-flex size-[30px] items-center justify-center rounded-[7px] transition-colors duration-150 hover:bg-[var(--bg-subtle)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              <Icon name="chevron-right" size={14} />
                            </span>
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </>
              ) : null}
            </>
          )}
        </div>
      </Popover>

      {/* Response Depth / Thinking Popover */}
      <Popover
        id={thinkingPopoverId}
        open={thinkingMenuOpen}
        onClose={() => setThinkingMenuOpen(false)}
        anchorRef={thinkingBtnRef}
        ariaLabel={t('aiChat.thinkingLabel')}
        align="end"
        placement={popoverPlacement}
        offsetPx={8}
        focusFirst
        className="w-[176px] p-1.5"
      >
        <div className="flex flex-col gap-0.5" data-testid="ai-chat-thinking-popover">
          <span
            className="px-2.5 py-1 text-[11.5px] font-semibold"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('aiChat.thinkingLabel')}
          </span>
          {(
            [
              { value: 'auto', label: t('aiChat.thinkingAuto') },
              { value: 'fast', label: t('aiChat.thinkingFast') },
              { value: 'deep', label: t('aiChat.thinkingDeep') },
            ] as const
          ).map((option) => {
            const active = thinkingPreset === option.value;
            return (
              <button
                key={option.value}
                type="button"
                data-testid={`ai-chat-thinking-option-${option.value}`}
                aria-pressed={active}
                onClick={() => {
                  onChangeThinkingPreset(option.value);
                  setThinkingMenuOpen(false);
                  textareaRef.current?.focus();
                }}
                className="kl-focus-ring flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 px-2.5 py-2 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                style={{
                  backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                  color: active ? 'var(--accent-text)' : 'var(--text-primary)',
                  touchAction: 'manipulation',
                }}
              >
                <span>{option.label}</span>
                {active ? <Icon name="check" size={14} className="shrink-0" /> : null}
              </button>
            );
          })}
        </div>
      </Popover>
    </div>
  );
}
