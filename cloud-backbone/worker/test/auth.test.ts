import { describe, expect, test } from 'bun:test';
import {
  createJwksFetcher,
  encodeBytesToBase64Url,
  extractBearerToken,
  JwtAuthError,
  verifySupabaseJwt,
  type JwksDocument,
  type PublicJwk,
} from '../src/auth';
import { CloudApiError } from '../src/types';

const TEST_ISSUER = 'https://keyleaf-test.supabase.co/auth/v1';
const TEST_AUDIENCE = 'authenticated';
const USER_A = '11111111-1111-4111-8111-111111111111';
const FIXED_NOW_MS = 1_796_000_000_000;
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);

function encodeJsonB64Url(value: unknown): string {
  return encodeBytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

async function generateEs256Pair(kid: string): Promise<{
  privateKey: CryptoKey;
  publicJwk: PublicJwk;
}> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  return {
    privateKey: pair.privateKey,
    publicJwk: {
      kty: 'EC',
      crv: 'P-256',
      x: exported.x,
      y: exported.y,
      kid,
      alg: 'ES256',
      use: 'sig',
    },
  };
}

async function generateRs256Pair(kid: string): Promise<{
  privateKey: CryptoKey;
  publicJwk: PublicJwk;
}> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  return {
    privateKey: pair.privateKey,
    publicJwk: {
      kty: 'RSA',
      n: exported.n,
      e: exported.e,
      kid,
      alg: 'RS256',
      use: 'sig',
    },
  };
}

async function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: CryptoKey,
  alg: 'ES256' | 'RS256',
): Promise<string> {
  const h = encodeJsonB64Url(header);
  const p = encodeJsonB64Url(payload);
  const signingInput = new TextEncoder().encode(`${h}.${p}`);
  const sigBuf = await crypto.subtle.sign(
    alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : 'RSASSA-PKCS1-v1_5',
    privateKey,
    signingInput,
  );
  return `${h}.${p}.${encodeBytesToBase64Url(new Uint8Array(sigBuf))}`;
}

async function expectAuthReason(
  promise: Promise<unknown>,
  expectedReason: JwtAuthError['reason'],
): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected JwtAuthError(${expectedReason}) but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(JwtAuthError);
    expect((err as JwtAuthError).reason).toBe(expectedReason);
    expect((err as JwtAuthError).status).toBe(401);
  }
}

describe('verifySupabaseJwt (Web Crypto SubtleCrypto ES256 & RS256)', () => {
  test('verifies a valid ES256 JWT and normalizes subject UUID', async () => {
    const ec = await generateEs256Pair('ec-key-1');
    const token = await signJwt(
      { alg: 'ES256', typ: 'JWT', kid: 'ec-key-1' },
      {
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
        sub: USER_A.toUpperCase(),
        iat: FIXED_NOW_SEC - 10,
        nbf: FIXED_NOW_SEC - 10,
        exp: FIXED_NOW_SEC + 3600,
        role: 'authenticated',
      },
      ec.privateKey,
      'ES256',
    );

    const claims = await verifySupabaseJwt(
      token,
      {
        issuer: TEST_ISSUER,
        audience: TEST_AUDIENCE,
        jwks: { keys: [ec.publicJwk] },
      },
      () => FIXED_NOW_MS,
    );

    expect(claims.sub).toBe(USER_A);
    expect(claims.iss).toBe(TEST_ISSUER);
    expect(claims.role).toBe('authenticated');
  });

  test('verifies a valid RS256 JWT with array audience', async () => {
    const rsa = await generateRs256Pair('rsa-key-1');
    const token = await signJwt(
      { alg: 'RS256', typ: 'JWT', kid: 'rsa-key-1' },
      {
        iss: `${TEST_ISSUER}/`,
        aud: ['other', TEST_AUDIENCE],
        sub: USER_A,
        exp: FIXED_NOW_SEC + 600,
      },
      rsa.privateKey,
      'RS256',
    );

    const claims = await verifySupabaseJwt(
      token,
      {
        issuer: TEST_ISSUER,
        audience: TEST_AUDIENCE,
        jwks: { keys: [rsa.publicJwk] },
      },
      () => FIXED_NOW_MS,
    );

    expect(claims.sub).toBe(USER_A);
  });

  test('rejects alg: none (both empty signature and fake signature)', async () => {
    const ec = await generateEs256Pair('ec-key-1');
    const jwks: JwksDocument = { keys: [ec.publicJwk] };
    const header = encodeJsonB64Url({ alg: 'none', typ: 'JWT' });
    const payload = encodeJsonB64Url({
      iss: TEST_ISSUER,
      aud: TEST_AUDIENCE,
      sub: USER_A,
      exp: FIXED_NOW_SEC + 3600,
    });

    await expectAuthReason(
      verifySupabaseJwt(`${header}.${payload}.`, { issuer: TEST_ISSUER, audience: TEST_AUDIENCE, jwks }, () => FIXED_NOW_MS),
      'UNSUPPORTED_ALGORITHM',
    );
    await expectAuthReason(
      verifySupabaseJwt(
        `${header}.${payload}.ZmFrZXNpZw`,
        { issuer: TEST_ISSUER, audience: TEST_AUDIENCE, jwks },
        () => FIXED_NOW_MS,
      ),
      'UNSUPPORTED_ALGORITHM',
    );
  });

  test('rejects symmetric HS256 downgrade attack', async () => {
    const ec = await generateEs256Pair('ec-key-1');
    const header = encodeJsonB64Url({ alg: 'HS256', typ: 'JWT', kid: 'ec-key-1' });
    const payload = encodeJsonB64Url({
      iss: TEST_ISSUER,
      aud: TEST_AUDIENCE,
      sub: USER_A,
      exp: FIXED_NOW_SEC + 3600,
    });
    const fakeSig = encodeBytesToBase64Url(new Uint8Array(32).fill(7));

    await expectAuthReason(
      verifySupabaseJwt(
        `${header}.${payload}.${fakeSig}`,
        { issuer: TEST_ISSUER, audience: TEST_AUDIENCE, jwks: { keys: [ec.publicJwk] } },
        () => FIXED_NOW_MS,
      ),
      'UNSUPPORTED_ALGORITHM',
    );
  });

  test('rejects tampered payload and tampered signature', async () => {
    const ec = await generateEs256Pair('ec-key-1');
    const token = await signJwt(
      { alg: 'ES256', typ: 'JWT', kid: 'ec-key-1' },
      {
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
        sub: USER_A,
        exp: FIXED_NOW_SEC + 3600,
      },
      ec.privateKey,
      'ES256',
    );

    const [h, p, s] = token.split('.');
    const tamperedPayload = encodeJsonB64Url({
      iss: TEST_ISSUER,
      aud: TEST_AUDIENCE,
      sub: '22222222-2222-4222-8222-222222222222',
      exp: FIXED_NOW_SEC + 3600,
    });

    await expectAuthReason(
      verifySupabaseJwt(
        `${h}.${tamperedPayload}.${s}`,
        { issuer: TEST_ISSUER, audience: TEST_AUDIENCE, jwks: { keys: [ec.publicJwk] } },
        () => FIXED_NOW_MS,
      ),
      'INVALID_SIGNATURE',
    );

    // Flip a middle byte of the signature (cryptographic tamper -> INVALID_SIGNATURE)
    const sigChars = [...s!];
    sigChars[10] = sigChars[10] === 'A' ? 'B' : 'A';
    const tamperedSig = sigChars.join('');
    await expectAuthReason(
      verifySupabaseJwt(
        `${h}.${p}.${tamperedSig}`,
        { issuer: TEST_ISSUER, audience: TEST_AUDIENCE, jwks: { keys: [ec.publicJwk] } },
        () => FIXED_NOW_MS,
      ),
      'INVALID_SIGNATURE',
    );

    // Flip trailing padding bits of the last base64url char -> rejected by RFC 4648 canonical check!
    const nonCanonicalSig = `${s!.slice(0, -1)}${s!.endsWith('B') ? 'C' : 'B'}`;
    await expectAuthReason(
      verifySupabaseJwt(
        `${h}.${p}.${nonCanonicalSig}`,
        { issuer: TEST_ISSUER, audience: TEST_AUDIENCE, jwks: { keys: [ec.publicJwk] } },
        () => FIXED_NOW_MS,
      ),
      'MALFORMED_TOKEN',
    );
  });

  test('rejects expired exp, future nbf, wrong iss, wrong aud, and missing/non-UUID sub', async () => {
    const ec = await generateEs256Pair('ec-key-1');
    const cfg = {
      issuer: TEST_ISSUER,
      audience: TEST_AUDIENCE,
      jwks: { keys: [ec.publicJwk] },
    };

    const expired = await signJwt(
      { alg: 'ES256', kid: 'ec-key-1' },
      { iss: TEST_ISSUER, aud: TEST_AUDIENCE, sub: USER_A, exp: FIXED_NOW_SEC - 1 },
      ec.privateKey,
      'ES256',
    );
    await expectAuthReason(verifySupabaseJwt(expired, cfg, () => FIXED_NOW_MS), 'TOKEN_EXPIRED');

    const notYetValid = await signJwt(
      { alg: 'ES256', kid: 'ec-key-1' },
      {
        iss: TEST_ISSUER,
        aud: TEST_AUDIENCE,
        sub: USER_A,
        nbf: FIXED_NOW_SEC + 120,
        exp: FIXED_NOW_SEC + 600,
      },
      ec.privateKey,
      'ES256',
    );
    await expectAuthReason(
      verifySupabaseJwt(notYetValid, cfg, () => FIXED_NOW_MS),
      'TOKEN_NOT_YET_VALID',
    );

    const wrongIss = await signJwt(
      { alg: 'ES256', kid: 'ec-key-1' },
      { iss: 'https://evil.example.com/auth/v1', aud: TEST_AUDIENCE, sub: USER_A, exp: FIXED_NOW_SEC + 600 },
      ec.privateKey,
      'ES256',
    );
    await expectAuthReason(verifySupabaseJwt(wrongIss, cfg, () => FIXED_NOW_MS), 'INVALID_ISSUER');

    const wrongAud = await signJwt(
      { alg: 'ES256', kid: 'ec-key-1' },
      { iss: TEST_ISSUER, aud: 'anon', sub: USER_A, exp: FIXED_NOW_SEC + 600 },
      ec.privateKey,
      'ES256',
    );
    await expectAuthReason(verifySupabaseJwt(wrongAud, cfg, () => FIXED_NOW_MS), 'INVALID_AUDIENCE');

    const traversalSub = await signJwt(
      { alg: 'ES256', kid: 'ec-key-1' },
      { iss: TEST_ISSUER, aud: TEST_AUDIENCE, sub: '../other-tenant', exp: FIXED_NOW_SEC + 600 },
      ec.privateKey,
      'ES256',
    );
    await expectAuthReason(
      verifySupabaseJwt(traversalSub, cfg, () => FIXED_NOW_MS),
      'INVALID_SUBJECT',
    );

    const missingSub = await signJwt(
      { alg: 'ES256', kid: 'ec-key-1' },
      { iss: TEST_ISSUER, aud: TEST_AUDIENCE, exp: FIXED_NOW_SEC + 600 },
      ec.privateKey,
      'ES256',
    );
    await expectAuthReason(
      verifySupabaseJwt(missingSub, cfg, () => FIXED_NOW_MS),
      'INVALID_SUBJECT',
    );

    const anonRole = await signJwt(
      { alg: 'ES256', kid: 'ec-key-1' },
      { iss: TEST_ISSUER, aud: TEST_AUDIENCE, sub: USER_A, role: 'anon', exp: FIXED_NOW_SEC + 600 },
      ec.privateKey,
      'ES256',
    );
    await expectAuthReason(verifySupabaseJwt(anonRole, cfg, () => FIXED_NOW_MS), 'INVALID_CLAIMS');

    const badRoleType = await signJwt(
      { alg: 'ES256', kid: 'ec-key-1' },
      { iss: TEST_ISSUER, aud: TEST_AUDIENCE, sub: USER_A, role: 123, exp: FIXED_NOW_SEC + 600 },
      ec.privateKey,
      'ES256',
    );
    await expectAuthReason(
      verifySupabaseJwt(badRoleType, cfg, () => FIXED_NOW_MS),
      'INVALID_CLAIMS',
    );
  });

  test('rejects unknown kid, crit header extensions, and malformed Bearer headers', async () => {
    const ec = await generateEs256Pair('ec-key-1');
    const cfg = {
      issuer: TEST_ISSUER,
      audience: TEST_AUDIENCE,
      jwks: { keys: [ec.publicJwk] },
    };

    const unknownKid = await signJwt(
      { alg: 'ES256', kid: 'missing-kid' },
      { iss: TEST_ISSUER, aud: TEST_AUDIENCE, sub: USER_A, exp: FIXED_NOW_SEC + 600 },
      ec.privateKey,
      'ES256',
    );
    await expectAuthReason(verifySupabaseJwt(unknownKid, cfg, () => FIXED_NOW_MS), 'UNKNOWN_KEY');

    const critHeader = await signJwt(
      { alg: 'ES256', kid: 'ec-key-1', crit: ['b64'] },
      { iss: TEST_ISSUER, aud: TEST_AUDIENCE, sub: USER_A, exp: FIXED_NOW_SEC + 600 },
      ec.privateKey,
      'ES256',
    );
    await expectAuthReason(verifySupabaseJwt(critHeader, cfg, () => FIXED_NOW_MS), 'INVALID_HEADER');

    expect(() => extractBearerToken(null)).toThrow(JwtAuthError);
    expect(() => extractBearerToken('Basic abc')).toThrow(JwtAuthError);
    expect(() => extractBearerToken('Bearer only.two')).toThrow(JwtAuthError);
  });

  test('createJwksFetcher blocks SSRF URLs and caches valid HTTPS responses with redirect:error', async () => {
    expect(() =>
      createJwksFetcher({
        jwksUrl: 'http://169.254.169.254/latest/meta-data',
        allowedHosts: ['169.254.169.254'],
      }),
    ).toThrow(CloudApiError);

    const ec = await generateEs256Pair('cached-key');
    let calls = 0;
    let observedRedirect: RequestRedirect | undefined;
    const fetcher = createJwksFetcher({
      jwksUrl: 'https://keyleaf-test.supabase.co/auth/v1/.well-known/jwks.json',
      allowedHosts: ['keyleaf-test.supabase.co'],
      cacheTtlMs: 60_000,
      clock: () => FIXED_NOW_MS,
      fetchFn: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        observedRedirect = init?.redirect;
        return new Response(JSON.stringify({ keys: [ec.publicJwk] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const first = await fetcher();
    const second = await fetcher();
    expect(calls).toBe(1);
    expect(observedRedirect).toBe('error');
    expect(first.keys[0]?.kid).toBe('cached-key');
    expect(second.keys[0]?.kid).toBe('cached-key');
  });
});
