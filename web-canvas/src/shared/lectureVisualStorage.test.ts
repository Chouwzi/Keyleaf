import { afterEach, expect, it, vi } from 'vitest';

function mockConnection(aborts = false) {
  let closed = false;
  const database = {
    onclose: undefined as (() => void) | undefined,
    onversionchange: undefined as (() => void) | undefined,
    close() { closed = true; },
    transaction: vi.fn(() => {
      if (closed) throw new DOMException('Connection closed', 'InvalidStateError');
      const request = { result: [], onsuccess: undefined as (() => void) | undefined };
      const transaction = {
        oncomplete: undefined as (() => void) | undefined,
        onabort: undefined as (() => void) | undefined,
        error: null,
        objectStore: () => ({
          delete() {},
          index: () => ({
            getAll() {
              if (!aborts) {
                queueMicrotask(() => {
                  request.onsuccess?.();
                  transaction.oncomplete?.();
                });
              }
              return request;
            },
          }),
        }),
      };
      if (aborts) queueMicrotask(() => transaction.onabort?.());
      return transaction;
    }),
  };
  return database;
}

function openConnections(...databases: ReturnType<typeof mockConnection>[]) {
  const open = vi.fn(() => {
    const database = databases.shift();
    if (!database) throw new Error('Unexpected database open');
    const request = { result: database, onsuccess: undefined as (() => void) | undefined };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  });
  vi.stubGlobal('indexedDB', { open });
  return open;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

it('opens a fresh connection after an unexpected close', async () => {
  const first = mockConnection();
  const second = mockConnection();
  const open = openConnections(first, second);
  const { getLectureVisuals } = await import('./lectureVisualStorage');
  await expect(getLectureVisuals('session')).resolves.toEqual([]);
  first.close();
  first.onclose?.();
  await expect(getLectureVisuals('session')).resolves.toEqual([]);
  expect(first.transaction).toHaveBeenCalledTimes(1);
  expect(second.transaction).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledTimes(2);
});

it('retries before a transaction starts and ignores the stale connection close event', async () => {
  const first = mockConnection();
  const second = mockConnection();
  const open = openConnections(first, second);
  const { getLectureVisuals } = await import('./lectureVisualStorage');
  await expect(getLectureVisuals('session')).resolves.toEqual([]);
  first.close();
  await expect(getLectureVisuals('session')).resolves.toEqual([]);
  first.onclose?.();
  await expect(getLectureVisuals('session')).resolves.toEqual([]);
  expect(first.transaction).toHaveBeenCalledTimes(2);
  expect(second.transaction).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenCalledTimes(2);
});

it('reports whether an aborted read or write could not complete', async () => {
  const open = openConnections(mockConnection(true));
  const { deleteLectureVisual, getLectureVisuals } = await import('./lectureVisualStorage');
  await expect(getLectureVisuals('session')).rejects.toThrow('The attachment could not be opened.');
  await expect(deleteLectureVisual('attachment')).rejects.toThrow('The attachment change could not be saved.');
  expect(open).toHaveBeenCalledTimes(1);
});
