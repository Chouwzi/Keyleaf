import { describe, expect, it, vi } from 'vitest';
import {
  fetchHostedModelCatalog,
  loadStoredServiceMode,
  normalizePersonalModelsUrl,
  probePersonalServerModels,
  resolveEffectiveServiceMode,
  resolveHostedCloudBaseUrl,
  saveStoredServiceMode,
  SERVICE_MODE_STORAGE_KEY,
} from './aiServiceConfig';
import { BrowserLiveHostLink } from './browserLiveHostLink';
import type { HostToWebFrame } from './hostLink';
import { NotebookStore } from './notebookStore';
import { CloudSyncClient, CloudSyncError } from './pwa/cloudSyncClient';
import {
  convertCloudMutationsToBlockDeltas,
  HostedSynthesisBridge,
} from './pwa/hostedSynthesisBridge';
import type { NoteBlock } from './types';

function makeMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (key: string) => backing.get(key) ?? null,
    key: (index: number) => Array.from(backing.keys())[index] ?? null,
    removeItem: (key: string) => {
      backing.delete(key);
    },
    setItem: (key: string, value: string) => {
      backing.set(key, value);
    },
  };
}

describe('aiServiceConfig (Hosted vs Personal Service configuration & model probing)', () => {
  it('validates hosted cloud URLs strictly (HTTPS or localhost/127.0.0.1 only)', () => {
    expect(resolveHostedCloudBaseUrl('https://api.keyleaf.dev/')).toBe('https://api.keyleaf.dev');
    expect(resolveHostedCloudBaseUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(resolveHostedCloudBaseUrl('http://localhost:8787')).toBe('http://localhost:8787');

    expect(resolveHostedCloudBaseUrl('')).toBeNull();
    expect(resolveHostedCloudBaseUrl(null)).toBeNull();
    expect(resolveHostedCloudBaseUrl('http://api.keyleaf.dev')).toBeNull();
    expect(resolveHostedCloudBaseUrl('http://169.254.169.254')).toBeNull();
    expect(resolveHostedCloudBaseUrl('https://user:pass@api.keyleaf.dev')).toBeNull();
    expect(resolveHostedCloudBaseUrl('javascript:alert(1)')).toBeNull();
  });

  it('persists and resolves service mode non-destructively while keeping offline builds in personal mode', () => {
    const storage = makeMemoryStorage();

    // When cloudSync is unavailable (default offline/test builds), always resolves to personal
    saveStoredServiceMode('hosted', storage);
    expect(loadStoredServiceMode(storage)).toBe('hosted');
    expect(
      resolveEffectiveServiceMode({
        cloudSyncAvailable: false,
        storage,
      }),
    ).toBe('personal');

    // When cloudSync is available, honors stored preference
    expect(
      resolveEffectiveServiceMode({
        cloudSyncAvailable: true,
        storage,
      }),
    ).toBe('hosted');

    saveStoredServiceMode('personal', storage);
    expect(loadStoredServiceMode(storage)).toBe('personal');
    expect(
      resolveEffectiveServiceMode({
        cloudSyncAvailable: true,
        storage,
      }),
    ).toBe('personal');

    // Legacy 'byok' value maps cleanly to 'personal'
    storage.setItem(SERVICE_MODE_STORAGE_KEY, JSON.stringify({ mode: 'byok' }));
    expect(loadStoredServiceMode(storage)).toBe('personal');

    // Fresh user without stored mode defaults to hosted when cloudSyncAvailable=true,
    // unless existing personal credentials are already configured
    const freshStorage = makeMemoryStorage();
    expect(
      resolveEffectiveServiceMode({
        cloudSyncAvailable: true,
        hasPersonalCredentials: false,
        storage: freshStorage,
      }),
    ).toBe('hosted');
    expect(
      resolveEffectiveServiceMode({
        cloudSyncAvailable: true,
        hasPersonalCredentials: true,
        storage: freshStorage,
      }),
    ).toBe('personal');
  });

  it('fetches hosted model catalog from Keyleaf Server via GET /v1/models with credentials: omit by default', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.keyleaf.dev/v1/models');
      expect(init?.credentials).toBe('omit');
      expect((init?.headers as Headers | undefined)?.get('Authorization')).toBeNull();
      return new Response(
        JSON.stringify({
          catalogVersion: 1,
          updatedAt: 1765450000000,
          defaultFastModel: 'gemini-flash-lite-latest',
          defaultDeepModel: 'gemini-flash-lite-latest',
          models: [
            {
              id: 'gemini-flash-lite-latest',
              displayName: 'Gemini Flash Lite',
              provider: 'gemini',
              tier: 'fast',
              roles: ['fast', 'deep'],
              supportsAudio: true,
              supportsNativeOgg: true,
              supportsStreaming: true,
              priority: 10,
              isDefaultFast: true,
              isDefaultDeep: true,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const catalog = await fetchHostedModelCatalog({
      baseUrl: 'https://api.keyleaf.dev/',
      fetchFn: fetchMock,
    });
    expect(catalog.defaultFastModel).toBe('gemini-flash-lite-latest');
    expect(catalog.models).toHaveLength(1);

    await expect(fetchHostedModelCatalog({ baseUrl: '' })).rejects.toBeInstanceOf(CloudSyncError);
  });

  it('normalizes personal server URLs and probes OpenAI and Keyleaf /models payloads without throwing on failure', async () => {
    expect(normalizePersonalModelsUrl('https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1/models',
    );
    expect(normalizePersonalModelsUrl('https://api.openai.com/v1/chat/completions')).toBe(
      'https://api.openai.com/v1/models',
    );
    expect(normalizePersonalModelsUrl('https://generativelanguage.googleapis.com/v1beta')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/models',
    );
    expect(normalizePersonalModelsUrl('http://127.0.0.1:8045')).toBe(
      'http://127.0.0.1:8045/v1/models',
    );
    expect(normalizePersonalModelsUrl('http://169.254.169.254/v1')).toBeNull();
    expect(normalizePersonalModelsUrl('http://generativelanguage.googleapis.com/v1beta')).toBeNull();

    // 1. OpenAI format { data: [{ id }] } — prioritizes gemini-flash-lite-latest first
    const openaiFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.example.com/v1/models');
      expect((init?.headers as Headers).get('Authorization')).toBe('Bearer sk-personal-123');
      expect((init?.headers as Headers).get('CF-Access-Client-Id')).toBe('cf-id');
      expect(init?.redirect).toBe('error');
      return new Response(
        JSON.stringify({
          data: [
            { id: 'gpt-4o-mini' },
            { id: 'gemini-flash-lite-latest' },
            { id: '../evil-id' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const openaiResult = await probePersonalServerModels(
      {
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-personal-123',
        cfAccessClientId: 'cf-id',
        cfAccessClientSecret: '',
      },
      { fetchFn: openaiFetch },
    );
    expect(openaiResult.ok).toBe(true);
    expect(openaiResult.models.map((m) => m.id)).toEqual([
      'gemini-flash-lite-latest',
      'gpt-4o-mini',
    ]);

    // 2. Keyleaf format { models: [{ id, displayName }] }
    const keyleafFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          models: [
            { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', enabled: true },
            { id: 'disabled-mode', displayName: 'Disabled', enabled: false },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const keyleafResult = await probePersonalServerModels(
      {
        baseUrl: 'https://custom.keyleaf.dev',
        apiKey: '',
        cfAccessClientId: '',
        cfAccessClientSecret: '',
      },
      { fetchFn: keyleafFetch },
    );
    expect(keyleafResult.ok).toBe(true);
    expect(keyleafResult.models).toEqual([
      { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
    ]);

    // 3. Failure/CORS returns ok: false with plain error (never throws)
    const failingFetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch (CORS)');
    }) as unknown as typeof fetch;

    const failedResult = await probePersonalServerModels(
      {
        baseUrl: 'https://blocked.example.com/v1',
        apiKey: 'sk-test',
        cfAccessClientId: '',
        cfAccessClientSecret: '',
      },
      { fetchFn: failingFetch },
    );
    expect(failedResult.ok).toBe(false);
    expect(failedResult.models).toEqual([]);
    expect(failedResult.error).toBe('Could not load mode list. Enter a mode name directly.');
  });

  it('routes HostedSynthesisBridge and BrowserLiveHostLink hosted mode cleanly with MODEL_NOT_ALLOWED self-heal and user_locked preservation', async () => {
    const validWav = new Uint8Array(64);
    validWav.set([0x52, 0x49, 0x46, 0x46], 0);
    validWav.set([0x57, 0x41, 0x56, 0x45], 8);

    const seenRoutes: string[] = [];
    const seenModels: string[] = [];
    let chunkAttempts = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      seenRoutes.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      if (url.pathname === '/v1/health') {
        return new Response(
          JSON.stringify({ ok: true, service: 'keyleaf-cloud-backbone', version: '1.5.0' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/v1/models') {
        return new Response(
          JSON.stringify({
            catalogVersion: 1,
            updatedAt: 1765450000000,
            defaultFastModel: 'gemini-flash-lite-latest',
            defaultDeepModel: 'gemini-flash-lite-latest',
            models: [
              {
                id: 'gemini-flash-lite-latest',
                displayName: 'Gemini Flash Lite',
                provider: 'gemini',
                tier: 'fast',
                roles: ['fast', 'deep'],
                supportsAudio: true,
                supportsNativeOgg: true,
                supportsStreaming: true,
                priority: 10,
                isDefaultFast: true,
                isDefaultDeep: true,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/v1/synthesis/chunk_synthesis') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenModels.push(String(body['model'] ?? ''));
        chunkAttempts += 1;
        if (chunkAttempts === 1) {
          return new Response(JSON.stringify({ error: { code: 'MODEL_DISABLED' } }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            action: 'chunk_synthesis',
            lectureId: body['lectureId'],
            provider: 'gemini',
            model: 'gemini-flash-lite-latest',
            audioDeliveryMode: 'wav_passthrough',
            verbatimTranscript: 'Binary search divides the search interval in half.',
            answerMd: null,
            citations: [],
            mutations: [
              {
                type: 'insert',
                afterBlockId: null,
                block: {
                  id: 'blk_hosted_1',
                  type: 'bullet',
                  contentMd: 'Binary search halves the interval each step.',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 0,
                  audioEndMs: 4000,
                  status: 'draft',
                },
              },
              {
                type: 'update',
                block: {
                  id: 'blk_locked',
                  type: 'paragraph',
                  contentMd: 'Attempted overwrite of locked block',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 0,
                  audioEndMs: 1000,
                  status: 'stable',
                },
              },
            ],
            skippedLockedBlockIds: ['blk_locked'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/v1/synthesis/ask') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            action: 'ask',
            lectureId: body['lectureId'],
            provider: 'gemini',
            model: 'gemini-flash-lite-latest',
            audioDeliveryMode: 'text_only',
            verbatimTranscript: '',
            answerMd: 'Binary search runs in $O(\\log n)$ time.',
            citations: [{ label: '00:00', blockId: 'blk_hosted_1', audioStartMs: 0 }],
            mutations: [],
            skippedLockedBlockIds: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const cloudClient = new CloudSyncClient({
      baseUrl: 'https://api.keyleaf.dev',
      getAuthToken: () => 'jwt-hosted-session',
      fetchFn: fetchMock,
    });
    const bridge = new HostedSynthesisBridge({ client: cloudClient });

    // 1. convertCloudMutationsToBlockDeltas strictly skips user_locked blocks
    const lockedBlock: NoteBlock = {
      id: 'blk_locked',
      lectureId: 'lec_1',
      sortKey: 'a0',
      type: 'paragraph',
      contentMd: 'User manual note',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 1000,
      status: 'user_locked',
      supersededBy: null,
      revision: 1,
      updatedAt: 100,
    };
    const chunkRes = await bridge.synthesizeAudioChunk({
      lectureId: 'lec_1',
      wavBytes: validWav,
      startMs: 0,
      endMs: 4000,
      settings: { liveModel: 'retired-mode' },
      existingBlocks: [lockedBlock],
      nextRevision: 2,
    });
    expect(chunkRes.fallbackModelUsed).toBe('gemini-flash-lite-latest');
    expect(seenModels).toEqual(['retired-mode', 'gemini-flash-lite-latest']);
    expect(chunkRes.deltas).toHaveLength(1);
    expect(chunkRes.deltas[0]!.type).toBe('insert');

    // 2. Direct delta conversion also filters locked targets
    const filteredDeltas = convertCloudMutationsToBlockDeltas(
      'lec_1',
      [{ type: 'retract', blockId: 'blk_locked', reason: 'test', supersededBy: null }],
      { existingBlocks: [lockedBlock], nextRevision: 3, nowMs: 200 },
    );
    expect(filteredDeltas).toHaveLength(0);

    // 3. BrowserLiveHostLink exposes cloudSync: true and routes vault.testEndpoint & ask to hosted server
    const storage = makeMemoryStorage();
    const store = new NotebookStore();
    const course = store.saveCourse({ title: 'Algorithms', colorHex: '#2563EB' });
    const lecture = store.createLecture(course.id, 'Lecture 1');
    const byokTestSpy = vi.fn();

    const hostLink = new BrowserLiveHostLink({
      store,
      cloudSyncClient: cloudClient,
      serviceModeStorage: storage,
      aiClient: {
        testConnection: byokTestSpy,
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
      },
    });
    const frames: HostToWebFrame[] = [];
    hostLink.subscribe((frame) => frames.push(frame));

    hostLink.send({ frame: 'intent_req', intentId: 'req_ready', domain: 'notebook', op: 'notebook.ready', payload: {} });
    const vaultReset = frames.find(
      (f): f is Extract<HostToWebFrame, { frame: 'state_patch'; domain: 'vault'; kind: 'reset' }> =>
        f.frame === 'state_patch' && f.domain === 'vault' && f.kind === 'reset',
    );
    expect(vaultReset?.patch.capabilities.cloudSync).toBe(true);

    hostLink.send({
      frame: 'intent_req',
      intentId: 'req_test',
      domain: 'vault',
      op: 'vault.testEndpoint',
      payload: { config: { liveModel: 'gemini-flash-lite-latest' } },
    });
    await vi.waitFor(() => {
      const reply = frames.find((f) => f.frame === 'intent_res' && f.intentId === 'req_test');
      expect(reply).toBeDefined();
      expect(reply && reply.frame === 'intent_res' && reply.ok).toBe(true);
    });
    expect(byokTestSpy).not.toHaveBeenCalled();

    hostLink.send({
      frame: 'intent_req',
      intentId: 'req_ask',
      domain: 'notebook',
      op: 'notebook.runAssistant',
      payload: { action: 'ask', lectureId: lecture.id, question: 'What is the complexity?' },
    });
    await vi.waitFor(() => {
      const reply = frames.find((f) => f.frame === 'intent_res' && f.intentId === 'req_ask');
      expect(reply && reply.frame === 'intent_res' && reply.ok).toBe(true);
    });
    const turns = store.getQaTurns(lecture.id);
    expect(turns).toHaveLength(2);
    expect(turns[1]!.contentMd).toContain('O(\\log n)');
    expect(seenRoutes).toContain('GET /v1/health');
    expect(seenRoutes).toContain('GET /v1/models');
    expect(seenRoutes).toContain('POST /v1/synthesis/ask');
  });

  it('defaults BrowserLiveHostLink cloudBaseUrl mode to credentials: omit on unauthenticated GET /v1/health and GET /v1/models', async () => {
    const seenCredentials: Array<{ path: string; credentials: RequestCredentials | undefined }> = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      seenCredentials.push({ path: url.pathname, credentials: init?.credentials });
      if (url.pathname === '/v1/health') {
        return new Response(
          JSON.stringify({ ok: true, service: 'keyleaf-cloud-backbone', version: '1.5.0' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          catalogVersion: 1,
          updatedAt: 1765450000000,
          defaultFastModel: 'gemini-flash-lite-latest',
          defaultDeepModel: 'gemini-flash-lite-latest',
          models: [
            {
              id: 'gemini-flash-lite-latest',
              displayName: 'Gemini Flash Lite',
              provider: 'gemini',
              tier: 'fast',
              roles: ['fast', 'deep'],
              supportsAudio: true,
              supportsNativeOgg: true,
              supportsStreaming: true,
              priority: 10,
              isDefaultFast: true,
              isDefaultDeep: true,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    vi.stubGlobal('fetch', fetchSpy);
    try {
      const storage = makeMemoryStorage();
      const store = new NotebookStore();
      const hostLink = new BrowserLiveHostLink({
        store,
        cloudBaseUrl: 'https://api.keyleaf.dev',
        serviceModeStorage: storage,
      });
      const frames: HostToWebFrame[] = [];
      hostLink.subscribe((frame) => frames.push(frame));

      hostLink.send({
        frame: 'intent_req',
        intentId: 'req_cors_check',
        domain: 'vault',
        op: 'vault.testEndpoint',
        payload: { config: { liveModel: 'gemini-flash-lite-latest' } },
      });

      await vi.waitFor(() => {
        const reply = frames.find((f) => f.frame === 'intent_res' && f.intentId === 'req_cors_check');
        expect(reply && reply.frame === 'intent_res' && reply.ok).toBe(true);
      });

      expect(seenCredentials).toEqual(
        expect.arrayContaining([
          { path: '/v1/health', credentials: 'omit' },
          { path: '/v1/models', credentials: 'omit' },
        ]),
      );
      hostLink.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('triggers importAudioFile auto-rebuild in hosted mode without a personal apiKey', async () => {
    const sampleRate = 16_000;
    const pcm = new Float32Array(sampleRate * 3);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    }
    vi.stubGlobal('window', {
      AudioContext: class {
        async decodeAudioData() {
          return {
            duration: 3,
            sampleRate,
            numberOfChannels: 1,
            getChannelData: () => pcm,
          };
        }
        async close() {
          return undefined;
        }
      },
    });

    const synthesisCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      synthesisCalls.push(url.pathname);
      return new Response(
        JSON.stringify({
          action: url.pathname.endsWith('/rebuild') ? 'rebuild' : 'chunk_synthesis',
          lectureId: 'lec_imported',
          provider: 'gemini',
          model: 'gemini-flash-lite-latest',
          audioDeliveryMode: 'wav_passthrough',
          verbatimTranscript: 'Imported hosted lecture speech',
          answerMd: null,
          citations: [],
          mutations: [
            {
              type: 'insert',
              afterBlockId: null,
              block: {
                id: 'blk_imp_1',
                type: 'paragraph',
                contentMd: 'Notes generated from imported audio in hosted mode.',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 0,
                audioEndMs: 3000,
                status: 'stable',
              },
            },
          ],
          skippedLockedBlockIds: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    try {
      const storage = makeMemoryStorage();
      const store = new NotebookStore({
        defaultEndpoint: { baseUrl: '' },
        defaultSecrets: { apiKey: '' },
      });
      const course = store.saveCourse({ title: 'Physics', colorHex: '#2563EB' });
      const cloudClient = new CloudSyncClient({
        baseUrl: 'https://api.keyleaf.dev',
        getAuthToken: () => 'jwt-hosted-import',
        fetchFn: fetchMock,
      });
      const hostLink = new BrowserLiveHostLink({
        store,
        cloudSyncClient: cloudClient,
        serviceModeStorage: storage,
      });

      const importedId = await hostLink.importAudioFile(
        course.id,
        new File([new Uint8Array(128)], 'seminar.wav', { type: 'audio/wav' }),
      );
      expect(importedId).toBeTruthy();

      await vi.waitFor(() => {
        expect(synthesisCalls).toContain('/v1/synthesis/chunk_synthesis');
      });
      await vi.waitFor(() => {
        const blocks = store.getBlocks(importedId!);
        expect(blocks.some((b) => b.contentMd.includes('imported audio in hosted mode'))).toBe(true);
      });
      hostLink.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
