import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchHostedModelCatalog,
  getSameOriginCloudCandidate,
  loadStoredServiceMode,
  normalizePersonalModelsUrl,
  probePersonalServerModels,
  resolveEffectiveServiceMode,
  resolveHostedCloudBaseUrl,
  saveStoredServiceMode,
  SERVICE_MODE_STORAGE_KEY,
  setCloudAuthTokenProvider,
} from './aiServiceConfig';
import { BrowserLiveHostLink, PINNED_MEET_EXTENSION_ORIGIN } from './browserLiveHostLink';
import type { HostToWebFrame } from './hostLink';
import type { BrowserAudioSessionCallbacks } from './live-browser/pcAudioEngine';
import { buildAiConfigFingerprint } from './live-browser/pipelineRetry';
import { NotebookStore } from './notebookStore';
import {
  CLOUD_SYNC_USER_MESSAGES,
  CloudSyncClient,
  CloudSyncError,
  isBlockedMetadataHost,
} from './pwa/cloudSyncClient';
import {
  convertCloudMutationsToBlockDeltas,
  HostedSynthesisBridge,
} from './pwa/hostedSynthesisBridge';
import {
  createCatalogJsonResponse,
  createHealthJsonResponse,
  createValidWavBytes,
  makeMemoryStorage,
} from './testCatalogFixtures';
import type { NoteBlock } from './types';

afterEach(() => {
  setCloudAuthTokenProvider(null);
});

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

    // Fresh user without stored mode defaults to hosted when cloudSyncAvailable=true and auth is present,
    // and safely defaults to personal when unauthenticated or when personal credentials are already configured
    const freshStorage = makeMemoryStorage();
    expect(
      resolveEffectiveServiceMode({
        cloudSyncAvailable: true,
        hasPersonalCredentials: false,
        hasCloudAuth: true,
        storage: freshStorage,
      }),
    ).toBe('hosted');
    expect(
      resolveEffectiveServiceMode({
        cloudSyncAvailable: true,
        hasPersonalCredentials: false,
        hasCloudAuth: false,
        storage: freshStorage,
      }),
    ).toBe('personal');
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
      return createCatalogJsonResponse();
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

    // 4. Google OpenAI-compat /v1beta/openai/models returns id: "models/..." with snake_case display_name
    //    and OpenRouter/Together returns single-slash "provider/model" IDs while traversal stays rejected.
    const googleModelsFetch = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('https://generativelanguage.googleapis.com/v1beta/openai/models');
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'models/gemini-3-flash-preview',
              object: 'model',
              owned_by: 'google',
              display_name: 'Gemini 3 Flash Preview',
            },
            {
              id: 'models/gemini-flash-lite-latest',
              object: 'model',
              owned_by: 'google',
              display_name: 'Gemini Flash-Lite Latest',
            },
            { id: 'google/gemini-2.5-flash', display_name: 'Google: Gemini 2.5 Flash' },
            { id: 'models/../evil-traversal' },
            { id: 'provider/../../escape' },
            { id: 'a/b/c' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const googleResult = await probePersonalServerModels(
      {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
        apiKey: 'test-key',
        cfAccessClientId: '',
        cfAccessClientSecret: '',
      },
      { fetchFn: googleModelsFetch },
    );
    expect(googleResult.ok).toBe(true);
    expect(googleResult.models).toEqual([
      { id: 'gemini-flash-lite-latest', displayName: 'Gemini Flash-Lite Latest' },
      { id: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash Preview' },
      { id: 'google/gemini-2.5-flash', displayName: 'Google: Gemini 2.5 Flash' },
    ]);
  });

  it('keeps Ollama-style colon-tagged model IDs (llama3.2:latest, qwen2.5:7b) in discovery results', async () => {
    const ollamaFetch = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('http://127.0.0.1:11434/v1/models');
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'llama3.2:latest' },
            { id: 'qwen2.5:7b' },
            { id: 'meta-llama/llama3.2:latest' },
            { id: 'still-not/allowed:tag' },
            { id: 'a/b/c' },
            { id: 'bad id with spaces' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const result = await probePersonalServerModels(
      {
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        cfAccessClientId: '',
        cfAccessClientSecret: '',
      },
      { fetchFn: ollamaFetch },
    );

    const ids = result.models.map((m) => m.id);
    expect(result.ok).toBe(true);
    expect(ids).toContain('llama3.2:latest');
    expect(ids).toContain('qwen2.5:7b');
    expect(ids).toContain('meta-llama/llama3.2:latest');
    // Traversal, multi-slash, and whitespace IDs are still rejected.
    expect(ids).not.toContain('a/b/c');
    expect(ids).not.toContain('bad id with spaces');
    expect(ids.every((id) => !id.includes('..'))).toBe(true);
  });

  it('routes HostedSynthesisBridge and BrowserLiveHostLink hosted mode cleanly with MODEL_NOT_ALLOWED self-heal and user_locked preservation', async () => {
    const validWav = createValidWavBytes();

    const seenRoutes: string[] = [];
    const seenModels: string[] = [];
    let chunkAttempts = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      seenRoutes.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      if (url.pathname === '/v1/health') {
        return createHealthJsonResponse();
      }
      if (url.pathname === '/v1/models') {
        return createCatalogJsonResponse({ authenticated: true, serverModeAvailable: true });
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

  it('defaults BrowserLiveHostLink cloudBaseUrl mode to credentials: omit and fails testConnection closed when unauthenticated or unavailable (F-03)', async () => {
    const seenCredentials: Array<{ path: string; credentials: RequestCredentials | undefined }> = [];
    let catalogOverrides: Record<string, unknown> = { authenticated: false, serverModeAvailable: true };
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      seenCredentials.push({ path: url.pathname, credentials: init?.credentials });
      if (url.pathname === '/v1/health') {
        return createHealthJsonResponse();
      }
      return createCatalogJsonResponse(catalogOverrides);
    }) as unknown as typeof fetch;

    vi.stubGlobal('fetch', fetchSpy);
    try {
      const storage = makeMemoryStorage();
      saveStoredServiceMode('hosted', storage);
      const store = new NotebookStore();
      const hostLink = new BrowserLiveHostLink({
        store,
        cloudBaseUrl: 'https://api.keyleaf.dev',
        serviceModeStorage: storage,
      });
      const frames: HostToWebFrame[] = [];
      hostLink.subscribe((frame) => frames.push(frame));

      // 1. Unauthenticated hosted test uses credentials: 'omit' and reports AUTH_REQUIRED (never false-positive ok: true)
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
        const data = reply && reply.frame === 'intent_res' && reply.ok ? (reply.data as { ok: boolean; error?: string }) : null;
        expect(data?.ok).toBe(false);
        expect(data?.error).toBe(CLOUD_SYNC_USER_MESSAGES.AUTH_REQUIRED);
      });

      expect(seenCredentials).toEqual(
        expect.arrayContaining([
          { path: '/v1/health', credentials: 'omit' },
          { path: '/v1/models', credentials: 'omit' },
        ]),
      );

      // 2. Registering an in-memory auth token flips hasCloudAuth() true and fails with SERVICE_UNAVAILABLE when serverModeAvailable === false
      setCloudAuthTokenProvider(() => 'jwt-live-in-memory');
      expect(hostLink.hasCloudAuth()).toBe(true);
      catalogOverrides = { authenticated: true, serverModeAvailable: false };
      const maintenanceRes = await hostLink.testEndpointForMode(
        { config: { liveModel: 'gemini-flash-lite-latest' } },
        'hosted',
      );
      expect(maintenanceRes.ok).toBe(false);
      expect(maintenanceRes.error).toBe(CLOUD_SYNC_USER_MESSAGES.SERVICE_UNAVAILABLE);

      // 3. Authenticated + serverModeAvailable: true passes cleanly
      catalogOverrides = { authenticated: true, serverModeAvailable: true };
      const okRes = await hostLink.testEndpointForMode(
        { config: { liveModel: 'gemini-flash-lite-latest' } },
        'hosted',
      );
      expect(okRes.ok).toBe(true);

      // 4. Expired session (authenticated: false even with token) fails with AUTH_REQUIRED
      catalogOverrides = { authenticated: false, serverModeAvailable: true };
      const expiredRes = await hostLink.testEndpointForMode(
        { config: { liveModel: 'gemini-flash-lite-latest' } },
        'hosted',
      );
      expect(expiredRes.ok).toBe(false);
      expect(expiredRes.error).toBe(CLOUD_SYNC_USER_MESSAGES.AUTH_REQUIRED);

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

  it('blocks IPv4-mapped IPv6 and fe80::/10 metadata hosts, omits credentials over non-loopback HTTP, and probes saved vault keys via HostLink (F-06)', async () => {
    const blockedHosts = [
      '169.254.169.254',
      '169.254.170.2',
      '100.100.100.200',
      '192.0.0.192',
      '0.0.0.0',
      '::',
      'fd00:ec2::254',
      'fe80::1',
      'fe90::1',
      'fea0::1',
      'febf::1',
      '::ffff:100.100.100.200',
      '::ffff:6464:64c8',
      '::ffff:192.0.0.192',
      '::ffff:c000:c0',
      '::ffff:0:6464:64c8',
      'metadata.google.internal...',
    ];
    for (const host of blockedHosts) {
      expect(isBlockedMetadataHost(host), `Expected blocked: ${host}`).toBe(true);
    }
    expect(isBlockedMetadataHost('127.0.0.1')).toBe(false);
    expect(isBlockedMetadataHost('::1')).toBe(false);
    expect(normalizePersonalModelsUrl('http://[::ffff:100.100.100.200]/v1')).toBeNull();
    expect(normalizePersonalModelsUrl('http://[::ffff:192.0.0.192]/v1')).toBeNull();
    expect(normalizePersonalModelsUrl('http://[febf::1]/v1')).toBeNull();
    expect(normalizePersonalModelsUrl('http://[::1]:8045/v1')).toBe('http://[::1]:8045/v1/models');

    // Non-loopback http:// MUST NOT transmit Authorization or CF Access secrets in cleartext
    const capturedAuthByUrl = new Map<string, { auth: string | null; cfSecret: string | null }>();
    const probeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Headers;
      capturedAuthByUrl.set(String(input), {
        auth: headers.get('Authorization'),
        cfSecret: headers.get('CF-Access-Client-Secret'),
      });
      return new Response(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    await probePersonalServerModels(
      {
        baseUrl: 'http://api.openai.com/v1',
        apiKey: 'sk-cleartext-secret',
        cfAccessClientId: 'cf-id',
        cfAccessClientSecret: 'cf-cleartext-secret',
      },
      { fetchFn: probeFetch },
    );
    expect(capturedAuthByUrl.get('http://api.openai.com/v1/models')).toEqual({
      auth: null,
      cfSecret: null,
    });

    await probePersonalServerModels(
      {
        baseUrl: 'http://127.0.0.1:8045/v1',
        apiKey: 'sk-loopback-ok',
        cfAccessClientId: 'cf-id',
        cfAccessClientSecret: 'cf-loopback-ok',
      },
      { fetchFn: probeFetch },
    );
    expect(capturedAuthByUrl.get('http://127.0.0.1:8045/v1/models')).toEqual({
      auth: 'Bearer sk-loopback-ok',
      cfSecret: 'cf-loopback-ok',
    });

    // BrowserLiveHostLink.probePersonalModels uses saved vault credentials when UI form sends redacted empty apiKey
    vi.stubGlobal('fetch', probeFetch);
    try {
      const store = new NotebookStore({
        defaultEndpoint: { baseUrl: 'https://saved-byok.example/v1' },
        defaultSecrets: { apiKey: 'sk-saved-in-vault', cfAccessClientSecret: 'cf-saved-secret' },
      });
      const hostLink = new BrowserLiveHostLink({ store });
      const savedProbe = await hostLink.probePersonalModels({
        config: { baseUrl: 'https://saved-byok.example/v1' },
      });
      expect(savedProbe.ok).toBe(true);
      expect(capturedAuthByUrl.get('https://saved-byok.example/v1/models')).toEqual({
        auth: 'Bearer sk-saved-in-vault',
        cfSecret: 'cf-saved-secret',
      });

      // Clearing key omits saved credential during probe
      await hostLink.probePersonalModels({
        config: { baseUrl: 'https://saved-byok.example/v1' },
        writeOnlySecrets: { apiKey: null, cfAccessClientSecret: null },
      });
      expect(capturedAuthByUrl.get('https://saved-byok.example/v1/models')).toEqual({
        auth: null,
        cfSecret: null,
      });
      hostLink.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('includes service mode in buildAiConfigFingerprint and clears hosted circuit breakers when switching to Personal BYOK (F-02, F-08, F-09)', async () => {
    const sampleSettings = {
      baseUrl: 'https://my-byok.example/v1',
      apiKey: 'sk-byok',
      liveModel: 'gemini-flash-lite-latest',
      consolidatorModel: 'gemini-flash-lite-latest',
      cfAccessClientId: '',
      cfAccessClientSecret: '',
    };
    expect(
      buildAiConfigFingerprint(sampleSettings, {
        serviceMode: 'hosted',
        cloudBaseUrl: 'https://api.keyleaf.dev',
      }),
    ).not.toBe(
      buildAiConfigFingerprint(sampleSettings, {
        serviceMode: 'personal',
        cloudBaseUrl: '',
      }),
    );

    // Malformed mutations payload (null / invalid BlockType / non-string contentMd) never throws (F-08)
    expect(
      convertCloudMutationsToBlockDeltas('lec_1', null, {
        existingBlocks: [],
        nextRevision: 1,
        nowMs: 100,
      }),
    ).toEqual([]);
    expect(
      convertCloudMutationsToBlockDeltas(
        'lec_1',
        [
          {
            type: 'insert',
            afterBlockId: null,
            block: {
              id: 'blk_bad_type',
              type: 'invalid_type' as unknown as NoteBlock['type'],
              contentMd: 'bad',
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 1000,
              status: 'draft',
            },
          },
          {
            type: 'insert',
            afterBlockId: null,
            block: {
              id: 'blk_bad_content',
              type: 'paragraph',
              contentMd: 123 as unknown as string,
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 1000,
              status: 'draft',
            },
          },
        ],
        { existingBlocks: [], nextRevision: 1, nowMs: 100 },
      ),
    ).toEqual([]);

    // Drain loop: FORBIDDEN opens permanent breaker -> 2nd chunk skipped; switching to Personal clears breaker cleanly;
    // retryable NETWORK_UNAVAILABLE preserves hosted error message; Meet captions reach hosted transcriptHint!
    const storage = makeMemoryStorage();
    saveStoredServiceMode('hosted', storage);
    const store = new NotebookStore({
      defaultEndpoint: {
        baseUrl: 'https://my-byok.example/v1',
        liveModel: 'gemini-flash-lite-latest',
        consolidatorModel: 'gemini-flash-lite-latest',
      },
      defaultSecrets: { apiKey: 'sk-byok' },
    });
    const course = store.saveCourse({ title: 'Systems', colorHex: '#2563EB' });

    let hostedBehavior: 'ok' | 'forbidden' | 'network' = 'ok';
    let hostedCalls = 0;
    const seenTranscriptHints: Array<string | undefined> = [];

    const cloudFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      hostedCalls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenTranscriptHints.push(
        typeof body['transcriptHint'] === 'string' ? body['transcriptHint'] : undefined,
      );
      if (hostedBehavior === 'forbidden') {
        return new Response(JSON.stringify({ error: { code: 'FORBIDDEN' } }), { status: 403 });
      }
      if (hostedBehavior === 'network') {
        throw new TypeError('offline');
      }
      return new Response(
        JSON.stringify({
          action: 'chunk_synthesis',
          lectureId: body['lectureId'],
          provider: 'gemini',
          model: 'gemini-flash-lite-latest',
          audioDeliveryMode: 'wav_passthrough',
          verbatimTranscript: 'Hosted caption heard',
          answerMd: null,
          citations: [],
          mutations: [],
          skippedLockedBlockIds: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const byokCompleteSpy = vi.fn(async () => ({
      rawContent: JSON.stringify({
        verbatim_heard: 'Personal BYOK succeeded',
        no_lecture_content: false,
        ops: [{ op: 'append_block', type: 'paragraph', content_md: 'BYOK note after mode switch.' }],
      }),
      latencyMs: 50,
    }));

    let audioCb: BrowserAudioSessionCallbacks | null = null;
    const listeners = new Map<string, (ev: unknown) => void>();
    const fakeWindow = {
      addEventListener: (type: string, fn: (ev: unknown) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
      location: { search: '' },
    } as unknown as Window;

    const hostLink = new BrowserLiveHostLink({
      store,
      targetWindow: fakeWindow,
      cloudSyncClient: new CloudSyncClient({
        baseUrl: 'https://api.keyleaf.dev',
        getAuthToken: () => 'jwt-live',
        fetchFn: cloudFetch,
      }),
      serviceModeStorage: storage,
      sleep: async () => undefined,
      audioSessionFactory: (cb) => {
        audioCb = cb;
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: byokCompleteSpy,
        consolidateDrafts: vi.fn(),
      },
    });
    const frames: HostToWebFrame[] = [];
    hostLink.subscribe((f) => frames.push(f));
    hostLink.start();

    hostLink.send({
      frame: 'intent_req',
      intentId: 'req_start',
      domain: 'capture',
      op: 'capture.start',
      payload: { courseId: course.id, title: 'Live Systems' },
    });
    await vi.waitFor(() => expect(audioCb).not.toBeNull());

    // 1. F-09: Post Google Meet caption during hosted recording -> forwarded in transcriptHint
    const msgHandler = listeners.get('message');
    expect(msgHandler).toBeDefined();
    msgHandler!({
      origin: PINNED_MEET_EXTENSION_ORIGIN,
      data: {
        source: 'keyleaf-meet-extension',
        type: 'MEET_CAPTION_LINE',
        line: { speaker: 'Dr. Lan', text: 'Raft elects one leader per term.', lineId: 'ln_1' },
      },
    });

    const wav = createValidWavBytes();
    audioCb!.onSpeechChunk({ wavBytes: wav, startMs: 0, endMs: 4000 });
    await vi.waitFor(() => expect(hostedCalls).toBe(1));
    expect(seenTranscriptHints[0]).toContain('[Dr. Lan]: Raft elects one leader per term.');

    // 2. F-08: Retryable NETWORK_UNAVAILABLE preserves hosted cloud copy (not BYOK copy)
    hostedBehavior = 'network';
    audioCb!.onSpeechChunk({ wavBytes: wav, startMs: 4000, endMs: 8000 });
    await vi.waitFor(() => {
      const notice = frames.find(
        (f) => f.frame === 'intent_res' && !f.ok && f.intentId.startsWith('capture_notice_'),
      );
      expect(notice).toBeDefined();
      if (notice && notice.frame === 'intent_res' && !notice.ok) {
        expect(notice.error.userMessage).toBe(CLOUD_SYNC_USER_MESSAGES.NETWORK_UNAVAILABLE);
      }
    });

    // 3. F-08: FORBIDDEN opens permanent circuit breaker -> subsequent hosted chunk makes 0 extra HTTP calls
    hostedBehavior = 'forbidden';
    const callsBeforeForbidden = hostedCalls;
    audioCb!.onSpeechChunk({ wavBytes: wav, startMs: 8000, endMs: 12000 });
    await vi.waitFor(() => expect(hostedCalls).toBe(callsBeforeForbidden + 1));
    audioCb!.onSpeechChunk({ wavBytes: wav, startMs: 12000, endMs: 16000 });
    await Promise.resolve();
    await Promise.resolve();
    expect(hostedCalls).toBe(callsBeforeForbidden + 1);

    // 4. F-02: Switch mode to Personal BYOK (same baseUrl/apiKey/liveModel) -> breaker clears immediately & BYOK runs!
    saveStoredServiceMode('personal', storage);
    audioCb!.onSpeechChunk({ wavBytes: wav, startMs: 16000, endMs: 20000 });
    await vi.waitFor(() => expect(byokCompleteSpy).toHaveBeenCalledTimes(1));

    hostLink.dispose();
  });

  it('detects same-origin cloud on HTTPS and local loopback unified /app/ Worker mounts without probing Vite dev root', () => {
    const mkWin = (url: string, extra: Record<string, unknown> = {}): Window => {
      const parsed = new URL(url);
      return {
        location: {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          origin: parsed.origin,
          pathname: parsed.pathname,
        },
        ...extra,
      } as unknown as Window;
    };

    // Always suppressed in Vitest test mode unless explicitly opted in
    expect(getSameOriginCloudCandidate(mkWin('https://keyleaf.workers.dev/app/'))).toBeNull();

    // Production HTTPS & local wrangler dev unified /app/ mount are detected
    expect(
      getSameOriginCloudCandidate(mkWin('https://keyleaf.workers.dev/app/'), {
        allowInTestMode: true,
      }),
    ).toBe('https://keyleaf.workers.dev');
    expect(
      getSameOriginCloudCandidate(mkWin('http://127.0.0.1:8787/app/?live=1'), {
        allowInTestMode: true,
      }),
    ).toBe('http://127.0.0.1:8787');
    expect(
      getSameOriginCloudCandidate(mkWin('http://localhost:8787/app'), {
        allowInTestMode: true,
      }),
    ).toBe('http://localhost:8787');

    // Vite dev / preview at root, non-loopback HTTP, and native WebViews remain untouched
    expect(
      getSameOriginCloudCandidate(mkWin('http://127.0.0.1:5173/'), {
        allowInTestMode: true,
      }),
    ).toBeNull();
    expect(
      getSameOriginCloudCandidate(mkWin('http://192.168.1.50:8787/app/'), {
        allowInTestMode: true,
      }),
    ).toBeNull();
    expect(
      getSameOriginCloudCandidate(
        mkWin('https://keyleaf.workers.dev/app/', { __keyleafAndroidBridge: {} }),
        { allowInTestMode: true },
      ),
    ).toBeNull();
  });
});
