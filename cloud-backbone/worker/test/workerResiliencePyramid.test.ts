import { describe, expect, test } from 'bun:test';
import { createDefaultSystemConfig } from '../src/adminStore';
import { D1AdminStore } from '../src/d1Storage';
import { GeminiKeyPool, GeminiKeyPoolRuntime } from '../src/geminiKeyPool';
import { createCloudBackboneWorker } from '../src/index';
import {
  fetchWithHeaderTimeout,
  hasAudiblePcm16WaveSpeech,
  MAX_WAV_AUDIO_BYTES,
  NoteSynthesisModule,
} from '../src/noteSynthesis';
import { enforceRateLimit } from '../src/rateLimit';
import {
  base64ToBytes,
  bytesToBase64,
  CloudApiError,
  type D1DatabaseLike,
  type D1ExecResultLike,
  type D1PreparedStatementLike,
  type D1ResultLike,
  type ExecutionContextLike,
  type WorkerEnv,
} from '../src/types';
import {
  buildValidOggOpus,
  buildValidWavFixture,
  generateTestEs256PrivateJwkJson,
  SqliteD1TestDatabase,
} from './d1Harness';

const FIXED_NOW = 1_796_200_000_000;

const RFC4648_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Independent RFC 4648 base64 oracle so unit tests never rely on production
 * `bytesToBase64`, `btoa`, or `Uint8Array.prototype.toBase64` to derive expected strings.
 */
function oracleToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let i = 0;
  for (; i + 2 < bytes.byteLength; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    parts.push(
      RFC4648_ALPHABET[(n >> 18) & 63]! +
        RFC4648_ALPHABET[(n >> 12) & 63]! +
        RFC4648_ALPHABET[(n >> 6) & 63]! +
        RFC4648_ALPHABET[n & 63]!,
    );
  }
  const rem = bytes.byteLength - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    parts.push(RFC4648_ALPHABET[(n >> 18) & 63]! + RFC4648_ALPHABET[(n >> 12) & 63]! + '==');
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    parts.push(
      RFC4648_ALPHABET[(n >> 18) & 63]! +
        RFC4648_ALPHABET[(n >> 12) & 63]! +
        RFC4648_ALPHABET[(n >> 6) & 63]! +
        '=',
    );
  }
  return parts.join('');
}

function stripJsoncLineComments(raw: string): string {
  return raw.replace(/^\s*\/\/.*$/gm, '');
}

/**
 * Builds a canonical 16-bit mono PCM RIFF/WAVE buffer with optional audible 440 Hz
 * speech bursts in specified [startSec, endSec] windows and digital silence elsewhere.
 */
function buildPcm16Wav(params: {
  sampleRate?: number;
  durationSec: number;
  speechWindowsSec?: ReadonlyArray<readonly [number, number]>;
  amplitude?: number;
  audioFormat?: number;
}): Uint8Array {
  const sampleRate = params.sampleRate ?? 16_000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const audioFormat = params.audioFormat ?? 1;
  const totalSamples = Math.floor(sampleRate * params.durationSec);
  const dataLength = totalSamples * 2;
  const wav = new Uint8Array(44 + dataLength);
  const view = new DataView(wav.buffer);

  // RIFF header
  wav.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, 36 + dataLength, true);
  wav.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"

  // fmt chunk
  wav.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true);
  view.setUint16(20, audioFormat, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * (bitsPerSample / 8), true);
  view.setUint16(32, numChannels * (bitsPerSample / 8), true);
  view.setUint16(34, bitsPerSample, true);

  // data chunk
  wav.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, dataLength, true);

  const amplitude = params.amplitude ?? 0.25;
  for (const [startSec, endSec] of params.speechWindowsSec ?? []) {
    const startSample = Math.max(0, Math.floor(startSec * sampleRate));
    const endSample = Math.min(totalSamples, Math.floor(endSec * sampleRate));
    for (let i = startSample; i < endSample; i += 1) {
      const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 32767 * amplitude);
      view.setInt16(44 + i * 2, sample, true);
    }
  }

  return wav;
}

function makeGeminiOkResponse(transcript: string = 'Audible lecture chunk'): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  verbatimTranscript: transcript,
                  answerMd: null,
                  citations: [],
                  mutations: [],
                }),
              },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 120,
        candidatesTokenCount: 40,
        totalTokenCount: 160,
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function makeOpenAiChatOkResponse(transcript: string = 'OpenAI WAV chunk'): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              verbatimTranscript: transcript,
              answerMd: null,
              citations: [],
              mutations: [],
            }),
          },
        },
      ],
      usage: {
        prompt_tokens: 90,
        completion_tokens: 30,
        total_tokens: 120,
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

async function withBase64EncodeSpy<T>(
  fn: (stats: { getCalls: () => number; getLargeCalls: (minBytes?: number) => number }) => Promise<T>,
): Promise<T> {
  const originalBtoa = globalThis.btoa;
  const proto = Uint8Array.prototype as Uint8Array & { toBase64?: () => string };
  const hasNativeToBase64 = typeof proto.toBase64 === 'function';
  const originalToBase64 = proto.toBase64;
  const callSizes: number[] = [];

  globalThis.btoa = ((data: string) => {
    callSizes.push(data.length);
    return originalBtoa(data);
  }) as typeof globalThis.btoa;

  if (hasNativeToBase64 && originalToBase64) {
    proto.toBase64 = function patchedToBase64(this: Uint8Array) {
      callSizes.push(this.byteLength);
      return originalToBase64.call(this);
    };
  }

  try {
    return await fn({
      getCalls: () => callSizes.length,
      getLargeCalls: (minBytes = 4096) => callSizes.filter((n) => n >= minBytes).length,
    });
  } finally {
    globalThis.btoa = originalBtoa;
    if (hasNativeToBase64) {
      proto.toBase64 = originalToBase64;
    }
  }
}

describe('P0: Worker CPU Budget — Fast Base64, Speech VAD Fast Path & Zero Audio Re-Encode', () => {
  test('Layer 1: base64ToBytes / bytesToBase64 roundtrips padding variants, enforces whitespace & charset rules, and encodes 900 KB without stack overflow', () => {
    // Empty input contract
    expect(bytesToBase64(new Uint8Array(0))).toBe('');
    expect(base64ToBytes('')).toBeNull();
    expect(base64ToBytes('   \r\n\t ', true)).toBeNull();

    // 1 / 2 / 3 byte padding variants verified against independent oracle
    for (const sample of [
      new Uint8Array([0x61]), // "YQ=="
      new Uint8Array([0x61, 0x62]), // "YWI="
      new Uint8Array([0x61, 0x62, 0x63]), // "YWJj"
      new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]),
    ]) {
      const expected = oracleToBase64(sample);
      const encoded = bytesToBase64(sample);
      expect(encoded).toBe(expected);
      expect(base64ToBytes(encoded, false)).toEqual(sample);
      expect(base64ToBytes(encoded, true)).toEqual(sample);
    }

    // Whitespace stripping vs strict rejection (including 4-byte-aligned trailing spaces!)
    expect(base64ToBytes('YWJj\r\n  YWJj', true)).toEqual(new TextEncoder().encode('abcabc'));
    expect(base64ToBytes('YWJj\r\n  YWJj', false)).toBeNull();
    expect(base64ToBytes('YQ==    ', false)).toBeNull();
    expect(base64ToBytes('YQ==    ', true)).toEqual(new Uint8Array([0x61]));

    // Strict invalid charset, bad length, and bad padding rejections
    for (const invalid of ['YQ', 'YWI', '====', 'A===', 'YQ==YQ==', 'YWJ!', 'YW-_', 'ab=c']) {
      expect(base64ToBytes(invalid, false)).toBeNull();
      expect(base64ToBytes(invalid, true)).toBeNull();
    }

    // 900 KB binary buffer: verifies both native path AND chunked fallback path have zero stack overflow
    const largeBytes = new Uint8Array(900 * 1024);
    for (let i = 0; i < largeBytes.byteLength; i += 1) {
      largeBytes[i] = (i * 31 + 17) & 0xff;
    }
    const expectedLargeB64 = oracleToBase64(largeBytes);
    expect(bytesToBase64(largeBytes)).toBe(expectedLargeB64);

    // Explicitly exercise fallback path (no instance toBase64) on 900 KB to catch String.fromCharCode(...bytes) stack overflow
    const fallbackBytes = largeBytes.slice();
    Object.defineProperty(fallbackBytes, 'toBase64', { value: undefined, configurable: true });
    expect(bytesToBase64(fallbackBytes)).toBe(expectedLargeB64);

    // Exact byte-for-byte roundtrip on a realistic 650 KB WAV buffer (deterministic, zero wall-clock flake)
    const wav650Kb = buildPcm16Wav({ durationSec: 20.5, speechWindowsSec: [[0.2, 1.0]] });
    const b64 = bytesToBase64(wav650Kb);
    const decoded = base64ToBytes(b64, true);

    expect(decoded).not.toBeNull();
    expect(decoded).toEqual(wav650Kb);

    // Direct coverage of base64ToBytes `atob` fallback branch (when Uint8Array.fromBase64 is unavailable)
    const u8Ctor = Uint8Array as Uint8ArrayConstructor & { fromBase64?: unknown };
    const originalFromBase64 = u8Ctor.fromBase64;
    Object.defineProperty(u8Ctor, 'fromBase64', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(base64ToBytes(oracleToBase64(new Uint8Array([0x61])), false)).toEqual(new Uint8Array([0x61]));
      expect(base64ToBytes(oracleToBase64(new Uint8Array([0x61, 0x62])), false)).toEqual(
        new Uint8Array([0x61, 0x62]),
      );
      expect(base64ToBytes(oracleToBase64(new Uint8Array([0x00, 0x7f, 0x80, 0xff])), false)).toEqual(
        new Uint8Array([0x00, 0x7f, 0x80, 0xff]),
      );
      expect(base64ToBytes('YWJj\r\n  YWJj', true)).toEqual(new TextEncoder().encode('abcabc'));
      expect(base64ToBytes('YWJj\r\n  YWJj', false)).toBeNull();
      expect(base64ToBytes('YQ==    ', false)).toBeNull();
      for (const invalid of ['', 'YQ', 'YWI', '====', 'A===', 'YQ==YQ==', 'YWJ!', 'YW-_', 'ab=c']) {
        expect(base64ToBytes(invalid, false)).toBeNull();
        expect(base64ToBytes(invalid, true)).toBeNull();
      }
    } finally {
      Object.defineProperty(u8Ctor, 'fromBase64', {
        value: originalFromBase64,
        configurable: true,
        writable: true,
      });
    }
  });

  test('Layer 1: hasAudiblePcm16WaveSpeech detects silence vs speech at start/middle/end, handles odd byteOffset, and preserves pass-throughs', () => {
    // 1. 100% silent 20.5s (~656 KB) 16 kHz PCM16 WAV -> false
    const silent650Kb = buildPcm16Wav({ durationSec: 20.5 });
    expect(silent650Kb.byteLength).toBeGreaterThan(650_000);
    expect(hasAudiblePcm16WaveSpeech(silent650Kb)).toBe(false);

    // 2. Speech at beginning, middle, and VERY END (last 0.5s of 20.5s WAV) -> all true
    const speechStart = buildPcm16Wav({ durationSec: 20.5, speechWindowsSec: [[0.0, 0.5]] });
    const speechMiddle = buildPcm16Wav({ durationSec: 20.5, speechWindowsSec: [[10.0, 10.5]] });
    const speechEnd = buildPcm16Wav({ durationSec: 20.5, speechWindowsSec: [[20.0, 20.5]] });
    expect(hasAudiblePcm16WaveSpeech(speechStart)).toBe(true);
    expect(hasAudiblePcm16WaveSpeech(speechMiddle)).toBe(true);
    expect(hasAudiblePcm16WaveSpeech(speechEnd)).toBe(true);

    // 3. Odd byteOffset subarray must NOT throw RangeError on Int16Array alignment
    const oddCarrierAudible = new Uint8Array(speechStart.byteLength + 3);
    oddCarrierAudible.set(speechStart, 1);
    const oddAudibleSubarray = oddCarrierAudible.subarray(1, 1 + speechStart.byteLength);
    expect(oddAudibleSubarray.byteOffset % 2).toBe(1);
    expect(hasAudiblePcm16WaveSpeech(oddAudibleSubarray)).toBe(true);

    const oddCarrierSilent = new Uint8Array(silent650Kb.byteLength + 3);
    oddCarrierSilent.set(silent650Kb, 1);
    const oddSilentSubarray = oddCarrierSilent.subarray(1, 1 + silent650Kb.byteLength);
    expect(hasAudiblePcm16WaveSpeech(oddSilentSubarray)).toBe(false);

    // 4. Pass-through invariants: short PCM16 (< 3200 samples), minimal synthetic WAV, non-PCM16 format
    expect(hasAudiblePcm16WaveSpeech(buildPcm16Wav({ durationSec: 0.1 }))).toBe(true);
    expect(hasAudiblePcm16WaveSpeech(buildValidWavFixture(128))).toBe(true);
    expect(hasAudiblePcm16WaveSpeech(buildPcm16Wav({ durationSec: 1.0, audioFormat: 3 }))).toBe(true);
  });

  test('Layer 1: NoteSynthesisModule passes canonical audioWavBase64 / audioOggBase64 directly to Gemini & OpenAI with ZERO bytesToBase64 re-encodes', async () => {
    const audibleWav = buildPcm16Wav({ durationSec: 0.5, speechWindowsSec: [[0.0, 0.4]] });
    const canonicalWavB64 = oracleToBase64(audibleWav);
    const whitespacePaddedWavB64 = `  ${canonicalWavB64.slice(0, 64)}\r\n  ${canonicalWavB64.slice(64)}\n`;

    const oggBytes = buildValidOggOpus(256);
    const canonicalOggB64 = oracleToBase64(oggBytes);
    const whitespacePaddedOggB64 = `\n ${canonicalOggB64.slice(0, 40)} \r\n ${canonicalOggB64.slice(40)} `;

    const capturedPayloads: Array<Record<string, unknown>> = [];
    const synthesisModule = new NoteSynthesisModule({
      geminiApiKey: 'AIzaTestP0ZeroReencodeKey1234567890',
      openaiApiKey: 'sk-test-p0-openai-key',
      clock: () => FIXED_NOW,
      fetchFn: (async (url, init) => {
        const bodyObj = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedPayloads.push(bodyObj);
        if (String(url).includes('api.openai.com')) {
          return makeOpenAiChatOkResponse();
        }
        return makeGeminiOkResponse();
      }) as typeof fetch,
    });

    await withBase64EncodeSpy(async ({ getCalls }) => {
      // 1. Gemini synthesize (WAV)
      await synthesisModule.synthesize({
        action: 'chunk_synthesis',
        lectureId: 'lec-p0-1',
        provider: 'gemini',
        audioWavBase64: whitespacePaddedWavB64,
        existingBlocks: [],
      });

      // 2. Gemini synthesizeStream (WAV)
      const wavStreamRes = await synthesisModule.synthesizeStream({
        action: 'chunk_synthesis',
        lectureId: 'lec-p0-2',
        provider: 'gemini',
        audioWavBase64: whitespacePaddedWavB64,
        existingBlocks: [],
      });
      await wavStreamRes.text();

      // 3. Gemini synthesize (OGG)
      await synthesisModule.synthesize({
        action: 'chunk_synthesis',
        lectureId: 'lec-p0-3',
        provider: 'gemini',
        audioOggBase64: whitespacePaddedOggB64,
        existingBlocks: [],
      });

      // 4. Gemini synthesizeStream (OGG)
      const oggStreamRes = await synthesisModule.synthesizeStream({
        action: 'chunk_synthesis',
        lectureId: 'lec-p0-4',
        provider: 'gemini',
        audioOggBase64: whitespacePaddedOggB64,
        existingBlocks: [],
      });
      await oggStreamRes.text();

      // 5. OpenAI chat input_audio (WAV)
      await synthesisModule.synthesize({
        action: 'chunk_synthesis',
        lectureId: 'lec-p0-5',
        provider: 'openai_chat_input_audio',
        audioWavBase64: whitespacePaddedWavB64,
        existingBlocks: [],
      });

      // Zero re-encodes across all 5 passthrough paths
      expect(getCalls()).toBe(0);
    });

    expect(capturedPayloads).toHaveLength(5);

    const extractGeminiInlineData = (payload: Record<string, unknown>) => {
      const contents = payload['contents'] as Array<{ parts: Array<{ inline_data?: { mime_type: string; data: string } }> }>;
      return contents[0]?.parts[1]?.inline_data;
    };

    expect(extractGeminiInlineData(capturedPayloads[0]!)).toEqual({
      mime_type: 'audio/wav',
      data: canonicalWavB64,
    });
    expect(extractGeminiInlineData(capturedPayloads[1]!)).toEqual({
      mime_type: 'audio/wav',
      data: canonicalWavB64,
    });
    expect(extractGeminiInlineData(capturedPayloads[2]!)).toEqual({
      mime_type: 'audio/ogg',
      data: canonicalOggB64,
    });
    expect(extractGeminiInlineData(capturedPayloads[3]!)).toEqual({
      mime_type: 'audio/ogg',
      data: canonicalOggB64,
    });

    const openAiMessages = capturedPayloads[4]!['messages'] as Array<{
      content: Array<{ type: string; input_audio?: { data: string; format: string } }>;
    }>;
    expect(openAiMessages[1]?.content[1]?.input_audio).toEqual({
      data: canonicalWavB64,
      format: 'wav',
    });
  });

  test('Layer 2: POST /v1/synthesis/chunk_synthesis handles 650 KB audible WAV with zero re-encode and refunds quota on 400/413 audio failures', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwkJson = await generateTestEs256PrivateJwkJson('p0-e2e-kid');
    const wav650Kb = buildPcm16Wav({ durationSec: 20.5, speechWindowsSec: [[0.25, 1.0]] });
    const wav650KbB64 = oracleToBase64(wav650Kb);

    let capturedAudioB64: string | null = null;
    const worker = createCloudBackboneWorker({
      clock: () => FIXED_NOW,
      logSink: () => {},
      fetchFn: (async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          contents?: Array<{ parts?: Array<{ inline_data?: { data?: string } }> }>;
        };
        capturedAudioB64 = parsed.contents?.[0]?.parts?.[1]?.inline_data?.data ?? null;
        return makeGeminiOkResponse('650KB WAV synthesized cleanly');
      }) as typeof fetch,
    });

    const env: WorkerEnv = {
      DB: db,
      AUTH_JWT_PRIVATE_JWK: privateJwkJson,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ALLOWED_ORIGINS: 'https://app.keyleaf.dev',
      GEMINI_API_KEY: 'AIzaTestP0WorkerIntegrationKey123456',
    };

    try {
      const regRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'p0-audio@keyleaf.dev',
            password: 'P0AudioPassword!2026',
          }),
        }),
        env,
      );
      expect(regRes.status).toBe(201);
      const { accessToken, user } = (await regRes.json()) as {
        accessToken: string;
        user: { id: string };
      };

      const getMonthlyUsed = async () => {
        const row = await db
          .prepare(`SELECT monthly_requests_used FROM users WHERE id = ?`)
          .bind(user.id)
          .first<{ monthly_requests_used: number }>();
        return row?.monthly_requests_used ?? -1;
      };

      // 1. Valid 650 KB audible WAV -> 200 OK, exact base64 forwarded, zero audio re-encode calls
      await withBase64EncodeSpy(async ({ getLargeCalls }) => {
        const okRes = await worker.fetch(
          new Request('https://api.keyleaf.dev/v1/synthesis/chunk_synthesis', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              lectureId: 'lec-p0-650kb',
              audioWavBase64: wav650KbB64,
              existingBlocks: [],
            }),
          }),
          env,
        );
        expect(okRes.status).toBe(200);
        const body = (await okRes.json()) as { verbatimTranscript: string; audioDeliveryMode: string };
        expect(body.verbatimTranscript).toBe('650KB WAV synthesized cleanly');
        expect(body.audioDeliveryMode).toBe('wav_passthrough');
        expect(capturedAudioB64).toBe(wav650KbB64);
        expect(getLargeCalls(4096)).toBe(0);
      });
      expect(await getMonthlyUsed()).toBe(1);

      // 2. Invalid base64 -> 400 INVALID_AUDIO_FORMAT, quota refunded (still 1)
      const badB64Res = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/chunk_synthesis', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lectureId: 'lec-p0-bad-b64',
            audioWavBase64: 'not!valid!base64',
            existingBlocks: [],
          }),
        }),
        env,
      );
      expect(badB64Res.status).toBe(400);
      expect(((await badB64Res.json()) as { error: { code: string } }).error.code).toBe(
        'INVALID_AUDIO_FORMAT',
      );
      expect(await getMonthlyUsed()).toBe(1);

      // 3. Valid base64 but non-RIFF WAV bytes -> 400 INVALID_AUDIO_FORMAT, quota refunded (still 1)
      const nonRiffB64 = oracleToBase64(new Uint8Array(64).fill(0x41));
      const nonRiffRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/chunk_synthesis', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lectureId: 'lec-p0-non-riff',
            audioWavBase64: nonRiffB64,
            existingBlocks: [],
          }),
        }),
        env,
      );
      expect(nonRiffRes.status).toBe(400);
      expect(((await nonRiffRes.json()) as { error: { code: string } }).error.code).toBe(
        'INVALID_AUDIO_FORMAT',
      );
      expect(await getMonthlyUsed()).toBe(1);

      // 4. Oversized WAV (> 5 MiB) -> 413 AUDIO_TOO_LARGE, quota refunded (still 1)
      const oversizedWavB64 = 'A'.repeat(Math.ceil((MAX_WAV_AUDIO_BYTES * 4) / 3) + 128);
      const tooLargeRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/chunk_synthesis', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lectureId: 'lec-p0-oversized',
            audioWavBase64: oversizedWavB64,
            existingBlocks: [],
          }),
        }),
        env,
      );
      expect(tooLargeRes.status).toBe(413);
      expect(((await tooLargeRes.json()) as { error: { code: string } }).error.code).toBe(
        'AUDIO_TOO_LARGE',
      );
      expect(await getMonthlyUsed()).toBe(1);
    } finally {
      db.close();
    }
  });

  test('Layer 1: wrangler.live.jsonc and wrangler.jsonc enable observability logs AND traces at 100% head sampling', async () => {
    for (const file of ['../wrangler.live.jsonc', '../wrangler.jsonc']) {
      const raw = await Bun.file(new URL(file, import.meta.url)).text();
      const parsed = JSON.parse(stripJsoncLineComments(raw)) as {
        observability?: {
          enabled?: boolean;
          head_sampling_rate?: number;
          traces?: { enabled?: boolean; head_sampling_rate?: number };
        };
      };
      expect(parsed.observability?.enabled).toBe(true);
      expect(parsed.observability?.head_sampling_rate).toBe(1);
      expect(parsed.observability?.traces?.enabled).toBe(true);
      expect(parsed.observability?.traces?.head_sampling_rate).toBe(1);
    }
  });
});

function createHangingAbortFetch(params: {
  watchdogMs?: number;
  onAbort?: () => void;
  onCall?: (url: string, init?: RequestInit) => void;
}): typeof fetch {
  const watchdogMs = params.watchdogMs ?? 2_500;
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    params.onCall?.(url, init);
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        params.onAbort?.();
        reject(new DOMException('The operation was aborted.', 'AbortError'));
        return;
      }
      const watchdog = setTimeout(() => {
        reject(new Error(`TEST_WATCHDOG_UPSTREAM_HUNG_WITHOUT_ABORT(${watchdogMs}ms)`));
      }, watchdogMs);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(watchdog);
          params.onAbort?.();
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        },
        { once: true },
      );
    });
  }) as typeof fetch;
}

describe('P1: Per-Attempt Upstream Timeout & Immediate Key Pool Failover', () => {
  test('Layer 1: hung Gemini chunk_synthesis aborts at fastAttemptMs without retrying alternate AQ surface, while polish/rebuild use deepAttemptMs', async () => {
    const attemptedUrls: string[] = [];
    let abortCount = 0;

    // AQ. key normally has 2 candidate surfaces (ai_studio + vertex_express).
    // A timeout on surface 1 must abort immediately and NEVER waste a second timeout on surface 2.
    const hangingModule = new NoteSynthesisModule({
      geminiApiKey: 'AQ.Ab8RN6TestHungKeyNoSurfaceRetry123456',
      clock: () => FIXED_NOW,
      upstreamTimeouts: { fastAttemptMs: 45, deepAttemptMs: 500 },
      fetchFn: createHangingAbortFetch({
        watchdogMs: 2_500,
        onCall: (url) => attemptedUrls.push(url),
        onAbort: () => {
          abortCount += 1;
        },
      }),
    });

    let caughtErr: unknown = null;
    try {
      await hangingModule.synthesize({
        action: 'chunk_synthesis',
        lectureId: 'lec-p1-hang',
        provider: 'gemini',
        transcriptHint: 'Testing upstream hang abort',
        existingBlocks: [],
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(CloudApiError);
    expect((caughtErr as CloudApiError).status).toBe(502);
    expect((caughtErr as CloudApiError).code).toBe('SYNTHESIS_UNAVAILABLE');
    expect(abortCount).toBe(1);
    expect(attemptedUrls).toHaveLength(1);

    // Deep actions (polish / rebuild) use deepAttemptMs (500ms), so a 90ms upstream response succeeds
    // instead of prematurely aborting at fastAttemptMs (40ms).
    const slowDeepModule = new NoteSynthesisModule({
      geminiApiKey: 'AIzaTestP1DeepBudgetKey12345678901234',
      clock: () => FIXED_NOW,
      upstreamTimeouts: { fastAttemptMs: 40, deepAttemptMs: 500 },
      fetchFn: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(makeGeminiOkResponse('Deep polish succeeded')), 90);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            },
            { once: true },
          );
        })) as typeof fetch,
    });

    const polishRes = await slowDeepModule.synthesize({
      action: 'polish',
      lectureId: 'lec-p1-polish',
      provider: 'gemini',
      fullTranscript: 'Long lecture transcript for deep polish',
      existingBlocks: [],
    });
    expect(polishRes.verbatimTranscript).toBe('Deep polish succeeded');

    const rebuildRes = await slowDeepModule.synthesize({
      action: 'rebuild',
      lectureId: 'lec-p1-rebuild',
      provider: 'gemini',
      fullTranscript: 'Long lecture transcript for deep rebuild',
      existingBlocks: [],
    });
    expect(rebuildRes.verbatimTranscript).toBe('Deep polish succeeded');
  });

  test('Layer 2: multi-key failover on timeout marks hung DB key cooldown HTTP_504 and rotates immediately to healthy key for 200 OK; all-hung returns 502, refunds quota, and logs sanitized error', async () => {
    const db = await SqliteD1TestDatabase.createMigrated();
    const privateJwkJson = await generateTestEs256PrivateJwkJson('p1-failover-kid');
    const keySecretA = 'AIzaTestP1HungPoolKeyAlpha1234567890';
    const keySecretB = 'AIzaTestP1FastPoolKeyBeta12345678901';
    const env: WorkerEnv = {
      DB: db,
      AUTH_JWT_PRIVATE_JWK: privateJwkJson,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ALLOWED_ORIGINS: 'https://app.keyleaf.dev',
      KEY_ENCRYPTION_SECRET: 'p1-vault-master-secret-32-chars-ok',
    };

    try {
      // Seed 2 encrypted DB keys via real GeminiKeyPool
      const seedPool = new GeminiKeyPool({
        store: new D1AdminStore(db, { env, clock: () => FIXED_NOW }),
        env,
        runtime: new GeminiKeyPoolRuntime(),
        clock: () => FIXED_NOW,
      });
      const added = await seedPool.addKeys([
        { apiKey: keySecretA, label: 'Key Alpha' },
        { apiKey: keySecretB, label: 'Key Beta' },
      ]);
      expect(added.created).toHaveLength(2);

      // Scenario A: First attempted key hangs until aborted -> rotates immediately to second key -> 200 OK
      let hungKeyValue: string | null = null;
      let abortedCount = 0;
      const seenKeys: string[] = [];
      const pendingBg: Promise<unknown>[] = [];
      const ctx: ExecutionContextLike = {
        waitUntil: (promise) => {
          pendingBg.push(promise);
        },
      };

      const workerFailover = createCloudBackboneWorker({
        clock: () => FIXED_NOW,
        logSink: () => {},
        upstreamTimeouts: { fastAttemptMs: 50, deepAttemptMs: 120 },
        fetchFn: ((input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          const apiKey = headers.get('x-goog-api-key') ?? '';
          seenKeys.push(apiKey);
          if (hungKeyValue === null) {
            hungKeyValue = apiKey;
          }
          if (apiKey === hungKeyValue) {
            return createHangingAbortFetch({
              watchdogMs: 2_500,
              onAbort: () => {
                abortedCount += 1;
              },
            })(input, init);
          }
          return Promise.resolve(makeGeminiOkResponse('Recovered via backup key'));
        }) as typeof fetch,
      });

      const regRes = await workerFailover.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'p1-failover@keyleaf.dev',
            password: 'P1FailoverPassword!2026',
          }),
        }),
        env,
        ctx,
      );
      expect(regRes.status).toBe(201);
      const { accessToken, user } = (await regRes.json()) as {
        accessToken: string;
        user: { id: string };
      };

      const okRes = await workerFailover.fetch(
        new Request('https://api.keyleaf.dev/v1/synthesis/chunk_synthesis', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lectureId: 'lec-p1-rotate',
            transcriptHint: 'Failover on hung key',
            existingBlocks: [],
          }),
        }),
        env,
        ctx,
      );
      await Promise.all(pendingBg);

      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as { verbatimTranscript: string };
      expect(okBody.verbatimTranscript).toBe('Recovered via backup key');
      expect(abortedCount).toBe(1);
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[0]).not.toBe(seenKeys[1]);

      // Verify hung key was persisted to D1 with cooldown + HTTP_504, while backup key stayed healthy
      const keyRows = (
        await db
          .prepare(
            `SELECT id, label, status, last_error_code, cooldown_until, consecutive_errors, total_requests, total_errors
             FROM provider_api_keys ORDER BY created_at ASC`,
          )
          .all<Record<string, unknown>>()
      ).results;
      const cooledRow = keyRows.find((r) => r['status'] === 'cooldown');
      const healthyRow = keyRows.find((r) => r['status'] === 'healthy');
      expect(cooledRow).toBeDefined();
      expect(cooledRow!['last_error_code']).toBe('HTTP_504');
      expect(Number(cooledRow!['cooldown_until'])).toBeGreaterThan(FIXED_NOW);
      expect(Number(cooledRow!['consecutive_errors'])).toBe(1);
      expect(Number(cooledRow!['total_errors'])).toBe(1);
      expect(healthyRow).toBeDefined();
      expect(Number(healthyRow!['total_requests'])).toBe(1);

      // Scenario B: Fresh DB where BOTH keys hang -> 502 SYNTHESIS_UNAVAILABLE, quota refunded, sanitized error logged
      const dbAllHung = await SqliteD1TestDatabase.createMigrated();
      const envAllHung: WorkerEnv = { ...env, DB: dbAllHung };
      try {
        const seedPool2 = new GeminiKeyPool({
          store: new D1AdminStore(dbAllHung, { env: envAllHung, clock: () => FIXED_NOW }),
          env: envAllHung,
          runtime: new GeminiKeyPoolRuntime(),
          clock: () => FIXED_NOW,
        });
        await seedPool2.addKeys([
          { apiKey: keySecretA, label: 'Hung Alpha' },
          { apiKey: keySecretB, label: 'Hung Beta' },
        ]);

        const bg2: Promise<unknown>[] = [];
        const ctx2: ExecutionContextLike = { waitUntil: (p) => { bg2.push(p); } };
        let bothAborts = 0;

        const workerAllHung = createCloudBackboneWorker({
          clock: () => FIXED_NOW,
          logSink: () => {},
          upstreamTimeouts: { fastAttemptMs: 45, deepAttemptMs: 500 },
          fetchFn: createHangingAbortFetch({
            watchdogMs: 2_500,
            onAbort: () => {
              bothAborts += 1;
            },
          }),
        });

        const reg2 = (await (
          await workerAllHung.fetch(
            new Request('https://api.keyleaf.dev/v1/auth/register', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                email: 'p1-allhung@keyleaf.dev',
                password: 'P1AllHungPassword!2026',
              }),
            }),
            envAllHung,
            ctx2,
          )
        ).json()) as { accessToken: string; user: { id: string } };

        const failRes = await workerAllHung.fetch(
          new Request('https://api.keyleaf.dev/v1/synthesis/chunk_synthesis', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${reg2.accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              lectureId: 'lec-p1-allhung',
              transcriptHint: 'Both keys time out',
              existingBlocks: [],
            }),
          }),
          envAllHung,
          ctx2,
        );
        await Promise.all(bg2);

        expect(failRes.status).toBe(502);
        expect(((await failRes.json()) as { error: { code: string } }).error.code).toBe(
          'SYNTHESIS_UNAVAILABLE',
        );
        expect(bothAborts).toBe(2);

        // Monthly request quota MUST be refunded back to 0
        const userRow = await dbAllHung
          .prepare(`SELECT monthly_requests_used FROM users WHERE id = ?`)
          .bind(reg2.user.id)
          .first<{ monthly_requests_used: number }>();
        expect(userRow?.monthly_requests_used).toBe(0);

        // Sanitized error log recorded in server_error_logs without leaking API keys
        const errRows = (
          await dbAllHung
            .prepare(`SELECT status_code, error_code, route, summary FROM server_error_logs`)
            .all<Record<string, unknown>>()
        ).results;
        expect(errRows.length).toBeGreaterThanOrEqual(1);
        const synErr = errRows.find((r) => r['error_code'] === 'SYNTHESIS_UNAVAILABLE');
        expect(synErr).toBeDefined();
        expect(synErr!['status_code']).toBe(502);
        expect(synErr!['route']).toBe('/v1/synthesis/chunk_synthesis');
        expect(String(synErr!['summary'])).not.toContain(keySecretA);
        expect(String(synErr!['summary'])).not.toContain(keySecretB);
      } finally {
        dbAllHung.close();
      }
      // Keep unused variable assertion explicit for user.id
      expect(user.id.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test('Layer 1: synthesizeStream header-only timeout clears timer once SSE headers arrive so slow chunked body > fastAttemptMs completes without abort', async () => {
    let signalWasAborted = false;
    const encoder = new TextEncoder();

    const streamModule = new NoteSynthesisModule({
      geminiApiKey: 'AIzaTestP1SseHeaderOnlyKey1234567890',
      clock: () => FIXED_NOW,
      upstreamTimeouts: { fastAttemptMs: 150, deepAttemptMs: 500 },
      fetchFn: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            signalWasAborted = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });

          // Return 200 OK SSE headers immediately (5ms << 150ms fastAttemptMs), then stream 3 chunks over ~270ms (> 150ms)
          setTimeout(() => {
            const payload = JSON.stringify({
              verbatimTranscript: 'Slow streamed transcript completed intact',
              answerMd: null,
              citations: [],
              mutations: [],
            });
            const chunk1 = payload.slice(0, 25);
            const chunk2 = payload.slice(25, 60);
            const chunk3 = payload.slice(60);

            const bodyStream = new ReadableStream<Uint8Array>({
              async start(controller) {
                const emit = (text: string, includeUsage: boolean = false) => {
                  if (init?.signal?.aborted) {
                    controller.error(new Error('Stream aborted mid-body!'));
                    return;
                  }
                  const frame = {
                    candidates: [{ content: { parts: [{ text }] } }],
                    ...(includeUsage
                      ? { usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 } }
                      : {}),
                  };
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
                };
                await new Promise((r) => setTimeout(r, 90));
                emit(chunk1);
                await new Promise((r) => setTimeout(r, 90));
                emit(chunk2);
                await new Promise((r) => setTimeout(r, 90));
                emit(chunk3, true);
                controller.close();
              },
            });

            resolve(
              new Response(bodyStream, {
                status: 200,
                headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
              }),
            );
          }, 5);
        })) as typeof fetch,
    });

    let completedTranscript = '';
    const sseRes = await streamModule.synthesizeStream(
      {
        action: 'chunk_synthesis',
        lectureId: 'lec-p1-sse-slow',
        provider: 'gemini',
        transcriptHint: 'Slow SSE body test',
        existingBlocks: [],
      },
      (result) => {
        completedTranscript = result.verbatimTranscript;
      },
    );

    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(signalWasAborted).toBe(false);
    expect(completedTranscript).toBe('Slow streamed transcript completed intact');
    expect(sseText).toContain('event: delta');
    expect(sseText).toContain('event: transcript');
    expect(sseText).toContain('Slow streamed transcript completed intact');
    expect(sseText).toContain('event: done');
  });

  test('Layer 1: OpenAI safeUpstreamFetch aborts cleanly on hang past attempt timeout and throws 502 SYNTHESIS_UNAVAILABLE', async () => {
    let aborted = false;
    const openAiModule = new NoteSynthesisModule({
      openaiApiKey: 'sk-test-p1-openai-timeout',
      clock: () => FIXED_NOW,
      upstreamTimeouts: { fastAttemptMs: 45, deepAttemptMs: 500 },
      fetchFn: createHangingAbortFetch({
        watchdogMs: 2_500,
        onAbort: () => {
          aborted = true;
        },
      }),
    });

    let caughtErr: unknown = null;
    try {
      await openAiModule.synthesize({
        action: 'chunk_synthesis',
        lectureId: 'lec-p1-openai-hang',
        provider: 'openai_chat_input_audio',
        transcriptHint: 'OpenAI hang test',
        existingBlocks: [],
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(CloudApiError);
    expect((caughtErr as CloudApiError).status).toBe(502);
    expect((caughtErr as CloudApiError).code).toBe('SYNTHESIS_UNAVAILABLE');
    expect(aborted).toBe(true);
  });

  test('Layer 1: groundVisual and checkProviderHealth abort cleanly at fastAttemptMs on hung Gemini upstream', async () => {
    let visionAborts = 0;
    const validJpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const visionModule = new NoteSynthesisModule({
      geminiApiKey: 'AIzaTestP1GroundVisualHang1234567890',
      clock: () => FIXED_NOW,
      upstreamTimeouts: { fastAttemptMs: 45, deepAttemptMs: 500 },
      fetchFn: createHangingAbortFetch({
        watchdogMs: 2_500,
        onAbort: () => {
          visionAborts += 1;
        },
      }),
    });

    let visionErr: unknown = null;
    try {
      await visionModule.groundVisual({
        lectureId: 'lec-p1-vis-hang',
        mode: 'triage',
        frames: [{ mimeType: 'image/jpeg', base64: oracleToBase64(validJpegBytes), capturedAtMs: 1000 }],
      });
    } catch (err) {
      visionErr = err;
    }
    expect(visionErr).toBeInstanceOf(CloudApiError);
    expect((visionErr as CloudApiError).status).toBe(502);
    expect((visionErr as CloudApiError).code).toBe('SYNTHESIS_UNAVAILABLE');
    expect(visionAborts).toBe(1);

    // checkProviderHealth also aborts cleanly at probe timeout and returns synthetic 504 diagnostic
    let probeAborts = 0;
    const probeModule = new NoteSynthesisModule({
      geminiApiKey: 'AIzaTestP1HealthProbeHang12345678901',
      clock: () => FIXED_NOW,
      upstreamTimeouts: { fastAttemptMs: 45, deepAttemptMs: 500 },
      fetchFn: createHangingAbortFetch({
        watchdogMs: 2_500,
        onAbort: () => {
          probeAborts += 1;
        },
      }),
    });
    const probeRes = await probeModule.checkProviderHealth('gemini');
    expect(probeRes.ok).toBe(false);
    expect(probeRes.providerStatus).toBe(504);
    expect(probeRes.diagnostic?.hint).toBe('upstream_timeout');
    expect(probeAborts).toBe(1);
  });

  test('Layer 1: fetchWithHeaderTimeout propagates pre-aborted and mid-flight external AbortSignal without misclassifying as TimeoutError and removes listener on settle', async () => {
    // 1. Pre-aborted external signal rejects immediately with AbortError (NOT TimeoutError)
    const preAborted = new AbortController();
    preAborted.abort(new DOMException('Caller cancelled beforehand', 'AbortError'));
    let seenPreAbortedSignal = false;
    let preErr: unknown = null;
    try {
      await fetchWithHeaderTimeout(
        ((_url: RequestInfo | URL, init?: RequestInit) => {
          seenPreAbortedSignal = Boolean(init?.signal?.aborted);
          return Promise.reject(new DOMException('Aborted', 'AbortError'));
        }) as typeof fetch,
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
        { method: 'POST', signal: preAborted.signal },
        5_000,
      );
    } catch (err) {
      preErr = err;
    }
    expect(seenPreAbortedSignal).toBe(true);
    expect(preErr).toBeInstanceOf(Error);
    expect((preErr as Error).name).toBe('AbortError');

    // 2. Mid-flight external abort propagates cleanly AND cleans up abort listener in finally
    const midFlight = new AbortController();
    let addCalls = 0;
    let removeCalls = 0;
    const origAdd = midFlight.signal.addEventListener.bind(midFlight.signal);
    const origRemove = midFlight.signal.removeEventListener.bind(midFlight.signal);
    midFlight.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
      addCalls += 1;
      return origAdd(...args);
    }) as AbortSignal['addEventListener'];
    midFlight.signal.removeEventListener = ((
      ...args: Parameters<AbortSignal['removeEventListener']>
    ) => {
      removeCalls += 1;
      return origRemove(...args);
    }) as AbortSignal['removeEventListener'];

    let midErr: unknown = null;
    const midPromise = fetchWithHeaderTimeout(
      createHangingAbortFetch({ watchdogMs: 2_500 }),
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
      { method: 'POST', signal: midFlight.signal },
      5_000,
    ).catch((err) => {
      midErr = err;
    });

    midFlight.abort(new DOMException('Client disconnected', 'AbortError'));
    await midPromise;
    expect(midErr).toBeInstanceOf(Error);
    expect((midErr as Error).name).toBe('AbortError');
    expect(addCalls).toBe(1);
    expect(removeCalls).toBe(1);

    // 3. Successful fetch also removes external abort listener cleanly (zero leak)
    const okController = new AbortController();
    let okRemoveCalls = 0;
    const origOkRemove = okController.signal.removeEventListener.bind(okController.signal);
    okController.signal.removeEventListener = ((
      ...args: Parameters<AbortSignal['removeEventListener']>
    ) => {
      okRemoveCalls += 1;
      return origOkRemove(...args);
    }) as AbortSignal['removeEventListener'];

    const okRes = await fetchWithHeaderTimeout(
      (async () => new Response('ok', { status: 200 })) as typeof fetch,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent',
      { method: 'GET', signal: okController.signal },
      5_000,
    );
    expect(okRes.status).toBe(200);
    expect(okRemoveCalls).toBe(1);
  });
});

interface RecordedD1Roundtrip {
  kind: 'first' | 'all' | 'run' | 'batch';
  queries: string[];
}

/**
 * Test-only D1 counting proxy wrapping a real `SqliteD1TestDatabase` to measure exact
 * D1 network roundtrips (`first`, `all`, `run`, `batch`) without any test hooks in production code.
 */
class CountingD1Database implements D1DatabaseLike {
  readonly ops: RecordedD1Roundtrip[] = [];
  private readonly rawByProxy = new WeakMap<
    D1PreparedStatementLike,
    { raw: D1PreparedStatementLike; query: string }
  >();

  constructor(private readonly inner: SqliteD1TestDatabase) {}

  resetOps(): void {
    this.ops.length = 0;
  }

  private wrapStatement(raw: D1PreparedStatementLike, query: string): D1PreparedStatementLike {
    const ops = this.ops;
    const wrap = (nextRaw: D1PreparedStatementLike) => this.wrapStatement(nextRaw, query);
    const proxy: D1PreparedStatementLike = {
      bind: (...values: unknown[]) => wrap(raw.bind(...values)),
      first: <T = Record<string, unknown>>(colName?: string) => {
        ops.push({ kind: 'first', queries: [query] });
        return raw.first<T>(colName);
      },
      run: <T = Record<string, unknown>>() => {
        ops.push({ kind: 'run', queries: [query] });
        return raw.run<T>();
      },
      all: <T = Record<string, unknown>>() => {
        ops.push({ kind: 'all', queries: [query] });
        return raw.all<T>();
      },
    };
    this.rawByProxy.set(proxy, { raw, query });
    return proxy;
  }

  prepare(query: string): D1PreparedStatementLike {
    return this.wrapStatement(this.inner.prepare(query), query);
  }

  batch<T = Record<string, unknown>>(
    statements: readonly D1PreparedStatementLike[],
  ): Promise<D1ResultLike<T>[]> {
    const rawStatements: D1PreparedStatementLike[] = [];
    const queries: string[] = [];
    for (const stmt of statements) {
      const entry = this.rawByProxy.get(stmt);
      if (entry) {
        rawStatements.push(entry.raw);
        queries.push(entry.query);
      } else {
        rawStatements.push(stmt);
        queries.push('');
      }
    }
    this.ops.push({ kind: 'batch', queries });
    return this.inner.batch<T>(rawStatements);
  }

  exec(query: string): Promise<D1ExecResultLike> {
    return this.inner.exec(query);
  }
}

describe('P2: D1 Roundtrip Reduction — Batched Rate Limits & Isolate TTL Caches (6 -> 3 Roundtrips)', () => {
  test('Layer 1: enforceRateLimit batches synthesis (2 specs) and vision (3 specs) into 1 single db.batch() call, enforces 429 + Retry-After, and never burns longer buckets on short-window 429', async () => {
    const rawDb = await SqliteD1TestDatabase.createMigrated();
    const countingDb = new CountingD1Database(rawDb);
    const store = new D1AdminStore(countingDb, { clock: () => FIXED_NOW });
    const baseLimits = createDefaultSystemConfig(FIXED_NOW).rateLimits;

    try {
      // 1. Synthesis (2 specs: 1m + 1d) -> MUST use 1 single db.batch() and 0 individual first() calls
      countingDb.resetOps();
      await enforceRateLimit({
        group: 'synthesis',
        userId: 'u-p2-syn',
        clientIp: '203.0.113.10',
        store,
        rateLimits: { ...baseLimits, synthesisPerMin: 2, synthesisPerDay: 5 },
        nowMs: FIXED_NOW,
      });
      expect(countingDb.ops).toHaveLength(1);
      expect(countingDb.ops[0]!.kind).toBe('batch');
      expect(countingDb.ops[0]!.queries).toHaveLength(2);
      expect(countingDb.ops.filter((op) => op.kind === 'first')).toHaveLength(0);

      // 2nd synthesis call passes, 3rd hits 1m cap -> 429 RATE_LIMITED with retryAfterSeconds >= 1
      await enforceRateLimit({
        group: 'synthesis',
        userId: 'u-p2-syn',
        clientIp: '203.0.113.10',
        store,
        rateLimits: { ...baseLimits, synthesisPerMin: 2, synthesisPerDay: 5 },
        nowMs: FIXED_NOW,
      });
      countingDb.resetOps();
      let synErr: unknown = null;
      try {
        await enforceRateLimit({
          group: 'synthesis',
          userId: 'u-p2-syn',
          clientIp: '203.0.113.10',
          store,
          rateLimits: { ...baseLimits, synthesisPerMin: 2, synthesisPerDay: 5 },
          nowMs: FIXED_NOW,
        });
      } catch (err) {
        synErr = err;
      }
      expect(synErr).toBeInstanceOf(CloudApiError);
      expect((synErr as CloudApiError).status).toBe(429);
      expect((synErr as CloudApiError).code).toBe('RATE_LIMITED');
      expect((synErr as CloudApiError).retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(countingDb.ops).toHaveLength(1);
      expect(countingDb.ops[0]!.kind).toBe('batch');

      // 1d bucket MUST still be 2 (not 3!) after the 1m-blocked 3rd call
      const synDayRow = await rawDb
        .prepare(`SELECT request_count FROM rate_limit_buckets WHERE bucket_key = ?`)
        .bind('rl:syn:1d:u:u-p2-syn')
        .first<{ request_count: number }>();
      expect(synDayRow?.request_count).toBe(2);

      // Verify daily bucket enforcement independently in a later minute
      for (let m = 1; m <= 3; m += 1) {
        await enforceRateLimit({
          group: 'synthesis',
          userId: 'u-p2-syn',
          clientIp: '203.0.113.10',
          store,
          rateLimits: { ...baseLimits, synthesisPerMin: 2, synthesisPerDay: 5 },
          nowMs: FIXED_NOW + m * 61_000,
        });
      }
      let synDayErr: unknown = null;
      try {
        await enforceRateLimit({
          group: 'synthesis',
          userId: 'u-p2-syn',
          clientIp: '203.0.113.10',
          store,
          rateLimits: { ...baseLimits, synthesisPerMin: 2, synthesisPerDay: 5 },
          nowMs: FIXED_NOW + 4 * 61_000,
        });
      } catch (err) {
        synDayErr = err;
      }
      expect(synDayErr).toBeInstanceOf(CloudApiError);
      expect((synDayErr as CloudApiError).status).toBe(429);
      expect((synDayErr as CloudApiError).retryAfterSeconds).toBeGreaterThan(60);

      // 2. Vision (3 specs: 1m + 1h + 30d) -> MUST use 1 single db.batch() of 3 statements
      countingDb.resetOps();
      await enforceRateLimit({
        group: 'vision',
        userId: 'u-p2-vis',
        clientIp: '203.0.113.11',
        store,
        rateLimits: baseLimits,
        nowMs: FIXED_NOW,
      });
      expect(countingDb.ops).toHaveLength(1);
      expect(countingDb.ops[0]!.kind).toBe('batch');
      expect(countingDb.ops[0]!.queries).toHaveLength(3);
      expect(countingDb.ops.filter((op) => op.kind === 'first')).toHaveLength(0);

      const visRows = (
        await rawDb
          .prepare(`SELECT bucket_key, request_count FROM rate_limit_buckets WHERE bucket_key LIKE 'rl:vis:%:u:u-p2-vis'`)
          .all<{ bucket_key: string; request_count: number }>()
      ).results;
      expect(visRows).toHaveLength(3);
      expect(visRows.every((r) => r.request_count === 1)).toBe(true);

      // 3. Vision 1h cap suppression: when rl:vis:1h is at limit (90), enforceRateLimit throws 429
      // with 1h Retry-After AND does NOT increment rl:vis:30d in D1!
      const hourStart = Math.floor(FIXED_NOW / 3_600_000) * 3_600_000;
      await rawDb
        .prepare(
          `INSERT INTO rate_limit_buckets (bucket_key, window_start_ms, request_count, updated_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind('rl:vis:1h:u:u-p2-vis-1h', hourStart, 90, FIXED_NOW)
        .run();

      countingDb.resetOps();
      let visHourErr: unknown = null;
      try {
        await enforceRateLimit({
          group: 'vision',
          userId: 'u-p2-vis-1h',
          clientIp: '203.0.113.12',
          store,
          rateLimits: baseLimits,
          nowMs: FIXED_NOW,
        });
      } catch (err) {
        visHourErr = err;
      }
      expect(visHourErr).toBeInstanceOf(CloudApiError);
      expect((visHourErr as CloudApiError).status).toBe(429);
      expect((visHourErr as CloudApiError).code).toBe('RATE_LIMITED');
      expect((visHourErr as CloudApiError).retryAfterSeconds).toBeGreaterThan(60);
      expect(countingDb.ops).toHaveLength(1);
      expect(countingDb.ops[0]!.kind).toBe('batch');

      const vis30dRow = await rawDb
        .prepare(`SELECT request_count FROM rate_limit_buckets WHERE bucket_key = ?`)
        .bind('rl:vis:30d:u:u-p2-vis-1h')
        .first<{ request_count: number }>();
      expect(vis30dRow).toBeNull();

      // 4. Batch rollover on expired full bucket: prior window row at (limit + 5) resets cleanly to count=1
      const currentMinStart = Math.floor(FIXED_NOW / 60_000) * 60_000;
      const prevMinStart = currentMinStart - 60_000;
      const currentDayStart = Math.floor(FIXED_NOW / 86_400_000) * 86_400_000;
      const prevDayStart = currentDayStart - 86_400_000;
      await rawDb
        .prepare(
          `INSERT INTO rate_limit_buckets (bucket_key, window_start_ms, request_count, updated_at)
           VALUES (?, ?, ?, ?), (?, ?, ?, ?)`,
        )
        .bind(
          'rl:syn:1m:u:u-p2-rollover',
          prevMinStart,
          7,
          prevMinStart,
          'rl:syn:1d:u:u-p2-rollover',
          prevDayStart,
          10,
          prevDayStart,
        )
        .run();

      await enforceRateLimit({
        group: 'synthesis',
        userId: 'u-p2-rollover',
        clientIp: '203.0.113.13',
        store,
        rateLimits: { ...baseLimits, synthesisPerMin: 2, synthesisPerDay: 5 },
        nowMs: FIXED_NOW,
      });

      const rolledMinRow = await rawDb
        .prepare(`SELECT request_count, window_start_ms FROM rate_limit_buckets WHERE bucket_key = ?`)
        .bind('rl:syn:1m:u:u-p2-rollover')
        .first<{ request_count: number; window_start_ms: number }>();
      const rolledDayRow = await rawDb
        .prepare(`SELECT request_count, window_start_ms FROM rate_limit_buckets WHERE bucket_key = ?`)
        .bind('rl:syn:1d:u:u-p2-rollover')
        .first<{ request_count: number; window_start_ms: number }>();
      expect(rolledMinRow).toEqual({ request_count: 1, window_start_ms: currentMinStart });
      expect(rolledDayRow).toEqual({ request_count: 1, window_start_ms: currentDayStart });
    } finally {
      rawDb.close();
    }
  });

  test('Layer 1: D1AdminStore caches listModels({includeUsageStats:false}) & listProviderKeys("gemini") for 10s with defensive cloning, mutation invalidation, and TTL expiry', async () => {
    const rawDb = await SqliteD1TestDatabase.createMigrated();
    const countingDb = new CountingD1Database(rawDb);
    let nowMs = FIXED_NOW;
    const makeStore = () => new D1AdminStore(countingDb, { clock: () => nowMs });

    const countSelectsMatching = (table: string) =>
      countingDb.ops.filter(
        (op) =>
          (op.kind === 'all' || op.kind === 'first') &&
          op.queries.some((q) => /SELECT/i.test(q) && q.includes(table)),
      ).length;

    try {
      // Warm seeding once via a first read
      const initialModels = await makeStore().listModels({ includeUsageStats: false });
      expect(initialModels.length).toBeGreaterThanOrEqual(1);

      // 1. Two consecutive listModels({ includeUsageStats: false }) calls across fresh D1AdminStore instances
      // within 30s execute 0 additional SELECT * FROM ai_models queries!
      countingDb.resetOps();
      const firstRead = await makeStore().listModels({ includeUsageStats: false });
      const secondRead = await makeStore().listModels({ includeUsageStats: false });
      expect(countSelectsMatching('ai_models')).toBe(0);
      expect(secondRead).toEqual(firstRead);

      // Defensive clone: mutating returned model & its roles array must NOT corrupt cached state
      firstRead[0]!.displayName = 'MUTATED_BY_CALLER';
      firstRead[0]!.roles.push('deep');
      const thirdRead = await makeStore().listModels({ includeUsageStats: false });
      expect(thirdRead[0]!.displayName).not.toBe('MUTATED_BY_CALLER');
      expect(countSelectsMatching('ai_models')).toBe(0);

      // createModel invalidates cache immediately
      await makeStore().createModel({
        id: 'gemini-p2-cache-test',
        displayName: 'P2 Cache Test Model',
        provider: 'gemini',
        tier: 'balanced',
        roles: ['fast'],
        enabled: true,
        supportsAudio: true,
        supportsNativeOgg: true,
        supportsStreaming: true,
        priority: 50,
        maxContextTokens: 1_000_000,
        inputCostPer1mUsd: 0.2,
        outputCostPer1mUsd: 0.8,
        description: 'Cache invalidation test model',
        setAsDefaultFast: false,
        setAsDefaultDeep: false,
      });
      countingDb.resetOps();
      const afterCreate = await makeStore().listModels({ includeUsageStats: false });
      expect(afterCreate.some((m) => m.id === 'gemini-p2-cache-test')).toBe(true);
      expect(countSelectsMatching('ai_models')).toBe(1);

      // updateModel invalidates cache immediately
      await makeStore().updateModel('gemini-p2-cache-test', { displayName: 'Updated P2 Model' });
      const afterUpdate = await makeStore().listModels({ includeUsageStats: false });
      expect(afterUpdate.find((m) => m.id === 'gemini-p2-cache-test')?.displayName).toBe('Updated P2 Model');

      // setDefaultModel invalidates cache immediately
      await makeStore().setDefaultModel('gemini-p2-cache-test', 'fast');
      const afterDefault = await makeStore().listModels({ includeUsageStats: false });
      expect(afterDefault.find((m) => m.id === 'gemini-p2-cache-test')?.isDefaultFast).toBe(true);

      // Switch default back & deleteModel invalidates cache immediately
      await makeStore().setDefaultModel(initialModels[0]!.id, 'fast');
      await makeStore().deleteModel('gemini-p2-cache-test');
      const afterDelete = await makeStore().listModels({ includeUsageStats: false });
      expect(afterDelete.some((m) => m.id === 'gemini-p2-cache-test')).toBe(false);

      // TTL expiry: advancing clock by 10_001ms (aligned with 10s system_config TTL) forces a fresh D1 read
      countingDb.resetOps();
      await makeStore().listModels({ includeUsageStats: false });
      expect(countSelectsMatching('ai_models')).toBe(0);
      nowMs += 10_001;
      await makeStore().listModels({ includeUsageStats: false });
      expect(countSelectsMatching('ai_models')).toBe(1);

      // 2. Provider keys cache: 2 reads within 10s execute only 1 SELECT FROM provider_api_keys
      countingDb.resetOps();
      const keys1 = await makeStore().listProviderKeys('gemini');
      const keys2 = await makeStore().listProviderKeys('gemini');
      expect(keys1).toEqual([]);
      expect(keys2).toEqual([]);
      expect(countSelectsMatching('provider_api_keys')).toBe(1);

      // createProviderKey invalidates cache immediately
      await makeStore().createProviderKey({
        id: 'gkey_p2_cache_1',
        provider: 'gemini',
        label: 'P2 Key 1',
        maskedHint: 'AIza...p201',
        keyFingerprint: 'a'.repeat(64),
        encryptedSecret: 'v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB',
        enabled: true,
        weight: 1,
        status: 'healthy',
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      countingDb.resetOps();
      const afterKeyCreate = await makeStore().listProviderKeys('gemini');
      expect(afterKeyCreate).toHaveLength(1);
      expect(afterKeyCreate[0]!.label).toBe('P2 Key 1');
      expect(countSelectsMatching('provider_api_keys')).toBe(1);

      // hasEnabledUsableProviderKey reuses warm providerKeysCache with 0 extra SELECTs
      countingDb.resetOps();
      expect(await makeStore().hasEnabledUsableProviderKey('gemini')).toBe(true);
      expect(countSelectsMatching('provider_api_keys')).toBe(0);

      // Defensive clone on listProviderKeys
      countingDb.resetOps();
      afterKeyCreate[0]!.label = 'MUTATED_KEY';
      const clonedKeyRead = await makeStore().listProviderKeys('gemini');
      expect(clonedKeyRead[0]!.label).toBe('P2 Key 1');
      expect(countSelectsMatching('provider_api_keys')).toBe(0);

      // Healthy in-place updateProviderKeyStats keeps cache warm AND updates totalRequests / ewmaLatencyMs
      await makeStore().updateProviderKeyStats('gkey_p2_cache_1', {
        status: 'healthy',
        cooldownUntil: null,
        consecutiveErrors: 0,
        lastErrorCode: null,
        lastUsedAt: nowMs + 5,
        lastLatencyMs: 320,
        ewmaLatencyMs: 320,
        requestsDelta: 1,
        errorsDelta: 0,
        updatedAt: nowMs + 5,
      });
      countingDb.resetOps();
      const afterHealthyStat = await makeStore().listProviderKeys('gemini');
      expect(countSelectsMatching('provider_api_keys')).toBe(0);
      expect(afterHealthyStat[0]!.totalRequests).toBe(1);
      expect(afterHealthyStat[0]!.ewmaLatencyMs).toBe(320);

      // updateProviderKey invalidates cache immediately
      await makeStore().updateProviderKey('gkey_p2_cache_1', {
        label: 'Renamed P2 Key',
        updatedAt: nowMs + 10,
      });
      const afterKeyUpdate = await makeStore().listProviderKeys('gemini');
      expect(afterKeyUpdate[0]!.label).toBe('Renamed P2 Key');

      // Failure stat update (cooldown / errorsDelta > 0) invalidates cache immediately
      await makeStore().updateProviderKeyStats('gkey_p2_cache_1', {
        status: 'cooldown',
        cooldownUntil: nowMs + 15_000,
        consecutiveErrors: 1,
        lastErrorCode: 'HTTP_504',
        lastUsedAt: nowMs + 20,
        requestsDelta: 0,
        errorsDelta: 1,
        updatedAt: nowMs + 20,
      });
      countingDb.resetOps();
      const afterKeyFail = await makeStore().listProviderKeys('gemini');
      expect(afterKeyFail[0]!.status).toBe('cooldown');
      expect(afterKeyFail[0]!.lastErrorCode).toBe('HTTP_504');
      expect(countSelectsMatching('provider_api_keys')).toBe(1);

      // Recovery transition (cached 'cooldown' -> 'healthy') invalidates cache so fresh DB state is read
      await makeStore().updateProviderKeyStats('gkey_p2_cache_1', {
        status: 'healthy',
        cooldownUntil: null,
        consecutiveErrors: 0,
        lastErrorCode: null,
        lastUsedAt: nowMs + 30,
        lastLatencyMs: 210,
        ewmaLatencyMs: 287,
        requestsDelta: 1,
        errorsDelta: 0,
        updatedAt: nowMs + 30,
      });
      countingDb.resetOps();
      const afterKeyRecover = await makeStore().listProviderKeys('gemini');
      expect(afterKeyRecover[0]!.status).toBe('healthy');
      expect(afterKeyRecover[0]!.consecutiveErrors).toBe(0);
      expect(afterKeyRecover[0]!.lastErrorCode).toBeNull();
      expect(countSelectsMatching('provider_api_keys')).toBe(1);

      // TTL expiry for provider_api_keys (10_001ms aligned with 10s system_config TTL)
      countingDb.resetOps();
      await makeStore().listProviderKeys('gemini');
      expect(countSelectsMatching('provider_api_keys')).toBe(0);
      nowMs += 10_001;
      await makeStore().listProviderKeys('gemini');
      expect(countSelectsMatching('provider_api_keys')).toBe(1);

      // deleteProviderKey invalidates cache immediately
      await makeStore().deleteProviderKey('gkey_p2_cache_1');
      const afterKeyDelete = await makeStore().listProviderKeys('gemini');
      expect(afterKeyDelete).toHaveLength(0);
    } finally {
      rawDb.close();
    }
  });

  test('Layer 1: generation guard prevents in-flight async SELECT from repopulating stale modelsCatalogCache or providerKeysCache after a concurrent write', async () => {
    const rawDb = await SqliteD1TestDatabase.createMigrated();
    let nowMs = FIXED_NOW;

    let releaseModelsSelect: (() => void) | null = null;
    let holdNextModelsSelect = false;
    let modelsSelectPausedResolve: (() => void) | null = null;
    let modelsSelectPaused = new Promise<void>((r) => {
      modelsSelectPausedResolve = r;
    });

    let releaseKeysSelect: (() => void) | null = null;
    let holdNextKeysSelect = false;
    let keysSelectPausedResolve: (() => void) | null = null;
    let keysSelectPaused = new Promise<void>((r) => {
      keysSelectPausedResolve = r;
    });

    // Test-only D1 wrapper that pauses a single targeted SELECT to deterministically reproduce
    // an async read-vs-write race without sleep timers.
    const rawByProxy = new WeakMap<D1PreparedStatementLike, D1PreparedStatementLike>();
    const wrapStmt = (raw: D1PreparedStatementLike, query: string): D1PreparedStatementLike => {
      const proxy: D1PreparedStatementLike = {
        bind: (...values: unknown[]) => wrapStmt(raw.bind(...values), query),
        first: <T = Record<string, unknown>>(colName?: string) => raw.first<T>(colName),
        run: <T = Record<string, unknown>>() => raw.run<T>(),
        all: async <T = Record<string, unknown>>() => {
          const result = await raw.all<T>();
          if (holdNextModelsSelect && /SELECT \* FROM ai_models/i.test(query)) {
            holdNextModelsSelect = false;
            modelsSelectPausedResolve?.();
            await new Promise<void>((resolve) => {
              releaseModelsSelect = resolve;
            });
          } else if (holdNextKeysSelect && /SELECT \* FROM provider_api_keys/i.test(query)) {
            holdNextKeysSelect = false;
            keysSelectPausedResolve?.();
            await new Promise<void>((resolve) => {
              releaseKeysSelect = resolve;
            });
          }
          return result;
        },
      };
      rawByProxy.set(proxy, raw);
      return proxy;
    };

    const raceDb: D1DatabaseLike = {
      prepare: (query: string) => wrapStmt(rawDb.prepare(query), query),
      batch: <T = Record<string, unknown>>(stmts: readonly D1PreparedStatementLike[]) =>
        rawDb.batch<T>(stmts.map((s) => rawByProxy.get(s) ?? s)),
      exec: (query: string) => rawDb.exec(query),
    };

    const makeStore = () => new D1AdminStore(raceDb, { clock: () => nowMs });

    try {
      // Prime ensureSeeded once, then advance clock well past TTL so the next read executes a fresh SELECT
      await makeStore().listModels({ includeUsageStats: false });
      nowMs += 60_000;

      // 1. Models cache race: start stale SELECT -> concurrently createModel -> finish stale SELECT -> next read MUST see new model!
      holdNextModelsSelect = true;
      const staleModelsPromise = makeStore().listModels({ includeUsageStats: false });
      await modelsSelectPaused;

      await makeStore().createModel({
        id: 'gemini-race-winner',
        displayName: 'Race Winner Model',
        provider: 'gemini',
        tier: 'fast',
        roles: ['fast'],
        enabled: true,
        supportsAudio: true,
        supportsNativeOgg: true,
        supportsStreaming: true,
        priority: 40,
        maxContextTokens: 1_000_000,
        inputCostPer1mUsd: 0.1,
        outputCostPer1mUsd: 0.4,
        description: 'Created while stale SELECT was in flight',
        setAsDefaultFast: false,
        setAsDefaultDeep: false,
      });

      releaseModelsSelect!();
      const staleModels = await staleModelsPromise;
      expect(staleModels.some((m) => m.id === 'gemini-race-winner')).toBe(false);

      const postRaceModels = await makeStore().listModels({ includeUsageStats: false });
      expect(postRaceModels.some((m) => m.id === 'gemini-race-winner')).toBe(true);

      // 2. Provider keys cache race: start stale SELECT -> concurrently createProviderKey -> finish stale SELECT -> next read MUST see new key!
      holdNextKeysSelect = true;
      const staleKeysPromise = makeStore().listProviderKeys('gemini');
      await keysSelectPaused;

      await makeStore().createProviderKey({
        id: 'gkey_race_winner',
        provider: 'gemini',
        label: 'Race Winner Key',
        maskedHint: 'AIza...race',
        keyFingerprint: 'b'.repeat(64),
        encryptedSecret: 'v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBB',
        enabled: true,
        weight: 1,
        status: 'healthy',
        createdAt: nowMs,
        updatedAt: nowMs,
      });

      releaseKeysSelect!();
      const staleKeys = await staleKeysPromise;
      expect(staleKeys).toHaveLength(0);

      const postRaceKeys = await makeStore().listProviderKeys('gemini');
      expect(postRaceKeys).toHaveLength(1);
      expect(postRaceKeys[0]!.id).toBe('gkey_race_winner');
    } finally {
      rawDb.close();
    }
  });

  test('Layer 2: warm POST /v1/synthesis/chunk_synthesis cuts pre-Gemini D1 roundtrips from 6 to <= 3 (0 ai_models, 0 provider_api_keys, 0 system_config, 1 rate_limit batch)', async () => {
    const rawDb = await SqliteD1TestDatabase.createMigrated();
    const countingDb = new CountingD1Database(rawDb);
    const privateJwkJson = await generateTestEs256PrivateJwkJson('p2-e2e-kid');
    let nowMs = FIXED_NOW;
    const env: WorkerEnv = {
      DB: countingDb,
      AUTH_JWT_PRIVATE_JWK: privateJwkJson,
      AUTH_JWT_ISSUER: 'https://auth.keyleaf.test/v1/auth',
      ALLOWED_ORIGINS: 'https://app.keyleaf.dev',
      KEY_ENCRYPTION_SECRET: 'p2-vault-master-secret-32-chars-ok',
    };

    try {
      // Seed 1 encrypted DB Gemini key so provider_api_keys path is genuinely exercised
      const seedPool = new GeminiKeyPool({
        store: new D1AdminStore(countingDb, { env, clock: () => nowMs }),
        env,
        runtime: new GeminiKeyPoolRuntime(),
        clock: () => nowMs,
      });
      await seedPool.addKeys([{ apiKey: 'AIzaTestP2WarmRoundtripKey1234567890', label: 'Warm Key' }]);

      let preGeminiOpsSnapshot: RecordedD1Roundtrip[] = [];
      const worker = createCloudBackboneWorker({
        clock: () => nowMs,
        logSink: () => {},
        fetchFn: (async () => {
          preGeminiOpsSnapshot = [...countingDb.ops];
          return makeGeminiOkResponse('Warm D1 synthesis response');
        }) as typeof fetch,
      });

      const pendingBg: Promise<unknown>[] = [];
      const ctx: ExecutionContextLike = {
        waitUntil: (p) => {
          pendingBg.push(p);
        },
      };

      const regRes = await worker.fetch(
        new Request('https://api.keyleaf.dev/v1/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'p2-warm@keyleaf.dev',
            password: 'P2WarmPassword!2026',
          }),
        }),
        env,
        ctx,
      );
      expect(regRes.status).toBe(201);
      const { accessToken } = (await regRes.json()) as { accessToken: string };
      await Promise.all(pendingBg.splice(0));

      const makeSynthesisReq = (lectureId: string) =>
        new Request('https://api.keyleaf.dev/v1/synthesis/chunk_synthesis', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lectureId,
            transcriptHint: 'Warm synthesis chunk',
            existingBlocks: [],
          }),
        });

      // Request 1 (warms isolate caches: system_config, ai_models, provider_api_keys)
      const res1 = await worker.fetch(makeSynthesisReq('lec-p2-1'), env, ctx);
      expect(res1.status).toBe(200);
      await Promise.all(pendingBg.splice(0));

      // Request 2 (warm cache, 1 second later — within 10s system_config TTL & 30s catalog/keys TTL)
      nowMs += 1_000;
      countingDb.resetOps();
      preGeminiOpsSnapshot = [];

      const res2 = await worker.fetch(makeSynthesisReq('lec-p2-2'), env, ctx);
      expect(res2.status).toBe(200);
      await Promise.all(pendingBg.splice(0));

      const opsMentioning = (table: string) =>
        preGeminiOpsSnapshot.filter((op) => op.queries.some((q) => q.includes(table)));

      // ZERO cached control-plane SELECTs on warm request
      expect(opsMentioning('ai_models')).toHaveLength(0);
      expect(opsMentioning('provider_api_keys')).toHaveLength(0);
      expect(opsMentioning('system_config')).toHaveLength(0);

      // Rate-limit buckets MUST execute in 1 single db.batch() (0 individual first() calls)
      const rlOps = opsMentioning('rate_limit_buckets');
      expect(rlOps).toHaveLength(1);
      expect(rlOps[0]!.kind).toBe('batch');

      // Total pre-Gemini D1 roundtrips cut from 6 -> 3 (users SELECT + rate_limit batch + reserve UPDATE)
      expect(preGeminiOpsSnapshot.length).toBeLessThanOrEqual(3);
    } finally {
      rawDb.close();
    }
  });
});
