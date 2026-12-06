import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  NativeBridge,
  type ApplyPatchOpsPayload,
  type Course,
  type SearchHit,
} from '../bridge-client';
import type { QaCitation } from '../bridge-client/transport';
import { formatTimestampMs, LivingEditor, type EditorMode } from '../living-editor';
import { useVisualViewportHeight } from '../shared/useVisualViewportHeight';
import { CustomDialog, SegmentedControl } from '../ui-primitives';
import { AudioPlayerBar } from './AudioPlayerBar';
import { ConfirmDialogs, type ConfirmDialogKind } from './ConfirmDialogs';
import { CourseDialog } from './CourseDialog';
import { CourseSidebar } from './CourseSidebar';
import { DesktopStudioRail } from './DesktopStudioRail';
import { EmptyWorkspaceState } from './EmptyWorkspaceState';
import { FileSummaryDialog } from './FileSummaryDialog';
import { LectureAssistantPanel } from './LectureAssistantPanel';
import { LectureHeader } from './LectureHeader';
import { MobileFloatingDock } from './MobileFloatingDock';
import { MobileStudioControlsSheet } from './MobileStudioControlsSheet';
import { RefinementStatusBanner } from './RefinementStatusBanner';
import { SettingsDialog } from './SettingsDialog';
import { SetupAndAlertBanners } from './SetupAndAlertBanners';
import { TopCourseStrip } from './TopCourseStrip';
import { TranscriptStrip } from './TranscriptStrip';
import { useStudioPreferences } from './useStudioPreferences';

export type WorkspaceShellProps = Readonly<{
  bridge: NativeBridge;
}>;

function useMediaMinWidth(minWidthPx: number, ssrFallback: boolean): boolean {
  const query = `(min-width: ${minWidthPx}px)`;
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return ssrFallback;
    }
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(query);
    setMatches(mql.matches);
    const handler = (event: MediaQueryListEvent) => setMatches(event.matches);
    mql.addEventListener?.('change', handler);
    return () => mql.removeEventListener?.('change', handler);
  }, [query]);

  return matches;
}

export function WorkspaceShell({ bridge }: WorkspaceShellProps) {
  const state = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot);
  const { preferences, savePreferences } = useStudioPreferences();
  useVisualViewportHeight();

  const isWide = useMediaMinWidth(960, true);
  const isDesktop = useMediaMinWidth(1280, false);
  const isCompact = !isWide;

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(false);
  const [studioControlsOpen, setStudioControlsOpen] = useState<boolean>(false);
  const [editorMode, setEditorMode] = useState<EditorMode>('live');
  const [courseDialogOpen, setCourseDialogOpen] = useState(false);
  const [editingCourse, setEditingCourse] = useState<Course | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [fileSummaryLecture, setFileSummaryLecture] = useState<{ id: string; title: string } | null>(null);
  const [askDialogOpen, setAskDialogOpen] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogKind>(null);
  const [batteryDismissed, setBatteryDismissed] = useState(false);
  const [scrollProgress, setScrollProgress] = useState(0);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [patchQueue, setPatchQueue] = useState<ApplyPatchOpsPayload[]>([]);
  const [highlightedBlockId, setHighlightedBlockId] = useState<string | null>(null);
  const [editorBlocksState, setEditorBlocksState] = useState<{
    lectureId: string | null;
    hasBlocks: boolean;
  }>({ lectureId: null, hasBlocks: false });

  const shellRootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    bridge.start();
    const unsubPatch = bridge.subscribePatches((patch) => {
      setPatchQueue((prev) => [...prev, patch]);
    });
    return () => {
      unsubPatch();
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, [bridge]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', state.theme);
  }, [state.theme]);

  useEffect(() => {
    if (!isCompact) {
      setSidebarOpen(false);
      setStudioControlsOpen(false);
    }
  }, [isCompact]);

  useEffect(() => {
    if (isDesktop || !state.activeLectureId) {
      setAskDialogOpen(false);
    }
  }, [isDesktop, state.activeLectureId]);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (state.audioStatus.captureState !== 'IDLE' && editorMode !== 'live') {
      setEditorMode('live');
    }
  }, [state.audioStatus.captureState, editorMode]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        (event.key.toLowerCase() === 'k' || event.key.toLowerCase() === 'f')
      ) {
        event.preventDefault();
        if (isCompact) {
          setSidebarOpen(true);
        }
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
        });
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isCompact]);

  // Track subtle reading progress bar on .vn-canvas-scroll
  useEffect(() => {
    setScrollProgress(0);
    const rootEl = shellRootRef.current;
    if (!rootEl) return;
    const scroller = rootEl.querySelector<HTMLElement>('.vn-canvas-scroll');
    if (!scroller) return;

    const updateProgress = () => {
      const max = scroller.scrollHeight - scroller.clientHeight;
      const ratio = max > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / max)) : 0;
      setScrollProgress(ratio);
    };
    updateProgress();
    scroller.addEventListener('scroll', updateProgress, { passive: true });
    return () => scroller.removeEventListener('scroll', updateProgress);
  }, [state.activeLectureId, state.blocks.length]);

  // Left-edge swipe gesture on compact mobile viewport
  useEffect(() => {
    if (!isCompact) return;
    let startX = 0;
    let startY = 0;
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch) return;
      startX = touch.clientX;
      startY = touch.clientY;
    };
    const onTouchEnd = (event: TouchEvent) => {
      const touch = event.changedTouches[0];
      if (!touch) return;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (startX < 28 && dx > 52 && Math.abs(dy) < 40) {
        setSidebarOpen(true);
      } else if (sidebarOpen && dx < -52 && Math.abs(dy) < 40) {
        setSidebarOpen(false);
      }
    };
    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    return () => {
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchend', onTouchEnd);
    };
  }, [isCompact, sidebarOpen]);

  const activeCourse = useMemo(
    () => state.courses.find((c) => c.id === state.activeCourseId) ?? null,
    [state.courses, state.activeCourseId],
  );

  const activeLecture = useMemo(
    () => state.lectures.find((l) => l.id === state.activeLectureId) ?? null,
    [state.lectures, state.activeLectureId],
  );

  const courseLectures = useMemo(
    () => state.lectures.filter((l) => l.courseId === state.activeCourseId),
    [state.lectures, state.activeCourseId],
  );

  const handleAskQuestion = useCallback(
    async (lectureId: string, question: string) => {
      const turns = await bridge.askLectureQuestion(lectureId, question);
      if (turns.at(-1)?.appliedEdit) {
        setPatchQueue([]);
        setEditorMode('live');
      }
      return turns;
    },
    [bridge],
  );

  const handleUndoQaEdit = useCallback(
    (lectureId: string, actionId: string) => {
      const ok = bridge.undoLectureQaEdit(lectureId, actionId);
      if (ok) {
        setPatchQueue([]);
        setEditorMode('live');
      }
      return ok;
    },
    [bridge],
  );

  const handleStartLecture = useCallback(
    (courseId: string) => {
      if (isCompact) {
        setSidebarOpen(false);
      }
      setEditorMode('live');
      bridge.startLecture(courseId);
    },
    [bridge, isCompact],
  );

  const handleSelectHeading = useCallback((blockId: string) => {
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setHighlightedBlockId(blockId);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedBlockId((curr) => (curr === blockId ? null : curr));
    }, 1500);
  }, []);

  const handleSelectSearchHit = useCallback(
    (hit: SearchHit) => {
      bridge.selectLecture(hit.lectureId);
      handleSelectHeading(hit.blockId);
    },
    [bridge, handleSelectHeading],
  );

  const handleSelectCitation = useCallback(
    (citation: QaCitation) => {
      if (citation.blockId) {
        handleSelectHeading(citation.blockId);
      }
      if (
        state.activeLectureId &&
        typeof citation.audioStartMs === 'number' &&
        state.audioStatus.captureState === 'IDLE'
      ) {
        bridge.seekAudio(state.activeLectureId, citation.audioStartMs);
      }
      if (askDialogOpen) {
        setAskDialogOpen(false);
      }
    },
    [askDialogOpen, bridge, handleSelectHeading, state.activeLectureId, state.audioStatus.captureState],
  );

  const handleSaveAnchor = useCallback(
    (lectureId: string, blockId: string | null) => {
      bridge.saveAnchor(lectureId, blockId);
    },
    [bridge],
  );

  const handleAnchorRestored = useCallback(() => {
    bridge.clearRestoreAnchor();
  }, [bridge]);

  const handlePatchConsumed = useCallback((revision: number) => {
    setPatchQueue((prev) => prev.filter((p) => p.revision !== revision));
  }, []);

  const handleVisualBlocksChange = useCallback((lectureId: string | null, hasBlocks: boolean) => {
    setEditorBlocksState((prev) => {
      if (prev.lectureId === lectureId && prev.hasBlocks === hasBlocks) {
        return prev;
      }
      return { lectureId, hasBlocks };
    });
  }, []);

  const handleCloseCourseDialog = useCallback(() => {
    setCourseDialogOpen(false);
    setEditingCourse(null);
  }, []);

  const handleCloseSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  const handleCloseConfirm = useCallback(() => {
    setConfirmDialog(null);
  }, []);

  const isCapturing = state.audioStatus.captureState !== 'IDLE';
  const supportsMeetingAudio = bridge.supportsMeetingAudio();
  const openFileSummary = activeLecture && bridge.supportsFileImport()
    ? () => setFileSummaryLecture(activeLecture)
    : undefined;
  const supportsLectureQa = bridge.supportsLectureQa();
  const activePatchQueue = useMemo(
    () => patchQueue.filter((p) => p.lectureId === state.activeLectureId),
    [patchQueue, state.activeLectureId],
  );
  const editorHasVisualBlocks =
    editorBlocksState.lectureId === state.activeLectureId && editorBlocksState.hasBlocks;
  const showListeningEmpty =
    isCapturing &&
    state.blocks.length === 0 &&
    activePatchQueue.length === 0 &&
    !editorHasVisualBlocks;
  const showPlayer = state.playback.lectureId !== null;
  const activePlaybackMs =
    showPlayer && state.playback.lectureId === state.activeLectureId
      ? state.playback.positionMs
      : null;

  return (
    <div
      ref={shellRootRef}
      className="flex w-full flex-col overflow-hidden"
      style={{
        height: 'var(--vn-viewport-height, 100dvh)',
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
        paddingLeft: 'env(safe-area-inset-left)',
        paddingRight: 'env(safe-area-inset-right)',
      }}
    >
      {/* Subtle Left-Edge Swipe Gesture Hint on Mobile */}
      {isCompact && !sidebarOpen ? (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed left-0 top-1/2 h-11 w-1 -translate-y-1/2 rounded-r"
          style={{
            zIndex: 'var(--z-sticky)',
            backgroundColor: 'var(--border-hairline)',
            opacity: 0.75,
          }}
        />
      ) : null}

      {!isCompact ? (
        <TopCourseStrip
          courses={state.courses}
          activeCourseId={state.activeCourseId}
          lectures={state.lectures}
          activeLectureId={state.activeLectureId}
          theme={state.theme}
          searchQuery={state.searchQuery}
          searchHits={state.searchHits}
          searchInputRef={searchInputRef}
          onOpenSettings={() => setSettingsOpen(true)}
          onToggleTheme={() => bridge.setTheme(state.theme === 'light' ? 'dark' : 'light')}
          onNewCourse={() => {
            setEditingCourse(null);
            setCourseDialogOpen(true);
          }}
          onEditCourse={(course) => {
            setEditingCourse(course);
            setCourseDialogOpen(true);
          }}
          onDeleteCourse={(course) =>
            setConfirmDialog({ type: 'delete-course', courseId: course.id, title: course.title })
          }
          onSelectCourse={(courseId) => bridge.selectCourse(courseId)}
          onSelectLecture={(lectureId) => {
            setEditorMode('live');
            bridge.selectLecture(lectureId);
          }}
          onDeleteLecture={(lecture) =>
            setConfirmDialog({ type: 'delete-lecture', lectureId: lecture.id, title: lecture.title })
          }
          onSearchChange={(q) => bridge.search(q)}
          onSelectSearchHit={handleSelectSearchHit}
        />
      ) : (
        <CourseSidebar
          open={sidebarOpen}
          isCompact={true}
          courses={state.courses}
          activeCourseId={state.activeCourseId}
          lectures={state.lectures}
          activeLectureId={state.activeLectureId}
          blocks={state.blocks}
          theme={state.theme}
          searchQuery={state.searchQuery}
          searchHits={state.searchHits}
          searchInputRef={searchInputRef}
          onClose={() => setSidebarOpen(false)}
          onOpenSettings={() => {
            setSidebarOpen(false);
            setSettingsOpen(true);
          }}
          onToggleTheme={() => bridge.setTheme(state.theme === 'light' ? 'dark' : 'light')}
          onNewCourse={() => {
            setSidebarOpen(false);
            setEditingCourse(null);
            setCourseDialogOpen(true);
          }}
          onEditCourse={(course) => {
            setSidebarOpen(false);
            setEditingCourse(course);
            setCourseDialogOpen(true);
          }}
          onDeleteCourse={(course) =>
            setConfirmDialog({ type: 'delete-course', courseId: course.id, title: course.title })
          }
          onSelectCourse={(courseId) => bridge.selectCourse(courseId)}
          onSelectLecture={(lectureId) => {
            setEditorMode('live');
            bridge.selectLecture(lectureId);
          }}
          onDeleteLecture={(lecture) =>
            setConfirmDialog({ type: 'delete-lecture', lectureId: lecture.id, title: lecture.title })
          }
          onSelectHeading={handleSelectHeading}
          onSearchChange={(q) => bridge.search(q)}
          onSelectSearchHit={handleSelectSearchHit}
        />
      )}

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <LectureHeader
            isCompact={isCompact}
            isDesktop={isDesktop}
            theme={state.theme}
            activeCourse={activeCourse}
            activeLecture={activeLecture}
            audioStatus={state.audioStatus}
            isOnline={isOnline}
            editorMode={editorMode}
            exportResult={state.exportResult}
            scrollProgress={scrollProgress}
            supportsMeetingAudio={supportsMeetingAudio}
            captureMode={state.captureMode}
            supportsLectureQa={supportsLectureQa}
            refinementStatus={state.refinementStatus}
            onOpenSidebar={() => setSidebarOpen(true)}
            onOpenStudioControls={() => setStudioControlsOpen(true)}
            onToggleTheme={() => bridge.setTheme(state.theme === 'light' ? 'dark' : 'light')}
            onStartLecture={handleStartLecture}
            onPauseLecture={(lectureId) => bridge.pauseLecture(lectureId)}
            onResumeLecture={(lectureId) => bridge.resumeLecture(lectureId)}
            onRequestStopLecture={(lectureId, requiresConfirm) => {
              if (requiresConfirm) {
                setConfirmDialog({ type: 'end-lecture', lectureId });
              } else {
                bridge.stopLecture(lectureId);
              }
            }}
            onChangeEditorMode={setEditorMode}
            onChangeCaptureMode={(mode) => bridge.setCaptureMode(mode)}
            onOpenAsk={() => setAskDialogOpen(true)}
            onExport={(lectureId, mode) => bridge.exportMarkdown(lectureId, mode)}
            onOpenFileSummary={openFileSummary}
            onClearExportResult={() => bridge.clearExportResult()}
          />

          <SetupAndAlertBanners
            permissions={state.permissions}
            audioStatus={state.audioStatus}
            batteryDismissed={batteryDismissed}
            onDismissBattery={() => setBatteryDismissed(true)}
            onRequestPermission={(kind) => bridge.requestPermissions(kind)}
            onResumeLecture={(lectureId) => bridge.resumeLecture(lectureId)}
          />

          <RefinementStatusBanner
            status={state.refinementStatus}
            activeLectureId={state.activeLectureId}
          />

          <main className="flex min-h-0 flex-1 flex-col">
            {state.courses.length === 0 ? (
              <EmptyWorkspaceState
                variant="no-courses"
                onNewCourse={() => {
                  setEditingCourse(null);
                  setCourseDialogOpen(true);
                }}
              />
            ) : !activeLecture ? (
              <EmptyWorkspaceState
                variant="no-lecture"
                onStartLecture={
                  activeCourse ? () => handleStartLecture(activeCourse.id) : undefined
                }
              />
            ) : (
              <>
                {isCompact && !showListeningEmpty ? (
                  <div
                    data-testid="mobile-lecture-meta"
                    className="mx-auto flex w-full max-w-[72ch] shrink-0 flex-wrap items-center justify-between gap-2 px-5 pt-3 pb-1"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {activeCourse ? (
                        <span
                          className="inline-flex max-w-[180px] items-center gap-1.5 truncate rounded-full px-2.5 py-0.5 text-[11.5px] font-medium"
                          style={{
                            backgroundColor: 'var(--bg-subtle)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <span
                            aria-hidden="true"
                            className="size-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: activeCourse.colorHex }}
                          />
                          <span className="truncate">{activeCourse.title}</span>
                        </span>
                      ) : null}
                      <span
                        className="shrink-0 font-mono text-[11.5px] tabular-nums"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {formatTimestampMs(activeLecture.durationMs)} duration
                      </span>
                    </div>

                    {!isCapturing && activeLecture.status === 'COMPLETED' ? (
                      <SegmentedControl<'read' | 'edit'>
                        ariaLabel="Note mode"
                        value={editorMode === 'edit' ? 'edit' : 'read'}
                        onChange={(val) => setEditorMode(val === 'edit' ? 'edit' : 'live')}
                        options={[
                          { value: 'read', label: 'Read' },
                          { value: 'edit', label: 'Edit' },
                        ]}
                      />
                    ) : null}
                  </div>
                ) : null}

                {showListeningEmpty ? (
                  <EmptyWorkspaceState
                    variant="listening-empty"
                    theme={state.theme}
                    rmsDb={state.audioStatus.rmsDb}
                    isRecordingActive={
                      state.audioStatus.captureState === 'RECORDING' &&
                      !state.audioStatus.isSilenced
                    }
                  />
                ) : null}

                <div
                  className={showListeningEmpty ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}
                  aria-hidden={showListeningEmpty ? 'true' : undefined}
                >
                  <LivingEditor
                    lectureId={state.activeLectureId}
                    revision={state.revision}
                    hydrateGeneration={state.hydrateGeneration}
                    blocks={state.blocks}
                    pendingPatch={patchQueue[0] ?? null}
                    mode={editorMode}
                    theme={state.theme}
                    activePlaybackMs={activePlaybackMs}
                    highlightedBlockId={highlightedBlockId}
                    restoreAnchorBlockId={state.restoreAnchorBlockId}
                    onAnchorRestored={handleAnchorRestored}
                    onSeekAudio={(lectureId, ms) => bridge.seekAudio(lectureId, ms)}
                    onEditBlock={(input) => bridge.editBlock(input)}
                    onLockBlock={(lectureId, blockId) =>
                      bridge.markBlockLocallyLocked(lectureId, blockId)
                    }
                    onSaveAnchor={handleSaveAnchor}
                    onPatchConsumed={handlePatchConsumed}
                    onVisualBlocksChange={handleVisualBlocksChange}
                  />
                </div>
              </>
            )}
          </main>

          <TranscriptStrip
            visible={isCapturing && !showPlayer}
            text={state.liveTranscript}
            active={state.audioStatus.captureState === 'RECORDING' && !state.audioStatus.isSilenced}
            rmsDb={state.audioStatus.rmsDb}
            theme={state.theme}
          />

          {showPlayer ? (
            <AudioPlayerBar
              playback={state.playback}
              theme={state.theme}
              onTogglePlayPause={(lectureId) => bridge.togglePlayPause(lectureId)}
              onSeek={(lectureId, ms) => bridge.seekAudio(lectureId, ms)}
              onChangeSpeed={(speed) => bridge.setPlaybackSpeed(speed)}
              onClose={() => bridge.togglePlayPause(null)}
            />
          ) : null}

          {isCompact && activeLecture ? (
            <MobileFloatingDock
              activeCourse={activeCourse}
              activeLecture={activeLecture}
              audioStatus={state.audioStatus}
              exportResult={state.exportResult}
              supportsLectureQa={supportsLectureQa}
              onOpenOutline={() => setSidebarOpen(true)}
              onOpenAsk={() => setAskDialogOpen(true)}
              onStartLecture={handleStartLecture}
              onPauseLecture={(lectureId) => bridge.pauseLecture(lectureId)}
              onResumeLecture={(lectureId) => bridge.resumeLecture(lectureId)}
              onRequestStopLecture={(lectureId, requiresConfirm) => {
                if (requiresConfirm) {
                  setConfirmDialog({ type: 'end-lecture', lectureId });
                } else {
                  bridge.stopLecture(lectureId);
                }
              }}
              onExport={(lectureId, mode) => bridge.exportMarkdown(lectureId, mode)}
              onOpenFileSummary={openFileSummary}
            />
          ) : null}
        </div>

        {isDesktop && activeLecture ? (
          <DesktopStudioRail
            theme={state.theme}
            activeLecture={activeLecture}
            courseLectures={courseLectures}
            blocks={state.blocks}
            audioStatus={state.audioStatus}
            playback={state.playback}
            liveTranscript={state.liveTranscript}
            highlightedBlockId={highlightedBlockId}
            onSelectHeading={handleSelectHeading}
            onSelectLecture={(lectureId) => {
              setEditorMode('live');
              bridge.selectLecture(lectureId);
            }}
            onDeleteLecture={(lecture) =>
              setConfirmDialog({
                type: 'delete-lecture',
                lectureId: lecture.id,
                title: lecture.title,
              })
            }
            onPolishLecture={
              bridge.canRefineNotes()
                ? (lectureId) => bridge.polishLecture(lectureId)
                : undefined
            }
            onRebuildFromAudio={
              bridge.canRefineNotes()
                ? (lectureId) => bridge.rebuildLectureFromAudio(lectureId)
                : undefined
            }
            captureMode={state.captureMode}
            studioPreferences={preferences}
            onSaveStudioPreferences={savePreferences}
            refinementStatus={state.refinementStatus}
            qaTurns={state.qaTurns}
            onAskQuestion={supportsLectureQa ? handleAskQuestion : undefined}
            onUndoQaEdit={supportsLectureQa ? handleUndoQaEdit : undefined}
            onClearQa={
              supportsLectureQa ? (lectureId) => bridge.clearLectureQa(lectureId) : undefined
            }
            onSelectCitation={handleSelectCitation}
          />
        ) : null}
      </div>

      <MobileStudioControlsSheet
        open={studioControlsOpen && isCompact}
        theme={state.theme}
        activeCourse={activeCourse}
        activeLecture={activeLecture}
        isCapturing={isCapturing}
        editorMode={editorMode}
        supportsMeetingAudio={supportsMeetingAudio}
        captureMode={state.captureMode}
        studioPreferences={preferences}
        onSaveStudioPreferences={savePreferences}
        onClose={() => setStudioControlsOpen(false)}
        onChangeEditorMode={setEditorMode}
        onChangeCaptureMode={(mode) => bridge.setCaptureMode(mode)}
        onSetTheme={(theme) => bridge.setTheme(theme)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <CustomDialog
        open={askDialogOpen && !isDesktop && activeLecture !== null && supportsLectureQa}
        onClose={() => setAskDialogOpen(false)}
        title="Ask about this session"
        description="Answers use your current notes and live speech."
        maxWidthClass="max-w-[560px]"
      >
        {activeLecture ? (
          <LectureAssistantPanel
            lectureId={activeLecture.id}
            isCapturing={isCapturing}
            turns={state.qaTurns}
            onAskQuestion={handleAskQuestion}
            onUndoEdit={handleUndoQaEdit}
            onClearChat={(lectureId) => bridge.clearLectureQa(lectureId)}
            onSelectCitation={handleSelectCitation}
            className="max-h-[calc(var(--vn-viewport-height,100dvh)*0.65)]"
          />
        ) : null}
      </CustomDialog>

      <CourseDialog
        open={courseDialogOpen}
        editingCourse={editingCourse}
        onClose={handleCloseCourseDialog}
        onSave={(input) => bridge.saveCourse(input)}
      />

      {fileSummaryLecture ? (
        <FileSummaryDialog
          bridge={bridge}
          lecture={fileSummaryLecture}
          onClose={() => setFileSummaryLecture(null)}
        />
      ) : null}

      <SettingsDialog
        open={settingsOpen}
        settings={state.settings}
        theme={state.theme}
        permissions={state.permissions}
        studioPreferences={preferences}
        testConnectionResult={state.testConnectionResult}
        onClose={handleCloseSettings}
        onSave={(settings) => bridge.saveSettings(settings)}
        onSaveStudioPreferences={savePreferences}
        onTestConnection={(settings) => bridge.testConnection(settings)}
        onSetTheme={(theme) => bridge.setTheme(theme)}
        onRequestPermission={(kind) => bridge.requestPermissions(kind)}
      />

      <ConfirmDialogs
        dialog={confirmDialog}
        onCancel={handleCloseConfirm}
        onConfirmEndLecture={(lectureId) => {
          setConfirmDialog(null);
          bridge.stopLecture(lectureId);
        }}
        onConfirmDeleteLecture={(lectureId) => {
          setConfirmDialog(null);
          bridge.deleteLecture(lectureId);
        }}
        onConfirmDeleteCourse={(courseId) => {
          setConfirmDialog(null);
          bridge.deleteCourse(courseId);
        }}
      />
    </div>
  );
}
