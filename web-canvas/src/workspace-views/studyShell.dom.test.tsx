// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostRuntime,
  HostRuntimeProvider,
  InMemoryHostLink,
  type HostRuntime,
} from '../bridge-client';
import { ToastProvider } from '../ui-primitives';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeRuntime: HostRuntime | null = null;

function mockViewportWidth(widthPx: number): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      const match = query.match(/min-width:\s*(\d+)px/);
      const threshold = match ? Number(match[1]) : 0;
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

function mountShell(options?: { widthPx?: number }): { el: HTMLElement; runtime: HostRuntime } {
  mockViewportWidth(options?.widthPx ?? 1440);
  const link = new InMemoryHostLink({
    targetWindow: window,
    autoInstallHook: true,
    seedDemo: true,
  });
  const runtime = createHostRuntime(link);
  activeRuntime = runtime;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <HostRuntimeProvider runtime={runtime}>
        <ToastProvider>
          <WorkspaceShell />
        </ToastProvider>
      </HostRuntimeProvider>,
    );
  });
  return { el: container, runtime };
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
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
});

function railTab(el: HTMLElement, label: string): HTMLButtonElement {
  const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
  expect(rail).not.toBeNull();
  const button = rail.querySelector(
    `[role="radiogroup"][aria-label="Studio view"] [role="radio"][aria-label="${label}"]`,
  ) as HTMLButtonElement;
  expect(button).not.toBeNull();
  return button;
}

function buttonByText(el: ParentNode, label: string): HTMLButtonElement | undefined {
  return Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
    (node) => node.textContent?.trim() === label,
  );
}

describe('Study surface in the studio rail', () => {
  it('opens the Study tab from the studio view switch and renders the recall prompts', () => {
    const { el } = mountShell();
    const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;

    const studyTab = railTab(el, 'Study');
    act(() => {
      studyTab.click();
    });

    expect(rail.getAttribute('data-inspector-mode')).toBe('study');
    expect(rail.querySelector('[role="tablist"][aria-label="Study view"]')).not.toBeNull();
    expect(rail.textContent).toContain('Reveal answer');

    // No native controls or emoji in the study surface.
    expect(rail.querySelector('select')).toBeNull();
    expect(rail.querySelector('input[type="checkbox"]')).toBeNull();
    expect(rail.querySelector('input[type="range"]')).toBeNull();
  });

  it('switches between the recall, card, and practice views inside the rail', () => {
    const { el } = mountShell();
    const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
    act(() => {
      railTab(el, 'Study').click();
    });

    const studyTabs = Array.from(rail.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(studyTabs.map((node) => node.textContent?.trim())).toEqual([
      'Recall',
      'Cards',
      'Practice',
    ]);

    act(() => {
      studyTabs[1]!.click();
    });
    expect(rail.textContent).toMatch(/\d+ cards?/);
    expect(rail.textContent).toContain('Export to Anki');

    act(() => {
      studyTabs[2]!.click();
    });
    expect(rail.textContent).toContain('Check answer');
    expect(rail.querySelector('textarea')).not.toBeNull();
  });

  it('builds a fresh deck from the host without leaving the rail', async () => {    const { el, runtime } = mountShell();
    const suggest = vi.spyOn(runtime, 'suggestStudyCards');
    const rail = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;

    act(() => {
      railTab(el, 'Study').click();
    });
    const cardsTab = Array.from(rail.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (node) => node.textContent?.trim() === 'Cards',
    )!;
    act(() => {
      cardsTab.click();
    });

    const refresh = buttonByText(rail, 'New deck');
    expect(refresh).toBeDefined();
    await act(async () => {
      refresh!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const activeLectureId = runtime.read().document.activeLectureId;
    expect(activeLectureId).toBeTruthy();
    expect(suggest).toHaveBeenCalledWith(activeLectureId);
  });
});

describe('Course-wide Ask AI', () => {  it('answers across the course and cites sessions the learner can open', async () => {
    const { el, runtime } = mountShell();

    // Home -> Course Detail
    const homeBtn = el.querySelector('button[aria-label="Keyleaf home"]') as HTMLButtonElement;
    act(() => {
      homeBtn.click();
    });
    const openCourse = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((node) =>
      node.getAttribute('aria-label')?.includes('Open course Data Structures'),
    );
    expect(openCourse).toBeDefined();
    act(() => {
      openCourse!.click();
    });

    const courseView = el.querySelector('[data-view="course"]') as HTMLElement;
    const askBtn = Array.from(courseView.querySelectorAll<HTMLButtonElement>('button')).find(
      (node) => node.textContent?.includes('Ask AI'),
    );
    expect(askBtn).toBeDefined();
    act(() => {
      askBtn!.click();
    });

    // The dialog is course-scoped, not a jump into a single lecture.
    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('Ask across this course');
    expect(dialog.textContent).toContain('Data Structures & Algorithms');

    const input = dialog.querySelector('input') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, 'What is an AVL tree?');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const form = dialog.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const answer = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(answer.textContent).toContain('AVL');

    const citations = Array.from(answer.querySelectorAll<HTMLButtonElement>('button')).filter(
      (node) => node.getAttribute('aria-label')?.startsWith('Open '),
    );
    expect(citations.length).toBeGreaterThan(0);

    const citedAria = citations[0]!.getAttribute('aria-label') ?? '';
    expect(citedAria).toMatch(/Open .+ at \d{2}:\d{2}/);

    act(() => {
      citations[0]!.click();
    });

    // The citation closes the dialog and lands on a real lecture.
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    expect(el.querySelector('[data-workspace-view="lecture"]')).not.toBeNull();
    const openedLectureId = runtime.read().document.activeLectureId;
    expect(openedLectureId).toBeTruthy();
  });

  it('keeps the course dialog scoped even when the host answer is empty', async () => {
    const { el, runtime } = mountShell();
    vi.spyOn(runtime, 'askCourseQuestion').mockResolvedValue({
      answerMd: 'The sessions do not cover that yet.',
      sources: [],
      lectureIds: [],
    });

    const homeBtn = el.querySelector('button[aria-label="Keyleaf home"]') as HTMLButtonElement;
    act(() => {
      homeBtn.click();
    });
    const openCourse = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((node) =>
      node.getAttribute('aria-label')?.includes('Open course Data Structures'),
    );
    act(() => {
      openCourse!.click();
    });

    const courseView = el.querySelector('[data-view="course"]') as HTMLElement;
    const askBtn = Array.from(courseView.querySelectorAll<HTMLButtonElement>('button')).find(
      (node) => node.textContent?.includes('Ask AI'),
    );
    act(() => {
      askBtn!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    const starter = buttonByText(dialog, 'Compare the sessions');
    expect(starter).toBeDefined();
    await act(async () => {
      starter!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const after = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(after.textContent).toContain('do not cover');
    expect(after.textContent).not.toContain('Grounded in');
  });
});

describe('Study on compact screens', () => {
  /** Opens the Studio Controls sheet from the lecture header. */
  function openStudioControls(el: HTMLElement): HTMLElement {
    const trigger = el.querySelector<HTMLButtonElement>(
      'button[aria-label^="Studio controls"], button[aria-label^="Lecture options"]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.click();
    });
    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    return dialog;
  }

  it('opens the study dialog from the studio controls sheet and keeps the notes covered', () => {
    const { el } = mountShell({ widthPx: 390 });

    // Study is not a dock action: at 360px it squeezed Record below its touch
    // target. It lives in the Studio Controls sheet instead.
    const dock = el.querySelector('nav[aria-label="Lecture quick actions"]') as HTMLElement;
    expect(dock).not.toBeNull();
    expect(dock.querySelector('button[aria-label="Study this session"]')).toBeNull();

    const sheet = openStudioControls(el);
    const studyBtn = sheet.querySelector('button[aria-label="Study this session"]') as HTMLButtonElement;
    expect(studyBtn).not.toBeNull();

    act(() => {
      studyBtn.click();
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('Study this session');
    expect(dialog.querySelector('[role="tablist"][aria-label="Study view"]')).not.toBeNull();
    expect(dialog.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim()).toBe(
      'Recall',
    );
    expect(dialog.querySelector('select')).toBeNull();
    expect(dialog.querySelector('input[type="range"]')).toBeNull();
  });

  it('gives every dock action a 44px touch target at 360px', () => {
    const { el } = mountShell({ widthPx: 360 });
    const dock = el.querySelector('nav[aria-label="Lecture quick actions"]') as HTMLElement;
    expect(dock).not.toBeNull();

    // The dock is a single row with no horizontal scroll.
    const actions = Array.from(dock.querySelectorAll<HTMLButtonElement>('button'));
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) {
      expect(action.className).toMatch(/min-h-\[44px\]/);
      expect(action.className).toMatch(/min-w-\[44px\]/);
    }
  });

  it('keeps the primary Record button readable at 360px', () => {
    const { el } = mountShell({ widthPx: 360 });
    const dock = el.querySelector('nav[aria-label="Lecture quick actions"]') as HTMLElement;
    const record = dock.querySelector('button[aria-label="Start Lecture"]') as HTMLButtonElement;
    expect(record).not.toBeNull();
    // Without a fourth labelled action the primary button keeps its label on
    // one line instead of clipping the play icon and the word.
    expect(record.className).toMatch(/whitespace-nowrap/);
    expect(record.textContent).toContain('Record');
    expect(dock.querySelector('button[aria-label="Study this session"]')).toBeNull();
  });

  it('hides the study action from the sheet while a lecture is being captured', () => {
    const { el, runtime } = mountShell({ widthPx: 390 });
    const dock = el.querySelector('nav[aria-label="Lecture quick actions"]') as HTMLElement;

    const record = dock.querySelector('button[aria-label="Start Lecture"]') as HTMLButtonElement;
    expect(record).not.toBeNull();
    act(() => {
      record.click();
    });

    // While capturing, the sheet must not offer the study dialog.
    expect(runtime.read().capture.captureState).not.toBe('IDLE');
    const sheet = openStudioControls(el);
    expect(sheet.querySelector('button[aria-label="Study this session"]')).toBeNull();
  });
});
