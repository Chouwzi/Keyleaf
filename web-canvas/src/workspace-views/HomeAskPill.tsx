import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { LIBRARY_QA_SCOPE_ID, type Course, type Lecture } from '../bridge-client';
import { useI18n } from '../i18n';
import { Icon, Popover } from '../ui-primitives';

export type HomeAskPillProps = Readonly<{
  courses: readonly Course[];
  lectures: readonly Lecture[];
  selectedScopeId: string;
  onChangeScopeId: (scopeId: string) => void;
  existingTurnCount: number;
  inspectorOpen: boolean;
  onReopenInspector: () => void;
  onSubmitQuestion: (scopeId: string, question: string) => void;
}>;

export function HomeAskPill({
  courses,
  lectures,
  selectedScopeId,
  onChangeScopeId,
  existingTurnCount,
  inspectorOpen,
  onReopenInspector,
  onSubmitQuestion,
}: HomeAskPillProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const scopeBtnRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const scopePopoverId = useId();

  const lectureCountByCourse = useMemo(() => {
    const map = new Map<string, number>();
    for (const lec of lectures) {
      map.set(lec.courseId, (map.get(lec.courseId) ?? 0) + 1);
    }
    return map;
  }, [lectures]);

  // Guardrail S2: hide HomeAskPill when there are no lectures yet
  if (lectures.length === 0) return null;

  const selectedCourse =
    selectedScopeId === LIBRARY_QA_SCOPE_ID
      ? null
      : courses.find((c) => c.id === selectedScopeId) ?? null;

  const effectiveScopeId = selectedCourse ? selectedCourse.id : LIBRARY_QA_SCOPE_ID;
  const scopeLabel = selectedCourse ? selectedCourse.title : t('courseAsk.allCourses');
  const placeholder = selectedCourse
    ? t('courseAsk.placeholder', { course: selectedCourse.title })
    : t('courseAsk.allCoursesPlaceholder');
  const canSend = draft.trim().length > 0;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    setDraft('');
    onSubmitQuestion(effectiveScopeId, trimmed);
  };

  return (
    <div className="flex w-full items-center gap-2" data-testid="home-ask-pill-row">
      <form
        onSubmit={handleSubmit}
        data-testid="home-ask-pill"
        className="kl-focus-ring flex h-[52px] min-w-0 flex-1 items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-elevated)] pl-2 pr-1.5 shadow-[var(--shadow-sm)] transition-colors duration-150 focus-within:border-[var(--accent-surface-border)]"
      >
        <button
          ref={scopeBtnRef}
          type="button"
          data-testid="home-ask-scope-trigger"
          aria-haspopup="dialog"
          aria-expanded={scopeMenuOpen}
          aria-controls={scopeMenuOpen ? scopePopoverId : undefined}
          aria-label={t('courseAsk.scopePickerAria')}
          onClick={() => setScopeMenuOpen((prev) => !prev)}
          className="kl-hit-target-btn group -my-0.5 inline-flex min-h-[44px] max-w-[96px] shrink-0 cursor-pointer items-center border-0 bg-transparent p-0 sm:max-w-[148px]"
          style={{ touchAction: 'manipulation' }}
        >
          <span
            className="inline-flex h-[34px] max-w-full items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-primary)',
            }}
          >
            {selectedCourse ? (
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: selectedCourse.colorHex }}
              />
            ) : (
              <Icon
                name="sparkles"
                size={13}
                aria-hidden="true"
                className="shrink-0"
                style={{ color: 'var(--accent-text)' }}
              />
            )}
            <span className="min-w-0 truncate">{scopeLabel}</span>
            <Icon name="chevron-down" size={12} aria-hidden="true" className="shrink-0 opacity-70" />
          </span>
        </button>

        <span
          aria-hidden="true"
          className="h-5 w-px shrink-0"
          style={{ backgroundColor: 'var(--border-hairline)' }}
        />

        <input
          ref={inputRef}
          type="text"
          data-testid="home-ask-input"
          aria-label={placeholder}
          placeholder={placeholder}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          className="kl-input-bare h-[44px] min-h-[44px] min-w-0 flex-1 bg-transparent px-1.5 py-[11px] text-[16px] leading-[22px] outline-none placeholder:text-[var(--text-muted)] min-[960px]:text-[14px]"
          style={{ color: 'var(--text-primary)' }}
        />

        {existingTurnCount > 0 && !inspectorOpen ? (
          <button
            type="button"
            data-testid="home-ask-reopen-chip"
            aria-label={t('courseAsk.reopenThread', { count: existingTurnCount })}
            onClick={onReopenInspector}
            className="kl-hit-target-btn group inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
            style={{ touchAction: 'manipulation' }}
          >
            <span
              className="inline-flex h-[32px] items-center gap-1 rounded-full px-2 text-[12px] font-medium tabular-nums transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)] sm:px-2.5"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent-text)',
              }}
            >
              <Icon name="sparkles" size={12} aria-hidden="true" className="shrink-0" />
              <span>{existingTurnCount}</span>
            </span>
          </button>
        ) : null}

        <button
          type="submit"
          data-testid="home-ask-submit"
          disabled={!canSend}
          aria-label={t('lectureAssistantPanel.sendQuestion')}
          className="kl-hit-target-btn group inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 disabled:cursor-not-allowed"
          style={{ touchAction: 'manipulation' }}
        >
          <span
            className="inline-flex size-[36px] items-center justify-center rounded-full transition-colors duration-150 group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
            style={{
              backgroundColor: canSend ? 'var(--accent)' : 'var(--bg-subtle)',
              color: canSend ? '#ffffff' : 'var(--text-muted)',
            }}
          >
            <Icon name="arrow-up" size={16} strokeWidth={2.2} />
          </span>
        </button>
      </form>

      <Popover
        id={scopePopoverId}
        open={scopeMenuOpen}
        onClose={() => setScopeMenuOpen(false)}
        anchorRef={scopeBtnRef}
        ariaLabel={t('courseAsk.scopePickerAria')}
        align="start"
        placement="bottom"
        offsetPx={8}
        focusFirst
        className="w-[260px] p-1.5"
      >
        <div className="flex flex-col gap-0.5" data-testid="home-ask-scope-menu">
          <button
            type="button"
            data-testid="home-ask-scope-all"
            aria-pressed={effectiveScopeId === LIBRARY_QA_SCOPE_ID}
            onClick={() => {
              onChangeScopeId(LIBRARY_QA_SCOPE_ID);
              setScopeMenuOpen(false);
              inputRef.current?.focus();
            }}
            className="kl-focus-ring flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
            style={{
              backgroundColor:
                effectiveScopeId === LIBRARY_QA_SCOPE_ID ? 'var(--accent-soft)' : 'transparent',
              color:
                effectiveScopeId === LIBRARY_QA_SCOPE_ID
                  ? 'var(--accent-text)'
                  : 'var(--text-primary)',
              touchAction: 'manipulation',
            }}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Icon name="sparkles" size={14} className="shrink-0" />
              <span className="truncate font-medium">{t('courseAsk.allCourses')}</span>
            </span>
            <span
              className="shrink-0 font-mono text-[11.5px] tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              {lectures.length}
            </span>
          </button>

          {courses.length > 0 ? (
            <div
              className="my-1 h-px w-full"
              style={{ backgroundColor: 'var(--border-hairline)' }}
            />
          ) : null}

          {courses.map((course) => {
            const count = lectureCountByCourse.get(course.id) ?? 0;
            const selected = effectiveScopeId === course.id;
            return (
              <button
                key={course.id}
                type="button"
                data-testid={`home-ask-scope-${course.id}`}
                aria-pressed={selected}
                onClick={() => {
                  onChangeScopeId(course.id);
                  setScopeMenuOpen(false);
                  inputRef.current?.focus();
                }}
                className="kl-focus-ring flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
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
            );
          })}
        </div>
      </Popover>
    </div>
  );
}
