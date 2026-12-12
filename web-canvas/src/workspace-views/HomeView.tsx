import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import type { AppTheme, Course, Lecture } from '../bridge-client/types';
import { formatExportTimestampMs } from '../shared/noteFormatting';
import { CustomButton, Icon, KeyleafLogo, useToast } from '../ui-primitives';
import type { UserProfile } from './useWorkspaceStorage';

export type HomeViewProps = Readonly<{
  isCompact: boolean;
  theme: AppTheme;
  courses: readonly Course[];
  lectures: readonly Lecture[];
  activeCourseId: string | null;
  starredLectureIds: ReadonlySet<string>;
  userProfile: UserProfile;
  onSelectLecture: (lectureId: string) => void;
  onOpenCourseDetail: (courseId: string) => void;
  onNewCourse: () => void;
  onStartNewLecture: (courseId: string) => void;
  onImportAudioFile: (courseId: string, file: File) => void;
  onPickAudioFile?: (courseId: string) => void;
  importingMedia?: boolean;
  onToggleStarred: (lectureId: string) => void;
  onOpenGlobalSearch: (initialQuery?: string) => void;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onOpenAccount: () => void;
  onNewBlankNote?: (courseId: string) => void;
  onAskAiPrompt?: (prompt: string) => void;
}>;

type HomeCourseFilter = 'all' | string;

function formatRelativeDate(timestampMs: number): string {
  const now = Date.now();
  const diffMs = Math.max(0, now - timestampMs);
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMs / 3_600_000);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffMs / 86_400_000);
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return `${diffDays} days ago`;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
  }).format(new Date(timestampMs));
}

function formatLectureDurationBadge(lecture: Lecture): string {
  if (lecture.status === 'RECORDING') return 'Live';
  if (lecture.status === 'PAUSED') return 'Paused';
  if (lecture.durationMs > 0) return formatExportTimestampMs(lecture.durationMs);
  return 'Notes';
}

function getLectureSummaryLine(lecture: Lecture, course: Course | undefined): string {
  if (lecture.status === 'RECORDING') {
    return 'Recording live audio and building structured notes in real time.';
  }
  if (lecture.status === 'PAUSED') {
    return 'Recording paused. Reopen this lecture to resume capture or edit notes.';
  }
  if (course && course.glossaryHint.trim().length > 0) {
    return course.glossaryHint.trim();
  }
  if (lecture.durationMs > 0 || lecture.audioPath.trim().length > 0) {
    return 'Open this lecture to listen to the recording or review its notes.';
  }
  return 'Written lecture notes ready to expand, review, or study with AI.';
}

function getLectureStatusLabel(lecture: Lecture): string {
  if (lecture.status === 'RECORDING') return 'Recording';
  if (lecture.status === 'PAUSED') return 'Paused';
  if (lecture.durationMs > 0 || lecture.audioPath.trim().length > 0) return 'Audio saved';
  return 'Notes only';
}

export function HomeView({
  isCompact,
  theme,
  courses,
  lectures,
  activeCourseId,
  starredLectureIds: _starredLectureIds,
  userProfile: _userProfile,
  onSelectLecture,
  onOpenCourseDetail,
  onNewCourse,
  onStartNewLecture,
  onImportAudioFile,
  onPickAudioFile,
  importingMedia = false,
  onToggleStarred: _onToggleStarred,
  onOpenGlobalSearch,
  onToggleTheme,
  onOpenSettings,
  onOpenAccount: _onOpenAccount,
  onNewBlankNote: _onNewBlankNote,
  onAskAiPrompt: _onAskAiPrompt,
}: HomeViewProps) {
  const { pushToast } = useToast();
  const [selectedFilter, setSelectedFilter] = useState<HomeCourseFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Reset course filter safely if the selected course was removed
  useEffect(() => {
    if (
      selectedFilter !== 'all' &&
      !courses.some((course) => course.id === selectedFilter)
    ) {
      setSelectedFilter('all');
    }
  }, [courses, selectedFilter]);

  // Wire Ctrl+K / Cmd+K shortcut to Global Search
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        onOpenGlobalSearch(searchQuery.trim() || undefined);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onOpenGlobalSearch, searchQuery]);

  const courseById = useMemo(() => {
    const map = new Map<string, Course>();
    for (const course of courses) {
      map.set(course.id, course);
    }
    return map;
  }, [courses]);

  const sortedLectures = useMemo(
    () => [...lectures].sort((a, b) => b.startedAt - a.startedAt),
    [lectures],
  );

  const filteredLectures = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return sortedLectures.filter((lecture) => {
      if (selectedFilter !== 'all' && lecture.courseId !== selectedFilter) {
        return false;
      }

      if (!query) return true;
      const course = courseById.get(lecture.courseId);
      const haystack = `${lecture.title} ${course?.title ?? ''} ${course?.glossaryHint ?? ''}`.toLowerCase();
      return haystack.includes(query);
    });
  }, [sortedLectures, selectedFilter, searchQuery, courseById]);

  const selectedCourseObj =
    selectedFilter !== 'all' ? courseById.get(selectedFilter) ?? null : null;

  const resolveTargetCourseId = (): string | null => {
    if (selectedCourseObj) return selectedCourseObj.id;
    if (activeCourseId && courseById.has(activeCourseId)) return activeCourseId;
    return courses[0]?.id ?? null;
  };

  const handleTriggerNewLecture = () => {
    const targetCourseId = resolveTargetCourseId();
    if (!targetCourseId) {
      pushToast({
        kind: 'info',
        title: 'Create a course first',
        description: 'Add a course to organize your lectures.',
      });
      onNewCourse();
      return;
    }
    onStartNewLecture(targetCourseId);
  };

  const handleTriggerImportClick = () => {
    const targetCourseId = resolveTargetCourseId();
    if (!targetCourseId) {
      pushToast({
        kind: 'info',
        title: 'Create a course first',
        description: 'Select or create a course before importing audio.',
      });
      onNewCourse();
      return;
    }
    if (onPickAudioFile) onPickAudioFile(targetCourseId);
    else fileInputRef.current?.click();
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const targetCourseId = resolveTargetCourseId();
    if (!targetCourseId) {
      onNewCourse();
      return;
    }
    pushToast({
      kind: 'info',
      title: 'Importing audio',
      description: file.name,
    });
    onImportAudioFile(targetCourseId, file);
  };

  const handleClearFilters = () => {
    setSelectedFilter('all');
    setSearchQuery('');
    searchInputRef.current?.focus();
  };

  const lectureCountLabel = `${lectures.length} recorded ${lectures.length === 1 ? 'lecture' : 'lectures'}`;
  const courseCountLabel = `${courses.length} ${courses.length === 1 ? 'active course' : 'active courses'}`;
  const visibleCountLabel = `Showing ${filteredLectures.length} ${filteredLectures.length === 1 ? 'lecture' : 'lectures'}`;

  return (
    <div
      data-view="home"
      data-layout={isCompact ? 'mobile' : 'desktop'}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*"
        aria-label="Import audio file"
        data-testid="home-import-audio-input"
        style={{ display: 'none' }}
        onChange={handleFileChange}
      />

      {/* Top Bar */}
      <header
        aria-label="Home navigation"
        className={
          isCompact
            ? 'flex h-[54px] shrink-0 items-center justify-between gap-3 px-4'
            : 'flex h-[52px] shrink-0 items-center justify-between gap-3 px-6'
        }
        style={{
          zIndex: 'var(--z-chrome)',
          backgroundColor: 'var(--bg-rail)',
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <KeyleafLogo size={isCompact ? 20 : 18} />
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!isCompact ? (
            <div
              className="kl-focus-ring flex h-[32px] w-[240px] items-center gap-1 rounded-[8px] border border-transparent pr-1.5"
              style={{
                backgroundColor: 'var(--bg-subtle)',
              }}
            >
              <button
                type="button"
                aria-label="Open full search"
                onClick={() => onOpenGlobalSearch(searchQuery.trim() || undefined)}
                className="-ml-1 -mr-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
                style={{ color: 'var(--text-secondary)' }}
              >
                <Icon name="search" size={14} />
              </button>
              <input
                ref={searchInputRef}
                id="home-search-input"
                type="text"
                value={searchQuery}
                placeholder="Search all lectures..."
                aria-label="Search all lectures"
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && searchQuery.trim().length > 0) {
                    event.preventDefault();
                    onOpenGlobalSearch(searchQuery.trim());
                  }
                }}
                className="kl-input-bare min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-[var(--text-secondary)]"
                style={{ color: 'var(--text-primary)' }}
              />
              {searchQuery.trim().length > 0 ? (
                <CustomButton
                  variant="icon"
                  visualSize="xs"
                  aria-label="Clear lecture filter"
                  className="-mr-2"
                  onClick={() => setSearchQuery('')}
                >
                  <Icon name="x" size={13} />
                </CustomButton>
              ) : null}
            </div>
          ) : null}

          <CustomButton
            variant={isCompact ? 'icon' : 'secondary'}
            visualSize={isCompact ? 'md' : 'sm'}
            aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
            onClick={onToggleTheme}
            style={
              isCompact
                ? undefined
                : { backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' }
            }
          >
            <Icon name={theme === 'light' ? 'moon' : 'sun'} size={isCompact ? 18 : 14} />
            {!isCompact ? <span>{theme === 'light' ? 'Dark' : 'Light'}</span> : null}
          </CustomButton>

          <CustomButton
            variant="icon"
            visualSize={isCompact ? 'md' : 'sm'}
            aria-label="Settings"
            onClick={onOpenSettings}
          >
            <Icon name="settings" size={isCompact ? 18 : 16} />
          </CustomButton>
        </div>
      </header>

      {/* Scrollable Workspace Body */}
      <main
        className={`kl-home-content min-h-0 flex-1 overflow-y-auto ${isCompact ? 'px-4 pt-[18px] pb-[104px]' : 'px-7 pt-9 pb-[72px]'}`}
      >
        <div className={`mx-auto flex w-full flex-col ${isCompact ? 'gap-3.5' : 'max-w-[1040px] gap-6'}`}>
          {/* Header Row */}
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="min-w-0">
              <h1
                className={
                  isCompact
                    ? 'm-0 text-[20px] font-semibold leading-[1.2] tracking-[-0.025em]'
                    : 'm-0 text-[26px] font-semibold leading-[1.2] tracking-[-0.025em]'
                }
                style={{ color: 'var(--text-primary)' }}
              >
                My Lectures
              </h1>
              <p
                className="kl-home-count m-0 mt-1 text-[13.5px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                {isCompact
                  ? `${lectureCountLabel}`
                  : `${lectureCountLabel} across ${courseCountLabel}`}
              </p>
            </div>

            {!isCompact ? (
              <div className="flex flex-wrap items-center gap-2.5">
                <CustomButton
                  variant="secondary"
                  visualSize="md"
                  onClick={handleTriggerImportClick}
                  disabled={importingMedia}
                >
                  <Icon name="upload" size={15} />
                  <span>{importingMedia ? 'Importing...' : onPickAudioFile ? 'Import Media' : 'Import Audio'}</span>
                </CustomButton>
                <CustomButton
                  variant="primary"
                  visualSize="md"
                  onClick={handleTriggerNewLecture}
                >
                  <Icon name="plus" size={15} />
                  <span>New Lecture</span>
                </CustomButton>
              </div>
            ) : null}
          </div>

          {/* Mobile Search Bar */}
          {isCompact ? (
            <div
              className="kl-focus-ring flex h-[40px] items-center gap-2 rounded-[10px] border border-transparent px-3"
              style={{
                backgroundColor: 'var(--bg-subtle)',
              }}
            >
              <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
                <Icon name="search" size={16} />
              </span>
              <input
                ref={searchInputRef}
                id="home-mobile-search-input"
                type="text"
                value={searchQuery}
                placeholder="Search all lectures..."
                aria-label="Search all lectures"
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && searchQuery.trim().length > 0) {
                    event.preventDefault();
                    onOpenGlobalSearch(searchQuery.trim());
                  }
                }}
                className="kl-input-bare min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-[var(--text-secondary)]"
                style={{ color: 'var(--text-primary)' }}
              />
              {searchQuery.trim().length > 0 ? (
                <CustomButton
                  variant="icon"
                  visualSize="xs"
                  aria-label="Clear lecture filter"
                  className="-mr-2"
                  onClick={() => setSearchQuery('')}
                >
                  <Icon name="x" size={14} />
                </CustomButton>
              ) : null}
            </div>
          ) : null}

          {/* Course Filter Bar */}
          <div
            className={`flex flex-wrap items-center justify-between gap-3 ${isCompact ? 'pb-0.5' : 'pb-3.5'}`}
            style={{
              borderBottom: isCompact ? 'none' : '1px solid var(--border-hairline)',
            }}
          >
            <div
              role="tablist"
              aria-label="Filter by course"
              className={
                isCompact
                  ? 'flex w-full flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5'
                  : 'flex flex-wrap items-center gap-1'
              }
            >
              <button
                type="button"
                role="tab"
                aria-selected={selectedFilter === 'all'}
                data-active={selectedFilter === 'all' ? 'true' : 'false'}
                onClick={() => setSelectedFilter('all')}
                className="-my-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center bg-transparent p-0"
              >
                <span
                  className={`inline-flex h-[32px] items-center px-3 text-[12.5px] font-medium whitespace-nowrap transition-colors duration-150 ${
                    isCompact ? 'rounded-full px-3.5' : 'rounded-[8px]'
                  }`}
                  style={{
                    backgroundColor:
                      selectedFilter === 'all'
                        ? 'var(--accent-soft)'
                        : isCompact
                          ? 'var(--bg-subtle)'
                          : 'transparent',
                    color: selectedFilter === 'all' ? 'var(--accent-text)' : 'var(--text-secondary)',
                  }}
                >
                  {isCompact ? 'All' : 'All Courses'}
                </span>
              </button>

              {courses.map((course) => {
                const isSelected = selectedFilter === course.id;
                return (
                  <button
                    key={course.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    data-active={isSelected ? 'true' : 'false'}
                    data-course-filter={course.id}
                    onClick={() => setSelectedFilter(course.id)}
                    className="-my-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center bg-transparent p-0"
                  >
                    <span
                      className={`inline-flex h-[32px] items-center gap-[7px] px-3 text-[12.5px] font-medium whitespace-nowrap transition-colors duration-150 ${
                        isCompact ? 'rounded-full px-3.5' : 'rounded-[8px]'
                      }`}
                      style={{
                        backgroundColor: isSelected
                          ? 'var(--accent-soft)'
                          : isCompact
                            ? 'var(--bg-subtle)'
                            : 'transparent',
                        color: isSelected ? 'var(--accent-text)' : 'var(--text-secondary)',
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="size-[7px] shrink-0 rounded-full"
                        style={{ backgroundColor: course.colorHex }}
                      />
                      <span className="max-w-[180px] truncate">{course.title}</span>
                    </span>
                  </button>
                );
              })}

              <CustomButton
                variant="icon"
                visualSize="xs"
                aria-label="New Course"
                pillClassName={isCompact ? 'rounded-full bg-[var(--bg-subtle)]' : undefined}
                onClick={onNewCourse}
              >
                <Icon name="plus" size={14} />
              </CustomButton>
            </div>

            <div className="flex items-center gap-2">
              {selectedCourseObj ? (
                <CustomButton
                  variant="ghost"
                  visualSize="sm"
                  onClick={() => onOpenCourseDetail(selectedCourseObj.id)}
                  style={{ color: 'var(--accent-text)' }}
                >
                  <span>Open {selectedCourseObj.title}</span>
                  <Icon name="arrow-right" size={14} />
                </CustomButton>
              ) : null}
              {!isCompact ? (
                <span
                  data-testid="home-visible-count"
                  className="text-[12px] tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {visibleCountLabel}
                </span>
              ) : null}
            </div>
          </div>

          {/* Lecture Cards Grid / Feed */}
          {courses.length === 0 ? (
            <div
              className="flex flex-col items-center justify-center gap-3 rounded-xl px-6 py-14 text-center"
              style={{
                border: '1px dashed var(--border-hairline)',
                backgroundColor: 'var(--bg-rail)',
              }}
            >
              <p className="m-0 text-[16px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                Ready for your first lecture
              </p>
              <p
                className="m-0 max-w-[380px] text-[13.5px] leading-[1.55]"
                style={{ color: 'var(--text-secondary)' }}
              >
                Create your first course to start recording live lectures, importing audio, and organizing notes.
              </p>
              <div className="mt-2">
                <CustomButton variant="primary" onClick={onNewCourse}>
                  <Icon name="plus" size={15} />
                  <span>New Course</span>
                </CustomButton>
              </div>
            </div>
          ) : filteredLectures.length === 0 ? (
            <div
              data-testid="home-empty-filter"
              className="flex flex-col items-center justify-center gap-2.5 rounded-xl px-6 py-12 text-center"
              style={{
                border: '1px dashed var(--border-hairline)',
                backgroundColor: 'var(--bg-rail)',
              }}
            >
              <p className="m-0 text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                No matching lectures
              </p>
              <p className="m-0 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                Try clearing your search or selecting another course.
              </p>
              <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                {(selectedFilter !== 'all' || searchQuery.trim().length > 0) ? (
                  <CustomButton variant="secondary" size="sm" onClick={handleClearFilters}>
                    Clear filters
                  </CustomButton>
                ) : null}
                <CustomButton variant="primary" size="sm" onClick={handleTriggerNewLecture}>
                  <Icon name="plus" size={14} />
                  <span>New Lecture</span>
                </CustomButton>
              </div>
            </div>
          ) : (
            <section
              aria-label="Recent lectures"
              className={
                isCompact
                  ? 'flex flex-col gap-2.5'
                  : 'grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3'
              }
            >
              {filteredLectures.map((lecture) => {
                const course = courseById.get(lecture.courseId);
                const durationBadge = formatLectureDurationBadge(lecture);
                const statusLabel = getLectureStatusLabel(lecture);
                const summaryLine = getLectureSummaryLine(lecture, course);

                return (
                  <article
                    key={lecture.id}
                    data-lecture-card={lecture.id}
                    className={
                      isCompact
                        ? 'flex flex-col justify-between gap-2 rounded-[12px] px-4 py-3.5 transition-colors duration-150 hover:bg-[var(--bg-rail)]'
                        : 'flex flex-col justify-between gap-3 rounded-[10px] p-[18px] transition-colors duration-150 hover:bg-[var(--bg-rail)]'
                    }
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <div className="flex flex-col gap-2">
                      {/* Card Top Bar: Course link + Duration */}
                      <div className="flex items-center justify-between gap-2">
                        {course ? (
                          <button
                            type="button"
                            onClick={() => onOpenCourseDetail(course.id)}
                            aria-label={`Open course ${course.title}`}
                            className="-my-2.5 -ml-2 inline-flex min-h-[44px] min-w-[44px] max-w-[72%] cursor-pointer items-center gap-1.5 rounded-[7px] px-2 text-left text-[11.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            <span
                              aria-hidden="true"
                              className="size-1.5 shrink-0 rounded-full"
                              style={{ backgroundColor: course.colorHex }}
                            />
                            <span className="truncate">{course.title}</span>
                          </button>
                        ) : (
                          <span
                            className="text-[11.5px] font-medium"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            General
                          </span>
                        )}

                        <span
                          className="shrink-0 rounded-[5px] px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums"
                          style={{
                            backgroundColor: 'var(--bg-subtle)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          {durationBadge}
                        </span>
                      </div>

                      {/* Primary Clickable Lecture Body */}
                      <button
                        type="button"
                        onClick={() => onSelectLecture(lecture.id)}
                        className="flex min-h-[44px] w-full cursor-pointer flex-col items-start gap-1.5 rounded-lg p-1 -m-1 text-left transition-colors duration-150"
                      >
                        <h2
                          className={
                            isCompact
                              ? 'm-0 text-[15px] font-semibold leading-[1.35] tracking-[-0.01em]'
                              : 'm-0 text-[15.5px] font-semibold leading-[1.35] tracking-[-0.01em]'
                          }
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {lecture.title}
                        </h2>
                        <p
                          className="kl-lecture-preview m-0 line-clamp-2 text-[13px] leading-[1.55]"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {summaryLine}
                        </p>
                      </button>
                    </div>

                    {/* Footer Metadata */}
                    <div
                      className={`kl-lecture-details flex items-center justify-between gap-2 text-[11.5px] ${
                        isCompact ? 'pt-2' : 'pt-2.5'
                      }`}
                      style={{
                        borderTop: '1px solid var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <span>{statusLabel}</span>
                      <span className="tabular-nums">{formatRelativeDate(lecture.startedAt)}</span>
                    </div>
                  </article>
                );
              })}
            </section>
          )}
        </div>
      </main>

      {/* Mobile Floating 2-Button Dock */}
      {isCompact ? (
        <div
          className="kl-home-actions pointer-events-none fixed inset-x-4 bottom-[max(16px,env(safe-area-inset-bottom))] flex justify-center"
          style={{ zIndex: 'var(--z-chrome)' }}
        >
          <nav
            aria-label="Home quick actions"
            className="pointer-events-auto flex w-full max-w-[358px] items-center justify-between gap-2 rounded-full p-1.5 shadow-[var(--shadow-float)] backdrop-blur-[16px]"
            style={{
              backgroundColor: 'var(--bg-dock)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            <button
              type="button"
              onClick={handleTriggerImportClick}
              disabled={importingMedia}
              className="inline-flex min-h-[44px] min-w-[44px] flex-1 items-center justify-center gap-1.5 rounded-full px-3.5 text-[13.5px] font-medium whitespace-nowrap transition-colors duration-150 hover:bg-[var(--bg-hover)]"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-primary)',
              }}
            >
              <Icon name="upload" size={15} />
              <span>{importingMedia ? 'Importing...' : 'Import'}</span>
            </button>

            <button
              type="button"
              onClick={handleTriggerNewLecture}
              className="inline-flex min-h-[44px] min-w-[44px] flex-[1.35] items-center justify-center gap-1.5 rounded-full px-4 text-[13.5px] font-semibold whitespace-nowrap transition-colors duration-150"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--on-accent)',
              }}
            >
              <Icon name="plus" size={15} />
              <span>New Lecture</span>
            </button>
          </nav>
        </div>
      ) : null}
    </div>
  );
}
