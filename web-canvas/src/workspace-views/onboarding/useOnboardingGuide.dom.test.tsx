// @vitest-environment happy-dom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ONBOARDING_STORAGE_KEY, readOnboardingRecord, writeOnboardingRecord } from './onboardingStorage';
import {
  useOnboardingGuide,
  type OnboardingGuideController,
  type UseOnboardingGuideOptions,
} from './useOnboardingGuide';
import { useTargetGeometry, type TargetGeometryResult } from './useTargetGeometry';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function makeBaseOptions(
  overrides: Partial<UseOnboardingGuideOptions> = {},
): UseOnboardingGuideOptions {
  return {
    hydrated: true,
    cloudSyncing: false,
    authBlocked: false,
    activeView: 'lecture',
    courseCount: 0,
    lectureCount: 0,
    isCapturing: false,
    hasOpenWorkspaceOverlay: false,
    ...overrides,
  };
}

function mountGuideHook(initialOptions: UseOnboardingGuideOptions) {
  let latest!: OnboardingGuideController;

  function Harness(props: { options: UseOnboardingGuideOptions }) {
    latest = useOnboardingGuide(props.options);
    return null;
  }

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness options={initialOptions} />);
  });

  return {
    get current() {
      return latest;
    },
    rerender(nextOptions: UseOnboardingGuideOptions) {
      act(() => {
        root!.render(<Harness options={nextOptions} />);
      });
    },
    unmount() {
      if (root) {
        act(() => {
          root!.unmount();
        });
        root = null;
      }
    },
  };
}

function mockReducedMotion(matches: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: query === '(prefers-reduced-motion: reduce)' ? matches : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as unknown as MediaQueryList,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  mockReducedMotion(false);
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  document.body.replaceChildren();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useOnboardingGuide', () => {
  it('waits while unhydrated, cloudSyncing, authBlocked, welcome view, or capturing, then enters invite when settled and empty', () => {
    const hook = mountGuideHook(makeBaseOptions({ hydrated: false }));
    expect(hook.current.phase).toBe('idle');

    hook.rerender(makeBaseOptions({ hydrated: true, cloudSyncing: true }));
    expect(hook.current.phase).toBe('idle');

    hook.rerender(makeBaseOptions({ hydrated: true, cloudSyncing: false, authBlocked: true }));
    expect(hook.current.phase).toBe('idle');

    hook.rerender(makeBaseOptions({ activeView: 'welcome' }));
    expect(hook.current.phase).toBe('idle');

    hook.rerender(makeBaseOptions({ isCapturing: true }));
    expect(hook.current.phase).toBe('idle');

    hook.rerender(makeBaseOptions());
    expect(hook.current.phase).toBe('invite');
    expect(hook.current.mode).toBe('first-run');
    expect(hook.current.stepIndex).toBe(0);
    expect(hook.current.stepId).toBe('create-course');
    expect(hook.current.totalSteps).toBe(4);
    expect(hook.current.suspended).toBe(false);
  });

  it('aborts invite immediately without writing to localStorage when courses or lectures arrive externally', () => {
    const hook = mountGuideHook(makeBaseOptions());
    expect(hook.current.phase).toBe('invite');

    hook.rerender(makeBaseOptions({ courseCount: 2 }));
    expect(hook.current.phase).toBe('idle');
    expect(window.localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBeNull();
    expect(readOnboardingRecord()).toBeNull();
  });

  it('suspends invite while hasOpenWorkspaceOverlay is true or a DOM role="dialog" / role="alertdialog" exists and restores when removed', async () => {
    const hook = mountGuideHook(makeBaseOptions({ hasOpenWorkspaceOverlay: true }));
    expect(hook.current.phase).toBe('invite');
    expect(hook.current.suspended).toBe(true);

    hook.rerender(makeBaseOptions({ hasOpenWorkspaceOverlay: false }));
    expect(hook.current.suspended).toBe(false);

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    await act(async () => {
      document.body.appendChild(dialog);
      await Promise.resolve();
    });
    expect(hook.current.suspended).toBe(true);

    await act(async () => {
      dialog.remove();
      await Promise.resolve();
    });
    expect(hook.current.suspended).toBe(false);

    const alertDialog = document.createElement('div');
    alertDialog.setAttribute('role', 'alertdialog');
    await act(async () => {
      document.body.appendChild(alertDialog);
      await Promise.resolve();
    });
    expect(hook.current.suspended).toBe(true);

    await act(async () => {
      alertDialog.remove();
      await Promise.resolve();
    });
    expect(hook.current.suspended).toBe(false);
  });

  it('runs the full 4-step interactive mock flow with 1300ms recording and 900ms AI preview timers, then completes cleanly', () => {
    vi.useFakeTimers();
    const onOpenSettingsAfterComplete = vi.fn();
    const hook = mountGuideHook(makeBaseOptions({ onOpenSettingsAfterComplete }));
    expect(hook.current.phase).toBe('invite');

    act(() => {
      hook.current.startTour();
    });
    expect(hook.current.phase).toBe('active');
    expect(hook.current.mode).toBe('first-run');
    expect(hook.current.stepIndex).toBe(0);
    expect(hook.current.stepId).toBe('create-course');
    expect(hook.current.practiceState).toEqual({
      sampleCourseCreated: false,
      mockRecordingPhase: 'idle',
      mockAiOpened: false,
    });

    // Step 1 -> Step 2
    act(() => {
      hook.current.triggerStepAction('create-course');
    });
    expect(hook.current.practiceState.sampleCourseCreated).toBe(true);
    expect(hook.current.stepIndex).toBe(1);
    expect(hook.current.stepId).toBe('start-lecture');

    // Step 2 -> 1300ms mock recording -> Step 3
    act(() => {
      hook.current.triggerStepAction('start-lecture');
    });
    expect(hook.current.practiceState.mockRecordingPhase).toBe('recording');
    expect(hook.current.stepIndex).toBe(1);

    act(() => {
      vi.advanceTimersByTime(1299);
    });
    expect(hook.current.practiceState.mockRecordingPhase).toBe('recording');
    expect(hook.current.stepIndex).toBe(1);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(hook.current.practiceState.mockRecordingPhase).toBe('captured');
    expect(hook.current.stepIndex).toBe(2);
    expect(hook.current.stepId).toBe('studio-ai');

    // Step 3 -> 900ms mock AI -> Step 4
    act(() => {
      hook.current.triggerStepAction('studio-ai');
    });
    expect(hook.current.practiceState.mockAiOpened).toBe(true);
    expect(hook.current.stepIndex).toBe(2);

    act(() => {
      vi.advanceTimersByTime(899);
    });
    expect(hook.current.stepIndex).toBe(2);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(hook.current.stepIndex).toBe(3);
    expect(hook.current.stepId).toBe('open-settings');

    // Step 4 -> completes, persists 'completed', resets practice state, calls onOpenSettingsAfterComplete
    act(() => {
      hook.current.triggerStepAction('open-settings');
    });
    expect(hook.current.phase).toBe('idle');
    expect(hook.current.stepIndex).toBe(0);
    expect(hook.current.practiceState).toEqual({
      sampleCourseCreated: false,
      mockRecordingPhase: 'idle',
      mockAiOpened: false,
    });
    expect(readOnboardingRecord()?.status).toBe('completed');
    expect(onOpenSettingsAfterComplete).toHaveBeenCalledTimes(1);
  });

  it('cancels pending preview timers cleanly when user skips step or dismisses mid-preview', () => {
    vi.useFakeTimers();
    const hook = mountGuideHook(makeBaseOptions());

    act(() => {
      hook.current.startTour();
      hook.current.triggerStepAction('create-course');
      hook.current.triggerStepAction('start-lecture');
    });
    expect(hook.current.practiceState.mockRecordingPhase).toBe('recording');

    // User dismisses before 1300ms elapses
    act(() => {
      hook.current.dismissGuide();
    });
    expect(hook.current.phase).toBe('idle');

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(hook.current.phase).toBe('idle');
    expect(hook.current.stepIndex).toBe(0);
    expect(hook.current.practiceState.mockRecordingPhase).toBe('idle');
  });

  it('advances mock recording and mock AI immediately when prefers-reduced-motion: reduce is active', () => {
    vi.useFakeTimers();
    mockReducedMotion(true);
    const hook = mountGuideHook(makeBaseOptions());

    act(() => {
      hook.current.startTour();
      hook.current.triggerStepAction('create-course');
    });
    expect(hook.current.stepIndex).toBe(1);

    act(() => {
      hook.current.triggerStepAction('start-lecture');
    });
    expect(hook.current.practiceState.mockRecordingPhase).toBe('captured');
    expect(hook.current.stepIndex).toBe(2);

    act(() => {
      hook.current.triggerStepAction('studio-ai');
    });
    expect(hook.current.practiceState.mockAiOpened).toBe(true);
    expect(hook.current.stepIndex).toBe(3);
  });

  it('supports replayGuide on populated completed workspaces and advanceStep populates preceding practice visual flags', () => {
    const onOpenSettingsAfterComplete = vi.fn();
    writeOnboardingRecord('completed', window.localStorage, 100);

    const hook = mountGuideHook(
      makeBaseOptions({
        courseCount: 3,
        lectureCount: 5,
        onOpenSettingsAfterComplete,
      }),
    );
    expect(hook.current.phase).toBe('idle');

    act(() => {
      hook.current.replayGuide();
    });
    expect(hook.current.phase).toBe('active');
    expect(hook.current.mode).toBe('replay');
    expect(hook.current.stepIndex).toBe(0);

    act(() => {
      hook.current.advanceStep();
    });
    expect(hook.current.stepIndex).toBe(1);
    expect(hook.current.practiceState.sampleCourseCreated).toBe(true);

    act(() => {
      hook.current.advanceStep();
    });
    expect(hook.current.stepIndex).toBe(2);
    expect(hook.current.practiceState.sampleCourseCreated).toBe(true);
    expect(hook.current.practiceState.mockRecordingPhase).toBe('captured');

    act(() => {
      hook.current.advanceStep();
    });
    expect(hook.current.stepIndex).toBe(3);
    expect(hook.current.practiceState.mockAiOpened).toBe(true);

    // Calling completeGuide({ openSettings: false }) closes without triggering Settings callback
    act(() => {
      hook.current.completeGuide({ openSettings: false });
    });
    expect(hook.current.phase).toBe('idle');
    expect(onOpenSettingsAfterComplete).not.toHaveBeenCalled();
    expect(readOnboardingRecord()?.status).toBe('completed');
  });

  it('dismisses invite and active walkthrough on Escape, but yields whenever [role="dialog"] or [role="alertdialog"] is open', () => {
    const hook = mountGuideHook(makeBaseOptions());
    expect(hook.current.phase).toBe('invite');

    // With dialog in document.body, Escape yields and does NOT dismiss invite
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(hook.current.phase).toBe('invite');
    expect(readOnboardingRecord()).toBeNull();

    // Removing dialog lets Escape dismiss invite and persist 'dismissed'
    dialog.remove();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(hook.current.phase).toBe('idle');
    expect(readOnboardingRecord()?.status).toBe('dismissed');

    // In active mode with alertdialog open, Escape yields
    act(() => {
      hook.current.replayGuide();
    });
    expect(hook.current.phase).toBe('active');

    const alertDialog = document.createElement('div');
    alertDialog.setAttribute('role', 'alertdialog');
    document.body.appendChild(alertDialog);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(hook.current.phase).toBe('active');

    alertDialog.remove();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(hook.current.phase).toBe('idle');
    expect(readOnboardingRecord()?.status).toBe('dismissed');
  });

  it('opens directly into active first-run mode on ?onboarding=1 once hydrated even when storage has completed', () => {
    writeOnboardingRecord('completed', window.localStorage, 200);
    window.history.replaceState(null, '', '/?onboarding=1');

    const hook = mountGuideHook(makeBaseOptions({ hydrated: false, courseCount: 2 }));
    expect(hook.current.phase).toBe('idle');

    hook.rerender(makeBaseOptions({ hydrated: true, courseCount: 2 }));
    expect(hook.current.phase).toBe('active');
    expect(hook.current.mode).toBe('first-run');
    expect(hook.current.stepIndex).toBe(0);
    expect(hook.current.stepId).toBe('create-course');

    // Dismissing does not reopen on the next render
    act(() => {
      hook.current.dismissGuide();
    });
    expect(hook.current.phase).toBe('idle');
    hook.rerender(makeBaseOptions({ hydrated: true, courseCount: 2 }));
    expect(hook.current.phase).toBe('idle');
  });

  it('stays dismissed in-memory if localStorage throws QuotaExceededError', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    const hook = mountGuideHook(makeBaseOptions());
    expect(hook.current.phase).toBe('invite');

    act(() => {
      hook.current.dismissGuide();
    });
    expect(hook.current.phase).toBe('idle');

    hook.rerender(makeBaseOptions());
    expect(hook.current.phase).toBe('idle');
  });

  it('ignores out-of-order triggerStepAction calls and suspends invite while pwa-install-banner is visible', async () => {
    const onOpenSettingsAfterComplete = vi.fn();
    const hook = mountGuideHook(makeBaseOptions({ onOpenSettingsAfterComplete }));
    expect(hook.current.phase).toBe('invite');
    expect(hook.current.suspended).toBe(false);

    const pwaBanner = document.createElement('div');
    pwaBanner.setAttribute('data-testid', 'pwa-install-banner');
    act(() => {
      document.body.appendChild(pwaBanner);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(hook.current.suspended).toBe(true);

    // Pressing Escape while invite is suspended behind PWA install banner must NOT silently dismiss it
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(hook.current.phase).toBe('invite');
    expect(readOnboardingRecord()).toBeNull();

    act(() => {
      pwaBanner.remove();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(hook.current.suspended).toBe(false);

    act(() => {
      hook.current.startTour();
    });
    expect(hook.current.stepIndex).toBe(0);

    // Out-of-order clicks on Step 1 must not complete or jump ahead
    act(() => {
      hook.current.triggerStepAction('open-settings');
      hook.current.triggerStepAction('studio-ai');
      hook.current.triggerStepAction('start-lecture');
    });
    expect(hook.current.phase).toBe('active');
    expect(hook.current.stepIndex).toBe(0);
    expect(onOpenSettingsAfterComplete).not.toHaveBeenCalled();

    // Advance cleanly to Step 3 and verify clicking Step 1 does not regress backward
    act(() => {
      hook.current.advanceStep();
      hook.current.advanceStep();
    });
    expect(hook.current.stepIndex).toBe(2);
    act(() => {
      hook.current.triggerStepAction('create-course');
    });
    expect(hook.current.stepIndex).toBe(2);
  });

  it('aborts active walkthrough and clears pending timers on authBlocked, welcome view, or live capture without polluting storage', () => {
    vi.useFakeTimers();
    const hook = mountGuideHook(makeBaseOptions());
    act(() => {
      hook.current.startTour();
      hook.current.triggerStepAction('create-course');
      hook.current.triggerStepAction('start-lecture');
    });
    expect(hook.current.phase).toBe('active');
    expect(hook.current.practiceState.mockRecordingPhase).toBe('recording');

    // Session revocation (authBlocked=true) aborts active tour and cancels pending mock timer
    hook.rerender(makeBaseOptions({ authBlocked: true }));
    expect(hook.current.phase).toBe('idle');
    expect(hook.current.stepIndex).toBe(0);
    expect(hook.current.practiceState.mockRecordingPhase).toBe('idle');
    expect(readOnboardingRecord()).toBeNull();

    // startTour / replayGuide are blocked while authBlocked
    act(() => {
      hook.current.startTour();
      hook.current.replayGuide();
      vi.advanceTimersByTime(2000);
    });
    expect(hook.current.phase).toBe('idle');

    // Re-authenticating does NOT resurrect stale Step 2 state; returns cleanly to invite
    hook.rerender(makeBaseOptions({ authBlocked: false }));
    expect(hook.current.phase).toBe('invite');

    // Entering active mode then navigating to welcome view aborts active tour cleanly
    act(() => {
      hook.current.startTour();
    });
    expect(hook.current.phase).toBe('active');
    hook.rerender(makeBaseOptions({ activeView: 'welcome' }));
    expect(hook.current.phase).toBe('idle');

    // Starting live capture externally aborts active tour cleanly
    hook.rerender(makeBaseOptions({ activeView: 'lecture' }));
    act(() => {
      hook.current.replayGuide();
    });
    expect(hook.current.phase).toBe('active');
    hook.rerender(makeBaseOptions({ activeView: 'lecture', isCapturing: true }));
    expect(hook.current.phase).toBe('idle');
    expect(readOnboardingRecord()).toBeNull();
  });

  it('gates ?onboarding=1 while on welcome view or actively capturing, and allows Escape when only an inert background dialog exists', () => {
    window.history.replaceState(null, '', '/?onboarding=1');
    const hook = mountGuideHook(makeBaseOptions({ activeView: 'welcome' }));
    expect(hook.current.phase).toBe('idle');

    hook.rerender(makeBaseOptions({ activeView: 'lecture', isCapturing: true }));
    expect(hook.current.phase).toBe('idle');

    hook.rerender(makeBaseOptions({ activeView: 'lecture', isCapturing: false }));
    expect(hook.current.phase).toBe('active');

    // Background dialog inside inert/aria-hidden #root must NOT block Escape dismissal
    const inertRoot = document.createElement('div');
    inertRoot.setAttribute('aria-hidden', 'true');
    inertRoot.setAttribute('inert', '');
    const bgDialog = document.createElement('div');
    bgDialog.setAttribute('role', 'dialog');
    inertRoot.appendChild(bgDialog);
    document.body.appendChild(inertRoot);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(hook.current.phase).toBe('idle');
    expect(readOnboardingRecord()?.status).toBe('dismissed');
  });
});

describe('useTargetGeometry DOM integration', () => {
  it('measures [data-onboarding-target] rect and returns null when inactive or hidden', () => {
    let latest!: TargetGeometryResult;

    const target = document.createElement('button');
    target.setAttribute('data-onboarding-target', 'practice-create-course');
    target.style.borderTopLeftRadius = '12px';
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
      x: 120,
      y: 40,
      left: 120,
      top: 40,
      right: 260,
      bottom: 84,
      width: 140,
      height: 44,
      toJSON: () => ({}),
    } as DOMRect);
    document.body.appendChild(target);

    function Harness(props: { active: boolean; targetId: string | null }) {
      const cardRef = useRef<HTMLDivElement | null>(null);
      latest = useTargetGeometry({
        targetId: props.targetId,
        active: props.active,
        isCompact: false,
        cardRef,
      });
      return <div ref={cardRef} />;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(<Harness active={true} targetId="practice-create-course" />);
    });

    expect(latest.targetElement).toBe(target);
    expect(latest.targetRect).toEqual({ x: 120, y: 40, width: 140, height: 44 });
    expect(latest.layout?.cutout).toEqual({
      x: 112,
      y: 32,
      width: 156,
      height: 60,
      radius: 18,
    });

    act(() => {
      root!.render(<Harness active={false} targetId="practice-create-course" />);
    });
    expect(latest.targetElement).toBeNull();
    expect(latest.targetRect).toBeNull();
    expect(latest.layout).toBeNull();
  });

  it('resolves special-character targetId without CSS selector injection errors and ignores animated style mutations', async () => {
    vi.useFakeTimers();
    let latest!: TargetGeometryResult;
    const trickyId = 'target"with\\\nnewline';

    const target = document.createElement('button');
    target.setAttribute('data-onboarding-target', trickyId);
    const rectSpy = vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
      x: 40,
      y: 60,
      left: 40,
      top: 60,
      right: 160,
      bottom: 104,
      width: 120,
      height: 44,
      toJSON: () => ({}),
    } as DOMRect);
    document.body.appendChild(target);

    const animatedOrb = document.createElement('div');
    document.body.appendChild(animatedOrb);

    function Harness() {
      const cardRef = useRef<HTMLDivElement | null>(null);
      latest = useTargetGeometry({
        targetId: trickyId,
        active: true,
        isCompact: false,
        cardRef,
      });
      return <div ref={cardRef} />;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(<Harness />);
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(latest.targetElement).toBe(target);

    const callsAfterSettled = rectSpy.mock.calls.length;

    // Rapid inline style mutations (e.g. 60fps FluidDropletOrb ripple ticks) must NOT re-trigger measurement
    await act(async () => {
      animatedOrb.style.transform = 'scale(1.2)';
      animatedOrb.style.opacity = '0.6';
      await Promise.resolve();
      vi.advanceTimersByTime(50);
    });
    expect(rectSpy.mock.calls.length).toBe(callsAfterSettled);
  });
});
