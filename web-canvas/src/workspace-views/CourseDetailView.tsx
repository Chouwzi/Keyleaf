import { useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import type { AppTheme, Course, Lecture } from '../bridge-client/types';
import { useI18n } from '../i18n';
import { AUDIO_VIDEO_IMPORT_ACCEPT } from '../shared/fileSummary';
import { formatExportTimestampMs } from '../shared/noteFormatting';
import {
  CustomAlertDialog,
  CustomButton,
  CustomSelect,
  Icon,
  KeyleafLogo,
  Popover,
  SegmentedControl,
  Tooltip,
  useToast,
  type SelectOption,
} from '../ui-primitives';
import { AccountStatusButton } from './AccountStatusButton';
import { LibraryCourseSidebar } from './LibraryCourseSidebar';
import { usePaneShiftGlide } from './usePaneShiftGlide';
import type { UserProfile } from './useWorkspaceStorage';

export type CourseDetailViewProps = Readonly<{
  isCompact: boolean;
  theme: AppTheme;
  course: Course;
  courses?: readonly Course[];
  lectures: readonly Lecture[];
  starredLectureIds: ReadonlySet<string>;
  supportsLectureQa: boolean;
  askInspectorSlot?: ReactNode;
  askInspectorOpen?: boolean;
  courseMode?: 'lectures' | 'studio';
  onChangeCourseMode?: (mode: 'lectures' | 'studio') => void;
  studioSlot?: ReactNode;
  onBackHome: () => void;
  onOpenStarred?: () => void;
  onOpenAiChat?: () => void;
  onSelectCourse?: (courseId: string) => void;
  onNewCourse?: () => void;
  onSelectLecture: (lectureId: string) => void;
  onStartNewLecture: (courseId: string) => void;
  onImportAudioFile?: (courseId: string, file: File) => void;
  onOpenFileImport?: (courseId: string) => void;
  onAskAiForCourse: (courseId: string) => void;
  onEditCourse: (course: Course) => void;
  onDeleteCourse: (course: Course) => void;
  onDeleteLecture: (lecture: Lecture) => void;
  onToggleStarred: (lectureId: string) => void;
  onOpenExportForCourse: (courseId: string) => void;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  userProfile?: UserProfile;
  onOpenAccount?: () => void;
}>;

type CourseFilterKey = 'all' | 'recorded' | 'audio' | 'starred';
type CourseSortKey = 'newest' | 'oldest' | 'longest' | 'title';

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

function formatShortDate(timestampMs: number, language: 'en' | 'vi'): string {
  return new Intl.DateTimeFormat(language === 'vi' ? 'vi-VN' : 'en-US', {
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
  return 'Outline Only';
}

function getLecturePreviewText(lecture: Lecture): string | null {
  if (lecture.status === 'RECORDING') {
    return 'Capture in progress. Open to follow live structured notes.';
  }
  if (lecture.status === 'PAUSED') {
    return 'Recording paused. Open to resume or review captured notes.';
  }
  return null;
}

export function CourseDetailView({
  isCompact,
  theme,
  course,
  courses,
  lectures,
  starredLectureIds,
  supportsLectureQa,
  askInspectorSlot,
  askInspectorOpen = false,
  courseMode = 'lectures',
  onChangeCourseMode,
  studioSlot,
  onBackHome,
  onOpenStarred,
  onOpenAiChat,
  onSelectCourse,
  onNewCourse,
  onSelectLecture,
  onStartNewLecture,
  onImportAudioFile,
  onOpenFileImport,
  onAskAiForCourse,
  onEditCourse,
  onDeleteCourse,
  onDeleteLecture,
  onToggleStarred,
  onOpenExportForCourse,
  onToggleTheme,
  onOpenSettings,
  userProfile,
  onOpenAccount,
}: CourseDetailViewProps) {
  const { t, language } = useI18n();
  const { pushToast } = useToast();
  const sortOptions = useMemo<readonly SelectOption[]>(
    () => [
      { value: 'newest', label: t('home.sortNewest') },
      { value: 'oldest', label: t('home.sortOldest') },
      { value: 'longest', label: t('home.sortLongest') },
      { value: 'title', label: t('home.sortTitle') },
    ],
    [t],
  );
  const resolveLectureBadge = (lecture: Lecture): string => {
    if (lecture.status === 'RECORDING') return t('sessionSidebar.recording');
    if (lecture.status === 'PAUSED') return t('sessionSidebar.paused');
    if (lectureHasAudio(lecture)) return t('courseDetail.badgeTranscribed');
    return t('courseDetail.badgeOutlineOnly');
  };
  const [filterKey, setFilterKey] = useState<CourseFilterKey>('all');
  const [sortKey, setSortKey] = useState<CourseSortKey>('newest');
  const [searchQuery, setSearchQuery] = useState('');
  const [courseMenuOpen, setCourseMenuOpen] = useState(false);
  const [confirmDeleteCourseOpen, setConfirmDeleteCourseOpen] = useState(false);
  const [pendingDeleteLecture, setPendingDeleteLecture] = useState<Lecture | null>(null);

  const courseMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);

  usePaneShiftGlide({
    containerRef: mainRef,
    targetSelector: '.kl-pane-glide-content',
    layoutKey: String(Boolean(askInspectorOpen && !isCompact)),
    resetKey: course.id,
    enabled: !isCompact,
  });

  const handleImportFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !onImportAudioFile) return;
    onImportAudioFile(course.id, file);
  };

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
      title: t('courseDetail.courseDeleted'),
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
      title: t('courseDetail.lectureDeleted'),
      description: target.title,
    });
  };

  const filterChips: ReadonlyArray<{ key: CourseFilterKey; label: string; count: number }> = [
    { key: 'all', label: t('home.all'), count: stats.total },
    { key: 'recorded', label: t('courseDetail.filterRecorded'), count: stats.recordedCount },
    {
      key: 'audio',
      label: isCompact ? t('courseDetail.filterAudioShort') : t('courseDetail.filterWithAudio'),
      count: stats.withAudioCount,
    },
    { key: 'starred', label: t('home.starred'), count: stats.starredCount },
  ];

  let courseHeaderClass = 'flex flex-wrap items-end justify-between gap-5 pb-5';
  if (isCompact) {
    courseHeaderClass = 'flex flex-col gap-3';
  } else if (askInspectorOpen) {
    courseHeaderClass = 'flex flex-col items-stretch gap-3.5 pb-5';
  }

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
      {onImportAudioFile && !onOpenFileImport ? (
        <input
          ref={fileInputRef}
          type="file"
          accept={AUDIO_VIDEO_IMPORT_ACCEPT}
          aria-label={t('fileImport.inputCourse')}
          data-testid="course-import-audio-input"
          style={{ display: 'none' }}
          onChange={handleImportFileChange}
        />
      ) : null}

      {/* Top Bar */}
      <header
        aria-label="Course navigation"
        className={
          isCompact
            ? 'kl-glass-surface flex h-[52px] shrink-0 items-center justify-between gap-2 px-2.5'
            : 'flex h-[52px] shrink-0 items-center justify-between gap-2 px-5'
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
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {isCompact ? (
            <>
              <button
                type="button"
                data-testid="mobile-back-home"
                aria-label="Back to Home"
                onClick={onBackHome}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center gap-0.5 rounded-lg border-0 bg-transparent px-1 text-[14px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--accent-text)' }}
              >
                <Icon name="chevron-left" size={18} className="shrink-0" />
                <span>{t('topCourseStrip.home')}</span>
              </button>
              <span
                className="min-w-0 flex-1 truncate text-center text-[15px] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {course.title}
              </span>
            </>
          ) : (
            <>
              <KeyleafLogo size={18} />
              <span
                aria-hidden="true"
                className="mx-1 h-4 w-px shrink-0"
                style={{ backgroundColor: 'var(--border-hairline)' }}
              />
              <button
                type="button"
                data-testid="nav-crumb-home"
                onClick={onBackHome}
                aria-label="Back to Home"
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center border-0 bg-transparent p-0"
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
              <Icon
                name="chevron-right"
                size={13}
                aria-hidden="true"
                className="shrink-0"
                style={{ color: 'var(--text-muted)' }}
              />
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: course.colorHex }}
                />
                <span
                  className="truncate text-[13.5px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {course.title}
                </span>
              </span>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!isCompact && courseLectures.length > 0 ? (
            <div
              className="kl-focus-ring flex h-[36px] w-[220px] items-center gap-1.5 rounded-[8px] border border-transparent pl-2.5 pr-1.5"
              style={{
                backgroundColor: 'var(--bg-subtle)',
              }}
            >
              <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
                <Icon name="search" size={14} />
              </span>
              <input
                id="course-filter-input"
                type="text"
                value={searchQuery}
                placeholder={t('courseDetail.filterPlaceholder', { code: courseCode })}
                aria-label={`Filter ${course.title} lectures`}
                onChange={(event) => setSearchQuery(event.target.value)}
                className="kl-input-bare -my-1 h-[44px] min-h-[44px] w-full min-w-0 flex-1 bg-transparent py-[12px] text-[12.5px] leading-[20px] outline-none placeholder:text-[var(--text-secondary)]"
                style={{ color: 'var(--text-primary)' }}
              />
              {searchQuery.trim().length > 0 ? (
                <Tooltip content={t('topCourseStrip.clearSearch')} placement="bottom">
                  <CustomButton
                    variant="icon"
                    visualSize="xs"
                    aria-label="Clear course search"
                    className="-mr-2"
                    onClick={() => setSearchQuery('')}
                  >
                    <Icon name="x" size={13} />
                  </CustomButton>
                </Tooltip>
              ) : null}
            </div>
          ) : null}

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

          <AccountStatusButton
            userProfile={userProfile}
            isCompact={isCompact}
            onOpenAccount={onOpenAccount}
            onOpenSettings={onOpenSettings}
          />

          {isCompact ? (
            <CustomButton
              ref={courseMenuBtnRef}
              variant="icon"
              visualSize="md"
              aria-label={`Course actions for ${course.title}`}
              onClick={() => setCourseMenuOpen((prev) => !prev)}
            >
              <Icon name="more-horizontal" size={18} />
            </CustomButton>
          ) : (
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
          )}
        </div>
      </header>

      {/* Main Scrollable Body with Persistent Course Sidebar on Desktop */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!isCompact && courses && onSelectCourse ? (
          <LibraryCourseSidebar
            courses={courses}
            lectures={lectures}
            starredLectureIds={starredLectureIds}
            selection={{ kind: 'course', courseId: course.id }}
            onSelectAll={onBackHome}
            onSelectStarred={onOpenStarred}
            onSelectAiChat={onOpenAiChat}
            onSelectCourse={onSelectCourse}
            onNewCourse={onNewCourse}
          />
        ) : null}

      <main
        ref={mainRef}
        className={`min-h-0 flex-1 overflow-y-auto ${isCompact ? 'px-4 pt-4 pb-[max(32px,env(safe-area-inset-bottom))]' : 'px-8 py-8 pb-16'}`}
      >
        <div
          className={`kl-pane-glide-content mx-auto flex w-full flex-col ${isCompact ? 'gap-4' : 'max-w-[980px] gap-5'}`}
        >
          {/* Borderless Apple Notes / Voice Memos Course Header */}
          <section
            aria-label="Course overview"
            className={courseHeaderClass}
            style={
              isCompact
                ? undefined
                : { borderBottom: '1px solid var(--border-hairline)' }
            }
          >
            <div className={isCompact || askInspectorOpen ? 'min-w-0 flex-1' : 'min-w-[260px] flex-1'}>
              <div className="flex items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: course.colorHex }}
                />
                <h1
                  className={
                    isCompact
                      ? 'm-0 truncate text-[24px] font-semibold leading-[1.2] tracking-[-0.025em]'
                      : 'm-0 text-[28px] font-semibold leading-[1.2] tracking-[-0.025em] text-balance'
                  }
                  style={{ color: 'var(--text-primary)' }}
                >
                  {course.title}
                </h1>
              </div>

              <div
                data-testid="course-stats-summary"
                className="mt-1.5 flex flex-wrap items-center gap-2 text-[13.5px] tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span>
                  {stats.total === 1
                    ? t('courseAsk.lectureCountOne')
                    : t('courseAsk.lectureCount', { count: stats.total })}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {t('courseDetail.withAudioSummary', {
                    count: stats.withAudioCount,
                    duration: totalAudioText,
                  })}
                </span>
                {stats.notesOnlyCount > 0 ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      {stats.notesOnlyCount === 1
                        ? t('courseDetail.noteOne')
                        : t('courseDetail.notesCount', { count: stats.notesOnlyCount })}
                    </span>
                  </>
                ) : null}
                {stats.starredCount > 0 ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{t('courseDetail.starredCount', { count: stats.starredCount })}</span>
                  </>
                ) : null}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <CustomButton
                variant="primary"
                visualSize="md"
                className={isCompact ? 'flex-1' : undefined}
                pillClassName={isCompact ? 'w-full justify-center' : 'h-[38px] rounded-[9px] px-4'}
                onClick={() => onStartNewLecture(course.id)}
              >
                <Icon name="plus" size={15} />
                <span>{t('home.newLecture')}</span>
              </CustomButton>

              {onOpenFileImport || onImportAudioFile ? (
                <CustomButton
                  variant="secondary"
                  visualSize="md"
                  pillClassName={isCompact ? undefined : 'h-[38px] rounded-[9px]'}
                  onClick={() => onOpenFileImport ? onOpenFileImport(course.id) : fileInputRef.current?.click()}
                >
                  <Icon name="upload" size={15} />
                  <span>{t(onOpenFileImport ? 'home.importFile' : 'courseDetail.importAudio')}</span>
                </CustomButton>
              ) : null}

              {supportsLectureQa && courseLectures.length > 0 ? (
                <CustomButton
                  variant="secondary"
                  visualSize="md"
                  data-testid="course-ask-ai-button"
                  aria-pressed={Boolean(askInspectorOpen)}
                  pillClassName={isCompact ? undefined : 'h-[38px] rounded-[9px]'}
                  style={
                    askInspectorOpen && !isCompact
                      ? {
                          backgroundColor: 'var(--accent-soft)',
                          color: 'var(--accent-text)',
                          border: '1px solid var(--accent-surface-border)',
                        }
                      : undefined
                  }
                  onClick={() => onAskAiForCourse(course.id)}
                >
                  <Icon name="sparkles" size={14} />
                  <span>
                    {isCompact
                      ? t('courseAsk.buttonShort')
                      : t('courseDetail.askAiCode', { code: courseCode })}
                  </span>
                </CustomButton>
              ) : null}

              {!isCompact ? (
                <Tooltip content={t('courseDetail.optionsTooltip')} placement="bottom" disabled={courseMenuOpen}>
                  <CustomButton
                    ref={courseMenuBtnRef}
                    variant="icon"
                    visualSize="sm"
                    aria-label={`Course actions for ${course.title}`}
                    onClick={() => setCourseMenuOpen((prev) => !prev)}
                  >
                    <Icon name="more-horizontal" size={16} />
                  </CustomButton>
                </Tooltip>
              ) : null}
            </div>
          </section>

          {/* Course Mode Switcher (Lectures | Study Studio) directly below Course header */}
          {courseLectures.length > 0 && onChangeCourseMode ? (
            <div data-testid="course-mode-switcher" className="flex items-center">
              <SegmentedControl<'lectures' | 'studio'>
                ariaLabel={t('studio.courseModeAria')}
                size="sm"
                fullWidth={isCompact}
                value={courseMode}
                onChange={onChangeCourseMode}
                options={[
                  {
                    value: 'lectures',
                    label: t('studio.courseLectures'),
                    testId: 'course-mode-lectures',
                  },
                  {
                    value: 'studio',
                    label: t('studio.courseStudio'),
                    testId: 'course-mode-studio',
                  },
                ]}
              />
            </div>
          ) : null}

          {courseMode === 'studio' && courseLectures.length > 0 && studioSlot ? (
            <div data-testid="course-studio-container" className="min-w-0">
              {studioSlot}
            </div>
          ) : (
            <>
          {/* Filter Chips & Sort Selector (only shown when course has lectures) */}
          {courseLectures.length > 0 ? (
            <div className="flex flex-col gap-2.5">
              {isCompact ? (
                <div className="flex items-center gap-2">
                  <div
                    className="kl-focus-ring flex h-[44px] min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-transparent px-3"
                    style={{ backgroundColor: 'var(--bg-subtle)' }}
                  >
                    <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
                      <Icon name="search" size={15} />
                    </span>
                    <input
                      id="course-mobile-filter-input"
                      type="text"
                      value={searchQuery}
                      placeholder={t('courseDetail.filterPlaceholder', { code: courseCode })}
                      aria-label={`Filter ${course.title} lectures`}
                      onChange={(event) => setSearchQuery(event.target.value)}
                      className="kl-input-bare h-[44px] min-h-[44px] w-full min-w-0 flex-1 bg-transparent py-[11px] text-[16px] leading-[22px] outline-none placeholder:text-[var(--text-secondary)]"
                      style={{ color: 'var(--text-primary)' }}
                    />
                    {searchQuery.trim().length > 0 ? (
                      <CustomButton
                        variant="icon"
                        visualSize="xs"
                        aria-label="Clear course search"
                        className="-mr-2"
                        onClick={() => setSearchQuery('')}
                      >
                        <Icon name="x" size={14} />
                      </CustomButton>
                    ) : null}
                  </div>
                  <div className="shrink-0">
                    <CustomSelect
                      id="course-mobile-sort-select"
                      ariaLabel="Sort lectures"
                      variant="ghost"
                      value={sortKey}
                      options={sortOptions}
                      onChange={(nextValue) => setSortKey(nextValue as CourseSortKey)}
                    />
                  </div>
                </div>
              ) : null}

              <div className="flex items-center justify-between gap-3">
              <div
                role="group"
                aria-label="Filter lectures"
                className={
                  isCompact
                    ? 'kl-scroll-fade-x flex w-full flex-nowrap items-center gap-1.5 pr-6'
                    : 'flex flex-wrap items-center gap-1.5'
                }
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
                      className={
                        isCompact
                          ? 'inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center border-0 bg-transparent p-0'
                          : '-my-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center border-0 bg-transparent p-0'
                      }
                    >
                      <span
                        className="inline-flex h-[30px] items-center gap-1 rounded-full px-3 text-[12px] font-medium whitespace-nowrap transition-colors duration-150 md:text-[12.5px]"
                        style={{
                          backgroundColor: pressed ? 'var(--accent-soft)' : 'var(--bg-rail)',
                          color: pressed ? 'var(--accent-text)' : 'var(--text-secondary)',
                          border: pressed
                            ? '1px solid var(--accent-surface-border)'
                            : '1px solid var(--border-hairline)',
                        }}
                      >
                        <span>{chip.label}</span>
                        {isCompact && chip.count > 0 ? (
                          <span className="font-mono text-[11px] tabular-nums opacity-75">
                            {chip.count}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>

              {!isCompact ? (
                <div className="shrink-0">
                  <CustomSelect
                    id="course-sort-select"
                    ariaLabel="Sort lectures"
                    variant="ghost"
                    value={sortKey}
                    options={sortOptions}
                    onChange={(nextValue) => setSortKey(nextValue as CourseSortKey)}
                  />
                </div>
              ) : null}
            </div>
            </div>
          ) : null}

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
                {courseLectures.length === 0
                  ? t('courseDetail.noLecturesYet')
                  : t('home.noMatchingTitle')}
              </p>
              <p className="m-0 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                {courseLectures.length === 0
                  ? t('courseDetail.noLecturesDesc', { course: course.title })
                  : t('courseDetail.noMatchingDesc')}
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
                    {t('home.resetFilters')}
                  </CustomButton>
                ) : null}
                <CustomButton
                  variant="primary"
                  size="sm"
                  onClick={() => onStartNewLecture(course.id)}
                >
                  <Icon name="mic" size={14} />
                  <span>{t('home.newLecture')}</span>
                </CustomButton>
              </div>
            </div>
          ) : (
            <section
              aria-label="Course lectures"
              className="overflow-hidden rounded-[14px]"
              style={{
                backgroundColor: 'var(--bg-card)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              {visibleLectures.map((lecture, idx) => {
                const isStarred = starredLectureIds.has(lecture.id);
                const badgeText = resolveLectureBadge(lecture);
                const hasAudio = lectureHasAudio(lecture);
                const durationText = hasAudio
                  ? formatExportTimestampMs(lecture.durationMs)
                  : t('courseDetail.textOnly');
                const preview = getLecturePreviewText(lecture);

                return (
                  <article
                    key={lecture.id}
                    data-course-lecture={lecture.id}
                    className={`group relative flex items-center justify-between gap-3 transition-colors duration-150 hover:bg-[var(--bg-hover)] ${
                      isCompact ? 'min-h-[58px] px-3.5 py-2.5' : 'min-h-[62px] px-4 py-3'
                    }`}
                    style={
                      idx > 0
                        ? { borderTop: '1px solid var(--border-subtle)' }
                        : undefined
                    }
                  >
                    <button
                      type="button"
                      onClick={() => onSelectLecture(lecture.id)}
                      className="flex min-h-[44px] min-w-0 flex-1 cursor-pointer flex-col items-start justify-center gap-0.5 border-0 bg-transparent p-0 text-left after:absolute after:inset-0 after:content-['']"
                    >
                      <h2
                        className={
                          isCompact
                            ? 'm-0 line-clamp-1 text-[14.5px] font-semibold leading-[1.3]'
                            : 'm-0 line-clamp-1 text-[15px] font-semibold leading-[1.35]'
                        }
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {lecture.title}
                      </h2>
                      <div
                        className="flex flex-wrap items-center gap-1.5 text-[12px] tabular-nums"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <span>{badgeText}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatShortDate(lecture.startedAt, language)}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono text-[11.5px]">{durationText}</span>
                      </div>
                      {preview ? (
                        <p
                          className="m-0 line-clamp-1 text-[12px] leading-[1.45] text-pretty"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {preview}
                        </p>
                      ) : null}
                    </button>

                    <div className="-mr-2 flex shrink-0 items-center">
                      <Tooltip
                        content={
                          isStarred
                            ? t('desktopStudioRail.unstarLecture')
                            : t('desktopStudioRail.starLecture')
                        }
                        placement="top"
                        wrapperClassName="relative z-10"
                      >
                        <button
                          type="button"
                          aria-label={
                            isStarred
                              ? `Remove star from ${lecture.title}`
                              : `Star ${lecture.title}`
                          }
                          aria-pressed={isStarred}
                          onClick={() => onToggleStarred(lecture.id)}
                          className={`group/star inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 transition-opacity duration-150 ${
                            isStarred || isCompact
                              ? 'opacity-100'
                              : 'opacity-55 group-hover:opacity-100 group-focus-within:opacity-100'
                          }`}
                          style={{
                            color: isStarred ? 'var(--warning)' : 'var(--text-muted)',
                          }}
                        >
                          <span className="inline-flex size-[28px] items-center justify-center rounded-[7px] transition-colors duration-150 group-hover/star:bg-[var(--bg-subtle)]">
                            <Icon name="star" size={isCompact ? 15 : 14} filled={isStarred} />
                          </span>
                        </button>
                      </Tooltip>

                      {!isCompact ? (
                        <Tooltip
                          content={t('courseDetail.deleteLectureTip')}
                          placement="top"
                          wrapperClassName="relative z-10 -ml-1.5"
                        >
                          <CustomButton
                            variant="icon"
                            visualSize="xs"
                            aria-label={`Delete ${lecture.title}`}
                            disabled={lecture.status !== 'COMPLETED'}
                            onClick={() => setPendingDeleteLecture(lecture)}
                            className="opacity-100 transition-opacity duration-150 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100"
                            style={{ color: 'var(--danger-text)' }}
                          >
                            <Icon name="trash" size={14} />
                          </CustomButton>
                        </Tooltip>
                      ) : null}

                      <span
                        aria-hidden="true"
                        data-testid="course-lecture-chevron"
                        className="pointer-events-none -ml-1.5 inline-flex size-[44px] shrink-0 items-center justify-center"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <Icon name="chevron-right" size={15} />
                      </span>
                    </div>
                  </article>
                );
              })}
            </section>
          )}
            </>
          )}
        </div>
      </main>

      {!isCompact && askInspectorSlot ? askInspectorSlot : null}
      </div>

      {/* Course Options Popover */}
      <Popover
        open={courseMenuOpen}
        onClose={() => setCourseMenuOpen(false)}
        anchorRef={courseMenuBtnRef}
        ariaLabel={t('courseDetail.optionsTooltip')}
        align="end"
        className="w-[220px]"
      >
        <div className="flex flex-col gap-1">
          {isCompact && supportsLectureQa && courseLectures.length > 0 ? (
            <CustomButton
              variant="ghost"
              className="w-full justify-start"
              onClick={() => {
                setCourseMenuOpen(false);
                onAskAiForCourse(course.id);
              }}
            >
              <Icon name="sparkles" size={16} />
              <span>{t('courseAsk.buttonShort')}</span>
            </CustomButton>
          ) : null}

          <CustomButton
            variant="ghost"
            className="w-full justify-start"
            onClick={() => {
              setCourseMenuOpen(false);
              onEditCourse(course);
            }}
          >
            <Icon name="pencil" size={16} />
            <span>{t('courseDetail.renameCourse')}</span>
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
            <span>{t('courseDetail.exportCourse')}</span>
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
            <span>{t('settings.title')}</span>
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
            <span>{t('courseDetail.deleteCourse')}</span>
          </CustomButton>
        </div>
      </Popover>

      {/* Safe Non-Native Delete Course Confirmation */}
      <CustomAlertDialog
        open={confirmDeleteCourseOpen}
        title={t('confirm.deleteCourseTitle')}
        description={t('courseDetail.deleteCourseConfirmDesc', { course: course.title })}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('courseDetail.deleteCourse')}
        confirmVariant="danger"
        onCancel={() => setConfirmDeleteCourseOpen(false)}
        onConfirm={handleConfirmDeleteCourse}
      />

      {/* Safe Non-Native Delete Lecture Confirmation */}
      <CustomAlertDialog
        open={pendingDeleteLecture !== null}
        title={t('confirm.deleteLectureTitle')}
        description={
          pendingDeleteLecture
            ? t('courseDetail.deleteLectureConfirmDesc', {
                lecture: pendingDeleteLecture.title,
                course: course.title,
              })
            : ''
        }
        cancelLabel={t('common.cancel')}
        confirmLabel={t('courseDetail.deleteLecture')}
        confirmVariant="danger"
        onCancel={() => setPendingDeleteLecture(null)}
        onConfirm={handleConfirmDeleteLecture}
      />
    </div>
  );
}
