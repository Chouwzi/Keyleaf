import { afterEach, beforeEach, expect, it } from 'vitest';
import type { BrowserAudioSessionCallbacks } from './live-browser/pcAudioEngine';
import { BrowserLiveHostLink } from './browserLiveHostLink';
import { createHostRuntime } from './hostRuntime';
import { NotebookStore } from './notebookStore';

let store: NotebookStore;
let link: BrowserLiveHostLink;
let runtime: ReturnType<typeof createHostRuntime>;
let callbacks: BrowserAudioSessionCallbacks;

beforeEach(() => {
  store = new NotebookStore({ seedDemo: false });
  store.saveCourse({ title: 'Markers', colorHex: '#2563eb' });
  link = new BrowserLiveHostLink({
    store,
    audioSessionFactory: (nextCallbacks) => {
      callbacks = nextCallbacks;
      return { start: async () => {}, pause: () => {}, resume: async () => {}, stop: async () => null };
    },
  });
  runtime = createHostRuntime(link);
  runtime.start();
});

afterEach(() => runtime.dispose());

it('timestamps browser quick marks at the active recording position', async () => {
  const course = store.getCourses()[0]!;
  const started = await runtime.submit('capture.start', { courseId: course.id });
  expect(started.ok).toBe(true);
  const lectureId = runtime.read().capture.lectureId;
  expect(lectureId).toBeTruthy();

  callbacks.onLevel(-20, 42_000);
  const created = await runtime.submit('notebook.createBlock', {
    lectureId: lectureId!,
    afterBlockId: null,
    type: 'callout',
    calloutKind: 'note',
    contentMd: 'Key Point · 00:42',
  });

  expect(created.ok).toBe(true);
  expect(store.getBlocks(lectureId!).at(-1)).toMatchObject({ audioStartMs: 42_000, audioEndMs: 42_000 });
});

it('preserves quick mark timestamps while paused and after resume, then stops stamping when capture ends', async () => {
  const course = store.getCourses()[0]!;
  const started = await runtime.submit('capture.start', { courseId: course.id });
  expect(started.ok).toBe(true);
  const lectureId = runtime.read().capture.lectureId!;

  const createQuickMark = (contentMd: string) =>
    runtime.submit('notebook.createBlock', {
      lectureId,
      afterBlockId: null,
      type: 'callout',
      calloutKind: 'note',
      contentMd,
    });

  callbacks.onLevel(-20, 42_000);
  await runtime.submit('capture.pause', { lectureId });
  const pausedMark = await createQuickMark('Paused marker');
  expect(pausedMark.ok).toBe(true);
  expect(store.getBlocks(lectureId).at(-1)).toMatchObject({ audioStartMs: 42_000, audioEndMs: 42_000 });

  await runtime.submit('capture.resume', { lectureId });
  callbacks.onLevel(-20, 51_000);
  const resumedMark = await createQuickMark('Resumed marker');
  expect(resumedMark.ok).toBe(true);
  expect(store.getBlocks(lectureId).at(-1)).toMatchObject({ audioStartMs: 51_000, audioEndMs: 51_000 });

  await runtime.submit('capture.stop', { lectureId });
  const stoppedMark = await createQuickMark('Stopped marker');
  expect(stoppedMark.ok).toBe(true);
  expect(store.getBlocks(lectureId).at(-1)).toMatchObject({ audioStartMs: 0, audioEndMs: 0 });
});
