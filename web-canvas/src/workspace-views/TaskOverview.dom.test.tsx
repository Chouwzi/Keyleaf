// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SearchHit } from '../bridge-client/types';
import { TaskOverview } from './TaskOverview';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('TaskOverview', () => {
  it('shows load errors instead of reporting an empty remote task list', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => root!.render(
      <TaskOverview
        blocks={[]}
        remoteTaskHits={[]}
        activeLectureId="lecture-current"
        hasOtherLectures
        onLoadAllNotes={async () => false}
        onToggle={vi.fn()}
        onToggleRemote={vi.fn()}
      />,
    ));

    await act(async () => {
      container!.querySelector('button[aria-pressed="false"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Could not load tasks from other notes.');
    expect(container.textContent).not.toContain('No tasks found in other notes.');
  });

  it('distinguishes selected scope controls and explains empty task states', async () => {
    const onLoadAllNotes = vi.fn(async () => undefined);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => root!.render(
      <TaskOverview
        blocks={[]}
        remoteTaskHits={[]}
        activeLectureId="lecture-current"
        hasOtherLectures
        onLoadAllNotes={onLoadAllNotes}
        onToggle={vi.fn()}
        onToggleRemote={vi.fn()}
      />,
    ));

    expect(container.textContent).toContain('No tasks in this note.');
    const searchAllNotes = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Search all notes')!;
    expect(searchAllNotes.getAttribute('aria-pressed')).toBe('false');
    expect(searchAllNotes.className).toContain('transition-');

    await act(async () => {
      searchAllNotes.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    const currentNoteOnly = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Current note only')!;
    expect(currentNoteOnly.getAttribute('aria-pressed')).toBe('true');
    expect(currentNoteOnly.style.backgroundColor).toBe('var(--accent)');
    expect(container.textContent).toContain('No tasks found in other notes.');
    expect(onLoadAllNotes).toHaveBeenCalledOnce();
  });

  it('shows open tasks from other lectures and routes completion to their source note', async () => {
    const hit: SearchHit = {
      blockId: 'block-old',
      lectureId: 'lecture-old',
      courseId: 'course-1',
      lectureTitle: 'Previous lecture',
      courseTitle: 'Course 1',
      blockType: 'paragraph',
      snippet: 'Intro\n- [ ] Prepare exam notes — Owner: Linh — Due: Friday',
      audioStartMs: 0,
      rank: 1,
    };
    const onToggleRemote = vi.fn();
    const onLoadAllNotes = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => root!.render(
      <TaskOverview
        blocks={[]}
        remoteTaskHits={[hit]}
        activeLectureId="lecture-current"
        hasOtherLectures
        onLoadAllNotes={onLoadAllNotes}
        onToggle={vi.fn()}
        onToggleRemote={onToggleRemote}
      />,
    ));

    await act(async () => {
      container!.querySelector('button[aria-pressed="false"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(onLoadAllNotes).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('Prepare exam notes');
    expect(container.textContent).toContain('Previous lecture');
    await act(async () => {
      container!.querySelector('[aria-label="Complete task"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(onToggleRemote).toHaveBeenCalledWith(hit, 1);
  });
});
