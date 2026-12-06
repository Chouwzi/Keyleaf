import { extractVisualTitle } from '../../living-editor/visual/chartRenderer';
import type { NoteBlock } from '../types';
import type { ParsedAiOp } from './pcAiPipeline';
import { encodePcm16Wav } from './pcAudioEngine';

const LIVE_ACOUSTIC_OVERLAP_MS = 640;
const MAX_OUTLINE_HEADINGS = 10;
const MAX_RECENT_BLOCKS = 8;
const MAX_TRAILING_DRAFTS = 6;
const MAX_PRECEDING_STABLE = 2;
const LIVE_STUB_THRESHOLD = 280;
const REFINER_STUB_THRESHOLD = 450;

const STOP_WORDS = new Set([
  'thì', 'là', 'của', 'và', 'cái', 'cho', 'với', 'nên', 'mà', 'để', 'các', 'một',
  'những', 'này', 'kia', 'đấy', 'đó', 'nhé', 'nha', 'ta', 'mình', 'bạn', 'chúng',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'are', 'was', 'were',
]);

export interface CompactLiveContextResult {
  userContext: string;
  openConstruct: boolean;
  openConstructTargetId: string | null;
  aliasToBlockId: Map<string, string>;
}

export interface CoalescableWavChunk {
  lectureId: string;
  wavBytes: Uint8Array;
  startMs: number;
  endMs: number;
  retries: number;
}

function tokenizeSalient(text: string): Set<string> {
  const raw = text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[$`*_~#\\{}()[\]<>|.,;:!?"'…—–-]+/g, ' ')
    .split(/\s+/);
  const out = new Set<string>();
  for (const tok of raw) {
    if (!tok) continue;
    if (tok.length < 2 && !/^\d$/.test(tok)) continue;
    if (STOP_WORDS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

function isTranscriptCoveredByRecentBlocks(transcript: string, tailBlocks: NoteBlock[]): boolean {
  if (tailBlocks.length === 0) return false;
  const transcriptTokens = tokenizeSalient(transcript);
  if (transcriptTokens.size === 0) return true;
  const blockTokens = tokenizeSalient(tailBlocks.map((b) => b.contentMd).join(' '));
  if (blockTokens.size === 0) return false;
  let matched = 0;
  for (const tok of transcriptTokens) {
    if (blockTokens.has(tok)) matched += 1;
  }
  const ratio = matched / transcriptTokens.size;
  return ratio >= 0.35 || (matched >= 3 && ratio >= 0.28);
}

function selectRecentBlocks(
  active: NoteBlock[],
  openConstructTargetId: string | null,
): NoteBlock[] {
  if (active.length <= MAX_RECENT_BLOCKS) return active;

  let firstTrailingDraftIdx = active.length;
  for (let i = active.length - 1; i >= 0; i -= 1) {
    if (active[i]!.status === 'draft') {
      firstTrailingDraftIdx = i;
    } else {
      break;
    }
  }

  const trailingDrafts = active.slice(firstTrailingDraftIdx);
  let selected: NoteBlock[];
  if (trailingDrafts.length > 0) {
    const keptDrafts = trailingDrafts.slice(-MAX_TRAILING_DRAFTS);
    const precedingStable: NoteBlock[] = [];
    for (let i = firstTrailingDraftIdx - 1; i >= 0 && precedingStable.length < MAX_PRECEDING_STABLE; i -= 1) {
      const candidate = active[i]!;
      if (candidate.status === 'stable' || candidate.status === 'user_locked') {
        precedingStable.unshift(candidate);
      }
    }
    selected = [...precedingStable, ...keptDrafts];
  } else {
    selected = active.slice(-MAX_RECENT_BLOCKS);
  }

  if (openConstructTargetId && !selected.some((b) => b.id === openConstructTargetId)) {
    const openBlock = active.find((b) => b.id === openConstructTargetId);
    if (openBlock) {
      selected = [...selected.slice(-(MAX_RECENT_BLOCKS - 1)), openBlock];
    }
  }

  return selected.slice(-MAX_RECENT_BLOCKS);
}

function looksLikeGfmTable(md: string): boolean {
  return md.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/m.test(md);
}

function formatCompactBlockContent(block: NoteBlock, isOpenTarget: boolean): string {
  const md = block.contentMd.trim();
  if (isOpenTarget || md.length <= LIVE_STUB_THRESHOLD) {
    return md;
  }

  if (block.type === 'code' && (block.codeLang === 'svg' || block.codeLang === 'chart')) {
    const title = extractVisualTitle(block.codeLang, md);
    const label = block.codeLang === 'svg' ? 'svg diagram' : 'chart';
    return title ? `<${label}: ${title} (omitted)>` : `<${label} (omitted)>`;
  }

  if (block.type === 'code') {
    const head = md.slice(0, 160).replace(/\s+/g, ' ').trim();
    return `${head} ... <code omitted, ${md.length} chars>`;
  }

  if (block.type === 'paragraph' && looksLikeGfmTable(md)) {
    const nonEmptyLines = md.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const header = (nonEmptyLines[0] ?? 'table').slice(0, 90);
    const rowCount = Math.max(0, nonEmptyLines.length - 2);
    return `<table: ${header} (${rowCount} rows omitted)>`;
  }

  if (md.length > 440) {
    return `${md.slice(0, 400).trimEnd()}...`;
  }
  return md;
}

export function buildCompactLiveUserContext(
  blocks: NoteBlock[],
  recentTranscripts: string[],
  chunkStartMs: number,
  chunkEndMs: number,
  isOpenConstruct: (b: NoteBlock) => boolean,
  stitchOverlap: (prev: string, curr: string) => string,
): CompactLiveContextResult {
  const active = blocks.filter((b) => b.status !== 'retracted');
  const last = active[active.length - 1];
  const openConstruct = Boolean(last && isOpenConstruct(last));
  const openConstructTargetId = openConstruct && last ? last.id : null;

  const lines: string[] = [];

  // 1. Most stable prefix first (implicit prefix-cache friendly): OUTLINE without IDs
  const headings = active.filter((b) => b.type === 'h1' || b.type === 'h2' || b.type === 'h3');
  if (headings.length > 0) {
    lines.push('OUTLINE:');
    for (const h of headings.slice(-MAX_OUTLINE_HEADINGS)) {
      lines.push(`${h.type}: ${h.contentMd.replace(/\s+/g, ' ').trim().slice(0, 80)}`);
    }
  }

  // 2. Bounded active window with compact b1..b8 aliases
  const recentBlocks = selectRecentBlocks(active, openConstructTargetId);
  const aliasToBlockId = new Map<string, string>();
  const blockIdToAlias = new Map<string, string>();

  if (recentBlocks.length > 0) {
    lines.push('RECENT_BLOCKS:');
    recentBlocks.forEach((b, idx) => {
      const alias = `b${idx + 1}`;
      aliasToBlockId.set(alias, b.id);
      blockIdToAlias.set(b.id, alias);

      const headerParts: string[] = [alias, b.type];
      if (b.type === 'code' && b.codeLang) headerParts.push(`lang=${b.codeLang}`);
      if (b.type === 'callout' && b.calloutKind) headerParts.push(`kind=${b.calloutKind}`);
      if (b.status === 'stable') headerParts.push('stable');
      else if (b.status === 'user_locked') headerParts.push('locked');

      const body = formatCompactBlockContent(b, b.id === openConstructTargetId);
      lines.push(`[${headerParts.join(' ')}] ${body}`);
    });
  }

  // 3. Deduplicated boundary continuity
  const cleanedTranscripts = recentTranscripts
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (cleanedTranscripts.length > 0) {
    const lastRaw = cleanedTranscripts[cleanedTranscripts.length - 1]!;
    lines.push(`LAST_BOUNDARY_TAIL: "${lastRaw.slice(-90)}"`);

    const prevRaw = cleanedTranscripts.length >= 2 ? cleanedTranscripts[cleanedTranscripts.length - 2]! : '';
    const latestStitched = (prevRaw ? stitchOverlap(prevRaw, lastRaw) : lastRaw) || lastRaw;

    if (!isTranscriptCoveredByRecentBlocks(latestStitched, recentBlocks.slice(-2))) {
      lines.push('RECENT_TRANSCRIPTS:');
      lines.push(`1. ${latestStitched.slice(0, 220)}`);
    }
  }

  // 4. Volatile per-clip metadata placed LAST to preserve prefix stability
  const volatileLines: string[] = [
    `ACOUSTIC_OVERLAP_MS: ${LIVE_ACOUSTIC_OVERLAP_MS}`,
    `CLIP_WINDOW_MS: ${Math.max(0, chunkStartMs)}..${Math.max(chunkStartMs, chunkEndMs)}`,
    `open_construct: ${openConstruct}`,
  ];
  if (openConstructTargetId) {
    const targetAlias = blockIdToAlias.get(openConstructTargetId) ?? openConstructTargetId;
    volatileLines.push(`open_construct_target_id: ${targetAlias}`);
  }

  const prefixText = lines.join('\n');
  const volatileText = volatileLines.join('\n');
  const maxPrefixChars = 5400 - volatileText.length - 1;
  const boundedPrefix =
    prefixText.length > maxPrefixChars ? prefixText.slice(0, Math.max(0, maxPrefixChars)) : prefixText;

  const userContext = boundedPrefix ? `${boundedPrefix}\n${volatileText}` : volatileText;

  return {
    userContext,
    openConstruct,
    openConstructTargetId,
    aliasToBlockId,
  };
}

export function resolveAliasedOps(
  ops: ParsedAiOp[],
  aliasToBlockId: ReadonlyMap<string, string>,
): ParsedAiOp[] {
  if (ops.length === 0 || aliasToBlockId.size === 0) return ops;

  const resolveId = (rawId: string | undefined): string | undefined => {
    if (!rawId) return rawId;
    return aliasToBlockId.get(rawId) ?? aliasToBlockId.get(rawId.trim().toLowerCase()) ?? rawId;
  };

  return ops.map((op) => {
    const targetId = resolveId(op.targetId);
    const afterId = resolveId(op.afterId);
    if (targetId === op.targetId && afterId === op.afterId) return op;
    return { ...op, targetId, afterId };
  });
}

function readAscii(bytes: Uint8Array, offset: number, len: number): string {
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

function decodePcm16Mono16kWav(wavBytes: Uint8Array): Int16Array | null {
  if (wavBytes.byteLength <= 44) return null;
  if (readAscii(wavBytes, 0, 4) !== 'RIFF' || readAscii(wavBytes, 8, 4) !== 'WAVE') return null;
  if (readAscii(wavBytes, 12, 4) !== 'fmt ' || readAscii(wavBytes, 36, 4) !== 'data') return null;

  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  const fmtChunkSize = view.getUint32(16, true);
  const audioFormat = view.getUint16(20, true);
  const numChannels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bitsPerSample = view.getUint16(34, true);
  if (fmtChunkSize !== 16 || audioFormat !== 1 || numChannels !== 1 || sampleRate !== 16_000 || bitsPerSample !== 16) {
    return null;
  }

  const dataByteLen = view.getUint32(40, true);
  if (dataByteLen < 2 || dataByteLen % 2 !== 0 || 44 + dataByteLen > wavBytes.byteLength) {
    return null;
  }

  const sampleCount = dataByteLen / 2;
  const pcm = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    pcm[i] = view.getInt16(44 + i * 2, true);
  }
  return pcm;
}

export function coalesceQueuedWavChunks<T extends CoalescableWavChunk>(
  queue: T[],
  maxCombinedMs = 20_000,
): { merged: T; consumedCount: number } {
  const first = queue[0]!;
  if (queue.length <= 1 || first.retries > 0) {
    return { merged: first, consumedCount: 1 };
  }

  const firstPcm = decodePcm16Mono16kWav(first.wavBytes);
  if (!firstPcm) {
    return { merged: first, consumedCount: 1 };
  }

  const slices: Int16Array[] = [firstPcm];
  let totalSamples = firstPcm.length;
  let prev = first;
  let consumedCount = 1;

  for (let i = 1; i < queue.length; i += 1) {
    const next = queue[i]!;
    if (next.lectureId !== first.lectureId || next.retries > 0) break;
    if (next.startMs < prev.startMs || next.endMs < prev.endMs) break;
    if (next.endMs - first.startMs > maxCombinedMs) break;

    const nextPcm = decodePcm16Mono16kWav(next.wavBytes);
    if (!nextPcm) break;

    const overlapMs = Math.max(0, prev.endMs - next.startMs);
    const overlapSamples = Math.min(nextPcm.length, Math.round(overlapMs * 16));
    const trimmed = overlapSamples > 0 ? nextPcm.subarray(overlapSamples) : nextPcm;

    slices.push(trimmed);
    totalSamples += trimmed.length;
    prev = next;
    consumedCount += 1;
  }

  if (consumedCount === 1) {
    return { merged: first, consumedCount: 1 };
  }

  const combinedFloat = new Float32Array(totalSamples);
  let cursor = 0;
  for (const slice of slices) {
    for (let i = 0; i < slice.length; i += 1) {
      const sample = slice[i]!;
      combinedFloat[cursor] = sample < 0 ? sample / 0x8000 : sample / 0x7fff;
      cursor += 1;
    }
  }

  const mergedWav = encodePcm16Wav(combinedFloat, 16_000);
  return {
    merged: {
      ...first,
      wavBytes: mergedWav,
      startMs: first.startMs,
      endMs: prev.endMs,
      retries: 0,
    },
    consumedCount,
  };
}

export function buildCompactRefinerPayload(params: {
  slice: NoteBlock[];
  sectionContext: Array<{ id: string; type: string; status: string; content_md: string }>;
  coverage?: {
    transcriptWindow: Array<{ start_ms: number; end_ms: number; verbatim_heard: string }>;
    potentiallyMissedFacts: string[];
  };
  extraPayload?: Record<string, unknown>;
  stubStableVisuals?: boolean;
}): { payloadJson: string; stubbedIds: Set<string> } {
  const stubbedIds = new Set<string>();
  const shouldStub = params.stubStableVisuals ?? true;

  const draftBlocks = params.slice.map((b) => {
    let contentMd = b.contentMd;
    const isVisual = b.type === 'code' && (b.codeLang === 'svg' || b.codeLang === 'chart');

    if (shouldStub && b.status === 'stable' && isVisual && contentMd.length > REFINER_STUB_THRESHOLD) {
      stubbedIds.add(b.id);
      const title = extractVisualTitle(b.codeLang as 'svg' | 'chart', contentMd);
      contentMd = title
        ? `<visual preserved (${b.codeLang}): ${title}>`
        : `<visual preserved (${b.codeLang})>`;
    }

    const entry: Record<string, unknown> = {
      id: b.id,
      type: b.type,
      status: b.status,
      content_md: contentMd,
    };
    if (b.codeLang) entry.code_lang = b.codeLang;
    if (b.calloutKind) entry.callout_kind = b.calloutKind;
    return entry;
  });

  const payload: Record<string, unknown> = {
    ...params.extraPayload,
    ...(params.sectionContext.length > 0 ? { section_context: params.sectionContext } : {}),
    draft_blocks: draftBlocks,
    ...(params.coverage && params.coverage.transcriptWindow.length > 0
      ? {
          transcript_window: params.coverage.transcriptWindow,
          ...(params.coverage.potentiallyMissedFacts.length > 0
            ? { potentially_missed_facts: params.coverage.potentiallyMissedFacts }
            : {}),
        }
      : {}),
  };

  return { payloadJson: JSON.stringify(payload), stubbedIds };
}
