import type { BlockStatus, BlockType, CalloutKind, NoteBlock } from '../types';
import {
  buildCompactLiveUserContext, coalesceQueuedWavChunks, type CompactLiveContextResult, resolveAliasedOps,
} from './pcContextOptimizer';

export { PcAiClient, type PcAiClientLike } from './pcAiClient';
export { coalesceQueuedWavChunks, type CompactLiveContextResult, resolveAliasedOps };
export {
  buildConsolidationSystemPrompt, buildLiveSystemPrompt, buildMasterReviewSystemPrompt,
  type CapturePace, type FinalReviewDepth, type NoteCapturePreferences, type NoteSummaryStyle,
  readStoredNotePreferences, resolveMasterReviewModel,
} from './pcPromptRecipes';

export const ACOUSTIC_OVERLAP_MS = 640;

export interface StreamingVerbatimExtraction { text: string; complete: boolean }

export interface ParsedAiReplacement {
  tempId?: string; type: BlockType; contentMd: string;
  codeLang?: string | null; calloutKind?: CalloutKind | null; targetStatus?: BlockStatus;
}

export interface ParsedAiOp {
  op: 'append_block' | 'insert_after' | 'append_lines' | 'update_block' | 'retract_block';
  tempId?: string; targetId?: string; afterId?: string; type?: BlockType;
  contentMd?: string; appendedMd?: string; codeLang?: string | null;
  calloutKind?: CalloutKind | null; targetStatus?: BlockStatus; reason?: string;
  replacement?: ParsedAiReplacement;
}

export interface ParsedAiPatchResponse {
  verbatimHeard: string; noLectureContent: boolean; ops: ParsedAiOp[];
}

interface NewBlockPayload {
  tempId?: string; type: BlockType; contentMd: string; codeLang: string | null;
  calloutKind: CalloutKind | null; audioStartMs: number; audioEndMs: number; status: BlockStatus;
}

export type SanitizedPcOp =
  | ({ kind: 'append' } & NewBlockPayload)
  | ({ kind: 'insert_after'; afterBlockId: string } & NewBlockPayload)
  | { kind: 'append_lines'; targetBlockId: string; appendedMd: string; audioEndMs: number }
  | { kind: 'update'; targetBlockId: string; type?: BlockType; contentMd: string; codeLang?: string | null; calloutKind?: CalloutKind | null; status?: BlockStatus }
  | { kind: 'retract'; targetBlockId: string; reason?: string | null }
  | { kind: 'replace'; targetBlockId: string; reason?: string | null; replacement: NewBlockPayload };

function normalizeMatchWord(raw: string): string {
  return raw.normalize('NFC').toLowerCase().replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '');
}

export function stitchOverlappingTranscript(
  prevTranscript: string,
  currentTranscript: string,
): string {
  const prevTrim = prevTranscript.trim();
  const currTrim = currentTranscript.trim();
  if (!prevTrim || !currTrim) return currTrim;

  const prevWords = prevTrim.split(/\s+/).map(normalizeMatchWord).filter(Boolean);
  const currTokens: Array<{ norm: string; endIndex: number }> = [];
  const tokenRegex = /\S+/g;
  let match: RegExpExecArray | null = tokenRegex.exec(currTrim);
  while (match !== null) {
    const norm = normalizeMatchWord(match[0]);
    if (norm) currTokens.push({ norm, endIndex: match.index + match[0].length });
    match = tokenRegex.exec(currTrim);
  }
  if (prevWords.length === 0 || currTokens.length === 0) return currTrim;

  const maxOverlap = Math.min(12, prevWords.length, currTokens.length);
  for (let k = maxOverlap; k >= 1; k -= 1) {
    if (k === 1 && currTokens[0]!.norm.length < 6) continue;
    let matchesAll = true;
    for (let i = 0; i < k; i += 1) {
      if (prevWords[prevWords.length - k + i] !== currTokens[i]!.norm) {
        matchesAll = false;
        break;
      }
    }
    if (matchesAll) {
      return currTrim.slice(currTokens[k - 1]!.endIndex).replace(/^[\s.,;:!?\-–—]+/, '').trim();
    }
  }
  return currTrim;
}

export function isOpenConstructBlock(block: NoteBlock): boolean {
  const text = block.contentMd.trim();
  if (!text) return false;

  if (block.type === 'code') {
    if (block.codeLang === 'svg') return !/<\/svg\s*>/i.test(text);
    if (block.codeLang === 'chart') {
      const stripped = text.replace(/^```(?:json|chart)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
      try {
        const parsed: unknown = JSON.parse(stripped);
        if (parsed && typeof parsed === 'object') return false;
      } catch {
        // Incomplete JSON falls through to bracket balance check
      }
    }
    let braces = 0, parens = 0, brackets = 0;
    let inStr: string | null = null;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!;
      if (inStr) {
        if (ch === '\\') i += 1;
        else if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
      else if (ch === '{') braces += 1; else if (ch === '}') braces -= 1;
      else if (ch === '(') parens += 1; else if (ch === ')') parens -= 1;
      else if (ch === '[') brackets += 1; else if (ch === ']') brackets -= 1;
    }
    return braces > 0 || parens > 0 || brackets > 0;
  }

  if (block.type === 'math') {
    let braces = 0, displayDollars = 0;
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '\\') { i += 1; continue; }
      if (text[i] === '$' && text[i + 1] === '$') { displayDollars += 1; i += 1; continue; }
      if (text[i] === '{') braces += 1; else if (text[i] === '}') braces -= 1;
    }
    const begins = (text.match(/\\begin\{[^}]+\}/g) ?? []).length;
    const ends = (text.match(/\\end\{[^}]+\}/g) ?? []).length;
    return braces > 0 || displayDollars % 2 !== 0 || begins > ends;
  }
  return false;
}

export function buildLiveUserContext(
  blocks: NoteBlock[], recentTranscripts: string[], chunkStartMs: number, chunkEndMs: number,
): CompactLiveContextResult {
  return buildCompactLiveUserContext(
    blocks, recentTranscripts, chunkStartMs, chunkEndMs, isOpenConstructBlock, stitchOverlappingTranscript,
  );
}

const LATEX_R_CMDS = new Set(['right', 'rightarrow', 'Rightarrow', 'rceil', 'rfloor', 'rangle', 'rho', 'rm']);
const LATEX_T_CMDS = new Set(['text', 'textbf', 'textit', 'texttt', 'times', 'theta', 'tau', 'tilde', 'tfrac', 'tbinom', 'tan', 'top']);
const LATEX_N_CMDS = new Set(['nabla', 'neq', 'ne', 'notin', 'neg', 'nu', 'nleq', 'ngeq', 'newline']);

function isLatexEscapeCmd(next: string, cmd: string, nextAfterCmd: string | undefined): boolean {
  const brace = nextAfterCmd === '{' || nextAfterCmd === '[';
  return (
    ((next === 'b' || next === 'f') && cmd.length >= 2) ||
    (next === 'r' && (LATEX_R_CMDS.has(cmd) || (brace && cmd.length >= 2))) ||
    (next === 't' && (LATEX_T_CMDS.has(cmd) || (brace && cmd.length >= 2))) ||
    (next === 'n' && (LATEX_N_CMDS.has(cmd) || (brace && cmd.length >= 2)))
  );
}

export function extractStreamingVerbatimHeard(rawFragment: string): StreamingVerbatimExtraction {
  let cleaned = rawFragment.replace(/^\uFEFF/, '').trimStart();
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trimStart();
  if (/<think>/i.test(cleaned)) return { text: '', complete: false };
  if (cleaned.startsWith('```')) cleaned = cleaned.replace(/^```(?:json)?\s*/i, '');
  const keyMatch = /"(?:verbatim_heard|raw_transcript)"\s*:\s*"/.exec(cleaned);
  if (!keyMatch) return { text: '', complete: false };

  let out = '';
  for (let i = keyMatch.index + keyMatch[0].length; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (ch === '"') return { text: out, complete: true };
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i + 1 >= cleaned.length) break;
    const next = cleaned[i + 1]!;
    if (next === '"' || next === '\\' || next === '/') {
      out += next;
      i += 1;
    } else if (next === 'u') {
      const tail = cleaned.slice(i + 2, i + 6);
      if (tail.length < 4 && /^[0-9a-fA-F]*$/.test(tail)) break;
      if (/^[0-9a-fA-F]{4}$/.test(tail)) {
        out += String.fromCharCode(Number.parseInt(tail, 16));
        i += 5;
      } else {
        out += '\\u';
        i += 1;
      }
    } else if ('bfnrt'.includes(next)) {
      const cmd = cleaned.slice(i + 1).match(/^[a-zA-Z]+/)?.[0] ?? '';
      if (i + 1 + cmd.length >= cleaned.length) break;
      if (isLatexEscapeCmd(next, cmd, cleaned[i + 1 + cmd.length])) {
        out += `\\${next}`;
      } else {
        out += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next === 'b' ? '\b' : '\f';
      }
      i += 1;
    } else {
      out += `\\${next}`;
      i += 1;
    }
  }
  return { text: out, complete: false };
}

function repairJsonString(rawInput: string): string {
  let cleaned = rawInput.replace(/^\uFEFF/, '').trim();
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  }
  const firstBrace = cleaned.indexOf('{');
  if (firstBrace < 0) return '';
  cleaned = cleaned.slice(firstBrace);

  let out = '';
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        const next = cleaned[i + 1];
        if (!next) {
          escaped = true;
          out += ch;
          continue;
        }
        if (next === '\\' || next === '"' || next === '/') {
          out += `\\${next}`;
          i += 1;
          continue;
        }
        if (next === 'u' && /^[0-9a-fA-F]{4}/.test(cleaned.slice(i + 2, i + 6))) {
          out += cleaned.slice(i, i + 6);
          i += 5;
          continue;
        }
        if ('bfnrt'.includes(next)) {
          const cmd = cleaned.slice(i + 1).match(/^[a-zA-Z]+/)?.[0] ?? '';
          out += isLatexEscapeCmd(next, cmd, cleaned[i + 1 + cmd.length]) ? `\\\\${next}` : `\\${next}`;
          i += 1;
          continue;
        }
        out += `\\\\${next}`;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
      } else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else out += ch;
      continue;
    }

    if (ch === ',') {
      const rest = cleaned.slice(i + 1).trimStart();
      if (rest.startsWith('}') || rest.startsWith(']') || rest.length === 0) continue;
    }

    if (ch === '"') { inString = true; out += ch; }
    else if (ch === '{') { stack.push('}'); out += ch; }
    else if (ch === '[') { stack.push(']'); out += ch; }
    else if (ch === '}' || ch === ']') {
      if (stack[stack.length - 1] === ch) stack.pop();
      out += ch;
      if (stack.length === 0) break;
    } else out += ch;
  }

  if (inString) out += '"';
  out = out.trimEnd().replace(/,\s*$/, '');
  while (stack.length > 0) out += stack.pop();
  return out;
}

const BLOCK_TYPE_MAP: Record<string, BlockType> = {
  h1: 'h1', heading1: 'h1', heading_1: 'h1',
  h2: 'h2', heading2: 'h2', heading_2: 'h2',
  h3: 'h3', heading3: 'h3', heading_3: 'h3',
  paragraph: 'paragraph', text: 'paragraph', p: 'paragraph', table: 'paragraph', markdown_table: 'paragraph',
  bullet: 'bullet', bullet_list: 'bullet', ul: 'bullet',
  numbered: 'numbered', numbered_list: 'numbered', ol: 'numbered',
  callout: 'callout', code: 'code', code_block: 'code',
  svg: 'code', diagram: 'code', visual: 'code', chart: 'code', flowchart: 'code', graph: 'code',
  math: 'math', latex: 'math', equation: 'math', divider: 'divider', hr: 'divider',
};

const CALLOUT_KIND_MAP: Record<string, CalloutKind> = {
  definition: 'definition', def: 'definition', warning: 'warning', important: 'warning',
  exam_tip: 'exam_tip', tip: 'exam_tip', note: 'note', info: 'note',
};

const CODE_LANG_ALIASES: Record<string, string> = {
  'c++': 'cpp', cxx: 'cpp', cc: 'cpp', py: 'python',
  js: 'javascript', ts: 'typescript', sh: 'bash', zsh: 'bash', shell: 'bash',
  'svg+xml': 'svg', 'xml+svg': 'svg', diagram: 'svg', flowchart: 'svg',
  'chart-json': 'chart', chartjs: 'chart', 'graph-json': 'chart',
};

const SVG_RAW_TYPES = new Set(['svg', 'diagram', 'visual', 'flowchart', 'graph']);

function normalizeBlockType(raw: unknown): BlockType | undefined {
  return typeof raw === 'string' ? BLOCK_TYPE_MAP[raw.trim().toLowerCase()] : undefined;
}

function normalizeCalloutKind(raw: unknown): CalloutKind | null {
  return typeof raw === 'string' ? (CALLOUT_KIND_MAP[raw.trim().toLowerCase()] ?? null) : null;
}

function normalizeCodeLang(raw: string | null | undefined): string | null {
  const cleaned = raw?.trim().toLowerCase();
  return cleaned ? (CODE_LANG_ALIASES[cleaned] ?? cleaned) : null;
}

function resolveVisualCodeLang(rawType: unknown, rawLang: unknown, contentMd: string): string | null {
  const rawTypeStr = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  const explicit = typeof rawLang === 'string' ? normalizeCodeLang(rawLang) : null;
  const trimmed = contentMd.replace(/^```(?:svg|json|chart|xml)?\s*/i, '').trim();
  const looksLikeSvg = /^<svg[\s>]/i.test(trimmed);
  const looksLikeChartJson = trimmed.startsWith('{') && /"chartType"\s*:/.test(trimmed);
  if (explicit) {
    if (rawTypeStr === 'chart' && explicit === 'json') return 'chart';
    if (SVG_RAW_TYPES.has(rawTypeStr) && explicit === 'xml') return 'svg';
    return explicit;
  }
  if (rawTypeStr === 'chart') return looksLikeSvg ? 'svg' : 'chart';
  if (SVG_RAW_TYPES.has(rawTypeStr)) return looksLikeChartJson ? 'chart' : 'svg';
  return null;
}

export function parseAiPatchJson(rawText: string): ParsedAiPatchResponse {
  const repaired = repairJsonString(rawText);
  if (!repaired) return { verbatimHeard: '', noLectureContent: false, ops: [] };

  let root: Record<string, unknown> | null = null;
  try {
    root = JSON.parse(repaired) as Record<string, unknown>;
  } catch {
    return { verbatimHeard: '', noLectureContent: false, ops: [] };
  }
  if (!root || typeof root !== 'object') {
    return { verbatimHeard: '', noLectureContent: false, ops: [] };
  }

  const verbatimHeard =
    typeof root.verbatim_heard === 'string'
      ? root.verbatim_heard
      : typeof root.raw_transcript === 'string'
        ? root.raw_transcript
        : '';
  const noLectureContent = Boolean(root.no_lecture_content);
  const rawOps = Array.isArray(root.ops) ? root.ops : [];
  const ops: ParsedAiOp[] = [];

  for (const item of rawOps) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawOpName = String(obj.op ?? obj.action ?? '').trim().toLowerCase();
    let op: ParsedAiOp['op'] | null = null;
    if (rawOpName === 'append_block' || rawOpName === 'append') op = 'append_block';
    else if (rawOpName === 'insert_after' || rawOpName === 'insert') op = 'insert_after';
    else if (rawOpName === 'append_lines' || rawOpName === 'append_line') op = 'append_lines';
    else if (rawOpName === 'update_block' || rawOpName === 'update') op = 'update_block';
    else if (rawOpName === 'retract_block' || rawOpName === 'retract' || rawOpName === 'replace') {
      op = 'retract_block';
    }
    if (!op) continue;

    const contentMd = String(obj.content_md ?? obj.md ?? obj.content ?? obj.text ?? '');
    const repObj =
      obj.replacement && typeof obj.replacement === 'object'
        ? (obj.replacement as Record<string, unknown>)
        : null;
    const repMd = repObj
      ? String(repObj.content_md ?? repObj.md ?? repObj.content ?? repObj.text ?? '')
      : '';
    const rawLang = obj.code_lang ?? obj.lang;
    const repLang = repObj ? (repObj.code_lang ?? repObj.lang) : null;

    const targetId = String(obj.target_id ?? obj.targetBlockId ?? obj.block_id ?? obj.blockId ?? obj.id ?? '').trim() || undefined;
    const afterId = String(obj.after_id ?? obj.afterBlockId ?? (op === 'insert_after' ? targetId : '') ?? '').trim() || undefined;
    ops.push({
      op, tempId: typeof obj.temp_id === 'string' ? obj.temp_id : undefined, targetId, afterId,
      type: normalizeBlockType(obj.type ?? obj.block_type), contentMd,
      appendedMd: String(obj.appended_md ?? contentMd),
      codeLang: resolveVisualCodeLang(obj.type ?? obj.block_type, rawLang, contentMd),
      calloutKind: normalizeCalloutKind(obj.callout_kind ?? obj.kind),
      targetStatus: obj.target_status === 'stable' ? 'stable' : 'draft',
      reason: typeof obj.reason === 'string' ? obj.reason : undefined,
      replacement: repObj && repMd ? {
        tempId: typeof repObj.temp_id === 'string' ? repObj.temp_id : undefined,
        type: normalizeBlockType(repObj.type ?? repObj.block_type) ?? 'paragraph',
        contentMd: repMd, codeLang: resolveVisualCodeLang(repObj.type ?? repObj.block_type, repLang, repMd),
        calloutKind: normalizeCalloutKind(repObj.callout_kind ?? repObj.kind),
        targetStatus: repObj.target_status === 'draft' ? 'draft' : 'stable',
      } : undefined,
    });
  }

  return { verbatimHeard, noLectureContent, ops };
}

function extractCriticalParts(text: string) {
  const norm = text.normalize('NFC').toLowerCase();
  return {
    numbers: norm.match(/\d+(?:\.\d+)?/g) ?? [],
    mathExprs: norm.match(/\$[^$]+\$|[a-z_]+\([^)]*\)|\\[a-z]+(?:\{[^}]*\})?/g) ?? [],
    negations: norm.match(/\b(?:not|never|false|true|không|chưa|chẳng)\b/g) ?? [],
  };
}

function tokenizeContent(s: string): Set<string> {
  return new Set(
    s.normalize('NFC').toLowerCase().split(/[\s.,;:!?"'()[\]{}]+/).map((t) => t.trim()).filter(Boolean),
  );
}

function shouldDowngradeRetractToUpdate(oldMd: string, newMd: string): boolean {
  if (JSON.stringify(extractCriticalParts(oldMd)) !== JSON.stringify(extractCriticalParts(newMd))) {
    return false;
  }
  const a = tokenizeContent(oldMd);
  const b = tokenizeContent(newMd);
  if (a.size === 0 && b.size === 0) return false;
  let inter = 0;
  for (const tok of a) if (b.has(tok)) inter += 1;
  const union = a.size + b.size - inter;
  return union > 0 && inter / union > 0.65;
}

function isBoundaryOverlapContinuation(oldMd: string, newMd: string): boolean {
  const oldCrit = extractCriticalParts(oldMd);
  const newCrit = extractCriticalParts(newMd);
  if (JSON.stringify(oldCrit.negations) !== JSON.stringify(newCrit.negations)) return false;
  const newNums = new Set(newCrit.numbers);
  for (const n of oldCrit.numbers) if (!newNums.has(n)) return false;
  const newMath = new Set(newCrit.mathExprs);
  for (const m of oldCrit.mathExprs) if (!newMath.has(m)) return false;

  const a = tokenizeContent(oldMd);
  const b = tokenizeContent(newMd);
  const minSize = Math.min(a.size, b.size);
  if (minSize < 4) return false;
  let inter = 0;
  for (const tok of a) if (b.has(tok)) inter += 1;
  return inter / minSize >= 0.9;
}

function mergeDanglingEllipsisContinuation(oldMd: string, newMd: string): string | null {
  const lines = oldMd.split('\n');
  const lastLine = (lines[lines.length - 1] ?? '').trim();
  if (!/(?:\.{2,}|…)\s*["')*\]]*$/.test(lastLine)) return null;
  const stem = lastLine.replace(/(?:\.{2,}|…)\s*["')*\]]*$/, '').trim();
  const stemTokens = Array.from(tokenizeContent(stem));
  const newTokens = tokenizeContent(newMd);
  if (stemTokens.length < 4 || newTokens.size <= stemTokens.length) return null;
  let shared = 0;
  for (const tok of stemTokens) if (newTokens.has(tok)) shared += 1;
  if (shared / stemTokens.length < 0.75) return null;

  const cleanedNew = newMd.replace(
    /^(\s*(?:\*\*[^*]+:\*\*|[^:\n]{1,28}:)\s*)(?:tiếp lời(?:,\s*nhận xét)?|tiếp tục)[:\s,]*/iu,
    '$1',
  );
  lines[lines.length - 1] = cleanedNew.trim();
  return lines.join('\n');
}

export function sanitizeAiOps(
  ops: ParsedAiOp[],
  existingBlocks: NoteBlock[],
  openConstructTargetId: string | null,
  chunkStartMs: number,
  chunkEndMs: number,
): SanitizedPcOp[] {
  const byId = new Map<string, NoteBlock>(existingBlocks.map((b) => [b.id, b]));
  let pendingOpenId = openConstructTargetId;
  const activeBlocks = existingBlocks.filter((b) => b.status !== 'retracted');
  let lastTail = activeBlocks[activeBlocks.length - 1] ?? null;
  let tailCodeId =
    lastTail && lastTail.type === 'code' && lastTail.status !== 'user_locked' ? lastTail.id : null;
  const out: SanitizedPcOp[] = [];

  for (const op of ops) {
    if (op.op === 'update_block') {
      const target = op.targetId ? byId.get(op.targetId) : undefined;
      if (!target || target.status === 'user_locked' || target.status === 'retracted') continue;
      if (!op.contentMd?.trim()) continue;
      out.push({
        kind: 'update', targetBlockId: target.id, type: op.type, contentMd: op.contentMd,
        codeLang: op.codeLang, calloutKind: op.calloutKind, status: op.targetStatus,
      });
      continue;
    }

    if (op.op === 'append_lines') {
      const target = op.targetId ? byId.get(op.targetId) : undefined;
      if (!target || target.status === 'user_locked' || target.status === 'retracted') continue;
      const lines = op.appendedMd ?? op.contentMd ?? '';
      if (!lines.trim()) continue;
      out.push({
        kind: 'append_lines', targetBlockId: target.id, appendedMd: lines,
        audioEndMs: Math.max(target.audioEndMs, chunkEndMs),
      });
      if (pendingOpenId === target.id) pendingOpenId = null;
      continue;
    }

    if (op.op === 'retract_block') {
      const target = op.targetId ? byId.get(op.targetId) : undefined;
      if (!target || target.status === 'user_locked' || target.status === 'retracted') continue;
      if (op.replacement && shouldDowngradeRetractToUpdate(target.contentMd, op.replacement.contentMd)) {
        out.push({
          kind: 'update', targetBlockId: target.id, type: op.replacement.type,
          contentMd: op.replacement.contentMd, codeLang: op.replacement.codeLang ?? target.codeLang,
          calloutKind: op.replacement.calloutKind ?? target.calloutKind,
          status: op.replacement.targetStatus ?? 'stable',
        });
      } else if (op.replacement) {
        out.push({
          kind: 'replace', targetBlockId: target.id, reason: op.reason ?? null,
          replacement: {
            tempId: op.replacement.tempId, type: op.replacement.type,
            contentMd: op.replacement.contentMd, codeLang: op.replacement.codeLang ?? null,
            calloutKind: op.replacement.calloutKind ?? null,
            audioStartMs: chunkStartMs, audioEndMs: chunkEndMs,
            status: op.replacement.targetStatus ?? 'stable',
          },
        });
      } else {
        out.push({ kind: 'retract', targetBlockId: target.id, reason: op.reason ?? null });
      }
      continue;
    }

    const type = op.type ?? 'paragraph';
    const contentMd = (op.contentMd ?? '').trim();
    if (!contentMd && type !== 'divider') continue;
    const normLang = normalizeCodeLang(op.codeLang);

    if (op.op === 'insert_after' && op.afterId) {
      const anchor = byId.get(op.afterId);
      if (anchor && anchor.status !== 'retracted') {
        out.push({
          kind: 'insert_after', afterBlockId: anchor.id, tempId: op.tempId, type, contentMd,
          codeLang: normLang, calloutKind: op.calloutKind ?? null,
          audioStartMs: chunkStartMs, audioEndMs: chunkEndMs, status: op.targetStatus ?? 'draft',
        });
        continue;
      }
    }

    if (pendingOpenId) {
      const openTarget = byId.get(pendingOpenId);
      const sameLang =
        type !== 'code' || !normLang || normLang === normalizeCodeLang(openTarget?.codeLang);
      if (
        openTarget && openTarget.status !== 'user_locked' &&
        openTarget.status !== 'retracted' && openTarget.type === type && sameLang
      ) {
        out.push({
          kind: 'append_lines', targetBlockId: openTarget.id, appendedMd: contentMd,
          audioEndMs: Math.max(openTarget.audioEndMs, chunkEndMs),
        });
        pendingOpenId = null;
        continue;
      }
      pendingOpenId = null;
    }

    if (type === 'code' && tailCodeId && normLang) {
      const tailBlock = byId.get(tailCodeId);
      if (
        tailBlock && normalizeCodeLang(tailBlock.codeLang) === normLang &&
        chunkStartMs - tailBlock.audioEndMs < 15_000
      ) {
        out.push({
          kind: 'append_lines', targetBlockId: tailBlock.id, appendedMd: contentMd,
          audioEndMs: Math.max(tailBlock.audioEndMs, chunkEndMs),
        });
        continue;
      }
    }

    if (
      lastTail && lastTail.status !== 'user_locked' && lastTail.type === type &&
      contentMd.length >= 16 && chunkStartMs <= lastTail.audioEndMs + 1500
    ) {
      const ellipsisMerged = mergeDanglingEllipsisContinuation(lastTail.contentMd, contentMd);
      if (ellipsisMerged || (chunkStartMs <= lastTail.audioEndMs + 800 && isBoundaryOverlapContinuation(lastTail.contentMd, contentMd))) {
        out.push({
          kind: 'update', targetBlockId: lastTail.id, type,
          contentMd: ellipsisMerged ?? (contentMd.length >= lastTail.contentMd.length ? contentMd : lastTail.contentMd),
          codeLang: normLang ?? lastTail.codeLang, calloutKind: op.calloutKind ?? lastTail.calloutKind,
          status: op.targetStatus ?? lastTail.status,
        });
        lastTail = null;
        continue;
      }
    }

    out.push({
      kind: 'append', tempId: op.tempId, type, contentMd, codeLang: normLang,
      calloutKind: op.calloutKind ?? null, audioStartMs: chunkStartMs, audioEndMs: chunkEndMs,
      status: op.targetStatus ?? 'draft',
    });
    lastTail = null;
    tailCodeId = null;
  }

  return out;
}
