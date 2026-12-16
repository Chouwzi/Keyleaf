import {
  bindDefaultFetch,
  CloudSyncClient,
  CloudSyncError,
  CLOUD_SYNC_USER_MESSAGES,
  isBlockedMetadataHost,
  isLoopbackHost,
  stripTrailingChar,
  validateCloudBaseUrl,
  type CloudModelCatalog,
} from './pwa/cloudSyncClient';
import { DEFAULT_AI_MODEL, type AppSettings } from './types';

export const SERVICE_MODE_STORAGE_KEY = 'keyleaf:service_mode:v1';
export const CLOUD_BASE_URL_STORAGE_KEY = 'keyleaf:cloud_base_url:v1';

export type AiServiceMode = 'hosted' | 'personal';

export type CloudAuthTokenProvider = () => string | null | Promise<string | null>;

let inMemoryCloudAuthTokenProvider: CloudAuthTokenProvider | null = null;

/**
 * Registers an in-memory Keyleaf Server auth token provider (strictly volatile RAM; never persisted).
 */
export function setCloudAuthTokenProvider(provider: CloudAuthTokenProvider | null): void {
  inMemoryCloudAuthTokenProvider = provider;
}

export function getCloudAuthTokenProvider(): CloudAuthTokenProvider | null {
  return inMemoryCloudAuthTokenProvider;
}

export interface PersonalDiscoveredModel {
  id: string;
  displayName: string;
}

export interface ProbePersonalModelsResult {
  ok: boolean;
  models: PersonalDiscoveredModel[];
  error?: string;
}

const MAX_PERSONAL_MODELS_RESPONSE_BYTES = 512 * 1024; // 512 KiB
const DEFAULT_PERSONAL_PROBE_TIMEOUT_MS = 12_000;
// Single model ID, optionally namespaced as `provider/model`. `:` is allowed in the bare segment so
// Ollama-style tags (`llama3.2:latest`, `qwen2.5:7b`) survive discovery - the desktop shell's
// `validate_model_name` accepts `:` as well. Exactly one `/` is allowed (no multi-slash paths).
const PERSONAL_MODEL_ID_REGEX =
  /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/)?[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

function getDefaultStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Storage access blocked (private mode / sandbox)
  }
  return null;
}

/**
 * Loads an explicit runtime Keyleaf Server URL override saved in Settings.
 */
export function loadStoredCloudBaseUrl(storage?: Storage | null): string | null {
  const target = storage === undefined ? getDefaultStorage() : storage;
  if (!target) return null;
  try {
    const raw = target.getItem(CLOUD_BASE_URL_STORAGE_KEY);
    if (!raw || raw.trim().length === 0) return null;
    return validateCloudBaseUrl(raw);
  } catch {
    return null;
  }
}

/**
 * Persists or clears a runtime Keyleaf Server URL override in browser storage.
 */
export function saveStoredCloudBaseUrl(
  rawUrl: string | null,
  storage?: Storage | null,
): string | null {
  const target = storage === undefined ? getDefaultStorage() : storage;
  if (rawUrl === null || rawUrl.trim().length === 0) {
    try {
      target?.removeItem(CLOUD_BASE_URL_STORAGE_KEY);
    } catch {
      // Ignore restricted storage errors
    }
    return null;
  }
  const validated = validateCloudBaseUrl(rawUrl);
  try {
    target?.setItem(CLOUD_BASE_URL_STORAGE_KEY, validated);
  } catch {
    // Ignore storage quota / privacy errors
  }
  return validated;
}

function hasNativeBridgeHost(win: Window): boolean {
  const rec = win as unknown as Record<string, unknown>;
  if (typeof rec['__keyleafAndroidBridge'] === 'object' && rec['__keyleafAndroidBridge'] !== null) {
    return true;
  }
  if (typeof rec['AndroidBridge'] === 'object' && rec['AndroidBridge'] !== null) {
    return true;
  }
  const webkit = rec['webkit'] as { messageHandlers?: Record<string, unknown> } | undefined;
  if (webkit?.messageHandlers && typeof webkit.messageHandlers['keyleafHost'] === 'object') {
    return true;
  }
  if (typeof rec['__TAURI_INTERNALS__'] === 'object' && rec['__TAURI_INTERNALS__'] !== null) {
    return true;
  }
  return false;
}

/**
 * Returns the same-origin cloud candidate (`window.location.origin`) ONLY when running
 * in a browser hosted over `https:`, on a local loopback unified `/app/` Worker mount
 * (`http://127.0.0.1:<port>/app/`), or when `VITE_KEYLEAF_SAME_ORIGIN_CLOUD === 'true'`,
 * never in unit tests (`MODE === 'test'`) and never inside native Android/iOS/Desktop WebViews.
 */
export function getSameOriginCloudCandidate(
  targetWindow?: Window,
  options?: { allowInTestMode?: boolean },
): string | null {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  if (env?.MODE === 'test' && !options?.allowInTestMode) return null;
  const win = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win || !win.location || hasNativeBridgeHost(win)) return null;

  const isHttps = win.location.protocol === 'https:';
  const sameOriginOptIn = env?.VITE_KEYLEAF_SAME_ORIGIN_CLOUD === 'true';
  const pathname = win.location.pathname || '';
  const isLoopbackUnifiedApp =
    win.location.protocol === 'http:' &&
    isLoopbackHost(win.location.hostname || '') &&
    (pathname === '/app' || pathname.startsWith('/app/'));
  if (!isHttps && !sameOriginOptIn && !isLoopbackUnifiedApp) return null;

  const origin = win.location.origin;
  if (!origin || origin === 'null') return null;
  try {
    return validateCloudBaseUrl(origin);
  } catch {
    return null;
  }
}

/**
 * Quietly probes `GET <origin>/v1/health` to confirm a same-origin Cloudflare Worker
 * is serving Keyleaf Cloud Backbone before enabling same-origin hosted mode.
 */
export async function probeSameOriginCloudBaseUrl(options?: {
  targetWindow?: Window;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<string | null> {
  const candidate = getSameOriginCloudCandidate(options?.targetWindow);
  if (!candidate) return null;
  try {
    const client = new CloudSyncClient({
      baseUrl: candidate,
      fetchFn: options?.fetchFn,
    });
    const health = await client.checkHealth(options?.signal);
    if (health.ok && health.service === 'keyleaf-cloud-backbone') {
      return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolves and validates the hosted Keyleaf Server URL in priority order:
 * 1. Explicit programmatic `override` (tests / DI)
 * 2. Runtime Settings override (`keyleaf:cloud_base_url:v1`)
 * 3. Build-time `VITE_KEYLEAF_CLOUD_URL`
 * 4. Same-origin `https:` candidate (only when `allowSameOrigin` is true; excluded in tests)
 */
export function resolveHostedCloudBaseUrl(
  override?: string | null,
  options?: { storage?: Storage | null; allowSameOrigin?: boolean; targetWindow?: Window },
): string | null {
  if (override !== undefined) {
    if (typeof override !== 'string' || override.trim().length === 0) {
      return null;
    }
    try {
      return validateCloudBaseUrl(override);
    } catch {
      return null;
    }
  }

  const stored = loadStoredCloudBaseUrl(options?.storage);
  if (stored) return stored;

  const envUrl = (import.meta as { env?: Record<string, string | undefined> }).env
    ?.VITE_KEYLEAF_CLOUD_URL;
  if (typeof envUrl === 'string' && envUrl.trim().length > 0) {
    try {
      return validateCloudBaseUrl(envUrl);
    } catch {
      return null;
    }
  }

  if (options?.allowSameOrigin) {
    return getSameOriginCloudCandidate(options.targetWindow);
  }

  return null;
}

export function loadStoredServiceMode(storage?: Storage | null): AiServiceMode | null {
  const target = storage === undefined ? getDefaultStorage() : storage;
  if (!target) return null;
  try {
    const raw = target.getItem(SERVICE_MODE_STORAGE_KEY);
    if (!raw) return null;
    const trimmed = raw.trim();
    if (trimmed === 'hosted') return 'hosted';
    if (trimmed === 'personal' || trimmed === 'byok') return 'personal';
    const parsed = JSON.parse(trimmed) as { mode?: unknown };
    if (parsed && typeof parsed === 'object') {
      if (parsed.mode === 'hosted') return 'hosted';
      if (parsed.mode === 'personal' || parsed.mode === 'byok') return 'personal';
    }
  } catch {
    // Ignore malformed storage values
  }
  return null;
}

export function saveStoredServiceMode(mode: AiServiceMode, storage?: Storage | null): void {
  const target = storage === undefined ? getDefaultStorage() : storage;
  if (!target) return;
  try {
    target.setItem(SERVICE_MODE_STORAGE_KEY, JSON.stringify({ mode }));
  } catch {
    // Ignore storage quota / privacy errors
  }
}

export interface ResolveServiceModeOptions {
  cloudSyncAvailable: boolean;
  storedMode?: AiServiceMode | null;
  hasPersonalCredentials?: boolean;
  hasCloudAuth?: boolean;
  storage?: Storage | null;
}

/**
 * Resolves the active service mode without mutating saved BYOK credentials:
 * - When `cloudSyncAvailable === false`, always resolves to `'personal'` for 100% offline/test compatibility.
 * - When `cloudSyncAvailable === true`, honors an explicit stored preference first, preserves `'personal'`
 *   for existing users who already configured personal credentials or when no cloud auth session is wired,
 *   and defaults authenticated fresh users to `'hosted'`.
 */
export function resolveEffectiveServiceMode(options: ResolveServiceModeOptions): AiServiceMode {
  if (!options.cloudSyncAvailable) {
    return 'personal';
  }
  const stored =
    options.storedMode !== undefined
      ? options.storedMode
      : loadStoredServiceMode(options.storage);
  if (stored === 'hosted' || stored === 'personal') {
    return stored;
  }
  if (options.hasPersonalCredentials) {
    return 'personal';
  }
  if (options.hasCloudAuth === false) {
    return 'personal';
  }
  return 'hosted';
}

export interface FetchHostedModelCatalogOptions {
  baseUrl?: string | null;
  getAuthToken?: () => string | null | Promise<string | null>;
  useCookieAuth?: boolean;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

export async function fetchHostedModelCatalog(
  options: FetchHostedModelCatalogOptions = {},
): Promise<CloudModelCatalog> {
  const resolvedBaseUrl = resolveHostedCloudBaseUrl(options.baseUrl);
  if (!resolvedBaseUrl) {
    throw new CloudSyncError({
      status: 400,
      hostErrorCode: 'VALIDATION_ERROR',
      reason: 'INVALID_SERVER_ADDRESS',
      userMessage: CLOUD_SYNC_USER_MESSAGES.INVALID_SERVER_ADDRESS,
    });
  }
  const client = new CloudSyncClient({
    baseUrl: resolvedBaseUrl,
    getAuthToken: options.getAuthToken,
    useCookieAuth: options.useCookieAuth,
    fetchFn: options.fetchFn,
  });
  return client.listServerModels(options.signal);
}

/**
 * Normalizes a user-provided personal AI server address into its `GET .../models` URL.
 */
export function normalizePersonalModelsUrl(rawBaseUrl: string): string | null {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed || trimmed.length > 1024 || trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;

  const lowerHost = parsed.hostname.toLowerCase();
  const normalizedHost = stripTrailingChar(lowerHost, 0x2e);
  if (!normalizedHost || isBlockedMetadataHost(normalizedHost)) return null;
  if (normalizedHost !== lowerHost) {
    parsed.hostname = normalizedHost;
  }
  if (normalizedHost === 'generativelanguage.googleapis.com' && parsed.protocol !== 'https:') {
    return null;
  }

  const cleanPath = stripTrailingChar(parsed.pathname, 0x2f);
  if (cleanPath.endsWith('/models')) {
    parsed.pathname = cleanPath;
  } else if (cleanPath.endsWith('/chat/completions')) {
    parsed.pathname = `${cleanPath.slice(0, -'/chat/completions'.length)}/models`;
  } else if (
    normalizedHost === 'generativelanguage.googleapis.com' &&
    (cleanPath === '' || /^\/v\d+(?:beta\d*|alpha\d*)?$/i.test(cleanPath))
  ) {
    parsed.pathname = '/v1beta/openai/models';
  } else if (/\/v\d+(?:beta\d*|alpha\d*)?(?:\/openai)?$/i.test(cleanPath)) {
    parsed.pathname = `${cleanPath}/models`;
  } else {
    parsed.pathname = `${cleanPath}/v1/models`;
  }
  return parsed.toString();
}

function parsePersonalModelsPayload(raw: unknown): PersonalDiscoveredModel[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return [];
  }
  const obj = raw as Record<string, unknown>;
  const candidates: unknown[] = Array.isArray(obj['models'])
    ? obj['models']
    : Array.isArray(obj['data'])
      ? obj['data']
      : [];

  const seen = new Set<string>();
  const discovered: PersonalDiscoveredModel[] = [];

  for (const item of candidates) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec['enabled'] === false) continue;

    let rawId = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
    if (!rawId && typeof rec['name'] === 'string') {
      rawId = rec['name'].trim();
    }
    rawId = rawId.replace(/^models\//, '');
    if (
      !rawId ||
      rawId.length > 120 ||
      rawId.includes('..') ||
      !PERSONAL_MODEL_ID_REGEX.test(rawId) ||
      seen.has(rawId)
    ) {
      continue;
    }
    seen.add(rawId);
    const rawDisplayName =
      typeof rec['displayName'] === 'string' && rec['displayName'].trim().length > 0
        ? rec['displayName']
        : rec['display_name'];
    const displayName =
      typeof rawDisplayName === 'string' && rawDisplayName.trim().length > 0
        ? rawDisplayName.trim()
        : rawId;
    discovered.push({ id: rawId, displayName });
  }

  discovered.sort((a, b) => {
    if (a.id === DEFAULT_AI_MODEL && b.id !== DEFAULT_AI_MODEL) return -1;
    if (b.id === DEFAULT_AI_MODEL && a.id !== DEFAULT_AI_MODEL) return 1;
    return a.id.localeCompare(b.id);
  });

  return discovered;
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string | null> {
  const lenHeader = response.headers.get('content-length');
  if (lenHeader !== null && /^\d+$/.test(lenHeader.trim())) {
    const declared = Number.parseInt(lenHeader.trim(), 10);
    if (Number.isSafeInteger(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) return null;
    return new TextDecoder('utf-8').decode(buf);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(combined);
}

export interface ProbePersonalModelsOptions {
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Optionally probes `GET .../models` on a user's Personal Service server (OpenAI `{ data }` or
 * Keyleaf `{ models }` payloads). Never throws or blocks saving on CORS/404/network failure.
 */
export async function probePersonalServerModels(
  settings: Pick<AppSettings, 'baseUrl' | 'apiKey' | 'cfAccessClientId' | 'cfAccessClientSecret'>,
  options: ProbePersonalModelsOptions = {},
): Promise<ProbePersonalModelsResult> {
  const modelsUrl = normalizePersonalModelsUrl(settings.baseUrl);
  if (!modelsUrl) {
    return {
      ok: false,
      models: [],
      error: 'Enter a valid server address.',
    };
  }

  const fetchImpl = bindDefaultFetch(options.fetchFn);
  const parsedModelsUrl = new URL(modelsUrl);
  const canSendCredentials =
    parsedModelsUrl.protocol === 'https:' || isLoopbackHost(parsedModelsUrl.hostname);

  const headers = new Headers({ Accept: 'application/json' });
  if (canSendCredentials) {
    const apiKey = settings.apiKey.trim();
    if (apiKey.length > 0 && /^[\x21-\x7e]+$/.test(apiKey)) {
      headers.set('Authorization', `Bearer ${apiKey}`);
    }
    const cfId = settings.cfAccessClientId.trim();
    if (cfId.length > 0 && /^[\x21-\x7e]+$/.test(cfId)) {
      headers.set('CF-Access-Client-Id', cfId);
    }
    const cfSecret = settings.cfAccessClientSecret.trim();
    if (cfSecret.length > 0 && /^[\x21-\x7e]+$/.test(cfSecret)) {
      headers.set('CF-Access-Client-Secret', cfSecret);
    }
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_PERSONAL_PROBE_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      return {
        ok: false,
        models: [],
        error: 'Could not load mode list. Enter a mode name directly.',
      };
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const response = await fetchImpl(modelsUrl, {
      method: 'GET',
      headers,
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        models: [],
        error: 'Could not load mode list. Enter a mode name directly.',
      };
    }
    const text = await readLimitedText(response, MAX_PERSONAL_MODELS_RESPONSE_BYTES);
    if (!text) {
      return {
        ok: false,
        models: [],
        error: 'Could not load mode list. Enter a mode name directly.',
      };
    }
    const parsed = JSON.parse(text) as unknown;
    const models = parsePersonalModelsPayload(parsed);
    if (models.length === 0) {
      return {
        ok: false,
        models: [],
        error: 'Could not load mode list. Enter a mode name directly.',
      };
    }
    return { ok: true, models };
  } catch {
    return {
      ok: false,
      models: [],
      error: 'Could not load mode list. Enter a mode name directly.',
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
