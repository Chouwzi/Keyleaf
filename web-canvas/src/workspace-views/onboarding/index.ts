export {
  GhostCursorCue,
  type GhostCursorCueProps,
  type GhostCursorRect,
} from './GhostCursorCue';
export {
  OnboardingPracticeStage,
  type OnboardingPracticeStageProps,
} from './OnboardingPracticeStage';
export {
  OnboardingSpotlightOverlay,
  type OnboardingSpotlightOverlayProps,
} from './OnboardingSpotlightOverlay';
export {
  ONBOARDING_STEPS,
  getOnboardingStepByIndex,
  getStepBodyKey,
} from './onboardingSteps';
export {
  ONBOARDING_STORAGE_KEY,
  hasOnboardingQueryOverride,
  readOnboardingRecord,
  writeOnboardingRecord,
} from './onboardingStorage';
export type {
  CardPlacement,
  MobileDockPosition,
  OnboardingMode,
  OnboardingPersistedRecord,
  OnboardingPersistedStatus,
  OnboardingPhase,
  OnboardingStepDefinition,
  OnboardingStepId,
  RectBox,
  SpotlightCutout,
  SpotlightLayout,
} from './onboardingTypes';
export {
  useOnboardingGuide,
  type OnboardingGuideController,
  type PracticeStageState,
  type UseOnboardingGuideOptions,
} from './useOnboardingGuide';
export {
  computeSpotlightLayout,
  useTargetGeometry,
  type ComputeSpotlightLayoutParams,
  type TargetGeometryResult,
  type UseTargetGeometryParams,
} from './useTargetGeometry';
