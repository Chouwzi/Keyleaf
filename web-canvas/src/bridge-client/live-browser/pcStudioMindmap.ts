import {
  buildMindmapChildrenIndex,
  buildMindmapFromOutline,
  convertMindmapBranchToFlowOffline,
  graftMindmapBranch,
  parseMindmapJson,
  simplifyMindmapBranchOffline,
  type MindmapOutlineLectureInput,
} from '../../shared/mindmapDocument';
import { getNoteLanguageOption, normalizeNoteLanguage, type NoteLanguage } from '../../shared/noteLanguage';
import type {
  ArtifactSourceRef,
  MindmapDocument,
  MindmapLayout,
  MindmapStylePreset,
  StudioScopeKind,
} from '../../shared/studioArtifactTypes';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type {
  MindmapBranchAction,
  StudioMindmapBranchResult,
  StudioMindmapGenerateResult,
} from '../studioArtifactBridge';
import type { AppSettings } from '../types';
import type { PcAiClientLike } from './pcAiPipeline';
import type { CourseQaStoreReader, PublicBlocksFilter } from './pcCourseQa';
import type { TutorChatMessage } from './pcTutorChat';
import {
  buildHostedStudioRequestPayload,
  buildStudioSourceContext,
  extractPrivacyInfo,
  type StudioSourceContext,
} from './studioSourceContext';

/**
 * Mindmap Studio generation behind the single fail-closed privacy boundary
 * (`buildStudioSourceContext` -> `filterPrivateNotesForExport`). Hosted Cloud mode
 * routes through `HostedSynthesisBridge` with an `ENTITY_ID_REGEX`-valid synthetic
 * lecture id; BYOK always hydrates secrets first and never sends `max_tokens`.
 * Every AI path falls back to the deterministic outline builder (0 network calls).
 */

const MIN_AI_NODES = 3;

function buildLanguageInstruction(language?: NoteLanguage): string {
  const normalized = normalizeNoteLanguage(language);
  if (normalized === 'auto') {
    return 'Write labels in the primary language of the notes (natural Vietnamese with full diacritics, or English), keeping technical terms as spoken.';
  }
  const opt = getNoteLanguageOption(normalized);
  return `Write every label and note in ${opt.englishName}, preserving technical terms and proper names.`;
}

const NODE_SHAPE =
  '{"id":"short-key","label":"string","note":"string|null","branchColor":"blue|teal|amber|purple|rose|sky|null","nodeKind":"topic|step|decision|milestone|concept","timeLabel":"string|null","edgeLabel":"string|null","lectureRef":"L1","timestamp":"mm:ss|null","children":[ ...same shape... ]}';

const VISUAL_DISCIPLINE = [
  'VISUAL DISCIPLINE:',
  '1. Labels are crisp and scannable: root <= 6 words, every other label 2-7 words. Never write sentences as labels.',
  '2. Put any explanation (1-2 short sentences) in "note", never in the label.',
  '3. Keep inline math as $...$ (e.g. $O(V \\log V)$). Do not use other markup.',
  '4. Give each Level 1 branch a distinct "branchColor" in this order: blue, teal, amber, purple, rose, sky.',
  '5. Use nodeKind "step" for ordered procedures, "decision" for yes/no questions (their children carry "edgeLabel" such as "Yes"/"No"), "milestone" for dated phases (with "timeLabel"), "concept" for definitions, otherwise "topic".',
  '6. Cite "lectureRef" (e.g. "L1") and "timestamp" ("mm:ss") only when that time is shown in the notes; otherwise null.',
  '7. Use ONLY facts present in the PUBLIC NOTES. Never invent content, names, or dates.',
].join('\n');

function hasUsableByokConfig(settings: AppSettings | undefined): boolean {
  if (!settings) return false;
  const hasUrl = settings.baseUrl.trim().length > 0;
  const hasModel = (settings.consolidatorModel.trim() || settings.liveModel.trim()).length > 0;
  return hasUrl && hasModel;
}

export function buildMindmapMessages(
  context: StudioSourceContext,
  options?: Readonly<{ language?: NoteLanguage }>,
): TutorChatMessage[] {
  const scopeDirective =
    context.scopeKind === 'course'
      ? `SCOPE: Course-wide map across ${context.lectures.length} sessions. Organize Level 1 branches by the major themes of the whole course (not one branch per session unless the course is chronological). Target 5-7 Level 1 branches and 20-45 nodes total.`
      : 'SCOPE: One session. Target 4-6 balanced Level 1 branches and 14-32 nodes total, at most 3 levels deep.';
  const system = [
    'You are Keyleaf Post-Session Studio Mindmap designer.',
    'Build a clear, presentation-grade mindmap strictly from the PUBLIC NOTES below.',
    scopeDirective,
    buildLanguageInstruction(options?.language),
    VISUAL_DISCIPLINE,
    'Optionally add up to 6 "crossLinks" between related nodes in different branches, referencing node "id" keys.',
    'Output ONLY one valid JSON object with exact shape:',
    `{"title":"string","layout":"radial|logic-tree|org-chart|flowchart|timeline","root":${NODE_SHAPE},"crossLinks":[{"from":"short-key","to":"short-key","label":"string|null"}]}`,
    'Choose "layout": "timeline" for chronological content, "flowchart" for processes, "logic-tree" for dense technical outlines, otherwise "radial".',
    '',
    context.canonicalContextPrefix,
  ].join('\n');
  const user = `Create the mindmap for "${context.scopeTitle}". Return strict JSON only.`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function describeBranch(doc: MindmapDocument, nodeId: string): { path: string; outline: string } {
  const index = buildMindmapChildrenIndex(doc);
  const ancestors: string[] = [];
  const seen = new Set<string>();
  let cursor = doc.nodes[nodeId]?.parentId ?? null;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = doc.nodes[cursor];
    if (!node) break;
    ancestors.unshift(node.label);
    cursor = node.parentId;
  }
  const lines: string[] = [];
  const walk = (id: string, depth: number) => {
    if (lines.length >= 60) return;
    const node = doc.nodes[id];
    if (!node) return;
    lines.push(`${'  '.repeat(depth)}- ${node.label}${node.note ? ` (note: ${node.note})` : ''}`);
    for (const kid of index.get(id) ?? []) walk(kid.id, depth + 1);
  };
  walk(nodeId, 0);
  return { path: ancestors.join(' > '), outline: lines.join('\n') };
}

const BRANCH_DIRECTIVES: Readonly<Record<MindmapBranchAction, string>> = {
  expand:
    'TASK: Expand the TARGET BRANCH. Return the target as "root" (same label) whose "children" are ONLY 3-6 NEW grounded sub-topics (optionally with grandchildren) found in the notes but missing from the branch. Never repeat existing children.',
  simplify:
    'TASK: Simplify the TARGET BRANCH. Return the target as "root" (same label) with a cleaner, shorter structure: merge duplicates, labels 2-6 words, move details into "note", at most 6 children per node, never drop key facts.',
  flowchart:
    'TASK: Turn the TARGET BRANCH into a process flowchart. Return the target as "root" whose children form ordered steps (nodeKind "step"); yes/no questions become nodeKind "decision" whose children carry "edgeLabel" ("Yes"/"No" or the language equivalent). Keep it grounded in the notes.',
};

export function buildMindmapBranchMessages(
  context: StudioSourceContext,
  doc: MindmapDocument,
  nodeId: string,
  action: MindmapBranchAction,
  options?: Readonly<{ language?: NoteLanguage }>,
): TutorChatMessage[] {
  const { path, outline } = describeBranch(doc, nodeId);
  const system = [
    'You are Keyleaf Post-Session Studio Mindmap designer, editing ONE branch of an existing map.',
    BRANCH_DIRECTIVES[action],
    buildLanguageInstruction(options?.language),
    VISUAL_DISCIPLINE,
    'Output ONLY one valid JSON object with exact shape:',
    `{"root":${NODE_SHAPE}}`,
    '',
    context.canonicalContextPrefix,
  ].join('\n');
  const user = [
    `Map: "${doc.title}"`,
    path ? `Branch path: ${path}` : 'Branch path: (root)',
    'TARGET BRANCH:',
    outline,
    'Return strict JSON only.',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function parseClockMs(timestamp: string): number | null {
  const parts = timestamp.split(':').map((p) => Number(p));
  if (parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  if (parts.length === 2) return (parts[0]! * 60 + parts[1]!) * 1000;
  if (parts.length === 3) return (parts[0]! * 3600 + parts[1]! * 60 + parts[2]!) * 1000;
  return null;
}

/** Maps AI `lectureRef` + `timestamp` citations back to real public blocks. */
export function buildMindmapSourceResolver(
  context: StudioSourceContext,
): (lectureRef: string | null, timestamp: string | null) => ArtifactSourceRef | undefined {
  return (lectureRef, timestamp) => {
    const entry =
      (lectureRef ? context.refToLecture.get(lectureRef) : undefined) ??
      (context.lectures.length === 1 ? context.lectures[0] : undefined);
    if (!entry) return undefined;
    const hasAudio = entry.lecture.durationMs > 0 || entry.publicBlocks.some((b) => b.audioStartMs > 0);
    const ms = timestamp && hasAudio ? parseClockMs(timestamp) : null;
    if (ms === null) {
      return lectureRef
        ? { lectureId: entry.lecture.id, lectureTitle: entry.lecture.title, blockId: null, audioStartMs: null }
        : undefined;
    }
    const clamped = entry.lecture.durationMs > 0 ? Math.min(ms, entry.lecture.durationMs) : ms;
    let best: { id: string; delta: number } | null = null;
    for (const block of entry.publicBlocks) {
      const delta = Math.abs(block.audioStartMs - clamped);
      if (!best || delta < best.delta) best = { id: block.id, delta };
    }
    return {
      lectureId: entry.lecture.id,
      lectureTitle: entry.lecture.title,
      blockId: best?.id ?? null,
      audioStartMs: clamped,
    };
  };
}

function outlineInputs(context: StudioSourceContext): MindmapOutlineLectureInput[] {
  return context.lectures.map((entry) => ({
    lectureId: entry.lecture.id,
    lectureTitle: entry.lecture.title,
    blocks: entry.publicBlocks,
  }));
}

interface AiRequestParams {
  store: CourseQaStoreReader;
  context: StudioSourceContext;
  messages: TutorChatMessage[];
  aiClient?: PcAiClientLike;
  hostedBridge?: HostedSynthesisBridge | null;
  isHostedActive?: boolean;
  onFallbackModel?: (slot: 'fast' | 'deep', model: string | null) => void;
}

async function requestStructuredJson(params: AiRequestParams): Promise<{ raw: string | null; fallbackReason?: string }> {
  const { store, context, messages, aiClient, hostedBridge = null, isHostedActive = false, onFallbackModel } = params;
  try {
    if (isHostedActive && hostedBridge) {
      // Guardrail M5: synthetic lectureId is ENTITY_ID_REGEX-valid (`studio_course_<id>` for courses).
      const payload = buildHostedStudioRequestPayload(
        context,
        `${messages[0]!.content.split('PUBLIC NOTES:')[0]}\n${messages[1]!.content}`,
      );
      const settings = store.getInternalSettings?.();
      const res = await hostedBridge.askQuestion({
        lectureId: payload.lectureId,
        question: payload.scopedQuestion,
        settings: { consolidatorModel: settings?.consolidatorModel ?? '' },
        courseGlossary: context.glossaryHint,
        recentTranscripts: [],
        existingBlocks: payload.syntheticBlocks,
        nextRevision: 1,
      });
      onFallbackModel?.('deep', res.fallbackModelUsed);
      return { raw: res.answerMd };
    }
    if (aiClient?.completeStructuredJson) {
      const settings = store.getInternalSettings?.();
      if (settings && hasUsableByokConfig(settings)) {
        // Guardrail G3: completeStructuredJson never sends max_tokens.
        const res = await aiClient.completeStructuredJson(settings, messages, { temperature: 0.3 });
        return { raw: res.rawContent };
      }
    }
    return { raw: null, fallbackReason: 'not_configured' };
  } catch (err) {
    return { raw: null, fallbackReason: err instanceof Error ? err.message : 'offline' };
  }
}

export interface MindmapRunParams {
  store: CourseQaStoreReader;
  scopeKind: StudioScopeKind;
  scopeId: string;
  aiClient?: PcAiClientLike;
  hostedBridge?: HostedSynthesisBridge | null;
  isHostedActive?: boolean;
  ensureSecretsHydrated?: () => Promise<void>;
  onFallbackModel?: (slot: 'fast' | 'deep', model: string | null) => void;
  language?: NoteLanguage;
  useAi?: boolean;
  maskSensitive?: boolean;
  layout?: MindmapLayout;
  stylePreset?: MindmapStylePreset;
  filterPublicBlocks?: PublicBlocksFilter;
  clock?: () => number;
}

export async function runLiveStudioMindmapGeneration(
  params: Readonly<MindmapRunParams>,
): Promise<StudioMindmapGenerateResult> {
  const { store, scopeKind, scopeId, useAi = true, clock = Date.now } = params;
  // Guardrail M5: hydrate encrypted device secrets before any BYOK/cloud dispatch.
  if (useAi && params.ensureSecretsHydrated) await params.ensureSecretsHydrated();

  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks: params.filterPublicBlocks,
    maskSensitive: params.maskSensitive ?? false,
  });
  const privacy = extractPrivacyInfo(context);
  if (!context || context.lectures.length === 0) {
    return { doc: null, privacy, usedAi: false };
  }
  const now = clock();
  const outline = buildMindmapFromOutline({
    scopeKind,
    scopeId,
    title: context.scopeTitle,
    lectures: outlineInputs(context),
    now,
    sourceSignature: context.sourceSignature,
    layout: params.layout,
    stylePreset: params.stylePreset,
  });
  if (!useAi) return { doc: outline, privacy, usedAi: false };

  const { raw, fallbackReason } = await requestStructuredJson({
    store,
    context,
    messages: buildMindmapMessages(context, { language: params.language }),
    aiClient: params.aiClient,
    hostedBridge: params.hostedBridge,
    isHostedActive: params.isHostedActive,
    onFallbackModel: params.onFallbackModel,
  });
  if (raw) {
    const parsed = parseMindmapJson(raw, {
      scopeKind,
      scopeId,
      title: context.scopeTitle,
      now,
      sourceSignature: context.sourceSignature,
      layout: params.layout,
      stylePreset: params.stylePreset,
      resolveSourceRef: buildMindmapSourceResolver(context),
    });
    if (parsed && Object.keys(parsed.nodes).length >= MIN_AI_NODES) {
      return { doc: parsed, privacy, usedAi: true };
    }
  }
  return { doc: outline, privacy, usedAi: false, fallbackReason: fallbackReason ?? 'unreadable_response' };
}

/** Deterministic offline branch transforms (never invents content). */
export function runOfflineMindmapBranchAction(
  doc: MindmapDocument,
  nodeId: string,
  action: MindmapBranchAction,
  now: number,
  fallbackReason?: string,
): StudioMindmapBranchResult {
  const next =
    action === 'simplify'
      ? simplifyMindmapBranchOffline(doc, nodeId, now)
      : action === 'flowchart'
        ? convertMindmapBranchToFlowOffline(doc, nodeId, now)
        : null;
  return {
    doc: next ?? doc,
    usedAi: false,
    changed: next !== null,
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

export async function runLiveStudioMindmapBranchAction(
  params: Readonly<MindmapRunParams & { doc: MindmapDocument; nodeId: string; action: MindmapBranchAction }>,
): Promise<StudioMindmapBranchResult> {
  const { store, scopeKind, scopeId, doc, nodeId, action, useAi = true, clock = Date.now } = params;
  const now = clock();
  if (!doc.nodes[nodeId]) return { doc, usedAi: false, changed: false };
  if (!useAi) return runOfflineMindmapBranchAction(doc, nodeId, action, now);
  if (params.ensureSecretsHydrated) await params.ensureSecretsHydrated();

  const context = buildStudioSourceContext({
    store,
    scopeKind,
    scopeId,
    filterPublicBlocks: params.filterPublicBlocks,
    maskSensitive: params.maskSensitive ?? false,
  });
  if (!context || context.lectures.length === 0) {
    return runOfflineMindmapBranchAction(doc, nodeId, action, now, 'no_public_notes');
  }
  const { raw, fallbackReason } = await requestStructuredJson({
    store,
    context,
    messages: buildMindmapBranchMessages(context, doc, nodeId, action, { language: params.language }),
    aiClient: params.aiClient,
    hostedBridge: params.hostedBridge,
    isHostedActive: params.isHostedActive,
    onFallbackModel: params.onFallbackModel,
  });
  if (raw) {
    const replacement = parseMindmapJson(raw, {
      scopeKind,
      scopeId,
      title: doc.nodes[nodeId]!.label,
      now,
      resolveSourceRef: buildMindmapSourceResolver(context),
    });
    if (replacement && Object.keys(replacement.nodes).length > 1) {
      const grafted = graftMindmapBranch(doc, nodeId, replacement, {
        now,
        mode: action === 'expand' ? 'append' : 'replace',
        ...(action === 'flowchart' ? { nodePatch: { nodeKind: 'step' as const } } : {}),
      });
      if (grafted) {
        return {
          doc: action === 'flowchart' ? { ...grafted, layout: 'flowchart' } : grafted,
          usedAi: true,
          changed: true,
        };
      }
    }
  }
  return runOfflineMindmapBranchAction(doc, nodeId, action, now, fallbackReason ?? 'unreadable_response');
}

/** Demo / Vitest / Playwright runner: same privacy boundary, zero network. */
export function runMockStudioMindmapGeneration(
  params: Readonly<Pick<MindmapRunParams, 'store' | 'scopeKind' | 'scopeId' | 'layout' | 'stylePreset' | 'filterPublicBlocks' | 'clock'>>,
): StudioMindmapGenerateResult {
  const { store, scopeKind, scopeId, clock = Date.now } = params;
  const context = buildStudioSourceContext({ store, scopeKind, scopeId, filterPublicBlocks: params.filterPublicBlocks });
  const privacy = extractPrivacyInfo(context);
  if (!context || context.lectures.length === 0) return { doc: null, privacy, usedAi: false };
  const doc = buildMindmapFromOutline({
    scopeKind,
    scopeId,
    title: context.scopeTitle,
    lectures: outlineInputs(context),
    now: clock(),
    sourceSignature: context.sourceSignature,
    layout: params.layout,
    stylePreset: params.stylePreset,
  });
  return { doc, privacy, usedAi: false };
}
