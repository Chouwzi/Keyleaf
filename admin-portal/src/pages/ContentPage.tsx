import { useCallback, useEffect, useRef, useState } from 'react';
import { useAdmin } from '../api/AdminContext';
import { isAbortError } from '../api/adminApiClient';
import type {
  AdminAudioRow,
  AdminCourseRow,
  AdminLectureRow,
  AudioListResponse,
  LectureStatus,
  OrphanCleanupResponse,
  PaginationMeta,
} from '../api/types';
import { AdminTable, type AdminTableColumn } from '../components/AdminTable';
import {
  Badge,
  CustomAlertDialog,
  CustomButton,
  CustomDialog,
  CustomInput,
  CustomSelect,
  CustomSwitch,
  Icon,
  InfoTooltip,
  SegmentedControl,
  useToast,
} from '../ui';
import {
  formatBytes,
  formatDurationMs,
  formatNumber,
  formatTimestamp,
} from '../utils/format';
import { useDebouncedValue } from '../utils/hooks';

type ContentTab = 'courses' | 'lectures' | 'audio';

function resolveContentTab(raw?: string | null): ContentTab {
  if (raw === 'courses' || raw === 'audio' || raw === 'lectures') return raw;
  return 'lectures';
}

export interface ContentPageProps {
  activeTab?: string | null;
  onTabChange?: (tab: ContentTab) => void;
}

const COURSE_COLUMNS: readonly AdminTableColumn[] = [
  { key: 'course', label: 'Course' },
  { key: 'owner', label: 'Owner' },
  { key: 'lectures', label: 'Lectures' },
  { key: 'blocks', label: 'Blocks' },
  { key: 'audio', label: 'Audio Size' },
  { key: 'updated', label: 'Updated' },
  { key: 'actions', label: 'Actions', className: 'text-right' },
];

const LECTURE_COLUMNS: readonly AdminTableColumn[] = [
  { key: 'lecture', label: 'Lecture & Course' },
  { key: 'owner', label: 'Owner' },
  { key: 'status', label: 'Status & Duration' },
  {
    key: 'order',
    label: 'Order Health',
    tooltip: (
      <InfoTooltip
        label="About order rebalance"
        content="Rebalance compacts deep fractional block sort keys and increments the epoch to keep editing fast."
      />
    ),
  },
  { key: 'audio', label: 'Audio' },
  { key: 'actions', label: 'Actions', className: 'text-right' },
];

const AUDIO_COLUMNS: readonly AdminTableColumn[] = [
  { key: 'key', label: 'Storage Key' },
  { key: 'lecture', label: 'Linked Lecture' },
  { key: 'owner', label: 'Owner' },
  { key: 'size', label: 'Size' },
  {
    key: 'state',
    label: 'State',
    tooltip: (
      <InfoTooltip
        label="About storage states"
        content="Linked belongs to an active lecture; Orphan has no linked lecture; Missing means the media file is absent."
      />
    ),
  },
  { key: 'actions', label: 'Actions', className: 'text-right' },
];

export function ContentPage({ activeTab, onTabChange }: ContentPageProps) {
  const { client, refreshNonce } = useAdmin();
  const { pushToast } = useToast();

  const [tab, setTabState] = useState<ContentTab>(() => resolveContentTab(activeTab));

  useEffect(() => {
    if (activeTab !== undefined) {
      setTabState(resolveContentTab(activeTab));
    }
  }, [activeTab]);

  const setTab = useCallback(
    (next: ContentTab) => {
      setTabState(next);
      onTabChange?.(next);
    },
    [onTabChange],
  );

  // Courses state
  const [courses, setCourses] = useState<AdminCourseRow[]>([]);
  const [coursesPagination, setCoursesPagination] = useState<PaginationMeta | null>(null);
  const [coursesSearch, setCoursesSearch] = useState('');
  const debouncedCoursesSearch = useDebouncedValue(coursesSearch, 250);
  const [includeDeletedCourses, setIncludeDeletedCourses] = useState(false);
  const [coursesPage, setCoursesPage] = useState(1);
  const [deleteCourseTarget, setDeleteCourseTarget] = useState<AdminCourseRow | null>(null);

  // Lectures state
  const [lectures, setLectures] = useState<AdminLectureRow[]>([]);
  const [lecturesPagination, setLecturesPagination] = useState<PaginationMeta | null>(null);
  const [lecturesSearch, setLecturesSearch] = useState('');
  const debouncedLecturesSearch = useDebouncedValue(lecturesSearch, 250);
  const [lectureStatusFilter, setLectureStatusFilter] = useState<'all' | LectureStatus>('all');
  const [needsRebalanceOnly, setNeedsRebalanceOnly] = useState(false);
  const [lecturesPage, setLecturesPage] = useState(1);
  const [rebalancingId, setRebalancingId] = useState<string | null>(null);
  const [deleteLectureTarget, setDeleteLectureTarget] = useState<{
    lecture: AdminLectureRow;
    audioOnly: boolean;
  } | null>(null);

  // Audio state
  const [audioData, setAudioData] = useState<AudioListResponse | null>(null);
  const [audioSearch, setAudioSearch] = useState('');
  const debouncedAudioSearch = useDebouncedValue(audioSearch, 250);
  const [orphansOnly, setOrphansOnly] = useState(false);
  const [audioPage, setAudioPage] = useState(1);
  const [deleteAudioTarget, setDeleteAudioTarget] = useState<AdminAudioRow | null>(null);

  // Orphan cleanup modal
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [scanningOrphans, setScanningOrphans] = useState(false);
  const [orphanPreview, setOrphanPreview] = useState<OrphanCleanupResponse | null>(null);
  const [executingCleanup, setExecutingCleanup] = useState(false);

  const [busyAction, setBusyAction] = useState(false);

  const coursesReqIdRef = useRef(0);
  const lecturesReqIdRef = useRef(0);
  const audioReqIdRef = useRef(0);

  const loadCourses = useCallback(
    async (signal?: AbortSignal) => {
      const reqId = ++coursesReqIdRef.current;
      try {
        const res = await client.listCourses(
          {
            search: debouncedCoursesSearch.trim() || undefined,
            includeDeleted: includeDeletedCourses,
            page: coursesPage,
            pageSize: 25,
          },
          signal,
        );
        if (reqId !== coursesReqIdRef.current || signal?.aborted) return;
        setCourses(res.items);
        setCoursesPagination(res.pagination);
      } catch (err) {
        if (reqId !== coursesReqIdRef.current || signal?.aborted || isAbortError(err)) return;
        pushToast({
          kind: 'error',
          title: 'Could not load courses',
          description: err instanceof Error ? err.message : 'Please retry.',
        });
      }
    },
    [client, coursesPage, debouncedCoursesSearch, includeDeletedCourses, pushToast],
  );

  const loadLectures = useCallback(
    async (signal?: AbortSignal) => {
      const reqId = ++lecturesReqIdRef.current;
      try {
        const res = await client.listLectures(
          {
            search: debouncedLecturesSearch.trim() || undefined,
            status: lectureStatusFilter === 'all' ? undefined : lectureStatusFilter,
            needsRebalance: needsRebalanceOnly || undefined,
            page: lecturesPage,
            pageSize: 25,
          },
          signal,
        );
        if (reqId !== lecturesReqIdRef.current || signal?.aborted) return;
        setLectures(res.items);
        setLecturesPagination(res.pagination);
      } catch (err) {
        if (reqId !== lecturesReqIdRef.current || signal?.aborted || isAbortError(err)) return;
        pushToast({
          kind: 'error',
          title: 'Could not load lectures',
          description: err instanceof Error ? err.message : 'Please retry.',
        });
      }
    },
    [client, debouncedLecturesSearch, lectureStatusFilter, lecturesPage, needsRebalanceOnly, pushToast],
  );

  const loadAudio = useCallback(
    async (signal?: AbortSignal) => {
      const reqId = ++audioReqIdRef.current;
      try {
        const res = await client.listAudio(
          {
            search: debouncedAudioSearch.trim() || undefined,
            orphansOnly: orphansOnly || undefined,
            page: audioPage,
            pageSize: 25,
          },
          signal,
        );
        if (reqId !== audioReqIdRef.current || signal?.aborted) return;
        setAudioData(res);
      } catch (err) {
        if (reqId !== audioReqIdRef.current || signal?.aborted || isAbortError(err)) return;
        pushToast({
          kind: 'error',
          title: 'Could not load audio storage',
          description: err instanceof Error ? err.message : 'Please retry.',
        });
      }
    },
    [audioPage, client, debouncedAudioSearch, orphansOnly, pushToast],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadCourses(controller.signal);
    return () => controller.abort();
  }, [loadCourses, refreshNonce]);

  useEffect(() => {
    const controller = new AbortController();
    void loadLectures(controller.signal);
    return () => controller.abort();
  }, [loadLectures, refreshNonce]);

  useEffect(() => {
    const controller = new AbortController();
    void loadAudio(controller.signal);
    return () => controller.abort();
  }, [loadAudio, refreshNonce]);

  const handleConfirmDeleteCourse = async () => {
    if (!deleteCourseTarget) return;
    setBusyAction(true);
    try {
      const res = await client.deleteCourse(deleteCourseTarget.userId, deleteCourseTarget.id);
      pushToast({
        kind: 'success',
        title: 'Course deleted',
        description: `Removed ${res.deletedLectures} lectures and freed ${formatBytes(res.freedBytes)}.`,
      });
      setDeleteCourseTarget(null);
      await Promise.all([loadCourses(), loadLectures(), loadAudio()]);
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Unable to delete course.',
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleRebalance = async (lecture: AdminLectureRow) => {
    setRebalancingId(lecture.id);
    try {
      const res = await client.rebalanceLecture(lecture.userId, lecture.id);
      pushToast({
        kind: 'success',
        title: 'Order rebalanced',
        description: `Updated ${res.updatedCount} blocks (epoch ${res.rebalanceEpoch}).`,
      });
      await loadLectures();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Rebalance failed',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setRebalancingId(null);
    }
  };

  const handleConfirmDeleteLecture = async () => {
    if (!deleteLectureTarget) return;
    setBusyAction(true);
    try {
      const res = await client.deleteLecture(
        deleteLectureTarget.lecture.userId,
        deleteLectureTarget.lecture.id,
        deleteLectureTarget.audioOnly,
      );
      pushToast({
        kind: 'success',
        title: res.audioOnly ? 'Lecture audio removed' : 'Lecture deleted',
        description: `Freed ${formatBytes(res.freedBytes)} of audio storage.`,
      });
      setDeleteLectureTarget(null);
      await Promise.all([loadLectures(), loadAudio()]);
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Action failed',
        description: err instanceof Error ? err.message : 'Unable to complete removal.',
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleOpenOrphanScan = async () => {
    setCleanupOpen(true);
    setScanningOrphans(true);
    setOrphanPreview(null);
    try {
      const preview = await client.cleanupOrphanAudio(true);
      setOrphanPreview(preview);
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Orphan scan failed',
        description: err instanceof Error ? err.message : 'Could not inspect audio storage.',
      });
      setCleanupOpen(false);
    } finally {
      setScanningOrphans(false);
    }
  };

  const handleExecuteOrphanCleanup = async () => {
    if (!orphanPreview || orphanPreview.matchedKeys.length === 0) return;
    setExecutingCleanup(true);
    try {
      const res = await client.cleanupOrphanAudio(false, orphanPreview.matchedKeys);
      pushToast({
        kind: 'success',
        title: 'Unreferenced audio cleaned',
        description: `Deleted ${res.deletedCount} files and reclaimed ${formatBytes(res.freedBytes)}.`,
      });
      setCleanupOpen(false);
      setOrphanPreview(null);
      await loadAudio();
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Cleanup failed',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setExecutingCleanup(false);
    }
  };

  const handleConfirmDeleteAudio = async () => {
    if (!deleteAudioTarget) return;
    setBusyAction(true);
    try {
      const res = await client.deleteAudioObject(deleteAudioTarget.r2Key);
      pushToast({
        kind: 'success',
        title: 'Audio object deleted',
        description: `Removed file and freed ${formatBytes(res.freedBytes)}.`,
      });
      setDeleteAudioTarget(null);
      await Promise.all([loadAudio(), loadLectures()]);
    } catch (err) {
      pushToast({
        kind: 'error',
        title: 'Could not delete audio file',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setBusyAction(false);
    }
  };

  const rebalanceCount = lectures.filter((l) => l.needsRebalance).length;

  return (
    <div className="flex flex-col gap-5">
      {/* Top Tab Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<ContentTab>
          ariaLabel="Content section"
          size="md"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'courses', label: 'Courses', badge: coursesPagination?.total ?? courses.length },
            { value: 'lectures', label: 'Lectures', badge: lecturesPagination?.total ?? lectures.length },
            {
              value: 'audio',
              label: 'Audio Storage',
              badge: audioData?.summary.totalObjects ?? 0,
            },
          ]}
        />

        {tab === 'lectures' && rebalanceCount > 0 ? (
          <Badge tone="warning" dot>
            {rebalanceCount} {rebalanceCount === 1 ? 'lecture needs' : 'lectures need'} rebalance
          </Badge>
        ) : null}

        {tab === 'audio' ? (
          <CustomButton
            variant="primary"
            visualSize="md"
            onClick={() => {
              void handleOpenOrphanScan();
            }}
          >
            <Icon name="hard-drive" size={15} />
            <span>Scan & Clean Orphans</span>
          </CustomButton>
        ) : null}
      </div>

      {/* TAB 1: COURSES */}
      {tab === 'courses' ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="w-full sm:max-w-[300px]">
              <CustomInput
                id="courses-search"
                label="Search courses"
                hideLabelVisually
                leadingIcon="search"
                placeholder="Search course title or owner email..."
                value={coursesSearch}
                onChange={(e) => {
                  setCoursesSearch(e.target.value);
                  setCoursesPage(1);
                }}
              />
            </div>
            <CustomSwitch
              label="Include deleted courses"
              checked={includeDeletedCourses}
              onCheckedChange={(checked) => {
                setIncludeDeletedCourses(checked);
                setCoursesPage(1);
              }}
            />
          </div>

          <AdminTable
            minWidthClass="min-w-[780px]"
            columns={COURSE_COLUMNS}
            isEmpty={courses.length === 0}
            emptyMessage="No courses found."
            pagination={coursesPagination}
            itemLabel="courses"
            onPageChange={setCoursesPage}
            mobileCards={courses.map((course) => (
              <div key={`${course.userId}:${course.id}`} className="flex flex-col gap-2.5 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="size-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: course.colorHex }}
                    />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 font-medium">
                        <span className="truncate">{course.title}</span>
                        {course.deletedAt !== null ? <Badge tone="danger">Deleted</Badge> : null}
                      </div>
                      <div className="truncate text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        {course.ownerEmail}
                      </div>
                    </div>
                  </div>
                  <CustomButton
                    variant="danger-soft"
                    visualSize="xs"
                    onClick={() => setDeleteCourseTarget(course)}
                  >
                    <Icon name="trash" size={13} />
                    <span>Delete</span>
                  </CustomButton>
                </div>
                <div
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11.5px] tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span>{formatNumber(course.lectureCount)} lectures</span>
                  <span>{formatNumber(course.blockCount)} blocks</span>
                  <span>{formatBytes(course.audioBytes)}</span>
                  <span>{formatTimestamp(course.updatedAt)}</span>
                </div>
              </div>
            ))}
          >
            {courses.map((course) => (
              <tr
                key={`${course.userId}:${course.id}`}
                style={{ borderBottom: '1px solid var(--border-hairline)' }}
              >
                <td className="px-4 py-3.5">
                  <div className="flex items-center gap-2.5">
                    <span
                      aria-hidden="true"
                      className="size-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: course.colorHex }}
                    />
                    <div>
                      <div className="flex items-center gap-2 font-medium">
                        <span>{course.title}</span>
                        {course.deletedAt !== null ? <Badge tone="danger">Deleted</Badge> : null}
                      </div>
                      <div
                        className="font-mono text-[11.5px] tabular-nums"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {course.id}
                      </div>
                    </div>
                  </div>
                </td>
                <td className="px-3 py-3.5" style={{ color: 'var(--text-secondary)' }}>
                  {course.ownerEmail}
                </td>
                <td className="px-3 py-3.5 font-mono whitespace-nowrap tabular-nums">
                  {formatNumber(course.lectureCount)}
                </td>
                <td className="px-3 py-3.5 font-mono whitespace-nowrap tabular-nums">
                  {formatNumber(course.blockCount)}
                </td>
                <td className="px-3 py-3.5 font-mono whitespace-nowrap tabular-nums">
                  {formatBytes(course.audioBytes)}
                </td>
                <td
                  className="px-3 py-3.5 font-mono text-[12px] whitespace-nowrap tabular-nums"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {formatTimestamp(course.updatedAt)}
                </td>
                <td className="px-4 py-3.5 text-right">
                  <CustomButton
                    variant="danger-soft"
                    visualSize="xs"
                    onClick={() => setDeleteCourseTarget(course)}
                  >
                    <Icon name="trash" size={13} />
                    <span>Delete</span>
                  </CustomButton>
                </td>
              </tr>
            ))}
          </AdminTable>
        </div>
      ) : null}

      {/* TAB 2: LECTURES */}
      {tab === 'lectures' ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            <div className="flex min-w-0 flex-1 flex-col gap-2.5 sm:flex-row sm:items-center">
              <div className="w-full sm:max-w-[280px]">
                <CustomInput
                  id="lectures-search"
                  label="Search lectures"
                  hideLabelVisually
                  leadingIcon="search"
                  placeholder="Search lecture, course, or owner..."
                  value={lecturesSearch}
                  onChange={(e) => {
                    setLecturesSearch(e.target.value);
                    setLecturesPage(1);
                  }}
                />
              </div>
              <CustomSelect
                id="lectures-status-filter"
                ariaLabel="Filter by lecture status"
                value={lectureStatusFilter}
                onChange={(v) => {
                  setLectureStatusFilter(v as 'all' | LectureStatus);
                  setLecturesPage(1);
                }}
                options={[
                  { value: 'all', label: 'All statuses' },
                  { value: 'RECORDING', label: 'Recording' },
                  { value: 'PAUSED', label: 'Paused' },
                  { value: 'COMPLETED', label: 'Completed' },
                ]}
              />
            </div>

            <CustomSwitch
              label="Needs rebalance only"
              checked={needsRebalanceOnly}
              onCheckedChange={(checked) => {
                setNeedsRebalanceOnly(checked);
                setLecturesPage(1);
              }}
            />
          </div>

          <AdminTable
            minWidthClass="min-w-[940px]"
            columns={LECTURE_COLUMNS}
            isEmpty={lectures.length === 0}
            emptyMessage="No lectures match the active filters."
            pagination={lecturesPagination}
            itemLabel="lectures"
            onPageChange={setLecturesPage}
            mobileCards={lectures.map((lec) => (
              <div key={`${lec.userId}:${lec.id}`} className="flex flex-col gap-2.5 p-4">
                <div className="min-w-0">
                  <div className="text-[14px] font-medium" style={{ color: 'var(--text-primary)' }}>
                    {lec.title}
                  </div>
                  <div className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    {lec.courseTitle} · {lec.ownerEmail}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    tone={
                      lec.status === 'RECORDING'
                        ? 'accent'
                        : lec.status === 'COMPLETED'
                          ? 'success'
                          : 'warning'
                    }
                    dot
                  >
                    {lec.status === 'RECORDING'
                      ? 'Recording'
                      : lec.status === 'COMPLETED'
                        ? 'Completed'
                        : 'Paused'}
                  </Badge>
                  {lec.needsRebalance ? (
                    <Badge tone="warning" dot>
                      Needs rebalance
                    </Badge>
                  ) : (
                    <Badge tone="success">Balanced</Badge>
                  )}
                  <span className="font-mono text-[11.5px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                    {formatDurationMs(lec.durationMs)} · {lec.audioObject ? formatBytes(lec.audioObject.sizeBytes) : 'No audio'}
                  </span>
                </div>
                <div className="font-mono text-[11.5px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  {lec.blockCount} blocks ({lec.lockedBlockCount} edited) · Epoch {lec.rebalanceEpoch} · key {lec.maxSortKeyLength}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <CustomButton
                    variant="outline"
                    visualSize="xs"
                    loading={rebalancingId === lec.id}
                    onClick={() => {
                      void handleRebalance(lec);
                    }}
                  >
                    <Icon name="rotate-ccw" size={13} />
                    <span>Rebalance Order</span>
                  </CustomButton>
                  {lec.audioObject ? (
                    <CustomButton
                      variant="ghost"
                      visualSize="xs"
                      onClick={() =>
                        setDeleteLectureTarget({ lecture: lec, audioOnly: true })
                      }
                    >
                      Delete Audio
                    </CustomButton>
                  ) : null}
                  <CustomButton
                    variant="icon"
                    visualSize="xs"
                    aria-label={`Delete lecture ${lec.title}`}
                    onClick={() =>
                      setDeleteLectureTarget({ lecture: lec, audioOnly: false })
                    }
                  >
                    <Icon name="trash" size={14} />
                  </CustomButton>
                </div>
              </div>
            ))}
          >
            {lectures.map((lec) => (
              <tr
                key={`${lec.userId}:${lec.id}`}
                style={{ borderBottom: '1px solid var(--border-hairline)' }}
              >
                <td className="px-4 py-3.5 align-top">
                  <div className="font-medium">{lec.title}</div>
                  <div className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    {lec.courseTitle}
                  </div>
                  <div
                    className="mt-0.5 font-mono text-[11px] tabular-nums"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {lec.blockCount} blocks ({lec.lockedBlockCount} edited by user)
                  </div>
                </td>

                <td className="px-3 py-3.5 align-top" style={{ color: 'var(--text-secondary)' }}>
                  {lec.ownerEmail}
                </td>

                <td className="px-3 py-3.5 align-top">
                  <div className="flex flex-col items-start gap-1">
                    <Badge
                      tone={
                        lec.status === 'RECORDING'
                          ? 'accent'
                          : lec.status === 'COMPLETED'
                            ? 'success'
                            : 'warning'
                      }
                      dot
                    >
                      {lec.status === 'RECORDING'
                        ? 'Recording'
                        : lec.status === 'COMPLETED'
                          ? 'Completed'
                          : 'Paused'}
                    </Badge>
                    <span
                      className="font-mono text-[12px] whitespace-nowrap tabular-nums"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {formatDurationMs(lec.durationMs)}
                    </span>
                  </div>
                </td>

                <td className="px-3 py-3.5 align-top">
                  <div className="flex flex-col items-start gap-1">
                    {lec.needsRebalance ? (
                      <Badge tone="warning" dot>
                        Needs rebalance
                      </Badge>
                    ) : (
                      <Badge tone="success">Balanced</Badge>
                    )}
                    <span
                      className="font-mono text-[11.5px] whitespace-nowrap tabular-nums"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Epoch {lec.rebalanceEpoch} · key {lec.maxSortKeyLength}
                    </span>
                  </div>
                </td>

                <td className="px-3 py-3.5 align-top font-mono text-[12px] whitespace-nowrap tabular-nums">
                  {lec.audioObject ? (
                    <span>{formatBytes(lec.audioObject.sizeBytes)}</span>
                  ) : (
                    <span style={{ color: 'var(--text-muted)' }}>None</span>
                  )}
                </td>

                <td className="px-4 py-3.5 align-top">
                  <div className="flex flex-nowrap items-center justify-end gap-1">
                    <CustomButton
                      variant="outline"
                      visualSize="xs"
                      loading={rebalancingId === lec.id}
                      onClick={() => {
                        void handleRebalance(lec);
                      }}
                    >
                      <Icon name="rotate-ccw" size={13} />
                      <span>Rebalance Order</span>
                    </CustomButton>
                    {lec.audioObject ? (
                      <CustomButton
                        variant="ghost"
                        visualSize="xs"
                        onClick={() =>
                          setDeleteLectureTarget({ lecture: lec, audioOnly: true })
                        }
                      >
                        Delete Audio
                      </CustomButton>
                    ) : null}
                    <CustomButton
                      variant="icon"
                      visualSize="xs"
                      aria-label={`Delete lecture ${lec.title}`}
                      onClick={() =>
                        setDeleteLectureTarget({ lecture: lec, audioOnly: false })
                      }
                    >
                      <Icon name="trash" size={14} />
                    </CustomButton>
                  </div>
                </td>
              </tr>
            ))}
          </AdminTable>
        </div>
      ) : null}

      {/* TAB 3: AUDIO STORAGE */}
      {tab === 'audio' ? (
        <div className="flex flex-col gap-4">
          <section
            aria-label="Audio storage summary"
            className="grid grid-cols-2 gap-px overflow-hidden rounded-[10px] sm:grid-cols-4"
            style={{ backgroundColor: 'var(--border-hairline)', border: '1px solid var(--border-hairline)' }}
          >
            {[
              {
                label: 'Stored Objects',
                value: formatNumber(audioData?.summary.totalObjects ?? 0),
              },
              {
                label: 'Total Size',
                value: formatBytes(audioData?.summary.totalBytes ?? 0),
              },
              {
                label: 'Orphan Objects',
                tooltip: 'Stored audio objects not referenced by any active lecture.',
                value: `${formatNumber(audioData?.summary.orphanR2Count ?? 0)} (${formatBytes(audioData?.summary.orphanR2Bytes ?? 0)})`,
              },
              {
                label: 'Missing Media Files',
                tooltip: 'Lectures referencing an audio key whose file is absent from storage.',
                value: formatNumber(audioData?.summary.missingBlobCount ?? 0),
              },
            ].map((item) => (
              <div
                key={item.label}
                className="px-4 py-3.5"
                style={{ backgroundColor: 'var(--bg-card)' }}
              >
                <div
                  className="inline-flex items-center gap-1.5 text-[12px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span>{item.label}</span>
                  {item.tooltip ? (
                    <InfoTooltip label={`About ${item.label}`} content={item.tooltip} />
                  ) : null}
                </div>
                <div className="mt-1 font-mono text-[17px] font-semibold tabular-nums sm:text-[18px]">
                  {item.value}
                </div>
              </div>
            ))}
          </section>

          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="w-full sm:max-w-[300px]">
              <CustomInput
                id="audio-search"
                label="Search audio files"
                hideLabelVisually
                leadingIcon="search"
                placeholder="Search storage key, lecture, or owner..."
                value={audioSearch}
                onChange={(e) => {
                  setAudioSearch(e.target.value);
                  setAudioPage(1);
                }}
              />
            </div>
            <CustomSwitch
              label="Orphan objects only"
              checked={orphansOnly}
              onCheckedChange={(checked) => {
                setOrphansOnly(checked);
                setAudioPage(1);
              }}
            />
          </div>

          <AdminTable
            minWidthClass="min-w-[820px]"
            columns={AUDIO_COLUMNS}
            isEmpty={(audioData?.items ?? []).length === 0}
            emptyMessage="No audio objects match the current filter."
            pagination={audioData?.pagination}
            itemLabel="audio objects"
            onPageChange={setAudioPage}
            mobileCards={(audioData?.items ?? []).map((obj) => (
              <div key={obj.r2Key} className="flex flex-col gap-2.5 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-mono text-[12px] break-all" style={{ color: 'var(--text-primary)' }}>
                      {obj.r2Key}
                    </div>
                    <div className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      {obj.lectureTitle ?? 'Unlinked recording'} · {obj.ownerEmail ?? 'Unknown'}
                    </div>
                  </div>
                  {obj.state === 'orphan_r2' ? (
                    <Badge tone="warning" dot>
                      Orphan
                    </Badge>
                  ) : obj.state === 'missing_blob' ? (
                    <Badge tone="danger" dot>
                      Missing
                    </Badge>
                  ) : (
                    <Badge tone="success" dot>
                      Linked
                    </Badge>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[12px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                    {formatBytes(obj.sizeBytes)}
                  </span>
                  <CustomButton
                    variant="danger-soft"
                    visualSize="xs"
                    onClick={() => setDeleteAudioTarget(obj)}
                  >
                    <Icon name="trash" size={13} />
                    <span>Delete File</span>
                  </CustomButton>
                </div>
              </div>
            ))}
          >
            {(audioData?.items ?? []).map((obj) => (
              <tr
                key={obj.r2Key}
                style={{ borderBottom: '1px solid var(--border-hairline)' }}
              >
                <td className="px-4 py-3.5 font-mono text-[12px] tabular-nums">
                  {obj.r2Key}
                </td>
                <td className="px-3 py-3.5">
                  {obj.lectureTitle ? (
                    <span>{obj.lectureTitle}</span>
                  ) : (
                    <span style={{ color: 'var(--text-muted)' }}>Unlinked recording</span>
                  )}
                </td>
                <td className="px-3 py-3.5" style={{ color: 'var(--text-secondary)' }}>
                  {obj.ownerEmail ?? 'Unknown'}
                </td>
                <td className="px-3 py-3.5 font-mono whitespace-nowrap tabular-nums">
                  {formatBytes(obj.sizeBytes)}
                </td>
                <td className="px-3 py-3.5">
                  {obj.state === 'orphan_r2' ? (
                    <Badge tone="warning" dot>
                      Orphan
                    </Badge>
                  ) : obj.state === 'missing_blob' ? (
                    <Badge tone="danger" dot>
                      Missing
                    </Badge>
                  ) : (
                    <Badge tone="success" dot>
                      Linked
                    </Badge>
                  )}
                </td>
                <td className="px-4 py-3.5 text-right">
                  <CustomButton
                    variant="danger-soft"
                    visualSize="xs"
                    onClick={() => setDeleteAudioTarget(obj)}
                  >
                    <Icon name="trash" size={13} />
                    <span>Delete File</span>
                  </CustomButton>
                </td>
              </tr>
            ))}
          </AdminTable>
        </div>
      ) : null}

      {/* Cascade Delete Course Dialog */}
      <CustomAlertDialog
        open={Boolean(deleteCourseTarget)}
        onCancel={() => setDeleteCourseTarget(null)}
        onConfirm={() => {
          void handleConfirmDeleteCourse();
        }}
        loading={busyAction}
        title="Delete course and all its lectures?"
        description={
          deleteCourseTarget
            ? `Deleting "${deleteCourseTarget.title}" will cascade-remove ${deleteCourseTarget.lectureCount} lectures and ${formatBytes(deleteCourseTarget.audioBytes)} of audio storage.`
            : ''
        }
        confirmLabel="Delete Course"
      />

      {/* Delete Lecture / Audio-Only Dialog */}
      <CustomAlertDialog
        open={Boolean(deleteLectureTarget)}
        onCancel={() => setDeleteLectureTarget(null)}
        onConfirm={() => {
          void handleConfirmDeleteLecture();
        }}
        loading={busyAction}
        title={
          deleteLectureTarget?.audioOnly
            ? 'Remove lecture audio only?'
            : 'Delete lecture and notes?'
        }
        description={
          deleteLectureTarget
            ? deleteLectureTarget.audioOnly
              ? `Keep written notes for "${deleteLectureTarget.lecture.title}" while permanently removing its audio file (${formatBytes(deleteLectureTarget.lecture.audioObject?.sizeBytes ?? 0)}).`
              : `Permanently delete "${deleteLectureTarget.lecture.title}", all ${deleteLectureTarget.lecture.blockCount} blocks, and any attached audio.`
            : ''
        }
        confirmLabel={deleteLectureTarget?.audioOnly ? 'Remove Audio' : 'Delete Lecture'}
      />

      {/* Delete Individual Audio Object */}
      <CustomAlertDialog
        open={Boolean(deleteAudioTarget)}
        onCancel={() => setDeleteAudioTarget(null)}
        onConfirm={() => {
          void handleConfirmDeleteAudio();
        }}
        loading={busyAction}
        title="Delete audio object?"
        description={
          deleteAudioTarget
            ? `Permanently delete ${deleteAudioTarget.r2Key} (${formatBytes(deleteAudioTarget.sizeBytes)}) from cloud storage.`
            : ''
        }
        confirmLabel="Delete File"
      />

      {/* Dry-Run Orphan Scan & Cleanup Modal */}
      <CustomDialog
        open={cleanupOpen}
        onClose={() => setCleanupOpen(false)}
        title="Orphan Audio Scan & Cleanup"
        footer={
          <>
            <CustomButton variant="outline" onClick={() => setCleanupOpen(false)}>
              Close
            </CustomButton>
            <CustomButton
              variant="danger"
              disabled={!orphanPreview || orphanPreview.matchedKeys.length === 0}
              loading={executingCleanup}
              onClick={() => {
                void handleExecuteOrphanCleanup();
              }}
            >
              Delete {orphanPreview?.matchedKeys.length ?? 0} Orphan Files
            </CustomButton>
          </>
        }
      >
        {scanningOrphans ? (
          <div className="py-8 text-center text-[13.5px]" style={{ color: 'var(--text-secondary)' }}>
            Scanning storage objects against active lectures...
          </div>
        ) : orphanPreview ? (
          <div className="flex flex-col gap-4">
            <div
              className="grid grid-cols-3 gap-3 rounded-[8px] p-3.5 text-[12.5px]"
              style={{
                backgroundColor: 'var(--bg-sidebar)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <div>
                <div style={{ color: 'var(--text-secondary)' }}>Objects Scanned</div>
                <div className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums">
                  {orphanPreview.scannedCount}
                </div>
              </div>
              <div>
                <div style={{ color: 'var(--text-secondary)' }}>Orphans Found</div>
                <div className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums">
                  {orphanPreview.matchedKeys.length}
                </div>
              </div>
              <div>
                <div style={{ color: 'var(--text-secondary)' }}>Reclaimable</div>
                <div className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums">
                  {formatBytes(orphanPreview.freedBytes)}
                </div>
              </div>
            </div>

            {orphanPreview.matchedKeys.length === 0 ? (
              <div
                className="rounded-[8px] p-4 text-[13px]"
                style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success-text)' }}
              >
                No orphan audio files were found. Storage is clean.
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <div className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  Matched files to remove:
                </div>
                <div
                  className="kl-scroll-subtle max-h-[220px] overflow-y-auto rounded-[8px] p-2.5 font-mono text-[12px] break-all"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  {orphanPreview.matchedKeys.map((key) => (
                    <div key={key} className="py-1">
                      {key}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : null}
      </CustomDialog>
    </div>
  );
}
