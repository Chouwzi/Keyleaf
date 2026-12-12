// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SearchHit } from '../bridge-client/types';
import { TaskOverview, type AllNoteTaskSearch } from './TaskOverview';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

function mountTaskOverview() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onLoadAllNotes = vi.fn();
  const onCancelAllNotes = vi.fn();
  const onToggleRemote = vi.fn();
  const onToggle = vi.fn();
  const render = (
    allNoteSearch: AllNoteTaskSearch = { status: 'idle' },
    hasOtherLectures = true,
  ) => act(() => root!.render(
    <TaskOverview
      blocks={[]}
      allNoteSearch={allNoteSearch}
      activeLectureId="lecture-current"
      hasOtherLectures={hasOtherLectures}
      onLoadAllNotes={onLoadAllNotes}
      onCancelAllNotes={onCancelAllNotes}
      onToggle={onToggle}
      onToggleRemote={onToggleRemote}
    />,
  ));
  const panel = container;
  const findButton = (label: string) => Array.from(panel.querySelectorAll('button'))
    .find((button) => button.textContent === label);
  const click = (label: string) => act(() => findButton(label)!.click());
  return { panel, render, findButton, click, onLoadAllNotes, onCancelAllNotes, onToggleRemote };
}

describe('TaskOverview', () => {
  it('distinguishes selected scope controls and explains empty task states', () => {
    const { panel, render, findButton, click, onLoadAllNotes } = mountTaskOverview();
    render();
    expect(panel.textContent).toContain('No tasks in this note.');
    const searchAllNotes = findButton('Search all notes')!;
    expect(searchAllNotes.getAttribute('aria-pressed')).toBe('false');
    expect(searchAllNotes.className).toContain('transition-');

    click('Search all notes');
    render({ status: 'ready', lectureId: 'lecture-current', hits: [] });
    const currentNoteOnly = findButton('Current note only')!;
    expect(currentNoteOnly.getAttribute('aria-pressed')).toBe('true');
    expect(currentNoteOnly.style.backgroundColor).toBe('var(--accent)');
    expect(panel.textContent).toContain('No tasks found in other notes.');
    expect(onLoadAllNotes).toHaveBeenCalledExactlyOnceWith('lecture-current');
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
    const { panel, render, findButton, click, onLoadAllNotes, onCancelAllNotes, onToggleRemote } = mountTaskOverview();
    render();
    click('Search all notes');
    render({ status: 'ready', lectureId: 'lecture-current', hits: [hit] });
    expect(panel.textContent).toContain('Prepare exam notes');
    expect(panel.textContent).toContain('Previous lecture');
    await act(async () => findButton('Complete')!.click());
    expect(onToggleRemote).toHaveBeenCalledWith(hit, 1);

    render({ status: 'error', lectureId: 'lecture-current' });
    expect(panel.textContent).toContain('Could not load tasks from other notes.');
    expect(panel.textContent).not.toContain('Prepare exam notes');
    expect(panel.textContent).not.toContain('No tasks found in other notes.');

    render({ status: 'ready', lectureId: 'lecture-current', hits: [hit] }, false);
    expect(onCancelAllNotes).toHaveBeenCalledOnce();
    expect(panel.textContent).toBe('');
    render();
    expect(findButton('Search all notes')?.getAttribute('aria-pressed')).toBe('false');
    expect(onLoadAllNotes).toHaveBeenCalledOnce();
  });
});
