import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BlockType,
  IntentReply,
  Lecture,
  NoteBlock,
  StudioArtifactsBridge,
} from '../../bridge-client';
import type { NoteLanguage } from '../../shared/noteLanguage';
import {
  PRIVATE_NOTES_CHANGED,
  parsePrivateNoteSettings,
  privateBlockIds,
  readPrivateNoteSnapshot,
} from '../../shared/notePrivacy';
import {
  buildLinkedTaskToggleEdit,
  detectParticipantsFromBlocks,
  formatTaskBlockMarkdown,
  matchesUserProfileName,
  reconcileActionItemsWithNoteBlocks,
  sanitizeExplicitAssignee,
  sanitizeExplicitDueDate,
  sanitizeIsoDate,
  type ActionExtractionLectureInput,
} from '../../shared/studioActionEngine';
import type {
  ActionItemCategory,
  ActionItemPriority,
  ActionItemStatus,
  StudioActionItem,
  StudioScopePrivacyInfo,
  StudioScopeRef,
  StudioScopeSummary,
} from '../../shared/studioArtifactTypes';

export interface ManualActionDraft {
  title: string;
  assignee?: string | null;
  dueDate?: string | null;
  dueIsoDate?: string | null;
  priority?: ActionItemPriority;
  category?: ActionItemCategory;
  details?: string;
}

export interface ToggleActionResult {
  item: StudioActionItem | null;
  noteSyncBlocked?: 'user_locked' | 'protected' | 'retracted' | 'not_found' | 'invalid_line';
}

export interface UseStudioArtifactsParams {
  studioArtifacts?: StudioArtifactsBridge;
  scope: StudioScopeRef | null;
  activeLectureId: string | null;
  activeLectureBlocks: readonly NoteBlock[];
  lectures: readonly Lecture[];
  userName?: string | null;
  accountScopeKey?: string;
  noteLanguage?: NoteLanguage;
  onEditBlock?: (input: {
    lectureId: string;
    blockId: string;
    contentMd: string;
  }) => Promise<IntentReply>;
  onCreateBlock?: (input: {
    lectureId: string;
    type: BlockType;
    contentMd: string;
  }) => Promise<IntentReply>;
}

const EMPTY_PRIVACY: StudioScopePrivacyInfo = {
  excludedPrivateCount: 0,
  publicBlockCount: 0,
  privacyUnavailable: false,
  sourceSignature: 'sig_empty',
};

const EMPTY_SUMMARY: StudioScopeSummary = {
  mindmapCount: 0,
  openActionCount: 0,
  totalActionCount: 0,
  clarifyActionCount: 0,
  quizCount: 0,
  dueFlashcardCount: 0,
  reportCount: 0,
  excludedPrivateCount: 0,
  publicBlockCount: 0,
  privacyUnavailable: false,
};

function readProtectedIdsFailClosed(
  lectureId: string,
  blocks: readonly NoteBlock[],
): ReadonlySet<string> {
  try {
    const { marked, publicIds } = parsePrivateNoteSettings(readPrivateNoteSnapshot(lectureId));
    if (!marked.size) return new Set();
    return privateBlockIds(blocks, marked, publicIds);
  } catch {
    // Fail-closed: if privacy settings cannot be read, treat every block as protected.
    return new Set(blocks.map((b) => b.id));
  }
}

export function useStudioArtifacts({
  studioArtifacts,
  scope,
  activeLectureId,
  activeLectureBlocks,
  lectures,
  userName = null,
  accountScopeKey = 'guest',
  noteLanguage = 'auto',
  onEditBlock,
  onCreateBlock,
}: UseStudioArtifactsParams) {
  const [items, setItems] = useState<StudioActionItem[]>([]);
  const [detectedParticipants, setDetectedParticipants] = useState<string[]>([]);
  const [summary, setSummary] = useState<StudioScopeSummary>(EMPTY_SUMMARY);
  const [privacy, setPrivacy] = useState<StudioScopePrivacyInfo>(EMPTY_PRIVACY);
  const [loading, setLoading] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [privacyNonce, setPrivacyNonce] = useState(0);

  const itemsRef = useRef<StudioActionItem[]>(items);
  itemsRef.current = items;
  const activeScopeEpochRef = useRef(0);
  const prevAccountScopeKeyRef = useRef(accountScopeKey);

  const scopeKind = scope?.scopeKind ?? null;
  const scopeId = scope?.scopeId ?? null;

  useEffect(() => {
    activeScopeEpochRef.current += 1;
    if (prevAccountScopeKeyRef.current !== accountScopeKey) {
      prevAccountScopeKeyRef.current = accountScopeKey;
      itemsRef.current = [];
      setItems([]);
      setDetectedParticipants([]);
      setSummary(EMPTY_SUMMARY);
      setPrivacy(EMPTY_PRIVACY);
      setExtracting(false);
    }
  }, [accountScopeKey, scopeId, scopeKind]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const bump = () => setPrivacyNonce((n) => n + 1);
    window.addEventListener(PRIVATE_NOTES_CHANGED, bump);
    window.addEventListener('storage', bump);
    return () => {
      window.removeEventListener(PRIVATE_NOTES_CHANGED, bump);
      window.removeEventListener('storage', bump);
    };
  }, []);

  const blocksRevisionSignature = useMemo(() => {
    if (!activeLectureId) return '';
    return activeLectureBlocks
      .map((b) => `${b.id}:${b.revision}:${b.status}:${b.contentMd.length}`)
      .join('|');
  }, [activeLectureBlocks, activeLectureId]);

  const lecturesCountSignature = useMemo(
    () => lectures.map((l) => `${l.id}:${l.courseId}:${l.durationMs}:${l.status}`).join('|'),
    [lectures],
  );

  const resolveScopeLectureInputs = useCallback((): ActionExtractionLectureInput[] => {
    if (!scopeKind || !scopeId) return [];
    if (studioArtifacts) {
      return studioArtifacts.getScopeNoteBlocks({ scopeKind, scopeId }).map((entry, idx) => ({
        refId: `L${idx + 1}`,
        lecture: {
          id: entry.lectureId,
          title: entry.lectureTitle,
          durationMs: entry.durationMs,
          audioPath: entry.audioPath,
        },
        publicBlocks: entry.publicBlocks,
      }));
    }
    if (scopeKind === 'lecture' && activeLectureId === scopeId) {
      const lec = lectures.find((l) => l.id === scopeId);
      if (!lec) return [];
      const protectedIds = readProtectedIdsFailClosed(scopeId, activeLectureBlocks);
      const publicBlocks = activeLectureBlocks.filter(
        (b) => b.status !== 'retracted' && !protectedIds.has(b.id),
      );
      return [
        {
          refId: 'L1',
          lecture: lec,
          publicBlocks,
        },
      ];
    }
    return [];
  }, [activeLectureBlocks, activeLectureId, lectures, scopeId, scopeKind, studioArtifacts]);

  const recomputeSummaryFromItems = useCallback(
    (nextItems: readonly StudioActionItem[], nextPrivacy: StudioScopePrivacyInfo) => {
      let openActionCount = 0;
      let clarifyActionCount = 0;
      for (const item of nextItems) {
        if (item.status !== 'done') openActionCount += 1;
        if (item.status === 'needs_clarification') clarifyActionCount += 1;
      }
      setSummary((prev) => ({
        ...prev,
        openActionCount,
        totalActionCount: nextItems.length,
        clarifyActionCount,
        excludedPrivateCount: nextPrivacy.excludedPrivateCount,
        publicBlockCount: nextPrivacy.publicBlockCount,
        privacyUnavailable: nextPrivacy.privacyUnavailable,
      }));
    },
    [],
  );

  useEffect(() => {
    if (!scopeKind || !scopeId) {
      setItems([]);
      setDetectedParticipants([]);
      setPrivacy(EMPTY_PRIVACY);
      setSummary(EMPTY_SUMMARY);
      return;
    }

    let cancelled = false;
    setLoading(true);

    const syncScope = async () => {
      const currentScope: StudioScopeRef = { scopeKind, scopeId };
      const scopedLectures = resolveScopeLectureInputs();
      const nextPrivacy = studioArtifacts
        ? studioArtifacts.getScopePrivacyInfo(currentScope)
        : {
            excludedPrivateCount: 0,
            publicBlockCount: scopedLectures.reduce((sum, l) => sum + l.publicBlocks.length, 0),
            privacyUnavailable: false,
            sourceSignature: 'sig_local',
          };

      const stored = studioArtifacts ? await studioArtifacts.listActionItems(currentScope) : itemsRef.current;
      if (cancelled) return;

      const reconciled = reconcileActionItemsWithNoteBlocks({
        scopeKind,
        scopeId,
        storedItems: stored,
        lectures: scopedLectures,
        userName,
      });

      const finalItems = reconciled.items;
      if (reconciled.changed && studioArtifacts) {
        await studioArtifacts.saveActionItems(currentScope, finalItems);
      }
      if (cancelled) return;

      const nextParticipants = detectParticipantsFromBlocks(scopedLectures, finalItems);
      const fullSummary = studioArtifacts
        ? await studioArtifacts.getScopeSummary(currentScope)
        : null;
      if (cancelled) return;

      setItems(finalItems);
      setDetectedParticipants(nextParticipants);
      setPrivacy(nextPrivacy);
      if (fullSummary) {
        setSummary(fullSummary);
      } else {
        recomputeSummaryFromItems(finalItems, nextPrivacy);
      }
      setLoading(false);
    };

    void syncScope().catch(() => {
      if (!cancelled) setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [
    accountScopeKey,
    blocksRevisionSignature,
    lecturesCountSignature,
    privacyNonce,
    recomputeSummaryFromItems,
    resolveScopeLectureInputs,
    scopeId,
    scopeKind,
    studioArtifacts,
    userName,
  ]);

  const extractFromNotes = useCallback(
    async (useAi = true) => {
      if (!scopeKind || !scopeId || !studioArtifacts) return null;
      const startEpoch = activeScopeEpochRef.current;
      setExtracting(true);
      try {
        const res = await studioArtifacts.extractActionItems(
          { scopeKind, scopeId },
          {
            userName,
            language: noteLanguage,
            useAi,
            existingItems: itemsRef.current,
          },
        );
        if (activeScopeEpochRef.current !== startEpoch) {
          return null;
        }
        setItems(res.items);
        setDetectedParticipants((prev) =>
          [...new Set([...res.detectedParticipants, ...prev])].slice(0, 24),
        );
        setPrivacy(res.privacy);
        recomputeSummaryFromItems(res.items, res.privacy);
        return res;
      } finally {
        if (activeScopeEpochRef.current === startEpoch) {
          setExtracting(false);
        }
      }
    },
    [noteLanguage, recomputeSummaryFromItems, scopeId, scopeKind, studioArtifacts, userName],
  );

  const addManualItem = useCallback(
    async (draft: ManualActionDraft): Promise<StudioActionItem | null> => {
      if (!scopeKind || !scopeId) return null;
      const title = draft.title.replace(/\s+/g, ' ').trim().slice(0, 220);
      if (!title) return null;

      const now = Date.now();
      const assignee = sanitizeExplicitAssignee(draft.assignee);
      const dueIsoDate = sanitizeIsoDate(draft.dueIsoDate ?? draft.dueDate);
      const dueDate = sanitizeExplicitDueDate(draft.dueDate ?? dueIsoDate);
      const activeLec =
        scopeKind === 'lecture'
          ? lectures.find((l) => l.id === scopeId) ?? null
          : null;

      const nextItem: StudioActionItem = {
        id: `act_manual_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        schemaVersion: 1,
        scopeKind,
        scopeId,
        title,
        details: draft.details?.trim() || undefined,
        status: draft.category === 'clarify' ? 'needs_clarification' : 'open',
        assignee,
        isMine: matchesUserProfileName(assignee, userName),
        dueDate,
        dueIsoDate,
        priority: draft.priority ?? 'medium',
        category: draft.category ?? 'action',
        ...(activeLec
          ? {
              sourceRef: {
                lectureId: activeLec.id,
                lectureTitle: activeLec.title,
                blockId: null,
                audioStartMs: null,
              },
            }
          : {}),
        origin: 'manual',
        createdAt: now,
        updatedAt: now,
      };

      const nextList = [nextItem, ...itemsRef.current];
      setItems(nextList);
      if (assignee) {
        setDetectedParticipants((prev) =>
          prev.includes(assignee) ? prev : [assignee, ...prev].slice(0, 24),
        );
      }
      recomputeSummaryFromItems(nextList, privacy);
      if (studioArtifacts) {
        await studioArtifacts.saveActionItem(nextItem);
      }
      return nextItem;
    },
    [lectures, privacy, recomputeSummaryFromItems, scopeId, scopeKind, studioArtifacts, userName],
  );

  const updateItem = useCallback(
    async (
      id: string,
      patch: Partial<
        Pick<
          StudioActionItem,
          | 'title'
          | 'details'
          | 'status'
          | 'assignee'
          | 'isMine'
          | 'dueDate'
          | 'dueIsoDate'
          | 'priority'
          | 'category'
          | 'blockerOrDependency'
          | 'decisionContext'
        >
      >,
    ): Promise<StudioActionItem | null> => {
      const current = itemsRef.current.find((item) => item.id === id);
      if (!current) return null;

      const nextAssignee =
        patch.assignee !== undefined ? sanitizeExplicitAssignee(patch.assignee) : current.assignee;
      const nextIsMine =
        patch.isMine !== undefined
          ? patch.isMine
          : patch.assignee !== undefined
            ? matchesUserProfileName(nextAssignee, userName)
            : current.isMine;

      const updated: StudioActionItem = {
        ...current,
        ...patch,
        title:
          patch.title !== undefined
            ? patch.title.replace(/\s+/g, ' ').trim().slice(0, 220) || current.title
            : current.title,
        assignee: nextAssignee,
        isMine: nextIsMine,
        dueIsoDate:
          patch.dueIsoDate !== undefined
            ? sanitizeIsoDate(patch.dueIsoDate)
            : current.dueIsoDate,
        dueDate:
          patch.dueDate !== undefined ? sanitizeExplicitDueDate(patch.dueDate) : current.dueDate,
        updatedAt: Math.max(Date.now(), current.updatedAt + 1),
      };

      const nextList = itemsRef.current.map((item) => (item.id === id ? updated : item));
      setItems(nextList);
      if (nextAssignee) {
        setDetectedParticipants((prev) =>
          prev.includes(nextAssignee) ? prev : [...prev, nextAssignee].slice(0, 24),
        );
      }
      recomputeSummaryFromItems(nextList, privacy);
      if (studioArtifacts) {
        await studioArtifacts.saveActionItem(updated);
      }
      return updated;
    },
    [privacy, recomputeSummaryFromItems, studioArtifacts, userName],
  );

  const toggleItemStatus = useCallback(
    async (id: string): Promise<ToggleActionResult> => {
      const current = itemsRef.current.find((item) => item.id === id);
      if (!current) return { item: null };

      const nextStatus: ActionItemStatus = current.status === 'done' ? 'open' : 'done';
      let noteSyncBlocked: ToggleActionResult['noteSyncBlocked'];
      let lockedBlockUpdatedAt = 0;

      if (current.linkedNoteBlock && onEditBlock) {
        const { lectureId, blockId, lineIndex } = current.linkedNoteBlock;
        let lectureBlocks: readonly NoteBlock[] = [];
        if (lectureId === activeLectureId) {
          lectureBlocks = activeLectureBlocks;
        } else if (studioArtifacts && scopeKind && scopeId) {
          const entry = studioArtifacts
            .getScopeNoteBlocks({ scopeKind, scopeId })
            .find((e) => e.lectureId === lectureId);
          lectureBlocks = entry?.publicBlocks ?? [];
        }
        const targetBlock = lectureBlocks.find((b) => b.id === blockId);
        const protectedIds = readProtectedIdsFailClosed(lectureId, lectureBlocks);

        // Guardrail M4: verify block is NOT user_locked, NOT retracted, NOT in protectedBlockIds
        const editCheck = buildLinkedTaskToggleEdit(targetBlock, lineIndex, protectedIds);
        if (editCheck.ok) {
          await onEditBlock({
            lectureId,
            blockId,
            contentMd: editCheck.contentMd,
          });
        } else {
          noteSyncBlocked = editCheck.reason;
          if (targetBlock) {
            lockedBlockUpdatedAt = targetBlock.updatedAt;
          }
        }
      }

      const updated = await updateItem(id, { status: nextStatus });
      if (updated && lockedBlockUpdatedAt >= updated.updatedAt) {
        const bumped: StudioActionItem = {
          ...updated,
          updatedAt: lockedBlockUpdatedAt + 1,
        };
        const nextList = itemsRef.current.map((item) => (item.id === id ? bumped : item));
        setItems(nextList);
        if (studioArtifacts) {
          await studioArtifacts.saveActionItem(bumped);
        }
        return {
          item: bumped,
          ...(noteSyncBlocked ? { noteSyncBlocked } : {}),
        };
      }
      return {
        item: updated,
        ...(noteSyncBlocked ? { noteSyncBlocked } : {}),
      };
    },
    [
      activeLectureBlocks,
      activeLectureId,
      onEditBlock,
      scopeId,
      scopeKind,
      studioArtifacts,
      updateItem,
    ],
  );

  const deleteItem = useCallback(
    async (id: string): Promise<StudioActionItem | null> => {
      const target = itemsRef.current.find((item) => item.id === id) ?? null;
      if (!target) return null;
      const nextList = itemsRef.current.filter((item) => item.id !== id);
      setItems(nextList);
      recomputeSummaryFromItems(nextList, privacy);
      if (studioArtifacts && scopeKind && scopeId) {
        await studioArtifacts.deleteActionItem(id, { scopeKind, scopeId });
      }
      return target;
    },
    [privacy, recomputeSummaryFromItems, scopeId, scopeKind, studioArtifacts],
  );

  const restoreItem = useCallback(
    async (item: StudioActionItem): Promise<void> => {
      if (itemsRef.current.some((existing) => existing.id === item.id)) return;
      const nextList = [item, ...itemsRef.current];
      setItems(nextList);
      recomputeSummaryFromItems(nextList, privacy);
      if (studioArtifacts) {
        await studioArtifacts.saveActionItem(item);
      }
    },
    [privacy, recomputeSummaryFromItems, studioArtifacts],
  );

  const addOpenTasksToNotes = useCallback(
    async (targetLectureId: string): Promise<number> => {
      if (!onCreateBlock) return 0;
      const openUnlinked = itemsRef.current.filter(
        (item) => item.status !== 'done' && !item.linkedNoteBlock,
      );
      if (openUnlinked.length === 0) return 0;

      let added = 0;
      for (const item of openUnlinked) {
        const reply = await onCreateBlock({
          lectureId: targetLectureId,
          type: 'bullet',
          contentMd: formatTaskBlockMarkdown(item),
        });
        if (reply.ok) {
          added += 1;
        }
      }
      return added;
    },
    [onCreateBlock],
  );

  const refreshSummary = useCallback(async (): Promise<void> => {
    if (!scopeKind || !scopeId || !studioArtifacts) return;
    const startEpoch = activeScopeEpochRef.current;
    try {
      const fullSummary = await studioArtifacts.getScopeSummary({ scopeKind, scopeId });
      if (activeScopeEpochRef.current !== startEpoch) return;
      setSummary(fullSummary);
    } catch {
      // Preserve last known summary if refresh fails transiently.
    }
  }, [scopeId, scopeKind, studioArtifacts]);

  const getPublicBlocksForLecture = useCallback(
    (lectureId: string): readonly NoteBlock[] => {
      const entries = resolveScopeLectureInputs();
      const matched = entries.find((e) => e.lecture.id === lectureId);
      return matched?.publicBlocks ?? [];
    },
    [resolveScopeLectureInputs],
  );

  return {
    items,
    detectedParticipants,
    summary,
    privacy,
    loading,
    extracting,
    refreshSummary,
    extractFromNotes,
    addManualItem,
    updateItem,
    toggleItemStatus,
    deleteItem,
    restoreItem,
    addOpenTasksToNotes,
    getPublicBlocksForLecture,
  };
}
