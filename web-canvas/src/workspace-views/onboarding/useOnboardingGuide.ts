import { useCallback, useEffect, useRef, useState } from 'react';
import { getOnboardingStepByIndex, ONBOARDING_STEPS } from './onboardingSteps';
import {
  hasOnboardingQueryOverride,
  readOnboardingRecord,
  writeOnboardingRecord,
} from './onboardingStorage';
import type { OnboardingMode, OnboardingPhase, OnboardingStepId } from './onboardingTypes';

const MOCK_RECORDING_PREVIEW_MS = 1300;
const MOCK_AI_PREVIEW_MS = 900;

export type UseOnboardingGuideOptions = Readonly<{
  hydrated: boolean;
  cloudSyncing: boolean;
  authBlocked: boolean;
  activeView: string;
  courseCount: number;
  lectureCount: number;
  isCapturing: boolean;
  hasOpenWorkspaceOverlay: boolean;
  onOpenSettingsAfterComplete?: () => void;
}>;

export type PracticeStageState = Readonly<{
  sampleCourseCreated: boolean;
  mockRecordingPhase: 'idle' | 'recording' | 'captured';
  mockAiOpened: boolean;
}>;

export type OnboardingGuideController = Readonly<{
  phase: OnboardingPhase;
  mode: OnboardingMode;
  stepIndex: number;
  stepId: OnboardingStepId;
  totalSteps: number;
  suspended: boolean;
  practiceState: PracticeStageState;
  startTour: () => void;
  replayGuide: () => void;
  triggerStepAction: (stepId: OnboardingStepId) => void;
  advanceStep: () => void;
  dismissGuide: () => void;
  completeGuide: (opts?: { openSettings?: boolean }) => void;
}>;

const INITIAL_PRACTICE_STATE: PracticeStageState = {
  sampleCourseCreated: false,
  mockRecordingPhase: 'idle',
  mockAiOpened: false,
};

function hasOpenDomDialog(): boolean {
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }
  const dialogs = document.body.querySelectorAll('[role="dialog"], [role="alertdialog"]');
  for (const node of dialogs) {
    if (
      node.getAttribute('aria-hidden') === 'true' ||
      node.hasAttribute('hidden') ||
      node.closest('[aria-hidden="true"], [inert]') !== null
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function hasVisiblePwaBanner(): boolean {
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }
  const banner = document.body.querySelector('[data-testid="pwa-install-banner"]');
  if (!banner) {
    return false;
  }
  return banner.getAttribute('aria-hidden') !== 'true' && !banner.hasAttribute('hidden');
}

function isReducedMotionPreferred(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function useOnboardingGuide(options: UseOnboardingGuideOptions): OnboardingGuideController {
  const {
    hydrated,
    cloudSyncing,
    authBlocked,
    activeView,
    courseCount,
    lectureCount,
    isCapturing,
    hasOpenWorkspaceOverlay,
    onOpenSettingsAfterComplete,
  } = options;

  const [phase, setPhase] = useState<OnboardingPhase>('idle');
  const [mode, setMode] = useState<OnboardingMode>('first-run');
  const [stepIndex, setStepIndex] = useState<number>(0);
  const [practiceState, setPracticeState] = useState<PracticeStageState>(INITIAL_PRACTICE_STATE);
  const [domDialogOpen, setDomDialogOpen] = useState<boolean>(false);
  const [pwaBannerOpen, setPwaBannerOpen] = useState<boolean>(false);

  const phaseRef = useRef<OnboardingPhase>('idle');
  const stepIndexRef = useRef<number>(0);
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingStepActionRef = useRef<OnboardingStepId | null>(null);
  const sessionSettledRef = useRef<boolean>(false);
  const queryOverrideConsumedRef = useRef<boolean>(false);
  const onOpenSettingsRef = useRef(onOpenSettingsAfterComplete);
  const hasOpenWorkspaceOverlayRef = useRef(hasOpenWorkspaceOverlay);
  const isBlockedForActiveTour = authBlocked || activeView === 'welcome' || isCapturing;
  const blockedForActiveTourRef = useRef<boolean>(isBlockedForActiveTour);
  blockedForActiveTourRef.current = isBlockedForActiveTour;

  useEffect(() => {
    onOpenSettingsRef.current = onOpenSettingsAfterComplete;
  }, [onOpenSettingsAfterComplete]);

  useEffect(() => {
    hasOpenWorkspaceOverlayRef.current = hasOpenWorkspaceOverlay;
  }, [hasOpenWorkspaceOverlay]);

  const clearPendingTimer = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
    pendingStepActionRef.current = null;
  }, []);

  useEffect(() => clearPendingTimer, [clearPendingTimer]);

  useEffect(() => {
    if (phase === 'active' && isBlockedForActiveTour) {
      clearPendingTimer();
      phaseRef.current = 'idle';
      stepIndexRef.current = 0;
      setPhase('idle');
      setStepIndex(0);
      setPracticeState(INITIAL_PRACTICE_STATE);
      return;
    }

    if (
      !queryOverrideConsumedRef.current &&
      hydrated &&
      !isBlockedForActiveTour &&
      hasOnboardingQueryOverride()
    ) {
      queryOverrideConsumedRef.current = true;
      clearPendingTimer();
      phaseRef.current = 'active';
      stepIndexRef.current = 0;
      setMode('first-run');
      setStepIndex(0);
      setPracticeState(INITIAL_PRACTICE_STATE);
      setPhase('active');
      return;
    }

    const isEligibleForFirstRun =
      hydrated &&
      !cloudSyncing &&
      !isBlockedForActiveTour &&
      courseCount === 0 &&
      lectureCount === 0;

    if (phase === 'invite' && !isEligibleForFirstRun) {
      clearPendingTimer();
      phaseRef.current = 'idle';
      setPhase('idle');
      return;
    }

    if (
      phase === 'idle' &&
      isEligibleForFirstRun &&
      !sessionSettledRef.current &&
      readOnboardingRecord() === null
    ) {
      phaseRef.current = 'invite';
      stepIndexRef.current = 0;
      setMode('first-run');
      setStepIndex(0);
      setPhase('invite');
    }
  }, [
    clearPendingTimer,
    cloudSyncing,
    courseCount,
    hydrated,
    isBlockedForActiveTour,
    lectureCount,
    phase,
  ]);

  useEffect(() => {
    if (phase !== 'invite' || typeof document === 'undefined' || !document.body) {
      setDomDialogOpen(false);
      setPwaBannerOpen(false);
      return;
    }

    const syncDomOverlayState = () => {
      setDomDialogOpen(hasOpenDomDialog());
      setPwaBannerOpen(hasVisiblePwaBanner());
    };

    syncDomOverlayState();

    if (typeof MutationObserver === 'undefined') {
      return;
    }

    const observer = new MutationObserver(syncDomOverlayState);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role', 'hidden', 'aria-hidden', 'data-testid'],
    });

    return () => {
      observer.disconnect();
    };
  }, [phase]);

  const completeGuide = useCallback(
    (opts?: { openSettings?: boolean }) => {
      clearPendingTimer();
      sessionSettledRef.current = true;
      writeOnboardingRecord('completed');
      phaseRef.current = 'idle';
      stepIndexRef.current = 0;
      setPhase('idle');
      setStepIndex(0);
      setPracticeState(INITIAL_PRACTICE_STATE);
      if (opts?.openSettings === true) {
        onOpenSettingsRef.current?.();
      }
    },
    [clearPendingTimer],
  );

  const dismissGuide = useCallback(() => {
    clearPendingTimer();
    sessionSettledRef.current = true;
    writeOnboardingRecord('dismissed');
    phaseRef.current = 'idle';
    stepIndexRef.current = 0;
    setPhase('idle');
    setStepIndex(0);
    setPracticeState(INITIAL_PRACTICE_STATE);
  }, [clearPendingTimer]);

  const startTour = useCallback(() => {
    if (blockedForActiveTourRef.current) {
      return;
    }
    clearPendingTimer();
    phaseRef.current = 'active';
    stepIndexRef.current = 0;
    setMode('first-run');
    setStepIndex(0);
    setPracticeState(INITIAL_PRACTICE_STATE);
    setPhase('active');
  }, [clearPendingTimer]);

  const replayGuide = useCallback(() => {
    if (blockedForActiveTourRef.current) {
      return;
    }
    clearPendingTimer();
    phaseRef.current = 'active';
    stepIndexRef.current = 0;
    setMode('replay');
    setStepIndex(0);
    setPracticeState(INITIAL_PRACTICE_STATE);
    setPhase('active');
  }, [clearPendingTimer]);

  const triggerStepAction = useCallback(
    (stepId: OnboardingStepId) => {
      if (phaseRef.current !== 'active') {
        return;
      }
      if (stepId !== getOnboardingStepByIndex(stepIndexRef.current).id) {
        return;
      }

      const reducedMotion = isReducedMotionPreferred();

      switch (stepId) {
        case 'create-course': {
          clearPendingTimer();
          setPracticeState((prev) => ({
            ...prev,
            sampleCourseCreated: true,
          }));
          stepIndexRef.current = 1;
          setStepIndex(1);
          return;
        }
        case 'start-lecture': {
          if (reducedMotion) {
            clearPendingTimer();
            setPracticeState((prev) => ({
              ...prev,
              sampleCourseCreated: true,
              mockRecordingPhase: 'captured',
            }));
            stepIndexRef.current = 2;
            setStepIndex(2);
            return;
          }
          if (pendingStepActionRef.current === 'start-lecture') {
            return;
          }
          clearPendingTimer();
          setPracticeState((prev) => ({
            ...prev,
            sampleCourseCreated: true,
            mockRecordingPhase: 'recording',
          }));
          pendingStepActionRef.current = 'start-lecture';
          pendingTimerRef.current = setTimeout(() => {
            pendingTimerRef.current = null;
            pendingStepActionRef.current = null;
            setPracticeState((prev) => ({
              ...prev,
              sampleCourseCreated: true,
              mockRecordingPhase: 'captured',
            }));
            stepIndexRef.current = 2;
            setStepIndex(2);
          }, MOCK_RECORDING_PREVIEW_MS);
          return;
        }
        case 'studio-ai': {
          if (reducedMotion) {
            clearPendingTimer();
            setPracticeState((prev) => ({
              ...prev,
              sampleCourseCreated: true,
              mockRecordingPhase: 'captured',
              mockAiOpened: true,
            }));
            stepIndexRef.current = 3;
            setStepIndex(3);
            return;
          }
          if (pendingStepActionRef.current === 'studio-ai') {
            return;
          }
          clearPendingTimer();
          setPracticeState((prev) => ({
            ...prev,
            sampleCourseCreated: true,
            mockRecordingPhase: 'captured',
            mockAiOpened: true,
          }));
          pendingStepActionRef.current = 'studio-ai';
          pendingTimerRef.current = setTimeout(() => {
            pendingTimerRef.current = null;
            pendingStepActionRef.current = null;
            stepIndexRef.current = 3;
            setStepIndex(3);
          }, MOCK_AI_PREVIEW_MS);
          return;
        }
        case 'open-settings': {
          completeGuide({ openSettings: true });
          return;
        }
      }
    },
    [clearPendingTimer, completeGuide],
  );

  const advanceStep = useCallback(() => {
    if (phaseRef.current !== 'active') {
      return;
    }
    clearPendingTimer();

    const currentIndex = stepIndexRef.current;
    if (currentIndex >= ONBOARDING_STEPS.length - 1) {
      completeGuide({ openSettings: false });
      return;
    }

    const nextIndex = currentIndex + 1;
    stepIndexRef.current = nextIndex;
    setStepIndex(nextIndex);
    setPracticeState((prev) => {
      let mockRecordingPhase: PracticeStageState['mockRecordingPhase'] = prev.mockRecordingPhase;
      if (nextIndex >= 2 || prev.mockRecordingPhase === 'recording') {
        mockRecordingPhase = 'captured';
      }
      return {
        sampleCourseCreated: prev.sampleCourseCreated || nextIndex >= 1,
        mockRecordingPhase,
        mockAiOpened: prev.mockAiOpened || nextIndex >= 3,
      };
    });
  }, [clearPendingTimer, completeGuide]);

  useEffect(() => {
    if ((phase !== 'invite' && phase !== 'active') || typeof window === 'undefined') {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      if (hasOpenDomDialog()) {
        return;
      }
      if (phase === 'invite' && (hasOpenWorkspaceOverlayRef.current || hasVisiblePwaBanner())) {
        return;
      }
      event.preventDefault();
      dismissGuide();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [dismissGuide, phase]);

  const currentStep = getOnboardingStepByIndex(stepIndex);
  const suspended =
    hasOpenWorkspaceOverlay || (phase === 'invite' && (domDialogOpen || pwaBannerOpen));

  return {
    phase,
    mode,
    stepIndex,
    stepId: currentStep.id,
    totalSteps: ONBOARDING_STEPS.length,
    suspended,
    practiceState,
    startTour,
    replayGuide,
    triggerStepAction,
    advanceStep,
    dismissGuide,
    completeGuide,
  };
}
