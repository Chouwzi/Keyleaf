import type { AppSettings } from '../types';

export type NoteSummaryStyle = 'auto' | 'study' | 'meeting' | 'concise' | 'custom';
export type FinalReviewDepth = 'thorough' | 'standard' | 'off';

export interface NoteCapturePreferences {
  summaryStyle: NoteSummaryStyle;
  customSummaryPrompt: string;
  finalReviewDepth: FinalReviewDepth;
}

export const DEFAULT_NOTE_PREFERENCES: NoteCapturePreferences = {
  summaryStyle: 'auto',
  customSummaryPrompt: '',
  finalReviewDepth: 'thorough',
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
    return {
      summaryStyle: validStyles.has(String(parsed.summaryStyle))
        ? (parsed.summaryStyle as NoteSummaryStyle)
        : 'auto',
      customSummaryPrompt: sanitizeCustomInstruction(parsed.customSummaryPrompt),
      finalReviewDepth: validDepths.has(String(parsed.finalReviewDepth))
        ? (parsed.finalReviewDepth as FinalReviewDepth)
        : 'thorough',
    };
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
        'NOTE STYLE — CORNELL & EXAM STUDY GUIDE: Organize notes into clear h2/h3 conceptual sections. Highlight formal definitions (callout_kind: "definition"), key theorems/intuition, step-by-step formulas/code, and common pitfalls or exam traps (callout_kind: "exam_tip" or "warning"). Synthesize Q&A into Question -> Verified Answer -> Key Reasoning.',
      );
      break;
    case 'meeting':
      lines.push(
        'NOTE STYLE — EXECUTIVE DECISIONS & ACTIONS: Organize under h2/h3 agenda topics. Prioritize core arguments, explicit decisions (callout_kind: "note" or "warning"), unresolved risks/open questions, and concrete action items with accountable owners, numeric targets, and deadlines.',
      );
      break;
    case 'concise':
      lines.push(
        'NOTE STYLE — EXECUTIVE BRIEF (HIGH-SIGNAL TAKEAWAYS): Distill only core conclusions, verified facts, key formulas/numbers, and final decisions into tight h2 sections and crisp bullets/callouts. Omit secondary banter, repetitive examples, and step-by-step conversational back-and-forth.',
      );
      break;
    case 'custom':
      lines.push(
        'NOTE STYLE — USER CUSTOM STRUCTURE: Follow the user custom note-taking instruction below with top priority while preserving factual accuracy and valid JSON output.',
      );
      break;
    case 'auto':
    default:
      lines.push(
        'NOTE STYLE — SMART AUTO-ADAPTIVE (KNOWLEDGE-FIRST): Automatically detect whether the audio is a lecture/class (use h2/h3 concepts, definitions, derivations, exam_tip callouts), a Q&A/quiz/interview (group Question/Clues + Verified Answer + Reasoning into one cohesive knowledge block without host filler), or a meeting (capture viewpoints, decisions, and owner/deadline action items).',
      );
      break;
  }

  if (custom) {
    lines.push(`USER CUSTOM NOTE INSTRUCTION (PRIORITIZE THIS): "${custom}"`);
  }
  return lines.join('\n');
}

export function buildLiveSystemPrompt(
  glossaryHint: string,
  prefs?: Partial<NoteCapturePreferences>,
): string {
  const hint = glossaryHint.trim()
    ? `\nCOURSE VOCABULARY (preserve exact spelling/casing):\n${glossaryHint.trim()}\n`
    : '';
  const styleBlock = buildStyleDirective(prefs);

  return `You are an intelligent real-time knowledge synthesizer for university lectures, classes, online meetings, Q&A sessions, and spoken discussions. Listen to the audio clip and emit structured JSON patches for a Notion-style living notebook.
Support bilingual Vietnamese (with accurate diacritics) + English computer science, math, business, and technical terms seamlessly.
${styleBlock}

BLOCK TYPES: h1, h2, h3 | paragraph, bullet, numbered | callout (callout_kind: definition | warning | exam_tip | note) | code (with code_lang: cpp, python, java, typescript, sql, bash) | math (LaTeX $...$ or $$...$$) | divider.
Inline Markdown allowed: **bold**, *italic*, \`inline code\`, [label](https://url).

RULES:
1. Knowledge-First Filtering (Zero Stenographic Bloat): Never invent facts not spoken in the audio. Set "no_lecture_content": true and "ops": [] when the clip contains ONLY silence, background noise, coughs, empty procedural host/MC stage transitions (e.g. calling the next contestant, buzzer cues, echoing a speaker's exact sentence), or trivial off-topic small talk during an academic/meeting session. Whenever a speaker expresses a substantive point, knowledge explanation, problem solution, meeting decision, action item, or meaningful conversational idea, set "no_lecture_content": false and synthesize it into structured blocks (emit h2/h3 section headings when a new topic or round begins so the outline stays organized).
2. Academic & Q&A Synthesis (Chain-of-Density Zero-Omission Fidelity): Pack 100% of concrete entities, numeric values, coordinates, boundary inequalities (<= vs <), formulas, hypotheses, theorems, underlying intuition, complete derivations, code conditions, time AND space complexity bounds, and exam traps into structured blocks. Synthesize multi-turn Q&A or quiz exchanges into unified knowledge points (Topic/Question -> Verified Answer -> Supporting Clues/Explanation) instead of raw play-by-play script lines.
3. Online Meetings & Multi-Speaker Discussions: Capture substantive arguments, Q&A clarifications, explicit decisions (callout with note or warning), and concrete action items (preserving exact owners, numeric targets, deliverables, and deadlines). Only keep speaker names when attribution carries real meaning (decisions, owners, or key answers).
4. Active Retroactive Self-Healing over RECENT_BLOCKS: Inspect RECENT_BLOCKS on every turn! Whenever newly heard speech clarifies an earlier misheard phonetic word, wrong proper noun, or incomplete thought in RECENT_BLOCKS (e.g. an earlier block wrote "mê-ca-nô..." and a speaker now confirms "Methadone", or "Trung Đức" is revealed to be "Trung Thực", or a title/work name is clarified), MUST emit "update_block" targeting that earlier block's exact "target_id" to fix/enrich it in place, or "retract_block" to delete obsolete/duplicate fragments (as well as genuine speaker retractions). Never modify blocks marked user_locked.
5. Boundary Overlap Continuity (ACOUSTIC_OVERLAP_MS = 640): Clips carry ~0.64s (640ms) acoustic overlap with the previous clip. Check LAST_BOUNDARY_TAIL, RECENT_TRANSCRIPTS, and RECENT_BLOCKS so you NEVER duplicate tail words; if a clip starts mid-word from LAST_BOUNDARY_TAIL (e.g. "-thon" from "Python"), treat it as overlap rather than inventing a Vietnamese sound-alike. Never leave dangling "..." half-sentences when completable; if the previous block ended mid-sentence or with "...", use "update_block" or "append_lines" (especially when open_construct: true targets open_construct_target_id) to complete it seamlessly without meta-phrases like "Tiếp lời".
6. Bilingual Code-Switching Fidelity: Preserve spoken English terms and technical identifiers (e.g. "machine learning", "deep learning", "code", "debug", "feature extraction", "API", "framework", "stress") in exact standard English spelling — NEVER drop them and NEVER phonetically transliterate English terms into Vietnamese sound-alikes, while keeping native Vietnamese math terms consistent (e.g. "vectơ"). Use standalone "math" blocks (or \\dfrac) for multi-story fractions.

OUTPUT STRICT JSON ONLY:
{"verbatim_heard":"exact spoken transcript","no_lecture_content":false,"ops":[{"op":"append_block | insert_after | append_lines | update_block | retract_block","temp_id":"optional","target_id":"existing block id","after_id":"anchor block id","type":"h1 | h2 | h3 | paragraph | bullet | numbered | callout | code | math | divider","content_md":"markdown string","code_lang":"optional","callout_kind":"definition | warning | exam_tip | note","reason":"optional","replacement":{"type":"block type","content_md":"corrected markdown","code_lang":"optional"}}]}${hint}`;
}

export function buildConsolidationSystemPrompt(
  glossaryHint: string,
  prefs?: Partial<NoteCapturePreferences>,
): string {
  const hint = glossaryHint.trim() ? `\nCOURSE VOCABULARY:\n${glossaryHint.trim()}\n` : '';
  const styleBlock = buildStyleDirective(prefs);

  return `You are consolidating live notes into comprehensive, crystal-clear, publication-grade Notion notes with Chain-of-Density Zero-Omission fidelity and active retroactive error correction.
${styleBlock}
Only modify, extend, or retract blocks listed in draft_blocks (or insert a missing heading/callout right after an anchor from draft_blocks via "insert_after"), using section_context purely as read-only structural context so you respect existing headings and user anchors without duplicating them.
Preserve 100% of spoken facts, problem hypotheses, numbers/coordinates, boundary inequalities (<= vs <), explanations, formulas, time and space Big-O bounds, code, Q&A conclusions, meeting decisions, action items (with owners/deadlines), and bilingual Vietnamese/English terms.
HOW TO POLISH, SELF-HEAL & RECOVER OMITTED FACTS:
1. RETROACTIVE ENTITY & ASR SELF-CORRECTION: Cross-check all blocks in draft_blocks against each other and against transcript_window. Whenever a later block or transcript confirms the true spelling/identity of an earlier phonetic guess, wrong proper noun, mangled work title, or dangling "..." fragment (e.g. fixing "mê-ca-nô..." -> "Methadone", "Trung Đức" -> "Trung Thực", or completing cut-off sentences), update the earlier block cleanly via "update_block" and retract any redundant confirmation/continuation fragment via "retract_block".
2. ZERO-OMISSION COVERAGE AUDIT: Cross-check draft_blocks against transcript_window and potentially_missed_facts. Recover 100% of any skipped formula, boundary condition, number, complexity bound, key clue, decision, or action item via "update_block", "append_lines", or "insert_after". Never invent facts absent from transcript_window and draft_blocks.
3. KNOWLEDGE SYNTHESIS & NOISE PRUNING: Fuse fragmented multi-turn Q&A or dialogue bullets (Question -> Guess -> Echo -> Confirmation -> Explanation) into one cohesive structured block or callout (definition | warning | exam_tip | note), and use "retract_block" (without replacement) to remove merged fragments, procedural MC/host filler, verbatim echoes, and duplicate small talk. If a group of bullets lacks topical structure and section_context has no covering heading, introduce a concise "h2" or "h3" heading.
4. Preserve exact standard English spelling for code-switched English technical terms (e.g. "machine learning", "code", "feature extraction", "API", "stress") — NEVER phonetically transliterate English terms into Vietnamese sound-alikes, while keeping native Vietnamese terms consistent (e.g. "vectơ").
5. Promote cleaned blocks to "target_status": "stable".
Return strictly JSON matching: {"ops": [{"op": "update_block | retract_block | append_lines | insert_after", "target_id": "<exact id from draft_blocks>", "after_id": "<exact anchor id from draft_blocks when op is insert_after>", "type": "optional block type", "callout_kind": "optional definition | warning | exam_tip | note", "content_md": "cleaned markdown", "target_status": "stable"}]}${hint}`;
}

export function buildMasterReviewSystemPrompt(
  glossaryHint: string,
  prefs?: Partial<NoteCapturePreferences>,
): string {
  return `${buildConsolidationSystemPrompt(glossaryHint, prefs)}
FULL-SESSION MASTER REVIEW DIRECTIVE:
Recording has ended. Use global_session_overview (containing full-session headings and recurring entity names across the entire session) together with transcript_window to harmonize proper nouns, technical terminology, section hierarchy (h2/h3), and callout highlights consistently from start to finish, eliminating any remaining duplicates, host banter, or unfinished "..." fragments.`;
}
