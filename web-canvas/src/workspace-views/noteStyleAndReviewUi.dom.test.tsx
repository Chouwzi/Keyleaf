// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostRuntime,
  HostRuntimeProvider,
  InMemoryHostLink,
  NotebookStore,
  type HostRuntime,
  type RefinementStatus,
} from '../bridge-client';
import {
  PC_NOTEBOOK_STORAGE_KEY,
  PcStorageNotebookPersistence,
} from '../bridge-client/live-browser/pcStorage';
import {
  LEGACY_STUDIO_PREFERENCES_STORAGE_KEY,
  STUDIO_PREFERENCES_STORAGE_KEY,
} from './useStudioPreferences';
import { I18nProvider } from '../i18n';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeRuntime: HostRuntime | null = null;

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

function mountShellWithRefinementHook(useLocalPersistence = true): {
  el: HTMLElement;
  runtime: HostRuntime;
  emitRefinement: (status: RefinementStatus) => void;
  emitMeetingRecording: (lectureId: string) => void;
} {
  const store = useLocalPersistence
    ? new NotebookStore({
        persistence: new PcStorageNotebookPersistence({ storage: window.localStorage }),
        seedDemo: true,
      })
    : undefined;
  const link = new InMemoryHostLink({
    store,
    targetWindow: window,
    autoInstallHook: false,
    seedDemo: true,
  });
  const runtime = createHostRuntime(link);
  activeRuntime = runtime;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider>
        <HostRuntimeProvider runtime={runtime}>
          <WorkspaceShell />
        </HostRuntimeProvider>
      </I18nProvider>,
    );
  });

  return {
    el: container,
    runtime,
    emitRefinement: (status: RefinementStatus) => {
      const normalizedProgress =
        status.progress > 1 ? Math.min(1, status.progress / 100) : Math.max(0, status.progress);
      act(() => {
        link.pushFrame({
          frame: 'state_patch',
          kind: 'delta',
          generation: runtime.read().generations.notebook,
          domain: 'notebook',
          patch: {
            refinement: {
              ...status,
              progress: normalizedProgress,
            },
          },
        });
      });
    },
    emitMeetingRecording: (lectureId: string) => {
      act(() => {
        link.pushFrame({
          frame: 'state_patch',
          kind: 'delta',
          generation: runtime.read().generations.capture,
          domain: 'capture',
          patch: {
            captureState: 'RECORDING',
            lectureId,
            activeSourceId: 'meeting-tab',
            captureSources: [
              { id: 'mic-default', label: 'Microphone', kind: 'mic' },
              { id: 'meeting-tab', label: 'Meeting tab', kind: 'meeting' },
            ],
          },
        });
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
  activeRuntime?.dispose();
  activeRuntime = null;
  container?.remove();
  container = null;
  document.body.innerHTML = '';
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('Task 3: Note Style Selector, Natural-Language Instructions & Live Refinement Banner', () => {
  it('keeps DesktopStudioRail Note style switching session-scoped without mutating global preferences, while using unified style labels', () => {
    mockViewportWidth(1440);
    const { el, runtime } = mountShellWithRefinementHook();

    const optionsBtn = el.querySelector(
      'aside[aria-label="Lecture overview"] button[aria-label^="Lecture options"]',
    ) as HTMLButtonElement;
    expect(optionsBtn).not.toBeNull();
    act(() => {
      optionsBtn.click();
    });

    const styleTrigger = document.body.querySelector('#studio-note-style') as HTMLButtonElement;
    expect(styleTrigger).not.toBeNull();
    expect(styleTrigger.textContent).toContain('Auto');
    expect(styleTrigger.textContent).not.toContain('Auto (Smart fit)');
    // Your instructions textarea must stay hidden until Custom is selected
    expect(document.body.querySelector('#studio-custom-instructions')).toBeNull();

    act(() => {
      styleTrigger.click();
    });
    const optionTexts = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).map((opt) => opt.textContent ?? '');
    expect(optionTexts.some((t) => t.includes('Study Guide'))).toBe(true);
    expect(optionTexts.some((t) => t.includes('Key Brief'))).toBe(true);
    expect(optionTexts.some((t) => t.includes('Meeting Notes'))).toBe(true);
    expect(optionTexts.some((t) => t.includes('Executive brief'))).toBe(false);

    const customOption = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes('Custom'));
    expect(customOption).toBeDefined();
    act(() => {
      customOption!.click();
    });

    const instructionsInput = document.body.querySelector(
      '#studio-custom-instructions',
    ) as HTMLTextAreaElement;
    expect(instructionsInput).not.toBeNull();

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(instructionsInput, 'Chỉ lấy câu hỏi, đáp án đúng và giải thích ngắn gọn.');
      instructionsInput.dispatchEvent(new Event('input', { bubbles: true }));
      instructionsInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Global default in vault preferences remains untouched ('auto') — Rail switch is strictly session-scoped!
    expect(runtime.read().vault.preferences.summaryStyle).toBe('auto');

    // Switching dropdown away from Custom hides Your instructions again
    act(() => {
      styleTrigger.click();
    });
    const studyOption = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes('Study Guide'));
    expect(studyOption).toBeDefined();
    act(() => {
      studyOption!.click();
    });
    expect(document.body.querySelector('#studio-custom-instructions')).toBeNull();
    expect(styleTrigger.textContent).toContain('Study Guide');
    expect(runtime.read().vault.preferences.summaryStyle).toBe('auto');
  });

  it('exposes Note Summary style, custom instructions, and Final note review depth in SettingsDialog', () => {
    mockViewportWidth(1280);
    const { el, runtime } = mountShellWithRefinementHook();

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

    expect(runtime.read().vault.preferences.finalReviewDepth).toBe('standard');
    const saved = JSON.parse(window.localStorage.getItem(PC_NOTEBOOK_STORAGE_KEY) ?? '{}') as {
      preferences?: { finalReviewDepth?: string };
    };
    expect(saved.preferences?.finalReviewDepth).toBe('standard');
  });

  it('renders accessible RefinementStatusBanner and header status transitions during deep_review -> completed', () => {
    mockViewportWidth(1440);
    const { el, runtime, emitRefinement } = mountShellWithRefinementHook();
    const activeLectureId = runtime.read().document.activeLectureId!;

    expect(el.querySelector('[data-testid="refinement-status-banner"]')).toBeNull();

    emitRefinement({
      lectureId: activeLectureId,
      phase: 'deep_review',
      label: 'Reviewing full session...',
      progress: 0.64,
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
      progress: 1,
    });

    const doneBanner = el.querySelector('[data-testid="refinement-status-banner"]') as HTMLElement;
    expect(doneBanner).not.toBeNull();
    expect(doneBanner.getAttribute('data-phase')).toBe('completed');
    expect(doneBanner.textContent).toContain('Full session reviewed');

    // Switching to a newly created empty course (activeLectureId === null) hides lecture-scoped banner & header status
    act(() => {
      void runtime.submit('notebook.saveCourse', {
        title: 'Empty Course',
        colorHex: '#059669',
        glossaryHint: '',
      });
    });
    expect(runtime.read().document.activeLectureId).toBeNull();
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
    const { runtime } = mountShellWithRefinementHook();

    const migratedRaw = window.localStorage.getItem(STUDIO_PREFERENCES_STORAGE_KEY);
    expect(migratedRaw).not.toBeNull();
    expect(JSON.parse(migratedRaw ?? '{}')).toMatchObject({
      summaryStyle: 'meeting',
      finalReviewDepth: 'thorough',
    });
    expect(window.localStorage.getItem(LEGACY_STUDIO_PREFERENCES_STORAGE_KEY)).toBeNull();
    expect(runtime.read().vault.preferences).toMatchObject({
      summaryStyle: 'meeting',
      finalReviewDepth: 'thorough',
    });
  });

  it('uses unified natural Vietnamese style taxonomy (zero "Tóm tắt điều hành" or "(BLUF)"), localized 1-tap QuickMark, and shows calm mid-live style switch cue', async () => {
    window.localStorage.setItem('keyleaf.language.v1', 'vi');
    mockViewportWidth(1440);
    const { el, runtime } = mountShellWithRefinementHook();

    // Start recording to exercise live style switch cue & 1-tap Vietnamese QuickMark
    const courseId = runtime.read().document.courses[0]!.id;
    await act(async () => {
      await runtime.submit('capture.start', { courseId });
    });

    // 1-tap Vietnamese QuickMark primary button ('Đánh dấu') + chevron tag popover ('Cần xem lại', 'Trọng tâm thi', 'Theo dõi')
    const primaryMark = el.querySelector<HTMLButtonElement>('[data-testid="quick-mark-primary"]');
    expect(primaryMark).not.toBeNull();
    expect(primaryMark!.textContent).toContain('Đánh dấu');

    const tagMenuBtn = el.querySelector<HTMLButtonElement>('[data-testid="quick-mark-tag-menu"]');
    expect(tagMenuBtn).not.toBeNull();
    act(() => {
      tagMenuBtn!.click();
    });
    const popoverText = document.body.textContent ?? '';
    expect(popoverText).toContain('Cần xem lại');
    expect(popoverText).toContain('Trọng tâm thi');
    expect(popoverText).toContain('Theo dõi');

    // Open Rail Lecture options popover and inspect unified Vietnamese taxonomy
    const optionsBtn = el.querySelector(
      'aside[aria-label="Tổng quan bài giảng"] button[aria-label^="Lecture options"]',
    ) as HTMLButtonElement;
    expect(optionsBtn).not.toBeNull();
    act(() => {
      optionsBtn.click();
    });

    const styleTrigger = document.body.querySelector('#studio-note-style') as HTMLButtonElement;
    expect(styleTrigger).not.toBeNull();
    expect(styleTrigger.textContent).toContain('Tự động');

    act(() => {
      styleTrigger.click();
    });
    const optionTexts = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).map((opt) => opt.textContent ?? '');
    const joined = optionTexts.join(' | ');
    expect(joined).toContain('Học tập');
    expect(joined).toContain('Tóm tắt nhanh');
    expect(joined).toContain('Cuộc họp');
    expect(joined).toContain('Tùy chỉnh');
    expect(joined).not.toContain('Ghi chú học tập');
    expect(joined).not.toContain('Biên bản cuộc họp');
    expect(joined).not.toContain('Tóm tắt điều hành');
    expect(joined).not.toContain('BLUF');

    // Selecting a different style mid-live keeps global default untouched and shows calm inline cue + "Áp dụng ngay"
    const conciseOpt = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes('Tóm tắt nhanh'));
    expect(conciseOpt).toBeDefined();
    act(() => {
      conciseOpt!.click();
    });

    expect(runtime.read().vault.preferences.summaryStyle).toBe('auto');
    const cue = document.body.querySelector('[data-testid="studio-live-style-cue"]');
    expect(cue).not.toBeNull();
    expect(cue!.textContent).toContain('Áp dụng cho phần mới · Sẽ tổng hợp toàn bài khi dừng ghi');
    expect(cue!.textContent).toContain('Áp dụng ngay');
  });

  it('F2 regression: buffers Custom instructions locally on completed lectures without calling switchLectureStyle per keystroke until explicit Apply', async () => {
    mockViewportWidth(1440);
    const { el, runtime } = mountShellWithRefinementHook();
    const switchSpy = vi.fn().mockResolvedValue({ ok: true, fromCache: false });
    Object.defineProperty(runtime, 'switchLectureStyle', {
      configurable: true,
      value: switchSpy,
    });

    const optionsBtn = el.querySelector(
      'aside[aria-label="Lecture overview"] button[aria-label^="Lecture options"]',
    ) as HTMLButtonElement;
    act(() => {
      optionsBtn.click();
    });

    const styleTrigger = document.body.querySelector('#studio-note-style') as HTMLButtonElement;
    act(() => {
      styleTrigger.click();
    });
    const customOption = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes('Custom'));
    expect(customOption).toBeDefined();
    act(() => {
      customOption!.click();
    });

    // Opening Custom with empty instructions must NOT fire an empty-prompt AI synthesis pass
    expect(switchSpy).toHaveBeenCalledTimes(0);

    const instructionsInput = document.body.querySelector(
      '#studio-custom-instructions',
    ) as HTMLTextAreaElement;
    expect(instructionsInput).not.toBeNull();

    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    for (const partial of ['F', 'Fo', 'Foc', 'Focus on proofs and Big-O']) {
      act(() => {
        setter?.call(instructionsInput, partial);
        instructionsInput.dispatchEvent(new Event('input', { bubbles: true }));
        instructionsInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    // Zero per-keystroke AI calls!
    expect(switchSpy).toHaveBeenCalledTimes(0);

    const applyBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="studio-custom-prompt-apply"]',
    );
    expect(applyBtn).not.toBeNull();
    expect(applyBtn!.disabled).toBe(false);
    await act(async () => {
      applyBtn!.click();
    });

    expect(switchSpy).toHaveBeenCalledTimes(1);
    expect(switchSpy).toHaveBeenCalledWith(
      runtime.read().document.activeLectureId,
      'custom',
      { customPrompt: 'Focus on proofs and Big-O' },
    );
  });

  it('keeps SmartCaptureToolbarButton above RefinementStatusBanner with identical canvas-aligned width', () => {
    mockViewportWidth(1440);
    const { el, runtime, emitRefinement, emitMeetingRecording } = mountShellWithRefinementHook();
    const activeLectureId = runtime.read().document.activeLectureId!;

    emitMeetingRecording(activeLectureId);
    emitRefinement({
      lectureId: activeLectureId,
      phase: 'refining_window',
      label: 'Organizing recent notes...',
      progress: 0.45,
    });

    const captureToolbar = el.querySelector('[data-smart-capture-toolbar="true"]') as HTMLElement;
    const bannerShell = el.querySelector(
      '[data-testid="refinement-status-banner-shell"]',
    ) as HTMLElement;
    const bannerCard = el.querySelector('[data-testid="refinement-status-banner"]') as HTMLElement;

    expect(captureToolbar).not.toBeNull();
    expect(bannerShell).not.toBeNull();
    expect(bannerCard).not.toBeNull();

    // Screen capture toolbar stays anchored above the organizing/final banner (never pushed down)
    expect(
      captureToolbar.compareDocumentPosition(bannerShell) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Both share the exact same canonical canvas width & scrollbar-gutter alignment classes
    expect(captureToolbar.className).toContain('[scrollbar-gutter:stable_both-edges]');
    expect(bannerShell.className).toContain('[scrollbar-gutter:stable_both-edges]');
    const captureInner = captureToolbar.firstElementChild as HTMLElement;
    const bannerInner = bannerShell.firstElementChild as HTMLElement;
    expect(captureInner.className).toBe(bannerInner.className);
    expect(bannerCard.className).toContain('rounded-xl');
  });
});
