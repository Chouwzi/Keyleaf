// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AppSettings,
  Course,
  Lecture,
  NoteBlock,
  SearchHit,
} from '../bridge-client/types';
import type { HostRuntime } from '../bridge-client';
import { escapeMarkdownText } from '../shared/markdownText';
import { ToastProvider, ToastViewport } from '../ui-primitives';
import { ExportShareModal } from './ExportShareModal';
import { GlobalSearchModal } from './GlobalSearchModal';
import { LectureFiles } from './LectureFiles';
import { SettingsDialog } from './SettingsDialog';
import type { UserProfile } from './useWorkspaceStorage';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function mount(node: ReactNode): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <ToastProvider>
        {node}
        <ToastViewport />
      </ToastProvider>,
    );
  });
  return container;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const SAMPLE_COURSES: Course[] = [
  {
    id: 'c_cs301',
    title: 'Data Structures & Algorithms',
    colorHex: '#2563eb',
    glossaryHint: 'AVL trees, Dijkstra, shortest path',
    createdAt: 1000,
    updatedAt: 2000,
  },
  {
    id: 'c_os204',
    title: 'Operating Systems',
    colorHex: '#10b981',
    glossaryHint: 'Scheduling, virtual memory, paging',
    createdAt: 1000,
    updatedAt: 2000,
  },
];

const SAMPLE_LECTURES: Lecture[] = [
  {
    id: 'lec_avl',
    courseId: 'c_cs301',
    title: 'Balanced Search Trees & Shortest Paths',
    startedAt: 5000,
    endedAt: 10_000,
    durationMs: 3_120_000,
    audioPath: '/audio/lec_avl.m4a',
    status: 'COMPLETED',
  },
  {
    id: 'lec_sched',
    courseId: 'c_os204',
    title: 'CPU Scheduling & Process States',
    startedAt: 4000,
    endedAt: 8000,
    durationMs: 2_400_000,
    audioPath: '',
    status: 'COMPLETED',
  },
];

const SAMPLE_BLOCKS: NoteBlock[] = [
  {
    id: 'b_h2',
    lectureId: 'lec_avl',
    sortKey: 'a0',
    type: 'h2',
    contentMd: 'Rotation & Height Balance',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 42_000,
    audioEndMs: 60_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 5000,
  },
  {
    id: 'b_p1',
    lectureId: 'lec_avl',
    sortKey: 'a1',
    type: 'paragraph',
    contentMd: 'Single right rotation fixes LL imbalance; đường đi ngắn nhất uses Dijkstra.',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 65_000,
    audioEndMs: 80_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 5001,
  },
  {
    id: 'b_tip',
    lectureId: 'lec_avl',
    sortKey: 'a2',
    type: 'callout',
    calloutKind: 'exam_tip',
    contentMd: 'Compare AVL rotation counts against Red-Black recoloring.',
    codeLang: null,
    audioStartMs: 235_000,
    audioEndMs: 250_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 5002,
  },
  {
    id: 'b_moment',
    lectureId: 'lec_avl',
    sortKey: 'a3',
    type: 'audio_bookmark',
    calloutKind: null,
    contentMd: 'Board sketch explaining double rotation step',
    codeLang: null,
    audioStartMs: 275_000,
    audioEndMs: 280_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 5003,
  },
];

const SAMPLE_HITS: SearchHit[] = [
  {
    blockId: 'b_p1',
    lectureId: 'lec_avl',
    courseId: 'c_cs301',
    lectureTitle: 'Balanced Search Trees & Shortest Paths',
    courseTitle: 'Data Structures & Algorithms',
    blockType: 'paragraph',
    snippet: 'Single right rotation fixes LL imbalance in AVL trees.',
    audioStartMs: 65_000,
    rank: -2,
  },
  {
    blockId: 'b_moment',
    lectureId: 'lec_avl',
    courseId: 'c_cs301',
    lectureTitle: 'Balanced Search Trees & Shortest Paths',
    courseTitle: 'Data Structures & Algorithms',
    blockType: 'audio_bookmark',
    snippet: 'Board sketch explaining double rotation step.',
    audioStartMs: 275_000,
    rank: -1,
  },
];

const BASE_SETTINGS: AppSettings = {
  baseUrl: 'https://notes.example.edu/v1',
  apiKey: 'sk-local-demo',
  liveModel: 'gemini-4-hydrogen-low',
  consolidatorModel: 'gemini-4-hydrogen-medium',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('GlobalSearchModal', () => {
  it('shows decoded file titles and matches their original punctuation from stored hits and active notes', () => {
    const first = 'Summary: lecture_01.pdf #topic &#95;';
    const second = 'Active: lecture_01.pdf & outline';
    mount(
      <GlobalSearchModal
        open
        isCompact={false}
        theme="light"
        courses={SAMPLE_COURSES}
        lectures={SAMPLE_LECTURES}
        activeBlocks={[{ ...SAMPLE_BLOCKS[0]!, id: 'file-active', contentMd: escapeMarkdownText(second) }]}
        searchQuery="lecture_01.pdf"
        searchHits={[{ ...SAMPLE_HITS[0]!, blockId: 'file-stored', snippet: escapeMarkdownText(first) }]}
        supportsLectureQa
        onClose={vi.fn()}
        onSearchChange={vi.fn()}
        onSelectHit={vi.fn()}
        onSelectCourse={vi.fn()}
        onAskAiWithQuery={vi.fn()}
        onToggleTheme={vi.fn()}
      />,
    );
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain(first);
    expect(dialog.textContent).toContain(second);
    expect(Array.from(dialog.querySelectorAll('mark'), (mark) => mark.textContent))
      .toEqual(expect.arrayContaining(['lecture_01.pdf', 'lecture_01.pdf']));
  });

  it('renders PC command palette with highlighted matches, scope filter tabs, keyboard navigation, and Ask AI shortcut', () => {
    const onClose = vi.fn();
    const onSearchChange = vi.fn();
    const onSelectHit = vi.fn();
    const onSelectCourse = vi.fn();
    const onAskAiWithQuery = vi.fn();

    mount(
      <GlobalSearchModal
        open
        isCompact={false}
        theme="light"
        courses={SAMPLE_COURSES}
        lectures={SAMPLE_LECTURES}
        activeBlocks={SAMPLE_BLOCKS}
        searchQuery="rotation"
        searchHits={SAMPLE_HITS}
        supportsLectureQa
        onClose={onClose}
        onSearchChange={onSearchChange}
        onSelectHit={onSelectHit}
        onSelectCourse={onSelectCourse}
        onAskAiWithQuery={onAskAiWithQuery}
        onToggleTheme={vi.fn()}
      />,
    );

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-label')).toBe('Global Search');

    // Snippet highlighting uses <mark>
    const marks = dialog.querySelectorAll('mark');
    expect(marks.length).toBeGreaterThanOrEqual(2);
    expect(marks[0]!.textContent?.toLowerCase()).toBe('rotation');

    // Ask Keyleaf AI quick-action banner echoes the query
    expect(dialog.textContent).toContain('Ask Keyleaf AI about "rotation"');

    // Scope filter tabs narrow results cleanly
    const scopeGroup = dialog.querySelector('[role="group"][aria-label="Search scope"]') as HTMLElement;
    const scopeButtons = Array.from(scopeGroup.querySelectorAll<HTMLButtonElement>('button'));
    expect(scopeButtons.map((b) => b.textContent)).toEqual([
      expect.stringMatching(/^All/),
      expect.stringMatching(/^Notes/),
      expect.stringMatching(/^Transcripts/),
      expect.stringMatching(/^Courses/),
    ]);

    act(() => {
      scopeButtons[2]!.click(); // Transcripts
    });
    expect(scopeButtons[2]!.getAttribute('aria-pressed')).toBe('true');
    expect(dialog.querySelector('section[aria-label="Lecture Notes"]')).toBeNull();
    expect(
      dialog.querySelector('section[aria-label="Audio Transcripts and Saved Moments"]'),
    ).not.toBeNull();

    // Switch back to All and test ArrowDown + Enter selection
    act(() => {
      scopeButtons[0]!.click();
    });
    const input = dialog.querySelector('input[aria-label="Search Keyleaf"]') as HTMLInputElement;
    act(() => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    const selectedItems = dialog.querySelectorAll('button[data-selected="true"]');
    expect(selectedItems).toHaveLength(1);

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSelectHit).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Ctrl+Enter routes straight to Ask AI with query
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }),
      );
    });
    expect(onAskAiWithQuery).toHaveBeenCalledWith('rotation');
    expect(onClose).toHaveBeenCalledTimes(2);

    // Escape closes palette
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('supports mobile full-screen search, diacritic-insensitive highlighting, course selection, clear query, and zero-results state', () => {
    const onClose = vi.fn();
    const onSearchChange = vi.fn();
    const onSelectCourse = vi.fn();
    const onToggleTheme = vi.fn();

    mount(
      <GlobalSearchModal
        open
        isCompact
        theme="dark"
        initialQuery="duong di"
        courses={SAMPLE_COURSES}
        lectures={SAMPLE_LECTURES}
        activeBlocks={SAMPLE_BLOCKS}
        searchQuery=""
        searchHits={[]}
        supportsLectureQa
        onClose={onClose}
        onSearchChange={onSearchChange}
        onSelectHit={vi.fn()}
        onSelectCourse={onSelectCourse}
        onAskAiWithQuery={vi.fn()}
        onToggleTheme={onToggleTheme}
      />,
    );

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(onSearchChange).toHaveBeenCalledWith('duong di');

    // Local activeBlock match highlights Vietnamese diacritics accurately
    const mark = dialog.querySelector('mark');
    expect(mark).not.toBeNull();
    expect(mark!.textContent?.toLowerCase()).toBe('đường đi');

    // Theme button toggles theme
    const themeBtn = dialog.querySelector(
      'button[aria-label="Switch to light mode"]',
    ) as HTMLButtonElement;
    expect(themeBtn).not.toBeNull();
    act(() => {
      themeBtn.click();
    });
    expect(onToggleTheme).toHaveBeenCalledTimes(1);

    // Typing an unmatched query displays zero-results empty state
    const input = dialog.querySelector('input[aria-label="Search Keyleaf"]') as HTMLInputElement;
    act(() => {
      setInputValue(input, 'zzznonexistent999');
    });
    expect(dialog.textContent).toContain('No matching results');

    // Clear query button resets search and reveals courses
    const clearBtn = dialog.querySelector(
      'button[aria-label="Clear search query"]',
    ) as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();
    act(() => {
      clearBtn.click();
    });
    expect(input.value).toBe('');
    expect(onSearchChange).toHaveBeenLastCalledWith('');

    // Selecting a course item in the Courses section calls onSelectCourse + onClose
    const coursesSection = dialog.querySelector('section[aria-label="Courses"]') as HTMLElement;
    expect(coursesSection).not.toBeNull();
    const courseBtn = Array.from(
      coursesSection.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Operating Systems'));
    expect(courseBtn).toBeDefined();
    act(() => {
      courseBtn!.click();
    });
    expect(onSelectCourse).toHaveBeenCalledWith('c_os204');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('LectureFiles', () => {
  it('generates and opens the summary for an existing Word attachment', async () => {
    const submit = vi.fn(async () => ({ ok: true, data: { summary: 'Budget approved.' } }));
    const onRefresh = vi.fn();
    function Attachment() {
      const [summary, setSummary] = useState<string | null>(null);
      return (
        <LectureFiles
          runtime={{ submit } as unknown as HostRuntime}
          lectureId="lecture-1"
          files={[{ id: 'word-1', title: 'Report.docx', durationMs: null, summary, canGenerateNotes: true }]}
          canSummarize
          isRecording={false}
          onSettings={vi.fn()}
          onRefresh={() => {
            onRefresh();
            setSummary('Budget approved.');
          }}
        />
      );
    }
    const el = mount(<Attachment />);
    const buttons = [...el.querySelectorAll<HTMLButtonElement>('li button')];
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(['Open file', 'Generate notes']);
    await act(async () => buttons[1]!.click());
    expect(submit).toHaveBeenCalledWith(
      'notebook.summarizeMedia',
      { lectureId: 'lecture-1', mediaId: 'word-1' },
      { timeoutMs: 60 * 60_000 },
    );
    expect(onRefresh).toHaveBeenCalledOnce();
    const summary = el.querySelector<HTMLDetailsElement>('li details');
    expect(summary?.open).toBe(true);
    expect(summary?.textContent).toContain('Budget approved.');
  });
});

describe('ExportShareModal', () => {
  it.each(['COMPLETED', 'PAUSED', 'RECORDING'] as const)('only offers upload for completed sessions on mobile (%s)', (status) => {
    const onOpenFileSummary = vi.fn();
    const lecture = { ...SAMPLE_LECTURES[0]!, status };
    mount(
      <ExportShareModal
        open
        isCompact
        course={SAMPLE_COURSES[0]!}
        lecture={lecture}
        blocks={SAMPLE_BLOCKS}
        hasSavedAudio
        onClose={vi.fn()}
        onExportBridge={vi.fn()}
        onOpenFileSummary={onOpenFileSummary}
      />,
    );
    const buttons = Array.from(document.body.querySelectorAll('button'));
    const upload = buttons.find((button) => button.textContent?.trim() === 'Import File & Video');
    if (status === 'COMPLETED') {
      const copy = buttons.find((button) => button.textContent?.trim() === 'Copy Notes');
      expect(upload?.firstElementChild?.classList.contains('h-[42px]')).toBe(true);
      expect(upload?.firstElementChild?.className).toBe(copy?.firstElementChild?.className);
      act(() => { upload!.click(); });
      expect(onOpenFileSummary).toHaveBeenCalledExactlyOnceWith(lecture);
    } else {
      expect(upload).toBeUndefined();
      expect(onOpenFileSummary).not.toHaveBeenCalled();
    }
  });

  it('puts Import File directly after Copy Notes in the compact export sheet', () => {
    const onImportFile = vi.fn();
    mount(
      <ExportShareModal
        open
        isCompact
        course={SAMPLE_COURSES[0]!}
        lecture={SAMPLE_LECTURES[0]!}
        blocks={SAMPLE_BLOCKS}
        onClose={vi.fn()}
        onExportBridge={vi.fn()}
        hasSavedAudio
        onImportFile={onImportFile}
      />,
    );
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] footer button'));
    const copyIndex = buttons.findIndex((button) => button.textContent?.trim() === 'Copy Notes');
    expect(copyIndex).toBeGreaterThanOrEqual(0);
    const importButton = buttons[copyIndex + 1]!;
    expect(importButton.textContent?.trim()).toBe('Import File & Video');
    act(() => importButton.click());
    expect(onImportFile).toHaveBeenCalledOnce();
  });

  it('renders single unique Copy Notes and Save Note File buttons, radiogroup format selector, switches, and triggers real export actions + toasts', async () => {
    const onClose = vi.fn();
    const onExportBridge = vi.fn();
    const onDownloadAudio = vi.fn(async () => true);
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    mount(
      <ExportShareModal
        open
        isCompact={false}
        course={SAMPLE_COURSES[0]!}
        lecture={SAMPLE_LECTURES[0]!}
        blocks={SAMPLE_BLOCKS}
        hasSavedAudio
        onClose={onClose}
        onExportBridge={onExportBridge}
        onDownloadAudio={onDownloadAudio}
      />,
    );

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).not.toBeNull();

    // Zero native form controls
    expect(dialog.querySelectorAll('select, input[type="checkbox"], input[type="range"]')).toHaveLength(0);

    // Playwright strict-mode safety: EXACTLY ONE Copy Notes button and ONE Save Note File button
    const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).filter(
      (b) => !b.hasAttribute('role'),
    );
    expect(buttons.filter((b) => b.textContent?.trim() === 'Copy Notes')).toHaveLength(1);
    expect(buttons.filter((b) => b.textContent?.trim() === 'Save Note File')).toHaveLength(1);
    expect(buttons.some((b) => b.textContent?.trim() === 'Import File & Video')).toBe(false);

    // Accessible format radios and export options.
    const formatRadios = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Export format"] [role="radio"]'),
    );
    expect(formatRadios).toHaveLength(7);
    expect(formatRadios.map((radio) => radio.textContent)).toEqual(expect.arrayContaining([
      expect.stringContaining('Word (.docx)'), expect.stringContaining('Captions (.vtt)'), expect.stringContaining('Captions (.srt)'),
    ]));
    expect(dialog.querySelectorAll('[role="switch"]')).toHaveLength(3);

    // Default 1-click Copy Notes emits ExportMarkdown('clipboard') via onExportBridge + toast
    const copyBtn = buttons.find((b) => b.textContent?.trim() === 'Copy Notes')!;
    await act(async () => {
      copyBtn.click();
    });
    expect(onExportBridge).toHaveBeenCalledWith('lec_avl', 'clipboard');
    expect(document.body.textContent).toContain('Copied to clipboard');
    expect(onClose).toHaveBeenCalledTimes(1);

    // Default 1-click Save Note File emits ExportMarkdown('file') via onExportBridge + toast
    const saveBtn = buttons.find((b) => b.textContent?.trim() === 'Save Note File')!;
    act(() => {
      saveBtn.click();
    });
    expect(onExportBridge).toHaveBeenCalledWith('lec_avl', 'file');
    expect(document.body.textContent).toContain('Export ready');

    // Toggle switches & choose Formatted Notes -> copies custom formatted plain text to clipboard
    const switches = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
    act(() => {
      switches[0]!.click(); // disable timestamps
      switches[2]!.click(); // enable saved moments
      formatRadios[0]!.click(); // Formatted Notes
    });
    await act(async () => {
      copyBtn.click();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedText = writeText.mock.calls[0]?.[0] ?? '';
    expect(copiedText).toContain('Balanced Search Trees & Shortest Paths');
    expect(copiedText).toContain('Saved Audio Moments');
    expect(copiedText).not.toContain('[00:42]');

    // Printable PDF format writes printable HTML and invokes print
    const writtenHtml: string[] = [];
    const mockPrintWin = {
      opener: window,
      document: {
        open: vi.fn(),
        write: vi.fn((html: string) => writtenHtml.push(html)),
        close: vi.fn(),
      },
      focus: vi.fn(),
      print: vi.fn(),
    } as unknown as Window;
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(mockPrintWin);
    act(() => {
      formatRadios[2]!.click(); // Printable PDF
    });
    const exportPdfBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Export PDF',
    );
    expect(exportPdfBtn).toBeDefined();
    act(() => {
      exportPdfBtn!.click();
    });
    expect(openSpy).toHaveBeenCalled();
    expect(writtenHtml.join('')).toContain('Balanced Search Trees &amp; Shortest Paths');
    expect(mockPrintWin.print).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Printable notes ready');

    // Audio Track format invokes onDownloadAudio
    const audioTrackRadio = formatRadios.find((radio) =>
      radio.textContent?.includes('Audio Track'),
    );
    expect(audioTrackRadio).toBeDefined();
    act(() => {
      audioTrackRadio!.click();
    });
    const downloadAudioBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Download Audio',
    );
    expect(downloadAudioBtn).toBeDefined();
    await act(async () => {
      downloadAudioBtn!.click();
    });
    expect(onDownloadAudio).toHaveBeenCalledWith('lec_avl');
    expect(document.body.textContent).toContain('Audio export ready');
  });

  it('supports Share Link tab with custom radiogroup access modes, copy link, and shareable summary in mobile sheet mode', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    mount(
      <ExportShareModal
        open
        isCompact
        course={SAMPLE_COURSES[0]!}
        lecture={SAMPLE_LECTURES[0]!}
        blocks={SAMPLE_BLOCKS}
        hasSavedAudio={false}
        onClose={vi.fn()}
        onExportBridge={vi.fn()}
      />,
    );

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog.textContent).toContain('Export & Share');

    const shareTab = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (t) => t.textContent?.trim() === 'Share Link',
    )!;
    act(() => {
      shareTab.click();
    });
    expect(shareTab.getAttribute('aria-selected')).toBe('true');

    // Access mode selector is a custom radiogroup, zero native <select>
    const accessRadios = dialog.querySelectorAll(
      '[role="radiogroup"][aria-label="Share access mode"] [role="radio"]',
    );
    expect(accessRadios).toHaveLength(3);
    expect(dialog.querySelectorAll('select')).toHaveLength(0);

    // Local study link contains course and lecture params
    expect(dialog.textContent).toContain('course=c_cs301&lecture=lec_avl');

    // Copy Link writes study URL to clipboard and shows toast
    const copyLinkBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Copy Link',
    )!;
    await act(async () => {
      copyLinkBtn.click();
    });
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('course=c_cs301&lecture=lec_avl'));
    expect(document.body.textContent).toContain('Link copied to clipboard');

    // Copy Shareable Summary copies formatted study text
    const shareBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Copy Shareable Summary',
    )!;
    await act(async () => {
      shareBtn.click();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText.mock.calls[1]?.[0]).toContain('Balanced Search Trees & Shortest Paths');
    expect(document.body.textContent).toContain('Study summary copied');
  });
});

describe('SettingsDialog (Stitch redesign + contract preservation)', () => {
  it('renders Guest Account card, preserves switch indices [0..2], custom slider, theme radiogroup, and emits save toast', () => {
    const onSave = vi.fn();
    const onSavePrefs = vi.fn();
    const onSetTheme = vi.fn();
    const onOpenAccount = vi.fn();
    const onClose = vi.fn();

    mount(
      <SettingsDialog
        open
        settings={BASE_SETTINGS}
        theme="light"
        permissions={{
          microphoneGranted: true,
          notificationsGranted: true,
          batteryUnrestricted: true,
        }}
        testConnectionResult={null}
        onClose={onClose}
        onSave={onSave}
        onSaveStudioPreferences={onSavePrefs}
        onTestConnection={vi.fn()}
        onSetTheme={onSetTheme}
        onRequestPermission={vi.fn()}
        onOpenAccount={onOpenAccount}
      />,
    );

    const dialog = document.body.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelectorAll('select, input[type="checkbox"], input[type="range"]')).toHaveLength(0);

    // Account card displays Guest badge and Sign in button
    const accountCard = dialog.querySelector('[data-testid="settings-account-card"]') as HTMLElement;
    expect(accountCard).not.toBeNull();
    expect(accountCard.textContent).toContain('Guest Learner');
    expect(accountCard.textContent).toContain('Guest');

    const signInBtn = Array.from(accountCard.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Sign in',
    );
    expect(signInBtn).toBeDefined();
    act(() => {
      signInBtn!.click();
    });
    expect(onOpenAccount).toHaveBeenCalledTimes(1);

    // Switch order contract: [0]=Noise suppression (true), [1]=Auto-record (true), [2]=Save local backup (false)
    const switches = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
    expect(switches.length).toBe(3);
    expect(switches[0]!.getAttribute('aria-checked')).toBe('true');
    expect(switches[1]!.getAttribute('aria-checked')).toBe('true');
    expect(switches[2]!.getAttribute('aria-checked')).toBe('false');

    // Adjust slider and toggle Dark theme
    const slider = dialog.querySelector(
      '[role="slider"][aria-label="Microphone sensitivity"]',
    ) as HTMLElement;
    act(() => {
      slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(dialog.textContent).toContain('80%');

    const darkRadio = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Display theme"] [role="radio"]'),
    ).find((b) => b.textContent?.includes('Dark'));
    expect(darkRadio).toBeDefined();
    act(() => {
      darkRadio!.click();
    });
    expect(onSetTheme).toHaveBeenCalledWith('dark');

    // Save emits settings + preferences + toast + close
    const saveBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    );
    expect(saveBtn).toBeDefined();
    act(() => {
      saveBtn!.click();
    });
    expect(onSavePrefs).toHaveBeenCalledWith(expect.objectContaining({ micSensitivity: 80 }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Settings saved');
  });

  it('renders signed-in Academic profile with Manage and Sign out actions', () => {
    const onOpenAccount = vi.fn();
    const onSignOut = vi.fn();
    const signedInProfile: UserProfile = {
      name: 'Alex Nguyen',
      email: 'alex.nguyen@edu.vn',
      initials: 'AN',
      plan: 'Academic',
      provider: 'email',
      signedInAt: 1_700_000_000_000,
    };

    mount(
      <SettingsDialog
        open
        settings={BASE_SETTINGS}
        theme="dark"
        permissions={{
          microphoneGranted: true,
          notificationsGranted: true,
          batteryUnrestricted: true,
        }}
        testConnectionResult={null}
        userProfile={signedInProfile}
        onClose={vi.fn()}
        onSave={vi.fn()}
        onTestConnection={vi.fn()}
        onSetTheme={vi.fn()}
        onRequestPermission={vi.fn()}
        onOpenAccount={onOpenAccount}
        onSignOut={onSignOut}
      />,
    );

    const accountCard = document.body.querySelector(
      '[data-testid="settings-account-card"]',
    ) as HTMLElement;
    expect(accountCard).not.toBeNull();
    expect(accountCard.textContent).toContain('AN');
    expect(accountCard.textContent).toContain('Alex Nguyen');
    expect(accountCard.textContent).toContain('Academic');
    expect(accountCard.textContent).toContain('alex.nguyen@edu.vn');

    const manageBtn = Array.from(accountCard.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Manage',
    );
    const signOutBtn = Array.from(accountCard.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Sign out',
    );
    expect(manageBtn).toBeDefined();
    expect(signOutBtn).toBeDefined();

    act(() => {
      manageBtn!.click();
      signOutBtn!.click();
    });
    expect(onOpenAccount).toHaveBeenCalledTimes(1);
    expect(onSignOut).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Signed out');
  });
});
