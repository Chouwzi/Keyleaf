// @vitest-environment happy-dom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostRuntime,
  HostRuntimeProvider,
  InMemoryHostLink,
  INITIAL_CAPTURE_PROJECTION,
  INITIAL_DOCUMENT_PROJECTION,
  INITIAL_PLAYBACK_PROJECTION,
  INITIAL_VAULT_PROJECTION,
  type CaptureProjection,
  type HostLink,
  type HostRuntime,
  type HostToWebFrame,
  type IntentRequest,
  type NoteBlock,
} from '../bridge-client';
import type {
  AudioStatusPayload,
  Course,
  Lecture,
  PermissionStatus,
  PlaybackProgress,
} from '../bridge-client/types';
import { ConfirmDialogs } from './ConfirmDialogs';
import { DesktopStudioRail } from './DesktopStudioRail';
import { LectureHeader } from './LectureHeader';
import { MobileFloatingDock } from './MobileFloatingDock';
import { MobileStudioControlsSheet } from './MobileStudioControlsSheet';
import { SetupAndAlertBanners } from './SetupAndAlertBanners';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGINAL_MATCH_MEDIA_DESCRIPTOR = Object.getOwnPropertyDescriptor(window, 'matchMedia');

let host: HTMLElement | null = null;
let root: Root | null = null;
let activeRuntime: HostRuntime | null = null;

function restoreWindowMatchMedia(): void {
  if (ORIGINAL_MATCH_MEDIA_DESCRIPTOR) {
    Object.defineProperty(window, 'matchMedia', ORIGINAL_MATCH_MEDIA_DESCRIPTOR);
  } else {
    delete (window as unknown as Record<string, unknown>).matchMedia;
  }
}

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
  activeRuntime?.dispose();
  activeRuntime = null;
  host?.remove();
  host = null;
  document.body.innerHTML = '';
  sessionStorage.clear();
  localStorage.clear();
  restoreWindowMatchMedia();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SAMPLE_COURSE: Course = {
  id: 'c_algo',
  title: 'Algorithms',
  colorHex: '#2563EB',
  glossaryHint: 'Dijkstra, Graphs',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const COMPLETED_LECTURE: Lecture = {
  id: 'lec_done',
  courseId: 'c_algo',
  title: 'Shortest Paths',
  startedAt: 1_701_648_000_000,
  endedAt: 1_701_651_000_000,
  durationMs: 3_000_000,
  audioPath: 'local',
  status: 'COMPLETED',
};

const INTERRUPTED_LECTURE: Lecture = {
  id: 'lec_interrupted',
  courseId: 'c_algo',
  title: 'Dynamic Programming',
  startedAt: 1_701_652_000_000,
  endedAt: null,
  durationMs: 900_000,
  audioPath: 'local',
  status: 'PAUSED',
};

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

const GRANTED_PERMISSIONS: PermissionStatus = {
  microphoneGranted: true,
  notificationsGranted: true,
  batteryUnrestricted: true,
};

function findButtonByText(container: ParentNode, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    (btn) => btn.textContent?.trim() === label,
  );
}

function getButtonVisualBg(button: HTMLButtonElement): string {
  const pill = button.querySelector('span');
  if (pill && pill.style.backgroundColor) {
    return pill.style.backgroundColor;
  }
  return button.style.backgroundColor;
}

describe('Resumable & interrupted-recovery recording UI', () => {
  describe('DesktopStudioRail', () => {
    it('shows Start Lecture (primary) and Continue Recording (secondary) for a COMPLETED lecture while IDLE and preserves Voice monitor ready', () => {
      const onStartLecture = vi.fn();
      const onResumeLecture = vi.fn();

      const el = mount(
        <DesktopStudioRail
          theme="light"
          activeCourse={SAMPLE_COURSE}
          activeLecture={COMPLETED_LECTURE}
          courseLectures={[COMPLETED_LECTURE]}
          blocks={[]}
          audioStatus={IDLE_AUDIO}
          playback={IDLE_PLAYBACK}
          highlightedBlockId={null}
          onStartLecture={onStartLecture}
          onResumeLecture={onResumeLecture}
          onSelectHeading={vi.fn()}
        />,
      );

      expect(el.textContent).toContain('Voice monitor ready');

      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      expect(recordingCard).not.toBeNull();

      const startBtn = findButtonByText(recordingCard, 'Start Lecture');
      const continueBtn = findButtonByText(recordingCard, 'Continue Recording');
      expect(startBtn).toBeDefined();
      expect(continueBtn).toBeDefined();

      // Touch targets >= 44px
      expect(startBtn!.className).toContain('min-h-[44px]');
      expect(startBtn!.className).toContain('min-w-[44px]');
      expect(continueBtn!.className).toContain('min-h-[44px]');
      expect(continueBtn!.className).toContain('min-w-[44px]');

      // Visual hierarchy: Start Lecture is primary above Continue Recording (secondary)
      expect(getButtonVisualBg(startBtn!)).toBe('var(--accent)');
      expect(getButtonVisualBg(continueBtn!)).toBe('var(--bg-subtle)');
      expect(
        Boolean(startBtn!.compareDocumentPosition(continueBtn!) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);

      act(() => {
        continueBtn!.click();
      });
      expect(onResumeLecture).toHaveBeenCalledTimes(1);
      expect(onResumeLecture).toHaveBeenCalledWith(COMPLETED_LECTURE.id);
      expect(onStartLecture).not.toHaveBeenCalled();

      act(() => {
        startBtn!.click();
      });
      expect(onStartLecture).toHaveBeenCalledTimes(1);
      expect(onStartLecture).toHaveBeenCalledWith(SAMPLE_COURSE.id);
    });

    it('promotes Continue Recording to primary and shows Recording paused for an interrupted PAUSED lecture while IDLE', () => {
      const onStartLecture = vi.fn();
      const onResumeLecture = vi.fn();

      const el = mount(
        <DesktopStudioRail
          theme="light"
          activeCourse={SAMPLE_COURSE}
          activeLecture={INTERRUPTED_LECTURE}
          courseLectures={[INTERRUPTED_LECTURE]}
          blocks={[]}
          audioStatus={IDLE_AUDIO}
          playback={IDLE_PLAYBACK}
          highlightedBlockId={null}
          onStartLecture={onStartLecture}
          onResumeLecture={onResumeLecture}
          onSelectHeading={vi.fn()}
        />,
      );

      expect(el.textContent).toContain('Recording paused');
      expect(el.textContent).not.toContain('Voice monitor ready');

      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      const continueBtn = findButtonByText(recordingCard, 'Continue Recording');
      const startBtn = findButtonByText(recordingCard, 'Start Lecture');
      expect(continueBtn).toBeDefined();
      expect(startBtn).toBeDefined();

      // Continue Recording is promoted to primary above Start Lecture (secondary)
      expect(getButtonVisualBg(continueBtn!)).toBe('var(--accent)');
      expect(getButtonVisualBg(startBtn!)).toBe('var(--bg-subtle)');
      expect(
        Boolean(continueBtn!.compareDocumentPosition(startBtn!) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);

      act(() => {
        continueBtn!.click();
      });
      expect(onResumeLecture).toHaveBeenCalledWith(INTERRUPTED_LECTURE.id);
    });

    it('hides Continue Recording when activeLecture is null in emptyMode', () => {
      const onStartLecture = vi.fn();
      const onResumeLecture = vi.fn();

      const el = mount(
        <DesktopStudioRail
          theme="light"
          activeCourse={SAMPLE_COURSE}
          activeLecture={null}
          emptyMode={true}
          blocks={[]}
          audioStatus={IDLE_AUDIO}
          playback={IDLE_PLAYBACK}
          highlightedBlockId={null}
          onStartLecture={onStartLecture}
          onResumeLecture={onResumeLecture}
          onSelectHeading={vi.fn()}
        />,
      );

      expect(findButtonByText(el, 'Start Lecture')).toBeDefined();
      expect(findButtonByText(el, 'Continue Recording')).toBeUndefined();
    });

    it('shows Finish alongside Start Lecture for an idle PAUSED lecture, allows deleting it, and disables capture actions when captureBusy', () => {
      const onRequestStopLecture = vi.fn();
      const onDeleteLecture = vi.fn();

      const el = mount(
        <DesktopStudioRail
          theme="light"
          activeCourse={SAMPLE_COURSE}
          activeLecture={INTERRUPTED_LECTURE}
          courseLectures={[INTERRUPTED_LECTURE]}
          blocks={[]}
          audioStatus={IDLE_AUDIO}
          playback={IDLE_PLAYBACK}
          highlightedBlockId={null}
          onStartLecture={vi.fn()}
          onResumeLecture={vi.fn()}
          onRequestStopLecture={onRequestStopLecture}
          onDeleteLecture={onDeleteLecture}
          onSelectHeading={vi.fn()}
        />,
      );

      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      const finishBtn = findButtonByText(recordingCard, 'Finish');
      expect(finishBtn).toBeDefined();
      act(() => {
        finishBtn!.click();
      });
      expect(onRequestStopLecture).toHaveBeenCalledTimes(1);
      expect(onRequestStopLecture).toHaveBeenCalledWith(INTERRUPTED_LECTURE.id, false);

      // Idle PAUSED lecture cannot be deleted (only COMPLETED sessions are deletable)
      const menuBtn = el.querySelector(
        `button[aria-label="Lecture options for ${INTERRUPTED_LECTURE.title}"]`,
      ) as HTMLButtonElement | null;
      expect(menuBtn).not.toBeNull();
      act(() => {
        menuBtn!.click();
      });
      const deleteBtn = findButtonByText(document.body, 'Delete');
      expect(deleteBtn).toBeDefined();
      expect(deleteBtn!.disabled).toBe(true);
      act(() => {
        deleteBtn!.click();
      });
      expect(onDeleteLecture).not.toHaveBeenCalled();

      // captureBusy disables capture action buttons
      act(() => {
        root!.render(
          <DesktopStudioRail
            theme="light"
            activeCourse={SAMPLE_COURSE}
            activeLecture={INTERRUPTED_LECTURE}
            courseLectures={[INTERRUPTED_LECTURE]}
            blocks={[]}
            audioStatus={IDLE_AUDIO}
            playback={IDLE_PLAYBACK}
            highlightedBlockId={null}
            captureBusy={true}
            onStartLecture={vi.fn()}
            onResumeLecture={vi.fn()}
            onRequestStopLecture={onRequestStopLecture}
            onSelectHeading={vi.fn()}
          />,
        );
      });
      expect(findButtonByText(recordingCard, 'Continue Recording')!.disabled).toBe(true);
      expect(findButtonByText(recordingCard, 'Finish')!.disabled).toBe(true);
      expect(findButtonByText(recordingCard, 'Start Lecture')!.disabled).toBe(true);
    });

    it('allows deleting a COMPLETED lecture from Lecture options menu', () => {
      const onDeleteLecture = vi.fn();

      const el = mount(
        <DesktopStudioRail
          theme="light"
          activeCourse={SAMPLE_COURSE}
          activeLecture={COMPLETED_LECTURE}
          courseLectures={[COMPLETED_LECTURE]}
          blocks={[]}
          audioStatus={IDLE_AUDIO}
          playback={IDLE_PLAYBACK}
          highlightedBlockId={null}
          onStartLecture={vi.fn()}
          onResumeLecture={vi.fn()}
          onRequestStopLecture={vi.fn()}
          onDeleteLecture={onDeleteLecture}
          onSelectHeading={vi.fn()}
        />,
      );

      const menuBtn = el.querySelector(
        `button[aria-label="Lecture options for ${COMPLETED_LECTURE.title}"]`,
      ) as HTMLButtonElement | null;
      expect(menuBtn).not.toBeNull();
      act(() => {
        menuBtn!.click();
      });
      const deleteBtn = findButtonByText(document.body, 'Delete');
      expect(deleteBtn).toBeDefined();
      expect(deleteBtn!.disabled).toBe(false);
      act(() => {
        deleteBtn!.click();
      });
      expect(onDeleteLecture).toHaveBeenCalledTimes(1);
      expect(onDeleteLecture).toHaveBeenCalledWith(COMPLETED_LECTURE);
    });
  });

  describe('MobileFloatingDock', () => {
    it('keeps Android review actions to Record, Listen and Export & Share', () => {
      const openExport = vi.fn();
      const el = mount(
        <MobileFloatingDock
          activeCourse={SAMPLE_COURSE}
          activeLecture={COMPLETED_LECTURE}
          audioStatus={IDLE_AUDIO}
          exportResult={null}
          supportsLectureQa={false}
          canContinueSavedRecording={false}
          showListenLabel
          lectureFilesMenu
          onPlaySavedAudio={vi.fn()}
          onOpenAsk={vi.fn()}
          onStartLecture={vi.fn()}
          onPauseLecture={vi.fn()}
          onResumeLecture={vi.fn()}
          onRequestStopLecture={vi.fn()}
          onExport={vi.fn()}
          onOpenExportModal={openExport}
        />,
      );
      const dock = el.querySelector('nav[aria-label="Lecture quick actions"]')!;
      const buttons = [...dock.querySelectorAll<HTMLButtonElement>('button')];
      expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
        'Start Lecture', 'Play saved recording', 'Export & Share',
      ]);
      expect(buttons[0]?.textContent?.trim()).toBe('Record');
      expect(buttons[1]?.textContent?.trim()).toBe('Listen');
      expect(dock.classList.contains('kl-dock-review')).toBe(true);
      act(() => buttons[2]!.click());
      expect(openExport).toHaveBeenCalledOnce();
    });

    it('shows Continue (subtle) and Record (primary) for a COMPLETED lecture while IDLE and wires both callbacks', () => {
      const onStartLecture = vi.fn();
      const onResumeLecture = vi.fn();

      const el = mount(
        <MobileFloatingDock
          activeCourse={SAMPLE_COURSE}
          activeLecture={COMPLETED_LECTURE}
          audioStatus={IDLE_AUDIO}
          exportResult={null}
          supportsLectureQa={true}
          onOpenOutline={vi.fn()}
          onOpenAsk={vi.fn()}
          onStartLecture={onStartLecture}
          onPauseLecture={vi.fn()}
          onResumeLecture={onResumeLecture}
          onRequestStopLecture={vi.fn()}
          onExport={vi.fn()}
        />,
      );

      const continueBtn = el.querySelector(
        'button[aria-label="Continue Recording"]',
      ) as HTMLButtonElement | null;
      const recordBtn = el.querySelector(
        'button[aria-label="Start Lecture"]',
      ) as HTMLButtonElement | null;

      expect(continueBtn).not.toBeNull();
      expect(recordBtn).not.toBeNull();
      expect(continueBtn!.textContent).toContain('Continue');
      expect(recordBtn!.textContent).toContain('Record');

      // Touch targets >= 44px
      expect(continueBtn!.className).toContain('min-h-[44px]');
      expect(continueBtn!.className).toContain('min-w-[44px]');
      expect(recordBtn!.className).toContain('min-h-[44px]');
      expect(recordBtn!.className).toContain('min-w-[44px]');

      // COMPLETED styling: Record is primary, Continue is subtle surface
      expect(continueBtn!.style.backgroundColor).toBe('var(--bg-subtle)');
      expect(recordBtn!.style.backgroundColor).toBe('var(--accent)');

      act(() => {
        continueBtn!.click();
      });
      expect(onResumeLecture).toHaveBeenCalledTimes(1);
      expect(onResumeLecture).toHaveBeenCalledWith(COMPLETED_LECTURE.id);

      act(() => {
        recordBtn!.click();
      });
      expect(onStartLecture).toHaveBeenCalledTimes(1);
      expect(onStartLecture).toHaveBeenCalledWith(SAMPLE_COURSE.id);
    });

    it('promotes Continue to primary accent styling for an interrupted PAUSED lecture while IDLE', () => {
      const onResumeLecture = vi.fn();

      const el = mount(
        <MobileFloatingDock
          activeCourse={SAMPLE_COURSE}
          activeLecture={INTERRUPTED_LECTURE}
          audioStatus={IDLE_AUDIO}
          exportResult={null}
          supportsLectureQa={true}
          onOpenOutline={vi.fn()}
          onOpenAsk={vi.fn()}
          onStartLecture={vi.fn()}
          onPauseLecture={vi.fn()}
          onResumeLecture={onResumeLecture}
          onRequestStopLecture={vi.fn()}
          onExport={vi.fn()}
        />,
      );

      const continueBtn = el.querySelector(
        'button[aria-label="Continue Recording"]',
      ) as HTMLButtonElement | null;
      const recordBtn = el.querySelector(
        'button[aria-label="Start Lecture"]',
      ) as HTMLButtonElement | null;

      expect(continueBtn).not.toBeNull();
      expect(recordBtn).not.toBeNull();
      expect(continueBtn!.style.backgroundColor).toBe('var(--accent)');
      expect(recordBtn!.style.backgroundColor).toBe('var(--bg-subtle)');

      act(() => {
        continueBtn!.click();
      });
      expect(onResumeLecture).toHaveBeenCalledWith(INTERRUPTED_LECTURE.id);
    });

    it('falls back to a single Record button when activeLecture is null', () => {
      const el = mount(
        <MobileFloatingDock
          activeCourse={SAMPLE_COURSE}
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
        />,
      );

      expect(el.querySelector('button[aria-label="Continue Recording"]')).toBeNull();
      const recordBtn = el.querySelector(
        'button[aria-label="Start Lecture"]',
      ) as HTMLButtonElement | null;
      expect(recordBtn).not.toBeNull();
      expect(recordBtn!.textContent).toContain('Record');
    });

    it('uses max-w-[420px], compact Ask AI label below 420px, truncating labels, unlocks Export for idle PAUSED lectures, and respects captureBusy', () => {
      const onOpenExportModal = vi.fn();

      const el = mount(
        <MobileFloatingDock
          activeCourse={SAMPLE_COURSE}
          activeLecture={INTERRUPTED_LECTURE}
          audioStatus={IDLE_AUDIO}
          exportResult={null}
          supportsLectureQa={true}
          captureBusy={false}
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

      const nav = el.querySelector('nav[aria-label="Lecture quick actions"]') as HTMLElement;
      expect(nav.className).toContain('max-w-[420px]');

      const askBtn = nav.querySelector('button[aria-label="Ask AI"]') as HTMLButtonElement | null;
      expect(askBtn).not.toBeNull();
      expect(askBtn!.className).toContain('shrink-0');
      expect(askBtn!.className).toContain('whitespace-nowrap');
      const askLabel = askBtn!.querySelector('span');
      expect(askLabel?.className).toContain('hidden');
      expect(askLabel?.className).toContain('min-[420px]:inline');

      const continueBtn = nav.querySelector(
        'button[aria-label="Continue Recording"]',
      ) as HTMLButtonElement;
      const recordBtn = nav.querySelector('button[aria-label="Start Lecture"]') as HTMLButtonElement;
      expect(continueBtn.className).toContain('overflow-hidden');
      expect(continueBtn.className).toContain('px-2.5');
      expect(continueBtn.querySelector('svg')?.getAttribute('class')).toContain('shrink-0');
      expect(continueBtn.querySelector('span')?.className).toContain('truncate');
      expect(recordBtn.className).toContain('overflow-hidden');
      expect(recordBtn.className).toContain('px-2.5');
      expect(recordBtn.querySelector('svg')?.getAttribute('class')).toContain('shrink-0');
      expect(recordBtn.querySelector('span')?.className).toContain('truncate');

      // Idle PAUSED lecture enables Export in mobile dock
      const exportBtn = nav.querySelector('button[aria-label="Export"]') as HTMLButtonElement;
      expect(exportBtn.disabled).toBe(false);
      act(() => {
        exportBtn.click();
      });
      expect(onOpenExportModal).toHaveBeenCalledTimes(1);

      // captureBusy disables Continue & Record
      act(() => {
        root!.render(
          <MobileFloatingDock
            activeCourse={SAMPLE_COURSE}
            activeLecture={INTERRUPTED_LECTURE}
            audioStatus={IDLE_AUDIO}
            exportResult={null}
            supportsLectureQa={true}
            captureBusy={true}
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
      expect(continueBtn.disabled).toBe(true);
      expect(recordBtn.disabled).toBe(true);
    });
  });

  describe('SetupAndAlertBanners', () => {
    it('shows the interrupted recovery banner and wires Continue Recording and Dismiss callbacks', () => {
      const onResumeLecture = vi.fn();
      const onDismissInterrupted = vi.fn();

      const el = mount(
        <SetupAndAlertBanners
          permissions={GRANTED_PERMISSIONS}
          lectureId={null}
          isSilenced={false}
          batteryDismissed={false}
          interruptedLecture={{ id: INTERRUPTED_LECTURE.id, title: INTERRUPTED_LECTURE.title }}
          onDismissInterrupted={onDismissInterrupted}
          onDismissBattery={vi.fn()}
          onRequestPermission={vi.fn()}
          onResumeLecture={onResumeLecture}
        />,
      );

      const banner = el.querySelector('[role="status"]') as HTMLElement | null;
      expect(banner).not.toBeNull();
      expect(banner!.textContent).toContain('Recording paused unexpectedly');
      expect(banner!.textContent).toContain(
        `Your notes and saved audio for "${INTERRUPTED_LECTURE.title}" are ready. Continue where you left off.`,
      );

      const dismissBtn = findButtonByText(banner!, 'Dismiss');
      const continueBtn = findButtonByText(banner!, 'Continue Recording');
      expect(dismissBtn).toBeDefined();
      expect(continueBtn).toBeDefined();
      expect(dismissBtn!.className).toContain('min-h-[44px]');
      expect(continueBtn!.className).toContain('min-h-[44px]');

      act(() => {
        dismissBtn!.click();
      });
      expect(onDismissInterrupted).toHaveBeenCalledTimes(1);
      expect(onDismissInterrupted).toHaveBeenCalledWith(INTERRUPTED_LECTURE.id);

      act(() => {
        continueBtn!.click();
      });
      expect(onResumeLecture).toHaveBeenCalledTimes(1);
      expect(onResumeLecture).toHaveBeenCalledWith(INTERRUPTED_LECTURE.id);
    });

    it('hides the interrupted recovery banner when showSilenced is active or interruptedLecture is null', () => {
      const el = mount(
        <SetupAndAlertBanners
          permissions={GRANTED_PERMISSIONS}
          lectureId="lec_live"
          isSilenced={true}
          batteryDismissed={false}
          interruptedLecture={{ id: INTERRUPTED_LECTURE.id, title: INTERRUPTED_LECTURE.title }}
          onDismissInterrupted={vi.fn()}
          onDismissBattery={vi.fn()}
          onRequestPermission={vi.fn()}
          onResumeLecture={vi.fn()}
        />,
      );

      expect(el.textContent).toContain('Microphone paused by another app.');
      expect(el.textContent).not.toContain('Recording paused unexpectedly');

      act(() => {
        root!.render(
          <SetupAndAlertBanners
            permissions={GRANTED_PERMISSIONS}
            lectureId={null}
            isSilenced={false}
            batteryDismissed={false}
            interruptedLecture={null}
            onDismissInterrupted={vi.fn()}
            onDismissBattery={vi.fn()}
            onRequestPermission={vi.fn()}
            onResumeLecture={vi.fn()}
          />,
        );
      });

      expect(el.innerHTML).toBe('');
    });

    it('marks interrupted title with data-lecture-content="true", wraps long titles with break-words, and wires Finish + captureBusy', () => {
      const onFinishInterrupted = vi.fn();
      const onResumeLecture = vi.fn();
      const jargonTitle = 'Database & JSON Systems';

      const el = mount(
        <SetupAndAlertBanners
          permissions={GRANTED_PERMISSIONS}
          lectureId={null}
          isSilenced={false}
          batteryDismissed={false}
          interruptedLecture={{ id: INTERRUPTED_LECTURE.id, title: jargonTitle }}
          onDismissInterrupted={vi.fn()}
          onFinishInterrupted={onFinishInterrupted}
          onDismissBattery={vi.fn()}
          onRequestPermission={vi.fn()}
          onResumeLecture={onResumeLecture}
        />,
      );

      const banner = el.querySelector('[role="status"]') as HTMLElement;
      const titleSpan = banner.querySelector(
        '[data-lecture-content="true"]',
      ) as HTMLElement | null;
      expect(titleSpan).not.toBeNull();
      expect(titleSpan!.textContent).toBe(jargonTitle);
      expect(titleSpan!.parentElement?.className).toContain('break-words');
      expect(titleSpan!.parentElement?.className).toContain('line-clamp-2');

      const finishBtn = findButtonByText(banner, 'Finish');
      expect(finishBtn).toBeDefined();
      act(() => {
        finishBtn!.click();
      });
      expect(onFinishInterrupted).toHaveBeenCalledTimes(1);
      expect(onFinishInterrupted).toHaveBeenCalledWith(INTERRUPTED_LECTURE.id);

      act(() => {
        root!.render(
          <SetupAndAlertBanners
            permissions={GRANTED_PERMISSIONS}
            lectureId={null}
            isSilenced={false}
            batteryDismissed={false}
            interruptedLecture={{ id: INTERRUPTED_LECTURE.id, title: jargonTitle }}
            captureBusy={true}
            onDismissInterrupted={vi.fn()}
            onFinishInterrupted={onFinishInterrupted}
            onDismissBattery={vi.fn()}
            onRequestPermission={vi.fn()}
            onResumeLecture={onResumeLecture}
          />,
        );
      });
      expect(findButtonByText(banner, 'Finish')!.disabled).toBe(true);
      expect(findButtonByText(banner, 'Continue Recording')!.disabled).toBe(true);
    });
  });

  describe('LectureHeader', () => {
    it('shows Paused pill with warning dot on desktop and Paused · Ready to continue on compact mobile for an interrupted PAUSED lecture while IDLE', () => {
      const baseProps = {
        theme: 'light' as const,
        activeCourse: SAMPLE_COURSE,
        activeLecture: INTERRUPTED_LECTURE,
        audioStatus: IDLE_AUDIO,
        isOnline: true,
        editorMode: 'live' as const,
        exportResult: null,
        onOpenSidebar: vi.fn(),
        onToggleTheme: vi.fn(),
        onStartLecture: vi.fn(),
        onPauseLecture: vi.fn(),
        onResumeLecture: vi.fn(),
        onRequestStopLecture: vi.fn(),
        onChangeEditorMode: vi.fn(),
        onExport: vi.fn(),
        onClearExportResult: vi.fn(),
      };

      const el = mount(<LectureHeader {...baseProps} isCompact={false} isDesktop={true} />);

      const desktopHeader = el.querySelector('header[data-studio-header="desktop"]') as HTMLElement;
      expect(desktopHeader).not.toBeNull();
      const pill = desktopHeader.querySelector('.kl-status-pill') as HTMLElement | null;
      expect(pill).not.toBeNull();
      expect(pill!.textContent).toContain('Paused');
      expect(pill!.textContent).not.toContain('Saved');
      const desktopDot = pill!.querySelector('.kl-status-dot') as HTMLElement | null;
      expect(desktopDot?.style.backgroundColor).toBe('var(--warning-border)');

      // Compact mobile header
      act(() => {
        root!.render(<LectureHeader {...baseProps} isCompact={true} isDesktop={false} />);
      });

      const mobileHeader = el.querySelector('header[data-studio-header="mobile"]') as HTMLElement;
      expect(mobileHeader).not.toBeNull();
      expect(mobileHeader.textContent).toContain('Paused · Ready to continue');
      const mobileDot = mobileHeader.querySelector('.rounded-full') as HTMLElement | null;
      expect(mobileDot?.style.backgroundColor).toBe('var(--warning-border)');

      // Editing mode takes precedence on compact mobile
      act(() => {
        root!.render(
          <LectureHeader {...baseProps} isCompact={true} isDesktop={false} editorMode="edit" />,
        );
      });
      expect(el.textContent).toContain('Editing notes');
      expect(el.textContent).not.toContain('Paused · Ready to continue');

      // Sync label takes precedence on compact mobile
      act(() => {
        root!.render(
          <LectureHeader
            {...baseProps}
            isCompact={true}
            isDesktop={false}
            audioStatus={{ ...IDLE_AUDIO, pendingChunks: 2 }}
          />,
        );
      });
      expect(el.textContent).toContain('Syncing · 2 left');
      expect(el.textContent).not.toContain('Paused · Ready to continue');
    });

    it('allows Edit notes on LectureHeader and Note Mode on MobileStudioControlsSheet for an idle PAUSED lecture', () => {
      const onChangeEditorMode = vi.fn();
      const el = mount(
        <div>
          <LectureHeader
            isCompact={false}
            isDesktop={true}
            theme="light"
            activeCourse={SAMPLE_COURSE}
            activeLecture={INTERRUPTED_LECTURE}
            audioStatus={IDLE_AUDIO}
            isOnline={true}
            editorMode="live"
            exportResult={null}
            onOpenSidebar={vi.fn()}
            onToggleTheme={vi.fn()}
            onStartLecture={vi.fn()}
            onPauseLecture={vi.fn()}
            onResumeLecture={vi.fn()}
            onRequestStopLecture={vi.fn()}
            onChangeEditorMode={onChangeEditorMode}
            onExport={vi.fn()}
            onClearExportResult={vi.fn()}
          />
          <MobileStudioControlsSheet
            open={true}
            theme="light"
            activeCourse={SAMPLE_COURSE}
            activeLecture={INTERRUPTED_LECTURE}
            isCapturing={false}
            editorMode="live"
            onClose={vi.fn()}
            onChangeEditorMode={onChangeEditorMode}
            onSetTheme={vi.fn()}
            onOpenSettings={vi.fn()}
          />
        </div>,
      );

      const editToggle = el.querySelector(
        '[data-testid="edit-notes-toggle"]',
      ) as HTMLButtonElement | null;
      expect(editToggle).not.toBeNull();
      expect(editToggle!.textContent).toContain('Edit notes');
      act(() => {
        editToggle!.click();
      });
      expect(onChangeEditorMode).toHaveBeenCalledWith('edit');

      const noteModeGroup = document.body.querySelector(
        '[role="radiogroup"][aria-label="Note mode"]',
      );
      expect(noteModeGroup).not.toBeNull();
    });
  });

  describe('ConfirmDialogs', () => {
    it('keeps end-lecture title and button labels while reassuring users they can continue later', () => {
      mount(
        <ConfirmDialogs
          dialog={{ type: 'end-lecture', lectureId: INTERRUPTED_LECTURE.id }}
          onCancel={vi.fn()}
          onConfirmEndLecture={vi.fn()}
          onConfirmDeleteLecture={vi.fn()}
          onConfirmDeleteCourse={vi.fn()}
        />,
      );

      const alertDialog = document.body.querySelector('[role="alertdialog"]') as HTMLElement | null;
      expect(alertDialog).not.toBeNull();
      expect(alertDialog!.textContent).toContain('End this lecture?');
      expect(alertDialog!.textContent).toContain(
        'Recording will stop and any remaining notes will finish syncing. You can continue this lecture later.',
      );
      expect(findButtonByText(alertDialog!, 'Keep Recording')).toBeDefined();
      expect(findButtonByText(alertDialog!, 'End Lecture')).toBeDefined();
    });
  });

  describe('WorkspaceShell wiring', () => {
    const SAMPLE_BLOCK: NoteBlock = {
      id: 'blk_resume_1',
      lectureId: COMPLETED_LECTURE.id,
      sortKey: 'a0',
      type: 'paragraph',
      contentMd: 'Dijkstra computes shortest paths in graphs with non-negative edge weights.',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 5_000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: 1_701_648_100_000,
    };

    interface ControllableHostLinkOptions {
      lecture: Lecture;
      lectures?: readonly Lecture[];
      viewport?: 'desktop' | 'mobile';
      capture?: Partial<CaptureProjection>;
      onStart?: (
        frame: Extract<IntentRequest, { op: 'capture.start' }>,
        emit: (frame: HostToWebFrame) => void,
      ) => void;
      onResume?: (
        frame: Extract<IntentRequest, { op: 'capture.resume' }>,
        emit: (frame: HostToWebFrame) => void,
      ) => void;
      onStop?: (
        frame: Extract<IntentRequest, { op: 'capture.stop' }>,
        emit: (frame: HostToWebFrame) => void,
      ) => void;
    }

    function setupMatchMedia(isDesktop: boolean): void {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: isDesktop && query.includes('min-width: 960px'),
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    }

    function mountWorkspaceShell(options: ControllableHostLinkOptions): {
      el: HTMLElement;
      sent: IntentRequest[];
      emit: (frame: HostToWebFrame) => void;
    } {
      setupMatchMedia((options.viewport ?? 'desktop') === 'desktop');
      const listeners = new Set<(frame: HostToWebFrame) => void>();
      const sent: IntentRequest[] = [];
      const lectures = options.lectures ?? [options.lecture];
      const emit = (frame: HostToWebFrame) => {
        for (const listener of listeners) {
          listener(frame);
        }
      };

      const link: HostLink = {
        send(frame) {
          sent.push(frame);
          if (frame.op === 'notebook.ready') {
            emit({
              frame: 'state_patch',
              kind: 'reset',
              generation: 1,
              domain: 'notebook',
              revision: 1,
              patch: {
                ...INITIAL_DOCUMENT_PROJECTION,
                courses: [SAMPLE_COURSE],
                activeCourseId: SAMPLE_COURSE.id,
                lectures: [...lectures],
                activeLectureId: options.lecture.id,
                blocks: [{ ...SAMPLE_BLOCK, lectureId: options.lecture.id }],
                revision: 1,
              },
            });
            emit({
              frame: 'state_patch',
              kind: 'reset',
              generation: 1,
              domain: 'capture',
              patch: {
                ...INITIAL_CAPTURE_PROJECTION,
                ...options.capture,
              },
            });
            emit({
              frame: 'state_patch',
              kind: 'reset',
              generation: 1,
              domain: 'playback',
              patch: { ...INITIAL_PLAYBACK_PROJECTION },
            });
            emit({
              frame: 'state_patch',
              kind: 'reset',
              generation: 1,
              domain: 'vault',
              patch: { ...INITIAL_VAULT_PROJECTION },
            });
            emit({
              frame: 'intent_res',
              intentId: frame.intentId,
              ok: true,
            });
            return;
          }
          if (frame.op === 'notebook.selectLecture') {
            const found = lectures.find((l) => l.id === frame.payload.lectureId);
            if (found) {
              emit({
                frame: 'state_patch',
                kind: 'reset',
                generation: 2,
                domain: 'notebook',
                revision: 2,
                patch: {
                  ...INITIAL_DOCUMENT_PROJECTION,
                  courses: [SAMPLE_COURSE],
                  activeCourseId: SAMPLE_COURSE.id,
                  lectures: [...lectures],
                  activeLectureId: found.id,
                  blocks: [{ ...SAMPLE_BLOCK, id: `blk_${found.id}`, lectureId: found.id }],
                  revision: 2,
                },
              });
              emit({
                frame: 'intent_res',
                intentId: frame.intentId,
                ok: true,
              });
            } else {
              emit({
                frame: 'intent_res',
                intentId: frame.intentId,
                ok: false,
                error: { code: 'NOT_FOUND', userMessage: 'Session could not be found.' },
              });
            }
            return;
          }
          if (frame.op === 'capture.start' && options.onStart) {
            options.onStart(frame, emit);
            return;
          }
          if (frame.op === 'capture.resume' && options.onResume) {
            options.onResume(frame, emit);
            return;
          }
          if (frame.op === 'capture.stop' && options.onStop) {
            options.onStop(frame, emit);
          }
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      };

      activeRuntime = createHostRuntime(link);
      const el = mount(
        <HostRuntimeProvider runtime={activeRuntime}>
          <WorkspaceShell />
        </HostRuntimeProvider>,
      );
      return { el, sent, emit };
    }

    it('clicking Continue Recording on a COMPLETED lecture sends capture.resume, exits edit mode back to live, and shows Recording resumed toast', async () => {
      let pendingResume: Extract<IntentRequest, { op: 'capture.resume' }> | null = null;
      const { el, sent, emit } = mountWorkspaceShell({
        lecture: COMPLETED_LECTURE,
        onResume: (frame) => {
          pendingResume = frame;
        },
      });

      const editToggle = el.querySelector(
        '[data-testid="edit-notes-toggle"]',
      ) as HTMLButtonElement | null;
      expect(editToggle).not.toBeNull();

      act(() => {
        editToggle!.click();
      });
      expect(editToggle!.getAttribute('aria-pressed')).toBe('true');
      expect(el.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('true');

      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      expect(recordingCard).not.toBeNull();
      const continueBtn = findButtonByText(recordingCard, 'Continue Recording');
      expect(continueBtn).toBeDefined();

      act(() => {
        continueBtn!.click();
      });

      const resumeFrames = sent.filter((f) => f.op === 'capture.resume');
      expect(resumeFrames).toHaveLength(1);
      expect(resumeFrames[0]!.payload).toEqual({ lectureId: COMPLETED_LECTURE.id });

      // Editing controls hide and the editor returns to Read mode while resume is pending.
      expect(el.querySelector('[data-testid="edit-notes-toggle"]')).toBeNull();
      expect(el.querySelector('.ProseMirror')?.getAttribute('contenteditable')).toBe('false');

      expect(pendingResume).not.toBeNull();
      await act(async () => {
        emit({
          frame: 'state_patch',
          kind: 'delta',
          generation: 1,
          domain: 'capture',
          patch: {
            captureState: 'RECORDING',
            lectureId: COMPLETED_LECTURE.id,
          },
        });
        emit({
          frame: 'state_patch',
          kind: 'delta',
          generation: 1,
          domain: 'notebook',
          patch: {
            lectures: [{ ...COMPLETED_LECTURE, status: 'RECORDING', endedAt: null }],
          },
        });
        emit({
          frame: 'intent_res',
          intentId: pendingResume!.intentId,
          ok: true,
        });
        await Promise.resolve();
      });

      const toast = el.querySelector('[data-toast-id="recording-status"]') as HTMLElement | null;
      expect(toast).not.toBeNull();
      expect(toast!.textContent).toContain('Recording resumed');
      expect(toast!.textContent).toContain(COMPLETED_LECTURE.title);
    });

    it('shows Could not continue recording error toast without crashing when capture.resume fails', async () => {
      const { el, sent } = mountWorkspaceShell({
        lecture: COMPLETED_LECTURE,
        onResume: (frame, emit) => {
          emit({
            frame: 'intent_res',
            intentId: frame.intentId,
            ok: false,
            error: {
              code: 'PERMISSION_DENIED',
              userMessage: 'Allow microphone access to start recording.',
            },
          });
        },
      });

      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      const continueBtn = findButtonByText(recordingCard, 'Continue Recording');
      expect(continueBtn).toBeDefined();

      await act(async () => {
        continueBtn!.click();
        await Promise.resolve();
      });

      expect(sent.filter((f) => f.op === 'capture.resume')).toHaveLength(1);
      const errorToast = el.querySelector('[data-toast-kind="error"]') as HTMLElement | null;
      expect(errorToast).not.toBeNull();
      expect(errorToast!.textContent).toContain('Could not continue recording');
      expect(errorToast!.textContent).toContain('Allow microphone access to start recording.');
      expect(el.textContent).not.toContain('Recording resumed');
      expect(el.querySelector('[data-workspace-view="lecture"]')).not.toBeNull();
    });

    it('renders Recording paused unexpectedly banner for an interrupted PAUSED lecture while IDLE and dispatches capture.resume on Continue Recording', async () => {
      const { el, sent } = mountWorkspaceShell({
        lecture: INTERRUPTED_LECTURE,
        capture: { captureState: 'IDLE', lectureId: null },
        onResume: (frame, emit) => {
          emit({
            frame: 'state_patch',
            kind: 'delta',
            generation: 1,
            domain: 'capture',
            patch: {
              captureState: 'RECORDING',
              lectureId: INTERRUPTED_LECTURE.id,
            },
          });
          emit({
            frame: 'intent_res',
            intentId: frame.intentId,
            ok: true,
          });
        },
      });

      const banner = Array.from(el.querySelectorAll<HTMLElement>('[role="status"]')).find((node) =>
        node.textContent?.includes('Recording paused unexpectedly'),
      );
      expect(banner).toBeDefined();
      expect(banner!.textContent).toContain(INTERRUPTED_LECTURE.title);

      const continueBtn = findButtonByText(banner!, 'Continue Recording');
      expect(continueBtn).toBeDefined();

      await act(async () => {
        continueBtn!.click();
        await Promise.resolve();
      });

      const resumeFrames = sent.filter((f) => f.op === 'capture.resume');
      expect(resumeFrames).toHaveLength(1);
      expect(resumeFrames[0]!.payload).toEqual({ lectureId: INTERRUPTED_LECTURE.id });
      expect(el.textContent).not.toContain('Recording paused unexpectedly');
      expect(el.querySelector('[data-toast-id="recording-status"]')?.textContent).toContain(
        'Recording resumed',
      );
    });

    it('hides Recording paused unexpectedly banner when Dismiss is clicked and clears dismissal after a successful resume', async () => {
      const { el, emit } = mountWorkspaceShell({
        lecture: INTERRUPTED_LECTURE,
        capture: { captureState: 'IDLE', lectureId: null },
        onResume: (frame, sendFrame) => {
          sendFrame({
            frame: 'state_patch',
            kind: 'delta',
            generation: 1,
            domain: 'capture',
            patch: {
              captureState: 'RECORDING',
              lectureId: INTERRUPTED_LECTURE.id,
            },
          });
          sendFrame({
            frame: 'intent_res',
            intentId: frame.intentId,
            ok: true,
          });
        },
      });

      const banner = Array.from(el.querySelectorAll<HTMLElement>('[role="status"]')).find((node) =>
        node.textContent?.includes('Recording paused unexpectedly'),
      );
      expect(banner).toBeDefined();

      const dismissBtn = findButtonByText(banner!, 'Dismiss');
      expect(dismissBtn).toBeDefined();

      act(() => {
        dismissBtn!.click();
      });
      expect(el.textContent).not.toContain('Recording paused unexpectedly');

      // Resuming from the studio rail succeeds and clears the dismissed state for that lecture
      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      const railContinueBtn = findButtonByText(recordingCard, 'Continue Recording');
      expect(railContinueBtn).toBeDefined();

      await act(async () => {
        railContinueBtn!.click();
        await Promise.resolve();
      });

      // If capture later drops back to IDLE while lecture remains PAUSED, banner reappears
      act(() => {
        emit({
          frame: 'state_patch',
          kind: 'delta',
          generation: 1,
          domain: 'capture',
          patch: {
            captureState: 'IDLE',
            lectureId: null,
          },
        });
      });
      expect(el.textContent).toContain('Recording paused unexpectedly');
    });

    it('runs full Start Lecture -> End (ConfirmDialog) -> Continue Recording -> End flow against real InMemoryHostLink preserving lectureId and appending blocks', async () => {
      vi.useFakeTimers();
      setupMatchMedia(true);
      const link = new InMemoryHostLink({
        targetWindow: window,
        autoInstallHook: false,
        seedDemo: true,
      });
      activeRuntime = createHostRuntime(link);
      const el = mount(
        <HostRuntimeProvider runtime={activeRuntime}>
          <WorkspaceShell />
        </HostRuntimeProvider>,
      );

      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      const startBtn = findButtonByText(recordingCard, 'Start Lecture');
      expect(startBtn).toBeDefined();

      // 1. Start Lecture
      await act(async () => {
        startBtn!.click();
        await Promise.resolve();
      });

      const lectureId = activeRuntime.read().capture.lectureId;
      expect(lectureId).not.toBeNull();
      expect(activeRuntime.read().capture.captureState).toBe('RECORDING');

      // Advance simulation so session 1 produces blocks
      await act(async () => {
        vi.advanceTimersByTime(2_100);
        await Promise.resolve();
      });
      const firstPassBlockIds = activeRuntime
        .read()
        .document.blocks.map((block) => block.id);
      expect(firstPassBlockIds.length).toBeGreaterThanOrEqual(2);

      // 2. End via ConfirmDialog
      const endBtn = findButtonByText(recordingCard, 'End');
      expect(endBtn).toBeDefined();
      act(() => {
        endBtn!.click();
      });
      const alertDialog = document.body.querySelector('[role="alertdialog"]') as HTMLElement | null;
      expect(alertDialog).not.toBeNull();
      expect(alertDialog!.textContent).toContain('End this lecture?');

      const confirmEndBtn = findButtonByText(alertDialog!, 'End Lecture');
      expect(confirmEndBtn).toBeDefined();
      await act(async () => {
        confirmEndBtn!.click();
        await Promise.resolve();
      });
      expect(activeRuntime.read().capture.captureState).toBe('IDLE');
      expect(
        activeRuntime.read().document.lectures.find((l) => l.id === lectureId)?.status,
      ).toBe('COMPLETED');

      // 3. Continue Recording on the same lecture
      const continueBtn = findButtonByText(recordingCard, 'Continue Recording');
      expect(continueBtn).toBeDefined();
      await act(async () => {
        continueBtn!.click();
        await Promise.resolve();
      });
      expect(activeRuntime.read().capture.captureState).toBe('RECORDING');
      expect(activeRuntime.read().capture.lectureId).toBe(lectureId);

      // Advance simulation so session 2 appends new blocks while preserving session 1 blocks
      await act(async () => {
        vi.advanceTimersByTime(1_100);
        await Promise.resolve();
      });
      const resumedBlocks = activeRuntime.read().document.blocks;
      expect(resumedBlocks.length).toBeGreaterThan(firstPassBlockIds.length);
      for (const existingId of firstPassBlockIds) {
        expect(resumedBlocks.some((b) => b.id === existingId)).toBe(true);
      }

      // 4. End second pass cleanly
      const endAgainBtn = findButtonByText(recordingCard, 'End');
      expect(endAgainBtn).toBeDefined();
      act(() => {
        endAgainBtn!.click();
      });
      const secondDialog = document.body.querySelector('[role="alertdialog"]') as HTMLElement;
      await act(async () => {
        findButtonByText(secondDialog, 'End Lecture')!.click();
        await Promise.resolve();
      });
      expect(activeRuntime.read().capture.captureState).toBe('IDLE');
      expect(activeRuntime.read().document.activeLectureId).toBe(lectureId);
      expect(
        activeRuntime.read().document.lectures.find((l) => l.id === lectureId)?.status,
      ).toBe('COMPLETED');
    });

    it('renders the compact recorder pill with record/resume controls, unlocks the mobile Edit toggle for an idle PAUSED lecture, and dispatches capture.resume', async () => {
      const { el, sent } = mountWorkspaceShell({
        viewport: 'mobile',
        lecture: INTERRUPTED_LECTURE,
        capture: { captureState: 'IDLE', lectureId: null },
        onResume: (frame, emit) => {
          emit({
            frame: 'state_patch',
            kind: 'delta',
            generation: 1,
            domain: 'capture',
            patch: { captureState: 'RECORDING', lectureId: INTERRUPTED_LECTURE.id },
          });
          emit({ frame: 'intent_res', intentId: frame.intentId, ok: true });
        },
      });

      // The floating bottom dock was replaced by the recorder pill.
      expect(el.querySelector('nav[aria-label="Lecture quick actions"]')).toBeNull();
      const pill = el.querySelector(
        '[role="toolbar"][aria-label="Recorder controls"]',
      ) as HTMLElement | null;
      expect(pill).not.toBeNull();

      // Mobile inline Edit toggle is available for an idle PAUSED lecture.
      const mobileEditToggle = el.querySelector(
        '[data-testid="mobile-edit-toggle"]',
      ) as HTMLButtonElement | null;
      expect(mobileEditToggle).not.toBeNull();

      const pauseBtn = pill!.querySelector(
        'button[aria-label="Pause"]',
      ) as HTMLButtonElement | null;
      const recordBtn = pill!.querySelector(
        'button[aria-label="Start Lecture"]',
      ) as HTMLButtonElement | null;
      // No live capture in idle PAUSED, so the pill's pause/resume is disabled
      // while the record button stays available.
      expect(pauseBtn).not.toBeNull();
      expect(pauseBtn!.disabled).toBe(true);
      expect(recordBtn).not.toBeNull();

      // The interrupted-recovery banner owns the resume action.
      const banner = Array.from(el.querySelectorAll<HTMLElement>('[role="status"]')).find((node) =>
        node.textContent?.includes('Recording paused unexpectedly'),
      );
      expect(banner).toBeDefined();
      const continueAction = Array.from(banner!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Continue Recording'),
      ) as HTMLButtonElement;
      expect(continueAction).toBeDefined();

      await act(async () => {
        continueAction.click();
        await Promise.resolve();
      });
      const resumeFrames = sent.filter((f) => f.op === 'capture.resume');
      expect(resumeFrames).toHaveLength(1);
      expect(resumeFrames[0]!.payload).toEqual({ lectureId: INTERRUPTED_LECTURE.id });
    });

    it('dispatches capture.stop(lectureId) when clicking Finish on the interrupted banner without needing mic access', async () => {
      const { el, sent } = mountWorkspaceShell({
        lecture: INTERRUPTED_LECTURE,
        capture: { captureState: 'IDLE', lectureId: null },
        onStop: (frame, emit) => {
          emit({
            frame: 'state_patch',
            kind: 'delta',
            generation: 1,
            domain: 'notebook',
            patch: {
              lectures: [{ ...INTERRUPTED_LECTURE, status: 'COMPLETED', endedAt: 1_701_653_000_000 }],
            },
          });
          emit({ frame: 'intent_res', intentId: frame.intentId, ok: true });
        },
      });

      const banner = Array.from(el.querySelectorAll<HTMLElement>('[role="status"]')).find((node) =>
        node.textContent?.includes('Recording paused unexpectedly'),
      );
      expect(banner).toBeDefined();

      const finishBtn = findButtonByText(banner!, 'Finish');
      expect(finishBtn).toBeDefined();
      await act(async () => {
        finishBtn!.click();
        await Promise.resolve();
      });

      const stopFrames = sent.filter((f) => f.op === 'capture.stop');
      expect(stopFrames).toHaveLength(1);
      expect(stopFrames[0]!.payload).toEqual({ lectureId: INTERRUPTED_LECTURE.id });
      expect(el.textContent).not.toContain('Recording paused unexpectedly');
      expect(el.querySelector('[data-toast-id="recording-status"]')?.textContent).toContain(
        'Recording ended',
      );
    });

    it('still shows the interrupted banner for a second PAUSED lecture after dismissing the first one', async () => {
      const secondInterrupted: Lecture = {
        ...INTERRUPTED_LECTURE,
        id: 'lec_interrupted_2',
        title: 'Graph Traversal Recovery',
        startedAt: 1_701_653_000_000,
      };
      const { el } = mountWorkspaceShell({
        lecture: INTERRUPTED_LECTURE,
        lectures: [INTERRUPTED_LECTURE, secondInterrupted],
        capture: { captureState: 'IDLE', lectureId: null },
      });

      const firstBanner = Array.from(el.querySelectorAll<HTMLElement>('[role="status"]')).find(
        (node) => node.textContent?.includes('Recording paused unexpectedly'),
      );
      expect(firstBanner).toBeDefined();
      expect(firstBanner!.textContent).toContain(INTERRUPTED_LECTURE.title);

      act(() => {
        findButtonByText(firstBanner!, 'Dismiss')!.click();
      });
      expect(el.textContent).not.toContain('Recording paused unexpectedly');

      // Switch to second interrupted lecture via Lecture options menu
      const menuBtn = el.querySelector(
        `button[aria-label="Lecture options for ${INTERRUPTED_LECTURE.title}"]`,
      ) as HTMLButtonElement;
      act(() => {
        menuBtn.click();
      });
      const secondLectureBtn = document.body.querySelector(
        `button[data-lecture-id="${secondInterrupted.id}"]`,
      ) as HTMLButtonElement;
      expect(secondLectureBtn).not.toBeNull();
      await act(async () => {
        secondLectureBtn.click();
        await Promise.resolve();
      });

      const secondBanner = Array.from(el.querySelectorAll<HTMLElement>('[role="status"]')).find(
        (node) => node.textContent?.includes('Recording paused unexpectedly'),
      );
      expect(secondBanner).toBeDefined();
      expect(secondBanner!.textContent).toContain(secondInterrupted.title);
    });

    it('dispatches only ONE capture.resume intent when Continue Recording is double-clicked while in-flight', async () => {
      let pendingResume: Extract<IntentRequest, { op: 'capture.resume' }> | null = null;
      const { el, sent, emit } = mountWorkspaceShell({
        lecture: COMPLETED_LECTURE,
        onResume: (frame) => {
          pendingResume = frame;
        },
      });

      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      const continueBtn = findButtonByText(recordingCard, 'Continue Recording')!;

      act(() => {
        continueBtn.click();
        continueBtn.click();
      });

      expect(sent.filter((f) => f.op === 'capture.resume')).toHaveLength(1);
      expect(continueBtn.disabled).toBe(true);

      await act(async () => {
        emit({
          frame: 'state_patch',
          kind: 'delta',
          generation: 1,
          domain: 'capture',
          patch: { captureState: 'RECORDING', lectureId: COMPLETED_LECTURE.id },
        });
        emit({ frame: 'intent_res', intentId: pendingResume!.intentId, ok: true });
        await Promise.resolve();
      });

      expect(el.querySelector('[data-toast-kind="error"]')).toBeNull();
      expect(el.querySelector('[data-toast-id="recording-status"]')?.textContent).toContain(
        'Recording resumed',
      );
    });

    it('shows informational fallback toast instead of false Recording resumed toast when host silently no-ops (ok: true while IDLE)', async () => {
      const { el, sent } = mountWorkspaceShell({
        lecture: COMPLETED_LECTURE,
        capture: { captureState: 'IDLE', lectureId: null },
        onResume: (frame, emit) => {
          emit({ frame: 'intent_res', intentId: frame.intentId, ok: true });
        },
      });

      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      await act(async () => {
        findButtonByText(recordingCard, 'Continue Recording')!.click();
        await Promise.resolve();
      });

      expect(sent.filter((f) => f.op === 'capture.resume')).toHaveLength(1);
      expect(el.textContent).not.toContain('Recording resumed');
      expect(el.textContent).toContain('Could not continue recording');
      expect(el.textContent).toContain(
        'Continuing this session is not available on this device yet.',
      );
    });

    it('uses neutral unsupported fallback copy when resuming an interrupted PAUSED session no-ops', async () => {
      const { el } = mountWorkspaceShell({
        lecture: INTERRUPTED_LECTURE,
        lectures: [INTERRUPTED_LECTURE],
        capture: { captureState: 'IDLE', lectureId: null },
        onResume: (frame, emit) => {
          emit({ frame: 'intent_res', intentId: frame.intentId, ok: true });
        },
      });

      const banner = Array.from(el.querySelectorAll<HTMLElement>('[role="status"]')).find((node) =>
        node.textContent?.includes('Recording paused unexpectedly'),
      );
      expect(banner).toBeDefined();
      await act(async () => {
        findButtonByText(banner!, 'Continue Recording')!.click();
        await Promise.resolve();
      });

      expect(el.textContent).toContain(
        'Continuing this session is not available on this device yet.',
      );
      expect(el.textContent).not.toContain('Continuing ended sessions');
    });

    it('surfaces error or fallback toast instead of false Recording ended when Finish capture.stop fails or no-ops', async () => {
      // 1. Host returns error (e.g. CONFLICT on iOS or INTERNAL_ERROR on Desktop)
      const { el: errEl } = mountWorkspaceShell({
        lecture: INTERRUPTED_LECTURE,
        lectures: [INTERRUPTED_LECTURE],
        capture: { captureState: 'IDLE', lectureId: null },
        onStop: (frame, emit) => {
          emit({
            frame: 'intent_res',
            intentId: frame.intentId,
            ok: false,
            error: {
              code: 'CONFLICT',
              userMessage: 'No active recording to finish on this device.',
            },
          });
        },
      });
      const errBanner = Array.from(errEl.querySelectorAll<HTMLElement>('[role="status"]')).find(
        (node) => node.textContent?.includes('Recording paused unexpectedly'),
      );
      await act(async () => {
        findButtonByText(errBanner!, 'Finish')!.click();
        await Promise.resolve();
      });
      expect(errEl.querySelector('[data-toast-kind="error"]')).not.toBeNull();
      expect(errEl.textContent).toContain('Could not end recording');
      expect(errEl.textContent).toContain('Could not finish this lecture right now.');
      expect(errEl.textContent).not.toContain('Recording ended');

      // 2. Host silently no-ops (ok: true while lecture remains PAUSED, e.g. Android)
      const { el: noopEl } = mountWorkspaceShell({
        lecture: INTERRUPTED_LECTURE,
        lectures: [INTERRUPTED_LECTURE],
        capture: { captureState: 'IDLE', lectureId: null },
        onStop: (frame, emit) => {
          emit({ frame: 'intent_res', intentId: frame.intentId, ok: true });
        },
      });
      const noopBanner = Array.from(noopEl.querySelectorAll<HTMLElement>('[role="status"]')).find(
        (node) => node.textContent?.includes('Recording paused unexpectedly'),
      );
      await act(async () => {
        findButtonByText(noopBanner!, 'Finish')!.click();
        await Promise.resolve();
      });
      expect(noopEl.textContent).toContain('Could not end recording');
      expect(noopEl.textContent).toContain(
        'Finishing paused sessions is not available on this device yet.',
      );
      expect(noopEl.textContent).not.toContain('Recording ended');
    });

    it('surfaces Recording could not start error toast when capture.start fails', async () => {
      const { el, sent } = mountWorkspaceShell({
        lecture: COMPLETED_LECTURE,
        onStart: (frame, emit) => {
          emit({
            frame: 'intent_res',
            intentId: frame.intentId,
            ok: false,
            error: {
              code: 'PERMISSION_DENIED',
              userMessage: 'Allow microphone access to start recording.',
            },
          });
        },
      });

      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      await act(async () => {
        findButtonByText(recordingCard, 'Start Lecture')!.click();
        await Promise.resolve();
      });

      expect(sent.filter((f) => f.op === 'capture.start')).toHaveLength(1);
      const errorToast = el.querySelector('[data-toast-kind="error"]') as HTMLElement | null;
      expect(errorToast).not.toBeNull();
      expect(errorToast!.textContent).toContain('Recording could not start');
      expect(errorToast!.textContent).toContain('Allow microphone access to start recording.');
      expect(el.textContent).not.toContain('Recording started');
    });

    it('preserves canonical actionable capture error descriptions while still failing closed on raw exception strings', async () => {
      // 1. Meeting tab audio guidance is preserved verbatim on capture.start failure
      const { el: meetingEl } = mountWorkspaceShell({
        lecture: COMPLETED_LECTURE,
        onStart: (frame, emit) => {
          emit({
            frame: 'intent_res',
            intentId: frame.intentId,
            ok: false,
            error: {
              code: 'PERMISSION_DENIED',
              userMessage: 'Share a browser tab with audio enabled to capture your meeting.',
            },
          });
        },
      });
      const meetingCard = meetingEl.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      await act(async () => {
        findButtonByText(meetingCard, 'Start Lecture')!.click();
        await Promise.resolve();
      });
      expect(meetingEl.querySelector('[data-toast-kind="error"]')?.textContent).toContain(
        'Share a browser tab with audio enabled to capture your meeting.',
      );

      // 2. Rebuild conflict guidance is preserved verbatim on capture.resume failure
      const { el: rebuildEl } = mountWorkspaceShell({
        lecture: COMPLETED_LECTURE,
        onResume: (frame, emit) => {
          emit({
            frame: 'intent_res',
            intentId: frame.intentId,
            ok: false,
            error: {
              code: 'CONFLICT',
              userMessage: 'Cannot continue recording while rebuilding notes.',
            },
          });
        },
      });
      const rebuildCard = rebuildEl.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      await act(async () => {
        findButtonByText(rebuildCard, 'Continue Recording')!.click();
        await Promise.resolve();
      });
      expect(rebuildEl.querySelector('[data-toast-kind="error"]')?.textContent).toContain(
        'Cannot continue recording while rebuilding notes.',
      );

      // 3. Raw exception / stack string still fails closed to generic fallback
      const { el: rawErrEl } = mountWorkspaceShell({
        lecture: COMPLETED_LECTURE,
        onStart: (frame, emit) => {
          emit({
            frame: 'intent_res',
            intentId: frame.intentId,
            ok: false,
            error: {
              code: 'INTERNAL_ERROR',
              userMessage: 'DOMException: NotAllowedError at getUserMedia (stack)',
            },
          });
        },
      });
      const rawCard = rawErrEl.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      await act(async () => {
        findButtonByText(rawCard, 'Start Lecture')!.click();
        await Promise.resolve();
      });
      const rawToastText = rawErrEl.querySelector('[data-toast-kind="error"]')?.textContent ?? '';
      expect(rawToastText).toContain('Could not start recording right now.');
      expect(rawToastText).not.toContain('DOMException');
    });

    it('suppresses pulsing Recording started toast when capture transitions to PAUSED during capture.start', async () => {
      const { el } = mountWorkspaceShell({
        lecture: COMPLETED_LECTURE,
        capture: { captureState: 'IDLE', lectureId: null },
        onStart: (frame, emit) => {
          emit({
            frame: 'state_patch',
            kind: 'delta',
            generation: 1,
            domain: 'capture',
            patch: { captureState: 'PAUSED', lectureId: 'lec_paused_on_start' },
          });
          emit({ frame: 'intent_res', intentId: frame.intentId, ok: true });
        },
      });

      const recordingCard = el.querySelector('section[aria-label="Voice recording"]') as HTMLElement;
      await act(async () => {
        findButtonByText(recordingCard, 'Start Lecture')!.click();
        await Promise.resolve();
      });

      expect(el.querySelector('[data-toast-id="recording-status"]')).toBeNull();
      expect(el.textContent).not.toContain('Recording started');
    });
  });
});
