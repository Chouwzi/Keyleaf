import { describe, expect, test } from 'bun:test';
import { D1AdminStore } from '../src/d1Storage';
import { GeminiKeyPool, GeminiKeyPoolRuntime } from '../src/geminiKeyPool';
import { createCloudBackboneWorker } from '../src/index';
import {
  hasAudiblePcm16WaveSpeech,
  MAX_WAV_AUDIO_BYTES,
  NoteSynthesisModule,
} from '../src/noteSynthesis';
import {
  base64ToBytes,
  bytesToBase64,
  CloudApiError,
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

    // CPU budget regression guard on a realistic 650 KB WAV buffer
    const wav650Kb = buildPcm16Wav({ durationSec: 20.5, speechWindowsSec: [[0.2, 1.0]] });
    const startMs = performance.now();
    const b64 = bytesToBase64(wav650Kb);
    const decoded = base64ToBytes(b64, true);
    const elapsedMs = performance.now() - startMs;

    expect(decoded).not.toBeNull();
    expect(decoded!.byteLength).toBe(wav650Kb.byteLength);
    expect(elapsedMs).toBeLessThan(15);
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
  const watchdogMs = params.watchdogMs ?? 250;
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
      upstreamTimeouts: { fastAttemptMs: 45, deepAttemptMs: 120 },
      fetchFn: createHangingAbortFetch({
        watchdogMs: 300,
        onCall: (url) => attemptedUrls.push(url),
        onAbort: () => {
          abortCount += 1;
        },
      }),
    });

    const startMs = performance.now();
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
    const elapsedMs = performance.now() - startMs;

    expect(caughtErr).toBeInstanceOf(CloudApiError);
    expect((caughtErr as CloudApiError).status).toBe(502);
    expect((caughtErr as CloudApiError).code).toBe('SYNTHESIS_UNAVAILABLE');
    expect(abortCount).toBe(1);
    expect(attemptedUrls).toHaveLength(1);
    expect(elapsedMs).toBeLessThan(200);

    // Deep actions (polish / rebuild) use deepAttemptMs (120ms), so a 70ms upstream response succeeds
    // instead of prematurely aborting at fastAttemptMs (45ms).
    const slowDeepModule = new NoteSynthesisModule({
      geminiApiKey: 'AIzaTestP1DeepBudgetKey12345678901234',
      clock: () => FIXED_NOW,
      upstreamTimeouts: { fastAttemptMs: 45, deepAttemptMs: 140 },
      fetchFn: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(makeGeminiOkResponse('Deep polish succeeded')), 70);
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
              watchdogMs: 300,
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
          upstreamTimeouts: { fastAttemptMs: 45, deepAttemptMs: 120 },
          fetchFn: createHangingAbortFetch({
            watchdogMs: 300,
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
      upstreamTimeouts: { fastAttemptMs: 50, deepAttemptMs: 100 },
      fetchFn: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            signalWasAborted = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });

          // Return 200 OK SSE headers quickly (10ms < 50ms fastAttemptMs), then stream body over ~135ms (> 50ms)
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
                await new Promise((r) => setTimeout(r, 45));
                emit(chunk1);
                await new Promise((r) => setTimeout(r, 45));
                emit(chunk2);
                await new Promise((r) => setTimeout(r, 45));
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
          }, 10);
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
      upstreamTimeouts: { fastAttemptMs: 45, deepAttemptMs: 100 },
      fetchFn: createHangingAbortFetch({
        watchdogMs: 300,
        onAbort: () => {
          aborted = true;
        },
      }),
    });

    const startMs = performance.now();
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
    const elapsedMs = performance.now() - startMs;

    expect(caughtErr).toBeInstanceOf(CloudApiError);
    expect((caughtErr as CloudApiError).status).toBe(502);
    expect((caughtErr as CloudApiError).code).toBe('SYNTHESIS_UNAVAILABLE');
    expect(aborted).toBe(true);
    expect(elapsedMs).toBeLessThan(200);
  });
});
