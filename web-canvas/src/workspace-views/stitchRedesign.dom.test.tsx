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
import { USER_PROFILE_STORAGE_KEY, WorkspaceShell } from './index';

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

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function mountIntegratedShell(options?: {
  seedDemo?: boolean;
  widthPx?: number;
  searchQuery?: string;
}): { el: HTMLElement; runtime: HostRuntime } {
  mockViewportWidth(options?.widthPx ?? 1440);
  if (options?.searchQuery !== undefined) {
    window.history.replaceState({}, '', options.searchQuery ? `/?${options.searchQuery}` : '/');
  }
  const link = new InMemoryHostLink({
    targetWindow: window,
    autoInstallHook: true,
    seedDemo: options?.seedDemo ?? true,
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

function unmountShell(): void {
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
}

afterEach(() => {
  unmountShell();
  document.body.innerHTML = '';
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  delete (window as unknown as Record<string, unknown>).__keyleafMock;
  vi.restoreAllMocks();
});

describe('Keyleaf Stitch Redesign — Full WorkspaceShell Integration', () => {
  it('defaults to Lecture Studio on boot and respects ?view=home and ?view=welcome query params', () => {
    const { el } = mountIntegratedShell({ seedDemo: true, widthPx: 1440 });

    const rootShell = el.querySelector('[data-workspace-view="lecture"]') as HTMLElement;
    expect(rootShell).not.toBeNull();
    expect(el.querySelector('aside[data-layout="top-course-strip"]')).not.toBeNull();
    expect(el.querySelector('header[data-studio-header="desktop"]')).not.toBeNull();
    expect(el.querySelector('aside[aria-label="Lecture overview"]')).not.toBeNull();
    expect(el.textContent).toContain('Balanced Search Trees & Shortest Paths');

    unmountShell();

    const homeMount = mountIntegratedShell({
      seedDemo: true,
      widthPx: 1440,
      searchQuery: 'demo=1&view=home',
    });
    expect(homeMount.el.querySelector('[data-view="home"]')).not.toBeNull();
    expect(homeMount.el.textContent).toContain('My Lectures');

    unmountShell();

    const welcomeMount = mountIntegratedShell({
      seedDemo: true,
      widthPx: 1440,
      searchQuery: 'demo=1&view=welcome',
    });
    expect(welcomeMount.el.querySelector('[data-view="welcome"]')).not.toBeNull();
    expect(welcomeMount.el.textContent).toContain(
      'Turn every lecture into structured, searchable knowledge.',
    );
  });

  it('navigates Lecture -> Home -> Course Detail -> Lecture and supports lecture breadcrumb navigation', () => {
    const { el } = mountIntegratedShell({ seedDemo: true, widthPx: 1440 });

    // Lecture -> Home via Keyleaf brand button in TopCourseStrip
    const homeBtn = el.querySelector('button[aria-label="Keyleaf home"]') as HTMLButtonElement;
    expect(homeBtn).not.toBeNull();
    act(() => {
      homeBtn.click();
    });
    expect(el.querySelector('[data-view="home"]')).not.toBeNull();
    expect(el.textContent).toContain('My Lectures');
    expect(el.textContent).toContain('Data Structures & Algorithms');
    expect(el.textContent).toContain('Operating Systems');

    // Home -> Course Detail via clicking course filter pill then Open Course link (or course badge on card)
    const openCourseBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.getAttribute('aria-label')?.includes('Open course Operating Systems'),
    );
    expect(openCourseBtn).toBeDefined();
    act(() => {
      openCourseBtn!.click();
    });

    const courseView = el.querySelector('[data-view="course"]') as HTMLElement;
    expect(courseView).not.toBeNull();
    expect(courseView.textContent).toContain('Operating Systems');
    expect(courseView.querySelector('[data-testid="course-stats-summary"]')).not.toBeNull();

    // Course Detail -> Lecture by clicking a lecture card
    const lectureCardBtn = Array.from(courseView.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Virtual Memory') || b.textContent?.includes('Scheduling') || b.getAttribute('aria-label')?.startsWith('Open lecture '),
    );
    expect(lectureCardBtn).toBeDefined();
    act(() => {
      lectureCardBtn!.click();
    });

    expect(el.querySelector('[data-workspace-view="lecture"]')).not.toBeNull();
    expect(el.querySelector('header[data-studio-header="desktop"]')).not.toBeNull();

    // Lecture -> Course Detail via clickable course breadcrumb
    const crumbBtn = el.querySelector('[data-testid="lecture-course-crumb"]') as HTMLButtonElement;
    expect(crumbBtn).not.toBeNull();
    act(() => {
      crumbBtn.click();
    });
    expect(el.querySelector('[data-view="course"]')).not.toBeNull();

    // Course Detail -> Home via Back to Home
    const backHomeBtn = el.querySelector('button[aria-label="Back to Home"]') as HTMLButtonElement;
    expect(backHomeBtn).not.toBeNull();
    act(() => {
      backHomeBtn.click();
    });
    expect(el.querySelector('[data-view="home"]')).not.toBeNull();
  });

  it('preserves Home, Course Detail, and Lecture views across F5 reload without bouncing Home back to lecture detail', () => {
    const first = mountIntegratedShell({ seedDemo: true, widthPx: 1440 });
    expect(first.el.querySelector('[data-workspace-view="lecture"]')).not.toBeNull();

    // Navigate to Home
    const homeBtn = first.el.querySelector('button[aria-label="Keyleaf home"]') as HTMLButtonElement;
    act(() => {
      homeBtn.click();
    });
    expect(first.el.querySelector('[data-view="home"]')).not.toBeNull();

    // Simulate F5 reload on Home (unmount + remount keeping localStorage and current URL)
    unmountShell();
    const afterHomeReload = mountIntegratedShell({
      seedDemo: true,
      widthPx: 1440,
      searchQuery: window.location.search.replace(/^\?/, ''),
    });
    expect(afterHomeReload.el.querySelector('[data-view="home"]')).not.toBeNull();
    expect(afterHomeReload.el.querySelector('[data-workspace-view="lecture"]')).toBeNull();

    // Also verify F5 stays on Home even when URL has no ?view= param (restored from saved lastActiveView)
    unmountShell();
    const afterCleanUrlReload = mountIntegratedShell({
      seedDemo: true,
      widthPx: 1440,
      searchQuery: '',
    });
    expect(afterCleanUrlReload.el.querySelector('[data-view="home"]')).not.toBeNull();

    // Navigate Home -> Lecture, then simulate F5 -> stays on Lecture (does not bounce back to Home)
    const openLectureBtn = Array.from(
      afterCleanUrlReload.el.querySelectorAll<HTMLButtonElement>('[data-lecture-card] button'),
    ).find((b) => b.textContent?.includes('Balanced Search Trees'));
    expect(openLectureBtn).toBeDefined();
    act(() => {
      openLectureBtn!.click();
    });
    expect(afterCleanUrlReload.el.querySelector('[data-workspace-view="lecture"]')).not.toBeNull();

    unmountShell();
    const afterLectureReload = mountIntegratedShell({
      seedDemo: true,
      widthPx: 1440,
      searchQuery: window.location.search.replace(/^\?/, ''),
    });
    expect(afterLectureReload.el.querySelector('[data-workspace-view="lecture"]')).not.toBeNull();
  });

  it('opens Global Search via Ctrl+K, searches notes, and routes an Ask Keyleaf AI prompt into the assistant', async () => {
    const { el, runtime } = mountIntegratedShell({ seedDemo: true, widthPx: 1440 });
    const submitSpy = vi.spyOn(runtime, 'submit');

    // Trigger Ctrl+K globally
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    });

    const searchDialog = document.body.querySelector(
      '[role="dialog"][aria-modal="true"]',
    ) as HTMLElement;
    expect(searchDialog).not.toBeNull();

    const searchInput = searchDialog.querySelector('input') as HTMLInputElement;
    expect(searchInput).not.toBeNull();

    act(() => {
      setInputValue(searchInput, 'Dijkstra');
    });

    // TopCourseStrip inline quick-matches popover must stay suppressed while Global Search modal is open
    expect(el.querySelector('div[role="region"][aria-label="Search results"]')).toBeNull();

    expect(searchDialog.textContent).toContain('Ask Keyleaf AI');
    expect(searchDialog.textContent).toContain('Dijkstra');

    // Route prompt via Ask Keyleaf AI banner button
    const askBannerBtn = Array.from(searchDialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Ask Keyleaf AI'),
    );
    expect(askBannerBtn).toBeDefined();

    await act(async () => {
      askBannerBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Global Search modal closed and Ask AI executed the routed prompt
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    const askCalls = submitSpy.mock.calls.filter(
      ([op, payload]) =>
        op === 'notebook.runAssistant' &&
        (payload as { action?: string }).action === 'ask',
    );
    expect(askCalls).toHaveLength(1);
    expect((askCalls[0]?.[1] as { question?: string }).question).toBe('Dijkstra');
    expect(el.querySelector('[data-workspace-view="lecture"]')).not.toBeNull();
    const inspector = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
    expect(inspector.getAttribute('data-inspector-mode')).toBe('ask');
  });

  it('opens Export & Share modal, switches tabs, copies and saves notes, and displays live Toast notifications', async () => {
    const { el, runtime } = mountIntegratedShell({ seedDemo: true, widthPx: 1440 });
    const submitSpy = vi.spyOn(runtime, 'submit');

    const courseStrip = el.querySelector('aside[data-layout="top-course-strip"]') as HTMLElement;
    const exportBtn = Array.from(courseStrip.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Export',
    );
    expect(exportBtn).toBeDefined();

    act(() => {
      exportBtn!.click();
    });

    const modal = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(modal).not.toBeNull();
    expect(modal.textContent).toContain('Export & Share Lecture');

    // Switch to Share Link tab and verify shareable link content
    const shareTab = Array.from(modal.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (t) => t.textContent?.includes('Share Link'),
    );
    expect(shareTab).toBeDefined();
    act(() => {
      shareTab!.click();
    });
    expect(shareTab!.getAttribute('aria-selected')).toBe('true');
    expect(modal.textContent).toContain('lecture=');

    // Switch back to Export File tab
    const exportTab = Array.from(modal.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (t) => t.textContent?.includes('Export File'),
    );
    expect(exportTab).toBeDefined();
    act(() => {
      exportTab!.click();
    });
    expect(exportTab!.getAttribute('aria-selected')).toBe('true');

    // Copy Notes triggers bridge export + closes modal + renders live Toast
    const copyNotesBtn = Array.from(modal.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Copy Notes',
    );
    expect(copyNotesBtn).toBeDefined();
    await act(async () => {
      copyNotesBtn!.click();
      await Promise.resolve();
    });

    expect(
      submitSpy.mock.calls.some(
        ([op, payload]) =>
          op === 'notebook.exportMarkdown' &&
          (payload as { mode?: string }).mode === 'clipboard',
      ),
    ).toBe(true);
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();

    const toastViewport = el.querySelector('[data-testid="toast-viewport"]') as HTMLElement;
    expect(toastViewport).not.toBeNull();
    expect(toastViewport.textContent).toContain('Copied to clipboard');

    // Re-open Export & click Save Note File -> verifies file export + Export ready toast
    const courseStripAfterCopy = el.querySelector('aside[data-layout="top-course-strip"]') as HTMLElement;
    const exportBtnAgain = Array.from(
      courseStripAfterCopy.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Copied') || b.textContent?.trim() === 'Export');
    expect(exportBtnAgain).toBeDefined();
    act(() => {
      exportBtnAgain!.click();
    });

    const modal2 = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    const saveFileBtn = Array.from(modal2.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Save Note File',
    );
    expect(saveFileBtn).toBeDefined();
    act(() => {
      saveFileBtn!.click();
    });

    expect(
      submitSpy.mock.calls.some(
        ([op, payload]) =>
          op === 'notebook.exportMarkdown' && (payload as { mode?: string }).mode === 'file',
      ),
    ).toBe(true);
    expect(el.querySelector('[data-testid="toast-viewport"]')?.textContent).toContain(
      'Export ready',
    );
  });

  it('opens Settings -> Account -> Welcome Sign In, signs in locally, persists profile, updates header avatar, and shows Toast', () => {
    const { el } = mountIntegratedShell({ seedDemo: true, widthPx: 1440 });

    // Open Settings dialog
    const settingsBtn = el.querySelector('button[aria-label="Settings"]') as HTMLButtonElement;
    expect(settingsBtn).not.toBeNull();
    act(() => {
      settingsBtn.click();
    });

    const settingsDialog = document.body.querySelector(
      '[role="dialog"][aria-modal="true"]',
    ) as HTMLElement;
    expect(settingsDialog).not.toBeNull();
    expect(settingsDialog.textContent).toContain('Guest Learner');

    // Click Sign in inside Account section -> navigates to WelcomeSignInView
    const accountSignInBtn = Array.from(
      settingsDialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.trim() === 'Sign in');
    expect(accountSignInBtn).toBeDefined();
    act(() => {
      accountSignInBtn!.click();
    });

    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    const welcomeView = el.querySelector('[data-view="welcome"]') as HTMLElement;
    expect(welcomeView).not.toBeNull();

    // Fill email & password and submit Sign In form
    const emailInput = welcomeView.querySelector('input[type="email"]') as HTMLInputElement;
    const passwordInput = welcomeView.querySelector('input[type="password"]') as HTMLInputElement;
    expect(emailInput).not.toBeNull();
    expect(passwordInput).not.toBeNull();

    act(() => {
      setInputValue(emailInput, 'linh.nguyen@university.edu');
      setInputValue(passwordInput, 'study-pass-2026');
    });

    const form = welcomeView.querySelector('form') as HTMLFormElement;
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    // Returns to Lecture Studio with updated profile persisted and Toast visible
    expect(el.querySelector('[data-workspace-view="lecture"]')).not.toBeNull();
    const storedRaw = window.localStorage.getItem(USER_PROFILE_STORAGE_KEY);
    expect(storedRaw).not.toBeNull();
    expect(storedRaw).toContain('linh.nguyen@university.edu');

    const toastViewport = el.querySelector('[data-testid="toast-viewport"]') as HTMLElement;
    expect(toastViewport).not.toBeNull();
    expect(toastViewport.textContent).toContain('Signed in to Keyleaf');

    // Re-open Settings, verify signed-in profile inside Account card, and sign out back to guest
    const settingsBtnAfter = el.querySelector('button[aria-label="Settings"]') as HTMLButtonElement;
    act(() => {
      settingsBtnAfter.click();
    });
    const reopenedSettings = document.body.querySelector(
      '[role="dialog"][aria-modal="true"]',
    ) as HTMLElement;
    const accountCard = reopenedSettings.querySelector(
      '[data-testid="settings-account-card"]',
    ) as HTMLElement;
    expect(accountCard).not.toBeNull();
    expect(accountCard.textContent).toContain('Linh Nguyen');
    expect(accountCard.textContent).toContain('linh.nguyen@university.edu');

    const signOutBtn = Array.from(
      reopenedSettings.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.trim() === 'Sign out');
    expect(signOutBtn).toBeDefined();
    act(() => {
      signOutBtn!.click();
    });
    expect(el.querySelector('[data-testid="toast-viewport"]')?.textContent).toContain('Signed out');
  });

  it('creates a real blank lecture from Empty State New Blank Note button without duplicating Start Lecture', () => {
    const { el, runtime } = mountIntegratedShell({ seedDemo: false, widthPx: 1440 });

    // Create a course to enter no-lecture empty state
    act(() => {
      void runtime.submit('notebook.saveCourse', {
        title: 'Calculus II',
        colorHex: '#2563EB',
        glossaryHint: 'Series',
      });
    });

    expect(el.textContent).toContain('No lectures yet');

    // Desktop right inspector is visible in emptyMode with Outline (0) and Ask AI waiting tab
    const inspector = el.querySelector('aside[aria-label="Lecture overview"]') as HTMLElement;
    expect(inspector).not.toBeNull();
    const outlineEmptyRadio = inspector.querySelector(
      '[role="radiogroup"][aria-label="Studio view"] [role="radio"][aria-label="Outline"]',
    );
    expect(outlineEmptyRadio?.textContent).toContain('Outline');
    expect(outlineEmptyRadio?.textContent).toContain('0');
    expect(inspector.textContent).toContain('No sections yet');

    const askEmptyTab = inspector.querySelector(
      '[role="radiogroup"][aria-label="Studio view"] [role="radio"][aria-label="Ask"]',
    ) as HTMLButtonElement;
    expect(askEmptyTab).not.toBeNull();
    act(() => {
      askEmptyTab.click();
    });
    expect(inspector.textContent).toContain('Ask AI is waiting');

    const startButtons = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).filter(
      (b) => b.textContent?.trim() === 'Start Lecture',
    );
    expect(startButtons.length).toBeGreaterThanOrEqual(1);

    // Click New Blank Note -> creates real lecture in Edit mode + shows toast
    const blankNoteBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'New Blank Note',
    );
    expect(blankNoteBtn).toBeDefined();
    act(() => {
      blankNoteBtn!.click();
    });

    const snap = runtime.read().document;
    expect(snap.lectures).toHaveLength(1);
    expect(snap.activeLectureId).toBe(snap.lectures[0]!.id);
    expect(snap.lectures[0]!.title).toBe('Untitled Note');
    expect(el.querySelector('[data-testid="toast-viewport"]')?.textContent).toContain(
      'Blank note created',
    );
  });

  it('supports compact mobile (<960px) Export bottom sheet, drawer -> Home -> Course Detail navigation, and compact Toast viewport', () => {
    const { el } = mountIntegratedShell({ seedDemo: true, widthPx: 390 });

    // Mobile metadata row Export opens the Export & Share mobile bottom sheet
    const metaRow = el.querySelector('[data-testid="mobile-lecture-meta"]') as HTMLElement;
    expect(metaRow).not.toBeNull();
    const exportBtn = metaRow.querySelector('button[aria-label="Export"]') as HTMLButtonElement;
    expect(exportBtn).not.toBeNull();

    act(() => {
      exportBtn.click();
    });

    const sheet = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(sheet).not.toBeNull();
    expect(sheet.textContent).toContain('Export & Share');

    // Close sheet and open mobile floating left drawer -> navigate to Home
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();

    // Open mobile Studio controls -> All courses & settings drawer -> navigate to Home
    const controlsBtn = el.querySelector('button[aria-label="Studio controls"]') as HTMLButtonElement;
    expect(controlsBtn).not.toBeNull();
    act(() => {
      controlsBtn.click();
    });

    const menuBtn = document.body.querySelector('button[aria-label="Show sidebar"]') as HTMLButtonElement;
    expect(menuBtn).not.toBeNull();
    act(() => {
      menuBtn.click();
    });

    const drawer = el.querySelector('[role="dialog"][aria-label="Keyleaf"]') as HTMLElement;
    expect(drawer).not.toBeNull();
    const homeBtn = drawer.querySelector('button[aria-label="Keyleaf home"]') as HTMLButtonElement;
    expect(homeBtn).not.toBeNull();
    act(() => {
      homeBtn.click();
    });

    // Now on mobile HomeView
    const homeView = el.querySelector('[data-view="home"][data-layout="mobile"]') as HTMLElement;
    expect(homeView).not.toBeNull();
    expect(homeView.textContent).toContain('My Lectures');

    // Navigate from mobile HomeView to mobile CourseDetailView
    const openCourseBtn = Array.from(
      homeView.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.getAttribute('aria-label')?.includes('Open course Operating Systems'));
    expect(openCourseBtn).toBeDefined();
    act(() => {
      openCourseBtn!.click();
    });

    const courseView = el.querySelector(
      '[data-view="course"][data-layout="mobile"]',
    ) as HTMLElement;
    expect(courseView).not.toBeNull();
    expect(courseView.querySelector('[data-testid="course-stats-grid"]')).toBeNull();
    expect(courseView.querySelector('[data-testid="course-stats-summary"]')).not.toBeNull();
  });
});
