// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { createIntentRequest, type HostToWebFrame } from '../hostLink';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import { CloudSyncClient } from '../pwa/cloudSyncClient';
import { setPrivateNote } from '../../shared/notePrivacy';
import type { NoteBlock } from '../types';
import {
  DocumentHistoryStore,
  MAX_UNDO_ENTRIES_PER_LECTURE,
} from './documentHistoryStore';
import {
  buildTutorRequest,
  isExplicitEditOrDeleteNoteRequest,
  isPureDeleteNoteRequest,
  resolveDeterministicDeleteTargets,
  runLiveLectureQaTurn,
} from './pcTutorChat';

function makeBlock(
  id: string,
  lectureId: string,
  sortKey: string,
  type: NoteBlock['type'],
  contentMd: string,
  status: NoteBlock['status'] = 'stable',
  codeLang: string | null = null,
): NoteBlock {
  return {
    id,
    lectureId,
    sortKey,
    type,
    contentMd,
    codeLang,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 5000,
    status,
    supersededBy: null,
    revision: 1,
    updatedAt: 1_700_000_000_000,
  };
}

function createFakeIdbFactory() {
  const dbs = new Map<string, Map<string, Map<string, unknown>>>();

  const openDatabase = async (dbName: string): Promise<IDBDatabase | null> => {
    let stores = dbs.get(dbName);
    if (!stores) {
      stores = new Map();
      dbs.set(dbName, stores);
    }
    const ensureStore = (name: string) => {
      let store = stores!.get(name);
      if (!store) {
        store = new Map();
        stores!.set(name, store);
      }
      return store;
    };
    const fakeDb = {
      close: () => undefined,
      transaction: (storeName: string) => {
        const map = ensureStore(storeName);
        const tx: Record<string, unknown> = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: () => ({
            get: (key: string) => {
              const req: Record<string, unknown> = { result: map.get(key), onsuccess: null, onerror: null };
              queueMicrotask(() => {
                (req.onsuccess as (() => void) | null)?.();
              });
              return req;
            },
            getAll: () => {
              const req: Record<string, unknown> = {
                result: [...map.values()],
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                (req.onsuccess as (() => void) | null)?.();
              });
              return req;
            },
            put: (value: { lectureId: string }) => {
              map.set(value.lectureId, structuredClone(value));
              queueMicrotask(() => {
                (tx.oncomplete as (() => void) | null)?.();
              });
            },
            delete: (key: string) => {
              map.delete(key);
              queueMicrotask(() => {
                (tx.oncomplete as (() => void) | null)?.();
              });
            },
            clear: () => {
              map.clear();
              queueMicrotask(() => {
                (tx.oncomplete as (() => void) | null)?.();
              });
            },
          }),
        };
        return tx;
      },
    };
    return fakeDb as unknown as IDBDatabase;
  };

  return { openDatabase, dbs };
}

function sendIntentAndAwait(
  link: BrowserLiveHostLink,
  op: Parameters<typeof createIntentRequest>[0],
  payload: Parameters<typeof createIntentRequest>[1],
): Promise<Extract<HostToWebFrame, { frame: 'intent_res' }>> {
  const intentId = `test_${Math.random().toString(36).slice(2, 8)}`;
  return new Promise((resolve) => {
    const unsub = link.subscribe((frame) => {
      if (frame.frame === 'intent_res' && frame.intentId === intentId) {
        unsub();
        resolve(frame);
      }
    });
    link.send(createIntentRequest(op, payload as never, intentId));
  });
}

describe('Ask AI delete intent & deterministic safety net', () => {
  it('classifies pure delete commands accurately even when quoting text containing edit words', () => {
    expect(isPureDeleteNoteRequest('Hãy xóa ví dụ về node trong cấu trúc')).toBe(true);
    expect(
      isPureDeleteNoteRequest(
        'Xóa "Ví dụ về Node trong Cấu trúc dữ liệu: thêm phần tử mới vào Linked List"',
      ),
    ).toBe(true);
    expect(isPureDeleteNoteRequest('Delete the Linked List example section')).toBe(true);
    expect(isPureDeleteNoteRequest('Xóa phần này và viết lại bằng tiếng Anh')).toBe(false);
    expect(isExplicitEditOrDeleteNoteRequest('Xóa phần này và viết lại bằng tiếng Anh')).toBe(true);
    expect(isExplicitEditOrDeleteNoteRequest('Giải thích Linked List là gì?')).toBe(false);
  });

  it('resolves exact heading + child blocks on Vietnamese delete commands while protecting screen_capture and Private Notes', () => {
    const blocks: NoteBlock[] = [
      makeBlock('b_title', 'lec_1', 'a0', 'h1', 'Cấu trúc dữ liệu'),
      makeBlock('b_intro', 'lec_1', 'a1', 'paragraph', 'Tổng quan về danh sách liên kết.'),
      makeBlock('b_node_h', 'lec_1', 'a2', 'h2', 'Ví dụ về Node trong Cấu trúc dữ liệu', 'user_locked'),
      makeBlock('b_node_p', 'lec_1', 'a3', 'paragraph', 'Khi xây dựng Linked List, một Node gồm Value và Next.'),
      makeBlock('b_node_b', 'lec_1', 'a4', 'bullet', '- Value: dữ liệu lưu trữ\n- Next: con trỏ trỏ đến node tiếp theo'),
      makeBlock('b_cap', 'lec_1', 'a5', 'code', '{"assetId":"cap1"}', 'stable', 'screen_capture'),
      makeBlock('b_next_h', 'lec_1', 'a6', 'h2', 'Độ phức tạp thuật toán'),
      makeBlock('b_next_p', 'lec_1', 'a7', 'paragraph', 'Truy cập phần tử mất O(n).'),
    ];

    const byTopic = resolveDeterministicDeleteTargets('Hãy xóa ví dụ về node trong cấu trúc', blocks);
    expect(byTopic).toEqual(['b_node_h', 'b_node_p', 'b_node_b']);

    const byQuote = resolveDeterministicDeleteTargets(
      'Xóa "Ví dụ về Node trong Cấu trúc dữ liệu Khi xây dựng Linked List, một Node gồm Value và Next."',
      blocks,
    );
    expect(byQuote).toEqual(['b_node_h', 'b_node_p', 'b_node_b']);

    // Exact nested-quote prompt style from user screenshot (inner quotes around "mũi tên")
    const byNestedQuote = resolveDeterministicDeleteTargets(
      'Xóa "Ví dụ về Node trong Cấu trúc dữ liệu Khi xây dựng Linked List, một Node gồm Value và Next. Next: con trỏ hoặc "mũi tên" trỏ đến node tiếp theo"',
      blocks,
    );
    expect(byNestedQuote).toEqual(['b_node_h', 'b_node_p', 'b_node_b']);

    // Private notes must never be targeted
    const withPrivate = resolveDeterministicDeleteTargets(
      'Hãy xóa ví dụ về node trong cấu trúc',
      blocks,
      new Set(['b_node_h', 'b_node_p', 'b_node_b']),
    );
    expect(withPrivate).toEqual([]);
  });

  it('preserves prior appliedEdit turns in BYOK tutor history so follow-up delete commands know what AI just added', () => {
    const req = buildTutorRequest({
      courseTitle: 'DSA',
      glossaryHint: '',
      lectureTitle: 'Linked List',
      lectureStatus: 'COMPLETED',
      blocks: [makeBlock('b1', 'lec_1', 'a0', 'h2', 'Ví dụ về Node')],
      recentTranscripts: [],
      priorTurns: [
        { id: 'u1', lectureId: 'lec_1', role: 'user', contentMd: 'Thêm ví dụ về Node', createdAt: 1 },
        {
          id: 'a1',
          lectureId: 'lec_1',
          role: 'assistant',
          contentMd: 'Đã thêm ví dụ về Node trong Linked List.',
          createdAt: 2,
          appliedEdit: { actionId: 'act_1', summary: 'Updated 3 note sections', changedCount: 3 },
        },
      ],
      question: 'Xóa phần đó đi',
    });

    const assistantMsg = req.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.content).toContain('Đã thêm ví dụ về Node');
    expect(assistantMsg?.content).toContain('Updated 3 note sections');
  });

  it('rejects rogue inserts in BYOK mode on a pure delete prompt and falls back to deterministic deletion', async () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    const course = store.saveCourse({ title: 'DSA', colorHex: '#2563eb' });
    const lecture = store.createLecture(course.id, 'Data Structure');
    store.setBlocks(lecture.id, [
      makeBlock('b1', lecture.id, 'a0', 'h1', 'Data Structure'),
      makeBlock('b2', lecture.id, 'a1', 'h2', 'Ví dụ về Node trong Cấu trúc dữ liệu'),
      makeBlock('b3', lecture.id, 'a2', 'paragraph', 'Một Node gồm Value và Next.'),
      makeBlock('b4', lecture.id, 'a3', 'h2', 'Kết luận'),
      makeBlock('b5', lecture.id, 'a4', 'paragraph', 'Linked List linh hoạt khi chèn xóa.'),
    ]);

    const undoSnapshots = new Map<string, NoteBlock[]>();
    const turns = await runLiveLectureQaTurn({
      store: store as never,
      aiClient: {
        askLectureQuestion: async () => ({
          answerMd: JSON.stringify({
            reply_md: 'Ví dụ về Node trong Cấu trúc dữ liệu...',
            ops: [{ op: 'append_block', type: 'paragraph', content_md: 'Rogue inserted paragraph' }],
          }),
        }),
      } as never,
      lectureId: lecture.id,
      question: 'Hãy xóa ví dụ về node trong cấu trúc',
      recentTranscripts: [],
      undoSnapshots,
    });

    const activeIds = store.getActiveBlocks(lecture.id).map((b) => b.id);
    expect(activeIds).toEqual(['b1', 'b4', 'b5']);
    expect(turns.at(-1)?.appliedEdit?.summary).toBe('Deleted 2 note sections');
  });
});

describe('Hosted Ask AI Undo & Reload-Persistent DocumentHistoryStore', () => {
  it('fixes Hosted Ask AI Undo key mismatch AND survives a full page reload via IndexedDB', async () => {
    const fakeIdb = createFakeIdbFactory();
    const persistence = new InMemoryNotebookPersistence();
    const store1 = new NotebookStore({ persistence, seedDemo: false });
    const course = store1.saveCourse({ title: 'DSA', colorHex: '#2563eb' });
    const lecture = store1.createLecture(course.id, 'Session 1');
    const initialBlocks = [
      makeBlock('b_h1', lecture.id, 'a0', 'h1', 'Linked List'),
      makeBlock('b_p1', lecture.id, 'a1', 'paragraph', 'Core theory.'),
    ];
    store1.setBlocks(lecture.id, initialBlocks);

    const cloudClient = new CloudSyncClient({
      baseUrl: 'https://api.example.com',
      getAuthToken: () => 'tok-test',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            action: 'ask',
            lectureId: lecture.id,
            provider: 'gemini',
            model: 'gemini-2.5-flash',
            audioDeliveryMode: 'text_only',
            verbatimTranscript: '',
            answerMd: 'Đã thêm ví dụ về Node.',
            citations: [{ label: 'Ví dụ về Node trong Cấu trúc dữ liệu', blockId: 'b_node_1', audioStartMs: 0 }],
            mutations: [
              {
                type: 'insert',
                afterBlockId: 'b_p1',
                block: {
                  id: 'b_node_1',
                  type: 'h2',
                  contentMd: 'Ví dụ về Node trong Cấu trúc dữ liệu',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 0,
                  audioEndMs: 0,
                  status: 'stable',
                },
              },
            ],
            skippedLockedBlockIds: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });

    const historyStore1 = new DocumentHistoryStore({ openDatabase: fakeIdb.openDatabase });
    const link1 = new BrowserLiveHostLink({
      store: store1,
      cloudSyncClient: cloudClient,
      documentHistoryStore: historyStore1,
      serviceModeStorage: null,
    });
    link1.start();

    // 1. Hosted Ask AI inserts a new section
    const askReply = await sendIntentAndAwait(link1, 'notebook.runAssistant', {
      action: 'ask',
      lectureId: lecture.id,
      question: 'Thêm ví dụ về Node',
    });
    expect(askReply.ok).toBe(true);
    const turnsAfterAsk = store1.getQaTurns(lecture.id);
    const lastTurn = turnsAfterAsk.at(-1);
    const actionId = lastTurn?.appliedEdit?.actionId;
    expect(actionId).toBeTruthy();
    const insertedNodeBlock = store1
      .getActiveBlocks(lecture.id)
      .find((b) => b.contentMd === 'Ví dụ về Node trong Cấu trúc dữ liệu');
    expect(insertedNodeBlock).toBeDefined();
    expect(insertedNodeBlock!.id).not.toBe('b_node_1');
    expect(lastTurn?.citations?.[0]?.blockId).toBe(insertedNodeBlock!.id);

    // 2. Clicking Undo immediately in Hosted Mode works (previously failed due to missing lectureId prefix!)
    const undoReply = await sendIntentAndAwait(link1, 'notebook.runAssistant', {
      action: 'undoQa',
      lectureId: lecture.id,
      actionId: actionId!,
    });
    expect(undoReply.ok).toBe(true);
    if (!undoReply.ok) throw new Error('expected ok');
    expect((undoReply.data as { undone: boolean }).undone).toBe(true);
    expect(store1.getActiveBlocks(lecture.id).map((b) => b.id)).toEqual(['b_h1', 'b_p1']);

    // 3. Redo brings the AI edit back, then simulate FULL PAGE RELOAD (fresh link + fresh store + fresh historyStore)
    const redoRes = await link1.documentHistory.redo(lecture.id);
    expect(redoRes.ok).toBe(true);
    expect(store1.getActiveBlocks(lecture.id).map((b) => b.id)).toContain(insertedNodeBlock!.id);

    // Flush async IDB microtasks before closing link1
    await new Promise((r) => setTimeout(r, 20));
    link1.dispose();

    // Simulated reload: brand-new NotebookStore loaded from same persistence + brand-new DocumentHistoryStore on same IDB!
    const store2 = new NotebookStore({ persistence, seedDemo: false });
    const historyStore2 = new DocumentHistoryStore({ openDatabase: fakeIdb.openDatabase });
    const link2 = new BrowserLiveHostLink({
      store: store2,
      cloudSyncClient: cloudClient,
      documentHistoryStore: historyStore2,
      serviceModeStorage: null,
    });
    link2.start();
    await historyStore2.hydrateAllForCurrentScope();

    // 4. After reload, clicking Ask AI Undo STILL works via IndexedDB fallback!
    const undoAfterReload = await sendIntentAndAwait(link2, 'notebook.runAssistant', {
      action: 'undoQa',
      lectureId: lecture.id,
      actionId: actionId!,
    });
    expect(undoAfterReload.ok).toBe(true);
    if (!undoAfterReload.ok) throw new Error('expected ok');
    expect((undoAfterReload.data as { undone: boolean }).undone).toBe(true);
    expect(store2.getActiveBlocks(lecture.id).map((b) => b.id)).toEqual(['b_h1', 'b_p1']);

    link2.dispose();
  });

  it('persists manual block deletion across page reload so Ctrl+Z / documentHistory.undo restores it and respects Sign-Out isolation', async () => {
    const fakeIdb = createFakeIdbFactory();
    const persistence = new InMemoryNotebookPersistence();
    const store1 = new NotebookStore({ persistence, seedDemo: false });
    const course = store1.saveCourse({ title: 'OS', colorHex: '#2563eb' });
    const lecture = store1.createLecture(course.id, 'Processes');
    store1.setBlocks(lecture.id, [
      makeBlock('b1', lecture.id, 'a0', 'h1', 'Processes'),
      makeBlock('b2', lecture.id, 'a1', 'paragraph', 'Important paragraph to keep.'),
    ]);

    const historyStore1 = new DocumentHistoryStore({ openDatabase: fakeIdb.openDatabase });
    const link1 = new BrowserLiveHostLink({
      store: store1,
      documentHistoryStore: historyStore1,
      serviceModeStorage: null,
    });
    link1.start();

    // User deletes b2
    const delReply = await sendIntentAndAwait(link1, 'notebook.deleteBlock', {
      lectureId: lecture.id,
      blockId: 'b2',
    });
    expect(delReply.ok).toBe(true);
    expect(store1.getActiveBlocks(lecture.id).map((b) => b.id)).toEqual(['b1']);
    expect(link1.documentHistory.getState(lecture.id).canUndo).toBe(true);

    await new Promise((r) => setTimeout(r, 20));
    link1.dispose();

    // Simulate reload -> hydrate -> Undo restores b2!
    const store2 = new NotebookStore({ persistence, seedDemo: false });
    const historyStore2 = new DocumentHistoryStore({ openDatabase: fakeIdb.openDatabase });
    const link2 = new BrowserLiveHostLink({
      store: store2,
      documentHistoryStore: historyStore2,
      serviceModeStorage: null,
    });
    link2.start();
    await historyStore2.hydrateAllForCurrentScope();

    expect(link2.documentHistory.getState(lecture.id).canUndo).toBe(true);
    const undoRes = await link2.documentHistory.undo(lecture.id);
    expect(undoRes.ok).toBe(true);
    expect(store2.getActiveBlocks(lecture.id).map((b) => b.id)).toEqual(['b1', 'b2']);
    expect(link2.documentHistory.getState(lecture.id).canRedo).toBe(true);

    // Redo deletes b2 again
    const redoRes = await link2.documentHistory.redo(lecture.id);
    expect(redoRes.ok).toBe(true);
    expect(store2.getActiveBlocks(lecture.id).map((b) => b.id)).toEqual(['b1']);

    // Sign-In User A -> record history -> Sign-Out purges User A's DB without leaking to Guest
    await link2.notifyCloudAuthChanged(true, 'user-a');
    historyStore2.recordMutation({
      lectureId: 'lec_user_a',
      source: 'manual_delete',
      label: 'Deleted secret',
      beforeBlocks: [makeBlock('s1', 'lec_user_a', 'a0', 'paragraph', 'Secret')],
      afterBlocks: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    await link2.notifyCloudAuthChanged(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(link2.documentHistory.getState('lec_user_a').canUndo).toBe(false);

    link2.dispose();
  });

  it('bounds undo history ring buffer and coalesces rapid typing edits on the same block', () => {
    let now = 1000;
    const history = new DocumentHistoryStore({ useMemoryOnly: true, clock: () => now });
    const b0 = [makeBlock('b1', 'lec_1', 'a0', 'paragraph', 'Hello')];
    const b1 = [makeBlock('b1', 'lec_1', 'a0', 'paragraph', 'Hello w')];
    const b2 = [makeBlock('b1', 'lec_1', 'a0', 'paragraph', 'Hello world')];

    history.recordMutation({
      lectureId: 'lec_1',
      source: 'manual_edit',
      label: 'Edited section',
      beforeBlocks: b0,
      afterBlocks: b1,
      coalesceBlockId: 'b1',
    });
    now += 500;
    history.recordMutation({
      lectureId: 'lec_1',
      source: 'manual_edit',
      label: 'Edited section',
      beforeBlocks: b1,
      afterBlocks: b2,
      coalesceBlockId: 'b1',
    });
    expect(history.getStateSync('lec_1').undoCount).toBe(1);

    // Pushing > MAX_UNDO_ENTRIES_PER_LECTURE distinct deletions caps cleanly
    for (let i = 0; i < MAX_UNDO_ENTRIES_PER_LECTURE + 10; i += 1) {
      now += 5000;
      history.recordMutation({
        lectureId: 'lec_1',
        source: 'manual_delete',
        label: `Delete ${i}`,
        beforeBlocks: [makeBlock(`b_${i}`, 'lec_1', 'a0', 'paragraph', `Text ${i}`)],
        afterBlocks: [],
      });
    }
    expect(history.getStateSync('lec_1').undoCount).toBe(MAX_UNDO_ENTRIES_PER_LECTURE);
  });

  it('keeps Private Notes protected from Hosted Ask AI delete fallback', async () => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence(), seedDemo: false });
    const course = store.saveCourse({ title: 'DSA', colorHex: '#2563eb' });
    const lecture = store.createLecture(course.id, 'Session 1');
    store.setBlocks(lecture.id, [
      makeBlock('b1', lecture.id, 'a0', 'h1', 'Data Structure'),
      makeBlock('b_priv_h', lecture.id, 'a1', 'h2', 'Ví dụ về Node trong Cấu trúc dữ liệu'),
      makeBlock('b_priv_p', lecture.id, 'a2', 'paragraph', 'Nội dung riêng tư về Node.'),
    ]);
    setPrivateNote(lecture.id, 'b_priv_h', true);
    setPrivateNote(lecture.id, 'b_priv_p', true);

    const cloudClient = new CloudSyncClient({
      baseUrl: 'https://api.example.com',
      getAuthToken: () => 'tok-test',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            action: 'ask',
            lectureId: lecture.id,
            provider: 'gemini',
            model: 'gemini-2.5-flash',
            audioDeliveryMode: 'text_only',
            verbatimTranscript: '',
            answerMd: 'Đã loại bỏ.',
            citations: [],
            mutations: [],
            skippedLockedBlockIds: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });

    const link = new BrowserLiveHostLink({
      store,
      cloudSyncClient: cloudClient,
      documentHistoryStore: new DocumentHistoryStore({ useMemoryOnly: true }),
      serviceModeStorage: null,
    });
    link.start();

    await sendIntentAndAwait(link, 'notebook.runAssistant', {
      action: 'ask',
      lectureId: lecture.id,
      question: 'Hãy xóa ví dụ về node trong cấu trúc',
    });

    // Private blocks must remain intact
    expect(store.getActiveBlocks(lecture.id).map((b) => b.id)).toEqual([
      'b1',
      'b_priv_h',
      'b_priv_p',
    ]);
    link.dispose();
  });
});
