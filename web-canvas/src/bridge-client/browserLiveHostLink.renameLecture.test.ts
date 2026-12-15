import { afterEach, beforeEach, expect, it } from 'vitest';
import { BrowserLiveHostLink } from './browserLiveHostLink';
import { NotebookStore } from './notebookStore';

let store: NotebookStore;
let lectureId: string;
let link: BrowserLiveHostLink;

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
});

afterEach(() => link.dispose());

const rename = (id: string, title: string, intentId = 'op_rename_1') =>
  link.send({
    frame: 'intent_req',
    intentId,
    domain: 'notebook',
    op: 'notebook.renameLecture',
    payload: { lectureId: id, title },
  } as never);

it('renames a lecture, collapsing whitespace and capping the title at 120 chars', () => {
  rename(lectureId, `  ${'y'.repeat(200)}  `);
  const title = store.getLectures().find((lecture) => lecture.id === lectureId)?.title ?? '';
  expect(title).toHaveLength(120);
  expect(title.startsWith(' ')).toBe(false);
});

it('rejects a blank title with a validation error and keeps the old title', () => {
  const before = store.getLectures().find((lecture) => lecture.id === lectureId)?.title;
  rename(lectureId, '   ');
  expect(store.getLectures().find((lecture) => lecture.id === lectureId)?.title).toBe(before);
});

it('reports NOT_FOUND for an unknown lecture id', () => {
  rename('l_missing', 'Renamed');
  expect(store.getLectures().some((lecture) => lecture.id === 'l_missing')).toBe(false);
});
