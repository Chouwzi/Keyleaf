import type {
  BlockStatus,
  BlockType,
  CalloutKind,
  NoteBlock,
} from '../types';

export { PcAiClient, type PcAiClientLike } from './pcAiClient';

export interface ParsedAiReplacement {
  tempId?: string;
  type: BlockType;
  contentMd: string;
  codeLang?: string | null;
  calloutKind?: CalloutKind | null;
  targetStatus?: BlockStatus;
}

export interface ParsedAiOp {
  op: 'append_block' | 'insert_after' | 'append_lines' | 'update_block' | 'retract_block';
  tempId?: string;
  targetId?: string;
  afterId?: string;
  type?: BlockType;
  contentMd?: string;
  appendedMd?: string;
  codeLang?: string | null;
  calloutKind?: CalloutKind | null;
  targetStatus?: BlockStatus;
  reason?: string;
  replacement?: ParsedAiReplacement;
}

export interface ParsedAiPatchResponse {
  verbatimHeard: string;
  noLectureContent: boolean;
  ops: ParsedAiOp[];
}

export type SanitizedPcOp =
  | {
      kind: 'append';
      tempId?: string;
      type: BlockType;
      contentMd: string;
      codeLang: string | null;
      calloutKind: CalloutKind | null;
      audioStartMs: number;
      audioEndMs: number;
      status: BlockStatus;
    }
  | {
      kind: 'insert_after';
      afterBlockId: string;
      tempId?: string;
      type: BlockType;
      contentMd: string;
      codeLang: string | null;
      calloutKind: CalloutKind | null;
      audioStartMs: number;
      audioEndMs: number;
      status: BlockStatus;
    }
  | {
      kind: 'append_lines';
      targetBlockId: string;
      appendedMd: string;
      audioEndMs: number;
    }
  | {
      kind: 'update';
      targetBlockId: string;
      type?: BlockType;
      contentMd: string;
      codeLang?: string | null;
      calloutKind?: CalloutKind | null;
      status?: BlockStatus;
    }
  | {
      kind: 'retract';
      targetBlockId: string;
      reason?: string | null;
    }
  | {
      kind: 'replace';
      targetBlockId: string;
      reason?: string | null;
      replacement: {
        tempId?: string;
        type: BlockType;
        contentMd: string;
        codeLang: string | null;
        calloutKind: CalloutKind | null;
        audioStartMs: number;
        audioEndMs: number;
        status: BlockStatus;
      };
    };

export function buildLiveSystemPrompt(glossaryHint: string): string {
  const hint = glossaryHint.trim()
    ? `\nCOURSE VOCABULARY (preserve exact spelling/casing):\n${glossaryHint.trim()}\n`
    : '';
  return `You are a real-time intelligent note-taker for lectures, classes, meetings, and spoken discussions. Listen to the audio clip and emit structured JSON patches for a Notion-style notebook.
Support bilingual Vietnamese (with accurate diacritics) + English computer science, math, and technical terms seamlessly.

BLOCK TYPES:
- Headings: h1, h2, h3
- Text: paragraph, bullet, numbered
- Callout: callout with callout_kind in {definition, warning, exam_tip, note}
- Code: code with code_lang (e.g. cpp, python, java, typescript, sql, bash)
- Math: math (LaTeX using $...$ or $$...$$)
- Divider: divider
Inline Markdown allowed: **bold**, *italic*, \`inline code\`, [label](https://url).

RULES:
1. Never invent facts not spoken in the audio. Set "no_lecture_content": true and "ops": [] ONLY when the audio contains NO intelligible human speech (pure silence, background noise, coughs, mic bumps, or isolated filler sounds). Whenever the speaker says any intelligible sentence, point, comment, story, or idea (whether formal academic content or casual/conversational speech), set "no_lecture_content": false and capture or summarize it cleanly into structured blocks.
2. Never modify blocks marked user_locked.
3. If open_construct: true is set in the context, prefer "append_lines" targeting open_construct_target_id to continue the unfinished code/math block instead of starting a new block.
4. Only use "retract_block" (optionally with "replacement") when the speaker genuinely corrects or retracts an earlier statement.
5. Keep terminology spelling consistent across the entire session (e.g. in Vietnamese math, always write "vectơ" consistently instead of mixing "vectơ" and "vector"). Group short algebraic steps of the same derivation together instead of splitting every trivial step into separate single-line bullets, and use standalone "math" blocks (or \\dfrac) for multi-story fractions so formulas remain legible.

OUTPUT STRICT JSON ONLY:
{
  "verbatim_heard": "exact spoken transcript",
  "no_lecture_content": false,
  "ops": [
    {
      "op": "append_block | insert_after | append_lines | update_block | retract_block",
      "temp_id": "optional string",
      "target_id": "existing block id",
      "after_id": "anchor block id",
      "type": "h1 | h2 | h3 | paragraph | bullet | numbered | callout | code | math | divider",
      "content_md": "markdown string",
      "code_lang": "optional language",
      "callout_kind": "optional definition | warning | exam_tip | note",
      "reason": "optional reason",
      "replacement": {
        "type": "block type",
        "content_md": "corrected markdown",
        "code_lang": "optional language"
      }
    }
  ]
}${hint}`;
}

export function buildConsolidationSystemPrompt(glossaryHint: string): string {
  const hint = glossaryHint.trim() ? `\nCOURSE VOCABULARY:\n${glossaryHint.trim()}\n` : '';
  return `You are consolidating draft lecture notes into clean, well-structured, accurate final notes.
Only modify or replace the provided DRAFT blocks. Preserve all technical formulas, Big-O bounds, numbers, code, and bilingual Vietnamese/English terms.
Unify inconsistent terminology spelling (e.g. standardize "vectơ" consistently instead of mixing "vector" and "vectơ"), merge overly fragmented single-line calculation bullets that belong to the same step, and promote cleaned blocks to "target_status": "stable".
Return strictly JSON matching:
{
  "ops": [
    {
      "op": "update_block | retract_block | append_lines",
      "target_id": "<exact id from draft_blocks>",
      "type": "optional block type",
      "content_md": "cleaned markdown",
      "target_status": "stable"
    }
  ]
}${hint}`;
}

export function isOpenConstructBlock(block: NoteBlock): boolean {
  const text = block.contentMd.trim();
  if (!text) return false;

  if (block.type === 'code') {
    let braces = 0;
    let parens = 0;
    let brackets = 0;
    let inStr: string | null = null;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!;
      if (inStr) {
        if (ch === '\\') {
          i += 1;
        } else if (ch === inStr) {
          inStr = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        inStr = ch;
      } else if (ch === '{') braces += 1;
      else if (ch === '}') braces -= 1;
      else if (ch === '(') parens += 1;
      else if (ch === ')') parens -= 1;
      else if (ch === '[') brackets += 1;
      else if (ch === ']') brackets -= 1;
    }
    return braces > 0 || parens > 0 || brackets > 0;
  }

  if (block.type === 'math') {
    let braces = 0;
    let displayDollars = 0;
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '\\') {
        i += 1;
        continue;
      }
      if (text[i] === '$' && text[i + 1] === '$') {
        displayDollars += 1;
        i += 1;
        continue;
      }
      if (text[i] === '{') braces += 1;
      else if (text[i] === '}') braces -= 1;
    }
    const begins = (text.match(/\\begin\{[^}]+\}/g) ?? []).length;
    const ends = (text.match(/\\end\{[^}]+\}/g) ?? []).length;
    return braces > 0 || displayDollars % 2 !== 0 || begins > ends;
  }

  return false;
}

export function buildLiveUserContext(
  blocks: NoteBlock[],
  recentTranscripts: string[],
  chunkStartMs: number,
  chunkEndMs: number,
): {
  userContext: string;
  openConstruct: boolean;
  openConstructTargetId: string | null;
} {
  const active = blocks.filter((b) => b.status !== 'retracted');
  const last = active[active.length - 1];
  const openConstruct = Boolean(last && isOpenConstructBlock(last));
  const openConstructTargetId = openConstruct && last ? last.id : null;

  const lines: string[] = [
    `CLIP_WINDOW_MS: ${Math.max(0, chunkStartMs)}..${Math.max(chunkStartMs, chunkEndMs)}`,
    `open_construct: ${openConstruct}`,
  ];
  if (openConstructTargetId) {
    lines.push(`open_construct_target_id: ${openConstructTargetId}`);
  }

  const headings = active.filter((b) => b.type === 'h1' || b.type === 'h2' || b.type === 'h3');
  if (headings.length > 0) {
    lines.push('OUTLINE:');
    for (const h of headings.slice(-20)) {
      lines.push(`- [${h.id}] ${h.type}: ${h.contentMd.replace(/\n/g, ' ').slice(0, 80)}`);
    }
  }

  const recentBlocks = active.slice(-15);
  if (recentBlocks.length > 0) {
    lines.push('RECENT_BLOCKS:');
    for (const b of recentBlocks) {
      const lang = b.codeLang ? ` lang=${b.codeLang}` : '';
      lines.push(`[id=${b.id} type=${b.type} status=${b.status}${lang}] ${b.contentMd}`);
    }
  }

  if (recentTranscripts.length > 0) {
    lines.push('RECENT_TRANSCRIPTS:');
    recentTranscripts.slice(-2).forEach((t, idx) => {
      lines.push(`${idx + 1}. ${t.replace(/\n/g, ' ').slice(0, 300)}`);
    });
  }

  return {
    userContext: lines.join('\n').slice(0, 4500),
    openConstruct,
    openConstructTargetId,
  };
}

const LATEX_R_CMDS = new Set([
  'right',
  'rightarrow',
  'Rightarrow',
  'rceil',
  'rfloor',
  'rangle',
  'rho',
  'rm',
]);
const LATEX_T_CMDS = new Set([
  'text',
  'textbf',
  'textit',
  'texttt',
  'times',
  'theta',
  'tau',
  'tilde',
  'tfrac',
  'tbinom',
  'tan',
  'top',
]);
const LATEX_N_CMDS = new Set([
  'nabla',
  'neq',
  'ne',
  'notin',
  'neg',
  'nu',
  'nleq',
  'ngeq',
  'newline',
]);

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
          const cmdMatch = cleaned.slice(i + 1).match(/^[a-zA-Z]+/);
          const cmd = cmdMatch?.[0] ?? '';
          const nextAfterCmd = cleaned[i + 1 + cmd.length];
          const followedByBrace = nextAfterCmd === '{' || nextAfterCmd === '[';
          const isLatex =
            ((next === 'b' || next === 'f') && cmd.length >= 2) ||
            (next === 'r' && (LATEX_R_CMDS.has(cmd) || (followedByBrace && cmd.length >= 2))) ||
            (next === 't' && (LATEX_T_CMDS.has(cmd) || (followedByBrace && cmd.length >= 2))) ||
            (next === 'n' && (LATEX_N_CMDS.has(cmd) || (followedByBrace && cmd.length >= 2)));
          out += isLatex ? `\\\\${next}` : `\\${next}`;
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
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        out += '\\r';
      } else if (ch === '\t') {
        out += '\\t';
      } else {
        out += ch;
      }
      continue;
    }

    if (ch === ',') {
      const rest = cleaned.slice(i + 1).trimStart();
      if (rest.startsWith('}') || rest.startsWith(']') || rest.length === 0) {
        continue;
      }
    }

    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '{') {
      stack.push('}');
      out += ch;
    } else if (ch === '[') {
      stack.push(']');
      out += ch;
    } else if (ch === '}' || ch === ']') {
      if (stack[stack.length - 1] === ch) {
        stack.pop();
      }
      out += ch;
      if (stack.length === 0) {
        break;
      }
    } else {
      out += ch;
    }
  }

  if (inString) {
    out += '"';
  }
  out = out.trimEnd().replace(/,\s*$/, '');
  while (stack.length > 0) {
    out += stack.pop();
  }
  return out;
}

function normalizeBlockType(raw: unknown): BlockType | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.trim().toLowerCase()) {
    case 'h1':
    case 'heading1':
    case 'heading_1':
      return 'h1';
    case 'h2':
    case 'heading2':
    case 'heading_2':
      return 'h2';
    case 'h3':
    case 'heading3':
    case 'heading_3':
      return 'h3';
    case 'paragraph':
    case 'text':
    case 'p':
      return 'paragraph';
    case 'bullet':
    case 'bullet_list':
    case 'ul':
      return 'bullet';
    case 'numbered':
    case 'numbered_list':
    case 'ol':
      return 'numbered';
    case 'callout':
      return 'callout';
    case 'code':
    case 'code_block':
      return 'code';
    case 'math':
    case 'latex':
    case 'equation':
      return 'math';
    case 'divider':
    case 'hr':
      return 'divider';
    default:
      return undefined;
  }
}

function normalizeCalloutKind(raw: unknown): CalloutKind | null {
  if (typeof raw !== 'string') return null;
  switch (raw.trim().toLowerCase()) {
    case 'definition':
    case 'def':
      return 'definition';
    case 'warning':
    case 'important':
      return 'warning';
    case 'exam_tip':
    case 'tip':
      return 'exam_tip';
    case 'note':
    case 'info':
      return 'note';
    default:
      return null;
  }
}

function normalizeCodeLang(raw: string | null | undefined): string | null {
  const cleaned = raw?.trim().toLowerCase();
  if (!cleaned) return null;
  const aliases: Record<string, string> = {
    'c++': 'cpp',
    cxx: 'cpp',
    cc: 'cpp',
    py: 'python',
    js: 'javascript',
    ts: 'typescript',
    sh: 'bash',
    zsh: 'bash',
    shell: 'bash',
  };
  return aliases[cleaned] ?? cleaned;
}

export function parseAiPatchJson(rawText: string): ParsedAiPatchResponse {
  const repaired = repairJsonString(rawText);
  if (!repaired) {
    return { verbatimHeard: '', noLectureContent: false, ops: [] };
  }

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
    const appendedMd = String(obj.appended_md ?? contentMd);
    const repObj =
      obj.replacement && typeof obj.replacement === 'object'
        ? (obj.replacement as Record<string, unknown>)
        : null;
    const repMd = repObj
      ? String(repObj.content_md ?? repObj.md ?? repObj.content ?? repObj.text ?? '')
      : '';

    ops.push({
      op,
      tempId: typeof obj.temp_id === 'string' ? obj.temp_id : undefined,
      targetId: String(
        obj.target_id ?? obj.targetBlockId ?? obj.block_id ?? obj.blockId ?? obj.id ?? '',
      ).trim() || undefined,
      afterId: String(obj.after_id ?? obj.afterBlockId ?? '').trim() || undefined,
      type: normalizeBlockType(obj.type ?? obj.block_type),
      contentMd,
      appendedMd,
      codeLang: typeof (obj.code_lang ?? obj.lang) === 'string'
        ? normalizeCodeLang(String(obj.code_lang ?? obj.lang))
        : null,
      calloutKind: normalizeCalloutKind(obj.callout_kind ?? obj.kind),
      targetStatus: obj.target_status === 'stable' ? 'stable' : 'draft',
      reason: typeof obj.reason === 'string' ? obj.reason : undefined,
      replacement:
        repObj && repMd
          ? {
              tempId: typeof repObj.temp_id === 'string' ? repObj.temp_id : undefined,
              type: normalizeBlockType(repObj.type ?? repObj.block_type) ?? 'paragraph',
              contentMd: repMd,
              codeLang:
                typeof (repObj.code_lang ?? repObj.lang) === 'string'
                  ? normalizeCodeLang(String(repObj.code_lang ?? repObj.lang))
                  : null,
              calloutKind: normalizeCalloutKind(repObj.callout_kind ?? repObj.kind),
              targetStatus: repObj.target_status === 'draft' ? 'draft' : 'stable',
            }
          : undefined,
    });
  }

  return { verbatimHeard, noLectureContent, ops };
}

function extractCriticalSignature(text: string): string {
  const norm = text.normalize('NFC').toLowerCase();
  const numbers = norm.match(/\d+(?:\.\d+)?/g) ?? [];
  const mathExprs = norm.match(/\$[^$]+\$|[a-z_]+\([^)]*\)|\\[a-z]+(?:\{[^}]*\})?/g) ?? [];
  const negations =
    norm.match(/\b(?:not|never|false|true|không|chưa|chẳng)\b/g) ?? [];
  return JSON.stringify({ numbers, mathExprs, negations });
}

function shouldDowngradeRetractToUpdate(oldMd: string, newMd: string): boolean {
  if (extractCriticalSignature(oldMd) !== extractCriticalSignature(newMd)) {
    return false;
  }
  const tokenize = (s: string) =>
    new Set(
      s
        .normalize('NFC')
        .toLowerCase()
        .split(/[\s.,;:!?"'()[\]{}]+/)
        .map((t) => t.trim())
        .filter(Boolean),
    );
  const a = tokenize(oldMd);
  const b = tokenize(newMd);
  if (a.size === 0 && b.size === 0) return false;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 && inter / union > 0.65;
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
  const lastTail = activeBlocks[activeBlocks.length - 1] ?? null;
  let tailCodeId =
    lastTail && lastTail.type === 'code' && lastTail.status !== 'user_locked'
      ? lastTail.id
      : null;

  const out: SanitizedPcOp[] = [];

  for (const op of ops) {
    if (op.op === 'update_block') {
      const target = op.targetId ? byId.get(op.targetId) : undefined;
      if (!target || target.status === 'user_locked' || target.status === 'retracted') continue;
      if (!op.contentMd?.trim()) continue;
      out.push({
        kind: 'update',
        targetBlockId: target.id,
        type: op.type,
        contentMd: op.contentMd,
        codeLang: op.codeLang,
        calloutKind: op.calloutKind,
        status: op.targetStatus,
      });
      continue;
    }

    if (op.op === 'append_lines') {
      const target = op.targetId ? byId.get(op.targetId) : undefined;
      if (!target || target.status === 'user_locked' || target.status === 'retracted') continue;
      const lines = op.appendedMd ?? op.contentMd ?? '';
      if (!lines.trim()) continue;
      out.push({
        kind: 'append_lines',
        targetBlockId: target.id,
        appendedMd: lines,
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
          kind: 'update',
          targetBlockId: target.id,
          type: op.replacement.type,
          contentMd: op.replacement.contentMd,
          codeLang: op.replacement.codeLang ?? target.codeLang,
          calloutKind: op.replacement.calloutKind ?? target.calloutKind,
          status: op.replacement.targetStatus ?? 'stable',
        });
      } else if (op.replacement) {
        out.push({
          kind: 'replace',
          targetBlockId: target.id,
          reason: op.reason ?? null,
          replacement: {
            tempId: op.replacement.tempId,
            type: op.replacement.type,
            contentMd: op.replacement.contentMd,
            codeLang: op.replacement.codeLang ?? null,
            calloutKind: op.replacement.calloutKind ?? null,
            audioStartMs: chunkStartMs,
            audioEndMs: chunkEndMs,
            status: op.replacement.targetStatus ?? 'stable',
          },
        });
      } else {
        out.push({
          kind: 'retract',
          targetBlockId: target.id,
          reason: op.reason ?? null,
        });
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
          kind: 'insert_after',
          afterBlockId: anchor.id,
          tempId: op.tempId,
          type,
          contentMd,
          codeLang: normLang,
          calloutKind: op.calloutKind ?? null,
          audioStartMs: chunkStartMs,
          audioEndMs: chunkEndMs,
          status: op.targetStatus ?? 'draft',
        });
        continue;
      }
    }

    // Coalesce open construct or adjacent (<15s) same-language code block
    if (pendingOpenId) {
      const openTarget = byId.get(pendingOpenId);
      const sameLang =
        type !== 'code' ||
        !normLang ||
        normLang === normalizeCodeLang(openTarget?.codeLang);
      if (
        openTarget &&
        openTarget.status !== 'user_locked' &&
        openTarget.status !== 'retracted' &&
        openTarget.type === type &&
        sameLang
      ) {
        out.push({
          kind: 'append_lines',
          targetBlockId: openTarget.id,
          appendedMd: contentMd,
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
        tailBlock &&
        normalizeCodeLang(tailBlock.codeLang) === normLang &&
        chunkStartMs - tailBlock.audioEndMs < 15_000
      ) {
        out.push({
          kind: 'append_lines',
          targetBlockId: tailBlock.id,
          appendedMd: contentMd,
          audioEndMs: Math.max(tailBlock.audioEndMs, chunkEndMs),
        });
        continue;
      }
    }

    out.push({
      kind: 'append',
      tempId: op.tempId,
      type,
      contentMd,
      codeLang: normLang,
      calloutKind: op.calloutKind ?? null,
      audioStartMs: chunkStartMs,
      audioEndMs: chunkEndMs,
      status: op.targetStatus ?? 'draft',
    });
    tailCodeId = null;
  }

  return out;
}
