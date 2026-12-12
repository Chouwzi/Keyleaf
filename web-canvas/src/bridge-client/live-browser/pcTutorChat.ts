import {
  extractVisualTitle,
  getVisualBlockKind,
  isValidVisualContent,
  isVisualBlock,
  parseFormattedAnswerSegments,
  parseFormattedInlines,
  type FormattedAnswerSegment,
  type FormattedInline,
  type VisualBlockKind,
} from '../../shared/noteFormatting';
import type { StudyCardSeed } from '../../shared/study/studyModel';
import { formatCourseVocabulary } from '../../shared/courseVocabulary';
import type { QaAppliedEditSummary, QaCitation, QaTurn } from '../transport';
import type { AppSettings, LectureStatus, NoteBlock } from '../types';
import type { AskStreamEvent } from './pcAiClient';
import {
  applySanitizedOpsToBlocks,
  parseAiPatchJson,
  type PcAiClientLike,
  sanitizeAiOps,
} from './pcAiPipeline';
import type { PcNotebookStore } from './pcStorage';

export {
  getVisualBlockKind,
  isVisualBlock,
  parseFormattedAnswerSegments,
  parseFormattedInlines,
  type FormattedAnswerSegment,
  type FormattedInline,
  type VisualBlockKind,
};

type RawTutorOp = ReturnType<typeof parseAiPatchJson>['ops'][number];

export interface TutorChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type QaStreamPhase = 'thinking' | 'content' | 'updating_notes';

export interface QaStreamState {
  lectureId: string;
  phase: QaStreamPhase;
  text: string;
}

let currentQaStream: QaStreamState | null = null;
const qaStreamListeners = new Set<(state: QaStreamState | null) => void>();

export function getQaStreamState(): QaStreamState | null {
  return currentQaStream;
}

export function publishQaStreamState(next: QaStreamState | null): void {
  if (
    currentQaStream === next ||
    (currentQaStream &&
      next &&
      currentQaStream.lectureId === next.lectureId &&
      currentQaStream.phase === next.phase &&
      currentQaStream.text === next.text)
  ) {
    return;
  }
  currentQaStream = next;
  for (const listener of qaStreamListeners) {
    listener(next);
  }
}

export function subscribeQaStream(listener: (state: QaStreamState | null) => void): () => void {
  qaStreamListeners.add(listener);
  return () => {
    qaStreamListeners.delete(listener);
  };
}

export function resetQaStreamState(): void {
  currentQaStream = null;
  qaStreamListeners.clear();
}

export function isJsonNoteEditStreamPrefix(trimmedText: string): boolean {
  if (!trimmedText) return false;
  if (trimmedText.startsWith('{') || /^<note_ops\b/i.test(trimmedText)) {
    return true;
  }
  if (/^```json(?:\s|$)/i.test(trimmedText) || /^```\s*\{/.test(trimmedText)) {
    return true;
  }
  return false;
}

function isAmbiguousJsonFencePrefix(trimmedText: string): boolean {
  if (/^`{1,3}$/.test(trimmedText)) return true;
  if (/^```(?:j|js|jso)$/i.test(trimmedText)) return true;
  if (/^```\s+$/.test(trimmedText)) return true;
  if (/^<(?:n|no|not|note|note_|note_o|note_op|note_ops)?$/i.test(trimmedText)) return true;
  return false;
}

export function mapAskStreamEventToQaState(
  lectureId: string,
  ev: AskStreamEvent,
  options?: { expectNoteEdit?: boolean },
): QaStreamState {
  if (ev.phase === 'thinking') {
    return {
      lectureId,
      phase: options?.expectNoteEdit ? 'updating_notes' : 'thinking',
      text: '',
    };
  }
  const trimmed = ev.text.trimStart();
  if (options?.expectNoteEdit || isJsonNoteEditStreamPrefix(trimmed)) {
    return {
      lectureId,
      phase: 'updating_notes',
      text: '',
    };
  }
  if (isAmbiguousJsonFencePrefix(trimmed)) {
    return {
      lectureId,
      phase: 'thinking',
      text: '',
    };
  }
  return {
    lectureId,
    phase: 'content',
    text: trimmed,
  };
}

export interface TutorPromptContext {
  courseTitle: string;
  glossaryHint: string;
  lectureTitle: string;
  lectureStatus: LectureStatus;
  blocks: readonly NoteBlock[];
  recentTranscripts: readonly string[];
  priorTurns: readonly QaTurn[];
  question: string;
}

const VISUAL_EDIT_ASCII_RE = /\b(?:svg|diagrams?|charts?|flowcharts?|visuals?)\b/i;
const VISUAL_EDIT_VI_RE =
  /(?<![\p{L}\p{N}_])(?:sơ\s+đồ|biểu\s+đồ|hình\s+vẽ)(?![\p{L}\p{N}_])/iu;

export function isVisualEditRequest(question: string): boolean {
  const normalized = question.normalize('NFC');
  return VISUAL_EDIT_ASCII_RE.test(normalized) || VISUAL_EDIT_VI_RE.test(normalized);
}

export function formatCitationTimestamp(ms: number): string {
  const safeSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function parseCitationTimestampMs(label: string): number | null {
  const parts = label.split(':').map((part) => Number.parseInt(part, 10));
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;
  if (parts.length === 2) return (parts[0]! * 60 + parts[1]!) * 1000;
  if (parts.length === 3) return (parts[0]! * 3600 + parts[1]! * 60 + parts[2]!) * 1000;
  return null;
}

export function cleanTutorAnswer(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^\s*```(?:text|plain)?\s*\n([\s\S]*?)\n```\s*$/i, '$1')
    .trim();
}

export function buildTutorRequest(ctx: TutorPromptContext): {
  messages: TutorChatMessage[];
  readOnlyVisualIds: Set<string>;
} {
  const activeBlocks = ctx.blocks.filter(
    (b) => b.status !== 'retracted' && b.contentMd.trim().length > 0,
  );
  const isWholeTransform = isWholeNoteTransformRequest(ctx.question);
  const isVisualTargeted = isVisualEditRequest(ctx.question);
  const readOnlyVisualIds = new Set<string>();
  const formattedBlocks: string[] = [];
  let charBudget = 64_000;
  let budgetExhausted = false;

  for (const block of activeBlocks) {
    const stamp = formatCitationTimestamp(block.audioStartMs);
    const visualKind = getVisualBlockKind(block);
    const trimmedContent = block.contentMd.trim();
    const shouldStubVisual =
      visualKind !== null &&
      !isVisualTargeted &&
      (isWholeTransform || trimmedContent.length > 600);
    if (shouldStubVisual) {
      readOnlyVisualIds.add(block.id);
    }
    if (budgetExhausted) continue;

    const contentForPrompt =
      shouldStubVisual && visualKind !== null
        ? `[Visual (${visualKind}, read-only): ${extractVisualTitle(visualKind, trimmedContent) || 'diagram'}]`
        : trimmedContent;

    const serialized = JSON.stringify({
      id: block.id,
      type: block.type,
      ...(block.calloutKind ? { callout_kind: block.calloutKind } : {}),
      ...(block.codeLang ? { code_lang: block.codeLang } : {}),
      ...(shouldStubVisual ? { read_only: true } : {}),
      content_md: contentForPrompt,
    });
    const entry = `[${stamp}] ${serialized}`;
    if (charBudget - entry.length < 0 && formattedBlocks.length > 0) {
      budgetExhausted = true;
      continue;
    }
    formattedBlocks.push(entry);
    charBudget -= entry.length;
  }

  const notesSection =
    formattedBlocks.length > 0
      ? formattedBlocks.join('\n')
      : '(Session notes are still warming up; rely on recent spoken lines and course subject.)';

  const cleanedRecentSpeech = ctx.recentTranscripts
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0 && !/^(?:\.{2,}|…+)$/.test(line));

  const systemPrompt = [
    'You are an academic and meeting study assistant AND interactive note co-editor embedded inside Keyleaf.',
    'You can BOTH answer questions about the session AND directly edit, translate, rewrite, reorganize, add, or delete blocks in the session notes whenever the user asks.',
    'Rules:',
    '1. Reply in the same language requested by the user (Vietnamese or English).',
    '2. Cite relevant note timestamps in [MM:SS] format whenever referencing captured points.',
    '3. Write inline formulas inside $...$, standalone formulas inside $$...$$, and use ==highlight== (or ==[amber|blue|green|rose|purple]text==), **bold**, *italic*, ~~strike~~, <u>underline</u> purposefully for key terms. Structure notes with real h1/h2/h3 headings (never bold-only bullet pseudo-headings), 2-space sub-bullets ("  - detail"), and grouped multi-line numbered steps ("1. ...\\n2. ...") inside a single numbered block.',
    '4. WHEN ANSWERING A QUESTION ONLY (no request to modify the notes): reply directly in clear Markdown (paragraphs, bullets, GFM pipe tables, formulas, code blocks, fenced ```svg diagrams, or fenced ```chart JSON specs), or JSON {"reply_md":"...","ops":[]}.',
    '5. WHEN THE USER ASKS TO INTERACT WITH OR MODIFY THE NOTES (e.g. translate to Vietnamese/English, shorten, expand, reformat, fix wording, add examples/headings/callouts/tables/diagrams/charts, merge or delete items): output strict JSON ONLY with no surrounding prose:',
    '{"reply_md":"brief confirmation in the user language","edit_summary":"short status e.g. Translated notes to Vietnamese","ops":[{"op":"update_block | insert_after | insert_before | append_block | append_lines | retract_block","target_id":"exact block id","after_id":"exact anchor id for insert_after","before_id":"exact anchor id for insert_before","type":"h1 | h2 | h3 | paragraph | bullet | numbered | callout | code | math | divider","callout_kind":"definition | warning | exam_tip | note","code_lang":"optional (svg | chart | language)","content_md":"complete updated markdown"}]}',
    '6. RICH VISUALS IN NOTES: For comparison or trace tables, use type "paragraph" with GFM pipe table syntax. For diagrams (graphs, trees, flowcharts, timelines, architectures), use type "code", code_lang "svg" with a self-contained <svg viewBox=\'0 0 640 340\'><title>...</title>...</svg> (prefer single-quoted attributes, transparent background, legible font-size=\'13\', semantic colors #2563eb/#059669/#d97706/#dc2626/#7c3aed/currentColor, and no <script>/<style>/<image>/<foreignObject>). For quantitative charts, use type "code", code_lang "chart" with valid ChartSpec JSON {"chartType":"bar|horizontal_bar|line|area|pie|donut|scatter|radar","title":"...","labels":[...],"series":[{"name":"...","values":[...]}]} using only grounded numbers (never fabricate data).',
    '7. CRITICAL FOR TRANSLATION & WHOLE-NOTE EDITS: Emit update_block for EVERY block that contains text needing changes. Even if a block already has some lines in the target language (e.g. a Vietnamese question/label on top and English bullets/sentences below), you MUST translate EVERY remaining foreign sentence, bullet, and label inside its entire multi-line content_md — never skip mixed-language blocks and never truncate lines. NEVER modify, overwrite, or retract any block marked [Visual (..., read-only): ...] unless the user explicitly asks to edit or redraw that diagram or chart.',
    '',
    `Course: ${ctx.courseTitle || 'General Study'}`,
    formatCourseVocabulary(ctx.glossaryHint),
    `Session: ${ctx.lectureTitle || 'Current Session'} (${ctx.lectureStatus})`,
    '',
    'Captured session notes:',
    notesSection,
  ]
    .filter((line, idx, arr) => line !== '' || arr[idx - 1] !== '')
    .join('\n');

  const messages: TutorChatMessage[] = [{ role: 'system', content: systemPrompt }];
  for (const turn of ctx.priorTurns.slice(-6)) {
    if (turn.appliedEdit) continue;
    const turnBody = turn.contentMd.trim();
    if (turnBody) messages.push({ role: turn.role, content: turnBody });
  }
  const trimmedQuestion = ctx.question.trim();
  // Place volatile live speech in the latest user turn (never messages[0]) so prefix cache stays hot
  const userContent =
    cleanedRecentSpeech.length > 0
      ? [
          'Recent spoken lines:',
          ...cleanedRecentSpeech.map((line) => `- ${line}`),
          '',
          trimmedQuestion,
        ].join('\n')
      : trimmedQuestion;
  messages.push({ role: 'user', content: userContent });
  return { messages, readOnlyVisualIds };
}

export function buildTutorMessages(ctx: TutorPromptContext): TutorChatMessage[] {
  return buildTutorRequest(ctx).messages;
}

export function extractAnswerCitations(
  answerMd: string,
  blocks: readonly NoteBlock[],
): QaCitation[] {
  const activeBlocks = blocks.filter((b) => b.status !== 'retracted');
  const seen = new Set<string>();
  const citations: QaCitation[] = [];
  const regex = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g;

  for (const match of answerMd.matchAll(regex)) {
    const rawLabel = match[1];
    if (!rawLabel) continue;
    const ms = parseCitationTimestampMs(rawLabel);
    if (ms === null) continue;
    const normalizedLabel = formatCitationTimestamp(ms);
    if (seen.has(normalizedLabel)) continue;
    seen.add(normalizedLabel);

    let bestBlock: NoteBlock | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    let bestStartDiff = Number.POSITIVE_INFINITY;
    for (const block of activeBlocks) {
      const endBound = Math.max(block.audioStartMs + 1, block.audioEndMs);
      const dist =
        ms >= block.audioStartMs && ms < endBound ? 0 : Math.abs(block.audioStartMs - ms);
      const startDiff = Math.abs(block.audioStartMs - ms);
      if (dist < bestDist || (dist === bestDist && startDiff < bestStartDiff)) {
        bestDist = dist;
        bestStartDiff = startDiff;
        bestBlock = block;
      }
    }

    const matchedBlock = bestDist <= 45_000 ? bestBlock : null;
    citations.push({
      label: normalizedLabel,
      blockId: matchedBlock?.id ?? null,
      audioStartMs: matchedBlock ? matchedBlock.audioStartMs : ms,
    });
    if (citations.length >= 5) break;
  }
  return citations;
}

// ─── Study tools: card generation, stepwise hints, course-wide answers ───────

const STUDY_SYSTEM_PROMPT = [
  'You build compact study material from lecture notes.',
  'Rules:',
  '1. Work only from the supplied notes. Never invent facts.',
  '2. Reply with a single JSON object and nothing else.',
  '3. Keep every card about the essence of the idea or one concrete example.',
  '4. Write the question and answer in the language of the notes.',
].join('\n');

/** Caps that keep a study request inside a comfortable prompt size. */
export const STUDY_PROMPT_CHAR_BUDGET = 48_000;

function formatStudyBlocks(blocks: readonly NoteBlock[]): string {
  const lines: string[] = [];
  let remaining = STUDY_PROMPT_CHAR_BUDGET;
  for (const block of blocks) {
    if (block.status === 'retracted') continue;
    if (block.type === 'divider' || block.type === 'audio_bookmark') continue;
    const text = block.contentMd.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const stamp = formatCitationTimestamp(block.audioStartMs);
    const entry = `[${stamp}] (${block.type}) ${text}`;
    if (entry.length > remaining) break;
    remaining -= entry.length;
    lines.push(entry);
  }
  return lines.join('\n');
}

/**
 * Asks the assistant for a small, high-value deck instead of a flood of
 * fragments: 5 to 12 cards, each anchored to a timestamp in the notes.
 */
export function buildStudyCardMessages(
  lectureTitle: string,
  blocks: readonly NoteBlock[],
): TutorChatMessage[] {
  const notes = formatStudyBlocks(blocks);
  const system = [
    STUDY_SYSTEM_PROMPT,
    '',
    `Reply with: {"cards":[{"front":"...","back":"...","at":"mm:ss","tag":"concept|definition|example|formula|exam"}]}`,
    'Give between 5 and 12 cards. "at" must copy one of the timestamps from the notes.',
  ].join('\n');
  const user = [
    `Session: ${lectureTitle || 'Untitled session'}`,
    '',
    'Notes:',
    notes || '(no saved notes yet)',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function parseStudyTimestamp(value: unknown): number {
  if (typeof value !== 'string') return 0;
  const ms = parseCitationTimestampMs(value.trim());
  return ms ?? 0;
}

/**
 * Reads the assistant's card suggestions. Broken entries are skipped rather
 * than failing the whole deck, so a partial answer still produces cards.
 */
export function parseStudyCardResponse(raw: string): StudyCardSeed[] {
  const text = cleanTutorAnswer(raw);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const list = (parsed as { cards?: unknown }).cards;
  if (!Array.isArray(list)) return [];

  const seeds: StudyCardSeed[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const card = entry as Record<string, unknown>;
    const front = typeof card.front === 'string' ? card.front.trim() : '';
    const back = typeof card.back === 'string' ? card.back.trim() : '';
    if (!front || !back) continue;
    const tag = typeof card.tag === 'string' && card.tag.trim() ? card.tag.trim() : 'concept';
    seeds.push({ front, back, startMs: parseStudyTimestamp(card.at), tag });
    if (seeds.length >= 12) break;
  }
  return seeds;
}

/**
 * Builds the hint ladder used when a practice answer is wrong: the assistant
 * is told to nudge with a question first, then narrow down, and only reveal
 * the full solution at the last step.
 */
export function buildPracticeHintMessages(params: {
  lectureTitle: string;
  question: string;
  answer: string;
  attempt: string;
  blocks: readonly NoteBlock[];
}): TutorChatMessage[] {
  const notes = formatStudyBlocks(params.blocks);
  const system = [
    'You are a patient tutor helping a student recall a lecture.',
    'The student already attempted the question and got it wrong.',
    'Rules:',
    '1. Never state the full answer in the first two steps.',
    '2. Step 1 points to where in the session the answer lives.',
    '3. Step 2 names the idea or term to think about, still without the answer.',
    '4. Step 3 only summarises what the student should have concluded.',
    '5. Reply with a single JSON object: {"hints":["...","...","..."]} and nothing else.',
    '6. Use the language of the question.',
  ].join('\n');
  const user = [
    `Session: ${params.lectureTitle || 'Untitled session'}`,
    '',
    `Question: ${params.question}`,
    `Expected answer: ${params.answer}`,
    `Student attempt: ${params.attempt || '(left blank)'}`,
    '',
    'Notes:',
    notes || '(no saved notes yet)',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** Reads the hint ladder, keeping at most three ordered nudges. */
export function parsePracticeHintsResponse(raw: string): string[] {
  const text = cleanTutorAnswer(raw);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const list = (parsed as { hints?: unknown }).hints;
  if (!Array.isArray(list)) return [];
  const hints: string[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const hint = entry.trim();
    if (!hint) continue;
    hints.push(hint);
    if (hints.length >= 3) break;
  }
  return hints;
}

export function synthesizeMockTutorAnswer(
  question: string,
  lectureTitle: string,
  blocks: readonly NoteBlock[],
): string {
  const active = blocks.filter((b) => b.status !== 'retracted' && b.contentMd.trim().length > 0);
  const mathBlock = active.find((b) => b.type === 'math' || b.contentMd.includes('$'));
  const calloutBlock = active.find((b) => b.type === 'callout') ?? active[1] ?? active[0];
  const firstStamp = calloutBlock ? formatCitationTimestamp(calloutBlock.audioStartMs) : '00:14';
  const mathStamp = mathBlock ? formatCitationTimestamp(mathBlock.audioStartMs) : firstStamp;
  const formula = mathBlock
    ? mathBlock.contentMd.replace(/^\$\$|\$\$$/g, '').trim()
    : 'T(n) = O(\\log n)';
  const lowerQ = question.toLowerCase();

  if (lowerQ.includes('practice') || lowerQ.includes('question')) {
    return [
      `Here are practice review questions for **${lectureTitle}**:`,
      '',
      `1. Why does the balance invariant at [${firstStamp}] keep tree height logarithmic?`,
      `2. Trace how a single or double rotation restores balance in $O(1)$ pointer updates.`,
      `3. Verify the runtime relation at [${mathStamp}]:`,
      '',
      `$$${formula.includes('O(') ? 'T(n) = O(\\log n)' : formula}$$`,
    ].join('\n');
  }

  return [
    `Based on **${lectureTitle}**, here is a clear breakdown of your question:`,
    '',
    `- Core principle captured at [${firstStamp}]: ${
      calloutBlock
        ? calloutBlock.contentMd.split('\n')[0]
        : 'Balanced height bounds worst-case depth.'
    }`,
    `- Complexity guarantee at [${mathStamp}]: operations run in logarithmic time with \`height\` updates.`,
    '',
    `$$${formula.startsWith('$$') ? formula.slice(2, -2).trim() : formula}$$`,
  ].join('\n');
}

export interface ParsedTutorTurnPayload {
  answerMd: string;
  editSummary: string | null;
  ops: RawTutorOp[];
}

function cleanBlockIdRef(rawId: string | undefined): string | undefined {
  if (!rawId) return undefined;
  const cleaned = rawId.replace(/^\[?(?:id=)?\s*|\s*\]$/gi, '').trim();
  return cleaned || undefined;
}

function normalizeTutorOpIds(ops: RawTutorOp[]): RawTutorOp[] {
  return ops.map((op) => ({
    ...op,
    targetId: cleanBlockIdRef(op.targetId),
    afterId: cleanBlockIdRef(op.afterId),
    beforeId: cleanBlockIdRef(op.beforeId),
  }));
}

export function parseTutorResponseWithOps(rawAnswerMd: string): ParsedTutorTurnPayload {
  const cleaned = cleanTutorAnswer(rawAnswerMd);
  if (!cleaned) return { answerMd: '', editSummary: null, ops: [] };

  let jsonCandidate: string | null = null;
  let proseFallback = '';

  const tagMatch = cleaned.match(/<note_ops>([\s\S]*?)<\/note_ops>/i);
  if (tagMatch) {
    jsonCandidate = tagMatch[1]!.trim();
    proseFallback = cleaned.replace(tagMatch[0], '').trim();
  } else {
    const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch && /"(?:ops|reply_md)"\s*:/.test(fenceMatch[1]!)) {
      jsonCandidate = fenceMatch[1]!.trim();
      proseFallback = cleaned.replace(fenceMatch[0], '').trim();
    } else if (cleaned.startsWith('{') && /"(?:ops|reply_md)"\s*:/.test(cleaned)) {
      jsonCandidate = cleaned;
    }
  }

  if (!jsonCandidate) {
    return { answerMd: cleaned, editSummary: null, ops: [] };
  }

  const patch = parseAiPatchJson(jsonCandidate);
  const normalizedOps = normalizeTutorOpIds(patch.ops);
  let replyFromJson = '';
  let summaryFromJson: string | null = null;
  try {
    const parsedObj = JSON.parse(jsonCandidate) as Record<string, unknown>;
    if (typeof parsedObj.reply_md === 'string') replyFromJson = parsedObj.reply_md.trim();
    else if (typeof parsedObj.answer_md === 'string') replyFromJson = parsedObj.answer_md.trim();
    if (typeof parsedObj.edit_summary === 'string' && parsedObj.edit_summary.trim()) {
      summaryFromJson = parsedObj.edit_summary.trim().slice(0, 96);
    }
  } catch {
    const replyMatch = jsonCandidate.match(/"reply_md"\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (replyMatch?.[1]) replyFromJson = replyMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim();
    const sumMatch = jsonCandidate.match(/"edit_summary"\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (sumMatch?.[1]) summaryFromJson = sumMatch[1].trim().slice(0, 96);
  }

  if (normalizedOps.length === 0 && !replyFromJson) {
    return { answerMd: proseFallback || cleaned, editSummary: null, ops: [] };
  }

  return {
    answerMd:
      replyFromJson ||
      proseFallback ||
      (normalizedOps.length > 0 ? 'Updated your session notes.' : cleaned),
    editSummary: summaryFromJson,
    ops: normalizedOps,
  };
}

function applyExplicitAskOps(
  lectureId: string,
  existingBlocks: NoteBlock[],
  nextRevision: number,
  rawOps: RawTutorOp[],
  readOnlyVisualIds?: ReadonlySet<string>,
): { blocks: NoteBlock[]; changedCount: number } {
  const normalizedOps = normalizeTutorOpIds(rawOps).filter((op) => {
    if (!readOnlyVisualIds || readOnlyVisualIds.size === 0) return true;
    if (
      (op.op === 'update_block' || op.op === 'append_lines' || op.op === 'retract_block') &&
      op.targetId &&
      readOnlyVisualIds.has(op.targetId)
    ) {
      return false;
    }
    return true;
  });
  if (normalizedOps.length === 0) return { blocks: existingBlocks, changedCount: 0 };

  const byOriginalId = new Map(existingBlocks.map((b) => [b.id, b]));
  const directlyTargetedIds = new Set<string>();
  for (const op of normalizedOps) {
    if (
      (op.op === 'update_block' || op.op === 'append_lines' || op.op === 'retract_block') &&
      op.targetId
    ) {
      directlyTargetedIds.add(op.targetId);
    }
  }

  // Keep read-only and untargeted visual blocks locked inside sanitizeAiOps so
  // tailCodeId / lastTail continuation merging never corrupts an existing SVG or chart.
  const unlockedView = existingBlocks.map((b) => {
    if (readOnlyVisualIds?.has(b.id)) {
      return { ...b, status: 'user_locked' as const };
    }
    if (isVisualBlock(b) && !directlyTargetedIds.has(b.id)) {
      return { ...b, status: 'user_locked' as const };
    }
    return b.status === 'user_locked' ? { ...b, status: 'stable' as const } : b;
  });

  const lastActive = [...existingBlocks].reverse().find((b) => b.status !== 'retracted');
  const defaultMs = lastActive?.audioEndMs ?? 0;
  const tempTimestamps = new Map<string, { audioStartMs: number; audioEndMs: number }>();
  const sanitized = sanitizeAiOps(normalizedOps, unlockedView, null, defaultMs, defaultMs)
    .map((op) => {
      if (op.kind === 'insert_after' || op.kind === 'insert_before') {
        const anchorId = op.kind === 'insert_after' ? op.afterBlockId : op.beforeBlockId;
        const anchor = byOriginalId.get(anchorId) ?? tempTimestamps.get(anchorId);
        const audioStartMs = anchor ? anchor.audioStartMs : op.audioStartMs;
        const audioEndMs = anchor ? anchor.audioEndMs : op.audioEndMs;
        if (op.tempId) {
          tempTimestamps.set(op.tempId, { audioStartMs, audioEndMs });
        }
        return {
          ...op,
          audioStartMs,
          audioEndMs,
          status: 'stable' as const,
        };
      }
      if (op.kind === 'update') {
        const orig = byOriginalId.get(op.targetBlockId);
        const effectiveType = op.type ?? orig?.type;
        const effectiveCodeLang =
          effectiveType === 'code'
            ? (op.codeLang ?? (orig?.type === 'code' ? orig.codeLang : null))
            : op.codeLang;
        return {
          ...op,
          codeLang: effectiveCodeLang,
          status: orig?.status === 'user_locked' ? ('user_locked' as const) : ('stable' as const),
        };
      }
      if (op.kind === 'append') {
        if (op.tempId) {
          tempTimestamps.set(op.tempId, { audioStartMs: op.audioStartMs, audioEndMs: op.audioEndMs });
        }
        return { ...op, status: 'stable' as const };
      }
      return op;
    })
    .filter((op) => {
      if (
        (op.kind === 'update' ||
          op.kind === 'append_lines' ||
          op.kind === 'retract' ||
          op.kind === 'replace') &&
        readOnlyVisualIds?.has(op.targetBlockId)
      ) {
        return false;
      }
      if (op.kind === 'update') {
        const orig = byOriginalId.get(op.targetBlockId);
        const effectiveType = op.type ?? orig?.type ?? 'paragraph';
        const effectiveCodeLang =
          effectiveType === 'code'
            ? (op.codeLang ?? (orig?.type === 'code' ? orig.codeLang : null))
            : null;
        const visualKind = getVisualBlockKind({ type: effectiveType, codeLang: effectiveCodeLang });
        if (visualKind && !isValidVisualContent(visualKind, op.contentMd)) {
          return false;
        }
      } else if (op.kind === 'append' || op.kind === 'insert_after' || op.kind === 'insert_before') {
        const visualKind = getVisualBlockKind({ type: op.type, codeLang: op.codeLang });
        if (visualKind && !isValidVisualContent(visualKind, op.contentMd)) {
          return false;
        }
      } else if (op.kind === 'append_lines') {
        const orig = byOriginalId.get(op.targetBlockId);
        const visualKind = orig ? getVisualBlockKind(orig) : null;
        if (visualKind && !isValidVisualContent(visualKind, `${orig!.contentMd}\n${op.appendedMd}`)) {
          return false;
        }
      } else if (op.kind === 'replace') {
        const visualKind = getVisualBlockKind({
          type: op.replacement.type,
          codeLang: op.replacement.codeLang,
        });
        if (visualKind && !isValidVisualContent(visualKind, op.replacement.contentMd)) {
          return false;
        }
      }
      return true;
    });
  if (sanitized.length === 0) return { blocks: existingBlocks, changedCount: 0 };
  const { blocks, mutations } = applySanitizedOpsToBlocks(
    lectureId,
    existingBlocks,
    nextRevision,
    sanitized,
    { allowUserLocked: true },
  );
  return { blocks, changedCount: mutations.length };
}

const WHOLE_NOTE_TRANSFORM_RE =
  /(?:dịch|translate|viết\s*lại|rewrite|rút\s*gọn|tóm\s*gọn|concise|shorten|chỉnh\s*sửa|sửa\s*lại|chuẩn\s*hóa|reformat|reorganize)/i;

const SINGLE_SECTION_TARGET_RE =
  /(?:^|\s)(?:mục|câu|đoạn|block|phần|dòng)\s+\d+/i;

const TRANSLATE_OTHER_LANG_RE =
  /(?:sang|ra|to|into)\s*(?:tiếng\s*)?(?:anh|english|nhật|japanese|hàn|korean|trung|chinese|pháp|french)/i;

function isWholeNoteTransformRequest(question: string): boolean {
  return WHOLE_NOTE_TRANSFORM_RE.test(question) && !SINGLE_SECTION_TARGET_RE.test(question);
}

function isWholeNoteTranslateToVi(question: string): boolean {
  if (SINGLE_SECTION_TARGET_RE.test(question) || TRANSLATE_OTHER_LANG_RE.test(question)) {
    return false;
  }
  return (
    /(?:^|[\s,.;:!?()[\]"'])dịch(?=$|[\s,.;:!?()[\]"'])/i.test(question) ||
    /(?:sang|ra)\s*tiếng\s*việt|translate.*vietnamese/i.test(question)
  );
}

const ENGLISH_FUNCTION_WORD_RE =
  /\b(?:the|and|for|with|that|this|from|into|over|still|are|is|was|were|will|would|should|could|how|what|why|when|where|before|after|people|because|about|between|through|however|currently|biggest|entire|trying|think|consider|to|of|in|on|at|by|as|or|an|be|has|have|had|can|may|must|not|more|most|some|any|all|their|they|your|our|its|than|then|without|within|during|while|since|until|whether|both|each|other|such|many|much)\b/i;

export function hasUntranslatedEnglishProse(contentMd: string): boolean {
  const stripped = contentMd
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\$[^$\n]*\$/g, ' ');
  for (const rawLine of stripped.split(/\r?\n/)) {
    const line = rawLine.replace(/[*_#>[\]()0-9.,:;!?'"/\\+-]+/g, ' ').trim();
    if (!line) continue;
    const words = line.split(/\s+/).filter(Boolean);
    if (words.length < 4) continue;
    const asciiWords = words.filter((w) => /^[A-Za-z]+$/.test(w));
    if (asciiWords.length >= 4 && asciiWords.length / words.length >= 0.65 && ENGLISH_FUNCTION_WORD_RE.test(line)) {
      return true;
    }
  }
  return false;
}

export async function runLiveLectureQaTurn(params: {
  store: PcNotebookStore;
  aiClient: PcAiClientLike;
  lectureId: string;
  question: string;
  recentTranscripts: readonly string[];
  undoSnapshots?: Map<string, NoteBlock[]>;
  onBlocksMutated?: (lectureId: string) => void;
  onStreamState?: (state: QaStreamState | null) => void;
}): Promise<QaTurn[]> {
  const cleanQuestion = params.question.trim();
  if (!cleanQuestion) return params.store.getQaTurns(params.lectureId);
  const lecture = params.store.getLectures().find((l) => l.id === params.lectureId);
  if (!lecture) throw new Error('Select a session first before asking a question.');
  if (!params.aiClient.askLectureQuestion) {
    throw new Error('Could not reach server. Make sure your AI service is running.');
  }

  const course = params.store.getCourses().find((c) => c.id === lecture.courseId);
  const settings: AppSettings = params.store.getSettings();
  const currentBlocks = params.store.getBlocks(params.lectureId);
  const activeBlocks = currentBlocks.filter(
    (b) => b.status !== 'retracted' && b.type !== 'divider' && b.type !== 'audio_bookmark' && b.contentMd.trim().length > 0,
  );
  const isWholeTransform = isWholeNoteTransformRequest(cleanQuestion);
  const isVisualTargeted = isVisualEditRequest(cleanQuestion);
  const protectedWholeTransformVisualIds =
    isWholeTransform && !isVisualTargeted
      ? new Set(currentBlocks.filter(isVisualBlock).map((b) => b.id))
      : new Set<string>();
  const batchableBlocks =
    isWholeTransform && !isVisualTargeted
      ? activeBlocks.filter((b) => !isVisualBlock(b))
      : activeBlocks;
  const EDIT_BATCH_SIZE = 10;
  const shouldBatchTransform =
    batchableBlocks.length > EDIT_BATCH_SIZE && isWholeTransform && !isVisualTargeted;

  let workingBlocks = currentBlocks.map((b) => ({ ...b }));
  let totalChangedCount = 0;
  let finalAnswerMd = '';
  let finalEditSummary: string | null = null;
  let nextRev = params.store.getRevision() + 1;

  const emitStream = (state: QaStreamState | null) => {
    publishQaStreamState(state);
    params.onStreamState?.(state);
  };

  try {
    if (shouldBatchTransform) {
      emitStream({ lectureId: params.lectureId, phase: 'updating_notes', text: '' });
      for (let start = 0; start < batchableBlocks.length; start += EDIT_BATCH_SIZE) {
        const batchSlice = batchableBlocks.slice(start, start + EDIT_BATCH_SIZE);
        const batchReq = buildTutorRequest({
          courseTitle: course?.title ?? '',
          glossaryHint: course?.glossaryHint ?? '',
          lectureTitle: lecture.title,
          lectureStatus: lecture.status,
          blocks: batchSlice,
          recentTranscripts: [],
          priorTurns: [],
          question: cleanQuestion,
        });
        const res = await params.aiClient.askLectureQuestion(
          settings,
          batchReq.messages,
          (ev) =>
            emitStream(
              mapAskStreamEventToQaState(params.lectureId, ev, { expectNoteEdit: true }),
            ),
        );
        const parsed = parseTutorResponseWithOps(res.answerMd);
        if (!finalAnswerMd && parsed.answerMd) finalAnswerMd = parsed.answerMd;
        if (!finalEditSummary && parsed.editSummary) finalEditSummary = parsed.editSummary;
        if (parsed.ops.length > 0) {
          const readOnlyIds = new Set([
            ...protectedWholeTransformVisualIds,
            ...batchReq.readOnlyVisualIds,
          ]);
          const applied = applyExplicitAskOps(
            params.lectureId,
            workingBlocks,
            nextRev++,
            parsed.ops,
            readOnlyIds,
          );
          workingBlocks = applied.blocks;
          totalChangedCount += applied.changedCount;
        }
      }
    } else {
      emitStream({ lectureId: params.lectureId, phase: 'thinking', text: '' });
      const promptReq = buildTutorRequest({
        courseTitle: course?.title ?? '',
        glossaryHint: course?.glossaryHint ?? '',
        lectureTitle: lecture.title,
        lectureStatus: lecture.status,
        blocks: currentBlocks,
        recentTranscripts: params.recentTranscripts,
        priorTurns: params.store.getQaTurns(params.lectureId),
        question: cleanQuestion,
      });
      const response = await params.aiClient.askLectureQuestion(
        settings,
        promptReq.messages,
        (ev) => emitStream(mapAskStreamEventToQaState(params.lectureId, ev)),
      );
      const parsed = parseTutorResponseWithOps(response.answerMd);
      finalAnswerMd = parsed.answerMd;
      finalEditSummary = parsed.editSummary;
      if (parsed.ops.length > 0) {
        const readOnlyIds = new Set([
          ...protectedWholeTransformVisualIds,
          ...promptReq.readOnlyVisualIds,
        ]);
        const applied = applyExplicitAskOps(
          params.lectureId,
          workingBlocks,
          nextRev++,
          parsed.ops,
          readOnlyIds,
        );
        workingBlocks = applied.blocks;
        totalChangedCount += applied.changedCount;
      }
    }

    // Residual pass: if user asked to translate to Vietnamese and any non-code/non-math block still has untranslated English sentences, translate those remaining blocks even if pass 1 emitted 0 ops!
    if (isWholeNoteTranslateToVi(cleanQuestion)) {
      const hadPriorChanges = totalChangedCount > 0;
      const residual = workingBlocks.filter(
        (b) =>
          b.status !== 'retracted' &&
          b.type !== 'code' &&
          b.type !== 'math' &&
          b.type !== 'divider' &&
          b.type !== 'audio_bookmark' &&
          hasUntranslatedEnglishProse(b.contentMd),
      );
      if (residual.length > 0) {
        emitStream({ lectureId: params.lectureId, phase: 'updating_notes', text: '' });
      }
      for (let start = 0; start < residual.length; start += 8) {
        const slice = residual.slice(start, start + 8);
        const retryReq = buildTutorRequest({
          courseTitle: course?.title ?? '',
          glossaryHint: course?.glossaryHint ?? '',
          lectureTitle: lecture.title,
          lectureStatus: lecture.status,
          blocks: slice,
          recentTranscripts: [],
          priorTurns: [],
          question: `${cleanQuestion}\nIMPORTANT: Translate EVERY remaining untranslated English sentence, bullet, label, and sub-section inside each block's content_md completely into natural Vietnamese (even when part of the block is already in Vietnamese). Emit update_block for every listed block id.`,
        });
        const retryRes = await params.aiClient.askLectureQuestion(
          settings,
          retryReq.messages,
          (ev) =>
            emitStream(
              mapAskStreamEventToQaState(params.lectureId, ev, { expectNoteEdit: true }),
            ),
        );
        const retryParsed = parseTutorResponseWithOps(retryRes.answerMd);
        if (retryParsed.ops.length > 0) {
          const retryReadOnlyIds = new Set([
            ...protectedWholeTransformVisualIds,
            ...retryReq.readOnlyVisualIds,
          ]);
          const applied = applyExplicitAskOps(
            params.lectureId,
            workingBlocks,
            nextRev++,
            retryParsed.ops,
            retryReadOnlyIds,
          );
          if (applied.changedCount > 0 && !hadPriorChanges && totalChangedCount === 0) {
            if (retryParsed.answerMd) finalAnswerMd = retryParsed.answerMd;
            if (retryParsed.editSummary) finalEditSummary = retryParsed.editSummary;
          }
          workingBlocks = applied.blocks;
          totalChangedCount += applied.changedCount;
        }
      }
    }
  } finally {
    emitStream(null);
  }

  let appliedEdit: QaAppliedEditSummary | null = null;
  if (totalChangedCount > 0) {
    const snapshot = currentBlocks.map((b) => ({ ...b }));
    const actionId = `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    params.undoSnapshots?.set(`${params.lectureId}:${actionId}`, snapshot);
    params.store.setBlocks(params.lectureId, workingBlocks);
    params.onBlocksMutated?.(params.lectureId);
    appliedEdit = {
      actionId,
      summary:
        finalEditSummary ??
        `Updated ${totalChangedCount} ${totalChangedCount === 1 ? 'note' : 'notes'}`,
      changedCount: totalChangedCount,
      undone: false,
    };
  }

  const citations = extractAnswerCitations(
    finalAnswerMd,
    params.store.getBlocks(params.lectureId),
  );
  const now = Date.now();
  const nextTurns: QaTurn[] = [
    ...params.store.getQaTurns(params.lectureId),
    {
      id: `qa_u_${now}_${Math.random().toString(36).slice(2, 6)}`,
      lectureId: params.lectureId,
      role: 'user',
      contentMd: cleanQuestion,
      createdAt: now,
    },
    {
      id: `qa_a_${now + 1}_${Math.random().toString(36).slice(2, 6)}`,
      lectureId: params.lectureId,
      role: 'assistant',
      contentMd: finalAnswerMd || 'Updated your session notes.',
      createdAt: now + 1,
      citations,
      ...(appliedEdit ? { appliedEdit } : {}),
    },
  ];
  params.store.setQaTurns(params.lectureId, nextTurns);
  return nextTurns;
}

export function undoLiveLectureQaEdit(params: {
  store: PcNotebookStore;
  undoSnapshots: Map<string, NoteBlock[]>;
  lectureId: string;
  actionId: string;
  onBlocksMutated?: (lectureId: string) => void;
}): boolean {
  const key = `${params.lectureId}:${params.actionId}`;
  const snapshot = params.undoSnapshots.get(key);
  if (!snapshot) return false;
  params.undoSnapshots.delete(key);
  params.store.setBlocks(
    params.lectureId,
    snapshot.map((b) => ({ ...b, revision: params.store.getRevision() + 1 })),
  );
  const updatedTurns = params.store.getQaTurns(params.lectureId).map((t) =>
    t.appliedEdit?.actionId === params.actionId
      ? { ...t, appliedEdit: { ...t.appliedEdit, undone: true } }
      : t,
  );
  params.store.setQaTurns(params.lectureId, updatedTurns);
  params.onBlocksMutated?.(params.lectureId);
  return true;
}

export function appendMockLectureQaTurn(
  existing: readonly QaTurn[],
  lectureId: string,
  lectureTitle: string,
  blocks: readonly NoteBlock[],
  question: string,
  options?: {
    onApplyBlocks?: (nextBlocks: NoteBlock[]) => void;
    undoSnapshots?: Map<string, NoteBlock[]>;
  },
): QaTurn[] {
  const cleanQuestion = question.trim();
  if (!cleanQuestion) return [...existing];
  const lower = cleanQuestion.toLowerCase();
  const active = blocks.filter((b) => b.status !== 'retracted');
  let answerMd: string;
  let appliedEdit: QaAppliedEditSummary | null = null;

  const isTranslateVi =
    /(?:dịch|translate).*(?:tiếng việt|vietnamese)/i.test(cleanQuestion) ||
    lower.includes('sang tiếng việt');
  const isConciseEdit =
    /(?:concise|shorten|tighter|rút gọn|tóm gọn)/i.test(cleanQuestion) && active.length > 0;
  const preserveVisuals = !isVisualEditRequest(cleanQuestion);
  const mutableActive = preserveVisuals ? active.filter((b) => !isVisualBlock(b)) : active;

  if ((isTranslateVi || isConciseEdit) && mutableActive.length > 0 && options?.onApplyBlocks) {
    const snapshot = blocks.map((b) => ({ ...b }));
    const nextBlocks = blocks.map((b) => {
      if (b.status === 'retracted' || (preserveVisuals && isVisualBlock(b))) return b;
      const transformed = isTranslateVi
        ? b.type === 'h1' || b.type === 'h2' || b.type === 'h3'
          ? `Bản dịch tiếng Việt — ${b.contentMd}`
          : `[Tiếng Việt] ${b.contentMd}`
        : b.contentMd.split('\n')[0]!.slice(0, 140);
      return {
        ...b,
        contentMd: transformed,
        status: b.status === 'user_locked' ? ('user_locked' as const) : ('stable' as const),
        revision: b.revision + 1,
        updatedAt: Date.now(),
      };
    });
    const actionId = `mock_act_${Date.now()}_${existing.length}`;
    options.undoSnapshots?.set(`${lectureId}:${actionId}`, snapshot);
    options.onApplyBlocks(nextBlocks);
    appliedEdit = {
      actionId,
      summary: isTranslateVi
        ? `Translated ${mutableActive.length} notes to Vietnamese`
        : `Condensed ${mutableActive.length} notes`,
      changedCount: mutableActive.length,
      undone: false,
    };
    answerMd = isTranslateVi
      ? `Đã dịch trực tiếp **${mutableActive.length} mục ghi chú** trong bài **${lectureTitle}** sang tiếng Việt.`
      : `Updated **${mutableActive.length} notes** in **${lectureTitle}** to be concise and clear.`;
  } else {
    answerMd = synthesizeMockTutorAnswer(cleanQuestion, lectureTitle, blocks);
  }

  const citations = extractAnswerCitations(answerMd, blocks);
  const now = Date.now();
  return [
    ...existing,
    {
      id: `mock_q_${now}_${existing.length}`,
      lectureId,
      role: 'user',
      contentMd: cleanQuestion,
      createdAt: now,
    },
    {
      id: `mock_a_${now + 1}_${existing.length}`,
      lectureId,
      role: 'assistant',
      contentMd: answerMd,
      createdAt: now + 1,
      citations,
      ...(appliedEdit ? { appliedEdit } : {}),
    },
  ];
}
