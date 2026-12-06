import { useMemo, useRef, useState } from 'react';
import type { AppTheme, Course, Lecture } from '../bridge-client/types';
import { formatExportTimestampMs } from '../shared/noteFormatting';
import {
  CustomAlertDialog,
  CustomButton,
  CustomSelect,
  Icon,
  KeyleafLogo,
  Popover,
  useToast,
  type SelectOption,
} from '../ui-primitives';

export type CourseDetailViewProps = Readonly<{
  isCompact: boolean;
  theme: AppTheme;
  course: Course;
  lectures: readonly Lecture[];
  starredLectureIds: ReadonlySet<string>;
  supportsLectureQa: boolean;
  onBackHome: () => void;
  onSelectLecture: (lectureId: string) => void;
  onStartNewLecture: (courseId: string) => void;
  onAskAiForCourse: (courseId: string) => void;
  onEditCourse: (course: Course) => void;
  onDeleteCourse: (course: Course) => void;
  onDeleteLecture: (lecture: Lecture) => void;
  onToggleStarred: (lectureId: string) => void;
  onOpenExportForCourse: (courseId: string) => void;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
}>;

type CourseFilterKey = 'all' | 'recorded' | 'audio' | 'starred';
type CourseSortKey = 'newest' | 'oldest' | 'longest' | 'title';

const SORT_OPTIONS: readonly SelectOption[] = [
  { value: 'newest', label: 'Sorted by newest' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'longest', label: 'Longest audio' },
  { value: 'title', label: 'Title A-Z' },
];

function deriveCourseCode(title: string): string {
  const words = title
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0 && word !== '&');
  if (words.length === 0) return 'CRS';
  if (words.length === 1) return words[0]!.slice(0, 6).toUpperCase();
  return words
    .slice(0, 3)
    .map((word) => word[0]?.toUpperCase() ?? '')
    .join('');
}

function formatTotalAudioDuration(totalMs: number): string {
  const totalMinutes = Math.floor(Math.max(0, totalMs) / 60_000);
  if (totalMinutes <= 0) return '0m';
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours === 0) return `${mins}m`;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

function formatShortDate(timestampMs: number): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
  }).format(new Date(timestampMs));
}

function lectureHasAudio(lecture: Lecture): boolean {
  return lecture.durationMs > 0 || lecture.audioPath.trim().length > 0;
}

function lectureIsRecorded(lecture: Lecture): boolean {
  return (
    lecture.status === 'RECORDING' ||
    lecture.status === 'PAUSED' ||
    lecture.durationMs > 0
  );
}

function getLectureBadgeText(lecture: Lecture): string {
  if (lecture.status === 'RECORDING') return 'Recording';
  if (lecture.status === 'PAUSED') return 'Paused';
  if (lectureHasAudio(lecture)) return 'Transcribed';
  return 'Notes Only';
}

function getLecturePreviewText(lecture: Lecture, course: Course): string {
  if (lecture.status === 'RECORDING') {
    return 'Capture in progress. Open to follow live structured notes.';
  }
  if (lecture.status === 'PAUSED') {
    return 'Recording paused. Open to resume or review captured notes.';
  }
  if (course.glossaryHint.trim().length > 0) {
    return course.glossaryHint.trim();
  }
  if (lectureHasAudio(lecture)) {
    return 'Audio recording and structured study notes saved on this device.';
  }
  return 'Written study note ready to edit or expand.';
}

export function CourseDetailView({
  isCompact,
  theme,
  course,
  lectures,
  starredLectureIds,
  supportsLectureQa,
  onBackHome,
  onSelectLecture,
  onStartNewLecture,
  onAskAiForCourse,
  onEditCourse,
  onDeleteCourse,
  onDeleteLecture,
  onToggleStarred,
  onOpenExportForCourse,
  onToggleTheme,
  onOpenSettings,
}: CourseDetailViewProps) {
  const { pushToast } = useToast();
  const [filterKey, setFilterKey] = useState<CourseFilterKey>('all');
  const [sortKey, setSortKey] = useState<CourseSortKey>('newest');
  const [searchQuery, setSearchQuery] = useState('');
  const [courseMenuOpen, setCourseMenuOpen] = useState(false);
  const [confirmDeleteCourseOpen, setConfirmDeleteCourseOpen] = useState(false);
  const [pendingDeleteLecture, setPendingDeleteLecture] = useState<Lecture | null>(null);

  const courseMenuBtnRef = useRef<HTMLButtonElement | null>(null);

  const courseLectures = useMemo(
    () => lectures.filter((lecture) => lecture.courseId === course.id),
    [lectures, course.id],
  );

  const stats = useMemo(() => {
    let recordedCount = 0;
    let withAudioCount = 0;
    let notesOnlyCount = 0;
    let starredCount = 0;
    let totalDurationMs = 0;

    for (const lecture of courseLectures) {
      if (lectureIsRecorded(lecture)) recordedCount += 1;
      if (lectureHasAudio(lecture)) {
        withAudioCount += 1;
      } else {
        notesOnlyCount += 1;
      }
      if (starredLectureIds.has(lecture.id)) starredCount += 1;
      totalDurationMs += Math.max(0, lecture.durationMs);
    }

    return {
      total: courseLectures.length,
      recordedCount,
      withAudioCount,
      notesOnlyCount,
      starredCount,
      totalDurationMs,
    };
  }, [courseLectures, starredLectureIds]);

  const visibleLectures = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const filtered = courseLectures.filter((lecture) => {
      if (filterKey === 'recorded' && !lectureIsRecorded(lecture)) return false;
      if (filterKey === 'audio' && !lectureHasAudio(lecture)) return false;
      if (filterKey === 'starred' && !starredLectureIds.has(lecture.id)) return false;
      if (!query) return true;
      const haystack = `${lecture.title} ${getLectureBadgeText(lecture)}`.toLowerCase();
      return haystack.includes(query);
    });

    return [...filtered].sort((a, b) => {
      switch (sortKey) {
        case 'oldest':
          return a.startedAt - b.startedAt;
        case 'longest':
          return b.durationMs - a.durationMs || b.startedAt - a.startedAt;
        case 'title':
          return a.title.localeCompare(b.title);
        case 'newest':
        default:
          return b.startedAt - a.startedAt;
      }
    });
  }, [courseLectures, filterKey, sortKey, searchQuery, starredLectureIds]);

  const courseCode = useMemo(() => deriveCourseCode(course.title), [course.title]);
  const totalAudioText = useMemo(
    () => formatTotalAudioDuration(stats.totalDurationMs),
    [stats.totalDurationMs],
  );

  const handleConfirmDeleteCourse = () => {
    setConfirmDeleteCourseOpen(false);
    onDeleteCourse(course);
    pushToast({
      kind: 'info',
      title: 'Course deleted',
      description: course.title,
    });
  };

  const handleConfirmDeleteLecture = () => {
    if (!pendingDeleteLecture) return;
    const target = pendingDeleteLecture;
    setPendingDeleteLecture(null);
    onDeleteLecture(target);
    pushToast({
      kind: 'info',
      title: 'Lecture deleted',
      description: target.title,
    });
  };

  const filterChips: ReadonlyArray<{ key: CourseFilterKey; label: string; count: number }> = [
    { key: 'all', label: 'All', count: stats.total },
    { key: 'recorded', label: 'Recorded', count: stats.recordedCount },
    { key: 'audio', label: 'With Audio', count: stats.withAudioCount },
    { key: 'starred', label: 'Starred', count: stats.starredCount },
  ];

  return (
    <div
      data-view="course"
      data-course-id={course.id}
      data-layout={isCompact ? 'mobile' : 'desktop'}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
      }}
    >
      {/* Top Bar */}
      <header
        aria-label="Course navigation"
        className="flex min-h-[54px] shrink-0 items-center justify-between gap-2 px-3 md:px-6"
        style={{
          zIndex: 'var(--z-chrome)',
          backgroundColor: 'var(--bg-rail)',
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {isCompact ? (
            <>
              <CustomButton variant="icon" aria-label="Back to Home" onClick={onBackHome}>
                <Icon name="chevron-left" size={20} />
              </CustomButton>
              <span
                className="shrink-0 rounded-md px-2 py-0.5 font-mono text-[11px] font-medium"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent-text)',
                }}
              >
                {courseCode}
              </span>
              <span
                className="truncate text-[14.5px] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {course.title}
              </span>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onBackHome}
                aria-label="Back to Home"
                className="inline-flex min-h-[44px] min-w-[44px] items-center gap-2 rounded-lg px-2 -ml-2 transition-colors duration-150 hover:bg-[var(--bg-hover)]"
              >
                <KeyleafLogo size={19} />
              </button>
              <span
                aria-hidden="true"
                className="text-[13px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                /
              </span>
              <span
                className="truncate text-[13.5px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                {course.title}
              </span>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!isCompact ? (
            <div
              className={`flex min-h-[44px] w-[240px] items-center gap-2 rounded-lg pl-3 ${
                searchQuery.trim().length > 0 ? 'pr-1' : 'pr-3'
              }`}
              style={{
                backgroundColor: 'var(--bg-subtle)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
                <Icon name="search" size={15} />
              </span>
              <input
                id="course-filter-input"
                type="text"
                value={searchQuery}
                placeholder={`Filter ${course.title} lectures...`}
                aria-label={`Filter ${course.title} lectures`}
                onChange={(event) => setSearchQuery(event.target.value)}
                className="min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-[var(--text-secondary)]"
                style={{ color: 'var(--text-primary)' }}
              />
              {searchQuery.trim().length > 0 ? (
                <CustomButton
                  variant="icon"
                  aria-label="Clear course search"
                  onClick={() => setSearchQuery('')}
                >
                  <Icon name="x" size={14} />
                </CustomButton>
              ) : null}
            </div>
          ) : null}

          <CustomButton
            variant={isCompact ? 'icon' : 'ghost'}
            size="sm"
            aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
            onClick={onToggleTheme}
          >
            <Icon name={theme === 'light' ? 'moon' : 'sun'} size={16} />
            {!isCompact ? <span>{theme === 'light' ? 'Dark' : 'Light'}</span> : null}
          </CustomButton>

          {!isCompact ? (
            <CustomButton variant="icon" aria-label="Settings" onClick={onOpenSettings}>
              <Icon name="settings" size={17} />
            </CustomButton>
          ) : (
            <CustomButton
              ref={courseMenuBtnRef}
              variant="icon"
              aria-label={`Course actions for ${course.title}`}
              onClick={() => setCourseMenuOpen((prev) => !prev)}
            >
              <Icon name="more-horizontal" size={18} />
            </CustomButton>
          )}
        </div>
      </header>

      {/* Main Scrollable Body */}
      <main
        className={`min-h-0 flex-1 overflow-y-auto ${isCompact ? 'px-3.5 pt-4 pb-[104px]' : 'px-8 py-8 pb-16'}`}
      >
        <div
          className={`mx-auto flex w-full flex-col ${isCompact ? 'gap-4' : 'max-w-[980px] gap-6'}`}
        >
          {/* Course Hero (PC) vs Overview Card (Mobile) */}
          {isCompact ? (
            <section
              aria-label="Course overview"
              className="flex flex-col gap-3.5 rounded-[14px] p-4"
              style={{
                backgroundColor: 'var(--bg-rail)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="mb-1.5 flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="size-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: course.colorHex }}
                    />
                    <span
                      className="font-mono text-[11.5px] font-medium"
                      style={{ color: 'var(--accent-text)' }}
                    >
                      {courseCode}
                    </span>
                  </div>
                  <h1
                    className="m-0 text-[20px] font-semibold leading-[1.25] tracking-[-0.02em]"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {course.title}
                  </h1>
                  <p
                    className="m-0 mt-1 text-[12.5px]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {course.glossaryHint.trim() || `${totalAudioText} recorded audio`}
                  </p>
                </div>
                <KeyleafLogo size={20} showWordmark={false} decorative />
              </div>

              {/* 3-Stat Card Grid */}
              <div className="grid grid-cols-3 gap-2" data-testid="course-stats-grid">
                <div
                  className="rounded-[10px] px-2.5 py-2.5"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <div
                    className="font-mono text-[15px] font-semibold tabular-nums"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {stats.total}
                  </div>
                  <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                    Lectures
                  </div>
                </div>

                <div
                  className="rounded-[10px] px-2.5 py-2.5"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <div
                    className="font-mono text-[15px] font-semibold tabular-nums"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {stats.withAudioCount}
                  </div>
                  <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                    With Audio
                  </div>
                </div>

                <div
                  className="rounded-[10px] px-2.5 py-2.5"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <div
                    className="font-mono text-[15px] font-semibold tabular-nums"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {stats.notesOnlyCount > 0 ? stats.notesOnlyCount : totalAudioText}
                  </div>
                  <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                    {stats.notesOnlyCount > 0 ? 'Notes' : 'Recorded'}
                  </div>
                </div>
              </div>

              {/* Mobile CTA Row */}
              <div className="flex flex-wrap items-center gap-2">
                <CustomButton
                  variant="primary"
                  className="flex-1"
                  onClick={() => onStartNewLecture(course.id)}
                >
                  <Icon name="plus" size={15} />
                  <span>New Lecture</span>
                </CustomButton>

                {supportsLectureQa ? (
                  <CustomButton
                    variant="secondary"
                    size="sm"
                    onClick={() => onAskAiForCourse(course.id)}
                  >
                    <Icon name="sparkles" size={15} />
                    <span>Ask AI</span>
                  </CustomButton>
                ) : null}

                <CustomButton
                  variant="secondary"
                  size="sm"
                  onClick={() => onOpenExportForCourse(course.id)}
                >
                  <Icon name="export" size={15} />
                  <span>Export</span>
                </CustomButton>
              </div>
            </section>
          ) : (
            <section
              aria-label="Course overview"
              className="flex flex-wrap items-end justify-between gap-5 pb-6"
              style={{ borderBottom: '1px solid var(--border-hairline)' }}
            >
              <div className="min-w-0 flex-1">
                <div
                  className="mb-2.5 inline-flex items-center gap-2 rounded-full px-3 py-1 text-[12px] font-semibold"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent-text)',
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: course.colorHex }}
                  />
                  <span>{courseCode}</span>
                </div>
                <h1
                  className="m-0 text-[28px] font-semibold leading-[1.2] tracking-[-0.025em]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {course.title}
                </h1>
                <div
                  data-testid="course-stats-summary"
                  className="mt-2 flex flex-wrap items-center gap-3 text-[13.5px] tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span>
                    {stats.total} {stats.total === 1 ? 'lecture' : 'lectures'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {stats.withAudioCount} with audio ({totalAudioText})
                  </span>
                  {stats.notesOnlyCount > 0 ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        {stats.notesOnlyCount} {stats.notesOnlyCount === 1 ? 'note' : 'notes'}
                      </span>
                    </>
                  ) : stats.starredCount > 0 ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{stats.starredCount} starred</span>
                    </>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {supportsLectureQa ? (
                  <CustomButton
                    variant="secondary"
                    onClick={() => onAskAiForCourse(course.id)}
                  >
                    <Icon name="sparkles" size={15} />
                    <span>Ask AI ({courseCode})</span>
                  </CustomButton>
                ) : null}

                <CustomButton
                  variant="primary"
                  onClick={() => onStartNewLecture(course.id)}
                >
                  <Icon name="mic" size={15} />
                  <span>New Lecture</span>
                </CustomButton>

                <CustomButton
                  ref={courseMenuBtnRef}
                  variant="icon"
                  aria-label={`Course actions for ${course.title}`}
                  onClick={() => setCourseMenuOpen((prev) => !prev)}
                >
                  <Icon name="more-horizontal" size={18} />
                </CustomButton>
              </div>
            </section>
          )}

          {/* Mobile Inline Course Search */}
          {isCompact ? (
            <div
              className="flex min-h-[44px] items-center gap-2 rounded-[10px] pl-3 pr-1"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
                <Icon name="search" size={15} />
              </span>
              <input
                id="course-mobile-filter-input"
                type="text"
                value={searchQuery}
                placeholder={`Filter ${course.title} lectures...`}
                aria-label={`Filter ${course.title} lectures`}
                onChange={(event) => setSearchQuery(event.target.value)}
                className="min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-[var(--text-secondary)]"
                style={{ color: 'var(--text-primary)' }}
              />
              {searchQuery.trim().length > 0 ? (
                <CustomButton
                  variant="icon"
                  aria-label="Clear course search"
                  onClick={() => setSearchQuery('')}
                >
                  <Icon name="x" size={15} />
                </CustomButton>
              ) : null}
            </div>
          ) : null}

          {/* Filter Chips & Custom Sort Selector */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              role="group"
              aria-label="Filter lectures"
              className="flex flex-wrap items-center gap-1.5"
            >
              {filterChips.map((chip) => {
                const pressed = filterKey === chip.key;
                return (
                  <button
                    key={chip.key}
                    type="button"
                    aria-pressed={pressed}
                    data-filter-chip={chip.key}
                    onClick={() => setFilterKey(chip.key)}
                    className="inline-flex min-h-[44px] min-w-[44px] items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium whitespace-nowrap transition-colors duration-150"
                    style={{
                      backgroundColor: pressed ? 'var(--accent-soft)' : 'var(--bg-rail)',
                      color: pressed ? 'var(--accent-text)' : 'var(--text-secondary)',
                      border: pressed
                        ? '1px solid transparent'
                        : '1px solid var(--border-hairline)',
                    }}
                  >
                    <span>{chip.label}</span>
                    <span className="font-mono text-[11.5px] tabular-nums">({chip.count})</span>
                  </button>
                );
              })}
            </div>

            <div className="shrink-0">
              <CustomSelect
                id="course-sort-select"
                ariaLabel="Sort lectures"
                value={sortKey}
                options={SORT_OPTIONS}
                onChange={(nextValue) => setSortKey(nextValue as CourseSortKey)}
              />
            </div>
          </div>

          {/* Lecture List */}
          {visibleLectures.length === 0 ? (
            <div
              data-testid="course-empty-lectures"
              className="flex flex-col items-center justify-center gap-2.5 rounded-xl px-6 py-12 text-center"
              style={{
                border: '1px dashed var(--border-hairline)',
                backgroundColor: 'var(--bg-rail)',
              }}
            >
              <p className="m-0 text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {courseLectures.length === 0 ? 'No lectures yet' : 'No matching lectures'}
              </p>
              <p className="m-0 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                {courseLectures.length === 0
                  ? `Start a new lecture in ${course.title} to begin taking live notes.`
                  : 'Try another filter or clear your search query.'}
              </p>
              <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                {courseLectures.length > 0 ? (
                  <CustomButton
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setFilterKey('all');
                      setSearchQuery('');
                    }}
                  >
                    Reset filters
                  </CustomButton>
                ) : null}
                <CustomButton
                  variant="primary"
                  size="sm"
                  onClick={() => onStartNewLecture(course.id)}
                >
                  <Icon name="mic" size={14} />
                  <span>New Lecture</span>
                </CustomButton>
              </div>
            </div>
          ) : (
            <section aria-label="Course lectures" className="flex flex-col gap-2.5">
              {visibleLectures.map((lecture) => {
                const isStarred = starredLectureIds.has(lecture.id);
                const badgeText = getLectureBadgeText(lecture);
                const hasAudio = lectureHasAudio(lecture);
                const durationText = hasAudio
                  ? formatExportTimestampMs(lecture.durationMs)
                  : 'Text only';

                return (
                  <article
                    key={lecture.id}
                    data-course-lecture={lecture.id}
                    className={`flex gap-3 rounded-[12px] p-4 transition-colors duration-150 hover:bg-[var(--bg-rail)] ${
                      isCompact
                        ? 'flex-col'
                        : 'flex-row items-center justify-between'
                    }`}
                    style={{
                      backgroundColor: 'var(--bg-card)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectLecture(lecture.id)}
                      className="flex min-h-[44px] min-w-0 flex-1 flex-col items-start gap-1 text-left"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <h2
                          className="m-0 text-[15px] font-semibold leading-[1.35]"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {lecture.title}
                        </h2>
                        <span
                          className="rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: hasAudio
                              ? 'var(--accent-soft)'
                              : 'var(--bg-subtle)',
                            color: hasAudio ? 'var(--accent-text)' : 'var(--text-secondary)',
                          }}
                        >
                          {badgeText}
                        </span>
                      </div>
                      <p
                        className="m-0 line-clamp-2 text-[13px] leading-[1.45]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {getLecturePreviewText(lecture, course)}
                      </p>
                    </button>

                    <div
                      className={`flex shrink-0 items-center gap-1.5 ${
                        isCompact ? 'justify-between border-t pt-2' : ''
                      }`}
                      style={
                        isCompact
                          ? { borderColor: 'var(--border-subtle)' }
                          : undefined
                      }
                    >
                      <div
                        className="flex items-center gap-2.5 pr-1 font-mono text-[12px] tabular-nums"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <span>{formatShortDate(lecture.startedAt)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{durationText}</span>
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          aria-label={
                            isStarred
                              ? `Remove star from ${lecture.title}`
                              : `Star ${lecture.title}`
                          }
                          aria-pressed={isStarred}
                          onClick={() => onToggleStarred(lecture.id)}
                          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                          style={{
                            color: isStarred ? 'var(--warning)' : 'var(--text-secondary)',
                          }}
                        >
                          <Icon name="star" size={16} filled={isStarred} />
                        </button>

                        <button
                          type="button"
                          aria-label={`Delete ${lecture.title}`}
                          disabled={lecture.status !== 'COMPLETED'}
                          onClick={() => setPendingDeleteLecture(lecture)}
                          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg transition-colors duration-150 hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-45"
                          style={{ color: 'var(--danger-text)' }}
                        >
                          <Icon name="trash" size={16} />
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </section>
          )}
        </div>
      </main>

      {/* Mobile Floating Bottom Dock */}
      {isCompact ? (
        <div
          className="pointer-events-none fixed inset-x-4 flex justify-center"
          style={{
            bottom: 'max(14px, env(safe-area-inset-bottom))',
            zIndex: 'var(--z-chrome)',
          }}
        >
          <nav
            aria-label="Course quick navigation"
            className="pointer-events-auto flex items-center gap-1.5 rounded-full p-1.5 backdrop-blur-[16px]"
            style={{
              backgroundColor: 'var(--bg-dock)',
              border: '1px solid var(--border-hairline)',
              boxShadow: 'var(--shadow-float)',
            }}
          >
            <button
              type="button"
              onClick={onBackHome}
              className="inline-flex min-h-[44px] min-w-[44px] items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Icon name="home" size={16} />
              <span>Home</span>
            </button>

            <button
              type="button"
              data-active="true"
              aria-current="page"
              className="inline-flex min-h-[44px] min-w-[44px] items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent-text)',
              }}
            >
              <Icon name="book" size={16} />
              <span>Course</span>
            </button>

            <button
              type="button"
              onClick={() => onStartNewLecture(course.id)}
              className="inline-flex min-h-[44px] min-w-[44px] items-center gap-1.5 rounded-full px-4 text-[13px] font-semibold"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--on-accent)',
              }}
            >
              <Icon name="mic" size={15} />
              <span>Record</span>
            </button>
          </nav>
        </div>
      ) : null}

      {/* Course Options Popover */}
      <Popover
        open={courseMenuOpen}
        onClose={() => setCourseMenuOpen(false)}
        anchorRef={courseMenuBtnRef}
        ariaLabel="Course options"
        align="end"
        className="w-[220px]"
      >
        <div className="flex flex-col gap-1">
          <CustomButton
            variant="ghost"
            className="w-full justify-start"
            onClick={() => {
              setCourseMenuOpen(false);
              onEditCourse(course);
            }}
          >
            <Icon name="pencil" size={16} />
            <span>Rename Course</span>
          </CustomButton>

          <CustomButton
            variant="ghost"
            className="w-full justify-start"
            onClick={() => {
              setCourseMenuOpen(false);
              onOpenExportForCourse(course.id);
            }}
          >
            <Icon name="export" size={16} />
            <span>Export Course</span>
          </CustomButton>

          <CustomButton
            variant="ghost"
            className="w-full justify-start"
            onClick={() => {
              setCourseMenuOpen(false);
              onOpenSettings();
            }}
          >
            <Icon name="settings" size={16} />
            <span>Settings</span>
          </CustomButton>

          <div
            className="my-1 h-px w-full"
            style={{ backgroundColor: 'var(--border-hairline)' }}
          />

          <CustomButton
            variant="ghost"
            className="w-full justify-start"
            style={{ color: 'var(--danger-text)' }}
            onClick={() => {
              setCourseMenuOpen(false);
              setConfirmDeleteCourseOpen(true);
            }}
          >
            <Icon name="trash" size={16} />
            <span>Delete Course</span>
          </CustomButton>
        </div>
      </Popover>

      {/* Safe Non-Native Delete Course Confirmation */}
      <CustomAlertDialog
        open={confirmDeleteCourseOpen}
        title="Delete this course?"
        description={`Removing "${course.title}" deletes its lectures and saved notes from this workspace.`}
        cancelLabel="Cancel"
        confirmLabel="Delete Course"
        confirmVariant="danger"
        onCancel={() => setConfirmDeleteCourseOpen(false)}
        onConfirm={handleConfirmDeleteCourse}
      />

      {/* Safe Non-Native Delete Lecture Confirmation */}
      <CustomAlertDialog
        open={pendingDeleteLecture !== null}
        title="Delete this lecture?"
        description={
          pendingDeleteLecture
            ? `Remove "${pendingDeleteLecture.title}" and its saved notes from ${course.title}?`
            : ''
        }
        cancelLabel="Cancel"
        confirmLabel="Delete Lecture"
        confirmVariant="danger"
        onCancel={() => setPendingDeleteLecture(null)}
        onConfirm={handleConfirmDeleteLecture}
      />
    </div>
  );
}
