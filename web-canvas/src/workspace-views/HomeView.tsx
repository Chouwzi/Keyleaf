import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from 'react';
import { sanitizeImportedAudioFilename } from '../bridge-client/audioImportValidation';
import type { AppTheme, Course, Lecture } from '../bridge-client/types';
import { useI18n } from '../i18n';
import { formatExportTimestampMs } from '../shared/noteFormatting';
import {
  CustomButton,
  CustomSelect,
  Icon,
  KeyleafLogo,
  Tooltip,
  useToast,
  type SelectOption,
} from '../ui-primitives';
import { AccountStatusButton } from './AccountStatusButton';
import {
  buildSortedCourseEntries,
  LibraryCourseSidebar,
  MobileCoursesSheet,
} from './LibraryCourseSidebar';
import type { UserProfile } from './useWorkspaceStorage';
import { usePaneShiftGlide } from './usePaneShiftGlide';

export type HomeViewProps = Readonly<{
  isCompact: boolean;
  theme: AppTheme;
  courses: readonly Course[];
  lectures: readonly Lecture[];
  activeCourseId: string | null;
  initialLibraryTab?: 'all' | 'starred';
  starredLectureIds: ReadonlySet<string>;
  userProfile: UserProfile;
  askPillSlot?: ReactNode;
  askInspectorSlot?: ReactNode;
  askInspectorOpen?: boolean;
  onSelectLecture: (lectureId: string) => void;
  onOpenCourseDetail: (courseId: string) => void;
  onOpenAiChat?: () => void;
  onNewCourse: () => void;
  onStartNewLecture: (courseId: string) => void;
  onImportAudioFile: (courseId: string, file: File) => void;
  onOpenFileImport?: (courseId: string) => void;
  onToggleStarred: (lectureId: string) => void;
  onOpenGlobalSearch: (initialQuery?: string) => void;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onOpenAccount: () => void;
  onNewBlankNote?: (courseId: string) => void;
  onAskAiPrompt?: (prompt: string) => void;
}>;

type HomeLibraryTab = 'all' | 'starred';
type HomeSortKey = 'newest' | 'oldest' | 'longest' | 'title';

function formatRelativeDate(
  timestampMs: number,
  t: ReturnType<typeof useI18n>['t'],
  language: 'en' | 'vi',
): string {
  const now = Date.now();
  const diffMs = Math.max(0, now - timestampMs);
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return t('home.justNow');
  if (diffMins < 60) return t('home.minsAgo', { count: diffMins });
  const diffHours = Math.floor(diffMs / 3_600_000);
  if (diffHours < 24) return t('home.hoursAgo', { count: diffHours });
  const diffDays = Math.floor(diffMs / 86_400_000);
  if (diffDays === 1) return t('home.yesterday');
  if (diffDays < 7) return t('home.daysAgo', { count: diffDays });
  return new Intl.DateTimeFormat(language === 'vi' ? 'vi-VN' : 'en-US', {
    month: 'short',
    day: 'numeric',
  }).format(new Date(timestampMs));
}

function formatLectureDurationBadge(
  lecture: Lecture,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (lecture.status === 'RECORDING') return t('home.badgeLive');
  if (lecture.status === 'PAUSED') return t('sessionSidebar.paused');
  if (lecture.durationMs > 0) return formatExportTimestampMs(lecture.durationMs);
  return t('home.badgeNotes');
}

function getLectureSubtitle(
  lecture: Lecture,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  if (lecture.status === 'RECORDING') {
    return t('home.subtitleRecording');
  }
  if (lecture.status === 'PAUSED') {
    return t('home.subtitlePaused');
  }
  return null;
}

function getLectureStatusLabel(
  lecture: Lecture,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (lecture.status === 'RECORDING') return t('sessionSidebar.recording');
  if (lecture.status === 'PAUSED') return t('sessionSidebar.paused');
  if (lecture.durationMs > 0 || lecture.audioPath.trim().length > 0) {
    return t('home.statusAudioSaved');
  }
  return t('home.statusNotesOnly');
}

export function HomeView({
  isCompact,
  theme,
  courses,
  lectures,
  activeCourseId,
  initialLibraryTab = 'all',
  starredLectureIds,
  userProfile,
  askPillSlot,
  askInspectorSlot,
  askInspectorOpen = false,
  onSelectLecture,
  onOpenCourseDetail,
  onOpenAiChat,
  onNewCourse,
  onStartNewLecture,
  onImportAudioFile,
  onOpenFileImport,
  onToggleStarred,
  onOpenGlobalSearch,
  onToggleTheme,
  onOpenSettings,
  onOpenAccount,
  onNewBlankNote: _onNewBlankNote,
  onAskAiPrompt: _onAskAiPrompt,
}: HomeViewProps) {
  const { t, language } = useI18n();
  const { pushToast } = useToast();
  const homeSortOptions = useMemo<readonly SelectOption[]>(
    () => [
      { value: 'newest', label: t('home.sortNewest') },
      { value: 'oldest', label: t('home.sortOldest') },
      { value: 'longest', label: t('home.sortLongest') },
      { value: 'title', label: t('home.sortTitle') },
    ],
    [t],
  );
  const [libraryTab, setLibraryTab] = useState<HomeLibraryTab>(initialLibraryTab);

  useEffect(() => {
    setLibraryTab(initialLibraryTab);
  }, [initialLibraryTab]);
  const [sortKey, setSortKey] = useState<HomeSortKey>('newest');
  const [searchQuery, setSearchQuery] = useState('');
  const [mobileCoursesOpen, setMobileCoursesOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);

  usePaneShiftGlide({
    containerRef: mainRef,
    targetSelector: '.kl-pane-glide-content',
    layoutKey: String(Boolean(askInspectorOpen && !isCompact)),
    enabled: !isCompact,
  });

  // Wire Ctrl+K / Cmd+K shortcut to Global Search (when no modal dialog is open)
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) {
          return;
        }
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

  const sortedCourses = useMemo(
    () => buildSortedCourseEntries(courses, lectures),
    [courses, lectures],
  );

  const filteredLectures = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const matched = lectures.filter((lecture) => {
      if (libraryTab === 'starred' && !starredLectureIds.has(lecture.id)) {
        return false;
      }
      if (!query) return true;
      const course = courseById.get(lecture.courseId);
      const haystack = `${lecture.title} ${course?.title ?? ''} ${course?.glossaryHint ?? ''}`.toLowerCase();
      return haystack.includes(query);
    });

    return [...matched].sort((a, b) => {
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
  }, [lectures, libraryTab, starredLectureIds, searchQuery, courseById, sortKey]);

  const resolveTargetCourseId = (): string | null => {
    if (activeCourseId && courseById.has(activeCourseId)) return activeCourseId;
    return courses[0]?.id ?? null;
  };

  const handleTriggerNewLecture = () => {
    const targetCourseId = resolveTargetCourseId();
    if (!targetCourseId) {
      pushToast({
        kind: 'info',
        title: t('home.createCourseFirst'),
        description: t('home.createCourseFirstDesc'),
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
        title: t('home.createCourseFirst'),
        description: t('home.createCourseImportDesc'),
      });
      onNewCourse();
      return;
    }
    if (onOpenFileImport) onOpenFileImport(targetCourseId);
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
      title: t('home.importingAudio'),
      description: sanitizeImportedAudioFilename(file.name),
    });
    onImportAudioFile(targetCourseId, file);
  };

  const handleClearFilters = () => {
    setLibraryTab('all');
    setSearchQuery('');
    searchInputRef.current?.focus();
  };

  const lectureCountLabel =
    lectures.length === 1
      ? t('home.recordedLectureOne')
      : t('home.recordedLectures', { count: lectures.length });
  const courseCountLabel =
    courses.length === 1
      ? t('home.activeCourseOne')
      : t('home.activeCourses', { count: courses.length });
  const visibleCountLabel =
    filteredLectures.length === 1
      ? t('home.showingLectureOne')
      : t('home.showingLectures', { count: filteredLectures.length });
  const starredCount = useMemo(() => {
    let count = 0;
    for (const lecture of lectures) {
      if (starredLectureIds.has(lecture.id)) count += 1;
    }
    return count;
  }, [lectures, starredLectureIds]);

  const sidebarSelection = libraryTab === 'starred' ? ({ kind: 'starred' } as const) : ({ kind: 'all' } as const);

  let headerSubtitle: string;
  if (libraryTab === 'starred') {
    headerSubtitle =
      starredCount === 1
        ? t('home.starredLectureOne')
        : t('home.starredLecturesCount', { count: starredCount });
  } else if (isCompact) {
    headerSubtitle = lectureCountLabel;
  } else {
    headerSubtitle = t('home.acrossSummary', {
      lectures: lectureCountLabel,
      courses: courseCountLabel,
    });
  }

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
      {!onOpenFileImport ? <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,.mp4,.webm"
        aria-label="Import audio or video file"
        data-testid="home-import-audio-input"
        style={{ display: 'none' }}
        onChange={handleFileChange}
      /> : null}

      {/* Top Bar */}
      <header
        aria-label="Home navigation"
        className={
          isCompact
            ? 'kl-glass-surface flex h-[52px] shrink-0 items-center justify-between gap-2 px-4'
            : 'flex h-[52px] shrink-0 items-center justify-between gap-3 px-5'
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
        <div className="flex min-w-0 items-center gap-3">
          <KeyleafLogo size={isCompact ? 20 : 18} />
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!isCompact ? (
            <div
              className="kl-focus-ring flex h-[36px] w-[260px] items-center gap-1 rounded-[8px] border border-transparent pr-1.5"
              style={{
                backgroundColor: 'var(--bg-subtle)',
              }}
            >
              <Tooltip content="Global search (Ctrl+K)" placement="bottom">
                <button
                  type="button"
                  aria-label="Open full search"
                  onClick={() => onOpenGlobalSearch(searchQuery.trim() || undefined)}
                  className="-ml-1 -mr-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <Icon name="search" size={14} />
                </button>
              </Tooltip>
              <input
                ref={searchInputRef}
                id="home-search-input"
                type="text"
                value={searchQuery}
                placeholder={t('home.searchPlaceholder')}
                aria-label={t('home.searchPlaceholder')}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && searchQuery.trim().length > 0) {
                    event.preventDefault();
                    onOpenGlobalSearch(searchQuery.trim());
                  }
                }}
                className="kl-input-bare -my-1 h-[44px] min-h-[44px] w-full min-w-0 flex-1 bg-transparent py-[12px] text-[12.5px] leading-[20px] outline-none placeholder:text-[var(--text-secondary)]"
                style={{ color: 'var(--text-primary)' }}
              />
              {searchQuery.trim().length > 0 ? (
                <Tooltip content={t('topCourseStrip.clearSearch')} placement="bottom">
                  <CustomButton
                    variant="icon"
                    visualSize="xs"
                    aria-label="Clear lecture filter"
                    className="-mr-2"
                    onClick={() => setSearchQuery('')}
                  >
                    <Icon name="x" size={13} />
                  </CustomButton>
                </Tooltip>
              ) : (
                <span className="kl-kbd shrink-0" aria-hidden="true">
                  Ctrl K
                </span>
              )}
            </div>
          ) : null}

          {isCompact && onOpenAiChat ? (
            <Tooltip content={t('library.askAi')} placement="bottom">
              <CustomButton
                variant="icon"
                visualSize="md"
                data-testid="home-mobile-ask-ai"
                aria-label={t('library.askAi')}
                onClick={onOpenAiChat}
              >
                <Icon name="sparkles" size={18} />
              </CustomButton>
            </Tooltip>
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

      {/* 2-Column Library Shell (Desktop) / Single-Column Feed + Courses Sheet (Mobile) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!isCompact ? (
          <LibraryCourseSidebar
            courses={courses}
            lectures={lectures}
            starredLectureIds={starredLectureIds}
            selection={sidebarSelection}
            onSelectAll={() => setLibraryTab('all')}
            onSelectStarred={() => setLibraryTab('starred')}
            onSelectAiChat={onOpenAiChat}
            onSelectCourse={onOpenCourseDetail}
            onNewCourse={onNewCourse}
          />
        ) : null}

        <main
          ref={mainRef}
          className={`min-h-0 flex-1 overflow-y-auto ${isCompact ? 'px-4 pt-4 pb-[max(32px,env(safe-area-inset-bottom))]' : 'px-8 pt-8 pb-[72px]'}`}
        >
          <div className={`kl-pane-glide-content mx-auto flex w-full flex-col ${isCompact ? 'gap-4' : 'max-w-[1040px] gap-5'}`}>
            {/* Header Row */}
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className={isCompact ? 'min-w-0' : 'min-w-[240px] flex-1'}>
                <h1
                  className={
                    isCompact
                      ? 'm-0 text-[24px] font-semibold leading-[1.2] tracking-[-0.025em] text-balance'
                      : 'm-0 text-[26px] font-semibold leading-[1.2] tracking-[-0.02em] text-balance'
                  }
                  style={{ color: 'var(--text-primary)' }}
                >
                  {libraryTab === 'starred' ? t('home.starredLectures') : t('home.myLectures')}
                </h1>
                <p
                  className="m-0 mt-1 text-[13.5px] tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {headerSubtitle}
                </p>
              </div>

              {!isCompact && courses.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2.5">
                  <CustomButton
                    variant="secondary"
                    visualSize="md"
                    onClick={handleTriggerImportClick}
                  >
                    <Icon name="upload" size={15} />
                    <span>{t(onOpenFileImport ? 'home.importFile' : 'courseDetail.importAudio')}</span>
                  </CustomButton>
                  <CustomButton
                    variant="primary"
                    visualSize="md"
                    onClick={handleTriggerNewLecture}
                  >
                    <Icon name="plus" size={15} />
                    <span>{t('home.newLecture')}</span>
                  </CustomButton>
                </div>
              ) : null}
            </div>

            {!isCompact && askPillSlot ? askPillSlot : null}

            {/* Mobile Search + 2-Button Action Row + Visible Apple Inset-Grouped Courses Section */}
            {isCompact && courses.length > 0 ? (
              <div className="flex flex-col gap-3">
                <div
                  className="kl-focus-ring flex h-[44px] items-center gap-2 rounded-[10px] border border-transparent px-3"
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
                    placeholder={t('home.searchPlaceholder')}
                    aria-label={t('home.searchPlaceholder')}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && searchQuery.trim().length > 0) {
                        event.preventDefault();
                        onOpenGlobalSearch(searchQuery.trim());
                      }
                    }}
                    className="kl-input-bare h-[44px] min-h-[44px] w-full min-w-0 flex-1 bg-transparent py-[11px] text-[16px] leading-[22px] outline-none placeholder:text-[var(--text-secondary)]"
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

                {/* Consistent 2-Button Primary Action Row (Zero Floating Bottom Dock) */}
                <div className="flex items-center gap-2">
                  <CustomButton
                    variant="primary"
                    visualSize="md"
                    className="flex-1"
                    pillClassName="w-full justify-center"
                    onClick={handleTriggerNewLecture}
                  >
                    <Icon name="plus" size={15} />
                    <span>{t('home.newLecture')}</span>
                  </CustomButton>
                  <CustomButton
                    variant="secondary"
                    visualSize="md"
                    onClick={handleTriggerImportClick}
                  >
                    <Icon name="upload" size={15} />
                    <span>{t(onOpenFileImport ? 'home.importFile' : 'courseDetail.importAudio')}</span>
                  </CustomButton>
                </div>

                {askPillSlot ? askPillSlot : null}

                {/* Visible Apple Inset-Grouped Courses Section on Mobile */}
                {courses.length > 0 ? (
                  <section
                    aria-label={t('nav.courses')}
                    data-testid="home-mobile-courses"
                    className="flex flex-col gap-1.5"
                  >
                    <div className="flex items-center justify-between gap-2 px-1">
                      <span
                        className="text-[11.5px] font-semibold uppercase tracking-[0.06em]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {t('nav.courses')}
                      </span>
                      <button
                        type="button"
                        onClick={onNewCourse}
                        className="-my-2 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center gap-1 border-0 bg-transparent px-1 text-[12.5px] font-medium"
                        style={{ color: 'var(--accent-text)' }}
                      >
                        <Icon name="plus" size={13} />
                        <span>{t('home.newCourse')}</span>
                      </button>
                    </div>

                    <div
                      className="overflow-hidden rounded-[14px]"
                      style={{
                        backgroundColor: 'var(--bg-card)',
                        border: '1px solid var(--border-hairline)',
                      }}
                    >
                      {sortedCourses.slice(0, 5).map(({ course, lectureCount }, idx) => (
                        <button
                          key={course.id}
                          type="button"
                          aria-label={`Open course ${course.title}`}
                          onClick={() => onOpenCourseDetail(course.id)}
                          className="flex min-h-[52px] w-full cursor-pointer items-center justify-between gap-3 border-0 bg-transparent px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                          style={
                            idx > 0
                              ? { borderTop: '1px solid var(--border-subtle)' }
                              : undefined
                          }
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <span
                              aria-hidden="true"
                              className="size-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: course.colorHex }}
                            />
                            <span
                              className="truncate text-[14.5px] font-medium"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {course.title}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            <span
                              className="text-[13px] tabular-nums"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {lectureCount}
                            </span>
                            <Icon
                              name="chevron-right"
                              size={15}
                              style={{ color: 'var(--text-muted)' }}
                            />
                          </span>
                        </button>
                      ))}
                      {courses.length > 5 ? (
                        <button
                          type="button"
                          aria-label="Browse all courses"
                          onClick={() => setMobileCoursesOpen(true)}
                          className="flex min-h-[48px] w-full cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-3.5 py-2 text-left text-[13.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                          style={{
                            borderTop: '1px solid var(--border-subtle)',
                            color: 'var(--accent-text)',
                          }}
                        >
                          <span>{t('nav.seeAllCourses', { count: courses.length })}</span>
                          <Icon name="chevron-right" size={15} />
                        </button>
                      ) : null}
                    </div>
                  </section>
                ) : null}

                {/* Filter Pills Above Recent Lectures */}
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span
                    className="px-1 text-[11.5px] font-semibold uppercase tracking-[0.06em]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {t('home.recentLectures')}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      aria-pressed={libraryTab === 'all'}
                      onClick={() => setLibraryTab('all')}
                      className="-my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
                    >
                      <span
                        className="inline-flex h-[30px] items-center rounded-full px-3 text-[12px] font-medium transition-colors duration-150"
                        style={
                          libraryTab === 'all'
                            ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                            : { backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' }
                        }
                      >
                        {t('home.all')}
                      </span>
                    </button>

                    <button
                      type="button"
                      aria-pressed={libraryTab === 'starred'}
                      onClick={() => setLibraryTab('starred')}
                      className="-my-1.5 inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center border-0 bg-transparent p-0"
                    >
                      <span
                        className="inline-flex h-[30px] items-center gap-1 rounded-full px-3 text-[12px] font-medium transition-colors duration-150"
                        style={
                          libraryTab === 'starred'
                            ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                            : { backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)' }
                        }
                      >
                        <Icon name="star" size={12} filled={libraryTab === 'starred'} />
                        <span>{t('home.starred')}</span>
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Desktop Utility Strip: Visible Count + Sort */}
            {!isCompact && courses.length > 0 ? (
              <div
                className="flex items-center justify-between gap-3 pb-3"
                style={{ borderBottom: '1px solid var(--border-hairline)' }}
              >
                <span
                  data-testid="home-visible-count"
                  className="text-[12.5px] tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {visibleCountLabel}
                </span>

                <div className="shrink-0">
                  <CustomSelect
                    id="home-sort-select"
                    ariaLabel="Sort lectures"
                    variant="ghost"
                    value={sortKey}
                    options={homeSortOptions}
                    onChange={(nextValue) => setSortKey(nextValue as HomeSortKey)}
                  />
                </div>
              </div>
            ) : null}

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
                  {t('home.emptyTitle')}
                </p>
                <p
                  className="m-0 max-w-[380px] text-[13.5px] leading-[1.55] text-pretty"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('home.emptyDesc')}
                </p>
                <div className="mt-2">
                  <CustomButton variant="primary" onClick={onNewCourse}>
                    <Icon name="plus" size={15} />
                    <span>{t('home.newCourse')}</span>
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
                  {libraryTab === 'starred' && searchQuery.trim().length === 0
                    ? t('home.noStarredTitle')
                    : t('home.noMatchingTitle')}
                </p>
                <p className="m-0 text-[13px] text-pretty" style={{ color: 'var(--text-secondary)' }}>
                  {libraryTab === 'starred' && searchQuery.trim().length === 0
                    ? t('home.noStarredDesc')
                    : t('home.noMatchingDesc')}
                </p>
                <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                  {libraryTab !== 'all' || searchQuery.trim().length > 0 ? (
                    <CustomButton variant="secondary" size="sm" onClick={handleClearFilters}>
                      {t('home.clearFilters')}
                    </CustomButton>
                  ) : null}
                  <CustomButton variant="primary" size="sm" onClick={handleTriggerNewLecture}>
                    <Icon name="plus" size={14} />
                    <span>{t('home.newLecture')}</span>
                  </CustomButton>
                </div>
              </div>
            ) : isCompact ? (
              <section
                aria-label="Recent lectures"
                className="overflow-hidden rounded-[14px]"
                style={{
                  backgroundColor: 'var(--bg-card)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                {filteredLectures.map((lecture, idx) => {
                  const course = courseById.get(lecture.courseId);
                  const durationBadge = formatLectureDurationBadge(lecture, t);
                  const statusLabel = getLectureStatusLabel(lecture, t);
                  const subtitle = getLectureSubtitle(lecture, t);
                  const isStarred = starredLectureIds.has(lecture.id);
                  const notesOnlyBadge = lecture.status !== 'RECORDING' && lecture.status !== 'PAUSED' && lecture.durationMs <= 0;

                  return (
                    <article
                      key={lecture.id}
                      data-lecture-card={lecture.id}
                      className="relative flex min-h-[58px] items-center gap-2 px-3.5 py-2.5 transition-colors duration-150 hover:bg-[var(--bg-hover)]"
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
                          className="m-0 line-clamp-1 text-[14.5px] font-semibold leading-[1.3]"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {lecture.title}
                        </h2>
                        <div
                          className="flex w-full min-w-0 flex-nowrap items-center gap-1.5 overflow-hidden text-[12px] tabular-nums"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {course ? (
                            <span className="inline-flex min-w-0 max-w-[140px] items-center gap-1 truncate">
                              <span
                                aria-hidden="true"
                                className="size-1.5 shrink-0 rounded-full"
                                style={{ backgroundColor: course.colorHex }}
                              />
                              <span className="truncate">{course.title}</span>
                            </span>
                          ) : null}
                          {course ? (
                            <span aria-hidden="true" className="shrink-0">
                              ·
                            </span>
                          ) : null}
                          <span className="shrink-0 whitespace-nowrap">
                            {notesOnlyBadge ? statusLabel : durationBadge}
                          </span>
                          <span aria-hidden="true" className="shrink-0">
                            ·
                          </span>
                          <span className="shrink-0 whitespace-nowrap">
                            {formatRelativeDate(lecture.startedAt, t, language)}
                          </span>
                        </div>
                        {subtitle ? (
                          <p
                            className="m-0 line-clamp-1 text-[12px]"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            {subtitle}
                          </p>
                        ) : null}
                      </button>

                      <div className="-mr-2 flex shrink-0 items-center">
                        <button
                          type="button"
                          aria-label={
                            isStarred
                              ? `Remove star from ${lecture.title}`
                              : `Star ${lecture.title}`
                          }
                          aria-pressed={isStarred}
                          onClick={() => onToggleStarred(lecture.id)}
                          className="group/star relative z-10 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                          style={{
                            color: isStarred ? 'var(--warning)' : 'var(--text-muted)',
                          }}
                        >
                          <span className="inline-flex size-[28px] items-center justify-center rounded-[7px] transition-colors duration-150 group-hover/star:bg-[var(--bg-subtle)]">
                            <Icon name="star" size={15} filled={isStarred} />
                          </span>
                        </button>
                        <span
                          aria-hidden="true"
                          data-testid="home-lecture-chevron"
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
            ) : (
              <section
                aria-label="Recent lectures"
                className="grid grid-cols-[repeat(auto-fill,minmax(265px,1fr))] gap-3.5"
              >
                {filteredLectures.map((lecture) => {
                  const course = courseById.get(lecture.courseId);
                  const durationBadge = formatLectureDurationBadge(lecture, t);
                  const statusLabel = getLectureStatusLabel(lecture, t);
                  const subtitle = getLectureSubtitle(lecture, t);
                  const isStarred = starredLectureIds.has(lecture.id);

                  return (
                    <article
                      key={lecture.id}
                      data-lecture-card={lecture.id}
                      className={
                        isCompact
                          ? 'group flex flex-col justify-between gap-2.5 rounded-[12px] px-4 py-3.5 transition-colors duration-150 hover:bg-[var(--bg-rail)]'
                          : 'group flex flex-col justify-between gap-3 rounded-[12px] p-[18px] transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-rail)]'
                      }
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border-hairline)',
                      }}
                    >
                      <div className="flex flex-col gap-1.5">
                        {/* Card Top Bar: Course link + Duration + Star */}
                        <div className="-mt-2 flex min-h-[44px] items-center justify-between gap-1.5">
                          {course ? (
                            <button
                              type="button"
                              onClick={() => onOpenCourseDetail(course.id)}
                              aria-label={`Open course ${course.title}`}
                              className="group/course -ml-2 inline-flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[7px] px-2 text-left text-[12px] font-medium transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              <span
                                aria-hidden="true"
                                className="size-2 shrink-0 rounded-full"
                                style={{ backgroundColor: course.colorHex }}
                              />
                              <span className="truncate">{course.title}</span>
                              <Icon
                                name="chevron-right"
                                size={12}
                                className="shrink-0 opacity-0 transition-opacity duration-150 group-hover/course:opacity-80"
                              />
                            </button>
                          ) : (
                            <span
                              className="text-[12px] font-medium"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {t('home.general')}
                            </span>
                          )}

                          <div className="flex shrink-0 items-center gap-0.5">
                            <span
                              className="shrink-0 rounded-[6px] px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums"
                              style={{
                                backgroundColor: 'var(--bg-subtle)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              {durationBadge}
                            </span>

                            <Tooltip
                              content={
                                isStarred
                                  ? t('desktopStudioRail.unstarLecture')
                                  : t('desktopStudioRail.starLecture')
                              }
                              placement="top"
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
                                className="-mr-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-lg bg-transparent p-0 transition-colors duration-150 hover:bg-[var(--bg-subtle)]"
                                style={{
                                  color: isStarred ? 'var(--warning)' : 'var(--text-muted)',
                                }}
                              >
                                <Icon name="star" size={14} filled={isStarred} />
                              </button>
                            </Tooltip>
                          </div>
                        </div>

                        {/* Primary Clickable Lecture Body */}
                        <button
                          type="button"
                          onClick={() => onSelectLecture(lecture.id)}
                          className="-mx-1 flex min-h-[44px] w-full cursor-pointer flex-col items-start gap-1.5 rounded-lg px-1 py-0.5 text-left transition-colors duration-150"
                        >
                          <h2
                            className={
                              isCompact
                                ? 'm-0 line-clamp-2 text-[15px] font-semibold leading-[1.35] text-balance'
                                : 'm-0 line-clamp-2 text-[15.5px] font-semibold leading-[1.35] text-balance'
                            }
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {lecture.title}
                          </h2>
                          {subtitle ? (
                            <p
                              className="m-0 line-clamp-2 text-[12.5px] leading-[1.5] text-pretty"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {subtitle}
                            </p>
                          ) : null}
                        </button>
                      </div>

                      {/* Footer Metadata */}
                      <div
                        className={`flex items-center justify-between gap-2 text-[11.5px] ${
                          isCompact ? 'pt-2' : 'pt-2.5'
                        }`}
                        style={{
                          borderTop: '1px solid var(--border-subtle)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <span>{statusLabel}</span>
                        <span className="tabular-nums">
                          {formatRelativeDate(lecture.startedAt, t, language)}
                        </span>
                      </div>
                    </article>
                  );
                })}
              </section>
            )}
          </div>
        </main>

        {!isCompact && askInspectorSlot ? askInspectorSlot : null}
      </div>

      {/* Mobile Searchable Courses Sheet */}
      {isCompact ? (
        <MobileCoursesSheet
          open={mobileCoursesOpen}
          onClose={() => setMobileCoursesOpen(false)}
          courses={courses}
          lectures={lectures}
          starredLectureIds={starredLectureIds}
          selection={sidebarSelection}
          onSelectAll={() => setLibraryTab('all')}
          onSelectStarred={() => setLibraryTab('starred')}
          onSelectAiChat={onOpenAiChat}
          onSelectCourse={onOpenCourseDetail}
          onNewCourse={onNewCourse}
        />
      ) : null}
    </div>
  );
}
