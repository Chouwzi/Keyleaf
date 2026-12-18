// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HostRuntimeProvider,
  InMemoryHostLink,
  createHostRuntime,
  type HostRuntime,
} from '../../bridge-client';
import { I18nProvider } from '../../i18n';
import { ToastProvider, ToastViewport } from '../../ui-primitives';
import { WorkspaceShell } from '../WorkspaceShell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;
let activeRuntime: HostRuntime | null = null;

function stubViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true });
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      if (query.includes('prefers-reduced-motion')) {
        return {
          matches: true,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        };
      }
      const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
      const matches = minMatch ? width >= Number(minMatch[1]) : false;
      return {
        matches,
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

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

async function clickEl(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flushUi();
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
}

function queryTestId<T extends HTMLElement = HTMLElement>(testId: string): T | null {
  return document.body.querySelector<T>(`[data-testid="${testId}"]`);
}

async function mountWorkspace(
  initialSearch = '?view=lecture&demo=1',
  beforeMount?: (ctx: { link: InMemoryHostLink; lectureId: string }) => void,
) {
  window.history.replaceState({}, '', `/${initialSearch}`);
  const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
  const courses = link.store.getCourses();
  const primaryCourse = courses[0]!;
  const lecture = link.store.getLectures().find((l) => l.courseId === primaryCourse.id)!;

  link.store.applyUserCreateBlock({
    lectureId: lecture.id,
    type: 'bullet',
    contentMd: '- [ ] Review AVL rotations @Minh due Today',
  });
  link.store.applyUserCreateBlock({
    lectureId: lecture.id,
    type: 'callout',
    calloutKind: 'note',
    contentMd: 'Need Review · 02:15',
  });
  link.store.applyUserCreateBlock({
    lectureId: lecture.id,
    type: 'bullet',
    contentMd: '- [ ] Ai đó xem lại chứng minh sau để sau xem lại',
  });

  beforeMount?.({ link, lectureId: lecture.id });

  const runtime = createHostRuntime(link);
  activeRuntime = runtime;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider>
        <ToastProvider>
          <HostRuntimeProvider runtime={runtime}>
            <WorkspaceShell />
            <ToastViewport />
          </HostRuntimeProvider>
        </ToastProvider>
      </I18nProvider>,
    );
  });
  await flushUi();

  return { link, runtime, primaryCourse, lecture };
}

beforeEach(() => {
  window.localStorage.clear();
  stubViewport(1440, 900);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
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

describe('PostSessionStudioView & ActionHubView DOM flows', () => {
  it('switches Lecture Notes | Studio, hides Edit/Find in Studio, runs filters/grouping/quick-add/edit, and renders zero native controls', async () => {
    const { link } = await mountWorkspace('?view=lecture&demo=1');
    const sendSpy = vi.spyOn(link, 'send');

    // Notes | Studio switch appears inside LectureHeader (.kl-doc-meta-bar) with non-overlapping wrap guards
    const studioSwitch = queryTestId('lecture-mode-studio');
    expect(studioSwitch).not.toBeNull();
    expect(queryTestId('edit-notes-toggle')).not.toBeNull();
    expect(queryTestId('lecture-find-trigger')).not.toBeNull();
    const metaLeft = queryTestId('lecture-header-meta-left');
    const metaRight = queryTestId('lecture-header-meta-right');
    expect(metaLeft?.className).toContain('overflow-hidden');
    expect(metaLeft?.className).toContain('min-w-[min(210px,100%)]');
    expect(metaRight?.className).toContain('ml-auto');
    expect(metaRight?.className).toContain('flex-wrap');

    // Switch to Studio mode
    await clickEl(studioSwitch!);

    const studioRoot = queryTestId('post-session-studio-view');
    expect(studioRoot).not.toBeNull();
    expect(queryTestId('action-hub-view')).not.toBeNull();

    // Edit notes & Find hide cleanly while in Studio mode
    expect(queryTestId('edit-notes-toggle')).toBeNull();
    expect(queryTestId('lecture-find-trigger')).toBeNull();

    // Zero native checkboxes, selects, date inputs, or HTML title= tooltips inside Studio
    expect(studioRoot!.querySelector('input[type="checkbox"]')).toBeNull();
    expect(studioRoot!.querySelector('select')).toBeNull();
    expect(studioRoot!.querySelector('input[type="date"]')).toBeNull();
    expect(studioRoot!.querySelector('button[title], span[title], div[title]')).toBeNull();

    // Extract from Notes surfaces checkboxes, Quick Marks, and Needs Clarification hedges
    await clickEl(queryTestId('action-hub-extract-btn')!);

    await vi.waitFor(() => {
      expect(studioRoot!.textContent).toContain('Review AVL rotations');
      expect(studioRoot!.textContent).toContain('Need Review');
    });

    // Quick-add inline task via submit
    const quickInput = queryTestId<HTMLInputElement>('action-hub-quick-add-input')!;
    await setInputValue(quickInput, 'Practice red-black tree invariants');
    await act(async () => {
      queryTestId('action-hub-quick-add')!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    await flushUi();
    expect(studioRoot!.textContent).toContain('Practice red-black tree invariants');

    // Inline edit title
    const titleButtons = Array.from(
      studioRoot!.querySelectorAll<HTMLButtonElement>('[data-testid^="action-item-title-"]'),
    );
    const addedTitleBtn = titleButtons.find((btn) =>
      btn.textContent?.includes('Practice red-black tree invariants'),
    )!;
    expect(addedTitleBtn).toBeDefined();
    await clickEl(addedTitleBtn);

    const editInput = studioRoot!.querySelector<HTMLInputElement>(
      '[data-testid^="action-item-title-input-"]',
    )!;
    expect(editInput).not.toBeNull();
    await setInputValue(editInput, 'Practice AVL balance factor proof');
    await act(async () => {
      editInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });
    await flushUi();
    expect(studioRoot!.textContent).toContain('Practice AVL balance factor proof');

    // Toggle a task via custom role="checkbox"
    const checkboxes = Array.from(studioRoot!.querySelectorAll<HTMLElement>('[role="checkbox"]'));
    expect(checkboxes.length).toBeGreaterThan(0);
    await clickEl(checkboxes[0]!);

    // Filter across Open / Due Soon / Mine / Done / All
    await clickEl(queryTestId('action-hub-filter-open')!);
    expect(studioRoot!.querySelectorAll('[role="checkbox"]').length).toBeGreaterThan(0);

    await clickEl(queryTestId('action-hub-filter-due_soon')!);
    expect(queryTestId('action-hub-view')).not.toBeNull();

    await clickEl(queryTestId('action-hub-filter-mine')!);
    expect(queryTestId('action-hub-view')).not.toBeNull();

    await clickEl(queryTestId('action-hub-filter-done')!);
    const doneBoxes = Array.from(studioRoot!.querySelectorAll<HTMLElement>('[role="checkbox"]'));
    expect(doneBoxes.length).toBeGreaterThan(0);
    expect(doneBoxes.every((el) => el.getAttribute('aria-checked') === 'true')).toBe(true);

    // Switch back to All and cycle Group by (Priority -> Owner -> Lecture -> Status) via CustomSelect
    await clickEl(queryTestId('action-hub-filter-all')!);
    const groupTrigger = studioRoot!.querySelector<HTMLButtonElement>('[aria-label="Group tasks by"]');
    expect(groupTrigger).not.toBeNull();
    await clickEl(groupTrigger!);
    const priorityOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (opt) => /Priority/i.test(opt.textContent ?? ''),
    );
    expect(priorityOpt).toBeDefined();
    await clickEl(priorityOpt!);
    expect(studioRoot!.textContent).toMatch(/High|Medium|Low/i);

    await clickEl(groupTrigger!);
    const ownerOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (opt) => /Owner/i.test(opt.textContent ?? ''),
    );
    expect(ownerOpt).toBeDefined();
    await clickEl(ownerOpt!);

    await clickEl(groupTrigger!);
    const lectureOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (opt) => /Lecture/i.test(opt.textContent ?? ''),
    );
    expect(lectureOpt).toBeDefined();
    await clickEl(lectureOpt!);

    await clickEl(groupTrigger!);
    const statusOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (opt) => /Status/i.test(opt.textContent ?? ''),
    );
    expect(statusOpt).toBeDefined();
    await clickEl(statusOpt!);

    // Test Mindmap Studio, Practice & Recall Studio, and Report Studio (all lazy-loaded)
    await clickEl(queryTestId('studio-tool-tab-mindmap')!);
    await vi.waitFor(
      () => {
        expect(
          queryTestId('mindmap-studio-empty') ?? queryTestId('mindmap-studio-view'),
        ).not.toBeNull();
      },
      { timeout: 5000 },
    );

    // Practice & Recall Studio: Quiz + Flashcards + live due tab badge
    await clickEl(queryTestId('studio-tool-tab-practice')!);
    await vi.waitFor(
      () => {
        expect(queryTestId('practice-studio-view')).not.toBeNull();
        expect(queryTestId('quiz-mode-view')).not.toBeNull();
      },
      { timeout: 5000 },
    );
    expect(queryTestId('studio-upcoming-practice')).toBeNull();
    expect(studioRoot!.querySelector('input[type="checkbox"]')).toBeNull();
    expect(studioRoot!.querySelector('select')).toBeNull();

    await clickEl(queryTestId('quiz-generate-btn')!);
    await vi.waitFor(() => {
      expect(queryTestId('quiz-question-card')).not.toBeNull();
    });

    await clickEl(queryTestId('practice-tab-flashcards')!);
    await vi.waitFor(() => {
      expect(queryTestId('flashcard-deck-view')).not.toBeNull();
    });
    await clickEl(queryTestId('flashcards-generate-btn')!);
    await vi.waitFor(() => {
      expect(queryTestId('flashcards-study-stage')).not.toBeNull();
      const practiceTab = queryTestId('studio-tool-tab-practice');
      expect(practiceTab?.textContent).toMatch(/\d+/);
    });

    // Report Studio: generate structured report from public notes
    await clickEl(queryTestId('studio-tool-tab-report')!);
    await vi.waitFor(
      () => {
        expect(queryTestId('report-studio-view')).not.toBeNull();
        expect(queryTestId('report-empty-generate-btn')).not.toBeNull();
      },
      { timeout: 5000 },
    );
    expect(queryTestId('studio-upcoming-report')).toBeNull();
    expect(studioRoot!.querySelector('input[type="checkbox"]')).toBeNull();
    expect(studioRoot!.querySelector('select')).toBeNull();

    await clickEl(queryTestId('report-empty-generate-btn')!);
    await vi.waitFor(() => {
      expect(queryTestId('report-title-input')).not.toBeNull();
      expect(
        studioRoot!.querySelectorAll('[data-testid^="report-section-card-"]').length,
      ).toBeGreaterThan(0);
    });

    // Jump back to Action Hub
    await clickEl(queryTestId('studio-tool-tab-tasks')!);
    expect(queryTestId('action-hub-view')).not.toBeNull();

    // Timestamp click triggers audio seek without leaving Studio
    const tsButtons = studioRoot!.querySelectorAll<HTMLButtonElement>(
      '[data-testid^="action-item-timestamp-"]',
    );
    expect(tsButtons.length).toBeGreaterThan(0);
    await clickEl(tsButtons[0]!);
    expect(
      sendSpy.mock.calls.some(([req]) => req?.op === 'playback.seek'),
    ).toBe(true);
    expect(queryTestId('post-session-studio-view')?.getAttribute('data-studio-scope')).toBe(
      'lecture',
    );
  });

  it('launches Studio via DesktopStudioRail 2x2 Study Studio Popover with live badges and Tasks tab Open Action Hub link', async () => {
    const { link, lecture } = await mountWorkspace('?view=lecture&demo=1');
    const scope = { scopeKind: 'lecture' as const, scopeId: lecture.id };

    const launcherBtn = queryTestId('studio-launcher-trigger');
    expect(launcherBtn).not.toBeNull();
    await clickEl(launcherBtn!);

    const popover = queryTestId('studio-launcher-popover');
    expect(popover).not.toBeNull();
    expect(popover!.textContent).not.toContain('Next up');
    expect(queryTestId('studio-launcher-tile-mindmap')?.textContent).toContain('Create');
    expect(queryTestId('studio-launcher-tile-tasks')?.textContent).toContain('Extract');
    expect(queryTestId('studio-launcher-tile-practice')?.textContent).toContain('Create');
    expect(queryTestId('studio-launcher-tile-report')?.textContent).toContain('Create');

    // Select Practice tile -> opens lazy-loaded Practice Studio directly
    await clickEl(queryTestId('studio-launcher-tile-practice')!);
    await vi.waitFor(
      () => {
        expect(queryTestId('practice-studio-view')).not.toBeNull();
      },
      { timeout: 5000 },
    );

    // Seed quiz + report + mindmap artifacts, then return to Notes to verify live launcher badges
    await link.studioArtifacts.generateQuiz(scope, { questionCount: 4 });
    const generatedMap = await link.studioArtifacts.generateMindmap(scope);
    if (generatedMap.doc) {
      await link.studioArtifacts.saveMindmap(generatedMap.doc);
    }
    await link.studioArtifacts.generateReport(scope, {
      templateId: 'executive_summary',
      customization: {
        tone: 'neutral',
        depth: 'standard',
        language: 'en',
        includeTimestamps: true,
        enabledSections: ['executive_overview', 'key_concepts'],
        focusInstruction: '',
      },
    });

    await clickEl(queryTestId('lecture-mode-notes')!);
    await flushUi();
    await clickEl(queryTestId('studio-launcher-trigger')!);
    await vi.waitFor(() => {
      expect(queryTestId('studio-launcher-tile-mindmap')?.textContent).toContain('1 maps');
      expect(queryTestId('studio-launcher-tile-practice')?.textContent).toContain('1 quiz');
      expect(queryTestId('studio-launcher-tile-report')?.textContent).toContain('1 saved');
    });

    // Generate due flashcards -> Practice launcher badge prioritizes due count over quiz count
    await link.studioArtifacts.generateFlashcards(scope);
    await clickEl(queryTestId('studio-launcher-tile-report')!);
    await vi.waitFor(
      () => {
        expect(queryTestId('report-studio-view')).not.toBeNull();
      },
      { timeout: 5000 },
    );

    await clickEl(queryTestId('lecture-mode-notes')!);
    await flushUi();
    await clickEl(queryTestId('studio-launcher-trigger')!);
    await vi.waitFor(() => {
      expect(queryTestId('studio-launcher-tile-practice')?.textContent).toMatch(/\d+ due/);
    });

    // Select Action Hub tile -> enters Lecture Studio › Action Hub
    await clickEl(queryTestId('studio-launcher-tile-tasks')!);
    expect(queryTestId('action-hub-view')).not.toBeNull();

    // Return to Notes mode, open Tasks tab in rail, click "Open Action Hub"
    await clickEl(queryTestId('lecture-mode-notes')!);
    expect(queryTestId('action-hub-view')).toBeNull();

    const radioButtons = Array.from(document.body.querySelectorAll<HTMLElement>('[role="radio"]'));
    const tasksTabBtn = radioButtons.find((el) => /Tasks/i.test(el.textContent ?? ''))!;
    expect(tasksTabBtn).toBeDefined();
    await clickEl(tasksTabBtn);

    const openHubLink = queryTestId('rail-open-action-hub');
    expect(openHubLink).not.toBeNull();
    await clickEl(openHubLink!);
    expect(queryTestId('action-hub-view')).not.toBeNull();
  });

  it('supports Course-Wide Study Studio via CourseDetailView Lectures | Study Studio switcher', async () => {
    await mountWorkspace('?view=course&demo=1');

    const courseStudioTab = queryTestId('course-mode-studio');
    expect(courseStudioTab).not.toBeNull();
    await clickEl(courseStudioTab!);

    const studioEl = queryTestId('post-session-studio-view');
    expect(studioEl).not.toBeNull();
    expect(studioEl!.getAttribute('data-studio-scope')).toBe('course');
    expect(queryTestId('action-hub-view')).not.toBeNull();

    // Extract across all lectures in the course
    await clickEl(queryTestId('action-hub-extract-btn')!);
    await vi.waitFor(() => {
      expect(studioEl!.textContent).toContain('Review AVL rotations');
    });

    // Switch back to Lectures list cleanly
    await clickEl(queryTestId('course-mode-lectures')!);
    expect(queryTestId('post-session-studio-view')).toBeNull();

    // Re-enter Course Study Studio and click "Explore in Ask AI" -> opens PR #104 full-page AiChatView
    await clickEl(queryTestId('course-mode-studio')!);
    const exploreBtn = queryTestId('studio-explore-in-ai');
    expect(exploreBtn).not.toBeNull();
    await clickEl(exploreBtn!);
    await vi.waitFor(() => {
      const rootEl = document.body.querySelector<HTMLElement>('[data-workspace-view]');
      expect(rootEl?.getAttribute('data-workspace-view')).toBe('ai-chat');
    });
  });

  it('syncs unlocked AI-generated checkboxes 2-way while protecting user_locked blocks (Guardrail M4)', async () => {
    const stableBlockId = 'ai_stable_task_block';
    const { link, lecture } = await mountWorkspace('?view=lecture&demo=1', ({ link: l, lectureId }) => {
      const existing = l.store.getBlocks(lectureId);
      l.store.setBlocks(lectureId, [
        ...existing,
        {
          id: stableBlockId,
          lectureId,
          sortKey: 'zzzz_stable',
          type: 'bullet',
          contentMd: '- [ ] Publish lecture recap slides',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 42_000,
          audioEndMs: 46_000,
          status: 'stable',
          supersededBy: null,
          revision: 99,
          updatedAt: Date.now() - 10_000,
        },
      ]);
    });
    const blocks = link.store.getBlocks(lecture.id);
    const avlBlock = blocks.find((b) => b.contentMd.includes('Review AVL rotations'))!;
    expect(avlBlock.status).toBe('user_locked');

    await clickEl(queryTestId('lecture-mode-studio')!);
    const studioRoot = queryTestId('post-session-studio-view')!;
    await vi.waitFor(() => {
      expect(studioRoot.textContent).toContain('Review AVL rotations');
      expect(studioRoot.textContent).toContain('Publish lecture recap slides');
    });

    const findRow = (needle: string) =>
      Array.from(studioRoot.querySelectorAll<HTMLLIElement>('li[data-testid^="action-item-row-"]')).find(
        (row) => row.textContent?.includes(needle),
      );

    // 1. Toggle unlocked AI-generated task -> syncs 2-way into NoteBlock ('- [x]')
    const stableRow = findRow('Publish lecture recap slides')!;
    expect(stableRow).toBeDefined();
    await clickEl(stableRow.querySelector<HTMLElement>('[role="checkbox"]')!);

    await vi.waitFor(() => {
      const updatedRow = findRow('Publish lecture recap slides');
      expect(updatedRow?.querySelector<HTMLElement>('[role="checkbox"]')?.getAttribute('aria-checked')).toBe(
        'true',
      );
    });
    const afterStable = link.store.getBlocks(lecture.id).find((b) => b.id === stableBlockId)!;
    expect(afterStable.contentMd).toContain('- [x] Publish lecture recap slides');

    // 2. Toggle user_locked task -> updates Action Hub UI + shows calm notice, MUST NOT mutate block
    const avlRow = findRow('Review AVL rotations')!;
    expect(avlRow).toBeDefined();
    await clickEl(avlRow.querySelector<HTMLElement>('[role="checkbox"]')!);

    await vi.waitFor(() => {
      const updatedAvlRow = findRow('Review AVL rotations');
      expect(updatedAvlRow?.querySelector<HTMLElement>('[role="checkbox"]')?.getAttribute('aria-checked')).toBe(
        'true',
      );
    });

    // Guardrail M4: the user_locked block MUST NOT have been overwritten to [x]
    const afterLocked = link.store.getBlocks(lecture.id).find((b) => b.id === avlBlock.id)!;
    expect(afterLocked.status).toBe('user_locked');
    expect(afterLocked.contentMd).toContain('- [ ] Review AVL rotations');

    // Switching back to Notes and returning to Studio preserves the Action Hub completion state
    await clickEl(queryTestId('lecture-mode-notes')!);
    await clickEl(queryTestId('lecture-mode-studio')!);
    const studioRootAfter = queryTestId('post-session-studio-view')!;
    await vi.waitFor(() => {
      const persistedAvlRow = Array.from(
        studioRootAfter.querySelectorAll<HTMLLIElement>('li[data-testid^="action-item-row-"]'),
      ).find((row) => row.textContent?.includes('Review AVL rotations'));
      expect(
        persistedAvlRow?.querySelector<HTMLElement>('[role="checkbox"]')?.getAttribute('aria-checked'),
      ).toBe('true');
    });
  });
});
