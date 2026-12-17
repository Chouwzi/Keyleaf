import { useMemo, useState } from 'react';
import type { Course, Lecture } from '../bridge-client/types';
import { useI18n } from '../i18n';
import { CustomButton, CustomDialog, Icon, Tooltip } from '../ui-primitives';

export type LibraryNavSelection =
  | { kind: 'all' }
  | { kind: 'starred' }
  | { kind: 'ai-chat' }
  | { kind: 'course'; courseId: string };

export interface LibraryCourseSidebarProps {
  courses: readonly Course[];
  lectures: readonly Lecture[];
  starredLectureIds: ReadonlySet<string>;
  selection: LibraryNavSelection;
  onSelectAll: () => void;
  onSelectStarred?: () => void;
  onSelectAiChat?: () => void;
  onSelectCourse: (courseId: string) => void;
  onNewCourse?: () => void;
}

export interface SortedCourseEntry {
  course: Course;
  lectureCount: number;
  latestActivityAt: number;
}

export function buildSortedCourseEntries(
  courses: readonly Course[],
  lectures: readonly Lecture[],
): SortedCourseEntry[] {
  const counts = new Map<string, number>();
  const latestByCourse = new Map<string, number>();

  for (const lecture of lectures) {
    counts.set(lecture.courseId, (counts.get(lecture.courseId) ?? 0) + 1);
    const prevLatest = latestByCourse.get(lecture.courseId) ?? 0;
    if (lecture.startedAt > prevLatest) {
      latestByCourse.set(lecture.courseId, lecture.startedAt);
    }
  }

  return courses
    .map((course) => ({
      course,
      lectureCount: counts.get(course.id) ?? 0,
      latestActivityAt: latestByCourse.get(course.id) ?? 0,
    }))
    .sort((a, b) => {
      // Active courses with lectures float cleanly to the top by most recent lecture
      if (b.latestActivityAt !== a.latestActivityAt) {
        return b.latestActivityAt - a.latestActivityAt;
      }
      if (b.lectureCount !== a.lectureCount) {
        return b.lectureCount - a.lectureCount;
      }
      if (b.course.updatedAt !== a.course.updatedAt) {
        return b.course.updatedAt - a.course.updatedAt;
      }
      return a.course.title.localeCompare(b.course.title);
    });
}

function LibraryCourseListContent({
  courses,
  lectures,
  starredLectureIds,
  selection,
  onSelectAll,
  onSelectStarred,
  onSelectAiChat,
  onSelectCourse,
  onNewCourse,
  inDialog = false,
}: LibraryCourseSidebarProps & { inDialog?: boolean }) {
  const { t } = useI18n();
  const [courseQuery, setCourseQuery] = useState('');

  const sortedEntries = useMemo(
    () => buildSortedCourseEntries(courses, lectures),
    [courses, lectures],
  );

  const filteredEntries = useMemo(() => {
    const q = courseQuery.trim().toLowerCase();
    if (!q) return sortedEntries;
    return sortedEntries.filter(({ course }) => {
      const haystack = `${course.title} ${course.glossaryHint}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [sortedEntries, courseQuery]);

  const starredCount = useMemo(() => {
    let count = 0;
    for (const lecture of lectures) {
      if (starredLectureIds.has(lecture.id)) count += 1;
    }
    return count;
  }, [lectures, starredLectureIds]);

  const showCourseSearch = courses.length >= 5;

  return (
    <div className="flex min-h-0 flex-1 flex-col select-none">
      {/* Primary Library Section */}
      <div className={inDialog ? 'flex flex-col gap-0.5 pb-3' : 'flex flex-col gap-0.5 px-3 pt-4 pb-3'}>
        <span
          className="px-2.5 pb-1 text-[12px] font-semibold"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('home.library')}
        </span>

        <button
          type="button"
          aria-current={selection.kind === 'all' ? 'page' : undefined}
          data-library-nav="all"
          onClick={onSelectAll}
          className="-my-0.5 flex min-h-[44px] w-full cursor-pointer items-center bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
        >
          <span
            className="flex h-[36px] w-full items-center justify-between gap-2 rounded-[9px] px-2.5 text-[13.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={
              selection.kind === 'all'
                ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                : { color: 'var(--text-primary)' }
            }
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <Icon name="home" size={15} />
              <span className="truncate">{t('home.allLectures')}</span>
            </span>
            <span
              className="shrink-0 font-mono text-[11.5px] tabular-nums"
              style={{
                color: selection.kind === 'all' ? 'var(--accent-text)' : 'var(--text-muted)',
              }}
            >
              {lectures.length}
            </span>
          </span>
        </button>

        {onSelectStarred ? (
          <button
            type="button"
            aria-current={selection.kind === 'starred' ? 'page' : undefined}
            data-library-nav="starred"
            onClick={onSelectStarred}
            className="-my-0.5 flex min-h-[44px] w-full cursor-pointer items-center bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
          >
            <span
              className="flex h-[36px] w-full items-center justify-between gap-2 rounded-[9px] px-2.5 text-[13.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
              style={
                selection.kind === 'starred'
                  ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                  : { color: 'var(--text-primary)' }
              }
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <Icon
                  name="star"
                  size={15}
                  filled={selection.kind === 'starred' || starredCount > 0}
                  style={{
                    color:
                      selection.kind === 'starred'
                        ? 'var(--accent-text)'
                        : starredCount > 0
                          ? 'var(--warning)'
                          : 'var(--text-secondary)',
                  }}
                />
                <span className="truncate">{t('home.starred')}</span>
              </span>
              <span
                className="shrink-0 font-mono text-[11.5px] tabular-nums"
                style={{
                  color: selection.kind === 'starred' ? 'var(--accent-text)' : 'var(--text-muted)',
                }}
              >
                {starredCount}
              </span>
            </span>
          </button>
        ) : null}

        {onSelectAiChat ? (
          <button
            type="button"
            aria-current={selection.kind === 'ai-chat' ? 'page' : undefined}
            data-library-nav="ai-chat"
            onClick={onSelectAiChat}
            className="kl-hit-target-btn group -my-0.5 flex min-h-[44px] w-full cursor-pointer items-center border-0 bg-transparent p-0 text-left"
            style={{ touchAction: 'manipulation' }}
          >
            <span
              className="flex h-[36px] w-full items-center justify-between gap-2 rounded-[9px] px-2.5 text-[13.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-[var(--accent-text)]"
              style={
                selection.kind === 'ai-chat'
                  ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                  : { color: 'var(--text-primary)' }
              }
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <Icon
                  name="sparkles"
                  size={15}
                  style={{
                    color:
                      selection.kind === 'ai-chat'
                        ? 'var(--accent-text)'
                        : 'var(--text-secondary)',
                  }}
                />
                <span className="truncate">{t('library.askAi')}</span>
              </span>
            </span>
          </button>
        ) : null}
      </div>

      <div
        className={inDialog ? 'h-px w-full' : 'mx-3 h-px'}
        style={{ backgroundColor: 'var(--border-hairline)' }}
      />

      {/* Courses Header + Optional Search */}
      <div className={inDialog ? 'flex flex-col gap-2 pt-3 pb-2' : 'flex flex-col gap-2 px-3 pt-3 pb-2'}>
        <div className="flex items-center justify-between gap-2 pl-2.5 pr-0.5">
          <span
            className="flex items-center gap-1.5 text-[12px] font-semibold"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span>{t('nav.courses')}</span>
            <span className="font-mono text-[11.5px] font-medium tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {courses.length}
            </span>
          </span>

          {onNewCourse ? (
            <Tooltip content={t('home.newCourse')} placement="right">
              <CustomButton
                variant="icon"
                visualSize="xs"
                aria-label={t('home.newCourse')}
                onClick={onNewCourse}
              >
                <Icon name="plus" size={14} />
              </CustomButton>
            </Tooltip>
          ) : null}
        </div>

        {showCourseSearch ? (
          <div
            className="kl-focus-ring flex h-[36px] items-center gap-1.5 rounded-[8px] border border-transparent pl-2.5 pr-1"
            style={{ backgroundColor: 'var(--bg-subtle)' }}
          >
            <span className="shrink-0" style={{ color: 'var(--text-secondary)' }}>
              <Icon name="search" size={13} />
            </span>
            <input
              type="text"
              value={courseQuery}
              onChange={(event) => setCourseQuery(event.target.value)}
              placeholder={t('home.filterCoursesPlaceholder')}
              aria-label={t('home.filterCoursesPlaceholder')}
              data-testid="sidebar-course-filter"
              className="kl-input-bare -my-1 h-[44px] min-h-[44px] w-full min-w-0 flex-1 bg-transparent py-[11px] text-[16px] leading-[22px] outline-none placeholder:text-[var(--text-muted)] min-[960px]:py-[12px] min-[960px]:text-[12.5px] min-[960px]:leading-[20px]"
              style={{ color: 'var(--text-primary)' }}
            />
            {courseQuery.trim().length > 0 ? (
              <CustomButton
                variant="icon"
                visualSize="xs"
                aria-label={t('home.clearFilter')}
                className="-mr-1.5"
                onClick={() => setCourseQuery('')}
              >
                <Icon name="x" size={12} />
              </CustomButton>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Scrollable Course List */}
      <div
        className={
          inDialog
            ? 'flex-1 pb-2'
            : 'kl-scroll-subtle min-h-0 flex-1 overflow-y-auto px-3 pb-4'
        }
        aria-label={t('nav.courses')}
      >
        {courses.length === 0 ? (
          <div className="px-2.5 py-4 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
            {t('home.noCoursesYet')}
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="flex flex-col items-start gap-2 px-2.5 py-4">
            <span className="text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
              {t('home.noMatchingCourses')}
            </span>
            <CustomButton variant="ghost" size="sm" onClick={() => setCourseQuery('')}>
              {t('home.clearFilter')}
            </CustomButton>
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {filteredEntries.map(({ course, lectureCount }) => {
              const isSelected =
                selection.kind === 'course' && selection.courseId === course.id;
              return (
                <button
                  key={course.id}
                  type="button"
                  aria-label={`Open course ${course.title}`}
                  aria-current={isSelected ? 'page' : undefined}
                  data-course-nav={course.id}
                  onClick={() => onSelectCourse(course.id)}
                  className="group -my-0.5 flex min-h-[44px] w-full cursor-pointer items-center bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-text)]"
                >
                  <span
                    className="flex h-[36px] w-full items-center justify-between gap-2 rounded-[9px] px-2.5 text-[13px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                    style={
                      isSelected
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            color: 'var(--accent-text)',
                          }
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
                    <span className="flex shrink-0 items-center gap-1">
                      <span
                        className="font-mono text-[11px] tabular-nums"
                        style={{
                          color: isSelected ? 'var(--accent-text)' : 'var(--text-muted)',
                        }}
                      >
                        {lectureCount}
                      </span>
                      <Icon
                        name="chevron-right"
                        size={13}
                        className={
                          isSelected
                            ? 'opacity-80'
                            : 'opacity-0 transition-opacity duration-150 group-hover:opacity-60 group-focus-visible:opacity-60'
                        }
                      />
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function LibraryCourseSidebar(props: LibraryCourseSidebarProps) {
  return (
    <aside
      aria-label="Course library navigation"
      data-testid="library-course-sidebar"
      className="flex h-full min-h-0 w-[260px] shrink-0 flex-col overflow-hidden"
      style={{
        backgroundColor: 'var(--bg-sidebar)',
        borderRight: '1px solid var(--border-hairline)',
      }}
    >
      <LibraryCourseListContent {...props} />
    </aside>
  );
}

export function MobileCoursesSheet({
  open,
  onClose,
  ...props
}: LibraryCourseSidebarProps & { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <CustomDialog open={open} onClose={onClose} title={t('home.coursesAndLibrary')} maxWidthClass="max-w-[440px]">
      <LibraryCourseListContent
        {...props}
        inDialog
        onSelectAll={() => {
          props.onSelectAll();
          onClose();
        }}
        onSelectStarred={
          props.onSelectStarred
            ? () => {
                props.onSelectStarred?.();
                onClose();
              }
            : undefined
        }
        onSelectAiChat={
          props.onSelectAiChat
            ? () => {
                props.onSelectAiChat?.();
                onClose();
              }
            : undefined
        }
        onSelectCourse={(courseId) => {
          props.onSelectCourse(courseId);
          onClose();
        }}
        onNewCourse={
          props.onNewCourse
            ? () => {
                onClose();
                props.onNewCourse?.();
              }
            : undefined
        }
      />
    </CustomDialog>
  );
}
