import {
  downloadBlobFile,
  formatExportTimestampMs,
  parseMarkdownTable,
  splitTableRow,
  stripInlineFormatting,
  tableToMarkdown,
  toSafeExportFilename,
  type ParsedMarkdownTable,
} from './noteFormatting';
import { normalizeNoteLanguage, type NoteLanguage } from './noteLanguage';
import type {
  ArtifactSourceRef,
  ReportCustomization,
  ReportDepth,
  ReportSection,
  ReportSectionKind,
  ReportTemplateId,
  ReportTone,
  StudioActionItem,
  StudioReportDocument,
  StudioScopeRef,
} from './studioArtifactTypes';

/**
 * Pure Report Studio engine: template presets, deterministic offline report
 * synthesis, strict linear AI JSON parsing, lock-preserving regeneration,
 * Markdown block parsing, and CSP/XSS-hardened Markdown/HTML/Word exporters.
 * Zero React, zero network, imports strictly within `src/shared/`.
 */

export interface ReportBlockInput {
  readonly id: string;
  readonly lectureId: string;
  readonly type: string;
  readonly contentMd: string;
  readonly codeLang?: string | null;
  readonly calloutKind?: string | null;
  readonly audioStartMs: number;
  readonly status?: string;
}

export interface ReportLectureInput {
  readonly refId?: string;
  readonly lectureId: string;
  readonly lectureTitle: string;
  readonly durationMs?: number;
  readonly publicBlocks: readonly ReportBlockInput[];
}

export interface ReportTemplatePreset {
  readonly id: ReportTemplateId;
  readonly defaultSections: readonly ReportSectionKind[];
  readonly defaultTone: ReportTone;
  readonly defaultDepth: ReportDepth;
  readonly titleSuffixEn: string;
  readonly titleSuffixVi: string;
}

export interface BuildDeterministicReportParams {
  readonly scope: StudioScopeRef;
  readonly scopeTitle?: string;
  readonly lectures: readonly ReportLectureInput[];
  readonly templateId: ReportTemplateId;
  readonly customization: ReportCustomization;
  readonly existingDoc?: StudioReportDocument | null;
  readonly actionItems?: readonly StudioActionItem[];
  readonly sourceSignature?: string;
  readonly nowMs?: number;
}

export interface BuildSingleSectionParams {
  readonly lectures: readonly ReportLectureInput[];
  readonly section: ReportSection;
  readonly customization: ReportCustomization;
  readonly actionItems?: readonly StudioActionItem[];
}

export interface ParseAiReportOptions {
  readonly scopeTitle?: string;
  readonly templateId: ReportTemplateId;
  readonly customization: ReportCustomization;
  readonly existingDoc?: StudioReportDocument | null;
  readonly actionItems?: readonly StudioActionItem[];
  readonly sourceSignature?: string;
  readonly nowMs?: number;
}

export type ReportRenderedBlock =
  | { readonly kind: 'subheading'; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'bullet_list'; readonly items: readonly string[] }
  | { readonly kind: 'numbered_list'; readonly items: readonly string[] }
  | { readonly kind: 'table'; readonly table: ParsedMarkdownTable };

export const REPORT_TEMPLATE_ORDER: readonly ReportTemplateId[] = [
  'executive_summary',
  'study_guide',
  'meeting_minutes',
  'cornell_notes',
  'analytical_report',
];

export const REPORT_TONE_ORDER: readonly ReportTone[] = [
  'neutral',
  'formal',
  'concise',
  'action_oriented',
];

export const REPORT_DEPTH_ORDER: readonly ReportDepth[] = [
  'brief',
  'standard',
  'comprehensive',
];

export const SELECTABLE_REPORT_SECTION_KINDS: readonly ReportSectionKind[] = [
  'executive_overview',
  'key_concepts',
  'discussion',
  'key_decisions',
  'action_items',
  'open_questions',
  'comparison_matrix',
  'cornell_table',
  'glossary',
  'timeline',
  'exam_traps',
  'recommendations',
];

export const MAX_AI_JSON_CHARS = 300_000;
export const MAX_REPORT_SECTIONS = 24;
export const MAX_SCAN_ITEMS = 128;
export const MAX_SCAN_CITATIONS = 24;
export const MAX_REPORT_SECTION_CHARS = 24_000;

const VALID_TEMPLATE_IDS: ReadonlySet<string> = new Set(REPORT_TEMPLATE_ORDER);
const VALID_TONES: ReadonlySet<string> = new Set(REPORT_TONE_ORDER);
const VALID_DEPTHS: ReadonlySet<string> = new Set(REPORT_DEPTH_ORDER);
const VALID_SECTION_KINDS: ReadonlySet<string> = new Set<ReportSectionKind>([
  ...SELECTABLE_REPORT_SECTION_KINDS,
  'custom',
]);

export const REPORT_TEMPLATE_PRESETS: Readonly<Record<ReportTemplateId, ReportTemplatePreset>> = {
  executive_summary: {
    id: 'executive_summary',
    defaultSections: ['executive_overview', 'key_concepts', 'key_decisions', 'recommendations'],
    defaultTone: 'concise',
    defaultDepth: 'brief',
    titleSuffixEn: 'Executive Summary',
    titleSuffixVi: 'Tóm tắt điều hành',
  },
  study_guide: {
    id: 'study_guide',
    defaultSections: ['executive_overview', 'key_concepts', 'exam_traps', 'glossary', 'open_questions'],
    defaultTone: 'neutral',
    defaultDepth: 'comprehensive',
    titleSuffixEn: 'Study Guide',
    titleSuffixVi: 'Tài liệu ôn tập',
  },
  meeting_minutes: {
    id: 'meeting_minutes',
    defaultSections: ['executive_overview', 'discussion', 'key_decisions', 'action_items', 'open_questions'],
    defaultTone: 'action_oriented',
    defaultDepth: 'standard',
    titleSuffixEn: 'Meeting Minutes',
    titleSuffixVi: 'Biên bản cuộc họp',
  },
  cornell_notes: {
    id: 'cornell_notes',
    defaultSections: ['executive_overview', 'cornell_table', 'key_concepts', 'open_questions'],
    defaultTone: 'neutral',
    defaultDepth: 'standard',
    titleSuffixEn: 'Cornell Notes',
    titleSuffixVi: 'Ghi chú Cornell',
  },
  analytical_report: {
    id: 'analytical_report',
    defaultSections: ['executive_overview', 'discussion', 'comparison_matrix', 'timeline', 'recommendations'],
    defaultTone: 'formal',
    defaultDepth: 'comprehensive',
    titleSuffixEn: 'Analytical Report',
    titleSuffixVi: 'Báo cáo phân tích',
  },
};

const SECTION_HEADINGS_EN: Readonly<Record<ReportSectionKind, string>> = {
  executive_overview: 'Executive Overview',
  key_concepts: 'Key Concepts',
  discussion: 'Discussion Summary',
  key_decisions: 'Key Decisions',
  action_items: 'Action Items',
  open_questions: 'Open Questions',
  comparison_matrix: 'Comparison Matrix',
  cornell_table: 'Cornell Cues & Notes',
  glossary: 'Glossary',
  timeline: 'Timeline',
  exam_traps: 'Common Pitfalls & Exam Tips',
  recommendations: 'Recommendations',
  custom: 'Custom Section',
};

const SECTION_HEADINGS_VI: Readonly<Record<ReportSectionKind, string>> = {
  executive_overview: 'Tổng quan điều hành',
  key_concepts: 'Khái niệm cốt lõi',
  discussion: 'Tóm tắt thảo luận',
  key_decisions: 'Quyết định chính',
  action_items: 'Đầu việc cần làm',
  open_questions: 'Câu hỏi mở',
  comparison_matrix: 'Bảng so sánh',
  cornell_table: 'Bảng Cornell',
  glossary: 'Bảng thuật ngữ',
  timeline: 'Tiến trình thời gian',
  exam_traps: 'Lỗi thường gặp & Lưu ý thi',
  recommendations: 'Khuyến nghị',
  custom: 'Mục tùy chỉnh',
};

const DECISION_SIGNALS: readonly string[] = [
  'decided',
  'decision',
  'agreed',
  'approved',
  'confirmed',
  'finalized',
  'resolved',
  'concluded',
  'conclusion',
  'adopted',
  'đã chốt',
  'quyết định',
  'thống nhất',
  'phê duyệt',
  'kết luận',
  'chốt phương án',
];

const ACTION_SIGNALS: readonly string[] = [
  'todo',
  'action item',
  'follow up',
  'follow-up',
  'next step',
  'deadline',
  'submit',
  'deliver',
  'việc cần làm',
  'đầu việc',
  'cần thực hiện',
  'nộp bài',
  'hoàn thành trước',
];

const EXAM_TRAP_SIGNALS: readonly string[] = [
  'exam',
  'pitfall',
  'trap',
  'watch out',
  'careful',
  'mistake',
  'edge case',
  'avoid',
  'never forget',
  'ra thi',
  'bẫy',
  'lỗi thường gặp',
  'cẩn thận',
  'lưu ý',
  'điều kiện biên',
  'tránh nhầm',
];

const CLARIFY_SIGNALS: readonly string[] = [
  'open question',
  'to be confirmed',
  'tbd',
  'unclear',
  'need review',
  'needs clarification',
  'cần làm rõ',
  'chưa hiểu',
  'chưa rõ',
  'câu hỏi',
  'xác nhận lại',
];

const VIETNAMESE_CHAR_RE = /[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/i;
const LEADING_HASH_RE = /^#{1,6}[ \t]*/;
const REPORT_CSP_CONTENT =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

function parseCheckboxLine(line: string): { checked: boolean; text: string } | null {
  const trimmed = line.trimStart();
  const hasBullet = trimmed.startsWith('- ') || trimmed.startsWith('* ');
  if (!hasBullet) return null;
  const afterBullet = trimmed.slice(2).trimStart();
  if (afterBullet.startsWith('[ ] ')) {
    const text = afterBullet.slice(4).trim();
    return text ? { checked: false, text } : null;
  }
  if (afterBullet.startsWith('[x] ') || afterBullet.startsWith('[X] ')) {
    const text = afterBullet.slice(4).trim();
    return text ? { checked: true, text } : null;
  }
  return null;
}

function parseBulletLine(line: string): string | null {
  const trimmed = line.trimStart();
  if (trimmed.length < 2) return null;
  const first = trimmed[0];
  if (first !== '-' && first !== '*' && first !== '•') return null;
  const second = trimmed[1];
  if (second !== ' ' && second !== '\t') return null;
  const text = trimmed.slice(2).trim();
  return text || null;
}

function parseNumberedLine(line: string): string | null {
  const trimmed = line.trimStart();
  let i = 0;
  while (i < trimmed.length && trimmed[i]! >= '0' && trimmed[i]! <= '9') {
    i += 1;
  }
  if (i === 0 || i + 1 >= trimmed.length) return null;
  const marker = trimmed[i];
  const sep = trimmed[i + 1];
  if ((marker !== '.' && marker !== ')') || (sep !== ' ' && sep !== '\t')) return null;
  const text = trimmed.slice(i + 2).trim();
  return text || null;
}

// ---------------------------------------------------------------------------
// Normalization & Preset Helpers
// ---------------------------------------------------------------------------

export function isReportTemplateId(value: unknown): value is ReportTemplateId {
  return typeof value === 'string' && VALID_TEMPLATE_IDS.has(value);
}

export function isReportSectionKind(value: unknown): value is ReportSectionKind {
  return typeof value === 'string' && VALID_SECTION_KINDS.has(value);
}

export function createDefaultReportCustomization(
  templateId: ReportTemplateId,
  language: NoteLanguage = 'auto',
): ReportCustomization {
  const preset = REPORT_TEMPLATE_PRESETS[templateId] ?? REPORT_TEMPLATE_PRESETS.executive_summary;
  return {
    tone: preset.defaultTone,
    depth: preset.defaultDepth,
    language: normalizeNoteLanguage(language),
    includeTimestamps: true,
    enabledSections: [...preset.defaultSections],
    focusInstruction: '',
  };
}

function sanitizeEnabledSections(
  rawSections: unknown,
  fallback: readonly ReportSectionKind[],
): ReportSectionKind[] {
  if (!Array.isArray(rawSections)) return [...fallback];
  const out: ReportSectionKind[] = [];
  for (const kind of rawSections) {
    if (isReportSectionKind(kind) && !out.includes(kind)) {
      out.push(kind);
    }
  }
  return out.length > 0 ? out : [...fallback];
}

export function normalizeReportCustomization(
  raw: Partial<ReportCustomization> | null | undefined,
  templateId: ReportTemplateId,
): ReportCustomization {
  const fallback = createDefaultReportCustomization(templateId);
  if (!raw || typeof raw !== 'object') return fallback;

  const tone: ReportTone =
    typeof raw.tone === 'string' && VALID_TONES.has(raw.tone) ? (raw.tone as ReportTone) : fallback.tone;
  const depth: ReportDepth =
    typeof raw.depth === 'string' && VALID_DEPTHS.has(raw.depth) ? (raw.depth as ReportDepth) : fallback.depth;

  return {
    tone,
    depth,
    language: normalizeNoteLanguage(raw.language),
    includeTimestamps: typeof raw.includeTimestamps === 'boolean' ? raw.includeTimestamps : true,
    enabledSections: sanitizeEnabledSections(raw.enabledSections, fallback.enabledSections),
    focusInstruction: sanitizeSingleLine(raw.focusInstruction, 400),
  };
}

export function getDefaultSectionHeading(kind: ReportSectionKind, language?: NoteLanguage): string {
  if (language === 'vi') {
    return SECTION_HEADINGS_VI[kind] ?? SECTION_HEADINGS_VI.custom;
  }
  return SECTION_HEADINGS_EN[kind] ?? SECTION_HEADINGS_EN.custom;
}

function hashString(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function isCollapsibleSpaceOrControl(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code <= 0x20 || code === 0x7f;
}

function sanitizeSingleLine(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  let prevSpace = true;
  for (let i = 0; i < raw.length && out.length < maxChars; i += 1) {
    const ch = raw[i]!;
    if (isCollapsibleSpaceOrControl(ch)) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
      continue;
    }
    out += ch;
    prevSpace = false;
  }
  return out.trim();
}

function sanitizeMultilineBody(raw: unknown, maxChars = 12_000): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const normalized = raw.replace(/\r\n?/g, '\n');
  let out = '';
  for (let i = 0; i < normalized.length && out.length < maxChars; i += 1) {
    const ch = normalized[i]!;
    const code = ch.charCodeAt(0);
    if (ch === '\n' || ch === '\t' || (code >= 0x20 && code !== 0x7f)) {
      out += ch;
    }
  }
  return out.trim();
}

function escapeTableCell(value: string): string {
  return sanitizeSingleLine(value, 240).replaceAll('|', '\\|');
}

function isSubstantiveBlock(block: ReportBlockInput): boolean {
  if (block.status === 'retracted' || block.type === 'divider') return false;
  return block.contentMd.trim().length > 0;
}

function isHeadingBlock(block: ReportBlockInput): boolean {
  return block.type === 'h1' || block.type === 'h2' || block.type === 'h3';
}

function stripHeadingText(contentMd: string): string {
  return sanitizeSingleLine(stripInlineFormatting(contentMd).replace(LEADING_HASH_RE, ''), 180);
}

function stripBulletPrefix(line: string): string {
  const checkbox = parseCheckboxLine(line);
  if (checkbox) return checkbox.text;
  const bullet = parseBulletLine(line);
  if (bullet) return bullet;
  const numbered = parseNumberedLine(line);
  if (numbered) return numbered;
  return line.trim();
}

function containsAnySignal(text: string, signals: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return signals.some((signal) => lower.includes(signal));
}

// ---------------------------------------------------------------------------
// Indexed Public Note Extraction Helpers
// ---------------------------------------------------------------------------

interface IndexedReportBlock {
  readonly refId: string;
  readonly lectureId: string;
  readonly lectureTitle: string;
  readonly hasAudioClock: boolean;
  readonly block: ReportBlockInput;
  readonly headingContext: string;
  readonly plainText: string;
}

function indexSingleLecture(lec: ReportLectureInput, lectureIndex: number): IndexedReportBlock[] {
  const out: IndexedReportBlock[] = [];
  const refId = lec.refId || `L${lectureIndex + 1}`;
  const hasAudioClock =
    (lec.durationMs ?? 0) > 0 || lec.publicBlocks.some((b) => b.audioStartMs > 0);
  let currentHeading = lec.lectureTitle;

  for (const block of lec.publicBlocks) {
    if (!isSubstantiveBlock(block)) continue;
    if (isHeadingBlock(block)) {
      const headingText = stripHeadingText(block.contentMd);
      if (headingText) currentHeading = headingText;
    }
    const plainText = sanitizeSingleLine(stripInlineFormatting(block.contentMd), 360);
    if (!plainText) continue;
    out.push({
      refId,
      lectureId: lec.lectureId,
      lectureTitle: lec.lectureTitle,
      hasAudioClock,
      block,
      headingContext: currentHeading,
      plainText,
    });
  }
  return out;
}

function indexLectures(lectures: readonly ReportLectureInput[]): IndexedReportBlock[] {
  const indexed: IndexedReportBlock[] = [];
  for (let i = 0; i < lectures.length; i += 1) {
    indexed.push(...indexSingleLecture(lectures[i]!, i));
  }
  return indexed;
}

function detectEffectiveLanguage(
  requested: NoteLanguage,
  blocks: readonly IndexedReportBlock[],
): NoteLanguage {
  const normalized = normalizeNoteLanguage(requested);
  if (normalized !== 'auto') return normalized;
  let viHits = 0;
  const sampleLimit = Math.min(blocks.length, 24);
  for (let i = 0; i < sampleLimit; i += 1) {
    if (VIETNAMESE_CHAR_RE.test(blocks[i]!.plainText)) {
      viHits += 1;
    }
  }
  return viHits >= 2 ? 'vi' : 'en';
}

function resolveDepthLimit(
  depth: ReportDepth,
  brief: number,
  standard: number,
  comprehensive: number,
): number {
  if (depth === 'brief') return brief;
  if (depth === 'comprehensive') return comprehensive;
  return standard;
}

function makeCitation(entry: IndexedReportBlock): ArtifactSourceRef {
  return {
    lectureId: entry.lectureId,
    lectureTitle: entry.lectureTitle,
    blockId: entry.block.id,
    audioStartMs: entry.hasAudioClock ? Math.max(0, Math.round(entry.block.audioStartMs)) : null,
  };
}

function dedupeCitations(citations: readonly ArtifactSourceRef[], maxCount = 6): ArtifactSourceRef[] {
  const seen = new Set<string>();
  const out: ArtifactSourceRef[] = [];
  for (const ref of citations) {
    if (!ref.lectureId) continue;
    const key = `${ref.lectureId}|${ref.blockId ?? ''}|${ref.audioStartMs ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
    if (out.length >= maxCount) break;
  }
  return out;
}

function formatEntryTimestampSuffix(entry: IndexedReportBlock, includeTimestamps: boolean): string {
  if (!includeTimestamps || !entry.hasAudioClock) return '';
  return ` [${formatExportTimestampMs(entry.block.audioStartMs)}]`;
}

function trimSeparatorPrefix(text: string): string {
  if (text.startsWith(':') || text.startsWith('-')) {
    return text.slice(1).trim();
  }
  return text;
}

/**
 * Extracts linear `**term**` spans and optional `: explanation` without regex backtracking.
 */
function extractBoldTermPairs(contentMd: string): Array<{ term: string; detail: string }> {
  const pairs: Array<{ term: string; detail: string }> = [];
  let cursor = 0;
  while (cursor < contentMd.length) {
    const start = contentMd.indexOf('**', cursor);
    if (start < 0) break;
    const end = contentMd.indexOf('**', start + 2);
    if (end < 0) break;
    const term = sanitizeSingleLine(contentMd.slice(start + 2, end), 80);
    cursor = end + 2;
    if (term.length < 2) continue;

    const restLineEnd = contentMd.indexOf('\n', cursor);
    const restSlice = restLineEnd >= 0 ? contentMd.slice(cursor, restLineEnd) : contentMd.slice(cursor);
    const cleanedRest = sanitizeSingleLine(stripInlineFormatting(restSlice), 220);
    pairs.push({ term, detail: trimSeparatorPrefix(cleanedRest) });
  }
  return pairs;
}

function groupNonHeadingByTopic(
  entries: readonly IndexedReportBlock[],
  includeLecturePrefix: boolean,
): Map<string, IndexedReportBlock[]> {
  const groups = new Map<string, IndexedReportBlock[]>();
  for (const entry of entries) {
    if (isHeadingBlock(entry.block)) continue;
    const topic = includeLecturePrefix
      ? `${entry.lectureTitle}: ${entry.headingContext}`
      : entry.headingContext;
    const list = groups.get(topic);
    if (list) list.push(entry);
    else groups.set(topic, [entry]);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Deterministic Section Builders (12 Built-in Kinds)
// ---------------------------------------------------------------------------

interface SectionBuildOutput {
  readonly bodyMd: string;
  readonly citations: ArtifactSourceRef[];
}

interface SectionBuildContext {
  readonly lectures: readonly ReportLectureInput[];
  readonly entries: readonly IndexedReportBlock[];
  readonly customization: ReportCustomization;
  readonly effectiveLang: NoteLanguage;
  readonly actionItems: readonly StudioActionItem[];
}

function buildOverviewLead(ctx: SectionBuildContext): string {
  const isVi = ctx.effectiveLang === 'vi';
  const sessionCount = ctx.lectures.length;
  const firstTitle = ctx.lectures[0]?.lectureTitle ?? '';
  let lead = '';
  if (isVi) {
    lead =
      sessionCount > 1
        ? `Tổng hợp từ ${sessionCount} buổi ghi chú công khai (${ctx.entries.length} mục nội dung chính).`
        : `Tổng hợp nội dung trọng tâm từ buổi "${firstTitle}".`;
  } else {
    lead =
      sessionCount > 1
        ? `Synthesized across ${sessionCount} sessions (${ctx.entries.length} public note blocks).`
        : `Core synthesis from "${firstTitle}".`;
  }
  if (!ctx.customization.focusInstruction) return lead;
  const focusNote = isVi
    ? `Trọng tâm ưu tiên: ${ctx.customization.focusInstruction}.`
    : `Focus area: ${ctx.customization.focusInstruction}.`;
  return `${lead} ${focusNote}`;
}

function buildExecutiveOverview(ctx: SectionBuildContext): SectionBuildOutput {
  const maxBullets = resolveDepthLimit(ctx.customization.depth, 3, 5, 8);
  const headings = ctx.entries.filter((e) => isHeadingBlock(e.block));
  const prose = ctx.entries.filter((e) => !isHeadingBlock(e.block) && e.block.type !== 'code');
  const citations: ArtifactSourceRef[] = [];
  const lines: string[] = [buildOverviewLead(ctx), ''];
  const seenText = new Set<string>();

  for (const item of [...prose, ...headings]) {
    if (citations.length >= maxBullets) break;
    const text = stripBulletPrefix(item.plainText);
    const key = text.toLowerCase();
    if (!text || seenText.has(key)) continue;
    seenText.add(key);
    citations.push(makeCitation(item));
    const ts = formatEntryTimestampSuffix(item, ctx.customization.includeTimestamps);
    lines.push(`- ${text}${ts}`);
  }

  return { bodyMd: lines.join('\n').trim(), citations: dedupeCitations(citations) };
}

function formatConceptEntry(
  entry: IndexedReportBlock,
  seen: Set<string>,
  includeTimestamps: boolean,
): string | null {
  const ts = formatEntryTimestampSuffix(entry, includeTimestamps);

  if (entry.block.type === 'math') {
    const expr = entry.block.contentMd.replace(/^\$\$|\$\$$/g, '').trim();
    const key = `math:${expr.toLowerCase()}`;
    if (!expr || seen.has(key)) return null;
    seen.add(key);
    return `- **${entry.headingContext}**: $${expr}$${ts}`;
  }

  const boldPairs = extractBoldTermPairs(entry.block.contentMd);
  if (boldPairs.length > 0) {
    const first = boldPairs[0]!;
    const key = first.term.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      const suffix = first.detail ? `: ${first.detail}` : '';
      return `- **${first.term}**${suffix}${ts}`;
    }
  }

  const text = isHeadingBlock(entry.block)
    ? stripHeadingText(entry.block.contentMd)
    : stripBulletPrefix(entry.plainText);
  const key = text.toLowerCase();
  if (!text || seen.has(key)) return null;
  seen.add(key);
  return `- **${entry.headingContext}**: ${text}${ts}`;
}

function buildKeyConcepts(ctx: SectionBuildContext): SectionBuildOutput {
  const maxItems = resolveDepthLimit(ctx.customization.depth, 4, 7, 12);
  const lines: string[] = [];
  const citations: ArtifactSourceRef[] = [];
  const seen = new Set<string>();

  const prioritized = ctx.entries.filter(
    (e) =>
      e.block.calloutKind === 'definition' ||
      e.block.type === 'math' ||
      isHeadingBlock(e.block) ||
      e.block.contentMd.includes('**'),
  );
  const pool = prioritized.length > 0 ? [...prioritized, ...ctx.entries] : ctx.entries;

  for (const entry of pool) {
    if (lines.length >= maxItems) break;
    const formatted = formatConceptEntry(entry, seen, ctx.customization.includeTimestamps);
    if (!formatted) continue;
    citations.push(makeCitation(entry));
    lines.push(formatted);
  }

  return { bodyMd: lines.join('\n').trim(), citations: dedupeCitations(citations) };
}

function buildDiscussion(ctx: SectionBuildContext): SectionBuildOutput {
  const maxPerTopic = resolveDepthLimit(ctx.customization.depth, 2, 4, 7);
  const groups = groupNonHeadingByTopic(ctx.entries, ctx.lectures.length > 1);
  const lines: string[] = [];
  const citations: ArtifactSourceRef[] = [];

  for (const [topic, items] of groups.entries()) {
    lines.push(`### ${topic}`);
    for (const entry of items.slice(0, maxPerTopic)) {
      const text = stripBulletPrefix(entry.plainText);
      if (!text) continue;
      citations.push(makeCitation(entry));
      const ts = formatEntryTimestampSuffix(entry, ctx.customization.includeTimestamps);
      lines.push(`- ${text}${ts}`);
    }
    lines.push('');
  }

  return lines.length > 0
    ? { bodyMd: lines.join('\n').trim(), citations: dedupeCitations(citations) }
    : buildExecutiveOverview(ctx);
}

function buildKeyDecisions(ctx: SectionBuildContext): SectionBuildOutput {
  const isVi = ctx.effectiveLang === 'vi';
  const maxItems = resolveDepthLimit(ctx.customization.depth, 3, 6, 10);
  const matched = ctx.entries.filter(
    (e) =>
      !isHeadingBlock(e.block) &&
      (containsAnySignal(e.plainText, DECISION_SIGNALS) ||
        containsAnySignal(e.headingContext, DECISION_SIGNALS) ||
        e.block.calloutKind === 'note'),
  );

  const lines: string[] = [];
  const citations: ArtifactSourceRef[] = [];
  const seen = new Set<string>();

  for (const entry of matched) {
    if (lines.length >= maxItems) break;
    const text = stripBulletPrefix(entry.plainText);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    citations.push(makeCitation(entry));
    const ts = formatEntryTimestampSuffix(entry, ctx.customization.includeTimestamps);
    lines.push(`- ${text}${ts}`);
  }

  if (lines.length === 0) {
    const fallback = isVi
      ? 'Chưa ghi nhận quyết định chốt rõ ràng trong ghi chú công khai.'
      : 'No explicit decisions were recorded in the public notes.';
    return { bodyMd: fallback, citations: [] };
  }
  return { bodyMd: lines.join('\n').trim(), citations: dedupeCitations(citations) };
}

function collectActionMetaParts(item: StudioActionItem, isVi: boolean): string[] {
  const metaParts: string[] = [];
  if (item.assignee) {
    metaParts.push(isVi ? `Phụ trách: ${item.assignee}` : `Owner: ${item.assignee}`);
  }
  const due = item.dueDate || item.dueIsoDate || '';
  if (due) {
    metaParts.push(isVi ? `Hạn: ${due}` : `Due: ${due}`);
  }
  if (item.status === 'needs_clarification') {
    metaParts.push(isVi ? 'Cần làm rõ' : 'Needs clarification');
  }
  return metaParts;
}

function formatActionItemLine(
  item: StudioActionItem,
  includeTimestamps: boolean,
  isVi: boolean,
): string {
  const mark = item.status === 'done' ? 'x' : ' ';
  const metaParts = collectActionMetaParts(item, isVi);
  const meta = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : '';
  const hasTs = includeTimestamps && typeof item.sourceRef?.audioStartMs === 'number';
  const ts = hasTs ? ` [${formatExportTimestampMs(item.sourceRef!.audioStartMs!)}]` : '';
  return `- [${mark}] **${sanitizeSingleLine(item.title, 180)}**${meta}${ts}`;
}

function collectActionLinesFromEntry(
  entry: IndexedReportBlock,
  seen: Set<string>,
  remaining: number,
  includeTimestamps: boolean,
): string[] {
  if (isHeadingBlock(entry.block) || remaining <= 0) return [];
  const headingMatches = containsAnySignal(entry.headingContext, ACTION_SIGNALS);
  const lines: string[] = [];
  for (const rawLine of entry.block.contentMd.split(/\r?\n/)) {
    if (lines.length >= remaining) break;
    const checkbox = parseCheckboxLine(rawLine);
    const isAction = Boolean(checkbox) || headingMatches || containsAnySignal(rawLine, ACTION_SIGNALS);
    if (!isAction) continue;
    const clean = sanitizeSingleLine(stripInlineFormatting(stripBulletPrefix(rawLine)), 200);
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    const mark = checkbox?.checked ? 'x' : ' ';
    const ts = formatEntryTimestampSuffix(entry, includeTimestamps);
    lines.push(`- [${mark}] ${clean}${ts}`);
  }
  return lines;
}

function appendTrackedActionItems(
  actionItems: readonly StudioActionItem[],
  seen: Set<string>,
  maxItems: number,
  includeTimestamps: boolean,
  isVi: boolean,
  lines: string[],
  citations: ArtifactSourceRef[],
): void {
  for (const item of actionItems) {
    if (lines.length >= maxItems) break;
    const key = item.title.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    lines.push(formatActionItemLine(item, includeTimestamps, isVi));
    if (item.sourceRef?.lectureId) citations.push(item.sourceRef);
  }
}

function buildActionItems(ctx: SectionBuildContext): SectionBuildOutput {
  const isVi = ctx.effectiveLang === 'vi';
  const maxItems = resolveDepthLimit(ctx.customization.depth, 5, 10, 18);
  const lines: string[] = [];
  const citations: ArtifactSourceRef[] = [];
  const seen = new Set<string>();

  appendTrackedActionItems(
    ctx.actionItems,
    seen,
    maxItems,
    ctx.customization.includeTimestamps,
    isVi,
    lines,
    citations,
  );

  for (const entry of ctx.entries) {
    const remaining = maxItems - lines.length;
    if (remaining <= 0) break;
    const added = collectActionLinesFromEntry(
      entry,
      seen,
      remaining,
      ctx.customization.includeTimestamps,
    );
    if (added.length > 0) {
      lines.push(...added);
      citations.push(makeCitation(entry));
    }
  }

  if (lines.length === 0) {
    const emptyMsg = isVi
      ? 'Chưa có đầu việc cụ thể nào được trích xuất từ ghi chú công khai.'
      : 'No explicit action items were found in the public notes.';
    return { bodyMd: emptyMsg, citations: [] };
  }
  return { bodyMd: lines.join('\n').trim(), citations: dedupeCitations(citations) };
}

function isOpenQuestionEntry(entry: IndexedReportBlock): boolean {
  if (isHeadingBlock(entry.block)) return false;
  return (
    entry.plainText.includes('?') ||
    containsAnySignal(entry.plainText, CLARIFY_SIGNALS) ||
    containsAnySignal(entry.headingContext, CLARIFY_SIGNALS) ||
    entry.block.type === 'audio_bookmark'
  );
}

function appendClarifyActionQuestions(
  actionItems: readonly StudioActionItem[],
  seen: Set<string>,
  maxItems: number,
  lines: string[],
  citations: ArtifactSourceRef[],
): void {
  for (const item of actionItems) {
    if (lines.length >= maxItems || item.status !== 'needs_clarification') continue;
    const title = sanitizeSingleLine(item.title, 200);
    const key = title.toLowerCase();
    if (!title || seen.has(key)) continue;
    seen.add(key);
    lines.push(`- ${title}`);
    if (item.sourceRef?.lectureId) citations.push(item.sourceRef);
  }
}

function buildOpenQuestions(ctx: SectionBuildContext): SectionBuildOutput {
  const isVi = ctx.effectiveLang === 'vi';
  const maxItems = resolveDepthLimit(ctx.customization.depth, 3, 6, 10);
  const lines: string[] = [];
  const citations: ArtifactSourceRef[] = [];
  const seen = new Set<string>();

  appendClarifyActionQuestions(ctx.actionItems, seen, maxItems, lines, citations);

  for (const entry of ctx.entries) {
    if (lines.length >= maxItems) break;
    if (!isOpenQuestionEntry(entry)) continue;
    const text = stripBulletPrefix(entry.plainText);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    citations.push(makeCitation(entry));
    const ts = formatEntryTimestampSuffix(entry, ctx.customization.includeTimestamps);
    lines.push(`- ${text}${ts}`);
  }

  if (lines.length === 0) {
    const emptyMsg = isVi
      ? 'Chưa có câu hỏi mở hoặc nội dung cần làm rõ thêm.'
      : 'No open questions or unresolved items were noted.';
    return { bodyMd: emptyMsg, citations: [] };
  }
  return { bodyMd: lines.join('\n').trim(), citations: dedupeCitations(citations) };
}

function findExistingTableSection(entries: readonly IndexedReportBlock[]): SectionBuildOutput | null {
  for (const entry of entries) {
    const existingTable = parseMarkdownTable(entry.block.contentMd);
    if (existingTable) {
      return { bodyMd: tableToMarkdown(existingTable), citations: [makeCitation(entry)] };
    }
  }
  return null;
}

function buildComparisonMatrix(ctx: SectionBuildContext): SectionBuildOutput {
  const existing = findExistingTableSection(ctx.entries);
  if (existing) return existing;

  const isVi = ctx.effectiveLang === 'vi';
  const maxRows = resolveDepthLimit(ctx.customization.depth, 3, 5, 8);
  const byTopic = groupNonHeadingByTopic(ctx.entries, false);
  const headers = isVi
    ? ['Chủ đề', 'Trọng tâm chính', 'Ghi chú dẫn chứng']
    : ['Topic', 'Core Focus', 'Supporting Details'];
  const rows: string[][] = [];
  const citations: ArtifactSourceRef[] = [];

  for (const [topic, list] of byTopic.entries()) {
    if (rows.length >= maxRows) break;
    const first = list[0];
    if (!first) continue;
    citations.push(makeCitation(first));
    const detailSource = list[1]
      ? stripBulletPrefix(list[1].plainText)
      : formatEntryTimestampSuffix(first, ctx.customization.includeTimestamps).trim() ||
        first.lectureTitle;
    rows.push([
      escapeTableCell(topic),
      escapeTableCell(stripBulletPrefix(first.plainText)),
      escapeTableCell(detailSource),
    ]);
  }

  if (rows.length === 0 && ctx.entries[0]) {
    const first = ctx.entries[0];
    citations.push(makeCitation(first));
    rows.push([
      escapeTableCell(first.headingContext),
      escapeTableCell(first.plainText),
      escapeTableCell(first.lectureTitle),
    ]);
  }

  return {
    bodyMd: tableToMarkdown({ headers, alignments: ['left', 'left', 'left'], rows }),
    citations: dedupeCitations(citations),
  };
}

function buildCornellTable(ctx: SectionBuildContext): SectionBuildOutput {
  const isVi = ctx.effectiveLang === 'vi';
  const maxRows = resolveDepthLimit(ctx.customization.depth, 4, 7, 12);
  const headers = isVi
    ? ['Từ khóa / Câu hỏi gợi mở', 'Nội dung chính & dẫn chứng']
    : ['Cue / Concept', 'Notes & Evidence'];
  const byHeading = groupNonHeadingByTopic(ctx.entries, false);
  const rows: string[][] = [];
  const citations: ArtifactSourceRef[] = [];

  for (const [cue, list] of byHeading.entries()) {
    if (rows.length >= maxRows) break;
    const notes = list
      .slice(0, 2)
      .map((item) => {
        const cleaned = stripBulletPrefix(item.plainText);
        if (!cleaned) return '';
        citations.push(makeCitation(item));
        return `${cleaned}${formatEntryTimestampSuffix(item, ctx.customization.includeTimestamps)}`;
      })
      .filter(Boolean);
    if (notes.length > 0) {
      rows.push([escapeTableCell(cue), escapeTableCell(notes.join('; '))]);
    }
  }

  if (rows.length === 0 && ctx.entries[0]) {
    const first = ctx.entries[0];
    citations.push(makeCitation(first));
    rows.push([escapeTableCell(first.headingContext), escapeTableCell(first.plainText)]);
  }

  return {
    bodyMd: tableToMarkdown({ headers, alignments: ['left', 'left'], rows }),
    citations: dedupeCitations(citations),
  };
}

interface GlossaryEntry {
  readonly term: string;
  readonly definition: string;
  readonly entry: IndexedReportBlock;
}

function addEntryGlossaryTerms(
  entry: IndexedReportBlock,
  terms: Map<string, GlossaryEntry>,
): void {
  for (const pair of extractBoldTermPairs(entry.block.contentMd)) {
    const key = pair.term.toLowerCase();
    if (pair.detail && !terms.has(key)) {
      terms.set(key, { term: pair.term, definition: pair.detail, entry });
    }
  }
  if (entry.block.calloutKind !== 'definition') return;
  const colonIdx = entry.plainText.indexOf(':');
  if (colonIdx <= 1 || colonIdx >= 60) return;
  const term = entry.plainText.slice(0, colonIdx).trim();
  const definition = entry.plainText.slice(colonIdx + 1).trim();
  const key = term.toLowerCase();
  if (term && definition && !terms.has(key)) {
    terms.set(key, { term, definition, entry });
  }
}

function populateHeadingFallbackTerms(
  entries: readonly IndexedReportBlock[],
  terms: Map<string, GlossaryEntry>,
): void {
  for (const entry of entries) {
    if (!isHeadingBlock(entry.block)) continue;
    const term = stripHeadingText(entry.block.contentMd);
    const key = term.toLowerCase();
    if (!term || terms.has(key)) continue;
    const supporting = entries.find(
      (other) => !isHeadingBlock(other.block) && other.headingContext === term,
    );
    if (supporting) {
      terms.set(key, { term, definition: stripBulletPrefix(supporting.plainText), entry: supporting });
    }
  }
}

function buildGlossary(ctx: SectionBuildContext): SectionBuildOutput {
  const isVi = ctx.effectiveLang === 'vi';
  const maxTerms = resolveDepthLimit(ctx.customization.depth, 4, 8, 14);
  const terms = new Map<string, GlossaryEntry>();

  for (const entry of ctx.entries) {
    addEntryGlossaryTerms(entry, terms);
  }
  if (terms.size === 0) {
    populateHeadingFallbackTerms(ctx.entries, terms);
  }

  const sorted = [...terms.values()]
    .sort((a, b) => a.term.localeCompare(b.term))
    .slice(0, maxTerms);

  if (sorted.length === 0) {
    const emptyMsg = isVi
      ? 'Chưa có thuật ngữ định nghĩa riêng biệt trong ghi chú.'
      : 'No standalone glossary definitions were extracted from the notes.';
    return { bodyMd: emptyMsg, citations: [] };
  }

  const citations: ArtifactSourceRef[] = [];
  const lines = sorted.map((item) => {
    citations.push(makeCitation(item.entry));
    const ts = formatEntryTimestampSuffix(item.entry, ctx.customization.includeTimestamps);
    return `- **${item.term}**: ${item.definition}${ts}`;
  });
  return { bodyMd: lines.join('\n'), citations: dedupeCitations(citations) };
}

function buildTimeline(ctx: SectionBuildContext): SectionBuildOutput {
  const maxItems = resolveDepthLimit(ctx.customization.depth, 4, 8, 14);
  const candidates = ctx.entries.filter(
    (e) =>
      isHeadingBlock(e.block) || e.block.type === 'audio_bookmark' || e.block.audioStartMs > 0,
  );
  const source = candidates.length > 0 ? candidates : ctx.entries;
  const lines: string[] = [];
  const citations: ArtifactSourceRef[] = [];
  const seen = new Set<string>();

  for (const entry of source) {
    if (lines.length >= maxItems) break;
    const text = isHeadingBlock(entry.block)
      ? stripHeadingText(entry.block.contentMd)
      : stripBulletPrefix(entry.plainText);
    const key = `${entry.lectureId}|${text.toLowerCase()}`;
    if (!text || seen.has(key)) continue;
    seen.add(key);
    citations.push(makeCitation(entry));
    const tsPrefix =
      ctx.customization.includeTimestamps && entry.hasAudioClock
        ? `[${formatExportTimestampMs(entry.block.audioStartMs)}] `
        : '';
    const sessionTag = ctx.lectures.length > 1 ? `**${entry.lectureTitle}**: ` : '';
    lines.push(`- ${tsPrefix}${sessionTag}${text}`);
  }

  return { bodyMd: lines.join('\n').trim(), citations: dedupeCitations(citations) };
}

function buildExamTraps(ctx: SectionBuildContext): SectionBuildOutput {
  const isVi = ctx.effectiveLang === 'vi';
  const maxItems = resolveDepthLimit(ctx.customization.depth, 3, 6, 10);
  const flagged = ctx.entries.filter(
    (e) =>
      e.block.calloutKind === 'exam_tip' ||
      e.block.calloutKind === 'warning' ||
      containsAnySignal(e.plainText, EXAM_TRAP_SIGNALS),
  );

  const lines: string[] = [];
  const citations: ArtifactSourceRef[] = [];
  const seen = new Set<string>();

  for (const entry of flagged) {
    if (lines.length >= maxItems) break;
    const text = stripBulletPrefix(entry.plainText);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    citations.push(makeCitation(entry));
    const ts = formatEntryTimestampSuffix(entry, ctx.customization.includeTimestamps);
    lines.push(`- ${text}${ts}`);
  }

  if (lines.length === 0) {
    const fallback = isVi
      ? 'Chưa ghi nhận bẫy thi hoặc cảnh báo đặc biệt; hãy rà lại các khái niệm và điều kiện chính ở trên.'
      : 'No explicit warnings or exam pitfalls were flagged; review core definitions and boundary conditions above.';
    return { bodyMd: fallback, citations: [] };
  }
  return { bodyMd: lines.join('\n').trim(), citations: dedupeCitations(citations) };
}

function appendRecommendationFromWarnings(
  ctx: SectionBuildContext,
  lines: string[],
  citations: ArtifactSourceRef[],
  maxItems: number,
): void {
  const isVi = ctx.effectiveLang === 'vi';
  const warnings = ctx.entries.filter(
    (e) => e.block.calloutKind === 'warning' || e.block.calloutKind === 'exam_tip',
  );
  for (const entry of warnings.slice(0, 2)) {
    if (lines.length >= maxItems) break;
    citations.push(makeCitation(entry));
    const ts = formatEntryTimestampSuffix(entry, ctx.customization.includeTimestamps);
    const text = stripBulletPrefix(entry.plainText);
    lines.push(
      isVi ? `- Kiểm tra kỹ điểm lưu ý: ${text}${ts}` : `- Verify critical caveat: ${text}${ts}`,
    );
  }
}

function appendRecommendationFromHeadings(
  ctx: SectionBuildContext,
  lines: string[],
  citations: ArtifactSourceRef[],
  maxItems: number,
): void {
  const isVi = ctx.effectiveLang === 'vi';
  for (const entry of ctx.entries) {
    if (lines.length >= maxItems) break;
    if (!isHeadingBlock(entry.block)) continue;
    const topic = stripHeadingText(entry.block.contentMd);
    if (!topic) continue;
    citations.push(makeCitation(entry));
    lines.push(
      isVi
        ? `- Ôn lại và chuẩn hóa tài liệu cho phần **${topic}**.`
        : `- Consolidate follow-up notes and examples for **${topic}**.`,
    );
  }
}

function buildRecommendations(ctx: SectionBuildContext): SectionBuildOutput {
  const isVi = ctx.effectiveLang === 'vi';
  const maxItems = resolveDepthLimit(ctx.customization.depth, 3, 5, 7);
  const lines: string[] = [];
  const citations: ArtifactSourceRef[] = [];

  const openActions = ctx.actionItems.filter((item) => item.status !== 'done').slice(0, 2);
  for (const item of openActions) {
    const cleanTitle = sanitizeSingleLine(item.title, 160);
    lines.push(
      isVi
        ? `- Ưu tiên hoàn tất đầu việc: **${cleanTitle}**.`
        : `- Prioritize open action item: **${cleanTitle}**.`,
    );
    if (item.sourceRef?.lectureId) citations.push(item.sourceRef);
  }

  appendRecommendationFromWarnings(ctx, lines, citations, maxItems);
  appendRecommendationFromHeadings(ctx, lines, citations, maxItems);

  if (lines.length === 0 && ctx.entries[0]) {
    citations.push(makeCitation(ctx.entries[0]));
    const firstTitle = ctx.lectures[0]?.lectureTitle ?? '';
    lines.push(
      isVi
        ? `- Rà soát lại các ý trọng tâm của "${firstTitle}" và xác nhận bước tiếp theo.`
        : `- Review the main findings from "${firstTitle}" and confirm next steps.`,
    );
  }

  return { bodyMd: lines.join('\n').trim(), citations: dedupeCitations(citations) };
}

function buildSectionBodyByKind(
  kind: ReportSectionKind,
  ctx: SectionBuildContext,
): SectionBuildOutput {
  switch (kind) {
    case 'executive_overview':
      return buildExecutiveOverview(ctx);
    case 'key_concepts':
      return buildKeyConcepts(ctx);
    case 'discussion':
      return buildDiscussion(ctx);
    case 'key_decisions':
      return buildKeyDecisions(ctx);
    case 'action_items':
      return buildActionItems(ctx);
    case 'open_questions':
      return buildOpenQuestions(ctx);
    case 'comparison_matrix':
      return buildComparisonMatrix(ctx);
    case 'cornell_table':
      return buildCornellTable(ctx);
    case 'glossary':
      return buildGlossary(ctx);
    case 'timeline':
      return buildTimeline(ctx);
    case 'exam_traps':
      return buildExamTraps(ctx);
    case 'recommendations':
      return buildRecommendations(ctx);
    case 'custom':
    default:
      return buildExecutiveOverview(ctx);
  }
}

// ---------------------------------------------------------------------------
// Lock-Preserving Merge & Deterministic Document Assembly
// ---------------------------------------------------------------------------

function cloneSection(section: ReportSection): ReportSection {
  return {
    ...section,
    citations: section.citations.map((c) => ({ ...c })),
  };
}

function collectLockedSectionMaps(sections: readonly ReportSection[]): {
  lockedById: Map<string, ReportSection>;
  lockedByKind: Map<ReportSectionKind, ReportSection>;
} {
  const lockedById = new Map<string, ReportSection>();
  const lockedByKind = new Map<ReportSectionKind, ReportSection>();
  for (const section of sections) {
    if (!section.lockedByUser) continue;
    lockedById.set(section.id, section);
    if (!lockedByKind.has(section.kind)) {
      lockedByKind.set(section.kind, section);
    }
  }
  return { lockedById, lockedByKind };
}

/**
 * Preserves every `lockedByUser: true` section from `existingDoc` verbatim
 * (matching by `id` or `kind`), ensuring regeneration never overwrites user edits.
 */
export function mergeLockedReportSections(
  generated: readonly ReportSection[],
  existingDoc?: StudioReportDocument | null,
): ReportSection[] {
  if (!existingDoc || existingDoc.sections.length === 0) {
    return generated.map(cloneSection);
  }
  const { lockedById, lockedByKind } = collectLockedSectionMaps(existingDoc.sections);
  if (lockedById.size === 0) {
    return generated.map(cloneSection);
  }

  const usedLockedIds = new Set<string>();
  const merged: ReportSection[] = generated.map((section) => {
    const matched = lockedById.get(section.id) ?? lockedByKind.get(section.kind);
    if (matched && !usedLockedIds.has(matched.id)) {
      usedLockedIds.add(matched.id);
      return cloneSection(matched);
    }
    return cloneSection(section);
  });

  for (const existing of existingDoc.sections) {
    if (existing.lockedByUser && !usedLockedIds.has(existing.id)) {
      usedLockedIds.add(existing.id);
      merged.push(cloneSection(existing));
    }
  }

  return merged;
}

/**
 * Merges a freshly generated report document with the latest stored/UI document,
 * preserving every `lockedByUser: true` section from `latest` verbatim while
 * maintaining document identity and monotonic timestamps.
 */
export function mergeReportDocWithLatestLocks(
  generated: StudioReportDocument,
  latest: StudioReportDocument | null,
): StudioReportDocument {
  if (!latest) return generated;
  const hasLocked = latest.sections.some((s) => s.lockedByUser);
  const nextId = latest.id || generated.id;
  const nextCreatedAt = latest.createdAt ?? generated.createdAt;
  const nextUpdatedAt = Math.max(generated.updatedAt, latest.updatedAt);

  if (!hasLocked) {
    if (
      nextId === generated.id &&
      nextCreatedAt === generated.createdAt &&
      nextUpdatedAt === generated.updatedAt
    ) {
      return generated;
    }
    return {
      ...generated,
      id: nextId,
      createdAt: nextCreatedAt,
      updatedAt: nextUpdatedAt,
    };
  }

  return {
    ...generated,
    id: nextId,
    sections: mergeLockedReportSections(generated.sections, latest),
    createdAt: nextCreatedAt,
    updatedAt: nextUpdatedAt,
  };
}

/**
 * Merges ONLY the regenerated target `sectionId` from `regenerated` into `latest`,
 * preserving concurrent edits to `latest.title`, `latest.subtitle`, section order,
 * and all other sections. Refuses to overwrite if `sectionId` became locked in `latest`.
 */
export function mergeRegeneratedSectionIntoLatest(
  latest: StudioReportDocument,
  regenerated: StudioReportDocument,
  sectionId: string,
): StudioReportDocument {
  const currentIdx = latest.sections.findIndex((s) => s.id === sectionId);
  if (currentIdx < 0) return latest;
  const currentSection = latest.sections[currentIdx]!;
  if (currentSection.lockedByUser) return latest;

  const nextSection = regenerated.sections.find((s) => s.id === sectionId);
  if (!nextSection) return latest;

  const mergedSection: ReportSection = {
    ...cloneSection(nextSection),
    enabled: currentSection.enabled,
  };
  const sections = latest.sections.map((section, idx) =>
    idx === currentIdx ? mergedSection : cloneSection(section),
  );

  return {
    ...latest,
    sections,
    updatedAt: Math.max(latest.updatedAt, regenerated.updatedAt),
  };
}

function buildReportTitle(
  scopeTitle: string,
  templateId: ReportTemplateId,
  effectiveLang: NoteLanguage,
): string {
  const preset = REPORT_TEMPLATE_PRESETS[templateId] ?? REPORT_TEMPLATE_PRESETS.executive_summary;
  const suffix = effectiveLang === 'vi' ? preset.titleSuffixVi : preset.titleSuffixEn;
  const cleanScope = sanitizeSingleLine(scopeTitle, 120);
  return cleanScope ? `${cleanScope} - ${suffix}` : suffix;
}

function makeSectionId(kind: ReportSectionKind, index: number): string {
  return `repsec_${kind}_${index + 1}`;
}

export function buildDeterministicReport(
  params: BuildDeterministicReportParams,
): StudioReportDocument | null {
  const entries = indexLectures(params.lectures);
  if (entries.length === 0) return null;

  const templateId: ReportTemplateId = isReportTemplateId(params.templateId)
    ? params.templateId
    : 'executive_summary';
  const customization = normalizeReportCustomization(params.customization, templateId);
  const effectiveLang = detectEffectiveLanguage(customization.language, entries);
  const nowMs = params.nowMs ?? Date.now();
  const scopeTitle =
    params.scopeTitle?.trim() || params.lectures[0]?.lectureTitle || 'Report';

  const ctx: SectionBuildContext = {
    lectures: params.lectures,
    entries,
    customization,
    effectiveLang,
    actionItems: params.actionItems ?? [],
  };

  const generatedSections: ReportSection[] = customization.enabledSections.map((kind, idx) => {
    const built = buildSectionBodyByKind(kind, ctx);
    return {
      id: makeSectionId(kind, idx),
      kind,
      heading: getDefaultSectionHeading(kind, effectiveLang),
      bodyMd: built.bodyMd,
      enabled: true,
      lockedByUser: false,
      citations: built.citations,
    };
  });

  const sections = mergeLockedReportSections(generatedSections, params.existingDoc);
  const docId =
    params.existingDoc?.id ||
    `rep_${params.scope.scopeKind}_${hashString(`${params.scope.scopeId}|${templateId}|${nowMs}`)}`;

  return {
    id: docId,
    schemaVersion: 1,
    scopeKind: params.scope.scopeKind,
    scopeId: params.scope.scopeId,
    templateId,
    title: buildReportTitle(scopeTitle, templateId, effectiveLang),
    subtitle: customization.focusInstruction || undefined,
    customization,
    sections,
    createdAt: params.existingDoc?.createdAt ?? nowMs,
    updatedAt: nowMs,
    sourceSignature: params.sourceSignature ?? 'sig_local',
  };
}

export function buildDeterministicSingleSection(
  params: BuildSingleSectionParams,
): ReportSection | null {
  const entries = indexLectures(params.lectures);
  if (entries.length === 0) return null;

  const effectiveLang = detectEffectiveLanguage(params.customization.language, entries);
  const built = buildSectionBodyByKind(params.section.kind, {
    lectures: params.lectures,
    entries,
    customization: params.customization,
    effectiveLang,
    actionItems: params.actionItems ?? [],
  });

  return {
    ...params.section,
    bodyMd: built.bodyMd,
    citations: built.citations,
    lockedByUser: false,
  };
}

// ---------------------------------------------------------------------------
// Strict Linear AI JSON Parsing
// ---------------------------------------------------------------------------

function matchesAsciiTagAt(text: string, index: number, lowerTag: string): boolean {
  if (index + lowerTag.length > text.length) return false;
  for (let j = 0; j < lowerTag.length; j += 1) {
    let code = text.charCodeAt(index + j);
    if (code >= 65 && code <= 90) code += 32;
    if (code !== lowerTag.charCodeAt(j)) return false;
  }
  return true;
}

function findAsciiTagIndex(text: string, lowerTag: string, fromIndex: number): number {
  let pos = text.indexOf('<', fromIndex);
  while (pos >= 0 && pos + lowerTag.length <= text.length) {
    if (matchesAsciiTagAt(text, pos, lowerTag)) return pos;
    pos = text.indexOf('<', pos + 1);
  }
  return -1;
}

function stripThinkBlocksLinear(raw: string): string {
  let result = '';
  let cursor = 0;
  while (cursor < raw.length) {
    const open = findAsciiTagIndex(raw, '<think>', cursor);
    if (open < 0) {
      result += raw.slice(cursor);
      break;
    }
    result += raw.slice(cursor, open);
    const close = findAsciiTagIndex(raw, '</think>', open + 7);
    if (close < 0) break;
    cursor = close + 8;
  }
  return result;
}

function advanceJsonStringEnd(text: string, openQuoteIndex: number): number {
  let escaped = false;
  for (let i = openQuoteIndex + 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '"') {
      return i;
    }
  }
  return text.length;
}

/**
 * Extracts the first top-level balanced `{ ... }` JSON object in strict O(n) linear time.
 */
export function extractBalancedJsonObject(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_AI_JSON_CHARS) return null;
  const cleaned = stripThinkBlocksLinear(raw);
  const start = cleaned.indexOf('{');
  if (start < 0) return null;

  let depth = 0;
  let i = start;
  while (i < cleaned.length) {
    const ch = cleaned[i]!;
    if (ch === '"') {
      i = advanceJsonStringEnd(cleaned, i) + 1;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return cleaned.slice(start, i + 1);
    }
    i += 1;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseClockSegment(part: string, maxDigits: number): number | null {
  if (part.length === 0 || part.length > maxDigits) return null;
  for (let i = 0; i < part.length; i += 1) {
    const ch = part[i]!;
    if (ch < '0' || ch > '9') return null;
  }
  return Number.parseInt(part, 10);
}

function parseClockMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (trimmed.length === 0 || trimmed.length > 12) return null;
  const parts = trimmed.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;

  const first = parseClockSegment(parts[0]!, 3);
  const second = parseClockSegment(parts[1]!, 2);
  if (first === null || second === null || second >= 60) return null;
  if (parts.length === 2) {
    return (first * 60 + second) * 1000;
  }
  const third = parseClockSegment(parts[2]!, 2);
  if (third === null || third >= 60) return null;
  return (first * 3600 + second * 60 + third) * 1000;
}

function findMatchedLecture(
  rawRef: unknown,
  lectures: readonly ReportLectureInput[],
): ReportLectureInput | undefined {
  const refKey = typeof rawRef === 'string' ? rawRef.trim().toUpperCase() : '';
  if (!refKey) {
    return lectures.length === 1 ? lectures[0] : undefined;
  }
  return lectures.find(
    (lec, idx) => (lec.refId ?? `L${idx + 1}`).toUpperCase() === refKey || lec.lectureId === rawRef,
  );
}

function findNearestBlockId(blocks: readonly ReportBlockInput[], targetMs: number): string | null {
  let bestId: string | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const block of blocks) {
    if (!isSubstantiveBlock(block)) continue;
    const delta = Math.abs(block.audioStartMs - targetMs);
    if (delta < bestDelta) {
      bestDelta = delta;
      bestId = block.id;
    }
  }
  return bestId;
}

function resolveAiCitation(
  rawCitation: unknown,
  lectures: readonly ReportLectureInput[],
): ArtifactSourceRef | null {
  const rec = asRecord(rawCitation);
  if (!rec) return null;
  const matchedLecture = findMatchedLecture(rec.lectureRef, lectures);
  if (!matchedLecture) return null;

  const hasAudio =
    (matchedLecture.durationMs ?? 0) > 0 ||
    matchedLecture.publicBlocks.some((b) => b.audioStartMs > 0);
  const parsedMs = hasAudio ? parseClockMs(rec.timestamp) : null;
  if (parsedMs === null) {
    return {
      lectureId: matchedLecture.lectureId,
      lectureTitle: matchedLecture.lectureTitle,
      blockId: null,
      audioStartMs: null,
    };
  }

  const hasDuration = Boolean(matchedLecture.durationMs && matchedLecture.durationMs > 0);
  const clampedMs = hasDuration ? Math.min(parsedMs, matchedLecture.durationMs!) : parsedMs;

  return {
    lectureId: matchedLecture.lectureId,
    lectureTitle: matchedLecture.lectureTitle,
    blockId: findNearestBlockId(matchedLecture.publicBlocks, clampedMs),
    audioStartMs: clampedMs,
  };
}

function resolveAiCitationsList(
  rawCitations: unknown,
  lectures: readonly ReportLectureInput[],
): ArtifactSourceRef[] {
  if (!Array.isArray(rawCitations)) return [];
  const out: ArtifactSourceRef[] = [];
  const scanLimit = Math.min(rawCitations.length, MAX_SCAN_CITATIONS);
  for (let i = 0; i < scanLimit; i += 1) {
    const resolved = resolveAiCitation(rawCitations[i], lectures);
    if (resolved) out.push(resolved);
  }
  return dedupeCitations(out);
}

function parseAiSectionsList(
  rawSections: readonly unknown[],
  lectures: readonly ReportLectureInput[],
  effectiveLang: NoteLanguage,
): { sections: ReportSection[]; seenKinds: Set<ReportSectionKind> } {
  const sections: ReportSection[] = [];
  const seenKinds = new Set<ReportSectionKind>();
  const scanLimit = Math.min(rawSections.length, MAX_SCAN_ITEMS);

  for (let i = 0; i < scanLimit && sections.length < MAX_REPORT_SECTIONS; i += 1) {
    const rawSec = asRecord(rawSections[i]);
    if (!rawSec) continue;
    const bodyMd = sanitizeMultilineBody(rawSec.bodyMd);
    if (!bodyMd) continue;
    const kind: ReportSectionKind = isReportSectionKind(rawSec.kind) ? rawSec.kind : 'custom';
    const heading =
      sanitizeSingleLine(rawSec.heading, 140) || getDefaultSectionHeading(kind, effectiveLang);
    seenKinds.add(kind);
    sections.push({
      id: makeSectionId(kind, sections.length),
      kind,
      heading,
      bodyMd,
      enabled: true,
      lockedByUser: false,
      citations: resolveAiCitationsList(rawSec.citations, lectures),
    });
  }
  return { sections, seenKinds };
}

function appendMissingEnabledSections(
  sections: ReportSection[],
  seenKinds: ReadonlySet<ReportSectionKind>,
  ctx: SectionBuildContext,
): void {
  if (ctx.entries.length === 0) return;
  for (const kind of ctx.customization.enabledSections) {
    if (sections.length >= MAX_REPORT_SECTIONS) break;
    if (seenKinds.has(kind)) continue;
    const built = buildSectionBodyByKind(kind, ctx);
    sections.push({
      id: makeSectionId(kind, sections.length),
      kind,
      heading: getDefaultSectionHeading(kind, ctx.effectiveLang),
      bodyMd: built.bodyMd,
      enabled: true,
      lockedByUser: false,
      citations: built.citations,
    });
  }
}

export function parseAiReportJson(
  rawText: string,
  lectures: readonly ReportLectureInput[],
  scope: StudioScopeRef,
  options: ParseAiReportOptions,
): StudioReportDocument | null {
  const jsonText = extractBalancedJsonObject(rawText);
  if (!jsonText) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }

  const root = asRecord(parsed);
  if (!root || !Array.isArray(root.sections)) return null;

  const templateId: ReportTemplateId = isReportTemplateId(options.templateId)
    ? options.templateId
    : 'executive_summary';
  const customization = normalizeReportCustomization(options.customization, templateId);
  const entries = indexLectures(lectures);
  const effectiveLang = detectEffectiveLanguage(customization.language, entries);
  const nowMs = options.nowMs ?? Date.now();

  const { sections: parsedSections, seenKinds } = parseAiSectionsList(
    root.sections,
    lectures,
    effectiveLang,
  );
  if (parsedSections.length === 0) return null;

  appendMissingEnabledSections(parsedSections, seenKinds, {
    lectures,
    entries,
    customization,
    effectiveLang,
    actionItems: options.actionItems ?? [],
  });

  const mergedSections = mergeLockedReportSections(parsedSections, options.existingDoc);
  const fallbackTitle = buildReportTitle(
    options.scopeTitle ?? lectures[0]?.lectureTitle ?? 'Report',
    templateId,
    effectiveLang,
  );
  const title = sanitizeSingleLine(root.title, 160) || fallbackTitle;
  const subtitle = sanitizeSingleLine(root.subtitle, 240) || undefined;
  const docId =
    options.existingDoc?.id ||
    `rep_${scope.scopeKind}_${hashString(`${scope.scopeId}|${templateId}|${nowMs}`)}`;

  return {
    id: docId,
    schemaVersion: 1,
    scopeKind: scope.scopeKind,
    scopeId: scope.scopeId,
    templateId,
    title,
    ...(subtitle ? { subtitle } : {}),
    customization,
    sections: mergedSections,
    createdAt: options.existingDoc?.createdAt ?? nowMs,
    updatedAt: nowMs,
    sourceSignature: options.sourceSignature ?? 'sig_ai',
  };
}

export function parseAiSingleSectionJson(
  rawText: string,
  lectures: readonly ReportLectureInput[],
  currentSection: ReportSection,
): ReportSection | null {
  const jsonText = extractBalancedJsonObject(rawText);
  if (!jsonText) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }

  const root = asRecord(parsed);
  if (!root) return null;
  const bodyMd = sanitizeMultilineBody(root.bodyMd);
  if (!bodyMd) return null;

  const heading = sanitizeSingleLine(root.heading, 140) || currentSection.heading;
  const citations = Array.isArray(root.citations)
    ? resolveAiCitationsList(root.citations, lectures)
    : currentSection.citations.map((c) => ({ ...c }));

  return {
    ...currentSection,
    heading,
    bodyMd,
    citations,
    lockedByUser: false,
  };
}

// ---------------------------------------------------------------------------
// Linear Markdown Block Parser (Shared by UI & HTML/Word Exporters)
// ---------------------------------------------------------------------------

interface TableScanState {
  failedTableRunUntil: number;
}

function isGfmDelimiterCell(rawCell: string): boolean {
  const cell = rawCell.trim();
  let start = 0;
  let end = cell.length;
  if (start < end && cell[start] === ':') start += 1;
  if (end > start && cell[end - 1] === ':') end -= 1;
  if (end - start < 3) return false;
  for (let i = start; i < end; i += 1) {
    if (cell[i] !== '-') return false;
  }
  return true;
}

function isValidTableHeaderPair(headerLine: string, delimiterLine: string): boolean {
  if (!headerLine.includes('|') || !delimiterLine.includes('|') || !delimiterLine.includes('---')) {
    return false;
  }
  const delimCells = splitTableRow(delimiterLine);
  if (delimCells.length < 2) return false;
  for (const cell of delimCells) {
    if (!isGfmDelimiterCell(cell)) return false;
  }
  const headerCells = splitTableRow(headerLine);
  return headerCells.length === delimCells.length && headerCells.some((cell) => cell.length > 0);
}

function tryConsumeTableLines(
  lines: readonly string[],
  startIdx: number,
  scanState: TableScanState,
): { table: ParsedMarkdownTable; nextIdx: number } | null {
  if (startIdx < scanState.failedTableRunUntil || startIdx + 2 >= lines.length) return null;
  if (!isValidTableHeaderPair(lines[startIdx]!, lines[startIdx + 1]!)) return null;

  let endIdx = startIdx + 2;
  while (endIdx < lines.length && lines[endIdx]!.trim().length > 0 && lines[endIdx]!.includes('|')) {
    endIdx += 1;
  }
  if (endIdx <= startIdx + 2) return null;

  const parsed = parseMarkdownTable(lines.slice(startIdx, endIdx).join('\n'));
  if (!parsed) {
    scanState.failedTableRunUntil = Math.max(scanState.failedTableRunUntil, endIdx);
    return null;
  }
  return { table: parsed, nextIdx: endIdx };
}

function consumeListLines(
  lines: readonly string[],
  startIdx: number,
  parser: (line: string) => string | null,
): { items: string[]; nextIdx: number } {
  const items: string[] = [];
  let idx = startIdx;
  while (idx < lines.length) {
    const item = parser(lines[idx]!);
    if (!item) break;
    items.push(item);
    idx += 1;
  }
  return { items, nextIdx: idx };
}

function isBlockBoundaryLine(
  lines: readonly string[],
  idx: number,
  scanState: TableScanState,
): boolean {
  const line = lines[idx]!;
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('### ') || trimmed.startsWith('## ')) return true;
  if (parseBulletLine(line) !== null || parseNumberedLine(line) !== null) return true;
  return tryConsumeTableLines(lines, idx, scanState) !== null;
}

function consumeParagraphLines(
  lines: readonly string[],
  startIdx: number,
  scanState: TableScanState,
): { text: string; nextIdx: number } {
  const paraLines: string[] = [];
  let idx = startIdx;
  while (idx < lines.length && !isBlockBoundaryLine(lines, idx, scanState)) {
    paraLines.push(lines[idx]!.trim());
    idx += 1;
  }
  return { text: paraLines.join(' '), nextIdx: idx };
}

function consumeNextMarkdownBlock(
  lines: readonly string[],
  startIdx: number,
  scanState: TableScanState,
): { block: ReportRenderedBlock | null; nextIdx: number } {
  const line = lines[startIdx]!;
  const trimmed = line.trim();
  if (!trimmed) return { block: null, nextIdx: startIdx + 1 };

  const tableHit = tryConsumeTableLines(lines, startIdx, scanState);
  if (tableHit) return { block: { kind: 'table', table: tableHit.table }, nextIdx: tableHit.nextIdx };

  if (trimmed.startsWith('### ') || trimmed.startsWith('## ')) {
    return {
      block: { kind: 'subheading', text: trimmed.replace(LEADING_HASH_RE, '').trim() },
      nextIdx: startIdx + 1,
    };
  }
  if (parseBulletLine(line) !== null) {
    const list = consumeListLines(lines, startIdx, parseBulletLine);
    return { block: { kind: 'bullet_list', items: list.items }, nextIdx: list.nextIdx };
  }
  if (parseNumberedLine(line) !== null) {
    const list = consumeListLines(lines, startIdx, parseNumberedLine);
    return { block: { kind: 'numbered_list', items: list.items }, nextIdx: list.nextIdx };
  }

  const para = consumeParagraphLines(lines, startIdx, scanState);
  const nextIdx = para.nextIdx > startIdx ? para.nextIdx : startIdx + 1;
  return { block: para.text ? { kind: 'paragraph', text: para.text } : null, nextIdx };
}

export function parseReportMarkdownBlocks(bodyMd: string): ReportRenderedBlock[] {
  const lines = bodyMd.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReportRenderedBlock[] = [];
  const scanState: TableScanState = { failedTableRunUntil: 0 };
  let i = 0;

  while (i < lines.length) {
    const step = consumeNextMarkdownBlock(lines, i, scanState);
    if (step.block) blocks.push(step.block);
    i = step.nextIdx;
  }

  return blocks;
}

// ---------------------------------------------------------------------------
// Security-Hardened Exporters (Markdown, Printable HTML, Word .doc, Download)
// ---------------------------------------------------------------------------

function formatCitationLabels(doc: StudioReportDocument, section: ReportSection): string[] {
  if (!doc.customization.includeTimestamps || section.citations.length === 0) return [];
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const ref of section.citations) {
    if (typeof ref.audioStartMs !== 'number') continue;
    const ts = `[${formatExportTimestampMs(ref.audioStartMs)}]`;
    const label = ref.lectureTitle ? `${ref.lectureTitle} ${ts}` : ts;
    if (seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

export function formatReportMarkdown(doc: StudioReportDocument): string {
  const lines: string[] = [`# ${doc.title}`];
  if (doc.subtitle?.trim()) {
    lines.push('', `_${doc.subtitle.trim()}_`);
  }

  for (const section of doc.sections) {
    if (!section.enabled) continue;
    lines.push('', `## ${section.heading}`, '');
    const body = section.bodyMd.trim();
    if (body) lines.push(body);
    const citationLabels = formatCitationLabels(doc, section);
    if (citationLabels.length > 0) {
      lines.push('', `> ${citationLabels.join(' · ')}`);
    }
  }

  return `${lines.join('\n').trim()}\n`;
}

function escapeHtml(raw: string | null | undefined): string {
  return String(raw ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function tryConsumeInlineHtmlToken(
  escaped: string,
  index: number,
): { html: string; nextIndex: number } | null {
  const ch = escaped[index];
  if (ch === '`') {
    const close = escaped.indexOf('`', index + 1);
    if (close > index + 1) {
      return { html: `<code>${escaped.slice(index + 1, close)}</code>`, nextIndex: close + 1 };
    }
  }
  if (ch === '*' && escaped[index + 1] === '*') {
    const close = escaped.indexOf('**', index + 2);
    if (close > index + 2) {
      return { html: `<strong>${escaped.slice(index + 2, close)}</strong>`, nextIndex: close + 2 };
    }
  }
  if (ch === '*' && escaped[index + 1] !== '*') {
    const close = escaped.indexOf('*', index + 1);
    if (close > index + 1) {
      return { html: `<em>${escaped.slice(index + 1, close)}</em>`, nextIndex: close + 1 };
    }
  }
  return null;
}

/**
 * Formats already-HTML-escaped inline text into safe `<code>`, `<strong>`, and `<em>`
 * tags using a strict O(n) single-pass scanner. Raw HTML is escaped FIRST, so XSS is impossible.
 */
function formatSafeInlineHtml(raw: string): string {
  const escaped = escapeHtml(raw);
  let out = '';
  let i = 0;

  while (i < escaped.length) {
    const token = tryConsumeInlineHtmlToken(escaped, i);
    if (token) {
      out += token.html;
      i = token.nextIndex;
    } else {
      out += escaped[i]!;
      i += 1;
    }
  }

  return out;
}

function renderTableHtml(table: ParsedMarkdownTable): string {
  const thCells = table.headers
    .map((header, idx) => {
      const align = table.alignments[idx] ?? 'left';
      return `<th style="text-align:${align};">${formatSafeInlineHtml(header)}</th>`;
    })
    .join('');

  const bodyRows = table.rows
    .map((row) => {
      const tds = table.headers
        .map((_h, idx) => {
          const align = table.alignments[idx] ?? 'left';
          return `<td style="text-align:${align};">${formatSafeInlineHtml(row[idx] ?? '')}</td>`;
        })
        .join('');
      return `<tr>${tds}</tr>`;
    })
    .join('');

  return `<table class="report-table"><thead><tr>${thCells}</tr></thead><tbody>${bodyRows}</tbody></table>`;
}

function renderSingleBodyBlockHtml(block: ReportRenderedBlock): string {
  switch (block.kind) {
    case 'subheading':
      return `<h3 class="report-subhead">${formatSafeInlineHtml(block.text)}</h3>`;
    case 'paragraph':
      return `<p class="report-para">${formatSafeInlineHtml(block.text)}</p>`;
    case 'bullet_list': {
      const lis = block.items.map((item) => `<li>${formatSafeInlineHtml(item)}</li>`).join('');
      return `<ul class="report-list">${lis}</ul>`;
    }
    case 'numbered_list': {
      const lis = block.items.map((item) => `<li>${formatSafeInlineHtml(item)}</li>`).join('');
      return `<ol class="report-list">${lis}</ol>`;
    }
    case 'table':
      return renderTableHtml(block.table);
  }
}

function renderSectionBodyHtml(bodyMd: string): string {
  return parseReportMarkdownBlocks(bodyMd).map(renderSingleBodyBlockHtml).join('\n');
}

function buildEscapedReportHtml(doc: StudioReportDocument, wordCompatible: boolean): string {
  const safeTitle = escapeHtml(doc.title || 'Report');
  const safeSubtitle = doc.subtitle?.trim() ? escapeHtml(doc.subtitle.trim()) : '';
  const langAttr = doc.customization.language === 'vi' ? 'vi' : 'en';

  const sectionParts: string[] = [];
  for (const section of doc.sections) {
    if (!section.enabled) continue;
    const safeHeading = escapeHtml(section.heading);
    const bodyHtml = renderSectionBodyHtml(section.bodyMd);
    const citationLabels = formatCitationLabels(doc, section);
    const citationsHtml =
      citationLabels.length > 0
        ? `<div class="report-citations">${citationLabels.map((c) => `<span class="ts-pill">${escapeHtml(c)}</span>`).join(' ')}</div>`
        : '';
    sectionParts.push(
      `<section class="report-section"><h2>${safeHeading}</h2>${bodyHtml}${citationsHtml}</section>`,
    );
  }

  const htmlOpen = wordCompatible
    ? `<html lang="${langAttr}" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word">`
    : `<html lang="${langAttr}">`;

  const styles = [
    '@page{margin:18mm 16mm;}',
    'body{font-family:"IBM Plex Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#0f172a;background:#ffffff;max-width:760px;margin:0 auto;padding:36px 28px;line-height:1.65;font-size:14px;}',
    '.report-header{border-bottom:1px solid #e2e8f0;padding-bottom:16px;margin-bottom:24px;}',
    '.report-title{font-size:28px;font-weight:600;letter-spacing:-0.025em;margin:0 0 6px;color:#0f172a;}',
    '.report-subtitle{font-size:15px;color:#475569;margin:0;}',
    '.report-section{margin:0 0 24px;break-inside:avoid;}',
    '.report-section h2{font-size:18px;font-weight:600;letter-spacing:-0.015em;margin:0 0 10px;color:#0f172a;border-bottom:1px solid #f1f5f9;padding-bottom:4px;}',
    '.report-subhead{font-size:14.5px;font-weight:600;margin:14px 0 6px;color:#1e293b;}',
    '.report-para{margin:0 0 10px;}',
    '.report-list{margin:0 0 12px;padding-left:22px;}',
    '.report-list li{margin:0 0 4px;}',
    '.report-table{width:100%;border-collapse:collapse;margin:12px 0 14px;font-size:13px;}',
    '.report-table th,.report-table td{border:1px solid #cbd5e1;padding:7px 10px;vertical-align:top;}',
    '.report-table th{background:#f8fafc;font-weight:600;color:#0f172a;}',
    'code{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:12.5px;background:#f1f5f9;padding:1px 5px;border-radius:4px;}',
    '.report-citations{margin-top:8px;display:flex;flex-wrap:wrap;gap:6px;}',
    '.ts-pill{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:11px;color:#475569;background:#f1f5f9;border-radius:4px;padding:2px 6px;}',
    '@media print{body{padding:0;max-width:none;}}',
  ].join('');

  return [
    '<!DOCTYPE html>',
    htmlOpen,
    '<head>',
    '<meta charset="UTF-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP_CONTENT}" />`,
    `<title>${safeTitle}</title>`,
    `<style>${styles}</style>`,
    '</head>',
    '<body>',
    '<header class="report-header">',
    `<h1 class="report-title">${safeTitle}</h1>`,
    safeSubtitle ? `<p class="report-subtitle">${safeSubtitle}</p>` : '',
    '</header>',
    sectionParts.join('\n'),
    '</body>',
    '</html>',
  ]
    .filter(Boolean)
    .join('\n');
}

export function formatReportPrintableHtml(doc: StudioReportDocument): string {
  return buildEscapedReportHtml(doc, false);
}

export function formatReportWordHtml(doc: StudioReportDocument): string {
  return buildEscapedReportHtml(doc, true);
}

export function downloadReportFile(
  doc: StudioReportDocument,
  format: 'md' | 'doc',
): { ok: boolean; filename: string } {
  const filename = toSafeExportFilename(doc.title, format);
  const content = format === 'md' ? formatReportMarkdown(doc) : formatReportWordHtml(doc);
  const mimeType =
    format === 'md' ? 'text/markdown;charset=utf-8' : 'application/msword;charset=utf-8';
  return downloadBlobFile(content, mimeType, filename);
}
