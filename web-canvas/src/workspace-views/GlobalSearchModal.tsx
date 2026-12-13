import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { isTranscriptSearchBlockId } from '../bridge-client';
import type {
  AppTheme,
  Course,
  Lecture,
  NoteBlock,
  SearchHit,
} from '../bridge-client/types';
import { decodeMarkdownText } from '../shared/markdownText';
import { formatExportTimestampMs } from '../shared/noteFormatting';
import {
  Icon,
  KeyleafLogo,
  trapTabKey,
  useFocusRestore,
} from '../ui-primitives';

import { usePublicSearchHits } from './NotePrivacyControls';

export type GlobalSearchScope = 'all' | 'notes' | 'transcripts' | 'courses';

export type GlobalSearchModalProps = Readonly<{
  open: boolean;
  isCompact: boolean;
  theme: AppTheme;
  initialQuery?: string;
  courses: readonly Course[];
  lectures: readonly Lecture[];
  activeBlocks: readonly NoteBlock[];
  searchQuery: string;
  searchHits: readonly SearchHit[];
  supportsLectureQa: boolean;
  onClose: () => void;
  onSearchChange: (query: string) => void;
  onSelectHit: (hit: SearchHit) => void;
  onSelectCourse: (courseId: string) => void;
  onAskAiWithQuery: (query: string) => void;
  onToggleTheme: () => void;
}>;

interface CourseSearchItem {
  kind: 'course';
  key: string;
  course: Course;
  lectureCount: number;
  totalDurationMs: number;
  snippet: string;
}

interface HitSearchItem {
  kind: 'note' | 'transcript';
  key: string;
  hit: SearchHit;
  courseColor: string;
  title: string;
  snippet: string;
  timestampLabel: string;
}

type SearchResultEntry = HitSearchItem | CourseSearchItem;

function foldForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase();
}

function cleanSnippetText(raw: string): string {
  const snippet = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\$\$([\s\S]*?)\$\$/g, '$1')
    .replace(/==(?:\[(?:amber|blue|green|rose|purple)\])?([^=]+)==/g, '$1')
    .replace(/^[ \t]{0,3}#{1,6}(?=[ \t]|$)/gm, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ');
  return decodeMarkdownText(snippet).trim();
}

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

function formatTotalDuration(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m`;
  return safe > 0 ? `${safe}s` : 'Text only';
}

function renderHighlightedSnippet(text: string, query: string): ReactNode {
  const trimmed = query.trim();
  if (!trimmed || !text) return text;

  const foldedQuery = foldForMatch(trimmed);
  if (!foldedQuery) return text;

  // Map folded character positions back to original string indices so diacritics highlight accurately
  const foldedChars: string[] = [];
  const origStartMap: number[] = [];
  const origEndMap: number[] = [];
  let cursor = 0;
  for (const ch of text) {
    const start = cursor;
    const end = cursor + ch.length;
    const folded = foldForMatch(ch);
    for (let i = 0; i < folded.length; i += 1) {
      foldedChars.push(folded[i]!);
      origStartMap.push(start);
      origEndMap.push(end);
    }
    cursor = end;
  }

  const foldedText = foldedChars.join('');
  const parts: ReactNode[] = [];
  let searchFrom = 0;
  let lastOrigEnd = 0;
  let partIdx = 0;

  while (searchFrom < foldedText.length) {
    const foundAt = foldedText.indexOf(foldedQuery, searchFrom);
    if (foundAt === -1) break;
    const matchOrigStart = origStartMap[foundAt] ?? lastOrigEnd;
    const matchOrigEnd = origEndMap[foundAt + foldedQuery.length - 1] ?? matchOrigStart;
    if (matchOrigStart > lastOrigEnd) {
      parts.push(text.slice(lastOrigEnd, matchOrigStart));
    }
    parts.push(
      <mark
        key={`hl-${partIdx}`}
        className="rounded-[3px] px-[3px] font-medium"
        style={{
          backgroundColor: 'var(--accent-soft)',
          color: 'var(--accent-text)',
        }}
      >
        {text.slice(matchOrigStart, matchOrigEnd)}
      </mark>,
    );
    partIdx += 1;
    lastOrigEnd = matchOrigEnd;
    searchFrom = foundAt + foldedQuery.length;
  }

  if (parts.length === 0) return text;
  if (lastOrigEnd < text.length) {
    parts.push(text.slice(lastOrigEnd));
  }
  return parts;
}

export function GlobalSearchModal({
  open,
  isCompact,
  theme,
  initialQuery,
  courses,
  lectures,
  activeBlocks,
  searchQuery,
  searchHits,
  supportsLectureQa,
  onClose,
  onSearchChange,
  onSelectHit,
  onSelectCourse,
  onAskAiWithQuery,
  onToggleTheme,
}: GlobalSearchModalProps) {
  const inputId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const wasOpenRef = useRef(false);
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [localQuery, setLocalQuery] = useState<string>(initialQuery ?? searchQuery);
  const [scope, setScope] = useState<GlobalSearchScope>('all');
  const [selectedIndex, setSelectedIndex] = useState<number>(0);

  useFocusRestore(open);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const seed = initialQuery !== undefined ? initialQuery : searchQuery;
      setLocalQuery(seed);
      setScope('all');
      setSelectedIndex(0);
      if (initialQuery !== undefined && initialQuery !== searchQuery) {
        onSearchChange(initialQuery);
      }
      queueMicrotask(() => {
        inputRef.current?.focus();
      });
    }
    wasOpenRef.current = open;
  }, [open, initialQuery, searchQuery, onSearchChange]);

  useEffect(() => {
    if (!open && searchDebounceRef.current !== null) {
      clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    return () => {
      if (searchDebounceRef.current !== null) {
        clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (
      searchDebounceRef.current === null &&
      searchQuery !== localQuery &&
      initialQuery === undefined
    ) {
      setLocalQuery(searchQuery);
    }
    // Keep external query clears synchronized without overriding active typing
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery]);

  const courseById = useMemo(() => {
    const map = new Map<string, Course>();
    for (const c of courses) map.set(c.id, c);
    return map;
  }, [courses]);

  const lectureById = useMemo(() => {
    const map = new Map<string, Lecture>();
    for (const lec of lectures) map.set(lec.id, lec);
    return map;
  }, [lectures]);

  const trimmedQuery = localQuery.trim();
  const foldedQuery = useMemo(() => foldForMatch(trimmedQuery), [trimmedQuery]);
  const { publicHits, activePrivateIds } = usePublicSearchHits(searchHits, activeBlocks);

  const { noteItems, transcriptItems, courseItems } = useMemo(() => {
    const notes: HitSearchItem[] = [];
    const transcripts: HitSearchItem[] = [];
    const seenBlockKeys = new Set<string>();
    const seenLectureNoteIds = new Set<string>();

    // 1. Live search hits returned by the notebook store
    if (trimmedQuery.length > 0) {
      for (const hit of publicHits) {
        const course = courseById.get(hit.courseId);
        const isTranscript =
          isTranscriptSearchBlockId(hit.blockId) || hit.blockType === 'audio_bookmark';
        const key = `${isTranscript ? 'tr' : 'note'}:${hit.lectureId}:${hit.blockId || hit.audioStartMs}`;
        if (seenBlockKeys.has(key)) continue;
        seenBlockKeys.add(key);
        if (!isTranscript) {
          seenLectureNoteIds.add(hit.lectureId);
        }
        const entry: HitSearchItem = {
          kind: isTranscript ? 'transcript' : 'note',
          key,
          hit,
          courseColor: course?.colorHex ?? '#2563eb',
          title: hit.lectureTitle || 'Untitled Lecture',
          snippet: cleanSnippetText(hit.snippet) || hit.lectureTitle,
          timestampLabel: formatExportTimestampMs(hit.audioStartMs),
        };
        if (isTranscript) {
          transcripts.push(entry);
        } else {
          notes.push(entry);
        }
      }

      // 2. Local active blocks matching the query when not yet represented in searchHits
      for (const block of activeBlocks) {
        if (block.status === 'retracted' || activePrivateIds.has(block.id)) continue;
        const cleaned = cleanSnippetText(block.contentMd);
        if (!cleaned) continue;
        if (!foldForMatch(cleaned).includes(foldedQuery)) continue;

        const isTranscript = block.type === 'audio_bookmark';
        const key = `${isTranscript ? 'tr' : 'note'}:${block.lectureId}:${block.id}`;
        if (seenBlockKeys.has(key)) continue;
        seenBlockKeys.add(key);

        const lec = lectureById.get(block.lectureId);
        const course = lec ? courseById.get(lec.courseId) : undefined;
        const syntheticHit: SearchHit = {
          blockId: block.id,
          lectureId: block.lectureId,
          courseId: lec?.courseId ?? course?.id ?? '',
          lectureTitle: lec?.title ?? 'Current Lecture',
          courseTitle: course?.title ?? 'Course',
          blockType: block.type,
          snippet: cleaned.slice(0, 180),
          audioStartMs: block.audioStartMs,
          rank: 0,
        };
        if (!isTranscript) {
          seenLectureNoteIds.add(block.lectureId);
        }
        const entry: HitSearchItem = {
          kind: isTranscript ? 'transcript' : 'note',
          key,
          hit: syntheticHit,
          courseColor: course?.colorHex ?? '#2563eb',
          title: syntheticHit.lectureTitle,
          snippet: syntheticHit.snippet,
          timestampLabel: formatExportTimestampMs(block.audioStartMs),
        };
        if (isTranscript) {
          transcripts.push(entry);
        } else {
          notes.push(entry);
        }
      }

      // 3. Local lecture title matches not already surfaced by block hits
      for (const lec of lectures) {
        if (seenLectureNoteIds.has(lec.id)) continue;
        const course = courseById.get(lec.courseId);
        const titleMatches = foldForMatch(lec.title).includes(foldedQuery);
        if (!titleMatches) continue;

        const key = `note-lec:${lec.id}`;
        seenLectureNoteIds.add(lec.id);
        const syntheticHit: SearchHit = {
          blockId: '',
          lectureId: lec.id,
          courseId: lec.courseId,
          lectureTitle: lec.title,
          courseTitle: course?.title ?? 'Course',
          blockType: 'paragraph',
          snippet:
            lec.durationMs > 0
              ? `Recorded lecture (${formatExportTimestampMs(lec.durationMs)})`
              : 'Lecture notes',
          audioStartMs: 0,
          rank: 0,
        };
        notes.push({
          kind: 'note',
          key,
          hit: syntheticHit,
          courseColor: course?.colorHex ?? '#2563eb',
          title: lec.title,
          snippet: syntheticHit.snippet,
          timestampLabel:
            lec.durationMs > 0 ? formatExportTimestampMs(lec.durationMs) : '00:00',
        });
      }
    } else {
      // Empty query: show recent lectures and saved moments for quick jump
      const recentLectures = [...lectures]
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, 4);
      for (const lec of recentLectures) {
        const course = courseById.get(lec.courseId);
        const syntheticHit: SearchHit = {
          blockId: '',
          lectureId: lec.id,
          courseId: lec.courseId,
          lectureTitle: lec.title,
          courseTitle: course?.title ?? 'Course',
          blockType: 'paragraph',
          snippet:
            lec.durationMs > 0
              ? `Recorded session · ${formatExportTimestampMs(lec.durationMs)}`
              : 'Open lecture notes',
          audioStartMs: 0,
          rank: 0,
        };
        notes.push({
          kind: 'note',
          key: `recent:${lec.id}`,
          hit: syntheticHit,
          courseColor: course?.colorHex ?? '#2563eb',
          title: lec.title,
          snippet: syntheticHit.snippet,
          timestampLabel:
            lec.durationMs > 0 ? formatExportTimestampMs(lec.durationMs) : '00:00',
        });
      }

      for (const block of activeBlocks) {
        if (block.status === 'retracted' || block.type !== 'audio_bookmark' || activePrivateIds.has(block.id)) continue;
        const lec = lectureById.get(block.lectureId);
        const course = lec ? courseById.get(lec.courseId) : undefined;
        const cleaned = cleanSnippetText(block.contentMd) || 'Saved audio moment';
        const syntheticHit: SearchHit = {
          blockId: block.id,
          lectureId: block.lectureId,
          courseId: lec?.courseId ?? course?.id ?? '',
          lectureTitle: lec?.title ?? 'Current Lecture',
          courseTitle: course?.title ?? 'Course',
          blockType: 'audio_bookmark',
          snippet: cleaned,
          audioStartMs: block.audioStartMs,
          rank: 0,
        };
        transcripts.push({
          kind: 'transcript',
          key: `recent-tr:${block.id}`,
          hit: syntheticHit,
          courseColor: course?.colorHex ?? '#2563eb',
          title: syntheticHit.lectureTitle,
          snippet: cleaned,
          timestampLabel: formatExportTimestampMs(block.audioStartMs),
        });
      }
    }

    // 4. Matching courses
    const matchedCourses: CourseSearchItem[] = [];
    for (const course of courses) {
      const courseLectures = lectures.filter((l) => l.courseId === course.id);
      const totalDurationMs = courseLectures.reduce(
        (acc, item) => acc + Math.max(0, item.durationMs),
        0,
      );
      const searchable = [
        course.title,
        course.glossaryHint,
        ...courseLectures.map((l) => l.title),
      ].join(' ');
      if (foldedQuery && !foldForMatch(searchable).includes(foldedQuery)) {
        continue;
      }
      const topicPreview = course.glossaryHint.trim();
      const lectureLabel =
        courseLectures.length === 1 ? '1 lecture' : `${courseLectures.length} lectures`;
      matchedCourses.push({
        kind: 'course',
        key: `course:${course.id}`,
        course,
        lectureCount: courseLectures.length,
        totalDurationMs,
        snippet: topicPreview
          ? `${lectureLabel} · ${topicPreview}`
          : `${lectureLabel} · ${formatTotalDuration(totalDurationMs)}`,
      });
    }

    return {
      noteItems: notes,
      transcriptItems: transcripts,
      courseItems: matchedCourses,
    };
  }, [trimmedQuery, foldedQuery, publicHits, activeBlocks, activePrivateIds, lectures, courses, courseById, lectureById]);

  const totalAllCount = noteItems.length + transcriptItems.length + courseItems.length;

  const visibleNotes = scope === 'all' || scope === 'notes' ? noteItems : [];
  const visibleTranscripts = scope === 'all' || scope === 'transcripts' ? transcriptItems : [];
  const visibleCourses = scope === 'all' || scope === 'courses' ? courseItems : [];

  const flatEntries = useMemo<SearchResultEntry[]>(
    () => [...visibleNotes, ...visibleTranscripts, ...visibleCourses],
    [visibleNotes, visibleTranscripts, visibleCourses],
  );

  useEffect(() => {
    setSelectedIndex((prev) => {
      if (flatEntries.length === 0) return 0;
      return Math.min(prev, flatEntries.length - 1);
    });
  }, [flatEntries.length]);

  const matchedCourseCount = useMemo(() => {
    const ids = new Set<string>();
    for (const item of flatEntries) {
      if (item.kind === 'course') {
        ids.add(item.course.id);
      } else if (item.hit.courseId) {
        ids.add(item.hit.courseId);
      }
    }
    return ids.size;
  }, [flatEntries]);

  const handleActivateEntry = useCallback(
    (entry: SearchResultEntry) => {
      if (entry.kind === 'course') {
        onSelectCourse(entry.course.id);
        onClose();
        return;
      }
      onSelectHit(entry.hit);
      onClose();
    },
    [onSelectCourse, onSelectHit, onClose],
  );

  const handleAskAi = useCallback(() => {
    if (!supportsLectureQa) return;
    const question =
      trimmedQuery.length > 0
        ? trimmedQuery
        : 'Summarize the key concepts across my recent lectures';
    onAskAiWithQuery(question);
    onClose();
  }, [supportsLectureQa, trimmedQuery, onAskAiWithQuery, onClose]);

  const handleQueryInputChange = useCallback(
    (next: string) => {
      setLocalQuery(next);
      setSelectedIndex(0);
      if (searchDebounceRef.current !== null) {
        clearTimeout(searchDebounceRef.current);
      }
      searchDebounceRef.current = setTimeout(() => {
        searchDebounceRef.current = null;
        onSearchChange(next);
      }, 180);
    },
    [onSearchChange],
  );

  const handleClearQuery = useCallback(() => {
    if (searchDebounceRef.current !== null) {
      clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    setLocalQuery('');
    setSelectedIndex(0);
    onSearchChange('');
    inputRef.current?.focus();
  }, [onSearchChange]);

  const moveSelection = useCallback(
    (delta: number) => {
      if (flatEntries.length === 0) return;
      setSelectedIndex((prev) => {
        const next = (prev + delta + flatEntries.length) % flatEntries.length;
        const target = flatEntries[next];
        if (target) {
          const el = itemRefs.current.get(target.key);
          if (el && typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ block: 'nearest' });
          }
        }
        return next;
      });
    },
    [flatEntries],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveSelection(1);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveSelection(-1);
        return;
      }
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        if (supportsLectureQa) {
          event.preventDefault();
          handleAskAi();
        }
        return;
      }
      if (event.key === 'Enter' && document.activeElement === inputRef.current) {
        const chosen = flatEntries[selectedIndex];
        if (chosen) {
          event.preventDefault();
          handleActivateEntry(chosen);
        }
      }
    },
    [moveSelection, supportsLectureQa, handleAskAi, flatEntries, selectedIndex, handleActivateEntry],
  );

  useEffect(() => {
    if (!open) return;

    const isTopmostModal = () => {
      if (!panelRef.current) return false;
      const modals = document.querySelectorAll(
        '[role="alertdialog"], [role="dialog"][aria-modal="true"]',
      );
      return modals.length === 0 || modals[modals.length - 1] === panelRef.current;
    };

    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === 'Tab' && panelRef.current) {
        trapTabKey(event, panelRef.current);
        event.stopPropagation();
      }
    };

    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown, true);
    };
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const scopeTabs: ReadonlyArray<{ id: GlobalSearchScope; label: string; count: number }> = [
    { id: 'all', label: 'All', count: totalAllCount },
    { id: 'notes', label: 'Notes', count: noteItems.length },
    { id: 'transcripts', label: 'Transcripts', count: transcriptItems.length },
    { id: 'courses', label: 'Courses', count: courseItems.length },
  ];

  const courseCountLabel =
    courses.length === 1 ? '1 course' : `${courses.length} courses`;
  const lectureCountLabel =
    lectures.length === 1 ? '1 lecture' : `${lectures.length} lectures`;

  const indexOfKey = new Map<string, number>();
  flatEntries.forEach((entry, idx) => indexOfKey.set(entry.key, idx));

  const renderGroupHeading = (title: string, count: number) => (
    <div
      className={
        isCompact
          ? 'flex items-center justify-between px-1 pb-1.5 pt-1'
          : 'flex items-center justify-between px-2.5 pb-1.5 pt-2'
      }
    >
      <span
        className="text-[11px] font-semibold uppercase tracking-[0.06em]"
        style={{ color: 'var(--text-secondary)' }}
      >
        {title}
      </span>
      {isCompact ? (
        <span
          className="font-mono text-[11px] tabular-nums"
          style={{ color: 'var(--text-secondary)' }}
        >
          {count === 1 ? '1 match' : `${count} matches`}
        </span>
      ) : null}
    </div>
  );

  const renderHitRow = (item: HitSearchItem) => {
    const idx = indexOfKey.get(item.key) ?? -1;
    const isSelected = idx === selectedIndex;
    const isTranscript = item.kind === 'transcript';
    const courseLabel = item.hit.courseTitle || 'Course';
    const shortCode = deriveCourseCode(courseLabel);

    return (
      <button
        key={item.key}
        ref={(node) => {
          if (node) itemRefs.current.set(item.key, node);
          else itemRefs.current.delete(item.key);
        }}
        type="button"
        data-selected={isSelected ? 'true' : 'false'}
        onMouseEnter={() => {
          if (idx >= 0) setSelectedIndex(idx);
        }}
        onClick={() => handleActivateEntry(item)}
        className={
          isCompact
            ? 'flex min-h-[44px] w-full flex-col gap-2 rounded-[12px] px-[13px] py-3 text-left transition-colors duration-150'
            : 'flex min-h-[44px] w-full items-start justify-between gap-3 rounded-[9px] px-3 py-2.5 text-left transition-colors duration-150'
        }
        style={{
          backgroundColor: isCompact
            ? 'var(--bg-canvas)'
            : isSelected
              ? 'var(--bg-subtle)'
              : 'transparent',
          border: isCompact
            ? '1px solid var(--border-hairline)'
            : '1px solid transparent',
        }}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span
            className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-[8px]"
            style={{
              backgroundColor: isTranscript ? 'var(--bg-subtle)' : 'var(--accent-soft)',
              color: isTranscript ? 'var(--text-secondary)' : 'var(--accent-text)',
            }}
          >
            <Icon name={isTranscript ? 'mic' : 'file-text'} size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <div
              className="truncate text-[13.5px] font-semibold leading-[1.35]"
              style={{ color: 'var(--text-primary)' }}
            >
              {renderHighlightedSnippet(item.title, trimmedQuery)}
            </div>
            <div
              className="mt-0.5 line-clamp-2 text-[12.5px] leading-[1.45]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {renderHighlightedSnippet(item.snippet, trimmedQuery)}
            </div>
          </div>
        </div>

        <div
          className={
            isCompact
              ? 'flex w-full items-center justify-between pl-[42px] text-[11.5px]'
              : 'mt-0.5 flex shrink-0 items-center gap-2 text-[11px]'
          }
          style={{ color: 'var(--text-secondary)' }}
        >
          {isCompact ? (
            <span
              title={courseLabel}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium"
              style={{
                backgroundColor: 'var(--bg-rail)',
                border: '1px solid var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: item.courseColor }}
              />
              <span>{shortCode}</span>
            </span>
          ) : (
            <span
              title={courseLabel}
              className="inline-flex shrink-0 items-center rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              {shortCode}
            </span>
          )}
          <span className="font-mono tabular-nums">{item.timestampLabel}</span>
        </div>
      </button>
    );
  };

  const renderCourseRow = (item: CourseSearchItem) => {
    const idx = indexOfKey.get(item.key) ?? -1;
    const isSelected = idx === selectedIndex;

    return (
      <button
        key={item.key}
        ref={(node) => {
          if (node) itemRefs.current.set(item.key, node);
          else itemRefs.current.delete(item.key);
        }}
        type="button"
        data-selected={isSelected ? 'true' : 'false'}
        onMouseEnter={() => {
          if (idx >= 0) setSelectedIndex(idx);
        }}
        onClick={() => handleActivateEntry(item)}
        className={
          isCompact
            ? 'flex min-h-[44px] w-full flex-col gap-2 rounded-[12px] px-[13px] py-3 text-left transition-colors duration-150'
            : 'flex min-h-[44px] w-full items-start justify-between gap-3 rounded-[9px] px-3 py-2.5 text-left transition-colors duration-150'
        }
        style={{
          backgroundColor: isCompact
            ? 'var(--bg-canvas)'
            : isSelected
              ? 'var(--bg-subtle)'
              : 'transparent',
          border: isCompact
            ? '1px solid var(--border-hairline)'
            : '1px solid transparent',
        }}
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span
            className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-[8px]"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent-text)',
            }}
          >
            <Icon name="book" size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <div
              className="truncate text-[13.5px] font-semibold leading-[1.35]"
              style={{ color: 'var(--text-primary)' }}
            >
              {renderHighlightedSnippet(item.course.title, trimmedQuery)}
            </div>
            <div
              className="mt-0.5 line-clamp-2 text-[12.5px] leading-[1.45]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {renderHighlightedSnippet(item.snippet, trimmedQuery)}
            </div>
          </div>
        </div>

        <div
          className={
            isCompact
              ? 'flex w-full items-center justify-between pl-[42px] text-[11.5px]'
              : 'mt-0.5 flex shrink-0 items-center gap-2 text-[11px]'
          }
          style={{ color: 'var(--text-secondary)' }}
        >
          {isCompact ? (
            <span
              className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium"
              style={{
                backgroundColor: 'var(--bg-rail)',
                border: '1px solid var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: item.course.colorHex }}
              />
              <span>{item.lectureCount === 1 ? '1 lecture' : `${item.lectureCount} lectures`}</span>
            </span>
          ) : (
            <span
              className="inline-flex shrink-0 items-center rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              {item.lectureCount === 1 ? '1 lecture' : `${item.lectureCount} lectures`}
            </span>
          )}
          <span className="font-mono tabular-nums">
            {formatTotalDuration(item.totalDurationMs)}
          </span>
        </div>
      </button>
    );
  };

  const resultsBody = (
    <div
      className={
        isCompact
          ? 'flex flex-1 flex-col gap-3.5 overflow-y-auto px-3.5 py-3'
          : 'flex flex-1 flex-col gap-2 overflow-y-auto px-2.5 pb-3.5 pt-3'
      }
    >
      {supportsLectureQa ? (
        <div className={isCompact ? '' : 'px-2 pb-1'}>
          <button
            type="button"
            onClick={handleAskAi}
            className={
              isCompact
                ? 'flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[12px] px-[13px] py-3 text-left transition-colors duration-150'
                : 'flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[10px] px-3.5 py-[11px] text-left transition-colors duration-150'
            }
            style={{
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid rgba(37, 99, 235, 0.2)',
            }}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              {isCompact ? (
                <span
                  className="flex size-8 shrink-0 items-center justify-center rounded-[9px]"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--on-accent)',
                  }}
                >
                  <KeyleafLogo size={18} showWordmark={false} decorative />
                </span>
              ) : (
                <span
                  className="flex size-7 shrink-0 items-center justify-center rounded-[8px]"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--on-accent)',
                  }}
                >
                  <Icon name="sparkles" size={14} />
                </span>
              )}
              {isCompact ? (
                <div className="min-w-0">
                  <div
                    className="truncate text-[13.5px] font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {trimmedQuery
                      ? `Ask Keyleaf AI about "${trimmedQuery}"`
                      : 'Ask Keyleaf AI across all lectures'}
                  </div>
                  <div
                    className="truncate text-[12px]"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {`Synthesize notes & transcripts across ${courseCountLabel}`}
                  </div>
                </div>
              ) : (
                <div
                  className="min-w-0 truncate text-[13px] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {trimmedQuery ? (
                    <>
                      <span>Ask Keyleaf AI about &quot;</span>
                      <strong className="font-semibold">{trimmedQuery}</strong>
                      <span>&quot; across all {courseCountLabel}</span>
                    </>
                  ) : (
                    <span>
                      Ask Keyleaf AI across all {lectureCountLabel} in {courseCountLabel}
                    </span>
                  )}
                </div>
              )}
            </div>

            {isCompact ? (
              <Icon
                name="chevron-right"
                size={16}
                className="shrink-0"
                style={{ color: 'var(--accent-text)' }}
              />
            ) : (
              <kbd
                className="shrink-0 rounded-[6px] px-[7px] py-[3px] font-mono text-[11px] font-medium"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid rgba(37, 99, 235, 0.28)',
                  color: 'var(--accent-text)',
                }}
              >
                Ctrl+Enter
              </kbd>
            )}
          </button>
        </div>
      ) : null}

      {visibleNotes.length > 0 ? (
        <section aria-label="Lecture Notes" className="flex flex-col gap-1">
          {renderGroupHeading(trimmedQuery ? 'Lecture Notes' : 'Recent Lectures', visibleNotes.length)}
          <div className="flex flex-col gap-1.5">{visibleNotes.map(renderHitRow)}</div>
        </section>
      ) : null}

      {visibleTranscripts.length > 0 ? (
        <section aria-label="Audio Transcripts and Saved Moments" className="flex flex-col gap-1">
          {renderGroupHeading('Audio Transcripts & Saved Moments', visibleTranscripts.length)}
          <div className="flex flex-col gap-1.5">{visibleTranscripts.map(renderHitRow)}</div>
        </section>
      ) : null}

      {visibleCourses.length > 0 ? (
        <section aria-label="Courses" className="flex flex-col gap-1">
          {renderGroupHeading('Courses', visibleCourses.length)}
          <div className="flex flex-col gap-1.5">{visibleCourses.map(renderCourseRow)}</div>
        </section>
      ) : null}

      {flatEntries.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center">
          <span
            className="flex size-10 items-center justify-center rounded-full"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <Icon name="search" size={18} />
          </span>
          <div
            className="text-[15px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {trimmedQuery ? 'No matching results' : 'Nothing to search yet'}
          </div>
          <p
            className="m-0 max-w-[280px] text-[13px] leading-[1.45]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {trimmedQuery
              ? 'Try another keyword, switch the search scope, or ask Keyleaf AI.'
              : 'Create a course or start recording a lecture to build your searchable notebook.'}
          </p>
          {trimmedQuery ? (
            <button
              type="button"
              onClick={handleClearQuery}
              className="mt-1 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg px-4 text-[13px] font-medium"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                color: 'var(--text-primary)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              Clear search
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  const renderScopeChips = (compact: boolean) => (
    <div
      role="group"
      aria-label="Search scope"
      className={
        compact
          ? 'flex flex-nowrap items-center gap-1.5 overflow-x-auto pt-1'
          : 'flex shrink-0 items-center gap-1.5 overflow-x-auto px-[18px] py-1'
      }
      style={
        compact
          ? undefined
          : {
              backgroundColor: 'var(--bg-rail)',
              borderBottom: '1px solid var(--border-subtle)',
            }
      }
    >
      {scopeTabs.map((tab) => {
        const active = scope === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            aria-pressed={active}
            onClick={() => {
              setScope(tab.id);
              setSelectedIndex(0);
            }}
            className={
              compact
                ? 'group -my-1.5 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0 whitespace-nowrap tabular-nums'
                : 'group -my-1 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0 whitespace-nowrap tabular-nums'
            }
          >
            <span
              className={
                compact
                  ? 'inline-flex h-[30px] items-center justify-center gap-1 rounded-full px-3 text-[12.5px] font-medium transition-colors duration-150'
                  : 'inline-flex h-[28px] items-center justify-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150 group-hover:bg-[var(--bg-subtle)]'
              }
              style={{
                backgroundColor: active
                  ? 'var(--accent-soft)'
                  : compact
                    ? 'var(--bg-subtle)'
                    : 'transparent',
                color: active ? 'var(--accent-text)' : 'var(--text-secondary)',
              }}
            >
              <span>{tab.label}</span>
              <span>({tab.count})</span>
            </span>
          </button>
        );
      })}
    </div>
  );

  if (isCompact) {
    return createPortal(
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Global Search"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        className="fixed inset-0 flex flex-col overflow-hidden outline-none"
        style={{
          zIndex: 'var(--z-modal)',
          backgroundColor: 'var(--bg-canvas)',
          color: 'var(--text-primary)',
        }}
      >
        <header
          className="flex shrink-0 flex-col gap-1.5 px-3 pb-2.5 pt-2.5"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderBottom: '1px solid var(--border-hairline)',
          }}
        >
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onClose}
              aria-label="Back"
              className="group inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span className="inline-flex size-9 items-center justify-center rounded-[10px] transition-colors duration-150 group-hover:bg-[var(--bg-subtle)]">
                <Icon name="chevron-left" size={20} />
              </span>
            </button>

            <div
              className="kl-focus-ring flex h-[40px] min-w-0 flex-1 items-center gap-2 rounded-[12px] pl-3 pr-1"
              style={{
                backgroundColor: 'var(--bg-subtle)',
              }}
            >
              <Icon
                name="search"
                size={16}
                className="shrink-0"
                style={{ color: trimmedQuery ? 'var(--accent-text)' : 'var(--text-secondary)' }}
              />
              <input
                ref={inputRef}
                id={inputId}
                type="text"
                value={localQuery}
                onChange={(e) => handleQueryInputChange(e.target.value)}
                placeholder="Search notes, transcripts, courses..."
                aria-label="Search Keyleaf"
                className="kl-input-bare -my-0.5 min-h-[44px] min-w-0 flex-1 bg-transparent text-[16px] placeholder:text-[var(--text-muted)]"
                style={{ color: 'var(--text-primary)' }}
              />
              {localQuery.length > 0 ? (
                <button
                  type="button"
                  onClick={handleClearQuery}
                  aria-label="Clear search query"
                  className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span
                    className="inline-flex size-6 items-center justify-center rounded-full"
                    style={{ backgroundColor: 'var(--bg-canvas)' }}
                  >
                    <Icon name="x" size={13} />
                  </span>
                </button>
              ) : null}
            </div>

            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
              className="group inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span className="inline-flex size-9 items-center justify-center rounded-[10px] transition-colors duration-150 group-hover:bg-[var(--bg-subtle)]">
                <Icon name={theme === 'light' ? 'moon' : 'sun'} size={18} />
              </span>
            </button>
          </div>

          {renderScopeChips(true)}
        </header>

        {resultsBody}
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div
      className="fixed inset-0 flex items-start justify-center px-4 pb-6 pt-[84px]"
      style={{
        zIndex: 'var(--z-modal)',
        backgroundColor: 'var(--scrim)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Global Search"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        className="kl-modal-enter flex w-full max-w-[680px] flex-col overflow-hidden rounded-[16px] outline-none"
        style={{
          maxHeight: 'calc(var(--vn-viewport-height, 100dvh) * 0.76)',
          backgroundColor: 'var(--bg-canvas)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        <div
          className="flex shrink-0 items-center gap-3 px-[18px] py-1.5"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <Icon
            name="search"
            size={18}
            className="shrink-0"
            style={{ color: trimmedQuery ? 'var(--accent-text)' : 'var(--text-secondary)' }}
          />
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            value={localQuery}
            onChange={(e) => handleQueryInputChange(e.target.value)}
            placeholder="Search lectures, transcripts, formulas, or courses..."
            aria-label="Search Keyleaf"
            className="kl-input-bare min-h-[44px] min-w-0 flex-1 bg-transparent text-[16px] placeholder:text-[var(--text-muted)]"
            style={{ color: 'var(--text-primary)' }}
          />
          {localQuery.length > 0 ? (
            <button
              type="button"
              onClick={handleClearQuery}
              aria-label="Clear search query"
              className="group inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span className="inline-flex size-7 items-center justify-center rounded-[7px] transition-colors duration-150 group-hover:bg-[var(--bg-subtle)]">
                <Icon name="x" size={15} />
              </span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close global search"
            className="group -mr-2 inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center bg-transparent p-0"
          >
            <kbd
              className="rounded-[6px] px-[7px] py-[3px] font-mono text-[11px] font-medium uppercase transition-colors duration-150 group-hover:text-[var(--text-primary)]"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                border: '1px solid var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              ESC
            </kbd>
          </button>
        </div>

        {renderScopeChips(false)}
        {resultsBody}

        <footer
          className="flex shrink-0 items-center justify-between gap-3 px-[18px] py-2.5 text-[11.5px]"
          style={{
            backgroundColor: 'var(--bg-rail)',
            borderTop: '1px solid var(--border-hairline)',
            color: 'var(--text-secondary)',
          }}
        >
          <div className="flex items-center gap-3.5">
            <span className="inline-flex items-center gap-1.5">
              <span
                className="inline-flex items-center gap-0.5 rounded-[5px] px-1.5 py-0.5"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <Icon name="arrow-up" size={11} />
                <Icon name="arrow-down" size={11} />
              </span>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <kbd
                className="rounded-[5px] px-1.5 py-0.5 font-mono text-[11px]"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                Enter
              </kbd>
              <span>Jump to timestamp</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <kbd
                className="rounded-[5px] px-1.5 py-0.5 font-mono text-[11px]"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                Esc
              </kbd>
              <span>Close</span>
            </span>
          </div>
          <span className="tabular-nums">
            {flatEntries.length === 1 ? '1 result' : `${flatEntries.length} results`} across{' '}
            {matchedCourseCount === 1 ? '1 course' : `${matchedCourseCount} courses`}
          </span>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
