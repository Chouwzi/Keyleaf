import { describe, expect, it, vi } from 'vitest';
import {
  BrowserLiveHostLink,
  parseMeetCaptionMessage,
  PINNED_MEET_EXTENSION_ID,
  PINNED_MEET_EXTENSION_ORIGIN,
  resolveAllowedMeetExtensionOrigins,
} from './browserLiveHostLink';
import { createHostRuntime } from './hostRuntime';
import { subscribeToMeetingWorkspace } from './meetWorkspace';
import type { HostToWebFrame, TelemetryFrame } from './hostLink';
import type { PcAiClientLike } from './live-browser/pcAiPipeline';
import type {
  BrowserAudioSession,
  BrowserAudioSessionCallbacks,
  BrowserAudioSessionFactory,
} from './live-browser/pcAudioEngine';
import { loadPcAudioBlob } from './live-browser/pcStorage';
import { InMemoryNotebookPersistence, NotebookStore } from './notebookStore';

function createMockMessageWindow() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const mockWin = {
    location: { search: '' },
    navigator: { webdriver: false },
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type === 'message' && typeof listener === 'function') {
        listeners.add(listener as (event: MessageEvent) => void);
      }
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type === 'message' && typeof listener === 'function') {
        listeners.delete(listener as (event: MessageEvent) => void);
      }
    },
    dispatchMessage(origin: string, data: unknown) {
      const event = { origin, data } as MessageEvent;
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    listenerCount() {
      return listeners.size;
    },
  };
  return mockWin;
}

it('confirms only the configured document for a trusted extension parent and replaces stale connections', () => {
  const parent = {} as Window;
  const href = 'https://example.test/notes?live=1&meet=1';
  const listeners = new Set<(event: MessageEvent) => void>();
  const win = {
    parent, location: { href },
    addEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
  } as unknown as Window;
  const origins = new Set([PINNED_MEET_EXTENSION_ORIGIN]);
  const observe = vi.fn();
  const receive = vi.fn();
  const detachObserver = subscribeToMeetingWorkspace(win, origins, observe);
  function send(url?: string, origin = PINNED_MEET_EXTENSION_ORIGIN, source = parent) {
    const port = { onmessage: null as null | ((event: { data: unknown }) => void), postMessage: vi.fn(), close: vi.fn() };
    const data = url === undefined ? { type: 'KEYLEAF_WORKSPACE_CONNECT' } : { type: 'KEYLEAF_WORKSPACE_CONNECT', url };
    const event = { source, origin, data, ports: [port] };
    for (const listener of listeners) listener(event as unknown as MessageEvent);
    return port;
  }

  expect(send().postMessage).not.toHaveBeenCalled();
  const detachReceiver = subscribeToMeetingWorkspace(win, origins, receive, true);
  expect(send(href, 'https://not-the-extension.test').postMessage).not.toHaveBeenCalled();
  expect(send(href, PINNED_MEET_EXTENSION_ORIGIN, {} as Window).postMessage).not.toHaveBeenCalled();
  const wrongPath = send(href.replace('/notes?', '/other?'));
  expect(wrongPath.postMessage).not.toHaveBeenCalled();
  expect(wrongPath.close).toHaveBeenCalledOnce();
  const first = send();
  expect(first.postMessage).toHaveBeenCalledWith({ type: 'WORKSPACE_READY', url: href });
  const status = { source: 'keyleaf-meet-extension', type: 'MEET_CALL_STATUS', callStatus: { inCall: true } };
  first.onmessage?.({ data: status });
  expect(receive).toHaveBeenCalledWith({ data: status, source: parent, origin: PINNED_MEET_EXTENSION_ORIGIN });
  expect(observe).toHaveBeenCalledOnce();
  const late = vi.fn();
  const detachLate = subscribeToMeetingWorkspace(win, origins, late);
  expect(late).toHaveBeenCalledOnce();
  const second = send(href);
  expect(second.postMessage).toHaveBeenCalledWith({ type: 'WORKSPACE_READY', url: href });
  expect(first.close).toHaveBeenCalledOnce();
  first.onmessage?.({ data: status });
  expect(receive).toHaveBeenCalledOnce();
  detachReceiver();
  second.onmessage?.({ data: status });
  expect(observe).toHaveBeenCalledOnce();
  detachObserver();
  detachLate();
  expect(second.close).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
});

function createFakeAudioSessionFactory() {
  let latestCallbacks: BrowserAudioSessionCallbacks | null = null;
  const startCalls: Array<{
    captureMode?: string;
    micSensitivity?: number;
    enableDenoise?: boolean;
    capturePace?: string;
  }> = [];

  const factory: BrowserAudioSessionFactory = (callbacks) => {
    latestCallbacks = callbacks;
    const session: BrowserAudioSession = {
      async start() {
        startCalls.push({
          captureMode: callbacks.captureMode,
          micSensitivity: callbacks.micSensitivity,
          enableDenoise: callbacks.enableDenoise,
          capturePace: callbacks.capturePace,
        });
      },
      pause() {},
      async resume() {},
      async stop() {
        return null;
      },
    };
    return session;
  };

  return {
    factory,
    startCalls,
    getCallbacks: () => latestCallbacks,
  };
}

function createStubAiClient() {
  const completeAudioChunk = vi.fn<PcAiClientLike['completeAudioChunk']>(async () => ({
    rawContent: JSON.stringify({
      verbatim_heard: 'Professor explained gradient descent',
      no_lecture_content: false,
      ops: [
        {
          op: 'append_block',
          type: 'paragraph',
          content_md: 'Gradient descent updates parameters along the negative gradient.',
        },
      ],
    }),
    latencyMs: 35,
  }));
  const consolidateDrafts = vi.fn<PcAiClientLike['consolidateDrafts']>(async () => ({
    rawContent: JSON.stringify({ ops: [] }),
    latencyMs: 25,
  }));
  const testConnection = vi.fn<PcAiClientLike['testConnection']>(async () => ({
    ok: true,
    latencyMs: 42,
    model: 'gemini-test',
  }));
  return {
    client: {
      testConnection,
      completeAudioChunk,
      consolidateDrafts,
    } satisfies PcAiClientLike,
    completeAudioChunk,
    consolidateDrafts,
    testConnection,
  };
}

describe('Pinned Chrome extension origin validation & MEET_CAPTION_LINE relay', () => {
  it.each([false, true])('finalizes new browser recordings with local audio backup %s', async (saveLocalAudioBackup) => {
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Backup Test', colorHex: '#15803D' });
    const blob = new Blob(['sample audio'], { type: 'audio/webm' });
    const link = new BrowserLiveHostLink({
      store, aiClient: createStubAiClient().client, enableWebSpeechPreview: false,
      audioSessionFactory: () => ({ async start() {}, pause() {}, async resume() {}, async stop() { return blob; } }),
    });
    const runtime = createHostRuntime(link);
    runtime.start();
    try {
      await runtime.submit('vault.updatePreferences', { saveLocalAudioBackup, finalReviewDepth: 'off' });
      expect((await runtime.submit('capture.start', { courseId: course.id })).ok).toBe(true);
      const lectureId = runtime.read().capture.lectureId!;
      expect((await runtime.submit('capture.stop', { lectureId })).ok).toBe(true);
      expect(store.getLectures().find((lecture) => lecture.id === lectureId)?.status).toBe('COMPLETED');
      expect(await loadPcAudioBlob(lectureId)).toEqual(saveLocalAudioBackup ? blob : null);
      await runtime.submit('vault.updatePreferences', { saveLocalAudioBackup: false });
      await runtime.submit('capture.stop', { lectureId });
      expect(await loadPcAudioBlob(lectureId)).toEqual(saveLocalAudioBackup ? blob : null);
    } finally {
      runtime.dispose();
    }
  });

  it('validates exact pinned extension origin and VITE_MEET_EXTENSION_ORIGIN while rejecting wildcards/subdomains/null', () => {
    expect(PINNED_MEET_EXTENSION_ID).toBe('cpdncineeejjkjfdemcaedklicmohkcl');
    expect(PINNED_MEET_EXTENSION_ORIGIN).toBe('chrome-extension://cpdncineeejjkjfdemcaedklicmohkcl');

    const defaultOrigins = resolveAllowedMeetExtensionOrigins(null);
    expect(defaultOrigins.has(PINNED_MEET_EXTENSION_ORIGIN)).toBe(true);
    expect(defaultOrigins.size).toBe(1);

    const customExtOrigin = 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const withOverride = resolveAllowedMeetExtensionOrigins(customExtOrigin);
    expect(withOverride.has(PINNED_MEET_EXTENSION_ORIGIN)).toBe(true);
    expect(withOverride.has(customExtOrigin)).toBe(true);

    // Reject wildcards, null, paths, subdomains, and malformed overrides
    for (const bad of [
      '*',
      'null',
      'chrome-extension://*',
      'https://*.example.com',
      'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/sidepanel.html',
      'http://evil.example.com',
      'javascript:alert(1)',
    ]) {
      const resolved = resolveAllowedMeetExtensionOrigins(bad);
      expect(resolved.size).toBe(1);
      expect(resolved.has(PINNED_MEET_EXTENSION_ORIGIN)).toBe(true);
    }

    // parseMeetCaptionMessage rejects untrusted origins and accepts pinned origin
    expect(
      parseMeetCaptionMessage(
        {
          origin: 'https://evil.example',
          data: { source: 'voicenote-meet-extension', type: 'MEET_CAPTION_LINE', text: 'Spoofed' },
        },
        defaultOrigins,
      ),
    ).toBeNull();
    expect(
      parseMeetCaptionMessage(
        {
          origin: 'null',
          data: { source: 'voicenote-meet-extension', type: 'MEET_CAPTION_LINE', text: 'Null origin' },
        },
        defaultOrigins,
      ),
    ).toBeNull();

    const parsedNested = parseMeetCaptionMessage(
      {
        origin: PINNED_MEET_EXTENSION_ORIGIN,
        data: {
          source: 'keyleaf-meet-extension',
          type: 'MEET_CAPTION_LINE',
          line: {
            lineId: 'line_1',
            speaker: 'Dr. Nguyen',
            text: 'Backpropagation applies the chain rule.',
            timestampMs: 12_345,
          },
        },
      },
      defaultOrigins,
    );
    expect(parsedNested).toEqual({
      lineId: 'line_1',
      speaker: 'Dr. Nguyen',
      text: 'Backpropagation applies the chain rule.',
      timestampMs: 12_345,
    });
  });

  it('rejects untrusted origins, emits caption TelemetryFrames, never triggers synthesis when IDLE/PAUSED, and attaches bounded hints during RECORDING', async () => {
    const win = createMockMessageWindow();
    const audio = createFakeAudioSessionFactory();
    const ai = createStubAiClient();
    const store = new NotebookStore({
      persistence: new InMemoryNotebookPersistence(),
      defaultEndpoint: {
        baseUrl: 'https://ai.example.com/v1',
        liveModel: 'gemini-live',
        consolidatorModel: 'gemini-pro',
      },
      defaultSecrets: { apiKey: 'sk-test-byok' },
    });
    const course = store.saveCourse({ title: 'Machine Learning', colorHex: '#2563EB' });

    const overrideOrigin = 'chrome-extension://dddddddddddddddddddddddddddddddd';
    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient: ai.client,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
      supportsMeetingAudio: true,
      meetExtensionOriginOverride: overrideOrigin,
    });
    const runtime = createHostRuntime(link);

    const captionFrames: TelemetryFrame[] = [];
    runtime.observeTelemetry((frame) => {
      if (frame.kind === 'caption') captionFrames.push(frame);
    });
    runtime.start();

    expect(win.listenerCount()).toBe(1);
    expect(runtime.read().vault.capabilities).toEqual({
      cloudSync: false,
      byokMode: true,
      assistantAvailable: true,
    });
    expect(runtime.read().capture.captureSources).toHaveLength(2);

    // 1. Untrusted origins MUST be rejected (zero TelemetryFrames, zero synthesis)
    win.dispatchMessage('https://evil.example', {
      source: 'voicenote-meet-extension',
      type: 'MEET_CAPTION_LINE',
      text: 'Injected text',
      speaker: 'Attacker',
    });
    win.dispatchMessage('null', {
      source: 'voicenote-meet-extension',
      type: 'MEET_CAPTION_LINE',
      text: 'Null origin text',
    });
    win.dispatchMessage('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
      source: 'keyleaf-meet-extension',
      type: 'MEET_CAPTION_LINE',
      line: { text: 'Wrong extension id', speaker: 'Unknown' },
    });
    expect(captionFrames).toHaveLength(0);
    expect(ai.completeAudioChunk).toHaveBeenCalledTimes(0);

    // 2. While IDLE: pinned origin emits TelemetryFrame(kind='caption', source='meet_caption'),
    //    but MUST NOT trigger standalone synthesis or attach hints.
    win.dispatchMessage(PINNED_MEET_EXTENSION_ORIGIN, {
      source: 'voicenote-meet-extension',
      type: 'MEET_CAPTION_LINE',
      lineId: 'idle_1',
      speaker: 'Dr. Lan',
      text: 'Pre-class greeting before recording starts',
      timestampMs: 500,
    });
    expect(captionFrames).toHaveLength(1);
    expect(captionFrames[0]).toMatchObject({
      frame: 'telemetry',
      kind: 'caption',
      payload: {
        source: 'meet_caption',
        speaker: 'Dr. Lan',
        lineId: 'idle_1',
        text: 'Pre-class greeting before recording starts',
      },
    });
    expect(ai.completeAudioChunk).toHaveBeenCalledTimes(0);

    // 3. Start recording via 4-frame capture.start
    const startReply = await runtime.submit('capture.start', {
      courseId: course.id,
      sourceId: 'meeting_tab',
    });
    expect(startReply.ok).toBe(true);
    const lectureId = runtime.read().capture.lectureId!;
    expect(runtime.read().capture.captureState).toBe('RECORDING');

    // 4. While RECORDING: captions from BOTH pinned origin and explicit VITE_MEET_EXTENSION_ORIGIN
    //    emit TelemetryFrames and attach speaker-attributed context hints — still 0 AI calls until audio arrives!
    win.dispatchMessage(PINNED_MEET_EXTENSION_ORIGIN, {
      source: 'keyleaf-meet-extension',
      type: 'MEET_CAPTION_LINE',
      line: {
        lineId: 'rec_1',
        speaker: 'Prof. Minh',
        text: 'Learning rate alpha controls step size.',
        timestampMs: 1_500,
      },
    });
    win.dispatchMessage(overrideOrigin, {
      source: 'voicenote-meet-extension',
      type: 'MEET_CAPTION_LINE',
      lineId: 'rec_2',
      speaker: 'Student An',
      text: 'Does momentum reduce oscillation?',
      timestampMs: 2_500,
    });
    expect(captionFrames).toHaveLength(3);
    expect(captionFrames[1]?.kind === 'caption' && captionFrames[1].payload.lectureId).toBe(lectureId);
    expect(captionFrames[2]?.kind === 'caption' && captionFrames[2].payload.speaker).toBe('Student An');
    expect(ai.completeAudioChunk).toHaveBeenCalledTimes(0);

    // 5. While PAUSED: caption emits TelemetryFrame, MUST NOT attach context hint or call AI
    await runtime.submit('capture.pause', { lectureId });
    expect(runtime.read().capture.captureState).toBe('PAUSED');
    win.dispatchMessage(PINNED_MEET_EXTENSION_ORIGIN, {
      source: 'voicenote-meet-extension',
      type: 'MEET_CAPTION_LINE',
      lineId: 'paused_1',
      speaker: 'Off-mic',
      text: 'Caption sent during pause must never be attached',
      timestampMs: 3_000,
    });
    expect(captionFrames).toHaveLength(4);
    expect(ai.completeAudioChunk).toHaveBeenCalledTimes(0);

    // 6. Resume and trigger an audio-driven speech chunk -> verify MEETING_CAPTIONS contains recording hints ONLY
    await runtime.submit('capture.resume', { lectureId });
    const callbacks = audio.getCallbacks();
    expect(callbacks).not.toBeNull();
    callbacks!.onSpeechChunk({
      wavBytes: new Uint8Array(64),
      startMs: 1_000,
      endMs: 3_500,
    });

    await vi.waitFor(() => {
      expect(ai.completeAudioChunk).toHaveBeenCalledTimes(1);
    });
    const userContext = ai.completeAudioChunk.mock.calls[0]?.[2] ?? '';
    expect(userContext).toContain('MEETING_CAPTIONS:');
    expect(userContext).toContain('[Prof. Minh]: Learning rate alpha controls step size.');
    expect(userContext).toContain('[Student An]: Does momentum reduce oscillation?');
    expect(userContext).not.toContain('Pre-class greeting before recording starts');
    expect(userContext).not.toContain('Caption sent during pause must never be attached');

    runtime.dispose();
    expect(win.listenerCount()).toBe(0);
  });

  it('persists all 8 StudioPreferences through vault.updatePreferences and feeds them into audio capture', async () => {
    const win = createMockMessageWindow();
    const audio = createFakeAudioSessionFactory();
    const ai = createStubAiClient();
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Physics', colorHex: '#15803D' });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: audio.factory,
      aiClient: ai.client,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
      supportsMeetingAudio: false,
    });
    const runtime = createHostRuntime(link);
    const frames: HostToWebFrame[] = [];
    link.subscribe((f) => frames.push(f));
    runtime.start();

    // Only 1 capture source when supportsMeetingAudio is false
    expect(runtime.read().capture.captureSources).toHaveLength(1);

    const prefReply = await runtime.submit('vault.updatePreferences', {
      summaryStyle: 'concise',
      customSummaryPrompt: 'Bullet points only',
      finalReviewDepth: 'off',
      capturePace: 'fast',
      micSensitivity: 88,
      noiseSuppression: false,
      autoRecordMeetings: false,
      saveLocalAudioBackup: false,
    });
    expect(prefReply.ok).toBe(true);
    expect(runtime.read().vault.preferences).toEqual({
      summaryStyle: 'concise',
      customSummaryPrompt: 'Bullet points only',
      finalReviewDepth: 'off',
      capturePace: 'fast',
      micSensitivity: 88,
      noiseSuppression: false,
      autoRecordMeetings: false,
      saveLocalAudioBackup: false,
    });

    await runtime.submit('capture.start', { courseId: course.id });
    expect(audio.startCalls[0]).toMatchObject({
      captureMode: 'mic',
      micSensitivity: 88,
      enableDenoise: false,
      capturePace: 'fast',
    });

    runtime.dispose();
  });

  it('rolls back capture state cleanly when session.start() rejects without calling onMicError', async () => {
    const win = createMockMessageWindow();
    const ai = createStubAiClient();
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Audio Error Recovery', colorHex: '#DC2626' });

    const failingFactory: BrowserAudioSessionFactory = () => ({
      async start() {
        throw new Error('AudioContext failed to initialize');
      },
      pause() {},
      async resume() {},
      async stop() {
        return null;
      },
    });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: failingFactory,
      aiClient: ai.client,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const startReply = await runtime.submit('capture.start', { courseId: course.id });
    expect(startReply.ok).toBe(false);
    expect(runtime.read().capture.captureState).toBe('IDLE');
    expect(runtime.read().capture.lectureId).toBeNull();
    expect(runtime.read().document.lectures).toHaveLength(0);

    runtime.dispose();
  });

  it('stops a late-resolving audio session if runtime.dispose() fires mid-session.start()', async () => {
    const win = createMockMessageWindow();
    const ai = createStubAiClient();
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Dispose Mid Start', colorHex: '#2563EB' });

    let resolveStart!: () => void;
    const stopSpy = vi.fn(async () => null);
    const delayedFactory: BrowserAudioSessionFactory = () => ({
      start: () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
      pause() {},
      async resume() {},
      stop: stopSpy,
    });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: delayedFactory,
      aiClient: ai.client,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const pendingStart = runtime.submit('capture.start', { courseId: course.id });
    await Promise.resolve();
    runtime.dispose();
    const disposedReply = await pendingStart;
    expect(disposedReply.ok).toBe(false);

    const stopCallsAfterDispose = stopSpy.mock.calls.length;
    resolveStart();
    await Promise.resolve();
    await Promise.resolve();

    expect(stopSpy.mock.calls.length).toBeGreaterThan(stopCallsAfterDispose);
  });

  it('discards audio blob and suppresses trailing speech chunks when deleting an actively recording lecture', async () => {
    const win = createMockMessageWindow();
    const ai = createStubAiClient();
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Delete While Recording', colorHex: '#0F766E' });

    let resolveStop!: (blob: Blob | null) => void;
    let capturedCallbacks: BrowserAudioSessionCallbacks | null = null;
    const deleteRaceFactory: BrowserAudioSessionFactory = (callbacks) => {
      capturedCallbacks = callbacks;
      return {
        async start() {},
        pause() {},
        async resume() {},
        stop: () =>
          new Promise<Blob | null>((resolve) => {
            resolveStop = resolve;
          }),
      };
    };

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: deleteRaceFactory,
      aiClient: ai.client,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    const startReply = await runtime.submit('capture.start', { courseId: course.id });
    expect(startReply.ok).toBe(true);
    const lectureId = runtime.read().capture.lectureId!;
    expect(runtime.read().capture.captureState).toBe('RECORDING');

    // Delete lecture while actively recording
    const deleteReply = await runtime.submit('notebook.deleteLecture', { lectureId });
    expect(deleteReply.ok).toBe(true);
    expect(runtime.read().capture.captureState).toBe('IDLE');
    expect(runtime.read().capture.lectureId).toBeNull();

    // Simulate segmenter.flushRemaining() firing a trailing chunk during session.stop()
    capturedCallbacks!.onSpeechChunk({
      wavBytes: new Uint8Array(64),
      startMs: 0,
      endMs: 2_000,
    });
    // Resolve delayed MediaRecorder.onstop with a non-empty Blob
    resolveStop(new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' }));
    await new Promise((r) => setTimeout(r, 20));

    expect(await loadPcAudioBlob(lectureId)).toBeNull();
    expect(ai.completeAudioChunk).toHaveBeenCalledTimes(0);

    runtime.dispose();
  });

  it('keeps captureState IDLE with zero lectures while meeting screen selection is pending, then transitions to RECORDING only after session.start() resolves', async () => {
    const win = createMockMessageWindow();
    const ai = createStubAiClient();
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Distributed Systems', colorHex: '#2563EB' });

    let resolveStart!: () => void;
    let startCalls = 0;
    const delayedMeetingFactory: BrowserAudioSessionFactory = () => {
      startCalls += 1;
      return {
        start: () =>
          new Promise<void>((resolve) => {
            resolveStart = resolve;
          }),
        pause() {},
        async resume() {},
        async stop() {
          return null;
        },
      };
    };

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: delayedMeetingFactory,
      aiClient: ai.client,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
      supportsMeetingAudio: true,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('capture.selectSource', { sourceId: 'meeting_tab' });
    const pendingStart = runtime.submit('capture.start', {
      courseId: course.id,
      sourceId: 'meeting_tab',
    });
    await Promise.resolve();

    // Before the user selects a screen, host MUST NOT pretend to be recording or create a lecture.
    expect(startCalls).toBe(1);
    expect(runtime.read().capture.captureState).toBe('IDLE');
    expect(runtime.read().capture.lectureId).toBeNull();
    expect(runtime.read().document.lectures).toHaveLength(0);

    // Duplicate start while picker is open must reject with CONFLICT without starting a second picker.
    const duplicateReply = await runtime.submit('capture.start', {
      courseId: course.id,
      sourceId: 'meeting_tab',
    });
    expect(duplicateReply.ok).toBe(false);
    if (!duplicateReply.ok) {
      expect(duplicateReply.error.code).toBe('CONFLICT');
    }
    expect(startCalls).toBe(1);

    // Once user confirms screen selection, recording starts and the lecture is created.
    resolveStart();
    const startReply = await pendingStart;
    expect(startReply.ok).toBe(true);
    expect(runtime.read().capture.captureState).toBe('RECORDING');
    expect(runtime.read().capture.lectureId).toBeTruthy();
    expect(runtime.read().document.lectures).toHaveLength(1);
    expect(runtime.read().document.lectures[0]?.status).toBe('RECORDING');

    runtime.dispose();
  });

  it('does not revoke microphoneGranted or create an orphan lecture when meeting screen selection is cancelled', async () => {
    const win = createMockMessageWindow();
    const ai = createStubAiClient();
    const store = new NotebookStore({ persistence: new InMemoryNotebookPersistence() });
    const course = store.saveCourse({ title: 'Team Sync', colorHex: '#0F766E' });

    const cancelledMeetingFactory: BrowserAudioSessionFactory = (callbacks) => ({
      async start() {
        callbacks.onMicError(
          'No screen was selected. Choose a browser tab or screen with audio enabled to record your meeting.',
        );
        throw new Error('Display capture permission denied');
      },
      pause() {},
      async resume() {},
      async stop() {
        return null;
      },
    });

    const link = new BrowserLiveHostLink({
      store,
      audioSessionFactory: cancelledMeetingFactory,
      aiClient: ai.client,
      targetWindow: win as unknown as Window,
      enableWebSpeechPreview: false,
      supportsMeetingAudio: true,
    });
    const runtime = createHostRuntime(link);
    runtime.start();

    await runtime.submit('capture.selectSource', { sourceId: 'meeting_tab' });
    const reply = await runtime.submit('capture.start', {
      courseId: course.id,
      sourceId: 'meeting_tab',
    });

    expect(reply.ok).toBe(false);
    if (!reply.ok) {
      expect(reply.error.userMessage).toContain('No screen was selected');
    }
    expect(runtime.read().capture.captureState).toBe('IDLE');
    expect(runtime.read().capture.lectureId).toBeNull();
    expect(runtime.read().capture.permissions.microphoneGranted).toBe(true);
    expect(runtime.read().document.lectures).toHaveLength(0);

    runtime.dispose();
  });
});
