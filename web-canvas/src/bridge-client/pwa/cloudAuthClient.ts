import {
  bindDefaultFetch,
  CLOUD_SYNC_USER_MESSAGES,
  validateCloudBaseUrl,
} from './cloudSyncClient';
import { setCloudAuthTokenProvider } from '../aiServiceConfig';

export const CLOUD_SESSION_STORAGE_KEY = 'keyleaf:cloud_session:v1';

export type OAuthProviderId = 'google' | 'facebook' | 'github';

export const OAUTH_PROVIDER_IDS: readonly OAuthProviderId[] = ['google', 'facebook', 'github'];

export interface CloudAuthProviderInfo {
  enabled: boolean;
  displayName: string;
}

export interface CloudAuthProvidersResponse {
  emailPassword: boolean;
  registrationEnabled: boolean;
  providers: Record<OAuthProviderId, CloudAuthProviderInfo>;
}

export interface CloudAuthUser {
  id: string;
  email: string;
  displayName: string;
  role: string;
  status: string;
  accessMode?: 'hosted' | 'byok' | 'hybrid';
}

export interface CloudAuthSessionResponse {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  tokenType: 'Bearer';
  user: CloudAuthUser;
}

export interface CloudAuthMeResponse {
  userId: string;
  email: string;
  displayName: string;
  role: string;
  status: string;
  accessMode?: 'hosted' | 'byok' | 'hybrid';
  quotas?: {
    monthlyRequestLimit: number;
    monthlyTokenLimit: number;
    r2StorageLimitBytes: number;
  };
  usage?: {
    monthlyRequestsUsed: number;
    monthlyTokensUsed: number;
    r2StorageUsedBytes: number;
  };
}

export interface CloudAuthStateSnapshot {
  baseUrl: string | null;
  authenticated: boolean;
  user: CloudAuthUser | null;
  provider: 'email' | OAuthProviderId | null;
  expiresAt: number | null;
}

export type CloudAuthErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'INVALID_REQUEST'
  | 'EMAIL_ALREADY_EXISTS'
  | 'REGISTRATION_DISABLED'
  | 'AUTH_REQUIRED'
  | 'USER_SUSPENDED'
  | 'FORBIDDEN'
  | 'RATE_LIMITED'
  | 'PROVIDER_NOT_CONFIGURED'
  | 'OAUTH_CANCELLED'
  | 'OAUTH_FAILED'
  | 'ADMIN_OAUTH_BLOCKED'
  | 'EMAIL_REQUIRED'
  | 'ACCOUNT_EXISTS'
  | 'NETWORK_UNAVAILABLE'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_ERROR';

export const CLOUD_AUTH_USER_MESSAGES: Record<CloudAuthErrorCode, string> = {
  INVALID_CREDENTIALS: 'Email or password is not correct. Please try again.',
  INVALID_REQUEST: 'Check your email and password and try again.',
  EMAIL_ALREADY_EXISTS: 'An account with this email already exists. Try signing in instead.',
  REGISTRATION_DISABLED: 'New account creation is currently paused on this server.',
  AUTH_REQUIRED: 'Your sign-in session ended. Please sign in again.',
  USER_SUSPENDED: CLOUD_SYNC_USER_MESSAGES.USER_SUSPENDED,
  FORBIDDEN: 'This action is not allowed for your account.',
  RATE_LIMITED: CLOUD_SYNC_USER_MESSAGES.RATE_LIMITED,
  PROVIDER_NOT_CONFIGURED: 'This sign-in option is not enabled on this server yet.',
  OAUTH_CANCELLED: 'Sign-in was cancelled.',
  OAUTH_FAILED: 'Could not complete sign-in. Please try again.',
  ADMIN_OAUTH_BLOCKED: 'Administrator accounts must sign in with email and password.',
  EMAIL_REQUIRED: 'Your account did not share an email address. Try email and password instead.',
  ACCOUNT_EXISTS: 'An account with this email already exists. Sign in with email and password.',
  NETWORK_UNAVAILABLE: CLOUD_SYNC_USER_MESSAGES.NETWORK_UNAVAILABLE,
  SERVICE_UNAVAILABLE: CLOUD_SYNC_USER_MESSAGES.SERVICE_UNAVAILABLE,
  INTERNAL_ERROR: CLOUD_SYNC_USER_MESSAGES.INTERNAL_ERROR,
};

export class CloudAuthError extends Error {
  readonly status: number;
  readonly code: CloudAuthErrorCode;
  readonly userMessage: string;

  constructor(status: number, code: CloudAuthErrorCode, userMessage?: string) {
    const resolved = userMessage || CLOUD_AUTH_USER_MESSAGES[code] || CLOUD_AUTH_USER_MESSAGES.INTERNAL_ERROR;
    super(resolved);
    this.name = 'CloudAuthError';
    this.status = status;
    this.code = code;
    this.userMessage = resolved;
  }
}

const MAX_AUTH_RESPONSE_BYTES = 64 * 1024;
const REFRESH_SKEW_MS = 60_000;
const PROACTIVE_REFRESH_LEAD_MS = 90_000;

export const DEFAULT_AUTH_PROVIDERS_FALLBACK: CloudAuthProvidersResponse = {
  emailPassword: true,
  registrationEnabled: true,
  providers: {
    google: { enabled: false, displayName: 'Google' },
    facebook: { enabled: false, displayName: 'Facebook' },
    github: { enabled: false, displayName: 'GitHub' },
  },
};

export function isValidOAuthProvider(value: string): value is OAuthProviderId {
  return value === 'google' || value === 'facebook' || value === 'github';
}

export function mapOAuthErrorToUserMessage(rawCode: string): string {
  const normalized = rawCode.trim().toLowerCase();
  switch (normalized) {
    case 'provider_not_configured':
      return CLOUD_AUTH_USER_MESSAGES.PROVIDER_NOT_CONFIGURED;
    case 'access_denied':
    case 'cancelled':
    case 'canceled':
    case 'oauth_cancelled':
      return CLOUD_AUTH_USER_MESSAGES.OAUTH_CANCELLED;
    case 'admin_oauth_blocked':
      return CLOUD_AUTH_USER_MESSAGES.ADMIN_OAUTH_BLOCKED;
    case 'email_required':
      return CLOUD_AUTH_USER_MESSAGES.EMAIL_REQUIRED;
    case 'account_exists':
      return CLOUD_AUTH_USER_MESSAGES.ACCOUNT_EXISTS;
    case 'user_suspended':
      return CLOUD_AUTH_USER_MESSAGES.USER_SUSPENDED;
    case 'registration_disabled':
    case 'forbidden':
      return CLOUD_AUTH_USER_MESSAGES.REGISTRATION_DISABLED;
    default:
      return CLOUD_AUTH_USER_MESSAGES.OAUTH_FAILED;
  }
}

export interface OAuthCallbackExtraction {
  code: string | null;
  error: string | null;
  provider: OAuthProviderId | null;
}

/**
 * Extracts `oauth_code` / `oauth_error` (and optional `oauth_provider`) from the current
 * window URL query or hash and IMMEDIATELY scrubs them via `history.replaceState` so
 * one-time codes never remain in browser history or leak via Referrer headers.
 */
export function extractAndScrubOAuthCallback(targetWindow?: Window): OAuthCallbackExtraction {
  const win = targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win || !win.location) {
    return { code: null, error: null, provider: null };
  }

  let code: string | null = null;
  let error: string | null = null;
  let provider: OAuthProviderId | null = null;
  let mutatedSearch = false;
  let mutatedHash = false;

  try {
    const searchParams = new URLSearchParams(win.location.search);
    const searchCode = searchParams.get('oauth_code')?.trim() ?? '';
    const searchError = searchParams.get('oauth_error')?.trim() ?? '';
    const searchProvider = searchParams.get('oauth_provider')?.trim().toLowerCase() ?? '';
    if (searchCode) {
      code = searchCode;
      searchParams.delete('oauth_code');
      mutatedSearch = true;
    }
    if (searchError) {
      error = searchError;
      searchParams.delete('oauth_error');
      mutatedSearch = true;
    }
    if (searchProvider && isValidOAuthProvider(searchProvider)) {
      provider = searchProvider;
    }
    if (searchParams.has('oauth_provider')) {
      searchParams.delete('oauth_provider');
      mutatedSearch = true;
    }

    let nextHash = win.location.hash;
    if (nextHash && (nextHash.includes('oauth_code=') || nextHash.includes('oauth_error='))) {
      const rawHash = nextHash.startsWith('#') ? nextHash.slice(1) : nextHash;
      const hashParams = new URLSearchParams(rawHash);
      const hashCode = hashParams.get('oauth_code')?.trim() ?? '';
      const hashError = hashParams.get('oauth_error')?.trim() ?? '';
      const hashProvider = hashParams.get('oauth_provider')?.trim().toLowerCase() ?? '';
      if (!code && hashCode) code = hashCode;
      if (!error && hashError) error = hashError;
      if (!provider && hashProvider && isValidOAuthProvider(hashProvider)) {
        provider = hashProvider;
      }
      hashParams.delete('oauth_code');
      hashParams.delete('oauth_error');
      hashParams.delete('oauth_provider');
      const remaining = hashParams.toString();
      nextHash = remaining ? `#${remaining}` : '';
      mutatedHash = true;
    }

    if ((mutatedSearch || mutatedHash) && typeof win.history?.replaceState === 'function') {
      const nextSearch = searchParams.toString();
      const cleanUrl = `${win.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${nextHash}`;
      win.history.replaceState(win.history.state, '', cleanUrl);
    }
  } catch {
    // Ignore restricted history/location environments
  }

  return { code, error, provider };
}

async function readBoundedAuthJson(response: Response): Promise<Record<string, unknown> | null> {
  const lenHeader = response.headers.get('content-length');
  if (lenHeader !== null && /^\d+$/.test(lenHeader.trim())) {
    const declared = Number.parseInt(lenHeader.trim(), 10);
    if (Number.isSafeInteger(declared) && declared > MAX_AUTH_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new CloudAuthError(response.status, 'INTERNAL_ERROR');
    }
  }
  const buf = new Uint8Array(await response.arrayBuffer());
  if (buf.byteLength === 0) return null;
  if (buf.byteLength > MAX_AUTH_RESPONSE_BYTES) {
    throw new CloudAuthError(response.status, 'INTERNAL_ERROR');
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON error body
  }
  return null;
}

function mapAuthHttpError(status: number, body: Record<string, unknown> | null): CloudAuthError {
  const errObj =
    body?.['error'] && typeof body['error'] === 'object' && !Array.isArray(body['error'])
      ? (body['error'] as Record<string, unknown>)
      : null;
  const rawCode = String(
    errObj?.['code'] ??
      body?.['code'] ??
      (typeof body?.['error'] === 'string' ? body['error'] : ''),
  )
    .trim()
    .toUpperCase();

  switch (rawCode) {
    case 'INVALID_CREDENTIALS':
      return new CloudAuthError(status, 'INVALID_CREDENTIALS');
    case 'EMAIL_ALREADY_EXISTS':
    case 'CONFLICT':
    case 'USER_ALREADY_EXISTS':
      return new CloudAuthError(status, 'EMAIL_ALREADY_EXISTS');
    case 'USER_SUSPENDED':
      return new CloudAuthError(status, 'USER_SUSPENDED');
    case 'RATE_LIMITED':
      return new CloudAuthError(status, 'RATE_LIMITED');
    case 'PROVIDER_NOT_CONFIGURED':
      return new CloudAuthError(status, 'PROVIDER_NOT_CONFIGURED');
    case 'AUTH_REQUIRED':
      return new CloudAuthError(status, 'AUTH_REQUIRED');
    case 'FORBIDDEN':
      return new CloudAuthError(
        status,
        status === 403 ? 'FORBIDDEN' : 'INVALID_REQUEST',
      );
    case 'SERVICE_UNAVAILABLE':
    case 'SERVICE_MAINTENANCE':
      return new CloudAuthError(status, 'SERVICE_UNAVAILABLE');
    default:
      break;
  }

  if (status === 400) return new CloudAuthError(status, 'INVALID_REQUEST');
  if (status === 401) return new CloudAuthError(status, 'AUTH_REQUIRED');
  if (status === 403) return new CloudAuthError(status, 'FORBIDDEN');
  if (status === 409) return new CloudAuthError(status, 'EMAIL_ALREADY_EXISTS');
  if (status === 429) return new CloudAuthError(status, 'RATE_LIMITED');
  if (status === 502 || status === 503 || status === 504) {
    return new CloudAuthError(status, 'SERVICE_UNAVAILABLE');
  }
  return new CloudAuthError(status, 'INTERNAL_ERROR');
}

function parseAuthUser(raw: unknown): CloudAuthUser | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
  const email = typeof rec['email'] === 'string' ? rec['email'].trim() : '';
  if (!id || !email) return null;
  const displayName =
    typeof rec['displayName'] === 'string' && rec['displayName'].trim().length > 0
      ? rec['displayName'].trim()
      : email.split('@')[0] || 'Learner';
  const role = typeof rec['role'] === 'string' && rec['role'].trim() ? rec['role'].trim() : 'user';
  const status =
    typeof rec['status'] === 'string' && rec['status'].trim() ? rec['status'].trim() : 'active';
  const rawAccessMode = rec['accessMode'];
  const accessMode =
    rawAccessMode === 'hosted' || rawAccessMode === 'byok' || rawAccessMode === 'hybrid'
      ? rawAccessMode
      : undefined;
  return {
    id,
    email,
    displayName,
    role,
    status,
    ...(accessMode ? { accessMode } : {}),
  };
}

function parseSessionPayload(
  body: Record<string, unknown> | null,
  status: number,
  clock: () => number,
): CloudAuthSessionResponse {
  if (!body) throw new CloudAuthError(status, 'INTERNAL_ERROR');
  const accessToken = typeof body['accessToken'] === 'string' ? body['accessToken'].trim() : '';
  const refreshToken = typeof body['refreshToken'] === 'string' ? body['refreshToken'].trim() : '';
  const user = parseAuthUser(body['user']);
  if (!accessToken || !refreshToken || !user) {
    throw new CloudAuthError(status, 'INTERNAL_ERROR');
  }
  const rawExpires = body['expiresAt'];
  const expiresAt =
    typeof rawExpires === 'number' && Number.isFinite(rawExpires) && rawExpires > 0
      ? Math.trunc(rawExpires)
      : clock() + 3_600_000;
  return {
    accessToken,
    refreshToken,
    expiresAt,
    tokenType: 'Bearer',
    user,
  };
}

function parseProvidersPayload(body: Record<string, unknown> | null): CloudAuthProvidersResponse {
  if (!body) return { ...DEFAULT_AUTH_PROVIDERS_FALLBACK };
  const providersObj =
    body['providers'] && typeof body['providers'] === 'object' && !Array.isArray(body['providers'])
      ? (body['providers'] as Record<string, unknown>)
      : body;

  const readProvider = (
    key: OAuthProviderId,
    defaultDisplayName: string,
  ): CloudAuthProviderInfo => {
    const entry = providersObj[key];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      return {
        enabled: rec['enabled'] === true,
        displayName:
          typeof rec['displayName'] === 'string' && rec['displayName'].trim()
            ? rec['displayName'].trim()
            : defaultDisplayName,
      };
    }
    return { enabled: false, displayName: defaultDisplayName };
  };

  return {
    emailPassword: body['emailPassword'] !== false,
    registrationEnabled: body['registrationEnabled'] !== false,
    providers: {
      google: readProvider('google', 'Google'),
      facebook: readProvider('facebook', 'Facebook'),
      github: readProvider('github', 'GitHub'),
    },
  };
}

export interface CloudAuthClientOptions {
  baseUrl: string;
  fetchFn?: typeof fetch;
  clock?: () => number;
}

/**
 * Pure Web-Standard HTTP client for Keyleaf's `/v1/auth/*` endpoints:
 * - `GET /v1/auth/providers`
 * - `POST /v1/auth/register`, `POST /v1/auth/login`, `POST /v1/auth/refresh`, `POST /v1/auth/logout`
 * - `GET /v1/auth/me`
 * - `GET /v1/auth/oauth/:provider/start` & `POST /v1/auth/oauth/exchange`
 */
export class CloudAuthClient {
  readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly clock: () => number;

  constructor(options: CloudAuthClientOptions) {
    this.baseUrl = validateCloudBaseUrl(options.baseUrl);
    this.fetchFn = bindDefaultFetch(options.fetchFn);
    this.clock = options.clock ?? (() => Date.now());
  }

  async getAuthProviders(signal?: AbortSignal): Promise<CloudAuthProvidersResponse> {
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/v1/auth/providers`, {
        method: 'GET',
        headers: new Headers({ Accept: 'application/json' }),
        cache: 'no-store',
        redirect: 'error',
        credentials: 'omit',
        signal,
      });
    } catch {
      throw new CloudAuthError(0, 'NETWORK_UNAVAILABLE');
    }

    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return {
        emailPassword: true,
        registrationEnabled: true,
        providers: {
          google: { enabled: false, displayName: 'Google' },
          facebook: { enabled: false, displayName: 'Facebook' },
          github: { enabled: false, displayName: 'GitHub' },
        },
      };
    }

    const body = await readBoundedAuthJson(response);
    if (!response.ok) {
      throw mapAuthHttpError(response.status, body);
    }
    return parseProvidersPayload(body);
  }

  async register(
    input: { email: string; password: string; displayName?: string },
    signal?: AbortSignal,
  ): Promise<CloudAuthSessionResponse> {
    const body = await this.requestJson(
      '/v1/auth/register',
      {
        method: 'POST',
        body: {
          email: input.email.trim(),
          password: input.password,
          ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
        },
        signal,
      },
      'registration',
    );
    return parseSessionPayload(body, 201, this.clock);
  }

  async login(
    input: { email: string; password: string },
    signal?: AbortSignal,
  ): Promise<CloudAuthSessionResponse> {
    const body = await this.requestJson('/v1/auth/login', {
      method: 'POST',
      body: {
        email: input.email.trim(),
        password: input.password,
      },
      signal,
    });
    return parseSessionPayload(body, 200, this.clock);
  }

  async refresh(refreshToken: string, signal?: AbortSignal): Promise<CloudAuthSessionResponse> {
    const trimmed = refreshToken.trim();
    if (!trimmed) throw new CloudAuthError(401, 'AUTH_REQUIRED');
    const body = await this.requestJson('/v1/auth/refresh', {
      method: 'POST',
      body: { refreshToken: trimmed },
      signal,
    });
    return parseSessionPayload(body, 200, this.clock);
  }

  async logout(
    input: { refreshToken?: string | null; accessToken?: string | null; allSessions?: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    const headers: Record<string, string> = {};
    const trimmedRefresh = input.refreshToken?.trim() ?? '';
    const trimmedAccess = input.accessToken?.trim() ?? '';
    if (!trimmedRefresh && trimmedAccess) {
      headers['Authorization'] = `Bearer ${trimmedAccess}`;
    }
    await this.requestJson('/v1/auth/logout', {
      method: 'POST',
      headers,
      body: {
        ...(trimmedRefresh ? { refreshToken: trimmedRefresh } : {}),
        ...(input.allSessions ? { allSessions: true } : {}),
      },
      signal,
    });
  }

  async getMe(accessToken: string, signal?: AbortSignal): Promise<CloudAuthMeResponse> {
    const trimmed = accessToken.trim();
    if (!trimmed) throw new CloudAuthError(401, 'AUTH_REQUIRED');
    const body = await this.requestJson('/v1/auth/me', {
      method: 'GET',
      headers: { Authorization: `Bearer ${trimmed}` },
      signal,
    });
    if (!body || typeof body['userId'] !== 'string' || typeof body['email'] !== 'string') {
      throw new CloudAuthError(502, 'INTERNAL_ERROR');
    }
    return body as unknown as CloudAuthMeResponse;
  }

  buildOAuthStartUrl(provider: OAuthProviderId, returnTo: string): string {
    if (!isValidOAuthProvider(provider)) {
      throw new CloudAuthError(400, 'INVALID_REQUEST');
    }
    let parsedReturn: URL;
    try {
      parsedReturn = new URL(returnTo);
    } catch {
      throw new CloudAuthError(400, 'INVALID_REQUEST');
    }
    if (
      (parsedReturn.protocol !== 'https:' && parsedReturn.protocol !== 'http:') ||
      parsedReturn.username !== '' ||
      parsedReturn.password !== ''
    ) {
      throw new CloudAuthError(400, 'INVALID_REQUEST');
    }
    const cleanReturn = `${parsedReturn.origin}${parsedReturn.pathname}`;
    return `${this.baseUrl}/v1/auth/oauth/${provider}/start?return_to=${encodeURIComponent(cleanReturn)}`;
  }

  async exchangeOAuthCode(code: string, signal?: AbortSignal): Promise<CloudAuthSessionResponse> {
    const trimmed = code.trim();
    if (!trimmed || trimmed.length > 512) {
      throw new CloudAuthError(400, 'OAUTH_FAILED');
    }
    const body = await this.requestJson('/v1/auth/oauth/exchange', {
      method: 'POST',
      body: { code: trimmed },
      signal,
    });
    return parseSessionPayload(body, 200, this.clock);
  }

  private async requestJson(
    path: string,
    init: {
      method: 'GET' | 'POST';
      headers?: Record<string, string>;
      body?: unknown;
      signal?: AbortSignal;
    },
    context?: 'registration',
  ): Promise<Record<string, unknown> | null> {
    const headers = new Headers({
      Accept: 'application/json',
      ...init.headers,
    });
    let encodedBody: string | undefined;
    if (init.body !== undefined) {
      headers.set('Content-Type', 'application/json');
      encodedBody = JSON.stringify(init.body);
    }

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: init.method,
        headers,
        body: encodedBody,
        cache: 'no-store',
        redirect: 'error',
        credentials: 'omit',
        signal: init.signal,
      });
    } catch {
      throw new CloudAuthError(0, 'NETWORK_UNAVAILABLE');
    }

    const parsed = await readBoundedAuthJson(response);
    if (!response.ok) {
      const mapped = mapAuthHttpError(response.status, parsed);
      if (context === 'registration' && response.status === 403 && mapped.code === 'FORBIDDEN') {
        throw new CloudAuthError(403, 'REGISTRATION_DISABLED');
      }
      throw mapped;
    }
    return parsed;
  }
}

interface StoredCloudSessionRecord {
  baseUrl: string;
  refreshToken: string;
  expiresAt: number;
  user: CloudAuthUser;
  provider: 'email' | OAuthProviderId;
}

function getDefaultSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // Restricted storage environment
  }
  return null;
}

export interface CloudSessionManagerOptions {
  baseUrl: string | null;
  sessionStorage?: Storage | null;
  fetchFn?: typeof fetch;
  clock?: () => number;
  registerGlobalTokenProvider?: boolean;
  onSessionExpired?: (message: string) => void;
}

/**
 * Manages the active browser Keyleaf Server auth session:
 * - Holds `accessToken` strictly in RAM (never written to browser storage)
 * - Persists `refreshToken` + non-secret `{ user, expiresAt, provider, baseUrl }` in `sessionStorage`
 * - Wires `setCloudAuthTokenProvider(...)` automatically so Hosted NoteSynthesis & Op-Log Sync work seamlessly
 * - Deduplicates concurrent refresh calls and proactively rotates before expiry
 * - Wipes active tokens whenever `baseUrl` changes to prevent cross-server credential leakage
 */
export class CloudSessionManager {
  private baseUrl: string | null = null;
  private client: CloudAuthClient | null = null;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private expiresAt: number | null = null;
  private user: CloudAuthUser | null = null;
  private provider: 'email' | OAuthProviderId | null = null;
  private refreshInFlight: Promise<string | null> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionEpoch = 0;

  private readonly storage: Storage | null;
  private readonly fetchFn?: typeof fetch;
  private readonly clock: () => number;
  private readonly registerGlobalTokenProvider: boolean;
  private readonly onSessionExpired?: (message: string) => void;
  private readonly listeners = new Set<() => void>();

  constructor(options: CloudSessionManagerOptions) {
    this.storage =
      options.sessionStorage === undefined ? getDefaultSessionStorage() : options.sessionStorage;
    this.fetchFn = options.fetchFn;
    this.clock = options.clock ?? (() => Date.now());
    this.registerGlobalTokenProvider = options.registerGlobalTokenProvider ?? true;
    this.onSessionExpired = options.onSessionExpired;
    this.applyBaseUrl(options.baseUrl, false);
    this.loadStoredSessionMetadata();
  }

  getSnapshot(): CloudAuthStateSnapshot {
    return {
      baseUrl: this.baseUrl,
      authenticated: Boolean(this.user && (this.accessToken || this.refreshToken)),
      user: this.user,
      provider: this.provider,
      expiresAt: this.expiresAt,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getBaseUrl(): string | null {
    return this.baseUrl;
  }

  setBaseUrl(nextBaseUrl: string | null): void {
    const normalized = this.normalizeBaseUrl(nextBaseUrl);
    if (normalized === this.baseUrl) return;
    // Security invariant: changing away from an already-bound server immediately wipes
    // persisted tokens; binding initially from null -> detected origin preserves same-origin
    // sessionStorage so loadStoredSessionMetadata() can restore only matching-origin sessions.
    const clearStorage = this.baseUrl !== null;
    this.clearLocalState(clearStorage);
    this.applyBaseUrl(normalized, true);
    this.loadStoredSessionMetadata();
    this.emitChange();
  }

  async getProviders(signal?: AbortSignal): Promise<CloudAuthProvidersResponse> {
    if (!this.client) {
      return {
        emailPassword: false,
        registrationEnabled: false,
        providers: {
          google: { enabled: false, displayName: 'Google' },
          facebook: { enabled: false, displayName: 'Facebook' },
          github: { enabled: false, displayName: 'GitHub' },
        },
      };
    }
    return this.client.getAuthProviders(signal);
  }

  async signInWithPassword(
    email: string,
    password: string,
    signal?: AbortSignal,
  ): Promise<CloudAuthSessionResponse> {
    const client = this.requireClient();
    const res = await client.login({ email, password }, signal);
    this.commitSession(res, 'email');
    return res;
  }

  async registerWithPassword(
    input: { email: string; password: string; displayName?: string },
    signal?: AbortSignal,
  ): Promise<CloudAuthSessionResponse> {
    const client = this.requireClient();
    const res = await client.register(input, signal);
    this.commitSession(res, 'email');
    return res;
  }

  buildOAuthStartUrl(provider: OAuthProviderId, returnTo: string): string {
    return this.requireClient().buildOAuthStartUrl(provider, returnTo);
  }

  async completeOAuthCodeExchange(
    code: string,
    provider?: OAuthProviderId | null,
    signal?: AbortSignal,
  ): Promise<CloudAuthSessionResponse> {
    const client = this.requireClient();
    const res = await client.exchangeOAuthCode(code, signal);
    this.commitSession(res, provider ?? 'google');
    return res;
  }

  /**
   * Returns `true` when a persisted same-origin refresh token is queued for boot hydration.
   */
  hasStoredRefreshSession(): boolean {
    return Boolean(this.refreshToken && this.user);
  }

  /**
   * Called when an authenticated API request receives `401 AUTH_REQUIRED`.
   * Attempts one forced refresh; if refresh fails or no refresh token exists, clears the
   * session immediately and notifies `onSessionExpired` so the UI re-locks to sign-in.
   */
  async handleUnauthorized(): Promise<boolean> {
    if (!this.client) return false;
    this.accessToken = null;
    if (this.refreshToken) {
      const token = await this.refreshAccessToken();
      if (token) return true;
      // refreshAccessToken clears state & invokes onSessionExpired on 401/AUTH_REQUIRED.
      if (this.user || this.refreshToken) {
        this.clearLocalState(true);
        this.emitChange();
        this.onSessionExpired?.(CLOUD_AUTH_USER_MESSAGES.AUTH_REQUIRED);
      }
      return false;
    }
    this.clearLocalState(true);
    this.emitChange();
    this.onSessionExpired?.(CLOUD_AUTH_USER_MESSAGES.AUTH_REQUIRED);
    return false;
  }

  /**
   * Restores an active RAM `accessToken` from a stored `sessionStorage` `refreshToken` on boot.
   * Returns `true` if a live session is active after hydration.
   */
  async restoreSession(signal?: AbortSignal): Promise<boolean> {
    if (!this.client) return false;
    if (this.accessToken && this.expiresAt && this.expiresAt - this.clock() > REFRESH_SKEW_MS) {
      this.syncGlobalTokenProvider();
      return true;
    }
    if (!this.refreshToken) return false;
    const token = await this.refreshAccessToken(signal);
    return Boolean(token);
  }

  /**
   * Returns a valid RAM bearer access token, transparently executing a single-flight refresh
   * when the current access token is missing or within 60 seconds of expiry.
   */
  async getValidAccessToken(): Promise<string | null> {
    if (!this.client) return null;
    if (
      this.accessToken &&
      this.expiresAt !== null &&
      this.expiresAt - this.clock() > REFRESH_SKEW_MS
    ) {
      return this.accessToken;
    }
    if (!this.refreshToken) {
      return this.accessToken;
    }
    return this.refreshAccessToken();
  }

  async signOut(allSessions = false): Promise<void> {
    const activeClient = this.client;
    const activeRefresh = this.refreshToken;
    const activeAccess = this.accessToken;
    this.clearLocalState(true);
    this.emitChange();

    if (activeClient && (activeRefresh || activeAccess)) {
      await activeClient
        .logout({
          refreshToken: activeRefresh,
          accessToken: activeAccess,
          allSessions,
        })
        .catch(() => undefined);
    }
  }

  dispose(): void {
    this.clearRefreshTimer();
    this.listeners.clear();
    if (this.registerGlobalTokenProvider) {
      setCloudAuthTokenProvider(null);
    }
  }

  private normalizeBaseUrl(raw: string | null): string | null {
    if (!raw || raw.trim().length === 0) return null;
    try {
      return validateCloudBaseUrl(raw);
    } catch {
      return null;
    }
  }

  private applyBaseUrl(raw: string | null, resetGlobal: boolean): void {
    this.baseUrl = this.normalizeBaseUrl(raw);
    this.client = this.baseUrl
      ? new CloudAuthClient({
          baseUrl: this.baseUrl,
          fetchFn: this.fetchFn,
          clock: this.clock,
        })
      : null;
    if (resetGlobal && this.registerGlobalTokenProvider) {
      setCloudAuthTokenProvider(null);
    }
  }

  private requireClient(): CloudAuthClient {
    if (!this.client) {
      throw new CloudAuthError(400, 'SERVICE_UNAVAILABLE', CLOUD_SYNC_USER_MESSAGES.SERVICE_UNAVAILABLE);
    }
    return this.client;
  }

  private commitSession(
    session: CloudAuthSessionResponse,
    provider: 'email' | OAuthProviderId,
  ): void {
    this.sessionEpoch += 1;
    this.accessToken = session.accessToken;
    this.refreshToken = session.refreshToken;
    this.expiresAt = session.expiresAt;
    this.user = session.user;
    this.provider = provider;
    this.persistSessionMetadata();
    this.syncGlobalTokenProvider();
    this.scheduleProactiveRefresh();
    this.emitChange();
  }

  private async refreshAccessToken(signal?: AbortSignal): Promise<string | null> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }
    const client = this.client;
    const currentRefresh = this.refreshToken;
    if (!client || !currentRefresh) {
      return null;
    }
    const epoch = this.sessionEpoch;
    const currentProvider = this.provider ?? 'email';

    let pending: Promise<string | null> | null = null;
    pending = (async (): Promise<string | null> => {
      try {
        const rotated = await client.refresh(currentRefresh, signal);
        if (epoch !== this.sessionEpoch) return null;
        this.accessToken = rotated.accessToken;
        this.refreshToken = rotated.refreshToken;
        this.expiresAt = rotated.expiresAt;
        this.user = rotated.user;
        this.provider = currentProvider;
        this.persistSessionMetadata();
        this.syncGlobalTokenProvider();
        this.scheduleProactiveRefresh();
        this.emitChange();
        return rotated.accessToken;
      } catch (err) {
        if (epoch !== this.sessionEpoch) return null;
        if (
          err instanceof CloudAuthError &&
          (err.status === 401 || err.code === 'AUTH_REQUIRED' || err.code === 'USER_SUSPENDED')
        ) {
          this.clearLocalState(true);
          this.emitChange();
          this.onSessionExpired?.(err.userMessage);
        }
        return null;
      } finally {
        if (this.refreshInFlight === pending) {
          this.refreshInFlight = null;
        }
      }
    })();

    this.refreshInFlight = pending;
    return pending;
  }

  private syncGlobalTokenProvider(): void {
    if (!this.registerGlobalTokenProvider) return;
    if (this.user && (this.accessToken || this.refreshToken)) {
      setCloudAuthTokenProvider(() => this.getValidAccessToken());
    } else {
      setCloudAuthTokenProvider(null);
    }
  }

  private scheduleProactiveRefresh(): void {
    this.clearRefreshTimer();
    if (!this.expiresAt || !this.refreshToken) return;
    const delayMs = this.expiresAt - this.clock() - PROACTIVE_REFRESH_LEAD_MS;
    if (delayMs <= 0 || delayMs > 24 * 3_600_000) return;
    this.refreshTimer = setTimeout(() => {
      void this.refreshAccessToken();
    }, delayMs);
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private persistSessionMetadata(): void {
    if (!this.storage || !this.baseUrl || !this.refreshToken || !this.user) return;
    const record: StoredCloudSessionRecord = {
      baseUrl: this.baseUrl,
      refreshToken: this.refreshToken,
      expiresAt: this.expiresAt ?? this.clock() + 3_600_000,
      user: this.user,
      provider: this.provider ?? 'email',
    };
    try {
      this.storage.setItem(CLOUD_SESSION_STORAGE_KEY, JSON.stringify(record));
    } catch {
      // Ignore restricted storage
    }
  }

  private loadStoredSessionMetadata(): void {
    if (!this.storage || !this.baseUrl) return;
    try {
      const raw = this.storage.getItem(CLOUD_SESSION_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<StoredCloudSessionRecord>;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        parsed.baseUrl !== this.baseUrl ||
        typeof parsed.refreshToken !== 'string' ||
        parsed.refreshToken.trim().length === 0
      ) {
        return;
      }
      const user = parseAuthUser(parsed.user);
      if (!user) return;
      this.refreshToken = parsed.refreshToken.trim();
      this.user = user;
      this.expiresAt =
        typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)
          ? parsed.expiresAt
          : null;
      const rawProvider = parsed.provider;
      this.provider =
        rawProvider === 'email' ||
        rawProvider === 'google' ||
        rawProvider === 'facebook' ||
        rawProvider === 'github'
          ? rawProvider
          : 'email';
      this.syncGlobalTokenProvider();
    } catch {
      // Ignore malformed stored session
    }
  }

  private clearLocalState(clearStorage: boolean): void {
    this.sessionEpoch += 1;
    this.clearRefreshTimer();
    this.refreshInFlight = null;
    this.accessToken = null;
    this.refreshToken = null;
    this.expiresAt = null;
    this.user = null;
    this.provider = null;
    if (clearStorage && this.storage) {
      try {
        this.storage.removeItem(CLOUD_SESSION_STORAGE_KEY);
      } catch {
        // Ignore restricted storage
      }
    }
    if (this.registerGlobalTokenProvider) {
      setCloudAuthTokenProvider(null);
    }
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
