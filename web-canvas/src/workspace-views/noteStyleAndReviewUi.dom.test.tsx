// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserMockAdapter, NativeBridge } from '../bridge-client';
import type { RefinementStatus, TransportPort } from '../bridge-client/transport';
import {
  LEGACY_STUDIO_PREFERENCES_STORAGE_KEY,
  STUDIO_PREFERENCES_STORAGE_KEY,
} from './useStudioPreferences';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeBridge: NativeBridge | null = null;

function mockViewportWidth(widthPx: number): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      const m = query.match(/min-width:\s*(\d+)px/);
      const threshold = m ? Number(m[1]) : 0;
      return {
        matches: widthPx >= threshold,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

function mountShellWithRefinementHook(): {
  el: HTMLElement;
  bridge: NativeBridge;
  emitRefinement: (status: RefinementStatus) => void;
} {
  const base = new BrowserMockAdapter({
    targetWindow: window,
    autoInstallHook: false,
    seedDemo: true,
  });
  let currentStatus: RefinementStatus = { lectureId: null, phase: 'idle', label: '', progress: 0 };
  const listeners = new Set<(s: RefinementStatus) => void>();

  const transport: TransportPort = {
    send: (msg) => base.send(msg),
    subscribe: (fn) => base.subscribe(fn),
    start: () => base.start(),
    dispose: () => base.dispose(),
    supportsMeetingAudio: () => true,
    getCaptureMode: () => 'mic',
    setCaptureMode: () => {},
    supportsLectureQa: () => true,
    getLectureQaTurns: () => [],
    askLectureQuestion: async () => [],
    clearLectureQa: () => {},
    getRefinementStatus: () => currentStatus,
    subscribeRefinementStatus: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  const bridge = new NativeBridge(transport);
  activeBridge = bridge;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<WorkspaceShell bridge={bridge} />);
  });

  return {
    el: container,
    bridge,
    emitRefinement: (status: RefinementStatus) => {
      currentStatus = status;
      act(() => {
        for (const fn of listeners) fn(status);
      });
    },
  };
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  activeBridge?.dispose();
  activeBridge = null;
  container?.remove();
  container = null;
  document.body.innerHTML = '';
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('Task 3: Note Style Selector, Natural-Language Instructions & Live Refinement Banner', () => {
  it('lets users select Note style and type natural-language instructions from DesktopStudioRail Lecture options popover and persists to localStorage', () => {
    mockViewportWidth(1440);
    const { el } = mountShellWithRefinementHook();

    const optionsBtn = el.querySelector(
      'aside[aria-label="Lecture overview"] button[aria-label^="Lecture options"]',
    ) as HTMLButtonElement;
    expect(optionsBtn).not.toBeNull();
    act(() => {
      optionsBtn.click();
    });

    const styleTrigger = document.body.querySelector('#studio-note-style') as HTMLButtonElement;
    expect(styleTrigger).not.toBeNull();
    expect(styleTrigger.textContent).toContain('Auto (Smart fit)');
    // Your instructions textarea must stay hidden until Custom instructions is selected
    expect(document.body.querySelector('#studio-custom-instructions')).toBeNull();

    act(() => {
      styleTrigger.click();
    });
    const customOption = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (opt) => opt.textContent?.includes('Custom instructions'),
    );
    expect(customOption).toBeDefined();
    act(() => {
      customOption!.click();
    });

    const instructionsInput = document.body.querySelector('#studio-custom-instructions') as HTMLTextAreaElement;
    expect(instructionsInput).not.toBeNull();

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(instructionsInput, 'Chỉ lấy câu hỏi, đáp án đúng và giải thích ngắn gọn.');
      instructionsInput.dispatchEvent(new Event('input', { bubbles: true }));
      instructionsInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saved = JSON.parse(window.localStorage.getItem('keyleaf_studio_preferences_v1') ?? '{}') as {
      summaryStyle?: string;
      customSummaryPrompt?: string;
    };
    expect(saved.summaryStyle).toBe('custom');
    expect(saved.customSummaryPrompt).toBe('Chỉ lấy câu hỏi, đáp án đúng và giải thích ngắn gọn.');

    // Switching dropdown away from Custom instructions hides Your instructions again
    act(() => {
      styleTrigger.click();
    });
    const studyOption = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (opt) => opt.textContent?.includes('Study guide'),
    );
    act(() => {
      studyOption!.click();
    });
    expect(document.body.querySelector('#studio-custom-instructions')).toBeNull();
  });

  it('exposes Note Summary style, custom instructions, and Final note review depth in SettingsDialog', () => {
    mockViewportWidth(1280);
    const { el } = mountShellWithRefinementHook();

    const settingsBtn = el.querySelector('button[aria-label="Settings"]') as HTMLButtonElement;
    act(() => {
      settingsBtn.click();
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('Note Summary');
    expect(dialog.textContent).toContain('Final note review');

    const depthGroup = dialog.querySelector(
      '[role="radiogroup"][aria-label="Final note review"]',
    ) as HTMLElement;
    expect(depthGroup).not.toBeNull();
    const standardRadio = Array.from(depthGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
      (btn) => btn.textContent?.trim() === 'Standard',
    );
    expect(standardRadio).toBeDefined();
    act(() => {
      standardRadio!.click();
    });

    const saveBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    );
    act(() => {
      saveBtn!.click();
    });

    const saved = JSON.parse(window.localStorage.getItem('keyleaf_studio_preferences_v1') ?? '{}') as {
      finalReviewDepth?: string;
    };
    expect(saved.finalReviewDepth).toBe('standard');
  });

  it('renders accessible RefinementStatusBanner and header status transitions during deep_review -> completed', () => {
    mockViewportWidth(1440);
    const { el, bridge, emitRefinement } = mountShellWithRefinementHook();
    const activeLectureId = bridge.getSnapshot().activeLectureId!;

    expect(el.querySelector('[data-testid="refinement-status-banner"]')).toBeNull();

    emitRefinement({
      lectureId: activeLectureId,
      phase: 'deep_review',
      label: 'Reviewing full session...',
      progress: 64,
    });

    const banner = el.querySelector('[data-testid="refinement-status-banner"]') as HTMLElement;
    expect(banner).not.toBeNull();
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.getAttribute('data-phase')).toBe('deep_review');
    expect(banner.textContent).toContain('Reviewing full session...');
    expect(banner.textContent).toContain('64%');

    const desktopHeader = el.querySelector('header[data-studio-header="desktop"]') as HTMLElement;
    expect(desktopHeader.textContent).toContain('Reviewing full session...');

    emitRefinement({
      lectureId: activeLectureId,
      phase: 'completed',
      label: 'Full session reviewed',
      progress: 100,
    });

    const doneBanner = el.querySelector('[data-testid="refinement-status-banner"]') as HTMLElement;
    expect(doneBanner).not.toBeNull();
    expect(doneBanner.getAttribute('data-phase')).toBe('completed');
    expect(doneBanner.textContent).toContain('Full session reviewed');

    // Switching to a newly created empty course (activeLectureId === null) hides lecture-scoped banner & header status
    act(() => {
      bridge.saveCourse({ title: 'Empty Course', colorHex: '#059669', glossaryHint: '' });
    });
    expect(bridge.getSnapshot().activeLectureId).toBeNull();
    expect(el.querySelector('[data-testid="refinement-status-banner"]')).toBeNull();
    expect(el.querySelector('header[data-studio-header="desktop"]')!.textContent).not.toContain(
      'Full session reviewed',
    );
  });

  it('migrates legacy studio preferences key into keyleaf_studio_preferences_v1 on first mount', () => {
    window.localStorage.setItem(
      LEGACY_STUDIO_PREFERENCES_STORAGE_KEY,
      JSON.stringify({
        summaryStyle: 'meeting',
        finalReviewDepth: 'thorough',
      }),
    );
    mockViewportWidth(1440);
    mountShellWithRefinementHook();

    const migratedRaw = window.localStorage.getItem(STUDIO_PREFERENCES_STORAGE_KEY);
    expect(migratedRaw).not.toBeNull();
    expect(JSON.parse(migratedRaw ?? '{}')).toMatchObject({
      summaryStyle: 'meeting',
      finalReviewDepth: 'thorough',
    });
    expect(window.localStorage.getItem(LEGACY_STUDIO_PREFERENCES_STORAGE_KEY)).toBeNull();
  });
});
