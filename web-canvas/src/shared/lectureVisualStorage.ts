import type { LectureVisual, LectureVisualFile } from './lectureVisuals';
import type { ScreenCaptureAssetFile, ScreenCaptureAssetMeta } from './screenCapturePayload';

const DATABASE = 'keyleaf_lecture_visuals_v1';
const DATABASE_VERSION = 2;
const STORE = 'visuals';
const FILES = 'files';
const CAPTURES = 'captures';
const CAPTURE_FILES = 'capture_files';
let connection: Promise<IDBDatabase> | undefined;

interface CaptureFileRecord {
  id: string;
  bytes: ArrayBuffer;
}

function toArrayBuffer(bytes: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) return bytes;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function unpackCaptureBytes(record: unknown): ArrayBuffer | undefined {
  if (record instanceof ArrayBuffer) return record;
  if (record && typeof record === 'object' && 'bytes' in record) {
    const raw = (record as { bytes?: unknown }).bytes;
    if (raw instanceof ArrayBuffer) return raw;
    if (ArrayBuffer.isView(raw)) {
      return toArrayBuffer(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    }
  }
  return undefined;
}

function isQuotaExceededError(error: unknown): boolean {
  const check = (candidate: unknown): boolean => {
    if (!candidate || typeof candidate !== 'object') return false;
    const name = 'name' in candidate ? (candidate as { name?: unknown }).name : undefined;
    return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
  };
  if (check(error)) return true;
  if (error && typeof error === 'object' && 'cause' in error) {
    return check((error as { cause?: unknown }).cause);
  }
  return false;
}

const IDB_OPEN_TIMEOUT_MS = 4_000;

function openVisuals(): Promise<IDBDatabase> {
  if (connection) return connection;
  const invalidate = () => {
    if (connection === opening) connection = undefined;
  };
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    const settleResolve = (db: IDBDatabase) => {
      if (settled) {
        try {
          db.close();
        } catch {
          // Ignore close error on late open
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(db);
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => {
      settleReject(new Error('Could not open attachments on this device right now.'));
    }, IDB_OPEN_TIMEOUT_MS);

    const request = indexedDB.open(DATABASE, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) {
        database.createObjectStore(STORE, { keyPath: 'id' }).createIndex('collection', 'collection');
      }
      if (!database.objectStoreNames.contains(FILES)) {
        database.createObjectStore(FILES);
      }
      if (!database.objectStoreNames.contains(CAPTURES)) {
        const capturesStore = database.createObjectStore(CAPTURES, { keyPath: 'id' });
        capturesStore.createIndex('lectureId', 'lectureId');
        capturesStore.createIndex('entityId', 'entityId');
        capturesStore.createIndex('syncedAt', 'syncedAt');
        capturesStore.createIndex('createdAt', 'createdAt');
      }
      if (!database.objectStoreNames.contains(CAPTURE_FILES)) {
        database.createObjectStore(CAPTURE_FILES, { keyPath: 'id' });
      }
    };
    request.onblocked = () => {
      settleReject(new Error('Attachments are open in another window. Close extra tabs and try again.'));
    };
    request.onerror = () =>
      settleReject(new Error('Could not open attachments on this device.', { cause: request.error }));
    request.onsuccess = () => {
      const database = request.result;
      database.onclose = invalidate;
      database.onversionchange = () => { invalidate(); database.close(); };
      settleResolve(database);
    };
  }).catch((error: unknown) => { invalidate(); throw error; });
  connection = opening;
  return opening;
}

async function runTransaction<T>(
  storeNames: readonly string[],
  mode: 'readonly' | 'readwrite',
  run: (transaction: IDBTransaction, result: (value: T) => void) => void,
  fallbackMessage?: string,
): Promise<T> {
  const cached = openVisuals();
  const database = await cached;
  let transaction: IDBTransaction;
  try {
    transaction = database.transaction([...storeNames], mode);
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error;
    if (connection === cached) connection = undefined;
    const reopened = await openVisuals();
    transaction = reopened.transaction([...storeNames], mode);
  }
  // Queue requests in the same turn that opens the transaction.
  return new Promise<T>((resolve, reject) => {
    let output: T;
    transaction.oncomplete = () => resolve(output);
    transaction.onabort = () => reject(transaction.error ?? new Error(
      fallbackMessage ??
        (mode === 'readonly' ? 'The attachment could not be opened.' : 'The attachment change could not be saved.'),
    ));
    run(transaction, (value) => { output = value; });
  });
}

function useVisualStore<T>(
  mode: 'readonly' | 'readwrite',
  run: (store: IDBObjectStore, result: (value: T) => void, files: IDBObjectStore) => void,
): Promise<T> {
  return runTransaction<T>([STORE, FILES], mode, (transaction, result) => {
    run(transaction.objectStore(STORE), result, transaction.objectStore(FILES));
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
  if (collections.length === 0) return Promise.resolve();
  return runTransaction<void>([STORE, FILES, CAPTURES, CAPTURE_FILES], 'readwrite', (transaction) => {
    const visualsStore = transaction.objectStore(STORE);
    const filesStore = transaction.objectStore(FILES);
    const capturesStore = transaction.objectStore(CAPTURES);
    const captureFilesStore = transaction.objectStore(CAPTURE_FILES);
    const visualsIndex = visualsStore.index('collection');
    const capturesIndex = capturesStore.index('lectureId');

    for (const collection of collections) {
      const visualKeysRequest = visualsIndex.getAllKeys(collection);
      visualKeysRequest.onsuccess = () => {
        for (const id of visualKeysRequest.result) {
          visualsStore.delete(id);
          filesStore.delete(id);
        }
      };

      const captureKeysRequest = capturesIndex.getAllKeys(collection);
      captureKeysRequest.onsuccess = () => {
        for (const id of captureKeysRequest.result) {
          capturesStore.delete(id);
          captureFilesStore.delete(id);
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

function listAllCaptureAssets(): Promise<ScreenCaptureAssetMeta[]> {
  return runTransaction<ScreenCaptureAssetMeta[]>(
    [CAPTURES],
    'readonly',
    (transaction, result) => {
      const request = transaction.objectStore(CAPTURES).getAll();
      request.onsuccess = () => result((request.result as ScreenCaptureAssetMeta[]) ?? []);
    },
    'Could not read saved screen captures on this device.',
  );
}

function writeScreenCaptureAssetOnce(
  meta: ScreenCaptureAssetMeta,
  bytes: ArrayBuffer,
): Promise<void> {
  return runTransaction<void>(
    [CAPTURES, CAPTURE_FILES],
    'readwrite',
    (transaction) => {
      const record: CaptureFileRecord = { id: meta.id, bytes };
      transaction.objectStore(CAPTURES).put(meta);
      transaction.objectStore(CAPTURE_FILES).put(record);
    },
    'Could not save the captured screen image on this device.',
  );
}

export async function putScreenCaptureAsset(
  meta: ScreenCaptureAssetMeta,
  bytes: ArrayBuffer | Uint8Array,
): Promise<void> {
  const buffer = toArrayBuffer(bytes);
  const storedMeta: ScreenCaptureAssetMeta = {
    ...meta,
    byteLength: buffer.byteLength,
  };

  try {
    await writeScreenCaptureAssetOnce(storedMeta, buffer);
    return;
  } catch (error) {
    if (!isQuotaExceededError(error)) throw error;
  }

  // On quota pressure, evict ONLY secondary full_stage images (older / other lectures first).
  // Primary crop images are never evicted automatically.
  const existing = await listAllCaptureAssets();
  const evictionCandidates = existing
    .filter((asset) => asset.role === 'full_stage' && asset.id !== storedMeta.id)
    .sort((a, b) => {
      const aOther = a.lectureId !== storedMeta.lectureId ? 0 : 1;
      const bOther = b.lectureId !== storedMeta.lectureId ? 0 : 1;
      if (aOther !== bOther) return aOther - bOther;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id.localeCompare(b.id);
    });

  if (evictionCandidates.length === 0) {
    await writeScreenCaptureAssetOnce(storedMeta, buffer);
    return;
  }

  let cursor = 0;
  while (cursor < evictionCandidates.length) {
    const batchIds: string[] = [];
    let freedBytes = 0;
    while (cursor < evictionCandidates.length && (batchIds.length === 0 || freedBytes < buffer.byteLength)) {
      const candidate = evictionCandidates[cursor]!;
      batchIds.push(candidate.id);
      freedBytes += Math.max(1, candidate.byteLength);
      cursor += 1;
    }

    await deleteScreenCaptureAssets(batchIds);

    try {
      await writeScreenCaptureAssetOnce(storedMeta, buffer);
      return;
    } catch (retryError) {
      if (!isQuotaExceededError(retryError) || cursor >= evictionCandidates.length) {
        throw retryError;
      }
    }
  }
}

export function getScreenCaptureAssetFile(assetId: string): Promise<ScreenCaptureAssetFile | null> {
  return runTransaction<ScreenCaptureAssetFile | null>(
    [CAPTURES, CAPTURE_FILES],
    'readonly',
    (transaction, result) => {
      const capturesStore = transaction.objectStore(CAPTURES);
      const captureFilesStore = transaction.objectStore(CAPTURE_FILES);
      const metaReq = capturesStore.get(assetId);
      const fileReq = captureFilesStore.get(assetId);
      fileReq.onsuccess = () => {
        const meta = metaReq.result as ScreenCaptureAssetMeta | undefined;
        const bytes = unpackCaptureBytes(fileReq.result);
        result(meta && bytes ? { ...meta, bytes } : null);
      };
    },
    'Could not open the captured screen image.',
  );
}

export function overwriteScreenCaptureAssetFile(
  assetId: string,
  bytes: ArrayBuffer | Uint8Array,
  mimeType?: 'image/webp' | 'image/jpeg',
): Promise<boolean> {
  const buffer = toArrayBuffer(bytes);
  return runTransaction<boolean>(
    [CAPTURES, CAPTURE_FILES],
    'readwrite',
    (transaction, result) => {
      const capturesStore = transaction.objectStore(CAPTURES);
      const captureFilesStore = transaction.objectStore(CAPTURE_FILES);
      const metaReq = capturesStore.get(assetId);
      metaReq.onsuccess = () => {
        const existing = metaReq.result as ScreenCaptureAssetMeta | undefined;
        if (!existing) {
          result(false);
          return;
        }
        const updatedMeta: ScreenCaptureAssetMeta = {
          ...existing,
          byteLength: buffer.byteLength,
          ...(mimeType ? { mimeType } : {}),
        };
        const record: CaptureFileRecord = { id: assetId, bytes: buffer };
        capturesStore.put(updatedMeta);
        captureFilesStore.put(record);
        result(true);
      };
    },
    'Could not update the captured screen image.',
  );
}

export function deleteScreenCaptureAsset(assetId: string): Promise<void> {
  return runTransaction<void>(
    [CAPTURES, CAPTURE_FILES],
    'readwrite',
    (transaction) => {
      transaction.objectStore(CAPTURES).delete(assetId);
      transaction.objectStore(CAPTURE_FILES).delete(assetId);
    },
    'Could not remove the captured screen image.',
  );
}

export function deleteScreenCaptureAssets(assetIds: readonly string[]): Promise<void> {
  if (assetIds.length === 0) return Promise.resolve();
  return runTransaction<void>(
    [CAPTURES, CAPTURE_FILES],
    'readwrite',
    (transaction) => {
      const capturesStore = transaction.objectStore(CAPTURES);
      const captureFilesStore = transaction.objectStore(CAPTURE_FILES);
      for (const id of assetIds) {
        capturesStore.delete(id);
        captureFilesStore.delete(id);
      }
    },
    'Could not remove captured screen images.',
  );
}

export const deleteScreenCapturesByIds = deleteScreenCaptureAssets;

export function listLectureCaptureAssets(lectureId: string): Promise<ScreenCaptureAssetMeta[]> {
  return runTransaction<ScreenCaptureAssetMeta[]>(
    [CAPTURES],
    'readonly',
    (transaction, result) => {
      const request = transaction.objectStore(CAPTURES).index('lectureId').getAll(lectureId);
      request.onsuccess = () => result((request.result as ScreenCaptureAssetMeta[]) ?? []);
    },
    'Could not read saved screen captures on this device.',
  );
}

export function deleteLectureCaptures(lectureId: string | readonly string[]): Promise<void> {
  const ids = typeof lectureId === 'string' ? [lectureId] : lectureId;
  if (ids.length === 0) return Promise.resolve();
  return runTransaction<void>(
    [CAPTURES, CAPTURE_FILES],
    'readwrite',
    (transaction) => {
      const capturesStore = transaction.objectStore(CAPTURES);
      const captureFilesStore = transaction.objectStore(CAPTURE_FILES);
      const index = capturesStore.index('lectureId');
      for (const id of ids) {
        const keysRequest = index.getAllKeys(id);
        keysRequest.onsuccess = () => {
          for (const assetId of keysRequest.result) {
            capturesStore.delete(assetId);
            captureFilesStore.delete(assetId);
          }
        };
      }
    },
    'Could not remove saved screen captures.',
  );
}

export async function requestPersistentCaptureStorage(): Promise<boolean> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.persist !== 'function'
  ) {
    return false;
  }
  try {
    if (typeof navigator.storage.persisted === 'function') {
      const persisted = await navigator.storage.persisted();
      if (persisted) return true;
    }
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
