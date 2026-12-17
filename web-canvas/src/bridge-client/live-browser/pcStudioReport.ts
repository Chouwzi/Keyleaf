import { getNoteLanguageOption, normalizeNoteLanguage, type NoteLanguage } from '../../shared/noteLanguage';
import type {
  ReportCustomization,
  ReportSection,
  ReportTemplateId,
  StudioActionItem,
  StudioReportDocument,
  StudioScopeKind,
} from '../../shared/studioArtifactTypes';
import {
  buildDeterministicReport,
  buildDeterministicSingleSection,
  normalizeReportCustomization,
  parseAiReportJson,
  parseAiSingleSectionJson,
  REPORT_TEMPLATE_PRESETS,
  type ReportLectureInput,
} from '../../shared/studioReportEngine';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type {
  StudioReportGenerateResult,
  StudioReportSectionRegenResult,
} from '../studioArtifactBridge';
import type { PcAiClientLike } from './pcAiPipeline';
import type { CourseQaStoreReader, PublicBlocksFilter } from './pcCourseQa';
import type { TutorChatMessage } from './pcTutorChat';
import {
  buildPrefixedStudioLectureId,
  buildStudioSourceContext,
  extractPrivacyInfo,
  requestStudioStructuredJson,
  type StudioSourceContext,
} from './studioSourceContext';

/**
 * Report Studio generation behind the single fail-closed privacy boundary
 * (`buildStudioSourceContext` -> `filterPrivateNotesForExport`). Hosted Cloud mode
 * routes through `HostedSynthesisBridge` with an `ENTITY_ID_REGEX`-valid synthetic
 * lecture id (`studio_rep_...`); BYOK always hydrates secrets first and never sends
 * `max_tokens`. Every AI path degrades cleanly to the deterministic report engine.
 */

export function buildHostedReportLectureId(scopeKind: StudioScopeKind, scopeId: string): string {
  return buildPrefixedStudioLectureId('studio_rep_', `${scopeKind}_${scopeId}`);
}

function buildLanguageInstruction(language?: NoteLanguage): string {
  const normalized = normalizeNoteLanguage(language);
  if (normalized === 'auto') {
    return 'Write all headings and section content in the primary language of the notes (natural Vietnamese with full diacritics, or English), preserving technical terms.';
  }
  const opt = getNoteLanguageOption(normalized);
  return `Write all headings and section content in ${opt.englishName}, preserving original technical terms and proper names.`;
}

function describeTone(tone: ReportCustomization['tone']): string {
  switch (tone) {
    case 'formal':
      return 'TONE: Formal editorial prose suitable for stakeholder briefs or academic submission.';
    case 'concise':
      return 'TONE: Crisp, executive, high-signal bullets with minimal filler.';
    case 'action_oriented':
      return 'TONE: Action-oriented, emphasizing decisions, owners, deadlines, and concrete next steps.';
    case 'neutral':
    default:
      return 'TONE: Clear, balanced, well-structured study and reference prose.';
  }
}

function describeDepth(depth: ReportCustomization['depth']): string {
  switch (depth) {
    case 'brief':
      return 'DEPTH: Brief (2-4 sharp points per section; synthesize tightly).';
    case 'comprehensive':
      return 'DEPTH: Comprehensive (thorough coverage of concepts, edge cases, formulas, and supporting evidence).';
    case 'standard':
    default:
      return 'DEPTH: Standard (balanced synthesis with key details and examples).';
  }
}

function toReportLectureInputs(context: StudioSourceContext): ReportLectureInput[] {
  return context.lectures.map((entry) => ({
    refId: entry.refId,
    lectureId: entry.lecture.id,
    lectureTitle: entry.lecture.title,
    durationMs: entry.lecture.durationMs,
    publicBlocks: entry.publicBlocks,
  }));
}

function formatActionItemsHint(actionItems?: readonly StudioActionItem[]): string {
  if (!actionItems || actionItems.length === 0) return '';
  const lines = actionItems.slice(0, 20).map((item) => {
    const owner = item.assignee ? ` | owner: ${item.assignee}` : '';
    const due = item.dueDate || item.dueIsoDate ? ` | due: ${item.dueDate || item.dueIsoDate}` : '';
    return `- [${item.status}] ${item.title}${owner}${due}`;
  });
  return `\nTRACKED ACTION ITEMS (ground action_items section in these):\n${lines.join('\n')}`;
}

export function buildReportMessages(
  context: StudioSourceContext,
  templateId: ReportTemplateId,
  customization: ReportCustomization,
  existingDoc?: StudioReportDocument | null,
  actionItems?: readonly StudioActionItem[],
): TutorChatMessage[] {
  const normalized = normalizeReportCustomization(customization, templateId);
  const preset = REPORT_TEMPLATE_PRESETS[templateId] ?? REPORT_TEMPLATE_PRESETS.executive_summary;
  const lockedKinds = (existingDoc?.sections ?? [])
    .filter((s) => s.lockedByUser)
    .map((s) => `${s.kind} ("${s.heading}")`);

  const timestampRule = normalized.includeTimestamps
    ? 'Include [mm:ss] inline citations and populate "citations" with {"lectureRef":"L1","timestamp":"mm:ss"} whenever timestamps appear in the notes.'
    : 'Do NOT write [mm:ss] timestamps inside bodyMd; still populate "citations" with {"lectureRef":"L1","timestamp":null}.';

  const system = [
    'You are Keyleaf Post-Session Report Studio editor.',
    `TEMPLATE: ${preset.titleSuffixEn} (${templateId}).`,
    describeTone(normalized.tone),
    describeDepth(normalized.depth),
    buildLanguageInstruction(normalized.language),
    `REQUIRED SECTIONS (in order): ${normalized.enabledSections.join(', ')}.`,
    normalized.focusInstruction ? `USER FOCUS INSTRUCTION: ${normalized.focusInstruction}` : '',
    lockedKinds.length > 0
      ? `LOCKED USER SECTIONS (keep consistent context; locked sections will be preserved verbatim): ${lockedKinds.join(', ')}.`
      : '',
    'GROUNDING & FORMAT RULES:',
    '1. Use ONLY facts present in the PUBLIC NOTES and TRACKED ACTION ITEMS below. Never invent numbers, names, dates, or decisions.',
    '2. For "cornell_table", write a 2-column GFM Markdown table ("| Cue / Concept | Notes & Evidence |").',
    '3. For "comparison_matrix", write a clean GFM Markdown comparison table.',
    '4. For "action_items", use Markdown checklist bullets ("- [ ] ...") with real owners/deadlines only when stated.',
    '5. Keep inline math as $...$ and bold key terms with **...**. Do not emit raw HTML.',
    `6. ${timestampRule}`,
    '7. Output ONLY one valid JSON object with exact shape:',
    '{"title":"string","subtitle":"string|null","sections":[{"kind":"section_kind","heading":"string","bodyMd":"string","citations":[{"lectureRef":"L1","timestamp":"mm:ss|null"}]}]}',
    '',
    context.canonicalContextPrefix,
  ]
    .filter(Boolean)
    .join('\n');

  const actionHint = formatActionItemsHint(actionItems);
  const user = `Generate the "${preset.titleSuffixEn}" report for "${context.scopeTitle}". Return strict JSON only.${actionHint}`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

export function buildReportSectionMessages(
  context: StudioSourceContext,
  doc: StudioReportDocument,
  section: ReportSection,
  instruction?: string,
): TutorChatMessage[] {
  const normalized = normalizeReportCustomization(doc.customization, doc.templateId);
  const siblingSummary = doc.sections
    .filter((s) => s.id !== section.id && s.enabled)
    .slice(0, 8)
    .map((s) => `- ${s.kind}: ${s.heading}`)
    .join('\n');

  const timestampRule = normalized.includeTimestamps
    ? 'Include [mm:ss] inline citations and populate "citations" with {"lectureRef":"L1","timestamp":"mm:ss"} where available.'
    : 'Omit [mm:ss] timestamps from bodyMd; populate "citations" with {"lectureRef":"L1","timestamp":null}.';

  const system = [
    'You are Keyleaf Post-Session Report Studio editor, regenerating ONE single section of an existing report.',
    describeTone(normalized.tone),
    describeDepth(normalized.depth),
    buildLanguageInstruction(normalized.language),
    'RULES:',
    '1. Ground every statement strictly in the PUBLIC NOTES below. Never invent facts.',
    '2. Keep inline math as $...$ and bold key terms with **...**. Do not emit raw HTML.',
    `3. ${timestampRule}`,
    '4. Output ONLY one valid JSON object with exact shape:',
    '{"heading":"string","bodyMd":"string","citations":[{"lectureRef":"L1","timestamp":"mm:ss|null"}]}',
    '',
    context.canonicalContextPrefix,
  ].join('\n');

  const userParts = [
    `Report title: "${doc.title}" (template: ${doc.templateId})`,
    `Target section kind: ${section.kind}`,
    `Current heading: "${section.heading}"`,
    siblingSummary ? `Other sections in report:\n${siblingSummary}` : '',
    instruction?.trim() ? `Specific revision instruction: ${instruction.trim()}` : '',
    'Regenerate ONLY this target section cleanly. Return strict JSON only.',
  ].filter(Boolean);

  return [
    { role: 'system', content: system },
    { role: 'user', content: userParts.join('\n') },
  ];
}

export interface ReportGenerationRunParams {
  store: CourseQaStoreReader;
  scopeKind: StudioScopeKind;
  scopeId: string;
  templateId: ReportTemplateId;
  customization: ReportCustomization;
  existingDoc?: StudioReportDocument | null;
  actionItems?: readonly StudioActionItem[];
  aiClient?: PcAiClientLike;
  hostedBridge?: HostedSynthesisBridge | null;
  isHostedActive?: boolean;
  ensureSecretsHydrated?: () => Promise<void>;
  onFallbackModel?: (slot: 'fast' | 'deep', model: string | null) => void;
  useAi?: boolean;
  maskSensitive?: boolean;
  filterPublicBlocks?: PublicBlocksFilter;
  clock?: () => number;
}

export async function runLiveStudioReportGeneration(
  params: Readonly<ReportGenerationRunParams>,
): Promise<StudioReportGenerateResult> {
  const {
    store,
    scopeKind,
    scopeId,
    templateId,
    customization,
    existingDoc = null,
    actionItems = [],
    useAi = true,
    clock = Date.now,
  } = params;

  if (useAi && params.ensureSecretsHydrated) {
    await params.ensureSecretsHydrated();
  }

  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks: params.filterPublicBlocks,
    maskSensitive: params.maskSensitive ?? false,
  });
  const privacy = extractPrivacyInfo(context);

  if (!context || context.lectures.length === 0) {
    return { report: null, privacy, usedAi: false };
  }

  const nowMs = clock();
  const lectureInputs = toReportLectureInputs(context);
  const scope = { scopeKind, scopeId };
  const deterministic = buildDeterministicReport({
    scope,
    scopeTitle: context.scopeTitle,
    lectures: lectureInputs,
    templateId,
    customization,
    existingDoc,
    actionItems,
    sourceSignature: context.sourceSignature,
    nowMs,
  });

  if (!useAi) {
    return { report: deterministic, privacy, usedAi: false };
  }

  const messages = buildReportMessages(
    context,
    templateId,
    customization,
    existingDoc,
    actionItems,
  );
  const { raw, fallbackReason } = await requestStudioStructuredJson({
    store,
    context,
    hostedLectureId: buildHostedReportLectureId(scopeKind, scopeId),
    messages,
    aiClient: params.aiClient,
    hostedBridge: params.hostedBridge,
    isHostedActive: params.isHostedActive,
    onFallbackModel: params.onFallbackModel,
    temperature: 0.3,
  });

  if (raw) {
    const parsed = parseAiReportJson(raw, lectureInputs, scope, {
      scopeTitle: context.scopeTitle,
      templateId,
      customization,
      existingDoc,
      actionItems,
      sourceSignature: context.sourceSignature,
      nowMs,
    });
    if (parsed) {
      return { report: parsed, privacy, usedAi: true };
    }
  }

  return {
    report: deterministic,
    privacy,
    usedAi: false,
    fallbackReason: fallbackReason ?? 'unreadable_response',
  };
}

export function runMockStudioReportGeneration(
  params: Readonly<
    Pick<
      ReportGenerationRunParams,
      | 'store'
      | 'scopeKind'
      | 'scopeId'
      | 'templateId'
      | 'customization'
      | 'existingDoc'
      | 'actionItems'
      | 'filterPublicBlocks'
      | 'clock'
    >
  >,
): StudioReportGenerateResult {
  const {
    store,
    scopeKind,
    scopeId,
    templateId,
    customization,
    existingDoc = null,
    actionItems = [],
    clock = Date.now,
  } = params;

  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks: params.filterPublicBlocks,
  });
  const privacy = extractPrivacyInfo(context);
  if (!context || context.lectures.length === 0) {
    return { report: null, privacy, usedAi: false };
  }

  const report = buildDeterministicReport({
    scope: { scopeKind, scopeId },
    scopeTitle: context.scopeTitle,
    lectures: toReportLectureInputs(context),
    templateId,
    customization,
    existingDoc,
    actionItems,
    sourceSignature: context.sourceSignature,
    nowMs: clock(),
  });
  return { report, privacy, usedAi: false };
}

export interface ReportSectionRegenRunParams {
  store: CourseQaStoreReader;
  scopeKind: StudioScopeKind;
  scopeId: string;
  doc: StudioReportDocument;
  sectionId: string;
  instruction?: string;
  actionItems?: readonly StudioActionItem[];
  aiClient?: PcAiClientLike;
  hostedBridge?: HostedSynthesisBridge | null;
  isHostedActive?: boolean;
  ensureSecretsHydrated?: () => Promise<void>;
  onFallbackModel?: (slot: 'fast' | 'deep', model: string | null) => void;
  useAi?: boolean;
  maskSensitive?: boolean;
  filterPublicBlocks?: PublicBlocksFilter;
  clock?: () => number;
}

function replaceReportSection(
  doc: StudioReportDocument,
  nextSection: ReportSection,
  nowMs: number,
): StudioReportDocument {
  return {
    ...doc,
    sections: doc.sections.map((s) => (s.id === nextSection.id ? nextSection : s)),
    updatedAt: nowMs,
  };
}

function buildOfflineSectionResult(
  doc: StudioReportDocument,
  lectureInputs: readonly ReportLectureInput[],
  target: ReportSection,
  actionItems: readonly StudioActionItem[],
  nowMs: number,
  fallbackReason?: string,
): StudioReportSectionRegenResult {
  const offline = buildDeterministicSingleSection({
    lectures: lectureInputs,
    section: target,
    customization: doc.customization,
    actionItems,
  });
  if (!offline) {
    return {
      report: doc,
      usedAi: false,
      changed: false,
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  }
  return {
    report: replaceReportSection(doc, offline, nowMs),
    usedAi: false,
    changed: true,
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

export async function runLiveStudioReportSectionRegen(
  params: Readonly<ReportSectionRegenRunParams>,
): Promise<StudioReportSectionRegenResult> {
  const {
    store,
    scopeKind,
    scopeId,
    doc,
    sectionId,
    instruction,
    actionItems = [],
    useAi = true,
    clock = Date.now,
  } = params;

  const target = doc.sections.find((s) => s.id === sectionId);
  if (!target) {
    return { report: doc, usedAi: false, changed: false };
  }

  if (useAi && params.ensureSecretsHydrated) {
    await params.ensureSecretsHydrated();
  }

  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks: params.filterPublicBlocks,
    maskSensitive: params.maskSensitive ?? false,
  });
  if (!context || context.lectures.length === 0) {
    return { report: doc, usedAi: false, changed: false, fallbackReason: 'no_public_notes' };
  }

  const nowMs = clock();
  const lectureInputs = toReportLectureInputs(context);
  if (!useAi) {
    return buildOfflineSectionResult(doc, lectureInputs, target, actionItems, nowMs);
  }

  const messages = buildReportSectionMessages(context, doc, target, instruction);
  const { raw, fallbackReason } = await requestStudioStructuredJson({
    store,
    context,
    hostedLectureId: buildHostedReportLectureId(scopeKind, scopeId),
    messages,
    aiClient: params.aiClient,
    hostedBridge: params.hostedBridge,
    isHostedActive: params.isHostedActive,
    onFallbackModel: params.onFallbackModel,
    temperature: 0.3,
  });
  if (raw) {
    const parsedSection = parseAiSingleSectionJson(raw, lectureInputs, target);
    if (parsedSection) {
      return {
        report: replaceReportSection(doc, parsedSection, nowMs),
        usedAi: true,
        changed: true,
      };
    }
  }
  return buildOfflineSectionResult(
    doc,
    lectureInputs,
    target,
    actionItems,
    nowMs,
    fallbackReason ?? 'unreadable_response',
  );
}

export function runMockStudioReportSectionRegen(
  params: Readonly<
    Pick<
      ReportSectionRegenRunParams,
      | 'store'
      | 'scopeKind'
      | 'scopeId'
      | 'doc'
      | 'sectionId'
      | 'actionItems'
      | 'filterPublicBlocks'
      | 'clock'
    >
  >,
): StudioReportSectionRegenResult {
  const {
    store,
    scopeKind,
    scopeId,
    doc,
    sectionId,
    actionItems = [],
    clock = Date.now,
  } = params;

  const target = doc.sections.find((s) => s.id === sectionId);
  if (!target) {
    return { report: doc, usedAi: false, changed: false };
  }

  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks: params.filterPublicBlocks,
  });
  if (!context || context.lectures.length === 0) {
    return { report: doc, usedAi: false, changed: false };
  }

  return buildOfflineSectionResult(
    doc,
    toReportLectureInputs(context),
    target,
    actionItems,
    clock(),
  );
}
