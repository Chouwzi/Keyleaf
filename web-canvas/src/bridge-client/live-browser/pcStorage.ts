import {
  DEFAULT_NOTE_PREFERENCES,
  normalizeNoteCapturePreferences,
  type NoteCapturePreferences,
} from '../../shared/noteFormatting';
import {
  BASE62_SORT_KEY_SCHEMA_VERSION,
  betweenSortKey,
  foldVietnameseText,
  migrateBlocksToBase62,
  nextFractionalSortKey,
  NOTEBOOK_SCHEMA_VERSION,
  NotebookStore,
  normalizeStudioPreferences,
  normalizeTranscriptsByLecture,
  type NotebookPersistedSnapshot,
  type NotebookPersistenceAdapter,
  type NotebookPersistenceDefaults,
  type NotebookPersistenceLoadResult,
  type NotebookStoredSecrets,
  type TranscriptSegmentsByLecture,
} from '../notebookStore';
import {
  DEFAULT_STUDIO_PREFERENCES,
  type AppSettings,
  type Course,
  type Lecture,
  type NoteBlock,
  type StudioPreferences,
} from '../types';
import type { QaTurn } from '../transport';

export { betweenSortKey, foldVietnameseText, nextFractionalSortKey };

export const PC_NOTEBOOK_STORAGE_KEY = 'keyleaf:pc:notebook:v1';
export const LEGACY_PC_NOTEBOOK_STORAGE_KEY = 'voicenote:pc:notebook:v1';
export const PC_SECRETS_SESSION_KEY = 'keyleaf:pc:secrets:v1';
export const LEGACY_PC_SECRETS_SESSION_KEY = 'voicenote:pc:secrets:v1';
export const PC_NOTEBOOK_SCHEMA_VERSION = NOTEBOOK_SCHEMA_VERSION;

const STORAGE_KEY = PC_NOTEBOOK_STORAGE_KEY;
export const STUDIO_PREFS_STORAGE_KEY = 'keyleaf_studio_preferences_v1';
export const LEGACY_STUDIO_PREFS_STORAGE_KEY = 'voicenote_studio_preferences_v1';
const AUDIO_DB_NAME = 'keyleaf_pc_audio';
const LEGACY_AUDIO_DB_NAME = 'voicenote_pc_audio';
const AUDIO_STORE_NAME = 'lecture_audio';
const DEFAULT_MIC_SENSITIVITY = 75;

export interface StudioCapturePreferences extends NoteCapturePreferences {
  micSensitivity: number;
  noiseSuppression: boolean;
}

function resolveSafeBrowserStorage(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    if (typeof window !== 'undefined' && window[kind]) return window[kind];
  } catch {
    return null;
  }
  return null;
}

function resolveDefaultStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  const winStorage = resolveSafeBrowserStorage('localStorage');
  if (winStorage) return winStorage;
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    return null;
  }
  return null;
}

function readRawStudioPreferences(target: Storage): string | null {
  const current = target.getItem(STUDIO_PREFS_STORAGE_KEY);
  if (current !== null) return current;
  const legacy = target.getItem(LEGACY_STUDIO_PREFS_STORAGE_KEY);
  if (legacy !== null) {
    try {
      JSON.parse(legacy);
      if (typeof target.setItem === 'function') {
        target.setItem(STUDIO_PREFS_STORAGE_KEY, legacy);
        target.removeItem?.(LEGACY_STUDIO_PREFS_STORAGE_KEY);
      }
    } catch {
      // Ignore parse or read-only storage errors during best-effort migration
    }
    return legacy;
  }
  return null;
}

export function readStoredNotePreferences(storage?: Storage | null): NoteCapturePreferences {
  const target = resolveDefaultStorage(storage);
  if (!target) return { ...DEFAULT_NOTE_PREFERENCES };
  try {
    const raw = readRawStudioPreferences(target);
    if (!raw) return { ...DEFAULT_NOTE_PREFERENCES };
    return normalizeNoteCapturePreferences(JSON.parse(raw) as Partial<NoteCapturePreferences>);
  } catch {
    return { ...DEFAULT_NOTE_PREFERENCES };
  }
}

export function readStoredStudioCapturePreferences(
  storage?: Storage | null,
): StudioCapturePreferences {
  const target = resolveDefaultStorage(storage);
  const notePrefs = readStoredNotePreferences(target);
  let noiseSuppression = true;
  let micSensitivity = DEFAULT_MIC_SENSITIVITY;
  if (target) {
    try {
      const raw = readRawStudioPreferences(target);
      if (raw) {
        const parsed = JSON.parse(raw) as {
          noiseSuppression?: unknown;
          micSensitivity?: unknown;
        };
        noiseSuppression = parsed.noiseSuppression !== false;
        if (typeof parsed.micSensitivity === 'number' && Number.isFinite(parsed.micSensitivity)) {
          micSensitivity = Math.min(100, Math.max(0, Math.round(parsed.micSensitivity)));
        }
      }
    } catch {
      noiseSuppression = true;
      micSensitivity = DEFAULT_MIC_SENSITIVITY;
    }
  }
  return { ...notePrefs, micSensitivity, noiseSuppression };
}

const IS_DEV_OR_TEST_BUILD =
  import.meta.env.DEV || import.meta.env.MODE === 'test';

export const DEFAULT_BASE_URL = IS_DEV_OR_TEST_BUILD ? 'http://127.0.0.1:8045/v1' : '';
export const DEFAULT_API_KEY = IS_DEV_OR_TEST_BUILD ? 'sk-test' : '';

export function createDefaultPcSettings(
  devOrTest: boolean = IS_DEV_OR_TEST_BUILD,
): AppSettings {
  return {
    baseUrl: devOrTest ? DEFAULT_BASE_URL : '',
    apiKey: devOrTest ? DEFAULT_API_KEY : '',
    liveModel: 'gemini-4-hydrogen-low',
    consolidatorModel: 'gemini-4-hydrogen-medium',
    cfAccessClientId: '',
    cfAccessClientSecret: '',
    theme: 'light',
  };
}

export const DEFAULT_PC_SETTINGS: AppSettings = createDefaultPcSettings();

type NonSecretAppSettings = {
  baseUrl: string;
  liveModel: string;
  consolidatorModel: string;
  cfAccessClientId: string;
  theme: 'light' | 'dark';
};

interface StoredNotebookPayload {
  schemaVersion: number;
  courses: Course[];
  lectures: Lecture[];
  blocksByLecture: Record<string, NoteBlock[]>;
  qaByLecture: Record<string, QaTurn[]>;
  transcriptsByLecture?: TranscriptSegmentsByLecture;
  activeCourseId: string | null;
  activeLectureId: string | null;
  settings: NonSecretAppSettings;
  preferences: StudioPreferences;
  revision: number;
}

function readSessionSecrets(
  secretStorage: Storage | null,
): { secrets: Partial<NotebookStoredSecrets>; migratedFromLegacy: boolean } {
  if (!secretStorage) return { secrets: {}, migratedFromLegacy: false };
  try {
    let raw = secretStorage.getItem(PC_SECRETS_SESSION_KEY);
    let migratedFromLegacy = false;
    if (!raw) {
      raw = secretStorage.getItem(LEGACY_PC_SECRETS_SESSION_KEY);
      migratedFromLegacy = Boolean(raw);
    }
    if (!raw) return { secrets: {}, migratedFromLegacy: false };
    const parsed = JSON.parse(raw) as Partial<NotebookStoredSecrets>;
    const secrets: Partial<NotebookStoredSecrets> = {
      ...(typeof parsed.apiKey === 'string' ? { apiKey: parsed.apiKey } : {}),
      ...(typeof parsed.cfAccessClientSecret === 'string'
        ? { cfAccessClientSecret: parsed.cfAccessClientSecret }
        : {}),
    };
    if (migratedFromLegacy) {
      try {
        secretStorage.setItem(PC_SECRETS_SESSION_KEY, raw);
        secretStorage.removeItem(LEGACY_PC_SECRETS_SESSION_KEY);
      } catch {
        // Ignore storage errors during best-effort migration
      }
    }
    return { secrets, migratedFromLegacy };
  } catch {
    return { secrets: {}, migratedFromLegacy: false };
  }
}

function writeSessionSecrets(
  secretStorage: Storage | null,
  secrets: NotebookStoredSecrets,
): void {
  if (!secretStorage) return;
  try {
    secretStorage.removeItem(LEGACY_PC_SECRETS_SESSION_KEY);
    if (!secrets.apiKey && !secrets.cfAccessClientSecret) {
      secretStorage.removeItem(PC_SECRETS_SESSION_KEY);
      return;
    }
    secretStorage.setItem(PC_SECRETS_SESSION_KEY, JSON.stringify(secrets));
  } catch {
    // Gracefully degrade to in-memory secrets when sessionStorage is unavailable
  }
}

function readLegacyStudioPreferences(storage: Storage | null): Partial<StudioPreferences> | null {
  if (!storage) return null;
  try {
    const raw = readRawStudioPreferences(storage);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StudioPreferences>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export interface PcNotebookPersistenceOptions {
  storage?: Storage | null;
  secretStorage?: Storage | null;
}

export class PcStorageNotebookPersistence implements NotebookPersistenceAdapter {
  private readonly storage: Storage | null;
  private readonly secretStorage: Storage | null;

  constructor(options: PcNotebookPersistenceOptions = {}) {
    this.storage =
      options.storage !== undefined
        ? options.storage
        : resolveSafeBrowserStorage('localStorage');
    this.secretStorage =
      options.secretStorage !== undefined
        ? options.secretStorage
        : options.storage !== undefined
          ? null
          : resolveSafeBrowserStorage('sessionStorage');
  }

  load(defaults: NotebookPersistenceDefaults): NotebookPersistenceLoadResult {
    const { secrets: sessionSecrets, migratedFromLegacy: migratedSecrets } =
      readSessionSecrets(this.secretStorage);
    const legacyPrefs = readLegacyStudioPreferences(this.storage);
    const defaultPreferences = normalizeStudioPreferences(
      legacyPrefs,
      defaults.preferences ?? DEFAULT_STUDIO_PREFERENCES,
    );

    if (this.storage) {
      try {
        let raw = this.storage.getItem(STORAGE_KEY);
        let migratedNotebookKey = false;
        if (!raw) {
          raw = this.storage.getItem(LEGACY_PC_NOTEBOOK_STORAGE_KEY);
          migratedNotebookKey = Boolean(raw);
        }
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<
            StoredNotebookPayload & { settings?: Partial<AppSettings> }
          >;
          if (parsed && Array.isArray(parsed.courses) && Array.isArray(parsed.lectures)) {
            const storedVersion =
              typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1;
            const needsSchemaMigration = storedVersion < PC_NOTEBOOK_SCHEMA_VERSION;
            // Base-62 keys are only generated once; later schema bumps must not re-key blocks.
            const needsSortKeyMigration = storedVersion < BASE62_SORT_KEY_SCHEMA_VERSION;
            const rawSettings = (parsed.settings ?? {}) as Partial<AppSettings>;
            const hasLegacyLocalSecrets =
              Object.prototype.hasOwnProperty.call(rawSettings, 'apiKey') ||
              Object.prototype.hasOwnProperty.call(rawSettings, 'cfAccessClientSecret');

            const legacyApiKey =
              typeof rawSettings.apiKey === 'string' ? rawSettings.apiKey : '';
            const legacyCfSecret =
              typeof rawSettings.cfAccessClientSecret === 'string'
                ? rawSettings.cfAccessClientSecret
                : '';

            const resolvedApiKey =
              sessionSecrets.apiKey !== undefined
                ? sessionSecrets.apiKey
                : legacyApiKey || defaults.secrets.apiKey;
            const resolvedCfSecret =
              sessionSecrets.cfAccessClientSecret !== undefined
                ? sessionSecrets.cfAccessClientSecret
                : legacyCfSecret || defaults.secrets.cfAccessClientSecret;

            const needsSaveSecrets =
              migratedSecrets ||
              (legacyApiKey.length > 0 && sessionSecrets.apiKey === undefined) ||
              (legacyCfSecret.length > 0 && sessionSecrets.cfAccessClientSecret === undefined);

            const rawBlocks = parsed.blocksByLecture ?? {};
            const blocksByLecture = needsSortKeyMigration
              ? migrateBlocksToBase62(rawBlocks)
              : rawBlocks;

            const rawPrefs =
              parsed.preferences ?? rawSettings.preferences ?? legacyPrefs ?? undefined;

            return {
              snapshot: {
                schemaVersion: PC_NOTEBOOK_SCHEMA_VERSION,
                courses: parsed.courses,
                lectures: parsed.lectures.map((lec) =>
                  lec.status === 'RECORDING' ? { ...lec, status: 'PAUSED' } : lec,
                ),
                blocksByLecture,
                qaByLecture: parsed.qaByLecture ?? {},
                transcriptsByLecture: normalizeTranscriptsByLecture(
                  parsed.transcriptsByLecture,
                ),
                activeCourseId: parsed.activeCourseId ?? parsed.courses[0]?.id ?? null,
                activeLectureId: parsed.activeLectureId ?? null,
                theme:
                  rawSettings.theme === 'dark' || rawSettings.theme === 'light'
                    ? rawSettings.theme
                    : defaults.theme,
                endpoint: {
                  baseUrl:
                    typeof rawSettings.baseUrl === 'string'
                      ? rawSettings.baseUrl
                      : defaults.endpoint.baseUrl,
                  liveModel:
                    typeof rawSettings.liveModel === 'string'
                      ? rawSettings.liveModel
                      : defaults.endpoint.liveModel,
                  consolidatorModel:
                    typeof rawSettings.consolidatorModel === 'string'
                      ? rawSettings.consolidatorModel
                      : defaults.endpoint.consolidatorModel,
                  cfAccessClientId:
                    typeof rawSettings.cfAccessClientId === 'string'
                      ? rawSettings.cfAccessClientId
                      : defaults.endpoint.cfAccessClientId,
                },
                preferences: normalizeStudioPreferences(rawPrefs, defaultPreferences),
                vaultStatus: 'ok',
                revision: typeof parsed.revision === 'number' ? parsed.revision : 1,
              },
              secrets: {
                apiKey: resolvedApiKey,
                cfAccessClientSecret: resolvedCfSecret,
              },
              needsSaveSnapshot:
                migratedNotebookKey || needsSchemaMigration || hasLegacyLocalSecrets,
              needsSaveSecrets,
            };
          }
        }
      } catch {
        // Ignore corrupted storage and start fresh
      }
    }

    return {
      snapshot: {
        schemaVersion: PC_NOTEBOOK_SCHEMA_VERSION,
        courses: [],
        lectures: [],
        blocksByLecture: {},
        qaByLecture: {},
        transcriptsByLecture: {},
        activeCourseId: null,
        activeLectureId: null,
        theme: defaults.theme,
        endpoint: { ...defaults.endpoint },
        preferences: defaultPreferences,
        vaultStatus: 'ok',
        revision: 1,
      },
      secrets: {
        apiKey:
          sessionSecrets.apiKey !== undefined ? sessionSecrets.apiKey : defaults.secrets.apiKey,
        cfAccessClientSecret:
          sessionSecrets.cfAccessClientSecret !== undefined
            ? sessionSecrets.cfAccessClientSecret
            : defaults.secrets.cfAccessClientSecret,
      },
      needsSaveSecrets: migratedSecrets,
    };
  }

  saveSnapshot(snapshot: NotebookPersistedSnapshot): void {
    if (!this.storage) return;
    const payload: StoredNotebookPayload = {
      schemaVersion: PC_NOTEBOOK_SCHEMA_VERSION,
      courses: snapshot.courses,
      lectures: snapshot.lectures,
      blocksByLecture: snapshot.blocksByLecture,
      qaByLecture: snapshot.qaByLecture,
      transcriptsByLecture: snapshot.transcriptsByLecture,
      activeCourseId: snapshot.activeCourseId,
      activeLectureId: snapshot.activeLectureId,
      // Explicitly omit apiKey and cfAccessClientSecret so BYOK secrets never enter localStorage.
      settings: {
        baseUrl: snapshot.endpoint.baseUrl,
        liveModel: snapshot.endpoint.liveModel,
        consolidatorModel: snapshot.endpoint.consolidatorModel,
        cfAccessClientId: snapshot.endpoint.cfAccessClientId,
        theme: snapshot.theme,
      },
      preferences: { ...snapshot.preferences },
      revision: snapshot.revision,
    };
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(payload));
      this.storage.removeItem(LEGACY_PC_NOTEBOOK_STORAGE_KEY);
    } catch {
      // Ignore storage quota errors in restricted/private browsers
    }
  }

  saveSecrets(secrets: NotebookStoredSecrets): void {
    writeSessionSecrets(this.secretStorage, secrets);
  }
}

export interface PcNotebookStoreOptions {
  storage?: Storage | null;
  secretStorage?: Storage | null;
  isDevOrTest?: boolean;
  clock?: () => number;
}

/**
 * Browser-persisted NotebookStore backed by PcStorageNotebookPersistence
 * (`localStorage` for non-secret notebook & preferences, `sessionStorage`/memory for BYOK secrets).
 */
export class PcNotebookStore extends NotebookStore {
  constructor(optionsOrStorage?: Storage | null | PcNotebookStoreOptions) {
    const isOptionsObject =
      optionsOrStorage !== null &&
      typeof optionsOrStorage === 'object' &&
      !('getItem' in optionsOrStorage);
    const opts: PcNotebookStoreOptions = isOptionsObject
      ? (optionsOrStorage as PcNotebookStoreOptions)
      : { storage: optionsOrStorage as Storage | null | undefined };

    const defaults = createDefaultPcSettings(opts.isDevOrTest);
    super({
      persistence: new PcStorageNotebookPersistence({
        storage: opts.storage,
        secretStorage: opts.secretStorage,
      }),
      defaultEndpoint: {
        baseUrl: defaults.baseUrl,
        liveModel: defaults.liveModel,
        consolidatorModel: defaults.consolidatorModel,
        cfAccessClientId: defaults.cfAccessClientId,
      },
      defaultSecrets: {
        apiKey: defaults.apiKey,
        cfAccessClientSecret: defaults.cfAccessClientSecret,
      },
      defaultTheme: defaults.theme,
      clock: opts.clock,
    });
  }
}

function openAudioDatabase(
  dbName: string = AUDIO_DB_NAME,
  createStore = true,
): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = createStore ? indexedDB.open(dbName, 1) : indexedDB.open(dbName);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (createStore && !db.objectStoreNames.contains(AUDIO_STORE_NAME)) {
          db.createObjectStore(AUDIO_STORE_NAME);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (!createStore && !db.objectStoreNames.contains(AUDIO_STORE_NAME)) {
          db.close();
          resolve(null);
          return;
        }
        resolve(db);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function openLegacyAudioDatabaseIfPresent(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return null;
  if (typeof indexedDB.databases === 'function') {
    try {
      const dbs = await indexedDB.databases();
      if (!dbs.some((entry) => entry.name === LEGACY_AUDIO_DB_NAME)) {
        return null;
      }
    } catch {
      // Fall through to open check when databases() is unavailable/restricted
    }
  }
  return openAudioDatabase(LEGACY_AUDIO_DB_NAME, false);
}

function readAudioBlobFromDb(db: IDBDatabase, lectureId: string): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    try {
      const tx = db.transaction(AUDIO_STORE_NAME, 'readonly');
      const req = tx.objectStore(AUDIO_STORE_NAME).get(lectureId);
      req.onsuccess = () => {
        db.close();
        resolve(req.result instanceof Blob ? req.result : null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

function deleteAudioBlobFromDb(db: IDBDatabase, lectureId: string): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(AUDIO_STORE_NAME, 'readwrite');
      tx.objectStore(AUDIO_STORE_NAME).delete(lectureId);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

const memoryAudioBlobs = new Map<string, Blob>();

export async function savePcAudioBlob(lectureId: string, blob: Blob): Promise<void> {
  memoryAudioBlobs.set(lectureId, blob);
  const db = await openAudioDatabase();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(AUDIO_STORE_NAME, 'readwrite');
    tx.objectStore(AUDIO_STORE_NAME).put(blob, lectureId);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      resolve();
    };
  });
}

export async function loadPcAudioBlob(lectureId: string): Promise<Blob | null> {
  const db = await openAudioDatabase();
  if (db) {
    const primary = await readAudioBlobFromDb(db, lectureId);
    if (primary) return primary;
  }
  const inMemory = memoryAudioBlobs.get(lectureId);
  if (inMemory) return inMemory;

  const legacyDb = await openLegacyAudioDatabaseIfPresent();
  if (!legacyDb) return null;
  const legacyBlob = await readAudioBlobFromDb(legacyDb, lectureId);
  if (legacyBlob) {
    await savePcAudioBlob(lectureId, legacyBlob);
    const cleanupDb = await openLegacyAudioDatabaseIfPresent();
    if (cleanupDb) {
      await deleteAudioBlobFromDb(cleanupDb, lectureId);
    }
    return legacyBlob;
  }
  return null;
}

export async function deletePcAudioBlob(lectureId: string): Promise<void> {
  memoryAudioBlobs.delete(lectureId);
  const db = await openAudioDatabase();
  if (db) {
    await deleteAudioBlobFromDb(db, lectureId);
  }
  const legacyDb = await openLegacyAudioDatabaseIfPresent();
  if (legacyDb) {
    await deleteAudioBlobFromDb(legacyDb, lectureId);
  }
}
