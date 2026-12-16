import { describe, expect, it, vi } from 'vitest';
import type { AiChatThread } from '../aiChatTypes';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import { CloudSyncClient } from '../pwa/cloudSyncClient';
import { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type { AppSettings, NoteBlock } from '../types';
import { PcAiClient } from './pcAiClient';
import {
  AI_CHAT_HOSTED_GENERAL_ID,
  AI_CHAT_HOSTED_LIBRARY_ID,
  parseAiAnswerToNoteBlocks,
  PcAiChatEngine,
} from './pcAiChatEngine';
import {
  buildScopedAiChatDbName,
  PcAiChatStore,
  type AiChatPersistenceAdapter,
} from './pcAiChatStore';
import { applyThinkingPresetOverride, withThinkingEffort } from './pcThinkingOptions';

const BASE_SETTINGS: AppSettings = {
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  apiKey: 'sk-test',
  liveModel: 'gemini-3.1-flash-lite-preview',
  consolidatorModel: 'gemini-3.1-flash-lite-preview',
  thinkingEffortMode: 'model-default',
  customThinkingEffort: '',
  cfAccessClientId: '',
  cfAccessClientSecret: '',
  theme: 'light',
};

function makeStore(seedCourses = true) {
  let tick = 1_720_000_000_000;
  const store = new NotebookStore({
    persistence: new InMemoryNotebookPersistence(),
    defaultEndpoint: {
      baseUrl: BASE_SETTINGS.baseUrl,
      liveModel: BASE_SETTINGS.liveModel,
      consolidatorModel: BASE_SETTINGS.consolidatorModel,
      cfAccessClientId: '',
    },
    defaultSecrets: { apiKey: 'sk-test', cfAccessClientSecret: '' },
    defaultTheme: 'light',
    seedDemo: false,
    clock: () => {
      tick += 1_000;
      return tick;
    },
  });

  if (!seedCourses) return { store, courseId: '', lectureId: '' };

  const course = store.saveCourse({
    id: 'crs_algo',
    title: 'Algorithms',
    colorHex: '#2563EB',
    glossaryHint: 'Dijkstra, Dynamic Programming',
  });
  const lec = store.createLecture(course.id, 'Shortest Paths');
  store.updateLecture(lec.id, { status: 'COMPLETED', durationMs: 600_000, audioPath: 'sp.ogg' });
  const block: NoteBlock = {
    id: 'blk_1',
    lectureId: lec.id,
    sortKey: 'a0',
    type: 'paragraph',
    contentMd: 'Dijkstra algorithm requires non-negative edge weights w >= 0.',
    codeLang: null,
    calloutKind: null,
    audioStartMs: 125_000,
    audioEndMs: 130_000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1_720_000_000_000,
  };
  store.applyBlockDeltas(lec.id, [{ type: 'insert', afterBlockId: null, block }]);
  return { store, courseId: course.id, lectureId: lec.id };
}

function makeFakeIdbAdapter(): {
  adapter: AiChatPersistenceAdapter;
  backing: Map<string, AiChatThread>;
} {
  const backing = new Map<string, AiChatThread>();
  return {
    backing,
    adapter: {
      async getAll() {
        return [...backing.values()];
      },
      async get(id) {
        return backing.get(id);
      },
      async put(thread) {
        backing.set(thread.id, structuredClone(thread));
      },
      async delete(id) {
        backing.delete(id);
      },
      async clear() {
        backing.clear();
      },
    },
  };
}

describe('PcAiChatStore — IndexedDB CRUD, Pin/Unpin, diacritic search, cap & Private Browsing fallback', () => {
  it('supports CRUD, pinning above recent, diacritic-insensitive search across titles & content, and Bidi title sanitization', async () => {
    let now = 1_000;
    const { adapter } = makeFakeIdbAdapter();
    const chatStore = new PcAiChatStore({ adapter, clock: () => (now += 100) });

    const t1 = await chatStore.createThread({
      scope: { kind: 'general' },
      title: 'Kinh tế chính trị\u202E',
    });
    expect(t1.title).toBe('Kinh tế chính trị');

    const t2 = await chatStore.createThread({
      scope: { kind: 'library' },
      title: 'Algorithms Review',
    });
    await chatStore.saveThread({
      ...t2,
      turns: [
        {
          id: 'u1',
          role: 'user',
          contentMd: 'Giải thích giá trị thặng dư tương đối',
          createdAt: 1_500,
        },
      ],
      updatedAt: 1_500,
    });

    // Pin t1 so it sorts ahead of newer t2
    await chatStore.updateThreadMeta(t1.id, { pinned: true });
    const listed = await chatStore.listThreads();
    expect(listed.map((t) => t.id)).toEqual([t1.id, t2.id]);
    expect(listed[0]!.pinned).toBe(true);

    // Diacritic-insensitive search matches title ("kinh te") AND message content ("thang du")
    const titleHits = await chatStore.searchThreads('kinh te');
    expect(titleHits.map((t) => t.id)).toEqual([t1.id]);

    const contentHits = await chatStore.searchThreads('gia tri thang du');
    expect(contentHits.map((t) => t.id)).toEqual([t2.id]);

    // Rename & delete
    await chatStore.updateThreadMeta(t1.id, { title: 'Ôn tập Kinh tế', pinned: false });
    const renamed = await chatStore.getThread(t1.id);
    expect(renamed?.title).toBe('Ôn tập Kinh tế');
    expect(renamed?.pinned).toBe(false);

    expect(await chatStore.deleteThread(t1.id)).toBe(true);
    expect(await chatStore.getThread(t1.id)).toBeNull();
  });

  it('evicts oldest unpinned thread first when exceeding cap and keeps pinned threads intact', async () => {
    let now = 1_000;
    const { adapter } = makeFakeIdbAdapter();
    const chatStore = new PcAiChatStore({ adapter, clock: () => (now += 100), maxThreads: 2 });

    const pinned = await chatStore.createThread({ scope: { kind: 'general' }, title: 'Pinned' });
    await chatStore.updateThreadMeta(pinned.id, { pinned: true });
    const oldUnpinned = await chatStore.createThread({ scope: { kind: 'general' }, title: 'Old' });
    const fresh = await chatStore.createThread({ scope: { kind: 'general' }, title: 'Fresh' });

    const remaining = await chatStore.listThreads();
    expect(remaining).toHaveLength(2);
    expect(remaining.map((t) => t.id)).toContain(pinned.id);
    expect(remaining.map((t) => t.id)).toContain(fresh.id);
    expect(remaining.map((t) => t.id)).not.toContain(oldUnpinned.id);
  });

  it('gracefully falls back to in-memory storage when IndexedDB rejects (Firefox Private Browsing)', async () => {
    const brokenAdapter: AiChatPersistenceAdapter = {
      async getAll() {
        throw new Error('InvalidStateError: IndexedDB disabled in private mode');
      },
      async get() {
        throw new Error('InvalidStateError');
      },
      async put() {
        throw new Error('InvalidStateError');
      },
      async delete() {
        throw new Error('InvalidStateError');
      },
      async clear() {
        throw new Error('InvalidStateError');
      },
    };
    const chatStore = new PcAiChatStore({ adapter: brokenAdapter });
    const created = await chatStore.createThread({
      scope: { kind: 'general' },
      title: 'Private session chat',
    });
    expect(chatStore.isUsingMemoryFallback()).toBe(true);
    expect((await chatStore.listThreads()).map((t) => t.id)).toEqual([created.id]);
  });

  it('heals deleted courses and lectures to General AI and strips orphaned citations', async () => {
    const chatStore = new PcAiChatStore({ forceMemory: true });
    const thread = await chatStore.createThread({
      scope: { kind: 'course', courseId: 'crs_del' },
      title: 'Course Q&A',
    });
    await chatStore.saveThread({
      ...thread,
      turns: [
        {
          id: 'a1',
          role: 'assistant',
          contentMd: 'Answer [Lec 1 · 02:00]',
          createdAt: 100,
          citations: [
            { key: 'k1', lectureId: 'lec_del', lectureTitle: 'Lec 1', label: 'Lec 1 · 02:00' },
            { key: 'k2', lectureId: 'lec_keep', lectureTitle: 'Lec 2', label: 'Lec 2 · 01:00' },
          ],
          groundedSources: [
            { courseId: 'crs_del', courseTitle: 'Del', lectureId: 'lec_del', lectureTitle: 'Lec 1', matchedPassages: 2 },
            { courseId: 'crs_ok', courseTitle: 'Keep', lectureId: 'lec_keep', lectureTitle: 'Lec 2', matchedPassages: 1 },
          ],
        },
      ],
    });

    const healed = await chatStore.healDeletedEntities(new Set(['crs_del']), new Set(['lec_del']));
    expect(healed.affectedThreadIds).toEqual([thread.id]);

    const updated = await chatStore.getThread(thread.id);
    expect(updated?.scope).toEqual({ kind: 'general' });
    expect(updated?.turns[0]?.citations?.map((c) => c.lectureId)).toEqual(['lec_keep']);
    expect(updated?.turns[0]?.groundedSources?.map((s) => s.lectureId)).toEqual(['lec_keep']);
  });
});

describe('PcAiChatEngine, Thinking Overrides, AbortSignal Stop (C1), Hosted Cloud & Note Block Parser', () => {
  it('maps fast/deep thinking presets without mutating stored AppSettings', () => {
    const before = { ...BASE_SETTINGS };
    const fastSettings = applyThinkingPresetOverride(BASE_SETTINGS, 'fast');
    const deepSettings = applyThinkingPresetOverride(BASE_SETTINGS, 'deep');
    const autoSettings = applyThinkingPresetOverride(BASE_SETTINGS, 'auto');

    expect(BASE_SETTINGS).toEqual(before);
    expect(autoSettings).toBe(BASE_SETTINGS);
    expect(fastSettings.thinkingEffortMode).toBe('custom');
    expect(fastSettings.customThinkingEffort).toBe('minimal');
    expect(deepSettings.thinkingEffortMode).toBe('high');

    const fastPayload = withThinkingEffort(fastSettings, { model: fastSettings.consolidatorModel });
    const deepPayload = withThinkingEffort(deepSettings, { model: deepSettings.consolidatorModel });
    expect((fastPayload.extra_body as { google?: { thinking_config?: { thinking_level?: string } } })?.google?.thinking_config?.thinking_level).toBe('minimal');
    expect((deepPayload.extra_body as { google?: { thinking_config?: { thinking_level?: string } } })?.google?.thinking_config?.thinking_level).toBe('high');
  });

  it('runs General AI with 0 courses/lectures and awaits ensureSecretsHydrated before calling AI', async () => {
    const { store } = makeStore(false);
    const callOrder: string[] = [];
    const ensureSecretsHydrated = vi.fn(async () => {
      callOrder.push('hydrate');
    });
    const askLectureQuestion = vi.fn(async (_s, messages) => {
      callOrder.push('ask');
      expect(messages[0]?.content).toContain('Keyleaf AI');
      expect(messages[0]?.content).not.toContain('SYLLABUS INDEX');
      return { answerMd: 'General reply!', latencyMs: 42 };
    });

    const engine = new PcAiChatEngine({
      store,
      chatStore: new PcAiChatStore({ forceMemory: true }),
      ensureSecretsHydrated,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion,
      },
    });

    const thread = await engine.createThread({ scope: { kind: 'general' } });
    const res = await engine.sendMessage({
      threadId: thread.id,
      scope: { kind: 'general' },
      question: 'Explain Big-O notation',
      thinkingPreset: 'deep',
    });

    expect(callOrder).toEqual(['hydrate', 'ask']);
    expect(res.thread.turns).toHaveLength(2);
    expect(res.thread.turns[1]?.contentMd).toBe('General reply!');
    expect(res.thread.turns[1]?.thinkingUsed).toBe('deep');
  });

  it('halts Personal BYOK SSE streaming mid-stream on AbortSignal Stop with 0 retries, 0 errors, and partial answer marked aborted: true (C1)', async () => {
    const { store } = makeStore(false);
    let pushChunk!: (text: string) => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        pushChunk = (text) => controller.enqueue(new TextEncoder().encode(text));
      },
    });
    const fetchImpl = vi.fn(async () =>
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    ) as unknown as typeof fetch;

    const aiClient = new PcAiClient({ fetchImpl });
    const engine = new PcAiChatEngine({
      store,
      chatStore: new PcAiChatStore({ forceMemory: true }),
      aiClient,
    });

    const thread = await engine.createThread({ scope: { kind: 'general' } });
    const abortCtrl = new AbortController();
    const streamed: string[] = [];
    engine.subscribeStream((ev) => {
      if (ev?.phase === 'content') streamed.push(ev.text);
    });

    const sendPromise = engine.sendMessage({
      threadId: thread.id,
      scope: { kind: 'general' },
      question: 'Write a long proof',
      signal: abortCtrl.signal,
    });

    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    pushChunk('data: {"choices":[{"delta":{"content":"First half of the proof."}}]}\n\n');
    await vi.waitFor(() => expect(streamed.some((t) => t.includes('First half'))).toBe(true));

    abortCtrl.abort();
    const res = await sendPromise;

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(res.aborted).toBe(true);
    expect(res.thread.turns).toHaveLength(2);
    expect(res.thread.turns[1]?.contentMd).toContain('First half of the proof.');
    expect(res.thread.turns[1]?.aborted).toBe(true);
  });

  it('passes valid synthetic lectureIds (ai_chat_general / ai_chat_library) and clean AbortSignal through HostedSynthesisBridge (C1)', async () => {
    const { store } = makeStore(true);
    const postedPayloads: Array<{ lectureId: string; existingBlocks: unknown[] }> = [];

    const cloudFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/synthesis/ask')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          lectureId: string;
          existingBlocks: unknown[];
        };
        postedPayloads.push({ lectureId: body.lectureId, existingBlocks: body.existingBlocks });

        if (init?.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        return new Response(
          JSON.stringify({
            answerMd: 'Hosted answer citing [L1 02:05].',
            citations: [],
            mutations: [],
            model: 'gemini-2.5-flash',
            skippedLockedBlockIds: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const cloudClient = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.example',
      getAuthToken: () => 'tok_test',
      fetchFn: cloudFetch,
    });
    const hostedBridge = new HostedSynthesisBridge({ client: cloudClient });

    const engine = new PcAiChatEngine({
      store,
      chatStore: new PcAiChatStore({ forceMemory: true }),
      hosted: {
        isActive: () => true,
        bridge: hostedBridge,
        getPreferences: () => ({ summaryStyle: 'study' }),
        getRevision: () => store.getRevision(),
      },
      filterPublicBlocks: (_id, blocks) => blocks,
    });

    // 1. General AI -> ai_chat_general & existingBlocks: []
    const genThread = await engine.createThread({ scope: { kind: 'general' } });
    const genRes = await engine.sendMessage({
      threadId: genThread.id,
      scope: { kind: 'general' },
      question: 'Hello hosted general',
    });
    expect(genRes.thread.turns[1]?.contentMd).toContain('Hosted answer');
    expect(postedPayloads[0]?.lectureId).toBe(AI_CHAT_HOSTED_GENERAL_ID);
    expect(postedPayloads[0]?.existingBlocks).toEqual([]);

    // 2. All courses -> ai_chat_library & privacy-filtered blocks + extracted citation
    const libThread = await engine.createThread({ scope: { kind: 'library' } });
    const libRes = await engine.sendMessage({
      threadId: libThread.id,
      scope: { kind: 'library' },
      question: 'What does Dijkstra require?',
    });
    expect(postedPayloads[1]?.lectureId).toBe(AI_CHAT_HOSTED_LIBRARY_ID);
    expect(postedPayloads[1]?.existingBlocks.length).toBeGreaterThan(0);
    expect(libRes.thread.turns[1]?.citations?.[0]?.label).toContain('Algorithms · Shortest Paths · 02:05');

    // 3. Aborted Hosted Cloud request resolves cleanly with aborted: true and 0 retries
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const abortedRes = await hostedBridge.askQuestion({
      lectureId: AI_CHAT_HOSTED_GENERAL_ID,
      question: 'Should abort immediately',
      settings: BASE_SETTINGS,
      existingBlocks: [],
      nextRevision: 2,
      signal: abortCtrl.signal,
    });
    expect(abortedRes.aborted).toBe(true);
    expect(cloudFetch).toHaveBeenCalledTimes(2);
  });

  it('fails closed on privacy error with 0 AI calls, and supports Edit & Resend branching + Regenerate', async () => {
    const { store, courseId } = makeStore(true);
    let callNum = 0;
    const askLectureQuestion = vi.fn(async (_s, messages) => {
      callNum += 1;
      const lastUser = messages[messages.length - 1]?.content ?? '';
      return { answerMd: `Reply #${callNum} to: ${lastUser}`, latencyMs: 10 };
    });

    // 1. Throwing privacy filter -> 0 AI calls
    const failingEngine = new PcAiChatEngine({
      store,
      chatStore: new PcAiChatStore({ forceMemory: true }),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion,
      },
      filterPublicBlocks: () => {
        throw new Error('privacy storage locked');
      },
    });
    const privThread = await failingEngine.createThread({ scope: { kind: 'course', courseId } });
    const privRes = await failingEngine.sendMessage({
      threadId: privThread.id,
      scope: { kind: 'course', courseId },
      question: 'What is in my notes?',
    });
    expect(privRes.emptyNotes).toBe(true);
    expect(askLectureQuestion).not.toHaveBeenCalled();

    // 2. Edit & Resend branching + Regenerate
    const okEngine = new PcAiChatEngine({
      store,
      chatStore: new PcAiChatStore({ forceMemory: true }),
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion,
      },
      filterPublicBlocks: (_id, blocks) => blocks,
    });
    const thread = await okEngine.createThread({ scope: { kind: 'general' } });
    await okEngine.sendMessage({ threadId: thread.id, scope: { kind: 'general' }, question: 'First Q' });
    await okEngine.sendMessage({ threadId: thread.id, scope: { kind: 'general' }, question: 'Second Q' });

    // Edit & Resend from index 0 drops Second Q and its reply cleanly
    const branched = await okEngine.sendMessage({
      threadId: thread.id,
      scope: { kind: 'general' },
      question: 'Edited First Q',
      truncateFromIndex: 0,
    });
    expect(branched.thread.turns).toHaveLength(2);
    expect(branched.thread.turns[0]?.contentMd).toBe('Edited First Q');
    expect(branched.thread.turns[1]?.contentMd).toBe('Reply #3 to: Edited First Q');

    // Regenerate replaces latest assistant turn cleanly
    const regen = await okEngine.sendMessage({
      threadId: thread.id,
      scope: { kind: 'general' },
      question: 'Edited First Q',
      regenerateLast: true,
    });
    expect(regen.thread.turns).toHaveLength(2);
    expect(regen.thread.turns[1]?.contentMd).toBe('Reply #4 to: Edited First Q');
  });

  it('converts rich AI answers into valid atomic Keyleaf NoteBlocks and Study Callout (G1 tables as paragraph)', () => {
    const richMd = [
      '## Key Concepts',
      '',
      'Dijkstra solves single-source shortest paths.',
      '',
      '### Complexity',
      '- Time: $O((V+E)\\log V)$',
      '- Space: $O(V)$',
      '',
      '1. Initialize distances',
      '2. Relax edges',
      '',
      '```python',
      'import heapq',
      '```',
      '',
      '$$',
      'd(v) = \\min(d(v), d(u) + w(u,v))',
      '$$',
      '',
      '| Algorithm | Negative Weights |',
      '| :--- | :--- |',
      '| Dijkstra | No |',
      '| Bellman-Ford | Yes |',
    ].join('\n');

    const blocks = parseAiAnswerToNoteBlocks(richMd, 'blocks');
    expect(blocks.map((b) => b.type)).toEqual([
      'h2',
      'paragraph',
      'h3',
      'bullet',
      'bullet',
      'numbered',
      'numbered',
      'code',
      'math',
      'paragraph',
    ]);
    expect(blocks[0]?.contentMd).toBe('Key Concepts');
    expect(blocks[7]?.codeLang).toBe('python');
    expect(blocks[7]?.contentMd).toContain('import heapq');
    expect(blocks[8]?.contentMd).toContain('d(v)');
    // G1: GFM table stored as paragraph block
    expect(blocks[9]?.type).toBe('paragraph');
    expect(blocks[9]?.contentMd).toContain('| Algorithm | Negative Weights |');

    const callout = parseAiAnswerToNoteBlocks(richMd, 'callout');
    expect(callout).toHaveLength(1);
    expect(callout[0]?.type).toBe('callout');
    expect(callout[0]?.calloutKind).toBe('note');
  });

  it('isolates accounts cleanly on setUserScope: aborts active User A stream and prevents zombie writes into User B (#221 parity)', async () => {
    expect(buildScopedAiChatDbName(null)).toBe('keyleaf_pc_ai_chats_v1');
    expect(buildScopedAiChatDbName('user@example.com')).toBe(
      'keyleaf_pc_ai_chats_v1__u_user_example_com',
    );

    const { store } = makeStore();
    const chatStore = new PcAiChatStore({ forceMemory: true });
    let releaseBlockedStream = () => {};
    const engine = new PcAiChatEngine({
      store,
      chatStore,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn(async (_settings, _messages, onStream, signal) => {
          onStream?.({ phase: 'content', text: 'User A secret partial answer' });
          await new Promise<void>((resolve) => {
            releaseBlockedStream = resolve;
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return {
            answerMd: 'User A secret partial answer',
            latencyMs: 5,
            aborted: Boolean(signal?.aborted),
          };
        }),
      },
    });

    engine.setUserScope('user_a');
    const threadA = await engine.createThread({
      scope: { kind: 'general' },
      title: 'User A Private Chat',
    });
    const inFlight = engine.sendMessage({
      threadId: threadA.id,
      scope: { kind: 'general' },
      question: 'Secret question for User A',
    });

    await new Promise((r) => setTimeout(r, 15));
    engine.setUserScope('user_b');
    releaseBlockedStream();

    const settled = await inFlight;
    expect(settled.aborted).toBe(true);

    const userBThreads = await engine.listThreads();
    expect(userBThreads).toHaveLength(0);
    expect(chatStore.getUserScope()).toBe('user_b');

    // (a) In-flight stream REJECTING with AbortError after setUserScope must NOT write into User B
    const rejectAbortStore = new PcAiChatStore({ forceMemory: true });
    const rejectAbortEngine = new PcAiChatEngine({
      store,
      chatStore: rejectAbortStore,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn(async (_s, _m, onStream, signal) => {
          onStream?.({ phase: 'content', text: 'User A partial before AbortError' });
          await new Promise<void>((_, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
          return { answerMd: '', latencyMs: 1 };
        }),
      },
    });
    rejectAbortEngine.setUserScope('user_a');
    const abortThread = await rejectAbortEngine.createThread({ scope: { kind: 'general' } });
    const abortPromise = rejectAbortEngine.sendMessage({
      threadId: abortThread.id,
      scope: { kind: 'general' },
      question: 'User A abort rejection',
    });
    await new Promise((r) => setTimeout(r, 15));
    rejectAbortEngine.setUserScope('user_b');
    const abortRes = await abortPromise;
    expect(abortRes.aborted).toBe(true);
    expect(await rejectAbortEngine.listThreads()).toHaveLength(0);

    // (b) In-flight stream REJECTING with non-abort 401 error after setUserScope must NOT rollback User A thread into User B
    let rejectWith401 = (_err: Error) => {};
    const reject401Store = new PcAiChatStore({ forceMemory: true });
    const reject401Engine = new PcAiChatEngine({
      store,
      chatStore: reject401Store,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
        askLectureQuestion: vi.fn(async () => {
          await new Promise<void>((_, reject) => {
            rejectWith401 = reject;
          });
          return { answerMd: '', latencyMs: 1 };
        }),
      },
    });
    reject401Engine.setUserScope('user_a');
    const authThread = await reject401Engine.createThread({ scope: { kind: 'general' } });
    const authPromise = reject401Engine.sendMessage({
      threadId: authThread.id,
      scope: { kind: 'general' },
      question: 'User A 401 race',
    });
    await new Promise((r) => setTimeout(r, 15));
    reject401Engine.setUserScope('user_b');
    rejectWith401(new Error('401 Unauthorized'));
    const authRes = await authPromise;
    expect(authRes.aborted).toBe(true);
    expect(await reject401Engine.listThreads()).toHaveLength(0);

    // (c) Queued PcAiChatStore.saveThread behind a slow writeChain racing with setUserScope must NOT execute after scope switch
    let releaseFirstPut = () => {};
    const putIdsAfterSwitch: string[] = [];
    let switchedToB = false;
    const savedByUser = new Map<string, AiChatThread[]>();
    const slowAdapter: AiChatPersistenceAdapter = {
      async getAll() {
        const bucket = switchedToB ? 'user_b' : 'user_a';
        return [...(savedByUser.get(bucket) ?? [])];
      },
      async get(id) {
        const bucket = switchedToB ? 'user_b' : 'user_a';
        return (savedByUser.get(bucket) ?? []).find((t) => t.id === id);
      },
      async put(thread) {
        const targetBucket = switchedToB ? 'user_b' : 'user_a';
        if (switchedToB) {
          putIdsAfterSwitch.push(thread.id);
        }
        if (thread.id === 'chat_user_a_1') {
          await new Promise<void>((resolve) => {
            releaseFirstPut = resolve;
          });
        }
        const list = savedByUser.get(targetBucket) ?? [];
        list.push(thread);
        savedByUser.set(targetBucket, list);
      },
      async delete() {},
      async clear() {},
    };
    const raceStore = new PcAiChatStore({ adapter: slowAdapter });
    raceStore.setUserScope('user_a');
    const firstWrite = raceStore.saveThread({
      id: 'chat_user_a_1',
      title: 'User A First',
      pinned: false,
      scope: { kind: 'general' },
      thinkingPreset: 'auto',
      turns: [],
      createdAt: 1,
      updatedAt: 1,
    });
    // Queue a second write behind the slow first write
    const queuedWrite = raceStore.saveThread({
      id: 'chat_user_a_queued',
      title: 'User A Queued Secret',
      pinned: false,
      scope: { kind: 'general' },
      thinkingPreset: 'auto',
      turns: [],
      createdAt: 2,
      updatedAt: 2,
    });
    await new Promise((r) => setTimeout(r, 15));
    // Switch account while first write is in-flight and second write is queued
    switchedToB = true;
    raceStore.setUserScope('user_b');
    releaseFirstPut();
    await Promise.all([firstWrite, queuedWrite]);
    expect(putIdsAfterSwitch).toEqual([]);
    expect(await raceStore.listThreads()).toHaveLength(0);
  });
});
