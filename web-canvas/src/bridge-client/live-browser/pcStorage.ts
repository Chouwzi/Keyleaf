import {
  DEFAULT_NOTE_PREFERENCES,
  normalizeNoteCapturePreferences,
  type NoteCapturePreferences,
} from '../../shared/noteFormatting';
import {
  betweenSortKey,
  foldVietnameseText,
  migrateBlocksToBase62,
  nextFractionalSortKey,
  NOTEBOOK_SCHEMA_VERSION,
  NotebookStore,
  normalizeStudioPreferences,
  type NotebookPersistedSnapshot,
  type NotebookPersistenceAdapter,
  type NotebookPersistenceDefaults,
  type NotebookPersistenceLoadResult,
  type NotebookStoredSecrets,
} from '../notebookStore';
import {
  DEFAULT_CONSOLIDATOR_MODEL as WIRE_DEFAULT_CONSOLIDATOR_MODEL,
  DEFAULT_LIVE_MODEL as WIRE_DEFAULT_LIVE_MODEL,
  DEFAULT_STUDIO_PREFERENCES,
  type AppSettings,
  type Course,
  type Lecture,
  type NoteBlock,
  type StudioPreferences,
} from '../types';
import type { QaTurn } from '../transport';
import {
  deleteLectureAudio,
  loadCombinedLectureAudioBlob,
  replaceLectureAudioBlob,
} from './sessionAudioStore';

export { betweenSortKey, foldVietnameseText, nextFractionalSortKey };

export const PC_NOTEBOOK_STORAGE_KEY = 'keyleaf:pc:notebook:v1';
export const LEGACY_PC_NOTEBOOK_STORAGE_KEY = 'voicenote:pc:notebook:v1';
export const PC_SECRETS_SESSION_KEY = 'keyleaf:pc:secrets:v1';
export const LEGACY_PC_SECRETS_SESSION_KEY = 'voicenote:pc:secrets:v1';
export const PC_NOTEBOOK_SCHEMA_VERSION = NOTEBOOK_SCHEMA_VERSION;

const STORAGE_KEY = PC_NOTEBOOK_STORAGE_KEY;
export const STUDIO_PREFS_STORAGE_KEY = 'keyleaf_studio_preferences_v1';
export const LEGACY_STUDIO_PREFS_STORAGE_KEY = 'voicenote_studio_preferences_v1';
const DEFAULT_MIC_SENSITIVITY = 75;

export interface StudioCapturePreferences extends NoteCapturePreferences {
  micSensitivity: number;
  noiseSuppression: boolean;
  saveLocalAudioBackup?: boolean;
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
  let saveLocalAudioBackup = DEFAULT_STUDIO_PREFERENCES.saveLocalAudioBackup;
  if (target) {
    try {
      const raw = readRawStudioPreferences(target);
      if (raw) {
        const parsed = JSON.parse(raw) as {
          noiseSuppression?: unknown;
          micSensitivity?: unknown;
          saveLocalAudioBackup?: unknown;
        };
        noiseSuppression = parsed.noiseSuppression !== false;
        if (typeof parsed.micSensitivity === 'number' && Number.isFinite(parsed.micSensitivity)) {
          micSensitivity = Math.min(100, Math.max(0, Math.round(parsed.micSensitivity)));
        }
        if (typeof parsed.saveLocalAudioBackup === 'boolean') {
          saveLocalAudioBackup = parsed.saveLocalAudioBackup;
        }
      }
    } catch {
      noiseSuppression = true;
      micSensitivity = DEFAULT_MIC_SENSITIVITY;
      saveLocalAudioBackup = DEFAULT_STUDIO_PREFERENCES.saveLocalAudioBackup;
    }
  }
  return { ...notePrefs, micSensitivity, noiseSuppression, saveLocalAudioBackup };
}

const IS_DEV_OR_TEST_BUILD =
  import.meta.env.DEV || import.meta.env.MODE === 'test';

export const DEFAULT_BASE_URL = IS_DEV_OR_TEST_BUILD ? 'http://127.0.0.1:8045/v1' : '';
export const DEFAULT_API_KEY = IS_DEV_OR_TEST_BUILD ? 'sk-test' : '';
export const DEFAULT_LIVE_MODEL = WIRE_DEFAULT_LIVE_MODEL;
export const DEFAULT_CONSOLIDATOR_MODEL = WIRE_DEFAULT_CONSOLIDATOR_MODEL;

export function createDefaultPcSettings(
  devOrTest: boolean = IS_DEV_OR_TEST_BUILD,
): AppSettings {
  return {
    baseUrl: devOrTest ? DEFAULT_BASE_URL : '',
    apiKey: devOrTest ? DEFAULT_API_KEY : '',
    liveModel: DEFAULT_LIVE_MODEL,
    consolidatorModel: DEFAULT_CONSOLIDATOR_MODEL,
    cfAccessClientId: '',
    cfAccessClientSecret: '',
    theme: 'light',
    thinkingEffortMode: 'model-default',
    customThinkingEffort: '',
  };
}

export const DEFAULT_PC_SETTINGS: AppSettings = createDefaultPcSettings();

type NonSecretAppSettings = {
  baseUrl: string;
  liveModel: string;
  consolidatorModel: string;
  cfAccessClientId: string;
  theme: 'light' | 'dark';
  thinkingEffortMode: NonNullable<AppSettings['thinkingEffortMode']>;
  customThinkingEffort: string;
};

interface StoredNotebookPayload {
  schemaVersion: number;
  courses: Course[];
  lectures: Lecture[];
  blocksByLecture: Record<string, NoteBlock[]>;
  qaByLecture: Record<string, QaTurn[]>;
  activeCourseId: string | null;
  activeLectureId: string | null;
  settings: NonSecretAppSettings;
  preferences: StudioPreferences;
  revision: number;
}

function readSessionSecrets(
  secretStorage: Storage | null,
  storageKey: string = PC_SECRETS_SESSION_KEY,
  allowLegacyFallback: boolean = true,
): { secrets: Partial<NotebookStoredSecrets>; migratedFromLegacy: boolean } {
  if (!secretStorage) return { secrets: {}, migratedFromLegacy: false };
  try {
    let raw = secretStorage.getItem(storageKey);
    let migratedFromLegacy = false;
    if (!raw && allowLegacyFallback) {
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
        secretStorage.setItem(storageKey, raw);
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
  storageKey: string = PC_SECRETS_SESSION_KEY,
  clearLegacyKey: boolean = true,
): void {
  if (!secretStorage) return;
  try {
    if (clearLegacyKey) {
      secretStorage.removeItem(LEGACY_PC_SECRETS_SESSION_KEY);
    }
    if (!secrets.apiKey && !secrets.cfAccessClientSecret) {
      secretStorage.removeItem(storageKey);
      return;
    }
    secretStorage.setItem(storageKey, JSON.stringify(secrets));
  } catch {
    // Gracefully degrade to in-memory secrets when sessionStorage is unavailable
  }
}

export function scrubSessionSecrets(secretStorage?: Storage | null): void {
  const target =
    secretStorage !== undefined ? secretStorage : resolveSafeBrowserStorage('sessionStorage');
  if (!target) return;
  try {
    target.removeItem(PC_SECRETS_SESSION_KEY);
    target.removeItem(LEGACY_PC_SECRETS_SESSION_KEY);
  } catch {
    // Ignore restricted sessionStorage errors
  }
}

export function persistSessionSecretsFallback(
  secrets: NotebookStoredSecrets,
  secretStorage?: Storage | null,
): void {
  const target =
    secretStorage !== undefined ? secretStorage : resolveSafeBrowserStorage('sessionStorage');
  writeSessionSecrets(target, secrets);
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
  private userScopeKey: string | null = null;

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

  setUserScope(userId: string | null): void {
    const cleaned =
      typeof userId === 'string' && userId.trim().length > 0
        ? userId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96) || null
        : null;
    this.userScopeKey = cleaned;
  }

  getUserScope(): string | null {
    return this.userScopeKey;
  }

  private getActiveStorageKey(): string {
    return this.userScopeKey ? `${STORAGE_KEY}:user:${this.userScopeKey}` : STORAGE_KEY;
  }

  private getActiveSecretsKey(): string {
    return this.userScopeKey
      ? `${PC_SECRETS_SESSION_KEY}:user:${this.userScopeKey}`
      : PC_SECRETS_SESSION_KEY;
  }

  load(defaults: NotebookPersistenceDefaults): NotebookPersistenceLoadResult {
    const isUserScoped = this.userScopeKey !== null;
    const { secrets: sessionSecrets, migratedFromLegacy: migratedSecrets } =
      readSessionSecrets(this.secretStorage, this.getActiveSecretsKey(), !isUserScoped);
    const legacyPrefs = isUserScoped ? null : readLegacyStudioPreferences(this.storage);
    const defaultPreferences = normalizeStudioPreferences(
      legacyPrefs,
      defaults.preferences ?? DEFAULT_STUDIO_PREFERENCES,
    );

    if (this.storage) {
      try {
        const activeKey = this.getActiveStorageKey();
        let raw = this.storage.getItem(activeKey);
        let migratedNotebookKey = false;
        if (!raw && !this.userScopeKey) {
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

            const resolvedBaseUrl =
              typeof rawSettings.baseUrl === 'string'
                ? rawSettings.baseUrl
                : defaults.endpoint.baseUrl;
            const allowDefaultDevSecrets =
              !isUserScoped && resolvedBaseUrl.trim() === defaults.endpoint.baseUrl.trim();
            const defaultApiKey = allowDefaultDevSecrets ? defaults.secrets.apiKey : '';
            const defaultCfSecret = allowDefaultDevSecrets
              ? defaults.secrets.cfAccessClientSecret
              : '';
            const resolvedApiKey =
              sessionSecrets.apiKey !== undefined
                ? sessionSecrets.apiKey
                : legacyApiKey || defaultApiKey;
            const resolvedCfSecret =
              sessionSecrets.cfAccessClientSecret !== undefined
                ? sessionSecrets.cfAccessClientSecret
                : legacyCfSecret || defaultCfSecret;
            const secretsFromFallbackDefault =
              sessionSecrets.apiKey === undefined &&
              sessionSecrets.cfAccessClientSecret === undefined &&
              legacyApiKey.length === 0 &&
              legacyCfSecret.length === 0 &&
              (resolvedApiKey.length > 0 || resolvedCfSecret.length > 0);

            const needsSaveSecrets =
              migratedSecrets ||
              (legacyApiKey.length > 0 && sessionSecrets.apiKey === undefined) ||
              (legacyCfSecret.length > 0 && sessionSecrets.cfAccessClientSecret === undefined);

            const rawBlocks = parsed.blocksByLecture ?? {};
            const blocksByLecture = needsSchemaMigration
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
                activeCourseId: parsed.activeCourseId ?? parsed.courses[0]?.id ?? null,
                activeLectureId: parsed.activeLectureId ?? null,
                theme:
                  rawSettings.theme === 'dark' || rawSettings.theme === 'light'
                    ? rawSettings.theme
                    : defaults.theme,
                endpoint: {
                  baseUrl: resolvedBaseUrl,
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
                  thinkingEffortMode:
                    ['model-default', 'low', 'medium', 'high', 'custom'].includes(
                      String(rawSettings.thinkingEffortMode),
                    )
                      ? (rawSettings.thinkingEffortMode as NonNullable<
                          AppSettings['thinkingEffortMode']
                        >)
                      : 'model-default',
                  customThinkingEffort:
                    typeof rawSettings.customThinkingEffort === 'string'
                      ? rawSettings.customThinkingEffort
                      : '',
                },
                preferences: normalizeStudioPreferences(rawPrefs, defaultPreferences),
                vaultStatus: 'ok',
                revision: typeof parsed.revision === 'number' ? parsed.revision : 1,
              },
              secrets: {
                apiKey: resolvedApiKey,
                cfAccessClientSecret: resolvedCfSecret,
              },
              secretsFromFallbackDefault,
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
          sessionSecrets.apiKey !== undefined
            ? sessionSecrets.apiKey
            : isUserScoped
              ? ''
              : defaults.secrets.apiKey,
        cfAccessClientSecret:
          sessionSecrets.cfAccessClientSecret !== undefined
            ? sessionSecrets.cfAccessClientSecret
            : isUserScoped
              ? ''
              : defaults.secrets.cfAccessClientSecret,
      },
      secretsFromFallbackDefault:
        sessionSecrets.apiKey === undefined &&
        sessionSecrets.cfAccessClientSecret === undefined &&
        (defaults.secrets.apiKey.length > 0 || defaults.secrets.cfAccessClientSecret.length > 0),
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
      activeCourseId: snapshot.activeCourseId,
      activeLectureId: snapshot.activeLectureId,
      // Explicitly omit apiKey and cfAccessClientSecret so BYOK secrets never enter localStorage.
      settings: {
        baseUrl: snapshot.endpoint.baseUrl,
        liveModel: snapshot.endpoint.liveModel,
        consolidatorModel: snapshot.endpoint.consolidatorModel,
        cfAccessClientId: snapshot.endpoint.cfAccessClientId,
        thinkingEffortMode: snapshot.endpoint.thinkingEffortMode ?? 'model-default',
        customThinkingEffort: snapshot.endpoint.customThinkingEffort ?? '',
        theme: snapshot.theme,
      },
      preferences: { ...snapshot.preferences },
      revision: snapshot.revision,
    };
    try {
      this.storage.setItem(this.getActiveStorageKey(), JSON.stringify(payload));
      if (!this.userScopeKey) {
        this.storage.removeItem(LEGACY_PC_NOTEBOOK_STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota errors in restricted/private browsers
    }
  }

  saveSecrets(secrets: NotebookStoredSecrets): void {
    writeSessionSecrets(
      this.secretStorage,
      secrets,
      this.getActiveSecretsKey(),
      this.userScopeKey === null,
    );
  }

  clearActiveSecrets(): void {
    if (!this.secretStorage) return;
    try {
      this.secretStorage.removeItem(this.getActiveSecretsKey());
    } catch {
      // Ignore restricted storage environments
    }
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
        thinkingEffortMode: defaults.thinkingEffortMode ?? 'model-default',
        customThinkingEffort: defaults.customThinkingEffort ?? '',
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

export async function savePcAudioBlob(lectureId: string, blob: Blob): Promise<void> {
  await replaceLectureAudioBlob(lectureId, blob);
}

export async function loadPcAudioBlob(lectureId: string): Promise<Blob | null> {
  return loadCombinedLectureAudioBlob(lectureId);
}

export async function deletePcAudioBlob(lectureId: string): Promise<void> {
  await deleteLectureAudio(lectureId);
}
