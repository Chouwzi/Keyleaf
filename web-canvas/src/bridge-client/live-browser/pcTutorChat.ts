import type { QaCitation, QaTurn } from '../transport';
import type { AppSettings, LectureStatus, NoteBlock } from '../types';
import type { PcAiClientLike } from './pcAiClient';
import type { PcNotebookStore } from './pcStorage';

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
  let charBudget = 16_000;

  for (const block of activeBlocks) {
    const stamp = formatCitationTimestamp(block.audioStartMs);
    const entry = `[${stamp}] (${block.type}) ${block.contentMd.trim()}`;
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
    'You are an academic and meeting study assistant embedded inside VoiceNote.',
    'Answer questions accurately using the current session notes and recent spoken lines.',
    'Rules:',
    '1. Reply in the same language as the user question (Vietnamese or English).',
    '2. Cite relevant note timestamps in [MM:SS] format whenever referencing captured points.',
    '3. Write inline formulas inside $...$ and standalone formulas inside $$...$$.',
    '4. Use clear paragraphs, concise bullet points, and short code blocks when helpful.',
    '5. If a detail was not mentioned in the session yet, state that briefly before giving helpful background.',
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

export async function runLiveLectureQaTurn(params: {
  store: PcNotebookStore;
  aiClient: PcAiClientLike;
  lectureId: string;
  question: string;
  recentTranscripts: readonly string[];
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
  const promptMessages = buildTutorMessages({
    courseTitle: course?.title ?? '',
    glossaryHint: course?.glossaryHint ?? '',
    lectureTitle: lecture.title,
    lectureStatus: lecture.status,
    blocks: params.store.getBlocks(params.lectureId),
    recentTranscripts: params.recentTranscripts,
    priorTurns: params.store.getQaTurns(params.lectureId),
    question: cleanQuestion,
  });

  const response = await params.aiClient.askLectureQuestion(settings, promptMessages);
  const citations = extractAnswerCitations(
    response.answerMd,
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
      contentMd: response.answerMd,
      createdAt: now + 1,
      citations,
    },
  ];
  params.store.setQaTurns(params.lectureId, nextTurns);
  return nextTurns;
}

export function appendMockLectureQaTurn(
  existing: readonly QaTurn[],
  lectureId: string,
  lectureTitle: string,
  blocks: readonly NoteBlock[],
  question: string,
): QaTurn[] {
  const cleanQuestion = question.trim();
  if (!cleanQuestion) return [...existing];
  const answerMd = synthesizeMockTutorAnswer(cleanQuestion, lectureTitle, blocks);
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
    },
  ];
}
