import { getNoteLanguageOption, normalizeNoteLanguage, type NoteLanguage } from '../../shared/noteLanguage';
import {
  detectParticipantsFromBlocks,
  extractDeterministicActionItems,
  mergeExtractedActionItems,
  parseAiActionItemsJson,
} from '../../shared/studioActionEngine';
import type {
  StudioActionItem,
  StudioScopeKind,
  StudioScopePrivacyInfo,
} from '../../shared/studioArtifactTypes';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type { AppSettings } from '../types';
import type { PcAiClientLike } from './pcAiPipeline';
import type { CourseQaStoreReader, PublicBlocksFilter } from './pcCourseQa';
import type { TutorChatMessage } from './pcTutorChat';
import {
  buildHostedStudioRequestPayload,
  buildStudioSourceContext,
  detectStudioSessionMode,
  extractPrivacyInfo,
  type StudioSourceContext,
} from './studioSourceContext';

export interface StudioActionExtractionRunResult {
  items: StudioActionItem[];
  detectedParticipants: string[];
  privacy: StudioScopePrivacyInfo;
  usedAi: boolean;
  fallbackReason?: string;
}

function buildLanguageInstruction(language?: NoteLanguage): string {
  const normalized = normalizeNoteLanguage(language);
  if (normalized === 'auto') {
    return 'Match the primary language of the notes (natural Vietnamese with full diacritics or English).';
  }
  const opt = getNoteLanguageOption(normalized);
  return `Write item titles, details, and context in ${opt.englishName}, preserving original technical terms and proper names.`;
}

export function buildActionHubMessages(
  context: StudioSourceContext,
  options?: Readonly<{ language?: NoteLanguage; existingTitles?: readonly string[] }>,
): TutorChatMessage[] {
  const mode = detectStudioSessionMode(context);
  const modeDirective =
    mode === 'meeting'
      ? 'CONTEXT: Meeting notes. Prioritize confirmed deliverables ("action"), decision follow-ups ("decision_followup"), blockers/dependencies, and honest "needs_clarification" items for vague hedges.'
      : mode === 'study'
        ? 'CONTEXT: Lecture / study notes. Prioritize homework/labs ("homework"), exam traps & review items ("exam_prep"), required readings ("reading"), and follow-up questions ("clarify").'
        : 'CONTEXT: Mixed meeting & study notes. Classify each item accurately as "action", "decision_followup", "homework", "exam_prep", "reading", or "clarify".';

  const systemPrompt = [
    'You are Keyleaf Post-Session Studio Action Hub.',
    'Extract concrete, grounded action items, study tasks, and items needing clarification strictly from the PUBLIC NOTES below.',
    modeDirective,
    buildLanguageInstruction(options?.language),
    'STRICT ACCURACY & HEDGE RULES:',
    '1. NEVER invent assignees, owners, or calendar deadlines that were not explicitly stated in the notes.',
    '2. If a commitment is hedged or vague (e.g., "để sau xem lại", "ai đó làm", "chắc là", "someone should", "TBD", "check later"), set status="needs_clarification", category="clarify", assignee=null, dueDate=null, dueIsoDate=null.',
    '3. Include a concise 1-line verbatim "sourceQuote" from the notes and cite "lectureRef" (e.g. "L1") and "timestamp" ("mm:ss" when shown in the note, else null).',
    '4. Only include "dueIsoDate" ("YYYY-MM-DD") when an explicit exact calendar date appears in the notes; otherwise keep dueIsoDate=null and put any spoken phrase (e.g. "Next Friday") in "dueDate".',
    '5. Output ONLY a single valid JSON object with exact shape:',
    '{"participants":["string"],"items":[{"title":"string","details":"string|null","blockerOrDependency":"string|null","decisionContext":"string|null","sourceQuote":"string|null","status":"open|done|needs_clarification","assignee":"string|null","dueDate":"string|null","dueIsoDate":"YYYY-MM-DD|null","priority":"high|medium|low","category":"action|decision_followup|homework|exam_prep|reading|clarify","lectureRef":"L1","timestamp":"mm:ss|null"}]}',
    '',
    context.canonicalContextPrefix,
  ].join('\n');

  const existingHint =
    options?.existingTitles && options.existingTitles.length > 0
      ? `\nExisting tasks already tracked (avoid duplicates unless enriching): ${options.existingTitles.slice(0, 20).join(' | ')}`
      : '';

  const userPrompt = `Extract all actionable tasks, study assignments, exam review targets, and unclear hedges from "${context.scopeTitle}". Return strict JSON only.${existingHint}`;

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
}

function hasUsableByokConfig(settings: AppSettings | undefined): boolean {
  if (!settings) return false;
  const hasUrl = settings.baseUrl.trim().length > 0;
  const hasModel = (settings.consolidatorModel.trim() || settings.liveModel.trim()).length > 0;
  return hasUrl && hasModel;
}

export async function runLiveStudioActionExtraction(params: Readonly<{
  store: CourseQaStoreReader;
  scopeKind: StudioScopeKind;
  scopeId: string;
  aiClient?: PcAiClientLike;
  hostedBridge?: HostedSynthesisBridge | null;
  isHostedActive?: boolean;
  ensureSecretsHydrated?: () => Promise<void>;
  onFallbackModel?: (slot: 'fast' | 'deep', model: string | null) => void;
  existingItems?: readonly StudioActionItem[];
  userName?: string | null;
  language?: NoteLanguage;
  useAi?: boolean;
  maskSensitive?: boolean;
  filterPublicBlocks?: PublicBlocksFilter;
  clock?: () => number;
}>): Promise<StudioActionExtractionRunResult> {
  const {
    store,
    scopeKind,
    scopeId,
    aiClient,
    hostedBridge = null,
    isHostedActive = false,
    ensureSecretsHydrated,
    onFallbackModel,
    existingItems = [],
    userName = null,
    language = 'auto',
    useAi = true,
    maskSensitive = false,
    filterPublicBlocks,
    clock = Date.now,
  } = params;

  // Guardrail M5: always hydrate encrypted secrets before dispatching BYOK/cloud requests
  if (ensureSecretsHydrated) {
    await ensureSecretsHydrated();
  }

  const nowMs = clock();
  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks,
    maskSensitive,
  });
  const privacy = extractPrivacyInfo(context);

  if (!context || context.lectures.length === 0) {
    return {
      items: [...existingItems],
      detectedParticipants: detectParticipantsFromBlocks([], existingItems),
      privacy,
      usedAi: false,
    };
  }

  const deterministic = extractDeterministicActionItems({
    scopeKind,
    scopeId,
    lectures: context.lectures,
    existingItems,
    userName,
    nowMs,
  });

  if (!useAi) {
    return {
      items: deterministic.items,
      detectedParticipants: deterministic.detectedParticipants,
      privacy,
      usedAi: false,
    };
  }

  let rawJson: string | null = null;
  let fallbackReason: string | undefined;

  try {
    if (isHostedActive && hostedBridge) {
      const messages = buildActionHubMessages(context, {
        language,
        existingTitles: existingItems.map((i) => i.title),
      });
      const hostedPayload = buildHostedStudioRequestPayload(
        context,
        `${messages[0]!.content.split('PUBLIC NOTES:')[0]}\n${messages[1]!.content}`,
      );
      const settings = store.getInternalSettings?.();
      const askRes = await hostedBridge.askQuestion({
        lectureId: hostedPayload.lectureId,
        question: hostedPayload.scopedQuestion,
        settings: { consolidatorModel: settings?.consolidatorModel ?? '' },
        courseGlossary: context.glossaryHint,
        recentTranscripts: [],
        existingBlocks: hostedPayload.syntheticBlocks,
        nextRevision: 1,
      });
      onFallbackModel?.('deep', askRes.fallbackModelUsed);
      rawJson = askRes.answerMd;
    } else if (aiClient?.completeStructuredJson) {
      const settings = store.getInternalSettings?.();
      if (settings && hasUsableByokConfig(settings)) {
        const messages = buildActionHubMessages(context, {
          language,
          existingTitles: existingItems.map((i) => i.title),
        });
        const res = await aiClient.completeStructuredJson(settings, messages);
        rawJson = res.rawContent;
      }
    }
  } catch (err) {
    fallbackReason = err instanceof Error ? err.message : 'offline';
  }

  if (rawJson) {
    const aiParsed = parseAiActionItemsJson(rawJson, {
      scopeKind,
      scopeId,
      lectures: context.lectures,
      userName,
      nowMs,
    });
    if (aiParsed && aiParsed.items.length > 0) {
      const merged = mergeExtractedActionItems({
        aiItems: aiParsed.items,
        deterministicItems: deterministic.items,
        existingItems,
      });
      const participants = [
        ...new Set([
          ...aiParsed.detectedParticipants,
          ...deterministic.detectedParticipants,
        ]),
      ].slice(0, 24);
      return {
        items: merged,
        detectedParticipants: participants,
        privacy,
        usedAi: true,
      };
    }
  }

  return {
    items: deterministic.items,
    detectedParticipants: deterministic.detectedParticipants,
    privacy,
    usedAi: false,
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

/**
 * Deterministic mock/offline runner for Demo mode, Vitest DOM tests, and Playwright E2E.
 * Enforces the exact same fail-closed `buildStudioSourceContext` privacy boundary.
 */
export function runMockStudioActionExtraction(params: Readonly<{
  store: CourseQaStoreReader;
  scopeKind: StudioScopeKind;
  scopeId: string;
  existingItems?: readonly StudioActionItem[];
  userName?: string | null;
  filterPublicBlocks?: PublicBlocksFilter;
  clock?: () => number;
}>): StudioActionExtractionRunResult {
  const {
    store,
    scopeKind,
    scopeId,
    existingItems = [],
    userName = null,
    filterPublicBlocks,
    clock = Date.now,
  } = params;

  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks,
  });
  const privacy = extractPrivacyInfo(context);

  if (!context || context.lectures.length === 0) {
    return {
      items: [...existingItems],
      detectedParticipants: detectParticipantsFromBlocks([], existingItems),
      privacy,
      usedAi: false,
    };
  }

  const deterministic = extractDeterministicActionItems({
    scopeKind,
    scopeId,
    lectures: context.lectures,
    existingItems,
    userName,
    nowMs: clock(),
  });

  return {
    items: deterministic.items,
    detectedParticipants: deterministic.detectedParticipants,
    privacy,
    usedAi: false,
  };
}
