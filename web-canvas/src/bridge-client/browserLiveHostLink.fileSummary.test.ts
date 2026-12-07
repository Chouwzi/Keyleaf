import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserLiveHostLink } from './browserLiveHostLink';
import { createHostRuntime } from './hostRuntime';
import { summarizeFileAsNotes } from './live-browser/pcFileSummary';
import type { SanitizedPcOp } from './live-browser/pcAiPipeline';
import { NotebookStore } from './notebookStore';

vi.mock('./live-browser/pcFileSummary', () => ({ summarizeFileAsNotes: vi.fn() }));

const summarize = vi.mocked(summarizeFileAsNotes);
const imported: SanitizedPcOp = {
  kind: 'append', type: 'h2', contentMd: 'Summary: lecture.pdf', codeLang: null,
  calloutKind: null, audioStartMs: 0, audioEndMs: 0, status: 'stable',
};

let store: NotebookStore;
let lectureId: string;
let link: BrowserLiveHostLink;

beforeEach(() => {
  summarize.mockReset();
  store = new NotebookStore({ seedDemo: false });
  const course = store.saveCourse({ title: 'Course', colorHex: '#2563eb' });
  lectureId = store.createLecture(course.id).id;
  link = new BrowserLiveHostLink({ store });
});

afterEach(() => link.dispose());

it('commits imported notes through the browser runtime and retains the session title', async () => {
  const runtime = createHostRuntime(link);
  runtime.start();
  summarize.mockResolvedValue([imported]);
  const onProgress = vi.fn();
  try {
    await runtime.importLectureFile!(lectureId, new File(['pdf'], 'lecture.pdf'), new AbortController().signal, onProgress);
    expect(store.getBlocks(lectureId).map((block) => block.contentMd)).toEqual([imported.contentMd]);
    expect(runtime.read().document.blocks.map((block) => block.contentMd)).toEqual([imported.contentMd]);
    expect(store.getLectures().find((lecture) => lecture.id === lectureId)?.title).toBe('Session 1');
    expect(onProgress).toHaveBeenLastCalledWith({ stage: 'saving' });
  } finally {
    runtime.dispose();
  }
});

it('never saves a summary after its session is deleted while waiting', async () => {
  let finish!: (notes: SanitizedPcOp[]) => void;
  summarize.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const pending = link.importLectureFile(lectureId, new File(['pdf'], 'lecture.pdf'), new AbortController().signal);
  store.deleteLecture(lectureId);
  finish([imported]);
  await expect(pending).rejects.toThrow('This session is no longer available.');
  expect(store.getBlocks(lectureId)).toEqual([]);
});

it('never saves a summary that finishes after cancellation', async () => {
  const controller = new AbortController();
  summarize.mockImplementation(async () => {
    controller.abort();
    return [imported];
  });
  const onProgress = vi.fn();
  await expect(link.importLectureFile(lectureId, new File(['pdf'], 'lecture.pdf'), controller.signal, onProgress))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(store.getBlocks(lectureId)).toEqual([]);
  expect(onProgress).not.toHaveBeenCalled();
});
