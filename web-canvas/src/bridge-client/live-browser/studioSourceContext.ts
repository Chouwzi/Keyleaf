import { formatCourseVocabulary } from '../../shared/courseVocabulary';
import {
  buildMeetingDigest,
  extractVisualTitle,
  getVisualBlockKind,
  parseStudyRecapFromBlocks,
} from '../../shared/noteFormatting';
import { filterPrivateNotesForExport, reviewNotePrivacy } from '../../shared/notePrivacy';
import { formatScreenCaptureStub, isScreenCaptureBlock } from '../../shared/screenCapturePayload';
import type {
  StudioScopeKind,
  StudioScopePrivacyInfo,
  StudioScopeRef,
  StudioScopeSummary,
} from '../../shared/studioArtifactTypes';
import type { StudioScopeNoteEntry } from '../studioArtifactBridge';
import type { AppSettings, Course, Lecture, NoteBlock } from '../types';
import type { HostedSynthesisBridge } from '../pwa/hostedSynthesisBridge';
import type { PcAiClientLike } from './pcAiPipeline';
import type {
  CourseQaStoreReader,
  IndexedCourseLecture,
  PublicBlocksFilter,
} from './pcCourseQa';
import { formatCitationTimestamp, type TutorChatMessage } from './pcTutorChat';
import type { StudioStoreScopeCounts } from './studioArtifactsStore';

export const STUDIO_CONTEXT_CHAR_BUDGET = 48_000;
const MAX_VISUAL_INLINE_CHARS = 450;
const ENTITY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const EMPTY_ID_SET: ReadonlySet<string> = new Set();

export type StudioSessionContextMode = 'meeting' | 'study' | 'mixed';

export interface StudioSourceContext {
  scopeKind: StudioScopeKind;
  scopeId: string;
  scopeTitle: string;
  courseId: string | null;
  glossaryHint: string;
  lectures: readonly IndexedCourseLecture[];
  refToLecture: ReadonlyMap<string, IndexedCourseLecture>;
  budgetedBlocks: ReadonlyArray<{ refId: string; lecture: Lecture; block: NoteBlock }>;
  excludedPrivateCount: number;
  publicBlockCount: number;
  privacyUnavailable: boolean;
  sourceSignature: string;
  canonicalContextPrefix: string;
}

function isSubstantiveBlock(block: NoteBlock): boolean {
  return (
    block.status !== 'retracted' &&
    block.type !== 'divider' &&
    block.contentMd.trim().length > 0
  );
}

function formatShortDate(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 'Undated';
  try {
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(
      new Date(timestampMs),
    );
  } catch {
    return 'Undated';
  }
}

function formatBlockBody(block: NoteBlock): string {
  if (isScreenCaptureBlock(block)) {
    return formatScreenCaptureStub(block);
  }
  const trimmed = block.contentMd.trim();
  const visualKind = getVisualBlockKind(block);
  if (visualKind !== null && trimmed.length > MAX_VISUAL_INLINE_CHARS) {
    const title = extractVisualTitle(visualKind, trimmed) || 'diagram';
    return `[Visual (${visualKind}): ${title}]`;
  }
  return trimmed;
}

function formatBlockLine(refId: string, lecture: Lecture, block: NoteBlock): string {
  const hasAudioClock = lecture.durationMs > 0 || block.audioStartMs > 0;
  const prefix = hasAudioClock
    ? `[${refId} @${formatCitationTimestamp(block.audioStartMs)}]`
    : `[${refId}]`;
  const kindTag = block.type === 'callout' && block.calloutKind ? `callout:${block.calloutKind}` : block.type;
  return `${prefix} (${kindTag}) ${formatBlockBody(block)}`;
}

function computeSourceSignature(lectures: readonly IndexedCourseLecture[]): string {
  let hash = 2166136261;
  const feed = (str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  };
  for (const entry of lectures) {
    feed(`${entry.lecture.id}|`);
    for (const block of entry.publicBlocks) {
      feed(`${block.id}:${block.revision}:${block.status}:${block.contentMd.length};`);
    }
  }
  return `sig_${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function toStudioEntitySegment(raw: string, maxLen = 96): string {
  let out = '';
  for (let i = 0; i < raw.length && out.length < maxLen; i += 1) {
    const ch = raw[i]!;
    const code = ch.charCodeAt(0);
    const isValid =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      ch === '_' ||
      ch === '-';
    out += isValid ? ch : '_';
  }
  return out || 'scope';
}

function sanitizeStudioIdPrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (!trimmed) return 'studio_';
  const cleaned = toStudioEntitySegment(trimmed, 32);
  if (/^[A-Za-z0-9]/.test(cleaned)) {
    return cleaned;
  }
  return `s${cleaned}`.slice(0, 32);
}

export function buildPrefixedStudioLectureId(prefix: string, rawSegment: string): string {
  const safePrefix = sanitizeStudioIdPrefix(prefix);
  const candidate = `${safePrefix}${toStudioEntitySegment(rawSegment)}`.slice(0, 128);
  return ENTITY_ID_REGEX.test(candidate) ? candidate : `${safePrefix}scope`;
}

export function hasUsableByokConfig(settings: AppSettings | undefined): boolean {
  if (!settings) return false;
  const hasUrl = settings.baseUrl.trim().length > 0;
  const hasModel = (settings.consolidatorModel.trim() || settings.liveModel.trim()).length > 0;
  return hasUrl && hasModel;
}

/**
 * Guardrail M5: produces a strictly `ENTITY_ID_REGEX`-valid lectureId when
 * routing Course-wide or Lecture-scoped Studio generation through HostedSynthesisBridge.
 */
export function buildHostedStudioLectureId(scopeKind: StudioScopeKind, scopeId: string): string {
  const trimmed = scopeId.trim();
  if (scopeKind === 'lecture' && ENTITY_ID_REGEX.test(trimmed)) {
    return trimmed;
  }
  const prefix = scopeKind === 'course' ? 'studio_course_' : 'studio_lec_';
  const candidate = `${prefix}${toStudioEntitySegment(trimmed, 100)}`.slice(0, 128);
  return ENTITY_ID_REGEX.test(candidate) ? candidate : `${prefix}scope`;
}

/**
 * Single canonical fail-closed privacy boundary for ALL Post-Session Studio tools
 * across both single Lecture and Course-Wide scopes.
 */
export function buildStudioSourceContext(params: Readonly<{
  store: CourseQaStoreReader;
  scopeKind: StudioScopeKind;
  scopeId: string;
  charBudget?: number;
  filterPublicBlocks?: PublicBlocksFilter;
  maskSensitive?: boolean;
}>): StudioSourceContext | null {
  const {
    store,
    scopeKind,
    scopeId,
    charBudget = STUDIO_CONTEXT_CHAR_BUDGET,
    filterPublicBlocks = filterPrivateNotesForExport,
    maskSensitive = false,
  } = params;

  const courses = store.getCourses();
  const lectures = store.getLectures();
  const courseById = new Map<string, Course>();
  for (const c of courses) {
    courseById.set(c.id, c);
  }

  let scopeTitle = '';
  let scopeCourse: Course | null = null;
  let targetLectures: Lecture[] = [];

  if (scopeKind === 'lecture') {
    const lecture = lectures.find((l) => l.id === scopeId);
    if (!lecture) return null;
    scopeTitle = lecture.title;
    scopeCourse = courseById.get(lecture.courseId) ?? null;
    targetLectures = [lecture];
  } else {
    const course = courseById.get(scopeId);
    if (!course) return null;
    scopeTitle = course.title;
    scopeCourse = course;
    targetLectures = lectures
      .filter((l) => l.courseId === scopeId)
      .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  }

  const indexed: IndexedCourseLecture[] = [];
  const refToLecture = new Map<string, IndexedCourseLecture>();
  let excludedPrivateCount = 0;
  let publicBlockCount = 0;
  let privacyUnavailable = false;
  let nextIdx = 1;

  for (const lecture of targetLectures) {
    const rawBlocks = store.getBlocks(lecture.id);
    const rawSubstantiveCount = rawBlocks.filter(isSubstantiveBlock).length;

    let filtered: NoteBlock[];
    try {
      filtered = filterPublicBlocks(lecture.id, rawBlocks);
    } catch {
      privacyUnavailable = true;
      excludedPrivateCount += rawSubstantiveCount;
      continue;
    }

    let publicBlocks = filtered.filter(isSubstantiveBlock);
    if (maskSensitive && publicBlocks.length > 0) {
      const reviewed = reviewNotePrivacy(publicBlocks, EMPTY_ID_SET, true);
      publicBlocks = reviewed.blocks.filter(isSubstantiveBlock);
    }

    const lectureExcluded = Math.max(0, rawSubstantiveCount - publicBlocks.length);
    excludedPrivateCount += lectureExcluded;
    publicBlockCount += publicBlocks.length;

    if (publicBlocks.length === 0) continue;

    const refId = `L${nextIdx}`;
    const entry: IndexedCourseLecture = {
      refId,
      index: nextIdx,
      lecture,
      courseTitle: scopeCourse?.title,
      publicBlocks,
    };
    indexed.push(entry);
    refToLecture.set(refId, entry);
    nextIdx += 1;
  }

  // Guardrail S3: Private-course glossary isolation — never leak glossary terms
  // when 0 public blocks exist across the scope.
  const glossaryHint =
    indexed.length > 0 && scopeCourse ? scopeCourse.glossaryHint.trim() : '';

  const sourceSignature = computeSourceSignature(indexed);

  if (indexed.length === 0) {
    return {
      scopeKind,
      scopeId,
      scopeTitle,
      courseId: scopeCourse?.id ?? null,
      glossaryHint: '',
      lectures: [],
      refToLecture,
      budgetedBlocks: [],
      excludedPrivateCount,
      publicBlockCount: 0,
      privacyUnavailable,
      sourceSignature,
      canonicalContextPrefix: '',
    };
  }

  // Assemble deterministic byte-identical context prefix for Cross-Artifact Prompt Caching
  const vocabBlock = formatCourseVocabulary(glossaryHint);
  const headerLines: string[] = [
    scopeKind === 'course'
      ? `SCOPE: Course "${scopeTitle}" (${indexed.length} sessions)`
      : `SCOPE: Session "${scopeTitle}"${scopeCourse ? ` (${scopeCourse.title})` : ''}`,
    ...(vocabBlock ? [`VOCABULARY:\n${vocabBlock}`] : []),
    'INDEXED SESSIONS:',
    ...indexed.map(
      (entry) =>
        `- ${entry.refId}: ${entry.lecture.title} (${formatShortDate(entry.lecture.startedAt)})`,
    ),
    '',
    'PUBLIC NOTES:',
  ];

  const headerText = headerLines.join('\n');
  let usedChars = headerText.length + 2;
  const sectionParts: string[] = [];
  const budgetedBlocks: Array<{ refId: string; lecture: Lecture; block: NoteBlock }> = [];

  for (const entry of indexed) {
    const banner = `=== [${entry.refId}] ${entry.lecture.title} (${formatShortDate(entry.lecture.startedAt)}) ===`;
    if (usedChars + banner.length + 2 > charBudget && budgetedBlocks.length > 0) break;

    const lines = [banner];
    usedChars += banner.length + 2;

    for (const block of entry.publicBlocks) {
      const line = formatBlockLine(entry.refId, entry.lecture, block);
      if (usedChars + line.length + 1 > charBudget && budgetedBlocks.length > 0) {
        break;
      }
      lines.push(line);
      usedChars += line.length + 1;
      budgetedBlocks.push({ refId: entry.refId, lecture: entry.lecture, block });
    }
    if (lines.length > 1) {
      sectionParts.push(lines.join('\n'));
    }
  }

  const canonicalContextPrefix = `${headerText}\n${sectionParts.join('\n\n')}`.slice(0, charBudget);

  return {
    scopeKind,
    scopeId,
    scopeTitle,
    courseId: scopeCourse?.id ?? null,
    glossaryHint,
    lectures: indexed,
    refToLecture,
    budgetedBlocks,
    excludedPrivateCount,
    publicBlockCount,
    privacyUnavailable,
    sourceSignature,
    canonicalContextPrefix,
  };
}

export function extractPrivacyInfo(context: StudioSourceContext | null): StudioScopePrivacyInfo {
  if (!context) {
    return {
      excludedPrivateCount: 0,
      publicBlockCount: 0,
      privacyUnavailable: false,
      sourceSignature: 'sig_empty',
    };
  }
  return {
    excludedPrivateCount: context.excludedPrivateCount,
    publicBlockCount: context.publicBlockCount,
    privacyUnavailable: context.privacyUnavailable,
    sourceSignature: context.sourceSignature,
  };
}

export function readStudioScopePrivacyInfo(
  store: CourseQaStoreReader,
  scope: StudioScopeRef,
): StudioScopePrivacyInfo {
  return extractPrivacyInfo(
    buildStudioSourceContext({
      store,
      scopeKind: scope.scopeKind,
      scopeId: scope.scopeId,
    }),
  );
}

export async function readStudioScopeSummary(
  store: CourseQaStoreReader,
  getScopeCounts: (scope: StudioScopeRef, nowMs?: number) => Promise<StudioStoreScopeCounts>,
  scope: StudioScopeRef,
  nowMs: number,
): Promise<StudioScopeSummary> {
  const counts = await getScopeCounts(scope, nowMs);
  const privacy = readStudioScopePrivacyInfo(store, scope);
  return {
    ...counts,
    excludedPrivateCount: privacy.excludedPrivateCount,
    publicBlockCount: privacy.publicBlockCount,
    privacyUnavailable: privacy.privacyUnavailable,
  };
}

export function readStudioScopeNoteBlocks(
  store: CourseQaStoreReader,
  scope: StudioScopeRef,
): readonly StudioScopeNoteEntry[] {
  const ctx = buildStudioSourceContext({
    store,
    scopeKind: scope.scopeKind,
    scopeId: scope.scopeId,
  });
  if (!ctx) return [];
  return ctx.lectures.map((entry) => ({
    lectureId: entry.lecture.id,
    lectureTitle: entry.lecture.title,
    durationMs: entry.lecture.durationMs,
    audioPath: entry.lecture.audioPath,
    publicBlocks: entry.publicBlocks,
  }));
}

export function detectStudioSessionMode(context: StudioSourceContext): StudioSessionContextMode {
  let meetingCount = 0;
  let studyCount = 0;

  for (const entry of context.lectures) {
    const digest = buildMeetingDigest(entry.publicBlocks);
    if (digest.isMeeting) meetingCount += 1;

    const recap = parseStudyRecapFromBlocks(entry.publicBlocks);
    const hasStudyBlocks =
      recap.found ||
      recap.needsReviewMarks.length > 0 ||
      entry.publicBlocks.some(
        (b) =>
          b.type === 'math' ||
          (b.type === 'callout' && (b.calloutKind === 'definition' || b.calloutKind === 'exam_tip')),
      );
    if (hasStudyBlocks) studyCount += 1;
  }

  if (meetingCount > 0 && studyCount > 0) return 'mixed';
  if (meetingCount > 0) return 'meeting';
  return 'study';
}

export function buildHostedStudioRequestPayload(
  context: StudioSourceContext,
  instructionPrompt: string,
): {
  lectureId: string;
  syntheticBlocks: NoteBlock[];
  scopedQuestion: string;
} {
  const lectureId = buildHostedStudioLectureId(context.scopeKind, context.scopeId);
  const syntheticBlocks: NoteBlock[] = context.budgetedBlocks.map((item, idx) => ({
    ...item.block,
    id: `st_${item.refId}_${idx + 1}`,
    lectureId,
    contentMd: formatBlockLine(item.refId, item.lecture, item.block),
  }));

  const sessionMap = context.lectures
    .map((entry) => `${entry.refId}=${entry.lecture.title}`)
    .join('; ');

  const scopedQuestion = [
    `[Read-only Post-Session Studio extraction for ${context.scopeKind} "${context.scopeTitle}" (${sessionMap}). Do not emit note edits.]`,
    instructionPrompt.trim(),
  ].join('\n\n');

  return {
    lectureId,
    syntheticBlocks,
    scopedQuestion,
  };
}

export interface StudioStructuredJsonRequestParams {
  store: CourseQaStoreReader;
  context: StudioSourceContext;
  hostedLectureId: string;
  messages: TutorChatMessage[];
  aiClient?: PcAiClientLike;
  hostedBridge?: HostedSynthesisBridge | null;
  isHostedActive?: boolean;
  onFallbackModel?: (slot: 'fast' | 'deep', model: string | null) => void;
  temperature?: number;
}

function stripCanonicalContextPrefix(
  systemContent: string,
  canonicalContextPrefix: string,
): string {
  if (canonicalContextPrefix.length > 0) {
    const prefixIdx = systemContent.lastIndexOf(canonicalContextPrefix);
    if (prefixIdx >= 0) {
      return systemContent.slice(0, prefixIdx).trimEnd();
    }
  }
  const markerIdx = systemContent.lastIndexOf('\nPUBLIC NOTES:\n');
  if (markerIdx >= 0) {
    return systemContent.slice(0, markerIdx).trimEnd();
  }
  return systemContent.trimEnd();
}

/**
 * Shared Hosted Cloud + BYOK structured-JSON transport for Post-Session Studio
 * generators (Practice, Report, Mindmap). Always routes Hosted calls via
 * `HostedSynthesisBridge` with an `ENTITY_ID_REGEX`-valid `hostedLectureId`
 * and never sends `max_tokens` in BYOK mode (Guardrail G3).
 */
export async function requestStudioStructuredJson(
  params: Readonly<StudioStructuredJsonRequestParams>,
): Promise<{ raw: string | null; fallbackReason?: string }> {
  const {
    store,
    context,
    hostedLectureId,
    messages,
    aiClient,
    hostedBridge = null,
    isHostedActive = false,
    onFallbackModel,
    temperature = 0.3,
  } = params;
  if (messages.length < 2) {
    return { raw: null, fallbackReason: 'invalid_messages' };
  }
  try {
    if (isHostedActive && hostedBridge) {
      const systemInstructions = stripCanonicalContextPrefix(
        messages[0]!.content,
        context.canonicalContextPrefix,
      );
      const instruction = `${systemInstructions}\n${messages[1]!.content}`;
      const payload = buildHostedStudioRequestPayload(context, instruction);
      const syntheticBlocks = payload.syntheticBlocks.map((b) => ({
        ...b,
        lectureId: hostedLectureId,
      }));
      const settings = store.getInternalSettings?.();
      const res = await hostedBridge.askQuestion({
        lectureId: hostedLectureId,
        question: payload.scopedQuestion,
        settings: { consolidatorModel: settings?.consolidatorModel ?? '' },
        courseGlossary: context.glossaryHint,
        recentTranscripts: [],
        existingBlocks: syntheticBlocks,
        nextRevision: 1,
      });
      onFallbackModel?.('deep', res.fallbackModelUsed);
      return { raw: res.answerMd };
    }
    if (aiClient?.completeStructuredJson) {
      const settings = store.getInternalSettings?.();
      if (settings && hasUsableByokConfig(settings)) {
        const res = await aiClient.completeStructuredJson(settings, messages, { temperature });
        return { raw: res.rawContent };
      }
    }
    return { raw: null, fallbackReason: 'not_configured' };
  } catch (err) {
    return { raw: null, fallbackReason: err instanceof Error ? err.message : 'offline' };
  }
}
