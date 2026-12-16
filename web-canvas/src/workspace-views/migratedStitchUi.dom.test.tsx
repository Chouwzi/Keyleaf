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

function mountDemoShell(): { el: HTMLElement; runtime: HostRuntime } {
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
        <WorkspaceShell />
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
  delete (window as unknown as Record<string, unknown>).__keyleafMock;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Migrated Stitch v2 UI — PC Split Studio, Minimalist Mobile Dock, and Settings Overlay', () => {
  it('renders PC Split Studio (>=1280px) with top course strip, contextual sub-header, and simultaneous Outline + Ask Split Inspector', () => {
    mockViewportWidth(1440);
    const { el, runtime } = mountDemoShell();

    // 1. Top horizontal course strip with course tabs + search + theme + settings
    const courseStrip = el.querySelector('aside[aria-label="Course navigation"]') as HTMLElement;
    expect(courseStrip).not.toBeNull();
    expect(courseStrip.getAttribute('data-layout')).toBe('top-course-strip');
    expect(courseStrip.textContent).toContain('Keyleaf');
    expect(courseStrip.querySelector('[data-brand-logo="keyleaf"] svg path')).not.toBeNull();

    const courseSwitcher = courseStrip.querySelector('[data-testid="top-course-switcher"]');
    expect(courseSwitcher).not.toBeNull();
    expect(courseSwitcher?.textContent).toContain('Data Structures & Algorithms');
    const lectureSwitcher = courseStrip.querySelector('[data-testid="top-lecture-switcher"]');
    expect(lectureSwitcher).not.toBeNull();
    expect(courseStrip.querySelector('#sidebar-search')).not.toBeNull();
    expect(courseStrip.querySelector('button[aria-label="Settings"]')).not.toBeNull();

    // 2. Clean inline Stitch doc-meta-bar above the notes canvas (Course · Date · Duration, Saved pill, Edit notes toggle)
    const studioHeader = el.querySelector('header[data-studio-header="desktop"]') as HTMLElement;
    expect(studioHeader).not.toBeNull();
    expect(studioHeader.textContent).toContain('Data Structures & Algorithms');
    expect(studioHeader.textContent).toContain('Saved');
    expect(studioHeader.querySelector('[data-testid="edit-notes-toggle"]')?.getAttribute('aria-label')).toBe(
      'Edit notes',
    );
    expect(studioHeader.querySelector('[role="radiogroup"][aria-label="Audio source"]')).toBeNull();

    // 3. Unified 2-Card Right Studio Inspector: Card 1 Voice Monitor + Audio source + Start Lecture; Card 2 Outline | Ask AI tabs
    const inspector = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
    expect(inspector).not.toBeNull();
    expect(inspector.getAttribute('data-inspector-mode')).toBe('outline');
    expect(inspector.textContent).toContain('Voice monitor ready');
    expect(
      inspector.querySelector('[role="radiogroup"][aria-label="Audio source"]'),
    ).not.toBeNull();
    expect(inspector.textContent).toContain('Start Lecture');
    expect(inspector.textContent).toContain('Outline');
    expect(inspector.textContent).toContain('Rotation & Height Balance');

    // Switch Card 2 segmented view to Ask AI and verify full-height Ask panel
    const askTab = inspector.querySelector(
      '[role="radiogroup"][aria-label="Studio view"] [role="radio"][aria-label="Ask"]',
    ) as HTMLButtonElement | null;
    expect(askTab).not.toBeNull();
    act(() => {
      askTab!.click();
    });
    expect(inspector.getAttribute('data-inspector-mode')).toBe('ask');
    expect(inspector.textContent).toContain('Ask anything about this session');
    expect(
      inspector.querySelector('input[placeholder="Ask a question about this session..."]'),
    ).not.toBeNull();

    // Clicking course switcher opens Course Switcher popover and switches active course
    act(() => {
      (courseSwitcher as HTMLButtonElement).click();
    });
    const osOption = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[data-course-option]'),
    ).find((btn) => btn.textContent?.includes('Operating Systems'));
    expect(osOption).toBeDefined();
    act(() => {
      osOption!.click();
    });
    expect(runtime.read().document.activeCourseId).not.toBeNull();
  });

  it('hides the previous lecture player and starts playback for the lecture now open', async () => {
    mockViewportWidth(390);
    const { el, runtime } = mountDemoShell();
    const selectedId = runtime.read().document.activeLectureId!;
    const other = runtime.read().document.lectures.find(
      (lecture) => lecture.id !== selectedId && lecture.status === 'COMPLETED' && lecture.audioPath,
    );
    expect(other).toBeDefined();
    const player = () => el.querySelector('[role="region"][aria-label="Audio player"]');

    await act(async () => {
      await runtime.submit('playback.togglePlayPause', { lectureId: selectedId });
    });
    expect(player()).not.toBeNull();

    await act(async () => {
      await runtime.submit('notebook.selectLecture', { lectureId: other!.id });
    });
    expect(runtime.read().playback.lectureId).toBe(selectedId);
    expect(player()).toBeNull();

    const listen = el.querySelector<HTMLButtonElement>('button[aria-label="Play saved recording"]');
    expect(listen).not.toBeNull();
    await act(async () => listen!.click());
    expect(runtime.read().playback.lectureId).toBe(other!.id);
    expect(player()).not.toBeNull();
  });

  it('renders Minimalist Mobile Lecture View (<960px) with centered status bar, metadata row, floating action dock, and studio controls sheet', () => {
    mockViewportWidth(390);
    const { el } = mountDemoShell();

    // 1. Minimalist single-row mobile top bar (3 items: Menu | Title + Status | Controls)
    const mobileHeader = el.querySelector('header[data-studio-header="mobile"]') as HTMLElement;
    expect(mobileHeader).not.toBeNull();
    expect(mobileHeader.querySelector('button[aria-label="Show sidebar"]')).not.toBeNull();
    expect(mobileHeader.textContent).toContain('Balanced Search Trees & Graph Paths');
    expect(mobileHeader.textContent).toContain('Saved · Ready');

    const controlsBtn = mobileHeader.querySelector(
      'button[aria-label="Studio controls"]',
    ) as HTMLButtonElement;
    expect(controlsBtn).not.toBeNull();

    // 2. Inline single-row lecture metadata bar above notes with short course code & compact Edit toggle
    const metaRow = el.querySelector('[data-testid="mobile-lecture-meta"]') as HTMLElement;
    expect(metaRow).not.toBeNull();
    expect(metaRow.textContent).toContain('DSA');
    expect(metaRow.querySelector('button[aria-label="Open course Data Structures & Algorithms"]')).not.toBeNull();
    expect(metaRow.querySelector('[data-testid="mobile-edit-toggle"]')).not.toBeNull();

    // 3. The floating bottom dock is replaced by the recorder pill + studio rail sheet
    const pill = el.querySelector(
      '[role="toolbar"][aria-label="Recorder controls"]',
    ) as HTMLElement | null;
    expect(pill).not.toBeNull();
    expect(pill!.querySelector('button[aria-label="Start Lecture"]')).not.toBeNull();
    expect(pill!.querySelector('button[aria-label="Open editing toolbar"]')).not.toBeNull();

    // Ask and the outline now live in the studio rail sheet opened from the header
    expect(mobileHeader.querySelector('[data-testid="mobile-open-studio-rail"]')).not.toBeNull();
    // Export moved into the inline metadata row
    expect(metaRow.querySelector('button[aria-label="Export"]')).not.toBeNull();

    // 4. Opening Studio controls sheet exposes Audio source, Note mode, and Appearance
    act(() => {
      controlsBtn.click();
    });
    const sheetDialog = document.body.querySelector(
      '[role="dialog"][aria-modal="true"]',
    ) as HTMLElement;
    expect(sheetDialog).not.toBeNull();
    expect(sheetDialog.textContent).toContain('Studio Controls');
    expect(
      sheetDialog.querySelector('[role="radiogroup"][aria-label="Audio source"]'),
    ).not.toBeNull();

    // Close Studio controls and open the Floating Left Drawer from the header menu button
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    const menuBtn = mobileHeader.querySelector(
      'button[aria-label="Show sidebar"]',
    ) as HTMLButtonElement;
    act(() => {
      menuBtn.click();
    });
    const drawer = el.querySelector(
      '[role="dialog"][aria-label="Keyleaf"]',
    ) as HTMLElement;
    expect(drawer).not.toBeNull();
    expect(drawer.textContent).toContain('Sections');
    expect(drawer.textContent).toContain('Rotation & Height Balance');
  });

  it('keeps a single sidebar entry on Android while retaining the recording and export actions', () => {
    mockViewportWidth(360);
    vi.stubGlobal('__keyleafHostLink', {
      postMessage: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    const { el } = mountDemoShell();

    const dock = el.querySelector('nav[aria-label="Lecture quick actions"]');
    expect(dock?.querySelector('button[aria-label="Lecture outline"]')).toBeNull();
    expect(dock?.querySelector('button[aria-label="Start Lecture"]')).not.toBeNull();
    expect(dock?.querySelector('button[aria-label="Export & Share"]')).not.toBeNull();
    expect(dock?.querySelector('button[aria-label="Import File"]')).toBeNull();

    const menu = el.querySelector<HTMLButtonElement>('button[aria-label="Show sidebar"]');
    expect(menu).not.toBeNull();
    act(() => menu?.click());
    expect(el.querySelector('[role="dialog"][aria-label="Keyleaf"]')?.textContent).toContain('Sections');
  });

  it('renders Settings Pop-up Overlay with Audio sensitivity slider, Noise suppression, Meeting Recording switches, Appearance, and Note Server, persisting preferences', () => {
    mockViewportWidth(1280);
    const { el } = mountDemoShell();

    const settingsBtn = el.querySelector('button[aria-label="Settings"]') as HTMLButtonElement;
    act(() => {
      settingsBtn.click();
    });

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('Audio');
    expect(dialog.textContent).toContain('Microphone sensitivity');
    expect(dialog.textContent).toContain('75%');
    expect(dialog.textContent).toContain('Noise suppression');
    expect(dialog.textContent).toContain('Meeting Recording');
    expect(dialog.textContent).toContain('Offer to record online meetings');
    expect(dialog.textContent).toContain('Save local audio backup');
    expect(dialog.textContent).toContain('Display theme');
    expect(dialog.textContent).toContain('Server Address');

    // Zero native range or checkbox controls
    expect(dialog.querySelectorAll('input[type="range"], input[type="checkbox"]')).toHaveLength(0);

    // Adjust custom Microphone sensitivity slider with ArrowRight (+5%) and toggle Save local audio backup switch
    const micSlider = dialog.querySelector(
      '[role="slider"][aria-label="Microphone sensitivity"]',
    ) as HTMLElement;
    expect(micSlider).not.toBeNull();
    act(() => {
      micSlider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(dialog.textContent).toContain('80%');

    const switches = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
    expect(switches.length).toBeGreaterThanOrEqual(3);
    const backupSwitch = switches[2]!;
    expect(backupSwitch.getAttribute('aria-checked')).toBe('false');
    act(() => {
      backupSwitch.click();
    });
    expect(backupSwitch.getAttribute('aria-checked')).toBe('true');

    const saveBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    );
    expect(saveBtn).toBeDefined();
    act(() => {
      saveBtn!.click();
    });

    // Re-open Settings and verify 80% and switch states persisted
    act(() => {
      settingsBtn.click();
    });
    const reopened = document.body.querySelector(
      '[role="dialog"][aria-modal="true"]',
    ) as HTMLElement;
    expect(reopened.textContent).toContain('80%');
    const reopenedSwitches = Array.from(
      reopened.querySelectorAll<HTMLButtonElement>('[role="switch"]'),
    );
    expect(reopenedSwitches[2]!.getAttribute('aria-checked')).toBe('true');
  });
});
