import { useEffect, useId, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import type { AppTheme } from '../../bridge-client/types';
import { useI18n } from '../../i18n';
import { CustomButton, Icon, KeyleafLogo, trapTabKey } from '../../ui-primitives';
import { GhostCursorCue } from './GhostCursorCue';
import './onboardingGuide.css';
import { OnboardingPracticeStage } from './OnboardingPracticeStage';
import {
  getOnboardingStepByIndex,
  getStepBodyKey,
  ONBOARDING_STEPS,
} from './onboardingSteps';
import type { OnboardingGuideController } from './useOnboardingGuide';
import { useTargetGeometry } from './useTargetGeometry';

export type OnboardingSpotlightOverlayProps = Readonly<{
  controller: OnboardingGuideController;
  theme: AppTheme;
  isCompact: boolean;
}>;

function hasActiveModalDialog(): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  const modals = document.querySelectorAll('[role="dialog"][aria-modal="true"], [role="alertdialog"]');
  for (const node of modals) {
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

function isBackgroundWorkspaceShortcut(event: KeyboardEvent): boolean {
  const lowerKey = event.key.toLowerCase();
  const isPrimaryMod = (event.ctrlKey || event.metaKey) && !event.altKey;
  if (isPrimaryMod) {
    return (
      lowerKey === 'k' ||
      lowerKey === 'f' ||
      lowerKey === 'z' ||
      lowerKey === 'y' ||
      (lowerKey === 'e' && event.shiftKey)
    );
  }
  const isAltOnly = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  if (isAltOnly) {
    return (
      lowerKey === 's' ||
      event.code === 'KeyS' ||
      /^[1-4]$/.test(event.key) ||
      /^Digit[1-4]$/.test(event.code)
    );
  }
  const isPlainKey = !event.ctrlKey && !event.metaKey && !event.altKey;
  if (isPlainKey) {
    return lowerKey === 'r' || lowerKey === 'n';
  }
  return false;
}

function readMediaMatch(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

function useReactiveMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => readMediaMatch(query));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    let mql: MediaQueryList | null = null;
    try {
      mql = window.matchMedia(query);
      if (!mql) return;
      setMatches(mql.matches);
    } catch {
      return;
    }
    const handleChange = (event: MediaQueryListEvent) => {
      setMatches(event.matches);
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleChange);
      return () => mql.removeEventListener('change', handleChange);
    }
    mql.addListener?.(handleChange);
    return () => mql.removeListener?.(handleChange);
  }, [query]);

  return matches;
}

export function OnboardingSpotlightOverlay({
  controller,
  theme,
  isCompact,
}: OnboardingSpotlightOverlayProps): ReactElement | null {
  const { t } = useI18n();
  const isCoarsePointer = useReactiveMediaQuery('(pointer: coarse)');
  const reducedMotion = useReactiveMediaQuery('(prefers-reduced-motion: reduce)');
  const portalRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const [liveMessage, setLiveMessage] = useState<string>('');
  const rawMaskId = useId();
  const maskId = `kl-onboarding-mask-${rawMaskId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const isActive = controller.phase === 'active';
  const currentStep = getOnboardingStepByIndex(controller.stepIndex);
  const { targetRect, layout } = useTargetGeometry({
    targetId: isActive ? currentStep.targetId : null,
    active: isActive,
    isCompact,
    cardRef,
  });

  const stepCounterText = t('onboarding.stepCounter', {
    current: controller.stepIndex + 1,
    total: controller.totalSteps,
  });
  const stepTitle = t(currentStep.titleKey);
  const stepBody = t(getStepBodyKey(currentStep, isCoarsePointer));
  const pendingAnnouncement = `${stepCounterText}. ${stepTitle}. ${stepBody}`;

  // Isolate background #root, contain keyboard Tab focus, beat SettingsDialog focus restore,
  // and restore focus cleanly upon exiting active walkthrough.
  useEffect(() => {
    if (!isActive || typeof document === 'undefined') {
      return;
    }

    const activeEl = document.activeElement;
    previousFocusRef.current =
      activeEl instanceof HTMLElement &&
      activeEl !== document.body &&
      activeEl !== document.documentElement
        ? activeEl
        : null;

    const appRoot = document.getElementById('root') as (HTMLElement & { inert?: boolean }) | null;
    const prevInert = appRoot?.inert ?? false;
    const prevAriaHidden = appRoot?.getAttribute('aria-hidden') ?? null;
    if (appRoot) {
      appRoot.inert = true;
      appRoot.setAttribute('aria-hidden', 'true');
    }

    let raf1: number | null = null;
    let raf2: number | null = null;
    const focusPortal = () => {
      const card = cardRef.current;
      if (card && !portalRef.current?.contains(document.activeElement)) {
        card.focus({ preventScroll: true });
      }
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      raf1 = window.requestAnimationFrame(() => {
        focusPortal();
        raf2 = window.requestAnimationFrame(focusPortal);
      });
    } else {
      focusPortal();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) {
        return;
      }
      if (hasActiveModalDialog()) {
        return;
      }
      if (event.key === 'Tab' && portalRef.current) {
        trapTabKey(event, portalRef.current);
        return;
      }
      if (event.key === 'Escape') {
        return;
      }
      // Shield only Keyleaf's registered background workspace shortcuts so browser/OS
      // and accessibility chords (Ctrl/Cmd+R/W/T/L/C/+/-/0, Alt+Arrows, etc.) still work.
      if (isBackgroundWorkspaceShortcut(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      if (raf1 !== null) window.cancelAnimationFrame(raf1);
      if (raf2 !== null) window.cancelAnimationFrame(raf2);
      window.removeEventListener('keydown', handleKeyDown, true);

      if (appRoot) {
        appRoot.inert = prevInert;
        if (prevAriaHidden === null) {
          appRoot.removeAttribute('aria-hidden');
        } else {
          appRoot.setAttribute('aria-hidden', prevAriaHidden);
        }
      }

      const restoreTarget = previousFocusRef.current;
      previousFocusRef.current = null;
      if (hasActiveModalDialog()) {
        return;
      }
      if (restoreTarget && restoreTarget.isConnected) {
        restoreTarget.focus({ preventScroll: true });
        return;
      }
      const mainFallback = document.getElementById('main-content');
      if (mainFallback instanceof HTMLElement) {
        mainFallback.focus({ preventScroll: true });
      }
    };
  }, [isActive]);

  // Announce Step 1 and subsequent steps as DOM mutations inside an already-mounted live region.
  useEffect(() => {
    if (!isActive) {
      setLiveMessage('');
      return;
    }
    const timer = window.setTimeout(() => {
      setLiveMessage(pendingAnnouncement);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [isActive, pendingAnnouncement]);

  if (typeof document === 'undefined' || !document.body) {
    return null;
  }

  if (controller.phase === 'idle') {
    return null;
  }

  if (controller.phase === 'invite') {
    if (controller.suspended) {
      return null;
    }

    return createPortal(
      <div className="kl-onboarding-invite-shell" data-theme={theme}>
        <section
          data-testid="onboarding-invite-card"
          role="region"
          aria-label={t('onboarding.inviteAria')}
          className="kl-onboarding-invite-card kl-glass-surface"
        >
          <div className="mb-1.5 flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2 pt-1.5">
              <KeyleafLogo size={18} showWordmark={false} decorative />
              <h2 className="kl-onboarding-card-title m-0">{t('onboarding.inviteTitle')}</h2>
            </div>
            <CustomButton
              variant="icon"
              visualSize="xs"
              data-testid="onboarding-invite-close"
              aria-label={t('onboarding.closeAria')}
              onClick={controller.dismissGuide}
              className="-mt-1.5 -mr-1.5"
            >
              <Icon name="x" size={16} />
            </CustomButton>
          </div>

          <p className="kl-onboarding-card-body m-0 mb-3">{t('onboarding.inviteDesc')}</p>

          <div className="flex items-center justify-end gap-2">
            <CustomButton
              variant="ghost"
              visualSize="sm"
              data-testid="onboarding-invite-skip"
              onClick={controller.dismissGuide}
            >
              {t('onboarding.skipAll')}
            </CustomButton>
            <CustomButton
              variant="primary"
              visualSize="sm"
              data-testid="onboarding-invite-start"
              onClick={controller.startTour}
            >
              {t('onboarding.inviteStart')}
            </CustomButton>
          </div>
        </section>
      </div>,
      document.body,
    );
  }

  const isLastStep = controller.stepIndex >= controller.totalSteps - 1;
  const actionCue = t(isCoarsePointer ? 'onboarding.cueTouch' : 'onboarding.cuePointer');

  let desktopCardStyle: CSSProperties | undefined;
  if (!isCompact) {
    desktopCardStyle = layout
      ? ({
          top: `${layout.cardTop}px`,
          left: `${layout.cardLeft}px`,
          '--kl-beak-offset': `${layout.beakOffset}px`,
        } as CSSProperties)
      : { top: '84px', left: '24px' };
  }

  let footerActionButton: ReactElement;
  if (isLastStep) {
    footerActionButton = (
      <CustomButton
        variant="primary"
        visualSize="sm"
        data-testid="onboarding-done"
        onClick={() => controller.completeGuide({ openSettings: false })}
      >
        {t('onboarding.doneAction')}
      </CustomButton>
    );
  } else if (controller.mode === 'replay') {
    footerActionButton = (
      <CustomButton
        variant="secondary"
        visualSize="sm"
        data-testid="onboarding-next-step"
        onClick={controller.advanceStep}
      >
        {t('onboarding.nextStep')}
      </CustomButton>
    );
  } else {
    footerActionButton = (
      <CustomButton
        variant="ghost"
        visualSize="sm"
        data-testid="onboarding-skip-step"
        onClick={controller.advanceStep}
      >
        {t('onboarding.skipStep')}
      </CustomButton>
    );
  }

  return createPortal(
    <div
      ref={portalRef}
      data-testid="onboarding-portal"
      data-theme={theme}
      className="kl-onboarding-portal"
    >
      <OnboardingPracticeStage
        theme={theme}
        isCompact={isCompact}
        activeStepId={currentStep.id}
        practiceState={controller.practiceState}
        onTriggerStepAction={controller.triggerStepAction}
      />

      <svg
        data-testid="onboarding-scrim"
        className="kl-onboarding-scrim"
        data-theme={theme}
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <mask id={maskId}>
            <rect x="0" y="0" width="100%" height="100%" fill="#ffffff" />
            {layout ? (
              <rect
                data-onboarding-cutout="true"
                className="kl-onboarding-scrim-cutout"
                x={layout.cutout.x}
                y={layout.cutout.y}
                width={layout.cutout.width}
                height={layout.cutout.height}
                rx={layout.cutout.radius}
                ry={layout.cutout.radius}
                style={{
                  x: `${layout.cutout.x}px`,
                  y: `${layout.cutout.y}px`,
                  width: `${layout.cutout.width}px`,
                  height: `${layout.cutout.height}px`,
                  rx: `${layout.cutout.radius}px`,
                  ry: `${layout.cutout.radius}px`,
                }}
                fill="#000000"
              />
            ) : null}
          </mask>
        </defs>
        <rect
          x="0"
          y="0"
          width="100%"
          height="100%"
          className="kl-onboarding-scrim-fill"
          mask={`url(#${maskId})`}
        />
      </svg>

      {layout ? (
        <div
          data-testid="onboarding-halo"
          className="kl-onboarding-halo"
          aria-hidden="true"
          style={{
            top: `${layout.cutout.y}px`,
            left: `${layout.cutout.x}px`,
            width: `${layout.cutout.width}px`,
            height: `${layout.cutout.height}px`,
            borderRadius: `${layout.cutout.radius}px`,
          }}
        />
      ) : null}

      <section
        ref={cardRef}
        tabIndex={-1}
        data-testid="onboarding-coach-card"
        role="region"
        aria-label={t('onboarding.regionAria')}
        data-step-id={currentStep.id}
        data-mode={controller.mode}
        data-placement={layout?.placement ?? 'bottom'}
        data-mobile-dock={isCompact ? (layout?.mobileDock ?? 'bottom') : undefined}
        className="kl-onboarding-card kl-glass-surface"
        style={desktopCardStyle}
      >
        {!isCompact && layout ? (
          <span
            className="kl-onboarding-beak"
            data-placement={layout.placement}
            aria-hidden="true"
          />
        ) : null}

        <div className="mb-1.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="kl-onboarding-dots" aria-hidden="true">
              {ONBOARDING_STEPS.map((step, index) => (
                <span
                  key={step.id}
                  className="kl-onboarding-dot"
                  data-active={index === controller.stepIndex ? 'true' : 'false'}
                  data-completed={index < controller.stepIndex ? 'true' : 'false'}
                />
              ))}
            </div>
            <span
              data-testid="onboarding-step-counter"
              className="text-[11.5px] font-medium tabular-nums"
              style={{ color: 'var(--text-secondary)' }}
            >
              {stepCounterText}
            </span>
          </div>

          <div className="-my-2 -mr-1.5 flex items-center gap-0.5">
            <CustomButton
              variant="ghost"
              visualSize="xs"
              data-testid="onboarding-skip-all"
              onClick={controller.dismissGuide}
            >
              {t('onboarding.skipAll')}
            </CustomButton>
            <CustomButton
              variant="icon"
              visualSize="xs"
              data-testid="onboarding-close"
              aria-label={t('onboarding.closeAria')}
              onClick={controller.dismissGuide}
            >
              <Icon name="x" size={16} />
            </CustomButton>
          </div>
        </div>

        <div className="mb-3 flex flex-col gap-1">
          <h2 className="kl-onboarding-card-title m-0">{stepTitle}</h2>
          <p className="kl-onboarding-card-body m-0">{stepBody}</p>
        </div>

        <div className="-mb-1.5 flex items-center justify-between gap-2">
          <span className="kl-onboarding-card-cue">{actionCue}</span>

          {footerActionButton}
        </div>
      </section>

      <GhostCursorCue
        targetRect={targetRect}
        stepKey={currentStep.id}
        isCoarsePointer={isCoarsePointer}
        reducedMotion={reducedMotion}
      />

      <div
        data-testid="onboarding-live-region"
        className="sr-only"
        aria-live="polite"
        aria-atomic="true"
      >
        {liveMessage}
      </div>
    </div>,
    document.body,
  );
}
