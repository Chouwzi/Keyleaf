import type { TranslationKey } from '../../i18n';

export type OnboardingStepId = 'create-course' | 'start-lecture' | 'studio-ai' | 'open-settings';

export type OnboardingPhase = 'idle' | 'invite' | 'active';

export type OnboardingMode = 'first-run' | 'replay';

export type OnboardingPersistedStatus = 'completed' | 'dismissed';

export type OnboardingPersistedRecord = Readonly<{
  version: 1;
  status: OnboardingPersistedStatus;
  updatedAt: number;
}>;

export type OnboardingStepDefinition = Readonly<{
  id: OnboardingStepId;
  targetId: string;
  titleKey: TranslationKey;
  bodyPointerKey: TranslationKey;
  bodyTouchKey: TranslationKey;
}>;

export type RectBox = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
}>;

export type CardPlacement = 'bottom' | 'top' | 'right' | 'left';

export type MobileDockPosition = 'bottom' | 'top';

export type SpotlightCutout = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
}>;

export type SpotlightLayout = Readonly<{
  cutout: SpotlightCutout;
  cardTop: number;
  cardLeft: number;
  placement: CardPlacement;
  beakOffset: number;
  mobileDock: MobileDockPosition;
}>;
