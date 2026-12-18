import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deleteLectureVisuals } from '../shared/lectureVisualStorage';
import { BrowserLiveHostLink } from './browserLiveHostLink';
import { createHostRuntime } from './hostRuntime';
import { NotebookStore } from './notebookStore';

vi.mock('../shared/lectureVisualStorage', () => ({ deleteLectureVisuals: vi.fn(async () => {}) }));

let store: NotebookStore;
let lectureId: string;
let runtime: ReturnType<typeof createHostRuntime>;

beforeEach(() => {
  store = new NotebookStore({ seedDemo: false });
  const course = store.saveCourse({ title: 'Course', colorHex: '#2563eb' });
  lectureId = store.createLecture(course.id).id;
  store.updateLecture(lectureId, { status: 'COMPLETED', endedAt: 2 });
  runtime = createHostRuntime(new BrowserLiveHostLink({ store }));
});

afterEach(() => {
  runtime.dispose();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('deletes the attachment collection for the removed lecture only', async () => {
  vi.stubGlobal('indexedDB', {});
  runtime.start();
  const reply = await runtime.submit('notebook.deleteLecture', { lectureId });
  expect(reply.ok).toBe(true);
  expect(deleteLectureVisuals).toHaveBeenCalledExactlyOnceWith([lectureId]);
  expect(store.getLectures()).toHaveLength(0);
});

it.each(['svg', ' SVG+XML ', 'XML+SVG', 'chart', 'chart-json'])(
  'inserts an extracted format labeled %s as plain code ahead of later notes',
  (language) => {
    store.applyUserCreateBlock({ lectureId, type: 'paragraph', contentMd: 'Later note', audioStartMs: 2500 });
    runtime.start();
    runtime.addLectureVisualNote!(lectureId, 'code', 'example content', 0, language);
    const blocks = store.getBlocks(lectureId);
    expect(blocks.map(({ contentMd }) => contentMd)).toEqual(['example content', 'Later note']);
    expect(blocks[0]).toMatchObject({ type: 'code', codeLang: 'text', audioStartMs: 0 });
    expect(runtime.read().document.blocks).toEqual(blocks);
  },
);
