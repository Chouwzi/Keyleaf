import type { ControlPlaneStore } from './adminStore';
import {
  constantTimeEqual,
  createJwksFetcher,
  decodeBase64UrlToBytes,
  encodeBytesToBase64Url,
  sha256HexString,
  verifySupabaseJwt,
  type JwksResolverFn,
} from './auth';
import {
  bytesToHex,
  CloudApiError,
  isValidEmail,
  normalizeEmail,
  readBoundedResponseBytes,
  validateCorsOriginEntry,
  validateUpstreamUrl,
  type AdminOAuthProvidersMap,
  type OAuthProviderId,
  type OAuthProvidersPublicResponse,
  type StoredUserRecord,
  type WorkerEnv,
} from './types';

const OAUTH_COOKIE_NAME = 'keyleaf_oauth';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const OAUTH_EXCHANGE_CODE_TTL_MS = 60 * 1000; // 60 seconds
const MAX_OAUTH_RESPONSE_BYTES = 256 * 1024; // 256 KiB
const AES_GCM_IV_BYTES = 12;

const OAUTH_HKDF_SALT = new TextEncoder().encode('keyleaf:oauth-tx:salt:v1');
const OAUTH_HKDF_INFO = new TextEncoder().encode('keyleaf:oauth-tx:aes-256-gcm:v1');
const OAUTH_AES_AAD = new TextEncoder().encode('keyleaf:oauth-cookie:v1');

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'] as const;

const GITHUB_AUTH_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_USER_URL = 'https://api.github.com/user';
const GITHUB_EMAILS_URL = 'https://api.github.com/user/emails';

const FACEBOOK_AUTH_URL = 'https://www.facebook.com/v21.0/dialog/oauth';
const FACEBOOK_TOKEN_URL = 'https://graph.facebook.com/v21.0/oauth/access_token';
const FACEBOOK_ME_URL = 'https://graph.facebook.com/v21.0/me?fields=id,name,email';

const OAUTH_PINNED_HOSTS: Record<OAuthProviderId, readonly string[]> = {
  google: ['oauth2.googleapis.com', 'www.googleapis.com'],
  github: ['github.com', 'api.github.com'],
  facebook: ['graph.facebook.com'],
};

const OAUTH_ENV_KEYS: Record<OAuthProviderId, readonly [string, string]> = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  facebook: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
  github: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
};

const OAUTH_DISPLAY_NAMES: Record<OAuthProviderId, string> = {
  google: 'Google',
  facebook: 'Facebook',
  github: 'GitHub',
};

interface ProviderCredentials {
  clientId: string;
  clientSecret: string;
}

interface SealedOAuthTransaction {
  state: string;
  provider: OAuthProviderId;
  codeVerifier: string;
  nonce: string;
  returnTo: string;
  exp: number;
}

interface VerifiedOAuthProfile {
  provider: OAuthProviderId;
  providerUserId: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string;
}

export function isOAuthProviderId(value: string): value is OAuthProviderId {
  return value === 'google' || value === 'facebook' || value === 'github';
}

function isUsableSecret(raw: string | undefined): raw is string {
  const trimmed = raw?.trim() ?? '';
  return trimmed.length > 0 && !trimmed.startsWith('REPLACE_WITH_');
}

function resolveProviderCredentials(
  env: Partial<WorkerEnv>,
  provider: OAuthProviderId,
): ProviderCredentials | null {
  let id: string | undefined;
  let secret: string | undefined;
  if (provider === 'google') {
    id = env.GOOGLE_CLIENT_ID;
    secret = env.GOOGLE_CLIENT_SECRET;
  } else if (provider === 'facebook') {
    id = env.FACEBOOK_APP_ID;
    secret = env.FACEBOOK_APP_SECRET;
  } else {
    id = env.GITHUB_CLIENT_ID;
    secret = env.GITHUB_CLIENT_SECRET;
  }
  if (!isUsableSecret(id) || !isUsableSecret(secret)) {
    return null;
  }
  return { clientId: id.trim(), clientSecret: secret.trim() };
}

export function getOAuthProvidersPublicStatus(
  env: Partial<WorkerEnv>,
  registrationEnabled: boolean,
): OAuthProvidersPublicResponse {
  return {
    emailPassword: true,
    registrationEnabled,
    providers: {
      google: {
        enabled: resolveProviderCredentials(env, 'google') !== null,
        displayName: OAUTH_DISPLAY_NAMES.google,
      },
      facebook: {
        enabled: resolveProviderCredentials(env, 'facebook') !== null,
        displayName: OAUTH_DISPLAY_NAMES.facebook,
      },
      github: {
        enabled: resolveProviderCredentials(env, 'github') !== null,
        displayName: OAUTH_DISPLAY_NAMES.github,
      },
    },
  };
}

export function getAdminOAuthProvidersStatus(env: Partial<WorkerEnv>): AdminOAuthProvidersMap {
  return {
    google: {
      configured: resolveProviderCredentials(env, 'google') !== null,
      envKeys: OAUTH_ENV_KEYS.google,
    },
    facebook: {
      configured: resolveProviderCredentials(env, 'facebook') !== null,
      envKeys: OAUTH_ENV_KEYS.facebook,
    },
    github: {
      configured: resolveProviderCredentials(env, 'github') !== null,
      envKeys: OAUTH_ENV_KEYS.github,
    },
  };
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return encodeBytesToBase64Url(bytes);
}

async function computePkceChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return encodeBytesToBase64Url(new Uint8Array(digest));
}

async function computeHmacSha256Hex(message: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return bytesToHex(new Uint8Array(sig));
}

async function deriveOAuthCookieKey(env: Partial<WorkerEnv>, fallbackSeed: string): Promise<CryptoKey> {
  const master =
    (isUsableSecret(env.OAUTH_STATE_SECRET) ? env.OAUTH_STATE_SECRET.trim() : null) ??
    (isUsableSecret(env.AUTH_JWT_PRIVATE_JWK) ? env.AUTH_JWT_PRIVATE_JWK.trim() : null) ??
    fallbackSeed;
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(master),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: OAUTH_HKDF_SALT, info: OAUTH_HKDF_INFO },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function sealTransactionCookie(
  tx: SealedOAuthTransaction,
  aesKey: CryptoKey,
): Promise<string> {
  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  crypto.getRandomValues(iv);
  const plaintext = new TextEncoder().encode(JSON.stringify(tx));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: OAUTH_AES_AAD },
    aesKey,
    plaintext,
  );
  return `${encodeBytesToBase64Url(iv)}.${encodeBytesToBase64Url(new Uint8Array(cipher))}`;
}

async function unsealTransactionCookie(
  rawCookieValue: string,
  aesKey: CryptoKey,
): Promise<SealedOAuthTransaction | null> {
  const parts = rawCookieValue.split('.');
  if (parts.length !== 2) return null;
  let iv: Uint8Array;
  let cipher: Uint8Array;
  try {
    iv = decodeBase64UrlToBytes(parts[0]!);
    cipher = decodeBase64UrlToBytes(parts[1]!);
  } catch {
    return null;
  }
  if (iv.byteLength !== AES_GCM_IV_BYTES || cipher.byteLength < 16) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: iv as BufferSource,
        additionalData: OAUTH_AES_AAD,
      },
      aesKey,
      cipher as BufferSource,
    );
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain)) as Record<
      string,
      unknown
    >;
    if (
      typeof parsed['state'] !== 'string' ||
      typeof parsed['provider'] !== 'string' ||
      !isOAuthProviderId(parsed['provider']) ||
      typeof parsed['codeVerifier'] !== 'string' ||
      typeof parsed['nonce'] !== 'string' ||
      typeof parsed['returnTo'] !== 'string' ||
      typeof parsed['exp'] !== 'number'
    ) {
      return null;
    }
    return {
      state: parsed['state'],
      provider: parsed['provider'],
      codeVerifier: parsed['codeVerifier'],
      nonce: parsed['nonce'],
      returnTo: parsed['returnTo'],
      exp: parsed['exp'],
    };
  } catch {
    return null;
  }
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const segments = cookieHeader.split(';');
  for (const seg of segments) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    const key = seg.slice(0, idx).trim();
    if (key === name) {
      return seg.slice(idx + 1).trim();
    }
  }
  return null;
}

function buildCookieHeader(value: string, maxAgeSeconds: number, isHttps: boolean): string {
  const parts = [
    `${OAUTH_COOKIE_NAME}=${value}`,
    'Path=/v1/auth/oauth',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function resolveAllowedReturnTo(
  rawReturnTo: string | null,
  requestUrl: URL,
  allowedOrigins: ReadonlySet<string>,
): string {
  const defaultReturn = `${requestUrl.origin}/app/`;
  if (!rawReturnTo || !rawReturnTo.trim()) {
    return defaultReturn;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawReturnTo.trim());
  } catch {
    throw new CloudApiError(400, 'ORIGIN_NOT_ALLOWED');
  }
  if (parsed.username || parsed.password) {
    throw new CloudApiError(400, 'ORIGIN_NOT_ALLOWED');
  }
  const normalizedOrigin = validateCorsOriginEntry(parsed.origin);
  if (!normalizedOrigin) {
    throw new CloudApiError(400, 'ORIGIN_NOT_ALLOWED');
  }
  const requestOrigin = validateCorsOriginEntry(requestUrl.origin);
  if (normalizedOrigin !== requestOrigin && !allowedOrigins.has(normalizedOrigin)) {
    throw new CloudApiError(400, 'ORIGIN_NOT_ALLOWED');
  }
  // Strip query/hash so redirect target is strictly origin + clean pathname.
  const pathname = parsed.pathname.startsWith('/') ? parsed.pathname : '/';
  return `${normalizedOrigin}${pathname}`;
}

function redirectWithClearedCookie(
  targetUrl: string,
  isHttps: boolean,
): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: targetUrl,
      'Set-Cookie': buildCookieHeader('', 0, isHttps),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function appendQueryParam(baseUrl: string, key: string, value: string): string {
  const url = new URL(baseUrl);
  url.searchParams.set(key, value);
  return url.toString();
}

async function fetchOAuthJson(
  urlStr: string,
  allowedHosts: readonly string[],
  init: RequestInit,
  fetchFn: typeof fetch,
): Promise<Record<string, unknown> | unknown[]> {
  const validated = validateUpstreamUrl(urlStr, allowedHosts);
  const res = await fetchFn(validated.toString(), {
    ...init,
    redirect: 'error',
  });
  const bytes = await readBoundedResponseBytes(res, MAX_OAUTH_RESPONSE_BYTES);
  if (!res.ok || !bytes || bytes.byteLength === 0) {
    throw new Error(`OAuth upstream HTTP ${res.status}`);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return JSON.parse(text) as Record<string, unknown> | unknown[];
}

async function exchangeProviderProfile(params: {
  provider: OAuthProviderId;
  creds: ProviderCredentials;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  nonce: string;
  fetchFn: typeof fetch;
  clock: () => number;
  googleJwksResolver?: JwksResolverFn;
}): Promise<VerifiedOAuthProfile> {
  const { provider, creds, code, redirectUri, codeVerifier, nonce, fetchFn, clock } = params;
  const hosts = OAUTH_PINNED_HOSTS[provider];

  if (provider === 'google') {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    const tokenPayload = (await fetchOAuthJson(
      GOOGLE_TOKEN_URL,
      hosts,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
      },
      fetchFn,
    )) as Record<string, unknown>;
    const idToken = typeof tokenPayload['id_token'] === 'string' ? tokenPayload['id_token'] : '';
    if (!idToken) {
      throw new Error('Missing Google id_token');
    }
    const jwks =
      params.googleJwksResolver ??
      createJwksFetcher({
        jwksUrl: GOOGLE_JWKS_URL,
        allowedHosts: hosts,
        fetchFn,
        clock,
      });
    const claims = await verifySupabaseJwt(
      idToken,
      {
        issuer: GOOGLE_ISSUERS,
        audience: creds.clientId,
        jwks,
        allowedAlgorithms: ['RS256'],
        clockSkewSeconds: 60,
        requireUuidSub: false,
      },
      clock,
    );
    const tokenNonce = typeof claims.raw['nonce'] === 'string' ? claims.raw['nonce'] : '';
    if (!tokenNonce || !constantTimeEqual(tokenNonce, nonce)) {
      throw new Error('Google OIDC nonce mismatch');
    }
    const emailVerified = claims.raw['email_verified'] === true;
    const rawEmail = typeof claims.email === 'string' && isValidEmail(claims.email)
      ? normalizeEmail(claims.email)
      : null;
    const rawName = typeof claims.raw['name'] === 'string' ? claims.raw['name'].trim() : '';
    return {
      provider: 'google',
      providerUserId: claims.sub,
      email: rawEmail,
      emailVerified,
      displayName: rawName.slice(0, 120) || (rawEmail ? rawEmail.split('@')[0]! : 'User'),
    };
  }

  if (provider === 'github') {
    const form = new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    const tokenPayload = (await fetchOAuthJson(
      GITHUB_TOKEN_URL,
      hosts,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
      },
      fetchFn,
    )) as Record<string, unknown>;
    const accessToken =
      typeof tokenPayload['access_token'] === 'string' ? tokenPayload['access_token'].trim() : '';
    if (!accessToken) {
      throw new Error('Missing GitHub access_token');
    }
    const ghHeaders = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Keyleaf-Cloud-Backbone',
    };
    const [userRes, emailsRes] = await Promise.all([
      fetchOAuthJson(GITHUB_USER_URL, hosts, { method: 'GET', headers: ghHeaders }, fetchFn),
      fetchOAuthJson(GITHUB_EMAILS_URL, hosts, { method: 'GET', headers: ghHeaders }, fetchFn),
    ]);
    const userObj = userRes as Record<string, unknown>;
    const rawId = userObj['id'];
    const providerUserId =
      typeof rawId === 'number' || typeof rawId === 'string' ? String(rawId).trim() : '';
    if (!providerUserId) {
      throw new Error('Missing GitHub user id');
    }
    const emails = Array.isArray(emailsRes) ? (emailsRes as Array<Record<string, unknown>>) : [];
    const primaryVerified = emails.find(
      (e) => e['primary'] === true && e['verified'] === true && isValidEmail(e['email']),
    );
    const anyVerified =
      primaryVerified ?? emails.find((e) => e['verified'] === true && isValidEmail(e['email']));
    const email = anyVerified ? normalizeEmail(String(anyVerified['email'])) : null;
    const rawName =
      (typeof userObj['name'] === 'string' && userObj['name'].trim()) ||
      (typeof userObj['login'] === 'string' && userObj['login'].trim()) ||
      '';
    return {
      provider: 'github',
      providerUserId,
      email,
      emailVerified: Boolean(anyVerified),
      displayName: rawName.slice(0, 120) || (email ? email.split('@')[0]! : 'User'),
    };
  }

  // Facebook Graph API v21.0 (POST token exchange + HMAC-SHA256 appsecret_proof)
  const form = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    redirect_uri: redirectUri,
    code,
    code_verifier: codeVerifier,
  });
  const tokenPayload = (await fetchOAuthJson(
    FACEBOOK_TOKEN_URL,
    hosts,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    },
    fetchFn,
  )) as Record<string, unknown>;
  const accessToken =
    typeof tokenPayload['access_token'] === 'string' ? tokenPayload['access_token'].trim() : '';
  if (!accessToken) {
    throw new Error('Missing Facebook access_token');
  }
  const appsecretProof = await computeHmacSha256Hex(accessToken, creds.clientSecret);
  const meUrl = `${FACEBOOK_ME_URL}&appsecret_proof=${encodeURIComponent(appsecretProof)}`;
  const profileObj = (await fetchOAuthJson(
    meUrl,
    hosts,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    },
    fetchFn,
  )) as Record<string, unknown>;
  const providerUserId =
    typeof profileObj['id'] === 'string' ? profileObj['id'].trim() : '';
  if (!providerUserId) {
    throw new Error('Missing Facebook user id');
  }
  const email = isValidEmail(profileObj['email']) ? normalizeEmail(profileObj['email']) : null;
  const rawName = typeof profileObj['name'] === 'string' ? profileObj['name'].trim() : '';
  return {
    provider: 'facebook',
    providerUserId,
    email,
    // Facebook Graph API does not return an explicit email_verified flag.
    emailVerified: false,
    displayName: rawName.slice(0, 120) || (email ? email.split('@')[0]! : 'User'),
  };
}

export async function handleOAuthStart(params: {
  provider: OAuthProviderId;
  requestUrl: URL;
  env: WorkerEnv;
  allowedOrigins: ReadonlySet<string>;
  cookieFallbackSeed: string;
  clock: () => number;
}): Promise<Response> {
  const { provider, requestUrl, env, allowedOrigins, cookieFallbackSeed, clock } = params;
  const creds = resolveProviderCredentials(env, provider);
  if (!creds) {
    throw new CloudApiError(503, 'PROVIDER_NOT_CONFIGURED');
  }

  const returnTo = resolveAllowedReturnTo(
    requestUrl.searchParams.get('return_to'),
    requestUrl,
    allowedOrigins,
  );
  const state = randomBase64Url(32);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = await computePkceChallengeS256(codeVerifier);
  const nonce = randomBase64Url(16);
  const callbackUrl = `${requestUrl.origin}/v1/auth/oauth/${provider}/callback`;

  const aesKey = await deriveOAuthCookieKey(env, cookieFallbackSeed);
  const sealed = await sealTransactionCookie(
    {
      state,
      provider,
      codeVerifier,
      nonce,
      returnTo,
      exp: clock() + OAUTH_STATE_TTL_MS,
    },
    aesKey,
  );

  let authUrl: URL;
  if (provider === 'google') {
    authUrl = new URL(GOOGLE_AUTH_URL);
    authUrl.searchParams.set('client_id', creds.clientId);
    authUrl.searchParams.set('redirect_uri', callbackUrl);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'openid email profile');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('prompt', 'select_account');
  } else if (provider === 'github') {
    authUrl = new URL(GITHUB_AUTH_URL);
    authUrl.searchParams.set('client_id', creds.clientId);
    authUrl.searchParams.set('redirect_uri', callbackUrl);
    authUrl.searchParams.set('scope', 'read:user user:email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
  } else {
    authUrl = new URL(FACEBOOK_AUTH_URL);
    authUrl.searchParams.set('client_id', creds.clientId);
    authUrl.searchParams.set('redirect_uri', callbackUrl);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'public_profile,email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
  }

  const isHttps = requestUrl.protocol === 'https:';
  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl.toString(),
      'Set-Cookie': buildCookieHeader(sealed, Math.floor(OAUTH_STATE_TTL_MS / 1000), isHttps),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export async function handleOAuthCallback(params: {
  provider: OAuthProviderId;
  request: Request;
  requestUrl: URL;
  env: WorkerEnv;
  adminStore: ControlPlaneStore;
  registrationEnabled: boolean;
  isReservedAdminEmail: (email: string) => boolean;
  cookieFallbackSeed: string;
  fetchFn: typeof fetch;
  clock: () => number;
  googleJwksResolver?: JwksResolverFn;
}): Promise<{ response: Response; userId?: string }> {
  const {
    provider,
    request,
    requestUrl,
    env,
    adminStore,
    registrationEnabled,
    isReservedAdminEmail,
    cookieFallbackSeed,
    fetchFn,
    clock,
    googleJwksResolver,
  } = params;
  const isHttps = requestUrl.protocol === 'https:';
  const creds = resolveProviderCredentials(env, provider);
  if (!creds) {
    throw new CloudApiError(503, 'PROVIDER_NOT_CONFIGURED');
  }

  const rawCookie = readCookie(request.headers.get('cookie'), OAUTH_COOKIE_NAME);
  if (!rawCookie) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const aesKey = await deriveOAuthCookieKey(env, cookieFallbackSeed);
  const tx = await unsealTransactionCookie(rawCookie, aesKey);
  const nowMs = clock();
  if (!tx || tx.provider !== provider || tx.exp <= nowMs) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }

  const returnedError = requestUrl.searchParams.get('error');
  if (returnedError) {
    return {
      response: redirectWithClearedCookie(
        appendQueryParam(tx.returnTo, 'oauth_error', 'cancelled'),
        isHttps,
      ),
    };
  }

  const returnedState = requestUrl.searchParams.get('state') ?? '';
  const code = requestUrl.searchParams.get('code')?.trim() ?? '';
  if (!returnedState || !constantTimeEqual(returnedState, tx.state) || !code) {
    return {
      response: redirectWithClearedCookie(
        appendQueryParam(tx.returnTo, 'oauth_error', 'invalid_state'),
        isHttps,
      ),
    };
  }

  const callbackUrl = `${requestUrl.origin}/v1/auth/oauth/${provider}/callback`;
  let profile: VerifiedOAuthProfile;
  try {
    profile = await exchangeProviderProfile({
      provider,
      creds,
      code,
      redirectUri: callbackUrl,
      codeVerifier: tx.codeVerifier,
      nonce: tx.nonce,
      fetchFn,
      clock,
      googleJwksResolver,
    });
  } catch {
    return {
      response: redirectWithClearedCookie(
        appendQueryParam(tx.returnTo, 'oauth_error', 'provider_error'),
        isHttps,
      ),
    };
  }

  // 1. Check existing linked OAuth identity first.
  const existingLink = await adminStore.getOAuthIdentity(provider, profile.providerUserId);
  let resolvedUser: StoredUserRecord | null = null;
  if (existingLink) {
    resolvedUser = await adminStore.getStoredUserById(existingLink.userId);
    if (!resolvedUser) {
      return {
        response: redirectWithClearedCookie(
          appendQueryParam(tx.returnTo, 'oauth_error', 'account_unavailable'),
          isHttps,
        ),
      };
    }
    if (resolvedUser.status === 'suspended') {
      return {
        response: redirectWithClearedCookie(
          appendQueryParam(tx.returnTo, 'oauth_error', 'account_suspended'),
          isHttps,
        ),
      };
    }
    if (resolvedUser.role === 'admin' || isReservedAdminEmail(resolvedUser.email)) {
      return {
        response: redirectWithClearedCookie(
          appendQueryParam(tx.returnTo, 'oauth_error', 'admin_oauth_blocked'),
          isHttps,
        ),
      };
    }
    await adminStore.linkOAuthIdentity({
      provider,
      providerUserId: profile.providerUserId,
      userId: resolvedUser.id,
      providerEmail: profile.email,
      emailVerified: profile.emailVerified,
      nowMs,
    });
  } else {
    // 2. First sign-in with this provider identity: apply strict anti-account-takeover policy.
    if (!profile.email) {
      return {
        response: redirectWithClearedCookie(
          appendQueryParam(tx.returnTo, 'oauth_error', 'email_required'),
          isHttps,
        ),
      };
    }
    if ((provider === 'google' || provider === 'github') && !profile.emailVerified) {
      return {
        response: redirectWithClearedCookie(
          appendQueryParam(tx.returnTo, 'oauth_error', 'email_unverified'),
          isHttps,
        ),
      };
    }
    if (isReservedAdminEmail(profile.email)) {
      return {
        response: redirectWithClearedCookie(
          appendQueryParam(tx.returnTo, 'oauth_error', 'admin_oauth_blocked'),
          isHttps,
        ),
      };
    }

    const existingByEmail = await adminStore.getStoredUserByEmail(profile.email);
    if (existingByEmail) {
      if (existingByEmail.role === 'admin') {
        return {
          response: redirectWithClearedCookie(
            appendQueryParam(tx.returnTo, 'oauth_error', 'admin_oauth_blocked'),
            isHttps,
          ),
        };
      }
      if (existingByEmail.status === 'suspended') {
        return {
          response: redirectWithClearedCookie(
            appendQueryParam(tx.returnTo, 'oauth_error', 'account_suspended'),
            isHttps,
          ),
        };
      }
      // Anti-pre-hijacking: only auto-link onto an existing account when the incoming provider
      // verified the email, the target account has no password set (since email/password registration
      // does not verify email ownership), and every existing linked identity on that account is verified.
      const existingLinks = await adminStore.listOAuthIdentitiesByUser(existingByEmail.id);
      const safeToMerge =
        profile.emailVerified &&
        existingByEmail.passwordHash === null &&
        existingLinks.length > 0 &&
        existingLinks.every((link) => link.emailVerified);
      if (!safeToMerge) {
        return {
          response: redirectWithClearedCookie(
            appendQueryParam(tx.returnTo, 'oauth_error', 'account_exists'),
            isHttps,
          ),
        };
      }
      resolvedUser = existingByEmail;
    } else {
      if (!registrationEnabled) {
        return {
          response: redirectWithClearedCookie(
            appendQueryParam(tx.returnTo, 'oauth_error', 'registration_disabled'),
            isHttps,
          ),
        };
      }
      resolvedUser = await adminStore.createUser({
        email: profile.email,
        displayName: profile.displayName,
        passwordHash: null,
        role: 'user',
      });
    }

    await adminStore.linkOAuthIdentity({
      provider,
      providerUserId: profile.providerUserId,
      userId: resolvedUser.id,
      providerEmail: profile.email,
      emailVerified: profile.emailVerified,
      nowMs,
    });
  }

  // 3. Issue short-lived single-use exchange code so access/refresh tokens never touch URL/history.
  const exchangeCode = randomBase64Url(32);
  const codeHash = await sha256HexString(exchangeCode);
  await adminStore.createOAuthExchangeCode({
    codeHash,
    userId: resolvedUser.id,
    expiresAt: nowMs + OAUTH_EXCHANGE_CODE_TTL_MS,
    createdAt: nowMs,
  });

  return {
    response: redirectWithClearedCookie(
      appendQueryParam(tx.returnTo, 'oauth_code', exchangeCode),
      isHttps,
    ),
    userId: resolvedUser.id,
  };
}
