import type { QaAppliedEditSummary, QaCitation, QaTurn } from '../transport';
import type { AppSettings, LectureStatus, NoteBlock } from '../types';
import {
  normalizeHighlightColor,
  type HighlightColor,
} from '../../living-editor/extensions/HighlightMark';
import {
  extractVisualTitle,
  renderChartSpecToSvg,
} from '../../living-editor/visual/chartRenderer';
import { sanitizeSvg } from '../../living-editor/visual/svgSanitizer';
import {
  parseMarkdownTable,
  type ParsedMarkdownTable,
} from '../../living-editor/visual/tableParser';
import {
  parseAiPatchJson,
  type PcAiClientLike,
  sanitizeAiOps,
} from './pcAiPipeline';
import { applySanitizedOpsToBlocks } from './pcMediaAndExport';
import type { PcNotebookStore } from './pcStorage';

type RawTutorOp = ReturnType<typeof parseAiPatchJson>['ops'][number];

export interface TutorChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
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

export type FormattedInline =
  | { kind: 'text'; value: string }
  | { kind: 'strong'; value: string }
  | { kind: 'em'; value: string }
  | { kind: 'strike'; value: string }
  | { kind: 'underline'; value: string }
  | { kind: 'highlight'; value: string; color: HighlightColor }
  | { kind: 'code'; value: string }
  | { kind: 'math'; tex: string; display: boolean };

export type FormattedAnswerSegment =
  | { kind: 'heading'; level: 2 | 3; inlines: FormattedInline[]; rawText?: string }
  | { kind: 'paragraph'; inlines: FormattedInline[]; rawText?: string }
  | { kind: 'bullets'; items: FormattedInline[][]; rawItems?: string[] }
  | { kind: 'numbered'; items: FormattedInline[][]; rawItems?: string[] }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'math'; tex: string }
  | { kind: 'table'; table: ParsedMarkdownTable }
  | { kind: 'visual'; visualKind: 'svg' | 'chart'; source: string };

export type VisualBlockKind = 'svg' | 'chart';

const VISUAL_EDIT_ASCII_RE = /\b(?:svg|diagrams?|charts?|flowcharts?|visuals?)\b/i;
const VISUAL_EDIT_VI_RE =
  /(?<![\p{L}\p{N}_])(?:sơ\s+đồ|biểu\s+đồ|hình\s+vẽ)(?![\p{L}\p{N}_])/iu;

export function getVisualBlockKind(
  block: Pick<NoteBlock, 'type' | 'codeLang'>,
): VisualBlockKind | null {
  if (block.type !== 'code') return null;
  const lang = block.codeLang?.trim().toLowerCase();
  if (lang === 'svg' || lang === 'svg+xml' || lang === 'xml+svg') return 'svg';
  if (lang === 'chart' || lang === 'chart-json') return 'chart';
  return null;
}

export function isVisualBlock(block: Pick<NoteBlock, 'type' | 'codeLang'>): boolean {
  return getVisualBlockKind(block) !== null;
}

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

  const recentSpeech =
    ctx.recentTranscripts.length > 0
      ? ctx.recentTranscripts.map((line) => `- ${line}`).join('\n')
      : '(No recent live spoken lines.)';

  const systemPrompt = [
    'You are an academic and meeting study assistant AND interactive note co-editor embedded inside VoiceNote.',
    'You can BOTH answer questions about the session AND directly edit, translate, rewrite, reorganize, add, or delete blocks in the session notes whenever the user asks.',
    'Rules:',
    '1. Reply in the same language requested by the user (Vietnamese or English).',
    '2. Cite relevant note timestamps in [MM:SS] format whenever referencing captured points.',
    '3. Write inline formulas inside $...$, standalone formulas inside $$...$$, and use ==highlight== (or ==[amber|blue|green|rose|purple]text==), **bold**, *italic*, ~~strike~~, <u>underline</u> purposefully for key terms.',
    '4. WHEN ANSWERING A QUESTION ONLY (no request to modify the notes): reply directly in clear Markdown (paragraphs, bullets, GFM pipe tables, formulas, code blocks, fenced ```svg diagrams, or fenced ```chart JSON specs), or JSON {"reply_md":"...","ops":[]}.',
    '5. WHEN THE USER ASKS TO INTERACT WITH OR MODIFY THE NOTES (e.g. translate to Vietnamese/English, shorten, expand, reformat, fix wording, add examples/headings/callouts/tables/diagrams/charts, merge or delete items): output strict JSON ONLY with no surrounding prose:',
    '{"reply_md":"brief confirmation in the user language","edit_summary":"short status e.g. Translated notes to Vietnamese","ops":[{"op":"update_block | insert_after | append_block | append_lines | retract_block","target_id":"exact block id","after_id":"exact anchor id for insert_after","type":"h1 | h2 | h3 | paragraph | bullet | numbered | callout | code | math | divider","callout_kind":"definition | warning | exam_tip | note","code_lang":"optional (svg | chart | language)","content_md":"complete updated markdown"}]}',
    '6. RICH VISUALS IN NOTES: For comparison or trace tables, use type "paragraph" with GFM pipe table syntax. For diagrams (graphs, trees, flowcharts, timelines, architectures), use type "code", code_lang "svg" with a self-contained <svg viewBox=\'0 0 640 340\'><title>...</title>...</svg> (prefer single-quoted attributes, transparent background, legible font-size=\'13\', semantic colors #2563eb/#059669/#d97706/#dc2626/#7c3aed/currentColor, and no <script>/<style>/<image>/<foreignObject>). For quantitative charts, use type "code", code_lang "chart" with valid ChartSpec JSON {"chartType":"bar|horizontal_bar|line|area|pie|donut|scatter|radar","title":"...","labels":[...],"series":[{"name":"...","values":[...]}]} using only grounded numbers (never fabricate data).',
    '7. CRITICAL FOR TRANSLATION & WHOLE-NOTE EDITS: Emit update_block for EVERY block that contains text needing changes. Even if a block already has some lines in the target language (e.g. a Vietnamese question/label on top and English bullets/sentences below), you MUST translate EVERY remaining foreign sentence, bullet, and label inside its entire multi-line content_md — never skip mixed-language blocks and never truncate lines. NEVER modify, overwrite, or retract any block marked [Visual (..., read-only): ...] unless the user explicitly asks to edit or redraw that diagram or chart.',
    '',
    `Course: ${ctx.courseTitle || 'General Study'}`,
    ctx.glossaryHint.trim() ? `Key terms: ${ctx.glossaryHint.trim()}` : '',
    `Session: ${ctx.lectureTitle || 'Current Session'} (${ctx.lectureStatus})`,
    '',
    'Captured session notes:',
    notesSection,
    '',
    'Recent spoken lines:',
    recentSpeech,
  ]
    .filter((line, idx, arr) => line !== '' || arr[idx - 1] !== '')
    .join('\n');

  const messages: TutorChatMessage[] = [{ role: 'system', content: systemPrompt }];
  for (const turn of ctx.priorTurns.slice(-6)) {
    if (turn.appliedEdit) continue;
    const turnBody = turn.contentMd.trim();
    if (turnBody) messages.push({ role: turn.role, content: turnBody });
  }
  messages.push({ role: 'user', content: ctx.question.trim() });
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

const INLINE_HIGHLIGHT_PREFIX_RE = /^\[(amber|blue|green|rose|purple)\]([\s\S]+)$/;
const TABLE_DELIMITER_LINE_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;

export function parseFormattedInlines(input: string): FormattedInline[] {
  const out: FormattedInline[] = [];
  const pattern =
    /(\$\$(?:[^$\n]|\$(?!\$))+\$\$|(?<!\$)\$(?!\$)(?:\\.|[^$\\])+(?<!\$)\$(?!\$)|\\\((?:[^\\\n]|\\(?!\)))+\\\)|`[^`]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|==(?:\[(?:amber|blue|green|rose|purple)\])?[^=\n](?:[^=\n]|=(?!=))*==|<mark>[^<\n]+<\/mark>|~~[^~\n](?:[^~\n]|~(?!~))*~~|<u>[^<\n]+<\/u>)/g;
  let lastIndex = 0;

  for (const match of input.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) out.push({ kind: 'text', value: input.slice(lastIndex, idx) });
    const raw = match[0];
    if (raw.startsWith('$$') && raw.endsWith('$$')) {
      out.push({ kind: 'math', tex: raw.slice(2, -2).trim(), display: true });
    } else if (raw.startsWith('$') && raw.endsWith('$')) {
      out.push({ kind: 'math', tex: raw.slice(1, -1).trim(), display: false });
    } else if (raw.startsWith('\\(') && raw.endsWith('\\)')) {
      out.push({ kind: 'math', tex: raw.slice(2, -2).trim(), display: false });
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      out.push({ kind: 'code', value: raw.slice(1, -1) });
    } else if (raw.startsWith('**') && raw.endsWith('**')) {
      out.push({ kind: 'strong', value: raw.slice(2, -2) });
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      out.push({ kind: 'em', value: raw.slice(1, -1) });
    } else if (raw.startsWith('==') && raw.endsWith('==')) {
      const inner = raw.slice(2, -2);
      const colorMatch = inner.match(INLINE_HIGHLIGHT_PREFIX_RE);
      if (colorMatch) {
        out.push({
          kind: 'highlight',
          color: normalizeHighlightColor(colorMatch[1]),
          value: colorMatch[2]!,
        });
      } else {
        out.push({ kind: 'highlight', color: 'amber', value: inner });
      }
    } else if (raw.startsWith('<mark>') && raw.endsWith('</mark>')) {
      out.push({ kind: 'highlight', color: 'amber', value: raw.slice(6, -7) });
    } else if (raw.startsWith('~~') && raw.endsWith('~~')) {
      out.push({ kind: 'strike', value: raw.slice(2, -2) });
    } else if (raw.startsWith('<u>') && raw.endsWith('</u>')) {
      out.push({ kind: 'underline', value: raw.slice(3, -4) });
    } else {
      out.push({ kind: 'text', value: raw });
    }
    lastIndex = idx + raw.length;
  }

  if (lastIndex < input.length) out.push({ kind: 'text', value: input.slice(lastIndex) });
  return out.length > 0 ? out : [{ kind: 'text', value: input }];
}

function hasMarkdownTableStartAt(lines: readonly string[], startIdx: number): boolean {
  const headerLine = (lines[startIdx] ?? '').trim();
  const delimLine = (lines[startIdx + 1] ?? '').trim();
  const firstBodyLine = (lines[startIdx + 2] ?? '').trim();
  if (
    !headerLine.includes('|') ||
    !TABLE_DELIMITER_LINE_RE.test(delimLine) ||
    !firstBodyLine.includes('|')
  ) {
    return false;
  }
  return parseMarkdownTable(`${headerLine}\n${delimLine}\n${firstBodyLine}`) !== null;
}

function tryConsumeMarkdownTable(
  lines: readonly string[],
  startIdx: number,
): { table: ParsedMarkdownTable; nextIdx: number } | null {
  if (!hasMarkdownTableStartAt(lines, startIdx)) return null;
  const headerLine = lines[startIdx]!;
  const delimLine = lines[startIdx + 1]!;
  const collected: string[] = [headerLine, delimLine, lines[startIdx + 2]!];
  let nextIdx = startIdx + 3;

  while (nextIdx < lines.length) {
    const candidate = (lines[nextIdx] ?? '').trim();
    if (
      !candidate ||
      !candidate.includes('|') ||
      candidate.startsWith('```') ||
      candidate.startsWith('$$') ||
      candidate.startsWith('\\[') ||
      /^#{1,3}\s+/.test(candidate) ||
      /^[-*]\s+/.test(candidate) ||
      /^\d+[.)]\s+/.test(candidate)
    ) {
      break;
    }
    if (parseMarkdownTable(`${headerLine}\n${delimLine}\n${candidate}`) === null) {
      break;
    }
    collected.push(lines[nextIdx]!);
    nextIdx += 1;
  }

  const parsed = parseMarkdownTable(collected.join('\n'));
  return parsed ? { table: parsed, nextIdx } : null;
}

export function parseFormattedAnswerSegments(contentMd: string): FormattedAnswerSegment[] {
  const lines = contentMd.replace(/\r\n/g, '\n').split('\n');
  const segments: FormattedAnswerSegment[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = (lines[i] ?? '').trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const primaryLang = lang.split(/\s+/)[0]?.toLowerCase() ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      const body = codeLines.join('\n');
      if (primaryLang === 'svg' || primaryLang === 'svg+xml' || primaryLang === 'xml+svg') {
        segments.push({ kind: 'visual', visualKind: 'svg', source: body });
      } else if (primaryLang === 'chart' || primaryLang === 'chart-json') {
        segments.push({ kind: 'visual', visualKind: 'chart', source: body });
      } else {
        segments.push({ kind: 'code', language: lang, code: body });
      }
      continue;
    }

    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const closeDelim = trimmed.startsWith('$$') ? '$$' : '\\]';
      if (trimmed.endsWith(closeDelim) && trimmed.length > 4) {
        segments.push({ kind: 'math', tex: trimmed.slice(2, -2).trim() });
        i += 1;
        continue;
      }
      const mathLines: string[] = [trimmed.slice(2)];
      i += 1;
      while (i < lines.length) {
        const cur = (lines[i] ?? '').trim();
        if (cur.endsWith(closeDelim)) {
          mathLines.push(cur.slice(0, -2));
          i += 1;
          break;
        }
        mathLines.push(lines[i] ?? '');
        i += 1;
      }
      segments.push({ kind: 'math', tex: mathLines.join('\n').trim() });
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level: 2 | 3 = headingMatch[1]!.length <= 2 ? 2 : 3;
      const rawText = headingMatch[2]!;
      segments.push({ kind: 'heading', level, inlines: parseFormattedInlines(rawText), rawText });
      i += 1;
      continue;
    }

    const tableMatch = tryConsumeMarkdownTable(lines, i);
    if (tableMatch) {
      segments.push({ kind: 'table', table: tableMatch.table });
      i = tableMatch.nextIdx;
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: FormattedInline[][] = [];
      const rawItems: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? '').trim())) {
        const rawItem = (lines[i] ?? '').trim().replace(/^[-*]\s+/, '');
        rawItems.push(rawItem);
        items.push(parseFormattedInlines(rawItem));
        i += 1;
      }
      segments.push({ kind: 'bullets', items, rawItems });
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: FormattedInline[][] = [];
      const rawItems: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test((lines[i] ?? '').trim())) {
        const rawItem = (lines[i] ?? '').trim().replace(/^\d+[.)]\s+/, '');
        rawItems.push(rawItem);
        items.push(parseFormattedInlines(rawItem));
        i += 1;
      }
      segments.push({ kind: 'numbered', items, rawItems });
      continue;
    }

    const paraLines: string[] = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = (lines[i] ?? '').trim();
      if (
        !next ||
        next.startsWith('```') ||
        next.startsWith('$$') ||
        next.startsWith('\\[') ||
        /^#{1,3}\s+/.test(next) ||
        /^[-*]\s+/.test(next) ||
        /^\d+[.)]\s+/.test(next) ||
        hasMarkdownTableStartAt(lines, i)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    const rawText = paraLines.join(' ');
    segments.push({ kind: 'paragraph', inlines: parseFormattedInlines(rawText), rawText });
  }
  return segments;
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

function isValidVisualContent(kind: VisualBlockKind, content: string): boolean {
  if (kind === 'svg') {
    return sanitizeSvg(content, 'qa_check').ok;
  }
  return renderChartSpecToSvg(content, 'qa_check').ok;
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
  const sanitized = sanitizeAiOps(normalizedOps, unlockedView, null, defaultMs, defaultMs)
    .map((op) => {
      if (op.kind === 'insert_after') {
        const anchor = byOriginalId.get(op.afterBlockId);
        if (anchor) {
          return {
            ...op,
            audioStartMs: anchor.audioStartMs,
            audioEndMs: anchor.audioEndMs,
            status: 'stable' as const,
          };
        }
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
      } else if (op.kind === 'append' || op.kind === 'insert_after') {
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

  if (shouldBatchTransform) {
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
      const res = await params.aiClient.askLectureQuestion(settings, batchReq.messages);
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
    const response = await params.aiClient.askLectureQuestion(settings, promptReq.messages);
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
      const retryRes = await params.aiClient.askLectureQuestion(settings, retryReq.messages);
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
