import type { AppSettings } from '../types';
import { debugLog } from './pcDebugLog';

/**
 * Transcript mode: browser speech recognition (Web Speech API, mic or shared-tab
 * audio) produces the text, and the AI model only structures it into notes.
 * This lets text-only models work, since no audio is uploaded.
 */

type SpeechGlobal = {
  SpeechRecognition?: unknown;
  webkitSpeechRecognition?: unknown;
  __enableSpeechPreviewInWebdriver?: boolean;
};

export function hasSpeechRecognition(): boolean {
  const g = globalThis as unknown as SpeechGlobal;
  if (typeof navigator !== 'undefined' && navigator.webdriver === true && !g.__enableSpeechPreviewInWebdriver) {
    return false;
  }
  return typeof (g.SpeechRecognition ?? g.webkitSpeechRecognition) === 'function';
}

const AUDIO_CAPABLE_MODEL = /gemini|audio|omni|whisper|voxtral/i;
export const STT_MODEL = 'whisper-1';

/** Chrome builds that can feed a MediaStreamTrack (shared-tab audio) into SpeechRecognition. */
export function speechSupportsTrack(): boolean {
  const g = globalThis as unknown as { SpeechRecognition?: { prototype: object }; webkitSpeechRecognition?: { prototype: object } };
  const Ctor = g.SpeechRecognition ?? g.webkitSpeechRecognition;
  return Boolean(Ctor && 'processLocally' in Ctor.prototype);
}

export type TranscriptSource = 'webspeech' | 'api' | null;

/**
 * null: the model hears audio itself, send audio as before.
 * webspeech: browser recognition (mic, or shared tab on new Chrome).
 * api: speech-to-text endpoint of the configured server (shared tab on other browsers).
 */
export function pickTranscriptSource(settings: AppSettings, mode: 'mic' | 'meeting'): TranscriptSource {
  if (AUDIO_CAPABLE_MODEL.test(settings.liveModel)) return null;
  if (!hasSpeechRecognition()) return typeof window === 'undefined' || navigator.webdriver ? null : 'api';
  return mode === 'meeting' && !speechSupportsTrack() ? 'api' : 'webspeech';
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Speech-to-text through the configured server (OpenAI compatible /audio/transcriptions). */
export async function transcribeWav(settings: AppSettings, wav: Uint8Array, lang = 'vi'): Promise<string> {
  const base = settings.baseUrl.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  const url = `${base.endsWith('/v1') ? base : `${base}/v1`}/audio/transcriptions`;
  const fd = new FormData();
  fd.append('file', new Blob([wav as BlobPart], { type: 'audio/wav' }), 'chunk.wav');
  fd.append('model', STT_MODEL);
  fd.append('language', lang);
  const encoded = new Response(fd);
  const contentType = encoded.headers.get('content-type') ?? '';
  const body = await encoded.arrayBuffer();
  const headers: Record<string, string> = { 'Content-Type': contentType };
  if (settings.apiKey.trim()) headers.Authorization = `Bearer ${settings.apiKey.trim()}`;

  let res: Response | null = null;
  try {
    res = await fetch('/__ai_proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: url, headers, bodyBase64: toBase64(body) }),
    });
    if (res.status === 404 && res.headers.get('x-voicenote-proxy') !== '1') res = null;
  } catch { res = null; }
  res ??= await fetch(url, { method: 'POST', headers, body });
  const raw = await res.text();
  if (!res.ok) {
    debugLog('stt.error', { status: res.status, body: raw.slice(0, 300) });
    throw new Error(`stt ${res.status}`);
  }
  const text = String((JSON.parse(raw) as { text?: unknown }).text ?? '').trim();
  debugLog('stt.result', { chars: text.length, text });
  return text;
}

export function buildTranscriptSystemPrompt(glossaryHint: string): string {
  const hint = glossaryHint.trim()
    ? `\nCOURSE VOCABULARY (preserve exact spelling/casing):\n${glossaryHint.trim()}\n`
    : '';
  return `You are a study-notes assistant for a student. You receive a live speech-recognition transcript of a teacher, lecturer or speaker (Vietnamese, often mixed with English technical terms). Your job is to SUMMARIZE the knowledge the teacher is teaching into short, clear notes in a Notion-style notebook. You are not a stenographer: never copy the transcript.

WHAT TO KEEP (only knowledge the student must learn):
- Definitions, concepts, theorems, rules, formulas, laws, the reason "why" something holds.
- Steps of a method, algorithm or derivation; key numbers, conditions, complexity bounds; short code when it is essential.
- A short version of an example only when it explains an idea.
- Conclusions, common mistakes, exam hints, and everything the teacher asks students to do (homework, deadlines, requirements, decisions, action items with owners).
WHAT TO DROP: greetings, filler words, repetition, jokes, stories and small talk, classroom management, comments about the recording or the notes themselves ("đoạn này là ghi chú nha"), questions to the audience without an answer, speech that is cut off or unclear, and anything not in the transcript. Never invent facts.

HOW TO WRITE:
1. Write in the language of the speaker (Vietnamese with correct diacritics), keep English technical terms. Fix speech-recognition mistakes (wrong words, missing diacritics, missing punctuation) using context and the vocabulary.
2. Be concise: one idea per block, at most about 2 lines. Prefer bullet, numbered, callout (callout_kind: definition | warning | exam_tip | note), math (LaTeX $...$ or $$...$$) and code (with code_lang). Use h2 or h3 only when a new topic starts; use h1 once for the session title. Inline markdown allowed: **bold**, *italic*, \`code\`.
3. Check RECENT_BLOCKS and OUTLINE first. If the teacher continues or corrects a point already noted, use update_block or append_lines on that block instead of adding a new one. Never repeat a point that is already in a block. Never modify blocks marked user_locked. If open_construct is true, continue that block with append_lines.
4. The input has up to three transcript parts. SESSION_TRANSCRIPT_SO_FAR and OVERLAP_ALREADY_HEARD were seen in earlier calls; NEW_TRANSCRIPT is the latest few words. Always judge what to note from ALL of them together against RECENT_BLOCKS: anything that carries knowledge and is not yet in RECENT_BLOCKS must be noted, even if it came from the earlier parts. You may wait a moment for a sentence to finish, but UNNOTED_CHARS_ESTIMATE tells you how much speech has gone by since your last notes: when it is 150 or more you MUST write notes now from the not-yet-noted speech, even if the last sentence is unfinished (the next call can extend the block with append_lines).
5. If everything not yet noted is filler, small talk or unclear, return "no_lecture_content": true and "ops": []. Do this only when there is really no knowledge to note.
6. Keep terminology spelling consistent across the whole session. Group closely related steps of one derivation in a single block.

OUTPUT STRICT JSON ONLY:
{"verbatim_heard":"the corrected text of NEW_TRANSCRIPT","no_lecture_content":false,"ops":[{"op":"append_block | insert_after | append_lines | update_block | retract_block","temp_id":"optional","target_id":"existing block id","after_id":"anchor block id","type":"h1 | h2 | h3 | paragraph | bullet | numbered | callout | code | math | divider","content_md":"markdown string","code_lang":"optional","callout_kind":"definition | warning | exam_tip | note","reason":"optional","replacement":{"type":"block type","content_md":"corrected markdown","code_lang":"optional"}}]}${hint}`;
}

const HISTORY_MAX_CHARS = 14_000;
/** Each AI call sees a ~90 character window and advances 30 characters, so every part of the speech is seen 3 times. */
export const TRANSCRIPT_WINDOW_CHARS = 90;
export const TRANSCRIPT_STRIDE_CHARS = 30;
const historyByLecture = new Map<string, string[]>();
const unnotedByLecture = new Map<string, number>();

/** Called after each reply: resets the "speech since last notes" counter when notes were written (or judged unnecessary). */
export function noteParsed(
  lectureId: string,
  parsed: { ops: unknown[]; noLectureContent: boolean; verbatimHeard: string },
  ms: number,
): void {
  const pending = unnotedByLecture.get(lectureId) ?? 0;
  if (parsed.ops.length > 0 || (parsed.noLectureContent && pending >= 150)) unnotedByLecture.set(lectureId, 0);
  debugLog('drain.parsed', { ms, ops: parsed.ops.length, unnotedBefore: pending, verbatim: parsed.verbatimHeard.slice(0, 120) });
}

export function clearTranscriptHistory(lectureId: string): void {
  historyByLecture.delete(lectureId);
}

/**
 * Gives the model the whole session so far, so it knows what the recording is about,
 * plus a sliding window: the last 60 characters already handled (overlap, for continuity)
 * followed by the ~30 new characters that need notes.
 */
export function buildTranscriptUserContext(userContext: string, transcript: string, lectureId = ''): string {
  const history = historyByLecture.get(lectureId) ?? [];
  const joined = history.join(' ');
  const overlapLen = Math.min(joined.length, TRANSCRIPT_WINDOW_CHARS - TRANSCRIPT_STRIDE_CHARS);
  const overlap = overlapLen > 0 ? joined.slice(-overlapLen) : '';
  let earlier = overlapLen > 0 ? joined.slice(0, -overlapLen) : '';
  if (earlier.length > HISTORY_MAX_CHARS) earlier = `…${earlier.slice(-HISTORY_MAX_CHARS)}`;
  if (history[history.length - 1] !== transcript) historyByLecture.set(lectureId, [...history, transcript].slice(-800));
  debugLog('transcript.window', { overlapChars: overlap.length, newChars: transcript.length, historyChars: earlier.length, text: transcript });
  const unnoted = (unnotedByLecture.get(lectureId) ?? 0) + (history[history.length - 1] === transcript ? 0 : transcript.length);
  unnotedByLecture.set(lectureId, unnoted);
  const parts = [userContext, `UNNOTED_CHARS_ESTIMATE: ${unnoted}`];
  if (earlier) parts.push(`SESSION_TRANSCRIPT_SO_FAR (context only, already converted to notes; never repeat it):\n${earlier}`);
  if (overlap) parts.push(`OVERLAP_ALREADY_HEARD (last words of the previous call, for continuity only; if a sentence is cut here, finish it with update_block or append_lines instead of duplicating):\n${overlap}`);
  parts.push(`NEW_TRANSCRIPT (write notes ONLY for this part):\n${transcript}`);
  return parts.join('\n');
}

/** Groups short final phrases into one AI request (size or time based). */
export class TranscriptBatcher {
  private parts: string[] = [];
  private startMs = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private length = 0;

  constructor(
    private readonly onFlush: (text: string, startMs: number, endMs: number) => void,
    private readonly maxChars = TRANSCRIPT_STRIDE_CHARS,
    private readonly maxWaitMs = 6000,
  ) {}

  push(text: string, nowMs: number): void {
    const t = text.trim();
    if (!t) return;
    if (this.parts.length === 0) {
      this.startMs = Math.max(0, nowMs - 1500);
      this.timer = setTimeout(() => this.flush(nowMs + this.maxWaitMs), this.maxWaitMs);
    }
    this.parts.push(t);
    this.length += t.length + 1;
    if (this.length >= this.maxChars) this.flush(nowMs);
  }

  flush(nowMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.parts.length === 0) return;
    const text = this.parts.join(' ');
    const start = this.startMs;
    this.parts = [];
    this.length = 0;
    this.onFlush(text, start, Math.max(start, nowMs));
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.parts = [];
    this.length = 0;
  }
}

export interface TranscriptFeed {
  onSpeechText?: (text: string, resultIndex: number, isFinal: boolean) => void;
  onChunk: (chunk: { wavBytes: Uint8Array; startMs: number; endMs: number }) => void;
  flush: (nowMs: number) => void;
  dispose: () => void;
}

/** Connects a transcript source to the batcher; the adapter only supplies callbacks. */
export function createTranscriptFeed(
  source: Exclude<TranscriptSource, null>,
  settings: AppSettings,
  deps: {
    isActive: () => boolean;
    getElapsedMs: () => number;
    onText: (text: string, startMs: number, endMs: number) => void;
    onError: (message: string) => void;
  },
): TranscriptFeed {
  const batcher = new TranscriptBatcher(deps.onText);
  let warned = false;
  // Web Speech only finalizes after a pause, so slice the growing text every ~30 characters.
  let idx = -1; let consumed = 0; let last = '';
  const pushSlice = (cut: number) => {
    const piece = last.slice(consumed, cut).trim();
    consumed = Math.max(consumed, cut);
    if (piece) batcher.push(piece, deps.getElapsedMs());
  };
  return {
    onSpeechText: source === 'webspeech'
      ? (text, resultIndex, isFinal) => {
          if (!deps.isActive()) return;
          if (resultIndex !== idx || text.length + 20 < last.length) { pushSlice(last.length); idx = resultIndex; consumed = 0; }
          last = text;
          if (isFinal) { debugLog('speech.final', { chars: text.length, text }); pushSlice(text.length); return; }
          const cut = text.lastIndexOf(' ');
          if (text.length - consumed >= TRANSCRIPT_STRIDE_CHARS && cut > consumed) pushSlice(cut);
        }
      : undefined,
    onChunk: (chunk) => {
      if (source !== 'api' || !deps.isActive()) return;
      void transcribeWav(settings, chunk.wavBytes)
        .then((text) => { if (text) batcher.push(text, chunk.endMs); })
        .catch((err) => {
          debugLog('stt.failed', String(err));
          if (warned) return;
          warned = true;
          deps.onError('Could not turn this audio into text. Check the server address, access key and that it supports speech-to-text.');
        });
    },
    flush: (nowMs) => { pushSlice(last.length); idx = -1; consumed = 0; last = ''; batcher.flush(nowMs); },
    dispose: () => batcher.dispose(),
  };
}

/**
 * While a request is in flight, new text is merged into the newest waiting chunk instead of
 * adding another request, so a slow server cannot build an endless backlog.
 * `inFlight` is how many chunks at the front of the queue are already being processed.
 */
export function coalesceTextChunk(
  queue: { lectureId: string; text?: string; endMs: number }[],
  lectureId: string,
  text: string,
  endMs: number,
  inFlight: number,
): boolean {
  const tail = queue[queue.length - 1];
  if (queue.length <= inFlight || !tail || tail.text === undefined || tail.lectureId !== lectureId) return false;
  tail.text = `${tail.text} ${text}`;
  tail.endMs = endMs;
  debugLog('queue.coalesced', { waitingChars: tail.text.length });
  return true;
}
