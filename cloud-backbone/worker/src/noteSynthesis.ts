import { isValidKey } from './fractionalIndex';
import { validateOggMagicBytes } from './r2Audio';
import {
  CloudApiError,
  DEFAULT_ALLOWED_UPSTREAM_HOSTS,
  isValidEntityId,
  isValidModelId,
  VALID_BLOCK_STATUSES,
  VALID_BLOCK_TYPES,
  VALID_CALLOUT_KINDS,
  validateUpstreamUrl,
  type BlockStatus,
  type BlockType,
  type CalloutKind,
  type StudioPreferences,
} from './types';

const MAX_UPSTREAM_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB

const PROVIDER_PINNED_HOSTS: Record<SynthesisProvider, readonly string[]> = {
  gemini: ['generativelanguage.googleapis.com'],
  openai_transcriptions: ['api.openai.com'],
  openai_chat_input_audio: ['api.openai.com'],
};

const VALID_SUMMARY_STYLES: ReadonlySet<string> = new Set([
  'auto',
  'study',
  'meeting',
  'concise',
  'custom',
]);
const VALID_FINAL_REVIEW_DEPTHS: ReadonlySet<string> = new Set(['thorough', 'standard', 'off']);
const VALID_CAPTURE_PACES: ReadonlySet<string> = new Set(['balanced', 'fast']);

export type SynthesisAction = 'chunk_synthesis' | 'ask' | 'polish' | 'rebuild';

export type SynthesisProvider =
  | 'gemini'
  | 'openai_transcriptions'
  | 'openai_chat_input_audio';

export type AudioDeliveryMode = 'ogg_passthrough' | 'wav_transcode' | 'text_only';

export type OggToWavTranscoder = (oggBytes: Uint8Array) => Promise<Uint8Array>;

export interface SynthesisContextBlock {
  id: string;
  sortKey: string;
  type: BlockType;
  contentMd: string;
  status: BlockStatus;
  codeLang?: string | null;
  calloutKind?: CalloutKind | null;
  audioStartMs?: number;
  audioEndMs?: number;
  revision?: number;
}

export interface SynthesisRequestInput {
  action: SynthesisAction;
  lectureId: string;
  provider?: SynthesisProvider;
  model?: string;
  upstreamUrl?: string;
  audioOggBase64?: string;
  transcriptHint?: string;
  fullTranscript?: string;
  question?: string;
  courseGlossary?: string;
  preferences?: Partial<StudioPreferences>;
  existingBlocks: readonly SynthesisContextBlock[];
}

export interface SanitizedBlockPayload {
  id: string;
  sortKey?: string;
  type: BlockType;
  contentMd: string;
  codeLang: string | null;
  calloutKind: CalloutKind | null;
  audioStartMs: number;
  audioEndMs: number;
  status: Exclude<BlockStatus, 'user_locked'>;
}

export type SanitizedBlockMutation =
  | {
      type: 'insert';
      afterBlockId: string | null;
      block: SanitizedBlockPayload;
    }
  | {
      type: 'update';
      block: SanitizedBlockPayload;
    }
  | {
      type: 'retract';
      blockId: string;
      reason: string | null;
      supersededBy: string | null;
    }
  | {
      type: 'replace';
      retractedBlockId: string;
      reason: string | null;
      replacement: SanitizedBlockPayload;
    };

export interface SynthesisCitation {
  label: string;
  blockId: string | null;
  audioStartMs: number | null;
}

export interface SynthesisResult {
  action: SynthesisAction;
  lectureId: string;
  provider: SynthesisProvider;
  model: string;
  audioDeliveryMode: AudioDeliveryMode;
  verbatimTranscript: string;
  answerMd: string | null;
  citations: SynthesisCitation[];
  mutations: SanitizedBlockMutation[];
  skippedLockedBlockIds: string[];
}

export interface NoteSynthesisModuleConfig {
  allowedUpstreamHosts?: readonly string[];
  geminiApiKey?: string;
  openaiApiKey?: string;
  defaultGeminiModel?: string;
  defaultOpenAiTranscriptionModel?: string;
  defaultOpenAiChatModel?: string;
  fetchFn?: typeof fetch;
  oggToWavTranscoder?: OggToWavTranscoder;
}

const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const DEFAULT_OPENAI_TRANSCRIPTION_MODEL = 'gpt-4o-transcribe';
const DEFAULT_OPENAI_CHAT_MODEL = 'gpt-4o-audio-preview';

const VALID_ACTIONS: ReadonlySet<string> = new Set([
  'chunk_synthesis',
  'ask',
  'polish',
  'rebuild',
]);

const VALID_PROVIDERS: ReadonlySet<string> = new Set([
  'gemini',
  'openai_transcriptions',
  'openai_chat_input_audio',
]);

function decodeBase64Strict(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new CloudApiError(400, 'INVALID_AUDIO_FORMAT');
  }
  let binary: string;
  try {
    binary = atob(cleaned);
  } catch {
    throw new CloudApiError(400, 'INVALID_AUDIO_FORMAT');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function hasRiffWaveHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 44 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  );
}

const MAX_OUTLINE_HEADINGS = 20;
const MAX_SYNTHESIS_MUTATIONS = 500;
const LEADING_HEADING_HASH_RE = /^#{1,6}(?:\s+|$)/;
const LINE_BREAK_RE = /\r\n|[\r\n\u0085\u2028\u2029]/;
const LINE_BREAK_RUN_RE = /[\r\n\u0085\u2028\u2029]+/g;
const LEADING_LINE_BREAKS_RE = /^[\r\n\u0085\u2028\u2029]+/;
const SINGLE_LINE_HEADING_PREFIX_RE = /^(#{1,3})[ \t]/;
const ORDERED_LINE_PREFIX_RE = /^(\d+)[.)](?:[ \t]|$)/;

function sanitizePromptSegment(raw: string | undefined, maxLength: number): string {
  if (!raw) return '';
  return raw.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ').trim().slice(0, maxLength);
}

function sanitizeCustomInstruction(raw: string | undefined): string {
  return sanitizePromptSegment(raw, 600);
}

function isHeadingBlockType(type: BlockType): boolean {
  return type === 'h1' || type === 'h2' || type === 'h3';
}

function stripHeadingPrefix(raw: string): string {
  return raw.replace(LINE_BREAK_RUN_RE, ' ').trim().replace(LEADING_HEADING_HASH_RE, '').trim();
}

function measureLineIndent(line: string): number {
  let indent = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ') indent += 1;
    else if (ch === '\t') indent += 2;
    else break;
  }
  return indent;
}

function countTopLevelListItems(contentMd: string): number {
  const nonBlank = contentMd.split(LINE_BREAK_RE).filter((line) => line.trim().length > 0);
  if (nonBlank.length === 0) return 0;
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of nonBlank) {
    const indent = measureLineIndent(line);
    if (indent < minIndent) minIndent = indent;
  }
  let count = 0;
  for (const line of nonBlank) {
    if (measureLineIndent(line) === minIndent) {
      count += 1;
    }
  }
  return count;
}

function parseFirstOrderedNumber(contentMd: string): number | null {
  const firstLine = contentMd
    .split(LINE_BREAK_RE)
    .find((line) => line.trim().length > 0)
    ?.trim();
  if (!firstLine) return null;
  const match = ORDERED_LINE_PREFIX_RE.exec(firstLine);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 1_000_000 ? parsed : null;
}

function computeOutlineAndHeadingCadence(blocks: readonly SynthesisContextBlock[]): {
  outline: Array<{ id: string; type: BlockType; title: string }>;
  blocksSinceHeading: number;
} {
  const active = blocks.filter((b) => b.status !== 'retracted');
  const outline: Array<{ id: string; type: BlockType; title: string }> = [];
  let lastHeadingIdx = -1;
  for (let i = 0; i < active.length; i += 1) {
    const block = active[i]!;
    if (isHeadingBlockType(block.type)) {
      lastHeadingIdx = i;
      outline.push({
        id: block.id,
        type: block.type,
        title: stripHeadingPrefix(block.contentMd).replace(/\s+/g, ' ').slice(0, 80),
      });
    }
  }
  const cappedOutline =
    outline.length > MAX_OUTLINE_HEADINGS ? outline.slice(-MAX_OUTLINE_HEADINGS) : outline;
  const blocksSinceHeading =
    lastHeadingIdx < 0 ? active.length : active.length - 1 - lastHeadingIdx;
  return { outline: cappedOutline, blocksSinceHeading };
}

function buildSystemInstruction(
  action: SynthesisAction,
  lockedBlockIds: readonly string[],
  courseGlossary?: string,
  preferences?: Partial<StudioPreferences>,
): string {
  const style = preferences?.summaryStyle ?? 'auto';
  const custom = style === 'custom' ? sanitizeCustomInstruction(preferences?.customSummaryPrompt) : '';
  const glossary = sanitizePromptSegment(courseGlossary, 1000);
  const lockedNote =
    lockedBlockIds.length > 0
      ? `LOCKED_READ_ONLY_BLOCK_IDS (NEVER modify, retract, or replace): ${lockedBlockIds.join(', ')}`
      : 'No user-locked blocks.';

  const actionNote =
    action === 'polish' || action === 'rebuild'
      ? 'Reorganization: merge adjacent fragmented numbered blocks and insert missing h2/h3 section headings.'
      : action === 'ask'
        ? 'Format answerMd with clear headings, 2-space nested sub-bullets ("  - detail"), and continuous numbering.'
        : '';

  const lines = [
    `Keyleaf hosted note synthesis (${action}).`,
    `Style: ${style}.`,
    custom ? `User instruction: ${custom}` : '',
    glossary ? `Course vocabulary: ${glossary}` : '',
    'Headings: start with h1/h2 when outline is empty; emit real h2/h3 headings on topic shifts or when blocksSinceHeading >= 5 (never prefix heading contentMd with # or use bold-only bullet pseudo-headings).',
    'Lists: use 2-space nested sub-bullets ("  - detail") for supporting points/examples; group consecutive numbered steps into ONE multi-line "numbered" block ("1. ...\\n2. ...") instead of emitting separate 1. blocks.',
    actionNote,
    lockedNote,
    'Return strict JSON with keys: verbatimTranscript, answerMd, citations, mutations.',
  ];
  return lines.filter((line) => line.length > 0).join('\n');
}

function extractJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
    return null;
  };

  const direct = tryParse(stripped);
  if (direct) return direct;

  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = tryParse(stripped.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  return {
    verbatimTranscript: '',
    answerMd: null,
    citations: [],
    mutations: [],
  };
}

function sanitizeBlockPayload(raw: unknown): SanitizedBlockPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!isValidEntityId(obj['id'])) {
    return null;
  }
  const rawType = obj['type'];
  let type: BlockType =
    typeof rawType === 'string' && VALID_BLOCK_TYPES.has(rawType as BlockType)
      ? (rawType as BlockType)
      : 'paragraph';

  let contentMd = typeof obj['contentMd'] === 'string' ? obj['contentMd'] : '';
  if (type === 'paragraph' && !LINE_BREAK_RE.test(contentMd)) {
    const trimmed = contentMd.trim();
    const headingMatch = SINGLE_LINE_HEADING_PREFIX_RE.exec(trimmed);
    if (headingMatch?.[1]) {
      const title = trimmed.slice(headingMatch[0].length).trim();
      if (title.length > 0) {
        type = headingMatch[1].length === 1 ? 'h1' : headingMatch[1].length === 2 ? 'h2' : 'h3';
        contentMd = title;
      }
    }
  } else if (isHeadingBlockType(type)) {
    contentMd = stripHeadingPrefix(contentMd);
    if (contentMd.length === 0) {
      return null;
    }
  }
  const codeLang =
    typeof obj['codeLang'] === 'string' && obj['codeLang'].trim().length > 0
      ? obj['codeLang'].trim().slice(0, 40)
      : null;

  const rawCallout = obj['calloutKind'];
  const calloutKind: CalloutKind | null =
    typeof rawCallout === 'string' && VALID_CALLOUT_KINDS.has(rawCallout as CalloutKind)
      ? (rawCallout as CalloutKind)
      : null;

  const rawStart = typeof obj['audioStartMs'] === 'number' && Number.isFinite(obj['audioStartMs'])
    ? Math.max(0, Math.floor(obj['audioStartMs']))
    : 0;
  const rawEnd = typeof obj['audioEndMs'] === 'number' && Number.isFinite(obj['audioEndMs'])
    ? Math.max(rawStart, Math.floor(obj['audioEndMs']))
    : rawStart;

  // Hosted AI NEVER emits user_locked status.
  const rawStatus = obj['status'];
  const status: Exclude<BlockStatus, 'user_locked'> =
    rawStatus === 'draft' || rawStatus === 'stable' || rawStatus === 'retracted'
      ? rawStatus
      : 'draft';

  const sortKey =
    typeof obj['sortKey'] === 'string' && isValidKey(obj['sortKey']) ? obj['sortKey'] : undefined;

  return {
    id: obj['id'],
    sortKey,
    type,
    contentMd,
    codeLang,
    calloutKind,
    audioStartMs: rawStart,
    audioEndMs: rawEnd,
    status,
  };
}

/**
 * Sanitizes model-proposed mutations and strictly excludes every `user_locked` block
 * from AI updates, retractions, replacements, or colliding inserts.
 */
export function sanitizeAiMutations(
  rawMutations: unknown,
  lockedBlockIds: ReadonlySet<string>,
): {
  mutations: SanitizedBlockMutation[];
  skippedLockedBlockIds: string[];
  absorbedBlockIdMap: Record<string, string>;
} {
  const mutations: SanitizedBlockMutation[] = [];
  const skippedLocked = new Set<string>();
  const absorbedBlockIdMap: Record<string, string> = Object.create(null) as Record<string, string>;

  if (!Array.isArray(rawMutations)) {
    return { mutations, skippedLockedBlockIds: [], absorbedBlockIdMap };
  }

  const boundedLength = Math.min(rawMutations.length, MAX_SYNTHESIS_MUTATIONS);
  for (let idx = 0; idx < boundedLength; idx += 1) {
    const item = rawMutations[idx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const candidate = item as Record<string, unknown>;
    const kind = candidate['type'];

    if (kind === 'insert') {
      const block = sanitizeBlockPayload(candidate['block']);
      if (!block) continue;
      if (lockedBlockIds.has(block.id)) {
        skippedLocked.add(block.id);
        continue;
      }
      const afterBlockId = isValidEntityId(candidate['afterBlockId'])
        ? candidate['afterBlockId']
        : null;
      mutations.push({ type: 'insert', afterBlockId, block });
    } else if (kind === 'update') {
      const block = sanitizeBlockPayload(candidate['block']);
      if (!block) continue;
      if (lockedBlockIds.has(block.id)) {
        skippedLocked.add(block.id);
        continue;
      }
      mutations.push({ type: 'update', block });
    } else if (kind === 'retract') {
      if (!isValidEntityId(candidate['blockId'])) continue;
      if (lockedBlockIds.has(candidate['blockId'])) {
        skippedLocked.add(candidate['blockId']);
        continue;
      }
      mutations.push({
        type: 'retract',
        blockId: candidate['blockId'],
        reason: typeof candidate['reason'] === 'string' ? candidate['reason'].slice(0, 200) : null,
        supersededBy: isValidEntityId(candidate['supersededBy']) ? candidate['supersededBy'] : null,
      });
    } else if (kind === 'replace') {
      if (!isValidEntityId(candidate['retractedBlockId'])) continue;
      const replacement = sanitizeBlockPayload(candidate['replacement']);
      if (!replacement) continue;
      if (lockedBlockIds.has(candidate['retractedBlockId'])) {
        skippedLocked.add(candidate['retractedBlockId']);
        continue;
      }
      if (lockedBlockIds.has(replacement.id)) {
        skippedLocked.add(replacement.id);
        continue;
      }
      mutations.push({
        type: 'replace',
        retractedBlockId: candidate['retractedBlockId'],
        reason: typeof candidate['reason'] === 'string' ? candidate['reason'].slice(0, 200) : null,
        replacement,
      });
    }
  }

  // O(M) single-pass bidirectional reference and duplicate-ID index so coalescing never
  // absorbs a block referenced anywhere in the batch (including earlier retract.supersededBy)
  // or mis-remaps citations when duplicate insert IDs exist.
  const referencedIds = new Set<string>();
  const insertIdCounts = new Map<string, number>();
  const recordRef = (id: string | null | undefined) => {
    if (id) referencedIds.add(id);
  };
  for (const m of mutations) {
    if (m.type === 'insert') {
      insertIdCounts.set(m.block.id, (insertIdCounts.get(m.block.id) ?? 0) + 1);
      if (m.afterBlockId !== m.block.id) {
        recordRef(m.afterBlockId);
      }
    } else if (m.type === 'update') {
      recordRef(m.block.id);
    } else if (m.type === 'retract') {
      recordRef(m.blockId);
      recordRef(m.supersededBy);
    } else if (m.type === 'replace') {
      recordRef(m.retractedBlockId);
      recordRef(m.replacement.id);
    }
  }

  interface CoalescedEntry {
    mutation: SanitizedBlockMutation;
    initialItemCount: number;
    maxStartNumber: number;
    lines: string[] | null;
  }

  const entries: CoalescedEntry[] = [];
  for (let i = 0; i < mutations.length; i += 1) {
    const curr = mutations[i]!;
    const prevEntry = entries[entries.length - 1];
    const prev = prevEntry?.mutation;
    if (
      prevEntry &&
      prev?.type === 'insert' &&
      curr.type === 'insert' &&
      prev.block.type === 'numbered' &&
      curr.block.type === 'numbered' &&
      prev.block.status !== 'retracted' &&
      prev.block.status === curr.block.status &&
      ((prev.afterBlockId === null && curr.afterBlockId === null) ||
        curr.afterBlockId === prev.block.id) &&
      prev.block.sortKey === undefined &&
      curr.block.sortKey === undefined &&
      prev.block.contentMd.trim().length > 0 &&
      curr.block.contentMd.trim().length > 0
    ) {
      const isReferencedOrDuplicated =
        referencedIds.has(curr.block.id) || (insertIdCounts.get(curr.block.id) ?? 0) > 1;
      const currFirstNum = parseFirstOrderedNumber(curr.block.contentMd);
      const isExplicitRestart =
        currFirstNum === 1 && (prevEntry.initialItemCount >= 2 || prevEntry.maxStartNumber >= 2);
      if (!isReferencedOrDuplicated && !isExplicitRestart) {
        if (!prevEntry.lines) {
          prevEntry.lines = [prev.block.contentMd.trimEnd()];
        }
        prevEntry.lines.push(curr.block.contentMd.replace(LEADING_LINE_BREAKS_RE, '').trimEnd());
        if (currFirstNum !== null && currFirstNum > prevEntry.maxStartNumber) {
          prevEntry.maxStartNumber = currFirstNum;
        }
        prev.block = {
          ...prev.block,
          audioEndMs: Math.max(prev.block.audioEndMs, curr.block.audioEndMs),
        };
        absorbedBlockIdMap[curr.block.id] = prev.block.id;
        continue;
      }
    }
    const isNumberedInsert = curr.type === 'insert' && curr.block.type === 'numbered';
    entries.push({
      mutation: curr,
      initialItemCount: isNumberedInsert ? countTopLevelListItems(curr.block.contentMd) : 0,
      maxStartNumber: isNumberedInsert ? (parseFirstOrderedNumber(curr.block.contentMd) ?? 0) : 0,
      lines: null,
    });
  }

  const coalesced: SanitizedBlockMutation[] = entries.map((entry) => {
    if (entry.lines && entry.mutation.type === 'insert') {
      entry.mutation.block = {
        ...entry.mutation.block,
        contentMd: entry.lines.join('\n'),
      };
    }
    return entry.mutation;
  });

  return {
    mutations: coalesced,
    skippedLockedBlockIds: [...skippedLocked],
    absorbedBlockIdMap,
  };
}

function sanitizeCitations(
  rawCitations: unknown,
  absorbedBlockIdMap?: Readonly<Record<string, string>>,
): SynthesisCitation[] {
  if (!Array.isArray(rawCitations)) return [];
  const out: SynthesisCitation[] = [];
  for (const item of rawCitations) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const label = typeof obj['label'] === 'string' ? obj['label'].trim().slice(0, 120) : '';
    if (!label) continue;
    const rawBlockId = isValidEntityId(obj['blockId']) ? obj['blockId'] : null;
    const blockId =
      rawBlockId && absorbedBlockIdMap && Object.hasOwn(absorbedBlockIdMap, rawBlockId)
        ? absorbedBlockIdMap[rawBlockId]!
        : rawBlockId;
    const audioStartMs =
      typeof obj['audioStartMs'] === 'number' &&
      Number.isFinite(obj['audioStartMs']) &&
      obj['audioStartMs'] >= 0
        ? Math.floor(obj['audioStartMs'])
        : null;
    out.push({ label, blockId, audioStartMs });
  }
  return out;
}

/**
 * Formats a SynthesisResult as Server-Sent Events (SSE) for Workers Paid streaming clients.
 */
export function formatSynthesisSse(result: SynthesisResult): string {
  const frames: string[] = [];
  if (result.verbatimTranscript) {
    frames.push(
      `event: transcript\ndata: ${JSON.stringify({ text: result.verbatimTranscript })}\n\n`,
    );
  }
  if (result.answerMd !== null) {
    frames.push(
      `event: answer\ndata: ${JSON.stringify({ answerMd: result.answerMd, citations: result.citations })}\n\n`,
    );
  }
  frames.push(
    `event: mutations\ndata: ${JSON.stringify({
      lectureId: result.lectureId,
      mutations: result.mutations,
      skippedLockedBlockIds: result.skippedLockedBlockIds,
    })}\n\n`,
  );
  frames.push(
    `event: done\ndata: ${JSON.stringify({
      action: result.action,
      audioDeliveryMode: result.audioDeliveryMode,
    })}\n\n`,
  );
  return frames.join('');
}

function validateExistingBlocks(blocks: unknown): readonly SynthesisContextBlock[] {
  if (!Array.isArray(blocks) || blocks.length > 2000) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  for (const item of blocks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    const b = item as Record<string, unknown>;
    if (
      !isValidEntityId(b['id']) ||
      typeof b['sortKey'] !== 'string' ||
      b['sortKey'].length === 0 ||
      typeof b['type'] !== 'string' ||
      !VALID_BLOCK_TYPES.has(b['type'] as BlockType) ||
      typeof b['status'] !== 'string' ||
      !VALID_BLOCK_STATUSES.has(b['status'] as BlockStatus) ||
      typeof b['contentMd'] !== 'string'
    ) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
  }
  return blocks as readonly SynthesisContextBlock[];
}

function validatePreferences(raw: unknown): Partial<StudioPreferences> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  const p = raw as Record<string, unknown>;
  if (
    p['summaryStyle'] !== undefined &&
    (typeof p['summaryStyle'] !== 'string' || !VALID_SUMMARY_STYLES.has(p['summaryStyle']))
  ) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  if (p['customSummaryPrompt'] !== undefined && typeof p['customSummaryPrompt'] !== 'string') {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  if (
    p['finalReviewDepth'] !== undefined &&
    (typeof p['finalReviewDepth'] !== 'string' ||
      !VALID_FINAL_REVIEW_DEPTHS.has(p['finalReviewDepth']))
  ) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  if (
    p['capturePace'] !== undefined &&
    (typeof p['capturePace'] !== 'string' || !VALID_CAPTURE_PACES.has(p['capturePace']))
  ) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  if (
    p['micSensitivity'] !== undefined &&
    (typeof p['micSensitivity'] !== 'number' ||
      !Number.isInteger(p['micSensitivity']) ||
      p['micSensitivity'] < 0 ||
      p['micSensitivity'] > 100)
  ) {
    throw new CloudApiError(400, 'INVALID_REQUEST');
  }
  for (const boolKey of ['noiseSuppression', 'autoRecordMeetings', 'saveLocalAudioBackup']) {
    if (p[boolKey] !== undefined && typeof p[boolKey] !== 'boolean') {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
  }
  return p as Partial<StudioPreferences>;
}

/**
 * Deep hosted `NoteSynthesisModule` per ADR-003 (Cloudflare Workers Paid, 30s CPU):
 *   - Routes `audio/ogg` directly to Gemini and OpenAI `/v1/audio/transcriptions` (zero transcode CPU)
 *   - Routes WAV transcode adapter path ONLY for OpenAI Chat Completions `input_audio`
 *   - Strictly enforces HTTPS public hostname allowlist (SSRF defense-in-depth, redirect: 'error')
 *   - Excludes every `user_locked` block from AI mutations across all actions
 */
export class NoteSynthesisModule {
  private readonly allowedHosts: readonly string[];
  private readonly geminiApiKey: string;
  private readonly openaiApiKey: string;
  private readonly defaultGeminiModel: string;
  private readonly defaultOpenAiTranscriptionModel: string;
  private readonly defaultOpenAiChatModel: string;
  private readonly fetchFn: typeof fetch;
  private readonly oggToWavTranscoder?: OggToWavTranscoder;

  constructor(config: NoteSynthesisModuleConfig = {}) {
    this.allowedHosts = config.allowedUpstreamHosts ?? DEFAULT_ALLOWED_UPSTREAM_HOSTS;
    this.geminiApiKey = config.geminiApiKey ?? '';
    this.openaiApiKey = config.openaiApiKey ?? '';
    this.defaultGeminiModel = config.defaultGeminiModel ?? DEFAULT_GEMINI_MODEL;
    this.defaultOpenAiTranscriptionModel =
      config.defaultOpenAiTranscriptionModel ?? DEFAULT_OPENAI_TRANSCRIPTION_MODEL;
    this.defaultOpenAiChatModel = config.defaultOpenAiChatModel ?? DEFAULT_OPENAI_CHAT_MODEL;
    this.fetchFn = config.fetchFn ?? fetch;
    this.oggToWavTranscoder = config.oggToWavTranscoder;
  }

  private resolveDefaultModel(provider: SynthesisProvider): string {
    switch (provider) {
      case 'gemini':
        return this.defaultGeminiModel;
      case 'openai_transcriptions':
        return this.defaultOpenAiTranscriptionModel;
      case 'openai_chat_input_audio':
        return this.defaultOpenAiChatModel;
    }
  }

  private resolveUpstreamUrl(
    provider: SynthesisProvider,
    model: string,
    overrideUrl?: string,
  ): URL {
    // Pin allowed hosts strictly to this provider so API keys can never be sent cross-provider.
    const configuredSet = new Set(this.allowedHosts.map((h) => h.trim().toLowerCase()));
    const providerHosts = PROVIDER_PINNED_HOSTS[provider].filter((host) => configuredSet.has(host));

    if (overrideUrl !== undefined) {
      const validated = validateUpstreamUrl(overrideUrl, providerHosts);
      if (validated.search !== '' || validated.hash !== '') {
        throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
      }
      // Prevent same-host confused-deputy path pivoting onto non-synthesis API routes.
      const pathOk =
        (provider === 'gemini' && /^\/v1beta\/models\/[A-Za-z0-9._-]+:generateContent$/.test(validated.pathname)) ||
        (provider === 'openai_transcriptions' && validated.pathname === '/v1/audio/transcriptions') ||
        (provider === 'openai_chat_input_audio' && validated.pathname === '/v1/chat/completions');
      if (!pathOk) {
        throw new CloudApiError(400, 'UPSTREAM_HOST_BLOCKED');
      }
      return validated;
    }
    switch (provider) {
      case 'gemini':
        return validateUpstreamUrl(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          providerHosts,
        );
      case 'openai_transcriptions':
        return validateUpstreamUrl(
          'https://api.openai.com/v1/audio/transcriptions',
          providerHosts,
        );
      case 'openai_chat_input_audio':
        return validateUpstreamUrl(
          'https://api.openai.com/v1/chat/completions',
          providerHosts,
        );
    }
  }

  async synthesize(input: SynthesisRequestInput): Promise<SynthesisResult> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    if (!VALID_ACTIONS.has(input.action)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }
    if (!isValidEntityId(input.lectureId)) {
      throw new CloudApiError(400, 'INVALID_LECTURE_ID');
    }
    const existingBlocks = validateExistingBlocks(input.existingBlocks);
    const preferences = validatePreferences(input.preferences);

    if (
      (input.courseGlossary !== undefined && typeof input.courseGlossary !== 'string') ||
      (input.transcriptHint !== undefined && typeof input.transcriptHint !== 'string') ||
      (input.fullTranscript !== undefined && typeof input.fullTranscript !== 'string') ||
      (input.question !== undefined && typeof input.question !== 'string') ||
      (input.audioOggBase64 !== undefined && typeof input.audioOggBase64 !== 'string')
    ) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }

    if (input.action === 'ask' && (!input.question || input.question.trim().length === 0)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }

    const provider: SynthesisProvider = input.provider ?? 'gemini';
    if (!VALID_PROVIDERS.has(provider)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }

    const model = input.model ?? this.resolveDefaultModel(provider);
    if (!isValidModelId(model)) {
      throw new CloudApiError(400, 'INVALID_REQUEST');
    }

    // Validate SSRF allowlist BEFORE decoding audio or calling any external transport.
    const upstreamUrl = this.resolveUpstreamUrl(provider, model, input.upstreamUrl);

    const lockedBlockIds = new Set<string>(
      existingBlocks
        .filter((block) => block.status === 'user_locked')
        .map((block) => block.id),
    );

    let audioOggBytes: Uint8Array | null = null;
    if (input.audioOggBase64 !== undefined && input.audioOggBase64.length > 0) {
      audioOggBytes = decodeBase64Strict(input.audioOggBase64);
      const magic = validateOggMagicBytes(audioOggBytes);
      if (!magic.valid) {
        throw new CloudApiError(400, 'INVALID_AUDIO_FORMAT');
      }
    }

    const systemInstruction = buildSystemInstruction(
      input.action,
      [...lockedBlockIds],
      input.courseGlossary,
      preferences,
    );

    const { outline, blocksSinceHeading } = computeOutlineAndHeadingCadence(existingBlocks);

    const contextPayload = {
      action: input.action,
      lectureId: input.lectureId,
      question: input.question ?? null,
      transcriptHint: input.transcriptHint ?? null,
      fullTranscript: input.fullTranscript ?? null,
      outline,
      blocksSinceHeading,
      existingBlocks: existingBlocks.map((b) => ({
        id: b.id,
        sortKey: b.sortKey,
        type: b.type,
        status: b.status,
        readOnly: b.status === 'user_locked',
        contentMd: b.contentMd,
      })),
    };

    let audioDeliveryMode: AudioDeliveryMode = 'text_only';
    let rawModelText = '';

    if (provider === 'gemini') {
      const parts: Array<Record<string, unknown>> = [
        { text: JSON.stringify(contextPayload) },
      ];
      if (audioOggBytes) {
        // ADR-003: Gemini accepts canonical RFC 7845 audio/ogg directly (zero transcode CPU).
        audioDeliveryMode = 'ogg_passthrough';
        parts.push({
          inline_data: {
            mime_type: 'audio/ogg',
            data: encodeBytesToBase64(audioOggBytes),
          },
        });
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.geminiApiKey) {
        headers['x-goog-api-key'] = this.geminiApiKey;
      }

      const response = await this.safeUpstreamFetch(upstreamUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: 'user', parts }],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      });

      const body = (await this.readBoundedUpstreamJson(response)) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      rawModelText = body.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
    } else if (provider === 'openai_transcriptions') {
      if (!audioOggBytes) {
        throw new CloudApiError(400, 'INVALID_AUDIO_FORMAT');
      }
      // ADR-003: OpenAI /v1/audio/transcriptions accepts audio/ogg natively (zero transcode CPU).
      audioDeliveryMode = 'ogg_passthrough';
      const form = new FormData();
      const oggCopy = new Uint8Array(audioOggBytes.byteLength);
      oggCopy.set(audioOggBytes);
      form.append('file', new Blob([oggCopy.buffer], { type: 'audio/ogg' }), 'lecture_chunk.ogg');
      form.append('model', model);
      if (input.courseGlossary) {
        form.append('prompt', input.courseGlossary.slice(0, 500));
      }

      const headers: Record<string, string> = {};
      if (this.openaiApiKey) {
        headers['Authorization'] = `Bearer ${this.openaiApiKey}`;
      }

      const response = await this.safeUpstreamFetch(upstreamUrl, {
        method: 'POST',
        headers,
        body: form,
      });

      const body = (await this.readBoundedUpstreamJson(response)) as {
        text?: string;
        mutations?: unknown;
      };
      if (typeof body.text === 'string' && body.mutations === undefined) {
        rawModelText = JSON.stringify({
          verbatimTranscript: body.text,
          answerMd: null,
          citations: [],
          mutations: [],
        });
      } else {
        rawModelText = JSON.stringify(body);
      }
    } else {
      // provider === 'openai_chat_input_audio'
      const userContent: Array<Record<string, unknown>> = [
        { type: 'text', text: JSON.stringify(contextPayload) },
      ];

      if (audioOggBytes) {
        // ADR-003: OpenAI Chat Completions input_audio ONLY accepts wav/mp3 (rejects ogg).
        // Transcode via injected adapter strictly on this route.
        if (!this.oggToWavTranscoder) {
          throw new CloudApiError(422, 'SYNTHESIS_AUDIO_UNSUPPORTED');
        }
        let wavBytes: Uint8Array;
        try {
          wavBytes = await this.oggToWavTranscoder(audioOggBytes);
        } catch {
          throw new CloudApiError(422, 'SYNTHESIS_AUDIO_UNSUPPORTED');
        }
        if (!hasRiffWaveHeader(wavBytes)) {
          throw new CloudApiError(422, 'SYNTHESIS_AUDIO_UNSUPPORTED');
        }
        audioDeliveryMode = 'wav_transcode';
        userContent.push({
          type: 'input_audio',
          input_audio: {
            data: encodeBytesToBase64(wavBytes),
            format: 'wav',
          },
        });
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.openaiApiKey) {
        headers['Authorization'] = `Bearer ${this.openaiApiKey}`;
      }

      const response = await this.safeUpstreamFetch(upstreamUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: userContent },
          ],
          response_format: { type: 'json_object' },
        }),
      });

      const body = (await this.readBoundedUpstreamJson(response)) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      rawModelText = body.choices?.[0]?.message?.content ?? '{}';
    }

    const parsed = extractJsonObject(rawModelText);
    const { mutations, skippedLockedBlockIds, absorbedBlockIdMap } = sanitizeAiMutations(
      parsed['mutations'],
      lockedBlockIds,
    );

    const verbatimTranscript =
      typeof parsed['verbatimTranscript'] === 'string' ? parsed['verbatimTranscript'] : '';
    const answerMd = typeof parsed['answerMd'] === 'string' ? parsed['answerMd'] : null;
    const citations = sanitizeCitations(parsed['citations'], absorbedBlockIdMap);

    return {
      action: input.action,
      lectureId: input.lectureId,
      provider,
      model,
      audioDeliveryMode,
      verbatimTranscript,
      answerMd,
      citations,
      mutations,
      skippedLockedBlockIds,
    };
  }

  private async readBoundedUpstreamJson(response: Response): Promise<Record<string, unknown>> {
    const contentLength = response.headers.get('content-length');
    if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
      const declared = Number.parseInt(contentLength.trim(), 10);
      if (!Number.isSafeInteger(declared) || declared > MAX_UPSTREAM_RESPONSE_BYTES) {
        throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
      }
    }
    if (!response.body) {
      throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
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
        if (total > MAX_UPSTREAM_RESPONSE_BYTES) {
          await reader.cancel();
          throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
        }
        chunks.push(value);
      }
    } catch (err) {
      if (err instanceof CloudApiError) throw err;
      throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
    } finally {
      reader.releaseLock();
    }

    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }

    let parsed: unknown;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(combined);
      parsed = JSON.parse(text);
    } catch {
      throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
    }
    return parsed as Record<string, unknown>;
  }

  private async safeUpstreamFetch(url: URL, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchFn(url.toString(), {
        ...init,
        redirect: 'error',
      });
    } catch {
      throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
    }
    if (!response.ok) {
      throw new CloudApiError(502, 'SYNTHESIS_UNAVAILABLE');
    }
    return response;
  }
}
