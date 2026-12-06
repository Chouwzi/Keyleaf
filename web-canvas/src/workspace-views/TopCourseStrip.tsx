import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { AppTheme, Course, Lecture, SearchHit } from '../bridge-client/types';
import { formatTimestampMs } from '../living-editor';
import { CustomButton, Icon, KeyleafLogo, Popover } from '../ui-primitives';
import type { UserProfile } from './useWorkspaceStorage';

export type TopCourseStripProps = Readonly<{
  courses: readonly Course[];
  activeCourseId: string | null;
  lectures: readonly Lecture[];
  activeLectureId: string | null;
  theme: AppTheme;
  searchQuery: string;
  searchHits: readonly SearchHit[];
  searchInputRef: RefObject<HTMLInputElement | null>;
  userProfile?: UserProfile;
  exportDisabled?: boolean;
  suppressSearchDropdown?: boolean;
  onOpenHome?: () => void;
  onOpenCourseDetail?: (courseId: string) => void;
  onOpenGlobalSearch?: (initialQuery?: string) => void;
  onOpenExport?: () => void;
  onOpenAccount?: () => void;
  onOpenWelcome?: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
  onNewCourse: () => void;
  onEditCourse: (course: Course) => void;
  onDeleteCourse: (course: Course) => void;
  onSelectCourse: (courseId: string) => void;
  onSelectLecture: (lectureId: string) => void;
  onDeleteLecture: (lecture: Lecture) => void;
  onSearchChange: (query: string) => void;
  onSelectSearchHit: (hit: SearchHit) => void;
}>;

export function formatLectureShortMeta(lecture: Lecture): string {
  const dateLabel = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
  }).format(new Date(lecture.startedAt));
  const mins = Math.max(1, Math.round(lecture.durationMs / 60_000));
  return `${dateLabel} · ${mins}m`;
}

export function renderHighlightedSnippet(snippet: string, query: string): ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return snippet;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(${escaped})`, 'ig');
  const parts = snippet.split(regex);
  if (parts.length <= 1) return snippet;

  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark
        key={idx}
        className="rounded px-0.5"
        style={{ backgroundColor: 'var(--highlight-bg)', color: 'var(--text-primary)' }}
      >
        {part}
      </mark>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

export function TopCourseStrip({
  courses,
  activeCourseId,
  lectures,
  activeLectureId,
  theme,
  searchQuery,
  searchHits,
  searchInputRef,
  userProfile,
  exportDisabled = false,
  suppressSearchDropdown = false,
  onOpenHome,
  onOpenCourseDetail,
  onOpenGlobalSearch,
  onOpenExport,
  onOpenAccount,
  onOpenWelcome,
  onOpenSettings,
  onToggleTheme,
  onNewCourse,
  onEditCourse,
  onDeleteCourse,
  onSelectCourse,
  onSelectLecture,
  onDeleteLecture,
  onSearchChange,
  onSelectSearchHit,
}: TopCourseStripProps) {
  const [localSearch, setLocalSearch] = useState(searchQuery);
  const [courseMenuTarget, setCourseMenuTarget] = useState<Course | null>(null);
  const [lecturePopoverOpen, setLecturePopoverOpen] = useState(false);

  const courseMenuAnchorRef = useRef<HTMLButtonElement | null>(null);
  const lectureAnchorRef = useRef<HTMLButtonElement | null>(null);
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setLocalSearch((prev) => (prev.trim() === searchQuery.trim() ? prev : searchQuery));
  }, [searchQuery]);

  useEffect(() => {
    return () => {
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current);
      }
    };
  }, []);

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
      searchDebounceRef.current = null;
    }
    setLocalSearch('');
    onSearchChange('');
    searchInputRef.current?.focus();
  };

  const isSearching = localSearch.trim().length > 0;
  const searchSettled = searchQuery.trim() === localSearch.trim();
  const courseLectures = lectures.filter((l) => l.courseId === activeCourseId);
  const activeLecture = lectures.find((l) => l.id === activeLectureId) ?? null;
  const handleOpenAccount = onOpenAccount ?? onOpenWelcome;
  const isGuestAccount = !userProfile || userProfile.provider === 'guest';

  return (
    <aside
      aria-label="Course navigation"
      data-layout="top-course-strip"
      className="relative flex min-h-[52px] w-full shrink-0 items-center justify-between gap-3 px-4 py-1"
      style={{
        zIndex: 'var(--z-chrome)',
        backgroundColor: 'var(--bg-rail)',
        borderBottom: '1px solid var(--border-hairline)',
      }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
        {onOpenHome ? (
          <button
            type="button"
            aria-label="Keyleaf home"
            onClick={onOpenHome}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center rounded-lg px-2 transition-colors duration-150 hover:bg-[var(--bg-hover)]"
          >
            <KeyleafLogo size={20} />
          </button>
        ) : (
          <KeyleafLogo size={20} className="pr-2" />
        )}

        <div className="flex items-center gap-1">
          {courses.map((course) => {
            const isActive = course.id === activeCourseId;
            return (
              <div key={course.id} className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  data-course-tab="true"
                  data-active={isActive ? 'true' : undefined}
                  onClick={() => {
                    if (isActive && onOpenCourseDetail) {
                      onOpenCourseDetail(course.id);
                    } else {
                      onSelectCourse(course.id);
                    }
                  }}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center gap-2 rounded-lg px-3 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: isActive ? 'var(--accent-soft)' : 'transparent',
                    color: isActive ? 'var(--accent-text)' : 'var(--text-secondary)',
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="size-[7px] shrink-0 rounded-full"
                    style={{ backgroundColor: course.colorHex }}
                  />
                  <span className="max-w-[180px] truncate">{course.title}</span>
                </button>

                {isActive ? (
                  <CustomButton
                    variant="icon"
                    aria-label={`Course options for ${course.title}`}
                    onClick={(e) => {
                      courseMenuAnchorRef.current = e.currentTarget;
                      setCourseMenuTarget(course);
                    }}
                  >
                    <Icon name="more-horizontal" size={16} />
                  </CustomButton>
                ) : null}
              </div>
            );
          })}

          {activeLecture ? (
            <CustomButton
              ref={lectureAnchorRef}
              variant="icon"
              aria-label={`Lecture options for ${activeLecture.title}`}
              onClick={() => setLecturePopoverOpen((prev) => !prev)}
            >
              <Icon name="chevron-down" size={16} />
            </CustomButton>
          ) : null}

          <CustomButton variant="icon" aria-label="New course" onClick={onNewCourse}>
            <Icon name="plus" size={17} />
          </CustomButton>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <label htmlFor="sidebar-search" className="sr-only">
          Search notes
        </label>
        <div
          className="flex min-h-[44px] w-[184px] items-center gap-1.5 rounded-lg pl-3 pr-1 xl:w-[244px]"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
            <Icon name="search" size={15} />
          </span>
          <input
            ref={searchInputRef}
            id="sidebar-search"
            type="text"
            placeholder="Search notes..."
            value={localSearch}
            onChange={(e) => handleSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && onOpenGlobalSearch) {
                e.preventDefault();
                onOpenGlobalSearch(localSearch);
              }
            }}
            className="min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-[var(--text-secondary)]"
            style={{ color: 'var(--text-primary)' }}
          />
          {isSearching ? (
            <CustomButton variant="icon" aria-label="Clear search" onClick={handleClearSearch}>
              <Icon name="x" size={15} />
            </CustomButton>
          ) : onOpenGlobalSearch ? (
            <button
              type="button"
              aria-label="Open global search"
              onClick={() => onOpenGlobalSearch(localSearch)}
              className="hidden min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md px-1.5 transition-colors duration-150 hover:bg-[var(--bg-hover)] xl:inline-flex"
            >
              <kbd className="kl-kbd">Ctrl+K</kbd>
            </button>
          ) : null}
        </div>

        {onOpenExport ? (
          <CustomButton
            variant="secondary"
            size="sm"
            disabled={exportDisabled}
            title={exportDisabled ? 'Add notes or audio to enable export' : undefined}
            onClick={onOpenExport}
          >
            <Icon name="export" size={15} />
            <span>Export</span>
          </CustomButton>
        ) : null}

        <CustomButton
          variant="ghost"
          size="sm"
          aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
          onClick={onToggleTheme}
        >
          <Icon name={theme === 'light' ? 'moon' : 'sun'} size={16} />
          <span>{theme === 'light' ? 'Dark' : 'Light'}</span>
        </CustomButton>

        <CustomButton variant="icon" aria-label="Settings" onClick={onOpenSettings}>
          <Icon name="settings" size={17} />
        </CustomButton>

        {handleOpenAccount ? (
          <button
            type="button"
            data-testid="top-account-trigger"
            aria-label={
              isGuestAccount ? 'Sign in or manage account' : `Account: ${userProfile.name}`
            }
            onClick={handleOpenAccount}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-2 rounded-lg px-2 text-[12.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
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
            <span className="hidden max-w-[100px] truncate xl:inline">
              {isGuestAccount ? 'Sign in' : userProfile.name}
            </span>
          </button>
        ) : null}
      </div>

      {isSearching && !suppressSearchDropdown ? (
        <div
          role="region"
          aria-label="Search results"
          className="absolute right-4 top-[54px] w-[368px] max-w-[calc(100vw-32px)] overflow-y-auto rounded-xl p-2.5"
          style={{
            maxHeight: 'calc(var(--vn-viewport-height, 100dvh) * 0.68)',
            zIndex: 'var(--z-popover)',
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-hairline)',
            boxShadow: 'var(--shadow-popover)',
          }}
        >
          {onOpenGlobalSearch ? (
            <div className="mb-2 flex items-center justify-between gap-2 px-1">
              <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                Quick matches
              </span>
              <CustomButton
                variant="ghost"
                size="sm"
                onClick={() => onOpenGlobalSearch(localSearch)}
              >
                <span>Open full search</span>
              </CustomButton>
            </div>
          ) : null}

          {searchHits.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {searchHits.map((hit) => {
                const course = courses.find((c) => c.id === hit.courseId);
                return (
                  <li key={`${hit.lectureId}-${hit.blockId}`}>
                    <button
                      type="button"
                      onClick={() => onSelectSearchHit(hit)}
                      className="flex min-h-[56px] w-full flex-col gap-1 rounded-lg px-3 py-2 text-left transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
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
                        className="truncate text-[13.5px] font-medium"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {hit.lectureTitle}
                      </div>
                      <div
                        className="line-clamp-2 text-[12.5px] leading-[1.45]"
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
            <div className="flex flex-col items-center px-3 py-6 text-center">
              <p className="m-0 text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>
                No matching notes
              </p>
              <p className="m-0 mt-1 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                Try fewer words or check spelling.
              </p>
              <div className="mt-3">
                <CustomButton variant="secondary" size="sm" onClick={handleClearSearch}>
                  Clear search
                </CustomButton>
              </div>
            </div>
          ) : (
            <div className="px-3 py-5 text-center text-[13px]" style={{ color: 'var(--text-secondary)' }}>
              Searching...
            </div>
          )}
        </div>
      ) : null}

      <Popover
        open={courseMenuTarget !== null}
        onClose={() => setCourseMenuTarget(null)}
        anchorRef={courseMenuAnchorRef}
        ariaLabel="Course options"
        align="start"
        className="w-[220px]"
      >
        {courseMenuTarget ? (
          <div className="flex flex-col gap-1">
            {onOpenCourseDetail ? (
              <CustomButton
                variant="ghost"
                className="w-full justify-start"
                onClick={() => {
                  const target = courseMenuTarget;
                  courseMenuAnchorRef.current?.focus();
                  setCourseMenuTarget(null);
                  onOpenCourseDetail(target.id);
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
                const target = courseMenuTarget;
                courseMenuAnchorRef.current?.focus();
                setCourseMenuTarget(null);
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
                const target = courseMenuTarget;
                courseMenuAnchorRef.current?.focus();
                setCourseMenuTarget(null);
                onDeleteCourse(target);
              }}
            >
              <Icon name="trash" size={16} />
              <span>Delete</span>
            </CustomButton>
          </div>
        ) : null}
      </Popover>

      <Popover
        open={lecturePopoverOpen && activeLecture !== null}
        onClose={() => setLecturePopoverOpen(false)}
        anchorRef={lectureAnchorRef}
        ariaLabel="Lectures in course"
        align="start"
        className="w-[280px]"
      >
        <div className="flex flex-col gap-1">
          {courseLectures.map((lecture) => {
            const selected = lecture.id === activeLectureId;
            return (
              <button
                key={lecture.id}
                type="button"
                data-lecture-id={lecture.id}
                onClick={() => {
                  setLecturePopoverOpen(false);
                  onSelectLecture(lecture.id);
                }}
                className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                style={{
                  backgroundColor: selected ? 'var(--accent-soft)' : 'transparent',
                }}
              >
                <span
                  className="min-w-0 flex-1 truncate text-[13px] font-medium"
                  style={{ color: selected ? 'var(--accent-text)' : 'var(--text-primary)' }}
                >
                  {lecture.title}
                </span>
                <span
                  className="shrink-0 font-mono text-[11.5px] tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {lecture.status === 'RECORDING'
                    ? 'Recording'
                    : lecture.status === 'PAUSED'
                      ? 'Paused'
                      : formatLectureShortMeta(lecture)}
                </span>
              </button>
            );
          })}

          {activeLecture ? (
            <>
              <div
                className="my-1 h-px w-full"
                style={{ backgroundColor: 'var(--border-hairline)' }}
              />
              <CustomButton
                variant="ghost"
                className="w-full justify-start"
                disabled={activeLecture.status !== 'COMPLETED'}
                style={{ color: 'var(--danger-text)' }}
                onClick={() => {
                  lectureAnchorRef.current?.focus();
                  setLecturePopoverOpen(false);
                  onDeleteLecture(activeLecture);
                }}
              >
                <Icon name="trash" size={16} />
                <span>Delete</span>
              </CustomButton>
              {activeLecture.status !== 'COMPLETED' ? (
                <span className="px-3 pb-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  Stop recording before deleting
                </span>
              ) : null}
            </>
          ) : null}
        </div>
      </Popover>
    </aside>
  );
}
