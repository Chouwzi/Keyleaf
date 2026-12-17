import { useI18n } from '../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Course, Lecture } from '../bridge-client/types';
import { CustomButton, Icon, Popover, Tooltip } from '../ui-primitives';
import { formatLectureShortMeta } from './lectureDisplay';

const SIDEBAR_WIDTH = 288;
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const SLIDE_MS = 280;

export type SessionSidebarProps = Readonly<{
  open: boolean;
  course: Course | null;
  courses?: readonly Course[];
  lectures: readonly Lecture[];
  activeLectureId: string | null;
  starredLectureIds?: ReadonlySet<string>;
  onToggle: () => void;
  onOpenHome?: () => void;
  onOpenCourseDetail?: (courseId: string) => void;
  onSelectCourse?: (courseId: string) => void;
  onSelectLecture: (lectureId: string) => void;
  onStartLecture?: (courseId: string) => void;
  onNewBlankNote?: (courseId: string) => void;
  onImportAudioFile?: (courseId: string, file: File) => void;
  isCapturing?: boolean;
  onRenameLecture: (lectureId: string, title: string) => void;
  onDeleteLecture: (lecture: Lecture) => void;
  onDeleteLectures: (lectures: readonly Lecture[]) => void;
}>;

/**
 * Left-hand session list. Floats with a small gap from the window edges,
 * slides in/out like Claude's sidebar, and every row has a "..." menu with
 * Rename / Delete / Select multiple.
 */
export function SessionSidebar({
  open,
  course,
  courses = [],
  lectures,
  activeLectureId,
  starredLectureIds,
  onToggle,
  onOpenHome,
  onOpenCourseDetail,
  onSelectCourse,
  onSelectLecture,
  onStartLecture,
  onNewBlankNote,
  onImportAudioFile,
  isCapturing = false,
  onRenameLecture,
  onDeleteLecture,
  onDeleteLectures,
}: SessionSidebarProps) {
  const { t } = useI18n();
  const [menuLectureId, setMenuLectureId] = useState<string | null>(null);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [otherCoursesOpen, setOtherCoursesOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const menuAnchorRef = useRef<HTMLButtonElement | null>(null);
  const newSessionBtnRef = useRef<HTMLButtonElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const openButtonRef = useRef<HTMLButtonElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  // `inert` keeps the collapsed sidebar's controls out of the tab order.
  useEffect(() => {
    wrapperRef.current?.toggleAttribute('inert', !open);
  }, [open]);

  const courseLectures = useMemo(
    () => (course ? lectures.filter((l) => l.courseId === course.id) : []),
    [course, lectures],
  );
  const menuLecture = courseLectures.find((l) => l.id === menuLectureId) ?? null;
  const deletable = useMemo(
    () => courseLectures.filter((l) => l.status === 'COMPLETED'),
    [courseLectures],
  );

  // Drop selections for sessions that no longer exist or are no longer deletable.
  useEffect(() => {
    setSelectedIds((prev) => {
      const deletableIds = new Set(deletable.map((l) => l.id));
      const next = new Set([...prev].filter((id) => deletableIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [deletable]);

  // Leave multi-select when the course changes or the sidebar closes.
  useEffect(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
    setRenamingId(null);
    setMenuLectureId(null);
    setNewSessionOpen(false);
  }, [course?.id, open]);

  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedIds(new Set());
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const commitRename = () => {
    if (!renamingId) return;
    const target = courseLectures.find((l) => l.id === renamingId);
    const nextTitle = renameDraft.replace(/\s+/g, ' ').trim();
    setRenamingId(null);
    if (target && nextTitle.length > 0 && nextTitle !== target.title) {
      onRenameLecture(target.id, nextTitle);
    }
  };

  const otherCourses = useMemo(
    () => courses.filter((c) => c.id !== course?.id),
    [courses, course?.id],
  );
  const lectureCountByCourse = useMemo(() => {
    const counts = new Map<string, number>();
    for (const l of lectures) {
      counts.set(l.courseId, (counts.get(l.courseId) ?? 0) + 1);
    }
    return counts;
  }, [lectures]);

  const allSelected = deletable.length > 0 && deletable.every((l) => selectedIds.has(l.id));

  return (
    <>
      {/* Wrapper reserves sidebar width when open; inner aside slides on GPU-only transform/opacity (UX-8). */}
      <div
        data-testid="session-sidebar-wrapper"
        className="relative h-full shrink-0"
        style={{
          width: open ? SIDEBAR_WIDTH : 0,
          overflow: 'visible',
          zIndex: 'var(--z-sticky)',
        }}
        aria-hidden={!open}
        ref={wrapperRef}
      >
        <aside
          aria-label={t('sessionSidebar.sessions')}
          data-testid="session-sidebar"
          className="absolute flex flex-col overflow-hidden rounded-[18px] motion-reduce:!transition-none"
          style={{
            top: 12,
            bottom: 12,
            left: 12,
            width: SIDEBAR_WIDTH - 24,
            backgroundColor: 'var(--bg-rail)',
            border: '1px solid var(--border-hairline)',
            boxShadow: 'var(--shadow-float)',
            transform: open ? 'translate3d(0, 0, 0)' : `translate3d(-${SIDEBAR_WIDTH}px, 0, 0)`,
            opacity: open ? 1 : 0,
            visibility: open ? 'visible' : 'hidden',
            pointerEvents: open ? 'auto' : 'none',
            transition: open
              ? `transform ${SLIDE_MS}ms ${EASE}, opacity 220ms ease`
              : `transform ${SLIDE_MS}ms ${EASE}, opacity 200ms ease, visibility 0s linear ${SLIDE_MS}ms`,
            willChange: 'transform, opacity',
          }}
        >
          <div
            className="flex h-[52px] shrink-0 items-center justify-between gap-2 px-3"
            style={{ borderBottom: '1px solid var(--border-hairline)' }}
          >
            {selectMode ? (
              <>
                <span
                  className="truncate text-[13.5px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {t('sessionSidebar.selectedCount', { count: selectedIds.size })}
                </span>
                <CustomButton variant="ghost" size="sm" onClick={exitSelectMode}>
                  {t('sessionSidebar.cancel')}
                </CustomButton>
              </>
            ) : (
              <>
                {course && onOpenCourseDetail ? (
                  <button
                    type="button"
                    data-testid="sidebar-course-link"
                    aria-label={t('nav.openCourse', { course: course.title })}
                    onClick={() => onOpenCourseDetail(course.id)}
                    className="flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 rounded-lg border-0 bg-transparent px-1.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: course.colorHex }}
                      />
                      <span
                        className="truncate text-[14px] font-semibold"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {course.title}
                      </span>
                    </span>
                    <Icon
                      name="chevron-right"
                      size={14}
                      className="shrink-0"
                      style={{ color: 'var(--text-muted)' }}
                    />
                  </button>
                ) : (
                  <span className="flex min-w-0 items-center gap-2">
                    {course ? (
                      <span
                        aria-hidden="true"
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: course.colorHex }}
                      />
                    ) : null}
                    <span
                      className="truncate text-[14px] font-semibold"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {course?.title ?? t('sessionSidebar.sessions')}
                    </span>
                  </span>
                )}
                <div className="flex shrink-0 items-center">
                  {course && (onStartLecture || onNewBlankNote || onImportAudioFile) ? (
                    <>
                      <Tooltip
                        content={t('sessionSidebar.newSession')}
                        placement="bottom"
                        disabled={newSessionOpen}
                      >
                        <CustomButton
                          ref={newSessionBtnRef}
                          variant="icon"
                          data-testid="sidebar-new-session"
                          aria-label={t('sessionSidebar.newSession')}
                          aria-haspopup={
                            onNewBlankNote || onImportAudioFile ? 'menu' : undefined
                          }
                          aria-expanded={
                            onNewBlankNote || onImportAudioFile ? newSessionOpen : undefined
                          }
                          className="cursor-pointer hover:!bg-[var(--bg-hover)]"
                          onClick={() => {
                            if (onNewBlankNote || onImportAudioFile) {
                              setNewSessionOpen((prev) => !prev);
                            } else if (onStartLecture && !isCapturing) {
                              onStartLecture(course.id);
                            }
                          }}
                        >
                          <Icon name="plus" size={17} />
                        </CustomButton>
                      </Tooltip>
                      {onNewBlankNote || onImportAudioFile ? (
                        <Popover
                          open={newSessionOpen}
                          onClose={() => setNewSessionOpen(false)}
                          anchorRef={newSessionBtnRef}
                          align="end"
                          placement="bottom"
                          ariaLabel={t('sessionSidebar.newSession')}
                          className="w-[210px] p-1.5"
                        >
                          <div className="flex flex-col gap-0.5" role="menu">
                            {onStartLecture ? (
                              <button
                                type="button"
                                role="menuitem"
                                data-testid="sidebar-new-record-session"
                                disabled={isCapturing}
                                onClick={() => {
                                  setNewSessionOpen(false);
                                  onStartLecture(course.id);
                                }}
                                className="flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                <Icon
                                  name="mic"
                                  size={15}
                                  style={{ color: 'var(--accent-text)' }}
                                />
                                <span>{t('sessionSidebar.recordSession')}</span>
                              </button>
                            ) : null}
                            {onNewBlankNote ? (
                              <button
                                type="button"
                                role="menuitem"
                                data-testid="sidebar-new-blank-note"
                                onClick={() => {
                                  setNewSessionOpen(false);
                                  onNewBlankNote(course.id);
                                }}
                                className="flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                <Icon
                                  name="file-text"
                                  size={15}
                                  style={{ color: 'var(--text-secondary)' }}
                                />
                                <span>{t('sessionSidebar.newBlankNote')}</span>
                              </button>
                            ) : null}
                            {onImportAudioFile ? (
                              <button
                                type="button"
                                role="menuitem"
                                data-testid="sidebar-import-audio"
                                onClick={() => {
                                  setNewSessionOpen(false);
                                  audioInputRef.current?.click();
                                }}
                                className="flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                <Icon
                                  name="upload"
                                  size={15}
                                  style={{ color: 'var(--text-secondary)' }}
                                />
                                <span>{t('sessionSidebar.importAudio')}</span>
                              </button>
                            ) : null}
                          </div>
                        </Popover>
                      ) : null}
                      {onImportAudioFile ? (
                        <input
                          ref={audioInputRef}
                          type="file"
                          accept="audio/*,.mp3,.m4a,.wav,.ogg,.webm,.aac,.flac"
                          className="sr-only"
                          tabIndex={-1}
                          aria-hidden="true"
                          onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = '';
                            if (file && course) {
                              onImportAudioFile(course.id, file);
                            }
                          }}
                        />
                      ) : null}
                    </>
                  ) : null}
                  <CustomButton
                    variant="icon"
                    aria-label={t('sessionSidebar.closeSidebar')}
                    className="cursor-pointer hover:!bg-[var(--bg-hover)]"
                    onClick={onToggle}
                  >
                    <Icon name="sidebar-toggle" size={18} />
                  </CustomButton>
                </div>
              </>
            )}
          </div>

          {onOpenHome && !selectMode ? (
            <div className="shrink-0 px-2 pt-2">
              <button
                type="button"
                data-testid="sidebar-home-link"
                onClick={onOpenHome}
                className="flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-xl border-0 bg-transparent px-2.5 text-left text-[13.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <Icon name="home" size={15} />
                <span>{t('topCourseStrip.home')}</span>
              </button>
            </div>
          ) : null}

          <div className="kl-scroll-subtle flex-1 overflow-y-auto p-2">
            {courseLectures.length === 0 ? (
              <p
                className="m-0 px-3 py-6 text-center text-[13px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {t('sessionSidebar.noSessionsYet')}
              </p>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {courseLectures.map((lecture) => {
                  const isActive = lecture.id === activeLectureId;
                  const isStarred = Boolean(starredLectureIds?.has(lecture.id));
                  const isRenaming = renamingId === lecture.id;
                  const canSelect = lecture.status === 'COMPLETED';
                  const isChecked = selectedIds.has(lecture.id);
                  return (
                    <li
                      key={lecture.id}
                      className={[
                        'group flex min-h-[48px] items-center gap-1 rounded-xl pl-2.5 pr-1',
                        'transition-colors duration-150 hover:bg-[var(--bg-hover)]',
                      ].join(' ')}
                      style={{
                        backgroundColor: isChecked
                          ? 'var(--accent-soft)'
                          : isActive
                            ? 'var(--accent-soft)'
                            : undefined,
                        border: isActive
                          ? '1px solid var(--accent-surface-border)'
                          : '1px solid transparent',
                      }}
                    >
                      {selectMode ? (
                        <CustomButton
                          variant="icon"
                          visualSize="xs"
                          role="checkbox"
                          aria-checked={isChecked}
                          aria-label={t('sessionSidebar.selectLecture', { title: lecture.title })}
                          disabled={!canSelect}
                          onClick={() => toggleSelected(lecture.id)}
                          className="mr-1"
                        >
                          {isChecked ? (
                            <Icon name="check" size={14} />
                          ) : (
                            <span
                              aria-hidden="true"
                              className="block size-3.5 rounded-[4px]"
                              style={{ border: '1.5px solid var(--border-hairline)' }}
                            />
                          )}
                        </CustomButton>
                      ) : null}

                      {isRenaming ? (
                        <input
                          ref={renameInputRef}
                          aria-label={t('sessionSidebar.sessionName')}
                          value={renameDraft}
                          maxLength={120}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={commitRename}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitRename();
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              e.stopPropagation();
                              setRenamingId(null);
                            }
                          }}
                          className="my-1 min-h-[44px] min-w-0 flex-1 rounded-lg px-2 text-[16px] outline-none focus-visible:outline-2 focus-visible:outline-[var(--accent-text)] focus-visible:outline-offset-2"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            color: 'var(--text-primary)',
                            border: '1px solid var(--accent)',
                          }}
                        />
                      ) : (
                        <button
                          type="button"
                          aria-current={isActive ? 'true' : undefined}
                          onClick={() => {
                            if (selectMode) {
                              if (canSelect) toggleSelected(lecture.id);
                              return;
                            }
                            onSelectLecture(lecture.id);
                          }}
                          className="flex min-h-[44px] min-w-0 flex-1 cursor-pointer flex-col justify-center py-1 text-left"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span
                              className="truncate text-[13.5px] font-medium"
                              style={{ color: isActive ? 'var(--accent-text)' : 'var(--text-primary)' }}
                            >
                              {lecture.title}
                            </span>
                            {isStarred ? (
                              <span
                                aria-label={t('sessionSidebar.starred')}
                                className="inline-flex shrink-0 items-center"
                                style={{ color: 'var(--warning)' }}
                              >
                                <Icon name="star" size={12} filled />
                              </span>
                            ) : null}
                          </span>
                          {lecture.status === 'RECORDING' ? (
                            <span className="mt-0.5 inline-flex items-center gap-1.5 text-[12px] font-medium">
                              <span
                                aria-hidden="true"
                                className="size-2 rounded-full"
                                style={{ backgroundColor: 'var(--record-dot)' }}
                              />
                              <span style={{ color: 'var(--text-secondary)' }}>{t('sessionSidebar.recording')}</span>
                            </span>
                          ) : lecture.status === 'PAUSED' ? (
                            <span
                              className="mt-0.5 text-[12px] font-medium"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {t('sessionSidebar.paused')}
                            </span>
                          ) : (
                            <span
                              className="mt-0.5 text-[12px] tabular-nums"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {formatLectureShortMeta(lecture)}
                            </span>
                          )}
                        </button>
                      )}

                      {!selectMode && !isRenaming ? (
                        <CustomButton
                          variant="icon"
                          aria-label={t('sessionSidebar.lectureOptions', { title: lecture.title })}
                          aria-haspopup="menu"
                          className="cursor-pointer hover:!bg-[var(--bg-subtle)]"
                          aria-expanded={menuLectureId === lecture.id}
                          onClick={(e) => {
                            menuAnchorRef.current = e.currentTarget;
                            setMenuLectureId(lecture.id);
                          }}
                        >
                          <Icon name="more-horizontal" size={16} />
                        </CustomButton>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {!selectMode && otherCourses.length > 0 && onSelectCourse ? (
            <div
              data-testid="sidebar-other-courses"
              className="shrink-0 p-2"
              style={{ borderTop: '1px solid var(--border-hairline)' }}
            >
              <button
                type="button"
                aria-expanded={otherCoursesOpen}
                onClick={() => setOtherCoursesOpen((prev) => !prev)}
                className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-lg border-0 bg-transparent px-2 text-[12px] font-semibold uppercase tracking-[0.05em] transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>{t('nav.courses')} ({otherCourses.length})</span>
                <Icon
                  name="chevron-down"
                  size={14}
                  className={`motion-safe:transition-transform motion-safe:duration-150 ${otherCoursesOpen ? 'rotate-180' : ''}`}
                />
              </button>
              {otherCoursesOpen ? (
                <ul className="kl-scroll-subtle m-0 mt-1 flex max-h-[168px] list-none flex-col gap-0.5 overflow-y-auto p-0">
                  {otherCourses.map((sibling) => (
                    <li key={sibling.id}>
                      <button
                        type="button"
                        onClick={() => onSelectCourse(sibling.id)}
                        className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-lg border-0 bg-transparent px-2.5 text-left text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            aria-hidden="true"
                            className="size-2 shrink-0 rounded-full"
                            style={{ backgroundColor: sibling.colorHex }}
                          />
                          <span className="truncate">{sibling.title}</span>
                        </span>
                        <span
                          className="shrink-0 text-[11.5px] tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {lectureCountByCourse.get(sibling.id) ?? 0}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {selectMode ? (
            <div
              className="flex shrink-0 items-center justify-between gap-2 px-3 py-2.5"
              style={{ borderTop: '1px solid var(--border-hairline)' }}
            >
              <CustomButton
                variant="ghost"
                size="sm"
                disabled={deletable.length === 0}
                onClick={() =>
                  setSelectedIds(allSelected ? new Set() : new Set(deletable.map((l) => l.id)))
                }
              >
                {allSelected ? t('sessionSidebar.clearAll') : t('sessionSidebar.selectAll')}
              </CustomButton>
              <CustomButton
                variant="danger"
                size="sm"
                disabled={selectedIds.size === 0}
                onClick={() => {
                  const targets = courseLectures.filter(
                    (l) => l.status === 'COMPLETED' && selectedIds.has(l.id),
                  );
                  if (targets.length > 0) onDeleteLectures(targets);
                }}
              >
                <Icon name="trash" size={16} />
                <span>{t('sessionSidebar.delete')}{selectedIds.size > 0 ? ` (${selectedIds.size})` : ''}</span>
              </CustomButton>
            </div>
          ) : null}

          <Popover
            open={menuLecture !== null}
            onClose={() => setMenuLectureId(null)}
            anchorRef={menuAnchorRef}
            ariaLabel={t('sessionSidebar.sessionOptions')}
            align="start"
            className="w-[200px]"
          >
            {menuLecture ? (
              <div className="flex flex-col gap-1" role="menu">
                <CustomButton
                  variant="ghost"
                  role="menuitem"
                  className="w-full justify-start hover:!bg-[var(--bg-hover)]"
                  onClick={() => {
                    setRenameDraft(menuLecture.title);
                    setRenamingId(menuLecture.id);
                    setMenuLectureId(null);
                  }}
                >
                  <Icon name="pencil" size={16} />
                  <span>{t('sessionSidebar.rename')}</span>
                </CustomButton>
                <CustomButton
                  variant="ghost"
                  role="menuitem"
                  className="w-full justify-start hover:!bg-[var(--bg-hover)]"
                  onClick={() => {
                    const id = menuLecture.id;
                    setMenuLectureId(null);
                    setSelectMode(true);
                    setSelectedIds(menuLecture.status === 'COMPLETED' ? new Set([id]) : new Set());
                  }}
                >
                  <Icon name="check" size={16} />
                  <span>{t('sessionSidebar.selectMultiple')}</span>
                </CustomButton>
                <CustomButton
                  variant="ghost"
                  role="menuitem"
                  className="w-full justify-start hover:!bg-[var(--bg-hover)]"
                  disabled={menuLecture.status !== 'COMPLETED'}
                  style={{ color: 'var(--danger-text)' }}
                  onClick={() => {
                    const target = menuLecture;
                    setMenuLectureId(null);
                    onDeleteLecture(target);
                  }}
                >
                  <Icon name="trash" size={16} />
                  <span>{t('sessionSidebar.delete')}</span>
                </CustomButton>
                {menuLecture.status !== 'COMPLETED' ? (
                  <span
                    className="px-3 pb-1 text-[12px]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {t('sessionSidebar.stopRecordingBeforeDeleting')}
                  </span>
                ) : null}
              </div>
            ) : null}
          </Popover>
        </aside>
      </div>

      {/* Reopen button, only visible while the sidebar is collapsed. */}
      <button
        ref={openButtonRef}
        type="button"
        aria-label={t('sessionSidebar.openSidebar')}
        data-testid="session-sidebar-open"
        tabIndex={open ? -1 : 0}
        onClick={onToggle}
        className="absolute z-[var(--z-sticky)] inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-xl transition-[opacity,transform,background-color] duration-200 hover:scale-105 hover:bg-[var(--bg-hover)] motion-reduce:transition-none"
        style={{
          top: 12,
          left: 12,
          color: 'var(--text-secondary)',
          backgroundColor: 'var(--bg-rail)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-float)',
          opacity: open ? 0 : 1,
          pointerEvents: open ? 'none' : 'auto',
          transform: open ? 'translateX(-8px)' : 'translateX(0)',
        }}
      >
        <Icon name="sidebar-toggle" size={18} />
      </button>
    </>
  );
}
