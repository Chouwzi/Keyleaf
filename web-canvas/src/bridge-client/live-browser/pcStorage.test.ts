import { describe, expect, it } from 'vitest';
import { FractionalIndex } from '../../shared/fractionalIndex';
import type { NoteBlock } from '../types';
import {
  betweenSortKey,
  createDefaultPcSettings,
  LEGACY_PC_NOTEBOOK_STORAGE_KEY,
  LEGACY_PC_SECRETS_SESSION_KEY,
  LEGACY_STUDIO_PREFS_STORAGE_KEY,
  nextFractionalSortKey,
  PC_NOTEBOOK_SCHEMA_VERSION,
  PC_NOTEBOOK_STORAGE_KEY,
  PC_SECRETS_SESSION_KEY,
  PcNotebookStore,
  readStoredStudioCapturePreferences,
  STUDIO_PREFS_STORAGE_KEY,
} from './pcStorage';

function makeMemoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => {
      backing.delete(k);
    },
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };
}

function makeBlock(id: string, sortKey: string, contentMd: string): NoteBlock {
  return {
    id,
    lectureId: 'lec_1',
    sortKey,
    type: 'paragraph',
    contentMd,
    codeLang: null,
    calloutKind: null,
    audioStartMs: 0,
    audioEndMs: 1000,
    status: 'stable',
    supersededBy: null,
    revision: 1,
    updatedAt: 1000,
  };
}

describe('pcStorage — base-62 FractionalIndex sortKey migration & BYOK secret hygiene', () => {
  it('generates Android-compatible base-62 sort keys without legacy m000001 or concatenation', () => {
    const k1 = nextFractionalSortKey(null);
    const k2 = nextFractionalSortKey(k1);
    const mid = betweenSortKey(k1, k2);

    expect(k1).toBe('V');
    expect(k2).toBe('W');
    expect(mid).toBe('VV');
    expect(k1 < mid && mid < k2).toBe(true);
    expect(FractionalIndex.isValidKey(k1)).toBe(true);
    expect(FractionalIndex.isValidKey(k2)).toBe(true);
    expect(FractionalIndex.isValidKey(mid)).toBe(true);

    // 100 consecutive inserts between k1 and next remain strictly sorted
    const keys = [k1, k2];
    for (let i = 0; i < 100; i += 1) {
      const inserted = betweenSortKey(keys[0]!, keys[1]!);
      expect(keys[0]! < inserted && inserted < keys[1]!).toBe(true);
      keys.splice(1, 0, inserted);
    }
    expect(new Set(keys).size).toBe(102);
  });

  it('deterministically migrates schemaVersion 1 legacy m000001 blocks to base-62 on load without ordering inversion', () => {
    const local = makeMemoryStorage();
    const session = makeMemoryStorage();

    const legacyV1Payload = {
      courses: [
        {
          id: 'c_1',
          title: 'Algorithms',
          colorHex: '#2563EB',
          glossaryHint: '',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      lectures: [
        {
          id: 'lec_1',
          courseId: 'c_1',
          title: 'Session 1',
          startedAt: 1,
          endedAt: 2,
          durationMs: 1000,
          audioPath: 'pc_audio_1',
          status: 'COMPLETED',
        },
      ],
      blocksByLecture: {
        lec_1: [
          makeBlock('b1', 'm000001', 'First'),
          makeBlock('b2', 'm000001m', 'Second'),
          makeBlock('b3', 'm000002', 'Third'),
          makeBlock('b4', 'm000002_1', 'Fourth'),
        ],
      },
      qaByLecture: {},
      activeCourseId: 'c_1',
      activeLectureId: 'lec_1',
      settings: {
        baseUrl: 'https://notes.example.com/v1',
        apiKey: 'sk-legacy-leak',
        liveModel: 'gemini-4-hydrogen-low',
        consolidatorModel: 'gemini-4-hydrogen-medium',
        cfAccessClientId: 'cf-client-id',
        cfAccessClientSecret: 'cf-legacy-secret',
        theme: 'dark',
      },
      revision: 7,
    };
    local.setItem(PC_NOTEBOOK_STORAGE_KEY, JSON.stringify(legacyV1Payload));

    const store = new PcNotebookStore({ storage: local, secretStorage: session, isDevOrTest: false });
    const migrated = store.getBlocks('lec_1');
    expect(migrated.map((b) => b.id)).toEqual(['b1', 'b2', 'b3', 'b4']);
    expect(migrated.map((b) => b.sortKey)).toEqual(['0001V', '0002V', '0003V', '0004V']);

    // Appending after migrated blocks produces a strictly greater base-62 key (never inverted by 'V' < 'm')
    const deltas = store.applyUserCreateBlock({
      lectureId: 'lec_1',
      afterBlockId: 'b4',
      type: 'paragraph',
      contentMd: 'Fifth',
    });
    expect(deltas).toHaveLength(1);
    const afterAppend = store.getBlocks('lec_1');
    expect(afterAppend[4]!.sortKey > afterAppend[3]!.sortKey).toBe(true);
    expect(FractionalIndex.isValidKey(afterAppend[4]!.sortKey)).toBe(true);

    // Persisted JSON is stamped with the current schema version and ZERO legacy secrets
    const rawPersisted = local.getItem(PC_NOTEBOOK_STORAGE_KEY) ?? '';
    expect(rawPersisted).not.toContain('sk-legacy-leak');
    expect(rawPersisted).not.toContain('cf-legacy-secret');
    const persistedJson = JSON.parse(rawPersisted) as {
      schemaVersion?: number;
      settings?: Record<string, unknown>;
    };
    expect(persistedJson.schemaVersion).toBe(PC_NOTEBOOK_SCHEMA_VERSION);
    expect(persistedJson.schemaVersion).toBeGreaterThanOrEqual(2);
    expect(persistedJson.settings).not.toHaveProperty('apiKey');
    expect(persistedJson.settings).not.toHaveProperty('cfAccessClientSecret');

    // Legacy secrets were migrated into sessionStorage for the current session
    expect(store.getSettings().apiKey).toBe('sk-legacy-leak');
    expect(store.getSettings().cfAccessClientSecret).toBe('cf-legacy-secret');
    expect(session.getItem(PC_SECRETS_SESSION_KEY)).toContain('sk-legacy-leak');

    // Second load on schemaVersion === 2 is idempotent and preserves exact sortKeys
    const reloaded = new PcNotebookStore({ storage: local, secretStorage: session, isDevOrTest: false });
    expect(reloaded.getBlocks('lec_1').map((b) => b.sortKey)).toEqual(
      afterAppend.map((b) => b.sortKey),
    );
  });

  it('round-trips verbatim transcript lines through localStorage so a page reload keeps them', () => {
    const local = makeMemoryStorage();
    const session = makeMemoryStorage();

    const first = new PcNotebookStore({ storage: local, secretStorage: session, isDevOrTest: false });
    const course = first.saveCourse({ title: 'Giải tích 1', colorHex: '#2563EB' });
    const lecture = first.createLecture(course.id, 'Tuần 1: Giới hạn');
    first.appendTranscriptSegment(lecture.id, {
      startMs: 9_000,
      endMs: 14_000,
      text: 'Giới hạn của hàm số tại một điểm.',
      source: 'live_audio',
    });
    first.appendTranscriptSegment(lecture.id, {
      startMs: 31_000,
      endMs: 35_000,
      speaker: 'Thầy Hùng',
      text: 'Định nghĩa epsilon-delta rất quan trọng.',
      source: 'meet_caption',
    });

    const raw = local.getItem(PC_NOTEBOOK_STORAGE_KEY) ?? '';
    expect(raw).toContain('Giới hạn của hàm số tại một điểm.');

    // Fresh store instance == page reload
    const second = new PcNotebookStore({ storage: local, secretStorage: session, isDevOrTest: false });
    const restored = second.getTranscriptSegments(lecture.id);
    expect(restored).toHaveLength(2);
    expect(restored[0]).toMatchObject({ startMs: 9_000, endMs: 14_000, speaker: null });
    expect(restored[1]).toMatchObject({ startMs: 31_000, speaker: 'Thầy Hùng' });
    expect(restored[1]!.text).toBe('Định nghĩa epsilon-delta rất quan trọng.');

    // Search after reload still finds the spoken line without diacritics
    const hits = second.search('dinh nghia epsilon-delta');
    expect(hits.some((hit) => hit.audioStartMs === 31_000)).toBe(true);
  });

  it('keeps apiKey and cfAccessClientSecret out of localStorage and clears them in a fresh session', () => {
    const local = makeMemoryStorage();
    const session = makeMemoryStorage();

    const store = new PcNotebookStore({ storage: local, secretStorage: session, isDevOrTest: false });
    store.saveSettings({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-session-only-token',
      liveModel: 'gemini-4-hydrogen-low',
      consolidatorModel: 'gemini-4-hydrogen-medium',
      cfAccessClientId: 'id-123',
      cfAccessClientSecret: 'cf-session-only-secret',
      theme: 'dark',
    });

    const rawLocal = local.getItem(PC_NOTEBOOK_STORAGE_KEY) ?? '';
    expect(rawLocal).toContain('https://api.example.com/v1');
    expect(rawLocal).toContain('id-123');
    expect(rawLocal).not.toContain('sk-session-only-token');
    expect(rawLocal).not.toContain('cf-session-only-secret');

    // Same browser session reload restores secrets from sessionStorage
    const sameSession = new PcNotebookStore({
      storage: local,
      secretStorage: session,
      isDevOrTest: false,
    });
    expect(sameSession.getSettings()).toMatchObject({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-session-only-token',
      cfAccessClientId: 'id-123',
      cfAccessClientSecret: 'cf-session-only-secret',
      theme: 'dark',
    });

    // Fresh browser session (empty sessionStorage) keeps non-secret config with empty secrets
    const nextSession = new PcNotebookStore({
      storage: local,
      secretStorage: makeMemoryStorage(),
      isDevOrTest: false,
    });
    expect(nextSession.getSettings()).toMatchObject({
      baseUrl: 'https://api.example.com/v1',
      apiKey: '',
      cfAccessClientId: 'id-123',
      cfAccessClientSecret: '',
      theme: 'dark',
    });
  });

  it('empties default API key and loopback base URL in production builds while keeping dev/test defaults', () => {
    const prodDefaults = createDefaultPcSettings(false);
    expect(prodDefaults.baseUrl).toBe('');
    expect(prodDefaults.apiKey).toBe('');
    expect(prodDefaults.liveModel).toBe('gemini-flash-lite-latest');
    expect(prodDefaults.consolidatorModel).toBe('gemini-flash-lite-latest');
    expect(prodDefaults.cfAccessClientSecret).toBe('');

    const devDefaults = createDefaultPcSettings(true);
    expect(devDefaults.baseUrl).toBe('http://127.0.0.1:8045/v1');
    expect(devDefaults.apiKey).toBe('sk-test');
    expect(devDefaults.liveModel).toBe('gemini-flash-lite-latest');
    expect(devDefaults.consolidatorModel).toBe('gemini-flash-lite-latest');

    const prodStore = new PcNotebookStore({
      storage: makeMemoryStorage(),
      secretStorage: null,
      isDevOrTest: false,
    });
    expect(prodStore.getSettings().baseUrl).toBe('');
    expect(prodStore.getSettings().apiKey).toBe('');
    expect(prodStore.getSettings().liveModel).toBe('gemini-flash-lite-latest');
    expect(prodStore.getSettings().consolidatorModel).toBe('gemini-flash-lite-latest');
  });

  it('performs one-time migration from legacy notebook, session secret, and studio preference keys', () => {
    const local = makeMemoryStorage();
    const session = makeMemoryStorage();

    local.setItem(
      LEGACY_PC_NOTEBOOK_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 2,
        courses: [
          {
            id: 'c_legacy',
            title: 'Legacy Course',
            colorHex: '#2563EB',
            glossaryHint: '',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        lectures: [],
        blocksByLecture: {},
        qaByLecture: {},
        activeCourseId: 'c_legacy',
        activeLectureId: null,
        settings: {
          baseUrl: 'https://legacy.example.com/v1',
          liveModel: 'gemini-4-hydrogen-low',
          consolidatorModel: 'gemini-4-hydrogen-medium',
          cfAccessClientId: 'legacy-cf-id',
          theme: 'dark',
        },
        revision: 4,
      }),
    );
    session.setItem(
      LEGACY_PC_SECRETS_SESSION_KEY,
      JSON.stringify({
        apiKey: 'sk-legacy-session',
        cfAccessClientSecret: 'cf-legacy-session',
      }),
    );
    local.setItem(
      LEGACY_STUDIO_PREFS_STORAGE_KEY,
      JSON.stringify({
        summaryStyle: 'concise',
        micSensitivity: 82,
        noiseSuppression: false,
      }),
    );

    const store = new PcNotebookStore({ storage: local, secretStorage: session, isDevOrTest: false });
    expect(store.getCourses().map((c) => c.title)).toEqual(['Legacy Course']);
    expect(store.getSettings()).toMatchObject({
      baseUrl: 'https://legacy.example.com/v1',
      apiKey: 'sk-legacy-session',
      cfAccessClientId: 'legacy-cf-id',
      cfAccessClientSecret: 'cf-legacy-session',
      theme: 'dark',
    });

    expect(local.getItem(PC_NOTEBOOK_STORAGE_KEY)).toContain('Legacy Course');
    expect(local.getItem(LEGACY_PC_NOTEBOOK_STORAGE_KEY)).toBeNull();
    expect(session.getItem(PC_SECRETS_SESSION_KEY)).toContain('sk-legacy-session');
    expect(session.getItem(LEGACY_PC_SECRETS_SESSION_KEY)).toBeNull();

    const migratedPrefs = readStoredStudioCapturePreferences(local);
    expect(migratedPrefs).toMatchObject({
      summaryStyle: 'concise',
      micSensitivity: 82,
      noiseSuppression: false,
    });
    expect(local.getItem(STUDIO_PREFS_STORAGE_KEY)).toContain('concise');
    expect(local.getItem(LEGACY_STUDIO_PREFS_STORAGE_KEY)).toBeNull();
  });

  it('does not inject dev sk-test secret into a saved non-default server when sessionStorage is empty', () => {
    const local = makeMemoryStorage();
    const firstSession = makeMemoryStorage();

    // User configures Google Gemini in dev mode and saves
    const devStore = new PcNotebookStore({
      storage: local,
      secretStorage: firstSession,
      isDevOrTest: true,
    });
    devStore.saveSettings({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      apiKey: 'real-session-key',
      liveModel: 'gemini-flash-lite-latest',
      consolidatorModel: 'gemini-flash-lite-latest',
      cfAccessClientId: '',
      cfAccessClientSecret: '',
      theme: 'light',
    });

    // User reopens the app in a fresh tab (empty sessionStorage) in dev mode:
    // Must NOT fall back to dev default 'sk-test' for an external saved server!
    const reopenedDevStore = new PcNotebookStore({
      storage: local,
      secretStorage: makeMemoryStorage(),
      isDevOrTest: true,
    });
    expect(reopenedDevStore.getSettings()).toMatchObject({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      apiKey: '',
      hasApiKey: false,
      liveModel: 'gemini-flash-lite-latest',
    });

    // Loopback default server still retains dev sk-test when sessionStorage is empty
    const localLoopback = makeMemoryStorage();
    const loopbackStore = new PcNotebookStore({
      storage: localLoopback,
      secretStorage: makeMemoryStorage(),
      isDevOrTest: true,
    });
    loopbackStore.saveSettings({
      baseUrl: 'http://127.0.0.1:8045/v1',
      apiKey: 'sk-test',
      liveModel: 'gemini-flash-lite-latest',
      consolidatorModel: 'gemini-flash-lite-latest',
      cfAccessClientId: '',
      cfAccessClientSecret: '',
      theme: 'light',
    });
    const reopenedLoopback = new PcNotebookStore({
      storage: localLoopback,
      secretStorage: makeMemoryStorage(),
      isDevOrTest: true,
    });
    expect(reopenedLoopback.getSettings()).toMatchObject({
      baseUrl: 'http://127.0.0.1:8045/v1',
      apiKey: 'sk-test',
      hasApiKey: true,
    });
  });
});
