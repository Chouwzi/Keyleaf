import { CloudApiError, isValidUuid, stripTrailingSlashes, validateUpstreamUrl } from './types';

export type AllowedJwtAlg = 'ES256' | 'RS256';

const SUPPORTED_ALGS: ReadonlySet<string> = new Set<AllowedJwtAlg>(['ES256', 'RS256']);
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const MAX_JWT_BYTES = 8192;
const MAX_JWKS_BYTES = 262_144;
const MAX_CLOCK_SKEW_SECONDS = 60;
const MAX_FUTURE_IAT_SKEW_SECONDS = 300;

export interface PublicJwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
  kty: string;
}

export interface JwksDocument {
  keys: readonly PublicJwk[];
}

export type JwksResolverFn = (options?: { forceRefresh?: boolean }) => Promise<JwksDocument>;

export interface JwtVerificationConfig {
  issuer: string;
  audience: string;
  jwks: JwksDocument | JwksResolverFn;
  allowedAlgorithms?: readonly AllowedJwtAlg[];
  clockSkewSeconds?: number;
}

export interface VerifiedSupabaseClaims {
  sub: string;
  iss: string;
  aud: string | readonly string[];
  exp: number;
  nbf?: number;
  iat?: number;
  role?: string;
  email?: string;
  raw: Record<string, unknown>;
}

export type AuthFailureReason =
  | 'MALFORMED_TOKEN'
  | 'UNSUPPORTED_ALGORITHM'
  | 'INVALID_HEADER'
  | 'UNKNOWN_KEY'
  | 'INVALID_SIGNATURE'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_NOT_YET_VALID'
  | 'INVALID_ISSUER'
  | 'INVALID_AUDIENCE'
  | 'INVALID_SUBJECT'
  | 'INVALID_CLAIMS';

export class JwtAuthError extends CloudApiError {
  readonly reason: AuthFailureReason;

  constructor(reason: AuthFailureReason) {
    super(401, 'AUTH_REQUIRED');
    this.name = 'JwtAuthError';
    this.reason = reason;
  }
}

export function decodeBase64UrlToBytes(segment: string): Uint8Array {
  if (!segment || !BASE64URL_REGEX.test(segment)) {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }
  const paddedLength = segment.length + ((4 - (segment.length % 4)) % 4);
  if (paddedLength - segment.length === 3) {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/').padEnd(paddedLength, '=');
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  // Enforce RFC 4648 §3.5 canonical base64url (reject non-zero trailing padding bits / malleability).
  if (encodeBytesToBase64Url(bytes) !== segment) {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }
  return bytes;
}

export function encodeBytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function parseJsonObjectSegment(segment: string): Record<string, unknown> {
  const bytes = decodeBase64UrlToBytes(segment);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }
  return parsed as Record<string, unknown>;
}

function hasPrivateJwkFields(jwk: PublicJwk): boolean {
  return (
    jwk.d !== undefined ||
    jwk.p !== undefined ||
    jwk.q !== undefined ||
    jwk.dp !== undefined ||
    jwk.dq !== undefined ||
    jwk.qi !== undefined ||
    jwk.k !== undefined
  );
}

function isJwkCompatibleWithAlg(jwk: PublicJwk, alg: AllowedJwtAlg): boolean {
  if (hasPrivateJwkFields(jwk)) {
    return false;
  }
  if (jwk.use !== undefined && jwk.use !== 'sig') {
    return false;
  }
  if (Array.isArray(jwk.key_ops) && !jwk.key_ops.includes('verify')) {
    return false;
  }
  if (jwk.alg !== undefined && jwk.alg !== alg) {
    return false;
  }
  if (alg === 'ES256') {
    return jwk.kty === 'EC' && jwk.crv === 'P-256' && typeof jwk.x === 'string' && typeof jwk.y === 'string';
  }
  return jwk.kty === 'RSA' && typeof jwk.n === 'string' && typeof jwk.e === 'string';
}

function selectVerificationJwk(
  jwks: JwksDocument,
  alg: AllowedJwtAlg,
  kid: string | undefined,
): PublicJwk {
  if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
    throw new JwtAuthError('UNKNOWN_KEY');
  }

  if (kid !== undefined) {
    const matched = jwks.keys.find(
      (candidate) => candidate.kid === kid && isJwkCompatibleWithAlg(candidate, alg),
    );
    if (!matched) {
      throw new JwtAuthError('UNKNOWN_KEY');
    }
    return matched;
  }

  // When header omits kid, allow ONLY if there is an unambiguous single compatible public key without kid conflict.
  const compatible = jwks.keys.filter((candidate) => isJwkCompatibleWithAlg(candidate, alg));
  if (compatible.length !== 1) {
    throw new JwtAuthError('UNKNOWN_KEY');
  }
  return compatible[0]!;
}

async function importVerificationKey(jwk: PublicJwk, alg: AllowedJwtAlg): Promise<CryptoKey> {
  const cleanJwk: JsonWebKey =
    alg === 'ES256'
      ? { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true }
      : { kty: 'RSA', n: jwk.n, e: jwk.e, ext: true };

  const importParams: EcKeyImportParams | RsaHashedImportParams =
    alg === 'ES256'
      ? { name: 'ECDSA', namedCurve: 'P-256' }
      : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };

  try {
    return await crypto.subtle.importKey('jwk', cleanJwk, importParams, false, ['verify']);
  } catch {
    throw new JwtAuthError('UNKNOWN_KEY');
  }
}

function normalizeIssuer(issuer: string): string {
  return stripTrailingSlashes(issuer.trim());
}

function matchesAudience(aud: unknown, expectedAudience: string): aud is string | string[] {
  if (typeof aud === 'string') {
    return aud === expectedAudience;
  }
  if (Array.isArray(aud) && aud.every((entry) => typeof entry === 'string')) {
    return aud.includes(expectedAudience);
  }
  return false;
}

/**
 * Extracts a raw JWT from an `Authorization: Bearer <jwt>` header strictly.
 */
export function extractBearerToken(authorizationHeader: string | null): string {
  if (!authorizationHeader) {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)$/.exec(
    authorizationHeader.trim(),
  );
  if (!match || !match[1]) {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }
  return match[1];
}

/**
 * Zero-trust Web Crypto JWT verifier for Supabase Auth tokens (ES256 / RS256).
 * Always verifies cryptographic signature BEFORE trusting any claim.
 */
export async function verifySupabaseJwt(
  token: string,
  config: JwtVerificationConfig,
  clock: () => number = () => Date.now(),
): Promise<VerifiedSupabaseClaims> {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_JWT_BYTES) {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64) {
    throw new JwtAuthError('MALFORMED_TOKEN');
  }

  const header = parseJsonObjectSegment(headerB64);

  // Reject RFC 7515 critical header extensions fail-closed.
  if (header['crit'] !== undefined) {
    throw new JwtAuthError('INVALID_HEADER');
  }

  if (header['typ'] !== undefined) {
    if (
      typeof header['typ'] !== 'string' ||
      !['jwt', 'at+jwt'].includes(header['typ'].toLowerCase())
    ) {
      throw new JwtAuthError('INVALID_HEADER');
    }
  }

  const rawAlg = header['alg'];
  const allowedList = config.allowedAlgorithms ?? (['ES256', 'RS256'] as const);
  const effectiveAllowed = new Set<string>(
    allowedList.filter((alg) => SUPPORTED_ALGS.has(alg)),
  );

  if (typeof rawAlg !== 'string' || !effectiveAllowed.has(rawAlg)) {
    throw new JwtAuthError('UNSUPPORTED_ALGORITHM');
  }
  const alg = rawAlg as AllowedJwtAlg;

  if (!signatureB64) {
    throw new JwtAuthError('INVALID_SIGNATURE');
  }

  let kid: string | undefined;
  if (header['kid'] !== undefined) {
    if (typeof header['kid'] !== 'string' || header['kid'].trim().length === 0) {
      throw new JwtAuthError('INVALID_HEADER');
    }
    kid = header['kid'];
  }

  const signatureBytes = decodeBase64UrlToBytes(signatureB64);
  if (alg === 'ES256' && signatureBytes.byteLength !== 64) {
    throw new JwtAuthError('INVALID_SIGNATURE');
  }
  if (alg === 'RS256' && signatureBytes.byteLength < 128) {
    throw new JwtAuthError('INVALID_SIGNATURE');
  }

  let jwks = typeof config.jwks === 'function' ? await config.jwks() : config.jwks;
  let selectedJwk: PublicJwk;
  try {
    selectedJwk = selectVerificationJwk(jwks, alg, kid);
  } catch (err) {
    if (err instanceof JwtAuthError && err.reason === 'UNKNOWN_KEY' && typeof config.jwks === 'function') {
      jwks = await config.jwks({ forceRefresh: true });
      selectedJwk = selectVerificationJwk(jwks, alg, kid);
    } else {
      throw err;
    }
  }
  const cryptoKey = await importVerificationKey(selectedJwk, alg);

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const verifyParams: EcdsaParams | AlgorithmIdentifier =
    alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : 'RSASSA-PKCS1-v1_5';

  let validSignature = false;
  try {
    validSignature = await crypto.subtle.verify(
      verifyParams,
      cryptoKey,
      signatureBytes as BufferSource,
      signingInput,
    );
  } catch {
    validSignature = false;
  }

  if (!validSignature) {
    throw new JwtAuthError('INVALID_SIGNATURE');
  }

  // Signature is verified — now enforce strict RFC 7519 + Supabase claim invariants.
  const payload = parseJsonObjectSegment(payloadB64);

  const expectedIssuer = normalizeIssuer(config.issuer);
  if (!expectedIssuer || typeof payload['iss'] !== 'string' || normalizeIssuer(payload['iss']) !== expectedIssuer) {
    throw new JwtAuthError('INVALID_ISSUER');
  }

  if (!config.audience || !matchesAudience(payload['aud'], config.audience)) {
    throw new JwtAuthError('INVALID_AUDIENCE');
  }

  if (!isValidUuid(payload['sub'])) {
    throw new JwtAuthError('INVALID_SUBJECT');
  }
  const sub = payload['sub'].toLowerCase();

  const rawSkew = config.clockSkewSeconds ?? 0;
  const clockSkewSeconds = Math.max(0, Math.min(rawSkew, MAX_CLOCK_SKEW_SECONDS));
  const nowSec = Math.floor(clock() / 1000);

  if (typeof payload['exp'] !== 'number' || !Number.isFinite(payload['exp'])) {
    throw new JwtAuthError('INVALID_CLAIMS');
  }
  if (nowSec >= payload['exp'] + clockSkewSeconds) {
    throw new JwtAuthError('TOKEN_EXPIRED');
  }

  if (payload['nbf'] !== undefined) {
    if (typeof payload['nbf'] !== 'number' || !Number.isFinite(payload['nbf'])) {
      throw new JwtAuthError('INVALID_CLAIMS');
    }
    if (nowSec + clockSkewSeconds < payload['nbf']) {
      throw new JwtAuthError('TOKEN_NOT_YET_VALID');
    }
  }

  if (payload['iat'] !== undefined) {
    if (typeof payload['iat'] !== 'number' || !Number.isFinite(payload['iat'])) {
      throw new JwtAuthError('INVALID_CLAIMS');
    }
    if (payload['iat'] > nowSec + Math.max(clockSkewSeconds, MAX_FUTURE_IAT_SKEW_SECONDS)) {
      throw new JwtAuthError('INVALID_CLAIMS');
    }
  }

  // Match Postgres `TO authenticated` RLS: reject anon/service/non-authenticated role claims.
  if (payload['role'] !== undefined && payload['role'] !== 'authenticated') {
    throw new JwtAuthError('INVALID_CLAIMS');
  }

  return {
    sub,
    iss: payload['iss'],
    aud: payload['aud'],
    exp: payload['exp'],
    nbf: typeof payload['nbf'] === 'number' ? payload['nbf'] : undefined,
    iat: typeof payload['iat'] === 'number' ? payload['iat'] : undefined,
    role: typeof payload['role'] === 'string' ? payload['role'] : undefined,
    email: typeof payload['email'] === 'string' ? payload['email'] : undefined,
    raw: payload,
  };
}

export interface JwksFetcherOptions {
  jwksUrl: string;
  allowedHosts: readonly string[];
  cacheTtlMs?: number;
  minRefreshIntervalMs?: number;
  fetchFn?: typeof fetch;
  clock?: () => number;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    const declared = Number.parseInt(contentLength.trim(), 10);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      throw new JwtAuthError('UNKNOWN_KEY');
    }
  }
  if (!response.body) {
    return '';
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
        await reader.cancel();
        throw new JwtAuthError('UNKNOWN_KEY');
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
  return new TextDecoder('utf-8', { fatal: true }).decode(combined);
}

/**
 * SSRF-hardened, bounded-size, TTL-cached JWKS fetcher for Supabase Auth.
 * Supports rate-limited force refresh when an unknown `kid` is encountered during key rotation.
 */
export function createJwksFetcher(options: JwksFetcherOptions): JwksResolverFn {
  const validatedUrl = validateUpstreamUrl(options.jwksUrl, options.allowedHosts);
  const ttlMs = options.cacheTtlMs ?? 5 * 60 * 1000;
  const minRefreshIntervalMs = options.minRefreshIntervalMs ?? 15_000;
  const fetchFn = options.fetchFn ?? fetch;
  const clock = options.clock ?? (() => Date.now());

  let cached: { doc: JwksDocument; fetchedAt: number; expiresAt: number } | null = null;

  return async (fetchOptions?: { forceRefresh?: boolean }) => {
    const now = clock();
    const force = fetchOptions?.forceRefresh === true;
    if (cached && now < cached.expiresAt) {
      if (!force || now - cached.fetchedAt < minRefreshIntervalMs) {
        return cached.doc;
      }
    }
    const response = await fetchFn(validatedUrl.toString(), {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new JwtAuthError('UNKNOWN_KEY');
    }
    const text = await readBoundedText(response, MAX_JWKS_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new JwtAuthError('UNKNOWN_KEY');
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray((parsed as { keys?: unknown }).keys)
    ) {
      throw new JwtAuthError('UNKNOWN_KEY');
    }
    const doc = parsed as JwksDocument;
    cached = { doc, fetchedAt: now, expiresAt: now + ttlMs };
    return doc;
  };
}

// ---------------------------------------------------------------------------
// Worker-Native Asymmetric ES256 Signing & PBKDF2-SHA256 Password Auth
// (Strictly ES256 P-256 — NEVER symmetric HS* JWTs!)
// ---------------------------------------------------------------------------
const DEFAULT_PBKDF2_ITERATIONS = 100_000;
const MIN_PBKDF2_ITERATIONS = 10_000;
const MAX_PBKDF2_ITERATIONS = 100_000;
const PBKDF2_SALT_BYTES = 16;
const PBKDF2_DERIVED_BYTES = 32;

export interface Es256SigningKeyBundle {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicJwk: PublicJwk;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.byteLength; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  if (aBytes.byteLength !== bBytes.byteLength) {
    // Still run a loop over max length to reduce timing leaks, then return false.
    let dummy = 1;
    const len = Math.max(aBytes.byteLength, bBytes.byteLength);
    for (let i = 0; i < len; i += 1) {
      dummy |= (aBytes[i % Math.max(1, aBytes.byteLength)] ?? 0) ^ (bBytes[i % Math.max(1, bBytes.byteLength)] ?? 0);
    }
    return dummy === 0 && false;
  }
  return constantTimeEqualBytes(aBytes, bBytes);
}

/**
 * Hashes a user password with PBKDF2-SHA256 + 16-byte random salt.
 */
export async function hashPasswordPbkdf2(
  password: string,
  iterations: number = DEFAULT_PBKDF2_ITERATIONS,
): Promise<string> {
  if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const clampedIterations = Math.max(
    MIN_PBKDF2_ITERATIONS,
    Math.min(Math.floor(iterations), MAX_PBKDF2_ITERATIONS),
  );
  const salt = new Uint8Array(PBKDF2_SALT_BYTES);
  crypto.getRandomValues(salt);

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt,
      iterations: clampedIterations,
    },
    keyMaterial,
    PBKDF2_DERIVED_BYTES * 8,
  );
  return `pbkdf2_sha256$${clampedIterations}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(derived))}`;
}

export async function sha256HexString(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

// Constant non-matching PBKDF2-SHA256 hash used to equalize login timing on unknown accounts.
const DUMMY_PBKDF2_HASH =
  'pbkdf2_sha256$100000$00112233445566778899aabbccddeeff$0000000000000000000000000000000000000000000000000000000000000000';

/**
 * Runs a full PBKDF2-SHA256 derivation against a dummy salt/digest to eliminate
 * account-enumeration timing side channels on missing or passwordless accounts.
 */
export async function runDummyPasswordWork(password: string): Promise<void> {
  await verifyPasswordPbkdf2(password.length > 0 ? password : 'dummy-password-timing', DUMMY_PBKDF2_HASH);
}

/**
 * Verifies a plaintext password against a stored PBKDF2-SHA256 hash using constant-time comparison.
 */
export async function verifyPasswordPbkdf2(
  password: string,
  storedHash: string | null | undefined,
): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0 || !storedHash) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') {
    return false;
  }
  const iterations = Number.parseInt(parts[1] ?? '', 10);
  if (
    !Number.isSafeInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    return false;
  }
  const salt = hexToBytes(parts[2] ?? '');
  const expected = hexToBytes(parts[3] ?? '');
  if (!salt || !expected || salt.byteLength < 8 || expected.byteLength !== PBKDF2_DERIVED_BYTES) {
    return false;
  }
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const saltCopy = new Uint8Array(salt.byteLength);
  saltCopy.set(salt);
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: saltCopy,
      iterations,
    },
    keyMaterial,
    PBKDF2_DERIVED_BYTES * 8,
  );
  return constantTimeEqualBytes(new Uint8Array(derived), expected);
}

async function computeEcJwkThumbprint(x: string, y: string): Promise<string> {
  const canonical = JSON.stringify({ crv: 'P-256', kty: 'EC', x, y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return encodeBytesToBase64Url(new Uint8Array(digest)).slice(0, 16);
}

/**
 * Generates a fresh ephemeral P-256 ECDSA keypair for ES256 Worker-native JWT issuance.
 */
export async function generateEs256KeyPair(explicitKid?: string): Promise<Es256SigningKeyBundle> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const exportedPub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  if (typeof exportedPub.x !== 'string' || typeof exportedPub.y !== 'string') {
    throw new CloudApiError(500, 'INTERNAL_ERROR');
  }
  const kid = explicitKid ?? `keyleaf-es256-${await computeEcJwkThumbprint(exportedPub.x, exportedPub.y)}`;
  const publicJwk: PublicJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: exportedPub.x,
    y: exportedPub.y,
    kid,
    alg: 'ES256',
    use: 'sig',
  };
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk,
  };
}

/**
 * Imports a configured P-256 EC private JWK (from `AUTH_JWT_PRIVATE_JWK` secret) for ES256 signing.
 * Strips all private key material from `publicJwk`.
 */
export async function importEs256SigningKey(rawPrivateJwkJson: string): Promise<Es256SigningKeyBundle> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPrivateJwkJson);
  } catch {
    throw new CloudApiError(500, 'INTERNAL_ERROR');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CloudApiError(500, 'INTERNAL_ERROR');
  }
  const jwk = parsed as JsonWebKey & { kid?: string };
  if (
    jwk.kty !== 'EC' ||
    jwk.crv !== 'P-256' ||
    typeof jwk.d !== 'string' ||
    typeof jwk.x !== 'string' ||
    typeof jwk.y !== 'string'
  ) {
    throw new CloudApiError(500, 'INTERNAL_ERROR');
  }
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      d: jwk.d,
      x: jwk.x,
      y: jwk.y,
      ext: false,
    },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const kid =
    typeof jwk.kid === 'string' && jwk.kid.trim().length > 0
      ? jwk.kid.trim()
      : `keyleaf-es256-${await computeEcJwkThumbprint(jwk.x, jwk.y)}`;
  const publicJwk: PublicJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: jwk.x,
    y: jwk.y,
    kid,
    alg: 'ES256',
    use: 'sig',
  };
  return { kid, privateKey, publicJwk };
}

/**
 * Signs a JWT payload strictly with ES256 (ECDSA P-256 + SHA-256).
 */
export async function signEs256Jwt(
  payload: Record<string, unknown>,
  bundle: Es256SigningKeyBundle,
): Promise<string> {
  const encoder = new TextEncoder();
  const headerB64 = encodeBytesToBase64Url(
    encoder.encode(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: bundle.kid })),
  );
  const payloadB64 = encodeBytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signingInput = encoder.encode(`${headerB64}.${payloadB64}`);
  const sigBuffer = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    bundle.privateKey,
    signingInput,
  );
  const sigBytes = new Uint8Array(sigBuffer);
  if (sigBytes.byteLength !== 64) {
    throw new CloudApiError(500, 'INTERNAL_ERROR');
  }
  return `${headerB64}.${payloadB64}.${encodeBytesToBase64Url(sigBytes)}`;
}

/**
 * Inspects unverified `iss` solely to select the candidate JWKS verifier.
 * Claims are NEVER trusted until full cryptographic verification succeeds.
 */
export function peekUnverifiedJwtIssuer(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  try {
    const payload = parseJsonObjectSegment(parts[1]);
    return typeof payload['iss'] === 'string' ? normalizeIssuer(payload['iss']) : null;
  } catch {
    return null;
  }
}
