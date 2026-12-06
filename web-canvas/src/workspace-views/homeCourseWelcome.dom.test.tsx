// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Course, Lecture } from '../bridge-client/types';
import { ToastProvider, ToastViewport } from '../ui-primitives';
import { CourseDetailView } from './CourseDetailView';
import { HomeView } from './HomeView';
import { GUEST_USER_PROFILE, type UserProfile } from './useWorkspaceStorage';
import { WelcomeSignInView } from './WelcomeSignInView';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function mount(element: React.ReactElement): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <ToastProvider>
        {element}
        <ToastViewport isCompact={false} />
      </ToastProvider>,
    );
  });
  return container;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

afterEach(() => {
  vi.restoreAllMocks();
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
  document.body.innerHTML = '';
});

const SAMPLE_COURSES: readonly Course[] = [
  {
    id: 'course_dsa',
    title: 'Data Structures & Algorithms',
    colorHex: '#2563EB',
    glossaryHint: 'AVL rotations, Dijkstra shortest paths, and dynamic programming.',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_010_000_000,
  },
  {
    id: 'course_os',
    title: 'Operating Systems',
    colorHex: '#10B981',
    glossaryHint: 'Virtual memory, page tables, and scheduler fairness.',
    createdAt: 1_700_001_000_000,
    updatedAt: 1_700_011_000_000,
  },
];

const SAMPLE_LECTURES: readonly Lecture[] = [
  {
    id: 'lec_avl',
    courseId: 'course_dsa',
    title: 'Balanced Search Trees',
    startedAt: Date.now() - 2 * 3_600_000,
    endedAt: Date.now() - 3_600_000,
    durationMs: 2_538_000,
    audioPath: 'lec_avl.ogg',
    status: 'COMPLETED',
  },
  {
    id: 'lec_dp',
    courseId: 'course_dsa',
    title: 'Dynamic Programming Outline',
    startedAt: Date.now() - 26 * 3_600_000,
    endedAt: Date.now() - 25 * 3_600_000,
    durationMs: 0,
    audioPath: '',
    status: 'COMPLETED',
  },
  {
    id: 'lec_vm',
    courseId: 'course_os',
    title: 'Virtual Memory & Page Tables',
    startedAt: Date.now() - 50 * 3_600_000,
    endedAt: Date.now() - 49 * 3_600_000,
    durationMs: 3_070_000,
    audioPath: 'lec_vm.ogg',
    status: 'COMPLETED',
  },
];

const SIGNED_IN_PROFILE: UserProfile = {
  name: 'Minh Tran',
  email: 'minh.tran@university.edu',
  initials: 'MT',
  plan: 'Academic',
  provider: 'email',
  signedInAt: 1_700_100_000_000,
};

describe('HomeView (PC & Mobile)', () => {
  it('renders courses with real lecture counts, filters by course/star/search, stars lectures, triggers Ctrl+K, Ask AI, and imports audio', () => {
    const onSelectLecture = vi.fn();
    const onOpenCourseDetail = vi.fn();
    const onNewCourse = vi.fn();
    const onStartNewLecture = vi.fn();
    const onImportAudioFile = vi.fn();
    const onToggleStarred = vi.fn();
    const onOpenGlobalSearch = vi.fn();
    const onToggleTheme = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenAccount = vi.fn();
    const onNewBlankNote = vi.fn();
    const onAskAiPrompt = vi.fn();

    const el = mount(
      <HomeView
        isCompact={false}
        theme="light"
        courses={SAMPLE_COURSES}
        lectures={SAMPLE_LECTURES}
        activeCourseId="course_dsa"
        starredLectureIds={new Set(['lec_avl'])}
        userProfile={SIGNED_IN_PROFILE}
        onSelectLecture={onSelectLecture}
        onOpenCourseDetail={onOpenCourseDetail}
        onNewCourse={onNewCourse}
        onStartNewLecture={onStartNewLecture}
        onImportAudioFile={onImportAudioFile}
        onToggleStarred={onToggleStarred}
        onOpenGlobalSearch={onOpenGlobalSearch}
        onToggleTheme={onToggleTheme}
        onOpenSettings={onOpenSettings}
        onOpenAccount={onOpenAccount}
        onNewBlankNote={onNewBlankNote}
        onAskAiPrompt={onAskAiPrompt}
      />,
    );

    // Renders header and all 3 lectures
    expect(el.querySelector('h1')?.textContent).toBe('My Lectures');
    expect(el.querySelectorAll('[data-lecture-card]')).toHaveLength(3);
    expect(el.querySelector('[data-testid="home-visible-count"]')?.textContent).toBe(
      'Showing 3 lectures',
    );

    // Filter by course pill and verify course counts
    const dsaTab = el.querySelector('[data-course-filter="course_dsa"]') as HTMLButtonElement;
    expect(dsaTab.getAttribute('role')).toBe('tab');
    expect(dsaTab.textContent).toContain('Data Structures & Algorithms');
    expect(dsaTab.textContent).toContain('2');

    act(() => {
      dsaTab.click();
    });
    expect(el.querySelectorAll('[data-lecture-card]')).toHaveLength(2);

    // Clicking "Open Data Structures & Algorithms" opens course detail
    const openCourseBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open Data Structures & Algorithms'),
    ) as HTMLButtonElement;
    expect(openCourseBtn).toBeDefined();
    act(() => {
      openCourseBtn.click();
    });
    expect(onOpenCourseDetail).toHaveBeenCalledWith('course_dsa');

    // Filter by Starred
    const starredTab = Array.from(el.querySelectorAll('[role="tab"]')).find((b) =>
      b.textContent?.includes('Starred'),
    ) as HTMLButtonElement;
    act(() => {
      starredTab.click();
    });
    expect(el.querySelectorAll('[data-lecture-card]')).toHaveLength(1);
    expect(el.querySelector('[data-lecture-card="lec_avl"]')).not.toBeNull();

    // Switch back to All Courses and test live search
    const allTab = el.querySelector('[role="tab"]') as HTMLButtonElement;
    act(() => {
      allTab.click();
    });
    const searchInput = el.querySelector('#home-search-input') as HTMLInputElement;
    act(() => {
      setInputValue(searchInput, 'Virtual');
    });
    expect(el.querySelectorAll('[data-lecture-card]')).toHaveLength(1);
    expect(el.querySelector('[data-lecture-card="lec_vm"]')).not.toBeNull();

    // Clear search and test Ctrl+K global search shortcut
    const clearSearchBtn = el.querySelector(
      'button[aria-label="Clear lecture filter"]',
    ) as HTMLButtonElement;
    act(() => {
      clearSearchBtn.click();
    });
    expect(el.querySelectorAll('[data-lecture-card]')).toHaveLength(3);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    });
    expect(onOpenGlobalSearch).toHaveBeenCalledTimes(1);

    // Star toggle on a lecture card
    const starBtn = el.querySelector(
      'button[aria-label="Star Virtual Memory & Page Tables"]',
    ) as HTMLButtonElement;
    expect(starBtn.getAttribute('aria-pressed')).toBe('false');
    act(() => {
      starBtn.click();
    });
    expect(onToggleStarred).toHaveBeenCalledWith('lec_vm');

    // Clicking lecture body opens Lecture Studio
    const openLectureBtn = Array.from(
      el.querySelectorAll('[data-lecture-card="lec_avl"] button'),
    ).find((b) => b.textContent?.includes('Balanced Search Trees')) as HTMLButtonElement;
    act(() => {
      openLectureBtn.click();
    });
    expect(onSelectLecture).toHaveBeenCalledWith('lec_avl');

    // Clicking course badge inside card opens Course Detail
    const cardCourseBtn = el.querySelector(
      'button[aria-label="Open course Operating Systems"]',
    ) as HTMLButtonElement;
    act(() => {
      cardCourseBtn.click();
    });
    expect(onOpenCourseDetail).toHaveBeenCalledWith('course_os');

    // New Lecture, New Blank Note, New Course triggers
    const newLectureBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'New Lecture',
    ) as HTMLButtonElement;
    act(() => {
      newLectureBtn.click();
    });
    expect(onStartNewLecture).toHaveBeenCalledWith('course_dsa');

    const newBlankBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'New Blank Note',
    ) as HTMLButtonElement;
    act(() => {
      newBlankBtn.click();
    });
    expect(onNewBlankNote).toHaveBeenCalledWith('course_dsa');

    const newCourseBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'New Course',
    ) as HTMLButtonElement;
    act(() => {
      newCourseBtn.click();
    });
    expect(onNewCourse).toHaveBeenCalledTimes(1);

    // Import Audio file picker wiring
    const fileInput = el.querySelector(
      '[data-testid="home-import-audio-input"]',
    ) as HTMLInputElement;
    expect(fileInput.style.display).toBe('none');
    const audioFile = new File([new Uint8Array([1, 2, 3])], 'week5-seminar.wav', {
      type: 'audio/wav',
    });
    Object.defineProperty(fileInput, 'files', {
      value: [audioFile],
      configurable: true,
    });
    act(() => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onImportAudioFile).toHaveBeenCalledWith('course_dsa', audioFile);

    // Ask AI prompt bar submission
    const askInput = el.querySelector('#home-ask-ai-input') as HTMLInputElement;
    act(() => {
      setInputValue(askInput, 'Summarize AVL rotations');
    });
    const askForm = askInput.closest('form') as HTMLFormElement;
    act(() => {
      askForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onAskAiPrompt).toHaveBeenCalledWith('Summarize AVL rotations');

    // Account, Theme, Settings buttons
    act(() => {
      (el.querySelector('button[aria-label="Account: Minh Tran"]') as HTMLButtonElement).click();
      (el.querySelector('button[aria-label="Switch to dark mode"]') as HTMLButtonElement).click();
      (el.querySelector('button[aria-label="Settings"]') as HTMLButtonElement).click();
    });
    expect(onOpenAccount).toHaveBeenCalledTimes(1);
    expect(onToggleTheme).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('renders mobile minimalist feed and floating 2-button dock with >=44px controls', () => {
    const onStartNewLecture = vi.fn();

    const el = mount(
      <HomeView
        isCompact={true}
        theme="dark"
        courses={SAMPLE_COURSES}
        lectures={SAMPLE_LECTURES}
        activeCourseId="course_os"
        starredLectureIds={new Set()}
        userProfile={GUEST_USER_PROFILE}
        onSelectLecture={vi.fn()}
        onOpenCourseDetail={vi.fn()}
        onNewCourse={vi.fn()}
        onStartNewLecture={onStartNewLecture}
        onImportAudioFile={vi.fn()}
        onToggleStarred={vi.fn()}
        onOpenGlobalSearch={vi.fn()}
        onToggleTheme={vi.fn()}
        onOpenSettings={vi.fn()}
        onOpenAccount={vi.fn()}
      />,
    );

    const dock = el.querySelector('nav[aria-label="Home quick actions"]');
    expect(dock).not.toBeNull();
    const dockButtons = Array.from(dock!.querySelectorAll('button'));
    expect(dockButtons).toHaveLength(2);
    expect(dockButtons[0]?.textContent).toContain('Import');
    expect(dockButtons[1]?.textContent).toContain('New Lecture');

    for (const btn of dockButtons) {
      expect(btn.className).toContain('min-h-[44px]');
    }

    act(() => {
      dockButtons[1]!.click();
    });
    expect(onStartNewLecture).toHaveBeenCalledWith('course_os');
  });
});

describe('CourseDetailView (PC & Mobile)', () => {
  it('displays real stats, filters, sorts via custom combobox (zero native select), and confirms deletes inline', () => {
    const onBackHome = vi.fn();
    const onSelectLecture = vi.fn();
    const onStartNewLecture = vi.fn();
    const onAskAiForCourse = vi.fn();
    const onEditCourse = vi.fn();
    const onDeleteCourse = vi.fn();
    const onDeleteLecture = vi.fn();
    const onToggleStarred = vi.fn();
    const onOpenExportForCourse = vi.fn();
    const onToggleTheme = vi.fn();
    const onOpenSettings = vi.fn();

    const el = mount(
      <CourseDetailView
        isCompact={false}
        theme="light"
        course={SAMPLE_COURSES[0]!}
        lectures={SAMPLE_LECTURES}
        starredLectureIds={new Set(['lec_avl'])}
        supportsLectureQa={true}
        onBackHome={onBackHome}
        onSelectLecture={onSelectLecture}
        onStartNewLecture={onStartNewLecture}
        onAskAiForCourse={onAskAiForCourse}
        onEditCourse={onEditCourse}
        onDeleteCourse={onDeleteCourse}
        onDeleteLecture={onDeleteLecture}
        onToggleStarred={onToggleStarred}
        onOpenExportForCourse={onOpenExportForCourse}
        onToggleTheme={onToggleTheme}
        onOpenSettings={onOpenSettings}
      />,
    );

    // Zero native <select>
    expect(el.querySelector('select')).toBeNull();

    // Real course stats (2 lectures in course_dsa: 1 with audio, 1 text note)
    const statsSummary = el.querySelector('[data-testid="course-stats-summary"]')?.textContent ?? '';
    expect(statsSummary).toContain('2 lectures');
    expect(statsSummary).toContain('1 with audio');
    expect(statsSummary).toContain('1 note');

    // Filter chips: All (2), Recorded (1), With Audio (1), Starred (1)
    expect(el.querySelectorAll('[data-course-lecture]')).toHaveLength(2);
    const audioChip = el.querySelector('[data-filter-chip="audio"]') as HTMLButtonElement;
    expect(audioChip.textContent).toContain('With Audio');
    expect(audioChip.textContent).toContain('(1)');

    act(() => {
      audioChip.click();
    });
    expect(audioChip.getAttribute('aria-pressed')).toBe('true');
    expect(el.querySelectorAll('[data-course-lecture]')).toHaveLength(1);
    expect(el.querySelector('[data-course-lecture="lec_avl"]')).not.toBeNull();

    // Reset back to All and test CustomSelect sorting
    act(() => {
      (el.querySelector('[data-filter-chip="all"]') as HTMLButtonElement).click();
    });
    const sortCombobox = el.querySelector('#course-sort-select') as HTMLButtonElement;
    expect(sortCombobox.getAttribute('role')).toBe('combobox');
    act(() => {
      sortCombobox.click();
    });
    const oldestOption = Array.from(document.querySelectorAll('[role="option"]')).find((opt) =>
      opt.textContent?.includes('Oldest first'),
    ) as HTMLButtonElement;
    expect(oldestOption).toBeDefined();
    act(() => {
      oldestOption.click();
    });
    const orderedIds = Array.from(el.querySelectorAll('[data-course-lecture]')).map((n) =>
      n.getAttribute('data-course-lecture'),
    );
    expect(orderedIds).toEqual(['lec_dp', 'lec_avl']);

    // Inline search within course
    const searchInput = el.querySelector('#course-filter-input') as HTMLInputElement;
    act(() => {
      setInputValue(searchInput, 'Dynamic');
    });
    expect(el.querySelectorAll('[data-course-lecture]')).toHaveLength(1);
    expect(el.querySelector('[data-course-lecture="lec_dp"]')).not.toBeNull();

    act(() => {
      (el.querySelector('button[aria-label="Clear course search"]') as HTMLButtonElement).click();
    });
    expect(el.querySelectorAll('[data-course-lecture]')).toHaveLength(2);

    // Ask AI & New Lecture & Back Home
    const askAiBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Ask AI'),
    ) as HTMLButtonElement;
    act(() => {
      askAiBtn.click();
    });
    expect(onAskAiForCourse).toHaveBeenCalledWith('course_dsa');

    const newLectureBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'New Lecture',
    ) as HTMLButtonElement;
    act(() => {
      newLectureBtn.click();
    });
    expect(onStartNewLecture).toHaveBeenCalledWith('course_dsa');

    act(() => {
      (el.querySelector('button[aria-label="Back to Home"]') as HTMLButtonElement).click();
    });
    expect(onBackHome).toHaveBeenCalledTimes(1);

    // Star toggle and lecture delete confirmation dialog
    act(() => {
      (el.querySelector('button[aria-label="Star Dynamic Programming Outline"]') as HTMLButtonElement).click();
    });
    expect(onToggleStarred).toHaveBeenCalledWith('lec_dp');

    act(() => {
      (el.querySelector('button[aria-label="Delete Dynamic Programming Outline"]') as HTMLButtonElement).click();
    });
    const lectureDialog = document.querySelector('[role="alertdialog"]');
    expect(lectureDialog).not.toBeNull();
    expect(lectureDialog?.textContent).toContain('Delete this lecture?');
    const confirmDeleteLecBtn = Array.from(lectureDialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete Lecture',
    ) as HTMLButtonElement;
    act(() => {
      confirmDeleteLecBtn.click();
    });
    expect(onDeleteLecture).toHaveBeenCalledWith(SAMPLE_LECTURES[1]);

    // Course actions menu -> Rename Course & Delete Course confirmation dialog
    const menuBtn = el.querySelector(
      'button[aria-label="Course actions for Data Structures & Algorithms"]',
    ) as HTMLButtonElement;
    act(() => {
      menuBtn.click();
    });
    const renameBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Rename Course',
    ) as HTMLButtonElement;
    act(() => {
      renameBtn.click();
    });
    expect(onEditCourse).toHaveBeenCalledWith(SAMPLE_COURSES[0]);

    act(() => {
      menuBtn.click();
    });
    const deleteCourseBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete Course',
    ) as HTMLButtonElement;
    act(() => {
      deleteCourseBtn.click();
    });
    const courseDialog = document.querySelector('[role="alertdialog"]');
    expect(courseDialog).not.toBeNull();
    expect(courseDialog?.textContent).toContain('Delete this course?');
    const confirmDeleteCourseBtn = Array.from(courseDialog!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Delete Course',
    ) as HTMLButtonElement;
    act(() => {
      confirmDeleteCourseBtn.click();
    });
    expect(onDeleteCourse).toHaveBeenCalledWith(SAMPLE_COURSES[0]);
  });

  it('renders mobile contextual bar, 3-stat overview card, export trigger, and bottom dock', () => {
    const onBackHome = vi.fn();
    const onStartNewLecture = vi.fn();
    const onOpenExportForCourse = vi.fn();

    const el = mount(
      <CourseDetailView
        isCompact={true}
        theme="dark"
        course={SAMPLE_COURSES[0]!}
        lectures={SAMPLE_LECTURES}
        starredLectureIds={new Set(['lec_avl'])}
        supportsLectureQa={true}
        onBackHome={onBackHome}
        onSelectLecture={vi.fn()}
        onStartNewLecture={onStartNewLecture}
        onAskAiForCourse={vi.fn()}
        onEditCourse={vi.fn()}
        onDeleteCourse={vi.fn()}
        onDeleteLecture={vi.fn()}
        onToggleStarred={vi.fn()}
        onOpenExportForCourse={onOpenExportForCourse}
        onToggleTheme={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const statsGrid = el.querySelector('[data-testid="course-stats-grid"]');
    expect(statsGrid).not.toBeNull();
    expect(statsGrid?.textContent).toContain('Lectures');
    expect(statsGrid?.textContent).toContain('With Audio');
    expect(statsGrid?.textContent).toContain('Notes');

    const exportBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Export',
    ) as HTMLButtonElement;
    act(() => {
      exportBtn.click();
    });
    expect(onOpenExportForCourse).toHaveBeenCalledWith('course_dsa');

    const dock = el.querySelector('nav[aria-label="Course quick navigation"]');
    expect(dock).not.toBeNull();
    const homeDockBtn = Array.from(dock!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Home'),
    ) as HTMLButtonElement;
    const recordDockBtn = Array.from(dock!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Record'),
    ) as HTMLButtonElement;
    act(() => {
      homeDockBtn.click();
      recordDockBtn.click();
    });
    expect(onBackHome).toHaveBeenCalledTimes(1);
    expect(onStartNewLecture).toHaveBeenCalledWith('course_dsa');
  });
});

describe('WelcomeSignInView (PC Split-Screen & Mobile Vertical)', () => {
  it('validates email/password, toggles sign-in/create-account modes, handles SSO quick sign-in + toast, and supports guest entry', () => {
    const onCompleteAuth = vi.fn();
    const onContinueGuest = vi.fn();
    const onToggleTheme = vi.fn();

    const el = mount(
      <WelcomeSignInView
        isCompact={false}
        theme="light"
        currentProfile={GUEST_USER_PROFILE}
        onCompleteAuth={onCompleteAuth}
        onContinueGuest={onContinueGuest}
        onToggleTheme={onToggleTheme}
      />,
    );

    // Hero elements on PC split-screen
    expect(el.querySelector('[data-brand-logo="keyleaf"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="fluid-droplet-orb"]')).not.toBeNull();
    expect(el.querySelector('h1')?.textContent).toContain('Turn every lecture');

    // Mode tabs exist with proper ARIA roles
    const tabs = Array.from(el.querySelectorAll('[role="tab"]')) as HTMLButtonElement[];
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false');

    // Inline validation on invalid email
    const form = el.querySelector('form') as HTMLFormElement;
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('valid email');
    expect(onCompleteAuth).not.toHaveBeenCalled();

    // Switch to Create account mode, fill name + email + short password -> password validation
    act(() => {
      tabs[1]!.click();
    });
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');

    const nameInput = el.querySelector('#welcome-name-input') as HTMLInputElement;
    const emailInput = el.querySelector('#welcome-email-input') as HTMLInputElement;
    const passInput = el.querySelector('#welcome-password-input') as HTMLInputElement;

    act(() => {
      setInputValue(nameInput, 'Lan Pham');
      setInputValue(emailInput, 'lan.pham@university.edu');
      setInputValue(passInput, '123');
    });
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('at least 6 characters');

    // Toggle password visibility
    const togglePassBtn = el.querySelector('button[aria-label="Show password"]') as HTMLButtonElement;
    expect(passInput.type).toBe('password');
    act(() => {
      togglePassBtn.click();
    });
    expect(passInput.type).toBe('text');

    // Valid submit creates real local UserProfile and fires toast
    act(() => {
      setInputValue(passInput, 'study-pass-2026');
    });
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onCompleteAuth).toHaveBeenCalledTimes(1);
    const savedProfile = onCompleteAuth.mock.calls[0]![0] as UserProfile;
    expect(savedProfile.name).toBe('Lan Pham');
    expect(savedProfile.email).toBe('lan.pham@university.edu');
    expect(savedProfile.initials).toBe('LP');
    expect(savedProfile.provider).toBe('email');
    expect(savedProfile.plan).toBe('Academic');
    expect(document.querySelector('[data-toast-kind="success"]')?.textContent).toContain(
      'Account created',
    );

    // Quick sign-in with Google saves real local profile & fires toast
    const googleBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Google'),
    ) as HTMLButtonElement;
    act(() => {
      googleBtn.click();
    });
    expect(onCompleteAuth).toHaveBeenCalledTimes(2);
    const googleProfile = onCompleteAuth.mock.calls[1]![0] as UserProfile;
    expect(googleProfile.provider).toBe('google');
    expect(document.querySelector('[data-testid="toast-viewport"]')?.textContent).toContain(
      'Signed in with Google',
    );

    // Continue without an account (Guest Local Workspace)
    const guestBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Continue without an account'),
    ) as HTMLButtonElement;
    expect(guestBtn).toBeDefined();
    act(() => {
      guestBtn.click();
    });
    expect(onContinueGuest).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="toast-viewport"]')?.textContent).toContain(
      'Local workspace ready',
    );
  });

  it('renders mobile vertical onboarding layout with 16px touch inputs and theme toggle', () => {
    const onToggleTheme = vi.fn();

    const el = mount(
      <WelcomeSignInView
        isCompact={true}
        theme="dark"
        currentProfile={SIGNED_IN_PROFILE}
        onCompleteAuth={vi.fn()}
        onContinueGuest={vi.fn()}
        onToggleTheme={onToggleTheme}
      />,
    );

    expect(el.querySelector('[data-view="welcome"]')?.getAttribute('data-layout')).toBe('mobile');
    expect(el.querySelector('h1')?.textContent).toContain('Welcome back to Keyleaf');
    expect(el.textContent).toContain('Active profile:');
    expect(el.textContent).toContain('Minh Tran');

    const emailInput = el.querySelector('#welcome-email-input') as HTMLInputElement;
    expect(emailInput.className).toContain('text-[16px]');
    expect(emailInput.className).toContain('min-h-[44px]');

    act(() => {
      (el.querySelector('button[aria-label="Switch to light mode"]') as HTMLButtonElement).click();
    });
    expect(onToggleTheme).toHaveBeenCalledTimes(1);
  });
});
