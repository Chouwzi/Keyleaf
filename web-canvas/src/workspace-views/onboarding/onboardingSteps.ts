import type { TranslationKey } from '../../i18n';
import type { OnboardingStepDefinition } from './onboardingTypes';

export const ONBOARDING_STEPS: readonly OnboardingStepDefinition[] = [
  {
    id: 'create-course',
    targetId: 'practice-create-course',
    titleKey: 'onboarding.step1Title',
    bodyPointerKey: 'onboarding.step1BodyPointer',
    bodyTouchKey: 'onboarding.step1BodyTouch',
  },
  {
    id: 'start-lecture',
    targetId: 'practice-start-lecture',
    titleKey: 'onboarding.step2Title',
    bodyPointerKey: 'onboarding.step2BodyPointer',
    bodyTouchKey: 'onboarding.step2BodyTouch',
  },
  {
    id: 'studio-ai',
    targetId: 'practice-studio-ai',
    titleKey: 'onboarding.step3Title',
    bodyPointerKey: 'onboarding.step3BodyPointer',
    bodyTouchKey: 'onboarding.step3BodyTouch',
  },
  {
    id: 'open-settings',
    targetId: 'practice-open-settings',
    titleKey: 'onboarding.step4Title',
    bodyPointerKey: 'onboarding.step4BodyPointer',
    bodyTouchKey: 'onboarding.step4BodyTouch',
  },
] as const;

export function getOnboardingStepByIndex(index: number): OnboardingStepDefinition {
  const normalized = Number.isFinite(index) ? Math.trunc(index) : 0;
  const clamped = Math.max(0, Math.min(ONBOARDING_STEPS.length - 1, normalized));
  return ONBOARDING_STEPS[clamped]!;
}

export function getStepBodyKey(
  step: OnboardingStepDefinition,
  isCoarsePointer: boolean,
): TranslationKey {
  return isCoarsePointer ? step.bodyTouchKey : step.bodyPointerKey;
}
