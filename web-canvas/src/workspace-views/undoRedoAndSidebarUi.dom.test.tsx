// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createHostRuntime,
  HostRuntimeProvider,
  InMemoryHostLink,
  type HostRuntime,
} from '../bridge-client';
import { I18nProvider } from '../i18n';
import { ToastProvider } from '../ui-primitives';
import { LectureAssistantPanel } from './LectureAssistantPanel';
import { SessionSidebar } from './SessionSidebar';
import { WorkspaceShell } from './WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeRuntime: HostRuntime | null = null;

function mockDesktopMatchMedia(): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('min-width'),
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

async function flushTicks(count = 4): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 15));
    });
  }
}

function mountNode(node: React.ReactNode): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
  return container;
}

describe('Visible Undo/Redo UI, Ctrl+Z shortcuts, Jump pill truncation, and SessionSidebar + icon', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockDesktopMatchMedia();
    window.history.replaceState({}, '', '/?demo=1');
  });

  afterEach(() => {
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
    if (activeRuntime) {
      activeRuntime.dispose();
      activeRuntime = null;
    }
    vi.restoreAllMocks();
  });

  it('surfaces visible Undo/Redo controls in Read & Edit modes and supports Ctrl+Z / Ctrl+Shift+Z after deletion', async () => {
    const link = new InMemoryHostLink({ seedDemo: true, autoInstallHook: false, targetWindow: window });
    const runtime = createHostRuntime(link);
    activeRuntime = runtime;

    const el = mountNode(
      <I18nProvider>
        <ToastProvider>
          <HostRuntimeProvider runtime={runtime}>
            <WorkspaceShell />
          </HostRuntimeProvider>
        </ToastProvider>
      </I18nProvider>,
    );

    await flushTicks(6);
    const lectureId = runtime.read().document.activeLectureId;
    expect(lectureId).toBeTruthy();

    const initialBlocks = runtime.read().document.blocks;
    expect(initialBlocks.length).toBeGreaterThan(2);
    const targetBlock = initialBlocks[1]!;

    // Initially zero clutter: read-mode Undo/Redo pill is hidden when history is empty
    expect(el.querySelector('[data-testid="lecture-history-controls"]')).toBeNull();

    // Delete a block via host intent
    await act(async () => {
      await runtime.submit('notebook.deleteBlock', { lectureId: lectureId!, blockId: targetBlock.id });
    });
    await flushTicks(4);

    // Read-mode Undo/Redo buttons appear cleanly for users who do not know keyboard shortcuts
    const undoBtn = el.querySelector<HTMLButtonElement>('[data-testid="lecture-undo-btn"]');
    const redoBtn = el.querySelector<HTMLButtonElement>('[data-testid="lecture-redo-btn"]');
    expect(undoBtn).toBeTruthy();
    expect(redoBtn).toBeTruthy();
    expect(undoBtn!.disabled).toBe(false);
    expect(redoBtn!.disabled).toBe(true);

    // Clicking Undo restores the deleted block
    await act(async () => {
      undoBtn!.click();
    });
    await flushTicks(4);
    expect(runtime.read().document.blocks.some((b) => b.id === targetBlock.id)).toBe(true);
    expect(el.querySelector<HTMLButtonElement>('[data-testid="lecture-redo-btn"]')!.disabled).toBe(false);

    // Ctrl+Shift+Z triggers Redo in Read mode
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
    });
    await flushTicks(4);
    expect(runtime.read().document.blocks.some((b) => b.id === targetBlock.id)).toBe(false);

    // Enter Edit mode -> EditFormattingBar exposes Undo & Redo buttons directly at the start
    const editToggle = el.querySelector<HTMLButtonElement>('[data-testid="edit-notes-toggle"]');
    expect(editToggle).toBeTruthy();
    await act(async () => {
      editToggle!.click();
    });
    await flushTicks(4);

    const editUndoBtn = el.querySelector<HTMLButtonElement>('[data-testid="edit-toolbar-undo"]');
    expect(editUndoBtn).toBeTruthy();
    expect(editUndoBtn!.disabled).toBe(false);

    // Clicking Edit toolbar Undo restores document-level deletion immediately even in Edit mode
    await act(async () => {
      editUndoBtn!.click();
    });
    await flushTicks(4);
    expect(runtime.read().document.blocks.some((b) => b.id === targetBlock.id)).toBe(true);

    // Ctrl+Z in Edit mode when TipTap history is empty falls back cleanly to persisted document history
    await act(async () => {
      await runtime.submit('notebook.deleteBlock', { lectureId: lectureId!, blockId: targetBlock.id });
    });
    await flushTicks(4);
    expect(runtime.read().document.blocks.some((b) => b.id === targetBlock.id)).toBe(false);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    });
    await flushTicks(4);
    expect(runtime.read().document.blocks.some((b) => b.id === targetBlock.id)).toBe(true);
  });

  it('truncates long Ask AI Jump citation pills inside the bubble width without overflowing', () => {
    const el = mountNode(
      <I18nProvider>
        <LectureAssistantPanel
          lectureId="lec_1"
          isCapturing={false}
          turns={[
            {
              id: 't1',
              lectureId: 'lec_1',
              role: 'assistant',
              contentMd: 'Đã cập nhật ví dụ về Node.',
              createdAt: 1,
              appliedEdit: {
                actionId: 'act_1',
                summary: 'Updated 3 note sections',
                changedCount: 3,
              },
              citations: [
                {
                  label: 'Ví dụ về Node trong Cấu trúc dữ liệu Linked List cực dài để kiểm tra tràn khung',
                  blockId: 'b1',
                  audioStartMs: 0,
                },
              ],
            },
          ]}
          onAskQuestion={async () => []}
          onUndoEdit={() => true}
          onClearChat={() => undefined}
          onSelectCitation={() => undefined}
        />
      </I18nProvider>,
    );

    const jumpBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Jump to Ví dụ về Node'),
    );
    expect(jumpBtn).toBeTruthy();
    expect(jumpBtn!.className).toContain('max-w-full');
    const innerSpan = jumpBtn!.querySelector('span');
    expect(innerSpan?.className).toContain('truncate');
    expect(el.querySelector('[data-testid="qa-undo-edit-btn"]')).toBeTruthy();
  });

  it('renders a clean + icon button in SessionSidebar header to start recording, create blank note, or import audio', async () => {
    const onStartLecture = vi.fn();
    const onNewBlankNote = vi.fn();
    const onImportAudioFile = vi.fn();

    const el = mountNode(
      <I18nProvider>
        <SessionSidebar
          open={true}
          course={{
            id: 'c1',
            title: 'Data Structure',
            colorHex: '#2563eb',
            glossaryHint: '',
            createdAt: 1,
            updatedAt: 1,
          }}
          courses={[]}
          lectures={[]}
          activeLectureId={null}
          onToggle={() => undefined}
          onSelectLecture={() => undefined}
          onStartLecture={onStartLecture}
          onNewBlankNote={onNewBlankNote}
          onImportAudioFile={onImportAudioFile}
          onRenameLecture={() => undefined}
          onDeleteLecture={() => undefined}
          onDeleteLectures={() => undefined}
        />
      </I18nProvider>,
    );

    const plusBtn = el.querySelector<HTMLButtonElement>('[data-testid="sidebar-new-session"]');
    expect(plusBtn).toBeTruthy();

    await act(async () => {
      plusBtn!.click();
    });
    await flushTicks(2);

    const recordBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="sidebar-new-record-session"]');
    const blankBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="sidebar-new-blank-note"]');
    const importBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="sidebar-import-audio"]');
    expect(recordBtn).toBeTruthy();
    expect(blankBtn).toBeTruthy();
    expect(importBtn).toBeTruthy();

    await act(async () => {
      recordBtn!.click();
    });
    expect(onStartLecture).toHaveBeenCalledWith('c1');

    await act(async () => {
      plusBtn!.click();
    });
    await flushTicks(2);
    const blankBtn2 = document.body.querySelector<HTMLButtonElement>('[data-testid="sidebar-new-blank-note"]');
    await act(async () => {
      blankBtn2!.click();
    });
    expect(onNewBlankNote).toHaveBeenCalledWith('c1');
  });
});
