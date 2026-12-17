// @vitest-environment happy-dom
import { act, createRef, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AudioStatusPayload,
  Course,
  Lecture,
  NoteBlock,
  PlaybackProgress,
} from '../bridge-client/types';
import { CustomDialog } from '../ui-primitives';
import { AudioPlayerBar } from './AudioPlayerBar';
import { CourseSidebar } from './CourseSidebar';
import { DesktopStudioRail } from './DesktopStudioRail';
import { EmptyWorkspaceState } from './EmptyWorkspaceState';
import { LectureAssistantPanel } from './LectureAssistantPanel';
import { LectureHeader } from './LectureHeader';
import { MobileFloatingDock } from './MobileFloatingDock';
import { MobileStudioControlsSheet } from './MobileStudioControlsSheet';
import { MobileStudioRailSheet } from './MobileStudioRailSheet';
import { quickMarkForShortcut } from './QuickMarkBar';
import { TopCourseStrip } from './TopCourseStrip';
import type { UserProfile } from './useWorkspaceStorage';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement | null = null;
let root: Root | null = null;

function mount(node: ReactElement): HTMLElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(node);
  });
  return host;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const SAMPLE_COURSES: Course[] = [
  {
    id: 'c_dsa',
    title: 'Data Structures & Algorithms',
    colorHex: '#2563EB',
    glossaryHint: 'AVL, Dijkstra',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  },
  {
    id: 'c_os',
    title: 'Operating Systems',
    colorHex: '#0F766E',
    glossaryHint: 'Virtual memory',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  },
];

const SAMPLE_LECTURE: Lecture = {
  id: 'lec_1',
  courseId: 'c_dsa',
  title: 'Balanced Search Trees',
  startedAt: 1_701_648_000_000,
  endedAt: 1_701_651_120_000,
  durationMs: 3_120_000,
  audioPath: 'local',
  status: 'COMPLETED',
};

const SAMPLE_BLOCKS: NoteBlock[] = [
  {
    id: 'b_h1',
    lectureId: 'lec_1',
    sortKey: 'a0',
    type: 'h1',
    contentMd: 'Balanced Search Trees',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 12_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1,
  },
  {
    id: 'b_h2',
    lectureId: 'lec_1',
    sortKey: 'a1',
    type: 'h2',
    contentMd: 'Rotation & Height Balance',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 42_000,
    audioEndMs: 68_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 2,
  },
];

const IDLE_AUDIO: AudioStatusPayload = {
  lectureId: null,
  captureState: 'IDLE',
  elapsedMs: 0,
  rmsDb: -60,
  pendingChunks: 0,
  isSilenced: false,
};

const IDLE_PLAYBACK: PlaybackProgress = {
  lectureId: null,
  positionMs: 0,
  durationMs: 0,
  isPlaying: false,
  speed: 1,
};

const ACADEMIC_PROFILE: UserProfile = {
  name: 'Alex Nguyen',
  email: 'alex.nguyen@edu.vn',
  initials: 'AN',
  plan: 'Academic',
  provider: 'email',
  signedInAt: 1_700_000_000_000,
};

describe('Stitch Studio Chrome, Empty State, and Responsive Controls', () => {
  it('EmptyWorkspaceState preserves exact headings, renders FluidDropletOrb, secondary actions, and wires PC R/N shortcuts', () => {
    const onStartLecture = vi.fn();
    const onNewBlankNote = vi.fn();
    const onImportAudio = vi.fn();
    const onOpenGlobalSearch = vi.fn();

    const el = mount(
      <EmptyWorkspaceState
        variant="no-lecture"
        theme="light"
        activeCourse={SAMPLE_COURSES[0]}
        isCompact={false}
        onStartLecture={onStartLecture}
        onNewBlankNote={onNewBlankNote}
        onImportAudio={onImportAudio}
        onOpenGlobalSearch={onOpenGlobalSearch}
      />,
    );

    expect(el.querySelector('h1')?.textContent).toBe('No lectures yet');
    expect(el.querySelector('[data-testid="fluid-droplet-orb"]')?.getAttribute('data-orb-size')).toBe('lg');
    expect(el.querySelector('[data-testid="empty-meta-bar"]')?.textContent).toContain(
      'Data Structures & Algorithms',
    );
    expect(el.textContent).toContain('Start Lecture');
    expect(el.textContent).toContain('New Blank Note');
    expect(el.querySelector('[data-testid="empty-shortcut-hints"]')?.textContent).toContain('Ctrl+K');

    // Keyboard shortcuts R and N trigger actions when not typing in an input
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
    });
    expect(onStartLecture).toHaveBeenCalledTimes(1);
    expect(onNewBlankNote).toHaveBeenCalledTimes(1);
    expect(onImportAudio).not.toHaveBeenCalled();
  });

  it('EmptyWorkspaceState preserves no-courses heading and wraps live visualizer in FluidDropletOrb when listening', () => {
    const elNoCourses = mount(
      <EmptyWorkspaceState
        variant="no-courses"
        isCompact={true}
        onNewCourse={vi.fn()}
      />,
    );
    expect(elNoCourses.querySelector('h1')?.textContent).toBe('Ready for your first lecture');
    expect(elNoCourses.textContent).toContain('Your notes and audio stay saved on this tablet.');
    expect(elNoCourses.querySelector('[data-testid="fluid-droplet-orb"]')?.getAttribute('data-orb-size')).toBe('md');

    act(() => {
      root!.render(
        <EmptyWorkspaceState
          variant="listening-empty"
          theme="dark"
          rmsDb={-18}
          isRecordingActive={true}
        />,
      );
    });
    expect(elNoCourses.textContent).toContain('Listening for speech...');
    expect(elNoCourses.querySelector('[data-testid="fluid-droplet-orb"] canvas[data-testid="fluid-sound-visualizer"]')).not.toBeNull();
  });

  it('TopCourseStrip renders interactive Home / Course / Lecture breadcrumb switchers with searchable 20-course popover, Export, and Ctrl+K search', () => {
    const onOpenHome = vi.fn();
    const onOpenCourseDetail = vi.fn();
    const onSelectCourse = vi.fn();
    const onSelectLecture = vi.fn();
    const onOpenGlobalSearch = vi.fn();
    const onOpenExport = vi.fn();
    const onOpenWelcome = vi.fn();
    const onNewCourse = vi.fn();

    const secondLecture: Lecture = {
      ...SAMPLE_LECTURE,
      id: 'lec_2',
      title: 'Shortest Path Algorithms',
      startedAt: SAMPLE_LECTURE.startedAt - 60_000,
    };

    const manyCourses: Course[] = [
      ...SAMPLE_COURSES,
      ...Array.from({ length: 18 }, (_, i) => ({
        id: `c_extra_${i + 1}`,
        title: `Elective Course ${i + 1}`,
        colorHex: '#475569',
        glossaryHint: '',
        createdAt: 1_700_000_000_000 + i,
        updatedAt: 1_700_000_000_000 + i,
      })),
    ];

    const el = mount(
      <TopCourseStrip
        courses={manyCourses}
        activeCourseId="c_dsa"
        lectures={[SAMPLE_LECTURE, secondLecture]}
        activeLectureId="lec_1"
        theme="light"
        searchQuery=""
        searchHits={[]}
        searchInputRef={createRef<HTMLInputElement>()}
        userProfile={ACADEMIC_PROFILE}
        onOpenHome={onOpenHome}
        onOpenCourseDetail={onOpenCourseDetail}
        onOpenGlobalSearch={onOpenGlobalSearch}
        onOpenExport={onOpenExport}
        onOpenWelcome={onOpenWelcome}
        onOpenSettings={vi.fn()}
        onToggleTheme={vi.fn()}
        onNewCourse={onNewCourse}
        onEditCourse={vi.fn()}
        onDeleteCourse={vi.fn()}
        onSelectCourse={onSelectCourse}
        onSelectLecture={onSelectLecture}
        onDeleteLecture={vi.fn()}
        onSearchChange={vi.fn()}
        onSelectSearchHit={vi.fn()}
      />,
    );

    // Clear Back to Home pill button
    const homeBtn = el.querySelector('button[aria-label="Keyleaf home"]') as HTMLButtonElement;
    expect(homeBtn.textContent).toContain('Home');
    act(() => homeBtn.click());
    expect(onOpenHome).toHaveBeenCalledTimes(1);

    // Does NOT flood top bar with 20 horizontal tabs
    expect(el.querySelectorAll('[data-course-tab="true"]')).toHaveLength(0);

    // Split Course breadcrumb: clicking course name navigates directly to Course Detail; chevron opens 20-course switcher
    const courseCrumb = el.querySelector('[data-testid="nav-crumb-course"]') as HTMLButtonElement;
    expect(courseCrumb).not.toBeNull();
    expect(courseCrumb.textContent).toContain('Data Structures & Algorithms');
    act(() => courseCrumb.click());
    expect(onOpenCourseDetail).toHaveBeenCalledWith('c_dsa');

    const courseSwitcher = el.querySelector('[data-testid="top-course-switcher"]') as HTMLButtonElement;
    expect(courseSwitcher).not.toBeNull();
    act(() => courseSwitcher.click());

    const courseDetailBtn = document.body.querySelector(
      '[data-testid="open-active-course-detail"]',
    ) as HTMLButtonElement;
    expect(courseDetailBtn).not.toBeNull();
    act(() => courseDetailBtn.click());
    expect(onOpenCourseDetail).toHaveBeenCalledTimes(2);

    // Re-open Course switcher -> filter 20 courses -> select Operating Systems
    act(() => courseSwitcher.click());
    const courseFilter = document.body.querySelector(
      '[data-testid="top-course-filter"]',
    ) as HTMLInputElement;
    expect(courseFilter).not.toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(courseFilter, 'Operating');
      courseFilter.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.querySelectorAll('[data-course-option]')).toHaveLength(1);
    act(() => {
      (document.body.querySelector('[data-course-option="c_os"]') as HTMLButtonElement).click();
    });
    expect(onSelectCourse).toHaveBeenCalledWith('c_os');

    // Lecture breadcrumb switcher lists lectures in active course and switches cleanly
    const lectureSwitcher = el.querySelector('[data-testid="top-lecture-switcher"]') as HTMLButtonElement;
    expect(lectureSwitcher.textContent).toContain('Balanced Search Trees');
    act(() => lectureSwitcher.click());
    expect(document.body.querySelectorAll('[data-lecture-option]')).toHaveLength(2);
    act(() => {
      (document.body.querySelector('[data-lecture-option="lec_2"]') as HTMLButtonElement).click();
    });
    expect(onSelectLecture).toHaveBeenCalledWith('lec_2');

    const globalSearchBtn = el.querySelector('button[aria-label="Open global search"]') as HTMLButtonElement;
    act(() => globalSearchBtn.click());
    expect(onOpenGlobalSearch).toHaveBeenCalledTimes(1);

    const exportBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Export',
    )!;
    act(() => exportBtn.click());
    expect(onOpenExport).toHaveBeenCalledTimes(1);

    // Stitch Studio TopCourseStrip omits top-right avatar pill (account lives in Settings & Mobile Drawer)
    expect(el.querySelector('[data-testid="top-account-trigger"]')).toBeNull();
    expect(onOpenWelcome).not.toHaveBeenCalled();
  });

  it('CourseSidebar compact drawer renders Home item, starred lecture indicator, and Account footer while preserving Keyleaf dialog', () => {
    const onClose = vi.fn();
    const onOpenHome = vi.fn();
    const onOpenAccount = vi.fn();

    const el = mount(
      <CourseSidebar
        open={true}
        isCompact={true}
        courses={SAMPLE_COURSES}
        activeCourseId="c_dsa"
        lectures={[SAMPLE_LECTURE]}
        activeLectureId="lec_1"
        blocks={SAMPLE_BLOCKS}
        theme="light"
        searchQuery=""
        searchHits={[]}
        searchInputRef={createRef<HTMLInputElement>()}
        userProfile={ACADEMIC_PROFILE}
        starredLectureIds={new Set(['lec_1'])}
        onClose={onClose}
        onOpenHome={onOpenHome}
        onOpenCourseDetail={vi.fn()}
        onOpenAccount={onOpenAccount}
        onOpenSettings={vi.fn()}
        onToggleTheme={vi.fn()}
        onNewCourse={vi.fn()}
        onEditCourse={vi.fn()}
        onDeleteCourse={vi.fn()}
        onSelectCourse={vi.fn()}
        onSelectLecture={vi.fn()}
        onDeleteLecture={vi.fn()}
        onSelectHeading={vi.fn()}
        onSearchChange={vi.fn()}
        onSelectSearchHit={vi.fn()}
      />,
    );

    const dialog = el.querySelector('[role="dialog"][aria-modal="true"][aria-label="Keyleaf"]');
    expect(dialog).not.toBeNull();
    expect(el.querySelector('#sidebar-search')).not.toBeNull();
    expect(el.querySelector('[data-testid="starred-indicator-lec_1"]')).not.toBeNull();

    const homeItem = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Home',
    )!;
    act(() => homeItem.click());
    expect(onOpenHome).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    const accountTrigger = el.querySelector('[data-testid="sidebar-account-trigger"]') as HTMLButtonElement;
    expect(accountTrigger.textContent).toContain('Alex Nguyen');
    expect(accountTrigger.textContent).toContain('Manage');
    act(() => accountTrigger.click());
    expect(onOpenAccount).toHaveBeenCalledTimes(1);
  });

  it('LectureHeader renders desktop doc-meta-bar with breadcrumb, Star toggle, Edit notes toggle, and mobile 3-item top bar with 2px progress', () => {
    const onOpenCourseDetail = vi.fn();
    const onToggleStarred = vi.fn();
    const onChangeEditorMode = vi.fn();

    const el = mount(
      <LectureHeader
        isCompact={false}
        isDesktop={true}
        theme="light"
        activeCourse={SAMPLE_COURSES[0]!}
        activeLecture={SAMPLE_LECTURE}
        audioStatus={{ ...IDLE_AUDIO, lectureId: 'lec_1', captureState: 'RECORDING' }}
        isOnline={true}
        editorMode="live"
        exportResult={null}
        scrollProgress={0.5}
        isStarred={true}
        onOpenSidebar={vi.fn()}
        onOpenCourseDetail={onOpenCourseDetail}
        onToggleStarred={onToggleStarred}
        onToggleTheme={vi.fn()}
        onStartLecture={vi.fn()}
        onPauseLecture={vi.fn()}
        onResumeLecture={vi.fn()}
        onRequestStopLecture={vi.fn()}
        onChangeEditorMode={onChangeEditorMode}
        onExport={vi.fn()}
        onClearExportResult={vi.fn()}
      />,
    );

    const crumb = el.querySelector('[data-testid="lecture-course-crumb"]') as HTMLButtonElement;
    act(() => crumb.click());
    expect(onOpenCourseDetail).toHaveBeenCalledWith('c_dsa');

    const starBtn = el.querySelector('button[aria-label="Remove star from lecture"]') as HTMLButtonElement;
    expect(starBtn.getAttribute('aria-pressed')).toBe('true');
    act(() => starBtn.click());
    expect(onToggleStarred).toHaveBeenCalledWith('lec_1');

    const editBtn = el.querySelector('[data-testid="edit-notes-toggle"]') as HTMLButtonElement;
    expect(editBtn.getAttribute('aria-label')).toBe('Edit notes');
    expect(editBtn.textContent).toContain('Edit notes');
    expect(editBtn.getAttribute('aria-pressed')).toBe('false');
    act(() => editBtn.click());
    expect(onChangeEditorMode).toHaveBeenCalledWith('edit');

    // Mobile mode renders minimalist 3-item top bar + 2px reading progress bar
    act(() => {
      root!.render(
        <LectureHeader
          isCompact={true}
          isDesktop={false}
          theme="light"
          activeCourse={SAMPLE_COURSES[0]!}
          activeLecture={SAMPLE_LECTURE}
          audioStatus={IDLE_AUDIO}
          isOnline={true}
          editorMode="live"
          exportResult={null}
          scrollProgress={0.5}
          isStarred={true}
          onOpenSidebar={vi.fn()}
          onOpenCourseDetail={onOpenCourseDetail}
          onToggleStarred={onToggleStarred}
          onToggleTheme={vi.fn()}
          onStartLecture={vi.fn()}
          onPauseLecture={vi.fn()}
          onResumeLecture={vi.fn()}
          onRequestStopLecture={vi.fn()}
          onChangeEditorMode={onChangeEditorMode}
          onExport={vi.fn()}
          onClearExportResult={vi.fn()}
        />,
      );
    });
    const progressBar = el.querySelector('.kl-read-progress') as HTMLElement;
    expect(progressBar.style.transform).toBe('scaleX(0.5)');
  });

  it('hides note editing controls when the active lecture cannot be edited', () => {
    const header = mount(
      <LectureHeader
        isCompact={false}
        theme="light"
        activeCourse={SAMPLE_COURSES[0]!}
        activeLecture={SAMPLE_LECTURE}
        canEditNotes={false}
        audioStatus={{ ...IDLE_AUDIO, lectureId: 'background-lecture', captureState: 'RECORDING' }}
        isOnline={true}
        editorMode="live"
        exportResult={null}
        onOpenSidebar={vi.fn()}
        onToggleTheme={vi.fn()}
        onStartLecture={vi.fn()}
        onPauseLecture={vi.fn()}
        onResumeLecture={vi.fn()}
        onRequestStopLecture={vi.fn()}
        onChangeEditorMode={vi.fn()}
        onExport={vi.fn()}
        onClearExportResult={vi.fn()}
      />,
    );

    expect(header.querySelector('[data-testid="edit-notes-toggle"]')).toBeNull();
    act(() => root!.unmount());
    host?.remove();
    root = null;
    host = null;

    mount(
      <MobileStudioControlsSheet
        open={true}
        theme="light"
        activeCourse={SAMPLE_COURSES[0]!}
        activeLecture={SAMPLE_LECTURE}
        isCapturing={true}
        canEditNotes={false}
        editorMode="live"
        onClose={vi.fn()}
        onChangeEditorMode={vi.fn()}
        onSetTheme={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(document.body.querySelector('[role="radiogroup"][aria-label="Note mode"]')).toBeNull();

    act(() => {
      root!.render(
        <MobileStudioControlsSheet
          open={true}
          theme="light"
          activeCourse={SAMPLE_COURSES[0]!}
          activeLecture={SAMPLE_LECTURE}
          isCapturing={true}
          canEditNotes={true}
          editorMode="live"
          onClose={vi.fn()}
          onChangeEditorMode={vi.fn()}
          onSetTheme={vi.fn()}
          onOpenSettings={vi.fn()}
        />,
      );
    });
    expect(document.body.querySelector('[role="radiogroup"][aria-label="Note mode"]')).not.toBeNull();
  });

  it('DesktopStudioRail wraps FluidSoundVisualizer inside FluidDropletOrb, supports externalTab & emptyMode, and auto-submits queuedQuestion', async () => {
    const onAskQuestion = vi.fn().mockResolvedValue([]);
    const onQueuedQuestionConsumed = vi.fn();
    const onExternalTabConsumed = vi.fn();

    const el = mount(
      <DesktopStudioRail
        theme="light"
        activeLecture={SAMPLE_LECTURE}
        activeCourse={SAMPLE_COURSES[0]}
        courseLectures={[SAMPLE_LECTURE]}
        blocks={SAMPLE_BLOCKS}
        audioStatus={IDLE_AUDIO}
        playback={IDLE_PLAYBACK}
        liveTranscript=""
        highlightedBlockId="b_h2"
        externalTab="ask"
        onExternalTabConsumed={onExternalTabConsumed}
        queuedQuestion={{ id: 7, text: 'Explain AVL height balance' }}
        onQueuedQuestionConsumed={onQueuedQuestionConsumed}
        onSelectHeading={vi.fn()}
        onAskQuestion={onAskQuestion}
        onClearQa={vi.fn()}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(
      el.querySelector('[data-testid="fluid-droplet-orb"] canvas[data-testid="fluid-sound-visualizer"]'),
    ).not.toBeNull();
    expect(onExternalTabConsumed).toHaveBeenCalledTimes(1);
    expect(el.querySelector('aside')?.getAttribute('data-inspector-mode')).toBe('ask');
    expect(onAskQuestion).toHaveBeenCalledWith('lec_1', 'Explain AVL height balance');
    expect(onQueuedQuestionConsumed).toHaveBeenCalledTimes(1);

    // Empty mode renders cleanly with 2-tab Outline (0) -> No sections yet & Ask AI -> Ask AI is waiting
    act(() => {
      root!.render(
        <DesktopStudioRail
          theme="light"
          activeLecture={null}
          emptyMode={true}
          blocks={[]}
          audioStatus={IDLE_AUDIO}
          playback={IDLE_PLAYBACK}
          liveTranscript=""
          highlightedBlockId={null}
          onSelectHeading={vi.fn()}
        />,
      );
    });
    const outlineEmptyTab = el.querySelector(
      '[role="radiogroup"][aria-label="Studio view"] [role="radio"][aria-label="Outline"]',
    ) as HTMLButtonElement;
    expect(outlineEmptyTab).not.toBeNull();
    expect(outlineEmptyTab.textContent).toContain('Outline');
    expect(outlineEmptyTab.textContent).toContain('0');
    expect(el.textContent).toContain('Ask AI is waiting');

    act(() => {
      outlineEmptyTab.click();
    });
    expect(el.textContent).toContain('No sections yet');
    expect(el.textContent).not.toContain('Start Lecture');
  });

  it('LectureAssistantPanel consumes queuedQuestion only once per id', async () => {
    const onAskQuestion = vi.fn().mockResolvedValue([]);
    const onConsumed = vi.fn();

    mount(
      <LectureAssistantPanel
        lectureId="lec_1"
        isCapturing={false}
        turns={[]}
        onAskQuestion={onAskQuestion}
        onClearChat={vi.fn()}
        queuedQuestion={{ id: 42, text: 'List exam tips' }}
        onQueuedQuestionConsumed={onConsumed}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(onAskQuestion).toHaveBeenCalledTimes(1);
    expect(onAskQuestion).toHaveBeenCalledWith('lec_1', 'List exam tips');
    expect(onConsumed).toHaveBeenCalledTimes(1);
  });

  it('MobileFloatingDock delegates Export to modal, disables Export in empty state, and AudioPlayerBar uses CustomSlider', () => {
    const onOpenExportModal = vi.fn();

    const el = mount(
      <div>
        <AudioPlayerBar
          isCompact={true}
          playback={{
            lectureId: 'lec_1',
            positionMs: 120_000,
            durationMs: 300_000,
            isPlaying: true,
            speed: 1.25,
          }}
          onTogglePlayPause={vi.fn()}
          onSeek={vi.fn()}
          onChangeSpeed={vi.fn()}
          onClose={vi.fn()}
        />
        <MobileFloatingDock
          activeCourse={SAMPLE_COURSES[0]!}
          activeLecture={SAMPLE_LECTURE}
          audioStatus={IDLE_AUDIO}
          exportResult={null}
          supportsLectureQa={true}
          onOpenOutline={vi.fn()}
          onOpenAsk={vi.fn()}
          onStartLecture={vi.fn()}
          onPauseLecture={vi.fn()}
          onResumeLecture={vi.fn()}
          onRequestStopLecture={vi.fn()}
          onExport={vi.fn()}
          onOpenExportModal={onOpenExportModal}
        />
      </div>,
    );

    // Zero native range or select controls
    expect(el.querySelectorAll('input[type="range"], select')).toHaveLength(0);
    expect(el.querySelector('[role="region"][aria-label="Audio player"]')?.getAttribute('data-layout')).toBe(
      'mobile-pill',
    );
    expect(el.querySelector('[role="slider"][aria-label="Audio position"]')).not.toBeNull();

    const exportBtn = el.querySelector('button[aria-label="Export"]') as HTMLButtonElement;
    expect(exportBtn.disabled).toBe(false);
    act(() => exportBtn.click());
    expect(onOpenExportModal).toHaveBeenCalledTimes(1);

    // Empty state disables Export cleanly
    act(() => {
      root!.render(
        <MobileFloatingDock
          activeCourse={SAMPLE_COURSES[0]!}
          activeLecture={null}
          audioStatus={IDLE_AUDIO}
          exportResult={null}
          supportsLectureQa={true}
          onOpenOutline={vi.fn()}
          onOpenAsk={vi.fn()}
          onStartLecture={vi.fn()}
          onPauseLecture={vi.fn()}
          onResumeLecture={vi.fn()}
          onRequestStopLecture={vi.fn()}
          onExport={vi.fn()}
          onOpenExportModal={onOpenExportModal}
        />,
      );
    });
    const disabledExportBtn = el.querySelector('button[aria-label="Export"]') as HTMLButtonElement;
    expect(disabledExportBtn.disabled).toBe(true);
  });

  it('keeps quick marks in a compact row while capture is paused and maps physical Alt number keys', () => {
    const onQuickMark = vi.fn();
    const el = mount(
      <MobileFloatingDock
        activeCourse={SAMPLE_COURSES[0]!}
        activeLecture={SAMPLE_LECTURE}
        audioStatus={{ ...IDLE_AUDIO, lectureId: SAMPLE_LECTURE.id, captureState: 'PAUSED' }}
        exportResult={null}
        supportsLectureQa={true}
        onOpenOutline={vi.fn()}
        onOpenAsk={vi.fn()}
        onStartLecture={vi.fn()}
        onPauseLecture={vi.fn()}
        onResumeLecture={vi.fn()}
        onRequestStopLecture={vi.fn()}
        onExport={vi.fn()}
        onQuickMark={onQuickMark}
      />,
    );

    const quickMarkControls = el.querySelector('[data-testid="mobile-quick-mark-controls"]');
    expect(quickMarkControls).not.toBeNull();
    expect(quickMarkControls?.classList.contains('ml-auto')).toBe(true);
    expect(quickMarkControls?.classList.contains('border')).toBe(false);
    expect(quickMarkControls?.classList.contains('rounded-full')).toBe(false);
    const quickMarkBar = quickMarkControls?.querySelector('[data-testid="quick-mark-bar"]');
    expect(quickMarkBar?.className).toContain('kl-glass-surface');
    const primaryBtn = quickMarkControls?.querySelector(
      '[data-testid="quick-mark-primary"]',
    ) as HTMLButtonElement | null;
    expect(primaryBtn).not.toBeNull();
    expect(primaryBtn?.querySelector('svg')).not.toBeNull();
    act(() => primaryBtn!.click());
    expect(onQuickMark).toHaveBeenCalledWith('key-point');

    const tagMenuTrigger = quickMarkControls?.querySelector(
      '[data-testid="quick-mark-tag-menu"]',
    ) as HTMLButtonElement | null;
    expect(tagMenuTrigger).not.toBeNull();
    expect(el.querySelectorAll('.kl-floating-dock [data-testid="quick-mark-primary"]')).toHaveLength(0);
    act(() => tagMenuTrigger!.click());
    const keyPointButton = Array.from(document.body.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Key Point')) as HTMLButtonElement;
    expect(document.body.textContent).toContain('Alt+1');
    expect(document.body.textContent).toContain('Alt+4');
    expect(keyPointButton.getAttribute('aria-keyshortcuts')).toBe('Alt+1');
    act(() => keyPointButton.click());
    expect(onQuickMark).toHaveBeenCalledWith('key-point');
    expect(document.activeElement).toBe(tagMenuTrigger);

    expect(quickMarkForShortcut(new KeyboardEvent('keydown', { altKey: true, key: '!', code: 'Digit1' })))
      .toBe('key-point');
    expect(quickMarkForShortcut(new KeyboardEvent('keydown', { altKey: true, key: '1', code: 'Digit1', repeat: true })))
      .toBeNull();

    const input = document.createElement('input');
    const inputEvent = new KeyboardEvent('keydown', {
      altKey: true,
      key: '!',
      code: 'Digit1',
      bubbles: true,
    });
    input.dispatchEvent(inputEvent);
    expect(quickMarkForShortcut(inputEvent)).toBeNull();

    const composingEvent = new KeyboardEvent('keydown', {
      altKey: true,
      key: '!',
      code: 'Digit1',
    });
    Object.defineProperty(composingEvent, 'isComposing', { value: true });
    expect(quickMarkForShortcut(composingEvent)).toBeNull();
  });

  it('keeps desktop quick marks flat in the header and opens the menu below it', () => {
    const onQuickMark = vi.fn();
    const el = mount(
      <LectureHeader
        isCompact={false}
        isDesktop={true}
        theme="light"
        activeCourse={SAMPLE_COURSES[0]!}
        activeLecture={SAMPLE_LECTURE}
        audioStatus={{ ...IDLE_AUDIO, lectureId: SAMPLE_LECTURE.id, captureState: 'RECORDING' }}
        isOnline={true}
        editorMode="live"
        exportResult={null}
        scrollProgress={0}
        isStarred={false}
        onOpenSidebar={vi.fn()}
        onOpenCourseDetail={vi.fn()}
        onToggleStarred={vi.fn()}
        onToggleTheme={vi.fn()}
        onStartLecture={vi.fn()}
        onPauseLecture={vi.fn()}
        onResumeLecture={vi.fn()}
        onRequestStopLecture={vi.fn()}
        onChangeEditorMode={vi.fn()}
        onExport={vi.fn()}
        onClearExportResult={vi.fn()}
        onQuickMark={onQuickMark}
      />,
    );

    const trigger = el.querySelector('[data-testid="quick-mark-tag-menu"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.className).toContain('bg-transparent');
    expect(trigger.className).not.toContain('bg-[var(--bg-dock)]');
    expect(trigger.style.boxShadow).toBe('');

    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      x: 500,
      y: 100,
      top: 100,
      left: 500,
      right: 544,
      bottom: 144,
      width: 44,
      height: 44,
      toJSON: () => ({}),
    });
    act(() => trigger.click());

    const menu = document.body.querySelector('[role="dialog"][aria-label="Quick marks"]') as HTMLElement;
    expect(menu.style.top).toBe('150px');
    expect(menu.style.left).toBe('304px');
    expect((menu.querySelector('button') as HTMLButtonElement).style.justifyContent).toBe('space-between');
    expect(document.activeElement?.textContent).toContain('Key Point');
    expect(el.querySelectorAll('[data-studio-header="desktop"] > *')).toHaveLength(2);
  });

  it('keeps Tab and Escape inside a stacked child CustomDialog above MobileStudioRailSheet', () => {
    const onCloseSheet = vi.fn();
    const onCloseChild = vi.fn();
    mount(
      <>
        <MobileStudioRailSheet open={true} onClose={onCloseSheet}>
          <button type="button">Sheet action</button>
        </MobileStudioRailSheet>
        <CustomDialog open={true} onClose={onCloseChild} title="Confirm delete">
          <button type="button">Cancel action</button>
          <button type="button">Confirm action</button>
        </CustomDialog>
      </>,
    );

    const modals = document.body.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
    expect(modals).toHaveLength(2);
    const childDialog = modals[1]!;
    const childButtons = Array.from(childDialog.querySelectorAll<HTMLButtonElement>('button'));
    const lastChildBtn = childButtons[childButtons.length - 1]!;
    const firstChildBtn = childButtons[0]!;

    act(() => {
      lastChildBtn.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(childDialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(firstChildBtn);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onCloseChild).toHaveBeenCalledTimes(1);
    expect(onCloseSheet).not.toHaveBeenCalled();
  });
});
