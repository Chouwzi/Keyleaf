// @vitest-environment happy-dom
import { act, useState, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createHostRuntime,
  DEFAULT_AI_MODEL,
  HostRuntimeProvider,
  InMemoryHostLink,
  type AppSettings,
  type HostRuntime,
} from '../../bridge-client';
import { ToastProvider } from '../../ui-primitives';
import { SettingsDialog } from '../SettingsDialog';
import { WorkspaceShell } from '../WorkspaceShell';
import { GhostCursorCue } from './GhostCursorCue';
import { readOnboardingRecord } from './onboardingStorage';
import { OnboardingSpotlightOverlay } from './OnboardingSpotlightOverlay';
import type { OnboardingGuideController, PracticeStageState } from './useOnboardingGuide';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_SETTINGS: AppSettings = {
  baseUrl: '',
  apiKey: '',
  liveModel: DEFAULT_AI_MODEL,
  consolidatorModel: DEFAULT_AI_MODEL,
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
  hasApiKey: false,
  hasCfAccess: false,
  vaultStatus: 'ok',
};

const INITIAL_PRACTICE_STATE: PracticeStageState = {
  sampleCourseCreated: false,
  mockRecordingPhase: 'idle',
  mockAiOpened: false,
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let runtime: HostRuntime | null = null;

function mountElement(element: ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(element);
  });
  return {
    el: container,
    rerender(next: ReactElement) {
      act(() => {
        root!.render(next);
      });
    },
  };
}

function makeController(
  overrides: Partial<OnboardingGuideController> = {},
): OnboardingGuideController {
  return {
    phase: 'invite',
    mode: 'first-run',
    stepIndex: 0,
    stepId: 'create-course',
    totalSteps: 4,
    suspended: false,
    practiceState: INITIAL_PRACTICE_STATE,
    startTour: vi.fn(),
    replayGuide: vi.fn(),
    triggerStepAction: vi.fn(),
    advanceStep: vi.fn(),
    dismissGuide: vi.fn(),
    completeGuide: vi.fn(),
    ...overrides,
  };
}

function mockMatchMedia(options: {
  coarse?: boolean;
  reducedMotion?: boolean;
  wide?: boolean;
} = {}) {
  const { coarse = false, reducedMotion = false, wide = true } = options;
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      let matches = false;
      if (query === '(pointer: coarse)') matches = coarse;
      else if (query === '(prefers-reduced-motion: reduce)') matches = reducedMotion;
      else if (query.includes('min-width: 960px')) matches = wide;
      return {
        matches,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      } as unknown as MediaQueryList;
    }),
  });
}

function mockDomRect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x,
    y,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  mockMatchMedia({ coarse: false, reducedMotion: false, wide: true });
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  runtime?.dispose();
  runtime = null;
  if (container) {
    container.remove();
    container = null;
  }
  document.body.replaceChildren();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).__keyleafMock;
});

describe('OnboardingSpotlightOverlay, OnboardingPracticeStage & GhostCursorCue', () => {
  it('renders non-blocking Liquid Glass Welcome Invite, respects suspended, and wires Start tour / Skip / Close', () => {
    const controller = makeController({ phase: 'invite', suspended: false });
    const mounted = mountElement(
      <OnboardingSpotlightOverlay controller={controller} theme="light" isCompact={false} />,
    );

    const inviteCard = document.body.querySelector<HTMLElement>(
      '[data-testid="onboarding-invite-card"]',
    );
    expect(inviteCard).not.toBeNull();
    expect(inviteCard?.getAttribute('role')).toBe('region');
    expect(inviteCard?.className).toContain('kl-glass-surface');
    expect(document.body.querySelector('[data-testid="onboarding-scrim"]')).toBeNull();

    // Every button inside invite card enforces >= 44x44px hit targets and zero title= attributes
    const buttons = [...inviteCard!.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.length).toBe(3);
    for (const btn of buttons) {
      expect(btn.className).toContain('min-h-[44px]');
      expect(btn.className).toContain('min-w-[44px]');
      expect(btn.hasAttribute('title')).toBe(false);
    }

    const startBtn = inviteCard!.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-invite-start"]',
    );
    const skipBtn = inviteCard!.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-invite-skip"]',
    );
    const closeBtn = inviteCard!.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-invite-close"]',
    );

    act(() => startBtn!.click());
    expect(controller.startTour).toHaveBeenCalledTimes(1);

    act(() => skipBtn!.click());
    act(() => closeBtn!.click());
    expect(controller.dismissGuide).toHaveBeenCalledTimes(2);

    // Suspended invite hides cleanly
    mounted.rerender(
      <OnboardingSpotlightOverlay
        controller={makeController({ phase: 'invite', suspended: true })}
        theme="light"
        isCompact={false}
      />,
    );
    expect(document.body.querySelector('[data-testid="onboarding-invite-card"]')).toBeNull();
  });

  it('enforces GhostCursorCue visual-only invariant (0 synthetic clicks) and 72px proximity yield', () => {
    vi.useFakeTimers();
    const realClickSpy = vi.fn();
    const targetRect = { x: 200, y: 120, width: 120, height: 44 };

    mountElement(
      <div>
        <button type="button" data-testid="real-target-btn" onClick={realClickSpy}>
          Target
        </button>
        <GhostCursorCue
          targetRect={targetRect}
          stepKey="create-course"
          isCoarsePointer={false}
          reducedMotion={false}
        />
      </div>,
    );

    const cursor = document.body.querySelector<HTMLElement>(
      '[data-testid="onboarding-ghost-cursor"]',
    );
    expect(cursor).not.toBeNull();
    expect(cursor?.getAttribute('aria-hidden')).toBe('true');
    expect(cursor?.getAttribute('data-cue-kind')).toBe('pointer');
    expect(cursor?.className).toContain('kl-ghost-cursor');
    expect(cursor?.querySelector('.kl-ghost-pointer-svg')).not.toBeNull();

    // Advance across glide + settle + multiple press/ripple cycles (5500ms) -> zero synthetic clicks!
    act(() => {
      vi.advanceTimersByTime(5500);
    });
    expect(realClickSpy).toHaveBeenCalledTimes(0);

    // Move real pointer within 40px of targetRect -> yields smoothly
    act(() => {
      const nearEvent = new Event('pointermove');
      Object.defineProperty(nearEvent, 'clientX', { value: 240 });
      Object.defineProperty(nearEvent, 'clientY', { value: 140 });
      window.dispatchEvent(nearEvent);
    });
    expect(cursor?.getAttribute('data-yielded')).toBe('true');

    // Move pointer 300px away and wait > 2200ms -> restores
    act(() => {
      const farEvent = new Event('pointermove');
      Object.defineProperty(farEvent, 'clientX', { value: 650 });
      Object.defineProperty(farEvent, 'clientY', { value: 520 });
      window.dispatchEvent(farEvent);
    });
    expect(cursor?.getAttribute('data-yielded')).toBe('true');

    act(() => {
      vi.advanceTimersByTime(2300);
    });
    expect(cursor?.getAttribute('data-yielded')).toBe('false');
  });

  it('switches to coarse touch tap cue on touch devices and hides GhostCursorCue on reduced motion', () => {
    mockMatchMedia({ coarse: true, reducedMotion: false, wide: false });
    const targetRect = { x: 120, y: 740, width: 56, height: 56 };

    const mounted = mountElement(
      <GhostCursorCue
        targetRect={targetRect}
        stepKey="start-lecture"
        isCoarsePointer={true}
        reducedMotion={false}
      />,
    );

    const cue = document.body.querySelector<HTMLElement>(
      '[data-testid="onboarding-ghost-cursor"]',
    );
    expect(cue).not.toBeNull();
    expect(cue?.getAttribute('data-cue-kind')).toBe('touch');
    expect(cue?.querySelector('.kl-touch-cue-ring')).not.toBeNull();
    expect(cue?.querySelector('.kl-ghost-pointer-svg')).toBeNull();

    // Reduced motion removes ghost cursor completely
    mounted.rerender(
      <GhostCursorCue
        targetRect={targetRect}
        stepKey="start-lecture"
        isCoarsePointer={true}
        reducedMotion={true}
      />,
    );
    expect(document.body.querySelector('[data-testid="onboarding-ghost-cursor"]')).toBeNull();
  });

  it('renders full 4-step interactive practice stage, SVG scrim, Liquid Glass coach card, Replay Next, and Done', async () => {
    const triggerStepAction = vi.fn();
    const advanceStep = vi.fn();
    const completeGuide = vi.fn();
    const dismissGuide = vi.fn();

    // Step 1: first-run desktop
    const mounted = mountElement(
      <OnboardingSpotlightOverlay
        controller={makeController({
          phase: 'active',
          mode: 'first-run',
          stepIndex: 0,
          stepId: 'create-course',
          practiceState: INITIAL_PRACTICE_STATE,
          triggerStepAction,
          advanceStep,
          completeGuide,
          dismissGuide,
        })}
        theme="dark"
        isCompact={false}
      />,
    );

    const portal = document.body.querySelector<HTMLElement>('[data-testid="onboarding-portal"]');
    const scrim = document.body.querySelector<SVGSVGElement>('[data-testid="onboarding-scrim"]');
    const coachCard = document.body.querySelector<HTMLElement>(
      '[data-testid="onboarding-coach-card"]',
    );
    const liveRegion = document.body.querySelector<HTMLElement>(
      '[data-testid="onboarding-live-region"]',
    );

    expect(portal?.getAttribute('data-theme')).toBe('dark');
    expect(scrim).not.toBeNull();
    expect(coachCard?.getAttribute('role')).toBe('region');
    expect(coachCard?.className).toContain('kl-glass-surface');
    expect(coachCard?.textContent).toContain('1 / 4');
    expect(coachCard?.textContent).toContain('Create your first course');
    expect(liveRegion?.getAttribute('aria-live')).toBe('polite');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(liveRegion?.textContent).toContain('1 / 4');

    // Step 1 first-run shows Skip step button (not Next)
    const skipStepBtn = coachCard!.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-skip-step"]',
    );
    expect(skipStepBtn).not.toBeNull();
    expect(coachCard!.querySelector('[data-testid="onboarding-next-step"]')).toBeNull();
    act(() => skipStepBtn!.click());
    expect(advanceStep).toHaveBeenCalledTimes(1);

    // Clicking highlighted New Course practice button calls triggerStepAction('create-course')
    const newCourseBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-onboarding-target="practice-create-course"]',
    );
    expect(newCourseBtn).not.toBeNull();
    act(() => newCourseBtn!.click());
    expect(triggerStepAction).toHaveBeenCalledWith('create-course');

    // Verify hygiene on coach card + practice stage: zero title=, zero em-dash, >=44px hit targets
    const allButtons = [...portal!.querySelectorAll<HTMLButtonElement>('button')];
    for (const btn of allButtons) {
      expect(btn.hasAttribute('title')).toBe(false);
      expect(btn.className).toContain('min-h-[44px]');
      expect(btn.className).toContain('min-w-[44px]');
    }
    expect(portal!.textContent).not.toContain('—');

    // Step 2: mock recording preview active with FluidSoundVisualizer + 2 sample note blocks + [00:04]
    mounted.rerender(
      <OnboardingSpotlightOverlay
        controller={makeController({
          phase: 'active',
          mode: 'first-run',
          stepIndex: 1,
          stepId: 'start-lecture',
          practiceState: {
            sampleCourseCreated: true,
            mockRecordingPhase: 'recording',
            mockAiOpened: false,
          },
          triggerStepAction,
          advanceStep,
          completeGuide,
          dismissGuide,
        })}
        theme="light"
        isCompact={false}
      />,
    );

    expect(document.body.querySelector('[data-testid="practice-course-chip"]')?.textContent).toContain(
      'Algorithms',
    );
    expect(
      document.body.querySelector('[data-testid="practice-mock-recording-banner"]'),
    ).not.toBeNull();
    expect(document.body.querySelector('[data-testid="fluid-sound-visualizer"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="practice-note-block-1"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="practice-note-block-2"]')).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="practice-timestamp-pill"]')?.textContent,
    ).toBe('[00:04]');

    const startLectureBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-onboarding-target="practice-start-lecture"]',
    );
    act(() => startLectureBtn!.click());
    expect(triggerStepAction).toHaveBeenCalledWith('start-lecture');

    // Step 3: Replay mode renders explicit Next button & Ask AI panel cites [00:04]
    mounted.rerender(
      <OnboardingSpotlightOverlay
        controller={makeController({
          phase: 'active',
          mode: 'replay',
          stepIndex: 2,
          stepId: 'studio-ai',
          practiceState: {
            sampleCourseCreated: true,
            mockRecordingPhase: 'captured',
            mockAiOpened: true,
          },
          triggerStepAction,
          advanceStep,
          completeGuide,
          dismissGuide,
        })}
        theme="light"
        isCompact={false}
      />,
    );

    const nextBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-next-step"]',
    );
    expect(nextBtn).not.toBeNull();
    expect(nextBtn?.textContent).toContain('Next');
    expect(document.body.querySelector('[data-testid="onboarding-skip-step"]')).toBeNull();
    act(() => nextBtn!.click());
    expect(advanceStep).toHaveBeenCalledTimes(2);

    expect(
      document.body.querySelector('[data-testid="practice-ai-citation"]')?.textContent,
    ).toBe('[00:04]');
    const askAiBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-onboarding-target="practice-studio-ai"]',
    );
    act(() => askAiBtn!.click());
    expect(triggerStepAction).toHaveBeenCalledWith('studio-ai');

    // Step 4: Done primary button completes with openSettings: false; Settings target triggers open-settings
    mounted.rerender(
      <OnboardingSpotlightOverlay
        controller={makeController({
          phase: 'active',
          mode: 'first-run',
          stepIndex: 3,
          stepId: 'open-settings',
          practiceState: {
            sampleCourseCreated: true,
            mockRecordingPhase: 'captured',
            mockAiOpened: true,
          },
          triggerStepAction,
          advanceStep,
          completeGuide,
          dismissGuide,
        })}
        theme="light"
        isCompact={false}
      />,
    );

    const doneBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-done"]',
    );
    expect(doneBtn).not.toBeNull();
    expect(doneBtn?.textContent).toContain('Done');
    act(() => doneBtn!.click());
    expect(completeGuide).toHaveBeenCalledWith({ openSettings: false });

    const settingsTargetBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-onboarding-target="practice-open-settings"]',
    );
    act(() => settingsTargetBtn!.click());
    expect(triggerStepAction).toHaveBeenCalledWith('open-settings');
  });

  it('uses touch copy and docks coach card at top when compact mobile target is in bottom 210px collision zone', () => {
    mockMatchMedia({ coarse: true, reducedMotion: false, wide: false });
    Object.defineProperty(window, 'innerWidth', { writable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { writable: true, value: 844 });

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('data-onboarding-target') === 'practice-start-lecture') {
          return mockDomRect(130, 748, 56, 56);
        }
        return mockDomRect(0, 0, 320, 180);
      });

    mountElement(
      <OnboardingSpotlightOverlay
        controller={makeController({
          phase: 'active',
          mode: 'first-run',
          stepIndex: 1,
          stepId: 'start-lecture',
          practiceState: {
            sampleCourseCreated: true,
            mockRecordingPhase: 'idle',
            mockAiOpened: false,
          },
        })}
        theme="light"
        isCompact={true}
      />,
    );

    const stage = document.body.querySelector<HTMLElement>(
      '[data-testid="onboarding-practice-stage"]',
    );
    const coachCard = document.body.querySelector<HTMLElement>(
      '[data-testid="onboarding-coach-card"]',
    );
    expect(stage?.getAttribute('data-layout')).toBe('compact');
    expect(coachCard?.getAttribute('data-mobile-dock')).toBe('top');
    expect(coachCard?.textContent).toContain('Tap to preview');
    expect(coachCard?.textContent).toContain('Tap the highlighted button');
    expect(document.body.querySelector('[data-testid="onboarding-halo"]')).not.toBeNull();
    expect(
      document.body.querySelector('[data-onboarding-cutout="true"]'),
    ).not.toBeNull();

    rectSpy.mockRestore();
  });
});

describe('SettingsDialog replay row & WorkspaceShell onboarding integration', () => {
  it('renders Replay guide row in SettingsDialog and closes before launching replay', () => {
    const onClose = vi.fn();
    const onReplayOnboarding = vi.fn();
    const onSetTheme = vi.fn();

    function SettingsHarness() {
      const [currentTheme, setCurrentTheme] = useState<'light' | 'dark'>('light');
      return (
        <ToastProvider>
          <SettingsDialog
            open
            settings={BASE_SETTINGS}
            theme={currentTheme}
            permissions={{
              microphoneGranted: true,
              notificationsGranted: true,
              batteryUnrestricted: true,
            }}
            testConnectionResult={null}
            onClose={onClose}
            onSave={vi.fn()}
            onTestConnection={vi.fn()}
            onSetTheme={(next) => {
              onSetTheme(next);
              setCurrentTheme(next);
            }}
            onRequestPermission={vi.fn()}
            onReplayOnboarding={onReplayOnboarding}
          />
        </ToastProvider>
      );
    }

    mountElement(<SettingsHarness />);

    // Previewing dark theme without saving must revert to initial light theme when clicking Replay guide
    const darkRadio = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (btn) => btn.textContent?.trim() === 'Dark',
    );
    expect(darkRadio).not.toBeUndefined();
    act(() => darkRadio!.click());
    expect(onSetTheme).toHaveBeenCalledWith('dark');

    const replaySection = document.body.querySelector(
      '[data-testid="settings-onboarding-section"]',
    );
    const replayBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="settings-replay-onboarding"]',
    );
    expect(replaySection).not.toBeNull();
    expect(replayBtn).not.toBeNull();
    expect(replayBtn?.textContent).toContain('Replay guide');

    act(() => replayBtn!.click());
    expect(onSetTheme).toHaveBeenLastCalledWith('light');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onReplayOnboarding).toHaveBeenCalledTimes(1);
  });

  it('mounts first-run invite in empty WorkspaceShell, completes 4-step mock flow with zero leftover data, and replays from Settings', () => {
    vi.useFakeTimers();
    mockMatchMedia({ coarse: false, reducedMotion: false, wide: true });

    const link = new InMemoryHostLink({
      targetWindow: window,
      autoInstallHook: true,
      seedDemo: false,
    });
    runtime = createHostRuntime(link);
    const { el } = mountElement(
      <HostRuntimeProvider runtime={runtime}>
        <WorkspaceShell />
      </HostRuntimeProvider>,
    );

    // Empty hydrated workspace shows non-blocking Welcome Invite
    const inviteCard = document.body.querySelector<HTMLElement>(
      '[data-testid="onboarding-invite-card"]',
    );
    expect(inviteCard).not.toBeNull();

    // Start tour -> Step 1 of 4
    const startBtn = inviteCard!.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-invite-start"]',
    );
    act(() => startBtn!.click());

    let coachCard = document.body.querySelector<HTMLElement>(
      '[data-testid="onboarding-coach-card"]',
    );
    expect(coachCard).not.toBeNull();
    expect(coachCard?.textContent).toContain('1 / 4');

    // Step 1: click practice New Course -> advances to Step 2
    const step1Target = document.body.querySelector<HTMLButtonElement>(
      '[data-onboarding-target="practice-create-course"]',
    );
    act(() => step1Target!.click());
    coachCard = document.body.querySelector('[data-testid="onboarding-coach-card"]');
    expect(coachCard?.textContent).toContain('2 / 4');

    // Step 2: click practice Start Lecture -> mock recording preview (1300ms) -> advances to Step 3
    const step2Target = document.body.querySelector<HTMLButtonElement>(
      '[data-onboarding-target="practice-start-lecture"]',
    );
    act(() => step2Target!.click());
    expect(
      document.body.querySelector('[data-testid="practice-mock-recording-banner"]'),
    ).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1300);
    });
    coachCard = document.body.querySelector('[data-testid="onboarding-coach-card"]');
    expect(coachCard?.textContent).toContain('3 / 4');

    // Step 3: click practice Ask AI -> mock AI citation [00:04] (900ms) -> advances to Step 4
    const step3Target = document.body.querySelector<HTMLButtonElement>(
      '[data-onboarding-target="practice-studio-ai"]',
    );
    act(() => step3Target!.click());
    expect(
      document.body.querySelector('[data-testid="practice-ai-citation"]')?.textContent,
    ).toBe('[00:04]');

    act(() => {
      vi.advanceTimersByTime(900);
    });
    coachCard = document.body.querySelector('[data-testid="onboarding-coach-card"]');
    expect(coachCard?.textContent).toContain('4 / 4');

    // Step 4: click Done -> closes cleanly, persists 'completed', leaves zero courses/lectures behind
    const doneBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-done"]',
    );
    act(() => doneBtn!.click());

    expect(document.body.querySelector('[data-testid="onboarding-coach-card"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="onboarding-invite-card"]')).toBeNull();
    expect(readOnboardingRecord()?.status).toBe('completed');
    expect(runtime.read().document.courses).toHaveLength(0);
    expect(runtime.read().document.lectures).toHaveLength(0);
    expect(runtime.read().capture.captureState).toBe('IDLE');
    expect(el.textContent).toContain('Ready for your first lecture');

    // Open real Settings -> click Replay guide -> opens Replay mode with Next button
    const settingsBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Settings"]');
    expect(settingsBtn).not.toBeNull();
    act(() => settingsBtn!.click());

    const replayBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="settings-replay-onboarding"]',
    );
    expect(replayBtn).not.toBeNull();
    act(() => replayBtn!.click());

    const replayedCard = document.body.querySelector<HTMLElement>(
      '[data-testid="onboarding-coach-card"]',
    );
    expect(replayedCard).not.toBeNull();
    expect(replayedCard?.getAttribute('data-mode')).toBe('replay');
    expect(replayedCard?.textContent).toContain('1 / 4');
    expect(
      replayedCard?.querySelector('[data-testid="onboarding-next-step"]')?.textContent,
    ).toContain('Next');
  });

  it('isolates #root with inert + aria-hidden, contains focus, disables non-active practice targets, and announces live region mutations', () => {
    vi.useFakeTimers();
    mockMatchMedia({ coarse: false, reducedMotion: false, wide: true });

    const fakeRoot = document.createElement('div');
    fakeRoot.id = 'root';
    const fakeMain = document.createElement('main');
    fakeMain.id = 'main-content';
    fakeMain.tabIndex = -1;
    const bgButton = document.createElement('button');
    bgButton.textContent = 'Background Button';
    fakeMain.appendChild(bgButton);
    fakeRoot.appendChild(fakeMain);
    document.body.appendChild(fakeRoot);

    const bgShortcutSpy = vi.fn();
    window.addEventListener('keydown', bgShortcutSpy);

    try {
      const mounted = mountElement(
        <OnboardingSpotlightOverlay
          controller={makeController({
            phase: 'active',
            mode: 'first-run',
            stepIndex: 0,
            stepId: 'create-course',
          })}
          theme="light"
          isCompact={false}
        />,
      );

      expect(fakeRoot.getAttribute('aria-hidden')).toBe('true');
      expect((fakeRoot as HTMLElement & { inert?: boolean }).inert).toBe(true);

      // Background workspace shortcuts (Ctrl+K, Ctrl+Shift+E, Alt+S, Alt+1, single-key r/n) are shielded
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', ctrlKey: true, shiftKey: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', altKey: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1', altKey: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', cancelable: true }));
      });
      expect(bgShortcutSpy).not.toHaveBeenCalled();

      // Browser/OS and accessibility shortcuts (Ctrl+R reload, Ctrl+W close, Ctrl+L address bar, Ctrl+C copy, Ctrl++ zoom) pass through untouched
      const browserEvents = [
        new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, cancelable: true }),
        new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, cancelable: true }),
        new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, cancelable: true }),
        new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true }),
        new KeyboardEvent('keydown', { key: '+', ctrlKey: true, cancelable: true }),
      ];
      act(() => {
        for (const ev of browserEvents) {
          window.dispatchEvent(ev);
        }
      });
      expect(bgShortcutSpy).toHaveBeenCalledTimes(browserEvents.length);
      for (const ev of browserEvents) {
        expect(ev.defaultPrevented).toBe(false);
      }

      // Only Step 1 target is focusable; dimmed targets are tabIndex=-1 and pointer-events-none
      const step1Target = document.body.querySelector<HTMLElement>(
        '[data-onboarding-target="practice-create-course"]',
      );
      const step4Target = document.body.querySelector<HTMLElement>(
        '[data-onboarding-target="practice-open-settings"]',
      );
      expect(step1Target?.getAttribute('tabindex')).toBe('0');
      expect(step4Target?.getAttribute('tabindex')).toBe('-1');
      expect(step4Target?.className).toContain('pointer-events-none');

      // Live region updates post-mount so screen readers hear Step 1
      act(() => {
        vi.advanceTimersByTime(10);
      });
      const liveRegion = document.body.querySelector('[data-testid="onboarding-live-region"]');
      expect(liveRegion?.textContent).toContain('1 / 4');

      // Exiting active phase restores #root inert/aria-hidden and falls back focus to #main-content
      mounted.rerender(
        <OnboardingSpotlightOverlay
          controller={makeController({ phase: 'idle' })}
          theme="light"
          isCompact={false}
        />,
      );
      expect(fakeRoot.getAttribute('aria-hidden')).toBeNull();
      expect((fakeRoot as HTMLElement & { inert?: boolean }).inert).toBe(false);
      expect(document.activeElement).toBe(fakeMain);
    } finally {
      window.removeEventListener('keydown', bgShortcutSpy);
      fakeRoot.remove();
    }
  });
});
