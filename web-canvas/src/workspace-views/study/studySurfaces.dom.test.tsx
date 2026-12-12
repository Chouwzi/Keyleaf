// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Course, Lecture, NoteBlock } from '../../bridge-client/types';
import type { CourseQaAnswer } from '../../bridge-client';
import { AskCoursePanel } from './AskCoursePanel';
import { StudyPanel } from './StudyPanel';
import { STUDY_PROGRESS_STORAGE_KEY } from './useStudyProgress';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(node);
  });
  return host;
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, val: string) => {
      map.set(key, val);
    },
  };
}

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: createMemoryStorage(),
  });
});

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
  vi.useRealTimers();
});

let seq = 0;

function block(
  type: NoteBlock['type'],
  contentMd: string,
  audioStartMs: number,
  extra: Partial<NoteBlock> = {},
): NoteBlock {
  seq += 1;
  return {
    id: `b_${seq}`,
    lectureId: 'lec_1',
    sortKey: String(seq).padStart(4, '0'),
    type,
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs,
    audioEndMs: audioStartMs + 5_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1,
    ...extra,
  };
}

const STUDY_BLOCKS: NoteBlock[] = [
  block('h1', 'Balanced Search Trees', 0),
  block(
    'paragraph',
    'An AVL tree keeps the two child subtree heights within one of each other at every node.',
    30_000,
  ),
  block('h2', 'Rotations', 60_000),
  block(
    'paragraph',
    'A rotation reshapes the tree without changing the in-order sequence of its nodes.',
    90_000,
  ),
  block('callout', 'Balance factor is the height of the left subtree minus the right.', 120_000, {
    calloutKind: 'definition',
  }),
];

/** UI text that the repo bans: emoji, native controls, leaked jargon. */
function expectCleanUi(el: HTMLElement) {
  expect(el.querySelector('select')).toBeNull();
  expect(el.querySelector('input[type="checkbox"]')).toBeNull();
  expect(el.querySelector('input[type="radio"]')).toBeNull();
  expect(el.querySelector('input[type="range"]')).toBeNull();
  const text = el.textContent ?? '';
  expect(text).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  for (const banned of ['Payload', 'Chunk', 'Segment', 'Schema', 'Dead-letter', 'NodeView']) {
    expect(text).not.toContain(banned);
  }
}

function tab(el: HTMLElement, label: string): HTMLButtonElement {
  const match = Array.from(el.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
    (node) => node.textContent?.trim() === label,
  );
  expect(match).toBeDefined();
  return match!;
}

/**
 * React reads the native value setter to detect edits; assigning `.value`
 * directly updates that tracker and the change is swallowed. Going through the
 * prototype setter keeps the component's state in sync.
 */
function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype =
    field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  setter?.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function buttonByText(el: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
    (node) => node.textContent?.trim() === label,
  );
}

describe('StudyPanel recall mode', () => {
  it('hides each answer until it is revealed, then covers it again', () => {
    const el = mount(
      <StudyPanel lectureId="lec_1" lectureTitle="Balanced Search Trees" blocks={STUDY_BLOCKS} />,
    );

    expect(el.querySelector('[role="tablist"][aria-label="Study view"]')).not.toBeNull();
    expect(tab(el, 'Recall').getAttribute('aria-selected')).toBe('true');

    // The answer text exists in the DOM but the reveal control is collapsed.
    const reveal = buttonByText(el, 'Reveal answer');
    expect(reveal).toBeDefined();
    expect(reveal!.getAttribute('aria-expanded')).toBe('false');
    expect(el.textContent).not.toContain('An AVL tree keeps the two child');

    act(() => {
      reveal!.click();
    });

    const cover = buttonByText(el, 'Cover answer');
    expect(cover).toBeDefined();
    expect(cover!.getAttribute('aria-expanded')).toBe('true');
    expect(el.textContent).toContain('An AVL tree keeps the two child');

    act(() => {
      cover!.click();
    });
    expect(el.textContent).not.toContain('An AVL tree keeps the two child');
    expect(buttonByText(el, 'Reveal answer')).toBeDefined();

    expectCleanUi(el);
  });

  it('seeks the audio when a timestamp is pressed', () => {
    const onSeek = vi.fn();
    const el = mount(
      <StudyPanel
        lectureId="lec_1"
        lectureTitle="Balanced Search Trees"
        blocks={STUDY_BLOCKS}
        onSeekAudio={onSeek}
      />,
    );

    const stamp = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find((node) =>
      node.getAttribute('aria-label')?.startsWith('Play from '),
    );
    expect(stamp).toBeDefined();
    act(() => {
      stamp!.click();
    });
    expect(onSeek).toHaveBeenCalledWith('lec_1', expect.any(Number));
  });

  it('shows a plain empty state instead of a blank panel', () => {
    const el = mount(<StudyPanel lectureId="lec_1" lectureTitle="Empty" blocks={[]} />);
    expect(el.textContent).toContain('Add a few notes and the recall prompts appear here.');
    expect(el.textContent).toContain('no saved notes to study yet');
  });

  it('exposes proper tab semantics and arrow-key navigation', () => {
    const el = mount(
      <StudyPanel lectureId="lec_1" lectureTitle="Balanced Search Trees" blocks={STUDY_BLOCKS} />,
    );

    const tabs = Array.from(el.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(3);
    // Roving tabIndex: only the selected tab is in the tab order.
    expect(tabs.map((node) => node.tabIndex)).toEqual([0, -1, -1]);
    for (const node of tabs) {
      expect(node.getAttribute('aria-controls')).toBeTruthy();
    }

    const list = el.querySelector('[role="tablist"]') as HTMLElement;
    act(() => {
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(tab(el, 'Cards').getAttribute('aria-selected')).toBe('true');
    expect(tab(el, 'Cards').tabIndex).toBe(0);
    expect(tab(el, 'Recall').tabIndex).toBe(-1);

    const panel = el.querySelector('[role="tabpanel"]') as HTMLElement;
    expect(panel.getAttribute('aria-labelledby')).toBe(tab(el, 'Cards').id);

    act(() => {
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(tab(el, 'Recall').getAttribute('aria-selected')).toBe('true');

    act(() => {
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(tab(el, 'Practice').getAttribute('aria-selected')).toBe('true');
  });
});

describe('StudyPanel cards', () => {
  it('reveals the back, grades it, and persists the schedule', () => {
    const el = mount(
      <StudyPanel lectureId="lec_1" lectureTitle="Balanced Search Trees" blocks={STUDY_BLOCKS} />,
    );
    act(() => {
      tab(el, 'Cards').click();
    });

    const show = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (node) => node.textContent?.trim() === 'Show answer',
    );
    expect(show).toBeDefined();
    act(() => {
      show!.click();
    });

    const grade = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (node) => node.textContent?.trim() === 'Easy',
    );
    expect(grade).toBeDefined();
    act(() => {
      grade!.click();
    });

    const stored = window.localStorage.getItem(STUDY_PROGRESS_STORAGE_KEY);
    expect(stored).toBeTruthy();
    const parsed = JSON.parse(stored!) as Record<string, { lastGrade: string }>;
    expect(Object.values(parsed).some((entry) => entry.lastGrade === 'easy')).toBe(true);

    expect(el.textContent).toContain('Review in');
  });

  it('exports a tab separated deck through a download link', () => {
    const createObjectURL = vi.fn(() => 'blob:deck');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const el = mount(
      <StudyPanel lectureId="lec_1" lectureTitle="Balanced Search Trees" blocks={STUDY_BLOCKS} />,
    );
    act(() => {
      tab(el, 'Cards').click();
    });

    const exportButton = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (node) => node.textContent?.includes('Export to Anki'),
    );
    expect(exportButton).toBeDefined();
    act(() => {
      exportButton!.click();
    });

    expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain('Saved for Anki');

    expectCleanUi(el);
  });

  it('reports the card count without native controls', () => {
    const el = mount(
      <StudyPanel lectureId="lec_1" lectureTitle="Balanced Search Trees" blocks={STUDY_BLOCKS} />,
    );
    act(() => {
      tab(el, 'Cards').click();
    });
    expect(el.textContent).toMatch(/\d+ cards?/);
    expectCleanUi(el);
  });
});

describe('StudyPanel practice', () => {
  function openPractice(blocks: NoteBlock[] = STUDY_BLOCKS) {
    const onHints = vi.fn().mockResolvedValue(['Re-read the rotation paragraph.']);
    const el = mount(
      <StudyPanel
        lectureId="lec_1"
        lectureTitle="Balanced Search Trees"
        blocks={blocks}
        onRequestHints={onHints}
      />,
    );
    act(() => {
      tab(el, 'Practice').click();
    });
    return { el, onHints };
  }

  it('walks a wrong attempt through hints before the solution', async () => {
    const { el } = openPractice();

    const input = el.querySelector('textarea') as HTMLTextAreaElement;
    expect(input).not.toBeNull();
    act(() => {
      typeInto(input, 'not sure at all');
    });

    const check = buttonByText(el, 'Check answer');
    act(() => {
      check!.click();
    });

    const text = el.textContent ?? '';
    expect(text).toContain('Hint 1:');
    expect(text).toContain('Listen again around 00:30');
    // The second rung stays covered until the learner asks for it.
    expect(text).not.toContain('Hint 2:');
    expect(buttonByText(el, 'Next hint')).toBeDefined();
    expect(buttonByText(el, 'Show solution')).toBeUndefined();

    expectCleanUi(el);

    act(() => {
      buttonByText(el, 'Next hint')!.click();
    });
    expect(el.textContent).toContain('Hint 2:');
    // The ladder is exhausted, so the solution becomes reachable.
    expect(buttonByText(el, 'Show solution')).toBeDefined();
    act(() => {
      buttonByText(el, 'Show solution')!.click();
    });
    expect(el.textContent).toContain('An AVL tree keeps the two child');
  });

  it('accepts a correct attempt in the learner words', () => {
    const { el } = openPractice();
    const input = el.querySelector('textarea') as HTMLTextAreaElement;
    const prompt = input.getAttribute('aria-label') ?? '';
    expect(prompt.startsWith('Answer for: ')).toBe(true);

    act(() => {
      typeInto(
        input,
        'An AVL tree keeps the two child subtree heights within one of each other at every node.',
      );
    });
    const check = buttonByText(el, 'Check answer');
    act(() => {
      check!.click();
    });
    expect(el.textContent).toContain('That matches the session');
  });

  it('shows a plain state when there is nothing to practise', () => {
    const el = mount(<StudyPanel lectureId="lec_1" lectureTitle="Empty" blocks={[]} />);
    act(() => {
      tab(el, 'Practice').click();
    });
    expect(el.textContent).toContain('Practice questions need at least one saved note.');
  });
});

describe('StudyPanel session switching', () => {
  const OTHER_BLOCKS: NoteBlock[] = [
    block('h1', 'Graph Traversal', 0),
    block(
      'paragraph',
      'Breadth first search visits every neighbour before going a level deeper.',
      10_000,
    ),
  ];

  function rerender(node: React.ReactElement) {
    act(() => {
      root!.render(node);
    });
  }

  it('drops a revealed answer when the session changes', () => {
    const el = mount(
      <StudyPanel lectureId="lec_1" lectureTitle="Balanced Search Trees" blocks={STUDY_BLOCKS} />,
    );

    act(() => {
      buttonByText(el, 'Reveal answer')!.click();
    });
    expect(el.textContent).toContain('An AVL tree keeps the two child');

    rerender(
      <StudyPanel lectureId="lec_2" lectureTitle="Graph Traversal" blocks={OTHER_BLOCKS} />,
    );

    // The previous session's revealed answer must not survive the switch.
    expect(el.textContent).not.toContain('An AVL tree keeps the two child');
    expect(buttonByText(el, 'Reveal answer')).toBeDefined();
    expect(el.textContent).toContain('Graph Traversal');
  });

  it('resets the practice answers and hints when the session changes', () => {
    const onHints = vi.fn().mockResolvedValue(['Look at the traversal order again.']);
    const el = mount(
      <StudyPanel
        lectureId="lec_1"
        lectureTitle="Balanced Search Trees"
        blocks={STUDY_BLOCKS}
        onRequestHints={onHints}
      />,
    );
    act(() => {
      tab(el, 'Practice').click();
    });
    const input = el.querySelector('textarea') as HTMLTextAreaElement;
    act(() => {
      typeInto(input, 'not sure at all');
    });
    act(() => {
      buttonByText(el, 'Check answer')!.click();
    });
    expect(el.textContent).toContain('Hint 1:');

    rerender(
      <StudyPanel
        lectureId="lec_2"
        lectureTitle="Graph Traversal"
        blocks={OTHER_BLOCKS}
        onRequestHints={onHints}
      />,
    );

    // A new session starts from a blank practice row.
    expect(el.textContent).not.toContain('Hint 1:');
    expect((el.querySelector('textarea') as HTMLTextAreaElement).value).toBe('');
  });

  it('ignores a deck that arrives after the session changed', async () => {
    let resolveDeck: ((cards: never[]) => void) | null = null;
    const onRequestCards = vi.fn(
      () =>
        new Promise<never[]>((resolve) => {
          resolveDeck = resolve;
        }),
    );
    const el = mount(
      <StudyPanel
        lectureId="lec_1"
        lectureTitle="Balanced Search Trees"
        blocks={STUDY_BLOCKS}
        onRequestCards={onRequestCards as never}
      />,
    );
    act(() => {
      tab(el, 'Cards').click();
    });
    await act(async () => {
      buttonByText(el, 'New deck')!.click();
      await Promise.resolve();
    });
    expect(onRequestCards).toHaveBeenCalledWith('lec_1');

    // Switch session while the old deck request is still in flight.
    rerender(
      <StudyPanel
        lectureId="lec_2"
        lectureTitle="Graph Traversal"
        blocks={OTHER_BLOCKS}
        onRequestCards={onRequestCards as never}
      />,
    );

    await act(async () => {
      resolveDeck!([
        {
          id: 'stale_card',
          lectureId: 'lec_1',
          front: 'Stale question from the previous session',
          back: 'Stale answer',
          startMs: 0,
          tags: ['concept'],
        },
      ] as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    // The stale deck must not overwrite the session now on screen.
    expect(el.textContent).not.toContain('Stale question from the previous session');
    expect(el.textContent).toContain('Graph Traversal');
    // The loading state was released by the reset, not left spinning.
    expect(buttonByText(el, 'New deck')).toBeDefined();
  });
});

const COURSE: Course = {
  id: 'course_os',
  title: 'Operating Systems',
  colorHex: '#0F766E',
  glossaryHint: '',
  createdAt: 1,
  updatedAt: 1,
};

const COURSE_LECTURES: Lecture[] = [
  {
    id: 'lec_page',
    courseId: 'course_os',
    title: 'Paging',
    startedAt: 1_700_000_000_000,
    endedAt: null,
    durationMs: 600_000,
    audioPath: 'local',
    status: 'COMPLETED',
  },
  {
    id: 'lec_sched',
    courseId: 'course_os',
    title: 'Scheduling',
    startedAt: 1_700_100_000_000,
    endedAt: null,
    durationMs: 600_000,
    audioPath: 'local',
    status: 'COMPLETED',
  },
  {
    id: 'lec_other',
    courseId: 'course_net',
    title: 'Routing',
    startedAt: 1_700_200_000_000,
    endedAt: null,
    durationMs: 600_000,
    audioPath: 'local',
    status: 'COMPLETED',
  },
];

function courseAnswer(): CourseQaAnswer {
  return {
    answerMd: 'Paging maps addresses to frames; the scheduler then picks a runnable task.',
    sources: [
      {
        lectureId: 'lec_page',
        lectureTitle: 'Paging',
        blockId: 'b_page',
        audioStartMs: 65_000,
        snippet: 'Pages map addresses to frames.',
      },
      {
        lectureId: 'lec_sched',
        lectureTitle: 'Scheduling',
        blockId: 'b_sched',
        audioStartMs: 125_000,
        snippet: 'The scheduler picks a runnable task.',
      },
    ],
    lectureIds: ['lec_page', 'lec_sched'],
  };
}

describe('AskCoursePanel', () => {
  it('counts only the sessions in this course', () => {
    const el = mount(
      <AskCoursePanel
        course={COURSE}
        lectures={COURSE_LECTURES}
        onAskCourse={vi.fn().mockResolvedValue(courseAnswer())}
      />,
    );
    expect(el.textContent).toContain('2 sessions');
    expect(el.textContent).toContain('Operating Systems');
    expectCleanUi(el);
  });

  it('asks a starter question and cites the source session and timestamp', async () => {
    const onAskCourse = vi.fn().mockResolvedValue(courseAnswer());
    const onOpenCitation = vi.fn();
    const el = mount(
      <AskCoursePanel
        course={COURSE}
        lectures={COURSE_LECTURES}
        onAskCourse={onAskCourse}
        onOpenCitation={onOpenCitation}
      />,
    );

    const starter = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (node) => node.textContent?.trim() === 'Compare the sessions',
    );
    expect(starter).toBeDefined();

    await act(async () => {
      starter!.click();
      await Promise.resolve();
    });

    expect(onAskCourse).toHaveBeenCalledWith('course_os', expect.stringContaining('Compare'));
    expect(el.textContent).toContain('Paging');

    const citations = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).filter(
      (node) => node.getAttribute('aria-label')?.startsWith('Open '),
    );
    expect(citations).toHaveLength(2);
    expect(citations[0]!.textContent).toContain('01:05');
    expect(citations[1]!.textContent).toContain('02:05');

    act(() => {
      citations[1]!.click();
    });
    expect(onOpenCitation).toHaveBeenCalledWith(
      expect.objectContaining({ lectureId: 'lec_sched', audioStartMs: 125_000 }),
    );

    expectCleanUi(el);
  });

  it('sends a typed question and clears the input', async () => {
    const onAskCourse = vi.fn().mockResolvedValue(courseAnswer());
    const el = mount(
      <AskCoursePanel course={COURSE} lectures={COURSE_LECTURES} onAskCourse={onAskCourse} />,
    );

    const input = el.querySelector('input') as HTMLInputElement;
    expect(input).not.toBeNull();
    act(() => {
      typeInto(input, 'How does paging interact with scheduling?');
    });

    const form = el.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(onAskCourse).toHaveBeenCalledWith('course_os', 'How does paging interact with scheduling?');
    expect((el.querySelector('input') as HTMLInputElement).value).toBe('');
  });

  it('shows a plain error and keeps the question for a retry', async () => {
    const onAskCourse = vi.fn().mockRejectedValue(new Error('Network down.'));
    const el = mount(
      <AskCoursePanel course={COURSE} lectures={COURSE_LECTURES} onAskCourse={onAskCourse} />,
    );

    const input = el.querySelector('input') as HTMLInputElement;
    act(() => {
      typeInto(input, 'What is paging?');
    });
    const form = el.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(el.querySelector('[role="alert"]')).not.toBeNull();
    expect((el.querySelector('input') as HTMLInputElement).value).toBe('What is paging?');
  });

  it('disables starter questions when the course has no sessions', () => {
    const el = mount(
      <AskCoursePanel
        course={COURSE}
        lectures={[COURSE_LECTURES[2]!]}
        onAskCourse={vi.fn()}
      />,
    );
    expect(el.textContent).toContain('no sessions with notes yet');
    const starter = Array.from(el.querySelectorAll<HTMLButtonElement>('button')).find(
      (node) => node.textContent?.trim() === 'Compare the sessions',
    );
    expect(starter!.disabled).toBe(true);
  });

  it('renders bullets and formulas instead of raw markup', async () => {
    const answer: CourseQaAnswer = {
      answerMd:
        'Paging and scheduling meet in three places:\n\n- Paging faults block the task.\n- The scheduler then picks another.\n\nThe wait time is $W = W_0 + \\frac{q}{\\mu}$.',
      sources: [],
      lectureIds: ['lec_page'],
    };
    const el = mount(
      <AskCoursePanel
        course={COURSE}
        lectures={COURSE_LECTURES}
        onAskCourse={vi.fn().mockResolvedValue(answer)}
      />,
    );
    const starter = buttonByText(el, 'Compare the sessions');
    await act(async () => {
      starter!.click();
      await Promise.resolve();
    });

    expect(el.querySelectorAll('li')).toHaveLength(2);
    expect(el.textContent).toContain('Paging faults block the task.');
    // The formula markers are gone and the rendered math is in the DOM.
    expect(el.textContent).not.toContain('$W = W_0');
    expect(el.querySelector('.katex')).not.toBeNull();
    // Bullet markers from the raw markdown must not leak through.
    expect(el.textContent).not.toContain('- Paging faults');
  });

  it('discards an answer that lands after the course changed', async () => {
    let resolveAnswer: ((value: CourseQaAnswer) => void) | null = null;
    const onAskCourse = vi.fn(
      () =>
        new Promise<CourseQaAnswer>((resolve) => {
          resolveAnswer = resolve;
        }),
    );
    const el = mount(
      <AskCoursePanel course={COURSE} lectures={COURSE_LECTURES} onAskCourse={onAskCourse} />,
    );
    const starter = buttonByText(el, 'Compare the sessions');
    await act(async () => {
      starter!.click();
      await Promise.resolve();
    });

    // Switch course while the first answer is still in flight.
    const other: Course = { ...COURSE, id: 'course_net', title: 'Networking' };
    act(() => {
      root!.render(
        <AskCoursePanel course={other} lectures={COURSE_LECTURES} onAskCourse={onAskCourse} />,
      );
    });

    await act(async () => {
      resolveAnswer!(courseAnswer());
      await Promise.resolve();
      await Promise.resolve();
    });

    // The old course's answer must not appear under the new course.
    expect(el.textContent).toContain('Networking');
    expect(el.textContent).not.toContain('Paging maps addresses to frames');
  });
});
