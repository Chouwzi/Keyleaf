import { useEffect, useRef, useState } from 'react';
import type { AppTheme, Course, Lecture, NoteBlock, SearchHit } from '../bridge-client/types';
import { formatTimestampMs } from '../living-editor';
import { CustomButton, getFocusableElements, Icon, KeyleafLogo, Popover, trapTabKey } from '../ui-primitives';
import { extractCleanOutlineItems } from './studioOutline';
import { usePublicSearchHits } from './NotePrivacyControls';
import { formatLectureShortMeta, renderHighlightedSnippet } from './lectureDisplay';
import type { UserProfile } from './useWorkspaceStorage';

export type CourseSidebarProps = Readonly<{
  open: boolean;
  isCompact: boolean;
  compactAndroid?: boolean;
  courses: readonly Course[];
  activeCourseId: string | null;
  lectures: readonly Lecture[];
  activeLectureId: string | null;
  blocks?: readonly NoteBlock[];
  theme: AppTheme;
  searchQuery: string;
  searchHits: readonly SearchHit[];
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  userProfile?: UserProfile;
  starredLectureIds?: ReadonlySet<string>;
  onClose: () => void;
  onOpenHome?: () => void;
  onOpenCourseDetail?: (courseId: string) => void;
  onOpenAccount?: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
  onNewCourse: () => void;
  onEditCourse: (course: Course) => void;
  onDeleteCourse: (course: Course) => void;
  onSelectCourse: (courseId: string) => void;
  onSelectLecture: (lectureId: string) => void;
  onDeleteLecture: (lecture: Lecture) => void;
  onSelectHeading?: (blockId: string) => void;
  onSearchChange: (query: string) => void;
  onSelectSearchHit: (hit: SearchHit) => void;
}>;

export function CourseSidebar({
  open,
  isCompact,
  compactAndroid = false,
  courses,
  activeCourseId,
  lectures,
  activeLectureId,
  blocks = [],
  theme,
  searchQuery,
  searchHits,
  searchInputRef,
  userProfile,
  starredLectureIds,
  onClose,
  onOpenHome,
  onOpenCourseDetail,
  onOpenAccount,
  onOpenSettings,
  onToggleTheme,
  onNewCourse,
  onEditCourse,
  onDeleteCourse,
  onSelectCourse,
  onSelectLecture,
  onDeleteLecture,
  onSelectHeading,
  onSearchChange,
  onSelectSearchHit,
}: CourseSidebarProps) {
  const [localSearch, setLocalSearch] = useState(searchQuery);
  const [expandedSectionsLecture, setExpandedSectionsLecture] = useState<string | null>(null);
  const sectionsExpanded = !compactAndroid ||
    (activeLectureId !== null && expandedSectionsLecture === activeLectureId);
  const { publicHits, activePrivateIds } = usePublicSearchHits(searchHits, blocks);
  const [menuTarget, setMenuTarget] = useState<
    { kind: 'course'; course: Course } | { kind: 'lecture'; lecture: Lecture } | null
  >(null);
  const menuAnchorRef = useRef<HTMLButtonElement | null>(null);
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drawerDialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setLocalSearch((prev) => (prev.trim() === searchQuery.trim() ? prev : searchQuery));
  }, [searchQuery]);

  useEffect(() => {
    if (!open || !isCompact) return;
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    previousFocusRef.current = activeEl && activeEl !== document.body ? activeEl : null;

    const container = drawerDialogRef.current;
    if (container) {
      const firstFocusable = getFocusableElements(container)[0] ?? container;
      firstFocusable.focus();
    }

    return () => {
      const restoreTarget = previousFocusRef.current;
      previousFocusRef.current = null;
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) {
        return;
      }
      const target =
        restoreTarget && restoreTarget.isConnected
          ? restoreTarget
          : document.querySelector<HTMLElement>('button[aria-label="Show sidebar"]');
      if (target && target.isConnected) {
        target.focus();
      }
    };
  }, [open, isCompact]);

  useEffect(() => {
    if (!open || !isCompact) return;
    const handleKey = (event: KeyboardEvent) => {
      if (menuTarget !== null) return;
      const modals = document.querySelectorAll(
        '[role="alertdialog"], [role="dialog"][aria-modal="true"]',
      );
      if (modals.length > 0 && modals[modals.length - 1] !== drawerDialogRef.current) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === 'Tab' && drawerDialogRef.current) {
        trapTabKey(event, drawerDialogRef.current);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, isCompact, menuTarget, onClose]);

  const handleSearchInput = (nextValue: string) => {
    setLocalSearch(nextValue);
    if (searchDebounceRef.current) {
      clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    const trimmedNext = nextValue.trim();
    if (trimmedNext.length === 0) {
      if (searchQuery.length > 0 || searchHits.length > 0) {
        onSearchChange('');
      }
      return;
    }
    searchDebounceRef.current = setTimeout(() => {
      searchDebounceRef.current = null;
      onSearchChange(nextValue);
    }, 180);
  };

  const handleClearSearch = () => {
    if (searchDebounceRef.current) {
      clearTimeout(searchDebounceRef.current);
    }
    setLocalSearch('');
    onSearchChange('');
    searchInputRef.current?.focus();
  };

  if (!open) return null;

  const isSearching = localSearch.trim().length > 0;
  const searchSettled = searchQuery.trim() === localSearch.trim();
  const courseLectures = lectures.filter((l) => l.courseId === activeCourseId);
  const outlineItems = extractCleanOutlineItems(blocks.filter(({ id }) => !activePrivateIds.has(id)));
  const isGuestAccount = !userProfile || userProfile.provider === 'guest';

  const sidebarContent = (
    <aside
      aria-label="Course navigation"
      className={
        isCompact
          ? 'fixed top-3 bottom-3 left-3 flex w-[304px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[18px]'
          : 'flex h-full w-[272px] shrink-0 flex-col'
      }
      style={{
        zIndex: isCompact ? 'var(--z-drawer)' : undefined,
        backgroundColor: isCompact ? 'var(--bg-elevated)' : 'var(--bg-rail)',
        border: isCompact ? '1px solid var(--border-hairline)' : undefined,
        borderRight: isCompact ? undefined : '1px solid var(--border-hairline)',
        boxShadow: isCompact ? 'var(--shadow-float)' : undefined,
      }}
    >
      <div
        className="flex h-[54px] shrink-0 items-center justify-between gap-2 px-3.5"
        style={{ borderBottom: '1px solid var(--border-hairline)' }}
      >
        {onOpenHome ? (
          <button
            type="button"
            aria-label="Keyleaf home"
            onClick={() => {
              onOpenHome();
              if (isCompact) onClose();
            }}
            className="inline-flex min-h-[44px] min-w-[44px] items-center rounded-lg px-1.5 transition-colors duration-150 hover:bg-[var(--bg-hover)]"
          >
            <KeyleafLogo size={20} />
          </button>
        ) : (
          <KeyleafLogo size={20} className="pl-0.5" />
        )}

        <div className="flex items-center gap-1">
          <CustomButton variant="icon" aria-label="Hide sidebar" onClick={onClose}>
            <Icon name="x" size={18} />
          </CustomButton>
        </div>
      </div>

      <div className="px-3.5 pt-3">
        <label htmlFor="sidebar-search" className="sr-only">
          Search notes
        </label>
        <div
          className="kl-focus-ring flex min-h-[44px] items-center gap-2 rounded-xl pl-3 pr-1"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <span style={{ color: 'var(--text-secondary)' }}>
            <Icon name="search" size={16} />
          </span>
          <input
            ref={searchInputRef}
            id="sidebar-search"
            type="text"
            placeholder="Search notes..."
            value={localSearch}
            onChange={(e) => handleSearchInput(e.target.value)}
            className="min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-[var(--text-secondary)] md:text-[14px]"
            style={{ color: 'var(--text-primary)' }}
          />
          {isSearching ? (
            <CustomButton variant="icon" aria-label="Clear search" onClick={handleClearSearch}>
              <Icon name="x" size={16} />
            </CustomButton>
          ) : null}
        </div>
      </div>

      <div className="kl-scroll-subtle flex-1 overflow-y-auto overscroll-contain px-3.5 py-3">
        {isSearching ? (
          publicHits.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {publicHits.map((hit) => {
                const course = courses.find((c) => c.id === hit.courseId);
                return (
                  <li key={`${hit.lectureId}-${hit.blockId}`}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectSearchHit(hit);
                        if (isCompact) onClose();
                      }}
                      className="flex min-h-[56px] w-full flex-col gap-1 rounded-xl px-3 py-2 text-left transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: '1px solid var(--border-hairline)',
                      }}
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className="size-2.5 shrink-0 rounded-full"
                            style={{ backgroundColor: course?.colorHex ?? 'var(--accent)' }}
                          />
                          <span
                            className="truncate text-[12px]"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {hit.courseTitle}
                          </span>
                        </span>
                        <span
                          className="shrink-0 font-mono text-[12px] tabular-nums"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {formatTimestampMs(hit.audioStartMs)}
                        </span>
                      </div>
                      <div
                        className="truncate text-[14px] font-medium"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {hit.lectureTitle}
                      </div>
                      <div
                        className="line-clamp-2 text-[13px] leading-[1.45]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {renderHighlightedSnippet(hit.snippet, localSearch)}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : searchSettled ? (
            <div className="flex flex-col items-center px-2 py-8 text-center">
              <p className="m-0 text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>
                No matching notes
              </p>
              <p className="m-0 mt-1 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                Try fewer words or check spelling.
              </p>
              <div className="mt-4">
                <CustomButton variant="secondary" size="sm" onClick={handleClearSearch}>
                  Clear search
                </CustomButton>
              </div>
            </div>
          ) : (
            <div className="px-2 py-6 text-center text-[13px]" style={{ color: 'var(--text-secondary)' }}>
              Searching...
            </div>
          )
        ) : (
          <div className="flex flex-col gap-4">
            {onOpenHome ? (
              <div className="flex flex-col gap-1">
                <button
                  type="button"
                  onClick={() => {
                    onOpenHome();
                    if (isCompact) onClose();
                  }}
                  className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[14px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <span style={{ color: 'var(--text-secondary)' }}>
                    <Icon name="home" size={16} />
                  </span>
                  <span>Home</span>
                </button>
                <div
                  className="mt-1 h-px w-full"
                  style={{ backgroundColor: 'var(--border-hairline)' }}
                />
              </div>
            ) : null}

            {outlineItems.length > 0 && onSelectHeading ? (
              <div className="flex flex-col gap-1">
                {compactAndroid ? (
                  <button
                    type="button"
                    aria-expanded={sectionsExpanded}
                    aria-controls="sidebar-lecture-sections"
                    className="flex min-h-[44px] w-full items-center justify-between rounded-xl px-2.5 text-left text-[13px] font-semibold hover:bg-[var(--bg-hover)]"
                    onClick={() => setExpandedSectionsLecture(sectionsExpanded ? null : activeLectureId)}
                  >
                    <span>Sections</span>
                    <Icon name="chevron-down" size={16} className={sectionsExpanded ? 'rotate-180' : undefined} />
                  </button>
                ) : (
                  <span
                    className="px-2 text-[11px] font-semibold uppercase tracking-wider"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    Sections
                  </span>
                )}
                <div id="sidebar-lecture-sections" className={sectionsExpanded ? 'flex flex-col gap-0.5' : 'hidden'}>
                  {outlineItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        onSelectHeading(item.id);
                        if (isCompact) onClose();
                      }}
                      className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                    >
                      <span
                        className="shrink-0 font-mono text-[11.5px] tabular-nums"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {formatTimestampMs(item.audioStartMs)}
                      </span>
                      <span
                        data-lecture-content="true"
                        className={compactAndroid
                          ? 'min-w-0 flex-1 line-clamp-2 break-words text-[13.5px] font-medium'
                          : 'min-w-0 flex-1 truncate text-[13.5px] font-medium'}
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {item.title}
                      </span>
                    </button>
                  ))}
                </div>
                <div
                  className="mt-2 h-px w-full"
                  style={{ backgroundColor: 'var(--border-hairline)' }}
                />
              </div>
            ) : null}

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span
                  className="px-2 text-[11px] font-semibold uppercase tracking-wider"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Courses
                </span>
                <CustomButton variant="icon" aria-label="New course" onClick={onNewCourse}>
                  <Icon name="plus" size={18} />
                </CustomButton>
              </div>

              {courses.length === 0 ? (
                <p className="m-0 px-2 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                  No courses yet.
                </p>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {courses.map((course) => {
                    const isActive = course.id === activeCourseId;
                    return (
                      <li key={course.id} className="flex flex-col gap-1">
                        <div
                          className="flex min-h-[44px] items-center gap-1 rounded-xl pl-2.5 pr-1"
                          style={{
                            backgroundColor: isActive ? 'var(--accent-soft)' : 'transparent',
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              if (isActive && onOpenCourseDetail) {
                                onOpenCourseDetail(course.id);
                                if (isCompact) onClose();
                                return;
                              }
                              onSelectCourse(course.id);
                              if (isCompact && !lectures.some((l) => l.courseId === course.id)) {
                                onClose();
                              }
                            }}
                            className="flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 text-left"
                          >
                            <span
                              aria-hidden="true"
                              className="size-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: course.colorHex }}
                            />
                            <span
                              className="truncate text-[14px] font-medium"
                              style={{
                                color: isActive ? 'var(--accent-text)' : 'var(--text-primary)',
                              }}
                            >
                              {course.title}
                            </span>
                          </button>
                          <CustomButton
                            variant="icon"
                            aria-label={`Course options for ${course.title}`}
                            onClick={(e) => {
                              menuAnchorRef.current = e.currentTarget;
                              setMenuTarget({ kind: 'course', course });
                            }}
                          >
                            <Icon name="more-horizontal" size={16} />
                          </CustomButton>
                        </div>

                        {isActive && courseLectures.length > 0 ? (
                          <ul className="m-0 flex list-none flex-col gap-1 pl-3 p-0">
                            {courseLectures.map((lecture) => {
                              const selectedLecture = lecture.id === activeLectureId;
                              const isStarred = Boolean(starredLectureIds?.has(lecture.id));
                              return (
                                <li
                                  key={lecture.id}
                                  className="flex min-h-[48px] items-center gap-1 rounded-xl pl-2.5 pr-1"
                                  style={{
                                    backgroundColor: selectedLecture
                                      ? 'var(--bg-subtle)'
                                      : 'transparent',
                                    border: selectedLecture
                                      ? '1px solid var(--border-hairline)'
                                      : '1px solid transparent',
                                  }}
                                >
                                  <button
                                    type="button"
                                    onClick={() => {
                                      onSelectLecture(lecture.id);
                                      if (isCompact) onClose();
                                    }}
                                    className="flex min-h-[44px] min-w-0 flex-1 flex-col justify-center py-1 text-left"
                                  >
                                    <span className="flex min-w-0 items-center gap-1.5">
                                      <span
                                        className="truncate text-[13px] font-medium"
                                        style={{ color: 'var(--text-primary)' }}
                                      >
                                        {lecture.title}
                                      </span>
                                      {isStarred ? (
                                        <span
                                          data-testid={`starred-indicator-${lecture.id}`}
                                          aria-label="Starred"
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
                                        <span style={{ color: 'var(--text-secondary)' }}>
                                          Recording
                                        </span>
                                      </span>
                                    ) : lecture.status === 'PAUSED' ? (
                                      <span
                                        className="mt-0.5 text-[12px] font-medium"
                                        style={{ color: 'var(--text-secondary)' }}
                                      >
                                        Paused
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
                                  <CustomButton
                                    variant="icon"
                                    aria-label={`Lecture options for ${lecture.title}`}
                                    onClick={(e) => {
                                      menuAnchorRef.current = e.currentTarget;
                                      setMenuTarget({ kind: 'lecture', lecture });
                                    }}
                                  >
                                    <Icon name="more-horizontal" size={16} />
                                  </CustomButton>
                                </li>
                              );
                            })}
                          </ul>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>

      <div
        className="flex shrink-0 flex-col gap-2 px-3.5 py-2.5"
        style={{ borderTop: '1px solid var(--border-hairline)' }}
      >
        {onOpenAccount ? (
          <button
            type="button"
            data-testid="sidebar-account-trigger"
            onClick={() => {
              onOpenAccount();
              if (isCompact) onClose();
            }}
            className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{
              backgroundColor: 'var(--bg-rail)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden="true"
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent-text)',
                }}
              >
                {userProfile?.initials ?? 'GL'}
              </span>
              <span className="flex min-w-0 flex-col">
                <span
                  className="truncate text-[13px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {userProfile?.name ?? 'Guest Learner'}
                </span>
                <span
                  className="truncate text-[11.5px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {userProfile?.email ?? 'Local device workspace'}
                </span>
              </span>
            </span>
            <span
              className="shrink-0 text-[12px] font-medium"
              style={{ color: 'var(--accent-text)' }}
            >
              {isGuestAccount ? 'Sign in' : 'Manage'}
            </span>
          </button>
        ) : null}

        <div className="flex items-center justify-between gap-2">
          <CustomButton
            variant="secondary"
            size="sm"
            aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
            onClick={onToggleTheme}
          >
            <Icon name={theme === 'light' ? 'moon' : 'sun'} size={16} />
            <span>{theme === 'light' ? 'Dark' : 'Light'}</span>
          </CustomButton>

          <CustomButton variant="ghost" size="sm" onClick={onOpenSettings}>
            <Icon name="settings" size={16} />
            <span>Settings</span>
          </CustomButton>
        </div>
      </div>

      <Popover
        open={menuTarget !== null}
        onClose={() => setMenuTarget(null)}
        anchorRef={menuAnchorRef}
        ariaLabel="Item options"
        align="start"
        className="w-[220px]"
      >
        {menuTarget?.kind === 'course' ? (
          <div className="flex flex-col gap-1">
            {onOpenCourseDetail ? (
              <CustomButton
                variant="ghost"
                className="w-full justify-start"
                onClick={() => {
                  const target = menuTarget.course;
                  menuAnchorRef.current?.focus();
                  setMenuTarget(null);
                  onOpenCourseDetail(target.id);
                  if (isCompact) onClose();
                }}
              >
                <Icon name="book" size={16} />
                <span>Open Course Page</span>
              </CustomButton>
            ) : null}
            <CustomButton
              variant="ghost"
              className="w-full justify-start"
              onClick={() => {
                const target = menuTarget.course;
                menuAnchorRef.current?.focus();
                setMenuTarget(null);
                onEditCourse(target);
              }}
            >
              <Icon name="pencil" size={16} />
              <span>Edit Course</span>
            </CustomButton>
            <CustomButton
              variant="ghost"
              className="w-full justify-start"
              style={{ color: 'var(--danger-text)' }}
              onClick={() => {
                const target = menuTarget.course;
                menuAnchorRef.current?.focus();
                setMenuTarget(null);
                onDeleteCourse(target);
              }}
            >
              <Icon name="trash" size={16} />
              <span>Delete</span>
            </CustomButton>
          </div>
        ) : menuTarget?.kind === 'lecture' ? (
          <div className="flex flex-col gap-1">
            <CustomButton
              variant="ghost"
              className="w-full justify-start"
              disabled={menuTarget.lecture.status !== 'COMPLETED'}
              style={{ color: 'var(--danger-text)' }}
              onClick={() => {
                const target = menuTarget.lecture;
                menuAnchorRef.current?.focus();
                setMenuTarget(null);
                onDeleteLecture(target);
              }}
            >
              <Icon name="trash" size={16} />
              <span>Delete</span>
            </CustomButton>
            {menuTarget.lecture.status !== 'COMPLETED' ? (
              <span className="px-3 pb-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Only completed sessions can be deleted
              </span>
            ) : null}
          </div>
        ) : null}
      </Popover>
    </aside>
  );

  if (isCompact) {
    return (
      <div
        ref={drawerDialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Keyleaf"
        tabIndex={-1}
        className="fixed inset-0 outline-none"
        style={{ zIndex: 'var(--z-drawer)', backgroundColor: 'var(--scrim)' }}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            onClose();
          }
        }}
      >
        {sidebarContent}
      </div>
    );
  }

  return sidebarContent;
}
