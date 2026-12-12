import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type {
  AppTheme,
  Course,
  ExportResultPayload,
  Lecture,
  NoteBlock,
  SearchHit,
} from '../bridge-client/types';
import { formatTimestampMs } from '../living-editor';
import { decodeMarkdownText } from '../shared/markdownText';
import { CustomButton, Icon, KeyleafLogo } from '../ui-primitives';
import { usePublicSearchHits } from './NotePrivacyControls';
import { sanitizePlainError } from './plainErrors';
import type { UserProfile } from './useWorkspaceStorage';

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

export function formatLectureShortMeta(lecture: Lecture): string {
  const dateLabel = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
  }).format(new Date(lecture.startedAt));
  const mins = Math.max(1, Math.round(lecture.durationMs / 60_000));
  return `${dateLabel} · ${mins}m`;
}

export function renderHighlightedSnippet(snippet: string, query: string): ReactNode {
  const displayed = decodeMarkdownText(snippet);
  const trimmed = query.trim();
  if (!trimmed) return displayed;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(${escaped})`, 'ig');
  const parts = displayed.split(regex);
  if (parts.length <= 1) return displayed;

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
  lectures: _lectures,
  activeLectureId: _activeLectureId,
  theme,
  searchQuery,
  searchHits,
  blocks = [],
  searchInputRef,
  userProfile: _userProfile,
  exportDisabled = false,
  exportResult = null,
  suppressSearchDropdown = false,
  onOpenHome,
  onOpenCourseDetail,
  onOpenGlobalSearch,
  onOpenExport,
  onClearExportResult,
  onOpenAccount: _onOpenAccount,
  onOpenWelcome: _onOpenWelcome,
  onOpenSettings,
  onToggleTheme,
  onNewCourse,
  onEditCourse: _onEditCourse,
  onDeleteCourse: _onDeleteCourse,
  onSelectCourse,
  onSelectLecture: _onSelectLecture,
  onDeleteLecture: _onDeleteLecture,
  onSearchChange,
  onSelectSearchHit,
}: TopCourseStripProps) {
  const [localSearch, setLocalSearch] = useState(searchQuery);
  const { publicHits } = usePublicSearchHits(searchHits, blocks);
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
  const exportLabel = exportResult
    ? exportResult.ok
      ? exportResult.message
      : sanitizePlainError(
          exportResult.message,
          exportResult.mode === 'clipboard'
            ? 'Could not copy notes.'
            : 'Could not save note file. Please try again.',
        )
    : 'Export';

  return (
    <aside
      aria-label="Course navigation"
      data-layout="top-course-strip"
      className="relative flex h-[52px] w-full shrink-0 items-center justify-between gap-4 px-6"
      style={{
        zIndex: isSearching ? 'var(--z-popover)' : 'var(--z-chrome)',
        backgroundColor: 'var(--bg-rail)',
        borderBottom: '1px solid var(--border-hairline)',
      }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3 overflow-x-auto">
        {onOpenHome ? (
          <button
            type="button"
            aria-label="Keyleaf home"
            onClick={onOpenHome}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center rounded-[8px] px-1 transition-colors duration-150 hover:bg-[var(--bg-hover)]"
          >
            <KeyleafLogo size={18} />
          </button>
        ) : (
          <KeyleafLogo size={18} className="pr-1.5" />
        )}

        <nav aria-label="Courses" className="flex items-center gap-1">
          {courses.map((course) => {
            const isActive = course.id === activeCourseId;
            return (
              <button
                key={course.id}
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
                className="group inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center bg-transparent p-0 text-[12.5px] font-medium"
              >
                <span
                  className="inline-flex h-[30px] items-center gap-[7px] rounded-[7px] px-2.5 transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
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
                  <span className="max-w-[184px] truncate">{course.title}</span>
                </span>
              </button>
            );
          })}

          <CustomButton variant="icon" visualSize="xs" aria-label="New course" onClick={onNewCourse}>
            <Icon name="plus" size={15} />
          </CustomButton>
        </nav>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <label htmlFor="sidebar-search" className="sr-only">
          Search notes
        </label>
        <div
          className="kl-focus-ring flex h-[32px] w-[200px] items-center gap-1 rounded-[8px] border border-transparent pr-1.5"
          style={{
            backgroundColor: 'var(--bg-subtle)',
          }}
        >
          {onOpenGlobalSearch ? (
            <button
              type="button"
              aria-label="Open global search"
              onClick={() => onOpenGlobalSearch(localSearch)}
              className="-ml-1 -mr-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Icon name="search" size={14} />
            </button>
          ) : (
            <span className="shrink-0 pl-2.5 pr-1" style={{ color: 'var(--text-secondary)' }}>
              <Icon name="search" size={14} />
            </span>
          )}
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
            className="kl-input-bare min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-[var(--text-secondary)]"
            style={{ color: 'var(--text-primary)' }}
          />
          {isSearching ? (
            <CustomButton
              variant="icon"
              visualSize="xs"
              aria-label="Clear search"
              className="-mr-2"
              onClick={handleClearSearch}
            >
              <Icon name="x" size={13} />
            </CustomButton>
          ) : null}
        </div>

        {onOpenExport ? (
          <CustomButton
            variant="secondary"
            visualSize="sm"
            disabled={exportDisabled}
            title={exportDisabled ? 'Add notes or audio to enable export' : undefined}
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
        ) : null}

        <CustomButton
          variant="secondary"
          visualSize="sm"
          aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
          onClick={onToggleTheme}
          style={{
            backgroundColor: 'var(--bg-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          <Icon name={theme === 'light' ? 'moon' : 'sun'} size={14} />
          <span>{theme === 'light' ? 'Dark' : 'Light'}</span>
        </CustomButton>

        <CustomButton
          variant="icon"
          visualSize="sm"
          aria-label="Settings"
          onClick={onOpenSettings}
        >
          <Icon name="settings" size={16} />
        </CustomButton>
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

          {publicHits.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {publicHits.map((hit) => {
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
    </aside>
  );
}
