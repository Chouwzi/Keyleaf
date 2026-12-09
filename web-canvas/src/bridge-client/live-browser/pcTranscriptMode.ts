import type { AppSettings } from '../types';
import {
  DEFAULT_TRANSCRIPT_LANGUAGE,
  normalizeTranscriptLanguage,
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
const MAX_STT_RESPONSE_CHARS = 64_000;
const MAX_STT_UPLOAD_BYTES = 12 * 1024 * 1024;

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function buildAudioUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  return `${base.endsWith('/v1') ? base : `${base}/v1`}/audio/transcriptions`;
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
  const url = buildAudioUrl(settings.baseUrl);

  const fd = new FormData();
  fd.append('file', new Blob([wav as BlobPart], { type: 'audio/wav' }), 'chunk.wav');
  fd.append('model', STT_MODEL);
  fd.append('language', language);
  const encoded = new Response(fd);
  const body = await encoded.arrayBuffer();
  const headers = buildSttHeaders(settings, encoded.headers.get('content-type') ?? 'multipart/form-data');

  let res: Response | null = null;
  if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')) {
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

  const raw = (await res.text()).slice(0, MAX_STT_RESPONSE_CHARS);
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

  push(text: string, nowMs: number): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.parts.length === 0) {
      this.startMs = Math.max(0, nowMs - 1500);
      this.timer = setTimeout(() => this.flush(this.lastMs), this.maxWaitMs);
    }
    this.lastMs = Math.max(this.lastMs, nowMs);
    this.parts.push(trimmed);
    this.length += trimmed.length + 1;
    if (this.length >= this.maxChars) this.flush(nowMs);
  }

  flush(nowMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.parts.length === 0) return;
    const text = this.parts.join(' ');
    const startMs = this.startMs;
    this.parts = [];
    this.length = 0;
    this.onFlush({ text, startMs, endMs: Math.max(startMs, nowMs) });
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
  dispose: () => void;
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
  // Browser recognition can be advertised yet never deliver text, or die in the
  // middle of a lecture: its network breaks or the platform blocks it. After a
  // run of clips with no browser text, one clip is read through the server as a
  // probe. If that probe hears words and the browser stayed silent, the server
  // takes over, so a quiet opening or a working recogniser is never given up.
  let activeSource = source;
  let unreadClips = 0;
  let probing = false;
  let warned = false;

  const pushSlice = (cut: number) => {
    const piece = latest.slice(consumed, cut).trim();
    consumed = Math.max(consumed, cut);
    if (piece) batcher.push(piece, deps.getElapsedMs());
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
    onHeard?: (heard: boolean) => void,
  ) => {
    void transcribeWav(settings, chunk.wavBytes, deps.language)
      .then((text) => {
        if (text) batcher.push(text, chunk.endMs);
        onHeard?.(Boolean(text));
      })
      .catch(() => {
        onHeard?.(false);
        // A probe is not the source of notes: it only checks whether the
        // server can hear at all, so its failure is not worth a message.
        if (onHeard || warned) return;
        warned = true;
        deps.onError(
          'Could not turn this audio into text. Check the server address, access key and that it supports speech-to-text.',
        );
      });
  };

  return {
    onSpeechText:
      source === 'webspeech'
        ? (text, isFinal) => {
            if (activeSource !== 'webspeech' || !deps.isActive()) return;
            // Recognition reports the whole current session and may revise the
            // tail of an interim result, so keep aiming at the part that is
            // actually new. When the session restarts, the text no longer shares
            // its beginning with what was already sent: hand over the unsent
            // tail of the old run and start the new one from its first word.
            const shared = commonPrefixLen(latest, text);
            if (shared < consumed) {
              pushSlice(latest.length);
              consumed = 0;
            }
            latest = text;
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
      if (!deps.isActive()) return;
      if (activeSource === 'webspeech') {
        // Silence between clips is normal, so only a run of clips with no
        // browser text at all triggers a check. The check reads one clip
        // through the server: if it hears words while the browser is still
        // silent, recognition has stopped working and the server takes over.
        if (probing) return;
        unreadClips += 1;
        if (unreadClips < SILENT_CLIPS_BEFORE_FALLBACK) return;
        probing = true;
        transcribe(chunk, (heard) => {
          probing = false;
          unreadClips = 0;
          if (heard && activeSource === 'webspeech') activeSource = 'api';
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
    dispose: () => batcher.dispose(),
  };
}
