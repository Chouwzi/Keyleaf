import type { LectureVisual, LectureVisualFile } from './lectureVisuals';

const DATABASE = 'keyleaf_lecture_visuals_v1';
const STORE = 'visuals';
const FILES = 'files';
let connection: Promise<IDBDatabase> | undefined;

function openVisuals(): Promise<IDBDatabase> {
  connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: 'id' }).createIndex('collection', 'collection');
      request.result.createObjectStore(FILES);
    };
    request.onerror = () => reject(new Error('Could not open attachments on this device.', { cause: request.error }));
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => { database.close(); connection = undefined; };
      resolve(database);
    };
  }).catch((error: unknown) => { connection = undefined; throw error; });
  return connection;
}

async function useVisualStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, result: (value: T) => void, files: IDBObjectStore) => void,
): Promise<T> {
  const database = await openVisuals();
  return new Promise<T>((resolve, reject) => {
    const transaction = database.transaction([STORE, FILES], mode);
    let output: T;
    transaction.oncomplete = () => resolve(output);
    transaction.onabort = () => reject(transaction.error ?? new Error('The attachment could not be saved.'));
    run(transaction.objectStore(STORE), (value) => { output = value; }, transaction.objectStore(FILES));
  });
}

export function getLectureVisuals(collection: string): Promise<LectureVisual[]> {
  return useVisualStore('readonly', (store, result) => {
    const request = store.index('collection').getAll(collection);
    request.onsuccess = () => result(request.result as LectureVisual[]);
  });
}

export function putLectureVisual({ bytes, ...visual }: LectureVisualFile): Promise<void> {
  return useVisualStore('readwrite', (store, _result, files) => {
    store.put(visual);
    files.put(bytes, visual.id);
  });
}

export function deleteLectureVisual(id: string): Promise<void> {
  return useVisualStore('readwrite', (store, _result, files) => {
    store.delete(id);
    files.delete(id);
  });
}

export function deleteLectureVisuals(collections: readonly string[]): Promise<void> {
  return useVisualStore('readwrite', (store, _result, files) => {
    const index = store.index('collection');
    for (const collection of collections) {
      const request = index.getAllKeys(collection);
      request.onsuccess = () => {
        for (const id of request.result) {
          store.delete(id);
          files.delete(id);
        }
      };
    }
  });
}

export async function getLectureVisualFile(id: string): Promise<LectureVisualFile> {
  const file = await useVisualStore<LectureVisualFile | undefined>('readonly', (store, result, files) => {
    const metadata = store.get(id);
    const bytes = files.get(id);
    bytes.onsuccess = () => {
      const visual = metadata.result as LectureVisual | undefined;
      const data = bytes.result as ArrayBuffer | undefined;
      result(visual && data ? { ...visual, bytes: data } : undefined);
    };
  });
  if (!file) throw new Error('The attachment is missing from this device.');
  return file;
}

export function attachStagedVisuals(staged: string, lecture: string): Promise<void> {
  return useVisualStore('readwrite', (store) => {
    const request = store.index('collection').getAll(staged);
    request.onsuccess = () => {
      for (const visual of request.result as LectureVisual[]) {
        store.put({ ...visual, collection: lecture });
      }
    };
  });
}

export function markSlidePage(id: string, page: number, atMs: number): Promise<void> {
  return useVisualStore('readwrite', (store) => {
    const request = store.get(id);
    request.onsuccess = () => {
      const visual = request.result as LectureVisual | undefined;
      if (!visual || visual.kind !== 'pdf') return;
      const last = visual.markers.at(-1);
      if (last?.page === page && last.atMs === atMs) return;
      store.put({ ...visual, markers: [...visual.markers, { page, atMs }] });
    };
  });
}
