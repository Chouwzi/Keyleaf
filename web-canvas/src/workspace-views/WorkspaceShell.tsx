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
  type Lecture,
  type SearchHit,
} from '../bridge-client';
import type { QaCitation } from '../bridge-client/transport';
import { LivingEditor, type EditorMode } from '../living-editor';
import { toSafeExportFilename } from '../shared/noteFormatting';
import { useVisualViewportHeight } from '../shared/useVisualViewportHeight';
import {
  CustomDialog,
  Icon,
  ToastViewport,
  useToast,
} from '../ui-primitives';
import { AudioPlayerBar } from './AudioPlayerBar';
import { ConfirmDialogs, type ConfirmDialogKind } from './ConfirmDialogs';
import { CourseDetailView } from './CourseDetailView';
import { CourseDialog } from './CourseDialog';
import { CourseSidebar } from './CourseSidebar';
import { DesktopStudioRail, type StudioInspectorView } from './DesktopStudioRail';
import { EmptyWorkspaceState } from './EmptyWorkspaceState';
import { ExportShareModal } from './ExportShareModal';
import { GlobalSearchModal } from './GlobalSearchModal';
import { HomeView } from './HomeView';
import { LectureAssistantPanel } from './LectureAssistantPanel';
import { LectureHeader } from './LectureHeader';
import { MobileFloatingDock } from './MobileFloatingDock';
import { MobileStudioControlsSheet } from './MobileStudioControlsSheet';
import { sanitizePlainError } from './plainErrors';
import { RefinementStatusBanner } from './RefinementStatusBanner';
import { SettingsDialog } from './SettingsDialog';
import { SetupAndAlertBanners } from './SetupAndAlertBanners';
import { TopCourseStrip, formatLectureShortMeta } from './TopCourseStrip';
import { TranscriptStrip } from './TranscriptStrip';
import { useStudioPreferences } from './useStudioPreferences';
import {
  useStarredLectures,
  useUserProfile,
  useWorkspaceUiPreferences,
  type UserProfile,
  type WorkspaceView,
} from './useWorkspaceStorage';
import { WelcomeSignInView } from './WelcomeSignInView';

function deriveShortCourseCode(title: string): string {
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

function readInitialViewFromLocation(): WorkspaceView {
  if (typeof window === 'undefined') return 'lecture';
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view');
  if (view === 'home' || view === 'course' || view === 'welcome' || view === 'lecture') {
    return view;
  }
  return 'lecture';
}

function readInitialCourseIdFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const courseParam = new URLSearchParams(window.location.search).get('course');
  return courseParam && courseParam.trim().length > 0 ? courseParam.trim() : null;
}

function findLatestLectureForCourse(
  lectures: readonly Lecture[],
  courseId: string,
): Lecture | null {
  let latest: Lecture | null = null;
  for (const lecture of lectures) {
    if (lecture.courseId !== courseId) continue;
    if (!latest || lecture.startedAt > latest.startedAt) {
      latest = lecture;
    }
  }
  return latest;
}

export function WorkspaceShell({ bridge }: WorkspaceShellProps) {
  const state = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot);
  const { preferences, savePreferences } = useStudioPreferences();
  const { profile: userProfile, saveProfile, signOutToGuest } = useUserProfile();
  const { starredIds, isStarred, toggleStarred } = useStarredLectures();
  const { saveUiPreferences } = useWorkspaceUiPreferences();
  const { pushToast } = useToast();
  useVisualViewportHeight();

  const isWide = useMediaMinWidth(960, true);
  const isCompact = !isWide;

  const [activeView, setActiveView] = useState<WorkspaceView>(readInitialViewFromLocation);
  const [viewingCourseId, setViewingCourseId] = useState<string | null>(
    readInitialCourseIdFromLocation,
  );
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(false);
  const [studioControlsOpen, setStudioControlsOpen] = useState<boolean>(false);
  const [editorMode, setEditorMode] = useState<EditorMode>('live');
  const [courseDialogOpen, setCourseDialogOpen] = useState(false);
  const [editingCourse, setEditingCourse] = useState<Course | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [askDialogOpen, setAskDialogOpen] = useState(false);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [globalSearchInitialQuery, setGlobalSearchInitialQuery] = useState<string | undefined>(
    undefined,
  );
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [savedAudioAvailable, setSavedAudioAvailable] = useState(false);
  const [queuedQuestion, setQueuedQuestion] = useState<{ id: number; text: string } | null>(null);
  const [studioExternalTab, setStudioExternalTab] = useState<StudioInspectorView | null>(null);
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
  const deepLinkAppliedRef = useRef<boolean>(false);
  const returnViewRef = useRef<Exclude<WorkspaceView, 'welcome'> | null>(null);
  const questionSeqRef = useRef<number>(0);
  const prevSilencedRef = useRef<boolean>(false);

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
    saveUiPreferences({ lastActiveView: activeView });
  }, [activeView, saveUiPreferences]);

  // Apply URL deep-link query params once after initial state loads
  useEffect(() => {
    if (!state.hydrated || deepLinkAppliedRef.current) return;
    deepLinkAppliedRef.current = true;
    if (typeof window === 'undefined') return;

    const params = new URLSearchParams(window.location.search);
    const viewParam = params.get('view');
    const courseParam = params.get('course')?.trim() ?? '';
    const lectureParam = params.get('lecture')?.trim() ?? '';

    const matchedCourse = courseParam
      ? state.courses.find((c) => c.id === courseParam) ?? null
      : null;
    const matchedLecture = lectureParam
      ? state.lectures.find((l) => l.id === lectureParam) ?? null
      : null;

    if (viewParam === 'welcome') {
      setActiveView('welcome');
      return;
    }

    if (viewParam === 'home') {
      setActiveView('home');
      return;
    }

    if (viewParam === 'course') {
      const targetCourseId = matchedCourse?.id ?? state.activeCourseId ?? state.courses[0]?.id ?? null;
      if (targetCourseId) {
        setViewingCourseId(targetCourseId);
        if (targetCourseId !== state.activeCourseId) {
          bridge.selectCourse(targetCourseId);
        }
        setActiveView('course');
      } else {
        setActiveView('lecture');
      }
      return;
    }

    if (matchedLecture) {
      if (matchedLecture.id !== state.activeLectureId) {
        bridge.selectLecture(matchedLecture.id);
      }
      setActiveView('lecture');
      return;
    }

    if (matchedCourse && matchedCourse.id !== state.activeCourseId) {
      bridge.selectCourse(matchedCourse.id);
    }
  }, [state.hydrated, state.courses, state.lectures, state.activeCourseId, state.activeLectureId, bridge]);

  useEffect(() => {
    if (!isCompact) {
      setSidebarOpen(false);
      setStudioControlsOpen(false);
    }
  }, [isCompact]);

  useEffect(() => {
    if (isWide || !state.activeLectureId) {
      setAskDialogOpen(false);
    }
  }, [isWide, state.activeLectureId]);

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

  // Surface a helpful warning toast if microphone is paused by another app
  useEffect(() => {
    const silenced = state.audioStatus.isSilenced;
    if (silenced && !prevSilencedRef.current) {
      pushToast({
        id: 'mic-silenced',
        kind: 'warning',
        title: 'Microphone paused',
        description: 'Another app may be using your microphone.',
        action: {
          label: 'Settings',
          onClick: () => setSettingsOpen(true),
        },
      });
    }
    prevSilencedRef.current = silenced;
  }, [state.audioStatus.isSilenced, pushToast]);

  const activeCourse = useMemo(
    () => state.courses.find((c) => c.id === state.activeCourseId) ?? null,
    [state.courses, state.activeCourseId],
  );

  const activeLecture = useMemo(
    () => state.lectures.find((l) => l.id === state.activeLectureId) ?? null,
    [state.lectures, state.activeLectureId],
  );

  const exportCourse = useMemo(() => {
    if (activeLecture) {
      return state.courses.find((c) => c.id === activeLecture.courseId) ?? activeCourse;
    }
    return activeCourse;
  }, [activeLecture, state.courses, activeCourse]);

  const viewedCourse = useMemo(() => {
    if (viewingCourseId) {
      const found = state.courses.find((c) => c.id === viewingCourseId);
      if (found) return found;
    }
    return activeCourse ?? state.courses[0] ?? null;
  }, [viewingCourseId, state.courses, activeCourse]);

  // Fall back safely if the viewed course is deleted while on Course Detail
  useEffect(() => {
    if (activeView === 'course' && state.hydrated && !viewedCourse) {
      setViewingCourseId(null);
      setActiveView(state.courses.length > 0 ? 'home' : 'lecture');
    }
  }, [activeView, state.hydrated, viewedCourse, state.courses.length]);

  // Check whether recorded/imported audio is available when Export modal opens
  useEffect(() => {
    if (!exportModalOpen || !activeLecture) {
      setSavedAudioAvailable(false);
      return;
    }
    let cancelled = false;
    void bridge.getAudioBlob(activeLecture.id).then((blob) => {
      if (!cancelled) {
        setSavedAudioAvailable(blob !== null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [exportModalOpen, activeLecture, bridge]);

  const openGlobalSearch = useCallback((initialQuery?: string) => {
    setSidebarOpen(false);
    setGlobalSearchInitialQuery(initialQuery);
    setGlobalSearchOpen(true);
  }, []);

  const closeGlobalSearch = useCallback(() => {
    setGlobalSearchOpen(false);
    setGlobalSearchInitialQuery(undefined);
    if (bridge.getSnapshot().searchQuery.length > 0) {
      bridge.search('');
    }
  }, [bridge]);

  // Global keyboard shortcuts: Ctrl/Cmd+K opens Global Search; Ctrl/Cmd+F focuses inline search in Lecture Studio
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();

      if (key === 'k') {
        if (activeView === 'welcome') return;
        event.preventDefault();
        setGlobalSearchOpen((wasOpen) => {
          if (wasOpen) {
            setGlobalSearchInitialQuery(undefined);
            if (bridge.getSnapshot().searchQuery.length > 0) {
              bridge.search('');
            }
            return false;
          }
          setSidebarOpen(false);
          setGlobalSearchInitialQuery(undefined);
          return true;
        });
        return;
      }

      if (key === 'f' && activeView === 'lecture') {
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
  }, [activeView, bridge, isCompact]);

  // Track subtle reading progress bar on .vn-canvas-scroll
  useEffect(() => {
    if (activeView !== 'lecture') return;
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
  }, [activeView, state.activeLectureId, state.blocks.length]);

  // Left-edge swipe gesture on compact mobile Lecture Studio viewport
  useEffect(() => {
    if (!isCompact || activeView !== 'lecture') return;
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
  }, [activeView, isCompact, sidebarOpen]);

  const courseLectures = useMemo(
    () => state.lectures.filter((l) => l.courseId === state.activeCourseId),
    [state.lectures, state.activeCourseId],
  );

  const openHomeView = useCallback(() => {
    setSidebarOpen(false);
    setStudioControlsOpen(false);
    setActiveView('home');
  }, []);

  const openCourseDetail = useCallback(
    (courseId: string) => {
      setSidebarOpen(false);
      setStudioControlsOpen(false);
      setViewingCourseId(courseId);
      if (courseId !== bridge.getSnapshot().activeCourseId) {
        bridge.selectCourse(courseId);
      }
      setActiveView('course');
    },
    [bridge],
  );

  const openWelcomeView = useCallback(() => {
    setSidebarOpen(false);
    setStudioControlsOpen(false);
    if (activeView !== 'welcome') {
      returnViewRef.current = activeView;
    }
    setActiveView('welcome');
  }, [activeView]);

  const exitWelcomeView = useCallback(() => {
    const snap = bridge.getSnapshot();
    const target = returnViewRef.current ?? (snap.courses.length > 0 ? 'home' : 'lecture');
    returnViewRef.current = null;
    if (target === 'course' && snap.courses.length === 0) {
      setActiveView('lecture');
      return;
    }
    setActiveView(target);
  }, [bridge]);

  const handleCompleteAuth = useCallback(
    (nextProfile: UserProfile) => {
      saveProfile(nextProfile);
      exitWelcomeView();
    },
    [saveProfile, exitWelcomeView],
  );

  const handleSelectLecture = useCallback(
    (lectureId: string) => {
      setSidebarOpen(false);
      setEditorMode('live');
      bridge.selectLecture(lectureId);
      setActiveView('lecture');
    },
    [bridge],
  );

  const handleAskQuestion = useCallback(
    async (lectureId: string, question: string) => {
      try {
        const turns = await bridge.askLectureQuestion(lectureId, question);
        if (turns.at(-1)?.appliedEdit) {
          setPatchQueue([]);
          setEditorMode('live');
        }
        return turns;
      } catch (err) {
        const fallback = 'Could not answer right now. Please try again.';
        const rawMsg = err instanceof Error ? err.message : fallback;
        pushToast({
          kind: 'error',
          title: 'Could not answer right now',
          description: sanitizePlainError(rawMsg, fallback),
        });
        throw err;
      }
    },
    [bridge, pushToast],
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
      setActiveView('lecture');
      bridge.startLecture(courseId);
      const targetCourse = bridge.getSnapshot().courses.find((c) => c.id === courseId);
      pushToast({
        id: 'recording-status',
        kind: 'info',
        icon: 'recording',
        title: 'Recording started',
        description: targetCourse?.title,
        livePulse: true,
      });
    },
    [bridge, isCompact, pushToast],
  );

  const handleStopLectureWithFeedback = useCallback(
    (lectureId: string) => {
      const target = bridge.getSnapshot().lectures.find((l) => l.id === lectureId);
      bridge.stopLecture(lectureId);
      pushToast({
        id: 'recording-status',
        kind: 'success',
        icon: 'check',
        title: 'Recording saved',
        description: target?.title,
      });
    },
    [bridge, pushToast],
  );

  const handleCreateBlankNote = useCallback(
    (courseId: string) => {
      const createdId = bridge.createBlankLecture(courseId);
      if (createdId) {
        setSidebarOpen(false);
        setActiveView('lecture');
        setEditorMode('edit');
        pushToast({
          kind: 'success',
          icon: 'check',
          title: 'Blank note created',
          description: 'Ready to write your notes.',
        });
        return;
      }
      pushToast({
        kind: 'info',
        title: 'Start a lecture to take notes',
        description: 'Live capture creates a new note page on this device.',
      });
    },
    [bridge, pushToast],
  );

  const handleImportAudioFile = useCallback(
    async (courseId: string, file: File) => {
      try {
        const importedId = await bridge.importAudioFile(courseId, file);
        if (importedId) {
          setSidebarOpen(false);
          setEditorMode('live');
          setActiveView('lecture');
          pushToast({
            kind: 'success',
            title: 'Audio imported',
            description: file.name,
          });
          return;
        }
        pushToast({
          kind: 'error',
          title: 'Could not import audio',
          description: 'Choose a valid audio file up to 100 MB in desktop mode.',
        });
      } catch (err) {
        pushToast({
          kind: 'error',
          title: 'Could not import audio',
          description: sanitizePlainError(
            err instanceof Error ? err.message : String(err),
            'Could not import audio file. Choose a valid audio file up to 100 MB.',
          ),
        });
      }
    },
    [bridge, pushToast],
  );

  const handleToggleStarred = useCallback(
    (lectureId: string) => {
      const wasStarred = isStarred(lectureId);
      toggleStarred(lectureId);
      const target = bridge.getSnapshot().lectures.find((l) => l.id === lectureId);
      pushToast({
        id: 'star-toggle',
        kind: 'info',
        title: wasStarred ? 'Removed from starred' : 'Lecture starred',
        description: target?.title,
      });
    },
    [bridge, isStarred, pushToast, toggleStarred],
  );

  const handleAskAiPrompt = useCallback(
    (prompt: string) => {
      const trimmed = prompt.trim();
      if (!trimmed) return;
      if (!bridge.supportsLectureQa()) {
        pushToast({
          kind: 'info',
          title: 'Session questions unavailable',
          description: 'Ask AI is not available in this view right now.',
        });
        return;
      }
      const snap = bridge.getSnapshot();
      let targetLectureId = snap.activeLectureId;
      if (!targetLectureId && snap.lectures.length > 0) {
        const sorted = [...snap.lectures].sort((a, b) => b.startedAt - a.startedAt);
        targetLectureId = sorted[0]?.id ?? null;
        if (targetLectureId) {
          bridge.selectLecture(targetLectureId);
        }
      }
      if (!targetLectureId) {
        pushToast({
          kind: 'info',
          title: 'Open or record a lecture first',
          description: 'Select a lecture or create a note to ask AI.',
        });
        return;
      }

      setActiveView('lecture');
      questionSeqRef.current += 1;
      setQueuedQuestion({ id: questionSeqRef.current, text: trimmed });
      if (isWide) {
        setStudioExternalTab('ask');
      } else {
        setAskDialogOpen(true);
      }
    },
    [bridge, isWide, pushToast],
  );

  const handleAskAiForCourse = useCallback(
    (courseId: string) => {
      if (!bridge.supportsLectureQa()) {
        pushToast({
          kind: 'info',
          title: 'Session questions unavailable',
          description: 'Ask AI is not available in this view right now.',
        });
        return;
      }
      const snap = bridge.getSnapshot();
      const latest = findLatestLectureForCourse(snap.lectures, courseId);
      if (!latest) {
        bridge.selectCourse(courseId);
        setActiveView('lecture');
        pushToast({
          kind: 'info',
          title: 'No lectures in this course yet',
          description: 'Record a lecture or create a note first to ask AI.',
        });
        return;
      }
      bridge.selectLecture(latest.id);
      setEditorMode('live');
      setActiveView('lecture');
      if (isWide) {
        setStudioExternalTab('ask');
      } else {
        setAskDialogOpen(true);
      }
    },
    [bridge, isWide, pushToast],
  );

  const handleOpenExportForCourse = useCallback(
    (courseId: string) => {
      const snap = bridge.getSnapshot();
      const currentInCourse =
        snap.activeLectureId !== null
          ? snap.lectures.find(
              (l) => l.id === snap.activeLectureId && l.courseId === courseId,
            ) ?? null
          : null;
      const target = currentInCourse ?? findLatestLectureForCourse(snap.lectures, courseId);
      if (!target) {
        pushToast({
          kind: 'info',
          title: 'No lectures to export yet',
          description: 'Record a lecture or create a note in this course first.',
        });
        return;
      }
      if (target.id !== snap.activeLectureId) {
        bridge.selectLecture(target.id);
      }
      setExportModalOpen(true);
    },
    [bridge, pushToast],
  );

  const handleDownloadAudio = useCallback(
    async (lectureId: string): Promise<boolean> => {
      const blob = await bridge.getAudioBlob(lectureId);
      if (!blob) return false;
      const target = bridge.getSnapshot().lectures.find((l) => l.id === lectureId);
      const mime = blob.type.toLowerCase();
      const ext = mime.includes('wav')
        ? '.wav'
        : mime.includes('mp4') || mime.includes('m4a')
          ? '.m4a'
          : mime.includes('mpeg') || mime.includes('mp3')
            ? '.mp3'
            : '.webm';
      const filename = toSafeExportFilename(target?.title ?? 'lecture-audio', ext);
      if (typeof document === 'undefined' || typeof URL === 'undefined') return false;
      let url: string | null = null;
      let anchor: HTMLAnchorElement | null = null;
      try {
        url = URL.createObjectURL(blob);
        anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        return true;
      } catch {
        return false;
      } finally {
        if (anchor && anchor.parentNode) {
          anchor.parentNode.removeChild(anchor);
        }
        if (url) {
          const toRevoke = url;
          setTimeout(() => {
            try {
              URL.revokeObjectURL?.(toRevoke);
            } catch {
              // Ignore teardown errors
            }
          }, 1000);
        }
      }
    },
    [bridge],
  );

  const handleConsumeQueuedQuestion = useCallback(() => {
    setQueuedQuestion(null);
  }, []);

  const handleConsumeStudioTab = useCallback(() => {
    setStudioExternalTab(null);
  }, []);

  const handleSelectHeading = useCallback((blockId: string) => {
    if (!blockId) return;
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
      setEditorMode('live');
      setActiveView('lecture');
      bridge.selectLecture(hit.lectureId);
      if (hit.blockId) {
        handleSelectHeading(hit.blockId);
      }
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

  const showDesktopInspector =
    isWide && (activeLecture !== null || state.courses.length > 0);
  const clampedScrollProgress = Math.min(1, Math.max(0, scrollProgress));

  const renderDesktopMetaBar = () => (
    <LectureHeader
      isCompact={false}
      isDesktop={isWide}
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
      isStarred={activeLecture ? isStarred(activeLecture.id) : false}
      onOpenSidebar={() => setSidebarOpen(true)}
      onOpenStudioControls={() => setStudioControlsOpen(true)}
      onOpenCourseDetail={openCourseDetail}
      onOpenExportModal={() => setExportModalOpen(true)}
      onToggleStarred={handleToggleStarred}
      onToggleTheme={() => bridge.setTheme(state.theme === 'light' ? 'dark' : 'light')}
      onStartLecture={handleStartLecture}
      onPauseLecture={(lectureId) => bridge.pauseLecture(lectureId)}
      onResumeLecture={(lectureId) => bridge.resumeLecture(lectureId)}
      onRequestStopLecture={(lectureId, requiresConfirm) => {
        if (requiresConfirm) {
          setConfirmDialog({ type: 'end-lecture', lectureId });
        } else {
          handleStopLectureWithFeedback(lectureId);
        }
      }}
      onChangeEditorMode={setEditorMode}
      onChangeCaptureMode={(mode) => bridge.setCaptureMode(mode)}
      onOpenAsk={() => setAskDialogOpen(true)}
      onExport={(lectureId, mode) => bridge.exportMarkdown(lectureId, mode)}
      onClearExportResult={() => bridge.clearExportResult()}
    />
  );

  const renderMobileInlineMeta = () => {
    if (!activeLecture) return null;
    const isEditing = editorMode === 'edit';
    const shortDate = new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
    }).format(new Date(activeLecture.startedAt));
    const mins = Math.max(1, Math.round(activeLecture.durationMs / 60_000));

    return (
      <div
        data-testid="mobile-lecture-meta"
        className="mb-3 flex items-center justify-between gap-2 pb-2.5"
        style={{ borderBottom: '1px solid var(--border-subtle)' }}
      >
        <div className="flex min-w-0 items-center gap-2">
          {activeCourse ? (
            <button
              type="button"
              aria-label={`Open course ${activeCourse.title}`}
              title={activeCourse.title}
              onClick={() => openCourseDetail(activeCourse.id)}
              className="inline-flex min-h-[44px] min-w-[44px] items-center bg-transparent py-1.5 text-left"
            >
              <span
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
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
                <span>
                  {deriveShortCourseCode(activeCourse.title)} · {shortDate}
                </span>
              </span>
            </button>
          ) : null}
          <span
            className="shrink-0 font-mono text-[12px] font-medium tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {mins}m
          </span>
        </div>

        {!isCapturing && activeLecture.status === 'COMPLETED' ? (
          <button
            type="button"
            data-testid="mobile-edit-toggle"
            aria-label={isEditing ? 'Done editing' : 'Edit notes'}
            aria-pressed={isEditing}
            onClick={() => setEditorMode(isEditing ? 'live' : 'edit')}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center bg-transparent py-1.5"
          >
            <span
              className="inline-flex h-[30px] items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium transition-colors duration-150"
              style={{
                backgroundColor: isEditing ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                color: isEditing ? 'var(--accent-text)' : 'var(--text-primary)',
              }}
            >
              <Icon name={isEditing ? 'check' : 'pencil'} size={12} />
              <span>{isEditing ? 'Done' : 'Edit'}</span>
            </span>
          </button>
        ) : (
          <span
            className="shrink-0 font-mono text-[12px] tabular-nums"
            style={{ color: 'var(--text-secondary)' }}
          >
            {formatLectureShortMeta(activeLecture)}
          </span>
        )}
      </div>
    );
  };

  return (
    <div
      ref={shellRootRef}
      data-workspace-view={activeView}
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
      {activeView === 'welcome' ? (
        <WelcomeSignInView
          isCompact={isCompact}
          theme={state.theme}
          currentProfile={userProfile}
          onCompleteAuth={handleCompleteAuth}
          onContinueGuest={exitWelcomeView}
          onToggleTheme={() => bridge.setTheme(state.theme === 'light' ? 'dark' : 'light')}
        />
      ) : activeView === 'home' ? (
        <HomeView
          isCompact={isCompact}
          theme={state.theme}
          courses={state.courses}
          lectures={state.lectures}
          activeCourseId={state.activeCourseId}
          starredLectureIds={starredIds}
          userProfile={userProfile}
          onSelectLecture={handleSelectLecture}
          onOpenCourseDetail={openCourseDetail}
          onNewCourse={() => {
            setEditingCourse(null);
            setCourseDialogOpen(true);
          }}
          onStartNewLecture={handleStartLecture}
          onNewBlankNote={handleCreateBlankNote}
          onImportAudioFile={(courseId, file) => {
            void handleImportAudioFile(courseId, file);
          }}
          onAskAiPrompt={handleAskAiPrompt}
          onToggleStarred={handleToggleStarred}
          onOpenGlobalSearch={openGlobalSearch}
          onToggleTheme={() => bridge.setTheme(state.theme === 'light' ? 'dark' : 'light')}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenAccount={openWelcomeView}
        />
      ) : activeView === 'course' && viewedCourse ? (
        <CourseDetailView
          isCompact={isCompact}
          theme={state.theme}
          course={viewedCourse}
          lectures={state.lectures}
          starredLectureIds={starredIds}
          supportsLectureQa={supportsLectureQa}
          onBackHome={openHomeView}
          onSelectLecture={handleSelectLecture}
          onStartNewLecture={handleStartLecture}
          onAskAiForCourse={handleAskAiForCourse}
          onEditCourse={(course) => {
            setEditingCourse(course);
            setCourseDialogOpen(true);
          }}
          onDeleteCourse={(course) => {
            const remainingCount = state.courses.filter((c) => c.id !== course.id).length;
            bridge.deleteCourse(course.id);
            setViewingCourseId(null);
            setActiveView(remainingCount > 0 ? 'home' : 'lecture');
          }}
          onDeleteLecture={(lecture) => {
            bridge.deleteLecture(lecture.id);
          }}
          onToggleStarred={handleToggleStarred}
          onOpenExportForCourse={handleOpenExportForCourse}
          onToggleTheme={() => bridge.setTheme(state.theme === 'light' ? 'dark' : 'light')}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      ) : (
        <>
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
              userProfile={userProfile}
              exportDisabled={!activeLecture || isCapturing}
              exportResult={state.exportResult}
              suppressSearchDropdown={globalSearchOpen}
              onOpenHome={openHomeView}
              onOpenCourseDetail={openCourseDetail}
              onOpenGlobalSearch={openGlobalSearch}
              onOpenExport={() => setExportModalOpen(true)}
              onClearExportResult={() => bridge.clearExportResult()}
              onOpenAccount={openWelcomeView}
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
              onSelectLecture={handleSelectLecture}
              onDeleteLecture={(lecture) =>
                setConfirmDialog({
                  type: 'delete-lecture',
                  lectureId: lecture.id,
                  title: lecture.title,
                })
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
              userProfile={userProfile}
              starredLectureIds={starredIds}
              onClose={() => setSidebarOpen(false)}
              onOpenHome={openHomeView}
              onOpenCourseDetail={openCourseDetail}
              onOpenAccount={openWelcomeView}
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
              onSelectLecture={handleSelectLecture}
              onDeleteLecture={(lecture) =>
                setConfirmDialog({
                  type: 'delete-lecture',
                  lectureId: lecture.id,
                  title: lecture.title,
                })
              }
              onSelectHeading={handleSelectHeading}
              onSearchChange={(q) => bridge.search(q)}
              onSelectSearchHit={handleSelectSearchHit}
            />
          )}

          <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
              {isCompact ? (
                <LectureHeader
                  isCompact={true}
                  isDesktop={false}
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
                  isStarred={activeLecture ? isStarred(activeLecture.id) : false}
                  onOpenSidebar={() => setSidebarOpen(true)}
                  onOpenStudioControls={() => setStudioControlsOpen(true)}
                  onOpenCourseDetail={openCourseDetail}
                  onOpenExportModal={() => setExportModalOpen(true)}
                  onToggleStarred={handleToggleStarred}
                  onToggleTheme={() => bridge.setTheme(state.theme === 'light' ? 'dark' : 'light')}
                  onStartLecture={handleStartLecture}
                  onPauseLecture={(lectureId) => bridge.pauseLecture(lectureId)}
                  onResumeLecture={(lectureId) => bridge.resumeLecture(lectureId)}
                  onRequestStopLecture={(lectureId, requiresConfirm) => {
                    if (requiresConfirm) {
                      setConfirmDialog({ type: 'end-lecture', lectureId });
                    } else {
                      handleStopLectureWithFeedback(lectureId);
                    }
                  }}
                  onChangeEditorMode={setEditorMode}
                  onChangeCaptureMode={(mode) => bridge.setCaptureMode(mode)}
                  onOpenAsk={() => setAskDialogOpen(true)}
                  onExport={(lectureId, mode) => bridge.exportMarkdown(lectureId, mode)}
                  onClearExportResult={() => bridge.clearExportResult()}
                />
              ) : (
                <div
                  aria-hidden="true"
                  className="kl-read-progress kl-read-progress--top"
                  style={{ transform: `scaleX(${clampedScrollProgress})` }}
                />
              )}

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
                    theme={state.theme}
                    isCompact={isCompact}
                    onNewCourse={() => {
                      setEditingCourse(null);
                      setCourseDialogOpen(true);
                    }}
                    onOpenGlobalSearch={() => openGlobalSearch()}
                  />
                ) : !activeLecture ? (
                  <EmptyWorkspaceState
                    variant="no-lecture"
                    theme={state.theme}
                    activeCourse={activeCourse}
                    isCompact={isCompact}
                    onStartLecture={
                      activeCourse ? () => handleStartLecture(activeCourse.id) : undefined
                    }
                    onNewBlankNote={
                      activeCourse ? () => handleCreateBlankNote(activeCourse.id) : undefined
                    }
                    onImportAudioFile={
                      activeCourse
                        ? (file) => {
                            void handleImportAudioFile(activeCourse.id, file);
                          }
                        : undefined
                    }
                    onOpenGlobalSearch={() => openGlobalSearch()}
                  />
                ) : (
                  <>
                    {showListeningEmpty ? (
                      <div className="flex flex-1 flex-col overflow-y-auto">
                        {!isCompact ? (
                          <div className="mx-auto w-full max-w-[760px] px-10 pt-7">
                            {renderDesktopMetaBar()}
                          </div>
                        ) : null}
                        <EmptyWorkspaceState
                          variant="listening-empty"
                          theme={state.theme}
                          isCompact={isCompact}
                          rmsDb={state.audioStatus.rmsDb}
                          isRecordingActive={
                            state.audioStatus.captureState === 'RECORDING' &&
                            !state.audioStatus.isSilenced
                          }
                        />
                      </div>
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
                        headerSlot={isCompact ? renderMobileInlineMeta() : renderDesktopMetaBar()}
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
                active={
                  state.audioStatus.captureState === 'RECORDING' && !state.audioStatus.isSilenced
                }
                rmsDb={state.audioStatus.rmsDb}
                theme={state.theme}
              />

              {showPlayer ? (
                <AudioPlayerBar
                  playback={state.playback}
                  theme={state.theme}
                  isCompact={isCompact}
                  onTogglePlayPause={(lectureId) => bridge.togglePlayPause(lectureId)}
                  onSeek={(lectureId, ms) => bridge.seekAudio(lectureId, ms)}
                  onChangeSpeed={(speed) => bridge.setPlaybackSpeed(speed)}
                  onClose={() => bridge.togglePlayPause(null)}
                />
              ) : null}

              {isCompact && (activeLecture !== null || activeCourse !== null) ? (
                <MobileFloatingDock
                  activeCourse={activeCourse}
                  activeLecture={activeLecture}
                  audioStatus={state.audioStatus}
                  exportResult={state.exportResult}
                  supportsLectureQa={supportsLectureQa}
                  onOpenOutline={() => setSidebarOpen(true)}
                  onOpenAsk={() => {
                    if (activeLecture) {
                      setAskDialogOpen(true);
                    } else {
                      pushToast({
                        kind: 'info',
                        title: 'Record or add notes first to ask AI.',
                      });
                    }
                  }}
                  onStartLecture={handleStartLecture}
                  onPauseLecture={(lectureId) => bridge.pauseLecture(lectureId)}
                  onResumeLecture={(lectureId) => bridge.resumeLecture(lectureId)}
                  onRequestStopLecture={(lectureId, requiresConfirm) => {
                    if (requiresConfirm) {
                      setConfirmDialog({ type: 'end-lecture', lectureId });
                    } else {
                      handleStopLectureWithFeedback(lectureId);
                    }
                  }}
                  onExport={(lectureId, mode) => bridge.exportMarkdown(lectureId, mode)}
                  onOpenExportModal={() => setExportModalOpen(true)}
                />
              ) : null}
            </div>

            {showDesktopInspector ? (
              <DesktopStudioRail
                theme={state.theme}
                activeLecture={activeLecture}
                activeCourse={activeCourse}
                courseLectures={courseLectures}
                blocks={state.blocks}
                audioStatus={state.audioStatus}
                playback={state.playback}
                liveTranscript={state.liveTranscript}
                highlightedBlockId={highlightedBlockId}
                emptyMode={activeLecture === null}
                queuedQuestion={queuedQuestion}
                onQueuedQuestionConsumed={handleConsumeQueuedQuestion}
                externalTab={studioExternalTab}
                onExternalTabConsumed={handleConsumeStudioTab}
                supportsMeetingAudio={supportsMeetingAudio}
                onChangeCaptureMode={(mode) => bridge.setCaptureMode(mode)}
                onStartLecture={handleStartLecture}
                onPauseLecture={(lectureId) => bridge.pauseLecture(lectureId)}
                onResumeLecture={(lectureId) => bridge.resumeLecture(lectureId)}
                onRequestStopLecture={(lectureId, requiresConfirm) => {
                  if (requiresConfirm) {
                    setConfirmDialog({ type: 'end-lecture', lectureId });
                  } else {
                    handleStopLectureWithFeedback(lectureId);
                  }
                }}
                onSelectHeading={handleSelectHeading}
                onSelectLecture={handleSelectLecture}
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
        </>
      )}

      <MobileStudioControlsSheet
        open={studioControlsOpen && isCompact && activeView === 'lecture'}
        theme={state.theme}
        activeCourse={activeCourse}
        activeLecture={activeLecture}
        isCapturing={isCapturing}
        editorMode={editorMode}
        isStarred={activeLecture ? isStarred(activeLecture.id) : false}
        supportsMeetingAudio={supportsMeetingAudio}
        captureMode={state.captureMode}
        studioPreferences={preferences}
        onSaveStudioPreferences={savePreferences}
        onToggleStarred={handleToggleStarred}
        onClose={() => setStudioControlsOpen(false)}
        onChangeEditorMode={setEditorMode}
        onChangeCaptureMode={(mode) => bridge.setCaptureMode(mode)}
        onSetTheme={(theme) => bridge.setTheme(theme)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <CustomDialog
        open={
          askDialogOpen &&
          !isWide &&
          activeView === 'lecture' &&
          activeLecture !== null &&
          supportsLectureQa
        }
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
            queuedQuestion={queuedQuestion}
            onQueuedQuestionConsumed={handleConsumeQueuedQuestion}
            className="max-h-[calc(var(--vn-viewport-height,100dvh)*0.65)]"
          />
        ) : null}
      </CustomDialog>

      <GlobalSearchModal
        open={globalSearchOpen}
        isCompact={isCompact}
        theme={state.theme}
        initialQuery={globalSearchInitialQuery}
        courses={state.courses}
        lectures={state.lectures}
        activeBlocks={state.blocks}
        searchQuery={state.searchQuery}
        searchHits={state.searchHits}
        supportsLectureQa={supportsLectureQa}
        onClose={closeGlobalSearch}
        onSearchChange={(q) => bridge.search(q)}
        onSelectHit={handleSelectSearchHit}
        onSelectCourse={openCourseDetail}
        onAskAiWithQuery={handleAskAiPrompt}
        onToggleTheme={() => bridge.setTheme(state.theme === 'light' ? 'dark' : 'light')}
      />

      <ExportShareModal
        open={exportModalOpen && activeLecture !== null}
        isCompact={isCompact}
        course={exportCourse}
        lecture={activeLecture}
        blocks={state.blocks}
        hasSavedAudio={savedAudioAvailable}
        onClose={() => setExportModalOpen(false)}
        onExportBridge={(lectureId, mode) => bridge.exportMarkdown(lectureId, mode)}
        onDownloadAudio={handleDownloadAudio}
      />

      <CourseDialog
        open={courseDialogOpen}
        editingCourse={editingCourse}
        onClose={handleCloseCourseDialog}
        onSave={(input) => {
          const isEdit = Boolean(input.id);
          bridge.saveCourse(input);
          pushToast({
            kind: 'success',
            title: isEdit ? 'Course updated' : 'Course created',
            description: input.title.trim(),
          });
        }}
      />

      <SettingsDialog
        open={settingsOpen}
        settings={state.settings}
        theme={state.theme}
        permissions={state.permissions}
        studioPreferences={preferences}
        testConnectionResult={state.testConnectionResult}
        userProfile={userProfile}
        onClose={handleCloseSettings}
        onSave={(settings) => bridge.saveSettings(settings)}
        onSaveStudioPreferences={savePreferences}
        onTestConnection={(settings) => bridge.testConnection(settings)}
        onSetTheme={(theme) => bridge.setTheme(theme)}
        onRequestPermission={(kind) => bridge.requestPermissions(kind)}
        onOpenAccount={() => {
          setSettingsOpen(false);
          openWelcomeView();
        }}
        onSignOut={signOutToGuest}
      />

      <ConfirmDialogs
        dialog={confirmDialog}
        onCancel={handleCloseConfirm}
        onConfirmEndLecture={(lectureId) => {
          setConfirmDialog(null);
          handleStopLectureWithFeedback(lectureId);
        }}
        onConfirmDeleteLecture={(lectureId) => {
          const title = confirmDialog?.type === 'delete-lecture' ? confirmDialog.title : undefined;
          setConfirmDialog(null);
          bridge.deleteLecture(lectureId);
          pushToast({
            kind: 'info',
            title: 'Lecture deleted',
            description: title,
          });
        }}
        onConfirmDeleteCourse={(courseId) => {
          const title = confirmDialog?.type === 'delete-course' ? confirmDialog.title : undefined;
          setConfirmDialog(null);
          bridge.deleteCourse(courseId);
          pushToast({
            kind: 'info',
            title: 'Course deleted',
            description: title,
          });
        }}
      />

      <ToastViewport isCompact={isCompact} />
    </div>
  );
}
