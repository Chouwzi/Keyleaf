import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type {
  AppTheme,
  Course,
  ExportResultPayload,
  Lecture,
  NoteBlock,
  SearchHit,
} from '../bridge-client/types';
import { useI18n } from '../i18n';
import { formatTimestampMs } from '../living-editor';
import { CustomButton, Icon, KeyleafLogo, Popover, Tooltip } from '../ui-primitives';
import { AccountStatusButton } from './AccountStatusButton';
import { formatLectureShortMeta, renderHighlightedSnippet } from './lectureDisplay';
import { buildSortedCourseEntries } from './LibraryCourseSidebar';
import { usePublicSearchHits } from './NotePrivacyControls';
import { sanitizePlainError } from './plainErrors';
import type { UserProfile } from './useWorkspaceStorage';

export { formatLectureShortMeta, renderHighlightedSnippet };

export type TopCourseStripProps = Readonly<{
  courses: readonly Course[];
  activeCourseId: string | null;
  lectures: readonly Lecture[];
  activeLectureId: string | null;
  theme: AppTheme;
  searchQuery: string;
  searchHits: readonly SearchHit[];
  blocks?: readonly NoteBlock[];
  searchInputRef: RefObject<HTMLInputElement | null>;
  userProfile?: UserProfile;
  exportDisabled?: boolean;
  exportResult?: ExportResultPayload | null;
  suppressSearchDropdown?: boolean;
  studioRailOpen?: boolean;
  onToggleStudioRail?: () => void;
  onOpenHome?: () => void;
  onOpenCourseDetail?: (courseId: string) => void;
  onOpenGlobalSearch?: (initialQuery?: string) => void;
  onOpenExport?: () => void;
  onClearExportResult?: () => void;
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

export function TopCourseStrip({
  courses,
  activeCourseId,
  lectures,
  activeLectureId,
  theme,
  searchQuery,
  searchHits,
  blocks = [],
  searchInputRef,
  userProfile,
  exportDisabled = false,
  exportResult = null,
  suppressSearchDropdown = false,
  studioRailOpen = false,
  onToggleStudioRail,
  onOpenHome,
  onOpenCourseDetail,
  onOpenGlobalSearch,
  onOpenExport,
  onClearExportResult,
  onOpenAccount,
  onOpenWelcome: _onOpenWelcome,
  onOpenSettings,
  onToggleTheme,
  onNewCourse,
  onEditCourse: _onEditCourse,
  onDeleteCourse: _onDeleteCourse,
  onSelectCourse,
  onSelectLecture,
  onDeleteLecture: _onDeleteLecture,
  onSearchChange,
  onSelectSearchHit,
}: TopCourseStripProps) {
  const { t } = useI18n();
  const [localSearch, setLocalSearch] = useState(searchQuery);
  const { publicHits } = usePublicSearchHits(searchHits, blocks);
  const [courseMenuOpen, setCourseMenuOpen] = useState(false);
  const [lectureMenuOpen, setLectureMenuOpen] = useState(false);
  const [courseFilterQuery, setCourseFilterQuery] = useState('');
  const [searchDropdownDismissed, setSearchDropdownDismissed] = useState(false);
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const ignoreNextSearchFocusRef = useRef(false);
  const courseMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const lectureMenuBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!exportResult || !onClearExportResult) return;
    const timer = setTimeout(() => {
      onClearExportResult();
    }, exportResult.ok ? 1800 : 2400);
    return () => clearTimeout(timer);
  }, [exportResult, onClearExportResult]);

  useEffect(() => {
    setLocalSearch((prev) => (prev.trim() === searchQuery.trim() ? prev : searchQuery));
  }, [searchQuery]);

  useEffect(() => {
    if (!courseMenuOpen) {
      setCourseFilterQuery('');
    }
  }, [courseMenuOpen]);

  useEffect(() => {
    return () => {
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current);
      }
    };
  }, []);

  // Standalone fallback: when TopCourseStrip is mounted without a parent Global Search modal handler,
  // wire Ctrl+K / Cmd+K (with no modal dialog open) to focus & select the inline Search notes input.
  useEffect(() => {
    if (onOpenGlobalSearch || courses.length === 0) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) {
        return;
      }
      const input = searchInputRef.current;
      if (!input) return;
      event.preventDefault();
      setSearchDropdownDismissed(false);
      input.focus();
      input.select();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [courses.length, onOpenGlobalSearch, searchInputRef]);

  const activeCourse = useMemo(
    () => courses.find((c) => c.id === activeCourseId) ?? courses[0] ?? null,
    [courses, activeCourseId],
  );

  const activeLecture = useMemo(
    () => lectures.find((l) => l.id === activeLectureId) ?? null,
    [lectures, activeLectureId],
  );

  const sortedCourses = useMemo(
    () => buildSortedCourseEntries(courses, lectures),
    [courses, lectures],
  );

  const filteredCourses = useMemo(() => {
    const q = courseFilterQuery.trim().toLowerCase();
    if (!q) return sortedCourses;
    return sortedCourses.filter(({ course }) =>
      `${course.title} ${course.glossaryHint}`.toLowerCase().includes(q),
    );
  }, [sortedCourses, courseFilterQuery]);

  const courseLectures = useMemo(() => {
    if (!activeCourse) return [];
    return [...lectures]
      .filter((l) => l.courseId === activeCourse.id)
      .sort((a, b) => b.startedAt - a.startedAt);
  }, [lectures, activeCourse]);

  const handleSearchInput = (nextValue: string) => {
    setLocalSearch(nextValue);
    setSearchDropdownDismissed(false);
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
    setSearchDropdownDismissed(false);
    onSearchChange('');
    searchInputRef.current?.focus();
  };

  const isSearching = localSearch.trim().length > 0;
  const searchSettled = searchQuery.trim() === localSearch.trim();
  const exportLabel = exportResult
    ? exportResult.ok
      ? exportResult.message
      : sanitizePlainError(
          exportResult.message,
          exportResult.mode === 'clipboard'
            ? 'Could not copy notes.'
            : 'Could not save note file. Please try again.',
        )
    : t('topCourseStrip.export');

  return (
    <aside
      aria-label="Course navigation"
      data-layout="top-course-strip"
      className="relative flex h-[52px] w-full shrink-0 items-center justify-between gap-3 px-5 select-none"
      style={{
        zIndex: isSearching ? 'var(--z-popover)' : 'var(--z-chrome)',
        backgroundColor: 'var(--bg-rail)',
        borderBottom: '1px solid var(--border-hairline)',
      }}
    >
      {/* Left: Brand + Clear Home Return + Interactive Breadcrumb Switchers */}
      <nav aria-label="Workspace breadcrumb" className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-clip overflow-y-visible">
        <KeyleafLogo size={18} className="shrink-0" />

        {onOpenHome && courses.length > 0 ? (
          <>
            <span
              aria-hidden="true"
              className="mx-1 h-4 w-px shrink-0"
              style={{ backgroundColor: 'var(--border-hairline)' }}
            />
            <Tooltip content={t('topCourseStrip.backToHome')} placement="bottom">
              <button
                type="button"
                data-testid="nav-crumb-home"
                aria-label="Keyleaf home"
                onClick={onOpenHome}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center bg-transparent p-0"
              >
                <span
                  className="inline-flex h-[30px] items-center gap-1.5 rounded-[8px] px-2.5 text-[12.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <Icon name="home" size={14} />
                  <span>{t('topCourseStrip.home')}</span>
                </span>
              </button>
            </Tooltip>
          </>
        ) : null}

        {activeCourse ? (
          <>
            <Icon
              name="chevron-right"
              size={13}
              aria-hidden="true"
              className="shrink-0"
              style={{ color: 'var(--text-muted)' }}
            />

            <div className="inline-flex min-w-0 shrink items-center">
              <Tooltip
                content={t('nav.openCourse', { course: activeCourse.title })}
                placement="bottom"
                disabled={courseMenuOpen || lectureMenuOpen}
                wrapperClassName="min-w-0 shrink"
              >
                <button
                  type="button"
                  data-testid="nav-crumb-course"
                  aria-label={t('nav.openCourse', { course: activeCourse.title })}
                  onClick={() => {
                    setLectureMenuOpen(false);
                    setCourseMenuOpen(false);
                    if (onOpenCourseDetail) {
                      onOpenCourseDetail(activeCourse.id);
                    } else {
                      setCourseMenuOpen((prev) => !prev);
                    }
                  }}
                  className="group relative z-10 inline-flex min-h-[44px] min-w-[44px] max-w-[160px] xl:max-w-[200px] cursor-pointer items-center bg-transparent p-0"
                >
                  <span
                    className="inline-flex h-[30px] max-w-full items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-subtle)]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <span
                      aria-hidden="true"
                      className="size-[8px] shrink-0 rounded-full"
                      style={{ backgroundColor: activeCourse.colorHex }}
                    />
                    <span className="truncate">{activeCourse.title}</span>
                  </span>
                </button>
              </Tooltip>

              <Tooltip content="Switch course" placement="bottom" disabled={courseMenuOpen}>
                <button
                  ref={courseMenuBtnRef}
                  type="button"
                  data-testid="top-course-switcher"
                  aria-label="Switch course"
                  aria-haspopup="dialog"
                  aria-expanded={courseMenuOpen}
                  onClick={() => {
                    setLectureMenuOpen(false);
                    setCourseMenuOpen((prev) => !prev);
                  }}
                  className="group -ml-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
                >
                  <span
                    className="inline-flex h-[30px] w-[28px] items-center justify-center rounded-[8px] transition-colors duration-150 group-hover:bg-[var(--bg-subtle)]"
                    style={
                      courseMenuOpen
                        ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                        : { color: 'var(--text-secondary)' }
                    }
                  >
                    <Icon name="chevron-down" size={13} className="shrink-0" />
                  </span>
                </button>
              </Tooltip>
            </div>

            {activeLecture ? (
              <>
                <Icon
                  name="chevron-right"
                  size={13}
                  aria-hidden="true"
                  className="shrink-0"
                  style={{ color: 'var(--text-muted)' }}
                />

                <Tooltip
                  content="Switch lecture in this course"
                  placement="bottom"
                  disabled={lectureMenuOpen}
                  wrapperClassName="min-w-0 shrink"
                >
                  <button
                    ref={lectureMenuBtnRef}
                    type="button"
                    data-testid="top-lecture-switcher"
                    aria-label="Switch lecture"
                    aria-haspopup="dialog"
                    aria-expanded={lectureMenuOpen}
                    onClick={() => {
                      setCourseMenuOpen(false);
                      setLectureMenuOpen((prev) => !prev);
                    }}
                    className="group inline-flex min-h-[44px] min-w-[44px] max-w-[200px] xl:max-w-[280px] w-full cursor-pointer items-center bg-transparent p-0"
                  >
                    <span
                      className="inline-flex h-[30px] max-w-full items-center gap-1.5 rounded-[8px] px-2.5 text-[13px] font-semibold transition-colors duration-150 group-hover:bg-[var(--bg-subtle)]"
                      style={
                        lectureMenuOpen
                          ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                          : { color: 'var(--text-primary)' }
                      }
                    >
                      <span className="truncate">{activeLecture.title}</span>
                      <Icon name="chevron-down" size={13} className="shrink-0 opacity-65" />
                    </span>
                  </button>
                </Tooltip>
              </>
            ) : null}
          </>
        ) : (
          <CustomButton
            variant="secondary"
            visualSize="sm"
            aria-label="New course"
            onClick={onNewCourse}
            className="ml-1"
          >
            <Icon name="plus" size={14} />
            <span>{t('topCourseStrip.newCourse')}</span>
          </CustomButton>
        )}
      </nav>

      {/* Right: Search, Export, Theme, Settings */}
      <div className="flex shrink-0 items-center gap-1">
        {courses.length > 0 ? (
          <>
            <label htmlFor="sidebar-search" className="sr-only">
              {t('topCourseStrip.searchNotes')}
            </label>
            <div
              ref={searchBoxRef}
              data-testid="top-search-box"
              className="kl-focus-ring flex h-[36px] w-[164px] lg:w-[188px] xl:w-[224px] items-center gap-1 rounded-[10px] border border-transparent pr-1.5"
              style={{
                backgroundColor: 'var(--bg-subtle)',
              }}
            >
          {onOpenGlobalSearch ? (
            <Tooltip content="Global search (Ctrl+K)" placement="bottom">
              <button
                type="button"
                aria-label="Open global search"
                onClick={() => onOpenGlobalSearch(localSearch)}
                className="-my-1 -ml-1 -mr-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
                style={{ color: 'var(--text-secondary)' }}
              >
                <Icon name="search" size={14} />
              </button>
            </Tooltip>
          ) : (
            <span className="shrink-0 pl-2.5 pr-1" style={{ color: 'var(--text-secondary)' }}>
              <Icon name="search" size={14} />
            </span>
          )}
          <input
            ref={searchInputRef}
            id="sidebar-search"
            type="text"
            placeholder={t('topCourseStrip.searchPlaceholder')}
            value={localSearch}
            onFocus={() => {
              if (ignoreNextSearchFocusRef.current) {
                ignoreNextSearchFocusRef.current = false;
                return;
              }
              setSearchDropdownDismissed(false);
            }}
            onChange={(e) => handleSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && onOpenGlobalSearch) {
                e.preventDefault();
                onOpenGlobalSearch(localSearch);
              }
            }}
            className="kl-input-bare -my-1 h-[44px] min-h-[44px] w-full min-w-0 flex-1 bg-transparent py-[12px] text-[13px] leading-[20px] outline-none placeholder:text-[var(--text-secondary)]"
            style={{ color: 'var(--text-primary)' }}
          />
          {isSearching ? (
            <Tooltip content={t('topCourseStrip.clearSearch')} placement="bottom">
              <CustomButton
                variant="icon"
                visualSize="xs"
                aria-label={t('topCourseStrip.clearSearch')}
                className="-my-1 -mr-2"
                onClick={handleClearSearch}
              >
                <Icon name="x" size={13} />
              </CustomButton>
            </Tooltip>
          ) : null}
            </div>

            {onOpenExport ? (
              <Tooltip
                content={exportDisabled ? t('topCourseStrip.exportDisabled') : t('topCourseStrip.exportNotes')}
                placement="bottom"
              >
                <CustomButton
                  variant="secondary"
                  visualSize="sm"
                  disabled={exportDisabled}
                  onClick={onOpenExport}
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    color:
                      exportResult && !exportResult.ok
                        ? 'var(--danger-text)'
                        : exportResult?.ok
                          ? 'var(--success-text)'
                          : 'var(--text-primary)',
                  }}
                >
                  <Icon name="export" size={14} />
                  <span>{exportLabel}</span>
                </CustomButton>
              </Tooltip>
            ) : null}
          </>
        ) : null}

        <Tooltip
          content={theme === 'light' ? t('topCourseStrip.switchToDark') : t('topCourseStrip.switchToLight')}
          placement="bottom"
        >
          <CustomButton
            variant="secondary"
            visualSize="sm"
            aria-label={theme === 'light' ? t('topCourseStrip.switchToDark') : t('topCourseStrip.switchToLight')}
            onClick={onToggleTheme}
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <Icon name={theme === 'light' ? 'moon' : 'sun'} size={14} />
            <span>{theme === 'light' ? t('settings.dark') : t('settings.light')}</span>
          </CustomButton>
        </Tooltip>

        <AccountStatusButton
          userProfile={userProfile}
          onOpenAccount={onOpenAccount}
          onOpenSettings={onOpenSettings}
        />

        <Tooltip content={t('settings.title')} placement="bottom">
          <CustomButton
            variant="icon"
            visualSize="sm"
            aria-label={t('settings.title')}
            onClick={onOpenSettings}
          >
            <Icon name="settings" size={16} />
          </CustomButton>
        </Tooltip>

        {onToggleStudioRail ? (
          <Tooltip content={t('topCourseStrip.toggleStudioPanel')} placement="bottom">
            <CustomButton
              variant="icon"
              visualSize="sm"
              data-testid="top-studio-rail-toggle"
              aria-label={t('topCourseStrip.toggleStudioPanel')}
              aria-pressed={studioRailOpen}
              onClick={onToggleStudioRail}
              style={
                studioRailOpen
                  ? { color: 'var(--accent-text)' }
                  : { color: 'var(--text-secondary)' }
              }
            >
              <Icon name="panel-right" size={16} />
            </CustomButton>
          </Tooltip>
        ) : null}
      </div>

      {/* Searchable Course Switcher Popover */}
      <Popover
        open={courseMenuOpen}
        onClose={() => setCourseMenuOpen(false)}
        anchorRef={courseMenuBtnRef}
        ariaLabel="Courses switcher"
        align="start"
        placement="bottom"
        showArrow
        className="w-[300px] p-2.5"
      >
        <div className="flex flex-col gap-2 select-none">
          {courses.length >= 5 ? (
            <div
              className="kl-focus-ring flex h-[34px] items-center gap-1.5 rounded-[8px] border border-transparent pl-2.5 pr-1"
              style={{ backgroundColor: 'var(--bg-subtle)' }}
            >
              <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
                <Icon name="search" size={13} />
              </span>
              <input
                type="text"
                value={courseFilterQuery}
                onChange={(e) => setCourseFilterQuery(e.target.value)}
                placeholder="Filter courses…"
                aria-label="Filter courses"
                data-testid="top-course-filter"
                className="kl-input-bare min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-[var(--text-muted)] md:text-[12.5px]"
                style={{ color: 'var(--text-primary)' }}
              />
              {courseFilterQuery.trim().length > 0 ? (
                <CustomButton
                  variant="icon"
                  visualSize="xs"
                  aria-label="Clear course filter"
                  className="-mr-1.5"
                  onClick={() => setCourseFilterQuery('')}
                >
                  <Icon name="x" size={12} />
                </CustomButton>
              ) : null}
            </div>
          ) : null}

          {activeCourse && onOpenCourseDetail ? (
            <button
              type="button"
              data-testid="open-active-course-detail"
              onClick={() => {
                setCourseMenuOpen(false);
                onOpenCourseDetail(activeCourse.id);
              }}
              className="-my-1 flex min-h-[44px] w-full cursor-pointer items-center bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
            >
              <span
                className="flex h-[36px] w-full items-center justify-between gap-2 rounded-[9px] px-2.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent-text)',
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Icon name="book" size={14} />
                  <span className="truncate">Open {activeCourse.title} details</span>
                </span>
                <Icon name="arrow-right" size={14} className="shrink-0" />
              </span>
            </button>
          ) : null}

          <div
            className="kl-scroll-subtle max-h-[264px] overflow-y-auto pr-1"
            aria-label="Available courses"
          >
            {filteredCourses.length === 0 ? (
              <div className="px-2.5 py-4 text-center text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                No matching courses
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                {filteredCourses.map(({ course, lectureCount }) => {
                  const isActive = course.id === activeCourse?.id;
                  return (
                    <button
                      key={course.id}
                      type="button"
                      data-course-option={course.id}
                      aria-current={isActive ? 'true' : undefined}
                      onClick={() => {
                        setCourseMenuOpen(false);
                        onSelectCourse(course.id);
                      }}
                      className="-my-0.5 flex min-h-[44px] w-full cursor-pointer items-center bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
                    >
                      <span
                        className="flex h-[36px] w-full items-center justify-between gap-2 rounded-[8px] px-2.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                        style={
                          isActive
                            ? { color: 'var(--accent-text)' }
                            : { color: 'var(--text-primary)' }
                        }
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2.5">
                          <span
                            aria-hidden="true"
                            className="size-[8px] shrink-0 rounded-full"
                            style={{ backgroundColor: course.colorHex }}
                          />
                          <span className="truncate">{course.title}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          <span
                            className="font-mono text-[11px] tabular-nums"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {lectureCount}
                          </span>
                          {isActive ? <Icon name="check" size={14} /> : null}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="h-px w-full" style={{ backgroundColor: 'var(--border-hairline)' }} />

          <button
            type="button"
            aria-label="New course"
            onClick={() => {
              setCourseMenuOpen(false);
              onNewCourse();
            }}
            className="-my-1 flex min-h-[44px] w-full cursor-pointer items-center bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
          >
            <span
              className="flex h-[34px] w-full items-center gap-2 rounded-[8px] px-2.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Icon name="plus" size={14} />
              <span>New Course</span>
            </span>
          </button>
        </div>
      </Popover>

      {/* Lecture Switcher Popover (Lectures inside active course) */}
      <Popover
        open={lectureMenuOpen}
        onClose={() => setLectureMenuOpen(false)}
        anchorRef={lectureMenuBtnRef}
        ariaLabel="Lectures switcher"
        align="start"
        placement="bottom"
        showArrow
        className="w-[310px] p-2.5"
      >
        <div className="flex flex-col gap-2 select-none">
          <div className="flex items-center justify-between gap-2 px-2">
            <span
              className="truncate text-[12px] font-semibold"
              style={{ color: 'var(--text-secondary)' }}
            >
              {activeCourse?.title ?? 'Lectures'} ({courseLectures.length})
            </span>
            {activeCourse && onOpenCourseDetail ? (
              <button
                type="button"
                onClick={() => {
                  setLectureMenuOpen(false);
                  onOpenCourseDetail(activeCourse.id);
                }}
                className="-my-2 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-end bg-transparent px-1 text-[12px] font-medium hover:underline"
                style={{ color: 'var(--accent-text)' }}
              >
                View all
              </button>
            ) : null}
          </div>

          <div
            className="kl-scroll-subtle max-h-[280px] overflow-y-auto pr-1"
            aria-label="Lectures in course"
          >
            <div className="flex flex-col gap-0.5">
              {courseLectures.map((lecture) => {
                const isCurrent = lecture.id === activeLectureId;
                return (
                  <button
                    key={lecture.id}
                    type="button"
                    data-lecture-option={lecture.id}
                    aria-current={isCurrent ? 'true' : undefined}
                    onClick={() => {
                      setLectureMenuOpen(false);
                      onSelectLecture(lecture.id);
                    }}
                    className="-my-0.5 flex min-h-[44px] w-full cursor-pointer items-center bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
                  >
                    <span
                      className="flex h-[38px] w-full items-center justify-between gap-2 rounded-[8px] px-2.5 transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                      style={
                        isCurrent
                          ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                          : { color: 'var(--text-primary)' }
                      }
                    >
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                        {lecture.title}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        <span
                          className="font-mono text-[11px] tabular-nums"
                          style={{
                            color: isCurrent ? 'var(--accent-text)' : 'var(--text-muted)',
                          }}
                        >
                          {formatLectureShortMeta(lecture)}
                        </span>
                        {isCurrent ? <Icon name="check" size={14} /> : null}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </Popover>

      <Popover
        open={isSearching && !suppressSearchDropdown && !searchDropdownDismissed}
        onClose={() => setSearchDropdownDismissed(true)}
        onEscapeDismiss={() => {
          ignoreNextSearchFocusRef.current = true;
          searchInputRef.current?.focus();
        }}
        anchorRef={searchBoxRef}
        role="region"
        ariaLabel="Search results"
        align="end"
        placement="bottom"
        offsetPx={8}
        minTopPx={56}
        maxHeight="calc(var(--vn-viewport-height, 100dvh) * 0.68)"
        focusFirst={false}
        showArrow={false}
        className="w-[368px] max-w-[calc(100vw-32px)] p-2.5"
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

        {publicHits.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {publicHits.map((hit) => {
              const course = courses.find((c) => c.id === hit.courseId);
              return (
                <li key={`${hit.lectureId}-${hit.blockId}`}>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchDropdownDismissed(true);
                      onSelectSearchHit(hit);
                    }}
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
      </Popover>
    </aside>
  );
}
