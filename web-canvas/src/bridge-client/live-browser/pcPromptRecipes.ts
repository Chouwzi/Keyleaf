import type { AppSettings } from '../types';

export type NoteSummaryStyle = 'auto' | 'study' | 'meeting' | 'concise' | 'custom';
export type FinalReviewDepth = 'thorough' | 'standard' | 'off';
export type CapturePace = 'balanced' | 'fast';

export interface NoteCapturePreferences {
  summaryStyle: NoteSummaryStyle;
  customSummaryPrompt: string;
  finalReviewDepth: FinalReviewDepth;
  capturePace?: CapturePace;
}

export const DEFAULT_NOTE_PREFERENCES: NoteCapturePreferences = {
  summaryStyle: 'auto',
  customSummaryPrompt: '',
  finalReviewDepth: 'thorough',
  capturePace: 'balanced',
};

const STUDIO_PREFS_KEY = 'voicenote_studio_preferences_v1';

export function sanitizeCustomInstruction(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}

export function readStoredNotePreferences(storage?: Storage | null): NoteCapturePreferences {
  const target =
    storage !== undefined
      ? storage
      : (typeof window !== 'undefined' ? window.localStorage : undefined) ??
        (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!target) return { ...DEFAULT_NOTE_PREFERENCES };
  try {
    const raw = target.getItem(STUDIO_PREFS_KEY);
    if (!raw) return { ...DEFAULT_NOTE_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<NoteCapturePreferences>;
    const validStyles: ReadonlySet<string> = new Set(['auto', 'study', 'meeting', 'concise', 'custom']);
    const validDepths: ReadonlySet<string> = new Set(['thorough', 'standard', 'off']);
    const validPaces: ReadonlySet<string> = new Set(['balanced', 'fast']);
    const result: NoteCapturePreferences = {
      summaryStyle: validStyles.has(String(parsed.summaryStyle))
        ? (parsed.summaryStyle as NoteSummaryStyle)
        : 'auto',
      customSummaryPrompt: sanitizeCustomInstruction(parsed.customSummaryPrompt),
      finalReviewDepth: validDepths.has(String(parsed.finalReviewDepth))
        ? (parsed.finalReviewDepth as FinalReviewDepth)
        : 'thorough',
    };
    if (parsed.capturePace !== undefined) {
      result.capturePace = validPaces.has(String(parsed.capturePace))
        ? (parsed.capturePace as CapturePace)
        : 'balanced';
    }
    return result;
  } catch {
    return { ...DEFAULT_NOTE_PREFERENCES };
  }
}

export function resolveMasterReviewModel(
  settings: AppSettings,
  depth: FinalReviewDepth = 'thorough',
): { primary: string; fallback: string } {
  const fallback = settings.consolidatorModel.trim() || settings.liveModel.trim();
  if (!fallback || depth !== 'thorough') {
    return { primary: fallback, fallback };
  }
  if (/-(?:low|medium)$/i.test(fallback)) {
    return { primary: fallback.replace(/-(?:low|medium)$/i, '-high'), fallback };
  }
  return { primary: fallback, fallback };
}

export function buildStyleDirective(prefs?: Partial<NoteCapturePreferences>): string {
  const style: NoteSummaryStyle = prefs?.summaryStyle ?? 'auto';
  const custom = style === 'custom' ? sanitizeCustomInstruction(prefs?.customSummaryPrompt) : '';
  const lines: string[] = [];

  switch (style) {
    case 'study':
      lines.push(
        'STYLE (CORNELL & STUDY GUIDE): Use h2/h3 sections, definition/exam_tip/warning callouts, step-by-step formulas/code, and Q&A -> Verified Answer -> Reasoning.',
      );
      break;
    case 'meeting':
      lines.push(
        'STYLE (DECISIONS & ACTIONS): Use h2/h3 agenda headings; prioritize decisions (note/warning callouts), risks, and action items with owners, targets, and deadlines.',
      );
      break;
    case 'concise':
      lines.push(
        'STYLE (EXECUTIVE BRIEF): Distill core conclusions, verified facts, key formulas/numbers, and final decisions into crisp h2 sections and tight bullets.',
      );
      break;
    case 'custom':
      lines.push(
        'STYLE (CUSTOM): Follow the user custom note instruction below with top priority while preserving factual accuracy and strict JSON.',
      );
      break;
    case 'auto':
    default:
      lines.push(
        'STYLE (AUTO KNOWLEDGE-FIRST): Adapt to lectures (h2/h3, definitions, exam_tip), Q&A (Question -> Verified Answer -> Reasoning), or meetings (decisions, owner/deadline action items).',
      );
      break;
  }

  if (custom) {
    lines.push(`USER CUSTOM INSTRUCTION: "${custom}"`);
  }
  return lines.join('\n');
}

export function buildLiveSystemPrompt(
  glossaryHint: string,
  prefs?: Partial<NoteCapturePreferences>,
): string {
  const hint = glossaryHint.trim()
    ? `\nVOCABULARY (exact spelling): ${glossaryHint.trim()}\n`
    : '';
  const styleBlock = buildStyleDirective(prefs);

  return `Real-time synthesizer for lectures, meetings, Q&A, and discussions. Emit strict JSON patches for a living notebook (Vietnamese with diacritics + English technical terms).
${styleBlock}

TYPES: h1|h2|h3|paragraph|bullet|numbered|callout(definition|warning|exam_tip|note)|code(cpp,python,java,typescript,sql,bash)|math($...$/$$...$$)|divider.
Inline: **bold**, *italic*, ==highlight== (key terms only), ~~strike~~, <u>underline</u>, \`code\`, $math$, [label](https://url).

RULES:
1. Filter: Never invent facts. Set "no_lecture_content":true,"ops":[] ONLY for silence, noise, empty MC/host filler, or trivial small talk. For any substantive concept, derivation, decision, action item, or meaningful conversational point, set "no_lecture_content":false (emit h2/h3 on new topics; group related steps into coherent bullets/paragraphs, not 1-sentence micro-bullets).
2. Fidelity: Keep exact numbers, coordinates, inequalities (<= vs <), formulas, Big-O bounds, exam traps, decisions, and action items (owners, targets, deadlines). Fuse Q&A into Question -> Answer -> Reasoning.
3. Self-Heal RECENT_BLOCKS: Use short IDs (b1,b2...) as "target_id"/"after_id". When speech clarifies an earlier misheard word, proper noun, or incomplete thought, emit "update_block" in place or "retract_block" for duplicates. Never edit locked blocks.
4. Overlap (640ms): Check LAST_BOUNDARY_TAIL and RECENT_BLOCKS to avoid repeating tail words or inventing words from mid-word cuts. Complete unfinished blocks or open_construct_target_id via "update_block"/"append_lines" without "...".
5. Bilingual: Keep spoken English terms ("machine learning", "code", "debug", "API") in exact English — NEVER phonetically transliterate English into Vietnamese.

JSON ONLY:
{"verbatim_heard":"transcript","no_lecture_content":false,"ops":[{"op":"append_block|insert_after|append_lines|update_block|retract_block","target_id":"b1","after_id":"b1","type":"...","content_md":"...","code_lang":"opt","callout_kind":"opt","reason":"opt","replacement":{"type":"...","content_md":"...","code_lang":"opt"}}]}${hint}`;
}

export function buildConsolidationSystemPrompt(
  glossaryHint: string,
  prefs?: Partial<NoteCapturePreferences>,
): string {
  const hint = glossaryHint.trim() ? `\nCOURSE VOCABULARY:\n${glossaryHint.trim()}\n` : '';
  const styleBlock = buildStyleDirective(prefs);

  return `You are consolidating live notes into comprehensive, crystal-clear, publication-grade Notion notes with Chain-of-Density Zero-Omission fidelity and active retroactive error correction.
${styleBlock}
Only modify, extend, or retract blocks listed in draft_blocks (or insert a missing heading/callout/table/visual right after an anchor from draft_blocks via "insert_after"), using section_context purely as read-only structural context so you respect existing headings and user anchors without duplicating them.
Preserve 100% of spoken facts, problem hypotheses, numbers/coordinates, boundary inequalities (<= vs <), explanations, formulas, time and space Big-O bounds, code, Q&A conclusions, meeting decisions, action items (with owners/deadlines), and bilingual Vietnamese/English terms.
HOW TO POLISH, SELF-HEAL & SYNTHESIZE RICH VISUALS:
1. RETROACTIVE ENTITY & ASR SELF-CORRECTION: Cross-check draft_blocks against each other and transcript_window. Whenever a later block or transcript confirms the true spelling/identity of an earlier phonetic guess, wrong proper noun, or dangling "..." fragment (e.g. "mê-ca-nô..." -> "Methadone", "Trung Đức" -> "Trung Thực"), fix it via "update_block" and retract redundant fragments via "retract_block".
2. ZERO-OMISSION COVERAGE AUDIT: Cross-check draft_blocks against transcript_window and potentially_missed_facts. Recover 100% of any skipped formula, boundary condition, number, complexity bound, decision, or action item via "update_block", "append_lines", or "insert_after". Never invent facts absent from transcript_window and draft_blocks.
3. KNOWLEDGE SYNTHESIS & NOISE PRUNING: Fuse fragmented multi-turn Q&A or micro-bullets into cohesive blocks or callouts (definition | warning | exam_tip | note), and retract merged fragments, procedural MC/host filler, and duplicate small talk. Add a concise "h2" or "h3" heading if a section lacks one.
4. RICH VISUAL SYNTHESIS (USE PURPOSEFULLY, NEVER FABRICATE DATA):
   - Inline Highlights: Use ==highlight== (or semantic ==[amber|blue|green|rose|purple]text==) sparingly for key terms, exam traps, verified answers, and core decisions (never highlight whole paragraphs); ~~strike~~ and <u>underline</u> are also supported.
   - GFM Markdown Tables: Synthesize multi-row comparisons, step-by-step algorithm trace tables (e.g. A* frontier iterations), pros/cons, and schedules into GFM pipe tables ("type": "paragraph" with standard | header | and | --- | delimiter rows, or "type": "table").
   - SVG Diagrams ("type": "code", "code_lang": "svg"): When a spoken concept genuinely benefits from a diagram (weighted graph, tree, flowchart, timeline, architecture, geometry, state machine), emit clean standalone <svg viewBox='0 0 640 340' xmlns='http://www.w3.org/2000/svg'> using single-quoted attributes ('...'), a <title>...</title>, transparent background, legible font-size='13', and semantic colors (#2563eb, #059669, #d97706, #dc2626, #7c3aed, currentColor). Never emit <script>, <style>, <foreignObject>, or <image>.
   - Data Charts ("type": "code", "code_lang": "chart"): When spoken quantitative data warrants a chart, emit strictly valid JSON matching {"chartType":"bar|horizontal_bar|line|area|pie|donut|scatter|radar","title":"...","labels":[...],"series":[{"name":"...","values":[...]}]} (or "points":[{"x":0,"y":0}] for scatter) using ONLY spoken numbers.
   - Never modify or overwrite blocks whose content is "<visual preserved ...>".
5. Preserve exact standard English spelling for code-switched English technical terms (e.g. "machine learning", "code", "feature extraction", "API", "stress") — NEVER phonetically transliterate English terms into Vietnamese sound-alikes, while keeping native Vietnamese terms consistent (e.g. "vectơ").
6. Promote cleaned blocks to "target_status": "stable".
Return strictly JSON matching: {"ops": [{"op": "update_block | retract_block | append_lines | insert_after", "target_id": "<exact id from draft_blocks>", "after_id": "<exact anchor id from draft_blocks when op is insert_after>", "type": "optional block type", "code_lang": "optional code/svg/chart lang", "callout_kind": "optional definition | warning | exam_tip | note", "content_md": "cleaned markdown", "target_status": "stable"}]}${hint}`;
}

export function buildMasterReviewSystemPrompt(
  glossaryHint: string,
  prefs?: Partial<NoteCapturePreferences>,
): string {
  return `${buildConsolidationSystemPrompt(glossaryHint, prefs)}
FULL-SESSION MASTER REVIEW DIRECTIVE:
Recording has ended. Use global_session_overview (full-session headings and recurring entity names) together with transcript_window to harmonize proper nouns, technical terminology, section hierarchy (h2/h3), and semantic ==highlight== emphasis consistently from start to finish, eliminating any remaining duplicates, host banter, or unfinished "..." fragments. Also evaluate whether the session merits a concise summary comparison GFM table, quantitative chart ("code_lang": "chart"), or high-level overview SVG diagram ("code_lang": "svg") grounded strictly in verified session facts, while preserving any existing accurate visuals.`;
}
