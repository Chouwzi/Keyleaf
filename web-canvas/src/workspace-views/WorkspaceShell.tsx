import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  createDefaultHostRuntime,
  createHostRuntimeFromLegacyBridge,
  HostRuntimeProvider,
  NativeBridge,
  useCaptureFacet,
  useCaptureTelemetry,
  useDocumentFacet,
  useHostCapabilities,
  useHostRuntime,
  useOptionalHostRuntime,
  usePlaybackFacet,
  useVaultFacet,
  type AppSettings,
  type AppTheme,
  type AudioStatusPayload,
  type Course,
  type EndpointConfigPatch,
  type ExportMode,
  type ExportResultPayload,
  type HostRuntime,
  type IntentReply,
  type QaCitation,
  type QaTurn,
  type RefinementStatus,
  type SearchHit,
  type TestConnectionResultPayload,
  type VaultProjection,
  type WriteOnlySecrets,
} from '../bridge-client';
import {
  clearSavedAnchor,
  readSavedAnchor,
  writeSavedAnchor,
  type SavedAnchor,
} from '../bridge-client/anchorStorage';
import { formatTimestampMs, LivingEditor, type EditorMode } from '../living-editor';
import { useVisualViewportHeight } from '../shared/useVisualViewportHeight';
import { CustomDialog, SegmentedControl } from '../ui-primitives';
import { AudioPlayerBar } from './AudioPlayerBar';
import { ConfirmDialogs, type ConfirmDialogKind } from './ConfirmDialogs';
import { CourseDialog } from './CourseDialog';
import { CourseSidebar } from './CourseSidebar';
import { DesktopStudioRail } from './DesktopStudioRail';
import { EmptyWorkspaceState } from './EmptyWorkspaceState';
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
  bridge?: NativeBridge;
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

function isTestConnectionResultData(data: unknown): data is TestConnectionResultPayload {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const record = data as Record<string, unknown>;
  return (
    typeof record.ok === 'boolean' &&
    typeof record.latencyMs === 'number' &&
    typeof record.model === 'string'
  );
}

function isExportResultData(data: unknown): data is ExportResultPayload {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const record = data as Record<string, unknown>;
  return (
    typeof record.ok === 'boolean' &&
    (record.mode === 'clipboard' || record.mode === 'file') &&
    typeof record.message === 'string'
  );
}

function buildRedactedSettingsForDialog(vault: VaultProjection): AppSettings {
  return {
    baseUrl: vault.endpoint.baseUrl,
    apiKey: '',
    liveModel: vault.endpoint.liveModel,
    consolidatorModel: vault.endpoint.consolidatorModel,
    cfAccessClientId: vault.endpoint.cfAccessClientId,
    cfAccessClientSecret: '',
    theme: vault.theme,
    hasApiKey: vault.hasApiKey,
    hasCfAccess: vault.hasCfAccess,
    vaultStatus: vault.vaultStatus,
    preferences: { ...vault.preferences },
  };
}

function mapAppSettingsToVaultUpdate(next: AppSettings): {
  config: EndpointConfigPatch;
  writeOnlySecrets: WriteOnlySecrets | undefined;
} {
  const config: EndpointConfigPatch = {
    baseUrl: next.baseUrl,
    liveModel: next.liveModel,
    consolidatorModel: next.consolidatorModel,
    cfAccessClientId: next.cfAccessClientId,
  };
  const secrets: WriteOnlySecrets = {};
  let hasSecretChange = false;

  if (next.clearApiKey) {
    secrets.apiKey = null;
    hasSecretChange = true;
  } else if (next.apiKey.trim().length > 0) {
    secrets.apiKey = next.apiKey;
    hasSecretChange = true;
  }

  if (next.clearCfAccessSecret) {
    secrets.cfAccessClientSecret = null;
    hasSecretChange = true;
  } else if (next.cfAccessClientSecret.trim().length > 0) {
    secrets.cfAccessClientSecret = next.cfAccessClientSecret;
    hasSecretChange = true;
  }

  return {
    config,
    writeOnlySecrets: hasSecretChange ? secrets : undefined,
  };
}

function toDisplayRefinementStatus(status: RefinementStatus): RefinementStatus {
  const normalizedProgress =
    status.progress > 0 && status.progress <= 1
      ? Math.round(status.progress * 100)
      : Math.round(status.progress);
  return {
    ...status,
    progress: Math.max(0, Math.min(100, normalizedProgress)),
  };
}

function ListeningEmptySlot({
  theme,
  isRecordingActive,
}: Readonly<{ theme: AppTheme; isRecordingActive: boolean }>) {
  const captureTelemetry = useCaptureTelemetry();
  return (
    <EmptyWorkspaceState
      variant="listening-empty"
      theme={theme}
      rmsDb={captureTelemetry?.rmsDb ?? -54}
      isRecordingActive={isRecordingActive}
    />
  );
}

function WorkspaceShellInner() {
  const runtime = useHostRuntime();
  const doc = useDocumentFacet();
  const capture = useCaptureFacet();
  const playback = usePlaybackFacet();
  const vault = useVaultFacet();
  const capabilities = useHostCapabilities();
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
  const [askDialogOpen, setAskDialogOpen] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogKind>(null);
  const [batteryDismissed, setBatteryDismissed] = useState(false);
  const [scrollProgress, setScrollProgress] = useState(0);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [highlightedBlockId, setHighlightedBlockId] = useState<string | null>(null);
  const [restoreAnchorBlockId, setRestoreAnchorBlockId] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<ExportResultPayload | null>(null);
  const [testConnectionResult, setTestConnectionResult] =
    useState<TestConnectionResultPayload | null>(null);
  const [editorBlocksState, setEditorBlocksState] = useState<{
    lectureId: string | null;
    hasBlocks: boolean;
  }>({ lectureId: null, hasBlocks: false });

  const shellRootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingAnchorLectureRef = useRef<string | null>(null);
  const pendingRestoreAnchorRef = useRef<SavedAnchor | null>(null);

  const cancelPendingAnchor = useCallback((lectureId?: string) => {
    if (!anchorTimerRef.current) return;
    if (lectureId !== undefined && pendingAnchorLectureRef.current !== lectureId) return;
    clearTimeout(anchorTimerRef.current);
    anchorTimerRef.current = null;
    pendingAnchorLectureRef.current = null;
  }, []);

  useEffect(() => {
    const savedAnchor = readSavedAnchor();
    pendingRestoreAnchorRef.current = savedAnchor;
    runtime.start(savedAnchor?.blockId ?? null);

    const unsubReply = runtime.observeIntentReply((reply: IntentReply) => {
      if (reply.ok && isTestConnectionResultData(reply.data)) {
        setTestConnectionResult(reply.data);
      } else if (reply.ok && isExportResultData(reply.data)) {
        setExportResult(reply.data);
      }
    });

    return () => {
      unsubReply();
      cancelPendingAnchor();
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, [runtime, cancelPendingAnchor]);

  useEffect(() => {
    if (!doc.hydrated) return;
    const pending = pendingRestoreAnchorRef.current;
    if (!pending) return;

    if (doc.state.activeLectureId !== null) {
      const matchesLecture =
        pending.lectureId.length === 0 || pending.lectureId === doc.state.activeLectureId;
      if (matchesLecture && doc.state.blocks.some((b) => b.id === pending.blockId)) {
        setRestoreAnchorBlockId(pending.blockId);
      }
      pendingRestoreAnchorRef.current = null;
    } else {
      cancelPendingAnchor();
      pendingRestoreAnchorRef.current = null;
      clearSavedAnchor();
    }
  }, [doc.hydrated, doc.generation, doc.state.activeLectureId, doc.state.blocks, cancelPendingAnchor]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', vault.state.theme);
  }, [vault.state.theme]);

  useEffect(() => {
    if (!isCompact) {
      setSidebarOpen(false);
      setStudioControlsOpen(false);
    }
  }, [isCompact]);

  useEffect(() => {
    if (isDesktop || !doc.state.activeLectureId) {
      setAskDialogOpen(false);
    }
  }, [isDesktop, doc.state.activeLectureId]);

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
    if (capture.state.captureState !== 'IDLE' && editorMode !== 'live') {
      setEditorMode('live');
    }
  }, [capture.state.captureState, editorMode]);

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
  }, [doc.state.activeLectureId, doc.state.blocks.length]);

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
    () => doc.state.courses.find((c) => c.id === doc.state.activeCourseId) ?? null,
    [doc.state.courses, doc.state.activeCourseId],
  );

  const activeLecture = useMemo(
    () => doc.state.lectures.find((l) => l.id === doc.state.activeLectureId) ?? null,
    [doc.state.lectures, doc.state.activeLectureId],
  );

  const courseLectures = useMemo(
    () => doc.state.lectures.filter((l) => l.courseId === doc.state.activeCourseId),
    [doc.state.lectures, doc.state.activeCourseId],
  );

  const redactedSettings = useMemo(
    () => buildRedactedSettingsForDialog(vault.state),
    [vault.state],
  );

  const displayRefinement = useMemo(
    () => toDisplayRefinementStatus(doc.state.refinement),
    [doc.state.refinement],
  );

  const activeCaptureSource = useMemo(
    () => capture.state.captureSources.find((s) => s.id === capture.state.activeSourceId) ?? null,
    [capture.state.captureSources, capture.state.activeSourceId],
  );

  const handleAskQuestion = useCallback(
    async (lectureId: string, question: string): Promise<QaTurn[]> => {
      const reply = await doc.runAssistant({ action: 'ask', lectureId, question });
      if (!reply.ok) {
        throw new Error(
          reply.error?.userMessage ?? 'Session questions are not available right now.',
        );
      }
      const data = reply.data as { qaTurns?: QaTurn[] } | undefined;
      const turns = Array.isArray(data?.qaTurns) ? data.qaTurns : runtime.read().document.qaTurns;
      if (turns.at(-1)?.appliedEdit) {
        setEditorMode('live');
      }
      return turns;
    },
    [doc, runtime],
  );

  const handleUndoQaEdit = useCallback(
    (lectureId: string, actionId: string): boolean => {
      void doc.runAssistant({ action: 'undoQa', lectureId, actionId }).then((reply) => {
        if (reply.ok) {
          setEditorMode('live');
        }
      });
      return true;
    },
    [doc],
  );

  const handleClearQa = useCallback(
    (lectureId: string) => {
      void doc.runAssistant({ action: 'clearQa', lectureId });
    },
    [doc],
  );

  const handlePolishLecture = useCallback(
    async (lectureId: string): Promise<boolean> => {
      const reply = await doc.runAssistant({ action: 'polish', lectureId });
      if (!reply.ok) return false;
      const data = reply.data as { updated?: boolean } | undefined;
      return data?.updated ?? true;
    },
    [doc],
  );

  const handleRebuildFromAudio = useCallback(
    async (lectureId: string): Promise<boolean> => {
      const reply = await doc.runAssistant({ action: 'rebuild', lectureId });
      if (!reply.ok) return false;
      const data = reply.data as { updated?: boolean } | undefined;
      return data?.updated ?? true;
    },
    [doc],
  );

  const handleStartLecture = useCallback(
    (courseId: string) => {
      if (isCompact) {
        setSidebarOpen(false);
      }
      setEditorMode('live');
      void capture.start({ courseId, sourceId: capture.state.activeSourceId });
    },
    [capture, isCompact],
  );

  const handleStopLecture = useCallback(
    (lectureId: string) => {
      cancelPendingAnchor(lectureId);
      clearSavedAnchor(lectureId);
      void capture.stop(lectureId);
    },
    [cancelPendingAnchor, capture],
  );

  const handleDeleteLecture = useCallback(
    (lectureId: string) => {
      cancelPendingAnchor(lectureId);
      clearSavedAnchor(lectureId);
      void doc.deleteLecture(lectureId);
    },
    [cancelPendingAnchor, doc],
  );

  const handleDeleteCourse = useCallback(
    (courseId: string) => {
      for (const lecture of doc.state.lectures) {
        if (lecture.courseId === courseId) {
          cancelPendingAnchor(lecture.id);
          clearSavedAnchor(lecture.id);
        }
      }
      void doc.deleteCourse(courseId);
    },
    [cancelPendingAnchor, doc],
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
      void doc.selectLecture(hit.lectureId);
      handleSelectHeading(hit.blockId);
    },
    [doc, handleSelectHeading],
  );

  const handleSelectCitation = useCallback(
    (citation: QaCitation) => {
      if (citation.blockId) {
        handleSelectHeading(citation.blockId);
      }
      if (
        doc.state.activeLectureId &&
        typeof citation.audioStartMs === 'number' &&
        capture.state.captureState === 'IDLE'
      ) {
        void playback.seek(doc.state.activeLectureId, citation.audioStartMs);
      }
      if (askDialogOpen) {
        setAskDialogOpen(false);
      }
    },
    [
      askDialogOpen,
      capture.state.captureState,
      doc.state.activeLectureId,
      handleSelectHeading,
      playback,
    ],
  );

  const handleSaveAnchor = useCallback(
    (lectureId: string, blockId: string | null) => {
      cancelPendingAnchor();
      pendingAnchorLectureRef.current = lectureId;
      anchorTimerRef.current = setTimeout(() => {
        anchorTimerRef.current = null;
        pendingAnchorLectureRef.current = null;
        if (blockId) {
          writeSavedAnchor(lectureId, blockId);
        } else {
          clearSavedAnchor(lectureId);
        }
        void runtime.submit('notebook.saveAnchor', { lectureId, blockId });
      }, 300);
    },
    [cancelPendingAnchor, runtime],
  );

  const handleAnchorRestored = useCallback(() => {
    setRestoreAnchorBlockId(null);
  }, []);

  const handleSearchChange = useCallback(
    (query: string) => {
      if (query.trim().length === 0 && (doc.state.searchQuery ?? '').trim().length === 0) {
        return;
      }
      void doc.search(query);
    },
    [doc],
  );

  const handleExportMarkdown = useCallback(
    (lectureId: string, mode: ExportMode) => {
      void doc.exportMarkdown(lectureId, mode).then((reply) => {
        if (reply.ok && isExportResultData(reply.data)) {
          setExportResult(reply.data);
        } else if (!reply.ok) {
          setExportResult({
            ok: false,
            mode,
            message:
              reply.error?.userMessage ??
              (mode === 'clipboard'
                ? 'Could not copy notes.'
                : 'Could not save note file. Please try again.'),
          });
        }
      });
    },
    [doc],
  );

  const handleSaveSettings = useCallback(
    (next: AppSettings) => {
      const { config, writeOnlySecrets } = mapAppSettingsToVaultUpdate(next);
      void vault.updateEndpoint(config, writeOnlySecrets);
    },
    [vault],
  );

  const handleTestConnection = useCallback(
    (candidate: AppSettings) => {
      setTestConnectionResult(null);
      const { config, writeOnlySecrets } = mapAppSettingsToVaultUpdate(candidate);
      void vault
        .testEndpoint(
          writeOnlySecrets !== undefined ? { config, writeOnlySecrets } : { config },
        )
        .then((reply) => {
          if (reply.ok && isTestConnectionResultData(reply.data)) {
            setTestConnectionResult(reply.data);
          } else if (!reply.ok) {
            setTestConnectionResult({
              ok: false,
              latencyMs: 0,
              model: candidate.liveModel,
              error:
                reply.error?.userMessage ??
                'Could not reach server. Check the server address or Wi-Fi.',
            });
          }
        });
    },
    [vault],
  );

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

  const isCapturing = capture.state.captureState !== 'IDLE';
  const supportsLectureQa = capabilities.assistantAvailable;
  const editorHasVisualBlocks =
    editorBlocksState.lectureId === doc.state.activeLectureId && editorBlocksState.hasBlocks;
  const showListeningEmpty =
    isCapturing && doc.state.blocks.length === 0 && !editorHasVisualBlocks;
  const showPlayer = playback.state.lectureId !== null;

  // Cold-only AudioStatus projection for MobileFloatingDock (does not subscribe to hot RMS/elapsed ticks).
  const dockAudioStatus: AudioStatusPayload = useMemo(
    () => ({
      lectureId: capture.state.lectureId,
      captureState:
        capture.state.captureState === 'FINALIZING' ? 'IDLE' : capture.state.captureState,
      elapsedMs: 0,
      rmsDb: -60,
      pendingChunks: capture.state.pendingChunks,
      isSilenced: capture.state.isSilenced,
    }),
    [
      capture.state.lectureId,
      capture.state.captureState,
      capture.state.pendingChunks,
      capture.state.isSilenced,
    ],
  );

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
          courses={doc.state.courses}
          activeCourseId={doc.state.activeCourseId}
          lectures={doc.state.lectures}
          activeLectureId={doc.state.activeLectureId}
          theme={vault.state.theme}
          searchQuery={doc.state.searchQuery ?? ''}
          searchHits={doc.state.searchHits ?? []}
          searchInputRef={searchInputRef}
          onOpenSettings={() => setSettingsOpen(true)}
          onToggleTheme={() => void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')}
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
          onSelectCourse={(courseId) => void doc.selectCourse(courseId)}
          onSelectLecture={(lectureId) => {
            setEditorMode('live');
            void doc.selectLecture(lectureId);
          }}
          onDeleteLecture={(lecture) =>
            setConfirmDialog({ type: 'delete-lecture', lectureId: lecture.id, title: lecture.title })
          }
          onSearchChange={handleSearchChange}
          onSelectSearchHit={handleSelectSearchHit}
        />
      ) : (
        <CourseSidebar
          open={sidebarOpen}
          isCompact={true}
          courses={doc.state.courses}
          activeCourseId={doc.state.activeCourseId}
          lectures={doc.state.lectures}
          activeLectureId={doc.state.activeLectureId}
          blocks={doc.state.blocks}
          theme={vault.state.theme}
          searchQuery={doc.state.searchQuery ?? ''}
          searchHits={doc.state.searchHits ?? []}
          searchInputRef={searchInputRef}
          onClose={() => setSidebarOpen(false)}
          onOpenSettings={() => {
            setSidebarOpen(false);
            setSettingsOpen(true);
          }}
          onToggleTheme={() => void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')}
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
          onSelectCourse={(courseId) => void doc.selectCourse(courseId)}
          onSelectLecture={(lectureId) => {
            setEditorMode('live');
            void doc.selectLecture(lectureId);
          }}
          onDeleteLecture={(lecture) =>
            setConfirmDialog({ type: 'delete-lecture', lectureId: lecture.id, title: lecture.title })
          }
          onSelectHeading={handleSelectHeading}
          onSearchChange={handleSearchChange}
          onSelectSearchHit={handleSelectSearchHit}
        />
      )}

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <LectureHeader
            isCompact={isCompact}
            isDesktop={isDesktop}
            theme={vault.state.theme}
            activeCourse={activeCourse}
            activeLecture={activeLecture}
            audioStatus={capture.state}
            isOnline={isOnline}
            editorMode={editorMode}
            exportResult={exportResult}
            scrollProgress={scrollProgress}
            captureSources={capture.state.captureSources}
            activeSourceId={capture.state.activeSourceId}
            supportsLectureQa={supportsLectureQa}
            refinementStatus={displayRefinement}
            onOpenSidebar={() => setSidebarOpen(true)}
            onOpenStudioControls={() => setStudioControlsOpen(true)}
            onToggleTheme={() =>
              void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')
            }
            onStartLecture={handleStartLecture}
            onPauseLecture={(lectureId) => void capture.pause(lectureId)}
            onResumeLecture={(lectureId) => void capture.resume(lectureId)}
            onRequestStopLecture={(lectureId, requiresConfirm) => {
              if (requiresConfirm) {
                setConfirmDialog({ type: 'end-lecture', lectureId });
              } else {
                handleStopLecture(lectureId);
              }
            }}
            onChangeEditorMode={setEditorMode}
            onSelectSource={(sourceId) => void capture.selectSource(sourceId)}
            onOpenAsk={() => setAskDialogOpen(true)}
            onExport={handleExportMarkdown}
            onClearExportResult={() => setExportResult(null)}
          />

          <SetupAndAlertBanners
            permissions={capture.state.permissions}
            lectureId={capture.state.lectureId}
            isSilenced={capture.state.isSilenced}
            lastAbnormalTermination={capture.state.lastAbnormalTermination ?? null}
            batteryDismissed={batteryDismissed}
            onDismissBattery={() => setBatteryDismissed(true)}
            onRequestPermission={(kind) => void capture.requestPermissions(kind)}
            onResumeLecture={(lectureId) => void capture.resume(lectureId)}
          />

          <RefinementStatusBanner
            status={displayRefinement}
            activeLectureId={doc.state.activeLectureId}
          />

          <main className="flex min-h-0 flex-1 flex-col">
            {doc.state.courses.length === 0 ? (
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
                  <ListeningEmptySlot
                    theme={vault.state.theme}
                    isRecordingActive={
                      capture.state.captureState === 'RECORDING' && !capture.state.isSilenced
                    }
                  />
                ) : null}

                <div
                  className={showListeningEmpty ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}
                  aria-hidden={showListeningEmpty ? 'true' : undefined}
                >
                  <LivingEditor
                    lectureId={doc.state.activeLectureId}
                    revision={doc.state.revision}
                    hydrateGeneration={doc.generation}
                    blocks={doc.state.blocks}
                    attachEditor={doc.attachEditor}
                    observePlaybackTelemetry={playback.observeTelemetry}
                    getLatestPlaybackTelemetry={playback.getLatestTelemetry}
                    mode={editorMode}
                    theme={vault.state.theme}
                    activePlaybackMs={null}
                    highlightedBlockId={highlightedBlockId}
                    restoreAnchorBlockId={restoreAnchorBlockId}
                    onAnchorRestored={handleAnchorRestored}
                    onSeekAudio={(lectureId, ms) => void playback.seek(lectureId, ms)}
                    onEditBlock={(input) => void doc.editBlock(input)}
                    onLockBlock={(lectureId, blockId) =>
                      doc.markBlockLocallyLocked(lectureId, blockId)
                    }
                    onSaveAnchor={handleSaveAnchor}
                    onVisualBlocksChange={handleVisualBlocksChange}
                  />
                </div>
              </>
            )}
          </main>

          <TranscriptStrip
            visible={isCapturing && !showPlayer}
            lectureId={doc.state.activeLectureId}
            active={capture.state.captureState === 'RECORDING' && !capture.state.isSilenced}
            theme={vault.state.theme}
          />

          {showPlayer ? (
            <AudioPlayerBar
              playback={playback.state}
              theme={vault.state.theme}
              onTogglePlayPause={(lectureId) => void playback.togglePlayPause(lectureId)}
              onSeek={(lectureId, ms) => void playback.seek(lectureId, ms)}
              onChangeSpeed={(speed) => void playback.setSpeed(speed)}
              onClose={() => void playback.togglePlayPause(null)}
            />
          ) : null}

          {isCompact && activeLecture ? (
            <MobileFloatingDock
              activeCourse={activeCourse}
              activeLecture={activeLecture}
              audioStatus={dockAudioStatus}
              exportResult={exportResult}
              supportsLectureQa={supportsLectureQa}
              onOpenOutline={() => setSidebarOpen(true)}
              onOpenAsk={() => setAskDialogOpen(true)}
              onStartLecture={handleStartLecture}
              onPauseLecture={(lectureId) => void capture.pause(lectureId)}
              onResumeLecture={(lectureId) => void capture.resume(lectureId)}
              onRequestStopLecture={(lectureId, requiresConfirm) => {
                if (requiresConfirm) {
                  setConfirmDialog({ type: 'end-lecture', lectureId });
                } else {
                  handleStopLecture(lectureId);
                }
              }}
              onExport={handleExportMarkdown}
            />
          ) : null}
        </div>

        {isDesktop && activeLecture ? (
          <DesktopStudioRail
            theme={vault.state.theme}
            activeLecture={activeLecture}
            courseLectures={courseLectures}
            blocks={doc.state.blocks}
            audioStatus={capture.state}
            playback={playback.state}
            highlightedBlockId={highlightedBlockId}
            onSelectHeading={handleSelectHeading}
            onSelectLecture={(lectureId) => {
              setEditorMode('live');
              void doc.selectLecture(lectureId);
            }}
            onDeleteLecture={(lecture) =>
              setConfirmDialog({
                type: 'delete-lecture',
                lectureId: lecture.id,
                title: lecture.title,
              })
            }
            onPolishLecture={supportsLectureQa ? handlePolishLecture : undefined}
            onRebuildFromAudio={supportsLectureQa ? handleRebuildFromAudio : undefined}
            isMeetingSource={activeCaptureSource?.kind === 'meeting'}
            studioPreferences={preferences}
            onSaveStudioPreferences={savePreferences}
            refinementStatus={displayRefinement}
            qaTurns={doc.state.qaTurns}
            onAskQuestion={supportsLectureQa ? handleAskQuestion : undefined}
            onUndoQaEdit={supportsLectureQa ? handleUndoQaEdit : undefined}
            onClearQa={supportsLectureQa ? handleClearQa : undefined}
            onSelectCitation={handleSelectCitation}
          />
        ) : null}
      </div>

      <MobileStudioControlsSheet
        open={studioControlsOpen && isCompact}
        theme={vault.state.theme}
        activeCourse={activeCourse}
        activeLecture={activeLecture}
        isCapturing={isCapturing}
        editorMode={editorMode}
        captureSources={capture.state.captureSources}
        activeSourceId={capture.state.activeSourceId}
        studioPreferences={preferences}
        onSaveStudioPreferences={savePreferences}
        onClose={() => setStudioControlsOpen(false)}
        onChangeEditorMode={setEditorMode}
        onSelectSource={(sourceId) => void capture.selectSource(sourceId)}
        onSetTheme={(theme) => void vault.setTheme(theme)}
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
            turns={doc.state.qaTurns}
            onAskQuestion={handleAskQuestion}
            onUndoEdit={handleUndoQaEdit}
            onClearChat={handleClearQa}
            onSelectCitation={handleSelectCitation}
            className="max-h-[calc(var(--vn-viewport-height,100dvh)*0.65)]"
          />
        ) : null}
      </CustomDialog>

      <CourseDialog
        open={courseDialogOpen}
        editingCourse={editingCourse}
        onClose={handleCloseCourseDialog}
        onSave={(input) => void doc.saveCourse(input)}
      />

      <SettingsDialog
        open={settingsOpen}
        settings={redactedSettings}
        theme={vault.state.theme}
        permissions={capture.state.permissions}
        studioPreferences={preferences}
        testConnectionResult={testConnectionResult}
        onClose={handleCloseSettings}
        onSave={handleSaveSettings}
        onSaveStudioPreferences={savePreferences}
        onTestConnection={handleTestConnection}
        onSetTheme={(theme) => void vault.setTheme(theme)}
        onRequestPermission={(kind) => void capture.requestPermissions(kind)}
      />

      <ConfirmDialogs
        dialog={confirmDialog}
        onCancel={handleCloseConfirm}
        onConfirmEndLecture={(lectureId) => {
          setConfirmDialog(null);
          handleStopLecture(lectureId);
        }}
        onConfirmDeleteLecture={(lectureId) => {
          setConfirmDialog(null);
          handleDeleteLecture(lectureId);
        }}
        onConfirmDeleteCourse={(courseId) => {
          setConfirmDialog(null);
          handleDeleteCourse(courseId);
        }}
      />
    </div>
  );
}

/**
 * Legacy compatibility wrapper for DOM unit tests that pass `<WorkspaceShell bridge={bridge} />`.
 * Scheduled for removal in PR 1A.3d once legacy DOM tests migrate to `<HostRuntimeProvider>`.
 */
function LegacyBridgeWorkspaceShell({ bridge }: Readonly<{ bridge?: NativeBridge }>) {
  const disposedRef = useRef<WeakSet<HostRuntime>>(new WeakSet());
  const [runtime, setRuntime] = useState<HostRuntime>(() =>
    bridge ? createHostRuntimeFromLegacyBridge(bridge) : createDefaultHostRuntime(),
  );
  const bridgeRef = useRef<NativeBridge | undefined>(bridge);

  useEffect(() => {
    if (bridgeRef.current !== bridge) {
      bridgeRef.current = bridge;
      setRuntime(
        bridge ? createHostRuntimeFromLegacyBridge(bridge) : createDefaultHostRuntime(),
      );
      return;
    }
    if (disposedRef.current.has(runtime)) {
      setRuntime(
        bridge ? createHostRuntimeFromLegacyBridge(bridge) : createDefaultHostRuntime(),
      );
      return;
    }
    const activeRuntime = runtime;
    return () => {
      disposedRef.current.add(activeRuntime);
      activeRuntime.dispose();
    };
  }, [bridge, runtime]);

  return (
    <HostRuntimeProvider runtime={runtime}>
      <WorkspaceShellInner />
    </HostRuntimeProvider>
  );
}

export function WorkspaceShell({ bridge }: WorkspaceShellProps = {}) {
  const existingRuntime = useOptionalHostRuntime();
  if (existingRuntime) {
    return <WorkspaceShellInner />;
  }
  return <LegacyBridgeWorkspaceShell bridge={bridge} />;
}
