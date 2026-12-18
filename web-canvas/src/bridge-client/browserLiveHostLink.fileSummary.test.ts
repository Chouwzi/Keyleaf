import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decodeMarkdownText, escapeMarkdownText } from '../shared/markdownText';
import { BrowserLiveHostLink } from './browserLiveHostLink';
import { createHostRuntime } from './hostRuntime';
import { summarizeFileAsNotes } from './live-browser/pcFileSummary';
import type { SanitizedPcOp } from './live-browser/pcAiPipeline';
import { NotebookStore } from './notebookStore';
import { CloudSyncClient } from './pwa/cloudSyncClient';

vi.mock('./live-browser/pcFileSummary', () => ({ summarizeFileAsNotes: vi.fn() }));

const summarize = vi.mocked(summarizeFileAsNotes);
const imported: SanitizedPcOp = {
  kind: 'append', type: 'h2', contentMd: escapeMarkdownText('Summary: lecture_01.pdf'), codeLang: null,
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
  store.updateLecture(lectureId, { status: 'COMPLETED', endedAt: 2 });
  link = new BrowserLiveHostLink({
    store,
    audioSessionFactory: () => ({ async start() {}, pause() {}, async resume() {}, async stop() { return null; } }),
  });
});

afterEach(() => link.dispose());

it.each(['pdf', 'docx'])('creates a new lecture with the Home import summary for %s', async (extension) => {
  const courseId = store.getCourses()[0]!.id;
  const runtime = createHostRuntime(link);
  runtime.start();
  try {
    summarize.mockResolvedValue([imported]);
    await runtime.importCourseFile!(courseId, new File(['sample'], 'Unit handout.' + extension), new AbortController().signal);
    const lecture = store.getLectures().find((item) => item.id !== lectureId);
    expect(lecture).toMatchObject({ title: 'Unit handout', courseId, status: 'COMPLETED' });
    expect(store.getBlocks(lecture!.id).map(({ contentMd }) => contentMd)).toContain(imported.contentMd);
    expect(store.getBlocks(lectureId)).toEqual([]);
  } finally {
    runtime.dispose();
  }
});

it('does not leave an empty Home lecture if a document summary fails', async () => {
  summarize.mockRejectedValue(new Error('Gemini unavailable'));
  await expect(link.importCourseFile(store.getCourses()[0]!.id, new File(['pdf'], 'handout.pdf'), new AbortController().signal))
    .rejects.toThrow('Gemini unavailable');
  expect(store.getLectures().map(({ id }) => id)).toEqual([lectureId]);
});

it('syncs the new Home import lecture before its initial and summarized blocks', async () => {
  link.dispose();
  const client = new CloudSyncClient({ baseUrl: 'https://cloud.example', getAuthToken: () => 'test-token' });
  vi.spyOn(client, 'pullOps').mockResolvedValue({ ops: [], latestSeq: 0, hasMore: false });
  let serverSeq = 0;
  const push = vi.spyOn(client, 'pushOps').mockImplementation(async (ops) => ({
    results: ops.map(({ clientOpId }) => ({
      clientOpId, outcome: 'APPLIED', serverSeq: ++serverSeq,
      revision: 1, conflictReason: null, needsRebalance: false,
    })),
    shouldRebalanceLectureIds: [],
    lockedConflicts: [],
  }));
  link = new BrowserLiveHostLink({ store, cloudSyncClient: client });
  await link.notifyCloudAuthChanged(true, 'document-import-test');
  const course = store.saveCourse({ title: 'Sync course', colorHex: '#2563eb' });
  summarize.mockResolvedValue([imported]);
  await link.importCourseFile(course.id, new File(['sample'], 'Handout.docx'), new AbortController().signal);
  const [lecture] = store.getLectures().filter(({ courseId }) => courseId === course.id);
  await vi.waitFor(async () => {
    await link.triggerCloudSync();
    const ops = push.mock.calls.flatMap(([batch]) => batch).filter(({ lectureId }) => lectureId === lecture?.id);
    expect(ops[0]).toMatchObject({ opKind: 'upsert_lecture', payload: { status: 'COMPLETED', title: 'Handout' } });
    expect(ops.some((op) => op.opKind === 'insert_block' && op.payload.contentMd === imported.contentMd)).toBe(true);
    expect(ops.filter((op) => op.opKind === 'upsert_lecture')).toHaveLength(1);
  });
});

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
    expect(store.search('lecture_01.pdf').map(({ snippet }) => decodeMarkdownText(snippet)))
      .toEqual(['Summary: lecture_01.pdf']);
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

it.each(['RECORDING', 'PAUSED'] as const)('does not start an import for a %s session', async (status) => {
  store.updateLecture(lectureId, { status });
  await expect(link.importLectureFile(lectureId, new File(['pdf'], 'lecture.pdf'), new AbortController().signal))
    .rejects.toThrow('Finish recording before summarizing files.');
  expect(summarize).not.toHaveBeenCalled();
});

it('does not save an in-flight summary if recording starts in another session', async () => {
  const runtime = createHostRuntime(link);
  runtime.start();
  let finish!: (notes: SanitizedPcOp[]) => void;
  summarize.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const signal = new AbortController().signal;
  const pending = runtime.importLectureFile!(lectureId, new File(['pdf'], 'lecture.pdf'), signal);
  try {
    const course = store.getCourses()[0]!;
    const started = await runtime.submit('capture.start', { courseId: course.id });
    expect(started.ok).toBe(true);
    expect(store.getLectures().find((lecture) => lecture.id === lectureId)?.status).toBe('COMPLETED');
    finish([imported]);
    await expect(pending).rejects.toThrow('Finish recording before summarizing files.');
    expect(store.getBlocks(lectureId)).toEqual([]);
  } finally {
    runtime.dispose();
  }
});
