import type { QaAppliedEditSummary, QaCitation, QaTurn } from '../transport';
import type { AppSettings, LectureStatus, NoteBlock } from '../types';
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
  | { kind: 'code'; value: string }
  | { kind: 'math'; tex: string; display: boolean };

export type FormattedAnswerSegment =
  | { kind: 'heading'; level: 2 | 3; inlines: FormattedInline[] }
  | { kind: 'paragraph'; inlines: FormattedInline[] }
  | { kind: 'bullets'; items: FormattedInline[][] }
  | { kind: 'numbered'; items: FormattedInline[][] }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'math'; tex: string };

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

export function buildTutorMessages(ctx: TutorPromptContext): TutorChatMessage[] {
  const activeBlocks = ctx.blocks.filter(
    (b) => b.status !== 'retracted' && b.contentMd.trim().length > 0,
  );
  const formattedBlocks: string[] = [];
  let charBudget = 64_000;

  for (const block of activeBlocks) {
    const stamp = formatCitationTimestamp(block.audioStartMs);
    const serialized = JSON.stringify({
      id: block.id,
      type: block.type,
      ...(block.calloutKind ? { callout_kind: block.calloutKind } : {}),
      ...(block.codeLang ? { code_lang: block.codeLang } : {}),
      content_md: block.contentMd.trim(),
    });
    const entry = `[${stamp}] ${serialized}`;
    if (charBudget - entry.length < 0 && formattedBlocks.length > 0) break;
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
    '3. Write inline formulas inside $...$ and standalone formulas inside $$...$$.',
    '4. WHEN ANSWERING A QUESTION ONLY (no request to modify the notes): reply directly in clear Markdown (paragraphs, bullets, formulas, short code blocks), or JSON {"reply_md":"...","ops":[]}.',
    '5. WHEN THE USER ASKS TO INTERACT WITH OR MODIFY THE NOTES (e.g. translate to Vietnamese/English, shorten, expand, reformat, fix wording, add examples/headings/callouts, merge or delete items): output strict JSON ONLY with no surrounding prose:',
    '{"reply_md":"brief confirmation in the user language","edit_summary":"short status e.g. Translated notes to Vietnamese","ops":[{"op":"update_block | insert_after | append_block | append_lines | retract_block","target_id":"exact block id","after_id":"exact anchor id for insert_after","type":"h1 | h2 | h3 | paragraph | bullet | numbered | callout | code | math | divider","callout_kind":"definition | warning | exam_tip | note","code_lang":"optional","content_md":"complete updated markdown"}]}',
    '6. CRITICAL FOR TRANSLATION & WHOLE-NOTE EDITS: Emit update_block for EVERY block that contains text needing changes. Even if a block already has some lines in the target language (e.g. a Vietnamese question/label on top and English bullets/sentences below), you MUST translate EVERY remaining foreign sentence, bullet, and label inside its entire multi-line content_md — never skip mixed-language blocks and never truncate lines.',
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
  return messages;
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

export function parseFormattedInlines(input: string): FormattedInline[] {
  const out: FormattedInline[] = [];
  const pattern =
    /(\$\$[^$]+\$\$|\$(?:\\.|[^$\\])+\$|\\\([\s\S]+?\\\)|`[^`]+`|\*\*[^*]+\*\*)/g;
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
    } else {
      out.push({ kind: 'text', value: raw });
    }
    lastIndex = idx + raw.length;
  }

  if (lastIndex < input.length) out.push({ kind: 'text', value: input.slice(lastIndex) });
  return out.length > 0 ? out : [{ kind: 'text', value: input }];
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
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      segments.push({ kind: 'code', language: lang, code: codeLines.join('\n') });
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
      segments.push({ kind: 'heading', level, inlines: parseFormattedInlines(headingMatch[2]!) });
      i += 1;
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: FormattedInline[][] = [];
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? '').trim())) {
        items.push(parseFormattedInlines((lines[i] ?? '').trim().replace(/^[-*]\s+/, '')));
        i += 1;
      }
      segments.push({ kind: 'bullets', items });
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: FormattedInline[][] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test((lines[i] ?? '').trim())) {
        items.push(parseFormattedInlines((lines[i] ?? '').trim().replace(/^\d+[.)]\s+/, '')));
        i += 1;
      }
      segments.push({ kind: 'numbered', items });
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
        /^\d+[.)]\s+/.test(next)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    segments.push({ kind: 'paragraph', inlines: parseFormattedInlines(paraLines.join(' ')) });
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

function applyExplicitAskOps(
  lectureId: string,
  existingBlocks: NoteBlock[],
  nextRevision: number,
  rawOps: RawTutorOp[],
): { blocks: NoteBlock[]; changedCount: number } {
  const normalizedOps = normalizeTutorOpIds(rawOps);
  const byOriginalId = new Map(existingBlocks.map((b) => [b.id, b]));
  const unlockedView = existingBlocks.map((b) =>
    b.status === 'user_locked' ? { ...b, status: 'stable' as const } : b,
  );
  const lastActive = [...existingBlocks].reverse().find((b) => b.status !== 'retracted');
  const defaultMs = lastActive?.audioEndMs ?? 0;
  const sanitized = sanitizeAiOps(normalizedOps, unlockedView, null, defaultMs, defaultMs).map(
    (op) => {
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
        return {
          ...op,
          status: orig?.status === 'user_locked' ? ('user_locked' as const) : ('stable' as const),
        };
      }
      if (op.kind === 'append') {
        return { ...op, status: 'stable' as const };
      }
      return op;
    },
  );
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
  const EDIT_BATCH_SIZE = 10;
  const shouldBatchTransform =
    activeBlocks.length > EDIT_BATCH_SIZE && isWholeNoteTransformRequest(cleanQuestion);

  let workingBlocks = currentBlocks.map((b) => ({ ...b }));
  let totalChangedCount = 0;
  let finalAnswerMd = '';
  let finalEditSummary: string | null = null;
  let nextRev = params.store.getRevision() + 1;

  if (shouldBatchTransform) {
    for (let start = 0; start < activeBlocks.length; start += EDIT_BATCH_SIZE) {
      const batchSlice = activeBlocks.slice(start, start + EDIT_BATCH_SIZE);
      const batchMessages = buildTutorMessages({
        courseTitle: course?.title ?? '',
        glossaryHint: course?.glossaryHint ?? '',
        lectureTitle: lecture.title,
        lectureStatus: lecture.status,
        blocks: batchSlice,
        recentTranscripts: [],
        priorTurns: [],
        question: cleanQuestion,
      });
      const res = await params.aiClient.askLectureQuestion(settings, batchMessages);
      const parsed = parseTutorResponseWithOps(res.answerMd);
      if (!finalAnswerMd && parsed.answerMd) finalAnswerMd = parsed.answerMd;
      if (!finalEditSummary && parsed.editSummary) finalEditSummary = parsed.editSummary;
      if (parsed.ops.length > 0) {
        const applied = applyExplicitAskOps(params.lectureId, workingBlocks, nextRev++, parsed.ops);
        workingBlocks = applied.blocks;
        totalChangedCount += applied.changedCount;
      }
    }
  } else {
    const promptMessages = buildTutorMessages({
      courseTitle: course?.title ?? '',
      glossaryHint: course?.glossaryHint ?? '',
      lectureTitle: lecture.title,
      lectureStatus: lecture.status,
      blocks: currentBlocks,
      recentTranscripts: params.recentTranscripts,
      priorTurns: params.store.getQaTurns(params.lectureId),
      question: cleanQuestion,
    });
    const response = await params.aiClient.askLectureQuestion(settings, promptMessages);
    const parsed = parseTutorResponseWithOps(response.answerMd);
    finalAnswerMd = parsed.answerMd;
    finalEditSummary = parsed.editSummary;
    if (parsed.ops.length > 0) {
      const applied = applyExplicitAskOps(params.lectureId, workingBlocks, nextRev++, parsed.ops);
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
      const retryMsgs = buildTutorMessages({
        courseTitle: course?.title ?? '',
        glossaryHint: course?.glossaryHint ?? '',
        lectureTitle: lecture.title,
        lectureStatus: lecture.status,
        blocks: slice,
        recentTranscripts: [],
        priorTurns: [],
        question: `${cleanQuestion}\nIMPORTANT: Translate EVERY remaining untranslated English sentence, bullet, label, and sub-section inside each block's content_md completely into natural Vietnamese (even when part of the block is already in Vietnamese). Emit update_block for every listed block id.`,
      });
      const retryRes = await params.aiClient.askLectureQuestion(settings, retryMsgs);
      const retryParsed = parseTutorResponseWithOps(retryRes.answerMd);
      if (retryParsed.ops.length > 0) {
        const applied = applyExplicitAskOps(
          params.lectureId,
          workingBlocks,
          nextRev++,
          retryParsed.ops,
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

  if ((isTranslateVi || isConciseEdit) && active.length > 0 && options?.onApplyBlocks) {
    const snapshot = blocks.map((b) => ({ ...b }));
    const nextBlocks = blocks.map((b) => {
      if (b.status === 'retracted') return b;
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
        ? `Translated ${active.length} notes to Vietnamese`
        : `Condensed ${active.length} notes`,
      changedCount: active.length,
      undone: false,
    };
    answerMd = isTranslateVi
      ? `Đã dịch trực tiếp **${active.length} mục ghi chú** trong bài **${lectureTitle}** sang tiếng Việt.`
      : `Updated **${active.length} notes** in **${lectureTitle}** to be concise and clear.`;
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
