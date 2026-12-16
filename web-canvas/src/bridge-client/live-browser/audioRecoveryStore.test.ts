import { describe, expect, it, vi } from 'vitest';
import {
  AUDIO_RECOVERY_BACKUP_TTL_MS,
  AUDIO_RECOVERY_EPHEMERAL_TTL_MS,
  AudioRecoveryStore,
  normalizeAudioRecoveryUserScope,
} from './audioRecoveryStore';
import { sliceLectureAudioWindowToWav } from './audioSegmentSlicer';
import { encodePcm16Wav } from './pcAudioDsp';

function makeSpeechWav(durationMs = 1500, amplitude = 0.09): Uint8Array {
  const count = Math.max(160, Math.round((durationMs / 1000) * 16_000));
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * 240 * i) / 16_000) * amplitude;
  }
  return encodePcm16Wav(samples, 16_000);
}

/**
 * Minimal deterministic in-memory IDBDatabase mock supporting `clip_meta` and `clip_audio`
 * with `by_user_scope` index, tracking `close()` calls and optional abort/failure injection.
 */
function createFakeRecoveryIdbHarness() {
  const clipMeta = new Map<string, Record<string, unknown>>();
  const clipAudio = new Map<string, Record<string, unknown>>();
  const tables = {
    clip_meta: clipMeta,
    clip_audio: clipAudio,
  };
  let openCount = 0;
  let closeCount = 0;
  let failMutations = false;

  const openDatabase = async (): Promise<IDBDatabase | null> => {
    openCount += 1;
    const db = {
      objectStoreNames: {
        contains: (name: string) => name === 'clip_meta' || name === 'clip_audio',
      },
      close: () => {
        closeCount += 1;
      },
      transaction: (_storeNames: string | string[], _mode?: IDBTransactionMode) => {
        const tx: {
          oncomplete: ((ev: Event) => void) | null;
          onerror: ((ev: Event) => void) | null;
          onabort: ((ev: Event) => void) | null;
          objectStore: (name: string) => unknown;
        } = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: (name: string) => {
            const table = name === 'clip_meta' ? clipMeta : clipAudio;
            return {
              get: (key: string) => {
                const req: {
                  result?: unknown;
                  onsuccess: ((ev: Event) => void) | null;
                  onerror: ((ev: Event) => void) | null;
                } = { onsuccess: null, onerror: null };
                queueMicrotask(() => {
                  req.result = table.get(key);
                  req.onsuccess?.(new Event('success'));
                });
                return req;
              },
              put: (row: Record<string, unknown>) => {
                if (!failMutations) {
                  table.set(String(row.recordKey), structuredClone(row));
                }
              },
              delete: (key: string) => {
                if (!failMutations) {
                  table.delete(key);
                }
              },
              index: (indexName: string) => ({
                getAll: (query: string) => {
                  const req: {
                    result?: unknown;
                    onsuccess: ((ev: Event) => void) | null;
                    onerror: ((ev: Event) => void) | null;
                  } = { onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    const out: Record<string, unknown>[] = [];
                    for (const val of table.values()) {
                      if (indexName === 'by_user_scope' && val.userScope === query) {
                        out.push(structuredClone(val));
                      }
                    }
                    req.result = out;
                    req.onsuccess?.(new Event('success'));
                  });
                  return req;
                },
              }),
            };
          },
        };

        queueMicrotask(() => {
          if (failMutations) {
            tx.onerror?.(new Event('error'));
          } else {
            tx.oncomplete?.(new Event('complete'));
          }
        });

        return tx as unknown as IDBTransaction;
      },
    } as unknown as IDBDatabase;
    return db;
  };

  return {
    tables,
    openDatabase,
    getOpenCount: () => openCount,
    getCloseCount: () => closeCount,
    setFailMutations: (fail: boolean) => {
      failMutations = fail;
    },
  };
}

describe('AudioRecoveryStore', () => {
  it('separates clip_meta hydration from lazy clip_audio loads and reconciles crashed retrying clips', async () => {
    let nowMs = 1_700_000_000_000;
    const idb = createFakeRecoveryIdbHarness();
    const store = new AudioRecoveryStore({
      clock: () => nowMs,
      openDatabase: idb.openDatabase,
    });

    const wav = makeSpeechWav(1200);
    await store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_1308',
        lectureId: 'lec_1',
        startMs: 788_000,
        endMs: 809_000,
        state: 'retrying',
        failureCategory: 'rate_limited',
        lastErrorMessage: 'Server is busy right now.',
        openSettingsSuggested: false,
        autoAttemptCount: 1,
        totalAttemptCount: 1,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp_a',
        originServiceMode: 'hosted',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      wav,
    );

    expect(idb.tables.clip_meta.size).toBe(1);
    expect(idb.tables.clip_audio.size).toBe(1);

    // Simulate fresh tab startup reading only clip_meta
    const reloaded = new AudioRecoveryStore({
      clock: () => nowMs + 5_000,
      openDatabase: idb.openDatabase,
    });
    const hydrated = await reloaded.hydrateScope({ saveLocalAudioBackup: false });
    expect(hydrated).toHaveLength(1);
    expect(hydrated[0]!.bookmarkBlockId).toBe('bm_1308');
    // Stale 'retrying' from crashed tab resets to 'queued'
    expect(hydrated[0]!.state).toBe('queued');
    expect(reloaded.getPendingRecoveryCount('lec_1')).toBe(1);

    // Lazy binary WAV load retrieves exact bytes
    const loadedWav = await reloaded.loadClipWav('bm_1308');
    expect(loadedWav).not.toBeNull();
    expect(loadedWav!.byteLength).toBe(wav.byteLength);
  });

  it('enforces 24h ephemeral TTL when saveLocalAudioBackup is false and 7d TTL when enabled', async () => {
    let nowMs = 1_700_000_000_000;
    const idb = createFakeRecoveryIdbHarness();
    const store = new AudioRecoveryStore({
      clock: () => nowMs,
      openDatabase: idb.openDatabase,
    });

    await store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_ttl',
        lectureId: 'lec_1',
        startMs: 10_000,
        endMs: 30_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Connection lost.',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp_1',
        originServiceMode: 'personal',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      makeSpeechWav(800),
    );

    // At 23h -> still intact under 24h TTL
    nowMs += AUDIO_RECOVERY_EPHEMERAL_TTL_MS - 3_600_000;
    await store.purgeExpired(false);
    expect(store.getCachedMeta('bm_ttl')?.state).toBe('queued');
    expect(await store.loadClipWav('bm_ttl')).not.toBeNull();

    // At 25h with saveLocalAudioBackup === true (7d TTL) -> still intact!
    nowMs += 7_200_000;
    await store.purgeExpired(true);
    expect(store.getCachedMeta('bm_ttl')?.state).toBe('queued');
    expect(await store.loadClipWav('bm_ttl')).not.toBeNull();

    // At 25h with saveLocalAudioBackup === false (24h TTL) -> audio purged & marked unavailable!
    const expired = await store.purgeExpired(false);
    expect(expired).toHaveLength(1);
    expect(store.getCachedMeta('bm_ttl')?.state).toBe('audio_unavailable');
    expect(store.getCachedMeta('bm_ttl')?.hasDirectWav).toBe(false);
    expect(await store.loadClipWav('bm_ttl')).toBeNull();
    expect(idb.tables.clip_audio.size).toBe(0);

    // Verify 7d TTL expiry when backup enabled
    const store2 = new AudioRecoveryStore({
      clock: () => nowMs,
      openDatabase: idb.openDatabase,
    });
    await store2.saveFailedClip(
      {
        bookmarkBlockId: 'bm_7d',
        lectureId: 'lec_1',
        startMs: 40_000,
        endMs: 60_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Connection lost.',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp_1',
        originServiceMode: 'personal',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      makeSpeechWav(800),
    );
    nowMs += AUDIO_RECOVERY_BACKUP_TTL_MS + 1_000;
    await store2.purgeExpired(true);
    expect(store2.getCachedMeta('bm_7d')?.state).toBe('audio_unavailable');
    expect(await store2.loadClipWav('bm_7d')).toBeNull();
  });

  it('purges ephemeral clip_audio immediately on Sign-Out when saveLocalAudioBackup is false', async () => {
    const nowMs = 1_700_000_000_000;
    const idb = createFakeRecoveryIdbHarness();
    const store = new AudioRecoveryStore({
      clock: () => nowMs,
      openDatabase: idb.openDatabase,
    });

    store.setUserScope('alice@example.com');
    await store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_alice_1',
        lectureId: 'lec_a',
        startMs: 5_000,
        endMs: 25_000,
        state: 'queued',
        failureCategory: 'rate_limited',
        lastErrorMessage: 'Busy.',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp_a',
        originServiceMode: 'hosted',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      makeSpeechWav(1000),
    );

    expect(store.getPendingRecoveryCount()).toBe(1);
    expect(idb.tables.clip_audio.size).toBe(1);

    // Explicit Sign-Out under default saveLocalAudioBackup === false
    const purgedCount = await store.purgeEphemeralAudioOnSignOut(false);
    expect(purgedCount).toBe(1);
    expect(idb.tables.clip_audio.size).toBe(0);
    expect(store.getPendingRecoveryCount()).toBe(0);
    expect(store.getCachedMeta('bm_alice_1')?.state).toBe('audio_unavailable');
    expect(await store.loadClipWav('bm_alice_1')).toBeNull();
  });

  it('enforces strict cross-account scopeEpoch isolation and prevents zombie writes across account switch', async () => {
    const nowMs = 1_700_000_000_000;
    const idb = createFakeRecoveryIdbHarness();
    const releaseHolder: { resolve: ((db: IDBDatabase | null) => void) | null } = { resolve: null };
    let interceptNextOpen = false;

    const store = new AudioRecoveryStore({
      clock: () => nowMs,
      openDatabase: async () => {
        if (interceptNextOpen) {
          interceptNextOpen = false;
          return new Promise<IDBDatabase | null>((resolve) => {
            releaseHolder.resolve = resolve;
          });
        }
        return idb.openDatabase();
      },
    });

    store.setUserScope('user-alpha');
    const epochAlpha = store.getScopeEpoch();
    expect(store.getUserScope()).toBe(normalizeAudioRecoveryUserScope('user-alpha'));

    await store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_alpha',
        lectureId: 'lec_alpha',
        startMs: 1_000,
        endMs: 15_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp',
        originServiceMode: 'hosted',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      makeSpeechWav(600),
    );

    // Start a slow write for user-alpha, then switch to user-beta before DB open resolves
    interceptNextOpen = true;
    const zombieSave = store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_alpha_zombie',
        lectureId: 'lec_alpha',
        startMs: 16_000,
        endMs: 30_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp',
        originServiceMode: 'hosted',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      makeSpeechWav(600),
    );

    // Let zombieSave enter openDatabase before switching accounts
    await Promise.resolve();
    await Promise.resolve();
    expect(releaseHolder.resolve).not.toBeNull();

    store.setUserScope('user-beta');
    expect(store.getScopeEpoch()).toBe(epochAlpha + 1);

    // Now resolve the stale open handle — zombie write MUST abort and close handle without polluting user-beta!
    const staleDb = await idb.openDatabase();
    releaseHolder.resolve?.(staleDb);
    await zombieSave;

    const betaHydrated = await store.hydrateScope({ saveLocalAudioBackup: false });
    expect(betaHydrated).toHaveLength(0);
    expect(store.getPendingRecoveryCount()).toBe(0);
    expect(await store.loadClipWav('bm_alpha')).toBeNull();
    expect(await store.loadClipWav('bm_alpha_zombie')).toBeNull();
    expect(idb.getCloseCount()).toBeGreaterThanOrEqual(1);
  });

  it('falls back cleanly to bounded in-memory storage when IndexedDB is unavailable (Firefox Private Browsing)', async () => {
    const nowMs = 1_700_000_000_000;
    const wav1 = makeSpeechWav(1000);
    const wav2 = makeSpeechWav(1000);
    // Cap memory fallback tightly so wav1 gets evicted when wav2 arrives
    const store = new AudioRecoveryStore({
      clock: () => nowMs,
      maxMemoryBytes: wav1.byteLength + 512,
      openDatabase: async () => null,
    });

    await store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_priv_1',
        lectureId: 'lec_priv',
        startMs: 0,
        endMs: 10_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp',
        originServiceMode: 'personal',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      wav1,
    );

    expect(store.isMemoryFallbackActive()).toBe(true);
    expect((await store.loadClipWav('bm_priv_1'))?.byteLength).toBe(wav1.byteLength);

    await store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_priv_2',
        lectureId: 'lec_priv',
        startMs: 10_000,
        endMs: 20_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp',
        originServiceMode: 'personal',
        createdAtMs: nowMs + 1000,
        updatedAtMs: nowMs + 1000,
      },
      wav2,
    );

    expect((await store.loadClipWav('bm_priv_2'))?.byteLength).toBe(wav2.byteLength);
    expect(await store.loadClipWav('bm_priv_1')).toBeNull();
    expect(store.getCachedMeta('bm_priv_1')?.state).toBe('audio_unavailable');
  });

  it('hardens fallback audioSegmentSlicer against cross-account lecture reads and slices only overlapping segments', async () => {
    const toWavBlob = (bytes: Uint8Array) => {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return new Blob([copy.buffer], { type: 'audio/wav' });
    };
    const loadStoredSegments = vi.fn(async () => [
      { blob: toWavBlob(makeSpeechWav(2000)), durationMs: 2000 },
      { blob: toWavBlob(makeSpeechWav(2000)), durationMs: 2000 },
    ]);

    // Unauthorized lectureId (not in active user's NotebookStore) MUST return null without reading storage!
    const denied = await sliceLectureAudioWindowToWav({
      lectureId: 'lec_other_user',
      startMs: 2200,
      endMs: 3600,
      isLectureOwnedByActiveUser: () => false,
      loadStoredSegments,
    });
    expect(denied).toBeNull();
    expect(loadStoredSegments).not.toHaveBeenCalled();

    // Owned lecture slices only overlapping segment(s) and produces audible 16kHz WAV
    const decodeCalls: number[] = [];
    const allowed = await sliceLectureAudioWindowToWav({
      lectureId: 'lec_mine',
      startMs: 2800,
      endMs: 3900,
      isLectureOwnedByActiveUser: (id) => id === 'lec_mine',
      loadStoredSegments,
      decodeToMono16k: async (blob) => {
        decodeCalls.push(blob.size);
        const pcm = new Float32Array(32_000);
        for (let i = 0; i < pcm.length; i += 1) {
          pcm[i] = Math.sin((2 * Math.PI * 250 * i) / 16_000) * 0.1;
        }
        return pcm;
      },
    });
    expect(allowed).not.toBeNull();
    expect(allowed!.byteLength).toBeGreaterThan(44);
    // Target window [2160ms..4150ms] overlaps only segment 2 (2000..4000ms), NOT segment 1 (0..2000ms)!
    expect(decodeCalls).toHaveLength(1);
  });

  it('prevents Sign-Out purge race against queued saveFailedClip and never clobbers a fast subsequent Sign-In scope', async () => {
    const idb = createFakeRecoveryIdbHarness();
    const nowMs = 1_700_000_000_000;
    const releaseHold: { fn?: () => void } = {};
    let holdNextOpen = false;

    const store = new AudioRecoveryStore({
      clock: () => nowMs,
      openDatabase: async () => {
        if (holdNextOpen) {
          holdNextOpen = false;
          await new Promise<void>((resolve) => {
            releaseHold.fn = resolve;
          });
        }
        return idb.openDatabase();
      },
    });

    // Save an existing User A clip first
    store.setUserScope('user-alpha');
    const wavA1 = makeSpeechWav(300);
    await store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_a_existing',
        lectureId: 'lec_a',
        startMs: 1_000,
        endMs: 11_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp',
        originServiceMode: 'hosted',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      wavA1,
    );

    // Queue a second slow save on User A that is still waiting to open IDB
    holdNextOpen = true;
    const queuedSave = store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_a_queued',
        lectureId: 'lec_a',
        startMs: 12_000,
        endMs: 22_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp',
        originServiceMode: 'hosted',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      makeSpeechWav(300),
    );
    await Promise.resolve();
    await Promise.resolve();

    // Sign-Out switches scope synchronously FIRST, then purges prevScope asynchronously
    const prevScope = store.getUserScope();
    store.setUserScope(null);
    const signOutPurge = store.purgeEphemeralAudioOnSignOut(false, prevScope);

    // Fast subsequent Sign-In to User B BEFORE Sign-Out purge finishes
    store.setUserScope('user-beta');
    const wavB = makeSpeechWav(300);
    await store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_b_1',
        lectureId: 'lec_b',
        startMs: 5_000,
        endMs: 15_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp',
        originServiceMode: 'hosted',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      wavB,
    );

    // Release User A's stalled IDB open and wait for everything to settle
    releaseHold.fn?.();
    await Promise.all([queuedSave, signOutPurge]);

    // User B scope MUST NOT be clobbered back to __local__ and User B WAV stays intact
    expect(store.getUserScope()).toBe(normalizeAudioRecoveryUserScope('user-beta'));
    expect((await store.loadClipWav('bm_b_1'))?.byteLength).toBe(wavB.byteLength);

    // Switch back to User A -> BOTH existing and queued User A WAVs are gone!
    store.setUserScope('user-alpha');
    await store.hydrateScope({ saveLocalAudioBackup: false });
    expect(await store.loadClipWav('bm_a_existing')).toBeNull();
    expect(await store.loadClipWav('bm_a_queued')).toBeNull();
  });

  it('preserves persisted clips when hydrateScope runs without validBookmarkIds (auth transitions / pre-sync)', async () => {
    const idb = createFakeRecoveryIdbHarness();
    const nowMs = 1_700_000_000_000;
    const store = new AudioRecoveryStore({
      clock: () => nowMs,
      openDatabase: idb.openDatabase,
    });

    store.setUserScope(null);
    const wav = makeSpeechWav(300);
    await store.saveFailedClip(
      {
        bookmarkBlockId: 'bm_guest_keep',
        lectureId: 'lec_guest',
        startMs: 10_000,
        endMs: 30_000,
        state: 'queued',
        failureCategory: 'network',
        lastErrorMessage: 'Offline',
        openSettingsSuggested: false,
        autoAttemptCount: 0,
        totalAttemptCount: 0,
        nextAutoRetryAtMs: nowMs + 8_000,
        configFingerprintAtFailure: 'fp',
        originServiceMode: 'personal',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      wav,
    );

    // Hydrate without validBookmarkIds (e.g. after clearDocumentDataInMemory or before cloud sync)
    store.setUserScope(null);
    const hydrated = await store.hydrateScope({ saveLocalAudioBackup: false, validBookmarkIds: undefined });
    expect(hydrated.map((r) => r.bookmarkBlockId)).toContain('bm_guest_keep');
    expect((await store.loadClipWav('bm_guest_keep'))?.byteLength).toBe(wav.byteLength);
  });
});
