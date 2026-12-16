import type { Lecture, NoteBlock } from '../bridge-client/types';
import {
  buildMeetingDigest,
  formatExportTimestampMs,
  parseStudyRecapFromBlocks,
  stripInlineFormatting,
} from './noteFormatting';
import { collectTaskLines, toggleTaskLine } from './taskMarkdown';
import type {
  ActionHubFilter,
  ActionHubGroupBy,
  ActionItemCategory,
  ActionItemPriority,
  ActionItemStatus,
  ArtifactSourceRef,
  LinkedNoteBlockRef,
  StudioActionItem,
  StudioScopeKind,
} from './studioArtifactTypes';

export interface ActionExtractionLectureInput {
  refId?: string;
  lecture: Pick<Lecture, 'id' | 'title' | 'durationMs' | 'audioPath'>;
  publicBlocks: readonly NoteBlock[];
}

export interface ActionExtractionResult {
  items: StudioActionItem[];
  detectedParticipants: string[];
}

export interface ActionGroupBucket {
  key: string;
  label: string;
  items: StudioActionItem[];
}

export type LinkedBlockMutationCheck =
  | { ok: true }
  | { ok: false; reason: 'not_found' | 'retracted' | 'user_locked' | 'protected' };

export type LinkedTaskToggleEditResult =
  | { ok: true; contentMd: string }
  | { ok: false; reason: 'not_found' | 'retracted' | 'user_locked' | 'protected' | 'invalid_line' };

const MAX_ACTION_ITEMS = 60;
const MAX_TITLE_CHARS = 220;
const MAX_DETAIL_CHARS = 600;
const MAX_QUOTE_CHARS = 240;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const VALID_STATUSES: ReadonlySet<string> = new Set<ActionItemStatus>([
  'open',
  'done',
  'needs_clarification',
]);
const VALID_PRIORITIES: ReadonlySet<string> = new Set<ActionItemPriority>([
  'high',
  'medium',
  'low',
]);
const VALID_CATEGORIES: ReadonlySet<string> = new Set<ActionItemCategory>([
  'action',
  'decision_followup',
  'homework',
  'exam_prep',
  'reading',
  'clarify',
]);

const HEDGE_PHRASES: readonly string[] = [
  'để sau xem lại',
  'xem lại sau',
  'ai đó làm',
  'ai đó check',
  'ai đó xem',
  'chắc là',
  'chưa rõ',
  'chưa chốt',
  'cần làm rõ',
  'cần xác nhận',
  'someone should',
  'someone will',
  'someone can',
  'maybe later',
  'revisit later',
  'check later',
  'to be confirmed',
  'to be decided',
  'tbd',
  'tbc',
  'unassigned',
  'not sure who',
];

const PLACEHOLDER_ASSIGNEES: ReadonlySet<string> = new Set([
  'tbd',
  'tbc',
  'unknown',
  'unassigned',
  'someone',
  'anyone',
  'nobody',
  'none',
  'n/a',
  'na',
  'null',
  'ai đó',
  'ai do',
  'chưa rõ',
  'chua ro',
  'chưa gán',
  'chua gan',
  'người phụ trách',
  'owner',
  'team',
]);

const PLACEHOLDER_DATES: ReadonlySet<string> = new Set([
  'tbd',
  'tbc',
  'unknown',
  'none',
  'n/a',
  'na',
  'null',
  'later',
  'someday',
  'để sau',
  'de sau',
  'chưa rõ',
  'chua ro',
]);

const URGENT_DUE_HINTS: readonly string[] = [
  'today',
  'tomorrow',
  'tonight',
  'this week',
  'eod',
  'asap',
  'urgent',
  'hôm nay',
  'ngày mai',
  'tối nay',
  'tuần này',
  'cuối tuần',
  'gấp',
];

const HOMEWORK_HINTS: readonly string[] = [
  'homework',
  'assignment',
  'problem set',
  'bài tập',
  'nộp bài',
  'đồ án',
  'submit ',
  'lab ',
  'worksheet',
  'project due',
];

const READING_HINTS: readonly string[] = [
  'read chapter',
  'read section',
  'read paper',
  'required reading',
  'đọc chương',
  'đọc bài',
  'đọc tài liệu',
  'tài liệu đọc',
  'textbook',
];

const EXAM_HINTS: readonly string[] = [
  'exam',
  'midterm',
  'final',
  'quiz',
  'ra thi',
  'ôn thi',
  'bẫy thi',
  'need review',
  'chưa hiểu',
  'exam hint',
];

const HIGH_PRIORITY_HINTS: readonly string[] = [
  'urgent',
  'asap',
  'blocker',
  'critical',
  'high priority',
  'gấp',
  'ưu tiên cao',
  'quan trọng',
  'exam trap',
  'dễ ra thi',
  'today',
  'hôm nay',
];

const QUICK_MARK_PREFIX_RE =
  /^(Need Review|Exam Hint|Follow-Up|Key Point|Chưa hiểu|Ý dễ ra thi|Cần xem lại)[ \t]*[·:-][ \t]*/iu;

const EXPLICIT_AT_OWNER_RE = /(?:^|[\s(])@([\p{L}][\p{L}\p{N}_.-]{1,32})/u;
const EXPLICIT_SPEAKER_PREFIX_RE = /^([\p{Lu}][\p{L}]{1,20}(?:\s+[\p{Lu}][\p{L}]{1,20})?):\s+/u;
const EXPLICIT_DUE_ISO_RE = /\b(\d{4}-\d{2}-\d{2})\b/;
const EXPLICIT_DUE_PHRASE_RE =
  /\b(?:due|by|before|deadline|hạn|trước)(?:[ \t]*[:,-][ \t]*|[ \t]+)([A-Za-zÀ-ỹ0-9/ -]{2,28})/iu;
const CSV_FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;

function foldText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
}

function cleanSingleLine(raw: string | null | undefined, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  let out = '';
  let prevWs = true;
  for (let i = 0; i < raw.length && out.length < maxChars; i += 1) {
    const ch = raw[i]!;
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      if (!prevWs) {
        out += ' ';
        prevWs = true;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (!prevWs) {
        out += ' ';
        prevWs = true;
      }
      continue;
    }
    out += ch;
    prevWs = false;
  }
  return out.trim();
}

export function normalizeActionFingerprint(title: string): string {
  const plain = foldText(stripInlineFormatting(title));
  let out = '';
  let prevSpace = true;
  for (let i = 0; i < plain.length; i += 1) {
    const ch = plain[i]!;
    const isAlphaNum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
    if (isAlphaNum) {
      out += ch;
      prevSpace = false;
    } else if (!prevSpace) {
      out += ' ';
      prevSpace = true;
    }
  }
  return out.trim();
}

export function linkedBlockKey(ref: LinkedNoteBlockRef): string {
  return `${ref.lectureId}::${ref.blockId}::${ref.lineIndex}`;
}

export function isHedgedCommitmentText(...parts: Array<string | null | undefined>): boolean {
  const combined = parts
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
    .normalize('NFC')
    .toLowerCase();
  if (!combined) return false;
  return HEDGE_PHRASES.some((phrase) => combined.includes(phrase));
}

export function sanitizeExplicitAssignee(raw: string | null | undefined): string | null {
  const cleaned = cleanSingleLine(raw, 48).replace(/^@+/, '').trim();
  if (!cleaned || cleaned.length < 2) return null;
  if (PLACEHOLDER_ASSIGNEES.has(cleaned.toLowerCase())) return null;
  return cleaned;
}

export function sanitizeExplicitDueDate(raw: string | null | undefined): string | null {
  const cleaned = cleanSingleLine(raw, 48);
  if (!cleaned) return null;
  if (PLACEHOLDER_DATES.has(cleaned.toLowerCase())) return null;
  return cleaned;
}

export function sanitizeIsoDate(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!ISO_DATE_RE.test(trimmed)) return null;
  const parts = trimmed.split('-').map((n) => Number.parseInt(n, 10));
  const year = parts[0]!;
  const month = parts[1]!;
  const day = parts[2]!;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const parsed = new Date(year, month - 1, day);
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null;
  }
  return trimmed;
}

export function matchesUserProfileName(
  assignee: string | null | undefined,
  userName: string | null | undefined,
): boolean {
  if (!assignee || !userName) return false;
  const normAssignee = foldText(assignee).trim();
  const normUser = foldText(userName).trim();
  if (!normAssignee || !normUser || normUser === 'guest learner' || normUser === 'guest') {
    return false;
  }
  if (normAssignee === normUser) return true;
  const userTokens = normUser.split(/\s+/).filter((token) => token.length >= 2);
  return userTokens.some((token) => token === normAssignee);
}

function makeActionId(seed: string, index: number, nowMs: number): string {
  let hash = 2166136261;
  const key = `${seed}::${index}`;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const hex = (hash >>> 0).toString(16).padStart(8, '0');
  return `act_${hex}_${nowMs.toString(36)}_${index}`;
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  const parts = cleaned.split(':').map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) return (parts[0]! * 60 + parts[1]!) * 1000;
  if (parts.length === 3) return (parts[0]! * 3600 + parts[1]! * 60 + parts[2]!) * 1000;
  return null;
}

function extractExplicitOwnerFromLine(text: string): string | null {
  const atMatch = EXPLICIT_AT_OWNER_RE.exec(text);
  if (atMatch?.[1]) {
    return sanitizeExplicitAssignee(atMatch[1]);
  }
  const speakerMatch = EXPLICIT_SPEAKER_PREFIX_RE.exec(text);
  if (speakerMatch?.[1]) {
    const candidate = speakerMatch[1].trim();
    const lowered = candidate.toLowerCase();
    if (
      lowered !== 'note' &&
      lowered !== 'todo' &&
      lowered !== 'action' &&
      lowered !== 'homework' &&
      lowered !== 'exam' &&
      lowered !== 'reading' &&
      lowered !== 'review' &&
      lowered !== 'decision' &&
      lowered !== 'blocker'
    ) {
      return sanitizeExplicitAssignee(candidate);
    }
  }
  return null;
}

function extractExplicitDueFromLine(text: string): { dueDate: string | null; dueIsoDate: string | null } {
  const isoMatch = EXPLICIT_DUE_ISO_RE.exec(text);
  if (isoMatch?.[1]) {
    const iso = sanitizeIsoDate(isoMatch[1]);
    if (iso) return { dueDate: iso, dueIsoDate: iso };
  }
  const phraseMatch = EXPLICIT_DUE_PHRASE_RE.exec(text);
  if (phraseMatch?.[1]) {
    const rawPhrase = phraseMatch[1].split(/[.;()]/)[0]?.trim() ?? '';
    const dueDate = sanitizeExplicitDueDate(rawPhrase);
    if (dueDate) {
      return { dueDate, dueIsoDate: sanitizeIsoDate(dueDate) };
    }
  }
  return { dueDate: null, dueIsoDate: null };
}

function inferStudyCategory(text: string, fallback: ActionItemCategory): ActionItemCategory {
  const lower = text.normalize('NFC').toLowerCase();
  if (HOMEWORK_HINTS.some((hint) => lower.includes(hint))) return 'homework';
  if (READING_HINTS.some((hint) => lower.includes(hint))) return 'reading';
  if (EXAM_HINTS.some((hint) => lower.includes(hint))) return 'exam_prep';
  return fallback;
}

function inferPriority(text: string, category: ActionItemCategory): ActionItemPriority {
  const lower = text.normalize('NFC').toLowerCase();
  if (HIGH_PRIORITY_HINTS.some((hint) => lower.includes(hint))) return 'high';
  if (category === 'homework' || category === 'exam_prep') return 'medium';
  if (category === 'reading') return 'low';
  return 'medium';
}

export function detectParticipantsFromBlocks(
  lectures: readonly ActionExtractionLectureInput[],
  existingItems: readonly StudioActionItem[] = [],
): string[] {
  const seen = new Map<string, string>();
  const addParticipant = (raw: string | null | undefined) => {
    const cleaned = sanitizeExplicitAssignee(raw);
    if (!cleaned) return;
    const key = foldText(cleaned);
    if (!seen.has(key)) seen.set(key, cleaned);
  };

  for (const item of existingItems) {
    addParticipant(item.assignee);
  }

  for (const entry of lectures) {
    for (const block of entry.publicBlocks) {
      if (block.status === 'retracted') continue;
      const lines = stripInlineFormatting(block.contentMd).split('\n');
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const atOwner = extractExplicitOwnerFromLine(line);
        if (atOwner) addParticipant(atOwner);
      }
    }
  }

  return [...seen.values()].slice(0, 24);
}

// ---------------------------------------------------------------------------
// 1. Dual-Context Deterministic Extractor (Checkboxes + Meeting + Study + Quick Marks)
// ---------------------------------------------------------------------------

export function extractDeterministicActionItems(params: Readonly<{
  scopeKind: StudioScopeKind;
  scopeId: string;
  lectures: readonly ActionExtractionLectureInput[];
  existingItems?: readonly StudioActionItem[];
  userName?: string | null;
  nowMs?: number;
}>): ActionExtractionResult {
  const {
    scopeKind,
    scopeId,
    lectures,
    existingItems = [],
    userName = null,
    nowMs = Date.now(),
  } = params;

  const existingByLinkedKey = new Map<string, StudioActionItem>();
  const seenFingerprints = new Set<string>();
  const items: StudioActionItem[] = [];

  for (const item of existingItems) {
    if (item.linkedNoteBlock) {
      existingByLinkedKey.set(linkedBlockKey(item.linkedNoteBlock), item);
    }
    const fp = normalizeActionFingerprint(item.title);
    if (fp) seenFingerprints.add(fp);
  }

  const pushCandidate = (candidate: Omit<StudioActionItem, 'id' | 'schemaVersion' | 'scopeKind' | 'scopeId' | 'createdAt' | 'updatedAt'>) => {
    if (items.length >= MAX_ACTION_ITEMS) return;
    const cleanTitle = cleanSingleLine(candidate.title, MAX_TITLE_CHARS);
    if (!cleanTitle) return;

    if (candidate.linkedNoteBlock) {
      const key = linkedBlockKey(candidate.linkedNoteBlock);
      const existing = existingByLinkedKey.get(key);
      if (existing) {
        const syncedStatus: ActionItemStatus =
          candidate.status === 'done'
            ? 'done'
            : existing.status === 'needs_clarification'
              ? 'needs_clarification'
              : 'open';
        items.push({
          ...existing,
          title: cleanTitle,
          status: syncedStatus,
          sourceRef: existing.sourceRef ?? candidate.sourceRef,
          updatedAt: nowMs,
        });
        return;
      }
    }

    const fp = normalizeActionFingerprint(cleanTitle);
    if (fp && seenFingerprints.has(fp)) return;
    if (fp) seenFingerprints.add(fp);

    items.push({
      id: makeActionId(`${scopeKind}:${scopeId}:${fp || cleanTitle}`, items.length, nowMs),
      schemaVersion: 1,
      scopeKind,
      scopeId,
      ...candidate,
      title: cleanTitle,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
  };

  for (const entry of lectures) {
    const { lecture, publicBlocks } = entry;
    const blockById = new Map<string, NoteBlock>();
    for (const block of publicBlocks) {
      blockById.set(block.id, block);
    }

    // 1. In-note `- [ ]` / `- [x]` checkboxes (true 2-way synced origin)
    for (const block of publicBlocks) {
      if (block.status === 'retracted') continue;
      const taskLines = collectTaskLines(block.contentMd, block.type);
      for (const task of taskLines) {
        const assignee = extractExplicitOwnerFromLine(task.text);
        const { dueDate, dueIsoDate } = extractExplicitDueFromLine(task.text);
        const hedged = !task.done && isHedgedCommitmentText(task.text);
        const category = hedged ? 'clarify' : inferStudyCategory(task.text, 'action');
        pushCandidate({
          title: task.text,
          sourceQuote: cleanSingleLine(task.text, MAX_QUOTE_CHARS),
          status: task.done ? 'done' : hedged ? 'needs_clarification' : 'open',
          assignee: hedged ? null : assignee,
          isMine: !hedged && matchesUserProfileName(assignee, userName),
          dueDate: hedged ? null : dueDate,
          dueIsoDate: hedged ? null : dueIsoDate,
          priority: inferPriority(task.text, category),
          category,
          sourceRef: {
            lectureId: lecture.id,
            lectureTitle: lecture.title,
            blockId: block.id,
            audioStartMs: block.audioStartMs,
          },
          linkedNoteBlock: {
            lectureId: lecture.id,
            blockId: block.id,
            lineIndex: task.lineIndex,
          },
          origin: 'note_checkbox',
        });
      }
    }

    // 2. Meeting Digest (`Đã chốt`, `Việc cần làm`, `Cần làm rõ thêm`)
    const digest = buildMeetingDigest(publicBlocks);
    if (digest.isMeeting) {
      const firstDecision = digest.sections['Đã chốt'][0];
      const defaultDecisionContext = firstDecision
        ? cleanSingleLine(
            `Decided [${formatExportTimestampMs(firstDecision.startMs)}]: ${firstDecision.text}`,
            MAX_QUOTE_CHARS,
          )
        : undefined;

      for (const actionEntry of digest.sections['Việc cần làm']) {
        const hedged = isHedgedCommitmentText(actionEntry.text);
        const assignee = hedged ? null : extractExplicitOwnerFromLine(actionEntry.text);
        const { dueDate, dueIsoDate } = hedged
          ? { dueDate: null, dueIsoDate: null }
          : extractExplicitDueFromLine(actionEntry.text);
        const status: ActionItemStatus = hedged ? 'needs_clarification' : 'open';
        const category: ActionItemCategory = hedged ? 'clarify' : 'action';
        pushCandidate({
          title: actionEntry.text,
          decisionContext: defaultDecisionContext,
          sourceQuote: cleanSingleLine(actionEntry.text, MAX_QUOTE_CHARS),
          status,
          assignee,
          isMine: matchesUserProfileName(assignee, userName),
          dueDate,
          dueIsoDate,
          priority: inferPriority(actionEntry.text, category),
          category,
          sourceRef: {
            lectureId: lecture.id,
            lectureTitle: lecture.title,
            blockId: actionEntry.blockId,
            audioStartMs: actionEntry.startMs,
          },
          origin: 'ai',
        });
      }

      for (const openEntry of digest.sections['Cần làm rõ thêm']) {
        pushCandidate({
          title: openEntry.text,
          decisionContext: defaultDecisionContext,
          sourceQuote: cleanSingleLine(openEntry.text, MAX_QUOTE_CHARS),
          status: 'needs_clarification',
          assignee: null,
          isMine: false,
          dueDate: null,
          dueIsoDate: null,
          priority: 'medium',
          category: 'clarify',
          sourceRef: {
            lectureId: lecture.id,
            lectureTitle: lecture.title,
            blockId: openEntry.blockId,
            audioStartMs: openEntry.startMs,
          },
          origin: 'ai',
        });
      }
    }

    // 3. Quick Marks (`Need Review` / `Chưa hiểu` / `Exam Hint` / `Follow-Up`) + Study Recap
    const recap = parseStudyRecapFromBlocks(publicBlocks);
    for (const mark of recap.needsReviewMarks) {
      pushCandidate({
        title: `Review: ${mark.label}`,
        sourceQuote: cleanSingleLine(mark.label, MAX_QUOTE_CHARS),
        status: 'open',
        assignee: null,
        isMine: true,
        dueDate: null,
        dueIsoDate: null,
        priority: 'high',
        category: 'exam_prep',
        sourceRef: {
          lectureId: lecture.id,
          lectureTitle: lecture.title,
          blockId: mark.blockId,
          audioStartMs: mark.audioStartMs,
        },
        origin: 'quick_mark',
      });
    }

    for (const block of publicBlocks) {
      if (block.status === 'retracted') continue;
      const plain = stripInlineFormatting(block.contentMd).trim();
      if (!plain) continue;

      if (block.type === 'callout') {
        const quickMatch = QUICK_MARK_PREFIX_RE.exec(plain);
        if (quickMatch) {
          const prefix = quickMatch[1]!.toLowerCase();
          if (prefix === 'key point') continue;
          const isFollowUp = prefix === 'follow-up';
          const category: ActionItemCategory = isFollowUp ? 'action' : 'exam_prep';
          pushCandidate({
            title: plain,
            sourceQuote: cleanSingleLine(plain, MAX_QUOTE_CHARS),
            status: 'open',
            assignee: null,
            isMine: true,
            dueDate: null,
            dueIsoDate: null,
            priority: prefix.includes('exam') || prefix.includes('thi') ? 'high' : 'medium',
            category,
            sourceRef: {
              lectureId: lecture.id,
              lectureTitle: lecture.title,
              blockId: block.id,
              audioStartMs: block.audioStartMs,
            },
            origin: 'quick_mark',
          });
          continue;
        }
        if (block.calloutKind === 'exam_tip') {
          pushCandidate({
            title: plain,
            sourceQuote: cleanSingleLine(plain, MAX_QUOTE_CHARS),
            status: 'open',
            assignee: null,
            isMine: true,
            dueDate: null,
            dueIsoDate: null,
            priority: 'high',
            category: 'exam_prep',
            sourceRef: {
              lectureId: lecture.id,
              lectureTitle: lecture.title,
              blockId: block.id,
              audioStartMs: block.audioStartMs,
            },
            origin: 'ai',
          });
          continue;
        }
      }

      // Scan bullets/paragraphs for explicit homework or reading directives
      if (block.type === 'bullet' || block.type === 'numbered' || block.type === 'paragraph') {
        const lower = plain.normalize('NFC').toLowerCase();
        const isHomework = HOMEWORK_HINTS.some((hint) => lower.includes(hint));
        const isReading = !isHomework && READING_HINTS.some((hint) => lower.includes(hint));
        if (isHomework || isReading) {
          const { dueDate, dueIsoDate } = extractExplicitDueFromLine(plain);
          const category: ActionItemCategory = isHomework ? 'homework' : 'reading';
          pushCandidate({
            title: plain,
            sourceQuote: cleanSingleLine(plain, MAX_QUOTE_CHARS),
            status: 'open',
            assignee: null,
            isMine: true,
            dueDate,
            dueIsoDate,
            priority: inferPriority(plain, category),
            category,
            sourceRef: {
              lectureId: lecture.id,
              lectureTitle: lecture.title,
              blockId: block.id,
              audioStartMs: block.audioStartMs,
            },
            origin: 'ai',
          });
        }
      }
    }

    // Recap missed & exam lines
    for (const missedLine of recap.missed) {
      pushCandidate({
        title: missedLine.text,
        sourceQuote: cleanSingleLine(missedLine.text, MAX_QUOTE_CHARS),
        status: 'open',
        assignee: null,
        isMine: true,
        dueDate: null,
        dueIsoDate: null,
        priority: 'high',
        category: 'exam_prep',
        sourceRef: {
          lectureId: lecture.id,
          lectureTitle: lecture.title,
          blockId: null,
          audioStartMs: missedLine.startMs,
        },
        origin: 'quick_mark',
      });
    }

    for (const examLine of recap.exam) {
      pushCandidate({
        title: examLine.text,
        sourceQuote: cleanSingleLine(examLine.text, MAX_QUOTE_CHARS),
        status: 'open',
        assignee: null,
        isMine: true,
        dueDate: null,
        dueIsoDate: null,
        priority: 'high',
        category: 'exam_prep',
        sourceRef: {
          lectureId: lecture.id,
          lectureTitle: lecture.title,
          blockId: null,
          audioStartMs: examLine.startMs,
        },
        origin: 'ai',
      });
    }

    // Keep compiler happy with blockById lookup if needed later
    void blockById;
  }

  // Merge preserved existing manual/AI items that weren't in the deterministic scan
  const includedIds = new Set(items.map((item) => item.id));
  const merged: StudioActionItem[] = [...items];
  for (const existing of existingItems) {
    if (includedIds.has(existing.id)) continue;
    if (merged.length >= MAX_ACTION_ITEMS) break;
    merged.push(existing);
  }

  const detectedParticipants = detectParticipantsFromBlocks(lectures, merged);
  return { items: merged, detectedParticipants };
}

// ---------------------------------------------------------------------------
// 2. True 2-Way Sync With In-Note `- [ ]` Checkboxes (Guardrail M4 Safety!)
// ---------------------------------------------------------------------------

export function canMutateLinkedNoteBlock(
  block: NoteBlock | null | undefined,
  protectedBlockIds?: ReadonlySet<string>,
): LinkedBlockMutationCheck {
  if (!block) return { ok: false, reason: 'not_found' };
  if (block.status === 'retracted') return { ok: false, reason: 'retracted' };
  if (block.status === 'user_locked') return { ok: false, reason: 'user_locked' };
  if (protectedBlockIds?.has(block.id)) return { ok: false, reason: 'protected' };
  return { ok: true };
}

export function buildLinkedTaskToggleEdit(
  block: NoteBlock | null | undefined,
  lineIndex: number,
  protectedBlockIds?: ReadonlySet<string>,
): LinkedTaskToggleEditResult {
  const check = canMutateLinkedNoteBlock(block, protectedBlockIds);
  if (!check.ok) return check;
  const contentMd = toggleTaskLine(block!.contentMd, block!.type, lineIndex);
  if (contentMd === null) return { ok: false, reason: 'invalid_line' };
  return { ok: true, contentMd };
}

export function reconcileActionItemsWithNoteBlocks(params: Readonly<{
  scopeKind: StudioScopeKind;
  scopeId: string;
  storedItems: readonly StudioActionItem[];
  lectures: readonly ActionExtractionLectureInput[];
  protectedBlockIdsByLecture?: ReadonlyMap<string, ReadonlySet<string>>;
  userName?: string | null;
  nowMs?: number;
}>): { items: StudioActionItem[]; changed: boolean } {
  const {
    scopeKind,
    scopeId,
    storedItems,
    lectures,
    protectedBlockIdsByLecture,
    userName = null,
    nowMs = Date.now(),
  } = params;

  interface LiveNoteTask {
    lectureId: string;
    lectureTitle: string;
    block: NoteBlock;
    lineIndex: number;
    done: boolean;
    text: string;
    fp: string;
    key: string;
  }

  const liveByKey = new Map<string, LiveNoteTask>();
  const liveByFp = new Map<string, LiveNoteTask>();

  for (const entry of lectures) {
    const protectedIds = protectedBlockIdsByLecture?.get(entry.lecture.id);
    for (const block of entry.publicBlocks) {
      if (block.status === 'retracted' || protectedIds?.has(block.id)) continue;
      const tasks = collectTaskLines(block.contentMd, block.type);
      for (const task of tasks) {
        const ref: LinkedNoteBlockRef = {
          lectureId: entry.lecture.id,
          blockId: block.id,
          lineIndex: task.lineIndex,
        };
        const key = linkedBlockKey(ref);
        const fp = normalizeActionFingerprint(task.text);
        const liveTask: LiveNoteTask = {
          lectureId: entry.lecture.id,
          lectureTitle: entry.lecture.title,
          block,
          lineIndex: task.lineIndex,
          done: task.done,
          text: task.text,
          fp,
          key,
        };
        liveByKey.set(key, liveTask);
        if (fp && !liveByFp.has(fp)) liveByFp.set(fp, liveTask);
      }
    }
  }

  let changed = false;
  const matchedLiveKeys = new Set<string>();
  const nextItems: StudioActionItem[] = [];

  for (const item of storedItems) {
    if (item.linkedNoteBlock) {
      const key = linkedBlockKey(item.linkedNoteBlock);
      const live = liveByKey.get(key);
      if (live) {
        matchedLiveKeys.add(key);
        // Guardrail M4: when a linked note block is user_locked and the user toggled the item
        // in Action Hub more recently than the note block was edited, preserve the Action Hub
        // status instead of snapping back to the untouched locked note block.
        const preserveLocalOverride =
          live.block.status === 'user_locked' && item.updatedAt > live.block.updatedAt;
        const desiredStatus: ActionItemStatus = preserveLocalOverride
          ? item.status
          : live.done
            ? 'done'
            : item.status === 'needs_clarification'
              ? 'needs_clarification'
              : 'open';
        const cleanTitle = cleanSingleLine(live.text, MAX_TITLE_CHARS);
        if (item.status !== desiredStatus || (cleanTitle && item.title !== cleanTitle)) {
          changed = true;
          nextItems.push({
            ...item,
            title: cleanTitle || item.title,
            status: desiredStatus,
            updatedAt: preserveLocalOverride ? item.updatedAt : nowMs,
          });
        } else {
          nextItems.push(item);
        }
        continue;
      }
      // If a note_checkbox item's block was deleted/retracted/made private, drop it cleanly
      if (item.origin === 'note_checkbox') {
        changed = true;
        continue;
      }
      // Manual/AI item whose linked block vanished: unlink gracefully without losing user's item
      changed = true;
      nextItems.push({ ...item, linkedNoteBlock: undefined, updatedAt: nowMs });
      continue;
    }

    // Check if an unlinked item matches a live note checkbox by normalized fingerprint
    const fp = normalizeActionFingerprint(item.title);
    const matchingLive = fp ? liveByFp.get(fp) : undefined;
    if (matchingLive && !matchedLiveKeys.has(matchingLive.key)) {
      matchedLiveKeys.add(matchingLive.key);
      const desiredStatus: ActionItemStatus = matchingLive.done
        ? 'done'
        : item.status === 'needs_clarification'
          ? 'needs_clarification'
          : 'open';
      changed = true;
      nextItems.push({
        ...item,
        status: desiredStatus,
        linkedNoteBlock: {
          lectureId: matchingLive.lectureId,
          blockId: matchingLive.block.id,
          lineIndex: matchingLive.lineIndex,
        },
        sourceRef: item.sourceRef ?? {
          lectureId: matchingLive.lectureId,
          lectureTitle: matchingLive.lectureTitle,
          blockId: matchingLive.block.id,
          audioStartMs: matchingLive.block.audioStartMs,
        },
        updatedAt: nowMs,
      });
      continue;
    }

    nextItems.push(item);
  }

  // Add newly discovered in-note `- [ ]` lines not yet represented in Action Hub
  let addedSeq = 0;
  for (const live of liveByKey.values()) {
    if (matchedLiveKeys.has(live.key)) continue;
    if (nextItems.length >= MAX_ACTION_ITEMS) break;
    const assignee = extractExplicitOwnerFromLine(live.text);
    const { dueDate, dueIsoDate } = extractExplicitDueFromLine(live.text);
    const hedged = !live.done && isHedgedCommitmentText(live.text);
    const category = hedged ? 'clarify' : inferStudyCategory(live.text, 'action');
    changed = true;
    nextItems.push({
      id: makeActionId(`note_cb:${live.key}`, addedSeq, nowMs),
      schemaVersion: 1,
      scopeKind,
      scopeId,
      title: cleanSingleLine(live.text, MAX_TITLE_CHARS),
      sourceQuote: cleanSingleLine(live.text, MAX_QUOTE_CHARS),
      status: live.done ? 'done' : hedged ? 'needs_clarification' : 'open',
      assignee: hedged ? null : assignee,
      isMine: !hedged && matchesUserProfileName(assignee, userName),
      dueDate: hedged ? null : dueDate,
      dueIsoDate: hedged ? null : dueIsoDate,
      priority: inferPriority(live.text, category),
      category,
      sourceRef: {
        lectureId: live.lectureId,
        lectureTitle: live.lectureTitle,
        blockId: live.block.id,
        audioStartMs: live.block.audioStartMs,
      },
      linkedNoteBlock: {
        lectureId: live.lectureId,
        blockId: live.block.id,
        lineIndex: live.lineIndex,
      },
      origin: 'note_checkbox',
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    addedSeq += 1;
  }

  return { items: nextItems, changed };
}

// ---------------------------------------------------------------------------
// 3. Resilient Linear-Time AI Action Items Parser (Zero Fabrications!)
// ---------------------------------------------------------------------------

function extractJsonObjectText(raw: string): string {
  const trimmed = raw.trim();
  const fenceStart = trimmed.indexOf('```');
  let body = trimmed;
  if (fenceStart !== -1) {
    const afterStart = trimmed.indexOf('\n', fenceStart + 3);
    const fenceEnd = trimmed.lastIndexOf('```');
    if (afterStart !== -1 && fenceEnd > afterStart) {
      body = trimmed.slice(afterStart + 1, fenceEnd).trim();
    }
  }
  const objStart = body.indexOf('{');
  const objEnd = body.lastIndexOf('}');
  if (objStart !== -1 && objEnd > objStart) {
    return body.slice(objStart, objEnd + 1);
  }
  return body;
}

function findClosestBlockByTimestamp(
  blocks: readonly NoteBlock[],
  timestampMs: number | null,
): NoteBlock | null {
  if (blocks.length === 0) return null;
  if (timestampMs === null) return blocks[0] ?? null;
  let best: NoteBlock | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const block of blocks) {
    const dist = Math.abs(block.audioStartMs - timestampMs);
    if (dist < bestDist) {
      bestDist = dist;
      best = block;
    }
  }
  return best ?? blocks[0] ?? null;
}

export function parseAiActionItemsJson(
  rawText: string,
  params: Readonly<{
    scopeKind: StudioScopeKind;
    scopeId: string;
    lectures: readonly ActionExtractionLectureInput[];
    userName?: string | null;
    nowMs?: number;
  }>,
): ActionExtractionResult | null {
  const { scopeKind, scopeId, lectures, userName = null, nowMs = Date.now() } = params;
  const candidateJson = extractJsonObjectText(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  const rawItems = Array.isArray(root.items) ? root.items : [];

  const lectureByRef = new Map<string, ActionExtractionLectureInput>();
  for (let i = 0; i < lectures.length; i += 1) {
    const entry = lectures[i]!;
    lectureByRef.set((entry.refId ?? `L${i + 1}`).toUpperCase(), entry);
  }
  const fallbackLecture = lectures[0] ?? null;

  const items: StudioActionItem[] = [];
  const seenFp = new Set<string>();
  const participantSet = new Map<string, string>();
  const addParticipant = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const cleaned = sanitizeExplicitAssignee(raw);
    if (!cleaned) return;
    const key = foldText(cleaned);
    if (!participantSet.has(key)) participantSet.set(key, cleaned);
  };

  if (Array.isArray(root.participants)) {
    for (const p of root.participants) addParticipant(p);
  }

  for (const rawEntry of rawItems) {
    if (items.length >= MAX_ACTION_ITEMS) break;
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const rec = rawEntry as Record<string, unknown>;
    const title = cleanSingleLine(typeof rec.title === 'string' ? rec.title : '', MAX_TITLE_CHARS);
    if (!title) continue;
    const fp = normalizeActionFingerprint(title);
    if (fp && seenFp.has(fp)) continue;
    if (fp) seenFp.add(fp);

    const details = cleanSingleLine(typeof rec.details === 'string' ? rec.details : '', MAX_DETAIL_CHARS) || undefined;
    const blockerOrDependency =
      cleanSingleLine(typeof rec.blockerOrDependency === 'string' ? rec.blockerOrDependency : '', MAX_QUOTE_CHARS) ||
      undefined;
    const decisionContext =
      cleanSingleLine(typeof rec.decisionContext === 'string' ? rec.decisionContext : '', MAX_QUOTE_CHARS) ||
      undefined;
    const sourceQuote =
      cleanSingleLine(typeof rec.sourceQuote === 'string' ? rec.sourceQuote : '', MAX_QUOTE_CHARS) || undefined;

    const rawStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : 'open';
    const hedged =
      rawStatus === 'needs_clarification' ||
      isHedgedCommitmentText(title, details, sourceQuote);

    const status: ActionItemStatus = hedged
      ? 'needs_clarification'
      : VALID_STATUSES.has(rawStatus)
        ? (rawStatus as ActionItemStatus)
        : 'open';

    const assignee = hedged
      ? null
      : sanitizeExplicitAssignee(typeof rec.assignee === 'string' ? rec.assignee : null);
    if (assignee) addParticipant(assignee);

    const dueIsoDate = hedged
      ? null
      : sanitizeIsoDate(typeof rec.dueIsoDate === 'string' ? rec.dueIsoDate : null);
    const dueDate = hedged
      ? null
      : sanitizeExplicitDueDate(typeof rec.dueDate === 'string' ? rec.dueDate : dueIsoDate);

    const rawCategory = typeof rec.category === 'string' ? rec.category.trim().toLowerCase() : 'action';
    const category: ActionItemCategory = hedged
      ? 'clarify'
      : VALID_CATEGORIES.has(rawCategory)
        ? (rawCategory as ActionItemCategory)
        : inferStudyCategory(title, 'action');

    const rawPriority = typeof rec.priority === 'string' ? rec.priority.trim().toLowerCase() : 'medium';
    const priority: ActionItemPriority = VALID_PRIORITIES.has(rawPriority)
      ? (rawPriority as ActionItemPriority)
      : inferPriority(title, category);

    const refKey =
      typeof rec.lectureRef === 'string' && rec.lectureRef.trim().length > 0
        ? rec.lectureRef.trim().toUpperCase()
        : 'L1';
    const matchedLecture = lectureByRef.get(refKey) ?? fallbackLecture;
    const parsedMs =
      typeof rec.timestamp === 'string'
        ? parseTimestampMs(rec.timestamp)
        : typeof rec.audioStartMs === 'number' && Number.isFinite(rec.audioStartMs) && rec.audioStartMs >= 0
          ? Math.round(rec.audioStartMs)
          : null;

    let sourceRef: ArtifactSourceRef | undefined;
    if (matchedLecture) {
      const requestedBlockId =
        typeof rec.blockId === 'string' &&
        matchedLecture.publicBlocks.some((b) => b.id === rec.blockId)
          ? rec.blockId
          : null;
      const closestBlock =
        (requestedBlockId
          ? matchedLecture.publicBlocks.find((b) => b.id === requestedBlockId)
          : findClosestBlockByTimestamp(matchedLecture.publicBlocks, parsedMs)) ?? null;
      const hasAudio =
        matchedLecture.lecture.durationMs > 0 ||
        matchedLecture.lecture.audioPath.trim().length > 0;
      const resolvedAudioMs =
        parsedMs !== null ? parsedMs : hasAudio && closestBlock ? closestBlock.audioStartMs : null;

      sourceRef = {
        lectureId: matchedLecture.lecture.id,
        lectureTitle: matchedLecture.lecture.title,
        blockId: closestBlock?.id ?? null,
        audioStartMs: resolvedAudioMs,
      };
    }

    items.push({
      id: makeActionId(`ai:${scopeKind}:${scopeId}:${fp || title}`, items.length, nowMs),
      schemaVersion: 1,
      scopeKind,
      scopeId,
      title,
      details,
      blockerOrDependency,
      decisionContext,
      sourceQuote,
      status,
      assignee,
      isMine: !hedged && matchesUserProfileName(assignee, userName),
      dueDate,
      dueIsoDate,
      priority,
      category,
      sourceRef,
      origin: 'ai',
      createdAt: nowMs,
      updatedAt: nowMs,
    });
  }

  return {
    items,
    detectedParticipants: [...participantSet.values()].slice(0, 24),
  };
}

export function mergeExtractedActionItems(params: Readonly<{
  aiItems: readonly StudioActionItem[];
  deterministicItems: readonly StudioActionItem[];
  existingItems: readonly StudioActionItem[];
}>): StudioActionItem[] {
  const { aiItems, deterministicItems, existingItems } = params;
  const result: StudioActionItem[] = [];
  const seenLinkedKeys = new Set<string>();
  const seenFingerprints = new Set<string>();

  const addIfUnique = (item: StudioActionItem) => {
    if (result.length >= MAX_ACTION_ITEMS) return;
    if (item.linkedNoteBlock) {
      const key = linkedBlockKey(item.linkedNoteBlock);
      if (seenLinkedKeys.has(key)) return;
      seenLinkedKeys.add(key);
    }
    const fp = normalizeActionFingerprint(item.title);
    if (fp && seenFingerprints.has(fp)) return;
    if (fp) seenFingerprints.add(fp);
    result.push(item);
  };

  // Preserve manual items & note_checkbox items first so user work is never lost
  for (const item of existingItems) {
    if (item.origin === 'manual' || item.origin === 'note_checkbox') {
      addIfUnique(item);
    }
  }
  // Include deterministic checkboxes & Quick Marks next
  for (const item of deterministicItems) {
    if (item.origin === 'note_checkbox' || item.origin === 'quick_mark') {
      addIfUnique(item);
    }
  }
  // Add AI items (richer metadata: owner, decisionContext, blockerOrDependency, dueIsoDate)
  for (const item of aiItems) {
    addIfUnique(item);
  }
  // Add remaining deterministic items (if AI returned fewer or ran offline)
  for (const item of deterministicItems) {
    addIfUnique(item);
  }
  // Preserve any other existing items
  for (const item of existingItems) {
    addIfUnique(item);
  }

  return result;
}

// ---------------------------------------------------------------------------
// 4. Filtering, Due-Soon Logic & Grouping
// ---------------------------------------------------------------------------

function localDateStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function parseLocalIsoDateMs(iso: string): number | null {
  const valid = sanitizeIsoDate(iso);
  if (!valid) return null;
  const parts = valid.split('-').map((n) => Number.parseInt(n, 10));
  return new Date(parts[0]!, parts[1]! - 1, parts[2]!).getTime();
}

export function formatLocalIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isActionItemOverdue(item: StudioActionItem, nowMs = Date.now()): boolean {
  if (item.status === 'done' || !item.dueIsoDate) return false;
  const dueMs = parseLocalIsoDateMs(item.dueIsoDate);
  if (dueMs === null) return false;
  return dueMs < localDateStartMs(nowMs);
}

export function isActionItemDueSoon(item: StudioActionItem, nowMs = Date.now()): boolean {
  if (item.status === 'done') return false;
  if (item.dueIsoDate) {
    const dueMs = parseLocalIsoDateMs(item.dueIsoDate);
    if (dueMs !== null) {
      const sevenDaysMs = localDateStartMs(nowMs) + 7 * 86_400_000;
      return dueMs <= sevenDaysMs;
    }
  }
  if (item.dueDate) {
    const lower = item.dueDate.normalize('NFC').toLowerCase();
    return URGENT_DUE_HINTS.some((hint) => lower.includes(hint));
  }
  return false;
}

export function filterActionItems(
  items: readonly StudioActionItem[],
  filter: ActionHubFilter,
  options?: Readonly<{ onlyNeedsClarification?: boolean; nowMs?: number }>,
): StudioActionItem[] {
  const nowMs = options?.nowMs ?? Date.now();
  const onlyClarify = options?.onlyNeedsClarification === true;
  return items.filter((item) => {
    if (onlyClarify && item.status !== 'needs_clarification') return false;
    switch (filter) {
      case 'open':
        return item.status !== 'done';
      case 'due_soon':
        return isActionItemDueSoon(item, nowMs);
      case 'mine':
        return item.isMine;
      case 'done':
        return item.status === 'done';
      case 'all':
      default:
        return true;
    }
  });
}

export interface ActionGroupLabels {
  statusOpen: string;
  statusClarify: string;
  statusDone: string;
  priorityHigh: string;
  priorityMedium: string;
  priorityLow: string;
  unassigned: string;
  generalLecture: string;
}

const DEFAULT_GROUP_LABELS: ActionGroupLabels = {
  statusOpen: 'Open',
  statusClarify: 'Needs clarification',
  statusDone: 'Done',
  priorityHigh: 'High priority',
  priorityMedium: 'Medium priority',
  priorityLow: 'Low priority',
  unassigned: 'Unassigned',
  generalLecture: 'General',
};

export function groupActionItems(
  items: readonly StudioActionItem[],
  groupBy: ActionHubGroupBy,
  labels: Partial<ActionGroupLabels> = {},
): ActionGroupBucket[] {
  const resolved: ActionGroupLabels = { ...DEFAULT_GROUP_LABELS, ...labels };
  const buckets = new Map<string, ActionGroupBucket>();

  const ensureBucket = (key: string, label: string): ActionGroupBucket => {
    let existing = buckets.get(key);
    if (!existing) {
      existing = { key, label, items: [] };
      buckets.set(key, existing);
    }
    return existing;
  };

  if (groupBy === 'status') {
    for (const item of items) {
      if (item.status === 'open') ensureBucket('open', resolved.statusOpen).items.push(item);
      else if (item.status === 'needs_clarification') {
        ensureBucket('needs_clarification', resolved.statusClarify).items.push(item);
      } else {
        ensureBucket('done', resolved.statusDone).items.push(item);
      }
    }
    const order = ['open', 'needs_clarification', 'done'];
    return order.map((k) => buckets.get(k)).filter((b): b is ActionGroupBucket => Boolean(b));
  }

  if (groupBy === 'priority') {
    for (const item of items) {
      if (item.priority === 'high') ensureBucket('high', resolved.priorityHigh).items.push(item);
      else if (item.priority === 'medium') {
        ensureBucket('medium', resolved.priorityMedium).items.push(item);
      } else {
        ensureBucket('low', resolved.priorityLow).items.push(item);
      }
    }
    const order = ['high', 'medium', 'low'];
    return order.map((k) => buckets.get(k)).filter((b): b is ActionGroupBucket => Boolean(b));
  }

  if (groupBy === 'owner') {
    for (const item of items) {
      const owner = item.assignee?.trim() || '';
      const key = owner ? `owner:${foldText(owner)}` : 'owner:__unassigned__';
      const label = owner ? `@${owner}` : resolved.unassigned;
      ensureBucket(key, label).items.push(item);
    }
    return [...buckets.values()].sort((a, b) => {
      if (a.key === 'owner:__unassigned__') return 1;
      if (b.key === 'owner:__unassigned__') return -1;
      return a.label.localeCompare(b.label);
    });
  }

  // groupBy === 'lecture'
  for (const item of items) {
    const lectureId = item.sourceRef?.lectureId ?? '__general__';
    const lectureTitle = item.sourceRef?.lectureTitle?.trim() || resolved.generalLecture;
    ensureBucket(`lecture:${lectureId}`, lectureTitle).items.push(item);
  }
  return [...buckets.values()];
}

// ---------------------------------------------------------------------------
// 5. Share, Follow-Up & Safe RFC-4180 CSV Export (Guardrail M4!)
// ---------------------------------------------------------------------------

export function sanitizeCsvFormulaCell(raw: string): string {
  if (!raw) return '';
  if (CSV_FORMULA_TRIGGER_RE.test(raw)) {
    return `'${raw}`;
  }
  return raw;
}

export function escapeCsvCellSafe(raw: string | null | undefined): string {
  const safe = sanitizeCsvFormulaCell(raw ?? '');
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function formatActionHubCsv(items: readonly StudioActionItem[]): string {
  const headers = [
    'Title',
    'Status',
    'Priority',
    'Category',
    'Owner',
    'Due Date',
    'Lecture',
    'Timestamp',
    'Details',
    'Decision Context',
    'Blocker',
    'Source Quote',
  ];
  const rows: string[] = [headers.map((h) => escapeCsvCellSafe(h)).join(',')];

  for (const item of items) {
    const ts =
      typeof item.sourceRef?.audioStartMs === 'number'
        ? formatExportTimestampMs(item.sourceRef.audioStartMs)
        : '';
    const cells = [
      item.title,
      item.status,
      item.priority,
      item.category,
      item.assignee ?? '',
      item.dueIsoDate ?? item.dueDate ?? '',
      item.sourceRef?.lectureTitle ?? '',
      ts,
      item.details ?? '',
      item.decisionContext ?? '',
      item.blockerOrDependency ?? '',
      item.sourceQuote ?? '',
    ];
    rows.push(cells.map((cell) => escapeCsvCellSafe(cell)).join(','));
  }

  return `\uFEFF${rows.join('\r\n')}\r\n`;
}

export function formatTaskLineMeta(item: StudioActionItem): string {
  const parts: string[] = [];
  if (item.assignee) parts.push(`@${item.assignee}`);
  if (item.dueDate) parts.push(item.dueDate);
  if (typeof item.sourceRef?.audioStartMs === 'number') {
    parts.push(`[${formatExportTimestampMs(item.sourceRef.audioStartMs)}]`);
  }
  return parts.length > 0 ? ` (${parts.join(' · ')})` : '';
}

export function formatTaskBlockMarkdown(item: StudioActionItem): string {
  const box = item.status === 'done' ? 'x' : ' ';
  const metaParts: string[] = [];
  if (item.assignee) metaParts.push(`@${item.assignee}`);
  if (item.dueDate) metaParts.push(item.dueDate);
  const suffix = metaParts.length > 0 ? ` (${metaParts.join(' · ')})` : '';
  return `- [${box}] ${item.title}${suffix}`;
}

export function formatActionHubChecklist(
  scopeTitle: string,
  items: readonly StudioActionItem[],
): string {
  const lines: string[] = [`${scopeTitle} · Action Checklist`, ''];
  if (items.length === 0) {
    lines.push('No tasks recorded yet.');
    return `${lines.join('\n')}\n`;
  }
  for (const item of items) {
    const box = item.status === 'done' ? 'x' : ' ';
    const clarifyTag = item.status === 'needs_clarification' ? ' [Needs clarification]' : '';
    lines.push(`- [${box}] ${item.title}${formatTaskLineMeta(item)}${clarifyTag}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatActionHubChatSummary(
  scopeTitle: string,
  items: readonly StudioActionItem[],
  language: 'en' | 'vi' = 'en',
): string {
  const isVi = language === 'vi';
  const decisions = [...new Set(items.map((i) => i.decisionContext).filter((d): d is string => Boolean(d)))];
  const openItems = items.filter((i) => i.status === 'open');
  const clarifyItems = items.filter((i) => i.status === 'needs_clarification');

  const lines: string[] = [
    isVi ? `**Tổng kết công việc: ${scopeTitle}**` : `**Action Summary: ${scopeTitle}**`,
  ];

  if (decisions.length > 0) {
    lines.push('', isVi ? 'Đã chốt:' : 'Decisions:');
    for (const dec of decisions.slice(0, 5)) {
      lines.push(`- ${dec}`);
    }
  }

  if (openItems.length > 0) {
    lines.push('', isVi ? 'Việc cần làm:' : 'Action Items:');
    const byOwner = groupActionItems(openItems, 'owner', {
      unassigned: isVi ? 'Chưa phân công' : 'Unassigned',
    });
    for (const bucket of byOwner) {
      lines.push(`${bucket.label}:`);
      for (const item of bucket.items) {
        const due = item.dueDate ? ` · ${item.dueDate}` : '';
        const ts =
          typeof item.sourceRef?.audioStartMs === 'number'
            ? ` [${formatExportTimestampMs(item.sourceRef.audioStartMs)}]`
            : '';
        lines.push(`  - ${item.title}${due}${ts}`);
      }
    }
  }

  if (clarifyItems.length > 0) {
    lines.push('', isVi ? 'Cần làm rõ thêm:' : 'Needs Clarification:');
    for (const item of clarifyItems) {
      lines.push(`- ${item.title}`);
    }
  }

  if (decisions.length === 0 && openItems.length === 0 && clarifyItems.length === 0) {
    lines.push('', isVi ? 'Chưa có công việc nào đang mở.' : 'No open tasks right now.');
  }

  return `${lines.join('\n')}\n`;
}

export function formatActionHubFollowUpEmail(
  scopeTitle: string,
  items: readonly StudioActionItem[],
  language: 'en' | 'vi' = 'en',
): string {
  const isVi = language === 'vi';
  const decisions = [...new Set(items.map((i) => i.decisionContext).filter((d): d is string => Boolean(d)))];
  const openItems = items.filter((i) => i.status === 'open');
  const clarifyItems = items.filter((i) => i.status === 'needs_clarification');

  const lines: string[] = isVi
    ? [
        `Chủ đề: Tổng kết & bước tiếp theo - ${scopeTitle}`,
        '',
        'Chào anh/chị,',
        '',
        `Dưới đây là tổng kết các nội dung và bước tiếp theo từ "${scopeTitle}":`,
      ]
    : [
        `Subject: Follow-up & next steps - ${scopeTitle}`,
        '',
        'Hi team,',
        '',
        `Here is a quick recap of decisions and next steps from "${scopeTitle}":`,
      ];

  if (decisions.length > 0) {
    lines.push('', isVi ? 'Các nội dung đã thống nhất:' : 'Key Decisions:');
    for (const dec of decisions) {
      lines.push(`- ${dec}`);
    }
  }

  if (openItems.length > 0) {
    lines.push('', isVi ? 'Các bước tiếp theo:' : 'Next Steps:');
    for (const item of openItems) {
      const meta: string[] = [];
      if (item.assignee) meta.push(isVi ? `Phụ trách: ${item.assignee}` : `Owner: ${item.assignee}`);
      if (item.dueDate) meta.push(isVi ? `Hạn: ${item.dueDate}` : `Due: ${item.dueDate}`);
      const suffix = meta.length > 0 ? ` (${meta.join(' · ')})` : '';
      lines.push(`- ${item.title}${suffix}`);
    }
  }

  if (clarifyItems.length > 0) {
    lines.push(
      '',
      isVi ? 'Các điểm cần xác nhận thêm:' : 'Open Points to Confirm:',
    );
    for (const item of clarifyItems) {
      lines.push(`- ${item.title}`);
    }
  }

  lines.push(
    '',
    isVi ? 'Mong nhận phản hồi nếu cần điều chỉnh thêm.' : 'Please reply if anything needs adjustment.',
    '',
    isVi ? 'Trân trọng,' : 'Best regards,',
  );

  return `${lines.join('\n')}\n`;
}
