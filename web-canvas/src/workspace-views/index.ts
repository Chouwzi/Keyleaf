export { WorkspaceShell, type WorkspaceShellProps } from './WorkspaceShell';
export { HomeView, type HomeViewProps } from './HomeView';
export { CourseDetailView, type CourseDetailViewProps } from './CourseDetailView';
export { WelcomeSignInView, type WelcomeSignInViewProps } from './WelcomeSignInView';
export {
  GlobalSearchModal,
  type GlobalSearchModalProps,
  type GlobalSearchScope,
} from './GlobalSearchModal';
export {
  ExportShareModal,
  type ExportFileFormat,
  type ExportShareModalProps,
  type ExportShareTab,
  type ShareAccessMode,
} from './ExportShareModal';
export { CourseSidebar, type CourseSidebarProps } from './CourseSidebar';
export { TopCourseStrip, type TopCourseStripProps } from './TopCourseStrip';
export { LectureHeader, type LectureHeaderProps } from './LectureHeader';
export { MobileFloatingDock, type MobileFloatingDockProps } from './MobileFloatingDock';
export {
  MobileStudioControlsSheet,
  type MobileStudioControlsSheetProps,
} from './MobileStudioControlsSheet';
export {
  DesktopStudioRail,
  extractCleanOutlineItems,
  type DesktopStudioRailProps,
  type OutlineItem,
  type StudioInspectorView,
} from './DesktopStudioRail';
export {
  DEFAULT_STUDIO_PREFERENCES,
  useStudioPreferences,
  type StudioPreferences,
} from './useStudioPreferences';
export {
  DEFAULT_WORKSPACE_UI_PREFERENCES,
  GUEST_USER_PROFILE,
  STARRED_LECTURES_STORAGE_KEY,
  USER_PROFILE_STORAGE_KEY,
  WORKSPACE_UI_PREFS_STORAGE_KEY,
  deriveProfileInitials,
  normalizeUserProfile,
  useStarredLectures,
  useUserProfile,
  useWorkspaceUiPreferences,
  type ProfileProvider,
  type UserProfile,
  type WorkspaceUiPreferences,
  type WorkspaceView,
} from './useWorkspaceStorage';
export { CourseDialog, COURSE_SWATCHES, type CourseDialogProps } from './CourseDialog';
export { SettingsDialog, type SettingsDialogProps } from './SettingsDialog';
export { AudioPlayerBar, type AudioPlayerBarProps } from './AudioPlayerBar';
export { TranscriptStrip, type TranscriptStripProps } from './TranscriptStrip';
export { EmptyWorkspaceState, type EmptyWorkspaceStateProps } from './EmptyWorkspaceState';
export { SetupAndAlertBanners, type SetupAndAlertBannersProps } from './SetupAndAlertBanners';
export { ConfirmDialogs, type ConfirmDialogKind, type ConfirmDialogsProps } from './ConfirmDialogs';
export { sanitizePlainError } from './plainErrors';
export {
  AskCoursePanel,
  StudyPanel,
  readStudyProgress,
  useStudyProgress,
  type AskCoursePanelProps,
  type CardReviewState,
  type CourseAnswerEntry,
  type StudyHintRequest,
  type StudyPanelProps,
  type StudyProgress,
} from './study';
