import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  createDefaultHostRuntime,
  hasAndroidHostLink,
  hasTauriHostLink,
  hasWebKitHostLink,
  HostRuntimeProvider,
  LIBRARY_QA_SCOPE_ID,
  parseAiAnswerToNoteBlocks,
  planStudyRecapBlocks,
  useAudioRecovery,
  useCaptureFacet,
  useCaptureTelemetry,
  useDocumentFacet,
  useDocumentHistory,
  useHostCapabilities,
  useHostRuntime,
  useOptionalHostRuntime,
  usePlaybackFacet,
  useVaultFacet,
  type AiServiceMode,
  type AppSettings,
  type AppTheme,
  type AudioStatusPayload,
  type CaptureSourceKind,
  type Course,
  type CourseQaCitation,
  type CourseQaTurn,
  type EndpointConfigPatch,
  type ExportMode,
  type ExportResultPayload,
  type HostRuntime,
  type IntentReply,
  type Lecture,
  type QaCitation,
  type QaTurn,
  type RefinementStatus,
  type SearchHit,
  type TestConnectionResultPayload,
  type VaultProjection,
  type WriteOnlySecrets,
} from '../bridge-client';
import {
  LectureVisuals,
  LivingEditor,
  formatTimestampMs,
  type EditorMode,
  type LivingEditorInstance,
} from '../living-editor';
import { useI18n } from '../i18n';
import { clearAskSuggestions } from '../shared/askSuggestionsStore';
import {
  detectBrowserTabAudioSupport,
  isTabAudioUnsupportedNotice,
} from '../shared/browserCaptureSupport';
import { STUDY_RECAP_PROMPT, toSafeExportFilename } from '../shared/noteFormatting';
import { deleteScreenCaptureAssets } from '../shared/lectureVisualStorage';
import {
  DEFAULT_SMART_CAPTURE_STATUS,
  isScreenCaptureBlock,
  parseScreenCapturePayload,
  type SmartCaptureStatusSnapshot,
} from '../shared/screenCapturePayload';
import { useNoteLanguage } from '../shared/noteLanguage';
import { clearPrivateNotes, parsePrivateNoteSettings, privateBlockIds, readPrivateNoteSnapshot, readPrivateSearchMarkers } from '../shared/notePrivacy';
import type { ArtifactSourceRef, StudioScopeSummary } from '../shared/studioArtifactTypes';
import {
  parsePostSessionTool,
  type AiChatLaunchIntent,
  type PostSessionTool,
} from '../shared/workspaceIntents';
import { useVisualViewportHeight } from '../shared/useVisualViewportHeight';
import { mergeSlideVocabulary, visualRecordingId } from '../shared/lectureVisuals';
import {
  CustomButton,
  Icon,
  SegmentedControl,
  ToastProvider,
  ToastViewport,
  Tooltip,
  useHasToastProvider,
  useToast,
} from '../ui-primitives';
import { AiChatView, type AiChatSaveTarget } from './AiChatView';
import { AudioPlayerBar } from './AudioPlayerBar';
import {
  CanvasAudioRecoveryPill,
  RecoveredNotesChip,
} from './AudioRecoveryStrip';
import { ConfirmDialogs, type ConfirmDialogKind } from './ConfirmDialogs';
import { CourseAskSheet } from './CourseAskSheet';
import { CourseDetailView } from './CourseDetailView';
import { CourseDialog } from './CourseDialog';
import { CourseSidebar } from './CourseSidebar';
import { DesktopEditDock } from './DesktopEditDock';
import { MobileEditDock } from './MobileEditDock';
import { SessionFindBar } from './SessionFindBar';
import { SessionSidebar } from './SessionSidebar';
import {
  DesktopStudioRail,
  type DesktopStudioRailProps,
  type StudioInspectorView,
} from './DesktopStudioRail';
import { EmptyWorkspaceState } from './EmptyWorkspaceState';
import { ExportShareModal } from './ExportShareModal';
import { NotePrivacyControls, NotePrivacyTool, usePrivateNotes } from './NotePrivacyControls';
import { FileSummaryDialog } from './FileSummaryDialog';
import { GlobalSearchModal } from './GlobalSearchModal';
import { HomeAskPill } from './HomeAskPill';
import { HomeView } from './HomeView';
import { LectureAssistantPanel } from './LectureAssistantPanel';
import { LectureHeader } from './LectureHeader';
import { RecorderPill } from './RecorderPill';
import { StudioRailDock, useStudioRailOpen } from './StudioRailDock';
import { MobileStudioControlsSheet } from './MobileStudioControlsSheet';
import { MobileStudioRailSheet } from './MobileStudioRailSheet';
import { NewLectureModeDialog, type NewLectureStartOptions } from './NewLectureModeDialog';
import { PwaInstallBanner, usePwaWorkspaceEffects } from './PwaInstallControl';
import { QuickMarkBar, quickMarkForShortcut, type QuickMarkKind } from './QuickMarkBar';
import { selectReviewSegments } from './reviewSegments';
import { sanitizePlainError } from './plainErrors';
import { validateImportedAudioFile } from '../bridge-client/audioImportValidation';
import { localizeFileImportError } from './fileImportMessages';
import { RefinementStatusBanner } from './RefinementStatusBanner';
import { SettingsDialog } from './SettingsDialog';
import { SetupAndAlertBanners } from './SetupAndAlertBanners';
import { SmartCaptureToolbarButton, isSnapNowShortcut } from './SmartCaptureToolbarButton';
import { formatLectureShortMeta } from './lectureDisplay';
import { TopCourseStrip } from './TopCourseStrip';
import { TranscriptStrip } from './TranscriptStrip';
import { TaskOverview, type AllNoteTaskSearch } from './TaskOverview';
import { collectTaskLines, toggleTaskLine } from '../shared/taskMarkdown';
import { useHostNoticeToasts } from './useHostNoticeToasts';
import { useMeetingRecordingPrompt } from './useMeetingRecordingPrompt';
import { usePaneShiftGlide } from './usePaneShiftGlide';
import { useScrollAnchorSession } from './useScrollAnchorSession';
import { useSessionNoteStyle } from './useSessionNoteStyle';
import { useStudioPreferences } from './useStudioPreferences';
import { CloudAuthGate } from './CloudAuthGate';
import { CloudSessionContext, useCloudSession } from './useCloudSession';
import {
  readWorkspaceUiPreferences,
  useStarredLectures,
  useWorkspaceUiPreferences,
  type UserProfile,
  type WorkspaceView,
} from './useWorkspaceStorage';
import { WelcomeSignInView } from './WelcomeSignInView';
import { PostSessionStudioView } from './studio/PostSessionStudioView';
import { StudioLauncherPopover } from './studio/StudioLauncherPopover';
import { OnboardingSpotlightOverlay, useOnboardingGuide } from './onboarding';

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

export type WorkspaceShellProps = Readonly<Record<string, never>>;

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

const SESSION_SIDEBAR_STORAGE_KEY = 'keyleaf.sessionSidebarOpen';

function readSessionSidebarOpen(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(SESSION_SIDEBAR_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

function readInitialViewFromLocation(): WorkspaceView {
  if (typeof window === 'undefined') return 'lecture';
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view');
  if (
    view === 'home' ||
    view === 'course' ||
    view === 'welcome' ||
    view === 'lecture' ||
    view === 'ai-chat'
  ) {
    return view;
  }
  const lectureParam = params.get('lecture')?.trim() ?? '';
  if (lectureParam.length > 0) {
    return 'lecture';
  }
  return readWorkspaceUiPreferences().lastActiveView;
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

type RestoreDeletedBlocksArg = Parameters<
  NonNullable<Parameters<typeof LivingEditor>[0]['onRestoreDeletedBlocks']>
>[0];

function areAllBlocksPresent(
  blocks: ReadonlyArray<{ id: string }>,
  targetIds: readonly string[],
): boolean {
  const present = new Set(blocks.map((block) => block.id));
  return targetIds.every((id) => present.has(id));
}

function doesBlockMatchPayload(
  blocks: ReadonlyArray<{ id: string; type: string; contentMd: string; codeLang: string | null }>,
  payload: RestoreDeletedBlocksArg['modifiedPayloads'][number],
): boolean {
  const block = blocks.find((candidate) => candidate.id === payload.blockId);
  return Boolean(
    block &&
      block.type === payload.type &&
      block.contentMd === payload.contentMd &&
      (block.codeLang ?? null) === (payload.codeLang ?? null),
  );
}

async function runBoundedUndoSteps(
  maxSteps: number,
  isSatisfied: () => boolean,
  isSameLecture: () => boolean,
  undoStep: () => Promise<{ ok: boolean }>,
): Promise<boolean> {
  let didUndo = false;
  for (let step = 0; step < maxSteps; step += 1) {
    if (!isSameLecture() || isSatisfied()) break;
    const res = await undoStep();
    if (!res.ok) break;
    didUndo = true;
  }
  return didUndo;
}

export function reconcileLecturesForDisplay(
  lectures: readonly Lecture[],
  audioStatus: Readonly<{
    captureState: AudioStatusPayload['captureState'] | 'FINALIZING';
    lectureId: string | null;
  }>,
): readonly Lecture[] {
  const isActivelyRecording =
    audioStatus.captureState === 'RECORDING' && Boolean(audioStatus.lectureId);

  if (isActivelyRecording) {
    let changed = false;
    const next = lectures.map((lecture) => {
      if (lecture.status === 'RECORDING' && lecture.id !== audioStatus.lectureId) {
        changed = true;
        return {
          ...lecture,
          status: lecture.endedAt !== null ? ('COMPLETED' as const) : ('PAUSED' as const),
        };
      }
      return lecture;
    });
    return changed ? next : lectures;
  }

  if (audioStatus.captureState === 'PAUSED' && Boolean(audioStatus.lectureId)) {
    let changed = false;
    const next = lectures.map((lecture) => {
      if (lecture.status !== 'RECORDING') return lecture;
      changed = true;
      const nextStatus =
        lecture.id === audioStatus.lectureId
          ? ('PAUSED' as const)
          : lecture.endedAt !== null
            ? ('COMPLETED' as const)
            : ('PAUSED' as const);
      return { ...lecture, status: nextStatus };
    });
    return changed ? next : lectures;
  }

  let recordingCount = 0;
  let matchingActiveId: string | null = null;
  let latestRecording: Lecture | null = null;
  for (const lecture of lectures) {
    if (lecture.status !== 'RECORDING') continue;
    recordingCount += 1;
    if (audioStatus.lectureId && lecture.id === audioStatus.lectureId) {
      matchingActiveId = lecture.id;
    }
    if (!latestRecording || lecture.startedAt > latestRecording.startedAt) {
      latestRecording = lecture;
    }
  }

  if (recordingCount <= 1) {
    return lectures;
  }

  const keepId = matchingActiveId ?? latestRecording?.id ?? null;
  return lectures.map((lecture) => {
    if (lecture.status === 'RECORDING' && lecture.id !== keepId) {
      return {
        ...lecture,
        status: lecture.endedAt !== null ? ('COMPLETED' as const) : ('PAUSED' as const),
      };
    }
    return lecture;
  });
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
    thinkingEffortMode: vault.endpoint.thinkingEffortMode,
    customThinkingEffort: vault.endpoint.customThinkingEffort,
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
    thinkingEffortMode: next.thinkingEffortMode,
    customThinkingEffort: next.customThinkingEffort,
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
  isCompact,
  isRecordingActive,
}: Readonly<{ theme: AppTheme; isCompact: boolean; isRecordingActive: boolean }>) {
  const captureTelemetry = useCaptureTelemetry();
  return (
    <EmptyWorkspaceState
      variant="listening-empty"
      theme={theme}
      isCompact={isCompact}
      rmsDb={captureTelemetry?.rmsDb ?? -54}
      isRecordingActive={isRecordingActive}
    />
  );
}

const VIEW_DEPTH: Readonly<Record<WorkspaceView, number>> = {
  welcome: 0,
  home: 0,
  'ai-chat': 0,
  course: 1,
  lecture: 2,
};

function WorkspaceShellInner() {
  const { language, t } = useI18n();
  const [noteLanguage, setNoteLanguage] = useNoteLanguage();
  const runtime = useHostRuntime();
  const doc = useDocumentFacet();
  const capture = useCaptureFacet();
  const playback = usePlaybackFacet();
  const vault = useVaultFacet();
  const capabilities = useHostCapabilities();
  const { preferences, savePreferences } = useStudioPreferences();
  const audioRecovery = useAudioRecovery();
  const docHistory = useDocumentHistory(doc.state.activeLectureId);
  const [editorForceSyncNonce, setEditorForceSyncNonce] = useState(0);
  const cloudSession = useCloudSession(runtime);
  const { profile: userProfile, saveProfile, signOutToGuest } = cloudSession;
  const { starredIds, isStarred, toggleStarred } = useStarredLectures();
  const { uiPreferences, saveUiPreferences } = useWorkspaceUiPreferences();
  const { pushToast } = useToast();
  useVisualViewportHeight();

  const isWide = useMediaMinWidth(960, true);
  const isCompact = !isWide;

  const [viewNav, setViewNav] = useState<{
    view: WorkspaceView;
    direction: 'none' | 'forward' | 'back';
  }>(() => ({ view: readInitialViewFromLocation(), direction: 'none' }));
  const activeView = viewNav.view;
  const setActiveView = useCallback((nextView: WorkspaceView) => {
    setViewNav((prev) => {
      if (prev.view === nextView) return prev;
      const prevDepth = VIEW_DEPTH[prev.view];
      const nextDepth = VIEW_DEPTH[nextView];
      const direction: 'none' | 'forward' | 'back' =
        nextDepth > prevDepth ? 'forward' : nextDepth < prevDepth ? 'back' : 'none';
      return { view: nextView, direction };
    });
  }, []);
  const navTransitionClass =
    viewNav.direction === 'forward'
      ? 'kl-nav-enter-forward'
      : viewNav.direction === 'back'
        ? 'kl-nav-enter-back'
        : '';

  const [homeLibraryTab, setHomeLibraryTab] = useState<'all' | 'starred'>('all');
  const [viewingCourseId, setViewingCourseId] = useState<string | null>(
    readInitialCourseIdFromLocation,
  );
  const [lectureMode, setLectureMode] = useState<'notes' | 'studio'>('notes');
  const [courseMode, setCourseMode] = useState<'lectures' | 'studio'>('lectures');
  const [studioTool, setStudioTool] = useState<PostSessionTool>('tasks');
  const [lectureStudioSummary, setLectureStudioSummary] = useState<StudioScopeSummary | null>(null);
  const [returnToStudioBanner, setReturnToStudioBanner] = useState<{
    scopeKind: 'lecture' | 'course';
    courseId: string | null;
    tool: PostSessionTool;
  } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(false);
  const [sessionSidebarOpen, setSessionSidebarOpen] = useState<boolean>(readSessionSidebarOpen);
  const [studioControlsOpen, setStudioControlsOpen] = useState<boolean>(false);
  const [editorMode, setEditorMode] = useState<EditorMode>('live');
  const [activeEditor, setActiveEditor] = useState<LivingEditorInstance | null>(null);
  const [studioRailOpen, setStudioRailOpen] = useStudioRailOpen();
  const [desktopAskOpen, setDesktopAskOpen] = useState<boolean>(false);
  const [mobileAskSheetOpen, setMobileAskSheetOpen] = useState<boolean>(false);
  const [externalRailToolPanel, setExternalRailToolPanel] = useState<'slides' | 'privacy' | null>(
    null,
  );
  const previousCaptureStateRef = useRef(capture.state.captureState);
  const [courseDialogOpen, setCourseDialogOpen] = useState(false);
  const [editingCourse, setEditingCourse] = useState<Course | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [studioRailSheetOpen, setStudioRailSheetOpen] = useState(false);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [globalSearchInitialQuery, setGlobalSearchInitialQuery] = useState<string | undefined>(
    undefined,
  );
  const [sessionFindOpen, setSessionFindOpen] = useState(false);
  const [sessionFindFocusNonce, setSessionFindFocusNonce] = useState(0);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [fileSummaryLecture, setFileSummaryLecture] = useState<Lecture | null>(null);
  const [fileImportTarget, setFileImportTarget] = useState<{ courseId: string; fromHome: boolean } | null>(null);
  const fileImportCourse = doc.state.courses.find(({ id }) => id === fileImportTarget?.courseId)
    ?? (fileImportTarget?.fromHome ? doc.state.courses[0] : undefined);
  const [savedAudioAvailable, setSavedAudioAvailable] = useState(false);
  const [queuedQuestion, setQueuedQuestion] = useState<{ id: number; text: string } | null>(null);
  const [reviewInterruptKey, setReviewInterruptKey] = useState(0);
  const [studioExternalTab, setStudioExternalTab] = useState<StudioInspectorView | null>(null);
  const [courseAskCourseId, setCourseAskCourseId] = useState<string | null>(null);
  const [homeAskScopeId, setHomeAskScopeId] = useState<string>(LIBRARY_QA_SCOPE_ID);
  const [homeAskOpen, setHomeAskOpen] = useState<boolean>(false);
  const [homeAskInitialQuestion, setHomeAskInitialQuestion] = useState<{
    id: number;
    text: string;
  } | null>(null);
  const [aiChatLaunchIntent, setAiChatLaunchIntent] = useState<{
    nonce: number;
    intent: AiChatLaunchIntent;
  } | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogKind>(null);
  const [recoveredChip, setRecoveredChip] = useState<{
    lectureId: string;
    startMs: number;
    endMs: number;
    targetBlockId: string;
  } | null>(null);

  useEffect(() => {
    const bridge = runtime.audioRecovery;
    if (!bridge) return;
    return bridge.observeResolved((event) => {
      if (event.outcome === 'retracted_silence' && event.manual) {
        pushToast({
          kind: 'info',
          title: t('audioRecovery.manualSilenceToast', {
            time: formatTimestampMs(event.startMs),
          }),
        });
      }
    });
  }, [runtime, pushToast, t]);

  useEffect(() => {
    if (!recoveredChip) return;
    const timer = window.setTimeout(() => {
      setRecoveredChip(null);
    }, 8_000);
    return () => window.clearTimeout(timer);
  }, [recoveredChip]);

  useEffect(() => {
    setRecoveredChip((prev) =>
      prev && prev.lectureId === doc.state.activeLectureId ? prev : null,
    );
  }, [doc.state.activeLectureId]);

  const handleAboveViewportRecovery = useCallback(
    (info: { lectureId: string; blockId: string; startMs: number; endMs: number }) => {
      setRecoveredChip((prev) => {
        if (prev && prev.lectureId === info.lectureId) {
          return {
            lectureId: info.lectureId,
            startMs: Math.min(prev.startMs, info.startMs),
            endMs: Math.max(prev.endMs, info.endMs),
            targetBlockId: prev.targetBlockId,
          };
        }
        return {
          lectureId: info.lectureId,
          startMs: info.startMs,
          endMs: info.endMs,
          targetBlockId: info.blockId,
        };
      });
    },
    [],
  );

  const handleRequestSignOut = useCallback((): boolean => {
    const pendingCount = audioRecovery.getPendingCount();
    if (pendingCount > 0 && !preferences.saveLocalAudioBackup) {
      setConfirmDialog({ type: 'sign-out-pending-audio', pendingCount });
      return false;
    }
    signOutToGuest();
    return true;
  }, [audioRecovery, preferences.saveLocalAudioBackup, signOutToGuest]);

  const guardedCloudSession = useMemo(
    () => ({
      ...cloudSession,
      signOutToGuest: () => {
        handleRequestSignOut();
      },
    }),
    [cloudSession, handleRequestSignOut],
  );
  const [batteryDismissed, setBatteryDismissed] = useState(false);
  const [dismissedInterruptedIds, setDismissedInterruptedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pendingCaptureOp, setPendingCaptureOp] = useState<'start' | 'resume' | null>(null);
  const [pendingCaptureSourceKind, setPendingCaptureSourceKind] =
    useState<CaptureSourceKind | null>(null);
  const [meetingCaptureNotice, setMeetingCaptureNotice] = useState<string | null>(null);
  const [meetingNoticeTarget, setMeetingNoticeTarget] = useState<
    { kind: 'start'; courseId: string } | { kind: 'resume'; lectureId: string } | null
  >(null);
  const [newLecturePrompt, setNewLecturePrompt] = useState<{
    courseId: string;
    allowCourseChange: boolean;
  } | null>(null);
  const [scrollProgress, setScrollProgress] = useState(0);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [highlightedBlockId, setHighlightedBlockId] = useState<string | null>(null);
  const [allNoteSearch, setAllNoteSearch] = useState<AllNoteTaskSearch>({ status: 'idle' });
  const [exportResult, setExportResult] = useState<ExportResultPayload | null>(null);
  const [testConnectionResult, setTestConnectionResult] =
    useState<TestConnectionResultPayload | null>(null);
  const [editorBlocksState, setEditorBlocksState] = useState<{
    lectureId: string | null;
    hasBlocks: boolean;
  }>({ lectureId: null, hasBlocks: false });
  const [smartCaptureStatus, setSmartCaptureStatus] = useState<SmartCaptureStatusSnapshot>(
    () => runtime.getSmartCaptureStatus?.() ?? DEFAULT_SMART_CAPTURE_STATUS,
  );
  const knownCaptureBlocksRef = useRef<{ lectureId: string | null; ids: Set<string> }>({
    lectureId: null,
    ids: new Set(),
  });

  const shellRootRef = useRef<HTMLDivElement | null>(null);
  const lecturePaneRef = useRef<HTMLElement | null>(null);
  const mobileDockRef = useRef<HTMLDivElement | null>(null);
  const mobileEditDockRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deepLinkAppliedRef = useRef<boolean>(false);
  const returnViewRef = useRef<Exclude<WorkspaceView, 'welcome'> | null>(null);
  const questionSeqRef = useRef<number>(0);
  const aiChatIntentSeqRef = useRef<number>(0);
  const allNoteTaskSearchSeqRef = useRef<number>(0);
  const prevSilencedRef = useRef<boolean>(false);
  const pendingCaptureOpRef = useRef<'start' | 'resume' | null>(null);

  const refreshAllNoteTaskHits = useCallback(async (
    lectureId: string | null,
    showLoading = true,
  ) => {
    const requestId = ++allNoteTaskSearchSeqRef.current;
    if (showLoading) setAllNoteSearch({ status: 'loading', lectureId });
    let hits: SearchHit[] | null = null;
    try {
      const reply = await doc.searchTasks();
      if (reply.ok) hits = Array.isArray(reply.data?.hits) ? reply.data.hits : [];
    } catch {
      // Rejected requests use the same error state as unsuccessful replies.
    }
    if (requestId !== allNoteTaskSearchSeqRef.current) return null;
    if (!hits) {
      setAllNoteSearch({ status: 'error', lectureId });
      pushToast({ kind: 'error', title: 'Could not search for tasks' });
      return null;
    }
    setAllNoteSearch({ status: 'ready', lectureId, hits });
    return hits;
  }, [doc.searchTasks, pushToast]);

  const cancelAllNoteTasks = useCallback(() => {
    allNoteTaskSearchSeqRef.current++;
    setAllNoteSearch({ status: 'idle' });
  }, []);

  const handleRemoteTaskToggle = useCallback(async (hit: SearchHit, lineIndex: number) => {
    const lectureId = doc.state.activeLectureId;
    const hits = await refreshAllNoteTaskHits(lectureId, false);
    if (!hits) return;
    // Inactive search results lack the full replacement history.
    if (readPrivateSearchMarkers(hit.lectureId)?.length !== 0) return;
    const latest = hits.find(({ lectureId, blockId }) => lectureId === hit.lectureId && blockId === hit.blockId);
    if (!latest || latest.snippet !== hit.snippet || latest.blockType !== hit.blockType) {
      pushToast({ kind: 'info', title: 'This task changed. Check the updated list.' });
      return;
    }
    const contentMd = toggleTaskLine(latest.snippet, latest.blockType, lineIndex);
    if (contentMd === null) return;
    const searchId = allNoteTaskSearchSeqRef.current;
    const reply = await doc.editBlock({
      lectureId: hit.lectureId,
      blockId: hit.blockId,
      contentMd,
    });
    if (!reply.ok) pushToast({ kind: 'error', title: 'Could not update task' });
    if (searchId === allNoteTaskSearchSeqRef.current) await refreshAllNoteTaskHits(lectureId, false);
  }, [doc.editBlock, doc.state.activeLectureId, pushToast, refreshAllNoteTaskHits]);
  const handleChangeEditorMode = useCallback(
    (nextMode: EditorMode) => {
      setEditorMode(nextMode);
      if (!isCompact && nextMode === 'edit') {
        setDesktopAskOpen(false);
      }
    },
    [isCompact],
  );

  const handleManualToggleStudioRail = useCallback(
    (nextOpen?: boolean) => {
      const resolved = typeof nextOpen === 'boolean' ? nextOpen : !studioRailOpen;
      if (resolved) {
        setDesktopAskOpen(false);
      }
      setStudioRailOpen(resolved);
    },
    [setStudioRailOpen, studioRailOpen],
  );

  const openMobileAskSheet = useCallback(() => {
    setStudioRailSheetOpen(false);
    setStudioControlsOpen(false);
    setMobileAskSheetOpen(true);
  }, []);

  const openMobileStudioRail = useCallback(() => {
    setMobileAskSheetOpen(false);
    setStudioControlsOpen(false);
    setStudioRailSheetOpen(true);
  }, []);

  const openMobileControls = useCallback(() => {
    setMobileAskSheetOpen(false);
    setStudioRailSheetOpen(false);
    setStudioControlsOpen(true);
  }, []);

  const seekFromWorkspace = useCallback(
    async (lectureId: string, positionMs: number) => {
      setReviewInterruptKey((key) => key + 1);
      const reply = await playback.seek(lectureId, positionMs);
      if (!reply.ok && reply.error?.code === 'NOT_FOUND') {
        pushToast({
          id: 'playback-no-audio',
          kind: 'info',
          title: t('playback.noAudioTitle'),
          description: t('playback.noAudioDesc'),
        });
      }
      return reply;
    },
    [playback, pushToast, t],
  );

  const togglePlayPauseFromWorkspace = useCallback(
    async (lectureId: string | null) => {
      const reply = await playback.togglePlayPause(lectureId);
      if (lectureId !== null && !reply.ok && reply.error?.code === 'NOT_FOUND') {
        pushToast({
          id: 'playback-no-audio',
          kind: 'info',
          title: t('playback.noAudioTitle'),
          description: t('playback.noAudioDesc'),
        });
      }
      return reply;
    },
    [playback, pushToast, t],
  );

  const {
    restoreAnchorBlockId,
    prepareStartAnchor,
    cancelPendingAnchor,
    handleSaveAnchor,
    handleAnchorRestored,
    clearAnchorForLecture,
    clearAnchorsForCourse,
  } = useScrollAnchorSession({
    runtime,
    hydrated: doc.hydrated,
    generation: doc.generation,
    activeLectureId: doc.state.activeLectureId,
    blocks: doc.state.blocks,
  });

  useEffect(() => {
    const initialAnchorBlockId = prepareStartAnchor();
    runtime.start(initialAnchorBlockId);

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
  }, [runtime, prepareStartAnchor, cancelPendingAnchor]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', vault.state.theme);
  }, [vault.state.theme]);

  useEffect(() => {
    saveUiPreferences({ lastActiveView: activeView });
  }, [activeView, saveUiPreferences]);

  // Apply URL deep-link query params once after initial state loads
  useEffect(() => {
    if (!doc.hydrated || deepLinkAppliedRef.current) return;
    deepLinkAppliedRef.current = true;
    if (typeof window === 'undefined') return;

    const params = new URLSearchParams(window.location.search);
    const viewParam = params.get('view');
    const courseParam = params.get('course')?.trim() ?? '';
    const lectureParam = params.get('lecture')?.trim() ?? '';
    const modeParam = params.get('mode')?.trim().toLowerCase() ?? '';
    const toolParam = parsePostSessionTool(params.get('tool'));
    if (toolParam) {
      setStudioTool(toolParam);
    }

    const matchedCourse = courseParam
      ? doc.state.courses.find((c) => c.id === courseParam) ?? null
      : null;
    const matchedLecture = lectureParam
      ? doc.state.lectures.find((l) => l.id === lectureParam) ?? null
      : null;

    if (viewParam === 'welcome') {
      setActiveView('welcome');
      return;
    }

    if (viewParam === 'home') {
      setActiveView('home');
      return;
    }

    if (viewParam === 'ai-chat') {
      setActiveView('ai-chat');
      return;
    }

    if (viewParam === 'course') {
      const targetCourseId =
        matchedCourse?.id ?? doc.state.activeCourseId ?? doc.state.courses[0]?.id ?? null;
      if (targetCourseId) {
        setViewingCourseId(targetCourseId);
        if (targetCourseId !== doc.state.activeCourseId) {
          void doc.selectCourse(targetCourseId);
        }
        if (modeParam === 'studio') {
          setCourseMode('studio');
        }
        setActiveView('course');
      } else {
        setActiveView('lecture');
      }
      return;
    }

    if (matchedLecture) {
      if (matchedLecture.id !== doc.state.activeLectureId) {
        void doc.selectLecture(matchedLecture.id);
      }
      if (modeParam === 'studio') {
        setLectureMode('studio');
      }
      setActiveView('lecture');
      return;
    }

    if (viewParam === 'lecture' && modeParam === 'studio') {
      setLectureMode('studio');
    }

    if (matchedCourse && matchedCourse.id !== doc.state.activeCourseId) {
      void doc.selectCourse(matchedCourse.id);
    }
  }, [
    doc,
    doc.hydrated,
    doc.state.courses,
    doc.state.lectures,
    doc.state.activeCourseId,
    doc.state.activeLectureId,
  ]);

  useEffect(() => {
    if (!isCompact) {
      setSidebarOpen(false);
      setStudioControlsOpen(false);
      setStudioRailSheetOpen(false);
      setMobileAskSheetOpen(false);
    } else {
      setDesktopAskOpen(false);
    }
  }, [isCompact]);

  useEffect(() => {
    setDesktopAskOpen(false);
    setMobileAskSheetOpen(false);
    setExternalRailToolPanel(null);
  }, [doc.state.activeLectureId]);

  useEffect(() => {
    if (!doc.state.activeLectureId) {
      setMobileAskSheetOpen(false);
      setDesktopAskOpen(false);
    }
  }, [doc.state.activeLectureId]);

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
    const previousCaptureState = previousCaptureStateRef.current;
    previousCaptureStateRef.current = capture.state.captureState;
    if (previousCaptureState === 'IDLE' && capture.state.captureState !== 'IDLE') {
      handleChangeEditorMode('live');
      setLectureMode('notes');
    }
    if (capture.state.captureState !== 'IDLE') {
      setMeetingCaptureNotice(null);
      setLectureMode('notes');
    }
  }, [capture.state.captureState, handleChangeEditorMode]);

  // Surface a helpful warning toast if microphone is paused by another app
  useEffect(() => {
    const silenced = capture.state.isSilenced;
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
  }, [capture.state.isSilenced, pushToast]);

  useHostNoticeToasts({
    notices: doc.notices,
    dismissNotice: doc.dismissNotice,
    pushToast,
    onOpenSettings: () => setSettingsOpen(true),
  });

  const reconciledLectures = useMemo(
    () =>
      reconcileLecturesForDisplay(doc.state.lectures, {
        captureState: capture.state.captureState,
        lectureId: capture.state.lectureId,
      }),
    [doc.state.lectures, capture.state.captureState, capture.state.lectureId],
  );

  const activeCourse = useMemo(
    () => doc.state.courses.find((c) => c.id === doc.state.activeCourseId) ?? null,
    [doc.state.courses, doc.state.activeCourseId],
  );

  const activeLecture = useMemo(
    () => reconciledLectures.find((l) => l.id === doc.state.activeLectureId) ?? null,
    [reconciledLectures, doc.state.activeLectureId],
  );

  const interruptedLecture = useMemo(() => {
    if (capture.state.captureState !== 'IDLE') return null;
    if (!activeLecture || activeLecture.status !== 'PAUSED') return null;
    if (dismissedInterruptedIds.has(activeLecture.id)) return null;
    return { id: activeLecture.id, title: activeLecture.title };
  }, [capture.state.captureState, activeLecture, dismissedInterruptedIds]);

  const exportCourse = useMemo(() => {
    if (activeLecture) {
      return doc.state.courses.find((c) => c.id === activeLecture.courseId) ?? activeCourse;
    }
    return activeCourse;
  }, [activeLecture, doc.state.courses, activeCourse]);

  const viewedCourse = useMemo(() => {
    if (viewingCourseId) {
      const found = doc.state.courses.find((c) => c.id === viewingCourseId);
      if (found) return found;
    }
    return activeCourse ?? doc.state.courses[0] ?? null;
  }, [viewingCourseId, doc.state.courses, activeCourse]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const themeColor = vault.state.theme === 'dark' ? '#0b0d12' : '#ffffff';
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.content = themeColor;
  }, [vault.state.theme]);

  // Fall back safely if the viewed course is deleted while on Course Detail
  useEffect(() => {
    if (activeView === 'course' && doc.hydrated && !viewedCourse) {
      setViewingCourseId(null);
      setActiveView(doc.state.courses.length > 0 ? 'home' : 'lecture');
    }
  }, [activeView, doc.hydrated, viewedCourse, doc.state.courses.length]);

  // Close Course Ask AI sheet whenever leaving CourseDetailView or switching courses
  useEffect(() => {
    if (courseAskCourseId !== null && (activeView !== 'course' || viewedCourse?.id !== courseAskCourseId)) {
      setCourseAskCourseId(null);
    }
  }, [activeView, courseAskCourseId, viewedCourse?.id]);

  // Keep Home Ask scope valid and close inspector when leaving Home or when library becomes empty
  useEffect(() => {
    if (
      homeAskScopeId !== LIBRARY_QA_SCOPE_ID &&
      !doc.state.courses.some((course) => course.id === homeAskScopeId)
    ) {
      setHomeAskScopeId(LIBRARY_QA_SCOPE_ID);
    }
  }, [doc.state.courses, homeAskScopeId]);

  useEffect(() => {
    if (homeAskOpen && (activeView !== 'home' || doc.state.lectures.length === 0)) {
      setHomeAskOpen(false);
    }
  }, [activeView, doc.state.lectures.length, homeAskOpen]);

  // Keep URL view params aligned with active workspace view so browser F5 stays on Home / Course / Lecture
  useEffect(() => {
    if (!doc.hydrated || !deepLinkAppliedRef.current || typeof window === 'undefined') return;
    try {
      const url = new URL(window.location.href);
      if (activeView === 'home') {
        url.searchParams.set('view', 'home');
        url.searchParams.delete('course');
        url.searchParams.delete('lecture');
      } else if (activeView === 'course') {
        url.searchParams.set('view', 'course');
        if (viewedCourse?.id) {
          url.searchParams.set('course', viewedCourse.id);
        } else {
          url.searchParams.delete('course');
        }
        url.searchParams.delete('lecture');
      } else if (activeView === 'welcome') {
        url.searchParams.set('view', 'welcome');
        url.searchParams.delete('course');
        url.searchParams.delete('lecture');
      } else {
        url.searchParams.delete('view');
        url.searchParams.delete('course');
        url.searchParams.delete('lecture');
      }
      const nextRelative = `${url.pathname}${url.search}${url.hash}`;
      const currentRelative = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextRelative !== currentRelative) {
        window.history.replaceState(window.history.state, '', nextRelative);
      }
    } catch {
      // Ignore restricted or opaque origins where history.replaceState is unavailable
    }
  }, [activeView, doc.hydrated, viewedCourse?.id]);

  // Check whether recorded/imported audio is available when Export modal opens
  useEffect(() => {
    if (!exportModalOpen || !activeLecture) {
      setSavedAudioAvailable(false);
      return;
    }
    let cancelled = false;
    void doc.getAudioBlob(activeLecture.id).then((blob) => {
      if (!cancelled) {
        setSavedAudioAvailable(blob !== null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [exportModalOpen, activeLecture, doc]);

  const openGlobalSearch = useCallback((initialQuery?: string) => {
    setSidebarOpen(false);
    setGlobalSearchInitialQuery(initialQuery);
    setGlobalSearchOpen(true);
  }, []);

  const closeGlobalSearch = useCallback(() => {
    setGlobalSearchOpen(false);
    setGlobalSearchInitialQuery(undefined);
    if ((runtime.read().document.searchQuery ?? '').length > 0) {
      void doc.search('');
    }
  }, [doc, runtime]);

  const openSessionFind = useCallback(() => {
    setSessionFindOpen(true);
    setSessionFindFocusNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    setSessionFindOpen(false);
  }, [activeView, doc.state.activeLectureId]);

  const handleDocumentUndo = useCallback(async () => {
    const res = await docHistory.undo();
    if (res.ok) {
      setEditorForceSyncNonce((n) => n + 1);
      pushToast({
        id: 'history-feedback',
        kind: 'info',
        title: t('history.undoneToast'),
      });
    }
  }, [docHistory, pushToast, t]);

  const handleDocumentRedo = useCallback(async () => {
    const res = await docHistory.redo();
    if (res.ok) {
      setEditorForceSyncNonce((n) => n + 1);
      pushToast({
        id: 'history-feedback',
        kind: 'info',
        title: t('history.redoneToast'),
      });
    }
  }, [docHistory, pushToast, t]);

  const restoreDeletedQueueRef = useRef<Promise<void>>(Promise.resolve());
  const handleRestoreDeletedBlocks = useCallback(
    (request: RestoreDeletedBlocksArg): Promise<void> => {
      const run = async () => {
        const isSameLecture = () => runtime.read().document.activeLectureId === request.lectureId;
        if (!isSameLecture()) return;

        const restoredDeleted = await runBoundedUndoSteps(
          request.restoredBlockIds.length,
          () => areAllBlocksPresent(runtime.read().document.blocks, request.restoredBlockIds),
          isSameLecture,
          docHistory.undo,
        );
        const revertedModified = await runBoundedUndoSteps(
          request.modifiedPayloads.length,
          () =>
            request.modifiedPayloads.every((payload) =>
              doesBlockMatchPayload(runtime.read().document.blocks, payload),
            ),
          isSameLecture,
          docHistory.undo,
        );

        if (!isSameLecture()) return;
        const currentBlocks = runtime.read().document.blocks;
        for (const payload of request.modifiedPayloads) {
          if (!doesBlockMatchPayload(currentBlocks, payload)) {
            await doc.editBlock(payload);
          }
        }
        for (const blockId of request.deletedBlockIds) {
          await doc.deleteBlock(request.lectureId, blockId);
        }

        if (restoredDeleted || revertedModified) {
          setEditorForceSyncNonce((n) => n + 1);
          pushToast({
            id: 'history-feedback',
            kind: 'info',
            title: t('history.undoneToast'),
          });
        }
      };
      const next = restoreDeletedQueueRef.current.then(run, run);
      restoreDeletedQueueRef.current = next;
      return next;
    },
    [doc, docHistory.undo, pushToast, runtime, t],
  );

  const handleDeleteBlockWithUndo = useCallback(
    async (lectureId: string, blockId: string): Promise<IntentReply> => {
      const reply = await doc.deleteBlock(lectureId, blockId);
      if (reply.ok) {
        pushToast({
          id: 'block-deleted',
          kind: 'info',
          title: t('history.sectionDeleted'),
          ...(docHistory.supported
            ? {
                action: {
                  label: t('history.undo'),
                  onClick: () => {
                    void handleDocumentUndo();
                  },
                },
              }
            : {}),
        });
      }
      return reply;
    },
    [doc, docHistory.supported, handleDocumentUndo, pushToast, t],
  );

  // Global keyboard shortcuts: Ctrl/Cmd+K Global Search, Ctrl/Cmd+F Find, Ctrl/Cmd+Shift+E Edit, Ctrl/Cmd+Z/Y Undo/Redo
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (document.querySelector('[data-testid="onboarding-portal"]')) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();

      if (key === 'k') {
        if (activeView === 'welcome') return;
        if (
          !globalSearchOpen &&
          document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')
        ) {
          return;
        }
        event.preventDefault();
        setGlobalSearchOpen((wasOpen) => {
          if (wasOpen) {
            setGlobalSearchInitialQuery(undefined);
            if ((runtime.read().document.searchQuery ?? '').length > 0) {
              void doc.search('');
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
        if (!doc.state.activeLectureId) return;
        if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) {
          return;
        }
        event.preventDefault();
        openSessionFind();
        return;
      }

      if (
        (key === 'z' || key === 'y') &&
        !event.altKey &&
        activeView === 'lecture' &&
        lectureMode === 'notes' &&
        doc.state.activeLectureId
      ) {
        if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) {
          return;
        }
        const target = event.target as HTMLElement | null;
        if (target) {
          const tag = target.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
            return;
          }
          if (target.isContentEditable && !target.closest('.ProseMirror')) {
            return;
          }
        }
        const isRedo = key === 'y' || (key === 'z' && event.shiftKey);
        if (isRedo) {
          if (editorMode === 'edit' && activeEditor && !activeEditor.isDestroyed && activeEditor.can().redo()) {
            return;
          }
          if (docHistory.state.canRedo) {
            event.preventDefault();
            void handleDocumentRedo();
          }
        } else {
          if (editorMode === 'edit' && activeEditor && !activeEditor.isDestroyed && activeEditor.can().undo()) {
            return;
          }
          if (docHistory.state.canUndo) {
            event.preventDefault();
            void handleDocumentUndo();
          }
        }
        return;
      }

      if (key === 'e' && event.shiftKey && !event.altKey && activeView === 'lecture') {
        if (!doc.state.activeLectureId) return;
        if (capture.state.captureState === 'FINALIZING' || pendingCaptureOp !== null) return;
        if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) {
          return;
        }
        const target = event.target as HTMLElement | null;
        if (target) {
          const tag = target.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
            return;
          }
          if (target.isContentEditable && !target.closest('.ProseMirror')) {
            return;
          }
        }
        event.preventDefault();
        handleChangeEditorMode(editorMode === 'edit' ? 'live' : 'edit');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    activeEditor,
    activeView,
    capture.state.captureState,
    doc,
    docHistory.state.canRedo,
    docHistory.state.canUndo,
    editorMode,
    globalSearchOpen,
    handleChangeEditorMode,
    handleDocumentRedo,
    handleDocumentUndo,
    lectureMode,
    openSessionFind,
    pendingCaptureOp,
    runtime,
  ]);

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
  }, [activeView, doc.state.activeLectureId, doc.state.blocks.length]);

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
    () => reconciledLectures.filter((l) => l.courseId === doc.state.activeCourseId),
    [reconciledLectures, doc.state.activeCourseId],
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

  const openHomeView = useCallback(() => {
    setSidebarOpen(false);
    setStudioControlsOpen(false);
    setHomeLibraryTab('all');
    setActiveView('home');
  }, []);

  const openStarredHomeView = useCallback(() => {
    setSidebarOpen(false);
    setStudioControlsOpen(false);
    setHomeLibraryTab('starred');
    setActiveView('home');
  }, [setActiveView]);

  const openAiChatView = useCallback(
    (intent?: AiChatLaunchIntent) => {
      setSidebarOpen(false);
      setStudioControlsOpen(false);
      setHomeAskOpen(false);
      setCourseAskCourseId(null);
      if (intent) {
        aiChatIntentSeqRef.current += 1;
        setAiChatLaunchIntent({ nonce: aiChatIntentSeqRef.current, intent });
      }
      setActiveView('ai-chat');
    },
    [setActiveView],
  );

  const openCourseDetail = useCallback(
    (courseId: string) => {
      setSidebarOpen(false);
      setStudioControlsOpen(false);
      setCourseMode('lectures');
      setViewingCourseId(courseId);
      if (courseId !== runtime.read().document.activeCourseId) {
        void doc.selectCourse(courseId);
      }
      setActiveView('course');
    },
    [doc, runtime],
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
    const courses = runtime.read().document.courses;
    const target = returnViewRef.current ?? (courses.length > 0 ? 'home' : 'lecture');
    returnViewRef.current = null;
    if (target === 'course' && courses.length === 0) {
      setActiveView('lecture');
      return;
    }
    setActiveView(target);
  }, [runtime]);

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
      handleChangeEditorMode('live');
      setLectureMode('notes');
      setReturnToStudioBanner(null);
      void doc.selectLecture(lectureId);
      setActiveView('lecture');
    },
    [doc, handleChangeEditorMode, setActiveView],
  );

  const handleAskQuestion = useCallback(
    async (lectureId: string, question: string): Promise<QaTurn[]> => {
      try {
        const reply = await doc.runAssistant({ action: 'ask', lectureId, question });
        if (!reply.ok) {
          throw new Error(
            reply.error?.userMessage ?? 'Session questions are not available right now.',
          );
        }
        const data = reply.data as { qaTurns?: QaTurn[] } | undefined;
        const turns = Array.isArray(data?.qaTurns)
          ? data.qaTurns
          : runtime.read().document.qaTurns;
        if (turns.at(-1)?.appliedEdit) {
          handleChangeEditorMode('live');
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
    [doc, handleChangeEditorMode, pushToast, runtime],
  );

  // Tracked per lecture: switching to another session mid-build must not leave
  // the new one showing a spinner or holding its button disabled.
  const [studyRecapBuildingLectureId, setStudyRecapBuildingLectureId] = useState<string | null>(null);
  const studyRecapBuildingRef = useRef<string | null>(null);

  /**
   * Writes the recap with the ordinary block intents. Used when the assistant
   * answered the recap prompt without touching the note — the desktop and
   * Android hosts only answer questions, so a recap asked through them would
   * leave a reply and no recap blocks.
   */
  const applyStudyRecapThroughBlocks = useCallback(
    async (lectureId: string): Promise<QaTurn[]> => {
      const snapshot = runtime.read();
      if (snapshot.document.activeLectureId !== lectureId) {
        return snapshot.document.qaTurns;
      }
      const lecture = snapshot.document.lectures.find((item) => item.id === lectureId) ?? null;
      const plan = planStudyRecapBlocks(snapshot.document.blocks, lecture?.title ?? 'this session');
      for (const blockId of plan.retractIds) {
        // The store rejects a locked block; surface a real failure instead of
        // piling a second recap on top of one that could not be cleared.
        const reply = await doc.deleteBlock(lectureId, blockId);
        if (!reply.ok) {
          throw new Error(reply.error?.userMessage ?? 'Could not replace the old recap.');
        }
      }
      // Append to the end of the note: `null` asks the host to place the block
      // itself, which keeps the order correct even when a projection delta is
      // still in flight (an IME pause, a Tauri round trip).
      for (const spec of plan.blocks) {
        const reply = await doc.createBlock({
          lectureId,
          afterBlockId: null,
          type: spec.type,
          contentMd: spec.contentMd,
        });
        if (!reply.ok) throw new Error(reply.error?.userMessage ?? 'Could not write the recap.');
      }
      return runtime.read().document.qaTurns;
    },
    [doc, runtime],
  );

  const handleBuildStudyRecap = useCallback(
    async (lectureId: string): Promise<QaTurn[]> => {
      if (studyRecapBuildingRef.current !== null) return runtime.read().document.qaTurns;
      studyRecapBuildingRef.current = lectureId;
      setStudyRecapBuildingLectureId(lectureId);
      try {
        // A bridged host (Desktop, Android) cannot apply note ops inside an
        // assistant turn: sending it the recap token would store a raw machine
        // string and leave an orphan reply with no recap. Write the blocks here
        // instead, through the intents those hosts do support.
        if (!runtime.assistantEditsNotes) {
          await applyStudyRecapThroughBlocks(lectureId);
          pushToast({
            kind: 'success',
            title: 'Study recap added',
            description: 'The recap is at the end of your notes.',
          });
          return runtime.read().document.qaTurns;
        }
        const turns = await handleAskQuestion(lectureId, STUDY_RECAP_PROMPT);
        // The recap arrived if an assistant turn carries an applied edit.
        const lastTurn = turns.at(-1);
        if (lastTurn?.appliedEdit) return turns;
        // A host that answered without touching the note still gets a recap,
        // but only if the reader is on the same session.
        if (runtime.read().document.activeLectureId !== lectureId) return turns;
        await applyStudyRecapThroughBlocks(lectureId);
        pushToast({
          kind: 'success',
          title: 'Study recap added',
          description: 'The recap is at the end of your notes.',
        });
        return runtime.read().document.qaTurns;
      } catch (err) {
        const fallback = 'Could not build the recap right now.';
        pushToast({
          kind: 'error',
          title: 'Could not build the recap',
          description: sanitizePlainError(err instanceof Error ? err.message : fallback, fallback),
        });
        throw err;
      } finally {
        studyRecapBuildingRef.current = null;
        setStudyRecapBuildingLectureId(null);
      }
    },
    [applyStudyRecapThroughBlocks, handleAskQuestion, pushToast, runtime],
  );

  const handleUndoQaEdit = useCallback(
    (lectureId: string, actionId: string): boolean => {
      void doc.runAssistant({ action: 'undoQa', lectureId, actionId }).then((reply) => {
        const undone =
          reply.ok && (reply.data as { undone?: boolean } | undefined)?.undone === true;
        if (undone) {
          setEditorForceSyncNonce((n) => n + 1);
          pushToast({
            id: 'history-feedback',
            kind: 'info',
            title: t('lectureAssistantPanel.restored'),
          });
        } else {
          pushToast({
            id: 'history-feedback',
            kind: 'info',
            title: t('history.unavailableUndo'),
          });
        }
      });
      return true;
    },
    [doc, pushToast, t],
  );

  const handleClearQa = useCallback(
    (lectureId: string) => {
      void doc.runAssistant({ action: 'clearQa', lectureId });
    },
    [doc],
  );

  const runBooleanAssistantAction = useCallback(
    async (
      action: 'polish' | 'rebuild',
      lectureId: string,
      errorTitle: string,
      errorFallback: string,
    ): Promise<boolean> => {
      const reply = await doc.runAssistant({ action, lectureId });
      if (!reply.ok) {
        pushToast({
          kind: 'error',
          title: errorTitle,
          description: sanitizePlainError(reply.error?.userMessage, errorFallback),
        });
        return false;
      }
      const data = reply.data as { updated?: boolean } | undefined;
      return data?.updated ?? true;
    },
    [doc, pushToast],
  );

  const handlePolishLecture = useCallback(
    (lectureId: string): Promise<boolean> =>
      runBooleanAssistantAction(
        'polish',
        lectureId,
        'Could not polish notes',
        'Could not polish notes right now.',
      ),
    [runBooleanAssistantAction],
  );

  const handleRebuildFromAudio = useCallback(
    (lectureId: string): Promise<boolean> =>
      runBooleanAssistantAction(
        'rebuild',
        lectureId,
        'Could not rebuild notes',
        'Could not rebuild notes right now.',
      ),
    [runBooleanAssistantAction],
  );

  const handleSelectCaptureSource = useCallback(
    (sourceId: string) => {
      const nextKind = runtime
        .read()
        .capture.captureSources.find((source) => source.id === sourceId)?.kind;
      if (nextKind !== 'meeting') {
        setMeetingCaptureNotice(null);
        setMeetingNoticeTarget(null);
      }
      void capture.selectSource(sourceId);
    },
    [capture, runtime],
  );

  const handleStartLecture = useCallback(
    (courseId: string, sourceId = capture.state.activeSourceId) => {
      const captureSnap = runtime.read().capture;
      if (pendingCaptureOpRef.current !== null || captureSnap.captureState !== 'IDLE') {
        return;
      }
      const resolvedSourceId = sourceId ?? captureSnap.activeSourceId;
      const resolvedSourceKind: CaptureSourceKind =
        captureSnap.captureSources.find((source) => source.id === resolvedSourceId)?.kind ?? 'mic';
      setMeetingCaptureNotice(null);
      setMeetingNoticeTarget(null);
      setNewLecturePrompt(null);
      setPendingCaptureSourceKind(resolvedSourceKind);
      if (isCompact) {
        setSidebarOpen(false);
      }
      handleChangeEditorMode('live');
      setActiveView('lecture');
      pendingCaptureOpRef.current = 'start';
      setPendingCaptureOp('start');
      const id = 'recording-status';
      if (resolvedSourceKind === 'meeting') {
        pushToast({
          id,
          kind: 'info',
          title: 'Select a screen to record',
          description: 'Not recording yet. Choose your meeting tab or screen with audio enabled.',
          durationMs: 0,
        });
      }
      const targetCourse = runtime.read().document.courses.find((c) => c.id === courseId);
      void capture
        .start({ courseId, sourceId })
        .then((reply) => {
          if (!reply.ok) {
            const plainErr = sanitizePlainError(
              reply.error?.userMessage,
              resolvedSourceKind === 'meeting'
                ? 'No screen was selected. Choose a browser tab or screen with audio enabled to record your meeting.'
                : 'Could not start recording right now.',
            );
            if (resolvedSourceKind === 'meeting') {
              setMeetingCaptureNotice(plainErr);
              setMeetingNoticeTarget({ kind: 'start', courseId });
            }
            pushToast({
              id,
              kind: 'error',
              title: 'Recording could not start',
              description: plainErr,
            });
            return;
          }
          setMeetingCaptureNotice(null);
          setMeetingNoticeTarget(null);
          if (runtime.read().capture.captureState !== 'RECORDING') {
            return;
          }
          pushToast({
            id,
            kind: 'info',
            icon: 'recording',
            title: 'Recording started',
            description: targetCourse?.title,
            livePulse: true,
          });
        })
        .catch((err) => {
          const plainErr = sanitizePlainError(
            err instanceof Error ? err.message : undefined,
            'Could not start recording right now.',
          );
          if (resolvedSourceKind === 'meeting') {
            setMeetingCaptureNotice(plainErr);
            setMeetingNoticeTarget({ kind: 'start', courseId });
          }
          pushToast({
            id,
            kind: 'error',
            title: 'Recording could not start',
            description: plainErr,
          });
        })
        .finally(() => {
          if (pendingCaptureOpRef.current === 'start') {
            pendingCaptureOpRef.current = null;
            setPendingCaptureOp(null);
          }
          setPendingCaptureSourceKind(null);
        });
    },
    [capture, handleChangeEditorMode, isCompact, pushToast, runtime, setActiveView],
  );

  const handleDismissInterrupted = useCallback((lectureId: string) => {
    setDismissedInterruptedIds((prev) => {
      const next = new Set(prev);
      next.add(lectureId);
      return next;
    });
  }, []);

  const handleResumeLecture = useCallback(
    (lectureId: string) => {
      const captureSnap = runtime.read().capture;
      if (
        pendingCaptureOpRef.current !== null ||
        captureSnap.captureState === 'FINALIZING'
      ) {
        return;
      }
      if (isCompact) {
        setSidebarOpen(false);
      }
      handleChangeEditorMode('live');
      setActiveView('lecture');
      pendingCaptureOpRef.current = 'resume';
      setPendingCaptureOp('resume');
      const target = runtime.read().document.lectures.find((l) => l.id === lectureId);
      const wasIdle = captureSnap.captureState === 'IDLE';
      const resolvedSourceKind: CaptureSourceKind =
        captureSnap.captureSources.find((source) => source.id === captureSnap.activeSourceId)
          ?.kind ?? 'mic';
      if (wasIdle && resolvedSourceKind === 'meeting') {
        setMeetingCaptureNotice(null);
        setMeetingNoticeTarget(null);
        setPendingCaptureSourceKind('meeting');
        pushToast({
          id: 'recording-status',
          kind: 'info',
          title: 'Select a screen to record',
          description: 'Not recording yet. Choose your meeting tab or screen with audio enabled.',
          durationMs: 0,
        });
      }
      void capture
        .resume(lectureId)
        .then((reply) => {
          if (!reply.ok) {
            const plainErr = sanitizePlainError(
              reply.error?.userMessage,
              wasIdle && resolvedSourceKind === 'meeting'
                ? 'No screen was selected. Choose a browser tab or screen with audio enabled to record your meeting.'
                : 'Could not continue this lecture right now.',
            );
            if (wasIdle && resolvedSourceKind === 'meeting') {
              setMeetingCaptureNotice(plainErr);
              setMeetingNoticeTarget({ kind: 'resume', lectureId });
            }
            pushToast({
              id: wasIdle && resolvedSourceKind === 'meeting' ? 'recording-status' : undefined,
              kind: 'error',
              title: 'Could not continue recording',
              description: plainErr,
            });
            return;
          }
          setMeetingCaptureNotice(null);
          setMeetingNoticeTarget(null);
          setDismissedInterruptedIds((prev) => {
            if (!prev.has(lectureId)) return prev;
            const next = new Set(prev);
            next.delete(lectureId);
            return next;
          });
          if (!wasIdle) return;
          const nextCaptureState = runtime.read().capture.captureState;
          if (nextCaptureState === 'RECORDING') {
            pushToast({
              id: 'recording-status',
              kind: 'info',
              icon: 'recording',
              title: 'Recording resumed',
              description: target?.title,
              livePulse: true,
            });
            return;
          }
          if (nextCaptureState === 'PAUSED') {
            return;
          }
          pushToast({
            kind: 'info',
            title: 'Could not continue recording',
            description: 'Continuing this session is not available on this device yet.',
          });
        })
        .catch((err) => {
          const plainErr = sanitizePlainError(
            err instanceof Error ? err.message : undefined,
            'Could not continue this lecture right now.',
          );
          if (wasIdle && resolvedSourceKind === 'meeting') {
            setMeetingCaptureNotice(plainErr);
            setMeetingNoticeTarget({ kind: 'resume', lectureId });
          }
          pushToast({
            kind: 'error',
            title: 'Could not continue recording',
            description: plainErr,
          });
        })
        .finally(() => {
          if (pendingCaptureOpRef.current === 'resume') {
            pendingCaptureOpRef.current = null;
            setPendingCaptureOp(null);
          }
          if (wasIdle && resolvedSourceKind === 'meeting') {
            setPendingCaptureSourceKind(null);
          }
        });
    },
    [capture, handleChangeEditorMode, isCompact, pushToast, runtime, setActiveView],
  );

  const isNativeHost = hasTauriHostLink() || hasAndroidHostLink() || hasWebKitHostLink();
  const browserTabAudioSupport = detectBrowserTabAudioSupport({ isNativeHost });
  const micCaptureSource = useMemo(
    () =>
      capture.state.captureSources.find((source) => source.kind === 'mic') ??
      capture.state.captureSources[0] ??
      null,
    [capture.state.captureSources],
  );
  const meetingTabAudioUnsupported =
    isTabAudioUnsupportedNotice(meetingCaptureNotice) || !browserTabAudioSupport.supported;

  const handleRequestNewLecture = useCallback(
    (courseId: string, allowCourseChange = false) => {
      const captureSnap = runtime.read().capture;
      if (pendingCaptureOpRef.current !== null || captureSnap.captureState !== 'IDLE') {
        return;
      }
      if (captureSnap.captureSources.length > 1) {
        setNewLecturePrompt({ courseId, allowCourseChange });
        return;
      }
      handleStartLecture(courseId);
    },
    [handleStartLecture, runtime],
  );

  const handleRequestLectureForCourse = useCallback(
    (courseId: string) => {
      handleRequestNewLecture(courseId, false);
    },
    [handleRequestNewLecture],
  );

  const handleConfirmNewLectureMode = useCallback(
    (courseId: string, sourceId: string, options?: NewLectureStartOptions) => {
      setNewLecturePrompt(null);
      runtime.setCaptureStyleOverride?.(options?.sessionStyleOverride ?? null);
      if (courseId !== runtime.read().document.activeCourseId) {
        void doc.selectCourse(courseId);
      }
      handleStartLecture(courseId, sourceId);
    },
    [doc, handleStartLecture, runtime],
  );

  const handleContinueWithMicrophone = useCallback(
    (lectureId: string) => {
      if (!micCaptureSource) return;
      const captureSnap = runtime.read().capture;
      if (
        pendingCaptureOpRef.current !== null ||
        captureSnap.captureState === 'FINALIZING'
      ) {
        return;
      }
      pendingCaptureOpRef.current = 'resume';
      setPendingCaptureOp('resume');
      setMeetingCaptureNotice(null);
      setMeetingNoticeTarget(null);
      void capture
        .selectSource(micCaptureSource.id)
        .then((reply) => {
          if (pendingCaptureOpRef.current === 'resume') {
            pendingCaptureOpRef.current = null;
            setPendingCaptureOp(null);
          }
          if (!reply.ok) {
            pushToast({
              kind: 'error',
              title: 'Could not continue recording',
              description: sanitizePlainError(
                reply.error?.userMessage,
                'Could not continue this lecture right now.',
              ),
            });
            return;
          }
          handleResumeLecture(lectureId);
        })
        .catch((err) => {
          if (pendingCaptureOpRef.current === 'resume') {
            pendingCaptureOpRef.current = null;
            setPendingCaptureOp(null);
          }
          pushToast({
            kind: 'error',
            title: 'Could not continue recording',
            description: sanitizePlainError(
              err instanceof Error ? err.message : undefined,
              'Could not continue this lecture right now.',
            ),
          });
        });
    },
    [capture, handleResumeLecture, micCaptureSource, pushToast, runtime],
  );

  const handleFallbackToMicrophone = useCallback(() => {
    if (!micCaptureSource) return;
    if (meetingNoticeTarget?.kind === 'resume') {
      handleContinueWithMicrophone(meetingNoticeTarget.lectureId);
      return;
    }
    const targetCourseId =
      meetingNoticeTarget?.kind === 'start' ? meetingNoticeTarget.courseId : activeCourse?.id;
    if (!targetCourseId) return;
    handleStartLecture(targetCourseId, micCaptureSource.id);
  }, [
    activeCourse?.id,
    handleContinueWithMicrophone,
    handleStartLecture,
    meetingNoticeTarget,
    micCaptureSource,
  ]);

  const handleRetryMeetingCapture = useCallback(() => {
    if (meetingNoticeTarget?.kind === 'resume') {
      handleResumeLecture(meetingNoticeTarget.lectureId);
      return;
    }
    const targetCourseId =
      meetingNoticeTarget?.kind === 'start' ? meetingNoticeTarget.courseId : activeCourse?.id;
    if (!targetCourseId) return;
    const meetingSourceId =
      capture.state.captureSources.find((source) => source.kind === 'meeting')?.id ??
      capture.state.activeSourceId;
    handleStartLecture(targetCourseId, meetingSourceId);
  }, [
    activeCourse?.id,
    capture.state.activeSourceId,
    capture.state.captureSources,
    handleResumeLecture,
    handleStartLecture,
    meetingNoticeTarget,
  ]);

  const meetingTabAudioFallback = useMemo(() => {
    if (
      browserTabAudioSupport.supported ||
      !browserTabAudioSupport.shortHint ||
      !activeCourse ||
      !micCaptureSource
    ) {
      return null;
    }
    return {
      hint: browserTabAudioSupport.shortHint,
      onRecordWithMicrophone: () => handleStartLecture(activeCourse.id, micCaptureSource.id),
      onContinueWithMicrophone: handleContinueWithMicrophone,
    };
  }, [
    activeCourse,
    browserTabAudioSupport.shortHint,
    browserTabAudioSupport.supported,
    handleContinueWithMicrophone,
    handleStartLecture,
    micCaptureSource,
  ]);

  useMeetingRecordingPrompt({
    enabled: preferences.autoRecordMeetings,
    ready: capture.state.captureState === 'IDLE' && pendingCaptureSourceKind === null,
    courseId: activeCourse?.id ?? doc.state.courses[0]?.id ?? null,
    sourceId: capture.state.captureSources.find((source) => source.kind === 'meeting')?.id,
    onRecord: handleStartLecture,
  });

  const handleStopLectureWithFeedback = useCallback(
    (lectureId: string) => {
      const target = runtime.read().document.lectures.find((l) => l.id === lectureId);
      const wasIdle = runtime.read().capture.captureState === 'IDLE';
      void capture
        .stop(lectureId)
        .then((reply) => {
          if (!reply.ok) {
            pushToast({
              kind: 'error',
              title: 'Could not end recording',
              description: sanitizePlainError(
                reply.error?.userMessage,
                'Could not finish this lecture right now.',
              ),
            });
            return;
          }
          const updated = runtime.read().document.lectures.find((l) => l.id === lectureId);
          if (wasIdle && updated && updated.status !== 'COMPLETED') {
            pushToast({
              kind: 'info',
              title: 'Could not end recording',
              description: 'Finishing paused sessions is not available on this device yet.',
            });
            return;
          }
          clearAnchorForLecture(lectureId);
          const stopData = reply.data as { noSpeechDetected?: boolean } | undefined;
          if (stopData?.noSpeechDetected) {
            pushToast({
              id: 'recording-status',
              kind: 'info',
              title: t('toast.noSpeechDetectedTitle'),
              description: t('toast.noSpeechDetectedDesc'),
            });
            return;
          }
          pushToast({
            id: 'recording-status',
            kind: 'success',
            icon: 'check',
            title: 'Recording ended',
            description: target?.title,
          });
        })
        .catch((err) => {
          pushToast({
            kind: 'error',
            title: 'Could not end recording',
            description: sanitizePlainError(
              err instanceof Error ? err.message : undefined,
              'Could not finish this lecture right now.',
            ),
          });
        });
    },
    [capture, clearAnchorForLecture, pushToast, runtime, t],
  );

  const handleDeleteLecture = useCallback(
    async (lectureId: string): Promise<boolean> => {
      try {
        const reply = await doc.deleteLecture(lectureId);
        if (!reply.ok) {
          pushToast({
            kind: 'error',
            title: 'Could not delete session',
            description: reply.error?.userMessage ?? 'Try again.',
          });
          return false;
        }
        clearAnchorForLecture(lectureId);
        clearPrivateNotes(lectureId);
        clearAskSuggestions(lectureId);
        void runtime.studioArtifacts?.deleteScopeArtifacts('lecture', lectureId);
        return true;
      } catch {
        pushToast({
          kind: 'error',
          title: 'Could not delete session',
          description: 'Try again.',
        });
        return false;
      }
    },
    [clearAnchorForLecture, clearPrivateNotes, doc, pushToast],
  );

  const handleToggleSessionSidebar = useCallback(() => {
    setSessionSidebarOpen((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SESSION_SIDEBAR_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // Preference is best-effort; ignore storage failures.
      }
      return next;
    });
  }, []);

  const handleRenameLecture = useCallback(
    (lectureId: string, title: string) => {
      void doc.renameLecture(lectureId, title).then((reply) => {
        if (!reply.ok) {
          pushToast({
            kind: 'error',
            title: 'Could not rename session',
            description: reply.error.userMessage,
          });
        }
      });
    },
    [doc, pushToast],
  );

  const handleDeleteLectures = useCallback(
    async (lectureIds: readonly string[]): Promise<void> => {
      const results = await Promise.all(lectureIds.map((id) => handleDeleteLecture(id)));
      const okCount = results.filter(Boolean).length;
      if (okCount > 0) {
        pushToast({
          kind: 'info',
          title: okCount === lectureIds.length ? `${okCount} sessions deleted` : 'Some sessions could not be deleted',
          description: okCount === lectureIds.length ? undefined : 'Only completed sessions can be deleted.',
        });
      }
    },
    [handleDeleteLecture, pushToast],
  );

  const handleDeleteCourse = useCallback(
    (courseId: string) => {
      clearAnchorsForCourse(courseId, doc.state.activeCourseId, doc.state.lectures);
      runtime.courseQa?.clearCourseQa(courseId);
      runtime.courseQa?.clearCourseQa(LIBRARY_QA_SCOPE_ID);
      setCourseAskCourseId((curr) => (curr === courseId ? null : curr));
      setHomeAskScopeId((curr) => (curr === courseId ? LIBRARY_QA_SCOPE_ID : curr));
      const lectureIds = doc.state.lectures.filter((lecture) => lecture.courseId === courseId).map(({ id }) => id);
      void doc.deleteCourse(courseId).then((reply) => {
        if (reply.ok) {
          void runtime.studioArtifacts?.deleteScopeArtifacts('course', courseId);
          lectureIds.forEach((id) => {
            clearPrivateNotes(id);
            clearAskSuggestions(id);
            void runtime.studioArtifacts?.deleteScopeArtifacts('lecture', id);
          });
        }
      });
    },
    [clearAnchorsForCourse, doc, runtime],
  );

  const handleCreateBlankNote = useCallback(
    (courseId: string) => {
      const createdId = doc.createBlankLecture(courseId);
      if (createdId) {
        setSidebarOpen(false);
        setActiveView('lecture');
        handleChangeEditorMode('edit');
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
    [doc, handleChangeEditorMode, pushToast, setActiveView],
  );

  const handleImportAudioFile = useCallback(
    async (courseId: string, file: File) => {
      const validated = validateImportedAudioFile(file);
      const video = validated.ok && Boolean(validated.videoExtension);
      const title = t(video ? 'fileImport.couldNotImportVideo' : 'fileImport.couldNotImportAudio');
      if (!validated.ok) {
        pushToast({
          kind: 'error',
          title,
          description: localizeFileImportError({ language, t }, validated.reason, 'fileImport.importFailed'),
        });
        return;
      }
      if (!runtime.canImportAudioFile) {
        pushToast({
          kind: 'error',
          title,
          description: t('fileImport.openLocalApp'),
        });
        return;
      }
      pushToast({
        kind: 'info',
        title: t(video ? 'fileImport.importingVideo' : 'home.importingAudio'),
        description: validated.filename,
      });
      try {
        const importedId = await doc.importAudioFile(courseId, file);
        if (importedId) {
          setSidebarOpen(false);
          handleChangeEditorMode('live');
          setActiveView('lecture');
          pushToast({
            kind: 'success',
            title: t(video ? 'fileImport.videoImported' : 'fileImport.audioImported'),
            description: validated.filename,
          });
          return;
        }
        pushToast({
          kind: 'error',
          title,
          description: t('fileImport.fileUnreadable'),
        });
      } catch (err) {
        pushToast({
          kind: 'error',
          title,
          description: localizeFileImportError(
            { language, t }, sanitizePlainError(err instanceof Error ? err.message : String(err), ''),
            'fileImport.fileUnreadable',
          ),
        });
      }
    },
    [doc, handleChangeEditorMode, language, pushToast, runtime, t],
  );

  const openCourseFileImport = (courseId: string, fromHome: boolean) => {
    if (isCapturing) {
      pushToast({ kind: 'info', title: t('fileImport.finishRecording') });
      return;
    }
    setFileImportTarget({ courseId, fromHome });
  };

  const handleToggleStarred = useCallback(
    (lectureId: string) => {
      const wasStarred = isStarred(lectureId);
      toggleStarred(lectureId);
      const target = runtime.read().document.lectures.find((l) => l.id === lectureId);
      pushToast({
        id: 'star-toggle',
        kind: 'info',
        title: wasStarred ? 'Removed from starred' : 'Lecture starred',
        description: target?.title,
      });
    },
    [isStarred, pushToast, runtime, toggleStarred],
  );

  const supportsLectureQa = capabilities.assistantAvailable;

  const handleAskAiPrompt = useCallback(
    (prompt: string) => {
      const trimmed = prompt.trim();
      if (!trimmed) return;
      if (!supportsLectureQa) {
        pushToast({
          kind: 'info',
          title: 'Session questions unavailable',
          description: 'Ask AI is not available in this view right now.',
        });
        return;
      }
      const docSnap = runtime.read().document;
      let targetLectureId = docSnap.activeLectureId;
      if (!targetLectureId && docSnap.lectures.length > 0) {
        const sorted = [...docSnap.lectures].sort((a, b) => b.startedAt - a.startedAt);
        targetLectureId = sorted[0]?.id ?? null;
        if (targetLectureId) {
          void doc.selectLecture(targetLectureId);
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
        handleManualToggleStudioRail(true);
        setStudioExternalTab('ask');
      } else {
        openMobileAskSheet();
      }
    },
    [
      doc,
      handleManualToggleStudioRail,
      isWide,
      openMobileAskSheet,
      pushToast,
      runtime,
      setActiveView,
      supportsLectureQa,
    ],
  );

  const handleAskAiForCourse = useCallback(
    (courseId: string) => {
      if (!supportsLectureQa || !runtime.courseQa) {
        pushToast({
          kind: 'info',
          title: t('courseAsk.unavailableTitle'),
          description: t('courseAsk.unavailableDesc'),
        });
        return;
      }
      if (!isCompact) {
        setCourseAskCourseId((curr) => (curr === courseId ? null : courseId));
        return;
      }
      setCourseAskCourseId(courseId);
    },
    [isCompact, pushToast, runtime.courseQa, supportsLectureQa, t],
  );

  const handleOpenExportForCourse = useCallback(
    (courseId: string) => {
      const docSnap = runtime.read().document;
      const currentInCourse =
        docSnap.activeLectureId !== null
          ? docSnap.lectures.find(
              (l) => l.id === docSnap.activeLectureId && l.courseId === courseId,
            ) ?? null
          : null;
      const target = currentInCourse ?? findLatestLectureForCourse(docSnap.lectures, courseId);
      if (!target) {
        pushToast({
          kind: 'info',
          title: 'No lectures to export yet',
          description: 'Record a lecture or create a note in this course first.',
        });
        return;
      }
      if (target.id !== docSnap.activeLectureId) {
        void doc.selectLecture(target.id);
      }
      setExportModalOpen(true);
    },
    [doc, pushToast, runtime],
  );

  const handleDownloadAudio = useCallback(
    async (lectureId: string): Promise<boolean> => {
      const blob = await doc.getAudioBlob(lectureId);
      if (!blob) return false;
      const target = runtime.read().document.lectures.find((l) => l.id === lectureId);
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
    [doc, runtime],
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
      handleChangeEditorMode('live');
      setActiveView('lecture');
      void doc.selectLecture(hit.lectureId);
      if (hit.blockId) {
        handleSelectHeading(hit.blockId);
      }
    },
    [doc, handleChangeEditorMode, handleSelectHeading, setActiveView],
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
        void seekFromWorkspace(doc.state.activeLectureId, citation.audioStartMs);
      }
      if (mobileAskSheetOpen) {
        setMobileAskSheetOpen(false);
      }
    },
    [
      capture.state.captureState,
      doc.state.activeLectureId,
      handleSelectHeading,
      mobileAskSheetOpen,
      seekFromWorkspace,
    ],
  );

  const handleSelectCourseCitation = useCallback(
    (citation: CourseQaCitation) => {
      setCourseAskCourseId(null);
      setHomeAskOpen(false);
      handleSelectLecture(citation.lectureId);
      if (citation.blockId) {
        handleSelectHeading(citation.blockId);
      }
      if (
        typeof citation.audioStartMs === 'number' &&
        capture.state.captureState === 'IDLE'
      ) {
        const targetLecture = runtime
          .read()
          .document.lectures.find((lecture) => lecture.id === citation.lectureId);
        const hasPlayableAudio = Boolean(
          targetLecture &&
            (targetLecture.durationMs > 0 || targetLecture.audioPath.trim().length > 0),
        );
        if (hasPlayableAudio) {
          void seekFromWorkspace(citation.lectureId, citation.audioStartMs);
        }
      }
    },
    [
      capture.state.captureState,
      handleSelectHeading,
      handleSelectLecture,
      runtime,
      seekFromWorkspace,
    ],
  );

  const handleSelectAiChatCitation = useCallback(
    (citation: CourseQaCitation) => {
      const exists = runtime
        .read()
        .document.lectures.some((lecture) => lecture.id === citation.lectureId);
      if (!exists) {
        pushToast({
          kind: 'info',
          title: t('aiChat.citationNotFound'),
        });
        return;
      }
      handleSelectCourseCitation(citation);
    },
    [handleSelectCourseCitation, pushToast, runtime, t],
  );

  const handleReturnFromAiChat = useCallback(
    (target: NonNullable<AiChatLaunchIntent['returnTo']>) => {
      if (target.view === 'course' && target.courseId) {
        const exists = runtime.read().document.courses.some((c) => c.id === target.courseId);
        if (exists) {
          openCourseDetail(target.courseId);
          return;
        }
      }
      if (target.view === 'lecture' && target.lectureId) {
        const exists = runtime.read().document.lectures.some((l) => l.id === target.lectureId);
        if (exists) {
          handleSelectLecture(target.lectureId);
          return;
        }
      }
      openHomeView();
    },
    [handleSelectLecture, openCourseDetail, openHomeView, runtime],
  );

  const handleSaveAiAnswerToNote = useCallback(
    async (params: {
      answerMd: string;
      target: AiChatSaveTarget;
      mode: 'blocks' | 'callout';
      titleHint?: string;
    }): Promise<{ ok: boolean; lectureId?: string; lectureTitle?: string; blockCount?: number }> => {
      const drafts = parseAiAnswerToNoteBlocks(params.answerMd, params.mode);
      if (drafts.length === 0) return { ok: false };

      let targetLectureId: string | null = null;
      let targetLectureTitle = '';

      if (params.target.kind === 'lecture') {
        const requestedLectureId = params.target.lectureId;
        const found = runtime
          .read()
          .document.lectures.find((l) => l.id === requestedLectureId);
        if (!found) {
          pushToast({ kind: 'error', title: t('aiChat.citationNotFound') });
          return { ok: false };
        }
        targetLectureId = found.id;
        targetLectureTitle = found.title;
      } else {
        const cleanTitle =
          (params.titleHint ?? '').replace(/\s+/g, ' ').trim().slice(0, 64) || 'AI Study Notes';
        const createdId = doc.createBlankLecture(params.target.courseId, cleanTitle);
        if (!createdId) {
          pushToast({ kind: 'error', title: t('aiChat.saveToNote') });
          return { ok: false };
        }
        targetLectureId = createdId;
        targetLectureTitle = cleanTitle;
      }

      let createdCount = 0;
      for (const draft of drafts) {
        const reply = await doc.createBlock({
          lectureId: targetLectureId,
          afterBlockId: null,
          type: draft.type,
          contentMd: draft.contentMd,
          codeLang: draft.codeLang ?? null,
          calloutKind: draft.calloutKind ?? null,
        });
        if (!reply.ok) {
          pushToast({
            kind: 'error',
            title: t('aiChat.saveToNote'),
            description: reply.error?.userMessage,
          });
          return { ok: false };
        }
        createdCount += 1;
      }

      const savedLectureId = targetLectureId;
      pushToast({
        kind: 'success',
        icon: 'check',
        title:
          createdCount === 1
            ? t('aiChat.savedBlockOneToLecture', { lecture: targetLectureTitle })
            : t('aiChat.savedBlocksToLecture', {
                count: createdCount,
                lecture: targetLectureTitle,
              }),
        action: {
          label: t('aiChat.openLecture'),
          onClick: () => handleSelectLecture(savedLectureId),
        },
      });
      return {
        ok: true,
        lectureId: savedLectureId,
        lectureTitle: targetLectureTitle,
        blockCount: createdCount,
      };
    },
    [doc, handleSelectLecture, pushToast, runtime, t],
  );

  const handleExpandHomeAskToFullChat = useCallback(
    (turns: readonly CourseQaTurn[]) => {
      const scope =
        homeAskScopeId === LIBRARY_QA_SCOPE_ID
          ? ({ kind: 'library' } as const)
          : ({ kind: 'course', courseId: homeAskScopeId } as const);
      openAiChatView({
        scope,
        seedTurns: turns,
        seedFromKey: `home:${homeAskScopeId}`,
        returnTo: { view: 'home' },
      });
    },
    [homeAskScopeId, openAiChatView],
  );

  const handleExpandCourseAskToFullChat = useCallback(
    (courseId: string, turns: readonly CourseQaTurn[]) => {
      openAiChatView({
        scope: { kind: 'course', courseId },
        seedTurns: turns,
        seedFromKey: `course:${courseId}`,
        returnTo: { view: 'course', courseId },
      });
    },
    [openAiChatView],
  );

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
      try {
        const { marked, publicIds } = parsePrivateNoteSettings(readPrivateNoteSnapshot(lectureId));
        const { activeLectureId, blocks } = runtime.read().document;
        const privateIds = privateBlockIds(blocks, marked, publicIds);
        const needsPrivacyCheck = marked.size > 0 && (activeLectureId !== lectureId
          || blocks.some(({ id, status }) => status !== 'retracted' && privateIds.has(id)));
        if (needsPrivacyCheck) {
          setExportModalOpen(true);
          return;
        }
      } catch {
        setExportModalOpen(true);
        return;
      }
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
    [doc, runtime],
  );

  const handleSaveSettings = useCallback(
    (next: AppSettings) => {
      const { config, writeOnlySecrets } = mapAppSettingsToVaultUpdate(next);
      return vault.updateEndpoint(config, writeOnlySecrets).then(() => undefined);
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

  const handleTestConnectionForMode = useCallback(
    (candidate: AppSettings, serviceMode: AiServiceMode) => {
      if (!runtime.testEndpointForMode) {
        handleTestConnection(candidate);
        return;
      }
      setTestConnectionResult(null);
      const { config, writeOnlySecrets } = mapAppSettingsToVaultUpdate(candidate);
      void runtime
        .testEndpointForMode(
          writeOnlySecrets !== undefined ? { config, writeOnlySecrets } : { config },
          serviceMode,
        )
        .then((health) => {
          setTestConnectionResult(health);
        })
        .catch(() => {
          setTestConnectionResult({
            ok: false,
            latencyMs: 0,
            model: candidate.liveModel,
            error: 'Could not reach server. Check the server address or Wi-Fi.',
          });
        });
    },
    [handleTestConnection, runtime],
  );

  const handleProbePersonalModels = useCallback(
    (candidate: AppSettings, signal?: AbortSignal) => {
      const { config, writeOnlySecrets } = mapAppSettingsToVaultUpdate(candidate);
      return runtime.probePersonalModels!(
        writeOnlySecrets !== undefined ? { config, writeOnlySecrets } : { config },
        signal,
      );
    },
    [runtime],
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

  useEffect(() => {
    const initial = runtime.getSmartCaptureStatus?.();
    if (initial) {
      setSmartCaptureStatus(initial);
    }
    const unsub = runtime.subscribeSmartCaptureStatus?.((next) => {
      setSmartCaptureStatus(next);
    });
    return () => {
      unsub?.();
    };
  }, [runtime]);

  const isCapturing = capture.state.captureState !== 'IDLE';
  const isMeetingCaptureActive =
    (capture.state.captureState === 'RECORDING' || capture.state.captureState === 'PAUSED') &&
    (activeCaptureSource?.kind === 'meeting' || smartCaptureStatus.available);

  const handleDismissScreenCapture = useCallback(
    async (input: {
      lectureId: string;
      blockId: string;
      dHash: string;
      entityId: string;
      assetRefs?: string[];
    }) => {
      const wasLocked = runtime
        .read()
        .document.blocks.some(
          (block) => block.id === input.blockId && block.status === 'user_locked',
        );
      if (runtime.dismissScreenCapture) {
        await runtime.dismissScreenCapture(
          input.lectureId,
          input.blockId,
          input.dHash,
          input.entityId,
        );
      } else {
        await doc.deleteBlock(input.lectureId, input.blockId);
        if (input.assetRefs && input.assetRefs.length > 0) {
          await deleteScreenCaptureAssets(input.assetRefs).catch(() => {});
        }
      }
      // ProjectionCore filters delta retracts on user_locked blocks; resync projection if still present.
      if (
        wasLocked &&
        runtime.read().document.activeLectureId === input.lectureId &&
        runtime.read().document.blocks.some((block) => block.id === input.blockId)
      ) {
        await doc.selectLecture(input.lectureId);
      }
      pushToast({
        kind: 'info',
        title: 'Capture removed',
      });
    },
    [doc, pushToast, runtime],
  );

  const handleSnapMeetingScreen = useCallback(async (): Promise<boolean> => {
    const targetLectureId = capture.state.lectureId ?? doc.state.activeLectureId ?? undefined;
    if (!runtime.triggerManualScreenCapture) {
      return false;
    }
    try {
      const committed = await runtime.triggerManualScreenCapture(targetLectureId);
      if (!committed) {
        pushToast({
          kind: 'info',
          title: 'No screen image ready to capture',
        });
      }
      return committed;
    } catch {
      pushToast({
        kind: 'error',
        title: 'Could not capture screen right now',
      });
      return false;
    }
  }, [capture.state.lectureId, doc.state.activeLectureId, pushToast, runtime]);

  const handleToggleSmartCapturePaused = useCallback(
    (paused: boolean) => {
      runtime.setSmartCapturePaused?.(paused);
    },
    [runtime],
  );

  useEffect(() => {
    if (activeView !== 'lecture' || !isMeetingCaptureActive) return;
    const handleSnapKeyDown = (event: KeyboardEvent) => {
      if (
        !isSnapNowShortcut(event) ||
        document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')
      ) {
        return;
      }
      event.preventDefault();
      void handleSnapMeetingScreen();
    };
    window.addEventListener('keydown', handleSnapKeyDown);
    return () => window.removeEventListener('keydown', handleSnapKeyDown);
  }, [activeView, handleSnapMeetingScreen, isMeetingCaptureActive]);

  useEffect(() => {
    const currentLectureId = doc.state.activeLectureId;
    const captureBlocks = doc.state.blocks.filter(
      (block) => block.status !== 'retracted' && isScreenCaptureBlock(block),
    );
    if (knownCaptureBlocksRef.current.lectureId !== currentLectureId) {
      knownCaptureBlocksRef.current = {
        lectureId: currentLectureId,
        ids: new Set(captureBlocks.map((block) => block.id)),
      };
      return;
    }
    const knownIds = knownCaptureBlocksRef.current.ids;
    for (const block of captureBlocks) {
      if (knownIds.has(block.id)) continue;
      knownIds.add(block.id);
      if (!isMeetingCaptureActive) continue;
      const payload = parseScreenCapturePayload(block.contentMd);
      const latestRev = payload?.revisions[payload.revisions.length - 1];
      if (!payload || !latestRev) continue;
      const assetRefs = payload.revisions.flatMap((rev) =>
        rev.fullStageAssetRef ? [rev.cropAssetRef, rev.fullStageAssetRef] : [rev.cropAssetRef],
      );
      pushToast({
        id: `screen-capture-${block.id}`,
        kind: 'info',
        title: `Captured: ${payload.title}`,
        action: {
          label: 'Undo',
          onClick: () => {
            void handleDismissScreenCapture({
              lectureId: block.lectureId,
              blockId: block.id,
              dHash: latestRev.dHash,
              entityId: payload.entityId,
              assetRefs,
            });
          },
        },
      });
    }
  }, [
    doc.state.activeLectureId,
    doc.state.blocks,
    handleDismissScreenCapture,
    isMeetingCaptureActive,
    pushToast,
  ]);
  const showRecordingNotice = isCapturing || capture.state.captureSources.some(
    (source) => source.id === capture.state.activeSourceId && source.kind === 'meeting',
  );
  const captureBusy =
    pendingCaptureOp !== null || capture.state.captureState === 'FINALIZING';
  usePwaWorkspaceEffects({
    isRecording: capture.state.captureState === 'RECORDING',
    isCaptureBusy: isCapturing || pendingCaptureOp !== null,
    isNativeHost,
    hydrated: doc.hydrated,
    authBlocked: cloudSession.authBootstrapping || cloudSession.requiresAuthGate,
    defaultCourseId: activeCourse?.id ?? doc.state.courses[0]?.id ?? null,
    onOpenLibrary: openHomeView,
    onOpenNewLecture: (courseId) => setNewLecturePrompt({ courseId, allowCourseChange: true }),
    onCreateCourse: () => {
      setEditingCourse(null);
      setCourseDialogOpen(true);
    },
  });
  const hasOpenWorkspaceOverlay =
    courseDialogOpen ||
    newLecturePrompt !== null ||
    settingsOpen ||
    globalSearchOpen ||
    exportModalOpen ||
    confirmDialog !== null ||
    fileSummaryLecture !== null ||
    fileImportCourse !== undefined ||
    sidebarOpen ||
    studioControlsOpen ||
    studioRailSheetOpen ||
    mobileAskSheetOpen ||
    desktopAskOpen ||
    homeAskOpen ||
    courseAskCourseId !== null;
  const onboarding = useOnboardingGuide({
    hydrated: doc.hydrated,
    cloudSyncing: cloudSession.syncStatus?.status === 'syncing',
    authBlocked: cloudSession.authBootstrapping || cloudSession.requiresAuthGate,
    activeView,
    courseCount: doc.state.courses.length,
    lectureCount: doc.state.lectures.length,
    isCapturing,
    hasOpenWorkspaceOverlay,
    onOpenSettingsAfterComplete: () => setSettingsOpen(true),
  });
  const editorHasVisualBlocks =
    editorBlocksState.lectureId === doc.state.activeLectureId && editorBlocksState.hasBlocks;
  const isActiveLectureCapturing =
    capture.state.captureState !== 'IDLE' &&
    capture.state.captureState !== 'FINALIZING' &&
    capture.state.lectureId === doc.state.activeLectureId;
  const showListeningEmpty =
    isActiveLectureCapturing && doc.state.blocks.length === 0 && !editorHasVisualBlocks;

  usePaneShiftGlide({
    containerRef: lecturePaneRef,
    targetSelector: '.vn-editor-prose',
    layoutKey: `${sessionSidebarOpen}:${studioRailOpen}`,
    resetKey: `${activeView}:${doc.state.activeLectureId ?? ''}:${showListeningEmpty ? 1 : 0}`,
    enabled: !isCompact && activeView === 'lecture',
  });
  const canEditActiveLectureNotes = Boolean(
    activeLecture &&
      !showListeningEmpty &&
      capture.state.captureState !== 'FINALIZING' &&
      pendingCaptureOp === null &&
      (activeLecture.status === 'COMPLETED' ||
        activeLecture.status === 'PAUSED' ||
        isActiveLectureCapturing),
  );
  useEffect(() => {
    if (
      editorMode !== 'live' &&
      (capture.state.captureState === 'FINALIZING' ||
        (activeLecture !== null && !canEditActiveLectureNotes))
    ) {
      handleChangeEditorMode('live');
    }
  }, [
    activeLecture,
    canEditActiveLectureNotes,
    capture.state.captureState,
    editorMode,
    handleChangeEditorMode,
  ]);
  const reviewSegments = useMemo(() => {
    return selectReviewSegments(
      doc.state.blocks,
      doc.state.activeLectureId,
      playback.state.lectureId,
      playback.state.durationMs,
      activeLecture?.durationMs,
    );
  }, [
    activeLecture?.durationMs,
    doc.state.activeLectureId,
    doc.state.blocks,
    playback.state.durationMs,
    playback.state.lectureId,
  ]);
  const showPlayer = playback.state.lectureId !== null;
  const canPlayActiveSession = Boolean(
    activeLecture &&
      (activeLecture.durationMs > 0 ||
        activeLecture.audioPath.trim().length > 0 ||
        isActiveLectureCapturing),
  );
  const { ids: privateNoteIds } = usePrivateNotes(doc.state.activeLectureId, doc.state.blocks);
  const privateNoteCount = useMemo(
    () =>
      doc.state.blocks.filter(
        (block) =>
          block.status !== 'retracted' && block.type !== 'divider' && privateNoteIds.has(block.id),
      ).length,
    [doc.state.blocks, privateNoteIds],
  );
  const openTaskCount = useMemo(() => {
    let open = 0;
    for (const block of doc.state.blocks) {
      if (block.status === 'retracted' || privateNoteIds.has(block.id)) continue;
      for (const task of collectTaskLines(block.contentMd, block.type)) {
        if (!task.done) open += 1;
      }
    }
    return open;
  }, [doc.state.blocks, privateNoteIds]);

  // Cold-only AudioStatus projection for the mobile dock (does not subscribe to hot RMS/elapsed ticks).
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

  const showDesktopInspector =
    isWide && (activeLecture !== null || doc.state.courses.length > 0);
  const clampedScrollProgress = Math.min(1, Math.max(0, scrollProgress));
  const handleQuickMark = useCallback(async (kind: QuickMarkKind) => {
    const current = runtime.read();
    const lectureId = current.capture.lectureId;
    if (!lectureId || !['RECORDING', 'PAUSED'].includes(current.capture.captureState)) return;
    const labels: Record<QuickMarkKind, string> = {
      'key-point': t('quickMark.keyPoint'),
      'need-review': t('quickMark.needReview'),
      'exam-hint': t('quickMark.examHint'),
      'follow-up': t('quickMark.followUp'),
    };
    const wasViewingOtherLecture = current.document.activeLectureId !== lectureId;
    const captureTelemetry = runtime.getLatestTelemetry('capture');
    const elapsedMs = captureTelemetry?.lectureId === lectureId ? captureTelemetry.elapsedMs : 0;
    const reply = await runtime.submit('notebook.createBlock', {
      lectureId,
      afterBlockId: null,
      type: 'callout',
      calloutKind: kind === 'exam-hint' ? 'exam_tip' : 'note',
      contentMd: `${labels[kind]} · ${formatTimestampMs(elapsedMs)}`,
    });
    if (!reply.ok) {
      pushToast({ kind: 'error', title: t('quickMark.addedError') });
    } else if (wasViewingOtherLecture) {
      pushToast({ kind: 'info', title: t('quickMark.addedOtherLecture') });
    }
  }, [pushToast, runtime, t]);

  const sessionNoteStyle = useSessionNoteStyle({
    runtime,
    activeLectureId: activeLecture?.id ?? null,
    isCapturing,
    globalPreferences: preferences,
    pushToast,
    t,
  });

  useEffect(() => {
    if (activeView !== 'lecture') return;
    const handleQuickMarkKeyDown = (event: KeyboardEvent) => {
      const kind = quickMarkForShortcut(event);
      if (
        !kind ||
        !['RECORDING', 'PAUSED'].includes(capture.state.captureState) ||
        document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')
      ) return;
      event.preventDefault();
      void handleQuickMark(kind);
    };
    window.addEventListener('keydown', handleQuickMarkKeyDown);
    return () => window.removeEventListener('keydown', handleQuickMarkKeyDown);
  }, [activeView, capture.state.captureState, handleQuickMark]);

  const hasDocumentH1 = useMemo(
    () => doc.state.blocks.some((block) => block.status !== 'retracted' && block.type === 'h1'),
    [doc.state.blocks],
  );

  const homeAskCourse = useMemo<Course | null>(() => {
    if (homeAskScopeId === LIBRARY_QA_SCOPE_ID) {
      return {
        id: LIBRARY_QA_SCOPE_ID,
        title: t('courseAsk.allCourses'),
        colorHex: '#2563eb',
        glossaryHint: '',
        createdAt: 0,
        updatedAt: 0,
      };
    }
    return doc.state.courses.find((course) => course.id === homeAskScopeId) ?? null;
  }, [doc.state.courses, homeAskScopeId, t]);

  const homeAskLectureCount = useMemo(() => {
    if (homeAskScopeId === LIBRARY_QA_SCOPE_ID) return doc.state.lectures.length;
    return doc.state.lectures.filter((lecture) => lecture.courseId === homeAskScopeId).length;
  }, [doc.state.lectures, homeAskScopeId]);

  const homeAskTurnCount = runtime.courseQa
    ? runtime.courseQa.getCourseQaTurns(homeAskScopeId).length
    : 0;

  const isActiveAudioPlaying = Boolean(
    activeLecture &&
      showPlayer &&
      playback.state.isPlaying &&
      playback.state.lectureId === activeLecture.id,
  );

  const openLectureStudioTool = useCallback((tool: PostSessionTool) => {
    setStudioTool(tool);
    setLectureMode('studio');
    setReturnToStudioBanner(null);
    setSessionFindOpen(false);
    setStudioRailSheetOpen(false);
    handleChangeEditorMode('live');
  }, [handleChangeEditorMode]);

  const handleChangeLectureMode = useCallback(
    (nextMode: 'notes' | 'studio') => {
      setLectureMode(nextMode);
      setReturnToStudioBanner(null);
      if (nextMode === 'studio') {
        setSessionFindOpen(false);
        handleChangeEditorMode('live');
      }
    },
    [handleChangeEditorMode],
  );

  const handleExploreInAiFromStudio = useCallback(
    (intent: AiChatLaunchIntent) => {
      if (runtime.aiChat) {
        openAiChatView(intent);
        return;
      }
      if (intent.scope.kind === 'course') {
        setCourseAskCourseId(intent.scope.courseId);
        if (!supportsLectureQa || !runtime.courseQa) {
          pushToast({
            kind: 'info',
            title: t('courseAsk.unavailableTitle'),
            description: t('courseAsk.unavailableDesc'),
          });
        }
        return;
      }
      if (intent.prefillPrompt) {
        handleAskAiPrompt(intent.prefillPrompt);
        return;
      }
      if (isWide) {
        handleManualToggleStudioRail(true);
        setStudioExternalTab('ask');
      } else {
        openMobileAskSheet();
      }
    },
    [
      handleAskAiPrompt,
      handleManualToggleStudioRail,
      isWide,
      openAiChatView,
      openMobileAskSheet,
      pushToast,
      runtime.aiChat,
      runtime.courseQa,
      supportsLectureQa,
      t,
    ],
  );

  const handleJumpToNoteBlockFromStudio = useCallback(
    (ref: ArtifactSourceRef, originScope: 'lecture' | 'course', originCourseId: string | null) => {
      setReturnToStudioBanner({
        scopeKind: originScope,
        courseId: originCourseId,
        tool: studioTool,
      });
      setLectureMode('notes');
      handleChangeEditorMode('live');
      setActiveView('lecture');
      if (ref.lectureId && ref.lectureId !== runtime.read().document.activeLectureId) {
        void doc.selectLecture(ref.lectureId);
      }
      if (ref.blockId) {
        handleSelectHeading(ref.blockId);
      }
      if (typeof ref.audioStartMs === 'number' && capture.state.captureState === 'IDLE') {
        void seekFromWorkspace(ref.lectureId, ref.audioStartMs);
      }
    },
    [
      capture.state.captureState,
      doc,
      handleChangeEditorMode,
      handleSelectHeading,
      runtime,
      seekFromWorkspace,
      setActiveView,
      studioTool,
    ],
  );

  const activeNonRetractedBlockCount = useMemo(
    () => doc.state.blocks.filter((b) => b.status !== 'retracted').length,
    [doc.state.blocks],
  );

  const canOpenLectureStudio = Boolean(
    activeLecture && !isCapturing && activeNonRetractedBlockCount > 0,
  );
  const isLectureStudioActive = canOpenLectureStudio && lectureMode === 'studio';

  useEffect(() => {
    if (!canOpenLectureStudio || !activeLecture || !runtime.studioArtifacts) {
      setLectureStudioSummary(null);
      return;
    }
    let cancelled = false;
    void runtime.studioArtifacts
      .getScopeSummary({ scopeKind: 'lecture', scopeId: activeLecture.id })
      .then((nextSummary) => {
        if (!cancelled) setLectureStudioSummary(nextSummary);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeLecture, canOpenLectureStudio, lectureMode, openTaskCount, runtime.studioArtifacts]);

  const desktopRailQuickMarkSlot =
    !isCompact &&
    studioRailOpen &&
    (capture.state.captureState === 'RECORDING' || capture.state.captureState === 'PAUSED') ? (
      <QuickMarkBar
        onMark={handleQuickMark}
        placement="bottom"
        align="end"
        floating={false}
      />
    ) : undefined;

  const renderStudioRail = (extra: Partial<DesktopStudioRailProps> = {}) => (
    <DesktopStudioRail
      theme={vault.state.theme}
      activeLecture={activeLecture}
      activeCourse={activeCourse}
      courseLectures={courseLectures}
      blocks={doc.state.blocks}
      audioStatus={capture.state}
      playback={playback.state}
      showRecordingNotice={showRecordingNotice}
      editorMode={editorMode}
      canEditNotes={canEditActiveLectureNotes}
      onToggleEditMode={() =>
        handleChangeEditorMode(editorMode === 'edit' ? 'live' : 'edit')
      }
      canPlayAudio={canPlayActiveSession}
      isPlayingAudio={isActiveAudioPlaying}
      onTogglePlayAudio={(lectureId) => void togglePlayPauseFromWorkspace(lectureId)}
      isStarred={activeLecture ? isStarred(activeLecture.id) : false}
      onToggleStarred={handleToggleStarred}
      noteLanguage={noteLanguage}
      onChangeNoteLanguage={setNoteLanguage}
      quickMarkSlot={desktopRailQuickMarkSlot}
      scrollContainerRef={lecturePaneRef}
      audioRecoveryByBlockId={audioRecovery.snapshot.byBlockId}
      audioRecoveryBatch={audioRecovery.snapshot.batch}
      onRetryLectureAudioClips={(lectureId) => void audioRecovery.retryLectureClips(lectureId)}
      onPauseAudioRecoveryBatch={audioRecovery.pauseBatch}
      onOpenSettings={() => setSettingsOpen(true)}
      taskOverviewSlot={
        activeLecture ? (
          <TaskOverview
            variant="rail"
            blocks={doc.state.blocks}
            allNoteSearch={allNoteSearch}
            activeLectureId={doc.state.activeLectureId}
            hasOtherLectures={doc.state.lectures.some(
              (lecture) => lecture.id !== doc.state.activeLectureId,
            )}
            onLoadAllNotes={refreshAllNoteTaskHits}
            onCancelAllNotes={cancelAllNoteTasks}
            onToggle={(block, lineIndex) => {
              const contentMd = toggleTaskLine(block.contentMd, block.type, lineIndex);
              if (contentMd !== null) {
                void doc.editBlock({
                  lectureId: block.lectureId,
                  blockId: block.id,
                  contentMd,
                });
              }
            }}
            onToggleRemote={handleRemoteTaskToggle}
            onOpenActionHub={
              canOpenLectureStudio ? () => openLectureStudioTool('tasks') : undefined
            }
          />
        ) : null
      }
      renderStudioLauncher={
        canOpenLectureStudio ? (
          <StudioLauncherPopover
            summary={lectureStudioSummary}
            activeTool={studioTool}
            isStudioOpen={isLectureStudioActive}
            onSelectTool={openLectureStudioTool}
          />
        ) : undefined
      }
      renderSlidesTool={
        activeCourse && runtime.addLectureVisualNote
          ? ({ expanded, onExpandedChange }) => (
              <LectureVisuals
                key={activeCourse.id}
                variant="rail-tool"
                expanded={expanded}
                onExpandedChange={onExpandedChange}
                courseId={activeCourse.id}
                lectureId={activeLecture?.id ?? null}
                recordingId={visualRecordingId(capture.state, activeLecture, activeCourse.id)}
                isCollectionAvailable={(id) => {
                  const current = runtime.read().document;
                  return id === 'next:' + activeCourse.id
                    ? current.courses.some((course) => course.id === activeCourse.id)
                    : current.lectures.some(
                        (lecture) => lecture.id === id && lecture.courseId === activeCourse.id,
                      );
                }}
                readRecordingMs={(id) => {
                  const latest = capture.getLatestTelemetry();
                  return latest?.lectureId === id ? latest.elapsedMs : 0;
                }}
                onSeek={(id, ms) => void seekFromWorkspace(id, ms)}
                onVocabulary={async (terms) => {
                  const course = runtime.read().document.courses.find(
                    ({ id }) => id === activeCourse.id,
                  );
                  if (!course) throw new Error('This course is no longer available.');
                  const glossaryHint = mergeSlideVocabulary(course.glossaryHint, terms);
                  if (glossaryHint === course.glossaryHint) return false;
                  const reply = await doc.saveCourse({ ...course, glossaryHint });
                  if (!reply.ok) {
                    throw new Error(
                      reply.error?.userMessage ?? 'Could not save course vocabulary.',
                    );
                  }
                  return true;
                }}
                onInsertNote={runtime.addLectureVisualNote!}
              />
            )
          : undefined
      }
      renderPrivacyTool={
        activeLecture
          ? ({ expanded, onExpandedChange }) => (
              <NotePrivacyTool
                lectureId={doc.state.activeLectureId}
                blocks={doc.state.blocks}
                expanded={expanded}
                onExpandedChange={onExpandedChange}
                onJumpToBlock={extra.onSelectHeading ?? handleSelectHeading}
              />
            )
          : undefined
      }
      externalToolPanel={externalRailToolPanel}
      onExternalToolPanelConsumed={() => setExternalRailToolPanel(null)}
      highlightedBlockId={highlightedBlockId}
      emptyMode={activeLecture === null}
      captureBusy={captureBusy}
      queuedQuestion={queuedQuestion}
      onQueuedQuestionConsumed={handleConsumeQueuedQuestion}
      externalTab={studioExternalTab}
      onExternalTabConsumed={handleConsumeStudioTab}
      captureSources={capture.state.captureSources}
      activeSourceId={capture.state.activeSourceId}
      onSelectSource={handleSelectCaptureSource}
      isMeetingSource={activeCaptureSource?.kind === 'meeting'}
      meetingTabAudioFallback={meetingTabAudioFallback}
      pendingCaptureSourceKind={pendingCaptureSourceKind}
      onStartLecture={handleRequestLectureForCourse}
      onPauseLecture={(lectureId) => void capture.pause(lectureId)}
      onResumeLecture={handleResumeLecture}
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
      onPolishLecture={supportsLectureQa ? handlePolishLecture : undefined}
      onRebuildFromAudio={supportsLectureQa ? handleRebuildFromAudio : undefined}
      studioPreferences={preferences}
      onSaveStudioPreferences={savePreferences}
      activeSessionStyle={sessionNoteStyle.activeSessionStyle}
      sessionCustomPrompt={sessionNoteStyle.sessionCustomPrompt}
      liveSwitchPending={sessionNoteStyle.liveSwitchPending}
      styleSwitching={sessionNoteStyle.styleSwitching}
      onSwitchSessionStyle={sessionNoteStyle.handleSwitchSessionStyle}
      onApplyLiveStyleNow={sessionNoteStyle.handleApplyLiveStyleNow}
      refinementStatus={displayRefinement}
      qaTurns={doc.state.qaTurns}
      onAskQuestion={supportsLectureQa ? handleAskQuestion : undefined}
      onUndoQaEdit={supportsLectureQa ? handleUndoQaEdit : undefined}
      onClearQa={supportsLectureQa ? handleClearQa : undefined}
      onSelectCitation={handleSelectCitation}
      studyRecapEnabled={activeLecture?.status === 'COMPLETED'}
      onBuildStudyRecap={supportsLectureQa ? handleBuildStudyRecap : undefined}
      studyRecapBuilding={studyRecapBuildingLectureId === activeLecture?.id}
      {...extra}
    />
  );

  const sharedLectureHeaderProps = {
    theme: vault.state.theme,
    activeCourse,
    activeLecture,
    canEditNotes: canEditActiveLectureNotes,
    audioStatus: capture.state,
    isOnline,
    editorMode,
    exportResult,
    scrollProgress,
    captureSources: capture.state.captureSources,
    activeSourceId: capture.state.activeSourceId,
    pendingCaptureSourceKind,
    supportsLectureQa,
    refinementStatus: displayRefinement,
    isStarred: activeLecture ? isStarred(activeLecture.id) : false,
    onOpenSidebar: () => setSidebarOpen(true),
    onOpenStudioControls: openMobileControls,
    onOpenCourseDetail: openCourseDetail,
    onOpenExportModal: () => setExportModalOpen(true),
    onToggleStarred: handleToggleStarred,
    onToggleTheme: () =>
      void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light'),
    onStartLecture: handleRequestLectureForCourse,
    onPauseLecture: (lectureId: string) => void capture.pause(lectureId),
    onResumeLecture: handleResumeLecture,
    onRequestStopLecture: (lectureId: string, requiresConfirm: boolean) => {
      if (requiresConfirm) {
        setConfirmDialog({ type: 'end-lecture', lectureId });
      } else {
        handleStopLectureWithFeedback(lectureId);
      }
    },
    onChangeEditorMode: handleChangeEditorMode,
    onSelectSource: handleSelectCaptureSource,
    onExport: handleExportMarkdown,
    onClearExportResult: () => setExportResult(null),
  };

  const renderDesktopMetaBar = () => (
    <LectureHeader
      {...sharedLectureHeaderProps}
      isCompact={false}
      isDesktop={isWide}
      showSheetTitle={!hasDocumentH1 && !isCapturing && activeLecture?.status !== 'RECORDING'}
      hideQuickMarkBar={!isCompact && studioRailOpen}
      privateCount={privateNoteCount}
      canPlayAudio={canPlayActiveSession}
      isPlayingAudio={showPlayer}
      isFindOpen={sessionFindOpen}
      canUndo={docHistory.state.canUndo}
      canRedo={docHistory.state.canRedo}
      onUndo={() => void handleDocumentUndo()}
      onRedo={() => void handleDocumentRedo()}
      studioMode={isLectureStudioActive ? 'studio' : 'notes'}
      showStudioSwitch={canOpenLectureStudio}
      onChangeStudioMode={handleChangeLectureMode}
      onOpenFindInNote={openSessionFind}
      onOpenPrivacyTool={() => {
        handleManualToggleStudioRail(true);
        setExternalRailToolPanel('privacy');
      }}
      onPlaySessionAudio={(lectureId) => void togglePlayPauseFromWorkspace(lectureId)}
      onOpenAsk={() => {
        if (studioRailOpen) {
          setStudioExternalTab('ask');
        } else {
          setDesktopAskOpen(true);
        }
      }}
      onQuickMark={handleQuickMark}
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
        className="mb-3 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pb-2.5"
        style={{ borderBottom: '1px solid var(--border-subtle)' }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {activeCourse ? (
            <Tooltip content={activeCourse.title} placement="bottom">
              <button
                type="button"
                aria-label={`Open course ${activeCourse.title}`}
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
            </Tooltip>
          ) : null}
          {canPlayActiveSession && !showPlayer ? (
            <button
              type="button"
              data-testid="session-play-pill"
              aria-label={t('playback.playSession')}
              onClick={() => void togglePlayPauseFromWorkspace(activeLecture.id)}
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
            >
              <span
                className="inline-flex h-[28px] items-center gap-1 rounded-full px-2.5 font-mono text-[11.5px] font-medium tabular-nums transition-colors duration-150 hover:bg-[var(--bg-hover)]"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent-text)',
                  border: '1px solid var(--accent-surface-border)',
                }}
              >
                <Icon name="play" size={10} />
                <span>{mins}m</span>
              </span>
            </button>
          ) : (
            <span
              className="shrink-0 font-mono text-[12px] font-medium tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              {mins}m
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {privateNoteCount > 0 ? (
            <button
              type="button"
              aria-label={`${t('notePrivacy.title')}: ${privateNoteCount}`}
              onClick={() => {
                openMobileStudioRail();
                setExternalRailToolPanel('privacy');
              }}
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span
                className="inline-flex h-[26px] items-center gap-1 rounded-full px-2 text-[11px] font-medium tabular-nums"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Icon name="lock" size={11} />
                <span>{privateNoteCount}</span>
              </span>
            </button>
          ) : null}

          {!isEditing && (docHistory.state.canUndo || docHistory.state.canRedo) ? (
            <div
              data-testid="mobile-history-controls"
              role="group"
              aria-label={`${t('history.undo')} / ${t('history.redo')}`}
              className="inline-flex shrink-0 items-center"
            >
              <button
                type="button"
                data-testid="mobile-undo-btn"
                aria-label={t('history.undo')}
                disabled={!docHistory.state.canUndo}
                onClick={() => void handleDocumentUndo()}
                className="kl-hit-target-btn group -mr-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-35"
              >
                <span
                  className="inline-flex h-[30px] w-[30px] items-center justify-center rounded-l-lg transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    color: 'var(--text-primary)',
                    border: '1px solid var(--border-hairline)',
                    borderRight: 0,
                  }}
                >
                  <Icon name="undo" size={13} />
                </span>
              </button>
              <button
                type="button"
                data-testid="mobile-redo-btn"
                aria-label={t('history.redo')}
                disabled={!docHistory.state.canRedo}
                onClick={() => void handleDocumentRedo()}
                className="kl-hit-target-btn group -ml-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-35"
              >
                <span
                  className="inline-flex h-[30px] w-[30px] items-center justify-center rounded-r-lg transition-colors duration-150 group-hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    color: 'var(--text-primary)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <Icon name="redo" size={13} />
                </span>
              </button>
            </div>
          ) : null}

          {canEditActiveLectureNotes && !isEditing ? (
            <button
              type="button"
              data-testid="mobile-edit-toggle"
              aria-label={t('lectureHeader.editNotes')}
              aria-pressed={false}
              onClick={() => handleChangeEditorMode('edit')}
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center bg-transparent py-1.5"
            >
              <span
                className="inline-flex h-[30px] items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium transition-colors duration-150"
                style={{
                  backgroundColor: 'var(--bg-subtle)',
                  color: 'var(--text-primary)',
                }}
              >
                <Icon name="pencil" size={12} />
                <span>{t('lectureHeader.editShort')}</span>
              </span>
            </button>
          ) : !isEditing ? (
            <span
              className="shrink-0 font-mono text-[12px] tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              {formatLectureShortMeta(activeLecture)}
            </span>
          ) : null}

          <button
            type="button"
            data-testid="mobile-find-trigger"
            aria-label={t('sessionFind.label')}
            aria-pressed={sessionFindOpen}
            onClick={openSessionFind}
            className="group -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none"
          >
            <span
              className="inline-flex size-[30px] items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]"
              style={
                sessionFindOpen
                  ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent-text)' }
                  : { color: 'var(--text-secondary)' }
              }
            >
              <Icon name="search" size={14} />
            </span>
          </button>

          <button
            type="button"
            data-testid="mobile-timestamps-toggle"
            aria-label={t('studioControls.toggleTimestamps')}
            aria-pressed={uiPreferences.mobileShowTimestamps}
            onClick={() =>
              saveUiPreferences({ mobileShowTimestamps: !uiPreferences.mobileShowTimestamps })
            }
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
            style={{
              color: uiPreferences.mobileShowTimestamps
                ? 'var(--accent-text)'
                : 'var(--text-secondary)',
            }}
          >
            <Icon name="clock" size={16} />
          </button>

          {!isCapturing &&
          (activeLecture.status === 'COMPLETED' || activeLecture.status === 'PAUSED') ? (
            <button
              type="button"
              aria-label={exportResult?.ok ? exportResult.message : t('topCourseStrip.export')}
              onClick={() => setExportModalOpen(true)}
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center bg-transparent p-0"
              style={{
                color: exportResult?.ok ? 'var(--success-text)' : 'var(--text-secondary)',
              }}
            >
              <Icon name={exportResult?.ok ? 'check' : 'export'} size={16} />
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <CloudSessionContext.Provider value={guardedCloudSession}>
    <CloudAuthGate isCompact={isCompact} theme={vault.state.theme} onCompleteAuth={handleCompleteAuth} onToggleTheme={() => void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')}>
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
      {activeView === 'lecture' ? (
        <a href="#main-content" className="kl-skip-link">
          Skip to notes
        </a>
      ) : null}
      <div
        key={activeView}
        className={`flex min-h-0 flex-1 flex-col overflow-hidden ${navTransitionClass}`.trim()}
      >
      {activeView === 'welcome' ? (
        <WelcomeSignInView
          isCompact={isCompact}
          theme={vault.state.theme}
          currentProfile={userProfile}
          onCompleteAuth={handleCompleteAuth}
          onContinueGuest={exitWelcomeView}
          onToggleTheme={() =>
            void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')
          }
        />
      ) : activeView === 'home' ? (
        <HomeView
          isCompact={isCompact}
          theme={vault.state.theme}
          courses={doc.state.courses}
          lectures={reconciledLectures}
          activeCourseId={doc.state.activeCourseId}
          initialLibraryTab={homeLibraryTab}
          starredLectureIds={starredIds}
          userProfile={userProfile}
          askPillSlot={
            supportsLectureQa && runtime.courseQa ? (
              <HomeAskPill
                courses={doc.state.courses}
                lectures={reconciledLectures}
                selectedScopeId={homeAskScopeId}
                onChangeScopeId={setHomeAskScopeId}
                inspectorOpen={homeAskOpen}
                existingTurnCount={homeAskTurnCount}
                onSubmitQuestion={(scopeId, question) => {
                  setHomeAskScopeId(scopeId);
                  questionSeqRef.current += 1;
                  setHomeAskInitialQuestion({ id: questionSeqRef.current, text: question });
                  setHomeAskOpen(true);
                }}
                onReopenInspector={() => setHomeAskOpen(true)}
              />
            ) : undefined
          }
          askInspectorOpen={homeAskOpen}
          askInspectorSlot={
            !isCompact && homeAskOpen && homeAskCourse && runtime.courseQa ? (
              <CourseAskSheet
                open={true}
                isCompact={false}
                theme={vault.state.theme}
                course={homeAskCourse}
                lectureCount={homeAskLectureCount}
                courseQa={runtime.courseQa}
                initialQuestion={homeAskInitialQuestion}
                onInitialQuestionConsumed={() => setHomeAskInitialQuestion(null)}
                onClose={() => setHomeAskOpen(false)}
                onSelectCitation={handleSelectCourseCitation}
                onExpandToFullChat={handleExpandHomeAskToFullChat}
              />
            ) : undefined
          }
          onSelectLecture={handleSelectLecture}
          onOpenCourseDetail={openCourseDetail}
          onOpenAiChat={() => openAiChatView()}
          onNewCourse={() => {
            setEditingCourse(null);
            setCourseDialogOpen(true);
          }}
          onStartNewLecture={(courseId) => handleRequestNewLecture(courseId, true)}
          onNewBlankNote={handleCreateBlankNote}
          onOpenFileImport={runtime.importCourseFile ? (courseId) => openCourseFileImport(courseId, true) : undefined}
          onImportAudioFile={(courseId, file) => {
            void handleImportAudioFile(courseId, file);
          }}
          onAskAiPrompt={handleAskAiPrompt}
          onToggleStarred={handleToggleStarred}
          onOpenGlobalSearch={openGlobalSearch}
          onToggleTheme={() =>
            void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')
          }
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenAccount={openWelcomeView}
        />
      ) : activeView === 'ai-chat' ? (
        <AiChatView
          isCompact={isCompact}
          theme={vault.state.theme}
          courses={doc.state.courses}
          lectures={reconciledLectures}
          starredLectureIds={starredIds}
          userProfile={userProfile}
          aiChat={runtime.aiChat}
          launchIntent={aiChatLaunchIntent}
          onLaunchIntentConsumed={() => setAiChatLaunchIntent(null)}
          onSelectAllLectures={openHomeView}
          onSelectStarred={openStarredHomeView}
          onSelectCourse={openCourseDetail}
          onNewCourse={() => {
            setEditingCourse(null);
            setCourseDialogOpen(true);
          }}
          onSelectCitation={handleSelectAiChatCitation}
          onOpenLecture={handleSelectLecture}
          onReturnTo={handleReturnFromAiChat}
          onSaveAnswerToNote={handleSaveAiAnswerToNote}
          onToggleTheme={() =>
            void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')
          }
          onOpenSettings={() => setSettingsOpen(true)}
        />
      ) : activeView === 'course' && viewedCourse ? (
        <CourseDetailView
          isCompact={isCompact}
          theme={vault.state.theme}
          course={viewedCourse}
          courses={doc.state.courses}
          lectures={reconciledLectures}
          starredLectureIds={starredIds}
          supportsLectureQa={supportsLectureQa}
          askInspectorOpen={courseAskCourseId === viewedCourse.id}
          courseMode={courseMode}
          onChangeCourseMode={(nextMode) => {
            setCourseMode(nextMode);
            setReturnToStudioBanner(null);
          }}
          studioSlot={
            <PostSessionStudioView
              scopeKind="course"
              scopeId={viewedCourse.id}
              scopeTitle={viewedCourse.title}
              courseId={viewedCourse.id}
              theme={vault.state.theme}
              isCompact={isCompact}
              tool={studioTool}
              onChangeTool={setStudioTool}
              studioArtifacts={runtime.studioArtifacts}
              activeLectureId={doc.state.activeLectureId}
              activeLectureBlocks={doc.state.blocks}
              lectures={reconciledLectures}
              userName={userProfile.name}
              accountScopeKey={`${userProfile.provider}:${userProfile.email}`}
              noteLanguage={noteLanguage}
              onEditBlock={(input) => doc.editBlock(input)}
              onCreateBlock={(input) => doc.createBlock(input)}
              onSeekAudio={(lectureId, ms) => void seekFromWorkspace(lectureId, ms)}
              onJumpToNoteBlock={(ref) =>
                handleJumpToNoteBlockFromStudio(ref, 'course', viewedCourse.id)
              }
              onExploreInAi={handleExploreInAiFromStudio}
            />
          }
          askInspectorSlot={
            !isCompact && courseAskCourseId === viewedCourse.id && runtime.courseQa ? (
              <CourseAskSheet
                open={true}
                isCompact={false}
                theme={vault.state.theme}
                course={viewedCourse}
                lectureCount={doc.state.lectures.filter((l) => l.courseId === viewedCourse.id).length}
                courseQa={runtime.courseQa}
                onClose={() => setCourseAskCourseId(null)}
                onSelectCitation={handleSelectCourseCitation}
                onExpandToFullChat={(turns) =>
                  handleExpandCourseAskToFullChat(viewedCourse.id, turns)
                }
              />
            ) : undefined
          }
          onBackHome={openHomeView}
          onOpenStarred={openStarredHomeView}
          onOpenAiChat={() => openAiChatView()}
          onSelectCourse={openCourseDetail}
          onNewCourse={() => {
            setEditingCourse(null);
            setCourseDialogOpen(true);
          }}
          onSelectLecture={handleSelectLecture}
          onStartNewLecture={(courseId) => handleRequestNewLecture(courseId, false)}
          onOpenFileImport={runtime.importCourseFile ? (courseId) => openCourseFileImport(courseId, false) : undefined}
          onImportAudioFile={(courseId, file) => {
            void handleImportAudioFile(courseId, file);
          }}
          onAskAiForCourse={handleAskAiForCourse}
          onEditCourse={(course) => {
            setEditingCourse(course);
            setCourseDialogOpen(true);
          }}
          onDeleteCourse={(course) => {
            const remainingCount = doc.state.courses.filter((c) => c.id !== course.id).length;
            handleDeleteCourse(course.id);
            setViewingCourseId(null);
            setActiveView(remainingCount > 0 ? 'home' : 'lecture');
          }}
          onDeleteLecture={(lecture) => {
            handleDeleteLecture(lecture.id);
          }}
          onToggleStarred={handleToggleStarred}
          onOpenExportForCourse={handleOpenExportForCourse}
          onToggleTheme={() =>
            void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')
          }
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenAccount={openWelcomeView}
        />
      ) : (
        <>
          {!isCompact ? (
            <TopCourseStrip
              courses={doc.state.courses}
              activeCourseId={doc.state.activeCourseId}
              lectures={reconciledLectures}
              activeLectureId={doc.state.activeLectureId}
              theme={vault.state.theme}
              searchQuery={doc.state.searchQuery ?? ''}
              searchHits={doc.state.searchHits ?? []}
              blocks={doc.state.blocks}
              searchInputRef={searchInputRef}
              userProfile={userProfile}
              exportDisabled={!activeLecture || isCapturing}
              exportResult={exportResult}
              suppressSearchDropdown={globalSearchOpen}
              studioRailOpen={studioRailOpen}
              onToggleStudioRail={
                showDesktopInspector ? () => handleManualToggleStudioRail() : undefined
              }
              onOpenHome={openHomeView}
              onOpenCourseDetail={openCourseDetail}
              onOpenGlobalSearch={openGlobalSearch}
              onOpenExport={() => setExportModalOpen(true)}
              onClearExportResult={() => setExportResult(null)}
              onOpenAccount={openWelcomeView}
              onOpenSettings={() => setSettingsOpen(true)}
              onToggleTheme={() =>
                void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')
              }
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
              onSelectLecture={handleSelectLecture}
              onDeleteLecture={(lecture) =>
                setConfirmDialog({
                  type: 'delete-lecture',
                  lectureId: lecture.id,
                  title: lecture.title,
                })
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
              lectures={reconciledLectures}
              activeLectureId={doc.state.activeLectureId}
              blocks={doc.state.blocks}
              theme={vault.state.theme}
              searchQuery={doc.state.searchQuery ?? ''}
              searchHits={doc.state.searchHits ?? []}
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
              onToggleTheme={() =>
                void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')
              }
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
              onSelectLecture={handleSelectLecture}
              onDeleteLecture={(lecture) =>
                setConfirmDialog({
                  type: 'delete-lecture',
                  lectureId: lecture.id,
                  title: lecture.title,
                })
              }
              onSelectHeading={handleSelectHeading}
              onSearchChange={handleSearchChange}
              onSelectSearchHit={handleSelectSearchHit}
            />
          )}

          <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
            {!isCompact ? (
              <SessionSidebar
                open={sessionSidebarOpen}
                course={activeCourse}
                courses={doc.state.courses}
                lectures={reconciledLectures}
                activeLectureId={doc.state.activeLectureId}
                starredLectureIds={starredIds}
                onToggle={handleToggleSessionSidebar}
                onOpenHome={openHomeView}
                onOpenCourseDetail={openCourseDetail}
                onSelectCourse={(courseId) => void doc.selectCourse(courseId)}
                onSelectLecture={handleSelectLecture}
                onStartLecture={handleRequestLectureForCourse}
                onNewBlankNote={handleCreateBlankNote}
                onImportAudioFile={(courseId, file) => void handleImportAudioFile(courseId, file)}
                isCapturing={isCapturing}
                onRenameLecture={handleRenameLecture}
                onDeleteLecture={(lecture) =>
                  setConfirmDialog({
                    type: 'delete-lecture',
                    lectureId: lecture.id,
                    title: lecture.title,
                  })
                }
                onDeleteLectures={(targets) =>
                  setConfirmDialog({
                    type: 'delete-lectures',
                    lectureIds: targets.map((l) => l.id),
                  })
                }
              />
            ) : null}
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
              {isCompact ? (
                <LectureHeader
                  {...sharedLectureHeaderProps}
                  isCompact={true}
                  isDesktop={false}
                  hasToolsBadge={openTaskCount > 0 || privateNoteCount > 0}
                  onOpenStudioRail={
                    activeLecture !== null || doc.state.courses.length > 0
                      ? openMobileStudioRail
                      : undefined
                  }
                  onOpenAsk={openMobileAskSheet}
                />
              ) : (
                <div
                  aria-hidden="true"
                  className="kl-read-progress kl-read-progress--top"
                  style={{ transform: `scaleX(${clampedScrollProgress})` }}
                />
              )}

              <SetupAndAlertBanners
                permissions={capture.state.permissions}
                lectureId={capture.state.lectureId}
                isSilenced={capture.state.isSilenced}
                isMeetingSource={activeCaptureSource?.kind === 'meeting'}
                pendingCaptureSourceKind={pendingCaptureSourceKind}
                meetingCaptureNotice={meetingCaptureNotice}
                meetingTabAudioUnsupported={meetingTabAudioUnsupported}
                meetingTabAudioBrowserLabel={browserTabAudioSupport.browserLabel}
                lastAbnormalTermination={capture.state.lastAbnormalTermination ?? null}
                batteryDismissed={batteryDismissed}
                interruptedLecture={interruptedLecture}
                captureBusy={captureBusy}
                onDismissInterrupted={handleDismissInterrupted}
                onFinishInterrupted={handleStopLectureWithFeedback}
                onDismissBattery={() => setBatteryDismissed(true)}
                onRequestPermission={(kind) => void capture.requestPermissions(kind)}
                onResumeLecture={handleResumeLecture}
                onRetryMeetingCapture={
                  meetingNoticeTarget !== null || activeCourse !== null
                    ? handleRetryMeetingCapture
                    : undefined
                }
                onFallbackToMicrophone={
                  micCaptureSource && (meetingNoticeTarget !== null || activeCourse !== null)
                    ? handleFallbackToMicrophone
                    : undefined
                }
                onDismissMeetingCaptureNotice={() => {
                  setMeetingCaptureNotice(null);
                  setMeetingNoticeTarget(null);
                }}
              />

              {isMeetingCaptureActive && (
                <SmartCaptureToolbarButton
                  status={smartCaptureStatus}
                  pipelineWired={
                    typeof runtime.triggerManualScreenCapture === 'function'
                  }
                  onSnapNow={handleSnapMeetingScreen}
                  onTogglePause={
                    runtime.setSmartCapturePaused && handleToggleSmartCapturePaused
                  }
                />
              )}

              <RefinementStatusBanner
                status={displayRefinement}
                activeLectureId={doc.state.activeLectureId}
                stackedBelowCapture={isMeetingCaptureActive}
              />

              {isCompact && canOpenLectureStudio ? (
                <div
                  data-testid="mobile-lecture-mode-bar"
                  className="flex shrink-0 items-center px-3 py-1.5"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderBottom: '1px solid var(--border-hairline)',
                  }}
                >
                  <SegmentedControl<'notes' | 'studio'>
                    ariaLabel={t('studio.modeAria')}
                    fullWidth
                    size="sm"
                    value={isLectureStudioActive ? 'studio' : 'notes'}
                    onChange={handleChangeLectureMode}
                    options={[
                      {
                        value: 'notes',
                        label: t('studio.modeNotes'),
                        testId: 'mobile-lecture-mode-notes',
                      },
                      {
                        value: 'studio',
                        label: t('studio.modeStudio'),
                        testId: 'mobile-lecture-mode-studio',
                      },
                    ]}
                  />
                </div>
              ) : null}

              {returnToStudioBanner && !isLectureStudioActive ? (
                <div
                  data-testid="return-to-studio-banner"
                  className="flex shrink-0 items-center justify-between gap-2 px-4 py-1.5"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    borderBottom: '1px solid var(--accent-surface-border)',
                  }}
                >
                  <CustomButton
                    variant="ghost"
                    visualSize="xs"
                    data-testid="return-to-studio-btn"
                    onClick={() => {
                      const target = returnToStudioBanner;
                      setReturnToStudioBanner(null);
                      setStudioTool(target.tool);
                      if (target.scopeKind === 'course' && target.courseId) {
                        setViewingCourseId(target.courseId);
                        setCourseMode('studio');
                        setActiveView('course');
                      } else {
                        setLectureMode('studio');
                      }
                    }}
                    style={{ color: 'var(--accent-text)' }}
                  >
                    <Icon name="arrow-left" size={14} />
                    <span>{t('studio.returnToStudio')}</span>
                  </CustomButton>
                  <Tooltip content={t('common.close')} placement="bottom">
                    <button
                      type="button"
                      aria-label={t('common.close')}
                      onClick={() => setReturnToStudioBanner(null)}
                      className="kl-hit-target-btn group -my-2 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
                    >
                      <span
                        className="inline-flex size-[28px] items-center justify-center rounded-full hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-[var(--accent-text)]"
                        style={{ color: 'var(--accent-text)' }}
                      >
                        <Icon name="x" size={14} />
                      </span>
                    </button>
                  </Tooltip>
                </div>
              ) : null}

              {activeLecture && !isLectureStudioActive ? (
                <SessionFindBar
                  open={sessionFindOpen}
                  isCompact={isCompact}
                  lectureId={doc.state.activeLectureId}
                  blocks={doc.state.blocks}
                  editor={activeEditor}
                  containerRef={lecturePaneRef}
                  focusNonce={sessionFindFocusNonce}
                  onClose={() => setSessionFindOpen(false)}
                />
              ) : null}

              <main
                id="main-content"
                ref={lecturePaneRef}
                data-sidebar-collapsed={!isCompact && !sessionSidebarOpen ? 'true' : undefined}
                tabIndex={-1}
                className="flex min-h-0 flex-1 flex-col outline-none"
              >
                {doc.state.courses.length === 0 ? (
                  <EmptyWorkspaceState
                    variant="no-courses"
                    theme={vault.state.theme}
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
                    theme={vault.state.theme}
                    activeCourse={activeCourse}
                    isCompact={isCompact}
                    pendingCaptureSourceKind={pendingCaptureSourceKind}
                    onStartLecture={
                      activeCourse ? () => handleRequestLectureForCourse(activeCourse.id) : undefined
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
                ) : isLectureStudioActive ? (
                  <PostSessionStudioView
                    scopeKind="lecture"
                    scopeId={activeLecture.id}
                    scopeTitle={activeLecture.title}
                    courseId={activeCourse?.id ?? activeLecture.courseId}
                    theme={vault.state.theme}
                    isCompact={isCompact}
                    tool={studioTool}
                    onChangeTool={setStudioTool}
                    studioArtifacts={runtime.studioArtifacts}
                    activeLectureId={doc.state.activeLectureId}
                    activeLectureBlocks={doc.state.blocks}
                    lectures={reconciledLectures}
                    userName={userProfile.name}
                    accountScopeKey={`${userProfile.provider}:${userProfile.email}`}
                    noteLanguage={noteLanguage}
                    headerSlot={!isCompact ? renderDesktopMetaBar() : undefined}
                    onEditBlock={(input) => doc.editBlock(input)}
                    onCreateBlock={(input) => doc.createBlock(input)}
                    onSeekAudio={(lectureId, ms) => void seekFromWorkspace(lectureId, ms)}
                    onJumpToNoteBlock={(ref) =>
                      handleJumpToNoteBlockFromStudio(
                        ref,
                        'lecture',
                        activeCourse?.id ?? activeLecture.courseId,
                      )
                    }
                    onExploreInAi={handleExploreInAiFromStudio}
                  />
                ) : (
                  <>
                    {showListeningEmpty ? (
                      <div className="flex flex-1 flex-col overflow-y-auto">
                        {!isCompact ? (
                          <div className="kl-listening-meta-wrap mx-auto w-full max-w-[760px] px-10 pt-7">
                            {renderDesktopMetaBar()}
                          </div>
                        ) : null}
                        <ListeningEmptySlot
                          theme={vault.state.theme}
                          isCompact={isCompact}
                          isRecordingActive={
                            capture.state.captureState === 'RECORDING' && !capture.state.isSilenced
                          }
                        />
                      </div>
                    ) : null}

                    <div
                      className={showListeningEmpty ? 'hidden' : 'relative flex min-h-0 flex-1 flex-col'}
                      aria-hidden={showListeningEmpty ? 'true' : undefined}
                    >
                      {activeLecture && (!showDesktopInspector || !studioRailOpen) ? (
                        <div className="px-4 pt-2" style={{ zIndex: 'var(--z-sticky)' }}>
                          <CanvasAudioRecoveryPill
                            lectureId={activeLecture.id}
                            recoveryByBlockId={audioRecovery.snapshot.byBlockId}
                            batch={audioRecovery.snapshot.batch}
                            onRetryAll={(lectureId) => void audioRecovery.retryLectureClips(lectureId)}
                            onJumpToBlock={(blockId) => handleSelectHeading(blockId)}
                            onOpenSettings={() => setSettingsOpen(true)}
                          />
                        </div>
                      ) : null}
                      {activeLecture && sessionNoteStyle.lateRecoveryRefresh ? (
                        <div className="px-4 pt-2" style={{ zIndex: 'var(--z-sticky)' }}>
                          <div
                            role="status"
                            data-testid="late-recovery-refresh-chip"
                            className="mx-auto flex w-full max-w-[760px] flex-col gap-2 rounded-[12px] px-3.5 py-2.5 text-[12.5px] sm:flex-row sm:items-center sm:justify-between"
                            style={{
                              backgroundColor: 'var(--bg-rail)',
                              border: '1px solid var(--border-hairline)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            <span className="min-w-0 flex-1 leading-[1.45]">
                              {sessionNoteStyle.lateRecoveryRefresh.rangeLabel
                                ? t('styleSwitch.lateRecoveryRefreshRange', {
                                    count: sessionNoteStyle.lateRecoveryRefresh.count,
                                    range: sessionNoteStyle.lateRecoveryRefresh.rangeLabel,
                                  })
                                : t('styleSwitch.lateRecoveryRefresh', {
                                    count: sessionNoteStyle.lateRecoveryRefresh.count,
                                  })}
                            </span>
                            <CustomButton
                              variant="secondary"
                              size="sm"
                              className="shrink-0 self-start sm:self-center"
                              disabled={sessionNoteStyle.styleSwitching}
                              onClick={() =>
                                sessionNoteStyle.handleRefreshCompressedStyle(activeLecture.id)
                              }
                            >
                              {sessionNoteStyle.styleSwitching
                                ? t('styleSwitch.applying')
                                : t('styleSwitch.refreshAction')}
                            </CustomButton>
                          </div>
                        </div>
                      ) : null}
                      {activeLecture && recoveredChip && recoveredChip.lectureId === activeLecture.id ? (
                        <div
                          className="pointer-events-none absolute inset-x-0 top-3 flex justify-center px-3"
                          style={{ zIndex: 'var(--z-sticky)' }}
                        >
                          <div className="pointer-events-auto">
                            <RecoveredNotesChip
                              startMs={recoveredChip.startMs}
                              endMs={recoveredChip.endMs}
                              targetBlockId={recoveredChip.targetBlockId}
                              onView={(blockId) => {
                                setRecoveredChip(null);
                                handleSelectHeading(blockId);
                              }}
                              onDismiss={() => setRecoveredChip(null)}
                            />
                          </div>
                        </div>
                      ) : null}
                      <NotePrivacyControls
                        lectureId={doc.state.activeLectureId}
                        blocks={doc.state.blocks}
                        showInlineControls={false}
                      >
                        <LivingEditor
                          lectureId={doc.state.activeLectureId}
                          revision={doc.state.revision}
                          hydrateGeneration={doc.generation}
                          forceSyncNonce={editorForceSyncNonce}
                          canDocumentUndo={docHistory.state.canUndo}
                          canDocumentRedo={docHistory.state.canRedo}
                          onDocumentUndo={() => void handleDocumentUndo()}
                          onDocumentRedo={() => void handleDocumentRedo()}
                          onRestoreDeletedBlocks={handleRestoreDeletedBlocks}
                          blocks={doc.state.blocks}
                          attachEditor={doc.attachEditor}
                          observePlaybackTelemetry={playback.observeTelemetry}
                          getLatestPlaybackTelemetry={playback.getLatestTelemetry}
                          mode={canEditActiveLectureNotes ? editorMode : 'live'}
                          showJumpToLive={isCapturing}
                          theme={vault.state.theme}
                          activePlaybackMs={null}
                          isPlayingAudio={
                            playback.state.isPlaying &&
                            playback.state.lectureId === doc.state.activeLectureId
                          }
                          highlightedBlockId={highlightedBlockId}
                          restoreAnchorBlockId={restoreAnchorBlockId}
                          headerSlot={isCompact ? renderMobileInlineMeta() : renderDesktopMetaBar()}
                          bottomOverlayRef={
                            isCompact && editorMode === 'edit' ? mobileEditDockRef : mobileDockRef
                          }
                          hideInlineToolbar={true}
                          showTimestamps={isCompact ? uiPreferences.mobileShowTimestamps : true}
                          enableMobileTimestampPeek={
                            isCompact && !uiPreferences.mobileShowTimestamps && editorMode !== 'edit'
                          }
                          onEditorReady={setActiveEditor}
                          onFinishEditing={() => handleChangeEditorMode('live')}
                          onAnchorRestored={handleAnchorRestored}
                          onSeekAudio={(lectureId, ms) => void seekFromWorkspace(lectureId, ms)}
                          onTogglePlayPause={(lectureId) => void togglePlayPauseFromWorkspace(lectureId)}
                          onEditBlock={(input) => void doc.editBlock(input)}
                          onDeleteBlock={handleDeleteBlockWithUndo}
                          onDismissCapture={(input) => void handleDismissScreenCapture(input)}
                          onCreateBlock={async (input, replaceBlockId) => {
                            const reply = replaceBlockId
                              ? await doc.editBlock({
                                  lectureId: input.lectureId,
                                  blockId: replaceBlockId,
                                  type: input.type,
                                  contentMd: input.contentMd,
                                  codeLang: input.codeLang,
                                })
                              : await doc.createBlock(input);
                            if (!reply.ok) pushToast({ kind: 'error', title: 'Could not insert into this note' });
                            return reply;
                          }}
                          onLockBlock={(lectureId, blockId) =>
                            doc.markBlockLocallyLocked(lectureId, blockId)
                          }
                          onSaveAnchor={handleSaveAnchor}
                          onVisualBlocksChange={handleVisualBlocksChange}
                          audioRecoveryByBlockId={audioRecovery.snapshot.byBlockId}
                          onRetryAudioClip={(lectureId, blockId) =>
                            void audioRecovery.retryClip(lectureId, blockId)
                          }
                          onRetryLectureAudioClips={(lectureId) =>
                            void audioRecovery.retryLectureClips(lectureId)
                          }
                          onDismissAudioClip={(lectureId, blockId) =>
                            void audioRecovery.dismissClip(lectureId, blockId)
                          }
                          onOpenSettings={() => setSettingsOpen(true)}
                          onAboveViewportRecovery={handleAboveViewportRecovery}
                        />
                      </NotePrivacyControls>
                    </div>
                  </>
                )}
              </main>

              {(!isCompact || (activeLecture === null && activeCourse === null)) ? (
                <TranscriptStrip
                  visible={isCapturing && !showPlayer}
                  lectureId={doc.state.activeLectureId}
                  active={capture.state.captureState === 'RECORDING' && !capture.state.isSilenced}
                  theme={vault.state.theme}
                />
              ) : null}

              {showDesktopInspector ? (
                <DesktopEditDock
                  editor={activeEditor}
                  isEditing={editorMode === 'edit' && canEditActiveLectureNotes}
                  studioRailOpen={studioRailOpen}
                  onFinishEditing={() => handleChangeEditorMode('live')}
                  canDocumentUndo={docHistory.state.canUndo}
                  canDocumentRedo={docHistory.state.canRedo}
                  onDocumentUndo={() => void handleDocumentUndo()}
                  onDocumentRedo={() => void handleDocumentRedo()}
                  pill={{
                    theme: vault.state.theme,
                    audioStatus: dockAudioStatus,
                    courseId: activeCourse?.id ?? null,
                    canEdit: canEditActiveLectureNotes,
                    isEditing: editorMode === 'edit',
                    canAskAi: Boolean(activeLecture && supportsLectureQa),
                    onStart: handleRequestLectureForCourse,
                    onPause: (lectureId) => void capture.pause(lectureId),
                    onResume: handleResumeLecture,
                    onRequestStop: (lectureId, requiresConfirm) => {
                      if (requiresConfirm) {
                        setConfirmDialog({ type: 'end-lecture', lectureId });
                      } else {
                        handleStopLectureWithFeedback(lectureId);
                      }
                    },
                    onToggleEdit: () =>
                      handleChangeEditorMode(editorMode === 'edit' ? 'live' : 'edit'),
                  }}
                  askOpen={desktopAskOpen && activeLecture !== null && supportsLectureQa}
                  onAskOpenChange={setDesktopAskOpen}
                  onPinAskToRail={() => {
                    handleManualToggleStudioRail(true);
                    setStudioExternalTab('ask');
                  }}
                  askPanelProps={
                    activeLecture && supportsLectureQa
                      ? {
                          lectureId: activeLecture.id,
                          isCapturing,
                          turns: doc.state.qaTurns,
                          onAskQuestion: handleAskQuestion,
                          onUndoEdit: handleUndoQaEdit,
                          onClearChat: handleClearQa,
                          onSelectCitation: handleSelectCitation,
                          queuedQuestion,
                          onQueuedQuestionConsumed: handleConsumeQueuedQuestion,
                          lecture: activeLecture,
                          blocks: doc.state.blocks,
                          studyRecapEnabled: activeLecture.status === 'COMPLETED',
                          onBuildStudyRecap: handleBuildStudyRecap,
                          studyRecapBuilding: studyRecapBuildingLectureId === activeLecture.id,
                          autoFocusInput: true,
                        }
                      : null
                  }
                />
              ) : null}

              {showPlayer ? (
                <AudioPlayerBar
                  playback={playback.state}
                  theme={vault.state.theme}
                  isCompact={isCompact}
                  reviewSegments={reviewSegments}
                  reviewInterruptKey={reviewInterruptKey}
                  onTogglePlayPause={(lectureId) => void togglePlayPauseFromWorkspace(lectureId)}
                  onSeek={(lectureId, ms) => {
                    void playback.seek(lectureId, ms).then((reply) => {
                      if (!reply.ok && reply.error?.code === 'NOT_FOUND') {
                        pushToast({
                          id: 'playback-no-audio',
                          kind: 'info',
                          title: t('playback.noAudioTitle'),
                          description: t('playback.noAudioDesc'),
                        });
                      }
                    });
                  }}
                  onChangeSpeed={(speed) => void playback.setSpeed(speed)}
                  onClose={() => void playback.togglePlayPause(null)}
                />
              ) : null}

              {isCompact && !isLectureStudioActive && (activeLecture !== null || activeCourse !== null) ? (
                editorMode === 'edit' && canEditActiveLectureNotes && activeEditor ? (
                  <MobileEditDock
                    editor={activeEditor}
                    onFinishEditing={() => handleChangeEditorMode('live')}
                    canDocumentUndo={docHistory.state.canUndo}
                    canDocumentRedo={docHistory.state.canRedo}
                    onDocumentUndo={() => void handleDocumentUndo()}
                    onDocumentRedo={() => void handleDocumentRedo()}
                    shellRef={mobileEditDockRef}
                    lifted={showPlayer}
                  />
                ) : (
                  <RecorderPill
                    shellRef={mobileDockRef}
                    lifted={showPlayer}
                    transcriptSlot={
                      isCapturing && !showPlayer ? (
                        <TranscriptStrip
                          visible
                          variant="pill"
                          showVisualizer={false}
                          lectureId={doc.state.activeLectureId}
                          active={capture.state.captureState === 'RECORDING' && !capture.state.isSilenced}
                          theme={vault.state.theme}
                        />
                      ) : null
                    }
                    quickMarkSlot={
                      isCapturing && !showPlayer ? (
                        <QuickMarkBar onMark={handleQuickMark} align="end" />
                      ) : null
                    }
                    theme={vault.state.theme}
                    audioStatus={dockAudioStatus}
                    courseId={activeCourse?.id ?? null}
                    canEdit={canEditActiveLectureNotes}
                    isEditing={editorMode === 'edit'}
                    canAskAi={Boolean(activeLecture && supportsLectureQa)}
                    isAskAiOpen={mobileAskSheetOpen}
                    onOpenAskAi={openMobileAskSheet}
                    onStart={handleRequestLectureForCourse}
                    onPause={(lectureId) => void capture.pause(lectureId)}
                    onResume={handleResumeLecture}
                    onRequestStop={(lectureId, requiresConfirm) => {
                      if (requiresConfirm) {
                        setConfirmDialog({ type: 'end-lecture', lectureId });
                      } else {
                        handleStopLectureWithFeedback(lectureId);
                      }
                    }}
                    onToggleEdit={() =>
                      handleChangeEditorMode(editorMode === 'edit' ? 'live' : 'edit')
                    }
                  />
                )
              ) : null}
            </div>

            {showDesktopInspector ? (
              <StudioRailDock
                open={studioRailOpen}
                onOpenChange={handleManualToggleStudioRail}
              >
                {renderStudioRail({ onCollapse: () => handleManualToggleStudioRail(false) })}
              </StudioRailDock>
            ) : null}
          </div>
        </>
      )}
      </div>
      {!isCapturing &&
      (activeView === 'home' || (activeView === 'lecture' && doc.state.courses.length === 0)) ? (
        <PwaInstallBanner />
      ) : null}

      {isCompact && viewedCourse && runtime.courseQa ? (
        <CourseAskSheet
          open={activeView === 'course' && courseAskCourseId === viewedCourse.id}
          isCompact={true}
          theme={vault.state.theme}
          course={viewedCourse}
          lectureCount={doc.state.lectures.filter((l) => l.courseId === viewedCourse.id).length}
          courseQa={runtime.courseQa}
          onClose={() => setCourseAskCourseId(null)}
          onSelectCitation={handleSelectCourseCitation}
          onExpandToFullChat={(turns) =>
            handleExpandCourseAskToFullChat(viewedCourse.id, turns)
          }
        />
      ) : null}

      {isCompact && homeAskCourse && runtime.courseQa ? (
        <CourseAskSheet
          open={activeView === 'home' && homeAskOpen}
          isCompact={true}
          theme={vault.state.theme}
          course={homeAskCourse}
          lectureCount={homeAskLectureCount}
          courseQa={runtime.courseQa}
          initialQuestion={homeAskInitialQuestion}
          onInitialQuestionConsumed={() => setHomeAskInitialQuestion(null)}
          onClose={() => setHomeAskOpen(false)}
          onSelectCitation={handleSelectCourseCitation}
          onExpandToFullChat={handleExpandHomeAskToFullChat}
        />
      ) : null}

      <MobileStudioRailSheet
        open={studioRailSheetOpen && isCompact && activeView === 'lecture'}
        onClose={() => setStudioRailSheetOpen(false)}
      >
        {renderStudioRail({
          fluid: true,
          onSelectHeading: (blockId) => {
            setStudioRailSheetOpen(false);
            handleSelectHeading(blockId);
          },
          onSelectCitation: (citation) => {
            setStudioRailSheetOpen(false);
            handleSelectCitation(citation);
          },
          onStartLecture: (courseId) => {
            setStudioRailSheetOpen(false);
            handleRequestLectureForCourse(courseId);
          },
        })}
      </MobileStudioRailSheet>

      <MobileStudioRailSheet
        open={
          mobileAskSheetOpen &&
          isCompact &&
          activeView === 'lecture' &&
          activeLecture !== null &&
          supportsLectureQa
        }
        onClose={() => setMobileAskSheetOpen(false)}
        mode="ask-only"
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
            queuedQuestion={queuedQuestion}
            onQueuedQuestionConsumed={handleConsumeQueuedQuestion}
            lecture={activeLecture}
            blocks={doc.state.blocks}
            studyRecapEnabled={activeLecture.status === 'COMPLETED'}
            onBuildStudyRecap={handleBuildStudyRecap}
            studyRecapBuilding={studyRecapBuildingLectureId === activeLecture?.id}
            autoFocusInput
          />
        ) : null}
      </MobileStudioRailSheet>

      <MobileStudioControlsSheet
        open={studioControlsOpen && isCompact && activeView === 'lecture'}
        theme={vault.state.theme}
        activeCourse={activeCourse}
        activeLecture={activeLecture}
        isCapturing={isCapturing}
        showRecordingNotice={showRecordingNotice}
        canEditNotes={canEditActiveLectureNotes}
        editorMode={editorMode}
        isStarred={activeLecture ? isStarred(activeLecture.id) : false}
        captureSources={capture.state.captureSources}
        activeSourceId={capture.state.activeSourceId}
        meetingTabAudioHint={browserTabAudioSupport.shortHint}
        studioPreferences={preferences}
        onSaveStudioPreferences={savePreferences}
        activeSessionStyle={sessionNoteStyle.activeSessionStyle}
        sessionCustomPrompt={sessionNoteStyle.sessionCustomPrompt}
        liveSwitchPending={sessionNoteStyle.liveSwitchPending}
        styleSwitching={sessionNoteStyle.styleSwitching}
        onSwitchSessionStyle={sessionNoteStyle.handleSwitchSessionStyle}
        onApplyLiveStyleNow={sessionNoteStyle.handleApplyLiveStyleNow}
        onToggleStarred={handleToggleStarred}
        onClose={() => setStudioControlsOpen(false)}
        onChangeEditorMode={handleChangeEditorMode}
        onSelectSource={handleSelectCaptureSource}
        onSetTheme={(theme) => void vault.setTheme(theme)}
        mobileShowTimestamps={uiPreferences.mobileShowTimestamps}
        onToggleMobileShowTimestamps={(show) => saveUiPreferences({ mobileShowTimestamps: show })}
        onOpenFindInNote={openSessionFind}
        onOpenSidebar={() => setSidebarOpen(true)}
        onOpenExportModal={() => setExportModalOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <GlobalSearchModal
        open={globalSearchOpen}
        isCompact={isCompact}
        theme={vault.state.theme}
        initialQuery={globalSearchInitialQuery}
        courses={doc.state.courses}
        lectures={reconciledLectures}
        activeBlocks={doc.state.blocks}
        searchQuery={doc.state.searchQuery ?? ''}
        searchHits={doc.state.searchHits ?? []}
        supportsLectureQa={supportsLectureQa}
        onClose={closeGlobalSearch}
        onSearchChange={handleSearchChange}
        onSelectHit={handleSelectSearchHit}
        onSelectCourse={openCourseDetail}
        onAskAiWithQuery={handleAskAiPrompt}
        onToggleTheme={() =>
          void vault.setTheme(vault.state.theme === 'light' ? 'dark' : 'light')
        }
      />

      <ExportShareModal
        open={exportModalOpen && activeLecture !== null}
        isCompact={isCompact}
        course={exportCourse}
        lecture={activeLecture}
        blocks={doc.state.blocks}
        hasSavedAudio={savedAudioAvailable}
        onClose={() => setExportModalOpen(false)}
        onExportBridge={handleExportMarkdown}
        onDownloadAudio={handleDownloadAudio}
        onOpenFileSummary={!isCapturing && runtime.importLectureFile ? (lecture) => {
          setExportModalOpen(false);
          setFileSummaryLecture(lecture);
        } : undefined}
      />

      {fileSummaryLecture && runtime.importLectureFile ? (
        <FileSummaryDialog
          importLectureFile={runtime.importLectureFile}
          lecture={fileSummaryLecture}
          onClose={() => setFileSummaryLecture(null)}
        />
      ) : null}

      {fileImportCourse && runtime.importCourseFile ? (
        <FileSummaryDialog
          importCourseFile={runtime.importCourseFile}
          course={fileImportCourse}
          courses={fileImportTarget?.fromHome ? doc.state.courses : undefined}
          onClose={() => setFileImportTarget(null)}
        />
      ) : null}

      <NewLectureModeDialog
        open={newLecturePrompt !== null}
        courses={doc.state.courses}
        initialCourseId={newLecturePrompt?.courseId ?? null}
        allowCourseChange={newLecturePrompt?.allowCourseChange ?? false}
        captureSources={capture.state.captureSources}
        activeSourceId={capture.state.activeSourceId}
        tabAudioSupport={browserTabAudioSupport}
        captureBusy={captureBusy}
        summaryStyle={preferences.summaryStyle}
        onChangeSummaryStyle={(style) => savePreferences({ ...preferences, summaryStyle: style })}
        noteLanguage={noteLanguage}
        onChangeNoteLanguage={setNoteLanguage}
        onClose={() => setNewLecturePrompt(null)}
        onConfirmStart={handleConfirmNewLectureMode}
      />

      <CourseDialog
        open={courseDialogOpen}
        editingCourse={editingCourse}
        onClose={handleCloseCourseDialog}
        onSave={(input) => {
          const isEdit = Boolean(input.id);
          void doc.saveCourse(input);
          pushToast({
            kind: 'success',
            title: isEdit ? 'Course updated' : 'Course created',
            description: input.title.trim(),
          });
        }}
      />

      <SettingsDialog
        open={settingsOpen}
        settings={redactedSettings}
        capabilities={capabilities}
        hasCloudAuth={runtime.hasCloudAuth?.()}
        theme={vault.state.theme}
        permissions={capture.state.permissions}
        studioPreferences={preferences}
        testConnectionResult={testConnectionResult}
        userProfile={userProfile}
        onClose={handleCloseSettings}
        onSave={handleSaveSettings}
        onSaveStudioPreferences={savePreferences}
        onTestConnection={handleTestConnection}
        onTestConnectionForMode={
          runtime.testEndpointForMode ? handleTestConnectionForMode : undefined
        }
        probePersonalModels={
          runtime.probePersonalModels ? handleProbePersonalModels : undefined
        }
        secretPersistence={runtime.secretPersistence}
        noteLanguage={noteLanguage}
        onChangeNoteLanguage={setNoteLanguage}
        onSetTheme={(theme) => void vault.setTheme(theme)}
        onRequestPermission={(kind) => void capture.requestPermissions(kind)}
        onOpenAccount={() => {
          setSettingsOpen(false);
          openWelcomeView();
        }}
        onSignOut={handleRequestSignOut}
        onReplayOnboarding={onboarding.replayGuide}
      />

      <ConfirmDialogs
        dialog={confirmDialog}
        onCancel={handleCloseConfirm}
        onConfirmSignOut={() => {
          setConfirmDialog(null);
          signOutToGuest();
          pushToast({
            kind: 'info',
            title: t('settings.signedOutTitle'),
            description: t('settings.signedOutDesc'),
          });
        }}
        onConfirmEndLecture={(lectureId) => {
          setConfirmDialog(null);
          handleStopLectureWithFeedback(lectureId);
        }}
        onConfirmDeleteLecture={async (lectureId) => {
          const title = confirmDialog?.type === 'delete-lecture' ? confirmDialog.title : undefined;
          setConfirmDialog(null);
          if (await handleDeleteLecture(lectureId)) {
            pushToast({
              kind: 'info',
              title: 'Lecture deleted',
              description: title,
            });
          }
        }}
        onConfirmDeleteLectures={(lectureIds) => {
          setConfirmDialog(null);
          void handleDeleteLectures(lectureIds);
        }}
        onConfirmDeleteCourse={(courseId) => {
          const title = confirmDialog?.type === 'delete-course' ? confirmDialog.title : undefined;
          setConfirmDialog(null);
          handleDeleteCourse(courseId);
          pushToast({
            kind: 'info',
            title: 'Course deleted',
            description: title,
          });
        }}
      />

      <OnboardingSpotlightOverlay
        controller={onboarding}
        theme={vault.state.theme}
        isCompact={isCompact}
      />

      <ToastViewport isCompact={isCompact} />
    </div>
    </CloudAuthGate>
    </CloudSessionContext.Provider>
  );
}

function StandaloneWorkspaceShell() {
  const disposedRef = useRef<WeakSet<HostRuntime>>(new WeakSet());
  const [runtime, setRuntime] = useState<HostRuntime>(() => createDefaultHostRuntime());
  const hasToastProvider = useHasToastProvider();

  useEffect(() => {
    if (disposedRef.current.has(runtime)) {
      setRuntime(createDefaultHostRuntime());
      return;
    }
    const activeRuntime = runtime;
    return () => {
      disposedRef.current.add(activeRuntime);
      activeRuntime.dispose();
    };
  }, [runtime]);

  const content = (
    <HostRuntimeProvider runtime={runtime}>
      <WorkspaceShellInner />
    </HostRuntimeProvider>
  );

  return hasToastProvider ? content : <ToastProvider>{content}</ToastProvider>;
}

export function WorkspaceShell(_props: WorkspaceShellProps = {}) {
  const existingRuntime = useOptionalHostRuntime();
  const hasToastProvider = useHasToastProvider();

  if (existingRuntime) {
    return hasToastProvider ? (
      <WorkspaceShellInner />
    ) : (
      <ToastProvider>
        <WorkspaceShellInner />
      </ToastProvider>
    );
  }
  return <StandaloneWorkspaceShell />;
}
