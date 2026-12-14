// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NoteBlock, SearchHit } from '../bridge-client/types';
import { PRIVATE_NOTES_CHANGED, privateNoteKey, setPrivateNote } from '../shared/notePrivacy';
import { TaskOverview, type AllNoteTaskSearch } from './TaskOverview';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
  localStorage.removeItem(privateNoteKey('lecture-current'));
  localStorage.removeItem(privateNoteKey('lecture-old'));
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
    blocks: readonly NoteBlock[] = [],
  ) => act(() => root!.render(
    <TaskOverview
      blocks={blocks}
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
    const allNotes = findButton('All notes')!;
    expect(allNotes.getAttribute('aria-pressed')).toBe('false');
    expect(allNotes.className).toContain('transition-');

    click('All notes');
    render({ status: 'ready', lectureId: 'lecture-current', hits: [] });
    expect(findButton('All notes')).toBe(allNotes);
    expect(allNotes.getAttribute('aria-pressed')).toBe('true');
    expect(allNotes.style.backgroundColor).toBe('var(--accent)');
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
    click('All notes');
    render({ status: 'ready', lectureId: 'lecture-current', hits: [hit] });
    expect(panel.textContent).toContain('Prepare exam notes');
    expect(panel.textContent).toContain('Previous lecture');
    expect(findButton('Complete')?.className).toContain('min-w-[88px]');
    const lectureBadge = [...panel.querySelectorAll('span')]
      .find((span) => span.textContent === 'Previous lecture');
    expect(lectureBadge?.className).toContain('rounded-full');
    expect(lectureBadge?.className).toContain('border-[var(--border-hairline)]');
    await act(async () => findButton('Complete')!.click());
    expect(onToggleRemote).toHaveBeenCalledWith(hit, 1);

    const showCompleted = findButton('Show completed')!;
    expect(showCompleted.getAttribute('aria-pressed')).toBe('false');
    click('Show completed');
    expect(findButton('Show completed')).toBe(showCompleted);
    expect(showCompleted.getAttribute('aria-pressed')).toBe('true');
    render({
      status: 'ready',
      lectureId: 'lecture-current',
      hits: [{ ...hit, snippet: hit.snippet.replace('[ ]', '[x]') }],
    });
    expect(findButton('Done')?.className).toContain('min-w-[88px]');
    expect(panel.querySelector('.line-through')?.textContent).toContain('Prepare exam notes');
    expect(panel.querySelector('.line-through')?.textContent).not.toContain('Previous lecture');

    await act(async () => setPrivateNote(hit.lectureId, hit.blockId, true));
    expect(panel.textContent).not.toContain('Prepare exam notes');
    expect(findButton('Complete')).toBeUndefined();

    render({ status: 'error', lectureId: 'lecture-current' });
    expect(panel.textContent).toContain('Could not load tasks from other notes.');
    expect(panel.textContent).not.toContain('Prepare exam notes');
    expect(panel.textContent).not.toContain('No tasks found in other notes.');

    render({ status: 'ready', lectureId: 'lecture-current', hits: [hit] }, false);
    expect(onCancelAllNotes).toHaveBeenCalledOnce();
    expect(panel.textContent).toBe('');
    render();
    expect(findButton('All notes')?.getAttribute('aria-pressed')).toBe('false');
    expect(onLoadAllNotes).toHaveBeenCalledOnce();
  });

  it('omits inherited private and retracted tasks and hides local tasks if privacy cannot be read', async () => {
    const publicTask: NoteBlock = {
      id: 'public-task', lectureId: 'lecture-current', sortKey: 'a0',
      type: 'paragraph', contentMd: '- [ ] Public task', codeLang: null,
      calloutKind: null, audioStartMs: 0, audioEndMs: 0, status: 'stable',
      supersededBy: null, revision: 1, updatedAt: 0,
    };
    const blocks: NoteBlock[] = [
      publicTask,
      { ...publicTask, id: 'old', status: 'retracted', contentMd: '- [ ] Retracted task', supersededBy: 'replacement' },
      { ...publicTask, id: 'replacement', contentMd: '- [ ] Private replacement' },
    ];
    await setPrivateNote(publicTask.lectureId, 'old', true);
    const { panel, render } = mountTaskOverview();
    render({ status: 'idle' }, false, blocks);
    expect(panel.textContent).toContain('Public task');
    expect(panel.textContent).not.toMatch(/Retracted task|Private replacement/);

    act(() => {
      localStorage.setItem(privateNoteKey(publicTask.lectureId), 'invalid JSON');
      window.dispatchEvent(new Event(PRIVATE_NOTES_CHANGED));
    });
    expect(panel.textContent).toBe('');
  });
});
