import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BrowserLiveHostLink } from './browserLiveHostLink';
import type {
  DocumentProjection,
  HostToWebFrame,
  IntentReply,
  NotebookStatePatchFrame,
} from './hostLink';
import { InMemoryHostLink } from './inMemoryHostLink';
import { NotebookStore } from './notebookStore';

function isReply(frame: HostToWebFrame, intentId: string): frame is IntentReply {
  return frame.frame === 'intent_res' && frame.intentId === intentId;
}

function isNotebookReset(frame: HostToWebFrame): frame is NotebookStatePatchFrame {
  return frame.frame === 'state_patch' && frame.domain === 'notebook' && frame.kind === 'reset';
}

describe('BrowserLiveHostLink — notebook.renameLecture', () => {
  let store: NotebookStore;
  let lectureId: string;
  let link: BrowserLiveHostLink;
  let frames: HostToWebFrame[];
  let unsubscribe: () => void;

  beforeEach(() => {
    store = new NotebookStore({ seedDemo: false });
    const course = store.saveCourse({ title: 'Course', colorHex: '#2563eb' });
    lectureId = store.createLecture(course.id).id;
    link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: () => ({
        async start() {},
        pause() {},
        async resume() {},
        async stop() {
          return null;
        },
      }),
    });
    frames = [];
    unsubscribe = link.subscribe((frame) => {
      frames.push(frame);
    });
  });

  afterEach(() => {
    unsubscribe();
    link.dispose();
  });

  const rename = (id: string, title: string, intentId = 'op_rename_1') =>
    link.send({
      frame: 'intent_req',
      intentId,
      domain: 'notebook',
      op: 'notebook.renameLecture',
      payload: { lectureId: id, title },
    });

  it('renames a lecture, trims trailing space after 120-char cap, and emits intent_res + notebook state_patch', () => {
    rename(lectureId, `  ${'a'.repeat(119)}   extra words  `, 'op_rename_ok');

    const reply = frames.find((f) => isReply(f, 'op_rename_ok'));
    expect(reply).toMatchObject({ frame: 'intent_res', intentId: 'op_rename_ok', ok: true });

    const reset = frames.find(isNotebookReset);
    expect(reset).toBeDefined();
    const doc = reset!.patch as DocumentProjection;
    const updated = doc.lectures.find((lecture) => lecture.id === lectureId);
    expect(updated?.title).toBe('a'.repeat(119));
    expect(store.getLectures().find((lecture) => lecture.id === lectureId)?.title).toBe('a'.repeat(119));
  });

  it('rejects a blank title with VALIDATION_ERROR intent_res and emits no state_patch', () => {
    const before = store.getLectures().find((lecture) => lecture.id === lectureId)?.title;
    rename(lectureId, '   \t\n ', 'op_rename_blank');

    const reply = frames.find((f) => isReply(f, 'op_rename_blank'));
    expect(reply).toMatchObject({
      frame: 'intent_res',
      intentId: 'op_rename_blank',
      ok: false,
      error: { code: 'VALIDATION_ERROR' },
    });
    expect(frames.some(isNotebookReset)).toBe(false);
    expect(store.getLectures().find((lecture) => lecture.id === lectureId)?.title).toBe(before);
  });

  it('reports NOT_FOUND intent_res for an unknown lecture id', () => {
    rename('l_missing', 'Renamed', 'op_rename_missing');

    const reply = frames.find((f) => isReply(f, 'op_rename_missing'));
    expect(reply).toMatchObject({
      frame: 'intent_res',
      intentId: 'op_rename_missing',
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    expect(frames.some(isNotebookReset)).toBe(false);
    expect(store.getLectures().some((lecture) => lecture.id === 'l_missing')).toBe(false);
  });
});

describe('InMemoryHostLink — notebook.renameLecture parity', () => {
  it('handles valid rename (with 120-char trimEnd), blank title VALIDATION_ERROR, and missing lecture NOT_FOUND', () => {
    const link = new InMemoryHostLink({ autoInstallHook: false, seedDemo: true });
    const frames: HostToWebFrame[] = [];
    const unsubscribe = link.subscribe((frame) => {
      frames.push(frame);
    });

    try {
      link.send({ frame: 'intent_req', intentId: 'op_ready', domain: 'notebook', op: 'notebook.ready', payload: {} });
      const initialReset = frames.find(isNotebookReset);
      const lectureId = (initialReset!.patch as DocumentProjection).lectures[0]!.id;
      frames.length = 0;

      // 1. Valid rename with collapsed whitespace and trailing-space trim after 120-char cap
      link.send({
        frame: 'intent_req',
        intentId: 'op_mem_rename_ok',
        domain: 'notebook',
        op: 'notebook.renameLecture',
        payload: { lectureId, title: `  ${'b'.repeat(119)}   tail  ` },
      });
      expect(frames.find((f) => isReply(f, 'op_mem_rename_ok'))).toMatchObject({
        frame: 'intent_res',
        intentId: 'op_mem_rename_ok',
        ok: true,
      });
      const renamedReset = frames.find(isNotebookReset);
      expect(renamedReset).toBeDefined();
      const renamedLecture = (renamedReset!.patch as DocumentProjection).lectures.find(
        (l) => l.id === lectureId,
      );
      expect(renamedLecture?.title).toBe('b'.repeat(119));

      // 2. Blank title -> VALIDATION_ERROR
      frames.length = 0;
      link.send({
        frame: 'intent_req',
        intentId: 'op_mem_rename_blank',
        domain: 'notebook',
        op: 'notebook.renameLecture',
        payload: { lectureId, title: '   ' },
      });
      expect(frames.find((f) => isReply(f, 'op_mem_rename_blank'))).toMatchObject({
        frame: 'intent_res',
        intentId: 'op_mem_rename_blank',
        ok: false,
        error: { code: 'VALIDATION_ERROR' },
      });
      expect(frames.some(isNotebookReset)).toBe(false);

      // 3. Unknown lectureId -> NOT_FOUND
      frames.length = 0;
      link.send({
        frame: 'intent_req',
        intentId: 'op_mem_rename_missing',
        domain: 'notebook',
        op: 'notebook.renameLecture',
        payload: { lectureId: 'l_does_not_exist', title: 'Valid Title' },
      });
      expect(frames.find((f) => isReply(f, 'op_mem_rename_missing'))).toMatchObject({
        frame: 'intent_res',
        intentId: 'op_mem_rename_missing',
        ok: false,
        error: { code: 'NOT_FOUND' },
      });
      expect(frames.some(isNotebookReset)).toBe(false);
    } finally {
      unsubscribe();
      link.dispose();
    }
  });
});
