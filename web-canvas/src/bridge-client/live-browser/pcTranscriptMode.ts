import type { AppSettings } from '../types';
import { readBoundedBodyText } from '../../shared/boundedBodyText';
import {
  DEFAULT_TRANSCRIPT_LANGUAGE,
  normalizeTranscriptLanguage,
  toSpeechModelLanguage,
  TRANSCRIPT_LANGUAGES,
} from '../../shared/transcriptLanguage';

/**
 * Transcript mode: speech is turned into text in the browser (Web Speech API)
 * or by the configured server's speech-to-text endpoint, and the AI model only
 * structures that text into notes. This is what lets a text-only model work,
 * because no audio is ever sent to the note model.
 */

export type TranscriptSource = 'webspeech' | 'api' | null;

/** A model whose name marks it as able to hear audio itself. */
const AUDIO_CAPABLE_MODEL = /gemini|audio|omni|whisper|voxtral/i;

/** Server-side speech-to-text model used when the browser cannot listen. */
export const STT_MODEL = 'whisper-1';

export { DEFAULT_TRANSCRIPT_LANGUAGE, normalizeTranscriptLanguage, TRANSCRIPT_LANGUAGES };

type SpeechGlobal = {
  SpeechRecognition?: { prototype: object };
  webkitSpeechRecognition?: { prototype: object };
  __enableSpeechPreviewInWebdriver?: boolean;
};

function readSpeechCtor(): unknown {
  const g = globalThis as unknown as SpeechGlobal & {
    window?: { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
  };
  return (
    g.SpeechRecognition ??
    g.webkitSpeechRecognition ??
    g.window?.SpeechRecognition ??
    g.window?.webkitSpeechRecognition
  );
}

export function hasSpeechRecognition(): boolean {
  const g = globalThis as unknown as SpeechGlobal;
  // Automated browsers cannot grant microphone recognition, so the caller is
  // told there is none unless a test opts in explicitly.
  if (typeof navigator !== 'undefined' && navigator.webdriver === true && !g.__enableSpeechPreviewInWebdriver) {
    return false;
  }
  return typeof readSpeechCtor() === 'function';
}

/** Chrome builds that can feed a MediaStreamTrack (shared-tab audio) into recognition. */
export function speechSupportsTrack(): boolean {
  const Ctor = readSpeechCtor() as { prototype?: object } | undefined;
  return Boolean(Ctor?.prototype && 'processLocally' in Ctor.prototype);
}

/**
 * Chooses where the transcript comes from.
 *
 * null: the model hears audio itself, so audio is sent as before.
 * webspeech: browser recognition, from the mic or a shared tab.
 * api: the server's speech-to-text endpoint, for shared tabs on browsers that
 *      cannot hand a track to recognition.
 */
export function pickTranscriptSource(
  settings: AppSettings,
  mode: 'mic' | 'meeting',
): TranscriptSource {
  if (AUDIO_CAPABLE_MODEL.test(settings.liveModel)) return null;
  if (!hasSpeechRecognition()) {
    if (typeof window === 'undefined' || navigator.webdriver) return null;
    return 'api';
  }
  return mode === 'meeting' && !speechSupportsTrack() ? 'api' : 'webspeech';
}

/** Server answers are capped so a hostile or broken endpoint cannot exhaust memory. */
const MAX_STT_RESPONSE_BYTES = 256 * 1024;
const MAX_STT_UPLOAD_BYTES = 12 * 1024 * 1024;

/** Hosts that name this machine; only they serve the local dev proxy. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isLocalPage(): boolean {
  if (typeof window === 'undefined') return false;
  const protocol = window.location?.protocol ?? '';
  if (!protocol.startsWith('http')) return false;
  return LOOPBACK_HOSTS.has(window.location.hostname);
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/**
 * Builds the speech endpoint from the saved server address. The address is
 * required to be an absolute http(s) URL, so a blank or relative value can
 * never quietly resolve to this page's own origin and receive the access
 * credentials and the recorded audio.
 */
function resolveAudioUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!base) throw new Error('Enter a valid server address.');
  let parsed: URL;
  try {
    parsed = new URL(`${base.endsWith('/v1') ? base : `${base}/v1`}/audio/transcriptions`);
  } catch {
    throw new Error('Enter a valid server address.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Enter a valid server address.');
  }
  if (parsed.username || parsed.password) throw new Error('Enter a valid server address.');
  return parsed.toString();
}

function buildSttHeaders(settings: AppSettings, contentType: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': contentType };
  if (settings.apiKey.trim()) headers.Authorization = `Bearer ${settings.apiKey.trim()}`;
  // The same Cloudflare Access pair the note model uses, so a protected
  // gateway accepts the speech request too.
  if (settings.cfAccessClientId.trim()) {
    headers['CF-Access-Client-Id'] = settings.cfAccessClientId.trim();
  }
  if (settings.cfAccessClientSecret.trim()) {
    headers['CF-Access-Client-Secret'] = settings.cfAccessClientSecret.trim();
  }
  return headers;
}

/**
 * Turns one recorded clip into text through the configured server. The clip
 * travels as a multipart body; through the dev proxy it is base64 encoded, and
 * directly it is sent as the multipart body itself.
 */
export async function transcribeWav(
  settings: AppSettings,
  wav: Uint8Array,
  lang: string = DEFAULT_TRANSCRIPT_LANGUAGE,
): Promise<string> {
  const language = normalizeTranscriptLanguage(lang);
  if (wav.byteLength === 0) return '';
  if (wav.byteLength > MAX_STT_UPLOAD_BYTES) {
    throw new Error('This recording is too long to transcribe in one part.');
  }
  const url = resolveAudioUrl(settings.baseUrl);

  const fd = new FormData();
  fd.append('file', new Blob([wav as BlobPart], { type: 'audio/wav' }), 'chunk.wav');
  fd.append('model', STT_MODEL);
  // Whisper and most speech routes read ISO-639-1 (`vi`, `en`), not the full
  // browser tag (`vi-VN`, `en-US`); send the short code they expect.
  fd.append('language', toSpeechModelLanguage(language));
  const encoded = new Response(fd);
  const body = await encoded.arrayBuffer();
  const headers = buildSttHeaders(settings, encoded.headers.get('content-type') ?? 'multipart/form-data');

  let res: Response | null = null;
  // The dev proxy exists only on this machine. Never send the credentials and
  // the clip to a public origin that happens to serve this page.
  if (isLocalPage()) {
    try {
      res = await fetch('/__ai_proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetUrl: url, headers, bodyBase64: toBase64(body) }),
      });
      if (res.status === 404 && res.headers.get('x-keyleaf-proxy') !== '1') res = null;
    } catch {
      res = null;
    }
  }
  res ??= await fetch(url, { method: 'POST', headers, body });

  const raw = await readBoundedBodyText(res, MAX_STT_RESPONSE_BYTES);
  if (raw === null) throw new Error('stt response too large');
  if (!res.ok) throw new Error(`stt ${res.status}`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Some speech servers answer with the plain transcript.
    return raw.trim();
  }
  if (!parsed || typeof parsed !== 'object') return raw.trim();
  const text = (parsed as { text?: unknown }).text;
  return typeof text === 'string' ? text.trim() : '';
}

/** One stride of speech: the text plus the moment it was spoken. */
export interface TranscriptSegment {
  text: string;
  startMs: number;
  endMs: number;
}

/**
 * Groups short final phrases into one model request, by size or by time, so a
 * fast speaker does not create one request per phrase.
 */
export class TranscriptBatcher {
  private parts: string[] = [];
  private startMs = 0;
  private lastMs = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private length = 0;
  private readonly maxChars: number;
  private readonly maxWaitMs: number;
  private readonly onFlush: (segment: TranscriptSegment) => void;

  constructor(
    onFlush: (segment: TranscriptSegment) => void,
    options: { maxChars?: number; maxWaitMs?: number } = {},
  ) {
    this.onFlush = onFlush;
    this.maxChars = Math.max(1, options.maxChars ?? 160);
    this.maxWaitMs = Math.max(0, options.maxWaitMs ?? 6000);
  }

  push(text: string, nowMs: number, startMs?: number): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.parts.length === 0) {
      this.startMs = Math.max(0, startMs ?? nowMs - 1500);
      this.timer = setTimeout(() => this.flush(this.lastMs), this.maxWaitMs);
    }
    this.lastMs = Math.max(this.lastMs, nowMs);
    this.parts.push(trimmed);
    this.length += trimmed.length + 1;
    if (this.length >= this.maxChars) this.flush(nowMs);
  }

  /**
   * Hands over everything waiting. `_nowMs` is kept in the signature for
   * callers that flush at a known moment, but the end time is the last word
   * actually added, so a stretch of speech keeps the time it was spoken even
   * when the flush happens later.
   */
  flush(_nowMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.parts.length === 0) return;
    const text = this.parts.join(' ');
    const startMs = this.startMs;
    // End at the last word actually added, so a stretch of speech keeps the
    // moment it was spoken even when the flush happens later.
    const endMs = Math.max(startMs, this.lastMs, 0);
    this.parts = [];
    this.length = 0;
    this.onFlush({ text, startMs, endMs: Math.max(endMs, 0) });
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.parts = [];
    this.length = 0;
  }
}

/**
 * While a request is in flight, new text is merged into the newest waiting
 * chunk instead of adding another request, so a slow server cannot build an
 * endless backlog. `inFlight` is how many chunks at the front of the queue are
 * already being processed.
 */
export function coalesceTextChunk<T extends { lectureId: string; text?: string; endMs: number }>(
  queue: T[],
  lectureId: string,
  text: string,
  endMs: number,
  inFlight: number,
): boolean {
  const tail = queue[queue.length - 1];
  if (queue.length <= inFlight || !tail || tail.text === undefined || tail.lectureId !== lectureId) {
    return false;
  }
  tail.text = `${tail.text} ${text}`;
  tail.endMs = endMs;
  return true;
}

/** The queue item shape both hosts use for a stretch of speech turned into text. */
export interface QueuedTranscriptChunk {
  lectureId: string;
  wavBytes: Uint8Array;
  startMs: number;
  endMs: number;
  retries: number;
  text?: string;
}

/**
 * Adds a stretch of speech to the note queue, merging it into the waiting tail
 * when that is possible so a slow server is not handed one request per phrase.
 */
export function enqueueTranscriptChunk<T extends QueuedTranscriptChunk>(
  queue: T[],
  lectureId: string,
  segment: TranscriptSegment,
  inFlight: number,
): void {
  const { text, startMs, endMs } = segment;
  if (coalesceTextChunk(queue, lectureId, text, endMs, inFlight)) return;
  queue.push({ lectureId, wavBytes: new Uint8Array(0), startMs, endMs, retries: 0, text } as T);
}

/** Minimum characters of new speech before a stride is handed to the model. */
export const TRANSCRIPT_STRIDE_CHARS = 160;

/**
 * How many recorded clips may pass without any browser text before the server
 * takes over transcription. This is what keeps a lecture from losing its notes
 * when recognition is advertised but produces nothing.
 */
export const SILENT_CLIPS_BEFORE_FALLBACK = 3;

export interface TranscriptFeed {
  /** Receives browser recognition output while the lecture is being recorded. */
  onSpeechText?: (text: string, isFinal: boolean) => void;
  /** Receives a recorded clip that must be transcribed by the server. */
  onChunk: (chunk: { wavBytes: Uint8Array; startMs: number; endMs: number }) => void;
  flush: (nowMs: number) => void;
  /**
   * Stops capture: waits for clips already being read, then hands over the text
   * they produced, so the last words of a lecture are not dropped.
   */
  drain: (nowMs: number) => Promise<void>;
  dispose: () => void;
}

/**
 * Stops a feed after the recorder has closed: waits for clips still being read,
 * hands their text to the queue, then releases the feed. Both hosts call this
 * from their stop path so the last words of a lecture are never dropped, and so
 * the two hosts cannot drift apart.
 */
export async function drainTranscriptFeed(
  feed: TranscriptFeed,
  elapsedMs: number,
  nowMs: number,
  onSettled?: () => void,
): Promise<void> {
  try {
    await feed.drain(Math.max(elapsedMs, nowMs));
  } finally {
    feed.dispose();
    onSettled?.();
  }
}

/**
 * Connects a transcript source to the batcher. Browser recognition reports the
 * whole text of its current session, so only the part not sent yet is
 * forwarded; the model then sees each stretch of speech roughly once instead
 * of the whole session on every update.
 */
export function createTranscriptFeed(
  source: Exclude<TranscriptSource, null>,
  settings: AppSettings,
  deps: {
    language: string;
    isActive: () => boolean;
    getElapsedMs: () => number;
    onText: (segment: TranscriptSegment) => void;
    onError: (message: string) => void;
  },
): TranscriptFeed {
  const batcher = new TranscriptBatcher(deps.onText, { maxChars: TRANSCRIPT_STRIDE_CHARS });
  let consumed = 0;
  let latest = '';
  /** True once the recogniser has marked its current run as finished. */
  let lastWasFinal = false;
  /** When the previous stride was handed over, or -1 before the first one. */
  let lastPushMs = -1;
  // Browser recognition can be advertised yet never deliver text, or die in the
  // middle of a lecture: its network breaks or the platform blocks it. After a
  // run of clips with no browser text, one clip is read through the server as a
  // probe. If that probe hears words and the browser stayed silent throughout,
  // the server takes over, so a quiet opening or a working recogniser is never
  // given up.
  let activeSource = source;
  let unreadClips = 0;
  let probing = false;
  let warned = false;
  /** Clips recorded while a probe runs, kept in case the server takes over. */
  const heldDuringProbe: Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> = [];
  /** Bumped whenever the browser delivers text, so a stale probe cannot switch. */
  let speechEpoch = 0;
  let disposed = false;
  // Clips are transcribed one at a time and their text is forwarded in the
  // order the speech happened, so a slow answer cannot overtake a newer one and
  // scramble the lecture.
  let chain: Promise<void> = Promise.resolve();

  const pushSlice = (cut: number) => {
    const piece = latest.slice(consumed, cut).trim();
    consumed = Math.max(consumed, cut);
    if (!piece) return;
    const nowMs = deps.getElapsedMs();
    // Speech began either right after the previous stride or, for the first
    // one, a moment ago; never at the start of the lecture.
    const beganMs = lastPushMs >= 0 ? lastPushMs : Math.max(0, nowMs - 1500);
    batcher.push(piece, nowMs, beganMs);
    lastPushMs = nowMs;
  };

  /** Length of the shared beginning of two strings. */
  const commonPrefixLen = (a: string, b: string): number => {
    const max = Math.min(a.length, b.length);
    let i = 0;
    while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
    return i;
  };

  const transcribe = (
    chunk: { wavBytes: Uint8Array; startMs: number; endMs: number },
    probe?: (heard: boolean, text: string) => void,
  ) => {
    chain = chain.then(async () => {
      try {
        const text = await transcribeWav(settings, chunk.wavBytes, deps.language);
        if (probe) {
          // A probe is a question, not a note: its answer is only published if
          // the caller decides the server should take over.
          probe(Boolean(text), text);
          return;
        }
        if (text && !disposed) batcher.push(text, chunk.endMs, chunk.startMs);
      } catch {
        if (probe) {
          // A failed check is not worth a message: the browser may be fine.
          probe(false, '');
          return;
        }
        if (warned) return;
        warned = true;
        deps.onError(
          'Could not turn this audio into text. Check the server address, access key and that it supports speech-to-text.',
        );
      }
    });
  };

  return {
    onSpeechText:
      source === 'webspeech'
        ? (text, isFinal) => {
            if (activeSource !== 'webspeech' || disposed || !deps.isActive()) return;
            // Recognition reports the whole current session and may revise the
            // words it has not finalised yet. Only text beyond what was already
            // handed over is forwarded, so a revision never repeats the lecture
            // from its first word.
            const shared = commonPrefixLen(latest, text);
            if (shared < consumed) {
              if (lastWasFinal) {
                // The recogniser finished a session and started a new one, so
                // the new text does not follow the old. Hand over the tail of
                // the old run, then begin again from the first new word.
                pushSlice(latest.length);
                consumed = 0;
              } else {
                // The recogniser rewrote text it had not finalised yet, and
                // some of it was already handed over. Sent words cannot be
                // taken back, so step back to the word boundary before the
                // rewrite: at most that one word is said twice, instead of a
                // corrected word being lost or the lecture repeating.
                const boundary = latest.lastIndexOf(' ', shared);
                consumed = boundary >= 0 ? boundary + 1 : 0;
              }
            }
            latest = text;
            lastWasFinal = isFinal;
            speechEpoch += 1;
            unreadClips = 0;
            if (isFinal) {
              pushSlice(text.length);
              return;
            }
            if (text.length - consumed >= TRANSCRIPT_STRIDE_CHARS) {
              const cut = text.lastIndexOf(' ');
              if (cut > consumed) pushSlice(cut);
            }
          }
        : undefined,
    onChunk: (chunk) => {
      if (disposed || !deps.isActive()) return;
      if (activeSource === 'webspeech') {
        // Silence between clips is normal, so only a run of clips with no
        // browser text at all triggers a check. The check reads one clip
        // through the server: if it hears words while the browser is still
        // silent, recognition has stopped working and the server takes over.
        if (probing) {
          // Keep the clips that arrive during the check, so nothing said while
          // it runs is lost if the server ends up taking over.
          heldDuringProbe.push(chunk);
          return;
        }
        unreadClips += 1;
        if (unreadClips < SILENT_CLIPS_BEFORE_FALLBACK) return;
        probing = true;
        const epochAtProbe = speechEpoch;
        transcribe(chunk, (heard, text) => {
          probing = false;
          unreadClips = 0;
          const held = heldDuringProbe.splice(0);
          // If the browser spoke while the probe was running, it is working, so
          // the probe's words are dropped rather than said twice.
          if (!heard || activeSource !== 'webspeech' || speechEpoch !== epochAtProbe) return;
          activeSource = 'api';
          if (text) batcher.push(text, chunk.endMs, chunk.startMs);
          for (const later of held) transcribe(later);
        });
        return;
      }
      transcribe(chunk);
    },
    flush: (nowMs) => {
      // Hand over everything heard so far. The session text is remembered, so
      // the next update continues after it instead of repeating it.
      pushSlice(latest.length);
      batcher.flush(nowMs);
    },
    drain: async (nowMs) => {
      // Stop: let every clip still being read finish, then hand over the text it
      // produced. Without this the last words of a lecture would be dropped.
      await chain;
      pushSlice(latest.length);
      batcher.flush(nowMs);
    },
    dispose: () => {
      disposed = true;
      heldDuringProbe.length = 0;
      batcher.dispose();
    },
  };
}
